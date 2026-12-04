//! Trading accounts: opening, sponsorship tickets, sessions, deposits, withdrawals and passkeys.
use solana_keypair::Keypair;
use solana_signer::Signer;
use tredio::state::{action, OwnerAction, SessionGrant, TradingAccount};
use tredio_program_tests::kit::*;

fn owner_call(
    s: &Setup,
    acct: solana_address::Address,
    signer: &Keypair,
    action: OwnerAction,
    dest: Option<solana_address::Address>,
) -> solana_instruction::Instruction {
    let (v, d, t) = match dest {
        Some(d) => (w(s.vault), w(d), r(token_program())),
        None => (none(), none(), none()),
    };
    ix(tredio_id(), tredio::instruction::OwnerCall { action }, vec![r(s.config), w(acct), rs(signer.pubkey()), r(ix_sysvar()), v, d, t])
}

fn grant(session: &Keypair, cap: u64, allowed: u32) -> OwnerAction {
    OwnerAction::GrantSession(SessionGrant { session: pk(&session.pubkey()), expires: NOW + 7 * 86_400, allowed, daily_cap: cap })
}

#[test]
fn sponsored_opening_needs_a_ticket() {
    let mut s = Setup::new();
    let wallet = Keypair::new(); // no SOL at all
    let acct = Setup::account_of(&wallet.pubkey());
    let sponsor = s.sponsor.insecure_clone();
    let open = |expires: i64| {
        ix(
            tredio_id(),
            tredio::instruction::OpenWalletAccount { ticket_expires: expires },
            vec![r(s.config), w(acct), rs(wallet.pubkey()), ws(sponsor.pubkey()), r(ix_sysvar()), r(system())],
        )
    };

    // No ticket: refused.
    s.w.send_by(&sponsor, &[&wallet], vec![open(NOW + 600)]).fails_with("MissingSignature");
    // A ticket for another wallet: refused.
    let other = tredio::instructions::ticket_message(&Keypair::new().pubkey().to_bytes(), NOW + 600);
    s.w.send_by(&sponsor, &[&wallet], vec![s.ticket_ix(&other), open(NOW + 600)]).fails_with("WrongMessage");
    // An expired ticket: refused.
    let old = tredio::instructions::ticket_message(&wallet.pubkey().to_bytes(), NOW - 1);
    s.w.send_by(&sponsor, &[&wallet], vec![s.ticket_ix(&old), open(NOW - 1)]).fails_with("TicketExpired");
    // A ticket signed by another key: refused.
    let good = tredio::instructions::ticket_message(&wallet.pubkey().to_bytes(), NOW + 600);
    let forged = ed25519_ix(&ed25519_dalek::SigningKey::generate(&mut rand::rngs::OsRng), &good);
    s.w.send_by(&sponsor, &[&wallet], vec![forged, open(NOW + 600)]).fails_with("WrongSigner");
    // The backend's ticket: the sponsor pays, the wallet holds no SOL.
    let sent = s.w.send_by(&sponsor, &[&wallet], vec![s.ticket_ix(&good), open(NOW + 600)]);
    sent.ok();
    println!("sponsored opening: {} CU, {} bytes", sent.cu, sent.bytes);
    let a: TradingAccount = s.w.account(&acct);
    assert_eq!(a.wallet, pk(&wallet.pubkey()));
    assert_eq!(a.rent_payer, pk(&sponsor.pubkey()));
    assert_eq!(s.w.svm.get_balance(&wallet.pubkey()).unwrap_or(0), 0);
}

#[test]
fn self_paid_opening_needs_no_ticket() {
    let mut s = Setup::new();
    let wallet = s.w.funded();
    let acct = s.open(&wallet);
    let a: TradingAccount = s.w.account(&acct);
    assert_eq!(a.rent_payer, pk(&wallet.pubkey()));
}

