/**
 * Checks Tredio's claims against Solana itself, then runs the test suites.
 *
 *   pnpm verify                 chain checks and tests
 *   pnpm verify --chain-only    chain checks only (no Rust, Lean or Postgres needed)
 *
 * Read-only: it sends no transaction and needs no key. SOLANA_CLUSTER picks the cluster (devnet).
 * Reads go through Tredio's read-only relay, then Solana's public endpoint; `--direct` reads only the public endpoint, and
 * HELIUS_API_KEYS or SOLANA_RPC_URLS (comma-separated) use those providers (scripts/lib/read-rpc.ts).
 * Backend tests run only when TEST_DATABASE_URL points at a Postgres test database.
 * Exits 1 when any check fails.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type Address, getAddressDecoder, getAddressEncoder, getBase58Decoder, getBase64Encoder, getProgramDerivedAddress } from "@solana/kit";
import { attestationKeys, checkTransaction, countMarker, createRpc, fundingOwed, Identifiers, pnl, poolExtensionOf, programAccountAddresses, readRegistry, RULE_HAIRCUT, RULE_OPEN_FILLS, signaturesOf, tredio, UPGRADEABLE_LOADER, verifyEnclaveToken } from "@tredio/sdk";
import { readRpc, rpcRoute } from "./lib/read-rpc";

const ROOT = join(import.meta.dir, "..");
const CLUSTER = (process.env.SOLANA_CLUSTER ?? "devnet") as "devnet" | "mainnet";
const D = JSON.parse(readFileSync(join(ROOT, `deployments/${CLUSTER}.json`), "utf8")) as {
  programs: { tredio: Address; faucet: Address };
  accounts: { config: Address; vault: Address; registry: Address; pool: Address; usdcMint: Address };
  roles: { admin: Address; upgradeAuthority: Address; sponsor: Address; ticketSigner: Address; treasury: Address };
  /** The Squads v4 multisig whose vault holds the programs' upgrade authority (scripts/squads.ts). */
  squads?: { program: Address; multisig: Address; vault: Address; vaultIndex: number; threshold: number; members: Address[] };
  /** The reproducible builds' hashes (solana-verify get-executable-hash), per program library name. */
  builds?: Record<string, string>;
  oracle: { signers: Address[]; threshold: number };
  /** The enclave signer: where it answers, the image digest its attestation must name, and the coordinator it trusts. */
  enclave?: { url: string; imageDigest: string; coordinator: string };
};
// With no key, everything goes to the public endpoint, which answers bursts with 429: wait it out (up to three minutes a call) rather than fail.
const rpc = readRpc(CLUSTER, { maxWaitMs: 180_000 });
const b64 = getBase64Encoder();
const addrDec = getAddressDecoder();
const now = Math.floor(Date.now() / 1000);
const usdc = (x: bigint) => (Number(x) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 6 });

