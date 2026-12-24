import json
import random
import re
from collections import Counter, defaultdict
from pathlib import Path

SCR = Path("/Users/brycecole/.mux/profiles/agy/account-2/home/.gemini/antigravity-cli/brain/049d83e4-8b4b-473e-8d1f-ffade1b13e2a/scratch/d1-finetune")
DATA = SCR / "data"
OUT = Path("/Users/brycecole/.mux/profiles/agy/account-2/home/.gemini/antigravity-cli/brain/049d83e4-8b4b-473e-8d1f-ffade1b13e2a/scratch/fast-mt")
OUT.mkdir(parents=True, exist_ok=True)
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

bench = json.loads((DATA / "bench_data.json").read_text())
schemas = json.loads((DATA / "schemas.json").read_text())
mini = json.loads((DATA / "mini_export.json").read_text())
recovery = json.loads((DATA / "recovery_oct19.json").read_text())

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

TASKS = {t: list(schemas[t]["criteria"].keys()) for t in ["topic", "market", "format", "priority", "significance", "channel", "size"]}
TOPIC_SET = set(TASKS["topic"]) - {"off-topic"}
records = []

# 1. Pure Jev 1.14 soft-label logs (2.5x weight)
seen_jev = set()
for row in mini["jevLogs"]:
    state = row["state"]
    nt = extract_title(state)
    if is_leaked(None, nt):
        continue
    for qname, qdef in row["questions"].items():
        if qname not in TASKS:
            continue
        ans = row["answers"].get(qname)
        if not ans or not ans.get("probabilities"):
            continue
        probs = ans["probabilities"]
        if set(probs.keys()) != set(TASKS[qname]):
            continue
        dk = (qname, nt)
        if dk in seen_jev:
            continue
        seen_jev.add(dk)
        s = sum(max(0.0, float(v)) for v in probs.values())
        if s <= 0:
            continue
        records.append({
            "src": "jev_log", "task": qname, "state": state,
            "label": ans["choice"], "soft": [round(max(0.0, float(probs[k])) / s, 6) for k in TASKS[qname]],
            "weight": 2.5,
        })

# 2. ALL unique stories (no heavy capping — fast encoder trains on full corpus in minutes!)
seen_t = set()
seen_f = set()
seen_p = set()
seen_sg = set()
for s in mini["stories"]:
    nt = norm_title(s["title"])
    if is_leaked(None, nt):
        continue
    tags = set(s["tags"])
    st = fmt_state(s["source"], s["title"], s["summary"], "x" in tags)
    # topic
    if nt not in seen_t and "ai-labs" not in tags and "anthropic-news" not in tags:
        matched = sorted(tags & TOPIC_SET)
        if matched:
            seen_t.add(nt)
            lbl = "major-breaking" if "major-breaking" in matched else matched[0]
            records.append({"src": "stories", "task": "topic", "state": st, "label": lbl, "weight": 1.0})
    # format
    if nt not in seen_f and "options-flow" not in tags and "ai-labs" not in tags and "anthropic-news" not in tags:
        seen_f.add(nt)
        lbl = "feature" if "feature" in tags else "news"
        records.append({"src": "stories", "task": "format", "state": st, "label": lbl, "weight": 1.0})
    # priority
    if nt not in seen_p and "corroborated-velocity" not in tags and "low-market-impact" not in tags and "options-flow" not in tags:
        seen_p.add(nt)
        records.append({"src": "stories", "task": "priority", "state": st, "label": s["priority"], "weight": 1.0})
    # significance
    if nt not in seen_sg and "options-flow" not in tags:
        for g in ("systemic-event", "material-company-event", "routine-company-update"):
            if g in tags:
                seen_sg.add(nt)
                records.append({"src": "stories", "task": "significance", "state": st, "label": g, "weight": 1.0})
                break

# 3. Recovery Oct 19 (all off-topic + extra feature + rare topics)
for r in recovery:
    nt = norm_title(r["title"])
    if is_leaked(r["key"], nt):
        continue
    if nt not in seen_t:
        seen_t.add(nt)
        if r["topic"] == "off-topic":
            records.append({"src": "recovery_oct19", "task": "topic", "state": r["state"], "label": "off-topic", "weight": 0.75})
        elif r["topic"] in TOPIC_SET:
            records.append({"src": "recovery_oct19", "task": "topic", "state": r["state"], "label": r["topic"], "weight": 0.65})
    if r["format"] == "feature" and nt not in seen_f:
        seen_f.add(nt)
        records.append({"src": "recovery_oct19", "task": "format", "state": r["state"], "label": "feature", "weight": 0.75})

