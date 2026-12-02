import { afterEach, describe, expect, test } from "bun:test";
import { activation, ApiError } from "../src/lib/api";

const realFetch = globalThis.fetch;
const wallet = "FLmgpNmij9jAGNDzSGZnK7nCTqBwdZqNtBJkBMwiufu5";
const passkey = `02${"ab".repeat(32)}`;
const ticket = { account: "9A689tQnGpDbEYxunvBokJuKoe1VN5zQULkGkhNYwgLY", ownerSeed: "00".repeat(32), expiresAt: 1_800_000_600, signature: "c2ln", signer: "5SoKEUZBNTdg9eBC7WeokysGj3WTHyV7KZG6iLCdv5CM" };
const answer = (status: number, body: unknown) => {
  const seen: { url: string; body: unknown }[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    seen.push({ url, body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return seen;
};

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("activation tickets during sign-up", () => {
  test("asks the API for the ticket of a wallet or a passkey owner", async () => {
    let seen = answer(200, ticket);
    expect(await activation.ticket({ wallet })).toEqual(ticket);
    expect(seen[0]!.url).toEndWith("/v1/activation-ticket");
    expect(seen[0]!.body).toEqual({ wallet });
    seen = answer(200, ticket);
    await activation.ticket({ passkey });
    expect(seen[0]!.body).toEqual({ passkey });
  });

  test("goes on without one when the API has no ticket key, so the owner pays the rent", async () => {
    answer(503, { error: "activation tickets are not configured" });
    expect(await activation.ticket({ wallet })).toBeNull();
    answer(404, { error: "not found" });
    expect(await activation.ticket({ wallet })).toBeNull();
  });

  test("stops on the API's refusals, with its message", async () => {
    answer(429, { error: "Too many new accounts from this network for now. Try again later, or sign in with a passkey you already have." });
    const refused = await activation.ticket({ wallet }).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(ApiError);
    expect((refused as ApiError).message).toStartWith("Too many new accounts");
    answer(409, { error: "This account already exists. Sign in instead." });
    await expect(activation.ticket({ wallet })).rejects.toThrow("already exists");
  });
});
