//! Up/Down series: opening, complete sets, settlement, void, and the gates on new risk.
use solana_signer::Signer;
use tredio::instructions::{Position, Series, DOWN, UP, VOID};
use tredio::state::TradingAccount;
use tredio_program_tests::kit::*;
use tredio_program_tests::oracle_kit::*;
use tredio_program_tests::series_kit::*;

/// Closes `acct`'s position in `series` (id 1), sending its rent to `to` (the recorded payer by default).
fn close_position(o: &mut Oracle, series: solana_address::Address, acct: solana_address::Address, to: Option<solana_address::Address>) -> Sent {
    let to = to.unwrap_or(o.s.w.payer.pubkey());
    o.s.w.send(&[], vec![ix(tredio_id(), tredio::instruction::ClosePosition {}, vec![r(series), w(position_of(&acct, 1)), w(to)])])
}

#[test]
fn a_series_from_open_to_payout() {
    let mut o = Oracle::new();
    o.list(&[0, 1, 2], 0, 1, "jensen-huang", 40_000_000).ok();
    let (sent, series) = open_series(&mut o, 0, 1, 86_400);
    sent.ok();
    println!("open series (two mints): {} CU, {} bytes", sent.cu, sent.bytes);
    let s: Series = o.s.w.account(&series);
    assert_eq!((s.id, s.number, s.opening_index, s.expiry), (1, 1, 40_000_000, NOW + 86_400));
    // One live series per trend and window.
    open_series(&mut o, 0, 1, 86_400).0.fails_with("SeriesStillOpen");
    open_series(&mut o, 0, 1, 3_600).0.fails_with("BadWindow");

    let (_wallet, session, acct) = trader(&mut o, 100 * USDC, 30 * USDC);
    let m = mint(&mut o, series, 1, acct, &session, 10 * USDC);
    m.ok();
    println!("mint sets by session: {} CU", m.cu);
    let p: Position = o.s.w.account(&position_of(&acct, 1));
    assert_eq!((p.up, p.down), (10 * USDC, 10 * USDC));
    assert_eq!(p.rent_payer, pk(&o.s.w.payer.pubkey()), "the position records who paid its rent");
    let a: TradingAccount = o.s.w.account(&acct);
    assert_eq!(a.usdc, 90 * USDC);
    // The session's daily cap counts minting.
    mint(&mut o, series, 1, acct, &session, 21 * USDC).fails_with("DailyCapReached");

    o.s.w.send(&[&session], vec![ix(tredio_id(), tredio::instruction::RedeemSets { amount: 3 * USDC }, redeem_metas(series, 1, acct, &session))]).ok();
    let s: Series = o.s.w.account(&series);
    assert_eq!((s.up_supply, s.down_supply, s.backing), (7 * USDC, 7 * USDC, 7 * USDC));

    // Not settleable before expiry, nor redeemable as winnings while open; nor closable.
    settle(&mut o, series).fails_with("NotExpired");
    close_position(&mut o, series, acct, None).fails_with("NotSettled");
    o.s.w
        .send(&[&session], vec![ix(tredio_id(), tredio::instruction::RedeemWinnings { up: 1, down: 0 }, redeem_metas(series, 1, acct, &session))])
        .fails_with("NotSettled");

    // A report dated after the expiry but sent before it (inside the future skew) does not settle it.
    o.at(NOW + 86_400 - 30);
    o.submit(&[0, 1, 2], o.report(1, NOW + 86_400 + 20, &[(0, 1, 45_000_000)])).ok();
    o.at(NOW + 86_400 + 5);
    settle(&mut o, series).fails_with("NotSettleable");
    // The first observation after the expiry, seen once the chain passed it, settles it.
    o.at(NOW + 86_400 + 60);
    o.submit(&[0, 1, 2], o.report(2, NOW + 86_400 + 55, &[(0, 1, 46_000_000)])).ok();
    settle(&mut o, series).ok();
    let s: Series = o.s.w.account(&series);
    assert_eq!((s.outcome, s.settlement_index), (UP, 46_000_000));
    settle(&mut o, series).fails_with("AlreadySettled");

    // Minting after expiry is refused; the winners pay 1 USDC each, the losers nothing.
    mint(&mut o, series, 1, acct, &session, USDC).fails_with("SeriesClosed");
    close_position(&mut o, series, acct, None).fails_with("PositionNotEmpty");
    o.s.w
        .send(&[&session], vec![ix(tredio_id(), tredio::instruction::RedeemWinnings { up: 7 * USDC, down: 7 * USDC }, redeem_metas(series, 1, acct, &session))])
        .ok();
    // The empty position of a settled series closes, by anyone, and its rent goes back to the payer only.
    let stranger = o.s.w.funded();
    close_position(&mut o, series, acct, Some(stranger.pubkey())).fails_with("NotAuthorized");
    let payer = o.s.w.payer.pubkey();
    let rent = o.s.w.svm.get_account(&position_of(&acct, 1)).unwrap().lamports;
    let before = o.s.w.svm.get_balance(&payer).unwrap();
    close_position(&mut o, series, acct, None).ok();
    assert!(o.s.w.svm.get_account(&position_of(&acct, 1)).is_none_or(|a| a.lamports == 0), "the position is closed");
    assert!(o.s.w.svm.get_balance(&payer).unwrap() + 20_000 >= before + rent, "the rent went back to the payer (less the fee)");
    let a: TradingAccount = o.s.w.account(&acct);
    assert_eq!(a.usdc, 90 * USDC + 3 * USDC + 7 * USDC);
    let s: Series = o.s.w.account(&series);
    assert_eq!((s.backing, s.up_supply, s.down_supply), (0, 0, 0));
}

