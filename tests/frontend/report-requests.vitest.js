import { describe, expect, it, vi } from 'vitest';
import { createReportRequests, isRestoredReadOnlyResponse, latestResponseActivity } from '../../public/app/core/report-requests.js';

function createPorts(fetch = vi.fn(async () => ({ ok: true, json: async () => ({ result: true }) }))) {
  const apiPathForTerrarium = vi.fn((url, scopeId) => /[?&]terrarium=/.test(url)
    ? url
    : `${url}${url.includes('?') ? '&' : '?'}terrarium=${encodeURIComponent(scopeId)}`);
  return { ...createReportRequests({ fetch, apiPathForTerrarium }), fetch, apiPathForTerrarium };
}

describe('core/report-requests', () => {
  it.each([
    [{}, null],
    [{ 'X-Gaia-Report-Generating': 'report-1' }, { reportGenerating: true, reportId: 'report-1', weeklyGenerating: false, weeklyWeek: null }],
    [{ 'X-Gaia-Weekly-Generating': '2026-07-11' }, { reportGenerating: false, reportId: null, weeklyGenerating: true, weeklyWeek: '2026-07-11' }],
    [{ 'X-Gaia-Report-Generating': '1', 'X-Gaia-Weekly-Generating': '1' }, { reportGenerating: true, reportId: null, weeklyGenerating: true, weeklyWeek: null }]
  ])('attaches latest activity metadata for headers %#', async (headers, activity) => {
    const ports = createPorts(vi.fn(async () => new Response(JSON.stringify({ status: 'absent' }), { headers })));
    const snapshot = await ports.requestLatestReport({ scopeId: 'custom' });
    expect(snapshot).toEqual({ status: 'absent' });
    expect(latestResponseActivity(snapshot)).toEqual(activity);
  });

  it('keeps restored response metadata out of snapshots and uses GET for read-only compilation', async () => {
    const ports = createPorts(vi.fn(async () => new Response(JSON.stringify({ status: 'absent' }), {
      headers: { 'X-Gaia-Restored-Mode': 'read-only' }
    })));
    const snapshot = await ports.requestLatestReport({ scopeId: 'custom' });
    expect(snapshot).toEqual({ status: 'absent' });
    expect(Object.keys(snapshot)).toEqual(['status']);
    expect(isRestoredReadOnlyResponse(snapshot)).toBe(true);
    await ports.requestReadOnlyReport({ scopeId: 'custom', range: { startDate: '2026-01-01', endDate: '2026-01-02' }, sections: { sensors: true }, reportId: 'ignored' });
    const [url, options] = ports.fetch.mock.calls[1];
    expect(options.method).toBe('GET');
    expect(Object.fromEntries(new URL(url, 'http://localhost').searchParams)).toEqual({
      startDate: '2026-01-01', endDate: '2026-01-02', sensors: 'true', terrarium: 'custom'
    });
  });

  it.each([
    ['POST', 403, 'RESTORED_INSTALLATION_READ_ONLY'],
    ['GET', 400, 'DATA_REPORT_RANGE_INVALID'],
    ['GET', 404, 'REPORT_SCOPE_UNAVAILABLE'],
    ['GET', 500, 'REPORT_VALIDATION_FAILED'],
    ['GET', 503, 'REPORT_DEMO_UNAVAILABLE']
  ])('preserves recognized %s %s error codes', async (method, status, code) => {
    const ports = createPorts(vi.fn(async () => new Response(JSON.stringify({ error: 'private', code }), { status })));
    await expect(ports.requestReport({ scopeId: 'custom', readOnly: method === 'GET' })).rejects.toMatchObject({ code });
  });
  it('reads the selected weekly archive and revision through the scoped report collection', async () => {
    const ports = createPorts();
    const signal = new AbortController().signal;
    await ports.requestWeeklyReport({ scopeId: 'room-reference', signal });
    await ports.requestWeeklyReport({ scopeId: 'room-reference', revision: 'saved-week', signal });
    const requests = ports.fetch.mock.calls.map(([url, options]) => {
      const parsed = new URL(url, 'http://localhost');
      return { path: parsed.pathname, query: Object.fromEntries(parsed.searchParams), method: options.method, signal: options.signal };
    });
    const query = { archive: 'weekly', terrarium: 'room-reference' };
    expect(requests).toEqual([
      { path: '/api/reports', query, method: 'GET', signal },
      { path: '/api/reports', query: { ...query, revision: 'saved-week' }, method: 'GET', signal }
    ]);
  });

  it('never manufactures receipt identity from a requested query id', async () => {
    const old = { contract_version: 'keeper-report-latest-v1', status: 'saved', report_id: 'old-request' };
    const ports = createPorts(vi.fn(async () => ({ ok: true, json: async () => old })));
    expect(await ports.requestReport({ scopeId: 'custom', reportId: 'new-request' })).toBe(old);
    expect((await ports.requestReportProgress({ scopeId: 'custom', reportId: 'new-request' })).report_id).toBe('old-request');
    delete old.report_id;
    expect((await ports.requestReport({ scopeId: 'custom', reportId: 'new-request' })).report_id).toBeUndefined();
  });

  it('qualifies a prefixed scope only when reading a registered workspace archive', async () => {
    const ports = createPorts();
    await ports.requestWeeklyReport({ scopeId: 'demo-fern', registeredWorkspace: true });
    await ports.requestWeeklyReport({ scopeId: 'demo-fern', revision: 'saved-week', registeredWorkspace: false });
    await ports.requestWeeklyReport({ scopeId: 'fern', registeredWorkspace: true });
    expect(ports.fetch.mock.calls.map(([url]) => new URL(url, 'http://localhost').searchParams.get('workspace')))
      .toEqual(['registered', null, null]);
  });
  it('builds a single explicitly scoped Reports URL and passes its AbortSignal', async () => {
    const ports = createPorts();
    const controller = new AbortController();

    await ports.requestReport({
      scopeId: 'room-reference',
      range: { timeframe: '30' },
      sections: { targets: true, residents: false },
      reportId: 'report 1',
      signal: controller.signal
    });

    const [url, options] = ports.fetch.mock.calls[0];
    const parsed = new URL(url, 'http://localhost');
    expect(parsed.pathname).toBe('/api/reports');
    expect([...parsed.searchParams.entries()]).toEqual([
      ['reportId', 'report 1'], ['timeframe', '30'], ['targets', 'true'],
      ['residents', 'false'], ['terrarium', 'room-reference']
    ]);
    expect(options.signal).toBe(controller.signal);
    expect(options.method).toBe('POST');
    expect(ports.apiPathForTerrarium).toHaveBeenCalledOnce();
  });

  it('encodes custom civil dates and progress scope independently', async () => {
    const ports = createPorts();
    await ports.requestReport({
      scopeId: 'ambient zone', range: { timeframe: 'custom', startDate: '2026-10-01', endDate: '2026-10-12' }, sections: {}
    });
    await ports.requestReportProgress({ scopeId: 'ambient zone', reportId: 'r-1' });

    const report = new URL(ports.fetch.mock.calls[0][0], 'http://localhost');
    expect(report.searchParams.get('startDate')).toBe('2026-10-01');
    expect(report.searchParams.get('endDate')).toBe('2026-10-12');
    expect(report.searchParams.get('timeframe')).toBeNull();
    const progress = new URL(ports.fetch.mock.calls[1][0], 'http://localhost');
    expect(progress.pathname).toBe('/api/reports/progress');
    expect(progress.searchParams.getAll('terrarium')).toEqual(['ambient zone']);
    expect(progress.searchParams.get('reportId')).toBe('r-1');
    expect(ports.fetch.mock.calls[1][1].method).toBe('GET');
  });

  it('reads latest without generation or range controls and returns the exact saved envelope', async () => {
    const saved = { contract_version: 'keeper-report-latest-v1', scope: { id: 'any enclosure', kind: 'enclosure' }, status: 'saved', saved_at: '2026-07-10T12:00:00Z', report: { markdown: '# Exact' } };
    const ports = createPorts(vi.fn(async () => ({ ok: true, json: async () => saved })));
    const signal = new AbortController().signal;
    expect(await ports.requestLatestReport({ scopeId: 'any enclosure', signal })).toBe(saved);
    const [url, options] = ports.fetch.mock.calls[0];
    expect(new URL(url, 'http://localhost').pathname).toBe('/api/reports/latest');
    expect([...new URL(url, 'http://localhost').searchParams.entries()]).toEqual([['terrarium', 'any enclosure']]);
    expect(options).toEqual({ method: 'GET', signal });
  });

  it.each([[409, 'REPORT_IN_PROGRESS'], [503, 'REPORT_SAVE_FAILED'], [503, 'REPORT_SAVE_UNCERTAIN']])
  ('retains only bounded recognized error codes for %s %s with sanitized copy', async (status, code) => {
    const ports = createPorts(vi.fn(async () => new Response(JSON.stringify({ error: '/private/secret', code }), { status })));
    await expect(ports.requestReport({ scopeId: 'custom' })).rejects.toMatchObject({ code, message: 'Reports could not be generated for this scope.' });
    await expect(ports.requestLatestReport({ scopeId: 'custom' })).rejects.toMatchObject({ message: 'The saved report could not be loaded for this enclosure.' });
  });

  it('returns generic bounded errors for failed requests and response decoding', async () => {
    const rejectedBody = vi.fn();
    const nonOkFetch = vi.fn(async () => ({ ok: false, json: rejectedBody }));
    const failed = createPorts(nonOkFetch);
    await expect(failed.requestReport({ scopeId: 'unknown-explicit' }))
      .rejects.toThrow('Reports could not be generated for this scope.');
    expect(rejectedBody).not.toHaveBeenCalled();

    const rejectedFetch = vi.fn(async () => { throw new Error('/private/path'); });
    await expect(createPorts(rejectedFetch).requestReportProgress({ scopeId: 'unknown-explicit' }))
      .rejects.toThrow('Reports progress is unavailable.');

    const invalidJson = createPorts(vi.fn(async () => ({ ok: true, json: async () => { throw new Error('/private/path'); } })));
    await expect(invalidJson.requestReport({ scopeId: 'unknown-explicit' }))
      .rejects.toThrow('The Reports response could not be read.');
  });

  it('preserves only the exact range error code from the bounded 400 response schema', async () => {
    const rawBodyText = '/private/path should never be exposed';
    const known = createPorts(vi.fn(async () => new Response(JSON.stringify({
      error: rawBodyText,
      code: 'DATA_REPORT_RANGE_INVALID'
    }), { status: 400, headers: { 'content-type': 'application/json' } })));

    await expect(known.requestReport({ scopeId: 'room-reference' })).rejects.toMatchObject({
      code: 'DATA_REPORT_RANGE_INVALID',
      message: 'The requested report range is invalid.'
    });

    const cases = [
      [400, { error: rawBodyText, code: 'OTHER_ERROR' }],
      [400, { code: 'DATA_REPORT_RANGE_INVALID' }],
      [400, { error: 42, code: 'DATA_REPORT_RANGE_INVALID' }],
      [400, { error: 'x'.repeat(5000), code: 'DATA_REPORT_RANGE_INVALID' }],
      [400, '{malformed json'],
      [500, { error: rawBodyText, code: 'DATA_REPORT_RANGE_INVALID' }]
    ];
    for (const [status, body] of cases) {
      const raw = typeof body === 'string' ? body : JSON.stringify(body);
      const ports = createPorts(vi.fn(async () => new Response(raw, {
        status,
        headers: { 'content-type': 'application/json' }
      })));
      const error = await ports.requestReport({ scopeId: 'unknown-explicit' }).catch(reason => reason);
      expect(error).toBeInstanceOf(Error);
      expect(error.message).toBe('Reports could not be generated for this scope.');
      expect(error.message).not.toContain(rawBodyText);
      expect(error.code).toBeUndefined();
    }
  });

  it('keeps abort identity and converts an aborted bounded error-body read to a generic error', async () => {
    let started = false;
    const body = new ReadableStream({
      pull() {
        started = true;
        return new Promise(() => {});
      }
    });
    const controller = new AbortController();
    const fetch = vi.fn(async (_url, options) => {
      expect(options.signal).toBe(controller.signal);
      return new Response(body, { status: 400, headers: { 'content-type': 'application/json' } });
    });
    const ports = createPorts(fetch);
    const pending = ports.requestReport({ scopeId: 'unknown-explicit', signal: controller.signal });
    await vi.waitFor(() => expect(started).toBe(true));
    controller.abort(new Error('/private/path abort details'));

    await expect(pending).rejects.toMatchObject({
      message: 'Reports could not be generated for this scope.'
    });
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0][1].signal).toBe(controller.signal);
  });

  it.each([
    [400, 'REPORT_SCOPE_REQUIRED'], [404, 'REPORT_SCOPE_UNAVAILABLE'],
    [409, 'REPORT_GENERATION_IN_PROGRESS'], [500, 'REPORT_GENERATION_FAILED'], [500, 'REPORT_VALIDATION_FAILED'],
    [503, 'REPORT_SAVE_TOO_LARGE'], [503, 'REPORT_RESTORE_BLOCKED'], [503, 'REPORT_GENERATION_BUSY'],
    [503, 'RESIDENT_CONTEXT_UNAVAILABLE'], [503, 'RESIDENT_CONTEXT_AMBIGUOUS']
  ])('retains the exact known POST status/code pair %s %s without raw server copy', async (status, code) => {
    const ports = createPorts(vi.fn(async () => new Response(JSON.stringify({ error: '<private report text>', code }), { status })));
    const error = await ports.requestReport({ scopeId: 'custom' }).catch(reason => reason);
    expect(error.code).toBe(code);
    expect(error.message).toBe('Reports could not be generated for this scope.');
    expect(error.message).not.toContain('private');
  });

  it.each([[400, 'REPORT_SCOPE_REQUIRED'], [404, 'REPORT_SCOPE_UNAVAILABLE'],
    [503, 'REPORT_LATEST_UNAVAILABLE'], [503, 'REPORT_RESTORE_BLOCKED']])
  ('retains only read-specific latest errors for %s %s, never progress errors', async (status, code) => {
    const ports = createPorts(vi.fn(async () => new Response(JSON.stringify({ error: '/private/path', code }), { status })));
    await expect(ports.requestLatestReport({ scopeId: 'custom' })).rejects.toMatchObject({ code });
    const progress = await ports.requestReportProgress({ scopeId: 'custom', reportId: 'r1' }).catch(error => error);
    expect(progress.code).toBeUndefined();
    expect(progress.message).toBe('Reports progress is unavailable.');
  });

  it.each([
    [500, { error: 'private', code: 'REPORT_GENERATION_BUSY' }],
    [409, { error: 'private', code: 'REPORT_GENERATION_BUSY' }],
    [503, { code: 'REPORT_GENERATION_BUSY' }],
    [503, { error: '', code: 'REPORT_GENERATION_BUSY' }],
    [503, { error: 'private', code: 'REPORT_GENERATION_BUSY', details: 'private' }],
    [503, { error: 'private', code: 'REPORT_GENERATION_BUSY_PRIVATE' }],
    [503, { error: 'private', code: 'REPORT_WORKER_EXITED' }],
    [503, { error: 'private', code: 'REPORT_LATEST_UNAVAILABLE' }],
    [503, { error: 'private', code: 'FUTURE_ERROR' }],
    [500, { error: 'private', code: 'REPORT_SAVE_FAILED' }],
    [503, { error: 'private', code: 'REPORT_VALIDATION_FAILED' }],
    [503, { error: 'private', code: 'REPORT_SAVE_FAILED', details: 'private' }],
    [503, { outcome: 'unavailable', code: 'RESIDENT_CONTEXT_UNAVAILABLE' }],
    [503, { error: '', code: 'REPORT_SAVE_FAILED' }],
    [503, null], [503, []], [503, '{truncated'],
    [503, { error: 'x'.repeat(4096), code: 'REPORT_SAVE_FAILED' }]
  ])('does not trust unknown, mismatched, malformed or oversized POST errors: %s %j', async (status, body) => {
    const ports = createPorts(vi.fn(async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })));
    const error = await ports.requestReport({ scopeId: 'custom' }).catch(reason => reason);
    expect(error.code).toBeUndefined();
    expect(error.message).toBe('Reports could not be generated for this scope.');
  });

  it('accepts busy only from an exact bounded POST503 body, never from latest or progress errors', async () => {
    for (const bytes of [4096, 4097]) {
      const base = { error: 'private', code: 'REPORT_GENERATION_BUSY' };
      base.error += 'x'.repeat(bytes - JSON.stringify(base).length);
      const fetch = vi.fn(async () => new Response(JSON.stringify(base), { status: 503 }));
      const ports = createPorts(fetch);
      const error = await ports.requestReport({ scopeId: 'custom' }).catch(reason => reason);
      expect(error.code).toBe(bytes === 4096 ? 'REPORT_GENERATION_BUSY' : undefined);
      expect(error.message).toBe('Reports could not be generated for this scope.');
      expect(fetch).toHaveBeenCalledOnce();
      for (const request of [ports.requestLatestReport, ports.requestReportProgress]) {
        const readError = await request({ scopeId: 'custom', reportId: 'r1' }).catch(reason => reason);
        expect(readError.code).toBeUndefined();
        expect(readError.message).not.toContain('private');
      }
    }
  });

  it('bounds streamed bytes without Content-Length and rejects malformed UTF-8 before trusting a code', async () => {
    const encoder = new TextEncoder();
    const cases = [
      [encoder.encode('{"error":"'), encoder.encode('x'.repeat(4096)), encoder.encode('","code":"REPORT_SAVE_FAILED"}')],
      [encoder.encode('{"error":"'), new Uint8Array([0xff]), encoder.encode('","code":"REPORT_SAVE_FAILED"}')]
    ];
    for (const chunks of cases) {
      const body = new ReadableStream({ start(stream) { chunks.forEach(chunk => stream.enqueue(chunk)); stream.close(); } });
      const ports = createPorts(vi.fn(async () => new Response(body, { status: 503 })));
      const error = await ports.requestReport({ scopeId: 'custom' }).catch(reason => reason);
      expect(error.code).toBeUndefined();
    }
  });

  it('never applies POST preservation codes to latest GET or successful-response decoding failures', async () => {
    const ports = createPorts(vi.fn(async () => new Response(JSON.stringify({ error: 'private', code: 'REPORT_SAVE_FAILED' }), { status: 503 })));
    expect((await ports.requestLatestReport({ scopeId: 'custom' }).catch(error => error)).code).toBeUndefined();
    const unreadable = createPorts(vi.fn(async () => new Response('{broken', { status: 200 })));
    await expect(unreadable.requestReport({ scopeId: 'custom' })).rejects.toMatchObject({ code: 'REPORT_RESPONSE_UNREADABLE' });
  });

  it('requires its explicit fetch and terrarium URL dependencies', () => {
    expect(() => createReportRequests({ apiPathForTerrarium: () => '' })).toThrow(/require fetch/);
    expect(() => createReportRequests({ fetch: vi.fn() })).toThrow(/require apiPathForTerrarium/);
  });
});
