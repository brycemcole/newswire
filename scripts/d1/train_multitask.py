"""Train a tiny, ultra-fast multi-task encoder (all 7 Newswire tasks in ONE pass)."""
import gzip
import json
import math
import os
import random
import sys
import time
from collections import Counter, defaultdict
from pathlib import Path

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F
from transformers import AutoConfig, AutoModel, AutoTokenizer

WORK = Path(sys.argv[1])
MODEL_NAME = sys.argv[2]
SLUG = sys.argv[3]
EPOCHS = int(os.environ.get("MT_EPOCHS", "4"))
BATCH_SIZE = int(os.environ.get("MT_BATCH", "64"))
GRAD_ACCUM = max(1, int(os.environ.get("MT_GRAD_ACCUM", "1")))
LR = float(os.environ.get("MT_LR", "4e-5"))
MAX_LEN = int(os.environ.get("MT_MAX_LEN", "256"))
DTYPE_MODE = os.environ.get("MT_DTYPE", "auto")
SEED = 42

random.seed(SEED)
torch.manual_seed(SEED)
device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
has_bf16 = device.type == "cuda" and torch.cuda.get_device_capability(0)[0] >= 8
if DTYPE_MODE == "fp32" or device.type != "cuda":
    use_amp = False
    amp_dtype = torch.float32
else:
    use_amp = True
    amp_dtype = torch.bfloat16 if has_bf16 else torch.float16
use_scaler = use_amp and amp_dtype == torch.float16
scaler = torch.amp.GradScaler("cuda", enabled=use_scaler)

tasks = json.loads((WORK / "tasks.json").read_text())
task_names = list(tasks.keys())
task_to_id = {t: i for i, t in enumerate(task_names)}
label_to_id = {t: {k: i for i, k in enumerate(ks)} for t, ks in tasks.items()}

class MultiTaskClassifier(nn.Module):
    def __init__(self, model_name, tasks_map):
        super().__init__()
        cfg = AutoConfig.from_pretrained(model_name)
        if hasattr(cfg, "reference_compile"):
            cfg.reference_compile = False
        try:
            self.backbone = AutoModel.from_pretrained(model_name, config=cfg, attn_implementation="eager")
        except (TypeError, ValueError):
            self.backbone = AutoModel.from_pretrained(model_name, config=cfg)
        d = cfg.hidden_size
        self.drop = nn.Dropout(0.1)
        self.heads = nn.ModuleDict({t: nn.Linear(d, len(ks)) for t, ks in tasks_map.items()})

    def pool(self, input_ids, attention_mask):
        out = self.backbone(input_ids=input_ids, attention_mask=attention_mask).last_hidden_state
        mask = attention_mask.unsqueeze(-1).to(out.dtype)
        return (out * mask).sum(dim=1) / mask.sum(dim=1).clamp(min=1e-6)

    def forward_all(self, input_ids, attention_mask):
        h = self.drop(self.pool(input_ids, attention_mask))
        return {t: head(h) for t, head in self.heads.items()}

class MultiTaskONNXWrapper(nn.Module):
    """Single forward pass returns ALL 7 task logits concatenated in fixed task_names order."""
    def __init__(self, mt, order):
        super().__init__()
        self.mt = mt
        self.order = order

    def forward(self, input_ids, attention_mask):
        out = self.mt.backbone(input_ids=input_ids, attention_mask=attention_mask).last_hidden_state
        mask = attention_mask.unsqueeze(-1).to(out.dtype)
        h = (out * mask).sum(dim=1) / mask.sum(dim=1).clamp(min=1e-6)
        return torch.cat([self.mt.heads[t](h) for t in self.order], dim=-1)

tok = AutoTokenizer.from_pretrained(MODEL_NAME)
model = MultiTaskClassifier(MODEL_NAME, tasks).to(device)
n_params = sum(p.numel() for p in model.parameters()) / 1e6
print(f"[mt:{SLUG}] model={MODEL_NAME} params={n_params:.1f}M device={device} amp={amp_dtype} max_len={MAX_LEN}", flush=True)

