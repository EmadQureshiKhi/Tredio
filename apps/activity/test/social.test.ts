import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKeyPairSignerFromBytes } from "@solana/kit";
import { ed25519 } from "@noble/curves/ed25519.js";
import { approvalMessage, ownerApprovalDigest, ownerRequests } from "@tredio/sdk";
// The API's own message builders and checks: what a persona signs must be what the API rebuilds.
import { verifyMessageSignature } from "../../../backend/src/api/solana-auth";
import { signInMessage as apiSignIn } from "../../../backend/src/api/user-auth";
import { callMessage as apiCall, linkMessage as apiLink, postMessage as apiPost, profileMessage as apiProfile } from "../../../backend/src/social/routes";
import { ruleSchema } from "../../../backend/src/autopilot/rules";
import { followSettingsSchema } from "@tredio/autopilot";
import { Api, callMessage, linkMessage, PersonaApi, postMessage, profileMessage, signInMessage, signText } from "../src/api";
import { agrees, callDirection, callNote, postBody, replyBody, signalNote, type TrendInfo } from "../src/content";
import { loadPersonas } from "../src/personas";
import { callTrend, copySettings, nextSocialKind, ruleFor, talkable } from "../src/social-plan";
import { STYLES } from "../src/plan";

const seq = (...xs: number[]) => {
  let i = 0;
  return () => xs[i++ % xs.length]!;
};
const seeded = (seed: number) => () => {
  seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
  return seed / 2 ** 31;
};
const signer = (n: number) => {
  const seed = new Uint8Array(32).fill(n);
  return createKeyPairSignerFromBytes(new Uint8Array([...seed, ...ed25519.getPublicKey(seed)]));
};
const info = (o: Partial<TrendInfo> = {}): TrendInfo => ({
  identifier: "topic:openai.2",
  number: 39,
  displayName: "OpenAI",
  status: "active",
  index: 86.9,
  change24h: 2.4,
  readings: { wikipedia: { value: 61_570, windowSec: 86_400 }, bluesky: { value: 227, windowSec: 86_400 } },
  ...o,
});

describe("signed messages", () => {
  test("every message a persona signs is the one the API rebuilds, and verifies", async () => {
    const identity = await signer(3);
    const c = { identifier: "topic:openai.2", direction: "up", horizonSec: 86_400, note: "Up by tomorrow.", issuedAt: 1_796_700_000 };
    expect(callMessage(c)).toBe(apiCall(c));
    const p = { identifier: "topic:openai.2", body: "Index check.", replyTo: null, callId: 12, issuedAt: 1_796_700_000 };
    expect(postMessage(p)).toBe(apiPost(p));
    const pr = { handle: "leo_perps", bio: "Demo trader run by the Tredio team.", issuedAt: 1_796_700_000 };
    expect(profileMessage(pr)).toBe(apiProfile(pr));
    expect(linkMessage(identity.address, "AAgf96CkNuXvNsRtJ4CNeKSAzZBxLuukLqwCJH6CdjgV", 5)).toBe(apiLink(identity.address, "AAgf96CkNuXvNsRtJ4CNeKSAzZBxLuukLqwCJH6CdjgV", 5));
    expect(signInMessage("acct", identity.address, 9)).toBe(apiSignIn("acct", identity.address, 9));
    expect(verifyMessageSignature(identity.address, callMessage(c), await signText(identity, callMessage(c)))).toBe(true);
  });

  test("a persona signs in with its wallet and approves with it: the API's digest, the wallet's signature", async () => {
    const wallet = await signer(4);
    const identity = await signer(5);
    const sent: Array<{ path: string; body: unknown; auth: string | null }> = [];
    const fetchImpl = async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      sent.push({ path, body: init?.body ? JSON.parse(String(init.body)) : null, auth: new Headers(init?.headers).get("authorization") });
      if (path === "/v1/auth/session") return Response.json({ token: "tok", expiresAt: 2_000_000_000 });
      return Response.json({ nonce: "ab".repeat(32), expiresAt: 1_796_700_300, cluster: "devnet" });
    };
    const papi = new PersonaApi(new Api("https://api.example", fetchImpl), wallet, "Acct1111111111111111111111111111111111111111" as never, identity, () => 1_796_700_000);
    const approval = await papi.approve("follow", ownerRequests.follow("Lead1111111111111111111111111111111111111111", copySettings(3)));
    const signIn = sent[0]!.body as { account: string; signer: string; issuedAt: number; signature: string };
    expect(signIn.signer).toBe(wallet.address);
    expect(verifyMessageSignature(wallet.address, apiSignIn(signIn.account, signIn.signer, signIn.issuedAt), signIn.signature)).toBe(true);
    expect(sent[1]).toMatchObject({ path: "/v1/owner-approvals", body: { action: "follow" }, auth: "Bearer tok" });
    const digest = ownerApprovalDigest({ cluster: "devnet", account: "Acct1111111111111111111111111111111111111111", request: ownerRequests.follow("Lead1111111111111111111111111111111111111111", copySettings(3)), nonce: "ab".repeat(32), expiresAt: 1_796_700_300 });
    expect(verifyMessageSignature(wallet.address, approvalMessage(digest), approval.signature)).toBe(true);
    // The token is kept: a second request does not sign in again.
    await papi.authed("GET", "/follows");
    expect(sent.filter((s) => s.path === "/v1/auth/session")).toHaveLength(1);
  });
});

