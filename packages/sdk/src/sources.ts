// How long each attention source's reading stays usable, in seconds. The oracle and every signer
// leave an older reading out of the index, the backend offers a candidate only while it has a
// usable reading, and the app marks older readings as stale: one table, so they cannot drift.
// Each window is a fraction of what the reading counts: GDELT counts a day of articles, so a
// 12-hour-old count still says something, and its API refuses shared server addresses often.
// LunarCrush readings end at least two hours before they are taken (readings.ts) and are renewed every
// six hours (or twelve, to spare a small allowance of calls), so they count for sixteen.
export const SOURCE_MAX_AGE_SEC = { lunarcrush: 57_600, bluesky: 7_200, gdelt: 43_200, wikipedia: 172_800, hn: 10_800, nansen: 43_200 } as const;

export type AttentionSource = keyof typeof SOURCE_MAX_AGE_SEC;
