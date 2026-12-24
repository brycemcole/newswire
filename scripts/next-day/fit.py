# /// script
# requires-python = ">=3.11"
# dependencies = ["numpy", "pandas", "scipy"]
# ///
"""Fit the next-day forecast and write backend/src/trading/next-day-model.ts.

  uv run scripts/next-day/fit.py --stories stories.jsonl.gz --cache .build-next-day/cache [--write]

Prices come from Yahoo (daily bars, plus 60 days of 5-minute bars with extended hours) and Fed meeting dates from the Fed; both are cached.
Every reported score is walk-forward: each block of days is predicted only from earlier days.
"""
import argparse, collections, concurrent.futures as cf, datetime as dt, gzip, html, json, pathlib, re, time, urllib.error, urllib.parse, urllib.request
from zoneinfo import ZoneInfo
import numpy as np, pandas as pd
from scipy.optimize import minimize
from scipy.special import gammaln
from scipy.stats import t as student

NY = ZoneInfo("America/New_York")
INDEX = ["SPY", "QQQ"]
VOLS = ["v5", "v20", "v60", "pk5", "pk20"]
VIX = ["iv", "iv9", "iv3m"]
# Moves in other markets saved with each SPY and QQQ forecast: Yahoo symbol, label, sessions. "self" is the ETF's own move.
# They stay out of the estimate: weights fitted on 2017-2026 made both ETFs' misses larger on 2004-2017, which the fit had never seen.
WATCH = [("^TNX", "10-year Treasury yield", 5), ("LQD", "Corporate bonds", 5), ("DX-Y.NYB", "US dollar", 1), ("CL=F", "Oil", 1), ("GC=F", "Gold", 1), ("HG=F", "Copper", 1),
        ("^N225", "Japanese stocks", 1), ("IWM", "Small companies", 1), ("SMH", "Chip stocks", 1), ("BTC-USD", "Bitcoin", 1), ("^VIX", "Change in the VIX", 1), ("self", "Its own last move", 1)]
EARLY = {"2026-11-27", "2026-12-24", "2027-11-26"}
# Keep the three rules below identical to next-day.ts; the fitted earnings effect assumes them.
EARNINGS = re.compile(r"\b(earnings|EPS|revenue|results|quarter|Q[1-4]|guidance|forecast)\b", re.I)
GENERIC = set("inc corp corporation company co the group holdings holding ltd plc limited class common stock ordinary shares sa nv ag and of technologies technology international american global first new financial energy bancorp trust systems platforms industries services partners resources capital united national general home health motors communications".split())
WORDS = {"NOV", "DOW", "ANT", "ALL", "ARE", "NOW", "KEY", "CAT", "LOW", "DAY", "FOR", "ONE", "CAN", "GPT", "IPO", "CEO", "API", "GDP", "CPI", "APG"}


def about(symbol, name, text):
    s = re.escape(symbol)
    if re.search(rf"\${s}\b", text) or re.search(rf"\((?:NYSE|NASDAQ|Nasdaq)?[:\s]*{s}\)", text):
        return True
    tokens = [w for w in re.findall(r"[A-Za-z][A-Za-z0-9&'\-]+", name or "") if w.lower() not in GENERIC and len(w) > 2]
    if tokens and re.search(r"\b" + re.escape(tokens[0].lower()), text.lower()):
        return True
    return len(symbol) >= 3 and symbol not in WORDS and bool(re.search(rf"\b{s}\b", text))


