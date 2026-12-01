import { Hono } from "hono";
import type { Deployment } from "../deployment";

/**
 * How USDC reaches a trading account. On devnet the USDC is the faucet program's test token: a
 * wallet draws it from the faucet (up to the daily limit) and deposits it into its account, or a
 * session key holding faucet USDC deposits for a passkey account. On mainnet it is Circle's USDC,
 * deposited from any wallet that holds it.
 */
export function depositRoutes(d: { deployment: Deployment }) {
  const app = new Hono();
  app.get("/deposits/info", (c) => {
    const dep = d.deployment;
    const devnet = dep.cluster === "devnet";
    return c.json({
      cluster: dep.cluster,
      usdcMint: dep.accounts.usdcMint,
      decimals: 6,
      faucet: devnet ? { program: dep.programs.faucet, dailyLimit: String(dep.params.faucetDailyLimit ?? 0) } : null,
      how: devnet
        ? "Devnet USDC is a test token: draw it from the faucet program, then deposit it into your trading account."
        : "Deposit USDC into your trading account from any wallet that holds it.",
    });
  });
  return app;
}
