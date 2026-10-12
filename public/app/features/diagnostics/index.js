import { registerUnloadGuard } from '../../core/unload-guard.js';

let ctx;
let activeReportContext = null;

registerUnloadGuard('data-report', () => Boolean((activeReportContext || ctx)?.state?.dataReportGenerating));

export function init(context) { ctx = context; }

// A Data Report request must always settle. While it is in flight this module holds an
// unconditional beforeunload guard and a 400ms progress poll; if the request never settles, that
// finally block never runs, so the guard and poll leak for the life of the page — the user is
// then prompted to confirm every refresh, with no unsaved work, while the browser's loading
// indicator never stops. The server also bounds its own work, so this is the client-side net.
const REPORT_TIMEOUT_MS = 20 * 60 * 1000;

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

async function downloadDiagnosticsBundle() {
  const button = document.getElementById('btn-download-diagnostics');
  button.disabled = true;
  try {
    const feedbackNote = document.getElementById('diagnostics-feedback-note')?.value || '';
    const response = await fetch('/api/diagnostics/bundle', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ feedbackNote })
    });
    if (!response.ok) throw new Error('Failed to create diagnostics bundle.');
    downloadBlob(await response.blob(), 'terrarium-tracker-diagnostics.zip');
    ctx.actions.showToast('Diagnostics bundle downloaded. Nothing was uploaded automatically.', 'success');
  } catch (error) {
    ctx.actions.showToast(error.message, 'error');
  } finally { button.disabled = false; }
}

export const REPORT_SECTION_KEYS = [
  'targets', 'schedules', 'residents', 'profiles', 'notes',
  'weights', 'lengths', 'sensors', 'plants', 'cleanup_crew', 'substrate'
];

function buildDataReportQueryParams(reportId, options = {}) {
  const params = new URLSearchParams();
  params.set('reportId', reportId);
  if (options.startDate && options.endDate) {
    params.set('startDate', options.startDate);
    params.set('endDate', options.endDate);
  } else if (options.timeframe) {
    params.set('timeframe', options.timeframe);
  }
  if (options.baseline !== undefined) params.set('baseline', String(options.baseline));
  if (options.logs !== undefined) params.set('logs', String(options.logs));
  if (options.telemetry !== undefined) params.set('telemetry', String(options.telemetry));
  for (const key of REPORT_SECTION_KEYS) {
    if (options[key] !== undefined) {
      params.set(key, String(options[key]));
    }
  }
  return params;
}

function resolveDataReportFilename(terrariumName, options = {}, data = {}) {
  const filename = (terrariumName || 'enclosure').toLowerCase().replace(/[^a-z0-9]+/g, '-');
  let rangeSuffix = '';
  if (options.startDate && options.endDate) {
    rangeSuffix = `-${options.startDate}-to-${options.endDate}`;
  } else if (data.period?.startDate && data.period?.endDate && options.timeframe === 'custom') {
    rangeSuffix = `-${data.period.startDate}-to-${data.period.endDate}`;
  } else {
    const tf = options.timeframe || data.period?.timeframe;
    if (tf) {
      rangeSuffix = `-${tf}${/^\d+$/.test(String(tf)) ? 'd' : ''}`;
    }
  }
  return `${filename}-data-report${rangeSuffix}.md`;
}

