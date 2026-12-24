import json, math, random, tarfile, time
from pathlib import Path
import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F
from transformers import AutoModel, AutoTokenizer

random.seed(42); torch.manual_seed(42)
WORK = Path("/content/rel")
labeled = json.loads((WORK / "rel_teacher_2k.json").read_text())
dump = json.loads((WORK / "dup_rel_dump.json").read_text())
eval_rows = dump["rel"]

MNAME = "BAAI/bge-small-en-v1.5"
tok = AutoTokenizer.from_pretrained(MNAME)
device = torch.device("cuda" if torch.cuda.is_available() else "cpu")

class RelNet(nn.Module):
    def __init__(self, mname, attn="sdpa"):
        super().__init__()
        self.backbone = AutoModel.from_pretrained(mname, attn_implementation=attn)
        self.drop = nn.Dropout(0.15)
        self.head = nn.Linear(self.backbone.config.hidden_size, 1)
    def forward(self, input_ids, attention_mask):
        h = self.backbone(input_ids=input_ids, attention_mask=attention_mask).last_hidden_state[:, 0]
        return self.head(self.drop(h)).squeeze(-1)

class RelONNX(nn.Module):
    def __init__(self, net):
        super().__init__(); self.net = net
    def forward(self, input_ids, attention_mask):
        h = self.net.backbone(input_ids=input_ids, attention_mask=attention_mask).last_hidden_state[:, 0]
        return self.net.head(h).squeeze(-1)

random.shuffle(labeled)
val = labeled[:200]; trn = labeled[200:]
def pretok(rows):
    e = tok([r["state"] for r in rows], truncation=True, max_length=256, padding=False)
    return [{"ids": ids, "p": float(r.get("p_fin", 1.0 if r.get("choice")=="financial" else 0.0)), "choice": r.get("choice"), "prov": r.get("prov")} for r, ids in zip(rows, e["input_ids"])]

trn_t = pretok(trn); val_t = pretok(val); ev_t = pretok(eval_rows)
def collate(b):
    ml = max(len(x["ids"]) for x in b)
    ids = torch.zeros((len(b), ml), dtype=torch.long, device=device)
    mask = torch.zeros((len(b), ml), dtype=torch.long, device=device)
    for i, x in enumerate(b):
        n = len(x["ids"]); ids[i, :n] = torch.tensor(x["ids"], dtype=torch.long, device=device); mask[i, :n] = 1
    return ids, mask

def make_batches(rows, bs):
    s = sorted(rows, key=lambda x: len(x["ids"]) + random.randint(0, 8))
    bs_list = [s[i:i+bs] for i in range(0, len(s), bs)]
    random.shuffle(bs_list); return bs_list

model = RelNet(MNAME, "sdpa").to(device)
opt = torch.optim.AdamW(model.parameters(), lr=3e-5, weight_decay=0.02)
bs = 32; epochs = 5
total = math.ceil(len(trn_t) / bs) * epochs
sched = torch.optim.lr_scheduler.CosineAnnealingLR(opt, total)

def eval_list(rows):
    model.eval(); ps = []
    with torch.no_grad():
        for i in range(0, len(rows), 64):
            ids, mask = collate(rows[i:i+64])
            ps.extend(torch.sigmoid(model(ids, mask)).cpu().tolist())
    return ps

