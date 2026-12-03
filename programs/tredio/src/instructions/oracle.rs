//! Oracle instructions: the registry's setup, signer rotation, trend listings and index reports.
//! Listings and reports are accepted only when at least `threshold` distinct keys of the signer
//! set signed their exact bytes in Ed25519 precompile instructions of the same transaction.
use anchor_lang::compat::solana_instructions_sysvar::ID as IX_SYSVAR;
use anchor_lang::prelude::*;

use crate::auth;
use crate::error::TredioError;
use crate::registry::{self, Params, ParamsChanged, Registry, RegistryParams, Trend, TrendListed, SIGNED_OFFSET};
use crate::instructions::perps::PerpMarket;
use crate::state::{pause, Config};

#[derive(Accounts)]
pub struct InitRegistry<'info> {
    #[account(mut, seeds = [b"config"], bump = config.bump, has_one = admin @ TredioError::NotAdmin)]
    pub config: Box<Account<'info, Config>>,
    /// Created in the same transaction by a System `createAccount` (it is larger than a program may
    /// create), then claimed here once; the config records its address.
    #[account(zero)]
    pub registry: AccountLoader<'info, Registry>,
    pub admin: Signer<'info>,
}

pub fn init_registry(ctx: Context<InitRegistry>, params: RegistryParams, signers: Vec<Pubkey>, threshold: u8) -> Result<()> {
    let params = Params::from(params);
    params.validate()?;
    require!(ctx.accounts.config.registry == Pubkey::default(), TredioError::SlotTaken);
    ctx.accounts.config.registry = ctx.accounts.registry.key();
    let mut r = ctx.accounts.registry.load_init()?;
    r.params = params;
    r.next_number = 1;
    r.set_signers(&signers, threshold)?;
    emit!(ParamsChanged { staleness_limit: params.staleness_limit, max_move_bps: params.max_move_bps, attention_floor: params.attention_floor });
    Ok(())
}

#[derive(Accounts)]
pub struct AdminRegistry<'info> {
    #[account(seeds = [b"config"], bump = config.bump, has_one = admin @ TredioError::NotAdmin)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, address = config.registry)]
    pub registry: AccountLoader<'info, Registry>,
    pub admin: Signer<'info>,
}

/// Rotates the signer set (logged); a majority threshold is enforced.
pub fn set_signers(ctx: Context<AdminRegistry>, signers: Vec<Pubkey>, threshold: u8) -> Result<()> {
    ctx.accounts.registry.load_mut()?.set_signers(&signers, threshold)
}

pub fn set_params(ctx: Context<AdminRegistry>, params: RegistryParams) -> Result<()> {
    let params = Params::from(params);
    params.validate()?;
    ctx.accounts.registry.load_mut()?.params = params;
    emit!(ParamsChanged { staleness_limit: params.staleness_limit, max_move_bps: params.max_move_bps, attention_floor: params.attention_floor });
    Ok(())
}

fn threshold_signed(ixs: &AccountInfo, r: &Registry, signed: &[u8]) -> Result<u8> {
    let len = u16::try_from(signed.len()).map_err(|_| TredioError::BadReport)?;
    let valid = auth::count_ed25519_signers(ixs, r.signer_set(), SIGNED_OFFSET, len)?;
    require!(valid >= r.threshold, TredioError::BelowThreshold);
    Ok(valid)
}

#[derive(Accounts)]
#[instruction(listing: Vec<u8>, number: u32)]
pub struct ListTrend<'info> {
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, address = config.registry)]
    pub registry: AccountLoader<'info, Registry>,
    #[account(init, payer = payer, space = 8 + Trend::INIT_SPACE, seeds = [b"trend", number.to_le_bytes().as_ref()], bump)]
    pub trend: Box<Account<'info, Trend>>,
    #[account(mut)]
    pub payer: Signer<'info>,
    /// CHECK: address-checked instructions sysvar.
    #[account(address = IX_SYSVAR)]
    pub instructions: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

