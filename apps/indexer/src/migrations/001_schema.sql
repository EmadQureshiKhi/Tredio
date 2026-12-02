-- Tredio indexer schema. Runs on every start inside the configured schema (search_path), so
-- every statement is idempotent. Amounts are raw integers kept as numeric: USDC, outcome tokens,
-- trend coins and the index carry 6 decimals, perp quantities and cumulative funding 18, coin
-- spot prices are micro-USDC per whole coin times 1e18. Addresses and transaction signatures are
-- base58 text; trends are referred to by their number (`trends.number`); `at` is the block time.
-- History rows are keyed by (signature, log_index): the transaction and the position of the
-- event's `Program data:` line in its log messages.

create table if not exists meta (
  key text primary key,
  value text not null
);

-- Every event of a followed program in a successful transaction. Derived tables are rebuilt
-- from these alone (`bun run resync`).
create table if not exists events (
  signature text not null,
  log_index integer not null,
  slot bigint not null,
  -- Position of the transaction in its block, when known (always known when a slot holds more
  -- than one indexed transaction).
  tx_index integer,
  -- The top-level instruction it ran under.
  ix_index integer not null,
  block_time timestamptz,
  -- tredio or faucet.
  program text not null,
  -- The Anchor instruction that emitted it (`Place`, `Cancel`, ...), when logged.
  instruction text,
  -- The event's name (`IndexUpdated`, ...), or `Unknown` for bytes no decoder knows.
  name text not null,
  -- Decoded fields: integers wider than 32 bits as decimal strings, bytes as hex.
  data jsonb not null,
  raw bytea not null,
  primary key (signature, log_index)
);
create index if not exists events_order on events (slot, tx_index, signature, log_index);
create index if not exists events_name on events (name, slot);

-- Per followed program: the newest transaction processed, and the chain's slot the indexer last
-- held everything up to.
create table if not exists cursor (
  program text primary key,
  signature text,
  slot bigint,
  block_time timestamptz,
  synced_slot bigint,
  synced_at timestamptz,
  updated_at timestamptz not null default now()
);

-- Admin ---------------------------------------------------------------------------------------

create table if not exists config_changes (
  signature text not null,
  log_index integer not null,
  admin text not null,
  sponsor text not null,
  ticket_signer text not null,
  treasury text not null,
  rp_id_hash text not null,
  paused integer not null,
  at timestamptz not null,
  slot bigint not null,
  primary key (signature, log_index)
);

create table if not exists signer_changes (
  signature text not null,
  log_index integer not null,
  signers text[] not null,
  threshold smallint not null,
  at timestamptz not null,
  slot bigint not null,
  primary key (signature, log_index)
);

create table if not exists params_changes (
  signature text not null,
  log_index integer not null,
  staleness_limit bigint not null,
  max_move_bps bigint not null,
  attention_floor numeric not null,
  at timestamptz not null,
  slot bigint not null,
  primary key (signature, log_index)
);

-- Protocol fees paid from the vault to the treasury's token account.
create table if not exists fee_withdrawals (
  signature text not null,
  log_index integer not null,
  destination text not null,
  amount numeric not null,
  at timestamptz not null,
  slot bigint not null,
  primary key (signature, log_index)
);

-- Registry ------------------------------------------------------------------------------------

