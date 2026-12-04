//! Attacks on the programs. Each test tries one way to take money that is not yours, fake a value,
//! or act with authority you do not have, and shows the program refuses it. The tests named `f<n>`
//! failed before the fix of the same number in SECURITY.md; the rest prove defences already there.
use solana_address::Address;
use solana_keypair::Keypair;
use solana_signer::Signer;
use tredio::instructions::{
    Curve, Market, OrderArgs, PerpPosition, PerpRequest, Series, BUY, GTC, IOC, OPEN_POSITION, SELL, SIDE_UP, STAGE_GRADUATED, STAGE_OPEN,
};
use tredio::state::{OwnerAction, TradingAccount};
use tredio_program_tests::kit::*;
use tredio_program_tests::oracle_kit::*;
use tredio_program_tests::series_kit::*;

const TOKEN: u64 = 1_000_000;
const P: u64 = 1_000_000;

fn listed(index: u64) -> Oracle {
    let mut o = Oracle::new();
    o.list(&[0, 1, 2], 0, 1, "jensen-huang", index).ok();
    o
}

/// A market for `series`, created and claimed in one transaction as the keeper does.
fn market_for(o: &mut Oracle, series: Address) -> Address {
    let market = Keypair::new();
    let size = 8 + std::mem::size_of::<Market>();
    let payer = o.s.w.payer.insecure_clone();
    let rent = o.s.w.svm.minimum_balance_for_rent_exemption(size);
    let create = solana_system_interface::instruction::create_account(&payer.pubkey(), &market.pubkey(), rent, size as u64, &tredio_id());
    let init = ix(tredio_id(), tredio::instruction::InitMarket {}, vec![w(series), w(market.pubkey()), rs(payer.pubkey())]);
    o.s.w.send(&[&market], vec![create, init]).ok();
    market.pubkey()
}

fn book(o: &mut Oracle) -> (Address, Address) {
    let (sent, series) = open_series(o, 0, 1, 86_400);
    sent.ok();
    let market = market_for(o, series);
    (series, market)
}

// One argument per field of the order the program takes.
#[allow(clippy::too_many_arguments)]
fn place(o: &mut Oracle, series: Address, market: Address, id: u64, acct: Address, signer: &Keypair, dir: u8, tick: u16, size: u64, tif: u8) -> Sent {
    let payer = o.s.w.payer.insecure_clone();
    let order = OrderArgs { side: SIDE_UP, dir, tick, size, tif, max_fills: 40 };
    o.s.w.send(
        &[signer],
        vec![ix(
            tredio_id(),
            tredio::instruction::Place { order },
            vec![r(o.s.config), r(o.registry), r(series), w(market), w(acct), w(position_of(&acct, id)), rs(signer.pubkey()), ws(payer.pubkey()), r(system())],
        )],
    )
}

fn cost_of(size: u64, tick: u16) -> u64 {
    size * tick as u64 * 1_000 / 1_000_000
}

fn read_market(o: &Oracle, market: Address) -> Market {
    let acc = o.s.w.svm.get_account(&market).unwrap();
    unsafe { std::ptr::read_unaligned(acc.data[8..].as_ptr() as *const Market) }
}

fn usdc(o: &Oracle, acct: &Address) -> u64 {
    o.s.w.account::<TradingAccount>(acct).usdc
}

fn withdraw(o: &Oracle, acct: Address, signer: &Keypair, amount: u64, dest: Address, token: Address) -> solana_instruction::Instruction {
    ix(
        tredio_id(),
        tredio::instruction::OwnerCall { action: OwnerAction::Withdraw { amount, destination: pk(&dest) } },
        vec![r(o.s.config), w(acct), rs(signer.pubkey()), r(ix_sysvar()), w(o.s.vault), w(dest), r(token)],
    )
}

// --- Fixes -----------------------------------------------------------------------------------

/// F1: a taker fee too small to round to a unit was free; it now rounds up to one micro-USDC.
#[test]
fn f1_the_taker_fee_rounds_up() {
    let mut o = listed(40 * P);
    let (series, market) = book(&mut o);
    let (wa, _, a) = trader(&mut o, 100 * USDC, 100 * USDC);
    let (wb, _, b) = trader(&mut o, 100 * USDC, 100 * USDC);
    mint(&mut o, series, 1, a, &wa, 10 * USDC).ok();
    place(&mut o, series, market, 1, a, &wa, SELL, 333, TOKEN, GTC).ok();
    // One lot for 333 micro-USDC: 0.3% of it is 0.999, charged as 1.
    place(&mut o, series, market, 1, b, &wb, BUY, 333, 1_000, IOC).ok();
    assert_eq!(usdc(&o, &b), 100 * USDC - 334);
    assert_eq!(read_market(&o, market).fees, 1);
}

