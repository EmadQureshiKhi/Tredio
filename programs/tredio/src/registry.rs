//! The attention index: trend listings and index reports, accepted only with signatures from at
//! least `threshold` of the registry's signer set; per-trend clamps, staleness, lifecycle
//! (Active, Cooling, Retired) and settlement capture at the first observation after an expiry.
//! A report's run id may not run more than `RUN_ID_LEAD_MS` ahead of the chain's clock. With the
//! enclave rule on (the registry's extension, `ext.rs`), a report without the attested signer is a
//! fallback report: accepted only after its silence, each update held near the trend's anchor.
//!
//! Live values sit in one zero-copy account with a fixed number of trend slots, so a report
//! updating every live trend names one account and fits one transaction. That account is too large
//! for a program to create, so it is a keypair account made with `createAccount`, claimed once by
//! `init_registry` and recorded in the config.
//! Each trend's description (identifier, AI review hashes, who surfaced it) is its own account,
//! PDA `["trend", number as u32 little-endian]`.
use anchor_lang::prelude::*;

use crate::error::TredioError;

pub const SLOTS: usize = 64;
pub const MAX_SIGNERS: usize = 8;
pub const HISTORY_LEN: usize = 96;
pub const MAX_PENDING_EXPIRIES: usize = 64;
pub const SETTLED_LEN: usize = 32;

pub const INDEX_SCALE: u64 = 1_000_000;
pub const MIN_INDEX: u64 = 10_000;
/// The top of the method's 0 to 100 scale: no listing or report may carry more, so a long's gain is bounded.
pub const MAX_INDEX: u64 = 100 * INDEX_SCALE;
pub const BPS: u128 = 10_000;
pub const MAX_IDENTIFIER_LENGTH: usize = 64;

pub const REPORT_DOMAIN: &[u8; 16] = b"tredio/report/v1";
pub const LISTING_DOMAIN: &[u8; 17] = b"tredio/listing/v1";
/// Signed bytes start right after the 8-byte discriminator and the 4-byte Vec length.
pub const SIGNED_OFFSET: u16 = 12;

pub const STATUS_EMPTY: u8 = 0;
pub const STATUS_ACTIVE: u8 = 1;
pub const STATUS_COOLING: u8 = 2;
pub const STATUS_RETIRED: u8 = 3;

pub const ASSET_CRYPTO: u8 = 0;
pub const ASSET_CLASSES: u8 = 7;

/// How long a retired trend keeps its slot before a listing may take it: past the expiry of any
/// series it opened (at most 7 days after retirement) and that series' 2-day void grace, so every
/// series and perp position of the trend can still settle from the slot.
pub const SLOT_REUSE_AFTER: i64 = 10 * 86_400;

/// How far a report's run id may run ahead of the chain's clock in milliseconds: the coordinator's
/// run ids follow its clock in milliseconds, so an id beyond this was not made by its clock, and an id
/// near the largest number (which would stop every later report) is refused.
pub const RUN_ID_LEAD_MS: u64 = 600_000;

#[zero_copy]
#[repr(C)]
#[derive(Default, Debug, PartialEq, Eq)]
pub struct Params {
    /// An index older than this (s) is stale: no new series, no new perp risk.
    pub staleness_limit: i64,
    /// Largest move one report may make, in basis points of the last index.
    pub max_move_bps: i64,
    /// Below this index a trend starts cooling.
    pub attention_floor: i64,
    pub cooling_window: i64,
    pub retire_window: i64,
    /// A trend with no update for this long can be retired by anyone.
    pub stale_retire_window: i64,
    /// A settlement is captured only if the first observation after the expiry is this close.
    pub settlement_tolerance: i64,
    pub max_report_age: i64,
    pub max_future_skew: i64,
}

/// The registry's parameters as an instruction argument.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct RegistryParams {
    pub staleness_limit: i64,
    pub max_move_bps: i64,
    pub attention_floor: i64,
    pub cooling_window: i64,
    pub retire_window: i64,
    pub stale_retire_window: i64,
    pub settlement_tolerance: i64,
    pub max_report_age: i64,
    pub max_future_skew: i64,
}

impl From<RegistryParams> for Params {
    fn from(a: RegistryParams) -> Self {
        Params {
            staleness_limit: a.staleness_limit,
            max_move_bps: a.max_move_bps,
            attention_floor: a.attention_floor,
            cooling_window: a.cooling_window,
            retire_window: a.retire_window,
            stale_retire_window: a.stale_retire_window,
            settlement_tolerance: a.settlement_tolerance,
            max_report_age: a.max_report_age,
            max_future_skew: a.max_future_skew,
        }
    }
}

impl Params {
    pub fn validate(&self) -> Result<()> {
        let p = self;
        let ok = (30..=86_400).contains(&p.staleness_limit)
            && (100..=9_000).contains(&p.max_move_bps)
            && (MIN_INDEX as i64..=MAX_INDEX as i64).contains(&p.attention_floor)
            && (60..=30 * 86_400).contains(&p.cooling_window)
            && (60..=30 * 86_400).contains(&p.retire_window)
            && p.stale_retire_window >= p.staleness_limit
            && p.stale_retire_window <= 30 * 86_400
            && (30..=86_400).contains(&p.settlement_tolerance)
            && (30..=3_600).contains(&p.max_report_age)
            && (0..=300).contains(&p.max_future_skew);
        require!(ok, TredioError::BadParams);
        Ok(())
    }
}

#[zero_copy]
#[repr(C)]
#[derive(Default, Debug, PartialEq, Eq)]
pub struct Checkpoint {
    pub at: i64,
    pub index: u64,
    /// The report that set it (0 for a listing).
    pub run: u64,
}

