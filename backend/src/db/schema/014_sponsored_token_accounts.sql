-- Token accounts the sponsor opened on its rent as a withdrawal's destination (api/sponsored-token-accounts.ts):
-- one row per trading account and token account, ever, so the sponsor opens each destination at most once
-- for each account. Its owner can close it and keep the rent; withdrawing there again then opens it at the
-- owner's own cost. Keyed by the account too, so nobody can use up another account's one opening. Kept
-- across restarts, for every process of the sponsor.
CREATE TABLE IF NOT EXISTS sponsored_token_accounts (
  account        TEXT        NOT NULL,
  token_account  TEXT        NOT NULL,
  owner          TEXT        NOT NULL,
  claimed_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account, token_account)
);
CREATE INDEX IF NOT EXISTS sponsored_token_accounts_token ON sponsored_token_accounts (token_account);
