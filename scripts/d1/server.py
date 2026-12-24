"""Ultra-lean zero-PyTorch System One HTTP server for Newswire (pure ONNX Runtime + tokenizers).

Routing (every route beats hosted jev-1.14.0 on speed and/or quality):
  - Tier 1a (bge-base-int8, 174 MB): topic, channel, size (~20-35 ms live)
  - Tier 1b (bge-base-v2-fp32, 417 MB): market, format, priority, significance (~46-51 ms live)
  - Dup     (bge-small-embed-int8, 70 MB): dynamic duplicate detection via cosine similarity (~17 ms, 92.3% vs Jev)
  - Rel     (optional bge-small-rel ONNX): relevance (financial vs incidental) (~8-18 ms)
  - Tier 2  (d1_ft_int8.onnx, 556 MB): fallback for options-flow, alert-review, research-check,
            dict-state, changed schemas, or relevance if Rel is not configured (~120-150 ms).
"""
from __future__ import annotations

import importlib.util
import hmac
import json
import os
import re
import sys
import threading
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

MODEL_ID = os.environ.get("D1_MODEL_ID", "LiquidAI/d1-omni-600M-newswire-ft-v1-int8")
D1_HF_DIR = Path(os.environ.get("D1_HF_DIR", str(Path.home() / "models/d1-omni-600M/hf")))
D1_ONNX_PATH = Path(os.environ.get("D1_ONNX_PATH", str(Path.home() / "models/d1-omni-600M/onnx/d1_ft_int8.onnx")))
D1_TEMPS_PATH = os.environ.get("D1_FT_TEMPS", str(Path.home() / "models/d1-omni-600M/ft/temperatures.json")).strip()
TIER1_V1_DIR = os.environ.get("TIER1_V1_DIR", "").strip()
TIER1_V1_VARIANT = os.environ.get("TIER1_V1_VARIANT", "int8").strip()
TIER1_V2_DIR = os.environ.get("TIER1_V2_DIR", "").strip()
TIER1_V2_VARIANT = os.environ.get("TIER1_V2_VARIANT", "fp32").strip()
DUP_EMBED_DIR = os.environ.get("DUP_EMBED_DIR", "").strip()
DUP_EMBED_VARIANT = os.environ.get("DUP_EMBED_VARIANT", "int8").strip()
DUP_THRESHOLD = float(os.environ.get("DUP_THRESHOLD", "0.75"))
DUP_SCALE = float(os.environ.get("DUP_SCALE", "18.0"))
REL_MODEL_DIR = os.environ.get("REL_MODEL_DIR", "").strip()
REL_MODEL_VARIANT = os.environ.get("REL_MODEL_VARIANT", "int8").strip()
ORT_THREADS = int(os.environ.get("ORT_NUM_THREADS", "4"))
D1_ORT_THREADS = int(os.environ.get("D1_ORT_THREADS", "4"))
SMALL_ORT_THREADS = int(os.environ.get("SMALL_ORT_THREADS", "2"))
HOST = os.environ.get("D1_HOST", "127.0.0.1")
PORT = int(os.environ.get("D1_PORT", "8088"))
MAX_BODY_BYTES = int(os.environ.get("D1_MAX_BODY_BYTES", str(2 * 1024 * 1024)))
TOKEN_FILE = Path(os.environ.get("D1_TOKEN_FILE", str(Path.home() / ".config/newswire/d1-token")))

V1_TASKS = {"topic", "channel", "size"}
V2_TASKS = {"market", "format", "priority", "significance"}
REL_CRITERIA = {"financial", "incidental"}
CAND_PREFIX_RE = re.compile(r"^Candidate article:\s*")
OPT_PREFIX_RE = re.compile(r"^Same event as:\s*")

AUTH_TOKEN = os.environ.get("D1_TOKEN", "").strip()
if not AUTH_TOKEN and TOKEN_FILE.exists():
    AUTH_TOKEN = TOKEN_FILE.read_text(encoding="utf-8").strip()
if not AUTH_TOKEN:
    raise RuntimeError(f"Missing bearer token: set D1_TOKEN or create {TOKEN_FILE}")


def make_session(onnx_path: Path, threads: int) -> ort.InferenceSession:
    so = ort.SessionOptions()
    so.intra_op_num_threads = threads
    so.inter_op_num_threads = 1
    so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    return ort.InferenceSession(str(onnx_path), so, providers=["CPUExecutionProvider"])


def load_hf_fast_tok(tok_dir: Path, max_len: int = 256, pad_id: int = 0) -> Tokenizer:
    tok = Tokenizer.from_file(str(tok_dir / "tokenizer.json"))
    tok.enable_truncation(max_length=max_len)
    tok.enable_padding(pad_id=pad_id, pad_token="[PAD]")
    return tok