# Merge rows with identical text into multi-task dicts so each headline passes through backbone ONCE during training!
def load_rows(path):
    gz = Path(str(path) + ".gz")
    opener = (lambda: gzip.open(gz, "rt", encoding="utf-8")) if (not path.exists() and gz.exists()) else (lambda: open(path, encoding="utf-8"))
    with opener() as f:
        raw = [json.loads(l) for l in f if l.strip()]
    grouped = {}
    for r in raw:
        st = r["state"]
        t = r["task"]
        if t not in tasks:
            continue
        g = grouped.setdefault(st, {"state": st, "labels": {}, "soft": {}, "weights": {}})
        # Keep highest-weight label per (state, task) — jev_log (2.5x) wins!
        w = float(r.get("weight", 1.0))
        if t not in g["weights"] or w >= g["weights"][t]:
            g["labels"][t] = label_to_id[t][r["label"]]
            g["weights"][t] = w
            if r.get("soft"):
                g["soft"][t] = [float(v) for v in r["soft"]]
            else:
                g["soft"].pop(t, None)
    rows = list(grouped.values())
    # Pre-tokenize
    texts = [r["state"] for r in rows]
    enc = tok(texts, truncation=True, max_length=MAX_LEN, padding=False)
    for r, ids in zip(rows, enc["input_ids"]):
        r["ids"] = ids
    return rows

def compute_class_weights(train_rows):
    cw = {}
    for t in task_names:
        cnt = Counter(r["labels"][t] for r in train_rows if t in r["labels"])
        total = sum(cnt.values())
        k = len(tasks[t])
        # Mild sqrt inverse-frequency weighting so rare classes stay sharp without destroying calibration!
        ws = []
        for i in range(k):
            c = cnt.get(i, 0)
            ws.append(min(3.5, math.sqrt(total / (k * max(c, 1)))))
        # Normalize mean weight to 1.0
        mw = sum(ws) / len(ws)
        cw[t] = torch.tensor([w / mw for w in ws], dtype=torch.float32, device=device)
    return cw

t0 = time.perf_counter()
train_rows = load_rows(WORK / "train.jsonl")
cal_rows = load_rows(WORK / "cal.jsonl")
bench = json.loads((WORK / "bench_data.json").read_text())
bench_enc = {}
for task in ["topic", "market", "format"]:
    items = bench["samples"][task]
    e = tok([x["state"] for x in items], truncation=True, max_length=MAX_LEN, padding=False)
    bench_enc[task] = [{"ids": ids, "y": label_to_id[task][x["label"]]} for x, ids in zip(items, e["input_ids"])]
print(f"[mt:{SLUG}] loaded grouped train={len(train_rows)} cal={len(cal_rows)} in {time.perf_counter()-t0:.1f}s", flush=True)

cls_weights = compute_class_weights(train_rows)

def collate(batch):
    ml = max(len(r["ids"]) for r in batch)
    pad_id = tok.pad_token_id if tok.pad_token_id is not None else 0
    ids = torch.full((len(batch), ml), pad_id, dtype=torch.long, device=device)
    mask = torch.zeros((len(batch), ml), dtype=torch.long, device=device)
    for i, r in enumerate(batch):
        n = len(r["ids"])
        ids[i, :n] = torch.tensor(r["ids"], dtype=torch.long, device=device)
        mask[i, :n] = 1
    return ids, mask

def make_batches(rows, bs, shuffle=True):
    pool = list(rows)
    if shuffle:
        random.shuffle(pool)
    batches = []
    chunk = bs * 32
    for s in range(0, len(pool), chunk):
        part = sorted(pool[s:s+chunk], key=lambda x: len(x["ids"]), reverse=True)
        for j in range(0, len(part), bs):
            batches.append(part[j:j+bs])
    if shuffle:
        random.shuffle(batches)
    return batches

