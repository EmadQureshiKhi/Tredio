/**
 * Static security checks over the Solana programs. Read-only: it sends nothing and needs no key.
 *
 *   pnpm security
 *
 * - Rules every program must keep (they fail the run): overflow checks in the release profile, no
 *   `unsafe`, no unwrap, expect or panic in program code, a `/// CHECK:` note on every unchecked
 *   account, every `init_if_needed` reviewed (the handler must not trust a fresh account's fields),
 *   and every handler that takes a trading account and a signer authorises that signer.
 * - Clippy's security lints over the program crates, counted per lint (informational: with overflow
 *   checks on, an overflowing operation or an out-of-range index reverts the transaction).
 * - Solana Fender's static analysis, counted per check (informational; triaged in SECURITY.md).
 * - cargo-deny over what the programs run (programs/deny.toml: advisories, sources), and
 *   cargo-audit over both lock files for information, when they are installed.
 * Exits 1 when a rule or cargo-deny fails.
 */
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(import.meta.dir, "..");
const PROGRAMS = join(ROOT, "programs");
const CRATES = ["tredio", "tredio-faucet"];
const SECURITY_LINTS = ["arithmetic_side_effects", "as_conversions", "cast_possible_truncation", "expect_used", "indexing_slicing", "integer_division", "panic", "unwrap_used"];
/** Lints that fail the run: a program must return an error, never abort. */
const FORBIDDEN_LINTS = ["unwrap_used", "expect_used", "panic"];

/**
 * Accounts created on first use. Each handler sets the account's identity fields only when they are
 * still empty, so a second call cannot reset a live account. Reviewed by hand; a new one fails the run.
 */
const INIT_IF_NEEDED: Record<string, string> = {
  "tredio/src/instructions/series.rs:head": "open_series sets the head's fields and requires the previous series to have expired",
  "tredio/src/instructions/series.rs:position": "init_position fills a position only while its account is empty",
  "tredio/src/instructions/book.rs:position": "init_position fills a position only while its account is empty",
  "tredio/src/instructions/perps.rs:market": "execute_perp fills a perp market only while its trend number is 0 (trend numbers start at 1)",
  "tredio/src/instructions/perps.rs:earner": "the surfacer's earner is filled only while it names no surfacer",
  "tredio/src/instructions/coins.rs:earner": "the surfacer's earner is filled only while it names no surfacer",
  "tredio/src/instructions/coins.rs:holding": "a holding is filled only while its account is empty",
  "tredio/src/instructions/admin.rs:operator": "set_operator is the admin's call (has_one = admin); it sets the operator's key and bump whether the account is new or not",
  "tredio/src/instructions/pool.rs:marker":"register_position refuses a marker of the current epoch (AlreadyCounted); one of an earlier epoch is renewed with this position and epoch",
  "tredio-faucet/src/lib.rs:claim": "a claim record counts the day's drips and starts at zero",
  "tredio-faucet/src/lib.rs:destination": "the wallet's associated token account, created by the token program",
};

/**
 * Handlers that take a trading account and a signer (other than the fee payer or the admin) but call
 * neither `authorize` (owner or session) nor `is_owner` (the owner only); each is checked another way.
 */
const OTHER_AUTH: Record<string, string> = {
  open_wallet_account: "creates the signing wallet's own account (its address derives from the wallet), with a sponsor ticket when the sponsor pays the rent",
  owner_call: "verifies the wallet owner's signature or the passkey assertion (owner_execute)",
  owner_call_passkey: "verifies the passkey assertion through the secp256r1 precompile",
  deposit: "anyone may add USDC to an account; the depositor signs the token transfer",
  deposit_outcome: "anyone may return outcome tokens to an account; the holder signs the burn",
  deposit_coins: "anyone may return coins to an account; the holder signs the token transfer",
  deposit_pool: "checks the wallet owner (owner == account.wallet), never a session key",
  set_label: "the admin or the operator signs (admin_or_operator): labels say which accounts the team runs, so the owner does not set them",
};