let failed = false;
const check = (name: string, ok: boolean, detail: string) => {
  failed ||= !ok;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name.padEnd(58)} ${detail}`);
};
const info = (name: string, detail: string) => console.log(`  info  ${name.padEnd(58)} ${detail}`);
async function raw(address: Address): Promise<{ owner: Address; data: Uint8Array; executable: boolean } | null> {
  const { value } = await rpc.getAccountInfo(address, { encoding: "base64" }).send();
  return value ? { owner: value.owner, data: Uint8Array.from(b64.encode(value.data[0])), executable: value.executable } : null;
}
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
/** The ELF in a program-data account, trailing zero padding removed (what verified-build tools hash). */
function elfOf(programData: Uint8Array): Uint8Array {
  return trimmed(programData.slice(45));
}
/** Bytes without trailing zero padding, as solana-verify hashes a program. */
function trimmed(b: Uint8Array): Uint8Array {
  let end = b.length;
  while (end > 0 && b[end - 1] === 0) end--;
  return b.slice(0, end);
}

console.log(`\nPrograms (${CLUSTER})`);
for (const [name, id, so, lib] of [["tredio", D.programs.tredio, "tredio.so", "tredio"], ["faucet", D.programs.faucet, "tredio_faucet.so", "tredio_faucet"]] as const) {
  const program = await raw(id);
  const isProgram = !!program && program.executable && program.owner === UPGRADEABLE_LOADER && new DataView(program.data.buffer).getUint32(0, true) === 2;
  check(`${name} is a deployed program`, isProgram, isProgram ? id : "missing or not an upgradeable program");
  if (!program || !isProgram) continue;
  const dataAddress = addrDec.decode(program.data.slice(4, 36));
  const data = await raw(dataAddress);
  if (!data) {
    check(`${name} program data`, false, "missing");
    continue;
  }
  const authority = data.data[12] === 1 ? addrDec.decode(data.data.slice(13, 45)) : null;
  check(`${name} upgrade authority is the one deployments/${CLUSTER}.json names`, authority === D.roles.upgradeAuthority, authority ?? "none (immutable)");
  const elf = elfOf(data.data);
  const text = Buffer.from(elf).toString("latin1");
  if (name === "tredio") check("tredio embeds a security.txt", text.includes("=======BEGIN SECURITY.TXT V1======="), "contacts and policy readable from the binary");
  const recorded = D.builds?.[lib];
  if (recorded) check(`${name} runs its reproducible build`, sha(elf) === recorded, `sha256 ${sha(elf).slice(0, 16)}..., ${sha(elf) === recorded ? "as" : "not as"} deployments/${CLUSTER}.json records`);
  else info(`${name} deployed sha256`, sha(elf));
  const local = join(ROOT, "programs/target/deploy", so);
  if (existsSync(local)) {
    const mine = sha(trimmed(readFileSync(local)));
    info(`${name} against programs/target/deploy/${so}`, mine === sha(elf) ? "identical" : `differs (local ${mine.slice(0, 16)}...)`);
  }
}

if (D.squads) {
  // Squads v4: the vault is the PDA ["multisig", multisig, "vault", index] of the Squads program, and the
  // multisig account (squads_multisig_program state/multisig.rs) names its threshold and members.
  const sq = D.squads;
  console.log("\nUpgrade authority (Squads multisig)");
  const [vault] = await getProgramDerivedAddress({ programAddress: sq.program, seeds: ["multisig", getAddressEncoder().encode(sq.multisig), "vault", Uint8Array.of(sq.vaultIndex)] });
  check("The upgrade authority is the multisig's vault", D.roles.upgradeAuthority === vault && sq.vault === vault, `vault ${vault} of multisig ${sq.multisig}`);
  const ms = await raw(sq.multisig);
  if (!ms || ms.owner !== sq.program) check("The multisig account", false, "missing or not owned by the Squads program");
  else {
    const b = ms.data;
    const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const configAuthority = addrDec.decode(b.slice(40, 72));
    const threshold = view.getUint16(72, true);
    const timeLock = view.getUint32(74, true);
    let o = 94;
    o += b[o] === 1 ? 33 : 1; // rent collector: Option<Pubkey>
    o += 1; // bump
    const n = view.getUint32(o, true);
    const members = Array.from({ length: n }, (_, i) => addrDec.decode(b.slice(o + 4 + i * 33, o + 4 + i * 33 + 32)));
    const sameMembers = JSON.stringify([...members].sort()) === JSON.stringify([...sq.members].sort());
    check("No single key can upgrade: a threshold of at least two members", threshold >= 2 && threshold <= n && n >= 3, `${threshold} of ${n} members, time lock ${timeLock} s`);
    check("Changing the multisig itself needs the members (no config authority)", configAuthority === "11111111111111111111111111111111", configAuthority === "11111111111111111111111111111111" ? "none" : configAuthority);
    check("Its members are the ones deployments names", sameMembers, members.map((m) => m.slice(0, 6)).join(", "));
  }
}

console.log("\nConfig and roles");
const config = (await tredio.fetchConfig(rpc, D.accounts.config)).data;
check("Config names the vault, registry and test USDC of the deployment", config.vault === D.accounts.vault && config.registry === D.accounts.registry && config.usdcMint === D.accounts.usdcMint, `vault ${config.vault}, registry ${config.registry}`);
check("Admin, sponsor, ticket signer and treasury match the deployment", config.admin === D.roles.admin && config.sponsor === D.roles.sponsor && config.ticketSigner === D.roles.ticketSigner && config.treasury === D.roles.treasury, `admin ${config.admin}`);
if (D.squads?.vault) {
  // The admin sets the signer set and the registry's parameters, so no single key should hold it.
  check("The admin is the multisig's vault: changing the signer set or parameters needs two members", config.admin === D.squads.vault, `admin ${config.admin}`);
}
const operator = await tredio.fetchMaybeOperator(rpc, (await tredio.findOperatorPda())[0]);
info("Operator (labels, and pausing without resuming)", operator.exists ? operator.data.key : "not set");
const AREAS = ["accounts", "series", "book", "perp opens", "reports"];
info("Paused", config.paused === 0 ? "nothing" : AREAS.filter((_, i) => config.paused & (1 << i)).join(", "));

console.log("\nOracle");
const ids = new Identifiers(rpc);
const reg = await readRegistry(rpc, D.accounts.registry, ids, now);
const majority = reg.threshold > reg.signers.length / 2 && reg.threshold <= reg.signers.length;
check("A majority threshold of distinct signers", majority && new Set(reg.signers).size === reg.signers.length, `${reg.threshold} of ${reg.signers.length}`);
check("The signer set is the one deployments names", JSON.stringify([...reg.signers].sort()) === JSON.stringify([...D.oracle.signers].sort()), reg.signers.map((s) => s.slice(0, 6)).join(", "));

// The enclave signer: Google's attestation of the recorded image, with no operator access, for a key in the set.
if (D.enclave) {
  const E = D.enclave as { url: string; imageDigest: string; coordinator: string };
  const nonce = `vf${crypto.randomUUID().replaceAll("-", "")}`;
  // An enclave that is down (Cloudflare answers with an HTML error page) fails this check; the rest still runs.
  const att = await fetch(`${E.url}/attestation?nonce=${nonce}`, { signal: AbortSignal.timeout(20_000) })
    .then((r) => (r.ok ? (r.json() as Promise<{ address: string; token: string }>) : null))
    .catch(() => null);
  const verdict = att ? await verifyEnclaveToken(att.token, { signer: att.address, nonce, imageDigest: E.imageDigest, coordinatorKey: E.coordinator }, await attestationKeys()) : null;
  check("The enclave signer's attestation verifies, for a key in the set", !!verdict?.ok && reg.signers.includes(att!.address), verdict ? (verdict.ok ? `${verdict.claims?.hwmodel}, ${verdict.claims?.swname}, image ${E.imageDigest.slice(7, 19)}...` : verdict.problems.join("; ")) : "the enclave did not answer");
}
// The registry's extension (after resize_registry): the enclave rule and the fair-value parameters.
if (!reg.ext) info("Registry extension", "not extended: the enclave rule is off and the fair-value model runs on today's constants");
else {
  const x = reg.ext;
  info("Enclave rule", x.attested ? `on: ${x.attested.slice(0, 6)} signs every report, or after ${x.fallbackAfter} s of silence a fallback report moves each trend at most ${x.fallbackMaxMoveBps / 100}% from its anchor; ${x.fallbackReports} fallback reports` : "off");
  if (x.attested) {
    check("The enclave rule's attested signer is in the set and is the enclave's key", reg.signers.includes(x.attested) && x.attested === (D.enclave as { signer?: string } | undefined)?.signer, x.attested);
    check("Its fallback window is within the settlement tolerance", x.fallbackAfter <= reg.params.settlementTolerance, `${x.fallbackAfter} s, tolerance ${reg.params.settlementTolerance} s`);
  }
  const f = x.fair;
  info("Fair-value parameters", `variance ${((Number(f.variancePerSecWad) * 86_400) / 1e18).toFixed(4)} a day, changes ${((Number(f.changesPerSecWad) * 3_600) / 1e18).toFixed(3)} an hour, drift ${((Number(f.driftPerSecWad) * 86_400) / 1e18).toFixed(4)} a day${x.stored.variancePerSecWad === 0n && x.stored.changesPerSecWad === 0n && x.stored.driftPerSecWad === 0n ? " (today's constants)" : ""}`);
}
const live = reg.trends.filter((t) => t.status !== "retired");
const fresh = live.filter((t) => now - t.updated_at <= reg.params.stalenessLimit);
info("Live trends", `${live.length} (${fresh.length} fresh within ${reg.params.stalenessLimit} s): ${live.map((t) => `${t.id} ${(t.index / 1e6).toFixed(2)}`).join(", ")}`);

// The newest report: every signature checked here, over the exact bytes the registry instruction carried.
// Trades read the registry too, so the newest report may sit a few hundred signatures back.
let newest: Awaited<ReturnType<typeof checkTransaction>> = null;
let looked = 0;
for await (const s of signaturesOf(rpc, D.accounts.registry, 400, 200)) {
  looked++;
  if (s.err) continue;
  const c = await checkTransaction(rpc, s.signature, D.accounts.registry, reg.signers, reg.threshold);
  if (c?.payload.kind === "report") {
    newest = c;
    break;
  }
}
if (newest) {
  check("The newest report's signatures verify over the exact report bytes", newest.payload.invalid === 0 && newest.ok, `${newest.signature.slice(0, 20)}..., ${new Date((newest.blockTime ?? 0) * 1000).toISOString()}`);
  check("Its signers are distinct members and reach the threshold", newest.payload.signers.filter((x) => reg.signers.includes(x)).length >= reg.threshold, `${newest.payload.signers.length} of ${reg.signers.length}, threshold ${reg.threshold}; pnpm audit:index checks every report`);
} else check("A recent report to verify", false, `no submit_report among the registry's last ${looked} transactions`);

