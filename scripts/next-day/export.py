#!/usr/bin/env python3
# Read-only story export for fit.py. Run where the database lives:
#   python3 export.py ~/.local/share/newswire-server/newswire.sqlite | gzip > stories.jsonl.gz
import json, sqlite3, sys

db = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True, timeout=10)
db.row_factory = sqlite3.Row
for row in db.execute("""SELECT title, substr(summary, 1, 400) AS summary, published_at, received_at, tickers
                         FROM stories WHERE retracted_at IS NULL AND tickers != '[]'"""):
    print(json.dumps(dict(row)))
