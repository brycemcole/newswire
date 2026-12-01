# Newswire Quant — Always-On Multi-Horizon Forecasting & 1DTE Options System

A Split-Plane quantitative forecasting and self-correcting 1DTE options system integrated directly into Newswire's always-on Mini server (`newswire-server.service`), decoupled from ephemeral Google Colab Pro+ GPU training via Cloudflare R2 (`newswire-quant`).

## Architecture

1. **Always-On Local Plane (Fedora Asahi Mini, <512 MB RAM)**
   - **Bitemporal SQLite Lake** (`backend/migrations/0022_quant_system.sql`): Strict four-timestamp schema (`valid_from`, `valid_to`, `system_valid_from`, `system_valid_to`) across `quant_bars_5m`, `quant_option_chains`, `quant_news_events`, `quant_forecasts`, `quant_outcomes`, `quant_models`, `quant_shadow_predictions`, `quant_state`, `quant_paper_trades`, and `quant_drift_events`. Late corrections supersede via `system_valid_to` and never overwrite history.
   - **Shared Causal Backbone** (`backend/src/quant/volatility.ts`, `calendar.ts`):
     - Reuses Newswire's single NYSE exchange-session calendar (`sessionFor`, `nextSession`) for trading-day offsets (`1d` = 1, `1w` = 5, `1m` = 21), holidays, and 13:00 ET early closes.
     - Computes **HAR-RV-J** strictly from completed **5-minute intraday bars** (bipower variation separates persistent continuous variance from transient jumps).
     - Runs a **strictly causal 3-State Gaussian HMM** (`Calm`, `Elevated`, `Stress`) using Forward Algorithm recursion $p(z_t \mid y_{1:t})$ only (never Viterbi or Forward-Backward smoothing).
   - **4-Stage Local News NLP** (`backend/src/quant/news-nlp.ts`): 5-gram 128-permutation MinHash + 16×8 LSH + exact Jaccard (≥0.80) + 6h same-ticker semantic cosine deduplication, syndication velocity tracking, six-field structured semantics consuming Newswire's DeepSeek/Jev impacts, and **Self-Exciting Hawkes Process** intensity kernels with category-specific decay half-lives.
   - **Multi-Horizon Quantile Forecaster** (`backend/src/quant/forecaster.ts`): Outputs 9 calibrated conditional return quantiles (`0.05..0.95`) across `1d`, `1w`, and `1m` horizons from a multi-expert bank (`har_rv_j_linear`, `gbdt_catboost_mq`, `gbdt_lgbm_q`, `news_hawkes_specialist`, `tsfm_prior`, and mandatory `SKIP`), passed through **Chernozhukov Monotone Rearrangement** and native sub-millisecond JSON tree evaluation (zero ONNX TreeEnsemble RAM bloat).
   - **1DTE Options Decision Engine** (`backend/src/quant/options-engine.ts`): 10,000-draw Sobol QMC payoff integration over defined-risk structures only (`long_call`, `long_put`, `vertical_debit`, `vertical_credit`, `iron_condor`, and first-class `SKIP`; naked shorts prohibited), net of live NBBO spreads and fees, gated by asymmetric EV hurdles (+5% credit / +8% debit), meta-label probability (>0.55), spread cap (≤8%), 1w/1m downside tail vetoes, Quarter-Kelly sizing (≤1% per trade, ≤4% aggregate), and automated 15:30 ET (12:30 ET early-close) hard exit for physically settled ETFs.
   - **4-Layer Self-Correction & Hard Circuit Breakers** (`backend/src/quant/self-correction.ts`):
     - Layer 1: **AgACI** (21 log-spaced step sizes) on `1d`; **CPTC + τ-DACI** (per-HMM-state buffers & τ interleaved delayed phase streams) on `1w` and `1m`.
     - Layer 2: **Delayed-Feedback Normal-Hedge + Fixed-Share** over all experts + mandatory `SKIP` benchmark (throttles live risk to zero whenever `SKIP` weight > 50%).
     - Layer 3: **Data-Quality Pre-Gate** (blocks execution & retraining on bad feeds), covariate **PSI / Wasserstein / JS** drift, exact **ADWIN (`clock=1`)** concept drift on settled Pinball Loss, and 14-day cooldown-throttled residual attribution.
     - Layer 4: **Anytime-Valid Sequential E-Values** (`E_T >= 20` for α = 0.05) for shadow-to-champion promotion, plus hard deterministic circuit breakers (-2% daily P&L, -6% 10d drawdown, 3 consecutive 1d conformal misses, >10s latency, >3× 20d median ATM spread).

2. **Zero-Egress Bridge (Cloudflare R2 `newswire-quant`)**
   - `scripts/quant/r2-sync.py` runs nightly at 02:30 ET (`newswire-quant-sync.timer`), exporting sealed bitemporal snapshots locally (`~/.local/share/newswire-quant/snapshots/`) and uploading directly to R2 (`s3://newswire-quant/snapshots/`) once R2 S3 API keys are placed in `~/.config/newswire/r2.env`:
     ```sh
     R2_ACCOUNT_ID=e19588e98f1bca9591df2c7f1b252df6
     R2_BUCKET=newswire-quant
     R2_ACCESS_KEY_ID=<your-r2-access-key>
     R2_SECRET_ACCESS_KEY=<your-r2-secret-key>
     ```

3. **Ephemeral Colab Pro+ GPU Training Plane (`colab/`)**
   - Launch `colab/train_multi_horizon.ipynb` alongside `colab/quant_validation.py` when an APNs `retrain_alert` fires (or monthly/quarterly). Trains CatBoost MultiQuantile + LightGBM Quantile + Chronos-2 under CPCV(10, 2) with DSR ≥ 0.95, registers shadow challengers via `POST /v1/quant/models`, and immediately calls `runtime.unassign()`.

4. **Optional M3 Max Local Accelerator (`scripts/quant/m3max-worker.py`)**
   - Inspects local MLX / ONNX / DuckDB / Chronos-2 capabilities and enforces entity/date masking for parametric look-ahead hygiene.

## API Routes

- `GET /v1/quant/status?symbol=SPY` — Health, paper account risk, HMM regime, conformal coverage, Normal-Hedge expert weights, covariate drift, models, and drift events.
- `GET /v1/quant/forecast?symbol=SPY` — Live multi-horizon (`1d`, `1w`, `1m`) quantile distributions, HAR-RV-J, Hawkes intensity, and 1DTE structure evaluation.
- `GET /v1/quant/options?symbol=SPY&limit=30` — Paper 1DTE options ledger.
- `POST /v1/quant/tick` (writer) — Ingest 5m bars & option chains, sync Newswire news, run inference, and settle mature forecasts/trades.
- `POST /v1/quant/models` (writer) — Register a Colab-trained shadow challenger (enforces CPCV, DSR ≥ 0.95, calibration, and 1.5× spread stress gates).
- `GET /v1/quant/snapshot?symbol=SPY` (writer) — Export bitemporal point-in-time dataset.