type Line = { file: string; n: number; text: string };
const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? files(join(dir, f)) : f.endsWith(".rs") ? [join(dir, f)] : []));
/** Program source lines; an inline `#[cfg(test)] mod tests { ... }` ends the deployed code. */
const sources: Line[] = CRATES.flatMap((crate) =>
  files(join(PROGRAMS, crate, "src")).flatMap((path) => {
    const all = readFileSync(path, "utf8").split("\n");
    const cut = all.findIndex((l, i) => /^#\[cfg\(test\)\]/.test(l) && /^mod tests \{/.test(all[i + 1] ?? ""));
    const file = relative(PROGRAMS, path);
    return (cut >= 0 ? all.slice(0, cut) : all).map((text, i) => ({ file, n: i + 1, text }));
  }),
);
const at = (l: Line) => `${l.file}:${l.n}`;
const code = (l: Line) => !l.text.trim().startsWith("//");
const byFile = new Map<string, Line[]>();
for (const l of sources) byFile.set(l.file, [...(byFile.get(l.file) ?? []), l]);

/** A top-level item from its first line to the closing brace at column 0. */
function block(lines: Line[], start: number): Line[] {
  const end = lines.findIndex((l, i) => i > start && l.text === "}");
  return lines.slice(start, end < 0 ? lines.length : end + 1);
}

let failed = false;
const rule = (name: string, offenders: string[], passDetail: string) => {
  failed ||= offenders.length > 0;
  console.log(`  ${offenders.length ? "FAIL" : "ok  "}  ${name.padEnd(56)} ${offenders.length ? offenders.slice(0, 6).join(", ") : passDetail}`);
};

console.log("\nProgram rules");
const profile = readFileSync(join(PROGRAMS, "Cargo.toml"), "utf8");
rule("Release builds check arithmetic overflow", /\[profile\.release\][^[]*overflow-checks\s*=\s*true/.test(profile) ? [] : ["programs/Cargo.toml"], "overflow-checks = true: an overflow reverts");
rule("No unsafe code", sources.filter((l) => code(l) && /\bunsafe\b/.test(l.text)).map(at), `0 in ${sources.length} lines`);

// Every raw account needs a `/// CHECK:` note within the lines above it (attributes may sit between).
const raw = sources.filter((l) => code(l) && /pub \w+: (UncheckedAccount|AccountInfo)<'info>/.test(l.text));
const unnoted = raw.filter((l) => !byFile.get(l.file)!.slice(Math.max(0, l.n - 5), l.n - 1).some((x) => x.text.includes("/// CHECK:")));
rule("Every unchecked account carries a CHECK note", unnoted.map(at), `${raw.length} unchecked accounts, each explained`);

// init_if_needed: the field it creates, found on the next `pub name:` line.
const created: string[] = [];
for (const [file, lines] of byFile)
  lines.forEach((l, i) => {
    if (!code(l) || !/init_if_needed/.test(l.text)) return;
    const field = lines.slice(i, i + 4).map((x) => x.text.match(/pub (\w+):/)?.[1]).find(Boolean);
    created.push(`${file}:${field ?? "?"}`);
  });
rule("Every init_if_needed is reviewed", created.filter((k) => !INIT_IF_NEEDED[k]), `${created.length} uses, each with a first-use guard`);
const stale = Object.keys(INIT_IF_NEEDED).filter((k) => !created.includes(k));
rule("The init_if_needed review names only live uses", stale, "no stale entries");

// Handlers that take a trading account and a signer must authorise the signer.
const structs = new Map<string, Line[]>();
for (const lines of byFile.values())
  lines.forEach((l, i) => {
    const m = l.text.match(/^pub struct (\w+)<'info> \{/);
    if (m && lines.slice(Math.max(0, i - 4), i).some((x) => x.text.includes("#[derive(Accounts)]"))) structs.set(m[1]!, block(lines, i));
  });
const handlers: Array<{ name: string; ctx: string; body: Line[] }> = [];
for (const lines of byFile.values())
  lines.forEach((l, i) => {
    const m = l.text.match(/^pub fn (\w+)(?:<[^>]*>)?\((?:mut )?ctx: Context<(?:'[^,]+, )*(\w+)(?:<[^>]*>)?>/);
    if (m && !l.file?.endsWith("lib.rs")) handlers.push({ name: m[1]!, ctx: m[2]!, body: block(lines, i) });
  });
const needsAuth = handlers.filter((h) => {
  const s = (structs.get(h.ctx) ?? []).map((l) => l.text).join("\n");
  return /pub account: .*TradingAccount/.test(s) && /pub (?!payer|admin)\w+: Signer/.test(s);
});
const unauthorised = needsAuth.filter((h) => !h.body.some((l) => /\.(authorize|is_owner)\(/.test(l.text)) && !OTHER_AUTH[h.name]);
console.log(`        (${needsAuth.map((h) => h.name).join(", ")})`);
rule("Handlers with a trading account and a signer authorise it", unauthorised.map((h) => `${h.name} (${at(h.body[0]!)})`), `${needsAuth.length} handlers: authorize(), is_owner() or a reviewed check`);
rule("The owner-check review names only live handlers", Object.keys(OTHER_AUTH).filter((n) => !needsAuth.some((h) => h.name === n)), "no stale entries");

console.log("\nClippy security lints (program crates)");
const clippy = spawnSync(
  "cargo",
  ["clippy", "--locked", "--quiet", ...CRATES.flatMap((c) => ["-p", c.replace("-", "_")]), "--lib", "--message-format=json", "--", ...SECURITY_LINTS.flatMap((l) => ["-W", `clippy::${l}`])],
  { cwd: PROGRAMS, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
);
const counts = new Map<string, number>();
const forbidden: string[] = [];
for (const line of clippy.stdout.split("\n")) {
  if (!line.startsWith("{")) continue;
  const m = JSON.parse(line) as { reason?: string; message?: { code?: { code?: string }; spans?: Array<{ file_name: string; line_start: number }> } };
  const c = m.reason === "compiler-message" ? m.message?.code?.code : undefined;
  if (!c?.startsWith("clippy::")) continue;
  const lint = c.slice(8);
  counts.set(lint, (counts.get(lint) ?? 0) + 1);
  const span = m.message?.spans?.[0];
  if (FORBIDDEN_LINTS.includes(lint) && span) forbidden.push(`${lint} ${span.file_name}:${span.line_start}`);
}
if (clippy.status !== 0) rule("Clippy ran", [`exit ${clippy.status}: ${clippy.stderr.trim().split("\n").pop()}`], "");
for (const lint of SECURITY_LINTS) console.log(`  ${String(counts.get(lint) ?? 0).padStart(5)}  ${lint}`);
rule("No unwrap, expect or panic in program code", forbidden, "every failure returns an error");

// Solana Fender, an open-source static analyser for Anchor programs, for information: its findings
// are triaged in SECURITY.md (the arithmetic it flags is checked by the release profile, and the
// handlers it calls unauthorised are permissionless cranks by design).
console.log("\nStatic analyser (solana_fender)");
for (const crate of CRATES) {
  const fender = spawnSync("solana_fender", ["-p", crate], { cwd: PROGRAMS, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (fender.error) {
    console.log(`  skip  ${"solana_fender".padEnd(56)} not installed: cargo install --locked solana_fender`);
    break;
  }
  const found = [...fender.stdout.matchAll(/^❌ (.+?): (\d+) issues? found/gm)].map((m) => `${m[1]} ${m[2]}`);
  console.log(`  info  ${crate.padEnd(56)} ${found.length ? found.join(", ") : "no findings"}`);
}

console.log("\nDependencies");
const cargo = (args: string[], cwd = PROGRAMS) => spawnSync("cargo", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const missing = (r: ReturnType<typeof cargo>) => Boolean(r.error) || /no such command/.test(r.stderr);
const deny = cargo(["deny", "check", "advisories", "bans", "sources"]);
if (missing(deny)) console.log(`  skip  ${"cargo deny".padEnd(56)} not installed: cargo install --locked cargo-deny`);
else {
  const summary = `${deny.stdout}\n${deny.stderr}`.split("\n").map((l) => l.trim()).filter((l) => /^(advisories|bans|sources) /.test(l)).pop() ?? `exit ${deny.status}`;
  rule("cargo deny (program dependencies)", deny.status === 0 ? [] : [summary], summary);
}
for (const [name, cwd] of [["programs", PROGRAMS], ["program tests", join(PROGRAMS, "tests")]] as const) {
  const audit = cargo(["audit", "--json"], cwd);
  if (missing(audit)) {
    console.log(`  skip  ${"cargo audit".padEnd(56)} not installed: cargo install --locked cargo-audit`);
    break;
  }
  type Finding = { kind?: string; advisory: { id: string; package: string } | null; package?: { name: string; version: string } };
  const r = JSON.parse(audit.stdout) as { lockfile: { "dependency-count": number }; vulnerabilities: { list: Finding[] }; warnings: Record<string, Finding[]> };
  // A yanked crate has no advisory: it is named by its package and version.
  const ids = [...r.vulnerabilities.list, ...Object.values(r.warnings).flat()].map((v) => (v.advisory ? `${v.advisory.id} ${v.advisory.package}` : `${v.kind ?? "warning"} ${v.package?.name ?? "?"} ${v.package?.version ?? ""}`.trim()));
  console.log(`  info  ${`cargo audit (${name} lock file)`.padEnd(56)} ${r.lockfile["dependency-count"]} crates; ${ids.length ? [...new Set(ids)].join(", ") : "no advisories"}`);
}

console.log(failed ? "\nsecurity: a check failed" : "\nsecurity: every rule holds");
process.exit(failed ? 1 : 0);
