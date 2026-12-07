//! Fuzzing the compiled program in LiteSVM: random sequences of mints, redemptions, book orders,
//! cancels, oracle reports, perp requests, fills, closes, liquidations and added margin, coin buys
//! and sells on the curve and in its graduated pool, pool deposits, withdrawals and deposits, and
//! outcome tokens taken out to wallets and brought back, across several traders. After every step
//! the invariants must hold:
//! - the vault's USDC equals everything the program owes (accounts, series backing, seats, resting
//!   bids' locks, fees, the pool and its margin, escrowed perp requests, curation rewards, the
//!   coin curve's reserves and its graduated pool);
//! - each side's supply equals what positions, wallets, seats and resting asks hold;
//! - the book is never crossed;
//! - the pool's margin equals the margin of open positions, and each side's open interest equals
//!   its open positions;
//! - every open fills only while its side's notional at the fill index stays within the cap: the
//!   pool's cash times two times the index over 100 points (at least a fifth), and the admin's
//!   ceiling, which the sequence changes at random (out-of-bounds values must be refused);
//! - every coin sold is held by someone and the curve can buy all of them back; after graduation,
//!   holdings plus the pool's coins never change;
//! - a pending perp close never goes back to open (the fuzzer's closes accept any price), however
//!   long it waits: bursts of reports roll the trend's history past the report it fills at;
//!
//! and no balance ever goes negative (every balance is unsigned and every change is checked).
//! A second sequence fills all 128 maker seats and lets makers take the weakest seat from each other.
//! `FUZZ_RUNS` sets the number of sequences (default 6), `FUZZ_STEPS` their length (default 60).
use rand::{Rng, SeedableRng};
use solana_address::Address;
use solana_keypair::Keypair;
use solana_signer::Signer;
use std::cell::{Cell, RefCell};
use std::collections::HashSet;
use tredio::instructions::{
    exposure, oi_cap, Curve, Earner, Holding, Market, OrderArgs, PerpMarket, PerpPosition, PerpRefunded, PerpRequest, Pool, Position, PositionClosed, PositionOpened,
    Series,
    MAX_MAX_OI_PER_SIDE, MIN_MAX_OI_PER_SIDE, SEATS, STAGE_GRADUATED,
};
use tredio::registry::MAX_INDEX;
use tredio::state::{Config, TradingAccount};
use tredio::ext::{RULE_HAIRCUT, RULE_OPEN_FILLS};
use tredio_program_tests::kit::*;
use tredio_program_tests::oracle_kit::*;
use tredio_program_tests::release_kit::{deposit_insurance_ix, extend_pool, extend_registry, marker_of, pool_ext, reconcile_ix, set_perp_rules};
use tredio_program_tests::series_kit::*;

struct Fuzz {
    o: Oracle,
    series: Address,
    market: Address,
    pool: Address,
    curve: Address,
    traders: Vec<(Keypair, Address)>,
    run: u64,
    index: u64,
    t: i64,
    /// Holdings plus the pool's coins, fixed once the curve graduates.
    coins_after_graduation: Cell<Option<u128>>,
    /// Perp positions waiting to close at the last check.
    closing: RefCell<HashSet<Address>>,
}

fn market_of(o: &Oracle, m: &Address) -> Market {
    let acc = o.s.w.svm.get_account(m).unwrap();
    unsafe { std::ptr::read_unaligned(acc.data[8..].as_ptr() as *const Market) }
}

impl Fuzz {
    fn new() -> Self {
        Self::new_with(false, 2_000 * USDC)
    }

    /// With `rules`, the registry and pool are extended and every perp rule is on (the haircut, opens
    /// that always fill, a 10% insurance share of fees); `pool_usdc` is the house's pool deposit.
    fn new_with(rules: bool, pool_usdc: u64) -> Self {
        let mut o = Oracle::new();
        o.list(&[0, 1, 2], 0, 1, "fuzz-trend", 40_000_000).ok();
        let (sent, series) = open_series(&mut o, 0, 1, 86_400);
        sent.ok();
        let market = Keypair::new();
        let size = 8 + std::mem::size_of::<Market>();
        let payer = o.s.w.payer.insecure_clone();
        let rent = o.s.w.svm.minimum_balance_for_rent_exemption(size);
        let create = solana_system_interface::instruction::create_account(&payer.pubkey(), &market.pubkey(), rent, size as u64, &tredio_id());
        o.s.w.send(&[&market], vec![create, ix(tredio_id(), tredio::instruction::InitMarket {}, vec![w(series), w(market.pubkey()), rs(payer.pubkey())])]).ok();
        let pool = pda(&[b"pool"], &tredio_id());
        o.s.w
            .send(
                &[],
                vec![ix(
                    tredio_id(),
                    tredio::instruction::InitPool { max_oi_per_side: 1_000_000 * USDC },
                    vec![r(o.s.config), w(pool), ws(payer.pubkey()), r(system())],
                )],
            )
            .ok();
        let mut traders = vec![];
        for _ in 0..4 {
            let (w, _s, a) = trader(&mut o, 5_000 * USDC, 0);
            traders.push((w, a));
        }
        // Each trader's wallet can hold the series' Up and Down tokens as SPL.
        for (w_, _) in &traders {
            for m in [pda(&[b"up", &sid(1)], &tredio_id()), pda(&[b"down", &sid(1)], &tredio_id())] {
                let a = ata(&w_.pubkey(), &m);
                o.s.w
                    .send(
                        &[],
                        vec![solana_instruction::Instruction::new_with_bytes(
                            ata_program(),
                            &[1],
                            vec![ws(payer.pubkey()), w(a), r(w_.pubkey()), r(m), r(system()), r(token_program())],
                        )],
                    )
                    .ok();
            }
        }
        let (hw, ha) = (traders[0].0.insecure_clone(), traders[0].1);
        o.s.w.send(&[&hw], vec![ix(tredio_id(), tredio::instruction::DepositPool { amount: pool_usdc }, vec![w(pool), w(ha), rs(hw.pubkey())])]).ok();
        if rules {
            extend_registry(&mut o);
            extend_pool(&mut o.s.w);
            o.s.w.send(&[], vec![reconcile_ix(&o, 0, 1)]).ok();
            set_perp_rules(&mut o, RULE_HAIRCUT | RULE_OPEN_FILLS, 1_000).ok();
        }
        let n = 1u32.to_le_bytes();
        let curve = pda(&[b"curve", &n], &tredio_id());
        let coin_mint = pda(&[b"coin", &n], &tredio_id());
        o.s.w
            .send(
                &[],
                vec![ix(
                    tredio_id(),
                    tredio::instruction::CreateCurve { slot: 0, trend_number: 1 },
                    vec![r(o.s.config), r(o.registry), w(curve), w(coin_mint), ws(payer.pubkey()), r(token_program()), r(system())],
                )],
            )
            .ok();
        Fuzz {
            o,
            series,
            market: market.pubkey(),
            pool,
            curve,
            traders,
            run: 0,
            index: 40_000_000,
            t: NOW,
            coins_after_graduation: Cell::new(None),
            closing: RefCell::new(HashSet::new()),
        }
    }

