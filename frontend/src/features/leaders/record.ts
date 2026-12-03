import { RANKED, RANKED_CALLER } from "@tredio/sdk/browser";
import type { CallerRow, RecordFields } from "@/lib/api";

type Need = RecordFields["needs"][number] | CallerRow["needs"][number];

const plural = (n: number, one: string, many: string) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/** One need in words: "8 more closed trades", "trades on 2 more days", "a linked trading account". */
export function needText(n: Need): string {
  const left = Math.max(0, Math.ceil(n.need - n.have));
  switch (n.what) {
    case "closedTrades":
      return `${plural(left, "more closed trade", "more closed trades")}`;
    case "activeDays":
      return `trades on ${plural(left, "more day", "more days")}`;
    case "volumeUsdc":
      return `${left.toLocaleString("en-US")} more USDC traded`;
    case "resolvedCalls":
      return `${plural(left, "more resolved call", "more resolved calls")}`;
    case "linkedAccount":
      return "a linked trading account";
  }
}

/** What keeps a row off the ranking, in one line: "Needs 8 more closed trades and trades on 2 more days". */
export function recordNote(r: { needs: Need[]; related?: boolean }): string {
  if (r.related) return "Trades mostly with accounts from its own network";
  const parts = r.needs.map(needText);
  if (!parts.length) return "";
  const list = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
  return `Needs ${list}`;
}

export const TRADER_BAR = `Traders rank after ${RANKED.closedTrades} closed trades on ${RANKED.activeDays} different days with ${RANKED.volumeUsdc} USDC traded, so one lucky streak, or the luckiest of many new accounts, cannot top the list. Trades between accounts opened from the same network do not count toward it.`;
export const CALLER_BAR = `Callers rank after ${RANKED_CALLER.resolvedCalls} resolved calls, with a linked trading account that traded on ${RANKED_CALLER.activeDays} different days.`;
