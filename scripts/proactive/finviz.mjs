// Fetches insider and institutional transaction flow bias per sector from Finviz.
// Gracefully degrades to 'unavailable' on HTTP errors, blocks, or missing fields (never fabricates values).

const SECTOR_LEADERS = {
  XLK: ['AAPL', 'MSFT', 'NVDA'],
  XLC: ['GOOGL', 'META'],
  XLY: ['AMZN', 'TSLA'],
  XLP: ['WMT', 'COST'],
  XLE: ['XOM', 'CVX'],
  XLF: ['JPM', 'BAC', 'HOOD'],
  XLV: ['LLY', 'UNH'],
  XLI: ['GE', 'CAT'],
  XLB: ['LIN', 'FCX'],
  XLRE: ['PLD', 'AMT'],
  XLU: ['NEE', 'SO'],
};

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml',
};

function parseFinvizPercent(html, label) {
  const re = new RegExp(`>${label}</td>\\s*<td[^>]*>(?:<[^>]+>)*\\s*([+-]?\\d+(?:\\.\\d+)?)%`, 'i');
  const match = re.exec(html);
  if (!match) return null;
  const val = Number(match[1]);
  return Number.isFinite(val) ? val : null;
}

async function fetchSymbolFlows(symbol, fetchImpl = fetch) {
  try {
    const res = await fetchImpl(`https://finviz.com/quote.ashx?t=${encodeURIComponent(symbol)}`, {
      headers: HEADERS,
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return null;
    const html = await res.text();
    const insiderTrans = parseFinvizPercent(html, 'Insider Trans');
    const instTrans = parseFinvizPercent(html, 'Inst Trans');
    if (insiderTrans === null && instTrans === null) return null;
    return { symbol, insiderTrans, instTrans };
  } catch {
    return null;
  }
}

function classifyInsider(values) {
  if (!values.length) return 'unavailable';
  const avg = values.reduce((a, b) => a + b, 0) / values.length;
  if (avg >= 1.0) return 'buying';
  if (avg <= -1.0) return 'selling';
  return 'neutral';
}

function classifyInst(values) {
  if (!values.length) return 'unavailable';
  const avg = values.reduce((a, b) => a + b, 0) / values.length;
  if (avg >= 1.0) return 'accumulating';
  if (avg <= -1.0) return 'distributing';
  return 'neutral';
}

export async function fetchSectorFinvizFlows(sectorEtfs = Object.keys(SECTOR_LEADERS), { fetchImpl = fetch } = {}) {
  const observedAt = new Date().toISOString();
  const results = [];

  for (const etf of sectorEtfs) {
    const leaders = SECTOR_LEADERS[etf] ?? [];
    if (!leaders.length) continue;
    const insiders = [];
    const insts = [];
    for (const sym of leaders.slice(0, 2)) {
      const data = await fetchSymbolFlows(sym, fetchImpl);
      if (data) {
        if (data.insiderTrans !== null) insiders.push(data.insiderTrans);
        if (data.instTrans !== null) insts.push(data.instTrans);
      }
      await new Promise(r => setTimeout(r, 350));
    }
    results.push({
      sector_etf: etf,
      insider_flow_bias: classifyInsider(insiders),
      institutional_flow_bias: classifyInst(insts),
      source: 'finviz',
      observed_at: insiders.length || insts.length ? observedAt : null,
    });
  }

  return results;
}
