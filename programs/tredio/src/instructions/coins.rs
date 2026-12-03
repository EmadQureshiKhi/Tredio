//! Trend coins: one coin per trend on a bonding curve with virtual reserves, a 1% fee, a floor that
//! ratchets up with the trend's peak attention and never comes down, and a 20% limit on how far
//! one trade may move the price. When the curve's reserve reaches the graduation level, anyone
//! graduates it: its USDC and coins at the final spot price become a constant-product pool whose
//! liquidity is locked for good, and trading continues there.
//!
//! Coins have 6 decimals (SPL amounts are 64-bit); one billion virtual coins back the curve.
//! Holdings sit on the trading account; an owner can take coins out to a wallet as SPL tokens.
//!
//! PDA seeds:
//! - `["curve", trend number]`: a trend's curve (and, after graduation, its pool).
//! - `["coin", trend number]`: the coin's SPL mint (authority: the config PDA).
//! - `["hold", account, trend number]`: a trading account's coins.
use anchor_lang::prelude::*;
use anchor_spl::token::{self, Burn, Mint, MintTo, Token, TokenAccount};

use crate::error::TredioError;
use crate::instructions::perps::Earner;
use crate::math::{mul_div_ceil, mul_div_floor};
use crate::registry::{Registry, Trend, INDEX_SCALE, STATUS_ACTIVE};
use crate::state::{action, pause, Config, TradingAccount};

pub const COIN_DECIMALS: u8 = 6;
pub const VIRTUAL_TOKENS: u128 = 1_000_000_000 * 1_000_000;
pub const FEE_BPS: u128 = 100;
pub const FLOOR_SHARE_BPS: u128 = 3_000;
pub const GRADUATION_SHARE_BPS: u128 = 3_000;
pub const CURATION_SHARE_BPS: u128 = 1_000;
pub const MAX_PRICE_IMPACT_BPS: u128 = 2_000;
pub const RATCHET_BPS_PER_POINT: u128 = 500;
pub const MAX_RATCHET_BPS: u128 = 50_000;
/// The graduated pool's fee, kept by the pool (its liquidity is locked).
pub const POOL_FEE_BPS: u128 = 30;
const BPS: u128 = 10_000;
/// Starting virtual USDC of every curve, and the base of the ratchet target.
pub const BASE_VIRTUAL_QUOTE: u128 = 2_000 * 1_000_000;
/// Reserve at which a curve is ready to graduate.
pub const GRADUATION_RESERVE: u128 = 2_000 * 1_000_000;

pub const STAGE_OPEN: u8 = 0;
pub const STAGE_READY: u8 = 1;
pub const STAGE_GRADUATED: u8 = 2;

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, Default, PartialEq, Eq, InitSpace)]
pub struct CurveMath {
    pub virtual_quote: u128,
    pub reserve: u128,
    pub sold: u128,
    pub floor_reserve: u128,
    pub graduation_liquidity: u128,
}

fn ov() -> Error {
    error!(TredioError::Overflow)
}

impl CurveMath {
    pub fn new() -> Self {
        CurveMath { virtual_quote: BASE_VIRTUAL_QUOTE, ..Default::default() }
    }
    pub fn quote(&self) -> Result<u128> {
        self.virtual_quote.checked_add(self.reserve).ok_or_else(ov)
    }
    pub fn tokens(&self) -> Result<u128> {
        VIRTUAL_TOKENS.checked_sub(self.sold).ok_or_else(ov)
    }
    /// Micro-USDC per whole coin, times 1e18.
    pub fn spot_wad(&self) -> Result<u128> {
        mul_div_floor(self.quote()?, 1_000_000_000_000_000_000 * 1_000_000, self.tokens()?)
    }

    /// (curation, protocol); the floor and graduation shares stay in the curve.
    fn book_fee(&mut self, fee: u128) -> (u128, u128) {
        let to_floor = fee * FLOOR_SHARE_BPS / BPS;
        let to_graduation = fee * GRADUATION_SHARE_BPS / BPS;
        let to_curation = fee * CURATION_SHARE_BPS / BPS;
        self.floor_reserve += to_floor;
        self.graduation_liquidity += to_graduation;
        (to_curation, fee - to_floor - to_graduation - to_curation)
    }

