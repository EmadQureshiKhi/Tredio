import { describe, expect, test } from "bun:test";
import { parsePnlShare, pnlSharePath } from "../src/features/share/share";

const SIG = "5Ps948vgYATsvhcyibdQ4u6CbFHPKQaSwzMPUnfsSbWXz2qPHZoGSE33bQQppAoaubVa2HGRxNzCgHwhCkNpujaq";
const ACCOUNT = "91E8kdhsKcv7eDKj17YvGduSfK4ePWgNb7mr75BNqwdz";

describe("PnL share links", () => {
  test("a Solana signature and account survive a round trip", () => {
    const share = { kind: "attention" as const, market: "Warren Buffett", side: "short" as const, pnl: 4.2, roi: 21, entry: 100, exit: 93.4, leverage: 2, tx: SIG, account: ACCOUNT, identifier: "topic:warren-buffett" };
    const params = new URLSearchParams(pnlSharePath(share).split("?")[1]);
    const parsed = parsePnlShare(Object.fromEntries(params));
    expect(parsed?.tx).toBe(SIG);
    expect(parsed?.account).toBe(ACCOUNT);
    expect(parsed?.identifier).toBe("topic:warren-buffett");
  });

  test("a malformed signature or account is dropped, not the share", () => {
    const parsed = parsePnlShare({ k: "attention", s: "long", m: "X", p: "1", tx: "not a signature", a: "0x123" });
    expect(parsed).not.toBeNull();
    expect(parsed?.tx).toBeNull();
    expect(parsed?.account).toBeNull();
  });

  test("a kind the product no longer has is not a share", () => {
    expect(parsePnlShare({ k: "assetPerp", s: "long", m: "BTC", p: "1" })).toBeNull();
    expect(parsePnlShare({ k: "perp", s: "long", m: "X", p: "1" })).toBeNull();
  });
});
