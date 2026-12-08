# Tredio indexer

Follows the Tredio programs on Solana and writes their Anchor events into Postgres tables the backend and app read.

## What it reads

- The tredio program and the faucet program named in `deployments/<cluster>.json`, each with its own cursor.
- Every successful transaction that names a program, at `finalized`, so nothing stored can be rolled back.
- Every `Program data:` line logged in that program's own frame of the invoke stack: data logged by programs it calls, or by programs imitating it, is ignored.
- Each event is decoded with the SDK's generated decoders; bytes no decoder knows are kept as `Unknown` and raise a health alert.

## How it follows

1. `getSignaturesForAddress` pages back from the newest transaction to the cursor (the newest transaction processed), and never past the cursor's slot.
2. New transactions are fetched a chunk of whole slots at a time with `getTransaction`; failed ones are skipped without a fetch.
3. Within a slot they are put in block order, from the RPC's `transactionIndex` or the block's signature list.
4. A chunk's events, their derived rows and the cursor commit in one database transaction.
   Committing the same events again stores and applies nothing, so a restart repeats nothing harmful.
5. A handler that keeps failing is skipped (and logged) for that event after three attempts, so no event can hold the stream back.

RPC calls go through the SDK's pool: Helius keys within their free-plan limits, a refused key rests, and the public endpoint takes over when every key rests.
One process at a time holds a schema (advisory lock), and a schema holding another layout or another cluster's data is refused.

## Tables

Everything lives in schema `indexer` (`INDEXER_SCHEMA`), created by idempotent migrations at start.
Amounts are raw integers in `numeric`: USDC, outcome tokens, trend coins and the index have 6 decimals, perp quantities and funding 18, coin spot prices are micro-USDC per whole coin times 1e18.
Addresses and signatures are base58 text, trends are referred to by number, and `at` is the block time.
History rows are keyed by `(signature, log_index)`, the event's line in its transaction's logs.

- `events` (every event: slot, block position, instruction, name, decoded `data` and the raw bytes), `cursor` (per program) and `meta` (layout and cluster).
- Admin: `config_changes`, `signer_changes`, `params_changes`, `fee_withdrawals`.
- Registry: `trends`, `index_points` (every observation, raw and clamped), `trend_status_changes`, `settlements`, `oracle_runs` (with the signer count), `rejected_items`.
- Series: `series` (supplies and backing), `positions` (each account's position account), `outcome_flows` (one leg per account and side, for average-cost PnL), `outcome_moves`.
- Book: `book_markets`, `book_orders` (keyed by series and per-market `seq`), `book_trades`, `seats`, `seat_collections`, `book_skips`.
- Perps: `perp_positions` (keyed by owner and per-account `seq`, with their state), `perp_history`, `perp_funding`, `pool_deposits`.
- Trend coins: `curves` (mirrored reserve, sold, floor and pool), `coin_trades`, `coin_balances`, `coin_moves`.
- Curation: `curation`, `curation_claims`.
- Accounts: `accounts` (kind, owner, sponsorship and `label`: 0 a person, 1 house, 2 a demo trader or team test account), `sessions`, `deposits`, `withdrawals`.
- Faucet: `faucet_drips`.
- View `outcome_holdings`: everything an account owns of a series (its position, its seat, and its resting sell orders).

Nothing on chain logs margin added to an open perp, so `perp_positions.margin` is the margin at opening.

## Commands

```sh
pnpm install                      # from the repo root
cp .env.example .env              # DATABASE_URL and HELIUS_API_KEYS at least
bun run start                     # or `bun run dev` to restart on changes
bun run test                      # database tests need TEST_DATABASE_URL
bun run typecheck
docker build -f apps/indexer/Dockerfile .   # from the repo root
```

`GET /health` (port 4700) answers 200 while the indexer held the chain's finalized head less than `MAX_LAG_SEC` ago.
It reports the cursors, `chainSlot`, `syncedSlot`, `lagSlots`, `lagSec`, the events stored, the last error and the RPC endpoints (never their keys).
`GET /live` answers 200 while the loop runs and keeps making progress or retrying.

## Resync

Stop the indexer first: a resync takes the same lock.

- `bun run resync` empties the derived tables and rebuilds them from `events`, decoding each event again, without fetching anything (use it after changing a handler or the SDK).
- `bun run resync --refetch` also clears `events` and the cursors, so the next start reads the history again.
