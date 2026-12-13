import { appState } from '../../app-state.js';
import { escapeAttr, escapeHtml } from '../../domain/html-escape.js';
import { registerSettingsInvalidationHook, updateSettingsDirtyIndicator } from './state.js';

export const MAX_BASKING_PROBES = 16;

let activeCtx = null;
let activeScope = null;
let hydrated = false;
let draftProbes = [];
let sessionSavedProbes = [];
let discoveredProbes = [];
let renderedOptions = [];
let discoveryState = 'idle';
let discoveryGeneration = 0;
let discoveryController = null;

function getDoc() {
  return activeCtx?.deps?.document || (typeof document !== 'undefined' ? document : null);
}

function getFetch() {
  return activeCtx?.deps?.fetch || (typeof fetch === 'function' ? fetch : null);
}

function probeKey(pair) {
  return JSON.stringify([pair.terrarium, pair.label]);
}

function cloneProbes(list) {
  return list.map(entry => ({ terrarium: entry.terrarium, label: entry.label }));
}

function normalizeProbes(list, fallbackTerrarium = '') {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const normalized = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const label = typeof item.label === 'string' ? item.label.trim() : '';
    const terrarium = typeof item.terrarium === 'string' && item.terrarium.trim()
      ? item.terrarium.trim()
      : fallbackTerrarium;
    if (!label || !terrarium) continue;
    const pair = { terrarium, label };
    const key = probeKey(pair);
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push(pair);
  }
  return normalized;
}

function enclosureHasSensors(terrariumId) {
  const registry = activeCtx?.state?.terrariumsRegistry || appState.terrariumsRegistry || [];
  const entry = registry.find(item => item && item.id === terrariumId);
  return entry ? entry.has_sensors !== false : true;
}

function syncDraftInput(doc) {
  const input = doc?.getElementById('basking-probes-draft-value');
  if (input) input.value = JSON.stringify(draftProbes);
}

function extractDiscoveredProbes(payload, terrariumId) {
  const series = Array.isArray(payload?.probe_series) ? payload.probe_series : [];
  const byLabel = new Map();
  for (const probe of series) {
    if (!probe || typeof probe !== 'object') continue;
    if (probe.role === 'reference') continue;
    const label = typeof probe.recorded_label === 'string' && probe.recorded_label
      ? probe.recorded_label
      : (typeof probe.label === 'string' ? probe.label : '');
    if (!label || byLabel.has(label)) continue;
    const name = typeof probe.name === 'string' && probe.name.trim() ? probe.name.trim() : '';
    byLabel.set(label, { terrarium: terrariumId, label, name });
  }
  return [...byLabel.values()];
}

function buildOptions() {
  const known = new Map();
  for (const probe of discoveredProbes) {
    known.set(probeKey(probe), { ...probe, missing: false });
  }
  const discoverySettled = discoveryState === 'ready' || discoveryState === 'no-sensors';
  for (const pair of [...draftProbes, ...sessionSavedProbes]) {
    const key = probeKey(pair);
    if (!known.has(key)) {
      known.set(key, { terrarium: pair.terrarium, label: pair.label, name: '', missing: discoverySettled });
    }
  }
  return [...known.values()];
}

function renderChoiceMarkup(probe, index, checked, disabled) {
  const missing = probe.missing === true;
  const labelText = missing
    ? `${probe.label} · Unavailable (saved selection)`
    : (probe.name || probe.label);
  const recordedMeta = !missing && probe.name && probe.name !== probe.label
    ? `<span class="basking-probe-meta">Recorded label: ${escapeHtml(probe.label)}</span>`
    : '';
  const pill = missing
    ? '<span class="basking-probe-pill basking-probe-pill-warning" aria-hidden="true">Saved</span>'
    : '';
  const rowClass = missing
    ? 'form-check basking-probe-choice basking-probe-choice-unavailable'
    : 'form-check basking-probe-choice';
  return `<label class="${rowClass}">
    <input type="checkbox" data-basking-probe-index="${index}" data-basking-probe-key="${escapeAttr(probeKey(probe))}" data-dirty-ignore="true"${checked ? ' checked' : ''}${disabled ? ' disabled' : ''}>
    <span class="basking-probe-choice-copy">
      <span class="basking-probe-label-row">
        <span class="basking-probe-label">${escapeHtml(labelText)}</span>
        ${pill}
      </span>
      ${recordedMeta}
    </span>
  </label>`;
}

function statusMessage() {
  if (discoveryState === 'loading') return 'Checking available probes...';
  if (discoveryState === 'error') {
    return 'Probe list could not be loaded. Saved selections are retained. Retry to check again.';
  }
  if (discoveryState === 'no-sensors' && draftProbes.length > 0) {
    return 'Sensors are not configured for this enclosure. Saved selections remain listed until unchecked and saved.';
  }
  if (draftProbes.length >= MAX_BASKING_PROBES) {
    return `Maximum of ${MAX_BASKING_PROBES} basking probes selected.`;
  }
  return '';
}

