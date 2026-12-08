# Tredio's money maths in Lean 4

A model of the rules that move USDC in the `tredio` program, with theorems the Lean kernel checks.
It uses Lean 4.36.0 alone (no libraries), has no `sorry`, and its theorems rest only on Lean's standard axioms (`propext`, `Quot.sound`, `Classical.choice`); `lake env lean Axioms.lean` prints them.

## What is proved, about the model

- `Series`: from an empty series, after any sequence of complete-set mints and redemptions, a settlement (Up, Down or void) and redemptions of winnings, the backing covers what the series owes (`backing_covers`), and while the series trades its Up supply, Down supply and backing are equal (`open_supplies_equal`).
- `Registry`: the move clamp applies a move within the limit unchanged (`clamp_within`), keeps every result between the last index and the proposal (`clamp_between`), and never moves by more than the limit (`clamp_moves_at_most`).
- `Perps`: settling a position conserves value between the pool, the trader and the fee (`settle_conserves`); the trader is paid at most its equity and at most what the pool holds (`payout_bounded`); a shortfall happens only when the pool is emptied (`shortfall_only_when_empty`); funding credited to the smaller side never exceeds what the larger side pays (`funding_received_le_paid`); and a close whose report left the history fills no better for the trader than the oldest or the latest checkpoint (`late_close_no_better`).
  The pro-rata haircut (`instructions/pool.rs`, release of 2026-12-07): a close is paid at most its claim, and at most the assets when they fall short (`haircut_pay_bounded`); paying a claim at the ratio of assets to claims leaves that ratio for the claims still open (`haircut_keeps_ratio`), so closes paid one after another at the exact ratio each get the first close's ratio whatever their order (`haircut_order_independent`), a payment the claim alone determines (`haircut_pay_determined`); with the program's rounding down, a close never lowers the ratio for the others (`haircut_floor_never_lowers_ratio`).
- `Book`: a fill against a resting ask or bid conserves USDC and tokens between taker, maker, locks and fees (`buy_conserves`, `sell_conserves`), the fee never exceeds the traded USDC (`fee_le_usdc`) and rounds up (`fee_rounds_up`), and taking a maker's seat conserves USDC and tokens and leaves all of them with the seat's owner (`take_seat_conserves`).

## How the model is tied to the program

The model is also an executable (`lake build`, then `.lake/build/bin/model`, one command per line).
`programs/tests/tests/model.rs` sends the same inputs to it and to the program: 3,000 random clamp inputs against the program's own `clamp_move`, 3,000 taker fees against `fee_on`, 3,000 late closes against `late_close_index`, 3,000 haircut payouts against `haircut_payout`, random sequences of mints, redemptions, settlements and winnings through the compiled program in LiteSVM, and seats taken in LiteSVM from makers with random resting and partly filled orders, whose owners must end up with what `takeSeat` says.
Every answer must match after every step, refusals included.

This shows the program and the model agree on those inputs.
It is not a proof about the deployed program's bytes, and nothing here claims one.

## Run

```bash
cd proofs && lake build && lake env lean Axioms.lean
cd ../programs/tests && cargo test --release --test model
```
