#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { connect } from 'node:http2';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { token } from '../monitor/publish.mjs';
import { credentials, devices, send } from '../monitor/apns.mjs';
import { quotes } from '../monitor/fetch.mjs';
import { fetchSectorFinvizFlows } from './finviz.mjs';

const APNS_HOSTS = { sandbox: 'https://api.sandbox.push.apple.com', production: 'https://api.push.apple.com' };

async function notifyOwnerDevicesOnly(notifications, ownerTokens, bearer) {
  if (!notifications.length || !ownerTokens.size) return { sent: 0, failures: [] };
  const [jwt, allDevices] = await Promise.all([credentials(), devices(bearer)]);
  const targets = allDevices.filter(d => ownerTokens.has(String(d.token ?? '').toLowerCase()));
  if (!targets.length) return { sent: 0, failures: [] };
  const failures = [];
  let sent = 0;
  for (const environment of Object.keys(APNS_HOSTS)) {
    const group = targets.filter(d => d.environment === environment);
    if (!group.length) continue;
    const client = connect(APNS_HOSTS[environment]);
    client.on('error', () => {});
    let unusable = false;
    for (const item of notifications) {
      if (unusable) break;
      const payload = {
        aps: {
          alert: item.alert ?? { body: item.title },
          sound: 'default',
          'interruption-level': 'time-sensitive',
          'thread-id': 'proactive',
        },
        id: item.id,
        url: item.url,
        feed: 'wire',
        ...(item.data_route ? { data_route: item.data_route } : {}),
        ...(item.symbol ? { symbol: item.symbol } : {}),
      };
      for (const device of group) {
        const result = await send(client, jwt, device, payload);
        if (result.status === 200) { sent += 1; continue; }
        if (result.reason === 'BadEnvironmentKeyInToken') { unusable = true; break; }
        if (result.status === 410 || result.reason === 'BadDeviceToken' || result.reason === 'Unregistered') {
          await fetch(new URL(`/v1/devices/${device.token}`, origin), { method: 'DELETE', headers: { Authorization: `Bearer ${bearer}` } }).catch(() => {});
        } else {
          failures.push(`apns ${result.status} ${result.reason ?? ''}`.trim());
        }
      }
    }
    client.close();
  }
  return { sent, failures: [...new Set(failures)] };
}

const origin = process.env.NEWSWIRE_URL ?? 'http://127.0.0.1:8787';
const archiveFile = process.env.NEWSWIRE_ARCHIVE_FILE ?? join(homedir(), '.config', 'newswire', 'raw-headlines.json');
const args = new Set(process.argv.slice(2));
const dryRun = args.has('--dry-run');
const forceDraftPick = args.has('--draft-pick');
const skipFinviz = args.has('--no-finviz');
const forceCheck13F = args.has('--check-13f');

const SECTOR_ETFS = ['XLK', 'XLC', 'XLY', 'XLP', 'XLE', 'XLF', 'XLV', 'XLI', 'XLB', 'XLRE', 'XLU'];

