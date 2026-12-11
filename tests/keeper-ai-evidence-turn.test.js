'use strict';

const { createProviderOperations } = require('../lib/keeper-ai/provider-operation');
const { computeTurnPayloadDigest, executeEvidenceTurn, extractCitedEvidence, classifyProviderError } = require('../lib/keeper-ai/evidence-turn');

const state = { key: 'key', key_revision: 'rev', model: 'model', config_epoch: 1 };
const snapshot = { ...state, restore_epoch: 0 };

test('scheduled operations share admission, record usage and enforce cooldown', async () => {
  const admission = { active: false, lastCall: new Map() };
  const store = { readState: () => state, incrementUsageBeforeRequest: jest.fn(() => ({ usage: { day: 'day' } })), recordUsageTokens: jest.fn() };
  const verifyAuthority = jest.fn();
  const ops = createProviderOperations({ store, clock: () => 100, admission });
  const dispatch = jest.fn();
  await ops.runScheduled({ verifyAuthority, snapshot, onBeforeDispatch: dispatch }, async op => {
    await expect(ops.runScheduled({ verifyAuthority, snapshot }, async () => {})).rejects.toMatchObject({ code: 'PROVIDER_BUSY' });
    op.phase = 'generation'; op.beforeRequest(); op.record({ promptTokenCount: 3, candidatesTokenCount: 2 });
  });
  expect(dispatch).toHaveBeenCalledWith({ phase: 'generation' });
  expect(store.recordUsageTokens).toHaveBeenCalledTimes(1);
  await expect(ops.runScheduled({ verifyAuthority, snapshot }, async () => {})).rejects.toMatchObject({ code: 'COOLDOWN_ACTIVE' });
});

test('reservation failure reports reverted dispatch', async () => {
  const error = Object.assign(new Error(), { code: 'DAILY_LIMIT_EXCEEDED' });
  const dispatch = jest.fn();
  const ops = createProviderOperations({ store: { readState: () => state, incrementUsageBeforeRequest: () => { throw error; } }, clock: () => 0 });
  await expect(ops.runScheduled({ snapshot, verifyAuthority: () => {}, onBeforeDispatch: dispatch }, async op => op.beforeRequest())).rejects.toBe(error);
  expect(dispatch).toHaveBeenLastCalledWith({ phase: 'count', reverted: true, error });
});

test('count checkpoint is retained when generation is locally deferred', async () => {
  const client = { countTokens: jest.fn(async () => ({ totalTokens: 10 })), generateContent: jest.fn() };
  const checkpoint = jest.fn();
  const op = { live: jest.fn(), beforeRequest: jest.fn() };
  const opts = { provider: 'google', state, client, inputLimit: 20, contents: [], schema: {}, question: 'question',
    evidenceMap: new Map(), op, onCountCheckpoint: checkpoint, beforeGeneration: () => { throw new Error('deferred'); } };
  await expect(executeEvidenceTurn(opts)).rejects.toThrow('deferred');
  expect(checkpoint).toHaveBeenCalledTimes(1);
  expect(client.generateContent).not.toHaveBeenCalled();
  const saved = { ...checkpoint.mock.calls[0][0], provider: 'google', model: state.model,
    key_revision: state.key_revision, config_epoch: state.config_epoch };
  await expect(executeEvidenceTurn({ ...opts, countCheckpoint: saved })).rejects.toThrow('deferred');
  expect(client.countTokens).toHaveBeenCalledTimes(1);
  expect(computeTurnPayloadDigest({ provider: 'google', model: 'a' })).not.toBe(computeTurnPayloadDigest({ provider: 'google', model: 'b' }));
});

test('citation extraction clones only cited facts and local caps differ from provider errors', () => {
  const fact = { id: 'a', label: 'A', value: { n: 1 }, section: 's' };
  const result = extractCitedEvidence({ evidence_backed_findings: [{ evidence_ids: ['a', 'a'] }], approved_source_views: [] }, new Map([['a', fact], ['b', {}]]));
  expect(result).toEqual([fact]);
  expect(result[0].value).not.toBe(fact.value);
  expect(classifyProviderError({ code: 'DAILY_LIMIT_EXCEEDED' })).toBe('waiting_daily_cap');
  expect(classifyProviderError({ code: 'PROVIDER_BUSY' })).toBe('waiting_capacity');
  for (const code of ['GOOGLE_API_ERROR', 'OPENAI_API_ERROR', 'HOSTED_PROVIDER_API_ERROR']) expect(classifyProviderError({ code, status: 429 })).toBe('failed_manual_retry');
});

