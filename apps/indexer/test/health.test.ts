import { describe, expect, test } from "bun:test";
import type { EndpointState } from "../src/chain";
import type { FollowStatus } from "../src/follow";
import { healthApp } from "../src/health";

const NOW = 1_800_000_000_000;

function status(over: Partial<FollowStatus> = {}): FollowStatus {
  return {
    startedAt: new Date(NOW - 60_000),
    beat: NOW - 1_000,
    chainSlot: 1_000,
    syncedSlot: 990,
    syncedAt: new Date(NOW - 5_000),
    cursors: { tredio: { slot: 900, signature: "abc" } },
    eventsStored: 42,
    unknownEvents: 0,
    truncatedTransactions: 0,
    lastError: null,
    lastErrorAt: null,
    ...over,
  };
}

const endpoints: EndpointState[] = [
  { endpoint: "helius 1", resting: false, restingForSec: 0, calls: 3 },
  { endpoint: "public", resting: false, restingForSec: 0, calls: 0 },
];

function app(s: FollowStatus, o: { running?: boolean; eps?: EndpointState[] } = {}) {
  return healthApp({ cluster: "devnet", status: () => s, running: () => o.running ?? true, endpoints: () => o.eps ?? endpoints, maxLagSec: 60, liveTimeoutSec: 300, now: () => NOW });
}

describe("/health", () => {
  test("caught up", async () => {
    const res = await app(status()).request("/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, alerts: {}, cluster: "devnet", chainSlot: 1000, syncedSlot: 990, lagSlots: 10, lagSec: 5, eventsStored: 42, lastError: null, rpc: endpoints });
  });

  test("behind, never synced, stopped", async () => {
    let res = await app(status({ syncedAt: new Date(NOW - 120_000) })).request("/health");
    expect(res.status).toBe(503);
    expect((await res.json()).alerts).toEqual({ lag: "120 s behind the chain" });
    res = await app(status({ syncedAt: null, syncedSlot: null })).request("/health");
    expect(await res.json()).toMatchObject({ ok: false, lagSec: null, lagSlots: null, alerts: { lag: "not caught up with the chain yet" } });
    res = await app(status(), { running: false }).request("/health");
    expect((await res.json()).alerts).toEqual({ stopped: "not following the chain" });
  });

  test("the last error, unknown events, truncated logs and resting keys are reported", async () => {
    const at = new Date(NOW - 2_000);
    const res = await app(status({ lastError: "getSlot: timeout", lastErrorAt: at, unknownEvents: 2, truncatedTransactions: 1 }), {
      eps: [{ ...endpoints[0]!, resting: true, restingForSec: 20 }, endpoints[1]!],
    }).request("/health");
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.lastError).toEqual({ message: "getSlot: timeout", at: at.toISOString() });
    expect(Object.keys(body.alerts).sort()).toEqual(["decoder", "logs", "rpc"]);
  });
});

describe("/live", () => {
  test("alive while the loop beats", async () => {
    expect((await app(status()).request("/live")).status).toBe(200);
    expect((await app(status({ beat: NOW - 301_000 })).request("/live")).status).toBe(503);
    expect((await app(status(), { running: false }).request("/live")).status).toBe(503);
  });
});
