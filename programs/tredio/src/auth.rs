//! Signature checks that read precompile instructions from the instructions sysvar.
//!
//! Solana verifies Ed25519 and secp256r1 (P-256) signatures in precompile instructions of the same
//! transaction; a program sees only that the transaction passed. So every check here pins which
//! instruction it reads, requires the key and signature to sit inside that precompile instruction,
//! and requires the signed message to be exact bytes of the calling instruction (or bytes this
//! program rebuilds and compares), so a valid signature over anything else never counts.
use anchor_lang::compat::solana_instructions_sysvar::{load_current_index_checked, load_instruction_at_checked};
use anchor_lang::prelude::*;
use solana_sha256_hasher::{hash, hashv};

use crate::error::TredioError;

pub const ED25519_PROGRAM: Pubkey = pubkey!("Ed25519SigVerify111111111111111111111111111");
pub const SECP256R1_PROGRAM: Pubkey = pubkey!("Secp256r1SigVerify1111111111111111111111111");

/// One signature entry of a precompile instruction: (signer key bytes, message offset, message
/// length, message instruction index).
pub struct SigEntry<'a> {
    pub key: &'a [u8],
    pub msg_offset: u16,
    pub msg_len: u16,
    pub msg_ix: u16,
    /// For entries whose message lives inside the precompile instruction itself.
    pub inline_msg: Option<&'a [u8]>,
}

/// Parses every signature entry of a precompile instruction's data. Keys and signatures must be
/// inside the instruction itself (index `u16::MAX`).
pub fn entries<'a>(data: &'a [u8], key_len: usize) -> Result<Vec<SigEntry<'a>>> {
    require!(data.len() >= 2, TredioError::BadSignature);
    let count = data[0] as usize;
    let mut out = Vec::with_capacity(count);
    for k in 0..count {
        let o = 2usize.checked_add(k.checked_mul(14).ok_or(TredioError::BadSignature)?).ok_or(TredioError::BadSignature)?;
        require!(data.len() >= o + 14, TredioError::BadSignature);
        let f = |j: usize| u16::from_le_bytes([data[o + j], data[o + j + 1]]);
        let (sig_ix, key_off, key_ix, msg_off, msg_len, msg_ix) = (f(2), f(4) as usize, f(6), f(8), f(10), f(12));
        require!(sig_ix == u16::MAX && key_ix == u16::MAX, TredioError::BadSignature);
        require!(data.len() >= key_off + key_len, TredioError::BadSignature);
        let inline_msg = if msg_ix == u16::MAX {
            let (s, e) = (msg_off as usize, msg_off as usize + msg_len as usize);
            require!(data.len() >= e, TredioError::BadSignature);
            Some(&data[s..e])
        } else {
            None
        };
        out.push(SigEntry { key: &data[key_off..key_off + key_len], msg_offset: msg_off, msg_len, msg_ix, inline_msg });
    }
    Ok(out)
}

/// Checks that the instruction just before this one is an Ed25519 precompile with one signature by
/// `signer` over exactly `message` (carried inline in the precompile instruction).
pub fn require_ed25519_before(ixs: &AccountInfo, signer: &Pubkey, message: &[u8]) -> Result<()> {
    let current = load_current_index_checked(ixs)?;
    require!(current > 0, TredioError::MissingSignature);
    let ix = load_instruction_at_checked(current as usize - 1, ixs)?;
    require!(ix.program_id == ED25519_PROGRAM, TredioError::MissingSignature);
    let es = entries(&ix.data, 32)?;
    require!(es.len() == 1, TredioError::BadSignature);
    require!(es[0].key == signer.as_ref(), TredioError::WrongSigner);
    require!(es[0].inline_msg == Some(message), TredioError::WrongMessage);
    Ok(())
}

