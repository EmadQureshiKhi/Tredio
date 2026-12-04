//! The order book: fills at the maker's tick, fees, anchoring, the no-cross rule, post-only,
//! self-trade prevention, cancels, seat collection and USDC conservation.
use solana_address::Address;
use solana_keypair::Keypair;
use solana_signer::Signer;
use tredio::instructions::{Market, OrderArgs, Position, Series, BUY, GTC, IOC, POST_ONLY, SELL, SIDE_UP};
use tredio::state::TradingAccount;
use tredio_program_tests::kit::*;
use tredio_program_tests::oracle_kit::*;
use tredio_program_tests::series_kit::*;

const TOKEN: u64 = 1_000_000;

struct Book {
    o: Oracle,
    series: Address,
    market: Address,
}

fn setup() -> Book {
    let mut o = Oracle::new();
    o.list(&[0, 1, 2], 0, 1, "jensen-huang", 40_000_000).ok();
    let (sent, series) = open_series(&mut o, 0, 1, 86_400);
    sent.ok();
    let market = Keypair::new();
    let size = 8 + std::mem::size_of::<Market>();
    let payer = o.s.w.payer.insecure_clone();
    let rent = o.s.w.svm.minimum_balance_for_rent_exemption(size);
    let create = solana_system_interface::instruction::create_account(&payer.pubkey(), &market.pubkey(), rent, size as u64, &tredio_id());
    let init = ix(tredio_id(), tredio::instruction::InitMarket {}, vec![w(series), w(market.pubkey()), rs(payer.pubkey())]);
    let sent = o.s.w.send(&[&market], vec![create, init]);
    sent.ok();
    println!("market account: {size} bytes");
    Book { o, series, market: market.pubkey() }
}

impl Book {
    // One argument per field of the order the program takes.
    #[allow(clippy::too_many_arguments)]
    fn place(&mut self, acct: Address, signer: &Keypair, dir: u8, tick: u16, tokens: u64, tif: u8, max_fills: u8) -> Sent {
        self.place_with(acct, signer, dir, tick, tokens, tif, max_fills, vec![])
    }

    /// `place` with remaining accounts (the owner of the seat it would take).
    #[allow(clippy::too_many_arguments)]
    fn place_with(
        &mut self,
        acct: Address,
        signer: &Keypair,
        dir: u8,
        tick: u16,
        tokens: u64,
        tif: u8,
        max_fills: u8,
        extra: Vec<solana_instruction::AccountMeta>,
    ) -> Sent {
        let payer = self.o.s.w.payer.insecure_clone();
        let order = OrderArgs { side: SIDE_UP, dir, tick, size: tokens, tif, max_fills };
        let mut metas = vec![
            r(self.o.s.config),
            r(self.o.registry),
            r(self.series),
            w(self.market),
            w(acct),
            w(position_of(&acct, 1)),
            rs(signer.pubkey()),
            ws(payer.pubkey()),
            r(system()),
        ];
        metas.extend(extra);
        self.o.s.w.send(&[signer], vec![ix(tredio_id(), tredio::instruction::Place { order }, metas)])
    }

    fn cancel(&mut self, acct: Address, signer: &Keypair, dir: u8, seq: u64) -> Sent {
        self.o.s.w.send(
            &[signer],
            vec![ix(
                tredio_id(),
                tredio::instruction::Cancel { side: SIDE_UP, dir, seq },
                vec![r(self.series), w(self.market), w(acct), w(position_of(&acct, 1)), rs(signer.pubkey())],
            )],
        )
    }

    fn collect(&mut self, acct: Address) -> Sent {
        let payer = self.o.s.w.payer.insecure_clone();
        self.o.s.w.send(
            &[],
            vec![ix(
                tredio_id(),
                tredio::instruction::Collect {},
                vec![r(self.series), w(self.market), w(acct), w(position_of(&acct, 1)), ws(payer.pubkey()), r(system())],
            )],
        )
    }

