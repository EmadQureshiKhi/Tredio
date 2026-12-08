// What the demo traders write: call notes, thread posts, replies to each other's calls and the notes
// on their paid signals. Every line is about attention (the index, its move, the sources the API
// publishes for the trend), never about the people or events behind a trend, and a line that names a
// position is used only when the persona holds it. Pure, so it is tested without the API.
import type { Rng, Side, Style } from "./plan";

/** A live trend as the API lists it (`/v1/trends`). */
export interface TrendInfo {
  identifier: string;
  /** The registry's trend number. */
  number: number;
  displayName: string;
  status: string;
  /** Points, 0 to 100. */
  index: number;
  /** Percent over the last day, or null. */
  change24h: number | null;
  readings?: Partial<Record<"wikipedia" | "bluesky" | "lunarcrush" | "hn" | "gdelt", { value: number; windowSec: number } | null>>;
  rotatingOut?: boolean;
}

export const pick = <T>(xs: readonly T[], rng: Rng): T => xs[Math.floor(rng() * xs.length)]!;
const points = (n: number) => n.toFixed(1);
const percent = (n: number) => `${n >= 0 ? "+" : ""}${n.toFixed(1)}%`;
const count = (n: number) => (n >= 10_000 ? `${Math.round(n / 1000)}k` : n.toLocaleString("en-US"));

/** Fills {name}, {index}, {change} and {when}; null when the template needs a figure the trend does not have. */
function fill(template: string, t: TrendInfo, extra: Record<string, string> = {}): string | null {
  const values: Record<string, string | null> = {
    name: t.displayName,
    index: points(t.index),
    change: t.change24h === null ? null : percent(t.change24h),
    wiki: t.readings?.wikipedia ? count(t.readings.wikipedia.value) : null,
    bsky: t.readings?.bluesky ? count(t.readings.bluesky.value) : null,
    ...extra,
  };
  let out = template;
  for (const [k, v] of Object.entries(values)) {
    if (!out.includes(`{${k}}`)) continue;
    if (v === null) return null;
    out = out.replaceAll(`{${k}}`, v);
  }
  return out;
}

/** The first template that fills, starting at a random one. */
function first(templates: readonly string[], t: TrendInfo, rng: Rng, extra?: Record<string, string>): string {
  const start = Math.floor(rng() * templates.length);
  for (let i = 0; i < templates.length; i++) {
    const s = fill(templates[(start + i) % templates.length]!, t, extra);
    if (s !== null) return s;
  }
  return t.displayName;
}

const UP_NOTES = [
  "{name} at {index} and the readers keep arriving. Higher {when}.",
  "{change} on the day for {name} and both Wikipedia and Bluesky agree. Staying with the move.",
  "{wiki} Wikipedia views in a day for {name}. Attention like that rarely fades overnight.",
  "{bsky} people posting about {name} on Bluesky in the last day. I expect the index to hold above {index} {when}.",
  "Quiet start for {name}, but mentions keep picking up. Calling it higher {when}.",
  "Coverage of {name} is broadening, not fading. Up {when}.",
  "Second wave on {name} looks likely to me. Up from {index}.",
  "The index for {name} has room above {index}. More sources picking it up each hour.",
  "Every dip on {name} this week was bought by more attention. Up {when}.",
  "{name} is the story people are still discovering. Above {index} {when}.",
];
const DOWN_NOTES = [
  "{name} looks tired at {index}. The replies are thinning out.",
  "Peak attention on {name} is behind us, I think. Lower {when}.",
  "{change} already and little new to say about {name}. Fading it.",
  "The news cycle is moving on from {name}. Drifting below {index} {when}.",
  "Mentions of {name} are mostly reposts now. That is usually the top.",
  "{name} at {index} prices in more attention than the sources show. Calling a cool-off.",
  "Wikipedia views for {name} are off their high. Down {when}.",
  "{bsky} people posting on {name} is a lot, but fewer than yesterday. Lower {when}.",
  "Attention on {name} needs a fresh story to hold {index}. I do not see one. Down.",
  "The spike on {name} came fast and will leave fast. Under {index} {when}.",
];