describe("what personas write", () => {
  test("notes and posts fit the API's limits, fill every figure, and skip templates whose figure is missing", () => {
    const rng = seeded(7);
    for (let i = 0; i < 300; i++) {
      const t = info({ change24h: i % 3 === 0 ? null : -3 + (i % 7), readings: i % 2 ? {} : info().readings });
      for (const s of [callNote(t, i % 2 ? "up" : "down", i % 5 ? 86_400 : 604_800, rng), signalNote(t, i % 2 ? "open" : "close", "long", rng)]) {
        expect(s.length).toBeLessThanOrEqual(280);
        expect(s).not.toMatch(/[{}]|null|undefined|NaN/);
      }
      for (const s of [postBody(t, rng, i % 4 === 0 ? "short" : undefined), replyBody(t, "leo_perps", i % 2 === 0, rng)]) {
        expect(s.length).toBeLessThanOrEqual(500);
        expect(s).not.toMatch(/[{}]|null|undefined|NaN/);
        expect(s).not.toContain("—");
      }
    }
    expect(replyBody(info(), "leo_perps", true, seq(0))).toContain("@leo_perps");
  });

  test("a post names a position only when the persona holds one", () => {
    const rng = seeded(11);
    for (let i = 0; i < 100; i++) expect(postBody(info(), rng)).not.toMatch(/Holding|Still (long|short)|Kept my/);
    expect(postBody(info(), seq(0.1, 0), "long")).toMatch(/long/);
  });

  test("momentum calls the day's move, contrarian fades it", () => {
    expect(callDirection("momentum", 3, seq(0.1))).toBe("up");
    expect(callDirection("momentum", -3, seq(0.1))).toBe("down");
    expect(callDirection("contrarian", 3, seq(0.5))).toBe("down");
    expect(agrees("momentum", "up", 3, seq(0.1, 0.5))).toBe(true);
    expect(agrees("momentum", "down", 3, seq(0.1, 0.5))).toBe(false);
  });
});

