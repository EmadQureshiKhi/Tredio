import { describe, expect, test } from "bun:test";
import { parseLogs } from "../src/logs";
import { b64, COMPUTE_BUDGET, ED25519, ev, IMPOSTOR, TOKEN, TREDIO } from "./fixtures";

const followed = new Set([TREDIO]);
const data = (n: number) => `Program data: ${b64(new Uint8Array(12).fill(n))}`;

describe("the invoke stack", () => {
  test("data counts only in a followed program's own frame", () => {
    const logs = [
      `Program ${COMPUTE_BUDGET} invoke [1]`,
      `Program ${COMPUTE_BUDGET} success`,
      `Program ${TREDIO} invoke [1]`,
      "Program log: Instruction: Deposit",
      `Program ${TOKEN} invoke [2]`,
      "Program log: Instruction: Transfer",
      data(1),
      `Program ${TOKEN} success`,
      `Program ${IMPOSTOR} invoke [2]`,
      data(2),
      `Program ${IMPOSTOR} success`,
      data(3),
      `Program ${TREDIO} consumed 11327 of 399700 compute units`,
      `Program ${TREDIO} success`,
      `Program ${IMPOSTOR} invoke [1]`,
      data(4),
      `Program ${IMPOSTOR} success`,
    ];
    const r = parseLogs(logs, followed, [COMPUTE_BUDGET, TREDIO, IMPOSTOR]);
    expect(r.truncated).toBe(false);
    expect(r.data.map((d) => ({ ...d, bytes: d.bytes[0] }))).toEqual([{ logIndex: 11, program: TREDIO, ixIndex: 1, instruction: "Deposit", bytes: 3 }]);
  });

  test("a followed program called by another one still counts, under the caller's instruction", () => {
    const logs = [`Program ${IMPOSTOR} invoke [1]`, "Program log: Instruction: Route", `Program ${TREDIO} invoke [2]`, "Program log: Instruction: Place", data(5), `Program ${TREDIO} success`, `Program ${IMPOSTOR} success`];
    const r = parseLogs(logs, followed, [IMPOSTOR]);
    expect(r.data).toHaveLength(1);
    expect(r.data[0]).toMatchObject({ logIndex: 4, ixIndex: 0, instruction: "Place" });
  });

  test("a precompile that logs nothing keeps instruction indexes right", () => {
    const logs = [`Program ${COMPUTE_BUDGET} invoke [1]`, `Program ${COMPUTE_BUDGET} success`, `Program ${TREDIO} invoke [1]`, "Program log: Instruction: SubmitReport", data(6), `Program ${TREDIO} success`];
    expect(parseLogs(logs, followed, [COMPUTE_BUDGET, ED25519, TREDIO]).data[0]!.ixIndex).toBe(2);
    // Without the instruction list, frames are numbered in order.
    expect(parseLogs(logs, followed).data[0]!.ixIndex).toBe(1);
  });

  test("the first instruction line names the frame; a later one does not rename it", () => {
    const logs = [`Program ${TREDIO} invoke [1]`, "Program log: Instruction: Place", "Program log: Instruction: Fake", data(7), `Program ${TREDIO} success`];
    expect(parseLogs(logs, followed).data[0]!.instruction).toBe("Place");
  });

  test("truncated logs are flagged", () => {
    const logs = [`Program ${TREDIO} invoke [1]`, data(8), "Log truncated"];
    const r = parseLogs(logs, followed);
    expect(r.truncated).toBe(true);
    expect(r.data).toHaveLength(1);
  });

  test("several base64 words are one event; malformed data is ignored", () => {
    const e = ev("SessionRevoked", { account: TREDIO as never, session: TREDIO as never });
    const logs = [`Program ${TREDIO} invoke [1]`, `Program data: ${b64(e.slice(0, 8))} ${b64(e.slice(8))}`, "Program data: not*base64", `Program ${TREDIO} success`];
    const r = parseLogs(logs, followed);
    expect(r.data).toHaveLength(1);
    expect([...r.data[0]!.bytes]).toEqual([...e]);
  });

  test("a frame that failed without logging its exit is popped by its caller's exit", () => {
    const logs = [
      `Program ${TREDIO} invoke [1]`,
      `Program ${IMPOSTOR} invoke [2]`,
      `Program ${TREDIO} success`,
      `Program ${TREDIO} invoke [1]`,
      "Program log: Instruction: Collect",
      data(9),
      `Program ${TREDIO} success`,
    ];
    expect(parseLogs(logs, followed).data[0]).toMatchObject({ ixIndex: 1, instruction: "Collect" });
  });
});
