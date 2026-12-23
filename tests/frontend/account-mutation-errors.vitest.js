import { afterEach, expect, it, vi } from 'vitest';
import { accountMutation } from '../../public/app/features/settings/account-workflow.js';
import { confirmPromotion } from '../../public/app/domain/account-promotion.js';
import { requestOwnerTransition } from '../../public/app/domain/owner-actions.js';
import { requestReenable } from '../../public/app/domain/owner-reenable.js';

afterEach(() => vi.unstubAllGlobals());

const change = { targetId: 'example', authorityRevision: 4, grant: 'synthetic', fetchImpl: accountMutation };
const transitions = [
  ['restore', 'ACCOUNT_REENABLE_DENIED', () => requestReenable(change)],
  ['promotion', 'OWNER_CONTINUITY_OUTBOX_FULL', () => confirmPromotion(change)],
  ['demotion', 'OWNER_OPERATION_CAPACITY', () => requestOwnerTransition({ ...change, action: 'demote_owner' })],
  ['removal', 'OWNER_CREDENTIAL_CLEANUP_UNAVAILABLE', () => requestOwnerTransition({ ...change, action: 'remove_owner_access' })]
];

for (const [action, code, submit] of transitions) {
  it(`preserves a typed pre-write refusal during ${action} and treats gateway failure as uncertain`, async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({ code }) })
      .mockResolvedValueOnce({ ok: false, status: 504, json: async () => ({ code }) })
      .mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({}) })
      .mockResolvedValueOnce({ ok: false, status: 503, json: async () => { throw new Error('no body'); } });
    vi.stubGlobal('fetch', fetch);
    expect(await submit()).toMatchObject({ ok: false, code, message: expect.stringMatching(/temporarily unavailable/i) });
    for (let i = 0; i < 3; i++) expect(await submit()).toMatchObject({ ok: false, code: 'NETWORK_ERROR' });
    expect(fetch).toHaveBeenCalledTimes(4);
  });
}
