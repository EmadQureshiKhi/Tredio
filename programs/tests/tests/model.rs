//! The Lean model of the money maths (`proofs/`) against the compiled program: the same inputs go
//! to the model's executable and to the program (its host functions for the clamp, the taker fee
//! and the late close index, and the deployed bytes in LiteSVM for series and taken seats), and
//! every answer must match. This binds the model's theorems to the program's behaviour on these
//! inputs; it does not prove the program.
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};

use rand::{Rng, SeedableRng};
use solana_address::Address;
use solana_keypair::Keypair;
use solana_signer::Signer;
use tredio::instructions::{Series, DOWN, OPEN, UP, VOID};
use tredio_program_tests::kit::*;
use tredio_program_tests::oracle_kit::*;
use tredio_program_tests::series_kit::*;

struct Model {
    _child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
}

impl Model {
    fn start() -> Option<Self> {
        let bin = format!("{}/../../proofs/.lake/build/bin/model", env!("CARGO_MANIFEST_DIR"));
        if !std::path::Path::new(&bin).exists() {
            // A test that compares nothing must not pass as if it had: without the model, fail, unless
            // the run says it skips the model on purpose (TREDIO_SKIP_MODEL=1, as pnpm verify does without lake).
            if std::env::var("TREDIO_SKIP_MODEL").as_deref() == Ok("1") {
                eprintln!("skipping the model's differential tests (TREDIO_SKIP_MODEL=1)");
                return None;
            }
            panic!("the Lean model is not built: cd proofs && lake build (or set TREDIO_SKIP_MODEL=1 to skip these tests)");
        }
        let mut child = Command::new(bin).stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().ok()?;
        let stdin = child.stdin.take()?;
        let stdout = BufReader::new(child.stdout.take()?);
        Some(Model { _child: child, stdin, stdout })
    }

    fn ask(&mut self, cmd: &str) -> String {
        writeln!(self.stdin, "{cmd}").unwrap();
        self.stdin.flush().unwrap();
        let mut line = String::new();
        self.stdout.read_line(&mut line).unwrap();
        line.trim().to_string()
    }
}

#[test]
fn the_clamp_matches_the_model() {
    let Some(mut m) = Model::start() else { return };
    let mut rng = rand::rngs::StdRng::seed_from_u64(7);
    for _ in 0..3_000 {
        let last: u64 = rng.gen_range(10_000..=100_000_000);
        let proposed: u64 = rng.gen_range(10_000..=100_000_000);
        let bps: u64 = rng.gen_range(100..=9_000);
        let program = tredio::registry::clamp_move(last, proposed, bps).unwrap();
        let model: u64 = m.ask(&format!("clamp {last} {proposed} {bps}")).parse().unwrap();
        assert_eq!(program, model, "clamp({last}, {proposed}, {bps})");
    }
}

#[test]
fn the_taker_fee_matches_the_model() {
    let Some(mut m) = Model::start() else { return };
    let mut rng = rand::rngs::StdRng::seed_from_u64(13);
    for _ in 0..3_000 {
        // From one lot at the lowest tick to a large fill, at every fee the config allows.
        let usdc: u64 = if rng.gen_bool(0.5) { rng.gen_range(0..=5_000) } else { rng.gen_range(0..=10_000_000_000) };
        let bps: u16 = rng.gen_range(0..=100);
        let program = tredio::instructions::fee_on(usdc, bps).unwrap();
        let model: u64 = m.ask(&format!("fee {usdc} {bps}")).parse().unwrap();
        assert_eq!(program, model, "fee_on({usdc}, {bps})");
    }
}

#[test]
fn the_late_close_index_matches_the_model() {
    let Some(mut m) = Model::start() else { return };
    let mut rng = rand::rngs::StdRng::seed_from_u64(17);
    for _ in 0..3_000 {
        let long = rng.gen_bool(0.5);
        let (oldest, latest): (u64, u64) = (rng.gen_range(10_000..=100_000_000), rng.gen_range(10_000..=100_000_000));
        let program = tredio::instructions::late_close_index(long, oldest, latest);
        let model: u64 = m.ask(&format!("late {} {oldest} {latest}", long as u8)).parse().unwrap();
        assert_eq!(program, model, "late_close_index({long}, {oldest}, {latest})");
    }
}

