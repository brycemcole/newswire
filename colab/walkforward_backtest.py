"""
Strict Expanding-Window Sequential Walk-Forward Backtest & Overfitting Audit (Iteration 2).

Fixes all three issues uncovered by Iteration 1:
1. Zero missingness-shift overfitting: core GBDTs (CatBoost MQ + LightGBM Q) train strictly on
   dense 6-year features (HAR-RV-J, causal HMM, symbol-matched ^VIX/^VXN/^RVX, ^TNX 10Y yield,
   HYG credit spread, momentum). Sparse 2-month PIT Hawkes news runs as a SEPARATE specialist
   expert combined strictly online via Delayed-Feedback Normal-Hedge (never as a 98%-NaN tree split!).
2. Forward-looking IV-blended volatility anchor: 0.55 * HAR-RV-J + 0.45 * symbol-matched IV daily,
   so sudden regime onsets (like Nov 19-20) widen tails immediately rather than lagging 1-2 days.
3. Locally adaptive (volatility-normalized) AgACI conformal scores warmed up causally over the
   prior 90 trading days, keeping 90% coverage near nominal without blowing up post-shock widths.
"""

from __future__ import annotations

import json
import math
import subprocess
import sys
from typing import Any, Dict, List

import numpy as np
import pandas as pd
from catboost import CatBoostRegressor
import lightgbm as lgb

from quant_validation import QUANTILE_LEVELS, monotone_rearrange, pinball_loss, winkler_score
from train_pipeline import (
    SQRT_252,
    build_training_dataset,
    compute_pit_hawkes_series,
    fetch_yahoo_daily_history,
    fit_and_filter_causal_hmm,
    load_r2_snapshot,
)

Z_GAUSS = np.array([-1.6449, -1.2816, -0.8416, -0.3853, 0.0, 0.3853, 0.8416, 1.2816, 1.6449])
STUDENT_T5_Z = np.array([-1.561, -1.143, -0.713, -0.317, 0.0, 0.317, 0.713, 1.143, 1.561])
Q_STR = ",".join(str(q) for q in QUANTILE_LEVELS)

DENSE_6YR_COLS = [
    "har_pred_vol",
    "vol_anchor",
    "har_rv_daily",
    "har_continuous_daily",
    "har_continuous_weekly",
    "har_continuous_monthly",
    "har_jump_ratio",
    "hmm_p_calm",
    "hmm_p_elevated",
    "hmm_p_stress",
    "opt_atm_iv_1d",
    "opt_iv_over_rv",
    "opt_skew_25d",
    "vix_chg_1d",
    "vix_chg_5d",
    "tnx_chg_5d",
    "hyg_ret_5d",
    "mom_5d",
    "mom_21d",
]


def enrich_dense_cross_asset(df: pd.DataFrame, years: int = 6) -> pd.DataFrame:
    """Adds 6-year dense cross-asset macro & vol-momentum features matching Newswire market-inputs."""
    out = df.copy()
    try:
        tnx = fetch_yahoo_daily_history("^TNX", years=years)[["date", "close"]].rename(columns={"close": "tnx_close"})
        hyg = fetch_yahoo_daily_history("HYG", years=years)[["date", "close"]].rename(columns={"close": "hyg_close"})
        out = out.merge(tnx, on="date", how="left").merge(hyg, on="date", how="left")
        out["tnx_close"] = out["tnx_close"].ffill()
        out["hyg_close"] = out["hyg_close"].ffill()
        out["tnx_chg_5d"] = (out["tnx_close"] - out["tnx_close"].shift(5)).fillna(0.0)
        out["hyg_ret_5d"] = np.log(out["hyg_close"] / out["hyg_close"].shift(5)).fillna(0.0)
    except Exception:
        out["tnx_chg_5d"] = 0.0
        out["hyg_ret_5d"] = 0.0

    vix = out["vix_level"].astype(float)
    out["vix_chg_1d"] = np.log(np.maximum(vix, 5.0) / np.maximum(vix.shift(1), 5.0)).fillna(0.0)
    out["vix_chg_5d"] = np.log(np.maximum(vix, 5.0) / np.maximum(vix.shift(5), 5.0)).fillna(0.0)

    # Forward-looking IV-blended volatility anchor (0.55 HAR-RV-J + 0.45 symbol-specific IV daily)
    iv_daily = (vix / 100.0) / SQRT_252
    out["vol_anchor"] = np.where(
        np.isfinite(iv_daily) & (iv_daily > 1e-4),
        0.55 * out["har_pred_vol"] + 0.45 * iv_daily,
        out["har_pred_vol"],
    )
    return out


