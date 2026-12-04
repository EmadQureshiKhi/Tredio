import { describe, expect, test } from "bun:test";
import { address, generateKeyPairSigner, getAddressDecoder } from "@solana/kit";
import { ed25519 } from "@noble/curves/ed25519.js";
import { reportBytes } from "@tredio/sdk";
import { onlyCounting, Oracle, type OracleOptions, signerOrder } from "../src/oracle";
import { parseReport, type Proposal } from "../src/proposal";
import type { Update } from "../src/types";

const REGISTRY = address("DXT2hPqT82wucwxWPEz7gBdZwSKiSuQwp1BDiBnPwgCc");
type Behaviour = "sign" | "refuse" | "hang" | "counting";

/** Six signers behind one fake fetch: five hosts and the enclave, each with its own key and behaviour. */
function fleet(behaviour: Partial<Record<string, Behaviour>> = {}) {
  const urls = ["https://h1", "https://h2", "https://h3", "https://h4", "https://h5", "https://enclave"];
  const keys = new Map(urls.map((u) => [u, ed25519.utils.randomSecretKey()]));
  const addressOf = (u: string) => getAddressDecoder().decode(ed25519.getPublicKey(keys.get(u)!));
  const asked: string[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const base = url.replace(/\/(health|v1\/sign)$/, "");
    if (url.endsWith("/health")) return Response.json({ address: addressOf(base), attestation: base.includes("enclave") ? "confidential-space" : null });
    asked.push(base);
    const b = behaviour[base] ?? "sign";
    if (b === "hang") {
      return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
    }
    if (b === "refuse") return Response.json({ reason: "update 0: index 41 is not within 1 of this signer's 44 from its own counts: bluesky 3 (sent 9000)", counting: [] }, { status: 422 });
    if (b === "counting") return Response.json({ reason: "update 0: sources this signer could not count carry 62% of the index (lunarcrush still counting, gdelt)", counting: [0] }, { status: 422 });
    const proposal = JSON.parse(String(init?.body)) as Proposal;
    const signature = ed25519.sign(Buffer.from(proposal.bytes, "base64"), keys.get(base)!);
    return Response.json({ address: addressOf(base), signature: Buffer.from(signature).toString("base64") });
  }) as typeof fetch;
  return { urls, addressOf, asked, fetchImpl, signers: urls.map(addressOf) };
}

async function oracleFor(f: ReturnType<typeof fleet>, over: Partial<OracleOptions> = {}) {
  const submitter = await generateKeyPairSigner();
  const o: OracleOptions = {
    backendUrl: "http://backend",
    backendToken: "t".repeat(16),
    maxSamplesPerRun: 24,
    maxCandidatesPerRun: 2,
    maxLiveTrends: 24,
    heartbeatSec: 420,
    deviationBps: 100,
    minCreateIndexPoints: 5,
    method: {} as OracleOptions["method"],
    signerUrls: f.urls,
    signerToken: "s".repeat(16),
    enclaveUrls: ["https://enclave"],
    hedgeMs: 5_000,
    ...over,
  };
  return new Oracle({} as never, submitter, REGISTRY, {} as never, o, f.fetchImpl);
}

const bytes = reportBytes(REGISTRY, 11n, 1_796_325_000n, [{ slot: 0, number: 1, index: 50_000_000n }]);
const proposal: Proposal = { kind: "report", bytes: Buffer.from(bytes).toString("base64"), items: [{ slot: 0, number: 1, id: "topic:x", readings: {} }] };

