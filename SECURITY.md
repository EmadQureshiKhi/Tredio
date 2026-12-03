# Security

This file is the security case for Tredio's Solana programs and the services around them: what is trusted, what the programs enforce, how the code is checked, what the checks found and what is not covered yet.
To report an issue, see the last section.

## Threat model

Tredio holds people's USDC in one program-owned vault, so the program is written to stay right when everything around it fails or lies.

| Who | Trusted to | What stops them if they misbehave |
| --- | --- | --- |
| Oracle signers | Report honest index values. | The registry needs a threshold of distinct signers (4 of 6, one of them in an attested enclave) over the exact report bytes; each move is clamped to `maxMoveBps` of the last value; reports must be newer than the last run and no further in the future than `maxFutureSkew`; the hourly public audit re-checks every signature. A colluding threshold could still report a wrong value inside the clamp. |
| The sponsor (fee payer) | Pay fees and rent. | It signs only as fee payer; the program authorises every account change by the owner's or a session's signature, never by the payer. Its allowlist only limits what it pays for. |
| Session keys | Trade within their grant. | The program checks each action against the session's action bits, its end time and its daily USDC cap, and anchors session orders to within 0.10 USDC of the index's implied value; a session cannot grant or extend sessions. |
| The keeper and anyone else | Crank settled work. | Every crank uses state the program already holds (the report on chain, an expired timestamp); none takes a price or an amount from the caller. |
| The admin key | Configure the program. | It cannot move USDC out of a trading account through any instruction. It is also the upgrade authority on devnet, which could replace the code; [MAINNET.md](MAINNET.md) moves that authority behind a multisig. |
| The app and the backend | Show the truth. | Nothing they say moves money: balances, positions and the index are read from chain, and `pnpm verify` and `pnpm audit:index` check the program's state directly. |

## What the programs enforce

- **Accounts.** A trading account is a PDA owned by a wallet or a passkey.
  Owner requests from a passkey carry a WebAuthn assertion that the program verifies through the secp256r1 precompile, over SHA-256 of a domain tag and the request, with the deployment's relying party; high-S signatures and replays are refused.
- **Sessions.** At most four session keys per account, each with an action bitmask, an end time (at most 30 days) and a daily USDC cap that rolls at the UTC day.
- **The registry.** Listings and reports need a threshold of distinct members of the signer set, each verified by the Ed25519 precompile over the exact bytes of the registry instruction (the program reads the precompile instruction and checks that every signature points at its own data).
  Run ids only increase, stale and future reports are refused, and each move is clamped.
- **Series.** Minting a complete set takes exactly 1 USDC; an open series' Up supply, Down supply and backing stay equal; settlement happens once, only after the chain passes the expiry, on the index recorded for it, and a missing value voids the series so every set redeems for 1 USDC.
- **The book.** Fills happen at the maker's tick, the taker pays the fee on filled USDC only, a capped sweep never leaves a crossed remainder, and session orders are anchored.
- **Perps.** A request fills at the next report after it, so nobody trades on a known move; a request that is not filled before its deadline refunds; open interest is capped by the pool and by the trend's attention; liquidation pays the keeper a reward and never the owner.
- **Coins.** Every sold coin stays redeemable against the curve; the floor only rises; graduation moves the reserve into a pool whose liquidity is locked.
- **Initialisation.** Only the program's upgrade authority can initialise the configuration and the faucet.

## The deployed code is this source

Both programs are built as SBPF v3 with `solana-verify` in the Solana Foundation's verifiable-build image (platform tools v1.57), so a commit always gives the same bytes.
Since SIMD-0500 (devnet epoch 1224) a cluster refuses to deploy SBPF v0, v1 or v2 programs, so the build targets v3.
[programs/scripts/deploy.sh](programs/scripts/deploy.sh) builds, deploys, compares the deployed program's hash with the build, and publishes the IDL on chain.
`pnpm verify` checks that the deployed executables hash to the values in [deployments/devnet.json](deployments/devnet.json).

