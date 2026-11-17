'use strict';

const request = require('supertest');
const { createApp } = require('../lib/create-app');
const { createRuntimeContext } = require('../lib/runtime-context');

function privateApp() {
  return createApp(createRuntimeContext({
    publicDir: __dirname,
    middleware: {
      localAuth: {
        localAuthEnabled: () => true,
        getLocalAuthService: () => ({ sessionFromRequest: () => null }),
        localAuthApiPaths: new Set(),
        localAuthStyleguideBypass: () => false,
        localAuthStyleguidePaths: new Set()
      },
      terrariumScoping: {}, arcadiaScopePolicy: {}, authorization: {}
    }
  }));
}

test.each(['invalid JSON', JSON.stringify({ padding: 'x'.repeat(101 * 1024) })])(
  'unauthenticated baseline Save is refused before JSON admission (%#)', async body => {
    const response = await request(privateApp()).post('/api/baseline')
      .set('Content-Type', 'application/json').send(body);
    expect(response.status).toBe(401);
    expect(response.body).toEqual({ error: 'Local Auth session required', code: 'AUTH_REQUIRED' });
  });

test('cross-origin malformed baseline body is refused by origin policy, not its parser', async () => {
  const response = await request(privateApp()).post('/api/baseline')
    .set('Host', 'terrarium.local').set('Origin', 'https://other.invalid')
    .set('Content-Type', 'application/json').send('invalid private JSON');
  expect(response.status).toBe(403);
  expect(response.text).not.toContain('invalid private JSON');
});
