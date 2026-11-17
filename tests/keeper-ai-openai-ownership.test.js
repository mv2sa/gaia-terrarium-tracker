'use strict';

const { createProviderOperations } = require('../lib/keeper-ai/provider-operation');
const { createOpenAiClient } = require('../lib/keeper-ai/openai-client');

test('one shared admission stays busy until a timed-out OpenAI transport actually settles', async () => {
  let resolveFetch, finishCancel;
  const fetch = jest.fn(() => new Promise(done => { resolveFetch = done; }));
  const cancel = jest.fn(() => new Promise(done => { finishCancel = done; }));
  const state = { key: 'synthetic', key_revision: 'revision', model: 'gpt-5.4-mini', config_epoch: 1 };
  const store = { readState: () => state, recordUsageTokens: jest.fn(),
    incrementUsageBeforeRequest: jest.fn(() => ({ usage: { day: '2026-11-16' } })) };
  const authority = { userId: 'owner', role: 'owner' };
  const auth = { assertKeeperAuthority: () => authority, assertOwnerAuthority: () => authority };
  const admission = { active: false, lastCall: new Map() };
  const operations = createProviderOperations({ store, auth, contexts: {}, clock: Date.now, admission });
  const otherProvider = createProviderOperations({ store, auth, contexts: {}, clock: Date.now, admission });
  const client = createOpenAiClient({ fetch, timeoutMs: 5 });
  const options = { initial: authority, snapshot: { ...state, restore_epoch: 0 } };
  const failure = await operations.run({}, options, op => client.listModels('synthetic-key', {
    beforeRequest: op.beforeRequest
  })).catch(error => error);
  expect(failure.code).toBe('REQUEST_TIMEOUT');
  expect(admission.active).toBe(true);
  await expect(otherProvider.run({}, options, () => Promise.resolve())).rejects.toMatchObject({ code: 'PROVIDER_BUSY' });
  resolveFetch({ ok: true, body: { cancel } });
  await Promise.resolve();
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(admission.active).toBe(true);
  finishCancel();
  await failure.providerSettlement;
  expect(admission.active).toBe(false);
  expect(store.incrementUsageBeforeRequest).toHaveBeenCalledTimes(1);
  expect(store.recordUsageTokens).not.toHaveBeenCalled();
});
