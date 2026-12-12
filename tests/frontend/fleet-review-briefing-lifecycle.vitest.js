import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  bindFleetReview, closeFleetBriefingForTabExit, invalidateFleetBriefing,
  refreshFleetReview, syncFleetBriefingAdmission
} from '../../public/app/features/fleet-review/index.js';

const markup = readFileSync('public/html/06-tab-report.html', 'utf8');
const base = '/api/keeper-ai/fleet-briefing/';
const hash = 'a'.repeat(64);
const el = id => document.getElementById(id);
const action = name => document.querySelector(`[data-fleet-briefing-action="${name}"]`);
const chip = id => document.querySelector(`[data-fleet-briefing-evidence="${id}"]`);
const reply = (data, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => data });
const calls = (f, name) => f.fetch.mock.calls.filter(([url]) => url === base + name);
const snapshot = value => ({
  contract_version: 'fleet-review-v1', scope: 'real', read_only: false, timezone: 'UTC',
  counts: {}, items: [], reviewed_items: [], enclosures: [], fleet_snapshot_hash: value
});
const prepared = (provider = 'openai', extra = {}) => ({
  briefing_id: 'brief-1', fleet_snapshot_hash: hash, ...extra,
  manifest: { provider, model: { id: 'model-1' }, evidence_count: 2, fleet_snapshot_hash: hash }
});
const generated = () => ({
  briefing_id: 'brief-1', fleet_snapshot_hash: hash,
  response: {
    briefing_summary: 'Private summary', cross_enclosure_patterns: [{
      category: 'coverage_gap', title: 'Coverage', detail: 'Details', scope_ids: ['fern'],
      evidence_ids: ['F-01', 'F-02'], confidence: 'Medium', uncertainty: ''
    }], missing_limited_evidence: [], manual_checks: [], approved_source_views: ['F-02']
  },
  source_views: { 'F-02': { kind: 'enclosure_report', terrarium_id: 'fern' } },
  provenance: { provider: 'openai', model: 'model-1', generated_at: '2026-12-12T15:00:00Z' }
});
const fact = () => ({ id: 'F-02', briefing_id: 'brief-1', fleet_snapshot_hash: hash, label: 'Private evidence', value: 42 });
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};
const flush = async () => { for (let i = 0; i < 12; i += 1) await Promise.resolve(); };
let controllers = [];