export async function fetchAndDownloadDataReport(context, options = {}) {
  const effectiveCtx = context || ctx;
  const {
    terrariumId,
    terrariumName,
    button,
    shouldAbort
  } = options;

  const doc = effectiveCtx.deps?.document || (typeof document !== 'undefined' ? document : null);
  const isOverview = button?.id === 'btn-download-overview-report';
  const prefix = isOverview ? 'overview-report' : 'data-report';
  const container = doc?.getElementById(`${prefix}-progress-container`);
  const pctEl = doc?.getElementById(`${prefix}-progress-pct`) || doc?.getElementById(`${prefix}-progress-step`);
  const descEl = doc?.getElementById(`${prefix}-progress-desc`);
  const fillEl = doc?.getElementById(`${prefix}-progress-fill`);
  const elapsedEl = doc?.getElementById(`${prefix}-progress-elapsed`);

  const startTime = Date.now();
  const formatElapsed = ms => {
    const s = Math.floor(ms / 1000);
    if (s < 60) return `${s}s elapsed`;
    const m = Math.floor(s / 60);
    return `${m}m ${s % 60}s elapsed`;
  };

  activeReportContext = effectiveCtx;
  const repState = effectiveCtx.state || (effectiveCtx.state = {});
  repState.dataReportGenerating = true;

  const reportId = Math.random().toString(36).slice(2) + Date.now().toString(36);

  if (button) {
    button.disabled = true;
    button.textContent = 'Generating…';
  }
  if (container) {
    container.hidden = false;
    if (pctEl) pctEl.textContent = '5%';
    if (descEl) descEl.textContent = 'Preparing report parameters…';
    if (fillEl) fillEl.style.width = '5%';
    if (elapsedEl) elapsedEl.textContent = '0s elapsed';
  }

  let pollInterval = null;
  const fetchFn = effectiveCtx.deps?.fetch || fetch;

  let reportController = null;
  try { reportController = typeof AbortController === 'function' ? new AbortController() : null; } catch (_) { reportController = null; }
  let deadlineTimer = null;
  const deadline = new Promise((_, reject) => {
    deadlineTimer = setTimeout(() => {
      reportController?.abort();
      reject(new Error(`Data Report generation timed out after ${Math.round(REPORT_TIMEOUT_MS / 60000)} minutes. Nothing was downloaded; try a shorter timeframe.`));
    }, REPORT_TIMEOUT_MS);
  });

  if (container) {
    pollInterval = setInterval(async () => {
      const elapsedMs = Date.now() - startTime;
      if (elapsedEl) elapsedEl.textContent = formatElapsed(elapsedMs);
      try {
        const progressUrl = effectiveCtx.deps?.apiPathForTerrarium
          ? effectiveCtx.deps.apiPathForTerrarium(`/api/data-report/progress?reportId=${reportId}`, terrariumId)
          : `/api/data-report/progress?reportId=${reportId}&terrarium=${encodeURIComponent(terrariumId || '')}`;
        const pRes = await fetchFn(progressUrl);
        if (pRes.ok) {
          const pData = await pRes.json();
          if (pData.status === 'generating') {
            if (typeof pData.pct === 'number') {
              const displayPct = `${Math.min(95, pData.pct)}%`;
              if (pctEl) pctEl.textContent = displayPct;
              if (fillEl) fillEl.style.width = displayPct;
            }
            if (descEl && pData.action) descEl.textContent = pData.action;
          }
        }
      } catch (_) {}
    }, 400);
  }

  try {
    const params = buildDataReportQueryParams(reportId, options);
    const apiPath = effectiveCtx.deps?.apiPathForTerrarium
      ? effectiveCtx.deps.apiPathForTerrarium(`/api/context-dump?${params}`, terrariumId)
      : `/api/context-dump?${params}&terrarium=${encodeURIComponent(terrariumId || '')}`;
    const response = await Promise.race([
      reportController ? fetchFn(apiPath, { signal: reportController.signal }) : fetchFn(apiPath),
      deadline
    ]);
    if (!response.ok) {
      const err = await response.json().catch(() => ({}));
      throw new Error(err.error || 'Failed to generate Data Report.');
    }
    const data = await response.json();
    if (shouldAbort && shouldAbort()) return false;
    if (typeof data.markdown !== 'string' || !data.markdown) throw new Error('No Markdown content received.');
    if (pctEl) pctEl.textContent = '100%';
    if (descEl) descEl.textContent = 'Complete!';
    if (fillEl) fillEl.style.width = '100%';
    if (elapsedEl) elapsedEl.textContent = formatElapsed(Date.now() - startTime);

    const downloadName = resolveDataReportFilename(terrariumName, options, data);
    downloadBlob(new Blob([data.markdown], { type: 'text/markdown;charset=utf-8' }), downloadName);
    effectiveCtx.actions.showToast('Data Report downloaded.', 'success');
    return true;
  } catch (error) {
    effectiveCtx.actions.showToast(error.message, 'error');
    return false;
  } finally {
    if (deadlineTimer) clearTimeout(deadlineTimer);
    if (effectiveCtx.state) {
      effectiveCtx.state.dataReportGenerating = false;
    }
    if (activeReportContext === effectiveCtx) {
      activeReportContext = null;
    }
    if (pollInterval) clearInterval(pollInterval);
    if (container) {
      setTimeout(() => { container.hidden = true; }, 1000);
    }
    if (button) {
      button.disabled = false;
      button.textContent = '⬇️ Download Data Report (.md)';
    }
  }
}

