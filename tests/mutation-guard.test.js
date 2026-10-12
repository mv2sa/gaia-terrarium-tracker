'use strict';

const {
  DEFAULT_CROSS_ORIGIN_MUTATION_ERROR,
  isMutatingMethod,
  isGuardedApiPath,
  requestOriginAllowed,
  mutationGuardPayload,
  rejectCrossOriginApiMutation,
  createApiMutationGuard,
  apiMutationGuard
} = require('../lib/mutation-guard');

function makeReq({ method = 'GET', path = '/api/thing', host = 'terrarium.local', origin, referer } = {}) {
  const headers = { host };
  if (origin !== undefined) headers.origin = origin;
  if (referer !== undefined) headers.referer = referer;
  return {
    method,
    path,
    get(name) {
      return headers[name.toLowerCase()];
    }
  };
}

function makeRes() {
  const res = {
    statusCode: null,
    body: null,
    status(code) {
      res.statusCode = code;
      return res;
    },
    json(payload) {
      res.body = payload;
      return res;
    }
  };
  return res;
}

describe('mutation-guard: isMutatingMethod', () => {
  test('recognizes POST/PUT/PATCH/DELETE regardless of case', () => {
    expect(isMutatingMethod('POST')).toBe(true);
    expect(isMutatingMethod('put')).toBe(true);
    expect(isMutatingMethod('Patch')).toBe(true);
    expect(isMutatingMethod('delete')).toBe(true);
  });

  test('rejects non-mutating or missing methods', () => {
    expect(isMutatingMethod('GET')).toBe(false);
    expect(isMutatingMethod('HEAD')).toBe(false);
    expect(isMutatingMethod('OPTIONS')).toBe(false);
    expect(isMutatingMethod(undefined)).toBe(false);
    expect(isMutatingMethod(null)).toBe(false);
  });
});

describe('mutation-guard: isGuardedApiPath', () => {
  test('matches /api and any /api/... path', () => {
    expect(isGuardedApiPath('/api')).toBe(true);
    expect(isGuardedApiPath('/api/config')).toBe(true);
    expect(isGuardedApiPath('/api/residents/picasso/photo')).toBe(true);
    expect(isGuardedApiPath('/API/config')).toBe(true);
    expect(isGuardedApiPath('/Api/residents/picasso/photo')).toBe(true);
  });

  test('does not match non-api or non-string paths', () => {
    expect(isGuardedApiPath('/style-guide')).toBe(false);
    expect(isGuardedApiPath('/apiary')).toBe(false);
    expect(isGuardedApiPath('/')).toBe(false);
    expect(isGuardedApiPath(undefined)).toBe(false);
    expect(isGuardedApiPath(null)).toBe(false);
  });
});

describe('mutation-guard: requestOriginAllowed', () => {
  test('allows requests with no Origin and no Referer', () => {
    const req = makeReq({ host: 'terrarium.local' });
    expect(requestOriginAllowed(req)).toBe(true);
  });

  test('allows a same-origin Origin header', () => {
    const req = makeReq({ host: 'terrarium.local', origin: 'http://terrarium.local' });
    expect(requestOriginAllowed(req)).toBe(true);
  });

  test('rejects a cross-origin Origin header', () => {
    const req = makeReq({ host: 'terrarium.local', origin: 'https://evil.example' });
    expect(requestOriginAllowed(req)).toBe(false);
  });

  test('rejects a malformed Origin header', () => {
    const req = makeReq({ host: 'terrarium.local', origin: 'not-a-valid-url' });
    expect(requestOriginAllowed(req)).toBe(false);
  });

  test('falls back to Referer when Origin is absent', () => {
    const allowed = makeReq({ host: 'terrarium.local', referer: 'http://terrarium.local/some/page' });
    expect(requestOriginAllowed(allowed)).toBe(true);

    const rejected = makeReq({ host: 'terrarium.local', referer: 'https://evil.example/some/page' });
    expect(requestOriginAllowed(rejected)).toBe(false);
  });

  test('rejects a malformed Referer header', () => {
    const req = makeReq({ host: 'terrarium.local', referer: 'not-a-valid-url' });
    expect(requestOriginAllowed(req)).toBe(false);
  });
});

describe('mutation-guard: rejectCrossOriginApiMutation', () => {
  test('rejects a cross-origin mutating /api request with a generic 403', () => {
    const req = makeReq({ method: 'POST', path: '/api/terrariums', origin: 'https://evil.example' });
    const res = makeRes();
    expect(rejectCrossOriginApiMutation(req, res)).toBe(true);
    expect(res.statusCode).toBe(403);
    expect(res.body).toEqual({ error: DEFAULT_CROSS_ORIGIN_MUTATION_ERROR });
  });

  test('supports custom rejection messages and codes for future auth surfaces', () => {
    expect(mutationGuardPayload()).toEqual({ error: DEFAULT_CROSS_ORIGIN_MUTATION_ERROR });
    expect(mutationGuardPayload({ message: 'Nope', code: 'NOPE' })).toEqual({ error: 'Nope', code: 'NOPE' });
    const req = makeReq({ method: 'POST', path: '/api/terrariums', origin: 'https://evil.example' });
    const res = makeRes();
    expect(rejectCrossOriginApiMutation(req, res, { message: 'Custom guard failure', code: 'CROSS_ORIGIN_MUTATION' })).toBe(true);
    expect(res.body).toEqual({ error: 'Custom guard failure', code: 'CROSS_ORIGIN_MUTATION' });
  });

  test('allows a same-origin mutating /api request', () => {
    const req = makeReq({ method: 'POST', path: '/api/terrariums', origin: 'http://terrarium.local' });
    const res = makeRes();
    expect(rejectCrossOriginApiMutation(req, res)).toBe(false);
    expect(res.statusCode).toBeNull();
  });

  test('does not guard non-mutating methods', () => {
    const req = makeReq({ method: 'GET', path: '/api/terrariums', origin: 'https://evil.example' });
    const res = makeRes();
    expect(rejectCrossOriginApiMutation(req, res)).toBe(false);
  });

  test('does not guard non-/api paths even for mutating methods', () => {
    const req = makeReq({ method: 'POST', path: '/style-guide', origin: 'https://evil.example' });
    const res = makeRes();
    expect(rejectCrossOriginApiMutation(req, res)).toBe(false);
  });
});

describe('mutation-guard: apiMutationGuard middleware', () => {
  test('calls next() when the request passes the guard', () => {
    const req = makeReq({ method: 'GET', path: '/api/terrariums' });
    const res = makeRes();
    const next = jest.fn();
    apiMutationGuard(req, res, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.statusCode).toBeNull();
  });

  test('short-circuits with a 403 and does not call next() when rejected', () => {
    const req = makeReq({ method: 'DELETE', path: '/api/terrariums/primary', origin: 'https://evil.example' });
    const res = makeRes();
    const next = jest.fn();
    apiMutationGuard(req, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(403);
  });

  test('createApiMutationGuard returns a configured middleware', () => {
    const req = makeReq({ method: 'PATCH', path: '/api/config', origin: 'https://evil.example' });
    const res = makeRes();
    const next = jest.fn();
    createApiMutationGuard({ message: 'Configured message' })(req, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.body).toEqual({ error: 'Configured message' });
  });
});
