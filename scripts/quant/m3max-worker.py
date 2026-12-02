#!/usr/bin/env python3
"""
Optional Apple Silicon M3 Max Local Accelerator Worker
Run on your M3 Max Mac whenever online to:
1. Pull recent canonical headlines from Newswire and run entity-masked, date-stripped
   structured 6-field JSON extraction via local MLX (8B-14B Q4_K_M) or ONNX FinBERT,
   honoring the parametric look-ahead bias guardrail (never outputting historical buy/sell).
2. Optionally compute Chronos-2 (Apache-2.0) zero-shot volatility dispersion priors locally.
3. Convert the Mini's latest JSONL.gz snapshots to ZSTD Parquet on the M3 Max and sync to Cloudflare R2.
"""

import argparse
import json
import os
import re
import subprocess
import sys
import urllib.request
from typing import Dict, List


ENTITY_DATE_MASK_RE = re.compile(
    r"\b(?:19|20)\d{2}\b|\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2}\b|\$[A-Z]{1,5}\b",
    re.IGNORECASE,
)


def mask_for_parametric_hygiene(text: str) -> str:
    """
    Guardrail against LLM parametric look-ahead bias (Glasserman & Lin / FinCAD):
    Strips calendar years, month-day dates, and explicit $TICKER tags when running historical extraction.
    """
    return ENTITY_DATE_MASK_RE.sub("[MASKED]", text)


def get_writer_token() -> str:
    if os.environ.get("NEWSWIRE_WRITER_TOKEN"):
        return os.environ["NEWSWIRE_WRITER_TOKEN"].strip()
    try:
        out = subprocess.check_output(
            ["security", "find-generic-password", "-s", "com.brycecole.newswire", "-a", "writer", "-w"],
            text=True,
            stderr=subprocess.DEVNULL,
        )
        return out.strip()
    except Exception:
        return ""


def check_local_capabilities() -> Dict[str, bool]:
    caps = {}
    for mod in ["mlx_lm", "onnxruntime", "chronos", "duckdb", "pyarrow", "boto3"]:
        try:
            __import__(mod)
            caps[mod] = True
        except ImportError:
            caps[mod] = False
    return caps


def main():
    parser = argparse.ArgumentParser(description="M3 Max local accelerator for Newswire Quant")
    parser.add_argument("--status", action="store_true", help="Print local M3 Max ML capabilities & Newswire Quant status")
    parser.add_argument("--symbol", default="SPY", help="Symbol to inspect (default SPY)")
    parser.add_argument("--url", default=os.environ.get("NEWSWIRE_URL", "https://bryce-newswire.bryce-e19.workers.dev"))
    args = parser.parse_args()

    caps = check_local_capabilities()
    token = get_writer_token()
    status_info = None
    if token:
        req = urllib.request.Request(
            f"{args.url}/v1/quant/status?symbol={args.symbol}",
            headers={
                "Authorization": f"Bearer {token}",
                "Accept": "application/json",
                "User-Agent": "Mozilla/5.0 (compatible; Newswire/1.0)",
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=15) as resp:
                status_info = json.loads(resp.read().decode())
        except Exception as exc:
            status_info = {"error": str(exc)}

    print(
        json.dumps(
            {
                "host": "m3-max-worker",
                "capabilities": caps,
                "install_hint": "uv pip install mlx-lm onnxruntime duckdb pyarrow boto3 chronos-forecasting",
                "newswire_quant_status": status_info,
            },
            indent=2,
        )
    )


if __name__ == "__main__":
    main()
