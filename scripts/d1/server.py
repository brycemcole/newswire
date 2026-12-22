"""2-tier local System One HTTP server for Newswire.

Tier 1 (fast single-pass BGE-base ONNX, ~13-60 ms, 96.4% of traffic):
  - bge-base v1 INT8: topic, channel, size (strongest on story-disjoint cal split)
  - bge-base v2 FP32: market, format, priority, significance (balanced recall, zero INT8 drop)
Tier 2 (LiquidAI/d1-omni-600M-newswire-ft-v1 PyTorch FP32, ~3.6% of traffic):
  - relevance, duplicate, options-flow, alert-review, research-check, or any changed schema.
"""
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

import numpy as np
import onnxruntime as ort
import torch
from safetensors.torch import load_file
from transformers import AutoModel, AutoTokenizer

BASE_MODEL_ID = os.environ.get("D1_BASE_MODEL_ID", "LiquidAI/d1-omni-600M")
MODEL_ID = os.environ.get("D1_MODEL_ID", BASE_MODEL_ID)
FT_WEIGHTS = os.environ.get("D1_FT_WEIGHTS", "").strip()
FT_TEMPS = os.environ.get("D1_FT_TEMPS", "").strip()
TIER1_V1_DIR = os.environ.get("TIER1_V1_DIR", "").strip()
TIER1_V1_VARIANT = os.environ.get("TIER1_V1_VARIANT", "int8").strip()
TIER1_V2_DIR = os.environ.get("TIER1_V2_DIR", "").strip()
TIER1_V2_VARIANT = os.environ.get("TIER1_V2_VARIANT", "fp32").strip()
ORT_THREADS = int(os.environ.get("ORT_NUM_THREADS", "4"))
HOST = os.environ.get("D1_HOST", "127.0.0.1")
PORT = int(os.environ.get("D1_PORT", "8088"))
DEVICE = os.environ.get("D1_DEVICE", "cpu")
NUM_THREADS = int(os.environ.get("TORCH_NUM_THREADS", "4"))
MAX_BODY_BYTES = int(os.environ.get("D1_MAX_BODY_BYTES", str(2 * 1024 * 1024)))
TOKEN_FILE = Path(os.environ.get("D1_TOKEN_FILE", str(Path.home() / ".config/newswire/d1-token")))

# Strict task -> Tier 1 slot routing (only matched when request criteria keys match meta["tasks"][name]).
V1_TASKS = {"topic", "channel", "size"}
V2_TASKS = {"market", "format", "priority", "significance"}

AUTH_TOKEN = os.environ.get("D1_TOKEN", "").strip()
if not AUTH_TOKEN and TOKEN_FILE.exists():
    AUTH_TOKEN = TOKEN_FILE.read_text(encoding="utf-8").strip()
if not AUTH_TOKEN:
    raise RuntimeError(f"Missing bearer token: set D1_TOKEN or create {TOKEN_FILE}")

if NUM_THREADS > 0:
    torch.set_num_threads(NUM_THREADS)


def load_ort_tier(model_dir: str, variant: str, tag: str):
    d = Path(model_dir)
    meta = json.loads((d / "meta.json").read_text(encoding="utf-8"))
    tok = AutoTokenizer.from_pretrained(d / "tokenizer")
    so = ort.SessionOptions()
    so.intra_op_num_threads = ORT_THREADS
    so.inter_op_num_threads = 1
    so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    onnx_path = d / f"model_{variant}.onnx"
    sess = ort.InferenceSession(str(onnx_path), so, providers=["CPUExecutionProvider"])
    # Warmup once so first live request has no graph-init spike
    enc = tok(["warmup"], truncation=True, max_length=32, padding=True, return_tensors="np")
    sess.run(["logits"], {
        "input_ids": enc["input_ids"].astype(np.int64),
        "attention_mask": enc["attention_mask"].astype(np.int64),
    })
    return {
        "tag": tag,
        "model_id": f"{meta['slug']}-{variant}",
        "meta": meta,
        "tok": tok,
        "sess": sess,
        "task_sets": {t: set(ks) for t, ks in meta["tasks"].items()},
        "lock": threading.Lock(),
    }


def softmax(z: np.ndarray) -> np.ndarray:
    z = z - np.max(z)
    e = np.exp(z)
    return e / e.sum()


def state_to_text(state) -> str | None:
    if isinstance(state, str):
        return state
    return None


t0 = time.perf_counter()
TIER1_V1 = load_ort_tier(TIER1_V1_DIR, TIER1_V1_VARIANT, "v1") if TIER1_V1_DIR else None
TIER1_V2 = load_ort_tier(TIER1_V2_DIR, TIER1_V2_VARIANT, "v2") if TIER1_V2_DIR else None
# Reuse identical tokenizer when possible to save memory
if TIER1_V1 and TIER1_V2 and TIER1_V1["meta"]["base_model"] == TIER1_V2["meta"]["base_model"]:
    TIER1_V2["tok"] = TIER1_V1["tok"]
