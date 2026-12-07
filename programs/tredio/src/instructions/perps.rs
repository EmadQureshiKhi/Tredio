//! Attention perps: a long or short on a trend's index, isolated margin up to 3x, 10% maintenance,
//! skew funding, the pool as counterparty, an open-interest cap scaled by attention, permissionless
//! liquidation, and a shortfall shared first come, first served until the pool's extension turns the
//! haircut on: then insurance covers a shortfall first and past it every close is paid the same share
//! of its claim, in any order (`pool.rs`).
//!
//! Each side's exposure at a fill may reach its share of the pool: the pool's cash times
//! `OI_POOL_MULTIPLE` over the live trends, scaled by the index over 100 points (never below
//! `MIN_ATTENTION_FACTOR`), and at most the pool's `max_oi_per_side`, which only the admin sets
//! (`init_pool`, `set_max_oi`). A side's exposure is what it could ask of the pool from the fill's
//! index (`exposure`): the shorts' notional, since the index cannot fall below 0, and for the longs
//! the larger of their notional and their contracts times the room to the top of the scale, since
//! no report may carry more than `MAX_INDEX`.
//!
//! One contract (1e18 units of `qty`) is worth 1 USDC per index point.
//!
//! Every open and close is two steps, so nobody trades against the pool at a value already known
//! to be stale: `request_perp` records the order with the registry's current run id and escrows
//! the margin; `execute_perp` (anyone; the keeper) fills it at the first index a newer report set,
//! read from the registry's history even if later reports exist. A request cannot be cancelled;
//! an open is refunded if no newer report arrives before its deadline (with `RULE_OPEN_FILLS`, one
//! answered by a report observed by its deadline always fills, however late it is executed), and a close always completes
//! (at the worse of the oldest and latest checkpoints if its report left the history before anyone
//! executed it, so waiting is never worth anything to its owner). While a report's raw value
//! is more than `GAP_BPS` away from its clamped index, the next reports' direction is known, so
//! new positions in that direction are refused until the index catches up.
//!
//! PDA seeds:
//! - `["perp", trend number]`: a trend's perp market (funding state).
//! - `["pool"]`: the pool.
//! - `["position", account, seq]`: a request or an open position.
//! - `["earn", surfacer]`: curation rewards owed to whoever surfaced a trend.
use anchor_lang::prelude::*;

use crate::error::TredioError;
use crate::ext::{self, PoolExt, RULE_HAIRCUT, RULE_OPEN_FILLS};
use crate::instructions::pool::{self, HaircutApplied};
use crate::math::{mul_div_ceil, mul_div_floor, UWAD};
use crate::registry::{Fill, Registry, Trend, INDEX_SCALE, MAX_INDEX, STATUS_ACTIVE, STATUS_RETIRED};
use crate::state::{action, pause, Config, TradingAccount};

const ONE_USDC: u128 = 1_000_000;
const BPS: u128 = 10_000;
pub const MAX_LEVERAGE_BPS: u32 = 30_000;
pub const MAINTENANCE_MARGIN_BPS: u128 = 1_000;
pub const TRADE_FEE_BPS: u128 = 10;
pub const LIQUIDATION_REWARD_BPS: u128 = 100;
/// What a keeper earns for removing a position with nothing left (paid by the pool, if it can).
pub const BAD_DEBT_REWARD: u128 = 100_000;
pub const POOL_FEE_SHARE_BPS: u128 = 6_000;
pub const CURATION_FEE_SHARE_BPS: u128 = 1_500;
pub const FUNDING_RATE_PER_SEC_AT_FULL_SKEW: u128 = 500_000_000_000;
/// Each side's open interest may reach this many times the pool's cash, at full attention.
pub const OI_POOL_MULTIPLE: u128 = 2;
/// The index at which attention counts in full: the top of the 0 to 100 scale.
pub const ATTENTION_REFERENCE_INDEX: u64 = 100 * INDEX_SCALE;
/// The least attention counts for (WAD): a fifth, so a quiet trend keeps a little capacity.
pub const MIN_ATTENTION_FACTOR: u128 = UWAD / 5;
/// The bounds of the admin's ceiling on each side's open interest: 1,000 to 100,000,000 USDC.
pub const MIN_MAX_OI_PER_SIDE: u64 = 1_000 * 1_000_000;
pub const MAX_MAX_OI_PER_SIDE: u64 = 100_000_000 * 1_000_000;
pub const MIN_MARGIN: u128 = ONE_USDC;
pub const MAX_POSITIONS_PER_OWNER: u8 = 32;
/// How long a request waits for a newer report before it can be refunded.
pub const REQUEST_TTL: i64 = 180;
/// Raw-to-clamped gap beyond which opens in the gap's direction wait.
pub const GAP_BPS: u128 = 100;

pub const PENDING_OPEN: u8 = 0;
pub const OPEN_POSITION: u8 = 1;
pub const PENDING_CLOSE: u8 = 2;

