//! The order book: price-time priority over ticks of 0.001 USDC (1 to 999) in lots of 0.001 token,
//! one market account per series holding the Up book, the Down book and the makers' seats.
//!
//! Takers settle against their own trading account and position in the same instruction; makers'
//! proceeds land in their seat inside the market, so a fill never needs the maker's accounts and
//! no crank is needed to trade. Anyone may later move a seat's balance back to its owner.
//!
//! Every fill is at the maker's tick; the taker pays a fee on filled USDC only. Every order needs a
//! fresh index on a live trend. Orders a session key places are anchored: they may not fill more
//! than 0.10 USDC away from the attention-implied value, and what a session sells counts against
//! its daily cap at that worst case. A sweep that stops at the fill cap never leaves its remainder
//! resting across the book. An order rests only within 0.25 USDC of the implied value, and anyone
//! may cancel one that the index has left further behind, so far-off orders cannot hold the
//! book's places or its makers' seats.
//!
//! The market is a keypair account (too large for a program to create), recorded in its series.
use anchor_lang::prelude::*;

use crate::error::TredioError;
use crate::instructions::series::{init_position, Position, Series, OPEN};
use crate::math::{fair_up_usdc_with, mul_div_ceil, FairParams};
use crate::registry::{Registry, STATUS_RETIRED};
use crate::state::{action, pause, Config, TradingAccount};

pub const SEATS: usize = 128;
pub const DEPTH: usize = 128;
pub const TICK: u64 = 1_000;
pub const MIN_TICK: u16 = 1;
pub const MAX_TICK: u16 = 999;
pub const LOT: u64 = 1_000;
pub const ONE_USDC: u64 = 1_000_000;
pub const MAX_DEVIATION: u64 = 100_000;
/// How far from the attention-implied value an order may rest (0.25 USDC), and beyond which anyone
/// may cancel it: a bid that far below it, an ask that far above it.
pub const REST_BAND: u64 = 250_000;
pub const MAX_FILLS: u8 = 40;
/// The smallest order that may rest on the book, by what it locks (0.10 USDC): one-lot dust cannot
/// fill a book's places or its seats.
pub const MIN_REST_USDC: u64 = 100_000;
pub const BPS: u64 = 10_000;

pub const SIDE_UP: u8 = 0;
pub const SIDE_DOWN: u8 = 1;
pub const BUY: u8 = 0;
pub const SELL: u8 = 1;
pub const GTC: u8 = 0;
pub const POST_ONLY: u8 = 1;
pub const IOC: u8 = 2;

#[zero_copy]
#[repr(C)]
#[derive(Default, Debug)]
pub struct Seat {
    /// The trading account this seat belongs to; default when free.
    pub owner: Pubkey,
    pub usdc: u64,
    pub up: u64,
    pub down: u64,
    /// Resting orders of this seat.
    pub orders: u32,
    pub _pad: u32,
}

#[zero_copy]
#[repr(C)]
#[derive(Default, Debug)]
pub struct Order {
    pub size: u64,
    pub seq: u64,
    pub tick: u16,
    pub seat: u16,
    pub _pad: [u8; 4],
}

#[account(zero_copy)]
#[repr(C)]
pub struct Market {
    pub series: u64,
    pub rent_payer: Pubkey,
    /// Taker fees not yet swept to the protocol.
    pub fees: u64,
    pub volume_usdc: u64,
    pub trades: u64,
    pub seq: u64,
    /// Orders in each book: 0 Up bids, 1 Up asks, 2 Down bids, 3 Down asks.
    pub len: [u16; 4],
    pub last_tick: [u16; 2],
    pub _pad: [u8; 4],
    pub seats: [Seat; SEATS],
    /// Bids ascend by tick and asks descend, so the best order is always last; equal ticks keep
    /// time priority (the oldest nearest the end).
    pub books: [[Order; DEPTH]; 4],
}

fn side_bal(p: &mut Position, side: u8) -> &mut u64 {
    if side == SIDE_UP {
        &mut p.up
    } else {
        &mut p.down
    }
}

pub fn cost(size: u64, tick: u16) -> Result<u64> {
    (size / LOT).checked_mul(tick as u64).ok_or_else(|| error!(TredioError::Overflow))
}

/// The taker fee on `usdc` filled, rounded up: a fee never rounds away to nothing.
pub fn fee_on(usdc: u64, bps: u16) -> Result<u64> {
    Ok(u64::try_from(mul_div_ceil(usdc as u128, bps as u128, BPS as u128)?).map_err(|_| TredioError::Overflow)?)
}

