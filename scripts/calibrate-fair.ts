/**
 * Calibrates the fair-value model behind the rest band and the house's quotes (the program's
 * `up_probability_wad`, mirrored in packages/sdk/src/fair.ts) from the live trends' index history: how
 * often an index changes (changes per second), how much it moves (log variance per second) and where
 * it drifts (mean log change per second). It only reads (the API's history, GET /v1/trends/:id) and
 * prints the parameters, in the units the admin's fair-value call takes, beside today's.
 *
 *   bun scripts/calibrate-fair.ts                         every live trend, the last 7 days
 *   bun scripts/calibrate-fair.ts --since <unix seconds>  only points observed at or after a time
 *                                                         (calibrate on one method's history: after a switch)
 *
 * The model: with probability exp(-changes * tau) the index does not change again before expiry,
 * otherwise its log diffuses with the variance rate and drift; so the variance and drift are measured
 * over all time (moving or not) and the change rate from the points where the index changed.
 */
export {};

const API = process.env.TREDIO_API?.trim() || "https://api.tredio.bid";
const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const since = Number(arg("--since") ?? 0);
const WAD = 1e18;
/** Today's constants (programs/tredio/src/math.rs). */
const TODAY = { variancePerSec: 0.36 / 86_400, changesPerSec: 1 / 600, driftPerSec: 0 };

interface Point {
  t: number;
  v: number;
}

const list = (await (await fetch(`${API}/v1/trends`)).json()) as { trends: Array<{ identifier: string }> };
let changes = 0;
let seconds = 0;
let sumLog = 0;
let sumLog2 = 0;
let steps = 0;
const per: Array<{ id: string; days: number; changesPerHour: number; dailyVol: number; driftPerDay: number }> = [];
for (const { identifier } of list.trends) {
  const res = await fetch(`${API}/v1/trends/${encodeURIComponent(identifier)}`);
  if (!res.ok) continue;
  const pts = ((await res.json()) as { index: Point[] }).index.filter((p) => p.t >= since && p.v > 0).sort((a, b) => a.t - b.t);
  if (pts.length < 3) continue;
  let c = 0;
  let s = 0;
  let l = 0;
  let l2 = 0;
  for (let i = 1; i < pts.length; i++) {
    const dt = pts[i]!.t - pts[i - 1]!.t;
    if (dt <= 0) continue;
    const x = Math.log(pts[i]!.v / pts[i - 1]!.v);
    if (pts[i]!.v !== pts[i - 1]!.v) c++;
    s += dt;
    l += x;
    l2 += x * x;
    steps++;
  }
  changes += c;
  seconds += s;
  sumLog += l;
  sumLog2 += l2;
  per.push({ id: identifier, days: s / 86_400, changesPerHour: (c / s) * 3600, dailyVol: Math.sqrt((l2 / s) * 86_400), driftPerDay: (l / s) * 86_400 });
}
if (seconds === 0) {
  console.log("calibrate: no history in the window");
  process.exit(1);
}
const fit = { variancePerSec: sumLog2 / seconds, changesPerSec: changes / seconds, driftPerSec: sumLog / seconds };
console.log(`${per.length} trends, ${(seconds / 86_400).toFixed(1)} trend-days, ${steps} steps, ${changes} changes${since ? `, since ${new Date(since * 1000).toISOString()}` : ""}`);
for (const p of per.sort((a, b) => a.id.localeCompare(b.id)))
  console.log(`  ${p.id.padEnd(46)} ${p.days.toFixed(1).padStart(5)} d  ${p.changesPerHour.toFixed(1).padStart(5)} changes/h  vol ${(p.dailyVol * 100).toFixed(0).padStart(4)}%/day  drift ${(p.driftPerDay * 100).toFixed(1).padStart(6)}%/day`);
const show = (m: typeof fit) =>
  `one change every ${(1 / m.changesPerSec).toFixed(0)} s, ${(Math.sqrt(m.variancePerSec * 86_400) * 100).toFixed(0)}% daily volatility, drift ${(m.driftPerSec * 86_400 * 100).toFixed(2)}% a day`;
console.log(`today:     ${show(TODAY)}`);
console.log(`measured:  ${show(fit)}`);
console.log(
  `parameters (WAD): variance_per_sec ${BigInt(Math.round(fit.variancePerSec * WAD))}, changes_per_sec ${BigInt(Math.round(fit.changesPerSec * WAD))}, drift_per_sec ${BigInt(Math.round(fit.driftPerSec * WAD))}`,
);
