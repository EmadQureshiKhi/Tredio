// Live reads against devnet through the real server over an in-memory MCP transport. Skipped unless
// TREDIO_LIVE=1; needs HELIUS_API_KEYS (or SOLANA_RPC_URLS) for a usable rate.
//   TREDIO_LIVE=1 HELIUS_API_KEYS=... bun test test/live.test.ts
import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { serverFromEnv } from "../src/index";

const LIVE = process.env.TREDIO_LIVE === "1";

async function connect() {
  const server = await serverFromEnv({ ...process.env, TREDIO_ACCOUNT: "", TREDIO_SESSION_KEYPAIR: "", TREDIO_POLICY: "", TREDIO_POLICY_FILE: "", TREDIO_X402_KEYPAIR: "" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "live", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args });
    if (r.isError) throw new Error(`${name}: ${(r.content as Array<{ text: string }>)[0]!.text}`);
    return r.structuredContent as Record<string, any>;
  };
}

describe.skipIf(!LIVE)("devnet reads", () => {
  test(
    "list, trend, market, account and a verified index",
    async () => {
      const call = await connect();
      const status = await call("get_status");
      console.log("status:", JSON.stringify(status.oracle));
      const list = await call("list_trends");
      expect(list.trends.length).toBeGreaterThan(0);
      const fresh = list.trends.filter((t: { fresh: boolean }) => t.fresh);
      console.log(`trends: ${list.trends.length}, fresh: ${fresh.length}`);
      const t = (fresh[0] ?? list.trends[0]).identifier as string;
      const trend = await call("get_trend", { trend: t });
      expect(trend.identifier).toBe(t);
      expect(typeof trend.index).toBe("number");
      console.log(`${t}: index ${trend.index}, ${trend.markets.series.length} series, coin ${trend.markets.coin ? trend.markets.coin.stage : "none"}`);
      const open = trend.markets.series.find((s: { trading: boolean; market: string | null }) => s.trading && s.market) ?? trend.markets.series[0];
      if (open) {
        const m = await call("get_market", { series: open.series });
        expect(m.series).toBe(open.series);
        console.log(`series ${m.series} (${m.window}): up bid ${m.book?.up.bestBid} ask ${m.book?.up.bestAsk}, band ${JSON.stringify(m.sessionBand)}`);
      }
      const perp = await call("get_perp_market", { trend: t });
      expect(perp.trend).toBe(t);
      const history = await call("get_index_history", { trend: t });
      expect(history.onChain.length).toBeGreaterThan(0);
      // An account that trades on devnet: the sponsor-opened house account is labelled; any position owner works.
      const acct = await call("get_account", { address: status.program.sponsor });
      expect(acct.wallet?.address ?? acct.tradingAccount?.address).toBeTruthy();
      const v = await call("verify_index", { trend: t });
      console.log("verify_index:", v.verdict, v.summary ?? v.reason, v.report?.signature);
      expect(v.verdict).toBe("valid");
      expect(v.report.validMemberSigners.length).toBeGreaterThanOrEqual(v.signerSet.threshold);
      const review = await call("check_review", { trend: t });
      expect(review.trend).toBe(t);
    },
    180_000,
  );
});
