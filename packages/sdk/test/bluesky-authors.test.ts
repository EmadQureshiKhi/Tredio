import { describe, expect, test } from "bun:test";
import { BLUESKY_AUTHORS_CAP, BLUESKY_MAX_SEARCHES, BLUESKY_MIN_SLICE_SEC, BLUESKY_PAGE, blueskyCountsAuthors, BLUESKY_AUTHORS_FROM_SEC, countBlueskyAuthors, parseBlueskyPage } from "../src";

/**
 * A fake of Bluesky's search: posts at given times by given authors; each search answers the newest
 * page of its slice, with a cursor when the slice holds more (as the AppView does, which refuses the
 * cursor itself without an account).
 */
function fakeBluesky(posts: Array<{ at: number; did: string }>) {
  const urls: string[] = [];
  const get = async (url: string) => {
    urls.push(url);
    const u = new URL(url);
    const since = Date.parse(u.searchParams.get("since")!) / 1000;
    const until = Date.parse(u.searchParams.get("until")!) / 1000;
    expect(u.searchParams.get("sort")).toBe("latest");
    const inSlice = posts.filter((p) => p.at >= since && p.at < until).sort((a, b) => b.at - a.at);
    const page = inSlice.slice(0, BLUESKY_PAGE);
    return { posts: page.map((p) => ({ author: { did: p.did } })), ...(inSlice.length > BLUESKY_PAGE ? { cursor: "next" } : {}) };
  };
  return { get, urls };
}

const FROM = 1_796_500_000;
const TO = FROM + 86_400;
const spread = (n: number, did: (i: number) => string, from = FROM, to = TO) => Array.from({ length: n }, (_, i) => ({ at: from + Math.floor(((i + 0.5) * (to - from)) / n), did: did(i) }));

describe("distinct Bluesky authors over a window", () => {
  test("a window with less than a page is one search, its authors counted once each", async () => {
    const b = fakeBluesky([...spread(30, (i) => `did:plc:a${i % 12}`)]);
    expect(await countBlueskyAuthors("q", FROM, TO, b.get)).toEqual({ authors: 12, searches: 1, complete: true });
  });

  test("one account posting a thousand times counts once and hides nobody", async () => {
    const people = spread(40, (i) => `did:plc:p${i}`);
    // 1,000 posts in the last four hours from one account, a little over four a minute.
    const spam = spread(1_000, () => "did:plc:spammer", TO - 4 * 3_600, TO);
    const b = fakeBluesky([...people, ...spam]);
    const r = await countBlueskyAuthors("q", FROM, TO, b.get);
    expect(r.authors).toBe(41);
    expect(r.complete).toBe(true);
    expect(r.searches).toBeLessThan(80);
  });

  test("a busy window is split until every slice fits a page; the newest half is searched first", async () => {
    const b = fakeBluesky(spread(700, (i) => `did:plc:u${i}`));
    const r = await countBlueskyAuthors("q", FROM, TO, b.get);
    expect(r).toMatchObject({ authors: 700, complete: true });
    const second = new URL(b.urls[1]!);
    expect(Date.parse(second.searchParams.get("until")!) / 1000).toBe(TO);
  });

  test("the same answers give the same count", async () => {
    const posts = [...spread(450, (i) => `did:plc:x${i % 300}`), ...spread(200, () => "did:plc:loud", TO - 3_600, TO)];
    const a = await countBlueskyAuthors("q", FROM, TO, fakeBluesky(posts).get);
    const b = await countBlueskyAuthors("q", FROM, TO, fakeBluesky(posts).get);
    expect(a).toEqual(b);
    expect(a.authors).toBe(301);
  });

  test("counting stops at the cap, where the method saturates", async () => {
    const r = await countBlueskyAuthors("q", FROM, TO, fakeBluesky(spread(3_000, (i) => `did:plc:m${i}`)).get);
    expect(r.authors).toBe(BLUESKY_AUTHORS_CAP);
    expect(r.complete).toBe(true);
    expect(r.searches).toBeLessThanOrEqual(BLUESKY_MAX_SEARCHES);
  });

  test("a minute with more than a page of posts is counted as far as its page goes, and said to be incomplete", async () => {
    const burst = Array.from({ length: 150 }, (_, i) => ({ at: TO - 30 + (i % 20), did: i < 120 ? "did:plc:burst" : `did:plc:hidden${i}` }));
    const r = await countBlueskyAuthors("q", FROM, TO, fakeBluesky(burst).get);
    expect(r.complete).toBe(false);
    expect(r.authors).toBeGreaterThanOrEqual(1);
    expect(BLUESKY_MIN_SLICE_SEC).toBe(60);
  });

  test("a page's authors are read from its posts, and a post without one is refused", () => {
    expect(parseBlueskyPage({ posts: [{ author: { did: "did:plc:a" } }], cursor: "c" })).toEqual({ authors: ["did:plc:a"], more: true });
    expect(parseBlueskyPage({})).toEqual({ authors: [], more: false });
    expect(() => parseBlueskyPage({ posts: [{ author: {} }] })).toThrow();
    expect(() => parseBlueskyPage({ posts: "x" })).toThrow();
  });

  test("windows ending from the method's switch count authors, earlier ones posts", () => {
    expect(blueskyCountsAuthors(BLUESKY_AUTHORS_FROM_SEC - 1)).toBe(false);
    expect(blueskyCountsAuthors(BLUESKY_AUTHORS_FROM_SEC)).toBe(true);
  });
});
