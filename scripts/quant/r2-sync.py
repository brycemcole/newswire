#!/usr/bin/env python3
"""
Nightly Bitemporal Snapshot Exporter & Cloudflare R2 Bridge
Reads newswire.sqlite (read-only), exports sealed bitemporal tables as Parquet (if pyarrow/duckdb
is installed) or gzipped JSONL + manifest, retains 30 days locally, and uploads zero-egress
archives to Cloudflare R2 bucket `newswire-quant` via boto3 when ~/.config/newswire/r2.env exists.
"""

import datetime as dt
import gzip
import json
import os
import pathlib
import sqlite3
import sys

TABLES = [
    "quant_bars_5m",
    "quant_option_chains",
    "quant_news_events",
    "quant_forecasts",
    "quant_outcomes",
    "quant_paper_trades",
    "quant_drift_events",
    "quant_models",
    "econ_events",
]


def load_env_file(path: pathlib.Path) -> dict:
    env = {}
    if not path.exists():
        return env
    for line in path.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        env[k.strip()] = v.strip().strip("'\"")
    return env


def export_table(con: sqlite3.Connection, table: str, out_dir: pathlib.Path) -> dict:
    cur = con.execute(f"SELECT * FROM {table}")
    cols = [d[0] for d in cur.description]
    rows = cur.fetchall()

    # Prefer Parquet when pyarrow is available (Colab/M3 Max), else stdlib gzipped JSONL (zero-bloat Mini)
    try:
        import pyarrow as pa
        import pyarrow.parquet as pq

        out_path = out_dir / f"{table}.parquet"
        data = {col: [r[i] for r in rows] for i, col in enumerate(cols)}
        tbl = pa.table(data)
        pq.write_table(tbl, out_path, compression="zstd")
        return {"table": table, "rows": len(rows), "file": out_path.name, "format": "parquet_zstd", "bytes": out_path.stat().st_size}
    except ImportError:
        out_path = out_dir / f"{table}.jsonl.gz"
        with gzip.open(out_path, "wt", encoding="utf-8") as fh:
            for r in rows:
                fh.write(json.dumps(dict(zip(cols, r)), separators=(",", ":")) + "\n")
        return {"table": table, "rows": len(rows), "file": out_path.name, "format": "jsonl_gzip", "bytes": out_path.stat().st_size}


def upload_to_r2(snapshot_dir: pathlib.Path, snapshot_id: str, cfg: dict) -> dict:
    access_key = os.environ.get("R2_ACCESS_KEY_ID") or cfg.get("R2_ACCESS_KEY_ID")
    secret_key = os.environ.get("R2_SECRET_ACCESS_KEY") or cfg.get("R2_SECRET_ACCESS_KEY")
    account_id = os.environ.get("R2_ACCOUNT_ID") or cfg.get("R2_ACCOUNT_ID") or "e19588e98f1bca9591df2c7f1b252df6"
    bucket = os.environ.get("R2_BUCKET") or cfg.get("R2_BUCKET") or "newswire-quant"
    if not access_key or not secret_key:
        bridge = upload_with_worker_bridge(snapshot_dir, snapshot_id, bucket)
        if bridge.get("uploaded"):
            return bridge
        return upload_with_wrangler(snapshot_dir, snapshot_id, bucket)

    import boto3

    s3 = boto3.client(
        "s3",
        endpoint_url=f"https://{account_id}.r2.cloudflarestorage.com",
        aws_access_key_id=access_key,
        aws_secret_access_key=secret_key,
        region_name="auto",
    )
    uploaded_keys = []
    for f in sorted(snapshot_dir.iterdir()):
        if not f.is_file():
            continue
        key = f"snapshots/{snapshot_id}/{f.name}"
        s3.upload_file(str(f), bucket, key)
        uploaded_keys.append(key)

    # Also update latest pointer manifest so Colab notebooks can pull latest automatically
    manifest_path = snapshot_dir / "manifest.json"
    if manifest_path.exists():
        s3.upload_file(str(manifest_path), bucket, "snapshots/latest.json")
    return {"uploaded": True, "bucket": bucket, "keys": uploaded_keys}


