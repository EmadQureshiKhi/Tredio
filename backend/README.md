# Tredio backend

The Bun and Hono API on Postgres behind the Tredio app on Solana.
It runs the trend radar and its AI review, the attention collector the oracle coordinator reads, sign-in, Autopilot, social calls, paid signals, alerts, push, activation tickets, the x402 paid routes, the waitlist and the status views.
It never writes an index: the oracle's signers do, on chain.
The [root README](../README.md) explains the project as a whole.

## How it fits

- Chain reads go through `@tredio/sdk` and its Helius RPC pool, at `confirmed`, against `deployments/<cluster>.json` (`SOLANA_CLUSTER`).
- Trends come from the registry account (its 64 slots, each with a ring of the last 96 checkpoints) and each trend's own account; the history job mirrors the checkpoints into Postgres.
- Account history, leaderboards and trend statistics come from the indexer's Postgres schema (`INDEXER_DATABASE_URL`, `INDEXER_SCHEMA`); statistics leave out the team's house and demo accounts (`label` 1 and 2) and give the demo traders' figures apart (trend stats' `demo`; `?demo=1` answers for a trend only they traded), the trader leaderboard lists the demo traders that have a record beside people, in the room people leave, with their label (never the house; `/v1/autopilot/leaders?demo=1` does the same for copy leaders), and every account, caller, thread and signals channel answer carries the label of the trading account behind it.
- Sign-in: the account's wallet or one of its unexpired session keys signs a short message; the key is read on the account and checked again on every request (cached 30 seconds).
  The token records whether the wallet or a session signed and the session's action bits, and every signed-in route declares a scope (`signedIn("read" | "perps" | "account" | "any")`, `src/api/user-auth.ts`): the wallet and a session holding every action bit (the app's own) hold all of them, a narrower session (an agent's) reads and, with the perp bit, backtests, and nothing else (`@tredio/sdk` `apiScopes`, tested in `test/scopes.test.ts`).
  A signature that carries only a timestamp (an app or vault sign-in, an admin request, a signed profile, call, post or signals channel) works once: its hash stays in `used_signatures` until its window has passed, and the same signature sent again, in base64 or base58, is refused.
- Owner approvals (following, enabling a rule, linking a caller identity) need a fresh wallet signature or passkey assertion over the approval's digest.
- The AI review uses Claude through Anthropic's Messages API when `ANTHROPIC_API_KEY` is set, and otherwise any OpenAI-compatible chat-completions endpoint (`AI_API_BASE`, `AI_API_KEY`, `AI_MODELS`); the exact request and response bodies are stored, a listing records their SHA-256 on chain, and `GET /v1/reviews/<hash>` serves them so anyone can hash and compare.
  Without a key the radar still proposes candidates, which wait for a reviewer without an AI review.
- Autopilot trades Tredio's attention perps through a session each account grants the executor's key (`AUTOPILOT_SESSION_KEY`), limited on chain to Autopilot's actions, an expiry and a daily cap.
- Paid signals are committed in SPL Memo transactions the backend's own key sends (`SIGNALS_MEMO_KEY`); early access is a deposit into the leader's trading account in a transaction whose memo names the leader and the buyer.
- x402: the sponsor service is the facilitator (`X402_FACILITATOR_URL`); payments are USDC to the deployment's treasury, and agents opt in to the devnet test USDC with `spendControls.allowedAssets`.
- The read-only RPC relay (`POST /v1/rpc`, `src/api/rpc-relay.ts`) lets `pnpm judge` and the other public checks read fast without a key: JSON-RPC 2.0, single or batch (50 at most), an allowlist of read methods (no sends or simulations; getProgramAccounts only over Tredio's programs with a discriminator filter), forwarded through the same pool and Helius keys as the API's own reads and never to the public endpoint, each answer's bytes passed through as they came.
  Limits: 64 KiB a request, 4 MiB an answer and 8 MiB a batch, 20 s an upstream call, 32 calls at once, and units (getProgramAccounts 10, other reads 1) of 1,200 a minute and 3,000 a day per client address (a `pnpm judge` run uses about 320) and `RPC_RELAY_UNITS_PER_DAY` (default 50,000, which Helius bills as as many credits; 0 turns it off) overall; it is off without `HELIUS_API_KEYS` or `SOLANA_RPC_URLS`.
  Errors it makes itself carry `data.relay`, so the SDK's pool reads that request from Solana's public endpoint instead; logs name the method and the kind of failure, never an upstream address.

## Run

```bash
pnpm install       # from the repository root
bun run dev        # port 4000; applies src/db/schema on start
bun run test       # database tests need TEST_DATABASE_URL (they work in schemas of their own) and are skipped without it
bun run typecheck
```

Copy `.env.example` to `.env` and fill in what you use first.
`BACKGROUND=off` or `JOBS_OFF=radar,collector` turns loops off, for example without source keys.
