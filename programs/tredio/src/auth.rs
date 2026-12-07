//! Signature checks that read precompile instructions from the instructions sysvar.
//!
//! Solana verifies Ed25519 and secp256r1 (P-256) signatures in precompile instructions of the same
//! transaction; a program sees only that the transaction passed. So every check here pins which
//! instruction it reads, requires the key and signature to sit inside that precompile instruction,
//! and requires the signed message to be exact bytes of the calling instruction (or bytes this
//! program rebuilds and compares), so a valid signature over anything else never counts.
//!
//! The instructions sysvar holds only a transaction's own (top-level) instructions. A program reached
//! through another program's CPI would read its caller's instruction as the current one: a caller
//! carrying bytes someone once signed, and passing different bytes down, would have those signatures
//! counted for bytes nobody signed. So the checks that point a signature at the current instruction
//! run only when this program is that instruction (`this_instruction`), and compare the bytes.
use anchor_lang::compat::solana_instructions_sysvar::{load_current_index_checked, load_instruction_at_checked};
use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::get_stack_height;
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

/// The stack height of a transaction's own instructions (solana-instruction's TRANSACTION_LEVEL_STACK_HEIGHT).
pub const TRANSACTION_LEVEL_STACK_HEIGHT: usize = 1;

/// The current instruction's index and data, from the instructions sysvar: only when this program
/// runs as that transaction-level instruction itself, not through another program's CPI.
fn this_instruction(ixs: &AccountInfo) -> Result<(u16, Vec<u8>)> {
    require!(get_stack_height() == TRANSACTION_LEVEL_STACK_HEIGHT, TredioError::NotTopLevel);
    let current = load_current_index_checked(ixs)?;
    let ix = load_instruction_at_checked(current as usize, ixs)?;
    require!(ix.program_id == crate::ID, TredioError::NotTopLevel);
    Ok((current, ix.data))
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

/// Which distinct keys of `set` signed `signed` (bit `i` for `set[i]`), and how many, where `signed`
/// must be exactly the bytes `[offset, offset + signed.len())` of this instruction, across every
/// Ed25519 precompile instruction before it.
pub fn ed25519_signers(ixs: &AccountInfo, set: &[Pubkey], offset: u16, signed: &[u8]) -> Result<(u8, u16)> {
    let (current, data) = this_instruction(ixs)?;
    let len = u16::try_from(signed.len()).map_err(|_| TredioError::WrongMessage)?;
    let end = (offset as usize).checked_add(signed.len()).ok_or(TredioError::WrongMessage)?;
    require!(data.get(offset as usize..end) == Some(signed), TredioError::WrongMessage);
    require!(set.len() <= 16, TredioError::BadSignerSet);
    let mut seen = 0u16;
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
                if seen & (1 << slot) == 0 {
                    seen |= 1 << slot;
                    valid = valid.checked_add(1).ok_or(TredioError::Overflow)?;
                }
            }
        }
    }
    Ok((valid, seen))
}

/// Counts distinct keys from `set` that signed `signed` (see `ed25519_signers`).
pub fn count_ed25519_signers(ixs: &AccountInfo, set: &[Pubkey], offset: u16, signed: &[u8]) -> Result<u8> {
    Ok(ed25519_signers(ixs, set, offset, signed)?.0)
}

/// A WebAuthn assertion: `auth` = authenticatorData || SHA-256(clientDataJSON), the bytes the
/// passkey signed, which must sit at `auth_offset` of the current instruction's data.
pub struct Assertion<'a> {
    pub auth: &'a [u8],
    pub client_json: &'a [u8],
    pub auth_offset: u16,
}

/// Checks a passkey assertion: the secp256r1 instruction just before this one verified `passkey`'s
/// signature over `auth` in place; `auth` is for `rp_id_hash` with the user-present and
/// user-verified flags (Face ID, a fingerprint or a PIN, not a tap alone); its client data passes
/// `check_client_data`.
pub fn require_passkey(ixs: &AccountInfo, passkey: &[u8; 33], rp_id_hash: &[u8; 32], a: &Assertion, challenge: &[u8; 32]) -> Result<()> {
    let (current, data) = this_instruction(ixs)?;
    let end = (a.auth_offset as usize).checked_add(a.auth.len()).ok_or(TredioError::WrongMessage)?;
    require!(data.get(a.auth_offset as usize..end) == Some(a.auth), TredioError::WrongMessage);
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
    require!(auth_data[32] & FLAGS_UP_UV == FLAGS_UP_UV, TredioError::BadAssertion);
    require!(client_hash == hash(a.client_json).to_bytes(), TredioError::BadAssertion);
    check_client_data(a.client_json, challenge, rp_id_hash)
}

/// The authenticator data flags a passkey request needs: user present (bit 0) and user verified (bit 2).
pub const FLAGS_UP_UV: u8 = 0x05;