/// F2: one-lot orders at the worst tick could fill a book's 128 places and lock every other maker
/// out. Remainders under 0.10 USDC no longer rest, and a full book gives way to a better price.
#[test]
fn f2_dust_cannot_fill_the_book() {
    let mut o = listed(40 * P);
    let (series, market) = book(&mut o);
    let (wa, _, a) = trader(&mut o, 100 * USDC, 100 * USDC);
    for _ in 0..128 {
        place(&mut o, series, market, 1, a, &wa, BUY, 1, 1_000, GTC).ok();
    }
    assert_eq!(read_market(&o, market).len[0], 0, "orders under the minimum do not rest");
    assert_eq!(usdc(&o, &a), 100 * USDC, "and lock nothing");

    // Bids worth the minimum rest; 128 of them fill the book at the worst tick inside the rest band.
    for _ in 0..128 {
        place(&mut o, series, market, 1, a, &wa, BUY, 300, 334_000, GTC).ok();
    }
    assert_eq!(read_market(&o, market).len[0], 128);
    // A better bid takes the place of the worst one, whose lock goes back to its seat.
    let (wb, _, b) = trader(&mut o, 100 * USDC, 100 * USDC);
    place(&mut o, series, market, 1, b, &wb, BUY, 400, 10 * TOKEN, GTC).ok();
    let m = read_market(&o, market);
    assert_eq!(m.len[0], 128);
    assert_eq!(m.books[0][127].tick, 400, "the new bid is the best");
    assert_eq!(m.seats[0].usdc, cost_of(334_000, 300), "the evicted bid's lock is in the attacker's seat");
    // An order no better than the worst of a full book does not rest, and the call still succeeds.
    let before = usdc(&o, &b);
    place(&mut o, series, market, 1, b, &wb, BUY, 300, 334_000, GTC).ok();
    assert_eq!(usdc(&o, &b), before);
    assert_eq!(read_market(&o, market).len[0], 128);
}

/// F3: the perp close fee and the maintenance level rounded in the trader's favour.
#[test]
fn f3_perp_close_fee_and_maintenance_round_against_the_trader() {
    // 1 contract x 33.333333 points: notional 33.333333 USDC, 0.1% = 0.0333333, charged 0.033334.
    let qty = 1_000_000_000_000_000_000u128;
    assert_eq!(tredio::instructions::close_fee(qty, 33_333_333).unwrap(), 33_334);
    // 10% maintenance of the same notional: 3.3333333 USDC, required as 3.333334.
    assert_eq!(tredio::instructions::maintenance(qty, 33_333_333).unwrap(), 3_333_334);
}

struct Perps {
    o: Oracle,
    pool: Address,
    run: u64,
}

fn perps(pool_usdc: u64) -> Perps {
    let mut o = listed(50 * P);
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

    fn request_open(&mut self, acct: Address, signer: &Keypair, margin: u64) -> Address {
        let seq = self.o.s.w.account::<TradingAccount>(&acct).perp_seq;
        let pos = pda(&[b"position", acct.as_ref(), &seq.to_le_bytes()], &tredio_id());
        let payer = self.o.s.w.payer.insecure_clone();
        let request = PerpRequest { trend_number: 1, slot: 0, is_long: true, margin, leverage_bps: 20_000, acceptable_index: 1_000 * P };
        self.o
            .s
            .w
            .send(
                &[signer],
                vec![ix(
                    tredio_id(),
                    tredio::instruction::RequestOpen { request },
                    vec![r(self.o.s.config), r(self.o.registry), w(acct), w(pos), rs(signer.pubkey()), ws(payer.pubkey()), r(system())],
                )],
            )
            .ok();
        pos
    }

    fn execute(&mut self, acct: Address, pos: Address, rent_payer: Address) -> Sent {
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
                    w(rent_payer),
                    ws(payer.pubkey()),
                    r(system()),
                ],
            )],
        )
    }
}

