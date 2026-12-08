# Market maker

The house market maker quotes both books of every open Up/Down series that has a market, so a trader always finds a price.

## How it quotes

- The house account is a wallet-owned trading account, labelled as house (label 1) on chain by the operator key when it opens, so the app and statistics can tell it apart.
- Fair value for Up is the attention-implied probability the program anchors session orders to (the SDK's `upProbability` with the registry's fair-value parameters, `src/engine.ts`); Down is one minus Up.
- Each book gets `LEVELS` bids and asks around fair value, skewed against net inventory; past `INVENTORY_LIMIT` net tokens the side it is long stops bidding.
- Quotes widen over the last stretch before expiry and around index reports, and stop `STOP_BEFORE_EXPIRY_SEC` before expiry or when the trend's index goes stale.
- Asks are backed by complete sets it mints, bids by USDC in the account, at most `MAX_BID_USDC_PER_SERIES` per series.
- A side is replaced (cancels and post-only placements in one transaction) when a level drifts `REQUOTE_TICKS` from where it should be or a fill eats it.
- Fills land in the house's seat in the market; it collects them each cycle, and every few cycles redeems what it holds in ended series.
- It signs as the wallet owner, so its orders are not anchored; the post-only flag keeps them from ever taking.
- Orders are read from the market accounts each cycle, so the service keeps no state and restarts cleanly.

## Funding

On devnet, when the house account holds less than half of `TARGET_USDC`, the faucet admin mints test USDC to the house wallet and the wallet deposits it.
The house wallet pays its own fees and the rent of its positions.

## Running

```bash
cp .env.example .env   # set MM_KEYPAIR, FAUCET_ADMIN_KEYPAIR and HELIUS_API_KEYS
bun src/index.ts
bun test
```

`/live` answers while the process runs; `/health` shows the house balances and label, open orders, the last cycle (or why it is idle), recent transactions and errors.
