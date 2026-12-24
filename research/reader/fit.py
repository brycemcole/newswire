from collections import Counter
import json
from pathlib import Path
import sys

import numpy as np
from sklearn.linear_model import LogisticRegression

CONFIDENCE = ["peak", "expectedF1", "certainty", "disagreement"]
SHAPE = ["prose", "links", "title", "summary"]
VOLUME = ["length", "corroborated"]


def read(path):
    rows = [json.loads(line) for line in Path(path).read_text().splitlines()]
    keys = [(r["source"], r["key"]) for r in rows]
    if len(set(keys)) != len(keys):
        raise ValueError("Repeated source and page ID")
    return rows


def eligible(row):
    return (row.get("words", 0) >= 80 and row.get("before", 0) >= .80
            and row.get("after", 1) <= .02 and row.get("removed", 0) > 0)


def linear(record, weights):
    return sum(record["features"][k] * v for k, v in weights.items())


def learn(pairs, features, paired=True):
    def matrix(side):
        return np.array([[r[side]["features"][k] for k in features] for r in pairs])
    intact, erased = matrix("original"), matrix("residual")
    scale = np.vstack([intact, erased]).std(axis=0).clip(min=1e-6)
    if paired:
        # Conditional logistic ranking removes each publisher/page pair's common offset.
        x = np.vstack([intact - erased, erased - intact]) / scale
    else:
        x = np.vstack([intact, erased]) / scale
        x -= x.mean(axis=0)
    y = np.repeat([1, 0], len(pairs))
    model = LogisticRegression(fit_intercept=not paired, alpha=10, tol=1e-9, max_iter=1000).fit(x, y)
    # The intercept is constant and cancels with the calibrated threshold.
    return dict(zip(features, (model.coef_[0] / scale).tolist()))


def train(data):
    rows = [r for r in data if "error" not in r and r["original"]["chars"] >= 400]
    pairs = [r for r in rows if r["role"] == "fit" and eligible(r) and r["residual"]["chars"] >= 400]
    calibration = [r for r in rows if r["role"] == "calibrate"]
    if not pairs or not calibration or {r["group"] for r in pairs} & {r["group"] for r in calibration}:
        raise ValueError("Expected independent fitting and calibration groups")
    results = {}
    def add(name, weights, brief=False):
        estimates = [min(linear(r["original"], weights), linear(r.get("brief", r["original"]), weights))
                     if brief else linear(r["original"], weights) for r in calibration]
        cut = sorted(estimates)[len(estimates) // 100]
        results[name] = {"weights": weights, "cut": cut}
    for feature in ["length", "peak", "expectedF1", "certainty", "disagreement", "corroborated"]:
        add(feature, {feature: -1 if feature == "disagreement" else 1})
    primary = learn(pairs, CONFIDENCE + SHAPE)
    add("paired", primary)
    add("pointwise", learn(pairs, CONFIDENCE + SHAPE, paired=False))
    add("confidence", learn(pairs, CONFIDENCE))
    add("shape", learn(pairs, SHAPE))
    add("volume", learn(pairs, CONFIDENCE + SHAPE + VOLUME))
    add("briefGuard", primary, brief=True)
    return {
        "pages": dict(Counter(r["role"] for r in data)), "errors": sum("error" in r for r in data),
        "pairs": len(pairs), "calibration": len(calibration), "briefs": sum("brief" in r for r in calibration),
        "policies": results,
    }


if __name__ == "__main__":
    print(json.dumps(train(read(sys.argv[1])), indent=2, allow_nan=False))
