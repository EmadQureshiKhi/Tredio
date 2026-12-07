//! The release of 2026-12-07, oracle side. P1: a report's run id may not run further ahead of the
//! chain's clock (in milliseconds) than `RUN_ID_LEAD_MS`, so no threshold of keys can push the
//! registry's last run id near the largest number and stop every later report (L7). P2: the enclave
//! rule: with an attested signer named, a report it signed is normal, a report without it is accepted
//! only after it has signed nothing for the fallback window and is held within the fallback bound of
//! each trend's anchor, and a listing always needs it. Every test here fails on the program before
//! the release (no such instruction, or the old program accepts what is refused here).
use solana_signer::Signer;
use tredio::ext::DEFAULT_FALLBACK_AFTER;
use tredio::registry::{FallbackReport, IndexUpdated, ReportProcessed, RUN_ID_LEAD_MS};
use tredio_program_tests::kit::*;
use tredio_program_tests::oracle_kit::*;
use tredio_program_tests::release_kit::*;
use tredio_program_tests::series_kit::*;

fn listed() -> Oracle {
    let mut o = Oracle::new();
    o.list(&[0, 1, 2], 0, 1, "jensen-huang", 50 * P).ok();
    o
}

/// L7: a run id near the largest number, signed by a threshold, used to be accepted and would have
/// stopped every later report. Ids are the coordinator's clock in milliseconds; one further ahead of
/// the chain's clock than the lead is refused.
#[test]
fn p1_a_run_id_ahead_of_the_clock_is_refused() {
    let mut o = listed();
    let now = o.now();
    let clock_ms = now as u64 * 1_000;
    let far = o.report(u64::MAX - 1, now, &[(0, 1, 51 * P)]);
    o.submit(&[0, 1, 2], far).fails_with("RunIdAhead");
    let ahead = o.report(clock_ms + RUN_ID_LEAD_MS + 1, now, &[(0, 1, 51 * P)]);
    o.submit(&[0, 1, 2], ahead).fails_with("RunIdAhead");
    // At the lead it is accepted, and the next report needs a higher id, which the clock allows a
    // second later at the latest.
    let at = o.report(clock_ms + RUN_ID_LEAD_MS, now, &[(0, 1, 51 * P)]);
    o.submit(&[0, 1, 2], at).ok();
    o.at(now + 1);
    let next = o.report(clock_ms + RUN_ID_LEAD_MS + 1, now + 1, &[(0, 1, 52 * P)]);
    o.submit(&[0, 1, 2], next).ok();
    assert_eq!(o.slot(0).index, 52 * P);
}

/// The rule names a member of the signer set; turning it on starts its window. Reports without the
/// attested signer are refused until it has signed nothing for the window, then accepted as fallback
/// reports held within 20% of the trend's anchor, which two fallback reports in a row cannot walk.
#[test]
fn p2_reports_need_the_attested_signer_until_it_falls_silent() {
    let mut o = listed();
    let (_k3, k4) = (signer_key(&o, 3), signer_key(&o, 4));
    extend_registry(&mut o);
    let enclave = k4;
    let outsider = anchor_lang::prelude::Pubkey::new_from_array([9u8; 32]);
    set_enclave_rule(&mut o, outsider, 0, 0).fails_with("AttestedNotInSet");
    let stranger = o.s.w.funded();
    set_enclave_rule_by(&mut o, &stranger, enclave, 0, 0).fails_with("NotAdmin");
    set_enclave_rule(&mut o, enclave, 0, 0).ok();
    let e = registry_ext(&o).unwrap();
    assert_eq!((e.attested, e.attested_signed_at, e.fallback_after()), (enclave, o.now(), DEFAULT_FALLBACK_AFTER));

    let mut run = 1u64;
    let mut report = |o: &mut Oracle, signers: &[usize], index: u64, dt: i64| {
        run += 1;
        let t = o.now() + dt;
        o.at(t);
        let rep = o.report(run, t, &[(0, 1, index)]);
        o.submit(signers, rep)
    };
    // Without the enclave, inside its window: refused.
    report(&mut o, &[0, 1, 2], 51 * P, 10).fails_with("EnclaveRequired");
    // With it: normal, and the index it signed is the trend's anchor.
    let sent = report(&mut o, &[0, 1, 4], 55 * P, 10);
    sent.ok();
    assert!(sent.events::<FallbackReport>().is_empty());
    assert_eq!((registry_ext(&o).unwrap().anchor_index[0], o.slot(0).index), (55 * P, 55 * P));
    // 299 seconds of silence: still refused; at 300 the fallback is accepted, held within 20% of 55.
    report(&mut o, &[0, 1, 2], 80 * P, 299).fails_with("EnclaveRequired");
    let sent = report(&mut o, &[0, 1, 2], 80 * P, 1);
    sent.ok();
    let fb = sent.events::<FallbackReport>();
    assert_eq!((fb.len(), fb[0].updated), (1, 1));
    assert_eq!(sent.events::<IndexUpdated>()[0].index, 66 * P, "55 + 20% (the move clamp alone would allow 80)");
    assert_eq!(sent.events::<ReportProcessed>()[0].updated, 1, "the existing event is unchanged");
    // A second fallback report cannot step further from the anchor, up or down.
    let sent = report(&mut o, &[1, 2, 3], 90 * P, 60);
    sent.ok();
    assert_eq!(o.slot(0).index, 66 * P);
    report(&mut o, &[0, 2, 3], 10 * P, 60).ok();
    assert_eq!(o.slot(0).index, 44 * P, "55 - 20%");
    // The enclave signs again: a normal report, which may move as far as the move clamp lets it.
    let sent = report(&mut o, &[0, 1, 4], 60 * P, 60);
    sent.ok();
    assert!(sent.events::<FallbackReport>().is_empty());
    assert_eq!(o.slot(0).index, 60 * P);
    assert_eq!(registry_ext(&o).unwrap().fallback_reports, 3);
    // And its window starts again.
    report(&mut o, &[0, 1, 2], 61 * P, 10).fails_with("EnclaveRequired");
}