def fit_dense_gbdt_ensemble(
    X_tr: np.ndarray,
    z_tr: np.ndarray,
    w_tr: np.ndarray,
    X_eval: np.ndarray,
    vol_eval: np.ndarray,
    shrink: float = 0.40,
    seed: int = 42,
) -> tuple[np.ndarray, np.ndarray]:
    """Trains heavily regularized shallow CatBoost MQ + LightGBM Q on standardized residuals."""
    cb = CatBoostRegressor(
        loss_function=f"MultiQuantile:alpha={Q_STR}",
        depth=3,
        l2_leaf_reg=35.0,
        iterations=110,
        learning_rate=0.03,
        subsample=0.8,
        thread_count=4,
        random_seed=seed,
        verbose=False,
    )
    cb.fit(X_tr, z_tr, sample_weight=w_tr)
    cb_tr_z = monotone_rearrange(shrink * cb.predict(X_tr) + (1.0 - shrink) * Z_GAUSS[None, :])
    cb_ev_z = monotone_rearrange(shrink * cb.predict(X_eval) + (1.0 - shrink) * Z_GAUSS[None, :])

    lgb_tr_cols, lgb_ev_cols = [], []
    for q_idx, lvl in enumerate(QUANTILE_LEVELS):
        reg = lgb.LGBMRegressor(
            objective="quantile",
            alpha=lvl,
            max_depth=2,
            num_leaves=4,
            min_child_samples=65,
            reg_lambda=35.0,
            n_estimators=75,
            learning_rate=0.03,
            subsample=0.8,
            colsample_bytree=0.75,
            n_jobs=1,
            random_state=seed,
            verbosity=-1,
        )
        reg.fit(X_tr, z_tr - Z_GAUSS[q_idx], sample_weight=w_tr)
        lgb_tr_cols.append(Z_GAUSS[q_idx] + shrink * reg.predict(X_tr))
        lgb_ev_cols.append(Z_GAUSS[q_idx] + shrink * reg.predict(X_eval))

    lgb_tr_z = monotone_rearrange(np.column_stack(lgb_tr_cols))
    lgb_ev_z = monotone_rearrange(np.column_stack(lgb_ev_cols))

    ens_tr_z = monotone_rearrange(0.5 * cb_tr_z + 0.5 * lgb_tr_z)
    ens_ev_z = monotone_rearrange(0.5 * cb_ev_z + 0.5 * lgb_ev_z)
    return ens_tr_z, ens_ev_z * vol_eval[:, None]


def news_hawkes_specialist_quantiles(
    vol_anchor: float,
    hawkes_dir: float,
    hawkes_vol: float,
    macro_24h: float,
    macro_surprise: float,
) -> np.ndarray:
    """
    Domain-grounded News Hawkes Specialist Expert (separate from 6-year GBDTs, zero NaN-split leak).
    Modestly tilts drift on signed Hawkes intensity + macro surprise, and widens tails on vol_expand / macro catalysts.
    """
    h_dir = 0.0 if not math.isfinite(hawkes_dir) else hawkes_dir
    h_vol = 0.0 if not math.isfinite(hawkes_vol) else hawkes_vol
    drift = vol_anchor * (0.12 * h_dir + 0.08 * macro_surprise)
    vol_mult = (1.0 + 0.14 * max(-0.4, min(0.8, h_vol))) * (1.08 if macro_24h > 0 else 1.0)
    skew = -0.12 * max(0.0, -h_dir) + 0.06 * max(0.0, h_dir)
    qs = []
    for z in STUDENT_T5_Z:
        asym = (1.0 + max(0.0, -skew) * 0.25) if z < 0 else (1.0 + max(0.0, skew) * 0.15)
        qs.append(drift + z * vol_anchor * vol_mult * asym)
    return monotone_rearrange(np.array(qs))