/// The worst tick an anchored order may fill at: a buy pays at most fair + 0.10 (rounded down to a
/// tick), a sell gets at least fair - 0.10 (rounded up); a requested tick can only tighten it.
pub fn anchored_limit(dir: u8, fair: u64, requested: u16) -> u16 {
    if dir == BUY {
        let t = ((fair + MAX_DEVIATION) / TICK).min(MAX_TICK as u64) as u16;
        t.min(requested)
    } else {
        let t = (fair.saturating_sub(MAX_DEVIATION).div_ceil(TICK) as u16).max(MIN_TICK);
        t.max(requested)
    }
}

fn crosses(dir: u8, best: u16, limit: u16) -> bool {
    if dir == BUY {
        best <= limit
    } else {
        best >= limit
    }
}

impl Market {
    fn book_of(side: u8, bids: bool) -> usize {
        side as usize * 2 + if bids { 0 } else { 1 }
    }

    fn best(&self, b: usize) -> Option<Order> {
        let n = self.len[b] as usize;
        (n > 0).then(|| self.books[b][n - 1])
    }

    fn seat_of(&self, owner: &Pubkey) -> Option<usize> {
        self.seats.iter().position(|s| s.owner == *owner)
    }

    fn take_seat(&mut self, owner: &Pubkey) -> Result<usize> {
        if let Some(i) = self.seat_of(owner) {
            return Ok(i);
        }
        let i = self.seats.iter().position(|s| s.owner == Pubkey::default()).ok_or(TredioError::BookFull)?;
        self.seats[i].owner = *owner;
        Ok(i)
    }

    /// Returns an order's lock to its seat: a bid's USDC, an ask's tokens.
    fn refund_to_seat(&mut self, b: usize, o: &Order) -> Result<()> {
        let s = &mut self.seats[o.seat as usize];
        if b.is_multiple_of(2) {
            s.usdc = s.usdc.checked_add(cost(o.size, o.tick)?).ok_or(TredioError::Overflow)?;
        } else if b < 2 {
            s.up = s.up.checked_add(o.size).ok_or(TredioError::Overflow)?;
        } else {
            s.down = s.down.checked_add(o.size).ok_or(TredioError::Overflow)?;
        }
        s.orders = s.orders.saturating_sub(1);
        Ok(())
    }

    /// True when an order at `tick` is strictly better than the worst order of book `b`.
    fn beats_worst(&self, b: usize, tick: u16) -> bool {
        let worst = self.books[b][0].tick;
        if b.is_multiple_of(2) {
            tick > worst
        } else {
            tick < worst
        }
    }

    /// Takes the worst order off a full book; its lock goes back to its seat.
    fn evict_worst(&mut self, b: usize) -> Result<()> {
        let o = self.books[b][0];
        let owner = self.seats[o.seat as usize].owner;
        self.refund_to_seat(b, &o)?;
        self.remove(b, 0);
        emit!(OrderCancelled {
            series: self.series,
            side: (b / 2) as u8,
            dir: if b.is_multiple_of(2) { BUY } else { SELL },
            seq: o.seq,
            owner,
            remaining: o.size
        });
        Ok(())
    }

    /// What each seat's resting orders lock, valued as the rest rule values them (`cost` at their ticks).
    pub fn seat_locks(&self) -> Result<Vec<u64>> {
        let mut locks = vec![0u64; SEATS];
        for b in 0..4 {
            for o in &self.books[b][..self.len[b] as usize] {
                let l = &mut locks[o.seat as usize];
                *l = l.checked_add(cost(o.size, o.tick)?).ok_or(TredioError::Overflow)?;
            }
        }
        Ok(locks)
    }

    /// Cancels every resting order of seat `i` (each lock back to the seat, time priority of the
    /// rest kept) and empties the seat for another maker; returns what it held.
    fn clear_seat(&mut self, i: usize) -> Result<(u64, u64, u64)> {
        let owner = self.seats[i].owner;
        for b in 0..4 {
            let n = self.len[b] as usize;
            let mut kept = 0;
            for k in 0..n {
                let o = self.books[b][k];
                if o.seat as usize == i {
                    self.refund_to_seat(b, &o)?;
                    emit!(OrderCancelled {
                        series: self.series,
                        side: (b / 2) as u8,
                        dir: if b.is_multiple_of(2) { BUY } else { SELL },
                        seq: o.seq,
                        owner,
                        remaining: o.size
                    });
                } else {
                    self.books[b][kept] = o;
                    kept += 1;
                }
            }
            self.len[b] = kept as u16;
        }
        let s = &mut self.seats[i];
        let held = (s.usdc, s.up, s.down);
        *s = Seat::default();
        Ok(held)
    }

