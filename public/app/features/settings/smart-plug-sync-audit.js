const AUDIT_API = '/api/smart-plug-sync/audit';

const EVENT_LABELS = Object.freeze({
  plug_registered: 'Plug registered',
  plug_removed: 'Plug removed',
  binding_created: 'Schedule linked',
  binding_baseline_updated: 'Saved schedule updated',
  binding_stop_requested: 'Stop sync requested',
  binding_stop_deferred: 'Stop pending (offline)',
  binding_stop_verified: 'Stop verified (relay Off)',
  binding_released_locally: 'Link released without relay verification',
  steady_output_requested: 'Permanent relay change requested',
  steady_output_verified: 'Permanent relay verified',
  schedule_cutover_started: 'Schedule cutover started',
  schedule_cutover_completed: 'Schedule cutover verified',
  schedule_reconciled: 'Schedule relay reconciled',
  schedule_edge_deferred: 'Deferred near schedule edge',
  trigger_activated: 'Sensor trigger activated',
  trigger_released: 'Sensor trigger ended',
  trigger_inhibited: 'Sensor trigger inhibited',
  override_started: 'Manual override requested',
  override_applied: 'Manual override active on plug',
  override_refused: 'Manual override refused',
  override_cancelled: 'Manual override cancelled',
  override_expired: 'Manual override expired',
  power_fault_detected: 'Plug electrical fault detected',
  power_fault_cleared: 'Plug electrical fault cleared',
  relay_anomaly_detected: 'Relay anomaly detected',
  plug_probe_completed: 'Plug health check',
  plug_unreachable: 'Plug unreachable',
  plug_recovered: 'Plug connection recovered',
  plug_auth_fault: 'Plug authentication fault',
  plug_identity_fault: 'Plug identity or host-policy fault',
  plug_config_fault: 'Plug configuration or job conflict',
  attention_entered: 'Entered Needs attention',
  attention_cleared: 'Cleared Needs attention',
  journal_in_flight_quarantined: 'Uncertain device write quarantined'
});

const SEVERITY_LABELS = Object.freeze({
  info: 'Info',
  warn: 'Warning',
  error: 'Error',
  critical: 'Critical'
});

