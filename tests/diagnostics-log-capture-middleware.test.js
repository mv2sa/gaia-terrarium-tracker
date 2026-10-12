'use strict';

const { createDiagnosticsLogCapture } = require('../lib/middleware/diagnostics-log-capture');
const { ARCADIA_DEMO_ACTIVE } = require('../lib/middleware/arcadia-scope-policy');
const { createDiagnosticsLogRing } = require('../lib/diagnostics-log-ring');
const { createDiagnosticsLogger } = require('../lib/diagnostics-logger');

function fakeLoggerWithChild(overrides = {}) {
  const info = jest.fn();
  const child = jest.fn(() => ({ info, child: jest.fn() }));
  return { child, info, ...overrides };
}

function fakeRes() {
  const res = { on: jest.fn(), statusCode: 200 };
  return res;
}

function triggerFinish(res) {
  const call = res.on.mock.calls.find(([event]) => event === 'finish');
  expect(call).toBeDefined();
  return call[1]();
}

describe('createDiagnosticsLogCapture', () => {
  test('registers exactly one "finish" listener and calls next() exactly once', () => {
    const logger = fakeLoggerWithChild();
    const middleware = createDiagnosticsLogCapture({ logger });
    const req = { method: 'GET', path: '/api/config', tPaths: { demo: false } };
    const res = fakeRes();
    const next = jest.fn();

    middleware(req, res, next);

    expect(res.on).toHaveBeenCalledTimes(1);
    expect(res.on).toHaveBeenCalledWith('finish', expect.any(Function));
    expect(next).toHaveBeenCalledTimes(1);
  });

  test('derives a scoped child logger once at construction time (not per request), threading redactionOptions', () => {
    const logger = fakeLoggerWithChild();
    const redactionOptions = { notesDir: '/notes' };
    createDiagnosticsLogCapture({ logger, redactionOptions, scope: 'http' });

    expect(logger.child).toHaveBeenCalledTimes(1);
    expect(logger.child).toHaveBeenCalledWith('http', { redactionOptions });
  });

  test('defaults scope to "http" when not overridden', () => {
    const logger = fakeLoggerWithChild();
    createDiagnosticsLogCapture({ logger });

    expect(logger.child).toHaveBeenCalledWith('http', {});
  });

  test('captures only method, req.path, status, and duration -- never query/header/body/cookie -- on finish', () => {
    const scopedInfo = jest.fn();
    const logger = fakeLoggerWithChild({ info: scopedInfo, child: jest.fn(() => ({ info: scopedInfo })) });
    let tick = 1000;
    const nowMs = () => tick;
    const middleware = createDiagnosticsLogCapture({ logger, nowMs });
    const req = {
      method: 'POST',
      path: '/api/upload',
      query: { secret: 'q' },
      headers: { authorization: 'Bearer abc' },
      body: { password: 'hunter2' },
      cookies: { session: 'xyz' },
      tPaths: { demo: false }
    };
    const res = fakeRes();
    res.statusCode = 201;

    middleware(req, res, jest.fn());
    tick = 1042; // 42ms later
    triggerFinish(res);

    expect(scopedInfo).toHaveBeenCalledTimes(1);
    const [message] = scopedInfo.mock.calls[0];
    expect(message).toBe('POST /api/upload -> 201 (42ms)');
    expect(message).not.toContain('secret');
    expect(message).not.toContain('Bearer');
    expect(message).not.toContain('hunter2');
    expect(message).not.toContain('xyz');
  });

  test('skips capture entirely for a demo-scoped request (req.tPaths.demo === true)', () => {
    const scopedInfo = jest.fn();
    const logger = fakeLoggerWithChild({ info: scopedInfo, child: jest.fn(() => ({ info: scopedInfo })) });
    const middleware = createDiagnosticsLogCapture({ logger });
    const req = { method: 'GET', path: '/api/observations', tPaths: { demo: true, workspaceKey: 'session-a' } };
    const res = fakeRes();

    middleware(req, res, jest.fn());
    triggerFinish(res);

    expect(scopedInfo).not.toHaveBeenCalled();
  });

  test('skips capture for two distinct concurrent Arcadia demo sessions -- neither contaminates the global ring', () => {
    const scopedInfo = jest.fn();
    const logger = fakeLoggerWithChild({ info: scopedInfo, child: jest.fn(() => ({ info: scopedInfo })) });
    const middleware = createDiagnosticsLogCapture({ logger });

    const reqSessionA = { method: 'GET', path: '/api/observations', tPaths: { demo: true, workspaceKey: 'session-a' } };
    const resSessionA = fakeRes();
    const reqSessionB = { method: 'POST', path: '/api/upload', tPaths: { demo: true, workspaceKey: 'session-b' } };
    const resSessionB = fakeRes();

    middleware(reqSessionA, resSessionA, jest.fn());
    middleware(reqSessionB, resSessionB, jest.fn());
    triggerFinish(resSessionA);
    triggerFinish(resSessionB);

    expect(scopedInfo).not.toHaveBeenCalled();
  });

  test('skips an active Demo session on a global policy route even when tPaths looks non-demo', () => {
    const scopedInfo = jest.fn();
    const logger = fakeLoggerWithChild({ child: jest.fn(() => ({ info: scopedInfo })) });
    const middleware = createDiagnosticsLogCapture({ logger });
    const req = {
      method: 'POST',
      path: '/api/backup/export/jobs',
      tPaths: { demo: false, terrariumId: 'primary' },
      [ARCADIA_DEMO_ACTIVE]: true
    };
    const res = fakeRes();

    middleware(req, res, jest.fn());
    triggerFinish(res);

    expect(scopedInfo).not.toHaveBeenCalled();
  });

  test('skips a request when the injected session classifier identifies an active Demo workspace', () => {
    const scopedInfo = jest.fn();
    const logger = fakeLoggerWithChild({ child: jest.fn(() => ({ info: scopedInfo })) });
    const isActiveDemoSession = jest.fn(() => true);
    const middleware = createDiagnosticsLogCapture({ logger, isActiveDemoSession });
    const req = {
      method: 'GET',
      path: '/api/terrariums',
      tPaths: { demo: false, terrariumId: 'primary' }
    };
    const res = fakeRes();

    middleware(req, res, jest.fn());
    triggerFinish(res);

    expect(isActiveDemoSession).toHaveBeenCalledWith(req);
    expect(scopedInfo).not.toHaveBeenCalled();
  });

  test('does not inspect Demo session storage for ordinary scoped requests', () => {
    const scopedInfo = jest.fn();
    const logger = fakeLoggerWithChild({ child: jest.fn(() => ({ info: scopedInfo })) });
    const isActiveDemoSession = jest.fn(() => false);
    const middleware = createDiagnosticsLogCapture({ logger, isActiveDemoSession });
    const req = {
      method: 'GET',
      path: '/api/config',
      tPaths: { demo: false, terrariumId: 'primary' }
    };
    const res = fakeRes();

    middleware(req, res, jest.fn());
    triggerFinish(res);

    expect(isActiveDemoSession).not.toHaveBeenCalled();
    expect(scopedInfo).toHaveBeenCalledTimes(1);
  });

  test('skips Demo lifecycle paths case-insensitively with or without a trailing slash', () => {
    const scopedInfo = jest.fn();
    const logger = fakeLoggerWithChild({ child: jest.fn(() => ({ info: scopedInfo })) });
    const middleware = createDiagnosticsLogCapture({ logger });

    for (const requestPath of ['/api/demo', '/API/DEMO/STATUS/']) {
      const req = {
        method: 'GET',
        path: requestPath,
        tPaths: { demo: false, terrariumId: 'primary' }
      };
      const res = fakeRes();
      middleware(req, res, jest.fn());
      triggerFinish(res);
    }

    expect(scopedInfo).not.toHaveBeenCalled();
  });

  test('captures a normal (non-demo) request even when req.tPaths is present but demo is not true', () => {
    const scopedInfo = jest.fn();
    const logger = fakeLoggerWithChild({ info: scopedInfo, child: jest.fn(() => ({ info: scopedInfo })) });
    const middleware = createDiagnosticsLogCapture({ logger });
    const req = { method: 'GET', path: '/api/terrariums', tPaths: { demo: false, terrariumId: 'primary' } };
    const res = fakeRes();

    middleware(req, res, jest.fn());
    triggerFinish(res);

    expect(scopedInfo).toHaveBeenCalledTimes(1);
  });

  test('skips a request when req.tPaths is absent because non-demo scope cannot be proven', () => {
    const scopedInfo = jest.fn();
    const logger = fakeLoggerWithChild({ info: scopedInfo, child: jest.fn(() => ({ info: scopedInfo })) });
    const middleware = createDiagnosticsLogCapture({ logger });
    const req = { method: 'GET', path: '/api/demo/status' };
    const res = fakeRes();

    middleware(req, res, jest.fn());
    triggerFinish(res);

    expect(scopedInfo).not.toHaveBeenCalled();
  });

  test('clamps duration to zero instead of going negative when the injected clock is not monotonic', () => {
    const scopedInfo = jest.fn();
    const logger = fakeLoggerWithChild({ info: scopedInfo, child: jest.fn(() => ({ info: scopedInfo })) });
    let tick = 5000;
    const nowMs = () => tick;
    const middleware = createDiagnosticsLogCapture({ logger, nowMs });
    const req = { method: 'GET', path: '/api/config', tPaths: { demo: false } };
    const res = fakeRes();

    middleware(req, res, jest.fn());
    tick = 4000; // clock moved backward
    triggerFinish(res);

    expect(scopedInfo).toHaveBeenCalledWith('GET /api/config -> 200 (0ms)');
  });

  test('defaults nowMs to Date.now when not overridden', () => {
    const scopedInfo = jest.fn();
    const logger = fakeLoggerWithChild({ info: scopedInfo, child: jest.fn(() => ({ info: scopedInfo })) });
    const middleware = createDiagnosticsLogCapture({ logger });
    const req = { method: 'GET', path: '/api/config', tPaths: { demo: false } };
    const res = fakeRes();

    middleware(req, res, jest.fn());
    triggerFinish(res);

    expect(scopedInfo).toHaveBeenCalledTimes(1);
    expect(scopedInfo.mock.calls[0][0]).toMatch(/^GET \/api\/config -> 200 \(\d+ms\)$/);
  });

  test('swallows a logger/formatter failure inside the finish handler without throwing', () => {
    const logger = fakeLoggerWithChild({
      info: jest.fn(() => { throw new Error('formatting exploded'); }),
      child: jest.fn(() => ({ info: () => { throw new Error('formatting exploded'); } }))
    });
    const middleware = createDiagnosticsLogCapture({ logger });
    const req = { method: 'GET', path: '/api/config', tPaths: { demo: false } };
    const res = fakeRes();
    const next = jest.fn();

    middleware(req, res, next);

    expect(() => triggerFinish(res)).not.toThrow();
    expect(next).toHaveBeenCalledTimes(1);
  });

  test('falls back to the injected logger as-is when it does not implement child()', () => {
    const info = jest.fn();
    const logger = { info }; // no .child()
    const nowMs = () => 7777; // deterministic: identical start/finish reading -> 0ms duration
    const middleware = createDiagnosticsLogCapture({ logger, nowMs });
    const req = { method: 'GET', path: '/api/config', tPaths: { demo: false } };
    const res = fakeRes();

    middleware(req, res, jest.fn());
    triggerFinish(res);

    expect(info).toHaveBeenCalledWith('GET /api/config -> 200 (0ms)');
  });

  test('never throws even when constructed with no dependencies object at all (deps defaults to {})', () => {
    const middleware = createDiagnosticsLogCapture();
    const req = { method: 'GET', path: '/api/config' };
    const res = fakeRes();
    const next = jest.fn();

    middleware(req, res, next);

    expect(() => triggerFinish(res)).not.toThrow();
    expect(next).toHaveBeenCalledTimes(1);
  });

  test('integration: an end-to-end request through the real ring + logger redacts a path secret and is retained for a normal session', () => {
    const ring = createDiagnosticsLogRing();
    const redactionOptions = { notesDir: '/srv/terrarium/notes' };
    const logger = createDiagnosticsLogger({
      ring,
      underlying: { info: () => {} },
      redactionOptions
    });
    const middleware = createDiagnosticsLogCapture({ logger, scope: 'http' });

    const req = { method: 'GET', path: '/srv/terrarium/notes/primary/config.json', tPaths: { demo: false } };
    const res = fakeRes();
    res.statusCode = 200;

    middleware(req, res, jest.fn());
    triggerFinish(res);

    const [entry] = ring.snapshot();
    expect(entry.scope).toBe('http');
    expect(entry.message).toContain('<NOTES_DIR>/primary/config.json');
    expect(entry.message).not.toContain('/srv/terrarium/notes/primary/config.json');
  });

  test('integration: a demo-scoped request through the real ring never appears in the process-global ring', () => {
    const ring = createDiagnosticsLogRing();
    const logger = createDiagnosticsLogger({ ring, underlying: { info: () => {} } });
    const middleware = createDiagnosticsLogCapture({ logger });

    const req = { method: 'GET', path: '/api/observations', tPaths: { demo: true, workspaceKey: 'session-a' } };
    const res = fakeRes();

    middleware(req, res, jest.fn());
    triggerFinish(res);

    expect(ring.snapshot()).toEqual([]);
  });
});
