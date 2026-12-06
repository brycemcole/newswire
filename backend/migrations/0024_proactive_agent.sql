-- Proactive portfolio agent: portfolio-aware gate, thesis watch, rotation radar, 1st/15th pick, and paper ledger.

CREATE TABLE IF NOT EXISTS proactive_portfolio_context (
  symbol TEXT PRIMARY KEY,
  shares REAL,
  market_value REAL,
  weight REAL,
  sector TEXT,
  source TEXT NOT NULL DEFAULT 'plaid',
  observed_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS proactive_gate_scores (
  id TEXT PRIMARY KEY,
  story_id TEXT NOT NULL,
  title TEXT NOT NULL,
  source TEXT NOT NULL,
  url TEXT NOT NULL,
  published_at TEXT NOT NULL,
  scored_at TEXT NOT NULL,
  score REAL NOT NULL,
  exposure_type TEXT NOT NULL,
  matched_symbols TEXT NOT NULL DEFAULT '[]',
  matched_sectors TEXT NOT NULL DEFAULT '[]',
  brain_affinity REAL NOT NULL DEFAULT 0,
  should_ping INTEGER NOT NULL DEFAULT 0,
  pinged_at TEXT,
  reason TEXT NOT NULL,
  UNIQUE(story_id)
);

CREATE INDEX IF NOT EXISTS idx_proactive_gate_scored ON proactive_gate_scores(scored_at DESC);
CREATE INDEX IF NOT EXISTS idx_proactive_gate_ping ON proactive_gate_scores(should_ping, scored_at DESC);

CREATE TABLE IF NOT EXISTS proactive_labels (
  id TEXT PRIMARY KEY,
  gate_id TEXT NOT NULL REFERENCES proactive_gate_scores(id) ON DELETE CASCADE,
  story_id TEXT NOT NULL,
  label TEXT NOT NULL CHECK (label IN ('useful', 'noise', 'acted')),
  note TEXT,
  labeled_at TEXT NOT NULL,
  UNIQUE(gate_id)
);

CREATE INDEX IF NOT EXISTS idx_proactive_labels_time ON proactive_labels(labeled_at DESC);

CREATE TABLE IF NOT EXISTS proactive_theses (
  symbol TEXT PRIMARY KEY,
  why_own TEXT NOT NULL,
  what_breaks TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'intact' CHECK (status IN ('intact', 'watch', 'at_risk')),
  support_count INTEGER NOT NULL DEFAULT 0,
  threat_count INTEGER NOT NULL DEFAULT 0,
  last_scanned_at TEXT,
  last_alerted_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS proactive_thesis_evidence (
  id TEXT PRIMARY KEY,
  symbol TEXT NOT NULL REFERENCES proactive_theses(symbol) ON DELETE CASCADE,
  story_id TEXT,
  headline TEXT NOT NULL,
  source TEXT NOT NULL,
  url TEXT NOT NULL,
  published_at TEXT NOT NULL,
  stance TEXT NOT NULL CHECK (stance IN ('supports', 'threatens', 'neutral')),
  strength REAL NOT NULL DEFAULT 0.5,
  summary TEXT NOT NULL,
  detected_at TEXT NOT NULL,
  UNIQUE(symbol, url)
);

CREATE INDEX IF NOT EXISTS idx_proactive_evidence_symbol ON proactive_thesis_evidence(symbol, detected_at DESC);

CREATE TABLE IF NOT EXISTS proactive_rotation_signals (
  id TEXT PRIMARY KEY,
  as_of TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  computed_at TEXT NOT NULL,
  macro_theme TEXT NOT NULL CHECK (macro_theme IN ('rates', 'dollar', 'oil', 'crypto_rules')),
  direction TEXT NOT NULL CHECK (direction IN ('bullish', 'bearish', 'mixed')),
  sector_etf TEXT NOT NULL,
  sector_name TEXT NOT NULL,
  news_score REAL NOT NULL,
  etf_change_pct REAL,
  etf_observed_at TEXT,
  etf_status TEXT NOT NULL DEFAULT 'unavailable' CHECK (etf_status IN ('fresh', 'stale', 'unavailable')),
  insider_flow_bias TEXT NOT NULL DEFAULT 'unavailable' CHECK (insider_flow_bias IN ('buying', 'selling', 'neutral', 'unavailable')),
  institutional_flow_bias TEXT NOT NULL DEFAULT 'unavailable' CHECK (institutional_flow_bias IN ('accumulating', 'distributing', 'neutral', 'unavailable')),
  flow_source TEXT,
  flow_observed_at TEXT,
  price_unreacted INTEGER NOT NULL DEFAULT 0,
  headline_count INTEGER NOT NULL DEFAULT 0,
  sample_headlines TEXT NOT NULL DEFAULT '[]',
  summary TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_proactive_rotation_time ON proactive_rotation_signals(computed_at DESC);
CREATE INDEX IF NOT EXISTS idx_proactive_rotation_unreacted ON proactive_rotation_signals(price_unreacted, computed_at DESC);

CREATE TABLE IF NOT EXISTS proactive_deposit_picks (
  id TEXT PRIMARY KEY,
  deposit_date TEXT NOT NULL,
  amount_usd REAL NOT NULL DEFAULT 10.0,
  action TEXT NOT NULL CHECK (action IN ('buy', 'rebalance')),
  symbol TEXT NOT NULL,
  trim_symbol TEXT,
  thesis_case TEXT NOT NULL,
  news_case TEXT NOT NULL,
  story_ids TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'placed', 'skipped')),
  execution_note TEXT NOT NULL DEFAULT 'Place manually in Robinhood',
  ledger_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(deposit_date)
);

CREATE INDEX IF NOT EXISTS idx_proactive_picks_date ON proactive_deposit_picks(deposit_date DESC);

CREATE TABLE IF NOT EXISTS proactive_paper_ledger (
  id TEXT PRIMARY KEY,
  called_at TEXT NOT NULL,
  call_type TEXT NOT NULL CHECK (call_type IN ('deposit_pick', 'rotation_flag', 'thesis_alert', 'gate_signal')),
  source_ref_id TEXT,
  symbol TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('long', 'short', 'trim', 'avoid')),
  rationale TEXT NOT NULL,
  entry_price REAL,
  spy_entry_price REAL,
  price_observed_at TEXT,
  entry_status TEXT NOT NULL DEFAULT 'pending' CHECK (entry_status IN ('valid', 'pending', 'unavailable')),
  target_1w_date TEXT NOT NULL,
  target_4w_date TEXT NOT NULL,
  target_12w_date TEXT NOT NULL,
  price_1w REAL,
  spy_1w REAL,
  return_1w REAL,
  spy_return_1w REAL,
  alpha_1w REAL,
  settled_1w_at TEXT,
  price_4w REAL,
  spy_4w REAL,
  return_4w REAL,
  spy_return_4w REAL,
  alpha_4w REAL,
  settled_4w_at TEXT,
  price_12w REAL,
  spy_12w REAL,
  return_12w REAL,
  spy_return_12w REAL,
  alpha_12w REAL,
  settled_12w_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_proactive_ledger_called ON proactive_paper_ledger(called_at DESC);
CREATE INDEX IF NOT EXISTS idx_proactive_ledger_symbol ON proactive_paper_ledger(symbol, called_at DESC);
