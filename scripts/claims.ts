/**
 * The claims in JUDGES.md, as data and checked. Every claim cites at least one test or devnet
 * transaction, besides the files it points to:
 * - a program test is cited as a link whose text is the test's name and whose target is its Rust file
 *   ([`a_known_next_move_cannot_be_traded`](programs/tests/tests/perps.rs)), and that file must define it as a `#[test]`;
 * - a TypeScript test is cited as a link to its `*.test.ts` file, which must exist and hold tests;
 * - a transaction is cited as an explorer link, and must be found, have succeeded and run (or change) a Tredio program.
 *
 *   pnpm claims            check every claim: files, tests and transactions (read-only, keyless; needs network for the transactions)
 *   pnpm claims --offline  skip the transactions
 *   pnpm claims --run      also run every cited TypeScript test file with bun, each from its own package, and fail when one fails
 *                          (the database test files use TEST_DATABASE_URL, or else a throwaway Postgres in Docker, as pnpm judge does;
 *                          with neither, or with --no-docker, they skip and say so; the cited Rust tests run with `pnpm test:programs`)
 *   pnpm claims --write    also write claims.json (the machine-readable list) from JUDGES.md; without it, a claims.json that differs fails
 *
 * SOLANA_CLUSTER picks the cluster (devnet). Reads go through Tredio's read-only relay, then Solana's public endpoint;
 * `--direct` reads only the public endpoint, and HELIUS_API_KEYS or SOLANA_RPC_URLS use those providers (scripts/lib/read-rpc.ts).
 */
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import type { Address, Signature } from "@solana/kit";
import { pdas, UPGRADEABLE_LOADER } from "@tredio/sdk";
import { readRpc } from "./lib/read-rpc";
import { PG_IMAGE, startThrowawayPostgres } from "./lib/throwaway-postgres";

const ROOT = join(import.meta.dir, "..");
const MEMO = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
/** The program metadata program, which holds each program's IDL on chain. */
const PROGRAM_METADATA = "ProgM6JCCvbYkfKqJYHePx4xxSUSqJp7rh8Lyv7nk7S";
const CLUSTER = (process.env.SOLANA_CLUSTER ?? "devnet") as "devnet" | "mainnet";
const args = new Set(process.argv.slice(2));

