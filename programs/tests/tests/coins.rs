//! Trend coins: the curve with its ratcheting floor, curation shares, graduation into the locked
//! pool, and moving coins between a trading account and a wallet.
use solana_address::Address;
use solana_keypair::Keypair;
use solana_signer::Signer;
use tredio::instructions::{Curve, Earner, Holding, STAGE_GRADUATED, STAGE_OPEN, STAGE_READY};
use tredio::state::TradingAccount;
use tredio_program_tests::kit::*;
use tredio_program_tests::oracle_kit::*;
use tredio_program_tests::series_kit::*;

const P: u64 = 1_000_000;

fn n() -> [u8; 4] {
    1u32.to_le_bytes()
}

fn setup() -> (Oracle, Address) {
    let mut o = Oracle::new();
    o.list(&[0, 1, 2], 0, 1, "jensen-huang", 40 * P).ok();
    let curve = pda(&[b"curve", &n()], &tredio_id());
    let mint = pda(&[b"coin", &n()], &tredio_id());
    let payer = o.s.w.payer.insecure_clone();
    o.s.w
        .send(
            &[],
            vec![ix(
                tredio_id(),
                tredio::instruction::CreateCurve { slot: 0, trend_number: 1 },
                vec![r(o.s.config), r(o.registry), w(curve), w(mint), ws(payer.pubkey()), r(token_program()), r(system())],
            )],
        )
        .ok();
    (o, curve)
}

fn trade_metas(o: &Oracle, curve: Address, acct: Address, signer: &Keypair) -> Vec<solana_instruction::AccountMeta> {
    let payer = o.s.w.payer.pubkey();
    vec![
        w(o.s.config),
        r(o.registry),
        w(curve),
        r(pda(&[b"trend", &n()], &tredio_id())),
        w(pda(&[b"earn", &[7u8; 32]], &tredio_id())),
        w(acct),
        w(pda(&[b"hold", acct.as_ref(), &n()], &tredio_id())),
        rs(signer.pubkey()),
        ws(payer),
        r(system()),
    ]
}

fn buy(o: &mut Oracle, curve: Address, acct: Address, signer: &Keypair, usdc_in: u64) -> Sent {
    let m = trade_metas(o, curve, acct, signer);
    o.s.w.send(&[signer], vec![ix(tredio_id(), tredio::instruction::BuyCoin { usdc_in, min_out: 0 }, m)])
}

fn sell(o: &mut Oracle, curve: Address, acct: Address, signer: &Keypair, coins_in: u64) -> Sent {
    let m = trade_metas(o, curve, acct, signer);
    o.s.w.send(&[signer], vec![ix(tredio_id(), tredio::instruction::SellCoin { coins_in, min_out: 0 }, m)])
}

fn holding(o: &Oracle, acct: &Address) -> u64 {
    o.s.w.account::<Holding>(&pda(&[b"hold", acct.as_ref(), &n()], &tredio_id())).coins
}

#[test]
fn buy_sell_and_curation_shares() {
    let (mut o, curve) = setup();
    let (_w, s, a) = trader(&mut o, 100 * USDC, 100 * USDC);
    let sent = buy(&mut o, curve, a, &s, 10 * USDC);
    sent.ok();
    println!("session coin buy: {} CU, {} bytes", sent.cu, sent.bytes);
    let coins = holding(&o, &a);
    assert!(coins > 0);
    let earned = o.s.w.account::<Earner>(&pda(&[b"earn", &[7u8; 32]], &tredio_id())).claimable;
    assert_eq!(earned, 10_000, "10% of the 1% fee to whoever surfaced the trend");
    sell(&mut o, curve, a, &s, coins).ok();
    let earned2 = o.s.w.account::<Earner>(&pda(&[b"earn", &[7u8; 32]], &tredio_id())).claimable;
    assert!(earned2 > earned, "sells pay the curator too");
    let back = o.s.w.account::<TradingAccount>(&a).usdc;
    assert!(back > 99 * USDC && back < 100 * USDC);
    sell(&mut o, curve, a, &s, 1).fails_with("InsufficientTokens");
}

