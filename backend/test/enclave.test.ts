import { describe, expect, test } from "bun:test";
import { loadDeployment } from "../src/deployment";
import { checkEnclave } from "../src/enclave";

const dep = loadDeployment("devnet");

describe("the enclave view", () => {
  test("a deployment without an enclave says so, never verified", async () => {
    const v = await checkEnclave({ ...dep, enclave: undefined }, async () => []);
    expect(v.configured).toBe(false);
    expect(v.verified).toBe(false);
  });
  test("an enclave that cannot be reached is not verified, with the reason", async () => {
    const v = await checkEnclave(dep, async () => dep.oracle.signers, (async () => {
      throw new Error("connection refused");
    }) as never);
    expect(v.verified).toBe(false);
    expect(v.problems[0]).toContain("could not reach the enclave");
  });
  test("an enclave answering with an error is not verified", async () => {
    const v = await checkEnclave(dep, async () => [], (async () => new Response("no", { status: 502 })) as never);
    expect(v.verified).toBe(false);
    expect(v.problems[0]).toContain("502");
  });
});