/// F4: a request left unexecuted past the trend's 96-checkpoint history filled at whichever old
/// checkpoint was still there, so its owner could pick the moment. It is now refunded.
#[test]
fn f4_a_request_whose_first_fill_left_the_history_is_refunded() {
    let mut p = perps(10_000 * USDC);
    let (_w, s, a) = trader(&mut p.o, 1_000 * USDC, 1_000 * USDC);
    let pos = p.request_open(a, &s, 100 * USDC);
    for i in 0..97u64 {
        p.report(50 * P + i * 10_000, 10);
    }
    let payer = p.o.s.w.payer.pubkey();
    p.execute(a, pos, payer).ok();
    assert!(p.o.s.w.svm.get_account(&pos).map(|x| x.lamports == 0).unwrap_or(true), "the request is closed, not filled");
    assert_eq!(usdc(&p.o, &a), 1_000 * USDC, "the margin is back");
}

/// F5: a retired trend's slot could be listed again after 3 days, while its 7-day series still
/// waited to settle (they voided) and its open perps could no longer settle at all.
#[test]
fn f5_a_retired_slot_waits_for_its_series() {
    let mut o = listed(40 * P);
    let (sent, series) = open_series(&mut o, 0, 1, 7 * 86_400);
    sent.ok();
    let (wa, _, a) = trader(&mut o, 100 * USDC, 100 * USDC);
    mint(&mut o, series, 1, a, &wa, 10 * USDC).ok();
    // No report for the stale window: anyone retires the trend.
    o.at(NOW + 7_200);
    o.s.w.send(&[], vec![ix(tredio_id(), tredio::instruction::PokeLifecycle { slot: 0, number: 1 }, vec![r(o.s.config), w(o.registry)])]).ok();
    o.at(NOW + 7_200 + 3 * 86_400 + 1);
    o.list(&[0, 1, 2], 0, 2, "nvidia", 40 * P).fails_with("SlotTaken");
    // At expiry the series settles at the trend's final index (a tie, so Down).
    o.at(NOW + 7 * 86_400);
    settle(&mut o, series).ok();
    let s: Series = o.s.w.account(&series);
    assert_eq!(s.outcome, tredio::instructions::DOWN);
    // Ten days after retirement the slot is free again, once the listing shows the retired trend has
    // no open perp position (it never had a perp market here).
    o.at(NOW + 7_200 + 10 * 86_400);
    o.list(&[0, 1, 2], 0, 2, "nvidia", 40 * P).fails_with("OpenPerps");
    o.list_reusing(&[0, 1, 2], 0, 2, "nvidia", 40 * P, 1).ok();
}

fn graduated() -> (Oracle, Address, Keypair, Address) {
    let mut o = listed(40 * P);
    let curve = pda(&[b"curve", &1u32.to_le_bytes()], &tredio_id());
    let mint_addr = pda(&[b"coin", &1u32.to_le_bytes()], &tredio_id());
    let payer = o.s.w.payer.insecure_clone();
    o.s.w
        .send(
            &[],
            vec![ix(
                tredio_id(),
                tredio::instruction::CreateCurve { slot: 0, trend_number: 1 },
                vec![r(o.s.config), r(o.registry), w(curve), w(mint_addr), ws(payer.pubkey()), r(token_program()), r(system())],
            )],
        )
        .ok();
    let (wa, _s, a) = trader(&mut o, 5_000 * USDC, 5_000 * USDC);
    while o.s.w.account::<Curve>(&curve).stage == STAGE_OPEN {
        let q = o.s.w.account::<Curve>(&curve).math;
        coin(&mut o, curve, a, &wa, ((q.virtual_quote + q.reserve) / 11) as u64, true).ok();
    }
    o.s.w.send(&[], vec![ix(tredio_id(), tredio::instruction::Graduate {}, vec![r(o.s.config), r(o.registry), w(curve)])]).ok();
    assert_eq!(o.s.w.account::<Curve>(&curve).stage, STAGE_GRADUATED);
    (o, curve, wa, a)
}

fn coin(o: &mut Oracle, curve: Address, acct: Address, signer: &Keypair, amount: u64, buy: bool) -> Sent {
    let payer = o.s.w.payer.pubkey();
    let n = 1u32.to_le_bytes();
    let metas = vec![
        w(o.s.config),
        r(o.registry),
        w(curve),
        r(pda(&[b"trend", &n], &tredio_id())),
        w(pda(&[b"earn", &[7u8; 32]], &tredio_id())),
        w(acct),
        w(pda(&[b"hold", acct.as_ref(), &n], &tredio_id())),
        rs(signer.pubkey()),
        ws(payer),
        r(system()),
    ];
    let data = if buy {
        ix(tredio_id(), tredio::instruction::BuyCoin { usdc_in: amount, min_out: 0 }, metas)
    } else {
        ix(tredio_id(), tredio::instruction::SellCoin { coins_in: amount, min_out: 0 }, metas)
    };
    o.s.w.send(&[signer], vec![data])
}