    fn remove(&mut self, b: usize, at: usize) {
        let n = self.len[b] as usize;
        self.books[b].copy_within(at + 1..n, at);
        self.len[b] -= 1;
    }

    fn insert(&mut self, b: usize, o: Order) -> Result<()> {
        let n = self.len[b] as usize;
        require!(n < DEPTH, TredioError::BookFull);
        let bids = b.is_multiple_of(2);
        let mut at = n;
        while at > 0 {
            let x = &self.books[b][at - 1];
            let worse_or_equal = if bids { x.tick >= o.tick } else { x.tick <= o.tick };
            if !worse_or_equal {
                break;
            }
            at -= 1;
        }
        self.books[b].copy_within(at..n, at + 1);
        self.books[b][at] = o;
        self.len[b] += 1;
        Ok(())
    }
}

#[event]
pub struct MarketListed {
    pub series: u64,
    pub market: Pubkey,
}

#[event]
pub struct Trade {
    pub series: u64,
    pub side: u8,
    pub taker_dir: u8,
    pub maker_seq: u64,
    pub maker: Pubkey,
    pub taker: Pubkey,
    pub tick: u16,
    pub size: u64,
    pub usdc: u64,
    pub fee: u64,
}

#[event]
pub struct OrderPlaced {
    pub series: u64,
    pub side: u8,
    pub dir: u8,
    pub seq: u64,
    pub owner: Pubkey,
    pub tick: u16,
    pub size: u64,
}

#[event]
pub struct OrderCancelled {
    pub series: u64,
    pub side: u8,
    pub dir: u8,
    pub seq: u64,
    pub owner: Pubkey,
    pub remaining: u64,
}

#[event]
pub struct OrderSkipped {
    pub series: u64,
    pub owner: Pubkey,
    /// 1 a post-only order would cross; 2 the fill cap stopped a sweep that still crossed; 3 the
    /// rest locks less than the minimum; 4 the book is full and the rest is no better than its
    /// worst order; 5 every seat is taken.
    pub reason: u8,
    pub unfilled: u64,
}

#[event]
pub struct SeatCollected {
    pub series: u64,
    pub owner: Pubkey,
    pub usdc: u64,
    pub up: u64,
    pub down: u64,
}

/// Every seat was taken and a maker whose rest locks more than `owner`'s seat (the seat whose
/// resting orders locked the least) took it; `owner`'s orders were cancelled and what its seat held
/// went back to its account and position (`SeatCollected` beside it).
#[event]
pub struct SeatTaken {
    pub series: u64,
    pub owner: Pubkey,
    pub by: Pubkey,
    /// What the old owner's resting orders locked, and what the new maker's rest locks.
    pub lock: u64,
    pub rest_lock: u64,
}

#[event]
pub struct FeesSwept {
    pub series: u64,
    pub amount: u64,
}

#[derive(Accounts)]
pub struct InitMarket<'info> {
    #[account(mut, seeds = [b"series", series.id.to_le_bytes().as_ref()], bump = series.bump)]
    pub series: Box<Account<'info, Series>>,
    /// Created in the same transaction by a System `createAccount`, claimed here once.
    #[account(zero)]
    pub market: AccountLoader<'info, Market>,
    pub payer: Signer<'info>,
}

/// Anyone (the keeper) gives an open series its market.
pub fn init_market(ctx: Context<InitMarket>) -> Result<()> {
    let s = &mut ctx.accounts.series;
    require!(s.market == Pubkey::default(), TredioError::MarketExists);
    require!(s.outcome == OPEN, TredioError::SeriesClosed);
    s.market = ctx.accounts.market.key();
    let mut m = ctx.accounts.market.load_init()?;
    m.series = s.id;
    m.rent_payer = ctx.accounts.payer.key();
    emit!(MarketListed { series: s.id, market: s.market });
    Ok(())
}

#[derive(Accounts)]
pub struct Place<'info> {
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(address = config.registry)]
    pub registry: AccountLoader<'info, Registry>,
    #[account(seeds = [b"series", series.id.to_le_bytes().as_ref()], bump = series.bump)]
    pub series: Box<Account<'info, Series>>,
    #[account(mut, address = series.market @ TredioError::WrongMarket)]
    pub market: AccountLoader<'info, Market>,
    #[account(mut)]
    pub account: Box<Account<'info, TradingAccount>>,
    #[account(init_if_needed, payer = payer, space = 8 + Position::INIT_SPACE, seeds = [b"pos", account.key().as_ref(), series.id.to_le_bytes().as_ref()], bump)]
    pub position: Box<Account<'info, Position>>,
    pub signer: Signer<'info>,
    #[account(mut)]
    pub payer: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug)]
