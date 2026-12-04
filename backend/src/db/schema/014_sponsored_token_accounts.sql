-- Token accounts the sponsor opened on its rent as a withdrawal's destination (api/sponsored-token-accounts.ts):
-- one row per token account, ever, so the sponsor opens each at most once. Its owner can close it and keep
-- the rent; withdrawing there again then opens it at the owner's own cost. Kept across restarts, for every
-- process of the sponsor.
CREATE TABLE IF NOT EXISTS sponsored_token_accounts (
  token_account  TEXT        PRIMARY KEY,
  owner          TEXT        NOT NULL,
  account        TEXT        NOT NULL,
  claimed_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sponsored_token_accounts_account ON sponsored_token_accounts (account);
