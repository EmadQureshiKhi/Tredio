-- Signatures the API accepted on requests that carry only a timestamp (sign-ins, admin requests,
-- identity sign-ins, signed profiles and channels): each is accepted once (api/used-signatures.ts).
-- Keyed by SHA-256 of the signature's 64 bytes; a row is kept until its signing window has passed,
-- then dropped (here on start, and by the API as it spends new ones).
CREATE TABLE IF NOT EXISTS used_signatures (
  signature_hash  TEXT        PRIMARY KEY,
  expires_at      BIGINT      NOT NULL,
  used_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS used_signatures_expires ON used_signatures (expires_at);
DELETE FROM used_signatures WHERE expires_at < extract(epoch FROM now());
