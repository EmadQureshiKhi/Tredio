# Autopilot executor

The service that trades for Autopilot on Tredio's attention perps: rules an account wrote, copies of another trader, and copies of a paid signals channel.
It runs on port 4400 next to the backend, shares its Postgres database (`DATABASE_URL`) and works only through the backend's Autopilot tables, which the backend owns (`backend/src/db/schema/002_autopilot.sql`).

## How an account hands it trades

An account grants a session on its trading account to the executor's session key (`AUTOPILOT_SESSION_KEYPAIR`; its address is the backend's `AUTOPILOT_SESSION_KEY`).
The program limits that session to perp orders, placing and cancelling book orders and redeeming, until its expiry, and counts the USDC it moves out against a daily cap.
The backend's `/v1/autopilot/grant/confirm` reads the session back from the chain and makes the grant active.
The executor then signs every trade for every account that granted it with that one key.

Before each send it reads the account again and checks the session the way the program does:

- the session is gone or no longer allows perp orders: the grant becomes `revoked`;
- the session has expired: the grant becomes `expired`;
- either way the account's enabled rules and active follows are paused with the reason in `status_reason`, and a `grant_ended` audit row says why;
- the daily cap has too little left for an opening: nothing is paused; the rule waits, a `daily_cap_reached` audit row records when the cap resets (the next UTC day), and closes, which move nothing out, still go out.

A grant for another executor's key is left alone.

## Orders

A perp trade is a request the keeper fills at the next oracle report.
An order is recorded first, with the position number its request takes on the account (the PDA seed), so after a restart the position account or its events say whether the request landed, and nothing is requested twice.

- `pending`: recorded, the request not confirmed yet;
- `sent`: the request landed (`signature`);
- `filled`: the keeper opened or closed the position; the position row holds the entry or exit index, size in contracts, net margin, fees and, on close, what the payout returned over the margin put in;
- `unfilled`: the keeper refunded the request (reason from the program's `PerpRefunded` event), or the program refused it for a reason that passes (the daily cap, a stale index);
- `failed`: anything else; three in a row pause the rule.

Openings are bounded by `OPEN_SLIPPAGE_BPS` from the index now (a copy also by the follow's own slippage from the leader's fill).
Exits are unbounded, so a stop is never refunded back into the position.
Positions the chain closed without an order (a liquidation, a retired trend's settlement, the owner's own close) are recorded from the program's events.

Sends go through the sponsor (`AUTOPILOT_SPONSOR_URL`, `apps/relayer`), which pays the fee and the position's rent; when it declines for now, the executor's own `AUTOPILOT_FEE_PAYER_KEYPAIR` pays.
The sponsor books each transaction to the trading account it acts for (`actingFor`), so every account's Autopilot trades draw on that account's own allowance.

## Rules, copies and signals

- Rules (`autopilot_rules`, route `session`) open a perp on the trend whose attention they watch, sized and exited by the shared engine in `@tredio/autopilot`; the attention series is the registry's recent checkpoints merged with the backend's mirrored `index_points`.
- The Tredio bot's rules (route `bot`) trade the bot's own account (`AUTOPILOT_BOT_TRADING_ACCOUNT`) through its own session key (`AUTOPILOT_BOT_SESSION_KEYPAIR`).
- Follows of a trading account mirror its open perps, added up per trend and diffed each tick against `leader_holdings`: an opening or an increase opens a copy, a close closes them, a decrease closes whole copies newest first.
- Follows of `signals:<identity>` read the channel's sealed signals with the weekly viewing keys (`SIGNALS_SECRET`) and copy them the same way.
- A follow whose open copies lose its loss cap is paused and closed out.

## Run

```bash
cp .env.example .env   # then fill it in
bun src/index.ts
```

`GET /health` reports the loop, the grants, the session key, sends by sponsor and fee payer, the bot's session expiry and the kill switch; `GET /live` is the process alone.

## Test

```bash
bun test                                                   # unit tests; the database suites skip without TEST_DATABASE_URL
TEST_DATABASE_URL=postgres://localhost:5432/tredio_test bun test   # all, on a fresh schema made with the backend's applySchema
npx tsc --noEmit -p .
```

The database suites create and drop their own schema, `autopilot_executor_test`.
