# For judges

Tredio is an attention market on Solana: attention perps and Up/Down series on Tredio's own on-chain order book, on an index that four of six oracle signers must sign before the program records it, one of them in a hardware enclave anyone can check.
This page lists each claim with where to see it and how to check it yourself, then the scope of this build.
Everything runs on Solana devnet with test USDC; explorer links use `?cluster=devnet`.

## In five minutes

1. Open [app.tredio.bid](https://app.tredio.bid) and connect Solflare (or another Solana wallet), or use a passkey.
   One approval opens your trading account and a week-long session key; you never need SOL, because Tredio's sponsor pays the fees.
2. Draw test USDC on the deposit page, open a trend, and buy Up or open a perp.
   The trade needs no second prompt: your session key signs it, within limits the program enforces.
3. Open the status page to see the oracle's signer set, the enclave signer's attestation, the last report and the service fleet.
4. Open any trend that is trading to see its index, the sources behind it and the book; one that matches a Phoenix market (Microsoft, `equity:msft`, matched to Phoenix's MSFT by its ticker) shows that market's price beside its index.
   A trend with fewer than two live sources holds its index and pauses trading until a second source reads it again; the status page counts those apart.
5. Trade from a Blink: open any trend's Share menu and Copy Blink link, or open `app.tredio.bid/blink/<trend>`.
   Any Solana wallet with a little devnet SOL signs one transaction that opens its account, draws test USDC and trades; the card then says what you hold.
6. Clone the repository and run `pnpm install && pnpm verify` to check the claims below against devnet.

## Without any of the team's keys

- `pnpm judge` runs every check below that needs no key, one after another, with a pass or fail line and the time each took, and leaves the working tree exactly as it was (it fails if anything changed); `pnpm judge --quick` runs the chain, enclave and audit checks alone.
- `pnpm claims` checks every claim in the table below: the files it points to exist, the tests it names exist, and every devnet transaction it cites was found and succeeded; [claims.json](claims.json) is the same list as data.
- `pnpm verify --chain-only` reads devnet and checks the on-chain claims: the deployed programs and their build hashes, the config and roles, the signer set and threshold, the newest report's signatures, solvency, settled series, labels and sessions.
  It sends nothing and needs no key.
- Reads go through Tredio's read-only RPC relay (`POST https://api.tredio.bid/v1/rpc`, [backend/src/api/rpc-relay.ts](backend/src/api/rpc-relay.ts)), which forwards a short list of read methods through the API's own RPC keys, with Solana's public endpoint for anything it declines and whenever it is down; each check prints one line saying so.
  Signatures and hashes are checked on your machine, but the account data they are checked against (the deployed program's bytes, the signer set, the multisig, balances) arrives unauthenticated from whichever RPC you read, so the checks are only as independent as that RPC: the relay is Tredio's own server, and `--direct` or your own RPC makes them independent of Tredio.
  Add `--direct` (`pnpm judge --direct`, `pnpm verify --direct`, `pnpm audit:index --direct`, `pnpm claims --direct`, `pnpm verify:enclave --direct`) to read only Solana's public endpoint, so nothing depends on a Tredio server; it is slower, roughly 3 to 4 minutes for `pnpm judge --quick` instead of about 30 seconds, because the public endpoint rate-limits each address.
  With `HELIUS_API_KEYS` or `SOLANA_RPC_URLS` set, the checks use those providers instead.
- `pnpm verify` also runs every TypeScript test, the LiteSVM tests, the program unit tests and the Lean model (when `lake` is installed).
  Database tests skip without `TEST_DATABASE_URL`, and the run says so; point it at a throwaway Postgres to run them too (the API's session scopes, x402 and published-readings tests are among them).
- `pnpm audit:index --hours 24` checks every report and listing of the window from chain data alone, each against the signer set in force when it landed.
- `pnpm verify:enclave` asks the enclave signer for a fresh attestation and checks it against Google's public keys; the image it names is public to pull.
- `pnpm test`, `pnpm typecheck`, `pnpm lint` and `pnpm security` need nothing else; `pnpm build:programs` then `pnpm test:programs` runs the program tests.

## Claims and how to check them

| Claim | Where to see it | How to check |
| --- | --- | --- |
| The index needs 4 of 6 signers | [`programs/tredio/src/registry.rs`](programs/tredio/src/registry.rs) | `pnpm verify` reads the signer set and threshold from the registry and re-checks the newest report; [`oracle.rs`](programs/tests/tests/oracle.rs) shows a report below threshold, with a repeated signer or over other bytes refused. |
| Every report is publicly audited | [`scripts/audit-index.ts`](scripts/audit-index.ts), [`.github/workflows/audit.yml`](.github/workflows/audit.yml) | `pnpm audit:index` fetches each report transaction and verifies every Ed25519 signature over the exact bytes the registry received, as the program counts them, replaying every change of the signer set. |
| One signer runs in an attested enclave | [`deploy/enclave`](deploy/enclave), [`packages/sdk/src/enclave.ts`](packages/sdk/src/enclave.ts) | `pnpm verify:enclave`; the status page shows the same check, and `docker pull us-central1-docker.pkg.dev/tredio-514307/tredio-public/enclave-signer@<digest>` fetches the exact image. |
| Signers count every reading again themselves | [`apps/oracle/src/verify.ts`](apps/oracle/src/verify.ts), [`packages/sdk/src/terms.ts`](packages/sdk/src/terms.ts), [`packages/sdk/src/method.ts`](packages/sdk/src/method.ts) | Each signer fetches the public sources again over each reading's recorded window, with the search terms the trend's listing fixed on chain, and signs only when its own index is within one point and readings it could not count at that moment carry at most half of it; a reading that names nothing to count again is refused outright; an index needs two live sources and no source carries more than half. [`verify.test.ts`](apps/oracle/test/verify.test.ts) refuses a fabricated reading, unbound terms and too little coverage; each signer's `/health` shows its counts. |
| No signer can be asked by another | [`apps/oracle/src/signer-server.ts`](apps/oracle/src/signer-server.ts) | Each signer answers only requests the coordinator signed over the exact body; [`signer-auth.test.ts`](apps/oracle/test/signer-auth.test.ts) refuses unsigned, re-signed, stale, altered and token-only requests. |
| A perp request fills at the report after it, never at a price already on chain | [`programs/tredio/src/instructions/perps.rs`](programs/tredio/src/instructions/perps.rs) | The test `a_known_next_move_cannot_be_traded`; in the team's scripted end-to-end run on devnet (`bun scripts/e2e-devnet.ts`) a 3x long was requested ([`3aju7wk4`](https://explorer.solana.com/tx/3aju7wk4kVNriQL8YWwARz1VVgiA4mqf142eG6Fn3a7DUygGa8Z8JF5c8DGH4cHEQYo9qwjYpLuvLyCsyR8Mg9vk?cluster=devnet)), the next report landed ([`3vyxdCkL`](https://explorer.solana.com/tx/3vyxdCkLTUcyUpPFj18a9q1hqn7jmpqWNFHLnCLHX5hiyadiCUCjw6E8zTqzwgE6vqACLZdzfVYc74tVeBHhBymW?cluster=devnet)), and the request filled at that report ([`63MLG3pp`](https://explorer.solana.com/tx/63MLG3ppkbvwc9dN9WFvtukYDRSDK5eUNTsQmbG2TkPJoafjvsPYE8vaw41UU6jFnoEDsCokT44ijswa1FpfPcLd?cluster=devnet)). |
| Up/Down trades on an on-chain order book | [`programs/tredio/src/instructions/book.rs`](programs/tredio/src/instructions/book.rs) | A session buy that swept the book ([`2rhkpx9f`](https://explorer.solana.com/tx/2rhkpx9f2ZiZZEFgQ5ywi96kyhgejqaGEZagF3ZcLyTFWHg7MsAtN6ZvpA2T4Yke3eCbFgFgN8iaENkYPqYYmEv4?cluster=devnet)); each market is one account whose orders anyone can decode with the on-chain IDL. |
| Every open series is fully backed, and the vault covers what it owes | [`scripts/verify.ts`](scripts/verify.ts) | `pnpm verify` sums every account, series backing, seat, resting order, fee, the perps pool and the coins, and compares the total with the vault's balance; the fuzzer checks the same after every random step. |
| Winnings pay 1 USDC a token | [`programs/tredio/src/instructions/series.rs`](programs/tredio/src/instructions/series.rs) | A redemption of winnings ([`3rqyyY1Y`](https://explorer.solana.com/tx/3rqyyY1YvxEh7G5cnFvU9zLozXry1pkUf1BDhmz51iYGjeERNdQVH2decUXwPSAaY2B96EwMPBWidarkaMYwZbqS?cluster=devnet)); `pnpm verify` checks that every settled series paid the side its settlement index chose. |
| Sessions are enforced on chain | [`programs/tredio/src/state.rs`](programs/tredio/src/state.rs), [`auth.rs`](programs/tredio/src/auth.rs) | Each session has an action bitmask, an end time and a daily USDC cap the program checks on every call; `pnpm verify` counts the active ones, and the tests refuse a spent cap, an expired key, an action outside the grant (`a_session_acts_only_within_its_grant` in [`programs/tests/tests/series.rs`](programs/tests/tests/series.rs)) and a session key that tries to withdraw, revoke or grant itself more. |
| A passkey owns an account | [`programs/tredio/src/auth.rs`](programs/tredio/src/auth.rs) | A passkey sign-up, opening the account and granting the session in one transaction through the secp256r1 precompile ([`5nnzCkiZ`](https://explorer.solana.com/tx/5nnzCkiZD2ZgtWCn6RFVPWvrMYKzCUhUt2NKGqtfG8DzWKCtKzm47P2JV8f8zRdvbibQ3B1Xjy5V8RrHLDJCB2eg?cluster=devnet)); the program's client-data parser is tested on assertions captured from Chromium's virtual authenticator, and the live passkey spec signs up through a real browser authenticator. |
| No SOL needed | [`apps/relayer`](apps/relayer) | The sponsor is the fee payer of the transactions above; it pays only for allowlisted person-facing instructions, a wallet that only sets its own priority fee, as Solflare does, is still sponsored (a withdrawal approved in the Solflare extension, [`2Gpg3iPk`](https://explorer.solana.com/tx/2Gpg3iPkm6ZZ6EGXVYQ4rCRxjx1mBkpJF3tb6QGF7HNoytd2kiUuY9bjL6gWXwo1NQXQ1Tyc7hPZz3idFFPvm651?cluster=devnet)), and one that changes anything else pays its own fee instead ([`5dRvvVMN`](https://explorer.solana.com/tx/5dRvvVMNcp67oBgBh114Jx5AfsraZ8THrVnZu5DwpXdbrRXqeSPbJw9iCsJrBG8AbcMiZqNmpxMhvstAz169uqPC?cluster=devnet)). |
| Fake accounts gain little, with no identity check | [`backend/src/activation/puzzle.ts`](backend/src/activation/puzzle.ts), [`packages/sdk/src/standing.ts`](packages/sdk/src/standing.ts), [`apps/relayer/src/allowance.ts`](apps/relayer/src/allowance.ts) | A sign-up solves a proof of work bound to the new account (about a million SHA-256 hashes, in Web Workers while the passkey prompt is up) before the API signs its ticket, and each account a network opens in an hour after its first three doubles it; `GET /v1/accounts/<account>/standing` shows the sponsor's allowance growing with days traded and volume; the trader and caller boards rank only accounts with a record. |
| No single key can change the programs | [`scripts/squads.ts`](scripts/squads.ts), [`programs/scripts/deploy.sh`](programs/scripts/deploy.sh), [`scripts/verify.ts`](scripts/verify.ts) | `pnpm verify` reads the multisig's vault, its 2-of-3 threshold and its members from chain data, and `bun scripts/squads.ts status` shows both programs under the vault; `tredio` was handed to the vault ([`4gsSP4ym`](https://explorer.solana.com/tx/4gsSP4ymEyfkFBmHJHyyqUhbkzsvBeCSvmokVeqZEdPxDfhv9T4GsYBWoyJn1JaDd3nPkhsxKMPFZ2Y69DAenz5V?cluster=devnet)) and then upgraded to its own reproducible build through a proposal two members approved ([`4icJKU3T`](https://explorer.solana.com/tx/4icJKU3TYVMHKnEE48PmB3r96cEEj4yVVGJ8gVhvvmi3zT9WnEnhNW1fv9pWVMnHuMgauHHNPfMXDGL8bd8TVVjt?cluster=devnet)), after the deployer alone and a single approval were both refused. |
| Every live trend is a Blink | [`backend/src/api/blinks.ts`](backend/src/api/blinks.ts), [`packages/sdk/src/blink.ts`](packages/sdk/src/blink.ts), [`frontend/app/actions.json/route.ts`](frontend/app/actions.json/route.ts), [`frontend/src/features/blink/BlinkView.tsx`](frontend/src/features/blink/BlinkView.tsx) | A new wallet's one transaction, signed and paid by the wallet, that opened its Tredio account, drew test USDC, deposited and bought Up ([`5r2M1x7p`](https://explorer.solana.com/tx/5r2M1x7pmMPU1tpmUGKzt92GRcGZnpyxC2Y6PkhWHD8cZMZuVZ2yuELU3fh99zuy5JvwNTS45Nxi5D2158GKmfW5?cluster=devnet)); `bun scripts/blink-e2e.ts` repeats it from a new wallet, [`blinks.test.ts`](backend/test/blinks.test.ts) checks the action's shape and transaction, and `frontend/e2e/blink.live.spec.ts` trades through the app's Blink viewer. |
| Solflare is supported | [`frontend/src/lib/account/wallets.ts`](frontend/src/lib/account/wallets.ts) | The app lists Wallet Standard wallets with Solflare first. |
| The deployed programs are this source | [`deployments/devnet.json`](deployments/devnet.json) `builds` | `pnpm verify` compares each deployed executable's sha256 with the reproducible build's; [SECURITY.md](SECURITY.md#the-deployed-code-is-this-source) has the commands to rebuild. |
| The IDLs are on chain | The program's page on the Solana Explorer | Published through the program metadata program; `anchor idl fetch` returns the same IDL as [`programs/idl`](programs/idl). |
| The money rules are proved | [`proofs/`](proofs/README.md) | `cd proofs && lake build && lake env lean Axioms.lean`: 15 theorems on Lean's standard axioms only; `cargo test --release --test model` in `programs/tests` binds the model to the program. |
| Trend coins open with their first buy | [`programs/tredio/src/instructions/coins.rs`](programs/tredio/src/instructions/coins.rs) | A coin's curve created together with a session buy ([`244oKGxy`](https://explorer.solana.com/tx/244oKGxyPrK1PT5UXy7v81imA8m2D8b7ErFHLN6uFEtuy9xvzpvWfJWKGrY2P39zqP9xr3Hg19DapUNkegZwQPSC?cluster=devnet)). |
| Autopilot trades only through a session the owner grants | [`apps/autopilot`](apps/autopilot), [`packages/autopilot`](packages/autopilot) | A grant to Autopilot's key with a 50 USDC daily cap and Autopilot's actions only ([`4vmBaz7L`](https://explorer.solana.com/tx/4vmBaz7LBAEefnBhcYucxUxdt15yMmwyYdy64qM9uZTnqzgDJvgjLN8Gsdnv4NcAP4SbYV36pbqGvdvwVc54js5K?cluster=devnet)); the executor re-reads the session before every trade and pauses the rule when it ends. |
| Paid signals are committed before anyone can read them | [`backend/src/signals`](backend/src/signals) | A leader's commitment memo ([`5jvQSuaQ`](https://explorer.solana.com/tx/5jvQSuaQGu9p7nRzGMuT3482gL2W1Xqa41n7wFku8qaFhv3UZtowcvCHakCCecrFeGj4gAHfkAJk5XEYqxmTr8j4?cluster=devnet)) and a buyer's early-access payment ([`5jaH1YZX`](https://explorer.solana.com/tx/5jaH1YZXtMcgwnc7HzWgFxiQvECqGNXjav6QoZGqLEBZv7azUpTHvjVrX2bLrfNm9eQiuP8jEKyim99P8D5ZuymC?cluster=devnet)). |
| Attention sits beside price | [`backend/src/markets/phoenix.ts`](backend/src/markets/phoenix.ts), [`frontend/src/features/trend/MarketCard.tsx`](frontend/src/features/trend/MarketCard.tsx) | A trend matching a Phoenix perpetual shows its mark price, funding and open interest and both series on one percent axis; read only, from Phoenix's public API. |
| Agents can verify and pay | [`packages/mcp`](packages/mcp/README.md), [`backend/src/x402`](backend/src/x402) | The MCP server's `verify_index` checks a value's signatures itself; `GET /v1/x402` lists the paid routes, settled as USDC transfers on Solana through the sponsor. |

## Tracks

- **Perps and Prediction Markets.** Attention perps filled at the next report, and Up/Down series on an on-chain order book, both settled in USDC by one program.
- **Solflare.** The app offers Solflare first among Wallet Standard wallets, and a wallet that adds its own instructions still trades, paying its own fee.

## Scope

### Devnet today

Everything above runs on Solana devnet with test USDC from the `tredio_faucet` program.
[MAINNET.md](MAINNET.md) lists what changes on mainnet; nothing is deployed there.
On devnet the program also allows 15-minute test series beside the 24-hour and 7-day ones.

### Who runs what

- The six oracle signer keys are all run by the Tredio team, each on its own Google Cloud machine in a different region (`signer-1` to `signer-6.tredio.bid`).
  The sixth runs in Confidential Space and makes its key in memory: `pnpm verify:enclave` checks Google's attestation that it runs the recorded image on AMD SEV hardware with no operator access, and that its key is in the registry's signer set.
- The house market maker (label 1), the team's demo traders and every test account (label 2) are labelled on chain, so the app tags them and `pnpm verify` counts accounts by label.
- The upgrade authority and the program's admin are a Squads multisig's vault that needs 2 of 3 members, whose keys the team holds on devnet; replacing the signer set, changing parameters or resuming a paused area is a proposal two members approve (`bun scripts/roles.ts` shows who holds each role).
  Until then that one key can replace the oracle's signer set, so the 4-of-6 threshold rests on it as well.

### By design

- Perps on a trend's underlying asset through Phoenix are not offered: Phoenix's perps run only on mainnet and need its co-signature to open, so they cannot be shown honestly on devnet.
  Tredio reads Phoenix's public market data instead, to set a trend's attention beside its market's price.
- Tredio never holds a wallet key or a passkey, and never matches orders off chain.
