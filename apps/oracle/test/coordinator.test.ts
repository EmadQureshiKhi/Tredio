import { describe, expect, test } from "bun:test";
import { address, generateKeyPairSigner, getAddressDecoder } from "@solana/kit";
import { ed25519 } from "@noble/curves/ed25519.js";
import { listingBytes, reportBytes, type SignerSignature } from "@tredio/sdk";
import { onlyCounting, Oracle, type OracleOptions, rotationTurn, signerOrder } from "../src/oracle";
import { parseReport, type Proposal } from "../src/proposal";
import type { Update } from "../src/types";

const REGISTRY = address("DXT2hPqT82wucwxWPEz7gBdZwSKiSuQwp1BDiBnPwgCc");
type Behaviour = "sign" | "refuse" | "hang" | "counting" | "slow";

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
    if (b === "slow") await new Promise((r) => setTimeout(r, 300));
    const proposal = JSON.parse(String(init?.body)) as Proposal;
    const signature = ed25519.sign(Buffer.from(proposal.bytes, "base64"), keys.get(base)!);
    return Response.json({ address: addressOf(base), signature: Buffer.from(signature).toString("base64") });
  }) as typeof fetch;
  return { urls, addressOf, asked, fetchImpl, signers: urls.map(addressOf) };
}

function optionsFor(f: ReturnType<typeof fleet>, over: Partial<OracleOptions> = {}): OracleOptions {
  return {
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
}

async function oracleFor(f: ReturnType<typeof fleet>, over: Partial<OracleOptions> = {}) {
  return new Oracle({} as never, await generateKeyPairSigner(), REGISTRY, {} as never, optionsFor(f, over), f.fetchImpl);
}

/** A coordinator whose transactions are recorded instead of sent: which signatures each submission would carry. */
class Recording extends Oracle {
  sent: SignerSignature[][] = [];
  protected override async sendSigned(sigs: SignerSignature[]): Promise<string> {
    this.sent.push(sigs);
    return `tx${this.sent.length}`;
  }
  propose(p: Proposal, b: Uint8Array, signers: string[]) {
    return this.submit(p.kind, p, b, signers, 4, async () => ({}) as never, 1_796_325_000);
  }
}
async function recordingFor(f: ReturnType<typeof fleet>, over: Partial<OracleOptions> = {}) {
  return new Recording({} as never, await generateKeyPairSigner(), REGISTRY, {} as never, optionsFor(f, over), f.fetchImpl);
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

  test("with a fixed primary set, a primary still counting an item is not stood in for: the item waits for the next run", async () => {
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

describe("the enclave's signature goes on chain whenever the enclave signs", () => {
  const keyOf = (s: SignerSignature) => getAddressDecoder().decode(s.publicKey);
  const listingB = listingBytes(REGISTRY, { slot: 1, number: 3, observedAt: 1_796_325_000n, index: 50_000_000n, assetClass: 6, smartMoneyConfirmed: false, surfacer: REGISTRY, reviewRequestHash: new Uint8Array(32), reviewResponseHash: new Uint8Array(32), asset: "", identifier: "topic:x" });
  const listing: Proposal = { kind: "listing", bytes: Buffer.from(listingB).toString("base64"), readings: {}, pinned: false };

  test("an enclave slower than the hosts: the report waits for it and carries its signature with three hosts'", async () => {
    const f = fleet({ "https://enclave": "slow" });
    const o = await recordingFor(f, { hedgeMs: 50, signerTimeoutMs: 5_000 });
    const started = Date.now();
    expect((await o.propose(proposal, bytes, f.signers)).tx).toBe("tx1");
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    // Four hosts had signed before it answered (a standby was asked beside the slow enclave); the enclave's goes first.
    expect(f.asked).toContain("https://h4");
    const sigs = o.sent[0]!;
    expect(sigs).toHaveLength(4);
    expect(keyOf(sigs[0]!)).toBe(f.addressOf("https://enclave"));
    expect(new Set(sigs.map(keyOf)).size).toBe(4);
    expect(o.lastProposal?.enclaveSigned).toBe(true);
  });

  test("an enclave down: the report waits for its timeout, then goes out with four hosts' signatures for the program to judge", async () => {
    const f = fleet({ "https://enclave": "hang" });
    const o = await recordingFor(f, { hedgeMs: 50, signerTimeoutMs: 300 });
    const started = Date.now();
    expect((await o.propose(proposal, bytes, f.signers)).tx).toBe("tx1");
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(o.sent[0]).toHaveLength(4);
    expect(o.sent[0]!.map(keyOf)).not.toContain(f.addressOf("https://enclave"));
    expect(o.lastProposal?.enclaveSigned).toBe(false);
  });

  test("with the enclave rule on, items the enclave refuses are dropped instead of going out without it, however long since it last signed", async () => {
    // As in production: the hosts turn, so a standby stands in beside the counting enclave and four hosts sign.
    const f = fleet({ "https://enclave": "counting" });
    const o = await recordingFor(f, { hedgeMs: 50, rotationSec: 300 });
    // The rule holds: the enclave signed 60 s before this proposal's observation time (1_796_325_000).
    o.enclaveRule = { attestedSignedAt: 1_796_325_000 - 60, fallbackAfter: 300 };
    const r = await o.propose(proposal, bytes, f.signers);
    expect(r.tx).toBeNull();
    expect([...r.refusedItems]).toEqual([0]);
    expect(o.lastProposal?.signatures).toBe(4);
    expect(o.sent).toHaveLength(0);
    // A quiet board: nothing signed for longer than the fallback time, yet the enclave answered, so it is up.
    o.enclaveRule = { attestedSignedAt: 1_796_325_000 - 400, fallbackAfter: 300 };
    expect([...(await o.propose(proposal, bytes, f.signers)).refusedItems]).toEqual([0]);
    expect(o.sent).toHaveLength(0);
    // The rule off: as before, the hosts' report goes out.
    o.enclaveRule = null;
    expect((await o.propose(proposal, bytes, f.signers)).tx).toBe("tx1");
    // The enclave down (no answer) with the rule on: the hosts' report goes out for the program to judge.
    const down = fleet({ "https://enclave": "hang" });
    const o2 = await recordingFor(down, { hedgeMs: 50, signerTimeoutMs: 300, rotationSec: 300 });
    o2.enclaveRule = { attestedSignedAt: 1_796_325_000 - 400, fallbackAfter: 300 };
    expect((await o2.propose(proposal, bytes, down.signers)).tx).toBe("tx1");
  });

  test("a listing goes out only with the enclave's signature", async () => {
    const refusing = fleet({ "https://enclave": "refuse" });
    const o = await recordingFor(refusing, { hedgeMs: 50 });
    expect((await o.propose(listing, listingB, refusing.signers)).tx).toBeNull();
    expect(o.sent).toHaveLength(0);
    const down = fleet({ "https://enclave": "hang" });
    const o2 = await recordingFor(down, { hedgeMs: 50, signerTimeoutMs: 300 });
    expect((await o2.propose(listing, listingB, down.signers)).tx).toBeNull();
    expect(o2.sent).toHaveLength(0);
    const up = fleet();
    const o3 = await recordingFor(up);
    expect((await o3.propose(listing, listingB, up.signers)).tx).toBe("tx1");
    expect(keyOf(o3.sent[0]![0]!)).toBe(up.addressOf("https://enclave"));
  });

  test("a local stack with no enclave URL neither waits for one nor needs one", async () => {
    // The sixth signer hangs, but nothing names it the enclave: the first four to sign are enough.
    const f = fleet({ "https://enclave": "hang" });
    const o = await recordingFor(f, { enclaveUrls: [], hedgeMs: 50, signerTimeoutMs: 20_000 });
    const started = Date.now();
    expect((await o.propose(proposal, bytes, f.signers)).tx).toBe("tx1");
    expect((await o.propose(listing, listingB, f.signers)).tx).toBe("tx2");
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(o.lastProposal?.enclaveSigned).toBeNull();
  });
});

describe("every host signs: the enclave always, and a window of hosts that turns", () => {
  const urls = ["h1", "h2", "h3", "h4", "h5", "e"];
  const all = ["A1", "A2", "A3", "A4", "A5", "E"];
  const addr: Record<string, string> = { h1: "A1", h2: "A2", h3: "A3", h4: "A4", h5: "A5", e: "E" };
  const order = (turn: number, over: { addressOf?: (u: string) => string | null; configured?: string[] } = {}) =>
    signerOrder(urls, { enclave: ["e"], addressOf: over.addressOf ?? ((u) => addr[u]!), signers: all, threshold: 4, turn, configured: over.configured });

  test("the enclave and three hosts from a window that slides by one host a turn; the host that left last stands in first", () => {
    expect(order(0)).toEqual({ primary: ["e", "h1", "h2", "h3"], standby: ["h5", "h4"] });
    expect(order(1)).toEqual({ primary: ["e", "h2", "h3", "h4"], standby: ["h1", "h5"] });
    expect(order(2)).toEqual({ primary: ["e", "h3", "h4", "h5"], standby: ["h2", "h1"] });
    expect(order(4)).toEqual({ primary: ["e", "h5", "h1", "h2"], standby: ["h4", "h3"] });
    expect(order(5)).toEqual(order(0));
    // Consecutive turns differ by one host, and over five turns every host is asked first in three.
    for (let t = 0; t < 10; t++) expect(order(t + 1).primary.filter((u) => !order(t).primary.includes(u))).toHaveLength(1);
    const turns = Array.from({ length: 5 }, (_, t) => order(t).primary);
    for (const h of ["h1", "h2", "h3", "h4", "h5"]) expect(turns.filter((p) => p.includes(h))).toHaveLength(3);
    for (const p of turns) expect(p[0]).toBe("e");
  });

  test("a key out of the registry's set leaves the window and goes last; SIGNER_PRIMARY_URLS fixes the set", () => {
    const h2Out = (u: string) => (u === "h2" ? "OLD" : addr[u]!);
    // Four hosts in the set: the window turns over those four.
    expect(order(0, { addressOf: h2Out })).toEqual({ primary: ["e", "h1", "h3", "h4"], standby: ["h5", "h2"] });
    expect(order(1, { addressOf: h2Out })).toEqual({ primary: ["e", "h3", "h4", "h5"], standby: ["h1", "h2"] });
    // The enclave out of the set: four hosts in the window, the enclave last.
    const enclaveOut = (u: string) => (u === "e" ? "OLD" : addr[u]!);
    expect(order(3, { addressOf: enclaveOut })).toEqual({ primary: ["h4", "h5", "h1", "h2"], standby: ["h3", "e"] });
    expect(order(3, { configured: ["h5", "h4"] }).primary).toEqual(["h5", "h4", "h1", "h2"]);
  });

  test("the turn comes from the proposal's observation time, so every batch and retry of a run asks the same set", async () => {
    const f = fleet();
    const oracle = await oracleFor(f, { rotationSec: 300 });
    await oracle.refreshSigners(true);
    expect(rotationTurn(1_796_325_000, 300)).toBe(5_987_750);
    // Turn 5,987,750 is 0 modulo five hosts: hosts 1 to 3; five minutes later 2 to 4.
    await oracle.collect(proposal, bytes, f.signers, 4, 1_796_325_000);
    await oracle.collect(proposal, bytes, f.signers, 4, 1_796_325_299);
    expect([...f.asked].sort()).toEqual(["https://enclave", "https://enclave", "https://h1", "https://h1", "https://h2", "https://h2", "https://h3", "https://h3"]);
    f.asked.length = 0;
    await oracle.collect(proposal, bytes, f.signers, 4, 1_796_325_300);
    expect([...f.asked].sort()).toEqual(["https://enclave", "https://h2", "https://h3", "https://h4"]);
    expect(oracle.order(f.signers, 4, 1_796_325_300).standby).toEqual(["https://h1", "https://h5"]);
  });

  test("while the window turns, a host still counting is stood in for by the host that left the window last", async () => {
    // At this turn hosts 2 to 4 are asked first; host 4 has just come in and is still counting.
    const f = fleet({ "https://h4": "counting" });
    const oracle = await oracleFor(f, { rotationSec: 300 });
    await oracle.refreshSigners(true);
    const sigs = await oracle.collect(proposal, bytes, f.signers, 4, 1_796_325_300);
    expect(sigs).toHaveLength(4);
    expect(f.asked.slice(0, 4).sort()).toEqual(["https://enclave", "https://h2", "https://h3", "https://h4"]);
    expect(f.asked.slice(4)).toEqual(["https://h1"]);
    expect(oracle.rotating).toBe(true);
    // SIGNER_PRIMARY_URLS turns the rotation off.
    expect((await oracleFor(f, { rotationSec: 300, primaryUrls: ["https://enclave", "https://h1"] })).rotating).toBe(false);
    expect((await oracleFor(f, { rotationSec: 0 })).rotating).toBe(false);
  });
});

describe("the candidate queue", () => {
  test("a run that cannot reach the API keeps the trends rotating out out of its sample", async () => {
    let up = true;
    const f = fleet();
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith("/v1/oracle/candidates")) return up ? Response.json({ candidates: [{ identifier: "topic:y" }], rotating: ["topic:x.2"] }) : new Response("", { status: 502 });
      return f.fetchImpl(input, init);
    }) as typeof fetch;
    const o = new Oracle({} as never, await generateKeyPairSigner(), REGISTRY, {} as never, optionsFor(f), fetchImpl);
    expect((await o.candidateQueue()).rotating).toEqual(["topic:x.2"]);
    up = false;
    expect(await o.candidateQueue()).toEqual({ candidates: [], rotating: ["topic:x.2"] });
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