def f1_class(yt, yp, c):
    tp = sum(1 for t, p in zip(yt, yp) if t == c and p == c)
    fp = sum(1 for t, p in zip(yt, yp) if t != c and p == c)
    fn = sum(1 for t, p in zip(yt, yp) if t == c and p != c)
    pr = tp/(tp+fp) if tp+fp else 0.0
    rc = tp/(tp+fn) if tp+fn else 0.0
    return 2*pr*rc/(pr+rc) if pr+rc else 0.0

def ece(corr, confs, bins=10):
    n = len(corr); tot = 0.0
    for b in range(bins):
        lo, hi = b/bins, (b+1)/bins
        idx = [i for i, c in enumerate(confs) if (lo <= c < hi) or (b == bins-1 and c == 1.0)]
        if idx:
            tot += (len(idx)/n)*abs(sum(corr[i] for i in idx)/len(idx) - sum(confs[i] for i in idx)/len(idx))
    return tot

@torch.no_grad()
def predict_logits(rows, task_filter=None, bs=128):
    model.eval()
    # Preserve order
    order = sorted(range(len(rows)), key=lambda i: len(rows[i]["ids"]), reverse=True)
    out = [None] * len(rows)
    for s in range(0, len(order), bs):
        idxs = order[s:s+bs]
        batch = [rows[i] for i in idxs]
        ids, mask = collate(batch)
        with torch.amp.autocast(device.type, dtype=amp_dtype, enabled=use_amp):
            logits = model.forward_all(ids, mask)
        if task_filter:
            z = logits[task_filter].float().cpu()
            for j, oi in enumerate(idxs):
                out[oi] = z[j]
        else:
            zc = {t: v.float().cpu() for t, v in logits.items()}
            for j, oi in enumerate(idxs):
                out[oi] = {t: zc[t][j] for t in task_names}
    return out

def fit_temps_and_eval(tag):
    cal_logits = predict_logits(cal_rows)
    temps = {}
    cal_hits = cal_tot = 0
    cal_by_task = {}
    for t in task_names:
        zs, ys = [], []
        for r, lo in zip(cal_rows, cal_logits):
            if t in r["labels"]:
                zs.append(lo[t]); ys.append(r["labels"][t])
        Z = torch.stack(zs); Y = torch.tensor(ys, dtype=torch.long)
        best_t, best_nll = 1.0, 1e9
        for cand in [0.4 + 0.05 * i for i in range(63)]:
            nll = F.cross_entropy(Z / cand, Y).item()
            if nll < best_nll:
                best_nll, best_t = nll, cand
        temps[t] = round(best_t, 4)
        preds = (Z / best_t).argmax(-1).tolist()
        t_acc = sum(1 for y, p in zip(ys, preds) if y == p) / max(1, len(ys))
        present = sorted(set(ys))
        t_mf1 = sum(f1_class(ys, preds, c) for c in present) / max(1, len(present))
        cal_by_task[t] = {"acc": round(t_acc, 4), "macro_f1": round(t_mf1, 4), "n": len(ys)}
        cal_hits += sum(1 for y, p in zip(ys, preds) if y == p)
        cal_tot += len(ys)
    cal_acc = cal_hits / max(1, cal_tot)
    cal_mean_acc = sum(v["acc"] for v in cal_by_task.values()) / len(cal_by_task)
    cal_mean_f1 = sum(v["macro_f1"] for v in cal_by_task.values()) / len(cal_by_task)
    cal_score = 0.5 * (cal_mean_acc + cal_mean_f1)

    # Evaluate strictly on held-out 462-item bench_data.json
    res = {}; accs, f1s = [], []
    for task in ["topic", "market", "format"]:
        items = bench_enc[task]
        logits = predict_logits(items, task_filter=task)
        T = temps[task]
        yt, yp, confs, corr = [], [], [], []
        for x, z in zip(items, logits):
            p = (z / T).softmax(-1)
            pred = int(p.argmax().item())
            yt.append(x["y"]); yp.append(pred)
            confs.append(float(p[pred].item())); corr.append(1 if pred == x["y"] else 0)
        acc = sum(corr)/len(corr)
        mf1 = sum(f1_class(yt, yp, c) for c in sorted(set(yt))) / len(set(yt))
        p70 = [i for i, c in enumerate(confs) if c >= 0.7]
        p70_acc = sum(corr[i] for i in p70)/len(p70) if p70 else None
        extra = {}
        if task == "topic":
            oi = tasks["topic"].index("off-topic")
            extra["bin_f1"] = round(f1_class([0 if y==oi else 1 for y in yt], [0 if y==oi else 1 for y in yp], 1), 4)
        elif task == "market":
            extra["pred_dist"] = dict(Counter(tasks["market"][p] for p in yp))
        res[task] = {"acc": round(acc, 4), "macro_f1": round(mf1, 4), "ece": round(ece(corr, confs), 4), "p70": round(p70_acc, 4) if p70_acc else None, "cov": round(len(p70)/len(items), 4), **extra}
        accs.append(acc); f1s.append(mf1)
    res["mean_acc"] = round(sum(accs)/3, 4)
    res["mean_macro_f1"] = round(sum(f1s)/3, 4)
    res["cal_acc"] = round(cal_acc, 4)
    res["cal_score"] = round(cal_score, 4)
    res["cal_by_task"] = cal_by_task
    print(f"[{SLUG}:{tag}] cal_score={cal_score:.4f}(acc={cal_acc:.4f},mAcc={cal_mean_acc:.4f},mF1={cal_mean_f1:.4f}) "
          f"mean_acc={res['mean_acc']:.4f} mean_f1={res['mean_macro_f1']:.4f} "
          f"topic={res['topic']['acc']:.4f}(binF1={res['topic']['bin_f1']:.4f},p70={res['topic']['p70']},cov={res['topic']['cov']}) "
          f"mkt={res['market']['acc']:.4f}(ece={res['market']['ece']:.4f},p70={res['market']['p70']},cov={res['market']['cov']},dist={res['market']['pred_dist']}) "
          f"fmt={res['format']['acc']:.4f}(p70={res['format']['p70']},cov={res['format']['cov']})", flush=True)
    return res, temps

