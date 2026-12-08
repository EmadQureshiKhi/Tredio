//! The release of 2026-12-07 rehearsed in LiteSVM, against the program before it. Both tests are
//! ignored by default, because they need files outside the repository; run them with
//! `cargo test --release --test cutover -- --ignored` and:
//! - `TREDIO_OLD_SO`: the program build before the release (the one deployed on devnet);
//! - `TREDIO_DUMPS` (the second test): a folder `bun scripts/dump-cutover.ts --out <dir>` wrote from devnet.
//!
//! A run that sets neither fails rather than passing as if it had rehearsed anything.
//!
//! The rehearsal on dumps holds none of the live keys (the multisig, the signers, the account owners),
//! so it rewrites three things in the dumped bytes before anything runs, and says so: the config's admin
//! becomes a test key, the old program itself then installs a signer set of test keys (as `set_signers`
//! would with the live ones), and one trading account that owns an open position is given a test wallet.
use std::collections::BTreeMap;

use ed25519_dalek::SigningKey;
use litesvm::LiteSVM;
use solana_address::Address;
use solana_clock::Clock;
use solana_keypair::Keypair;
use solana_signer::Signer;
use tredio::ext::{RULE_HAIRCUT, RULE_OPEN_FILLS};
use tredio::instructions::{AggregatesInconsistent, PerpPosition, PerpRequest, PositionClosed, PositionOpened, OPEN_POSITION, PENDING_CLOSE};
use tredio::registry::{FallbackReport, Registry, STATUS_EMPTY, STATUS_RETIRED};
use tredio::state::{Config, TradingAccount};
use tredio_program_tests::kit::*;
use tredio_program_tests::oracle_kit::sigs;
use tredio_program_tests::release_kit::*;
use tredio_program_tests::series_kit::*;

fn old_so() -> String {
    std::env::var("TREDIO_OLD_SO").expect("TREDIO_OLD_SO must name the program build before the release (the deployed one)")
}

fn new_so() -> String {
    format!("{}/../target/deploy/tredio.so", env!("CARGO_MANIFEST_DIR"))
}

/// Replaces the program's code, as an upgrade (or a rollback) does, and moves to the next slot.
fn swap(svm: &mut LiteSVM, path: &str, authority: &Address) {
    load_upgradeable(svm, tredio_id(), path, authority);
    let c: Clock = svm.get_sysvar();
    svm.warp_to_slot(c.slot + 1);
}

/// The new program's instruction the old one does not know: whether the old code is the one running.
fn runs_new_code(w: &mut World, registry: Address) -> bool {
    let i = w.resize_registry_ix(registry);
    let sent = w.send(&[], vec![i]);
    sent.err.is_none() || sent.logs.iter().any(|l| l.contains("AlreadyExtended"))
}

