use anchor_lang::prelude::*;

use crate::error::TredioError;

/// Program-wide settings. PDA `["config"]`.
#[account]
#[derive(InitSpace)]
pub struct Config {
    pub admin: Pubkey,
    /// The USDC mint: the faucet's test USDC on devnet, Circle's USDC on mainnet.
    pub usdc_mint: Pubkey,
    /// The token account holding every USDC this program owes. PDA `["vault"]`.
    pub vault: Pubkey,
    /// Where protocol fees are paid out.
    pub treasury: Pubkey,
    /// The registry account (a keypair account: it is too large to be a PDA).
    pub registry: Pubkey,
    /// The fee payer the gas-free service signs with; accounts it pays for need an activation ticket.
    pub sponsor: Pubkey,
    /// The backend key that signs activation tickets.
    pub ticket_signer: Pubkey,
    /// SHA-256 of the WebAuthn relying-party id passkeys sign for (the app's domain).
    pub rp_id_hash: [u8; 32],
    /// Bit flags of paused areas (see `pause`).
    pub paused: u32,
    /// The id the next series gets (series ids start at 1).
    pub next_series: u64,
    /// 0, or an extra short series window (300 to 3,600 s) for devnet drills.
    pub test_window: i64,
    /// Order book taker fee, at most 100 (1%).
    pub taker_fee_bps: u16,
    /// Protocol fees held in the vault, not yet paid to the treasury.
    pub fees: u64,
    pub bump: u8,
    pub vault_bump: u8,
}

/// The operator: a key that labels the team's accounts and may pause areas, never resume them (the
/// admin does). It keeps those routine, low-risk calls off the admin, which is a multisig. PDA `["operator"]`.
#[account]
#[derive(InitSpace)]
pub struct Operator {
    pub key: Pubkey,
    pub bump: u8,
}

pub mod pause {
    pub const ACCOUNTS: u32 = 1 << 0;
    pub const SERIES: u32 = 1 << 1;
    pub const BOOK: u32 = 1 << 2;
    pub const PERPS: u32 = 1 << 3;
    pub const REPORTS: u32 = 1 << 4;
}

/// What a session key may do: one bit per kind of trading instruction.
pub mod action {
    pub const MINT_SETS: u8 = 0;
    pub const REDEEM: u8 = 1;
    pub const PLACE_ORDER: u8 = 2;
    pub const CANCEL_ORDER: u8 = 3;
    pub const PERP_ORDER: u8 = 4;
    pub const SEAT_TRANSFER: u8 = 5;
    pub const COIN_TRADE: u8 = 6;
    pub const CLAIM: u8 = 7;
    pub const COUNT: u8 = 8;
    pub const ALL: u32 = (1 << COUNT) - 1;
}

pub const KIND_WALLET: u8 = 0;
pub const KIND_PASSKEY: u8 = 1;

/// Who runs an account, as labelled on chain so the app, the API and statistics can tell the team's
/// own accounts apart from people's.
pub const LABEL_PERSON: u8 = 0;
pub const LABEL_HOUSE: u8 = 1;
pub const LABEL_BOT: u8 = 2;

/// Longest session a grant may set.
pub const MAX_SESSION_SECS: i64 = 30 * 86_400;
/// Sessions an account may hold at once (the app's own, Autopilot's, and more).
pub const MAX_SESSIONS: usize = 4;

/// A session key's limits, enforced on chain.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, PartialEq, Eq, Debug, InitSpace)]
pub struct Session {
    pub key: Pubkey,
    pub expires: i64,
    pub allowed: u32,
    pub daily_cap: u64,
    /// Gross USDC this session moved out of the ledger today.
    pub spent: u64,
    pub day: i64,
}

/// A person's trading account. PDA `["acct", wallet]` for wallet owners or
/// `["acct", sha256(passkey)]` for passkey owners.
#[account]
#[derive(InitSpace)]
pub struct TradingAccount {
    pub kind: u8,
    pub label: u8,
    pub wallet: Pubkey,
    pub passkey: [u8; 33],
    /// Who paid this account's rent; closing the account returns it to them.
    pub rent_payer: Pubkey,
    /// Owner requests signed by a passkey carry this nonce, so each signature works once.
    pub nonce: u64,
    /// USDC held for the owner in the program's vault (6 decimals).
    pub usdc: u64,
    pub sessions: [Session; MAX_SESSIONS],
    pub created_at: i64,
    /// Perp positions and requests are numbered per account.
    pub perp_seq: u64,
    /// Open perp positions and pending requests.
    pub open_perps: u8,
    pub bump: u8,
}

impl TradingAccount {
    pub fn is_owner(&self, signer: &Pubkey) -> bool {
        self.kind == KIND_WALLET && self.wallet == *signer
    }

    /// Lets `signer` act on this account: the wallet owner always may; a session key may only use
    /// allowlisted actions before its expiry, and the USDC it moves out counts against the daily cap.
    pub fn authorize(&mut self, signer: &Pubkey, action: u8, outflow: u64, now: i64) -> Result<()> {
        if self.is_owner(signer) {
            return Ok(());
        }
        require!(*signer != Pubkey::default(), TredioError::NotAuthorized);
        let s = self.sessions.iter_mut().find(|s| s.key == *signer).ok_or(TredioError::NotAuthorized)?;
        require!(now <= s.expires, TredioError::SessionExpired);
        require!(action < action::COUNT && s.allowed & (1u32 << action) != 0, TredioError::ActionNotAllowed);
        let day = now.checked_div(86_400).ok_or(TredioError::Overflow)?;
        if day != s.day {
            s.day = day;
            s.spent = 0;
        }
        let spent = s.spent.checked_add(outflow).ok_or(TredioError::Overflow)?;
        require!(spent <= s.daily_cap, TredioError::DailyCapReached);
        s.spent = spent;
        Ok(())
    }

    /// True when `signer` acts through the session key rather than as the owner: such trades must
    /// pass the price guards.
    pub fn is_session(&self, signer: &Pubkey) -> bool {
        !self.is_owner(signer)
    }

    pub fn debit(&mut self, amount: u64) -> Result<()> {
        self.usdc = self.usdc.checked_sub(amount).ok_or(TredioError::InsufficientFunds)?;
        Ok(())
    }

    pub fn credit(&mut self, amount: u64) -> Result<()> {
        self.usdc = self.usdc.checked_add(amount).ok_or(TredioError::Overflow)?;
        Ok(())
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug, InitSpace)]
pub struct SessionGrant {
    pub session: Pubkey,
    pub expires: i64,
    pub allowed: u32,
    pub daily_cap: u64,
}

/// Requests an owner makes; a wallet signs the transaction, a passkey signs the request. Every
/// account a request moves value to is named in it, so a passkey's signature covers where the value
/// goes and nobody who relays the request can point it elsewhere.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, PartialEq, Eq, Debug)]
pub enum OwnerAction {
    GrantSession(SessionGrant),
    RevokeSession { session: Pubkey },
    /// USDC to `destination`, a token account of the deployment's USDC.
    Withdraw { amount: u64, destination: Pubkey },
}
