//! Signature checks reached through another program's CPI (finding of the independent review of
//! 2026-12-04). The instructions sysvar holds only the transaction's own instructions, so under CPI
//! the "current instruction" is the caller's: a pass-through program carrying bytes someone really
//! signed at offset 12, and forwarding different bytes, had those signatures counted for bytes nobody
//! signed. Reports, listings and passkey requests now run only as the transaction's own instruction
//! (auth.rs `this_instruction`), and compare the signed bytes with the bytes they use.
use anchor_lang::InstructionData;
use base64::Engine;
use ed25519_dalek::SigningKey as EdKey;
use p256::ecdsa::{signature::Signer as _, Signature, SigningKey};
use sha2::{Digest, Sha256};
use solana_address::Address;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_signer::Signer;
use tredio::state::{action, OwnerAction, SessionGrant, TradingAccount};
use tredio_program_tests::kit::*;
use tredio_program_tests::oracle_kit::*;

fn proxy_id() -> Address {
    Address::new_from_array([9u8; 32])
}

/// The pass-through fixture (programs/tests/cpi-proxy), built with the programs into target/deploy.
fn load_proxy(w: &mut World) {
    let path = format!("{}/../target/deploy/cpi_proxy.so", env!("CARGO_MANIFEST_DIR"));
    w.svm.add_program_from_file(proxy_id(), path).unwrap();
}

/// [u32 len][8 bytes][signed bytes][forwarded instruction data]; accounts: target, then the CPI's.
fn proxy_ix(signed: &[u8], forwarded: Vec<u8>, metas: Vec<AccountMeta>) -> Instruction {
    let mut d = (signed.len() as u32).to_le_bytes().to_vec();
    d.extend([0u8; 8]);
    d.extend(signed);
    d.extend(forwarded);
    let mut accounts = vec![r(tredio_id())];
    accounts.extend(metas);
    Instruction::new_with_bytes(proxy_id(), &d, accounts)
}

#[test]
fn a_report_nobody_signed_is_refused_through_cpi() {
    let mut o = Oracle::new();
    load_proxy(&mut o.s.w);
    o.list(&[0, 1, 2], 0, 1, "judge-trend", 40_000_000).ok();
    let t = o.now() + 10;
    o.at(t);
    // A real report, signed by three of five signers and recorded: run 1, index 41.
    let real = o.report(1, t - 1, &[(0, 1, 41_000_000)]);
    let keys: Vec<&EdKey> = [0usize, 1, 2].iter().map(|&i| &o.keys[i]).collect();
    let public_sigs = sigs(&keys, &real, 2);
    let sub = ix(tredio_id(), tredio::instruction::SubmitReport { report: real.clone() }, vec![r(o.s.config), w(o.registry), r(ix_sysvar())]);
    o.s.w.send(&[], vec![public_sigs.clone(), sub]).ok();
    assert_eq!(o.slot(0).index, 41_000_000);

    // The attacker copies that transaction's precompile instruction byte for byte and sends a report
    // no signer ever saw (run 2, index 60) through the pass-through program.
    o.at(t + 30);
    let forged = o.report(2, t + 25, &[(0, 1, 60_000_000)]);
    assert_eq!(forged.len(), real.len());
    let data = tredio::instruction::SubmitReport { report: forged }.data();
    o.s.w.send(&[], vec![public_sigs.clone(), proxy_ix(&real, data, vec![r(o.s.config), w(o.registry), r(ix_sysvar())])]).fails_with("NotTopLevel");
    assert_eq!(o.slot(0).index, 41_000_000, "the forged index never reaches the registry");
}

fn assertion(key: &SigningKey, challenge: &[u8; 32]) -> (Vec<u8>, Vec<u8>, Vec<u8>) {
    let json = client_json(challenge);
    let auth = authenticator_data(&json);
    let sig: Signature = key.sign(&auth);
    let sig = sig.normalize_s().unwrap_or(sig);
    (auth, json, sig.to_bytes().to_vec())
}