opt = torch.optim.AdamW(model.parameters(), lr=LR, weight_decay=0.01)
steps_per_ep = math.ceil(math.ceil(len(train_rows) / BATCH_SIZE) / GRAD_ACCUM)
total_steps = steps_per_ep * EPOCHS
warmup = max(20, int(0.06 * total_steps))
def lr_fn(s):
    if s < warmup: return (s + 1) / warmup
    prog = (s - warmup) / max(1, total_steps - warmup)
    return 0.05 + 0.95 * 0.5 * (1.0 + math.cos(math.pi * prog))
sched = torch.optim.lr_scheduler.LambdaLR(opt, lr_fn)

best_cal = -1.0
best_ep = 0
best_sd = None
best_temps = None
history = {}

for ep in range(1, EPOCHS + 1):
    model.train()
    batches = make_batches(train_rows, BATCH_SIZE, shuffle=True)
    tot_loss = 0.0; n_b = 0; t0 = time.perf_counter()
    opt.zero_grad(set_to_none=True)
    for bi, b in enumerate(batches):
        ids, mask = collate(b)
        with torch.amp.autocast(device.type, dtype=amp_dtype, enabled=use_amp):
            logits = model.forward_all(ids, mask)
            loss_sum = torch.zeros((), device=device, dtype=torch.float32)
            cnt = 0.0
            for t in task_names:
                idxs = [i for i, r in enumerate(b) if t in r["labels"]]
                if not idxs:
                    continue
                zt = logits[t][idxs].float()
                ws = torch.tensor([b[i]["weights"][t] for i in idxs], device=device, dtype=torch.float32)
                soft_mask = [t in b[i]["soft"] for i in idxs]
                hard_pos = [j for j, sm in enumerate(soft_mask) if not sm]
                soft_pos = [j for j, sm in enumerate(soft_mask) if sm]
                if hard_pos:
                    zh = zt[hard_pos]
                    yh = torch.tensor([b[idxs[j]]["labels"][t] for j in hard_pos], device=device, dtype=torch.long)
                    wh = ws[hard_pos]
                    li = F.cross_entropy(zh, yh, weight=cls_weights[t], reduction="none", label_smoothing=0.03)
                    loss_sum = loss_sum + (li * wh).sum()
                    cnt += float(wh.sum().item())
                if soft_pos:
                    zs = zt[soft_pos]
                    ys = torch.tensor([b[idxs[j]]["soft"][t] for j in soft_pos], device=device, dtype=torch.float32)
                    wsv = ws[soft_pos]
                    li = F.kl_div(F.log_softmax(zs, dim=-1), ys, reduction="none").sum(-1)
                    loss_sum = loss_sum + (li * wsv).sum()
                    cnt += float(wsv.sum().item())
            loss = loss_sum / max(cnt, 1e-6)
        lv = float(loss.item())
        if not math.isfinite(lv):
            raise RuntimeError(f"Non-finite loss at ep{ep} batch {bi}: {lv} (try MT_DTYPE=fp32)")
        scaler.scale(loss / GRAD_ACCUM).backward()
        tot_loss += lv; n_b += 1
        if (bi + 1) % GRAD_ACCUM == 0 or (bi + 1) == len(batches):
            scaler.unscale_(opt)
            torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
            scaler.step(opt); scaler.update(); sched.step()
            opt.zero_grad(set_to_none=True)
    print(f"[{SLUG}:ep{ep}] train_loss={tot_loss/max(1,n_b):.4f} elapsed={time.perf_counter()-t0:.1f}s", flush=True)
    res, temps = fit_temps_and_eval(f"ep{ep}")
    history[f"ep{ep}"] = {"metrics": res, "temps": temps}
    if res["cal_score"] > best_cal:
        best_cal = res["cal_score"]
        best_ep = ep
        best_temps = dict(temps)
        best_sd = {k: v.detach().cpu().clone() for k, v in model.state_dict().items()}

