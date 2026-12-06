//! Attention perps: two-step fills at the next report, the clamp-gap refusal, deadline refunds,
//! the loss order, liquidation and the open-interest cap.
use solana_address::Address;
use solana_keypair::Keypair;
use solana_signer::Signer;
use tredio::instructions::{PerpPosition, PerpRefunded, PerpRequest, Pool, PositionClosed, OPEN_POSITION, PENDING_OPEN};
use tredio::state::TradingAccount;
use tredio_program_tests::kit::*;
use tredio_program_tests::oracle_kit::*;
use tredio_program_tests::series_kit::*;

const P: u64 = 1_000_000;

struct Perps {
    o: Oracle,
    pool: Address,
    run: u64,
}

fn setup(pool_usdc: u64) -> Perps {
    let mut o = Oracle::new();
    o.list(&[0, 1, 2], 0, 1, "jensen-huang", 50 * P).ok();
    let pool = pda(&[b"pool"], &tredio_id());
    let admin = o.s.w.payer.insecure_clone();
    o.s.w
        .send(
            &[],
            vec![ix(
                tredio_id(),
                tredio::instruction::InitPool { max_oi_per_side: 1_000_000 * USDC },
                vec![r(o.s.config), w(pool), ws(admin.pubkey()), r(system())],
            )],
        )
        .ok();
    let (house, _s, acct) = trader(&mut o, pool_usdc, 0);
    o.s.w.send(&[&house], vec![ix(tredio_id(), tredio::instruction::DepositPool { amount: pool_usdc }, vec![w(pool), w(acct), rs(house.pubkey())])]).ok();
    Perps { o, pool, run: 0 }
}

impl Perps {
    fn report(&mut self, index: u64, dt: i64) {
        self.run += 1;
        let t = self.o.now() + dt;
        self.o.at(t);
        let rep = self.o.report(self.run, t, &[(0, 1, index)]);
        self.o.submit(&[0, 1, 2], rep).ok();
    }

    fn position_key(acct: &Address, seq: u64) -> Address {
        pda(&[b"position", acct.as_ref(), &seq.to_le_bytes()], &tredio_id())
    }

    fn request_open(&mut self, acct: Address, signer: &Keypair, is_long: bool, margin: u64, leverage_bps: u32, acceptable_index: u64) -> (Sent, Address) {
        let seq = self.o.s.w.account::<TradingAccount>(&acct).perp_seq;
        let pos = Self::position_key(&acct, seq);
        let payer = self.o.s.w.payer.insecure_clone();
        let req = PerpRequest { trend_number: 1, slot: 0, is_long, margin, leverage_bps, acceptable_index };
        let sent = self.o.s.w.send(
            &[signer],
            vec![ix(
                tredio_id(),
                tredio::instruction::RequestOpen { request: req },
                vec![r(self.o.s.config), r(self.o.registry), w(acct), w(pos), rs(signer.pubkey()), ws(payer.pubkey()), r(system())],
            )],
        );
        (sent, pos)
    }

    fn request_close(&mut self, acct: Address, pos: Address, signer: &Keypair, acceptable_index: u64) -> Sent {
        self.o.s.w.send(
            &[signer],
            vec![ix(
                tredio_id(),
                tredio::instruction::RequestClose { acceptable_index },
                vec![r(self.o.s.config), r(self.o.registry), w(acct), w(pos), rs(signer.pubkey())],
            )],
        )
    }

    fn execute(&mut self, acct: Address, pos: Address) -> Sent {
        let payer = self.o.s.w.payer.insecure_clone();
        let market = pda(&[b"perp", &1u32.to_le_bytes()], &tredio_id());
        let trend = pda(&[b"trend", &1u32.to_le_bytes()], &tredio_id());
        let earner = pda(&[b"earn", &[7u8; 32]], &tredio_id());
        self.o.s.w.send(
            &[],
            vec![ix(
                tredio_id(),
                tredio::instruction::ExecutePerp {},
                vec![
                    w(self.o.s.config),
                    r(self.o.registry),
                    w(self.pool),
                    w(market),
                    w(trend),
                    w(earner),
                    w(acct),
                    w(pos),
                    w(payer.pubkey()),
                    ws(payer.pubkey()),
                    r(system()),
                ],
            )],
        )
    }

