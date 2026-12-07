import TredioModel
open TredioModel

/-!
The model as an executable, for comparing it with the compiled programs on the same inputs.
One command per line on stdin, one answer per line on stdout:

  `mint n` · `redeem n` · `settle up|down|void` · `winnings u d`  → `ok <up> <down> <backing> <outcome>` or `refused`
  `reset`                                                       → `ok 0 0 0 open`
  `clamp <last> <proposed> <bps>`                               → the clamped index
  `fee <usdc> <bps>`                                            → the book's taker fee
  `late <long 0|1> <oldest> <latest>`                           → a late close's index
  `haircut <assets> <claims> <claim>`                           → what a close is paid on its claim
  `take <owner usdc> <owner tokens> <seat usdc> <seat tokens> <locked usdc> <locked tokens>`
                                                                → the owner's USDC and tokens once its seat is taken
-/

def outcomeName : Series.Outcome → String
  | .open => "open" | .up => "up" | .down => "down" | .void => "void"

def render (s : Series.S) : String := s!"ok {s.up} {s.down} {s.backing} {outcomeName s.outcome}"

partial def loop (stdin : IO.FS.Stream) (stdout : IO.FS.Stream) (s : Series.S) : IO Unit := do
  let line ← stdin.getLine
  if line.isEmpty then return
  let w := ((line.replace "\n" "").replace "\r" "" |>.splitOn " ").filter (· ≠ "")
  let n (i : Nat) : Nat := (w.getD i "0").toNat!
  let apply (op : Series.Op) : IO Series.S := do
    match Series.step s op with
    | some s' => stdout.putStrLn (render s'); pure s'
    | none => stdout.putStrLn "refused"; pure s
  let s' ← match w with
    | ["reset"] => do stdout.putStrLn (render Series.empty); pure Series.empty
    | ["mint", _] => apply (.mint (n 1))
    | ["redeem", _] => apply (.redeemSets (n 1))
    | ["settle", o] => apply (.settle (match o with | "up" => .up | "down" => .down | _ => .void))
    | ["winnings", _, _] => apply (.redeemWinnings (n 1) (n 2))
    | ["clamp", _, _, _] => do stdout.putStrLn (toString (Registry.clampMove (n 1) (n 2) (n 3))); pure s
    | ["fee", _, _] => do stdout.putStrLn (toString (Book.feeOn (n 1) (n 2))); pure s
    | ["late", _, _, _] => do stdout.putStrLn (toString (Perps.lateCloseIndex (n 1 == 1) (n 2) (n 3))); pure s
    | ["haircut", _, _, _] => do stdout.putStrLn (toString (Perps.haircutPay (n 1) (n 2) (n 3))); pure s
    | ["take", _, _, _, _, _, _] => do
        let t := Book.takeSeat { ownerUsdc := n 1, ownerTokens := n 2, seatUsdc := n 3, seatTokens := n 4, lockedUsdc := n 5, lockedTokens := n 6 }
        stdout.putStrLn s!"{t.ownerUsdc} {t.ownerTokens}"; pure s
    | _ => do stdout.putStrLn "unknown"; pure s
  stdout.flush
  loop stdin stdout s'

def main : IO Unit := do
  loop (← IO.getStdin) (← IO.getStdout) Series.empty
