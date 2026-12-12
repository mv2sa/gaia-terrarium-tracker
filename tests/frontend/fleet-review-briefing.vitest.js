import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  bindFleetReview, invalidateFleetReview, refreshFleetReview, syncFleetBriefingAdmission
} from '../../public/app/features/fleet-review/index.js';

const markup = readFileSync('public/html/06-tab-report.html', 'utf8');
const base = '/api/keeper-ai/fleet-briefing/';
const payload = '<img src=x onerror=alert(1)>';
const safety = 'AI can make mistakes. Check important findings against the evidence. This briefing is an environmental monitoring review aid, not veterinary advice or a welfare assessment. Consult a qualified veterinarian for health or behavior concerns.';
const el = id => document.getElementById(id);
const reply = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const action = name => document.querySelector(`[data-fleet-briefing-action="${name}"]`);
const calls = (mock, suffix) => mock.mock.calls.filter(([url]) => url === base + suffix);

function snapshot(overrides = {}) {
  return {
    contract_version: 'fleet-review-v1', scope: 'real', read_only: false,
    timezone: 'UTC', counts: { total_active: 0, tier1_active: 0, tier2_active: 0, non_buzz_active: 0 },
    items: [], reviewed_items: [], enclosures: [], fleet_snapshot_hash: 'a'.repeat(64), ...overrides
  };
}

function prepared(room = true) {
  return {
    briefing_id: 'brief-1', fleet_snapshot_hash: 'a'.repeat(64), prepared_projection_hash: 'b'.repeat(64),
    manifest: {
      provider: 'openai', model: { id: 'model-1', name: 'Model One' },
      evidence_count: 4, projection_bytes: 2048, projection_limit_bytes: 4096,
      fleet_snapshot_hash: 'a'.repeat(64), prepared_projection_hash: 'b'.repeat(64), window: { label: 'Rolling 24h' }, timezone: 'UTC',
      counts: { enclosures_total: 2, active_items: 3, reviewed_items: 1, coverage_gaps: 2, reference_zone_included: room },
      compacted: true, omissions: [{ section: 'older_facts', count: 2 }]
    }
  };
}

function generated() {
  const categories = ['room_correlated', 'multi_enclosure_shared', 'enclosure_isolated', 'coverage_gap'];
  return {
    briefing_id: 'brief-1', fleet_snapshot_hash: 'a'.repeat(64), prepared_projection_hash: 'b'.repeat(64),
    response: {
      briefing_summary: `Summary ${payload}`,
      cross_enclosure_patterns: categories.map(category => ({
        category, title: `Title ${payload}`, detail: `Detail ${payload}`,
        scope_ids: ['fern', 'room_reference'], evidence_ids: ['F-02'],
        confidence: 'Medium', uncertainty: `Uncertain ${payload}`
      })),
      missing_limited_evidence: ['Missing sensor'], manual_checks: ['Check probe'],
      approved_source_views: ['F-02', 'F-03', 'F-04']
    },
    source_views: {
      'F-02': { view: 'report', terrarium_id: 'fern' },
      'F-03': { view: 'settings', terrarium_id: 'terra' },
      'F-04': { view: 'report', terrarium_id: 'https://bad.test' }
    },
    provenance: { provider: 'openai', model: 'model-1', generated_at: '2026-12-12T15:00:00Z',
      fleet_snapshot_hash: 'a'.repeat(64), prepared_projection_hash: 'b'.repeat(64) }
  };
}