/// A captured settlement. The store is a set of `SETTLED_LEN` entries per trend: an entry is held
/// while a series that registered its expiry has not settled (`refs`), so no number of newer
/// expiries can push a capture out before its series reads it, however long nobody settles.
#[zero_copy]
#[repr(C)]
#[derive(Default, Debug)]
pub struct Settled {
    pub expiry: i64,
    pub value: u64,
    /// 0 empty, 1 when captured, 2 when the first observation came too late (missed).
    pub state: u8,
    /// 1 when `refs` counts the series still to settle on this entry; 0 for an entry written
    /// before the count existed (held until `LEGACY_HOLD` after its expiry).
    pub held: u8,
    pub _pad: [u8; 2],
    /// Series that registered this expiry and have not settled yet.
    pub refs: u32,
}

pub const SETTLED_EMPTY: u8 = 0;
pub const SETTLED_FINAL: u8 = 1;
pub const SETTLED_MISSED: u8 = 2;

/// How long an entry written before the count existed is still kept for its series: a week
/// without anyone settling, after the longest void grace.
pub const LEGACY_HOLD: i64 = 9 * 86_400;

impl Settled {
    /// Whether a series may still need this entry: one of its counted series has not settled, or it
    /// predates the count and is recent enough.
    pub fn is_live(&self, now: i64) -> bool {
        match (self.state, self.held) {
            (SETTLED_EMPTY, _) => false,
            (_, 1) => self.refs > 0,
            _ => now < self.expiry.saturating_add(LEGACY_HOLD),
        }
    }
}

/// Where a pending perp request fills (`Slot::fill_after`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Fill {
    /// The first index a report newer than the request set.
    At(Checkpoint),
    /// The history no longer shows which checkpoint came first after the request: only the oldest
    /// one still held and the latest are known.
    Gone { oldest: Checkpoint, latest: Checkpoint },
    /// No report newer than the request yet.
    NotYet,
}

#[zero_copy]
#[repr(C)]
#[derive(Debug)]
pub struct Slot {
    pub created_at: i64,
    /// Observation time of `index`.
    pub updated_at: i64,
    pub status_since: i64,
    /// 0 while at or above the floor, else the first observation below it.
    pub below_floor_since: i64,
    /// The index after the move clamp (6 decimals).
    pub index: u64,
    /// The last value the signers proposed, before the clamp.
    pub raw: u64,
    pub peak: u64,
    pub number: u32,
    pub status: u8,
    pub asset_class: u8,
    pub history_head: u8,
    pub history_len: u8,
    pub pending_count: u8,
    pub settled_head: u8,
    pub settled_len: u8,
    pub _pad: [u8; 5],
    pub pending: [i64; MAX_PENDING_EXPIRIES],
    pub settled: [Settled; SETTLED_LEN],
    pub history: [Checkpoint; HISTORY_LEN],
}

#[account(zero_copy)]
#[repr(C)]
pub struct Registry {
    pub signers: [Pubkey; MAX_SIGNERS],
    pub last_run_id: u64,
    /// The number the next listed trend gets (trend numbers start at 1).
    pub next_number: u32,
    pub signer_count: u8,
    pub threshold: u8,
    pub _pad: [u8; 2],
    pub params: Params,
    pub slots: [Slot; SLOTS],
}

/// A listed trend's description. PDA `["trend", number]`.
#[account]
#[derive(InitSpace)]
pub struct Trend {
    pub number: u32,
    pub slot: u8,
    pub asset_class: u8,
    #[max_len(MAX_IDENTIFIER_LENGTH)]
    pub identifier: String,
    /// The account credited for surfacing the trend (curation rewards).
    pub surfacer: Pubkey,
    /// SHA-256 of the AI review request and of its response, as the backend stored them.
    pub review_request_hash: [u8; 32],
    pub review_response_hash: [u8; 32],
    /// Ticker of the asset behind the trend, if any (asset marks come from a price oracle).
    pub asset: [u8; 16],
    pub created_at: i64,
    pub bump: u8,
}

#[event]
pub struct SignersChanged {
    pub signers: Vec<Pubkey>,
    pub threshold: u8,
}

#[event]
pub struct ParamsChanged {
    pub staleness_limit: i64,
    pub max_move_bps: i64,
    pub attention_floor: i64,
}

#[event]
pub struct TrendListed {
    pub number: u32,
    pub slot: u8,
    pub identifier: String,
    pub asset_class: u8,
    pub index: u64,
    pub surfacer: Pubkey,
    pub review_request_hash: [u8; 32],
    pub review_response_hash: [u8; 32],
    pub observed_at: i64,
    pub signers: u8,
}

#[event]
pub struct IndexUpdated {
    pub number: u32,
    pub slot: u8,
    pub index: u64,
    pub raw: u64,
    pub peak: u64,
    pub observed_at: i64,
    pub clamped: bool,
}

#[event]
pub struct ItemRejected {
    pub slot: u8,
    pub number: u32,
    /// 1 unknown trend, 2 retired, 3 not newer, 4 index out of bounds.
    pub reason: u8,
}

#[event]
pub struct StatusChanged {
    pub number: u32,
    pub from: u8,
    pub to: u8,
    pub at: i64,
}

#[event]
pub struct SettlementCaptured {
    pub number: u32,
    pub expiry: i64,
    pub value: u64,
    pub missed: bool,
    pub first_observation: i64,
}

#[event]
pub struct ReportProcessed {
    pub run_id: u64,
    pub observed_at: i64,
    pub updated: u8,
    pub rejected: u8,
    pub signers: u8,
}

