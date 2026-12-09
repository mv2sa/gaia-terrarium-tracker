'use strict';

const path = require('path');
const { redactCredentials } = require('../lib/diagnostics-redaction');
const { buildSentryOptions, scrubSentryEvent, scrubSentrySpan, scrubSentryBreadcrumb,
  initializeSentry, getSentry, closeSentry, createMonitoredCronRunner, scrubSentryLog,
  createSentryDiagnosticsSink, resolveBrowserSentryConfig } = require('../lib/sentry-bootstrap');
const { createDiagnosticsLogger } = require('../lib/diagnostics-logger');
const { createDiagnosticRouter } = require('../routes/diagnostic');
const { decideApplicationAccess } = require('../lib/application-authorization');
const express = require('express');
const request = require('supertest');

afterEach(async () => { await closeSentry(); });

test('initialization is gated, idempotent, and close resets the client', async () => {
  const impl = { init: jest.fn(), close: jest.fn().mockResolvedValue(true) };
  expect(initializeSentry({ env: {}, sentryImpl: impl })).toBeNull();
  expect(initializeSentry({ env: { SENTRY_DSN: '  ' }, sentryImpl: impl })).toBeNull();
  expect(initializeSentry({ env: { SENTRY_DSN: 'x', JEST_WORKER_ID: '1' }, sentryImpl: impl })).toBeNull();
  expect(impl.init).not.toHaveBeenCalled();
  expect(initializeSentry({ env: { SENTRY_DSN: 'x', JEST_WORKER_ID: '1' }, sentryImpl: impl, allowInTest: true })).toBe(impl);
  expect(initializeSentry({ env: { SENTRY_DSN: 'x' } })).toBe(impl);
  expect(getSentry()).toBe(impl);
  expect(await closeSentry(123)).toBe(true);
  expect(impl.close).toHaveBeenCalledWith(123);
  expect(getSentry()).toBeNull();
  expect(await closeSentry()).toBe(true);
});

test('options lock down collection and parse sampling', () => {
  const options = buildSentryOptions({ env: { SENTRY_DSN: 'x', IMAGE_VERSION: 'v1', SENTRY_ENVIRONMENT: 'test', SENTRY_TRACES_SAMPLE_RATE: '0.25' } });
  expect(options).toMatchObject({ dsn: 'x', environment: 'test', release: 'v1', tracesSampleRate: 0.25,
    dataCollection: { userInfo: false, cookies: false,
      httpHeaders: { request: { allow: ['content-type', 'accept'] }, response: { allow: ['content-type', 'cache-control'] } },
      httpBodies: [], urlQueryParams: false, graphQL: { document: false, variables: false },
      genAI: { inputs: false, outputs: false }, mcp: { inputs: false, outputs: false },
      databaseQueryData: false, queues: false, stackFrameVariables: false, frameContextLines: 5 } });
  expect(options.beforeSend).toEqual(expect.any(Function));
  expect(options.beforeSendSpan).toEqual(expect.any(Function));
  expect(options.beforeBreadcrumb).toEqual(expect.any(Function));
  for (const [raw, expected] of [['', 0.2], ['no', 0.2], ['-1', 0], ['2', 1], ['0', 0], ['1', 1]]) {
    expect(buildSentryOptions({ env: { SENTRY_TRACES_SAMPLE_RATE: raw } }).tracesSampleRate).toBe(expected);
  }
  expect(buildSentryOptions({ env: { IMAGE_REVISION: 'rev' } })).toMatchObject({ release: 'rev', environment: 'production', tracesSampleRate: 0.2 });
  expect(buildSentryOptions({ env: { NODE_ENV: 'development' } }).environment).toBe('development');
});

