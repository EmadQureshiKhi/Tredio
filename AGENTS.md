# Working on Tredio

Tredio is an attention market on Solana: six oracle signers (one in a Confidential Space enclave) score trends from 0 to 100, the `tredio` program records a report only with four of their signatures, and trading accounts owned by a wallet or a passkey trade that index through session keys (attention perps, Up/Down series on an on-chain order book, trend coins).
This file is for AI agents and engineers working in the repository.
The product overview is in [README.md](README.md); the judges' checklist is in [JUDGES.md](JUDGES.md).

## Layout

- `programs/`: the Solana programs (Anchor 1.2.2, one Cargo workspace): `tredio` (accounts, sessions, registry, series, book, perps, coins) and `tredio-faucet` (devnet test USDC).
  `programs/tests` holds the LiteSVM suite, the fuzzer, the model's differential tests and the cutover rehearsal (`cutover.rs`, ignored by default: it needs `TREDIO_OLD_SO`, the build before a release, and `TREDIO_DUMPS` from `bun scripts/dump-cutover.ts`); `programs/idl` the IDLs; `programs/scripts/deploy.sh` the devnet release.
  The registry and the pool grow only by appending (`programs/tredio/src/ext.rs`: `resize_registry`, `resize_pool`); an account not yet grown reads as having no extension, and every rule the extensions hold is off until the admin sets it (on devnet the haircut, opens that always fill, the insurance share and the enclave rule are on since 2026-12-07).
