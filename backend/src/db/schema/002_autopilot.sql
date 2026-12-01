-- Attention history, Autopilot and copy-trading. Applied on every start: idempotent. Accounts
-- (owner, follower, leader) are base58 trading account addresses, kept as they are.

-- Registry checkpoints (attention index history), mirrored for charts, calls and backtests.
CREATE TABLE IF NOT EXISTS index_points (
  trend_id      TEXT             NOT NULL,
  observed_at   BIGINT           NOT NULL,
  points        DOUBLE PRECISION NOT NULL,
  PRIMARY KEY (trend_id, observed_at)
);
-- The newest checkpoint (observation time, unix seconds) mirrored for each trend.
CREATE TABLE IF NOT EXISTS index_sync (
  trend_id      TEXT        PRIMARY KEY,
  identifier    TEXT        NOT NULL,
  synced        BIGINT      NOT NULL DEFAULT 0,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Rules on Tredio's attention perps. route: session (an account, through the session it granted
-- the executor) or bot (the Tredio bot's own account, run by admins).
CREATE TABLE IF NOT EXISTS autopilot_rules (
  id            BIGSERIAL   PRIMARY KEY,
  owner         TEXT        NOT NULL,
  rule          JSONB       NOT NULL,
  rule_hash     TEXT        NOT NULL,
  status        TEXT        NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'enabled', 'paused', 'stopped')),
  route         TEXT        NOT NULL CHECK (route IN ('session', 'bot')),
  backtest_id   BIGINT,
  status_reason TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS autopilot_rules_owner ON autopilot_rules (owner, updated_at DESC);
CREATE INDEX IF NOT EXISTS autopilot_rules_enabled ON autopilot_rules (status) WHERE status = 'enabled';

CREATE TABLE IF NOT EXISTS autopilot_backtests (
  id            BIGSERIAL   PRIMARY KEY,
  owner         TEXT        NOT NULL,
  rule          JSONB       NOT NULL,
  rule_hash     TEXT        NOT NULL,
  result        JSONB       NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS autopilot_backtests_owner ON autopilot_backtests (owner, created_at DESC);

-- The session each account granted the Autopilot executor's key: its expiry, the action bits and
-- the daily USDC cap, as read from the account on chain when the grant was confirmed.
CREATE TABLE IF NOT EXISTS autopilot_grants (
  owner         TEXT        PRIMARY KEY,
  session_key   TEXT        NOT NULL,
  status        TEXT        NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'revoked', 'expired')),
  valid_until   BIGINT      NOT NULL DEFAULT 0,
  allowed       INTEGER     NOT NULL DEFAULT 0,
  daily_cap     NUMERIC     NOT NULL DEFAULT 0,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Positions Autopilot or copy-trading opened. `market` is the trend's identifier (its attention