test('events scrub private data, paths and cyclic structures', () => {
  const root = path.resolve(__dirname, '..');
  const options = { appRoot: root, notesDir: '/private/notes' };
  const extra = { value: '/private/notes/file 100.64.1.2 token=abc' };
  extra.cycle = extra;
  const event = { user: { id: 'private' }, server_name: 'my-private-host', message: 'SENTRY_DSN=https://key@sentry.io/1',
    request: { data: 'private', cookies: 'private', query_string: 'secret', env: {}, url: 'http://192.168.1.5/',
      headers: { Authorization: 'x', Cookie: 'y', 'X-Forwarded-For': 'z', Host: 'h', Accept: '/home/user/a' } },
    exception: { values: [{ value: 'password=abc', stacktrace: { frames: [{ filename: `${root}/server.js`, abs_path: `${root}/lib/x.js` }] } }] },
    breadcrumbs: [{ message: '192.168.1.5', data: { cookie: 'x', info: '/private/notes' } }],
    tags: { foo: '100.64.1.2' }, extra, contexts: { foo: { value: '/home/user/a' } } };
  scrubSentryEvent(event, options);
  expect(event.user).toBeUndefined();
  expect(event.server_name).toBeUndefined();
  expect(event.request).toEqual({ url: '/', headers: { Accept: '/home/<USER>/a' } });
  expect(event.message).toContain('SENTRY_DSN=[REDACTED]');
  expect(event.exception.values[0]).toMatchObject({ value: 'password=[REDACTED]',
    stacktrace: { frames: [{ filename: '<APP_ROOT>/server.js', abs_path: '<APP_ROOT>/lib/x.js' }] } });
  expect(event.extra).toEqual({ value: '<NOTES_DIR>/file <PRIVATE_IP> token=[REDACTED]', cycle: '[REDACTED]' });
  expect(event.breadcrumbs[0]).toEqual({ message: '<PRIVATE_IP>', data: { info: '<NOTES_DIR>' } });
  expect(event.tags.foo).toBe('<PRIVATE_IP>');
  expect(event.contexts.foo.value).toBe('/home/<USER>/a');
});

test('span and breadcrumb attributes are filtered and redacted', () => {
  const span = scrubSentrySpan({ description: '192.168.1.5', data: {
    'http.request.header.Authorization': 'x', 'client.address': 'x', 'url.query': 'x',
    'db.statement': 'x', 'url.query.params': 'x', safe: 'token=abc'
  } });
  expect(span).toEqual({ description: '<PRIVATE_IP>', data: { safe: 'token=[REDACTED]' } });
  expect(scrubSentryBreadcrumb({ message: '100.64.1.2', data: { COOKIE: 'x', body: 'x', safe: 'password=x' } }))
    .toEqual({ message: '<PRIVATE_IP>', data: { safe: 'password=[REDACTED]' } });
});

test('cron monitor reports real task result even when telemetry fails', async () => {
  const sentry = { captureCheckIn: jest.fn().mockReturnValue('id') };
  const options = { sentry, monitorSlug: 'sweep', schedule: '17 * * * *' };
  expect(await createMonitoredCronRunner(async () => 42, options)()).toBe(42);
  expect(sentry.captureCheckIn).toHaveBeenNthCalledWith(1, { monitorSlug: 'sweep', status: 'in_progress' },
    { schedule: { type: 'crontab', value: '17 * * * *' } });
  expect(sentry.captureCheckIn).toHaveBeenNthCalledWith(2, { monitorSlug: 'sweep', checkInId: 'id', status: 'ok' });
  const error = new Error('failed');
  await expect(createMonitoredCronRunner(async () => { throw error; }, options)()).rejects.toBe(error);
  expect(sentry.captureCheckIn).toHaveBeenLastCalledWith({ monitorSlug: 'sweep', checkInId: 'id', status: 'error' });
  sentry.captureCheckIn.mockImplementation(() => { throw error; });
  expect(await createMonitoredCronRunner(async () => 3, options)()).toBe(3);
  await expect(createMonitoredCronRunner(async () => { throw error; }, options)()).rejects.toBe(error);
});