def yahoo(symbol, query):
    url = f"https://query1.finance.yahoo.com/v8/finance/chart/{urllib.parse.quote(symbol)}?{query}"
    for attempt in range(3):
        try:
            return json.load(urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"}), timeout=25))["chart"]["result"][0]
        except urllib.error.HTTPError as error:
            if error.code == 404:
                return None
            time.sleep(2 * (attempt + 1))
        except Exception:
            time.sleep(1 + attempt)
    return None


def cached(cache, name, symbols, load):
    path = cache / f"{name}.json"
    if path.exists():
        return json.loads(path.read_text())
    with cf.ThreadPoolExecutor(6) as pool:
        out = {s: v for s, v in zip(symbols, pool.map(load, symbols)) if v}
    path.write_text(json.dumps(out))
    return out


def daily(span):
    def load(symbol):
        # Yahoo turns range=max into monthly bars, so the full history needs explicit dates.
        r = yahoo(symbol, f"{f'period1=0&period2={int(time.time())}' if span == 'max' else f'range={span}'}&interval=1d&includePrePost=false")
        if not r or not r.get("timestamp"):
            return None
        q = r["indicators"]["quote"][0]
        adj = r["indicators"].get("adjclose", [{}])[0].get("adjclose") or q["close"]
        return dict(ts=r["timestamp"], adj=adj, tz=r["meta"].get("exchangeTimezoneName"), type=r["meta"].get("instrumentType"), cur=r["meta"].get("currency"), name=r["meta"].get("shortName"), **{k: q[k] for k in ("open", "high", "low", "close", "volume")})
    return load


def intraday(symbol):
    r = yahoo(symbol, "range=60d&interval=5m&includePrePost=true")
    if not r or not r.get("timestamp"):
        return None
    days = {}
    for stamp, price in zip(r["timestamp"], r["indicators"]["quote"][0]["close"]):
        if not price:
            continue
        end = dt.datetime.fromtimestamp(stamp + 300, NY)
        minute, day = end.hour * 60 + end.minute, days.setdefault(end.date().isoformat(), {})
        if 420 <= minute <= 510: day["pre"] = price
        if 570 < minute <= 960: day["close"] = price
        if 1050 <= minute <= 1200: day["post"] = price
        if minute in (630, 720, 840, 930): day[f"s{minute}"] = price
    return days


def features(bar):
    index = [dt.datetime.fromtimestamp(t, NY).date().isoformat() for t in bar["ts"]]
    f = pd.DataFrame({k: bar[k] for k in ("open", "high", "low", "close", "volume")}, index=index, dtype=float)
    f["adj"] = pd.Series(bar["adj"], index=index, dtype=float) if len(set(index)) == len(index) else np.array(bar["adj"], dtype=float)
    f = f[~f.index.duplicated(keep="last") & f.close.notna().values]
    r, pk = np.log(f.adj).diff(), np.log(f.high / f.low) / (2 * np.log(2) ** 0.5)
    rms = lambda x, n: (x ** 2).rolling(n).mean() ** 0.5
    return pd.DataFrame(dict(v5=rms(r, 5), v20=rms(r, 20), v60=rms(r, 60), pk5=rms(pk, 5), pk20=rms(pk, 20), y=r.shift(-1), liquid=(f.close * f.volume).rolling(20).median()))


def panel(bars, symbols, before):
    parts = []
    for s in symbols:
        g = features(bars[s]); g["sym"] = s; g["date"] = g.index; parts.append(g)
    p = pd.concat(parts, ignore_index=True).replace([np.inf, -np.inf], np.nan).dropna(subset=VOLS + ["y"])
    return p[(p.liquid > 2e6) & (p.date < before)]


def closes(bar):
    zone = ZoneInfo(bar["tz"])
    s = pd.Series(bar["close"], index=[dt.datetime.fromtimestamp(t, zone).date().isoformat() for t in bar["ts"]], dtype=float)
    return s[~s.index.duplicated(keep="last")].dropna()


def aligned(series, dates):
    return series.reindex(series.index.union(dates)).ffill(limit=5).reindex(dates)


def vix_curve(market, dates, symbol):
    vix, level = aligned(closes(market["^VIX"]), dates), aligned(closes(market["^VXN" if symbol == "QQQ" else "^VIX"]), dates)
    return pd.DataFrame(dict(iv=np.log(level / 100 / 252 ** 0.5), iv9=np.log(aligned(closes(market["^VIX9D"]), dates) / vix), iv3m=np.log(vix / aligned(closes(market["^VIX3M"]), dates))), index=dates)


def design(d, vix=True):
    X = np.c_[np.ones(len(d)), np.log(d[VOLS].clip(lower=0.002))]
    return np.c_[X, d[VIX]] if vix else X


def fit_vol(d, vix=True):
    X = design(d, vix)
    b = np.linalg.solve(X.T @ X + np.diag([0] + [20] * 5 + [2000] * 3 * vix), X.T @ np.log(d.y.abs() + 1e-3))
    b[0] += np.log((np.clip(d.y / np.exp(X @ b), -12, 12) ** 2).mean() ** 0.5)
    return b


def log_scale(d, p):
    return p[0] + p[1] * d.earn + p[2] * (d.ext / d.base).abs().clip(upper=5) + 0.5 * np.log1p(np.exp(p[3]) * d.frac)


def fit_phase(d):
    e = (d.rem / d.base).clip(-8, 8)
    loss = lambda p: float((log_scale(d, p) + 0.5 * (e / np.exp(log_scale(d, p))) ** 2).mean() + 1e-3 * (p[1] ** 2 + p[2] ** 2))
    p = minimize(loss, [0, 0, 0, -0.5], method="L-BFGS-B").x
    u = d.rem / (d.base * np.exp(log_scale(d, p)))
    q80 = float(u.abs().quantile(0.8)); q80e = max(q80, float(u[d.earn > 0].abs().quantile(0.8)))
    df, _, scale = student.fit(np.clip(u, -10, 10), floc=0)
    return dict(p=p, q80=q80, q80e=q80e, df=df, scale=scale)


def fed_days(cache):
    path = cache / "fed.json"
    if path.exists():
        return set(json.loads(path.read_text()))
    page = lambda name: urllib.request.urlopen(urllib.request.Request(f"https://www.federalreserve.gov/monetarypolicy/{name}.htm", headers={"User-Agent": "Mozilla/5.0"}), timeout=25).read().decode()
    month = {m: i + 1 for i, m in enumerate("jan feb mar apr may jun jul aug sep oct nov dec".split())}
    text = lambda h: re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", h)); out = set()
    for y in range(2017, 2021):
        for m, d in re.findall(r"([A-Z][a-z]+(?:/[A-Z][a-z]+)?) (\d+(?:-\d+)?) Meeting - " + str(y), text(page(f"fomchistorical{y}"))):
            out.add(f"{y}-{month[m.split('/')[-1][:3].lower()]:02d}-{int(d.split('-')[-1]):02d}")
    for y, body in re.findall(r"(20\d\d) FOMC Meetings(.*?)(?=20\d\d FOMC Meetings|$)", page("fomccalendars"), re.S):
        for m, d in re.findall(r"\b([A-Z][a-z]{2,8}(?:/[A-Z][a-z]{2,8})?) (\d{1,2}-\d{1,2})\b", text(body)):
            if m.split("/")[-1][:3].lower() in month: out.add(f"{y}-{month[m.split('/')[-1][:3].lower()]:02d}-{int(d.split('-')[-1]):02d}")
    path.write_text(json.dumps(sorted(out)))
    return out


def jobs_days():
    """The jobs report comes out the third Friday after the week holding the 12th. Holiday shifts are missed, which only blurs the fit."""
    twelfths = [dt.date(y, m, 12) for y in range(2016, 2030) for m in range(1, 13)]
    return {(d + dt.timedelta((5 - d.weekday()) % 7 + 20)).isoformat() for d in twelfths}


def index_panel(long, market, before, fed, jobs):
    parts = []
    for s in INDEX:
        g = features(long[s]); dates = g.index; g = g.join(vix_curve(market, dates, s))
        following = list(dates[1:]) + [""]
        g["fed"], g["jobs"], g["sym"], g["date"] = [float(d in fed) for d in following], [float(d in jobs) for d in following], s, dates; parts.append(g)
    p = pd.concat(parts, ignore_index=True).replace([np.inf, -np.inf], np.nan)
    return p[(p.date >= "2017-04-01") & (p.date < before)].dropna(subset=VOLS + VIX + ["y"]).reset_index(drop=True)


def fit_scale(d, vix=True):
    X = design(d, vix); y = d.y.values; prior = np.array([0, 0, 0.3, 0, 0, 0] + [0.6, 0, 0] * vix, dtype=float)
    def loss(p):
        ls, df = X @ p[:-1], 2.2 + np.exp(p[-1]); e = (y / np.exp(ls)) ** 2; pull = p[1:-1] - prior[1:]
        total = lambda v: -len(y) * (gammaln((v + 1) / 2) - gammaln(v / 2) - 0.5 * np.log(np.pi * v)) + (ls + (v + 1) / 2 * np.log1p(e / v)).sum()
        slope = (total(2.2 + np.exp(p[-1] + 1e-4)) - total(2.2 + np.exp(p[-1] - 1e-4))) / 2e-4
        return total(df) + 3 * (pull ** 2).sum(), np.r_[X.T @ (1 - (df + 1) * e / (df + e)) + np.r_[0, 6 * pull], slope]
    return minimize(loss, np.r_[prior, np.log(5)], jac=True, method="L-BFGS-B").x[:-1]


def drift_history(bar):
    """Every daily move back to the ETF's first, close to close and open to close."""
    index = [dt.datetime.fromtimestamp(t, NY).date().isoformat() for t in bar["ts"]]
    f = pd.DataFrame({k: bar[k] for k in ("open", "close", "adj")}, index=index, dtype=float); f = f[~f.index.duplicated(keep="last")].dropna()
    return pd.DataFrame(dict(post=np.log(f.adj).diff(), pre=np.log(f.close / f.open))).iloc[1:]


def fit_index(d):
    b = fit_scale(d); s = np.exp(design(d) @ b); e = (d.y - d.drift) / s; usual = e[(d.fed + d.jobs) == 0].abs().quantile(0.8); widen = {}
    for name in ("fed", "jobs"):
        g = e[d[name] > 0].abs(); n = len(g) / len(INDEX); widen[name] = max(1.0, 1 + (g.quantile(0.8) / usual - 1) * n / (n + 15))
    e = e / np.where(d.fed > 0, widen["fed"], np.where(d.jobs > 0, widen["jobs"], 1)); df, _, scale = student.fit(np.clip(e, -10, 10), floc=0)
    return dict(b=b, widen=widen, low=float(e.quantile(0.1)), high=float(e.quantile(0.9)), df=df, scale=scale)


def apply_index(d, m):
    s = np.exp(design(d) @ m["b"]) * np.where(d.fed > 0, m["widen"]["fed"], np.where(d.jobs > 0, m["widen"]["jobs"], 1))
    return pd.DataFrame(dict(date=d.date, sym=d.sym, y=d.y, low=d.drift + s * m["low"], high=d.drift + s * m["high"], fed=d.fed, jobs=d.jobs))


def main():
    a = argparse.ArgumentParser(); a.add_argument("--stories", required=True); a.add_argument("--cache", required=True); a.add_argument("--write", action="store_true")
    a = a.parse_args(); cache = pathlib.Path(a.cache); cache.mkdir(parents=True, exist_ok=True)
    stories = [json.loads(line) for line in (gzip.open if a.stories.endswith(".gz") else open)(a.stories, "rt")]
    counts = collections.Counter(t for s in stories for t in json.loads(s["tickers"]))
    symbols = [s for s, n in counts.items() if n >= 2 and re.fullmatch(r"[A-Z]{1,5}(-[AB])?", s) and s not in INDEX]
    bars = cached(cache, "daily", INDEX + symbols, daily("1y"))
    stocks = [s for s, b in bars.items() if s not in INDEX and b["type"] in ("EQUITY", "ETF") and b["cur"] == "USD" and len(b["ts"]) >= 90]
    today = dt.datetime.now(NY).date().isoformat()
    sessions = [d for d in features(bars["SPY"]).index if d < today]
    close = {d: dt.datetime.fromisoformat(d).replace(hour=13 if d in EARLY else 16, tzinfo=NY).timestamp() for d in sessions}

    news = collections.defaultdict(list)
    stamp = lambda v: dt.datetime.fromisoformat(v.replace("Z", "+00:00")).timestamp()
    for s in stories:
        tickers = [t for t in dict.fromkeys(json.loads(s["tickers"])) if t in bars and t not in INDEX]
        title = html.unescape(s["title"]); text = f"{title} {html.unescape(s['summary'] or '')}"
        for t in tickers if len(tickers) <= 4 else []:
            if about(t, bars[t]["name"], text):
                news[t].append((max(stamp(s["published_at"]), stamp(s["received_at"])), bool(EARNINGS.search(title))))
    covered = sorted(news, key=lambda s: -len(news[s]))[:650]
    ext = cached(cache, "intraday", INDEX + covered, intraday)

    market = cached(cache, "market10y", sorted({t[0] for t in WATCH if t[0] != "self"} | {"^VIX", "^VXN", "^VIX9D", "^VIX3M"}), daily("10y"))
    archive = min(at for v in news.values() for at, _ in v)
    start = dt.datetime.fromtimestamp(archive, NY).date().isoformat()
    P = panel(bars, stocks, sessions[-1]); P = P.join(vix_curve(market, pd.Index(sessions), "SPY"), on="date").dropna(subset=VIX); early = P[P.date < start]; har = fit_vol(early); P["base"] = np.exp(design(P) @ har)
    order = {d: i for i, d in enumerate(sessions)}
    rows = []
    for q in P[P.sym.isin(ext) & (P.date >= start)][["sym", "date", "base"]].itertuples():
        i = order.get(q.date)
        if i is None or i == 0 or i + 1 >= len(sessions) or q.date in EARLY: continue
        now_day, next_date = ext[q.sym].get(q.date, {}), sessions[i + 1]; next_day = ext[q.sym].get(next_date, {})
        if "close" not in now_day or "close" not in next_day: continue
        for point, minute in dict(s630=630, s720=720, s840=840, s930=930, post=1200, pre=510).items():
            src = next_day if point == "pre" else now_day
            if point not in src: continue
            phase = "session" if point[0] == "s" else point
            cutoff = (dt.datetime.fromisoformat(next_date if point == "pre" else q.date).replace(tzinfo=NY) + dt.timedelta(minutes=minute)).timestamp()
            since = close[sessions[i - 1]] if phase == "session" else close[q.date]
            earn = any(e for at, e in news.get(q.sym, []) if since < at <= cutoff)
            rows.append((q.date, phase, (960 - minute) / 390 if phase == "session" else 0.0, q.base, 0.0 if phase == "session" else np.log(src[point] / now_day["close"]), np.log(next_day["close"] / src[point]), float(earn)))
    R = pd.DataFrame(rows, columns="date phase frac base ext rem earn".split()); days = sorted(R.date.unique())

    model = {}
    for phase, G in R.groupby("phase"):
        tested = []
        for i in range(20, len(days), 3):
            train, test = G[G.date.isin(days[:i - 1])], G[G.date.isin(days[i:i + 3])]
            if test.empty: continue
            m = fit_phase(train); s = test.base * np.exp(log_scale(test, m["p"]))
            half = s * np.where(test.earn > 0, m["q80e"], m["q80"]); actual = test.ext + test.rem
            tested.append(pd.DataFrame(dict(date=test.date, earn=test.earn, hit=test.rem.abs() <= half, up=actual > 0, p=student.cdf(test.ext / (s * m["scale"]), m["df"]))))
        T = pd.concat(tested); m = fit_phase(G)
        print(f"{phase:8s} rows {len(G)} | tested {len(T)} on {T.date.nunique()} days | coverage {T.hit.mean():.3f} | earnings {T[T.earn > 0].hit.mean():.3f} (n={int(T.earn.sum())}) | Brier {((T.p - T.up) ** 2).mean():.4f}")
        model[phase] = dict(scale=round(m["p"][0], 4), earnings=round(m["p"][1], 4), move=round(m["p"][2], 4), session=round(float(np.exp(m["p"][3])), 4) if phase == "session" else 0,
                            low=round(-m["q80"], 4), high=round(m["q80"], 4), q80Earnings=round(m["q80e"], 4), tDf=round(m["df"], 2), tScale=round(m["scale"], 4),
                            tested=dict(days=int(T.date.nunique()), coverage=round(float(T.hit.mean()), 3), earningsCoverage=round(float(T[T.earn > 0].hit.mean()), 3), earningsCases=int(T.earn.sum())))

    long = cached(cache, "index10y", INDEX, daily("10y")); A = index_panel(long, market, sessions[-1], fed_days(cache), jobs_days()); tested = []
    history = {s: drift_history(b)[lambda h: h.index < today] for s, b in cached(cache, "index_all", INDEX, daily("max")).items()}
    for s, h in history.items():
        for kind in ("post", "pre"):
            y, guess = h[kind], h[kind].expanding(1250).median().shift(1); gain = (y.abs() - (y - guess).abs()).dropna()
            print(f"{s} drift {kind:4s} from earlier days only: miss {-100 * gain.mean() / y[gain.index].abs().mean():+.2f}% vs no change on {len(gain)} days from {gain.index[0]} (t {gain.mean() / gain.std() * len(gain) ** 0.5:.1f})")
    A["drift"] = np.concatenate([history[s].post.expanding().median().reindex(A.date[A.sym == s]).values for s in INDEX])
    starts = [f"{y}-{m}" for y in range(2020, int(sessions[-1][:4]) + 1) for m in ("01-01", "07-01")] + ["9999"]
    for a0, a1 in zip(starts, starts[1:]):
        test = A[(A.date >= a0) & (A.date < a1)]
        if len(test): tested.append(apply_index(test, fit_index(A[A.date < a0])))
    T = pd.concat(tested); hit = (T.y >= T.low) & (T.y <= T.high); m = fit_index(A); A["base"] = np.exp(design(A) @ m["b"]); base = A.set_index(["sym", "date"]).base; left = collections.defaultdict(list)
    for s in INDEX:
        for d0, d1 in zip(sessions, sessions[1:]):
            x, n = ext[s].get(d0, {}), ext[s].get(d1, {})
            if "close" not in x or "close" not in n or (s, d0) not in base.index: continue
            for phase, price in (("post", x.get("post")), ("pre", n.get("pre"))):
                if price: left[phase].append(np.log(n["close"] / price) / base[(s, d0)])
    rms = {k: float(np.mean(np.square(v)) ** 0.5) for k, v in left.items()}
    print(f"index    rows {len(A)} | tested {len(T)} on {T.date.nunique()} days | coverage {hit.mean():.3f} | Fed days {hit[T.fed > 0].mean():.3f} | jobs days {hit[T.jobs > 0].mean():.3f} | pre/post remaining move {rms['pre'] / rms['post']:.3f}")
    own = fit_scale(A, False); own[0] += np.log((A.y / np.exp(design(A, False) @ own)).abs().quantile(0.8) / (A.y / A.base).abs().quantile(0.8))
    r5 = lambda v: [round(float(x), 5) for x in v]
    means = lambda d: dict(volMeans=r5(np.log(d[VOLS].clip(lower=0.002)).mean()), vixMeans=r5(d[VIX].mean()))
    shared = dict(earnings=0, move=0, low=round(m["low"], 4), high=round(m["high"], 4), q80Earnings=None, tDf=round(m["df"], 2), tScale=round(m["scale"], 4),
                  tested=dict(days=int(T.date.nunique()), coverage=round(float(hit.mean()), 3), earningsCoverage=None, earningsCases=0))
    index = dict(vol=r5(m["b"][:6]), vix=r5(m["b"][6:]), ownVol=r5(own), **means(A), fed=round(m["widen"]["fed"], 3), jobs=round(m["widen"]["jobs"], 3), fedCoverage=round(float(hit[T.fed > 0].mean()), 3),
                 # The chance of a higher close starts from how often it happened; days the model thought calmer or stronger did no better.
                 usual={s: dict(since=int(h.index[0][:4]), drift={k: round(float(h[k].median()), 6) for k in ("post", "pre")}, upRate={k: round(float((h[k] > 0).mean()), 4) for k in ("post", "pre")}) for s, h in history.items()},
                 watch=[dict(symbol=t[0], label=t[1], sessions=t[2]) for t in WATCH],
                 phases=dict(post=dict(scale=0, session=0, **shared), pre=dict(scale=round(float(np.log(min(1, rms["pre"] / rms["post"]))), 4), session=0, **shared), session=dict(scale=0, session=model["session"]["session"], **shared)))
    stock = dict(vol=r5(har[:6]), vix=r5(har[6:]), ownVol=r5(fit_vol(early, False)), **means(early), phases=model)
    out = dict(version=f"next-day-{sessions[-1]}", newsFrom=start, fittedThrough=sessions[-1], stock=stock, index=index)
    text = "// Generated by scripts/next-day/fit.py; edit the script, not this file.\nimport type { NextDayModel } from './next-day';\n\nexport const nextDayModel: NextDayModel = " + json.dumps(out, indent=2) + ";\n"
    if a.write: (pathlib.Path(__file__).resolve().parents[2] / "backend/src/trading/next-day-model.ts").write_text(text)
    else: print(text)


main()