function renderBaskingProbes(focusKey = null) {
  const doc = getDoc();
  const fieldset = doc?.getElementById('settings-basking-probes');
  const listEl = doc?.getElementById('settings-basking-probes-list');
  if (!fieldset || !listEl) return;

  renderedOptions = buildOptions();
  const selectedKeys = new Set(draftProbes.map(probeKey));
  const atLimit = draftProbes.length >= MAX_BASKING_PROBES;

  const countEl = doc.getElementById('basking-probes-count');
  if (countEl) {
    countEl.textContent = atLimit
      ? `${draftProbes.length} / ${MAX_BASKING_PROBES} selected · Limit reached`
      : `${draftProbes.length} selected`;
  }

  const statusEl = doc.getElementById('basking-probes-status');
  if (statusEl) statusEl.textContent = statusMessage();

  const retryBtn = doc.getElementById('btn-basking-probes-retry');
  if (retryBtn) retryBtn.hidden = discoveryState !== 'error';

  if (renderedOptions.length === 0) {
    const emptyText = discoveryState === 'loading'
      ? 'Loading probes for this enclosure...'
      : 'No probes found for this enclosure yet.';
    listEl.innerHTML = `<p class="basking-probes-empty">${escapeHtml(emptyText)}</p>`;
    return;
  }

  listEl.innerHTML = renderedOptions
    .map((probe, index) => {
      const checked = selectedKeys.has(probeKey(probe));
      const disabled = atLimit && !checked;
      return renderChoiceMarkup(probe, index, checked, disabled);
    })
    .join('');

  if (focusKey) {
    const target = [...listEl.querySelectorAll('input[type="checkbox"]')]
      .find(input => input.dataset.baskingProbeKey === focusKey);
    if (target && !target.disabled) target.focus({ preventScroll: true });
  }
}

function handleProbeToggle(event) {
  const input = event.target;
  if (!input || input.type !== 'checkbox' || input.dataset.baskingProbeIndex === undefined) return;
  const option = renderedOptions[Number(input.dataset.baskingProbeIndex)];
  if (!option) return;

  const key = probeKey(option);
  if (input.checked) {
    if (draftProbes.some(item => probeKey(item) === key)) return;
    if (draftProbes.length >= MAX_BASKING_PROBES) {
      input.checked = false;
      renderBaskingProbes(key);
      return;
    }
    draftProbes.push({
      terrarium: option.terrarium || activeScope || appState.activeTerrarium,
      label: option.label
    });
  } else {
    draftProbes = draftProbes.filter(item => probeKey(item) !== key);
  }

  syncDraftInput(getDoc());
  renderBaskingProbes(key);
  updateSettingsDirtyIndicator();
}

function currentActiveTerrarium() {
  return activeCtx?.state?.activeTerrarium || appState.activeTerrarium;
}

function isDiscoveryCurrent(gen, targetTerrarium) {
  return gen === discoveryGeneration && targetTerrarium === currentActiveTerrarium();
}

export function initBaskingProbes(ctx) {
  activeCtx = ctx || activeCtx;
  registerSettingsInvalidationHook(invalidateBaskingProbesDiscovery);
  return ctx;
}

export function invalidateBaskingProbesDiscovery() {
  discoveryGeneration += 1;
  discoveryController?.abort();
  discoveryController = null;
  discoveredProbes = [];
  discoveryState = 'idle';
  renderBaskingProbes();
}

export function cancelPendingBaskingProbesDiscovery() {
  if (discoveryState !== 'loading' && !discoveryController) return;
  discoveryGeneration += 1;
  discoveryController?.abort();
  discoveryController = null;
  if (discoveryState === 'loading') {
    discoveryState = 'idle';
    renderBaskingProbes();
  }
}

export function resetBaskingProbes() {
  discoveryGeneration += 1;
  discoveryController?.abort();
  discoveryController = null;
  activeScope = null;
  hydrated = false;
  draftProbes = [];
  sessionSavedProbes = [];
  discoveredProbes = [];
  renderedOptions = [];
  discoveryState = 'idle';
  syncDraftInput(getDoc());
  renderBaskingProbes();
}

function isBaskingDiscoveryVisible(doc, fieldset) {
  if (!fieldset) return false;
  if (typeof fieldset.closest === 'function') {
    if (fieldset.closest('[hidden]')) return false;
    if (fieldset.closest('#settings-environment-targets')?.classList?.contains('collapsed')) return false;
  }
  const tabSettings = doc?.getElementById?.('tab-settings');
  if (tabSettings && !tabSettings.classList.contains('active')) return false;
  return true;
}