let controllers = [];
afterEach(() => {
  controllers.forEach(controller => controller.abort());
  controllers = [];
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

function fixture({ flag = true, demo = false, auth, status, snap = snapshot() } = {}) {
  document.body.innerHTML = markup;
  const fetchMock = vi.fn(async url => {
    if (url === '/api/fleet-review') return reply(snap);
    if (url === base + 'prepare') return reply(prepared());
    if (url === base + 'generate') return reply(generated());
    if (url === base + 'evidence') return reply({ evidence: {
      id: 'F-02', briefing_id: 'brief-1', fleet_snapshot_hash: 'a'.repeat(64), prepared_projection_hash: 'b'.repeat(64), label: 'Air reading', section: 'Climate',
      value: { temp_c: 23, note: payload }, source_view: { view: 'settings', terrarium_id: 'fern' }
    } });
    return reply({});
  });
  const ctx = { state: {
    demoModeActive: demo, auth: auth || { enabled: true, authenticated: true, role: 'owner', userId: 'ada' },
    experimentalFeatures: { features: { keeper_ai: flag } }, keeperReview: { status },
    terrariumsRegistry: [{ id: 'fern', name: 'Fern House' }, { id: 'terra', name: 'Terra Ridge' }]
  }, deps: { document, window, fetch: fetchMock }, actions: {} };
  const ports = { openEnclosureReport: vi.fn(async () => true), openEnclosureSettings: vi.fn(async () => true) };
  const controller = new AbortController();
  controllers.push(controller);
  bindFleetReview(ctx, ports, { signal: controller.signal });
  return { ctx, ports, controller, fetchMock, snap };
}

async function load(f) {
  await refreshFleetReview(f.ctx);
}

async function prepare(f) {
  action('prepare').click();
  await vi.waitFor(() => expect(el('fleet-briefing-consent')).not.toBeNull());
  const hash = f.snap.fleet_snapshot_hash;
  expect(calls(f.fetchMock, 'prepare')[0][1]).toEqual(expect.objectContaining({
    method: 'POST', body: JSON.stringify(hash ? { fleet_snapshot_hash: hash } : {})
  }));
}

async function generate(f) {
  await prepare(f);
  const consent = el('fleet-briefing-consent');
  consent.checked = true;
  consent.dispatchEvent(new Event('change', { bubbles: true }));
  el('btn-fleet-briefing-send').click();
  await vi.waitFor(() => expect(document.querySelector('.fleet-briefing-output')).not.toBeNull());
  expect(calls(f.fetchMock, 'generate')[0][1]).toEqual(expect.objectContaining({
    method: 'POST', body: JSON.stringify({ briefing_id: 'brief-1', consent: true })
  }));
}

describe('AI fleet briefing admission', () => {
  it('hides the panel and makes no briefing requests when the flag is off', async () => {
    const f = fixture({ flag: false });
    await load(f);
    expect(el('fleet-briefing-panel').hidden).toBe(true);
    expect(f.fetchMock.mock.calls.filter(([url]) => url.startsWith(base))).toHaveLength(0);
  });

  it.each(['owner', 'keeper'])('allows %s to prepare only after an explicit click', async role => {
    const f = fixture({ auth: { enabled: true, authenticated: true, role, userId: 'ada' } });
    await load(f);
    await refreshFleetReview(f.ctx);
    expect(el('fleet-briefing-panel').hidden).toBe(false);
    expect(action('prepare').textContent).toContain('Prepare AI fleet briefing');
    expect(action('prepare').disabled).toBe(false);
    expect(f.fetchMock.mock.calls.filter(([url]) => url.startsWith(base))).toHaveLength(0);
  });

  it.each([
    ['demo snapshot', { snap: snapshot({ scope: 'demo' }) }],
    ['read-only snapshot', { snap: snapshot({ read_only: true }) }],
    ['authentication disabled', { auth: { enabled: false, authenticated: false, role: 'owner' } }]
  ])('shows unavailable for %s without a request', async (_, options) => {
    const f = fixture(options);
    await load(f);
    expect(el('fleet-briefing-notice').textContent).toContain('require a signed-in Keeper or Owner');
    expect(action('prepare').disabled).toBe(true);
    expect(f.fetchMock.mock.calls.filter(([url]) => url.startsWith(base))).toHaveLength(0);
  });

  it.each([
    ['demo mode', { demo: true }],
    ['unauthenticated', { auth: { enabled: true, authenticated: false, role: 'owner', userId: 'ada' } }]
  ])('suppresses briefing admission for %s without a request', async (_, options) => {
    const f = fixture(options);
    await load(f);
    expect(el('fleet-briefing-panel').hidden).toBe(true);
    expect(f.fetchMock.mock.calls.filter(([url]) => url.startsWith(base))).toHaveLength(0);
  });

  it.each([
    [{ provider_selection_required: true }, 'No AI provider is active'],
    [{ configured: false }, 'not configured yet'],
    [{ validated: false }, 'successful test'],
    [{ enabled: false }, 'currently turned off'],
    [{ daily_limit: 2, usage: { calls: 2 } }, 'daily provider request limit']
  ])('shows cached readiness without contacting the server', async (status, message) => {
    const f = fixture({ status });
    await load(f);
    syncFleetBriefingAdmission(f.ctx);
    expect(el('fleet-briefing-notice').textContent).toContain(message);
    expect(f.fetchMock.mock.calls.filter(([url]) => url.startsWith(base))).toHaveLength(0);
  });

  it('keeps displayed output readable when the flag is turned off', async () => {
    const f = fixture();
    await load(f);
    await generate(f);
    f.ctx.state.experimentalFeatures.features.keeper_ai = false;
    syncFleetBriefingAdmission(f.ctx);
    expect(el('fleet-briefing-panel').hidden).toBe(false);
    expect(el('fleet-briefing-notice').textContent).toContain('new requests are paused');
    expect(document.querySelector('.fleet-briefing-summary-copy').textContent).toContain('Summary');
    expect(action('prepare').disabled).toBe(true);
  });

  it('disables send if the flag is turned off while reviewing the manifest', async () => {
    const f = fixture();
    await load(f);
    await prepare(f);
    f.ctx.state.experimentalFeatures.features.keeper_ai = false;
    syncFleetBriefingAdmission(f.ctx);
    expect(el('btn-fleet-briefing-send').disabled).toBe(true);
    expect(el('fleet-briefing-consent').disabled).toBe(true);
  });
});

function intercept(f, endpoint, response) {
  const original = f.fetchMock.getMockImplementation();
  f.fetchMock.mockImplementation((url, options) => url === base + endpoint
    ? Promise.resolve(response) : original(url, options));
}

function send() {
  const consent = el('fleet-briefing-consent');
  consent.checked = true;
  consent.dispatchEvent(new Event('change', { bubbles: true }));
  el('btn-fleet-briefing-send').click();
}

describe('generation failures preserve or discard the correct context', () => {
  it.each([
    [reply({ code: 'COOLDOWN_ACTIVE', retry_after: 18 }, 429), 'Wait 18 seconds'],
    [reply({ code: 'DAILY_LIMIT_EXCEEDED' }, 429), 'daily provider request limit'],
    [reply({ code: 'SAFETY_POLICY_VIOLATION', rejection: { stage: 'policy', reason: 'POLICY_BOUNDARY' } }, 422), 'Reference: policy/POLICY_BOUNDARY.'],
    [reply({ ...generated(), briefing_id: 'wrong' }), 'CLIENT_CONTRACT'],
    [reply({ ...generated(), response: {} }), 'CLIENT_CONTRACT']
  ])('retains manifest but requires renewed consent after failure', async (response, message) => {
    const f = fixture();
    intercept(f, 'generate', response);
    await load(f);
    await prepare(f);
    send();
    await vi.waitFor(() => expect(el('fleet-briefing-error').textContent).toContain(message));
    expect(el('fleet-briefing-manifest-heading')).not.toBeNull();
    expect(el('fleet-briefing-consent').checked).toBe(false);
    expect(el('btn-fleet-briefing-send').disabled).toBe(true);
    expect(calls(f.fetchMock, 'generate')[0][1].body).toBe(JSON.stringify({ briefing_id: 'brief-1', consent: true }));
  });

  it.each([
    [reply({ code: 'OTHER' }, 410), 'review has ended'],
    [reply({ code: 'CONTEXT_EXPIRED' }, 400), 'review has ended'],
    [reply({ code: 'CONTEXT_NOT_FOUND' }, 404), 'review has ended'],
    [reply({ code: 'SNAPSHOT_MISMATCH' }, 409), 'review has ended']
  ])('drops the manifest when the server context is gone', async (response, message) => {
    const f = fixture();
    intercept(f, 'generate', response);
    await load(f);
    await prepare(f);
    send();
    await vi.waitFor(() => expect(el('fleet-briefing-error').textContent).toContain(message));
    expect(el('fleet-briefing-manifest-heading')).toBeNull();
    expect(action('prepare').disabled).toBe(false);
    expect(el('fleet-briefing-consent')).toBeNull();
  });

  it.each([
    [{ ok: false, status: 429, json: async () => ({ code: 'COOLDOWN_ACTIVE' }), headers: { get: () => '12.5' } }, 'Wait 12.5 seconds'],
    [{ ok: true, status: 204 }, 'CLIENT_CONTRACT'],
    [{ ok: true, status: 200, json: async () => { throw new Error('private'); } }, 'CLIENT_CONTRACT']
  ])('handles header retry, empty and unreadable responses safely', async (response, message) => {
    const f = fixture();
    intercept(f, 'generate', response);
    await load(f);
    await prepare(f);
    send();
    await vi.waitFor(() => expect(el('fleet-briefing-error').textContent).toContain(message));
    expect(el('fleet-briefing-error').textContent).not.toContain('private');
    expect(el('fleet-briefing-manifest-heading')).not.toBeNull();
    expect(el('btn-fleet-briefing-send').disabled).toBe(true);
  });
});

describe('briefing evidence cache and formatting', () => {
  it('toggles an open chip, then reopens the cached fact without another request', async () => {
    const f = fixture();
    await load(f);
    await generate(f);
    const chip = () => document.querySelector('[data-fleet-briefing-evidence="F-02"]');
    chip().click();
    await vi.waitFor(() => expect(el('fleet-briefing-inspector').textContent).toContain('Air reading'));
    chip().click();
    expect(el('fleet-briefing-inspector')).toBeNull();
    chip().click();
    expect(el('fleet-briefing-inspector').textContent).toContain('Air reading');
    expect(calls(f.fetchMock, 'evidence')).toHaveLength(1);
  });

  it('deduplicates an evidence request while it is loading', async () => {
    const f = fixture();
    let resolveEvidence;
    const pending = new Promise(resolve => { resolveEvidence = resolve; });
    intercept(f, 'evidence', pending);
    await load(f);
    await generate(f);
    const chip = () => document.querySelector('[data-fleet-briefing-evidence="F-02"]');
    chip().click();
    expect(el('fleet-briefing-inspector').textContent).toContain('Loading evidence F-02');
    chip().click();
    expect(calls(f.fetchMock, 'evidence')).toHaveLength(1);
    resolveEvidence(reply({ id: 'F-02', briefing_id: 'brief-1', fleet_snapshot_hash: 'a'.repeat(64), prepared_projection_hash: 'b'.repeat(64), label: 'Loaded', value: 12 }));
    await vi.waitFor(() => expect(el('fleet-briefing-inspector').textContent).toContain('Loaded'));
  });

  it.each([{ label: 'Missing id' }, { id: 'F-02' }])('shows malformed evidence as a local contract error', async fact => {
    const f = fixture();
    intercept(f, 'evidence', reply({ evidence: fact }));
    await load(f);
    await generate(f);
    document.querySelector('[data-fleet-briefing-evidence="F-02"]').click();
    await vi.waitFor(() => expect(el('fleet-briefing-inspector').textContent).toContain('CLIENT_CONTRACT'));
    expect(document.querySelector('.fleet-briefing-summary-copy')).not.toBeNull();
  });

  it('renders nested evidence values, empty containers, units and evidence states', async () => {
    const f = fixture();
    intercept(f, 'evidence', reply({ id: 'F-02', briefing_id: 'brief-1', fleet_snapshot_hash: 'a'.repeat(64), prepared_projection_hash: 'b'.repeat(64), label: 'Detailed', value: {
      missing: null, empty_list: [], readings: [1, 2], empty_object: {}, yes: true, no: false,
      status: 'not_measured', state: 'unavailable', unit: 'C', other_unit: 'c', delta_unit: 'percentage_points', custom_pct: 40,
      elapsed_ms: 42, surface_c: 21, camelCase: 'value'
    } }));
    await load(f);
    await generate(f);
    document.querySelector('[data-fleet-briefing-evidence="F-02"]').click();
    await vi.waitFor(() => expect(el('fleet-briefing-inspector').textContent).toContain('Detailed'));
    const text = el('fleet-briefing-inspector').textContent;
    for (const expected of ['Not recorded', 'No entries', 'No fields recorded', 'Yes', 'No',
      'Not measured', 'Unavailable', '°C', 'percentage points', 'Custom (%)', 'Elapsed (ms)', 'Surface (°C)', 'Camel Case']) {
      expect(text).toContain(expected);
    }
    expect(el('fleet-briefing-inspector').querySelectorAll('ol li')).toHaveLength(2);
    expect(text).toContain('Other unit°C');
  });
});

describe('briefing manifest and output formatting', () => {
  it.each([
    [512, undefined, '512 bytes'],
    [2048, undefined, '2 KiB'],
    [3420, undefined, '3.3 KiB'],
    [-1, undefined, 'Unknown size'],
    [undefined, undefined, 'Within briefing size limit']
  ])('formats projection size %s', async (size, limit, expected) => {
    const f = fixture();
    const data = prepared();
    data.manifest.projection_bytes = size;
    data.manifest.projection_limit_bytes = limit;
    intercept(f, 'prepare', reply(data));
    await load(f);
    await prepare(f);
    expect(el('fleet-briefing-body').textContent).toContain(expected);
  });

  it.each([
    ['older details', 'older details'],
    [{ old_facts: 3, low_priority: 'reduced' }, 'old facts: 3, low priority: reduced'],
    [[{ section: 'old_facts', count: 2 }, 'other details', {}, 7], 'old facts (2), other details, details'],
    [null, 'Some lower-priority details']
  ])('formats omission variants', async (omissions, expected) => {
    const f = fixture();
    const data = prepared();
    data.manifest.omissions = omissions;
    intercept(f, 'prepare', reply(data));
    await load(f);
    await prepare(f);
    expect(document.querySelector('.fleet-briefing-compaction').textContent).toContain(expected);
  });

  it.each([
    [{ start_at: 'not-a-date', end_at: 'also-invalid' }, 'UTC', 'not-a-date to also-invalid'],
    [{ start_at: '2026-12-12T12:00:00Z', end_at: '2026-12-12T15:00:00Z' }, 'Invalid/Zone', '2026-12-12 12:00 UTC'],
    ['Last day', '', 'Last day'],
    [{}, '', 'Rolling 24h']
  ])('formats snapshot windows and timestamp fallbacks', async (windowValue, timezone, expected) => {
    const f = fixture();
    const data = prepared();
    data.manifest.window = windowValue;
    data.manifest.timezone = timezone;
    intercept(f, 'prepare', reply(data));
    await load(f);
    await prepare(f);
    expect(el('fleet-briefing-body').textContent).toContain(expected);
  });

  it('shows hosted recipient, friendly scope fallbacks and empty output sections', async () => {
    const f = fixture();
    const data = prepared();
    data.manifest.provider = 'openrouter';
    intercept(f, 'prepare', reply(data));
    const result = generated();
    result.response.cross_enclosure_patterns[0].scope_ids = ['room-ref', 'all', 'unknown-id', ''];
    result.response.cross_enclosure_patterns[0].uncertainty = '';
    intercept(f, 'generate', reply(result));
    await load(f);
    await prepare(f);
    expect(el('fleet-briefing-body').textContent).toContain('Recipient: OpenRouter and its pinned OpenAI upstream');
    send();
    await vi.waitFor(() => expect(document.querySelector('.fleet-briefing-output')).not.toBeNull());
    const text = document.querySelector('.fleet-briefing-pattern').textContent;
    for (const value of ['Room reference', 'All enclosures', 'unknown-id', 'No additional uncertainty note supplied.']) {
      expect(text).toContain(value);
    }
  });

  it('renders explicit empty output copy', async () => {
    const f = fixture();
    const data = generated();
    Object.assign(data.response, { cross_enclosure_patterns: [], missing_limited_evidence: [], manual_checks: [], approved_source_views: [] });
    delete data.source_views;
    intercept(f, 'generate', reply(data));
    await load(f);
    await generate(f);
    const text = el('fleet-briefing-body').textContent;
    for (const value of ['No cross-enclosure patterns', 'No additional missing or limited evidence',
      'No additional manual checks', 'No cited source views']) expect(text).toContain(value);
  });
});

describe('briefing request lifecycle', () => {
  it.each(['prepare', 'generate', 'evidence'])('ignores late %s responses after invalidation', async endpoint => {
    const f = fixture();
    await load(f);
    if (endpoint === 'generate') await prepare(f);
    if (endpoint === 'evidence') await generate(f);
    let resolveRequest;
    const pending = new Promise(resolve => { resolveRequest = resolve; });
    intercept(f, endpoint, pending);
    if (endpoint === 'prepare') action('prepare').click();
    else if (endpoint === 'generate') send();
    else document.querySelector('[data-fleet-briefing-evidence="F-02"]').click();
    const request = calls(f.fetchMock, endpoint).at(-1)[1];
    invalidateFleetReview(f.ctx);
    expect(request.signal.aborted).toBe(true);
    resolveRequest(endpoint === 'prepare' ? reply(prepared())
      : endpoint === 'generate' ? reply(generated()) : reply({ id: 'F-02', briefing_id: 'brief-1', fleet_snapshot_hash: 'a'.repeat(64), prepared_projection_hash: 'b'.repeat(64), label: 'Late' }));
    await Promise.resolve();
    await Promise.resolve();
    expect(el('fleet-briefing-body').textContent).toBe('');
    expect(el('fleet-briefing-error').hidden).toBe(true);
  });

  it('keeps generating controls disabled until a pending response settles', async () => {
    const f = fixture();
    await load(f);
    await prepare(f);
    let resolveRequest;
    const pending = new Promise(resolve => { resolveRequest = resolve; });
    intercept(f, 'generate', pending);
    send();
    expect(el('fleet-briefing-status').textContent).toContain('Generating');
    expect(el('btn-fleet-briefing-send').disabled).toBe(true);
    expect(el('fleet-briefing-consent').disabled).toBe(true);
    resolveRequest(reply(generated()));
    await vi.waitFor(() => expect(document.querySelector('.fleet-briefing-output')).not.toBeNull());
  });
});

describe('AI fleet briefing consent and output', () => {
  it.each([true, false])('shows manifest details and room inclusion %s, then cancels', async room => {
    const f = fixture();
    f.fetchMock.mockImplementation(async url => url === base + 'prepare' ? reply(prepared(room)) : reply(snapshot()));
    await load(f);
    await prepare(f);
    const body = el('fleet-briefing-body').textContent;
    for (const text of ['OpenAI', 'Model One', '2 enclosures', '3 active items', '1 reviewed', '2 coverage limits',
      '4 typed facts', '2 KiB / 4 KiB', 'Rolling 24h', 'UTC', 'a'.repeat(12), 'older facts (2)', 'Not sent:',
      room ? 'Room reference included' : 'Room reference not configured']) expect(body).toContain(text);
    expect(body).not.toContain('a'.repeat(64));
    expect(el('fleet-briefing-consent').checked).toBe(false);
    expect(el('btn-fleet-briefing-send').disabled).toBe(true);
    el('fleet-briefing-consent').checked = true;
    el('fleet-briefing-consent').dispatchEvent(new Event('change', { bubbles: true }));
    expect(el('btn-fleet-briefing-send').disabled).toBe(false);
    action('cancel').click();
    expect(calls(f.fetchMock, 'close')[0][1]).toEqual(expect.objectContaining({
      method: 'POST', body: JSON.stringify({ briefing_id: 'brief-1' })
    }));
    expect(el('fleet-briefing-body').textContent).toBe('');
    expect(action('prepare').disabled).toBe(false);
  });

  it('renders validated patterns, escaped content, provenance, source navigation and safety footer', async () => {
    const f = fixture();
    await load(f);
    await generate(f);
    const body = el('fleet-briefing-body');
    for (const text of ['Room correlated', 'Shared across enclosures', 'Isolated enclosure', 'Coverage gap',
      'Confidence: Medium', 'Fern House', 'Room reference', 'Uncertainty:', 'Missing sensor', 'Check probe',
      'Approved source views', 'OpenAI', 'model-1', 'a'.repeat(12), payload]) expect(body.textContent).toContain(text);
    expect(body.querySelectorAll('.fleet-briefing-pattern')).toHaveLength(4);
    expect(body.querySelector('img')).toBeNull();
    expect(body.querySelector('.fleet-briefing-safety').textContent).toBe(safety);
    body.querySelector('[data-fleet-briefing-source="open-report"]').click();
    body.querySelector('[data-fleet-briefing-source="open-settings"]').click();
    expect(f.ports.openEnclosureReport).toHaveBeenCalledWith('fern');
    expect(f.ports.openEnclosureSettings).toHaveBeenCalledWith('terra');
    expect(body.querySelectorAll('[data-fleet-briefing-source]')).toHaveLength(2);
  });

  it('loads structured evidence, escapes values, caches it and dismisses the inspector', async () => {
    const f = fixture();
    await load(f);
    await generate(f);
    const chip = () => document.querySelector('[data-fleet-briefing-evidence="F-02"]');
    chip().click();
    await vi.waitFor(() => expect(el('fleet-briefing-inspector').textContent).toContain('Air reading'));
    expect(calls(f.fetchMock, 'evidence')[0][1]).toEqual(expect.objectContaining({
      method: 'POST', body: JSON.stringify({ briefing_id: 'brief-1', evidence_id: 'F-02' })
    }));
    expect(el('fleet-briefing-inspector').textContent).toContain('Air temperature (°C)');
    expect(el('fleet-briefing-inspector').textContent).toContain(payload);
    expect(el('fleet-briefing-inspector').querySelector('img')).toBeNull();
    action('dismiss-evidence').click();
    expect(el('fleet-briefing-inspector')).toBeNull();
    chip().click();
    expect(el('fleet-briefing-inspector').textContent).toContain('Air reading');
    expect(calls(f.fetchMock, 'evidence')).toHaveLength(1);
  });
});

describe('AI fleet briefing errors and lifetime', () => {
  it.each([
    [{ code: 'SAFETY_POLICY_VIOLATION', rejection: { stage: 'policy', reason: 'POLICY_BOUNDARY' } }, 400, 'Reference: policy/POLICY_BOUNDARY.'],
    [{ code: 'COOLDOWN_ACTIVE', retry_after: 18 }, 429, 'Wait 18 seconds'],
    [{ code: 'DAILY_LIMIT_EXCEEDED' }, 429, 'daily provider request limit'],
    [{ briefing_id: 'bad', manifest: {} }, 200, 'CLIENT_CONTRACT']
  ])('fails closed for rejected or invalid responses', async (body, status, message) => {
    const f = fixture();
    const original = f.fetchMock.getMockImplementation();
    f.fetchMock.mockImplementation((url, options) => url === base + 'prepare' ? Promise.resolve(reply(body, status)) : original(url, options));
    await load(f);
    action('prepare').click();
    await vi.waitFor(() => expect(el('fleet-briefing-error').textContent).toContain(message));
    expect(el('fleet-briefing-body').textContent).toBe('');
  });

  it('keeps output visible when evidence lookup fails locally', async () => {
    const f = fixture();
    const original = f.fetchMock.getMockImplementation();
    f.fetchMock.mockImplementation((url, options) => url === base + 'evidence'
      ? Promise.resolve(reply({ code: 'EVIDENCE_NOT_FOUND' }, 404)) : original(url, options));
    await load(f);
    await generate(f);
    document.querySelector('[data-fleet-briefing-evidence="F-02"]').click();
    await vi.waitFor(() => expect(el('fleet-briefing-inspector').textContent).toContain('could not be retrieved'));
    expect(document.querySelector('.fleet-briefing-summary-copy').textContent).toContain('Summary');
  });

  it('never writes browser storage through prepare, generate, evidence and close', async () => {
    const local = vi.spyOn(Storage.prototype, 'setItem');
    const f = fixture();
    await load(f);
    await generate(f);
    document.querySelector('[data-fleet-briefing-evidence="F-02"]').click();
    await vi.waitFor(() => expect(el('fleet-briefing-inspector').textContent).toContain('Air reading'));
    action('close').click();
    expect(calls(f.fetchMock, 'close')).toHaveLength(1);
    expect(local).not.toHaveBeenCalled();
  });

  it.each(['invalidate', 'pagehide', 'abort'])('closes and clears active context on %s', async mode => {
    const f = fixture();
    await load(f);
    await generate(f);
    if (mode === 'invalidate') invalidateFleetReview(f.ctx);
    else if (mode === 'pagehide') window.dispatchEvent(new Event('pagehide'));
    else f.controller.abort();
    await vi.waitFor(() => expect(calls(f.fetchMock, 'close')).toHaveLength(1));
    expect(calls(f.fetchMock, 'close')[0][1]).toEqual(expect.objectContaining({
      method: 'POST', body: JSON.stringify({ briefing_id: 'brief-1' })
    }));
    syncFleetBriefingAdmission(f.ctx);
    expect(el('fleet-briefing-body').textContent).toEqual(mode === 'abort'
      ? expect.stringContaining('Summary') : '');
    expect(calls(f.fetchMock, 'close')).toHaveLength(1);
  });

  it('guards prepare and generate when keeper_ai turns off before click and ignores AbortError', async () => {
    const f = fixture();
    await load(f);
    f.ctx.state.experimentalFeatures.features.keeper_ai = false;
    el('btn-fleet-briefing-prepare').disabled = false;
    el('btn-fleet-briefing-prepare').click();
    expect(calls(f.fetchMock, 'prepare')).toHaveLength(0);

    f.ctx.state.experimentalFeatures.features.keeper_ai = true;
    syncFleetBriefingAdmission(f.ctx);
    await prepare(f);
    el('fleet-briefing-consent').checked = true;
    el('fleet-briefing-consent').dispatchEvent(new Event('change', { bubbles: true }));
    f.ctx.state.experimentalFeatures.features.keeper_ai = false;
    el('btn-fleet-briefing-send').disabled = false;
    el('btn-fleet-briefing-send').click();
    expect(calls(f.fetchMock, 'generate')).toHaveLength(0);

    f.ctx.state.experimentalFeatures.features.keeper_ai = true;
    syncFleetBriefingAdmission(f.ctx);
    const abortErr = Object.assign(new Error('aborted'), { name: 'AbortError' });
    f.fetchMock.mockImplementationOnce(() => Promise.reject(abortErr));
    el('fleet-briefing-consent').checked = true;
    el('fleet-briefing-consent').dispatchEvent(new Event('change', { bubbles: true }));
    el('btn-fleet-briefing-send').click();
    await Promise.resolve();
    expect(el('fleet-briefing-error').hidden).toBe(true);
  });

  it('handles alternate manifest window, counts, omissions, and provenance/navigation fallbacks', async () => {
    const openReports = vi.fn().mockResolvedValue(true);
    const f = fixture();
    f.ports.openEnclosureReport = undefined;
    f.ctx.actions = { openReports };
    intercept(f, 'prepare', reply({
      briefing_id: 'brief-alt', fleet_snapshot_hash: 'a'.repeat(64), prepared_projection_hash: 'b'.repeat(64),
      manifest: {
        fleet_snapshot_hash: 'a'.repeat(64), prepared_projection_hash: 'b'.repeat(64),
        provider: 'google',
        model: { id: 'gemini-2.5-flash', name: 'gemini-2.5-flash' },
        counts: { enclosures_total: 1, active_items: 1, reviewed_items: 0, coverage_gaps: 1 },
        room_reference: true,
        window: 'Custom 24h',
        evidence_count: 1,
        compacted: true,
        omissions: [{ section: '', count: 0 }, 99]
      }
    }));
    await load(f);
    await prepare(f);
    const manifestText = el('fleet-briefing-body').textContent;
    expect(manifestText).toContain('1 enclosure · 1 active item · 0 reviewed · 1 coverage limit · Room reference included');
    expect(manifestText).toContain('Custom 24h');
    expect(manifestText).toContain('Within briefing size limit');
    expect(manifestText).toContain('Omissions: details');

    intercept(f, 'prepare', reply({
      briefing_id: 'brief-1', fleet_snapshot_hash: 'a'.repeat(64), prepared_projection_hash: 'b'.repeat(64),
      manifest: {
        fleet_snapshot_hash: 'a'.repeat(64), prepared_projection_hash: 'b'.repeat(64),
        provider: 'google',
        model: { id: 'gemini-2.5-flash' },
        window_label: 'Fallback window',
        evidence_count: 2,
        projection_bytes: 512,
        compacted: true,
        omissions: 123
      }
    }));
    action('cancel').click();
    await prepare(f);
    expect(el('fleet-briefing-body').textContent).toContain('Fallback window');
    expect(el('fleet-briefing-body').textContent).toContain('512 bytes');

    intercept(f, 'generate', reply({
      briefing_id: 'brief-1', fleet_snapshot_hash: 'a'.repeat(64), prepared_projection_hash: 'b'.repeat(64),
      response: {
        briefing_summary: 'Alt summary.',
        cross_enclosure_patterns: [{
          category: 'enclosure_isolated', title: 'Single note', detail: 'Detail text.',
          evidence_ids: [], scope_ids: [], confidence: 'Low', uncertainty: ''
        }],
        missing_limited_evidence: [],
        manual_checks: [],
        approved_source_views: ['F-01', 'F-02']
      },
      source_views: {
        'F-01': { kind: 'fleet_queue', terrarium_id: 'terra' },
        'F-02': { kind: 'enclosure_report', terrarium_id: 'terra', scope_name: 'Terra' }
      },
      provenance: { provider: 'CustomAI', model: 'm-1', generated_at: '2026-04-19T12:00:00.000Z',
        fleet_snapshot_hash: 'a'.repeat(64), prepared_projection_hash: 'b'.repeat(64) }
    }));
    await generate(f);
    const outText = el('fleet-briefing-body').textContent;
    expect(outText).toContain('No additional uncertainty note supplied.');
    expect(outText).toContain('CustomAI');
    document.querySelector('[data-fleet-briefing-source="open-report"]').click();
    expect(openReports).toHaveBeenCalledWith('terra');
  });

  it('handles window.label, 204 responses, Retry-After header, and missing fetch gracefully', async () => {
    const f = fixture();
    intercept(f, 'prepare', reply({
      briefing_id: 'brief-lbl', fleet_snapshot_hash: 'a'.repeat(64), prepared_projection_hash: 'b'.repeat(64),
      manifest: {
        fleet_snapshot_hash: 'a'.repeat(64), prepared_projection_hash: 'b'.repeat(64),
        provider: 'google',
        model: { id: 'gemini-2.5-flash' },
        window: { label: 'Explicit label' },
        evidence_count: 1,
        projection_bytes: -5
      }
    }));
    await load(f);
    await prepare(f);
    expect(el('fleet-briefing-body').textContent).toContain('Explicit label');
    expect(el('fleet-briefing-body').textContent).toContain('Unknown size');

    f.fetchMock.mockImplementationOnce(() => Promise.resolve({
      ok: false, status: 429,
      headers: { get: name => (name === 'Retry-After' ? '12' : null) },
      json: async () => ({ code: 'COOLDOWN_ACTIVE' })
    }));
    el('fleet-briefing-consent').checked = true;
    el('fleet-briefing-consent').dispatchEvent(new Event('change', { bubbles: true }));
    el('btn-fleet-briefing-send').click();
    await vi.waitFor(() => expect(el('fleet-briefing-error').textContent).toContain('Wait 12 seconds'));

    f.fetchMock.mockImplementationOnce(() => Promise.resolve({ ok: true, status: 204, json: async () => null }));
    el('fleet-briefing-consent').checked = true;
    el('fleet-briefing-consent').dispatchEvent(new Event('change', { bubbles: true }));
    el('btn-fleet-briefing-send').click();
    await vi.waitFor(() => expect(el('fleet-briefing-error').textContent).toContain('CLIENT_CONTRACT'));

    action('cancel').click();
    f.ctx.deps.fetch = null;
    f.ctx.deps.window.fetch = undefined;
    const origFetch = globalThis.fetch;
    globalThis.fetch = undefined;
    try {
      el('btn-fleet-briefing-prepare').click();
      await vi.waitFor(() => expect(el('fleet-briefing-error').hidden).toBe(false));
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
