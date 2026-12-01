-- Always-on multi-horizon forecasting & self-correcting 1DTE options system
-- Strict four-timestamp bitemporal schema (valid_from/valid_to = event time, system_valid_from/system_valid_to = availability time)

CREATE TABLE IF NOT EXISTS quant_bars_5m (
  id TEXT PRIMARY KEY,
  symbol TEXT NOT NULL,
  open REAL NOT NULL CHECK (open > 0),
  high REAL NOT NULL CHECK (high > 0),
  low REAL NOT NULL CHECK (low > 0),
  close REAL NOT NULL CHECK (close > 0),
  volume REAL,
  source TEXT NOT NULL,
  valid_from TEXT NOT NULL,
  valid_to TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  system_valid_from TEXT NOT NULL,
  system_valid_to TEXT
);
CREATE INDEX IF NOT EXISTS quant_bars_5m_pit ON quant_bars_5m(symbol, valid_to DESC, system_valid_from DESC);
CREATE INDEX IF NOT EXISTS quant_bars_5m_active ON quant_bars_5m(symbol, system_valid_to, valid_from DESC);

CREATE TABLE IF NOT EXISTS quant_option_chains (
  id TEXT PRIMARY KEY,
  symbol TEXT NOT NULL,
  expiration_date TEXT NOT NULL,
  dte INTEGER NOT NULL CHECK (dte >= 0),
  contract_type TEXT NOT NULL CHECK (contract_type IN ('call', 'put')),
  strike REAL NOT NULL CHECK (strike > 0),
  bid REAL,
  ask REAL,
  mid REAL,
  iv REAL,
  delta REAL,
  gamma REAL,
  theta REAL,
  vega REAL,
  open_interest INTEGER,
  volume INTEGER,
  underlying_price REAL,
  settlement_style TEXT NOT NULL CHECK (settlement_style IN ('cash', 'physical')) DEFAULT 'physical',
  quote_status TEXT NOT NULL CHECK (quote_status IN ('ok', 'wide', 'stale', 'crossed', 'zero_bid', 'unavailable')),
  source TEXT NOT NULL,
  valid_from TEXT NOT NULL,
  valid_to TEXT,
  fetched_at TEXT NOT NULL,
  system_valid_from TEXT NOT NULL,
  system_valid_to TEXT
);
CREATE INDEX IF NOT EXISTS quant_option_chains_pit ON quant_option_chains(symbol, expiration_date, system_valid_from DESC);
CREATE INDEX IF NOT EXISTS quant_option_chains_active ON quant_option_chains(symbol, system_valid_to, valid_from DESC);

CREATE TABLE IF NOT EXISTS quant_news_events (
  id TEXT PRIMARY KEY,
  canonical_id TEXT NOT NULL,
  is_canonical INTEGER NOT NULL CHECK (is_canonical IN (0, 1)),
  minhash_json TEXT NOT NULL,
  syndication_velocity INTEGER NOT NULL DEFAULT 1,
  tickers_json TEXT NOT NULL,
  title TEXT NOT NULL,
  source TEXT NOT NULL,
  event_category TEXT NOT NULL,
  surprise_direction REAL NOT NULL,
  materiality REAL NOT NULL,
  impact_horizon TEXT NOT NULL CHECK (impact_horizon IN ('intraday', '1d', '1w', '1m')),
  vol_direction REAL NOT NULL,
  novelty REAL NOT NULL,
  polarity_score REAL NOT NULL,
  extractor_tier TEXT NOT NULL,
  valid_from TEXT NOT NULL,
  valid_to TEXT,
  fetched_at TEXT NOT NULL,
  system_valid_from TEXT NOT NULL,
  system_valid_to TEXT
);
CREATE INDEX IF NOT EXISTS quant_news_events_pit ON quant_news_events(is_canonical, system_valid_from DESC);
CREATE INDEX IF NOT EXISTS quant_news_events_valid ON quant_news_events(valid_from DESC);

CREATE TABLE IF NOT EXISTS quant_models (
  id TEXT PRIMARY KEY,
  symbol TEXT NOT NULL,
  horizon TEXT NOT NULL CHECK (horizon IN ('1d', '1w', '1m')),
  family TEXT NOT NULL,
  version TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('champion', 'shadow', 'retired', 'rejected')),
  artifact_json TEXT NOT NULL,
  validation_json TEXT NOT NULL,
  r2_uri TEXT,
  e_value REAL NOT NULL DEFAULT 1.0,
  e_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  promoted_at TEXT,
  retired_at TEXT
);
CREATE INDEX IF NOT EXISTS quant_models_active ON quant_models(symbol, horizon, status, created_at DESC);

