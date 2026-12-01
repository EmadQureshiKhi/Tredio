-- Social layer: callers (Ed25519 identity keys, as base58 addresses, unlinkable to trading accounts
-- unless the identity and the account's owner both sign a link), public calls with verifiable
-- outcomes, per-trend threads, the sealed vault, web-push subscriptions and moderation.
-- Applied on every start: idempotent.

CREATE TABLE IF NOT EXISTS callers (
  address        TEXT        PRIMARY KEY,
  handle         TEXT        UNIQUE CHECK (handle ~ '^[a-z0-9_]{3,20}$'),
  bio            TEXT        CHECK (char_length(bio) <= 160),
  linked_account TEXT,
  linked_at      TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS callers_linked_account ON callers (linked_account) WHERE linked_account IS NOT NULL;

-- A call: the caller's signed view that a trend's attention ends a window above (up) or below
-- (down) where it stood when called. Resolved from the registry's own checkpoints. Moderation hides
-- a call (hidden_at) and never deletes it; a resolved call notifies its caller once (notified_at).
CREATE TABLE IF NOT EXISTS calls (
  id             BIGSERIAL        PRIMARY KEY,
  caller         TEXT             NOT NULL REFERENCES callers(address),
  identifier     TEXT             NOT NULL,
  trend_id       TEXT             NOT NULL,
  direction      TEXT             NOT NULL CHECK (direction IN ('up', 'down')),
  horizon_sec    INTEGER          NOT NULL CHECK (horizon_sec IN (86400, 604800)),
  note           TEXT             CHECK (char_length(note) <= 280),
  signature      TEXT             NOT NULL UNIQUE,
  called_at      BIGINT           NOT NULL,
  opening_index  DOUBLE PRECISION NOT NULL,
  resolves_at    BIGINT           NOT NULL,
  closing_index  DOUBLE PRECISION,
  outcome        TEXT             NOT NULL DEFAULT 'open' CHECK (outcome IN ('open', 'hit', 'miss', 'void')),
  hidden_at      TIMESTAMPTZ,
  notified_at    TIMESTAMPTZ,
  created_at     TIMESTAMPTZ      NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS calls_caller ON calls (caller, called_at DESC);
CREATE INDEX IF NOT EXISTS calls_identifier ON calls (identifier, called_at DESC);
CREATE INDEX IF NOT EXISTS calls_due ON calls (resolves_at) WHERE outcome = 'open';
CREATE INDEX IF NOT EXISTS calls_unnotified ON calls (id) WHERE outcome <> 'open' AND notified_at IS NULL;

CREATE TABLE IF NOT EXISTS posts (
  id             BIGSERIAL   PRIMARY KEY,
  caller         TEXT        NOT NULL REFERENCES callers(address),
  identifier     TEXT        NOT NULL,
  body           TEXT        NOT NULL CHECK (char_length(body) BETWEEN 1 AND 500),
  reply_to       BIGINT      REFERENCES posts(id) ON DELETE SET NULL,
  call_id        BIGINT      REFERENCES calls(id) ON DELETE SET NULL,
  signature      TEXT        NOT NULL UNIQUE,
  hidden_at      TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS posts_thread ON posts (identifier, created_at DESC);

-- Private data sealed on the device with the owner's vault key; the server sees ciphertext only.
CREATE TABLE IF NOT EXISTS vault_items (
  owner          TEXT        NOT NULL,
  kind           TEXT        NOT NULL CHECK (kind IN ('strategy', 'note')),
  item_id        TEXT        NOT NULL CHECK (item_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  ciphertext     TEXT        NOT NULL CHECK (char_length(ciphertext) <= 65536),
  iv             TEXT        NOT NULL,
  version        INTEGER     NOT NULL DEFAULT 1,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (owner, kind, item_id)
);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  endpoint       TEXT        PRIMARY KEY,
  account        TEXT        NOT NULL,
  p256dh         TEXT        NOT NULL,
  auth           TEXT        NOT NULL,
  topics         TEXT[]      NOT NULL DEFAULT '{autopilot,copy,calls,markets,alerts}',
  failures       INTEGER     NOT NULL DEFAULT 0,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS push_subscriptions_account ON push_subscriptions (account);

-- Where the notification dispatcher has read up to in each event stream.
CREATE TABLE IF NOT EXISTS cursors (
  name           TEXT        PRIMARY KEY,
  position       BIGINT      NOT NULL DEFAULT 0
);

-- What an admin changed in the social layer, and the content as it stood before.
CREATE TABLE IF NOT EXISTS moderation_log (
  id             BIGSERIAL   PRIMARY KEY,
  admin          TEXT        NOT NULL,
  action         TEXT        NOT NULL CHECK (action IN ('rename_caller', 'hide_call', 'hide_post', 'restore_call', 'restore_post', 'hide_signal', 'restore_signal')),
  target         TEXT        NOT NULL,
  reason         TEXT        NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 200),
  before         JSONB       NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS moderation_log_target ON moderation_log (target, created_at DESC);

-- Attention alerts: an account asks to hear when a topic's attention index rises or drops by a
-- percentage within a window, or crosses a level.
CREATE TABLE IF NOT EXISTS attention_alerts (
  id            BIGSERIAL   PRIMARY KEY,
  account       TEXT        NOT NULL,
  -- The topic's base identifier: an alert follows the topic across listings.
  base          TEXT        NOT NULL,
  kind          TEXT        NOT NULL CHECK (kind IN ('rise', 'drop', 'above', 'below')),
  change_pct    REAL        CHECK (change_pct IS NULL OR (change_pct > 0 AND change_pct <= 1000)),
  window_min    INT         CHECK (window_min IS NULL OR (window_min >= 5 AND window_min <= 10080)),
  level         REAL        CHECK (level IS NULL OR (level > 0 AND level < 100)),
  -- A crossing alert fires once per crossing: it re-arms when the index is back on the near side.
  armed         BOOLEAN     NOT NULL DEFAULT true,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_fired_at TIMESTAMPTZ,
  fired_count   INT         NOT NULL DEFAULT 0,
  CHECK ((kind IN ('rise', 'drop') AND change_pct IS NOT NULL AND window_min IS NOT NULL) OR (kind IN ('above', 'below') AND level IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS attention_alerts_account ON attention_alerts (account);
CREATE INDEX IF NOT EXISTS attention_alerts_base ON attention_alerts (base);

-- The Mainnet waitlist: people who asked to hear when Tredio launches on Mainnet and to join its
-- beta, from the app or the website. Collected only: nobody is emailed before the launch. The
-- client address is kept as a keyed hash, never raw.
CREATE TABLE IF NOT EXISTS waitlist (
  id               BIGSERIAL   PRIMARY KEY,
  email            TEXT        NOT NULL UNIQUE CHECK (email = lower(btrim(email)) AND char_length(email) BETWEEN 3 AND 254),
  source           TEXT        NOT NULL CHECK (source IN ('app', 'landing')),
  account          TEXT        CHECK (account ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
  consent          BOOLEAN     NOT NULL CHECK (consent),
  ip_hash          TEXT        NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  invited_at       TIMESTAMPTZ,
  unsubscribed_at  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS waitlist_created ON waitlist (created_at DESC, id DESC);