    fn settle_retired(&mut self, acct: Address, pos: Address) -> Sent {
        let payer = self.o.s.w.payer.insecure_clone();
        let market = pda(&[b"perp", &1u32.to_le_bytes()], &tredio_id());
        let trend = pda(&[b"trend", &1u32.to_le_bytes()], &tredio_id());
        let earner = pda(&[b"earn", &[7u8; 32]], &tredio_id());
        self.o.s.w.send(
            &[],
            vec![ix(
                tredio_id(),
                tredio::instruction::SettleRetired {},
                vec![
                    w(self.o.s.config),
                    r(self.o.registry),
                    w(self.pool),
                    w(market),
                    w(trend),
                    w(earner),
                    w(acct),
                    w(pos),
                    w(payer.pubkey()),
                    ws(payer.pubkey()),
                    r(system()),
                ],
            )],
        )
    }

    fn usdc(&self, acct: &Address) -> u64 {
        self.o.s.w.account::<TradingAccount>(acct).usdc
    }

    fn pool(&self) -> Pool {
        self.o.s.w.account(&self.pool)
    }
}

#[test]
fn open_and_close_at_the_next_report() {
    let mut p = setup(10_000 * USDC);
    let (_w, s, a) = trader(&mut p.o, 1_000 * USDC, 1_000 * USDC);
    let (sent, pos) = p.request_open(a, &s, true, 100 * USDC, 30_000, 60 * P);
    sent.ok();
    println!("request open by session: {} CU, {} bytes", sent.cu, sent.bytes);
    assert_eq!(p.usdc(&a), 900 * USDC, "the margin is escrowed at request");
    // No newer report yet: nothing to fill at.
    p.execute(a, pos).fails_with("NotYet");
    p.report(50 * P, 30);
    let sent = p.execute(a, pos);
    sent.ok();
    println!("execute open: {} CU, {} bytes", sent.cu, sent.bytes);
    let pp: PerpPosition = p.o.s.w.account(&pos);
    assert_eq!((pp.state, pp.margin, pp.entry_index, pp.qty), (OPEN_POSITION, 99_700_897, 50 * P, 5_982_053_820_000_000_000));
    // 60% of the 299_103 fee to the pool.
    assert_eq!(p.pool().cash, 10_000 * USDC + 179_461);

    // Close at the next report after the request, at 55: pnl 5 points x 5.98 contracts.
    p.request_close(a, pos, &s, 0).ok();
    p.report(55 * P, 30);
    p.execute(a, pos).ok();
    assert!(p.o.s.w.svm.get_account(&pos).map(|x| x.lamports == 0).unwrap_or(true), "the position account is closed");
    let gained = p.usdc(&a) - 900 * USDC;
    println!("close at 55 paid {gained}");
    assert!(gained > 99_700_897 + 29_000_000 && gained < 99_700_897 + 30_000_000);
}

#[test]
fn a_known_next_move_cannot_be_traded() {
    let mut p = setup(10_000 * USDC);
    let (_w, s, a) = trader(&mut p.o, 1_000 * USDC, 1_000 * USDC);
    // From 20, a jump to 100 is clamped to 30, then 45 (50% per report): while the fill report is still
    // clamped the next reports will rise, so new longs wait.
    p.report(25 * P, 30);
    p.report(20 * P, 30);
    p.report(100 * P, 30);
    let (sent, pos) = p.request_open(a, &s, true, 100 * USDC, 30_000, 100 * P);
    sent.ok();
    p.report(100 * P, 30);
    p.execute(a, pos).ok();
    assert!(p.o.s.w.svm.get_account(&pos).map(|x| x.lamports == 0).unwrap_or(true), "refunded, not opened");
    assert_eq!(p.usdc(&a), 1_000 * USDC);
    // A short against the catch-up is allowed.
    let (sent, pos) = p.request_open(a, &s, false, 100 * USDC, 10_000, 0);
    sent.ok();
    p.report(100 * P, 30);
    p.execute(a, pos).ok();
    assert_eq!(p.o.s.w.account::<PerpPosition>(&pos).state, OPEN_POSITION);
}