/// F6: the graduated pool had no price-impact limit, so a trade with no minimum (a leaked session
/// key's, say) could be sandwiched for any amount. Pool trades now keep the curve's 20% limit.
#[test]
fn f6_pool_trades_keep_the_impact_limit() {
    let (mut o, curve, wa, a) = graduated();
    let c: Curve = o.s.w.account(&curve);
    // Half the pool's USDC in one buy moves the price well over 20%.
    coin(&mut o, curve, a, &wa, (c.pool_quote / 2) as u64, true).fails_with("PriceImpact");
    // A small trade still goes through.
    coin(&mut o, curve, a, &wa, USDC, true).ok();
}

/// F7: the admin could be handed to the zero address, locking the admin out for good.
#[test]
fn f7_the_admin_cannot_be_the_zero_address() {
    let mut o = listed(40 * P);
    let admin = o.s.w.payer.insecure_clone();
    o.s.w
        .send(&[], vec![ix(tredio_id(), tredio::instruction::SetAdmin { admin: Default::default() }, vec![w(o.s.config), rs(admin.pubkey())])])
        .fails_with("ZeroAddress");
}

/// Every USDC the vault holds is owed: account balances, series backing, seats, resting bids' locks
/// and fees; and the Up supply is what positions, seats and resting asks hold.
fn assert_book_conserved(o: &Oracle, series: Address, market: Address, accts: &[Address]) {
    let m = read_market(o, market);
    let s: Series = o.s.w.account(&series);
    let c: tredio::state::Config = o.s.w.account(&o.s.config);
    let accounts: u64 = accts.iter().map(|a| usdc(o, a)).sum();
    let seats: u64 = m.seats.iter().map(|x| x.usdc).sum();
    let locks: u64 = [0usize, 2].iter().flat_map(|&b| m.books[b][..m.len[b] as usize].iter().map(|x| cost_of(x.size, x.tick)).collect::<Vec<_>>()).sum();
    assert_eq!(o.s.w.token_balance(&o.s.vault), accounts + s.backing + seats + locks + m.fees + c.fees, "vault USDC matches what is owed");
    for (side, supply, asks) in [(0usize, s.up_supply, 1usize), (1, s.down_supply, 3)] {
        let held: u64 = accts
            .iter()
            .map(|a| {
                o.s.w.svm.get_account(&position_of(a, 1)).map_or(0, |_| {
                    let p: tredio::instructions::Position = o.s.w.account(&position_of(a, 1));
                    if side == 0 {
                        p.up
                    } else {
                        p.down
                    }
                })
            })
            .sum();
        let seat: u64 = m.seats.iter().map(|x| if side == 0 { x.up } else { x.down }).sum();
        let resting: u64 = m.books[asks][..m.len[asks] as usize].iter().map(|x| x.size).sum();
        assert_eq!(supply, held + seat + resting, "side {side} supply matches what is held");
    }
}

/// `place` with the accounts of the seat it may take when every seat is taken (the owner's trading
/// account and position), as clients pass them.
#[allow(clippy::too_many_arguments)]
fn place_taking_seat(o: &mut Oracle, series: Address, market: Address, acct: Address, signer: &Keypair, side: u8, dir: u8, tick: u16, size: u64) -> Sent {
    let payer = o.s.w.payer.insecure_clone();
    let order = OrderArgs { side, dir, tick, size, tif: GTC, max_fills: 40 };
    let mut metas =
        vec![r(o.s.config), r(o.registry), r(series), w(market), w(acct), w(position_of(&acct, 1)), rs(signer.pubkey()), ws(payer.pubkey()), r(system())];
    if let Some((owner, position, _)) = seat_victim(&read_market(o, market), 1) {
        metas.extend([w(owner), w(position)]);
    }
    o.s.w.send(&[signer], vec![ix(tredio_id(), tredio::instruction::Place { order }, metas)])
}

