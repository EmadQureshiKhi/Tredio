//! Trading accounts: opening (sponsored with an activation ticket, or self-paid), owner requests
//! from a wallet or a passkey, and deposits.
use anchor_lang::compat::solana_instructions_sysvar::ID as IX_SYSVAR;
use anchor_lang::prelude::*;
use anchor_spl::token::{self, Token, TokenAccount, Transfer};

use crate::auth::{self, Assertion};
use crate::error::TredioError;
use crate::events::{AccountOpened, Deposited, SessionGranted, SessionRevoked, Withdrawn};
use crate::state::{action, pause, Config, OwnerAction, Session, SessionGrant, TradingAccount, KIND_PASSKEY, KIND_WALLET, MAX_SESSION_SECS};

pub const TICKET_DOMAIN: &[u8] = b"tredio/activate/v1";
pub const OWNER_DOMAIN: &[u8] = b"tredio/owner/v1";
/// `owner_call_passkey` data: discriminator 8, then `auth` as a Vec (length 4), so `auth` starts at 12.
pub const PASSKEY_AUTH_OFFSET: u16 = 12;

/// The bytes a backend activation ticket signs: the domain, this program, the owner seed (a
/// wallet or the SHA-256 of a passkey) and the ticket's expiry.
pub fn ticket_message(owner_seed: &[u8; 32], expires: i64) -> Vec<u8> {
    let mut m = Vec::with_capacity(TICKET_DOMAIN.len() + 72);
    m.extend_from_slice(TICKET_DOMAIN);
    m.extend_from_slice(crate::ID.as_ref());
    m.extend_from_slice(owner_seed);
    m.extend_from_slice(&expires.to_le_bytes());
    m
}

/// The challenge a passkey signs for an owner request.
pub fn owner_challenge(account: &Pubkey, nonce: u64, action: &OwnerAction) -> Result<[u8; 32]> {
    let mut body = Vec::new();
    action.serialize(&mut body)?;
    Ok(auth::digest(&[OWNER_DOMAIN, crate::ID.as_ref(), account.as_ref(), &nonce.to_le_bytes(), &body]))
}

/// When the sponsor pays the rent, the instruction before this one must carry the backend's
/// activation ticket for this owner; anyone paying their own rent needs none.
fn check_ticket(config: &Config, payer: &Pubkey, ixs: &AccountInfo, owner_seed: &[u8; 32], ticket_expires: i64, now: i64) -> Result<bool> {
    if *payer != config.sponsor {
        return Ok(false);
    }
    require!(now <= ticket_expires, TredioError::TicketExpired);
    auth::require_ed25519_before(ixs, &config.ticket_signer, &ticket_message(owner_seed, ticket_expires))?;
    Ok(true)
}

#[derive(Accounts)]
pub struct OpenWalletAccount<'info> {
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(init, payer = payer, space = 8 + TradingAccount::INIT_SPACE, seeds = [b"acct", wallet.key().as_ref()], bump)]
    pub account: Box<Account<'info, TradingAccount>>,
    pub wallet: Signer<'info>,
    #[account(mut)]
    pub payer: Signer<'info>,
    /// CHECK: address-checked instructions sysvar.
    #[account(address = IX_SYSVAR)]
    pub instructions: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

pub fn open_wallet_account(ctx: Context<OpenWalletAccount>, ticket_expires: i64) -> Result<()> {
    let config = &ctx.accounts.config;
    require!(config.paused & pause::ACCOUNTS == 0, TredioError::Paused);
    let now = Clock::get()?.unix_timestamp;
    let wallet = ctx.accounts.wallet.key();
    let payer = ctx.accounts.payer.key();
    let sponsored = check_ticket(config, &payer, &ctx.accounts.instructions, &wallet.to_bytes(), ticket_expires, now)?;
    let a = &mut ctx.accounts.account;
    a.kind = KIND_WALLET;
    a.wallet = wallet;
    a.rent_payer = payer;
    a.created_at = now;
    a.bump = ctx.bumps.account;
    emit!(AccountOpened { account: a.key(), kind: KIND_WALLET, wallet, passkey: [0; 33], rent_payer: payer, sponsored });
    Ok(())
}

