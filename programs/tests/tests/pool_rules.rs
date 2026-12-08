//! The release of 2026-12-07, perps side. P4: the pool keeps aggregates of every counted position, an
//! insurance fund sits in front of it, and with the haircut on a shortfall is shared pro rata instead
//! of first come, first served; positions from before the aggregates are registered once and every
//! slot reconciled before the haircut may turn on. P5 (E5): with `RULE_OPEN_FILLS` on, an open answered
//! by a report observed by its deadline always fills, however late someone executes it. Every test
//! here fails on the program before the release (no such instruction, or it pays or refunds otherwise).
use solana_keypair::Keypair;
use tredio::ext::{RULE_HAIRCUT, RULE_OPEN_FILLS};
use tredio::instructions::{
    HaircutApplied, LateOpenFilled, PerpRefunded, PositionClosed, PositionCounted, SocializedLoss, EXECUTE_GRACE_SECS, OPEN_POSITION, PENDING_OPEN,
};
use tredio::state::Config;
use tredio_program_tests::kit::*;
use tredio_program_tests::release_kit::*;
use tredio_program_tests::series_kit::*;

fn with_rules(pool_usdc: u64, rules: u64) -> Perps {
    let mut p = Perps::new(pool_usdc);
    extend_registry(&mut p.o);
    extend_pool(&mut p.o.s.w);
    p.o.s.w.send(&[], vec![reconcile_ix(&p.o, 0, 1)]).ok();
    set_perp_rules(&mut p.o, rules, 0).ok();
    p
}

/// E5: an open answered in time used to refund when nobody executed it until five minutes past its
/// deadline, so its owner could wait for the refund if the fill looked bad. With the rule on it fills
/// at the report that answered it, however late.
#[test]
fn e5_an_open_answered_in_time_fills_however_late_it_runs() {
    let mut p = with_rules(10_000 * USDC, RULE_OPEN_FILLS);
    let (_w, s, a) = trader(&mut p.o, 1_000 * USDC, 1_000 * USDC);
    let (sent, pos) = p.request_open(a, &s, true, 100 * USDC, 20_000, 60 * P);
    sent.ok();
    p.report(50 * P, 30).ok();
    p.report(58 * P, 30).ok();
    let deadline = p.position(&pos).deadline;
    p.o.at(deadline + EXECUTE_GRACE_SECS + 3_600);
    let sent = p.execute(a, pos);
    sent.ok();
    assert!(sent.events::<PerpRefunded>().is_empty());
    let pp = p.position(&pos);
    assert_eq!((pp.state, pp.entry_index), (OPEN_POSITION, 50 * P), "at the report that answered it, not a later one");
}

/// With the rule on, an open whose first report was observed after its deadline is refunded, however
/// soon after that it is executed: nobody gets to wait past the deadline for a report they like.
#[test]
fn e5_an_open_first_answered_after_its_deadline_refunds() {
    let mut p = with_rules(10_000 * USDC, RULE_OPEN_FILLS);
    let (_w, s, a) = trader(&mut p.o, 1_000 * USDC, 1_000 * USDC);
    let (sent, pos) = p.request_open(a, &s, true, 100 * USDC, 20_000, 60 * P);
    sent.ok();
    p.report(50 * P, 181).ok();
    let sent = p.execute(a, pos);
    sent.ok();
    assert_eq!(sent.events::<PerpRefunded>()[0].reason, 1);
    assert_eq!(p.usdc(&a), 1_000 * USDC);
    // With no report at all it refunds after its deadline, as before.
    let (sent, pos) = p.request_open(a, &s, false, 100 * USDC, 20_000, 0);
    sent.ok();
    let t = p.o.now();
    p.o.at(t + 120);
    p.execute(a, pos).fails_with("NotYet");
    p.o.at(t + 181);
    assert_eq!(p.execute(a, pos).events::<PerpRefunded>()[0].reason, 1);
    assert_eq!(p.position_state(&pos), None);
}

trait State {
    fn position_state(&self, pos: &solana_address::Address) -> Option<u8>;
}

