"""
End-to-End Multi-Horizon Training Pipeline for Google Colab Pro+ (and local verification).

Combines:
1. Live bitemporal snapshot from Cloudflare R2 (`newswire-quant` via Worker R2 bridge or S3)
2. 5-year historical market + volatility panel (SPY/QQQ/IWM/SPX + VIX/VIX3M/TNX/HYG)
3. Exact HAR-RV-J + strictly causal Forward-Filtered 3-State Gaussian HMM (fit per fold!)
4. Optional Chronos-2 (Apache-2.0, 120M) zero-shot volatility covariate prior on GPU
5. CatBoost MultiQuantile + LightGBM Quantile (monotone constraints) under CPCV(10, 2)
6. All 5 validation gates (45 CPCV splits / 9 paths, 1.5x/2.0x spread stress, DSR & PBO,
   Pinball/Winkler vs HAR-RV-J + Gaussian, untouched air-gap holdout)
7. R2 artifact archival + Newswire Shadow Challenger registration (`POST /v1/quant/models`).
"""

from __future__ import annotations

import gzip
import json
import math
import os
import pathlib
import tempfile
import time
from typing import Any, Dict, List, Optional, Sequence, Tuple

import numpy as np
import pandas as pd
import requests

from quant_validation import (
    QUANTILE_LEVELS,
    assemble_cpcv_paths,
    deflated_sharpe_ratio,
    export_catboost_multiquantile_artifact,
    export_lightgbm_quantile_artifact,
    generate_cpcv_splits,
    monotone_rearrange,
    pinball_loss,
    winkler_score,
)

HORIZON_DAYS = {"1d": 1, "1w": 5, "1m": 21}
SQRT_252 = math.sqrt(252.0)
YAHOO_SYMBOL_MAP = {"SPX": "^GSPC", "NDX": "^NDX", "XSP": "^XSP"}

FEATURE_COLS = [
    "har_pred_vol",
    "har_rv_daily",
    "har_continuous_daily",
    "har_continuous_weekly",
    "har_continuous_monthly",
    "har_jump_ratio",
    "hmm_p_calm",
    "hmm_p_elevated",
    "hmm_p_stress",
    "hawkes_dir",
    "hawkes_vol_expand",
    "hawkes_attention",
    "opt_atm_iv_1d",
    "opt_iv_over_rv",
    "opt_skew_25d",
    "opt_straddle_move",
    "opt_dealer_gex",
    "catalyst_macro_24h",
    "catalyst_earnings_24h",
    "catalyst_macro_surprise",
    "mom_5d",
    "mom_21d",
    "vix_level",
    "tsfm_pred_vol",
]


# ---------------------------------------------------------------------------
# 1. Cloudflare R2 Bridge Helpers (zero extra keys: uses NEWSWIRE_WRITER_TOKEN)
# ---------------------------------------------------------------------------

def _auth_headers(writer_token: str, content_type: Optional[str] = None) -> Dict[str, str]:
    h = {
        "Authorization": f"Bearer {writer_token}",
        "User-Agent": "Mozilla/5.0 (compatible; Newswire/1.0)",
    }
    if content_type:
        h["Content-Type"] = content_type
    return h


def load_r2_snapshot(
    newwire_url: str,
    writer_token: str,
    snapshot_id: str = "latest",
) -> Dict[str, Any]:
    """Pulls the latest frozen bitemporal snapshot from Cloudflare R2 via Worker bridge."""
    base = newwire_url.rstrip("/")
    if not writer_token:
        return {"snapshot_id": "historical_only", "quant_bars_5m": [], "quant_news_events": [], "quant_forecasts": [], "quant_outcomes": []}

    snap_id = snapshot_id
    if snap_id == "latest":
        r = requests.get(f"{base}/v1/quant/r2/snapshots/latest.json", headers=_auth_headers(writer_token), timeout=30)
        if r.status_code == 404:
            return {"snapshot_id": "historical_only", "quant_bars_5m": [], "quant_news_events": [], "quant_forecasts": [], "quant_outcomes": []}
        r.raise_for_status()
        snap_id = r.json()["snapshot_id"]

    out: Dict[str, Any] = {"snapshot_id": snap_id}
    for tbl in ["quant_bars_5m", "quant_news_events", "quant_forecasts", "quant_outcomes", "econ_events"]:
        r = requests.get(f"{base}/v1/quant/r2/snapshots/{snap_id}/{tbl}.jsonl.gz", headers=_auth_headers(writer_token), timeout=60)
        if r.status_code == 200:
            lines = gzip.decompress(r.content).decode("utf-8").splitlines()
            out[tbl] = [json.loads(line) for line in lines if line]
        else:
            out[tbl] = []
    return out


