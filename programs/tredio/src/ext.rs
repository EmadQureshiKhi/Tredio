//! State added after the registry and the pool were created, appended after their existing bytes.
//!
//! Neither account moves a field: `resize_registry` and `resize_pool` grow them, and the new state
//! sits after the old. An account that has not been grown reads as "no extension", which is the
//! program's behaviour before the extension existed; an extension whose bytes are all zero changes
//! nothing either (every rule off, every parameter at its default). A program built before the
//! extension still loads the longer accounts: the registry's zero-copy loader needs at least its own
//! size, and the pool's Borsh decoder reads its prefix and ignores the rest.
//!
//! The registry's extension starts right after `Registry` (offset `REGISTRY_LEN`); the pool's starts
//! at offset `POOL_EXT_OFFSET`, the first 8-byte boundary after its 33 bytes. Both hold only 8-byte
//! fields (128-bit values as two `u64`), so their layout is the same on chain and on a host.
use std::cell::{Ref, RefMut};
use std::mem::size_of;

use anchor_lang::prelude::*;
use bytemuck::{Pod, Zeroable};

use crate::registry::{Registry, SLOTS};

/// Where the registry's extension starts: its discriminator and `Registry`.
pub const REGISTRY_LEN: usize = 8 + size_of::<Registry>();
pub const REGISTRY_EXT_LEN: usize = size_of::<RegistryExt>();
/// The pool's Borsh bytes (discriminator, cash, total margin, ceiling, bump) end at 33.
pub const POOL_LEN: usize = 33;
pub const POOL_EXT_OFFSET: usize = 40;
pub const POOL_EXT_LEN: usize = size_of::<PoolExt>();

/// How long the attested signer may sign nothing before a report without it is accepted (s).
pub const DEFAULT_FALLBACK_AFTER: i64 = 300;
/// How far a report without the attested signer may move a trend from the last index it signed.
pub const DEFAULT_FALLBACK_MAX_MOVE_BPS: i64 = 2_000;

/// The registry's extension: the enclave rule and the fair-value parameters.
#[derive(Clone, Copy, Pod, Zeroable, Debug)]
#[repr(C)]
pub struct RegistryExt {
    /// The attested (enclave) signer, a member of the signer set; the zero key turns the rule off.
    pub attested: Pubkey,
    /// Chain time the attested signer last signed an accepted report or listing (or the rule was set).
    pub attested_signed_at: i64,
    /// 0 for `DEFAULT_FALLBACK_AFTER`.
    pub fallback_after: i64,
    /// 0 for `DEFAULT_FALLBACK_MAX_MOVE_BPS`.
    pub fallback_max_move_bps: i64,
    /// Log-variance per second of the fair-value model (WAD); 0 for `math::VARIANCE_PER_SEC_WAD`.
    pub variance_per_sec_wad: u64,
    /// Index changes per second of the fair-value model (WAD); 0 for `math::CHANGES_PER_SEC_WAD`.
    pub changes_per_sec_wad: u64,
    /// Log drift per second of the fair-value model (WAD, signed); 0 for none.
    pub drift_per_sec_wad: i64,
    /// Reports accepted without the attested signer.
    pub fallback_reports: u64,
    pub _reserved: [u64; 9],
    /// Per slot, the last index the attested signer signed for trend `anchor_number` (or the index a
    /// fallback report found when none was recorded): fallback reports stay within their bound of it.
    pub anchor_index: [u64; SLOTS],
    /// The trend `anchor_index` belongs to; 0 when none is recorded.
    pub anchor_number: [u32; SLOTS],
}

impl RegistryExt {
    pub fn rule_on(&self) -> bool {
        self.attested != Pubkey::default()
    }

    pub fn fallback_after(&self) -> i64 {
        if self.fallback_after == 0 {
            DEFAULT_FALLBACK_AFTER
        } else {
            self.fallback_after
        }
    }

    pub fn fallback_max_move_bps(&self) -> i64 {
        if self.fallback_max_move_bps == 0 {
            DEFAULT_FALLBACK_MAX_MOVE_BPS
        } else {
            self.fallback_max_move_bps
        }
    }

    pub fn fair(&self) -> crate::math::FairParams {
        crate::math::FairParams::from_ext(self.variance_per_sec_wad, self.changes_per_sec_wad, self.drift_per_sec_wad)
    }
}

