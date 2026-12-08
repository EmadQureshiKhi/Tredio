# @tredio/mcp

Tredio's MCP server for AI agents.
Tredio is an attention market on Solana: an oracle scores internet trends from 0 to 100 into the program's registry, and trading accounts trade that index through Up/Down series on Tredio's own order book, attention perps and trend coins.
This server reads all of that straight from the program, verifies the oracle's threshold signatures itself, buys full index history over x402, and trades from a trading account's session key within a spending policy the user writes.

Every tool answers structured JSON.
Index values are points (0 to 100); USDC, outcome tokens and coins are decimal strings (6 decimals on chain).
On devnet the USDC is Tredio's test USDC from the faucet program and has no value.

## Run it

```bash
pnpm install
cd packages/mcp
HELIUS_API_KEYS=<key1,key2> bun src/bin.ts
```

A client config (Claude Code, Claude Desktop, Cursor and others):

```json
{
  "mcpServers": {
    "tredio": {
      "command": "bun",
      "args": ["/path/to/Tredio/packages/mcp/src/bin.ts"],
      "env": { "SOLANA_CLUSTER": "devnet", "HELIUS_API_KEYS": "...", "TREDIO_API_URL": "..." }
    }
  }
}
```

stdout carries the protocol; diagnostics go to stderr.

## Environment

| Variable | Meaning |
| --- | --- |
| `SOLANA_CLUSTER` | `devnet` (default) or `mainnet`. |
| `HELIUS_API_KEYS` | Comma-separated Helius keys; requests rotate across them within each key's rate limits, and a refused key rests. |
| `SOLANA_RPC_URLS` | More RPC endpoints, tried after the keys; the public endpoint comes last. |
| `TREDIO_DEPLOYMENT_FILE` | The deployment JSON (program ids, registry, USDC mint). Default: the repository's `deployments/<cluster>.json`; set it when the package runs from elsewhere. |
| `TREDIO_API_URL` | Tredio's public API (optional). It adds names, readings, activity, review bodies and the x402 routes; without it every tool still answers its on-chain part and says the API part is unavailable. |
| `TREDIO_X402_KEYPAIR` | A wallet keypair (file path or the 64-number JSON array) that holds USDC; enables `buy_trend_history`. |
| `TREDIO_X402_MAX_USDC` | The most one x402 payment may cost (default `0.05`). |
| `TREDIO_ACCOUNT` | The trading account to trade for (enables the trade tools, with the next variable). |
| `TREDIO_SESSION_KEYPAIR` | A session key the account's owner granted (file path or JSON array). |
| `TREDIO_SPONSOR_URL` | Tredio's sponsor service; it pays fees and rent, so the session key needs no SOL. Without it the session key pays. |
| `TREDIO_POLICY` / `TREDIO_POLICY_FILE` | The spending policy as JSON, inline or in a file (one of them). Without a policy no trade is sent. |
| `TREDIO_LEDGER_FILE` | Where confirmed trades are recorded (default `~/.tredio-mcp/ledger-<cluster>.json`). |

## Tools

Reads (annotated read-only):

| Tool | What it answers |
| --- | --- |
| `get_status` | Program ids and accounts, the oracle's signer set, threshold and last run id, how fresh the live trends are, pause flags and fees, and the API's status when reachable. |
| `list_trends` | Trends in the registry: index, raw signed value, peak, status (active, cooling, retired), freshness; names and 24 h change from the API. |
| `get_trend` | One trend: its registry slot, its trend account (surfacer, asset class, AI review hashes), the latest series per window with the session band, the perp market and the coin's curve. |
| `get_index_history` | The registry's on-chain checkpoints (the last 96 updates, each with the oracle run that set it), plus the API's history when reachable. |
| `get_market` | A series: opening index, expiry, supplies, backing, settlement, the order book by price level for Up and Down, best bid and ask, the fair value and the anchored band a session may trade inside now. |
| `get_perp_market` | Open interest long and short, the room left on each side under its cap (the pool's cash times 2 times the index over 100 points (at least a fifth, at most the pool's ceiling), shared among the live trends; a long counts the larger of its notional and its size times 100 minus the index), the skew funding rate and who pays it, the last mark and the pool. |
| `get_coin` | The coin's curve stage, spot price, reserve, coins sold, floor reserve, and its pool after graduation. |
| `get_account` | A trading account (or the one a wallet owns): USDC, label, owner, sessions with caps and today's spend, positions, resting orders, uncollected maker proceeds, perps with equity and liquidation index, and coin holdings. Positions, perps and holdings are found with owner-filtered account reads. |
| `verify_index` | The newest `submit_report` transaction that carries the trend, every Ed25519 signature verified here over the exact report bytes, the signers checked against the registry's signer set and threshold, and how the on-chain index relates to the signed value (`matches`, or `precedes` when newer reports moved it). |
| `check_review` | The listing's on-chain review hashes against SHA-256 of the review bodies the API serves. |

