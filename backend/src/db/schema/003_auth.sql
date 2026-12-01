-- Sign-in, approvals and sign-up. Applied on every start: idempotent.

-- Session tokens signed out before they expire (admin and app). Rows past expiry can be dropped.
CREATE TABLE IF NOT EXISTS revoked_tokens (
  token_hash    TEXT        PRIMARY KEY,
  expires_at    BIGINT      NOT NULL,
  revoked_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
DELETE FROM revoked_tokens WHERE expires_at < extract(epoch FROM now());

-- Owner approvals: single-use nonces for actions that need a fresh signature by the account's owner
-- (following, enabling a rule, linking a caller identity).
CREATE TABLE IF NOT EXISTS owner_approvals (
  nonce         TEXT        PRIMARY KEY,
  account       TEXT        NOT NULL,
  action        TEXT        NOT NULL,
  expires_at    BIGINT      NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS owner_approvals_account ON owner_approvals (account, expires_at);
DELETE FROM owner_approvals WHERE expires_at < extract(epoch FROM now());

-- Activation tickets the API signed: one row per trading account, counted against the sign-up
-- caps per client address and in total.
CREATE TABLE IF NOT EXISTS activation_tickets (
  account       TEXT        PRIMARY KEY,
  ip            TEXT        NOT NULL,
  issued_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at    BIGINT      NOT NULL
);
CREATE INDEX IF NOT EXISTS activation_tickets_issued ON activation_tickets (issued_at);
CREATE INDEX IF NOT EXISTS activation_tickets_ip ON activation_tickets (ip, issued_at);
DELETE FROM activation_tickets WHERE issued_at < now() - interval '30 days';