#[account]
#[derive(InitSpace)]
pub struct PerpMarket {
    pub trend_number: u32,
    pub long_qty: u128,
    pub short_qty: u128,
    /// Cumulative funding per contract (USDC x 1e18), positive = owed by that side.
    pub cum_long: i128,
    pub cum_short: i128,
    pub last_time: i64,
    pub last_mark: u64,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Pool {
    /// Realised pool cash (USDC).
    pub cash: u64,
    pub total_margin: u64,
    pub max_oi_per_side: u64,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct PerpPosition {
    pub account: Pubkey,
    pub seq: u64,
    pub trend_number: u32,
    pub slot: u8,
    pub state: u8,
    pub is_long: bool,
    pub leverage_bps: u32,
    pub acceptable_index: u64,
    /// The registry's last run id when the pending request was made.
    pub request_run: u64,
    pub deadline: i64,
    pub entry_index: u64,
    pub qty: u128,
    /// USDC: escrowed for a pending open, net margin once open.
    pub margin: u64,
    pub entry_funding: i128,
    pub opened_at: i64,
    pub rent_payer: Pubkey,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Earner {
    pub owner: Pubkey,
    pub claimable: u64,
    pub earned: u64,
    pub bump: u8,
}

#[event]
pub struct PerpRequested {
    pub account: Pubkey,
    pub seq: u64,
    pub trend_number: u32,
    pub close: bool,
    pub is_long: bool,
    pub margin: u64,
    pub leverage_bps: u32,
    pub acceptable_index: u64,
    pub request_run: u64,
}

#[event]
pub struct PerpRefunded {
    pub account: Pubkey,
    pub seq: u64,
    /// 1 no newer report in time; 2 price not acceptable; 3 trend not active; 4 margin too small;
    /// 5 size too small; 6 open interest cap; 7 the index is still catching up a clamped move;
    /// 8 the trend's slot was listed again before the open was answered.
    pub reason: u8,
    pub margin: u64,
}

#[event]
pub struct PositionOpened {
    pub account: Pubkey,
    pub seq: u64,
    pub trend_number: u32,
    pub is_long: bool,
    pub qty: u128,
    pub margin: u64,
    pub entry_index: u64,
    pub fee: u64,
    pub fill_run: u64,
}

#[event]
pub struct PositionClosed {
    pub account: Pubkey,
    pub seq: u64,
    pub trend_number: u32,
    pub exit_index: u64,
    pub pnl: i64,
    pub funding: i64,
    pub fee: u64,
    pub payout: u64,
    pub retired: bool,
}

#[event]
pub struct PositionLiquidated {
    pub account: Pubkey,
    pub seq: u64,
    pub liquidator: Pubkey,
    pub exit_index: u64,
    pub equity: i64,
    pub reward: u64,
}

#[event]
pub struct SocializedLoss {
    pub account: Pubkey,
    pub seq: u64,
    pub shortfall: u64,
}

#[event]
pub struct FundingAccrued {
    pub trend_number: u32,
    pub cum_long: i128,
    pub cum_short: i128,
    pub mark: u64,
    pub at: i64,
}

#[event]
pub struct CurationAccrued {
    pub trend_number: u32,
    pub surfacer: Pubkey,
    pub amount: u64,
}

#[event]
pub struct PoolDeposit {
    pub from: Pubkey,
    pub amount: u64,
    pub cash: u64,
}

#[event]
pub struct MaxOiChanged {
    pub previous: u64,
    pub max_oi_per_side: u64,
}

fn ov() -> Error {
    error!(TredioError::Overflow)
}

fn to_u64(v: u128) -> Result<u64> {
    u64::try_from(v).map_err(|_| ov())
}

pub fn notional(qty: u128, index: u64) -> Result<u128> {
    mul_div_floor(qty, (index as u128).checked_mul(ONE_USDC).ok_or_else(ov)?, UWAD * INDEX_SCALE as u128)
}

/// The most notional (USDC) one side of one trend's market may hold at `index`, with `live` trends
/// sharing the pool: `pool` cash times `OI_POOL_MULTIPLE` over `live`, times the index over
/// `ATTENTION_REFERENCE_INDEX` (at least `MIN_ATTENTION_FACTOR`, at most the whole), and never above
/// `max_per_side`. So each side's open interest across every trend together stays within
/// `OI_POOL_MULTIPLE` times the pool's cash at the fills, however many trends are listed.
pub fn oi_cap(pool: u128, max_per_side: u128, index: u64, live: u32) -> Result<u128> {
    let attention = index.min(ATTENTION_REFERENCE_INDEX) as u128;
    let factor = mul_div_floor(attention, UWAD, ATTENTION_REFERENCE_INDEX as u128)?.max(MIN_ATTENTION_FACTOR);
    let share = pool.checked_mul(OI_POOL_MULTIPLE).ok_or_else(ov)? / (live.max(1) as u128);
    Ok(mul_div_floor(share, factor, UWAD)?.min(max_per_side))
}

/// What one side of a trend's market holding `qty` could ask of the pool from `index`, in USDC: for
/// shorts their notional (the index cannot fall below 0, so that is the most they can gain); for
/// longs the larger of their notional and `qty` times the room to `MAX_INDEX` (the most they can gain),
/// so a long near the bottom of the scale, whose notional is small but whose gain is not, is capped by
/// its gain. Measured from the fill's index: what the side has already gained or lost is in the pool's
/// unrealised result, not here.
pub fn exposure(is_long: bool, qty: u128, index: u64) -> Result<u128> {
    let held = notional(qty, index)?;
    if !is_long {
        return Ok(held);
    }
    Ok(held.max(notional(qty, MAX_INDEX.saturating_sub(index))?))
}

/// The fee to close `qty` at `index`, rounded up.
pub fn close_fee(qty: u128, index: u64) -> Result<u128> {
    mul_div_ceil(notional(qty, index)?, TRADE_FEE_BPS, BPS)
}

/// The equity a position of `qty` at `index` must keep above to stay open, rounded up.
pub fn maintenance(qty: u128, index: u64) -> Result<u128> {
    mul_div_ceil(notional(qty, index)?, MAINTENANCE_MARGIN_BPS, BPS)
}

/// Funding rate per second (WAD), positive when longs pay shorts.
pub fn rate(long_qty: u128, short_qty: u128) -> Result<i128> {
    let total = long_qty.checked_add(short_qty).ok_or_else(ov)?;
    if total == 0 || long_qty == short_qty {
        return Ok(0);
    }
    let r = mul_div_floor(long_qty.abs_diff(short_qty), FUNDING_RATE_PER_SEC_AT_FULL_SKEW, total)?.min(FUNDING_RATE_PER_SEC_AT_FULL_SKEW) as i128;
    Ok(if long_qty > short_qty { r } else { -r })
}

/// Cumulative funding up to `now` at the stored mark. Each contract of the larger side pays the rate,
/// rounded up; each contract of the smaller side receives the same rate, rounded down. The pool carries
/// the skew between them and keeps the rest (the larger side's funding on contracts the smaller side
/// does not match), so a tiny position on the smaller side earns the rate on its own size, not the
/// larger side's whole stream (review of 2026-12-04); funding paid while the smaller side is empty
/// stays with the pool too.
pub fn pending_cumulative(m: &PerpMarket, now: i64) -> Result<(i128, i128)> {
    let (mut cl, mut cs) = (m.cum_long, m.cum_short);
    if m.last_time == 0 || now <= m.last_time {
        return Ok((cl, cs));
    }
    let r = rate(m.long_qty, m.short_qty)?;
    if r == 0 {
        return Ok((cl, cs));
    }
    let dt = (now - m.last_time) as u128;
    let x = r.unsigned_abs().checked_mul(dt).ok_or_else(ov)?;
    let y = (m.last_mark as u128).checked_mul(ONE_USDC).ok_or_else(ov)?;
    let paid = i128::try_from(mul_div_ceil(x, y, INDEX_SCALE as u128)?).map_err(|_| ov())?;
    let received = i128::try_from(mul_div_floor(x, y, INDEX_SCALE as u128)?).map_err(|_| ov())?;
    if r > 0 {
        cl = cl.checked_add(paid).ok_or_else(ov)?;
        if m.short_qty > 0 {
            cs = cs.checked_sub(received).ok_or_else(ov)?;
        }
    } else {
        cs = cs.checked_add(paid).ok_or_else(ov)?;
        if m.long_qty > 0 {
            cl = cl.checked_sub(received).ok_or_else(ov)?;
        }
    }
    Ok((cl, cs))
}

pub fn funding_owed(qty: u128, delta: i128) -> Result<i128> {
    Ok(if delta >= 0 {
        i128::try_from(mul_div_ceil(qty, delta as u128, UWAD * UWAD)?).map_err(|_| ov())?
    } else {
        -i128::try_from(mul_div_floor(qty, delta.unsigned_abs(), UWAD * UWAD)?).map_err(|_| ov())?
    })
}

/// Gains round down and losses round up, in the pool's favour.
pub fn pnl_of(is_long: bool, qty: u128, entry: u64, index: u64) -> Result<i128> {
    let mv = index.abs_diff(entry) as u128;
    let gain = (index >= entry) == is_long;
    let d = UWAD * INDEX_SCALE as u128;
    let x = qty.checked_mul(mv).ok_or_else(ov)?;
    let amount = if gain { mul_div_floor(x, ONE_USDC, d)? } else { mul_div_ceil(x, ONE_USDC, d)? };
    let a = i128::try_from(amount).map_err(|_| ov())?;
    Ok(if gain { a } else { -a })
}

/// The fee split: 60% to the pool, 15% to curation, the rest (and the rounding) to the protocol.
pub fn split_fee(fee: u128) -> (u128, u128, u128) {
    let to_pool = fee * POOL_FEE_SHARE_BPS / BPS;
    let to_curation = fee * CURATION_FEE_SHARE_BPS / BPS;
    (to_pool, to_curation, fee - to_pool - to_curation)
}

/// Net margin, fee, notional and quantity for an open of `margin` at `leverage_bps` and `index`.
pub fn open_terms(margin: u128, leverage_bps: u32, index: u64) -> Result<(u128, u128, u128, u128)> {
    let net = mul_div_floor(margin, BPS * BPS, BPS * BPS + leverage_bps as u128 * TRADE_FEE_BPS)?;
    let fee = margin - net;
    let notional_usdc = net * leverage_bps as u128 / BPS;
    let qty = mul_div_floor(notional_usdc, UWAD, index as u128)?;
    Ok((net, fee, notional_usdc, qty))
}

fn accrue(m: &mut PerpMarket, mark: u64, now: i64, update_mark: bool) -> Result<()> {
    let (cl, cs) = pending_cumulative(m, now)?;
    m.cum_long = cl;
    m.cum_short = cs;
    if now > m.last_time {
        m.last_time = now;
    }
    if update_mark || m.last_mark == 0 {
        m.last_mark = mark;
    }
    emit!(FundingAccrued { trend_number: m.trend_number, cum_long: cl, cum_short: cs, mark: m.last_mark, at: now });
    Ok(())
}

fn equity_of(p: &PerpPosition, m: &PerpMarket, index: u64) -> Result<(i128, i128, i128)> {
    let cum = if p.is_long { m.cum_long } else { m.cum_short };
    let funding = funding_owed(p.qty, cum.checked_sub(p.entry_funding).ok_or_else(ov)?)?;
    let pnl = pnl_of(p.is_long, p.qty, p.entry_index, index)?;
    let equity = (p.margin as i128).checked_add(pnl).ok_or_else(ov)?.checked_sub(funding).ok_or_else(ov)?;
    Ok((equity, pnl, funding))
}

/// Books a fee: the pool share to the pool, the curation share to the trend's surfacer (or the
/// protocol when nobody surfaced it), the rest to the protocol, less the insurance share of the pool's
/// extension (0 until the admin sets it).
fn book_fee(fee: u128, pool: &mut Pool, config: &mut Config, trend: &mut Trend, earner: &mut Earner, ext: Option<&mut PoolExt>) -> Result<()> {
    let (to_pool, to_curation, mut to_protocol) = split_fee(fee);
    if let Some(e) = ext {
        let ins = pool::insurance_share(fee, to_protocol, e.insurance_fee_bps);
        e.insurance = e.insurance.checked_add(to_u64(ins)?).ok_or_else(ov)?;
        to_protocol -= ins;
    }
    pool.cash = pool.cash.checked_add(to_u64(to_pool)?).ok_or_else(ov)?;
    let mut protocol = to_protocol;
    if trend.surfacer == Pubkey::default() {
        protocol += to_curation;
    } else if to_curation > 0 {
        let c = to_u64(to_curation)?;
        earner.owner = trend.surfacer;
        earner.claimable = earner.claimable.checked_add(c).ok_or_else(ov)?;
        earner.earned = earner.earned.checked_add(c).ok_or_else(ov)?;
        emit!(CurationAccrued { trend_number: trend.number, surfacer: trend.surfacer, amount: c });
    }
    config.fees = config.fees.checked_add(to_u64(protocol)?).ok_or_else(ov)?;
    Ok(())
}

#[derive(Accounts)]
pub struct InitPool<'info> {
    #[account(seeds = [b"config"], bump = config.bump, has_one = admin @ TredioError::NotAdmin)]
    pub config: Box<Account<'info, Config>>,
    #[account(init, payer = admin, space = 8 + Pool::INIT_SPACE, seeds = [b"pool"], bump)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut)]
    pub admin: Signer<'info>,
    pub system_program: Program<'info, System>,
}

fn check_max_oi(max_oi_per_side: u64) -> Result<()> {
    require!((MIN_MAX_OI_PER_SIDE..=MAX_MAX_OI_PER_SIDE).contains(&max_oi_per_side), TredioError::BadParams);
    Ok(())
}

pub fn init_pool(ctx: Context<InitPool>, max_oi_per_side: u64) -> Result<()> {
    check_max_oi(max_oi_per_side)?;
    let p = &mut ctx.accounts.pool;
    p.max_oi_per_side = max_oi_per_side;
    p.bump = ctx.bumps.pool;
    Ok(())
}

#[derive(Accounts)]
pub struct AdminPool<'info> {
    #[account(seeds = [b"config"], bump = config.bump, has_one = admin @ TredioError::NotAdmin)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [b"pool"], bump = pool.bump)]
    pub pool: Box<Account<'info, Pool>>,
    pub admin: Signer<'info>,
}

/// The admin changes the ceiling on each side's open interest, within `init_pool`'s bounds. It
/// applies to opens filled from then on; open positions are never touched.
pub fn set_max_oi(ctx: Context<AdminPool>, max_oi_per_side: u64) -> Result<()> {
    check_max_oi(max_oi_per_side)?;
    let p = &mut ctx.accounts.pool;
    let previous = p.max_oi_per_side;
    p.max_oi_per_side = max_oi_per_side;
    emit!(MaxOiChanged { previous, max_oi_per_side });
    Ok(())
}

#[derive(Accounts)]
pub struct DepositPool<'info> {
    #[account(seeds = [b"pool"], bump = pool.bump, mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut)]
    pub account: Box<Account<'info, TradingAccount>>,
    pub owner: Signer<'info>,
}

