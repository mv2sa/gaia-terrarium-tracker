'use strict';

const { EventEmitter } = require('node:events');
const { createBackupKeysRouter } = require('../routes/backup-keys');

function makeRouter() {
  const handlers = new Map();
  const middleware = [];
  return {
    handlers,
    middleware,
    use(handler) { middleware.push(handler); return this; },
    get(route, handler) { handlers.set(`GET ${route}`, handler); return this; },
    post(route, handler) { handlers.set(`POST ${route}`, handler); return this; }
  };
}

class Response extends EventEmitter {
  constructor(options = {}) {
    super();
    this.headers = {};
    this.statusCode = 200;
    this.headersSent = false;
    this.writableFinished = false;
    this.payload = undefined;
    this.body = undefined;
    this.options = options;
    this.destroyed = false;
  }
  setHeader(name, value) { this.headers[name.toLowerCase()] = value; return this; }
  status(code) { this.statusCode = code; return this; }
  json(body) { this.headersSent = true; this.body = body; return this; }
  once(name, listener) {
    if (this.options.keepFinished && name === 'finish') return this.on(name, listener);
    return super.once(name, listener);
  }
  removeListener(name, listener) {
    if (this.options.keepFinished && name === 'finish') return this;
    return super.removeListener(name, listener);
  }
  end(bytes) {
    this.headersSent = true;
    this.payload = bytes;
    if (this.options.finishThenThrow) {
      this.writableFinished = true;
      this.emit('finish');
      throw new Error('injected late response error');
    }
    if (this.options.throwEnd) throw new Error('injected response failure');
    queueMicrotask(() => {
      if (this.options.event === 'close') this.emit('close');
      else if (this.options.event === 'close-finished') {
        this.writableFinished = true;
        this.emit('close');
        this.emit('finish');
      }
      else if (this.options.event === 'error') this.emit('error', new Error('injected response error'));
      else if (this.options.event === 'double-finish') {
        this.writableFinished = true;
        this.emit('finish');
        this.emit('finish');
      }
      else { this.writableFinished = true; this.emit('finish'); }
    });
    return this;
  }
  destroy() { this.destroyed = true; return this; }
}

function makeService(overrides = {}) {
  const defaults = {
    status: () => ({ state: 'ready' }),
    confirm: async (_req, body) => ({ grant: body.password ? 'opaque-grant' : 'confirmed' }),
    operate: async () => ({ code: 'C07C_DONE' }),
    download: async (_req, _body, useBytes) => useBytes(Buffer.from('fixture artifact\n'))
  };
  return Object.fromEntries(Object.keys(defaults).map(name =>
    [name, jest.fn(Object.hasOwn(overrides, name) ? overrides[name] : defaults[name])]));
}

function fixture(service = makeService(), responseOptions) {
  const createdRouter = makeRouter();
  const router = createBackupKeysRouter({ service, createRouter: () => createdRouter,
    runtimeLifecycle: { registerResource() { throw new Error('route must not own service lifetime'); } } });
  return { router, response(options = responseOptions) { return new Response(options); } };
}

test('router validates matching service ports, installs no-store headers and preserves status/confirmation/operation results', async () => {
  expect(() => createBackupKeysRouter({ service: {} })).toThrow('Backup key service is required.');
  const service = makeService();
  const value = fixture(service);
  const res = value.response();
  let continued = false;
  value.router.middleware[0]({}, res, () => { continued = true; });
  expect(continued).toBe(true);
  expect(res.headers['cache-control']).toBe('private, no-store');

  const req = { body: { request: { type: 'STATUS' } } };
  value.router.handlers.get('GET /api/backup/keys/status')(req, res);
  expect(res.statusCode).toBe(200);
  expect(res.body).toEqual({ state: 'ready' });
  expect(service.status).toHaveBeenCalledWith(req);

  const confirmRes = value.response();
  await value.router.handlers.get('POST /api/backup/keys/confirm')(req, confirmRes);
  expect(confirmRes.statusCode).toBe(200);
  expect(confirmRes.body).toEqual({ grant: 'confirmed' });
  expect(service.confirm).toHaveBeenCalledWith(req, req.body);

  const operationRes = value.response();
  await value.router.handlers.get('POST /api/backup/keys/operations')(req, operationRes);
  expect(operationRes.statusCode).toBe(200);
  expect(operationRes.body).toEqual({ code: 'C07C_DONE' });
});

