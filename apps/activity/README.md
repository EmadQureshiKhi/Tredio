# Activity

Demo traders the team runs on devnet, so anyone opening Tredio sees a live market.
They are disclosed as the team's own: every persona's trading account carries the bot label (2) on chain, set by the admin in the same transaction that opens the account, so the app and statistics can exclude them.

## How a persona trades

- Each persona has a wallet that owns its trading account and pays its fees and rent, and a session key the wallet grants itself.
- Every trade is signed by the session key, so it goes through the same on-chain limits as anyone's: the allowed actions, the daily USDC cap, and the anchor that keeps book orders within 0.10 USDC of the attention-implied value.
- A persona stops spending at 90% of its session's daily cap, and sizes each trade between its `minTradeUsdc` and `maxTradeUsdc`.
- Actions: draw test USDC from the faucet, mint complete sets, take book orders inside the anchor, request perp opens and closes, buy and sell trend coins, and redeem settled series.
- Its style (momentum, contrarian, perps, coins or swing) weights what it does and which side it takes.
- Turns come at random moments, about `ACTIONS_PER_DAY` a day across all personas, each to a persona that is awake (08:00 to midnight in its own time zone), until `ACTIVITY_UNTIL`.

## Running

```bash
cp .env.example .env                       # set PERSONAS_FILE, ADMIN_KEYPAIR and HELIUS_API_KEYS
cp personas.example.json /path/to/personas.json
bun src/index.ts
bun test
```

The persona wallets need SOL for fees and rent; set `FUNDER_KEYPAIR` to top them up automatically.
`/live` answers while the process runs; `/health` shows each persona's addresses and balance, action counts, recent transactions and errors.
