#!/usr/bin/env bash
# One-command CLI trainer for Newswire Quant (runs locally on your M3 Max with MPS/CPU,
# pulls the Mini's latest Cloudflare R2 snapshot, trains CatBoost + LightGBM + optional Chronos-2
# under CPCV(10, 2), uploads model archives to R2, and registers passing Shadow Challengers on the Mini).
#
# Usage:
#   ./scripts/quant/train-cli.sh                         # SPY,QQQ,IWM x 1d,1w,1m (no Chronos-2, ~3 min)
#   ./scripts/quant/train-cli.sh --chronos               # include Chronos-2 volatility prior
#   ./scripts/quant/train-cli.sh --symbols SPY --horizons 1d
set -euo pipefail

export PATH="/opt/homebrew/bin:$HOME/.local/bin:$PATH"
SYMBOLS="SPY,QQQ,IWM"
HORIZONS="1d,1w,1m"
USE_CHRONOS="False"
EXTRA_PKGS=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --symbols) SYMBOLS="$2"; shift 2 ;;
    --horizons) HORIZONS="$2"; shift 2 ;;
    --chronos) USE_CHRONOS="True"; EXTRA_PKGS="--with chronos-forecasting --with torch"; shift ;;
    *) echo "Unknown arg: $1"; exit 1 ;;
  esac
done

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
TOKEN="${NEWSWIRE_WRITER_TOKEN:-$(security find-generic-password -s com.brycecole.newswire -a writer -w)}"

# shellcheck disable=SC2086
uv run --python 3.12 \
  --with catboost --with lightgbm --with numpy --with pandas --with requests --with scikit-learn \
  $EXTRA_PKGS \
  python3 -u -c "
import sys
sys.path.insert(0, '${ROOT}/colab')
from train_pipeline import run_colab_training

syms = [s.strip().upper() for s in '${SYMBOLS}'.split(',') if s.strip()]
hors = [h.strip().lower() for h in '${HORIZONS}'.split(',') if h.strip()]
run_colab_training(
    symbols=syms,
    horizons=hors,
    writer_token='${TOKEN}',
    use_chronos2=${USE_CHRONOS},
    register_models=True,
)
"