    fn prune(&mut self, dir: u8, seq: u64) -> Sent {
        let stranger = self.o.s.w.funded();
        self.o.s.w.send_by(
            &stranger.insecure_clone(),
            &[&stranger],
            vec![ix(
                tredio_id(),
                tredio::instruction::PruneOrder { side: SIDE_UP, dir, seq },
                vec![r(self.o.s.config), r(self.o.registry), r(self.series), w(self.market)],
            )],
        )
    }

    /// Reports `index` for the trend `dt` seconds from now.
    fn report(&mut self, run: u64, index: u64, dt: i64) {
        let t = self.o.now() + dt;
        self.o.at(t);
        let rep = self.o.report(run, t, &[(0, 1, index)]);
        self.o.submit(&[0, 1, 2], rep).ok();
    }

    fn market(&self) -> Market {
        let acc = self.o.s.w.svm.get_account(&self.market).unwrap();
        assert!(acc.data.len() >= 8 + std::mem::size_of::<Market>());
        unsafe { std::ptr::read_unaligned(acc.data[8..].as_ptr() as *const Market) }
    }

    fn usdc(&self, acct: &Address) -> u64 {
        let a: TradingAccount = self.o.s.w.account(acct);
        a.usdc
    }

    fn up(&self, acct: &Address) -> u64 {
        let p: Position = self.o.s.w.account(&position_of(acct, 1));
        p.up
    }

    /// Every USDC in the vault is owed to someone: account balances, series backing, seat balances,
    /// resting bids' locks and fees.
    fn assert_conserved(&self, accts: &[Address]) {
        let m = self.market();
        let s: Series = self.o.s.w.account(&self.series);
        let c: tredio::state::Config = self.o.s.w.account(&self.o.s.config);
        let accounts: u64 = accts.iter().map(|a| self.usdc(a)).sum();
        let seats: u64 = m.seats.iter().map(|x| x.usdc).sum();
        let locks: u64 =
            [0usize, 2].iter().flat_map(|&b| m.books[b][..m.len[b] as usize].iter().map(|o| o.size / 1_000 * o.tick as u64).collect::<Vec<_>>()).sum();
        let held = accounts + s.backing + seats + locks + m.fees + c.fees;
        assert_eq!(self.o.s.w.token_balance(&self.o.s.vault), held, "vault USDC matches what is owed");
        // Tokens: supply equals positions plus seats plus resting asks.
        let asks: u64 = m.books[1][..m.len[1] as usize].iter().map(|o| o.size).sum();
        let seat_up: u64 = m.seats.iter().map(|x| x.up).sum();
        let pos: u64 = accts.iter().map(|a| self.o.s.w.svm.get_account(&position_of(a, 1)).map(|_| self.up(a)).unwrap_or(0)).sum();
        assert_eq!(s.up_supply, pos + seat_up + asks, "Up supply matches what is held");
    }
}

