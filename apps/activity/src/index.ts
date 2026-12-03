// The demo traders the team runs on devnet: every persona gets a bot-labelled trading account and a
// session key, then at random moments over its waking hours one awake persona takes one action,
// until ACTIVITY_UNTIL. /live answers while the process runs; /health shows each persona and the
// recent actions.
import { createRpc, loadKeypair } from "@tredio/sdk";
import { Hono } from "hono";
import { explain, loadConfig } from "./config";
import { loadPersonas } from "./personas";
import { isAwake, type Kind, nextAction, nextDelaySec } from "./plan";
import { Trader } from "./trader";
import { WorldReader } from "./world";

const STARTED_AT = Math.floor(Date.now() / 1000);
const cfg = loadConfig(process.env);
const log = (fields: Record<string, unknown>, msg: string) => console.log(JSON.stringify({ service: "activity", msg, ...fields }));
const rpc = createRpc({ cluster: cfg.SOLANA_CLUSTER, heliusKeys: cfg.heliusKeys, extraUrls: cfg.rpcUrls, log: (m, f) => log(f, m) });
// The admin key only opens and labels a trader that is not labelled yet; hosted, it stays off the server.
const admin = cfg.ADMIN_KEYPAIR ? await loadKeypair(cfg.ADMIN_KEYPAIR) : null;
const funder = cfg.FUNDER_KEYPAIR ? await loadKeypair(cfg.FUNDER_KEYPAIR) : null;
const personas = loadPersonas(cfg.PERSONAS_FILE);
const world = new WorldReader(rpc, cfg.registry);
const nowSec = () => Math.floor(Date.now() / 1000);
const sizing = { minTradeUsdc: 0, maxTradeUsdc: 0, faucetBelow: cfg.FAUCET_BELOW_USDC };

interface Done {
  at: number;
  persona: string;
  kind: Kind;
  detail: string;
  signature: string;
}
const recent: Done[] = [];
const errors: Array<{ at: number; persona: string; error: string }> = [];
const counts: Partial<Record<Kind, number>> = {};
const ready = new Map<string, Trader>();
const busy = new Set<string>();
let skipped = 0;

const fail = (persona: string, e: unknown) => {
  const error = explain(e);
  errors.unshift({ at: nowSec(), persona, error });
  errors.length = Math.min(errors.length, 20);
  log({ persona, err: error }, "failed");
};

/** Sets up personas not ready yet; with `renew`, re-checks the ready ones too (labels, sessions, SOL). */
async function setupAll(renew: boolean) {
  for (const p of personas) {
    if (ready.has(p.handle) && (!renew || busy.has(p.handle))) continue;
    const t = ready.get(p.handle) ?? new Trader(p, rpc, cfg.registry, cfg.usdcMint, log);
    try {
      await t.setup({ admin, funder, minSol: cfg.PERSONA_MIN_SOL, topUpSol: cfg.PERSONA_TOPUP_SOL, sessionDays: cfg.SESSION_DAYS }, nowSec());
      ready.set(p.handle, t);
      log({ persona: p.handle, wallet: t.wallet.address, account: t.account, session: t.session.address }, "persona ready");
    } catch (e) {
      fail(p.handle, e);
    }
  }
}

async function turn(t: Trader) {
  const p = t.persona;
  busy.add(p.handle);
  try {
    const now = nowSec();
    const w = await world.read(now);
    const state = await t.state(w, now);
    const action = nextAction(p.style, state, { ...sizing, minTradeUsdc: p.minTradeUsdc, maxTradeUsdc: p.maxTradeUsdc }, Math.random);
    if (!action) {
      skipped++;
      log({ persona: p.handle }, "nothing to do");
      return;
    }
    const r = await t.act(action, cfg.FAUCET_DRAW_USDC);
    counts[action.kind] = (counts[action.kind] ?? 0) + 1;
    recent.unshift({ at: nowSec(), persona: p.handle, kind: action.kind, detail: r.detail, signature: r.signature });
    recent.length = Math.min(recent.length, 40);
    log({ persona: p.handle, kind: action.kind, detail: r.detail, signature: r.signature }, "acted");
  } catch (e) {
    fail(p.handle, e);
  } finally {
    busy.delete(p.handle);
  }
}

let stopped = false;
let lastTurnAt: number | null = null;
let setupAt = 0;
void (async () => {
  while (!stopped) {
    const now = nowSec();
    if (now > cfg.until) {
      await Bun.sleep(60_000);
      continue;
    }
    // Personas that failed to set up are retried every five minutes; every hour all are re-checked.
    const renew = now - setupAt > 3600;
    if (renew || (ready.size < personas.length && now - setupAt > 300)) {
      setupAt = now;
      await setupAll(renew);
    }
    const awake = [...ready.values()].filter((t) => !busy.has(t.persona.handle) && (cfg.ALWAYS_AWAKE === "true" || isAwake(t.persona.utcOffset, now)));
    const t = awake[Math.floor(Math.random() * awake.length)];
    if (t) {
      lastTurnAt = now;
      void turn(t);
    }
    const wait = nextDelaySec(cfg.ACTIONS_PER_DAY, Math.random, cfg.MIN_GAP_SEC) * 1000;
    for (let s = 0; s < wait && !stopped; s += 500) await Bun.sleep(500);
  }
})();

const app = new Hono();
app.get("/live", (c) => c.json({ live: true }));
app.get("/health", async (c) => {
  const now = nowSec();
  const active = now <= cfg.until;
  const people = await Promise.all(
    personas.map(async (p) => {
      const t = ready.get(p.handle);
      if (!t) return { handle: p.handle, ready: false };
      const balanceSol = await rpc.getBalance(t.wallet.address).send().then((r) => Number(r.value) / 1e9).catch(() => null);
      return { handle: p.handle, ready: true, style: p.style, wallet: t.wallet.address, account: t.account, session: t.session.address, balanceSol, awake: isAwake(p.utcOffset, now) };
    }),
  );
  const alerts: Record<string, string> = {};
  const notReady = people.filter((p) => !p.ready).map((p) => p.handle);
  if (notReady.length) alerts.setup = `not set up: ${notReady.join(", ")}`;
  const low = people.filter((p) => typeof p.balanceSol === "number" && p.balanceSol < cfg.PERSONA_MIN_SOL).map((p) => p.handle);
  if (low.length) alerts.balance = `below ${cfg.PERSONA_MIN_SOL} SOL: ${low.join(", ")}`;
  const ok = Object.keys(alerts).length === 0;
  return c.json(
    { ok, service: "activity", startedAt: STARTED_AT, active, until: new Date(cfg.until * 1000).toISOString(), alerts, personas: people, lastTurnAt, counts, skipped, recent: recent.slice(0, 20), errors: errors.slice(0, 10) },
    ok ? 200 : 503,
  );
});
const server = Bun.serve({ port: cfg.PORT, fetch: app.fetch });
log({ port: server.port, personas: personas.length, until: new Date(cfg.until * 1000).toISOString() }, "activity listening");
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    stopped = true;
    server.stop();
    process.exit(0);
  });
}
