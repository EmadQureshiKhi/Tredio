# Activity

Demo traders the team runs on devnet, so anyone opening Tredio sees a live market.
They are disclosed as the team's own: every persona's trading account carries the demo label (2) on chain, set by the admin or the operator in the same transaction that opens the account, so the app tags them wherever they appear and statistics leave them out; the trader leaderboard lists them with their label.

## How a persona trades

- Each persona has a wallet that owns its trading account and pays its fees and rent, and a session key the wallet grants itself.
- Every trade is signed by the session key, so it goes through the same on-chain limits as anyone's: the allowed actions, the daily USDC cap, and the anchor that keeps book orders within 0.10 USDC of the attention-implied value.
- A persona stops spending at 90% of its session's daily cap, and sizes each trade between its `minTradeUsdc` and `maxTradeUsdc`.
- Actions: draw test USDC from the faucet, mint complete sets, take book orders inside the anchor, request perp opens and closes, buy and sell trend coins, and redeem settled series.
- Its style (momentum, contrarian, perps, coins or swing) weights what it does and which side it takes.
- Turns come at random moments, about `ACTIONS_PER_DAY` a day across all personas, each to a persona that is awake (08:00 to midnight in its own time zone), until `ACTIVITY_UNTIL`.

## What a persona does through the API

With `API_URL` set, a persona with a `social` part (see `personas.example.json`) also uses the product the way a person does in the app, signed with its own keys:

- It has a caller identity (a key of its own) with a public profile whose bio says it is a demo trader the Tredio team runs, linked to its trading account with its wallet's approval, so the API labels it as the team's wherever it names the caller.
- It calls live trends Up or Down for a day or a week (`callsPerDay`, at most one call per trend a day), posts on trend threads (`postsPerDay`) and answers the other personas' calls, agreeing or not by its style.
  Every line is about attention (the index, its move, the sources the API publishes) and names a position only when the persona holds it.
- A persona with a `channel` sells early access to paid signals and posts a signal for each perp it opens or asks to close; personas with `buys` pay for early access from their trading account (a deposit into the seller's account beside the memo the API reads), renewed a day before it ends.
- Personas with `copies`, `buys` with `copy`, or `rules` grant Autopilot's key a session on chain (Autopilot's actions only, `autopilotDailyCapUsdc` a day, 30 days, renewed three days before it ends): Autopilot then copies the named personas' perps or signals, and runs `rules` rules on live trends that the persona writes, backtests over a week (keeping a trigger that would have traded) and enables with its wallet's approval.
  A rule whose trend leaves the board is stopped and replaced; a rule or follow Autopilot paused is resumed at most twice a day.
- The wallet signs in (the owner holds every scope; the trading session holds only the trading actions) and approves follows, enabled rules and the link, as the app asks a person's wallet or passkey to.

Social turns come at random moments over the persona's waking hours, at its call and post rates (times `SOCIAL_PACE`); the profile, link, channel, grant, access, follows and rules are brought to the config at start and every hour.
A failure in one part is recorded on `/health` (`social.errors`) and never stops trading.

## Running

```bash
cp .env.example .env                       # set PERSONAS_FILE, ADMIN_KEYPAIR, HELIUS_API_KEYS and API_URL
cp personas.example.json /path/to/personas.json
bun src/index.ts
bun test
```

The persona wallets need SOL for fees and rent; set `FUNDER_KEYPAIR` to top them up automatically.
`ADMIN_KEYPAIR` (the admin or the operator key) is needed only to open and label a new persona's account; once every account is labelled, the service runs without it, and missing keypair files are created only where the folder is writable.
`/live` answers while the process runs; `/health` shows each persona's addresses and balance, action counts, recent transactions and errors.