test('fixed error mapping hides details and bounds Retry-After', () => {
  const service = makeService({ status: () => { throw Object.assign(new Error('private path'), { code: 'C07C_AUTHORITY_REQUIRED' }); } });
  const value = fixture(service);
  const req = {};
  let res = value.response();
  value.router.handlers.get('GET /api/backup/keys/status')(req, res);
  expect(res.statusCode).toBe(403);
  expect(res.body.error).toBe('The backup key request could not be completed.');
  expect(JSON.stringify(res.body)).not.toContain('private path');

  const errors = [
    ['BACKUP_KEY_INVALID_INPUT', 400],
    ['BACKUP_KEY_CONFIRMATION_REQUIRED', 401],
    ['C07C_REVISION_MISMATCH', 409],
    ['C07C_RECOVERY_REQUIRED', 503],
    ['C07C_PROVIDER_REFUSED', 409],
    ['BACKUP_KEY_NOT_CONFIGURED', 503],
    ['UNTRUSTED_ERROR', 503]
  ];
  for (const [code, status] of errors) {
    res = value.response();
    service.status.mockImplementationOnce(() => { throw Object.assign(new Error('secret'), { code }); });
    value.router.handlers.get('GET /api/backup/keys/status')(req, res);
    expect(res.statusCode).toBe(status);
    expect(res.body.error).not.toContain('secret');
  }

  res = value.response();
  service.status.mockImplementationOnce(() => {
    const error = new Error('private rate details');
    Object.defineProperties(error, { code: { value: 'BACKUP_KEY_CONFIRM_RATE_LIMITED' },
      retryAfter: { value: 99999 } });
    throw error;
  });
  value.router.handlers.get('GET /api/backup/keys/status')(req, res);
  expect(res.statusCode).toBe(429);
  expect(res.headers['retry-after']).toBe('3600');
  expect(res.body.error).toBe('Too many recent key confirmations. Try again later.');

  res = value.response();
  service.status.mockImplementationOnce(() => {
    throw Object.assign(new Error('limited'), { code: 'BACKUP_KEY_CONFIRM_RATE_LIMITED' });
  });
  value.router.handlers.get('GET /api/backup/keys/status')(req, res);
  expect(res.headers['retry-after']).toBe('60');

  res = value.response();
  service.status.mockImplementationOnce(() => { throw null; });
  value.router.handlers.get('GET /api/backup/keys/status')(req, res);
  expect(res.body.code).toBe('BACKUP_KEY_UNAVAILABLE');

  res = value.response();
  res.headersSent = true;
  res.destroy = undefined;
  service.status.mockImplementationOnce(() => { throw new Error('already streaming'); });
  expect(value.router.handlers.get('GET /api/backup/keys/status')(req, res)).toBeUndefined();
  expect(res.body).toBeUndefined();
});

test('confirmation and operation failures use fixed response bodies', async () => {
  const service = makeService();
  const value = fixture(service);
  let res = value.response();
  service.confirm.mockRejectedValueOnce(Object.assign(new Error('private verifier response'), {
    code: 'BACKUP_KEY_CONFIRMATION_FAILED'
  }));
  await value.router.handlers.get('POST /api/backup/keys/confirm')({ body: {} }, res);
  expect(res.statusCode).toBe(401);
  expect(res.body.error).toBe('The backup key request could not be completed.');

  res = value.response();
  service.operate.mockRejectedValueOnce(Object.assign(new Error('private sqlite location'), {
    code: 'C07C_CONFLICT'
  }));
  await value.router.handlers.get('POST /api/backup/keys/operations')({ body: {} }, res);
  expect(res.statusCode).toBe(409);
  expect(res.body.error).not.toContain('private');
});

