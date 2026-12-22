'use strict';

const { decideApplicationAccess } = require('../lib/application-authorization');

const user = { id: 'sample-member', role: 'keeper' };
const check = (method, path, extra = {}) => decideApplicationAccess({
  method, path, user, role: user.role, localAuthEnabled: true, ...extra
});

test.each([
  ['GET', '/api/buzz'], ['HEAD', '/api/buzz'], ['POST', '/api/buzz/review'],
  ['GET', '/api/buzz/push'], ['HEAD', '/api/buzz/push'], ['POST', '/api/buzz/push/intent'],
  ['POST', '/api/buzz/push/subscribe'], ['POST', '/api/buzz/push/unsubscribe'],
  ['DELETE', '/api/buzz/push/subscriptions']
])(
  '%s %s permits active real Keepers and Owners', (method, path) => {
    expect(check(method, path)).toMatchObject({ allowed: true, classification: 'keeper' });
    expect(check(method, path, { user: { ...user, role: 'owner' } }).allowed).toBe(true);
    for (const overrides of [{ localAuthEnabled: false }, { isDemoScope: true }, { user: null },
      { user: { ...user, id: ' ' } }, { user: { ...user, revocation_pending: true } }, { user: { ...user, role: 'invalid' } }]) {
      expect(check(method, path, overrides)).toMatchObject({ allowed: false, status: 403 });
    }
  });

test.each(['monitoring', 'mute', 'unmute'])('%s requires an active Owner', action => {
  const path = `/api/buzz/${action}`;
  expect(check('POST', path).allowed).toBe(false);
  expect(check('POST', path, { user: { ...user, role: 'owner' } })).toMatchObject({ allowed: true, classification: 'owner' });
});

test('other routes retain their existing classification', () => {
  expect(check('GET', '/api/version').allowed).toBe(true);
  expect(check('POST', '/api/buzz/unrecognized').allowed).toBe(false);
});