    /// A report moving the index by up to 15% either way.
    fn drift(&mut self, rng: &mut rand::rngs::StdRng) {
        let move_bps: i64 = rng.gen_range(-1500..1500);
        let next = ((self.index as i64) + (self.index as i64) * move_bps / 10_000).clamp(10_000, MAX_INDEX as i64) as u64;
        self.report(next);
    }

    fn report(&mut self, index: u64) {
        self.run += 1;
        self.t += 20;
        self.o.at(self.t);
        let rep = self.o.report(self.run, self.t, &[(0, 1, index)]);
        if self.o.submit(&[0, 1, 2], rep).err.is_none() {
            self.index = self.o.slot(0).index;
        }
    }

    fn positions(&self) -> Vec<(Address, PerpPosition)> {
        let mut out = vec![];
        for (_, a) in &self.traders {
            let seq = self.o.s.w.account::<TradingAccount>(a).perp_seq;
            for s in 0..seq {
                let p = pda(&[b"position", a.as_ref(), &s.to_le_bytes()], &tredio_id());
                if let Some(acc) = self.o.s.w.svm.get_account(&p) {
                    if acc.lamports > 0 && acc.data.len() > 8 {
                        out.push((p, self.o.s.w.account::<PerpPosition>(&p)));
                    }
                }
            }
        }
        out
    }

    #[allow(dead_code)]
    fn perp_market(&self) -> Option<PerpMarket> {
        let pm = pda(&[b"perp", &1u32.to_le_bytes()], &tredio_id());
        self.o.s.w.svm.get_account(&pm).filter(|x| x.lamports > 0).map(|_| self.o.s.w.account(&pm))
    }

    /// The keeper's execute of `pos` (owned by `owner`), naming its count marker.
    fn execute(&mut self, owner: Address, pos: Address) -> Sent {
        let payer = self.o.s.w.payer.pubkey();
        let n = 1u32.to_le_bytes();
        let metas = vec![
            w(self.o.s.config),
            r(self.o.registry),
            w(self.pool),
            w(pda(&[b"perp", &n], &tredio_id())),
            w(pda(&[b"trend", &n], &tredio_id())),
            w(pda(&[b"earn", &[7u8; 32]], &tredio_id())),
            w(owner),
            w(pos),
            w(payer),
            ws(payer),
            r(system()),
            w(marker_of(&pos)),
        ];
        self.o.s.w.send(&[], vec![ix(tredio_id(), tredio::instruction::ExecutePerp {}, metas)])
    }

    fn liquidate(&mut self, owner: Address, pos: Address, by: Address) -> Sent {
        let payer = self.o.s.w.payer.pubkey();
        let market = pda(&[b"perp", &1u32.to_le_bytes()], &tredio_id());
        let metas = vec![r(self.o.s.config), r(self.o.registry), w(self.pool), w(market), w(owner), w(pos), w(by), w(payer), w(marker_of(&pos))];
        self.o.s.w.send(&[], vec![ix(tredio_id(), tredio::instruction::Liquidate {}, metas)])
    }

    fn holding(&self, a: &Address) -> u64 {
        let h = pda(&[b"hold", a.as_ref(), &1u32.to_le_bytes()], &tredio_id());
        self.o.s.w.svm.get_account(&h).filter(|x| x.lamports > 0).map(|_| self.o.s.w.account::<Holding>(&h).coins).unwrap_or(0)
    }

    fn coin_metas(&self, acct: Address, signer: &Keypair) -> Vec<solana_instruction::AccountMeta> {
        let n = 1u32.to_le_bytes();
        vec![
            w(self.o.s.config),
            r(self.o.registry),
            w(self.curve),
            r(pda(&[b"trend", &n], &tredio_id())),
            w(pda(&[b"earn", &[7u8; 32]], &tredio_id())),
            w(acct),
            w(pda(&[b"hold", acct.as_ref(), &n], &tredio_id())),
            rs(signer.pubkey()),
            ws(self.o.s.w.payer.pubkey()),
            r(system()),
        ]
    }