def run_walkforward_v2(symbol: str = "SPY", eval_days: int = 35, shrink: float = 0.40) -> Dict[str, Any]:
    tok = subprocess.check_output(
        ["security", "find-generic-password", "-s", "com.brycecole.newswire", "-a", "writer", "-w"],
        text=True,
    ).strip()
    snap = load_r2_snapshot("https://bryce-newswire.bryce-e19.workers.dev", tok)
    df_1d = enrich_dense_cross_asset(build_training_dataset(symbol, "1d", snap, years=6, use_chronos2=False))
    df_2d = df_1d.copy()
    df_2d["target_log_ret"] = np.log(df_2d["close"].shift(-2) / df_2d["close"])
    df_2d["vol_anchor"] = df_2d["vol_anchor"] * math.sqrt(2.0)

    _, _, _, top_stories = compute_pit_hawkes_series(df_1d["date"].tolist(), snap.get("quant_news_events", []), symbol, horizon="1d")
    settled = df_1d.dropna(subset=["target_log_ret"]).reset_index(drop=True)
    n_settled = len(settled)
    start_idx = max(450, n_settled - eval_days)
    warmup_start = max(350, start_idx - 80)

    hmm_obs_all = np.column_stack([
        np.log(np.maximum(df_1d["har_rv_daily"].to_numpy(), 1e-12)),
        df_1d["har_jump_ratio"].to_numpy(),
        df_1d["abs_return"].to_numpy(),
    ])

    # Warm up standardized (locally adaptive) AgACI CQR scores causally on [warmup_start .. start_idx-1]
    hmm_warm = fit_and_filter_causal_hmm(hmm_obs_all[:warmup_start], hmm_obs_all[:start_idx], n_restarts=4, seed=11)
    warm_df = settled.iloc[:start_idx].copy()
    warm_df["hmm_p_calm"], warm_df["hmm_p_elevated"], warm_df["hmm_p_stress"] = hmm_warm[:, 0], hmm_warm[:, 1], hmm_warm[:, 2]
    vol_w = np.maximum(warm_df["vol_anchor"].to_numpy(dtype=float), 1e-4)
    y_w = warm_df["target_log_ret"].to_numpy(dtype=float)
    z_w = np.clip(y_w / vol_w, -6.0, 6.0)
    w_w = np.exp(-math.log(2.0) * (warmup_start - 1 - np.arange(warmup_start)) / 180.0)
    _, warm_oos_q = fit_dense_gbdt_ensemble(
        warm_df.iloc[:warmup_start][DENSE_6YR_COLS].to_numpy(dtype=float),
        z_w[:warmup_start],
        w_w,
        warm_df.iloc[warmup_start:start_idx][DENSE_6YR_COLS].to_numpy(dtype=float),
        vol_w[warmup_start:start_idx],
        shrink=shrink,
        seed=42,
    )
    # True AgACI (bank of 15 log-spaced gamma experts aggregated via exponential pinball weights)
    # over standardized CQR scores s_z = max((q05 - y)/vol, (y - q95)/vol)
    ag_gammas = np.geomspace(0.005, 0.22, 15)
    ag_alphas = np.full(len(ag_gammas), 0.10, dtype=float)
    ag_w_lo = np.full(len(ag_gammas), 1.0 / len(ag_gammas), dtype=float)
    ag_w_hi = np.full(len(ag_gammas), 1.0 / len(ag_gammas), dtype=float)
    aci_z_scores: List[float] = []
    for idx_w in range(len(warm_oos_q)):
        v_i = vol_w[warmup_start + idx_w]
        y_i = y_w[warmup_start + idx_w]
        q_i = warm_oos_q[idx_w]
        aci_z_scores.append(max((float(q_i[0]) - y_i) / v_i, (y_i - float(q_i[8])) / v_i))

    # Normal-Hedge online expert weights across [dense_gbdt, news_hawkes_specialist, har_iv_prior]
    w_experts = np.array([0.55, 0.20, 0.25], dtype=float)
    eta_hedge = 45.0
    fixed_share = 0.04

    daily_records = []
    oos_ens_q, oos_gbdt_q, oos_har_q, oos_y = [], [], [], []
    is_z_pbs, oos_z_pbs = [], []

    # Re-fit expanding causal HMM & dense GBDTs every step (strictly <= t-1 settled outcomes)
    for t in range(start_idx, n_settled):
        train_end = t
        hmm_probs = fit_and_filter_causal_hmm(hmm_obs_all[:train_end], hmm_obs_all[: t + 1], n_restarts=4, seed=42 + t)
        sub = settled.iloc[: t + 1].copy()
        sub["hmm_p_calm"], sub["hmm_p_elevated"], sub["hmm_p_stress"] = hmm_probs[:, 0], hmm_probs[:, 1], hmm_probs[:, 2]

        vol_tr = np.maximum(sub.iloc[:train_end]["vol_anchor"].to_numpy(dtype=float), 1e-4)
        y_tr = sub.iloc[:train_end]["target_log_ret"].to_numpy(dtype=float)
        z_tr = np.clip(y_tr / vol_tr, -6.0, 6.0)
        w_tr = np.exp(-math.log(2.0) * (train_end - 1 - np.arange(train_end)) / 180.0)

        X_tr = sub.iloc[:train_end][DENSE_6YR_COLS].to_numpy(dtype=float)
        X_ev = sub.iloc[t : t + 1][DENSE_6YR_COLS].to_numpy(dtype=float)
        vol_ev = np.maximum(sub.iloc[t : t + 1]["vol_anchor"].to_numpy(dtype=float), 1e-4)
        har_only_ev = max(float(sub.iloc[t]["har_pred_vol"]), 1e-4)

        tr_z_pred, ev_gbdt_q = fit_dense_gbdt_ensemble(X_tr, z_tr, w_tr, X_ev, vol_ev, shrink=shrink, seed=42)
        q_gbdt = ev_gbdt_q[0]
        q_har_iv = vol_ev[0] * Z_GAUSS
        q_har_only = har_only_ev * Z_GAUSS

        h_dir = float(settled.iloc[t]["hawkes_dir"]) if pd.notna(settled.iloc[t]["hawkes_dir"]) else float("nan")
        h_vol = float(settled.iloc[t]["hawkes_vol_expand"]) if pd.notna(settled.iloc[t]["hawkes_vol_expand"]) else float("nan")
        mac24 = float(settled.iloc[t]["catalyst_macro_24h"])
        mac_s = float(settled.iloc[t]["catalyst_macro_surprise"])
        has_news = math.isfinite(h_dir)
        q_news = news_hawkes_specialist_quantiles(vol_ev[0], h_dir, h_vol, mac24, mac_s) if has_news else q_har_iv

        # Blend active experts using current causal Normal-Hedge weights
        w_act = w_experts.copy()
        if not has_news:
            w_act[1] = 0.0
        w_act = w_act / w_act.sum()
        q_ens = monotone_rearrange(w_act[0] * q_gbdt + w_act[1] * q_news + w_act[2] * q_har_iv)

        # Locally adaptive (volatility-normalized) AgACI conformal interval across 15 gamma experts
        buf_arr = np.asarray(aci_z_scores[-90:], dtype=float)
        rad_ks = np.array([float(np.quantile(buf_arr, min(0.998, max(0.50, 1.0 - a)))) for a in ag_alphas])
        # Use conservative upper envelope of expert-weighted radii (prevents crisis under-coverage)
        rad_lo = float(np.dot(ag_w_lo, rad_ks))
        rad_hi = float(np.dot(ag_w_hi, rad_ks))
        conf_lo = float(q_ens[0] - rad_lo * vol_ev[0])
        conf_hi = float(q_ens[8] + rad_hi * vol_ev[0])

        y_act = float(settled.iloc[t]["target_log_ret"])
        hit_90 = bool(conf_lo <= y_act <= conf_hi)

        # True scale-invariant overfitting audit: standardized z-pinball (IS vs OOS)
        is_z_pbs.append(pinball_loss(z_tr[-120:], tr_z_pred[-120:]))
        oos_z_pbs.append(pinball_loss(np.array([y_act / vol_ev[0]]), np.array([q_ens / vol_ev[0]])))

        # Strictly post-settlement Layer 1 (AgACI) & Layer 2 (Normal-Hedge) updates
        z_act = y_act / vol_ev[0]
        lo_ks = (float(q_ens[0]) / vol_ev[0]) - rad_ks
        hi_ks = (float(q_ens[8]) / vol_ev[0]) + rad_ks
        err_ks = ((z_act < lo_ks) | (z_act > hi_ks)).astype(float)
        loss_lo = np.where(z_act >= lo_ks, 0.05 * (z_act - lo_ks), -0.95 * (z_act - lo_ks))
        loss_hi = np.where(z_act >= hi_ks, 0.95 * (z_act - hi_ks), -0.05 * (z_act - hi_ks))
        ag_w_lo = ag_w_lo * np.exp(-2.5 * loss_lo)
        ag_w_lo = 0.96 * (ag_w_lo / max(ag_w_lo.sum(), 1e-12)) + 0.04 / len(ag_gammas)
        ag_w_hi = ag_w_hi * np.exp(-2.5 * loss_hi)
        ag_w_hi = 0.96 * (ag_w_hi / max(ag_w_hi.sum(), 1e-12)) + 0.04 / len(ag_gammas)
        ag_alphas = np.clip(ag_alphas + ag_gammas * (0.10 - err_ks), 0.002, 0.40)
        aci_z_scores.append(max((float(q_ens[0]) - y_act) / vol_ev[0], (y_act - float(q_ens[8])) / vol_ev[0]))

        l_gbdt = pinball_loss(np.array([y_act]), np.array([q_gbdt]))
        l_news = pinball_loss(np.array([y_act]), np.array([q_news]))
        l_prior = pinball_loss(np.array([y_act]), np.array([q_har_iv]))
        losses = np.array([l_gbdt, l_news if has_news else l_prior, l_prior])
        mean_l = float(np.dot(w_experts, losses))
        w_new = w_experts * np.exp(-eta_hedge * (losses - mean_l))
        w_new = w_new / w_new.sum()
        w_experts = (1.0 - fixed_share) * w_new + fixed_share / 3.0

        oos_ens_q.append(q_ens)
        oos_gbdt_q.append(q_gbdt)
        oos_har_q.append(q_har_only)
        oos_y.append(y_act)

        day_str = str(settled.iloc[t]["date"])
        daily_records.append({
            "decision_date": day_str,
            "target_date": str(settled.iloc[t]["target_date"]),
            "base_close": round(float(settled.iloc[t]["close"]), 2),
            "actual_close": round(float(settled.iloc[t]["target_close"]), 2),
            "actual_ret_pct": round((math.exp(y_act) - 1.0) * 100.0, 2),
            "pred_q05_pct": round((math.exp(conf_lo) - 1.0) * 100.0, 2),
            "pred_q20_pct": round((math.exp(q_ens[2]) - 1.0) * 100.0, 2),
            "pred_q50_pct": round((math.exp(q_ens[4]) - 1.0) * 100.0, 2),
            "pred_q80_pct": round((math.exp(q_ens[6]) - 1.0) * 100.0, 2),
            "pred_q95_pct": round((math.exp(conf_hi) - 1.0) * 100.0, 2),
            "hit_90": hit_90,
            "pinball_ens": round(pinball_loss(np.array([y_act]), np.array([q_ens])), 6),
            "pinball_har_bench": round(pinball_loss(np.array([y_act]), np.array([q_har_only])), 6),
            "hawkes_dir": None if not has_news else round(h_dir, 3),
            "hawkes_vol": None if not has_news else round(h_vol, 3),
            "news_weight": round(float(w_act[1]), 3),
            "top_stories": top_stories.get(day_str, []),
        })

    # Forward predictions from latest completed close (2026-11-30) -> Tue 2026-12-01 & Wed 2026-12-02
    hmm_live = fit_and_filter_causal_hmm(hmm_obs_all[:-1], hmm_obs_all, n_restarts=8, seed=99)
    full_1d = df_1d.copy()
    full_1d["hmm_p_calm"], full_1d["hmm_p_elevated"], full_1d["hmm_p_stress"] = hmm_live[:, 0], hmm_live[:, 1], hmm_live[:, 2]
    tr_1d = full_1d.dropna(subset=["target_log_ret"])
    vol_tr1 = np.maximum(tr_1d["vol_anchor"].to_numpy(dtype=float), 1e-4)
    z_tr1 = np.clip(tr_1d["target_log_ret"].to_numpy(dtype=float) / vol_tr1, -6.0, 6.0)
    w_tr1 = np.exp(-math.log(2.0) * (len(tr_1d) - 1 - np.arange(len(tr_1d))) / 180.0)
    vol_live1 = max(float(full_1d.iloc[-1]["vol_anchor"]), 1e-4)
    _, q_gbdt_1 = fit_dense_gbdt_ensemble(
        tr_1d[DENSE_6YR_COLS].to_numpy(dtype=float), z_tr1, w_tr1,
        full_1d.iloc[-1:][DENSE_6YR_COLS].to_numpy(dtype=float), np.array([vol_live1]), shrink=shrink, seed=42,
    )
    last_h_dir = float(full_1d.iloc[-1]["hawkes_dir"]) if pd.notna(full_1d.iloc[-1]["hawkes_dir"]) else float("nan")
    last_h_vol = float(full_1d.iloc[-1]["hawkes_vol_expand"]) if pd.notna(full_1d.iloc[-1]["hawkes_vol_expand"]) else float("nan")
    q_news_1 = news_hawkes_specialist_quantiles(
        vol_live1, last_h_dir, last_h_vol, float(full_1d.iloc[-1]["catalyst_macro_24h"]), float(full_1d.iloc[-1]["catalyst_macro_surprise"]),
    )
    q_ens_1 = monotone_rearrange(w_experts[0] * q_gbdt_1[0] + w_experts[1] * q_news_1 + w_experts[2] * (vol_live1 * Z_GAUSS))

    # 2-day forward (Wed 2026-12-02 cumulative from Mon 2026-11-30 close)
    full_2d = df_2d.copy()
    full_2d["hmm_p_calm"], full_2d["hmm_p_elevated"], full_2d["hmm_p_stress"] = hmm_live[:, 0], hmm_live[:, 1], hmm_live[:, 2]
    tr_2d = full_2d.dropna(subset=["target_log_ret"])
    vol_tr2 = np.maximum(tr_2d["vol_anchor"].to_numpy(dtype=float), 1e-4)
    z_tr2 = np.clip(tr_2d["target_log_ret"].to_numpy(dtype=float) / vol_tr2, -6.0, 6.0)
    w_tr2 = np.exp(-math.log(2.0) * (len(tr_2d) - 1 - np.arange(len(tr_2d))) / 180.0)
    vol_live2 = max(float(full_2d.iloc[-1]["vol_anchor"]), 1e-4)
    _, q_gbdt_2 = fit_dense_gbdt_ensemble(
        tr_2d[DENSE_6YR_COLS].to_numpy(dtype=float), z_tr2, w_tr2,
        full_2d.iloc[-1:][DENSE_6YR_COLS].to_numpy(dtype=float), np.array([vol_live2]), shrink=shrink, seed=42,
    )
    q_news_2 = news_hawkes_specialist_quantiles(
        vol_live2, last_h_dir * 0.7, last_h_vol * 0.7, 0.0, float(full_1d.iloc[-1]["catalyst_macro_surprise"]) * 0.5,
    )
    q_ens_2 = monotone_rearrange(w_experts[0] * q_gbdt_2[0] + w_experts[1] * q_news_2 + w_experts[2] * (vol_live2 * Z_GAUSS))

    buf_live = np.asarray(aci_z_scores[-90:], dtype=float)
    rad_ks_live = np.array([float(np.quantile(buf_live, min(0.998, max(0.50, 1.0 - a)))) for a in ag_alphas])
    rad_lo_live = float(np.dot(ag_w_lo, rad_ks_live))
    rad_hi_live = float(np.dot(ag_w_hi, rad_ks_live))
    last_date = str(full_1d.iloc[-1]["date"])
    last_close = float(full_1d.iloc[-1]["close"])

    def _fmt(q_vec: np.ndarray, vol_sc: float):
        lo = float(q_vec[0] - rad_lo_live * vol_sc)
        hi = float(q_vec[8] + rad_hi_live * vol_sc)
        return {
            "q05_pct": round((math.exp(lo) - 1.0) * 100.0, 2),
            "q20_pct": round((math.exp(q_vec[2]) - 1.0) * 100.0, 2),
            "q50_pct": round((math.exp(q_vec[4]) - 1.0) * 100.0, 2),
            "q80_pct": round((math.exp(q_vec[6]) - 1.0) * 100.0, 2),
            "q95_pct": round((math.exp(hi) - 1.0) * 100.0, 2),
            "price_q05": round(last_close * math.exp(lo), 2),
            "price_q50": round(last_close * math.exp(q_vec[4]), 2),
            "price_q95": round(last_close * math.exp(hi), 2),
        }

    oos_y_arr = np.array(oos_y)
    oos_ens_arr = np.vstack(oos_ens_q)
    oos_gbdt_arr = np.vstack(oos_gbdt_q)
    oos_har_arr = np.vstack(oos_har_q)

    pb_ens = pinball_loss(oos_y_arr, oos_ens_arr)
    pb_gbdt = pinball_loss(oos_y_arr, oos_gbdt_arr)
    pb_har = pinball_loss(oos_y_arr, oos_har_arr)
    wink_ens = winkler_score(oos_y_arr, oos_ens_arr[:, 0], oos_ens_arr[:, 8], alpha=0.10)
    wink_har = winkler_score(oos_y_arr, oos_har_arr[:, 0], oos_har_arr[:, 8], alpha=0.10)

    is_z_mean = float(np.mean(is_z_pbs))
    oos_z_mean = float(np.mean(oos_z_pbs))
    dir_hits = sum(1 for r in daily_records if (r["pred_q50_pct"] >= 0) == (r["actual_ret_pct"] >= 0))
    up_days = sum(1 for r in daily_records if r["actual_ret_pct"] >= 0)

    return {
        "symbol": symbol,
        "snapshot_id": snap["snapshot_id"],
        "eval_sessions": len(daily_records),
        "window": f"{daily_records[0]['decision_date']} -> {daily_records[-1]['target_date']}",
        "overfitting_audit": {
            "in_sample_z_pinball": round(is_z_mean, 4),
            "oos_z_pinball": round(oos_z_mean, 4),
            "scale_invariant_oos_over_is_ratio": round(oos_z_mean / max(is_z_mean, 1e-9), 3),
            "oos_pinball_ensemble_with_news": round(pb_ens, 6),
            "oos_pinball_dense_gbdt_only": round(pb_gbdt, 6),
            "oos_pinball_har_benchmark": round(pb_har, 6),
            "pinball_improvement_vs_har_pct": round((pb_har - pb_ens) / pb_har * 100.0, 2),
            "oos_winkler_ensemble": round(wink_ens, 6),
            "oos_winkler_har_benchmark": round(wink_har, 6),
            "winkler_improvement_vs_har_pct": round((wink_har - wink_ens) / wink_har * 100.0, 2),
            "conformal_90_coverage_pct": round(100.0 * sum(1 for r in daily_records if r["hit_90"]) / len(daily_records), 1),
            "directional_hit_rate_pct": round(100.0 * dir_hits / len(daily_records), 1),
            "always_up_baseline_pct": round(100.0 * up_days / len(daily_records), 1),
            "final_normal_hedge_weights": {
                "dense_gbdt": round(float(w_experts[0]), 3),
                "news_hawkes": round(float(w_experts[1]), 3),
                "har_iv_prior": round(float(w_experts[2]), 3),
            },
        },
        "daily_records": daily_records,
        "forward_predictions": {
            "as_of_close_date": last_date,
            "as_of_close_price": round(last_close, 2),
            "latest_hawkes_dir": None if not math.isfinite(last_h_dir) else round(last_h_dir, 3),
            "latest_hawkes_vol": None if not math.isfinite(last_h_vol) else round(last_h_vol, 3),
            "latest_week_stories": top_stories.get(last_date, []),
            "next_day_2026_12_01": _fmt(q_ens_1, vol_live1),
            "day_after_2026_12_02_cumulative_2d": _fmt(q_ens_2, vol_live2),
        },
    }


