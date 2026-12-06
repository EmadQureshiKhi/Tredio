/**
 * Every read-only check in one command, for a reviewer or a judging agent: no key, no database, no
 * transaction. Each check prints a pass or fail line with its time, a summary table closes the run,
 * and the working tree is left exactly as it was.
 *
 *   pnpm judge            devnet chain checks, the enclave's attestation, a one-hour index audit, the
 *                         newest report recomputed from the published readings, then every
 *                         TypeScript package's tests, typecheck and lint
 *   pnpm judge --quick    the four network checks only (no tests, typecheck or lint)
 *   pnpm judge --direct   the network checks read only Solana's public endpoint (slower)
 *
 * Database: without TEST_DATABASE_URL, the TypeScript tests get a throwaway Postgres in Docker (the
 * official postgres:16-alpine image, pulled once, its data in memory, removed after the step), so the
 * database tests run too; with no Docker, or with --no-docker, they skip with a notice.
 *
 * Network: the chain checks, the enclave check and the audit read Solana devnet through Tredio's
 * read-only relay (the API's POST /v1/rpc, which reads through the API's own keys and carries the
 * bytes; every signature and hash is still checked here), with Solana's public endpoint for anything
 * the relay declines or while it is down (scripts/lib/read-rpc.ts). `--direct` skips the relay, so
 * nothing depends on a Tredio server; HELIUS_API_KEYS and SOLANA_RPC_URLS (comma-separated) use
 * those providers instead. The chain and enclave checks also ask the enclave signer for a fresh
 * attestation and fetch Google's published signing keys. Tests, typecheck and lint need no network
 * once `pnpm install` has run. Database tests run only when TEST_DATABASE_URL is set and are skipped
 * with a notice otherwise (CI is unset for that step, so a sandbox that sets it still runs the rest).
 *
 * The tree: `git status --porcelain --ignored` and the fingerprints of the compilers' caches are
 * recorded before the first check and compared after the last; any difference fails the run and is
 * listed. Typecheck writes no build info (`--incremental false`) and generates the app's route types
 * into `.next-check` (which the app's tsconfig includes), removed afterwards with `next-env.d.ts`
 * put back as it was. Full logs go to a temporary directory outside the repository.
 * Exits 1 when any check fails or the tree changed.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rpcRoute } from "./lib/read-rpc";

const ROOT = join(import.meta.dir, "..");
const QUICK = process.argv.includes("--quick");
/** No throwaway Postgres: without TEST_DATABASE_URL the database tests skip. */
const NO_DOCKER = process.argv.includes("--no-docker");
const PG_IMAGE = "postgres:16-alpine";
/** The network checks read only Solana's public endpoint; each check gets the same flag. */
const DIRECT = process.argv.includes("--direct") ? ["--direct"] : [];
const RPC = rpcRoute("devnet");
const STEP_TIMEOUT_MS = 20 * 60_000;
const LOGS = mkdtempSync(join(tmpdir(), "tredio-judge-"));

interface Step {
  name: string;
  cmd: string[];
  /** What the step reaches over the network, or null for none. */
  network: string | null;
  /** Show the step's own output as it runs (short, readable checks), else only its tail on failure. */
  stream: boolean;
  env?: Record<string, string | undefined>;
  /** Sets the tree up for the step and returns what puts it back. */
  around?: () => () => void;
  /** One line about what the output says (counts). */
  detail(out: string): string;
}

const DEVNET = RPC.relay ? "Solana devnet through Tredio's read-only relay, else its public endpoint" : RPC.heliusKeys.length || RPC.extraUrls.length ? "Solana devnet RPC" : "Solana devnet's public endpoint";
/** The network checks print no line of their own about RPC: the run says it once. */
const NETWORK_ENV = { TREDIO_RPC_QUIET: "1" };
const rows = (out: string) => {
  const ok = out.match(/^\s+ok\s/gm)?.length ?? 0;
  const failed = out.match(/^\s+FAIL\s/gm)?.length ?? 0;
  return `${ok} ok, ${failed} failed`;
};
const sum = (out: string, re: RegExp, group = 1) => [...out.matchAll(re)].reduce((a, m) => a + Number(m[group]), 0);
const done = (out: string, script: string) => new Set([...out.matchAll(new RegExp(`^(\\S+) ${script}: Done`, "gm"))].map((m) => m[1])).size;