/// The old program reads and writes the extended registry and pool, and leaves the extensions' bytes
/// alone; back on the new program, aggregates the old one left stale never stop a close, and a reset
/// counts every open position again.
#[test]
#[ignore = "needs TREDIO_OLD_SO"]
fn rollback_the_old_program_runs_on_extended_accounts() {
    let old = old_so();
    let mut p = Perps::new(10_000 * USDC);
    let (_w, s, a) = trader(&mut p.o, 2_000 * USDC, 2_000 * USDC);
    let before = p.open(a, &s, true, 100 * USDC, 20_000, 50 * P);
    extend_registry(&mut p.o);
    extend_pool(&mut p.o.s.w);
    let t = p.o.now();
    p.o.at(t + 1);
    let counted = p.open(a, &s, false, 100 * USDC, 20_000, 50 * P);
    let ext_of = |p: &Perps| {
        let pool = p.o.s.w.svm.get_account(&p.pool).unwrap().data;
        let reg = p.o.s.w.svm.get_account(&p.o.registry).unwrap().data;
        (pool.len(), pool[33..].to_vec(), reg.len(), reg[tredio::ext::REGISTRY_LEN..].to_vec())
    };
    let ext_before = ext_of(&p);
    let authority = p.o.s.w.payer.pubkey();

    swap(&mut p.o.s.w.svm, &old, &authority);
    assert!(!runs_new_code(&mut p.o.s.w, p.o.registry), "the old program runs");
    // The old program reads the longer registry (a report), and reads and writes the longer pool (an open, a close).
    p.report(51 * P, 30).ok();
    let under_old = p.open(a, &s, true, 50 * USDC, 10_000, 51 * P);
    p.request_close(a, counted, &s, u64::MAX).ok();
    p.report(51 * P, 10).ok();
    p.execute(a, counted).ok();
    assert!(p.closed(&counted));
    let ext_after = ext_of(&p);
    assert_eq!((ext_after.0, ext_after.2), (ext_before.0, ext_before.2), "the accounts keep their length");
    assert!(ext_after.1[7..] == ext_before.1[7..] && ext_after.3 == ext_before.3, "and the extensions' bytes");
    println!("the old program ran a report, an open and a close on the extended accounts");

    swap(&mut p.o.s.w.svm, &new_so(), &authority);
    assert!(runs_new_code(&mut p.o.s.w, p.o.registry), "the new program runs again");
    // The old program closed a counted position and filled one the aggregates never saw: closing that
    // one finds them inconsistent, turns the haircut off and still pays.
    p.request_close(a, under_old, &s, 0).ok();
    p.report(51 * P, 10).ok();
    let sent = p.execute(a, under_old);
    sent.ok();
    assert_eq!(sent.events::<AggregatesInconsistent>().len(), 1);
    assert!(sent.events::<PositionClosed>()[0].payout > 0);
    // A reset counts every open position again: register, reconcile, and the haircut may turn on.
    p.o.at(p.o.now() + 1);
    reset_perp_aggregates(&mut p.o).ok();
    p.o.s.w.send(&[], vec![register_ix(&p.o, before, 1)]).ok();
    p.o.s.w.send(&[], vec![reconcile_ix(&p.o, 0, 1)]).ok();
    set_perp_rules(&mut p.o, RULE_HAIRCUT, 0).ok();
    let e = pool_ext(&p.o.s.w).unwrap();
    assert_eq!((e.slots[0].long.qty.u(), e.slots[0].short.qty.u(), e.counted), (p.position(&before).qty, 0, 1));
}

#[derive(serde::Deserialize)]
struct Raw {
    address: String,
    owner: String,
    lamports: String,
    data: String,
}

#[derive(serde::Deserialize)]
struct Meta {
    slot: String,
    time: i64,
    registry: String,
    pool: String,
    config: String,
    series: Option<String>,
}

struct Live {
    w: World,
    registry: Address,
    config: Address,
    keys: Vec<SigningKey>,
    run: u64,
    t: i64,
}

impl Live {
    fn reg(&self) -> Registry {
        let d = self.w.svm.get_account(&self.registry).unwrap().data;
        bytemuck::pod_read_unaligned(&d[8..8 + std::mem::size_of::<Registry>()])
    }

    /// A report on every live trend at its index, `dt` seconds on, signed by `signers` (indexes into `keys`).
    fn report(&mut self, signers: &[usize], dt: i64) -> Sent {
        self.t += dt;
        let mut c: Clock = self.w.svm.get_sysvar();
        c.unix_timestamp = self.t;
        c.slot += (dt.max(1) as u64) * 2;
        self.w.svm.set_sysvar(&c);
        let r = self.reg();
        self.run = self.run.max(r.last_run_id) + 1;
        let live: Vec<(u8, u32, u64)> = (0..r.slots.len())
            .filter(|&i| r.slots[i].status != STATUS_EMPTY && r.slots[i].status != STATUS_RETIRED)
            .map(|i| (i as u8, r.slots[i].number, r.slots[i].index))
            .collect();
        let mut b = b"tredio/report/v1".to_vec();
        b.extend(self.registry.as_ref());
        b.extend(self.run.to_le_bytes());
        b.extend(self.t.to_le_bytes());
        b.push(live.len() as u8);
        for (slot, number, index) in &live {
            b.push(*slot);
            b.extend(number.to_le_bytes());
            b.extend(index.to_le_bytes());
        }
        let keys: Vec<&SigningKey> = signers.iter().map(|&i| &self.keys[i]).collect();
        let sub = ix(tredio_id(), tredio::instruction::SubmitReport { report: b.clone() }, vec![r_(self.config), w(self.registry), r_(ix_sysvar())]);
        self.w.send(&[], vec![sigs(&keys, &b, 2), sub])
    }
}

