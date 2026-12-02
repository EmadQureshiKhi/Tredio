import { cn } from "./cn";

/**
 * Marks the team's own accounts wherever an account shows (book orders, leaderboards, activity):
 * label 1 is the house market maker, label 2 the demo traders. A person's account (label 0) shows
 * nothing. The program records the label on the trading account, so anyone can check it.
 */
export function AccountTag({ label, size = "sm", className }: { label: number | null | undefined; size?: "xs" | "sm"; className?: string }) {
  if (label !== 1 && label !== 2) return null;
  const text = label === 1 ? "House" : "Demo trader";
  const title = label === 1 ? "Tredio's own market maker, labelled on chain" : "A demo trader the Tredio team runs, labelled on chain";
  return (
    <span
      title={title}
      data-testid="account-tag"
      data-label={label}
      className={cn(
        "inline-flex items-center whitespace-nowrap rounded-full border border-line bg-surface-2 font-strong text-text-2",
        size === "xs" ? "h-[18px] px-1.5 text-[10.5px]" : "h-6 px-2.5 text-[11.5px]",
        className,
      )}
    >
      {text}
    </span>
  );
}
