//! Oracle instructions: the registry's setup, signer rotation, trend listings and index reports.
//! Listings and reports are accepted only when at least `threshold` distinct keys of the signer
//! set signed their exact bytes in Ed25519 precompile instructions of the same transaction.
use anchor_lang::compat::solana_instructions_sysvar::ID as IX_SYSVAR;
use anchor_lang::prelude::*;

use crate::auth;
use crate::error::TredioError;
use crate::ext::{self, RegistryExt, REGISTRY_EXT_LEN, REGISTRY_LEN};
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

/// Rotates the signer set (logged); a majority threshold is enforced. While the enclave rule is on,
/// the new set must keep the attested signer: rotating it out is `set_enclave_rule` (off, or the new
/// key) in the same proposal, so the rule never names a key that cannot sign.
pub fn set_signers(ctx: Context<AdminRegistry>, signers: Vec<Pubkey>, threshold: u8) -> Result<()> {
    let info = ctx.accounts.registry.to_account_info();
    let (mut r, ext) = ext::registry_parts_mut(&info)?;
    if let Some(e) = ext.as_deref().filter(|e| e.rule_on()) {
        require!(signers.contains(&e.attested), TredioError::AttestedNotInSet);
    }
    r.set_signers(&signers, threshold)
}

pub fn set_params(ctx: Context<AdminRegistry>, params: RegistryParams) -> Result<()> {
    let params = Params::from(params);
    params.validate()?;
    let info = ctx.accounts.registry.to_account_info();
    let (mut r, ext) = ext::registry_parts_mut(&info)?;
    // A series expiring while the enclave is silent must still settle: its fallback report comes
    // within the settlement tolerance.
    if let Some(e) = ext.as_deref().filter(|e| e.rule_on()) {
        require!(e.fallback_after() <= params.settlement_tolerance, TredioError::BadParams);
    }
    r.params = params;
    emit!(ParamsChanged { staleness_limit: params.staleness_limit, max_move_bps: params.max_move_bps, attention_floor: params.attention_floor });
    Ok(())
}

/// How many signers of the set signed `signed` (at least the threshold), and whether the enclave
/// rule's attested signer is among them.
fn threshold_signed(ixs: &AccountInfo, r: &Registry, ext: Option<&RegistryExt>, signed: &[u8]) -> Result<(u8, bool)> {
    u16::try_from(signed.len()).map_err(|_| TredioError::BadReport)?;
    let (valid, mask) = auth::ed25519_signers(ixs, r.signer_set(), SIGNED_OFFSET, signed)?;
    require!(valid >= r.threshold, TredioError::BelowThreshold);
    let attested = ext.filter(|e| e.rule_on()).and_then(|e| r.signer_set().iter().position(|s| *s == e.attested)).is_some_and(|i| mask & (1 << i) != 0);
    Ok((valid, attested))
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

/// `listing` must stay the first argument: the signers' signatures cover it in place. With the
/// enclave rule on, a listing needs the attested signer and records its index as the trend's anchor;
/// with the rule off, a listing clears the slot's anchor (it belonged to the slot's earlier trend).
pub fn list_trend(ctx: Context<ListTrend>, listing: Vec<u8>, number: u32) -> Result<()> {
    require!(ctx.accounts.config.paused & pause::REPORTS == 0, TredioError::Paused);
    let now = Clock::get()?.unix_timestamp;
    let key = ctx.accounts.registry.key();
    let l = registry::parse_listing(&listing, &key)?;
    require!(l.number == number, TredioError::WrongTrendNumber);
    let info = ctx.accounts.registry.to_account_info();
    let (mut r, mut ext) = ext::registry_parts_mut(&info)?;
    let (signers, attested) = threshold_signed(&ctx.accounts.instructions, &r, ext.as_deref(), &listing)?;
    let old = r.slots.get(l.slot as usize).ok_or(TredioError::UnknownTrend)?;
    if old.status == registry::STATUS_RETIRED && now.saturating_sub(old.status_since) >= registry::SLOT_REUSE_AFTER {
        require_no_open_perps(ctx.remaining_accounts, old.number)?;
    }
    r.list(&l, now)?;
    if let Some(e) = ext.as_deref_mut() {
        let i = l.slot as usize;
        if e.rule_on() {
            require!(attested, TredioError::EnclaveRequired);
            e.attested_signed_at = now;
            e.anchor_index[i] = l.index;
            e.anchor_number[i] = l.number;
        } else {
            e.anchor_index[i] = 0;
            e.anchor_number[i] = 0;
        }
    }
    drop(ext);
    drop(r);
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
    let info = ctx.accounts.registry.to_account_info();
    let (mut r, mut ext) = ext::registry_parts_mut(&info)?;
    let (signers, attested) = threshold_signed(&ctx.accounts.instructions, &r, ext.as_deref(), &report)?;
    r.apply_report(&rep, now, signers, ext.as_deref_mut(), attested)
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

/// A trend the admin retired (`retire_trend`), next to the `StatusChanged` every retirement emits.
#[event]
pub struct AdminRetiredTrend {
    pub number: u32,
    pub slot: u8,
    pub index: u64,
    pub at: i64,
}

/// The admin retires a live trend now, exactly as a stale retirement would (`Registry::retire_now`),
/// so a whole board can move to a new scale without waiting out each trend's staleness. Several fit
/// in one transaction (the multisig batches them).
pub fn retire_trend(ctx: Context<AdminRegistry>, slot: u8, number: u32) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let mut r = ctx.accounts.registry.load_mut()?;
    r.retire_now(slot, number, now)?;
    emit!(AdminRetiredTrend { number, slot, index: r.slots[slot as usize].index, at: now });
    Ok(())
}

#[derive(Accounts)]
pub struct ResizeRegistry<'info> {
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, address = config.registry)]
    pub registry: AccountLoader<'info, Registry>,
    #[account(mut)]
    pub payer: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[event]