/// Counts distinct keys from `set` that signed exactly the bytes `[offset, offset + len)` of the
/// current instruction, across every Ed25519 precompile instruction before it.
pub fn count_ed25519_signers(ixs: &AccountInfo, set: &[Pubkey], offset: u16, len: u16) -> Result<u8> {
    let current = load_current_index_checked(ixs)?;
    let mut seen = [false; 16];
    require!(set.len() <= seen.len(), TredioError::BadSignerSet);
    let mut valid = 0u8;
    for i in 0..current {
        let ix = load_instruction_at_checked(i as usize, ixs)?;
        if ix.program_id != ED25519_PROGRAM {
            continue;
        }
        for e in entries(&ix.data, 32)? {
            // Signatures over anything but these exact bytes are not counted.
            if e.msg_ix != current || e.msg_offset != offset || e.msg_len != len {
                continue;
            }
            if let Some(slot) = set.iter().position(|s| s.as_ref() == e.key) {
                if !seen[slot] {
                    seen[slot] = true;
                    valid = valid.checked_add(1).ok_or(TredioError::Overflow)?;
                }
            }
        }
    }
    Ok(valid)
}

/// A WebAuthn assertion: `auth` = authenticatorData || SHA-256(clientDataJSON), the bytes the
/// passkey signed, which must sit at `auth_offset` of the current instruction's data.
pub struct Assertion<'a> {
    pub auth: &'a [u8],
    pub client_json: &'a [u8],
    pub auth_offset: u16,
}

/// Checks a passkey assertion: the secp256r1 instruction just before this one verified `passkey`'s
/// signature over `auth` in place; `auth` is for `rp_id_hash` with the user-present flag; its client
/// data is a `webauthn.get` whose challenge is base64url(`challenge`).
pub fn require_passkey(ixs: &AccountInfo, passkey: &[u8; 33], rp_id_hash: &[u8; 32], a: &Assertion, challenge: &[u8; 32]) -> Result<()> {
    let current = load_current_index_checked(ixs)?;
    require!(current > 0, TredioError::MissingSignature);
    let ix = load_instruction_at_checked(current as usize - 1, ixs)?;
    require!(ix.program_id == SECP256R1_PROGRAM, TredioError::MissingSignature);
    let es = entries(&ix.data, 33)?;
    require!(es.len() == 1, TredioError::BadSignature);
    let e = &es[0];
    require!(e.key == passkey.as_ref(), TredioError::WrongSigner);
    require!(e.msg_ix == current && e.msg_offset == a.auth_offset && e.msg_len as usize == a.auth.len(), TredioError::WrongMessage);
    require!(a.auth.len() >= 37 + 32, TredioError::BadAssertion);
    let (auth_data, client_hash) = a.auth.split_at(a.auth.len() - 32);
    require!(auth_data[..32] == rp_id_hash[..], TredioError::BadAssertion);
    require!(auth_data[32] & 0x01 == 0x01, TredioError::BadAssertion);
    require!(client_hash == hash(a.client_json).to_bytes(), TredioError::BadAssertion);
    require!(contains(a.client_json, b"\"type\":\"webauthn.get\""), TredioError::BadAssertion);
    let mut needle = b"\"challenge\":\"".to_vec();
    needle.extend_from_slice(&b64url(challenge));
    needle.push(b'"');
    require!(contains(a.client_json, &needle), TredioError::WrongChallenge);
    Ok(())
}

pub fn digest(parts: &[&[u8]]) -> [u8; 32] {
    hashv(parts).to_bytes()
}

pub fn sha256(data: &[u8]) -> [u8; 32] {
    hash(data).to_bytes()
}

pub fn b64url(input: &[u8]) -> Vec<u8> {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = Vec::with_capacity(input.len() * 4 / 3 + 3);
    for c in input.chunks(3) {
        let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
        for i in 0..=c.len() {
            out.push(T[((n >> (18 - 6 * i)) & 63) as usize]);
        }
    }
    out
}

fn contains(hay: &[u8], needle: &[u8]) -> bool {
    needle.len() <= hay.len() && hay.windows(needle.len()).any(|w| w == needle)
}
