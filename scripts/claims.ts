/**
 * The claims in JUDGES.md, as data and checked: every file a claim points to exists, every test it
 * names exists in the repository, and every devnet transaction it cites is found and succeeded.
 *
 *   pnpm claims            check every claim (read-only; needs network for the transactions)
 *   pnpm claims --write    also write claims.json (the machine-readable list) from JUDGES.md
 *   pnpm claims --offline  skip the transactions
 *
 * SOLANA_CLUSTER picks the cluster (devnet). Reads go through Tredio's read-only relay, then Solana's public endpoint;
 * `--direct` reads only the public endpoint, and HELIUS_API_KEYS or SOLANA_RPC_URLS use those providers (scripts/lib/read-rpc.ts).
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Address, Signature } from "@solana/kit";
import { pdas, UPGRADEABLE_LOADER } from "@tredio/sdk";
import { readRpc } from "./lib/read-rpc";

const ROOT = join(import.meta.dir, "..");
const MEMO = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
const CLUSTER = (process.env.SOLANA_CLUSTER ?? "devnet") as "devnet" | "mainnet";
const args = new Set(process.argv.slice(2));

export interface Claim {
  claim: string;
  /** Repository paths the claim points to. */
  files: string[];
  /** Test names it cites (Rust or TypeScript). */
  tests: string[];
  /** Commands that check it. */
  commands: string[];
  /** Devnet transactions that show it. */
  transactions: string[];
  /** How to check it, in words. */
  check: string;
}