#[test]
fn deposit_session_and_withdraw() {
    let mut s = Setup::new();
    let wallet = s.w.funded();
    let acct = s.open(&wallet);
    s.drip(&wallet, 500 * USDC).ok();
    s.deposit(acct, &wallet, 300 * USDC).ok();
    let a: TradingAccount = s.w.account(&acct);
    assert_eq!(a.usdc, 300 * USDC);
    assert_eq!(s.w.token_balance(&s.vault), 300 * USDC);

    // The wallet grants a session; the session key cannot withdraw, revoke or re-grant.
    let session = Keypair::new();
    s.w.send(&[&wallet], vec![owner_call(&s, acct, &wallet, grant(&session, 50 * USDC, action::ALL), None)]).ok();
    s.drip(&session, USDC).ok();
    let dest = ata(&session.pubkey(), &s.mint);
    s.w.send(&[&session], vec![owner_call(&s, acct, &session, OwnerAction::Withdraw { amount: 1, destination: pk(&dest) }, Some(dest))])
        .fails_with("NotAuthorized");
    s.w.send(&[&session], vec![owner_call(&s, acct, &session, grant(&session, u64::MAX, action::ALL), None)]).fails_with("NotAuthorized");
    s.w.send(&[&session], vec![owner_call(&s, acct, &session, OwnerAction::RevokeSession { session: pk(&session.pubkey()) }, None)])
        .fails_with("NotAuthorized");

    // Out-of-bounds grants are refused.
    let too_long = OwnerAction::GrantSession(SessionGrant { session: pk(&session.pubkey()), expires: NOW + 31 * 86_400, allowed: 1, daily_cap: 1 });
    s.w.send(&[&wallet], vec![owner_call(&s, acct, &wallet, too_long, None)]).fails_with("BadGrant");
    let bad_bits = OwnerAction::GrantSession(SessionGrant { session: pk(&session.pubkey()), expires: NOW + 600, allowed: 1 << 20, daily_cap: 1 });
    s.w.send(&[&wallet], vec![owner_call(&s, acct, &wallet, bad_bits, None)]).fails_with("BadGrant");

    // The owner withdraws to their own token account; more than the balance fails.
    let wallet_ata = ata(&wallet.pubkey(), &s.mint);
    s.w.send(&[&wallet], vec![owner_call(&s, acct, &wallet, OwnerAction::Withdraw { amount: 301 * USDC, destination: pk(&wallet_ata) }, Some(wallet_ata))])
        .fails_with("InsufficientFunds");
    s.w.send(&[&wallet], vec![owner_call(&s, acct, &wallet, OwnerAction::Withdraw { amount: 100 * USDC, destination: pk(&wallet_ata) }, Some(wallet_ata))])
        .ok();
    let a: TradingAccount = s.w.account(&acct);
    assert_eq!(a.usdc, 200 * USDC);
    assert_eq!(s.w.token_balance(&wallet_ata), 300 * USDC);
    assert_eq!(s.w.token_balance(&s.vault), 200 * USDC);

    s.w.send(&[&wallet], vec![owner_call(&s, acct, &wallet, OwnerAction::RevokeSession { session: pk(&session.pubkey()) }, None)]).ok();
    let a: TradingAccount = s.w.account(&acct);
    assert!(a.sessions.iter().all(|x| x.key == anchor_lang::prelude::Pubkey::default()));
}

#[test]
fn faucet_daily_limit() {
    let mut s = Setup::new();
    let wallet = s.w.funded();
    s.drip(&wallet, 600 * USDC).ok();
    s.drip(&wallet, 400 * USDC).ok();
    s.drip(&wallet, 1).fails_with("DailyLimit");
    s.w.set_time(NOW + 86_400);
    s.drip(&wallet, 1_000 * USDC).ok();
    assert_eq!(s.w.token_balance(&ata(&wallet.pubkey(), &s.mint)), 2_000 * USDC);
}