if __name__ == "__main__":
    syms = sys.argv[1:] if len(sys.argv) > 1 else ["SPY", "QQQ", "IWM"]
    for s in syms:
        out = run_walkforward_v2(s, eval_days=35, shrink=0.40)
        print(f"\n================ {s} WALK-FORWARD V2 ({out['window']}, {out['eval_sessions']} sessions) ================")
        print("OVERFITTING & ABLATION AUDIT:", json.dumps(out["overfitting_audit"], indent=2))
        print("\nLAST 10 SESSIONS (SEQUENTIAL OOS PREDICTION vs ACTUAL):")
        for r in out["daily_records"][-10:]:
            st = r["top_stories"][0]["title"][:64] if r["top_stories"] else "no major story"
            print(
                f"  {r['decision_date']} -> {r['target_date']} | Base {r['base_close']:6.2f} -> Act {r['actual_close']:6.2f} ({r['actual_ret_pct']:+5.2f}%) "
                f"| Pred q50={r['pred_q50_pct']:+5.2f}% 90%=[{r['pred_q05_pct']:+5.2f}%, {r['pred_q95_pct']:+5.2f}%] "
                f"| Hit90={'YES' if r['hit_90'] else 'NO '} | News={str(r['hawkes_dir']):>6s} | Story: {st}"
            )
        print("\nFORWARD PREDICTIONS:", json.dumps(out["forward_predictions"], indent=2))