export function bindBaskingProbes(ctx, { signal } = {}) {
  if (ctx) activeCtx = ctx;
  const doc = getDoc();
  const fieldset = doc?.getElementById('settings-basking-probes');
  if (!fieldset || signal?.aborted) return;
  const options = signal ? { signal } : undefined;
  fieldset.addEventListener('change', handleProbeToggle, options);
  fieldset.addEventListener('click', event => {
    if (event.target?.closest?.('[data-basking-probes-retry]')) {
      void refreshBaskingProbesDiscovery(activeScope || currentActiveTerrarium(), { force: true });
    }
  }, options);
  signal?.addEventListener('abort', () => {
    discoveryGeneration += 1;
    discoveryController?.abort();
    discoveryController = null;
  }, { once: true });
}

export async function refreshBaskingProbesDiscovery(terrariumId = activeScope || currentActiveTerrarium(), { force = false } = {}) {
  const doc = getDoc();
  const fieldset = doc?.getElementById('settings-basking-probes');
  const targetTerrarium = terrariumId;
  if (!fieldset || !targetTerrarium) return;

  if (!force && !isBaskingDiscoveryVisible(doc, fieldset)) {
    discoveryGeneration += 1;
    discoveryController?.abort();
    discoveryController = null;
    if (discoveryState === 'loading') {
      discoveryState = 'idle';
      renderBaskingProbes();
    }
    return;
  }

  discoveryGeneration += 1;
  const gen = discoveryGeneration;
  discoveryController?.abort();
  discoveryController = null;

  if (targetTerrarium !== currentActiveTerrarium()) {
    discoveredProbes = [];
    discoveryState = 'idle';
    renderBaskingProbes();
    return;
  }

  if (!enclosureHasSensors(targetTerrarium)) {
    discoveredProbes = [];
    discoveryState = 'no-sensors';
    renderBaskingProbes();
    return;
  }

  const fetchImpl = getFetch();
  if (!fetchImpl) return;
  const controller = new AbortController();
  discoveryController = controller;
  discoveryState = 'loading';
  renderBaskingProbes();

  const apiPathForTerrarium = activeCtx?.deps?.apiPathForTerrarium;
  const url = typeof apiPathForTerrarium === 'function'
    ? apiPathForTerrarium('/api/sensors/latest?format=v2', targetTerrarium)
    : `/api/sensors/latest?format=v2&terrarium=${encodeURIComponent(targetTerrarium)}`;

  try {
    const response = await fetchImpl(url, { signal: controller.signal });
    if (!isDiscoveryCurrent(gen, targetTerrarium)) return;
    if (!force && !isBaskingDiscoveryVisible(doc, fieldset)) {
      discoveryState = 'idle';
      renderBaskingProbes();
      return;
    }
    if (!response?.ok) throw new Error('Probe discovery unavailable');
    const payload = await response.json();
    if (!isDiscoveryCurrent(gen, targetTerrarium)) return;
    if (!force && !isBaskingDiscoveryVisible(doc, fieldset)) {
      discoveryState = 'idle';
      renderBaskingProbes();
      return;
    }
    if (payload?.has_sensors === false) {
      discoveredProbes = [];
      discoveryState = 'no-sensors';
    } else {
      discoveredProbes = extractDiscoveredProbes(payload, targetTerrarium);
      discoveryState = 'ready';
    }
    renderBaskingProbes();
  } catch (err) {
    if (!isDiscoveryCurrent(gen, targetTerrarium) || err?.name === 'AbortError') return;
    discoveryState = 'error';
    renderBaskingProbes();
  } finally {
    if (discoveryController === controller) {
      discoveryController = null;
    }
    if (gen === discoveryGeneration && targetTerrarium !== currentActiveTerrarium()) {
      discoveredProbes = [];
      discoveryState = 'idle';
      renderBaskingProbes();
    }
  }
}

export function maybeRefreshBaskingProbesDiscovery(terrariumId = activeScope || currentActiveTerrarium()) {
  if (discoveryState !== 'idle') return Promise.resolve();
  return refreshBaskingProbesDiscovery(terrariumId);
}

export function populateBaskingProbes(baselineData = {}, terrariumId = appState.activeTerrarium) {
  const scopeId = terrariumId || appState.activeTerrarium || '';
  const scopeChanged = scopeId !== activeScope;
  if (scopeChanged) {
    invalidateBaskingProbesDiscovery();
  }
  activeScope = scopeId;
  hydrated = true;

  const saved = normalizeProbes(baselineData?.baskingProbes, scopeId);
  draftProbes = cloneProbes(saved);
  sessionSavedProbes = cloneProbes(saved);
  syncDraftInput(getDoc());

  renderBaskingProbes();
}

export function collectBaskingProbesDraft(previousBaseline = appState.currentBaseline) {
  const doc = getDoc();
  if (hydrated && doc?.getElementById('settings-basking-probes')) {
    return cloneProbes(draftProbes);
  }
  return normalizeProbes(previousBaseline?.baskingProbes, activeScope || appState.activeTerrarium || '');
}