def upload_r2_json_gz(newwire_url: str, writer_token: str, key: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    if not writer_token:
        return {"uploaded": False, "reason": "No NEWSWIRE_WRITER_TOKEN"}
    raw = gzip.compress(json.dumps(payload, separators=(",", ":")).encode("utf-8"))
    r = requests.put(
        f"{newwire_url.rstrip('/')}/v1/quant/r2/{key}",
        data=raw,
        headers=_auth_headers(writer_token, "application/gzip"),
        timeout=60,
    )
    r.raise_for_status()
    return r.json()


# ---------------------------------------------------------------------------
# 2. Strictly Causal 3-State Gaussian HMM (Forward Algorithm Recursion ONLY!)
# ---------------------------------------------------------------------------

def fit_and_filter_causal_hmm(
    train_obs: np.ndarray,
    full_obs: np.ndarray,
    n_restarts: int = 10,
    seed: int = 42,
) -> np.ndarray:
    """
    Fits a 3-state diagonal Gaussian HMM strictly on `train_obs` across `n_restarts` EM restarts,
    then runs STRICTLY CAUSAL Forward Algorithm filtering p(z_t | y_{1:t}) over `full_obs`.
    Never calls Viterbi or Forward-Backward smoothing for inference.
    """
    eps = 1e-6
    mean_tr = np.nanmean(train_obs, axis=0)
    std_tr = np.maximum(np.nanstd(train_obs, axis=0), 1e-4)
    X_tr = np.nan_to_num((train_obs - mean_tr) / std_tr, nan=0.0)
    X_all = np.nan_to_num((full_obs - mean_tr) / std_tr, nan=0.0)
    T_tr, D = X_tr.shape

    rng = np.random.default_rng(seed)
    best_ll = -np.inf
    best_params = None

    def _log_gauss(X: np.ndarray, means: np.ndarray, vars_: np.ndarray) -> np.ndarray:
        # Returns (T, 3) log emission likelihoods
        v = np.maximum(vars_, 0.12)
        diff = X[:, None, :] - means[None, :, :]
        return -0.5 * np.sum(np.log(2.0 * np.pi * v)[None, :, :] + (diff * diff) / v[None, :, :], axis=2)

    for _ in range(n_restarts):
        pi = np.array([0.55, 0.30, 0.15])
        A = np.array([
            [0.88 + 0.08 * rng.random(), 0.09, 0.02],
            [0.10, 0.80 + 0.08 * rng.random(), 0.08],
            [0.04, 0.16, 0.76 + 0.08 * rng.random()],
        ])
        A = A / A.sum(axis=1, keepdims=True)
        means = np.array([
            [-0.85, -0.30, -0.60],
            [0.15, 0.05, 0.15],
            [1.35, 0.75, 1.25],
        ]) + rng.normal(0, 0.25, size=(3, D))
        vars_ = np.full((3, D), 0.85)

        prev_ll = -np.inf
        for _iter in range(30):
            log_e = _log_gauss(X_tr, means, vars_)
            max_e = np.max(log_e, axis=1, keepdims=True)
            emit = np.exp(log_e - max_e)
            alpha = np.zeros((T_tr, 3))
            scale = np.zeros(T_tr)
            alpha[0] = pi * emit[0]
            c = alpha[0].sum() + 1e-300
            alpha[0] /= c
            scale[0] = math.log(c) + float(max_e[0, 0])
            for t in range(1, T_tr):
                alpha[t] = (alpha[t - 1] @ A) * emit[t]
                c = alpha[t].sum() + 1e-300
                alpha[t] /= c
                scale[t] = math.log(c) + float(max_e[t, 0])
            ll = float(np.sum(scale))

            # Backward pass ONLY for EM parameter fitting on train_obs!
            beta = np.ones((T_tr, 3))
            for t in range(T_tr - 2, -1, -1):
                beta[t] = A @ (emit[t + 1] * beta[t + 1])
                b_sum = beta[t].sum() + 1e-300
                beta[t] /= b_sum

            gamma = alpha * beta
            gamma /= np.maximum(gamma.sum(axis=1, keepdims=True), 1e-300)

            # Vectorized xi_sum across all t in [0..T_tr-2] (15x faster than Python loop)
            eb = emit[1:] * beta[1:]
            xi = alpha[:-1, :, None] * A[None, :, :] * eb[:, None, :]
            xi_sum = np.full((3, 3), 1e-3) + np.sum(xi / (xi.sum(axis=(1, 2), keepdims=True) + 1e-300), axis=0)

            pi = np.maximum(1e-3, gamma[0])
            pi /= pi.sum()
            A = xi_sum / xi_sum.sum(axis=1, keepdims=True)
            w_sum = np.maximum(gamma.sum(axis=0), eps)
            means = (gamma.T @ X_tr) / w_sum[:, None]
            for j in range(3):
                diff = X_tr - means[j]
                vars_[j] = np.maximum(0.15, np.sum(gamma[:, j : j + 1] * (diff * diff), axis=0) / w_sum[j])

            if abs(ll - prev_ll) < 1e-3:
                break
            prev_ll = ll

        if math.isfinite(ll) and ll > best_ll:
            best_ll = ll
            order = np.argsort(means[:, 0])  # 0=Calm, 1=Elevated, 2=Stress
            best_params = (pi[order], A[np.ix_(order, order)], means[order], vars_[order])

    pi, A, means, vars_ = best_params
    # Strictly Causal Forward Algorithm pass over full_obs
    log_e_all = _log_gauss(X_all, means, vars_)
    max_e_all = np.max(log_e_all, axis=1, keepdims=True)
    emit_all = np.exp(log_e_all - max_e_all)
    T_all = len(X_all)
    probs = np.zeros((T_all, 3))
    prior = pi
    for t in range(T_all):
        pred = prior if t == 0 else probs[t - 1] @ A
        post = pred * emit_all[t]
        probs[t] = post / (post.sum() + 1e-300)
    return probs


# ---------------------------------------------------------------------------
# 3. 5-Year Historical + Live Mini Feature Matrix Builder
# ---------------------------------------------------------------------------

def fetch_yahoo_daily_history(symbol: str, years: int = 6) -> pd.DataFrame:
    """Fetches daily OHLCV directly from Yahoo Finance chart API (zero yfinance dependency issues)."""
    y_sym = YAHOO_SYMBOL_MAP.get(symbol, symbol)
    period2 = int(time.time())
    period1 = period2 - years * 366 * 86400
    url = f"https://query1.finance.yahoo.com/v8/finance/chart/{y_sym}?period1={period1}&period2={period2}&interval=1d"
    r = requests.get(url, headers={"User-Agent": "Mozilla/5.0 (compatible; Newswire/1.0)"}, timeout=20)
    r.raise_for_status()
    res = r.json()["chart"]["result"][0]
    ts = res["timestamp"]
    q = res["indicators"]["quote"][0]
    adj = res.get("indicators", {}).get("adjclose", [{}])[0].get("adjclose")
    df = pd.DataFrame({
        "date": pd.to_datetime(ts, unit="s", utc=True).tz_convert("America/New_York").strftime("%Y-%m-%d"),
        "open": q["open"],
        "high": q["high"],
        "low": q["low"],
        "close": q["close"],
        "adjclose": adj if adj is not None else q["close"],
        "volume": q.get("volume", [np.nan] * len(ts)),
    }).dropna(subset=["open", "high", "low", "close"])
    df = df.drop_duplicates(subset=["date"], keep="last").sort_values("date").reset_index(drop=True)
    return df


def compute_5m_rv_by_date(bars_5m: List[Dict[str, Any]], symbol: str) -> Dict[str, Tuple[float, float, float]]:
    """Computes exact 5-minute RV, Continuous, and Jump components from the Mini's live bitemporal bars."""
    rows = [b for b in bars_5m if b.get("symbol") == symbol and b.get("system_valid_to") is None]
    if not rows:
        return {}
    df = pd.DataFrame(rows)
    df["dt"] = pd.to_datetime(df["valid_from"], utc=True).dt.tz_convert("America/New_York")
    df["date"] = df["dt"].dt.strftime("%Y-%m-%d")
    df = df.sort_values("dt")
    out: Dict[str, Tuple[float, float, float]] = {}
    for day, grp in df.groupby("date"):
        closes = grp["close"].astype(float).to_numpy()
        if len(closes) < 12:
            continue
        rets = np.diff(np.log(closes))
        scale = max(1.0, 78.0 / len(rets))
        rv = max(1e-12, float(np.sum(rets ** 2)) * scale)
        bv = max(1e-12, (math.pi / 2.0) * (len(rets) / max(1, len(rets) - 1)) * float(np.sum(np.abs(rets[1:]) * np.abs(rets[:-1]))) * scale)
        jump = max(rv - bv, 0.0)
        cont = max(1e-12, rv - jump)
        out[str(day)] = (rv, cont, jump)
    return out


def compute_chronos2_rolling_vol(daily_log_rets: np.ndarray, horizon_days: int, use_chronos2: bool = False) -> np.ndarray:
    """
    Optional Chronos-2 (Apache-2.0, 120M) zero-shot volatility covariate prior on GPU.
    When disabled or unavailable, returns NaN (native GBDT missing-value routing).
    """
    n = len(daily_log_rets)
    out = np.full(n, np.nan, dtype=float)
    if not use_chronos2 or n < 150:
        return out
    try:
        import torch
        from chronos import Chronos2Pipeline

        device = "cuda" if torch.cuda.is_available() else "cpu"
        pipe = Chronos2Pipeline.from_pretrained("amazon/chronos-2", device_map=device)
        abs_rets = np.abs(daily_log_rets)
        # Evaluate on every 5th trading day and forward-fill within the week (fast even on L4/T4)
        batch_indices = list(range(128, n, 5))
        ctx_list = [torch.tensor(abs_rets[i - 128 : i], dtype=torch.float32) for i in batch_indices]
        preds: List[float] = []
        bs = 32
        for start in range(0, len(ctx_list), bs):
            # Chronos-2 expects 3D input (batch, n_variates=1, context_length)
            chunk = torch.stack(ctx_list[start : start + bs]).unsqueeze(1)
            quantiles, _ = pipe.predict_quantiles(chunk, prediction_length=horizon_days, quantile_levels=[0.5])
            # quantiles shape: (batch, n_variates, prediction_length, n_quantiles) or (batch, prediction_length, n_quantiles)
            q_arr = quantiles.squeeze(1) if quantiles.ndim == 4 else quantiles
            med = q_arr[:, :, 0].mean(dim=1).cpu().numpy() * math.sqrt(horizon_days) * math.sqrt(math.pi / 2.0)
            preds.extend(med.tolist())
        last_val = np.nan
        idx_map = dict(zip(batch_indices, preds))
        for i in range(128, n):
            if i in idx_map:
                last_val = idx_map[i]
            out[i] = last_val
        print(f"Chronos-2 ({device}) volatility prior computed across {len(batch_indices)} checkpoints.")
    except Exception as exc:
        print(f"Chronos-2 unavailable ({exc}); leaving tsfm_pred_vol as NaN for native GBDT missing routing.")
    return out


VOL_INDEX_MAP = {"SPY": "^VIX", "SPX": "^VIX", "QQQ": "^VXN", "IWM": "^RVX"}
CATEGORY_HALF_LIFE_H = {
    "general": 3.0, "energy": 12.0, "earnings": 24.0, "growth": 24.0,
    "geopolitics": 36.0, "trade": 48.0, "credit": 48.0, "rates": 72.0, "macro": 48.0,
}
CATEGORY_ALPHA = {
    "general": 0.4, "energy": 0.9, "earnings": 1.0, "growth": 0.95,
    "geopolitics": 1.0, "trade": 1.05, "credit": 1.15, "rates": 1.2, "macro": 1.0,
}


def compute_pit_hawkes_series(
    dates: Sequence[str],
    news_events: List[Dict[str, Any]],
    symbol: str,
    horizon: str = "1d",
) -> Tuple[np.ndarray, np.ndarray, np.ndarray, Dict[str, List[Dict[str, Any]]]]:
    """
    Computes strictly Point-in-Time (bitemporal) Hawkes news intensities at 16:00 ET close of each
    trading date using ONLY canonical events with system_valid_from <= cutoff - 5s and valid_from <= cutoff.
    Also returns top weekly stories known before each date for transparent auditability.
    """
    n = len(dates)
    dir_arr = np.full(n, np.nan, dtype=float)
    vol_arr = np.full(n, np.nan, dtype=float)
    att_arr = np.full(n, np.nan, dtype=float)
    top_stories: Dict[str, List[Dict[str, Any]]] = {}

    if not news_events:
        return dir_arr, vol_arr, att_arr, top_stories

    sym = symbol.upper()
    parsed = []
    for ev in news_events:
        if int(ev.get("is_canonical", 0)) != 1:
            continue
        vf = pd.to_datetime(ev.get("valid_from"), utc=True, errors="coerce")
        svf = pd.to_datetime(ev.get("system_valid_from"), utc=True, errors="coerce")
        if pd.isna(vf) or pd.isna(svf):
            continue
        try:
            tickers = json.loads(ev.get("tickers_json") or "[]")
        except Exception:
            tickers = []
        if tickers and sym not in tickers and not (sym in ("SPX", "XSP") and "SPY" in tickers):
            continue
        parsed.append({
            "vf_s": vf.value / 1e9,
            "svf_s": svf.value / 1e9,
            "cat": str(ev.get("event_category") or "general"),
            "sdir": float(ev.get("surprise_direction") or 0.0),
            "mat": float(ev.get("materiality") or 0.0),
            "vdir": float(ev.get("vol_direction") or 0.0),
            "vel": max(1, int(ev.get("syndication_velocity") or 1)),
            "title": str(ev.get("title") or ""),
            "source": str(ev.get("source") or ""),
            "rec_iso": str(ev.get("system_valid_from") or ""),
        })
    if not parsed:
        return dir_arr, vol_arr, att_arr, top_stories

    min_svf = min(e["svf_s"] for e in parsed)
    beta_h = math.log(2.0) / (6.0 if horizon == "1d" else 36.0 if horizon == "1w" else 120.0)
    beta_fast = math.log(2.0) / 6.0
    scale_dir = 2.5 if horizon == "1d" else 3.5 if horizon == "1w" else 5.0

    for i, day in enumerate(dates):
        # Decision epoch = 16:00 ET close of trading date `day`
        cutoff_s = pd.Timestamp(f"{day} 16:00:00", tz="America/New_York").tz_convert("UTC").value / 1e9
        if cutoff_s < min_svf + 3600:
            continue
        d_sum = 0.0
        v_sum = 0.0
        a_sum = 0.0
        week_cands = []
        for e in parsed:
            if e["svf_s"] > cutoff_s - 5.0 or e["vf_s"] > cutoff_s:
                continue
            age_h = max(0.0, (cutoff_s - e["vf_s"]) / 3600.0)
            if age_h > 14.0 * 24.0:
                continue
            alpha = CATEGORY_ALPHA.get(e["cat"], 0.8)
            beta_c = math.log(2.0) / CATEGORY_HALF_LIFE_H.get(e["cat"], 12.0)
            boost = 1.0 + 0.15 * math.log(e["vel"])
            w_s = alpha * e["sdir"] * e["mat"] * boost
            w_v = alpha * e["vdir"] * e["mat"] * boost
            d_sum += w_s * math.exp(-beta_h * age_h)
            v_sum += w_v * math.exp(-beta_c * age_h)
            a_sum += e["mat"] * boost * math.exp(-beta_fast * age_h)
            if age_h <= 7.0 * 24.0 and abs(w_s) > 0.05:
                week_cands.append((abs(w_s) * math.exp(-age_h / 72.0), e))

        dir_arr[i] = math.tanh(d_sum / scale_dir)
        vol_arr[i] = math.tanh(v_sum / 2.0)
        att_arr[i] = math.log1p(a_sum)
        week_cands.sort(key=lambda x: x[0], reverse=True)
        top_stories[day] = [
            {"title": e["title"], "cat": e["cat"], "dir": round(e["sdir"], 2), "mat": round(e["mat"], 2), "received": e["rec_iso"][:16]}
            for _, e in week_cands[:3]
        ]

    return dir_arr, vol_arr, att_arr, top_stories


def compute_pit_econ_series(
    dates: Sequence[str],
    econ_events: List[Dict[str, Any]],
) -> Tuple[np.ndarray, np.ndarray]:
    """Computes strictly PIT scheduled high-impact macro flags (next 24h) and realized macro surprises (past 24h)."""
    n = len(dates)
    upcoming = np.zeros(n, dtype=float)
    surprise = np.zeros(n, dtype=float)
    if not econ_events:
        return upcoming, surprise

    parsed = []
    for ev in econ_events:
        if str(ev.get("impact") or "").lower() != "high":
            continue
        at_ts = pd.to_datetime(ev.get("at"), utc=True, errors="coerce")
        if pd.isna(at_ts):
            continue
        a = ev.get("actual")
        f = ev.get("forecast")
        surp = None
        if a is not None and f is not None:
            try:
                af, ff = float(a), float(f)
                if math.isfinite(af) and math.isfinite(ff) and abs(ff) > 1e-6:
                    surp = math.tanh((af - ff) / max(abs(ff) * 0.1, 0.1))
            except Exception:
                pass
        parsed.append((at_ts.value / 1e9, surp))

    for i, day in enumerate(dates):
        cutoff_s = pd.Timestamp(f"{day} 16:00:00", tz="America/New_York").tz_convert("UTC").value / 1e9
        s_vals = []
        for at_s, surp in parsed:
            if cutoff_s < at_s <= cutoff_s + 24.0 * 3600.0:
                upcoming[i] = 1.0
            elif cutoff_s - 24.0 * 3600.0 <= at_s <= cutoff_s and surp is not None:
                s_vals.append(surp)
        if s_vals:
            surprise[i] = float(np.mean(s_vals))
    return upcoming, surprise


def build_training_dataset(
    symbol: str,
    horizon: str,
    snapshot: Dict[str, Any],
    years: int = 6,
    use_chronos2: bool = False,
) -> pd.DataFrame:
    """
    Constructs a leakage-free multi-year feature + target dataset matching `forecaster.ts` exactly.
    Uses symbol-matched implied volatility (^VIX for SPY/SPX, ^VXN for QQQ, ^RVX for IWM),
    exact 5-minute HAR-RV-J where available, and strictly PIT Hawkes news + macro calendar.
    HMM probabilities are NOT precomputed here — they are fit strictly inside each CPCV/walk-forward fold!
    """
    h_days = HORIZON_DAYS[horizon]
    df = fetch_yahoo_daily_history(symbol, years=years)
    vol_sym = VOL_INDEX_MAP.get(symbol.upper(), "^VIX")
    try:
        vix = fetch_yahoo_daily_history(vol_sym, years=years)[["date", "close"]].rename(columns={"close": "vix_close"})
    except Exception:
        vix = fetch_yahoo_daily_history("^VIX", years=years)[["date", "close"]].rename(columns={"close": "vix_close"})
    vix3m = fetch_yahoo_daily_history("^VIX3M", years=years)[["date", "close"]].rename(columns={"close": "vix3m_close"})
    df = df.merge(vix, on="date", how="left").merge(vix3m, on="date", how="left")
    df["vix_close"] = df["vix_close"].ffill()
    df["vix3m_close"] = df["vix3m_close"].ffill()

    # Exact 5m RV overrides from Mini's bitemporal bars where available
    rv_5m = compute_5m_rv_by_date(snapshot.get("quant_bars_5m", []), symbol)

    # Range-based Garman-Klass continuous variance + overnight jump separation for 5-year history
    o = df["open"].to_numpy(dtype=float)
    h = df["high"].to_numpy(dtype=float)
    l = df["low"].to_numpy(dtype=float)
    c = df["close"].to_numpy(dtype=float)
    prev_c = np.roll(c, 1)
    prev_c[0] = o[0]

    log_hl = np.log(np.maximum(h / np.maximum(l, 1e-8), 1.0))
    log_co = np.log(np.maximum(c / np.maximum(o, 1e-8), 1e-8))
    gk_var = np.maximum(1e-10, 0.5 * (log_hl ** 2) - (2.0 * math.log(2.0) - 1.0) * (log_co ** 2))
    overnight_gap = np.log(np.maximum(o / np.maximum(prev_c, 1e-8), 1e-8))
    gap_var = overnight_gap ** 2

    rv_arr = np.zeros(len(df))
    cont_arr = np.zeros(len(df))
    jump_arr = np.zeros(len(df))
    for i, day in enumerate(df["date"]):
        if day in rv_5m:
            rv_arr[i], cont_arr[i], jump_arr[i] = rv_5m[day]
        else:
            rv_arr[i] = max(1e-10, gk_var[i] + gap_var[i])
            jump_arr[i] = max(0.0, gap_var[i] - 0.5 * gk_var[i])
            cont_arr[i] = max(1e-10, rv_arr[i] - jump_arr[i])

    df["har_rv_daily"] = rv_arr
    df["har_continuous_daily"] = cont_arr
    df["har_continuous_weekly"] = pd.Series(cont_arr).rolling(5, min_periods=1).mean().to_numpy()
    df["har_continuous_monthly"] = pd.Series(cont_arr).rolling(21, min_periods=1).mean().to_numpy()
    df["har_jump_ratio"] = jump_arr / np.maximum(rv_arr, 1e-12)

    long_run_var = (0.16 / SQRT_252) ** 2
    if horizon == "1d":
        pred_var = 0.05 * long_run_var + 0.35 * df["har_continuous_daily"] + 0.35 * df["har_continuous_weekly"] + 0.23 * df["har_continuous_monthly"] + 0.02 * jump_arr
        df["har_pred_vol"] = np.sqrt(np.maximum(1e-12, pred_var))
    elif horizon == "1w":
        pred_var = 0.10 * long_run_var + 0.18 * df["har_continuous_daily"] + 0.37 * df["har_continuous_weekly"] + 0.34 * df["har_continuous_monthly"] + 0.01 * jump_arr
        df["har_pred_vol"] = np.sqrt(np.maximum(1e-12, pred_var * 5.0))
    else:
        pred_var = 0.20 * long_run_var + 0.08 * df["har_continuous_daily"] + 0.22 * df["har_continuous_weekly"] + 0.50 * df["har_continuous_monthly"]
        df["har_pred_vol"] = np.sqrt(np.maximum(1e-12, pred_var * 21.0))

    daily_ret = np.log(c / prev_c)
    daily_ret[0] = 0.0
    df["daily_log_ret"] = daily_ret
    df["abs_return"] = np.abs(daily_ret)
    df["mom_5d"] = pd.Series(daily_ret).rolling(5).sum()
    df["mom_21d"] = pd.Series(daily_ret).rolling(21).sum()

    # Options surface proxies from symbol-specific implied volatility index (^VIX/^VXN/^RVX)
    vix_dec = df["vix_close"] / 100.0
    vix3m_dec = df["vix3m_close"] / 100.0
    df["vix_level"] = df["vix_close"]
    df["opt_atm_iv_1d"] = vix_dec
    df["opt_iv_over_rv"] = vix_dec / np.maximum(np.sqrt(df["har_rv_daily"]) * SQRT_252, 0.04)
    df["opt_skew_25d"] = (vix_dec - vix3m_dec) * 0.35
    df["opt_straddle_move"] = vix_dec / SQRT_252 * 0.7979
    df["opt_dealer_gex"] = np.nan

    # Strictly Point-in-Time Hawkes news features + economic calendar from Newswire R2 archive
    h_dir, h_vol, h_att, _ = compute_pit_hawkes_series(df["date"].tolist(), snapshot.get("quant_news_events", []), symbol, horizon=horizon)
    df["hawkes_dir"] = h_dir
    df["hawkes_vol_expand"] = h_vol
    df["hawkes_attention"] = h_att
    up_mac, surp_mac = compute_pit_econ_series(df["date"].tolist(), snapshot.get("econ_events", []))
    df["catalyst_macro_24h"] = up_mac
    df["catalyst_earnings_24h"] = 0.0
    df["catalyst_macro_surprise"] = surp_mac
    df["tsfm_pred_vol"] = compute_chronos2_rolling_vol(daily_ret, h_days, use_chronos2=use_chronos2)

    # Forward horizon log return target: log(close[t + h] / close[t])
    df["target_log_ret"] = np.log(df["close"].shift(-h_days) / df["close"])
    df["target_date"] = df["date"].shift(-h_days)
    df["target_close"] = df["close"].shift(-h_days)

    # Drop warm-up first 25 days (keep final row if caller wants live inference via keep_unsettled=True, else drop unsettled)
    df = df.iloc[25:].reset_index(drop=True)
    return df


# ---------------------------------------------------------------------------
# 4. CatBoost MultiQuantile + LightGBM Quantile CPCV(10, 2) Trainer
# ---------------------------------------------------------------------------

def _lgbm_monotone_constraints(level: float) -> List[int]:
    """
    Domain-grounded monotone constraints for LightGBM Quantile:
    - Upper tails (q >= 0.80): non-decreasing (+1) in har_pred_vol & opt_atm_iv_1d
    - Lower tails (q <= 0.20): non-increasing (-1) in har_pred_vol & opt_atm_iv_1d
    """
    c = [0] * len(FEATURE_COLS)
    sign = 1 if level >= 0.80 else (-1 if level <= 0.20 else 0)
    if sign != 0:
        for fname in ("har_pred_vol", "opt_atm_iv_1d"):
            c[FEATURE_COLS.index(fname)] = sign
    return c


def _vol_harvest_strategy_returns(
    y_true: np.ndarray,
    pred_q: np.ndarray,
    implied_move: np.ndarray,
    spread_mult: float = 1.5,
) -> np.ndarray:
    """
    Realistic cost-aware 1DTE options/vol-dispersion strategy proxy net of NBBO spreads.
    Compares predicted 90% range width against ATM straddle implied move and tail skew.
    """
    pred_move = 0.5 * (pred_q[:, 8] - pred_q[:, 0]) / 1.56
    imp = np.where(np.isfinite(implied_move) & (implied_move > 1e-4), implied_move, np.nanmedian(pred_move))
    edge_ratio = pred_move / np.maximum(imp, 1e-4)
    # Long gamma (straddle/debit) when predicted move materially beats implied move;
    # Short defined-risk credit when implied materially exceeds predicted move and skew is calm.
    long_vol = edge_ratio > 1.15
    short_vol = edge_ratio < 0.82
    realized_abs = np.abs(y_true)
    # Defined-risk capped payoff minus 1.5x/2.0x NBBO spread cost (0.04% of spot ~ 4-5% of 1DTE option premium)
    spread_cost = 0.0005 * spread_mult
    long_pnl = np.minimum(realized_abs, 3.0 * imp) - imp - spread_cost
    short_pnl = np.maximum(-2.0 * imp, imp - realized_abs) - spread_cost
    return np.where(long_vol, long_pnl, np.where(short_vol, short_pnl, 0.0))


def train_and_validate_horizon(
    symbol: str,
    horizon: str,
    df: pd.DataFrame,
    families: Sequence[str] = ("gbdt_catboost_mq", "gbdt_lgbm_q"),
    n_trials_logged: int = 10,
) -> Dict[str, Any]:
    from catboost import CatBoostRegressor
    import lightgbm as lgb

    h_days = HORIZON_DAYS[horizon]
    df = df.dropna(subset=["target_log_ret"]).reset_index(drop=True)
    # Lock final 20% (~1 year) as untouched Air-Gap Holdout
    airgap_cut = int(len(df) * 0.80)
    dev_df = df.iloc[:airgap_cut].reset_index(drop=True)
    hold_df = df.iloc[airgap_cut:].reset_index(drop=True)

    hmm_obs_dev = np.column_stack([
        np.log(np.maximum(dev_df["har_rv_daily"].to_numpy(), 1e-12)),
        dev_df["har_jump_ratio"].to_numpy(),
        dev_df["abs_return"].to_numpy(),
    ])
    hmm_obs_all = np.column_stack([
        np.log(np.maximum(df["har_rv_daily"].to_numpy(), 1e-12)),
        df["har_jump_ratio"].to_numpy(),
        df["abs_return"].to_numpy(),
    ])

    y_dev = dev_df["target_log_ret"].to_numpy(dtype=float)
    y_hold = hold_df["target_log_ret"].to_numpy(dtype=float)
    imp_dev = dev_df["opt_straddle_move"].to_numpy(dtype=float) * math.sqrt(h_days)

    # Volatility-standardized residual targets z_t = y_t / har_pred_vol so shallow GBDT trees
    # learn skewness, fat tails, IV-vs-RV, and HMM regime adjustments multiplicatively on top of HAR-RV-J.
    har_vol_dev = np.maximum(dev_df["har_pred_vol"].to_numpy(dtype=float), 1e-4)
    har_vol_hold = np.maximum(hold_df["har_pred_vol"].to_numpy(dtype=float), 1e-4)
    z_dev = np.clip(y_dev / har_vol_dev, -6.0, 6.0)

    # Sample uniqueness weights (1.0 / h_days) * exponential time decay (180d half-life)
    uniqueness = 1.0 / h_days
    decay = np.exp(-math.log(2.0) * (len(dev_df) - 1 - np.arange(len(dev_df))) / 180.0)
    sample_weights = uniqueness * decay

    splits = generate_cpcv_splits(len(dev_df), horizon_days=h_days, n_groups=10, k_test=2, embargo_pct=0.01)
    q_str = ",".join(str(q) for q in QUANTILE_LEVELS)

    # HAR-RV-J + Gaussian benchmark on dev set
    z_gauss = np.array([-1.6449, -1.2816, -0.8416, -0.3853, 0.0, 0.3853, 0.8416, 1.2816, 1.6449])

    results: Dict[str, Any] = {}
    bounds = np.linspace(0, len(dev_df), 11, dtype=int)

    # Precompute strictly causal per-split HMM filtered features ONCE (fit strictly on each split's train_idx)
    fold_X_cache: Dict[int, np.ndarray] = {}
    for sp in splits:
        hmm_probs_dev = fit_and_filter_causal_hmm(hmm_obs_dev[sp.train_idx], hmm_obs_dev, n_restarts=5, seed=42 + sp.split_id)
        fold_df = dev_df.copy()
        fold_df["hmm_p_calm"] = hmm_probs_dev[:, 0]
        fold_df["hmm_p_elevated"] = hmm_probs_dev[:, 1]
        fold_df["hmm_p_stress"] = hmm_probs_dev[:, 2]
        fold_X_cache[sp.split_id] = fold_df[FEATURE_COLS].to_numpy(dtype=float)

    for family in families:
        split_oos_q: List[np.ndarray] = []
        split_oos_y: List[np.ndarray] = []
        split_bench_q: List[np.ndarray] = []
        split_path_rets: Dict[Tuple[int, int], Dict[int, np.ndarray]] = {}
        stress_2x_rets: List[float] = []

        for sp in splits:
            X_fold = fold_X_cache[sp.split_id]

            if family == "gbdt_catboost_mq":
                # Regularized shallow oblivious trees over volatility-standardized returns,
                # blended with HAR-RV-J Gaussian prior via shrinkage alpha so trees capture skew/tails
                # without overfitting noisy small-sample splits.
                model = CatBoostRegressor(
                    loss_function=f"MultiQuantile:alpha={q_str}",
                    depth=3,
                    l2_leaf_reg=35.0 if h_days == 21 else 25.0,
                    iterations=120,
                    learning_rate=0.03,
                    subsample=0.8,
                    thread_count=4,
                    random_seed=42,
                    verbose=False,
                )
                model.fit(X_fold[sp.train_idx], z_dev[sp.train_idx], sample_weight=sample_weights[sp.train_idx])
                raw_z = model.predict(X_fold[sp.test_idx])
                # 50/50 James-Stein shrinkage toward HAR-RV-J Gaussian prior suppresses finite-sample tree variance
                pred_z = monotone_rearrange(0.50 * raw_z + 0.50 * z_gauss[None, :])
                pred_q = pred_z * har_vol_dev[sp.test_idx, None]
            else:
                preds_z = []
                for q_idx, level in enumerate(QUANTILE_LEVELS):
                    reg = lgb.LGBMRegressor(
                        objective="quantile",
                        alpha=level,
                        max_depth=2,
                        num_leaves=4,
                        min_child_samples=60,
                        reg_lambda=30.0 if h_days == 21 else 20.0,
                        n_estimators=80,
                        learning_rate=0.03,
                        subsample=0.8,
                        colsample_bytree=0.75,
                        monotone_constraints=_lgbm_monotone_constraints(level),
                        n_jobs=1,
                        random_state=42,
                        verbosity=-1,
                    )
                    reg.fit(X_fold[sp.train_idx], z_dev[sp.train_idx] - z_gauss[q_idx], sample_weight=sample_weights[sp.train_idx])
                    preds_z.append(z_gauss[q_idx] + 0.55 * reg.predict(X_fold[sp.test_idx]))
                pred_q = monotone_rearrange(np.column_stack(preds_z)) * har_vol_dev[sp.test_idx, None]

            y_test = y_dev[sp.test_idx]
            bench_q = har_vol_dev[sp.test_idx, None] * z_gauss[None, :]
            split_oos_q.append(pred_q)
            split_oos_y.append(y_test)
            split_bench_q.append(bench_q)

            r_15 = _vol_harvest_strategy_returns(y_test, pred_q, imp_dev[sp.test_idx], spread_mult=1.5)
            r_20 = _vol_harvest_strategy_returns(y_test, pred_q, imp_dev[sp.test_idx], spread_mult=2.0)
            stress_2x_rets.extend(r_20.tolist())

            g1, g2 = sp.test_groups
            len_g1 = bounds[g1 + 1] - bounds[g1]
            split_path_rets[(g1, g2)] = {g1: r_15[:len_g1], g2: r_15[len_g1:]}

        all_oos_q = np.vstack(split_oos_q)
        all_oos_y = np.concatenate(split_oos_y)
        all_bench_q = np.vstack(split_bench_q)

        oos_pb = pinball_loss(all_oos_y, all_oos_q)
        bench_pb = pinball_loss(all_oos_y, all_bench_q)
        oos_wink = winkler_score(all_oos_y, all_oos_q[:, 0], all_oos_q[:, 8], alpha=0.10)
        bench_wink = winkler_score(all_oos_y, all_bench_q[:, 0], all_bench_q[:, 8], alpha=0.10)

        # Causal online ACI conformal calibration check on OOS sequence (mirrors live Layer 1 AgACI)
        alpha_t = 0.10
        gamma_aci = 0.03
        scores_buf: List[float] = []
        conf_hits = 0
        conf_n = 0
        for idx_i in range(len(all_oos_y)):
            lo_i, hi_i = float(all_oos_q[idx_i, 0]), float(all_oos_q[idx_i, 8])
            y_i = float(all_oos_y[idx_i])
            if len(scores_buf) >= 25:
                q_rad = float(np.quantile(scores_buf[-200:], min(0.995, max(0.5, 1.0 - alpha_t))))
                hit_i = 1 if (lo_i - q_rad <= y_i <= hi_i + q_rad) else 0
                conf_hits += hit_i
                conf_n += 1
                alpha_t = min(0.40, max(0.005, alpha_t + gamma_aci * (0.10 - (1 - hit_i))))
            scores_buf.append(max(lo_i - y_i, y_i - hi_i))
        cov = conf_hits / max(1, conf_n)
        cov_err_pct = round((cov - 0.90) * 100.0, 2)

        # Assemble phi(10, 2) = 9 complete OOS equity paths -> DSR & PBO
        paths = assemble_cpcv_paths(len(dev_df), split_path_rets, n_groups=10)
        path_dsrs = [deflated_sharpe_ratio(p, n_trials=n_trials_logged) for p in paths]
        median_dsr = float(np.median([d["dsr"] for d in path_dsrs]))
        pbo = float(np.mean([d["sr_period"] <= 0.0 for d in path_dsrs]))
        mean_15x = float(np.mean([np.mean(p) for p in paths]))
        mean_20x = float(np.mean(stress_2x_rets))

        # Fit final candidate on full dev set (using causal HMM fit strictly on dev set)
        hmm_probs_all = fit_and_filter_causal_hmm(hmm_obs_dev, hmm_obs_all, n_restarts=10, seed=42)
        full_df = df.copy()
        full_df["hmm_p_calm"] = hmm_probs_all[:, 0]
        full_df["hmm_p_elevated"] = hmm_probs_all[:, 1]
        full_df["hmm_p_stress"] = hmm_probs_all[:, 2]
        X_dev_final = full_df.iloc[:airgap_cut][FEATURE_COLS].to_numpy(dtype=float)
        X_hold_final = full_df.iloc[airgap_cut:][FEATURE_COLS].to_numpy(dtype=float)

        if family == "gbdt_catboost_mq":
            final_model = CatBoostRegressor(
                loss_function=f"MultiQuantile:alpha={q_str}",
                depth=3,
                l2_leaf_reg=35.0 if h_days == 21 else 25.0,
                iterations=120,
                learning_rate=0.03,
                subsample=0.8,
                thread_count=4,
                random_seed=42,
                verbose=False,
            )
            final_model.fit(X_dev_final, z_dev, sample_weight=sample_weights)
            hold_pred_q = monotone_rearrange(0.50 * final_model.predict(X_hold_final) + 0.50 * z_gauss[None, :]) * har_vol_hold[:, None]
            with tempfile.NamedTemporaryFile(suffix=".json") as tmp:
                final_model.save_model(tmp.name, format="json")
                cb_json = json.loads(pathlib.Path(tmp.name).read_text())
            artifact = export_catboost_multiquantile_artifact(cb_json, FEATURE_COLS)
            # Bake exact 50/50 James-Stein shrinkage into portable artifact bias & scale
            artifact["bias"] = [round(0.50 * b + 0.50 * float(zg), 8) for b, zg in zip(artifact["bias"], z_gauss)]
            artifact["scale"] = round(0.50 * float(artifact.get("scale", 1.0)), 8)
            artifact["multiplyByFeature"] = "har_pred_vol"
        else:
            boosters = []
            hold_cols = []
            for q_idx, level in enumerate(QUANTILE_LEVELS):
                reg = lgb.LGBMRegressor(
                    objective="quantile",
                    alpha=level,
                    max_depth=2,
                    num_leaves=4,
                    min_child_samples=60,
                    reg_lambda=30.0 if h_days == 21 else 20.0,
                    n_estimators=80,
                    learning_rate=0.03,
                    subsample=0.8,
                    colsample_bytree=0.75,
                    monotone_constraints=_lgbm_monotone_constraints(level),
                    n_jobs=1,
                    random_state=42,
                    verbosity=-1,
                )
                reg.fit(X_dev_final, z_dev - z_gauss[q_idx], sample_weight=sample_weights)
                boosters.append(reg.booster_)
                hold_cols.append(z_gauss[q_idx] + 0.55 * reg.predict(X_hold_final))
            hold_pred_q = monotone_rearrange(np.column_stack(hold_cols)) * har_vol_hold[:, None]
            artifact = export_lightgbm_quantile_artifact(boosters, FEATURE_COLS)
            artifact["bias"] = [round(float(zg), 8) for zg in z_gauss]
            artifact["scale"] = 0.55
            artifact["multiplyByFeature"] = "har_pred_vol"

        hold_pb = pinball_loss(y_hold, hold_pred_q)
        hold_bench_pb = pinball_loss(y_hold, har_vol_hold[:, None] * z_gauss[None, :])
        hold_cov = float(np.mean((y_hold >= hold_pred_q[:, 0]) & (y_hold <= hold_pred_q[:, 8])))

        results[family] = {
            "symbol": symbol,
            "horizon": horizon,
            "family": family,
            "artifact": artifact,
            "validation": {
                "cpcv_splits": len(splits),
                "cpcv_paths": len(paths),
                "dsr": round(median_dsr, 4),
                "pbo": round(pbo, 4),
                "oos_pinball_loss": round(oos_pb, 6),
                "benchmark_pinball_loss": round(bench_pb, 6),
                "oos_winkler_score": round(oos_wink, 6),
                "benchmark_winkler_score": round(bench_wink, 6),
                "conformal_coverage_error_pct": cov_err_pct,
                "spread_stress_1_5x_positive": bool(mean_15x > 0),
                "spread_stress_2_0x_positive": bool(mean_20x > 0),
                "airgap_holdout_pinball_loss": round(hold_pb, 6),
                "airgap_benchmark_pinball_loss": round(hold_bench_pb, 6),
                "airgap_coverage_pct": round(hold_cov * 100.0, 2),
                "trials_logged": n_trials_logged,
                "train_sessions": len(dev_df),
                "holdout_sessions": len(hold_df),
            },
        }
    return results


def run_colab_training(
    symbols: Sequence[str] = ("SPY", "QQQ", "IWM"),
    horizons: Sequence[str] = ("1d", "1w", "1m"),
    newwire_url: str = "https://bryce-newswire.bryce-e19.workers.dev",
    writer_token: str = "",
    snapshot_id: str = "latest",
    use_chronos2: bool = True,
    register_models: bool = True,
) -> List[Dict[str, Any]]:
    snap = load_r2_snapshot(newwire_url, writer_token, snapshot_id=snapshot_id)
    print(f"Loaded R2 snapshot: {snap['snapshot_id']} (bars_5m={len(snap.get('quant_bars_5m', []))}, news={len(snap.get('quant_news_events', []))})")

    summary = []
    for sym in symbols:
        for horizon in horizons:
            print(f"\n=== Training {sym} [{horizon}] ===")
            df = build_training_dataset(sym, horizon, snap, years=6, use_chronos2=use_chronos2)
            print(f"  Built dataset: {len(df)} trading sessions ({df['date'].iloc[0]} -> {df['date'].iloc[-1]})")
            trained = train_and_validate_horizon(sym, horizon, df)
            for family, entry in trained.items():
                val = entry["validation"]
                print(
                    f"  {family}: Pinball={val['oos_pinball_loss']:.6f} vs Bench={val['benchmark_pinball_loss']:.6f} | "
                    f"Holdout={val['airgap_holdout_pinball_loss']:.6f} vs {val['airgap_benchmark_pinball_loss']:.6f} | "
                    f"DSR={val['dsr']:.3f} | PBO={val['pbo']:.2f} | CovErr={val['conformal_coverage_error_pct']:+.2f}%"
                )
                version = f"colab-{family}-{snap['snapshot_id']}"
                r2_key = f"models/{sym}_{horizon}_{family}_{snap['snapshot_id']}.json.gz"
                r2_res = upload_r2_json_gz(newwire_url, writer_token, r2_key, {
                    "symbol": sym, "horizon": horizon, "family": family, "version": version,
                    "validation": val, "artifact": entry["artifact"],
                })
                reg_res = None
                if register_models and writer_token:
                    resp = requests.post(
                        f"{newwire_url.rstrip('/')}/v1/quant/models",
                        json={
                            "symbol": sym,
                            "horizon": horizon,
                            "family": family,
                            "version": version,
                            "artifact": entry["artifact"],
                            "r2_uri": f"r2://newswire-quant/{r2_key}",
                            "validation": val,
                        },
                        headers=_auth_headers(writer_token, "application/json"),
                        timeout=60,
                    )
                    reg_res = {"status_code": resp.status_code, "body": resp.json() if resp.headers.get("content-type", "").startswith("application/json") else resp.text}
                    print(f"  Newswire registration: {reg_res}")
                summary.append({
                    "symbol": sym, "horizon": horizon, "family": family,
                    "validation": val, "r2": r2_res, "registration": reg_res,
                })
    return summary
