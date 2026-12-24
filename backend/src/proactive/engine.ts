import { addTradingSessions, nyDate } from '../quant/calendar';
import { sessionFor } from '../forecast';
import {
  extractWords,
  MACRO_ROTATION_RULES,
  SECTORS,
  sectorForSymbol,
  TICKER_GRAPH,
} from './exposure';

/** Plan funds (401(k) collective trusts) arrive as internal codes like SP.500.INDEX.PL.CL.D; show a name instead. */
export function isPlanFundCode(symbol: string): boolean {
  return (symbol.match(/\./g) ?? []).length >= 2;
}

export function readableSymbol(symbol: string): string {
  if (!isPlanFundCode(symbol)) return symbol;
  return TICKER_GRAPH[symbol]?.name ?? 'Plan fund';
}

export class ProactiveError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

export interface PortfolioPositionInput {
  symbol: string;
  shares?: number | null;
  market_value?: number | null;
  weight?: number | null;
  sector?: string | null;
  source?: string;
  observed_at?: string | null;
}

export interface PriceWatchItem {
  id: string;
  symbol: string;
  direction: string;
  target?: number;
  percent?: number;
}

export interface PortfolioContext {
  holdings: Array<{
    symbol: string;
    shares: number | null;
    market_value: number | null;
    weight: number | null;
    sector: string | null;
    observed_at: string | null;
  }>;
  heldSymbols: string[];
  watchedSymbols: string[];
  watches: PriceWatchItem[];
  sectors: string[];
  peers: Map<string, string[]>;
  suppliers: Map<string, string[]>;
}

export interface BrainTasteInput {
  liked?: Array<{ title?: string; content?: string; category?: string }>;
  saved?: Array<{ title?: string; content?: string; category?: string }>;
  disliked?: Array<{ title?: string; content?: string; category?: string }>;
}

export interface GateStoryInput {
  id: string;
  title: string;
  summary?: string;
  source: string;
  url: string;
  published_at: string;
  tickers?: string[];
  tags?: string[];
  priority?: string;
}

export interface SectorQuoteInput {
  symbol: string;
  change_pct: number | null;
  price?: number | null;
  observed_at: string | null;
  stale?: boolean;
}

export interface FinvizFlowInput {
  sector_etf: string;
  insider_flow_bias: 'buying' | 'selling' | 'neutral' | 'unavailable';
  institutional_flow_bias: 'accumulating' | 'distributing' | 'neutral' | 'unavailable';
  source?: string;
  observed_at?: string | null;
}

export interface ThesisEvidenceInput {
  symbol: string;
  story_id?: string | null;
  headline: string;
  source: string;
  url: string;
  published_at: string;
  stance?: 'supports' | 'threatens' | 'neutral';
  strength?: number;
  summary?: string;
}

const SYMBOL_RE = /^[A-Z0-9.^=-]{1,20}$/;

function cleanSymbol(raw: unknown): string {
  if (typeof raw !== 'string') throw new ProactiveError('Invalid symbol');
  const sym = raw.trim().toUpperCase();
  if (!SYMBOL_RE.test(sym)) throw new ProactiveError(`Invalid symbol: ${raw}`);
  return sym;
}

function isoTime(raw: unknown, fallback?: string): string {
  if (raw === undefined || raw === null || raw === '') {
    if (fallback !== undefined) return fallback;
    throw new ProactiveError('Missing timestamp');
  }
  if (typeof raw !== 'string') throw new ProactiveError('Invalid timestamp');
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) throw new ProactiveError(`Invalid timestamp: ${raw}`);
  return new Date(ms).toISOString();
}

function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

// ---------------------------------------------------------------------------
// 0. Portfolio Context (Plaid positions + Device stock_symbols + Price watches)
// ---------------------------------------------------------------------------

