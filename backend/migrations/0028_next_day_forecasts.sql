-- Next-session forecasts frozen before the outcome, settled against the official close.
CREATE TABLE IF NOT EXISTS next_day_forecasts (
  id TEXT PRIMARY KEY,
  symbol TEXT NOT NULL,
  target_session TEXT NOT NULL,
  phase TEXT NOT NULL CHECK (phase IN ('post', 'pre')),
  forecast_at TEXT NOT NULL,
  model_version TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ok', 'partial')),
  baseline_session TEXT NOT NULL,
  baseline_price REAL NOT NULL CHECK (baseline_price > 0),
  current_price REAL,
  current_at TEXT,
  expected_pct REAL NOT NULL,
  low_pct REAL NOT NULL,
  high_pct REAL NOT NULL,
  plain_low_pct REAL NOT NULL,
  plain_high_pct REAL NOT NULL,
  prob_up REAL NOT NULL CHECK (prob_up >= 0 AND prob_up <= 1),
  earnings INTEGER NOT NULL CHECK (earnings IN (0, 1)),
  story_count INTEGER,
  news_tone REAL,
  stories_json TEXT NOT NULL,
  inputs_json TEXT NOT NULL,
  settled_at TEXT,
  close_price REAL,
  actual_pct REAL,
  void_reason TEXT,
  UNIQUE(symbol, target_session, phase)
);
CREATE INDEX IF NOT EXISTS next_day_forecasts_due ON next_day_forecasts(settled_at, target_session);

-- One finished hour of index futures: every story and market move known when it began, and the move that followed.
CREATE TABLE IF NOT EXISTS next_day_lessons (
  symbol TEXT NOT NULL,
  at TEXT NOT NULL,
  features_json TEXT NOT NULL,
  move REAL NOT NULL,
  learned_at TEXT NOT NULL,
  PRIMARY KEY (symbol, at)
);

-- What each company story was followed by, measured once its session closed. Moves are logs divided by the stock's usual daily move.
CREATE TABLE IF NOT EXISTS story_reactions (
  story_id TEXT NOT NULL,
  symbol TEXT NOT NULL,
  usable INTEGER NOT NULL CHECK (usable IN (0, 1)),
  kind TEXT,
  side INTEGER,
  title TEXT,
  seen_at TEXT NOT NULL,
  session TEXT,
  stage TEXT,
  usual REAL,
  since_close REAL,
  first_30 REAL,
  to_close REAL,
  open_to_close REAL,
  after_open_30 REAL,
  measured_at TEXT NOT NULL,
  PRIMARY KEY (story_id, symbol)
);
CREATE INDEX IF NOT EXISTS story_reactions_session ON story_reactions(usable, session);
