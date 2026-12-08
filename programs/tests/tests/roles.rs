//! The operator role (labels, pausing without resuming) and the first-layout account upgrade.
use anchor_lang::Discriminator;
use solana_account::Account;
use solana_address::Address;
use solana_keypair::Keypair;
use solana_signer::Signer;
use tredio::state::{action, Config, Operator, OwnerAction, SessionGrant, TradingAccount};
use tredio_program_tests::kit::*;

fn operator_pda() -> Address {
    pda(&[b"operator"], &tredio_id())
}

fn set_operator(s: &mut Setup, by: &Keypair, key: &Address) -> Sent {
    let payer = s.w.payer.insecure_clone();
    s.w.send(
        &[by],
        vec![ix(
            tredio_id(),
            tredio::instruction::SetOperator { key: pk(key) },
            vec![r(s.config), w(operator_pda()), rs(by.pubkey()), ws(payer.pubkey()), r(system())],
        )],
    )
}

fn set_label(s: &mut Setup, by: &Keypair, acct: Address, label: u8) -> Sent {
    s.w.send(&[by], vec![ix(tredio_id(), tredio::instruction::SetLabel { label }, vec![r(s.config), r(operator_pda()), w(acct), rs(by.pubkey())])])
}

fn set_paused(s: &mut Setup, by: &Keypair, paused: u32) -> Sent {
    s.w.send(&[by], vec![ix(tredio_id(), tredio::instruction::SetPaused { paused }, vec![w(s.config), r(operator_pda()), rs(by.pubkey())])])
}

#[test]
fn the_operator_labels_and_pauses_and_only_the_admin_resumes() {
    let mut s = Setup::new();
    let admin = s.w.payer.insecure_clone();
    let operator = s.w.funded();
    let stranger = s.w.funded();
    let wallet = s.w.funded();
    let acct = s.open(&wallet);

    // Only the admin names the operator.
    set_operator(&mut s, &stranger, &stranger.pubkey()).fails_with("NotAdmin");
    set_operator(&mut s, &admin, &Address::default()).fails_with("ZeroAddress");
    set_operator(&mut s, &admin, &operator.pubkey()).ok();
    let o: Operator = s.w.account(&operator_pda());
    assert_eq!(o.key, pk(&operator.pubkey()));

    // The operator and the admin label; nobody else does.
    set_label(&mut s, &stranger, acct, 2).fails_with("NotAdmin");
    set_label(&mut s, &operator, acct, 2).ok();
    assert_eq!(s.w.account::<TradingAccount>(&acct).label, 2);
    set_label(&mut s, &admin, acct, 0).ok();
    assert_eq!(s.w.account::<TradingAccount>(&acct).label, 0);

    // The operator pauses areas and adds more, but cannot resume any; the admin can.
    set_paused(&mut s, &stranger, 8).fails_with("NotAdmin");
    set_paused(&mut s, &operator, 8).ok();
    assert_eq!(s.w.account::<Config>(&s.config).paused, 8);
    set_paused(&mut s, &operator, 8 | 2).ok();
    set_paused(&mut s, &operator, 2).fails_with("ResumeNeedsAdmin");
    set_paused(&mut s, &operator, 0).fails_with("ResumeNeedsAdmin");
    assert_eq!(s.w.account::<Config>(&s.config).paused, 10);
    set_paused(&mut s, &admin, 0).ok();
    assert_eq!(s.w.account::<Config>(&s.config).paused, 0);
    // The operator never touches oracle reports (bit 16): holding them back past a series' expiry would void it.
    set_paused(&mut s, &operator, 16).fails_with("ReportsPauseNeedsAdmin");
    set_paused(&mut s, &operator, 16 | 8).fails_with("ReportsPauseNeedsAdmin");
    set_paused(&mut s, &admin, 16).ok();
    set_paused(&mut s, &operator, 16 | 8).ok();
    set_paused(&mut s, &operator, 8).fails_with("ResumeNeedsAdmin");
    set_paused(&mut s, &admin, 0).ok();

    // A new operator replaces the old one.
    let next = s.w.funded();
    set_operator(&mut s, &admin, &next.pubkey()).ok();
    set_label(&mut s, &operator, acct, 2).fails_with("NotAdmin");
    set_label(&mut s, &next, acct, 2).ok();
}

/// A first-layout (209-byte) trading account: one session in place of today's four.
#[allow(clippy::too_many_arguments)]
fn first_layout(
    kind: u8,
    label: u8,
    wallet: &Address,
    rent_payer: &Address,
    nonce: u64,
    usdc: u64,
    session: &Address,
    expires: i64,
    cap: u64,
    perp_seq: u64,
    bump: u8,
) -> Vec<u8> {
    let mut d = Vec::with_capacity(209);
    d.extend_from_slice(TradingAccount::DISCRIMINATOR);
    d.push(kind);
    d.push(label);
    d.extend_from_slice(wallet.as_ref());
    d.extend_from_slice(&[0u8; 33]);
    d.extend_from_slice(rent_payer.as_ref());
    d.extend_from_slice(&nonce.to_le_bytes());
    d.extend_from_slice(&usdc.to_le_bytes());
    d.extend_from_slice(session.as_ref());
    d.extend_from_slice(&expires.to_le_bytes());
    d.extend_from_slice(&action::ALL.to_le_bytes());
    d.extend_from_slice(&cap.to_le_bytes());
    d.extend_from_slice(&7u64.to_le_bytes()); // spent
    d.extend_from_slice(&(NOW / 86_400).to_le_bytes()); // day
    d.extend_from_slice(&(NOW - 86_400).to_le_bytes()); // created_at
    d.extend_from_slice(&perp_seq.to_le_bytes());
    d.push(0); // open_perps
    d.push(bump);
    assert_eq!(d.len(), 209);
    d
}