#[test]
fn maker_taker_fills_and_fees() {
    let mut b = setup();
    let (wa, _sa, a) = trader(&mut b.o, 100 * USDC, 100 * USDC);
    let (_wb, sb, bb) = trader(&mut b.o, 100 * USDC, 100 * USDC);
    mint(&mut b.o, b.series, 1, a, &wa, 20 * USDC).ok();

    // The owner (wallet) rests an ask: 10 Up at 0.550.
    b.place(a, &wa, SELL, 550, 10 * TOKEN, GTC, 40).ok();
    assert_eq!(b.up(&a), 10 * TOKEN);
    // A session buys 4 at up to 0.600: fills at the maker's 0.550, pays a 0.3% fee.
    let sent = b.place(bb, &sb, BUY, 600, 4 * TOKEN, IOC, 40);
    sent.ok();
    println!("session taker buy, one fill: {} CU, {} bytes", sent.cu, sent.bytes);
    assert_eq!(b.up(&bb), 4 * TOKEN);
    assert_eq!(b.usdc(&bb), 100 * USDC - 2_200_000 - 6_600);
    let m = b.market();
    assert_eq!((m.seats[0].usdc, m.fees, m.books[1][0].size), (2_200_000, 6_600, 6 * TOKEN));
    b.assert_conserved(&[a, bb]);

    // The maker collects its proceeds into its account.
    b.collect(a).ok();
    assert_eq!(b.usdc(&a), 80 * USDC + 2_200_000);
    b.assert_conserved(&[a, bb]);

    // Cancelling returns the rest of the ask.
    // Fees: swept from the market, then paid to the treasury by the admin only.
    b.o.s.w.send(&[], vec![ix(tredio_id(), tredio::instruction::SweepFees {}, vec![w(b.o.s.config), r(b.series), w(b.market)])]).ok();
    let admin = b.o.s.w.payer.insecure_clone();
    b.o.s.drip(&admin, 1).ok();
    let treasury_ata = ata(&admin.pubkey(), &b.o.s.mint);
    let withdraw = |amount: u64, signer: &Keypair| {
        ix(
            tredio_id(),
            tredio::instruction::WithdrawFees { amount },
            vec![w(b.o.s.config), w(b.o.s.vault), r(admin.pubkey()), w(treasury_ata), rs(signer.pubkey()), r(token_program())],
        )
    };
    let m = withdraw(6_600, &wa);
    b.o.s.w.send(&[&wa], vec![m]).fails_with("NotAdmin");
    let m = withdraw(6_601, &admin);
    b.o.s.w.send(&[], vec![m]).fails_with("InsufficientFunds");
    let m = withdraw(6_600, &admin);
    b.o.s.w.send(&[], vec![m]).ok();
    assert_eq!(b.o.s.w.token_balance(&treasury_ata), 6_601);
    b.assert_conserved(&[a, bb]);

    let seq = b.market().books[1][0].seq;
    b.cancel(a, &wa, SELL, seq).ok();
    assert_eq!(b.up(&a), 16 * TOKEN);
    b.cancel(a, &wa, SELL, seq).fails_with("UnknownOrder");
    b.assert_conserved(&[a, bb]);
}

#[test]
fn sessions_are_anchored_owners_are_not() {
    let mut b = setup();
    let (wa, _sa, a) = trader(&mut b.o, 100 * USDC, 100 * USDC);
    let (wb, sb, bb) = trader(&mut b.o, 100 * USDC, 100 * USDC);
    mint(&mut b.o, b.series, 1, a, &wa, 20 * USDC).ok();
    // At the money with a day left the fair value is near 0.50, so a session buys at most near 0.60.
    b.place(a, &wa, SELL, 700, 5 * TOKEN, GTC, 40).ok();
    b.place(bb, &sb, BUY, 999, 5 * TOKEN, IOC, 40).ok();
    assert_eq!(b.up(&bb), 0, "the session's buy may not reach 0.700");
    // A resting session bid is placed at the anchored limit, never across the book.
    b.place(bb, &sb, BUY, 999, TOKEN, GTC, 40).ok();
    let m = b.market();
    let bid = m.books[0][m.len[0] as usize - 1];
    assert!(bid.tick < 700 && bid.tick >= 590, "anchored bid at {}", bid.tick);
    // The wallet owner is not anchored.
    b.place(bb, &wb, BUY, 700, 5 * TOKEN, IOC, 40).ok();
    assert_eq!(b.up(&bb), 5 * TOKEN);
    b.assert_conserved(&[a, bb]);
}

#[test]
fn a_capped_sweep_never_rests_across_the_book() {
    let mut b = setup();
    let (wa, _sa, a) = trader(&mut b.o, 100 * USDC, 100 * USDC);
    let (wb, _sb, bb) = trader(&mut b.o, 100 * USDC, 100 * USDC);
    mint(&mut b.o, b.series, 1, a, &wa, 20 * USDC).ok();
    for t in 0..5 {
        b.place(a, &wa, SELL, 500 + t, TOKEN, GTC, 40).ok();
    }
    b.place(bb, &wb, BUY, 600, 5 * TOKEN, GTC, 2).ok();
    let m = b.market();
    assert_eq!(b.up(&bb), 2 * TOKEN);
    assert_eq!(m.len[0], 0, "the remainder did not rest across the asks");
    assert_eq!(m.len[1], 3);
    // Post-only that would cross is skipped; a non-crossing one rests.
    b.place(bb, &wb, BUY, 600, TOKEN, POST_ONLY, 40).ok();
    assert_eq!(b.market().len[0], 0);
    b.place(bb, &wb, BUY, 450, TOKEN, POST_ONLY, 40).ok();
    assert_eq!(b.market().len[0], 1);
    // Self-trade: the maker's own crossing buy cancels its resting asks instead of filling them.
    b.place(a, &wa, BUY, 510, TOKEN, IOC, 40).ok();
    assert_eq!(b.market().len[1], 0);
    b.assert_conserved(&[a, bb]);
}

