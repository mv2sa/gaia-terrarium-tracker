import { webcrypto } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initKeeperCare, bindKeeperCare, enterKeeperCare, invalidateKeeperCare } from '../../public/app/features/residents/keeper-care.js';
import { careCandidates, comparableProfiles, safeCareHref, validCareResult } from '../../public/app/features/residents/keeper-care-model.js';
import { init as initProfiles, renderCareProfiles, stageKeeperCareDraft } from '../../public/app/features/residents/care-profiles.js';
import { escapeHtml, escapeAttr } from '../../public/app/domain/html-escape.js';
import { snapshotFormFields } from '../../public/app/features/settings/state.js';
import { careSheetSha256, provenanceFromCareResult, readCardResearch, careMarkdownWithAttribution } from '../../public/app/domain/care-research-provenance.js';
import { normalizedCareProfilesForClient } from '../../public/app/features/residents/model.js';

const status = () => ({ provider: 'google', configured: true, enabled: true, validated: true, model: 'care-model', usage: { calls: 3 }, daily_limit: 20,
  capabilities: { care: { ready: true, validation_state: 'validated', thinking_level: 'HIGH', contract_version: 'keeper-ai-care-v2' } } });
const baseline = () => ({ context_epoch: 'saved-epoch', residents: [
  { id: 'r1', species: 'Species A', active: true, care_profile_id: '' },
  { id: 'r2', species: 'Species B', active: true, care_profile_id: 'p2' }
], care_profiles: [{ id: 'p2', species: 'Species B', care_sheet: 'Saved sheet B', common_name: '', source: 'keeper', environment_targets: { humidity: 60 }, notes: ['manual context'] }] });
const dto = (action = 'draft', species = 'Species A') => ({ action, disposition: action === 'draft' ? 'draft_ready' : 'review_only', species, profile_id: action === 'compare' ? 'p2' : null,
  content: '  # Native résumé 🦎\nUncertain evidence — keep both views.\n ',
  sources: [{ id: 'G1', title: 'Example university', uri: 'https://university.example.edu/care', verified_publisher: false }],
  supports: [{ start_byte: 2, end_byte: 10, source_ids: ['G1'] }],
  presentation: { provider: 'google', search_suggestions: '<div><a href="https://www.google.com/search?q=species" target="_blank">Search species</a></div>' },
  provenance: { provider: 'Google', model: 'care-model', model_version: null, thinking_level: 'HIGH', generated_at: '2026-11-07T12:00:00Z', contract_version: 'keeper-ai-care-v2' },
  usage: { prompt_tokens: 10, tool_input_tokens: 2, output_tokens: 20, thinking_tokens: 30, total_tokens: 62 }, context: { fingerprint: 'server-context' } });
const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
let abort;
function fixture(overrides = {}) {
  const saved = baseline();
  document.body.innerHTML = `<form id="baseline-form"><div id="resident-roster">${saved.residents.map(r => `<div class="resident-card" data-resident-id="${r.id}"><input data-resident-field="species" value="${r.species}"><select data-resident-field="care_profile_id"><option value="">None</option><option value="p2"${r.care_profile_id ? ' selected' : ''}>B</option></select></div>`).join('')}</div><input id="manual-target" value="keeper target"><textarea id="manual-notes">private manual draft</textarea><div id="settings-care-profiles-section"><button id="btn-add-care-profile" type="button">Add Care Profile</button><div id="keeper-care-assistance"></div><div id="care-profiles"></div><textarea id="care-sheet"></textarea></div></form>`;
  let context = { scopeId: 'custom', epoch: 1, baseline: saved, isOwner: true, canUseProvider: true, isDemo: false, settingsLoaded: true, settingsBusy: false, ...overrides };
  const ctx = { state: { activeTerrarium: 'custom', currentBaseline: saved, auth: { role: 'owner' }, experimentalFeatures: { features: { keeper_ai: true } } }, deps: { document, escapeHtml, escapeAttr }, actions: {} };
  initProfiles(ctx); renderCareProfiles(saved);
  const ports = { api: { status: vi.fn().mockResolvedValue(status()), draft: vi.fn().mockResolvedValue(dto()), compare: vi.fn().mockResolvedValue(dto('compare', 'Species B')), test: vi.fn() },
    getContext: () => context, getDraftFingerprint: () => JSON.stringify(snapshotFormFields(document.getElementById('baseline-form'))),
    stageDraft: vi.fn((result, captured) => stageKeeperCareDraft(ctx, result, captured)), showConfirmDialog: vi.fn().mockResolvedValue(true) };
  initKeeperCare(ctx, ports); abort = new AbortController(); bindKeeperCare(ctx, ports, { signal: abort.signal });
  return { ctx, ports, saved, setContext: next => { context = { ...context, ...next }; } };
}
const click = action => document.querySelector(`[data-keeper-care-action="${action}"]`)?.click();
const edit = (node, value) => { node.value = value; node.dispatchEvent(new Event('input', { bubbles: true })); };
beforeEach(() => { vi.stubGlobal('crypto', webcrypto); });
afterEach(() => { abort?.abort(); document.body.replaceChildren(); vi.unstubAllGlobals(); });

