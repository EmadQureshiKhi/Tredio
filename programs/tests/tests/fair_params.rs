//! The release of 2026-12-07, P3: the fair-value model's parameters (log-variance per second, index
//! changes per second and log drift per second) are the registry's, set by the admin; zero is today's
//! constant. The model anchors session orders and bounds where orders rest, so a resting ask in the
//! band under today's model can leave it once the admin sets a fading drift (K5, H4). Fails on the
//! program before the release (no such instruction).
use solana_keypair::Keypair;
use solana_signer::Signer;
use tredio::instructions::{OrderArgs, BUY, GTC, SELL, SIDE_UP};
use tredio::math::{MAX_DRIFT_PER_SEC_WAD, MAX_VARIANCE_PER_SEC_WAD};
use tredio_program_tests::kit::*;
use tredio_program_tests::oracle_kit::*;
use tredio_program_tests::release_kit::*;
use tredio_program_tests::series_kit::*;

fn market(o: &mut Oracle, series: solana_address::Address) -> solana_address::Address {
    let m = Keypair::new();
    let size = 8 + std::mem::size_of::<tredio::instructions::Market>();
    let payer = o.s.w.payer.insecure_clone();
    let rent = o.s.w.svm.minimum_balance_for_rent_exemption(size);
    let create = solana_system_interface::instruction::create_account(&payer.pubkey(), &m.pubkey(), rent, size as u64, &tredio_id());
    o.s.w.send(&[&m], vec![create, ix(tredio_id(), tredio::instruction::InitMarket {}, vec![w(series), w(m.pubkey()), rs(payer.pubkey())])]).ok();
    m.pubkey()
}

#[test]
fn p3_the_admin_sets_the_fair_value_parameters_and_the_book_follows_them() {
    let mut o = Oracle::new();
    o.list(&[0, 1, 2], 0, 1, "jensen-huang", 50 * P).ok();
    let (sent, series) = open_series(&mut o, 0, 1, 86_400);
    sent.ok();
    let id = 1u64;
    let m = market(&mut o, series);
    // A maker holding Up rests an ask at 0.70: in the band (at most 0.25 over today's value, about 0.50).
    let (wallet, acct) = holder(&mut o, 100 * USDC);
    mint(&mut o, series, id, acct, &wallet, 10 * USDC).ok();
    let payer = o.s.w.payer.insecure_clone();
    let place = |o: &mut Oracle, dir: u8, tick: u16| {
        let order = OrderArgs { side: SIDE_UP, dir, tick, size: 1_000_000, tif: GTC, max_fills: 1 };
        let metas =
            vec![r(o.s.config), r(o.registry), r(series), w(m), w(acct), w(position_of(&acct, id)), rs(wallet.pubkey()), ws(payer.pubkey()), r(system())];
        o.s.w.send(&[&wallet], vec![ix(tredio_id(), tredio::instruction::Place { order }, metas)])
    };
    place(&mut o, SELL, 700).ok();
    let prune = |o: &mut Oracle| {
        let mk: tredio::instructions::Market = {
            let a = o.s.w.svm.get_account(&m).unwrap();
            unsafe { std::ptr::read_unaligned(a.data[8..].as_ptr() as *const tredio::instructions::Market) }
        };
        let seq = mk.books[1][..mk.len[1] as usize].last().map(|x| x.seq).unwrap();
        o.s.w.send(
            &[],
            vec![ix(tredio_id(), tredio::instruction::PruneOrder { side: SIDE_UP, dir: SELL, seq }, vec![r(o.s.config), r(o.registry), r(series), w(m)])],
        )
    };
    prune(&mut o).fails_with("OrderInBand");

    if !extended() {
        let admin = o.s.w.payer.insecure_clone();
        set_fair_params_by(&mut o, &admin, 0, 0, -MAX_DRIFT_PER_SEC_WAD).fails_with("NotExtended");
    }
    extend_registry(&mut o);
    // Extended with every parameter at zero, nothing changes.
    prune(&mut o).fails_with("OrderInBand");
    let admin = o.s.w.payer.insecure_clone();
    let stranger = Keypair::new();
    o.s.w.svm.airdrop(&stranger.pubkey(), 1_000_000_000).unwrap();
    set_fair_params_by(&mut o, &stranger, 0, 0, -1).fails_with("NotAdmin");
    set_fair_params_by(&mut o, &admin, MAX_VARIANCE_PER_SEC_WAD + 1, 0, 0).fails_with("BadParams");
    set_fair_params_by(&mut o, &admin, 0, 0, -MAX_DRIFT_PER_SEC_WAD - 1).fails_with("BadParams");
    // A fade of one a day in log terms: Up at the money is worth about 0.05 over a day, so the ask
    // at 0.70 is far above the band and anyone may prune it.
    set_fair_params_by(&mut o, &admin, 0, 0, -MAX_DRIFT_PER_SEC_WAD).ok();
    let e = registry_ext(&o).unwrap();
    assert_eq!((e.variance_per_sec_wad, e.changes_per_sec_wad, e.drift_per_sec_wad), (0, 0, -MAX_DRIFT_PER_SEC_WAD));
    prune(&mut o).ok();
    // A bid far under today's value rests under the fading model.
    place(&mut o, BUY, 100).ok();
    // At the bounds of variance and drift, placing and pruning never overflow.
    set_fair_params_by(&mut o, &admin, MAX_VARIANCE_PER_SEC_WAD, 0, MAX_DRIFT_PER_SEC_WAD).ok();
    place(&mut o, SELL, 990).ok();
    // Back to today's model.
    set_fair_params_by(&mut o, &admin, 0, 0, 0).ok();
    place(&mut o, SELL, 700).ok();
    prune(&mut o).fails_with("OrderInBand");
}