/// The owner of a trading account adds USDC from it to the pool. It backs traders and cannot be
/// withdrawn (the pool has no shares).
pub fn deposit_pool(ctx: Context<DepositPool>, amount: u64) -> Result<()> {
    require!(amount > 0, TredioError::ZeroAmount);
    let a = &mut ctx.accounts.account;
    require!(a.is_owner(&ctx.accounts.owner.key()), TredioError::NotAuthorized);
    a.debit(amount)?;
    let p = &mut ctx.accounts.pool;
    p.cash = p.cash.checked_add(amount).ok_or_else(ov)?;
    emit!(PoolDeposit { from: a.key(), amount, cash: p.cash });
    Ok(())
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug)]
pub struct PerpRequest {
    pub trend_number: u32,
    pub slot: u8,
    pub is_long: bool,
    pub margin: u64,
    pub leverage_bps: u32,
    pub acceptable_index: u64,
}

#[derive(Accounts)]
pub struct RequestOpen<'info> {
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(address = config.registry)]
    pub registry: AccountLoader<'info, Registry>,
    #[account(mut)]
    pub account: Box<Account<'info, TradingAccount>>,
    #[account(init, payer = payer, space = 8 + PerpPosition::INIT_SPACE, seeds = [b"position", account.key().as_ref(), account.perp_seq.to_le_bytes().as_ref()], bump)]
    pub position: Box<Account<'info, PerpPosition>>,
    pub signer: Signer<'info>,
    #[account(mut)]
    pub payer: Signer<'info>,
    pub system_program: Program<'info, System>,
}

