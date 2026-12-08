//! Helpers for the registry's and the pool's extensions (the release of 2026-12-07): growing them,
//! reading them, the admin's rule setters, and a perps harness that passes count markers.
use solana_address::Address;
use solana_instruction::Instruction;
use solana_keypair::Keypair;
use solana_signer::Signer;
use tredio::ext::{PoolExt, RegistryExt, POOL_EXT_LEN, POOL_EXT_OFFSET, REGISTRY_EXT_LEN, REGISTRY_LEN};
use tredio::instructions::{PerpPosition, PerpRequest, Pool};
use tredio::state::TradingAccount;

use crate::kit::*;
use crate::oracle_kit::*;

pub const P: u64 = 1_000_000;

pub fn pool_key() -> Address {
    pda(&[b"pool"], &tredio_id())
}

/// The registry's extension, if the registry has been extended.
pub fn registry_ext(o: &Oracle) -> Option<RegistryExt> {
    let d = o.s.w.svm.get_account(&o.registry)?.data;
    (d.len() >= REGISTRY_LEN + REGISTRY_EXT_LEN).then(|| bytemuck::pod_read_unaligned(&d[REGISTRY_LEN..REGISTRY_LEN + REGISTRY_EXT_LEN]))
}

/// The pool's extension, if the pool has been extended.
pub fn pool_ext(w: &World) -> Option<PoolExt> {
    let d = w.svm.get_account(&pool_key())?.data;
    (d.len() >= POOL_EXT_OFFSET + POOL_EXT_LEN).then(|| bytemuck::pod_read_unaligned(&d[POOL_EXT_OFFSET..POOL_EXT_OFFSET + POOL_EXT_LEN]))
}

/// Extends the registry unless this run already did (`TREDIO_EXTENDED=1`).
pub fn extend_registry(o: &mut Oracle) {
    if registry_ext(o).is_none() {
        let i = o.s.w.resize_registry_ix(o.registry);
        o.s.w.send(&[], vec![i]).ok();
    }
    assert!(registry_ext(o).is_some());
}

/// Extends the pool unless this run already did.
pub fn extend_pool(w: &mut World) {
    if pool_ext(w).is_none() {
        let i = w.resize_pool_ix();
        w.send(&[], vec![i]).ok();
    }
    assert!(pool_ext(w).is_some());
}

pub fn signer_key(o: &Oracle, i: usize) -> anchor_lang::prelude::Pubkey {
    anchor_lang::prelude::Pubkey::new_from_array(o.keys[i].verifying_key().to_bytes())
}

/// `set_enclave_rule` by `by` (the admin is the kit's payer).
pub fn set_enclave_rule_by(o: &mut Oracle, by: &Keypair, attested: anchor_lang::prelude::Pubkey, fallback_after: i64, fallback_max_move_bps: i64) -> Sent {
    let i = ix(
        tredio_id(),
        tredio::instruction::SetEnclaveRule { attested, fallback_after, fallback_max_move_bps },
        vec![r(o.s.config), w(o.registry), rs(by.pubkey())],
    );
    o.s.w.send_by(by, &[by], vec![i])
}

pub fn set_enclave_rule(o: &mut Oracle, attested: anchor_lang::prelude::Pubkey, fallback_after: i64, fallback_max_move_bps: i64) -> Sent {
    let admin = o.s.w.payer.insecure_clone();
    set_enclave_rule_by(o, &admin, attested, fallback_after, fallback_max_move_bps)
}

pub fn set_fair_params_by(o: &mut Oracle, by: &Keypair, variance_per_sec_wad: u64, changes_per_sec_wad: u64, drift_per_sec_wad: i64) -> Sent {
    let i = ix(
        tredio_id(),
        tredio::instruction::SetFairParams { variance_per_sec_wad, changes_per_sec_wad, drift_per_sec_wad },
        vec![r(o.s.config), w(o.registry), rs(by.pubkey())],
    );
    o.s.w.send_by(by, &[by], vec![i])
}

