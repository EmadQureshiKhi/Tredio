/-
The perps loss order at settlement (`instructions/perps.rs`, `close`): the position's margin goes
to the pool first; a positive equity pays the fee and then the trader, the trader first when the
pool cannot pay both, and the pool never pays more than it holds. Funding: the receiving side is
credited at most what the paying side is charged.
-/
namespace TredioModel.Perps

structure Settled where
  pool : Nat
  payout : Nat
  fee : Nat
  shortfall : Nat
  deriving Repr

/-- `equity` is `none` when it is zero or negative (the pool keeps the margin, nothing is paid). -/
def settle (pool margin : Nat) (equity : Option Nat) (fee : Nat) : Settled :=
  let cash := pool + margin
  match equity with
  | none => { pool := cash, payout := 0, fee := 0, shortfall := 0 }
  | some eq =>
    let feeCharged := min fee eq
    let wanted := eq - feeCharged
    let payout := min wanted cash
    let fee' := min feeCharged (cash - payout)
    { pool := cash - payout - fee', payout, fee := fee', shortfall := wanted - payout }

/-- Value is conserved: what the pool held plus the margin equals what is left, paid out and charged. -/
theorem settle_conserves (pool margin fee : Nat) (equity : Option Nat) :
    let r := settle pool margin equity fee
    r.pool + r.payout + r.fee = pool + margin := by
  unfold settle
  cases equity <;> simp only [Nat.min_def] <;> (repeat' split) <;> omega

/-- The trader is never paid more than its equity, nor more than the pool can pay. -/
theorem payout_bounded (pool margin fee eq : Nat) :
    let r := settle pool margin (some eq) fee
    r.payout ≤ eq ∧ r.payout ≤ pool + margin := by
  unfold settle
  simp only [Nat.min_def]
  repeat' split
  all_goals omega

/-- A shortfall is exactly what the trader was owed and the pool could not pay; it arises only when the pool is emptied. -/
theorem shortfall_only_when_empty (pool margin fee eq : Nat) :
    let r := settle pool margin (some eq) fee
    r.shortfall > 0 → r.pool = 0 := by
  unfold settle
  simp only [Nat.min_def]
  repeat' split
  all_goals omega

/-- Funding over an interval: each contract of the larger side pays `paid` (the rate rounded up);
each contract of the smaller side receives `perDown` (the same rate rounded down), and the pool keeps
the rest. -/
def received (perDown receivers : Nat) : Nat := perDown * receivers

/-- The smaller side never receives more than the larger side pays: the pool is never out of pocket
for funding, and keeps at least the larger side's funding on the contracts the smaller does not match. -/
theorem funding_received_le_paid (perDown paid payers receivers : Nat) (hRate : perDown ≤ paid) (hSide : receivers ≤ payers) :
    received perDown receivers ≤ paid * payers := by
  unfold received
  exact Nat.mul_le_mul hRate hSide

/-- The index a close fills at once the first report after it has left the trend's history
(`late_close_index`): the worse for the trader of the oldest checkpoint still held and the latest. -/
def lateCloseIndex (isLong : Bool) (oldest latest : Nat) : Nat :=
  if isLong then min oldest latest else max oldest latest

/-- A late close is never better for the trader than either checkpoint it could have chosen: a long
sells at no more than either, a short buys back at no less than either. -/
theorem late_close_no_better (isLong : Bool) (oldest latest : Nat) :
    (isLong = true → lateCloseIndex isLong oldest latest ≤ oldest ∧ lateCloseIndex isLong oldest latest ≤ latest) ∧
      (isLong = false → oldest ≤ lateCloseIndex isLong oldest latest ∧ latest ≤ lateCloseIndex isLong oldest latest) := by
  unfold lateCloseIndex
  cases isLong <;> simp only [Nat.min_def, Nat.max_def] <;> (repeat' split) <;> simp_all <;> omega

end TredioModel.Perps