/// V4: a seat stays taken while it holds a resting order, so 128 accounts each resting one small
/// order inside the band held every maker seat and locked every new maker out. A maker whose rest
/// locks more than the seat holding the least now takes that seat: the seat's orders are cancelled
/// and everything it held goes back to its owner's account and position, so nobody loses anything.
#[test]
fn v4_small_orders_cannot_hold_every_seat() {
    let mut o = listed(40 * P);
    let (series, market) = book(&mut o);
    // 128 accounts each rest one bid of 0.1002 USDC at 0.30, inside the band (Up is worth about 0.50).
    let mut squatters = vec![];
    for _ in 0..128 {
        let (w, a) = holder(&mut o, USDC);
        place(&mut o, series, market, 1, a, &w, BUY, 300, 334_000, GTC).ok();
        squatters.push(a);
    }
    let m = read_market(&o, market);
    assert!(m.seats.iter().all(|s| s.owner != Default::default()), "every seat is taken");
    assert_eq!(m.len[0], 128);

    // A maker resting 10 Up tokens at 0.60 (6 USDC of asks, in the band) takes the weakest seat.
    let (wm, maker) = holder(&mut o, 100 * USDC);
    mint(&mut o, series, 1, maker, &wm, 10 * USDC).ok();
    let (victim, _, lock) = seat_victim(&read_market(&o, market), 1).unwrap();
    assert_eq!(lock, cost_of(334_000, 300));
    let sent = place_taking_seat(&mut o, series, market, maker, &wm, SIDE_UP, SELL, 600, 10 * TOKEN);
    sent.ok();
    println!("place taking a seat: {} CU, {} bytes", sent.cu, sent.bytes);
    let m = read_market(&o, market);
    assert_eq!(m.len[1], 1, "the maker's ask rests");
    assert!(m.seats.iter().any(|s| s.owner == pk(&maker)), "the maker holds a seat");
    assert!(m.seats.iter().all(|s| s.owner != pk(&victim)), "the weakest seat is free of its old owner");
    assert_eq!(m.len[0], 127, "the old owner's bid is cancelled");
    assert_eq!(usdc(&o, &victim), USDC, "its lock is back in its account, in full");
    let mut all = squatters.clone();
    all.push(maker);
    assert_book_conserved(&o, series, market, &all);

    // A rest that locks no more than the weakest seat does not take it.
    let (wn, newcomer) = holder(&mut o, 100 * USDC);
    let before = read_market(&o, market).len[0];
    place_taking_seat(&mut o, series, market, newcomer, &wn, SIDE_UP, BUY, 300, 334_000).ok();
    assert_eq!(read_market(&o, market).len[0], before, "an equal lock waits");
    assert_eq!(usdc(&o, &newcomer), 100 * USDC);
}

/// V6: a perp close fills at the first report after its request; if nobody executed it while the
/// trend's 96-checkpoint history still held that report, the position went back to open. The close
/// now completes, at whichever of the oldest checkpoint still held and the latest one is worse for
/// the trader, so waiting buys the owner nothing.
#[test]
fn v6_a_pending_close_completes_after_its_report_left_the_history() {
    let mut p = perps(10_000 * USDC);
    let (_w, s, a) = trader(&mut p.o, 1_000 * USDC, 1_000 * USDC);
    let pos = p.request_open(a, &s, 100 * USDC);
    p.report(50 * P, 10);
    let payer = p.o.s.w.payer.pubkey();
    p.execute(a, pos, payer).ok();
    assert_eq!(p.o.s.w.account::<PerpPosition>(&pos).state, OPEN_POSITION);
    p.o.s
        .w
        .send(
            &[&s],
            vec![ix(
                tredio_id(),
                tredio::instruction::RequestClose { acceptable_index: 0 },
                vec![r(p.o.s.config), r(p.o.registry), w(a), w(pos), rs(s.pubkey())],
            )],
        )
        .ok();
    // 97 reports go by unexecuted: up to 58 points, then down to 52, so the history's oldest entry
    // (about 50.6) and its latest (52) are both above the first report after the request (50.5).
    for i in 0..97u64 {
        let index = if i < 80 { 50 * P + 500_000 + i * 100_000 } else { 58 * P - (i - 80) * 375_000 };
        p.report(index, 10);
    }
    let oldest = p.o.slot(0).history[p.o.slot(0).history_head as usize].index;
    let latest = p.o.slot(0).index;
    let sent = p.execute(a, pos, payer);
    sent.ok();
    assert!(p.o.s.w.svm.get_account(&pos).map(|x| x.lamports == 0).unwrap_or(true), "the close completed, the position is gone");
    let closed = sent.events::<tredio::instructions::PositionClosed>();
    assert_eq!(closed.len(), 1, "closed once");
    assert_eq!(closed[0].exit_index, oldest.min(latest), "at the worse of the oldest held and the latest index for a long");
}

