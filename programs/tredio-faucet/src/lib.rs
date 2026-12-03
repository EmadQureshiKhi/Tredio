//! Test USDC for Solana devnet: a 6-decimal SPL mint whose only mint authority is this program,
//! with an on-chain daily limit per wallet. It exists so anyone can try Tredio on devnet without
//! real money; mainnet uses Circle's USDC and never deploys this program.
//!
//! PDA seeds:
//! - `["faucet"]`: the config and the mint authority.
//! - `["usdc"]`: the test USDC mint.
//! - `["claim", wallet]`: what a wallet drew today.
use anchor_lang::prelude::*;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{self, Mint, MintTo, Token, TokenAccount};

declare_id!("8ezGsPiLTYxdEHz7NBiJL3Rx8fDYGG4tCKNpt21iRvMx");

#[cfg(not(feature = "no-entrypoint"))]
solana_security_txt::security_txt! {
    name: "Tredio test USDC faucet (devnet only)",
    project_url: "https://tredio.bid",
    contacts: "email:security@tredio.bid",
    policy: "https://tredio.bid/security",
    source_code: "https://tredio.bid/source",
    auditors: "None; see SECURITY.md"
}

pub const DECIMALS: u8 = 6;
pub const ONE_USDC: u64 = 1_000_000;
/// What one wallet may draw per UTC day.
pub const DAILY_LIMIT: u64 = 1_000 * ONE_USDC;
pub const DAY: i64 = 86_400;

#[program]
pub mod tredio_faucet {
    use super::*;

    /// Creates the config and the mint; the caller becomes the admin.
    pub fn initialize(ctx: Context<Initialize>) -> Result<()> {
        let f = &mut ctx.accounts.faucet;
        f.admin = ctx.accounts.admin.key();
        f.mint = ctx.accounts.mint.key();
        f.daily_limit = DAILY_LIMIT;
        f.bump = ctx.bumps.faucet;
        f.mint_bump = ctx.bumps.mint;
        emit!(FaucetInitialized { admin: f.admin, mint: f.mint, daily_limit: f.daily_limit });
        Ok(())
    }

    /// Mints `amount` test USDC to `wallet`'s token account, within the wallet's daily limit.
    /// The wallet signs, so a limit cannot be drawn down on someone else's behalf; a sponsor may pay.
    pub fn drip(ctx: Context<Drip>, amount: u64) -> Result<()> {
        require!(amount > 0, FaucetError::ZeroAmount);
        let now = Clock::get()?.unix_timestamp;
        let day = now.checked_div(DAY).ok_or(FaucetError::Overflow)?;
        let c = &mut ctx.accounts.claim;
        if c.day != day {
            c.day = day;
            c.drawn = 0;
        }
        let drawn = c.drawn.checked_add(amount).ok_or(FaucetError::Overflow)?;
        require!(drawn <= ctx.accounts.faucet.daily_limit, FaucetError::DailyLimit);
        c.drawn = drawn;
        c.wallet = ctx.accounts.wallet.key();
        c.bump = ctx.bumps.claim;
        mint(&ctx.accounts.faucet, &ctx.accounts.mint, &ctx.accounts.destination, &ctx.accounts.token_program, amount)?;
        emit!(Dripped { wallet: c.wallet, amount, drawn_today: drawn });
        Ok(())
    }

    /// Admin minting for the team's market maker and liquidity, outside the daily limit; logged.
    pub fn admin_mint(ctx: Context<AdminMint>, amount: u64) -> Result<()> {
        require!(amount > 0, FaucetError::ZeroAmount);
        mint(&ctx.accounts.faucet, &ctx.accounts.mint, &ctx.accounts.destination, &ctx.accounts.token_program, amount)?;
        emit!(AdminMinted { destination: ctx.accounts.destination.key(), amount });
        Ok(())
    }

    pub fn set_daily_limit(ctx: Context<AdminOnly>, daily_limit: u64) -> Result<()> {
        ctx.accounts.faucet.daily_limit = daily_limit;
        emit!(DailyLimitSet { daily_limit });
        Ok(())
    }

    pub fn set_admin(ctx: Context<AdminOnly>, admin: Pubkey) -> Result<()> {
        ctx.accounts.faucet.admin = admin;
        emit!(AdminSet { admin });
        Ok(())
    }
}

