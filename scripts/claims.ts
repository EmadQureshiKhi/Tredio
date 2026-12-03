/**
 * The claims in JUDGES.md, as data and checked: every file a claim points to exists, every test it
 * names exists in the repository, and every devnet transaction it cites is found and succeeded.
 *
 *   pnpm claims            check every claim (read-only; needs network for the transactions)
 *   pnpm claims --write    also write claims.json (the machine-readable list) from JUDGES.md
 *   pnpm claims --offline  skip the transactions
 *
 * SOLANA_CLUSTER picks the cluster (devnet); HELIUS_API_KEYS and SOLANA_RPC_URLS add providers.
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Signature } from "@solana/kit";
import { createRpc, keysFrom } from "@tredio/sdk";

const ROOT = join(import.meta.dir, "..");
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
  const rpc = args.has("--offline") ? null : createRpc({ cluster: CLUSTER, heliusKeys: keysFrom(process.env.HELIUS_API_KEYS), extraUrls: keysFrom(process.env.SOLANA_RPC_URLS) });
  let failed = 0;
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
      }
    }
    if (problems.length) failed++;
    const evidence = `${c.files.length} files, ${c.tests.length} tests, ${c.transactions.length} transactions`;
    console.log(`${problems.length ? "FAIL" : "ok  "}  ${c.claim}  (${evidence})${problems.length ? `\n        ${problems.join("\n        ")}` : ""}`);
  }
  console.log(failed ? `claims: ${failed} of ${claims.length} did not check out` : `claims: all ${claims.length} check out${rpc ? "" : " (transactions skipped)"}`);
  process.exit(failed ? 1 : 0);
}

if (import.meta.main) await main();