describe("which signers the coordinator asks", () => {
  test("the primary set: the enclave and then the hosts in order, as many as the threshold; a key out of the registry's set goes last", () => {
    const urls = ["h1", "h2", "h3", "h4", "h5", "e"];
    const all = ["A1", "A2", "A3", "A4", "A5", "E"];
    const addr: Record<string, string> = { h1: "A1", h2: "A2", h3: "A3", h4: "A4", h5: "A5", e: "E" };
    expect(signerOrder(urls, { enclave: ["e"], addressOf: (u) => addr[u]!, signers: all, threshold: 4 })).toEqual({ primary: ["e", "h1", "h2", "h3"], standby: ["h4", "h5"] });
    // Stable: unknown keys stay eligible, and the same inputs give the same set.
    expect(signerOrder(urls, { enclave: ["e"], addressOf: () => null, signers: all, threshold: 4 }).primary).toEqual(["e", "h1", "h2", "h3"]);
    // Host 2's key was rotated out of the registry: it is asked last, after every standby.
    expect(signerOrder(urls, { enclave: ["e"], addressOf: (u) => (u === "h2" ? "OLD" : addr[u]!), signers: all, threshold: 4 })).toEqual({ primary: ["e", "h1", "h3", "h4"], standby: ["h5", "h2"] });
    // SIGNER_PRIMARY_URLS sets the order (and may name more than the threshold).
    expect(signerOrder(urls, { configured: ["h5", "h4"], enclave: ["e"], addressOf: (u) => addr[u]!, signers: all, threshold: 4 }).primary).toEqual(["h5", "h4", "h1", "h2"]);
    expect(signerOrder(urls, { configured: ["e", "h1", "h2", "h3", "h4"], addressOf: (u) => addr[u]!, signers: all, threshold: 4 }).primary).toEqual(["e", "h1", "h2", "h3", "h4"]);
  });

  test("while the primaries sign, the standbys are never asked", async () => {
    const f = fleet();
    const oracle = await oracleFor(f);
    await oracle.refreshSigners(true);
    const sigs = await oracle.collect(proposal, bytes, f.signers, 4);
    expect(sigs).toHaveLength(4);
    // Asked at once (each request signed on its own, so they may arrive in any order).
    expect([...f.asked].sort()).toEqual(["https://enclave", "https://h1", "https://h2", "https://h3"]);
    expect(oracle.signerState.get("https://h1")?.role).toBe("primary");
  });

  test("a primary that refuses is stood in for at once by the next standby, and only by one", async () => {
    const f = fleet({ "https://h2": "refuse" });
    const oracle = await oracleFor(f);
    const sigs = await oracle.collect(proposal, bytes, f.signers, 4);
    expect(sigs).toHaveLength(4);
    expect(f.asked.slice(0, 4).sort()).toEqual(["https://enclave", "https://h1", "https://h2", "https://h3"]);
    expect(f.asked.slice(4)).toEqual(["https://h4"]);
    expect(oracle.signerState.get("https://h4")?.role).toBe("standby");
  });

  test("a primary that has not answered in time gets a standby beside it, and the proposal lands without waiting for it", async () => {
    const f = fleet({ "https://h1": "hang" });
    const oracle = await oracleFor(f, { hedgeMs: 50, signerTimeoutMs: 20_000 });
    const started = Date.now();
    const sigs = await oracle.collect(proposal, bytes, f.signers, 4);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(sigs).toHaveLength(4);
    expect(f.asked).toContain("https://h4");
    expect(f.asked).not.toContain("https://h5");
  });

  test("a primary still counting an item is not stood in for: the item waits for the next run", async () => {
    const f = fleet({ "https://h3": "counting" });
    const oracle = await oracleFor(f);
    const sigs = await oracle.collect(proposal, bytes, f.signers, 4);
    expect(sigs).toHaveLength(3);
    expect(f.asked).toHaveLength(4);
    expect(onlyCounting({ url: "x", ok: false, reason: "update 0: sources ... (lunarcrush still counting)", counting: [0] })).toBe(true);
    expect(onlyCounting({ url: "x", ok: false, reason: "update 0: still counting; update 2: index 41 is not within 1", counting: [0] })).toBe(false);
    expect(onlyCounting({ url: "x", ok: false, reason: "sources this signer could not count carry 70% (lunarcrush still counting)", counting: [0] })).toBe(true);
    expect(onlyCounting({ url: "x", ok: false, reason: "HTTP 502" })).toBe(false);
  });

  test("with fewer signers than the threshold willing, every signer is asked and the answer is short", async () => {
    const f = fleet({ "https://h1": "refuse", "https://h2": "refuse", "https://h3": "refuse" });
    const oracle = await oracleFor(f);
    const sigs = await oracle.collect(proposal, bytes, f.signers, 4);
    expect(sigs).toHaveLength(3);
    expect([...f.asked].sort()).toEqual([...f.urls].sort());
  });
});

describe("run ids", () => {
  /** A coordinator whose submissions are scripted: each answer in turn, recording the run id of every set of bytes asked for. */
  class Scripted extends Oracle {
    runIds: bigint[] = [];
    constructor(private readonly answers: Array<{ tx: string | null; refused?: number[] }>) {
      super({} as never, {} as never, REGISTRY, {} as never, {} as OracleOptions);
    }
    protected override async submit(_name: string, p: Proposal): Promise<{ tx: string | null; refusedItems: Set<number> }> {
      this.runIds.push(parseReport(Buffer.from(p.bytes, "base64")).runId);
      const a = this.answers.shift() ?? { tx: "tx" };
      return { tx: a.tx, refusedItems: new Set(a.refused ?? []) };
    }
    report(updates: Update[], first: bigint) {
      return this.reportUpdates(updates, first, 1_796_325_000, { signers: [], threshold: 6 }, () => ({}));
    }
  }
  const updates = (n: number): Update[] => Array.from({ length: n }, (_, i) => ({ slot: i, number: i + 1, id: `topic:t${i}`, index: 50_000_000 }));

  test("every set of bytes asked for takes its own run id: the retry without refused items, and the batch after one that did not land", async () => {
    // Threshold 6: 8 updates a report, so 20 updates are three batches.
    const o = new Scripted([{ tx: null, refused: [0] }, { tx: "a" }, { tx: null }, { tx: "c" }]);
    const r = await o.report(updates(20), 100n);
    expect(o.runIds).toEqual([100n, 101n, 102n, 103n]);
    expect(r).toEqual({ txs: ["a", "c"], updated: 7 + 4, landedRunId: 103n, nextRunId: 104n });
  });
});