#[test]
fn ties_go_down_and_missing_values_void() {
    let mut o = Oracle::new();
    o.list(&[0, 1, 2], 0, 1, "tie-topic", 40_000_000).ok();
    let (_, series) = open_series(&mut o, 0, 1, 600);
    let (_w, session, acct) = trader(&mut o, 50 * USDC, 50 * USDC);
    mint(&mut o, series, 1, acct, &session, 5 * USDC).ok();
    o.at(NOW + 610);
    o.submit(&[0, 1, 2], o.report(1, NOW + 605, &[(0, 1, 40_000_000)])).ok();
    settle(&mut o, series).ok();
    let s: Series = o.s.w.account(&series);
    assert_eq!(s.outcome, DOWN, "a tie goes Down");

    // A second series with no observation near its expiry voids after the two-day grace.
    let (sent, series2) = open_series(&mut o, 0, 1, 600);
    sent.ok();
    mint(&mut o, series2, 2, acct, &session, 3 * USDC).ok();
    o.at(NOW + 610 + 600 + 2 * 86_400 - 1);
    settle(&mut o, series2).fails_with("NotSettleable");
    o.at(NOW + 610 + 600 + 2 * 86_400);
    settle(&mut o, series2).ok();
    let s: Series = o.s.w.account(&series2);
    assert_eq!(s.outcome, VOID);
    // Void pays half of every token, rounded down once per call: 3 Up + 0 Down pays 1.5 USDC.
    let before: TradingAccount = o.s.w.account(&acct);
    o.s.w
        .send(&[&session], vec![ix(tredio_id(), tredio::instruction::RedeemWinnings { up: 3 * USDC, down: 0 }, redeem_metas(series2, 2, acct, &session))])
        .ok();
    let after: TradingAccount = o.s.w.account(&acct);
    assert_eq!(after.usdc - before.usdc, 1_500_000);
}

/// A trend holds at most 32 series that may still read a settlement: the 33rd waits until one
/// settles, so nothing can push a capture out before its series reads it; anyone settling makes room.
#[test]
fn a_trend_holds_at_most_32_unsettled_series() {
    let mut o = Oracle::new();
    o.list(&[0, 1, 2], 0, 1, "busy-topic", 40_000_000).ok();
    let mut t = NOW;
    let mut shorts = vec![];
    // 32 ten-minute series, each captured by a report and never settled.
    for run in 1..=32u64 {
        let (sent, s) = open_series(&mut o, 0, 1, 600);
        sent.ok();
        shorts.push(s);
        t += 601;
        o.at(t);
        o.submit(&[0, 1, 2], o.report(run, t - 1, &[(0, 1, 40_000_000 + run)])).ok();
    }
    open_series(&mut o, 0, 1, 600).0.fails_with("TooManyExpiries");
    open_series(&mut o, 0, 1, 86_400).0.fails_with("TooManyExpiries");
    // Anyone settles one of them, and the next series opens.
    settle(&mut o, shorts[0]).ok();
    open_series(&mut o, 0, 1, 86_400).0.ok();
    // Every one of them still settles at its own capture.
    for (k, s) in shorts.iter().enumerate().skip(1) {
        settle(&mut o, *s).ok();
        let v: Series = o.s.w.account(s);
        assert_eq!(v.settlement_index, 40_000_000 + k as u64 + 1);
    }
}