pub struct OrderArgs {
    pub side: u8,
    pub dir: u8,
    pub tick: u16,
    pub size: u64,
    pub tif: u8,
    pub max_fills: u8,
}

/// When every seat is taken, a maker whose rest locks more than the seat whose resting orders lock
/// the least takes that seat. `remaining` names that seat's owner (its trading account, then its
/// position in this series, both writable): the owner's orders are cancelled and everything its
/// seat held is credited to them, so nobody loses anything and no cheap set of orders can hold the
/// seats. Returns false (the rest is skipped) when the accounts are missing, are not that seat's
/// owner, or the rest locks no more than it.
fn take_weakest_seat<'info>(m: &mut Market, rest_lock: u64, remaining: &'info [AccountInfo<'info>], series: u64, by: Pubkey) -> Result<bool> {
    let [acct_info, pos_info, ..] = remaining else { return Ok(false) };
    if !acct_info.is_writable || !pos_info.is_writable {
        return Ok(false);
    }
    let Some(i) = m.seat_of(acct_info.key) else { return Ok(false) };
    let locks = m.seat_locks()?;
    let lock = locks[i];
    if locks.iter().any(|l| *l < lock) || rest_lock <= lock {
        return Ok(false);
    }
    let (Ok(mut owner), Ok(mut position)) = (Account::<TradingAccount>::try_from(acct_info), Account::<Position>::try_from(pos_info)) else { return Ok(false) };
    if position.account != acct_info.key() || position.series != series {
        return Ok(false);
    }
    let (usdc, up, down) = m.clear_seat(i)?;
    owner.credit(usdc)?;
    position.up = position.up.checked_add(up).ok_or(TredioError::Overflow)?;
    position.down = position.down.checked_add(down).ok_or(TredioError::Overflow)?;
    owner.exit(&crate::ID)?;
    position.exit(&crate::ID)?;
    emit!(SeatCollected { series, owner: acct_info.key(), usdc, up, down });
    emit!(SeatTaken { series, owner: acct_info.key(), by, lock, rest_lock });
    Ok(true)
}

