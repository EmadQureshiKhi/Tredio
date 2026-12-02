import { describe, expect, test } from "bun:test";
import { decodeEvent, toJson, UNKNOWN } from "../src/decode";
import { extractEvents, toTxRecord } from "../src/extract";
import { ALICE, ALICE_WALLET, b64, COMPUTE_BUDGET, ev, FAUCET, faucetEv, M, PROGRAMS, scenario, SPONSOR, T0, TREDIO, tx } from "./fixtures";

const [TREDIO_P, FAUCET_P] = PROGRAMS as [(typeof PROGRAMS)[0], (typeof PROGRAMS)[0]];

describe("events from a transaction", () => {
  test("a deposit with CPI noise and a faucet drip in the same transaction", () => {
    const t = scenario().find((x) => x.slot === 102)!;
    const mine = extractEvents(t, TREDIO_P).events;
    expect(mine.map((e) => [e.name, e.instruction, e.ixIndex])).toEqual([
      ["SessionGranted", "OwnerCall", 1],
      ["Deposited", "Deposit", 3],
    ]);
    expect(mine[1]!.data).toEqual({ account: ALICE, from: ALICE_WALLET, amount: 500n * M, balance: 500n * M });
    expect(mine[1]!.blockTime).toEqual(new Date((T0 + 102) * 1000));
    const drips = extractEvents(t, FAUCET_P).events;
    expect(drips.map((e) => [e.program, e.name, e.ixIndex])).toEqual([["faucet", "Dripped", 2]]);
  });

  test("every log line of a listing keeps its index; the precompile shifts the instruction", () => {
    const t = scenario().find((x) => x.slot === 103)!;
    const events = extractEvents(t, TREDIO_P).events;
    expect(events.map((e) => [e.name, e.logIndex, e.ixIndex])).toEqual([
      ["StatusChanged", 4, 2],
      ["TrendListed", 5, 2],
    ]);
    expect(events[1]!.data).toMatchObject({ identifier: "topic:openai", surfacer: ALICE, index: 40n * M, signers: 2 });
  });

  test("a failed transaction has no events", () => {
    expect(extractEvents(scenario().find((x) => x.failed)!, TREDIO_P).events).toEqual([]);
  });

  test("bytes no decoder knows are kept as Unknown", () => {
    const [e] = extractEvents(scenario().at(-1)!, TREDIO_P).events;
    expect(e!.name).toBe(UNKNOWN);
    expect(e!.data).toEqual({ discriminator: "0909090909090909" });
  });

  test("an event whose fields do not fit is Unknown, with the event it claimed to be", () => {
    const short = ev("Deposited", { account: ALICE, from: ALICE, amount: 1, balance: 1 }).slice(0, 20);
    expect(decodeEvent("tredio", short)).toMatchObject({ name: UNKNOWN, data: { event: "Deposited" } });
  });

  test("decoded fields as JSON", () => {
    const { data } = decodeEvent("tredio", ev("AccountOpened", { account: ALICE, kind: 1, wallet: ALICE, passkey: new Uint8Array(33).fill(3), rentPayer: SPONSOR, sponsored: true }));
    expect(toJson(data)).toEqual({ account: ALICE, kind: 1, wallet: ALICE, passkey: "03".repeat(33), rentPayer: SPONSOR, sponsored: true });
    expect(toJson({ a: [1n, 2n], b: -5n })).toEqual({ a: ["1", "2"], b: "-5" });
    expect(decodeEvent("faucet", faucetEv("Dripped", { wallet: ALICE, amount: 5, drawnToday: 7 }))).toEqual({ name: "Dripped", data: { wallet: ALICE, amount: 5n, drawnToday: 7n } });
  });
});

describe("a getTransaction answer", () => {
  const logs = [`Program ${TREDIO} invoke [1]`, "Program log: Instruction: SetLabel", `Program data: ${b64(ev("AccountLabelled", { account: ALICE, label: 2 }))}`, `Program ${TREDIO} success`];
  const answer = {
    slot: 528688026n,
    blockTime: 1796220400n,
    transactionIndex: 14,
    version: 0,
    meta: { err: null, logMessages: logs },
    transaction: { message: { accountKeys: [ALICE, COMPUTE_BUDGET, TREDIO], instructions: [{ programIdIndex: 1 }, { programIdIndex: 2 }] } },
  };

  test("becomes a record with the program of each instruction", () => {
    const r = toTxRecord("sig", answer)!;
    expect(r).toEqual({ signature: "sig", slot: 528688026, blockTime: 1796220400, txIndex: 14, failed: false, logs, topLevelPrograms: [COMPUTE_BUDGET, TREDIO] });
    expect(extractEvents(r, TREDIO_P).events.map((e) => [e.name, e.ixIndex, e.txIndex, e.data.label])).toEqual([["AccountLabelled", 1, 14, 2]]);
  });

  test("an error, a missing status or no answer", () => {
    expect(toTxRecord("sig", { ...answer, meta: { ...answer.meta, err: { InstructionError: [1, { Custom: 1 }] } } })!.failed).toBe(true);
    expect(toTxRecord("sig", { ...answer, meta: null })!.failed).toBe(true);
    expect(toTxRecord("sig", { ...answer, transactionIndex: undefined })!.txIndex).toBeNull();
    expect(toTxRecord("sig", null)).toBeNull();
  });

  test("the faucet's own program id picks its events", () => {
    const t = tx({ slot: 5, ixs: [{ name: "Drip", program: FAUCET, events: [faucetEv("Dripped", { wallet: ALICE, amount: 1, drawnToday: 1 })] }] });
    expect(extractEvents(t, TREDIO_P).events).toEqual([]);
    expect(extractEvents(t, FAUCET_P).events).toHaveLength(1);
  });
});