#[test]
fn an_open_executed_long_after_its_deadline_refunds_instead_of_filling_at_an_old_price() {
    let mut p = setup(10_000 * USDC);
    let (_w, s, a) = trader(&mut p.o, 1_000 * USDC, 1_000 * USDC);
    let (_, pos) = p.request_open(a, &s, true, 100 * USDC, 20_000, 60 * P);
    // The next report answers it in time, but nobody executes it until well past its deadline.
    p.report(50 * P, 30);
    let deadline = p.o.s.w.account::<PerpPosition>(&pos).deadline;
    p.o.at(deadline + tredio::instructions::EXECUTE_GRACE_SECS + 1);
    p.execute(a, pos).ok();
    assert_eq!(p.usdc(&a), 1_000 * USDC, "refunded in full");
    assert!(p.o.s.w.svm.get_account(&pos).map(|x| x.data.is_empty() || x.lamports == 0).unwrap_or(true), "the request is gone");
    // Executed within the grace, the same kind of request fills at the report that answered it.
    let (_, pos) = p.request_open(a, &s, true, 100 * USDC, 20_000, 60 * P);
    p.report(50 * P, 30);
    let deadline = p.o.s.w.account::<PerpPosition>(&pos).deadline;
    p.o.at(deadline + 60);
    p.execute(a, pos).ok();
    assert_eq!(p.o.s.w.account::<PerpPosition>(&pos).state, OPEN_POSITION);
}

#[test]
fn requests_refund_after_their_deadline_and_cannot_be_cancelled() {
    let mut p = setup(10_000 * USDC);
    let (_w, s, a) = trader(&mut p.o, 1_000 * USDC, 1_000 * USDC);
    let (_, pos) = p.request_open(a, &s, true, 100 * USDC, 20_000, 60 * P);
    assert_eq!(p.o.s.w.account::<PerpPosition>(&pos).state, PENDING_OPEN);
    let t = p.o.now();
    p.o.at(t + 120);
    p.execute(a, pos).fails_with("NotYet");
    p.o.at(t + 181);
    p.execute(a, pos).ok();
    assert_eq!(p.usdc(&a), 1_000 * USDC);
    // An unacceptable fill price refunds too.
    let (_, pos) = p.request_open(a, &s, true, 100 * USDC, 20_000, 49 * P);
    p.report(50 * P, 30);
    p.execute(a, pos).ok();
    assert_eq!(p.usdc(&a), 1_000 * USDC);
}