impl State for Perps {
    fn position_state(&self, pos: &solana_address::Address) -> Option<u8> {
        (!self.closed(pos)).then(|| self.position(pos).state)
    }
}

/// With the rule on, an answered open whose report rolled out of the trend's history fills at the worse
/// for the trader of the oldest and latest checkpoints: a long at the higher, a short at the lower.
#[test]
fn e5_an_answered_open_past_the_history_fills_at_the_worse_price() {
    let mut p = with_rules(100_000 * USDC, RULE_OPEN_FILLS);
    let (_w, s, a) = trader(&mut p.o, 1_000 * USDC, 1_000 * USDC);
    let (sent, long) = p.request_open(a, &s, true, 100 * USDC, 10_000, u64::MAX);
    sent.ok();
    let (sent, short) = p.request_open(a, &s, false, 100 * USDC, 10_000, 0);
    sent.ok();
    for i in 0..97u64 {
        p.report(if i < 50 { 52 * P - i * 20_000 } else { 51 * P + (i - 50) * 2_000 }, 10).ok();
    }
    let sent = p.execute(a, long);
    let late = sent.events::<LateOpenFilled>();
    assert_eq!((late[0].oldest_index, late[0].latest_index, late[0].entry_index), (51_980_000, 51_092_000, 51_980_000));
    assert_eq!(p.position(&long).entry_index, 51_980_000);
    let sent = p.execute(a, short);
    assert_eq!(sent.events::<LateOpenFilled>()[0].entry_index, 51_092_000);
    assert_eq!(p.position(&short).state, OPEN_POSITION);
}

/// Positions filled before the aggregates began are registered once (their marker records the epoch),
/// a close must name a legacy position's marker, the haircut turns on only once the slot is reconciled,
/// and a reset starts a new epoch in which everything is registered again.
#[test]
fn p4_legacy_positions_are_counted_once_and_the_haircut_waits_for_them() {
    let mut p = Perps::new(10_000 * USDC);
    extend_registry(&mut p.o);
    let (_wa, sa, a) = trader(&mut p.o, 1_000 * USDC, 1_000 * USDC);
    let legacy_long = p.open(a, &sa, true, 100 * USDC, 20_000, 50 * P);
    let legacy_short = p.open(a, &sa, false, 50 * USDC, 20_000, 50 * P);
    // The aggregates begin (or, in a run that extended the pool at once, start a new epoch) after them.
    let t = p.o.now();
    p.o.at(t + 1);
    if pool_ext(&p.o.s.w).is_none() {
        extend_pool(&mut p.o.s.w);
    } else {
        reset_perp_aggregates(&mut p.o).ok();
    }
    p.o.at(t + 2);
    let counted = p.open(a, &sa, true, 30 * USDC, 20_000, 50 * P);
    let e = pool_ext(&p.o.s.w).unwrap();
    assert_eq!((e.slots[0].long.qty.u(), e.slots[0].long.count, e.slots[0].short.count), (p.position(&counted).qty, 1, 0), "only the fill since then");
    // Not reconciled: the haircut may not turn on.
    p.o.s.w.send(&[], vec![reconcile_ix(&p.o, 0, 1)]).fails_with("NotReconciled");
    set_perp_rules(&mut p.o, RULE_HAIRCUT, 0).fails_with("NotReconciled");
    // A legacy close must name its marker.
    p.request_close(a, legacy_long, &sa, 0).ok();
    p.report(50 * P, 10).ok();
    p.execute_without_marker(a, legacy_long).fails_with("CountMarkerMissing");
    // Register both, once.
    let sent = p.o.s.w.send(&[], vec![register_ix(&p.o, legacy_long, 1)]);
    sent.ok();
    assert_eq!(sent.events::<PositionCounted>()[0].epoch, pool_ext(&p.o.s.w).unwrap().epoch);
    p.o.s.w.send(&[], vec![register_ix(&p.o, legacy_long, 1)]).fails_with("AlreadyCounted");
    p.o.s.w.send(&[], vec![register_ix(&p.o, counted, 1)]).fails_with("AlreadyCounted");
    p.o.s.w.send(&[], vec![register_ix(&p.o, legacy_short, 1)]).ok();
    p.o.s.w.send(&[], vec![reconcile_ix(&p.o, 0, 1)]).ok();
    set_perp_rules(&mut p.o, RULE_HAIRCUT, 0).ok();
    // The legacy close completes and frees its marker; the slot holds only the counted fill and the short.
    p.execute(a, legacy_long).ok();
    assert!(p.closed(&legacy_long) && p.o.s.w.svm.get_account(&marker_of(&legacy_long)).is_none_or(|x| x.lamports == 0));
    let e = pool_ext(&p.o.s.w).unwrap();
    assert_eq!((e.slots[0].long.qty.u(), e.slots[0].short.qty.u(), e.counted), (p.position(&counted).qty, p.position(&legacy_short).qty, 2));
    // A reset voids every marker and turns the haircut off: everything is registered again.
    p.o.at(p.o.now() + 1);
    reset_perp_aggregates(&mut p.o).ok();
    let e = pool_ext(&p.o.s.w).unwrap();
    assert_eq!((e.counted, e.rules & RULE_HAIRCUT), (0, 0));
    p.o.s.w.send(&[], vec![register_ix(&p.o, legacy_short, 1)]).ok();
    p.o.s.w.send(&[], vec![register_ix(&p.o, counted, 1)]).ok();
    p.o.s.w.send(&[], vec![reconcile_ix(&p.o, 0, 1)]).ok();
    for pos in [counted, legacy_short] {
        let is_long = p.position(&pos).is_long;
        p.request_close(a, pos, &sa, if is_long { 0 } else { u64::MAX }).ok();
    }
    p.report(50 * P, 10).ok();
    for pos in [counted, legacy_short] {
        p.execute(a, pos).ok();
    }
    let e = pool_ext(&p.o.s.w).unwrap();
    assert_eq!((e.slots[0].long.qty.u(), e.slots[0].short.qty.u(), e.slots[0].long.entry.u(), e.slots[0].long.owed.i(), e.counted), (0, 0, 0, 0, 0));
}