/// A retired trend's slot is listed again only once none of its perp positions is open (they settle
/// at the final index the slot still holds): the first remaining account must be that trend's perp
/// market, which does not exist if nobody ever traded it.
fn require_no_open_perps(remaining: &[AccountInfo], number: u32) -> Result<()> {
    let m = remaining.first().ok_or(TredioError::OpenPerps)?;
    let (want, _) = Pubkey::find_program_address(&[b"perp", &number.to_le_bytes()], &crate::ID);
    require_keys_eq!(m.key(), want, TredioError::OpenPerps);
    if m.data_is_empty() {
        return Ok(());
    }
    require_keys_eq!(*m.owner, crate::ID, TredioError::OpenPerps);
    let pm = PerpMarket::try_deserialize(&mut &m.data.borrow()[..])?;
    require!(pm.long_qty == 0 && pm.short_qty == 0, TredioError::OpenPerps);
    Ok(())
}

/// `listing` must stay the first argument: the signers' signatures cover it in place.
pub fn list_trend(ctx: Context<ListTrend>, listing: Vec<u8>, number: u32) -> Result<()> {
    require!(ctx.accounts.config.paused & pause::REPORTS == 0, TredioError::Paused);
    let now = Clock::get()?.unix_timestamp;
    let key = ctx.accounts.registry.key();
    let l = registry::parse_listing(&listing, &key)?;
    require!(l.number == number, TredioError::WrongTrendNumber);
    let mut r = ctx.accounts.registry.load_mut()?;
    let signers = threshold_signed(&ctx.accounts.instructions, &r, &listing)?;
    let old = r.slots.get(l.slot as usize).ok_or(TredioError::UnknownTrend)?;
    if old.status == registry::STATUS_RETIRED && now.saturating_sub(old.status_since) >= registry::SLOT_REUSE_AFTER {
        require_no_open_perps(ctx.remaining_accounts, old.number)?;
    }
    r.list(&l, now)?;
    let t = &mut ctx.accounts.trend;
    t.number = l.number;
    t.slot = l.slot;
    t.asset_class = l.asset_class;
    t.identifier = String::from_utf8(l.identifier).map_err(|_| TredioError::BadIdentifier)?;
    t.surfacer = l.surfacer;
    t.review_request_hash = l.review_request_hash;
    t.review_response_hash = l.review_response_hash;
    t.asset = l.asset;
    t.created_at = l.observed_at;
    t.bump = ctx.bumps.trend;
    emit!(TrendListed {
        number: t.number,
        slot: t.slot,
        identifier: t.identifier.clone(),
        asset_class: t.asset_class,
        index: l.index,
        surfacer: t.surfacer,
        review_request_hash: t.review_request_hash,
        review_response_hash: t.review_response_hash,
        observed_at: l.observed_at,
        signers,
    });
    Ok(())
}

#[derive(Accounts)]
pub struct SubmitReport<'info> {
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, address = config.registry)]
    pub registry: AccountLoader<'info, Registry>,
    /// CHECK: address-checked instructions sysvar.
    #[account(address = IX_SYSVAR)]
    pub instructions: UncheckedAccount<'info>,
}

/// `report` must stay the first argument: the signers' signatures cover it in place. Anyone may
/// relay a report; its authority is the signatures.
pub fn submit_report(ctx: Context<SubmitReport>, report: Vec<u8>) -> Result<()> {
    require!(ctx.accounts.config.paused & pause::REPORTS == 0, TredioError::Paused);
    let now = Clock::get()?.unix_timestamp;
    let key = ctx.accounts.registry.key();
    let rep = registry::parse_report(&report, &key)?;
    let mut r = ctx.accounts.registry.load_mut()?;
    let signers = threshold_signed(&ctx.accounts.instructions, &r, &report)?;
    r.apply_report(&rep, now, signers)
}

#[derive(Accounts)]
pub struct Poke<'info> {
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, address = config.registry)]
    pub registry: AccountLoader<'info, Registry>,
}

pub fn poke_lifecycle(ctx: Context<Poke>, slot: u8, number: u32) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    ctx.accounts.registry.load_mut()?.poke(slot, number, now)
}