```bash
solana-verify build --library-name tredio --arch v3 --cargo-build-sbf-args=--tools-version=v1.57 "$PWD/programs"
solana-verify get-executable-hash programs/target/deploy/tredio.so
solana-verify get-program-hash HLQE2bR9SvDDbk3UeksqdZkAUdVbt3CttV6ycWdeGRhN --url devnet
```

| Program | Executable sha256 |
| --- | --- |
| `tredio` | `97e701cc7fb4b2d63dd70fb12a21a38a3e52bd99ae20ca1732e3a32535d1c888` |
| `tredio_faucet` | `4713b25aa7fa1ee11ebfff0b1440df93d27a2f94ea67905a5798147d27d682cb` |

Each program embeds a `security.txt` naming security@tredio.bid, [tredio.bid/security](https://tredio.bid/security) and [tredio.bid/source](https://tredio.bid/source).

## Tests

`pnpm test:programs` runs 48 LiteSVM tests against the compiled programs, with mainnet's active feature set and the real Ed25519 and secp256r1 precompiles, and 20 unit tests run inside the program crate.

| Suite | What it covers |
| --- | --- |
| `accounts.rs` | Sponsored openings need a ticket, self-paid ones do not; deposit, session and withdraw; the faucet's daily limit; sessions with their own limits; only the upgrade authority initialises. |
| `passkey.rs` | A real Chromium virtual-authenticator assertion verifies; replays, high-S signatures and other passkeys are refused. |
| `oracle.rs` | Listings need the threshold; reports update, clamp and refuse (below threshold, a repeated signer, other bytes, a replayed run, a stale report); trends cool and retire. |
| `series.rs` | A series from open to payout; ties go Down and missing values void; new risk needs an active, fresh trend; outcome tokens to a wallet and back; a session acts only within its grant (an action outside it and an expired key are refused). |
| `attacks.rs` | One test per attack: withdrawing from another's account (after gifting into it, or with a fake token program), a withdrawal into the vault, another mint's tokens as a deposit, substituted market, registry and series accounts, a session moving value out, paying twice or not at all, redirected perp rent and early fills, the session cap across midnight, and a test for each fix below that failed before it. |
| `book.rs` | Maker-taker fills and fees; sessions are anchored and owners are not; a capped sweep never rests across the book; a 40-fill sweep's cost; an expired market is cleaned up and closed. |
| `perps.rs` | Open and close at the next report; a known next move cannot be traded; requests refund after their deadline; liquidation pays the keeper; open interest caps. |
| `coins.rs` | Buy, sell and curation shares; the floor follows peak attention; graduation and the pool; coins to a wallet and back. |
| `fuzz.rs` | Random sequences across four traders: mints, redemptions, orders, cancels, collects, reports, perp requests, fills, closes, liquidations and added margin, coin buys and sells on the curve and in its graduated pool, graduation, floor syncs, pool deposits, withdrawals and deposits. After every step the vault equals what is owed (the coin curve's reserves and pool included), token supply equals what is held, no book is crossed, the pool's margin and open interest equal the open positions', every coin sold is held and the curve can buy all of them back, and after graduation holdings plus the pool's coins never change. `FUZZ_RUNS=2000 FUZZ_STEPS=300` ran 523,270 steps (408,161 accepted by the program, 1,920 graduations) with every invariant holding. |
| `model.rs` | Differential tests against the Lean model's executable: 3,000 random clamp inputs, 3,000 random taker fees, and random mint, redeem, settle and payout sequences, must answer exactly as the program does, refusals included. |

### The Lean model

[proofs/](proofs/README.md) models the rules that move USDC, in Lean 4 with no libraries.
Its 13 theorems prove that a series' backing covers what it owes after any sequence of operations and that open supplies stay equal, that the registry's clamp stays within its limit, that perp settlement conserves value and pays at most the equity and the pool, that funding received never exceeds funding paid, that book fills conserve USDC and tokens, and that the taker fee never exceeds the fill and never rounds below the exact rate.
`lake env lean Axioms.lean` prints the axioms each theorem rests on: only `propext`, `Quot.sound` and `Classical.choice`, so no `sorry`.
The model is tied to the program by `model.rs`; it is not a proof about the deployed bytes.

## Adversarial review

The programs were read in full as an attacker with a funded wallet, a session key (their own or a leaked one), any number of accounts and any transaction they can craft.
Each finding was fixed and has a test in `attacks.rs` that failed against the program before the fix.

| # | Severity | Finding | Fix | Test |
| --- | --- | --- | --- | --- |
| F1 | Low | The book's taker fee rounded down, so tiny fills paid none and split trades avoided fees. | The fee rounds up; the Lean model's fee rounds up too and is checked against the program. | `f1_the_taker_fee_rounds_up` |
| F2 | Medium | One-lot orders at the worst tick could fill a book's 128 places for a fraction of a cent and lock every other maker out. | A rest that locks under 0.10 USDC does not rest; a full book gives way to a strictly better price (the worst order goes back to its seat); a rest that cannot rest is dropped with `OrderSkipped` instead of failing, so fills stand. | `f2_dust_cannot_fill_the_book` |
| F3 | Low | The perp close fee and the maintenance level rounded in the trader's favour. | Both round up. | `f3_perp_close_fee_and_maintenance_round_against_the_trader` |
| F4 | Medium | A perp request left unexecuted past the trend's 96-checkpoint history filled at the oldest checkpoint still there, which its owner could time. | When the first checkpoint after a request may have left the history, the request is refunded. | `f4_a_request_whose_first_fill_left_the_history_is_refunded` |
| F5 | Medium | A retired trend's slot was reusable after 3 days, so its 7-day series voided instead of settling and its open perps could never settle. | A slot waits 10 days (the longest window, the void grace and a day); the SDK's copy of the rule matches. | `f5_a_retired_slot_waits_for_its_series` |
| F6 | Low | The graduated coin pool had no price-impact limit, so a trade without a minimum (a leaked session key's) could be sandwiched. | Pool trades keep the curve's 20% limit. | `f6_pool_trades_keep_the_impact_limit` |
| F7 | Low | The admin could be handed to the zero address. | Refused with `ZeroAddress`. | `f7_the_admin_cannot_be_the_zero_address` |

Accepted and documented:

- A trader can liquidate their own position from a second account once its equity is under 1% of notional, skipping the 0.1% close fee; it pays at most the remaining equity, so it drains nothing.
- The daily cap rolls at the UTC day, so a session can move up to twice its cap around midnight (`a_session_cap_rolls_once_a_day`).
- A market's 128 seats can still be held by 128 accounts with one resting order each, which now locks at least 12.8 USDC at real prices; the keeper's collect frees a seat once its orders are gone.

## Static analysis

`pnpm security` runs these over the programs and exits 1 if a rule fails.

### Rules every program keeps

| Rule | Result |
| --- | --- |
| Release builds check arithmetic overflow | `overflow-checks = true`: an overflow reverts the transaction. |
| No `unsafe` code | 0 in 4,816 lines. |
| A `/// CHECK:` note on every unchecked account | 9 unchecked accounts, each explained. |
| Every `init_if_needed` reviewed | 10 uses, each filling the account only while it is empty, listed in [scripts/security.ts](scripts/security.ts). |
| Every handler that takes a trading account and a signer authorises it | 20 handlers call `authorize()` or `is_owner()`, or carry a reviewed check (opening one's own account, owner calls, deposits). |
| No `unwrap`, `expect` or `panic` in program code | 0: every failure returns an error. |

### Clippy's security lints

Counted for information: `arithmetic_side_effects` 142, `as_conversions` 134, `indexing_slicing` 71, `integer_division` 51, `cast_possible_truncation` 11.
With overflow checks on, an overflowing operation or an out-of-range index reverts the transaction instead of corrupting state, and integer division rounds in the program's favour where it matters (`mul_div_floor` and `mul_div_ceil` in `math.rs`).

### Solana Fender

[Solana Fender](https://crates.io/crates/solana_fender) 0.5.4 reports, for `tredio`: Account Initialization 11, Initialization Frontrunning 4, Duplicate Mutable Accounts 3, Signer Authorization 53, Integer Overflow 132, Precision Loss 1; for `tredio_faucet`: Initialization Frontrunning 1, Duplicate Mutable Accounts 2, Signer Authorization 1, Integer Overflow 1.
Triage:

- **Initialization frontrunning: one real finding, fixed.** Anyone could have called `initialize` first on a fresh deployment.
  Both programs now require the upgrade authority (the program data account's `upgrade_authority_address`), tested by `only_the_upgrade_authority_initialises`.
  `init_pool` is `has_one = admin`.
  Fender still reports these because it does not read the constraint.
- **Account initialization.** The flagged functions run on accounts Anchor creates with `init`, which cannot run twice, or are helpers that fill only empty accounts (`init_position`, `init_holding`); `owner_challenge` is a hash, not an initialiser.
- **Duplicate mutable accounts.** In `Deposit` the source's authority is the depositor and the vault's authority is the config, so they cannot alias; in `WithdrawFees` the vault is a PDA and the treasury account is checked against `config.treasury`; the faucet's accounts are PDAs with distinct seeds.
- **Signer authorization.** Permissionless by design: the cranks (`settle_series`, `collect`, `cancel_expired`, `sweep_fees`, `close_market`, `execute_perp`, `liquidate`, `poke_perp`, `sync_floor`, `graduate`), opening one's own account, deposits, and the oracle instructions, which the Ed25519 threshold authorises.
- **Integer overflow.** Overflow checks are on in release; flagged constants are compile-time.
- **Precision loss.** The one finding is in `math.rs`'s test module.

### Dependencies

- `cargo deny` over the programs' dependencies ([programs/deny.toml](programs/deny.toml)) passes advisories, bans and sources, with two reviewed exceptions: RUSTSEC-2025-0141 (`bincode` is unmaintained; used by the Solana and Anchor crates, no vulnerability) and RUSTSEC-2026-0620 (`curve25519-dalek`'s AVX-512 backend, which sBPF programs never run).
- `cargo audit` over the test crate's lock file also lists advisories in host-only test dependencies (LiteSVM's dependency tree); none of them is in a deployed program.

## Services

- **The sponsor** ([apps/relayer](apps/relayer)) pays only for an allowlist of person-facing Tredio instructions and the faucet's drip; admin, oracle and keeper instructions are refused before simulation, a trend coin opens only together with its first buy, and every transaction is simulated first.
  Budgets apply per hour, per day and per signer, and every refusal and RPC error is logged with keys redacted.
- **Oracle signers** ([apps/oracle](apps/oracle)) recompute every index from the readings, count each reading again themselves over its window with the terms the trend's listing binds (refusing an index more than a point from their own, or one that rests more than half on readings they could not count), and read the chain before signing, so a lying coordinator or collector is refused ([index method](apps/oracle/docs/index-method.md)); in a devnet trial all five refused a proposal with a false index.
- **API sign-in** is a message signature by the account's wallet or an active session key, read on chain; admin sign-in needs an allowlisted wallet.
- Secrets live only in gitignored `.env` files; every service ships an `.env.example`.

## Not covered yet

- No third-party audit.
- The six oracle signer keys are all run by the Tredio team, each on its own machine in a different region; the enclave signer's attestation shows it runs the recorded image with no operator access, but the team still chooses the signer set and runs the coordinator that sends every signer its readings.
- A threshold of colluding signers can move an index within the clamp; the public audit makes every signed value attributable, not wrong values impossible.
- The upgrade authority is a single key on devnet.
- The Lean model covers the money rules of series, the book, perps settlement and the clamp; it does not model coins or sessions.
- Fuzzing runs in LiteSVM over the program's public instructions with well-formed accounts; substituted and malformed accounts are covered by `attacks.rs` and the integration tests, not by the fuzzer.

## Reporting a vulnerability

Write to security@tredio.bid before you share an issue anywhere else, with the steps or transactions that show it.
Test on devnet only, with accounts you own, and give us reasonable time to fix it before you publish.
[tredio.bid/security](https://tredio.bid/security) has the full policy.
