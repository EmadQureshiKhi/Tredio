import type { Tx } from "../db";
import { type Ctx, keyOf, num, secs, type TredioHandlers } from "./context";

export const OUTCOMES = ["open", "up", "down", "void"] as const;

type FlowSide = "up" | "down" | "set";

/** One leg of `outcome_flows`, signed from the account's side. */
export async function flow(c: Ctx, leg: number, f: { account: string; series: bigint; side: FlowSide; kind: string; tokens: bigint; usdc: bigint; fee?: bigint }): Promise<void> {
  await c.tx`
    insert into outcome_flows (signature, log_index, leg, account, series, side, kind, tokens, usdc, fee, at, slot)
    values (${c.e.signature}, ${c.e.logIndex}, ${leg}, ${f.account}, ${num(f.series)}, ${f.side}, ${f.kind}, ${num(f.tokens)}, ${num(f.usdc)},
            ${num(f.fee ?? 0n)}, ${c.at}, ${c.e.slot})
    on conflict do nothing`;
}

/** Adds to a trading account's position account in a series. */
export async function addPosition(tx: Tx, account: string, series: bigint, up: bigint, down: bigint, at: Date): Promise<void> {
  await tx`
    insert into positions (account, series, up, down, updated_at) values (${account}, ${num(series)}, ${num(up)}, ${num(down)}, ${at})
    on conflict (account, series) do update set up = positions.up + excluded.up, down = positions.down + excluded.down, updated_at = excluded.updated_at`;
}

/** Adds to a series' supplies and backing. */
async function addSupply(tx: Tx, series: bigint, up: bigint, down: bigint, backing: bigint): Promise<void> {
  await tx`
    update series set up_supply = up_supply + ${num(up)}, down_supply = down_supply + ${num(down)}, backing = backing + ${num(backing)}
    where id = ${num(series)}`;
}

/**
 * How a payout of settled tokens splits between the Up and Down legs: all to the winning side,
 * by tokens when void (the program halves their sum once). Without the series' outcome (settled
 * before the indexer's start), in proportion to the tokens.
 */
async function payoutShares(tx: Tx, series: bigint, up: bigint, down: bigint, payout: bigint): Promise<[bigint, bigint]> {
  const [s] = await tx<{ outcome: string }[]>`select outcome from series where id = ${num(series)}`;
  if (s?.outcome === "up") return [payout, 0n];
  if (s?.outcome === "down") return [0n, payout];
  const upShare = up + down > 0n ? (payout * up) / (up + down) : 0n;
  return [upShare, payout - upShare];
}

export const seriesHandlers: TredioHandlers = {
  SeriesOpened: async (c, d) => {
    await c.tx`
      insert into series (id, trend, window_sec, number, opened_at, expiry, opening_index, up_mint, down_mint)
      values (${num(d.series)}, ${d.trendNumber}, ${num(d.window)}, ${d.number}, ${secs(d.openedAt)}, ${secs(d.expiry)}, ${num(d.openingIndex)},
              ${d.upMint}, ${d.downMint})
      on conflict (id) do nothing`;
  },

  SetsMinted: async (c, d) => {
    await addSupply(c.tx, d.series, d.amount, d.amount, d.amount);
    await addPosition(c.tx, d.account, d.series, d.amount, d.amount, c.at);
    await flow(c, 0, { account: d.account, series: d.series, side: "set", kind: "mint", tokens: d.amount, usdc: -d.amount });
  },

  SetsRedeemed: async (c, d) => {
    await addSupply(c.tx, d.series, -d.amount, -d.amount, -d.amount);
    await addPosition(c.tx, d.account, d.series, -d.amount, -d.amount, c.at);
    await flow(c, 0, { account: d.account, series: d.series, side: "set", kind: "redeem", tokens: -d.amount, usdc: d.amount });
  },

  SeriesSettled: async (c, d) => {
    const outcome = OUTCOMES[d.outcome] ?? "void";
    await c.tx`
      update series set outcome = ${outcome}, settlement_index = ${outcome === "void" ? null : num(d.settlementIndex)}, settled_at = ${c.at}
      where id = ${num(d.series)}`;
  },

  WinningsRedeemed: async (c, d) => {
    await addSupply(c.tx, d.series, -d.up, -d.down, -d.payout);
    await addPosition(c.tx, d.account, d.series, -d.up, -d.down, c.at);
    const [upUsdc, downUsdc] = await payoutShares(c.tx, d.series, d.up, d.down, d.payout);
    const base = { account: d.account, series: d.series, kind: "winnings" };
    if (d.up > 0n) await flow(c, 0, { ...base, side: "up", tokens: -d.up, usdc: upUsdc });
    if (d.down > 0n) await flow(c, 1, { ...base, side: "down", tokens: -d.down, usdc: downUsdc });
  },

  OutcomeMoved: async (c, d) => {
    // Tokens taken out to a wallet stay in the series' supply; only the position changes.
    const delta = d.toWallet ? -d.amount : d.amount;
    await addPosition(c.tx, d.account, d.series, d.up ? delta : 0n, d.up ? 0n : delta, c.at);
    const k = keyOf(c);
    await c.tx`
      insert into outcome_moves (signature, log_index, account, series, side, to_wallet, amount, at, slot)
      values (${k.signature}, ${k.log_index}, ${d.account}, ${num(d.series)}, ${d.up ? "up" : "down"}, ${d.toWallet}, ${num(d.amount)}, ${k.at}, ${k.slot})
      on conflict do nothing`;
  },
};