describe('saved species, consent and action-local care research', () => {
  it.each([{ canUseProvider: false }, { isDemo: true }, { settingsLoaded: false }])('never reads or sends in excluded context %j', async overrides => {
    const { ctx, ports } = fixture(overrides); await enterKeeperCare(ctx);
    expect(ports.api.status).not.toHaveBeenCalled(); expect(document.querySelector('[data-keeper-care-action]')).toBeNull();
  });
  it('fails closed on experiments Off/Unknown and AI Off/Unknown', async () => {
    const { ctx, ports } = fixture(); ctx.state.experimentalFeatures.features.keeper_ai = false; await enterKeeperCare(ctx);
    expect(ports.api.status).not.toHaveBeenCalled(); ctx.state.experimentalFeatures.features.keeper_ai = true;
    ports.api.status.mockResolvedValue({ ...status(), enabled: false }); await enterKeeperCare(ctx);
    expect(document.querySelector('[data-keeper-care-action]')).toBeNull();
    ports.api.status.mockRejectedValue(new Error('private')); await enterKeeperCare(ctx);
    expect(document.querySelector('[data-keeper-care-action]')).toBeNull();
  });
  it.each(['azure_foundry', 'opencode_zen', 'openrouter'])('preserves manual care without offering AI actions for %s', async provider => {
    const { ctx, ports } = fixture();
    ports.api.status.mockResolvedValue({ ...status(), provider, capabilities: { care: { ready: false, validation_state: 'unsupported' } } });
    await enterKeeperCare(ctx);
    expect(document.getElementById('keeper-care-assistance').textContent).toContain('AI Care research and comparison aren’t available with this provider. Manual care is still available.');
    expect(document.querySelector('[data-keeper-care-action]')).toBeNull();
    expect(document.querySelector('[data-care-profile-field="care_sheet"]').value).toBe('Saved sheet B');
    expect(document.getElementById('btn-add-care-profile').disabled).toBe(false);
    expect(ports.showConfirmDialog).not.toHaveBeenCalled();
    expect(ports.api.draft).not.toHaveBeenCalled(); expect(ports.api.compare).not.toHaveBeenCalled();
  });
  it('deduplicates exact active species and blocks existing unassigned nonblank guidance', () => {
    const saved = baseline(); saved.residents.push({ id: 'same', species: ' species a ', active: true }, { id: 'old', species: 'Other', active: false });
    saved.care_profiles.push({ id: 'unassigned', species: 'species a', care_sheet: 'existing' });
    expect(careCandidates(saved)).toHaveLength(2); expect(careCandidates(saved)[0].existing[0].id).toBe('unassigned');
    expect(comparableProfiles(saved).map(p => p.id)).toEqual(['p2']);
  });
  it('uses explicit consent once and makes zero provider calls on Cancel', async () => {
    const { ctx, ports } = fixture(); await enterKeeperCare(ctx); ports.showConfirmDialog.mockResolvedValue(false);
    click('draft'); await flush(); expect(ports.api.draft).not.toHaveBeenCalled(); expect(document.body.textContent).toContain('Nothing was sent');
  });
  it('sends one species, preserves native suggestions and inline source links without DOM injection', async () => {
    const { ctx, ports } = fixture(); await enterKeeperCare(ctx); click('draft'); await flush();
    expect(ports.api.draft).toHaveBeenCalledWith({ scopeId: 'custom', signal: expect.any(AbortSignal), body: { resident_id: 'r1', species: 'Species A', context_epoch: 'saved-epoch', consent: true } });
    expect(document.querySelector('.keeper-care-markdown a').href).toBe(dto().sources[0].uri);
    const frame = document.querySelector('iframe'); expect(frame.getAttribute('sandbox')).not.toMatch(/allow-scripts|allow-same-origin/);
    expect(frame.srcdoc).toContain(dto().presentation.search_suggestions); expect(document.querySelector('[data-keeper-care-result] script')).toBeNull();
  });
  it('blocks comparison with relevant unsaved edits; clean comparison sends SHA256, never client sheet bytes', async () => {
    const { ctx, ports } = fixture(); await enterKeeperCare(ctx);
    const sheet = document.querySelector('[data-care-profile-field="care_sheet"]'); edit(sheet, 'private unsaved'); click('compare'); await flush();
    expect(ports.api.compare).not.toHaveBeenCalled(); expect(document.body.textContent).toContain('Save relevant');
    edit(sheet, 'Saved sheet B'); click('compare'); await vi.waitFor(() => expect(ports.api.compare).toHaveBeenCalledTimes(1)); await flush();
    expect(ports.api.compare.mock.calls[0][0].body).toEqual({ profile_id: 'p2', species: 'Species B', expected_content_sha256: await careSheetSha256('Saved sheet B'), context_epoch: 'saved-epoch', consent: true });
    expect(document.querySelector('[data-keeper-care-action="use"]')).toBeNull();
  });
  it('preserves paid results through unrelated edits and stages text and typed metadata in one unassigned card', async () => {
    const { ctx, ports, saved } = fixture(); await enterKeeperCare(ctx); click('draft'); await flush();
    edit(document.getElementById('manual-notes'), 'Unrelated private draft');
    const old = document.querySelector('.care-profile-card'); edit(old.querySelector('textarea'), 'Unrelated sheet draft');
    click('use'); await vi.waitFor(() => expect(ports.stageDraft).toHaveBeenCalledTimes(1));
    expect(document.querySelector('.care-profile-card')).toBe(old); expect(old.querySelector('textarea').value).toBe('Unrelated sheet draft');
    const staged = document.querySelector('.care-profile-card:last-child');
    expect(staged.querySelector('textarea').value).toBe(dto().content.trim());
    expect(readCardResearch(staged)).toMatchObject({ version: 1, provider: 'google', species: 'Species A', content_sha256: await careSheetSha256(dto().content), citations: [{ start_byte: 0, end_byte: 8, source_ids: ['G1'] }] });
    expect(saved.care_profiles).toHaveLength(1); expect(document.querySelector('[data-resident-field="care_profile_id"]').value).toBe('');
    expect(document.getElementById('manual-notes').value).toBe('Unrelated private draft');
  });
  it('requires explicit blank target selection and fills only that card', async () => {
    const { ctx, ports, saved } = fixture();
    saved.care_profiles.push({ id: 'empty1', species: 'Species A', care_sheet: '' }, { id: 'empty2', species: 'species a', care_sheet: '' });
    renderCareProfiles(saved); await enterKeeperCare(ctx); click('draft'); await flush(); expect(ports.api.draft).not.toHaveBeenCalled();
    document.getElementById('keeper-care-target').value = 'empty2'; ports.api.draft.mockResolvedValue({ ...dto(), profile_id: 'empty2' });
    click('draft'); await flush(); expect(ports.api.draft.mock.calls[0][0].body.target_profile_id).toBe('empty2');
    click('use'); await vi.waitFor(() => expect(ports.stageDraft).toHaveBeenCalledTimes(1));
    expect(document.querySelector('[data-care-profile-id="empty1"] textarea').value).toBe('');
    expect(document.querySelector('[data-care-profile-id="empty2"] textarea').value).toBe(dto().content.trim());
  });
  it('relevant ABA edits retain view-only result and permanently block Use Draft', async () => {
    const { ctx, ports } = fixture(); await enterKeeperCare(ctx); const pending = deferred(); ports.api.draft.mockReturnValue(pending.promise);
    click('draft'); await flush(); const species = document.querySelector('[data-resident-field="species"]');
    edit(species, 'Changed'); edit(species, 'Species A'); pending.resolve(dto()); await flush();
    expect(document.querySelector('[data-keeper-care-result]')).not.toBeNull(); expect(document.querySelector('[data-keeper-care-action="use"]').disabled).toBe(true);
    click('use'); expect(ports.stageDraft).not.toHaveBeenCalled();
  });
  it('explicit cancellation acknowledges remote charges and ignores a late result', async () => {
    const { ctx, ports } = fixture(); await enterKeeperCare(ctx); const pending = deferred(); ports.api.draft.mockReturnValue(pending.promise);
    click('draft'); await flush(); const signal = ports.api.draft.mock.calls[0][0].signal; click('cancel'); await flush();
    expect(signal.aborted).toBe(true); expect(document.body.textContent).toContain('incur provider or search charges');
    pending.resolve(dto()); await flush(); expect(document.querySelector('[data-keeper-care-result]')).toBeNull();
  });
  it('retains Use Draft at exhausted quota and preserves focus on completion', async () => {
    const { ctx, ports } = fixture(); await enterKeeperCare(ctx); ports.api.status.mockResolvedValue({ ...status(), usage: { calls: 20 } });
    const focus = document.getElementById('manual-notes'); focus.focus(); click('draft'); await flush(); expect(document.activeElement).toBe(focus);
    expect(document.querySelector('[data-keeper-care-usage]').textContent).toContain('20 of 20 shared daily requests used');
    click('use'); await vi.waitFor(() => expect(ports.stageDraft).toHaveBeenCalledTimes(1));
  });
  it('rejects stale scope without touching saved/manual data', async () => {
    const { ctx, ports, setContext } = fixture(); await enterKeeperCare(ctx); const pending = deferred(); ports.api.draft.mockReturnValue(pending.promise);
    click('draft'); await flush(); invalidateKeeperCare(ctx); setContext({ scopeId: 'other' }); pending.resolve(dto()); await flush();
    expect(document.querySelector('[data-keeper-care-result]')).toBeNull(); expect(ports.stageDraft).not.toHaveBeenCalled();
  });
});