create table if not exists trends (
  number integer primary key,
  -- Null only for a trend listed before the indexer's start.
  identifier text,
  -- The registry slot it occupies (a later listing takes the slot over once a retired trend's series are settled).
  registry_slot smallint,
  asset_class smallint,
  status text not null check (status in ('active', 'cooling', 'retired')),
  index numeric,
  -- The last value the signers proposed, before the move clamp.
  raw numeric,
  peak_index numeric,
  -- The trading account credited for surfacing it (curation rewards); null when nobody.
  surfacer text,
  review_request_hash text,
  review_response_hash text,
  -- Oracle signers that signed the listing.
  listed_signers smallint,
  created_at timestamptz,
  updated_at timestamptz,
  status_since timestamptz,
  listed_signature text
);
create index if not exists trends_identifier on trends (identifier);
create index if not exists trends_status on trends (status, updated_at desc);

-- Every observation, the listing's included; `index` after the move clamp, `raw` as proposed.
create table if not exists index_points (
  trend integer not null,
  at timestamptz not null,
  index numeric not null,
  raw numeric not null,
  clamped boolean not null,
  -- The report that set it (null for the listing).
  run_id numeric,
  signature text not null,
  slot bigint not null,
  primary key (trend, at)
);

create table if not exists trend_status_changes (
  signature text not null,
  log_index integer not null,
  trend integer not null,
  from_status text not null,
  to_status text not null,
  -- The observation time that moved it (or the poke's clock).
  at timestamptz not null,
  slot bigint not null,
  primary key (signature, log_index)
);
create index if not exists trend_status_changes_trend on trend_status_changes (trend, at);

-- Settlement values per trend and series expiry; a missed one has no value.
create table if not exists settlements (
  trend integer not null,
  expiry timestamptz not null,
  value numeric,
  missed boolean not null,
  first_observation timestamptz not null,
  at timestamptz not null,
  signature text not null,
  primary key (trend, expiry)
);

create table if not exists oracle_runs (
  run_id numeric primary key,
  observed_at timestamptz not null,
  updated integer not null,
  rejected integer not null,
  -- Oracle signers whose signatures the program counted.
  signers integer not null,
  at timestamptz not null,
  slot bigint not null,
  signature text not null
);

-- Report items the registry refused: 1 unknown trend, 2 retired, 3 not newer, 4 out of bounds.
create table if not exists rejected_items (
  signature text not null,
  log_index integer not null,
  run_id numeric,
  trend integer not null,
  registry_slot smallint not null,
  reason smallint not null,
  at timestamptz not null,
  slot bigint not null,
  primary key (signature, log_index)
);

-- Series --------------------------------------------------------------------------------------

create table if not exists series (
  id bigint primary key,
  trend integer not null,
  window_sec integer not null,
  number integer not null,
  opened_at timestamptz not null,
  expiry timestamptz not null,
  opening_index numeric not null,
  up_mint text not null,
  down_mint text not null,
  -- The order book account, once listed (null again after it closes).
  market text,
  outcome text not null default 'open' check (outcome in ('open', 'up', 'down', 'void')),
  settlement_index numeric,
  settled_at timestamptz,
  up_supply numeric not null default 0,
  down_supply numeric not null default 0,
  -- USDC the vault holds for the series.
  backing numeric not null default 0
);
create index if not exists series_trend on series (trend, window_sec, number desc);
create index if not exists series_open on series (expiry) where outcome = 'open';

-- A trading account's Up and Down in a series, as its position account holds them. Tokens
-- resting in sell orders and fills waiting in the account's seat of the market are not in it
-- (see `seats`, `book_orders` and the `outcome_holdings` view).
create table if not exists positions (
  account text not null,
  series bigint not null,
  up numeric not null default 0,
  down numeric not null default 0,
  updated_at timestamptz not null,
  primary key (account, series)
);
create index if not exists positions_series on positions (series);

-- USDC spent and received per account and series, one row per leg: tokens and usdc are signed
-- from the account's side (+ received, - given). side 'set' is a complete set (one Up and one
-- Down per unit). kinds: mint, redeem, winnings, take (the account took liquidity from the
-- book; usdc includes the fee), fill (the account's resting order was filled).
create table if not exists outcome_flows (
  signature text not null,
  log_index integer not null,
  leg smallint not null,
  account text not null,
  series bigint not null,
  side text not null check (side in ('up', 'down', 'set')),
  kind text not null,
  tokens numeric not null,
  usdc numeric not null,
  fee numeric not null default 0,
  at timestamptz not null,
  slot bigint not null,
  primary key (signature, log_index, leg)
);
create index if not exists outcome_flows_account on outcome_flows (account, series, slot);

-- Up or Down taken out of a trading account as SPL tokens, or brought back in.
create table if not exists outcome_moves (
  signature text not null,
  log_index integer not null,
  account text not null,
  series bigint not null,
  side text not null check (side in ('up', 'down')),
  to_wallet boolean not null,
  amount numeric not null,
  at timestamptz not null,
  slot bigint not null,
  primary key (signature, log_index)
);

-- Book ----------------------------------------------------------------------------------------

create table if not exists book_markets (
  series bigint primary key,
  market text not null,
  listed_at timestamptz not null,
  volume_usdc numeric not null default 0,
  trades integer not null default 0,
  -- Taker fees not yet swept to the protocol, and those swept.
  fees numeric not null default 0,
  fees_swept numeric not null default 0,
  last_tick_up integer,
  last_tick_down integer,
  closed_at timestamptz
);

-- Resting orders; `seq` is numbered per market. Prices are ticks of 0.001 USDC per token.
create table if not exists book_orders (
  series bigint not null,
  seq bigint not null,
  owner text not null,
  side text not null check (side in ('up', 'down')),
  dir text not null check (dir in ('buy', 'sell')),
  tick integer not null,
  -- Size that rested (after any immediate fills) and what is left of it.
  size numeric not null,
  remaining numeric not null,
  status text not null check (status in ('open', 'filled', 'cancelled')),
  placed_at timestamptz not null,
  updated_at timestamptz not null,
  signature text not null,
  primary key (series, seq)
);
create index if not exists book_orders_owner on book_orders (owner, status);
create index if not exists book_orders_open on book_orders (series, side, dir) where status = 'open';

create table if not exists book_trades (
  signature text not null,
  log_index integer not null,
  series bigint not null,
  side text not null,
  taker_dir text not null,
  maker_seq bigint not null,
  maker text not null,
  taker text not null,
  tick integer not null,
  size numeric not null,
  usdc numeric not null,
  -- The taker's fee, on top of usdc for a buy and out of it for a sell.
  fee numeric not null,
  at timestamptz not null,
  slot bigint not null,
  primary key (signature, log_index)
);
create index if not exists book_trades_market on book_trades (series, side, slot);
create index if not exists book_trades_maker on book_trades (maker, slot);
create index if not exists book_trades_taker on book_trades (taker, slot);

-- What a maker's seat in a market holds: fills, and locks of orders cancelled by expiry or by
-- self-trade prevention, until someone collects them into the account.
create table if not exists seats (
  series bigint not null,
  owner text not null,
  usdc numeric not null default 0,
  up numeric not null default 0,
  down numeric not null default 0,
  updated_at timestamptz not null,
  primary key (series, owner)
);

create table if not exists seat_collections (
  signature text not null,
  log_index integer not null,
  series bigint not null,
  owner text not null,
  usdc numeric not null,
  up numeric not null,
  down numeric not null,
  at timestamptz not null,
  slot bigint not null,
  primary key (signature, log_index)
);

-- Orders that did not rest: 1 a post-only order would cross, 2 the fill cap stopped a sweep.
create table if not exists book_skips (
  signature text not null,
  log_index integer not null,
  series bigint not null,
  owner text not null,
  reason smallint not null,
  unfilled numeric not null,
  at timestamptz not null,
  slot bigint not null,
  primary key (signature, log_index)
);

-- Perps ---------------------------------------------------------------------------------------

-- A request and the position it becomes, numbered per account. status: pending_open,
-- open, pending_close, closed, settled (a retired trend's, at its final index, no fee),
-- liquidated, refunded (the open was never filled).
create table if not exists perp_positions (
  owner text not null,
  seq bigint not null,
  trend integer not null,
  is_long boolean not null,
  status text not null check (status in ('pending_open', 'open', 'pending_close', 'closed', 'settled', 'liquidated', 'refunded')),
  leverage_bps integer,
  acceptable_index numeric,
  request_run numeric,
  -- USDC escrowed by the open request (the fee included).
  requested_margin numeric,
  requested_at timestamptz,
  request_signature text,
  qty numeric,
  -- Net margin once open (margins added later are not logged on chain).
  margin numeric,
  entry_index numeric,
  fee_open numeric,
  fill_run numeric,
  opened_at timestamptz,
  open_signature text,
  exit_index numeric,
  pnl numeric,
  funding numeric,
  fee_close numeric,
  payout numeric,
  liquidator text,
  reward numeric,
  equity numeric,
  -- What the pool could not pay the winner (socialized loss).
  shortfall numeric,
  closed_at timestamptz,
  close_signature text,
  -- 1 no newer report in time, 2 price not acceptable, 3 trend not active, 4 margin too small,
  -- 5 size too small, 6 open interest cap, 7 the index is still catching up a clamped move.
  refund_reason smallint,
  refunded_at timestamptz,
  primary key (owner, seq)
);
create index if not exists perp_positions_trend on perp_positions (trend, status);
create index if not exists perp_positions_status on perp_positions (owner, status);

-- Every step of every perp: requested_open, requested_close, refunded, opened, closed,
-- liquidated, socialized_loss.
create table if not exists perp_history (
  signature text not null,
  log_index integer not null,
  owner text not null,
  seq bigint not null,
  kind text not null,
  detail jsonb not null,
  at timestamptz not null,
  slot bigint not null,
  primary key (signature, log_index)
);
create index if not exists perp_history_position on perp_history (owner, seq, slot);

create table if not exists perp_funding (
  signature text not null,
  log_index integer not null,
  trend integer not null,
  -- The program's clock (a retired trend's settlement keeps its retirement time).
  at timestamptz not null,
  cum_long numeric not null,
  cum_short numeric not null,
  mark numeric not null,
  slot bigint not null,
  primary key (signature, log_index)
);
create index if not exists perp_funding_trend on perp_funding (trend, slot);

create table if not exists pool_deposits (
  signature text not null,
  log_index integer not null,
  account text not null,
  amount numeric not null,
  -- The pool's cash after it.
  cash numeric not null,
  at timestamptz not null,
  slot bigint not null,
  primary key (signature, log_index)
);

-- Trend coins ---------------------------------------------------------------------------------

-- One bonding curve per trend, mirrored from its events: `reserve`, `sold`, `floor_reserve` and
-- `graduation_liquidity` as the program keeps them, then the pool's `pool_quote` and
-- `pool_coins` once graduated.
create table if not exists curves (
  trend integer primary key,
  mint text not null,
  stage text not null check (stage in ('open', 'ready', 'graduated')),
  virtual_quote numeric not null,
  reserve numeric not null default 0,
  sold numeric not null default 0,
  floor_reserve numeric not null default 0,
  graduation_liquidity numeric not null default 0,
  pool_quote numeric not null default 0,
  pool_coins numeric not null default 0,
  spot numeric not null,
  peak_at_creation numeric not null,
  volume_usdc numeric not null default 0,
  trades integer not null default 0,
  created_at timestamptz not null,
  ready_at timestamptz,
  graduated_at timestamptz
);
create unique index if not exists curves_mint on curves (mint);

create table if not exists coin_trades (
  signature text not null,
  log_index integer not null,
  trend integer not null,
  trader text not null,
  is_buy boolean not null,
  usdc numeric not null,
  coins numeric not null,
  -- On the curve a USDC fee; in the graduated pool the pool's fee, in the input token.
  fee numeric not null,
  spot numeric not null,
  graduated boolean not null,
  at timestamptz not null,
  slot bigint not null,
  primary key (signature, log_index)
);
create index if not exists coin_trades_trend on coin_trades (trend, slot);
create index if not exists coin_trades_trader on coin_trades (trader, slot);

-- Coins a trading account holds (its holding account), by trend.
create table if not exists coin_balances (
  trend integer not null,
  account text not null,
  balance numeric not null,
  updated_at timestamptz not null,
  primary key (trend, account)
);
create index if not exists coin_balances_account on coin_balances (account);

create table if not exists coin_moves (
  signature text not null,
  log_index integer not null,
  trend integer not null,
  account text not null,
  to_wallet boolean not null,
  amount numeric not null,
  at timestamptz not null,
  slot bigint not null,
  primary key (signature, log_index)
);

-- Curation ------------------------------------------------------------------------------------

-- Fee shares credited to whoever surfaced a trend; source: perps or coins.
create table if not exists curation (
  signature text not null,
  log_index integer not null,
  trend integer not null,
  surfacer text not null,
  source text not null,
  amount numeric not null,
  at timestamptz not null,
  slot bigint not null,
  primary key (signature, log_index)
);
create index if not exists curation_surfacer on curation (surfacer, slot);
create index if not exists curation_trend on curation (trend);

create table if not exists curation_claims (
  signature text not null,
  log_index integer not null,
  account text not null,
  amount numeric not null,
  at timestamptz not null,
  slot bigint not null,
  primary key (signature, log_index)
);
create index if not exists curation_claims_account on curation_claims (account);

-- Accounts ------------------------------------------------------------------------------------

-- Trading accounts. label: 0 a person, 1 house liquidity, 2 a bot (statistics leave 1 and 2 out).
create table if not exists accounts (
  account text primary key,
  kind text check (kind in ('wallet', 'passkey')),
  -- The owning wallet, or the passkey's compressed P-256 key (hex).
  wallet text,
  passkey text,
  rent_payer text,
  -- Opened by the gas-free sponsor with an activation ticket.
  sponsored boolean,
  label smallint not null default 0,
  opened_at timestamptz,
  opened_signature text,
  first_seen timestamptz not null
);
create index if not exists accounts_wallet on accounts (wallet);
create index if not exists accounts_label on accounts (label) where label <> 0;

-- Session keys. An account holds a few at once; granting a key it holds renews that session, and
-- a grant may take the place of an expired one. A session is live until expires_at, or until
-- revoked_at.
create table if not exists sessions (
  account text not null,
  session text not null,
  expires_at timestamptz not null,
  -- One bit per action the session may take.
  allowed integer not null,
  daily_cap numeric not null,
  granted_at timestamptz not null,
  revoked_at timestamptz,
  signature text not null,
  primary key (account, session)
);
create index if not exists sessions_live on sessions (account) where revoked_at is null;

create table if not exists deposits (
  signature text not null,
  log_index integer not null,
  account text not null,
  depositor text not null,
  amount numeric not null,
  -- The account's USDC after it.
  balance numeric not null,
  at timestamptz not null,
  slot bigint not null,
  primary key (signature, log_index)
);
create index if not exists deposits_account on deposits (account, slot);

create table if not exists withdrawals (
  signature text not null,
  log_index integer not null,
  account text not null,
  -- The token account paid.
  destination text not null,
  amount numeric not null,
  balance numeric not null,
  at timestamptz not null,
  slot bigint not null,
  primary key (signature, log_index)
);
create index if not exists withdrawals_account on withdrawals (account, slot);

-- Faucet --------------------------------------------------------------------------------------

create table if not exists faucet_drips (
  signature text not null,
  log_index integer not null,
  wallet text not null,
  amount numeric not null,
  drawn_today numeric not null,
  at timestamptz not null,
  slot bigint not null,
  primary key (signature, log_index)
);
create index if not exists faucet_drips_wallet on faucet_drips (wallet, slot);

-- Views ---------------------------------------------------------------------------------------

-- Everything an account owns of a series: its position, its seat in the market, and tokens
-- resting in its sell orders.
create or replace view outcome_holdings as
select account, series, sum(up) as up, sum(down) as down
from (
  select account, series, up, down from positions
  union all
  select owner, series, up, down from seats
  union all
  select owner, series, case when side = 'up' then remaining else 0 end, case when side = 'down' then remaining else 0 end
  from book_orders where status = 'open' and dir = 'sell'
) x
group by account, series;
