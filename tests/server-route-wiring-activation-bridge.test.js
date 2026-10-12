'use strict';

const { createInvitedActivationBridge } = require('../lib/server-route-wiring');

describe('createInvitedActivationBridge (SG-02 activation composition wiring)', () => {
  test('returns an empty bridge (dormant) when the flag is disabled', () => {
    expect(createInvitedActivationBridge(() => { throw new Error('must not resolve'); }, false)).toEqual({});
  });

  test('when enabled, each callback lazily resolves the Local Auth service and delegates', () => {
    const localAuth = {
      activateInvitedAccount: jest.fn(() => 'activated'),
      findInvitedAccountBinding: jest.fn(() => 'binding'),
      identifierExists: jest.fn(() => true)
      , invitationIdentityEligible: jest.fn(() => false)
    };
    let resolveCount = 0;
    const getLocalAuthService = () => { resolveCount += 1; return localAuth; };

    const bridge = createInvitedActivationBridge(getLocalAuthService, true);
    // Construction resolves nothing lazily — only invocation does.
    expect(resolveCount).toBe(0);

    expect(bridge.activateLocalInvitedAccount({ id: 'u1' })).toBe('activated');
    expect(localAuth.activateInvitedAccount).toHaveBeenCalledWith({ id: 'u1' });
    expect(bridge.findLocalInvitedAccountBinding('inv-1')).toBe('binding');
    expect(localAuth.findInvitedAccountBinding).toHaveBeenCalledWith('inv-1');
    expect(bridge.localIdentifierExists('keeper@example.test')).toBe(true);
    expect(bridge.localInvitationEligible('keeper@example.test')).toBe(false);
    expect(localAuth.identifierExists).toHaveBeenCalledWith('keeper@example.test');
    expect(resolveCount).toBe(4);
  });
});