/// What a close is paid against the pool's balance sheet (the haircut of the release of 2026-12-07):
/// the program's `haircut_payout` against the model's `haircutPay`, whose order independence the model
/// proves, on random claims, assets and total claims, short and covered.
#[test]
fn the_haircut_matches_the_model() {
    let Some(mut m) = Model::start() else { return };
    let mut rng = rand::rngs::StdRng::seed_from_u64(29);
    for _ in 0..3_000 {
        let claims: u64 = if rng.gen_bool(0.5) { rng.gen_range(1..=1_000) } else { rng.gen_range(1..=100_000_000_000_000) };
        let claim = rng.gen_range(0..=claims);
        let assets: u64 = if rng.gen_bool(0.3) { rng.gen_range(claims..=claims.saturating_mul(2)) } else { rng.gen_range(0..=claims) };
        let program = tredio::instructions::haircut_payout(claim as u128, assets as i128, claims as i128);
        let model: u128 = m.ask(&format!("haircut {assets} {claims} {claim}")).parse().unwrap();
        assert_eq!(program, model, "haircut_payout({claim}, {assets}, {claims})");
    }
}

/// A seat taken in the compiled program (a maker with random resting bids and asks, partly filled,
/// whose seat every other maker outbids) leaves its owner exactly what the model's `takeSeat` says.
#[test]
fn taking_a_seat_matches_the_model() {
    use tredio::instructions::{Market, OrderArgs, Position, BUY, GTC, IOC, SELL, SIDE_DOWN, SIDE_UP};
    use tredio::state::TradingAccount;
    let Some(mut model) = Model::start() else { return };
    let mut rng = rand::rngs::StdRng::seed_from_u64(23);
    for round in 0..6 {
        let mut o = Oracle::new();
        o.list(&[0, 1, 2], 0, 1, "model-trend", 40_000_000).ok();
        let (sent, series) = open_series(&mut o, 0, 1, 86_400);
        sent.ok();
        let market = Keypair::new();
        let size = 8 + std::mem::size_of::<Market>();
        let payer = o.s.w.payer.insecure_clone();
        let rent = o.s.w.svm.minimum_balance_for_rent_exemption(size);
        let create = solana_system_interface::instruction::create_account(&payer.pubkey(), &market.pubkey(), rent, size as u64, &tredio_id());
        o.s.w.send(&[&market], vec![create, ix(tredio_id(), tredio::instruction::InitMarket {}, vec![w(series), w(market.pubkey()), rs(payer.pubkey())])]).ok();
        let market = market.pubkey();
        let place = |o: &mut Oracle,
                     acct: Address,
                     signer: &Keypair,
                     (side, dir): (u8, u8),
                     tick: u16,
                     size: u64,
                     tif: u8,
                     extra: Vec<solana_instruction::AccountMeta>| {
            let order = OrderArgs { side, dir, tick, size, tif, max_fills: 40 };
            let mut metas = vec![
                r(o.s.config),
                r(o.registry),
                r(series),
                w(market),
                w(acct),
                w(position_of(&acct, 1)),
                rs(signer.pubkey()),
                ws(payer.pubkey()),
                r(system()),
            ];
            metas.extend(extra);
            o.s.w.send(&[signer], vec![ix(tredio_id(), tredio::instruction::Place { order }, metas)])
        };
        let read = |o: &Oracle| -> Market {
            let acc = o.s.w.svm.get_account(&market).unwrap();
            unsafe { std::ptr::read_unaligned(acc.data[8..].as_ptr() as *const Market) }
        };
        // The owner: a few bids and asks of 1 to 3 Up, one ask and one bid partly filled.
        let (wv, victim) = holder(&mut o, 50 * USDC);
        mint(&mut o, series, 1, victim, &wv, 10 * USDC).ok();
        for _ in 0..rng.gen_range(1..4) {
            place(&mut o, victim, &wv, (SIDE_UP, BUY), rng.gen_range(300..480), rng.gen_range(1..4) * USDC, GTC, vec![]).ok();
        }
        for _ in 0..rng.gen_range(1..4) {
            place(&mut o, victim, &wv, (SIDE_UP, SELL), rng.gen_range(520..700), rng.gen_range(1..4) * USDC, GTC, vec![]).ok();
        }
        let (wt, taker) = holder(&mut o, 50 * USDC);
        mint(&mut o, series, 1, taker, &wt, 10 * USDC).ok();
        place(&mut o, taker, &wt, (SIDE_UP, BUY), 700, rng.gen_range(1..1_000) * 1_000, IOC, vec![]).ok();
        place(&mut o, taker, &wt, (SIDE_UP, SELL), 300, rng.gen_range(1..1_000) * 1_000, IOC, vec![]).ok();
        // 127 makers bidding for Down, each locking more than the owner could.
        for _ in 0..127 {
            let (w_, a) = holder(&mut o, 25 * USDC);
            place(&mut o, a, &w_, (SIDE_DOWN, BUY), 490, 40 * USDC, GTC, vec![]).ok();
        }
        let m = read(&o);
        let seat = m.seats.iter().position(|s| s.owner == pk(&victim)).unwrap();
        let (mut lu, mut lt) = (0u64, 0u64);
        for b in [0usize, 1] {
            for x in m.books[b][..m.len[b] as usize].iter().filter(|x| x.seat as usize == seat) {
                if b == 0 {
                    lu += x.size / 1_000 * x.tick as u64;
                } else {
                    lt += x.size;
                }
            }
        }
        let (ou, ot) = (o.s.w.account::<TradingAccount>(&victim).usdc, o.s.w.account::<Position>(&position_of(&victim, 1)).up);
        let s = m.seats[seat];
        let want = model.ask(&format!("take {ou} {ot} {} {} {lu} {lt}", s.usdc, s.up));
        // Another maker outbids it and takes the seat.
        let (wm, maker) = holder(&mut o, 50 * USDC);
        place(&mut o, maker, &wm, (SIDE_UP, BUY), 500, 40 * USDC, GTC, vec![w(victim), w(position_of(&victim, 1))]).ok();
        assert!(read(&o).seats.iter().any(|x| x.owner == pk(&maker)), "round {round}: the seat was taken");
        let got = format!("{} {}", o.s.w.account::<TradingAccount>(&victim).usdc, o.s.w.account::<Position>(&position_of(&victim, 1)).up);
        assert_eq!(got, want, "round {round}: the owner holds what the model says");
    }
}