#[test]
fn sessions_coexist_with_their_own_limits() {
    let mut s = Setup::new();
    let wallet = s.w.funded();
    let acct = s.open(&wallet);
    let keys: Vec<Keypair> = (0..5).map(|_| Keypair::new()).collect();
    for (i, k) in keys.iter().take(4).enumerate() {
        s.w.send(&[&wallet], vec![owner_call(&s, acct, &wallet, grant(k, (i as u64 + 1) * USDC, action::ALL), None)]).ok();
    }
    // A fifth needs a slot: refused until one is revoked.
    s.w.send(&[&wallet], vec![owner_call(&s, acct, &wallet, grant(&keys[4], USDC, action::ALL), None)]).fails_with("SessionsFull");
    s.w.send(&[&wallet], vec![owner_call(&s, acct, &wallet, OwnerAction::RevokeSession { session: pk(&keys[1].pubkey()) }, None)]).ok();
    s.w.send(&[&wallet], vec![owner_call(&s, acct, &wallet, grant(&keys[4], USDC, action::ALL), None)]).ok();
    // Renewing the same key replaces its slot instead of taking another.
    s.w.send(&[&wallet], vec![owner_call(&s, acct, &wallet, grant(&keys[0], 9 * USDC, action::ALL), None)]).ok();
    let a: TradingAccount = s.w.account(&acct);
    let caps: Vec<u64> = a.sessions.iter().map(|x| x.daily_cap).collect();
    assert_eq!(caps, vec![9 * USDC, USDC, 3 * USDC, 4 * USDC], "the fifth key took the revoked second slot");
}

#[test]
fn only_the_upgrade_authority_initialises() {
    let mut w = World::new();
    let stranger = w.funded();
    let faucet = pda(&[b"faucet"], &faucet_id());
    let mint = pda(&[b"usdc"], &faucet_id());
    let take_faucet = ix(
        faucet_id(),
        tredio_faucet::instruction::Initialize {},
        vec![w_(faucet), w_(mint), ws(stranger.pubkey()), r(faucet_id()), r(program_data(&faucet_id())), r(token_program()), r(system())],
    );
    w.send_by(&stranger, &[&stranger], vec![take_faucet]).fails_with("NotUpgradeAuthority");
    let args = tredio::instructions::ConfigUpdate {
        treasury: pk(&stranger.pubkey()),
        sponsor: pk(&stranger.pubkey()),
        ticket_signer: pk(&stranger.pubkey()),
        rp_id_hash: [0; 32],
        paused: 0,
        test_window: 600,
        taker_fee_bps: 30,
    };
    let (config, vault) = (pda(&[b"config"], &tredio_id()), pda(&[b"vault"], &tredio_id()));
    // The real authority creates the mint first, so only the authority check can refuse the stranger.
    let payer = w.payer.insecure_clone();
    w.send(
        &[],
        vec![ix(
            faucet_id(),
            tredio_faucet::instruction::Initialize {},
            vec![w_(faucet), w_(mint), ws(payer.pubkey()), r(faucet_id()), r(program_data(&faucet_id())), r(token_program()), r(system())],
        )],
    )
    .ok();
    let take_config = ix(
        tredio_id(),
        tredio::instruction::Initialize { args },
        vec![w_(config), r(mint), w_(vault), ws(stranger.pubkey()), r(tredio_id()), r(program_data(&tredio_id())), r(token_program()), r(system())],
    );
    w.send_by(&stranger, &[&stranger], vec![take_config]).fails_with("NotAdmin");
    // A program-data account of another program does not pass either.
    let args = tredio::instructions::ConfigUpdate {
        treasury: pk(&payer.pubkey()),
        sponsor: pk(&payer.pubkey()),
        ticket_signer: pk(&payer.pubkey()),
        rp_id_hash: [0; 32],
        paused: 0,
        test_window: 600,
        taker_fee_bps: 30,
    };
    let wrong = ix(
        tredio_id(),
        tredio::instruction::Initialize { args },
        vec![w_(config), r(mint), w_(vault), ws(payer.pubkey()), r(tredio_id()), r(program_data(&faucet_id())), r(token_program()), r(system())],
    );
    w.send(&[], vec![wrong]).fails_with("NotAdmin");
}