pub fn set_signers(o: &mut Oracle, keys: &[usize], threshold: u8) -> Sent {
    let admin = o.s.w.payer.insecure_clone();
    let signers = keys.iter().map(|&k| signer_key(o, k)).collect();
    o.s.w.send(&[], vec![ix(tredio_id(), tredio::instruction::SetSigners { signers, threshold }, vec![r(o.s.config), w(o.registry), rs(admin.pubkey())])])
}

pub fn set_perp_rules(o: &mut Oracle, rules: u64, insurance_fee_bps: u64) -> Sent {
    let admin = o.s.w.payer.insecure_clone();
    o.s.w.send(
        &[],
        vec![ix(
            tredio_id(),
            tredio::instruction::SetPerpRules { rules, insurance_fee_bps },
            vec![r(o.s.config), r(o.registry), w(pool_key()), rs(admin.pubkey())],
        )],
    )
}

pub fn reset_perp_aggregates(o: &mut Oracle) -> Sent {
    let admin = o.s.w.payer.insecure_clone();
    o.s.w.send(&[], vec![ix(tredio_id(), tredio::instruction::ResetPerpAggregates {}, vec![r(o.s.config), r(o.registry), w(pool_key()), rs(admin.pubkey())])])
}

pub fn marker_of(pos: &Address) -> Address {
    pda(&[b"counted", pos.as_ref()], &tredio_id())
}

pub fn register_ix(o: &Oracle, pos: Address, trend_number: u32) -> Instruction {
    let payer = o.s.w.payer.pubkey();
    let market = pda(&[b"perp", &trend_number.to_le_bytes()], &tredio_id());
    ix(tredio_id(), tredio::instruction::RegisterPosition {}, vec![w(pool_key()), r(market), r(pos), w(marker_of(&pos)), ws(payer), r(system())])
}

pub fn reconcile_ix(o: &Oracle, slot: u8, trend_number: u32) -> Instruction {
    let market = pda(&[b"perp", &trend_number.to_le_bytes()], &tredio_id());
    ix(tredio_id(), tredio::instruction::ReconcilePerps { slot }, vec![r(o.s.config), r(o.registry), w(pool_key()), r(market)])
}

pub fn deposit_insurance_ix(acct: Address, owner: &Address, amount: u64) -> Instruction {
    ix(tredio_id(), tredio::instruction::DepositInsurance { amount }, vec![w(pool_key()), w(acct), rs(*owner)])
}

/// A perps world on trend 1 in slot 0 (listed at 50 points) with `pool_usdc` in the pool; every
/// execute, settlement and liquidation names the position's count marker.
pub struct Perps {
    pub o: Oracle,
    pub pool: Address,
    pub run: u64,
}

impl Perps {
    pub fn new(pool_usdc: u64) -> Self {
        let mut o = Oracle::new();
        o.list(&[0, 1, 2], 0, 1, "jensen-huang", 50 * P).ok();
        let pool = pool_key();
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
        let mut p = Perps { o, pool, run: 0 };
        if pool_usdc > 0 {
            let (house, _s, acct) = crate::series_kit::trader(&mut p.o, pool_usdc, 0);
            p.o.s
                .w
                .send(&[&house], vec![ix(tredio_id(), tredio::instruction::DepositPool { amount: pool_usdc }, vec![w(pool), w(acct), rs(house.pubkey())])])
                .ok();
        }
        p
    }

    /// A report on trend 1 `dt` seconds on, observed then; signed by keys 0, 1 and 2 unless `signers` says otherwise.
    pub fn report(&mut self, index: u64, dt: i64) -> Sent {
        self.report_by(&[0, 1, 2], index, dt)
    }

    pub fn report_by(&mut self, signers: &[usize], index: u64, dt: i64) -> Sent {
        self.run += 1;
        let t = self.o.now() + dt;
        self.o.at(t);
        let rep = self.o.report(self.run, t, &[(0, 1, index)]);
        self.o.submit(signers, rep)
    }

    pub fn position_key(acct: &Address, seq: u64) -> Address {
        pda(&[b"position", acct.as_ref(), &seq.to_le_bytes()], &tredio_id())
    }

