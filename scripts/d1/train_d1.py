import gc
import importlib
import json
import math
import os
import random
import sys
import time
from collections import Counter, defaultdict
from pathlib import Path

import torch
import torch.nn.functional as F
from safetensors.torch import save_file
from transformers import AutoModel

WORK = Path(sys.argv[1]) if len(sys.argv) > 1 else Path("/content/d1ft")
EPOCHS = int(os.environ.get("D1_EPOCHS", "2"))
BATCH_SIZE = int(os.environ.get("D1_BATCH", "16"))
GRAD_ACCUM = int(os.environ.get("D1_ACCUM", "2"))
LR = float(os.environ.get("D1_LR", "2e-5"))
MAX_LEN = int(os.environ.get("D1_MAX_LEN", "1536"))
LABEL_SMOOTH = float(os.environ.get("D1_LS", "0.03"))
SEED = 42

random.seed(SEED)
torch.manual_seed(SEED)
device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
has_bf16 = device.type == "cuda" and torch.cuda.get_device_capability(0)[0] >= 8
amp_dtype = torch.bfloat16 if has_bf16 else torch.float16
use_scaler = device.type == "cuda" and amp_dtype == torch.float16
scaler = torch.amp.GradScaler("cuda", enabled=use_scaler)
print(f"[ft] work={WORK} device={device} amp={amp_dtype} scaler={use_scaler} epochs={EPOCHS} bs={BATCH_SIZE}x{GRAD_ACCUM} lr={LR}", flush=True)

t0 = time.perf_counter()
model = AutoModel.from_pretrained("LiquidAI/d1-omni-600M", trust_remote_code=True, device_map="cpu")
model.vision = None
model.audio = None
tok = model.tokenizer
prompt_mod = importlib.import_module(model.__class__.__module__.rsplit(".", 1)[0] + ".prompt")
encode = prompt_mod.encode
as_question = prompt_mod.as_question
QTYPES = prompt_mod.QTYPES
temperature_key = prompt_mod.temperature_key
orig_temps = dict(model.config.temperatures)
model.to(device)
gc.collect()
if device.type == "cuda":
    torch.cuda.empty_cache()
print(f"[ft] loaded text-only model in {time.perf_counter()-t0:.1f}s orig_temps={orig_temps}", flush=True)

schemas = json.loads((WORK / "schemas.json").read_text())

def prep_row(r):
    qdef = r.get("question") or schemas[r["qkey"]]
    q = as_question({"type": qdef.get("type", "choice"), "instructions": qdef["instructions"], "criteria": qdef["criteria"]})
    names = list(q.criteria.keys())
    ids, markers = encode(tok, r["state"], q, MAX_LEN)
    if r.get("soft"):
        target = [float(r["soft"].get(k, 0.0)) for k in names]
        s = sum(target)
        target = [v / s for v in target] if s > 0 else [1.0 / len(names)] * len(names)
        is_soft = True
        y = names.index(r["label"])
    else:
        y = names.index(r["label"])
        target = None
        is_soft = False
    return {
        "ids": ids,
        "markers": markers,
        "qtype": QTYPES[q.type],
        "tkey": temperature_key(q),
        "task": r["task"],
        "y": y,
        "soft": target,
        "is_soft": is_soft,
        "w": float(r.get("weight", 1.0)),
        "k": len(names),
        "names": names,
    }

def prep_bench(bench_data):
    out = {}
    for task, items in bench_data["samples"].items():
        qdef = bench_data["questions"][task][task]
        q = as_question({"type": "choice", **qdef})
        names = list(q.criteria.keys())
        rows = []
        for it in items:
            ids, markers = encode(tok, it["state"], q, MAX_LEN)
            rows.append({
                "ids": ids, "markers": markers, "qtype": QTYPES[q.type], "tkey": temperature_key(q),
                "task": task, "y": names.index(it["label"]), "label": it["label"], "k": len(names), "names": names,
            })
        out[task] = rows
    return out

t1 = time.perf_counter()
train_raw = [json.loads(l) for l in (WORK / "train.jsonl").open(encoding="utf-8") if l.strip()]
cal_raw = [json.loads(l) for l in (WORK / "cal.jsonl").open(encoding="utf-8") if l.strip()]
bench_raw = json.loads((WORK / "bench_data.json").read_text())

train_items = []
skipped = 0
for r in train_raw:
    try:
        train_items.append(prep_row(r))
    except Exception:
        skipped += 1