def load_ort_tier(model_dir: str, variant: str, tag: str, threads: int, shared_tok: Tokenizer | None = None):
    d = Path(model_dir)
    meta = json.loads((d / "meta.json").read_text(encoding="utf-8"))
    tok = shared_tok if shared_tok is not None else load_hf_fast_tok(d / "tokenizer", int(meta.get("max_len", 256)))
    sess = make_session(d / f"model_{variant}.onnx", threads)
    encs = tok.encode_batch(["warmup"])
    sess.run(["logits"], {
        "input_ids": np.array([encs[0].ids], dtype=np.int64),
        "attention_mask": np.array([encs[0].attention_mask], dtype=np.int64),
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


class FastD1Tokenizer:
    """Minimal shim implementing only the methods used by d1's prompt.encode()."""

    def __init__(self, snap_dir: Path):
        self._tok = Tokenizer.from_file(str(snap_dir / "tokenizer.json"))
        cfg = json.loads((snap_dir / "tokenizer_config.json").read_text(encoding="utf-8"))
        bos = cfg.get("bos_token")
        if isinstance(bos, dict):
            bos = bos.get("content")
        self.bos_token_id = self._tok.token_to_id(bos) if bos else self._tok.token_to_id("<|startoftext|>")
        if self.bos_token_id is None:
            raise RuntimeError("Could not resolve bos_token_id from d1 tokenizer")

    def convert_tokens_to_ids(self, token: str):
        return self._tok.token_to_id(token)

    def __call__(self, text: str, add_special_tokens: bool = False):
        return {"input_ids": self._tok.encode(text, add_special_tokens=add_special_tokens).ids}


def load_d1_prompt_module(hf_dir: Path):
    mod_root = hf_dir / "modules/transformers_modules/LiquidAI/d1_hyphen_omni_hyphen_600M"
    mod_dir = next(p for p in sorted(mod_root.iterdir()) if p.is_dir() and (p / "prompt.py").exists())
    spec = importlib.util.spec_from_file_location("d1_prompt", mod_dir / "prompt.py")
    pm = importlib.util.module_from_spec(spec)
    sys.modules["d1_prompt"] = pm
    spec.loader.exec_module(pm)
    return pm


def softmax(z: np.ndarray) -> np.ndarray:
    z = z - np.max(z)
    e = np.exp(z)
    return e / e.sum()


t0 = time.perf_counter()
TIER1_V1 = load_ort_tier(TIER1_V1_DIR, TIER1_V1_VARIANT, "v1", ORT_THREADS) if TIER1_V1_DIR else None
TIER1_V2 = None
if TIER1_V2_DIR:
    reuse = TIER1_V1["tok"] if TIER1_V1 and json.loads((Path(TIER1_V2_DIR) / "meta.json").read_text())["base_model"] == TIER1_V1["meta"]["base_model"] else None
    TIER1_V2 = load_ort_tier(TIER1_V2_DIR, TIER1_V2_VARIANT, "v2", ORT_THREADS, shared_tok=reuse)

DUP_MODEL = None
if DUP_EMBED_DIR:
    d_dir = Path(DUP_EMBED_DIR)
    dup_tok = load_hf_fast_tok(d_dir / "tokenizer", 256)
    dup_sess = make_session(d_dir / f"model_{DUP_EMBED_VARIANT}.onnx", SMALL_ORT_THREADS)
    e = dup_tok.encode_batch(["warmup", "warmup two"])
    dup_sess.run(["emb"], {
        "input_ids": np.array([x.ids for x in e], dtype=np.int64),
        "attention_mask": np.array([x.attention_mask for x in e], dtype=np.int64),
    })
    DUP_MODEL = {
        "model_id": f"bge-small-dup-{DUP_EMBED_VARIANT}",
        "tok": dup_tok,
        "sess": dup_sess,
        "lock": threading.Lock(),
    }

REL_MODEL = None
if REL_MODEL_DIR:
    r_dir = Path(REL_MODEL_DIR)
    r_tok = DUP_MODEL["tok"] if DUP_MODEL else load_hf_fast_tok(r_dir / "tokenizer", 256)
    r_sess = make_session(r_dir / f"model_{REL_MODEL_VARIANT}.onnx", SMALL_ORT_THREADS)
    e = r_tok.encode_batch(["warmup"])
    r_sess.run(["logit"], {
        "input_ids": np.array([e[0].ids], dtype=np.int64),
        "attention_mask": np.array([e[0].attention_mask], dtype=np.int64),
    })
    REL_MODEL = {
        "model_id": f"bge-small-rel-{REL_MODEL_VARIANT}",
        "tok": r_tok,
        "sess": r_sess,
        "lock": threading.Lock(),
    }

D1_PM = load_d1_prompt_module(D1_HF_DIR)
d1_snap = next((D1_HF_DIR / "hub/models--LiquidAI--d1-omni-600M/snapshots").iterdir())
D1_TOK = FastD1Tokenizer(d1_snap)
D1_TEMPS = json.loads(Path(D1_TEMPS_PATH).read_text(encoding="utf-8")) if D1_TEMPS_PATH and Path(D1_TEMPS_PATH).exists() else {}
D1_SESS = make_session(D1_ONNX_PATH, D1_ORT_THREADS)
D1_LOCK = threading.Lock()

LOAD_MS = round((time.perf_counter() - t0) * 1000, 1)
STATS_LOCK = threading.Lock()
STATS = {
    "requests": 0,
    "tier1_only": 0,
    "dup_fast": 0,
    "rel_fast": 0,
    "tier2_d1": 0,
    "errors": 0,
    "started_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
}
print(
    f"[lean-server] ready in {LOAD_MS}ms "
    f"v1={TIER1_V1['model_id'] if TIER1_V1 else None} "
    f"v2={TIER1_V2['model_id'] if TIER1_V2 else None} "
    f"dup={DUP_MODEL['model_id'] if DUP_MODEL else None}(th={DUP_THRESHOLD}) "
    f"rel={REL_MODEL['model_id'] if REL_MODEL else None} "
    f"tier2={MODEL_ID} listening on http://{HOST}:{PORT}",
    flush=True,
)


def normalize_questions(raw: dict) -> dict:
    if not isinstance(raw, dict) or not raw:
        raise ValueError("questions must be a non-empty object")
    out = {}
    for name, q in raw.items():
        if not isinstance(q, dict):
            raise ValueError(f"question {name!r} must be an object")
        out[name] = {"type": q.get("type", "choice"), **{k: v for k, v in q.items() if k != "type"}}
    return out


def can_serve(tier: dict | None, name: str, q: dict) -> bool:
    if tier is None or q.get("type", "choice") != "choice":
        return False
    criteria = q.get("criteria")
    if not isinstance(criteria, dict):
        return False
    expected = tier["task_sets"].get(name)
    return expected is not None and set(criteria.keys()) == expected


def can_serve_dup(name: str, q: dict) -> bool:
    if DUP_MODEL is None or name != "duplicate" or q.get("type", "choice") != "choice":
        return False
    crit = q.get("criteria")
    return (
        isinstance(crit, dict)
        and "new" in crit
        and len(crit) >= 2
        and all(k.startswith("same_") for k in crit if k != "new")
    )


def can_serve_rel(name: str, q: dict) -> bool:
    if REL_MODEL is None or name != "relevance" or q.get("type", "choice") != "choice":
        return False
    crit = q.get("criteria")
    return isinstance(crit, dict) and set(crit.keys()) == REL_CRITERIA


def run_ort_tier(tier: dict, text: str, qnames: list[str]) -> dict:
    meta = tier["meta"]
    with tier["lock"]:
        enc = tier["tok"].encode_batch([text])
        feed = {
            "input_ids": np.array([enc[0].ids], dtype=np.int64),
            "attention_mask": np.array([enc[0].attention_mask], dtype=np.int64),
        }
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


def run_dup_fast(state: str, q: dict) -> dict:
    crit = q["criteria"]
    same_keys = [k for k in crit.keys() if k != "new"]
    cand = CAND_PREFIX_RE.sub("", state.strip()).strip()
    opts = [OPT_PREFIX_RE.sub("", str(crit[k]).strip()).strip() for k in same_keys]
    with DUP_MODEL["lock"]:
        encs = DUP_MODEL["tok"].encode_batch([cand] + opts)
        feed = {
            "input_ids": np.array([x.ids for x in encs], dtype=np.int64),
            "attention_mask": np.array([x.attention_mask for x in encs], dtype=np.int64),
        }
        embs = DUP_MODEL["sess"].run(["emb"], feed)[0]
    sims = (embs[0:1] @ embs[1:].T)[0]
    # Smooth softmax around DUP_THRESHOLD so argmax is "new" iff max(sims) < DUP_THRESHOLD
    keys = ["new"] + same_keys
    raw_logits = np.array([DUP_THRESHOLD] + [float(s) for s in sims], dtype=np.float64) * DUP_SCALE
    probs = softmax(raw_logits)
    idx = int(np.argmax(probs))
    return {
        "choice": keys[idx],
        "confidence": round(float(probs[idx]), 6),
        "probabilities": {k: round(float(probs[keys.index(k)]), 6) for k in crit.keys()},
    }


def run_rel_fast(state: str) -> dict:
    with REL_MODEL["lock"]:
        enc = REL_MODEL["tok"].encode_batch([state])
        feed = {
            "input_ids": np.array([enc[0].ids], dtype=np.int64),
            "attention_mask": np.array([enc[0].attention_mask], dtype=np.int64),
        }
        logit = float(REL_MODEL["sess"].run(["logit"], feed)[0][0])
    p_fin = 1.0 / (1.0 + float(np.exp(-np.clip(logit, -30.0, 30.0))))
    p_inc = 1.0 - p_fin
    choice = "financial" if p_fin >= 0.5 else "incidental"
    conf = p_fin if choice == "financial" else p_inc
    return {
        "choice": choice,
        "confidence": round(conf, 6),
        "probabilities": {"financial": round(p_fin, 6), "incidental": round(p_inc, 6)},
    }


def run_d1_int8(state, questions: dict) -> tuple[dict, dict]:
    answers = {}
    in_tokens = 0
    for name, qraw in questions.items():
        q = D1_PM.as_question(qraw)
        ids, markers = D1_PM.encode(D1_TOK, "" if state is None else state, q, 16384, None, False)
        in_tokens += len(ids)
        k = len(markers)
        feed = {
            "input_ids": np.array([ids], dtype=np.int64),
            "pad_mask": np.ones((1, len(ids)), dtype=bool),
            "marker_pos": np.array([markers], dtype=np.int64),
            "marker_mask": np.ones((1, k), dtype=bool),
            "qtype": np.array([D1_PM.QTYPES[q.type]], dtype=np.int64),
        }
        with D1_LOCK:
            z = D1_SESS.run(["logits"], feed)[0][0, :q.options]
        T = float(D1_TEMPS.get(D1_PM.temperature_key(q), D1_TEMPS.get(q.type, 1.0)))
        probs = softmax(z.astype(np.float64) / T).tolist()
        ans = D1_PM.answer(q, probs[::-1] if q.type == "noul" else probs)
        if isinstance(ans.get("probabilities"), dict):
            ans["probabilities"] = {kk: round(float(vv), 6) for kk, vv in ans["probabilities"].items()}
        if "confidence" in ans and ans["confidence"] is not None:
            ans["confidence"] = round(float(ans["confidence"]), 6)
        answers[name] = ans
    return answers, {"input_tokens": in_tokens, "output_tokens": 0}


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
                "runtime": "onnx-only",
                "model": MODEL_ID,
                "tier1_v1": TIER1_V1["model_id"] if TIER1_V1 else None,
                "tier1_v2": TIER1_V2["model_id"] if TIER1_V2 else None,
                "dup_model": DUP_MODEL["model_id"] if DUP_MODEL else None,
                "rel_model": REL_MODEL["model_id"] if REL_MODEL else None,
                "ort_threads": ORT_THREADS,
                "d1_ort_threads": D1_ORT_THREADS,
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
            text = state if isinstance(state, str) else None
            v1_qs, v2_qs, dup_qs, rel_qs, d1_qs = [], [], {}, {}, {}
            if text is not None:
                for name, q in questions.items():
                    if name in V1_TASKS and can_serve(TIER1_V1, name, q):
                        v1_qs.append(name)
                    elif name in V2_TASKS and can_serve(TIER1_V2, name, q):
                        v2_qs.append(name)
                    elif can_serve_dup(name, q):
                        dup_qs[name] = q
                    elif can_serve_rel(name, q):
                        rel_qs[name] = q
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
            for name, q in dup_qs.items():
                answers[name] = run_dup_fast(text, q)
            if dup_qs:
                used_models.append(DUP_MODEL["model_id"])
            for name in rel_qs:
                answers[name] = run_rel_fast(text)
            if rel_qs:
                used_models.append(REL_MODEL["model_id"])
            if d1_qs:
                d1_ans, usage = run_d1_int8(state, d1_qs)
                answers.update(d1_ans)
                used_models.append(MODEL_ID)

            ordered = {name: answers[name] for name in questions if name in answers}
            latency_ms = round((time.perf_counter() - started) * 1000, 1)
            with STATS_LOCK:
                STATS["requests"] += 1
                if dup_qs:
                    STATS["dup_fast"] += 1
                if rel_qs:
                    STATS["rel_fast"] += 1
                if d1_qs:
                    STATS["tier2_d1"] += 1
                elif not dup_qs and not rel_qs:
                    STATS["tier1_only"] += 1
            model_tag = "+".join(used_models)
            print(f"[lean] ok m={model_tag} qs={','.join(questions.keys())} {latency_ms}ms", flush=True)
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