console.log("\nMoney");
// Accounts of the current layout only; any of an older layout are counted and named, never decoded.
// A provider's program scan sometimes leaves accounts out (Helius on devnet, 2026-12-06: about half of
// its answers missed two of 86 trading accounts, which showed as 246 USDC more in the vault than owed),
// so each type is scanned twice through the read route and once through Solana's public endpoint.
// The scans are slow, so they only find addresses. The money is then read in one pass: the vault, the
// pool, the config and every account found, in concurrent batches whose answers name their slots. A
// trade landing inside the pass moves money from one part to another, which is no shortfall, so a pass
// counts only when no program transaction landed after its first slot and up to its last; otherwise
// it is read again (a pass whose answers all come from one slot is consistent whatever landed in it).
const older: string[] = [];
const route = rpcRoute(CLUSTER);
const publicOnly = !route.relay && route.heliusKeys.length === 0 && route.extraUrls.length === 0;
const scanRpcs = publicOnly ? [rpc, rpc] : [rpc, rpc, createRpc({ cluster: CLUSTER, maxWaitMs: 180_000 })];
const KINDS = {
  accounts: { name: "trading accounts", disc: tredio.TRADING_ACCOUNT_DISCRIMINATOR, decoder: tredio.getTradingAccountDecoder() },
  series: { name: "series", disc: tredio.SERIES_DISCRIMINATOR, decoder: tredio.getSeriesDecoder() },
  markets: { name: "markets", disc: tredio.MARKET_DISCRIMINATOR, decoder: tredio.getMarketDecoder() },
  perps: { name: "perp positions", disc: tredio.PERP_POSITION_DISCRIMINATOR, decoder: tredio.getPerpPositionDecoder() },
  earners: { name: "earners", disc: tredio.EARNER_DISCRIMINATOR, decoder: tredio.getEarnerDecoder() },
  curves: { name: "curves", disc: tredio.CURVE_DISCRIMINATOR, decoder: tredio.getCurveDecoder() },
} as const;
type Kind = keyof typeof KINDS;
const kinds = Object.keys(KINDS) as Kind[];
const found = {} as Record<Kind, Address[]>;
// One scan at a time: the public endpoint allows few getProgramAccounts calls a second.
for (const k of kinds) found[k] = await programAccountAddresses(scanRpcs, KINDS[k].disc as Uint8Array, { program: D.programs.tredio, scans: 1 });
type Decoded<K extends Kind> = Array<{ address: Address; data: ReturnType<(typeof KINDS)[K]["decoder"]["decode"]> }>;
async function measureMoney() {
  const head = [D.accounts.vault, D.accounts.pool, D.accounts.config] as Address[];
  const all = [...head, ...kinds.flatMap((k) => found[k])];
  const batches: Address[][] = [];
  for (let i = 0; i < all.length; i += 100) batches.push(all.slice(i, i + 100));
  const answers = await Promise.all(batches.map((b) => rpc.getMultipleAccounts(b, { encoding: "base64", commitment: "confirmed" }).send()));
  const slots = answers.map((x) => x.context.slot);
  const [fromSlot, toSlot] = [slots.reduce((a, x) => (x < a ? x : a)), slots.reduce((a, x) => (x > a ? x : a))];
  const bytes = answers.flatMap((x) => x.value).map((v) => (v ? b64.encode(v.data[0]) : null));
  const vault = Buffer.from(bytes[0]!).readBigUInt64LE(64);
  const pool = tredio.getPoolDecoder().decode(bytes[1]!);
  // The pool's extension (after resize_pool): insurance it holds, and a deficit it paid beyond its cash.
  const poolExt = poolExtensionOf(bytes[1]!);
  const config = tredio.getConfigDecoder().decode(bytes[2]!);
  older.length = 0;
  let at = head.length;
  const decoded = {} as { [K in Kind]: Decoded<K> };
  for (const k of kinds) {
    const { decoder, name } = KINDS[k];
    const out: Array<{ address: Address; data: unknown }> = [];
    let old = 0;
    for (const address of found[k]) {
      const b = bytes[at++];
      if (!b) continue; // closed since the scan
      if (b.length !== decoder.fixedSize) old++;
      else out.push({ address, data: decoder.decode(b) });
    }
    if (old) older.push(`${old} ${name}`);
    (decoded as Record<Kind, unknown>)[k] = out;
  }
  const { accounts, series, markets, perps, earners, curves } = decoded;
  const parts = {
    accounts: sum(accounts, (a) => a.data.usdc),
    seriesBacking: sum(series, (s) => s.data.backing),
    seats: sum(markets, (m) => sum(m.data.seats, (x) => x.usdc)),
    restingBids: sum(markets, (m) => sum([0, 2], (b) => sum(m.data.books[b]!.slice(0, m.data.len[b]!), (o) => (o.size / 1000n) * BigInt(o.tick)))),
    marketFees: sum(markets, (m) => m.data.fees),
    protocolFees: config.fees,
    perpPool: pool.cash - (poolExt?.deficit ?? 0n) + pool.totalMargin,
    insurance: poolExt?.insurance ?? 0n,
    pendingPerps: sum(perps.filter((p) => p.data.state === 0), (p) => p.data.margin),
    curation: sum(earners, (e) => e.data.claimable),
    coins: sum(curves, (c) => BigInt(c.data.math.reserve + c.data.math.floorReserve + c.data.math.graduationLiquidity + c.data.poolQuote)),
  };
  const owed = Object.values(parts).reduce((a, b) => a + b, 0n);
  return { accounts, series, markets, perps, parts, owed, vault, pool, poolExt, fromSlot, toSlot };
}
/** Program transactions that landed after `fromSlot` and up to `toSlot`, or null when the newest 1,000 do not reach back that far. */
async function landedWithin(fromSlot: bigint, toSlot: bigint): Promise<number | null> {
  if (toSlot === fromSlot) return 0;
  const sigs = await rpc.getSignaturesForAddress(D.programs.tredio, { limit: 1000, commitment: "confirmed" }).send();
  if (sigs.length === 1000 && sigs[sigs.length - 1]!.slot > fromSlot) return null;
  return sigs.filter((x) => x.slot > fromSlot && x.slot <= toSlot).length;
}
const sum = <T>(xs: T[], f: (x: T) => bigint) => xs.reduce((a, x) => a + f(x), 0n);
const reads: Array<Awaited<ReturnType<typeof measureMoney>> & { landed: number | null }> = [];
for (let i = 0; i < 8; i++) {
  const m = await measureMoney();
  reads.push({ ...m, landed: await landedWithin(m.fromSlot, m.toSlot) });
  if (reads[reads.length - 1]!.landed === 0) break;
  await new Promise((r) => setTimeout(r, 2_000));
}
const quiet = reads.find((r) => r.landed === 0);
const money = quiet ?? reads[reads.length - 1]!;
const { accounts, series, markets, perps, parts, owed, vault, pool, poolExt } = money;
// Trading accounts of the first layout (209 bytes, opened in the first devnet trials) keep their USDC at byte 115; the current
// program cannot read them, so what they hold stays in the vault beyond what it owes.
const FIRST_LAYOUT_SIZE = 209n;
const FIRST_LAYOUT_USDC_OFFSET = 115;
const first = await rpc.getProgramAccounts(D.programs.tredio, { encoding: "base64", dataSlice: { offset: FIRST_LAYOUT_USDC_OFFSET, length: 8 }, filters: [{ dataSize: FIRST_LAYOUT_SIZE }, { memcmp: { offset: 0n, bytes: getBase58Decoder().decode(tredio.TRADING_ACCOUNT_DISCRIMINATOR as Uint8Array) as never, encoding: "base58" } }] }).send();
const firstHeld = first.reduce((a, x) => a + Buffer.from(x.account.data[0], "base64").readBigUInt64LE(0), 0n);
if (older.length) info("Accounts of an older layout (not counted below)", older.join(", ") + (first.length ? `; ${first.length} trading accounts of the first layout hold ${usdc(firstHeld)} USDC the current program cannot read` : ""));
const beyond = vault - owed - firstHeld;
const span = `slots ${money.fromSlot}${money.toSlot !== money.fromSlot ? ` to ${money.toSlot}` : ""}`;
// A quiet pass decides. Without one in eight tries (a very busy minute), every pass must hold: a real
// shortfall shows in each of them, while a trade landing inside a pass moves money between parts.
const solvent = quiet ? vault >= owed : reads.every((r) => r.vault >= r.owed);
const how = quiet ? `read in one pass at ${span}, no program transaction within it${reads.length > 1 ? ` (pass ${reads.length} of ${reads.length})` : ""}` : `trades landed within every one of ${reads.length} passes; each must hold`;
check("The vault holds at least every balance the program records (its ledgers)", solvent, `${how}: vault ${usdc(vault)} USDC, owed ${usdc(owed)}${firstHeld > 0n ? `, ${usdc(firstHeld)} in first-layout accounts` : ""}${beyond > 0n ? `, ${usdc(beyond)} more than both` : ""}`);
info("What is owed", Object.entries(parts).filter(([, v]) => v > 0n).map(([k, v]) => `${k} ${usdc(v)}`).join(", "));
// The ledgers count the perps pool at its cash and the margins it holds; what it would pay if every open
// position closed now depends on the index. Each position's equity at its trend's index (funding left out:
// it passes between longs and shorts and the pool keeps the rest) is what the pool pays back, none below zero.
const indexOf = new Map(reg.trends.map((t) => [t.number, BigInt(t.index)]));
const openPerps = perps.filter((p) => p.data.state === 1);
let payout = 0n;
let unpriced = 0;
for (const p of openPerps) {
  const index = indexOf.get(p.data.trendNumber);
  if (index === undefined) {
    unpriced++;
    continue;
  }
  const e = p.data.margin + pnl(p.data, index);
  if (e > 0n) payout += e;
}
// Insurance stands in front of the pool and covers a shortfall before any haircut; a deficit is what the
// pool paid beyond its cash while its assets covered every claim (0 until the haircut is on).
const poolHolds = pool.cash - (poolExt?.deficit ?? 0n) + pool.totalMargin + (poolExt?.insurance ?? 0n);
check(
  "The perps pool could pay every open position closed at its trend's index now",
  poolHolds >= payout,
  `pool ${usdc(poolHolds)} USDC (cash ${usdc(pool.cash)}, margins ${usdc(pool.totalMargin)}${poolExt ? `, insurance ${usdc(poolExt.insurance)}, deficit ${usdc(poolExt.deficit)}` : ""}) against ${usdc(payout)} owed to ${openPerps.length} open positions${unpriced ? ` (${unpriced} on a trend no longer in the registry not priced)` : ""}`,
);
if (!poolExt) info("Perps pool extension", "not extended: shortfalls are paid first come, first served (resize_pool, then the rules through Squads)");
else {
  info(
    "Perps rules",
    `haircut ${poolExt.rules & RULE_HAIRCUT ? "on" : "off"}, opens that always fill ${poolExt.rules & RULE_OPEN_FILLS ? "on" : "off"}, insurance share ${poolExt.insuranceFeeBps} bps; ${poolExt.haircuts} closes paid short; aggregates since ${new Date(Number(poolExt.since) * 1000).toISOString()} (epoch ${poolExt.epoch})`,
  );
  info("Insurance and the pool's own cash", `insurance ${usdc(poolExt.insurance)} USDC; own cash ${usdc(pool.cash - poolExt.deficit)} (cash ${usdc(pool.cash)} less deficit ${usdc(poolExt.deficit)}), both counted in what is owed above`);
  // The aggregates: per slot and side, the counted positions' contracts and contracts times entry must equal
  // the sums over the open positions that count (filled after `since`, or registered in this epoch), and the
  // funding they owe must be within rounding of each position's.
  const open = perps.filter((p) => p.data.state === 1 || p.data.state === 2);
  const legacy = open.filter((p) => p.data.openedAt <= poolExt.since);
  const markers = legacy.length ? await tredio.fetchAllMaybePerpCounted(rpc, await Promise.all(legacy.map((p) => countMarker(p.address))), { commitment: "confirmed" }) : [];
  const registered = new Set(legacy.filter((_, i) => markers[i]!.exists && markers[i]!.data.epoch === poolExt.epoch).map((p) => p.address));
  const counted = open.filter((p) => p.data.openedAt > poolExt.since || registered.has(p.address));
  const bad: string[] = [];
  for (let slot = 0; slot < poolExt.slots.length; slot++) {
    const agg = poolExt.slots[slot]!;
    for (const [isLong, side] of [[true, agg.long], [false, agg.short]] as const) {
      const ps = counted.filter((p) => p.data.slot === slot && p.data.isLong === isLong && p.data.trendNumber === agg.trendNumber);
      const qty = sum(ps, (p) => p.data.qty);
      const entry = sum(ps, (p) => p.data.qty * p.data.entryIndex);
      const owedEach = sum(ps, (p) => fundingOwed(p.data.qty, side.synced - p.data.entryFunding));
      const slack = BigInt(ps.length) + 64n;
      const off = side.owed > owedEach ? side.owed - owedEach : owedEach - side.owed;
      if (side.qty !== qty || side.entry !== entry || side.count !== BigInt(ps.length) || off > slack) bad.push(`slot ${slot} ${isLong ? "long" : "short"}: counted ${side.qty} / ${side.count}, positions ${qty} / ${ps.length}, funding owed ${side.owed} vs ${owedEach}`);
    }
  }
  check("The pool's aggregates equal the sums over the open positions they count", bad.length === 0 && poolExt.counted === BigInt(counted.length), bad.length ? bad.slice(0, 3).join("; ") : `${counted.length} counted of ${open.length} open (${legacy.length - registered.size} from before the aggregates not registered yet)`);
  if (poolExt.rules & RULE_HAIRCUT) check("With the haircut on, every open position is counted", counted.length === open.length, `${counted.length} of ${open.length}`);
}