fn r_(a: Address) -> solana_instruction::AccountMeta {
    r(a)
}

fn addr_of(s: &str) -> Address {
    s.parse().unwrap()
}

/// The cutover on devnet's own accounts: the old program on the dumped state, the upgrade, a report, a
/// close and an open on accounts that are not extended yet, the resize, every live position registered
/// and every slot reconciled, the rules switched on, reports with and without the enclave, a close, an
/// open and an order under the rules, and a rollback to the old program that still runs on it all.
#[test]
#[ignore = "needs TREDIO_DUMPS and TREDIO_OLD_SO"]
fn cutover_on_devnet_dumps() {
    let dir = std::env::var("TREDIO_DUMPS").expect("TREDIO_DUMPS must name a folder bun scripts/dump-cutover.ts wrote");
    let old = old_so();
    let raws: Vec<Raw> = serde_json::from_str(&std::fs::read_to_string(format!("{dir}/accounts.json")).unwrap()).unwrap();
    let meta: Meta = serde_json::from_str(&std::fs::read_to_string(format!("{dir}/meta.json")).unwrap()).unwrap();
    use base64::Engine as _;
    let mut svm = LiteSVM::new();
    let payer = Keypair::new();
    svm.airdrop(&payer.pubkey(), 1_000_000_000_000).unwrap();
    load_upgradeable(&mut svm, tredio_id(), &old, &payer.pubkey());
    let mut accounts: BTreeMap<Address, solana_account::Account> = BTreeMap::new();
    for a in &raws {
        let data = base64::engine::general_purpose::STANDARD.decode(&a.data).unwrap();
        accounts.insert(
            addr_of(&a.address),
            solana_account::Account { lamports: a.lamports.parse().unwrap(), data, owner: addr_of(&a.owner), executable: false, rent_epoch: 0 },
        );
    }
    let (registry, config, pool) = (addr_of(&meta.registry), addr_of(&meta.config), addr_of(&meta.pool));
    // Rewritten: the config's admin, so the rehearsal can act as the admin.
    accounts.get_mut(&config).unwrap().data[8..40].copy_from_slice(payer.pubkey().as_ref());
    // Rewritten: one trading account that owns an open position, the one holding the most USDC, gets a test wallet.
    let positions: Vec<(Address, PerpPosition)> = accounts
        .iter()
        .filter(|(_, a)| a.owner == tredio_id() && a.data.starts_with(<PerpPosition as anchor_lang::Discriminator>::DISCRIMINATOR))
        .map(|(k, a)| (*k, anchor_lang::AccountDeserialize::try_deserialize(&mut a.data.as_slice()).unwrap()))
        .collect();
    let open: Vec<&(Address, PerpPosition)> = positions.iter().filter(|(_, p)| p.state == OPEN_POSITION || p.state == PENDING_CLOSE).collect();
    let usdc_of = |a: &solana_account::Account| u64::from_le_bytes(a.data[8 + 1 + 1 + 32 + 33 + 32 + 8..][..8].try_into().unwrap());
    let (mine_addr, mine_pos) = open
        .iter()
        .filter(|(_, p)| p.state == OPEN_POSITION)
        .max_by_key(|(_, p)| usdc_of(&accounts[&addr(p.account)]))
        .map(|(k, p)| (addr(p.account), *k))
        .expect("an open position");
    let wallet = Keypair::new();
    svm.airdrop(&wallet.pubkey(), 10_000_000_000).unwrap();
    {
        let d = &mut accounts.get_mut(&mine_addr).unwrap().data;
        d[8] = 0; // a wallet owner
        d[10..42].copy_from_slice(wallet.pubkey().as_ref());
    }
    // LiteSVM's rent is higher than devnet's: each account is topped up to its rent exemption here.
    for (k, mut a) in accounts {
        a.lamports = a.lamports.max(svm.minimum_balance_for_rent_exemption(a.data.len()));
        svm.set_account(k, a).unwrap();
    }
    let mut c: Clock = svm.get_sysvar();
    c.unix_timestamp = meta.time;
    c.slot = meta.slot.parse().unwrap();
    svm.set_sysvar(&c);
    let keys: Vec<SigningKey> = (0..6).map(|_| SigningKey::generate(&mut rand::rngs::OsRng)).collect();
    let mut l = Live { w: World { svm, payer: payer.insecure_clone() }, registry, config, keys, run: 0, t: meta.time };
    println!("{} dumped accounts, {} open perp positions, account {} given a test wallet", raws.len(), open.len(), mine_addr);

    // The old program: it installs the test signer set (as set_signers with the live keys would) and takes a report.
    let set: Vec<_> = l.keys.iter().map(|k| anchor_lang::prelude::Pubkey::new_from_array(k.verifying_key().to_bytes())).collect();
    let admin = payer.pubkey();
    l.w.send(&[], vec![ix(tredio_id(), tredio::instruction::SetSigners { signers: set.clone(), threshold: 4 }, vec![r(config), w(registry), rs(admin)])]).ok();
    assert!(!runs_new_code(&mut l.w, registry));
    let sent = l.report(&[0, 1, 2, 3], 5);
    sent.ok();
    println!("old program: report on {} live trends, {} CU", l.reg().slots.iter().filter(|s| s.status == 1 || s.status == 2).count(), sent.cu);

    // The upgrade.
    swap(&mut l.w.svm, &new_so(), &admin);
    let sent = l.report(&[0, 1, 2, 3], 5);
    sent.ok();
    println!("new program, not extended: report {} CU", sent.cu);
    let n = |p: &PerpPosition| p.trend_number;
    let mp: PerpPosition = l.w.account(&mine_pos);
    let execute = |l: &mut Live, owner: Address, pos: Address, number: u32| {
        let t: tredio::registry::Trend = l.w.account(&pda(&[b"trend", &number.to_le_bytes()], &tredio_id()));
        let payer = l.w.payer.pubkey();
        let metas = vec![
            w(config),
            r(registry),
            w(pool),
            w(pda(&[b"perp", &number.to_le_bytes()], &tredio_id())),
            w(pda(&[b"trend", &number.to_le_bytes()], &tredio_id())),
            w(pda(&[b"earn", t.surfacer.as_ref()], &tredio_id())),
            w(owner),
            w(pos),
            w(addr(l.w.account::<PerpPosition>(&pos).rent_payer)),
            ws(payer),
            r(system()),
            w(marker_of(&pos)),
        ];
        l.w.send(&[], vec![ix(tredio_id(), tredio::instruction::ExecutePerp {}, metas)])
    };
    let request_close = |l: &mut Live, pos: Address, long: bool| {
        let i = ix(
            tredio_id(),
            tredio::instruction::RequestClose { acceptable_index: if long { 0 } else { u64::MAX } },
            vec![r(config), r(registry), w(mine_addr), w(pos), rs(wallet.pubkey())],
        );
        l.w.send(&[&wallet], vec![i])
    };
    let request_open = |l: &mut Live, number: u32, slot: u8| {
        let seq = l.w.account::<TradingAccount>(&mine_addr).perp_seq;
        let pos = pda(&[b"position", mine_addr.as_ref(), &seq.to_le_bytes()], &tredio_id());
        let req = PerpRequest { trend_number: number, slot, is_long: true, margin: 5 * USDC, leverage_bps: 10_000, acceptable_index: u64::MAX };
        let payer = l.w.payer.pubkey();
        let sent = l.w.send(
            &[&wallet],
            vec![ix(
                tredio_id(),
                tredio::instruction::RequestOpen { request: req },
                vec![r(config), r(registry), w(mine_addr), w(pos), rs(wallet.pubkey()), ws(payer), r(system())],
            )],
        );
        (sent, pos)
    };
    // A close and an open on the new program before anything is extended (and, for the measure, the
    // same close on the old program from the same state).
    {
        let snapshot = l.w.svm.clone();
        let (run, t) = (l.run, l.t);
        swap(&mut l.w.svm, &old, &admin);
        request_close(&mut l, mine_pos, mp.is_long).ok();
        l.report(&[0, 1, 2, 3], 5).ok();
        let sent = execute(&mut l, mine_addr, mine_pos, n(&mp));
        sent.ok();
        println!("old program: close {} CU, paid {}", sent.cu, sent.events::<PositionClosed>()[0].payout);
        (l.w.svm, l.run, l.t) = (snapshot, run, t);
    }
    request_close(&mut l, mine_pos, mp.is_long).ok();
    l.report(&[0, 1, 2, 3], 5).ok();
    let sent = execute(&mut l, mine_addr, mine_pos, n(&mp));
    sent.ok();
    println!("new program, not extended: close {} CU, paid {}", sent.cu, sent.events::<PositionClosed>()[0].payout);
    let (sent, opened) = request_open(&mut l, mp.trend_number, mp.slot);
    sent.ok();
    l.report(&[0, 1, 2, 3], 5).ok();
    let sent = execute(&mut l, mine_addr, opened, mp.trend_number);
    sent.ok();
    println!("new program, not extended: open {} CU, filled {}", sent.cu, !sent.events::<PositionOpened>().is_empty());

    // The resize, then every position from before counted and every slot reconciled.
    let (ri, pi) = (l.w.resize_registry_ix(registry), l.w.resize_pool_ix());
    l.w.send(&[], vec![ri]).ok();
    l.w.send(&[], vec![pi]).ok();
    let every: Vec<Address> = positions.iter().map(|(k, _)| *k).chain(std::iter::once(opened)).collect();
    let still_open: Vec<(Address, PerpPosition)> = every
        .iter()
        .filter(|k| l.w.svm.get_account(k).is_some_and(|a| a.lamports > 0))
        .map(|k| (*k, l.w.account::<PerpPosition>(k)))
        .filter(|(_, p)| p.state == OPEN_POSITION || p.state == PENDING_CLOSE)
        .collect();
    for (k, p) in &still_open {
        let i = register(&l.w, *k, p.trend_number);
        l.w.send(&[], vec![i]).ok();
    }
    let reg = l.reg();
    let mut reconciled = 0;
    for (slot, t) in reg.slots.iter().enumerate() {
        if t.status == STATUS_EMPTY {
            continue;
        }
        let i = ix(
            tredio_id(),
            tredio::instruction::ReconcilePerps { slot: slot as u8 },
            vec![r(config), r(registry), w(pool), r(pda(&[b"perp", &t.number.to_le_bytes()], &tredio_id()))],
        );
        l.w.send(&[], vec![i]).ok();
        reconciled += 1;
    }
    println!("{} positions registered, {reconciled} slots reconciled", still_open.len());
    let rules = ix(
        tredio_id(),
        tredio::instruction::SetPerpRules { rules: RULE_HAIRCUT | RULE_OPEN_FILLS, insurance_fee_bps: 1_000 },
        vec![r(config), r(registry), w(pool), rs(admin)],
    );
    l.w.send(&[], vec![rules]).ok();
    let attested = set[5];
    l.w.send(
        &[],
        vec![ix(
            tredio_id(),
            tredio::instruction::SetEnclaveRule { attested, fallback_after: 0, fallback_max_move_bps: 0 },
            vec![r(config), w(registry), rs(admin)],
        )],
    )
    .ok();
    l.w.send(
        &[],
        vec![ix(
            tredio_id(),
            tredio::instruction::SetFairParams {
                variance_per_sec_wad: 0,
                changes_per_sec_wad: 1_000_000_000_000_000_000 / 1_800,
                drift_per_sec_wad: -1_000_000_000_000,
            },
            vec![r(config), w(registry), rs(admin)],
        )],
    )
    .ok();

    // Reports under the enclave rule: with the enclave, refused without it, then a fallback after its window.
    let sent = l.report(&[0, 1, 2, 5], 5);
    sent.ok();
    println!("rules on: report with the enclave {} CU", sent.cu);
    l.report(&[0, 1, 2, 3], 5).fails_with("EnclaveRequired");
    let sent = l.report(&[0, 1, 2, 3], 300);
    sent.ok();
    assert_eq!(sent.events::<FallbackReport>().len(), 1);
    println!("rules on: fallback report {} CU", sent.cu);
    // A close and an open under the rules, and an order on the dumped series' book.
    request_close(&mut l, opened, true).ok();
    l.report(&[0, 1, 2, 5], 5).ok();
    let sent = execute(&mut l, mine_addr, opened, mp.trend_number);
    sent.ok();
    println!("rules on: close {} CU, paid {}", sent.cu, sent.events::<PositionClosed>()[0].payout);
    let (sent, opened2) = request_open(&mut l, mp.trend_number, mp.slot);
    sent.ok();
    l.report(&[0, 1, 2, 5], 5).ok();
    let sent = execute(&mut l, mine_addr, opened2, mp.trend_number);
    sent.ok();
    println!("rules on: open {} CU, filled {}", sent.cu, !sent.events::<PositionOpened>().is_empty());
    if let Some(series) = meta.series.as_deref().map(addr_of) {
        let s: tredio::instructions::Series = l.w.account(&series);
        let order = tredio::instructions::OrderArgs { side: 0, dir: 0, tick: 1, size: 1_000_000, tif: 2, max_fills: 1 };
        let pos = pda(&[b"pos", mine_addr.as_ref(), &s.id.to_le_bytes()], &tredio_id());
        let payer = l.w.payer.pubkey();
        let metas = vec![r(config), r(registry), r(series), w(addr(s.market)), w(mine_addr), w(pos), rs(wallet.pubkey()), ws(payer), r(system())];
        let sent = l.w.send(&[&wallet], vec![ix(tredio_id(), tredio::instruction::Place { order }, metas)]);
        sent.ok();
        println!("rules on: an order on series {} ({} CU)", s.id, sent.cu);
    }
    let e = pool_ext(&l.w).unwrap();
    println!("pool extension: {} positions counted, insurance {}, deficit {}", e.counted, e.insurance, e.deficit);

    // A rollback to the old program still runs on all of it: a report and a close.
    swap(&mut l.w.svm, &old, &admin);
    assert!(!runs_new_code(&mut l.w, registry));
    l.report(&[0, 1, 2, 3], 5).ok();
    request_close(&mut l, opened2, true).ok();
    l.report(&[0, 1, 2, 3], 5).ok();
    execute(&mut l, mine_addr, opened2, mp.trend_number).ok();
    let cfg: Config = l.w.account(&config);
    println!("rolled back: report and close on the old program (admin {})", cfg.admin);
}

/// `register_position` for `pos`, paid by the world's payer.
fn register(w: &World, pos: Address, trend_number: u32) -> solana_instruction::Instruction {
    let market = pda(&[b"perp", &trend_number.to_le_bytes()], &tredio_id());
    ix(tredio_id(), tredio::instruction::RegisterPosition {}, vec![w_(pool_key()), r(market), r(pos), w_(marker_of(&pos)), ws(w.payer.pubkey()), r(system())])
}