# 4. ALL market (impact-verdicts + pulse_impacts) + channel + size
seen_m = set()
for r in mini["ivRows"]:
    nt = norm_title(r["title"])
    if is_leaked(r["key"], nt) or nt in seen_m:
        continue
    seen_m.add(nt)
    lbl = "lower" if r["direction"] == -1 else "higher" if r["direction"] == 1 else "none"
    records.append({"src": "iv", "task": "market", "state": r["state"], "label": lbl, "weight": 1.2 if lbl != "none" else 1.0})

seen_ch = set()
seen_sz = set()
for p in mini["pulse"]:
    nt = norm_title(p["title"])
    if is_leaked(p["id"], nt):
        continue
    if nt not in seen_m:
        seen_m.add(nt)
        lbl = "lower" if p["direction"] == -1 else "higher"
        records.append({"src": "pulse", "task": "market", "state": p["title"], "label": lbl, "weight": 1.0})
    if nt not in seen_ch and p["channel"] in TASKS["channel"]:
        seen_ch.add(nt)
        records.append({"src": "pulse", "task": "channel", "state": p["title"], "label": p["channel"], "weight": 1.0})
    if nt not in seen_sz and p["size"] in TASKS["size"]:
        seen_sz.add(nt)
        records.append({"src": "pulse", "task": "size", "state": p["title"], "label": p["size"], "weight": 1.0})

# Hold out 8% of UNIQUE STORIES (normalized titles) into cal.jsonl so train/cal are story-disjoint
# and strictly separate from bench_data.json (prevents overconfident temperature scaling!).
all_titles = sorted({extract_title(r["state"]) for r in records if extract_title(r["state"])})
rng.shuffle(all_titles)
cal_titles = set(all_titles[: max(1, int(len(all_titles) * 0.08))])

train_rows, cal_rows = [], []
for r in records:
    nt = extract_title(r["state"])
    if nt and nt in cal_titles:
        cal_rows.append(r)
    else:
        train_rows.append(r)

rng.shuffle(train_rows)
rng.shuffle(cal_rows)

train_titles = {extract_title(r["state"]) for r in train_rows if extract_title(r["state"])}
cal_titles_actual = {extract_title(r["state"]) for r in cal_rows if extract_title(r["state"])}
tc_overlap = len(train_titles & cal_titles_actual)
assert tc_overlap == 0, f"train/cal overlap detected: {tc_overlap}"

leaks = sum(1 for r in train_rows + cal_rows if extract_title(r["state"]) in eval_titles)
assert leaks == 0, f"Leak detected: {leaks}"

(OUT / "tasks.json").write_text(json.dumps(TASKS, indent=2) + "\n")
(OUT / "bench_data.json").write_text(json.dumps(bench))
for name, rows in [("train.jsonl", train_rows), ("cal.jsonl", cal_rows)]:
    with (OUT / name).open("w", encoding="utf-8", errors="replace") as f:
        for r in rows:
            f.write(json.dumps(r, ensure_ascii=False) + "\n")

print(f"FULL MULTITASK TRAIN: {len(train_rows)} ({len(train_titles)} titles)  CAL: {len(cal_rows)} ({len(cal_titles_actual)} titles)  TC_OVERLAP: {tc_overlap}  LEAKS: {leaks}")
print("BY TASK:", Counter(r["task"] for r in train_rows).most_common())
print("TOPIC:", Counter(r["label"] for r in train_rows if r["task"] == "topic").most_common())
print("MARKET:", Counter(r["label"] for r in train_rows if r["task"] == "market"))
print("FORMAT:", Counter(r["label"] for r in train_rows if r["task"] == "format"))
print("PRIORITY:", Counter(r["label"] for r in train_rows if r["task"] == "priority"))
print("SIZE_MB:", {f: round((OUT / f).stat().st_size / 1e6, 2) for f in ("tasks.json", "train.jsonl", "cal.jsonl")})
