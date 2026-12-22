(() => {
  const app = window.NewswireApp;
  if (!app) return;
  const $ = (sel) => document.querySelector(sel);
  const { escape, formatTime, formatDate, tzSuffix } = app;

  const PULSE_SYMBOLS = ['SPY', 'QQQ', 'XLE', 'DAL'];
  const QUANT_SYMBOLS = ['SPY', 'QQQ', 'IWM', 'SPX'];

  const desk = {
    mode: 'wire',
    // Pulse & Rotation
    pulseSymbol: 'SPY',
    pulse: null,
    pulseError: null,
    pulseLoading: false,
    rotation: null,
    rotationError: null,
    eventStudy: null,
    eventStudyError: null,
    eventStudySymbol: '',
    eventStudyDays: 120,
    // Predictions & Quant
    horizon: '5d',
    signals: null,
    signalsError: null,
    signalsLoading: false,
    selectedSignal: null,
    customSymbol: '',
    quantSymbol: 'SPY',
    quantForecast: null,
    quantStatus: null,
    quantError: null,
    // Walk-Forward Backtester
    btMode: 'single',
    btSymbol: 'NVDA',
    btBasket: 'NVDA,AAPL,MSFT,AMD,TSLA',
    btHorizon: '5d',
    btSlippage: 5,
    btAllowShort: true,
    btResult: null,
    btLoading: false,
    btError: null,
    // Paper Desk
    portfolio: null,
    portfolioError: null,
    portfolioLoading: false,
    risk: null,
    riskError: null,
    orderSymbol: 'NVDA',
    orderSide: 'buy',
    orderSizing: 'notional',
    orderAmount: '5000',
    orderStop: '',
    orderTarget: '',
    orderBusy: false,
    orderFeedback: null, // { ok: boolean, message: string }
    deskBusy: false,
    confirmReset: false,
  };

  const fmtUsd = (v) => {
    if (typeof v !== 'number' || !Number.isFinite(v)) return '—';
    const sign = v < 0 ? '−' : '';
    return `${sign}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  };
  const fmtSignedUsd = (v) => {
    if (typeof v !== 'number' || !Number.isFinite(v)) return '—';
    return `${v > 0 ? '+' : v < 0 ? '−' : ''}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  };
  const fmtPct = (v, digits = 2, signed = true) => {
    if (typeof v !== 'number' || !Number.isFinite(v)) return '—';
    const prefix = signed ? (v > 0 ? '+' : v < 0 ? '−' : '') : (v < 0 ? '−' : '');
    return `${prefix}${Math.abs(v).toFixed(digits)}%`;
  };
  const fmtStamp = (iso) => {
    if (!iso || !Number.isFinite(Date.parse(iso))) return '—';
    return `${formatDate(iso)} ${formatTime(iso)} ${tzSuffix()}`;
  };
  const clsSign = (v) => (typeof v !== 'number' || !Number.isFinite(v) || v === 0 ? 'flat' : v > 0 ? 'up' : 'down');

  function needTokenHtml(title, subtitle) {
    return `<div class="desk-head"><div><h1>${escape(title)}</h1><p class="desk-sub">${escape(subtitle)}</p></div></div>
      <div class="desk-empty"><p>Enter your access token to load live data.</p><button type="button" class="primary" data-desk-action="open-connect">Connect</button></div>`;
  }

  // -------------------------------------------------------------------------
  // SVG Visualizations (zero external dependencies, crisp monochrome/amber)
  // -------------------------------------------------------------------------

  function rangeBarSvg(q10, q50, q90) {
    if ([q10, q50, q90].some((x) => typeof x !== 'number' || !Number.isFinite(x))) {
      return '<span class="muted">Unavailable</span>';
    }
    const maxAbs = Math.max(4, Math.abs(q10), Math.abs(q90), 1);
    const toX = (v) => Math.max(4, Math.min(116, 60 + (v / maxAbs) * 54));
    const x10 = toX(q10);
    const x50 = toX(q50);
    const x90 = toX(q90);
    const barW = Math.max(2, x90 - x10);
    const fill = q50 >= 0 ? '#3ecf8e' : '#ff7777';
    return `<svg class="range-svg" viewBox="0 0 120 22" role="img" aria-label="Return range ${q10}% to ${q90}%">
      <line x1="60" y1="2" x2="60" y2="20" stroke="#ffffff33" stroke-width="1"/>
      <rect x="${x10.toFixed(1)}" y="7" width="${barW.toFixed(1)}" height="8" rx="1.5" fill="${fill}" fill-opacity="0.32" stroke="${fill}" stroke-width="1"/>
      <circle cx="${x50.toFixed(1)}" cy="11" r="2.6" fill="${fill}"/>
    </svg>`;
  }

  function dualCurveSvg(curve) {
    if (!Array.isArray(curve) || curve.length < 2) return '';
    const allVals = curve.flatMap((p) => [Number(p.equity), Number(p.benchmarkEquity)]).filter(Number.isFinite);
    if (allVals.length < 2) return '';
    const min = Math.min(...allVals);
    const max = Math.max(...allVals);
    const span = Math.max(max - min, 1);
    const W = 680;
    const H = 190;
    const padX = 6;
    const padY = 14;
    const mapPt = (val, i) => {
      const x = padX + (i / (curve.length - 1)) * (W - padX * 2);
      const y = padY + (1 - (val - min) / span) * (H - padY * 2);
      return `${x.toFixed(1)} ${y.toFixed(1)}`;
    };
    const stratPath = curve.map((p, i) => `${i === 0 ? 'M' : 'L'}${mapPt(p.equity, i)}`).join(' ');
    const benchPath = curve.map((p, i) => `${i === 0 ? 'M' : 'L'}${mapPt(p.benchmarkEquity, i)}`).join(' ');
    const baseVal = curve[0].equity;
    const baseY = padY + (1 - (baseVal - min) / span) * (H - padY * 2);
    const areaPath = `${stratPath} L${(W - padX).toFixed(1)} ${(H - padY).toFixed(1)} L${padX} ${(H - padY).toFixed(1)} Z`;
    return `<svg class="equity-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Walk-forward equity curve versus buy and hold">
      <line x1="${padX}" y1="${baseY.toFixed(1)}" x2="${W - padX}" y2="${baseY.toFixed(1)}" stroke="#ffffff1f" stroke-dasharray="3 3" stroke-width="1"/>
      <path d="${areaPath}" fill="rgba(255,179,64,0.10)"/>
      <path d="${benchPath}" fill="none" stroke="#70c5ee" stroke-width="1.6" stroke-dasharray="5 3"/>
      <path d="${stratPath}" fill="none" stroke="#ffb340" stroke-width="2.2"/>
    </svg>`;
  }

  function portfolioCurveSvg(curve, startCash) {
    if (!Array.isArray(curve) || curve.length < 2) {
      return '<div class="chart-empty">Equity curve populates as trades fill and positions mark to market.</div>';
    }
    const vals = curve.map((p) => Number(p.equity_usd)).filter(Number.isFinite);
    const min = Math.min(...vals, startCash);
    const max = Math.max(...vals, startCash);
    const span = Math.max(max - min, 1);
    const W = 640;
    const H = 150;
    const padY = 12;
    const coords = curve.map((p, i) => {
      const x = (i / (curve.length - 1)) * W;
      const y = padY + (1 - (p.equity_usd - min) / span) * (H - padY * 2);
      return [x, y];
    });
    const path = coords.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(1)} ${y.toFixed(1)}`).join(' ');
    const area = `${path} L${W} ${H} L0 ${H} Z`;
    const baseY = padY + (1 - (startCash - min) / span) * (H - padY * 2);
    const pos = curve[curve.length - 1].equity_usd >= startCash;
    const stroke = pos ? '#3ecf8e' : '#ff7777';
    const fill = pos ? 'rgba(62,207,142,0.12)' : 'rgba(255,119,119,0.12)';
    return `<svg class="equity-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Paper portfolio equity curve">
      <line x1="0" y1="${baseY.toFixed(1)}" x2="${W}" y2="${baseY.toFixed(1)}" stroke="#ffffff22" stroke-dasharray="3 3" stroke-width="1"/>
      <path d="${area}" fill="${fill}"/>
      <path d="${path}" fill="none" stroke="${stroke}" stroke-width="2"/>
    </svg>
    <div class="chart-axis"><span>${escape(fmtStamp(curve[0].as_of))}</span><span>Start ${escape(fmtUsd(startCash))}</span><span>${escape(fmtStamp(curve[curve.length - 1].as_of))}</span></div>`;
  }

  // -------------------------------------------------------------------------
  // Mode Switching
  // -------------------------------------------------------------------------

  function setMode(nextMode) {
    const valid = ['wire', 'pulse', 'predict', 'paper'];
    if (!valid.includes(nextMode)) return;
    desk.mode = nextMode;
    document.querySelectorAll('#mode-tabs [data-mode]').forEach((btn) => {
      const active = btn.dataset.mode === nextMode;
      btn.classList.toggle('selected', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    $('#wire-panel').hidden = nextMode !== 'wire';
    $('#pulse-panel').hidden = nextMode !== 'pulse';
    $('#predict-panel').hidden = nextMode !== 'predict';
    $('#paper-panel').hidden = nextMode !== 'paper';

    const shortcutsEl = $('.shortcuts');
    if (shortcutsEl) shortcutsEl.hidden = nextMode !== 'wire';
    const countEl = $('#count');
    if (countEl) countEl.hidden = nextMode !== 'wire' || !countEl.textContent;

    if (nextMode === 'pulse') {
      renderPulse();
      if (app.state.token && !desk.pulse && !desk.pulseLoading) loadPulse();
    } else if (nextMode === 'predict') {
      renderPredict();
      if (app.state.token && !desk.signals && !desk.signalsLoading) loadPredictions();
    } else if (nextMode === 'paper') {
      renderPaper();
      if (app.state.token && !desk.portfolio && !desk.portfolioLoading) loadPortfolio();
    }
  }

  // -------------------------------------------------------------------------
  // 1. PULSE & ROTATION WORKSPACE
  // -------------------------------------------------------------------------

  async function loadEventStudy() {
    if (!app.state.token) return;
    desk.eventStudyError = null;
    const qs = new URLSearchParams({ days: String(desk.eventStudyDays || 120) });
    if (desk.eventStudySymbol) qs.set('symbol', desk.eventStudySymbol);
    try {
      desk.eventStudy = await app.apiFetch(`/v1/trading/event-study?${qs.toString()}`, AbortSignal.timeout(15000));
    } catch (err) {
      desk.eventStudyError = err.message || 'News event study unavailable';
    }
    renderPulse();
  }

  async function loadPulse() {
    if (!app.state.token) return;
    desk.pulseLoading = true;
    desk.pulseError = null;
    desk.rotationError = null;
    desk.eventStudyError = null;
    renderPulse();
    const qs = new URLSearchParams({ days: String(desk.eventStudyDays || 120) });
    if (desk.eventStudySymbol) qs.set('symbol', desk.eventStudySymbol);
    const [pulseRes, rotRes, esRes] = await Promise.allSettled([
      app.apiFetch(`/v1/market-pulse?symbol=${encodeURIComponent(desk.pulseSymbol)}`, AbortSignal.timeout(15000)),
      app.apiFetch('/v1/proactive/rotation?limit=20', AbortSignal.timeout(15000)),
      app.apiFetch(`/v1/trading/event-study?${qs.toString()}`, AbortSignal.timeout(15000)),
    ]);
    desk.pulseLoading = false;
    if (pulseRes.status === 'fulfilled') desk.pulse = pulseRes.value;
    else desk.pulseError = pulseRes.reason?.message || 'Market pulse unavailable';
    if (rotRes.status === 'fulfilled') desk.rotation = rotRes.value;
    else desk.rotationError = rotRes.reason?.message || 'Rotation radar unavailable';
    if (esRes.status === 'fulfilled') desk.eventStudy = esRes.value;
    else desk.eventStudyError = esRes.reason?.message || 'News event study unavailable';
    renderPulse();
  }

  function renderEventStudySection() {
    const es = desk.eventStudy;
    const symOpts = ['', 'NVDA', 'SPY', 'AAPL', 'TSLA'];
    const symPills = symOpts.map((s) => `<button type="button" class="pill-btn ${desk.eventStudySymbol === s ? 'selected' : ''}" data-es-symbol="${s}">${s || 'All'}</button>`).join('');
    const dayBtns = [30, 120, 365].map((d) => `<button type="button" class="pill-btn ${desk.eventStudyDays === d ? 'selected' : ''}" data-es-days="${d}">${d}d</button>`).join('');

    const fmtBucket = (b) => {
      if (!b || !b.matched) return '<span class="muted">—</span>';
      if (b.meanAbnormalPct != null) {
        return `<span class="${clsSign(b.meanAbnormalPct)}">${fmtPct(b.meanAbnormalPct)}</span><small class="cell-sub">${b.positiveRatePct != null ? `${b.positiveRatePct.toFixed(0)}% pos` : ''}</small>`;
      }
      if (b.meanRawPct != null) {
        return `<span class="${clsSign(b.meanRawPct)}">${fmtPct(b.meanRawPct)}</span><small class="cell-sub">raw only</small>`;
      }
      return '<span class="muted">—</span>';
    };

    const groupTable = (title, groups) => {
      if (!Array.isArray(groups) || !groups.length) return '';
      return `<div class="risk-subcard">
        <div class="sub-head">${escape(title)}</div>
        <div class="table-wrap"><table class="data-table">
          <thead><tr><th>Bucket</th><th>N</th><th>1d vs SPY</th><th>5d vs SPY</th><th>20d vs SPY</th></tr></thead>
          <tbody>${groups.map((g) => `<tr>
            <td style="text-transform:capitalize"><strong>${escape(g.key)}</strong></td>
            <td>${g.events}</td>
            <td>${fmtBucket(g.h1d)}</td>
            <td>${fmtBucket(g.h5d)}</td>
            <td>${fmtBucket(g.h20d)}</td>
          </tr>`).join('')}</tbody>
        </table></div>
      </div>`;
    };

    let inner = '';
    if (desk.eventStudyError && !es) {
      inner = `<p class="error-text">${escape(desk.eventStudyError)}</p>`;
    } else if (!es) {
      inner = '<p class="muted">Loading causal headline event study…</p>';
    } else if (es.status === 'unavailable' || !es.matched_events) {
      inner = `<p class="muted">${escape(es.reason || 'No historical tagged headlines overlapped with stored daily bars yet.')}</p>`;
    } else {
      const recent = Array.isArray(es.recent_events) ? es.recent_events.slice(0, 8) : [];
      inner = `<p class="risk-meta-line">
          <span class="status-tag ${escape(es.status)}">${escape(es.status)}</span>
          · ${es.matched_events} matched events from ${es.stories_examined} stories
          · Benchmark vs SPY: <strong>${es.benchmark_available ? 'active' : 'unavailable (raw returns)'}</strong>
          ${es.reason ? ` · ${escape(es.reason)}` : ''}
        </p>
        <div class="event-study-grid">
          ${groupTable('Abnormal return by sentiment', es.by_sentiment)}
          ${groupTable('Abnormal return by priority', es.by_priority)}
        </div>
        ${(es.by_source?.length || recent.length) ? `<details class="diagnostics-drawer">
          <summary>Source breakdown &amp; recent matched headlines (${recent.length})</summary>
          ${es.by_source?.length ? `<div style="margin-top:10px">${groupTable('By source', es.by_source)}</div>` : ''}
          ${recent.length ? `<div class="sub-head">Recent causal headline observations</div><div class="table-wrap"><table class="data-table"><thead><tr><th>Symbol</th><th>Headline</th><th>Sent</th><th>Base close</th><th>1d</th><th>5d</th></tr></thead><tbody>${recent.map((e) => `<tr>
            <td><button type="button" class="ticker" data-jump-predict="${escape(e.symbol)}">${escape(e.symbol)}</button></td>
            <td class="event-headline-cell" title="${escape(e.title)}">${escape(e.title)}</td>
            <td style="text-transform:capitalize">${escape(e.sentiment)}</td>
            <td>${escape(e.baselineDate)}</td>
            <td class="${clsSign(e.abnormal1dPct)}">${e.abnormal1dPct != null ? fmtPct(e.abnormal1dPct) : '—'}</td>
            <td class="${clsSign(e.abnormal5dPct)}">${e.abnormal5dPct != null ? fmtPct(e.abnormal5dPct) : '—'}</td>
          </tr>`).join('')}</tbody></table></div>` : ''}
        </details>` : ''}`;
    }

    return `<div class="desk-section" id="event-study-section">
      <div class="section-header-row">
        <div class="sub-head">News-to-price event study</div>
        <div class="desk-controls">
          <div class="pill-group" role="group" aria-label="Event study symbol">${symPills}</div>
          <div class="pill-group" role="group" aria-label="Event study lookback">${dayBtns}</div>
        </div>
      </div>
      ${inner}
    </div>`;
  }

  function renderPulse() {
    const el = $('#pulse-panel');
    if (!el) return;
    if (!app.state.token) {
      el.innerHTML = needTokenHtml('Market pulse & rotation', 'Macro headline conditions and sector ETF rotation signals.');
      return;
    }

    const symPills = PULSE_SYMBOLS.map((s) => `<button type="button" class="pill-btn ${desk.pulseSymbol === s ? 'selected' : ''}" data-pulse-symbol="${s}">${s}</button>`).join('');
    const p = desk.pulse;
    let pulseBody = '';
    if (desk.pulseLoading && !p) {
      pulseBody = '<div class="desk-empty"><p>Loading market pulse…</p></div>';
    } else if (desk.pulseError && !p) {
      pulseBody = `<div class="desk-empty error"><p>${escape(desk.pulseError)}</p></div>`;
    } else if (p) {
      const scoreVal = typeof p.score === 'number' ? `${p.score}/100` : 'Unavailable';
      const scoreCls = typeof p.score !== 'number' ? 'flat' : p.score > 60 ? 'up' : p.score < 40 ? 'down' : 'flat';
      const factors = Array.isArray(p.factors) ? p.factors : [];
      const factorRows = factors.map((f) => {
        const pts = Number(f.points || 0);
        const pct = Math.min(100, (Math.abs(pts) / 18) * 100);
        const ev = Array.isArray(f.evidence) ? f.evidence : [];
        return `<div class="factor-row">
          <div class="factor-top">
            <span class="factor-name">${escape(String(f.factor || '').replace(/_/g, ' '))}</span>
            <span class="factor-val ${clsSign(pts)}">${pts > 0 ? '+' : ''}${pts.toFixed(1)} pts${f.conflicting ? ' · mixed' : ''}</span>
          </div>
          <div class="factor-bar-track"><div class="factor-bar ${clsSign(pts)}" style="width:${pct.toFixed(1)}%"></div></div>
          ${ev.length ? `<div class="evidence-list">${ev.slice(0, 2).map((e) => `<div class="evidence-item"><span class="ev-title">${escape(e.title)}</span><small>${escape(e.source || '')} · ${escape(e.reason || '')}</small></div>`).join('')}</div>` : ''}
        </div>`;
      }).join('');

      pulseBody = `<div class="pulse-hero">
        <div class="kpi-strip">
          <div class="kpi"><span class="kpi-label">Condition score</span><strong class="kpi-val ${scoreCls}">${escape(scoreVal)}</strong><small>${escape(p.outlook || p.status || '—')} · ${escape(p.confidence || 'low')} confidence</small></div>
          <div class="kpi"><span class="kpi-label">Coverage</span><strong class="kpi-val">${escape(p.coverage?.matched_stories ?? 0)} / ${escape(p.coverage?.headline_stories ?? 0)}</strong><small>Matched macro headlines</small></div>
          <div class="kpi"><span class="kpi-label">Latest headline</span><strong class="kpi-val small">${escape(fmtStamp(p.coverage?.latest_headline_at))}</strong><small>Status: ${escape(p.status || 'unknown')}</small></div>
        </div>
        ${p.summary ? `<p class="pulse-summary">${escape(p.summary)}</p>` : ''}
        <div class="sub-head">Macro factor breakdown</div>
        <div class="factor-grid">${factorRows || '<p class="muted">No active macro factors in window.</p>'}</div>
      </div>`;
    }

    const signals = Array.isArray(desk.rotation?.signals) ? desk.rotation.signals : [];
    const rotRows = desk.rotationError
      ? `<p class="muted error-text">${escape(desk.rotationError)}</p>`
      : signals.length
        ? `<div class="rotation-grid">${signals.map((s) => {
            const mv = typeof s.etf_change_pct === 'number' ? s.etf_change_pct : null;
            const unreacted = Boolean(s.price_unreacted);
            return `<div class="rot-card ${unreacted ? 'unreacted' : ''}">
              <div class="rot-top">
                <button type="button" class="ticker" data-jump-predict="${escape(s.sector_etf)}">${escape(s.sector_etf)}</button>
                <span class="rot-move ${clsSign(mv)}">${mv !== null ? fmtPct(mv) : 'Quote n/a'}</span>
                ${unreacted ? '<span class="badge amber">Unreacted</span>' : ''}
              </div>
              <div class="rot-theme">${escape(s.macro_theme || s.sector_name || '')}</div>
              <p class="rot-detail">${escape(s.rationale || s.headline_sample || '')}</p>
              <div class="rot-meta">${escape(s.headline_count ?? 0)} headlines · ${escape(fmtStamp(s.etf_observed_at || s.created_at))}</div>
            </div>`;
          }).join('')}</div>`
        : '<p class="muted">No sector rotation divergences recorded yet.</p>';

    el.innerHTML = `<div class="desk-head">
        <div><h1>Market pulse &amp; rotation</h1><p class="desk-sub">Point-in-time macro conditions, sector ETF rotations, and causal news-to-price impact.</p></div>
        <div class="desk-controls">${symPills}<button type="button" data-desk-action="refresh-pulse" ${desk.pulseLoading ? 'disabled' : ''}>↻ Refresh</button></div>
      </div>
      ${pulseBody}
      <div class="desk-section">
        <div class="sub-head">Sector rotation radar${typeof desk.rotation?.unreacted_count === 'number' ? ` · ${desk.rotation.unreacted_count} unreacted` : ''}</div>
        ${rotRows}
      </div>
      ${renderEventStudySection()}`;
  }

  // -------------------------------------------------------------------------
  // 2. PREDICTIONS, QUANT & WALK-FORWARD BACKTESTER
  // -------------------------------------------------------------------------

  async function loadPredictions(focusSymbol = null) {
    if (!app.state.token) return;
    desk.signalsLoading = true;
    desk.signalsError = null;
    desk.quantError = null;
    renderPredict();

    const [sigRes, qfRes, qsRes, customRes] = await Promise.allSettled([
      app.apiFetch(`/v1/trading/signals?horizon=${encodeURIComponent(desk.horizon)}`, AbortSignal.timeout(25000)),
      app.apiFetch(`/v1/quant/forecast?symbol=${encodeURIComponent(desk.quantSymbol)}`, AbortSignal.timeout(15000)),
      app.apiFetch(`/v1/quant/status?symbol=${encodeURIComponent(desk.quantSymbol)}`, AbortSignal.timeout(15000)),
      focusSymbol
        ? app.apiFetch(`/v1/trading/predict?symbol=${encodeURIComponent(focusSymbol)}&horizon=${encodeURIComponent(desk.horizon)}`, AbortSignal.timeout(15000))
        : Promise.resolve(null),
    ]);

    desk.signalsLoading = false;
    if (sigRes.status === 'fulfilled') {
      desk.signals = sigRes.value;
      const list = Array.isArray(sigRes.value?.signals) ? sigRes.value.signals : [];
      if (focusSymbol && customRes.status === 'fulfilled' && customRes.value) {
        desk.selectedSignal = customRes.value;
        desk.btSymbol = customRes.value.symbol;
      } else if (desk.selectedSignal) {
        const match = list.find((x) => x.symbol === desk.selectedSignal.symbol);
        if (match) desk.selectedSignal = match;
      } else if (list.length) {
        desk.selectedSignal = list[0];
        desk.btSymbol = list[0].symbol;
      }
    } else {
      desk.signalsError = sigRes.reason?.message || 'Could not load stock predictions';
    }

    if (qfRes.status === 'fulfilled') desk.quantForecast = qfRes.value;
    else desk.quantError = qfRes.reason?.message || 'Quant index forecast unavailable';
    if (qsRes.status === 'fulfilled') desk.quantStatus = qsRes.value;
    renderPredict();
  }

  async function predictCustomSymbol(rawSym) {
    const sym = String(rawSym || '').trim().toUpperCase();
    if (!sym || !app.state.token) return;
    desk.customSymbol = sym;
    desk.btSymbol = sym;
    desk.signalsLoading = true;
    renderPredict();
    try {
      const pred = await app.apiFetch(`/v1/trading/predict?symbol=${encodeURIComponent(sym)}&horizon=${encodeURIComponent(desk.horizon)}`, AbortSignal.timeout(18000));
      desk.selectedSignal = pred;
      if (desk.signals?.signals) {
        const rest = desk.signals.signals.filter((s) => s.symbol !== pred.symbol);
        desk.signals = { ...desk.signals, signals: [pred, ...rest] };
      }
      desk.signalsError = null;
    } catch (err) {
      desk.signalsError = err.message || `Could not forecast ${sym}`;
    } finally {
      desk.signalsLoading = false;
      renderPredict();
    }
  }

  async function runBacktest() {
    if (!app.state.token || desk.btLoading) return;
    desk.btLoading = true;
    desk.btError = null;
    renderPredict();
    try {
      if (desk.btMode === 'basket') {
        const syms = String(desk.btBasket || '').split(/[,\s]+/).map((s) => s.trim().toUpperCase()).filter(Boolean);
        if (!syms.length) throw new Error('Enter at least one ticker symbol for basket backtest');
        desk.btResult = {
          mode: 'basket',
          ...(await app.apiPost('/v1/trading/portfolio-backtest', {
            symbols: syms,
            horizon: desk.btHorizon,
            slippage_bps: Number(desk.btSlippage) || 5,
            allow_short: desk.btAllowShort,
          }, AbortSignal.timeout(30000))),
        };
      } else {
        const sym = String(desk.btSymbol || 'SPY').trim().toUpperCase();
        if (!sym) throw new Error('Enter a symbol to backtest');
        desk.btResult = {
          mode: 'single',
          ...(await app.apiPost('/v1/trading/backtest', {
            symbol: sym,
            horizon: desk.btHorizon,
            slippage_bps: Number(desk.btSlippage) || 5,
            allow_short: desk.btAllowShort,
          }, AbortSignal.timeout(25000))),
        };
      }
    } catch (err) {
      desk.btError = err.message || 'Backtest failed';
    } finally {
      desk.btLoading = false;
      renderPredict();
    }
  }

  function renderSignalDetail(sig) {
    if (!sig) {
      return '<div class="detail-card empty"><p class="muted">Select any ticker to inspect its 6-factor breakdown, probability range, and risk levels.</p></div>';
    }
    const actCls = sig.action === 'BUY' ? 'buy' : sig.action === 'SHORT' ? 'short' : 'hold';
    const factors = Array.isArray(sig.factors) ? sig.factors : [];
    const factorBars = factors.map((f) => {
      const has = typeof f.score === 'number' && Number.isFinite(f.score);
      const pct = has ? Math.min(100, Math.abs(f.score) * 100) : 0;
      const cls = !has ? 'flat' : f.score > 0 ? 'up' : f.score < 0 ? 'down' : 'flat';
      return `<div class="factor-row compact">
        <div class="factor-top">
          <span class="factor-name">${escape(f.label || f.name)} <small class="muted">(${Math.round((f.weight || 0) * 100)}%)</small></span>
          <span class="factor-val ${cls}">${has ? `${f.score > 0 ? '+' : ''}${f.score.toFixed(2)}` : 'Unavailable'}</span>
        </div>
        <div class="factor-bar-track"><div class="factor-bar ${cls}" style="width:${pct.toFixed(0)}%"></div></div>
        <div class="factor-detail">${escape(f.detail || '')}</div>
      </div>`;
    }).join('');

    return `<div class="detail-card">
      <div class="detail-top">
        <div>
          <h2>${escape(sig.symbol)} <span class="action-badge ${actCls}">${escape(sig.action)}</span></h2>
          <p class="desk-sub">${escape(sig.horizon)} horizon · target ${escape(sig.targetSession || '—')} · status <strong class="status-tag ${escape(sig.dataStatus)}">${escape(sig.dataStatus)}</strong></p>
        </div>
        <div class="detail-price">
          <strong>${sig.baselinePrice != null ? fmtUsd(sig.baselinePrice) : '—'}</strong>
          <small>Observed ${escape(fmtStamp(sig.baselineObservedAt))}</small>
        </div>
      </div>
      <div class="mini-kpis">
        <div><span>P(up)</span><strong>${sig.probUp != null ? `${(sig.probUp * 100).toFixed(1)}%` : '—'}</strong></div>
        <div><span>Expected</span><strong class="${clsSign(sig.expectedReturnPct)}">${fmtPct(sig.expectedReturnPct)}</strong></div>
        <div><span>80% Range</span><strong>${sig.q10Pct != null && sig.q90Pct != null ? `${fmtPct(sig.q10Pct, 1)} to ${fmtPct(sig.q90Pct, 1)}` : '—'}</strong></div>
        <div><span>Stop / Target</span><strong>${sig.stopLossPrice != null ? `$${sig.stopLossPrice.toFixed(2)}` : '—'} / ${sig.takeProfitPrice != null ? `$${sig.takeProfitPrice.toFixed(2)}` : '—'}</strong></div>
      </div>
      <p class="signal-rationale">${escape(sig.rationale || '')}</p>
      <div class="detail-actions">
        <button type="button" class="primary" data-prefill-trade="${escape(sig.symbol)}" data-prefill-side="${sig.action === 'SHORT' ? 'short' : 'buy'}" data-prefill-stop="${sig.stopLossPrice ?? ''}" data-prefill-target="${sig.takeProfitPrice ?? ''}">Paper trade ${escape(sig.symbol)} →</button>
        <button type="button" data-run-bt-symbol="${escape(sig.symbol)}">Backtest ${escape(sig.symbol)}</button>
      </div>
      <div class="sub-head">Factor attribution (coverage ${Math.round((sig.coverageRatio || 0) * 100)}%)</div>
      <div class="factor-stack">${factorBars}</div>
    </div>`;
  }

  function renderBacktestSection() {
    const bt = desk.btResult;
    const isBasketRes = bt && (bt.mode === 'basket' || Array.isArray(bt.symbolAttribution));
    let body = '<p class="muted">Run a strictly causal walk-forward simulation (signals at session close, execution at next-session open with explicit slippage and online factor weight updates).</p>';
    if (desk.btLoading) {
      body = '<p class="muted">Running causal walk-forward backtest…</p>';
    } else if (desk.btError) {
      body = `<p class="error-text">${escape(desk.btError)}</p>`;
    } else if (bt) {
      const trades = Array.isArray(bt.trades) ? bt.trades.slice(-10).reverse() : [];
      const benchPct = isBasketRes ? bt.equalWeightBenchmarkPct : bt.buyAndHoldReturnPct;
      const benchLabel = isBasketRes ? 'Equal-wt basket' : 'Buy & hold';
      const stratTag = isBasketRes
        ? `Portfolio (${(bt.symbols || []).length} stocks · ${bt.horizon})`
        : `Strategy (${bt.symbol} ${bt.horizon})`;
      const fourthSub = isBasketRes
        ? `PF ${bt.profitFactor != null ? bt.profitFactor.toFixed(2) : '—'} · Avg exp ${bt.avgGrossExposurePct != null ? `${bt.avgGrossExposurePct.toFixed(0)}%` : '—'}`
        : `PF ${bt.profitFactor != null ? bt.profitFactor.toFixed(2) : '—'} · Brier ${bt.predictionStats?.brierScore != null && bt.predictionStats?.alwaysUpBrierScore != null ? `${bt.predictionStats.brierScore.toFixed(4)} vs ${bt.predictionStats.alwaysUpBrierScore.toFixed(4)}` : '—'}`;
      const attrTable = isBasketRes && Array.isArray(bt.symbolAttribution) && bt.symbolAttribution.length
        ? `<div class="sub-head">Per-symbol portfolio attribution${bt.excludedSymbols?.length ? ` · excluded ${escape(bt.excludedSymbols.join(', '))}` : ''}</div>
          <div class="table-wrap" style="margin-bottom:12px"><table class="data-table">
            <thead><tr><th>Symbol</th><th>N</th><th>Win</th><th>Avg</th><th>P&amp;L</th><th>B&amp;H</th></tr></thead>
            <tbody>${bt.symbolAttribution.map((a) => `<tr>
              <td><strong>${escape(a.symbol)}</strong></td>
              <td>${a.trades}</td>
              <td>${a.winRatePct != null ? `${a.winRatePct.toFixed(0)}%` : '—'}</td>
              <td class="${clsSign(a.avgReturnPct)}">${a.avgReturnPct != null ? fmtPct(a.avgReturnPct, 1) : '—'}</td>
              <td class="${clsSign(a.totalPnlUsd)}">${fmtSignedUsd(a.totalPnlUsd)}</td>
              <td class="${clsSign(a.buyAndHoldPct)}">${fmtPct(a.buyAndHoldPct, 1)}</td>
            </tr>`).join('')}</tbody>
          </table></div>`
        : '';

      body = `<div class="kpi-strip compact">
          <div class="kpi"><span class="kpi-label">Strategy return</span><strong class="kpi-val ${clsSign(bt.totalReturnPct)}">${fmtPct(bt.totalReturnPct)}</strong><small>${fmtUsd(bt.finalEquityUsd)}</small></div>
          <div class="kpi"><span class="kpi-label">${benchLabel}</span><strong class="kpi-val ${clsSign(benchPct)}">${fmtPct(benchPct)}</strong><small>Excess ${fmtPct(bt.excessReturnPct)}</small></div>
          <div class="kpi"><span class="kpi-label">Sharpe / Sortino</span><strong class="kpi-val">${bt.sharpeRatio.toFixed(2)} / ${bt.sortinoRatio.toFixed(2)}</strong><small>Max DD ${fmtPct(bt.maxDrawdownPct)}</small></div>
          <div class="kpi"><span class="kpi-label">Trades / Win rate</span><strong class="kpi-val">${bt.totalTrades} · ${bt.winRatePct != null ? `${bt.winRatePct.toFixed(0)}%` : '—'}</strong><small>${fourthSub}</small></div>
        </div>
        <div class="chart-box bt-chart">
          <div class="chart-header">
            <span class="legend-group"><span class="legend-item"><i class="legend-dot amber"></i>${escape(stratTag)}</span><span class="legend-item"><i class="legend-dot blue"></i>${benchLabel}</span></span>
            <span>${escape(bt.startDate)} → ${escape(bt.endDate)} (${bt.sessionsEvaluated} sessions)</span>
          </div>
          ${dualCurveSvg(bt.equityCurve)}
        </div>
        ${attrTable}
        ${trades.length ? `<div class="table-wrap"><table class="data-table"><thead><tr>${isBasketRes ? '<th>Symbol</th>' : ''}<th>Entry</th><th>Exit</th><th>Side</th><th>Entry px</th><th>Exit px</th><th>Reason</th><th>P&amp;L</th></tr></thead><tbody>${trades.map((tr) => `<tr>${isBasketRes ? `<td><strong>${escape(tr.symbol || '')}</strong></td>` : ''}<td>${escape(tr.entryDate)}</td><td>${escape(tr.exitDate)}</td><td><span class="action-badge ${tr.side === 'long' ? 'buy' : 'short'}">${escape(tr.side)}</span></td><td>${fmtUsd(tr.entryPrice)}</td><td>${fmtUsd(tr.exitPrice)}</td><td>${escape(String(tr.exitReason).replace(/_/g, ' '))}</td><td class="${clsSign(tr.pnlUsd)}">${fmtSignedUsd(tr.pnlUsd)} (${fmtPct(tr.returnPct, 1)})</td></tr>`).join('')}</tbody></table></div>` : ''}`;
    }

    const modePills = `<div class="pill-group" role="group" aria-label="Backtest scope">
      <button type="button" class="pill-btn ${desk.btMode === 'single' ? 'selected' : ''}" data-bt-mode="single">Single</button>
      <button type="button" class="pill-btn ${desk.btMode === 'basket' ? 'selected' : ''}" data-bt-mode="basket">Basket</button>
    </div>`;

    return `<div class="desk-section" id="backtest-section">
      <div class="section-header-row">
        <div class="desk-controls"><div class="sub-head">Walk-forward backtester</div>${modePills}</div>
        <form id="backtest-form" class="inline-form">
          ${desk.btMode === 'basket'
            ? `<input id="bt-basket" class="basket-input" type="text" value="${escape(desk.btBasket)}" maxlength="80" aria-label="Basket symbols" placeholder="NVDA,AAPL,MSFT,AMD">`
            : `<input id="bt-symbol" type="text" value="${escape(desk.btSymbol)}" maxlength="10" aria-label="Backtest symbol" placeholder="Symbol">`}
          <select id="bt-horizon" aria-label="Backtest horizon">
            ${['1d', '5d', '20d'].map((h) => `<option value="${h}" ${desk.btHorizon === h ? 'selected' : ''}>${h}</option>`).join('')}
          </select>
          <label class="inline-field">Slip bps<input id="bt-slippage" type="number" min="0" max="100" step="1" value="${escape(desk.btSlippage)}"></label>
          <label class="inline-check"><input id="bt-short" type="checkbox" ${desk.btAllowShort ? 'checked' : ''}> Short</label>
          <button type="submit" class="primary" ${desk.btLoading ? 'disabled' : ''}>${desk.btLoading ? 'Running…' : 'Run backtest'}</button>
        </form>
      </div>
      ${body}
    </div>`;
  }

  function renderQuantStrip() {
    const qf = desk.quantForecast;
    const qs = desk.quantStatus;
    const symBtns = QUANT_SYMBOLS.map((s) => `<button type="button" class="pill-btn ${desk.quantSymbol === s ? 'selected' : ''}" data-quant-symbol="${s}">${s}</button>`).join('');
    let inner = '';
    if (desk.quantError && !qf) {
      inner = `<p class="muted">${escape(desk.quantError)}</p>`;
    } else if (qf) {
      const regime = qf.hmm?.regime || 'unknown';
      const regimeLabel = regime === 'calm' ? 'Calm' : regime === 'elevated' ? 'Elevated vol' : regime === 'stress' ? 'High stress' : regime;
      const horizons = ['1d', '1w', '1m'].map((h) => {
        const hf = qf.horizons?.[h];
        const q = Array.isArray(hf?.quantiles) && hf.quantiles.length >= 9 ? hf.quantiles : null;
        const q10 = q ? (Math.exp(q[1]) - 1) * 100 : null;
        const q50 = q ? (Math.exp(q[4]) - 1) * 100 : null;
        const q90 = q ? (Math.exp(q[7]) - 1) * 100 : null;
        return `<div class="quant-card">
          <div class="quant-card-top"><strong>${h.toUpperCase()}</strong><span class="status-tag ${escape(hf?.status || 'unavailable')}">${escape(hf?.status || 'unavailable')}</span></div>
          <div class="quant-median ${clsSign(q50)}">${q50 !== null ? fmtPct(q50) : 'Unavailable'}</div>
          ${rangeBarSvg(q10, q50, q90)}
          <div class="quant-sub">Target ${escape(hf?.target_session || '—')} · ${q10 !== null ? `${fmtPct(q10, 1)} to ${fmtPct(q90, 1)}` : 'Insufficient bars'}</div>
        </div>`;
      }).join('');

      const sc1d = qs?.self_correction?.['1d'];
      const hitRate = sc1d?.conformal_coverage?.empirical_hit_rate;
      const xa = qf.cross_asset || null;
      const slope = xa?.vix3m?.term_slope;
      const slopeLabel = typeof slope === 'number' && Number.isFinite(slope)
        ? `${fmtPct(slope * 100, 1)} (${slope > 0 ? 'backwardation' : 'contango'})`
        : null;
      const tnxChg = xa?.tnx?.chg_5d;
      const hygRet = xa?.hyg?.ret_5d_log;
      inner = `<div class="quant-meta-row">
          <span>Spot <strong>${qf.spot != null ? fmtUsd(qf.spot) : 'Unavailable'}</strong></span>
          <span>Regime <strong class="regime-tag ${escape(regime)}">${escape(regimeLabel)}</strong></span>
          <span>Bar observed <strong>${escape(fmtStamp(qf.bar_observed_at))}</strong> (${escape(qf.bar_freshness || 'unknown')})</span>
          ${qf.vix?.level != null ? `<span>VIX <strong>${qf.vix.level.toFixed(2)}</strong> (${escape(qf.vix.freshness || 'ok')})</span>` : ''}
          ${slopeLabel ? `<span>VIX/VIX3M <strong class="${slope > 0 ? 'down' : 'up'}">${escape(slopeLabel)}</strong></span>` : ''}
        </div>
        <div class="quant-grid">${horizons}</div>
        <details class="diagnostics-drawer">
          <summary>Model, cross-asset &amp; options diagnostics</summary>
          <div class="diag-grid">
            <div><span>1d annualized vol</span><strong>${qf.har_rv_j?.annualized_vol_1d_pct != null ? `${qf.har_rv_j.annualized_vol_1d_pct.toFixed(1)}%` : 'Unavailable'}</strong></div>
            <div><span>Options surface</span><strong>${escape(qf.surface?.status || 'unavailable')}${qf.surface?.straddle_expected_move_pct != null ? ` · ±${qf.surface.straddle_expected_move_pct.toFixed(2)}%` : ''}</strong></div>
            <div><span>1DTE structure</span><strong>${escape(qf.options_1dte?.selected?.structure || 'SKIP')}</strong></div>
            <div><span>90% interval coverage</span><strong>${typeof hitRate === 'number' ? `${(hitRate * 100).toFixed(0)}%` : 'Warming up'}</strong></div>
            <div><span>10Y yield (TNX 5d)</span><strong>${typeof tnxChg === 'number' && Number.isFinite(tnxChg) ? `${xa.tnx.level?.toFixed(2)}% (${tnxChg >= 0 ? '+' : ''}${tnxChg.toFixed(2)})` : 'Unavailable'}</strong></div>
            <div><span>Credit (HYG 5d)</span><strong>${typeof hygRet === 'number' && Number.isFinite(hygRet) ? fmtPct((Math.exp(hygRet) - 1) * 100) : 'Unavailable'}</strong></div>
          </div>
          ${qf.options_1dte?.selected?.veto_reasons?.length ? `<p class="muted">Veto notes: ${escape(qf.options_1dte.selected.veto_reasons.join(' · '))}</p>` : ''}
        </details>`;
    }
    return `<div class="desk-section">
      <div class="section-header-row">
        <div class="sub-head">Index return distribution forecasts</div>
        <div class="desk-controls">${symBtns}</div>
      </div>
      ${inner}
    </div>`;
  }

  function renderPredict() {
    const el = $('#predict-panel');
    if (!el) return;
    if (!app.state.token) {
      el.innerHTML = needTokenHtml('Predictions & quant', 'Causal multi-factor stock movement forecasts, walk-forward backtests, and index return ranges.');
      return;
    }

    const horizonBtns = ['1d', '5d', '20d'].map((h) => `<button type="button" class="pill-btn ${desk.horizon === h ? 'selected' : ''}" data-pred-horizon="${h}">${h}</button>`).join('');
    const list = Array.isArray(desk.signals?.signals) ? desk.signals.signals : [];

    let tableHtml = '';
    if (desk.signalsLoading && !list.length) {
      tableHtml = '<div class="desk-empty"><p>Scanning stock universe…</p></div>';
    } else if (desk.signalsError && !list.length) {
      tableHtml = `<div class="desk-empty error"><p>${escape(desk.signalsError)}</p></div>`;
    } else if (list.length) {
      tableHtml = `<div class="table-wrap"><table class="data-table signal-table">
        <thead><tr><th>Ticker</th><th>Call</th><th>P(up)</th><th>Expected</th><th>80% Range</th><th>Status</th><th></th></tr></thead>
        <tbody>${list.map((s) => {
          const active = desk.selectedSignal?.symbol === s.symbol;
          const actCls = s.action === 'BUY' ? 'buy' : s.action === 'SHORT' ? 'short' : 'hold';
          return `<tr class="clickable-row ${active ? 'selected' : ''}" data-select-signal="${escape(s.symbol)}">
            <td><strong>${escape(s.symbol)}</strong><small class="cell-sub">${s.baselinePrice != null ? fmtUsd(s.baselinePrice) : '—'}</small></td>
            <td><span class="action-badge ${actCls}">${escape(s.action)}</span></td>
            <td>${s.probUp != null ? `${(s.probUp * 100).toFixed(1)}%` : '—'}</td>
            <td class="${clsSign(s.expectedReturnPct)}">${fmtPct(s.expectedReturnPct)}</td>
            <td>${rangeBarSvg(s.q10Pct, s.q50Pct, s.q90Pct)}</td>
            <td><span class="status-tag ${escape(s.dataStatus)}">${escape(s.dataStatus)}</span></td>
            <td class="row-actions"><button type="button" class="mini-btn" data-prefill-trade="${escape(s.symbol)}" data-prefill-side="${s.action === 'SHORT' ? 'short' : 'buy'}" data-prefill-stop="${s.stopLossPrice ?? ''}" data-prefill-target="${s.takeProfitPrice ?? ''}">Trade</button></td>
          </tr>`;
        }).join('')}</tbody>
      </table></div>`;
    } else {
      tableHtml = '<div class="desk-empty"><p>No signals yet. Refresh or look up a ticker above.</p></div>';
    }

    el.innerHTML = `<div class="desk-head">
        <div><h1>Predictions &amp; quant</h1><p class="desk-sub">Strictly causal multi-factor stock forecasts with online weight learning and walk-forward verification.</p></div>
        <div class="desk-controls">
          ${horizonBtns}
          <form id="custom-predict-form" class="inline-form">
            <input id="custom-symbol-input" type="text" value="${escape(desk.customSymbol)}" placeholder="Symbol" maxlength="10" aria-label="Forecast ticker">
            <button type="submit" ${desk.signalsLoading ? 'disabled' : ''}>Forecast</button>
          </form>
          <button type="button" data-desk-action="refresh-predict" ${desk.signalsLoading ? 'disabled' : ''}>↻ Scan</button>
        </div>
      </div>
      ${desk.signalsError && list.length ? `<p class="error-text">${escape(desk.signalsError)}</p>` : ''}
      <div class="predict-split">
        <div class="predict-left">${tableHtml}</div>
        <div class="predict-right">${renderSignalDetail(desk.selectedSignal)}</div>
      </div>
      ${renderBacktestSection()}
      ${renderQuantStrip()}`;
  }

  // -------------------------------------------------------------------------
  // 3. AUTONOMOUS PAPER TRADING DESK
  // -------------------------------------------------------------------------

  async function loadPortfolio() {
    if (!app.state.token) return;
    desk.portfolioLoading = true;
    desk.portfolioError = null;
    desk.riskError = null;
    renderPaper();
    const [portRes, riskRes] = await Promise.allSettled([
      app.apiFetch('/v1/trading/portfolio', AbortSignal.timeout(15000)),
      app.apiFetch('/v1/trading/risk', AbortSignal.timeout(15000)),
    ]);
    desk.portfolioLoading = false;
    if (portRes.status === 'fulfilled') desk.portfolio = portRes.value;
    else desk.portfolioError = portRes.reason?.message || 'Could not load paper trading portfolio';
    if (riskRes.status === 'fulfilled') desk.risk = riskRes.value;
    else desk.riskError = riskRes.reason?.message || 'Portfolio risk engine unavailable';
    renderPaper();
  }

  function renderRiskSection() {
    const r = desk.risk;
    if (desk.riskError && !r) {
      return `<div class="desk-section" id="risk-section"><div class="sub-head">Portfolio risk &amp; stress tests</div><p class="error-text">${escape(desk.riskError)}</p></div>`;
    }
    if (!r) {
      return '<div class="desk-section" id="risk-section"><div class="sub-head">Portfolio risk &amp; stress tests</div><p class="muted">Evaluating Value-at-Risk and correlations…</p></div>';
    }
    if (r.status === 'empty' || r.status === 'unavailable') {
      return `<div class="desk-section" id="risk-section">
        <div class="sub-head">Portfolio risk &amp; stress tests · <span class="status-tag ${escape(r.status)}">${escape(r.status)}</span></div>
        <p class="muted">${escape(r.reason || 'Open a paper position with at least 20 daily sessions stored to evaluate VaR and stress tests.')}</p>
      </div>`;
    }

    const m = r.metrics || {};
    const warnings = Array.isArray(r.warnings) ? r.warnings : [];
    const scenarios = Array.isArray(r.stress_scenarios) ? r.stress_scenarios : [];
    const corrs = Array.isArray(r.correlations) ? r.correlations.slice(0, 8) : [];
    const posRisk = Array.isArray(r.positions) ? r.positions : [];

    const warnHtml = warnings.length
      ? `<div class="risk-warnings">${warnings.map((w) => `<div class="risk-warn-item">${escape(w)}</div>`).join('')}</div>`
      : '';

    const stressTable = scenarios.length
      ? `<div class="risk-subcard">
          <div class="sub-head">Macro stress scenarios</div>
          <div class="table-wrap"><table class="data-table">
            <thead><tr><th>Scenario</th><th>SPY</th><th>Est. P&amp;L</th><th>Port %</th></tr></thead>
            <tbody>${scenarios.map((sc) => `<tr>
              <td class="stress-label">${escape(sc.label)}</td>
              <td class="${clsSign(sc.spyShockPct)}">${fmtPct(sc.spyShockPct, 0)}</td>
              <td class="${clsSign(sc.estimatedPnlUsd)}">${fmtSignedUsd(sc.estimatedPnlUsd)}</td>
              <td class="${clsSign(sc.estimatedPortfolioPct)}">${fmtPct(sc.estimatedPortfolioPct)}</td>
            </tr>`).join('')}</tbody>
          </table></div>
        </div>`
      : `<div class="risk-subcard"><div class="sub-head">Macro stress scenarios</div><p class="muted">Unavailable without overlapping SPY benchmark history.</p></div>`;

    const secondCard = corrs.length
      ? `<div class="risk-subcard">
          <div class="sub-head">Pairwise correlations</div>
          <div class="table-wrap"><table class="data-table">
            <thead><tr><th>Pair</th><th>Corr (r)</th><th>Sessions</th><th>Flag</th></tr></thead>
            <tbody>${corrs.map((c) => `<tr>
              <td><strong>${escape(c.a)} / ${escape(c.b)}</strong></td>
              <td class="${c.warning ? 'corr-warn' : ''}">${Number(c.correlation).toFixed(2)}</td>
              <td>${c.overlappingSessions}</td>
              <td>${c.warning ? '<span class="badge amber">High overlap</span>' : '<span class="muted">Diversified</span>'}</td>
            </tr>`).join('')}</tbody>
          </table></div>
        </div>`
      : `<div class="risk-subcard">
          <div class="sub-head">Holding risk attribution</div>
          <div class="table-wrap"><table class="data-table">
            <thead><tr><th>Symbol</th><th>Ann. Vol</th><th>SPY β</th><th>Comp. VaR</th></tr></thead>
            <tbody>${posRisk.map((pr) => `<tr>
              <td><strong>${escape(pr.symbol)}</strong></td>
              <td>${pr.annualizedVolPct != null ? `${pr.annualizedVolPct.toFixed(1)}%` : '<span class="muted">Excl.</span>'}</td>
              <td>${pr.betaToSpy != null ? pr.betaToSpy.toFixed(2) : '—'}</td>
              <td>${pr.componentVar95Usd != null ? fmtUsd(pr.componentVar95Usd) : '—'}</td>
            </tr>`).join('')}</tbody>
          </table></div>
        </div>`;

    const obsRange = r.oldest_bar_observed_at && r.newest_bar_observed_at
      ? `${r.oldest_bar_observed_at.slice(0, 10)} → ${r.newest_bar_observed_at.slice(0, 10)}`
      : '—';

    return `<div class="desk-section" id="risk-section">
      <div class="sub-head">Portfolio risk &amp; stress tests · <span class="status-tag ${escape(r.status)}">${escape(r.status)}</span></div>
      <p class="risk-meta-line">${r.aligned_sessions} aligned sessions · bars ${escape(obsRange)} · covered gross ${fmtUsd(r.covered_gross_usd)}</p>
      ${warnHtml}
      <div class="kpi-strip compact">
        <div class="kpi"><span class="kpi-label">1d VaR (95%)</span><strong class="kpi-val">${m.var_95_1d_usd != null ? fmtUsd(m.var_95_1d_usd) : 'Unavailable'}</strong><small>${m.var_95_1d_pct != null ? `${m.var_95_1d_pct.toFixed(2)}% eq` : '—'}${m.var_95_5d_usd != null ? ` · 5d ${fmtUsd(m.var_95_5d_usd)}` : ''}</small></div>
        <div class="kpi"><span class="kpi-label">1d CVaR / Tail</span><strong class="kpi-val">${m.cvar_95_1d_usd != null ? fmtUsd(m.cvar_95_1d_usd) : 'Unavailable'}</strong><small>${m.var_99_1d_usd != null ? `99% VaR ${fmtUsd(m.var_99_1d_usd)}` : '—'}</small></div>
        <div class="kpi"><span class="kpi-label">Ann. volatility</span><strong class="kpi-val">${m.annualized_vol_pct != null ? `${m.annualized_vol_pct.toFixed(1)}%` : 'Unavailable'}</strong><small>${m.diversification_ratio != null ? `Div ratio ${m.diversification_ratio.toFixed(2)}×` : 'Single-asset or n/a'}</small></div>
        <div class="kpi"><span class="kpi-label">SPY beta</span><strong class="kpi-val">${m.portfolio_beta_spy != null ? m.portfolio_beta_spy.toFixed(2) : 'Unavailable'}</strong><small>Net ${m.net_exposure_pct != null ? `${m.net_exposure_pct.toFixed(1)}%` : '—'} · Gross ${m.gross_exposure_pct != null ? `${m.gross_exposure_pct.toFixed(1)}%` : '—'}</small></div>
      </div>
      <div class="risk-split">${stressTable}${secondCard}</div>
    </div>`;
  }

  async function submitOrder() {
    if (!app.state.token || desk.orderBusy) return;
    const sym = String(desk.orderSymbol || '').trim().toUpperCase();
    const amt = Number(desk.orderAmount);
    if (!sym || !(amt > 0)) {
      desk.orderFeedback = { ok: false, message: 'Enter a valid ticker and positive amount.' };
      renderPaper();
      return;
    }
    desk.orderBusy = true;
    desk.orderFeedback = null;
    renderPaper();
    try {
      const payload = {
        symbol: sym,
        side: desk.orderSide,
        ...(desk.orderSizing === 'notional' ? { notional_usd: amt } : { shares: amt }),
        ...(Number(desk.orderStop) > 0 ? { stop_loss_price: Number(desk.orderStop) } : {}),
        ...(Number(desk.orderTarget) > 0 ? { take_profit_price: Number(desk.orderTarget) } : {}),
      };
      const res = await app.apiPost('/v1/trading/orders', payload);
      const ord = res.order;
      desk.orderBusy = false;
      desk.orderFeedback = {
        ok: true,
        message: `Filled ${ord.side.toUpperCase()} ${ord.filled_shares} ${ord.symbol} @ ${fmtUsd(ord.fill_price)} (slippage ${fmtUsd(ord.slippage_usd)})${ord.realized_pnl_usd != null ? ` · Realized ${fmtSignedUsd(ord.realized_pnl_usd)}` : ''}.`,
      };
      await loadPortfolio();
    } catch (err) {
      desk.orderBusy = false;
      desk.orderFeedback = { ok: false, message: err.message || 'Order rejected' };
      renderPaper();
    }
  }

  async function runDeskAction(path, body, okBuilder) {
    if (!app.state.token || desk.deskBusy) return;
    desk.deskBusy = true;
    desk.orderFeedback = null;
    renderPaper();
    try {
      const res = await app.apiPost(path, body, AbortSignal.timeout(30000));
      desk.orderFeedback = { ok: true, message: okBuilder(res) };
      desk.confirmReset = false;
      await loadPortfolio();
    } catch (err) {
      desk.orderFeedback = { ok: false, message: err.message || 'Action failed' };
    } finally {
      desk.deskBusy = false;
      renderPaper();
    }
  }

  function renderPaper() {
    const el = $('#paper-panel');
    if (!el) return;
    if (!app.state.token) {
      el.innerHTML = needTokenHtml('Paper trading desk', 'Simulated multi-stock portfolio with slippage, stop/target auto-exits, and risk circuit breakers.');
      return;
    }

    const p = desk.portfolio;
    if (!p) {
      el.innerHTML = desk.portfolioError
        ? `<div class="desk-head"><div><h1>Paper trading desk</h1></div></div><div class="desk-empty error"><p>${escape(desk.portfolioError)}</p></div>`
        : `<div class="desk-head"><div><h1>Paper trading desk</h1></div></div><div class="desk-empty"><p>Loading paper portfolio…</p></div>`;
      return;
    }

    const acc = p.account;
    const sum = p.summary;
    const positions = Array.isArray(p.positions) ? p.positions : [];
    const orders = Array.isArray(p.recent_orders) ? p.recent_orders.slice(0, 15) : [];
    const sc = p.scorecard || {};

    const haltBanner = acc.halted
      ? `<div class="halt-banner"><strong>Circuit breaker active:</strong> ${escape(acc.halt_reason || 'Risk limit breached')}<button type="button" data-desk-action="resume-halt" ${desk.deskBusy ? 'disabled' : ''}>Resume desk</button></div>`
      : '';

    const resetControls = desk.confirmReset
      ? `<span class="reset-confirm"><button type="button" class="danger-btn" data-desk-action="confirm-reset" ${desk.deskBusy ? 'disabled' : ''}>Confirm $100k reset</button><button type="button" data-desk-action="cancel-reset">Cancel</button></span>`
      : `<button type="button" data-desk-action="ask-reset" ${desk.deskBusy ? 'disabled' : ''}>Reset $100k</button>`;

    const posRows = positions.length
      ? `<div class="table-wrap"><table class="data-table">
          <thead><tr><th>Symbol</th><th>Side</th><th>Qty</th><th>Entry</th><th>Last mark</th><th>Unrealized</th><th>Stop / Target</th><th></th></tr></thead>
          <tbody>${positions.map((pos) => `<tr>
            <td><strong>${escape(pos.symbol)}</strong><small class="cell-sub">${escape(fmtStamp(pos.last_price_at))}</small></td>
            <td><span class="action-badge ${pos.side === 'long' ? 'buy' : 'short'}">${escape(pos.side)}</span></td>
            <td>${Number(pos.shares).toFixed(2)}</td>
            <td>${fmtUsd(pos.avg_entry_price)}</td>
            <td>${fmtUsd(pos.last_price)} <span class="status-tag ${escape(pos.price_status)}">${escape(pos.price_status)}</span></td>
            <td class="${clsSign(pos.unrealized_pnl_usd)}">${fmtSignedUsd(pos.unrealized_pnl_usd)}<small class="cell-sub">${fmtPct(pos.unrealized_pnl_pct)}</small></td>
            <td>${pos.stop_loss_price != null ? `$${Number(pos.stop_loss_price).toFixed(2)}` : '—'} / ${pos.take_profit_price != null ? `$${Number(pos.take_profit_price).toFixed(2)}` : '—'}</td>
            <td><button type="button" class="mini-btn danger-btn" data-close-position="${escape(pos.symbol)}" ${desk.deskBusy ? 'disabled' : ''}>Close</button></td>
          </tr>`).join('')}</tbody>
        </table></div>`
      : '<p class="muted">No open paper positions. Place an order on the ticket or run an autonomous scan.</p>';

    const orderRows = orders.length
      ? `<div class="table-wrap"><table class="data-table">
          <thead><tr><th>Time</th><th>Symbol</th><th>Side</th><th>Shares</th><th>Fill</th><th>Source</th><th>Realized P&amp;L</th></tr></thead>
          <tbody>${orders.map((o) => `<tr>
            <td>${escape(fmtStamp(o.filled_at || o.created_at))}</td>
            <td><strong>${escape(o.symbol)}</strong></td>
            <td><span class="action-badge ${o.side === 'buy' || o.side === 'cover' ? 'buy' : 'short'}">${escape(o.side)}</span></td>
            <td>${Number(o.filled_shares || 0).toFixed(2)}</td>
            <td>${fmtUsd(o.fill_price)}</td>
            <td>${escape(String(o.source || '').replace(/_/g, ' '))}</td>
            <td class="${clsSign(o.realized_pnl_usd)}">${o.realized_pnl_usd != null ? fmtSignedUsd(o.realized_pnl_usd) : '—'}</td>
          </tr>`).join('')}</tbody>
        </table></div>`
      : '<p class="muted">No paper orders executed yet.</p>';

    const scorecardHtml = ['1d', '5d', '20d'].map((h) => {
      const s = sc[h] || { total: 0, settled: 0, hit_rate_pct: null, avg_brier: null };
      return `<div class="score-tile">
        <span>${h.toUpperCase()} horizon</span>
        <strong>${s.hit_rate_pct != null ? `${s.hit_rate_pct.toFixed(1)}% hit` : 'Warming up'}</strong>
        <small>${s.settled}/${s.total} settled${s.avg_brier != null ? ` · Brier ${s.avg_brier.toFixed(4)}` : ''}</small>
      </div>`;
    }).join('');

    const feedbackHtml = desk.orderFeedback
      ? `<div class="desk-feedback ${desk.orderFeedback.ok ? 'ok' : 'error'}" role="status">${escape(desk.orderFeedback.message)}</div>`
      : '';

    el.innerHTML = `<div class="desk-head">
        <div><h1>Paper trading desk</h1><p class="desk-sub">Simulated execution with volatility-scaled slippage, stop/target automation, and drawdown guardrails.</p></div>
        <div class="desk-controls">
          <button type="button" class="primary" data-desk-action="run-auto" ${desk.deskBusy ? 'disabled' : ''}>${desk.deskBusy ? 'Running…' : 'Scan & auto-trade'}</button>
          <button type="button" data-desk-action="mark-settle" ${desk.deskBusy ? 'disabled' : ''}>Mark &amp; settle</button>
          <button type="button" class="${acc.auto_trade_enabled ? 'selected-pill' : ''}" data-desk-action="toggle-auto" ${desk.deskBusy ? 'disabled' : ''}>Auto-trade: ${acc.auto_trade_enabled ? 'On' : 'Off'}</button>
          ${resetControls}
        </div>
      </div>
      ${haltBanner}
      ${feedbackHtml}
      <div class="kpi-strip">
        <div class="kpi"><span class="kpi-label">Paper equity</span><strong class="kpi-val">${fmtUsd(sum.equity_usd)}</strong><small class="${clsSign(sum.total_return_pct)}">${fmtPct(sum.total_return_pct)} total</small></div>
        <div class="kpi"><span class="kpi-label">Cash available</span><strong class="kpi-val">${fmtUsd(sum.cash_usd)}</strong><small>Exposure ${sum.gross_exposure_pct.toFixed(1)}%</small></div>
        <div class="kpi"><span class="kpi-label">Unrealized P&amp;L</span><strong class="kpi-val ${clsSign(sum.unrealized_pnl_usd)}">${fmtSignedUsd(sum.unrealized_pnl_usd)}</strong><small>${sum.open_positions} open</small></div>
        <div class="kpi"><span class="kpi-label">Realized P&amp;L</span><strong class="kpi-val ${clsSign(sum.realized_pnl_usd)}">${fmtSignedUsd(sum.realized_pnl_usd)}</strong><small>${sum.closed_trades} closed · ${sum.win_rate_pct != null ? `${sum.win_rate_pct.toFixed(0)}% win` : 'no closes'}</small></div>
      </div>
      <div class="paper-grid">
        <div class="paper-main">
          <div class="chart-box">
            <div class="chart-header"><span>Portfolio equity curve</span><span>Max pos ${Math.round(acc.max_position_pct * 100)}% · Slip ${acc.slippage_bps} bps</span></div>
            ${portfolioCurveSvg(p.equity_curve, acc.starting_cash_usd)}
          </div>
          <div class="sub-head">Open positions (${positions.length})</div>
          ${posRows}
          ${renderRiskSection()}
          <div class="sub-head">Prediction scorecard</div>
          <div class="scorecard-grid">${scorecardHtml}</div>
          <div class="sub-head">Recent orders (${orders.length})</div>
          ${orderRows}
        </div>
        <div class="order-ticket" role="region" aria-label="Paper order ticket">
          <h2>Order ticket</h2>
          <p class="desk-sub">Paper-only simulation. Enforces ${Math.round(acc.max_position_pct * 100)}% position and ${Math.round(acc.max_gross_exposure * 100)}% gross caps.</p>
          <form id="paper-order-form">
            <label>Symbol<input id="ord-symbol" type="text" value="${escape(desk.orderSymbol)}" required maxlength="10" placeholder="NVDA"></label>
            <div class="side-tabs">
              ${['buy', 'sell', 'short', 'cover'].map((side) => `<button type="button" class="side-btn ${side} ${desk.orderSide === side ? 'selected' : ''}" data-order-side="${side}">${side}</button>`).join('')}
            </div>
            <div class="sizing-row">
              <select id="ord-sizing" aria-label="Sizing mode">
                <option value="notional" ${desk.orderSizing === 'notional' ? 'selected' : ''}>USD ($)</option>
                <option value="shares" ${desk.orderSizing === 'shares' ? 'selected' : ''}>Shares</option>
              </select>
              <input id="ord-amount" type="number" min="0.01" step="any" value="${escape(desk.orderAmount)}" required aria-label="Order amount">
            </div>
            <div class="risk-inputs">
              <label>Stop-loss $<input id="ord-stop" type="number" min="0" step="0.01" value="${escape(desk.orderStop)}" placeholder="Optional"></label>
              <label>Take-profit $<input id="ord-target" type="number" min="0" step="0.01" value="${escape(desk.orderTarget)}" placeholder="Optional"></label>
            </div>
            <button type="submit" class="primary full-btn" ${desk.orderBusy ? 'disabled' : ''}>${desk.orderBusy ? 'Submitting…' : `Submit paper ${desk.orderSide}`}</button>
          </form>
          <details class="diagnostics-drawer risk-settings-drawer">
            <summary>Risk guardrails &amp; slippage</summary>
            <form id="desk-settings-form">
              <div class="risk-settings-grid">
                <label>Max pos %<input id="set-max-pos" type="number" min="1" max="50" step="1" value="${Math.round(acc.max_position_pct * 100)}"></label>
                <label>Max gross %<input id="set-max-gross" type="number" min="10" max="150" step="5" value="${Math.round(acc.max_gross_exposure * 100)}"></label>
                <label>Slip bps<input id="set-slip-bps" type="number" min="0" max="100" step="1" value="${Math.round(acc.slippage_bps)}"></label>
              </div>
              <button type="submit" class="full-btn" ${desk.deskBusy ? 'disabled' : ''}>Save guardrails</button>
            </form>
          </details>
        </div>
      </div>`;
  }

  // -------------------------------------------------------------------------
  // Event Delegation
  // -------------------------------------------------------------------------

  $('#mode-tabs')?.addEventListener('click', (event) => {
    const btn = event.target.closest('[data-mode]');
    if (btn) setMode(btn.dataset.mode);
  });

  document.addEventListener('click', (event) => {
    const actionBtn = event.target.closest('[data-desk-action]');
    if (actionBtn) {
      const act = actionBtn.dataset.deskAction;
      if (act === 'open-connect') app.openConnect();
      else if (act === 'refresh-pulse') loadPulse();
      else if (act === 'refresh-predict') loadPredictions();
      else if (act === 'run-auto') {
        runDeskAction('/v1/trading/run', { horizon: desk.horizon, auto_trade: true }, (r) => `Scanned ${r.scanned} stocks · ${r.executed_orders?.length ?? 0} auto orders · ${r.mark_and_settle?.settled_predictions?.length ?? 0} settled.`);
      } else if (act === 'mark-settle') {
        runDeskAction('/v1/trading/mark', {}, (r) => `Marked positions · ${r.triggered_exits?.length ?? 0} auto exits · ${r.settled_predictions?.length ?? 0} predictions settled.`);
      } else if (act === 'toggle-auto') {
        const next = !desk.portfolio?.account?.auto_trade_enabled;
        runDeskAction('/v1/trading/settings', { auto_trade_enabled: next }, () => `Autonomous trading turned ${next ? 'on' : 'off'}.`);
      } else if (act === 'resume-halt') {
        runDeskAction('/v1/trading/settings', { halted: false }, () => 'Circuit breaker cleared; desk resumed.');
      } else if (act === 'ask-reset') {
        desk.confirmReset = true;
        renderPaper();
      } else if (act === 'cancel-reset') {
        desk.confirmReset = false;
        renderPaper();
      } else if (act === 'confirm-reset') {
        runDeskAction('/v1/trading/reset', { starting_cash_usd: 100000 }, () => 'Paper account reset to $100,000.00.');
      }
      return;
    }

    const pulseSym = event.target.closest('[data-pulse-symbol]');
    if (pulseSym) {
      desk.pulseSymbol = pulseSym.dataset.pulseSymbol;
      loadPulse();
      return;
    }

    const esSym = event.target.closest('[data-es-symbol]');
    if (esSym) {
      desk.eventStudySymbol = esSym.dataset.esSymbol;
      loadEventStudy();
      return;
    }

    const esDays = event.target.closest('[data-es-days]');
    if (esDays) {
      desk.eventStudyDays = Number(esDays.dataset.esDays) || 120;
      loadEventStudy();
      return;
    }

    const jumpPredict = event.target.closest('[data-jump-predict]');
    if (jumpPredict) {
      openPredictFor(jumpPredict.dataset.jumpPredict);
      return;
    }

    const predH = event.target.closest('[data-pred-horizon]');
    if (predH) {
      desk.horizon = predH.dataset.predHorizon;
      desk.btHorizon = desk.horizon;
      loadPredictions();
      return;
    }

    const qSym = event.target.closest('[data-quant-symbol]');
    if (qSym) {
      desk.quantSymbol = qSym.dataset.quantSymbol;
      loadPredictions();
      return;
    }

    const prefill = event.target.closest('[data-prefill-trade]');
    if (prefill) {
      event.stopPropagation();
      desk.orderSymbol = prefill.dataset.prefillTrade || 'NVDA';
      desk.orderSide = prefill.dataset.prefillSide || 'buy';
      desk.orderStop = prefill.dataset.prefillStop || '';
      desk.orderTarget = prefill.dataset.prefillTarget || '';
      setMode('paper');
      return;
    }

    const btModeBtn = event.target.closest('[data-bt-mode]');
    if (btModeBtn) {
      desk.btMode = btModeBtn.dataset.btMode === 'basket' ? 'basket' : 'single';
      renderPredict();
      return;
    }

    const runBtSym = event.target.closest('[data-run-bt-symbol]');
    if (runBtSym) {
      desk.btMode = 'single';
      desk.btSymbol = runBtSym.dataset.runBtSymbol;
      desk.btHorizon = desk.horizon;
      runBacktest();
      $('#backtest-section')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }

    const selSig = event.target.closest('[data-select-signal]');
    if (selSig) {
      const found = desk.signals?.signals?.find((s) => s.symbol === selSig.dataset.selectSignal);
      if (found) {
        desk.selectedSignal = found;
        desk.btSymbol = found.symbol;
        renderPredict();
      }
      return;
    }

    const sideBtn = event.target.closest('[data-order-side]');
    if (sideBtn) {
      desk.orderSide = sideBtn.dataset.orderSide;
      renderPaper();
      return;
    }

    const closePos = event.target.closest('[data-close-position]');
    if (closePos) {
      const sym = closePos.dataset.closePosition;
      runDeskAction(`/v1/trading/positions/${encodeURIComponent(sym)}/close`, { reason: 'Closed from web desk' }, (r) => `Closed ${sym} @ ${fmtUsd(r.order.fill_price)} (Realized ${fmtSignedUsd(r.order.realized_pnl_usd)}).`);
    }
  });

  document.addEventListener('input', (event) => {
    const id = event.target?.id;
    if (id === 'custom-symbol-input') desk.customSymbol = event.target.value;
    else if (id === 'bt-symbol') desk.btSymbol = event.target.value;
    else if (id === 'bt-basket') desk.btBasket = event.target.value;
    else if (id === 'bt-slippage') desk.btSlippage = event.target.value;
    else if (id === 'ord-symbol') desk.orderSymbol = event.target.value;
    else if (id === 'ord-amount') desk.orderAmount = event.target.value;
    else if (id === 'ord-stop') desk.orderStop = event.target.value;
    else if (id === 'ord-target') desk.orderTarget = event.target.value;
  });

  document.addEventListener('change', (event) => {
    const id = event.target?.id;
    if (id === 'bt-horizon') desk.btHorizon = event.target.value;
    else if (id === 'bt-short') desk.btAllowShort = event.target.checked;
    else if (id === 'ord-sizing') desk.orderSizing = event.target.value;
  });

  document.addEventListener('submit', (event) => {
    if (event.target?.id === 'custom-predict-form') {
      event.preventDefault();
      predictCustomSymbol($('#custom-symbol-input')?.value);
    } else if (event.target?.id === 'backtest-form') {
      event.preventDefault();
      if (desk.btMode === 'basket') desk.btBasket = ($('#bt-basket')?.value || desk.btBasket).trim().toUpperCase();
      else desk.btSymbol = ($('#bt-symbol')?.value || 'SPY').trim().toUpperCase();
      desk.btHorizon = $('#bt-horizon')?.value || '5d';
      desk.btSlippage = Number($('#bt-slippage')?.value ?? 5);
      desk.btAllowShort = Boolean($('#bt-short')?.checked);
      runBacktest();
    } else if (event.target?.id === 'paper-order-form') {
      event.preventDefault();
      desk.orderSymbol = ($('#ord-symbol')?.value || '').trim().toUpperCase();
      desk.orderSizing = $('#ord-sizing')?.value || 'notional';
      desk.orderAmount = $('#ord-amount')?.value || '';
      desk.orderStop = $('#ord-stop')?.value || '';
      desk.orderTarget = $('#ord-target')?.value || '';
      submitOrder();
    } else if (event.target?.id === 'desk-settings-form') {
      event.preventDefault();
      const maxPos = Number($('#set-max-pos')?.value);
      const maxGross = Number($('#set-max-gross')?.value);
      const slipBps = Number($('#set-slip-bps')?.value);
      if (!(maxPos >= 1 && maxPos <= 50) || !(maxGross >= 10 && maxGross <= 150) || !(slipBps >= 0 && slipBps <= 100)) {
        desk.orderFeedback = { ok: false, message: 'Enter valid limits (pos 1–50%, gross 10–150%, slip 0–100 bps).' };
        renderPaper();
        return;
      }
      runDeskAction('/v1/trading/settings', {
        max_position_pct: maxPos / 100,
        max_gross_exposure: maxGross / 100,
        slippage_bps: slipBps,
      }, (r) => `Guardrails updated: max pos ${Math.round(r.account.max_position_pct * 100)}% · gross ${Math.round(r.account.max_gross_exposure * 100)}% · slip ${r.account.slippage_bps} bps.`);
    }
  });

  function openPredictFor(symbol) {
    const sym = String(symbol || '').trim().toUpperCase();
    if (!sym) return;
    desk.customSymbol = sym;
    desk.btSymbol = sym;
    setMode('predict');
    if (app.state.token) loadPredictions(sym);
  }

  window.NewswireTerminal = {
    mode: () => desk.mode,
    setMode,
    openPredictFor,
    onConnect() {
      if (desk.mode === 'pulse') loadPulse();
      else if (desk.mode === 'predict') loadPredictions();
      else if (desk.mode === 'paper') loadPortfolio();
    },
    onTzChange() {
      if (desk.mode === 'pulse') renderPulse();
      else if (desk.mode === 'predict') renderPredict();
      else if (desk.mode === 'paper') renderPaper();
    },
  };
})();
