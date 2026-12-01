/-
Up/Down series, as the `tredio` program keeps them (`instructions/series.rs`).

Amounts are raw units: one Up and one Down token unit together are backed by one micro-USDC.
A complete set mints for its price and redeems for it at any time; once settled, the winning
side pays one unit per token, and a void series pays half of all tokens, rounded down once per
redemption. Every subtraction is checked: an operation that would underflow is refused (`none`).
-/
namespace TredioModel.Series

inductive Outcome where
  | open | up | down | void
  deriving Repr, DecidableEq

structure S where
  up : Nat
  down : Nat
  backing : Nat
  outcome : Outcome
  deriving Repr, DecidableEq

inductive Op where
  | mint (n : Nat)
  | redeemSets (n : Nat)
  | settle (o : Outcome)
  | redeemWinnings (u d : Nat)
  deriving Repr

/-- What the series owes its holders (`Series::obligations`). -/
def obligations (s : S) : Nat :=
  match s.outcome with
  | .up => s.up
  | .down => s.down
  | .void => (s.up + s.down) / 2
  | .open => max s.up s.down

def payout (o : Outcome) (u d : Nat) : Nat :=
  match o with
  | .up => u
  | .down => d
  | _ => (u + d) / 2

def step (s : S) : Op → Option S
  | .mint n => if s.outcome = .open ∧ 0 < n then some { s with up := s.up + n, down := s.down + n, backing := s.backing + n } else none
  | .redeemSets n =>
    if 0 < n ∧ n ≤ s.up ∧ n ≤ s.down ∧ n ≤ s.backing then some { s with up := s.up - n, down := s.down - n, backing := s.backing - n } else none
  | .settle o => if s.outcome = .open ∧ o ≠ .open then some { s with outcome := o } else none
  | .redeemWinnings u d =>
    if s.outcome ≠ .open ∧ 0 < u + d ∧ u ≤ s.up ∧ d ≤ s.down ∧ payout s.outcome u d ≤ s.backing then
      some { s with up := s.up - u, down := s.down - d, backing := s.backing - payout s.outcome u d }
    else none

def run (s : S) : List Op → Option S
  | [] => some s
  | op :: ops => match step s op with
    | some s' => run s' ops
    | none => none

def empty : S := ⟨0, 0, 0, .open⟩

/-- The invariant: while open, both supplies equal the backing; in every state the backing covers
what the series owes. -/
def Inv (s : S) : Prop :=
  (s.outcome = .open → s.up = s.backing ∧ s.down = s.backing) ∧ obligations s ≤ s.backing

theorem inv_empty : Inv empty := by
  simp [Inv, empty, obligations]

theorem step_inv (s s' : S) (op : Op) (h : Inv s) (hs : step s op = some s') : Inv s' := by
  obtain ⟨hopen, hob⟩ := h
  cases op with
  | mint n =>
    simp only [step] at hs
    split at hs
    · next hc =>
      cases hs
      obtain ⟨ho, _⟩ := hc
      obtain ⟨hu, hd⟩ := hopen ho
      refine ⟨fun _ => ⟨by dsimp only; omega, by dsimp only; omega⟩, ?_⟩
      simp [obligations, ho]
      omega
    · cases hs
  | redeemSets n =>
    simp only [step] at hs
    split at hs
    · next hc =>
      cases hs
      obtain ⟨_, h1, h2, h3⟩ := hc
      refine ⟨fun ho => ?_, ?_⟩
      · obtain ⟨hu, hd⟩ := hopen ho
        exact ⟨by simp; omega, by simp; omega⟩
      · cases hout : s.outcome <;> simp [obligations, hout] at hob ⊢ <;> omega
    · cases hs
  | settle o =>
    simp only [step] at hs
    split at hs
    · next hc =>
      cases hs
      obtain ⟨ho, hno⟩ := hc
      obtain ⟨hu, hd⟩ := hopen ho
      refine ⟨fun h => absurd h hno, ?_⟩
      cases o <;> simp [obligations] at hno ⊢ <;> omega
    · cases hs
  | redeemWinnings u d =>
    simp only [step] at hs
    split at hs
    · next hc =>
      cases hs
      obtain ⟨hno, _, hu, hd, hp⟩ := hc
      refine ⟨fun h => absurd h hno, ?_⟩
      cases hout : s.outcome <;> simp [obligations, payout, hout] at hob hp hno ⊢ <;> omega
    · cases hs

theorem run_inv (ops : List Op) (s s' : S) (h : Inv s) (hr : run s ops = some s') : Inv s' := by
  induction ops generalizing s with
  | nil => simp [run] at hr; subst hr; exact h
  | cons op rest ih =>
    simp only [run] at hr
    split at hr
    · next s1 hs => exact ih s1 (step_inv s s1 op h hs) hr
    · cases hr

/-- Any sequence of operations from an empty series leaves the backing covering what is owed. -/
theorem backing_covers (ops : List Op) (s : S) (h : run empty ops = some s) : obligations s ≤ s.backing :=
  (run_inv ops empty s inv_empty h).2

/-- While a series trades, Up supply, Down supply and backing are equal. -/
theorem open_supplies_equal (ops : List Op) (s : S) (h : run empty ops = some s) (ho : s.outcome = .open) :
    s.up = s.backing ∧ s.down = s.backing :=
  (run_inv ops empty s inv_empty h).1 ho

end TredioModel.Series