/// Places an order: fills what crosses (up to `max_fills`), then rests the rest unless IOC. When
/// every seat is taken, the remaining accounts may name the owner of the seat it would take
/// (`take_weakest_seat`).
pub fn place(ctx: Context<Place>, o: OrderArgs) -> Result<()> {
    require!(ctx.accounts.config.paused & pause::BOOK == 0, TredioError::Paused);
    require!(o.side <= SIDE_DOWN && o.dir <= SELL && o.tif <= IOC, TredioError::BadOrder);
    require!((MIN_TICK..=MAX_TICK).contains(&o.tick), TredioError::BadOrder);
    require!(o.size > 0 && o.size.is_multiple_of(LOT), TredioError::BadOrder);
    require!(o.max_fills >= 1 && o.max_fills <= MAX_FILLS, TredioError::BadOrder);
    let now = Clock::get()?.unix_timestamp;
    let series = &ctx.accounts.series;
    require!(series.outcome == OPEN && now < series.expiry, TredioError::SeriesClosed);
    let fee_bps = ctx.accounts.config.taker_fee_bps;
    let signer = ctx.accounts.signer.key();
    let account_key = ctx.accounts.account.key();
    // The signer is authorised before anything else, so no path (a post-only order that would cross
    // returns early) runs for someone who may not place here; what the order moves is counted below.
    ctx.accounts.account.authorize(&signer, action::PLACE_ORDER, 0, now)?;

    // Every order needs a fresh index on a live trend: nobody trades a series whose measurement
    // stopped, on old data or toward a void. Session orders are anchored to the implied value.
    let fair = fair_value(&ctx.accounts.registry, series, o.side, now)?;
    let mut limit = o.tick;
    if ctx.accounts.account.is_session(&signer) {
        limit = anchored_limit(o.dir, fair, o.tick);
    }

    let mut m = ctx.accounts.market.load_mut()?;
    let maker_book = Market::book_of(o.side, o.dir == SELL);
    let crossing = m.best(maker_book).is_some_and(|b| crosses(o.dir, b.tick, limit));
    if o.tif == POST_ONLY && crossing {
        emit!(OrderSkipped { series: series.id, owner: account_key, reason: 1, unfilled: o.size });
        return Ok(());
    }

    let (mut filled, mut usdc_total, mut fee_total, mut fills) = (0u64, 0u64, 0u64, 0u8);
    while filled < o.size && fills < o.max_fills {
        let Some(best) = m.best(maker_book) else { break };
        if !crosses(o.dir, best.tick, limit) {
            break;
        }
        let at = m.len[maker_book] as usize - 1;
        if m.seats[best.seat as usize].owner == account_key {
            // Self-trade prevention: the resting order is cancelled, its lock goes to the seat.
            m.refund_to_seat(maker_book, &best)?;
            m.remove(maker_book, at);
            emit!(OrderCancelled { series: series.id, side: o.side, dir: 1 - o.dir, seq: best.seq, owner: account_key, remaining: best.size });
            continue;
        }
        let q = best.size.min(o.size - filled);
        let usdc = cost(q, best.tick)?;
        let fee = fee_on(usdc, fee_bps)?;
        let maker = m.seats[best.seat as usize].owner;
        {
            let seat = &mut m.seats[best.seat as usize];
            if o.dir == BUY {
                seat.usdc = seat.usdc.checked_add(usdc).ok_or(TredioError::Overflow)?;
            } else if o.side == SIDE_UP {
                seat.up = seat.up.checked_add(q).ok_or(TredioError::Overflow)?;
            } else {
                seat.down = seat.down.checked_add(q).ok_or(TredioError::Overflow)?;
            }
        }
        if q == best.size {
            m.seats[best.seat as usize].orders = m.seats[best.seat as usize].orders.saturating_sub(1);
            m.remove(maker_book, at);
        } else {
            m.books[maker_book][at].size -= q;
        }
        filled += q;
        usdc_total = usdc_total.checked_add(usdc).ok_or(TredioError::Overflow)?;
        fee_total = fee_total.checked_add(fee).ok_or(TredioError::Overflow)?;
        fills += 1;
        m.fees = m.fees.checked_add(fee).ok_or(TredioError::Overflow)?;
        m.volume_usdc = m.volume_usdc.saturating_add(usdc);
        m.trades += 1;
        m.last_tick[o.side as usize] = best.tick;
        emit!(Trade { series: series.id, side: o.side, taker_dir: o.dir, maker_seq: best.seq, maker, taker: account_key, tick: best.tick, size: q, usdc, fee });
    }

    // The taker settles against its own account and position.
    let a = &mut ctx.accounts.account;
    let p = &mut ctx.accounts.position;
    init_position(p, account_key, series.id, ctx.bumps.position, ctx.accounts.payer.key());
    let mut outflow = 0u64;
    // Tokens a session sells, filled or resting: each may go up to MAX_DEVIATION under the implied
    // value, so that worst case counts against the session's daily cap.
    let mut sold = if o.dir == SELL { filled } else { 0 };
    if o.dir == BUY {
        let paid = usdc_total.checked_add(fee_total).ok_or(TredioError::Overflow)?;
        a.debit(paid)?;
        outflow = paid;
        let b = side_bal(p, o.side);
        *b = b.checked_add(filled).ok_or(TredioError::Overflow)?;
    } else {
        let b = side_bal(p, o.side);
        *b = b.checked_sub(filled).ok_or(TredioError::InsufficientTokens)?;
        a.credit(usdc_total - fee_total)?;
    }

    let left = o.size - filled;
    if left > 0 && o.tif != IOC {
        let rest_book = Market::book_of(o.side, o.dir == BUY);
        let rest_lock = cost(left, limit)?;
        // What fills stays filled; a rest that may not rest is dropped and said why.
        let mut skip = if m.best(maker_book).is_some_and(|b| crosses(o.dir, b.tick, limit)) {
            // The fill cap stopped the sweep: resting now would cross the book.
            Some(2)
        } else if rest_lock < MIN_REST_USDC {
            Some(3)
        } else if m.len[rest_book] as usize == DEPTH && !m.beats_worst(rest_book, limit) {
            Some(4)
        } else if !within_rest_band(o.dir, fair, limit) {
            Some(6)
        } else {
            None
        };
        if skip.is_none()
            && m.seat_of(&account_key).is_none()
            && m.seats.iter().all(|s| s.owner != Pubkey::default())
            && !take_weakest_seat(&mut m, rest_lock, ctx.remaining_accounts, series.id, account_key)?
        {
            skip = Some(5);
        }
        if let Some(reason) = skip {
            emit!(OrderSkipped { series: series.id, owner: account_key, reason, unfilled: left });
        } else {
            // Taking a seat may have cancelled orders of this book: it is full only if it still is.
            if m.len[rest_book] as usize == DEPTH {
                // A better price takes the place of the worst order, whose lock goes back to its seat.
                m.evict_worst(rest_book)?;
            }
            if o.dir == BUY {
                let lock = cost(left, limit)?;
                a.debit(lock)?;
                outflow = outflow.checked_add(lock).ok_or(TredioError::Overflow)?;
            } else {
                let b = side_bal(p, o.side);
                *b = b.checked_sub(left).ok_or(TredioError::InsufficientTokens)?;
                sold = sold.checked_add(left).ok_or(TredioError::Overflow)?;
            }
            let seat = m.take_seat(&account_key)?;
            m.seats[seat].orders += 1;
            m.seq += 1;
            let seq = m.seq;
            m.insert(rest_book, Order { size: left, seq, tick: limit, seat: seat as u16, _pad: [0; 4] })?;
            emit!(OrderPlaced { series: series.id, side: o.side, dir: o.dir, seq, owner: account_key, tick: limit, size: left });
        }
    }
    let at_risk = u64::try_from(mul_div_ceil(sold as u128, MAX_DEVIATION as u128, ONE_USDC as u128)?).map_err(|_| TredioError::Overflow)?;
    outflow = outflow.checked_add(at_risk).ok_or(TredioError::Overflow)?;
    a.authorize(&signer, action::PLACE_ORDER, outflow, now)
}