#[test]
fn the_floor_follows_peak_attention() {
    let (mut o, curve) = setup();
    let (_w, s, a) = trader(&mut o, 200 * USDC, 200 * USDC);
    buy(&mut o, curve, a, &s, 50 * USDC).ok();
    let before = o.s.w.account::<Curve>(&curve).math.virtual_quote;
    // The peak rises 4 points: the ratchet target is 1.2x the base; the next buy raises the floor first.
    o.at(NOW + 60);
    o.submit(&[0, 1, 2], o.report(1, NOW + 55, &[(0, 1, 44 * P)])).ok();
    buy(&mut o, curve, a, &s, USDC).ok();
    let after = o.s.w.account::<Curve>(&curve).math.virtual_quote;
    assert!(after > before, "floor raised: {before} -> {after}");
}

#[test]
fn graduation_and_the_pool() {
    let (mut o, curve) = setup();
    let (_w, s, a) = trader(&mut o, 5_000 * USDC, 5_000 * USDC);
    let mut buys = 0;
    while o.s.w.account::<Curve>(&curve).stage == STAGE_OPEN {
        let q = o.s.w.account::<Curve>(&curve).math;
        // Stay inside the 20% impact limit: about 9% of the curve's quote per buy.
        let amount = ((q.virtual_quote + q.reserve) / 11) as u64;
        buy(&mut o, curve, a, &s, amount).ok();
        buys += 1;
        assert!(buys < 100);
    }
    assert_eq!(o.s.w.account::<Curve>(&curve).stage, STAGE_READY);
    buy(&mut o, curve, a, &s, USDC).fails_with("CurveClosed");
    o.s.w.send(&[], vec![ix(tredio_id(), tredio::instruction::Graduate {}, vec![r(o.s.config), r(o.registry), w(curve)])]).ok();
    let c: Curve = o.s.w.account(&curve);
    assert_eq!(c.stage, STAGE_GRADUATED);
    println!("graduated after {buys} buys: pool {} USDC, {} coins", c.pool_quote / 1_000_000, c.pool_coins / 1_000_000);
    let before = holding(&o, &a);
    buy(&mut o, curve, a, &s, 10 * USDC).ok();
    assert!(holding(&o, &a) > before, "trading continues in the pool");
    sell(&mut o, curve, a, &s, 1_000_000).ok();
}

#[test]
fn coins_move_to_a_wallet_and_back() {
    let (mut o, curve) = setup();
    let (wallet, s, a) = trader(&mut o, 100 * USDC, 100 * USDC);
    buy(&mut o, curve, a, &s, 10 * USDC).ok();
    let coins = holding(&o, &a);
    let mint = pda(&[b"coin", &n()], &tredio_id());
    let wallet_ata = ata(&wallet.pubkey(), &mint);
    let create = solana_instruction::Instruction::new_with_bytes(
        ata_program(),
        &[1],
        vec![ws(o.s.w.payer.pubkey()), w(wallet_ata), r(wallet.pubkey()), r(mint), r(system()), r(token_program())],
    );
    o.s.w.send(&[], vec![create]).ok();
    let mv = |amount: u64, out: bool, signer: &Keypair| {
        let metas = vec![
            r(o.s.config),
            r(curve),
            w(mint),
            r(a),
            w(pda(&[b"hold", a.as_ref(), &n()], &tredio_id())),
            w(wallet_ata),
            rs(signer.pubkey()),
            r(token_program()),
        ];
        if out {
            ix(tredio_id(), tredio::instruction::WithdrawCoins { amount }, metas)
        } else {
            ix(tredio_id(), tredio::instruction::DepositCoins { amount }, metas)
        }
    };
    // The session key may not take coins out; the wallet owner may.
    let m = mv(coins, true, &s);
    o.s.w.send(&[&s], vec![m]).fails_with("NotAuthorized");
    let m = mv(coins, true, &wallet);
    o.s.w.send(&[&wallet], vec![m]).ok();
    assert_eq!(o.s.w.token_balance(&wallet_ata), coins);
    let m = mv(coins / 2, false, &wallet);
    o.s.w.send(&[&wallet], vec![m]).ok();
    assert_eq!(holding(&o, &a), coins / 2);
}