test('hooks apply redaction and tolerate absent and non-object inputs', () => {
  const opts = buildSentryOptions({ env: { NOTES_DIR: '/private/notes' } });
  expect(opts.beforeSend({ message: '/private/notes 192.168.1.5' }).message).toBe('<NOTES_DIR> <PRIVATE_IP>');
  expect(opts.beforeSendSpan({ description: 'token=abc' }).description).toBe('token=[REDACTED]');
  expect(opts.beforeBreadcrumb({ message: 'password=abc' }).message).toBe('password=[REDACTED]');
  for (const scrub of [scrubSentryEvent, scrubSentrySpan, scrubSentryBreadcrumb]) {
    expect(scrub(null)).toBeNull();
    expect(scrub('text')).toBe('text');
    expect(scrub({})).toEqual({});
  }
  expect(scrubSentryEvent({ request: { url: 1, headers: 'x' }, message: 1,
    exception: { values: [{ value: 1, stacktrace: { frames: [{ filename: 1 }] } }, {}] },
    breadcrumbs: [null, { data: 'x' }], tags: null })).toBeTruthy();
  expect(scrubSentrySpan({ description: 1, data: 'x' })).toEqual({ description: 1, data: 'x' });
  expect(scrubSentryBreadcrumb({ message: 1, data: 'x' })).toEqual({ message: 1, data: 'x' });
  expect(scrubSentryEvent({ extra: { text: 'token=abc', empty: null, count: 1 } }).extra.text).toBe('token=[REDACTED]');
});

test('deep redaction bounds depth and handles repeated references', () => {
  const shared = { text: 'password=x' };
  const root = {};
  let node = root;
  for (let i = 0; i < 21; i++) {
    node.next = {};
    node = node.next;
  }
  const event = scrubSentryEvent({ extra: { root, first: shared, second: shared } });
  node = event.extra.root;
  for (let i = 0; i < 19; i++) node = node.next;
  expect(node).toBe('[REDACTED]');
  expect(event.extra.first.text).toBe('password=[REDACTED]');
  expect(event.extra.second.text).toBe('password=[REDACTED]');
});

test('close clears state on failure without clearing a newer client', async () => {
  const failed = { init: jest.fn(), close: jest.fn().mockRejectedValue(new Error('failure')) };
  initializeSentry({ env: { SENTRY_DSN: 'x' }, sentryImpl: failed });
  await expect(closeSentry()).resolves.toBe(false);
  expect(getSentry()).toBeNull();
  let resolveClose;
  const first = { init: jest.fn(), close: () => new Promise(resolve => { resolveClose = resolve; }) };
  const second = { init: jest.fn(), close: jest.fn().mockResolvedValue(true) };
  initializeSentry({ env: { SENTRY_DSN: 'x' }, sentryImpl: first });
  const pending = closeSentry();
  initializeSentry({ env: { SENTRY_DSN: 'x' }, sentryImpl: second });
  resolveClose(false);
  expect(await pending).toBe(false);
  expect(getSentry()).toBe(second);
});

test('helper module loading does not initialize SDK; explicit initialization is lazy', () => {
  const originalDsn = process.env.SENTRY_DSN;
  const originalWorker = process.env.JEST_WORKER_ID;
  const impl = { init: jest.fn(), close: jest.fn() };
  try {
    jest.doMock('@sentry/node', () => impl);
    process.env.SENTRY_DSN = 'x';
    delete process.env.JEST_WORKER_ID;
    jest.isolateModules(() => {
      const bootstrap = require('../lib/sentry-bootstrap');
      expect(bootstrap.getSentry()).toBeNull();
      expect(bootstrap.initializeSentry()).toBe(impl);
    });
    expect(impl.init).toHaveBeenCalledTimes(1);
  } finally {
    if (originalDsn === undefined) delete process.env.SENTRY_DSN;
    else process.env.SENTRY_DSN = originalDsn;
    if (originalWorker === undefined) delete process.env.JEST_WORKER_ID;
    else process.env.JEST_WORKER_ID = originalWorker;
    jest.dontMock('@sentry/node');
  }
});

