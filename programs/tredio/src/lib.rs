//! Tredio: markets on the world's attention.
//!
//! One program holds every trading account, the attention index, the Up/Down series and their
//! order books, and the attention perps, so a session key's limits and every USDC movement are
//! checked in one place. All USDC sits in one vault (PDA `["vault"]`) owned by the config PDA.
//!
//! PDA seeds:
//! - `["config"]`: settings and the vault's authority.
//! - `["vault"]`: the USDC token account.
//! - `["acct", wallet]` or `["acct", sha256(passkey)]`: a trading account.
//! - `["trend", number]`: a listed trend's description.
//!
//! Keypair accounts (too large for a program to create): the registry, recorded in the config,
//! and each series' market, recorded in the series.
use anchor_lang::prelude::*;

pub mod auth;
pub mod error;
pub mod events;
pub mod instructions;
pub mod math;
pub mod registry;
pub mod state;

use instructions::*;
use registry::RegistryParams;
use state::OwnerAction;

declare_id!("HLQE2bR9SvDDbk3UeksqdZkAUdVbt3CttV6ycWdeGRhN");

#[cfg(not(feature = "no-entrypoint"))]
solana_security_txt::security_txt! {
    name: "Tredio",
    project_url: "https://tredio.bid",
    contacts: "email:security@tredio.bid",
    policy: "https://tredio.bid/security",
    source_code: "https://tredio.bid/source",
    auditors: "None; see SECURITY.md"
}

#[program]
pub mod tredio {
    use super::*;

    pub fn initialize(ctx: Context<Initialize>, args: ConfigUpdate) -> Result<()> {
        admin::initialize(ctx, args)
    }

    pub fn set_config(ctx: Context<AdminConfig>, args: ConfigUpdate) -> Result<()> {
        admin::set_config(ctx, args)
    }

    pub fn set_admin(ctx: Context<AdminConfig>, admin: Pubkey) -> Result<()> {
        admin::set_admin(ctx, admin)
    }

    pub fn set_label(ctx: Context<SetLabel>, label: u8) -> Result<()> {
        admin::set_label(ctx, label)
    }

    pub fn set_operator(ctx: Context<SetOperator>, key: Pubkey) -> Result<()> {
        admin::set_operator(ctx, key)
    }

    pub fn set_paused(ctx: Context<SetPaused>, paused: u32) -> Result<()> {
        admin::set_paused(ctx, paused)
    }

    pub fn upgrade_account(ctx: Context<UpgradeAccount>) -> Result<()> {
        account::upgrade_account(ctx)
    }

    pub fn open_wallet_account(ctx: Context<OpenWalletAccount>, ticket_expires: i64) -> Result<()> {
        account::open_wallet_account(ctx, ticket_expires)
    }

    /// `owner_seed` is SHA-256 of `passkey` (checked): the account's address seed.
    pub fn open_passkey_account(ctx: Context<OpenPasskeyAccount>, passkey: [u8; 33], owner_seed: [u8; 32], ticket_expires: i64) -> Result<()> {
        account::open_passkey_account(ctx, passkey, owner_seed, ticket_expires)
    }

    pub fn owner_call(ctx: Context<OwnerCall>, action: OwnerAction) -> Result<()> {
        account::owner_call(ctx, action)
    }

    /// `auth` must stay the first argument: the passkey's signed bytes are read at a fixed offset.
    pub fn owner_call_passkey(ctx: Context<OwnerCall>, auth: Vec<u8>, client_json: Vec<u8>, action: OwnerAction) -> Result<()> {
        account::owner_call_passkey(ctx, auth, client_json, action)
    }

    pub fn deposit(ctx: Context<Deposit>, amount: u64) -> Result<()> {
        account::deposit(ctx, amount)
    }

    pub fn init_registry(ctx: Context<InitRegistry>, params: RegistryParams, signers: Vec<Pubkey>, threshold: u8) -> Result<()> {
        oracle::init_registry(ctx, params, signers, threshold)
    }

    pub fn set_signers(ctx: Context<AdminRegistry>, signers: Vec<Pubkey>, threshold: u8) -> Result<()> {
        oracle::set_signers(ctx, signers, threshold)
    }

    pub fn set_params(ctx: Context<AdminRegistry>, params: RegistryParams) -> Result<()> {
        oracle::set_params(ctx, params)
    }

    /// `listing` must stay the first argument (signed in place).
    pub fn list_trend(ctx: Context<ListTrend>, listing: Vec<u8>, number: u32) -> Result<()> {
        oracle::list_trend(ctx, listing, number)
    }

    /// `report` must stay the first argument (signed in place).
    pub fn submit_report(ctx: Context<SubmitReport>, report: Vec<u8>) -> Result<()> {
        oracle::submit_report(ctx, report)
    }

    pub fn poke_lifecycle(ctx: Context<Poke>, slot: u8, number: u32) -> Result<()> {
        oracle::poke_lifecycle(ctx, slot, number)
    }

    pub fn open_series(ctx: Context<OpenSeries>, slot: u8, trend_number: u32, window: i64) -> Result<()> {
        series::open_series(ctx, slot, trend_number, window)
    }

    pub fn mint_sets(ctx: Context<MintSets>, amount: u64) -> Result<()> {
        series::mint_sets(ctx, amount)
    }

