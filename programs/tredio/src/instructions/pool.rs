//! The perps pool's extension: an insurance fund in front of the pool, aggregates of the open
//! positions (per registry slot and side) and the pro-rata haircut they make possible.
//!
//! Aggregates. Per slot and side the pool keeps the counted positions' contracts, contracts times entry
//! index, and the funding they owe as of the market's cumulative funding when the slot was last synced
//! (a slot syncs whenever its market is in a transaction with the pool; `poke_perp` moves the market
//! alone, and the next sync catches up). With the registry's indexes they give every counted position's
//! equity summed: the claims on the pool, which a close compares with the pool's assets.
//!
//! Which positions are counted is a fact the program checks at every close: a position filled after
//! `since` was added at its fill; one filled before it (by an earlier program, or before the pool was
//! extended) is added once by `register_position`, which leaves a marker PDA `["counted", position]`
//! of the current epoch, and its close must name that marker (`CountMarkerMissing` otherwise).
//! `reconcile_perps` checks that a slot's counted contracts are its market's, so every position of
//! that trend is counted; the admin turns the haircut on only once every slot listed before `since`
//! is reconciled. `reset_perp_aggregates` starts a new epoch (after a rollback to a program that does
//! not keep them, say): aggregates zeroed, markers of earlier epochs void, the haircut off.
//!
//! Haircut. With `RULE_HAIRCUT` on, a close with a positive equity (its claim) compares the claims of
//! every counted position, its own included, with the pool's assets (its cash, less any deficit, plus
//! every open position's margin). When the assets cover the claims, it is paid its whole claim less
//! the fee, from the losers' margins if the pool's cash runs short (the deficit, which later closes
//! repay; without the haircut such a close was paid only what the cash held).
//! When they do not, insurance covers the shortfall first, each close drawing its claim's share of it;
//! past the insurance, each close is paid its claim times assets (with insurance) over claims, with no
//! fee. Paying a claim at that ratio leaves the ratio unchanged for the claims still open, so a set of
//! closes at the same indexes pays the same in any order (`proofs/TredioModel/Perps.lean`,
//! `haircut_order_independent`; the fuzzer's permutations). Claims are linear in each position's equity,
//! so a position whose equity is negative and that nobody liquidated counts against the claims until it
//! is liquidated, which then lowers the ratio for the closes after it: the keeper liquidates promptly.
//!
//! Nothing here may stop a close: aggregate arithmetic that overflows or finds the aggregates
//! inconsistent turns the haircut off (`AggregatesInconsistent`) and the close pays as before.
use anchor_lang::prelude::*;

use crate::error::TredioError;
use crate::ext::{self, PerpSlot, PoolExt, SideAgg, POOL_EXT_LEN, POOL_EXT_OFFSET, RULES, RULE_HAIRCUT};
use crate::instructions::perps::{funding_owed, PerpMarket, PerpPosition, Pool, OPEN_POSITION, PENDING_CLOSE};
use crate::math::{mul_div_floor, UWAD};
use crate::registry::{Registry, SLOTS, STATUS_EMPTY};
use crate::state::{Config, TradingAccount};

const BPS: u128 = 10_000;
/// The insurance share comes out of the protocol's share of a fee: 25% of it at most.
pub const MAX_INSURANCE_FEE_BPS: u64 = 2_500;

/// A legacy position counted by `register_position`. PDA `["counted", position]`.
#[account]
#[derive(InitSpace)]
pub struct PerpCounted {
    pub position: Pubkey,
    pub epoch: u64,
    pub bump: u8,
}

#[event]
pub struct PositionCounted {
    pub position: Pubkey,
    pub trend_number: u32,
    pub is_long: bool,
    pub qty: u128,
    pub epoch: u64,
}

#[event]
pub struct PerpsReconciled {
    pub slot: u8,
    pub trend_number: u32,
    pub long_qty: u128,
    pub short_qty: u128,
}

#[event]
pub struct PerpRulesSet {
    pub rules: u64,
    pub insurance_fee_bps: u64,
}

#[event]
pub struct PerpAggregatesReset {
    pub epoch: u64,
    pub since: i64,
    pub since_number: u64,
}

/// The aggregates disagreed with a position or overflowed: the haircut is off until the admin resets them.
#[event]
pub struct AggregatesInconsistent {
    pub slot: u8,
    pub trend_number: u32,
}

#[event]
pub struct InsuranceDeposit {
    pub from: Pubkey,
    pub amount: u64,
    pub insurance: u64,
}