test('redacts Sentry DSNs, auth tokens, and Sentry-Bearer headers', () => {
  expect(redactCredentials('SENTRY_DSN=https://key@sentry.io/123')).toBe('SENTRY_DSN=[REDACTED]');
  expect(redactCredentials('SENTRY_AUTH_TOKEN=sntryu_exampletoken123456')).toBe('SENTRY_AUTH_TOKEN=[REDACTED]');
  expect(redactCredentials('https://key@o123.ingest.us.sentry.io/456')).toBe('[REDACTED_SENTRY_DSN]');
  expect(redactCredentials('token sntryu_0123456789abcdef0123456789')).toBe('token [REDACTED]');
  expect(redactCredentials('token sntrys_0123456789abcdef0123456789')).toBe('token [REDACTED]');
  expect(redactCredentials('Authorization: Sentry-Bearer sntryu_abcdef0123456789')).toBe('Authorization: Sentry-Bearer [REDACTED]');
  expect(redactCredentials('Authorization: Sentry-Bearer opaque-token-value')).toBe('Authorization: Bearer [REDACTED]');
});

test('structured log hook scrubs sensitive values and handles non-objects', () => {
  const opts = buildSentryOptions({ env: { NOTES_DIR: '/private/notes' } });
  expect(opts.enableLogs).toBe(true);
  expect(opts.beforeSendLog({ body: '/private/notes token=abc',
    attributes: { Cookie: 'secret', 'X-Real-IP': 'secret', nested: { Authorization: 'secret', value: '100.64.1.2' } } }))
    .toEqual({ body: '<NOTES_DIR> token=[REDACTED]', attributes: { nested: { value: '<PRIVATE_IP>' } } });
  expect(scrubSentryLog(null)).toBeNull();
  expect(scrubSentryLog('text')).toBe('text');
  expect(scrubSentryLog({ body: 1, attributes: 'x' })).toEqual({ body: 1, attributes: 'x' });
});

test('diagnostics sink only forwards warnings and errors and isolates failures', () => {
  expect(createSentryDiagnosticsSink(null)).toBeNull();
  const logger = { warn: jest.fn(), error: jest.fn(() => { throw new Error('offline'); }) };
  const sink = createSentryDiagnosticsSink({ logger });
  for (const level of ['log', 'info', 'debug']) sink(level, 'scope', 'message');
  expect(logger.warn).not.toHaveBeenCalled();
  sink('warn', 'scope', 'message');
  expect(logger.warn).toHaveBeenCalledWith('message', { scope: 'scope' });
  expect(() => sink('error', 'scope', 'message')).not.toThrow();
  expect(logger.error).toHaveBeenCalledWith('message', { scope: 'scope' });
  expect(createSentryDiagnosticsSink()).toBeNull();
});

test('logger forwards already redacted records, inherits the sink and isolates errors', () => {
  const ring = { push: jest.fn() };
  const underlying = { warn: jest.fn(), error: jest.fn() };
  const onRecord = jest.fn(() => { throw new Error('offline'); });
  const logger = createDiagnosticsLogger({ ring, underlying, onRecord, scope: 'root' });
  logger.warn('token=abc');
  logger.child('child').error('password=abc');
  expect(onRecord.mock.calls).toEqual([['warn', 'root', 'token=[REDACTED]'], ['error', 'child', 'password=[REDACTED]']]);
  expect(ring.push).toHaveBeenCalledTimes(2);
  expect(underlying.warn).toHaveBeenCalledWith('token=abc');
  expect(underlying.error).toHaveBeenCalledWith('password=abc');
});

