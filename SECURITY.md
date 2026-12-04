# Security

This file is the security case for Tredio's Solana programs and the services around them: what is trusted, what the programs enforce, how the code is checked, what the checks found, and what comes next.
To report an issue, see the last section.

## Threat model

Tredio holds people's USDC in one program-owned vault, so the program is written to stay right when everything around it fails or lies.

| Who | Trusted to | What stops them if they misbehave |
| --- | --- | --- |
| Oracle signers | Report honest index values. | The registry needs a threshold of distinct signers (4 of 6, one of them in an attested enclave) over the exact report bytes; each move is clamped to `maxMoveBps` of the last value; reports must be newer than the last run and no further in the future than `maxFutureSkew`; the hourly public audit re-checks every signature. The clamp limits each report, not each hour: a colluding threshold could send reports a minute apart and reach any value within minutes. The team runs every signer today and any four of the six count, so the enclave is not required for a report (requiring it would stop every report while it is down, as it was for six hours on 2026-12-04 waiting for a TLS certificate). |
| The sponsor (fee payer) | Pay fees and rent. | It signs only as fee payer; the program authorises every account change by the owner's or a session's signature, never by the payer, and an owner's signed request names every account it sends value to, so whoever relays it cannot redirect it. Its allowlist only limits what it pays for. |
| Session keys | Trade within their grant. | The program checks each action against the session's action bits, its end time and its daily USDC cap (which counts what a session spends and what its sales could give away), and anchors session orders to within 0.10 USDC of the index's implied value; a session cannot grant or extend sessions, or withdraw. |
| The keeper and anyone else | Crank settled work. | Every crank uses state the program already holds (the report on chain, an expired timestamp); none takes a price or an amount from the caller. |
| The admin (the multisig's vault) | Configure the program. | The admin is the Squads vault that also holds the upgrade authority, so each admin call is a proposal two of the three members approve ([below](#who-can-change-the-code)). It cannot move USDC out of a trading account through any instruction. It sets the perps pool's ceiling on each side's open interest only within 1,000 to 100,000,000 USDC, and a change applies only to opens filled afterwards. It can replace the oracle's signer set and the registry's parameters with no delay once two members approve; a time lock comes with mainnet's independent members. |
| The operator key | Label the team's accounts; pause. | It labels accounts and may pause areas, never resume them (`set_paused` refuses `ResumeNeedsAdmin`), so a leaked operator key can at most stop trading until the admin resumes it. |
| The upgrade authority | Ship new program code. | A Squads v4 multisig: a release is a proposal two of its three members approve before it runs ([below](#who-can-change-the-code)); on devnet the team holds all three member keys. |
| The app and the backend | Show the truth. | Nothing they say moves money: balances, positions and the index are read from chain, and `pnpm verify` and `pnpm audit:index` check the program's state directly. |

## What the programs enforce

- **Accounts.** A trading account is a PDA owned by a wallet or a passkey.
  Owner requests from a passkey carry a WebAuthn assertion that the program verifies through the secp256r1 precompile, over SHA-256 of a domain tag and the request, with the deployment's relying party: the authenticator must report the user verified (Face ID, a fingerprint or a PIN), the client data is read field by field (a `webauthn.get` for exactly this challenge, from the app's own origin, not a cross-origin frame), and high-S signatures and replays are refused.
  A withdrawal names its destination token account inside the signed request.
- **Sessions.** At most four session keys per account, each with an action bitmask, an end time (at most 30 days) and a daily USDC cap that rolls at the UTC day; a session's sales count against the cap at the most its anchor lets them give away (0.10 USDC a token on the book, the full proceeds for coins).
- **The registry.** Listings and reports need a threshold of distinct members of the signer set, each verified by the Ed25519 precompile over the exact bytes of the registry instruction (the program reads the precompile instruction and checks that every signature points at its own data).
  Run ids only increase, stale and future reports are refused, and each move is clamped.
- **Series.** Minting a complete set takes exactly 1 USDC; an open series' Up supply, Down supply and backing stay equal; settlement happens once, only after the chain passes the expiry, on the index recorded for it, and a missing value voids the series so every set redeems for 1 USDC.
  The registry holds each recorded value until every series of that expiry has settled, however long that takes: a trend holds at most 32 series that have not settled (the next waits until anyone settles one), a retirement records every expiry still waiting, and a retired trend's slot is listed again only once its series have settled.
  Up and Down tokens taken out to a wallet always come back and redeem, before or after settlement (the position is opened again if it was closed).
- **The book.** Every order needs a fresh index on a live trend; fills happen at the maker's tick, the taker pays the fee on filled USDC only, a capped sweep never leaves a crossed remainder, and session orders are anchored.
  An order rests only within 0.25 USDC of the implied value, and anyone may cancel one the index has left further behind (`prune_order`, which the keeper runs), so far-off orders cannot hold the book's places or its makers' seats.
  When all 128 maker seats are taken, a maker whose rest locks more than the seat whose resting orders lock the least takes that seat: the seat's orders are cancelled and everything it held goes back to its owner's account and position, so no set of small orders can hold the seats and nobody loses anything.
- **Perps.** A request fills at the next report after it, so nobody fills at a value already reported (a move whose direction is known ahead, such as a method blend, is not stopped by this: E1); an open no report answers before its deadline refunds, and so does an open executed more than five minutes after its deadline; each side of each trend's market may hold, at a fill, open interest up to the pool's cash times two over the number of live trends, times the index over 100 points (never less than a fifth of that) and never more than the pool's ceiling, which only the admin changes and only within 1,000 to 100,000,000 USDC, so each side across every trend together stays within twice the pool's cash (G2); an open past the cap is refunded; liquidation pays the keeper a reward and never the owner.
  A close has no deadline and always completes: at the next report, at the worse for the trader of the oldest checkpoint still held and the latest if that report has left the trend's 96-checkpoint history before anyone executed it, or at the final index if the trend retires first.
  A retired trend's slot is listed again only once none of its perp positions is open.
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
| `tredio` | `eeedfbf673fec2bba9900c8162ce88630b61dc2b024634a38e66b287c929795b` |
| `tredio_faucet` | `4713b25aa7fa1ee11ebfff0b1440df93d27a2f94ea67905a5798147d27d682cb` |

Each program embeds a `security.txt` naming security@tredio.bid, [tredio.bid/security](https://tredio.bid/security) and [tredio.bid/source](https://tredio.bid/source).

## Who can change the code

Both programs' upgrade authority is the vault of a Squads v4 multisig ([`2ssMbchbwsjvPaa12y4b6ZMBYe8MRb1Be33YWqf7q83H`](https://explorer.solana.com/address/2ssMbchbwsjvPaa12y4b6ZMBYe8MRb1Be33YWqf7q83H?cluster=devnet), vault [`8sxeMtUtjbrYbxo9uz8ejrnwoU1RsVDJFwEUrpUtrJsi`](https://explorer.solana.com/address/8sxeMtUtjbrYbxo9uz8ejrnwoU1RsVDJFwEUrpUtrJsi?cluster=devnet)) with three members and a threshold of two.
It has no config authority, so adding a member or changing the threshold is itself a proposal the members approve.
A release ([programs/scripts/deploy.sh](programs/scripts/deploy.sh), [scripts/squads.ts](scripts/squads.ts)) goes like this: the deployer writes the reproducible build to a buffer; the script checks the buffer's hash and that the deployer alone cannot upgrade, then hands the buffer to the vault; one member proposes and approves; the script shows that one approval cannot execute; a second member approves, the proposal executes, and the deployed hash is read back.
On devnet on 2026-12-04 both programs went through it with their own reproducible builds, and each time the deployer alone was refused (`IncorrectAuthority`) and a single approval was refused (`InvalidProposalStatus`): `tredio` was handed to the vault in [`4gsSP4ym`](https://explorer.solana.com/tx/4gsSP4ymEyfkFBmHJHyyqUhbkzsvBeCSvmokVeqZEdPxDfhv9T4GsYBWoyJn1JaDd3nPkhsxKMPFZ2Y69DAenz5V?cluster=devnet) and upgraded through a proposal in [`4icJKU3T`](https://explorer.solana.com/tx/4icJKU3TYVMHKnEE48PmB3r96cEEj4yVVGJ8gVhvvmi3zT9WnEnhNW1fv9pWVMnHuMgauHHNPfMXDGL8bd8TVVjt?cluster=devnet).
`pnpm verify` derives the vault from the multisig and reads its threshold, its members and its config authority from chain data.
Growing a program's account needs no authority (Solana's `ExtendProgram`; devnet refuses the checked form, which would), so the deployer pays for that before a proposal; the faucet's release exercised it.
The on-chain IDLs name the deployer as an extra authority (the program metadata program's `set-authority`), so publishing an IDL needs no proposal; an IDL never changes what a program does.
On devnet the team holds all three member keys: the structure is the one mainnet uses, and the members' independence comes with mainnet.
Since 2026-12-04 the vault is also the program's admin (the signer set, the registry's parameters, the pool's ceiling, the config, fee withdrawals, resuming paused areas): the deployer handed it over in [`3XY9Tv6y`](https://explorer.solana.com/tx/3XY9Tv6y1iLdaFHxWoHmgQWr2vu7TVW9rYdSZJMC9SqgGVDSqMjAC1VZA5aLbPjvefzMgDqNLiwtaAcNB4aySm1M?cluster=devnet) ([scripts/roles.ts](scripts/roles.ts), which first checks the multisig is at least 2 of its members with no config authority, and afterwards that the old key is refused), and each admin call is now a proposal two members approve ([scripts/lib/admin.ts](scripts/lib/admin.ts), used by `set-signers`, `set-params`, `set-max-oi` and `pause`; proposals 7 and 8 changed the pool's ceiling and back, a single approval refused each time).
Routine calls that need no such weight go to an operator key: it labels the team's accounts and may pause areas, but resuming any area is the admin's.
`pnpm verify` checks that the config's admin is the vault.

## Tests

`pnpm test:programs` runs 78 LiteSVM tests against the compiled programs, with mainnet's active feature set and the real Ed25519 and secp256r1 precompiles, and 30 unit tests run inside the program crate (among them a randomized check that every series settles at the first observation after its expiry, or voids without one, whenever it settles).

| Suite | What it covers |
| --- | --- |
| `accounts.rs` | Sponsored openings need a ticket, self-paid ones do not; deposit, session and withdraw; the faucet's daily limit; sessions with their own limits; only the upgrade authority initialises. |
| `passkey.rs` | Passkey owner requests verify through the secp256r1 precompile; replays, high-S signatures and other passkeys are refused. The client-data parser (`auth.rs` unit tests) is checked against assertions captured from Chromium's virtual authenticator, including the extra key Chrome adds at random. |
| `regressions.rs` | The external review's findings as attacks that must now fail: a relayed passkey withdrawal sent elsewhere, wallet-held winning tokens after their position closed, and a passkey request without user verification or from another origin. |
| `cpi.rs` | Through a pass-through program (`programs/tests/cpi-proxy`), a report nobody signed and a passkey request carrying an old signature are both refused (`NotTopLevel`). |
| `review_economics.rs` | Beside a large long, a dust short earns funding only on its own size and the pool keeps the rest; no series opens with the index at the top of the scale. |
| `roles.rs` | Only the admin names the operator; the operator and the admin label, nobody else; the operator pauses and adds areas but cannot resume any, the admin can; a first-layout trading account is rewritten in place with its owner, balance, nonce, session and perp counters, and its owner then withdraws; an account that is not a first-layout account at its owner's address is refused. |
| `oracle.rs` | Listings need the threshold; reports update, clamp and refuse (below threshold, a repeated signer, other bytes, a replayed run, a stale report); trends cool and retire. |
| `series.rs` | A series from open to payout; ties go Down and missing values void; new risk needs an active, fresh trend; outcome tokens to a wallet and back; a session acts only within its grant (an action outside it and an expired key are refused); a trend holds at most 32 unsettled series and each settles at its own capture; a retired slot waits for its series to settle; settlements stored before the hold still settle. |
| `attacks.rs` | One test per attack: withdrawing from another's account (after gifting into it, or with a fake token program), a withdrawal into the vault, another mint's tokens as a deposit, substituted market, registry and series accounts, a session moving value out, paying twice or not at all, redirected perp rent and early fills, the session cap across midnight, and a test for each fix below that failed before it. |
| `book.rs` | Maker-taker fills and fees; sessions are anchored and owners are not; a capped sweep never rests across the book; a 40-fill sweep's cost; an expired market is cleaned up and closed; far-off orders neither rest nor keep their seats; trading waits for a fresh index while exits still work; a session's sales count against its cap; with every seat taken, only a larger rest takes the weakest seat, only with its owner named, and the owner gets back its resting asks' tokens and unclaimed fills. |
| `perps.rs` | Open and close at the next report; a known next move cannot be traded; opens refund after their deadline, and an open executed long after it refunds; a close waits for its report and never reopens, a short past the history buys back at the higher checkpoint, and a retirement settles a waiting close; liquidation pays the keeper; each side's open interest is capped at the pool times the trend's attention (refund reason 6), and only the admin sets the pool's ceiling, within its bounds. |
| `coins.rs` | Buy, sell and curation shares; the floor follows peak attention; graduation and the pool; coins to a wallet and back. |
| `fuzz.rs` | Random sequences across four traders: mints, redemptions, orders, cancels, collects, reports, perp requests, fills, closes, liquidations and added margin, coin buys and sells on the curve and in its graduated pool, graduation, floor syncs, pool deposits, the admin's ceiling on open interest moved in and out of its bounds, withdrawals and deposits, and outcome tokens taken out to wallets and brought back into any position. After every step the vault equals what is owed (the coin curve's reserves and pool included), token supply equals what positions, wallets, seats and resting orders hold, no book is crossed, the pool's margin and open interest equal the open positions', every perp fill leaves its side within the cap at the fill index (and a ceiling out of bounds is refused), every coin sold is held and the curve can buy all of them back, and after graduation holdings plus the pool's coins never change. Bursts of 97 reports roll the trend's history past pending requests, and a pending close never goes back to open. A second sequence fills all 128 maker seats and lets makers with and without seats place (naming the right seat's owner, another seat's, or none), cancel, collect and mint, under the same invariants. `FUZZ_RUNS=2000 FUZZ_STEPS=300` ran 506,098 steps (388,698 accepted by the program, 1,833 graduations, 7,678 perp opens filled and 808 refunded at the open interest cap, 6,018 ceilings set) and 110,392 steps with every seat contested (4,851 seats taken), with every invariant holding; the sequences are seeded, and the same run against build `1e0fd88a` (the funding change of 2026-12-04) took the same steps with every invariant holding. |
| `model.rs` | Differential tests against the Lean model's executable: 3,000 random clamp inputs, 3,000 random taker fees, 3,000 random late close prices, random mint, redeem, settle and payout sequences, and seats taken in the compiled program from makers with random resting and filled orders, must answer exactly as the program does, refusals included. |

### The Lean model

[proofs/](proofs/README.md) models the rules that move USDC, in Lean 4 with no libraries.
Its 15 theorems prove that a series' backing covers what it owes after any sequence of operations and that open supplies stay equal, that the registry's clamp stays within its limit, that perp settlement conserves value and pays at most the equity and the pool, that funding received never exceeds funding paid, that a late close is never better for the trader than the oldest or the latest checkpoint, that book fills conserve USDC and tokens, that taking a maker's seat conserves them and leaves all of them with its owner, and that the taker fee never exceeds the fill and never rounds below the exact rate.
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

An external review of the repository in December (an automated judging agent run with no context, which built the programs, ran every check and wrote proofs of concept) raised the following; each is fixed and has a test.

| # | Severity | Finding | Fix | Test |
| --- | --- | --- | --- | --- |
| R1 | High | A passkey's signed withdrawal named only an amount, so whoever relayed it could send the USDC to their own token account. | The withdrawal names its destination token account inside the signed request, and the program refuses any other. | `a_passkey_withdrawal_goes_only_where_the_passkey_said` |
| R2 | High | Outcome tokens taken out to a wallet could not come back once anyone closed the empty position after settlement. | `deposit_outcome` opens the position again when needed. | `wallet_held_winning_tokens_redeem_after_their_position_was_closed`, and the fuzzer |
| R3 | Medium | Far-off resting orders could hold a market's 128 maker seats. | Orders rest only within 0.25 USDC of the implied value; anyone prunes one the index left behind, and the keeper does so every ten minutes. | `far_off_orders_neither_rest_nor_keep_their_seats` |
| R4 | Low | Wallet orders could trade a series whose index had stopped, toward a void that pays 0.50 a token. | Every order needs a fresh index on a live trend; cancels, collects and redemptions still work. | `trading_waits_for_a_fresh_index_and_exits_still_work` |
| R5 | Low | A session's daily cap counted only USDC leaving the account, not tokens sold. | Sales count at the most the anchor lets them give away. | `what_a_session_sells_counts_against_its_daily_cap` |
| R6 | Low | Passkey checks needed only user presence and matched the client data by substring. | User verification is required and the client data is parsed field by field, from the app's own origin. | `a_passkey_request_needs_user_verification_from_the_apps_origin`, `auth.rs` unit tests |
| R7 | Low | With the keeper stalled, a perp open could fill long after its deadline at an older price. | An open executed more than five minutes past its deadline refunds. | `an_open_executed_long_after_its_deadline_refunds_instead_of_filling_at_an_old_price` |
| R8 | Low | A retired trend's slot could be listed again while one of its perp positions was still open. | The listing must show that trend's perp market holds no open interest. | `f5_a_retired_slot_waits_for_its_series` |

A later review raised the following; each is fixed and has a test that failed before the fix (V4, V6 and V8 in the program release of 2026-12-04, V7 in the API).

| # | Severity | Finding | Fix | Test |
| --- | --- | --- | --- | --- |
| V4 | Medium | A maker seat stays taken while it holds a resting order, so 128 accounts each resting one small order inside the band held a market's 128 seats and locked every other maker out. | When every seat is taken, a rest that locks more than the seat whose resting orders lock the least takes that seat; its orders are cancelled and everything it held is credited to its owner's account and position (`SeatTaken`). A place names that seat's owner as two remaining accounts, which the app, the market maker and the SDK (`seatTakingAccounts`) add. | `v4_small_orders_cannot_hold_every_seat`, `taking_a_seat_returns_everything_the_old_owner_held`, `taking_a_seat_matches_the_model`, and the fuzzer's seat contests |
| V6 | Low | A perp close fills at the first report after its request; left unexecuted until that report rolled out of the trend's 96-checkpoint history, the position went back to open. | A close always completes: past the history it fills at the worse for the trader of the oldest checkpoint still held and the latest (`LateCloseFilled`), so waiting gains its owner nothing; with no report yet it waits instead of reopening, and a trend that retires first settles it at the final index. Opens keep their refunds (F4, R7). | `v6_a_pending_close_completes_after_its_report_left_the_history`, `a_pending_close_waits_for_its_report_and_never_reopens`, and the fuzzer's report bursts |
| V7 | Medium | Any active session key could sign in to the API and use every signed-in route, so a session granted for a narrow purpose (an agent's perp-only key, say) could write Autopilot rules, request the Autopilot grant, change follows, alerts and notifications, propose links in the account's name, ask for owner-approval nonces (holding the owner's few open ones) and receive paid signals' viewing keys. Public calls, posts and profiles were never reachable this way: the caller identity signs those, not the token. | The token records whether the wallet or a session signed and the session's action bits, and every signed-in route declares a scope: only the wallet or a session holding every action bit (the app's own) changes settings or acts in the account's name; a narrower session reads, and backtests with the perp bit. Each request reads the key on chain again (30-second cache), so a revoked, expired or narrowed session limits its tokens, and nothing widens one. | `backend/test/scopes.test.ts`: `V7: a session key granted only perp orders signs in, and may not write Autopilot rules or alerts in the account's name`, and a test per signer kind over every signed-in route |
| V8 | Medium | A trend kept its last 32 captured settlements in a ring, and anyone may open a test-window series every few minutes, so a series nobody settled for 32 such windows (8 hours on devnet) lost its capture and voided, paying 0.50 a token, although the oracle had reported. | A capture is held until every series of its expiry has settled (`settle_series` releases it), so a series settles at the oracle's value however long the keeper is away. A trend holds at most 32 unsettled series, a retirement records every waiting expiry, and a retired slot is listed again only after its series settle. Settlements stored before keep their bytes and are held for nine days after their expiry. | `v8_a_captured_settlement_survives_a_week_without_the_keeper`, `a_trend_holds_at_most_32_unsettled_series`, `a_retired_slot_waits_for_its_series_to_settle`, `settlements_written_before_the_hold_still_settle`, and the registry's unit tests |

The independent review of 2026-12-04 (an agent judging the submission with no context, which wrote proofs of concept against the deployed binary) raised the following.
The program fix was released through the Squads multisig ([`2cunhnXp`](https://explorer.solana.com/tx/2cunhnXprjjPPijUsTBHjE3Xj17LAK4R3QXMqJKrVyzZ7GoVvLfM1sn17Kf7AcmiWUKR5yFLYwMq5eMoTj9KjZLJ?cluster=devnet), build `7fb77c8d...`), and each fix has a test that failed before it.

| # | Severity | Finding | Fix | Test |
| --- | --- | --- | --- | --- |
| C1 | Critical | Reports, listings and passkey requests counted precompile signatures over bytes of the current instruction as the instructions sysvar holds it, which under another program's CPI is the caller's instruction: a pass-through program carrying bytes someone once signed (a public report, a passkey's sign-up grant) and forwarding different bytes could record reports nobody signed and empty passkey accounts. | They run only as the transaction's own instruction (stack height 1, the current sysvar instruction is Tredio's) and compare the signed bytes with the bytes they use (`auth.rs` `this_instruction`); the activation ticket compares an inline message it rebuilds, so it was never exposed. `bun scripts/cpi-history.ts` read every transaction of the registry and of every passkey account on devnet and found no call into Tredio from another program. | `a_report_nobody_signed_is_refused_through_cpi`, `a_passkey_account_cannot_be_emptied_with_an_old_signature_through_cpi` (through the pass-through fixture `programs/tests/cpi-proxy`) |
| C2 | High (availability) | The RPC relay looked methods up on a plain object, so a method named `constructor` passed with units of NaN and switched every limit off. | Own keys only, and units must be finite. | `rpc-relay.test.ts`: a name the method table inherits is refused and cannot switch the limits off |
| C3 | Medium | One client could keep the sponsor busy: no per-address limit, and a transaction naming many accounts had each read again twice with a wait between; and an x402 settlement took one of the minute's places before it was verified. | Per-address limits on the sponsor and x402 routes (by the address the trusted proxy saw), only the first three named accounts are read again, and a payment is verified before it counts. | `limits.test.ts`, `a transaction naming many accounts it does not act for has only the first few read again`, and the x402 route test |
| C4 | Low | The model's differential tests passed without comparing anything when the Lean model was not built. | They fail, unless `TREDIO_SKIP_MODEL=1` says the run skips them; `pnpm verify` builds the model first. | `programs/tests/tests/model.rs` |

Left open by that review and closed since: the admin key could replace the signer set alone (the admin is now the multisig's vault); a pending perp open nobody executed before its retired slot was listed again could never be executed or refunded (it is refunded now, reason 8, and the keeper sends it: `a_pending_open_is_refunded_once_its_slot_holds_another_trend`). The rest are in the fourth round below.

A second independent review the same day (another agent with no context, which recomputed every live index from the published readings and wrote proofs of concept against the deployed binary) raised the following.
E2 and E3 are fixed, released through the Squads multisig as proposal 5 ([`5ZdmwYCx`](https://explorer.solana.com/tx/5ZdmwYCxHfwVHwLApEohvYgbumbTZzANHbqpkE61aNyr9rEKcRxMLKpa9KFy3tkvm2sYWKhHjuNiheCAu9bUjdGQ?cluster=devnet), build `1e0fd88a...`), each with a test that failed before the fix; the others are open or accepted as stated.

| # | Severity | Finding | Status | Test |
| --- | --- | --- | --- | --- |
| E1 | High (economic) | The move to the LunarCrush method blends the old and new index on a straight line over 24 hours, and both can be computed from the published readings, so every trend's direction until the end is known (Uber about +17 points, the Spanish election about -14), and perps and series can be traded on it. | Open until the blend ends at 2026-12-05 06:00 UTC; the next method change switches at one report, with perp opens and new series paused across it (`pause::PERPS`, `pause::SERIES`; closes, settlements and the book keep working). | |
| E2 | Medium (economic) | The side receiving perp funding shared everything the paying side paid, so a dust position on the smaller side (1.01 USDC at 0.0001x beside a 1,000 USDC 3x long) collected 130.27 USDC in a day, the pool's whole funding income. | The receiving side earns the rate on its own size, rounded down, and the pool keeps the rest; the SDK mirrors it, and the Lean theorem `funding_received_le_paid` is restated for the new rule. | `a_dust_short_earns_the_rate_on_its_own_size_only`, `the_pool_keeps_its_funding_income_beside_a_dust_short` |
| E3 | Low | A series could open with the index at 100, the top of the scale, where its Up can never win, and a Blink would sell that Up. | `open_series` refuses an index at the top of the scale, and Blinks leave such a series out. | `no_series_opens_at_the_top_of_the_scale`, `blinks.test.ts` |
| E4 | Low | Five trading accounts of the first layout (209 bytes, opened in the first devnet trials on 2026-12-02; two are the house's and one the first keeper key's) hold 1,285.58617 test USDC that the current program cannot read, and `pnpm verify` showed it as more than owed. | Fixed: the program's `upgrade_account` rewrites a first-layout account in place (anyone may call it, paying the extra rent; owner, balance, nonce, session and perp counters are kept), and all five were rewritten on 2026-12-04 (`bun scripts/upgrade-accounts.ts`), so the vault equals what is owed. A layout change ships with such an instruction ([MAINNET.md](MAINNET.md)). | `a_first_layout_account_is_upgraded_in_place_and_its_owner_withdraws` |
| E5 | Low | Whether a perp open fills or refunds is decided when someone executes it, so if nobody executes it until five minutes past its deadline, its owner can choose: execute while the fill looks good, or wait for the refund. | Accepted: anyone may execute any request, and the keeper does so within 20 seconds, so the choice exists only while nobody else executes for over five minutes. | |

A third independent review that evening (a fresh agent, with economic attacks in its brief) scored the release above at 7.5 of 10 and raised the following; G1, G2, G5, G6 and G7 were fixed and G4 mitigated after it, each with a test that failed before the fix where it is code.

| # | Severity | Finding | Status | Test |
| --- | --- | --- | --- | --- |
| G1 | High (economic) | The paid x402 history route served every reading up to now, including ones the collector took after the trend's last report, which the free routes hold back: for 0.01 test USDC a payer could compute the next report before it landed and request a perp on it. | Fixed: the paid route serves only readings taken by the trend's last report, as the free routes do. | `x402.test.ts`: a paid request gets no reading taken after the trend's last report |
| G2 | Medium-High (economic design) | One perps pool backs every trend, and each trend's open interest is capped against the whole pool's cash, with no cap on the total across trends, so correlated moves on many trends can ask the pool for more than it holds. | Fixed: the live trends (Active or Cooling) share the pool: one side of one trend may hold the pool's cash times 2 over the number of live trends, scaled by attention, so each side across every trend together stays within twice the pool's cash at the fills. A winning close is still paid at most what the pool holds (`SocializedLoss`), never from another balance. Released in build `eeedfbf6` (Squads proposal 6); the devnet pool was topped up to 53,512 test USDC. | `live_trends_share_the_pool_so_each_side_together_stays_within_twice_its_cash`, `oi_caps`, the fuzzer's cap check |
| G3 | Medium (economic) | E1 above, still open while the blend runs. | Perp opens paused (`pause::PERPS`; closes, liquidations and settlement keep working) from 2026-12-04 17:10 UTC until the blend ends at 2026-12-05 06:00 UTC ([`3eGW2xgz`](https://explorer.solana.com/tx/3eGW2xgz3gTQE7wYsgyKDy9hb1S6YVJwsJH26c7zgG7FwPMkZf4k1FaLzthXYov2XKtKG99LCLoMPE7PBSiUvStZ?cluster=devnet)). | |
| G4 | Medium (availability) | Every issued sign-up ticket counted toward everyone's hourly and daily caps, used or not, so a few networks solving puzzles and never opening the accounts could shut sponsored sign-ups for everyone. | Mitigated: when everyone's cap is reached, the API reads on chain (at most once a minute) which expired tickets opened their accounts, and everyone's caps skip the ones that never did; each network's own caps still count every ticket. A ticket still counts while it can be used (10 minutes), so holding everyone's cap now takes a freshly solved ticket per place every 10 minutes, from enough networks to get past their own caps. | `auth.test.ts`: everyone's caps stop counting a ticket that expired without opening its account |
| G5 | Low | The house market maker quoted around the clamped index while the registry's raw value showed where the next reports would go, so wallet orders could pick off its quotes. | Fixed: the house pulls its quotes on a trend whose last report was clamped until the index catches up. | `quote.test.ts`: leaves out a trend whose last report was clamped |
| G6 | Info | A post-only order that would cross returns before its signer is authorised; the only effect traced is a position account created at the caller's own expense. | Fixed: `place` authorises its signer before anything else. | `a_crossing_post_only_order_is_authorised_before_it_is_skipped` |
| G7 | Info | The mainnet plan named a 50% clamp while this file states 20%. | Fixed: `deployments/mainnet.json` names 20%. | |

Accepted by design:

- A trader can liquidate their own position from a second account once its equity is under 1% of notional, skipping the 0.1% close fee; it pays at most the remaining equity, so it drains nothing.
- The daily cap rolls at the UTC day, so a session can move up to twice its cap around midnight (`a_session_cap_rolls_once_a_day`).
- A maker who outbids the weakest seat takes it, and its old owner may take another seat back by locking more; such a contest costs each side only fees and queue priority, never funds, and holding seats takes locking more than other makers in every one of them.

## Static analysis

`pnpm security` runs these over the programs and exits 1 if a rule fails.

### Rules every program keeps

| Rule | Result |
| --- | --- |
| Release builds check arithmetic overflow | `overflow-checks = true`: an overflow reverts the transaction. |
| No `unsafe` code | 0 in 5,272 lines. |
| A `/// CHECK:` note on every unchecked account | 9 unchecked accounts, each explained. |
| Every `init_if_needed` reviewed | 11 uses, each filling the account only while it is empty, listed in [scripts/security.ts](scripts/security.ts). |
| Every handler that takes a trading account and a signer authorises it | 20 handlers call `authorize()` or `is_owner()`, or carry a reviewed check (opening one's own account, owner calls, deposits). |
| No `unwrap`, `expect` or `panic` in program code | 0: every failure returns an error. |

### Clippy's security lints

Counted for information: `arithmetic_side_effects` 148, `as_conversions` 144, `indexing_slicing` 104, `integer_division` 52, `cast_possible_truncation` 14.
With overflow checks on, an overflowing operation or an out-of-range index reverts the transaction instead of corrupting state, and integer division rounds in the program's favour where it matters (`mul_div_floor` and `mul_div_ceil` in `math.rs`).

### Solana Fender

[Solana Fender](https://crates.io/crates/solana_fender) 0.5.4 reports, for `tredio`: Account Initialization 11, Initialization Frontrunning 4, Duplicate Mutable Accounts 3, Signer Authorization 55, Integer Overflow 163, Precision Loss 1; for `tredio_faucet`: Initialization Frontrunning 1, Duplicate Mutable Accounts 2, Signer Authorization 1, Integer Overflow 1.
Triage:

- **Initialization frontrunning: one real finding, fixed.** Anyone could have called `initialize` first on a fresh deployment.
  Both programs now require the upgrade authority (the program data account's `upgrade_authority_address`), tested by `only_the_upgrade_authority_initialises`.
  `init_pool` is `has_one = admin`.
  Fender still reports these because it does not read the constraint.
- **Account initialization.** The flagged functions run on accounts Anchor creates with `init`, which cannot run twice, or are helpers that fill only empty accounts (`init_position`, `init_holding`); `owner_challenge` is a hash, not an initialiser.
- **Duplicate mutable accounts.** In `Deposit` the source's authority is the depositor and the vault's authority is the config, so they cannot alias; in `WithdrawFees` the vault is a PDA and the treasury account is checked against `config.treasury`; the faucet's accounts are PDAs with distinct seeds.
- **Signer authorization.** Permissionless by design: the cranks (`settle_series`, `collect`, `cancel_expired`, `prune_order`, `sweep_fees`, `close_market`, `execute_perp`, `liquidate`, `poke_perp`, `sync_floor`, `graduate`), opening one's own account, deposits, and the oracle instructions, which the Ed25519 threshold authorises.
- **Integer overflow.** Overflow checks are on in release; flagged constants are compile-time.
- **Precision loss.** The one finding is in `math.rs`'s test module.

### Dependencies

- `cargo deny` over the programs' dependencies ([programs/deny.toml](programs/deny.toml)) passes advisories, bans and sources, with two reviewed exceptions: RUSTSEC-2025-0141 (`bincode` is unmaintained; used by the Solana and Anchor crates, no vulnerability) and RUSTSEC-2026-0620 (`curve25519-dalek`'s AVX-512 backend, which sBPF programs never run).
- `cargo audit` over the test crate's lock file also lists advisories in host-only test dependencies (LiteSVM's dependency tree); none of them is in a deployed program.

## Services

- **The sponsor** ([apps/relayer](apps/relayer)) pays only for an allowlist of person-facing Tredio instructions and the faucet's drip; admin, oracle and keeper instructions are refused before simulation, a trend coin opens only together with its first buy, and every transaction is simulated first.
  Its own address may stand only where it pays rent (the slots the programs' IDLs name `payer` or `rent_payer`, and the funding account of a token account it opens), so no transaction can make it sign as a depositor or a drawer; an x402 payment may not name it in any instruction.
  A transaction counts against the Tredio account it acts for, read on chain: the account's wallet or one of its live session keys must sign, or the transaction opens the account (with an activation ticket) or carries a passkey request for it, booked to that account only once its simulation passes; a key that acts for no account is not sponsored, and a session another account granted is still charged to the account its transaction names.
  A token account opens on the sponsor's rent only as the destination of the withdrawal beside it.
  Each account's allowance grows with real use (days traded and volume) and counts all of the account's keys together; overall budgets apply per hour and per day, and every refusal and RPC error is logged with keys redacted.
- **Sign-up** opens a sponsored account only with an activation ticket, which the API signs after a short proof of work bound to that account and within per-network caps (an IPv6 /48 counts as three networks at most).
- **Oracle signers** ([apps/oracle](apps/oracle)) recompute every index from the readings, count each reading again themselves over its window with the terms the trend's listing binds, and read the chain before signing ([index method](apps/oracle/docs/index-method.md)).
  They refuse an index more than a point from their own, a reading that names nothing to count again, and an index that rests more than half on readings they could not count at that moment (a source that did not answer, Nansen flows, which cannot be counted again); in a devnet trial all five hosts refused a proposal with a false index.
  Every signer holds LunarCrush keys and counts its readings too (on 2026-12-04 a host counted a collector's LunarCrush reading again and got the same 136 creators): the five hosts in their settings, and the enclave from Secret Manager, which releases the keys only to the enclave image's digest through a workload identity provider that trusts production Confidential Space attestations, so nothing secret sits in its published environment.
  So a coordinator or collector cannot report a value the signers can check; within that half it could still shade readings no signer could count at that moment, which the threshold and the hourly audit bound.
  All six signers refuse readings that name nothing and back off a failed LunarCrush count for hours, not minutes: the enclave runs the image built from `96597bf` (`sha256:bd228edd...`), which carries both rules.
- **Blinks** ([backend/src/api/blinks.ts](backend/src/api/blinks.ts)) hand out unsigned transactions for the visitor's own wallet to sign and pay for.
  The sponsor signs nothing there: it pays only for transactions it has seen signed, so a URL can never spend an account's allowance.
  Each transaction only opens the wallet's own account, draws faucet USDC to the wallet, deposits it into the wallet's own account and trades there with a price cap, and it is simulated before it is handed out; the routes are rate-limited per address and answer any origin with the Actions headers.
  The app's Blink viewer renders only Tredio's own actions, so it cannot dress up anyone else's transaction.
- **API sign-in** is a message signature by the account's wallet or an active session key, read on chain; admin sign-in needs an allowlisted wallet; every signed sign-in, admin request, profile, call and post is accepted once (a ledger in Postgres, by the signature's bytes).
  A token carries only the scopes its key's action bits cover (V7 above): the wallet and the app's own session (every bit) hold every scope, a narrower session reads and backtests, and the key is read on chain again at most 30 seconds after each answer.
  Passkey owners have no API sign-in of their own; they act through their device's session, and following, enabling a rule and linking an identity also need the owner's approval.
- **The RPC relay** (`POST /v1/rpc`) lets the public checks read without a key: it forwards an allowlist of read methods through the API's own RPC keys (never a send or a simulation, getProgramAccounts only over Tredio's programs), passes each answer's bytes through, and is capped per address, per day and in size; no answer or log names an upstream address, which carries a key.
  The checks verify every signature, build hash and signer set themselves against this repository, so a relay could leave out or hold back state but not fake it; `--direct` reads only Solana's public endpoint, and the hourly audit always does.
- Secrets live only in gitignored `.env` files; every service ships an `.env.example`.

## Scope and next steps

- **Audit.** An independent audit of the `tredio` program comes before mainnet ([ROADMAP.md](ROADMAP.md)); until then the checks above and the external review are the record.
- **Signer operators.** The six signer keys run on six machines in six regions, one inside an attested enclave that no operator can reach, and every signer counts the readings itself; the team runs all six today, and independent operators join the set next.
- **Threshold trust.** Four signers acting together could sign any value: the clamp limits each report, not each hour, so reports a minute apart reach any value within minutes, and any four of the six count, so the enclave does not have to agree. The hourly public audit attributes every signed value to its signers. Two choices are deliberate on devnet. No per-hour limit: it would hold a real jump back for hours and keep the coordinator sending reports that cannot move the index, while the signers it would restrain are all the team's today. The enclave is not required: it would stop every report whenever it is down (it was for six hours on 2026-12-04). Independent operators come before mainnet, and with them a per-hour limit ([MAINNET.md](MAINNET.md)).
- **How far the index can be moved or foreseen.** Bluesky and GDELT, the sources anyone can feed or that come and go, now weigh 0.2 and 0.15, LunarCrush (distinct creators, after its spam filtering) 0.6, and every update moves at most 20% of the last value (it was 50%); a hundred posts from one Bluesky account move a quiet trend about 2 points instead of 6.6, and a source coming back steps the index over a few reports instead of one (GDELT's return on 2026-12-04 took Star Wars: Starfighter from 74.7 to 51.1 in one report under the old weights).
  A method change phased in over a day steps no index, but while the blend runs anyone who computes both methods from the published readings knows each trend's drift (E1 above); the next method change switches at one report with perp opens and new series paused across it.
  Tredio's API publishes a trend's readings only once a report that could use them is on chain, on the free routes and the paid x402 history alike (`backend/test/published-readings.test.ts`, `backend/test/x402.test.ts`), and LunarCrush, about half of most indexes, needs a key, so the next index cannot be read off Tredio or the raw sources ahead of its report; a perp fills at the report after its request, and someone with their own LunarCrush access could still estimate the next report; while the clamp is catching up a move, perp opens in that move's direction wait (its next reports' direction is known), and each side of each trend's market is capped by its share of the pool scaled by the trend's attention (the live trends share twice the pool's cash: G2), so what anyone who foresees a report can hold shrinks with the trend's attention.
- **Keys.** The upgrade authority and the admin are a 2-of-3 Squads multisig's vault on devnet, whose member keys the team holds today; mainnet's members are independent, with a time lock ([MAINNET.md](MAINNET.md)). The operator key only labels and pauses.
- **One perps pool.** The live trends share one pool: each side's open interest across every trend stays within twice its cash at the fills (G2); a winning close the pool cannot pay in full is paid what it holds (`SocializedLoss`).
- **The model's reach.** The Lean model covers the money rules of series, the book, perps settlement and the clamp; coins and sessions are covered by the integration tests and the fuzzer.
- **The fuzzer's inputs.** It drives the public instructions with well-formed accounts; substituted and malformed accounts are covered by `attacks.rs` and the integration tests.

## Reporting a vulnerability

Write to security@tredio.bid before you share an issue anywhere else, with the steps or transactions that show it.
Test on devnet only, with accounts you own, and give us reasonable time to fix it before you publish.
[tredio.bid/security](https://tredio.bid/security) has the full policy.
