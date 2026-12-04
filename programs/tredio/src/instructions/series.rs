//! Up/Down series: a trend's index above (Up) or at-or-below (Down) its opening index at expiry.
//! A complete set (1 Up + 1 Down) costs exactly 1 USDC and redeems for 1 USDC at any time; after
//! settlement the winning side pays 1 USDC; a series with no settlement value two days after its
//! expiry is void and every token pays 0.5 USDC.
//!
//! PDA seeds:
//! - `["head", trend number, window]`: the latest series of a trend and window.
//! - `["series", id]`: a series.
//! - `["up", id]`, `["down", id]`: the series' SPL mints (authority: the config PDA), for tokens a
//!   holder takes out to a wallet.
//! - `["pos", account, id]`: a trading account's Up and Down balance in a series.
use anchor_lang::prelude::*;
use anchor_spl::token::{Mint, Token};

use crate::error::TredioError;
use crate::registry::{Registry, STATUS_ACTIVE, STATUS_EMPTY};
use crate::state::{action, pause, Config, TradingAccount};

pub const WINDOW_24H: i64 = 86_400;
pub const WINDOW_7D: i64 = 7 * 86_400;
pub const VOID_GRACE: i64 = 2 * 86_400;

pub const OPEN: u8 = 0;
pub const UP: u8 = 1;
pub const DOWN: u8 = 2;
pub const VOID: u8 = 3;

#[account]
#[derive(InitSpace)]
pub struct SeriesHead {
    pub trend_number: u32,
    pub window: i64,
    pub latest: u64,
    pub latest_expiry: i64,
    pub count: u32,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Series {
    pub id: u64,
    pub trend_number: u32,
    pub slot: u8,
    pub window: i64,
    /// 1, 2, ... per trend and window.
    pub number: u32,
    pub opened_at: i64,
    pub expiry: i64,
    pub opening_index: u64,
    pub settlement_index: u64,
    pub outcome: u8,
    pub up_mint: Pubkey,
    pub down_mint: Pubkey,
    /// The series' order book account (set by `init_market`).
    pub market: Pubkey,
    pub up_supply: u64,
    pub down_supply: u64,
    /// USDC held for this series.
    pub backing: u64,
    pub bump: u8,
}

impl Series {
    /// What the series owes its holders in USDC: the larger side while open, the winners once
    /// settled, half of every token when void.
    pub fn obligations(&self) -> Result<u64> {
        Ok(match self.outcome {
            UP => self.up_supply,
            DOWN => self.down_supply,
            VOID => self.up_supply.checked_add(self.down_supply).ok_or(TredioError::Overflow)? / 2,
            _ => self.up_supply.max(self.down_supply),
        })
    }

