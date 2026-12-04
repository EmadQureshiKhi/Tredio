import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { type Address, generateKeyPairSigner, getBase64Decoder, signBytes } from "@solana/kit";
import { ApiTokenAccounts } from "../../apps/relayer/src/token-accounts";
import { SponsoredTokenAccounts, sponsoredTokenAccountRoutes, tokenAccountClaimMessage } from "../src/api/sponsored-token-accounts";
import { UsedSignatures } from "../src/api/used-signatures";
import type { Sql } from "../src/db";
import { testDb } from "./helpers";

/**
 * The sponsor opens a withdrawal's destination token account on its rent at most once, ever: its
 * claims are kept in Postgres, only the deployment's sponsor key may make one, and each signed claim
 * is accepted once. The relayer's own client (apps/relayer/src/token-accounts.ts) talks to the route.
 */

const NOW = 1_794_200_000;
const sponsor = await generateKeyPairSigner();
const stranger = await generateKeyPairSigner();
const [TOKEN, OWNER, ACCOUNT, OTHER] = (await Promise.all([1, 2, 3, 4].map(() => generateKeyPairSigner()))).map((k) => k.address) as [Address, Address, Address, Address];

describe("database-backed", () => {
  let sql: Sql;
  beforeAll(async () => {
    sql = await testDb();
  });
  afterAll(async () => {
    await sql.end();
  });
  beforeEach(async () => {
    await sql`TRUNCATE sponsored_token_accounts, used_signatures`;
  });

  const routes = () => sponsoredTokenAccountRoutes({ ledger: new SponsoredTokenAccounts(sql), sponsor: sponsor.address, cluster: "devnet", used: new UsedSignatures(sql, () => NOW * 1000), now: () => NOW * 1000 });
  /** The relayer's client, sending to the route in this process (a fresh app each time, as after a restart). */
  const client = (signer = sponsor, now = NOW) => new ApiTokenAccounts("http://api.test", "devnet", signer, ((url: string, init?: RequestInit) => routes().request(url, init)) as typeof fetch, () => now * 1000);
  const claim = (tokenAccount: Address = TOKEN) => ({ tokenAccount, owner: OWNER, account: ACCOUNT });

  test("an account claims a token account once, ever, across restarts; another account's claim is its own", async () => {
    expect(await client().claim(claim())).toBe(true);
    expect(await client().claim(claim())).toBe(false);
    // Another account's opening of the same token account is not used up by this one (nor could it use up this one's).
    expect(await client().claim({ ...claim(), account: OTHER })).toBe(true);
    expect(await client().claim({ ...claim(), account: OTHER })).toBe(false);
    expect(await client().claim(claim(OTHER))).toBe(true);
    expect((await sql`SELECT account, token_account FROM sponsored_token_accounts`).map((r) => `${r.account === ACCOUNT ? "A" : "O"}:${r.token_account === TOKEN ? "T" : "O"}`).sort()).toEqual(["A:O", "A:T", "O:T"]);
  });

  test("claims racing for one token account: exactly one is first", async () => {
    const results = await Promise.all(Array.from({ length: 8 }, () => client().claim(claim())));
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  test("only the deployment's sponsor may claim, within a minute, each signature once", async () => {
    await expect(client(stranger).claim(claim())).rejects.toThrow("401: bad signature");
    await expect(client(sponsor, NOW - 61).claim(claim())).rejects.toThrow("401: the claim is outside its time window");
    const at = NOW;
    const nonce = "ab".repeat(16);
    const sign = async (cluster: string) => getBase64Decoder().decode(await signBytes(sponsor.keyPair.privateKey, new TextEncoder().encode(tokenAccountClaimMessage({ ...claim(), cluster, at, nonce }))));
    const signature = await sign("devnet");
    const send = (body: unknown) => routes().request("/v1/sponsor/token-accounts", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    // A claim signed for another cluster, or naming another owner or nonce than was signed, is refused.
    expect((await send({ ...claim(), at, nonce, signature: await sign("mainnet") })).status).toBe(401);
    expect((await send({ ...claim(), owner: OTHER, at, nonce, signature })).status).toBe(401);
    expect((await send({ ...claim(), at, nonce: "cd".repeat(16), signature })).status).toBe(401);
    expect((await send({ ...claim(), at: "soon", nonce, signature })).status).toBe(400);
    const first = await send({ ...claim(), at, nonce, signature });
    expect(await first.json()).toEqual({ first: true });
    // The same signed claim seen in transit and sent again.
    const replay = await send({ ...claim(), at, nonce, signature });
    expect(replay.status).toBe(401);
    expect(await replay.json()).toEqual({ error: "signature already used" });
    // Nothing a refused claim named was recorded.
    expect((await sql`SELECT count(*)::int AS n FROM sponsored_token_accounts`)[0]!.n).toBe(1);
  });
});
