/**
 * A throwaway Postgres for the database tests when none is given (`pnpm judge`, `pnpm claims --run`): a
 * container from the official image with its data in memory, on a local port, removed by `stop` (and when
 * the process exits). Null, with the reason, when Docker is not running or the container did not start.
 */
export const PG_IMAGE = "postgres:16-alpine";

export type ThrowawayPostgres = { url: string; port: string; stop: () => void } | { url: null; reason: string };

export function startThrowawayPostgres(label: string): ThrowawayPostgres {
  if (Bun.spawnSync(["docker", "info"], { stdout: "ignore", stderr: "ignore" }).exitCode !== 0) return { url: null, reason: "Docker is not running" };
  const name = `tredio-${label}-pg-${process.pid}`;
  const started = Bun.spawnSync(
    ["docker", "run", "-d", "--rm", "--name", name, "-e", "POSTGRES_USER=judge", "-e", "POSTGRES_PASSWORD=judge", "-e", "POSTGRES_DB=judge", "-p", "127.0.0.1::5432", "--tmpfs", "/var/lib/postgresql/data", PG_IMAGE],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (started.exitCode !== 0) return { url: null, reason: started.stderr.toString().trim().split("\n").at(-1) ?? "docker run failed" };
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    Bun.spawnSync(["docker", "rm", "-f", name], { stdout: "ignore", stderr: "ignore" });
  };
  process.once("exit", stop);
  const port = Bun.spawnSync(["docker", "port", name, "5432/tcp"], { stdout: "pipe" }).stdout.toString().trim().split("\n")[0]?.split(":").at(-1) ?? "";
  // Ready once it answers on its network port (the image restarts the server once after its first setup).
  for (let i = 0; i < 60; i++) {
    if (Bun.spawnSync(["docker", "exec", name, "pg_isready", "-h", "127.0.0.1", "-U", "judge", "-d", "judge"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0) {
      return { url: `postgres://judge:judge@127.0.0.1:${port}/judge`, port, stop };
    }
    Bun.sleepSync(1_000);
  }
  stop();
  return { url: null, reason: "it did not start in 60 s" };
}