function eventLabel(event) {
  if (event.event === 'binding_stop_verified' && event.details?.verifiedOutput !== false) {
    return EVENT_LABELS.binding_released_locally;
  }
  if (event.outcome !== 'ok') {
    if (event.event === 'plug_registered') return 'Plug registration failed';
    if (event.event === 'plug_removed') return event.outcome === 'refused' ? 'Plug removal refused' : 'Plug removal failed';
  }
  return EVENT_LABELS[event.event] || event.event;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function formatEventTime(iso) {
  try {
    return new Intl.DateTimeFormat(undefined, {
      month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit'
    }).format(new Date(iso));
  } catch {
    return iso || '';
  }
}

function summarizeDetails(event) {
  const parts = [];
  if (event.plugName) parts.push(event.plugName);
  if (event.terrariumId && event.target) parts.push(`${event.terrariumId} · ${event.target}`);
  else if (event.terrariumId) parts.push(event.terrariumId);
  if (event.reason) parts.push(`reason: ${event.reason}`);
  const d = event.details || {};
  if (Array.isArray(d.faults) && d.faults.length) parts.push(`faults: ${d.faults.join(', ')}`);
  if (typeof d.output === 'boolean') parts.push(`relay ${d.output ? 'On' : 'Off'}`);
  if (typeof d.durationSec === 'number') parts.push(`${d.durationSec}s`);
  if (typeof d.hardwareToggleAfterSec === 'number') parts.push(`toggle_after ${d.hardwareToggleAfterSec}s`);
  if (typeof d.toggleAfterSec === 'number') parts.push(`toggle_after ${d.toggleAfterSec}s`);
  if (d.metric && typeof d.threshold === 'number') {
    const val = typeof d.observedValue === 'number' ? ` (read ${d.observedValue})` : '';
    parts.push(`${d.metric} ${d.direction || ''} ${d.threshold}${val}`.trim());
  }
  if (typeof d.apowerW === 'number') parts.push(`${d.apowerW.toFixed(1)} W`);
  if (typeof d.repeatCount === 'number' && d.repeatCount > 0) parts.push(`${d.repeatCount} repeated`);
  if (event.actor?.type === 'owner') parts.push('Owner');
  return parts.join(' · ');
}

function queryParams(state, before = null) {
  const params = new URLSearchParams({ limit: '50' });
  if (state.severity === 'faults') params.set('faultsOnly', '1');
  else if (state.severity) params.set('severity', state.severity);
  if (state.category) params.set('category', state.category);
  if (state.plugId) params.set('plugId', state.plugId);
  if (before) params.set('before', before);
  return params;
}

export function createSmartPlugAuditController({ doc, win, ctx, getPlugs }) {
  const detailsEl = doc.getElementById('smart-plug-audit-details');
  if (!detailsEl) return null;
  const el = {
    details: detailsEl,
    summary: doc.getElementById('smart-plug-audit-summary'),
    warning: doc.getElementById('smart-plug-audit-warning'),
    severity: doc.getElementById('smart-plug-audit-severity'),
    category: doc.getElementById('smart-plug-audit-category'),
    plug: doc.getElementById('smart-plug-audit-plug'),
    refresh: doc.getElementById('smart-plug-audit-refresh'),
    downloadSanitized: doc.getElementById('smart-plug-audit-download-sanitized'),
    downloadLocal: doc.getElementById('smart-plug-audit-download-local'),
    status: doc.getElementById('smart-plug-audit-status'),
    list: doc.getElementById('smart-plug-audit-list'),
    empty: doc.getElementById('smart-plug-audit-empty'),
    more: doc.getElementById('smart-plug-audit-more')
  };
  const state = {
    severity: '', category: '', plugId: '',
    events: [], hasMore: false, nextCursor: null,
    summary24h: null, storage: null, unparseableLines: 0,
    loading: false, error: '', controller: null
  };

  function syncPlugFilter() {
    if (!el.plug) return;
    const plugs = getPlugs() || [];
    const key = plugs.map(p => `${p.id}:${p.name}`).join('|');
    if (el.plug.dataset.plugKey === key) return;
    const prev = state.plugId;
    el.plug.replaceChildren(
      Object.assign(doc.createElement('option'), { value: '', textContent: 'All plugs' }),
      ...plugs.map(p => Object.assign(doc.createElement('option'), { value: p.id, textContent: p.name }))
    );
    el.plug.value = plugs.some(p => p.id === prev) ? prev : '';
    state.plugId = el.plug.value;
    el.plug.dataset.plugKey = key;
  }

  function updateDownloadLinks() {
    const baseParams = queryParams(state);
    baseParams.delete('limit');
    if (el.downloadSanitized) {
      const p = new URLSearchParams(baseParams);
      p.set('mode', 'sanitized');
      el.downloadSanitized.href = `${AUDIT_API}/download?${p.toString()}`;
    }
    if (el.downloadLocal) {
      const p = new URLSearchParams(baseParams);
      p.set('mode', 'local');
      el.downloadLocal.href = `${AUDIT_API}/download?${p.toString()}`;
    }
  }

  function paint() {
    syncPlugFilter();
    updateDownloadLinks();
    if (el.refresh) el.refresh.setAttribute('aria-disabled', String(state.loading));
    if (el.status) {
      el.status.textContent = state.loading ? 'Loading operational log…' : state.error;
      el.status.dataset.state = state.error ? 'notice' : 'ready';
    }
    if (el.summary) {
      if (state.summary24h && state.storage) {
        const used = (state.storage.activeBytes || 0) + (state.storage.rotatedBytes || 0);
        const cap = state.storage.maxTotalBytes || 4 * 1024 * 1024;
        el.summary.textContent = `24h: ${state.summary24h.faults || 0} fault${state.summary24h.faults === 1 ? '' : 's'} · ${state.summary24h.overrides || 0} override${state.summary24h.overrides === 1 ? '' : 's'} · ${state.summary24h.triggerRuns || 0} trigger run${state.summary24h.triggerRuns === 1 ? '' : 's'} · Storage ${formatBytes(used)} / ${formatBytes(cap)}`;
        el.summary.hidden = false;
      } else {
        el.summary.hidden = true;
      }
    }
    if (el.warning) {
      const warnings = [];
      if (state.storage?.writeErrorCount > 0) {
        warnings.push(`Operational audit log had ${state.storage.writeErrorCount} write failure(s); check server storage.`);
      }
      if (state.unparseableLines > 0) {
        warnings.push(`${state.unparseableLines} incomplete log line(s) preserved on disk and skipped.`);
      }
      el.warning.textContent = warnings.join(' ');
      el.warning.hidden = warnings.length === 0;
    }
    if (el.list && el.empty) {
      el.empty.hidden = state.loading || Boolean(state.error) || state.events.length > 0;
      el.list.hidden = state.events.length === 0;
      el.list.replaceChildren(...state.events.map(ev => {
        const li = doc.createElement('li');
        li.className = 'smart-plug-audit-item';
        li.dataset.severity = ev.severity;
        const head = Object.assign(doc.createElement('div'), { className: 'smart-plug-audit-head' });
        const sev = Object.assign(doc.createElement('strong'), {
          className: 'smart-plug-audit-sev',
          textContent: SEVERITY_LABELS[ev.severity] || ev.severity
        });
        const label = Object.assign(doc.createElement('span'), {
          className: 'smart-plug-audit-event',
          textContent: eventLabel(ev)
        });
        const ts = Object.assign(doc.createElement('time'), {
          className: 'smart-plug-audit-time',
          dateTime: ev.ts,
          textContent: formatEventTime(ev.ts)
        });
        head.append(sev, label, ts);
        const detailText = summarizeDetails(ev);
        li.append(head);
        if (detailText) {
          li.append(Object.assign(doc.createElement('p'), { className: 'smart-plug-audit-detail', textContent: detailText }));
        }
        return li;
      }));
    }
    if (el.more) {
      if (!state.hasMore && doc.activeElement === el.more) el.refresh?.focus({ preventScroll: true });
      el.more.hidden = !state.hasMore;
      el.more.setAttribute('aria-disabled', String(state.loading));
    }
  }

  async function load({ append = false } = {}) {
    state.controller?.abort();
    const controller = new AbortController();
    state.controller = controller;
    state.loading = true;
    state.error = '';
    paint();
    try {
      const params = queryParams(state, append ? state.nextCursor : null);
      const fetchImpl = ctx.deps?.fetch || win.fetch.bind(win);
      const res = await fetchImpl(`${AUDIT_API}?${params.toString()}`, { method: 'GET', cache: 'no-store', signal: controller.signal });
      if (state.controller !== controller) return;
      if (!res?.ok) throw new Error('Audit load failed');
      const data = await res.json();
      if (state.controller !== controller) return;
      const incoming = Array.isArray(data?.events) ? data.events : [];
      state.events = append ? [...state.events, ...incoming] : incoming;
      state.hasMore = Boolean(data?.hasMore);
      state.nextCursor = typeof data?.nextCursor === 'string' ? data.nextCursor : null;
      state.summary24h = data?.summary24h || null;
      state.storage = data?.storage || null;
      state.unparseableLines = Number(data?.unparseableLines) || 0;
    } catch (err) {
      if (state.controller !== controller || err?.name === 'AbortError') return;
      state.error = 'Couldn’t load the operational audit log. Refresh to retry.';
    } finally {
      if (state.controller === controller) {
        state.controller = null;
        state.loading = false;
        paint();
      }
    }
  }

  function reset() {
    state.controller?.abort();
    state.controller = null;
    state.events = [];
    state.hasMore = false;
    state.nextCursor = null;
    state.summary24h = null;
    state.storage = null;
    state.unparseableLines = 0;
    state.loading = false;
    state.error = '';
    if (el.details) el.details.open = false;
    paint();
  }

  function openForPlug(plugId) {
    syncPlugFilter();
    state.severity = 'faults';
    state.category = '';
    state.plugId = plugId || '';
    if (el.severity) el.severity.value = 'faults';
    if (el.category) el.category.value = '';
    if (el.plug) el.plug.value = state.plugId;
    el.details.open = true;
    el.details.querySelector('summary')?.focus({ preventScroll: false });
    void load({ append: false });
  }

  function bind(signal) {
    const on = (node, type, fn) => node?.addEventListener(type, fn, { signal });
    on(el.details, 'toggle', () => { if (el.details.open) void load({ append: false }); });
    on(el.severity, 'change', () => { state.severity = el.severity.value; void load({ append: false }); });
    on(el.category, 'change', () => { state.category = el.category.value; void load({ append: false }); });
    on(el.plug, 'change', () => { state.plugId = el.plug.value; void load({ append: false }); });
    on(el.refresh, 'click', () => { if (!state.loading) void load({ append: false }); });
    on(el.more, 'click', () => { if (!state.loading && state.hasMore) void load({ append: true }); });
  }

  return { bind, load, paint, reset, openForPlug };
}