    pub fn trading(&self, now: i64) -> bool {
        self.outcome == OPEN && now < self.expiry
    }
}

#[account]
#[derive(InitSpace)]
pub struct Position {
    pub account: Pubkey,
    pub series: u64,
    pub up: u64,
    pub down: u64,
    pub bump: u8,
    /// Who paid the position's rent; it goes back to them when the position closes.
    pub rent_payer: Pubkey,
}

#[event]
pub struct SeriesOpened {
    pub series: u64,
    pub trend_number: u32,
    pub window: i64,
    pub number: u32,
    pub opened_at: i64,
    pub expiry: i64,
    pub opening_index: u64,
    pub up_mint: Pubkey,
    pub down_mint: Pubkey,
}

#[event]
pub struct SetsMinted {
    pub series: u64,
    pub account: Pubkey,
    pub amount: u64,
}

#[event]
pub struct SetsRedeemed {
    pub series: u64,
    pub account: Pubkey,
    pub amount: u64,
}

#[event]
pub struct SeriesSettled {
    pub series: u64,
    pub outcome: u8,
    pub opening_index: u64,
    pub settlement_index: u64,
}

#[event]
pub struct WinningsRedeemed {
    pub series: u64,
    pub account: Pubkey,
    pub up: u64,
    pub down: u64,
    pub payout: u64,
}

#[derive(Accounts)]
#[instruction(slot: u8, trend_number: u32, window: i64)]
pub struct OpenSeries<'info> {
    #[account(mut, seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, address = config.registry)]
    pub registry: AccountLoader<'info, Registry>,
    #[account(init_if_needed, payer = payer, space = 8 + SeriesHead::INIT_SPACE, seeds = [b"head", trend_number.to_le_bytes().as_ref(), window.to_le_bytes().as_ref()], bump)]
    pub head: Box<Account<'info, SeriesHead>>,
    #[account(init, payer = payer, space = 8 + Series::INIT_SPACE, seeds = [b"series", config.next_series.to_le_bytes().as_ref()], bump)]
    pub series: Box<Account<'info, Series>>,
    #[account(init, payer = payer, seeds = [b"up", config.next_series.to_le_bytes().as_ref()], bump, mint::decimals = 6, mint::authority = config)]
    pub up_mint: Box<Account<'info, Mint>>,
    #[account(init, payer = payer, seeds = [b"down", config.next_series.to_le_bytes().as_ref()], bump, mint::decimals = 6, mint::authority = config)]
    pub down_mint: Box<Account<'info, Mint>>,
    #[account(mut)]
    pub payer: Signer<'info>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

/// The top of the method's 0 to 100 scale, in registry units (the registry itself accepts up to MAX_INDEX).
pub const SCALE_TOP: u64 = 100 * crate::registry::INDEX_SCALE;

/// Anyone (the keeper) opens a trend's next series once the previous one of that window expired.
/// The trend must be Active with a fresh index; the opening index is the current index.
pub fn open_series(ctx: Context<OpenSeries>, slot: u8, trend_number: u32, window: i64) -> Result<()> {
    let config = &mut ctx.accounts.config;
    require!(config.paused & pause::SERIES == 0, TredioError::Paused);
    require!(window == WINDOW_24H || window == WINDOW_7D || (config.test_window != 0 && window == config.test_window), TredioError::BadWindow);
    let now = Clock::get()?.unix_timestamp;
    let head = &mut ctx.accounts.head;
    require!(head.count == 0 || now >= head.latest_expiry, TredioError::SeriesStillOpen);
    let mut r = ctx.accounts.registry.load_mut()?;
    let staleness = r.params.staleness_limit;
    let t = r.slot_of_mut(slot, trend_number)?;
    require!(t.status == STATUS_ACTIVE, TredioError::TrendNotActive);
    require!(t.is_fresh(staleness, now), TredioError::IndexStale);
    // The method's scale ends at 100 points: a series opened there has an Up that can never win
    // (Up needs the index to close above where it opened), so none opens (review of 2026-12-04).
    require!(t.index < SCALE_TOP, TredioError::IndexOutOfBounds);
    let expiry = now.checked_add(window).ok_or(TredioError::Overflow)?;
    t.register_expiry(expiry, now)?;
    let opening_index = t.index;

    let id = config.next_series;
    config.next_series = id.checked_add(1).ok_or(TredioError::Overflow)?;
    head.trend_number = trend_number;
    head.window = window;
    head.latest = id;
    head.latest_expiry = expiry;
    head.count = head.count.checked_add(1).ok_or(TredioError::Overflow)?;
    head.bump = ctx.bumps.head;
    let s = &mut ctx.accounts.series;
    s.id = id;
    s.trend_number = trend_number;
    s.slot = slot;
    s.window = window;
    s.number = head.count;
    s.opened_at = now;
    s.expiry = expiry;
    s.opening_index = opening_index;
    s.outcome = OPEN;
    s.up_mint = ctx.accounts.up_mint.key();
    s.down_mint = ctx.accounts.down_mint.key();
    s.bump = ctx.bumps.series;
    emit!(SeriesOpened {
        series: id,
        trend_number,
        window,
        number: s.number,
        opened_at: now,
        expiry,
        opening_index,
        up_mint: s.up_mint,
        down_mint: s.down_mint
    });
    Ok(())
}

#[derive(Accounts)]
pub struct MintSets<'info> {
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(address = config.registry)]
    pub registry: AccountLoader<'info, Registry>,
    #[account(mut, seeds = [b"series", series.id.to_le_bytes().as_ref()], bump = series.bump)]
    pub series: Box<Account<'info, Series>>,
    #[account(mut)]
    pub account: Box<Account<'info, TradingAccount>>,
    #[account(init_if_needed, payer = payer, space = 8 + Position::INIT_SPACE, seeds = [b"pos", account.key().as_ref(), series.id.to_le_bytes().as_ref()], bump)]
    pub position: Box<Account<'info, Position>>,
    pub signer: Signer<'info>,
    #[account(mut)]
    pub payer: Signer<'info>,
    pub system_program: Program<'info, System>,
}

