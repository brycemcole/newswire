from collections import Counter
import json
from pathlib import Path
import sys

import numpy as np

from fit import eligible, linear, read


def stopped(side, policy):
    return linear(side, policy["weights"]) < policy["cut"]


def samples(rows):
    groups = sorted({r["group"] for r in rows})
    by_group = {g: i for i, g in enumerate(groups)}
    group = np.array([by_group[r["group"]] for r in rows])
    rng = np.random.default_rng(417)
    draws = rng.integers(len(groups), size=(10000, len(groups)), dtype=np.int32)
    return group, draws


def interval(group, draws, values):
    mass = np.bincount(group, weights=values)
    count = np.bincount(group)
    avg = mass[draws].sum(axis=1) / count[draws].sum(axis=1)
    return np.round(np.quantile(avg, [.025, .975]), 5).tolist()


def endpoint(rows, side, policies, ci=False):
    if not rows:
        return {"n": 0}
    results = {}
    decisions = {name: np.array([stopped(r[side], p) for r in rows]) for name, p in policies.items()}
    if ci:
        group, draws = samples(rows)
    for name, values in decisions.items():
        entry = {"stopped": int(values.sum()), "rate": round(float(values.mean()), 5)}
        if ci:
            entry["interval"] = interval(group, draws, values)
            delta = decisions["paired"].astype(float) - values
            entry["pairedMinusThis"] = [round(float(delta.mean()), 5), *interval(group, draws, delta)]
        results[name] = entry
    return {"n": len(rows), "groups": len({r["group"] for r in rows}), "policies": results}


def summarize(records, policies, ci=False):
    rows = [r for r in records if "error" not in r]
    admitted = [r for r in rows if r["original"]["chars"] >= 400]
    good = [r for r in admitted if (r.get("f1") or 0) >= .8]
    erased = [r for r in rows if eligible(r)]
    false_admits = [r for r in erased if r["residual"]["chars"] >= 400]
    return {
        "pages": len(records), "errors": len(records) - len(rows),
        "noReference": sum(not r["words"] for r in rows),
        "eligibleErasures": len(erased),
        "eligibleOriginalsAdmitted": sum(r["original"]["chars"] >= 400 for r in erased),
        "excluded": dict(Counter("short" if r["words"] < 80 else "lowCoverage" if r["before"] < .8
                                 else "remainingText" if r["after"] > .02 else "noRemoval"
                                 for r in rows if not eligible(r))),
        "good": endpoint(good, "original", policies, ci),
        "intact": endpoint(admitted, "original", policies),
        "missing": endpoint(false_admits, "residual", policies, ci),
        "shortGood": endpoint([r for r in good if r["original"]["chars"] < 1500], "original", policies),
    }


def main(path, policy_file):
    data = read(path)
    policies = json.loads(Path(policy_file).read_text())["policies"]
    articles = [r for r in data if r["role"] == "eval"]
    others = [r for r in data if r["role"] == "other"]
    result = {"all": summarize(articles, policies, True)}
    for source in sorted({r["source"] for r in articles}):
        result[source] = summarize([r for r in articles if r["source"] == source], policies)
    result["nonArticle"] = {}
    for kind in sorted({r["kind"] for r in others}):
        sub = [r for r in others if r["kind"] == kind]
        accepted = [r for r in sub if "error" not in r and r["original"]["chars"] >= 400]
        result["nonArticle"][kind] = {
            "pages": len(sub), "errors": sum("error" in r for r in sub),
            "admitted": endpoint(accepted, "original", policies),
        }
    print(json.dumps(result, indent=2, allow_nan=False))


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else Path(__file__).with_name("policies.json"))