describe("social plan", () => {
  test("calls stop at the day's share, and at one a trend; replies only when there is a call to answer", () => {
    const o = { callsPerDay: 2, postsPerDay: 2, callsToday: 0, canCall: true, canReply: false };
    expect(nextSocialKind(o, seq(0.01))).toBe("call");
    expect(nextSocialKind({ ...o, callsToday: 3 }, seq(0.01))).toBe("post");
    expect(nextSocialKind({ ...o, canCall: false }, seq(0.01))).toBe("post");
    expect(nextSocialKind({ ...o, callsPerDay: 0, canReply: true }, seq(0.01))).toBe("reply");
    const trends = [info(), info({ identifier: "topic:fortnite.2", number: 42 }), info({ identifier: "topic:old", status: "cooling" }), info({ identifier: "topic:going", rotatingOut: true })];
    expect(talkable(trends).map((t) => t.identifier)).toEqual(["topic:openai.2", "topic:fortnite.2"]);
    expect(callTrend(trends, new Set(["topic:openai.2"]), seq(0.5))!.identifier).toBe("topic:fortnite.2");
    expect(callTrend(trends, new Set(["topic:openai.2", "topic:fortnite.2"]), seq(0.5))).toBeNull();
  });

  test("every rule a persona writes passes the API's rule schema, and copy settings its follow schema", () => {
    const rng = seeded(3);
    for (let i = 0; i < 500; i++) {
      const r = ruleFor(info({ displayName: i % 2 ? "A trend with a long display name that goes on and on" : "OpenAI" }), STYLES[i % STYLES.length]!, rng);
      const parsed = ruleSchema.safeParse(r);
      if (!parsed.success) throw new Error(`${JSON.stringify(r)}: ${parsed.error.message}`);
      expect(r.size.marginUsdc * r.size.leverage).toBeLessThanOrEqual(r.limits.maxPositionUsdc);
    }
    for (const m of [1, 2, 3, 8]) expect(followSettingsSchema.safeParse(copySettings(m)).success).toBe(true);
  });
});

describe("personas file", () => {
  test("keypair paths resolve beside the file; every handle a persona buys from or copies is another persona that sells or trades", () => {
    const dir = mkdtempSync(join(tmpdir(), "personas-"));
    const base = { style: "perps", wallet: "w.json", session: "s.json" };
    const file = join(dir, "personas.json");
    writeFileSync(
      file,
      JSON.stringify([
        { ...base, name: "A", handle: "aaa", social: { identity: "a-id.json", bio: "Demo trader run by the Tredio team.", channel: { priceUsdc: 1, periodDays: 7, revealDelaySec: 3600 } } },
        { ...base, name: "B", handle: "bbb", wallet: "/abs/w.json", social: { identity: "b-id.json", bio: "Demo trader run by the Tredio team.", buys: [{ handle: "aaa", copy: true }], copies: [{ handle: "aaa" }] } },
      ]),
    );
    const [a, b] = loadPersonas(file);
    expect(a!.social!.identity).toBe(join(dir, "a-id.json"));
    expect(b!.wallet).toBe("/abs/w.json");
    expect(b!.social!.buys[0]).toEqual({ handle: "aaa", copy: true, marginUsdc: 3 });
    writeFileSync(file, JSON.stringify([{ ...base, name: "B", handle: "bbb", social: { identity: "b.json", bio: "Demo trader run by the Tredio team.", buys: [{ handle: "zzz" }] } }]));
    expect(() => loadPersonas(file)).toThrow(/not another persona/);
    writeFileSync(file, JSON.stringify([{ ...base, name: "A", handle: "aaa" }, { ...base, name: "B", handle: "bbb", social: { identity: "b.json", bio: "Demo trader run by the Tredio team.", buys: [{ handle: "aaa" }] } }]));
    expect(() => loadPersonas(file)).toThrow(/sells none/);
    writeFileSync(file, JSON.stringify([{ ...base, name: "A", handle: "aaa", social: { identity: "a.json", bio: "Just a trader." } }]));
    expect(() => loadPersonas(file)).toThrow(/demo trader/);
  });

  test("the example file loads, and every bio says the persona is a demo trader the team runs", () => {
    const list = loadPersonas(join(import.meta.dir, "..", "personas.example.json"));
    expect(list.length).toBeGreaterThan(1);
    for (const p of list) if (p.social) expect(p.social.bio).toStartWith("Demo trader run by the Tredio team.");
  });
});
