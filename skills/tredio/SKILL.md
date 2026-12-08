---
name: tredio
description: Read, verify and trade Tredio's attention markets on Solana. Tredio scores internet trends with a 0 to 100 attention index that a threshold of oracle signers writes to the program's registry, and trades it through Up/Down series on its own order book, attention perps and trend coins. Use when an agent needs Tredio's MCP server or API, its program ids and units, to check an index value or an AI review on chain instead of trusting the API, to pay for Tredio's x402 routes in USDC on Solana, or to trade safely from a trading account's session key within the user's spending policy.
---

# Tredio

Tredio turns what the internet is talking about into markets on Solana.
A radar proposes trends, an AI review checks each one, and an oracle scores each listed trend's attention from 0 to 100 and writes it to the program's registry.
The registry accepts a report only with Ed25519 signatures from a threshold of its signer set (4 of 6 on devnet, one in an attested Confidential Space enclave), verified on chain through the Ed25519 precompile over the exact report bytes.
Each trend gets Up/Down series on Tredio's own order book, an attention perp (up to 3x) and a trend coin on a bonding curve.
Tredio runs on Solana devnet; its USDC there comes from Tredio's faucet program and has no value.
Videos: the [technical demo](https://youtu.be/82dRpHmTRgw) walks the whole app, and the [pitch](https://youtu.be/RcvZRiP7WLk) tells the story; the code is at https://github.com/EmadQureshiKhi/Tredio.

## Units and rules

- Index: 6 decimals on chain (1,000,000 is one point); tools answer points.
- USDC, outcome tokens and coins: 6 decimals; tools answer decimal strings.
- Up/Down series: Up wins when the index at expiry is strictly above the series' opening index, Down otherwise.
  A complete set (1 Up + 1 Down) costs exactly 1 USDC and redeems for 1 USDC at any time; a winning token pays 1 USDC, and a series with no settlement value two days after expiry is void and pays 0.5 USDC a token.
  Windows: 24 h and 7 d, plus 15 minutes on devnet.
- The book: prices are ticks of 0.001 USDC (0.001 to 0.999), sizes in steps of 0.001 token, price-time priority, a taker fee on fills (0.2% on devnet).
  Orders a session key places are anchored: they may not fill more than 0.10 USDC away from the fair value the index implies, and only while the index is fresh.
- Perps: long or short the index, 1x to 3x, 10% maintenance, skew funding, the pool as counterparty; one contract is worth 1 USDC per index point.
  Opens and closes are requests that fill at the first index a newer report sets (the keeper executes them), bounded by an acceptable index; an open no report answers within about 3 minutes is refunded, and a close waits for its report however long it takes.
  Each side's open interest is capped at the pool's cash times 2 times the index over 100 points (at least a fifth), shared among the live trends, and a long counts the larger of its notional and its size times 100 minus the index; an open past the cap is refunded, so check the room `get_perp_market` shows first.
- Coins: one per trend, on a bonding curve with a 1% fee, a floor that ratchets with the trend's peak attention, and at most 20% price impact per trade; at 2,000 USDC of reserve the curve graduates into a pool with locked liquidity.
- Freshness: an index older than the registry's staleness limit (900 s on devnet) is stale; series do not open, session orders and new perps are refused, until the next report.

## Accounts

- A trading account is a program account owned by a wallet or a passkey; it holds USDC in the program's vault and the positions, perps and coins it trades.
- Its owner grants session keys with limits the program enforces: an expiry (at most 30 days), the actions allowed (mint sets, redeem, place and cancel orders, perp orders, coin trades, claims), and a daily USDC cap on what the session moves out.
- The sponsor service pays fees and rent for Tredio transactions, so neither the owner nor a session key needs SOL.
- Program ids and accounts are in `deployments/<cluster>.json` (`programs.tredio`, `accounts.registry`, `accounts.usdcMint`); never hardcode them.

## The MCP server

`packages/mcp` is an MCP server on stdio (`bun packages/mcp/src/bin.ts`); its README lists every variable.
Reads need only RPC access (`HELIUS_API_KEYS` or `SOLANA_RPC_URLS`); `TREDIO_API_URL` adds names, readings, activity and review bodies, and every tool answers its on-chain part without it.

Read flow:

1. `list_trends`: what is listed, its index, status and freshness.
2. `get_trend`: one trend's slot, review hashes and markets (the current series per window with the session band, the perp, the coin).
3. `get_market` for a series' order book and band, `get_perp_market`, `get_coin`, `get_index_history`.
4. `get_account` for a trading account or the wallet that owns one.

Checking instead of trusting:

- `verify_index` finds the newest `submit_report` transaction carrying the trend, verifies every Ed25519 signature locally over the exact bytes the registry instruction carried, checks that distinct members of the registry's signer set reach its threshold, and says whether the on-chain index is that signed value (`matches`, possibly after the registry's move clamp) or was moved by newer reports since (`precedes`).
- `check_review` compares the listing's on-chain review hashes with SHA-256 of the review request and response the API serves.

