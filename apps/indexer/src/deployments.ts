import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

const Address = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/, "a base58 address");

const Deployment = z.object({
  cluster: z.enum(["devnet", "mainnet"]),
  programs: z.object({ tredio: Address, faucet: Address.optional() }),
});

export type Deployment = z.infer<typeof Deployment>;

/** The programs this indexer follows: their role in the product and their address. */
export type ProgramName = "tredio" | "faucet";
export interface FollowedProgram {
  name: ProgramName;
  id: string;
}

export function deploymentsPath(cluster: string): string {
  return join(import.meta.dir, "..", "..", "..", "deployments", `${cluster}.json`);
}

export function loadDeployment(path: string): Deployment {
  const parsed = Deployment.safeParse(JSON.parse(readFileSync(path, "utf8")));
  if (!parsed.success) throw new Error(`${path}: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  return parsed.data;
}

/** The tredio program first (the faucet's drips never depend on it). */
export function followedPrograms(d: Deployment): FollowedProgram[] {
  return [{ name: "tredio", id: d.programs.tredio }, ...(d.programs.faucet ? [{ name: "faucet" as const, id: d.programs.faucet }] : [])];
}