/// Three shorts opened at 100 points with about 1,800 USDC of notional against a 1,000 USDC pool (the
/// cap allows twice the pool at the top of the scale), and the index falls to about 6: their claims are
/// well past the pool's assets. Returns the world just before they close.
fn short_squeeze(rules: u64, insurance: u64) -> (Perps, Vec<(solana_address::Address, solana_address::Address)>) {
    let mut p = Perps::new(1_000 * USDC);
    for i in [75, 100] {
        p.report(i * P, 30).ok();
    }
    extend_registry(&mut p.o);
    extend_pool(&mut p.o.s.w);
    p.o.s.w.send(&[], vec![reconcile_ix(&p.o, 0, 1)]).ok();
    set_perp_rules(&mut p.o, rules, 0).ok();
    let mut out = vec![];
    for _ in 0..3 {
        let (_w, s, a) = trader(&mut p.o, 1_000 * USDC, 1_000 * USDC);
        let (sent, pos) = p.request_open(a, &s, false, 200 * USDC, 30_000, 0);
        sent.ok();
        out.push((a, pos, s));
    }
    p.report(100 * P, 10).ok();
    for (a, pos, _) in &out {
        p.execute(*a, *pos).ok();
        assert_eq!(p.position(pos).state, OPEN_POSITION);
    }
    if insurance > 0 {
        let (iw, _s, ia) = trader(&mut p.o, insurance, 0);
        let sent = p.o.s.w.send(&[&iw], vec![deposit_insurance_ix(ia, &solana_signer::Signer::pubkey(&iw), insurance)]);
        sent.ok();
    }
    for i in [50, 25, 13, 7] {
        p.report(i * P, 30).ok();
    }
    for (a, pos, s) in &out {
        p.request_close(*a, *pos, s, u64::MAX).ok();
    }
    p.report(6 * P, 10).ok();
    (p, out.into_iter().map(|(a, pos, _)| (a, pos)).collect())
}