/// Requests an open; the margin (fee included) is escrowed now and counts toward a session's cap.
pub fn request_open(ctx: Context<RequestOpen>, r: PerpRequest) -> Result<()> {
    require!(ctx.accounts.config.paused & pause::PERPS == 0, TredioError::Paused);
    require!(r.leverage_bps > 0 && r.leverage_bps <= MAX_LEVERAGE_BPS, TredioError::BadLeverage);
    require!(r.margin > 0, TredioError::ZeroAmount);
    let now = Clock::get()?.unix_timestamp;
    let reg = ctx.accounts.registry.load()?;
    let t = reg.slot_of(r.slot, r.trend_number)?;
    require!(t.status == STATUS_ACTIVE, TredioError::TrendNotActive);
    require!(t.is_fresh(reg.params.staleness_limit, now), TredioError::IndexStale);
    let a = &mut ctx.accounts.account;
    require!(a.open_perps < MAX_POSITIONS_PER_OWNER, TredioError::TooManyPositions);
    a.authorize(&ctx.accounts.signer.key(), action::PERP_ORDER, r.margin, now)?;
    a.debit(r.margin)?;
    a.open_perps += 1;
    let seq = a.perp_seq;
    a.perp_seq = seq.checked_add(1).ok_or_else(ov)?;
    let p = &mut ctx.accounts.position;
    p.account = a.key();
    p.seq = seq;
    p.trend_number = r.trend_number;
    p.slot = r.slot;
    p.state = PENDING_OPEN;
    p.is_long = r.is_long;
    p.leverage_bps = r.leverage_bps;
    p.acceptable_index = r.acceptable_index;
    p.request_run = reg.last_run_id;
    p.deadline = now + REQUEST_TTL;
    p.margin = r.margin;
    p.rent_payer = ctx.accounts.payer.key();
    p.bump = ctx.bumps.position;
    emit!(PerpRequested {
        account: p.account,
        seq,
        trend_number: r.trend_number,
        close: false,
        is_long: r.is_long,
        margin: r.margin,
        leverage_bps: r.leverage_bps,
        acceptable_index: r.acceptable_index,
        request_run: p.request_run
    });
    Ok(())
}

#[derive(Accounts)]
pub struct RequestClose<'info> {
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(address = config.registry)]
    pub registry: AccountLoader<'info, Registry>,
    #[account(mut)]
    pub account: Box<Account<'info, TradingAccount>>,
    #[account(mut, has_one = account @ TredioError::NotAuthorized, seeds = [b"position", account.key().as_ref(), position.seq.to_le_bytes().as_ref()], bump = position.bump)]
    pub position: Box<Account<'info, PerpPosition>>,
    pub signer: Signer<'info>,
}

/// Requests a close at the next report; allowed while the trend is Active or Cooling.
pub fn request_close(ctx: Context<RequestClose>, acceptable_index: u64) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    ctx.accounts.account.authorize(&ctx.accounts.signer.key(), action::PERP_ORDER, 0, now)?;
    let reg = ctx.accounts.registry.load()?;
    let p = &mut ctx.accounts.position;
    require!(p.state == OPEN_POSITION, TredioError::NotOpen);
    let t = reg.slot_of(p.slot, p.trend_number)?;
    require!(t.status != STATUS_RETIRED, TredioError::RetiredTrend);
    p.state = PENDING_CLOSE;
    p.acceptable_index = acceptable_index;
    p.request_run = reg.last_run_id;
    p.deadline = now + REQUEST_TTL;
    emit!(PerpRequested {
        account: p.account,
        seq: p.seq,
        trend_number: p.trend_number,
        close: true,
        is_long: p.is_long,
        margin: p.margin,
        leverage_bps: p.leverage_bps,
        acceptable_index,
        request_run: p.request_run
    });
    Ok(())
}

#[derive(Accounts)]
pub struct ExecutePerp<'info> {
    #[account(mut, seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(address = config.registry)]
    pub registry: AccountLoader<'info, Registry>,
    #[account(mut, seeds = [b"pool"], bump = pool.bump)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(init_if_needed, payer = payer, space = 8 + PerpMarket::INIT_SPACE, seeds = [b"perp", position.trend_number.to_le_bytes().as_ref()], bump)]
    pub market: Box<Account<'info, PerpMarket>>,
    #[account(mut, seeds = [b"trend", position.trend_number.to_le_bytes().as_ref()], bump = trend.bump)]
    pub trend: Box<Account<'info, Trend>>,
    #[account(init_if_needed, payer = payer, space = 8 + Earner::INIT_SPACE, seeds = [b"earn", trend.surfacer.as_ref()], bump)]
    pub earner: Box<Account<'info, Earner>>,
    #[account(mut, address = position.account @ TredioError::NotAuthorized)]
    pub account: Box<Account<'info, TradingAccount>>,
    #[account(mut, seeds = [b"position", position.account.as_ref(), position.seq.to_le_bytes().as_ref()], bump = position.bump)]
    pub position: Box<Account<'info, PerpPosition>>,
    /// CHECK: receives the position account's rent when it closes; must be the recorded payer.
    #[account(mut, address = position.rent_payer @ TredioError::NotAuthorized)]
    pub rent_payer: UncheckedAccount<'info>,
    #[account(mut)]
    pub payer: Signer<'info>,
    pub system_program: Program<'info, System>,
}

/// How long after its deadline a pending open may still fill at the report that answered it.
pub const EXECUTE_GRACE_SECS: i64 = 300;

/// The index a close fills at once the first report after its request has left the history: the
/// worse for the trader of the oldest checkpoint still held and the latest, so an owner who lets a
/// close wait (or executes it themself) gains nothing over closing at the latest report.
pub fn late_close_index(is_long: bool, oldest: u64, latest: u64) -> u64 {
    if is_long {
        oldest.min(latest)
    } else {
        oldest.max(latest)
    }
}

#[event]
pub struct LateCloseFilled {
    pub account: Pubkey,
    pub seq: u64,
    pub request_run: u64,
    pub oldest_run: u64,
    pub oldest_index: u64,
    pub latest_run: u64,
    pub latest_index: u64,
    pub exit_index: u64,
}

/// The index an open fills at once the first report after its request has left the history (with
/// `RULE_OPEN_FILLS`): the worse for the trader of the oldest checkpoint still held and the latest, so
/// letting an open wait gains its owner nothing over opening at the latest report. A long buys at the
/// higher, a short sells at the lower (the opposite of a late close).
pub fn late_open_index(is_long: bool, oldest: u64, latest: u64) -> u64 {
    if is_long {
        oldest.max(latest)
    } else {
        oldest.min(latest)
    }
}

#[event]
pub struct LateOpenFilled {
    pub account: Pubkey,
    pub seq: u64,
    pub request_run: u64,
    pub oldest_run: u64,
    pub oldest_index: u64,
    pub latest_run: u64,
    pub latest_index: u64,
    pub entry_index: u64,
}