    /// One trade may not move the price (quote per coin) more than 20%.
    pub fn check_impact(q0: u128, t0: u128, q1: u128, t1: u128) -> Result<()> {
        let after = mul_div_floor(q1, t0, t1)?;
        require!(after.abs_diff(q0) <= q0 * MAX_PRICE_IMPACT_BPS / BPS, TredioError::PriceImpact);
        Ok(())
    }

    /// Returns (coins out, fee, curation share, protocol share). Rounding favours the curve.
    pub fn buy(&mut self, quote_in: u128, min_out: u128) -> Result<(u128, u128, u128, u128)> {
        require!(quote_in > 0, TredioError::ZeroAmount);
        let fee = mul_div_ceil(quote_in, FEE_BPS, BPS)?;
        let net = quote_in - fee;
        let (q0, t0) = (self.quote()?, self.tokens()?);
        let q1 = q0.checked_add(net).ok_or_else(ov)?;
        let t1 = mul_div_ceil(q0, t0, q1)?;
        let out = t0 - t1;
        require!(out > 0, TredioError::ZeroAmount);
        require!(out >= min_out, TredioError::Slippage);
        Self::check_impact(q0, t0, q1, t1)?;
        self.reserve += net;
        self.sold += out;
        let (c, p) = self.book_fee(fee);
        Ok((out, fee, c, p))
    }

    /// Returns (USDC out, fee, curation share, protocol share).
    pub fn sell(&mut self, coins_in: u128, min_out: u128) -> Result<(u128, u128, u128, u128)> {
        require!(coins_in > 0, TredioError::ZeroAmount);
        let (q0, t0) = (self.quote()?, self.tokens()?);
        let t1 = t0.checked_add(coins_in).ok_or_else(ov)?;
        let q1 = mul_div_ceil(q0, t0, t1)?;
        let gross = q0 - q1;
        require!(gross <= self.reserve, TredioError::InsufficientReserve);
        Self::check_impact(q0, t0, q1, t1)?;
        let fee = mul_div_ceil(gross, FEE_BPS, BPS)?;
        let out = gross - fee;
        require!(out > 0, TredioError::ZeroAmount);
        require!(out >= min_out, TredioError::Slippage);
        self.reserve -= gross;
        self.sold -= coins_in;
        let (c, p) = self.book_fee(fee);
        Ok((out, fee, c, p))
    }

    /// Raises the floor toward `base x ratchet` as far as the floor reserve pays for, keeping
    /// every sold coin redeemable. Returns the cost taken out of the floor reserve and added to the reserve.
    pub fn raise_floor(&mut self, ratchet_bps: u128) -> Result<Option<u128>> {
        let target = mul_div_floor(BASE_VIRTUAL_QUOTE, ratchet_bps, BPS)?;
        if target <= self.virtual_quote {
            return Ok(None);
        }
        let mut delta = target - self.virtual_quote;
        let tokens = self.tokens()?;
        let mut cost = mul_div_ceil(delta, self.sold, tokens)?;
        if cost > self.floor_reserve {
            delta = mul_div_floor(self.floor_reserve, tokens, self.sold.max(1))?;
            if delta == 0 {
                return Ok(None);
            }
            cost = mul_div_ceil(delta, self.sold, tokens)?;
            if cost > self.floor_reserve {
                return Ok(None);
            }
        }
        self.virtual_quote += delta;
        self.floor_reserve -= cost;
        self.reserve += cost;
        Ok(Some(cost))
    }

    /// Selling every coin back never needs more than the reserve.
    pub fn solvent(&self) -> bool {
        self.sold == 0
            || self.reserve.checked_mul(VIRTUAL_TOKENS - self.sold).is_some_and(|l| self.virtual_quote.checked_mul(self.sold).is_some_and(|r| l >= r))
    }