pub struct AccountExtended {
    pub account: Pubkey,
    pub len: u64,
}

/// Anyone (paying the rent) appends the registry's extension. Its bytes start at zero: the enclave
/// rule off and the fair-value parameters at today's constants, so nothing changes until the admin
/// sets them.
pub fn resize_registry(ctx: Context<ResizeRegistry>) -> Result<()> {
    let info = ctx.accounts.registry.to_account_info();
    let len = ext::grow(&info, &ctx.accounts.payer.to_account_info(), &ctx.accounts.system_program.to_account_info(), REGISTRY_LEN + REGISTRY_EXT_LEN)?;
    emit!(AccountExtended { account: info.key(), len: len as u64 });
    Ok(())
}

#[event]
pub struct EnclaveRuleSet {
    pub attested: Pubkey,
    pub fallback_after: i64,
    pub fallback_max_move_bps: i64,
}

/// The admin turns the enclave rule on (naming the attested signer, a member of the signer set) or off
/// (the zero key). `fallback_after` (s) and `fallback_max_move_bps` take their defaults at 0; the window
/// stays within the settlement tolerance, so a series expiring while the enclave is silent still settles.
/// Naming a new attested signer starts its window now: reports without it wait for the window.
pub fn set_enclave_rule(ctx: Context<AdminRegistry>, attested: Pubkey, fallback_after: i64, fallback_max_move_bps: i64) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let info = ctx.accounts.registry.to_account_info();
    let (r, ext) = ext::registry_parts_mut(&info)?;
    let mut e = ext.ok_or(TredioError::NotExtended)?;
    require!(fallback_after == 0 || (30..=r.params.settlement_tolerance).contains(&fallback_after), TredioError::BadParams);
    require!(fallback_max_move_bps == 0 || (100..=9_000).contains(&fallback_max_move_bps), TredioError::BadParams);
    if attested != Pubkey::default() {
        require!(r.signer_set().contains(&attested), TredioError::AttestedNotInSet);
        if e.attested != attested {
            e.attested_signed_at = now;
        }
    }
    e.attested = attested;
    e.fallback_after = fallback_after;
    e.fallback_max_move_bps = fallback_max_move_bps;
    require!(!e.rule_on() || e.fallback_after() <= r.params.settlement_tolerance, TredioError::BadParams);
    emit!(EnclaveRuleSet { attested, fallback_after: e.fallback_after(), fallback_max_move_bps: e.fallback_max_move_bps() });
    Ok(())
}

#[event]
pub struct FairParamsSet {
    pub variance_per_sec_wad: u64,
    pub changes_per_sec_wad: u64,
    pub drift_per_sec_wad: i64,
}

/// The admin sets the fair-value model's parameters (`math::FairParams`): 0 keeps today's constant
/// (no drift). Bounded so the model cannot overflow for any series window.
pub fn set_fair_params(ctx: Context<AdminRegistry>, variance_per_sec_wad: u64, changes_per_sec_wad: u64, drift_per_sec_wad: i64) -> Result<()> {
    crate::math::FairParams::check(variance_per_sec_wad, changes_per_sec_wad, drift_per_sec_wad)?;
    let info = ctx.accounts.registry.to_account_info();
    let (_r, ext) = ext::registry_parts_mut(&info)?;
    let mut e = ext.ok_or(TredioError::NotExtended)?;
    e.variance_per_sec_wad = variance_per_sec_wad;
    e.changes_per_sec_wad = changes_per_sec_wad;
    e.drift_per_sec_wad = drift_per_sec_wad;
    emit!(FairParamsSet { variance_per_sec_wad, changes_per_sec_wad, drift_per_sec_wad });
    Ok(())
}
