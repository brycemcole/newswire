"""Local System One HTTP server for LiquidAI/d1-omni-600M (text-only CPU)."""
from __future__ import annotations

import gc
import hmac
import json
import os
import threading
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import torch
from safetensors.torch import load_file
from transformers import AutoModel

BASE_MODEL_ID = os.environ.get("D1_BASE_MODEL_ID", "LiquidAI/d1-omni-600M")
MODEL_ID = os.environ.get("D1_MODEL_ID", BASE_MODEL_ID)
FT_WEIGHTS = os.environ.get("D1_FT_WEIGHTS", "").strip()
FT_TEMPS = os.environ.get("D1_FT_TEMPS", "").strip()
HOST = os.environ.get("D1_HOST", "127.0.0.1")
PORT = int(os.environ.get("D1_PORT", "8088"))
DEVICE = os.environ.get("D1_DEVICE", "cpu")
NUM_THREADS = int(os.environ.get("TORCH_NUM_THREADS", "4"))
MAX_BODY_BYTES = int(os.environ.get("D1_MAX_BODY_BYTES", str(2 * 1024 * 1024)))
TOKEN_FILE = Path(os.environ.get("D1_TOKEN_FILE", str(Path.home() / ".config/newswire/d1-token")))

AUTH_TOKEN = os.environ.get("D1_TOKEN", "").strip()
if not AUTH_TOKEN and TOKEN_FILE.exists():
    AUTH_TOKEN = TOKEN_FILE.read_text(encoding="utf-8").strip()
if not AUTH_TOKEN:
    raise RuntimeError(f"Missing bearer token: set D1_TOKEN or create {TOKEN_FILE}")

if NUM_THREADS > 0:
    torch.set_num_threads(NUM_THREADS)

print(f"[d1-server] loading {BASE_MODEL_ID} (id={MODEL_ID}) on device={DEVICE} threads={torch.get_num_threads()} ...", flush=True)
t0 = time.perf_counter()
MODEL = AutoModel.from_pretrained(BASE_MODEL_ID, trust_remote_code=True, device_map=DEVICE)
MODEL.vision = None
MODEL.audio = None
FT_LOADED = False
if FT_WEIGHTS:
    wt_path = Path(FT_WEIGHTS)
    sd = {k: v.to(dtype=torch.float32) for k, v in load_file(str(wt_path), device="cpu").items()}
    missing, unexpected = MODEL.load_state_dict(sd, strict=False)
    bad_missing = [k for k in missing if k.startswith("encoder.") or k.startswith("head.")]
    if bad_missing or unexpected:
        raise RuntimeError(f"FT weight mismatch: missing_text={bad_missing[:5]} unexpected={unexpected[:5]}")
    del sd
    FT_LOADED = True
    print(f"[d1-server] loaded fine-tuned weights from {wt_path}", flush=True)
if FT_TEMPS:
    temps = json.loads(Path(FT_TEMPS).read_text(encoding="utf-8"))
    MODEL.config.temperatures = {**MODEL.config.temperatures, **{k: float(v) for k, v in temps.items()}}
    print(f"[d1-server] loaded calibrated temperatures from {FT_TEMPS}", flush=True)
MODEL.eval()
gc.collect()
LOAD_MS = round((time.perf_counter() - t0) * 1000, 1)
INFER_LOCK = threading.Lock()
STATS_LOCK = threading.Lock()
STATS = {"requests": 0, "errors": 0, "started_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
print(f"[d1-server] ready (ft={FT_LOADED}) in {LOAD_MS}ms; listening on http://{HOST}:{PORT}", flush=True)


def normalize_questions(raw: dict) -> dict:
    if not isinstance(raw, dict) or not raw:
        raise ValueError("questions must be a non-empty object")
    out = {}
    for name, q in raw.items():
        if not isinstance(q, dict):
            raise ValueError(f"question {name!r} must be an object")
        out[name] = {"type": q.get("type", "choice"), **{k: v for k, v in q.items() if k != "type"}}
    return out


def coerce_answers(result: dict) -> dict:
    raw_answers = result.get("answers", result) if isinstance(result, dict) else {}
    answers = {}
    for name, ans in raw_answers.items():
        if not isinstance(ans, dict):
            continue
        clean = dict(ans)
        if isinstance(clean.get("probabilities"), dict):
            clean["probabilities"] = {k: round(float(v), 6) for k, v in clean["probabilities"].items()}
        if "confidence" in clean and clean["confidence"] is not None:
            clean["confidence"] = round(float(clean["confidence"]), 6)
        answers[name] = clean
    return answers


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format, *args):
        pass

    def _send_json(self, status: int, payload: dict):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(body)
        self.close_connection = True

    def _authorized(self) -> bool:
        header = self.headers.get("Authorization", "")
        if not header.startswith("Bearer "):
            return False
        return hmac.compare_digest(header[7:].strip(), AUTH_TOKEN)

    def do_GET(self):
        if self.path in ("/health", "/v1/models"):
            with STATS_LOCK:
                stats = dict(STATS)
            self._send_json(200, {
                "ok": True,
                "model": MODEL_ID,
                "base_model": BASE_MODEL_ID,
                "ft": FT_LOADED,
                "device": DEVICE,
                "threads": torch.get_num_threads(),
                "load_ms": LOAD_MS,
                **stats,
            })
            return
        self._send_json(404, {"error": "not_found"})

    def do_POST(self):
        if self.path != "/v1/systemone":
            self._send_json(404, {"error": "not_found"})
            return
        if not self._authorized():
            self._send_json(401, {"error": "unauthorized"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            self._send_json(400, {"error": "invalid_content_length"})
            return
        if length <= 0 or length > MAX_BODY_BYTES:
            self._send_json(413 if length > MAX_BODY_BYTES else 400, {"error": "invalid_body_size"})
            return
        try:
            req = json.loads(self.rfile.read(length).decode("utf-8"))
            if "state" not in req:
                raise ValueError("missing state")
            state = req["state"]
            questions = normalize_questions(req.get("questions"))
        except Exception as exc:
            self._send_json(400, {"error": str(exc)[:300]})
            return

        started = time.perf_counter()
        try:
            with INFER_LOCK:
                raw = MODEL.system_one(state=state, questions=questions)
            answers = coerce_answers(raw)
            latency_ms = round((time.perf_counter() - started) * 1000, 1)
            with STATS_LOCK:
                STATS["requests"] += 1
            print(f"[d1] ok qs={','.join(questions.keys())} {latency_ms}ms", flush=True)
            self._send_json(200, {
                "model": MODEL_ID,
                "answers": answers,
                "usage": raw.get("usage") if isinstance(raw, dict) else None,
                "latency_ms": latency_ms,
            })
        except Exception as exc:
            with STATS_LOCK:
                STATS["errors"] += 1
            traceback.print_exc()
            self._send_json(500, {"error": str(exc)[:300]})


def main():
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    server.daemon_threads = True
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