cal_items = []
for r in cal_raw:
    try:
        cal_items.append(prep_row(r))
    except Exception:
        skipped += 1
bench_items = prep_bench(bench_raw)
print(f"[ft] tokenized train={len(train_items)} cal={len(cal_items)} skipped={skipped} in {time.perf_counter()-t1:.1f}s", flush=True)

def collate(batch):
    B = len(batch)
    max_l = max(len(x["ids"]) for x in batch)
    max_k = max(len(x["markers"]) for x in batch)
    ids = torch.zeros(B, max_l, dtype=torch.long, device=device)
    pad = torch.zeros(B, max_l, dtype=torch.bool, device=device)
    mpos = torch.zeros(B, max_k, dtype=torch.long, device=device)
    mmask = torch.zeros(B, max_k, dtype=torch.bool, device=device)
    qtype = torch.tensor([x["qtype"] for x in batch], dtype=torch.long, device=device)
    prefix = torch.zeros(B, dtype=torch.long, device=device)
    for i, x in enumerate(batch):
        n = len(x["ids"])
        ids[i, :n] = torch.tensor(x["ids"], dtype=torch.long, device=device)
        pad[i, :n] = True
        k = len(x["markers"])
        mpos[i, :k] = torch.tensor(x["markers"], dtype=torch.long, device=device)
        mmask[i, :k] = True
    return ids, pad, prefix, mpos, mmask, qtype

def forward_logits(batch):
    ids, pad, prefix, mpos, mmask, qtype = collate(batch)
    h = model.encoder.embed_tokens(ids)
    h = model.encoder(h, pad, prefix)
    return model.head(h, pad, mpos, mmask, qtype)

def make_batches(items, bs, shuffle=True, max_tokens=2800):
    pool = list(items)
    if shuffle:
        random.shuffle(pool)
    batches = []
    chunk = bs * 64
    for start in range(0, len(pool), chunk):
        part = sorted(pool[start:start + chunk], key=lambda x: len(x["ids"]), reverse=True)
        cur, cur_max = [], 0
        for x in part:
            l = len(x["ids"])
            new_max = max(cur_max, l)
            if cur and (len(cur) >= bs or (len(cur) + 1) * new_max > max_tokens):
                batches.append(cur)
                cur, cur_max = [x], l
            else:
                cur.append(x)
                cur_max = new_max
        if cur:
            batches.append(cur)
    if shuffle:
        random.shuffle(batches)
    return batches

def f1_class(y_true, y_pred, cls):
    tp = sum(1 for t, p in zip(y_true, y_pred) if t == cls and p == cls)
    fp = sum(1 for t, p in zip(y_true, y_pred) if t != cls and p == cls)
    fn = sum(1 for t, p in zip(y_true, y_pred) if t == cls and p != cls)
    pr = tp / (tp + fp) if (tp + fp) else 0.0
    rc = tp / (tp + fn) if (tp + fn) else 0.0
    return 2 * pr * rc / (pr + rc) if (pr + rc) else 0.0

def ece(corrects, confs, bins=10):
    n = len(corrects)
    tot = 0.0
    for b in range(bins):
        lo, hi = b / bins, (b + 1) / bins
        idx = [i for i, c in enumerate(confs) if (lo <= c < hi) or (b == bins - 1 and c == 1.0)]
        if not idx:
            continue
        tot += (len(idx) / n) * abs(sum(corrects[i] for i in idx) / len(idx) - sum(confs[i] for i in idx) / len(idx))
    return tot

@torch.no_grad()
def collect_logits(items, bs=32):
    model.eval()
    out = []
    for b in make_batches(items, bs, shuffle=False, max_tokens=16384):
        with torch.amp.autocast(device.type, dtype=amp_dtype, enabled=(device.type == "cuda")):
            z = forward_logits(b)
        for i, x in enumerate(b):
            out.append((x, z[i, :x["k"]].float().cpu()))
    return out

