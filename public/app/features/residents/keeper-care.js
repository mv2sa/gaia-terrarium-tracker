import { requirePorts } from '../../core/ports.js';
import { experimentalFeatureEnabled } from '../../core/experimental-access.js';
import { careSheetSha256, canonicalCareSheet, provenanceFromCareResult } from '../../domain/care-research-provenance.js';
import { careCandidates, comparableProfiles, careContextReady, careQualified, validCareResult, speciesKey } from './keeper-care-model.js';
import { careNode, careButton, careFeedback, renderCareResult } from './keeper-care-view.js';
import { keeperCareErrorCopy } from './keeper-care-errors.js';
import { CARE_UNAVAILABLE, hostedProvider, providerDisplayName, providerIdOf } from '../keeper-ai/providers.js';

const instances = new WeakMap();
const providerName = state => providerDisplayName(providerIdOf(state.status));
const byIdentity = ([left], [right]) => left === right ? 0 : left < right ? -1 : 1;
function profiles(state) {
  return [...state.doc.querySelectorAll('#care-profiles .care-profile-card')].map(card => ({ id: card.dataset.careProfileId,
    species: card.querySelector('[data-care-profile-field="species"]')?.value || '',
    care_sheet: card.querySelector('[data-care-profile-field="care_sheet"]')?.value || '' }));
}
function residents(state) {
  return [...state.doc.querySelectorAll('#resident-roster .resident-card')].map(card => ({ id: card.dataset.residentId,
    species: card.querySelector('[data-resident-field="species"]')?.value || '',
    care_profile_id: card.querySelector('[data-resident-field="care_profile_id"]')?.value || '', active: true }));
}
function relevantSnapshot(state, selected, saved = false) {
  const baseline = state.ports.getContext().baseline;
  const list = saved ? baseline.care_profiles || [] : profiles(state);
  const roster = saved ? baseline.residents || [] : residents(state);
  const key = speciesKey(selected.species);
  return JSON.stringify({ profiles: list.filter(p => p.id === selected.profile_id || p.id === selected.targetProfileId || speciesKey(p.species) === key)
    .map(p => [p.id, speciesKey(p.species), canonicalCareSheet(p.care_sheet)]).sort(byIdentity),
  residents: roster.filter(r => r.active !== false && (r.id === selected.resident_id || speciesKey(r.species) === key || r.care_profile_id === selected.profile_id))
    .map(r => [r.id, speciesKey(r.species), r.care_profile_id || '']).sort(byIdentity) });
}
function ready(state) {
  return careContextReady({ ...state.ports.getContext(), experimentsEnabled: experimentalFeatureEnabled(state.ctx, 'keeper_ai') });
}
function capturedContextCurrent(state, c) {
  const now = state.ports.getContext();
  return careContextReady({ ...now, experimentsEnabled: true }) && state.version === c.version && state.actionVersion === c.actionVersion
    && now.scopeId === c.scopeId && now.epoch === c.epoch && now.baseline === c.baseline
    && now.baseline.context_epoch === c.contextEpoch && relevantSnapshot(state, c, true) === c.savedFingerprint;
}
function current(state, c) {
  return capturedContextCurrent(state, c) && careQualified(state.status)
    && state.status.model === c.model && providerIdOf(state.status) === c.provider;
}
function adoptable(state, c) {
  return ready(state) && current(state, c) && !c.stale && relevantSnapshot(state, c) === c.draftFingerprint;
}
export function initKeeperCare(ctx, ports) {
  const selected = requirePorts('keeper care', ports, ['getContext', 'getDraftFingerprint', 'stageDraft', 'showConfirmDialog']);
  const api = requirePorts('keeper care API', ports.api, ['status', 'draft', 'compare', 'test']);
  const state = { ctx, ports: Object.freeze({ ...selected, api }), doc: ctx.deps?.document || document,
    version: 0, actionVersion: 0, status: null, read: null, controller: null, result: null, captured: null, actionHost: null, busy: false, signature: '' };
  instances.set(ctx, state); ctx.state.keeperCare = state;
  return ctx;
}
function clearResult(state) {
  state.actionVersion++;
  state.controller?.abort(); state.controller = null; state.busy = false; state.result = null; state.captured = null; state.actionHost = null;
  for (const node of state.doc.querySelectorAll('[data-keeper-care-result], [data-keeper-care-action="cancel"], [data-keeper-care-paused]')) node.remove();
  for (const node of state.doc.querySelectorAll('[data-keeper-care-host]')) node.removeAttribute('aria-busy');
}
export function invalidateKeeperCare(ctx) {
  const state = instances.get(ctx); if (!state) return;
  state.version++; state.read?.controller.abort(); state.read = null; state.status = null; state.signature = '';
  clearResult(state);
  state.doc.getElementById('keeper-care-assistance')?.replaceChildren();
  for (const node of state.doc.querySelectorAll('[data-keeper-care-profile]')) node.remove();
}
function quotaReason(state) {
  const calls = state.status?.usage?.calls, limit = state.status?.daily_limit;
  if (state.read) return 'Refreshing shared provider usage. Wait before sending another request.';
  if (!Number.isSafeInteger(calls) || !Number.isSafeInteger(limit)) return 'Shared provider usage is unavailable. Reopen Residents & Care before sending.';
  if (limit - calls < 2) return 'Fewer than 2 shared provider requests remain today. You can still use an already reviewed draft, edit manually and Save.';
  if (state.status?.cooldown_remaining_seconds > 0) return 'A shared account cooldown applies. Reopen Residents & Care after the wait before sending again.';
  return '';
}
function usageCopy(state) {
  if (state.read) return 'Refreshing shared daily provider usage… No new request can be sent until the saved status is available.';
  const usage = state.status;
  const count = Number.isSafeInteger(usage?.usage?.calls) && Number.isSafeInteger(usage?.daily_limit)
    ? `${usage.usage.calls} of ${usage.daily_limit} shared daily requests used.` : 'Shared daily provider usage is unavailable.';
  return `${count} A care action uses up to 2 requests. Native search may have separate charges; this is not a spending limit.`;
}
function updateTargets(state) {
  const select = state.doc.getElementById('keeper-care-target'); if (!select) return;
  const candidate = careCandidates(state.ports.getContext().baseline, profiles(state)).find(c => c.resident_id === state.doc.getElementById('keeper-care-species')?.value);
  select.replaceChildren(careNode(state.doc, 'option', candidate?.blanks.length ? 'Choose an empty matching profile' : 'Create one new unassigned profile'));
  select.firstElementChild.value = '';
  for (const p of candidate?.blanks || []) { const option = careNode(state.doc, 'option', `${p.species} · ${p.id}`); option.value = p.id; select.append(option); }
  select.disabled = !candidate?.blanks.length;
}
function remountComparison(state) {
  const c = state.captured, host = state.actionHost;
  if (c?.action !== 'compare' || !host || !capturedContextCurrent(state, c)) return;
  const card = [...state.doc.querySelectorAll('#care-profiles .care-profile-card')].find(node => node.dataset.careProfileId === c.profile_id);
  if (!card || host.parentElement === card) return;
  // Manual profile additions rebuild cards. Keep this exact action subtree, including a held
  // request's progress/Cancel control, attached to its stable profile identity without refocusing.
  card.querySelector('[data-keeper-care-profile]')?.remove();
  card.append(host);
}
export function refreshKeeperCare(ctx) {
  const state = instances.get(ctx); if (!state) return;
  const host = state.doc.getElementById('keeper-care-assistance'); if (!host) return;
  remountComparison(state);
  const usage = host.querySelector('[data-keeper-care-usage]'); if (usage) usage.textContent = usageCopy(state);
  const qualified = ready(state) && careQualified(state.status);
  // An external visibility/AI change closes new actions but never erases paid results or manual drafts.
  for (const button of state.doc.querySelectorAll('[data-keeper-care-action]')) {
    button.disabled = button.dataset.keeperCareAction === 'cancel' ? false : !qualified || state.busy;
  }
  const currentHost = state.actionHost;
  const paused = !experimentalFeatureEnabled(ctx, 'keeper_ai') && currentHost
    && (state.busy || state.result || currentHost.querySelector(':scope > [data-keeper-care-status]'));
  const pauseNotice = currentHost?.querySelector('[data-keeper-care-paused]');
  if (paused && !pauseNotice) {
    const notice = careNode(state.doc, 'p', 'New Keeper AI actions are paused while this setting is off or unverified. Your manual drafts are unchanged.', 'keeper-care-notice');
    notice.dataset.keeperCarePaused = '';
    notice.setAttribute('role', 'status');
    currentHost.prepend(notice);
  } else if (!paused) pauseNotice?.remove();
  const choice = host.querySelector('.keeper-care-choice');
  if (choice) choice.hidden = !qualified;
  if (!qualified) {
    if (!state.result && !state.busy && !paused) {
      state.signature = '';
      if (ready(state) && hostedProvider(state.status?.provider)) {
        if (host.textContent !== CARE_UNAVAILABLE) host.replaceChildren(careNode(state.doc, 'p', CARE_UNAVAILABLE, 'keeper-care-notice'));
      } else host.replaceChildren();
      for (const node of state.doc.querySelectorAll('[data-keeper-care-profile]')) node.remove();
    }
    return;
  }
  const context = state.ports.getContext();
  const candidates = careCandidates(context.baseline, profiles(state));
  const signature = JSON.stringify([candidates, context.scopeId, context.epoch, state.status.model, state.status.provider]);
  if (signature !== state.signature && !state.busy && !state.result) {
    state.signature = signature; host.replaceChildren(); host.dataset.keeperCareHost = '';
    const heading = careNode(state.doc, 'h4', 'Research a missing care profile');
    heading.append(careNode(state.doc, 'span', 'Experimental', 'experimental-badge')); host.append(heading);
    host.append(careNode(state.doc, 'p', `${providerName(state)} · ${state.status.model} · HIGH reasoning. One saved active species per request. Nothing runs automatically.`, 'keeper-care-meta'));
    const usage = careNode(state.doc, 'p', usageCopy(state), 'keeper-care-notice'); usage.dataset.keeperCareUsage = ''; host.append(usage);
    const missing = candidates.filter(c => !c.existing.length);
    if (missing.length) {
      const group = careNode(state.doc, 'div', undefined, 'keeper-care-choice');
      for (const [id, label] of [['keeper-care-species', 'Saved species to research'], ['keeper-care-target', 'Draft destination']]) {
        const field = careNode(state.doc, 'div', undefined, 'form-group');
        const text = careNode(state.doc, 'label', label); text.htmlFor = id;
        const select = careNode(state.doc, 'select', undefined, 'custom-select'); select.id = id; select.dataset.dirtyIgnore = 'true'; select.dataset.draftPolicy = 'ignore';
        if (id === 'keeper-care-species') for (const c of missing) { const option = careNode(state.doc, 'option', c.species); option.value = c.resident_id; select.append(option); }
        field.append(text, select); group.append(field);
      }
      group.append(careButton(state.doc, 'Research care profile', 'draft')); host.append(group); updateTargets(state);
    } else host.append(careNode(state.doc, 'p', 'No missing species profiles for saved active residents.', 'keeper-care-notice'));
    if (candidates.some(c => c.existing.length)) host.append(careNode(state.doc, 'p', 'Matching guidance already exists, including unassigned profiles. Use the resident’s Care Profile control to assign it manually; research will not create a duplicate.', 'keeper-care-notice'));
  }
  for (const profile of comparableProfiles(context.baseline)) {
    const card = [...state.doc.querySelectorAll('#care-profiles .care-profile-card')].find(n => n.dataset.careProfileId === profile.id);
    if (!card || card.querySelector('[data-keeper-care-profile]')) continue;
    const slot = careNode(state.doc, 'div', undefined, 'keeper-care-comparison');
    slot.dataset.keeperCareProfile = profile.id; slot.dataset.keeperCareHost = '';
    slot.append(careButton(state.doc, 'Compare saved sheet with sources', 'compare', profile.id));
    slot.append(careNode(state.doc, 'p', 'Read-only Supported, Conflicting and Unresolved findings. Relevant species, sheet or assignment edits must be saved first.', 'keeper-care-meta')); card.append(slot);
  }
  if (state.captured && state.result) {
    const use = state.doc.querySelector('[data-keeper-care-action="use"]');
    if (use) use.disabled = !adoptable(state, state.captured);
  }
}
export function enterKeeperCare(ctx) {
  const state = instances.get(ctx); if (!state || !ready(state)) return Promise.resolve();
  if (state.read) return state.read.promise;
  const version = state.version, context = state.ports.getContext(), controller = new AbortController();
  const promise = Promise.resolve().then(() => {
    if (!controller.signal.aborted && ready(state)) return state.ports.api.status({ signal: controller.signal });
  }).then(status => {
    const now = state.ports.getContext();
    if (status && state.version === version && now.scopeId === context.scopeId && now.epoch === context.epoch) state.status = status;
  }).catch(() => { if (state.version === version) state.status = null; }).finally(() => {
    if (state.read?.controller === controller) state.read = null; refreshKeeperCare(ctx);
  });
  state.read = { controller, promise }; refreshKeeperCare(ctx); return promise;
}
async function runAction(state, button) {
  const action = button.dataset.keeperCareAction, host = button.closest('[data-keeper-care-host]');
  if (action === 'cancel') {
    state.controller?.abort(); state.actionVersion++; state.busy = false; button.remove(); host.removeAttribute('aria-busy');
    careFeedback(state.doc, host, 'Stopped waiting for this request. A request already sent may still finish remotely and incur provider or search charges. No draft was applied.');
    refreshKeeperCare(state.ctx); void enterKeeperCare(state.ctx); return;
  }
  if (!ready(state) || !careQualified(state.status) || state.busy || !host) return;
  if (action === 'use') {
    const c = state.captured;
    if (!c || !state.result || state.result.disposition !== 'draft_ready' || !adoptable(state, c)) return;
    try {
      const researchProvenance = await provenanceFromCareResult(state.result);
      if (!adoptable(state, c) || !state.ports.stageDraft(state.result, { ...c, researchProvenance })) return;
      clearResult(state); state.signature = ''; refreshKeeperCare(state.ctx);
      careFeedback(state.doc, host, 'Draft staged in one care profile. Review and edit, then Save. Assignments, targets, schedules and other drafts are unchanged.');
    } catch { careFeedback(state.doc, host, 'This browser could not bind research attribution securely. Nothing was staged. Use an updated browser with secure SHA-256 support.'); }
    return;
  }
  const quota = quotaReason(state); if (quota) { careFeedback(state.doc, host, quota); return; }
  const context = state.ports.getContext();
  const candidate = action === 'draft' ? careCandidates(context.baseline, profiles(state)).find(c => c.resident_id === state.doc.getElementById('keeper-care-species')?.value && !c.existing.length) : null;
  const profile = action === 'compare' ? comparableProfiles(context.baseline).find(p => p.id === button.dataset.keeperCareId) : null;
  if (!candidate && !profile) return;
  const target = candidate?.blanks.length ? state.doc.getElementById('keeper-care-target')?.value : null;
  if (candidate?.blanks.length && !candidate.blanks.some(p => p.id === target)) { careFeedback(state.doc, host, 'Choose explicitly which empty matching profile should receive this draft.'); return; }
  const values = { action, species: candidate?.species || profile.species.trim(), resident_id: candidate?.resident_id, profile_id: profile?.id, targetProfileId: target || null };
  if (relevantSnapshot(state, values) !== relevantSnapshot(state, values, true)) { careFeedback(state.doc, host, 'Save relevant species, care-sheet and assignment edits before requesting research. Unrelated drafts can stay unsaved.'); return; }
  clearResult(state);
  const c = { ...context, ...values, version: state.version, actionVersion: state.actionVersion, stale: false,
    contextEpoch: context.baseline.context_epoch, savedFingerprint: relevantSnapshot(state, values, true),
    provider: providerIdOf(state.status), model: state.status.model, draftFingerprint: relevantSnapshot(state, values) };
  state.captured = c; state.actionHost = host; state.busy = true; host.setAttribute('aria-busy', 'true'); refreshKeeperCare(state.ctx);
  let sent = false;
  try {
    const consent = await state.ports.showConfirmDialog({ title: `${action === 'draft' ? 'Research care for' : 'Compare saved care for'} ${c.species}?`,
      message: `${providerName(state)} · ${c.model} · HIGH reasoning. Up to 2 shared provider HTTP requests; native search may incur separate charges. ${action === 'compare' ? 'Only this species and its saved sheet are sent. Findings are read only and never saved as verdicts.' : `Only this saved species is sent. Use Draft would ${target ? `fill the chosen empty profile “${target}”` : 'create one new unassigned profile'}; normal Save is separate.`} Notes, photos and unrelated records are excluded. Check applicability, uncertainty and source quality yourself. AI can make mistakes; this is not veterinary advice.`,
      confirmLabel: 'Send this request', cancelLabel: 'Cancel', variant: 'primary' });
    if (!consent || !adoptable(state, c)) return;
    const expectedHash = profile ? await careSheetSha256(profile.care_sheet) : null;
    if (!adoptable(state, c)) return;
    state.controller = new AbortController(); sent = true;
    host.append(careButton(state.doc, 'Cancel request', 'cancel'));
    careFeedback(state.doc, host, `Researching with ${providerName(state)} native search… Your saved sheet and manual drafts are unchanged. Cancelling stops waiting, not necessarily remote processing or charges.`);
    const result = await state.ports.api[action]({ scopeId: c.scopeId, signal: state.controller.signal,
      body: { species: c.species, context_epoch: c.baseline.context_epoch, consent: true,
        ...(action === 'draft' ? { resident_id: c.resident_id, ...(target ? { target_profile_id: target } : {}) }
          : { profile_id: c.profile_id, expected_content_sha256: expectedHash }) } });
    if (!current(state, c)) return;
    if (!validCareResult(result, c) || !renderCareResult(state.doc, host, result)) throw Object.assign(new Error('Invalid result'), { code: 'CARE_INVALID_RESPONSE' });
    state.result = result;
    careFeedback(state.doc, host, c.stale ? 'Research received. Relevant edits changed during this request; the result remains view-only. Nothing was staged.' : action === 'draft' ? 'Draft ready below. Review its sources before using it.' : 'Read-only findings ready below. No changes were applied.');
  } catch (error) {
    if (state.version === c.version && state.actionVersion === c.actionVersion) careFeedback(state.doc, host, keeperCareErrorCopy(error));
  } finally {
    if (state.version === c.version && state.actionVersion === c.actionVersion) {
      state.busy = false; state.controller = null; host.removeAttribute('aria-busy'); host.querySelector('[data-keeper-care-action="cancel"]')?.remove();
      if (!sent) careFeedback(state.doc, host, 'Nothing was sent. Your drafts are unchanged.');
      refreshKeeperCare(state.ctx); if (sent) void enterKeeperCare(state.ctx);
    }
  }
}
export function bindKeeperCare(ctx, ports, { signal } = {}) {
  if (!instances.has(ctx)) initKeeperCare(ctx, ports);
  const state = instances.get(ctx); if (state.binding && !state.binding.aborted || signal?.aborted) return;
  const binding = new AbortController(); state.binding = binding.signal; signal?.addEventListener('abort', () => binding.abort(), { once: true });
  state.doc.getElementById('settings-care-profiles-section')?.addEventListener('click', event => {
    const button = event.target.closest('[data-keeper-care-action]'); if (button && !button.disabled) void runAction(state, button);
  }, { signal: binding.signal });
  state.doc.getElementById('keeper-care-assistance')?.addEventListener('change', event => { if (event.target.id === 'keeper-care-species') updateTargets(state); }, { signal: binding.signal });
  const edited = event => {
    if (event.target.closest('[data-keeper-care-host]')) return;
    const c = state.captured;
    if (c && relevantSnapshot(state, c) !== c.draftFingerprint) {
      c.stale = true;
      const use = state.doc.querySelector('[data-keeper-care-action="use"]'); if (use) use.disabled = true;
      if (state.result) careFeedback(state.doc, use?.closest('[data-keeper-care-host]') || state.doc.getElementById('keeper-care-assistance'), 'Relevant species, sheet or assignment edits changed. This research remains view-only, even if you revert the edits. Nothing was staged.');
    }
    refreshKeeperCare(ctx);
  };
  for (const event of ['input', 'change']) state.doc.getElementById('baseline-form')?.addEventListener(event, edited, { signal: binding.signal });
}
