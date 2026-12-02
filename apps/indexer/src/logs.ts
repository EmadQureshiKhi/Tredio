/**
 * Reads a transaction's log messages the way the runtime wrote them: `Program <id> invoke [n]`
 * opens a frame, `Program <id> success` or `Program <id> failed: ...` closes it, and everything
 * between belongs to the innermost open frame. Anchor's `emit!` writes `Program data: <base64>`
 * in the emitting program's frame, so an event counts only when the frame on top of the stack is
 * a program we follow: data logged by any other program, including one our program calls, is
 * ignored, and so is data another program logs to imitate ours.
 */

export interface LoggedData {
  /** Position of the `Program data:` line in the log messages (stable per transaction). */
  logIndex: number;
  /** The program whose frame logged it. */
  program: string;
  /** Index of the top-level instruction it ran under. */
  ixIndex: number;
  /** The Anchor instruction of the frame (`Program log: Instruction: <Name>`), when logged. */
  instruction: string | null;
  bytes: Uint8Array;
}

export interface ParsedLogs {
  data: LoggedData[];
  /** The runtime cut the logs short (`Log truncated`): later events of the transaction are missing. */
  truncated: boolean;
}

interface Frame {
  program: string;
  ixIndex: number;
  instruction: string | null;
}

const INVOKE = /^Program ([1-9A-HJ-NP-Za-km-z]{32,44}) invoke \[(\d+)\]$/;
const EXIT = /^Program ([1-9A-HJ-NP-Za-km-z]{32,44}) (?:success$|failed)/;
const INSTRUCTION = /^Program log: Instruction: ([A-Za-z0-9_]+)$/;
const DATA = "Program data: ";

/**
 * `topLevelPrograms` lists the program of each top-level instruction, so a frame at depth 1 maps
 * to its instruction even when an instruction before it logged nothing (signature-verify
 * precompiles do not log). Without it, depth-1 frames are numbered in order.
 */
export function parseLogs(logs: readonly string[], followed: ReadonlySet<string>, topLevelPrograms?: readonly string[]): ParsedLogs {
  const stack: Frame[] = [];
  const data: LoggedData[] = [];
  let truncated = false;
  let lastTop = -1;

  const nextTop = (program: string): number => {
    if (topLevelPrograms) {
      for (let i = lastTop + 1; i < topLevelPrograms.length; i++) {
        if (topLevelPrograms[i] === program) return (lastTop = i);
      }
    }
    return ++lastTop;
  };

  logs.forEach((line, logIndex) => {
    const invoke = INVOKE.exec(line);
    if (invoke) {
      const program = invoke[1]!;
      const depth = Number(invoke[2]);
      // A depth-1 invoke starts a new top-level instruction, whatever was left open before it.
      if (depth === 1) stack.length = 0;
      const ixIndex = depth === 1 ? nextTop(program) : (stack[0]?.ixIndex ?? Math.max(lastTop, 0));
      stack.push({ program, ixIndex, instruction: null });
      return;
    }
    const exit = EXIT.exec(line);
    if (exit) {
      // Pop to the frame that exits (a frame that failed may not have logged its own exit).
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i]!.program === exit[1]) {
          stack.length = i;
          break;
        }
      }
      return;
    }
    const top = stack[stack.length - 1];
    if (!top) {
      if (line === "Log truncated") truncated = true;
      return;
    }
    if (line.startsWith(DATA)) {
      if (!followed.has(top.program)) return;
      const bytes = decodeChunks(line.slice(DATA.length));
      if (bytes) data.push({ logIndex, program: top.program, ixIndex: top.ixIndex, instruction: top.instruction, bytes });
      return;
    }
    const ins = top.instruction === null ? INSTRUCTION.exec(line) : null;
    if (ins) {
      top.instruction = ins[1]!;
      return;
    }
    if (line === "Log truncated") truncated = true;
  });
  return { data, truncated };
}

/** `sol_log_data` writes each slice as its own base64 word; the event is their concatenation. */
function decodeChunks(text: string): Uint8Array | null {
  const parts = text.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return null;
  const chunks: Uint8Array[] = [];
  for (const p of parts) {
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(p)) return null;
    chunks.push(new Uint8Array(Buffer.from(p, "base64")));
  }
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}
