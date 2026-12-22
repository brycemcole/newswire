// Four-Stage Local Multi-Source News NLP Pipeline:
// Stage 1: 5-gram word-shingle 128-permutation MinHash + 16x8 LSH + exact Jaccard + semantic cosine dedup + syndication velocity
// Stage 2: Ticker/entity resolution (reusing Newswire + OpenFIGI map)
// Stage 3: Two-tier sentiment-semantics structured 6-field vector
// Stage 4: Self-exciting Hawkes process intensity kernel with category-specific decay half-lives

export interface RawNewsArticle {
  id: string;
  title: string;
  summary?: string;
  source: string;
  tickers?: string[];
  validFromMs: number;
  systemValidFromMs: number;
  /** Optional pre-classified channel/direction/size/confidence from Newswire's DeepSeek/Jev pipeline */
  channel?: string;
  direction?: number; // -1, 0, +1
  size?: 'major' | 'moderate' | 'minor';
  confidence?: number;
  /** Optional 6-field M3 Max / LLM structured semantic vector */
  semantics?: Partial<NewsSemantics>;
}

export interface NewsSemantics {
  event_category: 'energy' | 'rates' | 'trade' | 'growth' | 'credit' | 'geopolitics' | 'earnings' | 'macro' | 'general';
  surprise_direction: number; // [-1, 1]
  materiality: number;        // [0, 1]
  impact_horizon: 'intraday' | '1d' | '1w' | '1m';
  vol_direction: number;      // [-1 resolving uncertainty, +1 expanding uncertainty]
  novelty: number;            // [0, 1]
}

export interface CanonicalNewsEvent {
  id: string;
  canonicalId: string;
  isCanonical: boolean;
  minhash: number[];
  syndicationVelocity: number;
  tickers: string[];
  title: string;
  source: string;
  semantics: NewsSemantics;
  polarityScore: number;
  extractorTier: 'deepseek_impacts' | 'local_finbert_mlx' | 'heuristic_fallback';
  validFromMs: number;
  systemValidFromMs: number;
}

// ---------------------------------------------------------------------------
// Stage 1: 5-gram Word Shingles + 128-Permutation MinHash + 16x8 LSH
// ---------------------------------------------------------------------------

const NUM_PERMS = 128;
const LSH_BANDS = 16;
const LSH_ROWS = 8; // 16 * 8 = 128
const MERSENNE = 2147483647; // 2^31 - 1

// Deterministic universal hash coefficients (a*x + b) mod MERSENNE
const HASH_A: number[] = [];
const HASH_B: number[] = [];
{
  let s = 133742;
  const next = () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s;
  };
  for (let i = 0; i < NUM_PERMS; i++) {
    HASH_A.push((next() % (MERSENNE - 1)) + 1);
    HASH_B.push(next() % MERSENNE);
  }
}

function fnv1a32(str: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0) % MERSENNE;
}