export async function syncPortfolioContext(
  db: D1Database,
  positions: PortfolioPositionInput[],
  nowMs = Date.now(),
  deviceToken?: string | null,
): Promise<{ synced: number; updated_at: string; owner_device_registered: boolean }> {
  if (!Array.isArray(positions) || positions.length > 250) {
    throw new ProactiveError('positions must be an array of at most 250 items');
  }
  const nowIso = new Date(nowMs).toISOString();
  const cleaned = positions.map(p => {
    const symbol = cleanSymbol(p?.symbol);
    const shares = typeof p.shares === 'number' && Number.isFinite(p.shares) ? p.shares : null;
    const marketValue = typeof p.market_value === 'number' && Number.isFinite(p.market_value) ? p.market_value : null;
    const weight = typeof p.weight === 'number' && Number.isFinite(p.weight) ? p.weight : null;
    const sector = sectorForSymbol(symbol, p.sector ?? null);
    const source = typeof p.source === 'string' && p.source.trim() ? p.source.trim().slice(0, 40) : 'plaid';
    const observedAt = p.observed_at ? isoTime(p.observed_at) : null;
    return { symbol, shares, marketValue, weight, sector, source, observedAt };
  });

  const cleanToken = typeof deviceToken === 'string' ? deviceToken.trim().toLowerCase() : '';
  const validToken = /^[0-9a-f]{64,200}$/.test(cleanToken) ? cleanToken : null;

  const stmts: D1PreparedStatement[] = [db.prepare('DELETE FROM proactive_portfolio_context')];
  for (const row of cleaned) {
    stmts.push(
      db.prepare(
        `INSERT INTO proactive_portfolio_context
         (symbol, shares, market_value, weight, sector, source, observed_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(row.symbol, row.shares, row.marketValue, row.weight, row.sector, row.source, row.observedAt, nowIso),
    );
  }
  if (validToken) {
    stmts.push(
      db.prepare(
        `INSERT INTO proactive_owner_devices (device_token, updated_at)
         VALUES (?, ?)
         ON CONFLICT(device_token) DO UPDATE SET updated_at = excluded.updated_at`,
      ).bind(validToken, nowIso),
    );
  }
  await db.batch(stmts);
  return { synced: cleaned.length, updated_at: nowIso, owner_device_registered: Boolean(validToken) };
}

export async function listProactiveOwnerDevices(db: D1Database): Promise<string[]> {
  const rows = await db.prepare('SELECT device_token FROM proactive_owner_devices ORDER BY updated_at DESC').all<Record<string, unknown>>();
  return rows.results.map(r => String(r.device_token).toLowerCase()).filter(Boolean);
}

export async function loadPortfolioContext(db: D1Database): Promise<PortfolioContext> {
  const ownerTokens = await listProactiveOwnerDevices(db);
  const [ctxRows, deviceRows] = await Promise.all([
    db.prepare('SELECT symbol, shares, market_value, weight, sector, observed_at FROM proactive_portfolio_context ORDER BY COALESCE(market_value, 0) DESC, symbol ASC').all<Record<string, unknown>>(),
    ownerTokens.length > 0
      ? db.prepare('SELECT stock_symbols, price_watches FROM devices WHERE token IN (SELECT device_token FROM proactive_owner_devices)').all<Record<string, unknown>>()
      : db.prepare('SELECT stock_symbols, price_watches FROM devices').all<Record<string, unknown>>(),
  ]);

  const holdingsMap = new Map<string, PortfolioContext['holdings'][number]>();
  for (const r of ctxRows.results) {
    const symbol = String(r.symbol).toUpperCase();
    holdingsMap.set(symbol, {
      symbol,
      shares: typeof r.shares === 'number' ? r.shares : null,
      market_value: typeof r.market_value === 'number' ? r.market_value : null,
      weight: typeof r.weight === 'number' ? r.weight : null,
      sector: typeof r.sector === 'string' ? r.sector : sectorForSymbol(symbol),
      observed_at: typeof r.observed_at === 'string' ? r.observed_at : null,
    });
  }

  const watchedMap = new Map<string, PriceWatchItem>();
  for (const d of deviceRows.results) {
    try {
      const syms = JSON.parse(String(d.stock_symbols ?? '[]'));
      if (Array.isArray(syms)) {
        for (const s of syms) {
          if (typeof s !== 'string') continue;
          const sym = s.trim().toUpperCase();
          if (SYMBOL_RE.test(sym) && !holdingsMap.has(sym)) {
            holdingsMap.set(sym, {
              symbol: sym,
              shares: null,
              market_value: null,
              weight: null,
              sector: sectorForSymbol(sym),
              observed_at: null,
            });
          }
        }
      }
    } catch { /* ignore malformed JSON */ }
    try {
      const watches = JSON.parse(String(d.price_watches ?? '[]'));
      if (Array.isArray(watches)) {
        for (const w of watches) {
          if (!w || typeof w !== 'object' || typeof w.symbol !== 'string') continue;
          const sym = w.symbol.trim().toUpperCase();
          if (!SYMBOL_RE.test(sym)) continue;
          const id = typeof w.id === 'string' ? w.id : `${sym}:${w.direction ?? 'above'}`;
          watchedMap.set(id, {
            id,
            symbol: sym,
            direction: typeof w.direction === 'string' ? w.direction : 'above',
            target: typeof w.target === 'number' ? w.target : undefined,
            percent: typeof w.percent === 'number' ? w.percent : undefined,
          });
        }
      }
    } catch { /* ignore malformed JSON */ }
  }

  const holdings = [...holdingsMap.values()];
  const heldSymbols = holdings.map(h => h.symbol);
  const watches = [...watchedMap.values()];
  const watchedSymbols = [...new Set(watches.map(w => w.symbol))];
  const allRelevant = [...new Set([...heldSymbols, ...watchedSymbols])];

  const sectorSet = new Set<string>();
  const peers = new Map<string, string[]>();
  const suppliers = new Map<string, string[]>();

  for (const sym of allRelevant) {
    const explicit = holdingsMap.get(sym)?.sector ?? null;
    const sec = sectorForSymbol(sym, explicit);
    if (sec) sectorSet.add(sec);
    const node = TICKER_GRAPH[sym];
    if (node) {
      for (const peer of node.peers) {
        if (!allRelevant.includes(peer)) {
          const list = peers.get(peer) ?? [];
          if (!list.includes(sym)) list.push(sym);
          peers.set(peer, list);
        }
      }
      for (const sup of node.suppliers) {
        if (!allRelevant.includes(sup)) {
          const list = suppliers.get(sup) ?? [];
          if (!list.includes(sym)) list.push(sym);
          suppliers.set(sup, list);
        }
      }
    }
  }

  return {
    holdings,
    heldSymbols,
    watchedSymbols,
    watches,
    sectors: [...sectorSet],
    peers,
    suppliers,
  };
}

// ---------------------------------------------------------------------------
// 1. Portfolio-Aware Gate + One-Tap Labels Benchmark
// ---------------------------------------------------------------------------

type HoldingTier = 'core' | 'meaningful' | 'small' | 'dust' | 'unknown';

function classifyHoldingSize(holding?: PortfolioContext['holdings'][number]): {
  tier: HoldingTier;
  weight: number | null;
  market_value: number | null;
  label: string;
} {
  if (!holding) return { tier: 'unknown', weight: null, market_value: null, label: '' };
  const mv = holding.market_value;
  const w = holding.weight;
  const parts: string[] = [];
  if (typeof w === 'number' && Number.isFinite(w)) parts.push(`${(w * 100).toFixed(w < 0.01 ? 1 : 0)}%`);
  if (typeof mv === 'number' && Number.isFinite(mv)) parts.push(`$${mv < 100 ? mv.toFixed(0) : Math.round(mv).toLocaleString('en-US')}`);
  const label = parts.length ? ` (${parts.join(' · ')})` : '';

  if ((typeof mv === 'number' && mv < 25) || (typeof w === 'number' && w < 0.01)) {
    return { tier: 'dust', weight: w, market_value: mv, label };
  }
  if ((typeof mv === 'number' && mv < 100) || (typeof w === 'number' && w < 0.03)) {
    return { tier: 'small', weight: w, market_value: mv, label };
  }
  if (typeof w === 'number' && w >= 0.1) {
    return { tier: 'core', weight: w, market_value: mv, label };
  }
  if (typeof w === 'number' || typeof mv === 'number') {
    return { tier: 'meaningful', weight: w, market_value: mv, label };
  }
  return { tier: 'unknown', weight: null, market_value: null, label: '' };
}

function tierRank(tier: HoldingTier): number {
  switch (tier) {
    case 'core': return 4;
    case 'meaningful': return 3;
    case 'unknown': return 2;
    case 'small': return 1;
    case 'dust': return 0;
  }
}

export function headlineSentiment(text: string): 'positive' | 'negative' | 'neutral' {
  const neg = /\b(fall|falls|fell|drop|drops|plunge|retreat|retreats|slump|snaps? .*rally|miss|misses|cuts? guidance|downgrade|grilling|hearing|contradict|probe|lawsuit|antitrust|ban|tariff|rate hike|jitters|strike|strikes|batter|warning|slowdown|loss|decline|embattled|scrutiny|spy)\b/i.test(text);
  const pos = /\b(beat|beats|raises? guidance|upgrade|rally|rallies|surge|surges|jump|jumps|breakthrough|record|expands?|approval|contract win|rate cut|dovish|rebound|pared .*losses)\b/i.test(text);
  if (neg && !pos) return 'negative';
  if (pos && !neg) return 'positive';
  if (neg && pos) return 'negative'; // mixed risk headlines default cautious
  return 'neutral';
}

function normalizedHeadlineKey(title: string): string {
  return title.toLowerCase().replace(/^update:\s*/i, '').replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 90);
}

function buildTasteKeywords(taste?: BrainTasteInput): { positive: Map<string, number>; negative: Set<string> } {
  const positive = new Map<string, number>();
  const negative = new Set<string>();
  if (!taste) return { positive, negative };
  for (const item of taste.liked ?? []) {
    for (const w of extractWords(`${item.title ?? ''} ${item.content ?? ''} ${item.category ?? ''}`)) {
      positive.set(w, (positive.get(w) ?? 0) + 1);
    }
  }
  for (const item of taste.saved ?? []) {
    for (const w of extractWords(`${item.title ?? ''} ${item.content ?? ''} ${item.category ?? ''}`)) {
      positive.set(w, (positive.get(w) ?? 0) + 1.5);
    }
  }
  for (const item of taste.disliked ?? []) {
    for (const w of extractWords(`${item.title ?? ''} ${item.content ?? ''}`)) {
      negative.add(w);
    }
  }
  return { positive, negative };
}

export function evaluateGateStory(
  story: GateStoryInput,
  ctx: PortfolioContext,
  taste?: BrainTasteInput,
  pingThreshold = 55,
): {
  score: number;
  exposure_type: 'direct' | 'watch' | 'supplier' | 'peer' | 'sector' | 'brain_taste' | 'none';
  matched_symbols: string[];
  matched_sectors: string[];
  brain_affinity: number;
  should_ping: boolean;
  reason: string;
} {
  const text = `${story.title} ${story.summary ?? ''}`.toLowerCase();
  const storyTickers = new Set((story.tickers ?? []).map(t => t.trim().toUpperCase()).filter(Boolean));
  const heldMap = new Map(ctx.holdings.map(h => [h.symbol, h]));
  const heldSet = new Set(ctx.heldSymbols);
  const watchSet = new Set(ctx.watchedSymbols);

  const directHits: string[] = [];
  const watchHits: string[] = [];
  const supplierHits: Array<{ supplier: string; forHoldings: string[] }> = [];
  const peerHits: Array<{ peer: string; forHoldings: string[] }> = [];
  const sectorHits: string[] = [];

  for (const sym of heldSet) {
    const node = TICKER_GRAPH[sym];
    const aliasHit = node?.aliases.some(a => text.includes(a)) ?? false;
    if (storyTickers.has(sym) || aliasHit) directHits.push(sym);
  }
  for (const sym of watchSet) {
    if (directHits.includes(sym)) continue;
    const node = TICKER_GRAPH[sym];
    const aliasHit = node?.aliases.some(a => text.includes(a)) ?? false;
    if (storyTickers.has(sym) || aliasHit) watchHits.push(sym);
  }

  for (const [sup, forHoldings] of ctx.suppliers.entries()) {
    const node = TICKER_GRAPH[sup];
    const aliasHit = node?.aliases.some(a => text.includes(a)) ?? false;
    if (storyTickers.has(sup) || aliasHit) supplierHits.push({ supplier: sup, forHoldings });
  }
  for (const [peer, forHoldings] of ctx.peers.entries()) {
    const node = TICKER_GRAPH[peer];
    const aliasHit = node?.aliases.some(a => text.includes(a)) ?? false;
    if (storyTickers.has(peer) || aliasHit) peerHits.push({ peer, forHoldings });
  }

  for (const secEtf of ctx.sectors) {
    const def = SECTORS[secEtf];
    if (!def) continue;
    if (storyTickers.has(secEtf) || def.keywords.some(kw => text.includes(kw))) {
      sectorHits.push(secEtf);
    }
  }

  const { positive, negative } = buildTasteKeywords(taste);
  let brainAffinity = 0;
  if (positive.size > 0 || negative.size > 0) {
    const words = new Set(extractWords(text));
    let posScore = 0;
    let negHits = 0;
    for (const w of words) {
      if (positive.has(w)) posScore += Math.min(3, positive.get(w)!);
      if (negative.has(w)) negHits += 1;
    }
    brainAffinity = Math.max(-10, Math.min(20, Math.round(posScore * 2.5 - negHits * 3)));
  }

  // Evaluate highest holding size tier among impacted holdings
  const bestTierFor = (symbols: string[]): { tier: HoldingTier; bestSym: string | null; label: string } => {
    let best: { tier: HoldingTier; bestSym: string | null; label: string } = { tier: 'dust', bestSym: null, label: '' };
    if (!symbols.length) return { tier: 'unknown', bestSym: null, label: '' };
    let assigned = false;
    for (const s of symbols) {
      const info = classifyHoldingSize(heldMap.get(s));
      if (!assigned || tierRank(info.tier) > tierRank(best.tier)) {
        best = { tier: info.tier, bestSym: s, label: info.label };
        assigned = true;
      }
    }
    return best;
  };

  let score = 0;
  let exposureType: 'direct' | 'watch' | 'supplier' | 'peer' | 'sector' | 'brain_taste' | 'none' = 'none';
  const reasons: string[] = [];
  let hasMaterialExposure = false;

  if (directHits.length > 0) {
    const best = bestTierFor(directHits);
    const base = best.tier === 'core' ? 82 : best.tier === 'dust' ? 32 : best.tier === 'small' ? 52 : 72;
    score += base + Math.min(10, (directHits.length - 1) * 5);
    exposureType = 'direct';
    const formatted = directHits.map(s => `${readableSymbol(s)}${classifyHoldingSize(heldMap.get(s)).label}`).join(', ');
    if (best.tier === 'core') {
      reasons.push(`Core holding: ${formatted}`);
      hasMaterialExposure = true;
    } else if (best.tier === 'dust') {
      reasons.push(`Tiny position: ${formatted} (ping suppressed)`);
    } else {
      reasons.push(`Direct holding: ${formatted}`);
      hasMaterialExposure = true;
    }
  }
  if (watchHits.length > 0) {
    score += directHits.length > 0 ? 10 : 62;
    if (exposureType === 'none') exposureType = 'watch';
    reasons.push(`Price watch: ${watchHits.map(readableSymbol).join(', ')}`);
    hasMaterialExposure = true;
  }
  if (supplierHits.length > 0) {
    const impactedHoldings = supplierHits.flatMap(s => s.forHoldings);
    const best = bestTierFor(impactedHoldings);
    const delta = best.tier === 'core' ? 64 : best.tier === 'dust' ? 18 : best.tier === 'small' ? 38 : 54;
    score += directHits.length > 0 ? Math.min(10, Math.round(delta / 6)) : delta;
    if (exposureType === 'none') exposureType = 'supplier';
    const desc = supplierHits.slice(0, 2).map(s => `${s.supplier} -> ${s.forHoldings.map(h => `${readableSymbol(h)}${classifyHoldingSize(heldMap.get(h)).label}`).join('/')}`).join('; ');
    reasons.push(best.tier === 'dust' ? `Tiny supplier link: ${desc}` : `Supplier link: ${desc}`);
    if (best.tier !== 'dust') hasMaterialExposure = true;
  }
  if (peerHits.length > 0) {
    const impactedHoldings = peerHits.flatMap(p => p.forHoldings);
    const best = bestTierFor(impactedHoldings);
    const delta = best.tier === 'core' ? 56 : best.tier === 'dust' ? 14 : best.tier === 'small' ? 32 : 46;
    score += directHits.length > 0 ? Math.min(8, Math.round(delta / 6)) : delta;
    if (exposureType === 'none') exposureType = 'peer';
    const desc = peerHits.slice(0, 2).map(p => `${p.peer} vs ${p.forHoldings.map(h => `${readableSymbol(h)}${classifyHoldingSize(heldMap.get(h)).label}`).join('/')}`).join('; ');
    reasons.push(best.tier === 'dust' ? `Tiny peer link: ${desc}` : `Peer read-through: ${desc}`);
    if (best.tier !== 'dust') hasMaterialExposure = true;
  }
  if (sectorHits.length > 0) {
    score += score > 0 ? 6 : 34;
    if (exposureType === 'none') exposureType = 'sector';
    reasons.push(`Sector exposure: ${sectorHits.map(e => SECTORS[e]?.name ?? e).join(', ')}`);
    if (story.priority === 'breaking' || story.priority === 'urgent') hasMaterialExposure = true;
  }

  if (story.priority === 'breaking') score += 10;
  else if (story.priority === 'urgent') score += 5;

  if (brainAffinity !== 0) {
    score += brainAffinity;
    if (exposureType === 'none' && brainAffinity >= 8) exposureType = 'brain_taste';
    if (brainAffinity > 0) reasons.push(`Brain taste +${brainAffinity}`);
    else reasons.push(`Brain mute ${brainAffinity}`);
  }

  score = Math.max(0, Math.min(100, Math.round(score)));
  const matchedSymbols = [...new Set([
    ...directHits,
    ...watchHits,
    ...supplierHits.flatMap(s => [s.supplier, ...s.forHoldings]),
    ...peerHits.flatMap(p => [p.peer, ...p.forHoldings]),
  ])];

  // Ping only when material portfolio/watch exposure clears threshold (dust positions like $4 AAOI do not ping)
  const shouldPing = hasMaterialExposure && score >= pingThreshold;

  return {
    score,
    exposure_type: exposureType,
    matched_symbols: matchedSymbols,
    matched_sectors: sectorHits,
    brain_affinity: brainAffinity,
    should_ping: shouldPing,
    reason: reasons.length ? reasons.join(' · ') : 'No portfolio, watch, or sector exposure',
  };
}

export async function scoreGateStories(
  db: D1Database,
  stories: GateStoryInput[],
  taste?: BrainTasteInput,
  nowMs = Date.now(),
): Promise<{ scored: number; ping_candidates: Array<Record<string, unknown>> }> {
  if (!Array.isArray(stories) || stories.length > 200) {
    throw new ProactiveError('stories must be an array of at most 200 items');
  }
  const ctx = await loadPortfolioContext(db);
  const scoredAt = new Date(nowMs).toISOString();
  const pingCandidates: Array<Record<string, unknown>> = [];

  const seenTitles = new Set<string>();
  const dedupedStories = stories.filter(s => {
    if (!s || typeof s.id !== 'string' || typeof s.title !== 'string' || typeof s.url !== 'string') return false;
    const key = normalizedHeadlineKey(s.title);
    if (seenTitles.has(key)) return false;
    seenTitles.add(key);
    return true;
  });

  for (const s of dedupedStories) {
    const evaluated = evaluateGateStory(s, ctx, taste);
    const id = newId('gate');
    const publishedAt = isoTime(s.published_at, scoredAt);
    await db.prepare(
      `INSERT INTO proactive_gate_scores
       (id, story_id, title, source, url, published_at, scored_at, score, exposure_type, matched_symbols, matched_sectors, brain_affinity, should_ping, reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(story_id) DO UPDATE SET
         score = excluded.score,
         exposure_type = excluded.exposure_type,
         matched_symbols = excluded.matched_symbols,
         matched_sectors = excluded.matched_sectors,
         brain_affinity = excluded.brain_affinity,
         should_ping = excluded.should_ping,
         reason = excluded.reason,
         scored_at = excluded.scored_at`,
    ).bind(
      id,
      s.id,
      s.title.slice(0, 300),
      (s.source || 'wire').slice(0, 100),
      s.url.slice(0, 2000),
      publishedAt,
      scoredAt,
      evaluated.score,
      evaluated.exposure_type,
      JSON.stringify(evaluated.matched_symbols),
      JSON.stringify(evaluated.matched_sectors),
      evaluated.brain_affinity,
      evaluated.should_ping ? 1 : 0,
      evaluated.reason,
    ).run();

    if (evaluated.should_ping) {
      const existing = await db.prepare('SELECT id, pinged_at FROM proactive_gate_scores WHERE story_id = ?').bind(s.id).first<{ id: string; pinged_at: string | null }>();
      if (existing && !existing.pinged_at) {
        pingCandidates.push({
          id: existing.id,
          story_id: s.id,
          title: s.title,
          source: s.source,
          url: s.url,
          ...evaluated,
        });
      }
    }
  }

  return { scored: stories.length, ping_candidates: pingCandidates };
}

export async function markGatePinged(db: D1Database, gateIds: string[], nowMs = Date.now()): Promise<number> {
  if (!gateIds.length) return 0;
  const nowIso = new Date(nowMs).toISOString();
  const stmts = gateIds.map(id => db.prepare('UPDATE proactive_gate_scores SET pinged_at = ? WHERE id = ? AND pinged_at IS NULL').bind(nowIso, id));
  await db.batch(stmts);
  return gateIds.length;
}

export async function labelGateItem(
  db: D1Database,
  gateId: string,
  label: string,
  note?: string | null,
  nowMs = Date.now(),
): Promise<{ id: string; gate_id: string; label: string; labeled_at: string }> {
  if (!['useful', 'noise', 'acted'].includes(label)) {
    throw new ProactiveError('label must be useful, noise, or acted');
  }
  const gate = await db.prepare('SELECT id, story_id FROM proactive_gate_scores WHERE id = ?').bind(gateId).first<{ id: string; story_id: string }>();
  if (!gate) throw new ProactiveError('Gate item not found', 404);
  const id = newId('lbl');
  const labeledAt = new Date(nowMs).toISOString();
  await db.prepare(
    `INSERT INTO proactive_labels (id, gate_id, story_id, label, note, labeled_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(gate_id) DO UPDATE SET label = excluded.label, note = excluded.note, labeled_at = excluded.labeled_at`,
  ).bind(id, gate.id, gate.story_id, label, note ? String(note).slice(0, 300) : null, labeledAt).run();
  return { id, gate_id: gate.id, label, labeled_at: labeledAt };
}

export async function getGateFeed(db: D1Database, limit = 40, onlyPings = false) {
  const safeLimit = Math.max(1, Math.min(100, Math.trunc(limit)));
  const where = onlyPings ? 'WHERE g.should_ping = 1' : 'WHERE g.score > 0';
  const rows = await db.prepare(
    `SELECT g.*, l.label AS user_label, l.labeled_at AS user_labeled_at
     FROM proactive_gate_scores g
     LEFT JOIN proactive_labels l ON l.gate_id = g.id
     ${where}
     ORDER BY g.scored_at DESC, g.score DESC
     LIMIT ?`,
  ).bind(safeLimit).all<Record<string, unknown>>();

  const seenTitles = new Set<string>();
  return rows.results
    .filter(r => {
      const key = normalizedHeadlineKey(String(r.title ?? ''));
      if (seenTitles.has(key)) return false;
      seenTitles.add(key);
      return true;
    })
    .map(r => ({
    id: r.id,
    story_id: r.story_id,
    title: r.title,
    source: r.source,
    url: r.url,
    published_at: r.published_at,
    scored_at: r.scored_at,
    score: Number(r.score),
    exposure_type: r.exposure_type,
    matched_symbols: JSON.parse(String(r.matched_symbols ?? '[]')),
    matched_sectors: JSON.parse(String(r.matched_sectors ?? '[]')),
    brain_affinity: Number(r.brain_affinity ?? 0),
    should_ping: Boolean(r.should_ping),
    pinged_at: r.pinged_at ?? null,
    reason: r.reason,
    user_label: r.user_label ?? null,
    user_labeled_at: r.user_labeled_at ?? null,
  }));
}

export async function getGateBenchmark(db: D1Database) {
  const rows = await db.prepare(
    `SELECT g.exposure_type, g.should_ping, l.label, COUNT(*) AS n
     FROM proactive_labels l
     JOIN proactive_gate_scores g ON g.id = l.gate_id
     GROUP BY g.exposure_type, g.should_ping, l.label`,
  ).all<Record<string, unknown>>();

  let useful = 0, acted = 0, noise = 0;
  let pingUseful = 0, pingNoise = 0;
  const byExposure: Record<string, { useful: number; acted: number; noise: number; precision: number | null }> = {};

  for (const r of rows.results) {
    const n = Number(r.n);
    const label = String(r.label);
    const exp = String(r.exposure_type);
    const bucket = byExposure[exp] ?? { useful: 0, acted: 0, noise: 0, precision: null };
    if (label === 'useful') { useful += n; bucket.useful += n; if (r.should_ping) pingUseful += n; }
    else if (label === 'acted') { acted += n; bucket.acted += n; if (r.should_ping) pingUseful += n; }
    else if (label === 'noise') { noise += n; bucket.noise += n; if (r.should_ping) pingNoise += n; }
    byExposure[exp] = bucket;
  }

  for (const bucket of Object.values(byExposure)) {
    const tot = bucket.useful + bucket.acted + bucket.noise;
    bucket.precision = tot > 0 ? Math.round(((bucket.useful + bucket.acted) / tot) * 1000) / 1000 : null;
  }

  const total = useful + acted + noise;
  const pingTotal = pingUseful + pingNoise;
  return {
    total_labeled: total,
    useful,
    acted,
    noise,
    signal_precision: total > 0 ? Math.round(((useful + acted) / total) * 1000) / 1000 : null,
    ping_precision: pingTotal > 0 ? Math.round((pingUseful / pingTotal) * 1000) / 1000 : null,
    by_exposure: byExposure,
  };
}

// ---------------------------------------------------------------------------
// 2. Thesis Watch (One-line why_own + what_breaks per holding)
// ---------------------------------------------------------------------------

export async function listTheses(db: D1Database) {
  const [theses, evidence] = await Promise.all([
    db.prepare('SELECT * FROM proactive_theses ORDER BY CASE status WHEN \'at_risk\' THEN 0 WHEN \'watch\' THEN 1 ELSE 2 END, symbol ASC').all<Record<string, unknown>>(),
    db.prepare('SELECT * FROM proactive_thesis_evidence ORDER BY detected_at DESC LIMIT 80').all<Record<string, unknown>>(),
  ]);

  const bySymbol = new Map<string, Array<Record<string, unknown>>>();
  for (const e of evidence.results) {
    const sym = String(e.symbol);
    const list = bySymbol.get(sym) ?? [];
    if (list.length < 5) list.push(e);
    bySymbol.set(sym, list);
  }

  return theses.results.map(t => ({
    symbol: String(t.symbol),
    why_own: String(t.why_own),
    what_breaks: String(t.what_breaks),
    status: String(t.status) as 'intact' | 'watch' | 'at_risk',
    support_count: Number(t.support_count ?? 0),
    threat_count: Number(t.threat_count ?? 0),
    last_scanned_at: t.last_scanned_at ? String(t.last_scanned_at) : null,
    last_alerted_at: t.last_alerted_at ? String(t.last_alerted_at) : null,
    updated_at: String(t.updated_at),
    recent_evidence: bySymbol.get(String(t.symbol)) ?? [],
  }));
}

export async function upsertThesis(
  db: D1Database,
  symbolRaw: string,
  whyOwn: unknown,
  whatBreaks: unknown,
  nowMs = Date.now(),
) {
  const symbol = cleanSymbol(symbolRaw);
  const why = typeof whyOwn === 'string' ? whyOwn.trim() : '';
  const breaks = typeof whatBreaks === 'string' ? whatBreaks.trim() : '';
  if (!why || why.length > 400) throw new ProactiveError('why_own must be 1–400 characters');
  if (!breaks || breaks.length > 400) throw new ProactiveError('what_breaks must be 1–400 characters');
  const nowIso = new Date(nowMs).toISOString();

  await db.prepare(
    `INSERT INTO proactive_theses (symbol, why_own, what_breaks, status, updated_at)
     VALUES (?, ?, ?, 'intact', ?)
     ON CONFLICT(symbol) DO UPDATE SET why_own = excluded.why_own, what_breaks = excluded.what_breaks, updated_at = excluded.updated_at`,
  ).bind(symbol, why, breaks, nowIso).run();

  return db.prepare('SELECT * FROM proactive_theses WHERE symbol = ?').bind(symbol).first();
}

export async function deleteThesis(db: D1Database, symbolRaw: string): Promise<boolean> {
  const symbol = cleanSymbol(symbolRaw);
  const res = await db.prepare('DELETE FROM proactive_theses WHERE symbol = ?').bind(symbol).run();
  return (res.meta.changes ?? 0) > 0;
}

export function classifyHeadlineAgainstThesis(
  headline: string,
  whyOwn: string,
  whatBreaks: string,
): { stance: 'supports' | 'threatens' | 'neutral'; strength: number; summary: string } {
  const hWords = new Set(extractWords(headline));
  const ownWords = extractWords(whyOwn);
  const breakWords = extractWords(whatBreaks);

  const ownMatches = ownWords.filter(w => hWords.has(w));
  const breakMatches = breakWords.filter(w => hWords.has(w));

  const negSignal = /\b(miss|misses|cuts?|cut guidance|downgrade|probe|lawsuit|antitrust|delay|recall|slowdown|margin pressure|loss|decline|slump|tariff|ban|investigation|warning|churn)\b/i.test(headline);
  const posSignal = /\b(beat|beats|raises? guidance|upgrade|record|accelerates?|surge|approval|contract win|partnership|expansion|breakthrough|strong demand)\b/i.test(headline);

  let threatScore = breakMatches.length * 0.35 + (negSignal ? 0.35 : 0);
  let supportScore = ownMatches.length * 0.35 + (posSignal ? 0.35 : 0);

  if (threatScore >= 0.5 && threatScore > supportScore) {
    return {
      stance: 'threatens',
      strength: Math.min(1, Math.round(threatScore * 100) / 100),
      summary: breakMatches.length
        ? `Matches thesis risk terms (${[...new Set(breakMatches)].slice(0, 4).join(', ')})`
        : 'Negative catalyst flagged against holding thesis',
    };
  }
  if (supportScore >= 0.5 && supportScore > threatScore) {
    return {
      stance: 'supports',
      strength: Math.min(1, Math.round(supportScore * 100) / 100),
      summary: ownMatches.length
        ? `Reinforces thesis drivers (${[...new Set(ownMatches)].slice(0, 4).join(', ')})`
        : 'Positive catalyst supporting holding thesis',
    };
  }
  return { stance: 'neutral', strength: 0.2, summary: 'Mentioned without clear thesis shift' };
}

export async function ingestThesisEvidence(
  db: D1Database,
  items: ThesisEvidenceInput[],
  nowMs = Date.now(),
): Promise<{ recorded: number; at_risk_alerts: Array<{ symbol: string; status: string; why_own: string; what_breaks: string; headline: string; url: string }> }> {
  if (!Array.isArray(items) || items.length > 200) {
    throw new ProactiveError('items must be an array of at most 200 items');
  }
  const nowIso = new Date(nowMs).toISOString();
  const thesesRows = await db.prepare('SELECT * FROM proactive_theses').all<Record<string, unknown>>();
  const thesisMap = new Map(thesesRows.results.map(t => [String(t.symbol), t]));
  const touched = new Set<string>();
  const alerts: Array<{ symbol: string; status: string; why_own: string; what_breaks: string; headline: string; url: string }> = [];
  let recorded = 0;

  for (const item of items) {
    const symbol = cleanSymbol(item.symbol);
    const thesis = thesisMap.get(symbol);
    if (!thesis) continue;
    const classified = item.stance
      ? { stance: item.stance, strength: item.strength ?? 0.65, summary: item.summary ?? 'Evaluated against thesis' }
      : classifyHeadlineAgainstThesis(item.headline, String(thesis.why_own), String(thesis.what_breaks));
    if (classified.stance === 'neutral' && !item.stance) continue;

    const res = await db.prepare(
      `INSERT INTO proactive_thesis_evidence
       (id, symbol, story_id, headline, source, url, published_at, stance, strength, summary, detected_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(symbol, url) DO NOTHING`,
    ).bind(
      newId('ev'),
      symbol,
      item.story_id ?? null,
      item.headline.slice(0, 300),
      (item.source || 'archive').slice(0, 100),
      item.url.slice(0, 2000),
      isoTime(item.published_at, nowIso),
      classified.stance,
      classified.strength,
      (item.summary ?? classified.summary).slice(0, 300),
      nowIso,
    ).run();

    if ((res.meta.changes ?? 0) > 0) {
      recorded += 1;
      touched.add(symbol);
    }
  }

  // Recompute thesis health over trailing 14 days for touched symbols
  const cutoffIso = new Date(nowMs - 14 * 86400000).toISOString();
  for (const symbol of touched) {
    const counts = await db.prepare(
      `SELECT stance, COUNT(*) AS n, MAX(strength) AS max_strength
       FROM proactive_thesis_evidence
       WHERE symbol = ? AND detected_at >= ?
       GROUP BY stance`,
    ).bind(symbol, cutoffIso).all<Record<string, unknown>>();

    let supports = 0, threatens = 0, maxThreat = 0;
    for (const row of counts.results) {
      if (row.stance === 'supports') supports = Number(row.n);
      if (row.stance === 'threatens') { threatens = Number(row.n); maxThreat = Number(row.max_strength ?? 0); }
    }
    const nextStatus: 'intact' | 'watch' | 'at_risk' =
      (threatens >= 2 || (threatens >= 1 && maxThreat >= 0.7)) ? 'at_risk'
      : threatens >= 1 ? 'watch'
      : 'intact';

    const prev = thesisMap.get(symbol)!;
    const prevStatus = String(prev.status);
    const shouldAlert = nextStatus === 'at_risk' && (prevStatus !== 'at_risk' || !prev.last_alerted_at || nowMs - Date.parse(String(prev.last_alerted_at)) > 12 * 3600000);

    await db.prepare(
      `UPDATE proactive_theses
       SET status = ?, support_count = ?, threat_count = ?, last_scanned_at = ?, last_alerted_at = CASE WHEN ? THEN ? ELSE last_alerted_at END, updated_at = ?
       WHERE symbol = ?`,
    ).bind(nextStatus, supports, threatens, nowIso, shouldAlert ? 1 : 0, nowIso, nowIso, symbol).run();

    if (shouldAlert) {
      const latest = await db.prepare(
        `SELECT headline, url FROM proactive_thesis_evidence WHERE symbol = ? AND stance = 'threatens' ORDER BY detected_at DESC LIMIT 1`,
      ).bind(symbol).first<{ headline: string; url: string }>();
      alerts.push({
        symbol,
        status: nextStatus,
        why_own: String(prev.why_own),
        what_breaks: String(prev.what_breaks),
        headline: latest?.headline ?? `${symbol} thesis under pressure`,
        url: latest?.url ?? '',
      });
    }
  }

  return { recorded, at_risk_alerts: alerts };
}

// ---------------------------------------------------------------------------
// 3. Rotation Radar (Macro news -> Sector ETFs + Finviz flows -> Unreacted flags)
// ---------------------------------------------------------------------------

export function computeRotationSignals(params: {
  headlines: Array<{ title: string; summary?: string; published_at: string; source?: string }>;
  sectorQuotes: SectorQuoteInput[];
  finvizFlows: FinvizFlowInput[];
  fetchedAtMs: number;
  nowMs?: number;
}) {
  const nowMs = params.nowMs ?? Date.now();
  const computedAt = new Date(nowMs).toISOString();
  const fetchedAt = new Date(params.fetchedAtMs).toISOString();
  const quoteMap = new Map(params.sectorQuotes.map(q => [q.symbol.toUpperCase(), q]));
  const flowMap = new Map(params.finvizFlows.map(f => [f.sector_etf.toUpperCase(), f]));

  const outputs: Array<{
    id: string;
    as_of: string;
    fetched_at: string;
    computed_at: string;
    macro_theme: 'rates' | 'dollar' | 'oil' | 'crypto_rules';
    direction: 'bullish' | 'bearish' | 'mixed';
    sector_etf: string;
    sector_name: string;
    news_score: number;
    etf_change_pct: number | null;
    etf_observed_at: string | null;
    etf_status: 'fresh' | 'stale' | 'unavailable';
    insider_flow_bias: 'buying' | 'selling' | 'neutral' | 'unavailable';
    institutional_flow_bias: 'accumulating' | 'distributing' | 'neutral' | 'unavailable';
    flow_source: string | null;
    flow_observed_at: string | null;
    price_unreacted: boolean;
    headline_count: number;
    sample_headlines: string[];
    summary: string;
  }> = [];

  for (const rule of MACRO_ROTATION_RULES) {
    const upHits: Array<{ title: string; published_at: string }> = [];
    const downHits: Array<{ title: string; published_at: string }> = [];

    for (const h of params.headlines) {
      const text = `${h.title} ${h.summary ?? ''}`;
      if (rule.upPatterns.some(re => re.test(text))) upHits.push({ title: h.title, published_at: h.published_at });
      if (rule.downPatterns.some(re => re.test(text))) downHits.push({ title: h.title, published_at: h.published_at });
    }

    const totalHits = upHits.length + downHits.length;
    if (totalHits === 0) continue;

    const net = upHits.length - downHits.length;
    const activeMappings = net > 0 ? rule.whenUp : net < 0 ? rule.whenDown : [];
    const activeHits = net > 0 ? upHits : downHits;
    if (!activeMappings.length) continue;

    const newestHeadlineMs = activeHits.reduce((max, h) => Math.max(max, Date.parse(h.published_at) || 0), 0);
    const asOf = newestHeadlineMs > 0 ? new Date(newestHeadlineMs).toISOString() : computedAt;
    const newsScore = Math.min(100, Math.round(45 + Math.abs(net) * 18));

    for (const mapping of activeMappings) {
      const etf = mapping.etf;
      const sectorName = SECTORS[etf]?.name ?? etf;
      const quote = quoteMap.get(etf);
      const flow = flowMap.get(etf);

      let etfStatus: 'fresh' | 'stale' | 'unavailable' = 'unavailable';
      let etfChange: number | null = null;
      let etfObservedAt: string | null = null;
      if (quote && typeof quote.change_pct === 'number' && Number.isFinite(quote.change_pct)) {
        etfChange = Math.round(quote.change_pct * 100) / 100;
        etfObservedAt = quote.observed_at ? isoTime(quote.observed_at) : null;
        const ageMs = etfObservedAt ? nowMs - Date.parse(etfObservedAt) : Infinity;
        etfStatus = quote.stale || ageMs > 24 * 3600000 ? 'stale' : 'fresh';
      }

      const insiderBias = flow?.insider_flow_bias ?? 'unavailable';
      const instBias = flow?.institutional_flow_bias ?? 'unavailable';

      // Flag big news the price hasn't reacted to yet:
      // Requires strong macro news (>= 60), fresh ETF observation, and ETF move not yet pricing the expected direction.
      let priceUnreacted = false;
      if (newsScore >= 60 && etfStatus === 'fresh' && etfChange !== null) {
        if (mapping.direction === 'bullish' && etfChange < 0.35) priceUnreacted = true;
        if (mapping.direction === 'bearish' && etfChange > -0.35) priceUnreacted = true;
      }

      const flowNote = insiderBias !== 'unavailable' || instBias !== 'unavailable'
        ? ` Finviz flows: insiders ${insiderBias}, institutions ${instBias}.`
        : '';
      const moveNote = etfStatus === 'fresh' && etfChange !== null
        ? ` ${etf} is ${etfChange >= 0 ? '+' : ''}${etfChange.toFixed(2)}%${priceUnreacted ? ' (price has not reacted yet)' : ''}.`
        : ` ${etf} quote ${etfStatus}.`;

      outputs.push({
        id: newId('rot'),
        as_of: asOf,
        fetched_at: fetchedAt,
        computed_at: computedAt,
        macro_theme: rule.theme,
        direction: mapping.direction,
        sector_etf: etf,
        sector_name: sectorName,
        news_score: newsScore,
        etf_change_pct: etfChange,
        etf_observed_at: etfObservedAt,
        etf_status: etfStatus,
        insider_flow_bias: insiderBias,
        institutional_flow_bias: instBias,
        flow_source: flow?.source ?? null,
        flow_observed_at: flow?.observed_at ? isoTime(flow.observed_at) : null,
        price_unreacted: priceUnreacted,
        headline_count: activeHits.length,
        sample_headlines: activeHits.slice(0, 3).map(h => h.title),
        summary: `${mapping.rationale}${moveNote}${flowNote}`.trim(),
      });
    }
  }

  return outputs;
}

export async function storeRotationSignals(
  db: D1Database,
  signals: ReturnType<typeof computeRotationSignals>,
): Promise<{ stored: number; unreacted_flags: ReturnType<typeof computeRotationSignals> }> {
  if (!signals.length) return { stored: 0, unreacted_flags: [] };
  const stmts = signals.map(s =>
    db.prepare(
      `INSERT INTO proactive_rotation_signals
       (id, as_of, fetched_at, computed_at, macro_theme, direction, sector_etf, sector_name, news_score,
        etf_change_pct, etf_observed_at, etf_status, insider_flow_bias, institutional_flow_bias,
        flow_source, flow_observed_at, price_unreacted, headline_count, sample_headlines, summary)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      s.id, s.as_of, s.fetched_at, s.computed_at, s.macro_theme, s.direction, s.sector_etf, s.sector_name, s.news_score,
      s.etf_change_pct, s.etf_observed_at, s.etf_status, s.insider_flow_bias, s.institutional_flow_bias,
      s.flow_source, s.flow_observed_at, s.price_unreacted ? 1 : 0, s.headline_count, JSON.stringify(s.sample_headlines), s.summary,
    ),
  );
  await db.batch(stmts);
  return { stored: signals.length, unreacted_flags: signals.filter(s => s.price_unreacted) };
}

export async function listRotationSignals(db: D1Database, limit = 24) {
  const safeLimit = Math.max(1, Math.min(60, Math.trunc(limit)));
  const rows = await db.prepare(
    `SELECT * FROM proactive_rotation_signals ORDER BY computed_at DESC, price_unreacted DESC, news_score DESC LIMIT ?`,
  ).bind(safeLimit * 3).all<Record<string, unknown>>();
  const seenKeys = new Set<string>();
  return rows.results
    .filter(r => {
      const key = `${String(r.macro_theme ?? '')}:${String(r.sector_etf ?? '')}`;
      if (seenKeys.has(key)) return false;
      seenKeys.add(key);
      return true;
    })
    .slice(0, safeLimit)
    .map(r => ({
    id: String(r.id),
    as_of: String(r.as_of),
    fetched_at: String(r.fetched_at),
    computed_at: String(r.computed_at),
    macro_theme: String(r.macro_theme) as 'rates' | 'dollar' | 'oil' | 'crypto_rules',
    direction: String(r.direction) as 'bullish' | 'bearish' | 'mixed',
    sector_etf: String(r.sector_etf),
    sector_name: String(r.sector_name),
    news_score: Number(r.news_score),
    etf_change_pct: typeof r.etf_change_pct === 'number' ? r.etf_change_pct : null,
    etf_observed_at: r.etf_observed_at ? String(r.etf_observed_at) : null,
    etf_status: String(r.etf_status) as 'fresh' | 'stale' | 'unavailable',
    insider_flow_bias: String(r.insider_flow_bias) as 'buying' | 'selling' | 'neutral' | 'unavailable',
    institutional_flow_bias: String(r.institutional_flow_bias) as 'accumulating' | 'distributing' | 'neutral' | 'unavailable',
    flow_source: r.flow_source ? String(r.flow_source) : null,
    flow_observed_at: r.flow_observed_at ? String(r.flow_observed_at) : null,
    price_unreacted: Boolean(r.price_unreacted),
    headline_count: Number(r.headline_count ?? 0),
    sample_headlines: JSON.parse(String(r.sample_headlines ?? '[]')) as string[],
    summary: String(r.summary),
  }));
}

// ---------------------------------------------------------------------------
// 4. 1st and 15th $10 Deposit Pick (Manual execution in Robinhood)
// ---------------------------------------------------------------------------

export function nextDepositDate(nowMs = Date.now()): string {
  const today = nyDate(nowMs); // YYYY-MM-DD
  const [y, m, d] = today.split('-').map(Number);
  if (d <= 1) return `${y}-${String(m).padStart(2, '0')}-01`;
  if (d <= 15) return `${y}-${String(m).padStart(2, '0')}-15`;
  const nextMonth = m === 12 ? 1 : m + 1;
  const nextYear = m === 12 ? y + 1 : y;
  return `${nextYear}-${String(nextMonth).padStart(2, '0')}-01`;
}

export async function draftDepositPick(
  db: D1Database,
  options: {
    deposit_date?: string;
    amount_usd?: number;
    entry_price?: number | null;
    spy_entry_price?: number | null;
    price_observed_at?: string | null;
    nowMs?: number;
  } = {},
) {
  const nowMs = options.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const depositDate = options.deposit_date ?? nextDepositDate(nowMs);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(depositDate)) throw new ProactiveError('deposit_date must be YYYY-MM-DD');
  const amountUsd = typeof options.amount_usd === 'number' && Number.isFinite(options.amount_usd) && options.amount_usd > 0
    ? Math.round(options.amount_usd * 100) / 100
    : 10.0;

  const [ctx, theses, rotation, recentGate] = await Promise.all([
    loadPortfolioContext(db),
    listTheses(db),
    listRotationSignals(db, 16),
    getGateFeed(db, 20, false),
  ]);

  // Rank candidates:
  // 1. If a held position has an intact thesis + bullish unreacted rotation or positive gate news -> buy
  // 2. If a held position is at_risk and another held/watched position has bullish setup -> rebalance
  // 3. Otherwise pick best rotation ETF or core broad ETF (VOO / SPY)
  const atRisk = theses.find(t => t.status === 'at_risk');
  const bullishRotation = rotation.find(r => r.direction === 'bullish' && r.price_unreacted) ?? rotation.find(r => r.direction === 'bullish');

  let action: 'buy' | 'rebalance' = 'buy';
  let symbol = 'VOO';
  let trimSymbol: string | null = null;
  let thesisCase = 'Core index allocation when no single holding has a stronger catalyst.';
  let newsCase = 'No high-conviction single-stock catalyst; deploying into broad S&P 500 exposure.';
  const storyIds: string[] = [];

  // Look for intact, non-dust holding with constructive (non-negative) gate news or bullish sector rotation
  const heldMap = new Map(ctx.holdings.map(h => [h.symbol, h]));
  const intactHoldings = ctx.heldSymbols.filter(s => {
    if (theses.some(t => t.symbol === s && t.status === 'at_risk')) return false;
    return classifyHoldingSize(heldMap.get(s)).tier !== 'dust';
  });
  const gateHit = recentGate.find(g =>
    g.score >= 55
    && headlineSentiment(String(g.title)) !== 'negative'
    && (g.matched_symbols as string[]).some(s => intactHoldings.includes(s) || ctx.watchedSymbols.includes(s)),
  );

  if (gateHit) {
    const matched = (gateHit.matched_symbols as string[]).find(s => intactHoldings.includes(s) || ctx.watchedSymbols.includes(s));
    if (matched) {
      symbol = matched;
      storyIds.push(String(gateHit.story_id));
      newsCase = `Driven by "${gateHit.title}" (${gateHit.source}) — ${gateHit.reason}.`;
      const th = theses.find(t => t.symbol === matched);
      thesisCase = th ? `Thesis intact: ${th.why_own}` : `Active ${ctx.heldSymbols.includes(matched) ? 'Plaid holding' : 'price watch'} with real news exposure.`;
    }
  } else if (bullishRotation) {
    const sectorHolding = intactHoldings.find(s => sectorForSymbol(s) === bullishRotation.sector_etf);
    symbol = sectorHolding ?? String(bullishRotation.sector_etf);
    newsCase = `${String(bullishRotation.macro_theme).replace('_', ' ')} rotation signal favors ${bullishRotation.sector_name} (${bullishRotation.sector_etf}): ${bullishRotation.summary}`;
    thesisCase = sectorHolding
      ? `Adds to existing ${sectorHolding} position aligned with ${bullishRotation.sector_name} tailwind.`
      : `Sector ETF expression of today's macro rotation.`;
  } else if (intactHoldings.length > 0) {
    // Pick smallest weight intact holding to build up, or first holding
    const sorted = [...ctx.holdings]
      .filter(h => intactHoldings.includes(h.symbol))
      .sort((a, b) => (a.weight ?? 1) - (b.weight ?? 1));
    symbol = sorted[0]?.symbol ?? intactHoldings[0];
    const th = theses.find(t => t.symbol === symbol);
    thesisCase = th ? `Thesis intact: ${th.why_own}` : `Gradually building underweight holding ${symbol}.`;
    newsCase = 'No adverse macro or thesis signals across the trailing news archive.';
  }

  if (atRisk && String(atRisk.symbol) !== symbol) {
    action = 'rebalance';
    trimSymbol = String(atRisk.symbol);
    thesisCase = `Trim ${trimSymbol} (thesis at risk: ${atRisk.what_breaks}) and deploy $${amountUsd.toFixed(2)} into ${symbol}. ${thesisCase}`;
  }

  const existingPick = await db.prepare('SELECT id, status, ledger_id FROM proactive_deposit_picks WHERE deposit_date = ?')
    .bind(depositDate).first<{ id: string; status: string; ledger_id: string | null }>();

  const rationale = `${action === 'rebalance' && trimSymbol ? `Rebalance from ${trimSymbol} -> ` : 'Buy '}${symbol} ($${amountUsd.toFixed(2)}): ${newsCase}`;
  let ledgerId = existingPick?.ledger_id ?? null;

  if (ledgerId) {
    const existingLedger = await db.prepare(
      'SELECT id, settled_1w_at, settled_4w_at, settled_12w_at FROM proactive_paper_ledger WHERE id = ?',
    ).bind(ledgerId).first<Record<string, unknown>>();
    if (existingLedger && !existingLedger.settled_1w_at && !existingLedger.settled_4w_at && !existingLedger.settled_12w_at) {
      const hasValidPrices = typeof options.entry_price === 'number' && Number.isFinite(options.entry_price) && options.entry_price > 0
        && typeof options.spy_entry_price === 'number' && Number.isFinite(options.spy_entry_price) && options.spy_entry_price > 0;
      await db.prepare(
        `UPDATE proactive_paper_ledger
         SET symbol = ?, rationale = ?,
             entry_price = COALESCE(?, entry_price),
             spy_entry_price = COALESCE(?, spy_entry_price),
             price_observed_at = COALESCE(?, price_observed_at),
             entry_status = CASE WHEN ? THEN 'valid' ELSE entry_status END
         WHERE id = ?`,
      ).bind(
        symbol, rationale.slice(0, 500),
        hasValidPrices ? options.entry_price : null,
        hasValidPrices ? options.spy_entry_price : null,
        hasValidPrices && options.price_observed_at ? isoTime(options.price_observed_at) : null,
        hasValidPrices ? 1 : 0,
        ledgerId,
      ).run();
    } else if (!existingLedger) {
      ledgerId = null;
    }
  }

  if (!ledgerId) {
    const ledger = await logPaperCall(db, {
      call_type: 'deposit_pick',
      source_ref_id: depositDate,
      symbol,
      direction: 'long',
      rationale,
      entry_price: options.entry_price ?? null,
      spy_entry_price: options.spy_entry_price ?? null,
      price_observed_at: options.price_observed_at ?? null,
      nowMs,
    });
    ledgerId = ledger.id;
  }

  const id = existingPick?.id ?? newId('pick');
  await db.prepare(
    `INSERT INTO proactive_deposit_picks
     (id, deposit_date, amount_usd, action, symbol, trim_symbol, thesis_case, news_case, story_ids, status, execution_note, ledger_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', 'Place manually in Robinhood', ?, ?, ?)
     ON CONFLICT(deposit_date) DO UPDATE SET
       amount_usd = excluded.amount_usd,
       action = excluded.action,
       symbol = excluded.symbol,
       trim_symbol = excluded.trim_symbol,
       thesis_case = excluded.thesis_case,
       news_case = excluded.news_case,
       story_ids = excluded.story_ids,
       ledger_id = excluded.ledger_id,
       updated_at = excluded.updated_at`,
  ).bind(
    id, depositDate, amountUsd, action, symbol, trimSymbol, thesisCase, newsCase,
    JSON.stringify(storyIds), ledgerId, nowIso, nowIso,
  ).run();

  const saved = await db.prepare('SELECT * FROM proactive_deposit_picks WHERE deposit_date = ?').bind(depositDate).first<Record<string, unknown>>();
  return { ...saved, story_ids: JSON.parse(String(saved?.story_ids ?? '[]')) };
}

export async function updateDepositPickStatus(db: D1Database, pickId: string, status: string, nowMs = Date.now()) {
  if (!['draft', 'placed', 'skipped'].includes(status)) {
    throw new ProactiveError('status must be draft, placed, or skipped');
  }
  const res = await db.prepare('UPDATE proactive_deposit_picks SET status = ?, updated_at = ? WHERE id = ?')
    .bind(status, new Date(nowMs).toISOString(), pickId).run();
  if ((res.meta.changes ?? 0) === 0) throw new ProactiveError('Deposit pick not found', 404);
  return db.prepare('SELECT * FROM proactive_deposit_picks WHERE id = ?').bind(pickId).first();
}

export async function listDepositPicks(db: D1Database, limit = 12, nowMs = Date.now()) {
  const rows = await db.prepare('SELECT * FROM proactive_deposit_picks ORDER BY deposit_date DESC LIMIT ?')
    .bind(Math.max(1, Math.min(36, Math.trunc(limit)))).all<Record<string, unknown>>();
  return {
    next_deposit_date: nextDepositDate(nowMs),
    default_amount_usd: 10,
    picks: rows.results.map(r => ({ ...r, story_ids: JSON.parse(String(r.story_ids ?? '[]')) })),
  };
}

// ---------------------------------------------------------------------------
// 5. Paper Ledger (Timestamped calls scored vs SPY over 1w, 4w, 12w)
// ---------------------------------------------------------------------------

export async function logPaperCall(
  db: D1Database,
  input: {
    call_type: 'deposit_pick' | 'rotation_flag' | 'thesis_alert' | 'gate_signal';
    source_ref_id?: string | null;
    symbol: string;
    direction: 'long' | 'short' | 'trim' | 'avoid';
    rationale: string;
    entry_price?: number | null;
    spy_entry_price?: number | null;
    price_observed_at?: string | null;
    nowMs?: number;
  },
) {
  const nowMs = input.nowMs ?? Date.now();
  const calledAt = new Date(nowMs).toISOString();
  const symbol = cleanSymbol(input.symbol);
  if (!['deposit_pick', 'rotation_flag', 'thesis_alert', 'gate_signal'].includes(input.call_type)) {
    throw new ProactiveError('Invalid call_type');
  }
  if (!['long', 'short', 'trim', 'avoid'].includes(input.direction)) {
    throw new ProactiveError('Invalid direction');
  }

  const baseNyDate = nyDate(nowMs);
  const target1w = addTradingSessions(baseNyDate, 5).date;
  const target4w = addTradingSessions(baseNyDate, 20).date;
  const target12w = addTradingSessions(baseNyDate, 60).date;

  const hasValidPrices = typeof input.entry_price === 'number' && Number.isFinite(input.entry_price) && input.entry_price > 0
    && typeof input.spy_entry_price === 'number' && Number.isFinite(input.spy_entry_price) && input.spy_entry_price > 0;
  const entryStatus = hasValidPrices ? 'valid' : 'pending';

  const id = newId('call');
  await db.prepare(
    `INSERT INTO proactive_paper_ledger
     (id, called_at, call_type, source_ref_id, symbol, direction, rationale,
      entry_price, spy_entry_price, price_observed_at, entry_status,
      target_1w_date, target_4w_date, target_12w_date)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    id, calledAt, input.call_type, input.source_ref_id ?? null, symbol, input.direction, input.rationale.slice(0, 500),
    hasValidPrices ? input.entry_price : null,
    hasValidPrices ? input.spy_entry_price : null,
    input.price_observed_at ? isoTime(input.price_observed_at) : null,
    entryStatus,
    target1w, target4w, target12w,
  ).run();

  return {
    id,
    called_at: calledAt,
    symbol,
    direction: input.direction,
    entry_status: entryStatus,
    target_1w_date: target1w,
    target_4w_date: target4w,
    target_12w_date: target12w,
  };
}

export interface PriceObservation {
  price: number;
  observed_at: string;
}

export async function settlePaperLedger(
  db: D1Database,
  prices: Record<string, PriceObservation>,
  nowMs = Date.now(),
): Promise<{ entries_backfilled: number; horizons_settled: number }> {
  const spyObs = prices.SPY ?? prices.spy;
  if (!spyObs || !Number.isFinite(spyObs.price) || spyObs.price <= 0) {
    return { entries_backfilled: 0, horizons_settled: 0 };
  }
  const spyObsMs = Date.parse(spyObs.observed_at);
  if (!Number.isFinite(spyObsMs)) throw new ProactiveError('Invalid SPY observed_at');

  const rows = await db.prepare(
    `SELECT * FROM proactive_paper_ledger
     WHERE entry_status = 'pending'
        OR (entry_status = 'valid' AND (settled_1w_at IS NULL OR settled_4w_at IS NULL OR settled_12w_at IS NULL))`,
  ).all<Record<string, unknown>>();

  const nowIso = new Date(nowMs).toISOString();
  let backfilled = 0;
  let settled = 0;

  for (const row of rows.results) {
    const sym = String(row.symbol).toUpperCase();
    const calledMs = Date.parse(String(row.called_at));
    const entryDeadlineMs = Number.isFinite(calledMs)
      ? addTradingSessions(nyDate(calledMs), 1).close + 30 * 60_000
      : nowMs;

    const obs = prices[sym];
    const obsMs = obs && Number.isFinite(obs.price) && obs.price > 0 ? Date.parse(obs.observed_at) : NaN;

    let entryPrice = typeof row.entry_price === 'number' ? row.entry_price : null;
    let spyEntry = typeof row.spy_entry_price === 'number' ? row.spy_entry_price : null;

    if (row.entry_status === 'pending') {
      const withinWindow = Number.isFinite(obsMs) && Number.isFinite(calledMs)
        && obsMs >= calledMs - 86400000 && obsMs <= entryDeadlineMs
        && spyObsMs >= calledMs - 86400000 && spyObsMs <= entryDeadlineMs;
      if (withinWindow) {
        await db.prepare(
          `UPDATE proactive_paper_ledger
           SET entry_price = ?, spy_entry_price = ?, price_observed_at = ?, entry_status = 'valid'
           WHERE id = ?`,
        ).bind(obs!.price, spyObs.price, new Date(Math.min(obsMs, spyObsMs)).toISOString(), row.id).run();
        entryPrice = obs!.price;
        spyEntry = spyObs.price;
        backfilled += 1;
      } else if (nowMs > entryDeadlineMs) {
        await db.prepare(
          `UPDATE proactive_paper_ledger SET entry_status = 'unavailable' WHERE id = ?`,
        ).bind(row.id).run();
        continue;
      }
    }

    if (!obs || !Number.isFinite(obs.price) || obs.price <= 0 || !Number.isFinite(obsMs)) continue;
    if (!entryPrice || !spyEntry) continue;

    const sign = row.direction === 'long' ? 1 : -1;
    const horizons: Array<{ col: '1w' | '4w' | '12w'; targetDate: string; alreadySettled: unknown }> = [
      { col: '1w', targetDate: String(row.target_1w_date), alreadySettled: row.settled_1w_at },
      { col: '4w', targetDate: String(row.target_4w_date), alreadySettled: row.settled_4w_at },
      { col: '12w', targetDate: String(row.target_12w_date), alreadySettled: row.settled_12w_at },
    ];

    for (const h of horizons) {
      if (h.alreadySettled) continue;
      const session = sessionFor(h.targetDate);
      const closeMs = session ? session.close : Date.parse(`${h.targetDate}T21:00:00Z`);
      // Financial-data invariant: only settle once the target NYSE session has closed AND observations are at/after that close.
      if (nowMs < closeMs || obsMs < closeMs || spyObsMs < closeMs) continue;

      const rawRet = (obs.price - entryPrice) / entryPrice;
      const spyRet = (spyObs.price - spyEntry) / spyEntry;
      const directedRet = sign * rawRet;
      // Excess return relative to SPY: long = rawRet - spyRet; short/trim/avoid = spyRet - rawRet
      const alpha = sign * (rawRet - spyRet);

      await db.prepare(
        `UPDATE proactive_paper_ledger
         SET price_${h.col} = ?, spy_${h.col} = ?, return_${h.col} = ?, spy_return_${h.col} = ?, alpha_${h.col} = ?, settled_${h.col}_at = ?
         WHERE id = ?`,
      ).bind(
        obs.price,
        spyObs.price,
        Math.round(directedRet * 10000) / 10000,
        Math.round(spyRet * 10000) / 10000,
        Math.round(alpha * 10000) / 10000,
        nowIso,
        row.id,
      ).run();
      settled += 1;
    }
  }

  return { entries_backfilled: backfilled, horizons_settled: settled };
}

export async function getPaperLedger(db: D1Database, limit = 50) {
  const rows = await db.prepare('SELECT * FROM proactive_paper_ledger ORDER BY called_at DESC LIMIT ?')
    .bind(Math.max(1, Math.min(200, Math.trunc(limit)))).all<Record<string, unknown>>();

  const summarize = (col: '1w' | '4w' | '12w') => {
    const alphas = rows.results
      .map(r => r[`alpha_${col}`])
      .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
    if (!alphas.length) return { settled: 0, beat_spy: 0, win_rate: null, avg_alpha_pct: null };
    const beat = alphas.filter(a => a > 0).length;
    const avg = alphas.reduce((sum, a) => sum + a, 0) / alphas.length;
    return {
      settled: alphas.length,
      beat_spy: beat,
      win_rate: Math.round((beat / alphas.length) * 1000) / 1000,
      avg_alpha_pct: Math.round(avg * 10000) / 100,
    };
  };

  return {
    summary: {
      total_calls: rows.results.length,
      h1w: summarize('1w'),
      h4w: summarize('4w'),
      h12w: summarize('12w'),
    },
    entries: rows.results,
  };
}

export interface FollowedInstitutionInput {
  cik: string;
  name: string;
}

export interface InstitutionChangeInput {
  symbol: string;
  label: string;
  action: 'new' | 'increased' | 'reduced' | 'exited';
  change_pct?: number | null;
  reported_value?: string | null;
  change_label?: string | null;
}

export interface InstitutionFilingCheckInput {
  cik: string;
  manager_name: string;
  period: string;
  filed_date: string;
  new_count?: number;
  increased_count?: number;
  reduced_count?: number;
  exited_count?: number;
  changes?: InstitutionChangeInput[];
}

export interface FollowedInstitutionRow {
  cik: string;
  name: string;
  last_seen_period: string | null;
  last_seen_filed: string | null;
  last_checked_at: string | null;
  updated_at: string;
}

export interface InstitutionAlertRow {
  id: string;
  cik: string;
  manager_name: string;
  period: string;
  filed_date: string;
  kind: 'new_filing' | 'portfolio_overlap' | 'consensus';
  symbol: string;
  action: string | null;
  change_pct: number | null;
  reported_value: string | null;
  summary: string;
  detected_at: string;
  pinged_at: string | null;
}

function cleanCIK(raw: unknown): string {
  if (typeof raw !== 'string') throw new ProactiveError('Invalid CIK');
  const digits = raw.trim();
  if (!/^\d{1,10}$/.test(digits)) throw new ProactiveError(`Invalid CIK: ${raw}`);
  return digits.padStart(10, '0');
}

export async function syncFollowedInstitutions(
  db: D1Database,
  institutions: FollowedInstitutionInput[],
  nowMs = Date.now(),
): Promise<{ synced: number; updated_at: string }> {
  if (!Array.isArray(institutions) || institutions.length > 60) {
    throw new ProactiveError('institutions must be an array of at most 60 items');
  }
  const nowIso = new Date(nowMs).toISOString();
  const deduped = new Map<string, string>();
  for (const item of institutions) {
    const cik = cleanCIK(item?.cik);
    const name = typeof item?.name === 'string' && item.name.trim() ? item.name.trim().slice(0, 160) : `SEC filer ${cik}`;
    deduped.set(cik, name);
  }

  const existing = await db.prepare('SELECT cik FROM proactive_followed_institutions').all<{ cik: string }>();
  const stmts: D1PreparedStatement[] = [];
  for (const row of existing.results) {
    if (!deduped.has(row.cik)) {
      stmts.push(db.prepare('DELETE FROM proactive_followed_institutions WHERE cik = ?').bind(row.cik));
    }
  }
  for (const [cik, name] of deduped) {
    stmts.push(
      db.prepare(
        `INSERT INTO proactive_followed_institutions (cik, name, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(cik) DO UPDATE SET name = excluded.name, updated_at = excluded.updated_at`,
      ).bind(cik, name, nowIso),
    );
  }
  if (stmts.length) await db.batch(stmts);
  return { synced: deduped.size, updated_at: nowIso };
}

export async function listFollowedInstitutions(db: D1Database): Promise<FollowedInstitutionRow[]> {
  const rows = await db.prepare(
    'SELECT cik, name, last_seen_period, last_seen_filed, last_checked_at, updated_at FROM proactive_followed_institutions ORDER BY name COLLATE NOCASE ASC',
  ).all<FollowedInstitutionRow>();
  return rows.results;
}

export async function listInstitutionAlerts(db: D1Database, limit = 20): Promise<InstitutionAlertRow[]> {
  const capped = Math.max(1, Math.min(100, Math.trunc(limit)));
  const rows = await db.prepare(
    `SELECT id, cik, manager_name, period, filed_date, kind, symbol, action, change_pct, reported_value, summary, detected_at, pinged_at
     FROM proactive_institution_alerts
     ORDER BY filed_date DESC, detected_at DESC
     LIMIT ?`,
  ).bind(capped).all<InstitutionAlertRow>();
  return rows.results;
}

export async function recordInstitutionFilingCheck(
  db: D1Database,
  input: InstitutionFilingCheckInput,
  nowMs = Date.now(),
): Promise<{
  is_new_filing: boolean;
  alerts_created: number;
  thesis_evidence_added: number;
  ping_candidates: InstitutionAlertRow[];
}> {
  const cik = cleanCIK(input?.cik);
  const managerName = typeof input?.manager_name === 'string' && input.manager_name.trim()
    ? input.manager_name.trim().slice(0, 160)
    : `SEC filer ${cik}`;
  const period = typeof input?.period === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.period.trim())
    ? input.period.trim()
    : '';
  const filedDate = typeof input?.filed_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.filed_date.trim())
    ? input.filed_date.trim()
    : '';
  if (!period || !filedDate) throw new ProactiveError('period and filed_date must be YYYY-MM-DD');

  const nowIso = new Date(nowMs).toISOString();
  const prev = await db.prepare(
    'SELECT cik, name, last_seen_period, last_seen_filed FROM proactive_followed_institutions WHERE cik = ?',
  ).bind(cik).first<{ cik: string; name: string; last_seen_period: string | null; last_seen_filed: string | null }>();

  const filedMs = Date.parse(`${filedDate}T12:00:00Z`);
  const filedRecently = Number.isFinite(filedMs) && (nowMs - filedMs) <= 14 * 86400000;
  const isNewFiling = prev?.last_seen_period
    ? period > prev.last_seen_period || (period === prev.last_seen_period && !!prev.last_seen_filed && filedDate > prev.last_seen_filed)
    : filedRecently;

  await db.prepare(
    `INSERT INTO proactive_followed_institutions (cik, name, last_seen_period, last_seen_filed, last_checked_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(cik) DO UPDATE SET
       name = excluded.name,
       last_seen_period = excluded.last_seen_period,
       last_seen_filed = excluded.last_seen_filed,
       last_checked_at = excluded.last_checked_at,
       updated_at = excluded.updated_at`,
  ).bind(cik, managerName, period, filedDate, nowIso, nowIso).run();

  const [context, theses] = await Promise.all([loadPortfolioContext(db), listTheses(db)]);
  const heldSet = new Set(context.heldSymbols);
  const watchedSet = new Set(context.watchedSymbols);
  const thesisSet = new Set(theses.map(t => t.symbol.toUpperCase()));

  const alertsToInsert: Array<{
    id: string;
    kind: 'new_filing' | 'portfolio_overlap';
    symbol: string;
    action: string | null;
    change_pct: number | null;
    reported_value: string | null;
    summary: string;
    shouldPing: boolean;
  }> = [];

  if (isNewFiling) {
    const parts: string[] = [];
    if (input.new_count) parts.push(`${input.new_count} new`);
    if (input.exited_count) parts.push(`${input.exited_count} exited`);
    if (input.increased_count) parts.push(`${input.increased_count} added`);
    if (input.reduced_count) parts.push(`${input.reduced_count} trimmed`);
    const detail = parts.length ? parts.join(' · ') : 'Quarterly 13F holdings updated';
    alertsToInsert.push({
      id: newId('inst'),
      kind: 'new_filing',
      symbol: '',
      action: null,
      change_pct: null,
      reported_value: null,
      summary: `${managerName} filed ${period} 13F (${detail})`,
      shouldPing: true,
    });
  }

  const thesisItems: ThesisEvidenceInput[] = [];
  const filingUrl = `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${cik}&type=13F-HR`;
  const changes = Array.isArray(input.changes) ? input.changes : [];

  for (const ch of changes) {
    if (!ch || typeof ch.symbol !== 'string') continue;
    const sym = ch.symbol.trim().toUpperCase();
    if (!SYMBOL_RE.test(sym)) continue;
    const action = ch.action;
    if (!['new', 'increased', 'reduced', 'exited'].includes(action)) continue;
    const pct = typeof ch.change_pct === 'number' && Number.isFinite(ch.change_pct) ? Math.round(ch.change_pct * 10) / 10 : null;
    const highConviction = action === 'new' || action === 'exited' || (pct !== null && Math.abs(pct) >= 25);
    if (!highConviction) continue;

    const isHeld = heldSet.has(sym);
    const isWatched = watchedSet.has(sym);
    const verb = action === 'new'
      ? 'initiated a new stake in'
      : action === 'exited'
        ? 'exited'
        : action === 'increased'
          ? `increased ${sym} by ${pct !== null ? `+${Math.abs(pct).toFixed(0)}%` : ''}`.trim()
          : `cut ${sym} by ${pct !== null ? `${Math.abs(pct).toFixed(0)}%` : ''}`.trim();
    const headline = action === 'new' || action === 'exited'
      ? `${managerName} ${verb} ${sym}${ch.reported_value ? ` (${ch.reported_value})` : ''}`
      : `${managerName} ${verb}${ch.reported_value ? ` (${ch.reported_value})` : ''}`;

    if (isHeld || isWatched) {
      const relation = isHeld ? 'Held' : 'Watched';
      alertsToInsert.push({
        id: newId('inst'),
        kind: 'portfolio_overlap',
        symbol: sym,
        action,
        change_pct: pct,
        reported_value: ch.reported_value ?? null,
        summary: `${relation}: ${headline} in ${period} 13F`,
        shouldPing: isNewFiling,
      });
    }

    if (thesisSet.has(sym)) {
      const stance = action === 'new' || action === 'increased' ? 'supports' : 'threatens';
      thesisItems.push({
        symbol: sym,
        headline: `13F: ${headline}`,
        source: `SEC 13F · ${managerName}`,
        url: `${filingUrl}#${period}-${sym}`,
        published_at: `${filedDate}T12:00:00Z`,
        stance,
        strength: action === 'new' || action === 'exited' ? 0.8 : 0.6,
        summary: `${managerName} ${period} Form 13F (filed ${filedDate}): ${ch.change_label ?? action}`,
      });
    }
  }

  let alertsCreated = 0;
  for (const alert of alertsToInsert) {
    const res = await db.prepare(
      `INSERT INTO proactive_institution_alerts
       (id, cik, manager_name, period, filed_date, kind, symbol, action, change_pct, reported_value, summary, detected_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(cik, period, kind, symbol) DO NOTHING`,
    ).bind(
      alert.id,
      cik,
      managerName,
      period,
      filedDate,
      alert.kind,
      alert.symbol,
      alert.action,
      alert.change_pct,
      alert.reported_value,
      alert.summary,
      nowIso,
    ).run();
    if (res.meta.changes > 0) alertsCreated += 1;
  }

  let thesisEvidenceAdded = 0;
  if (thesisItems.length) {
    const scan = await ingestThesisEvidence(db, thesisItems, nowMs);
    thesisEvidenceAdded = scan.recorded;
  }

  const unpinged = isNewFiling
    ? (await db.prepare(
        `SELECT id, cik, manager_name, period, filed_date, kind, symbol, action, change_pct, reported_value, summary, detected_at, pinged_at
         FROM proactive_institution_alerts
         WHERE cik = ? AND period = ? AND pinged_at IS NULL
         ORDER BY CASE kind WHEN 'portfolio_overlap' THEN 0 ELSE 1 END, detected_at DESC
         LIMIT 5`,
      ).bind(cik, period).all<InstitutionAlertRow>()).results
    : [];

  return {
    is_new_filing: isNewFiling,
    alerts_created: alertsCreated,
    thesis_evidence_added: thesisEvidenceAdded,
    ping_candidates: unpinged,
  };
}

export async function markInstitutionAlertsPinged(db: D1Database, ids: string[], nowMs = Date.now()): Promise<number> {
  if (!ids.length) return 0;
  const nowIso = new Date(nowMs).toISOString();
  const stmts = ids.slice(0, 50).map(id =>
    db.prepare('UPDATE proactive_institution_alerts SET pinged_at = ? WHERE id = ? AND pinged_at IS NULL').bind(nowIso, id),
  );
  const results = await db.batch(stmts);
  return results.reduce((sum, r) => sum + (r.meta.changes ?? 0), 0);
}

export async function getProactiveOverview(db: D1Database, nowMs = Date.now()) {
  const [context, gate, benchmark, theses, rotation, picks, ledger, followedInstitutions, institutionAlerts] = await Promise.all([
    loadPortfolioContext(db),
    getGateFeed(db, 20, false),
    getGateBenchmark(db),
    listTheses(db),
    listRotationSignals(db, 16),
    listDepositPicks(db, 6, nowMs),
    getPaperLedger(db, 30),
    listFollowedInstitutions(db).catch(() => [] as FollowedInstitutionRow[]),
    listInstitutionAlerts(db, 15).catch(() => [] as InstitutionAlertRow[]),
  ]);

  return {
    generated_at: new Date(nowMs).toISOString(),
    portfolio: {
      held_symbols: context.heldSymbols,
      watched_symbols: context.watchedSymbols,
      sectors: context.sectors,
      holdings_count: context.heldSymbols.length,
      watches_count: context.watches.length,
    },
    gate: { items: gate, benchmark },
    theses,
    rotation: {
      unreacted_count: rotation.filter(r => r.price_unreacted).length,
      signals: rotation,
    },
    picks,
    ledger,
    institutions: {
      followed: followedInstitutions,
      alerts: institutionAlerts,
    },
  };
}
