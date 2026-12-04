import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ALL_SESSION_ACTIONS, apiScopes, holdsEveryAction, SESSION_ACTIONS, sessionActionNames } from "../src/session";

const bit = (name: keyof typeof SESSION_ACTIONS) => 1 << SESSION_ACTIONS[name];

describe("session actions and API scopes", () => {
  test("the bits are the program's (state.rs `action`), and every bit is its ALL", () => {
    const rust = readFileSync(join(import.meta.dir, "../../../programs/tredio/src/state.rs"), "utf8");
    const block = rust.slice(rust.indexOf("pub mod action {"), rust.indexOf("}", rust.indexOf("pub mod action {")));
    const consts = Object.fromEntries([...block.matchAll(/pub const ([A-Z_]+): u8 = (\d+);/g)].map((m) => [m[1]!, Number(m[2])]));
    const { COUNT, ...actions } = consts;
    const snake = (name: string) => name.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase();
    const ours: Record<string, number> = Object.fromEntries(Object.entries(SESSION_ACTIONS).map(([k, v]) => [snake(k), v]));
    expect(ours).toEqual(actions);
    expect(ALL_SESSION_ACTIONS).toBe((1 << COUNT!) - 1);
    expect(sessionActionNames(bit("perpOrder") | bit("redeem"))).toEqual(["redeem", "perpOrder"]);
  });

  test("the owner and a session holding every bit hold every scope; narrower sessions read, and backtest only with perp orders", () => {
    expect(apiScopes({ kind: "wallet" })).toEqual(["read", "perps", "account"]);
    expect(apiScopes({ kind: "session", allowed: ALL_SESSION_ACTIONS })).toEqual(["read", "perps", "account"]);
    expect(apiScopes({ kind: "session", allowed: ALL_SESSION_ACTIONS & ~bit("seatTransfer") })).toEqual(["read", "perps"]);
    expect(apiScopes({ kind: "session", allowed: bit("perpOrder") })).toEqual(["read", "perps"]);
    expect(apiScopes({ kind: "session", allowed: bit("placeOrder") | bit("cancelOrder") })).toEqual(["read"]);
    expect(apiScopes({ kind: "session", allowed: 0 })).toEqual([]);
    // Bits the program does not have count for nothing.
    expect(apiScopes({ kind: "session", allowed: 1 << 12 })).toEqual([]);
    expect(holdsEveryAction(0x1ff)).toBe(true);
  });
});
