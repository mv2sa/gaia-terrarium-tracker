'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { createStateStore } = require('../lib/keeper-ai/state-store');
const { createProviderState } = require('../lib/keeper-ai/provider-state');
const { createKeeperAiService } = require('../lib/services/keeper-ai');

describe('legacy care activation is fail-closed', () => {
  let root, notesDir, store;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-care-activation-'));
    notesDir = path.join(root, 'notes');
    fs.mkdirSync(notesDir);
    store = createStateStore({ notesDir });
    store.mutateState(state => {
      state.key = 'synthetic-google-key'; state.key_revision = 'revision';
      state.model = 'gemini-4-flash'; state.model_name = 'Gemini';
      state.validated_model = state.model; state.validated_key_revision = 'revision';
      state.validated_contract = store.validationContract; state.enabled = true;
      state.catalog_key_revision = 'revision';
      state.catalog_models = [{ id: state.model, name: 'Gemini', input_token_limit: 1000000, output_token_limit: 32768 }];
    });
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test('enabled legacy reports stay compatible but care and implicit migration are unavailable', async () => {
    const fetch = jest.fn();
    const service = createKeeperAiService({ notesDir, fetch,
      resolveCurrentIdentity: () => ({ user: { id: 'owner', role: 'owner' } }) });
    const before = fs.readFileSync(store.stateFilePath);
    expect(service.getStatus({ req: {} })).toMatchObject({ enabled: true, validated: true,
      capabilities: { care: { ready: false, validation_state: 'not_tested' } } });
    await expect(service.testCare({ req: {}, body: {} })).rejects.toMatchObject({ code: 'STATE_MIGRATION_PENDING' });
    await expect(service.draftCare({ req: {}, body: {} })).rejects.toMatchObject({ code: 'STATE_MIGRATION_PENDING' });
    await expect(service.compareCare({ req: {}, body: {} })).rejects.toMatchObject({ code: 'STATE_MIGRATION_PENDING' });
    expect(() => service.setKey({ req: {}, body: { provider: 'openai', key: 'synthetic-openai-key', consent: true } }))
      .toThrow(expect.objectContaining({ code: 'STATE_MIGRATION_PENDING' }));
    expect(fs.readFileSync(store.stateFilePath)).toEqual(before);
    expect(fs.lstatSync(store.stateFilePath).isFile()).toBe(true);
    expect(fs.existsSync(path.join(notesDir, 'auth', 'keeper-ai-state-v2.json'))).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  test.each(['negative', 'missing', 'invalid-day', 'missing-key'])('corrupt %s captured legacy bytes cannot be normalized into reset allowance', kind => {
    const state = store.readState();
    state.usage.day = '2000-01-01';
    if (kind === 'negative') state.usage.calls = -1;
    if (kind === 'missing') delete state.usage.calls;
    if (kind === 'invalid-day') state.usage.day = 'invalid';
    if (kind === 'missing-key') delete state.key;
    fs.writeFileSync(store.stateFilePath, JSON.stringify(state));
    const before = fs.readFileSync(store.stateFilePath);
    const provider = createProviderState({ notesDir, fs, path, crypto });
    expect(() => provider.read()).toThrow(expect.objectContaining({ code: 'STATE_CORRUPT' }));
    expect(() => provider.ensure({ legacyRuntimeStopped: true })).toThrow(expect.objectContaining({ code: 'STATE_CORRUPT' }));
    expect(fs.readFileSync(store.stateFilePath)).toEqual(before);
    expect(fs.existsSync(path.join(notesDir, 'auth', provider.V2_NAME))).toBe(false);
  });
});