/// A retired trend's slot is listed again only once every one of its series has settled: the
/// expiries still waiting at the retirement are held for them.
#[test]
fn a_retired_slot_waits_for_its_series_to_settle() {
    let mut o = Oracle::new();
    o.list(&[0, 1, 2], 0, 1, "fading", 40_000_000).ok();
    let (_, series) = open_series(&mut o, 0, 1, 7 * 86_400);
    // Reports stop; anyone retires the trend after the stale window.
    o.at(NOW + 7_200);
    o.s.w.send(&[], vec![ix(tredio_id(), tredio::instruction::PokeLifecycle { slot: 0, number: 1 }, vec![r(o.s.config), w(o.registry)])]).ok();
    // Ten days later the series (expired three days ago) has not been settled: the slot waits.
    o.at(NOW + 7_200 + 10 * 86_400);
    o.list_reusing(&[0, 1, 2], 0, 2, "nvidia", 40_000_000, 1).fails_with("UnsettledSeries");
    settle(&mut o, series).ok();
    let s: Series = o.s.w.account(&series);
    assert_eq!((s.outcome, s.settlement_index), (DOWN, 40_000_000), "at the final index (a tie goes Down)");
    o.list_reusing(&[0, 1, 2], 0, 2, "nvidia", 40_000_000, 1).ok();
}

/// A registry whose settlements were written before the hold existed (the bytes the program wrote
/// until now: state as a u64, no count) keeps working: each such settlement still settles its
/// series, is kept for nine days after its expiry, then makes room; new captures are held.
#[test]
fn settlements_written_before_the_hold_still_settle() {
    let mut o = Oracle::new();
    o.list(&[0, 1, 2], 0, 1, "steady", 40_000_000).ok();
    let (_, series) = open_series(&mut o, 0, 1, 86_400);
    let expiry = NOW + 86_400;
    o.at(expiry + 30);
    o.submit(&[0, 1, 2], o.report(1, expiry + 25, &[(0, 1, 44_000_000)])).ok();
    // Rewrite the slot's store as the program wrote it before: 32 entries of (expiry, value, state
    // as u64), the series' among them, with no count.
    let mut acc = o.s.w.svm.get_account(&o.registry).unwrap();
    let registry = std::mem::size_of::<tredio::registry::Registry>();
    let slot = std::mem::size_of::<tredio::registry::Slot>();
    let slots_at = 8 + registry - 64 * slot;
    let settled_at = slots_at + 72 + 64 * 8;
    for k in 0..32usize {
        let e = if k == 31 { expiry } else { expiry - 86_400 * (k as i64 + 1) };
        let at = settled_at + k * 24;
        acc.data[at..at + 8].copy_from_slice(&e.to_le_bytes());
        acc.data[at + 8..at + 16].copy_from_slice(&(if k == 31 { 44_000_000u64 } else { 1 }).to_le_bytes());
        acc.data[at + 16..at + 24].copy_from_slice(&1u64.to_le_bytes());
    }
    acc.data[slots_at + 66] = 32; // settled_len
    o.s.w.svm.set_account(o.registry, acc).unwrap();
    assert_eq!(o.slot(0).settled[31].held, 0);
    // Nine of them are within their hold; the rest made room long ago.
    let (sent, short) = open_series(&mut o, 0, 1, 600);
    sent.ok();
    o.at(expiry + 30 + 601);
    o.submit(&[0, 1, 2], o.report(2, expiry + 30 + 600, &[(0, 1, 45_000_000)])).ok();
    // A week later the series settles at the value captured before.
    o.at(expiry + 7 * 86_400);
    settle(&mut o, series).ok();
    let s: Series = o.s.w.account(&series);
    assert_eq!((s.outcome, s.settlement_index), (UP, 44_000_000));
    settle(&mut o, short).ok();
    let s: Series = o.s.w.account(&short);
    assert_eq!((s.outcome, s.settlement_index), (UP, 45_000_000));
    // Both entries are released by their series: nothing holds the slot any more.
    let held: Vec<_> = o.slot(0).settled.iter().filter(|e| e.expiry == expiry || e.expiry == expiry + 630).map(|e| (e.held, e.refs)).collect();
    assert_eq!(held, vec![(1, 0), (1, 0)]);
}

#[test]
fn new_risk_needs_an_active_fresh_trend() {
    let mut o = Oracle::new();
    o.list(&[0, 1, 2], 0, 1, "fading", 40_000_000).ok();
    let (_, series) = open_series(&mut o, 0, 1, 86_400);
    let (_w, session, acct) = trader(&mut o, 50 * USDC, 50 * USDC);
    o.at(NOW + 601);
    mint(&mut o, series, 1, acct, &session, USDC).fails_with("IndexStale");
    let (sent, _) = open_series(&mut o, 0, 1, 7 * 86_400);
    sent.fails_with("IndexStale");
}

