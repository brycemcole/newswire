import {
  computeRotationSignals,
  deleteThesis,
  draftDepositPick,
  getGateBenchmark,
  getGateFeed,
  getPaperLedger,
  getProactiveOverview,
  ingestThesisEvidence,
  labelGateItem,
  listDepositPicks,
  listFollowedInstitutions,
  listInstitutionAlerts,
  listProactiveOwnerDevices,
  listRotationSignals,
  listTheses,
  logPaperCall,
  markGatePinged,
  markInstitutionAlertsPinged,
  ProactiveError,
  recordInstitutionFilingCheck,
  scoreGateStories,
  settlePaperLedger,
  storeRotationSignals,
  syncFollowedInstitutions,
  syncPortfolioContext,
  updateDepositPickStatus,
  upsertThesis,
  type BrainTasteInput,
  type FinvizFlowInput,
  type FollowedInstitutionInput,
  type GateStoryInput,
  type InstitutionFilingCheckInput,
  type PortfolioPositionInput,
  type PriceObservation,
  type SectorQuoteInput,
  type ThesisEvidenceInput,
} from './engine';

export function isProactiveWriterRoute(path: string, method: string): boolean {
  if (!path.startsWith('/v1/proactive/')) return false;
  if (path === '/v1/proactive/devices') return true;
  if (method === 'GET') return false;
  return [
    '/v1/proactive/gate/score',
    '/v1/proactive/gate/pinged',
    '/v1/proactive/theses/scan',
    '/v1/proactive/rotation/ingest',
    '/v1/proactive/ledger/call',
    '/v1/proactive/ledger/settle',
    '/v1/proactive/institutions/ingest',
    '/v1/proactive/institutions/pinged',
  ].includes(path);
}

