import argparse
from collections import Counter
from gzip import decompress
from hashlib import sha256
import json
from pathlib import Path
from urllib.parse import urlparse

import tldextract

suffix = tldextract.TLDExtract(suffix_list_urls=(), cache_dir=None, include_psl_private_domains=True)


def publisher(url):
    host = (urlparse(url).hostname or "").lower().removeprefix("www.")
    return suffix(host).top_domain_under_public_suffix or host


def records(root):
    wcxb = root / "wcxb"
    meta = json.loads((wcxb / "metadata.json").read_text())["files"]
    for split in ("dev", "test"):
        for path in sorted((wcxb / split / "ground-truth").glob("*.json")):
            row = json.loads(path.read_text())
            kind = (row.get("_internal") or {}).get("page_type", {})
            kind = kind.get("primary", "article") if isinstance(kind, dict) else kind
            if kind != "article" and split == "dev":
                continue
            url = row.get("url") or "https://" + meta[path.stem]["domain"]
            yield split, path.stem, kind, publisher(url), wcxb / split / "html" / (path.stem + ".html.gz"), row["ground_truth"].get("main_content") or ""
    for key, row in sorted(json.loads((root / "shub/ground-truth.json").read_text()).items()):
        yield "shub", key, "article", publisher(row["url"]), root / "shub/html" / (key + ".html.gz"), row["articleBody"]
    for row in json.loads((root / "atf/news_articles.json").read_text()):
        key = row["html_file"]
        yield "atf", key, "article", publisher(row["link"]), root / "atf/html" / (key + ".html"), row["text"]


def fingerprint(path):
    raw = path.read_bytes()
    if path.suffix == ".gz":
        raw = decompress(raw)
    return sha256(raw).hexdigest()


def prepare(root, output):
    pages = [dict(source=src, key=key, kind=kind, group=group, file=str(path), digest=fingerprint(path), reference=gt)
             for src, key, kind, group, path, gt in records(root)]
    # Exclude evaluation HTML appearing *anywhere* in WCXB development, regardless of type.
    dev = {fingerprint(p) for p in (root / "wcxb/dev/html").glob("*.html.gz")}
    evaluation = [r for r in pages if r["source"] != "dev"]
    held = {r["group"] for r in evaluation}
    seen = set()
    audit = Counter()
    with output.open("w") as out:
        for r in pages:
            source, group, digest = r["source"], r["group"], r["digest"]
            role = "eval" if r["kind"] == "article" else "other"
            if not group:
                audit[source, "no publisher"] += 1
                continue
            if source == "dev":
                if group in held:
                    audit[source, "reserved publisher"] += 1
                    continue
                role = "calibrate" if int(sha256(group.encode()).hexdigest(), 16) % 3 == 0 else "fit"
                # No annotated body is available to the fitting or calibration code.
                r["reference"] = ""
            elif digest in dev:
                audit[source, "overlap with dev"] += 1
                continue
            if digest in seen:
                audit[source, "duplicate HTML"] += 1
                continue
            seen.add(digest)
            audit[source, role] += 1
            print(json.dumps({**r, "role": role}, ensure_ascii=False), file=out)
    print(json.dumps({"/".join(k): n for k, n in sorted(audit.items())}, indent=2))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("root", type=Path, help="Path containing wcxb, shub and atf checkouts")
    parser.add_argument("output", type=Path, help="Private working manifest, outside the repository")
    args = parser.parse_args()
    prepare(args.root.resolve(), args.output)
