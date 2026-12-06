// What a signer host keeps on disk (STATE_DIR, a Docker volume): its counts, so a restart does not
// count every live reading again (verify.ts snapshot and restore), and the run ids it signed, so it
// never signs two different reports under one run id. Files are written whole to a temporary name
// and renamed into place, so a crash leaves the old file or the new one, never half of either. A file
// that cannot be read or is not what it should be is set aside: the counts start empty, and the run
// record starts with a floor (SignedRuns.lost). The enclave has no disk and keeps both in memory: its
// key is new at every boot, so there is nothing earlier to protect.
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

/** The file's JSON, or null with why when it is missing or not JSON. */
export function readJson(path: string): { value: unknown; problem: null } | { value: null; problem: string } {
  if (!existsSync(path)) return { value: null, problem: "missing" };
  try {
    return { value: JSON.parse(readFileSync(path, "utf8")), problem: null };
  } catch (e) {
    return { value: null, problem: `unreadable: ${(e as Error).message.slice(0, 120)}` };
  }
}

/** Writes `data` to `path` in one step: a temporary file beside it, flushed, then renamed over it (mode 600). */
export function writeAtomic(path: string, data: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  const fd = openSync(tmp, "w", 0o600);
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

export const hashOf = (bytes: Uint8Array) => bytesToHex(sha256(bytes));

/** How many signed run ids a signer remembers at most; ids at or below the chain's last are dropped first. */
export const MAX_SIGNED_RUNS = 10_000;

/**
 * The run ids this signer signed, each with the SHA-256 of the exact bytes. Asking again for the same
 * bytes is fine (the coordinator retries, and Ed25519 gives the same signature); other bytes under a
 * run id already signed are refused. Lower run ids are not refused: the registry takes only increasing
 * ids anyway, and the coordinator gives every set of bytes its own id, so refusing them would only
 * stop this signer after a clock step on the coordinator.
 *
 * When the record was lost (no file, or one that cannot be read, for a key that outlives restarts),
 * every run id it may have signed is at most `max(the chain's last run id, the time of loss) +
 * MAX_RUN_ID_LEAD` (proposal.ts refuses ids further ahead), so ids up to that floor are refused. The
 * signer reads the chain for it at start (signer-server.ts); until then it signs no report.
 */
export class SignedRuns {
  private readonly runs = new Map<string, { hash: string; at: number }>();
  /** When the record was lost, as a run id (unix milliseconds), until the floor is set from the chain. */
  private lostAt: number | null = null;
  /** Run ids at or below this are refused (the record of them was lost). */
  floor: bigint | null = null;

  constructor(
    private readonly lead: bigint,
    private readonly save: ((json: string) => void) | null = null,
  ) {}

  get size(): number {
    return this.runs.size;
  }

  /** The record was lost at `nowSec`: refuse every id this signer may have signed before. */
  lost(nowSec: number): void {
    this.lostAt = nowSec * 1000;
  }

  /** Takes back a saved record; false when it is not one (the caller then calls `lost`). */
  restore(raw: unknown): boolean {
    const r = raw as { v?: unknown; runs?: unknown; floor?: unknown } | null;
    if (!r || typeof r !== "object" || r.v !== 1 || !Array.isArray(r.runs)) return false;
    const runs: Array<[string, string, number]> = [];
    for (const e of r.runs) {
      if (!Array.isArray(e) || typeof e[0] !== "string" || !/^\d{1,20}$/.test(e[0]) || typeof e[1] !== "string" || !/^[0-9a-f]{64}$/.test(e[1]) || typeof e[2] !== "number") return false;
      runs.push(e as [string, string, number]);
    }
    if (r.floor !== undefined && r.floor !== null && (typeof r.floor !== "string" || !/^\d{1,20}$/.test(r.floor))) return false;
    for (const [id, hash, at] of runs.slice(-MAX_SIGNED_RUNS)) this.runs.set(id, { hash, at });
    if (typeof r.floor === "string") this.floor = BigInt(r.floor);
    return true;
  }

  /** Drops ids the chain has passed (it refuses them anyway), and sets the floor once the chain's last id is known. */
  prune(chainLastRunId: bigint): void {
    if (this.lostAt !== null) {
      const base = chainLastRunId > BigInt(this.lostAt) ? chainLastRunId : BigInt(this.lostAt);
      this.floor = base + this.lead;
      this.lostAt = null;
      this.persist();
    }
    for (const id of this.runs.keys()) if (BigInt(id) <= chainLastRunId) this.runs.delete(id);
    if (this.floor !== null && this.floor <= chainLastRunId) {
      this.floor = null;
      this.persist();
    }
  }

  /** Null when this signer may sign `hash` under `runId`, else why not. */
  problem(runId: bigint, hash: string): string | null {
    if (this.lostAt !== null) return "this signer's record of signed run ids is not ready";
    if (this.floor !== null && runId <= this.floor) return `this signer lost its record of signed run ids and signs only run ids above ${this.floor}`;
    const prior = this.runs.get(runId.toString());
    if (prior && prior.hash !== hash) return `run id ${runId} was already signed for other bytes`;
    return null;
  }

  /**
   * Records `hash` under `runId` before the signature leaves this signer (written to disk first on a
   * host). Synchronous, so no other request runs between the check and the record. Null when recorded.
   */
  claim(runId: bigint, hash: string, nowSec: number): string | null {
    const p = this.problem(runId, hash);
    if (p) return p;
    const id = runId.toString();
    if (this.runs.has(id)) return null;
    this.runs.set(id, { hash, at: nowSec });
    while (this.runs.size > MAX_SIGNED_RUNS) this.runs.delete(this.runs.keys().next().value!);
    try {
      this.persist();
    } catch (e) {
      // Not on disk, so not signed: a restart could not know about it.
      this.runs.delete(id);
      return `could not record the run id: ${(e as Error).message.slice(0, 120)}`;
    }
    return null;
  }

  toJSON(): { v: 1; floor: string | null; runs: Array<[string, string, number]> } {
    return { v: 1, floor: this.floor?.toString() ?? null, runs: [...this.runs.entries()].map(([id, r]) => [id, r.hash, r.at]) };
  }

  private persist(): void {
    this.save?.(JSON.stringify(this.toJSON()));
  }
}

/** How many (trend, source) windows a signer remembers at most; the oldest entries go first. */
export const MAX_SIGNED_WINDOWS = 5_000;

/** Where a reading's counted window ends: its ref's `to` (a Wikipedia day's end), else its time. */
export function windowEnd(r: { observedAt: number; ref?: Record<string, unknown> | null }): number {
  const to = r.ref?.to;
  return typeof to === "number" && Number.isFinite(to) ? to : r.observedAt;
}

/**
 * The newest window this signer has signed for each trend's source. A reading counts until its source
 * sends a newer one, so a reading the coordinator carries could be any past window this signer would
 * count the same; refusing a window that ends before one already signed for that trend and source
 * keeps a coordinator from stepping an index back to an older reading, or choosing among them for a
 * settlement (review of 2026-12-06). The same window again is fine: the collector reads a LunarCrush
 * window once more when its count is in doubt, and a Wikipedia day is the same day until the next.
 * A host keeps the record on disk (STATE_DIR); the enclave keeps it in memory since its boot.
 */
export class SignedWindows {
  private readonly ends = new Map<string, number>();

  constructor(private readonly save: ((json: string) => void) | null = null) {}

  get size(): number {
    return this.ends.size;
  }

  private static key(trend: number, source: string): string {
    return `${trend}:${source}`;
  }

  /** Null when every reading's window ends no earlier than the newest this signer signed for that trend and source, else why not. */
  problem(trend: number, readings: Record<string, { observedAt: number; ref?: Record<string, unknown> | null } | null | undefined>): string | null {
    for (const [source, r] of Object.entries(readings)) {
      if (!r) continue;
      const newest = this.ends.get(SignedWindows.key(trend, source));
      const end = windowEnd(r);
      if (newest !== undefined && end < newest)
        return `its ${source} reading's window ends at ${new Date(end * 1000).toISOString()}, before the one this signer already signed for the trend (${new Date(newest * 1000).toISOString()})`;
    }
    return null;
  }

  /** Raises each source's newest signed window for `trend` to these readings'. */
  record(trend: number, readings: Record<string, { observedAt: number; ref?: Record<string, unknown> | null } | null | undefined>): void {
    let changed = false;
    for (const [source, r] of Object.entries(readings)) {
      if (!r) continue;
      const key = SignedWindows.key(trend, source);
      const end = windowEnd(r);
      const newest = this.ends.get(key);
      if (newest !== undefined && end <= newest) continue;
      this.ends.delete(key);
      this.ends.set(key, end);
      changed = true;
    }
    while (this.ends.size > MAX_SIGNED_WINDOWS) this.ends.delete(this.ends.keys().next().value!);
    if (changed) this.save?.(JSON.stringify(this.toJSON()));
  }

  /** Takes back a saved record; false when it is not one (the signer then starts with none). */
  restore(raw: unknown): boolean {
    const r = raw as { v?: unknown; ends?: unknown } | null;
    if (!r || typeof r !== "object" || r.v !== 1 || !Array.isArray(r.ends)) return false;
    for (const e of r.ends) if (!Array.isArray(e) || typeof e[0] !== "string" || !/^\d{1,10}:[a-z]{2,12}$/.test(e[0]) || typeof e[1] !== "number" || !Number.isFinite(e[1])) return false;
    for (const [key, end] of (r.ends as Array<[string, number]>).slice(-MAX_SIGNED_WINDOWS)) this.ends.set(key, end);
    return true;
  }

  toJSON(): { v: 1; ends: Array<[string, number]> } {
    return { v: 1, ends: [...this.ends.entries()] };
  }
}
