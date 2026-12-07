import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signerOrder } from "../src/oracle";
import { MAX_RUN_ID_LEAD, runIdClock } from "../src/proposal";
import { hashOf, readJson, SignedRuns, SignedWindows, windowEnd, writeAtomic } from "../src/signer-state";

const dir = mkdtempSync(join(tmpdir(), "signer-state-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const A = hashOf(new Uint8Array([1, 2, 3]));
const B = hashOf(new Uint8Array([1, 2, 4]));

describe("a signer's record of the run ids it signed", () => {
  test("the same bytes again are fine (the coordinator retries); other bytes under a signed run id are refused; lower ids are not", () => {
    const runs = new SignedRuns(MAX_RUN_ID_LEAD);
    expect(runs.claim(100n, A, 1)).toBeNull();
    expect(runs.claim(100n, A, 2)).toBeNull();
    expect(runs.claim(100n, B, 3)).toBe("run id 100 was already signed for other bytes");
    expect(runs.problem(100n, B)).toContain("already signed");
    expect(runs.claim(99n, B, 4)).toBeNull();
    expect(runs.claim(101n, B, 5)).toBeNull();
    // Ids the chain has passed are dropped: the registry refuses them anyway.
    runs.prune(100n);
    expect(runs.size).toBe(1);
  });

  test("written to disk before the signature leaves, read back after a restart; a record it cannot write is not signed", () => {
    const file = join(dir, "signed-runs.json");
    const runs = new SignedRuns(MAX_RUN_ID_LEAD, (json) => writeAtomic(file, json));
    expect(runs.claim(200n, A, 1)).toBeNull();
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const after = new SignedRuns(MAX_RUN_ID_LEAD);
    expect(after.restore(JSON.parse(readFileSync(file, "utf8")))).toBe(true);
    expect(after.claim(200n, B, 2)).toBe("run id 200 was already signed for other bytes");
    expect(after.claim(200n, A, 2)).toBeNull();
    const failing = new SignedRuns(MAX_RUN_ID_LEAD, () => {
      throw new Error("disk full");
    });
    expect(failing.claim(300n, A, 1)).toContain("could not record the run id: disk full");
    expect(failing.size).toBe(0);
  });

  test("a host that lost its record signs again once the clock passes its floor, even when the chain's run ids are ahead of the clock in seconds", () => {
    // Devnet on 2026-12-04: the registry's last run id was millisecond-scale, far above the clock in seconds. With
    // ids and the lead in seconds the floor (chain + lead) equalled the ceiling (chain + lead), so no id was left to sign.
    const chainLast = 1_796_258_541_500n;
    const lostAtSec = 1_796_409_000;
    const runs = new SignedRuns(MAX_RUN_ID_LEAD);
    runs.lost(lostAtSec);
    runs.prune(chainLast);
    const nowSec = lostAtSec + 121;
    const clock = runIdClock(nowSec);
    const ceiling = (chainLast > clock ? chainLast : clock) + MAX_RUN_ID_LEAD;
    // The coordinator's next id (the clock in milliseconds) is above the floor and within the ceiling.
    expect(clock > runs.floor!).toBe(true);
    expect(clock <= ceiling).toBe(true);
    expect(runs.claim(clock, A, nowSec)).toBeNull();
  });

  test("a lost record refuses every run id the key may have signed before, until the chain passes them", () => {
    const runs = new SignedRuns(MAX_RUN_ID_LEAD);
    expect(runs.restore({ v: 1, runs: [["12", "zz", 1]] })).toBe(false);
    expect(runs.restore("garbage")).toBe(false);
    runs.lost(1_000);
    expect(runs.problem(2_000_000n, A)).toContain("not ready");
    // The chain's last run id is below the time of loss (run ids are milliseconds): the floor is that time plus the lead.
    runs.prune(990_000n);
    expect(runs.floor).toBe(1_000_000n + MAX_RUN_ID_LEAD);
    expect(runs.claim(1_000_000n + MAX_RUN_ID_LEAD, A, 1)).toContain("lost its record");
    expect(runs.claim(1_000_001n + MAX_RUN_ID_LEAD, A, 1)).toBeNull();
    // A chain ahead of the clock sets the floor from its own last id.
    const ahead = new SignedRuns(MAX_RUN_ID_LEAD);
    ahead.lost(1_000);
    ahead.prune(5_000_000n);
    expect(ahead.floor).toBe(5_000_000n + MAX_RUN_ID_LEAD);
    // Once the chain is past the floor it no longer matters.
    ahead.prune(5_000_000n + MAX_RUN_ID_LEAD);
    expect(ahead.floor).toBeNull();
  });

  test("files are replaced whole; one that is not JSON is reported, never thrown", () => {
    const file = join(dir, "counts.json");
    writeAtomic(file, JSON.stringify({ v: 1 }));
    writeAtomic(file, JSON.stringify({ v: 1, counts: [] }));
    expect(readJson(file)).toEqual({ value: { v: 1, counts: [] }, problem: null });
    writeFileSync(file, '{"v":1,"cou');
    expect(readJson(file).problem).toContain("unreadable");
    expect(readJson(join(dir, "none.json")).problem).toBe("missing");
  });
});

describe("a signer never signs a reading window older than one it signed for that trend and source", () => {
  const DAY = 86_400;
  const T = 1_797_000_000;
  const lc = (to: number) => ({ value: 1_000, windowSec: DAY, observedAt: to, ref: { topic: "gta", from: to - DAY, to } });
  const wiki = (dayEnd: number) => ({ value: 30_000, windowSec: DAY, observedAt: dayEnd, ref: { article: "GTA", project: "en.wikipedia", from: dayEnd - DAY, to: dayEnd } });

  test("refuses an older window, signs the same one again and newer ones", () => {
    const w = new SignedWindows();
    expect(w.problem(7, { lunarcrush: lc(T), wikipedia: wiki(T - 3_600) })).toBeNull();
    w.record(7, { lunarcrush: lc(T), wikipedia: wiki(T - 3_600) });
    // The same windows again (a LunarCrush window read once more, the same Wikipedia day): signed.
    expect(w.problem(7, { lunarcrush: lc(T), wikipedia: wiki(T - 3_600) })).toBeNull();
    // A week-old window the coordinator could still carry under held readings: refused.
    expect(w.problem(7, { lunarcrush: lc(T - 7 * DAY) })).toContain("lunarcrush");
    expect(w.problem(7, { wikipedia: wiki(T - 3_600 - DAY) })).toContain("wikipedia");
    // Other trends and sources have their own record; an absent reading is no problem.
    expect(w.problem(8, { lunarcrush: lc(T - 7 * DAY) })).toBeNull();
    expect(w.problem(7, { bluesky: lc(T - DAY), lunarcrush: null })).toBeNull();
    w.record(7, { lunarcrush: lc(T + 6 * 3_600) });
    expect(w.problem(7, { lunarcrush: lc(T) })).not.toBeNull();
    // Recording an older window never lowers the record.
    w.record(7, { lunarcrush: lc(T - DAY) });
    expect(w.problem(7, { lunarcrush: lc(T) })).not.toBeNull();
  });

  test("while the coordinator's window of hosts turns, a host that has not signed for a while signs the current window, and no four signers step back once a newer window landed", () => {
    // Six signers under a threshold of four: the enclave always, three hosts from the turning window
    // (signerOrder), the first standby in place of a host that is down. Each report carries the newest
    // LunarCrush window of its time; host 5 is down for turns 3 to 9.
    const names = ["h1", "h2", "h3", "h4", "h5", "e"];
    const records = new Map(names.map((n) => [n, new SignedWindows()]));
    const down = (n: string, turn: number) => n === "h5" && turn >= 3 && turn <= 9;
    let landed: string[] = [];
    for (let turn = 0; turn < 13; turn++) {
      const window = { lunarcrush: lc(T + turn * 6 * 3_600) };
      const { primary, standby } = signerOrder(names, { enclave: ["e"], addressOf: (u) => u, signers: names, threshold: 4, turn });
      const signing = [...primary.filter((n) => !down(n, turn)), ...standby.filter((n) => !down(n, turn))].slice(0, 4);
      for (const n of signing) {
        // Liveness: a lagging record only makes a host more permissive, so it never refuses the newest window
        // (host 5 signs again at turn 12 with a record from turn 2).
        expect(records.get(n)!.problem(7, window)).toBeNull();
        records.get(n)!.record(7, window);
      }
      landed = signing;
    }
    expect(landed).toContain("h5");
    // Safety: the four that signed the newest window refuse any older one, so every set of four signers
    // holds at least two that refuse, and an older window can gather at most two signatures.
    const older = { lunarcrush: lc(T + 11 * 6 * 3_600) };
    const refusing = names.filter((n) => records.get(n)!.problem(7, older) !== null);
    expect(refusing.sort()).toEqual([...landed].sort());
    const willing = names.filter((n) => !refusing.includes(n));
    expect(willing.length).toBeLessThan(4);
  });

  test("the window's end is its ref's, a Wikipedia day's end, else the reading's time", () => {
    expect(windowEnd(wiki(T))).toBe(T);
    expect(windowEnd({ observedAt: T })).toBe(T);
    expect(windowEnd({ observedAt: T, ref: { to: T - 60 } })).toBe(T - 60);
  });

  test("a host keeps the record across restarts", () => {
    const dir = mkdtempSync(join(tmpdir(), "windows-"));
    try {
      const file = join(dir, "signed-windows.json");
      const w = new SignedWindows((json) => writeAtomic(file, json));
      w.record(7, { lunarcrush: lc(T) });
      const again = new SignedWindows();
      const saved = readJson(file);
      expect(saved.problem).toBeNull();
      expect(again.restore(saved.value)).toBe(true);
      expect(again.problem(7, { lunarcrush: lc(T - 3_600) })).not.toBeNull();
      expect(new SignedWindows().restore({ v: 1, ends: [["7:lunarcrush", "x"]] })).toBe(false);
      expect(new SignedWindows().restore({ v: 2, ends: [] })).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