# Restore best epoch & export ONNX (fp32 + dynamic int8)
model.load_state_dict(best_sd)
model.eval()
out_dir = WORK / SLUG
out_dir.mkdir(parents=True, exist_ok=True)
tok.save_pretrained(out_dir / "tokenizer")

offsets = {}
pos = 0
for t in task_names:
    offsets[t] = [pos, pos + len(tasks[t])]
    pos += len(tasks[t])

wrap = MultiTaskONNXWrapper(model, task_names).cpu().eval()
d_ids = torch.randint(10, 500, (2, 64), dtype=torch.long)
d_mask = torch.ones((2, 64), dtype=torch.long)
with torch.no_grad():
    pt_ref = wrap(d_ids, d_mask).numpy()
fp32_onnx = out_dir / "model_fp32.onnx"
int8_onnx = out_dir / "model_int8.onnx"
torch.onnx.export(
    wrap, (d_ids, d_mask), str(fp32_onnx),
    input_names=["input_ids", "attention_mask"], output_names=["logits"],
    dynamic_axes={"input_ids": {0: "batch", 1: "seq"}, "attention_mask": {0: "batch", 1: "seq"}, "logits": {0: "batch"}},
    opset_version=18, dynamo=False,
)
import onnxruntime as ort
from onnxruntime.quantization import QuantType, quantize_dynamic
quantize_dynamic(str(fp32_onnx), str(int8_onnx), weight_type=QuantType.QInt8, op_types_to_quantize=["MatMul"])

