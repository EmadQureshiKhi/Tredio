import { describe, expect, test } from "bun:test";
import { BLUESKY_AUTHORS_FROM_SEC, HELD_READINGS_FROM_SEC } from "@tredio/sdk/browser";
import { atCap, blueskyUnit, heldReading, INDEX_CAP, inMethod, SOURCE_MAX_AGE_SEC, staleReading } from "../src/lib/trends";

describe("the index cap", () => {
  test("a trend reads the cap at 100 points and not below", () => {
    expect(INDEX_CAP).toBe(100);
    expect(atCap(100)).toBe(true);
    expect(atCap(100.0)).toBe(true);
    expect(atCap(99.99)).toBe(false);
    expect(atCap(0)).toBe(false);
  });
});

describe("stale readings", () => {
  const now = 1_800_000_000;

  test("a reading past its source's window is held, not stale: it counts until its source sends a newer one", () => {
    const past = { observedAt: now - SOURCE_MAX_AGE_SEC.lunarcrush - 1 };
    expect(staleReading("lunarcrush", past, now)).toBe(false);
    expect(heldReading("lunarcrush", past, now)).toBe(true);
    expect(heldReading("lunarcrush", { observedAt: now - 60 }, now)).toBe(false);
    expect(staleReading("wikipedia", { observedAt: now - 86_400 }, now)).toBe(false);
  });

  test("out of the blend: a reading that had left its window before readings were held, and any GDELT reading", () => {
    expect(staleReading("lunarcrush", { observedAt: HELD_READINGS_FROM_SEC - SOURCE_MAX_AGE_SEC.lunarcrush - 1 }, now)).toBe(true);
    expect(staleReading("gdelt", { observedAt: now - 60 }, now)).toBe(true);
    expect(inMethod("gdelt", now)).toBe(false);
    expect(inMethod("lunarcrush", now)).toBe(true);
  });

  test("before the switch a reading left the blend at the end of its window, and GDELT counted", () => {
    const before = HELD_READINGS_FROM_SEC - 3_600;
    expect(staleReading("lunarcrush", { observedAt: before - SOURCE_MAX_AGE_SEC.lunarcrush - 1 }, before)).toBe(true);
    expect(staleReading("gdelt", { observedAt: before - 600 }, before)).toBe(false);
    expect(inMethod("gdelt", before)).toBe(true);
  });

  test("a source that never answered is not stale, it is unmeasured", () => {
    expect(staleReading("hn", null, now)).toBe(false);
  });

  test("the windows mirror the enclave's maxAgeSec per source", () => {
    expect(SOURCE_MAX_AGE_SEC).toEqual({ lunarcrush: 57_600, bluesky: 7_200, gdelt: 43_200, wikipedia: 172_800, hn: 10_800, nansen: 43_200 });
  });
});

describe("what a Bluesky reading counts", () => {
  test("people posting from the method's switch, posts before it", () => {
    expect(blueskyUnit({ observedAt: BLUESKY_AUTHORS_FROM_SEC }).many).toBe("people");
    expect(blueskyUnit({ observedAt: BLUESKY_AUTHORS_FROM_SEC - 1 }).many).toBe("posts");
    expect(blueskyUnit(null).many).toBe("posts");
  });
});