/// Closes `order` and returns what each position was paid (by its index in `positions`).
fn close_in(
    p: &mut Perps,
    positions: &[(solana_address::Address, solana_address::Address)],
    order: &[usize],
) -> (Vec<u64>, Vec<HaircutApplied>, Vec<SocializedLoss>) {
    let mut paid = vec![0u64; positions.len()];
    let (mut cuts, mut losses) = (vec![], vec![]);
    for &k in order {
        let (a, pos) = positions[k];
        let sent = p.execute(a, pos);
        sent.ok();
        paid[k] = sent.events::<PositionClosed>()[0].payout;
        cuts.extend(sent.events::<HaircutApplied>());
        losses.extend(sent.events::<SocializedLoss>());
    }
    (paid, cuts, losses)
}

/// Without the haircut the first close takes what it is owed and the last gets what is left; with it,
/// every close gets the same share of its claim, in any order.
#[test]
fn p4_a_shortfall_is_shared_pro_rata_in_any_order() {
    let (mut before, positions) = short_squeeze(0, 0);
    let (paid, cuts, losses) = close_in(&mut before, &positions, &[0, 1, 2]);
    println!("first come: {paid:?}");
    assert!(cuts.is_empty() && !losses.is_empty(), "today's rule: a logged shortfall");
    assert!(paid[0] > 2 * paid[2], "the first close is paid far more than the last");

    let (p, positions) = short_squeeze(RULE_HAIRCUT, 0);
    let snapshot = p.o.s.w.svm.clone();
    let mut p = p;
    let mut results = vec![];
    for order in [[0, 1, 2], [2, 1, 0], [1, 2, 0]] {
        p.o.s.w.svm = snapshot.clone();
        let sent_cu = {
            let (a, pos) = positions[order[0]];
            let s = p.execute(a, pos);
            s.ok();
            println!("haircut close: {} CU", s.cu);
            s
        };
        let mut paid = vec![0u64; 3];
        paid[order[0]] = sent_cu.events::<PositionClosed>()[0].payout;
        let (rest, cuts, losses) = close_in(&mut p, &positions, &order[1..]);
        for k in &order[1..] {
            paid[*k] = rest[*k];
        }
        assert!(losses.is_empty() && cuts.len() == 2 && !sent_cu.events::<HaircutApplied>().is_empty());
        let c = &sent_cu.events::<HaircutApplied>()[0];
        assert!(c.claims > c.assets && c.paid < c.claim);
        results.push(paid);
    }
    println!("pro rata: {:?}", results[0]);
    for r in &results[1..] {
        for k in 0..3 {
            assert!(r[k].abs_diff(results[0][k]) <= 2, "position {k}: {} vs {}", r[k], results[0][k]);
        }
    }
    assert!(results[0][0].abs_diff(results[0][2]) <= 2, "equal claims, equal pay");
    let pool = p.pool();
    assert_eq!(pool.total_margin, 0);
    assert!(pool_ext(&p.o.s.w).unwrap().haircuts >= 3);
}

/// Insurance covers a shortfall before any haircut: enough of it, and every close is paid in full, as
/// if the pool had the cash; less of it, and the ratio counts it with the pool's assets.
#[test]
fn p4_insurance_covers_a_shortfall_first() {
    let (mut p, positions) = short_squeeze(RULE_HAIRCUT, 2_000 * USDC);
    let (paid, cuts, _) = close_in(&mut p, &positions, &[0, 1, 2]);
    assert_eq!(cuts.len(), 3);
    // Paid in full less the close fee (0.1% of about 36 USDC of notional), insurance giving its share.
    assert!(cuts.iter().all(|c| c.claim - c.paid < 100_000 && c.insurance > 0), "paid in full less the fee");
    let (mut q, positions2) = short_squeeze(RULE_HAIRCUT, 0);
    let (bare, _, _) = close_in(&mut q, &positions2, &[0, 1, 2]);
    let (mut r, positions3) = short_squeeze(RULE_HAIRCUT, 300 * USDC);
    let (some, _, _) = close_in(&mut r, &positions3, &[0, 1, 2]);
    println!("insured {paid:?}, 300 of insurance {some:?}, none {bare:?}");
    for k in 0..3 {
        assert!(paid[k] > some[k] && some[k] > bare[k]);
    }
    let left = pool_ext(&p.o.s.w).unwrap().insurance;
    assert!(left > 0 && left < 2_000 * USDC, "only the shortfall was drawn: {left} left");
    assert_eq!(pool_ext(&r.o.s.w).unwrap().insurance, 0, "all of it drawn when it is short");
}