/// The attention-implied value of `side` (USDC per token) from a fresh index of a live trend, under the
/// registry's fair-value parameters (today's constants until the admin sets them).
fn fair_value(registry: &AccountLoader<Registry>, series: &Series, side: u8, now: i64) -> Result<u64> {
    let info = registry.to_account_info();
    let (r, ext) = crate::ext::registry_parts(&info)?;
    let f = ext.map_or(FairParams::DEFAULT, |e| e.fair());
    let t = r.slot_of(series.slot, series.trend_number)?;
    require!(t.status != STATUS_RETIRED && t.is_fresh(r.params.staleness_limit, now), TredioError::IndexStale);
    let up = u64::try_from(fair_up_usdc_with(t.index, series.opening_index, (series.expiry - now) as u64, &f)?).map_err(|_| TredioError::Overflow)?;
    Ok(if side == SIDE_UP { up } else { ONE_USDC - up })
}

/// Whether an order at `tick` may rest: a bid no more than `REST_BAND` under the implied value, an
/// ask no more than `REST_BAND` over it.
pub fn within_rest_band(dir: u8, fair: u64, tick: u16) -> bool {
    let price = tick as u64 * TICK;
    if dir == BUY {
        price.saturating_add(REST_BAND) >= fair
    } else {
        price <= fair.saturating_add(REST_BAND)
    }
}

#[derive(Accounts)]
pub struct PruneOrder<'info> {
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(address = config.registry)]
    pub registry: AccountLoader<'info, Registry>,
    #[account(seeds = [b"series", series.id.to_le_bytes().as_ref()], bump = series.bump)]
    pub series: Box<Account<'info, Series>>,
    #[account(mut, address = series.market @ TredioError::WrongMarket)]
    pub market: AccountLoader<'info, Market>,
}

/// Anyone cancels a resting order (by side, direction and sequence number) that the index has left
/// more than `REST_BAND` behind; its lock goes back to its seat, and `collect` frees a seat with no
/// orders left. Before expiry only (after it, `cancel_expired` clears the book).
pub fn prune_order(ctx: Context<PruneOrder>, side: u8, dir: u8, seq: u64) -> Result<()> {
    require!(side <= SIDE_DOWN && dir <= SELL, TredioError::BadOrder);
    let now = Clock::get()?.unix_timestamp;
    let series = &ctx.accounts.series;
    require!(series.outcome == OPEN && now < series.expiry, TredioError::SeriesClosed);
    let fair = fair_value(&ctx.accounts.registry, series, side, now)?;
    let mut m = ctx.accounts.market.load_mut()?;
    let b = Market::book_of(side, dir == BUY);
    let n = m.len[b] as usize;
    let at = (0..n).find(|&i| m.books[b][i].seq == seq).ok_or(TredioError::UnknownOrder)?;
    let o = m.books[b][at];
    require!(!within_rest_band(dir, fair, o.tick), TredioError::OrderInBand);
    let owner = m.seats[o.seat as usize].owner;
    m.refund_to_seat(b, &o)?;
    m.remove(b, at);
    emit!(OrderCancelled { series: series.id, side, dir, seq, owner, remaining: o.size });
    Ok(())
}