console.log("\nSeries");
const settled = series.filter((s) => s.data.outcome === 1 || s.data.outcome === 2);
const wrong = settled.filter((s) => (s.data.settlementIndex > s.data.openingIndex ? 1 : 2) !== s.data.outcome);
check("Every settled series paid the side its settlement index chose (ties go Down)", wrong.length === 0, `${settled.length} settled, ${series.filter((s) => s.data.outcome === 3).length} void, ${series.filter((s) => s.data.outcome === 0).length} open`);
const fullyBacked = series.every((s) => s.data.outcome !== 0 || (s.data.backing === s.data.upSupply && s.data.backing === s.data.downSupply));
check("Every open series holds 1 USDC per complete set", fullyBacked, "backing = Up supply = Down supply");

console.log("\nAccounts");
const labels = new Map<number, number>();
for (const a of accounts) labels.set(a.data.label, (labels.get(a.data.label) ?? 0) + 1);
info("Trading accounts by label", `${accounts.length} in all: ${labels.get(0) ?? 0} people, ${labels.get(1) ?? 0} house market maker, ${labels.get(2) ?? 0} demo traders`);
const sessions = accounts.flatMap((a) => a.data.sessions.filter((s) => s.key !== "11111111111111111111111111111111" && Number(s.expires) > now));
info("Active session keys", `${sessions.length}; every one carries an expiry, an action list and a daily cap on chain`);

