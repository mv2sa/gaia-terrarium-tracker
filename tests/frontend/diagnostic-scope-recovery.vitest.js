import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { bindTroubleshooter, invalidateTroubleshooter, openDiagnosticTroubleshooter } from '../../public/app/features/troubleshooter/index.js';
import { bindFleetReview, refreshFleetReview } from '../../public/app/features/fleet-review/index.js';

const el = id => document.getElementById(id);
const action = name => document.querySelector(`[data-fleet-review-action="${name}"]`);
const reply = (body, status = 200) => ({ ok: status === 200, status, json: async () => body });
const item = {
  issue_key: 'camera:fern', evidence_fingerprint: 'fp', source: 'ka04', tier: 1, domain: 'camera',
  issue_type: 'camera_stale', severity: 'source_fault', terrarium_id: 'fern', enclosure_name: 'Fern', title: 'Frame stale'
};
const queue = {
  contract_version: 'fleet-review-v1', scope: 'real', items: [item, {
    ...item, source: 'buzz', issue_key: 'buzz:1', buzz_episode_id: 'ep1', buzz_revision: 3
  }], counts: { total_active: 2, tier1_active: 2 }, buzz: { enabled: true }
};
const step = { runbook_id: 'RB1', step_id: 'S1', in_app_target: 'overview', evidence_ids: ['D-01'] };
const session = { session_id: 'session', diagnostic_snapshot_hash: 'a'.repeat(64) };
const diagnostic = id => ({
  ...session, requested: { terrarium_id: id }, subsystems: [], facts: [], ai_eligible: true,
  symptoms: [{ runbook_id: 'RB1', terrarium_id: 'fern', enclosure_name: 'Fern' }],
  matched_runbooks: [{ runbook_id: 'RB1', steps: [step] }]
});

let ctx, fetch, navigateToTarget, controller;
beforeEach(() => {
  document.body.innerHTML = readFileSync('public/html/06-tab-report.html', 'utf8');
  fetch = vi.fn();
  navigateToTarget = vi.fn();
  ctx = {
    deps: { document, window, fetch },
    state: {
      activeTerrarium: 'orchid', auth: { enabled: true, authenticated: true, role: 'keeper', userId: 'example' },
      terrariumsRegistry: [{ id: 'orchid', name: 'Orchid' }, { id: 'fern', name: 'Fern' }],
      experimentalFeatures: { features: { keeper_ai: true } }
    },
    actions: { openDiagnosticTroubleshooter: options => openDiagnosticTroubleshooter(ctx, options) }
  };
  controller = new AbortController();
  bindFleetReview(ctx, {}, { signal: controller.signal });
  bindTroubleshooter(ctx, { navigateToTarget }, { signal: controller.signal });
});
afterEach(() => { controller.abort(); document.body.replaceChildren(); });

it('keeps fleet scope on rerun, labels all-scope links by symptom, and rejects another enclosure’s response', async () => {
  fetch.mockResolvedValueOnce(reply(queue)).mockResolvedValueOnce(reply(diagnostic('fern')))
    .mockResolvedValueOnce(reply(diagnostic('fern'))).mockResolvedValueOnce(reply(diagnostic(null)))
    .mockResolvedValueOnce(reply(diagnostic('orchid')));
  await refreshFleetReview(ctx);
  action('troubleshoot').click();
  const nav = () => document.querySelector('[data-troubleshooter-nav]');
  await vi.waitFor(() => expect(nav()).not.toBeNull());
  const run = el('btn-troubleshooter-inspect');
  run.click();
  await vi.waitFor(() => expect(run.disabled).toBe(false));
  expect(JSON.parse(fetch.mock.calls[2][1].body).terrarium_id).toBe('fern');
  expect(el('troubleshooter-scope').textContent).toContain('Fern');
  nav().click();
  expect(navigateToTarget).toHaveBeenCalledWith('overview', 'fern');
  el('troubleshooter-all-enclosures').click();
  expect(el('troubleshooter-scope').textContent).toContain('All enclosures');
  expect(el('troubleshooter-output').textContent).toContain('Fern');
  expect(nav().dataset.terrarium).toBe('fern');
  run.click();
  await vi.waitFor(() => expect(run.disabled).toBe(false));
  expect(JSON.parse(fetch.mock.calls[3][1].body)).not.toHaveProperty('terrarium_id');
  expect(el('troubleshooter-scope').textContent).toContain('All enclosures');
  expect(nav().textContent).toContain('Fern');
  expect(nav().dataset.terrarium).toBe('fern');
  el('troubleshooter-all-enclosures').click();
  expect(el('troubleshooter-scope').textContent).toContain('Fern');
  expect(el('troubleshooter-output').textContent).toContain('All enclosures');
  run.click();
  await vi.waitFor(() => expect(run.disabled).toBe(false));
  expect(JSON.parse(fetch.mock.calls[4][1].body).terrarium_id).toBe('fern');
  expect(nav()).toBeNull();
  expect(el('troubleshooter-error').hidden).toBe(false);
  invalidateTroubleshooter(ctx);
  expect(el('troubleshooter-scope').textContent).toContain('Orchid');
});