export async function handleProactiveRoute(
  request: Request,
  path: string,
  url: URL,
  db: D1Database,
  readBody: (req: Request) => Promise<unknown>,
): Promise<Response | null> {
  if (!path.startsWith('/v1/proactive/')) return null;

  if (path === '/v1/proactive/overview') {
    if (request.method !== 'GET') return Response.json({ error: { code: 'method_not_allowed', message: 'Method not allowed' } }, { status: 405 });
    return Response.json(await getProactiveOverview(db));
  }

  if (path === '/v1/proactive/devices') {
    if (request.method !== 'GET') return Response.json({ error: { code: 'method_not_allowed', message: 'Method not allowed' } }, { status: 405 });
    return Response.json({ device_tokens: await listProactiveOwnerDevices(db) });
  }

  if (path === '/v1/proactive/context') {
    if (request.method !== 'POST') return Response.json({ error: { code: 'method_not_allowed', message: 'Method not allowed' } }, { status: 405 });
    const body = (await readBody(request)) as { positions?: PortfolioPositionInput[]; device_token?: string };
    if (!body || !Array.isArray(body.positions)) throw new ProactiveError('Expected { positions: [...] }');
    return Response.json(await syncPortfolioContext(db, body.positions, Date.now(), body.device_token ?? null), { status: 201 });
  }

  if (path === '/v1/proactive/gate') {
    if (request.method !== 'GET') return Response.json({ error: { code: 'method_not_allowed', message: 'Method not allowed' } }, { status: 405 });
    const limit = Number(url.searchParams.get('limit') ?? 40);
    const onlyPings = url.searchParams.get('only_pings') === '1' || url.searchParams.get('only_pings') === 'true';
    const [items, benchmark] = await Promise.all([
      getGateFeed(db, Number.isFinite(limit) ? limit : 40, onlyPings),
      getGateBenchmark(db),
    ]);
    return Response.json({ items, benchmark });
  }

  if (path === '/v1/proactive/gate/score') {
    if (request.method !== 'POST') return Response.json({ error: { code: 'method_not_allowed', message: 'Method not allowed' } }, { status: 405 });
    const body = (await readBody(request)) as { stories?: GateStoryInput[]; taste?: BrainTasteInput };
    if (!body || !Array.isArray(body.stories)) throw new ProactiveError('Expected { stories: [...] }');
    return Response.json(await scoreGateStories(db, body.stories, body.taste), { status: 201 });
  }

  if (path === '/v1/proactive/gate/pinged') {
    if (request.method !== 'POST') return Response.json({ error: { code: 'method_not_allowed', message: 'Method not allowed' } }, { status: 405 });
    const body = (await readBody(request)) as { ids?: string[] };
    if (!body || !Array.isArray(body.ids)) throw new ProactiveError('Expected { ids: [...] }');
    return Response.json({ marked: await markGatePinged(db, body.ids.filter(i => typeof i === 'string')) });
  }

  const labelMatch = /^\/v1\/proactive\/gate\/([^/]+)\/label$/.exec(path);
  if (labelMatch) {
    if (request.method !== 'POST') return Response.json({ error: { code: 'method_not_allowed', message: 'Method not allowed' } }, { status: 405 });
    const body = (await readBody(request)) as { label?: string; note?: string };
    return Response.json(await labelGateItem(db, labelMatch[1], String(body?.label ?? ''), body?.note ?? null), { status: 201 });
  }

  if (path === '/v1/proactive/benchmark') {
    if (request.method !== 'GET') return Response.json({ error: { code: 'method_not_allowed', message: 'Method not allowed' } }, { status: 405 });
    return Response.json(await getGateBenchmark(db));
  }

  if (path === '/v1/proactive/theses') {
    if (request.method !== 'GET') return Response.json({ error: { code: 'method_not_allowed', message: 'Method not allowed' } }, { status: 405 });
    return Response.json({ theses: await listTheses(db) });
  }

  if (path === '/v1/proactive/theses/scan') {
    if (request.method !== 'POST') return Response.json({ error: { code: 'method_not_allowed', message: 'Method not allowed' } }, { status: 405 });
    const body = (await readBody(request)) as { items?: ThesisEvidenceInput[] };
    if (!body || !Array.isArray(body.items)) throw new ProactiveError('Expected { items: [...] }');
    return Response.json(await ingestThesisEvidence(db, body.items), { status: 201 });
  }

  const thesisMatch = /^\/v1\/proactive\/theses\/([^/]+)$/.exec(path);
  if (thesisMatch) {
    const symbol = decodeURIComponent(thesisMatch[1]);
    if (request.method === 'PUT' || request.method === 'POST') {
      const body = (await readBody(request)) as { why_own?: string; what_breaks?: string };
      return Response.json({ thesis: await upsertThesis(db, symbol, body?.why_own, body?.what_breaks) }, { status: 201 });
    }
    if (request.method === 'DELETE') {
      return Response.json({ deleted: await deleteThesis(db, symbol) });
    }
    return Response.json({ error: { code: 'method_not_allowed', message: 'Method not allowed' } }, { status: 405 });
  }

  if (path === '/v1/proactive/rotation') {
    if (request.method !== 'GET') return Response.json({ error: { code: 'method_not_allowed', message: 'Method not allowed' } }, { status: 405 });
    const limit = Number(url.searchParams.get('limit') ?? 24);
    const signals = await listRotationSignals(db, Number.isFinite(limit) ? limit : 24);
    return Response.json({ unreacted_count: signals.filter(s => s.price_unreacted).length, signals });
  }

  if (path === '/v1/proactive/rotation/ingest') {
    if (request.method !== 'POST') return Response.json({ error: { code: 'method_not_allowed', message: 'Method not allowed' } }, { status: 405 });
    const body = (await readBody(request)) as {
      headlines?: Array<{ title: string; summary?: string; published_at: string; source?: string }>;
      sector_quotes?: SectorQuoteInput[];
      finviz_flows?: FinvizFlowInput[];
      fetched_at?: string;
    };
    if (!body || !Array.isArray(body.headlines)) throw new ProactiveError('Expected { headlines: [...] }');
    const fetchedAtMs = body.fetched_at ? Date.parse(body.fetched_at) : Date.now();
    const signals = computeRotationSignals({
      headlines: body.headlines,
      sectorQuotes: Array.isArray(body.sector_quotes) ? body.sector_quotes : [],
      finvizFlows: Array.isArray(body.finviz_flows) ? body.finviz_flows : [],
      fetchedAtMs: Number.isFinite(fetchedAtMs) ? fetchedAtMs : Date.now(),
    });
    const stored = await storeRotationSignals(db, signals);
    return Response.json(stored, { status: 201 });
  }

  if (path === '/v1/proactive/picks') {
    if (request.method !== 'GET') return Response.json({ error: { code: 'method_not_allowed', message: 'Method not allowed' } }, { status: 405 });
    const limit = Number(url.searchParams.get('limit') ?? 12);
    return Response.json(await listDepositPicks(db, Number.isFinite(limit) ? limit : 12));
  }

  if (path === '/v1/proactive/picks/draft') {
    if (request.method !== 'POST') return Response.json({ error: { code: 'method_not_allowed', message: 'Method not allowed' } }, { status: 405 });
    const body = (await readBody(request).catch(() => ({}))) as {
      deposit_date?: string;
      amount_usd?: number;
      entry_price?: number | null;
      spy_entry_price?: number | null;
      price_observed_at?: string | null;
    };
    return Response.json({ pick: await draftDepositPick(db, body ?? {}) }, { status: 201 });
  }

  const pickStatusMatch = /^\/v1\/proactive\/picks\/([^/]+)\/status$/.exec(path);
  if (pickStatusMatch) {
    if (request.method !== 'POST') return Response.json({ error: { code: 'method_not_allowed', message: 'Method not allowed' } }, { status: 405 });
    const body = (await readBody(request)) as { status?: string };
    return Response.json({ pick: await updateDepositPickStatus(db, pickStatusMatch[1], String(body?.status ?? '')) });
  }

  if (path === '/v1/proactive/ledger') {
    if (request.method !== 'GET') return Response.json({ error: { code: 'method_not_allowed', message: 'Method not allowed' } }, { status: 405 });
    const limit = Number(url.searchParams.get('limit') ?? 50);
    return Response.json(await getPaperLedger(db, Number.isFinite(limit) ? limit : 50));
  }

  if (path === '/v1/proactive/ledger/call') {
    if (request.method !== 'POST') return Response.json({ error: { code: 'method_not_allowed', message: 'Method not allowed' } }, { status: 405 });
    const body = (await readBody(request)) as Parameters<typeof logPaperCall>[1];
    if (!body || typeof body !== 'object') throw new ProactiveError('Expected ledger call payload');
    return Response.json({ entry: await logPaperCall(db, body) }, { status: 201 });
  }

  if (path === '/v1/proactive/ledger/settle') {
    if (request.method !== 'POST') return Response.json({ error: { code: 'method_not_allowed', message: 'Method not allowed' } }, { status: 405 });
    const body = (await readBody(request)) as { prices?: Record<string, PriceObservation> };
    if (!body || !body.prices || typeof body.prices !== 'object') throw new ProactiveError('Expected { prices: { ... } }');
    return Response.json(await settlePaperLedger(db, body.prices));
  }

  if (path === '/v1/proactive/institutions') {
    if (request.method === 'GET') {
      const limit = Number(url.searchParams.get('limit') ?? 20);
      const [followed, alerts] = await Promise.all([
        listFollowedInstitutions(db),
        listInstitutionAlerts(db, Number.isFinite(limit) ? limit : 20),
      ]);
      return Response.json({ followed, alerts });
    }
    if (request.method === 'POST') {
      const body = (await readBody(request)) as { institutions?: FollowedInstitutionInput[] };
      if (!body || !Array.isArray(body.institutions)) throw new ProactiveError('Expected { institutions: [...] }');
      return Response.json(await syncFollowedInstitutions(db, body.institutions), { status: 201 });
    }
    return Response.json({ error: { code: 'method_not_allowed', message: 'Method not allowed' } }, { status: 405 });
  }

  if (path === '/v1/proactive/institutions/ingest') {
    if (request.method !== 'POST') return Response.json({ error: { code: 'method_not_allowed', message: 'Method not allowed' } }, { status: 405 });
    const body = (await readBody(request)) as InstitutionFilingCheckInput;
    if (!body || typeof body !== 'object') throw new ProactiveError('Expected institution filing payload');
    return Response.json(await recordInstitutionFilingCheck(db, body), { status: 201 });
  }

  if (path === '/v1/proactive/institutions/pinged') {
    if (request.method !== 'POST') return Response.json({ error: { code: 'method_not_allowed', message: 'Method not allowed' } }, { status: 405 });
    const body = (await readBody(request)) as { ids?: string[] };
    if (!body || !Array.isArray(body.ids)) throw new ProactiveError('Expected { ids: [...] }');
    return Response.json({ marked: await markInstitutionAlertsPinged(db, body.ids.filter(i => typeof i === 'string')) });
  }

  return null;
}
