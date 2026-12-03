/**
 * Attention next to price: both series as percent change from the start of the same window, so a
 * 0-to-100 index and a dollar price share one axis, and one plain sentence on how each moved.
 */

export interface Point {
  t: number;
  v: number;
}

/** Points at or after `since`, each as percent change from the first of them. */
export function rebased(points: readonly Point[], since: number): Point[] {
  const rows = points.filter((p) => p.t >= since && Number.isFinite(p.v));
  const first = rows[0]?.v;
  if (!first) return [];
  return rows.map((p) => ({ t: p.t, v: (p.v / first - 1) * 100 }));
}

/**
 * Percent change over the window: from the last point at or before `since` (or the first after it,
 * for a younger series) to the newest point. Null with fewer than two points or a zero start.
 */
export function changeSince(points: readonly Point[], since: number): number | null {
  if (points.length < 2) return null;
  let start = points[0]!;
  for (const p of points) {
    if (p.t <= since) start = p;
    else break;
  }
  const end = points[points.length - 1]!;
  if (end === start || !start.v) return null;
  return (end.v / start.v - 1) * 100;
}

/** "rose 12.4%", "fell 1.3%" or "held steady" (under `steady` percent either way). */
function moved(change: number, steady: number): string {
  if (Math.abs(change) < steady) return "held steady";
  return `${change > 0 ? "rose" : "fell"} ${Math.abs(change).toFixed(1)}%`;
}

/**
 * The start both series share: the window's, or the younger series' first point when it began later
 * (a trend listed yesterday has no attention to set beside last week's prices).
 */
export function sharedStart(windowStart: number, ...series: ReadonlyArray<readonly Point[]>): number {
  return Math.max(windowStart, ...series.map((s) => s.find((p) => p.t >= windowStart)?.t ?? windowStart));
}

/**
 * One sentence on the window: how attention and the price each moved. Attention counts as steady
 * under 2% and the price under 0.5%: an index moves in bigger steps than a liquid price.
 */
export function compareSentence(window: "24h" | "7d" | "listed", attention: number | null, price: number | null, priceName: string): string | null {
  if (attention === null || price === null) return null;
  const span = window === "24h" ? "Over the last day" : window === "7d" ? "Over the last week" : "Since the trend listed";
  const a = moved(attention, 2);
  const p = moved(price, 0.5);
  if (a === "held steady" && p === "held steady") return `${span}, attention and the ${priceName} price both held steady.`;
  return `${span}, attention ${a} while the ${priceName} price ${p}.`;
}