/// Anyone fills a pending request at the first index a newer report set. An open refunds after its
/// deadline (and when answered in time but executed more than `EXECUTE_GRACE_SECS` after its
/// deadline, or when that first index left the history). A close has no deadline: it completes at
/// the first report after it, at the worse of the oldest and latest checkpoints once that report
/// left the history (`late_close_index`), or at the final index when the trend retired first.
/// Refusals of the order itself (its acceptable index) refund or reopen it instead of failing, so
/// the keeper's call always clears it.
///
/// With `RULE_OPEN_FILLS` on (the pool's extension), an open answered by a report observed by its
/// deadline always fills, however late it is executed: at that report while the history holds it,
/// else at `late_open_index`; an open whose first report came after its deadline is refunded. Whether
/// it fills is then settled when the report lands, not when someone executes it (E5).
pub fn execute_perp(ctx: Context<ExecutePerp>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    // A pending open whose trend's slot was listed again (a retired slot takes a new trend after 10 days):
    // nothing can fill it any more, so it is refunded. A close cannot be stranded: its position
    // keeps open interest, and a slot is listed again only once its perp market holds none.
    let gone = ctx.accounts.registry.load()?.slot_of(ctx.accounts.position.slot, ctx.accounts.position.trend_number).is_err();
    if gone {
        require!(ctx.accounts.position.state == PENDING_OPEN, TredioError::UnknownTrend);
        return refund_or_reopen(ctx, 8);
    }
    let (fill, retired, gap_long, gap_short, active, final_index, retired_at) = {
        let reg = ctx.accounts.registry.load()?;
        let p = &ctx.accounts.position;
        require!(p.state == PENDING_OPEN || p.state == PENDING_CLOSE, TredioError::NotPending);
        let t = reg.slot_of(p.slot, p.trend_number)?;
        let gap = |a: u64, b: u64| (a as u128) * BPS > (b as u128) * (BPS + GAP_BPS);
        (t.fill_after(p.request_run), t.status == STATUS_RETIRED, gap(t.raw, t.index), gap(t.index, t.raw), t.status == STATUS_ACTIVE, t.index, t.status_since)
    };
    let open_rule = ext::pool_ext(&ctx.accounts.pool.to_account_info())?.is_some_and(|e| e.rule(RULE_OPEN_FILLS));
    let m = &mut ctx.accounts.market;
    if m.trend_number == 0 {
        m.trend_number = ctx.accounts.position.trend_number;
        m.bump = ctx.bumps.market;
    }
    let e = &mut ctx.accounts.earner;
    if e.bump == 0 {
        e.bump = ctx.bumps.earner;
    }
    let p = &ctx.accounts.position;
    let acceptable = |index: u64| if p.is_long == (p.state == PENDING_OPEN) { index <= p.acceptable_index } else { index >= p.acceptable_index };
    if p.state == PENDING_CLOSE {
        let index = match fill {
            Fill::At(cp) => cp.index,
            Fill::Gone { oldest, latest } => {
                let index = late_close_index(p.is_long, oldest.index, latest.index);
                emit!(LateCloseFilled {
                    account: p.account,
                    seq: p.seq,
                    request_run: p.request_run,
                    oldest_run: oldest.run,
                    oldest_index: oldest.index,
                    latest_run: latest.run,
                    latest_index: latest.index,
                    exit_index: index
                });
                index
            }
            // The trend retired with no report after the request: it settles at the final index, as `settle_retired` would.
            Fill::NotYet if retired => return close(ctx, final_index, retired_at, true),
            Fill::NotYet => return err!(TredioError::NotYet),
        };
        if !acceptable(index) {
            return refund_or_reopen(ctx, 2);
        }
        // Funding of a retired trend stops at its retirement, as `poke_perp` and `settle_retired` keep it.
        return close(ctx, index, if retired { retired_at } else { now }, false);
    }
    let (index, run) = match fill {
        // With the rule on, a first report observed after the deadline did not answer the open in time.
        Fill::At(cp) if open_rule && cp.at > p.deadline => return refund_or_reopen(ctx, 1),
        Fill::At(cp) => (cp.index, cp.run),
        // With the rule on, an answered open whose first report left the history fills at the worse of
        // the oldest and latest checkpoints (whether that report came by the deadline cannot be told
        // any more; either way the owner gains nothing by waiting for it to roll out).
        Fill::Gone { oldest, latest } if open_rule => {
            let index = late_open_index(p.is_long, oldest.index, latest.index);
            emit!(LateOpenFilled {
                account: p.account,
                seq: p.seq,
                request_run: p.request_run,
                oldest_run: oldest.run,
                oldest_index: oldest.index,
                latest_run: latest.run,
                latest_index: latest.index,
                entry_index: index
            });
            (index, if index == latest.index { latest.run } else { oldest.run })
        }
        // No newer report in time, or (with the rule off) its first one left the history: the open is refunded.
        _ => {
            require!(now > p.deadline || retired, TredioError::NotYet);
            return refund_or_reopen(ctx, 1);
        }
    };
    if !acceptable(index) {
        return refund_or_reopen(ctx, 2);
    }
    // With the rule off, an open executed long after its deadline (the keeper stalled) refunds instead
    // of filling at an old price: nobody gets to pick when to open at a price already public.
    if !open_rule && now > p.deadline.saturating_add(EXECUTE_GRACE_SECS) {
        return refund_or_reopen(ctx, 1);
    }
    if !active {
        return refund_or_reopen(ctx, 3);
    }
    if (p.is_long && gap_long) || (!p.is_long && gap_short) {
        return refund_or_reopen(ctx, 7);
    }
    open(ctx, index, run, now)
}

/// A pending open is refunded and its account closed; a pending close goes back to open.
fn refund_or_reopen(ctx: Context<ExecutePerp>, reason: u8) -> Result<()> {
    let p = &mut ctx.accounts.position;
    emit!(PerpRefunded { account: p.account, seq: p.seq, reason, margin: if p.state == PENDING_OPEN { p.margin } else { 0 } });
    if p.state == PENDING_CLOSE {
        p.state = OPEN_POSITION;
        return Ok(());
    }
    let a = &mut ctx.accounts.account;
    a.credit(p.margin)?;
    a.open_perps = a.open_perps.saturating_sub(1);
    p.close(ctx.accounts.rent_payer.to_account_info())
}

fn open(ctx: Context<ExecutePerp>, index: u64, run: u64, now: i64) -> Result<()> {
    let p = &ctx.accounts.position;
    let (net, fee, _notional_usdc, qty) = open_terms(p.margin as u128, p.leverage_bps, index)?;
    if net < MIN_MARGIN {
        return refund_or_reopen(ctx, 4);
    }
    if qty == 0 {
        return refund_or_reopen(ctx, 5);
    }
    let m = &ctx.accounts.market;
    let side_qty = if p.is_long { m.long_qty } else { m.short_qty }.checked_add(qty).ok_or_else(ov)?;
    let live = ctx.accounts.registry.load()?.live_count();
    let pool_info = ctx.accounts.pool.to_account_info();
    let cash = pool::own_cash(&ctx.accounts.pool, ext::pool_ext(&pool_info)?.as_deref()).max(0) as u128;
    if exposure(p.is_long, side_qty, index)? > oi_cap(cash, ctx.accounts.pool.max_oi_per_side as u128, index, live)? {
        return refund_or_reopen(ctx, 6);
    }
    let m = &mut ctx.accounts.market;
    accrue(m, index, now, true)?;
    if p.is_long {
        m.long_qty = side_qty;
    } else {
        m.short_qty = side_qty;
    }
    let entry_funding = if p.is_long { m.cum_long } else { m.cum_short };
    let mut e = ext::pool_ext_mut(&pool_info)?;
    book_fee(fee, &mut ctx.accounts.pool, &mut ctx.accounts.config, &mut ctx.accounts.trend, &mut ctx.accounts.earner, e.as_deref_mut())?;
    let pool = &mut ctx.accounts.pool;
    let net64 = to_u64(net)?;
    pool.total_margin = pool.total_margin.checked_add(net64).ok_or_else(ov)?;
    let p = &mut ctx.accounts.position;
    p.state = OPEN_POSITION;
    p.entry_index = index;
    p.qty = qty;
    p.margin = net64;
    p.entry_funding = entry_funding;
    p.opened_at = now;
    // Counted at its fill once the aggregates have begun (`since`); it owes no funding yet.
    if let Some(e) = e.as_deref_mut().filter(|e| now > e.since) {
        pool::sync(e, p.slot, &ctx.accounts.market);
        pool::add(e, p, 0);
    }
    emit!(PositionOpened {
        account: p.account,
        seq: p.seq,
        trend_number: p.trend_number,
        is_long: p.is_long,
        qty,
        margin: net64,
        entry_index: index,
        fee: to_u64(fee)?,
        fill_run: run
    });
    Ok(())
}