#[test]
fn forty_fill_sweep_cost() {
    let mut b = setup();
    let mut makers = vec![];
    for _ in 0..40 {
        let (w, _s, acct) = trader(&mut b.o, 10 * USDC, 10 * USDC);
        mint(&mut b.o, b.series, 1, acct, &w, 2 * USDC).ok();
        makers.push((w, acct));
    }
    for (i, (w, acct)) in makers.iter().enumerate() {
        let w = w.insecure_clone();
        b.place(*acct, &w, SELL, 520 + (i as u16 % 50), TOKEN, GTC, 40).ok();
    }
    let (_wb, sb, bb) = trader(&mut b.o, 100 * USDC, 100 * USDC);
    let sent = b.place(bb, &sb, BUY, 590, 40 * TOKEN, IOC, 40);
    sent.ok();
    println!("session sweep of 40 makers: {} CU, {} bytes", sent.cu, sent.bytes);
    assert_eq!(b.up(&bb), 40 * TOKEN);
    let mut all: Vec<Address> = makers.iter().map(|m| m.1).collect();
    all.push(bb);
    b.assert_conserved(&all);
}

#[test]
fn an_expired_market_is_cleaned_up_and_closed() {
    let mut b = setup();
    let (wa, _sa, a) = trader(&mut b.o, 100 * USDC, 100 * USDC);
    let (wb, _sb, bb) = trader(&mut b.o, 100 * USDC, 100 * USDC);
    mint(&mut b.o, b.series, 1, a, &wa, 20 * USDC).ok();
    b.place(a, &wa, SELL, 550, 10 * TOKEN, GTC, 40).ok();
    b.place(bb, &wb, BUY, 600, 2 * TOKEN, IOC, 40).ok();
    b.place(bb, &wb, BUY, 400, 2 * TOKEN, GTC, 40).ok();
    let payer = b.o.s.w.payer.insecure_clone();
    let close = |b: &Book, to: Address| ix(tredio_id(), tredio::instruction::CloseMarket {}, vec![w(b.series), w(b.market), w(to)]);
    let c = close(&b, payer.pubkey());
    b.o.s.w.send(&[], vec![c]).fails_with("NotExpired");
    b.o.at(NOW + 86_400);
    let c = close(&b, payer.pubkey());
    b.o.s.w.send(&[], vec![c]).fails_with("MarketNotEmpty");
    b.o.s.w.send(&[], vec![ix(tredio_id(), tredio::instruction::CancelExpired { max: 60 }, vec![w(b.o.s.config), r(b.series), w(b.market)])]).ok();
    b.o.s.w.send(&[], vec![ix(tredio_id(), tredio::instruction::SweepFees {}, vec![w(b.o.s.config), r(b.series), w(b.market)])]).ok();
    b.collect(a).ok();
    b.collect(bb).ok();
    b.assert_conserved(&[a, bb]);
    let c = close(&b, bb);
    b.o.s.w.send(&[], vec![c]).fails_with("NotAuthorized");
    let before = b.o.s.w.svm.get_balance(&payer.pubkey()).unwrap();
    let rent = b.o.s.w.svm.get_balance(&b.market).unwrap();
    let c = close(&b, payer.pubkey());
    b.o.s.w.send(&[], vec![c]).ok();
    let after = b.o.s.w.svm.get_balance(&payer.pubkey()).unwrap();
    assert!(after + 10_000 > before + rent, "the rent came back");
    let s: tredio::instructions::Series = b.o.s.w.account(&b.series);
    assert_eq!(s.market, anchor_lang::prelude::Pubkey::default());
}

