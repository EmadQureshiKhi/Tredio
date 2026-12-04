import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_RUN_ID_LEAD, runIdClock } from "../src/proposal";
import { hashOf, readJson, SignedRuns, writeAtomic } from "../src/signer-state";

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