    fn check(&self, step: usize, what: &str) {
        let m = market_of(&self.o, &self.market);
        let s: Series = self.o.s.w.account(&self.series);
        let c: Config = self.o.s.w.account(&self.o.s.config);
        let pool: Pool = self.o.s.w.account(&self.pool);
        let accounts: u64 = self.traders.iter().map(|(_, a)| self.o.s.w.account::<TradingAccount>(a).usdc).sum();
        let seats: u64 = m.seats.iter().map(|x| x.usdc).sum();
        let locks: u64 =
            [0usize, 2].iter().flat_map(|&b| m.books[b][..m.len[b] as usize].iter().map(|o| o.size / 1_000 * o.tick as u64).collect::<Vec<_>>()).sum();
        let escrow: u64 = self.positions().iter().filter(|(_, p)| p.state == 0).map(|(_, p)| p.margin).sum();
        let earner = pda(&[b"earn", &[7u8; 32]], &tredio_id());
        let curation = self.o.s.w.svm.get_account(&earner).map(|_| self.o.s.w.account::<Earner>(&earner).claimable).unwrap_or(0);
        let cv: Curve = self.o.s.w.account(&self.curve);
        let coin_usdc = u64::try_from(cv.math.reserve + cv.math.floor_reserve + cv.math.graduation_liquidity + cv.pool_quote).unwrap();
        // The pool's own cash is its cash less what it paid beyond it (the deficit); insurance is held too.
        let ext = pool_ext(&self.o.s.w);
        let (insurance, deficit) = ext.as_ref().map_or((0, 0), |e| (e.insurance, e.deficit));
        let owed = accounts + s.backing + seats + locks + m.fees + c.fees + pool.cash + pool.total_margin + escrow + curation + coin_usdc + insurance - deficit;
        assert_eq!(self.o.s.w.token_balance(&self.o.s.vault), owed, "step {step} ({what}): vault USDC equals what is owed");
        if let Some(e) = &ext {
            // Every open position here was filled after the aggregates began, so all are counted: the
            // aggregates equal the sums over them, and the haircut never found them inconsistent.
            let open: Vec<PerpPosition> = self.positions().into_iter().map(|(_, p)| p).filter(|p| p.state == 1 || p.state == 2).collect();
            for (side, agg) in [(true, &e.slots[0].long), (false, &e.slots[0].short)] {
                let ps: Vec<&PerpPosition> = open.iter().filter(|p| p.is_long == side).collect();
                assert_eq!(agg.qty.u(), ps.iter().map(|p| p.qty).sum::<u128>(), "step {step} ({what}): counted contracts");
                assert_eq!(agg.entry.u(), ps.iter().map(|p| p.qty * p.entry_index as u128).sum::<u128>(), "step {step} ({what}): contracts times entry");
                assert_eq!(agg.count as usize, ps.len(), "step {step} ({what}): counted positions");
                // Funding owed as of the slot's sync, within rounding of the sum of each position's.
                let cum = agg.synced.i();
                let each: i128 = ps.iter().map(|p| tredio::instructions::funding_owed(p.qty, cum - p.entry_funding).unwrap()).sum();
                assert!((agg.owed.i() - each).abs() <= ps.len() as i128 + 64, "step {step} ({what}): funding owed {} vs {each}", agg.owed.i());
            }
            assert_eq!(e.counted as usize, open.len(), "step {step} ({what}): counted in all");
            assert!(e.rules == 0 || e.rules & RULE_HAIRCUT != 0, "step {step} ({what}): the haircut stayed on");
        }

        // A pending close completes (or is liquidated or settled), never goes back to open.
        let positions = self.positions();
        for (a, p) in &positions {
            assert!(!(p.state == 1 && self.closing.borrow().contains(a)), "step {step} ({what}): a pending close went back to open");
        }
        *self.closing.borrow_mut() = positions.iter().filter(|(_, p)| p.state == 2).map(|(a, _)| *a).collect();

        // The pool holds exactly the open positions' margin, and open interest is their size.
        let open: Vec<PerpPosition> = positions.into_iter().map(|(_, p)| p).filter(|p| p.state == 1 || p.state == 2).collect();
        assert_eq!(pool.total_margin, open.iter().map(|p| p.margin).sum::<u64>(), "step {step} ({what}): pool margin equals open positions' margin");
        let pm = pda(&[b"perp", &1u32.to_le_bytes()], &tredio_id());
        if self.o.s.w.svm.get_account(&pm).is_some_and(|x| x.lamports > 0) {
            let mk: PerpMarket = self.o.s.w.account(&pm);
            let side = |long: bool| open.iter().filter(|p| p.is_long == long).map(|p| p.qty).sum::<u128>();
            assert_eq!((mk.long_qty, mk.short_qty), (side(true), side(false)), "step {step} ({what}): open interest equals open positions");
        }

        // Every coin sold is held, and the curve can buy them all back; after graduation the coins
        // in holdings and in the pool only change hands.
        let held: u128 = self.traders.iter().map(|(_, a)| self.holding(a) as u128).sum();
        if cv.stage == STAGE_GRADUATED {
            let total = held + cv.pool_coins;
            match self.coins_after_graduation.get() {
                None => self.coins_after_graduation.set(Some(total)),
                Some(t) => assert_eq!(total, t, "step {step} ({what}): holdings plus pool coins are conserved"),
            }
        } else {
            assert_eq!(held, cv.math.sold, "step {step} ({what}): every coin sold is held");
            assert!(cv.math.solvent(), "step {step} ({what}): the curve can buy back every coin sold");
        }
        for (side, supply, ask_book) in [(0usize, s.up_supply, 1usize), (1, s.down_supply, 3)] {
            let held: u64 = self
                .traders
                .iter()
                .map(|(_, a)| {
                    let p = pda(&[b"pos", a.as_ref(), &1u64.to_le_bytes()], &tredio_id());
                    self.o
                        .s
                        .w
                        .svm
                        .get_account(&p)
                        .map(|_| {
                            let x: Position = self.o.s.w.account(&p);
                            if side == 0 {
                                x.up
                            } else {
                                x.down
                            }
                        })
                        .unwrap_or(0)
                })
                .sum();
            let mint = pda(&[if side == 0 { b"up".as_slice() } else { b"down".as_slice() }, &sid(1)], &tredio_id());
            let in_wallets: u64 = self
                .traders
                .iter()
                .map(|(w_, _)| {
                    let a = ata(&w_.pubkey(), &mint);
                    self.o.s.w.svm.get_account(&a).map_or(0, |_| self.o.s.w.token_balance(&a))
                })
                .sum();
            let seat: u64 = m.seats.iter().map(|x| if side == 0 { x.up } else { x.down }).sum();
            let resting: u64 = m.books[ask_book][..m.len[ask_book] as usize].iter().map(|o| o.size).sum();
            assert_eq!(supply, held + in_wallets + seat + resting, "step {step} ({what}): side {side} supply equals what is held");
            let bids = &m.books[ask_book - 1][..m.len[ask_book - 1] as usize];
            let asks = &m.books[ask_book][..m.len[ask_book] as usize];
            if let (Some(b), Some(a)) = (bids.last(), asks.last()) {
                assert!(b.tick < a.tick, "step {step} ({what}): book side {side} crossed ({} >= {})", b.tick, a.tick);
            }
        }
    }
}

