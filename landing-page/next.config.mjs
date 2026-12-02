import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// The security and source pages name the programs, the oracle's signers and the reproducible build
// hashes. They come from the repository's deployment record at build time, so the site never carries
// a second copy that could drift from it.
const here = dirname(fileURLToPath(import.meta.url));
const cluster = process.env.NEXT_PUBLIC_SOLANA_CLUSTER ?? "devnet";
const record = join(here, "..", "deployments", `${cluster}.json`);
const deployment = existsSync(record) ? JSON.parse(readFileSync(record, "utf8")) : null;
const picked = deployment && {
  cluster,
  programs: deployment.programs,
  accounts: { registry: deployment.accounts?.registry, vault: deployment.accounts?.vault, usdcMint: deployment.accounts?.usdcMint },
  oracle: deployment.oracle,
  builds: deployment.builds,
};

/** @type {import('next').NextConfig} */
const nextConfig = {
  // A second build (a check beside the running site) writes its own directory.
  distDir: process.env.NEXT_DIST_DIR ?? ".next",
  env: { TREDIO_DEPLOYMENT: picked ? JSON.stringify(picked) : "" },
};

export default nextConfig;