Sending tools (only when configured):

| Tool | What it does |
| --- | --- |
| `buy_trend_history` | Pays the API's x402 route for a trend's full index history (USDC, the exact scheme; Tredio's facilitator pays the fee), never above `TREDIO_X402_MAX_USDC`, and only in the deployment's USDC mint on this cluster. |
| `get_trading_policy` | The account, the session's limits on chain, the policy, today's ledger and the fee payer. |
| `buy_outcome` / `sell_outcome` | Immediate-or-cancel on the book; the limit is the best price plus or minus `maxSlippageBps`, never outside the session's anchored band (fair value plus or minus 0.10 USDC) or the given `limitPrice`. |
| `mint_sets` | Complete sets: 1 USDC gives 1 Up and 1 Down. |
| `redeem` | Complete sets back to USDC while a series is open, or every token held for the payout once it is settled. |
| `open_perp` / `close_perp` / `add_perp_margin` | Perp requests; they fill at the next oracle report (the keeper executes them), bounded by an acceptable index. |
| `buy_coin` / `sell_coin` | Trend coins on the curve or the graduated pool; the quote comes from a simulation and the trade requires it less the slippage allowed. |

## Safety

- Every trade tool is a dry run unless called with `confirm: true`: it simulates the transaction and answers what it would change (USDC, Up, Down, coins, the perp position) or the program's error by name (for example `IndexStale`, `DailyCapReached`).
- Trades are signed by a session key, never by the owner's wallet or passkey.
  The program enforces the session on chain: its expiry, the actions it may take, a daily USDC cap, and the anchored band for book orders.
  The server reads the session first and refuses what the program would refuse, with the reason.
- A confirmed trade then passes the user's policy: the tool must be allowed, a spending tool must stay under its cap per call, and the UTC day's total under the daily cap.
  The trade is reserved in the ledger under a file lock before it is sent, so parallel calls or two servers sharing the ledger cannot pass the cap together, and it is settled with what it actually moved once confirmed.
- Nothing is sent when the simulation fails.

## The policy file

```json
{
  "dailyCapUsdc": "25",
  "tools": {
    "buy_outcome": { "maxUsdc": "5" },
    "mint_sets": { "maxUsdc": "5" },
    "open_perp": { "maxUsdc": "10" },
    "add_perp_margin": { "maxUsdc": "5" },
    "buy_coin": { "maxUsdc": "2" },
    "sell_outcome": true,
    "redeem": true,
    "close_perp": true,
    "sell_coin": true
  },
  "ledgerFile": "./tredio-ledger.json"
}
```

Spending tools (`buy_outcome`, `mint_sets`, `open_perp`, `add_perp_margin`, `buy_coin`) need a `maxUsdc`; the others are allowed with `true`.
A tool the policy does not name is refused.
A relative `ledgerFile` is resolved against the policy file's folder.

## Tests

```bash
bun test                                              # policy, units, fair value, report checks, tools over an in-memory client
TREDIO_LIVE=1 HELIUS_API_KEYS=... bun test test/live.test.ts             # reads and verify_index on devnet
TREDIO_LIVE_TRADE=1 HELIUS_API_KEYS=... bun test test/live-trade.test.ts # a sponsored account, a session, mint_sets and buy_outcome on devnet
```

The live trade test starts the sponsor (`apps/relayer`) on a spare port and needs the sponsor and ticket-signer keypairs (`TREDIO_KEYS`, default `~/.config/tredio-solana/devnet`), a fresh trend and an open series with a book.