#[test]
fn random_sequences_keep_the_invariants() {
    sequences(false);
}

/// The same sequences with the registry and pool extended and every perp rule on (the haircut, opens
/// that always fill, an insurance share of fees, insurance deposits among the steps, swings of four
/// reports the same way from near the top of the scale) against a smaller pool: the vault still equals
/// what is owed (the pool's cash less its deficit, plus insurance), and the aggregates equal the sums
/// over the open positions. The open-interest cap keeps these random books solvent, so closes priced
/// in a shortfall are rare here (the run prints how many); the property below and `pool_rules.rs` build
/// shortfalls and deficits on purpose.
#[test]
fn random_sequences_keep_the_invariants_with_every_rule_on() {
    sequences(true);
}

fn sequences(rules: bool) {
    let runs: u64 = std::env::var("FUZZ_RUNS").ok().and_then(|v| v.parse().ok()).unwrap_or(6);
    let steps: usize = std::env::var("FUZZ_STEPS").ok().and_then(|v| v.parse().ok()).unwrap_or(60);
    let mut total = 0;
    let mut sent_ok = 0;
    let (mut opened, mut capped, mut cut) = (0u32, 0u32, 0u32);
    let mut by: std::collections::BTreeMap<&str, (u32, u32)> = Default::default();
    for seed in 0..runs {
        let mut f = if rules { Fuzz::new_with(true, 600 * USDC) } else { Fuzz::new() };
        let mut rng = rand::rngs::StdRng::seed_from_u64(seed);
        if rules {
            // Near the top of the scale shorts may hold twice the pool, so a crash can leave it short.
            f.report(60_000_000);
            f.report(90_000_000);
        }
        f.check(0, "start");
        for step in 1..=steps {
            let i = rng.gen_range(0..f.traders.len());
            let (wallet, acct) = (f.traders[i].0.insecure_clone(), f.traders[i].1);
            let payer = f.o.s.w.payer.insecure_clone();
            let what;
            let sent = match rng.gen_range(0..18) {
                0 | 1 => {
                    what = "mint";
                    mint(&mut f.o, f.series, 1, acct, &wallet, rng.gen_range(1..200) * USDC)
                }
                2 => {
                    what = "redeem";
                    let m = redeem_metas(f.series, 1, acct, &wallet);
                    f.o.s.w.send(&[&wallet], vec![ix(tredio_id(), tredio::instruction::RedeemSets { amount: rng.gen_range(1..100) * USDC }, m)])
                }
                3 | 4 => {
                    what = "place";
                    let order = OrderArgs {
                        side: rng.gen_range(0..2),
                        dir: rng.gen_range(0..2),
                        tick: rng.gen_range(300..700),
                        size: rng.gen_range(1..50) * 1_000_000,
                        tif: rng.gen_range(0..3),
                        max_fills: rng.gen_range(1..10),
                    };
                    let metas = vec![
                        r(f.o.s.config),
                        r(f.o.registry),
                        r(f.series),
                        w(f.market),
                        w(acct),
                        w(position_of(&acct, 1)),
                        rs(wallet.pubkey()),
                        ws(payer.pubkey()),
                        r(system()),
                    ];
                    f.o.s.w.send(&[&wallet], vec![ix(tredio_id(), tredio::instruction::Place { order }, metas)])
                }
                5 => {
                    what = "cancel";
                    let m = market_of(&f.o, &f.market);
                    let b = rng.gen_range(0..4usize);
                    let n = m.len[b] as usize;
                    if n == 0 {
                        continue;
                    }
                    let o = m.books[b][rng.gen_range(0..n)];
                    let metas = vec![r(f.series), w(f.market), w(acct), w(position_of(&acct, 1)), rs(wallet.pubkey())];
                    f.o.s.w.send(
                        &[&wallet],
                        vec![ix(tredio_id(), tredio::instruction::Cancel { side: (b / 2) as u8, dir: if b % 2 == 0 { 0 } else { 1 }, seq: o.seq }, metas)],
                    )
                }
                6 => {
                    what = "collect";
                    let metas = vec![r(f.series), w(f.market), w(acct), w(position_of(&acct, 1)), ws(payer.pubkey()), r(system())];
                    f.o.s.w.send(&[], vec![ix(tredio_id(), tredio::instruction::Collect {}, metas)])
                }
                7 if rules && rng.gen_bool(0.3) => {
                    // A swing: four reports the same way, each as far as the move clamp allows.
                    let up = rng.gen_bool(0.4);
                    for _ in 0..4 {
                        let next = if up { f.index.saturating_mul(3) / 2 } else { f.index / 2 }.clamp(10_000, MAX_INDEX);
                        f.report(next);
                    }
                    f.check(step, "swing");
                    total += 1;
                    continue;
                }
                7 => {
                    f.drift(&mut rng);
                    continue;
                }
                9 if rng.gen_bool(0.15) => {
                    // The keeper is away for a while: enough reports to roll the trend's 96-checkpoint
                    // history past every pending request, which must then refund (opens) or still
                    // complete (closes).
                    for _ in 0..97 {
                        f.drift(&mut rng);
                    }
                    f.check(step, "report burst");
                    total += 1;
                    continue;
                }
                8 => {
                    what = "perp request";
                    let seq = f.o.s.w.account::<TradingAccount>(&acct).perp_seq;
                    let pos = pda(&[b"position", acct.as_ref(), &seq.to_le_bytes()], &tredio_id());
                    let long = rng.gen_bool(0.5);
                    let req = PerpRequest {
                        trend_number: 1,
                        slot: 0,
                        is_long: long,
                        // Now and then a size near the open interest cap, so the cap is reached.
                        margin: if rng.gen_bool(0.2) { rng.gen_range(200..1_000) } else { rng.gen_range(2..200) } * USDC,
                        leverage_bps: rng.gen_range(10_000..=30_000),
                        acceptable_index: if long { u64::MAX } else { 0 },
                    };
                    f.o.s.w.send(
                        &[&wallet],
                        vec![ix(
                            tredio_id(),
                            tredio::instruction::RequestOpen { request: req },
                            vec![r(f.o.s.config), r(f.o.registry), w(acct), w(pos), rs(wallet.pubkey()), ws(payer.pubkey()), r(system())],
                        )],
                    )
                }
                10 | 11 => {
                    what = "coin buy";
                    let c: Curve = f.o.s.w.account(&f.curve);
                    // Up to about 9% of the curve's quote, or of the pool's: near the impact limit.
                    let quote = if c.stage == STAGE_GRADUATED { c.pool_quote } else { c.math.virtual_quote + c.math.reserve };
                    let max = (quote / 11).max(2 * USDC as u128) as u64;
                    let usdc_in = if rng.gen_bool(0.3) { max } else { rng.gen_range(USDC..=max) };
                    let m = f.coin_metas(acct, &wallet);
                    f.o.s.w.send(&[&wallet], vec![ix(tredio_id(), tredio::instruction::BuyCoin { usdc_in, min_out: 0 }, m)])
                }
                12 => {
                    what = "coin sell";
                    let have = f.holding(&acct);
                    if have == 0 {
                        continue;
                    }
                    let coins_in = if rng.gen_bool(0.3) { have } else { rng.gen_range(1..=have) };
                    let m = f.coin_metas(acct, &wallet);
                    f.o.s.w.send(&[&wallet], vec![ix(tredio_id(), tredio::instruction::SellCoin { coins_in, min_out: 0 }, m)])
                }
                13 => {
                    what = if rng.gen_bool(0.5) { "graduate" } else { "sync floor" };
                    let metas = vec![r(f.o.s.config), r(f.o.registry), w(f.curve)];
                    let i = if what == "graduate" {
                        ix(tredio_id(), tredio::instruction::Graduate {}, metas)
                    } else {
                        ix(tredio_id(), tredio::instruction::SyncFloor {}, metas)
                    };
                    f.o.s.w.send(&[], vec![i])
                }
                14 if rng.gen_bool(0.2) => {
                    // The admin moves the ceiling on each side's open interest, sometimes out of bounds.
                    what = "set max oi";
                    let before: Pool = f.o.s.w.account(&f.pool);
                    let max_oi_per_side = rng.gen_range(500..6_000) * USDC;
                    let sent = f.o.s.w.send(
                        &[],
                        vec![ix(tredio_id(), tredio::instruction::SetMaxOi { max_oi_per_side }, vec![r(f.o.s.config), w(f.pool), rs(payer.pubkey())])],
                    );
                    let after: Pool = f.o.s.w.account(&f.pool);
                    let in_bounds = (MIN_MAX_OI_PER_SIDE..=MAX_MAX_OI_PER_SIDE).contains(&max_oi_per_side);
                    assert_eq!(sent.err.is_none(), in_bounds, "step {step}: a ceiling is accepted exactly within its bounds");
                    assert_eq!(
                        after.max_oi_per_side,
                        if in_bounds { max_oi_per_side } else { before.max_oi_per_side },
                        "step {step}: the ceiling is the one accepted"
                    );
                    assert_eq!((after.cash, after.total_margin), (before.cash, before.total_margin), "step {step}: a ceiling moves no USDC");
                    sent
                }
                // With the rules on, now and then a little insurance and no pool deposits, so the pool
                // runs short and closes are priced against its balance sheet.
                14 if rules => {
                    if rng.gen_bool(0.7) {
                        continue;
                    }
                    what = "insurance deposit";
                    let amount = rng.gen_range(1..20) * USDC;
                    f.o.s.w.send(&[&wallet], vec![deposit_insurance_ix(acct, &wallet.pubkey(), amount)])
                }
                14 => {
                    what = "pool deposit";
                    let amount = rng.gen_range(1..100) * USDC;
                    f.o.s.w.send(&[&wallet], vec![ix(tredio_id(), tredio::instruction::DepositPool { amount }, vec![w(f.pool), w(acct), rs(wallet.pubkey())])])
                }
                15 => {
                    let dest = ata(&wallet.pubkey(), &f.o.s.mint);
                    if rng.gen_bool(0.5) {
                        what = "withdraw";
                        let amount = rng.gen_range(1..300) * USDC;
                        f.o.s.w.send(
                            &[&wallet],
                            vec![ix(
                                tredio_id(),
                                tredio::instruction::OwnerCall { action: tredio::state::OwnerAction::Withdraw { amount, destination: pk(&dest) } },
                                vec![r(f.o.s.config), w(acct), rs(wallet.pubkey()), r(ix_sysvar()), w(f.o.s.vault), w(dest), r(token_program())],
                            )],
                        )
                    } else {
                        what = "deposit";
                        let amount = rng.gen_range(1..300) * USDC;
                        f.o.s.deposit(acct, &wallet, amount)
                    }
                }
                16 => {
                    what = "add margin";
                    let ps: Vec<_> = f.positions().into_iter().filter(|(_, p)| p.state == 1 && p.account.to_bytes() == acct.to_bytes()).collect();
                    if ps.is_empty() {
                        continue;
                    }
                    let (pos, _) = ps[rng.gen_range(0..ps.len())];
                    let amount = rng.gen_range(1..50) * USDC;
                    f.o.s.w.send(
                        &[&wallet],
                        vec![ix(tredio_id(), tredio::instruction::AddMargin { amount }, vec![w(acct), w(pos), w(f.pool), rs(wallet.pubkey())])],
                    )
                }
                17 => {
                    // Outcome tokens out to the trader's wallet, or back into a position (any
                    // trader's: anyone holding them may deposit them into an account).
                    let up = rng.gen_bool(0.5);
                    let mint = pda(&[if up { b"up".as_slice() } else { b"down".as_slice() }, &sid(1)], &tredio_id());
                    let tokens = ata(&wallet.pubkey(), &mint);
                    let amount = rng.gen_range(1..40) * 1_000_000;
                    if rng.gen_bool(0.5) {
                        what = "outcome out";
                        let metas =
                            vec![r(f.o.s.config), r(f.series), w(mint), r(acct), w(position_of(&acct, 1)), w(tokens), rs(wallet.pubkey()), r(token_program())];
                        f.o.s.w.send(&[&wallet], vec![ix(tredio_id(), tredio::instruction::WithdrawOutcome { amount }, metas)])
                    } else {
                        what = "outcome back";
                        let held = f.o.s.w.token_balance(&tokens);
                        if held == 0 {
                            continue;
                        }
                        let amount = (amount.min(held) / 1_000).max(1) * 1_000;
                        let amount = amount.min(held);
                        let to = f.traders[rng.gen_range(0..f.traders.len())].1;
                        f.o.s.w.send(&[&wallet], vec![deposit_outcome_ix(f.series, 1, mint, to, tokens, &wallet.pubkey(), &payer.pubkey(), amount)])
                    }
                }
                _ => {
                    // The keeper's work: fill, close or liquidate a position.
                    what = "perp keeper";
                    let ps = f.positions();
                    if ps.is_empty() {
                        continue;
                    }
                    let (p, d) = &ps[rng.gen_range(0..ps.len())];
                    let owner = d.account;
                    let owner = solana_address::Address::new_from_array(owner.to_bytes());
                    let market = pda(&[b"perp", &1u32.to_le_bytes()], &tredio_id());
                    if d.state == 1 && rng.gen_bool(0.5) {
                        if rng.gen_bool(0.5) {
                            let w = f.traders.iter().find(|t| t.1 == owner).unwrap().0.insecure_clone();
                            f.o.s.w.send(
                                &[&w],
                                vec![ix(
                                    tredio_id(),
                                    tredio::instruction::RequestClose { acceptable_index: if d.is_long { 0 } else { u64::MAX } },
                                    vec![r(f.o.s.config), r(f.o.registry), w_(owner), w_(*p), rs(w.pubkey())],
                                )],
                            )
                        } else {
                            let liq = f.traders.iter().find(|t| t.1 != owner).unwrap().1;
                            let sent = f.liquidate(owner, *p, liq);
                            cut += sent.events::<tredio::instructions::HaircutApplied>().len() as u32;
                            sent
                        }
                    } else {
                        let pool_before: Pool = f.o.s.w.account(&f.pool);
                        let deficit_before = pool_ext(&f.o.s.w).map_or(0, |e| e.deficit);
                        let sent = f.execute(owner, *p);
                        if d.state == 2 && sent.err.is_none() {
                            assert!(f.o.s.w.svm.get_account(p).is_none_or(|x| x.lamports == 0), "step {step}: an executed pending close completed");
                        }
                        if rules {
                            assert!(sent.events::<tredio::instructions::SocializedLoss>().is_empty(), "step {step}: the haircut shares shortfalls");
                        }
                        cut += sent.events::<tredio::instructions::HaircutApplied>().len() as u32;
                        // An open fills only within its side's cap, at the fill index, on the pool's own cash as it stood.
                        let live = f.o.live_count();
                        for o in sent.events::<PositionOpened>() {
                            let mk: PerpMarket = f.o.s.w.account(&market);
                            let side = if o.is_long { mk.long_qty } else { mk.short_qty };
                            let cash = pool_before.cash.saturating_sub(deficit_before);
                            let cap = oi_cap(cash as u128, pool_before.max_oi_per_side as u128, o.entry_index, live).unwrap();
                            assert!(exposure(o.is_long, side, o.entry_index).unwrap() <= cap, "step {step}: an open filled past its side's cap");
                            opened += 1;
                        }
                        capped += sent.events::<PerpRefunded>().iter().filter(|r| r.reason == 6).count() as u32;
                        sent
                    }
                }
            };
            let e = by.entry(what).or_default();
            e.0 += 1;
            if sent.err.is_none() {
                sent_ok += 1;
                e.1 += 1;
            }
            f.check(step, what);
            total += 1;
        }
    }
    for (k, (n, ok)) in &by {
        println!("  {k}: {ok} of {n} accepted");
    }
    println!("  perp opens filled: {opened}, refunded at the open interest cap: {capped}, closes and liquidations priced in a shortfall: {cut}");
    println!("{total} random steps ({sent_ok} accepted by the program) kept every invariant");
}