    /// The pool a graduation opens: all the curve's USDC and the coins at its final spot.
    pub fn graduation_amounts(&self) -> Result<(u128, u128)> {
        let quote = self.reserve + self.floor_reserve + self.graduation_liquidity;
        let coins = mul_div_floor(quote, self.tokens()?, self.quote()?)?;
        Ok((coins, quote))
    }
}

pub fn ratchet_bps(peak: u64, peak_at_creation: u64) -> Result<u128> {
    if peak <= peak_at_creation {
        return Ok(BPS);
    }
    Ok((BPS + mul_div_floor((peak - peak_at_creation) as u128, RATCHET_BPS_PER_POINT, INDEX_SCALE as u128)?).min(MAX_RATCHET_BPS))
}

/// Constant-product swap in the graduated pool; the fee stays in the pool.
pub fn pool_swap(x_in: u128, x: u128, y: u128) -> Result<u128> {
    let net = x_in - mul_div_ceil(x_in, POOL_FEE_BPS, BPS)?;
    let y_after = mul_div_ceil(x, y, x.checked_add(net).ok_or_else(ov)?)?;
    Ok(y - y_after)
}

#[account]
#[derive(InitSpace)]
pub struct Curve {
    pub trend_number: u32,
    pub slot: u8,
    pub stage: u8,
    pub mint: Pubkey,
    pub peak_at_creation: u64,
    pub created_at: i64,
    pub math: CurveMath,
    /// After graduation: the pool's USDC and coins.
    pub pool_quote: u128,
    pub pool_coins: u128,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Holding {
    pub account: Pubkey,
    pub trend_number: u32,
    pub coins: u64,
    pub bump: u8,
}

#[event]
pub struct CurveCreated {
    pub trend_number: u32,
    pub mint: Pubkey,
    pub virtual_quote: u64,
    pub peak_at_creation: u64,
}

#[event]
pub struct CoinTrade {
    pub trend_number: u32,
    pub account: Pubkey,
    pub is_buy: bool,
    pub usdc: u64,
    pub coins: u64,
    pub fee: u64,
    pub spot_wad: u128,
    pub graduated: bool,
}

#[event]
pub struct FloorRaised {
    pub trend_number: u32,
    pub virtual_quote: u64,
    pub cost: u64,
    pub ratchet_bps: u64,
}

#[event]
pub struct GraduationReady {
    pub trend_number: u32,
    pub reserve: u64,
}

#[event]
pub struct Graduated {
    pub trend_number: u32,
    pub pool_quote: u64,
    pub pool_coins: u64,
}

#[event]
pub struct CoinsMoved {
    pub trend_number: u32,
    pub account: Pubkey,
    pub to_wallet: bool,
    pub amount: u64,
}

fn u64_of(v: u128) -> Result<u64> {
    u64::try_from(v).map_err(|_| ov())
}

#[derive(Accounts)]
#[instruction(slot: u8, trend_number: u32)]
pub struct CreateCurve<'info> {
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(address = config.registry)]
    pub registry: AccountLoader<'info, Registry>,
    #[account(init, payer = payer, space = 8 + Curve::INIT_SPACE, seeds = [b"curve", trend_number.to_le_bytes().as_ref()], bump)]
    pub curve: Box<Account<'info, Curve>>,
    #[account(init, payer = payer, seeds = [b"coin", trend_number.to_le_bytes().as_ref()], bump, mint::decimals = COIN_DECIMALS, mint::authority = config)]
    pub mint: Box<Account<'info, Mint>>,
    #[account(mut)]
    pub payer: Signer<'info>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

/// Anyone creates a trend's curve while the trend is Active; it remembers the trend's peak.
pub fn create_curve(ctx: Context<CreateCurve>, slot: u8, trend_number: u32) -> Result<()> {
    let r = ctx.accounts.registry.load()?;
    let t = r.slot_of(slot, trend_number)?;
    require!(t.status == STATUS_ACTIVE, TredioError::TrendNotActive);
    let c = &mut ctx.accounts.curve;
    c.trend_number = trend_number;
    c.slot = slot;
    c.stage = STAGE_OPEN;
    c.mint = ctx.accounts.mint.key();
    c.peak_at_creation = t.peak;
    c.created_at = Clock::get()?.unix_timestamp;
    c.math = CurveMath::new();
    c.bump = ctx.bumps.curve;
    emit!(CurveCreated { trend_number, mint: c.mint, virtual_quote: u64_of(c.math.virtual_quote)?, peak_at_creation: c.peak_at_creation });
    Ok(())
}