/// A close has no deadline: with no report after it, it waits (it does not go back to open); it
/// fills at the first report after it; a short whose report left the history buys back at the
/// higher of the oldest and latest checkpoints; and a trend that retires first settles it.
#[test]
fn a_pending_close_waits_for_its_report_and_never_reopens() {
    use tredio::instructions::{LateCloseFilled, PositionClosed, PENDING_CLOSE};
    let mut p = setup(10_000 * USDC);
    let (_w, s, a) = trader(&mut p.o, 1_000 * USDC, 1_000 * USDC);
    let open = |p: &mut Perps, is_long: bool| {
        let (_, pos) = p.request_open(a, &s, is_long, 100 * USDC, 10_000, if is_long { u64::MAX } else { 0 });
        p.report(50 * P, 30);
        p.execute(a, pos).ok();
        pos
    };
    let long = open(&mut p, true);
    p.request_close(a, long, &s, 0).ok();
    let t = p.o.now();
    p.o.at(t + 600);
    p.execute(a, long).fails_with("NotYet");
    assert_eq!(p.o.s.w.account::<PerpPosition>(&long).state, PENDING_CLOSE, "still closing, not open again");
    p.report(51 * P, 1);
    let closed = p.execute(a, long).events::<PositionClosed>();
    assert_eq!(closed[0].exit_index, 51 * P);

    // A short whose first report rolled out of the history: the higher of oldest (52.0) and latest (51.1).
    let short = open(&mut p, false);
    p.request_close(a, short, &s, u64::MAX).ok();
    for i in 0..97u64 {
        p.report(if i < 50 { 52 * P - i * 20_000 } else { 51 * P + (i - 50) * 2_000 }, 10);
    }
    let sent = p.execute(a, short);
    let late = sent.events::<LateCloseFilled>();
    assert_eq!((late[0].oldest_index, late[0].latest_index, late[0].exit_index), (51_980_000, 51_092_000, 51_980_000));
    assert_eq!(sent.events::<PositionClosed>()[0].exit_index, 51_980_000);

    // A trend that retires before any report answers the close settles it at the final index.
    let long = open(&mut p, true);
    p.request_close(a, long, &s, 0).ok();
    let t = p.o.now();
    p.o.at(t + 7_200);
    p.o.s.w.send(&[], vec![ix(tredio_id(), tredio::instruction::PokeLifecycle { slot: 0, number: 1 }, vec![r(p.o.s.config), w(p.o.registry)])]).ok();
    let closed = p.execute(a, long).events::<PositionClosed>();
    assert_eq!((closed[0].exit_index, closed[0].retired), (p.o.slot(0).index, true));
}

#[test]
fn liquidation_pays_the_keeper_not_the_owner() {
    let mut p = setup(10_000 * USDC);
    let (_w, s, a) = trader(&mut p.o, 1_000 * USDC, 1_000 * USDC);
    let (_kw, _ks, keeper) = trader(&mut p.o, USDC, 0);
    let (_, pos) = p.request_open(a, &s, true, 100 * USDC, 30_000, 60 * P);
    p.report(50 * P, 30);
    p.execute(a, pos).ok();
    let liq = |p: &mut Perps, by: Address| {
        let market = pda(&[b"perp", &1u32.to_le_bytes()], &tredio_id());
        let payer = p.o.s.w.payer.insecure_clone();
        p.o.s.w.send(
            &[],
            vec![ix(
                tredio_id(),
                tredio::instruction::Liquidate {},
                vec![r(p.o.s.config), r(p.o.registry), w(p.pool), w(market), w(a), w(pos), w(by), w(payer.pubkey())],
            )],
        )
    };
    p.report(40 * P, 30);
    liq(&mut p, keeper).fails_with("NotLiquidatable");
    p.report(36_900_000, 30);
    // The owner's own account as the liquidator is refused (as a duplicate account, before the program's own check).
    assert!(liq(&mut p, a).err.is_some());
    let sent = liq(&mut p, keeper);
    sent.ok();
    println!("liquidation: {} CU", sent.cu);
    let reward = p.usdc(&keeper) - USDC;
    assert!(reward > 2_000_000 && reward < 2_300_000, "1% of notional: {reward}");
    assert_eq!(p.usdc(&a), 900 * USDC, "the owner gets nothing back");
}

