# Tredio's money maths in Lean 4

A model of the rules that move USDC in the `tredio` program, with theorems the Lean kernel checks.
It uses Lean 4.36.0 alone (no libraries), has no `sorry`, and its theorems rest only on Lean's standard axioms (`propext`, `Quot.sound`, `Classical.choice`); `lake env lean Axioms.lean` prints them.

## What is proved, about the model

- `Series`: from an empty series, after any sequence of complete-set mints and redemptions, a settlement (Up, Down or void) and redemptions of winnings, the backing covers what the series owes (`backing_covers`), and while the series trades its Up supply, Down supply and backing are equal (`open_supplies_equal`).
- `Registry`: the move clamp applies a move within the limit unchanged (`clamp_within`), keeps every result between the last index and the proposal (`clamp_between`), and never moves by more than the limit (`clamp_moves_at_most`).
- `Perps`: settling a position conserves value between the pool, the trader and the fee (`settle_conserves`); the trader is paid at most its equity and at most what the pool holds (`payout_bounded`); a shortfall happens only when the pool is emptied (`shortfall_only_when_empty`); and funding credited to the smaller side never exceeds what the larger side pays (`funding_received_le_paid`).
- `Book`: a fill against a resting ask or bid conserves USDC and tokens between taker, maker, locks and fees (`buy_conserves`, `sell_conserves`), and the fee never exceeds the traded USDC (`fee_le_usdc`).

## How the model is tied to the program

The model is also an executable (`lake build`, then `.lake/build/bin/model`, one command per line).
`programs/tests/tests/model.rs` sends the same inputs to it and to the program: 3,000 random clamp inputs against the program's own `clamp_move`, and random sequences of mints, redemptions, settlements and winnings through the compiled program in LiteSVM.
Every answer must match after every step, refusals included.

This shows the program and the model agree on those inputs.
It is not a proof about the deployed program's bytes, and nothing here claims one.

## Run

```bash
cd proofs && lake build && lake env lean Axioms.lean
cd ../programs/tests && cargo test --release --test model
```
