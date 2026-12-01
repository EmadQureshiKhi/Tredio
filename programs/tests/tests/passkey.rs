//! Passkey-owned accounts: owner requests signed by a P-256 passkey through the secp256r1
//! precompile, in the WebAuthn format a browser produces.
use base64::Engine;
use p256::ecdsa::{signature::Signer as _, Signature, SigningKey};
use p256::elliptic_curve::bigint::Encoding;
use p256::elliptic_curve::Curve;
use sha2::{Digest, Sha256};
use solana_instruction::Instruction;
use solana_keypair::Keypair;
use solana_signer::Signer;
use tredio::state::{action, OwnerAction, SessionGrant, TradingAccount};
use tredio_program_tests::kit::*;

fn assertion(key: &SigningKey, challenge: &[u8; 32], high_s: bool) -> (Vec<u8>, Vec<u8>, Vec<u8>) {
    let ch = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(challenge);
    let client_json = format!(r#"{{"type":"webauthn.get","challenge":"{ch}","origin":"http://localhost:3000","crossOrigin":false}}"#).into_bytes();
    let mut auth = rp_hash().to_vec();
    auth.push(0x05);
    auth.extend(7u32.to_be_bytes());
    auth.extend(Sha256::digest(&client_json));
    let sig: Signature = key.sign(&auth);
    let sig = sig.normalize_s().unwrap_or(sig);
    let mut raw = sig.to_bytes().to_vec();
    if high_s {
        let s = p256::elliptic_curve::bigint::U256::from_be_slice(&raw[32..]);
        raw[32..].copy_from_slice(&p256::NistP256::ORDER.wrapping_sub(&s).to_be_bytes());
    }
    (auth, client_json, raw)
}

fn r1_ix(passkey: &[u8; 33], sig: &[u8], msg_len: u16) -> Instruction {
    let mut d = vec![1u8, 0];
    // The message is `auth`, read in place from the next instruction (index 2: after the compute budget and this one).
    for v in [16u16 + 33, u16::MAX, 16, u16::MAX, tredio::instructions::PASSKEY_AUTH_OFFSET, msg_len, 2] {
        d.extend(v.to_le_bytes());
    }
    d.extend(passkey);
    d.extend(sig);
    Instruction::new_with_bytes("Secp256r1SigVerify1111111111111111111111111".parse().unwrap(), &d, vec![])
}

#[test]
fn passkey_owner_requests() {
    let mut s = Setup::new();
    let key = SigningKey::random(&mut rand::rngs::OsRng);
    let passkey: [u8; 33] = key.verifying_key().to_encoded_point(true).as_bytes().try_into().unwrap();
    let acct = pda(&[b"acct", Sha256::digest(passkey).as_slice()], &tredio_id());
    let payer = s.w.payer.insecure_clone();
    s.w.send(
        &[],
        vec![ix(
            tredio_id(),
            tredio::instruction::OpenPasskeyAccount { passkey, owner_seed: Sha256::digest(passkey).into(), ticket_expires: 0 },
            vec![r(s.config), w(acct), ws(payer.pubkey()), r(ix_sysvar()), r(system())],
        )],
    )
    .ok();

    let session = Keypair::new();
    let action = OwnerAction::GrantSession(SessionGrant {
        session: pk(&session.pubkey()),
        expires: NOW + 86_400,
        allowed: 1 << action::PLACE_ORDER,
        daily_cap: 25 * USDC,
    });
    let call = |auth: Vec<u8>, json: Vec<u8>, act: OwnerAction| {
        ix(
            tredio_id(),
            tredio::instruction::OwnerCallPasskey { auth, client_json: json, action: act },
            vec![r(s.config), w(acct), rs(payer.pubkey()), r(ix_sysvar()), none(), none(), none()],
        )
    };
    let challenge = tredio::instructions::owner_challenge(&pk(&acct), 0, &action).unwrap();
    let (auth, json, sig) = assertion(&key, &challenge, false);
    let sent = s.w.send(&[], vec![r1_ix(&passkey, &sig, auth.len() as u16), call(auth.clone(), json.clone(), action.clone())]);
    sent.ok();
    println!("passkey owner request: {} CU, {} bytes", sent.cu, sent.bytes);
    let a: TradingAccount = s.w.account(&acct);
    assert_eq!((a.sessions[0].key, a.nonce, a.sessions[0].daily_cap), (pk(&session.pubkey()), 1, 25 * USDC));

    // The same signature again: the nonce moved on, so the challenge differs.
    s.w.send(&[], vec![r1_ix(&passkey, &sig, auth.len() as u16), call(auth, json, action.clone())]).fails_with("WrongChallenge");
    // A signature over one request used for another (a bigger cap).
    let bigger = OwnerAction::GrantSession(SessionGrant { session: pk(&session.pubkey()), expires: NOW + 86_400, allowed: action::ALL, daily_cap: u64::MAX });
    let (auth, json, sig) = assertion(&key, &tredio::instructions::owner_challenge(&pk(&acct), 1, &action).unwrap(), false);
    s.w.send(&[], vec![r1_ix(&passkey, &sig, auth.len() as u16), call(auth, json, bigger)]).fails_with("WrongChallenge");
    // A high-S signature is refused by the precompile (clients normalise S).
    let (auth, json, sig) = assertion(&key, &tredio::instructions::owner_challenge(&pk(&acct), 1, &action).unwrap(), true);
    assert!(s.w.send(&[], vec![r1_ix(&passkey, &sig, auth.len() as u16), call(auth, json, action.clone())]).err.is_some());
    // Another passkey cannot act on this account.
    let other = SigningKey::random(&mut rand::rngs::OsRng);
    let opk: [u8; 33] = other.verifying_key().to_encoded_point(true).as_bytes().try_into().unwrap();
    let (auth, json, sig) = assertion(&other, &tredio::instructions::owner_challenge(&pk(&acct), 1, &action).unwrap(), false);
    s.w.send(&[], vec![r1_ix(&opk, &sig, auth.len() as u16), call(auth, json, action.clone())]).fails_with("WrongSigner");
    // No assertion at all.
    s.w.send(&[], vec![call(vec![0; 80], b"{}".to_vec(), action)]).fails_with("MissingSignature");
}