/// P4's acceptance: the same set of closes, at the same report, pays every position the same in any
/// order. Each sequence lifts the index near the top of the scale (where shorts may hold twice the
/// pool), opens random longs and shorts against a small pool, moves the index (mostly down, so the
/// shorts' claims can pass the pool's assets), lets the keeper liquidate what it can, then requests
/// closes of a random set of the rest, losers included, all answered by one report at the current
/// index; from that state the closes run in three random orders. Every position must be paid the same
/// in each, up to one unit (0.000001 USDC) of rounding per close, and the invariants must hold.
///
/// Claims are linear in equity, so a position under water that nobody liquidated counts against the
/// claims at its negative equity until it closes. Sequences that skip the keeper's liquidations and
/// close such a position are counted, and their largest difference is printed: that is the limit the
/// haircut states (the keeper liquidates promptly), not a case it promises to price the same.
#[test]
fn the_same_closes_in_any_order_pay_the_same() {
    let runs: u64 = std::env::var("FUZZ_RUNS").ok().and_then(|v| v.parse().ok()).unwrap_or(6);
    let (mut sets, mut short_sets, mut deficit_sets, mut closes, mut largest) = (0u32, 0u32, 0u32, 0u32, 0u64);
    let (mut underwater_sets, mut underwater_largest) = (0u32, 0u64);
    for seed in 0..runs * 2 {
        let mut f = Fuzz::new_with(true, 300 * USDC);
        let mut rng = rand::rngs::StdRng::seed_from_u64(7_000 + seed);
        f.report(60_000_000);
        f.report(90_000_000);
        // Random opens across the traders, filled at one report.
        let mut requested = vec![];
        for _ in 0..rng.gen_range(3..9) {
            let k = rng.gen_range(0..f.traders.len());
            let (wallet, acct) = (f.traders[k].0.insecure_clone(), f.traders[k].1);
            let seq = f.o.s.w.account::<TradingAccount>(&acct).perp_seq;
            let pos = pda(&[b"position", acct.as_ref(), &seq.to_le_bytes()], &tredio_id());
            let long = rng.gen_bool(0.2);
            let req = PerpRequest {
                trend_number: 1,
                slot: 0,
                is_long: long,
                margin: rng.gen_range(20..200) * USDC,
                leverage_bps: rng.gen_range(10_000..=30_000),
                acceptable_index: if long { u64::MAX } else { 0 },
            };
            let payer = f.o.s.w.payer.insecure_clone();
            let metas = vec![r(f.o.s.config), r(f.o.registry), w(acct), w(pos), rs(wallet.pubkey()), ws(payer.pubkey()), r(system())];
            if f.o.s.w.send(&[&wallet], vec![ix(tredio_id(), tredio::instruction::RequestOpen { request: req }, metas)]).err.is_none() {
                requested.push((acct, pos));
            }
        }
        f.report(f.index);
        for (acct, pos) in &requested {
            f.execute(*acct, *pos).ok();
        }
        for _ in 0..rng.gen_range(2..7) {
            let next = if rng.gen_bool(0.8) { f.index * rng.gen_range(45..85) / 100 } else { f.index * rng.gen_range(105..140) / 100 };
            f.report(next.clamp(10_000, MAX_INDEX));
        }
        let liquidated = rng.gen_bool(0.75);
        if liquidated {
            for (p, d) in f.positions() {
                let owner = Address::new_from_array(d.account.to_bytes());
                let by = f.traders.iter().find(|t| t.1 != owner).unwrap().1;
                let _ = f.liquidate(owner, p, by);
            }
        }
        let open: Vec<(Address, PerpPosition)> = f.positions().into_iter().filter(|(_, d)| d.state == 1).collect();
        if open.is_empty() {
            continue;
        }
        let mut chosen: Vec<(Address, PerpPosition)> = open.into_iter().filter(|_| rng.gen_bool(0.7)).collect();
        if chosen.is_empty() {
            continue;
        }
        for (p, d) in &chosen {
            let owner = Address::new_from_array(d.account.to_bytes());
            let wallet = f.traders.iter().find(|t| t.1 == owner).unwrap().0.insecure_clone();
            let acceptable_index = if d.is_long { 0 } else { u64::MAX };
            let metas = vec![r(f.o.s.config), r(f.o.registry), w(owner), w(*p), rs(wallet.pubkey())];
            f.o.s.w.send(&[&wallet], vec![ix(tredio_id(), tredio::instruction::RequestClose { acceptable_index }, metas)]).ok();
        }
        f.report(f.index);
        let base = f.o.s.w.svm.clone();
        let mut results: Vec<std::collections::BTreeMap<Address, u64>> = vec![];
        let (mut short_here, mut underwater_here, mut deficit_here) = (false, false, false);
        for round in 0..3 {
            f.o.s.w.svm = base.clone();
            // A random order (Fisher-Yates).
            for i in (1..chosen.len()).rev() {
                chosen.swap(i, rng.gen_range(0..=i));
            }
            let mut paid = std::collections::BTreeMap::new();
            for (p, d) in &chosen {
                let owner = Address::new_from_array(d.account.to_bytes());
                let sent = f.execute(owner, *p);
                sent.ok();
                let c = &sent.events::<PositionClosed>()[0];
                paid.insert(*p, c.payout);
                short_here |= !sent.events::<tredio::instructions::HaircutApplied>().is_empty();
                deficit_here |= pool_ext(&f.o.s.w).is_some_and(|e| e.deficit > 0);
                underwater_here |= (d.margin as i64 + c.pnl - c.funding) < 0;
            }
            f.check(round, "closes in some order");
            results.push(paid);
        }
        let diff = results[1..].iter().flat_map(|r| r.iter().map(|(k, v)| v.abs_diff(results[0][k]))).max().unwrap_or(0);
        if underwater_here && !liquidated {
            underwater_sets += 1;
            underwater_largest = underwater_largest.max(diff);
            continue;
        }
        assert!(diff <= chosen.len() as u64, "seed {seed}: closes paid differently by order ({diff} units over {} closes)", chosen.len());
        sets += 1;
        closes += chosen.len() as u32;
        largest = largest.max(diff);
        short_sets += short_here as u32;
        deficit_sets += deficit_here as u32;
    }
    println!("{sets} sets of closes ({closes} closes, {short_sets} priced in a shortfall, {deficit_sets} paid beyond the pool's cash) paid the same in three orders; largest difference {largest} units");
    println!("{underwater_sets} sets closed a position under water nobody had liquidated; largest difference there {underwater_largest} units");
    assert!(runs < 3 || short_sets > 0, "some sets were priced in a shortfall");
    assert!(runs < 3 || deficit_sets > 0, "some sets ran the pool into a deficit");
}