/// A report accepted without the attested signer, after it had signed nothing for the fallback window;
/// each of its updates stayed within the fallback bound of the trend's anchor.
#[event]
pub struct FallbackReport {
    pub run_id: u64,
    pub observed_at: i64,
    pub signers: u8,
    /// When the attested signer last signed an accepted report or listing.
    pub attested_signed_at: i64,
    pub updated: u8,
}

pub const REJECT_UNKNOWN: u8 = 1;
pub const REJECT_RETIRED: u8 = 2;
pub const REJECT_NOT_NEWER: u8 = 3;
pub const REJECT_OUT_OF_BOUNDS: u8 = 4;

/// `applied` after the per-report move limit; a move of exactly the limit is not clamped.
pub fn clamp_move(last: u64, proposed: u64, max_move_bps: u64) -> Result<u64> {
    let max_delta = u64::try_from((last as u128).checked_mul(max_move_bps as u128).ok_or(TredioError::Overflow)? / BPS).map_err(|_| TredioError::Overflow)?;
    Ok(if proposed > last && proposed - last > max_delta {
        last.checked_add(max_delta).ok_or(TredioError::Overflow)?
    } else if proposed < last && last - proposed > max_delta {
        (last - max_delta).max(MIN_INDEX)
    } else {
        proposed
    })
}

/// Lowercase ASCII letters, digits and `:._-`, 1 to 64 bytes.
pub fn is_normalized(id: &[u8]) -> bool {
    !id.is_empty() && id.len() <= MAX_IDENTIFIER_LENGTH && id.iter().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b":._-".contains(b))
}

impl Slot {
    pub fn is_fresh(&self, staleness_limit: i64, now: i64) -> bool {
        now.saturating_sub(self.updated_at) <= staleness_limit
    }

    fn set_status(&mut self, to: u8, at: i64) {
        emit!(StatusChanged { number: self.number, from: self.status, to, at });
        self.status = to;
        self.status_since = at;
    }

    fn push_history(&mut self, at: i64, index: u64, run: u64) {
        let i = (self.history_head as usize + self.history_len as usize) % HISTORY_LEN;
        self.history[i] = Checkpoint { at, index, run };
        if (self.history_len as usize) < HISTORY_LEN {
            self.history_len += 1;
        } else {
            self.history_head = ((self.history_head as usize + 1) % HISTORY_LEN) as u8;
        }
    }

    /// Series that may still read a settlement here: the expiries waiting for their observation
    /// and the captured entries still held.
    pub fn live_settlements(&self, now: i64) -> usize {
        self.pending_count as usize + self.settled.iter().filter(|s| s.is_live(now)).count()
    }

    /// The entry a new capture takes: an empty one, else one no series needs any more, else (only
    /// while entries written before the count are still in their hold, which open_series cannot
    /// see coming) the one of those with the oldest expiry.
    fn free_entry(&self, now: i64) -> usize {
        let s = &self.settled;
        (0..SETTLED_LEN)
            .find(|&i| s[i].state == SETTLED_EMPTY)
            .or_else(|| (0..SETTLED_LEN).find(|&i| !s[i].is_live(now)))
            .or_else(|| (0..SETTLED_LEN).filter(|&i| s[i].held == 0).min_by_key(|&i| s[i].expiry))
            .unwrap_or_else(|| (0..SETTLED_LEN).min_by_key(|&i| s[i].expiry).unwrap_or(0))
    }

    /// Stores `expiry`'s settlement, held for the `refs` series that registered it.
    fn hold_settlement(&mut self, expiry: i64, value: u64, missed: bool, refs: u32, now: i64) {
        let i = self.free_entry(now);
        self.settled[i] = Settled { expiry, value: if missed { 0 } else { value }, state: if missed { SETTLED_MISSED } else { SETTLED_FINAL }, held: 1, _pad: [0; 2], refs };
        self.settled_head = 0;
        self.settled_len = self.settled.iter().filter(|e| e.state != SETTLED_EMPTY).count() as u8;
    }

    /// Records `expiry` for settlement capture (sorted; one entry per series, so equal expiries
    /// count their series). Refused when the trend already holds `SETTLED_LEN` settlements its
    /// series may still read: nothing may push a capture out before its series settles, and
    /// anyone may settle an expired series to make room.
    pub fn register_expiry(&mut self, expiry: i64, now: i64) -> Result<()> {
        let n = self.pending_count as usize;
        require!(n < MAX_PENDING_EXPIRIES && self.live_settlements(now) < SETTLED_LEN, TredioError::TooManyExpiries);
        let at = self.pending[..n].iter().position(|e| *e > expiry).unwrap_or(n);
        self.pending.copy_within(at..n, at + 1);
        self.pending[at] = expiry;
        self.pending_count += 1;
        Ok(())
    }

    /// Moves the first `due` pending expiries into held entries at `value`; `missed(expiry)` says
    /// which came too late to settle.
    fn capture_due(&mut self, due: usize, now: i64, first_observation: i64, value: u64, missed: impl Fn(i64) -> bool) {
        let n = self.pending_count as usize;
        let mut k = 0;
        while k < due {
            let expiry = self.pending[k];
            let refs = self.pending[k..due].iter().take_while(|e| **e == expiry).count();
            let missed = missed(expiry);
            self.hold_settlement(expiry, value, missed, refs as u32, now);
            emit!(SettlementCaptured { number: self.number, expiry, value, missed, first_observation });
            k += refs;
        }
        self.pending.copy_within(due..n, 0);
        self.pending_count = (n - due) as u8;
    }

