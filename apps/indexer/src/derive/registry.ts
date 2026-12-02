import { type Ctx, hexOf, keyOf, nextInInstruction, num, orNull, secs, type TredioHandlers } from "./context";

/** The registry's status codes. */
export const STATUS = ["empty", "active", "cooling", "retired"] as const;
const statusName = (s: number) => STATUS[s] ?? `status_${s}`;

/** The run id of the report an event belongs to (`ReportProcessed` closes the report's events). */
function runOf(c: Ctx): string | null {
  const report = nextInInstruction(c, "ReportProcessed");
  return report ? num(report.data.runId as bigint) : null;
}

export const registryHandlers: TredioHandlers = {
  TrendListed: async (c, d) => {
    const at = secs(d.observedAt);
    // StatusChanged (empty to active) comes first in the same instruction and may have left a row.
    await c.tx`
      insert into trends (number, identifier, registry_slot, asset_class, status, index, raw, peak_index, surfacer, review_request_hash,
                          review_response_hash, listed_signers, created_at, updated_at, status_since, listed_signature)
      values (${d.number}, ${d.identifier}, ${d.slot}, ${d.assetClass}, 'active', ${num(d.index)}, ${num(d.index)}, ${num(d.index)},
              ${orNull(d.surfacer)}, ${hexOf(d.reviewRequestHash)}, ${hexOf(d.reviewResponseHash)}, ${d.signers}, ${at}, ${at}, ${at}, ${c.e.signature})
      on conflict (number) do update set
        identifier = excluded.identifier, registry_slot = excluded.registry_slot, asset_class = excluded.asset_class, status = excluded.status,
        index = excluded.index, raw = excluded.raw, peak_index = excluded.peak_index, surfacer = excluded.surfacer,
        review_request_hash = excluded.review_request_hash, review_response_hash = excluded.review_response_hash,
        listed_signers = excluded.listed_signers, created_at = excluded.created_at, updated_at = excluded.updated_at,
        status_since = excluded.status_since, listed_signature = excluded.listed_signature`;
    await c.tx`
      insert into index_points (trend, at, index, raw, clamped, run_id, signature, slot)
      values (${d.number}, ${at}, ${num(d.index)}, ${num(d.index)}, false, null, ${c.e.signature}, ${c.e.slot})
      on conflict (trend, at) do nothing`;
  },

  IndexUpdated: async (c, d) => {
    const at = secs(d.observedAt);
    await c.tx`
      update trends set index = ${num(d.index)}, raw = ${num(d.raw)}, peak_index = ${num(d.peak)}, updated_at = ${at}
      where number = ${d.number}`;
    await c.tx`
      insert into index_points (trend, at, index, raw, clamped, run_id, signature, slot)
      values (${d.number}, ${at}, ${num(d.index)}, ${num(d.raw)}, ${d.clamped}, ${runOf(c)}, ${c.e.signature}, ${c.e.slot})
      on conflict (trend, at) do nothing`;
  },

  ItemRejected: async (c, d) => {
    const k = keyOf(c);
    await c.tx`
      insert into rejected_items (signature, log_index, run_id, trend, registry_slot, reason, at, slot)
      values (${k.signature}, ${k.log_index}, ${runOf(c)}, ${d.number}, ${d.slot}, ${d.reason}, ${k.at}, ${k.slot})
      on conflict do nothing`;
  },

  StatusChanged: async (c, d) => {
    const k = keyOf(c);
    const at = secs(d.at);
    await c.tx`
      insert into trend_status_changes (signature, log_index, trend, from_status, to_status, at, slot)
      values (${k.signature}, ${k.log_index}, ${d.number}, ${statusName(d.from)}, ${statusName(d.to)}, ${at}, ${k.slot})
      on conflict do nothing`;
    if (d.to === 0 || !STATUS[d.to]) return;
    await c.tx`
      insert into trends (number, status, status_since) values (${d.number}, ${statusName(d.to)}, ${at})
      on conflict (number) do update set status = excluded.status, status_since = excluded.status_since`;
  },

  SettlementCaptured: async (c, d) => {
    // A missed capture still carries the late observation's value; the registry stores none.
    await c.tx`
      insert into settlements (trend, expiry, value, missed, first_observation, at, signature)
      values (${d.number}, ${secs(d.expiry)}, ${d.missed ? null : num(d.value)}, ${d.missed}, ${secs(d.firstObservation)}, ${c.at}, ${c.e.signature})
      on conflict (trend, expiry) do nothing`;
  },

  ReportProcessed: async (c, d) => {
    await c.tx`
      insert into oracle_runs (run_id, observed_at, updated, rejected, signers, at, slot, signature)
      values (${num(d.runId)}, ${secs(d.observedAt)}, ${d.updated}, ${d.rejected}, ${d.signers}, ${c.at}, ${c.e.slot}, ${c.e.signature})
      on conflict (run_id) do nothing`;
  },

  SignersChanged: async (c, d) => {
    const k = keyOf(c);
    await c.tx`
      insert into signer_changes (signature, log_index, signers, threshold, at, slot)
      values (${k.signature}, ${k.log_index}, ${c.tx.array(d.signers.map(String))}, ${d.threshold}, ${k.at}, ${k.slot})
      on conflict do nothing`;
  },

  ParamsChanged: async (c, d) => {
    const k = keyOf(c);
    await c.tx`
      insert into params_changes (signature, log_index, staleness_limit, max_move_bps, attention_floor, at, slot)
      values (${k.signature}, ${k.log_index}, ${num(d.stalenessLimit)}, ${num(d.maxMoveBps)}, ${num(d.attentionFloor)}, ${k.at}, ${k.slot})
      on conflict do nothing`;
  },

  ConfigChanged: async (c, d) => {
    const k = keyOf(c);
    await c.tx`
      insert into config_changes (signature, log_index, admin, sponsor, ticket_signer, treasury, rp_id_hash, paused, at, slot)
      values (${k.signature}, ${k.log_index}, ${d.admin}, ${d.sponsor}, ${d.ticketSigner}, ${d.treasury}, ${hexOf(d.rpIdHash)}, ${d.paused}, ${k.at}, ${k.slot})
      on conflict do nothing`;
  },

  FeesWithdrawn: async (c, d) => {
    const k = keyOf(c);
    await c.tx`
      insert into fee_withdrawals (signature, log_index, destination, amount, at, slot)
      values (${k.signature}, ${k.log_index}, ${d.to}, ${num(d.amount)}, ${k.at}, ${k.slot})
      on conflict do nothing`;
  },
};