#[derive(Accounts)]
pub struct CoinTradeAccounts<'info> {
    #[account(mut, seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(address = config.registry)]
    pub registry: AccountLoader<'info, Registry>,
    #[account(mut, seeds = [b"curve", curve.trend_number.to_le_bytes().as_ref()], bump = curve.bump)]
    pub curve: Box<Account<'info, Curve>>,
    #[account(seeds = [b"trend", curve.trend_number.to_le_bytes().as_ref()], bump = trend.bump)]
    pub trend: Box<Account<'info, Trend>>,
    #[account(init_if_needed, payer = payer, space = 8 + Earner::INIT_SPACE, seeds = [b"earn", trend.surfacer.as_ref()], bump)]
    pub earner: Box<Account<'info, Earner>>,
    #[account(mut)]
    pub account: Box<Account<'info, TradingAccount>>,
    #[account(init_if_needed, payer = payer, space = 8 + Holding::INIT_SPACE, seeds = [b"hold", account.key().as_ref(), curve.trend_number.to_le_bytes().as_ref()], bump)]
    pub holding: Box<Account<'info, Holding>>,
    pub signer: Signer<'info>,
    #[account(mut)]
    pub payer: Signer<'info>,
    pub system_program: Program<'info, System>,
}

fn book_shares(ctx: &mut Context<CoinTradeAccounts>, to_curation: u128, to_protocol: u128) -> Result<()> {
    let surfacer = ctx.accounts.trend.surfacer;
    let mut protocol = to_protocol;
    if surfacer == Pubkey::default() {
        protocol += to_curation;
    } else if to_curation > 0 {
        let e = &mut ctx.accounts.earner;
        if e.bump == 0 {
            e.bump = ctx.bumps.earner;
        }
        e.owner = surfacer;
        let c = u64_of(to_curation)?;
        e.claimable = e.claimable.checked_add(c).ok_or_else(ov)?;
        e.earned = e.earned.checked_add(c).ok_or_else(ov)?;
        emit!(crate::instructions::perps::CurationAccrued { trend_number: ctx.accounts.curve.trend_number, surfacer, amount: c });
    }
    let cfg = &mut ctx.accounts.config;
    cfg.fees = cfg.fees.checked_add(u64_of(protocol)?).ok_or_else(ov)?;
    Ok(())
}

fn init_holding(ctx: &mut Context<CoinTradeAccounts>) {
    let account = ctx.accounts.account.key();
    let n = ctx.accounts.curve.trend_number;
    let h = &mut ctx.accounts.holding;
    if h.account == Pubkey::default() {
        h.account = account;
        h.trend_number = n;
        h.bump = ctx.bumps.holding;
    }
}