CREATE TABLE IF NOT EXISTS quant_forecasts (
  id TEXT PRIMARY KEY,
  symbol TEXT NOT NULL,
  horizon TEXT NOT NULL CHECK (horizon IN ('1d', '1w', '1m')),
  target_session TEXT NOT NULL,
  decision_at TEXT NOT NULL,
  computed_at TEXT NOT NULL,
  target_start_at TEXT NOT NULL,
  target_end_at TEXT NOT NULL,
  baseline_price REAL,
  baseline_at TEXT,
  baseline_source TEXT,
  data_status TEXT NOT NULL CHECK (data_status IN ('ok', 'partial', 'stale', 'estimated', 'unavailable', 'circuit_broken')),
  components_status_json TEXT NOT NULL,
  champion_model_id TEXT,
  hmm_probs_json TEXT NOT NULL,
  har_rv_json TEXT NOT NULL,
  hawkes_json TEXT NOT NULL,
  raw_quantiles_json TEXT,
  quantiles_json TEXT,
  conformal_interval_json TEXT,
  expert_predictions_json TEXT NOT NULL,
  expert_weights_json TEXT NOT NULL,
  features_json TEXT NOT NULL,
  system_valid_from TEXT NOT NULL,
  UNIQUE(symbol, horizon, target_session)
);
CREATE INDEX IF NOT EXISTS quant_forecasts_recent ON quant_forecasts(symbol, horizon, decision_at DESC);
CREATE INDEX IF NOT EXISTS quant_forecasts_due ON quant_forecasts(target_end_at, symbol, horizon);

CREATE TABLE IF NOT EXISTS quant_outcomes (
  forecast_id TEXT PRIMARY KEY REFERENCES quant_forecasts(id),
  symbol TEXT NOT NULL,
  horizon TEXT NOT NULL CHECK (horizon IN ('1d', '1w', '1m')),
  target_session TEXT NOT NULL,
  baseline_price REAL NOT NULL CHECK (baseline_price > 0),
  baseline_at TEXT NOT NULL,
  endpoint_price REAL NOT NULL CHECK (endpoint_price > 0),
  endpoint_at TEXT NOT NULL,
  log_return REAL NOT NULL,
  return_pct REAL NOT NULL,
  realized_rv REAL,
  in_interval_90 INTEGER NOT NULL CHECK (in_interval_90 IN (0, 1)),
  pinball_loss REAL NOT NULL,
  winkler_score REAL NOT NULL,
  expert_losses_json TEXT NOT NULL,
  source TEXT NOT NULL,
  source_retrieved_at TEXT NOT NULL,
  ingested_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS quant_outcomes_recent ON quant_outcomes(symbol, horizon, ingested_at DESC);

CREATE TABLE IF NOT EXISTS quant_shadow_predictions (
  forecast_id TEXT NOT NULL REFERENCES quant_forecasts(id),
  model_id TEXT NOT NULL REFERENCES quant_models(id),
  quantiles_json TEXT NOT NULL,
  pinball_loss REAL,
  e_factor REAL,
  predicted_at TEXT NOT NULL,
  settled_at TEXT,
  PRIMARY KEY (forecast_id, model_id)
);

CREATE TABLE IF NOT EXISTS quant_state (
  state_key TEXT PRIMARY KEY,
  symbol TEXT NOT NULL,
  horizon TEXT NOT NULL,
  state_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS quant_paper_trades (
  id TEXT PRIMARY KEY,
  forecast_id TEXT REFERENCES quant_forecasts(id),
  symbol TEXT NOT NULL,
  target_session TEXT NOT NULL,
  expiration_date TEXT NOT NULL,
  structure TEXT NOT NULL CHECK (structure IN ('long_call', 'long_put', 'vertical_debit', 'vertical_credit', 'iron_condor', 'SKIP')),
  settlement_style TEXT NOT NULL CHECK (settlement_style IN ('cash', 'physical')),
  status TEXT NOT NULL CHECK (status IN ('open', 'closed', 'expired', 'skipped', 'vetoed', 'halted')),
  reason TEXT NOT NULL,
  legs_json TEXT NOT NULL,
  expected_ev_on_risk REAL NOT NULL,
  meta_prob_profit REAL NOT NULL,
  kelly_fraction REAL NOT NULL,
  contracts INTEGER NOT NULL DEFAULT 0,
  max_risk_usd REAL NOT NULL DEFAULT 0,
  entry_cost_usd REAL NOT NULL DEFAULT 0,
  estimated_slippage_usd REAL NOT NULL DEFAULT 0,
  fees_usd REAL NOT NULL DEFAULT 0,
  spread_pct REAL,
  entry_at TEXT NOT NULL,
  hard_exit_at TEXT,
  exit_at TEXT,
  exit_price_underlying REAL,
  realized_pnl_usd REAL,
  realized_return_on_risk REAL,
  equity_after_usd REAL
);
CREATE INDEX IF NOT EXISTS quant_paper_trades_recent ON quant_paper_trades(symbol, entry_at DESC);
CREATE INDEX IF NOT EXISTS quant_paper_trades_open ON quant_paper_trades(status, expiration_date);

CREATE TABLE IF NOT EXISTS quant_drift_events (
  id TEXT PRIMARY KEY,
  symbol TEXT NOT NULL,
  horizon TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('data_quality', 'covariate_drift', 'concept_drift', 'circuit_breaker', 'retrain_alert', 'model_promotion')),
  severity TEXT NOT NULL CHECK (severity IN ('info', 'warn', 'critical')),
  metrics_json TEXT NOT NULL,
  attribution_json TEXT,
  r2_snapshot_id TEXT,
  notified INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS quant_drift_events_recent ON quant_drift_events(symbol, created_at DESC);
