export class OutlookError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface OutlookSource {
  title: string;
  url: string;
  story?: string | null;
  publisher?: string | null;
  date?: string | null;
}

export interface StoredMarketOutlook {
  headline: string;
  deck: string;
  body: string;
  tone: string;
  symbols: string[];
  sources: OutlookSource[];
  provider: string;
  model: string | null;
  generated_at: string;
  valid_until: string;
  pulse_as_of: string | null;
  benchmark_symbol?: string | null;
  benchmark_change_pct?: number | null;
  benchmark_observed_at?: string | null;
  trigger_step_pct?: number | null;
  trigger_down_pct?: number | null;
  trigger_up_pct?: number | null;
  trigger_reason?: string | null;
  trigger_note?: string | null;
}

export interface OutlookJobPublic {
  id: string;
  status: 'queued' | 'running' | 'failed';
  started_at: string;
  updated_at: string;
  activity: string | null;
  progress_log: string[];
  thinking: string;
  streaming_text: string;
  error: string | null;
}

interface InternalJob extends OutlookJobPublic {
  model: string | null;
  web_search: boolean;
  reasoning: boolean;
  portfolio_context: string | null;
  /** Ephemeral OAuth access token from the signed-in device; kept only in RAM and scrubbed on claim. */
  access_token: string | null;
}

const WORKER_STALE_MS = 45_000;
const RUNNING_JOB_TIMEOUT_MS = 10 * 60_000;
const QUEUED_JOB_TIMEOUT_MS = 15 * 60_000;