/// A 128-bit value kept as two little-endian `u64` halves, so the extension stays 8-byte aligned.
#[derive(Clone, Copy, Pod, Zeroable, Debug, Default, PartialEq, Eq)]
#[repr(C)]
pub struct W128 {
    pub lo: u64,
    pub hi: u64,
}

impl W128 {
    pub fn u(&self) -> u128 {
        (self.hi as u128) << 64 | self.lo as u128
    }
    pub fn set_u(&mut self, v: u128) {
        self.lo = v as u64;
        self.hi = (v >> 64) as u64;
    }
    pub fn i(&self) -> i128 {
        self.u() as i128
    }
    pub fn set_i(&mut self, v: i128) {
        self.set_u(v as u128)
    }
}

/// One side of one trend's counted perp positions.
#[derive(Clone, Copy, Pod, Zeroable, Debug, Default)]
#[repr(C)]
pub struct SideAgg {
    /// Sum of the positions' contracts (`qty`).
    pub qty: W128,
    /// Sum of `qty` times the entry index.
    pub entry: W128,
    /// Funding the side owes (negative: is owed), as of the market's cumulative funding `synced`.
    pub owed: W128,
    /// The market's cumulative funding for this side when the slot was last synced.
    pub synced: W128,
    /// Positions counted.
    pub count: u64,
}

/// The counted perp positions of the trend in one registry slot.
#[derive(Clone, Copy, Pod, Zeroable, Debug, Default)]
#[repr(C)]
pub struct PerpSlot {
    /// The trend these aggregates are for (0 before any).
    pub trend_number: u32,
    /// The trend whose every open position was found counted (`reconcile_perps`); 0 when none.
    pub reconciled: u32,
    pub long: SideAgg,
    pub short: SideAgg,
}

/// Haircut mode: a close is paid its claim times the pool's assets over every claim, at most 1.
pub const RULE_HAIRCUT: u64 = 1 << 0;
/// An open answered by a report before its deadline always fills (E5).
pub const RULE_OPEN_FILLS: u64 = 1 << 1;
pub const RULES: u64 = RULE_HAIRCUT | RULE_OPEN_FILLS;

/// The pool's extension: the insurance fund, the perp rules and the aggregates of counted positions.
#[derive(Clone, Copy, Pod, Zeroable)]
#[repr(C)]
pub struct PoolExt {
    /// USDC set aside in front of the pool: it covers a shortfall before any haircut.
    pub insurance: u64,
    /// What the pool paid beyond its cash while its assets covered every claim, carried against the
    /// margins it holds: the pool's own cash is `cash - deficit`.
    pub deficit: u64,
    /// `RULE_*` bits.
    pub rules: u64,
    /// The share of each perp fee (basis points of the fee) that goes to insurance, out of the protocol's share.
    pub insurance_fee_bps: u64,
    /// Positions filled after this time are counted at their fill; earlier ones are registered.
    pub since: i64,
    /// Bumped by `reset_perp_aggregates`: count markers of an earlier epoch no longer count.
    pub epoch: u64,
    /// Trends numbered from here were listed after `since`, so none of their positions predates it.
    pub since_number: u64,
    /// Positions counted.
    pub counted: u64,
    /// Closes paid less than their claim.
    pub haircuts: u64,
    pub _reserved: [u64; 7],
    pub slots: [PerpSlot; SLOTS],
}

impl PoolExt {
    pub fn rule(&self, bit: u64) -> bool {
        self.rules & bit != 0
    }
}

/// The registry and, when it has been extended, its extension, from one borrow of its data. The
/// caller's `AccountLoader` has checked the owner and the discriminator.
pub fn registry_parts<'a>(info: &'a AccountInfo) -> Result<(Ref<'a, Registry>, Option<Ref<'a, RegistryExt>>)> {
    let data = info.try_borrow_data()?;
    require!(data.len() >= REGISTRY_LEN, ErrorCode::AccountDidNotDeserialize);
    let has_ext = data.len() >= REGISTRY_LEN + REGISTRY_EXT_LEN;
    let (head, tail) = Ref::map_split(data, |d| d.split_at(REGISTRY_LEN));
    let reg = Ref::map(head, |h| bytemuck::from_bytes::<Registry>(&h[8..]));
    let ext = has_ext.then(|| Ref::map(tail, |t| bytemuck::from_bytes::<RegistryExt>(&t[..REGISTRY_EXT_LEN])));
    Ok((reg, ext))
}