test('browser configuration respects opt-in, test gate, override and defaults', () => {
  expect(resolveBrowserSentryConfig({})).toEqual({ enabled: false });
  expect(resolveBrowserSentryConfig({ SENTRY_DSN: ' x ', JEST_WORKER_ID: '1' })).toEqual({ enabled: false });
  expect(resolveBrowserSentryConfig({ SENTRY_DSN: 'x', SENTRY_BROWSER_ENABLED: '0' })).toEqual({ enabled: false });
  expect(resolveBrowserSentryConfig({ SENTRY_DSN: ' https://pub@sentry.io/1 ', NODE_ENV: 'development' }))
    .toEqual({ enabled: true, dsn: 'https://pub@sentry.io/1', environment: 'development', release: null, tracesSampleRate: 0.2 });
  expect(resolveBrowserSentryConfig({ SENTRY_DSN: 'x', SENTRY_BROWSER_DSN: ' https://pub@sentry.io/2 ', JEST_WORKER_ID: '1',
    SENTRY_ENVIRONMENT: 'prod', IMAGE_VERSION: 'v1', SENTRY_TRACES_SAMPLE_RATE: '2' }, { allowInTest: true }))
    .toEqual({ enabled: true, dsn: 'https://pub@sentry.io/2', environment: 'prod', release: 'v1', tracesSampleRate: 1 });
  expect(resolveBrowserSentryConfig({ SENTRY_DSN: 'https://pub@sentry.io/1', IMAGE_REVISION: 'rev', SENTRY_TRACES_SAMPLE_RATE: '0' }))
    .toMatchObject({ environment: 'production', release: 'rev', tracesSampleRate: 0 });
});

test('client telemetry route defaults disabled and forbids unauthenticated access in policy', async () => {
  const app = express();
  app.use(createDiagnosticRouter({ routes: ['bundle'], service: {} }));
  const response = await request(app).get('/api/diagnostics/client-telemetry');
  expect(response.status).toBe(200);
  expect(response.headers['cache-control']).toBe('no-store');
  expect(response.body).toEqual({ enabled: false });
  const options = { method: 'GET', path: '/api/diagnostics/client-telemetry', localAuthEnabled: true };
  expect(decideApplicationAccess(options)).toMatchObject({ allowed: false, status: 403 });
  for (const role of ['keeper', 'owner']) {
    expect(decideApplicationAccess({ ...options, isDemoScope: true, user: { id: 'user', role } }).allowed).toBe(true);
  }
});

test('restored mode and invalid DSNs prevent browser and backend initialization', () => {
  const init = jest.fn();
  const dsn = 'https://pub@o1.ingest.us.sentry.io/1';
  expect(initializeSentry({ env: { SENTRY_DSN: dsn, GAIA_RESTORED_JOB: 'job-1' }, sentryImpl: { init }, allowInTest: true })).toBeNull();
  expect(init).not.toHaveBeenCalled();
  expect(resolveBrowserSentryConfig({ SENTRY_DSN: dsn, GAIA_RESTORED_JOB: 'job-1' })).toEqual({ enabled: false });
  expect(resolveBrowserSentryConfig({ SENTRY_DSN: 'https://pub:secret@o1.ingest.us.sentry.io/1' })).toEqual({ enabled: false });
  expect(resolveBrowserSentryConfig({ SENTRY_DSN: `${dsn}?secret=x#fragment` })).toMatchObject({ enabled: true, dsn });
  expect(initializeSentry({ env: { SENTRY_DSN: dsn }, sentryImpl: { init: () => { throw new Error('bad'); } } })).toBeNull();
});

test('streamed spans and logs remove private attributes and magic DNS', () => {
  const opts = buildSentryOptions({ env: { SENTRY_DSN: 'https://pub@example.com/123' } });
  expect(opts.beforeSendSpan({ name: 'my.example.ts.net', attributes: { 'url.full': 'https://100.64.1.2/path?token=x',
    'server.address': 'secret', 'user_agent.original': 'private', 'http.request.header.accept': 'private' } }))
    .toEqual({ name: '<TAILSCALE_HOST>', attributes: { 'url.full': '/path' } });
  expect(opts.beforeSendLog({ message: 'my.example.ts.net https://pub@example.com/123',
    attributes: { 'network.peer.address': 'private', safe: '192.168.1.5' } }))
    .toEqual({ message: '<TAILSCALE_HOST> [REDACTED]', attributes: { safe: '<PRIVATE_IP>' } });
});