export function loadReportSectionPreferences(terrariumId) {
  if (!terrariumId) return null;
  try {
    const raw = localStorage.getItem(`gaia:data-report-sections:${terrariumId}`);
    return raw ? JSON.parse(raw) : null;
  } catch (_) {
    return null;
  }
}

export function saveReportSectionPreferences(terrariumId, preferences) {
  if (!terrariumId || !preferences) return;
  try {
    localStorage.setItem(`gaia:data-report-sections:${terrariumId}`, JSON.stringify(preferences));
  } catch (_) {}
}

export async function downloadDataReport() {
  const button = document.getElementById('btn-download-llm-context');
  const request = ctx.deps?.captureRequestContext ? ctx.deps.captureRequestContext(['terrarium']) : {};
  const terrariumId = request.terrarium || ctx.deps?.getActiveTerrarium?.()?.id;
  const name = ctx.deps?.getActiveTerrarium?.()?.name || 'enclosure';
  const timeframeSelect = document.getElementById('llm-timeframe');
  const timeframeValue = timeframeSelect?.value || '30';

  let startDate;
  let endDate;
  let timeframe;

  if (timeframeValue === 'custom') {
    const startInput = document.getElementById('data-report-start-date');
    const endInput = document.getElementById('data-report-end-date');
    startDate = startInput?.value?.trim();
    endDate = endInput?.value?.trim();
    if (!startDate || !endDate || startDate > endDate) {
      ctx.actions.showToast('Choose a valid start and end date for the report (up to 366 days).', 'error');
      return;
    }
  } else {
    timeframe = timeframeValue;
  }

  const reportOpts = {
    terrariumId,
    terrariumName: name,
    timeframe,
    startDate,
    endDate,
    button,
    shouldAbort: () => ctx.deps?.requestContextIsCurrent && !ctx.deps.requestContextIsCurrent(request)
  };

  const hasGranularCheckboxes = Boolean(document.getElementById('chk-report-targets'));
  if (hasGranularCheckboxes) {
    const savedPrefs = {};
    for (const key of REPORT_SECTION_KEYS) {
      const checkboxId = `chk-report-${key.replace('_', '-')}`;
      const checkbox = document.getElementById(checkboxId);
      if (checkbox) {
        const checked = checkbox.checked;
        reportOpts[key] = checked;
        savedPrefs[key] = checked;
      }
    }
    saveReportSectionPreferences(terrariumId, savedPrefs);
  } else {
    reportOpts.baseline = document.getElementById('chk-llm-baseline')?.checked ?? true;
    reportOpts.logs = document.getElementById('chk-llm-logs')?.checked ?? true;
    reportOpts.telemetry = document.getElementById('chk-llm-telemetry')?.checked ?? true;
  }

  await fetchAndDownloadDataReport(ctx, reportOpts);
}

export function setupSupportDiagnosticsControls() {
  document.getElementById('btn-download-diagnostics')?.addEventListener('click', downloadDiagnosticsBundle);
  document.getElementById('btn-download-llm-context')?.addEventListener('click', downloadDataReport);

  const timeframeSelect = document.getElementById('llm-timeframe');
  const customRange = document.getElementById('data-report-custom-range');
  if (timeframeSelect && customRange) {
    timeframeSelect.addEventListener('change', () => {
      customRange.hidden = timeframeSelect.value !== 'custom';
    });
  }

  const terrariumId = ctx.deps?.getActiveTerrarium?.()?.id || ctx.deps?.captureRequestContext?.(['terrarium'])?.terrarium;
  if (terrariumId) {
    const savedPrefs = loadReportSectionPreferences(terrariumId);
    const lengths = document.getElementById('chk-report-lengths');
    if (lengths) lengths.checked = savedPrefs?.lengths === undefined ? true : Boolean(savedPrefs.lengths);
    if (savedPrefs && typeof savedPrefs === 'object') {
      for (const key of REPORT_SECTION_KEYS) {
        const checkboxId = `chk-report-${key.replace('_', '-')}`;
        const checkbox = document.getElementById(checkboxId);
        if (checkbox && savedPrefs[key] !== undefined) {
          checkbox.checked = Boolean(savedPrefs[key]);
        }
      }
    }
  }
}