/// Moves `amount` USDC from the account into the series and credits `amount` Up and `amount` Down.
/// New risk: the series must be trading and the trend Active with a fresh index.
pub fn mint_sets(ctx: Context<MintSets>, amount: u64) -> Result<()> {
    require!(amount > 0, TredioError::ZeroAmount);
    require!(ctx.accounts.config.paused & pause::SERIES == 0, TredioError::Paused);
    let now = Clock::get()?.unix_timestamp;
    let s = &mut ctx.accounts.series;
    require!(s.trading(now), TredioError::SeriesClosed);
    {
        let r = ctx.accounts.registry.load()?;
        let t = r.slot_of(s.slot, s.trend_number)?;
        require!(t.status == STATUS_ACTIVE, TredioError::TrendNotActive);
        require!(t.is_fresh(r.params.staleness_limit, now), TredioError::IndexStale);
    }
    let a = &mut ctx.accounts.account;
    a.authorize(&ctx.accounts.signer.key(), action::MINT_SETS, amount, now)?;
    a.debit(amount)?;
    let p = &mut ctx.accounts.position;
    init_position(p, a.key(), s.id, ctx.bumps.position, ctx.accounts.payer.key());
    p.up = p.up.checked_add(amount).ok_or(TredioError::Overflow)?;
    p.down = p.down.checked_add(amount).ok_or(TredioError::Overflow)?;
    s.up_supply = s.up_supply.checked_add(amount).ok_or(TredioError::Overflow)?;
    s.down_supply = s.down_supply.checked_add(amount).ok_or(TredioError::Overflow)?;
    s.backing = s.backing.checked_add(amount).ok_or(TredioError::Overflow)?;
    emit!(SetsMinted { series: s.id, account: a.key(), amount });
    Ok(())
}

pub fn init_position(p: &mut Position, account: Pubkey, series: u64, bump: u8, rent_payer: Pubkey) {
    if p.account == Pubkey::default() {
        p.account = account;
        p.series = series;
        p.bump = bump;
        p.rent_payer = rent_payer;
    }
}

#[derive(Accounts)]
pub struct ClosePosition<'info> {
    #[account(seeds = [b"series", series.id.to_le_bytes().as_ref()], bump = series.bump)]
    pub series: Box<Account<'info, Series>>,
    #[account(mut, close = rent_payer, seeds = [b"pos", position.account.as_ref(), series.id.to_le_bytes().as_ref()], bump = position.bump)]
    pub position: Box<Account<'info, Position>>,
    /// CHECK: only receives the rent, and must be the payer the position recorded.
    #[account(mut, address = position.rent_payer @ TredioError::NotAuthorized)]
    pub rent_payer: UncheckedAccount<'info>,
}

#[event]
pub struct OutcomePositionClosed {
    pub series: u64,
    pub account: Pubkey,
    pub rent_payer: Pubkey,
}

/// Anyone closes an empty position of a settled or void series; the rent goes back to whoever paid
/// it. Nothing can trade the series again, so the position is never needed again (a later collect
/// of a market seat would open a new one at the collector's cost).
pub fn close_position(ctx: Context<ClosePosition>) -> Result<()> {
    require!(ctx.accounts.series.outcome != OPEN, TredioError::NotSettled);
    let p = &ctx.accounts.position;
    require!(p.up == 0 && p.down == 0, TredioError::PositionNotEmpty);
    emit!(OutcomePositionClosed { series: p.series, account: p.account, rent_payer: p.rent_payer });
    Ok(())
}

#[derive(Accounts)]
pub struct Redeem<'info> {
    #[account(mut, seeds = [b"series", series.id.to_le_bytes().as_ref()], bump = series.bump)]
    pub series: Box<Account<'info, Series>>,
    #[account(mut)]
    pub account: Box<Account<'info, TradingAccount>>,
    #[account(mut, seeds = [b"pos", account.key().as_ref(), series.id.to_le_bytes().as_ref()], bump = position.bump)]
    pub position: Box<Account<'info, Position>>,
    pub signer: Signer<'info>,
}