#[derive(Accounts)]
#[instruction(passkey: [u8; 33], owner_seed: [u8; 32])]
pub struct OpenPasskeyAccount<'info> {
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(init, payer = payer, space = 8 + TradingAccount::INIT_SPACE, seeds = [b"acct", owner_seed.as_ref()], bump)]
    pub account: Box<Account<'info, TradingAccount>>,
    #[account(mut)]
    pub payer: Signer<'info>,
    /// CHECK: address-checked instructions sysvar.
    #[account(address = IX_SYSVAR)]
    pub instructions: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

/// Opens the account a passkey controls. Opening needs no passkey signature: only the passkey can
/// later act on it, so opening one for someone else's key gives the opener nothing.
pub fn open_passkey_account(ctx: Context<OpenPasskeyAccount>, passkey: [u8; 33], owner_seed: [u8; 32], ticket_expires: i64) -> Result<()> {
    let config = &ctx.accounts.config;
    require!(config.paused & pause::ACCOUNTS == 0, TredioError::Paused);
    require!(passkey[0] == 2 || passkey[0] == 3, TredioError::BadAssertion);
    require!(owner_seed == auth::sha256(&passkey), TredioError::BadAssertion);
    let now = Clock::get()?.unix_timestamp;
    let payer = ctx.accounts.payer.key();
    let sponsored = check_ticket(config, &payer, &ctx.accounts.instructions, &owner_seed, ticket_expires, now)?;
    let a = &mut ctx.accounts.account;
    a.kind = KIND_PASSKEY;
    a.passkey = passkey;
    a.rent_payer = payer;
    a.created_at = now;
    a.bump = ctx.bumps.account;
    emit!(AccountOpened { account: a.key(), kind: KIND_PASSKEY, wallet: Pubkey::default(), passkey, rent_payer: payer, sponsored });
    Ok(())
}

#[derive(Accounts)]
pub struct OwnerCall<'info> {
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut)]
    pub account: Box<Account<'info, TradingAccount>>,
    /// The wallet (wallet-owned accounts); for passkey calls any fee-paying signer.
    pub signer: Signer<'info>,
    /// CHECK: address-checked instructions sysvar.
    #[account(address = IX_SYSVAR)]
    pub instructions: UncheckedAccount<'info>,
    /// Needed only for withdrawals.
    #[account(mut, seeds = [b"vault"], bump = config.vault_bump)]
    pub vault: Option<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = config.usdc_mint)]
    pub destination: Option<Account<'info, TokenAccount>>,
    pub token_program: Option<Program<'info, Token>>,
}

pub fn owner_call(ctx: Context<OwnerCall>, action: OwnerAction) -> Result<()> {
    let a = &ctx.accounts.account;
    require!(a.kind == KIND_WALLET, TredioError::WrongOwnerKind);
    require!(a.wallet == ctx.accounts.signer.key(), TredioError::NotAuthorized);
    apply(ctx, action)
}

pub fn owner_call_passkey(ctx: Context<OwnerCall>, auth_bytes: Vec<u8>, client_json: Vec<u8>, action: OwnerAction) -> Result<()> {
    let a = &ctx.accounts.account;
    require!(a.kind == KIND_PASSKEY, TredioError::WrongOwnerKind);
    let challenge = owner_challenge(&a.key(), a.nonce, &action)?;
    auth::require_passkey(
        &ctx.accounts.instructions,
        &a.passkey,
        &ctx.accounts.config.rp_id_hash,
        &Assertion { auth: &auth_bytes, client_json: &client_json, auth_offset: PASSKEY_AUTH_OFFSET },
        &challenge,
    )?;
    let a = &mut ctx.accounts.account;
    a.nonce = a.nonce.checked_add(1).ok_or(TredioError::Overflow)?;
    apply(ctx, action)
}