/** The rows of JUDGES.md's claims table. */
export function parseClaims(md: string): Claim[] {
  const start = md.indexOf("## Claims and how to check them");
  if (start < 0) throw new Error("JUDGES.md has no claims table");
  const rows = md
    .slice(start)
    .split("\n")
    .filter((l) => l.startsWith("| ") && !l.startsWith("| Claim") && !l.startsWith("| ---"));
  return rows.map((row) => {
    const [claim = "", where = "", how = ""] = row.split(" | ").map((c) => c.replace(/^\| /, "").replace(/ \|$/, "").trim());
    const links = (s: string) => [...s.matchAll(/\]\(([^)#]+)(?:#[^)]*)?\)/g)].map((m) => m[1]!).filter((p) => !/^https?:/.test(p));
    const files = [...new Set([...links(where), ...links(how)].map((p) => p.replace(/^\.\//, "")))];
    const transactions = [...new Set([...how.matchAll(/explorer\.solana\.com\/tx\/([1-9A-HJ-NP-Za-km-z]{60,90})/g)].map((m) => m[1]!))];
    const tests = [...new Set([...how.matchAll(/`([a-z][a-z0-9_]{6,})`/g)].map((m) => m[1]!).filter((t) => t.includes("_")))];
    const commands = [...new Set([...how.matchAll(/`((?:pnpm|bun|cargo|cd|docker) [^`]+)`/g)].map((m) => m[1]!))];
    const check = how.replace(/\[`?([^\]`]+)`?\]\([^)]*\)/g, "$1").replace(/\s+/g, " ").trim();
    return { claim, files, tests, commands, transactions, check };
  });
}

/** Every source file a named test could live in. */
function testSources(): string {
  const dirs = ["programs/tests/tests", "programs/tredio/src", "apps", "backend/test", "packages", "frontend/test", "admin/e2e", "frontend/e2e"];
  const out: string[] = [];
  const walk = (d: string) => {
    for (const f of readdirSync(d)) {
      if (f === "node_modules" || f === "target" || f.startsWith(".")) continue;
      const p = join(d, f);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(rs|ts)$/.test(f)) out.push(readFileSync(p, "utf8"));
    }
  };
  for (const d of dirs) if (existsSync(join(ROOT, d))) walk(join(ROOT, d));
  return out.join("\n");
}

async function main() {
  const claims = parseClaims(readFileSync(join(ROOT, "JUDGES.md"), "utf8"));
  if (args.has("--write")) {
    writeFileSync(join(ROOT, "claims.json"), `${JSON.stringify({ source: "JUDGES.md", checkWith: "pnpm claims", cluster: CLUSTER, claims }, null, 2)}\n`);
    console.log(`wrote claims.json: ${claims.length} claims`);
  }
  const sources = testSources();
  const rpc = args.has("--offline") ? null : readRpc(CLUSTER);
  const deployment = JSON.parse(readFileSync(join(ROOT, `deployments/${CLUSTER}.json`), "utf8")) as { programs: Record<string, string>; squads?: { program: string } };
  const ours = new Set(Object.values(deployment.programs));
  // Each program's data account under the upgradeable loader (an authority change names it, not the program).
  const programData = await Promise.all([...ours].map((id) => pdas.programData(id as Address)));
  let failed = 0;
  let filesOnly = 0;
  for (const c of claims) {
    const problems: string[] = [];
    for (const f of c.files) if (!existsSync(join(ROOT, f))) problems.push(`missing file ${f}`);
    for (const t of c.tests) if (!new RegExp(`(fn ${t}\\b|["'\`][^"'\`]*${t})`).test(sources)) problems.push(`no test named ${t}`);
    if (rpc) {
      for (const sig of c.transactions) {
        const tx = await rpc
          .getTransaction(sig as Signature, { maxSupportedTransactionVersion: 0, commitment: "confirmed", encoding: "json" })
          .send()
          .catch(() => undefined);
        if (tx === undefined) problems.push(`could not read ${sig.slice(0, 8)}`);
        else if (!tx) problems.push(`transaction ${sig.slice(0, 8)} not found`);
        else if (tx.meta?.err) problems.push(`transaction ${sig.slice(0, 8)} failed`);
        else {
          // It must run the deployment's own programs, not just any transaction that succeeded.
          const keys = [...tx.transaction.message.accountKeys, ...(tx.meta?.loadedAddresses?.writable ?? []), ...(tx.meta?.loadedAddresses?.readonly ?? [])].map(String);
          const called = tx.transaction.message.instructions.map((ix) => keys[ix.programIdIndex]);
          // A signal's commitment is a memo alone, `tredio-signal:<hash>` (backend/src/signals/chain.ts), in the log.
          const commitment = called.includes(MEMO) && (tx.meta?.logMessages ?? []).some((l) => l.includes("Memo (len") && l.includes("tredio-signal:"));
          // A change to a Tredio program itself (its upgrade authority, an upgrade through the multisig) runs the
          // upgradeable loader, directly or from Squads, with the program among its writable accounts.
          const loaderOrSquads = called.some((p) => p === UPGRADEABLE_LOADER || p === deployment.squads?.program);
          const changesOurs = loaderOrSquads && [...ours, ...programData].some((id) => keys.includes(id));
          if (!called.some((p) => p !== undefined && ours.has(p)) && !commitment && !changesOurs) problems.push(`transaction ${sig.slice(0, 8)} calls neither Tredio program nor changes one`);
        }
      }
    }
    if (problems.length) failed++;
    // A claim with no test and no transaction is checked only as far as its files exist: say so.
    const onlyFiles = c.tests.length === 0 && c.transactions.length === 0;
    if (onlyFiles) filesOnly++;
    const evidence = onlyFiles ? `${c.files.length} files; read them to check it` : `${c.files.length} files, ${c.tests.length} tests, ${c.transactions.length} transactions`;
    console.log(`${problems.length ? "FAIL" : "ok  "}  ${c.claim}  (${evidence})${problems.length ? `\n        ${problems.join("\n        ")}` : ""}`);
  }
  const scope = `${claims.length - filesOnly} with tests or transactions checked, ${filesOnly} resting on the files they cite`;
  console.log(failed ? `claims: ${failed} of ${claims.length} did not check out (${scope})` : `claims: all ${claims.length} check out: ${scope}${rpc ? "" : " (transactions skipped)"}`);
  process.exit(failed ? 1 : 0);
}

if (import.meta.main) await main();