fn upgrade(s: &mut Setup, acct: Address, payer: &Keypair) -> Sent {
    s.w.send(&[payer], vec![ix(tredio_id(), tredio::instruction::UpgradeAccount {}, vec![w(acct), ws(payer.pubkey()), r(system())])])
}

#[test]
fn a_first_layout_account_is_upgraded_in_place_and_its_owner_withdraws() {
    let mut s = Setup::new();
    let wallet = s.w.funded();
    let session = Keypair::new();
    let (acct, bump) = Address::find_program_address(&[b"acct", wallet.pubkey().as_ref()], &tredio_id());
    let data = first_layout(0, 1, &wallet.pubkey(), &wallet.pubkey(), 3, 25 * USDC, &session.pubkey(), NOW + 86_400, 50 * USDC, 4, bump);
    let lamports = s.w.svm.minimum_balance_for_rent_exemption(209);
    s.w.svm.set_account(acct, Account { lamports, data, owner: tredio_id(), executable: false, rent_epoch: 0 }).unwrap();
    // The vault holds what the account is owed (it was deposited under the first layout).
    let other = s.w.funded();
    s.fund(&other, 25 * USDC);
    let other_acct = s.open(&other);
    s.deposit(other_acct, &other, 25 * USDC).ok();

    // The current program cannot read it: the owner's withdrawal fails.
    let wallet_ata = ata(&wallet.pubkey(), &s.mint);
    s.fund(&wallet, 2);
    let (config, vault, owner) = (s.config, s.vault, wallet.pubkey());
    let withdraw = move |amount: u64| {
        ix(
            tredio_id(),
            tredio::instruction::OwnerCall { action: OwnerAction::Withdraw { amount, destination: pk(&wallet_ata) } },
            vec![r(config), w(acct), rs(owner), r(ix_sysvar()), w(vault), w(wallet_ata), r(token_program())],
        )
    };
    assert!(s.w.send(&[&wallet], vec![withdraw(USDC)]).err.is_some());

    // Anyone upgrades it, paying the extra rent; everything it held is kept.
    let payer = s.w.funded();
    let sent = upgrade(&mut s, acct, &payer);
    sent.ok();
    assert_eq!(sent.events::<tredio::events::AccountUpgraded>()[0].usdc, 25 * USDC);
    let a: TradingAccount = s.w.account(&acct);
    assert_eq!(
        (a.kind, a.label, a.wallet, a.rent_payer, a.nonce, a.usdc, a.perp_seq, a.open_perps, a.bump),
        (0, 1, pk(&wallet.pubkey()), pk(&wallet.pubkey()), 3, 25 * USDC, 4, 0, bump)
    );
    assert_eq!((a.sessions[0].key, a.sessions[0].expires, a.sessions[0].daily_cap, a.sessions[0].spent), (pk(&session.pubkey()), NOW + 86_400, 50 * USDC, 7));
    assert!(a.sessions[1..].iter().all(|x| x.key == Default::default()));
    assert_eq!(s.w.svm.get_account(&acct).unwrap().data.len(), 8 + <TradingAccount as anchor_lang::Space>::INIT_SPACE);

    // A second upgrade, or one of a current account, is refused.
    upgrade(&mut s, acct, &payer).fails_with("NotFirstLayout");
    upgrade(&mut s, other_acct, &payer).fails_with("NotFirstLayout");

    // The owner uses it again: grants a session and withdraws everything.
    let grant = OwnerAction::GrantSession(SessionGrant { session: pk(&Keypair::new().pubkey()), expires: NOW + 600, allowed: 1, daily_cap: 1 });
    s.w.send(
        &[&wallet],
        vec![ix(
            tredio_id(),
            tredio::instruction::OwnerCall { action: grant },
            vec![r(s.config), w(acct), rs(wallet.pubkey()), r(ix_sysvar()), none(), none(), none()],
        )],
    )
    .ok();
    s.w.send(&[&wallet], vec![withdraw(25 * USDC)]).ok();
    assert_eq!(s.w.account::<TradingAccount>(&acct).usdc, 0);
    assert_eq!(s.w.token_balance(&wallet_ata), 25 * USDC + 2);
}

#[test]
fn only_a_first_layout_account_at_its_owners_address_is_upgraded() {
    let mut s = Setup::new();
    let wallet = s.w.funded();
    let payer = s.w.funded();
    let (_, bump) = Address::find_program_address(&[b"acct", wallet.pubkey().as_ref()], &tredio_id());
    // The same bytes at an address that is not the owner's account PDA.
    let elsewhere = Keypair::new().pubkey();
    let data = first_layout(0, 0, &wallet.pubkey(), &wallet.pubkey(), 0, 5 * USDC, &Address::default(), 0, 0, 0, bump);
    let lamports = s.w.svm.minimum_balance_for_rent_exemption(209);
    s.w.svm.set_account(elsewhere, Account { lamports, data: data.clone(), owner: tredio_id(), executable: false, rent_epoch: 0 }).unwrap();
    upgrade(&mut s, elsewhere, &payer).fails_with("NotFirstLayout");
    // Another program's account of that shape is refused too.
    let foreign = Keypair::new().pubkey();
    s.w.svm.set_account(foreign, Account { lamports, data, owner: system(), executable: false, rent_epoch: 0 }).unwrap();
    assert!(upgrade(&mut s, foreign, &payer).err.is_some());
}