afterEach(() => {
  controllers.forEach(controller => controller.abort());
  controllers = [];
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function fixture({ provider = 'openai', snapHash = hash, expiry, status } = {}) {
  document.body.innerHTML = markup;
  const data = { snapshot: snapshot(snapHash), prepared: prepared(provider, expiry ? { expires_at: expiry } : {}), generated: generated(), fact: fact() };
  const fetch = vi.fn(async url => {
    if (url === '/api/fleet-review') return reply(data.snapshot);
    if (url === base + 'prepare') return reply(data.prepared);
    if (url === base + 'generate') return reply(data.generated);
    if (url === base + 'evidence') return reply({ evidence: data.fact });
    return reply({});
  });
  const ctx = { state: {
    demoModeActive: false, auth: { enabled: true, authenticated: true, role: 'owner', userId: 'a' },
    experimentalFeatures: { features: { keeper_ai: true } }, keeperReview: { status }, terrariumsRegistry: []
  }, deps: { document, window, fetch }, actions: {} };
  const ports = { openEnclosureReport: vi.fn(async () => true) };
  const controller = new AbortController();
  controllers.push(controller);
  bindFleetReview(ctx, ports, { signal: controller.signal });
  return { ctx, ports, fetch, data };
}

function intercept(f, endpoint, response) {
  const original = f.fetch.getMockImplementation();
  f.fetch.mockImplementation((url, options) => url === base + endpoint ? Promise.resolve(response) : original(url, options));
}

async function prepare(f) {
  await refreshFleetReview(f.ctx);
  action('prepare').click();
  await flush();
}

function send() {
  const consent = el('fleet-briefing-consent');
  consent.checked = true;
  consent.dispatchEvent(new Event('change', { bubbles: true }));
  action('generate').click();
}

async function ready(f) {
  await prepare(f);
  send();
  await flush();
}

describe('briefing consent and snapshot contracts', () => {
  it.each([
    ['openai', 'up to two shared daily requests (token check and generation)'],
    ['google', 'up to two shared daily requests (token check and generation)'],
    ['openrouter', 'one shared daily request'],
    ['azure_foundry', 'one shared daily request'],
    ['opencode_zen', 'one shared daily request']
  ])('describes daily requests for %s', async (provider, copy) => {
    const f = fixture({ provider, status: { daily_limit: 20, usage: { calls: 19 } } });
    await prepare(f);
    const text = el('fleet-briefing-body').textContent;
    expect(text).toContain(copy);
    expect(text).toContain('Unsuccessful or rejected requests can still use daily allowance.');
    expect(text.includes('Only 1 shared daily request remains.')).toBe(provider === 'openai' || provider === 'google');
  });

  it.each([
    ['available', 'Room reference included'], ['insufficient_coverage', 'Room reference coverage limited'],
    ['unavailable', 'Room reference unavailable'], ['omitted', 'Room reference omitted to fit size limit'],
    ['not_configured', 'Room reference not configured']
  ])('renders reference status %s', async (status, label) => {
    const f = fixture();
    f.data.prepared.manifest.reference_status = status;
    await prepare(f);
    expect(el('fleet-briefing-body').textContent).toContain(label);
  });

  it.each([hash, undefined])('pins the snapshot hash %s in prepare', async snapHash => {
    const f = fixture({ snapHash });
    if (!snapHash) delete f.data.snapshot.fleet_snapshot_hash;
    await prepare(f);
    expect(JSON.parse(calls(f, 'prepare')[0][1].body)).toEqual(snapHash ? { fleet_snapshot_hash: snapHash } : {});
  });

  it('refreshes the queue after a snapshot mismatch', async () => {
    const f = fixture();
    intercept(f, 'prepare', reply({ code: 'SNAPSHOT_MISMATCH' }, 409));
    await prepare(f);
    expect(el('fleet-briefing-error').textContent).toContain('queue has been refreshed');
    expect(f.fetch.mock.calls.filter(([url]) => url === '/api/fleet-review')).toHaveLength(2);
  });

  it('rejects a generated response from another snapshot', async () => {
    const f = fixture();
    f.data.generated.fleet_snapshot_hash = 'b'.repeat(64);
    await prepare(f);
    send();
    await flush();
    expect(el('fleet-briefing-error').textContent).toContain('CLIENT_CONTRACT');
    expect(document.querySelector('.fleet-briefing-output')).toBeNull();
  });

  it.each([['id', 'F-01'], ['briefing_id', 'other'], ['fleet_snapshot_hash', 'b'.repeat(64)]])(
    'rejects evidence with mismatched %s', async (key, value) => {
      const f = fixture();
      f.data.fact[key] = value;
      await ready(f);
      chip('F-02').click();
      await flush();
      expect(el('fleet-briefing-inspector').textContent).toContain('CLIENT_CONTRACT');
      expect(el('fleet-briefing-inspector').textContent).not.toContain('Private evidence');
    }
  );
});

describe('briefing lifecycle and focus', () => {
  it('keeps output through queue refresh and its own report navigation', async () => {
    const f = fixture();
    await ready(f);
    f.data.snapshot = snapshot('b'.repeat(64));
    el('btn-fleet-review-refresh').click();
    await flush();
    expect(el('fleet-briefing-body').textContent).toContain('queue has changed since this briefing snapshot');
    document.querySelector('[data-fleet-briefing-source="open-report"]').click();
    expect(f.ports.openEnclosureReport).toHaveBeenCalledWith('fern');
    expect(el('fleet-briefing-body').textContent).toContain('Private summary');
    expect(calls(f, 'close')).toHaveLength(0);
  });

  it('does not abort generation on refresh or experimental off', async () => {
    const f = fixture();
    await prepare(f);
    const pending = deferred();
    intercept(f, 'generate', pending.promise);
    send();
    const signal = calls(f, 'generate')[0][1].signal;
    el('btn-fleet-review-refresh').click();
    f.ctx.state.experimentalFeatures.features.keeper_ai = false;
    syncFleetBriefingAdmission(f.ctx);
    expect(signal.aborted).toBe(false);
    pending.resolve(reply(f.data.generated));
    await flush();
    expect(el('fleet-briefing-body').textContent).toContain('Private summary');
    expect(el('fleet-briefing-notice').textContent).toContain('new requests are paused');
  });

  it('keeps cached evidence available but blocks uncached evidence when off', async () => {
    const f = fixture();
    await ready(f);
    chip('F-02').click();
    await flush();
    f.ctx.state.experimentalFeatures.features.keeper_ai = false;
    syncFleetBriefingAdmission(f.ctx);
    expect(el('fleet-briefing-inspector').textContent).toContain('Private evidence');
    expect(chip('F-01').disabled).toBe(true);
    chip('F-01').click();
    expect(calls(f, 'evidence')).toHaveLength(1);
    expect(chip('F-02').disabled).toBe(false);
  });

  it('does not link a Room Reference report', async () => {
    const f = fixture();
    f.data.generated.source_views['F-02'] = { kind: 'reference_report', terrarium_id: 'room' };
    await ready(f);
    expect(document.querySelector('[data-fleet-briefing-source="open-report"]')).toBeNull();
  });

  it.each([closeFleetBriefingForTabExit, invalidateFleetBriefing])('clears and closes on explicit cleanup', async cleanup => {
    const f = fixture();
    await ready(f);
    chip('F-02').click();
    await flush();
    cleanup(f.ctx);
    expect(el('fleet-briefing-body').textContent).toBe('');
    expect(calls(f, 'close')).toHaveLength(1);
    await ready(f);
    chip('F-02').click();
    await flush();
    expect(calls(f, 'evidence')).toHaveLength(2);
  });

  it('aborts an in-flight evidence request on invalidation', async () => {
    const f = fixture();
    await ready(f);
    const pending = deferred();
    intercept(f, 'evidence', pending.promise);
    chip('F-02').click();
    const signal = calls(f, 'evidence')[0][1].signal;
    invalidateFleetBriefing(f.ctx);
    expect(signal.aborted).toBe(true);
    expect(calls(f, 'close')).toHaveLength(1);
    pending.resolve(reply(f.data.fact));
    await flush();
    expect(el('fleet-briefing-body').textContent).toBe('');
  });

  it('preserves focus when loading, dismissing and toggling evidence', async () => {
    const f = fixture();
    await ready(f);
    const pending = deferred();
    intercept(f, 'evidence', pending.promise);
    chip('F-02').focus();
    chip('F-02').click();
    expect(document.activeElement).toBe(el('fleet-briefing-inspector-heading'));
    pending.resolve(reply(f.data.fact));
    await flush();
    expect(document.activeElement).toBe(el('fleet-briefing-inspector-heading'));
    action('dismiss-evidence').click();
    expect(document.activeElement).toBe(chip('F-02'));
    chip('F-02').click();
    chip('F-02').click();
    expect(document.activeElement).toBe(chip('F-02'));
  });
});

describe('briefing authority and expiry', () => {
  it.each(['prepare', 'generate', 'evidence'])('discards late %s after account change', async endpoint => {
    const f = fixture();
    await refreshFleetReview(f.ctx);
    if (endpoint !== 'prepare') {
      action('prepare').click();
      await flush();
    }
    if (endpoint === 'evidence') {
      send();
      await flush();
    }
    const pending = deferred();
    intercept(f, endpoint, pending.promise);
    if (endpoint === 'prepare') action('prepare').click();
    else if (endpoint === 'generate') send();
    else chip('F-02').click();
    f.ctx.state.auth.userId = 'b';
    pending.resolve(reply(endpoint === 'prepare' ? f.data.prepared : endpoint === 'generate' ? f.data.generated : f.data.fact));
    await flush();
    expect(el('fleet-briefing-body').textContent).toBe('');
    expect(el('fleet-briefing-body').textContent).not.toContain('Private');
  });

  it.each(['userId', 'role', 'demoModeActive'])('admission clears output on %s change', async field => {
    const f = fixture();
    await ready(f);
    if (field === 'demoModeActive') f.ctx.state.demoModeActive = true;
    else f.ctx.state.auth[field] = field === 'role' ? 'viewer' : 'b';
    syncFleetBriefingAdmission(f.ctx);
    expect(el('fleet-briefing-body').textContent).toBe('');
    expect(calls(f, 'close')).toHaveLength(1);
  });

  it('automatically expires a prepared briefing', async () => {
    vi.useFakeTimers();
    const f = fixture({ expiry: new Date(Date.now() + 10000).toISOString() });
    await prepare(f);
    await vi.advanceTimersByTimeAsync(10000);
    expect(el('fleet-briefing-body').textContent).toBe('');
    expect(el('fleet-briefing-notice').textContent).toContain('This AI fleet briefing expired and was cleared.');
  });

  it.each(['expiry', 'identity'])('revalidates %s on bfcache pageshow', async reason => {
    vi.useFakeTimers();
    const f = fixture({ expiry: new Date(Date.now() + 10000).toISOString() });
    await prepare(f);
    if (reason === 'expiry') vi.setSystemTime(Date.now() + 11000);
    else f.ctx.state.auth.userId = 'b';
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    expect(el('fleet-briefing-body').textContent).toBe('');
    expect(calls(f, 'close')).toHaveLength(1);
  });
});