function turnFixture() {
  const fact = { id: 'ev_a', label: 'Reading', section: 'Sensors', value: { metric: 'temp_c', mean: 25 } };
  const parsedJson = { answer: 'The recorded mean is {{q:ev_a:1}}.',
    evidence_backed_findings: [{ title: 'Recorded mean', detail: 'The recorded mean is {{q:ev_a:1}}.',
      evidence_ids: ['ev_a'], review_order: 'Context', confidence: 'Medium' }],
    missing_limited_evidence: ['Coverage remains uncertain.'], manual_questions_checks: ['Inspect retained readings.'],
    approved_source_views: [] };
  const client = { countTokens: jest.fn(async () => ({ totalTokens: 10 })),
    generateContent: jest.fn(async () => ({ parsedJson, usageMetadata: { promptTokenCount: 10 }, modelVersion: 'version' })) };
  const op = { live: jest.fn(), beforeRequest: jest.fn(), record: jest.fn() };
  return { provider: 'google', state, client, op, inputLimit: 20, contents: [], schema: {},
    question: 'What was recorded?', evidenceMap: new Map([['ev_a', fact]]) };
}

test('counted evidence turn validates and returns only cited cloned evidence', async () => {
  const options = turnFixture(), checkpoint = jest.fn();
  const result = await executeEvidenceTurn({ ...options, onCountCheckpoint: checkpoint });
  expect(options.client.countTokens).toHaveBeenCalledTimes(1);
  expect(options.client.generateContent).toHaveBeenCalledTimes(1);
  expect(result.response.answer).toContain('25C');
  expect(result.citedEvidence).toHaveLength(1);
  expect(result.citedEvidence[0]).not.toBe(options.evidenceMap.get('ev_a'));
  expect(options.op.record).toHaveBeenCalledWith({ promptTokenCount: 10 });
});

test.each(['payload_digest', 'provider', 'model', 'key_revision', 'config_epoch', 'total_tokens'])(
  'checkpoint mismatch on %s forces recount', async field => {
    const options = turnFixture();
    const digest = computeTurnPayloadDigest({ provider: options.provider, model: state.model, contents: options.contents,
      schema: options.schema, systemInstruction: require('../lib/keeper-ai/evidence-turn').SYSTEM_INSTRUCTION });
    const checkpoint = { payload_digest: digest, provider: 'google', model: state.model, key_revision: state.key_revision,
      config_epoch: state.config_epoch, total_tokens: 10 };
    checkpoint[field] = field === 'total_tokens' ? 21 : 'different';
    await executeEvidenceTurn({ ...options, countCheckpoint: checkpoint });
    expect(options.client.countTokens).toHaveBeenCalledTimes(1);
  }
);

test('matching checkpoint skips token counting', async () => {
  const options = turnFixture(), onCountCheckpoint = jest.fn();
  await executeEvidenceTurn({ ...options, onCountCheckpoint });
  const countCheckpoint = { ...onCountCheckpoint.mock.calls[0][0], provider: 'google', model: state.model,
    key_revision: state.key_revision, config_epoch: state.config_epoch };
  await executeEvidenceTurn({ ...options, countCheckpoint });
  expect(options.client.countTokens).toHaveBeenCalledTimes(1);
});

test.each([0, -1, 21, 1.5, null])('invalid count %s fails closed', async totalTokens => {
  const options = turnFixture();
  options.client.countTokens.mockResolvedValue({ totalTokens });
  await expect(executeEvidenceTurn(options)).rejects.toMatchObject({ code: 'INPUT_TOKEN_LIMIT_EXCEEDED', status: 400 });
  expect(options.client.generateContent).not.toHaveBeenCalled();
});

test('hosted generation skips count and normalizes token errors', async () => {
  const options = { ...turnFixture(), provider: 'openrouter' };
  await executeEvidenceTurn(options);
  expect(options.client.countTokens).not.toHaveBeenCalled();
  expect(options.client.generateContent.mock.calls[0][0].inputTokenLimit).toBe(20);
  options.client.generateContent.mockRejectedValue(Object.assign(new Error(), { code: 'INPUT_TOKEN_LIMIT_EXCEEDED' }));
  await expect(executeEvidenceTurn(options)).rejects.toMatchObject({ code: 'INPUT_TOKEN_LIMIT_EXCEEDED', status: 400 });
});