fn mint<'info>(
    faucet: &Account<'info, Faucet>,
    mint: &Account<'info, Mint>,
    to: &Account<'info, TokenAccount>,
    token_program: &Program<'info, Token>,
    amount: u64,
) -> Result<()> {
    let seeds: &[&[u8]] = &[b"faucet", &[faucet.bump]];
    token::mint_to(
        CpiContext::new_with_signer(
            token_program.key(),
            MintTo { mint: mint.to_account_info(), to: to.to_account_info(), authority: faucet.to_account_info() },
            &[seeds],
        ),
        amount,
    )
}

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(init, payer = admin, space = 8 + Faucet::INIT_SPACE, seeds = [b"faucet"], bump)]
    pub faucet: Account<'info, Faucet>,
    #[account(init, payer = admin, seeds = [b"usdc"], bump, mint::decimals = DECIMALS, mint::authority = faucet, mint::freeze_authority = faucet)]
    pub mint: Account<'info, Mint>,
    #[account(mut)]
    pub admin: Signer<'info>,
    /// Only the program's upgrade authority may initialise, so nobody can take the faucet first.
    #[account(constraint = program.programdata_address()? == Some(program_data.key()) @ FaucetError::NotUpgradeAuthority)]
    pub program: Program<'info, crate::program::TredioFaucet>,
    #[account(constraint = program_data.upgrade_authority_address == Some(admin.key()) @ FaucetError::NotUpgradeAuthority)]
    pub program_data: Account<'info, ProgramData>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Drip<'info> {
    #[account(seeds = [b"faucet"], bump = faucet.bump, has_one = mint)]
    pub faucet: Account<'info, Faucet>,
    #[account(mut, seeds = [b"usdc"], bump = faucet.mint_bump)]
    pub mint: Account<'info, Mint>,
    #[account(init_if_needed, payer = payer, space = 8 + Claim::INIT_SPACE, seeds = [b"claim", wallet.key().as_ref()], bump)]
    pub claim: Account<'info, Claim>,
    pub wallet: Signer<'info>,
    #[account(init_if_needed, payer = payer, associated_token::mint = mint, associated_token::authority = wallet)]
    pub destination: Account<'info, TokenAccount>,
    #[account(mut)]
    pub payer: Signer<'info>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct AdminMint<'info> {
    #[account(seeds = [b"faucet"], bump = faucet.bump, has_one = admin, has_one = mint)]
    pub faucet: Account<'info, Faucet>,
    #[account(mut, seeds = [b"usdc"], bump = faucet.mint_bump)]
    pub mint: Account<'info, Mint>,
    #[account(mut, token::mint = mint)]
    pub destination: Account<'info, TokenAccount>,
    pub admin: Signer<'info>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct AdminOnly<'info> {
    #[account(mut, seeds = [b"faucet"], bump = faucet.bump, has_one = admin)]
    pub faucet: Account<'info, Faucet>,
    pub admin: Signer<'info>,
}

#[account]
#[derive(InitSpace)]
pub struct Faucet {
    pub admin: Pubkey,
    pub mint: Pubkey,
    pub daily_limit: u64,
    pub bump: u8,
    pub mint_bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Claim {
    pub wallet: Pubkey,
    pub day: i64,
    pub drawn: u64,
    pub bump: u8,
}

#[event]
pub struct FaucetInitialized {
    pub admin: Pubkey,
    pub mint: Pubkey,
    pub daily_limit: u64,
}

#[event]
pub struct Dripped {
    pub wallet: Pubkey,
    pub amount: u64,
    pub drawn_today: u64,
}

#[event]
pub struct AdminMinted {
    pub destination: Pubkey,
    pub amount: u64,
}

#[event]
pub struct DailyLimitSet {
    pub daily_limit: u64,
}

#[event]
pub struct AdminSet {
    pub admin: Pubkey,
}

#[error_code]
pub enum FaucetError {
    #[msg("amount must be above zero")]
    ZeroAmount,
    #[msg("this wallet reached today's limit")]
    DailyLimit,
    #[msg("arithmetic overflow")]
    Overflow,
    #[msg("only the program's upgrade authority may initialise the faucet")]
    NotUpgradeAuthority,
}
