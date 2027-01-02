import { sensorTrendRangeExceedsMax } from './view-model.js';
import { normalizeComparisonEnvelope } from '../trend-comparison.js';
import { classifyResidentContext } from '../../domain/resident-context.js';
import {
  captureTrendRequestToken,
  isTokenCurrent,
  enterTrendsLoading,
  setDomainError,
  setDomainUnavailable
} from './chart-state.js';

const importSensorCharts = () => import('./sensor-charts.js');

function dep(ctx, name, fallback = undefined) {
  return ctx?.deps?.[name] ?? fallback;
}

function doc(ctx) {
  return dep(ctx, 'document', typeof document !== 'undefined' ? document : null);
}

function trendRequestContextIsCurrent(ctx, requestCtx) {
  if (!requestCtx) return false;
  const currentFn = dep(ctx, 'requestContextIsCurrent', () => true);
  const generationMatch = requestCtx.generation === undefined || requestCtx.generation === ctx.state.trendsFetchGeneration;
  return currentFn(requestCtx) &&
    requestCtx.trendRange === ctx.state.activeTrendRange &&
    requestCtx.trendComparison === ctx.state.activeTrendComparison &&
    generationMatch &&
    !requestCtx.signal?.aborted;
}

function unwrapBaselineResponse(payload, fallback = null) {
  const classified = classifyResidentContext(payload);
  return classified ? classified.data : (payload ?? fallback);
}

function windowsMatch(w1, w2) {
  if (!w1 || !w2) return false;
  if (w1.id !== w2.id) return false;
  if (w1.start_at !== w2.start_at || w1.end_at !== w2.end_at) return false;
  if (w1.mode !== w2.mode || w1.timezone !== w2.timezone) return false;
  if (w1.anchor_at !== w2.anchor_at) return false;
  if (w1.comparison || w2.comparison) {
    if (!w1.comparison || !w2.comparison) return false;
    if (w1.comparison.id !== w2.comparison.id) return false;
    if (w1.comparison.start_at !== w2.comparison.start_at || w1.comparison.end_at !== w2.comparison.end_at) return false;
    if (w1.comparison.mode !== w2.comparison.mode || w1.comparison.timezone !== w2.comparison.timezone) return false;
  }
  return true;
}

function updateSensorTrendsVisibility(ctx) {
  const card = doc(ctx)?.getElementById('sensor-trends-card');
  if (!card) return false;
  card.hidden = false;
  return true;
}

function renderSensorError(ctx, _message, token = null) {
  if (!token || !isTokenCurrent(ctx, token)) return;
  setDomainError(ctx, token, 'sensor', {
    title: 'Sensor telemetry unavailable',
    detail: 'Check your connection and retry. If this continues, check sensor diagnostics.',
    action: 'retry'
  });
}

async function ensureTerrariumConfig(ctx, token) {
  if (ctx.state.currentConfigTerrarium === token.terrarium && ctx.state.currentConfig) {
    return ctx.state.currentConfig;
  }
  if (ctx.state.configSettledPromise && ctx.state.configInFlightTerrarium === token.terrarium) {
    const config = await ctx.state.configSettledPromise;
    if (config && ctx.state.currentConfigTerrarium === token.terrarium) {
      return config;
    }
  }
  if (ctx.state.configInFlightPromise && ctx.state.configInFlightTerrarium === token.terrarium) {
    await ctx.state.configInFlightPromise;
    if (ctx.state.currentConfig && ctx.state.currentConfigTerrarium === token.terrarium) {
      return ctx.state.currentConfig;
    }
  }
  const fetchConfigFn = ctx.deps?.fetchConfig ?? ctx.actions?.fetchConfig;
  if (typeof fetchConfigFn === 'function') {
    let fetchResult;
    try {
      fetchResult = fetchConfigFn({ allowCached: true });
      const settledPromise = ctx.state.configSettledPromise;
      if (settledPromise && ctx.state.configInFlightTerrarium === token.terrarium) {
        await settledPromise;
      } else {
        await fetchResult;
      }
    } catch (_) {}
    if (ctx.state.currentConfig && ctx.state.currentConfigTerrarium === token.terrarium) {
      return ctx.state.currentConfig;
    }
  }
  throw new Error('Terrarium configuration is unavailable.');
}

