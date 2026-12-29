import { escapeHtml as e } from '../../domain/html-escape.js';
import { registerDirtySnapshotProvider, markSettingsFormClean, isSettingsFormDirty, beginSettingsWrite, finishSettingsWrite, resumeMissingSettingsLoads, updateSettingsDirtyIndicator } from './state.js';
import { pendingConfigCheck, saveScopedConfig, validSelection } from './config-reconciliation.js';

const empty = () => ({ mode: 'named', selectedProbe: null, meanProbes: [] });
const key = pair => JSON.stringify([pair.terrarium, pair.label]);
const copy = value => JSON.parse(JSON.stringify(value));
export function createOverviewReadingSettings(ctx) {
  const doc = ctx.deps.document;
  const form = doc.getElementById('overview-reading-form');
  let generation = 0, revision = 0, scope = null, draft = empty(), choices = [], ready = false, busy = false;
  let controller;
  let discoveryRequested = false;
  let defaultProbe = null;
  let loadedRequest = null, loadedGeneration = null, draftRequest = null, preservedDraft = false;
  if (!form) return { load() {}, reset() {} };
  const status = form.querySelector('[role="status"]');
  const retry = form.querySelector('[data-reading-retry]');
  const fieldset = form.querySelector('fieldset');
  const submit = form.querySelector('[type="submit"]');
  const hasSensors = () => ctx.state.terrariumsRegistry?.find(item => item.id === ctx.state.activeTerrarium)?.has_sensors !== false;
  function clearError() {
    form.querySelector('[data-reading-error]').hidden = true;
    form.querySelector('[data-reading-mean]').removeAttribute('aria-invalid');
  }
  registerDirtySnapshotProvider('overviewReading', () => draft);
  const current = (request, id) => id === generation && request.terrarium === ctx.state.activeTerrarium && ctx.deps.requestContextIsCurrent(request);
  const authorityCurrent = () => loadedRequest && ctx.deps.requestContextIsCurrent(loadedRequest)
    && loadedGeneration === ctx.state.settingsFormGeneration && scope === ctx.state.activeTerrarium;
  function display() {
    const known = new Map(choices.map(probe => [key(probe), probe]));
    for (const pair of [draft.selectedProbe, ...draft.meanProbes].filter(Boolean)) if (!known.has(key(pair))) known.set(key(pair), { ...pair, missing: true });
    const options = [...known.values()];
    const label = probe => `${probe.name || probe.label}${probe.name && probe.name !== probe.label ? ` · Recorded label: ${probe.label}` : ''}${probe.missing ? ' · Unavailable (saved selection)' : ''}`;
    form.querySelector('[data-reading-mode]').value = draft.mode;
    const named = form.querySelector('[data-reading-probe]');
    const selected = draft.selectedProbe || defaultProbe;
    named.innerHTML = (selected ? '' : `<option value="">${discoveryRequested ? 'No named probe available' : 'Loading probe…'}</option>`) + options.map((probe, index) => `<option value="${index}"${selected && key(selected) === key(probe) ? ' selected' : ''}>${e(label(probe))}</option>`).join('');
    if (!selected) named.value = '';
    named.onchange = () => { draft.selectedProbe = named.value === '' ? null : { terrarium: options[Number(named.value)].terrarium, label: options[Number(named.value)].label }; revision++; };
    const list = form.querySelector('[data-reading-cohort]');
    list.innerHTML = options.map((probe, index) => `<label class="form-check reading-probe-choice"><input type="checkbox" data-reading-index="${index}"${draft.meanProbes.some(pair => key(pair) === key(probe)) ? ' checked' : ''}><span>${e(label(probe))}</span></label>`).join('') || `<p class="section-desc">${!hasSensors() ? 'Sensors are not configured for this enclosure.' : discoveryRequested ? 'No probes available. Retry when the sensor source is available.' : 'Probe choices load automatically when you open or edit this form.'}</p>`;
    list.onchange = event => {
      const probe = options[Number(event.target.dataset.readingIndex)];
      if (!probe) return;
      draft.meanProbes = draft.meanProbes.filter(pair => key(pair) !== key(probe));
      if (event.target.checked) draft.meanProbes.push({ terrarium: probe.terrarium, label: probe.label });
      revision++;
      if (draft.meanProbes.length > 0 && draft.meanProbes.length <= 64) clearError();
    };
    form.querySelector('[data-reading-named]').hidden = draft.mode !== 'named';
    form.querySelector('[data-reading-mean]').hidden = draft.mode !== 'mean';
    fieldset.disabled = !ready || !authorityCurrent() || busy;
    submit.disabled = !ready || !authorityCurrent() || busy;
    submit.textContent = pendingConfigCheck(ctx) === 'overviewSensor' ? 'Check reading display' : 'Save reading display';
  }
  function reset({ scopeChanged = false } = {}) {
    const preserve = !scopeChanged && draftRequest && ctx.deps.requestContextIsCurrent(draftRequest)
      && (preservedDraft || isSettingsFormDirty('overviewReading'));
    generation++; controller?.abort(); ready = false; loadedRequest = null; loadedGeneration = null;
    preservedDraft = !!preserve;
    if (!preserve) { scope = null; draft = empty(); draftRequest = null; choices = []; defaultProbe = null; discoveryRequested = false; markSettingsFormClean('overviewReading'); }
    status.textContent = 'Loading shared reading display…'; retry.hidden = true; display();
  }
  async function load({ discover = true } = {}) {
    const request = ctx.deps.captureRequestContext(['terrarium']);
    if (!request.terrarium || busy) return;
    if (scope !== request.terrarium || (draftRequest && !ctx.deps.requestContextIsCurrent(draftRequest))) reset({ scopeChanged: true });
    scope = request.terrarium;
    discoveryRequested ||= discover && hasSensors();
    const id = ++generation, editRevision = revision, settingsGeneration = ctx.state.settingsFormGeneration;
    // Another form's save revokes authority, not ownership of this draft. Keep
    // edits through failed retries, but never across a different request scope.
    const preserve = draftRequest && ctx.deps.requestContextIsCurrent(draftRequest)
      && (preservedDraft || isSettingsFormDirty('overviewReading'));
    if (!authorityCurrent()) { ready = false; loadedRequest = null; display(); }
    controller?.abort(); controller = new AbortController();
    status.textContent = 'Loading shared reading display…';
    const get = async path => {
      const response = await ctx.deps.fetch(ctx.deps.apiPathForTerrarium(path, request.terrarium), { signal: controller.signal });
      if (!response.ok) throw Error('Unavailable');
      return response.json();
    };
    const discoverNow = discover && hasSensors();
    const [config, latest] = await Promise.allSettled([get('/api/config'), discoverNow ? get('/api/sensors/latest?format=v2') : Promise.resolve(null)]);
    if (!current(request, id) || settingsGeneration !== ctx.state.settingsFormGeneration) return;
    const validLatest = latest.status === 'fulfilled' && Array.isArray(latest.value?.probe_series);
    if (validLatest) {
      const probes = latest.value.probe_series;
      const first = probes[0];
      // Overview preserves this source order. Never skip a malformed first probe
      // or concretize an ambiguous recorded identity as a different default.
      defaultProbe = first && typeof first.recorded_label === 'string' && first.recorded_label && probes.filter(probe => probe?.recorded_label === first.recorded_label).length === 1
        ? { terrarium: request.terrarium, label: first.recorded_label } : null;
      choices = [...new Map(probes.filter(probe => typeof probe?.recorded_label === 'string' && probe.recorded_label).map(probe => [probe.recorded_label, { terrarium: request.terrarium, label: probe.recorded_label, name: probe.name }])).values()];
    } else if (discoverNow) defaultProbe = null;
    const validConfig = config.status === 'fulfilled' && config.value && typeof config.value === 'object' && !Array.isArray(config.value)
      && (config.value.overviewSensor === undefined || validSelection(config.value.overviewSensor, request.terrarium));
    if (validConfig) {
      if (!preserve && editRevision === revision) draft = copy(config.value.overviewSensor || empty());
      draft.meanProbes ||= [];
      loadedRequest = request; loadedGeneration = settingsGeneration; draftRequest = request;
      ready = true; preservedDraft = false; display();
      if (!preserve && editRevision === revision) markSettingsFormClean('overviewReading');
    }
    if (ready && !validConfig) display();
    const failed = !validConfig || (discoverNow && !validLatest);
    status.textContent = failed ? 'Some reading settings could not be loaded. Saved selections and your edits are kept. Retry to check again.' : !hasSensors() ? 'Sensors are not configured for this enclosure. Saved selections are retained.' : 'Shared enclosure setting. Changes apply only when you save.';
    if (!failed && doc.activeElement === retry) form.querySelector('[data-reading-mode]').focus({ preventScroll: true });
    retry.hidden = !failed;
    return !failed;
  }
  const discoverOnEdit = () => { if (!discoveryRequested && hasSensors() && !form.closest('[hidden]')) load({ discover: true }); };
  form.addEventListener('focusin', discoverOnEdit);
  form.addEventListener('change', discoverOnEdit);
  form.querySelector('[data-reading-mode]').addEventListener('change', event => { draft.mode = event.target.value; revision++; clearError(); display(); discoverOnEdit(); });
  retry.addEventListener('click', () => load({ discover: discoveryRequested }));
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (busy || ctx.deps.hasPendingSettingsWrite(scope)) return;
    const check = pendingConfigCheck(ctx);
    if (check === 'temperatureUnit') {
      status.textContent = 'Check the temperature unit before saving the reading display.';
      return;
    }
    if (!ready || !authorityCurrent()) {
      if (!authorityCurrent()) { ready = false; display(); status.textContent = 'Reading settings changed context. Retry to load the current enclosure before saving.'; retry.hidden = false; }
      return;
    }
    const error = form.querySelector('[data-reading-error]');
    if (!check && draft.mode === 'mean' && (!draft.meanProbes.length || draft.meanProbes.length > 64)) {
      error.hidden = false;
      error.textContent = 'Choose between 1 and 64 comparable probes.';
      form.querySelector('[data-reading-mean]').setAttribute('aria-invalid', 'true');
      (form.querySelector('[data-reading-cohort] input') || form.querySelector('[data-reading-mean]')).focus();
      return;
    }
    const saved = copy(draft), target = scope, editRevision = revision;
    if (saved.mode === 'named' && !saved.selectedProbe) {
      if (!check && !defaultProbe) { status.textContent = 'Choose an available named probe before saving.'; return; }
      if (defaultProbe) saved.selectedProbe = copy(defaultProbe);
    }
    generation++; controller?.abort();
    busy = true; beginSettingsWrite(target);
    loadedGeneration = ctx.state.settingsFormGeneration;
    const request = ctx.deps.captureRequestContext(['terrarium']), id = generation;
    const writeCurrent = () => current(request, id) && authorityCurrent();
    display(); status.textContent = check ? 'Checking shared reading display…' : 'Saving shared reading display…';
    try {
      const result = await saveScopedConfig(ctx, request, 'overviewSensor', saved, writeCurrent);
      if (!result || !writeCurrent()) return;
      if (result.kind === 'rejected') {
        status.textContent = result.code === 'OVERVIEW_CONFIG_INVALID' ? 'Invalid overview sensor configuration. Review your selections.' : 'Could not save. Your selections are kept.';
        return;
      }
      if (result.config) {
        const keepDraft = result.kind === 'different' || revision !== editRevision;
        const latestDraft = draft;
        draft = result.kind === 'saved' ? saved : copy(result.config.overviewSensor);
        if (ctx.state.currentConfigTerrarium === target) ctx.state.currentConfig.overviewSensor = copy(draft);
        markSettingsFormClean('overviewReading');
        if (keepDraft) { draft = latestDraft; updateSettingsDirtyIndicator(); }
      }
      status.textContent = result.message || 'Shared reading display saved.'; retry.hidden = true;
    } catch (_) {
      if (writeCurrent()) status.textContent = 'Could not save. Your selections are kept.';
    } finally {
      busy = false; finishSettingsWrite(target);
      await resumeMissingSettingsLoads(target);
      if (writeCurrent()) display(); else if (!ready && !form.closest('[hidden]')) load({ discover: false });
    }
  });
  return { load, reset };
}