    /// The first accepted observation at or after each due expiry settles it, if it is within the
    /// tolerance; a later one marks it missed. Either way the expiry leaves the pending list for a
    /// held entry. An expiry is due only once the chain's clock has also passed it, so an
    /// observation dated slightly in the future can never fix a settlement while the series still
    /// trades.
    fn capture_settlements(&mut self, observed_at: i64, now: i64, value: u64, tolerance: i64) {
        let n = self.pending_count as usize;
        let cutoff = observed_at.min(now);
        let due = self.pending[..n].iter().take_while(|e| **e <= cutoff).count();
        self.capture_due(due, now, observed_at, value, |expiry| observed_at > expiry.saturating_add(tolerance));
    }

    /// Retires the trend. Every expiry still waiting is settled now: at the final index from the
    /// retirement on (no report will come), missed before it (no observation came in time).
    fn retire(&mut self, at: i64, now: i64) {
        self.set_status(STATUS_RETIRED, at);
        let (index, n) = (self.index, self.pending_count as usize);
        self.capture_due(n, now, at, index, |expiry| expiry < at);
    }

    /// A series of `expiry` settled: one series fewer holds its entry (or its pending expiry,
    /// when it voided before any capture).
    pub fn release(&mut self, expiry: i64) {
        if let Some(s) = self.settled.iter_mut().find(|s| s.state != SETTLED_EMPTY && s.expiry == expiry) {
            // An entry written before the count frees with its first series.
            s.refs = if s.held == 1 { s.refs.saturating_sub(1) } else { 0 };
            s.held = 1;
            return;
        }
        let n = self.pending_count as usize;
        if let Some(at) = self.pending[..n].iter().position(|e| *e == expiry) {
            self.pending.copy_within(at + 1..n, at);
            self.pending_count -= 1;
        }
    }

    fn evaluate_lifecycle(&mut self, floor: u64, p: &Params, at: i64, now: i64) {
        let below = self.index < floor;
        if !below {
            self.below_floor_since = 0;
        } else if self.below_floor_since == 0 {
            self.below_floor_since = at;
        }
        match self.status {
            STATUS_ACTIVE if below && at - self.below_floor_since >= p.cooling_window => self.set_status(STATUS_COOLING, at),
            STATUS_COOLING if !below => self.set_status(STATUS_ACTIVE, at),
            STATUS_COOLING if at - self.status_since >= p.retire_window => self.retire(at, now),
            _ => {}
        }
    }

    /// Where a request made at registry run `run` fills: the first index a newer report set, while
    /// the history still holds it. Once the history is full and its oldest entry is already newer
    /// than `run`, the first one may have rolled out: only the oldest checkpoint still held and the
    /// latest are known (a later checkpoint chosen freely would let a caller pick the moment).
    pub fn fill_after(&self, run: u64) -> Fill {
        let (head, len) = (self.history_head as usize, self.history_len as usize);
        if len == HISTORY_LEN && self.history[head].run > run {
            return Fill::Gone { oldest: self.history[head], latest: self.history[(head + len - 1) % HISTORY_LEN] };
        }
        (0..len).map(|k| self.history[(head + k) % HISTORY_LEN]).find(|c| c.run > run).map_or(Fill::NotYet, Fill::At)
    }

    /// The settlement of `expiry`: (finalized, value). A retired trend settles every expiry at or
    /// after its retirement at its final index (for expiries registered before retirements held
    /// their entries).
    pub fn settlement_of(&self, expiry: i64) -> (bool, u64) {
        if let Some(s) = self.settled.iter().find(|s| s.expiry == expiry && s.state == SETTLED_FINAL) {
            return (true, s.value);
        }
        if self.status == STATUS_RETIRED && self.status_since <= expiry {
            return (true, self.index);
        }
        (false, 0)
    }
}

impl Registry {
    pub fn signer_set(&self) -> &[Pubkey] {
        &self.signers[..self.signer_count as usize]
    }

    pub fn set_signers(&mut self, signers: &[Pubkey], threshold: u8) -> Result<()> {
        require!(!signers.is_empty() && signers.len() <= MAX_SIGNERS, TredioError::BadSignerSet);
        // A majority of the set, so two disjoint groups can never both reach the threshold.
        require!(threshold as usize > signers.len() / 2 && threshold as usize <= signers.len(), TredioError::BadSignerSet);
        for (i, s) in signers.iter().enumerate() {
            require!(*s != Pubkey::default() && !signers[..i].contains(s), TredioError::BadSignerSet);
        }
        self.signers = [Pubkey::default(); MAX_SIGNERS];
        self.signers[..signers.len()].copy_from_slice(signers);
        self.signer_count = signers.len() as u8;
        self.threshold = threshold;
        emit!(SignersChanged { signers: signers.to_vec(), threshold });
        Ok(())
    }

    /// Trends that may hold perp positions (Active or Cooling): the perps pool's open interest is shared among them.
    pub fn live_count(&self) -> u32 {
        self.slots.iter().filter(|s| s.status == STATUS_ACTIVE || s.status == STATUS_COOLING).count() as u32
    }

    /// The slot holding trend `number`, if it is still there.
    pub fn slot_of(&self, slot: u8, number: u32) -> Result<&Slot> {
        let s = self.slots.get(slot as usize).ok_or(TredioError::UnknownTrend)?;
        require!(s.number == number && s.status != STATUS_EMPTY, TredioError::UnknownTrend);
        Ok(s)
    }

    pub fn slot_of_mut(&mut self, slot: u8, number: u32) -> Result<&mut Slot> {
        let s = self.slots.get_mut(slot as usize).ok_or(TredioError::UnknownTrend)?;
        require!(s.number == number && s.status != STATUS_EMPTY, TredioError::UnknownTrend);
        Ok(s)
    }