    pub fn request_open(&mut self, acct: Address, signer: &Keypair, is_long: bool, margin: u64, leverage_bps: u32, acceptable_index: u64) -> (Sent, Address) {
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

    pub fn request_close(&mut self, acct: Address, pos: Address, signer: &Keypair, acceptable_index: u64) -> Sent {
        self.o.s.w.send(
            &[signer],
            vec![ix(
                tredio_id(),
                tredio::instruction::RequestClose { acceptable_index },
                vec![r(self.o.s.config), r(self.o.registry), w(acct), w(pos), rs(signer.pubkey())],
            )],
        )
    }

    fn execute_metas(&self, acct: Address, pos: Address, marker: bool) -> Vec<solana_instruction::AccountMeta> {
        let payer = self.o.s.w.payer.pubkey();
        let mut m = vec![
            w(self.o.s.config),
            r(self.o.registry),
            w(self.pool),
            w(pda(&[b"perp", &1u32.to_le_bytes()], &tredio_id())),
            w(pda(&[b"trend", &1u32.to_le_bytes()], &tredio_id())),
            w(pda(&[b"earn", &[7u8; 32]], &tredio_id())),
            w(acct),
            w(pos),
            w(payer),
            ws(payer),
            r(system()),
        ];
        if marker {
            m.push(w(marker_of(&pos)));
        }
        m
    }

    pub fn execute_ix(&self, acct: Address, pos: Address) -> Instruction {
        ix(tredio_id(), tredio::instruction::ExecutePerp {}, self.execute_metas(acct, pos, true))
    }

    pub fn execute(&mut self, acct: Address, pos: Address) -> Sent {
        let i = self.execute_ix(acct, pos);
        self.o.s.w.send(&[], vec![i])
    }

    /// An execute that does not name the count marker (as a keeper from before the release would send it).
    pub fn execute_without_marker(&mut self, acct: Address, pos: Address) -> Sent {
        let i = ix(tredio_id(), tredio::instruction::ExecutePerp {}, self.execute_metas(acct, pos, false));
        self.o.s.w.send(&[], vec![i])
    }

    pub fn settle_retired(&mut self, acct: Address, pos: Address) -> Sent {
        let i = ix(tredio_id(), tredio::instruction::SettleRetired {}, self.execute_metas(acct, pos, true));
        self.o.s.w.send(&[], vec![i])
    }

    pub fn liquidate(&mut self, acct: Address, pos: Address, by: Address) -> Sent {
        let market = pda(&[b"perp", &1u32.to_le_bytes()], &tredio_id());
        let payer = self.o.s.w.payer.pubkey();
        let i = ix(
            tredio_id(),
            tredio::instruction::Liquidate {},
            vec![r(self.o.s.config), r(self.o.registry), w(self.pool), w(market), w(acct), w(pos), w(by), w(payer), w(marker_of(&pos))],
        );
        self.o.s.w.send(&[], vec![i])
    }

    pub fn usdc(&self, acct: &Address) -> u64 {
        self.o.s.w.account::<TradingAccount>(acct).usdc
    }

    pub fn pool(&self) -> Pool {
        self.o.s.w.account(&self.pool)
    }

    pub fn position(&self, pos: &Address) -> PerpPosition {
        self.o.s.w.account(pos)
    }

    pub fn closed(&self, pos: &Address) -> bool {
        self.o.s.w.svm.get_account(pos).is_none_or(|x| x.lamports == 0)
    }

    /// Opens a position at the next report (at `index`) and returns it.
    pub fn open(&mut self, acct: Address, signer: &Keypair, is_long: bool, margin: u64, leverage_bps: u32, index: u64) -> Address {
        let (sent, pos) = self.request_open(acct, signer, is_long, margin, leverage_bps, if is_long { u64::MAX } else { 0 });
        sent.ok();
        self.report(index, 10).ok();
        self.execute(acct, pos).ok();
        assert_eq!(self.position(&pos).state, 1, "opened");
        pos
    }
}