fn apply(ctx: Context<OwnerCall>, action: OwnerAction) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let key = ctx.accounts.account.key();
    match action {
        OwnerAction::GrantSession(g) => grant(&mut ctx.accounts.account, key, g, now),
        OwnerAction::RevokeSession { session } => {
            let a = &mut ctx.accounts.account;
            let s = a.sessions.iter_mut().find(|s| s.key == session && session != Pubkey::default()).ok_or(TredioError::NotAuthorized)?;
            *s = Session::default();
            emit!(SessionRevoked { account: key, session });
            Ok(())
        }
        OwnerAction::Withdraw { amount, destination: to } => {
            require!(amount > 0, TredioError::ZeroAmount);
            let (Some(vault), Some(destination), Some(token_program)) = (&ctx.accounts.vault, &ctx.accounts.destination, &ctx.accounts.token_program) else {
                return err!(TredioError::WrongTokenAccount);
            };
            // The token account the owner named, and no other.
            require_keys_eq!(destination.key(), to, TredioError::WrongTokenAccount);
            let a = &mut ctx.accounts.account;
            a.debit(amount)?;
            let config = &ctx.accounts.config;
            let seeds: &[&[u8]] = &[b"config", &[config.bump]];
            token::transfer(
                CpiContext::new_with_signer(
                    token_program.key(),
                    Transfer { from: vault.to_account_info(), to: destination.to_account_info(), authority: config.to_account_info() },
                    &[seeds],
                ),
                amount,
            )?;
            emit!(Withdrawn { account: key, to: destination.key(), amount, balance: a.usdc });
            Ok(())
        }
    }
}

fn grant(a: &mut TradingAccount, key: Pubkey, g: SessionGrant, now: i64) -> Result<()> {
    require!(g.session != Pubkey::default(), TredioError::BadGrant);
    require!(g.expires > now && g.expires - now <= MAX_SESSION_SECS, TredioError::BadGrant);
    require!(g.allowed & !action::ALL == 0, TredioError::BadGrant);
    // The same key is renewed in place; otherwise a free or expired slot is taken.
    let i = a
        .sessions
        .iter()
        .position(|s| s.key == g.session)
        .or_else(|| a.sessions.iter().position(|s| s.key == Pubkey::default() || s.expires < now))
        .ok_or(TredioError::SessionsFull)?;
    a.sessions[i] = Session { key: g.session, expires: g.expires, allowed: g.allowed, daily_cap: g.daily_cap, spent: 0, day: now / 86_400 };
    emit!(SessionGranted { account: key, session: g.session, expires: g.expires, allowed: g.allowed, daily_cap: g.daily_cap });
    Ok(())
}

#[derive(Accounts)]
pub struct Deposit<'info> {
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut)]
    pub account: Box<Account<'info, TradingAccount>>,
    #[account(mut, seeds = [b"vault"], bump = config.vault_bump)]
    pub vault: Account<'info, TokenAccount>,
    #[account(mut, token::mint = config.usdc_mint, token::authority = depositor)]
    pub source: Account<'info, TokenAccount>,
    pub depositor: Signer<'info>,
    pub token_program: Program<'info, Token>,
}

/// Anyone may add USDC to any account from a token account they own: a wallet, a session key
/// holding faucet USDC, or a friend.
pub fn deposit(ctx: Context<Deposit>, amount: u64) -> Result<()> {
    require!(amount > 0, TredioError::ZeroAmount);
    token::transfer(
        CpiContext::new(
            ctx.accounts.token_program.key(),
            Transfer {
                from: ctx.accounts.source.to_account_info(),
                to: ctx.accounts.vault.to_account_info(),
                authority: ctx.accounts.depositor.to_account_info(),
            },
        ),
        amount,
    )?;
    let a = &mut ctx.accounts.account;
    a.credit(amount)?;
    emit!(Deposited { account: a.key(), from: ctx.accounts.depositor.key(), amount, balance: a.usdc });
    Ok(())
}
