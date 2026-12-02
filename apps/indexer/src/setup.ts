import { type Config, loadConfig } from "./config";
import { connect, lockSchema, migrate, type Sql } from "./db";
import { deploymentsPath, type FollowedProgram, followedPrograms, loadDeployment } from "./deployments";
import { createLog, type Log, redactor } from "./log";

export interface Runtime {
  cfg: Config;
  log: Log;
  redact: (text: string) => string;
  sql: Sql;
  programs: FollowedProgram[];
  release: () => Promise<void>;
}

/**
 * Configuration, deployment, database (migrated) and the schema lock, shared by the indexer and
 * the resync command. Fails when another process holds the lock, or the schema holds another
 * layout or another cluster's data.
 */
export async function setup(env: Record<string, string | undefined> = process.env): Promise<Runtime> {
  const cfg = loadConfig(env);
  const redact = redactor(cfg.heliusKeys);
  const log = createLog(cfg.LOG_LEVEL, redact);
  const deployment = loadDeployment(cfg.DEPLOYMENTS_FILE ?? deploymentsPath(cfg.SOLANA_CLUSTER));
  if (deployment.cluster !== cfg.SOLANA_CLUSTER) throw new Error(`the deployments file is for ${deployment.cluster}, SOLANA_CLUSTER is ${cfg.SOLANA_CLUSTER}`);
  const sql = connect(cfg.DATABASE_URL, cfg.INDEXER_SCHEMA);
  try {
    // The lock comes first, so two processes never run the migrations at once.
    const release = await lockSchema(sql, cfg.INDEXER_SCHEMA);
    if (!release) throw new Error(`another indexer process holds schema "${cfg.INDEXER_SCHEMA}"; stop it first`);
    try {
      await migrate(sql, cfg.INDEXER_SCHEMA, cfg.SOLANA_CLUSTER);
    } catch (e) {
      await release();
      throw e;
    }
    return { cfg, log, redact, sql, programs: followedPrograms(deployment), release };
  } catch (e) {
    await sql.end({ timeout: 5 });
    throw e;
  }
}