if (!process.argv.includes("--chain-only")) {
  console.log("\nTests");
  const run = (name: string, cmd: string[], cwd = ROOT, env: Record<string, string> = {}) => {
    // `pnpm -s verify` sets a silent log level, which would hide a nested `pnpm -r` run's whole output (and its counts).
    const { npm_config_loglevel: _silent, ...inherited } = process.env;
    const r = spawnSync(cmd[0]!, cmd.slice(1), { cwd, encoding: "utf8", env: { ...inherited, ...env }, maxBuffer: 256 * 1024 * 1024 });
    const out = `${r.stdout}\n${r.stderr}`;
    // Cargo prints one "test result" line per test binary: add them up rather than show the last.
    const results = [...out.matchAll(/test result: \w+\. (\d+) passed; (\d+) failed/g)];
    const bun = [...out.matchAll(/Ran (\d+) tests? across (\d+) files?/g)];
    const sum = (ms: RegExpMatchArray[], i: number) => ms.reduce((a, m) => a + Number(m[i]), 0);
    const tail = results.length
      ? `${sum(results, 1)} passed, ${sum(results, 2)} failed`
      : bun.length
        ? `${sum(bun, 1)} tests in ${sum(bun, 2)} files`
        : (out.trim().split("\n").filter((l) => /pass|fail|error/i.test(l)).slice(-1)[0] ?? "");
    check(name, r.status === 0, r.error ? `could not run: ${r.error.message}` : tail.trim().slice(0, 110));
  };
  run("TypeScript tests (pnpm test)", ["pnpm", "test"]);
  // elan installs lake under ~/.elan/bin, which is often not on PATH.
  const elanLake = join(homedir(), ".elan/bin/lake");
  const lakeBin = spawnSync("lake", ["--version"], { encoding: "utf8" }).error ? (existsSync(elanLake) ? elanLake : null) : "lake";
  // The model is built before the program tests, whose differential tests run it; without lake they are skipped, and say so.
  if (lakeBin) run("Lean model builds (proofs/)", [lakeBin, "build"], join(ROOT, "proofs"));
  if (existsSync(join(ROOT, "programs/target/deploy/tredio.so"))) {
    run(`Program tests in LiteSVM (programs/tests)${lakeBin ? "" : ", without the model's differential tests"}`, ["cargo", "test", "--release", "--quiet"], join(ROOT, "programs/tests"), lakeBin ? {} : { TREDIO_SKIP_MODEL: "1" });
    // The same suite with every registry and pool grown at creation and every rule off: the release's accounts.
    run(`Program tests on extended accounts (TREDIO_EXTENDED=1)${lakeBin ? "" : ", without the model's differential tests"}`, ["cargo", "test", "--release", "--quiet"], join(ROOT, "programs/tests"), { TREDIO_EXTENDED: "1", ...(lakeBin ? {} : { TREDIO_SKIP_MODEL: "1" }) });
  } else info("Program tests", "skipped: build the programs first (programs/target/deploy)");
  run("Program unit tests", ["cargo", "test", "--release", "--quiet", "-p", "tredio", "--lib"], join(ROOT, "programs"));
  if (!lakeBin) info("Lean model (proofs/)", "skipped: lake is not installed, so were the model's differential tests");
  else {
    // A sorry only warns at build time; the axioms each theorem rests on show it.
    const ax = spawnSync(lakeBin, ["env", "lean", "Axioms.lean"], { cwd: join(ROOT, "proofs"), encoding: "utf8" });
    const printed = `${ax.stdout}${ax.stderr}`;
    const theorems = (printed.match(/depends on axioms|does not depend on any axioms/g) ?? []).length;
    const used = new Set([...printed.matchAll(/depends on axioms: \[([^\]]*)\]/g)].flatMap((m) => m[1]!.split(",").map((a) => a.trim())));
    const standard = ["propext", "Classical.choice", "Quot.sound"];
    const extra = [...used].filter((a) => !standard.includes(a));
    check("Its theorems rest only on Lean's standard axioms (no sorry)", ax.status === 0 && theorems > 0 && extra.length === 0, `${theorems} theorems; axioms: ${extra.length ? extra.join(", ") : [...used].join(", ")}`);
  }
}

console.log(failed ? "\nverify: a check failed" : "\nverify: every check holds");
process.exit(failed ? 1 : 0);
