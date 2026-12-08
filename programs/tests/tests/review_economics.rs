//! Findings of the independent review of 2026-12-04 on the money rules. A dust position on the smaller
//! perp side used to collect the larger side's whole funding stream, which belongs to the pool that
//! carries the skew; now each side's contracts pay or receive the same rate. And a series opened at the
//! top of the scale had an Up that could never win; none opens there now.
use solana_address::Address;
use solana_keypair::Keypair;
use solana_signer::Signer;
use tredio::instructions::{PerpPosition, PerpRequest, Pool, OPEN_POSITION};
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
    fn request_open(&mut self, acct: Address, signer: &Keypair, is_long: bool, margin: u64, leverage_bps: u32) -> Address {
        let seq = self.o.s.w.account::<TradingAccount>(&acct).perp_seq;
        let pos = Self::position_key(&acct, seq);
        let payer = self.o.s.w.payer.insecure_clone();
        let acceptable_index = if is_long { u64::MAX } else { 0 };
        let req = PerpRequest { trend_number: 1, slot: 0, is_long, margin, leverage_bps, acceptable_index };
        self.o
            .s
            .w
            .send(
                &[signer],
                vec![ix(
                    tredio_id(),
                    tredio::instruction::RequestOpen { request: req },
                    vec![r(self.o.s.config), r(self.o.registry), w(acct), w(pos), rs(signer.pubkey()), ws(payer.pubkey()), r(system())],
                )],
            )
            .ok();
        pos
    }
    fn request_close(&mut self, acct: Address, pos: Address, signer: &Keypair, is_long: bool) {
        let acceptable_index = if is_long { 0 } else { u64::MAX };
        self.o
            .s
            .w
            .send(
                &[signer],
                vec![ix(
                    tredio_id(),
                    tredio::instruction::RequestClose { acceptable_index },
                    vec![r(self.o.s.config), r(self.o.registry), w(acct), w(pos), rs(signer.pubkey())],
                )],
            )
            .ok();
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
    fn usdc(&self, acct: &Address) -> u64 {
        self.o.s.w.account::<TradingAccount>(acct).usdc
    }
    fn pool(&self) -> Pool {
        self.o.s.w.account(&self.pool)
    }
}

#[test]
fn a_dust_short_earns_the_rate_on_its_own_size_only() {
    let mut p = setup(10_000 * USDC);
    // A real trader goes long 3x with 1,000 USDC (about 3,000 USDC of notional at 50 points).
    let (_lw, ls, la) = trader(&mut p.o, 1_000 * USDC, 1_000 * USDC);
    let long = p.request_open(la, &ls, true, 1_000 * USDC, 30_000);
    // The attacker: 1.01 USDC of margin at 0.0001x (1 bps), a notional of about 0.0001 USDC.
    let (_aw, as_, aa) = trader(&mut p.o, 2 * USDC, 1_000 * USDC);
    let dust = p.request_open(aa, &as_, false, 1_010_000, 1);
    p.report(50 * P, 30);
    p.execute(la, long).ok();
    p.execute(aa, dust).ok();
    let dp: PerpPosition = p.o.s.w.account(&dust);
    let lp: PerpPosition = p.o.s.w.account(&long);
    assert_eq!((dp.state, lp.state), (OPEN_POSITION, OPEN_POSITION));
    let attacker_before = p.usdc(&aa);
    let pool_before = p.pool().cash;
    // A day of flat reports: the index never moves, so neither side has any price PnL.
    for _ in 0..24 {
        p.report(50 * P, 3_600);
    }
    p.request_close(aa, dust, &as_, false);
    p.report(50 * P, 30);
    p.execute(aa, dust).ok();
    let gained = p.usdc(&aa) - attacker_before;
    let pool_after = p.pool().cash;
    // It gets its margin back and the rate on its own notional (about 0.0001 USDC), paid by the pool:
    // less than a cent, where it once took the long side's whole funding for the day (about 130 USDC,
    // 4.32% of 3,000).
    assert!(gained <= dp.margin + 10_000, "the dust short collected {gained} on a margin of {}", dp.margin);
    assert!(pool_before - pool_after < 10_000, "pool cash {pool_before} -> {pool_after}");
}

/// Runs a flat day with a 3x long of 1,000 USDC, with or without a dust short beside it, closes
/// everything, and returns (pool cash at the end, what the dust short's owner gained).
fn flat_day(with_dust: bool) -> (u64, i64) {
    let mut p = setup(10_000 * USDC);
    let (_lw, ls, la) = trader(&mut p.o, 1_000 * USDC, 1_000 * USDC);
    let long = p.request_open(la, &ls, true, 1_000 * USDC, 30_000);
    let (_aw, as_, aa) = trader(&mut p.o, 2 * USDC, 1_000 * USDC);
    let dust = if with_dust { Some(p.request_open(aa, &as_, false, 1_010_000, 1)) } else { None };
    p.report(50 * P, 30);
    p.execute(la, long).ok();
    if let Some(d) = dust {
        p.execute(aa, d).ok();
    }
    let attacker_before = p.usdc(&aa) as i64;
    for _ in 0..24 {
        p.report(50 * P, 3_600);
    }
    p.request_close(la, long, &ls, true);
    if let Some(d) = dust {
        p.request_close(aa, d, &as_, false);
    }
    p.report(50 * P, 30);
    p.execute(la, long).ok();
    if let Some(d) = dust {
        p.execute(aa, d).ok();
    }
    (p.pool().cash, p.usdc(&aa) as i64 - attacker_before)
}

#[test]
fn the_pool_keeps_its_funding_income_beside_a_dust_short() {
    let (control, _) = flat_day(false);
    let (attacked, gained) = flat_day(true);
    // Its owner gets back the 1.01 USDC margin and less than a cent besides.
    assert!(gained < 1_010_000 + 10_000, "the dust short's owner gained {gained}");
    // The pool ends the day within a cent of the run without the dust short (it was 129 USDC short).
    assert!(control.abs_diff(attacked) < 10_000, "control {control}, with the dust short {attacked}");
    // And it earned the longs' funding for carrying the skew: more than it started with.
    assert!(control > 10_000 * USDC);
}

#[test]
fn no_series_opens_at_the_top_of_the_scale() {
    let mut o = Oracle::new();
    // A trend listed at 100 points: an Up there could never win, so the series is refused.
    o.list(&[0, 1, 2], 0, 1, "at-the-top", 100 * P).ok();
    let (sent, _) = open_series(&mut o, 0, 1, 86_400);
    sent.fails_with("IndexOutOfBounds");
    // Just below the top it opens as usual.
    let mut o = Oracle::new();
    o.list(&[0, 1, 2], 0, 1, "near-the-top", 100 * P - 1).ok();
    open_series(&mut o, 0, 1, 86_400).0.ok();
}
