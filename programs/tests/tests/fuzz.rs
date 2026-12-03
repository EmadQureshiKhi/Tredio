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
//! - every coin sold is held by someone and the curve can buy all of them back; after graduation,
//!   holdings plus the pool's coins never change;
//!
//! and no balance ever goes negative (every balance is unsigned and every change is checked).
//! `FUZZ_RUNS` sets the number of sequences (default 6), `FUZZ_STEPS` their length (default 60).
use rand::{Rng, SeedableRng};
use solana_address::Address;
use solana_keypair::Keypair;
use solana_signer::Signer;
use std::cell::Cell;
use tredio::instructions::{Curve, Earner, Holding, Market, OrderArgs, PerpMarket, PerpPosition, PerpRequest, Pool, Position, Series, STAGE_GRADUATED};
use tredio::state::{Config, TradingAccount};
use tredio_program_tests::kit::*;
use tredio_program_tests::oracle_kit::*;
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
}

fn market_of(o: &Oracle, m: &Address) -> Market {
    let acc = o.s.w.svm.get_account(m).unwrap();
    unsafe { std::ptr::read_unaligned(acc.data[8..].as_ptr() as *const Market) }
}

impl Fuzz {
    fn new() -> Self {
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
                o.s.w.send(&[], vec![solana_instruction::Instruction::new_with_bytes(ata_program(), &[1], vec![ws(payer.pubkey()), w(a), r(w_.pubkey()), r(m), r(system()), r(token_program())])]).ok();
            }
        }
        let (hw, ha) = (traders[0].0.insecure_clone(), traders[0].1);
        o.s.w.send(&[&hw], vec![ix(tredio_id(), tredio::instruction::DepositPool { amount: 2_000 * USDC }, vec![w(pool), w(ha), rs(hw.pubkey())])]).ok();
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
        Fuzz { o, series, market: market.pubkey(), pool, curve, traders, run: 0, index: 40_000_000, t: NOW, coins_after_graduation: Cell::new(None) }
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
        let owed = accounts + s.backing + seats + locks + m.fees + c.fees + pool.cash + pool.total_margin + escrow + curation + coin_usdc;
        assert_eq!(self.o.s.w.token_balance(&self.o.s.vault), owed, "step {step} ({what}): vault USDC equals what is owed");

        // The pool holds exactly the open positions' margin, and open interest is their size.
        let open: Vec<PerpPosition> = self.positions().into_iter().map(|(_, p)| p).filter(|p| p.state == 1 || p.state == 2).collect();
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
            let in_wallets: u64 = self.traders.iter().map(|(w_, _)| self.o.s.w.token_balance(&ata(&w_.pubkey(), &mint))).sum();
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
    let runs: u64 = std::env::var("FUZZ_RUNS").ok().and_then(|v| v.parse().ok()).unwrap_or(6);
    let steps: usize = std::env::var("FUZZ_STEPS").ok().and_then(|v| v.parse().ok()).unwrap_or(60);
    let mut total = 0;
    let mut sent_ok = 0;
    let mut by: std::collections::BTreeMap<&str, (u32, u32)> = Default::default();
    for seed in 0..runs {
        let mut f = Fuzz::new();
        let mut rng = rand::rngs::StdRng::seed_from_u64(seed);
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
                7 => {
                    let move_bps: i64 = rng.gen_range(-1500..1500);
                    let next = ((f.index as i64) + (f.index as i64) * move_bps / 10_000).max(10_000) as u64;
                    f.report(next);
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
                        margin: rng.gen_range(2..200) * USDC,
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
                        let metas = vec![r(f.o.s.config), r(f.series), w(mint), r(acct), w(position_of(&acct, 1)), w(tokens), rs(wallet.pubkey()), r(token_program())];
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
                    let trend = pda(&[b"trend", &1u32.to_le_bytes()], &tredio_id());
                    let earner = pda(&[b"earn", &[7u8; 32]], &tredio_id());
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
                            f.o.s.w.send(
                                &[],
                                vec![ix(
                                    tredio_id(),
                                    tredio::instruction::Liquidate {},
                                    vec![r(f.o.s.config), r(f.o.registry), w(f.pool), w(market), w_(owner), w_(*p), w(liq), w(payer.pubkey())],
                                )],
                            )
                        }
                    } else {
                        f.o.s.w.send(
                            &[],
                            vec![ix(
                                tredio_id(),
                                tredio::instruction::ExecutePerp {},
                                vec![
                                    w(f.o.s.config),
                                    r(f.o.registry),
                                    w(f.pool),
                                    w(market),
                                    w(trend),
                                    w(earner),
                                    w_(owner),
                                    w_(*p),
                                    w(payer.pubkey()),
                                    ws(payer.pubkey()),
                                    r(system()),
                                ],
                            )],
                        )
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
    println!("{total} random steps ({sent_ok} accepted by the program) kept every invariant");
}