/// An order rests only within 0.25 USDC of the attention-implied value; one the index has left
/// further behind is cancelled by anyone, and its seat is freed once collected, so far-off orders
/// cannot hold the book's places or its makers' seats.
#[test]
fn far_off_orders_neither_rest_nor_keep_their_seats() {
    let mut b = setup();
    let (wa, _, a) = trader(&mut b.o, 100 * USDC, 100 * USDC);
    // Up is worth about 0.50 at the open: a bid at 0.10 does not rest, one at 0.30 does.
    b.place(a, &wa, BUY, 100, TOKEN, GTC, 40).ok();
    assert_eq!(b.market().len[0], 0);
    assert_eq!(b.usdc(&a), 100 * USDC, "nothing locked");
    b.place(a, &wa, BUY, 300, TOKEN, GTC, 40).ok();
    let seq = b.market().books[0][0].seq;
    b.prune(BUY, seq).fails_with("OrderInBand");
    // The index climbs until Up is worth well over 0.55: the bid at 0.30 is left behind.
    let mut index = 40_000_000u64;
    for run in 1..=12 {
        index = (index * 13 / 10).min(99_000_000);
        b.report(run, index, 60);
    }
    b.prune(BUY, seq).ok();
    let m = b.market();
    assert_eq!(m.len[0], 0);
    assert_eq!((m.seats[0].owner, m.seats[0].usdc, m.seats[0].orders), (pk(&a), 300_000, 0));
    // Anyone collects: the lock returns to the account and the seat is free for another maker.
    b.collect(a).ok();
    assert_eq!(b.market().seats[0].owner, Default::default());
    assert_eq!(b.usdc(&a), 100 * USDC);
}

/// When every seat is taken, a maker takes only the seat whose resting orders lock the least, only
/// by locking more, and only with that seat's owner named: the owner gets back everything the seat
/// held (resting asks' tokens, unclaimed fills), and a wrong or read-only owner leaves the book as
/// it was.
#[test]
fn taking_a_seat_returns_everything_the_old_owner_held() {
    let mut b = setup();
    // The weakest seat: an ask of 1 Up at 0.55, half filled (0.275 USDC unclaimed in its seat).
    let (wv, victim) = holder(&mut b.o, 10 * USDC);
    mint(&mut b.o, b.series, 1, victim, &wv, 2 * USDC).ok();
    b.place(victim, &wv, SELL, 550, TOKEN, GTC, 40).ok();
    let (wt, taker) = holder(&mut b.o, 10 * USDC);
    b.place(taker, &wt, BUY, 550, TOKEN / 2, IOC, 40).ok();
    assert_eq!(b.market().seats[0].usdc, 275_000);
    // 127 more seats, each a bid locking 0.30 USDC.
    let mut all = vec![victim, taker];
    for _ in 0..127 {
        let (w_, a) = holder(&mut b.o, USDC);
        b.place(a, &w_, BUY, 300, TOKEN, GTC, 40).ok();
        all.push(a);
    }
    let (wm, maker) = holder(&mut b.o, 100 * USDC);
    all.push(maker);
    let seated = |b: &Book, a: &Address| b.market().seats.iter().any(|s| s.owner == pk(a));
    // No owner named, another seat's owner, or the right one read-only: the bid does not rest.
    let other = all[5];
    for extra in [vec![], vec![w(other), w(position_of(&other, 1))], vec![r(victim), r(position_of(&victim, 1))]] {
        let sent = b.place_with(maker, &wm, BUY, 450, 10 * TOKEN, GTC, 40, extra);
        sent.ok();
        assert_eq!(sent.events::<tredio::instructions::OrderSkipped>()[0].reason, 5);
        assert!(!seated(&b, &maker));
    }
    // A rest of 0.26 USDC locks less than the weakest seat (0.275): it waits too.
    let sent = b.place_with(maker, &wm, BUY, 260, TOKEN, GTC, 40, vec![w(victim), w(position_of(&victim, 1))]);
    assert_eq!(sent.events::<tredio::instructions::OrderSkipped>()[0].reason, 5);
    assert!(!seated(&b, &maker));
    // 4.5 USDC of bids takes it: the half-filled ask is cancelled, its 0.5 Up and the 0.275 USDC go back.
    let up_before = b.up(&victim);
    let usdc_before = b.usdc(&victim);
    let sent = b.place_with(maker, &wm, BUY, 450, 10 * TOKEN, GTC, 40, vec![w(victim), w(position_of(&victim, 1))]);
    sent.ok();
    let taken = sent.events::<tredio::instructions::SeatTaken>();
    assert_eq!((taken.len(), taken[0].lock, taken[0].rest_lock), (1, 275_000, 4_500_000));
    assert!(seated(&b, &maker) && !seated(&b, &victim));
    assert_eq!((b.up(&victim) - up_before, b.usdc(&victim) - usdc_before), (TOKEN / 2, 275_000));
    assert_eq!(b.market().len[1], 0, "the ask is gone");
    b.assert_conserved(&all);
}

