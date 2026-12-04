//! Registry helpers shared by the tests: a registry with five signers (threshold three), and
//! builders for signed listings and reports.
use ed25519_dalek::{Signer as _, SigningKey};
use solana_address::Address;
use solana_instruction::Instruction;
use solana_signer::Signer;
use tredio::registry::{Registry, RegistryParams as Params};

use crate::kit::*;

pub fn params() -> Params {
    Params {
        staleness_limit: 600,
        max_move_bps: 5_000,
        attention_floor: 5_000_000,
        cooling_window: 1_800,
        retire_window: 3_600,
        stale_retire_window: 7_200,
        settlement_tolerance: 600,
        max_report_age: 300,
        max_future_skew: 60,
    }
}

pub struct Oracle {
    pub s: Setup,
    pub registry: Address,
    pub keys: Vec<SigningKey>,
}

/// One Ed25519 precompile instruction with a signature by each key over the bytes at offset 12 of
/// instruction `msg_ix` (the listing or report argument).
pub fn sigs(keys: &[&SigningKey], signed: &[u8], msg_ix: u16) -> Instruction {
    let k = keys.len();
    let base = 2 + 14 * k;
    let mut d = vec![k as u8, 0];
    let mut payload = vec![];
    for (i, key) in keys.iter().enumerate() {
        let pk_off = (base + i * 96) as u16;
        for v in [pk_off + 32, u16::MAX, pk_off, u16::MAX, 12, signed.len() as u16, msg_ix] {
            d.extend(v.to_le_bytes());
        }
        payload.extend(key.verifying_key().to_bytes());
        payload.extend(key.sign(signed).to_bytes());
    }
    d.extend(payload);
    Instruction::new_with_bytes("Ed25519SigVerify111111111111111111111111111".parse().unwrap(), &d, vec![])
}

impl Default for Oracle {
    fn default() -> Self {
        Self::new()
    }
}

impl Oracle {
    pub fn new() -> Self {
        let mut s = Setup::new();
        let registry_kp = solana_keypair::Keypair::new();
        let registry = registry_kp.pubkey();
        let keys: Vec<SigningKey> = (0..5).map(|_| SigningKey::generate(&mut rand::rngs::OsRng)).collect();
        let size = 8 + std::mem::size_of::<Registry>();
        let rent = s.w.svm.minimum_balance_for_rent_exemption(size);
        let admin = s.w.payer.insecure_clone();
        let create = solana_system_interface::instruction::create_account(&admin.pubkey(), &registry, rent, size as u64, &tredio_id());
        println!("registry account: {size} bytes, rent {rent} lamports in LiteSVM");
        let signers: Vec<_> = keys.iter().map(|k| anchor_lang::prelude::Pubkey::new_from_array(k.verifying_key().to_bytes())).collect();
        s.w.send(
            &[&registry_kp],
            vec![
                create,
                ix(
                    tredio_id(),
                    tredio::instruction::InitRegistry { params: params(), signers, threshold: 3 },
                    vec![w(s.config), w(registry), rs(admin.pubkey())],
                ),
            ],
        )
        .ok();
        Oracle { s, registry, keys }
    }

    // One argument per field of the listing's bytes, in their order.
    #[allow(clippy::too_many_arguments)]
    pub fn listing(&self, slot: u8, number: u32, id: &str, index: u64, observed_at: i64, class: u8, smart: bool) -> Vec<u8> {
        let mut b = b"tredio/listing/v1".to_vec();
        b.extend(self.registry.as_ref());
        b.push(slot);
        b.extend(number.to_le_bytes());
        b.extend(observed_at.to_le_bytes());
        b.extend(index.to_le_bytes());
        b.push(class);
        b.push(smart as u8);
        b.extend([7u8; 32]); // surfacer
        b.extend([1u8; 32]); // review request hash
        b.extend([2u8; 32]); // review response hash
        b.extend([0u8; 16]);
        b.push(id.len() as u8);
        b.extend(id.as_bytes());
        b
    }

    pub fn list(&mut self, signers: &[usize], slot: u8, number: u32, id: &str, index: u64) -> Sent {
        let l = self.listing(slot, number, id, index, self.now() - 5, 6, false);
        self.send_listing(signers, l, number)
    }

    pub fn send_listing(&mut self, signers: &[usize], l: Vec<u8>, number: u32) -> Sent {
        self.send_listing_after(signers, l, number, None)
    }

    /// Lists into a slot a retired trend (`previous`) held: the listing names its perp market.
    pub fn list_reusing(&mut self, signers: &[usize], slot: u8, number: u32, id: &str, index: u64, previous: u32) -> Sent {
        let l = self.listing(slot, number, id, index, self.now() - 5, 6, false);
        self.send_listing_after(signers, l, number, Some(previous))
    }

    pub fn send_listing_after(&mut self, signers: &[usize], l: Vec<u8>, number: u32, previous: Option<u32>) -> Sent {
        let keys: Vec<&SigningKey> = signers.iter().map(|&i| &self.keys[i]).collect();
        let trend = pda(&[b"trend", &number.to_le_bytes()], &tredio_id());
        let payer = self.s.w.payer.insecure_clone();
        let mut metas = vec![r(self.s.config), w(self.registry), w(trend), ws(payer.pubkey()), r(ix_sysvar()), r(system())];
        if let Some(p) = previous {
            metas.push(r(pda(&[b"perp", &p.to_le_bytes()], &tredio_id())));
        }
        let list = ix(tredio_id(), tredio::instruction::ListTrend { listing: l.clone(), number }, metas);
        self.s.w.send(&[], vec![sigs(&keys, &l, 2), list])
    }

    pub fn report(&self, run_id: u64, observed_at: i64, updates: &[(u8, u32, u64)]) -> Vec<u8> {
        let mut b = b"tredio/report/v1".to_vec();
        b.extend(self.registry.as_ref());
        b.extend(run_id.to_le_bytes());
        b.extend(observed_at.to_le_bytes());
        b.push(updates.len() as u8);
        for (slot, number, index) in updates {
            b.push(*slot);
            b.extend(number.to_le_bytes());
            b.extend(index.to_le_bytes());
        }
        b
    }

    pub fn submit(&mut self, signers: &[usize], report: Vec<u8>) -> Sent {
        let keys: Vec<&SigningKey> = signers.iter().map(|&i| &self.keys[i]).collect();
        let sub = ix(tredio_id(), tredio::instruction::SubmitReport { report: report.clone() }, vec![r(self.s.config), w(self.registry), r(ix_sysvar())]);
        self.s.w.send(&[], vec![sigs(&keys, &report, 2), sub])
    }

    pub fn now(&self) -> i64 {
        let c: solana_clock::Clock = self.s.w.svm.get_sysvar();
        c.unix_timestamp
    }

    pub fn at(&mut self, t: i64) {
        self.s.w.set_time(t);
    }

    /// Trends sharing the perps pool (Active or Cooling), as the program counts them.
    pub fn live_count(&self) -> u32 {
        let acc = self.s.w.svm.get_account(&self.registry).unwrap();
        bytemuck_cast(&acc.data[8..]).live_count()
    }

    pub fn slot(&self, i: usize) -> tredio::registry::Slot {
        let acc = self.s.w.svm.get_account(&self.registry).unwrap();
        let r: &Registry = bytemuck_cast(&acc.data[8..]);
        r.slots[i]
    }
}

pub fn bytemuck_cast(d: &[u8]) -> &Registry {
    assert!(d.len() >= std::mem::size_of::<Registry>());
    unsafe { &*(d.as_ptr() as *const Registry) }
}
