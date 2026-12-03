import { puzzleWorkerSource } from "@tredio/sdk/puzzle";

/**
 * The sign-up puzzle's Web Workers: `size` of them, each taking the next sub-puzzle as it finishes
 * one, until every sub-puzzle has a nonce. Each runs the SDK's self-contained solver from a blob
 * URL, so no bundler has to understand a worker entry point.
 */
export async function solveWithWorkers(
  job: { salt: Uint8Array; account: Uint8Array; bits: number; count: number; size: number; signal?: AbortSignal },
  done: (index: number, nonce: number | null) => void,
): Promise<void> {
  const url = URL.createObjectURL(new Blob([puzzleWorkerSource()], { type: "text/javascript" }));
  const workers = Array.from({ length: job.size }, () => new Worker(url));
  try {
    await new Promise<void>((resolve, reject) => {
      let next = 0;
      let solved = 0;
      job.signal?.addEventListener("abort", () => reject(job.signal?.reason ?? new Error("cancelled")), { once: true });
      const give = (w: Worker) => {
        if (next < job.count) w.postMessage({ salt: job.salt, account: job.account, index: next++, bits: job.bits });
      };
      for (const w of workers) {
        w.onmessage = (e: MessageEvent<{ index: number; nonce: number | null }>) => {
          try {
            done(e.data.index, e.data.nonce);
          } catch (err) {
            reject(err);
            return;
          }
          if (++solved === job.count) resolve();
          else give(w);
        };
        w.onerror = (e) => reject(new Error(e.message || "the sign-up check stopped"));
        give(w);
      }
    });
  } finally {
    for (const w of workers) w.terminate();
    URL.revokeObjectURL(url);
  }
}