#[derive(Accounts)]
pub struct Cancel<'info> {
    #[account(seeds = [b"series", series.id.to_le_bytes().as_ref()], bump = series.bump)]
    pub series: Box<Account<'info, Series>>,
    #[account(mut, address = series.market @ TredioError::WrongMarket)]
    pub market: AccountLoader<'info, Market>,
    #[account(mut)]
    pub account: Box<Account<'info, TradingAccount>>,
    #[account(mut, seeds = [b"pos", account.key().as_ref(), series.id.to_le_bytes().as_ref()], bump = position.bump)]
    pub position: Box<Account<'info, Position>>,
    pub signer: Signer<'info>,
}

/// Cancels the caller's resting order `seq`; its lock returns to the account or position.
/// Allowed after expiry too.
pub fn cancel(ctx: Context<Cancel>, side: u8, dir: u8, seq: u64) -> Result<()> {
    require!(side <= SIDE_DOWN && dir <= SELL, TredioError::BadOrder);
    let now = Clock::get()?.unix_timestamp;
    let account_key = ctx.accounts.account.key();
    ctx.accounts.account.authorize(&ctx.accounts.signer.key(), action::CANCEL_ORDER, 0, now)?;
    let mut m = ctx.accounts.market.load_mut()?;
    let b = Market::book_of(side, dir == BUY);
    let n = m.len[b] as usize;
    let at = m.books[b][..n].iter().position(|x| x.seq == seq).ok_or(TredioError::UnknownOrder)?;
    let o = m.books[b][at];
    require!(m.seats[o.seat as usize].owner == account_key, TredioError::NotAuthorized);
    m.remove(b, at);
    m.seats[o.seat as usize].orders = m.seats[o.seat as usize].orders.saturating_sub(1);
    if dir == BUY {
        ctx.accounts.account.credit(cost(o.size, o.tick)?)?;
    } else {
        let p = &mut ctx.accounts.position;
        let bal = if side == SIDE_UP { &mut p.up } else { &mut p.down };
        *bal = bal.checked_add(o.size).ok_or(TredioError::Overflow)?;
    }
    emit!(OrderCancelled { series: ctx.accounts.series.id, side, dir, seq, owner: account_key, remaining: o.size });
    Ok(())
}

#[derive(Accounts)]
pub struct Collect<'info> {
    #[account(seeds = [b"series", series.id.to_le_bytes().as_ref()], bump = series.bump)]
    pub series: Box<Account<'info, Series>>,
    #[account(mut, address = series.market @ TredioError::WrongMarket)]
    pub market: AccountLoader<'info, Market>,
    #[account(mut)]
    pub account: Box<Account<'info, TradingAccount>>,
    #[account(init_if_needed, payer = payer, space = 8 + Position::INIT_SPACE, seeds = [b"pos", account.key().as_ref(), series.id.to_le_bytes().as_ref()], bump)]
    pub position: Box<Account<'info, Position>>,
    #[account(mut)]
    pub payer: Signer<'info>,
    pub system_program: Program<'info, System>,
}

/// Anyone moves a seat's balances back to its owner's account and position; an empty seat with no
/// resting orders is freed for another maker.
pub fn collect(ctx: Context<Collect>) -> Result<()> {
    let account_key = ctx.accounts.account.key();
    let mut m = ctx.accounts.market.load_mut()?;
    let i = m.seat_of(&account_key).ok_or(TredioError::UnknownOrder)?;
    let (usdc, up, down, orders) = {
        let s = &mut m.seats[i];
        let v = (s.usdc, s.up, s.down, s.orders);
        s.usdc = 0;
        s.up = 0;
        s.down = 0;
        v
    };
    if orders == 0 {
        m.seats[i].owner = Pubkey::default();
    }
    ctx.accounts.account.credit(usdc)?;
    let p = &mut ctx.accounts.position;
    init_position(p, account_key, ctx.accounts.series.id, ctx.bumps.position, ctx.accounts.payer.key());
    p.up = p.up.checked_add(up).ok_or(TredioError::Overflow)?;
    p.down = p.down.checked_add(down).ok_or(TredioError::Overflow)?;
    emit!(SeatCollected { series: ctx.accounts.series.id, owner: account_key, usdc, up, down });
    Ok(())
}

