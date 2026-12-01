/-
The registry's move clamp (`registry::clamp_move`): one report moves an index by at most
`max_move_bps` of its last value, never below the minimum index.
-/
namespace TredioModel.Registry

def MIN_INDEX : Nat := 10000
def BPS : Nat := 10000

def maxDelta (last bps : Nat) : Nat := last * bps / BPS

def clampMove (last proposed bps : Nat) : Nat :=
  if proposed > last ∧ proposed - last > maxDelta last bps then last + maxDelta last bps
  else if proposed < last ∧ last - proposed > maxDelta last bps then max (last - maxDelta last bps) MIN_INDEX
  else proposed

/-- The applied value lies between the last index and the proposal (it moves toward it, never past it). -/
theorem clamp_between (last proposed bps : Nat) (hmin : MIN_INDEX ≤ proposed) :
    (min last proposed ≤ clampMove last proposed bps) ∧ (clampMove last proposed bps ≤ max last proposed) := by
  unfold clampMove MIN_INDEX at *
  split
  · constructor <;> (simp only [Nat.min_def, Nat.max_def]; split <;> omega)
  · split
    · constructor <;> (simp only [Nat.min_def, Nat.max_def]; repeat' split) <;> omega
    · constructor <;> (simp only [Nat.min_def, Nat.max_def]; split <;> omega)

/-- The change applied by one report is at most the limit. -/
theorem clamp_moves_at_most (last proposed bps : Nat) (hmin : MIN_INDEX ≤ proposed) :
    clampMove last proposed bps ≤ last + maxDelta last bps ∧ last ≤ clampMove last proposed bps + maxDelta last bps := by
  unfold clampMove MIN_INDEX at *
  split
  · omega
  · split
    · simp only [Nat.max_def]; split <;> omega
    · omega

/-- A move within the limit is applied unchanged. -/
theorem clamp_within (last proposed bps : Nat) (h1 : proposed ≤ last + maxDelta last bps) (h2 : last ≤ proposed + maxDelta last bps) :
    clampMove last proposed bps = proposed := by
  unfold clampMove
  split
  · omega
  · split
    · omega
    · rfl

end TredioModel.Registry
