import { type FaucetHandlers, hexOf, keyOf, num, orNull, secs, type TredioHandlers } from "./context";

export const KINDS = ["wallet", "passkey"] as const;

export const accountHandlers: TredioHandlers = {
  AccountOpened: async (c, d) => {
    const kind = KINDS[d.kind] ?? null;
    await c.tx`
      insert into accounts (account, kind, wallet, passkey, rent_payer, sponsored, opened_at, opened_signature, first_seen)
      values (${d.account}, ${kind}, ${orNull(d.wallet)}, ${kind === "passkey" ? hexOf(d.passkey) : null}, ${d.rentPayer}, ${d.sponsored},
              ${c.at}, ${c.e.signature}, ${c.at})
      on conflict (account) do update set
        kind = excluded.kind, wallet = excluded.wallet, passkey = excluded.passkey, rent_payer = excluded.rent_payer, sponsored = excluded.sponsored,
        opened_at = excluded.opened_at, opened_signature = excluded.opened_signature, first_seen = least(accounts.first_seen, excluded.first_seen)`;
  },

  AccountLabelled: async (c, d) => {
    await c.tx`
      insert into accounts (account, label, first_seen) values (${d.account}, ${d.label}, ${c.at})
      on conflict (account) do update set label = excluded.label`;
  },

  SessionGranted: async (c, d) => {
    // An account holds a few sessions at once; granting a key it holds renews that session.
    await c.tx`
      insert into sessions (account, session, expires_at, allowed, daily_cap, granted_at, revoked_at, signature)
      values (${d.account}, ${d.session}, ${secs(d.expires)}, ${d.allowed}, ${num(d.dailyCap)}, ${c.at}, null, ${c.e.signature})
      on conflict (account, session) do update set
        expires_at = excluded.expires_at, allowed = excluded.allowed, daily_cap = excluded.daily_cap, granted_at = excluded.granted_at,
        revoked_at = null, signature = excluded.signature`;
  },

  SessionRevoked: async (c, d) => {
    await c.tx`update sessions set revoked_at = ${c.at} where account = ${d.account} and session = ${d.session} and revoked_at is null`;
  },

  Deposited: async (c, d) => {
    const k = keyOf(c);
    await c.tx`
      insert into deposits (signature, log_index, account, depositor, amount, balance, at, slot)
      values (${k.signature}, ${k.log_index}, ${d.account}, ${d.from}, ${num(d.amount)}, ${num(d.balance)}, ${k.at}, ${k.slot})
      on conflict do nothing`;
  },

  Withdrawn: async (c, d) => {
    const k = keyOf(c);
    await c.tx`
      insert into withdrawals (signature, log_index, account, destination, amount, balance, at, slot)
      values (${k.signature}, ${k.log_index}, ${d.account}, ${d.to}, ${num(d.amount)}, ${num(d.balance)}, ${k.at}, ${k.slot})
      on conflict do nothing`;
  },
};

export const faucetHandlers: FaucetHandlers = {
  Dripped: async (c, d) => {
    const k = keyOf(c);
    await c.tx`
      insert into faucet_drips (signature, log_index, wallet, amount, drawn_today, at, slot)
      values (${k.signature}, ${k.log_index}, ${d.wallet}, ${num(d.amount)}, ${num(d.drawnToday)}, ${k.at}, ${k.slot})
      on conflict do nothing`;
  },
};