test('hung Sentry close is bounded and lifecycle drains', async () => {
  const { createRuntimeLifecycle } = require('../lib/runtime-lifecycle');
  const lifecycle = createRuntimeLifecycle();
  initializeSentry({ env: { SENTRY_DSN: 'x' }, sentryImpl: { init() {}, close: () => new Promise(() => {}) } });
  lifecycle.registerResource('sentry', () => closeSentry(10));
  expect(await lifecycle.shutdown('test')).toMatchObject({ status: 'drained' });
  expect(getSentry()).toBeNull();
});

test('real SDK envelopes scrub error, streamed span and structured log', async () => {
  const Sentry = jest.requireActual('@sentry/node');
  const envelopes = [];
  const dsn = 'https://pub@o1.ingest.us.sentry.io/1';
  Sentry.init(buildSentryOptions({ env: { SENTRY_DSN: dsn, SENTRY_TRACES_SAMPLE_RATE: '1',
    NOTES_DIR: '/private/notes' }, transport: () => ({
    send: envelope => { envelopes.push(envelope); return Promise.resolve({ statusCode: 200 }); },
    flush: () => Promise.resolve(true)
  }) }));
  Sentry.captureException(new Error('password=secret 100.64.1.2 my.example.ts.net /private/notes'));
  await Sentry.startSpan({ name: 'my.example.ts.net', attributes: { 'server.address': '192.168.1.5',
    'network.peer.address': '100.64.1.2', 'url.full': 'https://my.example.ts.net/a?cookie=secret',
    'user_agent.original': 'private-agent' } }, async () => {});
  Sentry.logger.error('password=secret my.example.ts.net 192.168.1.5 /private/notes', { cookie: 'private-cookie' });
  await Sentry.close(2000);
  const payload = JSON.stringify(envelopes);
  expect(envelopes.length).toBeGreaterThan(0);
  const itemTypes = new Set(envelopes.flatMap(env => (env[1] || []).map(item => item[0]?.type)));
  expect(itemTypes.has('event')).toBe(true);
  expect(itemTypes.has('span')).toBe(true);
  expect(itemTypes.has('log')).toBe(true);
  expect(payload).not.toMatch(/100\.64\.1\.2|192\.168\.1\.5|my\.example\.ts\.net|private-cookie|private-agent|\/private\/notes/);
  expect(payload).not.toContain(require('os').hostname());
});