/// Burns `amount` Up and `amount` Down for `amount` USDC, in any state of the series.
pub fn redeem_sets(ctx: Context<Redeem>, amount: u64) -> Result<()> {
    require!(amount > 0, TredioError::ZeroAmount);
    let now = Clock::get()?.unix_timestamp;
    let a = &mut ctx.accounts.account;
    a.authorize(&ctx.accounts.signer.key(), action::REDEEM, 0, now)?;
    let p = &mut ctx.accounts.position;
    p.up = p.up.checked_sub(amount).ok_or(TredioError::InsufficientTokens)?;
    p.down = p.down.checked_sub(amount).ok_or(TredioError::InsufficientTokens)?;
    let s = &mut ctx.accounts.series;
    s.up_supply = s.up_supply.checked_sub(amount).ok_or(TredioError::Overflow)?;
    s.down_supply = s.down_supply.checked_sub(amount).ok_or(TredioError::Overflow)?;
    s.backing = s.backing.checked_sub(amount).ok_or(TredioError::Overflow)?;
    a.credit(amount)?;
    emit!(SetsRedeemed { series: s.id, account: a.key(), amount });
    Ok(())
}

/// Burns settled tokens (losing ones included) for the payout: the winning side at 1 USDC each, or
/// half of all of them when void (rounded down once per call).
pub fn redeem_winnings(ctx: Context<Redeem>, up: u64, down: u64) -> Result<()> {
    require!(up > 0 || down > 0, TredioError::ZeroAmount);
    let now = Clock::get()?.unix_timestamp;
    let s = &mut ctx.accounts.series;
    require!(s.outcome != OPEN, TredioError::NotSettled);
    let a = &mut ctx.accounts.account;
    a.authorize(&ctx.accounts.signer.key(), action::REDEEM, 0, now)?;
    let p = &mut ctx.accounts.position;
    p.up = p.up.checked_sub(up).ok_or(TredioError::InsufficientTokens)?;
    p.down = p.down.checked_sub(down).ok_or(TredioError::InsufficientTokens)?;
    let payout = match s.outcome {
        UP => up,
        DOWN => down,
        _ => up.checked_add(down).ok_or(TredioError::Overflow)? / 2,
    };
    s.up_supply = s.up_supply.checked_sub(up).ok_or(TredioError::Overflow)?;
    s.down_supply = s.down_supply.checked_sub(down).ok_or(TredioError::Overflow)?;
    s.backing = s.backing.checked_sub(payout).ok_or(TredioError::Overflow)?;
    a.credit(payout)?;
    emit!(WinningsRedeemed { series: s.id, account: a.key(), up, down, payout });
    Ok(())
}

#[derive(Accounts)]
pub struct Settle<'info> {
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    /// Written: the series releases its hold on the captured settlement.
    #[account(mut, address = config.registry)]
    pub registry: AccountLoader<'info, Registry>,
    #[account(mut, seeds = [b"series", series.id.to_le_bytes().as_ref()], bump = series.bump)]
    pub series: Box<Account<'info, Series>>,
}

/// Anyone settles an expired series from the registry's captured value: Up when the settlement is
/// strictly above the opening index, Down otherwise; void after the grace period without a value.
/// The registry holds that value until every series of the expiry has settled, however late.
pub fn settle_series(ctx: Context<Settle>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let s = &mut ctx.accounts.series;
    require!(s.outcome == OPEN, TredioError::AlreadySettled);
    require!(now >= s.expiry, TredioError::NotExpired);
    let mut r = ctx.accounts.registry.load_mut()?;
    // A slot taken over by a later trend no longer answers for this series.
    let mut t = r.slots.get_mut(s.slot as usize).filter(|t| t.number == s.trend_number && t.status != STATUS_EMPTY);
    let (finalized, value) = t.as_ref().map_or((false, 0), |t| t.settlement_of(s.expiry));
    if finalized {
        s.outcome = if value > s.opening_index { UP } else { DOWN };
        s.settlement_index = value;
    } else {
        require!(now >= s.expiry.checked_add(VOID_GRACE).ok_or(TredioError::Overflow)?, TredioError::NotSettleable);
        s.outcome = VOID;
    }
    if let Some(t) = t.as_mut() {
        t.release(s.expiry);
    }
    emit!(SeriesSettled { series: s.id, outcome: s.outcome, opening_index: s.opening_index, settlement_index: s.settlement_index });
    Ok(())
}

#[derive(Accounts)]
pub struct MoveOutcome<'info> {
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(seeds = [b"series", series.id.to_le_bytes().as_ref()], bump = series.bump)]
    pub series: Box<Account<'info, Series>>,
    /// The series' Up or Down mint.
    #[account(mut, constraint = mint.key() == series.up_mint || mint.key() == series.down_mint @ TredioError::WrongMarket)]
    pub mint: Box<Account<'info, Mint>>,
    pub account: Box<Account<'info, TradingAccount>>,
    #[account(mut, seeds = [b"pos", account.key().as_ref(), series.id.to_le_bytes().as_ref()], bump = position.bump)]
    pub position: Box<Account<'info, Position>>,
    #[account(mut, token::mint = mint)]
    pub wallet_tokens: Box<Account<'info, anchor_spl::token::TokenAccount>>,
    pub wallet: Signer<'info>,
    pub token_program: Program<'info, Token>,
}