    pub fn redeem_sets(ctx: Context<Redeem>, amount: u64) -> Result<()> {
        series::redeem_sets(ctx, amount)
    }

    pub fn redeem_winnings(ctx: Context<Redeem>, up: u64, down: u64) -> Result<()> {
        series::redeem_winnings(ctx, up, down)
    }

    pub fn settle_series(ctx: Context<Settle>) -> Result<()> {
        series::settle_series(ctx)
    }

    pub fn init_market(ctx: Context<InitMarket>) -> Result<()> {
        book::init_market(ctx)
    }

    pub fn place(ctx: Context<Place>, order: OrderArgs) -> Result<()> {
        book::place(ctx, order)
    }

    pub fn cancel(ctx: Context<Cancel>, side: u8, dir: u8, seq: u64) -> Result<()> {
        book::cancel(ctx, side, dir, seq)
    }

    /// Anyone cancels a resting order the index has left more than 0.25 USDC behind.
    pub fn prune_order(ctx: Context<PruneOrder>, side: u8, dir: u8, seq: u64) -> Result<()> {
        book::prune_order(ctx, side, dir, seq)
    }

    pub fn collect(ctx: Context<Collect>) -> Result<()> {
        book::collect(ctx)
    }

    pub fn cancel_expired(ctx: Context<MarketUpkeep>, max: u8) -> Result<()> {
        book::cancel_expired(ctx, max)
    }

    pub fn sweep_fees(ctx: Context<MarketUpkeep>) -> Result<()> {
        book::sweep_fees(ctx)
    }

    pub fn close_market(ctx: Context<CloseMarket>) -> Result<()> {
        book::close_market(ctx)
    }

    pub fn close_position(ctx: Context<ClosePosition>) -> Result<()> {
        series::close_position(ctx)
    }

    pub fn init_pool(ctx: Context<InitPool>, max_oi_per_side: u64) -> Result<()> {
        perps::init_pool(ctx, max_oi_per_side)
    }

    /// The admin's ceiling on each side's open interest, in USDC units (6 decimals): 1,000 to 100,000,000 USDC.
    pub fn set_max_oi(ctx: Context<AdminPool>, max_oi_per_side: u64) -> Result<()> {
        perps::set_max_oi(ctx, max_oi_per_side)
    }

    pub fn deposit_pool(ctx: Context<DepositPool>, amount: u64) -> Result<()> {
        perps::deposit_pool(ctx, amount)
    }

    pub fn request_open(ctx: Context<RequestOpen>, request: PerpRequest) -> Result<()> {
        perps::request_open(ctx, request)
    }

    pub fn request_close(ctx: Context<RequestClose>, acceptable_index: u64) -> Result<()> {
        perps::request_close(ctx, acceptable_index)
    }

    pub fn execute_perp(ctx: Context<ExecutePerp>) -> Result<()> {
        perps::execute_perp(ctx)
    }

    pub fn settle_retired(ctx: Context<ExecutePerp>) -> Result<()> {
        perps::settle_retired(ctx)
    }

    pub fn liquidate(ctx: Context<Liquidate>) -> Result<()> {
        perps::liquidate(ctx)
    }

    pub fn poke_perp(ctx: Context<PokePerp>, slot: u8) -> Result<()> {
        perps::poke_perp(ctx, slot)
    }

    pub fn add_margin(ctx: Context<AddMargin>, amount: u64) -> Result<()> {
        perps::add_margin(ctx, amount)
    }

    pub fn claim_curation(ctx: Context<ClaimCuration>) -> Result<()> {
        perps::claim_curation(ctx)
    }

    pub fn create_curve(ctx: Context<CreateCurve>, slot: u8, trend_number: u32) -> Result<()> {
        coins::create_curve(ctx, slot, trend_number)
    }

    pub fn buy_coin(ctx: Context<CoinTradeAccounts>, usdc_in: u64, min_out: u64) -> Result<()> {
        coins::buy_coin(ctx, usdc_in, min_out)
    }

    pub fn sell_coin(ctx: Context<CoinTradeAccounts>, coins_in: u64, min_out: u64) -> Result<()> {
        coins::sell_coin(ctx, coins_in, min_out)
    }

    pub fn sync_floor(ctx: Context<CurveUpkeep>) -> Result<()> {
        coins::sync_floor(ctx)
    }

    pub fn graduate(ctx: Context<CurveUpkeep>) -> Result<()> {
        coins::graduate(ctx)
    }

    pub fn withdraw_coins(ctx: Context<MoveCoins>, amount: u64) -> Result<()> {
        coins::withdraw_coins(ctx, amount)
    }

    pub fn deposit_coins(ctx: Context<MoveCoins>, amount: u64) -> Result<()> {
        coins::deposit_coins(ctx, amount)
    }

    pub fn withdraw_outcome(ctx: Context<MoveOutcome>, amount: u64) -> Result<()> {
        series::withdraw_outcome(ctx, amount)
    }

    pub fn deposit_outcome(ctx: Context<DepositOutcome>, amount: u64) -> Result<()> {
        series::deposit_outcome(ctx, amount)
    }

    pub fn withdraw_fees(ctx: Context<WithdrawFees>, amount: u64) -> Result<()> {
        admin::withdraw_fees(ctx, amount)
    }
}