/// V8: settlements were kept in a ring of the trend's last 32 captures, and anyone may open a
/// test-window series every few minutes, so while nobody settled a series for 32 such windows (8
/// hours on devnet) its capture rolled out and the series voided (0.50 a token) although the oracle
/// had reported. A capture is now held until every series that registered its expiry has settled.
#[test]
fn v8_a_captured_settlement_survives_a_week_without_the_keeper() {
    let mut o = listed(40 * P);
    let (sent, series) = open_series(&mut o, 0, 1, 86_400);
    sent.ok();
    let (wa, _, a) = trader(&mut o, 100 * USDC, 100 * USDC);
    mint(&mut o, series, 1, a, &wa, 10 * USDC).ok();
    // The first report after the expiry captures 45 points: Up wins.
    let expiry = NOW + 86_400;
    let mut run = 1;
    o.at(expiry + 30);
    o.submit(&[0, 1, 2], o.report(run, expiry + 25, &[(0, 1, 45 * P)])).ok();
    // The keeper is down. Someone opens a 10-minute series after another (anyone may), and the
    // oracle captures each one; they settle their own series, never the 24-hour one.
    let mut t = expiry + 30;
    for round in 0..40u64 {
        let (sent, short) = open_series(&mut o, 0, 1, 600);
        sent.ok();
        t += 601;
        run += 1;
        o.at(t);
        o.submit(&[0, 1, 2], o.report(run, t - 1, &[(0, 1, 45 * P + round)])).ok();
        settle(&mut o, short).ok();
    }
    // A week after the expiry, the series still settles at the value the oracle captured.
    o.at(expiry + 7 * 86_400);
    settle(&mut o, series).ok();
    let s: Series = o.s.w.account(&series);
    assert_eq!((s.outcome, s.settlement_index), (tredio::instructions::UP, 45 * P), "settled Up at the captured index, not void");
}

/// A withdrawal into the vault itself (which would take the amount off the owner's balance and
/// keep it) is refused by Anchor's duplicate mutable account check.
#[test]
fn a_withdrawal_into_the_vault_is_refused() {
    let mut o = listed(40 * P);
    let (wa, _, a) = trader(&mut o, 100 * USDC, 100 * USDC);
    let vault = o.s.vault;
    let w_ix = withdraw(&o, a, &wa, 10 * USDC, vault, token_program());
    o.s.w.send(&[&wa], vec![w_ix]).fails_with("ConstraintDuplicateMutableAccount");
    assert_eq!(usdc(&o, &a), 100 * USDC);
}

// --- Defences already in place -----------------------------------------------------------------

/// Withdrawing from an account you do not own, or with a program posing as the token program.
#[test]
fn nobody_withdraws_from_an_account_they_do_not_own() {
    let mut o = listed(40 * P);
    let (_victim_wallet, _vs, victim) = trader(&mut o, 100 * USDC, 100 * USDC);
    let thief = o.s.w.funded();
    o.s.drip(&thief, 1).ok();
    let dest = ata(&thief.pubkey(), &o.s.mint);
    let take = withdraw(&o, victim, &thief, 100 * USDC, dest, token_program());
    o.s.w.send(&[&thief], vec![take]).fails_with("NotAuthorized");
    // A gift into the victim's account does not open it to the giver either.
    o.s.deposit(victim, &thief, 1).ok();
    let take = withdraw(&o, victim, &thief, 1, dest, token_program());
    o.s.w.send(&[&thief], vec![take]).fails_with("NotAuthorized");
    // The owner with a fake token program: refused before any transfer.
    let (wa, _, a) = trader(&mut o, 10 * USDC, 10 * USDC);
    let own = ata(&wa.pubkey(), &o.s.mint);
    let fake = withdraw(&o, a, &wa, USDC, own, system());
    o.s.w.send(&[&wa], vec![fake]).fails_with("InvalidProgramId");
    assert_eq!(usdc(&o, &victim), 100 * USDC + 1);
}