#[event]
pub struct OutcomeMoved {
    pub series: u64,
    pub account: Pubkey,
    pub up: bool,
    pub to_wallet: bool,
    pub amount: u64,
}

/// The account's wallet owner takes Up or Down tokens out as SPL tokens (they stay part of the
/// series' supply and redeem the same way once brought back).
pub fn withdraw_outcome(ctx: Context<MoveOutcome>, amount: u64) -> Result<()> {
    require!(amount > 0, TredioError::ZeroAmount);
    require!(ctx.accounts.account.is_owner(&ctx.accounts.wallet.key()), TredioError::NotAuthorized);
    let up = ctx.accounts.mint.key() == ctx.accounts.series.up_mint;
    let p = &mut ctx.accounts.position;
    let bal = if up { &mut p.up } else { &mut p.down };
    *bal = bal.checked_sub(amount).ok_or(TredioError::InsufficientTokens)?;
    let seeds: &[&[u8]] = &[b"config", &[ctx.accounts.config.bump]];
    anchor_spl::token::mint_to(
        CpiContext::new_with_signer(
            ctx.accounts.token_program.key(),
            anchor_spl::token::MintTo {
                mint: ctx.accounts.mint.to_account_info(),
                to: ctx.accounts.wallet_tokens.to_account_info(),
                authority: ctx.accounts.config.to_account_info(),
            },
            &[seeds],
        ),
        amount,
    )?;
    emit!(OutcomeMoved { series: ctx.accounts.series.id, account: ctx.accounts.account.key(), up, to_wallet: true, amount });
    Ok(())
}

#[derive(Accounts)]
pub struct DepositOutcome<'info> {
    #[account(seeds = [b"series", series.id.to_le_bytes().as_ref()], bump = series.bump)]
    pub series: Box<Account<'info, Series>>,
    /// The series' Up or Down mint.
    #[account(mut, constraint = mint.key() == series.up_mint || mint.key() == series.down_mint @ TredioError::WrongMarket)]
    pub mint: Box<Account<'info, Mint>>,
    pub account: Box<Account<'info, TradingAccount>>,
    /// Opened again when it was closed (an empty position of a settled series can be closed by
    /// anyone), so tokens held in a wallet can always come back and redeem.
    #[account(init_if_needed, payer = payer, space = 8 + Position::INIT_SPACE, seeds = [b"pos", account.key().as_ref(), series.id.to_le_bytes().as_ref()], bump)]
    pub position: Box<Account<'info, Position>>,
    #[account(mut, token::mint = mint)]
    pub wallet_tokens: Box<Account<'info, anchor_spl::token::TokenAccount>>,
    pub wallet: Signer<'info>,
    #[account(mut)]
    pub payer: Signer<'info>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

/// Anyone holding Up or Down SPL tokens moves them into a trading account's position, before or
/// after the series settles; the position is opened again if it was closed.
pub fn deposit_outcome(ctx: Context<DepositOutcome>, amount: u64) -> Result<()> {
    require!(amount > 0, TredioError::ZeroAmount);
    let (account_key, series_id) = (ctx.accounts.account.key(), ctx.accounts.series.id);
    init_position(&mut ctx.accounts.position, account_key, series_id, ctx.bumps.position, ctx.accounts.payer.key());
    let up = ctx.accounts.mint.key() == ctx.accounts.series.up_mint;
    anchor_spl::token::burn(
        CpiContext::new(
            ctx.accounts.token_program.key(),
            anchor_spl::token::Burn {
                mint: ctx.accounts.mint.to_account_info(),
                from: ctx.accounts.wallet_tokens.to_account_info(),
                authority: ctx.accounts.wallet.to_account_info(),
            },
        ),
        amount,
    )?;
    let p = &mut ctx.accounts.position;
    let bal = if up { &mut p.up } else { &mut p.down };
    *bal = bal.checked_add(amount).ok_or(TredioError::Overflow)?;
    emit!(OutcomeMoved { series: ctx.accounts.series.id, account: ctx.accounts.account.key(), up, to_wallet: false, amount });
    Ok(())
}