best_v = 1e9; best_sd = None; best_ep = 0
for ep in range(1, epochs + 1):
    model.train(); batches = make_batches(trn_t, bs); t0 = time.perf_counter(); tl = 0.0; nb = 0
    for b in batches:
        ids, mask = collate(b)
        y = torch.tensor([x["p"] for x in b], dtype=torch.float32, device=device)
        opt.zero_grad(set_to_none=True)
        loss = F.binary_cross_entropy_with_logits(model(ids, mask), y)
        loss.backward()
        torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
        opt.step(); sched.step()
        tl += float(loss.item()); nb += 1
    vp = eval_list(val_t)
    vy = [x["p"] for x in val_t]
    vbce = sum(-(t*math.log(max(p,1e-6))+(1-t)*math.log(max(1-p,1e-6))) for p, t in zip(vp, vy)) / len(vy)
    vacc = sum(1 for p, t in zip(vp, vy) if (p >= 0.5) == (t >= 0.5)) / len(vy)
    ep_p = eval_list(ev_t)
    eh = sum(1 for p, x in zip(ep_p, ev_t) if ("financial" if p >= 0.5 else "incidental") == x["choice"])
    pos = [p for p, x in zip(ep_p, ev_t) if x["choice"] == "financial"]
    neg = [p for p, x in zip(ep_p, ev_t) if x["choice"] == "incidental"]
    auc = sum(1.0 if p > n else 0.5 if p == n else 0.0 for p in pos for n in neg) / max(1, len(pos)*len(neg))
    h_d1 = sum(1 for p, x in zip(ep_p, ev_t) if x["prov"]=="d1" and ("financial" if p>=0.5 else "incidental")==x["choice"])
    h_ts = sum(1 for p, x in zip(ep_p, ev_t) if x["prov"]=="typesafe" and ("financial" if p>=0.5 else "incidental")==x["choice"])
    print(f"ep{ep} ({time.perf_counter()-t0:.1f}s) loss={tl/nb:.4f} val_bce={vbce:.4f} val_acc={vacc:.4f} | logged={eh}/50 ({eh/50:.1%}) d1={h_d1}/33 ts={h_ts}/3 AUC={auc:.4f}", flush=True)
    if vbce < best_v:
        best_v = vbce; best_ep = ep
        best_sd = {k: v.detach().cpu().clone() for k, v in model.state_dict().items()}

dest = WORK / "bge-small-rel"
dest.mkdir(parents=True, exist_ok=True)
tok.save_pretrained(dest / "tokenizer")
exp_net = RelNet(MNAME, "eager").cpu()
exp_net.load_state_dict(best_sd)
exp_net.eval()
wrap = RelONNX(exp_net).eval()
d_ids = torch.randint(10, 500, (2, 32), dtype=torch.long)
d_mask = torch.ones((2, 32), dtype=torch.long)
fp32 = dest / "model_fp32.onnx"
int8 = dest / "model_int8.onnx"
torch.onnx.export(
    wrap, (d_ids, d_mask), str(fp32),
    input_names=["input_ids", "attention_mask"], output_names=["logit"],
    dynamic_axes={"input_ids": {0: "batch", 1: "seq"}, "attention_mask": {0: "batch", 1: "seq"}, "logit": {0: "batch"}},
    opset_version=18, dynamo=False,
)
import onnxruntime as ort
from onnxruntime.quantization import QuantType, quantize_dynamic
quantize_dynamic(str(fp32), str(int8), weight_type=QuantType.QInt8, op_types_to_quantize=["MatMul"])
for var in ("fp32", "int8"):
    s = ort.InferenceSession(str(dest / f"model_{var}.onnx"), providers=["CPUExecutionProvider"])
    ps = []
    for x in ev_t:
        ids = np.array([x["ids"]], dtype=np.int64); mask = np.ones_like(ids)
        z = float(s.run(["logit"], {"input_ids": ids, "attention_mask": mask})[0][0])
        ps.append(1.0 / (1.0 + math.exp(-max(-30, min(30, z)))))
    eh = sum(1 for p, x in zip(ps, ev_t) if ("financial" if p >= 0.5 else "incidental") == x["choice"])
    h_d1 = sum(1 for p, x in zip(ps, ev_t) if x["prov"]=="d1" and ("financial" if p>=0.5 else "incidental")==x["choice"])
    h_ts = sum(1 for p, x in zip(ps, ev_t) if x["prov"]=="typesafe" and ("financial" if p>=0.5 else "incidental")==x["choice"])
    pos = [p for p, x in zip(ps, ev_t) if x["choice"] == "financial"]
    neg = [p for p, x in zip(ps, ev_t) if x["choice"] == "incidental"]
    auc = sum(1.0 if p > n else 0.5 if p == n else 0.0 for p in pos for n in neg) / max(1, len(pos)*len(neg))
    print(f"ONNX {var}: {(dest/f'model_{var}.onnx').stat().st_size/1e6:.1f}MB logged={eh}/50 ({eh/50:.1%}) d1={h_d1}/33 ts={h_ts}/3 AUC={auc:.4f}", flush=True)

with tarfile.open(WORK / "bge-small-rel.tar", "w") as tf:
    for f in sorted(dest.rglob("*")):
        if f.is_file(): tf.add(f, arcname=f"bge-small-rel/{f.relative_to(dest)}")
print(f"SELECTED ep{best_ep} BUNDLED {(WORK/'bge-small-rel.tar').stat().st_size/1e6:.1f}MB", flush=True)