/// A close or liquidation priced against the pool's balance sheet in a shortfall: `claim` is the
/// position's equity, `paid` what it got (to the trader, or the liquidator's reward), `insurance` what
/// insurance gave toward it, `assets` and `claims` the pool's at the time.
#[event]
pub struct HaircutApplied {
    pub account: Pubkey,
    pub seq: u64,
    pub claim: u64,
    pub paid: u64,
    pub insurance: u64,
    pub assets: i64,
    pub claims: i64,
}

fn side_mut(s: &mut PerpSlot, is_long: bool) -> &mut SideAgg {
    if is_long {
        &mut s.long
    } else {
        &mut s.short
    }
}

/// Turns the haircut off: the aggregates can no longer be trusted until `reset_perp_aggregates`.
pub fn mark_inconsistent(e: &mut PoolExt, slot: u8) {
    e.rules &= !RULE_HAIRCUT;
    emit!(AggregatesInconsistent { slot, trend_number: e.slots[slot as usize].trend_number });
}

/// Associates `slot` with `m`'s trend (a slot of an earlier trend with nothing counted starts over)
/// and brings each side's funding owed up to the market's cumulative funding.
pub fn sync(e: &mut PoolExt, slot: u8, m: &PerpMarket) {
    let i = slot as usize;
    if i >= SLOTS {
        return;
    }
    if e.slots[i].trend_number != m.trend_number {
        let held = e.slots[i].long.qty.u() != 0 || e.slots[i].short.qty.u() != 0;
        if held {
            mark_inconsistent(e, slot);
        }
        let s = &mut e.slots[i];
        let counted = s.long.count + s.short.count;
        *s = PerpSlot { trend_number: m.trend_number, ..PerpSlot::default() };
        s.long.synced.set_i(m.cum_long);
        s.short.synced.set_i(m.cum_short);
        e.counted = e.counted.saturating_sub(counted);
        return;
    }
    let mut bad = false;
    for (is_long, cum) in [(true, m.cum_long), (false, m.cum_short)] {
        let a = side_mut(&mut e.slots[i], is_long);
        let delta = cum.checked_sub(a.synced.i());
        let add = match delta {
            None => None,
            Some(_) if a.qty.u() == 0 => Some(0),
            Some(d) => funding_owed(a.qty.u(), d).ok(),
        };
        match add.and_then(|x| a.owed.i().checked_add(x)) {
            Some(v) => a.owed.set_i(v),
            None => bad = true,
        }
        a.synced.set_i(cum);
    }
    if bad {
        mark_inconsistent(e, slot);
    }
}

/// Adds an open position (synced first) to its slot's aggregates; `owed` is what it owes in funding
/// as of the slot's sync (0 at its fill).
pub fn add(e: &mut PoolExt, p: &PerpPosition, owed: i128) {
    let i = p.slot as usize;
    if i >= SLOTS {
        return;
    }
    let a = side_mut(&mut e.slots[i], p.is_long);
    let next = (
        a.qty.u().checked_add(p.qty),
        p.qty.checked_mul(p.entry_index as u128).and_then(|x| a.entry.u().checked_add(x)),
        a.owed.i().checked_add(owed),
    );
    if let (Some(q), Some(en), Some(o)) = next {
        a.qty.set_u(q);
        a.entry.set_u(en);
        a.owed.set_i(o);
        a.count += 1;
        e.counted += 1;
    } else {
        mark_inconsistent(e, p.slot);
    }
}

/// Removes a counted position (synced first) that owes `owed` in funding from its slot's aggregates.
pub fn remove(e: &mut PoolExt, p: &PerpPosition, owed: i128) {
    let i = p.slot as usize;
    if i >= SLOTS {
        return;
    }
    let a = side_mut(&mut e.slots[i], p.is_long);
    let next = (
        a.qty.u().checked_sub(p.qty),
        p.qty.checked_mul(p.entry_index as u128).and_then(|x| a.entry.u().checked_sub(x)),
        a.owed.i().checked_sub(owed),
        a.count.checked_sub(1),
    );
    let ok = matches!(next, (Some(_), Some(_), Some(_), Some(_)));
    a.qty.set_u(next.0.unwrap_or(0));
    a.entry.set_u(next.1.unwrap_or(0));
    a.owed.set_i(next.2.unwrap_or(0));
    a.count = next.3.unwrap_or(0);
    // With nothing left, what the side owes is nothing: the rounding of earlier syncs is dropped.
    if a.qty.u() == 0 {
        a.entry.set_u(0);
        a.owed.set_i(0);
    }
    e.counted = e.counted.saturating_sub(1);
    if !ok {
        mark_inconsistent(e, p.slot);
    }
}