- `proofs/`: the Lean 4 model of the money rules.
- `apps/`: Bun services, each with `/health`, `/live`, a `Dockerfile` and a `.env.example`: relayer (4100, the sponsor and the x402 facilitator), keeper (4200), market-maker (4300), autopilot (4400), topup (4500, the fleet refill), oracle (4600, the coordinator; signer servers 4611 to 4615 under `pnpm dev`), indexer (4700), activity (4900, the demo traders the team runs, labelled on chain: they trade, and through the API call trends, post, sell and buy signals, copy each other and run Autopilot rules with their own keys; personas and keys in `TREDIO_KEYS/activity`).
- `backend/`: the Hono API on Postgres (4000): radar, AI review, sign-in, Autopilot, social, paid signals, deposits, status, x402, the enclave check, Phoenix market context for trend pages (`src/markets/phoenix.ts`, read only), and a read-only RPC relay for the public checks (`POST /v1/rpc`, `src/api/rpc-relay.ts`).
- `frontend/` (the app, 3000), `admin/` (operator console, 3001), `landing-page/` (tredio.bid, with `/security` and `/source`): Next.js.
- `packages/`: `sdk` (`@tredio/sdk`: the Codama client generated from the IDLs, PDAs, the RPC pool, signed bytes and precompile instructions, audit helpers; `@tredio/sdk/browser` for the browser), `autopilot` (rule engine, copy-trading, sealed signals), `mcp` (MCP server).
- `skills/tredio/SKILL.md`: the agent skill for using Tredio.
- `scripts/`: `dev.ts` (run the stack), `verify.ts`, `verify-enclave.ts`, `audit-index.ts`, `recompute-index.ts` (`pnpm recompute`), `security.ts`, `bootstrap-devnet.ts` (idempotent setup), `e2e-devnet.ts` (one full flow), `set-signers.ts` (rotate the enclave's key in, moving the enclave rule to it in the same proposal), `extend-state.ts`, `enclave-rule.ts`, `set-fair-params.ts`, `perp-rules.ts` (register and reconcile positions, set the perp rules, reset the aggregates) and `retire-trends.ts` (the release of 2026-12-07's calls), `dump-cutover.ts` (the rehearsal's dumps), `squads.ts` (the Squads multisig that holds both programs' upgrade authority: status, create, hand-over, upgrade), `blink-e2e.ts` (a Blink end to end from a new wallet), `label-demo.ts` (label the team's bots and test accounts), `judge.ts` (`pnpm judge`), `claims.ts` (`pnpm claims`), `x402-demo.ts`, `signals-demo.ts`; `lib/read-rpc.ts` picks where the read-only checks read.
- `deploy/`: Docker Compose for the hosted services and the signer hosts.
- `deployments/devnet.json`: every program id, account, role, the signer set and the build hashes; `deployments/mainnet.json` is the plan.
- `assets/`: the brand sources and scenes (`assets/brand`) and the README's figures (`assets/readme/make_readme_art.py`).

## Commands

```bash
pnpm install
pnpm judge                     # every keyless read-only check with timings (chain, enclave, audit, recompute, tests, typecheck, lint); leaves the tree as it was
pnpm judge --direct            # the same, reading only Solana's public endpoint (no Tredio relay; minutes slower)
pnpm claims                    # every claim in JUDGES.md: its files, tests and devnet transactions checked (claims.json is the same list as data)
pnpm test                      # every TypeScript package's tests
pnpm typecheck
pnpm lint
pnpm build:programs            # both programs and the CPI test fixture (programs/tests/cpi-proxy, never deployed), to programs/target/deploy
pnpm test:programs             # LiteSVM suite, fuzzing and the model's differential tests (needs the built programs and `cd proofs && lake build`; TREDIO_SKIP_MODEL=1 skips the model's tests on purpose)
pnpm test:programs:extended    # the same suite with every registry and pool grown at creation (TREDIO_EXTENDED=1), as on devnet since the release of 2026-12-07
pnpm security                  # the programs' static rules, Clippy security lints, Solana Fender, cargo-deny, cargo-audit
pnpm verify                    # devnet: programs, build hashes, signers, the newest report, solvency, settled series, then every test
pnpm verify --chain-only       # the devnet checks alone
pnpm audit:index --hours 24    # every report and listing of the window, signatures checked from chain data
pnpm dev                       # the services, API and app against devnet (each one with a .env)
bun scripts/e2e-devnet.ts      # one full flow on devnet, with an explorer link per transaction
```

- Toolchain: Agave CLI 4.1.2 and platform tools v1.57 (`NO_DNA=1 cargo-build-sbf --tools-version v1.57`), Anchor 1.2.2, Bun, Node 22, pnpm; Lean through elan for `proofs/`.
- Database tests (backend, Autopilot, indexer) need `TEST_DATABASE_URL`, a Postgres database they may truncate; without it `pnpm test` skips them with a notice.
- `FUZZ_RUNS` and `FUZZ_STEPS` size the fuzzer (`cd programs/tests && FUZZ_RUNS=200 FUZZ_STEPS=80 cargo test --release --test fuzz`).
- The program's admin is the Squads vault too: admin calls (`set-signers`, `set-params`, `set-max-oi`, resuming in `pause`, `enclave-rule`, `set-fair-params`, `perp-rules`, `retire-trends`) go through `scripts/lib/admin.ts`, which proposes them and has two members approve; `bun scripts/roles.ts` shows the admin, the vault and the operator. The operator key (`operator.json`) labels accounts (`label-demo`, `E2E_LABEL_KEYPAIR`, the market maker's and activity's label keys) and pauses areas (`bun scripts/pause.ts perps --send`), never resumes them. `bun scripts/fund-pool.ts <usdc> --send` adds test USDC to the perps pool the live trends share; `bun scripts/upgrade-accounts.ts` rewrites first-layout trading accounts.
- Program releases go through the Squads multisig: `programs/scripts/deploy.sh devnet` writes the buffer and `bun scripts/squads.ts upgrade` takes it through two member approvals (member keys `squads-member-1..3.json` in `TREDIO_KEYS`); `bun scripts/squads.ts status` shows who may upgrade each program.
- Reproducible builds: `solana-verify build --library-name <name> --cargo-build-sbf-args=--tools-version=v1.57 "$PWD/programs"` in Docker (pass an absolute path); `programs/scripts/deploy.sh devnet` builds, deploys, compares hashes and publishes the IDL, and `REUSE_BUILD=tredio=<sha>,tredio_faucet=<sha>` skips the hour-long builds.
- After changing a program's interface, rebuild its IDL into `programs/idl`, then regenerate the SDK's client from it (`cd packages/sdk && pnpm generate`).
- Live browser specs: `frontend/e2e/*.live.spec.ts` and `admin/e2e` run against a local stack on devnet and send devnet transactions.
- CI ([.github/workflows/ci.yml](.github/workflows/ci.yml)): TypeScript on Postgres, the programs with the pinned toolchain, `pnpm security` and the Lean model; [audit.yml](.github/workflows/audit.yml) runs `pnpm audit:index --direct` hourly.
- Where the read-only checks (`judge`, `verify`, `audit:index`, `recompute`, `claims`, `verify:enclave`) read: `HELIUS_API_KEYS` / `SOLANA_RPC_URLS` when set; otherwise Tredio's read-only relay (`https://api.tredio.bid/v1/rpc`, or `TREDIO_RPC_RELAY`), with Solana's public endpoint for whatever the relay declines or while it is down; `--direct` reads only the public endpoint.
  The relay forwards an allowlist of reads (`RELAY_METHODS` in `backend/src/api/rpc-relay.ts`) through the API's own keys, never sends, and is capped per address and per day (`RPC_RELAY_UNITS_PER_DAY`); a script that starts calling a new RPC method needs it added there, or those reads fall back to the slower public endpoint.

## How the pieces trust each other

- The registry accepts a listing or report only with Ed25519 signatures, checked by the precompile, from a threshold of distinct members of its signer set over the exact bytes of the registry instruction (signatures and keys inside the precompile instruction, the message at offset 12 of the registry instruction's data), and a run id no more than 600,000 ms ahead of the chain's clock.
  With the enclave rule on (the registry's extension), a report without the attested enclave key waits for 600 s of its silence (Squads proposal 28; longer than the 420 s heartbeat) and holds each update within 20% of the last index it signed (`FallbackReport`), and every listing needs it; `set_signers` refuses a set without the attested key.
- A trading account is a PDA owned by a wallet or a passkey; owner requests from a passkey carry a WebAuthn assertion verified through the secp256r1 precompile over SHA-256 of `tredio/owner/v1` and the request.
- A session key may do only the actions in its bitmask, until its end, within a daily USDC cap; session orders are anchored within 0.10 USDC of the index's implied value; a session cannot grant, revoke or withdraw.
- The sponsor signs only as fee payer, for allowlisted person-facing instructions, after simulation and within its budgets; an account opened on the sponsor's rent needs an activation ticket the backend signs, and the backend signs one only for a solved sign-up puzzle bound to that account (`backend/src/activation/puzzle.ts`).
- What the sponsor pays per account is that account's allowance (`packages/sdk/src/standing.ts`): it starts small and grows with days traded and volume (volume adds at most 0.05 SOL a day; an account opened on its own rent needs a day with trades, and such accounts share a fifth of the sponsor's budget, x402 settlements a tenth); nothing in a sponsored transaction may pay the sponsor back (so `closePosition` is the keeper's); the sponsor reads on chain which account a transaction acts for (that account's wallet or a live session must sign; an opening or a passkey request is booked to its account only once its simulation passes), asks the API (`API_URL`) for that account's standing, and counts all of an account's keys together (`apps/relayer/src/sponsor.ts` `actingFor`).
  The same standing gates the rankings (traders and callers rank only with a record) and how many trend links an account may propose a day.
- API sign-in is a signed message by the account's wallet or an active session key, read on chain; admin sign-in needs an allowlisted wallet.
  The token records which key signed and its action bits, and every signed-in route declares its scope (`signedIn(scope)` in `backend/src/api/user-auth.ts`, the mapping in `packages/sdk/src/session.ts` `apiScopes`): only the wallet or a session holding every action bit (the app's own) changes settings or acts in the account's name; a narrower session reads, and backtests with the perp bit; each request re-reads the key on chain (30 s cache), so a revoked, expired or narrowed session limits its tokens.
  A new signed-in route must pick a scope; add it to `backend/test/scopes.test.ts` `ROUTES`.

## Conventions

- Never hardcode a program id or account: read `deployments/<cluster>.json` (through `@tredio/sdk` or each app's config).
- One switch: `SOLANA_CLUSTER` in every service and `NEXT_PUBLIC_SOLANA_CLUSTER` in the console; the app imports the deployment file in `frontend/src/lib/config.ts`; code that differs on mainnet carries a `#mainnet` comment.
- Units: USDC, outcome tokens and coins have 6 decimals; the index has 6 decimals (1,000,000 is one point).
- Each source's reading window lives in one table, `SOURCE_MAX_AGE_SEC` in `packages/sdk/src/sources.ts`, and the index method in `packages/sdk/src/method.ts` (with the source requests in `readings.ts` and the terms a listing binds in `terms.ts`); changing any of them changes what every signer computes, so the backend's collector, the coordinator, all five signer hosts and the enclave (a new image, so a new key and `set-signers`) update together.
- A method change is a new `METHOD` whose `transition` names the previous one with a dated switch (`fromSec` equal to `toSec`), so hosts can take it one at a time before the switch and old reports stay recomputable; pause perp opens, series and the book across the switch. A change of scale goes by listing time instead (`listedFrom` on a source in `packages/sdk/src/method.ts`, compared with the slot's `created_at`): it leaves listed trends as they are and needs no pause, but every signer and the coordinator must run it before its date; `measure` takes the trend's listing time, which signers read from their own registry read. No method rule may move an index with the clock alone (readings are held until their source sends a newer one): perps fill at the next report, so a move anyone can compute ahead is a free trade against the pool.
- Signers count every reading again over its recorded window (`apps/oracle/src/verify.ts`) and refuse terms the trend's listing does not bind: never measure a trend with keywords other than the collector's bound ones.
- Signer hosts and the enclave authenticate the coordinator by its signature (`COORDINATOR_KEY`); `SIGNER_TOKEN` is only for a local stack.
- Accounts the team runs (house, bots, test accounts) carry an on-chain label; label new ones with `bun scripts/label-demo.ts set`, and live test runs label theirs when `E2E_LABEL_KEYPAIR` is set.
  Statistics count people only (trend stats give the demo traders' figures apart, `demo`); the trader leaderboard lists demo traders with a record beside people, in the room people leave; every API answer that names an account or a caller carries its label for `<AccountTag>`.
- RPC goes through the SDK's pool: Helius keys from `HELIUS_API_KEYS` first, rested on a 429, then Tredio's relay when one is given (`relayUrl`), the public endpoint last.
- Program errors come back as Anchor error names; the app and the SDK map them to messages, so decode the error rather than matching log text.
- A `place` that may rest names the weakest maker seat's owner (its trading account and position, as remaining accounts; SDK `seatTakingAccounts`) whenever every seat is taken, or it cannot rest; the program takes that seat only for a rest that locks more and credits its owner everything the seat held.
- Every `execute_perp`, `settle_retired` and `liquidate` names the position's count marker as its first remaining account (SDK `withCountMarker`): once the pool is extended, a position filled before its aggregates began cannot close without it. The keeper registers such positions and reconciles their slots on its own.
- Anything that prices Up or Down (pruning, quotes, session bands) uses the registry's fair-value parameters (`fetchRegistryWithExtension`, or `fetchFairParams` in a browser), never the bare constants.
- After a rollback of the program past `resize_pool`, send `reset_perp_aggregates` with the upgrade back (`bun scripts/perp-rules.ts --reset`): the old program fills and closes positions without the aggregates.
- Every service exposes `/health` (detailed) and `/live` (process up).
- Solana Actions (Blinks) live in `backend/src/api/blinks.ts` with their own CORS (any origin), mounted before the API's CORS; the visitor's wallet signs and pays, never the sponsor; the transaction is built in `packages/sdk/src/blink.ts`, and the app's viewer is `/blink/<trend>`.
- Moderation hides calls and posts (`hidden_at`) and never deletes them; every public read filters `hidden_at IS NULL`.
- Any route that serves a listed trend's readings, free or paid, serves only those taken by its last report (`created_at <= trend.updatedAt`, as `store.latestAsOf` does): a later reading is an input of the next report.
- Keys live outside the repository (`TREDIO_KEYS`, default `~/.config/tredio-solana/<cluster>`) and are never printed; secrets live only in gitignored `.env` files, and every app ships a `.env.example`.
- Pass `--keypair` and `--url` to every Solana CLI command rather than changing the CLI's global config.
- Prose and docs: no em dash; in long Markdown, one sentence per line.
- Lines are long (about 160 columns) and code is not run through Prettier at its default width; match the file you are in.
- Run `pnpm verify` and the touched packages' tests before you call a change done.
