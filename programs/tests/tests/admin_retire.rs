//! The release of 2026-12-07: the admin (the multisig) retires live trends now, so a whole board can
//! move to a new scale by retiring and listing again without waiting out each trend's staleness. A
//! retirement by the admin is exactly a stale retirement: at the slot's last index, from now, so its
//! series settle at that index, its perps settle at it with funding up to the retirement, and the slot
//! waits `SLOT_REUSE_AFTER`. Fails on the program before the release (no such instruction).
use solana_keypair::Keypair;
use solana_signer::Signer;
use tredio::instructions::{AdminRetiredTrend, PositionClosed, Series, UP};
use tredio::registry::{StatusChanged, SLOT_REUSE_AFTER, STATUS_RETIRED};
use tredio_program_tests::kit::*;
use tredio_program_tests::oracle_kit::*;
use tredio_program_tests::release_kit::*;
use tredio_program_tests::series_kit::*;

fn retire_ix(o: &Oracle, by: &Keypair, slot: u8, number: u32) -> solana_instruction::Instruction {
    ix(tredio_id(), tredio::instruction::RetireTrend { slot, number }, vec![r(o.s.config), w(o.registry), rs(by.pubkey())])
}

/// Three trends retired in one transaction, as the multisig batches them; a stranger is refused, and a
/// retired trend cannot be retired again.
#[test]
fn the_admin_retires_live_trends_in_one_transaction() {
    let mut o = Oracle::new();
    for (slot, number, id) in [(0u8, 1u32, "jensen-huang"), (1, 2, "nvidia"), (2, 3, "openai"), (3, 4, "spotify")] {
        o.list(&[0, 1, 2], slot, number, id, 40 * P).ok();
    }
    let admin = o.s.w.payer.insecure_clone();
    let stranger = o.s.w.funded();
    let i = retire_ix(&o, &stranger, 0, 1);
    o.s.w.send_by(&stranger, &[&stranger], vec![i]).fails_with("NotAdmin");
    let ixs = (0..3u8).map(|k| retire_ix(&o, &admin, k, k as u32 + 1)).collect();
    let sent = o.s.w.send(&[], ixs);
    sent.ok();
    println!("three admin retirements in one transaction: {} CU, {} bytes", sent.cu, sent.bytes);
    let changed = sent.events::<StatusChanged>();
    assert_eq!(changed.iter().map(|c| (c.number, c.from, c.to)).collect::<Vec<_>>(), vec![(1, 1, 3), (2, 1, 3), (3, 1, 3)]);
    assert_eq!(sent.events::<AdminRetiredTrend>().len(), 3);
    for k in 0..3 {
        assert_eq!((o.slot(k).status, o.slot(k).status_since), (STATUS_RETIRED, o.now()));
    }
    assert_eq!(o.slot(3).status, 1, "the fourth is untouched");
    let i = retire_ix(&o, &admin, 0, 1);
    o.s.w.send(&[], vec![i]).fails_with("RetiredTrend");
    let i = retire_ix(&o, &admin, 5, 9);
    o.s.w.send(&[], vec![i]).fails_with("UnknownTrend");
    // A retired trend takes no reports.
    let rep = o.report(1, o.now(), &[(0, 1, 45 * P)]);
    let sent = o.submit(&[0, 1, 2], rep);
    sent.ok();
    assert_eq!(o.slot(0).index, 40 * P);
}

/// A series of a trend the admin retired settles at its last index; a perp position settles at it, with
/// funding only up to the retirement however late it settles; and the slot is listed again only after
/// `SLOT_REUSE_AFTER` (and once its series and perps are settled).
#[test]
fn an_admin_retirement_settles_like_a_stale_one() {
    let mut p = Perps::new(10_000 * USDC);
    let (sent, series) = open_series(&mut p.o, 0, 1, 86_400);
    sent.ok();
    let (_w, s, a) = trader(&mut p.o, 1_000 * USDC, 1_000 * USDC);
    let pos = p.open(a, &s, true, 100 * USDC, 20_000, 50 * P);
    p.report(56 * P, 60).ok();
    let admin = p.o.s.w.payer.insecure_clone();
    let i = retire_ix(&p.o, &admin, 0, 1);
    let sent = p.o.s.w.send(&[], vec![i]);
    sent.ok();
    let retired_at = p.o.now();
    assert_eq!(sent.events::<AdminRetiredTrend>()[0].index, 56 * P);
    // Settling the perp a day later pays funding only up to the retirement.
    let snapshot = p.o.s.w.svm.clone();
    let now = p.settle_retired(a, pos).events::<PositionClosed>();
    p.o.s.w.svm = snapshot;
    p.o.at(retired_at + 86_400);
    let later = p.settle_retired(a, pos).events::<PositionClosed>();
    assert_eq!((later[0].exit_index, later[0].retired), (56 * P, true));
    assert_eq!((later[0].funding, later[0].payout), (now[0].funding, now[0].payout));
    // The series settles at the last index once it expires (opened at 50, so Up).
    let expiry = p.o.s.w.account::<Series>(&series).expiry;
    p.o.at(expiry);
    settle(&mut p.o, series).ok();
    let s: Series = p.o.s.w.account(&series);
    assert_eq!((s.outcome, s.settlement_index), (UP, 56 * P));
    // The slot waits SLOT_REUSE_AFTER from the retirement.
    p.o.at(retired_at + SLOT_REUSE_AFTER - 1);
    p.o.list_reusing(&[0, 1, 2], 0, 2, "nvidia", 40 * P, 1).fails_with("SlotTaken");
    p.o.at(retired_at + SLOT_REUSE_AFTER);
    p.o.list_reusing(&[0, 1, 2], 0, 2, "nvidia", 40 * P, 1).ok();
}