def eval_onnx(onnx_path):
    so = ort.SessionOptions()
    so.intra_op_num_threads = 4
    sess = ort.InferenceSession(str(onnx_path), so, providers=["CPUExecutionProvider"])
    ref_out = sess.run(["logits"], {"input_ids": d_ids.numpy(), "attention_mask": d_mask.numpy()})[0]
    max_diff = float(np.max(np.abs(ref_out - pt_ref)))
    res = {"max_diff": round(max_diff, 6)}
    accs, f1s = [], []
    pad_id = tok.pad_token_id if tok.pad_token_id is not None else 0
    for task in ["topic", "market", "format"]:
        items = bench_enc[task]
        s0, s1 = offsets[task]
        T = best_temps[task]
        yt, yp, confs, corr = [], [], [], []
        for s in range(0, len(items), 32):
            b = items[s:s+32]
            ml = max(len(x["ids"]) for x in b)
            ids_np = np.full((len(b), ml), pad_id, dtype=np.int64)
            mask_np = np.zeros((len(b), ml), dtype=np.int64)
            for i, x in enumerate(b):
                n = len(x["ids"]); ids_np[i, :n] = x["ids"]; mask_np[i, :n] = 1
            out = sess.run(["logits"], {"input_ids": ids_np, "attention_mask": mask_np})[0][:, s0:s1]
            for x, z in zip(b, out):
                zt = z / T
                zt = np.exp(zt - np.max(zt))
                p = zt / zt.sum()
                pred = int(np.argmax(p))
                yt.append(x["y"]); yp.append(pred)
                confs.append(float(p[pred])); corr.append(1 if pred == x["y"] else 0)
        acc = sum(corr)/len(corr)
        mf1 = sum(f1_class(yt, yp, c) for c in sorted(set(yt))) / len(set(yt))
        p70 = [i for i, c in enumerate(confs) if c >= 0.7]
        p70_acc = sum(corr[i] for i in p70)/len(p70) if p70 else None
        extra = {}
        if task == "topic":
            oi = tasks["topic"].index("off-topic")
            extra["bin_f1"] = round(f1_class([0 if y==oi else 1 for y in yt], [0 if y==oi else 1 for y in yp], 1), 4)
        elif task == "market":
            extra["pred_dist"] = dict(Counter(tasks["market"][p] for p in yp))
        res[task] = {"acc": round(acc, 4), "macro_f1": round(mf1, 4), "ece": round(ece(corr, confs), 4), "p70": round(p70_acc, 4) if p70_acc else None, "cov": round(len(p70)/len(items), 4), **extra}
        accs.append(acc); f1s.append(mf1)
    res["mean_acc"] = round(sum(accs)/3, 4)
    res["mean_macro_f1"] = round(sum(f1s)/3, 4)
    return res

onnx_fp32_res = eval_onnx(fp32_onnx)
onnx_int8_res = eval_onnx(int8_onnx)
print(f"[{SLUG}:onnx_fp32] diff={onnx_fp32_res['max_diff']} mean_acc={onnx_fp32_res['mean_acc']:.4f} mean_f1={onnx_fp32_res['mean_macro_f1']:.4f} "
      f"topic={onnx_fp32_res['topic']['acc']:.4f} mkt={onnx_fp32_res['market']['acc']:.4f} fmt={onnx_fp32_res['format']['acc']:.4f}", flush=True)
print(f"[{SLUG}:onnx_int8] diff={onnx_int8_res['max_diff']} mean_acc={onnx_int8_res['mean_acc']:.4f} mean_f1={onnx_int8_res['mean_macro_f1']:.4f} "
      f"topic={onnx_int8_res['topic']['acc']:.4f} mkt={onnx_int8_res['market']['acc']:.4f} fmt={onnx_int8_res['format']['acc']:.4f}", flush=True)

meta = {
    "slug": SLUG, "base_model": MODEL_NAME, "params_m": round(n_params, 1), "max_len": MAX_LEN,
    "best_ep": best_ep, "best_cal_score": round(best_cal, 4),
    "tasks": tasks, "offsets": offsets, "temps": best_temps,
    "history": history,
    "onnx_fp32": onnx_fp32_res,
    "onnx_int8": onnx_int8_res,
    "fp32_mb": round(fp32_onnx.stat().st_size / 1e6, 1),
    "int8_mb": round(int8_onnx.stat().st_size / 1e6, 1),
}
(out_dir / "meta.json").write_text(json.dumps(meta, indent=2) + "\n")
print(f"[{SLUG}] EXPORTED fp32={meta['fp32_mb']}MB int8={meta['int8_mb']}MB best_ep={best_ep} best_cal_score={best_cal:.4f}", flush=True)