-- perp); prices are index points. A rule has at most one position not closed.
CREATE TABLE IF NOT EXISTS autopilot_positions (
  id            BIGSERIAL        PRIMARY KEY,
  owner         TEXT             NOT NULL,
  rule_id       BIGINT,
  follow_id     BIGINT,
  market        TEXT             NOT NULL,
  side          TEXT             NOT NULL CHECK (side IN ('long', 'short')),
  status        TEXT             NOT NULL CHECK (status IN ('opening', 'open', 'closing', 'closed', 'failed')),
  size          DOUBLE PRECISION NOT NULL DEFAULT 0,
  entry_price   DOUBLE PRECISION,
  margin_usdc   DOUBLE PRECISION NOT NULL DEFAULT 0,
  leverage      DOUBLE PRECISION NOT NULL DEFAULT 1,
  -- The perp position's number on the account (its PDA seed), once requested.
  perp_seq      BIGINT,
  opened_at     TIMESTAMPTZ,
  closed_at     TIMESTAMPTZ,
  exit_price    DOUBLE PRECISION,
  pnl_usdc      DOUBLE PRECISION,
  fees_usdc     DOUBLE PRECISION NOT NULL DEFAULT 0,
  close_reason  TEXT,
  signal        JSONB            NOT NULL DEFAULT '{}',
  created_at    TIMESTAMPTZ      NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ      NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS autopilot_positions_rule ON autopilot_positions (rule_id, created_at DESC);
CREATE INDEX IF NOT EXISTS autopilot_positions_owner ON autopilot_positions (owner, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS autopilot_positions_one_live_per_rule ON autopilot_positions (rule_id) WHERE rule_id IS NOT NULL AND status IN ('opening', 'open', 'closing');

-- Every transaction the executor sends, keyed by an idempotency intent so a retry never sends twice.
CREATE TABLE IF NOT EXISTS autopilot_orders (
  id            BIGSERIAL        PRIMARY KEY,
  intent        TEXT             NOT NULL UNIQUE,
  owner         TEXT             NOT NULL,
  position_id   BIGINT           REFERENCES autopilot_positions(id) ON DELETE SET NULL,
  market        TEXT             NOT NULL,
  action        TEXT             NOT NULL CHECK (action IN ('open', 'close', 'reduce')),
  side          TEXT             NOT NULL CHECK (side IN ('long', 'short')),
  size          DOUBLE PRECISION NOT NULL,
  worst_price   DOUBLE PRECISION NOT NULL,
  leverage      DOUBLE PRECISION NOT NULL DEFAULT 1,
  status        TEXT             NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'filled', 'unfilled', 'failed')),
  attempts      INTEGER          NOT NULL DEFAULT 0,
  -- The transaction signature, once sent.
  signature     TEXT,
  fill_price    DOUBLE PRECISION,
  fill_size     DOUBLE PRECISION,
  fee_usdc      DOUBLE PRECISION,
  pnl_usdc      DOUBLE PRECISION,
  reason        TEXT,
  error         TEXT,
  created_at    TIMESTAMPTZ      NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ      NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS autopilot_orders_open ON autopilot_orders (status) WHERE status IN ('pending', 'sent');

-- Append-only audit log of every decision, order and failure.
CREATE TABLE IF NOT EXISTS autopilot_audit (
  id            BIGSERIAL   PRIMARY KEY,
  at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  owner         TEXT        NOT NULL,
  rule_id       BIGINT,
  follow_id     BIGINT,
  event         TEXT        NOT NULL,
  detail        JSONB       NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS autopilot_audit_rule ON autopilot_audit (rule_id, at DESC);
CREATE INDEX IF NOT EXISTS autopilot_audit_owner ON autopilot_audit (owner, at DESC);

-- Global switches (the kill switch), set by admins.
CREATE TABLE IF NOT EXISTS autopilot_control (
  key           TEXT        PRIMARY KEY,
  value         JSONB       NOT NULL,
  updated_by    TEXT,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Copy-trading: a follower mirrors a leader's attention perp positions within its own limits. A
-- leader is a trading account or a signals channel (`signals:<identity>`).
CREATE TABLE IF NOT EXISTS follows (
  id            BIGSERIAL   PRIMARY KEY,
  follower      TEXT        NOT NULL,
  leader        TEXT        NOT NULL,
  settings      JSONB       NOT NULL,
  status        TEXT        NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'stopped')),
  status_reason TEXT,
  -- Open copies reached the loss cap: the executor closes every copy, then clears this.
  closing_out   BOOLEAN     NOT NULL DEFAULT false,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (follower, leader),
  CHECK (follower <> leader)
);
CREATE INDEX IF NOT EXISTS follows_leader ON follows (leader) WHERE status = 'active';

-- The last holdings seen per leader and market, to diff the next snapshot against.
CREATE TABLE IF NOT EXISTS leader_holdings (
  leader        TEXT             NOT NULL,
  market        TEXT             NOT NULL,
  side          TEXT             CHECK (side IN ('long', 'short')),
  size          DOUBLE PRECISION NOT NULL DEFAULT 0,
  margin_usdc   DOUBLE PRECISION NOT NULL DEFAULT 0,
  entry_price   DOUBLE PRECISION,
  seen_at       TIMESTAMPTZ      NOT NULL DEFAULT now(),
  PRIMARY KEY (leader, market)
);