#[derive(Accounts)]
pub struct MarketUpkeep<'info> {
    #[account(mut, seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(seeds = [b"series", series.id.to_le_bytes().as_ref()], bump = series.bump)]
    pub series: Box<Account<'info, Series>>,
    #[account(mut, address = series.market @ TredioError::WrongMarket)]
    pub market: AccountLoader<'info, Market>,
}

/// After expiry anyone cancels up to `max` resting orders (oldest-best first); locks go to seats.
pub fn cancel_expired(ctx: Context<MarketUpkeep>, max: u8) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    require!(now >= ctx.accounts.series.expiry, TredioError::NotExpired);
    let mut m = ctx.accounts.market.load_mut()?;
    let mut left = max.min(60);
    for b in [1usize, 3, 0, 2] {
        while left > 0 {
            let Some(o) = m.best(b) else { break };
            let at = m.len[b] as usize - 1;
            let owner = m.seats[o.seat as usize].owner;
            m.refund_to_seat(b, &o)?;
            m.remove(b, at);
            emit!(OrderCancelled { series: m.series, side: (b / 2) as u8, dir: if b % 2 == 0 { BUY } else { SELL }, seq: o.seq, owner, remaining: o.size });
            left -= 1;
        }
    }
    Ok(())
}

/// Anyone moves a market's taker fees to the protocol's fee balance.
pub fn sweep_fees(ctx: Context<MarketUpkeep>) -> Result<()> {
    let mut m = ctx.accounts.market.load_mut()?;
    let amount = m.fees;
    m.fees = 0;
    let c = &mut ctx.accounts.config;
    c.fees = c.fees.checked_add(amount).ok_or(TredioError::Overflow)?;
    emit!(FeesSwept { series: m.series, amount });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn anchored_limits_match_the_vectors() {
        assert_eq!(anchored_limit(BUY, 500_000, MAX_TICK), 600);
        assert_eq!(anchored_limit(BUY, 500_000, 580), 580);
        assert_eq!(anchored_limit(SELL, 500_000, MIN_TICK), 400);
        assert_eq!(anchored_limit(SELL, 500_500, MIN_TICK), 401);
        assert_eq!(anchored_limit(SELL, 50_000, MIN_TICK), MIN_TICK);
        assert_eq!(anchored_limit(BUY, 950_000, MAX_TICK), MAX_TICK);
    }

    #[test]
    fn costs_and_fees() {
        assert_eq!(cost(10_000, 500).unwrap(), 5_000);
        assert_eq!(fee_on(5_000, 30).unwrap(), 15);
        assert_eq!(fee_on(333, 30).unwrap(), 1, "0.999 rounds up");
        assert_eq!(fee_on(0, 30).unwrap(), 0);
    }

    #[test]
    fn layout() {
        assert_eq!(std::mem::size_of::<Market>(), 88 + 128 * 64 + 4 * 128 * 24);
    }
}

#[derive(Accounts)]
pub struct CloseMarket<'info> {
    #[account(mut, seeds = [b"series", series.id.to_le_bytes().as_ref()], bump = series.bump)]
    pub series: Box<Account<'info, Series>>,
    #[account(mut, address = series.market @ TredioError::WrongMarket)]
    pub market: AccountLoader<'info, Market>,
    /// CHECK: receives the market's rent; must be whoever paid it (checked against the market).
    #[account(mut)]
    pub rent_payer: UncheckedAccount<'info>,
}

#[event]
pub struct MarketClosed {
    pub series: u64,
    pub market: Pubkey,
}

/// Anyone closes an expired market once its books are empty, every seat is collected and its fees
/// are swept; the rent returns to whoever paid it.
pub fn close_market(ctx: Context<CloseMarket>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    require!(now >= ctx.accounts.series.expiry, TredioError::NotExpired);
    {
        let m = ctx.accounts.market.load()?;
        require!(m.rent_payer == ctx.accounts.rent_payer.key(), TredioError::NotAuthorized);
        require!(m.len.iter().all(|n| *n == 0), TredioError::MarketNotEmpty);
        require!(m.fees == 0, TredioError::MarketNotEmpty);
        require!(m.seats.iter().all(|s| s.usdc == 0 && s.up == 0 && s.down == 0 && s.orders == 0), TredioError::MarketNotEmpty);
    }
    let market = ctx.accounts.market.key();
    ctx.accounts.market.close(ctx.accounts.rent_payer.to_account_info())?;
    let s = &mut ctx.accounts.series;
    s.market = Pubkey::default();
    emit!(MarketClosed { series: s.id, market });
    Ok(())
}
