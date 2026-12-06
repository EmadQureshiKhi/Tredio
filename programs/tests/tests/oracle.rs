//! The registry: threshold-signed listings and reports, clamps, staleness and lifecycle.
use tredio::registry::{Trend, STATUS_ACTIVE, STATUS_COOLING, STATUS_RETIRED};
use tredio_program_tests::kit::*;
use tredio_program_tests::oracle_kit::*;

#[test]
fn listing_needs_the_threshold() {
    let mut o = Oracle::new();
    o.list(&[0, 1], 0, 1, "jensen-huang", 40_000_000).fails_with("BelowThreshold");
    o.list(&[2, 2, 2], 0, 1, "jensen-huang", 40_000_000).fails_with("BelowThreshold");
    let sent = o.list(&[0, 2, 4], 0, 1, "jensen-huang", 40_000_000);
    sent.ok();
    println!("listing 3-of-5: {} CU, {} bytes", sent.cu, sent.bytes);
    let t: Trend = o.s.w.account(&pda(&[b"trend", &1u32.to_le_bytes()], &tredio_id()));
    assert_eq!((t.identifier.as_str(), t.slot, t.review_request_hash, t.review_response_hash), ("jensen-huang", 0, [1; 32], [2; 32]));
    assert_eq!(o.slot(0).status, STATUS_ACTIVE);
    // Numbers are sequential; a taken slot is refused; bad identifiers are refused.
    o.list(&[0, 1, 2], 1, 3, "nvidia", 40_000_000).fails_with("WrongTrendNumber");
    o.list(&[0, 1, 2], 0, 2, "nvidia", 40_000_000).fails_with("SlotTaken");
    o.list(&[0, 1, 2], 1, 2, "Nvidia", 40_000_000).fails_with("BadIdentifier");
    o.list(&[0, 1, 2], 1, 2, "nvidia", 1).fails_with("IndexOutOfBounds");
    // Crypto trends need the smart-money flag.
    let l = o.listing(1, 2, "crypto:pepe", 40_000_000, o.now() - 5, 0, false);
    o.send_listing(&[0, 1, 2], l, 2).fails_with("NoSmartMoneyConfirmation");
    let l = o.listing(1, 2, "crypto:pepe", 40_000_000, o.now() - 5, 0, true);
    o.send_listing(&[0, 1, 2], l, 2).ok();
}

#[test]
fn reports_update_clamp_and_refuse() {
    let mut o = Oracle::new();
    for i in 0..24u32 {
        o.list(&[0, 1, 2], i as u8, i + 1, &format!("trend-{i}"), 40_000_000).ok();
    }
    o.at(NOW + 60);
    let updates: Vec<(u8, u32, u64)> = (0..24u32).map(|i| (i as u8, i + 1, 41_000_000 + i as u64)).collect();
    let rep = o.report(1, NOW + 55, &updates);
    let sent = o.submit(&[0, 1, 2], rep);
    sent.ok();
    println!("report, 24 updates, 3-of-5: {} CU, {} bytes", sent.cu, sent.bytes);
    assert_eq!(o.slot(5).index, 41_000_005);

    // The move clamp: 41 -> 100 clamps to 61.5 (50%), and the raw value is kept.
    o.at(NOW + 120);
    o.submit(&[0, 1, 2], o.report(2, NOW + 115, &[(0, 1, 100_000_000)])).ok();
    let s = o.slot(0);
    assert_eq!((s.index, s.raw), (61_500_000, 100_000_000));
    // Same run id, older observation, wrong trend number, out of range: refused or skipped.
    o.submit(&[0, 1, 2], o.report(2, NOW + 118, &[(0, 1, 1)])).fails_with("StaleRun");
    o.submit(&[0, 1, 2], o.report(3, NOW - 1000, &[(0, 1, 1)])).fails_with("BadObservationTime");
    o.submit(&[0, 1, 2], o.report(4, NOW + 115, &[(0, 1, 70_000_000), (1, 9, 70_000_000), (2, 3, 1)])).ok();
    assert_eq!(o.slot(0).index, 61_500_000, "not newer: skipped");
    assert_eq!(o.slot(2).index, 41_000_002, "out of bounds: skipped");
    // Below the threshold or signed for another registry: refused.
    o.submit(&[0, 1], o.report(5, NOW + 119, &[(0, 1, 60_000_000)])).fails_with("BelowThreshold");
    let mut other = o.report(5, NOW + 119, &[(0, 1, 60_000_000)]);
    other[20] ^= 1;
    o.submit(&[0, 1, 2], other).fails_with("BadReport");
}

#[test]
fn lifecycle_cools_and_retires() {
    let mut o = Oracle::new();
    o.list(&[0, 1, 2], 0, 1, "quiet-topic", 6_000_000).ok();
    // Below the 5-point floor for the cooling window: cooling; then the retire window: retired.
    let mut t = NOW;
    let mut run = 1;
    let mut report_at = |o: &mut Oracle, t: i64, index: u64| {
        o.at(t);
        o.submit(&[0, 1, 2], o.report(run, t, &[(0, 1, index)])).ok();
        run += 1;
    };
    t += 60;
    report_at(&mut o, t, 4_000_000);
    t += 1_800;
    report_at(&mut o, t, 4_000_000);
    assert_eq!(o.slot(0).status, STATUS_COOLING);
    t += 3_600;
    report_at(&mut o, t, 3_900_000);
    assert_eq!(o.slot(0).status, STATUS_RETIRED);

    // Anyone retires a trend whose index stopped updating.
    o.list(&[0, 1, 2], 1, 2, "stalled", 40_000_000).ok();
    let poke = |slot: u8, number: u32| ix(tredio_id(), tredio::instruction::PokeLifecycle { slot, number }, vec![r(o.s.config), w(o.registry)]);
    let p = poke(1, 2);
    o.s.w.send(&[], vec![p.clone()]).fails_with("NothingToPoke");
    o.at(t + 7_200);
    o.s.w.send(&[], vec![p]).ok();
    assert_eq!(o.slot(1).status, STATUS_RETIRED);
}

/// The registry accepted an index up to 1,000 points while the method's scale ends at 100, so a long's
/// gain had no bound the program enforced (round-5 review, I5). Now no listing or report carries more.
#[test]
fn i5_no_listing_or_report_carries_more_than_the_top_of_the_scale() {
    let mut o = Oracle::new();
    o.list(&[0, 1, 2], 0, 1, "nvidia", 100_000_001).fails_with("IndexOutOfBounds");
    o.list(&[0, 1, 2], 0, 1, "nvidia", 80_000_000).ok();
    o.at(NOW + 60);
    o.submit(&[0, 1, 2], o.report(1, NOW + 55, &[(0, 1, 100_000_001)])).ok();
    let s = o.slot(0);
    assert_eq!((s.index, s.raw), (80_000_000, 80_000_000), "past the top: skipped");
    o.at(NOW + 120);
    o.submit(&[0, 1, 2], o.report(2, NOW + 115, &[(0, 1, 100_000_000)])).ok();
    assert_eq!(o.slot(0).index, 100_000_000, "the top itself is a value");
}