/// The counted positions' equity summed, less their margin: each side's PnL at its slot's current
/// index, less the funding it owes as of the slot's sync. None on overflow.
pub fn open_value(e: &PoolExt, r: &Registry) -> Option<i128> {
    let d = UWAD as i128;
    let mut sum = 0i128;
    for (i, s) in e.slots.iter().enumerate() {
        let (lq, sq) = (s.long.qty.u(), s.short.qty.u());
        if lq == 0 && sq == 0 && s.long.owed.i() == 0 && s.short.owed.i() == 0 {
            continue;
        }
        let t = &r.slots[i];
        // A slot whose trend left the registry has nothing counted (relisting needs its perps closed).
        if t.number != s.trend_number || t.status == STATUS_EMPTY {
            continue;
        }
        let index = t.index as u128;
        let long_at = i128::try_from(lq.checked_mul(index)?).ok()?;
        let short_at = i128::try_from(sq.checked_mul(index)?).ok()?;
        let long_pnl = long_at.checked_sub(i128::try_from(s.long.entry.u()).ok()?)?.div_euclid(d);
        let short_pnl = i128::try_from(s.short.entry.u()).ok()?.checked_sub(short_at)?.div_euclid(d);
        sum = sum.checked_add(long_pnl)?.checked_add(short_pnl)?.checked_sub(s.long.owed.i())?.checked_sub(s.short.owed.i())?;
    }
    Some(sum)
}

/// The pool's own cash: what it holds less what it paid beyond its cash.
pub fn own_cash(pool: &Pool, e: Option<&PoolExt>) -> i128 {
    pool.cash as i128 - e.map_or(0, |e| e.deficit as i128)
}

/// Sets the pool's cash to `own` (its cash less its deficit), carrying a negative amount as the deficit.
pub fn set_own_cash(pool: &mut Pool, e: Option<&mut PoolExt>, own: i128) -> Result<()> {
    match e {
        Some(e) if own < 0 => {
            pool.cash = 0;
            e.deficit = u64::try_from(-own).map_err(|_| TredioError::Overflow)?;
        }
        Some(e) => {
            pool.cash = u64::try_from(own).map_err(|_| TredioError::Overflow)?;
            e.deficit = 0;
        }
        None => pool.cash = u64::try_from(own.max(0)).map_err(|_| TredioError::Overflow)?,
    }
    Ok(())
}

/// What a close is paid on a claim of `claim` when the pool's assets (insurance included) are `assets`
/// and every counted claim, this one included, sums to `claims`: the claim itself while the assets
/// cover the claims, else the claim times assets over claims, rounded down.
pub fn haircut_payout(claim: u128, assets: i128, claims: i128) -> u128 {
    if claims <= 0 || assets >= claims {
        return claim;
    }
    if assets <= 0 {
        return 0;
    }
    mul_div_floor(claim, assets as u128, claims as u128).unwrap_or(0).min(claim)
}

/// The pool's balance sheet at a close: (assets without insurance, claims), with `claim` the closing
/// position's own equity (it has left the aggregates already) and `total_margin` the open positions'
/// margin after it. None when the aggregates overflow.
pub fn balance(e: &PoolExt, r: &Registry, pool: &Pool, claim: i128) -> Option<(i128, i128)> {
    let others = open_value(e, r)?;
    let claims = (pool.total_margin as i128).checked_add(others)?.checked_add(claim)?;
    let assets = own_cash(pool, Some(e)).checked_add(pool.total_margin as i128)?;
    Some((assets, claims))
}

/// Whether `p` is in the aggregates: filled after `since`, or registered in this epoch (its marker,
/// PDA `["counted", position]`, must then be the first remaining account; returned for closing).
pub fn counted<'a, 'info>(e: &PoolExt, position: &Pubkey, p: &PerpPosition, remaining: &'a [AccountInfo<'info>]) -> Result<(bool, Option<&'a AccountInfo<'info>>)> {
    if p.opened_at > e.since {
        return Ok((true, None));
    }
    let m = remaining.first().ok_or(TredioError::CountMarkerMissing)?;
    if m.data_is_empty() || *m.owner != crate::ID {
        let (want, _) = Pubkey::find_program_address(&[b"counted", position.as_ref()], &crate::ID);
        require_keys_eq!(m.key(), want, TredioError::CountMarkerMissing);
        return Ok((false, None));
    }
    let marker = PerpCounted::try_deserialize(&mut &m.data.borrow()[..])?;
    let want = Pubkey::create_program_address(&[b"counted", position.as_ref(), &[marker.bump]], &crate::ID).map_err(|_| TredioError::CountMarkerMissing)?;
    require_keys_eq!(m.key(), want, TredioError::CountMarkerMissing);
    require_keys_eq!(marker.position, *position, TredioError::CountMarkerMissing);
    Ok((marker.epoch == e.epoch, Some(m)))
}