#[test]
fn outcome_tokens_move_to_a_wallet_and_back() {
    use solana_signer::Signer;
    let mut o = Oracle::new();
    o.list(&[0, 1, 2], 0, 1, "jensen-huang", 40_000_000).ok();
    let (_, series) = open_series(&mut o, 0, 1, 86_400);
    let (wallet, session, acct) = trader(&mut o, 50 * USDC, 50 * USDC);
    mint(&mut o, series, 1, acct, &session, 5 * USDC).ok();
    let up = pda(&[b"up", &sid(1)], &tredio_id());
    let wallet_ata = ata(&wallet.pubkey(), &up);
    let payer = o.s.w.payer.pubkey();
    let create = solana_instruction::Instruction::new_with_bytes(
        ata_program(),
        &[1],
        vec![ws(payer), w(wallet_ata), r(wallet.pubkey()), r(up), r(system()), r(token_program())],
    );
    o.s.w.send(&[], vec![create]).ok();
    let mv = |amount: u64, out: bool, signer: &solana_keypair::Keypair| {
        if out {
            let metas = vec![r(o.s.config), r(series), w(up), r(acct), w(position_of(&acct, 1)), w(wallet_ata), rs(signer.pubkey()), r(token_program())];
            ix(tredio_id(), tredio::instruction::WithdrawOutcome { amount }, metas)
        } else {
            deposit_outcome_ix(series, 1, up, acct, wallet_ata, &signer.pubkey(), &payer, amount)
        }
    };
    let m = mv(2 * USDC, true, &session);
    o.s.w.send(&[&session], vec![m]).fails_with("NotAuthorized");
    let m = mv(2 * USDC, true, &wallet);
    o.s.w.send(&[&wallet], vec![m]).ok();
    assert_eq!(o.s.w.token_balance(&wallet_ata), 2 * USDC);
    let p: Position = o.s.w.account(&position_of(&acct, 1));
    assert_eq!((p.up, p.down), (3 * USDC, 5 * USDC));
    // Redeeming sets needs both sides in the position: bring the Up tokens back first.
    o.s.w
        .send(&[&session], vec![ix(tredio_id(), tredio::instruction::RedeemSets { amount: 5 * USDC }, redeem_metas(series, 1, acct, &session))])
        .fails_with("InsufficientTokens");
    let m = mv(2 * USDC, false, &wallet);
    o.s.w.send(&[&wallet], vec![m]).ok();
    o.s.w.send(&[&session], vec![ix(tredio_id(), tredio::instruction::RedeemSets { amount: 5 * USDC }, redeem_metas(series, 1, acct, &session))]).ok();
}

#[test]
fn a_session_acts_only_within_its_grant() {
    use solana_keypair::Keypair;
    use tredio::state::{action, OwnerAction, SessionGrant};
    let mut o = Oracle::new();
    o.list(&[0, 1, 2], 0, 1, "jensen-huang", 40_000_000).ok();
    let (sent, series) = open_series(&mut o, 0, 1, 86_400);
    sent.ok();
    let (wallet, full, acct) = trader(&mut o, 100 * USDC, 50 * USDC);
    let grant = |o: &mut Oracle, key: &Keypair, expires: i64, allowed: u32| {
        let g = OwnerAction::GrantSession(SessionGrant { session: pk(&key.pubkey()), expires, allowed, daily_cap: 50 * USDC });
        o.s.w.send(
            &[&wallet],
            vec![ix(
                tredio_id(),
                tredio::instruction::OwnerCall { action: g },
                vec![r(o.s.config), w(acct), rs(wallet.pubkey()), r(ix_sysvar()), none(), none(), none()],
            )],
        )
    };

    // A session allowed only to redeem may not mint.
    let redeem_only = Keypair::new();
    grant(&mut o, &redeem_only, NOW + 7 * 86_400, 1 << action::REDEEM).ok();
    mint(&mut o, series, 1, acct, &redeem_only, USDC).fails_with("ActionNotAllowed");

    // A session that expires in five minutes mints until then, and not after.
    let short = Keypair::new();
    grant(&mut o, &short, NOW + 300, action::ALL).ok();
    mint(&mut o, series, 1, acct, &short, USDC).ok();
    o.s.w.set_time(NOW + 301);
    mint(&mut o, series, 1, acct, &short, USDC).fails_with("SessionExpired");

    // The full session still trades at the same moment, so the refusals came from the grants.
    mint(&mut o, series, 1, acct, &full, USDC).ok();
    let p: Position = o.s.w.account(&position_of(&acct, 1));
    assert_eq!(p.up, 2 * USDC);
}
