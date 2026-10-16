import { describe, expect, it } from 'vitest';
import { canUseKeeperProvider, keeperIdentityKey } from '../../public/app/features/keeper-ai/identity.js';

describe('Keeper verified-human identity, independent of display-role fallbacks', () => {
  it.each([undefined, null, {}, { role: 'owner' }, { enabled: false, authenticated: false, role: 'owner', userId: null },
    { enabled: true, authenticated: true, role: 'owner', userId: '' }, { enabled: true, authenticated: true, role: 'owner', userId: '  ' },
    { enabled: true, authenticated: true, role: 'owner', userId: 123 }, { enabled: true, authenticated: true, role: 'demo', userId: 'user' },
    { enabled: true, authenticated: false, role: 'keeper', userId: 'user' }])('fails closed for %j', auth => {
    expect(canUseKeeperProvider(auth)).toBe(false);
  });
  it.each(['owner', 'keeper'])('accepts only an explicitly authenticated %s with a user ID', role => {
    expect(canUseKeeperProvider({ enabled: true, authenticated: true, role, userId: 'synthetic-user' })).toBe(true);
  });
  it('changes identity keys when authentication, account or role changes', () => {
    const auth = { enabled: true, authenticated: true, role: 'owner', userId: 'synthetic-user' };
    const key = keeperIdentityKey(auth);
    for (const update of [{ enabled: false }, { authenticated: false }, { role: 'keeper' }, { userId: 'another-user' }]) expect(keeperIdentityKey({ ...auth, ...update })).not.toBe(key);
    expect(keeperIdentityKey(undefined)).toBe(keeperIdentityKey(null));
  });
});