/// Each side's open interest is capped at the pool's cash, times two, times the index over 100
/// points (never below a fifth), and at the pool's ceiling: with 1,000 USDC in the pool, 1,000 USDC
/// a side at 50 points, where the cap of five times the pool allowed 5,000.
#[test]
fn open_interest_per_side_scales_with_attention() {
    let mut p = setup(1_000 * USDC);
    let (_w, s, a) = trader(&mut p.o, 5_000 * USDC, 5_000 * USDC);
    let open = |p: &mut Perps, is_long: bool, margin: u64| {
        let (sent, pos) = p.request_open(a, &s, is_long, margin, 30_000, if is_long { u64::MAX } else { 0 });
        sent.ok();
        p.report(p.o.slot(0).index, 30);
        let sent = p.execute(a, pos);
        sent.ok();
        (sent.events::<PerpRefunded>(), pos)
    };
    // 400 at 3x is about 1,196 USDC: past the 1,000 a side at 50 points, so it is refunded.
    let (refunds, _) = open(&mut p, true, 400 * USDC);
    assert_eq!(refunds.iter().map(|r| (r.reason, r.margin)).collect::<Vec<_>>(), vec![(6, 400 * USDC)], "refunded at the attention-scaled cap");
    assert_eq!(p.usdc(&a), 5_000 * USDC);
    // 300 at 3x (about 897) fits; then 50 more at 3x (about 150) takes the long side past it.
    let (refunds, long) = open(&mut p, true, 300 * USDC);
    assert!(refunds.is_empty());
    assert_eq!(p.o.s.w.account::<PerpPosition>(&long).state, OPEN_POSITION);
    let (refunds, _) = open(&mut p, true, 50 * USDC);
    assert_eq!(refunds.iter().map(|r| r.reason).collect::<Vec<_>>(), vec![6]);
    // The short side has a cap of its own.
    let (refunds, short) = open(&mut p, false, 300 * USDC);
    assert!(refunds.is_empty());
    assert_eq!(p.o.s.w.account::<PerpPosition>(&short).state, OPEN_POSITION);
    // At 100 points the long side may hold twice the pool: the same 50 at 3x now fills.
    p.report(75 * P, 30);
    p.report(100 * P, 30);
    let (refunds, more) = open(&mut p, true, 50 * USDC);
    assert!(refunds.is_empty());
    assert_eq!(p.o.s.w.account::<PerpPosition>(&more).state, OPEN_POSITION);
}

/// The admin changes the pool's ceiling on each side's open interest within the bounds `init_pool`
/// keeps (1,000 to 100,000,000 USDC); nobody else can, and the new ceiling applies to the next opens.
#[test]
fn only_the_admin_sets_the_open_interest_ceiling() {
    use tredio::instructions::MaxOiChanged;
    let mut p = setup(10_000 * USDC);
    let (_w, s, a) = trader(&mut p.o, 5_000 * USDC, 5_000 * USDC);
    let set = |p: &mut Perps, by: &Keypair, max_oi_per_side: u64| {
        p.o.s.w.send_by(by, &[by], vec![ix(tredio_id(), tredio::instruction::SetMaxOi { max_oi_per_side }, vec![r(p.o.s.config), w(p.pool), rs(by.pubkey())])])
    };
    let stranger = p.o.s.w.funded();
    set(&mut p, &stranger, 5_000 * USDC).fails_with("NotAdmin");
    let admin = p.o.s.w.payer.insecure_clone();
    set(&mut p, &admin, 999 * USDC).fails_with("BadParams");
    set(&mut p, &admin, 100_000_000 * USDC + 1).fails_with("BadParams");
    assert_eq!(p.pool().max_oi_per_side, 1_000_000 * USDC, "unchanged by the refusals");

    let sent = set(&mut p, &admin, 1_000 * USDC);
    sent.ok();
    let e = sent.events::<MaxOiChanged>();
    assert_eq!((e[0].previous, e[0].max_oi_per_side), (1_000_000 * USDC, 1_000 * USDC));
    assert_eq!(p.pool().max_oi_per_side, 1_000 * USDC);
    // With 10,000 in the pool, attention allows 10,000 a side at 50 points; the ceiling allows 1,000.
    let (_, pos) = p.request_open(a, &s, true, 400 * USDC, 30_000, u64::MAX);
    p.report(50 * P, 30);
    let refunds = p.execute(a, pos).events::<PerpRefunded>();
    assert_eq!(refunds.iter().map(|r| r.reason).collect::<Vec<_>>(), vec![6]);

    set(&mut p, &admin, 100_000_000 * USDC).ok();
    let (_, pos) = p.request_open(a, &s, true, 400 * USDC, 30_000, u64::MAX);
    p.report(50 * P, 30);
    p.execute(a, pos).ok();
    assert_eq!(p.o.s.w.account::<PerpPosition>(&pos).state, OPEN_POSITION);
}