/// What the browser's clientDataJSON must say, read field by field in the order browsers write them
/// (WebAuthn's limited verification algorithm): a `webauthn.get`, for exactly `challenge`, from an
/// origin whose host is the relying party itself or its `app.` host (http or https, any port, so
/// a local build of the app works too), and not from inside a cross-origin frame. Keys after these
/// are ignored, as browsers may add some (Chrome sometimes appends one on purpose).
pub fn check_client_data(json: &[u8], challenge: &[u8; 32], rp_id_hash: &[u8; 32]) -> Result<()> {
    const TYPE: &[u8] = b"{\"type\":\"webauthn.get\",\"challenge\":\"";
    require!(json.starts_with(TYPE), TredioError::BadAssertion);
    let rest = &json[TYPE.len()..];
    let encoded = b64url(challenge);
    require!(rest.starts_with(&encoded) && rest.get(encoded.len()) == Some(&b'"'), TredioError::WrongChallenge);
    const ORIGIN: &[u8] = b",\"origin\":\"";
    let rest = rest[encoded.len() + 1..].strip_prefix(ORIGIN).ok_or(TredioError::BadAssertion)?;
    let end = rest.iter().position(|&c| c == b'"').ok_or(TredioError::BadAssertion)?;
    let (origin, after) = (&rest[..end], &rest[end + 1..]);
    require!(!origin.contains(&b'\\'), TredioError::BadAssertion);
    if let Some(v) = after.strip_prefix(b",\"crossOrigin\":") {
        require!(v.starts_with(b"false"), TredioError::BadAssertion);
    } else {
        require!(after.first() == Some(&b'}') || after.first() == Some(&b','), TredioError::BadAssertion);
    }
    let authority = origin.strip_prefix(b"https://").or_else(|| origin.strip_prefix(b"http://")).ok_or(TredioError::BadAssertion)?;
    let host = match authority.iter().position(|&c| c == b':') {
        Some(i) => {
            let port = &authority[i + 1..];
            require!(!port.is_empty() && port.len() <= 5 && port.iter().all(u8::is_ascii_digit), TredioError::BadAssertion);
            &authority[..i]
        }
        None => authority,
    };
    require!(!host.is_empty() && host.iter().all(|&c| c.is_ascii_alphanumeric() || c == b'.' || c == b'-'), TredioError::BadAssertion);
    let ours = hash(host).to_bytes() == *rp_id_hash || host.strip_prefix(b"app.").is_some_and(|h| hash(h).to_bytes() == *rp_id_hash);
    require!(ours, TredioError::BadAssertion);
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


#[cfg(test)]
mod tests {
    use super::*;

    /// Captured from Chromium's virtual authenticator (user verified, flags 0x05) for relying party
    /// tredio.bid on a local app origin; the second carries the extra key Chrome adds at random.
    const CHROME: &str = r#"{"type":"webauthn.get","challenge":"AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE","origin":"http://app.tredio.bid:52169","crossOrigin":false}"#;
    const CHROME_EXTRA_KEY: &str = r#"{"type":"webauthn.get","challenge":"BAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQ","origin":"http://app.tredio.bid:52169","crossOrigin":false,"other_keys_can_be_added_here":"do not compare clientDataJSON against a template. See https://goo.gl/yabPex"}"#;

    fn rp() -> [u8; 32] {
        hash(b"tredio.bid").to_bytes()
    }

    fn json(challenge: &[u8; 32], origin: &str, tail: &str) -> Vec<u8> {
        let ch = String::from_utf8(b64url(challenge)).unwrap();
        format!(r#"{{"type":"webauthn.get","challenge":"{ch}","origin":"{origin}"{tail}}}"#).into_bytes()
    }

    #[test]
    fn real_chromium_client_data_passes() {
        check_client_data(CHROME.as_bytes(), &[1u8; 32], &rp()).unwrap();
        check_client_data(CHROME_EXTRA_KEY.as_bytes(), &[4u8; 32], &rp()).unwrap();
        assert!(check_client_data(CHROME.as_bytes(), &[2u8; 32], &rp()).is_err());
        assert!(check_client_data(CHROME.as_bytes(), &[1u8; 32], &hash(b"localhost").to_bytes()).is_err());
    }

    #[test]
    fn only_the_relying_party_and_its_app_host_may_ask() {
        let c = [7u8; 32];
        for ok in ["https://app.tredio.bid", "https://tredio.bid", "http://app.tredio.bid:3000"] {
            check_client_data(&json(&c, ok, r#","crossOrigin":false"#), &c, &rp()).unwrap();
            check_client_data(&json(&c, ok, ""), &c, &rp()).unwrap();
        }
        for bad in ["https://admin.tredio.bid", "https://signer-1.tredio.bid", "https://evil.example", "https://app.tredio.bid.evil.example", "https://app.tredio.bid:x", "ftp://app.tredio.bid", "https://app.tredio.bid/path", "https://app.tredio.bid\\"] {
            assert!(check_client_data(&json(&c, bad, ""), &c, &rp()).is_err(), "{bad}");
        }
    }

    #[test]
    fn cross_origin_frames_other_types_and_partial_challenges_are_refused() {
        let c = [9u8; 32];
        assert!(check_client_data(&json(&c, "https://app.tredio.bid", r#","crossOrigin":true"#), &c, &rp()).is_err());
        let create = String::from_utf8(json(&c, "https://app.tredio.bid", "")).unwrap().replace("webauthn.get", "webauthn.create");
        assert!(check_client_data(create.as_bytes(), &c, &rp()).is_err());
        // The challenge must be the whole value, not a prefix of a longer one.
        let longer = String::from_utf8(json(&c, "https://app.tredio.bid", "")).unwrap().replacen(r#"","origin""#, r#"AA","origin""#, 1);
        assert!(check_client_data(longer.as_bytes(), &c, &rp()).is_err());
        // A challenge field placed later cannot stand in for the first one.
        let moved = format!(r#"{{"type":"webauthn.get","challenge":"x","origin":"https://app.tredio.bid","challenge":"{}"}}"#, String::from_utf8(b64url(&c)).unwrap());
        assert!(check_client_data(moved.as_bytes(), &c, &rp()).is_err());
    }
}
