//! Series helpers shared by the tests: opening series, trading accounts with sessions, minting.
use solana_address::Address;
use solana_keypair::Keypair;
use solana_signer::Signer;
use tredio::state::{action, OwnerAction, SessionGrant};

use crate::kit::*;
use crate::oracle_kit::*;

pub fn sid(id: u64) -> [u8; 8] {
    id.to_le_bytes()
}

pub fn open_series(o: &mut Oracle, slot: u8, number: u32, window: i64) -> (Sent, Address) {
    let id = {
        let c: tredio::state::Config = o.s.w.account(&o.s.config);
        c.next_series
    };
    let head = pda(&[b"head", &number.to_le_bytes(), &window.to_le_bytes()], &tredio_id());
    let series = pda(&[b"series", &sid(id)], &tredio_id());
    let up = pda(&[b"up", &sid(id)], &tredio_id());
    let down = pda(&[b"down", &sid(id)], &tredio_id());
    let payer = o.s.w.payer.insecure_clone();
    let sent = o.s.w.send(
        &[],
        vec![ix(
            tredio_id(),
            tredio::instruction::OpenSeries { slot, trend_number: number, window },
            vec![w(o.s.config), w(o.registry), w(head), w(series), w(up), w(down), ws(payer.pubkey()), r(token_program()), r(system())],
        )],
    );
    (sent, series)
}

pub fn position_of(acct: &Address, id: u64) -> Address {
    pda(&[b"pos", acct.as_ref(), &sid(id)], &tredio_id())
}

pub fn mint(o: &mut Oracle, series: Address, id: u64, acct: Address, signer: &Keypair, amount: u64) -> Sent {
    let payer = o.s.w.payer.insecure_clone();
    o.s.w.send(
        &[signer],
        vec![ix(
            tredio_id(),
            tredio::instruction::MintSets { amount },
            vec![r(o.s.config), r(o.registry), w(series), w(acct), w(position_of(&acct, id)), rs(signer.pubkey()), ws(payer.pubkey()), r(system())],
        )],
    )
}

pub fn redeem_metas(series: Address, id: u64, acct: Address, signer: &Keypair) -> Vec<solana_instruction::AccountMeta> {
    vec![w(series), w(acct), w(position_of(&acct, id)), rs(signer.pubkey())]
}

/// Settling releases the series' hold on its captured settlement, so the registry is written.
pub fn settle(o: &mut Oracle, series: Address) -> Sent {
    o.s.w.send(&[], vec![ix(tredio_id(), tredio::instruction::SettleSeries {}, vec![r(o.s.config), w(o.registry), w(series)])])
}

/// What every seat's resting orders lock, by the program's measure (`cost` of each order at its tick).
pub fn seat_locks(m: &tredio::instructions::Market) -> Vec<u64> {
    let mut locks = vec![0u64; m.seats.len()];
    for b in 0..4 {
        for o in &m.books[b][..m.len[b] as usize] {
            locks[o.seat as usize] += o.size / 1_000 * o.tick as u64;
        }
    }
    locks
}

/// When every seat is taken: the owner of a seat whose resting orders lock the least, with its
/// position in series `id`, as a place passes them to take that seat; None while a seat is free.
pub fn seat_victim(m: &tredio::instructions::Market, id: u64) -> Option<(Address, Address, u64)> {
    if m.seats.iter().any(|s| s.owner == Default::default()) {
        return None;
    }
    let locks = seat_locks(m);
    let (i, lock) = locks.iter().enumerate().min_by_key(|(i, l)| (**l, *i))?;
    let owner = addr(m.seats[i].owner);
    Some((owner, position_of(&owner, id), *lock))
}

/// A wallet account with `usdc` deposited and no session: the cheapest maker or holder.
pub fn holder(o: &mut Oracle, usdc: u64) -> (Keypair, Address) {
    let wallet = o.s.w.funded();
    let acct = o.s.open(&wallet);
    o.s.fund(&wallet, usdc);
    o.s.deposit(acct, &wallet, usdc).ok();
    (wallet, acct)
}

/// A wallet account with `usdc` deposited and a session that may mint and redeem up to `cap` a day.
pub fn trader(o: &mut Oracle, usdc: u64, cap: u64) -> (Keypair, Keypair, Address) {
    let wallet = o.s.w.funded();
    let acct = o.s.open(&wallet);
    o.s.fund(&wallet, usdc);
    o.s.deposit(acct, &wallet, usdc).ok();
    let session = Keypair::new();
    let g = OwnerAction::GrantSession(SessionGrant { session: pk(&session.pubkey()), expires: NOW + 20 * 86_400, allowed: action::ALL, daily_cap: cap });
    o.s.w
        .send(
            &[&wallet],
            vec![ix(
                tredio_id(),
                tredio::instruction::OwnerCall { action: g },
                vec![r(o.s.config), w(acct), rs(wallet.pubkey()), r(ix_sysvar()), none(), none(), none()],
            )],
        )
        .ok();
    (wallet, session, acct)
}

/// `deposit_outcome`: `wallet` moves `amount` Up or Down tokens (`mint`) from `tokens` into `acct`'s
/// position in series `id`, which is opened again at `payer`'s cost if it was closed.
// One argument per account the instruction names, and its amount.
#[allow(clippy::too_many_arguments)]
pub fn deposit_outcome_ix(
    series: Address,
    id: u64,
    mint: Address,
    acct: Address,
    tokens: Address,
    wallet: &Address,
    payer: &Address,
    amount: u64,
) -> solana_instruction::Instruction {
    ix(
        tredio_id(),
        tredio::instruction::DepositOutcome { amount },
        vec![r(series), w(mint), r(acct), w(position_of(&acct, id)), w(tokens), rs(*wallet), ws(*payer), r(token_program()), r(system())],
    )
}