describe('durable provenance and provider presentation', () => {
  it('hashes canonical trimmed text and rebases Unicode byte spans once', async () => {
    const result = dto(); result.content = ' \n🦎 café\n '; result.supports = [{ start_byte: 2, end_byte: 6, source_ids: ['G1'] }];
    const p = await provenanceFromCareResult(result); expect(p.content_sha256).toBe(await careSheetSha256('🦎 café'));
    expect(p.citations).toEqual([{ start_byte: 0, end_byte: 4, source_ids: ['G1'] }]);
    expect(normalizedCareProfilesForClient({ care_profiles: [{ id: 'x', research_provenance: p }] })[0].research_provenance).toEqual(p);
    const markdown = careMarkdownWithAttribution(result.content, p, result.species);
    expect(markdown).toContain('🦎 [G1] café');
    expect(markdown).toContain('### Research citations');
    expect(markdown).toContain(p.content_sha256);
    expect(markdown).toContain('https://university.example.edu/care');
  });
  it('detaches citations on species or content edit without rehash or automatic revival, tracks metadata removal', async () => {
    const { ctx, saved } = fixture(); const p = await provenanceFromCareResult(dto());
    saved.care_profiles[0] = { ...saved.care_profiles[0], species: 'Species A', care_sheet: dto().content.trim(), research_provenance: p };
    renderCareProfiles(saved); const card = document.querySelector('.care-profile-card'), sheet = card.querySelector('textarea');
    const before = snapshotFormFields(document.getElementById('baseline-form'));
    edit(card.querySelector('[data-care-profile-field="species"]'), ' Species A ');
    expect(readCardResearch(card)).toEqual(p);
    expect(snapshotFormFields(document.getElementById('baseline-form'))).toEqual(before);
    edit(sheet, 'Edited'); edit(sheet, dto().content.trim());
    expect(readCardResearch(card)).toEqual({ ...p, citations: [] });
    expect(snapshotFormFields(document.getElementById('baseline-form'))).not.toEqual(before);
    expect(careMarkdownWithAttribution(sheet.value, readCardResearch(card), 'Species A')).toContain('origin — edited');
    card.querySelector('.care-profile-provenance button').click(); expect(readCardResearch(card)).toBeNull();
    ctx.state.experimentalFeatures.features.keeper_ai = false; expect(card.textContent).not.toContain('OpenAI');
  });
  it('renders OpenAI native inline clickable citations with no Google widget and inclusive output accounting', async () => {
    const { ctx, ports } = fixture(); ports.api.status.mockResolvedValue({ ...status(), provider: 'openai' });
    const result = dto(); result.provenance.provider = 'OpenAI'; result.sources[0].id = 'O1'; result.supports[0].source_ids = ['O1']; result.presentation = { provider: 'openai', citations: result.supports }; result.usage.total_tokens = 32;
    ports.api.draft.mockResolvedValue(result); await enterKeeperCare(ctx); click('draft'); await flush();
    expect(document.querySelector('.keeper-care-markdown a')).not.toBeNull(); expect(document.querySelector('iframe')).toBeNull();
    expect(document.body.textContent).toContain('included in OpenAI output'); expect(ports.showConfirmDialog.mock.calls[0][0].message).toContain('OpenAI');
  });
  it('keeps an explicit review-only draft view-only without parsing native prose', async () => {
    const { ctx, ports } = fixture(); const result = dto(); result.disposition = 'review_only';
    result.content = 'Research outcome: More information needed\nIdentity remains unresolved. Native text can mention Draft for review without making this actionable.';
    ports.api.draft.mockResolvedValue(result); await enterKeeperCare(ctx); click('draft'); await flush();
    expect(document.querySelector('[data-keeper-care-result]')).not.toBeNull();
    expect(document.querySelector('[data-keeper-care-action="use"]')).toBeNull();
    expect(document.body.textContent).toContain('View-only uncertainty');
    click('use'); expect(ports.stageDraft).not.toHaveBeenCalled();
  });
  it.each([undefined, null, 'ready', true])('fails closed on missing or unknown disposition %j', disposition => {
    const result = dto(); result.disposition = disposition;
    expect(validCareResult(result, { action: 'draft', species: result.species, model: result.provenance.model })).toBe(false);
    const comparison = dto('compare', 'Species B'); comparison.disposition = 'draft_ready';
    expect(validCareResult(comparison, { action: 'compare', species: 'Species B', profile_id: 'p2', model: 'care-model' })).toBe(false);
  });
  it.each(['http://example.edu', 'javascript:alert(1)', 'https://127.0.0.1/x', 'https://[::1]/x', 'https://user:pass@example.edu', 'https://example.edu?api_key=secret', 'https://localhost/x'])('rejects unsafe source %s', href => expect(safeCareHref(href)).toBe(false));
  it('rejects mismatched provider, species and unsupported byte spans', () => {
    const c = { action: 'draft', species: 'Species A', model: 'care-model', provider: 'google' };
    expect(validCareResult(dto(), c)).toBe(true);
    for (const change of [r => { r.species = 'Other'; }, r => { r.provenance.provider = 'OpenAI'; }, r => { r.supports[0].end_byte = 99999; }]) {
      const result = dto(); change(result); expect(validCareResult(result, c)).toBe(false);
    }
  });
});