/// Everything the program holds for perps and the accounts here: the traders' balances, the pool's
/// own cash (cash less deficit), the margins, insurance, protocol fees and curation owed. Closes only
/// move USDC between these, so the sum never changes.
fn held(p: &Perps, accounts: &[solana_address::Address]) -> (i128, u64) {
    let pool = p.pool();
    let e = pool_ext(&p.o.s.w).unwrap();
    let c: Config = p.o.s.w.account(&p.o.s.config);
    let earner = pda(&[b"earn", &[7u8; 32]], &tredio_id());
    let curation = p.o.s.w.svm.get_account(&earner).map_or(0, |_| p.o.s.w.account::<tredio::instructions::Earner>(&earner).claimable);
    let users: u64 = accounts.iter().map(|a| p.usdc(a)).sum();
    let total = users as i128 + pool.cash as i128 - e.deficit as i128 + pool.total_margin as i128 + e.insurance as i128 + c.fees as i128 + curation as i128;
    (total, e.deficit)
}

/// The pool's assets cover every claim, but its cash does not cover the winners who close first: shorts
/// opened at 100 points win as the index falls to 25, while 1x longs of the same size lose but keep
/// their margin's last quarter. With the haircut on, each short is paid in full, the last from the
/// losers' margins (a deficit), which the longs' closes then repay; without it, the last short was paid
/// only what the pool's cash held. Nothing is created or lost along the way.
#[test]
fn p4_a_covered_close_beyond_the_cash_runs_a_deficit_the_losers_repay() {
    let run = |rules: u64| {
        let mut p = Perps::new(1_000 * USDC);
        for i in [75, 100] {
            p.report(i * P, 30).ok();
        }
        extend_registry(&mut p.o);
        extend_pool(&mut p.o.s.w);
        p.o.s.w.send(&[], vec![reconcile_ix(&p.o, 0, 1)]).ok();
        set_perp_rules(&mut p.o, rules, 0).ok();
        let (mut shorts, mut longs, mut accounts) = (vec![], vec![], vec![]);
        for k in 0..6 {
            let (_w, s, a) = trader(&mut p.o, 1_000 * USDC, 1_000 * USDC);
            let short = k < 3;
            let (sent, pos) = p.request_open(
                a,
                &s,
                !short,
                if short { 200 * USDC } else { 600 * USDC },
                if short { 30_000 } else { 10_000 },
                if short { 0 } else { u64::MAX },
            );
            sent.ok();
            accounts.push(a);
            if short { &mut shorts } else { &mut longs }.push((a, pos, s));
        }
        p.report(100 * P, 10).ok();
        for (a, pos, _) in shorts.iter().chain(longs.iter()) {
            p.execute(*a, *pos).ok();
            assert_eq!(p.position(pos).state, OPEN_POSITION);
        }
        p.report(50 * P, 30).ok();
        p.report(25 * P, 30).ok();
        for (a, pos, s) in shorts.iter().chain(longs.iter()) {
            let long = p.position(pos).is_long;
            p.request_close(*a, *pos, s, if long { 0 } else { u64::MAX }).ok();
        }
        p.report(25 * P, 10).ok();
        let start = held(&p, &accounts).0;
        let (mut paid, mut deficits) = (vec![], vec![]);
        for (a, pos, _) in shorts.iter().chain(longs.iter()) {
            let sent = p.execute(*a, *pos);
            sent.ok();
            assert!(sent.events::<HaircutApplied>().is_empty(), "the assets cover every claim");
            paid.push(sent.events::<PositionClosed>()[0].payout);
            let (total, deficit) = held(&p, &accounts);
            assert_eq!(total, start, "closes only move USDC between the parts");
            deficits.push(deficit);
        }
        (paid, deficits)
    };
    let (before, _) = run(0);
    let (after, deficits) = run(RULE_HAIRCUT);
    println!("first come {before:?}\nhaircut on {after:?}, deficit after each close {deficits:?}");
    assert!(deficits[2] > 0, "the third short is paid beyond the pool's cash");
    assert_eq!(*deficits.last().unwrap(), 0, "the longs' margins repay it");
    assert!(after[2] > before[2], "the last short is paid its claim, not what the cash held");
    assert_eq!(after[..2], before[..2], "the first two are paid the same either way");
}