const POSTS = [
  "Index check on {name}: {index}, {change} over the day.",
  "{name}: {wiki} Wikipedia views in a day and {bsky} people posting on Bluesky. Index {index}.",
  "Watching {name} today. {index} feels early to me.",
  "Anyone else trading {name}? The book looks thin for how much people are posting.",
  "{name} keeps surprising me. {change} on the day.",
  "The sources for {name} are split: views up, posts flat. Waiting for one to break.",
  "Rotation out of {name} has not started yet, as far as I can see.",
  "{name} at {index}. Curious where the next report lands.",
  "Slow day for {name}. {change} and not much new on Bluesky.",
  "{bsky} distinct people posting about {name} on Bluesky. That is the number I watch.",
  "If {name} holds {index} through the evening, the weekly Up looks cheap.",
  "Funding on {name} perps is worth a look at {index}.",
];
const HOLDING_POSTS = [
  "Holding a {side} on {name} from earlier. Index {index} now.",
  "Still {side} {name}. {change} on the day so far.",
  "Kept my {side} on {name} open through the last report. {index} now.",
];
const AGREE = [
  "Agree with @{handle} here. The readers are still arriving for {name}.",
  "Same read as @{handle} on {name}.",
  "@{handle} has this one right, I think. {name} at {index} looks the same to me.",
  "With @{handle} on {name}. The sources point the same way.",
];
const DISAGREE = [
  "I see {name} the other way, @{handle}. {index} looks stretched to me.",
  "Not sure about this one, @{handle}. The sources are cooling on {name}.",
  "On the other side of @{handle} on {name}. We will see at the resolve.",
  "Respectfully, @{handle}, {change} on the day says otherwise for {name}.",
];
const SIGNAL_OPEN = ["Attention on {name} keeps building.", "{name} at {index}: taking the {side} side.", "Sources lean {lean} on {name}.", "{change} on the day; {side} {name} from here."];
const SIGNAL_CLOSE = ["Done with {name} for now.", "Closing {name}: the move played out.", "Taking {name} off at {index}."];

/** A call note under the API's 280 characters. */
export function callNote(t: TrendInfo, direction: Side, horizonSec: number, rng: Rng): string {
  const when = horizonSec >= 604_800 ? "this week" : "by tomorrow";
  return first(direction === "up" ? UP_NOTES : DOWN_NOTES, t, rng, { when }).slice(0, 280);
}

/** A thread post under the API's 500 characters; `holding` names a perp the persona holds on the trend. */
export function postBody(t: TrendInfo, rng: Rng, holding?: "long" | "short"): string {
  if (holding && rng() < 0.5) return first(HOLDING_POSTS, t, rng, { side: holding }).slice(0, 500);
  return first(POSTS, t, rng).slice(0, 500);
}

/** An answer to another persona's call: agreeing or not. */
export function replyBody(t: TrendInfo, handle: string, agree: boolean, rng: Rng): string {
  return first(agree ? AGREE : DISAGREE, t, rng, { handle }).slice(0, 500);
}

/** A signal's note (the API takes 280 characters). */
export function signalNote(t: TrendInfo, kind: "open" | "close", side: "long" | "short", rng: Rng): string {
  return first(kind === "open" ? SIGNAL_OPEN : SIGNAL_CLOSE, t, rng, { side, lean: side === "long" ? "up" : "down" }).slice(0, 280);
}

/** Which way a persona calls a trend: its style read against the day's move, with some noise. */
export function callDirection(style: Style, change24h: number | null, rng: Rng): Side {
  const rising: Side = (change24h ?? 0) >= 0 ? "up" : "down";
  const falling: Side = rising === "up" ? "down" : "up";
  const follow = style === "momentum" ? 0.75 : style === "contrarian" ? 0.3 : 0.55;
  return rng() < follow ? rising : falling;
}

/** Whether a persona agrees with a call: it agrees when it would call the same way, most of the time. */
export function agrees(style: Style, call: Side, change24h: number | null, rng: Rng): boolean {
  const mine = callDirection(style, change24h, rng);
  return mine === call ? rng() < 0.85 : rng() < 0.2;
}