fn client_json(challenge: &[u8; 32]) -> Vec<u8> {
    let ch = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(challenge);
    format!(r#"{{"type":"webauthn.get","challenge":"{ch}","origin":"http://localhost:3000","crossOrigin":false}}"#).into_bytes()
}

fn authenticator_data(json: &[u8]) -> Vec<u8> {
    let mut auth = rp_hash().to_vec();
    auth.push(0x05);
    auth.extend(7u32.to_be_bytes());
    auth.extend(Sha256::digest(json));
    auth
}

fn r1_ix(passkey: &[u8; 33], sig: &[u8], msg_len: u16) -> Instruction {
    let mut d = vec![1u8, 0];
    for v in [16u16 + 33, u16::MAX, 16, u16::MAX, tredio::instructions::PASSKEY_AUTH_OFFSET, msg_len, 2] {
        d.extend(v.to_le_bytes());
    }
    d.extend(passkey);
    d.extend(sig);
    Instruction::new_with_bytes("Secp256r1SigVerify1111111111111111111111111".parse().unwrap(), &d, vec![])
}

#[test]
fn a_passkey_account_cannot_be_emptied_with_an_old_signature_through_cpi() {
    let mut s = Setup::new();
    load_proxy(&mut s.w);
    // The victim: a passkey account holding 100 USDC.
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
    let friend = s.w.funded();
    s.fund(&friend, 100 * USDC);
    s.deposit(acct, &friend, 100 * USDC).ok();

    // The victim's one real request, as at sign-up: grant its device a session (public on chain).
    let session = Keypair::new();
    let grant = OwnerAction::GrantSession(SessionGrant {
        session: pk(&session.pubkey()),
        expires: NOW + 86_400,
        allowed: 1 << action::PLACE_ORDER,
        daily_cap: 25 * USDC,
    });
    let (auth, json, sig) = assertion(&key, &tredio::instructions::owner_challenge(&pk(&acct), 0, &grant).unwrap());
    let victim_r1 = r1_ix(&passkey, &sig, auth.len() as u16);
    s.w.send(
        &[],
        vec![
            victim_r1.clone(),
            ix(
                tredio_id(),
                tredio::instruction::OwnerCallPasskey { auth: auth.clone(), client_json: json, action: grant },
                vec![r(s.config), w(acct), rs(payer.pubkey()), r(ix_sysvar()), none(), none(), none()],
            ),
        ],
    )
    .ok();
    assert_eq!(s.w.account::<TradingAccount>(&acct).usdc, 100 * USDC);

    // The attacker: no passkey, only that public transaction. It copies the victim's precompile
    // instruction as it was, puts the victim's old signed bytes at offset 12 of its own top-level
    // instruction, and forwards a withdrawal of everything to its own token account, with an
    // assertion it made up (no signature over it exists).
    let thief = s.w.funded();
    s.drip(&thief, 1).ok();
    let dest = ata(&thief.pubkey(), &s.mint);
    let steal = OwnerAction::Withdraw { amount: 100 * USDC, destination: pk(&dest) };
    let fake_json = client_json(&tredio::instructions::owner_challenge(&pk(&acct), 1, &steal).unwrap());
    let fake_auth = authenticator_data(&fake_json);
    assert_eq!(fake_auth.len(), auth.len());
    let data = tredio::instruction::OwnerCallPasskey { auth: fake_auth, client_json: fake_json, action: steal }.data();
    let metas = vec![r(s.config), w(acct), rs(thief.pubkey()), r(ix_sysvar()), w(s.vault), w(dest), r(token_program())];
    s.w.send_by(&thief.insecure_clone(), &[&thief], vec![victim_r1, proxy_ix(&auth, data, metas)]).fails_with("NotTopLevel");
    let after: TradingAccount = s.w.account(&acct);
    assert_eq!(after.usdc, 100 * USDC, "the victim keeps everything");
    assert_eq!(s.w.token_balance(&dest), 1);
}
