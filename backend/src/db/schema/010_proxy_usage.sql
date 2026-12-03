-- Bytes the keyless sources' fallback sent through the proxy routes, per UTC month ('YYYY-MM') and
-- source, so each source's monthly budget holds across restarts (sources/proxy-pool.ts). Rows are
-- only ever added to.
CREATE TABLE IF NOT EXISTS proxy_usage (
  month       TEXT        NOT NULL,
  source      TEXT        NOT NULL,
  bytes       BIGINT      NOT NULL DEFAULT 0,
  requests    INTEGER     NOT NULL DEFAULT 0,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (month, source)
);
