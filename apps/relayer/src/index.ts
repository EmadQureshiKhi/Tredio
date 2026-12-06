// The sponsor service: `GET /v1/sponsor` names the fee payer and the limits; `POST /v1/sponsor`
// with `{ transaction }` (base64 wire transaction, fee payer the sponsor, every other signer
// signed) checks, simulates, co-signs and sends it, answering `{ signature }`.
import { ALLOWANCE, createRpc, loadKeypair } from "@tredio/sdk";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { ApiAllowances } from "./allowance";
import { loadConfig } from "./config";
import { policyFor, TREDIO_SPONSORED } from "./policy";
import { chainAccounts } from "./accounts";
import { perAddress } from "./limits";
import { GROUP_SHARES, parseSignerLimits, redact, Sponsor, SponsorError } from "./sponsor";
import { ApiTokenAccounts } from "./token-accounts";
import { SOLANA_DEVNET, SOLANA_MAINNET, x402Routes } from "./x402";

const STARTED_AT = Math.floor(Date.now() / 1000);
const cfg = loadConfig(process.env);
const log = (fields: Record<string, unknown>, msg: string) => console.log(JSON.stringify({ service: "sponsor", msg, ...fields }));
const rpc = createRpc({ cluster: cfg.SOLANA_CLUSTER, heliusKeys: cfg.heliusKeys, extraUrls: cfg.rpcUrls, log: (m, f) => log(f, m) });
const key = await loadKeypair(cfg.SPONSOR_KEYPAIR);
const policy = policyFor({ tredio: cfg.programs.tredio, faucet: cfg.programs.faucet || undefined, lookupTables: cfg.lookupTables, usdcMint: cfg.usdcMint });
const signerLimits = parseSignerLimits(cfg.SIGNER_LIMITS);
const limits = {
  perSignerPerHour: cfg.PER_SIGNER_PER_HOUR,
  perSignerPerDay: cfg.PER_SIGNER_PER_DAY,
  lamportsPerSignerPerDay: Math.round(cfg.SOL_PER_SIGNER_PER_DAY * 1e9),
  lamportsPerHour: Math.round(cfg.SOL_PER_HOUR * 1e9),
  lamportsPerDay: Math.round(cfg.SOL_PER_DAY * 1e9),
  maxMicroLamportsPerCu: cfg.MAX_MICRO_LAMPORTS_PER_CU,
};
// Each account's allowance grows with its real use (allowance.ts); without the API, every key gets the flat per-signer terms.
const allowances = cfg.API_URL ? new ApiAllowances(cfg.API_URL.replace(/\/$/, ""), fetch, Date.now, log) : undefined;
// Who may act for each Tredio account, read on chain: a transaction counts against the account it acts for (sponsor.ts `actingFor`).
const accounts = chainAccounts(rpc, cfg.programs.tredio);
// A withdrawal's destination token account is opened on the sponsor's rent once for each account, claimed in the API's database (token-accounts.ts);
// without the API the sponsor opens none, and the app's wallet pays for that opening.
const tokenAccounts = cfg.API_URL ? new ApiTokenAccounts(cfg.API_URL.replace(/\/$/, ""), cfg.SOLANA_CLUSTER, key) : undefined;
if (!tokenAccounts) log({}, "API_URL is not set: the sponsor opens no withdrawal token accounts (the app's wallet pays for them)");
const sponsor = new Sponsor({ rpc, sponsor: key, policy, limits, signerLimits, allowances, accounts, tokenAccounts, log });