    /// Applies a report's updates. Whole-report refusals: an old run id, a run id further ahead of the
    /// chain's clock than `RUN_ID_LEAD_MS`, or an observation time outside
    /// `[now - max_report_age, now + max_future_skew]`; a failing item is skipped and logged.
    ///
    /// With the enclave rule on (`ext.attested` set), a report the attested signer signed is normal
    /// and records, per trend it updates, the index it signed (the trend's anchor). A report without
    /// it is accepted only once the attested signer has signed nothing for the fallback window, and
    /// each of its updates is also held within the fallback bound of the trend's anchor.
    pub fn apply_report(&mut self, r: &Report, now: i64, signers: u8, ext: Option<&mut crate::ext::RegistryExt>, attested_signed: bool) -> Result<()> {
        require!(r.run_id > self.last_run_id, TredioError::StaleRun);
        let clock_ms = u64::try_from(now).unwrap_or(0).saturating_mul(1_000);
        require!(r.run_id <= clock_ms.saturating_add(RUN_ID_LEAD_MS), TredioError::RunIdAhead);
        let p = self.params;
        require!(
            r.observed_at.saturating_add(p.max_report_age) >= now && r.observed_at <= now.saturating_add(p.max_future_skew),
            TredioError::BadObservationTime
        );
        let mut ext = ext.filter(|e| e.rule_on());
        let fallback = match ext.as_deref() {
            Some(e) if !attested_signed => {
                require!(now.saturating_sub(e.attested_signed_at) >= e.fallback_after(), TredioError::EnclaveRequired);
                true
            }
            _ => false,
        };
        self.last_run_id = r.run_id;
        let (mut updated, mut rejected) = (0u8, 0u8);
        for u in &r.updates {
            let bound = match ext.as_deref_mut() {
                Some(e) if fallback => self.fallback_bound(e, u.slot, u.number)?,
                _ => None,
            };
            let reason = self.update(u, r.observed_at, now, r.run_id, &p, bound)?;
            if reason == 0 {
                updated += 1;
                if let Some(e) = ext.as_deref_mut().filter(|_| !fallback) {
                    e.anchor_index[u.slot as usize] = self.slots[u.slot as usize].index;
                    e.anchor_number[u.slot as usize] = u.number;
                }
            } else {
                rejected += 1;
                emit!(ItemRejected { slot: u.slot, number: u.number, reason });
            }
        }
        if let Some(e) = ext {
            if fallback {
                e.fallback_reports = e.fallback_reports.saturating_add(1);
                emit!(FallbackReport { run_id: r.run_id, observed_at: r.observed_at, signers, attested_signed_at: e.attested_signed_at, updated });
            } else {
                e.attested_signed_at = now;
            }
        }
        emit!(ReportProcessed { run_id: r.run_id, observed_at: r.observed_at, updated, rejected, signers });
        Ok(())
    }

    /// The range a fallback report may move trend `number` in `slot` to: within the fallback bound of
    /// the trend's anchor, the last index the attested signer signed for it. With none recorded, the
    /// first fallback report records the current index as the anchor, so later ones cannot walk away
    /// from it step by step. None for an update the report will refuse anyway.
    fn fallback_bound(&self, e: &mut crate::ext::RegistryExt, slot: u8, number: u32) -> Result<Option<(u64, u64)>> {
        let Some(t) = self.slots.get(slot as usize) else { return Ok(None) };
        if t.number != number || t.status == STATUS_EMPTY || t.status == STATUS_RETIRED {
            return Ok(None);
        }
        let i = slot as usize;
        if e.anchor_number[i] != number || e.anchor_index[i] == 0 {
            e.anchor_index[i] = t.index;
            e.anchor_number[i] = number;
        }
        let anchor = e.anchor_index[i];
        let room = u64::try_from((anchor as u128).checked_mul(e.fallback_max_move_bps() as u128).ok_or(TredioError::Overflow)? / BPS).map_err(|_| TredioError::Overflow)?;
        Ok(Some((anchor.saturating_sub(room).max(MIN_INDEX), anchor.saturating_add(room).min(MAX_INDEX))))
    }

    fn update(&mut self, u: &Update, observed_at: i64, now: i64, run: u64, p: &Params, bound: Option<(u64, u64)>) -> Result<u8> {
        let Some(t) = self.slots.get_mut(u.slot as usize) else { return Ok(REJECT_UNKNOWN) };
        if t.number != u.number || t.status == STATUS_EMPTY {
            return Ok(REJECT_UNKNOWN);
        }
        if t.status == STATUS_RETIRED {
            return Ok(REJECT_RETIRED);
        }
        if observed_at <= t.updated_at {
            return Ok(REJECT_NOT_NEWER);
        }
        if u.index < MIN_INDEX || u.index > MAX_INDEX {
            return Ok(REJECT_OUT_OF_BOUNDS);
        }
        let mut applied = clamp_move(t.index, u.index, p.max_move_bps as u64)?;
        if let Some((lo, hi)) = bound {
            applied = applied.clamp(lo, hi);
        }
        t.index = applied;
        t.raw = u.index;
        t.updated_at = observed_at;
        t.peak = t.peak.max(applied);
        emit!(IndexUpdated { number: t.number, slot: u.slot, index: applied, raw: u.index, peak: t.peak, observed_at, clamped: applied != u.index });
        t.push_history(observed_at, applied, run);
        t.capture_settlements(observed_at, now, applied, p.settlement_tolerance);
        t.evaluate_lifecycle(p.attention_floor as u64, p, observed_at, now);
        Ok(0)
    }

