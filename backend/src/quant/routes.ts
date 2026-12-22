import {
  exportBitemporalSnapshot,
  getQuantOptionsLedger,
  getQuantStatus,
  ingestBars5m,
  ingestOptionChain,
  QuantError,
  registerQuantModel,
  runQuantCycle,
  settleQuantOutcomes,
  syncNewswireNewsToQuant,
  type IngestBarInput,
  type IngestOptionInput,
  type RegisterModelInput,
} from './engine';

export async function handleQuantRoute(
  request: Request,
  path: string,
  url: URL,
  db: D1Database,
  readBody: (req: Request) => Promise<unknown>,
): Promise<Response | null> {
  if (!path.startsWith('/v1/quant/')) return null;

  if (path === '/v1/quant/status') {
    if (request.method !== 'GET') return Response.json({ error: { code: 'method_not_allowed', message: 'Method not allowed' } }, { status: 405 });
    const symbol = url.searchParams.get('symbol') ?? 'SPY';
    return Response.json(await getQuantStatus(db, symbol));
  }

  if (path === '/v1/quant/forecast') {
    if (request.method !== 'GET') return Response.json({ error: { code: 'method_not_allowed', message: 'Method not allowed' } }, { status: 405 });
    const symbol = url.searchParams.get('symbol') ?? 'SPY';
    return Response.json(await runQuantCycle(db, { symbol, readOnly: true }));
  }

  if (path === '/v1/quant/options') {
    if (request.method !== 'GET') return Response.json({ error: { code: 'method_not_allowed', message: 'Method not allowed' } }, { status: 405 });
    const symbol = url.searchParams.get('symbol') ?? 'SPY';
    const limit = Number(url.searchParams.get('limit') ?? 30);
    return Response.json(await getQuantOptionsLedger(db, symbol, Number.isFinite(limit) ? limit : 30));
  }

  if (path === '/v1/quant/snapshot') {
    if (request.method !== 'GET') return Response.json({ error: { code: 'method_not_allowed', message: 'Method not allowed' } }, { status: 405 });
    const symbol = url.searchParams.get('symbol') ?? 'SPY';
    const limit = Number(url.searchParams.get('limit') ?? 5000);
    return Response.json(await exportBitemporalSnapshot(db, symbol, Number.isFinite(limit) ? limit : 5000));
  }

  if (path === '/v1/quant/tick') {
    if (request.method !== 'POST') return Response.json({ error: { code: 'method_not_allowed', message: 'Method not allowed' } }, { status: 405 });
    const body = (await readBody(request)) as {
      bars?: IngestBarInput[];
      options?: IngestOptionInput[];
      symbols?: string[];
      sync_news?: boolean;
      settle?: boolean;
      ingestion_latency_ms?: number;
      force_decision?: boolean;
    };
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new QuantError('Expected JSON object body');
    }
    const barRes = Array.isArray(body.bars) && body.bars.length ? await ingestBars5m(db, body.bars) : { inserted: 0, superseded: 0, skipped: 0 };
    const optRes = Array.isArray(body.options) && body.options.length ? await ingestOptionChain(db, body.options) : { inserted: 0, rejected: 0 };
    const newsRes = body.sync_news !== false ? await syncNewswireNewsToQuant(db) : { processed: 0, canonical: 0 };
    const symbols = Array.isArray(body.symbols) && body.symbols.length ? body.symbols : ['SPY', 'QQQ', 'IWM'];
    const cycles = [];
    for (const sym of symbols) {
      cycles.push(await runQuantCycle(db, {
        symbol: sym,
        ingestionLatencyMs: body.ingestion_latency_ms ?? null,
        forceDecision: Boolean(body.force_decision),
      }));
    }
    const settlement = body.settle !== false ? await settleQuantOutcomes(db) : null;
    return Response.json({
      ingested: { bars: barRes, options: optRes, news: newsRes },
      cycles,
      settlement,
    }, { status: 201 });
  }

  if (path === '/v1/quant/models') {
    if (request.method !== 'POST') return Response.json({ error: { code: 'method_not_allowed', message: 'Method not allowed' } }, { status: 405 });
    const body = (await readBody(request)) as RegisterModelInput;
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new QuantError('Expected model registration object');
    return Response.json(await registerQuantModel(db, body), { status: 201 });
  }

  return null;
}