/// Buys coins with USDC from the account. On the curve the floor is raised first, from the trend's
/// peak; buying needs an Active trend with a fresh index.
pub fn buy_coin(mut ctx: Context<CoinTradeAccounts>, usdc_in: u64, min_out: u64) -> Result<()> {
    require!(ctx.accounts.config.paused & pause::SERIES == 0, TredioError::Paused);
    let now = Clock::get()?.unix_timestamp;
    let peak = {
        let r = ctx.accounts.registry.load()?;
        let t = r.slot_of(ctx.accounts.curve.slot, ctx.accounts.curve.trend_number)?;
        require!(t.status == STATUS_ACTIVE, TredioError::TrendNotActive);
        require!(t.is_fresh(r.params.staleness_limit, now), TredioError::IndexStale);
        t.peak
    };
    init_holding(&mut ctx);
    let a = &mut ctx.accounts.account;
    a.authorize(&ctx.accounts.signer.key(), action::COIN_TRADE, usdc_in, now)?;
    a.debit(usdc_in)?;
    let c = &mut ctx.accounts.curve;
    let (out, fee, graduated) = if c.stage == STAGE_GRADUATED {
        let out = pool_swap(usdc_in as u128, c.pool_quote, c.pool_coins)?;
        require!(out > 0, TredioError::ZeroAmount);
        require!(out >= min_out as u128, TredioError::Slippage);
        CurveMath::check_impact(c.pool_quote, c.pool_coins, c.pool_quote + usdc_in as u128, c.pool_coins - out)?;
        c.pool_quote += usdc_in as u128;
        c.pool_coins -= out;
        (out, mul_div_ceil(usdc_in as u128, POOL_FEE_BPS, BPS)?, true)
    } else {
        require!(c.stage == STAGE_OPEN, TredioError::CurveClosed);
        let ratchet = ratchet_bps(peak, c.peak_at_creation)?;
        if let Some(cost) = c.math.raise_floor(ratchet)? {
            emit!(FloorRaised {
                trend_number: c.trend_number,
                virtual_quote: u64_of(c.math.virtual_quote)?,
                cost: u64_of(cost)?,
                ratchet_bps: u64_of(ratchet)?
            });
        }
        let (out, fee, to_curation, to_protocol) = c.math.buy(usdc_in as u128, min_out as u128)?;
        if c.math.reserve >= GRADUATION_RESERVE {
            c.stage = STAGE_READY;
            emit!(GraduationReady { trend_number: c.trend_number, reserve: u64_of(c.math.reserve)? });
        }
        book_shares(&mut ctx, to_curation, to_protocol)?;
        (out, fee, false)
    };
    let h = &mut ctx.accounts.holding;
    h.coins = h.coins.checked_add(u64_of(out)?).ok_or_else(ov)?;
    let c = &ctx.accounts.curve;
    let spot = if graduated { mul_div_floor(c.pool_quote, 1_000_000_000_000_000_000 * 1_000_000, c.pool_coins.max(1))? } else { c.math.spot_wad()? };
    emit!(CoinTrade {
        trend_number: c.trend_number,
        account: ctx.accounts.account.key(),
        is_buy: true,
        usdc: usdc_in,
        coins: u64_of(out)?,
        fee: u64_of(fee)?,
        spot_wad: spot,
        graduated
    });
    Ok(())
}

/// Sells coins back for USDC to the account, whatever the trend's status; on the curve the 10%
/// curation share of the fee goes to whoever surfaced the trend.
pub fn sell_coin(mut ctx: Context<CoinTradeAccounts>, coins_in: u64, min_out: u64) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    init_holding(&mut ctx);
    let h = &mut ctx.accounts.holding;
    h.coins = h.coins.checked_sub(coins_in).ok_or(TredioError::InsufficientTokens)?;
    let c = &mut ctx.accounts.curve;
    let (out, fee, graduated) = if c.stage == STAGE_GRADUATED {
        let out = pool_swap(coins_in as u128, c.pool_coins, c.pool_quote)?;
        require!(out > 0, TredioError::ZeroAmount);
        require!(out >= min_out as u128, TredioError::Slippage);
        CurveMath::check_impact(c.pool_quote, c.pool_coins, c.pool_quote - out, c.pool_coins + coins_in as u128)?;
        c.pool_coins += coins_in as u128;
        c.pool_quote -= out;
        (out, mul_div_ceil(coins_in as u128, POOL_FEE_BPS, BPS)?, true)
    } else {
        let (out, fee, to_curation, to_protocol) = c.math.sell(coins_in as u128, min_out as u128)?;
        if c.stage == STAGE_READY && c.math.reserve < GRADUATION_RESERVE {
            c.stage = STAGE_OPEN;
        }
        book_shares(&mut ctx, to_curation, to_protocol)?;
        (out, fee, false)
    };
    ctx.accounts.account.credit(u64_of(out)?)?;
    // What a session sells coins for counts against its daily cap, as what it spends on a buy does.
    ctx.accounts.account.authorize(&ctx.accounts.signer.key(), action::COIN_TRADE, u64_of(out)?, now)?;
    let c = &ctx.accounts.curve;
    let spot = if graduated { mul_div_floor(c.pool_quote, 1_000_000_000_000_000_000 * 1_000_000, c.pool_coins.max(1))? } else { c.math.spot_wad()? };
    emit!(CoinTrade {
        trend_number: c.trend_number,
        account: ctx.accounts.account.key(),
        is_buy: false,
        usdc: u64_of(out)?,
        coins: coins_in,
        fee: u64_of(fee)?,
        spot_wad: spot,
        graduated
    });
    Ok(())
}