/// Every maker seat taken: 128 more accounts rest an order each, then random makers place with the
/// accounts of the seat they would take (the right one, another seat's, or none), cancel, collect,
/// mint and trade while the index moves. The invariants above hold after every step, so taking a
/// seat never loses or makes anyone's USDC or tokens.
#[test]
fn random_seat_contests_keep_the_invariants() {
    let runs: u64 = std::env::var("FUZZ_RUNS").ok().and_then(|v| v.parse().ok()).unwrap_or(6);
    let steps: usize = std::env::var("FUZZ_STEPS").ok().and_then(|v| v.parse().ok()).unwrap_or(60);
    let (mut total, mut taken) = (0, 0);
    for seed in 0..runs.div_ceil(4) {
        let mut f = Fuzz::new();
        let mut rng = rand::rngs::StdRng::seed_from_u64(1_000 + seed);
        let payer = f.o.s.w.payer.insecure_clone();
        let place = |f: &mut Fuzz, wallet: &Keypair, acct: Address, order: OrderArgs, victim: Option<(Address, Address)>| {
            let mut metas = vec![
                r(f.o.s.config),
                r(f.o.registry),
                r(f.series),
                w(f.market),
                w(acct),
                w(position_of(&acct, 1)),
                rs(wallet.pubkey()),
                ws(payer.pubkey()),
                r(system()),
            ];
            if let Some((a, p)) = victim {
                metas.extend([w(a), w(p)]);
            }
            f.o.s.w.send(&[wallet], vec![ix(tredio_id(), tredio::instruction::Place { order }, metas)])
        };
        // Bids under 0.49 and asks over 0.51, all inside the band: nothing crosses, every seat fills.
        for k in 0..SEATS {
            let (wallet, acct) = holder(&mut f.o, 20 * USDC);
            mint(&mut f.o, f.series, 1, acct, &wallet, 5 * USDC).ok();
            let bid = k % 2 == 0;
            let order = OrderArgs {
                side: rng.gen_range(0..2),
                dir: if bid { 0 } else { 1 },
                tick: if bid { rng.gen_range(300..490) } else { rng.gen_range(511..700) },
                size: rng.gen_range(1..5) * 1_000_000,
                tif: 0,
                max_fills: 1,
            };
            place(&mut f, &wallet, acct, order, None).ok();
            f.traders.push((wallet, acct));
        }
        assert!(market_of(&f.o, &f.market).seats.iter().all(|s| s.owner != Default::default()), "every seat is taken");
        f.check(0, "seats full");
        for step in 1..=steps {
            let m = market_of(&f.o, &f.market);
            // Half the time an account without a seat, which can rest only by taking one.
            let seatless: Vec<usize> = (0..f.traders.len()).filter(|&k| m.seats.iter().all(|s| s.owner != pk(&f.traders[k].1))).collect();
            let i = if !seatless.is_empty() && rng.gen_bool(0.5) { seatless[rng.gen_range(0..seatless.len())] } else { rng.gen_range(0..f.traders.len()) };
            let (wallet, acct) = (f.traders[i].0.insecure_clone(), f.traders[i].1);
            let what;
            match rng.gen_range(0..10) {
                0..=4 => {
                    what = "place";
                    let victim = match rng.gen_range(0..4) {
                        0 => None,
                        // Another seat's owner, which the program must refuse to empty.
                        1 => {
                            let s = m.seats[rng.gen_range(0..SEATS)].owner;
                            Some((addr(s), position_of(&addr(s), 1)))
                        }
                        _ => seat_victim(&m, 1).map(|(a, p, _)| (a, p)),
                    };
                    let order = OrderArgs {
                        side: rng.gen_range(0..2),
                        dir: rng.gen_range(0..2),
                        tick: rng.gen_range(250..750),
                        size: rng.gen_range(1..40) * 1_000_000,
                        tif: rng.gen_range(0..3),
                        max_fills: rng.gen_range(1..10),
                    };
                    taken += place(&mut f, &wallet, acct, order, victim).events::<tredio::instructions::SeatTaken>().len();
                }
                5 => {
                    what = "cancel";
                    let mine = m.seats.iter().position(|s| s.owner == pk(&acct));
                    let Some((b, o)) =
                        (0..4).flat_map(|b| m.books[b][..m.len[b] as usize].iter().map(move |o| (b, *o))).find(|(_, o)| Some(o.seat as usize) == mine)
                    else {
                        continue;
                    };
                    let metas = vec![r(f.series), w(f.market), w(acct), w(position_of(&acct, 1)), rs(wallet.pubkey())];
                    f.o.s.w.send(&[&wallet], vec![ix(tredio_id(), tredio::instruction::Cancel { side: (b / 2) as u8, dir: (b % 2) as u8, seq: o.seq }, metas)]);
                }
                6 => {
                    what = "collect";
                    let metas = vec![r(f.series), w(f.market), w(acct), w(position_of(&acct, 1)), ws(payer.pubkey()), r(system())];
                    f.o.s.w.send(&[], vec![ix(tredio_id(), tredio::instruction::Collect {}, metas)]);
                }
                7 => {
                    what = "mint";
                    mint(&mut f.o, f.series, 1, acct, &wallet, rng.gen_range(1..20) * USDC);
                }
                _ => {
                    f.drift(&mut rng);
                    continue;
                }
            }
            f.check(step, what);
            total += 1;
        }
    }
    println!("{total} random steps with every seat contested ({taken} seats taken) kept every invariant");
    assert!(runs < 4 || taken > 0, "seats were taken");
}
