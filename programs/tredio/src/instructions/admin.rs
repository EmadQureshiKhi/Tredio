use anchor_lang::prelude::*;
use anchor_spl::token::{Mint, Token, TokenAccount};

use crate::error::TredioError;
use crate::events::{AccountLabelled, ConfigChanged};
use crate::state::{Config, TradingAccount, LABEL_BOT};

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug)]
pub struct ConfigUpdate {
    pub treasury: Pubkey,
    pub sponsor: Pubkey,
    pub ticket_signer: Pubkey,
    pub rp_id_hash: [u8; 32],
    pub paused: u32,
    pub test_window: i64,
    pub taker_fee_bps: u16,
}

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(init, payer = admin, space = 8 + Config::INIT_SPACE, seeds = [b"config"], bump)]
    pub config: Account<'info, Config>,
    pub usdc_mint: Account<'info, Mint>,
    #[account(init, payer = admin, seeds = [b"vault"], bump, token::mint = usdc_mint, token::authority = config)]
    pub vault: Account<'info, TokenAccount>,
    #[account(mut)]
    pub admin: Signer<'info>,
    /// Only the program's upgrade authority may initialise, so nobody can take the config first.
    #[account(constraint = program.programdata_address()? == Some(program_data.key()) @ TredioError::NotAdmin)]
    pub program: Program<'info, crate::program::Tredio>,
    #[account(constraint = program_data.upgrade_authority_address == Some(admin.key()) @ TredioError::NotAdmin)]
    pub program_data: Account<'info, ProgramData>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

pub fn initialize(ctx: Context<Initialize>, args: ConfigUpdate) -> Result<()> {
    let c = &mut ctx.accounts.config;
    c.admin = ctx.accounts.admin.key();
    c.usdc_mint = ctx.accounts.usdc_mint.key();
    c.vault = ctx.accounts.vault.key();
    c.bump = ctx.bumps.config;
    c.vault_bump = ctx.bumps.vault;
    c.next_series = 1;
    apply(c, args)
}

#[derive(Accounts)]
pub struct AdminConfig<'info> {
    #[account(mut, seeds = [b"config"], bump = config.bump, has_one = admin @ TredioError::NotAdmin)]
    pub config: Account<'info, Config>,
    pub admin: Signer<'info>,
}

pub fn set_config(ctx: Context<AdminConfig>, args: ConfigUpdate) -> Result<()> {
    apply(&mut ctx.accounts.config, args)
}

pub fn set_admin(ctx: Context<AdminConfig>, admin: Pubkey) -> Result<()> {
    // Handing the admin to the zero address would lock it out for good.
    require!(admin != Pubkey::default(), TredioError::ZeroAddress);
    let c = &mut ctx.accounts.config;
    c.admin = admin;
    emit_config(c);
    Ok(())
}

fn apply(c: &mut Config, a: ConfigUpdate) -> Result<()> {
    require!(a.test_window == 0 || (300..=3_600).contains(&a.test_window), TredioError::BadGrant);
    c.test_window = a.test_window;
    require!(a.taker_fee_bps <= 100, TredioError::BadGrant);
    c.taker_fee_bps = a.taker_fee_bps;
    c.treasury = a.treasury;
    c.sponsor = a.sponsor;
    c.ticket_signer = a.ticket_signer;
    c.rp_id_hash = a.rp_id_hash;
    c.paused = a.paused;
    emit_config(c);
    Ok(())
}

fn emit_config(c: &Config) {
    emit!(ConfigChanged {
        admin: c.admin,
        sponsor: c.sponsor,
        ticket_signer: c.ticket_signer,
        treasury: c.treasury,
        rp_id_hash: c.rp_id_hash,
        paused: c.paused
    });
}

#[derive(Accounts)]
pub struct SetLabel<'info> {
    #[account(seeds = [b"config"], bump = config.bump, has_one = admin @ TredioError::NotAdmin)]
    pub config: Account<'info, Config>,
    #[account(mut)]
    pub account: Account<'info, TradingAccount>,
    pub admin: Signer<'info>,
}

/// Marks an account the team runs (house liquidity or a bot), so the app, the API and statistics
/// can show and exclude it. Labels are public on chain.
pub fn set_label(ctx: Context<SetLabel>, label: u8) -> Result<()> {
    require!(label <= LABEL_BOT, TredioError::BadGrant);
    let a = &mut ctx.accounts.account;
    a.label = label;
    emit!(AccountLabelled { account: a.key(), label });
    Ok(())
}

#[derive(Accounts)]
pub struct WithdrawFees<'info> {
    #[account(mut, seeds = [b"config"], bump = config.bump, has_one = admin @ TredioError::NotAdmin, has_one = treasury @ TredioError::WrongTokenAccount)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [b"vault"], bump = config.vault_bump)]
    pub vault: Account<'info, TokenAccount>,
    /// CHECK: the configured treasury wallet; its token account below must belong to it.
    pub treasury: UncheckedAccount<'info>,
    #[account(mut, token::mint = config.usdc_mint, token::authority = treasury)]
    pub treasury_tokens: Account<'info, TokenAccount>,
    pub admin: Signer<'info>,
    pub token_program: Program<'info, Token>,
}

#[event]
pub struct FeesWithdrawn {
    pub to: Pubkey,
    pub amount: u64,
}

/// Pays accrued protocol fees from the vault to the treasury's token account.
pub fn withdraw_fees(ctx: Context<WithdrawFees>, amount: u64) -> Result<()> {
    let c = &mut ctx.accounts.config;
    require!(amount > 0, TredioError::ZeroAmount);
    c.fees = c.fees.checked_sub(amount).ok_or(TredioError::InsufficientFunds)?;
    let seeds: &[&[u8]] = &[b"config", &[c.bump]];
    anchor_spl::token::transfer(
        CpiContext::new_with_signer(
            ctx.accounts.token_program.key(),
            anchor_spl::token::Transfer {
                from: ctx.accounts.vault.to_account_info(),
                to: ctx.accounts.treasury_tokens.to_account_info(),
                authority: c.to_account_info(),
            },
            &[seeds],
        ),
        amount,
    )?;
    emit!(FeesWithdrawn { to: ctx.accounts.treasury_tokens.key(), amount });
    Ok(())
}