/// `registry_parts`, writable.
pub fn registry_parts_mut<'a>(info: &'a AccountInfo) -> Result<(RefMut<'a, Registry>, Option<RefMut<'a, RegistryExt>>)> {
    require!(info.is_writable, ErrorCode::AccountNotMutable);
    let data = info.try_borrow_mut_data()?;
    require!(data.len() >= REGISTRY_LEN, ErrorCode::AccountDidNotDeserialize);
    let has_ext = data.len() >= REGISTRY_LEN + REGISTRY_EXT_LEN;
    let (head, tail) = RefMut::map_split(data, |d| d.split_at_mut(REGISTRY_LEN));
    let reg = RefMut::map(head, |h| bytemuck::from_bytes_mut::<Registry>(&mut h[8..]));
    let ext = has_ext.then(|| RefMut::map(tail, |t| bytemuck::from_bytes_mut::<RegistryExt>(&mut t[..REGISTRY_EXT_LEN])));
    Ok((reg, ext))
}

/// The pool's extension, when it has been extended.
pub fn pool_ext<'a>(info: &'a AccountInfo) -> Result<Option<Ref<'a, PoolExt>>> {
    let data = info.try_borrow_data()?;
    if data.len() < POOL_EXT_OFFSET + POOL_EXT_LEN {
        return Ok(None);
    }
    Ok(Some(Ref::map(data, |d| bytemuck::from_bytes::<PoolExt>(&d[POOL_EXT_OFFSET..POOL_EXT_OFFSET + POOL_EXT_LEN]))))
}

/// `pool_ext`, writable.
pub fn pool_ext_mut<'a>(info: &'a AccountInfo) -> Result<Option<RefMut<'a, PoolExt>>> {
    let data = info.try_borrow_mut_data()?;
    if data.len() < POOL_EXT_OFFSET + POOL_EXT_LEN {
        return Ok(None);
    }
    Ok(Some(RefMut::map(data, |d| bytemuck::from_bytes_mut::<PoolExt>(&mut d[POOL_EXT_OFFSET..POOL_EXT_OFFSET + POOL_EXT_LEN]))))
}

/// Grows a program-owned account to `target` bytes (by at most the runtime's 10,240 a call), the
/// payer topping up its rent. Returns the new length.
pub fn grow<'info>(account: &AccountInfo<'info>, payer: &AccountInfo<'info>, system: &AccountInfo<'info>, target: usize) -> Result<usize> {
    let len = account.data_len();
    require!(len < target, crate::error::TredioError::AlreadyExtended);
    let next = target.min(len + anchor_lang::solana_program::entrypoint::MAX_PERMITTED_DATA_INCREASE);
    let rent = Rent::get()?.minimum_balance(next);
    let lamports = account.lamports();
    if rent > lamports {
        anchor_lang::system_program::transfer(
            CpiContext::new(system.key(), anchor_lang::system_program::Transfer { from: payer.clone(), to: account.clone() }),
            rent - lamports,
        )?;
    }
    account.resize(next)?;
    Ok(next)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn layouts_are_stable() {
        assert_eq!(REGISTRY_LEN, 234_336, "the live registry's length");
        assert_eq!(REGISTRY_EXT_LEN, 928);
        assert_eq!(size_of::<SideAgg>(), 72);
        assert_eq!(size_of::<PerpSlot>(), 152);
        assert_eq!(POOL_EXT_LEN, 128 + 64 * 152);
        assert_eq!(REGISTRY_LEN % 8, 0);
        assert_eq!(POOL_EXT_OFFSET % 8, 0);
        // One resize call grows each account in full.
        assert!(REGISTRY_EXT_LEN <= 10_240 && POOL_EXT_OFFSET + POOL_EXT_LEN - POOL_LEN <= 10_240);
    }

    #[test]
    fn wide_values_round_trip() {
        let mut w = W128::default();
        for v in [0i128, 1, -1, i128::MAX, i128::MIN, 1 << 100, -(1 << 90)] {
            w.set_i(v);
            assert_eq!(w.i(), v);
        }
        w.set_u(u128::MAX);
        assert_eq!(w.u(), u128::MAX);
    }
}