test('strips IPv6 ULA origins, blocks helper-only/whitespace-restored init, reports real sweep errors, and keeps flush out of shutdown deadline', async () => {
  const fs = require('fs');
  const os = require('os');
  const { createRuntimeLifecycle } = require('../lib/runtime-lifecycle');
  const { createRuntimeProcess } = require('../lib/runtime-process');
  const { sweepIdleSessionWorkspaces } = require('../lib/demo-workspace');

  const ipv6Event = scrubSentryEvent({
    message: 'peer fd7a:115c:a1e0::1',
    request: { url: 'http://[fd7a:115c:a1e0::1]:3003/api/version?secret=1' }
  });
  expect(ipv6Event.message).toBe('peer <PRIVATE_IP>');
  expect(ipv6Event.request.url).toBe('/api/version');

  const impl = { init: jest.fn(), close: jest.fn().mockResolvedValue(true) };
  expect(initializeSentry({ env: { SENTRY_DSN: 'https://pub@o1.ingest.us.sentry.io/1', TERRARIUM_HELPERS_ONLY: '1' }, sentryImpl: impl, allowInTest: true })).toBeNull();
  expect(initializeSentry({ env: { SENTRY_DSN: 'https://pub@o1.ingest.us.sentry.io/1', GAIA_RESTORED_JOB: '   ' }, sentryImpl: impl, allowInTest: true })).toBeNull();
  expect(initializeSentry({ env: { SENTRY_DSN: 'https://pub@o1.ingest.us.sentry.io/1', https_proxy: 'http://127.0.0.1:8888' }, sentryImpl: impl, allowInTest: true })).toBeNull();
  expect(initializeSentry({ env: { SENTRY_DSN: 'https://pub@notexample.com/1', https_proxy: 'http://127.0.0.1:8888', no_proxy: 'example.com' }, sentryImpl: impl, allowInTest: true })).toBeNull();
  expect(initializeSentry({ env: { SENTRY_DSN: 'https://pub@o1.ingest.us.sentry.io/1', https_proxy: 'http://127.0.0.1:8888', no_proxy: '*' }, sentryImpl: impl, allowInTest: true })).toBeNull();
  expect(initializeSentry({ env: { SENTRY_DSN: 'http://pub@127.0.0.1:9999/1', http_proxy: 'http://127.0.0.1:8888' }, sentryImpl: impl, allowInTest: true })).toBeNull();
  expect(impl.init).not.toHaveBeenCalled();
  expect(initializeSentry({ env: { SENTRY_DSN: 'https://pub@o1.ingest.us.sentry.io/1', https_proxy: 'http://127.0.0.1:8888', no_proxy: '.sentry.io' }, sentryImpl: impl, allowInTest: true })).toBe(impl);
  await closeSentry();

  // Real demo-workspace sweep error (ENOTDIR) propagates through createMonitoredCronRunner -> status: 'error'
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sentry-sweep-err-'));
  try {
    const fakeFile = path.join(root, 'not-a-dir');
    const notesDir = path.join(root, 'notes');
    fs.writeFileSync(fakeFile, 'x');
    fs.mkdirSync(notesDir);
    const captureCheckIn = jest.fn(() => 'chk-err');
    const runner = createMonitoredCronRunner(sweepIdleSessionWorkspaces, {
      monitorSlug: 'gaia-demo-workspace-sweep',
      schedule: '17 * * * *',
      sentry: { captureCheckIn }
    });
    await expect(runner({ demoNotesDir: fakeFile, notesDir })).rejects.toThrow();
    expect(captureCheckIn).toHaveBeenCalledWith({ checkInId: 'chk-err', monitorSlug: 'gaia-demo-workspace-sweep', status: 'error' });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }

  // Near-deadline drain: post-drain Sentry flush runs strictly AFTER lifecycle drains (zero impact on deadline/exit)
  const scheduled = [];
  const lifecycle = createRuntimeLifecycle({
    timeoutMs: 40,
    cancelReserveMs: 5,
    setTimeoutFn: (fn, ms) => { const token = { fn, ms, cleared: false }; scheduled.push(token); return token; },
    clearTimeoutFn: token => { if (token) token.cleared = true; }
  });
  const proc = { on: jest.fn(), exit: jest.fn(), exitCode: undefined };
  const runtimeProc = createRuntimeProcess({ runtimeLifecycle: lifecycle, processTarget: proc, logger: { log: jest.fn() } });
  let releaseFlush;
  let afterDrainCalled = false;
  runtimeProc.registerAfterDrain(() => {
    afterDrainCalled = true;
    return new Promise(resolve => { releaseFlush = resolve; });
  });
  const stopPromise = runtimeProc.stop('SIGTERM');
  await new Promise(resolve => setImmediate(resolve));
  expect(afterDrainCalled).toBe(true);
  expect(scheduled.every(token => token.cleared)).toBe(true);
  releaseFlush(false);
  const result = await stopPromise;
  expect(result.status).toBe('drained');
  expect(proc.exit).not.toHaveBeenCalled();
  expect(proc.exitCode).toBeUndefined();
});