/// A pending open nobody executed before its retired trend's slot was listed again could never be
/// executed or refunded (its trend is no longer in the slot). It is refunded now.
#[test]
fn a_pending_open_is_refunded_once_its_slot_holds_another_trend() {
    let mut p = setup(10_000 * USDC);
    let (_w, s, a) = trader(&mut p.o, 1_000 * USDC, 1_000 * USDC);
    let t0 = p.o.now();
    let (sent, pos) = p.request_open(a, &s, true, 100 * USDC, 20_000, 60 * P);
    sent.ok();
    // No report: the trend goes stale, anyone retires it, and ten days later the slot takes another trend.
    p.o.at(t0 + 7_200);
    p.o.s.w.send(&[], vec![ix(tredio_id(), tredio::instruction::PokeLifecycle { slot: 0, number: 1 }, vec![r(p.o.s.config), w(p.o.registry)])]).ok();
    p.o.at(t0 + 7_200 + 10 * 86_400 + 1);
    p.o.list_reusing(&[0, 1, 2], 0, 2, "nvidia", 40 * P, 1).ok();
    let sent = p.execute(a, pos);
    sent.ok();
    assert_eq!(sent.events::<PerpRefunded>()[0].reason, 8);
    assert_eq!(p.usdc(&a), 1_000 * USDC, "the margin is back");
    assert!(p.o.s.w.svm.get_account(&pos).is_none_or(|x| x.lamports == 0), "the request is closed");
}

/// Every trend's open interest was capped against the whole pool, with no total across trends, so
/// many trends together could ask the pool for many times its cash (third review, G2). The live
/// trends now share it: one side of one trend may hold the pool times 2 over the live trends,
/// scaled by attention.
#[test]
fn live_trends_share_the_pool_so_each_side_together_stays_within_twice_its_cash() {
    let mut p = setup(10_000 * USDC);
    for (slot, number, id) in [(1u8, 2u32, "nvidia"), (2, 3, "openai"), (3, 4, "spotify")] {
        p.o.list(&[0, 1, 2], slot, number, id, 50 * P).ok();
    }
    assert_eq!(p.o.live_count(), 4);
    // At 50 points with four live trends, one side of one trend may hold 10,000 x 2 / 4 x 0.5 = 2,500 USDC.
    let (_w, s, a) = trader(&mut p.o, 5_000 * USDC, 5_000 * USDC);
    let (sent, too_big) = p.request_open(a, &s, true, 1_000 * USDC, 30_000, 60 * P);
    sent.ok();
    p.report(50 * P, 30);
    let sent = p.execute(a, too_big);
    sent.ok();
    assert_eq!(sent.events::<PerpRefunded>()[0].reason, 6, "about 3,000 USDC of notional is past the shared cap");
    let (sent, fits) = p.request_open(a, &s, true, 700 * USDC, 30_000, 60 * P);
    sent.ok();
    p.report(50 * P, 30);
    p.execute(a, fits).ok();
    let pp: PerpPosition = p.o.s.w.account(&fits);
    assert_eq!(pp.state, OPEN_POSITION, "about 2,090 USDC of notional fits");
}

