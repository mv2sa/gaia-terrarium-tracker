'use strict';

const { PassThrough } = require('stream');

const {
  DEFAULT_PI_API_URL,
  PiFetchError,
  buildPiUrl,
  createPiClient,
  normalizeBaseUrl,
  normalizePiPath,
  piOfflinePayload
} = require('../lib/pi-fetch');

describe('pi-fetch helpers', () => {
  test('normalizes base URLs and request paths', () => {
    expect(DEFAULT_PI_API_URL).toBe('');
    expect(normalizeBaseUrl()).toBe(DEFAULT_PI_API_URL);
    expect(normalizeBaseUrl(null)).toBe(DEFAULT_PI_API_URL);
    expect(normalizeBaseUrl('   ')).toBe('');
    expect(normalizeBaseUrl('http://pi.local:8080///')).toBe('http://pi.local:8080');
    expect(normalizeBaseUrl('')).toBe('');
    expect(normalizePiPath('api/sensors/latest')).toBe('/api/sensors/latest');
    expect(normalizePiPath('/api/sensors/latest')).toBe('/api/sensors/latest');
    expect(buildPiUrl('http://pi.local:8080/', 'api/sensors/latest')).toBe('http://pi.local:8080/api/sensors/latest');
    expect(buildPiUrl('', 'api/sensors/latest')).toBe('/api/sensors/latest');
  });

  test('rejects invalid paths and unavailable fetch implementations', async () => {
    expect(() => normalizePiPath('')).toThrow(PiFetchError);
    const originalFetch = global.fetch;
    delete global.fetch;
    try {
      await expect(createPiClient({ baseUrl: 'http://pi.local' }).getJson('/api/sensors/map'))
        .rejects.toMatchObject({ code: 'FETCH_UNAVAILABLE' });
    } finally {
      global.fetch = originalFetch;
    }
  });

  test('returns the standard offline payload shape', () => {
    const err = new PiFetchError('failed');
    expect(err).toMatchObject({ name: 'PiFetchError', message: 'failed', code: 'PI_FETCH_FAILED', status: null });
    expect(piOfflinePayload()).toEqual({ error: 'Pi sensors offline', code: 'PI_OFFLINE' });
    expect(piOfflinePayload('Pi sensors offline and no local cache available'))
      .toEqual({ error: 'Pi sensors offline and no local cache available', code: 'PI_OFFLINE' });
  });

  test('performs GET requests without adding an init object when no timeout is requested', async () => {
    const fetchImpl = jest.fn(async () => ({ ok: true, json: async () => ({ ok: true }) }));
    const client = createPiClient({ baseUrl: 'http://pi.local:8080/', fetchImpl });
    await expect(client.getJson('/api/sensors/map')).resolves.toEqual({ ok: true });
    expect(client.baseUrl).toBe('http://pi.local:8080');
    expect(client.url('/api/sensors/map')).toBe('http://pi.local:8080/api/sensors/map');
    expect(fetchImpl).toHaveBeenCalledWith('http://pi.local:8080/api/sensors/map');
  });

  test('uses default options and global fetch when no client options are supplied', async () => {
    const originalFetch = global.fetch;
    global.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ ok: true }) }));
    try {
      const client = createPiClient();
      await expect(client.requestJson('/api/sensors/map')).resolves.toEqual({ ok: true });
      expect(client.baseUrl).toBe(DEFAULT_PI_API_URL);
      expect(global.fetch).toHaveBeenCalledWith('/api/sensors/map');
    } finally {
      global.fetch = originalFetch;
    }
  });

  test('sends JSON bodies for POST and PUT requests', async () => {
    const fetchImpl = jest.fn(async () => ({ ok: true, json: async () => ({ saved: true }) }));
    const client = createPiClient({ baseUrl: 'http://pi.local', fetchImpl });
    await expect(client.postJson('/api/sensors/history/exists', { probes: [] })).resolves.toEqual({ saved: true });
    await expect(client.putJson('/api/sensors/map', { probes: [{ channel: 0 }] })).resolves.toEqual({ saved: true });
    await expect(client.postJson('/api/sensors/history/exists')).resolves.toEqual({ saved: true });
    expect(fetchImpl.mock.calls[0][1]).toMatchObject({ method: 'POST', headers: { 'Content-Type': 'application/json' } });
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body)).toEqual({ probes: [] });
    expect(fetchImpl.mock.calls[1][1]).toMatchObject({ method: 'PUT', headers: { 'Content-Type': 'application/json' } });
    expect(JSON.parse(fetchImpl.mock.calls[1][1].body)).toEqual({ probes: [{ channel: 0 }] });
    expect(JSON.parse(fetchImpl.mock.calls[2][1].body)).toEqual({});
  });

  test('supports explicit request init and classifies non-ok responses', async () => {
    const fetchImpl = jest.fn(async () => ({ ok: false, status: 502, json: async () => ({}) }));
    const client = createPiClient({ baseUrl: 'http://pi.local', fetchImpl });
    await expect(client.requestJson('/api/sensors/map', { method: 'PATCH', init: { method: 'PATCH' } }))
      .rejects.toMatchObject({ code: 'PI_BAD_STATUS', status: 502, message: 'Pi responded with status 502' });
    expect(fetchImpl).toHaveBeenCalledWith('http://pi.local/api/sensors/map', { method: 'PATCH' });
  });

  test('non-ok responses dispose the body without reading or exposing it, without a lifecycle', async () => {
    const cancel = jest.fn(async () => {}), json = jest.fn();
    const client = createPiClient({ fetchImpl: async () => ({ ok: false, status: 502, body: { cancel }, json }) });
    await expect(client.getJson('/error')).rejects.toMatchObject({ code: 'PI_BAD_STATUS', status: 502 });
    expect(cancel).toHaveBeenCalledTimes(1); expect(json).not.toHaveBeenCalled();
    cancel.mockRejectedValueOnce(new Error('private body or URL'));
    await expect(client.getJson('/error')).rejects.toMatchObject({
      code: 'PI_BODY_DISPOSAL_FAILED', status: 502, message: 'Pi response body disposal failed.'
    });
    expect(json).not.toHaveBeenCalled();
  });

  test('non-ok response disposal remains caller-bounded without a lifecycle', async () => {
    let rejectDisposal;
    const disposal = new Promise((resolve, reject) => { rejectDisposal = reject; });
    const client = createPiClient({ fetchImpl: async () => ({ ok: false, status: 502, body: { cancel: () => disposal } }) });
    await expect(client.getJson('/error', { timeoutMs: 5 })).rejects.toMatchObject({ code: 'PI_TIMEOUT', status: 502 });
    rejectDisposal(new Error('late private disposal failure'));
    await new Promise(resolve => setImmediate(resolve));
  });

  test('non-ok empty HTTP responses need no body disposal', async () => {
    const client = createPiClient({ fetchImpl: async () => ({ ok: false, status: 404, body: null }) });
    await expect(client.getJson('/missing')).rejects.toMatchObject({ code: 'PI_BAD_STATUS', status: 404 });
  });

  test('adds an abort signal only when a positive timeout is requested', async () => {
    const fetchImpl = jest.fn(async (_url, init) => ({ ok: true, signalPresent: !!init?.signal, json: async () => ({ signalPresent: !!init?.signal }) }));
    const client = createPiClient({ baseUrl: 'http://pi.local', fetchImpl });
    await expect(client.getJson('/api/sensors/latest', { timeoutMs: 10 })).resolves.toEqual({ signalPresent: true });
    await expect(client.getJson('/api/sensors/latest', { timeoutMs: 0 })).resolves.toEqual({ signalPresent: false });
    expect(fetchImpl.mock.calls[0][1].signal).toBeTruthy();
    expect(fetchImpl.mock.calls[1]).toEqual(['http://pi.local/api/sensors/latest']);
  });

  test('falls back to a normal fetch when AbortController is unavailable', async () => {
    const originalAbortController = global.AbortController;
    global.AbortController = undefined;
    const fetchImpl = jest.fn(async (_url, init) => ({ ok: true, json: async () => ({ method: init.method }) }));
    try {
      const client = createPiClient({ baseUrl: 'http://pi.local', fetchImpl });
      await expect(client.requestJson('/api/sensors/map', { method: 'PATCH', init: { method: 'PATCH' }, timeoutMs: 10 }))
        .resolves.toEqual({ method: 'PATCH' });
      expect(fetchImpl).toHaveBeenCalledWith('http://pi.local/api/sensors/map', { method: 'PATCH' });
    } finally {
      global.AbortController = originalAbortController;
    }
  });

  test('combines an existing signal with timeout handling without aborting the caller controller', async () => {
    const controller = new AbortController();
    const fetchImpl = jest.fn(async (_url, init) => ({ ok: true, json: async () => ({ sameSignal: init.signal === controller.signal }) }));
    const client = createPiClient({ baseUrl: 'http://pi.local', fetchImpl });
    await expect(client.requestJson('/api/sensors/latest', { init: { signal: controller.signal }, timeoutMs: 10 }))
      .resolves.toEqual({ sameSignal: false });
    expect(controller.signal.aborted).toBe(false);
  });

  test('aborts requests when the timeout fires', async () => {
    jest.useFakeTimers();
    try {
      const fetchImpl = jest.fn((_url, init) => new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')));
      }));
      const client = createPiClient({ baseUrl: 'http://pi.local', fetchImpl });
      const pending = client.getJson('/api/sensors/latest', { timeoutMs: 5 });
      jest.advanceTimersByTime(5);
      await expect(pending).rejects.toMatchObject({ code: 'PI_TIMEOUT', status: null });
    } finally {
      jest.useRealTimers();
    }
  });

  test('uses fixture responses without making live calls', async () => {
    const fetchImpl = jest.fn();
    const fixtureResolver = jest.fn(async ({ path, method, body }) => {
      if (path === '/api/sensors/latest' && method === 'GET') return { probes: { Demo: body || null } };
      return undefined;
    });
    const client = createPiClient({ baseUrl: 'http://pi.local', fetchImpl, fixtureResolver });
    await expect(client.getJson('/api/sensors/latest', { live: false })).resolves.toEqual({ probes: { Demo: null } });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(fixtureResolver).toHaveBeenCalledWith({ path: '/api/sensors/latest', method: 'GET', body: undefined });
  });

  test('keeps the deadline through JSON parsing even when the body ignores abort', async () => {
    jest.useFakeTimers();
    try {
      const client = createPiClient({ fetchImpl: async () => ({ ok: true, json: () => new Promise(() => {}) }) });
      const pending = expect(client.getJson('/latest', { timeoutMs: 4000 })).rejects.toMatchObject({ code: 'PI_TIMEOUT' });
      await jest.advanceTimersByTimeAsync(4000);
      await pending;
      expect(jest.getTimerCount()).toBe(0);
    } finally { jest.useRealTimers(); }
  });

  test('sanitizes JSON failures and preserves Abort classification during body reads', async () => {
    for (const [error, expected] of [[new SyntaxError('private url'), { code: 'PI_BAD_JSON' }],
      [Object.assign(new Error('aborted'), { name: 'AbortError' }), { name: 'AbortError' }]]) {
      const client = createPiClient({ fetchImpl: async () => ({ ok: true, json: async () => { throw error; } }) });
      await expect(client.getJson('/latest')).rejects.toMatchObject(expected);
    }
  });

  test('blocks live calls when requested and no fixture is available', async () => {
    const fetchImpl = jest.fn();
    await expect(createPiClient({ baseUrl: 'http://pi.local', fetchImpl }).getJson('/api/sensors/latest', { live: false }))
      .rejects.toMatchObject({ code: 'PI_LIVE_DISABLED' });
    await expect(createPiClient({
      baseUrl: 'http://pi.local',
      fetchImpl,
      fixtureResolver: async () => undefined
    }).getJson('/api/sensors/latest', { live: false }))
      .rejects.toMatchObject({ code: 'PI_LIVE_DISABLED' });
    await expect(createPiClient({ baseUrl: 'http://pi.local', fetchImpl, live: false }).getJson('/api/sensors/latest'))
      .rejects.toMatchObject({ code: 'PI_LIVE_DISABLED' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test('falls through to live fetch when a fixture resolver has no match', async () => {
    const fetchImpl = jest.fn(async () => ({ ok: true, json: async () => ({ live: true }) }));
    const client = createPiClient({
      baseUrl: 'http://pi.local',
      fetchImpl,
      fixtureResolver: async () => undefined
    });
    await expect(client.getJson('/api/sensors/latest')).resolves.toEqual({ live: true });
    expect(fetchImpl).toHaveBeenCalledWith('http://pi.local/api/sensors/latest');
  });

  test('client-level live false blocks unmatched fixture paths unless a request explicitly allows live calls', async () => {
    const fetchImpl = jest.fn(async () => ({ ok: true, json: async () => ({ live: true }) }));
    const client = createPiClient({
      baseUrl: 'http://pi.local',
      fetchImpl,
      live: false,
      fixtureResolver: async () => undefined
    });
    await expect(client.getJson('/api/sensors/latest')).rejects.toMatchObject({ code: 'PI_LIVE_DISABLED' });
    await expect(client.getJson('/api/sensors/latest', { live: true })).resolves.toEqual({ live: true });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test('forwards top-level signal to fetch options and allows timeoutMs: 0 without timer race', async () => {
    let observedSignal;
    let finishFetch;
    const fetchImpl = jest.fn((_url, init) => {
      observedSignal = init?.signal;
      return new Promise(resolve => {
        finishFetch = () => resolve({ ok: true, json: async () => ({ ok: true }) });
      });
    });
    const client = createPiClient({ baseUrl: 'http://pi.local', fetchImpl });
    const controller = new AbortController();
    const pending = client.getJson('/api/sensors/history', { signal: controller.signal, timeoutMs: 0 });
    expect(observedSignal).toBeDefined();
    expect(observedSignal.aborted).toBe(false);
    controller.abort('test_abort');
    expect(observedSignal.aborted).toBe(true);
    finishFetch();
    await pending;
  });

  test('immediately propagates a pre-aborted external signal to the transport', async () => {
    let seenSignal;
    const fetchImpl = jest.fn(async (_url, init) => {
      seenSignal = init.signal;
      return { ok: true, json: async () => ({ received: true }) };
    });
    const controller = new AbortController();
    controller.abort('already_cancelled');
    const client = createPiClient({ fetchImpl });
    await expect(client.getJson('/history', { signal: controller.signal })).resolves.toEqual({ received: true });
    expect(seenSignal.aborted).toBe(true);
  });

  test('bounded reader handles zero-byte and string chunks and object payloads', async () => {
    const { createSummaryEnvelope } = require('../lib/overview-summary-envelope');
    const values = [new Uint8Array(0), Buffer.from('[]')];
    const body = {
      getReader() {
        return {
          async read() {
            if (values.length) return { done: false, value: values.shift() };
            return { done: true };
          },
          async cancel() {}
        };
      }
    };
    const client = createPiClient({ fetchImpl: async () => ({ ok: true, body }) });
    await expect(client.getJson('/history', { envelope: createSummaryEnvelope() })).resolves.toEqual([]);

    const arrayBuffer = Uint8Array.from(Buffer.from('[]')).buffer;
    const arrayBufferBody = {
      getReader() {
        let sent = false;
        return {
          async read() {
            if (sent) return { done: true };
            sent = true;
            return { done: false, value: arrayBuffer };
          },
          async cancel() {}
        };
      }
    };
    const arrayBufferClient = createPiClient({ fetchImpl: async () => ({ ok: true, body: arrayBufferBody }) });
    await expect(arrayBufferClient.getJson('/history', { envelope: createSummaryEnvelope() })).resolves.toEqual([]);

    let cancelResolved = false;
    let releaseCancel;
    const stringChunkBody = {
      getReader() {
        let sent = false;
        return {
          async read() {
            if (sent) return { done: true };
            sent = true;
            return { done: false, value: '[]' };
          },
          async cancel() {
            await new Promise(resolve => { releaseCancel = resolve; });
            cancelResolved = true;
          },
        };
      }
    };
    const stringClient = createPiClient({ fetchImpl: async () => ({ ok: true, body: stringChunkBody }) });
    const stringPending = stringClient.getJson('/history', { envelope: createSummaryEnvelope() });
    await new Promise(resolve => setImmediate(resolve));
    expect(cancelResolved).toBe(false);
    releaseCancel();
    await expect(stringPending).rejects.toMatchObject({ code: 'SENSOR_HISTORY_SOURCE_UNSUPPORTED_BODY' });
    expect(cancelResolved).toBe(true);

    const objectBody = {
      getReader() {
        let sent = false;
        return {
          async read() {
            if (sent) return { done: true };
            sent = true;
            return { done: false, value: Buffer.from('{"ok":true}') };
          },
          async cancel() {}
        };
      }
    };
    const objectClient = createPiClient({ fetchImpl: async () => ({ ok: true, body: objectBody }) });
    await expect(objectClient.getJson('/history', { envelope: createSummaryEnvelope() }))
      .rejects.toMatchObject({ code: 'SENSOR_HISTORY_SOURCE_INVALID' });
  });

  test('row-envelope overflow is rejected before JSON.parse materializes the array', async () => {
    const { createSummaryEnvelope } = require('../lib/overview-summary-envelope');
    const body = {
      getReader() {
        let sent = false;
        return {
          async read() {
            if (sent) return { done: true };
            sent = true;
            return { done: false, value: Buffer.from('[1,2]') };
          },
          async cancel() {}
        };
      }
    };
    const client = createPiClient({ fetchImpl: async () => ({ ok: true, body }) });
    const parse = jest.spyOn(JSON, 'parse');
    try {
      await expect(client.getJson('/history', {
        envelope: createSummaryEnvelope({ maxRows: 1 })
      })).rejects.toMatchObject({ code: 'SENSOR_HISTORY_SOURCE_OVERFLOW' });
      expect(parse).not.toHaveBeenCalled();
    } finally { parse.mockRestore(); }
  });

  test('array row preflight handles escaped strings, nested containers, empty arrays, and invalid JSON', async () => {
    const { createSummaryEnvelope } = require('../lib/overview-summary-envelope');
    const payload = ' [ {"text":"comma, bracket ] and escaped \\" quote plus slash \\\\ path","nested":[1,{"x":"]"}]}, [3,4], "comma,bracket]" ] ';
    const client = createPiClient({ fetchImpl: async () => new Response(payload, { status: 200 }) });
    await expect(client.getJson('/history', { envelope: createSummaryEnvelope({ maxRows: 3 }) }))
      .resolves.toEqual(JSON.parse(payload));
    const emptyClient = createPiClient({ fetchImpl: async () => new Response(' \n [] \t', { status: 200 }) });
    await expect(emptyClient.getJson('/history', { envelope: createSummaryEnvelope() })).resolves.toEqual([]);
    for (const invalidPayload of ['[1,]', '[,1]', '[}]', '[   ', '[1']) {
      const invalidClient = createPiClient({ fetchImpl: async () => new Response(invalidPayload, { status: 200 }) });
      await expect(invalidClient.getJson('/history', { envelope: createSummaryEnvelope() }))
        .rejects.toMatchObject({ code: 'PI_BAD_JSON' });
    }
  });

  test('bounded mode awaits cancellation for an unsupported non-reader body', async () => {
    const { createSummaryEnvelope } = require('../lib/overview-summary-envelope');
    let cancelResolved = false;
    let releaseCancel;
    const client = createPiClient({ fetchImpl: async () => ({ ok: true, body: {
      cancel: async () => {
        await new Promise(resolve => { releaseCancel = resolve; });
        cancelResolved = true;
      }
    } }) });
    const pending = client.getJson('/history', { envelope: createSummaryEnvelope() });
    await new Promise(resolve => setImmediate(resolve));
    expect(cancelResolved).toBe(false);
    releaseCancel();
    await expect(pending).rejects.toMatchObject({ code: 'SENSOR_HISTORY_SOURCE_UNBOUNDED' });
    expect(cancelResolved).toBe(true);

    const runtimeLifecycle = {
      registerCancellation: jest.fn(),
      run: jest.fn((_name, operation) => operation()),
      reportFailure: jest.fn()
    };
    const cancellationFailure = createPiClient({
      runtimeLifecycle,
      fetchImpl: async () => ({ ok: true, body: { cancel: async () => { throw new Error('dispose failed'); } } })
    });
    await expect(cancellationFailure.getJson('/history', { envelope: createSummaryEnvelope() }))
      .rejects.toMatchObject({ code: 'PI_BODY_DISPOSAL_FAILED' });
    expect(runtimeLifecycle.reportFailure).toHaveBeenCalledWith('pi-body-disposal');
  });

  test('enforces envelope byte budget while streaming JSON body before materialization', async () => {
    const { createSummaryEnvelope } = require('../lib/overview-summary-envelope');
    const envelope = createSummaryEnvelope({ maxBytes: 100 });
    const largeChunk = Buffer.alloc(150, 'a');
    let cancelled = false;
    const body = {
      getReader() {
        let readCount = 0;
        return {
          async read() {
            readCount++;
            if (readCount === 1) return { done: false, value: largeChunk };
            return { done: true };
          },
          async cancel() {
            cancelled = true;
          }
        };
      }
    };
    const fetchImpl = jest.fn(async () => ({ ok: true, body }));
    const client = createPiClient({ baseUrl: 'http://pi.local', fetchImpl });
    await expect(client.getJson('/api/sensors/history', { envelope })).rejects.toMatchObject({
      code: 'SENSOR_HISTORY_SOURCE_OVERFLOW'
    });
    expect(cancelled).toBe(true);
  });

  test('rejects and waits for disposal of unsupported Node readable bodies in bounded mode', async () => {
    const { createSummaryEnvelope } = require('../lib/overview-summary-envelope');
    class DelayedClosePassThrough extends PassThrough {
      destroy(error) {
        this.destroyRequested = true;
        this.pendingDestroyError = error;
        return this;
      }
      finishDestroy() { return PassThrough.prototype.destroy.call(this, this.pendingDestroyError); }
    }
    const body = new DelayedClosePassThrough();
    const client = createPiClient({ fetchImpl: async () => ({ ok: true, body }) });
    let settled = false;
    const pending = client.getJson('/history', { envelope: createSummaryEnvelope() })
      .then(value => { settled = true; return value; }, error => { settled = true; throw error; });
    await new Promise(resolve => setImmediate(resolve));
    expect(body.destroyRequested).toBe(true);
    expect(settled).toBe(false);
    body.finishDestroy();
    await expect(pending).rejects.toMatchObject({ code: 'SENSOR_HISTORY_SOURCE_UNSUPPORTED_BODY' });
    expect(body.closed).toBe(true);
  });

  test('rejects summary response without a bounded streaming body', async () => {
    const { createSummaryEnvelope } = require('../lib/overview-summary-envelope');
    const client = createPiClient({ fetchImpl: async () => ({ ok: true, json: async () => [] }) });
    await expect(client.getJson('/history', { envelope: createSummaryEnvelope() }))
      .rejects.toMatchObject({ code: 'SENSOR_HISTORY_SOURCE_UNBOUNDED', status: null });
  });

  test('runtime lifecycle cancellation aborts registered live transports', async () => {
    let cancelTransports;
    let observedSignal;
    const runtimeLifecycle = {
      registerCancellation: jest.fn((_name, cancel) => { cancelTransports = cancel; }),
      run: jest.fn((_name, operation) => operation())
    };
    const client = createPiClient({
      runtimeLifecycle,
      fetchImpl: (_url, init) => {
        observedSignal = init?.signal;
        return new Promise((_resolve, reject) => observedSignal.addEventListener('abort', () => {
          const error = new Error('cancelled');
          error.name = 'AbortError';
          reject(error);
        }));
      }
    });
    const pending = client.getJson('/history', { timeoutMs: 0 });
    await Promise.resolve();
    cancelTransports();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(observedSignal.aborted).toBe(true);
    expect(runtimeLifecycle.registerCancellation).toHaveBeenCalledWith('pi-transports', expect.any(Function));
  });
});