/// Depositing tokens of another mint (here a series' Up tokens taken out as SPL) credits nothing.
#[test]
fn a_deposit_of_another_mint_is_refused() {
    let mut o = listed(40 * P);
    let (series, _market) = book(&mut o);
    let (wa, _, a) = trader(&mut o, 100 * USDC, 100 * USDC);
    mint(&mut o, series, 1, a, &wa, 10 * USDC).ok();
    let s: Series = o.s.w.account(&series);
    let up = s.up_mint;
    let up_ata = ata(&wa.pubkey(), &up);
    let create = spl_associated_token_account_interface::instruction::create_associated_token_account(&wa.pubkey(), &wa.pubkey(), &up, &token_program());
    o.s.w.send(&[&wa], vec![create]).ok();
    let out = ix(
        tredio_id(),
        tredio::instruction::WithdrawOutcome { amount: 5 * TOKEN },
        vec![r(o.s.config), r(series), w(up), r(a), w(position_of(&a, 1)), w(up_ata), rs(wa.pubkey()), r(token_program())],
    );
    o.s.w.send(&[&wa], vec![out]).ok();
    let deposit = ix(
        tredio_id(),
        tredio::instruction::Deposit { amount: 5 * TOKEN },
        vec![r(o.s.config), w(a), w(o.s.vault), w(up_ata), rs(wa.pubkey()), r(token_program())],
    );
    o.s.w.send(&[&wa], vec![deposit]).fails_with("ConstraintTokenMint");
    assert_eq!(usdc(&o, &a), 90 * USDC);
}

/// A registry, market or series of the attacker's own in place of the real one.
#[test]
fn substituted_accounts_are_refused() {
    let mut o = listed(40 * P);
    let (series, market) = book(&mut o);
    let (sent, other_series) = open_series(&mut o, 0, 1, 7 * 86_400);
    sent.ok();
    let other_market = market_for(&mut o, other_series);
    let (wa, _, a) = trader(&mut o, 100 * USDC, 100 * USDC);
    // Another series' market.
    place(&mut o, series, other_market, 1, a, &wa, BUY, 400, TOKEN, GTC).fails_with("WrongMarket");
    // A registry the attacker made: a program-owned account of the right size, all zeros.
    let fake = Keypair::new();
    let size = 8 + std::mem::size_of::<tredio::registry::Registry>();
    let rent = o.s.w.svm.minimum_balance_for_rent_exemption(size);
    let payer = o.s.w.payer.insecure_clone();
    o.s.w.send(&[&fake], vec![solana_system_interface::instruction::create_account(&payer.pubkey(), &fake.pubkey(), rent, size as u64, &tredio_id())]).ok();
    let m = ix(
        tredio_id(),
        tredio::instruction::MintSets { amount: USDC },
        vec![r(o.s.config), r(fake.pubkey()), w(series), w(a), w(position_of(&a, 1)), rs(wa.pubkey()), ws(payer.pubkey()), r(system())],
    );
    // Refused by its discriminator before its address is even compared with the config's.
    o.s.w.send(&[&wa], vec![m]).fails_with("AccountDiscriminatorMismatch");
    // A second market for a series that has one.
    let again = Keypair::new();
    let msize = 8 + std::mem::size_of::<Market>();
    let mrent = o.s.w.svm.minimum_balance_for_rent_exemption(msize);
    let create = solana_system_interface::instruction::create_account(&payer.pubkey(), &again.pubkey(), mrent, msize as u64, &tredio_id());
    let init = ix(tredio_id(), tredio::instruction::InitMarket {}, vec![w(series), w(again.pubkey()), rs(payer.pubkey())]);
    o.s.w.send(&[&again], vec![create, init]).fails_with("MarketExists");
    let _ = market;
}