/// The cap bounded each side's notional, while a long can gain its contracts times the room to the top of
/// the scale, many times its notional near the bottom (round-5 review, I4). A long is now capped by what
/// it could gain; a short of the same size, whose gain is its notional, is not.
#[test]
fn i4_a_long_near_the_bottom_of_the_scale_is_capped_by_what_it_could_gain() {
    let mut p = setup(10_000 * USDC);
    for i in [25, 15, 10] {
        p.report(i * P, 30);
    }
    assert_eq!(p.o.slot(0).index, 10 * P);
    // At 10 points with one live trend, each side may ask the pool for 10,000 x 2 x 0.2 = 4,000 USDC.
    let (_w, s, a) = trader(&mut p.o, 2_000 * USDC, 2_000 * USDC);
    // About 600 USDC of notional is 60 contracts, which could gain 60 x 90 = 5,400 USDC: refused.
    let (sent, big_long) = p.request_open(a, &s, true, 200 * USDC, 30_000, 11 * P);
    sent.ok();
    p.report(10 * P, 30);
    let sent = p.execute(a, big_long);
    sent.ok();
    assert_eq!(sent.events::<PerpRefunded>()[0].reason, 6, "a long that could gain 5,400 USDC is past the cap");
    // The same short could gain at most its notional, about 600 USDC: it opens.
    let (sent, short) = p.request_open(a, &s, false, 200 * USDC, 30_000, 9 * P);
    sent.ok();
    // A long that could gain under 4,000 USDC (about 42 contracts) opens beside it.
    let (sent, small_long) = p.request_open(a, &s, true, 140 * USDC, 30_000, 11 * P);
    sent.ok();
    p.report(10 * P, 30);
    p.execute(a, short).ok();
    p.execute(a, small_long).ok();
    assert_eq!(p.o.s.w.account::<PerpPosition>(&short).state, OPEN_POSITION);
    let long: PerpPosition = p.o.s.w.account(&small_long);
    assert_eq!(long.state, OPEN_POSITION);
    let gain = long.qty * 90 / 1_000_000_000_000_000_000;
    assert!(gain * USDC as u128 <= 4_000 * USDC as u128 && gain >= 3_500, "could gain {gain} USDC");
}

/// Two 3x longs; the trend falls under the floor and retires on the report that answers A's close.
/// Returns the funding A's late close and B's settlement each paid.
fn retirement_funding(delay: i64) -> (i64, i64) {
    let mut p = setup(100_000 * USDC);
    let (_wa, sa, a) = trader(&mut p.o, 10_000 * USDC, 10_000 * USDC);
    let (_wb, sb, b) = trader(&mut p.o, 10_000 * USDC, 10_000 * USDC);
    let (sent, pa) = p.request_open(a, &sa, true, 1_000 * USDC, 30_000, 100 * P);
    sent.ok();
    let (sent, pb) = p.request_open(b, &sb, true, 1_000 * USDC, 30_000, 100 * P);
    sent.ok();
    p.report(50 * P, 10);
    p.execute(a, pa).ok();
    p.execute(b, pb).ok();
    for i in [25, 13, 7, 4] {
        p.report(i * P, 60);
    }
    for _ in 0..6 {
        p.report(4 * P, 600);
    }
    p.request_close(a, pa, &sa, 0).ok();
    p.report(4 * P, 1_800);
    assert_eq!(p.o.slot(0).status, 3, "retired by the report that answers A's close");
    let t = p.o.now();
    p.o.at(t + delay);
    let fa = p.execute(a, pa).events::<PositionClosed>()[0].funding;
    let fb = p.settle_retired(b, pb).events::<PositionClosed>()[0].funding;
    (fa, fb)
}

/// A close answered by a report on a trend that retired before anyone executed it accrued funding up
/// to when it was executed, and the positions settled after it paid that too (round-4 review).
#[test]
fn funding_of_a_retired_trend_stops_at_retirement_however_late_a_close_runs() {
    let soon = retirement_funding(1);
    let late = retirement_funding(86_400);
    assert_eq!(late, soon, "a day's delay changes nobody's funding");
}