TIER1_MS = round((time.perf_counter() - t0) * 1000, 1)
print(
    f"[d1-server] tier1 ready in {TIER1_MS}ms "
    f"(v1={TIER1_V1['model_id'] if TIER1_V1 else None}, v2={TIER1_V2['model_id'] if TIER1_V2 else None}, ort_threads={ORT_THREADS})",
    flush=True,
)

print(f"[d1-server] loading tier2 {BASE_MODEL_ID} (id={MODEL_ID}) on device={DEVICE} threads={torch.get_num_threads()} ...", flush=True)
t1 = time.perf_counter()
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
D1_LOCK = threading.Lock()
STATS_LOCK = threading.Lock()
STATS = {
    "requests": 0,
    "tier1_only": 0,
    "tier2_only": 0,
    "mixed": 0,
    "errors": 0,
    "started_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
}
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


def can_serve(tier: dict | None, name: str, q: dict) -> bool:
    if tier is None or q.get("type", "choice") != "choice":
        return False
    criteria = q.get("criteria")
    if not isinstance(criteria, dict):
        return False
    expected = tier["task_sets"].get(name)
    return expected is not None and set(criteria.keys()) == expected


def run_ort_tier(tier: dict, text: str, qnames: list[str]) -> dict:
    meta = tier["meta"]
    enc = tier["tok"](
        [text],
        truncation=True,
        max_length=int(meta.get("max_len", 256)),
        padding=True,
        return_tensors="np",
    )
    feed = {
        "input_ids": enc["input_ids"].astype(np.int64),
        "attention_mask": enc["attention_mask"].astype(np.int64),
    }
    with tier["lock"]:
        logits = tier["sess"].run(["logits"], feed)[0][0]
    out = {}
    for name in qnames:
        s0, s1 = meta["offsets"][name]
        T = float(meta["temps"].get(name, 1.0))
        probs = softmax(logits[s0:s1] / T)
        labels = meta["tasks"][name]
        idx = int(np.argmax(probs))
        out[name] = {
            "choice": labels[idx],
            "confidence": round(float(probs[idx]), 6),
            "probabilities": {lbl: round(float(probs[i]), 6) for i, lbl in enumerate(labels)},
        }
    return out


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
                "tier1_v1": TIER1_V1["model_id"] if TIER1_V1 else None,
                "tier1_v2": TIER1_V2["model_id"] if TIER1_V2 else None,
                "ft": FT_LOADED,
                "device": DEVICE,
                "threads": torch.get_num_threads(),
                "ort_threads": ORT_THREADS,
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
            text = state_to_text(state)
            v1_qs, v2_qs, d1_qs = [], [], {}
            if text is not None:
                for name, q in questions.items():
                    if name in V1_TASKS and can_serve(TIER1_V1, name, q):
                        v1_qs.append(name)
                    elif name in V2_TASKS and can_serve(TIER1_V2, name, q):
                        v2_qs.append(name)
                    elif can_serve(TIER1_V1, name, q):
                        v1_qs.append(name)
                    elif can_serve(TIER1_V2, name, q):
                        v2_qs.append(name)
                    else:
                        d1_qs[name] = q
            else:
                d1_qs = questions

            answers = {}
            used_models = []
            usage = None
            if v1_qs:
                answers.update(run_ort_tier(TIER1_V1, text, v1_qs))
                used_models.append(TIER1_V1["model_id"])
            if v2_qs:
                answers.update(run_ort_tier(TIER1_V2, text, v2_qs))
                used_models.append(TIER1_V2["model_id"])
            if d1_qs:
                with D1_LOCK:
                    raw = MODEL.system_one(state=state, questions=d1_qs)
                answers.update(coerce_answers(raw))
                usage = raw.get("usage") if isinstance(raw, dict) else None
                used_models.append(MODEL_ID)

            # Return keys in caller's original order
            ordered = {name: answers[name] for name in questions if name in answers}
            latency_ms = round((time.perf_counter() - started) * 1000, 1)
            with STATS_LOCK:
                STATS["requests"] += 1
                if d1_qs and (v1_qs or v2_qs):
                    STATS["mixed"] += 1
                elif d1_qs:
                    STATS["tier2_only"] += 1
                else:
                    STATS["tier1_only"] += 1
            model_tag = "+".join(used_models)
            print(f"[d1] ok m={model_tag} qs={','.join(questions.keys())} {latency_ms}ms", flush=True)
            self._send_json(200, {
                "model": model_tag,
                "answers": ordered,
                "usage": usage,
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