async function api(path, bearer, { method = 'GET', body } = {}) {
  const res = await fetch(new URL(path, origin), {
    method,
    headers: {
      Authorization: `Bearer ${bearer}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(25000),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`${method} ${path} failed (${res.status}): ${text.slice(0, 200)}`);
  }
  return res.json();
}

async function loadLocalArchiveHeadlines(hours = 24) {
  try {
    const raw = JSON.parse(await readFile(archiveFile, 'utf8'));
    const all = Object.entries(raw)
      .filter(([, item]) => item && typeof item.title === 'string' && typeof item.url === 'string' && item.url && !(item.publisher ?? '').startsWith('@'))
      .sort((a, b) => (b[1].stamp ?? 0) - (a[1].stamp ?? 0));
    const cutoff = Date.now() - hours * 3600000;
    let selected = all.filter(([, item]) => !Number.isFinite(item.stamp) || item.stamp >= cutoff);
    if (selected.length < 25) selected = all.slice(0, 150);
    return selected.map(([key, item]) => ({
      id: `arch_${key.slice(0, 20)}`,
      title: item.title,
      summary: item.summary ?? '',
      source: item.publisher ?? 'archive',
      url: item.canonical_url ?? item.url ?? '',
      published_at: Number.isFinite(item.stamp) ? new Date(item.stamp).toISOString() : new Date().toISOString(),
      tickers: Array.isArray(item.tickers) ? item.tickers : [],
      tags: ['archive'],
      priority: 'normal',
    }));
  } catch {
    return [];
  }
}

async function run() {
  const bearer = await token();

  // 1. Fetch latest wire stories + local publisher headline archive + Brain taste -> score Portfolio-Aware Gate
  const [storiesRes, tasteRes, archiveHeadlines] = await Promise.all([
    api('/v1/stories?limit=80', bearer),
    api('/v1/brain/taste', bearer).catch(() => ({ liked: [], saved: [], disliked: [] })),
    loadLocalArchiveHeadlines(24),
  ]);
  const stories = storiesRes.stories ?? [];

  const gateBatch = [
    ...stories.map(s => ({
      id: s.id,
      title: s.title,
      summary: s.summary,
      source: s.source,
      url: s.url,
      published_at: s.published_at,
      tickers: s.tickers ?? [],
      tags: s.tags ?? [],
      priority: s.priority ?? 'normal',
    })),
    ...archiveHeadlines.slice(0, 120),
  ].slice(0, 200);

  const gateScore = await api('/v1/proactive/gate/score', bearer, {
    method: 'POST',
    body: {
      stories: gateBatch,
      taste: tasteRes,
    },
  });

  const pingNotifications = [];
  const pingedGateIds = [];
  for (const cand of (gateScore.ping_candidates ?? []).slice(0, 3)) {
    pingNotifications.push({
      id: cand.story_id,
      title: `${cand.matched_symbols?.slice(0, 2).join('/') || 'Portfolio'}: ${cand.title}`,
      alert: {
        title: `Portfolio Signal (${cand.score})`,
        subtitle: cand.reason,
        body: cand.title,
      },
      url: cand.url,
      tags: ['proactive', 'portfolio'],
    });
    pingedGateIds.push(cand.id);
  }

  // 2. Scan headline archive + wire stories against active Theses
  const thesesRes = await api('/v1/proactive/theses', bearer);
  const theses = thesesRes.theses ?? [];
  const thesisItems = [];
  if (theses.length) {
    const combinedHeadlines = [
      ...stories.map(s => ({ story_id: s.id, headline: s.title, source: s.source, url: s.url, published_at: s.published_at, tickers: s.tickers ?? [] })),
      ...archiveHeadlines.map(h => ({ story_id: null, headline: h.title, source: h.source, url: h.url, published_at: h.published_at, tickers: [] })),
    ];
    for (const thesis of theses) {
      const sym = thesis.symbol.toUpperCase();
      const symRe = new RegExp(`\\b${sym.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
      for (const h of combinedHeadlines) {
        if (!h.url) continue;
        if (h.tickers.includes(sym) || symRe.test(h.headline)) {
          thesisItems.push({
            symbol: sym,
            story_id: h.story_id,
            headline: h.headline,
            source: h.source,
            url: h.url,
            published_at: h.published_at,
          });
        }
      }
    }
  }

  let thesisScan = { recorded: 0, at_risk_alerts: [] };
  if (thesisItems.length) {
    thesisScan = await api('/v1/proactive/theses/scan', bearer, {
      method: 'POST',
      body: { items: thesisItems.slice(0, 180) },
    });
    for (const alert of thesisScan.at_risk_alerts ?? []) {
      pingNotifications.push({
        id: `thesis-${alert.symbol}`,
        title: `${alert.symbol} thesis at risk: ${alert.headline}`,
        alert: {
          title: `Thesis at Risk · ${alert.symbol}`,
          subtitle: `Watch: ${alert.what_breaks}`,
          body: alert.headline,
        },
        url: alert.url,
        tags: ['proactive', 'thesis'],
      });
    }
  }

  // 3. Rotation Radar: macro headlines + Sector ETF quotes + Finviz insider/institutional flows
  const fetchedAt = new Date().toISOString();
  const [etfQuotes, finvizFlows] = await Promise.all([
    quotes([...SECTOR_ETFS, 'SPY']),
    skipFinviz ? Promise.resolve([]) : fetchSectorFinvizFlows(SECTOR_ETFS),
  ]);

  const sectorQuotePayload = SECTOR_ETFS.map(sym => {
    const q = etfQuotes.values.get(sym);
    return q
      ? { symbol: sym, change_pct: q.changePercent, price: q.price, observed_at: q.quotedAt }
      : { symbol: sym, change_pct: null, price: null, observed_at: null };
  });

  const macroHeadlines = [
    ...stories.map(s => ({ title: s.title, summary: s.summary, published_at: s.published_at, source: s.source })),
    ...archiveHeadlines.slice(0, 120),
  ];

  const rotationRes = await api('/v1/proactive/rotation/ingest', bearer, {
    method: 'POST',
    body: {
      headlines: macroHeadlines,
      sector_quotes: sectorQuotePayload,
      finviz_flows: finvizFlows,
      fetched_at: fetchedAt,
    },
  });

  const spyQuote = etfQuotes.values.get('SPY');
  for (const flag of (rotationRes.unreacted_flags ?? []).slice(0, 2)) {
    const etfQ = etfQuotes.values.get(flag.sector_etf);
    await api('/v1/proactive/ledger/call', bearer, {
      method: 'POST',
      body: {
        call_type: 'rotation_flag',
        source_ref_id: flag.id,
        symbol: flag.sector_etf,
        direction: flag.direction === 'bullish' ? 'long' : 'short',
        rationale: flag.summary,
        entry_price: etfQ?.price ?? null,
        spy_entry_price: spyQuote?.price ?? null,
        price_observed_at: etfQ?.quotedAt ?? spyQuote?.quotedAt ?? null,
      },
    }).catch(() => {});
  }

  // 3b. Followed 13F Institutional Filers: detect new filings, portfolio overlaps & thesis evidence
  const instRes = await api('/v1/proactive/institutions', bearer).catch(() => ({ followed: [], alerts: [] }));
  const followedInstitutions = Array.isArray(instRes.followed) ? instRes.followed : [];
  const pingedInstitutionAlertIds = [];
  let checked13FCount = 0;
  let new13FAlerts = 0;
  const sixHoursMs = 6 * 3600 * 1000;

  const parseChangePct = (label) => {
    if (typeof label !== 'string') return null;
    const match = /\(([+−-]?\d+(?:\.\d+)?)%\)/.exec(label);
    if (!match) return null;
    const val = Number(match[1].replace('−', '-'));
    return Number.isFinite(val) ? val : null;
  };

  for (const inst of followedInstitutions.slice(0, 12)) {
    const lastCheckedMs = inst.last_checked_at ? Date.parse(inst.last_checked_at) : 0;
    if (!forceCheck13F && Number.isFinite(lastCheckedMs) && Date.now() - lastCheckedMs < sixHoursMs) continue;
    try {
      const payload = await api(`/v1/data/sec/institutions?manager=${encodeURIComponent(inst.cik)}`, bearer);
      const sections = Array.isArray(payload.sections) ? payload.sections : [];
      const overviewRows = sections.find(s => s.title === 'Quarter overview')?.rows ?? [];
      const periodRow = overviewRows.find(r => r.label === 'Reporting period');
      const period = periodRow?.value ?? '';
      const filedMatch = /(\d{4}-\d{2}-\d{2})/.exec(periodRow?.detail ?? '');
      const filedDate = filedMatch?.[1] ?? '';
      if (!/^\d{4}-\d{2}-\d{2}$/.test(period) || !/^\d{4}-\d{2}-\d{2}$/.test(filedDate)) continue;

      const countOf = (label) => {
        const raw = overviewRows.find(r => r.label === label)?.value;
        const n = Number(String(raw ?? '').replace(/,/g, ''));
        return Number.isFinite(n) ? n : 0;
      };

      const sectionMap = [
        ['New positions', 'new'],
        ['Increased positions', 'increased'],
        ['Reduced positions', 'reduced'],
        ['Exited positions', 'exited'],
      ];
      const changes = [];
      for (const [title, action] of sectionMap) {
        const rows = sections.find(s => s.title === title)?.rows ?? [];
        for (const r of rows) {
          if (!r?.symbol) continue;
          changes.push({
            symbol: r.symbol,
            label: r.label ?? r.symbol,
            action,
            change_pct: action === 'exited' ? -100 : parseChangePct(r.change_label),
            reported_value: r.value ?? null,
            change_label: r.change_label ?? null,
          });
        }
      }

      const managerName = String(payload.title ?? inst.name).replace(/\s+institutional positions$/i, '').trim() || inst.name;
      const checkRes = await api('/v1/proactive/institutions/ingest', bearer, {
        method: 'POST',
        body: {
          cik: inst.cik,
          manager_name: managerName,
          period,
          filed_date: filedDate,
          new_count: countOf('New positions'),
          increased_count: countOf('Increased positions'),
          reduced_count: countOf('Reduced positions'),
          exited_count: countOf('Exited positions'),
          changes,
        },
      });
      checked13FCount += 1;
      new13FAlerts += checkRes.alerts_created ?? 0;

      for (const cand of (checkRes.ping_candidates ?? []).slice(0, 3)) {
        const isOverlap = cand.kind === 'portfolio_overlap' && cand.symbol;
        pingNotifications.push({
          id: cand.id,
          title: cand.summary,
          alert: {
            title: isOverlap ? `13F Overlap · ${cand.symbol}` : `New 13F · ${cand.manager_name}`,
            subtitle: `${cand.period} snapshot (filed ${cand.filed_date})`,
            body: cand.summary,
          },
          url: payload.url ?? origin,
          data_route: `data:sec/institutions?manager=${cand.cik}`,
          tags: ['proactive', '13f'],
        });
        pingedInstitutionAlertIds.push(cand.id);
      }
    } catch {
      // Skip individual SEC filer errors so the rest of the proactive run completes
    }
  }

  // 4. 1st and 15th $10 Deposit Pick (draft within 48h of deposit date or when forced)
  const picksRes = await api('/v1/proactive/picks', bearer);
  const nextDate = picksRes.next_deposit_date;
  const daysUntil = (Date.parse(`${nextDate}T12:00:00Z`) - Date.now()) / 86400000;
  const alreadyDrafted = (picksRes.picks ?? []).some(p => p.deposit_date === nextDate);
  let draftedPick = null;
  if ((daysUntil <= 2 && !alreadyDrafted) || forceDraftPick) {
    const draft = await api('/v1/proactive/picks/draft', bearer, {
      method: 'POST',
      body: {
        deposit_date: nextDate,
        amount_usd: 10,
        spy_entry_price: spyQuote?.price ?? null,
        price_observed_at: spyQuote?.quotedAt ?? null,
      },
    });
    draftedPick = draft.pick;
    if (draftedPick) {
      pingNotifications.push({
        id: draftedPick.id,
        title: `${nextDate} $10 pick: ${draftedPick.action.toUpperCase()} ${draftedPick.symbol}`,
        alert: {
          title: `1st/15th $10 Pick · ${draftedPick.symbol}`,
          subtitle: draftedPick.execution_note,
          body: draftedPick.news_case,
        },
        url: origin,
        tags: ['proactive', 'deposit-pick'],
      });
    }
  }

  // 5. Paper Ledger settlement against live quotes + SPY
  const ledgerRes = await api('/v1/proactive/ledger?limit=80', bearer);
  const openSymbols = [...new Set([
    'SPY',
    ...(ledgerRes.entries ?? [])
      .filter(e => e.entry_status === 'pending' || !e.settled_1w_at || !e.settled_4w_at || !e.settled_12w_at)
      .map(e => e.symbol),
  ])];
  const ledgerQuotes = await quotes(openSymbols);
  const priceMap = {};
  for (const [sym, q] of ledgerQuotes.values.entries()) {
    if (Number.isFinite(q.price) && q.price > 0) {
      priceMap[sym] = { price: q.price, observed_at: q.quotedAt };
    }
  }
  const settlement = Object.keys(priceMap).length
    ? await api('/v1/proactive/ledger/settle', bearer, { method: 'POST', body: { prices: priceMap } })
    : { entries_backfilled: 0, horizons_settled: 0 };

  // Send APNs notifications ONLY to registered proactive owner device(s) — never broadcast to other app users
  let apnsSent = 0;
  let apnsFailures = [];
  let apnsSkippedReason = null;
  if (!dryRun && pingNotifications.length) {
    const ownerRes = await api('/v1/proactive/devices', bearer).catch(() => ({ device_tokens: [] }));
    const ownerTokens = new Set((ownerRes.device_tokens ?? []).map(t => String(t).toLowerCase()));
    if (!ownerTokens.size) {
      apnsSkippedReason = 'no owner device registered';
    } else {
      const delivery = await notifyOwnerDevicesOnly(pingNotifications, ownerTokens, bearer);
      apnsSent = delivery.sent;
      apnsFailures = delivery.failures;
      if (pingedGateIds.length && apnsSent > 0) {
        await api('/v1/proactive/gate/pinged', bearer, { method: 'POST', body: { ids: pingedGateIds } });
      }
      if (pingedInstitutionAlertIds.length && apnsSent > 0) {
        await api('/v1/proactive/institutions/pinged', bearer, { method: 'POST', body: { ids: pingedInstitutionAlertIds } });
      }
    }
  }

  console.log(JSON.stringify({
    ok: true,
    dry_run: dryRun,
    gate_scored: gateScore.scored,
    gate_pings: pingedGateIds.length,
    thesis_evidence_recorded: thesisScan.recorded,
    thesis_at_risk_alerts: thesisScan.at_risk_alerts?.length ?? 0,
    rotation_stored: rotationRes.stored ?? 0,
    rotation_unreacted: rotationRes.unreacted_flags?.length ?? 0,
    checked_13f: checked13FCount,
    new_13f_alerts: new13FAlerts,
    drafted_pick: draftedPick ? `${draftedPick.action} ${draftedPick.symbol} ($${draftedPick.amount_usd})` : null,
    ledger_settlement: settlement,
    apns_sent: apnsSent,
    apns_skipped: apnsSkippedReason,
    apns_failures: apnsFailures,
  }));
}

run().catch(err => {
  console.error('proactive agent failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
