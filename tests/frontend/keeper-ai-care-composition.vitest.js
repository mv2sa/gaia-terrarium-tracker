import { webcrypto } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadApp, loadAppModules, lastLoadedFetchMock } from './helpers/load-app.js';
import { CARE_CONTRACT } from '../../public/app/features/residents/keeper-care-model.js';

const flush = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const edit = (node, value) => { node.value = value; node.dispatchEvent(new Event('input', { bubbles: true })); };
const result = action => {
  const supports = [{ start_byte: 0, end_byte: 9, source_ids: ['O1'] }];
  return { action, disposition: action === 'draft' ? 'draft_ready' : 'review_only', species: 'Species A', profile_id: action === 'compare' ? 'profile-saved' : null,
    content: 'Synthetic care result for review only.', sources: [{ id: 'O1', title: 'Synthetic source', uri: 'https://example.edu/care', verified_publisher: false }], supports,
    presentation: { provider: 'openai', citations: supports }, provenance: { provider: 'OpenAI', model: 'synthetic', model_version: null,
      thinking_level: 'HIGH', contract_version: CARE_CONTRACT, generated_at: '2026-11-16T00:00:00Z' },
    usage: { prompt_tokens: 10, tool_input_tokens: null, output_tokens: 20, thinking_tokens: 10, total_tokens: 30 }, context: { fingerprint: 'synthetic' } };
};