export interface Claim {
  claim: string;
  /** Repository paths the claim points to (its test files among them). */
  files: string[];
  /** Program tests it cites by name, each with the Rust file that defines it. */
  tests: Array<{ name: string; file: string }>;
  /** TypeScript test files it cites (`pnpm claims --run` runs them). */
  testFiles: string[];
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
  const end = md.indexOf("\n## ", start + 1);
  const rows = md
    .slice(start, end < 0 ? undefined : end)
    .split("\n")
    .filter((l) => l.startsWith("| ") && !l.startsWith("| Claim") && !l.startsWith("| ---"));
  return rows.map((row) => {
    const [claim = "", where = "", how = ""] = row.split(" | ").map((c) => c.replace(/^\| /, "").replace(/ \|$/, "").trim());
    const cells = `${where}\n${how}`;
    const links = [...cells.matchAll(/\]\(([^)#]+)(?:#[^)]*)?\)/g)].map((m) => m[1]!).filter((p) => !/^https?:/.test(p));
    const files = [...new Set(links.map((p) => p.replace(/^\.\//, "")))];
    const tests = [...new Map([...cells.matchAll(/\[`([a-z][a-z0-9_]+)`\]\(\.?\/?([^)#]+\.rs)(?:#[^)]*)?\)/g)].map((m) => [`${m[1]}@${m[2]}`, { name: m[1]!, file: m[2]! }])).values()];
    const testFiles = files.filter((f) => f.endsWith(".test.ts"));
    const transactions = [...new Set([...how.matchAll(/explorer\.solana\.com\/tx\/([1-9A-HJ-NP-Za-km-z]{60,90})/g)].map((m) => m[1]!))];
    const commands = [...new Set([...how.matchAll(/`((?:pnpm|bun|cargo|cd|docker) [^`]+)`/g)].map((m) => m[1]!))];
    const check = how.replace(/\[`?([^\]`]+)`?\]\([^)]*\)/g, "$1").replace(/\s+/g, " ").trim();
    return { claim, files, tests, testFiles, commands, transactions, check };
  });
}

/** Problems with a claim's files and tests, read from the repository alone. */
export function localProblems(c: Claim, root = ROOT): string[] {
  const problems: string[] = [];
  const read = (f: string) => readFileSync(join(root, f), "utf8");
  for (const f of c.files) if (!existsSync(join(root, f))) problems.push(`missing file ${f}`);
  for (const t of c.tests) {
    // The name must be a test the file defines: `#[test]` (other attributes may follow it) right before `fn name(`.
    const defined = existsSync(join(root, t.file)) && new RegExp(`#\\[test\\]\\s*(?:#\\[[^\\]]*\\]\\s*)*(?:pub\\s+)?fn\\s+${t.name}\\s*\\(`).test(read(t.file));
    if (!defined) problems.push(`${t.file} defines no test named ${t.name}`);
  }
  for (const f of c.testFiles) {
    if (/(^|\/)e2e\//.test(f) || f.includes(".live.")) problems.push(`${f} is a live browser spec, not a test pnpm claims can run`);
    else if (existsSync(join(root, f)) && !/\btest\(/.test(read(f))) problems.push(`${f} holds no tests`);
  }
  if (c.tests.length === 0 && c.testFiles.length === 0 && c.transactions.length === 0) problems.push("cites no test and no devnet transaction, only files");
  return problems;
}

/** The package a test file belongs to: the nearest directory above it with a package.json. */
function packageOf(file: string): string {
  let dir = dirname(join(ROOT, file));
  while (dir.startsWith(ROOT) && !existsSync(join(dir, "package.json"))) dir = dirname(dir);
  return dir;
}

/** A backend test file that opens the test database itself, which throws without TEST_DATABASE_URL (as backend/test/run.ts tells them apart). */
const opensDatabase = (source: string) => /\btestDb\(|\bschemaClient\(/.test(source);

/**
 * Runs a test file with bun from its own package. "skip" when it needs a database that is not there: a
 * backend file that opens one, or a file whose every test skipped itself (the Autopilot and indexer
 * suites skip without TEST_DATABASE_URL), since nothing was checked; "fail" with the end of its output.
 */
function runTestFile(file: string, env: Record<string, string | undefined>): { result: "pass" | "skip" | "fail"; ms: number; note?: string; tail?: string } {
  const started = performance.now();
  if (opensDatabase(readFileSync(join(ROOT, file), "utf8")) && !env.TEST_DATABASE_URL) return { result: "skip", ms: 0 };
  const cwd = packageOf(file);
  const p = Bun.spawnSync(["bun", "test", `./${relative(cwd, join(ROOT, file))}`], { cwd, env, stdout: "pipe", stderr: "pipe" });
  const ms = Math.round(performance.now() - started);
  const out = `${p.stdout.toString()}\n${p.stderr.toString()}`.trim();
  if (p.exitCode !== 0) return { result: "fail", ms, tail: out.split("\n").slice(-15).join("\n") };
  const count = (what: string) => Number(new RegExp(`^\\s*(\\d+) ${what}$`, "m").exec(out)?.[1] ?? 0);
  const [pass, skip] = [count("pass"), count("skip")];
  if (pass === 0) return { result: "skip", ms };
  return { result: "pass", ms, ...(skip ? { note: `${skip} skipped` } : {}) };
}

async function main() {
  const claims = parseClaims(readFileSync(join(ROOT, "JUDGES.md"), "utf8"));
  const json = `${JSON.stringify({ source: "JUDGES.md", checkWith: "pnpm claims", cluster: CLUSTER, claims }, null, 2)}\n`;
  const jsonPath = join(ROOT, "claims.json");
  let failed = 0;
  if (args.has("--write")) {
    writeFileSync(jsonPath, json);
    console.log(`wrote claims.json: ${claims.length} claims`);
  } else if (!existsSync(jsonPath) || readFileSync(jsonPath, "utf8") !== json) {
    failed++;
    console.log("FAIL  claims.json is not the list JUDGES.md gives: run pnpm claims --write");
  }
  const rpc = args.has("--offline") ? null : readRpc(CLUSTER);
  const deployment = JSON.parse(readFileSync(join(ROOT, `deployments/${CLUSTER}.json`), "utf8")) as { programs: Record<string, string>; squads?: { program: string } };
  const ours = new Set(Object.values(deployment.programs));
  // Each program's data account under the upgradeable loader (an authority change names it, not the program).
  const programData = await Promise.all([...ours].map((id) => pdas.programData(id as Address)));
  let named = 0;
  for (const c of claims) {
    const problems = localProblems(c);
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
          // A program's IDL is written through the program metadata program, naming the program it describes.
          const idlOfOurs = called.includes(PROGRAM_METADATA) && [...ours].some((id) => keys.includes(id));
          if (!called.some((p) => p !== undefined && ours.has(p)) && !commitment && !changesOurs && !idlOfOurs) problems.push(`transaction ${sig.slice(0, 8)} calls neither Tredio program nor changes one`);
        }
      }
    }
    if (problems.length) failed++;
    named += c.tests.length;
    const evidence = [`${c.files.length} files`, `${c.tests.length} program tests`, `${c.testFiles.length} test files`, `${c.transactions.length} transactions`].join(", ");
    console.log(`${problems.length ? "FAIL" : "ok  "}  ${c.claim}  (${evidence})${problems.length ? `\n        ${problems.join("\n        ")}` : ""}`);
  }
  if (args.has("--run")) {
    const files = [...new Set(claims.flatMap((c) => c.testFiles))].filter((f) => existsSync(join(ROOT, f)) && statSync(join(ROOT, f)).isFile());
    console.log(`\nRunning the ${files.length} TypeScript test files the claims cite (bun test, each from its package)`);
    // The database test files need a Postgres they may truncate: TEST_DATABASE_URL, or else a throwaway one in Docker.
    const env: Record<string, string | undefined> = { ...process.env };
    let stopDb = () => {};
    if (!env.TEST_DATABASE_URL && !args.has("--no-docker")) {
      const pg = startThrowawayPostgres("claims");
      if (pg.url === null) console.log(`no throwaway Postgres (${pg.reason}): database test files skip`);
      else {
        env.TEST_DATABASE_URL = pg.url;
        env.CI = undefined;
        stopDb = pg.stop;
        console.log(`database: a throwaway Postgres in Docker (${PG_IMAGE}) on 127.0.0.1:${pg.port}, removed afterwards`);
      }
    }
    const tally = { pass: 0, skip: 0, fail: 0 };
    for (const f of files) {
      const r = runTestFile(f, env);
      tally[r.result]++;
      const how = r.result === "skip" ? "needs TEST_DATABASE_URL, a Postgres database it may truncate" : `${(r.ms / 1000).toFixed(1)} s${r.note ? `, ${r.note}` : ""}`;
      console.log(`${r.result === "pass" ? "ok  " : r.result === "skip" ? "skip" : "FAIL"}  ${f}  (${how})${r.tail ? `\n${r.tail.replace(/^/gm, "        ")}` : ""}`);
    }
    stopDb();
    if (tally.fail) failed++;
    console.log(`test files: ${tally.pass} passed, ${tally.fail} failed, ${tally.skip} skipped without a database; the ${named} program tests named run with pnpm test:programs`);
  }
  const scope = `${claims.length} claims, each with a test or a devnet transaction${rpc ? "" : " (transactions not read)"}`;
  console.log(failed ? `claims: ${failed} problem${failed === 1 ? "" : "s"} (${scope})` : `claims: all check out: ${scope}${args.has("--run") ? ", and every cited test file that ran passed" : ""}`);
  process.exit(failed ? 1 : 0);
}

if (import.meta.main) await main();
