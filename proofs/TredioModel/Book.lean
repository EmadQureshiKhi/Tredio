/-
One fill of the order book (`instructions/book.rs`, `place`): a taker buying `q` lots-worth of
tokens at the maker's tick pays `usdc + fee`; the maker's seat receives `usdc`; the fee accrues to
the market. A taker selling gives `q` tokens and receives `usdc - fee` from the maker's locked
USDC. Every fill conserves USDC and tokens between taker, maker and fees.
-/
namespace TredioModel.Book

structure Balances where
  takerUsdc : Nat
  takerTokens : Nat
  makerUsdc : Nat
  makerTokens : Nat
  /-- USDC a resting bid locked, or tokens a resting ask locked. -/
  lockedUsdc : Nat
  lockedTokens : Nat
  fees : Nat
  deriving Repr

def LOT : Nat := 1000
def BPS : Nat := 10000

def cost (size tick : Nat) : Nat := size / LOT * tick
/-- The taker fee, rounded up (book.rs `fee_on`): it never rounds away to nothing. -/
def feeOn (usdc bps : Nat) : Nat := (usdc * bps + (BPS - 1)) / BPS

/-- A taker buys `size` from a resting ask (tokens were locked by the maker when it rested). -/
def buyFromAsk (b : Balances) (size tick bps : Nat) : Option Balances :=
  let usdc := cost size tick
  let fee := feeOn usdc bps
  if usdc + fee ≤ b.takerUsdc ∧ size ≤ b.lockedTokens then
    some { b with takerUsdc := b.takerUsdc - (usdc + fee), takerTokens := b.takerTokens + size, makerUsdc := b.makerUsdc + usdc, lockedTokens := b.lockedTokens - size, fees := b.fees + fee }
  else none

/-- A taker sells `size` into a resting bid (USDC was locked by the maker when it rested). -/
def sellToBid (b : Balances) (size tick bps : Nat) : Option Balances :=
  let usdc := cost size tick
  let fee := feeOn usdc bps
  if size ≤ b.takerTokens ∧ usdc ≤ b.lockedUsdc ∧ fee ≤ usdc then
    some { b with takerTokens := b.takerTokens - size, takerUsdc := b.takerUsdc + (usdc - fee), makerTokens := b.makerTokens + size, lockedUsdc := b.lockedUsdc - usdc, fees := b.fees + fee }
  else none

def usdcTotal (b : Balances) : Nat := b.takerUsdc + b.makerUsdc + b.lockedUsdc + b.fees
def tokenTotal (b : Balances) : Nat := b.takerTokens + b.makerTokens + b.lockedTokens

theorem buy_conserves (b b' : Balances) (size tick bps : Nat) (h : buyFromAsk b size tick bps = some b') :
    usdcTotal b' = usdcTotal b ∧ tokenTotal b' = tokenTotal b := by
  simp only [buyFromAsk] at h
  split at h
  · cases h; simp only [usdcTotal, tokenTotal]; constructor <;> omega
  · cases h

theorem sell_conserves (b b' : Balances) (size tick bps : Nat) (h : sellToBid b size tick bps = some b') :
    usdcTotal b' = usdcTotal b ∧ tokenTotal b' = tokenTotal b := by
  simp only [sellToBid] at h
  split at h
  · cases h; simp only [usdcTotal, tokenTotal]; constructor <;> omega
  · cases h

/-- The fee never exceeds the traded USDC when the fee rate is at most 100%. -/
theorem fee_le_usdc (usdc bps : Nat) (h : bps ≤ BPS) : feeOn usdc bps ≤ usdc := by
  unfold feeOn BPS at *
  have hm : usdc * bps ≤ usdc * 10000 := Nat.mul_le_mul_left usdc h
  have hl : usdc * bps + (10000 - 1) < (usdc + 1) * 10000 := by
    rw [Nat.add_mul]; omega
  exact Nat.lt_succ_iff.mp ((Nat.div_lt_iff_lt_mul (by decide)).mpr hl)

/-- The fee rounds against the taker: it is never below the exact rate. -/
theorem fee_rounds_up (usdc bps : Nat) : usdc * bps ≤ feeOn usdc bps * BPS := by
  unfold feeOn BPS
  have := Nat.div_add_mod (usdc * bps + (10000 - 1)) 10000
  have := Nat.mod_lt (usdc * bps + (10000 - 1)) (show 10000 > 0 by decide)
  rw [Nat.mul_comm]; omega

/-- A maker seat and its owner, when another maker takes the seat (`take_weakest_seat`). -/
structure Seat where
  ownerUsdc : Nat
  ownerTokens : Nat
  seatUsdc : Nat
  seatTokens : Nat
  /-- USDC the seat's resting bids lock, and tokens its resting asks lock. -/
  lockedUsdc : Nat
  lockedTokens : Nat
  deriving Repr

/-- The seat's resting orders are cancelled (each lock back to the seat), then everything the seat
holds goes to its owner's account (USDC) and position (tokens), and the seat is empty. -/
def takeSeat (s : Seat) : Seat :=
  { ownerUsdc := s.ownerUsdc + (s.seatUsdc + s.lockedUsdc), ownerTokens := s.ownerTokens + (s.seatTokens + s.lockedTokens),
    seatUsdc := 0, seatTokens := 0, lockedUsdc := 0, lockedTokens := 0 }

def seatUsdc (s : Seat) : Nat := s.ownerUsdc + s.seatUsdc + s.lockedUsdc
def seatTokens (s : Seat) : Nat := s.ownerTokens + s.seatTokens + s.lockedTokens

/-- Taking a seat conserves USDC and tokens and leaves all of them with the old owner: nobody loses
anything to it, and the seat holds nothing afterwards. -/
theorem take_seat_conserves (s : Seat) :
    seatUsdc (takeSeat s) = seatUsdc s ∧ seatTokens (takeSeat s) = seatTokens s ∧
      (takeSeat s).ownerUsdc = seatUsdc s ∧ (takeSeat s).ownerTokens = seatTokens s := by
  simp only [takeSeat, seatUsdc, seatTokens]
  omega

end TredioModel.Book
