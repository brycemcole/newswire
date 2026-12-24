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

## Next-day forecast

`backend/src/trading/next-day.ts` gives one number for a stock, SPY or QQQ: the estimated next close, with an 80% range. It is separate from the systems above and places no trades. The app shows it on every US stock and ETF page.

| Input | Effect | Why |
|---|---|---|
| Live, after-hours or pre-market price | Sets the estimate | It already contains the news. For stocks with news, the 08:30 ET price explained 44% of the variance in the next close |
| Typical day (SPY, QQQ) | Shifts the estimate slightly | The middle of every daily move since 1993 or 1999 |
| Every story and 11 live markets (SPY, QQQ) | Shift the estimate by what they have earned | Tested every hour, see below |
| Recent swings, the VIX | Set the range | Fitted on returns over 5, 20 and 60 sessions |
| Earnings news, Fed and jobs days | Widen the range | Moves after earnings news were 2.4 times the size of moves on days with no news |
| Past misses | Widen or narrow the range | Each close outside the range widens the next one a little, each close inside narrows it |

**Learning from stories** (`next-day-learner.ts`). Each finished hour of futures trading becomes a lesson in `next_day_lessons`: the stories and market moves known at its start, and what ES or NQ did next. A story counts from the moment it arrives and its pull halves with each hour of trading. The forecast replays all lessons on read, so a retry cannot count one twice, and a new story moves the estimate on the next request. Stories and markets each start at no weight. They gain it only while their own forecasts, each made before the hour it is judged on, beat assuming no change, and lose it when they stop. After 970 hours stories have 8% of their full effect on SPY and 3% on QQQ, and live markets have none.

**Story impact** (`story-impact.ts`). Every story about a US-listed company, or a market-wide topic, is typed (earnings, deal, rating and so on). Once its session closes, `story_reactions` stores how far the price went from when it landed, from the open, and from 30 minutes after the open. A new story then gets the range that similar ones left at the same point in the day. Before the open it uses the next-day forecast's range, which was more accurate on 1,444 overnight stories (t = 3.9, with the same caveat about fixed coefficients as below). A type is compared with everyday news only once it has 30 past events. Recaps and commentary are typed but not shown, because they follow a move.

### What predicts and what was memorized

An input may move the estimate only if it lowers the average miss on days it was not fitted to. Settings were learned on 2018 to 2021 and chosen on 2022 and 2023, then scored once on 2024 to 2026, using 986 of today's most-traded stocks (so failed companies are missing). SPY and QQQ inputs were then checked on years before 2017, which no fit had used.

| Input | Result on unseen days | Used |
|---|---|---|
| Typical day, SPY and QQQ | Learned from earlier days only, it cut the miss by 0.37% on 7,281 SPY days (t = 3.9) and 0.61% on 5,739 QQQ days (t = 4.3). It lost in 2022 and 2023 | Yes |
| Range from swings and the VIX | 78% of stock closes and 79% of SPY and QQQ closes landed inside in 2024 to 2026. Its score beat a plain 20-day range by 3% (t = 12.8) | Yes |
| 12 other markets | Weights fitted on 2017 to 2026 raised the miss by 0.07% on 2004 to 2017, which they had never seen | No, saved only |
| Fading after-hours and pre-market moves in stocks | After hours t = 0.5, pre-market worse | No |
| Stock direction from 19 price patterns, the evening before | No better than no change in 2022 and 2023, 0.01% better in 2024 to 2026 | No |
| Stock direction once the opening gap is known | Real but tiny: the miss went from 1.619% to 1.618% (t = 2.1) | No, too small to matter |
| Ranges from 8 years of data, more inputs or decision trees | Slightly worse than the current recipe in 2022 and 2023 | No |

### Tested results

Oct 14 to Dec 22, 2026, replayed with the shipped code at eight times of day. Learning, prices and stories use only what was known at each moment. The fixed coefficients were fitted on history that includes these weeks, so new days may do slightly worse.

| | Average miss | Assuming no change | Closes inside the 80% range |
|---|---|---|---|
| SPY, 19:50 the night before | 1.08% | 1.09% | 73% |
| SPY, 09:25 | 0.82% | 0.83% | 80% |
| QQQ, 19:50 the night before | 1.75% | 1.75% | 73% |
| QQQ, 09:25 | 1.20% | 1.20% | 78% |
| 20 large stocks, 08:30 | 1.91% | 1.91% | 84% |

- Over 1,751 days since 2020, each scored by a model fitted only on earlier days and using closing prices only, 80% of SPY and QQQ closes landed inside the range (71% on Fed days).
- Over ten weeks the estimate is level with assuming no change. The range is the useful part.
- Hourly learning has not proven itself. At full weight, stories cut the hourly error by 0.2% for SPY and 0.03% for QQQ, which is within chance.
- Training harder on recent days makes it worse. A model fitted to the last 5 days can match those days exactly, then misses the next close by 38% more than assuming no change. Memories from 1 day to all history, at 10 to 1,000 times the current strength, all did worse on unseen closes.
- Moving the range faster after a miss did not improve it.
- Story impact: 79% of 5,259 past moves landed inside its range over 35 days. The type of event predicts the size of a move. It does not predict the direction: similar past stories pointed the right way 51% of the time.
- After earnings, the first 30 minutes of after-hours trading pointed the same way as the next close 69% of the time (135 reports). The first 30 minutes after the open said little about the rest of the day (54%).
- Not used because they did not help: AI up or down readings of headlines against index moves, chasing the last miss, and event types in the overnight stock range.

### Running it

`scripts/trading/next-day.mjs` saves forecasts at 19:50 and 08:30 ET (`newswire-next-day.timer`) and scores them once the close arrives. A saved forecast is never overwritten, and one whose price history was changed by a split is voided. The scorecard is not judgeable before 30 sessions. With `--learn` it saves new lessons and story reactions (`newswire-next-day-learn.timer`, every five minutes). The first runs backfill about 60 days, 40 stocks at a time.

Coefficients live in `next-day-model.ts`, which `fit.py` writes. The story-matching rules in `story-text.ts` and `fit.py` must stay the same.

```sh
python3 scripts/next-day/export.py ~/.local/share/newswire-server/newswire.sqlite | gzip > stories.jsonl.gz   # on the Mini, read-only
uv run scripts/next-day/fit.py --stories stories.jsonl.gz --cache .build-next-day/cache --write
```

- `GET /v1/trading/next-day?symbol=NVDA`: the forecast. `status` is `partial` when an input is stale or missing or earnings are due before the close, and `unavailable` when there is no completed close or current price.
- `GET /v1/trading/next-day/scorecard`: how saved forecasts did.
- `GET /v1/trading/story-impact?story=ID` or `?symbol=NVDA`: how far the stock could still move, and how similar stories turned out. With a symbol, it judges the most important event since the last close and returns 404 when there is none.
- `POST /v1/trading/next-day/run` (writer): save and score now. It saves nothing during the session.
- `POST /v1/trading/next-day/learn` (writer): learn from finished hours and closed sessions now.
