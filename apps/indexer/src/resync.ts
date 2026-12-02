/**
 * Rebuilds the derived tables. Stop the indexer first: this takes the same schema lock.
 *
 *   bun run resync              rebuild every derived table from `events` (nothing is fetched)
 *   bun run resync --refetch    also clear `events` and the cursors: the next start reads the
 *                               programs' history again (from START_SLOT or START_SIGNATURE)
 */
import { errorText } from "./log";
import { setup } from "./setup";
import { rebuild, truncateDerived } from "./store";

export async function resync(args: string[], env: Record<string, string | undefined> = process.env): Promise<void> {
  const rt = await setup(env);
  try {
    if (args.includes("--refetch")) {
      await rt.sql.begin(async (tx) => {
        await truncateDerived(tx);
        await tx`truncate events, cursor`;
      });
      rt.log.info("cleared events, cursors and derived tables; the next start reads the history again");
      return;
    }
    const stats = await rebuild(rt.sql, rt.log);
    rt.log.info("rebuilt derived tables", stats);
  } finally {
    await rt.release();
    await rt.sql.end({ timeout: 5 });
  }
}

if (import.meta.main) {
  try {
    await resync(process.argv.slice(2));
  } catch (e) {
    console.error(errorText(e));
    process.exit(1);
  }
}
