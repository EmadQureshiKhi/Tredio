/**
 * Reads the live accounts a program release touches and writes them to a folder, for the cutover
 * rehearsal in LiteSVM (programs/tests/tests/cutover.rs): the config, the registry, the perps pool, the
 * vault and the test USDC mint, every perp market and perp position, the trading accounts that own
 * those positions, their trends and curation earners, and one open series with its book. Read only.
 *
 *   bun scripts/dump-cutover.ts --out programs/tests/cutover-dumps
 *   cd programs/tests && TREDIO_DUMPS=../tests/cutover-dumps TREDIO_OLD_SO=<the deployed build> cargo test --release --test cutover -- --ignored
 *
 * The folder holds `accounts.json` (address, owner, lamports, base64 data) and `meta.json` (the slot
 * and unix time of the read). It is public devnet data; the folder is not tracked.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Address, Base64EncodedBytes } from "@solana/kit";
import { createRpc, keysFrom, pdas, programAccountAddresses, tredio } from "@tredio/sdk";

const ROOT = join(import.meta.dir, "..");
const D = JSON.parse(readFileSync(join(ROOT, "deployments/devnet.json"), "utf8"));
const i = process.argv.indexOf("--out");
const out = i >= 0 ? process.argv[i + 1]! : join(ROOT, "programs/tests/cutover-dumps");
const rpc = createRpc({ cluster: "devnet", heliusKeys: keysFrom(process.env.HELIUS_API_KEYS) });
const pub = createRpc({ cluster: "devnet" });

type Raw = { address: string; owner: string; lamports: string; executable: boolean; data: string };
const dumped = new Map<string, Raw>();
async function read(addresses: readonly Address[]) {
  for (let k = 0; k < addresses.length; k += 100) {
    const chunk = addresses.slice(k, k + 100);
    const { value } = await rpc.getMultipleAccounts(chunk as Address[], { encoding: "base64", commitment: "confirmed" }).send();
    value.forEach((v, j) => {
      if (v) dumped.set(chunk[j]!, { address: chunk[j]!, owner: v.owner, lamports: v.lamports.toString(), executable: v.executable, data: v.data[0] as Base64EncodedBytes });
    });
  }
}
const decode = <T>(address: string, decoder: { decode: (b: Uint8Array) => T }) => decoder.decode(Buffer.from(dumped.get(address)!.data, "base64"));

const scan = (disc: Uint8Array) => programAccountAddresses([rpc, pub], disc, { program: D.programs.tredio, scans: 1 });
const [markets, positions, series] = await Promise.all([scan(tredio.PERP_MARKET_DISCRIMINATOR as Uint8Array), scan(tredio.PERP_POSITION_DISCRIMINATOR as Uint8Array), scan(tredio.SERIES_DISCRIMINATOR as Uint8Array)]);
await read([D.accounts.config, D.accounts.registry, D.accounts.pool, D.accounts.vault, D.accounts.usdcMint, ...markets, ...positions] as Address[]);
const pos = positions.filter((p) => dumped.has(p)).map((p) => decode(p, tredio.getPerpPositionDecoder()));
const numbers = [...new Set(markets.filter((m) => dumped.has(m)).map((m) => decode(m, tredio.getPerpMarketDecoder()).trendNumber))];
await read([...new Set(pos.map((p) => p.account))] as Address[]);
await read(await Promise.all(numbers.map((n) => pdas.trend(n))));
const surfacers = (await Promise.all(numbers.map((n) => pdas.trend(n)))).filter((t) => dumped.has(t)).map((t) => decode(t, tredio.getTrendDecoder()).surfacer);
await read(await Promise.all([...new Set(surfacers)].map((s) => pdas.earner(s))));

// One open series with a book, its trend live, for an order after the cutover.
const now = Math.floor(Date.now() / 1000);
await read(series as Address[]);
const open = series
  .filter((s) => dumped.has(s))
  .map((s) => ({ address: s, data: decode(s, tredio.getSeriesDecoder()) }))
  .filter((s) => s.data.outcome === 0 && s.data.market !== "11111111111111111111111111111111" && Number(s.data.expiry) > now + 3_600)
  .sort((a, b) => Number(b.data.expiry) - Number(a.data.expiry))[0];
for (const s of series) if (s !== open?.address) dumped.delete(s);
if (open) await read([open.data.market as Address, await pdas.trend(open.data.trendNumber)]);

const { context } = await rpc.getMultipleAccounts([D.accounts.config] as Address[], { commitment: "confirmed" }).send();
mkdirSync(out, { recursive: true });
writeFileSync(join(out, "accounts.json"), `${JSON.stringify([...dumped.values()])}\n`);
writeFileSync(join(out, "meta.json"), `${JSON.stringify({ slot: context.slot.toString(), time: now, registry: D.accounts.registry, pool: D.accounts.pool, config: D.accounts.config, vault: D.accounts.vault, series: open?.address ?? null }, null, 2)}\n`);
console.log(`${dumped.size} accounts (${markets.length} perp markets, ${pos.length} perp positions, ${open ? "one open series with its book" : "no open series"}) at slot ${context.slot} to ${out}`);