/// Closes a count marker, its rent to `to`.
pub fn close_marker(marker: &AccountInfo, to: &AccountInfo) -> Result<()> {
    require!(marker.is_writable, TredioError::CountMarkerMissing);
    let lamports = marker.lamports();
    **to.try_borrow_mut_lamports()? = to.lamports().checked_add(lamports).ok_or(TredioError::Overflow)?;
    **marker.try_borrow_mut_lamports()? = 0;
    marker.assign(&anchor_lang::system_program::ID);
    marker.resize(0)?;
    Ok(())
}

#[derive(Accounts)]
pub struct ResizePool<'info> {
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(address = config.registry)]
    pub registry: AccountLoader<'info, Registry>,
    #[account(mut, seeds = [b"pool"], bump = pool.bump)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut)]
    pub payer: Signer<'info>,
    pub system_program: Program<'info, System>,
}

/// Anyone (paying the rent) appends the pool's extension. From now on fills are counted in its
/// aggregates and earlier positions may be registered; every rule stays off and the insurance share at 0.
pub fn resize_pool(ctx: Context<ResizePool>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let next_number = ctx.accounts.registry.load()?.next_number;
    let info = ctx.accounts.pool.to_account_info();
    let len = ext::grow(&info, &ctx.accounts.payer.to_account_info(), &ctx.accounts.system_program.to_account_info(), POOL_EXT_OFFSET + POOL_EXT_LEN)?;
    if let Some(mut e) = ext::pool_ext_mut(&info)? {
        e.since = now;
        e.epoch = 1;
        e.since_number = next_number as u64;
        emit!(PerpAggregatesReset { epoch: e.epoch, since: e.since, since_number: e.since_number });
    }
    emit!(crate::instructions::oracle::AccountExtended { account: info.key(), len: len as u64 });
    Ok(())
}

#[derive(Accounts)]
pub struct AdminPoolRules<'info> {
    #[account(seeds = [b"config"], bump = config.bump, has_one = admin @ TredioError::NotAdmin)]
    pub config: Box<Account<'info, Config>>,
    #[account(address = config.registry)]
    pub registry: AccountLoader<'info, Registry>,
    #[account(mut, seeds = [b"pool"], bump = pool.bump)]
    pub pool: Box<Account<'info, Pool>>,
    pub admin: Signer<'info>,
}

/// The admin sets the perp rules (`RULE_*`) and the insurance share of perp fees (out of the protocol's
/// share, at most all of it). The haircut turns on only once every slot listed before the aggregates
/// began is reconciled, so no open position is missing from the claims.
pub fn set_perp_rules(ctx: Context<AdminPoolRules>, rules: u64, insurance_fee_bps: u64) -> Result<()> {
    require!(rules & !RULES == 0 && insurance_fee_bps <= MAX_INSURANCE_FEE_BPS, TredioError::BadParams);
    let r = ctx.accounts.registry.load()?;
    let info = ctx.accounts.pool.to_account_info();
    let mut e = ext::pool_ext_mut(&info)?.ok_or(TredioError::NotExtended)?;
    if rules & RULE_HAIRCUT != 0 {
        for (i, t) in r.slots.iter().enumerate() {
            if t.status != STATUS_EMPTY && (t.number as u64) < e.since_number {
                let s = &e.slots[i];
                require!(s.reconciled == t.number && s.trend_number == t.number, TredioError::NotReconciled);
            }
        }
    }
    e.rules = rules;
    e.insurance_fee_bps = insurance_fee_bps;
    emit!(PerpRulesSet { rules, insurance_fee_bps });
    Ok(())
}