test('composed server returns disabled telemetry with local auth off', async () => {
  const fs = require('fs');
  const os = require('os');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sentry-app-'));
  const oldEnv = process.env;
  let app;
  try {
    process.env = { ...oldEnv, TERRARIUM_HELPERS_ONLY: '1', LOCAL_AUTH_ENABLED: '0',
      NOTES_DIR: path.join(root, 'notes'), TIMELAPSE_DIR: path.join(root, 'timelapse'),
      PUBLIC_DIR: path.join(root, 'public'), DEMO_NOTES_DIR: path.join(root, 'demo'),
      BACKUP_EXPORT_STAGING_DIR: path.join(root, 'exports'), BACKUP_RESTORE_STAGING_DIR: path.join(root, 'restores') };
    for (const dir of ['notes', 'timelapse', 'public']) fs.mkdirSync(path.join(root, dir));
    jest.isolateModules(() => { app = require('../server'); });
    const response = await request(app).get('/api/diagnostics/client-telemetry');
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ enabled: false });
    expect(response.headers['cache-control']).toBe('no-store');
  } finally {
    await app?.locals.overviewTimeline?.close();
    process.env = oldEnv;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('child process exits naturally after closeSentry even against a stalled TCP collector', async () => {
  const net = require('net');
  const { spawn } = require('child_process');
  const sockets = new Set();
  let onConnection;
  const connected = new Promise(resolve => { onConnection = resolve; });
  const stalledServer = net.createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    onConnection();
    // Accept the HTTP request and intentionally never respond.
  });
  await new Promise(resolve => stalledServer.listen(0, '127.0.0.1', resolve));
  const { port } = stalledServer.address();
  const dsn = `http://deadbeefdeadbeefdeadbeefdeadbeef@127.0.0.1:${port}/1`;
  const script = [
    "const b = require('./lib/sentry-bootstrap');",
    "const s = b.initializeSentry({ env: { SENTRY_DSN: process.env.TEST_DSN }, allowInTest: true });",
    "s.captureException(new Error('stalled collector test'));",
    "process.on('SIGTERM', () => { void b.closeSentry(150); });",
    "console.log('READY');"
  ].join('\n');
  const child = spawn(process.execPath, ['-e', script], {
    cwd: path.resolve(__dirname, '..'),
    env: { ...process.env, TEST_DSN: dsn, SENTRY_DSN: '' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  try {
    await connected;
    child.kill('SIGTERM');
    const exitResult = await new Promise(resolve => {
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });
    expect(exitResult).toEqual({ code: 0, signal: null });
    // Also exercise the abortable transport tracker in-process for coverage.
    const inProcess = initializeSentry({ env: { SENTRY_DSN: dsn }, allowInTest: true });
    inProcess.captureException(new Error('in-process stalled collector test'));
    await new Promise(resolve => setImmediate(resolve));
    expect(await closeSentry(50)).toBe(false);
    // Cover https: transport builder path without connecting.
    const httpsOpts = buildSentryOptions({ env: { SENTRY_DSN: 'https://pub@127.0.0.1/1' } });
    expect(typeof httpsOpts.transport({ url: 'https://127.0.0.1/api/1/envelope/', headers: {}, recordDroppedEvent: () => {} }).send).toBe('function');
    // Verify a child process with an inherited stalled https_proxy declines Sentry instead of hanging on proxy CONNECT.
    const proxyScript = [
      "const b = require('./lib/sentry-bootstrap');",
      "const s = b.initializeSentry({ env: process.env, allowInTest: true });",
      "if (s !== null) process.exit(2);",
      "void b.closeSentry(50);"
    ].join('\n');
    const proxyChild = spawn(process.execPath, ['-e', proxyScript], {
      cwd: path.resolve(__dirname, '..'),
      env: { ...process.env, SENTRY_DSN: 'https://pub@o1.ingest.us.sentry.io/1', https_proxy: `http://127.0.0.1:${port}`, no_proxy: '' },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const proxyExit = await new Promise(resolve => proxyChild.once('exit', (code, signal) => resolve({ code, signal })));
    expect(proxyExit).toEqual({ code: 0, signal: null });
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => stalledServer.close(resolve));
  }
}, 5000);