    /// Lists a trend into `l.slot`: the slot must be empty or hold a trend retired long enough ago.
    pub fn list(&mut self, l: &Listing, now: i64) -> Result<()> {
        let p = self.params;
        require!(
            l.observed_at.saturating_add(p.max_report_age) >= now && l.observed_at <= now.saturating_add(p.max_future_skew),
            TredioError::BadObservationTime
        );
        require!(l.number == self.next_number, TredioError::WrongTrendNumber);
        require!(is_normalized(&l.identifier), TredioError::BadIdentifier);
        require!(l.index >= MIN_INDEX && l.index <= MAX_INDEX, TredioError::IndexOutOfBounds);
        require!(l.asset_class < ASSET_CLASSES, TredioError::BadIdentifier);
        require!(l.asset_class != ASSET_CRYPTO || l.smart_money_confirmed, TredioError::NoSmartMoneyConfirmation);
        let s = self.slots.get_mut(l.slot as usize).ok_or(TredioError::UnknownTrend)?;
        let free = s.status == STATUS_EMPTY || (s.status == STATUS_RETIRED && now.saturating_sub(s.status_since) >= SLOT_REUSE_AFTER);
        require!(free, TredioError::SlotTaken);
        // A settlement a series of the retired trend may still read keeps the slot until it settles.
        require!(s.status == STATUS_EMPTY || !s.settled.iter().any(|e| e.is_live(now)), TredioError::UnsettledSeries);
        // Field by field: a whole Slot is too large to build on the program's stack.
        s.created_at = l.observed_at;
        s.updated_at = l.observed_at;
        s.status_since = l.observed_at;
        s.below_floor_since = if l.index < p.attention_floor as u64 { l.observed_at } else { 0 };
        s.index = l.index;
        s.raw = l.index;
        s.peak = l.index;
        s.number = l.number;
        s.status = STATUS_ACTIVE;
        s.asset_class = l.asset_class;
        s.history_head = 0;
        s.history_len = 0;
        s.pending_count = 0;
        s.settled_head = 0;
        s.settled_len = 0;
        s.pending.iter_mut().for_each(|e| *e = 0);
        s.settled.iter_mut().for_each(|e| *e = Settled::default());
        s.history.iter_mut().for_each(|e| *e = Checkpoint::default());
        s.push_history(l.observed_at, l.index, 0);
        emit!(StatusChanged { number: l.number, from: STATUS_EMPTY, to: STATUS_ACTIVE, at: l.observed_at });
        self.next_number = self.next_number.checked_add(1).ok_or(TredioError::Overflow)?;
        Ok(())
    }

    /// The admin retires a live (Active or Cooling) trend now, as a stale retirement does: at its last
    /// signed index, from now, every expiry still waiting settled at that index from now on (missed
    /// before it); its perp positions settle at that index with funding up to now, and the slot waits
    /// `SLOT_REUSE_AFTER` before a listing may take it.
    pub fn retire_now(&mut self, slot: u8, number: u32, now: i64) -> Result<()> {
        let t = self.slot_of_mut(slot, number)?;
        require!(t.status == STATUS_ACTIVE || t.status == STATUS_COOLING, TredioError::RetiredTrend);
        t.retire(now, now);
        Ok(())
    }

    /// Anyone may retire a trend whose index stopped updating, or one cooling for the full window.
    pub fn poke(&mut self, slot: u8, number: u32, now: i64) -> Result<()> {
        let p = self.params;
        let t = self.slot_of_mut(slot, number)?;
        require!(t.status != STATUS_RETIRED, TredioError::NothingToPoke);
        let stale = now.saturating_sub(t.updated_at) >= p.stale_retire_window;
        let cooled = t.status == STATUS_COOLING && now.saturating_sub(t.status_since) >= p.retire_window;
        require!(stale || cooled, TredioError::NothingToPoke);
        t.retire(now, now);
        Ok(())
    }
}

pub struct Update {
    pub slot: u8,
    pub number: u32,
    pub index: u64,
}

pub struct Report {
    pub run_id: u64,
    pub observed_at: i64,
    pub updates: Vec<Update>,
}

/// Bytes of one update entry: slot u8, number u32, index u64.
pub const UPDATE_BYTES: usize = 13;

struct Reader<'a> {
    b: &'a [u8],
    at: usize,
}

impl<'a> Reader<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8]> {
        let end = self.at.checked_add(n).ok_or(TredioError::BadReport)?;
        require!(end <= self.b.len(), TredioError::BadReport);
        let s = &self.b[self.at..end];
        self.at = end;
        Ok(s)
    }
    fn u8(&mut self) -> Result<u8> {
        Ok(self.take(1)?[0])
    }
    fn u32(&mut self) -> Result<u32> {
        Ok(u32::from_le_bytes(self.arr()?))
    }
    fn u64(&mut self) -> Result<u64> {
        Ok(u64::from_le_bytes(self.arr()?))
    }
    fn i64(&mut self) -> Result<i64> {
        Ok(i64::from_le_bytes(self.arr()?))
    }
    fn arr<const N: usize>(&mut self) -> Result<[u8; N]> {
        self.take(N)?.try_into().map_err(|_| error!(TredioError::BadReport))
    }
    fn done(&self) -> Result<()> {
        require!(self.at == self.b.len(), TredioError::BadReport);
        Ok(())
    }
}

/// report = domain(16) | registry(32) | run_id u64 | observed_at i64 | n u8 | n * update
pub fn parse_report(b: &[u8], registry: &Pubkey) -> Result<Report> {
    let mut r = Reader { b, at: 0 };
    require!(r.take(16)? == REPORT_DOMAIN, TredioError::BadReport);
    require!(r.take(32)? == registry.as_ref(), TredioError::BadReport);
    let run_id = r.u64()?;
    let observed_at = r.i64()?;
    let n = r.u8()? as usize;
    let mut updates = Vec::with_capacity(n);
    for _ in 0..n {
        updates.push(Update { slot: r.u8()?, number: r.u32()?, index: r.u64()? });
    }
    r.done()?;
    Ok(Report { run_id, observed_at, updates })
}

