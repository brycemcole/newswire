-- Followed 13F institutional managers and proactive filing / portfolio-overlap alerts.

CREATE TABLE IF NOT EXISTS proactive_followed_institutions (
  cik TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  last_seen_period TEXT,
  last_seen_filed TEXT,
  last_checked_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS proactive_institution_alerts (
  id TEXT PRIMARY KEY,
  cik TEXT NOT NULL,
  manager_name TEXT NOT NULL,
  period TEXT NOT NULL,
  filed_date TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('new_filing', 'portfolio_overlap', 'consensus')),
  symbol TEXT NOT NULL DEFAULT '',
  action TEXT,
  change_pct REAL,
  reported_value TEXT,
  summary TEXT NOT NULL,
  detected_at TEXT NOT NULL,
  pinged_at TEXT,
  UNIQUE(cik, period, kind, symbol)
);

CREATE INDEX IF NOT EXISTS idx_proactive_inst_alerts_time ON proactive_institution_alerts(detected_at DESC);
CREATE INDEX IF NOT EXISTS idx_proactive_inst_alerts_ping ON proactive_institution_alerts(pinged_at, detected_at DESC);
