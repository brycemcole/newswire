-- Multi-stock movement prediction & autonomous paper trading engine.

CREATE TABLE IF NOT EXISTS trading_accounts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT 'Default Paper Account',
  starting_cash_usd REAL NOT NULL DEFAULT 100000 CHECK (starting_cash_usd > 0),
  cash_usd REAL NOT NULL DEFAULT 100000,
  max_position_pct REAL NOT NULL DEFAULT 0.10 CHECK (max_position_pct > 0 AND max_position_pct <= 0.50),
  max_gross_exposure REAL NOT NULL DEFAULT 1.00 CHECK (max_gross_exposure > 0 AND max_gross_exposure <= 2.00),
  daily_loss_limit_pct REAL NOT NULL DEFAULT 0.03 CHECK (daily_loss_limit_pct > 0 AND daily_loss_limit_pct <= 0.25),
  max_drawdown_pct REAL NOT NULL DEFAULT 0.12 CHECK (max_drawdown_pct > 0 AND max_drawdown_pct <= 0.50),
  slippage_bps REAL NOT NULL DEFAULT 5.0 CHECK (slippage_bps >= 0 AND slippage_bps <= 200),
  auto_trade_enabled INTEGER NOT NULL DEFAULT 1 CHECK (auto_trade_enabled IN (0, 1)),
  halted INTEGER NOT NULL DEFAULT 0 CHECK (halted IN (0, 1)),
  halt_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS trading_bars_daily (
  symbol TEXT NOT NULL,
  session_date TEXT NOT NULL,
  open REAL NOT NULL CHECK (open > 0),
  high REAL NOT NULL CHECK (high > 0),
  low REAL NOT NULL CHECK (low > 0),
  close REAL NOT NULL CHECK (close > 0),
  volume REAL,
  source TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  PRIMARY KEY (symbol, session_date)
);
CREATE INDEX IF NOT EXISTS idx_trading_bars_symbol_date ON trading_bars_daily(symbol, session_date DESC);

CREATE TABLE IF NOT EXISTS trading_predictions (
  id TEXT PRIMARY KEY,
  symbol TEXT NOT NULL,
  horizon TEXT NOT NULL CHECK (horizon IN ('1d', '5d', '20d')),
  decision_at TEXT NOT NULL,
  target_session TEXT NOT NULL,
  baseline_price REAL,
  baseline_date TEXT,
  baseline_observed_at TEXT,
  data_status TEXT NOT NULL CHECK (data_status IN ('ok', 'partial', 'stale', 'unavailable')),
  action TEXT NOT NULL CHECK (action IN ('BUY', 'SHORT', 'HOLD', 'SKIP')),
  prob_up REAL,
  expected_return_pct REAL,
  q10_pct REAL,
  q50_pct REAL,
  q90_pct REAL,
  confidence REAL,
  annualized_vol_pct REAL,
  atr_pct REAL,
  stop_loss_price REAL,
  take_profit_price REAL,
  factors_json TEXT NOT NULL,
  weights_json TEXT NOT NULL,
  rationale TEXT NOT NULL,
  settled_at TEXT,
  endpoint_price REAL,
  endpoint_date TEXT,
  actual_return_pct REAL,
  hit INTEGER CHECK (hit IS NULL OR hit IN (0, 1)),
  brier_score REAL,
  UNIQUE(symbol, horizon, target_session)
);
CREATE INDEX IF NOT EXISTS idx_trading_predictions_recent ON trading_predictions(decision_at DESC);
CREATE INDEX IF NOT EXISTS idx_trading_predictions_symbol ON trading_predictions(symbol, horizon, decision_at DESC);
CREATE INDEX IF NOT EXISTS idx_trading_predictions_unsettled ON trading_predictions(settled_at, target_session);

CREATE TABLE IF NOT EXISTS trading_positions (
  account_id TEXT NOT NULL,
  symbol TEXT NOT NULL,
  side TEXT NOT NULL CHECK (side IN ('long', 'short')),
  shares REAL NOT NULL CHECK (shares > 0),
  avg_entry_price REAL NOT NULL CHECK (avg_entry_price > 0),
  last_price REAL NOT NULL CHECK (last_price > 0),
  last_price_at TEXT NOT NULL,
  price_status TEXT NOT NULL DEFAULT 'ok' CHECK (price_status IN ('ok', 'closed', 'stale', 'unavailable')),
  unrealized_pnl_usd REAL NOT NULL DEFAULT 0,
  unrealized_pnl_pct REAL NOT NULL DEFAULT 0,
  stop_loss_price REAL,
  take_profit_price REAL,
  target_exit_session TEXT,
  opened_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  prediction_id TEXT,
  rationale TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (account_id, symbol)
);

CREATE TABLE IF NOT EXISTS trading_orders (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  symbol TEXT NOT NULL,
  side TEXT NOT NULL CHECK (side IN ('buy', 'sell', 'short', 'cover')),
  order_type TEXT NOT NULL DEFAULT 'market',
  status TEXT NOT NULL CHECK (status IN ('filled', 'rejected', 'canceled')),
  requested_shares REAL,
  requested_notional_usd REAL,
  filled_shares REAL NOT NULL DEFAULT 0,
  fill_price REAL,
  reference_price REAL,
  slippage_bps REAL NOT NULL DEFAULT 0,
  slippage_usd REAL NOT NULL DEFAULT 0,
  realized_pnl_usd REAL,
  source TEXT NOT NULL CHECK (source IN ('manual', 'auto_signal', 'stop_loss', 'take_profit', 'time_exit', 'close_all')),
  prediction_id TEXT,
  reason TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  filled_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_trading_orders_recent ON trading_orders(account_id, created_at DESC);

CREATE TABLE IF NOT EXISTS trading_equity_history (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  as_of TEXT NOT NULL,
  cash_usd REAL NOT NULL,
  positions_value_usd REAL NOT NULL,
  equity_usd REAL NOT NULL,
  realized_pnl_usd REAL NOT NULL,
  unrealized_pnl_usd REAL NOT NULL,
  gross_exposure_pct REAL NOT NULL,
  open_positions INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_trading_equity_time ON trading_equity_history(account_id, as_of DESC);

CREATE TABLE IF NOT EXISTS trading_factor_weights (
  horizon TEXT PRIMARY KEY CHECK (horizon IN ('1d', '5d', '20d')),
  weights_json TEXT NOT NULL,
  settled_count INTEGER NOT NULL DEFAULT 0,
  hit_count INTEGER NOT NULL DEFAULT 0,
  brier_sum REAL NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