export function normalizeNewsTokens(text: string): string[] {
  return (text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/[^\p{L}\p{N}%$]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

/** Builds 5-gram word shingles (falls back to shorter n-grams for short headlines) */
export function wordShingles(text: string, k = 5): Set<string> {
  const tokens = normalizeNewsTokens(text);
  const out = new Set<string>();
  if (tokens.length === 0) return out;
  const width = Math.min(k, Math.max(1, tokens.length));
  for (let i = 0; i <= tokens.length - width; i++) {
    out.add(tokens.slice(i, i + width).join(' '));
  }
  // Also add 2-grams when headline is short so near-duplicates still collide cleanly
  if (tokens.length < 8 && tokens.length >= 2) {
    for (let i = 0; i <= tokens.length - 2; i++) out.add(tokens.slice(i, i + 2).join(' '));
  }
  return out;
}

export function computeMinHash(text: string): number[] {
  const shingles = wordShingles(text, 5);
  const sig = new Array<number>(NUM_PERMS).fill(MERSENNE);
  if (!shingles.size) return sig;
  const hashed = [...shingles].map(fnv1a32);
  for (let p = 0; p < NUM_PERMS; p++) {
    const a = HASH_A[p];
    const b = HASH_B[p];
    const aHi = a >>> 15;
    const aLo = a & 0x7fff;
    let minVal = MERSENNE;
    for (let i = 0; i < hashed.length; i++) {
      // Exact modular multiplication without 53-bit overflow:
      // aHi < 2^16, aLo < 2^15, x < 2^31 => aHi*x < 2^47, aLo*x < 2^46, all exact in IEEE-754 double.
      const x = hashed[i];
      const hiMod = (aHi * x) % MERSENNE;
      const prod = (hiMod * 32768 + aLo * x + b) % MERSENNE;
      if (prod < minVal) minVal = prod;
    }
    sig[p] = minVal;
  }
  return sig;
}

export function lshBandKeys(sig: number[]): string[] {
  const keys: string[] = [];
  for (let b = 0; b < LSH_BANDS; b++) {
    const slice = sig.slice(b * LSH_ROWS, (b + 1) * LSH_ROWS);
    keys.push(`b${b}:${slice.join(',')}`);
  }
  return keys;
}

export function exactJaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

const STOPWORDS = new Set('the a an and or for with from that this after over into amid about says said will its has have had are was were by on in to of at as is be it'.split(' '));

/** Lightweight bag-of-tokens cosine similarity (SemDeDup proxy for paraphrased wire rewrites within 6h per ticker) */
export function tokenCosine(textA: string, textB: string): number {
  const count = (t: string) => {
    const m = new Map<string, number>();
    for (const w of normalizeNewsTokens(t)) {
      if (w.length <= 2 || STOPWORDS.has(w)) continue;
      m.set(w, (m.get(w) ?? 0) + 1);
    }
    return m;
  };
  const a = count(textA), b = count(textB);
  if (!a.size || !b.size) return 0;
  let dot = 0, na = 0, nb = 0;
  for (const [k, v] of a) {
    na += v * v;
    const bv = b.get(k);
    if (bv) dot += v * bv;
  }
  for (const v of b.values()) nb += v * v;
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}

// ---------------------------------------------------------------------------
// Stage 2: Local Ticker/Entity Normalizer (OpenFIGI-compatible core mapping)
// ---------------------------------------------------------------------------

const CORE_ENTITY_MAP: Record<string, string[]> = {
  's&p 500': ['SPY', 'SPX'], 'sp500': ['SPY', 'SPX'], 'nasdaq': ['QQQ', 'NDX'],
  'russell 2000': ['IWM'], 'federal reserve': ['SPY', 'QQQ', 'IWM'], 'fomc': ['SPY', 'QQQ', 'IWM'],
  'cpi': ['SPY', 'QQQ', 'IWM'], 'inflation': ['SPY', 'QQQ'], 'payroll': ['SPY', 'QQQ', 'IWM'],
  'tariff': ['SPY', 'QQQ', 'IWM'], 'nvidia': ['NVDA', 'QQQ', 'SPY'], 'apple': ['AAPL', 'QQQ', 'SPY'],
  'microsoft': ['MSFT', 'QQQ', 'SPY'], 'amazon': ['AMZN', 'QQQ', 'SPY'], 'meta': ['META', 'QQQ', 'SPY'],
  'alphabet': ['GOOGL', 'QQQ', 'SPY'], 'google': ['GOOGL', 'QQQ', 'SPY'], 'tesla': ['TSLA', 'QQQ', 'SPY'],
  'crude': ['SPY', 'XLE'], 'opec': ['SPY', 'XLE'], 'treasury': ['SPY', 'QQQ', 'IWM'],
};

export function linkTickers(article: RawNewsArticle): string[] {
  const set = new Set<string>((article.tickers ?? []).map(t => t.toUpperCase()));
  const text = `${article.title} ${article.summary ?? ''}`.toLowerCase();
  for (const [phrase, syms] of Object.entries(CORE_ENTITY_MAP)) {
    if (text.includes(phrase)) for (const s of syms) set.add(s);
  }
  // If broad macro impact from Newswire's DeepSeek classifier, link SPY/QQQ/SPX
  if (article.channel && ['rates', 'trade', 'growth', 'credit', 'geopolitics', 'energy'].includes(article.channel)) {
    set.add('SPY');
    set.add('SPX');
    set.add('QQQ');
  }
  return [...set].sort();
}

// ---------------------------------------------------------------------------
// Stage 3: Two-Tier Sentiment-Semantics Extraction
// ---------------------------------------------------------------------------

const VOL_EXPANDING_RE = /\b(war|attack|strike|tariff|shock|crisis|default|downgrade|warning|unexpected|surge|plunge|halt|emergency|escalation|probe|sanction|miss|cut guidance)\b/i;
const VOL_RESOLVING_RE = /\b(ceasefire|deal reached|agreement|resolved|in line|as expected|reaffirms|approved|settlement|de-escalation|truce)\b/i;

export function extractSemantics(article: RawNewsArticle, syndicationVelocity: number): {
  semantics: NewsSemantics;
  polarityScore: number;
  extractorTier: CanonicalNewsEvent['extractorTier'];
} {
  const text = `${article.title} ${article.summary ?? ''}`;
  if (article.semantics && article.semantics.event_category && Number.isFinite(article.semantics.materiality)) {
    const s = article.semantics;
    const semantics: NewsSemantics = {
      event_category: s.event_category as NewsSemantics['event_category'],
      surprise_direction: Math.max(-1, Math.min(1, s.surprise_direction ?? 0)),
      materiality: Math.max(0, Math.min(1, s.materiality ?? 0.5)),
      impact_horizon: s.impact_horizon ?? '1d',
      vol_direction: Math.max(-1, Math.min(1, s.vol_direction ?? 0)),
      novelty: Math.max(0, Math.min(1, s.novelty ?? 1 / Math.sqrt(Math.max(1, syndicationVelocity)))),
    };
    return {
      semantics,
      polarityScore: semantics.surprise_direction * semantics.materiality,
      extractorTier: 'local_finbert_mlx',
    };
  }

  const sizeMap = { major: 0.9, moderate: 0.55, minor: 0.25 } as const;
  const conf = Number.isFinite(article.confidence) ? Math.max(0, Math.min(1, article.confidence!)) : 0.5;
  const dir = article.direction ?? 0;
  const materiality = article.size ? sizeMap[article.size] * conf : 0.25 * conf;
  const channel = (article.channel ?? 'general') as NewsSemantics['event_category'];
  const validCategory = ['energy', 'rates', 'trade', 'growth', 'credit', 'geopolitics', 'earnings', 'macro', 'general'].includes(channel)
    ? channel : 'general';

  const impact_horizon: NewsSemantics['impact_horizon'] =
    validCategory === 'rates' || validCategory === 'trade' || validCategory === 'credit' ? '1w'
      : validCategory === 'earnings' || validCategory === 'energy' || validCategory === 'geopolitics' ? '1d'
        : 'intraday';

  const vol_direction = VOL_EXPANDING_RE.test(text) ? 0.75
    : VOL_RESOLVING_RE.test(text) ? -0.5
      : Math.abs(dir) > 0 ? 0.25 * materiality : 0;

  const novelty = Math.round((1 / Math.sqrt(Math.max(1, syndicationVelocity))) * 1000) / 1000;
  return {
    semantics: {
      event_category: validCategory,
      surprise_direction: Math.max(-1, Math.min(1, dir * conf)),
      materiality: Math.round(materiality * 1000) / 1000,
      impact_horizon,
      vol_direction: Math.round(vol_direction * 1000) / 1000,
      novelty,
    },
    polarityScore: Math.round(dir * materiality * 1000) / 1000,
    extractorTier: article.channel ? 'deepseek_impacts' : 'heuristic_fallback',
  };
}

/**
 * Runs Stage 1–3 streaming deduplication over chronological raw articles
 * within a rolling 72-hour LSH window + 6-hour same-ticker semantic cosine check.
 */
export function deduplicateAndExtractNews(articles: RawNewsArticle[]): CanonicalNewsEvent[] {
  // Sort strictly by earliest system availability (and event time) so canonical item is always earliest
  const sorted = [...articles].sort((a, b) => a.systemValidFromMs - b.systemValidFromMs || a.validFromMs - b.validFromMs);
  const lshIndex = new Map<string, number[]>();
  const canonicals: Array<{
    event: CanonicalNewsEvent;
    shingles: Set<string>;
    text: string;
  }> = [];
  const output: CanonicalNewsEvent[] = [];

  for (const item of sorted) {
    const text = `${item.title} ${(item.summary ?? '').slice(0, 300)}`.trim();
    const sig = computeMinHash(text);
    const shingles = wordShingles(text, 5);
    const bands = lshBandKeys(sig);
    const tickers = linkTickers(item);

    // Candidate collision lookup via LSH bands (72h rolling window)
    const candidateIdx = new Set<number>();
    for (const bk of bands) {
      const bucket = lshIndex.get(bk);
      if (bucket) for (const idx of bucket) candidateIdx.add(idx);
    }

    let matchedCanonical: CanonicalNewsEvent | null = null;
    for (const idx of candidateIdx) {
      const c = canonicals[idx];
      if (item.systemValidFromMs - c.event.systemValidFromMs > 72 * 3600_000) continue;
      if (exactJaccard(shingles, c.shingles) >= 0.80) {
        matchedCanonical = c.event;
        break;
      }
    }

    // Secondary semantic check (SemDeDup proxy): same ticker within 6 hours with cosine >= 0.72
    if (!matchedCanonical && tickers.length) {
      for (let i = canonicals.length - 1; i >= 0; i--) {
        const c = canonicals[i];
        if (item.systemValidFromMs - c.event.systemValidFromMs > 6 * 3600_000) break;
        const sharedTicker = tickers.some(t => c.event.tickers.includes(t));
        if (sharedTicker && tokenCosine(text, c.text) >= 0.72) {
          matchedCanonical = c.event;
          break;
        }
      }
    }

    if (matchedCanonical) {
      matchedCanonical.syndicationVelocity += 1;
      const { semantics, polarityScore, extractorTier } = extractSemantics(item, matchedCanonical.syndicationVelocity);
      output.push({
        id: item.id,
        canonicalId: matchedCanonical.id,
        isCanonical: false,
        minhash: sig,
        syndicationVelocity: matchedCanonical.syndicationVelocity,
        tickers,
        title: item.title,
        source: item.source,
        semantics,
        polarityScore,
        extractorTier,
        validFromMs: item.validFromMs,
        systemValidFromMs: item.systemValidFromMs,
      });
    } else {
      const { semantics, polarityScore, extractorTier } = extractSemantics(item, 1);
      const event: CanonicalNewsEvent = {
        id: item.id,
        canonicalId: item.id,
        isCanonical: true,
        minhash: sig,
        syndicationVelocity: 1,
        tickers,
        title: item.title,
        source: item.source,
        semantics,
        polarityScore,
        extractorTier,
        validFromMs: item.validFromMs,
        systemValidFromMs: item.systemValidFromMs,
      };
      const idx = canonicals.length;
      canonicals.push({ event, shingles, text });
      for (const bk of bands) {
        const list = lshIndex.get(bk);
        if (list) list.push(idx);
        else lshIndex.set(bk, [idx]);
      }
      output.push(event);
    }
  }
  return output;
}

// ---------------------------------------------------------------------------
// Stage 4: Self-Exciting Hawkes Process Intensity Kernel
//   \lambda_{s,c}(t) = \mu_{s,c} + \sum_{t_i < t} \alpha_c w_i \exp(-\beta_c (t - t_i))
// ---------------------------------------------------------------------------

/** Category-specific decay half-lives in hours */
const CATEGORY_HALF_LIFE_HOURS: Record<NewsSemantics['event_category'], number> = {
  general: 3,
  energy: 12,
  earnings: 24,
  growth: 24,
  geopolitics: 36,
  trade: 48,
  credit: 48,
  rates: 72,
  macro: 48,
};

const CATEGORY_ALPHA: Record<NewsSemantics['event_category'], number> = {
  general: 0.4,
  energy: 0.9,
  earnings: 1.0,
  growth: 0.95,
  geopolitics: 1.0,
  trade: 1.05,
  credit: 1.15,
  rates: 1.2,
  macro: 1.0,
};

export interface HawkesFeatures {
  status: 'ok' | 'stale' | 'unavailable';
  canonicalCount: number;
  latestEventAt: string | null;
  /** Signed directional intensity (fast 1d decay, medium 1w decay, slow 1m decay) */
  directionalFast: number;
  directionalMedium: number;
  directionalSlow: number;
  /** Volatility-expansion intensity (positive = uncertainty expanding, negative = resolving) */
  volExpansionIntensity: number;
  /** Attention clustering intensity (log(1 + syndication-weighted event count)) */
  attentionCluster: number;
  byCategory: Record<string, number>;
}

export function computeHawkesIntensity(
  events: CanonicalNewsEvent[],
  symbol: string,
  decisionMs: number,
  options: { lagMarginMs?: number; staleAfterMs?: number } = {},
): HawkesFeatures {
  const lagMarginMs = options.lagMarginMs ?? 5_000; // +5s conservative news parse lag
  const staleAfterMs = options.staleAfterMs ?? 24 * 3600_000;
  const sym = symbol.toUpperCase();

  // Strict PIT filter: only canonical events available before decisionMs - lagMarginMs
  const eligible = events.filter(e =>
    e.isCanonical &&
    e.validFromMs <= decisionMs &&
    e.systemValidFromMs <= decisionMs - lagMarginMs &&
    decisionMs - e.validFromMs <= 14 * 86_400_000 &&
    (e.tickers.length === 0 || e.tickers.includes(sym) || (['SPX', 'XSP'].includes(sym) && e.tickers.includes('SPY'))),
  );

  if (!eligible.length) {
    return {
      status: 'unavailable',
      canonicalCount: 0,
      latestEventAt: null,
      directionalFast: 0,
      directionalMedium: 0,
      directionalSlow: 0,
      volExpansionIntensity: 0,
      attentionCluster: 0,
      byCategory: {},
    };
  }

  let latestMs = 0;
  let directionalFast = 0;
  let directionalMedium = 0;
  let directionalSlow = 0;
  let volExpansionIntensity = 0;
  let attentionSum = 0;
  const byCategory: Record<string, number> = {};

  const betaFast = Math.LN2 / 6;     // 6h half-life for 1d horizon
  const betaMedium = Math.LN2 / 36;  // 36h half-life for 1w horizon
  const betaSlow = Math.LN2 / 120;   // 120h half-life for 1m horizon

  for (const e of eligible) {
    if (e.systemValidFromMs > latestMs) latestMs = e.systemValidFromMs;
    const ageHours = Math.max(0, (decisionMs - e.validFromMs) / 3_600_000);
    const cat = e.semantics.event_category;
    const betaCat = Math.LN2 / (CATEGORY_HALF_LIFE_HOURS[cat] ?? 12);
    const alpha = CATEGORY_ALPHA[cat] ?? 0.8;
    const attentionBoost = 1 + 0.15 * Math.log(Math.max(1, e.syndicationVelocity));
    const wSigned = alpha * e.semantics.surprise_direction * e.semantics.materiality * attentionBoost;
    const wVol = alpha * e.semantics.vol_direction * e.semantics.materiality * attentionBoost;

    const decayCat = Math.exp(-betaCat * ageHours);
    byCategory[cat] = (byCategory[cat] ?? 0) + wSigned * decayCat;

    directionalFast += wSigned * Math.exp(-betaFast * ageHours);
    directionalMedium += wSigned * Math.exp(-betaMedium * ageHours);
    directionalSlow += wSigned * Math.exp(-betaSlow * ageHours);
    volExpansionIntensity += wVol * decayCat;
    attentionSum += e.semantics.materiality * attentionBoost * Math.exp(-betaFast * ageHours);
  }

  const round4 = (n: number) => Math.round(n * 10000) / 10000;
  const status = decisionMs - latestMs > staleAfterMs ? 'stale' : 'ok';

  return {
    status,
    canonicalCount: eligible.length,
    latestEventAt: new Date(latestMs).toISOString(),
    directionalFast: round4(Math.tanh(directionalFast / 2.5)),
    directionalMedium: round4(Math.tanh(directionalMedium / 3.5)),
    directionalSlow: round4(Math.tanh(directionalSlow / 5.0)),
    volExpansionIntensity: round4(Math.tanh(volExpansionIntensity / 2.0)),
    attentionCluster: round4(Math.log1p(attentionSum)),
    byCategory: Object.fromEntries(Object.entries(byCategory).map(([k, v]) => [k, round4(v)])),
  };
}