/// Takes a closing position out of the pool's aggregates (the slot synced to its market first) and
/// returns its count marker, if it was counted by one. With no extension, nothing.
fn uncount<'a, 'info>(
    e: Option<&mut PoolExt>,
    key: &Pubkey,
    p: &PerpPosition,
    m: &PerpMarket,
    funding: i128,
    remaining: &'a [AccountInfo<'info>],
) -> Result<Option<&'a AccountInfo<'info>>> {
    let Some(e) = e else { return Ok(None) };
    let (counted, marker) = pool::counted(e, key, p, remaining)?;
    pool::sync(e, p.slot, m);
    if counted {
        pool::remove(e, p, funding);
    }
    Ok(marker)
}

/// What a close pays on a positive `equity` less its `fee`: (payout, fee charged). `own` is the
/// pool's own cash (its cash less any deficit), updated.
///
/// Without the haircut: the trader first, then the fee, out of the pool's cash, insurance topping it
/// up, and what neither can pay is a logged shortfall (first come, first served). With the haircut:
/// paid in full (the fee too) while the pool's assets cover every claim, its cash running into a
/// deficit against the margins it holds if need be; in a shortfall, insurance covers its share of it
/// first, and past the insurance the claim is paid at assets over claims, with no fee.
#[allow(clippy::too_many_arguments)]
fn pay_claim(e: Option<&mut PoolExt>, reg: &Registry, pool: &Pool, own: &mut i128, equity: i128, fee: u128, account: Pubkey, seq: u64, slot: u8) -> Result<(u128, u128)> {
    let eq = equity as u128;
    let fee_due = fee.min(eq);
    let wanted = eq - fee_due;
    if let Some(e) = e {
        if e.rule(RULE_HAIRCUT) {
            match pool::balance(e, reg, pool, equity) {
                Some((assets, claims)) if claims > assets => {
                    let shortfall = (claims - assets) as u128;
                    let covered = (e.insurance as u128).min(shortfall);
                    let draw = mul_div_floor(eq, covered, claims as u128)?.min(e.insurance as u128);
                    e.insurance -= to_u64(draw)?;
                    *own += draw as i128;
                    let (payout, fee_charged) = if covered == shortfall {
                        (wanted, fee_due)
                    } else {
                        e.haircuts = e.haircuts.saturating_add(1);
                        (pool::haircut_payout(eq, assets + e.insurance as i128 + draw as i128, claims), 0)
                    };
                    emit!(HaircutApplied {
                        account,
                        seq,
                        claim: to_u64(eq)?,
                        paid: to_u64(payout)?,
                        insurance: to_u64(draw)?,
                        assets: i64::try_from(assets).unwrap_or(i64::MAX),
                        claims: i64::try_from(claims).unwrap_or(i64::MAX)
                    });
                    *own -= (payout + fee_charged) as i128;
                    return Ok((payout, fee_charged));
                }
                Some(_) => {
                    *own -= eq as i128;
                    return Ok((wanted, fee_due));
                }
                None => pool::mark_inconsistent(e, slot),
            }
        }
        let mut avail = (*own).max(0) as u128;
        if wanted > avail {
            let draw = (e.insurance as u128).min(wanted - avail);
            e.insurance -= to_u64(draw)?;
            *own += draw as i128;
            avail += draw;
        }
        return Ok(first_come(own, avail, wanted, fee_due, account, seq));
    }
    let avail = (*own).max(0) as u128;
    Ok(first_come(own, avail, wanted, fee_due, account, seq))
}

/// The trader first, then the fee, out of `avail`; what it cannot pay is a logged shortfall.
fn first_come(own: &mut i128, avail: u128, wanted: u128, fee_due: u128, account: Pubkey, seq: u64) -> (u128, u128) {
    let mut payout = wanted;
    if payout > avail {
        emit!(SocializedLoss { account, seq, shortfall: (payout - avail).min(u64::MAX as u128) as u64 });
        payout = avail;
    }
    let fee_charged = fee_due.min(avail - payout);
    *own -= (payout + fee_charged) as i128;
    (payout, fee_charged)
}

/// The loss order: the margin goes to the pool; a positive equity pays the fee then the trader, as
/// `pay_claim` sets out.
fn close(ctx: Context<ExecutePerp>, index: u64, now: i64, retired: bool) -> Result<()> {
    let m = &mut ctx.accounts.market;
    accrue(m, index, now, !retired)?;
    let p = &ctx.accounts.position;
    let (equity, pnl, funding) = equity_of(p, m, index)?;
    if p.is_long {
        m.long_qty = m.long_qty.checked_sub(p.qty).ok_or_else(ov)?;
    } else {
        m.short_qty = m.short_qty.checked_sub(p.qty).ok_or_else(ov)?;
    }
    let fee = if retired { 0 } else { close_fee(p.qty, index)? };
    let pool_info = ctx.accounts.pool.to_account_info();
    let mut e = ext::pool_ext_mut(&pool_info)?;
    let key = ctx.accounts.position.key();
    let marker = uncount(e.as_deref_mut(), &key, p, &ctx.accounts.market, funding, ctx.remaining_accounts)?;
    let pool = &mut ctx.accounts.pool;
    pool.total_margin = pool.total_margin.checked_sub(p.margin).ok_or_else(ov)?;
    pool.cash = pool.cash.checked_add(p.margin).ok_or_else(ov)?;
    let mut own = pool::own_cash(pool, e.as_deref());
    let (payout, fee_charged) = if equity > 0 {
        let reg = ctx.accounts.registry.load()?;
        pay_claim(e.as_deref_mut(), &reg, pool, &mut own, equity, fee, p.account, p.seq, p.slot)?
    } else {
        (0, 0)
    };
    pool::set_own_cash(pool, e.as_deref_mut(), own)?;
    book_fee(fee_charged, &mut ctx.accounts.pool, &mut ctx.accounts.config, &mut ctx.accounts.trend, &mut ctx.accounts.earner, e.as_deref_mut())?;
    drop(e);
    let a = &mut ctx.accounts.account;
    a.credit(to_u64(payout)?)?;
    a.open_perps = a.open_perps.saturating_sub(1);
    let p = &ctx.accounts.position;
    emit!(PositionClosed {
        account: p.account,
        seq: p.seq,
        trend_number: p.trend_number,
        exit_index: index,
        pnl: i64::try_from(pnl).map_err(|_| ov())?,
        funding: i64::try_from(funding).map_err(|_| ov())?,
        fee: to_u64(fee_charged)?,
        payout: to_u64(payout)?,
        retired,
    });
    if let Some(marker) = marker {
        pool::close_marker(marker, &ctx.accounts.rent_payer.to_account_info())?;
    }
    ctx.accounts.position.close(ctx.accounts.rent_payer.to_account_info())
}

/// Anyone settles a position of a retired trend at its final index, with funding up to the
/// retirement and no fee.
pub fn settle_retired(ctx: Context<ExecutePerp>) -> Result<()> {
    let (index, retired_at) = {
        let reg = ctx.accounts.registry.load()?;
        let p = &ctx.accounts.position;
        require!(p.state == OPEN_POSITION || p.state == PENDING_CLOSE, TredioError::NotOpen);
        let t = reg.slot_of(p.slot, p.trend_number)?;
        require!(t.status == STATUS_RETIRED, TredioError::TrendNotRetired);
        (t.index, t.status_since)
    };
    close(ctx, index, retired_at, true)
}