it.each(['fern', undefined])('rejects an all-enclosure reply scoped to %s before publication or AI preparation', async id => {
  fetch.mockResolvedValueOnce(reply(diagnostic(id)));
  await openDiagnosticTroubleshooter(ctx, { terrariumId: null });
  expect(el('troubleshooter-error').hidden).toBe(false);
  expect(el('troubleshooter-output').textContent).toBe('');
  expect(el('troubleshooter-ai-panel').hidden).toBe(true);
  expect(fetch).toHaveBeenCalledOnce();
});

it('matches and navigates by the registered ID when two sanitized display values coincide', async () => {
  const ids = ['1234567890', '1234567891'];
  ctx.state.terrariumsRegistry.push(...ids.map(id => ({ id, name: 'Room' })));
  const snapshot = diagnostic('[redacted-phone]');
  snapshot.requested.navigation_id = ids[0];
  snapshot.symptoms = ids.map(navigation_id => ({ runbook_id: 'RB1', terrarium_id: '[redacted-phone]', navigation_id }));
  fetch.mockResolvedValueOnce(reply(snapshot)).mockResolvedValueOnce(reply({ ...snapshot, requested: { terrarium_id: null } }));
  await openDiagnosticTroubleshooter(ctx, { terrariumId: ids[0] });
  expect(el('troubleshooter-error').hidden).toBe(true);
  document.querySelector('[data-troubleshooter-nav]').click();
  expect(navigateToTarget).toHaveBeenCalledWith('overview', ids[0]);
  await openDiagnosticTroubleshooter(ctx, { terrariumId: null });
  expect([...document.querySelectorAll('[data-troubleshooter-nav]')].map(btn => btn.dataset.terrarium)).toEqual(ids);
});

it.each(['settings_sensors', 'settings_setup', 'settings_camera', 'settings_timelapse'])('keeps the installation-wide %s route labelled', async target => {
  const snapshot = diagnostic(null);
  snapshot.symptoms[0].terrarium_id = null;
  snapshot.matched_runbooks[0].steps = [{ ...step, in_app_target: target }];
  fetch.mockResolvedValueOnce(reply(snapshot));
  await openDiagnosticTroubleshooter(ctx, { terrariumId: null });
  const nav = document.querySelector('[data-troubleshooter-nav]');
  expect(nav.textContent).toMatch(/selected enclosure/i);
  nav.click(); expect(navigateToTarget).toHaveBeenCalledWith(target, '');
});

it('uses affected scopes in AI guidance and retries failed facts, caching only a matching success', async () => {
  fetch.mockResolvedValueOnce(reply(diagnostic(null)))
    .mockResolvedValueOnce(reply({ ...session, manifest: { provider: 'google' } }))
    .mockResolvedValueOnce(reply({ ...session, response: { ordered_steps: [step] } }))
    .mockResolvedValueOnce(reply({ code: 'EVIDENCE_NOT_FOUND' }, 404))
    .mockResolvedValueOnce(reply({ ...session, id: 'D-01', label: 'Recovered fact', value: true }));
  await openDiagnosticTroubleshooter(ctx, { terrariumId: null });
  el('btn-troubleshooter-ai-prepare').click();
  await vi.waitFor(() => expect(el('troubleshooter-ai-consent')).not.toBeNull());
  el('troubleshooter-ai-consent').click();
  el('btn-troubleshooter-ai-send').click();
  const chip = () => document.querySelector('[data-troubleshooter-evidence]');
  await vi.waitFor(() => expect(chip()).not.toBeNull());
  const inspector = () => el('troubleshooter-ai-inspector').textContent;
  chip().click();
  await vi.waitFor(() => expect(inspector()).toContain('could not be retrieved'));
  chip().click();
  chip().click();
  await vi.waitFor(() => expect(inspector()).toContain('Recovered fact'));
  chip().click();
  chip().click();
  expect(inspector()).toContain('Recovered fact');
  expect(fetch.mock.calls.filter(([url]) => url.endsWith('/evidence'))).toHaveLength(2);
  el('troubleshooter-ai-body').querySelector('[data-troubleshooter-nav]').click();
  expect(navigateToTarget).toHaveBeenCalledWith('overview', 'fern');
});

it.each(['review-ka04', 'review-buzz'])('never reports a refresh before %s conflict recovery succeeds', async name => {
  fetch.mockResolvedValueOnce(reply(queue)).mockResolvedValueOnce(reply({}, 409))
    .mockResolvedValueOnce(reply({}, 503)).mockResolvedValueOnce(reply({ ...queue, items: [] }));
  await refreshFleetReview(ctx);
  action(name).click();
  await vi.waitFor(() => expect(el('fleet-review-error').hidden).toBe(false));
  expect(el('fleet-review-feedback').textContent).toContain('Evidence changed');
  expect(el('fleet-review-feedback').textContent).not.toContain('Queue refreshed');
  el('fleet-review-error').querySelector('button').click();
  await vi.waitFor(() => expect(action(name)).toBeNull());
  expect(el('fleet-review-error').hidden).toBe(true);
  expect(fetch.mock.calls.filter(([, opts]) => opts.method === 'POST')).toHaveLength(1);
});
