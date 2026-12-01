-- Paid private trade signals (src/signals). A leader is a caller identity linked to a trading
-- account; signals are stored sealed under the week's viewing key and revealed to everyone after
-- the leader's delay. Applied on every start: idempotent.
CREATE TABLE IF NOT EXISTS signal_channels (
  leader           TEXT        PRIMARY KEY,
  -- USDC (6 decimals) for one period of early access.
  price_usdc       BIGINT      NOT NULL CHECK (price_usdc > 0),
  period_days      INT         NOT NULL CHECK (period_days BETWEEN 1 AND 90),
  reveal_delay_sec INT         NOT NULL CHECK (reveal_delay_sec BETWEEN 300 AND 604800),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS signals (
  id           BIGSERIAL   PRIMARY KEY,
  leader       TEXT        NOT NULL REFERENCES signal_channels (leader),
  -- SHA-256 of the signed message, committed on chain in a Memo transaction the API sent.
  commitment   TEXT        NOT NULL UNIQUE,
  signature    TEXT        NOT NULL,
  epoch        INT         NOT NULL,
  iv           TEXT        NOT NULL,
  ciphertext   TEXT        NOT NULL,
  issued_at    BIGINT      NOT NULL,
  committed_at BIGINT      NOT NULL,
  -- The Memo transaction's signature.
  commit_tx    TEXT        NOT NULL UNIQUE,
  reveal_at    BIGINT      NOT NULL,
  hidden_at    TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS signals_leader ON signals (leader, issued_at DESC);

-- Early access bought in USDC: a deposit into the leader's trading account, in a transaction
-- whose memo names the leader and the buyer, which the API read back.
CREATE TABLE IF NOT EXISTS signal_access (
  id         BIGSERIAL   PRIMARY KEY,
  buyer      TEXT        NOT NULL,
  leader     TEXT        NOT NULL REFERENCES signal_channels (leader),
  starts_at  BIGINT      NOT NULL,
  expires_at BIGINT      NOT NULL,
  amount     BIGINT      NOT NULL,
  payment_tx TEXT        NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS signal_access_buyer ON signal_access (buyer, leader, expires_at DESC);