#[derive(Accounts)]
pub struct CurveUpkeep<'info> {
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(address = config.registry)]
    pub registry: AccountLoader<'info, Registry>,
    #[account(mut, seeds = [b"curve", curve.trend_number.to_le_bytes().as_ref()], bump = curve.bump)]
    pub curve: Box<Account<'info, Curve>>,
}

/// Anyone raises an open curve's floor to the trend's current peak; a raise that lifts the reserve
/// to the graduation level marks the curve ready.
pub fn sync_floor(ctx: Context<CurveUpkeep>) -> Result<()> {
    let peak = {
        let r = ctx.accounts.registry.load()?;
        r.slot_of(ctx.accounts.curve.slot, ctx.accounts.curve.trend_number)?.peak
    };
    let c = &mut ctx.accounts.curve;
    require!(c.stage == STAGE_OPEN, TredioError::CurveClosed);
    let ratchet = ratchet_bps(peak, c.peak_at_creation)?;
    if let Some(cost) = c.math.raise_floor(ratchet)? {
        emit!(FloorRaised { trend_number: c.trend_number, virtual_quote: u64_of(c.math.virtual_quote)?, cost: u64_of(cost)?, ratchet_bps: u64_of(ratchet)? });
    }
    if c.math.reserve >= GRADUATION_RESERVE {
        c.stage = STAGE_READY;
        emit!(GraduationReady { trend_number: c.trend_number, reserve: u64_of(c.math.reserve)? });
    }
    Ok(())
}

/// Anyone graduates a ready curve: all its USDC and the coins at its final spot open the pool.
pub fn graduate(ctx: Context<CurveUpkeep>) -> Result<()> {
    let c = &mut ctx.accounts.curve;
    require!(c.stage == STAGE_READY, TredioError::NotReady);
    let (coins, quote) = c.math.graduation_amounts()?;
    c.pool_quote = quote;
    c.pool_coins = coins;
    c.math.reserve = 0;
    c.math.floor_reserve = 0;
    c.math.graduation_liquidity = 0;
    c.stage = STAGE_GRADUATED;
    emit!(Graduated { trend_number: c.trend_number, pool_quote: u64_of(quote)?, pool_coins: u64_of(coins)? });
    Ok(())
}

#[derive(Accounts)]
pub struct MoveCoins<'info> {
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(seeds = [b"curve", curve.trend_number.to_le_bytes().as_ref()], bump = curve.bump)]
    pub curve: Box<Account<'info, Curve>>,
    #[account(mut, address = curve.mint)]
    pub mint: Box<Account<'info, Mint>>,
    pub account: Box<Account<'info, TradingAccount>>,
    #[account(mut, seeds = [b"hold", account.key().as_ref(), curve.trend_number.to_le_bytes().as_ref()], bump = holding.bump)]
    pub holding: Box<Account<'info, Holding>>,
    #[account(mut, token::mint = mint)]
    pub wallet_tokens: Box<Account<'info, TokenAccount>>,
    pub wallet: Signer<'info>,
    pub token_program: Program<'info, Token>,
}

/// The account's wallet owner takes coins out as SPL tokens to a token account of its choice.
pub fn withdraw_coins(ctx: Context<MoveCoins>, amount: u64) -> Result<()> {
    require!(amount > 0, TredioError::ZeroAmount);
    require!(ctx.accounts.account.is_owner(&ctx.accounts.wallet.key()), TredioError::NotAuthorized);
    let h = &mut ctx.accounts.holding;
    h.coins = h.coins.checked_sub(amount).ok_or(TredioError::InsufficientTokens)?;
    let seeds: &[&[u8]] = &[b"config", &[ctx.accounts.config.bump]];
    token::mint_to(
        CpiContext::new_with_signer(
            ctx.accounts.token_program.key(),
            MintTo {
                mint: ctx.accounts.mint.to_account_info(),
                to: ctx.accounts.wallet_tokens.to_account_info(),
                authority: ctx.accounts.config.to_account_info(),
            },
            &[seeds],
        ),
        amount,
    )?;
    emit!(CoinsMoved { trend_number: ctx.accounts.curve.trend_number, account: ctx.accounts.account.key(), to_wallet: true, amount });
    Ok(())
}