describe('Keeper care shell composition', () => {
  let app, modules, ctx, state;
  beforeEach(async () => {
    app = await loadApp('?tab=tab-settings&terrarium=habitat'); modules = await loadAppModules();
    vi.stubGlobal('crypto', webcrypto);
    ctx = (await import('../../public/app/runtime-context.js')).appContext;
    state = ctx.state;
    document.body.innerHTML = '<button class="tab-btn active" data-tab="tab-settings">Settings</button><div id="tab-settings"><form id="baseline-form"><div id="resident-roster"></div><textarea id="unrelated-notes">Keeper draft</textarea><div id="settings-care-profiles-section"><button id="btn-add-care-profile" type="button">Add</button><div id="keeper-care-assistance"></div><div id="care-profiles"></div><textarea id="care-sheet"></textarea></div></form></div>';
    modules.init(ctx);
    (await import('../../public/app/features/residents/keeper-care.js')).bindKeeperCare(ctx);
    const baseline = { context_epoch: 'a'.repeat(64), residents: [{ id: 'r', species: 'Synthetic species', active: true, care_profile_id: '' }], care_profiles: [] };
    app.__setCurrentBaselineForTest(baseline);
    Object.assign(state, { auth: { enabled: true, authenticated: true, userId: 'owner', role: 'owner' }, activeTerrarium: 'habitat', baselineFormTerrarium: 'habitat', activeSettingsSubPage: 'residents-care', experimentalFeatures: { features: { keeper_ai: true } } });
    modules.renderCareProfiles(baseline);
    lastLoadedFetchMock.mockImplementation(async url => ({ ok: true, status: 200, json: async () => ({ configured: true, enabled: true, validated: true, provider: 'openai', model: 'synthetic', daily_limit: 20, usage: { calls: 0 }, capabilities: { care: { ready: true, validation_state: 'validated', thinking_level: 'HIGH', contract_version: CARE_CONTRACT } } }) }));
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  async function realRoster(action = 'compare') {
    const saved = { context_epoch: 'a'.repeat(64), primary_resident_id: 'resident-2', residents: [
      { id: 'resident-1', name: 'First', species: 'Species A', active: true, care_profile_id: action === 'compare' ? 'profile-saved' : '' },
      { id: 'resident-2', name: 'Primary', species: 'Species A', active: true, care_profile_id: action === 'compare' ? 'profile-saved' : '' }
    ], care_profiles: [
      ...(action === 'compare' ? [{ id: 'profile-saved', species: 'Species A', care_sheet: 'Saved guidance', source: 'keeper' }] : []),
      { id: 'profile-other', species: 'Species B', care_sheet: 'Other guidance', source: 'keeper', environment_targets: { humidity: 60 }, notes: ['Retain'] }
    ] };
    app.__setCurrentBaselineForTest(saved);
    const residents = await import('../../public/app/features/residents/index.js');
    residents.init(ctx); residents.setupCareSheetControls();
    residents.renderResidentRoster(saved); residents.renderCareProfiles(saved);
    const status = { configured: true, enabled: true, validated: true, provider: 'openai', model: 'synthetic', daily_limit: 20, usage: { calls: 0 },
      capabilities: { care: { ready: true, validation_state: 'validated', thinking_level: 'HIGH', contract_version: CARE_CONTRACT } } };
    const api = { status: vi.fn().mockResolvedValue(status), draft: vi.fn().mockResolvedValue(result('draft')),
      compare: vi.fn().mockResolvedValue(result('compare')), test: vi.fn() };
    state.keeperCare.ports = { ...state.keeperCare.ports, api, showConfirmDialog: vi.fn().mockResolvedValue(true) };
    await ctx.actions.enterKeeperCare();
    return { saved, api };
  }
  it('registers cold care entry with one zero-provider status read and no automatic care send', async () => {
    await ctx.actions.enterKeeperCare();
    expect(lastLoadedFetchMock.mock.calls.filter(([url]) => String(url).includes('/keeper-ai/status'))).toHaveLength(1);
    expect(lastLoadedFetchMock.mock.calls.filter(([url]) => String(url).includes('/care/'))).toHaveLength(0);
    expect(document.querySelector('[data-keeper-care-action="draft"]')).not.toBeNull();
    expect(document.getElementById('keeper-care-assistance').textContent).toContain('OpenAI');
  });
  it('does not read or expose care when experimental visibility is unknown', async () => {
    state.experimentalFeatures = { features: { keeper_ai: null, blue_whale: true } };
    await ctx.actions.enterKeeperCare();
    expect(lastLoadedFetchMock.mock.calls.filter(([url]) => String(url).includes('/keeper-ai/status'))).toHaveLength(0);
    expect(document.querySelector('[data-keeper-care-action]')).toBeNull();
  });
  it('registers synchronous invalidation without touching manual fields', async () => {
    await ctx.actions.enterKeeperCare(); ctx.actions.invalidateKeeperCare();
    expect(document.getElementById('keeper-care-assistance').children).toHaveLength(0);
    expect(document.getElementById('btn-add-care-profile')).not.toBeNull();
  });
  it.each(['draft', 'compare'])('admits clean %s with primary-first real roster presentation, while relevant edits still block', async action => {
    const { saved, api } = await realRoster(action);
    const rows = [...document.querySelectorAll('#resident-roster .resident-card')];
    expect(rows.map(row => row.dataset.residentId)).toEqual(['resident-2', 'resident-1']);
    expect(saved.residents.map(resident => resident.id)).toEqual(['resident-1', 'resident-2']);
    const button = () => document.querySelector(`[data-keeper-care-action="${action}"]`);
    const species = rows[1].querySelector('[data-resident-field="species"]');
    edit(species, 'Changed species'); button().click(); await flush();
    expect(api[action]).not.toHaveBeenCalled(); expect(document.body.textContent).toContain('Save relevant');
    edit(species, 'Species A');
    const assignment = rows[0].querySelector('[data-resident-field="care_profile_id"]');
    const original = assignment.value; assignment.value = original ? '' : 'profile-other'; assignment.dispatchEvent(new Event('change', { bubbles: true }));
    button().click(); await flush(); expect(api[action]).not.toHaveBeenCalled();
    assignment.value = original; assignment.dispatchEvent(new Event('change', { bubbles: true }));
    button().click(); await vi.waitFor(() => expect(api[action]).toHaveBeenCalledTimes(1)); await flush();
    expect(document.querySelector('[data-keeper-care-result]')).not.toBeNull();
    expect([...document.querySelectorAll('#resident-roster .resident-card')].map(row => row.dataset.residentId)).toEqual(['resident-2', 'resident-1']);
    edit(species, 'Changed species'); edit(species, 'Species A');
    expect(state.keeperCare.captured.stale).toBe(true);
    if (action === 'draft') expect(document.querySelector('[data-keeper-care-action="use"]').disabled).toBe(true);
    else expect(document.querySelector('[data-keeper-care-action="use"]')).toBeNull();
  });
  it('compares care-profile fingerprints by identity without reordering differently rendered blank cards', async () => {
    const { saved, api } = await realRoster('draft');
    saved.care_profiles.unshift({ id: 'profile-z', species: 'Species A', care_sheet: '' }, { id: 'profile-a', species: 'Species A', care_sheet: '' });
    modules.renderCareProfiles({ ...saved, care_profiles: [...saved.care_profiles].reverse() });
    document.getElementById('keeper-care-target').value = 'profile-z';
    api.draft.mockResolvedValue({ ...result('draft'), profile_id: 'profile-z' });
    document.querySelector('[data-keeper-care-action="draft"]').click();
    await vi.waitFor(() => expect(api.draft).toHaveBeenCalledTimes(1)); await flush();
    expect(document.querySelector('[data-keeper-care-result]')).not.toBeNull();
    expect([...document.querySelectorAll('.care-profile-card')].map(card => card.dataset.careProfileId)).toEqual(['profile-other', 'profile-a', 'profile-z']);
    expect(saved.care_profiles.map(profile => profile.id)).toEqual(['profile-z', 'profile-a', 'profile-other']);
  });
  it('preserves a completed comparison by stable profile identity through real Add Care Profile', async () => {
    const { saved, api } = await realRoster(); const originalSaved = JSON.stringify(saved);
    document.querySelector('[data-keeper-care-action="compare"]').click();
    await vi.waitFor(() => expect(document.querySelector('[data-keeper-care-result]')).not.toBeNull()); await flush();
    const oldCard = document.querySelector('[data-care-profile-id="profile-saved"]');
    const host = oldCard.querySelector('[data-keeper-care-profile]'), paid = host.querySelector('[data-keeper-care-result]');
    const unrelated = document.querySelector('[data-care-profile-id="profile-other"] textarea'); edit(unrelated, 'Unrelated sheet draft');
    edit(document.getElementById('unrelated-notes'), 'Unrelated notes draft');
    document.getElementById('btn-add-care-profile').click();
    const replacement = document.querySelector('[data-care-profile-id="profile-saved"]');
    expect(replacement).not.toBe(oldCard); expect(host.parentElement).toBe(replacement);
    expect(host.querySelector('[data-keeper-care-result]')).toBe(paid); expect(paid.isConnected).toBe(true);
    expect(document.querySelectorAll('[data-keeper-care-result]')).toHaveLength(1);
    expect(document.querySelector('[data-care-profile-id="profile-other"] textarea').value).toBe('Unrelated sheet draft');
    expect(document.getElementById('unrelated-notes').value).toBe('Unrelated notes draft');
    expect(document.activeElement).toBe(document.querySelector('.care-profile-card:last-child [data-care-profile-field="species"]'));
    expect(JSON.stringify(saved)).toBe(originalSaved); expect(api.compare).toHaveBeenCalledTimes(1);
  });
  it('remounts held comparison progress and publishes only in its current card without taking newer focus or scroll', async () => {
    const { saved, api } = await realRoster(); const originalSaved = JSON.stringify(saved), gate = deferred(); api.compare.mockReturnValue(gate.promise);
    document.querySelector('[data-keeper-care-action="compare"]').click();
    await vi.waitFor(() => expect(api.compare).toHaveBeenCalledTimes(1));
    const oldCard = document.querySelector('[data-care-profile-id="profile-saved"]'), host = oldCard.querySelector('[data-keeper-care-profile]');
    const progress = host.querySelector('[data-keeper-care-status]');
    edit(document.querySelector('[data-care-profile-id="profile-other"] textarea'), 'Other unsaved sheet');
    document.getElementById('btn-add-care-profile').click();
    const replacement = document.querySelector('[data-care-profile-id="profile-saved"]');
    expect(replacement).not.toBe(oldCard); expect(host.parentElement).toBe(replacement);
    expect(host.getAttribute('aria-busy')).toBe('true'); expect(host.querySelector('[data-keeper-care-status]')).toBe(progress);
    expect(host.querySelector('[data-keeper-care-action="cancel"]')).not.toBeNull();
    const focus = document.getElementById('unrelated-notes'); focus.focus(); const scrollCalls = window.scrollTo.mock.calls.length;
    gate.resolve(result('compare')); await vi.waitFor(() => expect(host.querySelector('[data-keeper-care-result]')).not.toBeNull()); await flush();
    expect(host.isConnected).toBe(true); expect(host.hasAttribute('aria-busy')).toBe(false);
    expect(host.querySelector('[data-keeper-care-action="cancel"]')).toBeNull(); expect(state.keeperCare.busy).toBe(false);
    expect(document.activeElement).toBe(focus); expect(window.scrollTo).toHaveBeenCalledTimes(scrollCalls);
    expect(document.querySelector('[data-care-profile-id="profile-other"] textarea').value).toBe('Other unsaved sheet');
    expect(JSON.stringify(saved)).toBe(originalSaved); expect(api.compare).toHaveBeenCalledTimes(1);
  });
  it('does not remount an invalidated held comparison or publish its late result after Add Care Profile', async () => {
    const { api } = await realRoster(); const gate = deferred(); api.compare.mockReturnValue(gate.promise);
    document.querySelector('[data-keeper-care-action="compare"]').click(); await vi.waitFor(() => expect(api.compare).toHaveBeenCalledTimes(1));
    const oldHost = document.querySelector('[data-keeper-care-profile]');
    document.getElementById('btn-add-care-profile').click(); ctx.actions.invalidateKeeperCare();
    document.getElementById('btn-add-care-profile').click(); await ctx.actions.enterKeeperCare();
    gate.resolve(result('compare')); await flush();
    expect(oldHost.isConnected).toBe(false); expect(document.querySelector('[data-keeper-care-result]')).toBeNull();
    expect(document.querySelector('[data-keeper-care-action="cancel"]')).toBeNull(); expect(state.keeperCare.result).toBeNull();
    expect(state.keeperCare.actionHost).toBeNull(); expect(api.compare).toHaveBeenCalledTimes(1);
  });
  it('lets a dispatched care comparison settle after external Keeper Off without a new status read or send', async () => {
    const { saved, api } = await realRoster();
    const pending = deferred(), originalSaved = JSON.stringify(saved);
    api.compare.mockReturnValue(pending.promise);
    const compare = document.querySelector('[data-keeper-care-action="compare"]');
    compare.click();
    await vi.waitFor(() => expect(api.compare).toHaveBeenCalledTimes(1));
    state.experimentalFeatures.features = { keeper_ai: false, blue_whale: true };
    ctx.actions.syncExperimentalKeeperAvailability(false);
    expect(compare.disabled).toBe(true);
    expect(document.querySelector('[data-keeper-care-paused]').textContent).toContain('New Keeper AI actions are paused');
    pending.resolve(result('compare'));
    await vi.waitFor(() => expect(document.querySelector('[data-keeper-care-result]')).not.toBeNull());
    expect(compare.disabled).toBe(true);
    expect(api.compare).toHaveBeenCalledTimes(1);
    expect(api.status).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(saved)).toBe(originalSaved);
  });
});
