import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { clientIp, perAddress } from "../src/limits";

describe("per-address limits on the sponsor's routes (review of 2026-12-04)", () => {
  test("one address gets so many requests a minute, by the address the trusted proxy saw; others go on, and the window rolls", async () => {
    let t = 1_000_000;
    const app = new Hono();
    app.post("/v1/sponsor", perAddress(3, 1, "sponsor", () => t));
    app.post("/v1/sponsor", (c) => c.json({ ok: true }));
    const post = (xff: string) => app.request("/v1/sponsor", { method: "POST", headers: { "x-forwarded-for": xff } });
    for (let i = 0; i < 3; i++) expect((await post("203.0.113.7")).status).toBe(200);
    const over = await post("203.0.113.7");
    expect(over.status).toBe(429);
    expect(Number(over.headers.get("retry-after"))).toBeGreaterThan(0);
    // A client writing its own entries to the left changes nothing: with one proxy only the last entry counts.
    expect((await post("198.51.100.1, 203.0.113.7")).status).toBe(429);
    expect((await post("203.0.113.8")).status).toBe(200);
    t += 60_000;
    expect((await post("203.0.113.7")).status).toBe(200);
  });

  test("IPv6 counts per /64, and with no trusted proxy the header is ignored", () => {
    const ctx = (xff: string) => ({ req: { header: (n: string) => (n === "x-forwarded-for" ? xff : undefined) } }) as never;
    expect(clientIp(ctx("2001:db8:1:2:3:4:5:6"), 1)).toBe("2001:db8:1:2::/64");
    expect(clientIp(ctx("2001:db8:1:2:ffff::1"), 1)).toBe("2001:db8:1:2::/64");
    expect(clientIp(ctx("203.0.113.7"), 0)).toBe("unknown");
  });
});
