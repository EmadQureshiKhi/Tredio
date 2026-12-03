import { spawnSync } from "node:child_process";
import { join } from "node:path";

/**
 * After a live run: label every account the browser tests used as a demo account, so the public
 * site tags them (the program's set_label, signed by the admin). Runs only with E2E_LABEL_KEYPAIR,
 * the admin's keypair file; without it the accounts stay as they are.
 */
export default function labelTestAccounts() {
  const admin = process.env.E2E_LABEL_KEYPAIR;
  if (!admin) return;
  const r = spawnSync("bun", [join(__dirname, "../../scripts/label-demo.ts"), "set", "--e2e"], { env: { ...process.env, ADMIN_KEYPAIR: admin }, encoding: "utf8" });
  process.stdout.write(r.stdout ?? "");
  if (r.status !== 0) console.warn(`labelling the test accounts failed: ${(r.stderr ?? "").slice(-400)}`);
}
