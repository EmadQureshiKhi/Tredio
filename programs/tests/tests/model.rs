//! The Lean model of the money maths (`proofs/`) against the compiled program: the same inputs go
//! to the model's executable and to the program (its host function for the clamp, and the deployed
//! bytes in LiteSVM for series), and every answer must match. This binds the model's theorems to
//! the program's behaviour on these inputs; it does not prove the program.
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};

use rand::{Rng, SeedableRng};
use solana_keypair::Keypair;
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
            eprintln!("skipping: build the model first (cd proofs && lake build)");
            return None;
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
        let last: u64 = rng.gen_range(10_000..=1_000_000_000);
        let proposed: u64 = rng.gen_range(10_000..=1_000_000_000);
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