function trimString(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function validISO(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function validNumber(value: unknown, min: number, max: number): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (value < min || value > max) return null;
  return Math.round(value * 100) / 100;
}

export function validateOutlook(raw: unknown): StoredMarketOutlook {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new OutlookError(400, 'Expected an outlook object');
  const obj = raw as Record<string, unknown>;
  const headline = trimString(obj.headline, 300);
  const body = trimString(obj.body, 50_000);
  const provider = trimString(obj.provider, 80);
  const generated_at = validISO(obj.generated_at);
  const valid_until = validISO(obj.valid_until);
  if (!headline) throw new OutlookError(400, 'Missing outlook headline');
  if (!body) throw new OutlookError(400, 'Missing outlook body');
  if (!provider) throw new OutlookError(400, 'Missing outlook provider');
  if (!generated_at || !valid_until) throw new OutlookError(400, 'Invalid outlook timestamps');
  const deck = typeof obj.deck === 'string' ? obj.deck.trim().slice(0, 600) : '';
  const tone = ['bullish', 'bearish', 'mixed'].includes(String(obj.tone)) ? String(obj.tone) : 'mixed';
  const symbols = Array.isArray(obj.symbols)
    ? obj.symbols.map(s => String(s ?? '').trim().replace(/^\$/, '').toUpperCase()).filter(s => /^[A-Z0-9.^=-]{1,16}$/.test(s)).slice(0, 8)
    : [];
  const sources: OutlookSource[] = Array.isArray(obj.sources)
    ? obj.sources.flatMap(item => {
        if (!item || typeof item !== 'object') return [];
        const s = item as Record<string, unknown>;
        const title = trimString(s.title, 300);
        const url = trimString(s.url, 2000);
        if (!title || !url) return [];
        try {
          const parsed = new URL(url);
          if (!['http:', 'https:'].includes(parsed.protocol)) return [];
        } catch {
          return [];
        }
        return [{
          title,
          url,
          story: trimString(s.story, 120),
          publisher: trimString(s.publisher, 120),
          date: validISO(s.date),
        }];
      }).slice(0, 60)
    : [];
  const model = trimString(obj.model, 120);
  const pulse_as_of = obj.pulse_as_of == null ? null : validISO(obj.pulse_as_of);
  const rawBench = trimString(obj.benchmark_symbol, 16)?.replace(/^\$/, '').toUpperCase() ?? null;
  const benchmark_symbol = rawBench && /^[A-Z0-9.^=-]{1,16}$/.test(rawBench) ? rawBench : null;
  const benchmark_change_pct = validNumber(obj.benchmark_change_pct, -50, 50);
  const benchmark_observed_at = obj.benchmark_observed_at == null ? null : validISO(obj.benchmark_observed_at);
  const trigger_step_pct = validNumber(obj.trigger_step_pct, 0.1, 10);
  const trigger_down_pct = validNumber(obj.trigger_down_pct, -50, 50);
  const trigger_up_pct = validNumber(obj.trigger_up_pct, -50, 50);
  const trigger_reason = trimString(obj.trigger_reason, 80);
  const trigger_note = trimString(obj.trigger_note, 240);
  return {
    headline, deck, body, tone, symbols, sources, provider, model, generated_at, valid_until, pulse_as_of,
    benchmark_symbol, benchmark_change_pct, benchmark_observed_at,
    trigger_step_pct, trigger_down_pct, trigger_up_pct, trigger_reason, trigger_note,
  };
}

export class OutlookBroker {
  private job: InternalJob | null = null;
  private workerSeen = 0;
  private waiters = new Set<() => void>();
  private tableReady = false;

  private wakeOne() {
    const next = this.waiters.values().next().value;
    if (next) next();
  }

  private async ensureTable(db: D1Database) {
    if (this.tableReady) return;
    await db.prepare(`CREATE TABLE IF NOT EXISTS market_outlooks (
      id TEXT PRIMARY KEY,
      outlook_json TEXT NOT NULL,
      generated_at TEXT NOT NULL,
      valid_until TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`).run();
    this.tableReady = true;
  }

  private expireStaleJob(now = Date.now()) {
    if (!this.job) return;
    const updated = Date.parse(this.job.updated_at);
    if (!Number.isFinite(updated)) return;
    if (this.job.status === 'running' && now - updated > RUNNING_JOB_TIMEOUT_MS) {
      this.job.status = 'failed';
      this.job.error = 'The outlook worker timed out before finishing. Try again.';
      this.job.activity = null;
      this.job.access_token = null;
      this.job.updated_at = new Date(now).toISOString();
    } else if (this.job.status === 'queued' && now - updated > QUEUED_JOB_TIMEOUT_MS) {
      this.job.status = 'failed';
      this.job.error = 'No outlook worker picked up the request. Try again shortly.';
      this.job.activity = null;
      this.job.access_token = null;
      this.job.updated_at = new Date(now).toISOString();
    }
  }

  private publicJob(): OutlookJobPublic | null {
    if (!this.job) return null;
    const { id, status, started_at, updated_at, activity, progress_log, thinking, streaming_text, error } = this.job;
    return { id, status, started_at, updated_at, activity, progress_log, thinking, streaming_text, error };
  }

  workerAvailable(now = Date.now()): boolean {
    return this.workerSeen > 0 && now - this.workerSeen < WORKER_STALE_MS;
  }

  async latestOutlook(db: D1Database): Promise<StoredMarketOutlook | null> {
    await this.ensureTable(db);
    const row = await db.prepare('SELECT outlook_json FROM market_outlooks WHERE id = ?').bind('latest').first<{ outlook_json: string }>();
    if (!row?.outlook_json) return null;
    try {
      return JSON.parse(row.outlook_json) as StoredMarketOutlook;
    } catch {
      return null;
    }
  }

  async status(db: D1Database) {
    const now = Date.now();
    this.expireStaleJob(now);
    const outlook = await this.latestOutlook(db);
    return {
      worker_available: this.workerAvailable(now),
      worker_seen_at: this.workerSeen ? new Date(this.workerSeen).toISOString() : null,
      outlook,
      job: this.publicJob(),
    };
  }

  async request(db: D1Database, body: Record<string, unknown>) {
    const now = Date.now();
    this.expireStaleJob(now);
    const force = body.force === true;
    if (this.job && (this.job.status === 'queued' || this.job.status === 'running') && !force) {
      return this.status(db);
    }
    const iso = new Date(now).toISOString();
    const available = this.workerAvailable(now);
    const initialActivity = available ? 'Checking stocks and headlines…' : 'Waiting for outlook worker…';
    this.job = {
      id: crypto.randomUUID(),
      status: 'queued',
      started_at: iso,
      updated_at: iso,
      activity: initialActivity,
      progress_log: [initialActivity],
      thinking: '',
      streaming_text: '',
      error: null,
      model: trimString(body.model, 120),
      web_search: body.web_search !== false,
      reasoning: body.reasoning === true,
      portfolio_context: trimString(body.portfolio_context, 24_000),
      access_token: trimString(body.access_token, 8_192),
    };
    this.wakeOne();
    return this.status(db);
  }

  async claim(waitMs = 20_000) {
    this.workerSeen = Date.now();
    this.expireStaleJob(this.workerSeen);
    if (!this.job || this.job.status !== 'queued') {
      await new Promise<void>(resolve => {
        const wake = () => {
          clearTimeout(timer);
          this.waiters.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, waitMs);
        this.waiters.add(wake);
      });
    }
    this.workerSeen = Date.now();
    this.expireStaleJob(this.workerSeen);
    if (!this.job || this.job.status !== 'queued') return { job: null };
    this.job.status = 'running';
    this.job.updated_at = new Date(this.workerSeen).toISOString();
    this.job.activity = 'Checking stocks and headlines…';
    if (this.job.progress_log.at(-1) !== this.job.activity) this.job.progress_log.push(this.job.activity);
    const accessToken = this.job.access_token;
    // Scrub ephemeral token immediately so it is never retained after handoff.
    this.job.access_token = null;
    return {
      job: {
        id: this.job.id,
        started_at: this.job.started_at,
        model: this.job.model,
        web_search: this.job.web_search,
        reasoning: this.job.reasoning,
        portfolio_context: this.job.portfolio_context,
        access_token: accessToken,
      },
    };
  }

  progress(body: Record<string, unknown>) {
    this.workerSeen = Date.now();
    const id = trimString(body.id, 120);
    if (!id || !this.job || this.job.id !== id || this.job.status !== 'running') {
      throw new OutlookError(404, 'Outlook job not active');
    }
    this.job.updated_at = new Date(this.workerSeen).toISOString();
    const activity = trimString(body.activity, 200);
    if (activity) {
      this.job.activity = activity;
      if (this.job.progress_log.at(-1) !== activity) {
        this.job.progress_log.push(activity);
        if (this.job.progress_log.length > 40) this.job.progress_log = this.job.progress_log.slice(-40);
      }
    }
    if (typeof body.thinking === 'string') this.job.thinking = body.thinking.slice(0, 16_000);
    if (typeof body.streaming_text === 'string') this.job.streaming_text = body.streaming_text.slice(0, 32_000);
    return { accepted: true };
  }

  async result(db: D1Database, body: Record<string, unknown>) {
    this.workerSeen = Date.now();
    const id = trimString(body.id, 120);
    const errorMessage = trimString(body.error, 600);
    if (errorMessage) {
      if (this.job && (!id || this.job.id === id)) {
        this.job.status = 'failed';
        this.job.error = errorMessage;
        this.job.activity = null;
        this.job.access_token = null;
        this.job.updated_at = new Date(this.workerSeen).toISOString();
      }
      return { accepted: true };
    }
    const outlook = validateOutlook(body.outlook);
    await this.ensureTable(db);
    await db.prepare(`INSERT INTO market_outlooks (id, outlook_json, generated_at, valid_until, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        outlook_json = excluded.outlook_json,
        generated_at = excluded.generated_at,
        valid_until = excluded.valid_until,
        updated_at = excluded.updated_at`)
      .bind('latest', JSON.stringify(outlook), outlook.generated_at, outlook.valid_until, new Date(this.workerSeen).toISOString())
      .run();
    if (!id || this.job?.id === id || this.job?.status === 'failed') {
      this.job = null;
    }
    return { accepted: true, outlook };
  }
}