#[derive(Accounts)]
pub struct Liquidate<'info> {
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(address = config.registry)]
    pub registry: AccountLoader<'info, Registry>,
    #[account(mut, seeds = [b"pool"], bump = pool.bump)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, seeds = [b"perp", position.trend_number.to_le_bytes().as_ref()], bump = market.bump)]
    pub market: Box<Account<'info, PerpMarket>>,
    #[account(mut, address = position.account @ TredioError::NotAuthorized)]
    pub account: Box<Account<'info, TradingAccount>>,
    #[account(mut, seeds = [b"position", position.account.as_ref(), position.seq.to_le_bytes().as_ref()], bump = position.bump)]
    pub position: Box<Account<'info, PerpPosition>>,
    /// The liquidator's own trading account, which receives the reward.
    #[account(mut)]
    pub liquidator: Box<Account<'info, TradingAccount>>,
    /// CHECK: receives the position account's rent; must be the recorded payer.
    #[account(mut, address = position.rent_payer @ TredioError::NotAuthorized)]
    pub rent_payer: UncheckedAccount<'info>,
}

/// Anyone removes a position below maintenance at the latest fresh index. The pool keeps the
/// margin; the liquidator earns 1% of notional (bounded by the equity and the pool), or a small
/// fixed reward for a position with nothing left. An owner cannot liquidate itself for the reward.
/// With the haircut on and the pool short, the reward is also at most what a close of the position
/// would be paid, so a liquidation never takes more than its share from the claims still open.
pub fn liquidate(ctx: Context<Liquidate>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let index = {
        let reg = ctx.accounts.registry.load()?;
        let p = &ctx.accounts.position;
        require!(p.state == OPEN_POSITION || p.state == PENDING_CLOSE, TredioError::NotOpen);
        let t = reg.slot_of(p.slot, p.trend_number)?;
        require!(t.status != STATUS_RETIRED, TredioError::RetiredTrend);
        require!(t.is_fresh(reg.params.staleness_limit, now), TredioError::IndexStale);
        t.index
    };
    require!(ctx.accounts.liquidator.key() != ctx.accounts.account.key(), TredioError::NotAuthorized);
    let m = &mut ctx.accounts.market;
    accrue(m, index, now, true)?;
    let p = &ctx.accounts.position;
    let (equity, _pnl, funding) = equity_of(p, m, index)?;
    let n = notional(p.qty, index)?;
    require!(equity < i128::try_from(maintenance(p.qty, index)?).map_err(|_| ov())?, TredioError::NotLiquidatable);
    if p.is_long {
        m.long_qty = m.long_qty.checked_sub(p.qty).ok_or_else(ov)?;
    } else {
        m.short_qty = m.short_qty.checked_sub(p.qty).ok_or_else(ov)?;
    }
    let pool_info = ctx.accounts.pool.to_account_info();
    let mut e = ext::pool_ext_mut(&pool_info)?;
    let key = ctx.accounts.position.key();
    let marker = uncount(e.as_deref_mut(), &key, p, &ctx.accounts.market, funding, ctx.remaining_accounts)?;
    let pool = &mut ctx.accounts.pool;
    pool.total_margin = pool.total_margin.checked_sub(p.margin).ok_or_else(ov)?;
    pool.cash = pool.cash.checked_add(p.margin).ok_or_else(ov)?;
    let own = pool::own_cash(pool, e.as_deref());
    let cash = own.max(0) as u128;
    let mut reward = if equity > 0 { (n * LIQUIDATION_REWARD_BPS / BPS).min(equity as u128).min(cash) } else { BAD_DEBT_REWARD.min(cash) };
    if let Some(e) = e.as_deref_mut().filter(|e| e.rule(RULE_HAIRCUT) && equity > 0) {
        let reg = ctx.accounts.registry.load()?;
        match pool::balance(e, &reg, pool, equity) {
            Some((assets, claims)) => reward = reward.min(pool::haircut_payout(equity as u128, assets + e.insurance as i128, claims)),
            None => pool::mark_inconsistent(e, p.slot),
        }
    }
    pool::set_own_cash(pool, e.as_deref_mut(), own - reward as i128)?;
    drop(e);
    ctx.accounts.liquidator.credit(to_u64(reward)?)?;
    let a = &mut ctx.accounts.account;
    a.open_perps = a.open_perps.saturating_sub(1);
    emit!(PositionLiquidated {
        account: p.account,
        seq: p.seq,
        liquidator: ctx.accounts.liquidator.key(),
        exit_index: index,
        equity: i64::try_from(equity).map_err(|_| ov())?,
        reward: to_u64(reward)?
    });
    if let Some(marker) = marker {
        pool::close_marker(marker, &ctx.accounts.rent_payer.to_account_info())?;
    }
    ctx.accounts.position.close(ctx.accounts.rent_payer.to_account_info())
}

#[derive(Accounts)]
pub struct PokePerp<'info> {
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(address = config.registry)]
    pub registry: AccountLoader<'info, Registry>,
    #[account(mut, seeds = [b"perp", market.trend_number.to_le_bytes().as_ref()], bump = market.bump)]
    pub market: Box<Account<'info, PerpMarket>>,
}

/// Anyone accrues a market's funding to now; the mark moves only to a fresh index, and funding of
/// a retired trend stops at its retirement.
pub fn poke_perp(ctx: Context<PokePerp>, slot: u8) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let reg = ctx.accounts.registry.load()?;
    let m = &mut ctx.accounts.market;
    let t = reg.slot_of(slot, m.trend_number)?;
    let fresh = t.is_fresh(reg.params.staleness_limit, now);
    let until = if t.status == STATUS_RETIRED { t.status_since.max(m.last_time) } else { now };
    accrue(m, t.index, until, fresh && t.status != STATUS_RETIRED)
}

#[derive(Accounts)]
pub struct AddMargin<'info> {
    #[account(mut)]
    pub account: Box<Account<'info, TradingAccount>>,
    #[account(mut, has_one = account @ TredioError::NotAuthorized, seeds = [b"position", account.key().as_ref(), position.seq.to_le_bytes().as_ref()], bump = position.bump)]
    pub position: Box<Account<'info, PerpPosition>>,
    #[account(mut, seeds = [b"pool"], bump = pool.bump)]
    pub pool: Box<Account<'info, Pool>>,
    pub signer: Signer<'info>,
}

pub fn add_margin(ctx: Context<AddMargin>, amount: u64) -> Result<()> {
    require!(amount > 0, TredioError::ZeroAmount);
    let now = Clock::get()?.unix_timestamp;
    let a = &mut ctx.accounts.account;
    a.authorize(&ctx.accounts.signer.key(), action::PERP_ORDER, amount, now)?;
    a.debit(amount)?;
    let p = &mut ctx.accounts.position;
    require!(p.state == OPEN_POSITION, TredioError::NotOpen);
    p.margin = p.margin.checked_add(amount).ok_or_else(ov)?;
    let pool = &mut ctx.accounts.pool;
    pool.total_margin = pool.total_margin.checked_add(amount).ok_or_else(ov)?;
    Ok(())
}

#[derive(Accounts)]
pub struct ClaimCuration<'info> {
    #[account(mut, seeds = [b"earn", account.key().as_ref()], bump = earner.bump)]
    pub earner: Box<Account<'info, Earner>>,
    #[account(mut)]
    pub account: Box<Account<'info, TradingAccount>>,
    pub signer: Signer<'info>,
}

