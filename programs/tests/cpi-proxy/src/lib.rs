//! Test fixture, never deployed: a pass-through program (from the independent review of 2026-12-04).
//! Its instruction data is [u32 L][8 bytes][L bytes a precompile verified][data it forwards by CPI],
//! so the bytes at offset 12 of the transaction-level instruction differ from what the callee gets.
//! accounts[0] is the program to call; accounts[1..] are passed through with their flags.
use solana_account_info::AccountInfo;
use solana_instruction::{AccountMeta, Instruction};
use solana_program_error::ProgramResult;
use solana_pubkey::Pubkey;

solana_program_entrypoint::entrypoint!(process);

fn process(_program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let l = u32::from_le_bytes([data[0], data[1], data[2], data[3]]) as usize;
    let forwarded = &data[12 + l..];
    let metas: Vec<AccountMeta> = accounts[1..].iter().map(|a| AccountMeta { pubkey: *a.key, is_signer: a.is_signer, is_writable: a.is_writable }).collect();
    let ix = Instruction { program_id: *accounts[0].key, accounts: metas, data: forwarded.to_vec() };
    solana_cpi::invoke(&ix, &accounts[1..])
}
