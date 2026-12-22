import json
import random
import re
from collections import Counter, defaultdict
from pathlib import Path

import os
DATA = Path(os.environ.get("D1_DATA_DIR", "./data"))
rng = random.Random(42)

def norm_title(s: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", (s or "").lower()).strip()

def extract_title(state) -> str:
    if not isinstance(state, str):
        return ""
    for line in state.splitlines():
        if line.startswith("Title: "):
            return norm_title(line[7:])
    return norm_title(state.splitlines()[0] if state.splitlines() else "")

def fmt_state(pub, title, summary, is_x=False):
    s = re.sub(r"<[^>]+>", " ", str(summary or ""))
    s = re.sub(r"\s+", " ", s).strip()[: (1200 if is_x else 600)]
    return f"Source: {pub}\nTitle: {title}" + (f"\nSummary: {s}" if s else "")

def cap_group(items, cap):
    items = list(items)
    rng.shuffle(items)
    return items[:cap]

bench = json.loads((DATA / "bench_data.json").read_text())
eval_keys = set()
eval_titles = set()
for task, rows in bench["samples"].items():
    for r in rows:
        eval_keys.add(r["key"])
        t = extract_title(r["state"])
        if t:
            eval_titles.add(t)

def is_leaked(key, title) -> bool:
    return (key and key in eval_keys) or (title and norm_title(title) in eval_titles)

mini = json.loads((DATA / "mini_export.json").read_text())
recovery = json.loads((DATA / "recovery_oct19.json").read_text())
schemas = mini["schemas"]

# Canonical production schemas
topic_q = bench["questions"]["topic"]["topic"]
market_q = bench["questions"]["market"]["market"]
format_q = bench["questions"]["format"]["format"]
detail_schema = next(s for s in schemas.values() if "priority" in s and "significance" in s and "format" in s)
impact_detail_schema = next(s for s in schemas.values() if "channel" in s and "size" in s)

CANON = {
    "topic": topic_q,
    "market": market_q,
    "format": format_q,
    "priority": detail_schema["priority"],
    "significance": detail_schema["significance"],
    "channel": impact_detail_schema["channel"],
    "size": impact_detail_schema["size"],
}
TOPIC_IDS = set(topic_q["criteria"].keys()) - {"off-topic"}
records = []

# 1. Pure Jev 1.14 soft-label logs (highest weight: 2.5x)
seen_jev = set()
for row in mini["jevLogs"]:
    state = row["state"]
    nt = extract_title(state)
    if is_leaked(None, nt):
        continue
    for qname, qdef in row["questions"].items():
        ans = row["answers"].get(qname)
        if not ans or not ans.get("probabilities"):
            continue
        probs = ans["probabilities"]
        if set(probs.keys()) != set(qdef["criteria"].keys()):
            continue
        dedup_k = (qname, nt, json.dumps(sorted(qdef["criteria"].keys())))
        if dedup_k in seen_jev:
            continue
        seen_jev.add(dedup_k)
        # Ensure normalized distribution
        s = sum(max(0.0, float(v)) for v in probs.values())
        if s <= 0:
            continue
        soft = {k: round(max(0.0, float(v)) / s, 6) for k, v in probs.items()}
        records.append({
            "src": "jev_log",
            "task": qname if qname in CANON else row["task"],
            "state": state,
            "question": qdef if qname not in CANON else None,
            "qkey": qname if qname in CANON else None,
            "soft": soft,
            "label": ans["choice"],
            "weight": 2.5,
        })

# 2. Topic (stories + recovery off-topic)
topic_by_cls = defaultdict(list)
seen_topic_titles = set()
for s in mini["stories"]:
    nt = norm_title(s["title"])
    if is_leaked(None, nt) or nt in seen_topic_titles:
        continue
    tags = set(s["tags"])
    if "ai-labs" in tags or "anthropic-news" in tags:
        continue
    matched = sorted(tags & TOPIC_IDS)
    if not matched:
        continue
    lbl = "major-breaking" if "major-breaking" in matched else matched[0]
    seen_topic_titles.add(nt)
    topic_by_cls[lbl].append({
        "src": "stories",
        "task": "topic",
        "state": fmt_state(s["source"], s["title"], s["summary"], "x" in tags),
        "qkey": "topic",
        "label": lbl,
        "weight": 1.0,
    })

rec_off = []
rec_on_by_cls = defaultdict(list)
for r in recovery:
    nt = norm_title(r["title"])
    if is_leaked(r["key"], nt) or nt in seen_topic_titles:
        continue
    seen_topic_titles.add(nt)
    if r["topic"] == "off-topic":
        rec_off.append({
            "src": "recovery_oct19",
            "task": "topic",
            "state": r["state"],
            "qkey": "topic",
            "label": "off-topic",
            "weight": 0.75,
        })
    elif r["topic"] in TOPIC_IDS:
        rec_on_by_cls[r["topic"]].append({
            "src": "recovery_oct19",
            "task": "topic",
            "state": r["state"],
            "qkey": "topic",
            "label": r["topic"],
            "weight": 0.7,
        })

# Balance topic classes (keep all rare classes, cap large ones gently)
for cls, arr in topic_by_cls.items():
    extra = rec_on_by_cls.get(cls, [])
    records.extend(cap_group(arr, 650))
    if len(arr) < 400 and extra:
        records.extend(cap_group(extra, 250))
records.extend(cap_group(rec_off, 2800))

# 3. Market (impact-verdicts + pulse_impacts)
mkt_lower, mkt_higher, mkt_none = [], [], []
seen_mkt = set()
for r in mini["ivRows"]:
    nt = norm_title(r["title"])
    if is_leaked(r["key"], nt) or nt in seen_mkt:
        continue
    seen_mkt.add(nt)
    lbl = "lower" if r["direction"] == -1 else "higher" if r["direction"] == 1 else "none"
    rec = {"src": "iv", "task": "market", "state": r["state"], "qkey": "market", "label": lbl, "weight": 1.2 if lbl != "none" else 1.0}
    if lbl == "lower": mkt_lower.append(rec)
    elif lbl == "higher": mkt_higher.append(rec)
    else: mkt_none.append(rec)

for p in mini["pulse"]:
    nt = norm_title(p["title"])
    if is_leaked(p["id"], nt) or nt in seen_mkt:
        continue
    seen_mkt.add(nt)
    lbl = "lower" if p["direction"] == -1 else "higher"
    rec = {"src": "pulse", "task": "market", "state": f"{p['title']}".strip(), "qkey": "market", "label": lbl, "weight": 1.0}
    if lbl == "lower": mkt_lower.append(rec)
    else: mkt_higher.append(rec)

records.extend(cap_group(mkt_lower, 1600))
records.extend(cap_group(mkt_higher, 1600))
records.extend(cap_group(mkt_none, 2600))

# 4. Channel & Size (pulse_impacts)
ch_by = defaultdict(list)
sz_by = defaultdict(list)
seen_p = set()
for p in mini["pulse"]:
    nt = norm_title(p["title"])
    if is_leaked(p["id"], nt) or nt in seen_p:
        continue
    seen_p.add(nt)
    if p["channel"] in impact_detail_schema["channel"]["criteria"]:
        ch_by[p["channel"]].append({"src": "pulse", "task": "channel", "state": p["title"], "qkey": "channel", "label": p["channel"], "weight": 1.0})
    if p["size"] in impact_detail_schema["size"]["criteria"]:
        sz_by[p["size"]].append({"src": "pulse", "task": "size", "state": p["title"], "qkey": "size", "label": p["size"], "weight": 1.0})
for arr in ch_by.values():
    records.extend(cap_group(arr, 350))
for sz, arr in sz_by.items():
    records.extend(cap_group(arr, 700))
    if sz == "major":
        records.extend(arr)  # mild 2x upsample for rare major

# 5. Format (news vs feature)
fmt_news, fmt_feat = [], []
seen_fmt = set()
for s in mini["stories"]:
    nt = norm_title(s["title"])
    if is_leaked(None, nt) or nt in seen_fmt:
        continue
    tags = set(s["tags"])
    if "options-flow" in tags or "ai-labs" in tags or "anthropic-news" in tags:
        continue
    seen_fmt.add(nt)
    lbl = "feature" if "feature" in tags else "news"
    rec = {"src": "stories", "task": "format", "state": fmt_state(s["source"], s["title"], s["summary"], "x" in tags), "qkey": "format", "label": lbl, "weight": 1.0}
    (fmt_feat if lbl == "feature" else fmt_news).append(rec)
for r in recovery:
    nt = norm_title(r["title"])
    if is_leaked(r["key"], nt) or nt in seen_fmt or r["format"] != "feature":
        continue
    seen_fmt.add(nt)
    fmt_feat.append({"src": "recovery_oct19", "task": "format", "state": r["state"], "qkey": "format", "label": "feature", "weight": 0.75})
records.extend(cap_group(fmt_news, 1600))
records.extend(cap_group(fmt_feat, 1400))

# 6. Priority & Significance (stories, excluding velocity-escalated & low-market-impact demoted)
pr_by = defaultdict(list)
sg_by = defaultdict(list)
seen_pr = set()
for s in mini["stories"]:
    nt = norm_title(s["title"])
    if is_leaked(None, nt) or nt in seen_pr:
        continue
    tags = set(s["tags"])
    if "corroborated-velocity" in tags or "low-market-impact" in tags or "options-flow" in tags:
        continue
    seen_pr.add(nt)
    st = fmt_state(s["source"], s["title"], s["summary"], "x" in tags)
    pr_by[s["priority"]].append({"src": "stories", "task": "priority", "state": st, "qkey": "priority", "label": s["priority"], "weight": 1.0})
    for g in ("systemic-event", "material-company-event", "routine-company-update"):
        if g in tags:
            sg_by[g].append({"src": "stories", "task": "significance", "state": st, "qkey": "significance", "label": g, "weight": 1.0})
            break
records.extend(cap_group(pr_by["breaking"], 80) * 2)
records.extend(cap_group(pr_by["urgent"], 900))
records.extend(cap_group(pr_by["normal"], 1400))
for g, arr in sg_by.items():
    records.extend(cap_group(arr, 650))

# Split 8% stratified into cal.jsonl for post-hoc temperature scaling (still separate from bench_data.json!)
rng.shuffle(records)
by_task = defaultdict(list)
for r in records:
    by_task[r["task"]].append(r)

train_rows, cal_rows = [], []
for task, arr in by_task.items():
    # Keep jev_log rows mostly in train, still reserve some for cal
    n_cal = max(1, int(len(arr) * 0.08)) if len(arr) >= 20 else 0
    cal_rows.extend(arr[:n_cal])
    train_rows.extend(arr[n_cal:])

rng.shuffle(train_rows)
rng.shuffle(cal_rows)

# Verify zero leakage against bench_data.json
leaks = sum(1 for r in train_rows + cal_rows if extract_title(r["state"]) in eval_titles)
assert leaks == 0, f"Found {leaks} leaked rows!"

(DATA / "schemas.json").write_text(json.dumps(CANON) + "\n")
with (DATA / "train.jsonl").open("w", encoding="utf-8", errors="replace") as f:
    for r in train_rows:
        f.write(json.dumps(r, ensure_ascii=False) + "\n")
with (DATA / "cal.jsonl").open("w", encoding="utf-8", errors="replace") as f:
    for r in cal_rows:
        f.write(json.dumps(r, ensure_ascii=False) + "\n")

print(f"TRAIN: {len(train_rows)}  CAL: {len(cal_rows)}  LEAKS: {leaks}")
print("TRAIN BY TASK:", Counter(r["task"] for r in train_rows).most_common())
print("TRAIN BY SRC:", Counter(r["src"] for r in train_rows).most_common())
print("TOPIC DIST:", Counter(r["label"] for r in train_rows if r["task"] == "topic").most_common())
print("MARKET DIST:", Counter(r["label"] for r in train_rows if r["task"] == "market"))
print("FORMAT DIST:", Counter(r["label"] for r in train_rows if r["task"] == "format"))
print("SIZE MB:", {f: round((DATA / f).stat().st_size / 1e6, 2) for f in ("schemas.json", "train.jsonl", "cal.jsonl")})
