-- Why a grant ended (the session was revoked on the account, or it expired), shown to its owner
-- beside the status. Cleared when the account asks again or the grant becomes active.
ALTER TABLE autopilot_grants ADD COLUMN IF NOT EXISTS status_reason TEXT;