def fit_temperatures(cal_pairs):
    by_key = defaultdict(list)
    for x, z in cal_pairs:
        by_key[x["tkey"]].append((z, x["y"]))
    temps = dict(orig_temps)
    for tkey, pairs in sorted(by_key.items()):
        zs = torch.nn.utils.rnn.pad_sequence([p[0] for p in pairs], batch_first=True, padding_value=-1e4)
        ys = torch.tensor([p[1] for p in pairs], dtype=torch.long)
        # Grid + fine search over T in [0.4, 3.5]
        best_t, best_nll = 1.0, 1e9
        for cand in [0.4 + 0.05 * i for i in range(63)]:
            nll = F.cross_entropy(zs / cand, ys).item()
            if nll < best_nll:
                best_nll, best_t = nll, cand
        temps[tkey] = round(best_t, 4)
        print(f"  [temp] {tkey}: n={len(pairs)} T={best_t:.4f} nll={best_nll:.4f}", flush=True)
    return temps

def evaluate(tag, temps):
    bench_out = {}
    accs, f1s = [], []
    for task, rows in bench_items.items():
        pairs = collect_logits(rows, bs=32)
        y_true, y_pred, confs, corrects = [], [], [], []
        for x, z in pairs:
            T = temps.get(x["tkey"], 1.0)
            p = (z / T).softmax(-1)
            pred = int(p.argmax().item())
            y_true.append(x["y"])
            y_pred.append(pred)
            confs.append(float(p[pred].item()))
            corrects.append(1 if pred == x["y"] else 0)
        acc = sum(corrects) / len(corrects)
        classes = sorted(set(y_true))
        mf1 = sum(f1_class(y_true, y_pred, c) for c in classes) / len(classes)
        p70 = [i for i, c in enumerate(confs) if c >= 0.7]
        p70_acc = sum(corrects[i] for i in p70) / len(p70) if p70 else None
        extra = {}
        if task == "topic":
            off_idx = rows[0]["names"].index("off-topic")
            bt = [0 if y == off_idx else 1 for y in y_true]
            bp = [0 if y == off_idx else 1 for y in y_pred]
            extra["on_topic_bin_f1"] = round(f1_class(bt, bp, 1), 4)
            extra["on_topic_bin_acc"] = round(sum(1 for a, b in zip(bt, bp) if a == b) / len(bt), 4)
        elif task == "market":
            none_idx = rows[0]["names"].index("none")
            bt = [0 if y == none_idx else 1 for y in y_true]
            bp = [0 if y == none_idx else 1 for y in y_pred]
            extra["moving_bin_f1"] = round(f1_class(bt, bp, 1), 4)
            extra["pred_dist"] = dict(Counter(rows[0]["names"][p] for p in y_pred))
        elif task == "format":
            news_idx = rows[0]["names"].index("news")
            extra["news_f1"] = round(f1_class(y_true, y_pred, news_idx), 4)
        bench_out[task] = {
            "acc": round(acc, 4), "macro_f1": round(mf1, 4), "ece": round(ece(corrects, confs), 4),
            "pass_0_7_frac": round(len(p70) / len(rows), 4),
            "pass_0_7_acc": round(p70_acc, 4) if p70_acc is not None else None,
            **extra,
        }
        accs.append(acc); f1s.append(mf1)
    bench_out["mean_acc"] = round(sum(accs) / len(accs), 4)
    bench_out["mean_macro_f1"] = round(sum(f1s) / len(f1s), 4)
    print(f"[eval:{tag}] mean_acc={bench_out['mean_acc']:.4f} mean_f1={bench_out['mean_macro_f1']:.4f} "
          f"topic={bench_out['topic']['acc']:.4f}(binF1={bench_out['topic']['on_topic_bin_f1']:.4f},p70={bench_out['topic']['pass_0_7_acc']},cov={bench_out['topic']['pass_0_7_frac']}) "
          f"mkt={bench_out['market']['acc']:.4f}(ece={bench_out['market']['ece']:.4f},p70={bench_out['market']['pass_0_7_acc']},cov={bench_out['market']['pass_0_7_frac']}) "
          f"fmt={bench_out['format']['acc']:.4f}(p70={bench_out['format']['pass_0_7_acc']},cov={bench_out['format']['pass_0_7_frac']})", flush=True)
    return bench_out

metrics = {"zero_shot": evaluate("zero_shot", orig_temps)}

params = [p for p in list(model.encoder.parameters()) + list(model.head.parameters()) if p.requires_grad]
optimizer = torch.optim.AdamW(params, lr=LR, weight_decay=0.01)
steps_per_epoch = math.ceil(len(train_items) / (BATCH_SIZE * GRAD_ACCUM))
total_steps = steps_per_epoch * EPOCHS
warmup_steps = max(10, int(0.05 * total_steps))