// --- the workspace ---------------------------------------------------------------------------------

/** The workspace's package directories, from pnpm-workspace.yaml (entries like `apps/*` or `backend`). */
function workspaceDirs(): string[] {
  const globs = readFileSync(join(ROOT, "pnpm-workspace.yaml"), "utf8")
    .split("\n")
    .map((l) => l.match(/^\s*-\s*["']?([^"'#]+?)["']?\s*$/)?.[1])
    .filter((g): g is string => !!g);
  return globs.flatMap((g) => {
    if (!g.endsWith("/*")) return [join(ROOT, g)];
    const base = join(ROOT, g.slice(0, -2));
    return existsSync(base) ? readdirSync(base).map((d) => join(base, d)) : [];
  }).filter((d) => existsSync(join(d, "package.json")));
}
const scriptOf = (dir: string, name: string): string => (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { scripts?: Record<string, string> }).scripts?.[name] ?? "";

/** The compilers' caches the tree check fingerprints, wherever they already exist (ignored by git, so `git status` cannot see a change inside them). */
function cacheFingerprints(): Map<string, string> {
  const out = new Map<string, string>();
  for (const dir of workspaceDirs()) {
    for (const f of ["tsconfig.tsbuildinfo", "next-env.d.ts"]) {
      const p = join(dir, f);
      out.set(p.slice(ROOT.length + 1), existsSync(p) ? createHash("sha256").update(readFileSync(p)).digest("hex").slice(0, 16) : "absent");
    }
  }
  return out;
}

/** `git status` with ignored files, sorted; null outside a git checkout. */
function gitStatus(): string[] | null {
  const r = Bun.spawnSync(["git", "--no-optional-locks", "status", "--porcelain", "--ignored"], { cwd: ROOT });
  if (r.exitCode !== 0) return null;
  return r.stdout.toString().split("\n").filter(Boolean).sort();
}

/**
 * Typecheck as `pnpm typecheck` runs it, but leaving nothing behind: no build info, and the route
 * types `next typegen` writes go to `.next-check` (set aside first if it exists, then removed and put
 * back), with each `next-env.d.ts` it rewrites restored byte for byte, times included.
 */
function hermeticTypecheck(): () => void {
  const saved = workspaceDirs()
    .filter((dir) => scriptOf(dir, "typecheck").includes("next typegen"))
    .map((dir) => {
      const env = join(dir, "next-env.d.ts");
      const scratch = join(dir, ".next-check");
      const aside = existsSync(scratch) ? `${scratch}.judge-${process.pid}` : null;
      if (aside) renameSync(scratch, aside);
      const before = existsSync(env) ? { bytes: readFileSync(env), stat: statSync(env) } : null;
      return { env, scratch, aside, before };
    });
  let undone = false;
  // Once only: a signal and the step's own end may both ask.
  return () => {
    if (undone) return;
    undone = true;
    for (const s of saved) {
      rmSync(s.scratch, { recursive: true, force: true });
      if (s.aside) renameSync(s.aside, s.scratch);
      if (s.before) {
        writeFileSync(s.env, s.before.bytes);
        utimesSync(s.env, s.before.stat.atime, s.before.stat.mtime);
      } else rmSync(s.env, { force: true });
    }
  };
}

/**
 * A throwaway Postgres for the database tests when none is given: a container from the official
 * image with its data in memory, on a local port, removed when the step ends (or the run is stopped).
 * Null when TEST_DATABASE_URL is set, Docker is not running, or --no-docker was passed.
 */