test('download awaits response completion and sends fixed attachment headers', async () => {
  const service = makeService();
  const value = fixture(service);
  const res = value.response();
  const req = { params: { exportId: '00000000-0000-4000-8000-000000000001' }, body: { request: 'safe' } };
  value.router.middleware[0](req, res, () => {});
  const pending = value.router.handlers.get('POST /api/backup/keys/exports/:exportId/download')(req, res);
  expect(service.download).toHaveBeenCalledTimes(1);
  await pending;
  expect(res.statusCode).toBe(200);
  expect(Buffer.isBuffer(res.payload)).toBe(true);
  expect(res.payload.toString('utf8')).toBe('fixture artifact\n');
  expect(res.headers['content-type']).toBe('application/json; charset=utf-8');
  expect(res.headers['content-disposition']).toBe('attachment; filename="backup-recovery-key.json"');
  expect(res.headers['x-content-type-options']).toBe('nosniff');
  expect(res.headers['content-length']).toBe(String(res.payload.length));
  expect(res.headers['cache-control']).toBe('private, no-store');
});

test.each([
  ['throwEnd', { throwEnd: true }],
  ['close', { event: 'close' }],
  ['error', { event: 'error' }]
])('download failure after response start destroys the response without attempting a JSON error (%s)', async (_name, options) => {
  const service = makeService();
  const value = fixture(service);
  const res = value.response(options);
  await value.router.handlers.get('POST /api/backup/keys/exports/:exportId/download')(
    { params: { exportId: '00000000-0000-4000-8000-000000000001' }, body: {} }, res);
  expect(res.destroyed).toBe(true);
  expect(res.body).toBeUndefined();
});

test.each([
  ['close-finished', { event: 'close-finished' }],
  ['finish-then-throw', { finishThenThrow: true }]
])('download settles a completed response exactly once despite a later close/error signal (%s)', async (_name, options) => {
  const service = makeService();
  const value = fixture(service);
  const res = value.response(options);
  const req = { params: { exportId: '00000000-0000-4000-8000-000000000001' }, body: {} };
  await expect(value.router.handlers.get('POST /api/backup/keys/exports/:exportId/download')(req, res))
    .resolves.toBeUndefined();
  expect(res.writableFinished).toBe(true);
  expect(res.destroyed).toBe(false);
});

test('duplicate response finish after settlement is harmless', async () => {
  const service = makeService();
  const value = fixture(service);
  const res = value.response({ event: 'double-finish', keepFinished: true });
  const req = { params: { exportId: '00000000-0000-4000-8000-000000000001' }, body: {} };
  await expect(value.router.handlers.get('POST /api/backup/keys/exports/:exportId/download')(req, res))
    .resolves.toBeUndefined();
  expect(res.writableFinished).toBe(true);
});

test('router defaults to Express.Router and may construct its matching service from explicit serviceDeps', () => {
  expect(() => createBackupKeysRouter({})).toThrow('Backup key service is required.');
  const value = require('./helpers/backup-key-owner-fixtures').makeBackupKeyOwnerFixture({ enabled: false });
  const router = createBackupKeysRouter({ serviceDeps: value.serviceDependencies() });
  expect(typeof router.handle).toBe('function');
  value.close();
});

test('download errors before response start use the same fixed JSON mapper', async () => {
  const service = makeService({ download: async () => {
    throw Object.assign(new Error('private artifact path'), { code: 'BACKUP_KEY_UNAVAILABLE' });
  } });
  const value = fixture(service);
  const res = value.response();
  await value.router.handlers.get('POST /api/backup/keys/exports/:exportId/download')({ body: {} }, res);
  expect(res.statusCode).toBe(503);
  expect(res.body).toEqual({ code: 'BACKUP_KEY_UNAVAILABLE', error: 'The backup key request could not be completed.' });
});