def lr_mult(step):
    if step < warmup_steps:
        return (step + 1) / warmup_steps
    prog = (step - warmup_steps) / max(1, total_steps - warmup_steps)
    return 0.05 + 0.95 * 0.5 * (1.0 + math.cos(math.pi * prog))

scheduler = torch.optim.lr_scheduler.LambdaLR(optimizer, lr_mult)
best_score = -1.0
best_state = None
best_temps = dict(orig_temps)
global_step = 0

for ep in range(1, EPOCHS + 1):
    model.train()
    batches = make_batches(train_items, BATCH_SIZE, shuffle=True, max_tokens=int(os.environ.get("D1_MAX_TOKENS", "2800")))
    optimizer.zero_grad(set_to_none=True)
    run_loss = 0.0
    n_loss = 0
    accum_count = 0
    eff_bs = BATCH_SIZE * GRAD_ACCUM
    ep_t0 = time.perf_counter()
    for bi, b in enumerate(batches):
        with torch.amp.autocast(device.type, dtype=amp_dtype, enabled=(device.type == "cuda")):
            logits = forward_logits(b)
            loss_sum = torch.zeros((), device=device, dtype=torch.float32)
            w_sum = 0.0
            for i, x in enumerate(b):
                z = logits[i, :x["k"]].float()
                w = x["w"]
                if x["is_soft"]:
                    tgt = torch.tensor(x["soft"], device=device, dtype=torch.float32)
                    li = F.kl_div(F.log_softmax(z, dim=-1), tgt, reduction="sum")
                else:
                    tgt = torch.tensor(x["y"], device=device, dtype=torch.long)
                    li = F.cross_entropy(z, tgt, label_smoothing=LABEL_SMOOTH)
                loss_sum = loss_sum + w * li
                w_sum += w
            loss = (loss_sum / max(w_sum, 1e-6)) * (len(b) / eff_bs)
        scaler.scale(loss).backward()
        run_loss += float(loss_sum.item() / max(w_sum, 1e-6))
        n_loss += 1
        accum_count += len(b)
        if accum_count >= eff_bs or bi == len(batches) - 1:
            scaler.unscale_(optimizer)
            torch.nn.utils.clip_grad_norm_(params, 1.0)
            scaler.step(optimizer)
            scaler.update()
            scheduler.step()
            optimizer.zero_grad(set_to_none=True)
            accum_count = 0
            global_step += 1
        if (bi + 1) % 400 == 0 or bi == len(batches) - 1:
            print(f"[ep {ep}/{EPOCHS}] batch {bi+1}/{len(batches)} loss={run_loss/max(1,n_loss):.4f} lr={scheduler.get_last_lr()[0]:.2e} elapsed={time.perf_counter()-ep_t0:.0f}s", flush=True)

    cal_pairs = collect_logits(cal_items, bs=32)
    temps = fit_temperatures(cal_pairs)
    res = evaluate(f"ep{ep}_cal", temps)
    metrics[f"ep{ep}"] = res
    cal_acc = sum(1 for x, z in cal_pairs if int((z / temps.get(x["tkey"], 1.0)).argmax().item()) == x["y"]) / len(cal_pairs)
    metrics[f"ep{ep}"]["cal_acc"] = round(cal_acc, 4)
    print(f"[ep {ep}] cal_acc={cal_acc:.4f}", flush=True)
    # Select best epoch strictly on cal_acc (never selecting on bench_data.json!)
    if cal_acc > best_score:
        best_score = cal_acc
        best_temps = dict(temps)
        best_state = {k: v.detach().to(dtype=torch.bfloat16, device="cpu").clone()
                      for k, v in model.state_dict().items()
                      if k.startswith("encoder.") or k.startswith("head.")}
        save_file(best_state, str(WORK / "d1_ft_text_bf16.safetensors"))
        (WORK / "temperatures.json").write_text(json.dumps(best_temps, indent=2) + "\n")
    (WORK / "metrics.json").write_text(json.dumps({"best_cal_acc": round(best_score, 4), "best_temps": best_temps, "metrics": metrics}, indent=2) + "\n")

sz = (WORK / "d1_ft_text_bf16.safetensors").stat().st_size / (1024 * 1024)
print(f"[ft] DONE best_cal_acc={best_score:.4f} saved d1_ft_text_bf16.safetensors ({sz:.1f} MiB)", flush=True)