/// Anyone holding coins as SPL tokens moves them into a trading account (they are burned and
/// credited to its holding).
pub fn deposit_coins(ctx: Context<MoveCoins>, amount: u64) -> Result<()> {
    require!(amount > 0, TredioError::ZeroAmount);
    token::burn(
        CpiContext::new(
            ctx.accounts.token_program.key(),
            Burn {
                mint: ctx.accounts.mint.to_account_info(),
                from: ctx.accounts.wallet_tokens.to_account_info(),
                authority: ctx.accounts.wallet.to_account_info(),
            },
        ),
        amount,
    )?;
    let h = &mut ctx.accounts.holding;
    h.coins = h.coins.checked_add(amount).ok_or_else(ov)?;
    emit!(CoinsMoved { trend_number: ctx.accounts.curve.trend_number, account: ctx.accounts.account.key(), to_wallet: false, amount });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_new_curve_and_a_round_trip() {
        let mut m = CurveMath::new();
        // 2,000 USDC over one billion coins: 2 micro-USDC per coin.
        assert_eq!(m.spot_wad().unwrap(), 2 * 1_000_000_000_000_000_000);
        let (out, fee, cur, prot) = m.buy(10_000_000, 0).unwrap();
        assert_eq!(fee, 100_000);
        assert_eq!(cur + prot, 40_000);
        assert!(m.solvent());
        let (back, ..) = m.sell(out, 0).unwrap();
        assert!(back < 10_000_000 && back > 9_700_000, "round trip loses the fees: {back}");
        assert!(m.solvent());
    }

    #[test]
    fn impact_and_slippage() {
        let mut m = CurveMath::new();
        assert!(m.buy(1_000_000_000, 0).is_err(), "half the virtual quote moves the price above 20%");
        assert!(m.buy(10_000_000, u128::MAX).is_err());
    }

    #[test]
    fn ratchet_and_floor() {
        assert_eq!(ratchet_bps(40 * INDEX_SCALE, 40 * INDEX_SCALE).unwrap(), BPS);
        assert_eq!(ratchet_bps(42 * INDEX_SCALE, 40 * INDEX_SCALE).unwrap(), 11_000);
        assert_eq!(ratchet_bps(200 * INDEX_SCALE, 40 * INDEX_SCALE).unwrap(), MAX_RATCHET_BPS);
        // With nothing sold the raise is free and complete.
        let mut m = CurveMath::new();
        assert_eq!(m.raise_floor(11_000).unwrap(), Some(0));
        assert_eq!(m.virtual_quote, 2_200_000_000);
        // With coins sold it is limited by the floor reserve, and stays solvent.
        let mut m = CurveMath::new();
        for _ in 0..50 {
            m.buy(20_000_000, 0).unwrap();
        }
        let before = m.virtual_quote;
        m.raise_floor(50_000).unwrap();
        assert!(m.virtual_quote > before);
        assert!(m.solvent());
    }

    #[test]
    fn graduation_opens_the_pool_at_spot() {
        let mut m = CurveMath::new();
        for _ in 0..300 {
            m.buy(10_000_000, 0).unwrap();
        }
        let spot = m.spot_wad().unwrap();
        let (coins, quote) = m.graduation_amounts().unwrap();
        let pool_spot = mul_div_floor(quote, 1_000_000_000_000_000_000 * 1_000_000, coins).unwrap();
        assert!(pool_spot.abs_diff(spot) * 1_000_000 <= spot, "pool opens at the curve's spot");
        assert!(pool_swap(1_000_000, quote, coins).unwrap() > 0);
    }
}
