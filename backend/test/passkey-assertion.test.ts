import { describe, expect, test } from "bun:test";
import { p256 } from "@noble/curves/nist.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { checkClientData, checkPasskeyAssertion } from "../src/api/passkey-assertion";

/**
 * Owner approvals by passkey are checked off chain by the program's own rules (programs/tredio/src/auth.rs):
 * the vectors here are the program's own unit tests, one for one, plus whole assertions signed by a
 * test passkey that differ from a good one in a single field.
 */

const enc = new TextEncoder();
const rp = () => sha256(enc.encode("tredio.bid"));
const b64url = (b: Uint8Array) => Buffer.from(b).toString("base64url");
const json = (challenge: Uint8Array, origin: string, tail: string) => enc.encode(`{"type":"webauthn.get","challenge":"${b64url(challenge)}","origin":"${origin}"${tail}}`);
const filled = (n: number) => new Uint8Array(32).fill(n);

/** Captured from Chromium's virtual authenticator (user verified) for relying party tredio.bid on a local app origin; the second carries the key Chrome adds at random. */
const CHROME = `{"type":"webauthn.get","challenge":"AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE","origin":"http://app.tredio.bid:52169","crossOrigin":false}`;
const CHROME_EXTRA_KEY = `{"type":"webauthn.get","challenge":"BAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQ","origin":"http://app.tredio.bid:52169","crossOrigin":false,"other_keys_can_be_added_here":"do not compare clientDataJSON against a template. See https://goo.gl/yabPex"}`;

describe("client data, as the program reads it", () => {
  test("real Chromium client data passes, for its own challenge and relying party only", () => {
    expect(checkClientData(enc.encode(CHROME), filled(1), rp())).toBeNull();
    expect(checkClientData(enc.encode(CHROME_EXTRA_KEY), filled(4), rp())).toBeNull();
    expect(checkClientData(enc.encode(CHROME), filled(2), rp())).toBe("challenge");
    expect(checkClientData(enc.encode(CHROME), filled(1), sha256(enc.encode("localhost")))).toBe("origin");
  });

  test("only the relying party and its app host may ask", () => {
    const c = filled(7);
    for (const ok of ["https://app.tredio.bid", "https://tredio.bid", "http://app.tredio.bid:3000"]) {
      expect(checkClientData(json(c, ok, `,"crossOrigin":false`), c, rp())).toBeNull();
      expect(checkClientData(json(c, ok, ""), c, rp())).toBeNull();
    }
    for (const bad of ["https://admin.tredio.bid", "https://signer-1.tredio.bid", "https://evil.example", "https://app.tredio.bid.evil.example", "https://app.tredio.bid:x", "ftp://app.tredio.bid", "https://app.tredio.bid/path", "https://app.tredio.bid\\", "https://app.tredio.bid:123456", "https://app.tredio.bid:"]) {
      expect(checkClientData(json(c, bad, ""), c, rp())).not.toBeNull();
    }
  });

  test("cross-origin frames, other types and partial or moved challenges are refused", () => {
    const c = filled(9);
    expect(checkClientData(json(c, "https://app.tredio.bid", `,"crossOrigin":true`), c, rp())).toBe("origin");
    const text = new TextDecoder().decode(json(c, "https://app.tredio.bid", ""));
    expect(checkClientData(enc.encode(text.replace("webauthn.get", "webauthn.create")), c, rp())).toBe("client-data");
    // The challenge must be the whole value, not a prefix of a longer one.
    expect(checkClientData(enc.encode(text.replace(`","origin"`, `AA","origin"`)), c, rp())).toBe("challenge");
    // A challenge field placed later cannot stand in for the first one (JSON.parse would keep the last).
    const moved = `{"type":"webauthn.get","challenge":"x","origin":"https://app.tredio.bid","challenge":"${b64url(c)}"}`;
    expect(checkClientData(enc.encode(moved), c, rp())).toBe("challenge");
    // Nor can keys in another order, or a type given twice.
    expect(checkClientData(enc.encode(`{"challenge":"${b64url(c)}","type":"webauthn.get","origin":"https://app.tredio.bid"}`), c, rp())).toBe("client-data");
    expect(checkClientData(enc.encode(`{"type":"webauthn.get","challenge":"${b64url(c)}","type":"webauthn.create","origin":"https://app.tredio.bid"}`), c, rp())).toBe("client-data");
  });
});

describe("a whole assertion", () => {
  const sk = p256.utils.randomSecretKey();
  const pk = p256.getPublicKey(sk, true);
  const challenge = filled(5);
  const assertion = (o: { flags?: number; rpId?: string; client?: Uint8Array; key?: Uint8Array } = {}) => {
    const client = o.client ?? json(challenge, "https://app.tredio.bid", `,"crossOrigin":false`);
    const auth = new Uint8Array([...sha256(enc.encode(o.rpId ?? "tredio.bid")), o.flags ?? 0x05, 0, 0, 0, 1]);
    const sig = p256.sign(sha256(new Uint8Array([...auth, ...sha256(client)])), o.key ?? sk, { prehash: false });
    return { authenticator_data: b64url(auth), client_data_json: b64url(client), signature: Buffer.from(sig).toString("hex") };
  };

  test("a user-verified assertion from the app's origin passes", () => {
    expect(checkPasskeyAssertion(pk, assertion(), challenge, "tredio.bid")).toBeNull();
    // Other flags beside UP and UV (backup eligible and backed up, as synced passkeys set) do not matter.
    expect(checkPasskeyAssertion(pk, assertion({ flags: 0x1d }), challenge, "tredio.bid")).toBeNull();
  });

  test("a tap without user verification is refused, as the program refuses it", () => {
    expect(checkPasskeyAssertion(pk, assertion({ flags: 0x01 }), challenge, "tredio.bid")).toBe("user-verification");
    expect(checkPasskeyAssertion(pk, assertion({ flags: 0x04 }), challenge, "tredio.bid")).toBe("user-verification");
  });

  test("another relying party, origin, type, challenge or key is refused", () => {
    expect(checkPasskeyAssertion(pk, assertion({ rpId: "evil.example" }), challenge, "tredio.bid")).toBe("relying-party");
    expect(checkPasskeyAssertion(pk, assertion({ client: json(challenge, "https://evil.example", "") }), challenge, "tredio.bid")).toBe("origin");
    expect(checkPasskeyAssertion(pk, assertion({ client: json(challenge, "https://app.tredio.bid", `,"crossOrigin":true`) }), challenge, "tredio.bid")).toBe("origin");
    expect(checkPasskeyAssertion(pk, assertion(), filled(6), "tredio.bid")).toBe("challenge");
    expect(checkPasskeyAssertion(pk, assertion({ key: p256.utils.randomSecretKey() }), challenge, "tredio.bid")).toBe("signature");
    const short = { ...assertion(), authenticator_data: b64url(new Uint8Array(36)) };
    expect(checkPasskeyAssertion(pk, short, challenge, "tredio.bid")).toBe("authenticator-data");
  });
});