/// A listing always needs the attested signer while the rule is on, and records the anchor; with the
/// rule off a listing clears whatever anchor its slot held.
#[test]
fn p2_listings_need_the_attested_signer() {
    let mut o = listed();
    let (_k3, k4) = (signer_key(&o, 3), signer_key(&o, 4));
    extend_registry(&mut o);
    set_enclave_rule(&mut o, k4, 0, 0).ok();
    o.list(&[0, 1, 2], 1, 2, "nvidia", 40 * P).fails_with("EnclaveRequired");
    o.list(&[0, 1, 4], 1, 2, "nvidia", 40 * P).ok();
    let e = registry_ext(&o).unwrap();
    assert_eq!((e.anchor_number[1], e.anchor_index[1]), (2, 40 * P));
    set_enclave_rule(&mut o, Default::default(), 0, 0).ok();
    o.list(&[0, 1, 2], 2, 3, "openai", 30 * P).ok();
    assert_eq!(registry_ext(&o).unwrap().anchor_number[2], 0);
}

/// A series expiring while the enclave is silent still settles: its first fallback report comes within
/// the settlement tolerance (the window is bounded by it), and that report is held within the bound.
#[test]
fn p2_a_series_expiring_while_the_enclave_is_silent_still_settles() {
    let mut o = listed();
    let (_k3, k4) = (signer_key(&o, 3), signer_key(&o, 4));
    extend_registry(&mut o);
    set_enclave_rule(&mut o, k4, 0, 0).ok();
    let (sent, series) = open_series(&mut o, 0, 1, 600);
    sent.ok();
    let s: tredio::instructions::Series = o.s.w.account(&series);
    // The enclave signs a report 100 s in, then nothing more.
    let t = o.now() + 100;
    o.at(t);
    o.submit(&[0, 1, 4], o.report(2, t, &[(0, 1, 50 * P)])).ok();
    // Just past expiry, 500 s after its last signature: the fallback report settles the series.
    let t = s.expiry + 10;
    o.at(t);
    let sent = o.submit(&[0, 1, 2], o.report(3, t, &[(0, 1, 90 * P)]));
    sent.ok();
    assert_eq!(sent.events::<FallbackReport>().len(), 1);
    assert_eq!(o.slot(0).index, 60 * P, "held within 20% of 50");
    settle(&mut o, series).ok();
    let s: tredio::instructions::Series = o.s.w.account(&series);
    assert_eq!(s.outcome, tredio::instructions::UP, "settled at the fallback report, not voided");
    assert!(t - s.expiry <= params().settlement_tolerance);
}

/// The rule follows the signer set: the set may not drop the attested signer while the rule is on (the
/// rotation script clears or renames it in the same proposal), the window stays within the settlement
/// tolerance, and the setters need the registry extended.
#[test]
fn p2_the_rule_follows_the_signer_set_and_the_settlement_tolerance() {
    let mut o = listed();
    let (k3, k4) = (signer_key(&o, 3), signer_key(&o, 4));
    if !extended() {
        set_enclave_rule(&mut o, k4, 0, 0).fails_with("NotExtended");
    }
    extend_registry(&mut o);
    let tolerance = params().settlement_tolerance;
    set_enclave_rule(&mut o, k4, tolerance + 1, 0).fails_with("BadParams");
    set_enclave_rule(&mut o, k4, 29, 0).fails_with("BadParams");
    set_enclave_rule(&mut o, k4, 0, 99).fails_with("BadParams");
    set_enclave_rule(&mut o, k4, tolerance, 9_000).ok();
    // set_params may not lower the tolerance under the window.
    let admin = o.s.w.payer.insecure_clone();
    let mut p = params();
    p.settlement_tolerance = tolerance - 1;
    let lower = ix(tredio_id(), tredio::instruction::SetParams { params: p }, vec![r(o.s.config), w(o.registry), rs(admin.pubkey())]);
    o.s.w.send(&[], vec![lower]).fails_with("BadParams");
    // The set may not drop the attested signer; it may change otherwise.
    set_signers(&mut o, &[0, 1, 2, 3], 3).fails_with("AttestedNotInSet");
    set_signers(&mut o, &[0, 1, 2, 4], 3).ok();
    // Clearing the rule (or naming the new key) lets the next set drop it.
    set_enclave_rule(&mut o, Default::default(), 0, 0).ok();
    set_signers(&mut o, &[0, 1, 2, 3], 3).ok();
    set_enclave_rule(&mut o, k4, 0, 0).fails_with("AttestedNotInSet");
    set_enclave_rule(&mut o, k3, 0, 0).ok();
}