/// The admin starts the aggregates over: every slot zeroed, markers of earlier epochs void, positions
/// filled until now to be registered again, the haircut off. For aggregates found inconsistent, or
/// after the program was rolled back to one that does not keep them.
pub fn reset_perp_aggregates(ctx: Context<AdminPoolRules>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let next_number = ctx.accounts.registry.load()?.next_number;
    let info = ctx.accounts.pool.to_account_info();
    let mut e = ext::pool_ext_mut(&info)?.ok_or(TredioError::NotExtended)?;
    e.slots = [PerpSlot::default(); SLOTS];
    e.counted = 0;
    e.epoch = e.epoch.checked_add(1).ok_or(TredioError::Overflow)?;
    e.since = now;
    e.since_number = next_number as u64;
    e.rules &= !RULE_HAIRCUT;
    emit!(PerpAggregatesReset { epoch: e.epoch, since: e.since, since_number: e.since_number });
    Ok(())
}

#[derive(Accounts)]
pub struct RegisterPosition<'info> {
    #[account(mut, seeds = [b"pool"], bump = pool.bump)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(seeds = [b"perp", position.trend_number.to_le_bytes().as_ref()], bump = market.bump)]
    pub market: Box<Account<'info, PerpMarket>>,
    #[account(seeds = [b"position", position.account.as_ref(), position.seq.to_le_bytes().as_ref()], bump = position.bump)]
    pub position: Box<Account<'info, PerpPosition>>,
    #[account(init_if_needed, payer = payer, space = 8 + PerpCounted::INIT_SPACE, seeds = [b"counted", position.key().as_ref()], bump)]
    pub marker: Box<Account<'info, PerpCounted>>,
    #[account(mut)]
    pub payer: Signer<'info>,
    pub system_program: Program<'info, System>,
}

/// Anyone adds an open position filled before the aggregates began (or before their last reset) to
/// them, once per epoch: its marker records the epoch.
pub fn register_position(ctx: Context<RegisterPosition>) -> Result<()> {
    let info = ctx.accounts.pool.to_account_info();
    let mut e = ext::pool_ext_mut(&info)?.ok_or(TredioError::NotExtended)?;
    let p = &ctx.accounts.position;
    require!(p.state == OPEN_POSITION || p.state == PENDING_CLOSE, TredioError::NotOpen);
    let marker = &mut ctx.accounts.marker;
    require!(p.opened_at <= e.since && marker.epoch != e.epoch, TredioError::AlreadyCounted);
    let m = &ctx.accounts.market;
    sync(&mut e, p.slot, m);
    let cum = if p.is_long { m.cum_long } else { m.cum_short };
    let owed = funding_owed(p.qty, cum.checked_sub(p.entry_funding).ok_or(TredioError::Overflow)?)?;
    add(&mut e, p, owed);
    marker.position = p.key();
    marker.epoch = e.epoch;
    marker.bump = ctx.bumps.marker;
    emit!(PositionCounted { position: p.key(), trend_number: p.trend_number, is_long: p.is_long, qty: p.qty, epoch: e.epoch });
    Ok(())
}

#[derive(Accounts)]
pub struct ReconcilePerps<'info> {
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(address = config.registry)]
    pub registry: AccountLoader<'info, Registry>,
    #[account(mut, seeds = [b"pool"], bump = pool.bump)]
    pub pool: Box<Account<'info, Pool>>,
    /// CHECK: the perp market PDA of the trend in `slot` (it may not exist when nobody traded it).
    pub market: UncheckedAccount<'info>,
}

/// Anyone records that every open position of the trend in `slot` is counted: the slot's counted
/// contracts on each side equal its perp market's.
pub fn reconcile_perps(ctx: Context<ReconcilePerps>, slot: u8) -> Result<()> {
    let number = {
        let r = ctx.accounts.registry.load()?;
        let t = r.slots.get(slot as usize).ok_or(TredioError::UnknownTrend)?;
        require!(t.status != STATUS_EMPTY, TredioError::UnknownTrend);
        t.number
    };
    let (want, _) = Pubkey::find_program_address(&[b"perp", &number.to_le_bytes()], &crate::ID);
    let mi = &ctx.accounts.market;
    require_keys_eq!(mi.key(), want, TredioError::UnknownTrend);
    let info = ctx.accounts.pool.to_account_info();
    let mut e = ext::pool_ext_mut(&info)?.ok_or(TredioError::NotExtended)?;
    let (long_qty, short_qty) = if mi.data_is_empty() {
        let m = PerpMarket { trend_number: number, long_qty: 0, short_qty: 0, cum_long: 0, cum_short: 0, last_time: 0, last_mark: 0, bump: 0 };
        sync(&mut e, slot, &m);
        (0, 0)
    } else {
        require_keys_eq!(*mi.owner, crate::ID, TredioError::UnknownTrend);
        let m = PerpMarket::try_deserialize(&mut &mi.data.borrow()[..])?;
        sync(&mut e, slot, &m);
        (m.long_qty, m.short_qty)
    };
    let s = &mut e.slots[slot as usize];
    require!(s.trend_number == number && s.long.qty.u() == long_qty && s.short.qty.u() == short_qty, TredioError::NotReconciled);
    s.reconciled = number;
    emit!(PerpsReconciled { slot, trend_number: number, long_qty, short_qty });
    Ok(())
}

