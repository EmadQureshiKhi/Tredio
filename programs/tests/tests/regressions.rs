//! Regressions for issues an external review found, each written as the attack it describes, which
//! must now fail, beside the honest path, which must still work.
use base64::Engine;
use p256::ecdsa::{signature::Signer as _, Signature, SigningKey};
use sha2::{Digest, Sha256};
use solana_instruction::Instruction;
use solana_signer::Signer;
use tredio::instructions::{Position, Series};
use tredio::state::{OwnerAction, TradingAccount};
use tredio_program_tests::kit::*;
use tredio_program_tests::oracle_kit::*;
use tredio_program_tests::series_kit::*;

/// A WebAuthn assertion over `challenge`, as a browser at `origin` makes it (user present and verified).
fn assertion(key: &SigningKey, challenge: &[u8; 32], origin: &str) -> (Vec<u8>, Vec<u8>, Vec<u8>) {
    assertion_with(key, challenge, origin, 0x05)
}

/// The same with the authenticator data's `flags` byte as given.
fn assertion_with(key: &SigningKey, challenge: &[u8; 32], origin: &str, flags: u8) -> (Vec<u8>, Vec<u8>, Vec<u8>) {
    let ch = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(challenge);
    let client_json = format!(r#"{{"type":"webauthn.get","challenge":"{ch}","origin":"{origin}","crossOrigin":false}}"#).into_bytes();
    let mut auth = rp_hash().to_vec();
    auth.push(flags);
    auth.extend(7u32.to_be_bytes());
    auth.extend(Sha256::digest(&client_json));
    let sig: Signature = key.sign(&auth);
    let sig = sig.normalize_s().unwrap_or(sig);
    (auth, client_json, sig.to_bytes().to_vec())
}

fn secp256r1_ix(passkey: &[u8; 33], sig: &[u8], msg_len: u16) -> Instruction {
    let mut d = vec![1u8, 0];
    for v in [16u16 + 33, u16::MAX, 16, u16::MAX, tredio::instructions::PASSKEY_AUTH_OFFSET, msg_len, 2] {
        d.extend(v.to_le_bytes());
    }
    d.extend(passkey);
    d.extend(sig);
    Instruction::new_with_bytes("Secp256r1SigVerify1111111111111111111111111".parse().unwrap(), &d, vec![])
}

/// A passkey's withdrawal names its destination, so whoever relays the signed request cannot send
/// the USDC anywhere else: neither by naming another token account for the same request, nor by
/// rewriting the request (its challenge would no longer match the passkey's signature).
#[test]
fn a_passkey_withdrawal_goes_only_where_the_passkey_said() {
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
    let friend = s.w.funded();
    s.fund(&friend, 100 * USDC);
    s.deposit(acct, &friend, 100 * USDC).ok();
    let owner_wallet = s.w.funded();
    s.drip(&owner_wallet, 1).ok();
    let owner_ata = ata(&owner_wallet.pubkey(), &s.mint);
    let attacker = s.w.funded();
    s.drip(&attacker, 1).ok();
    let attacker_ata = ata(&attacker.pubkey(), &s.mint);
    let call = |action: OwnerAction, auth: &[u8], json: &[u8], dest: solana_address::Address, signer: &solana_keypair::Keypair| {
        ix(
            tredio_id(),
            tredio::instruction::OwnerCallPasskey { auth: auth.to_vec(), client_json: json.to_vec(), action },
            vec![r(s.config), w(acct), rs(signer.pubkey()), r(ix_sysvar()), w(s.vault), w(dest), r(token_program())],
        )
    };

    // The owner signs "withdraw 100 USDC to my token account".
    let honest = OwnerAction::Withdraw { amount: 100 * USDC, destination: pk(&owner_ata) };
    let challenge = tredio::instructions::owner_challenge(&pk(&acct), 0, &honest).unwrap();
    let (auth, json, sig) = assertion(&key, &challenge, "http://localhost:3000");

    // A relayer keeps the request but names its own token account: refused.
    let stolen = call(honest.clone(), &auth, &json, attacker_ata, &attacker);
    s.w.send_by(&attacker.insecure_clone(), &[&attacker], vec![secp256r1_ix(&passkey, &sig, auth.len() as u16), stolen]).fails_with("WrongTokenAccount");
    // It rewrites the request to its own token account: the passkey never signed that challenge.
    let rewritten = OwnerAction::Withdraw { amount: 100 * USDC, destination: pk(&attacker_ata) };
    let forged = call(rewritten, &auth, &json, attacker_ata, &attacker);
    s.w.send_by(&attacker.insecure_clone(), &[&attacker], vec![secp256r1_ix(&passkey, &sig, auth.len() as u16), forged]).fails_with("WrongChallenge");
    assert_eq!(s.w.token_balance(&attacker_ata), 1);

    // Relayed by anyone as signed, the USDC lands where the owner said.
    let relayed = call(honest, &auth, &json, owner_ata, &attacker);
    s.w.send_by(&attacker.insecure_clone(), &[&attacker], vec![secp256r1_ix(&passkey, &sig, auth.len() as u16), relayed]).ok();
    assert_eq!(s.w.token_balance(&owner_ata), 1 + 100 * USDC);
    let a: TradingAccount = s.w.account(&acct);
    assert_eq!(a.usdc, 0);
}

/// Up and Down tokens taken out to a wallet come back and redeem after the series settled, even
/// once anyone (the keeper, routinely) closed the empty position.
#[test]
fn wallet_held_winning_tokens_redeem_after_their_position_was_closed() {
    let mut o = Oracle::new();
    o.list(&[0, 1, 2], 0, 1, "jensen-huang", 40_000_000).ok();
    let (_, series) = open_series(&mut o, 0, 1, 86_400);
    let (wallet, session, acct) = trader(&mut o, 50 * USDC, 50 * USDC);
    mint(&mut o, series, 1, acct, &session, 5 * USDC).ok();
    let up = pda(&[b"up", &sid(1)], &tredio_id());
    let down = pda(&[b"down", &sid(1)], &tredio_id());
    let payer = o.s.w.payer.pubkey();
    let mut atas = vec![];
    for m in [up, down] {
        let a = ata(&wallet.pubkey(), &m);
        o.s.w
            .send(&[], vec![Instruction::new_with_bytes(ata_program(), &[1], vec![ws(payer), w(a), r(wallet.pubkey()), r(m), r(system()), r(token_program())])])
            .ok();
        atas.push(a);
    }
    for (m, a) in [(up, atas[0]), (down, atas[1])] {
        let metas = vec![r(o.s.config), r(series), w(m), r(acct), w(position_of(&acct, 1)), w(a), rs(wallet.pubkey()), r(token_program())];
        o.s.w.send(&[&wallet], vec![ix(tredio_id(), tredio::instruction::WithdrawOutcome { amount: 5 * USDC }, metas)]).ok();
    }
    let p: Position = o.s.w.account(&position_of(&acct, 1));
    assert_eq!((p.up, p.down), (0, 0));

    // The series settles Up, and a stranger closes the empty position.
    o.at(NOW + 86_400 + 60);
    o.submit(&[0, 1, 2], o.report(1, NOW + 86_400 + 55, &[(0, 1, 46_000_000)])).ok();
    settle(&mut o, series).ok();
    let stranger = o.s.w.funded();
    o.s.w
        .send_by(
            &stranger.insecure_clone(),
            &[&stranger],
            vec![ix(tredio_id(), tredio::instruction::ClosePosition {}, vec![r(series), w(position_of(&acct, 1)), w(payer)])],
        )
        .ok();
    assert!(o.s.w.svm.get_account(&position_of(&acct, 1)).map(|a| a.lamports == 0 || a.data.is_empty()).unwrap_or(true), "position closed");

    // The winning Up tokens come back (the position is opened again) and redeem for 1 USDC each.
    let before: TradingAccount = o.s.w.account(&acct);
    o.s.w.send(&[&wallet], vec![deposit_outcome_ix(series, 1, up, acct, atas[0], &wallet.pubkey(), &payer, 5 * USDC)]).ok();
    let p: Position = o.s.w.account(&position_of(&acct, 1));
    assert_eq!((p.up, p.down, p.account), (5 * USDC, 0, acct));
    o.s.w.send(&[&session], vec![ix(tredio_id(), tredio::instruction::RedeemWinnings { up: 5 * USDC, down: 0 }, redeem_metas(series, 1, acct, &session))]).ok();
    let after: TradingAccount = o.s.w.account(&acct);
    assert_eq!(after.usdc - before.usdc, 5 * USDC);
    let s: Series = o.s.w.account(&series);
    assert_eq!(s.up_supply, 0, "every winning token redeemed");
    assert_eq!(o.s.w.token_balance(&atas[0]), 0);
}

/// A passkey request needs user verification (Face ID, a fingerprint or a PIN), not only a tap, and
/// must come from the app's own origin.
#[test]
fn a_passkey_request_needs_user_verification_from_the_apps_origin() {
    use tredio::state::SessionGrant;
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
    let session = solana_keypair::Keypair::new();
    let grant = OwnerAction::GrantSession(SessionGrant { session: pk(&session.pubkey()), expires: NOW + 86_400, allowed: 1, daily_cap: USDC });
    let challenge = tredio::instructions::owner_challenge(&pk(&acct), 0, &grant).unwrap();
    let relayer = s.w.funded();
    let mut send = |auth: Vec<u8>, json: Vec<u8>, sig: Vec<u8>| {
        let call = ix(
            tredio_id(),
            tredio::instruction::OwnerCallPasskey { auth: auth.clone(), client_json: json, action: grant.clone() },
            vec![r(s.config), w(acct), rs(relayer.pubkey()), r(ix_sysvar()), none(), none(), none()],
        );
        s.w.send_by(&relayer.insecure_clone(), &[&relayer], vec![secp256r1_ix(&passkey, &sig, auth.len() as u16), call])
    };
    let (auth, json, sig) = assertion_with(&key, &challenge, "http://localhost:3000", 0x01);
    send(auth, json, sig).fails_with("BadAssertion");
    let (auth, json, sig) = assertion(&key, &challenge, "https://evil.example");
    send(auth, json, sig).fails_with("BadAssertion");
    let (auth, json, sig) = assertion(&key, &challenge, "http://localhost:3000");
    send(auth, json, sig).ok();
    let a: TradingAccount = s.w.account(&acct);
    assert_eq!(a.sessions[0].key, pk(&session.pubkey()));
}
