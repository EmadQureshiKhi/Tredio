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

/-!
The pro-rata haircut (`instructions/pool.rs`): a close with claim `c`, when the pool's assets are `A`
and every counted claim, this one included, sums to `C`, is paid the whole claim while the assets
cover the claims, else `c * A / C`, rounded down (`haircut_payout`).
-/

/-- What a close is paid on claim `c` against assets `A` and claims `C`. -/
def haircutPay (A C c : Nat) : Nat := if C ≤ A then c else c * A / C

/-- A close is never paid more than its claim, nor more than the assets when they fall short. -/
theorem haircut_pay_bounded (A C c : Nat) (hc : c ≤ C) :
    haircutPay A C c ≤ c ∧ (A < C → haircutPay A C c ≤ A) := by
  unfold haircutPay
  constructor
  · split
    · exact Nat.le_refl c
    · rename_i h
      exact Nat.div_le_of_le_mul (by rw [Nat.mul_comm C c]; exact Nat.mul_le_mul_left c (Nat.le_of_lt (Nat.lt_of_not_le h)))
  · intro hlt
    split
    · rename_i h
      exact absurd h (Nat.not_le_of_lt hlt)
    · exact Nat.div_le_of_le_mul (Nat.mul_le_mul_right A hc)

/-- Paying a claim exactly at the ratio (`p * C = c * A`) leaves the same ratio for the claims still
open: `(A - p) / (C - c) = A / C`, as a product. -/
theorem haircut_keeps_ratio (A C c p : Nat) (h : p * C = c * A) :
    (A - p) * C = A * (C - c) := by
  rw [Nat.sub_mul, Nat.mul_sub, h, Nat.mul_comm c A]

/-- Closes paid one after another at the exact ratio of what is left: from assets `A` and claims `C`,
the claims `cs` in this order were paid `ps`. -/
inductive Paid : Nat → Nat → List Nat → List Nat → Prop
  | nil (A C : Nat) : Paid A C [] []
  | cons (A C c p : Nat) (cs ps : List Nat) :
      p * C = c * A → p ≤ c → c ≤ C → Paid (A - p) (C - c) cs ps → Paid A C (c :: cs) (p :: ps)

/-- Each claim in `cs` was paid the matching amount in `ps` at the ratio `A0 / C0`. -/
inductive AtRatio (A0 C0 : Nat) : List Nat → List Nat → Prop
  | nil : AtRatio A0 C0 [] []
  | cons {c p : Nat} {cs ps : List Nat} : p * C0 = c * A0 → AtRatio A0 C0 cs ps → AtRatio A0 C0 (c :: cs) (p :: ps)

/-- Whatever the order, every close is paid at the first close's ratio: each payment `p` on a claim
`c` satisfies `p * C0 = c * A0`, so what a claim is paid depends on the claim alone, not on the
order of the closes. -/
theorem haircut_order_independent {A C : Nat} {cs ps : List Nat} (h : Paid A C cs ps) :
    ∀ A0 C0 : Nat, A * C0 = A0 * C → AtRatio A0 C0 cs ps := by
  induction h with
  | nil => intro _ _ _; exact AtRatio.nil
  | cons A C c p cs ps hpay hpc hcC _ ih =>
    intro A0 C0 hinv
    have hp : p * C0 = c * A0 := by
      cases Nat.eq_zero_or_pos C with
      | inl hz =>
        have hc0 : c = 0 := by omega
        have hp0 : p = 0 := by omega
        rw [hc0, hp0, Nat.zero_mul, Nat.zero_mul]
      | inr hpos =>
        apply Nat.eq_of_mul_eq_mul_right hpos
        calc p * C0 * C = p * C * C0 := by rw [Nat.mul_right_comm]
          _ = c * A * C0 := by rw [hpay]
          _ = c * (A * C0) := by rw [Nat.mul_assoc]
          _ = c * (A0 * C) := by rw [hinv]
          _ = c * A0 * C := by rw [Nat.mul_assoc]
    refine AtRatio.cons hp (ih A0 C0 ?_)
    rw [Nat.sub_mul, Nat.mul_sub, hinv, hp, Nat.mul_comm c A0]

/-- The payment a claim gets at the first ratio is determined by the claim: `c * A0 / C0`. -/
theorem haircut_pay_determined (A0 C0 c p : Nat) (hC : 0 < C0) (h : p * C0 = c * A0) : p = c * A0 / C0 := by
  rw [← h, Nat.mul_div_cancel _ hC]

/-- With the program's rounding down, a close never lowers the ratio for the claims still open: what it
leaves over what is still claimed is at least what was there before. -/
theorem haircut_floor_never_lowers_ratio (A C c : Nat) :
    A * (C - c) ≤ (A - c * A / C) * C := by
  rw [Nat.sub_mul, Nat.mul_sub, Nat.mul_comm A c]
  exact Nat.sub_le_sub_left (Nat.div_mul_le_self (c * A) C) (A * C)

end TredioModel.Perps