#[derive(Accounts)]
pub struct DepositInsurance<'info> {
    #[account(mut, seeds = [b"pool"], bump = pool.bump)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut)]
    pub account: Box<Account<'info, TradingAccount>>,
    pub owner: Signer<'info>,
}

/// The owner of a trading account adds USDC from it to the insurance fund. It covers the pool's
/// shortfalls before any haircut and cannot be withdrawn.
pub fn deposit_insurance(ctx: Context<DepositInsurance>, amount: u64) -> Result<()> {
    require!(amount > 0, TredioError::ZeroAmount);
    let a = &mut ctx.accounts.account;
    require!(a.is_owner(&ctx.accounts.owner.key()), TredioError::NotAuthorized);
    let info = ctx.accounts.pool.to_account_info();
    let mut e = ext::pool_ext_mut(&info)?.ok_or(TredioError::NotExtended)?;
    a.debit(amount)?;
    e.insurance = e.insurance.checked_add(amount).ok_or(TredioError::Overflow)?;
    emit!(InsuranceDeposit { from: a.key(), amount, insurance: e.insurance });
    Ok(())
}

/// The insurance share of a fee's protocol part.
pub fn insurance_share(fee: u128, to_protocol: u128, insurance_fee_bps: u64) -> u128 {
    (fee * insurance_fee_bps as u128 / BPS).min(to_protocol)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_haircut_pays_the_ratio_and_nothing_more() {
        assert_eq!(haircut_payout(100, 1_000, 900), 100, "covered: the claim");
        assert_eq!(haircut_payout(100, 900, 900), 100);
        assert_eq!(haircut_payout(100, 450, 900), 50);
        assert_eq!(haircut_payout(100, 0, 900), 0);
        assert_eq!(haircut_payout(100, -5, 900), 0);
        assert_eq!(haircut_payout(100, 5, 0), 100, "no claims: nothing to share");
        assert_eq!(haircut_payout(7, 2, 3), 4, "rounded down");
    }

    /// Paying each claim at assets over claims leaves the ratio for the others: any order pays each the
    /// same, up to the rounding (each payout rounds down by under a unit, which stays with the claims
    /// still open, so a claim can gain at most one unit per close before it). The Lean model proves the
    /// exact case.
    #[test]
    fn closes_in_any_order_are_paid_the_same() {
        let claims = [300u128, 120, 77, 1, 999, 450];
        let (assets, total) = (1_200i128, claims.iter().sum::<u128>() as i128);
        let pay = |order: &[usize]| {
            let (mut a, mut c) = (assets, total);
            let mut out = [0u128; 6];
            for &k in order {
                let p = haircut_payout(claims[k], a, c);
                out[k] = p;
                a -= p as i128;
                c -= claims[k] as i128;
            }
            out
        };
        let base = pay(&[0, 1, 2, 3, 4, 5]);
        for order in [[5, 4, 3, 2, 1, 0], [2, 0, 5, 1, 4, 3], [3, 1, 4, 0, 5, 2]] {
            let other = pay(&order);
            for k in 0..6 {
                // Never below the first close's ratio, and at most a unit per earlier close above it.
                let floor = claims[k] * assets as u128 / total as u128;
                assert!(other[k] >= floor && other[k] <= floor + 5, "claim {k}: {} vs floor {floor}", other[k]);
                assert!(base[k].abs_diff(other[k]) <= 5, "claim {k}: {} vs {}", base[k], other[k]);
            }
            assert!(other.iter().sum::<u128>() <= assets as u128);
        }
    }

    #[test]
    fn the_insurance_share_comes_out_of_the_protocols_part() {
        assert_eq!(insurance_share(1_000, 250, 0), 0);
        assert_eq!(insurance_share(1_000, 250, 1_000), 100);
        assert_eq!(insurance_share(1_000, 250, 2_500), 250);
        assert_eq!(insurance_share(1_000, 200, 2_500), 200, "never more than the protocol's part");
    }
}