function throwawayPostgres(step: Step): (() => void) | null {
  if (process.env.TEST_DATABASE_URL || NO_DOCKER) return null;
  if (Bun.spawnSync(["docker", "info"], { stdout: "ignore", stderr: "ignore" }).exitCode !== 0) return null;
  const name = `tredio-judge-pg-${process.pid}`;
  const started = Bun.spawnSync(
    ["docker", "run", "-d", "--rm", "--name", name, "-e", "POSTGRES_USER=judge", "-e", "POSTGRES_PASSWORD=judge", "-e", "POSTGRES_DB=judge", "-p", "127.0.0.1::5432", "--tmpfs", "/var/lib/postgresql/data", PG_IMAGE],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (started.exitCode !== 0) {
    console.log(`      no throwaway Postgres (${started.stderr.toString().trim().split("\n").at(-1)}): database tests skip`);
    return null;
  }
  const stop = () => void Bun.spawnSync(["docker", "rm", "-f", name], { stdout: "ignore", stderr: "ignore" });
  const port = Bun.spawnSync(["docker", "port", name, "5432/tcp"], { stdout: "pipe" }).stdout.toString().trim().split("\n")[0]?.split(":").at(-1);
  // Ready once it answers on its network port (the image restarts the server once after its first setup).
  for (let i = 0; i < 60; i++) {
    if (Bun.spawnSync(["docker", "exec", name, "pg_isready", "-h", "127.0.0.1", "-U", "judge", "-d", "judge"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0) {
      step.env = { ...step.env, TEST_DATABASE_URL: `postgres://judge:judge@127.0.0.1:${port}/judge`, CI: undefined };
      console.log(`      database: a throwaway Postgres in Docker (${PG_IMAGE}) on 127.0.0.1:${port}, removed after this step`);
      return stop;
    }
    Bun.sleepSync(1_000);
  }
  stop();
  console.log("      the throwaway Postgres did not start in 60 s: database tests skip");
  return null;
}

// --- the checks ------------------------------------------------------------------------------------

const steps: Step[] = [
  {
    name: "Devnet chain checks",
    cmd: ["bun", "scripts/verify.ts", "--chain-only", ...DIRECT],
    network: `${DEVNET}, the enclave signer, Google's attestation keys`,
    stream: true,
    env: NETWORK_ENV,
    detail: rows,
  },
  {
    name: "Enclave attestation",
    cmd: ["bun", "scripts/verify-enclave.ts", ...DIRECT],
    network: `the enclave signer, Google's attestation keys, ${DEVNET}`,
    stream: true,
    env: NETWORK_ENV,
    detail: rows,
  },
  {
    name: "Index audit (last hour)",
    cmd: ["bun", "scripts/audit-index.ts", "--hours", "1", ...DIRECT],
    network: DEVNET,
    stream: true,
    env: NETWORK_ENV,
    detail: (out) => out.match(/\d+ reports \(\d+ index updates\) and \d+ listings/)?.[0] ?? (out.trim().split("\n").at(-1) ?? ""),
  },
  {
    name: "Index recompute (newest report)",
    cmd: ["bun", "scripts/recompute-index.ts", ...DIRECT],
    network: `${DEVNET}, Tredio's API (the published readings)`,
    stream: true,
    env: NETWORK_ENV,
    detail: (out) => out.match(/(?:all \d+ indexes|the one index) of the newest report[^\n]*/)?.[0] ?? (out.trim().split("\n").at(-1) ?? ""),
  },
];
if (!QUICK) {
  steps.push(
    {
      name: "TypeScript tests",
      cmd: ["pnpm", "test"],
      // Docker Hub, once, for the Postgres image of the throwaway database (none with TEST_DATABASE_URL or --no-docker).
      network: process.env.TEST_DATABASE_URL || NO_DOCKER ? null : `Docker Hub for ${PG_IMAGE} if not pulled yet (the throwaway database)`,
      stream: false,
      // Without a database the database tests skip; the backend's runner would refuse to skip them under CI.
      env: process.env.TEST_DATABASE_URL ? {} : { CI: undefined },
      around() {
        return throwawayPostgres(this) ?? (() => {});
      },
      detail: (out) => {
        const tests = sum(out, /Ran (\d+) tests? across \d+ files?/g);
        const files = sum(out, /Ran \d+ tests? across (\d+) files?/g);
        const skipped = sum(out, /^\S+ test:\s+(\d+) skip$/gm);
        const backend = out.match(/SKIPPED (\d+) of \d+ backend test files/)?.[1];
        const db = process.env.TEST_DATABASE_URL ? "" : backend ? " (no database: no TEST_DATABASE_URL or Docker)" : " (database tests on a throwaway Postgres)";
        return `${tests} tests in ${files} files${skipped ? `, ${skipped} skipped` : ""}${backend ? `, ${backend} backend database files skipped` : ""}${db}`;
      },
    },
    {
      name: "Typecheck",
      // Every package's typecheck script ends in tsc, so the flag reaches each compiler; then the scripts (scripts/tsconfig.json).
      cmd: ["sh", "-c", "pnpm -r --if-present run typecheck --incremental false && pnpm exec tsc -p scripts"],
      network: null,
      stream: false,
      env: { NEXT_DIST_DIR: ".next-check" },
      around: hermeticTypecheck,
      detail: (out) => `${done(out, "typecheck")} packages and scripts/`,
    },
    {
      name: "Lint",
      cmd: ["pnpm", "-r", "--if-present", "run", "lint"],
      network: null,
      stream: false,
      detail: (out) => `${done(out, "lint")} packages`,
    },
  );
}

// --- running them ----------------------------------------------------------------------------------

interface Result {
  step: Step;
  ok: boolean;
  seconds: number;
  detail: string;
  log: string;
}

const indent = (text: string) => text.replace(/^(?=.)/gm, "    ");

// What puts the tree back after the running step, also when the run is stopped part way (Ctrl-C, a
// sandbox's timeout, a closed terminal): the step's process is stopped first, so it cannot write
// after the tree is put back.
let undoing: (() => void) | null = null;
let child: { kill(): void; exited: Promise<number> } | null = null;
for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const) {
  process.on(signal, async () => {
    child?.kill();
    if (child) await Promise.race([child.exited, new Promise((r) => setTimeout(r, 5_000))]);
    undoing?.();
    process.exit(code);
  });
}

async function run(step: Step, n: number): Promise<Result> {
  console.log(`\n[${n}/${steps.length}] ${step.name}: ${step.cmd.join(" ")}`);
  console.log(`      network: ${step.network ?? "none"}`);
  const undo = step.around?.() ?? null;
  undoing = undo;
  const started = performance.now();
  let out = "";
  let timedOut = false;
  try {
    const env: Record<string, string | undefined> = { ...process.env, ...step.env };
    for (const [k, v] of Object.entries(step.env ?? {})) if (v === undefined) delete env[k];
    // `pnpm -s judge` sets a silent log level, which would hide a nested `pnpm -r` run's whole output.
    delete env.npm_config_loglevel;
    let proc: ReturnType<typeof Bun.spawn<"ignore", "pipe", "pipe">>;
    try {
      proc = Bun.spawn(step.cmd, { cwd: ROOT, env, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    } catch (e) {
      const detail = `could not run ${step.cmd[0]}: ${(e as Error).message}`;
      console.log(`  FAIL  ${step.name}  0.0 s  ${detail}`);
      return { step, ok: false, seconds: 0, detail, log: "" };
    }
    child = proc;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill();
    }, STEP_TIMEOUT_MS);
    const pump = async (stream: ReadableStream<Uint8Array>) => {
      const decoder = new TextDecoder();
      for await (const chunk of stream) {
        const text = decoder.decode(chunk, { stream: true });
        out += text;
        if (step.stream) process.stdout.write(indent(text));
      }
    };
    await Promise.all([pump(proc.stdout), pump(proc.stderr)]);
    const code = await proc.exited;
    clearTimeout(timer);
    const seconds = (performance.now() - started) / 1000;
    const log = join(LOGS, `${n}-${step.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/-$/, "")}.log`);
    writeFileSync(log, out);
    const ok = code === 0 && !timedOut;
    const detail = timedOut ? `timed out after ${STEP_TIMEOUT_MS / 60_000} minutes` : step.detail(out);
    if (!ok && !step.stream) console.log(indent(out.trim().split("\n").slice(-40).join("\n")));
    console.log(`  ${ok ? "PASS" : "FAIL"}  ${step.name}  ${seconds.toFixed(1)} s  ${detail}`);
    return { step, ok, seconds, detail, log };
  } finally {
    child = null;
    undoing = null;
    undo?.();
  }
}

const t0 = performance.now();
console.log(`Tredio judge: read-only checks against devnet, no keys${QUICK ? " (quick: network checks only)" : ""}`);
console.log(RPC.note);
const statusBefore = gitStatus();
const cachesBefore = cacheFingerprints();
console.log(statusBefore ? `Working tree: recorded (${statusBefore.length} git status entries, ignored files included)` : "Working tree: not a git checkout, so it cannot be compared");

const results: Result[] = [];
for (const [i, step] of steps.entries()) results.push(await run(step, i + 1));

// The tree as it was?
const statusAfter = gitStatus();
const cachesAfter = cacheFingerprints();
const changed: string[] = [];
if (statusBefore && statusAfter) {
  const before = new Set(statusBefore);
  const after = new Set(statusAfter);
  for (const l of statusAfter) if (!before.has(l)) changed.push(`+ ${l}`);
  for (const l of statusBefore) if (!after.has(l)) changed.push(`- ${l}`);
}
for (const [path, print] of cachesAfter) if (cachesBefore.get(path) !== print) changed.push(`~ ${path} (${cachesBefore.get(path) ?? "absent"} -> ${print})`);
const treeOk = changed.length === 0;

const total = (performance.now() - t0) / 1000;
const w = Math.max(...results.map((r) => r.step.name.length), "Working tree".length);
console.log("\nSummary");
console.log(`  ${"#".padEnd(2)} ${"Check".padEnd(w)}  Result  Seconds  ${"Network".padEnd(9)}  Detail`);
for (const [i, r] of results.entries()) {
  console.log(`  ${String(i + 1).padEnd(2)} ${r.step.name.padEnd(w)}  ${(r.ok ? "pass" : "FAIL").padEnd(6)}  ${r.seconds.toFixed(1).padStart(7)}  ${(r.step.network ? "yes" : "no").padEnd(9)}  ${r.detail}`);
}
// Outside a git checkout only the compiler caches can be compared, so the tree is not called clean.
const treeWord = !treeOk ? "FAIL" : statusBefore ? "clean" : "n/a";
const treeDetail = !treeOk ? `${changed.length} change(s)` : statusBefore ? "git status and compiler caches as before" : "not a git checkout: only the compiler caches were compared, and they are as before";
console.log(`  ${"".padEnd(2)} ${"Working tree".padEnd(w)}  ${treeWord.padEnd(6)}  ${"".padStart(7)}  ${"no".padEnd(9)}  ${treeDetail}`);
if (!treeOk) {
  console.log("\nThe run changed the working tree (+ appeared, - went away, ~ changed):");
  for (const c of changed) console.log(`    ${c}`);
}
const failed = results.filter((r) => !r.ok);
console.log(`\nFull logs: ${LOGS}`);
console.log(
  failed.length === 0 && treeOk
    ? `judge: all ${results.length} checks passed in ${total.toFixed(1)} s, ${statusBefore ? "and the working tree is as it was" : "outside a git checkout (only the compiler caches were compared, and they are as before)"}`
    : `judge: ${failed.length ? `${failed.length} of ${results.length} checks failed (${failed.map((r) => r.step.name).join(", ")})` : `all ${results.length} checks passed`}${treeOk ? "" : ", and the working tree changed"} in ${total.toFixed(1)} s`,
);
process.exit(failed.length === 0 && treeOk ? 0 : 1);