async function fetchTrendAuthority(token, signal, isCurrent) {
  const comparisonParam = token.comparison && token.comparison !== 'none'
    ? `&comparison=${encodeURIComponent(token.comparison)}`
    : '';
  const trendsUrl = `/api/sensor-trends?format=v2&terrarium=${encodeURIComponent(token.terrarium)}&range=${encodeURIComponent(token.range)}&date=${encodeURIComponent(token.date)}&as_of=${encodeURIComponent(token.asOf)}${comparisonParam}`;

  const resp = await fetch(trendsUrl, { signal });
  if (!isCurrent()) return null;

  if (!resp.ok) throw new Error('Sensor history unavailable.');
  const trendPayload = await resp.json();
  if (!isCurrent()) return null;

  if (trendPayload?.contract_version !== 'sensor-telemetry-v2') {
    throw new Error('Trend window authority envelope is unavailable.');
  }
  const trendWindow = trendPayload.window;
  const anchorAt = trendWindow?.anchor_at;
  const windowId = trendWindow?.id;
  if (!trendWindow || !anchorAt || !windowId) {
    throw new Error('Canonical trend window identity is missing.');
  }

  if (token.comparison !== 'none') {
    const prior = trendPayload.comparison;
    if (!prior?.window?.id || prior.metadata?.available === false || prior.window.key !== token.comparison ||
        trendWindow.comparison?.key !== token.comparison || !windowsMatch(trendWindow.comparison, prior.window) ||
        !Array.isArray(prior.buckets) || prior.buckets.some(b => !b || typeof b !== 'object')) {
      return { ...trendPayload, comparison: null };
    }
  }

  return trendPayload;
}

async function resolveEnvironmentPayload(eventsResp, trendWindow, signal, isCurrent) {
  let envPayload = null;
  if (eventsResp && eventsResp.ok) {
    envPayload = await eventsResp.json().catch((err) => { if (err.name === 'AbortError' || signal?.aborted) throw err; return null; });
    if (!isCurrent()) return null;
    if (!envPayload?.window || !windowsMatch(trendWindow, envPayload.window)) {
      envPayload = { unavailable: true, events: [], error: 'Environmental window identity mismatch' };
    }
  } else {
    envPayload = { unavailable: true, events: [], error: 'Environmental events unavailable' };
  }
  return envPayload;
}

async function resolveBaselineData(ctx, baselineResp, signal, isCurrent) {
  if (!baselineResp || !baselineResp.ok || baselineResp.redirected) {
    return { baseline: ctx.state.currentBaseline, residentAuthorityKnown: false, baselineAvailable: false };
  }
  const baselinePayload = await baselineResp.json().catch((err) => {
    if (err.name === 'AbortError' || signal?.aborted) throw err;
    return null;
  });
  if (!isCurrent()) return null;
  const classified = classifyResidentContext(baselinePayload);
  const baseline = classified ? classified.data : baselinePayload;
  if (!baselinePayload || (!classified && Object.hasOwn(baselinePayload, 'outcome')) ||
      (!(classified?.outcome === 'not_applicable' && baseline === null) && (!baseline || typeof baseline !== 'object' || Array.isArray(baseline))) ||
      classified?.outcome === 'unavailable' || classified?.outcome === 'ambiguous') {
    return { baseline: ctx.state.currentBaseline, residentAuthorityKnown: false, baselineAvailable: false };
  }
  return {
    baseline,
    residentAuthorityKnown: true,
    baselineAvailable: true
  };
}

async function loadTrendContext({ ctx, token, trendPayload, trendWindow, signal, isCurrent }) {
  const eventsUrl = `/api/environment-events?format=v2&terrarium=${encodeURIComponent(token.terrarium)}&as_of=${encodeURIComponent(trendWindow.anchor_at)}&range=${encodeURIComponent(token.range)}&date=${encodeURIComponent(token.date)}${token.comparison && token.comparison !== 'none' ? `&comparison=${encodeURIComponent(token.comparison)}` : ''}`;
  const [eventsResp, baselineResp] = await Promise.all([
    fetch(eventsUrl, { signal }).catch((err) => { if (err.name === 'AbortError' || signal?.aborted) throw err; return null; }),
    fetch(`/api/baseline?terrarium=${encodeURIComponent(token.terrarium)}`, { signal }).catch((err) => { if (err.name === 'AbortError' || signal?.aborted) throw err; return null; })
  ]);
  if (!isCurrent()) return null;

  const envPayload = await resolveEnvironmentPayload(eventsResp, trendWindow, signal, isCurrent);
  if (!isCurrent()) return null;
  const baselineResult = await resolveBaselineData(ctx, baselineResp, signal, isCurrent);
  if (!baselineResult || !isCurrent()) return null;

  const { baseline, residentAuthorityKnown, baselineAvailable } = baselineResult;
  ctx.state.currentTrendWindow = trendWindow;
  ctx.state.currentTrendBuckets = Array.isArray(trendPayload.buckets) ? trendPayload.buckets : [];
  ctx.state.currentEnvironmentEvents = envPayload;
  ctx.state.currentBaselineResidentAuthorityKnown = residentAuthorityKnown;
  ctx.state.currentBaselineAuthorityAvailable = baselineAvailable;
  if (baseline && typeof baseline === 'object' && !Array.isArray(baseline)) {
    ctx.state.currentBaseline = baseline;
  }
  return { envPayload, baseline, residentAuthorityKnown, baselineAvailable };
}