pub struct Listing {
    pub slot: u8,
    pub number: u32,
    pub observed_at: i64,
    pub index: u64,
    pub asset_class: u8,
    pub smart_money_confirmed: bool,
    pub surfacer: Pubkey,
    pub review_request_hash: [u8; 32],
    pub review_response_hash: [u8; 32],
    pub asset: [u8; 16],
    pub identifier: Vec<u8>,
}

/// listing = domain(17) | registry(32) | slot u8 | number u32 | observed_at i64 | index u64 |
/// asset_class u8 | smart_money u8 | surfacer(32) | review request hash(32) | review response
/// hash(32) | asset(16) | id_len u8 | identifier
pub fn parse_listing(b: &[u8], registry: &Pubkey) -> Result<Listing> {
    let mut r = Reader { b, at: 0 };
    require!(r.take(17)? == LISTING_DOMAIN, TredioError::BadReport);
    require!(r.take(32)? == registry.as_ref(), TredioError::BadReport);
    let slot = r.u8()?;
    let number = r.u32()?;
    let observed_at = r.i64()?;
    let index = r.u64()?;
    let asset_class = r.u8()?;
    let smart_money_confirmed = r.u8()? == 1;
    let surfacer = Pubkey::new_from_array(r.arr::<32>()?);
    let review_request_hash = r.arr::<32>()?;
    let review_response_hash = r.arr::<32>()?;
    let asset = r.arr::<16>()?;
    let len = r.u8()? as usize;
    let identifier = r.take(len)?.to_vec();
    r.done()?;
    Ok(Listing { slot, number, observed_at, index, asset_class, smart_money_confirmed, surfacer, review_request_hash, review_response_hash, asset, identifier })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clamp_vectors() {
        // A move of exactly the limit is not clamped; beyond it is; the floor is MIN_INDEX.
        assert_eq!(clamp_move(100_000_000, 150_000_000, 5_000).unwrap(), 150_000_000);
        assert_eq!(clamp_move(100_000_000, 150_000_001, 5_000).unwrap(), 150_000_000);
        assert_eq!(clamp_move(100_000_000, 10_000, 5_000).unwrap(), 50_000_000);
        assert_eq!(clamp_move(15_000, 10_000, 9_000).unwrap(), 10_000);
        assert_eq!(clamp_move(19_999, 10_000, 9_000).unwrap(), 10_000);
    }

    #[test]
    fn identifiers() {
        assert!(is_normalized(b"jensen-huang"));
        assert!(is_normalized(b"crypto:btc.2"));
        assert!(!is_normalized(b""));
        assert!(!is_normalized(b"Jensen"));
        assert!(!is_normalized(&[b'a'; 65]));
    }

    #[test]
    fn layout_is_stable() {
        assert_eq!(std::mem::size_of::<Slot>(), 2888 + 96 * 8);
        assert_eq!(std::mem::size_of::<Registry>() % 8, 0);
        // A settled entry keeps its 24 bytes: a capture written before the count reads as state 1
        // or 2 (its old u64's low byte), held 0, refs 0.
        assert_eq!(std::mem::size_of::<Settled>(), 24);
        let mut old = [0u8; 24];
        old[16..24].copy_from_slice(&SETTLED_FINAL_V0.to_le_bytes());
        let s: Settled = bytemuck::cast(old);
        assert_eq!((s.state, s.held, s.refs), (SETTLED_FINAL, 0, 0));
    }

    /// The state an entry written before the count stored as a u64.
    const SETTLED_FINAL_V0: u64 = 1;

    fn slot() -> Box<Slot> {
        let mut s: Box<Slot> = Box::new(bytemuck::Zeroable::zeroed());
        s.number = 1;
        s.status = STATUS_ACTIVE;
        s.index = 40 * INDEX_SCALE;
        s
    }

    const TOLERANCE: i64 = 900;

    #[test]
    fn a_capture_is_held_until_its_series_settles() {
        let mut s = slot();
        let day = 86_400;
        s.register_expiry(day, 0).unwrap();
        s.capture_settlements(day + 10, day + 10, 45 * INDEX_SCALE, TOLERANCE);
        // Hundreds of short series open, capture and settle; the day's capture stays.
        let mut t = day + 10;
        for _ in 0..500 {
            s.register_expiry(t + 600, t).unwrap();
            t += 601;
            s.capture_settlements(t, t, 41 * INDEX_SCALE, TOLERANCE);
            s.release(t - 1);
        }
        assert_eq!(s.settlement_of(day), (true, 45 * INDEX_SCALE));
        s.release(day);
        assert_eq!(s.live_settlements(t), 0, "nothing is held once every series settled");
    }

    #[test]
    fn a_trend_holds_at_most_its_store_of_unsettled_series() {
        let mut s = slot();
        for k in 0..SETTLED_LEN as i64 {
            s.register_expiry(1_000 + k, 0).unwrap();
        }
        assert!(s.register_expiry(5_000, 0).is_err(), "a 33rd unsettled series would push a capture out");
        s.capture_settlements(1_500, 1_500, 41 * INDEX_SCALE, TOLERANCE);
        assert!(s.register_expiry(5_000, 1_500).is_err(), "captured but unsettled series still count");
        s.release(1_000);
        s.register_expiry(5_000, 1_500).unwrap();
        assert_eq!(s.settlement_of(1_031), (true, 41 * INDEX_SCALE));
    }

    #[test]
    fn series_sharing_an_expiry_each_hold_it() {
        let mut s = slot();
        s.register_expiry(1_000, 0).unwrap();
        s.register_expiry(1_000, 0).unwrap();
        s.capture_settlements(1_010, 1_010, 42 * INDEX_SCALE, TOLERANCE);
        assert_eq!(s.settled.iter().filter(|e| e.state != SETTLED_EMPTY).count(), 1);
        s.release(1_000);
        assert!(s.settled.iter().any(|e| e.expiry == 1_000 && e.is_live(1_010)), "the second series still holds it");
        s.release(1_000);
        assert_eq!(s.live_settlements(1_010), 0);
    }

    #[test]
    fn retiring_settles_every_waiting_expiry() {
        let mut s = slot();
        s.register_expiry(1_000, 0).unwrap();
        s.register_expiry(9_000, 0).unwrap();
        // No report since 500: retired at 5,000, the 1,000 expiry had no observation, the 9,000 one settles at the final index.
        s.retire(5_000, 5_000);
        assert_eq!(s.pending_count, 0);
        assert_eq!(s.settlement_of(1_000), (false, 0));
        assert_eq!(s.settlement_of(9_000), (true, 40 * INDEX_SCALE));
        assert_eq!(s.live_settlements(5_000), 2, "both wait for their series");
    }

    #[test]
    fn entries_from_before_the_count_are_kept_for_their_hold() {
        let mut s = slot();
        // A full ring of captures written before the count, the newest expiring at 32,000.
        for k in 0..SETTLED_LEN {
            s.settled[k] = Settled { expiry: 1_000 * (k as i64 + 1), value: 7, state: SETTLED_FINAL, held: 0, _pad: [0; 2], refs: 0 };
        }
        assert!(s.register_expiry(40_000, 40_000).is_err(), "all 32 may still be read");
        let later = 1_000 + LEGACY_HOLD;
        s.register_expiry(later + 600, later).unwrap();
        s.capture_settlements(later + 610, later + 610, 9, TOLERANCE);
        assert_eq!(s.settlement_of(1_000), (false, 0), "the oldest, past its hold, made room");
        assert_eq!(s.settlement_of(2_000), (true, 7));
        assert_eq!(s.settlement_of(later + 600), (true, 9));
        // Settling one of them frees it at once.
        s.release(2_000);
        assert!(!s.settled.iter().any(|e| e.expiry == 2_000 && e.is_live(later)));
    }

    /// Random opens, reports, settlements and retirements: every series that settles reads exactly
    /// the first observation after its expiry (or voids without one), whenever it settles.
    #[test]
    fn random_sequences_settle_every_series_at_its_capture() {
        let mut seed = 0x9e37_79b9_7f4a_7c15u64;
        let mut rnd = |n: u64| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed % n
        };
        const VOID_GRACE: i64 = 2 * 86_400;
        let mut settled_total = 0;
        for _ in 0..200 {
            let mut s = slot();
            let mut now = 0i64;
            let mut last_obs = 0i64;
            // Each series: its expiry, and once settled, what it settled at (None for void).
            let mut series: Vec<(i64, Option<Option<u64>>)> = vec![];
            // The model: each expiry's settlement once known (Some(None) when missed).
            let mut truth: Vec<(i64, Option<Option<u64>>)> = vec![];
            for _ in 0..300 {
                let pick = rnd(20);
                let retired = s.status == STATUS_RETIRED;
                if pick < 6 && !retired {
                    let window = [600, 900, 3_600, 86_400][rnd(4) as usize];
                    if s.register_expiry(now + window, now).is_ok() {
                        series.push((now + window, None));
                        if !truth.iter().any(|(e, _)| *e == now + window) {
                            truth.push((now + window, None));
                        }
                    } else {
                        assert!(s.live_settlements(now) >= SETTLED_LEN, "refused only when full");
                    }
                } else if pick < 13 && !retired {
                    now += 1 + rnd(1_200) as i64;
                    let value = (1 + rnd(100)) * INDEX_SCALE;
                    for (e, v) in truth.iter_mut() {
                        if v.is_none() && *e <= now && *e > last_obs {
                            *v = Some((now <= *e + TOLERANCE).then_some(value));
                        }
                    }
                    s.index = value;
                    s.capture_settlements(now, now, value, TOLERANCE);
                    last_obs = now;
                } else if pick == 13 && !retired && rnd(10) == 0 {
                    for (e, v) in truth.iter_mut() {
                        if v.is_none() {
                            *v = Some((*e >= now).then_some(s.index));
                        }
                    }
                    s.retire(now, now);
                } else {
                    if retired || pick == 19 {
                        now += rnd(86_400) as i64;
                    }
                    // Settle a random expired series, as `settle_series` does (void only after the grace).
                    let open: Vec<usize> = (0..series.len()).filter(|&k| series[k].1.is_none() && series[k].0 <= now).collect();
                    if open.is_empty() {
                        continue;
                    }
                    let k = open[rnd(open.len() as u64) as usize];
                    let (finalized, value) = s.settlement_of(series[k].0);
                    if !finalized && now < series[k].0 + VOID_GRACE {
                        continue;
                    }
                    series[k].1 = Some(finalized.then_some(value));
                    s.release(series[k].0);
                }
            }
            for (e, got) in &series {
                let Some(got) = got else { continue };
                settled_total += 1;
                let want = truth.iter().find(|(x, _)| x == e).and_then(|(_, v)| *v).flatten();
                assert_eq!(*got, want, "expiry {e} settled at its first observation, or void without one");
            }
        }
        assert!(settled_total > 1_000, "{settled_total} series settled");
    }
}
