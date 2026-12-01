-- x402 payments for the paid routes (src/x402): one row per settled payment, with the payer, the
-- amount and the settlement transaction's signature from the facilitator's answer.
-- Applied on every start: idempotent.
CREATE TABLE IF NOT EXISTS x402_payments (
  id            BIGSERIAL   PRIMARY KEY,
  resource      TEXT        NOT NULL,
  network       TEXT        NOT NULL CHECK (network LIKE 'solana:%'),
  asset         TEXT        NOT NULL,
  pay_to        TEXT        NOT NULL,
  -- USDC units (6 decimals).
  amount        NUMERIC(39) NOT NULL CHECK (amount > 0),
  payer         TEXT,
  signature     TEXT        NOT NULL UNIQUE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS x402_payments_payer ON x402_payments (payer, created_at DESC);
