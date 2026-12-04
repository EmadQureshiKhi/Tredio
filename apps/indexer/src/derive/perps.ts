import { toJson } from "../decode";
import { type Ctx, keyOf, num, type TredioHandlers } from "./context";

async function history(c: Ctx, owner: string, seq: bigint, kind: string, detail: Record<string, unknown>): Promise<void> {
  const k = keyOf(c);
  await c.tx`
    insert into perp_history (signature, log_index, owner, seq, kind, detail, at, slot)
    values (${k.signature}, ${k.log_index}, ${owner}, ${num(seq)}, ${kind}, ${c.tx.json(toJson(detail) as never)}, ${k.at}, ${k.slot})
    on conflict do nothing`;
}

export const perpsHandlers: TredioHandlers = {
  PerpRequested: async (c, d) => {
    const { account, seq, close, ...detail } = d;
    await history(c, account, seq, close ? "requested_close" : "requested_open", detail);
    if (close) {
      await c.tx`
        update perp_positions set status = 'pending_close', acceptable_index = ${num(d.acceptableIndex)}, request_run = ${num(d.requestRun)}
        where owner = ${account} and seq = ${num(seq)}`;
      return;
    }
    await c.tx`
      insert into perp_positions (owner, seq, trend, is_long, status, leverage_bps, acceptable_index, request_run, requested_margin, requested_at, request_signature)
      values (${account}, ${num(seq)}, ${d.trendNumber}, ${d.isLong}, 'pending_open', ${d.leverageBps}, ${num(d.acceptableIndex)}, ${num(d.requestRun)},
              ${num(d.margin)}, ${c.at}, ${c.e.signature})
      on conflict (owner, seq) do nothing`;
  },

  PerpRefunded: async (c, d) => {
    await history(c, d.account, d.seq, "refunded", { reason: d.reason, margin: d.margin });
    // A refused close leaves the position open; a refused open returns its margin and ends it.
    await c.tx`
      update perp_positions set
        status = case when status = 'pending_close' then 'open' else 'refunded' end,
        refund_reason = case when status = 'pending_close' then refund_reason else ${d.reason} end,
        refunded_at = case when status = 'pending_close' then refunded_at else ${c.at}::timestamptz end
      where owner = ${d.account} and seq = ${num(d.seq)}`;
  },

  PositionOpened: async (c, d) => {
    await history(c, d.account, d.seq, "opened", { qty: d.qty, margin: d.margin, entryIndex: d.entryIndex, fee: d.fee, fillRun: d.fillRun });
    await c.tx`
      insert into perp_positions (owner, seq, trend, is_long, status, qty, margin, entry_index, fee_open, fill_run, opened_at, open_signature)
      values (${d.account}, ${num(d.seq)}, ${d.trendNumber}, ${d.isLong}, 'open', ${num(d.qty)}, ${num(d.margin)}, ${num(d.entryIndex)}, ${num(d.fee)},
              ${num(d.fillRun)}, ${c.at}, ${c.e.signature})
      on conflict (owner, seq) do update set
        status = 'open', qty = excluded.qty, margin = excluded.margin, entry_index = excluded.entry_index, fee_open = excluded.fee_open,
        fill_run = excluded.fill_run, opened_at = excluded.opened_at, open_signature = excluded.open_signature`;
  },

  LateCloseFilled: async (c, d) => {
    // The close's first report had left the history: it filled at the worse of the oldest and latest checkpoints (PositionClosed follows).
    const { account, seq, ...detail } = d;
    await history(c, account, seq, "late_close", detail);
  },

  PositionClosed: async (c, d) => {
    const { account, seq, ...detail } = d;
    await history(c, account, seq, "closed", detail);
    await c.tx`
      update perp_positions set status = ${d.retired ? "settled" : "closed"}, exit_index = ${num(d.exitIndex)}, pnl = ${num(d.pnl)},
        funding = ${num(d.funding)}, fee_close = ${num(d.fee)}, payout = ${num(d.payout)}, closed_at = ${c.at}, close_signature = ${c.e.signature}
      where owner = ${account} and seq = ${num(seq)}`;
  },

  PositionLiquidated: async (c, d) => {
    const { account, seq, ...detail } = d;
    await history(c, account, seq, "liquidated", detail);
    await c.tx`
      update perp_positions set status = 'liquidated', exit_index = ${num(d.exitIndex)}, liquidator = ${d.liquidator}, equity = ${num(d.equity)},
        reward = ${num(d.reward)}, payout = 0, closed_at = ${c.at}, close_signature = ${c.e.signature}
      where owner = ${account} and seq = ${num(seq)}`;
  },

  SocializedLoss: async (c, d) => {
    await history(c, d.account, d.seq, "socialized_loss", { shortfall: d.shortfall });
    await c.tx`
      update perp_positions set shortfall = coalesce(shortfall, 0) + ${num(d.shortfall)}
      where owner = ${d.account} and seq = ${num(d.seq)}`;
  },

  FundingAccrued: async (c, d) => {
    const k = keyOf(c);
    await c.tx`
      insert into perp_funding (signature, log_index, trend, at, cum_long, cum_short, mark, slot)
      values (${k.signature}, ${k.log_index}, ${d.trendNumber}, ${new Date(Number(d.at) * 1000)}, ${num(d.cumLong)}, ${num(d.cumShort)}, ${num(d.mark)}, ${k.slot})
      on conflict do nothing`;
  },

  PoolDeposit: async (c, d) => {
    const k = keyOf(c);
    await c.tx`
      insert into pool_deposits (signature, log_index, account, amount, cash, at, slot)
      values (${k.signature}, ${k.log_index}, ${d.from}, ${num(d.amount)}, ${num(d.cash)}, ${k.at}, ${k.slot})
      on conflict do nothing`;
  },

  CurationAccrued: async (c, d) => {
    const k = keyOf(c);
    // The fee that paid it: a coin trade's, or a perp's open or close.
    const source = c.e.instruction === "BuyCoin" || c.e.instruction === "SellCoin" ? "coins" : "perps";
    await c.tx`
      insert into curation (signature, log_index, trend, surfacer, source, amount, at, slot)
      values (${k.signature}, ${k.log_index}, ${d.trendNumber}, ${d.surfacer}, ${source}, ${num(d.amount)}, ${k.at}, ${k.slot})
      on conflict do nothing`;
  },

  CurationClaimed: async (c, d) => {
    const k = keyOf(c);
    await c.tx`
      insert into curation_claims (signature, log_index, account, amount, at, slot)
      values (${k.signature}, ${k.log_index}, ${d.owner}, ${num(d.amount)}, ${k.at}, ${k.slot})
      on conflict do nothing`;
  },
};