fn state(s: &Series) -> String {
    let o = match s.outcome {
        OPEN => "open",
        UP => "up",
        DOWN => "down",
        VOID => "void",
        _ => "?",
    };
    format!("ok {} {} {} {o}", s.up_supply, s.down_supply, s.backing)
}

#[test]
fn series_sequences_match_the_model() {
    let Some(mut m) = Model::start() else { return };
    let mut rng = rand::rngs::StdRng::seed_from_u64(11);
    let mut steps = 0;
    for round in 0..12 {
        let mut o = Oracle::new();
        o.list(&[0, 1, 2], 0, 1, "model-trend", 40_000_000).ok();
        let (sent, series) = open_series(&mut o, 0, 1, 86_400);
        sent.ok();
        let (wallet, _s, acct) = trader(&mut o, 10_000 * USDC, 0);
        assert_eq!(m.ask("reset"), "ok 0 0 0 open");
        let wallet = wallet.insecure_clone();
        let mut settled = false;
        for _ in 0..14 {
            let pick: u8 = rng.gen_range(0..10);
            let (cmd, sent) = if !settled && pick < 4 {
                let n: u64 = rng.gen_range(1..=500) * 1_000;
                (format!("mint {n}"), mint(&mut o, series, 1, acct, &wallet, n))
            } else if !settled && pick < 7 {
                let n: u64 = rng.gen_range(1..=300) * 1_000;
                (
                    format!("redeem {n}"),
                    o.s.w.send(&[&wallet], vec![ix(tredio_id(), tredio::instruction::RedeemSets { amount: n }, redeem_metas(series, 1, acct, &wallet))]),
                )
            } else if !settled {
                // Settle: Up (index above the opening), Down (at or below) or void (no value for two days).
                let which = ["up", "down", "void"][rng.gen_range(0..3)];
                let expiry = NOW + 86_400;
                match which {
                    "void" => o.at(expiry + 2 * 86_400 + 1),
                    _ => {
                        o.at(expiry + 30);
                        let index = if which == "up" { 41_000_000 } else { 40_000_000 };
                        o.submit(&[0, 1, 2], o.report(1, expiry + 25, &[(0, 1, index)])).ok();
                    }
                }
                settled = true;
                (format!("settle {which}"), settle(&mut o, series))
            } else {
                let u: u64 = rng.gen_range(0..=300) * 1_000;
                let d: u64 = rng.gen_range(0..=300) * 1_000;
                (
                    format!("winnings {u} {d}"),
                    o.s.w.send(
                        &[&wallet],
                        vec![ix(tredio_id(), tredio::instruction::RedeemWinnings { up: u, down: d }, redeem_metas(series, 1, acct, &wallet))],
                    ),
                )
            };
            let model = m.ask(&cmd);
            let program = if sent.err.is_none() { state(&o.s.w.account::<Series>(&series)) } else { "refused".to_string() };
            assert_eq!(program, model, "round {round}: {cmd}");
            steps += 1;
        }
        let _ = Keypair::new();
    }
    println!("{steps} series steps matched the model");
}
