use anchor_lang::prelude::*;

#[event]
pub struct ConfigChanged {
    pub admin: Pubkey,
    pub sponsor: Pubkey,
    pub ticket_signer: Pubkey,
    pub treasury: Pubkey,
    pub rp_id_hash: [u8; 32],
    pub paused: u32,
}

#[event]
pub struct AccountOpened {
    pub account: Pubkey,
    pub kind: u8,
    pub wallet: Pubkey,
    pub passkey: [u8; 33],
    pub rent_payer: Pubkey,
    pub sponsored: bool,
}

#[event]
pub struct AccountLabelled {
    pub account: Pubkey,
    pub label: u8,
}

#[event]
pub struct OperatorSet {
    pub operator: Pubkey,
}

/// A trading account of the first layout rewritten in the current one, balance and owner unchanged.
#[event]
pub struct AccountUpgraded {
    pub account: Pubkey,
    pub usdc: u64,
}

#[event]
pub struct SessionGranted {
    pub account: Pubkey,
    pub session: Pubkey,
    pub expires: i64,
    pub allowed: u32,
    pub daily_cap: u64,
}

#[event]
pub struct SessionRevoked {
    pub account: Pubkey,
    pub session: Pubkey,
}

#[event]
pub struct Deposited {
    pub account: Pubkey,
    pub from: Pubkey,
    pub amount: u64,
    pub balance: u64,
}

#[event]
pub struct Withdrawn {
    pub account: Pubkey,
    pub to: Pubkey,
    pub amount: u64,
    pub balance: u64,
}