/// A session key cannot take value out of the account: no withdrawal, no tokens or coins to a
/// wallet, no pool deposit, and no grant of more power to itself.
#[test]
fn a_session_cannot_move_value_out() {
    let mut o = listed(40 * P);
    let (series, _market) = book(&mut o);
    let (_wa, s, a) = trader(&mut o, 100 * USDC, 100 * USDC);
    mint(&mut o, series, 1, a, &s, 10 * USDC).ok();
    o.s.drip(&s, 1).ok();
    let dest = ata(&s.pubkey(), &o.s.mint);
    let take = withdraw(&o, a, &s, USDC, dest, token_program());
    o.s.w.send(&[&s], vec![take]).fails_with("NotAuthorized");
    let st: Series = o.s.w.account(&series);
    let up_ata = ata(&s.pubkey(), &st.up_mint);
    let payer = o.s.w.payer.pubkey();
    let create = spl_associated_token_account_interface::instruction::create_associated_token_account(&payer, &s.pubkey(), &st.up_mint, &token_program());
    o.s.w.send(&[], vec![create]).ok();
    let out = ix(
        tredio_id(),
        tredio::instruction::WithdrawOutcome { amount: TOKEN },
        vec![r(o.s.config), r(series), w(st.up_mint), r(a), w(position_of(&a, 1)), w(up_ata), rs(s.pubkey()), r(token_program())],
    );
    o.s.w.send(&[&s], vec![out]).fails_with("NotAuthorized");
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
    o.s.w
        .send(&[&s], vec![ix(tredio_id(), tredio::instruction::DepositPool { amount: USDC }, vec![w(pool), w(a), rs(s.pubkey())])])
        .fails_with("NotAuthorized");
    assert_eq!(usdc(&o, &a), 90 * USDC);
}

/// Winnings redeem once; sets cost their full price; a perp's rent cannot be sent elsewhere.
#[test]
fn nothing_pays_twice_or_for_free() {
    let mut o = listed(40 * P);
    let (series, _market) = book(&mut o);
    let (wa, _, a) = trader(&mut o, 100 * USDC, 100 * USDC);
    mint(&mut o, series, 1, a, &wa, 101 * USDC).fails_with("InsufficientFunds");
    mint(&mut o, series, 1, a, &wa, 10 * USDC).ok();
    // Settle Up: a report above the opening after expiry.
    o.at(NOW + 86_400 + 10);
    o.submit(&[0, 1, 2], o.report(1, NOW + 86_400 + 5, &[(0, 1, 45 * P)])).ok();
    settle(&mut o, series).ok();
    let redeem = |o: &mut Oracle, up: u64| {
        let metas = redeem_metas(series, 1, a, &wa);
        o.s.w.send(&[&wa], vec![ix(tredio_id(), tredio::instruction::RedeemWinnings { up, down: 0 }, metas)])
    };
    redeem(&mut o, 10 * TOKEN).ok();
    redeem(&mut o, 10 * TOKEN).fails_with("InsufficientTokens");
    assert_eq!(usdc(&o, &a), 100 * USDC, "paid 10, won 10, once");
}

/// A perp's rent goes only to whoever paid it, and a session's request fills only at a report
/// newer than itself.
#[test]
fn perp_rent_and_fills_cannot_be_redirected() {
    let mut p = perps(10_000 * USDC);
    let (_w, s, a) = trader(&mut p.o, 1_000 * USDC, 1_000 * USDC);
    let pos = p.request_open(a, &s, 100 * USDC);
    let thief = Keypair::new().pubkey();
    p.execute(a, pos, thief).fails_with("NotAuthorized");
    let payer = p.o.s.w.payer.pubkey();
    p.execute(a, pos, payer).fails_with("NotYet");
    p.report(51 * P, 10);
    p.execute(a, pos, payer).ok();
    let pp: PerpPosition = p.o.s.w.account(&pos);
    assert_eq!((pp.state, pp.entry_index), (OPEN_POSITION, 51 * P));
}

/// The daily cap rolls at the UTC day: a session can spend its cap just before midnight and again
/// just after (twice the cap in two minutes at most), never more within one day.
#[test]
fn a_session_cap_rolls_once_a_day() {
    let mut o = listed(40 * P);
    let midnight = (NOW / 86_400 + 1) * 86_400;
    // A report five minutes before midnight keeps the index fresh across it.
    o.at(midnight - 300);
    o.submit(&[0, 1, 2], o.report(1, midnight - 301, &[(0, 1, 40 * P)])).ok();
    let (sent, series) = open_series(&mut o, 0, 1, 86_400);
    sent.ok();
    let (_wa, s, a) = trader(&mut o, 100 * USDC, 10 * USDC);
    mint(&mut o, series, 1, a, &s, 10 * USDC).ok();
    mint(&mut o, series, 1, a, &s, 1).fails_with("DailyCapReached");
    o.at(midnight + 1);
    mint(&mut o, series, 1, a, &s, 10 * USDC).ok();
    mint(&mut o, series, 1, a, &s, 1).fails_with("DailyCapReached");
}
