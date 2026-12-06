CREATE TABLE IF NOT EXISTS market_outlooks (
  id TEXT PRIMARY KEY,
  outlook_json TEXT NOT NULL,
  generated_at TEXT NOT NULL,
  valid_until TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
