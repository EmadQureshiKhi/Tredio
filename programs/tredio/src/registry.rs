//! The attention index: trend listings and index reports, accepted only with signatures from at
//! least `threshold` of the registry's signer set; per-trend clamps, staleness, lifecycle
//! (Active, Cooling, Retired) and settlement capture at the first observation after an expiry.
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
pub const MAX_INDEX: u64 = 1_000 * INDEX_SCALE;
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
            && (MIN_INDEX as i64..=(MAX_INDEX / 10) as i64).contains(&p.attention_floor)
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

#[zero_copy]
#[repr(C)]
#[derive(Default, Debug)]
pub struct Settled {
    pub expiry: i64,
    pub value: u64,
    /// 1 when captured, 2 when the first observation came too late (missed).
    pub state: u64,
}

pub const SETTLED_FINAL: u64 = 1;
pub const SETTLED_MISSED: u64 = 2;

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

    fn push_settled(&mut self, s: Settled) {
        let i = (self.settled_head as usize + self.settled_len as usize) % SETTLED_LEN;
        self.settled[i] = s;
        if (self.settled_len as usize) < SETTLED_LEN {
            self.settled_len += 1;
        } else {
            self.settled_head = ((self.settled_head as usize + 1) % SETTLED_LEN) as u8;
        }
    }

    /// Records `expiry` for settlement capture (deduplicated, sorted).
    pub fn register_expiry(&mut self, expiry: i64) -> Result<()> {
        let n = self.pending_count as usize;
        if self.pending[..n].contains(&expiry) {
            return Ok(());
        }
        require!(n < MAX_PENDING_EXPIRIES, TredioError::TooManyExpiries);
        let at = self.pending[..n].iter().position(|e| *e > expiry).unwrap_or(n);
        self.pending.copy_within(at..n, at + 1);
        self.pending[at] = expiry;
        self.pending_count += 1;
        Ok(())
    }

    /// The first accepted observation at or after each due expiry settles it, if it is within the
    /// tolerance; a later one marks it missed. Either way the expiry leaves the pending list.
    /// An expiry is due only once the chain's clock has also passed it, so an observation dated
    /// slightly in the future can never fix a settlement while the series still trades.
    fn capture_settlements(&mut self, observed_at: i64, now: i64, value: u64, tolerance: i64) {
        let n = self.pending_count as usize;
        let cutoff = observed_at.min(now);
        let due = self.pending[..n].iter().take_while(|e| **e <= cutoff).count();
        for k in 0..due {
            let expiry = self.pending[k];
            let missed = observed_at > expiry.saturating_add(tolerance);
            self.push_settled(Settled { expiry, value: if missed { 0 } else { value }, state: if missed { SETTLED_MISSED } else { SETTLED_FINAL } });
            emit!(SettlementCaptured { number: self.number, expiry, value, missed, first_observation: observed_at });
        }
        self.pending.copy_within(due..n, 0);
        self.pending_count = (n - due) as u8;
    }

    fn evaluate_lifecycle(&mut self, floor: u64, p: &Params, at: i64) {
        let below = self.index < floor;
        if !below {
            self.below_floor_since = 0;
        } else if self.below_floor_since == 0 {
            self.below_floor_since = at;
        }
        match self.status {
            STATUS_ACTIVE if below && at - self.below_floor_since >= p.cooling_window => self.set_status(STATUS_COOLING, at),
            STATUS_COOLING if !below => self.set_status(STATUS_ACTIVE, at),
            STATUS_COOLING if at - self.status_since >= p.retire_window => self.set_status(STATUS_RETIRED, at),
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
    /// after its retirement at its final index.
    pub fn settlement_of(&self, expiry: i64) -> (bool, u64) {
        for k in 0..self.settled_len as usize {
            let s = &self.settled[(self.settled_head as usize + k) % SETTLED_LEN];
            if s.expiry == expiry && s.state == SETTLED_FINAL {
                return (true, s.value);
            }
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

    /// Applies a report's updates. Whole-report refusals: an old run id, or an observation time
    /// outside `[now - max_report_age, now + max_future_skew]`; a failing item is skipped and logged.
    pub fn apply_report(&mut self, r: &Report, now: i64, signers: u8) -> Result<()> {
        require!(r.run_id > self.last_run_id, TredioError::StaleRun);
        let p = self.params;
        require!(
            r.observed_at.saturating_add(p.max_report_age) >= now && r.observed_at <= now.saturating_add(p.max_future_skew),
            TredioError::BadObservationTime
        );
        self.last_run_id = r.run_id;
        let (mut updated, mut rejected) = (0u8, 0u8);
        for u in &r.updates {
            let reason = self.update(u, r.observed_at, now, r.run_id, &p)?;
            if reason == 0 {
                updated += 1;
            } else {
                rejected += 1;
                emit!(ItemRejected { slot: u.slot, number: u.number, reason });
            }
        }
        emit!(ReportProcessed { run_id: r.run_id, observed_at: r.observed_at, updated, rejected, signers });
        Ok(())
    }

    fn update(&mut self, u: &Update, observed_at: i64, now: i64, run: u64, p: &Params) -> Result<u8> {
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
        let applied = clamp_move(t.index, u.index, p.max_move_bps as u64)?;
        t.index = applied;
        t.raw = u.index;
        t.updated_at = observed_at;
        t.peak = t.peak.max(applied);
        emit!(IndexUpdated { number: t.number, slot: u.slot, index: applied, raw: u.index, peak: t.peak, observed_at, clamped: applied != u.index });
        t.push_history(observed_at, applied, run);
        t.capture_settlements(observed_at, now, applied, p.settlement_tolerance);
        t.evaluate_lifecycle(p.attention_floor as u64, p, observed_at);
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

    /// Anyone may retire a trend whose index stopped updating, or one cooling for the full window.
    pub fn poke(&mut self, slot: u8, number: u32, now: i64) -> Result<()> {
        let p = self.params;
        let t = self.slot_of_mut(slot, number)?;
        require!(t.status != STATUS_RETIRED, TredioError::NothingToPoke);
        let stale = now.saturating_sub(t.updated_at) >= p.stale_retire_window;
        let cooled = t.status == STATUS_COOLING && now.saturating_sub(t.status_since) >= p.retire_window;
        require!(stale || cooled, TredioError::NothingToPoke);
        t.set_status(STATUS_RETIRED, now);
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
    }
}