/// While the pool's assets cover every claim, a close with the haircut on is paid exactly what it is
/// paid without it, as long as the pool's cash covers it too (beyond the cash, see the test above).
#[test]
fn p4_with_assets_covering_claims_a_close_pays_exactly_as_before() {
    let run = |rules: u64| {
        let mut p = with_rules(10_000 * USDC, rules);
        let (_w, s, a) = trader(&mut p.o, 1_000 * USDC, 1_000 * USDC);
        let pos = p.open(a, &s, true, 100 * USDC, 30_000, 50 * P);
        p.request_close(a, pos, &s, 0).ok();
        p.report(56 * P, 30).ok();
        let sent = p.execute(a, pos);
        sent.ok();
        assert!(sent.events::<HaircutApplied>().is_empty());
        let c = &sent.events::<PositionClosed>()[0];
        (c.payout, c.fee, p.pool().cash, p.usdc(&a))
    };
    assert_eq!(run(RULE_HAIRCUT | RULE_OPEN_FILLS), run(0));
}

/// The insurance share of perp fees comes out of the protocol's share; deposits add to it; nobody but
/// an account's owner deposits from it, and the share is bounded.
#[test]
fn p4_insurance_takes_its_share_of_fees_and_deposits() {
    let mut p = with_rules(10_000 * USDC, 0);
    set_perp_rules(&mut p.o, 0, 2_501).fails_with("BadParams");
    set_perp_rules(&mut p.o, 1 << 5, 0).fails_with("BadParams");
    set_perp_rules(&mut p.o, 0, 2_500).ok();
    let fees_before = p.o.s.w.account::<Config>(&p.o.s.config).fees;
    let (_w, s, a) = trader(&mut p.o, 1_000 * USDC, 1_000 * USDC);
    let pos = p.open(a, &s, true, 100 * USDC, 30_000, 50 * P);
    let _ = pos;
    // The open's fee is 299,103: 25% of it (74,775) to insurance, the protocol's 74,777 less that.
    assert_eq!(pool_ext(&p.o.s.w).unwrap().insurance, 74_775);
    assert_eq!(p.o.s.w.account::<Config>(&p.o.s.config).fees - fees_before, 2);
    let (w2, _s2, a2) = trader(&mut p.o, 100 * USDC, 0);
    let stranger = Keypair::new();
    p.o.s.w.svm.airdrop(&solana_signer::Signer::pubkey(&stranger), 1_000_000_000).unwrap();
    p.o.s.w.send_by(&stranger, &[&stranger], vec![deposit_insurance_ix(a2, &solana_signer::Signer::pubkey(&stranger), USDC)]).fails_with("NotAuthorized");
    p.o.s.w.send(&[&w2], vec![deposit_insurance_ix(a2, &solana_signer::Signer::pubkey(&w2), 40 * USDC)]).ok();
    assert_eq!(pool_ext(&p.o.s.w).unwrap().insurance, 74_775 + 40 * USDC);
    assert_eq!(p.usdc(&a2), 60 * USDC);
    let _ = PENDING_OPEN;
}
