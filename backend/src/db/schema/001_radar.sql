-- Tredio radar, collector and AI review. Applied on every start, so every statement is idempotent.

-- AI reviews of candidate trends: the exact request body sent to the chat-completions endpoint and
-- the exact response body received, with the SHA-256 (hex) of each. A listing records both hashes
-- on chain, so anyone can hash the stored bodies and compare.
CREATE TABLE IF NOT EXISTS ai_reviews (
  request_hash  TEXT        NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  response_hash TEXT        NOT NULL CHECK (response_hash ~ '^[0-9a-f]{64}$'),
  provider      TEXT        NOT NULL,
  model         TEXT        NOT NULL,
  request_body  TEXT        NOT NULL,
  response_body TEXT        NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (request_hash, response_hash)
);
CREATE INDEX IF NOT EXISTS ai_reviews_response ON ai_reviews (response_hash);

-- Proposed trends: from the radar's sources, pasted links and admins.
CREATE TABLE IF NOT EXISTS candidates (
  id                   BIGSERIAL PRIMARY KEY,
  identifier           TEXT        NOT NULL UNIQUE,
  display_name         TEXT        NOT NULL,
  asset_class          SMALLINT    NOT NULL,
  keywords             TEXT[]      NOT NULL DEFAULT '{}',
  article              TEXT,
  ticker               TEXT,
  summary              TEXT,
  source               TEXT        NOT NULL CHECK (source IN ('elfa_trending', 'elfa_narrative', 'wikipedia_top', 'bluesky_trend', 'coingecko_trending', 'geckoterminal_trending', 'link', 'seed', 'manual')),
  source_ref           JSONB       NOT NULL DEFAULT '{}',
  -- The trading account credited for surfacing it (a base58 address), or null for the radar and admins.
  surfacer             TEXT,
  status               TEXT        NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'live', 'retired')),
  confidence           REAL        NOT NULL DEFAULT 0,
  ai                   JSONB       NOT NULL DEFAULT '{}',
  decided_by           TEXT,
  review_request_hash  TEXT,
  review_response_hash TEXT,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (review_request_hash, review_response_hash) REFERENCES ai_reviews (request_hash, response_hash),
  CHECK ((review_request_hash IS NULL) = (review_response_hash IS NULL))
);
CREATE INDEX IF NOT EXISTS candidates_status ON candidates (status, updated_at DESC);

-- What the app shows for a trend beyond its on-chain state.
CREATE TABLE IF NOT EXISTS trend_meta (
  identifier    TEXT        PRIMARY KEY,
  trend_id      TEXT        NOT NULL UNIQUE,
  display_name  TEXT        NOT NULL,
  summary       TEXT,
  keywords      TEXT[]      NOT NULL DEFAULT '{}',
  article       TEXT,
  ticker        TEXT,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Raw source measurements the oracle reads and the app charts. `ref` says what a reading counted
-- where a signer can check it again (a Wikipedia article, its project and the UTC day).
CREATE TABLE IF NOT EXISTS measurements (
  id            BIGSERIAL PRIMARY KEY,
  identifier    TEXT             NOT NULL,
  source        TEXT             NOT NULL CHECK (source IN ('elfa', 'gdelt', 'nansen', 'wikipedia', 'bluesky', 'hn')),
  metric        TEXT             NOT NULL,
  value         DOUBLE PRECISION NOT NULL,
  window_sec    INTEGER          NOT NULL,
  observed_at   TIMESTAMPTZ      NOT NULL,
  ref           JSONB,
  created_at    TIMESTAMPTZ      NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS measurements_latest ON measurements (identifier, source, observed_at DESC);
CREATE INDEX IF NOT EXISTS measurements_source_time ON measurements (source, observed_at DESC);

-- Credits spent per API key per UTC day, so budgets hold across restarts. Keys are stored by
-- fingerprint, never in full.
CREATE TABLE IF NOT EXISTS api_usage (
  provider      TEXT    NOT NULL,
  key_id        TEXT    NOT NULL,
  day           DATE    NOT NULL,
  credits       INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (provider, key_id, day)
);

-- Links people paste to propose a trend; `submitter` is the trading account.
CREATE TABLE IF NOT EXISTS link_requests (
  id            BIGSERIAL PRIMARY KEY,
  url           TEXT        NOT NULL,
  submitter     TEXT        NOT NULL,
  status        TEXT        NOT NULL DEFAULT 'received' CHECK (status IN ('received', 'proposed', 'rejected', 'failed')),
  candidate_id  BIGINT      REFERENCES candidates(id) ON DELETE SET NULL,
  reason        TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS link_requests_submitter ON link_requests (submitter, created_at DESC);

-- Signals the radar has assessed (a token, a narrative, a Wikipedia article), so each costs one
-- AI call until it is due for another look.
CREATE TABLE IF NOT EXISTS radar_signals (
  key           TEXT        PRIMARY KEY,
  kind          TEXT        NOT NULL,
  identifier    TEXT,
  assessed_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Loop runs, for health and the status view.
CREATE TABLE IF NOT EXISTS job_runs (
  job           TEXT        PRIMARY KEY,
  last_ok_at    TIMESTAMPTZ,
  last_error    TEXT,
  last_error_at TIMESTAMPTZ,
  last_report   JSONB       NOT NULL DEFAULT '{}'
);

-- Rotation: when every live slot is taken, a faded trend makes room for a stronger approved
-- candidate. The backend picks it; the oracle stops updating it, and the registry retires it
-- as stale. One rotation runs at a time.
CREATE TABLE IF NOT EXISTS rotations (
  id            BIGSERIAL PRIMARY KEY,
  identifier    TEXT        NOT NULL,
  base          TEXT        NOT NULL,
  trend_id      TEXT        NOT NULL,
  replacement   TEXT,
  reason        TEXT        NOT NULL,
  status        TEXT        NOT NULL DEFAULT 'rotating' CHECK (status IN ('rotating', 'done', 'cancelled')),
  started_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at   TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS rotations_one_active ON rotations ((true)) WHERE status = 'rotating';
CREATE INDEX IF NOT EXISTS rotations_base ON rotations (base, started_at DESC);

-- Trends an admin keeps live: rotation never picks them. Keyed by the base identifier, so a pin
-- holds across relistings.
CREATE TABLE IF NOT EXISTS trend_pins (
  identifier    TEXT        PRIMARY KEY,
  pinned_by     TEXT        NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Accounts that asked to hear when an approved candidate lists ("Notify me when it lists").
CREATE TABLE IF NOT EXISTS candidate_watches (
  candidate_id  BIGINT      NOT NULL REFERENCES candidates (id) ON DELETE CASCADE,
  account       TEXT        NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  notified_at   TIMESTAMPTZ,
  PRIMARY KEY (candidate_id, account)
);
CREATE INDEX IF NOT EXISTS candidate_watches_pending ON candidate_watches (candidate_id) WHERE notified_at IS NULL;
CREATE INDEX IF NOT EXISTS candidate_watches_account ON candidate_watches (account);