async function runSensorDomain({ ctx, token, trendWindow, trendPayload, config, canLoadSensors, contextPromise, isCurrent }) {
  if (!canLoadSensors) return true;

  if (!isCurrent()) return;

  const loadSensorCharts = dep(ctx, 'importSensorCharts', importSensorCharts);
  let sensorModule;
  try {
    sensorModule = await loadSensorCharts();
  } catch {
    if (!isCurrent()) return;
    setDomainError(ctx, token, 'sensor', {
      title: 'Sensor telemetry unavailable',
      detail: 'Module failed to load. Please reload the app.',
      action: 'reload'
    });
    token.abortController?.abort();
    return;
  }
  if (!isCurrent()) return;

  const context = await contextPromise;
  if (!context || !isCurrent()) return;
  const sensorPayload = trendPayload;
  const sensorComparison = normalizeComparisonEnvelope(sensorPayload.comparison, trendWindow);
  const sensorToken = Object.freeze({
    ...token,
    windowId: trendWindow.id,
    unitSettled: true,
    unit: token.unit || config.temperatureUnit || 'c',
    configTerrarium: token.terrarium,
    baselineAvailable: context.baselineAvailable === true
  });
  try {
    await sensorModule.renderSensorTrendCharts(ctx, sensorPayload, context.baseline || {}, sensorComparison, {
      token: sensorToken,
      config
    });
    return isCurrent();
  } catch {
    if (!isCurrent()) return;
    setDomainError(ctx, sensorToken, 'sensor', {
      title: 'Sensor telemetry unavailable',
      detail: 'Charts could not be displayed. Please reload the app.',
      action: 'reload'
    });
  }
}

async function loadTrends(ctx, options = {}) {
  const token = options.token || captureTrendRequestToken(ctx);
  if (!options.token) enterTrendsLoading(ctx, token);

  updateSensorTrendsVisibility(ctx);

  const signal = token.signal;
  const isCurrent = () => isTokenCurrent(ctx, token);

  if (sensorTrendRangeExceedsMax(token.range)) {
    setDomainUnavailable(ctx, token, 'sensor', { title: 'Sensor trends are limited to 1 year', detail: 'Choose 1y or a shorter range to see sensor telemetry charts.' });
    return;
  }
  let config;
  try {
    config = { ...await ensureTerrariumConfig(ctx, token) };
  } catch {
    setDomainError(ctx, token, 'sensor', { title: 'Terrarium configuration is unavailable.', detail: 'Check your connection and retry.' });
    return;
  }
  if (!isCurrent()) return;

  let trendPayload;
  try {
    trendPayload = await fetchTrendAuthority(token, signal, isCurrent);
  } catch {
    renderSensorError(ctx, null, token);
    return;
  }

  if (!trendPayload || !isCurrent()) return;

  const trendWindow = trendPayload.window;
  const canLoadSensors = updateSensorTrendsVisibility(ctx);
  const contextPromise = loadTrendContext({ ctx, token, trendPayload, trendWindow, signal, isCurrent });

  const sensorTask = runSensorDomain({
    ctx,
    token,
    trendWindow,
    trendPayload,
    config,
    canLoadSensors,
    contextPromise,
    signal,
    isCurrent
  });

  try {
    const [rendered, context] = await Promise.all([sensorTask, contextPromise]);
    return rendered === true && isCurrent() && ctx.state.currentTrendWindow === trendWindow &&
      Array.isArray(trendPayload.buckets) && context?.baselineAvailable === true &&
      Array.isArray(context.envPayload?.events) && !context.envPayload.unavailable && !context.envPayload.error;
  } catch {
    renderSensorError(ctx, null, token);
  }
}

export {
  loadTrends,
  windowsMatch,
  normalizeComparisonEnvelope,
  trendRequestContextIsCurrent,
  unwrapBaselineResponse,
  updateSensorTrendsVisibility,
  renderSensorError,
  ensureTerrariumConfig
};
