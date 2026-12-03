-- A trend's matching market on Phoenix, for read-only price context on its page, chosen by an
-- admin. Crypto, equity, commodity and currency trends match by ticker with no row; a row
-- overrides that, and a NULL symbol says the trend has no market.
CREATE TABLE IF NOT EXISTS trend_markets (
  identifier    TEXT        PRIMARY KEY,
  symbol        TEXT,
  set_by        TEXT        NOT NULL,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