test('missing or excessive usage and missing citations are rejected', async () => {
  const options = turnFixture();
  options.client.generateContent.mockResolvedValue({});
  await expect(executeEvidenceTurn(options)).rejects.toMatchObject({ code: 'INVALID_RESPONSE', status: 502 });
  options.client.generateContent.mockResolvedValue({ usageMetadata: { promptTokenCount: 21 } });
  await expect(executeEvidenceTurn(options)).rejects.toMatchObject({ code: 'INPUT_TOKEN_LIMIT_EXCEEDED' });
  expect(() => extractCitedEvidence({ evidence_backed_findings: [], approved_source_views: ['missing'] }, new Map()))
    .toThrow(expect.objectContaining({ code: 'INVALID_EVIDENCE_CITATION', status: 502 }));
});

function scheduledFixture() {
  let fresh = { ...state }, now = 100, restoreEpoch = 0;
  const admission = { active: false, lastCall: new Map() };
  const store = { readState: () => fresh, incrementUsageBeforeRequest: () => ({ usage: { day: 'day' } }),
    recordUsageTokens: jest.fn() };
  const auth = { assertKeeperAuthority: () => ({ userId: 'user', role: 'keeper' }) };
  const ops = createProviderOperations({ store, auth, admission, clock: () => now, fence: { epoch: () => restoreEpoch } });
  return { ops, store, admission, setFresh: value => { fresh = value; }, setNow: value => { now = value; },
    setEpoch: value => { restoreEpoch = value; } };
}

test('scheduled and interactive operations exclude each other and settlement retains admission', async () => {
  const f = scheduledFixture();
  let settle;
  const providerSettlement = new Promise(resolve => { settle = resolve; });
  const error = Object.assign(new Error(), { providerSettlement });
  await expect(f.ops.runScheduled({ snapshot, verifyAuthority: () => {} }, async () => {
    await expect(f.ops.run({}, { initial: { userId: 'user', role: 'keeper' }, snapshot }, async () => {}))
      .rejects.toMatchObject({ code: 'PROVIDER_BUSY' });
    throw error;
  })).rejects.toBe(error);
  expect(f.admission.active).toBe(true);
  settle();
  await providerSettlement;
  await Promise.resolve();
  expect(f.admission.active).toBe(false);
});

test('backward clock cooldown, abort, and usage idempotency', async () => {
  const f = scheduledFixture();
  await f.ops.runScheduled({ snapshot, verifyAuthority: () => {} }, async op => {
    op.record(null);
    op.phase = 'generation'; op.beforeRequest(); op.record(null); op.record(null);
  });
  expect(f.store.recordUsageTokens).toHaveBeenCalledTimes(1);
  expect(f.store.recordUsageTokens).toHaveBeenCalledWith({ unknown: true, request_day: 'day' });
  f.setNow(0);
  await expect(f.ops.runScheduled({ snapshot, verifyAuthority: () => {} }, async () => {}))
    .rejects.toMatchObject({ code: 'COOLDOWN_ACTIVE', status: 429 });
  const controller = new AbortController(); controller.abort();
  await expect(f.ops.runScheduled({ snapshot, actorKey: 'other', verifyAuthority: () => {}, signal: controller.signal }, async () => {}))
    .rejects.toMatchObject({ code: 'REQUEST_ABORTED' });
});

test.each(['key', 'key_revision', 'model', 'config_epoch', 'restore_epoch'])('scheduled snapshot mutation %s fails closed', async field => {
  const f = scheduledFixture();
  if (field === 'restore_epoch') f.setEpoch(1);
  else f.setFresh({ ...state, [field]: field === 'key' ? null : 'changed' });
  await expect(f.ops.runScheduled({ snapshot, verifyAuthority: () => {} }, async () => {}))
    .rejects.toMatchObject({ code: 'STATE_MUTATION_CONFLICT' });
});

test('error classification distinguishes all local deferrals and remote failures', () => {
  expect(classifyProviderError({ code: 'DAILY_LIMIT_EXCEEDED' })).toBe('waiting_daily_cap');
  for (const code of ['PROVIDER_BUSY', 'COOLDOWN_ACTIVE', 'REPORT_GENERATION_BUSY', 'REPORT_GENERATION_IN_PROGRESS']) {
    expect(classifyProviderError({ code })).toBe('waiting_capacity');
  }
  for (const code of ['GOOGLE_API_ERROR', 'OPENAI_API_ERROR', 'HOSTED_PROVIDER_API_ERROR', 'INVALID_RESPONSE', 'ETIMEDOUT']) {
    expect(classifyProviderError({ code, status: 429 })).toBe('failed_manual_retry');
  }
});