/// Every order needs a fresh index: when reports stop, nobody trades the series on old data (or
/// toward a void), while cancelling and collecting still work.
#[test]
fn trading_waits_for_a_fresh_index_and_exits_still_work() {
    let mut b = setup();
    let (wa, _, a) = trader(&mut b.o, 100 * USDC, 100 * USDC);
    b.place(a, &wa, BUY, 450, TOKEN, GTC, 40).ok();
    let seq = b.market().books[0][0].seq;
    let t = b.o.now();
    b.o.at(t + 601);
    b.place(a, &wa, BUY, 460, TOKEN, GTC, 40).fails_with("IndexStale");
    b.cancel(a, &wa, BUY, seq).ok();
    b.collect(a).ok();
    assert_eq!(b.usdc(&a), 100 * USDC);
}

/// What a session sells counts against its daily cap at the worst case its anchor allows (0.10 USDC
/// under the implied value a token), so a stolen session key cannot dump the account's tokens.
#[test]
fn what_a_session_sells_counts_against_its_daily_cap() {
    let mut b = setup();
    let (wa, s, a) = trader(&mut b.o, 100 * USDC, USDC);
    mint(&mut b.o, b.series, 1, a, &wa, 20 * USDC).ok();
    let (wb, _, bidder) = trader(&mut b.o, 100 * USDC, 100 * USDC);
    b.place(bidder, &wb, BUY, 450, 20 * TOKEN, GTC, 40).ok();
    // Twenty tokens put 2 USDC at risk, over the 1 USDC cap; five put 0.50 under it.
    b.place(a, &s, SELL, 400, 20 * TOKEN, IOC, 40).fails_with("DailyCapReached");
    b.place(a, &s, SELL, 400, 5 * TOKEN, IOC, 40).ok();
    assert_eq!(b.up(&a), 15 * TOKEN);
    // The owner's own wallet is not capped.
    b.place(a, &wa, SELL, 400, 15 * TOKEN, IOC, 40).ok();
    assert_eq!(b.up(&a), 0);
}

/// A post-only order that would cross returned before its signer was authorised, so anyone could
/// make the program create a position for someone else's account (third review, G6).
#[test]
fn a_crossing_post_only_order_is_authorised_before_it_is_skipped() {
    let mut b = setup();
    let (wa, _sa, a) = trader(&mut b.o, 100 * USDC, 100 * USDC);
    let (wb, _sb, bb) = trader(&mut b.o, 100 * USDC, 100 * USDC);
    mint(&mut b.o, b.series, 1, a, &wa, 10 * USDC).ok();
    b.place(a, &wa, SELL, 500, TOKEN, GTC, 40).ok();
    // A stranger signing for another account is refused, and nothing is created for it.
    let stranger = b.o.s.w.funded();
    b.place(bb, &stranger, BUY, 600, TOKEN, POST_ONLY, 40).fails_with("NotAuthorized");
    assert!(b.o.s.w.svm.get_account(&position_of(&bb, 1)).is_none_or(|x| x.lamports == 0));
    // The owner's crossing post-only order is skipped as before.
    b.place(bb, &wb, BUY, 600, TOKEN, POST_ONLY, 40).ok();
    assert_eq!(b.market().len[0], 0);
}
