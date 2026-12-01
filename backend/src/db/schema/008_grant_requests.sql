-- When a grant request lapses: the account's owner has this long to grant the session on chain.
-- A request still pending past it reads as expired, with a reason; confirming still activates it if
-- the session turns out to be on the account after all.
ALTER TABLE autopilot_grants ADD COLUMN IF NOT EXISTS request_expires_at BIGINT;