## Trading safely

Trade tools exist only when `TREDIO_ACCOUNT` and `TREDIO_SESSION_KEYPAIR` are set.

1. Call `get_trading_policy` first: the session's expiry, allowed actions and today's spend against its cap on chain, the user's policy, and today's ledger.
2. Call the trade tool without `confirm`: it simulates the transaction and answers its effect (USDC, Up, Down, coins, the perp position) or the program's error by name.
3. Only when the user wants it sent, call it again with `confirm: true`.
   It is sent only if the session allows it on chain and the user's policy allows the tool, its amount per call and the day's total; the answer carries the signature and an explorer link.

- `buy_outcome` and `sell_outcome` are immediate-or-cancel: the limit is the best price plus or minus `maxSlippageBps` (default 3%), never outside the session band or a given `limitPrice`; what does not fill is dropped.
- `mint_sets` turns USDC into complete sets; `redeem` turns complete sets back into USDC, or a settled series' tokens into the payout.
- `open_perp`, `close_perp` and `add_perp_margin` send requests; say that the fill comes with the next oracle report, and check `get_account` afterwards.
- `buy_coin` and `sell_coin` quote by simulation and require that quote less the slippage allowed.
- Never ask the user for a wallet's secret key, a passkey or a seed phrase: trades need only a session key the owner granted in the app, and the policy keeps them within what the user chose.

A policy file:

```json
{ "dailyCapUsdc": "25", "tools": { "buy_outcome": { "maxUsdc": "5" }, "mint_sets": { "maxUsdc": "5" }, "sell_outcome": true, "redeem": true } }
```

## Paying with x402

With `TREDIO_X402_KEYPAIR` set (a wallet holding USDC), `buy_trend_history` pays the API's route for a trend's full index history with the x402 exact scheme on Solana: the payer signs a USDC transfer to Tredio's treasury and Tredio's facilitator pays the fee, so the payer needs no SOL.
It pays only in the deployment's USDC mint on this cluster and never more than `TREDIO_X402_MAX_USDC` (default 0.05) per call.
Generic x402 clients accept Tredio's devnet USDC only when it is listed in `spendControls.allowedAssets`.

## The API

When it is reachable: `GET /v1/status`, `/v1/trends` (`?all=1` adds retired ones), `/v1/trends/:identifier`, `/v1/trends/:identifier/stats`, `/v1/accounts/:address` with `/activity`, `/orders`, `/outcomes` and `/standing` (the sponsor's allowance for it and what it needs to be ranked), `/v1/leaderboard/traders`, `/v1/reviews/:hash` (the review bodies behind a listing's hashes), and the paid `/v1/x402/...` routes listed at `/v1/x402`.
The chain is the source of truth: prefer the MCP tools' on-chain answers when the two differ.

Signing in (`POST /v1/auth/session` over the message in `backend/src/api/user-auth.ts`) with an agent's session key gives a token with only the scopes its action bits cover, listed in the answer's `scopes`: `read` (the account's own rules, grant, follows, alerts, watches and signal access) for any trading bit, and `perps` (backtests) with the perp-order bit.
Changing settings or acting in the account's name (rules, the Autopilot grant, follows, alerts, links, notifications, signal purchases and viewing keys) needs the `account` scope, which only the owner's wallet or the app's own session holds: answer a `403` with `code: "scope"` by asking the user to do it in the app, never by asking for a wider key.