/// Whoever surfaced a trend claims its curation rewards into its trading account.
pub fn claim_curation(ctx: Context<ClaimCuration>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let a = &mut ctx.accounts.account;
    a.authorize(&ctx.accounts.signer.key(), action::CLAIM, 0, now)?;
    let e = &mut ctx.accounts.earner;
    let amount = e.claimable;
    require!(amount > 0, TredioError::ZeroAmount);
    e.claimable = 0;
    a.credit(amount)?;
    emit!(CurationClaimed { owner: a.key(), amount });
    Ok(())
}

#[event]
pub struct CurationClaimed {
    pub owner: Pubkey,
    pub amount: u64,
}

#[cfg(test)]
mod tests {
    use super::*;

    const P: u64 = INDEX_SCALE;

    #[test]
    fn open_terms_match_the_vectors() {
        assert_eq!(open_terms(100_000_000, 30_000, 50 * P).unwrap(), (99_700_897, 299_103, 299_102_691, 5_982_053_820_000_000_000));
        assert_eq!(open_terms(100_000_000, 10_000, 50 * P).unwrap(), (99_900_099, 99_901, 99_900_099, 1_998_001_980_000_000_000));
        assert_eq!(open_terms(123_456_789, 27_500, 50_012_345).unwrap(), (123_118_213, 338_576, 338_575_085, 6_769_830_228_916_480_520));
        assert_eq!(notional(5_982_053_820_000_000_000, 50 * P).unwrap(), 299_102_691);
        assert_eq!(split_fee(299_103), (179_461, 44_865, 74_777));
    }

    #[test]
    fn a_late_close_takes_the_worse_price_for_the_trader() {
        // A long sells: the lower of the two; a short buys back: the higher.
        assert_eq!(late_close_index(true, 50 * P, 52 * P), 50 * P);
        assert_eq!(late_close_index(true, 58 * P, 52 * P), 52 * P);
        assert_eq!(late_close_index(false, 50 * P, 52 * P), 52 * P);
        assert_eq!(late_close_index(false, 58 * P, 52 * P), 58 * P);
    }

    /// Two times the pool, scaled by the index over 100 points, never below a fifth nor above the
    /// whole, and never above the pool's ceiling (the SDK's `oiCap` test holds the same vectors).
    #[test]
    fn oi_caps() {
        let max = 1_000_000 * ONE_USDC;
        let pool = 1_000 * ONE_USDC;
        assert_eq!(oi_cap(pool, max, 0, 1).unwrap(), 400_000_000);
        assert_eq!(oi_cap(pool, max, 10 * P, 1).unwrap(), 400_000_000);
        assert_eq!(oi_cap(pool, max, 20 * P, 1).unwrap(), 400_000_000);
        assert_eq!(oi_cap(pool, max, 25 * P, 1).unwrap(), 500_000_000);
        assert_eq!(oi_cap(pool, max, 33_333_333, 1).unwrap(), 666_666_660);
        assert_eq!(oi_cap(pool, max, 50 * P, 1).unwrap(), 1_000_000_000);
        assert_eq!(oi_cap(pool, max, 100 * P, 1).unwrap(), 2_000_000_000);
        assert_eq!(oi_cap(pool, max, 250 * P, 1).unwrap(), 2_000_000_000);
        assert_eq!(oi_cap(10_000 * ONE_USDC, max, 12_500_000, 1).unwrap(), 4_000_000_000);
        assert_eq!(oi_cap(1_000_000 * ONE_USDC, max, 100 * P, 1).unwrap(), 1_000_000_000_000);
        assert_eq!(oi_cap(0, max, 50 * P, 1).unwrap(), 0);
        // No live trend counts as one; the pool is shared among the live ones.
        assert_eq!(oi_cap(pool, max, 100 * P, 0).unwrap(), 2_000_000_000);
        assert_eq!(oi_cap(pool, max, 100 * P, 4).unwrap(), 500_000_000);
        assert_eq!(oi_cap(pool, max, 50 * P, 25).unwrap(), 40_000_000);
        assert_eq!(oi_cap(pool, max, 0, 25).unwrap(), 16_000_000);
        // Across 25 trends at full attention, each side together holds at most twice the pool.
        assert!(oi_cap(pool, max, 100 * P, 25).unwrap() * 25 <= 2 * pool);
    }

    /// A side's exposure: the shorts' notional; the longs' notional or their gain to the top of the scale, whichever is larger.
    #[test]
    fn exposures() {
        let c = UWAD; // one contract: 1 USDC a point
        assert_eq!(exposure(false, c, 10 * P).unwrap(), 10 * ONE_USDC);
        assert_eq!(exposure(true, c, 10 * P).unwrap(), 90 * ONE_USDC);
        assert_eq!(exposure(true, c, 50 * P).unwrap(), 50 * ONE_USDC);
        assert_eq!(exposure(true, c, 90 * P).unwrap(), 90 * ONE_USDC);
        assert_eq!(exposure(false, c, 90 * P).unwrap(), 90 * ONE_USDC);
        assert_eq!(exposure(true, 3 * c, 0).unwrap(), 300 * ONE_USDC);
        assert_eq!(exposure(false, 3 * c, 0).unwrap(), 0);
        assert_eq!(exposure(true, c, MAX_INDEX).unwrap(), 100 * ONE_USDC);
        // Never below the notional, and a long never gains more than the room left on the scale.
        for i in [0, 1, 25 * P, 49 * P, 51 * P, 99 * P, MAX_INDEX] {
            let long = exposure(true, 7 * c, i).unwrap();
            assert!(long >= notional(7 * c, i).unwrap() && long >= notional(7 * c, MAX_INDEX - i).unwrap());
        }
    }

    #[test]
    fn rates_and_pnl() {
        assert_eq!(rate(3, 1).unwrap(), 250_000_000_000);
        assert_eq!(rate(1, 3).unwrap(), -250_000_000_000);
        assert_eq!(rate(1, 0).unwrap(), 500_000_000_000);
        assert_eq!(rate(0, 0).unwrap(), 0);
        assert_eq!(pnl_of(true, 5_982_053_820_000_000_000, 50 * P, 49 * P).unwrap(), -5_982_054);
        assert_eq!(pnl_of(true, 5_982_053_820_000_000_000, 50 * P, 51 * P).unwrap(), 5_982_053);
        assert_eq!(pnl_of(true, 6_769_830_228_916_480_520, 50_012_345, 49 * P).unwrap(), -6_853_404);
        assert_eq!(pnl_of(true, 6_769_830_228_916_480_520, 50_012_345, 51 * P).unwrap(), 6_686_256);
    }

    #[test]
    fn funding_vector() {
        let m = PerpMarket {
            trend_number: 1,
            long_qty: 5_994_005_980_000_000_000,
            short_qty: 1_998_001_980_000_000_000,
            cum_long: 0,
            cum_short: 0,
            last_time: 1,
            last_mark: 50 * P,
            bump: 0,
        };
        assert_eq!(rate(m.long_qty, m.short_qty).unwrap(), 250_000_001_251);
        let (cl, cs) = pending_cumulative(&m, 1 + 86_400).unwrap();
        assert_eq!(cl, 1_080_000_005_404_320_000_000_000);
        // The shorts receive the rate on their own contracts; the pool keeps the longs' funding on the skew.
        assert_eq!(cs, -1_080_000_005_404_320_000_000_000);
        assert_eq!(funding_owed(m.long_qty, cl).unwrap(), 6_473_527);
        assert_eq!(funding_owed(m.short_qty, cs).unwrap(), -2_157_842);
    }
}