def upload_with_worker_bridge(snapshot_dir: pathlib.Path, snapshot_id: str, bucket: str) -> dict:
    import subprocess

    token_path = pathlib.Path(os.path.expanduser("~/.config/newswire/writer-token"))
    writer_token = os.environ.get("NEWSWIRE_WRITER_TOKEN") or (token_path.read_text().strip() if token_path.exists() else "")
    # Not NEWSWIRE_URL: on the Mini that points at the local server, which has no R2 binding.
    worker_url = (os.environ.get("NEWSWIRE_R2_BRIDGE_URL") or "https://bryce-newswire.bryce-e19.workers.dev").rstrip("/")
    if not writer_token:
        return {"uploaded": False, "reason": "No writer-token found for Worker R2 bridge", "bucket": bucket}

    def put(key: str, file_path: pathlib.Path):
        ct = "application/json" if file_path.suffix == ".json" else "application/gzip" if file_path.suffix == ".gz" else "application/octet-stream"
        # Use curl -4 (forces IPv4 so hosts with blackholed IPv6 routes never stall 60s per request)
        proc = subprocess.run(
            [
                "curl", "-4", "-sfS", "--max-time", "60",
                "-X", "PUT",
                "-H", f"Authorization: Bearer {writer_token}",
                "-H", f"Content-Type: {ct}",
                "-H", "User-Agent: Mozilla/5.0 (compatible; Newswire/1.0)",
                "--data-binary", f"@{file_path}",
                f"{worker_url}/v1/quant/r2/{key}",
            ],
            capture_output=True,
            text=True,
        )
        if proc.returncode != 0:
            raise RuntimeError(f"Worker R2 PUT {key} failed: {proc.stderr.strip()}")

    uploaded_keys = []
    for f in sorted(snapshot_dir.iterdir()):
        if not f.is_file():
            continue
        key = f"snapshots/{snapshot_id}/{f.name}"
        put(key, f)
        uploaded_keys.append(key)
    manifest_path = snapshot_dir / "manifest.json"
    if manifest_path.exists():
        put("snapshots/latest.json", manifest_path)
    return {"uploaded": True, "mode": "worker_r2_bridge", "bucket": bucket, "keys": uploaded_keys}


def find_wrangler():
    import shutil

    candidates = [
        os.environ.get("WRANGLER"),
        os.path.expanduser("~/.local/lib/wrangler/node_modules/.bin/wrangler"),
        shutil.which("wrangler"),
    ]
    return next((c for c in candidates if c and os.path.exists(c)), None)


def upload_with_wrangler(snapshot_dir: pathlib.Path, snapshot_id: str, bucket: str) -> dict:
    import subprocess

    wrangler = find_wrangler()
    if not wrangler:
        return {"uploaded": False, "reason": "No R2 S3 keys and no wrangler install found (local snapshot saved)", "bucket": bucket}

    def put(key: str, path: pathlib.Path):
        content_type = "application/json" if path.suffix == ".json" else "application/gzip"
        proc = subprocess.run(
            [wrangler, "r2", "object", "put", f"{bucket}/{key}", "--file", str(path), "--content-type", content_type, "--remote"],
            capture_output=True,
            text=True,
            timeout=120,
        )
        if proc.returncode != 0:
            raise RuntimeError(f"wrangler put {key} failed: {(proc.stderr or proc.stdout).strip()[-400:]}")

    uploaded_keys = []
    try:
        for f in sorted(snapshot_dir.iterdir()):
            if f.is_file() and f.name != "manifest.json":
                key = f"snapshots/{snapshot_id}/{f.name}"
                put(key, f)
                uploaded_keys.append(key)
        manifest_path = snapshot_dir / "manifest.json"
        put(f"snapshots/{snapshot_id}/manifest.json", manifest_path)
        uploaded_keys.append(f"snapshots/{snapshot_id}/manifest.json")
        put("snapshots/latest.json", manifest_path)
    except Exception as exc:
        return {"uploaded": False, "via": "wrangler", "bucket": bucket, "keys": uploaded_keys, "reason": str(exc)}
    return {"uploaded": True, "via": "wrangler", "bucket": bucket, "keys": uploaded_keys}


def prune_old_snapshots(root: pathlib.Path, keep_days: int = 30):
    cutoff = dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=keep_days)
    for child in root.iterdir():
        if not child.is_dir():
            continue
        mtime = dt.datetime.fromtimestamp(child.stat().st_mtime, tz=dt.timezone.utc)
        if mtime < cutoff:
            for p in child.iterdir():
                p.unlink(missing_ok=True)
            child.rmdir()


def main():
    db_path = pathlib.Path(os.environ.get("NEWSWIRE_DB") or os.path.expanduser("~/.local/share/newswire-server/newswire.sqlite"))
    if not db_path.exists():
        print(json.dumps({"ok": False, "error": f"Database not found: {db_path}"}))
        sys.exit(1)

    now = dt.datetime.now(dt.timezone.utc)
    snapshot_id = now.strftime("%Y-%m-%dT%H%M%SZ")
    snap_root = pathlib.Path(os.environ.get("QUANT_SNAPSHOT_DIR") or os.path.expanduser("~/.local/share/newswire-quant/snapshots"))
    snap_dir = snap_root / snapshot_id
    snap_dir.mkdir(parents=True, exist_ok=True)

    con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    exports = []
    for tbl in TABLES:
        exists = con.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (tbl,)).fetchone()
        if not exists:
            continue
        exports.append(export_table(con, tbl, snap_dir))
    con.close()

    manifest = {
        "snapshot_id": snapshot_id,
        "exported_at": now.isoformat(),
        "tables": exports,
    }
    (snap_dir / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")

    r2_cfg = load_env_file(pathlib.Path(os.path.expanduser("~/.config/newswire/r2.env")))
    r2_result = upload_to_r2(snap_dir, snapshot_id, r2_cfg)
    prune_old_snapshots(snap_root, keep_days=30)

    print(json.dumps({"ok": True, "snapshot_dir": str(snap_dir), "manifest": manifest, "r2": r2_result}, indent=2))


if __name__ == "__main__":
    main()