const x402RpcUrl = cfg.heliusKeys[0] ? `https://${cfg.SOLANA_CLUSTER}.helius-rpc.com/?api-key=${cfg.heliusKeys[0]}` : cfg.SOLANA_CLUSTER === "devnet" ? "https://api.devnet.solana.com" : "https://api.mainnet-beta.solana.com";
const x402 = x402Routes(
  x402RpcUrl,
  key,
  sponsor,
  { network: cfg.SOLANA_CLUSTER === "devnet" ? SOLANA_DEVNET : SOLANA_MAINNET, payTo: cfg.treasury, asset: cfg.usdcMint, perMinute: cfg.X402_SETTLES_PER_MINUTE, maxMicroLamportsPerCu: cfg.MAX_MICRO_LAMPORTS_PER_CU, minAmount: cfg.X402_MIN_AMOUNT },
  log,
);
const app = new Hono();
// One address may hold only so many of the sponsor's in-flight places a minute (limits.ts).
app.use("/x402/verify", perAddress(cfg.X402_PER_ADDRESS_PER_MINUTE, cfg.TRUSTED_PROXY_HOPS, "x402"));
app.use("/x402/settle", perAddress(cfg.X402_PER_ADDRESS_PER_MINUTE, cfg.TRUSTED_PROXY_HOPS, "x402"));
app.route("/x402", x402.app);
// The app calls the sponsor, its liveness and its health from the browser.
const browser = cors({ origin: cfg.origins, allowMethods: ["GET", "POST"], maxAge: 600 });
app.use("/v1/*", browser);
app.use("/live", browser);
app.use("/health", browser);
// After CORS, so the app can read a 429 and its Retry-After.
app.post("/v1/sponsor", perAddress(cfg.SPONSOR_PER_ADDRESS_PER_MINUTE, cfg.TRUSTED_PROXY_HOPS, "sponsor"));
app.get("/live", (c) => c.json({ live: true }));
app.get("/v1/sponsor", (c) =>
  c.json({
    feePayer: key.address,
    programs: [...policy.programs],
    instructions: { tredio: Object.keys(TREDIO_SPONSORED), faucet: ["drip"] },
    needs: Object.fromEntries(policy.needs),
    // The only slots the sponsor's own address may fill: an IDL account by these names, or a token account's funding account.
    rentPayers: [...policy.rentPayers],
    tokenAccountMint: policy.usdcMint ?? null,
    lookupTables: [...policy.lookupTables],
    limits: { ...limits, maxMicroLamportsPerCu: limits.maxMicroLamportsPerCu.toString() },
    // With the API, each account's per-signer limits are its allowance: these terms, grown by its use.
    allowance: allowances ? ALLOWANCE : null,
  }),
);
/** One signer's sponsored use today, for the admin console and for services that watch their budget (400 unless the signer is a Solana address). */
app.get("/v1/sponsor/usage/:signer", async (c) => {
  try {
    return c.json(await sponsor.usage(c.req.param("signer")));
  } catch (e) {
    if (e instanceof SponsorError) return c.json({ error: e.message }, e.status);
    throw e;
  }
});
app.post("/v1/sponsor", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { transaction?: unknown } | null;
  if (!body || typeof body.transaction !== "string" || body.transaction.length > 4_000) return c.json({ error: "send { transaction: <base64 wire transaction> }" }, 400);
  try {
    return c.json(await sponsor.sponsor(body.transaction));
  } catch (e) {
    const err = e instanceof SponsorError ? e : new SponsorError("could not sponsor", 503);
    if (!(e instanceof SponsorError)) log({ status: 503, error: redact(String((e as Error)?.message ?? e)).slice(0, 500) }, "could not sponsor");
    return c.json({ error: err.message, logs: err.logs }, err.status);
  }
});
app.get("/health", async (c) => {
  const sol = await rpc
    .getBalance(key.address)
    .send()
    .then((r) => Number(r.value) / 1e9)
    .catch((e: unknown) => {
      log({ error: redact(String((e as Error)?.message ?? e)).slice(0, 300) }, "health: balance read failed");
      return null;
    });
  const funded = sol !== null && sol >= cfg.MIN_BALANCE_SOL;
  const b = sponsor.budgets();
  const alerts: Record<string, string> = {};
  if (sol === null) alerts.rpc = "could not read the sponsor's balance";
  else if (!funded) alerts.balance = `sponsor below ${cfg.MIN_BALANCE_SOL} SOL`;
  if (b.spentLastDay >= limits.lamportsPerDay) alerts.budget = "daily budget spent";
  if (!funded) log({ status: 503, alerts }, "health: not ready");
  const solText = (lamports: number) => `${Number((lamports / 1e9).toFixed(4))} SOL`;
  // Facts for the admin console's fleet view: what the sponsor spent against its budgets.
  const facts = [
    { label: "Spent today", value: `${solText(b.spentLastDay)} of ${solText(limits.lamportsPerDay)}`, tone: b.spentLastDay >= limits.lamportsPerDay ? "bad" : b.spentLastDay >= 0.8 * limits.lamportsPerDay ? "warn" : "ok" },
    { label: "Spent this hour", value: `${solText(b.spentLastHour)} of ${solText(limits.lamportsPerHour)}`, tone: b.spentLastHour >= limits.lamportsPerHour ? "bad" : "ok" },
    allowances
      ? { label: "Per account", value: `${ALLOWANCE.start.perDay} to ${ALLOWANCE.max.perDay.toLocaleString("en-US")} transactions a day and ${ALLOWANCE.start.solPerDay} to ${ALLOWANCE.max.solPerDay} SOL, growing with days traded and volume` }
      : { label: "Per signer", value: `${limits.perSignerPerHour.toLocaleString("en-US")} transactions an hour, ${limits.perSignerPerDay.toLocaleString("en-US")} a day, ${solText(limits.lamportsPerSignerPerDay)} a day` },
    ...(["self-opened", "x402"] as const).map((g) => ({ label: g === "x402" ? "x402 settlements today" : "Self-opened accounts today", value: `${solText(sponsor.groupSpend()[g].lastDay)} of ${solText(limits.lamportsPerDay * GROUP_SHARES[g])} (their share)` })),
    { label: "Sponsored", value: `${sponsor.sponsored} (${sponsor.refused} refused) since start` },
    { label: "Booked after landing", value: `${solText(sponsor.reconciled)} more than simulations showed, since start` },
    ...(signerLimits.size ? [{ label: "Own limits", value: `${signerLimits.size} ${signerLimits.size === 1 ? "key" : "keys"}` }] : []),
  ];
  return c.json({ ok: funded, service: "sponsor", startedAt: STARTED_AT, sponsor: { address: key.address, sol, min: cfg.MIN_BALANCE_SOL }, facts, sponsored: sponsor.sponsored, refused: sponsor.refused, x402: x402.stats, spentSol: { lastHour: b.spentLastHour / 1e9, lastDay: b.spentLastDay / 1e9 }, budgetSol: { perHour: limits.lamportsPerHour / 1e9, perDay: limits.lamportsPerDay / 1e9 }, alerts, lastWorkAt: Math.floor(Date.now() / 1000) }, funded ? 200 : 503);
});
const server = Bun.serve({ port: cfg.PORT, fetch: app.fetch });
log({ port: server.port, cluster: cfg.SOLANA_CLUSTER, sponsor: key.address, lookupTables: cfg.lookupTables, signerLimits: [...signerLimits.keys()] }, "sponsor listening");
