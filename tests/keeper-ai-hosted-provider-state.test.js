'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Module = require('module');
const { createProviderState } = require('../lib/keeper-ai/provider-state');

const filename = path.resolve(__dirname, '../lib/keeper-ai/provider-state.js');
// Exact provider-state.js from b85c6a323cd1b2ee85aea756d542575b0480a4c3, independent of git history.
const oldSource = fs.readFileSync(path.join(__dirname, 'helpers/keeper-ai-hosted-state-pinned-source.txt'), 'utf8');
if (crypto.createHash('sha256').update(oldSource).digest('hex') !== '28485c56e24a038c82b4109e23d3f1f2e73ef4e6f8e1ead2848cdf7d97aacf42') {
  throw new Error('Pinned previous provider-state source changed');
}
const oldModule = new Module(filename, module);
oldModule.filename = filename;
oldModule.paths = Module._nodeModulePaths(path.dirname(filename));
oldModule._compile(oldSource, filename);

describe('hosted provider state and rollback', () => {
  let dir, state, old, now;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-hosted-'));
    now = Date.UTC(2026, 10, 1);
    const deps = { notesDir: dir, fs, path, crypto, clock: () => now };
    state = createProviderState(deps);
    old = oldModule.exports.createProviderState(deps);
    state.ensure();
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('old code sees disabled incumbent and preserves extension during usage and config changes', () => {
    state.select('openrouter');
    state.view('openrouter').mutateState(s => {
      s.key = 'synthetic-secret'; s.key_revision = 'revision'; s.model = 'openai/gpt-5.4-mini';
      s.enabled = true;
    }, { configuration: true });
    const before = state.read().provider_extension_v1;
    expect(old.read()).toMatchObject({ active_provider: 'google', enabled: false });
    old.view('google').incrementUsageBeforeRequest();
    expect(state.read().provider_extension_v1).toEqual(before);
    expect(state.activeProvider()).toBe('openrouter');
    now += 86400000;
    old.view('google').incrementUsageBeforeRequest();
    expect(state.read().provider_extension_v1).toEqual(before);
    expect(state.read().usage.calls).toBe(1);
    old.view('google').mutateState(s => { s.key = 'old-key'; }, { configuration: true });
    expect(state.activeProvider()).toBeNull();
    state.view('openrouter').incrementUsageBeforeRequest();
    expect(state.activeProvider()).toBeNull();
    expect(state.view('openrouter').readState().enabled).toBe(false);
    expect(state.view('google').readState().key).toBe('old-key');
  });

  test('isolates credentials, shares allowance and sanitizes DTO', () => {
    expect(state.read().provider_extension_v1).toBeUndefined();
    state.select('azure_foundry');
    const azure = state.view('azure_foundry');
    azure.mutateState(s => {
      s.key = 'azure-secret'; s.key_revision = 'azure-revision'; s.model = 'deployment';
      s.connection = { resource: 'resource', deployment: 'deployment' };
    }, { configuration: true });
    azure.incrementUsageBeforeRequest();
    state.select('openrouter');
    state.view('openrouter').incrementUsageBeforeRequest();
    expect(state.read().usage.calls).toBe(2);
    expect(state.view('openrouter').readState().key).toBeNull();
    expect(azure.readState().key).toBe('azure-secret');
    const dto = azure.toSanitizedDTO(azure.readState());
    expect(dto.capabilities.care).toMatchObject({ ready: false, validation_state: 'unsupported' });
    expect(dto.limits.request_bytes).toBe(65536);
    expect(JSON.stringify(dto)).not.toMatch(/azure-secret|resource|connection/);
    expect(state.view('google').toSanitizedDTO(state.view('google').readState()).limits.request_bytes).toBeUndefined();
  });

  test('malformed extension fails closed without writing', () => {
    state.select('opencode_zen');
    const file = path.join(dir, 'auth', state.V2_NAME);
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    data.provider_extension_v1.providers.opencode_zen.connection = { resource: 'bad' };
    fs.writeFileSync(file, JSON.stringify(data));
    const before = fs.readFileSync(file);
    expect(() => state.read()).toThrow(expect.objectContaining({ code: 'STATE_CORRUPT' }));
    expect(() => state.select('google')).toThrow(expect.objectContaining({ code: 'STATE_CORRUPT' }));
    expect(old.read().enabled).toBe(false);
    expect(fs.readFileSync(file)).toEqual(before);
  });

  test.each([
    ['null extension', r => { r.provider_extension_v1 = null; }],
    ['array extension', r => { r.provider_extension_v1 = []; }],
    ['extra extension field', r => { r.provider_extension_v1.extra = 1; }],
    ['unknown selected provider', r => { r.provider_extension_v1.provider = 'unknown'; }],
    ['missing selected record', r => { r.provider_extension_v1.provider = 'openrouter'; }],
    ['nonboolean enabled', r => { r.provider_extension_v1.enabled = 1; }],
    ['unknown anchor', r => { r.provider_extension_v1.anchor_provider = 'unknown'; }],
    ['negative anchor generation', r => { r.provider_extension_v1.anchor_generation = -1; }],
    ['zero anchor generation', r => { r.provider_extension_v1.anchor_generation = 0; }],
    ['noninteger anchor generation', r => { r.provider_extension_v1.anchor_generation = 1.5; }],
    ['null providers', r => { r.provider_extension_v1.providers = null; }],
    ['array providers', r => { r.provider_extension_v1.providers = []; }],
    ['unknown record', r => { r.provider_extension_v1.providers.google = {}; }],
    ['null record', r => { r.provider_extension_v1.providers.opencode_zen = null; }],
    ['array record', r => { r.provider_extension_v1.providers.opencode_zen = []; }],
    ['extra record field', r => { r.provider_extension_v1.providers.opencode_zen.extra = 1; }],
    ['missing record field', r => { delete r.provider_extension_v1.providers.opencode_zen.key; }],
    ['invalid epoch', r => { r.provider_extension_v1.providers.opencode_zen.config_epoch = 0; }],
    ['future epoch', r => { r.provider_extension_v1.providers.opencode_zen.config_epoch = r.generation + 1; }],
    ['catalog not array', r => { r.provider_extension_v1.providers.opencode_zen.catalog_models = {}; }],
    ['catalog exceeds bound', r => { r.provider_extension_v1.providers.opencode_zen.catalog_models = [{}, {}]; }],
    ['nonstring key', r => { r.provider_extension_v1.providers.opencode_zen.key = 42; }],
    ['oversized key', r => { r.provider_extension_v1.providers.opencode_zen.key = 'x'.repeat(4097); }],
    ['oversized name', r => { r.provider_extension_v1.providers.opencode_zen.model_name = 'x'.repeat(257); }],
    ['invalid model', r => { r.provider_extension_v1.providers.opencode_zen.model = 'other'; }],
    ['invalid validated model', r => { r.provider_extension_v1.providers.opencode_zen.validated_model = 'other'; }],
    ['invalid block reason', r => { r.provider_extension_v1.providers.opencode_zen.validation_block_reason = 'other'; }],
    ['care receipt', r => { r.provider_extension_v1.providers.opencode_zen.care_validation = {}; }],
    ['null catalog entry', r => { r.provider_extension_v1.providers.opencode_zen.catalog_models = [null]; }],
    ['extra catalog field', r => { r.provider_extension_v1.providers.opencode_zen.catalog_models = [{ id: 'gpt-5.4-mini', name: 'model', input_token_limit: 1, output_token_limit: 1, extra: 1 }]; }],
    ['invalid catalog id', r => { r.provider_extension_v1.providers.opencode_zen.catalog_models = [{ id: 'other', name: 'model', input_token_limit: 1, output_token_limit: 1 }]; }],
    ['invalid catalog name', r => { r.provider_extension_v1.providers.opencode_zen.catalog_models = [{ id: 'gpt-5.4-mini', name: 3, input_token_limit: 1, output_token_limit: 1 }]; }],
    ['long catalog name', r => { r.provider_extension_v1.providers.opencode_zen.catalog_models = [{ id: 'gpt-5.4-mini', name: 'x'.repeat(257), input_token_limit: 1, output_token_limit: 1 }]; }],
    ['invalid catalog input', r => { r.provider_extension_v1.providers.opencode_zen.catalog_models = [{ id: 'gpt-5.4-mini', name: 'model', input_token_limit: -1, output_token_limit: 1 }]; }],
    ['invalid catalog output', r => { r.provider_extension_v1.providers.opencode_zen.catalog_models = [{ id: 'gpt-5.4-mini', name: 'model', input_token_limit: 1, output_token_limit: -1 }]; }]
  ])('rejects %s without rewriting existing bytes', (_label, damage) => {
    state.select('opencode_zen');
    const file = path.join(dir, 'auth', state.V2_NAME);
    const root = JSON.parse(fs.readFileSync(file, 'utf8'));
    damage(root);
    fs.writeFileSync(file, JSON.stringify(root));
    const before = fs.readFileSync(file);
    expect(() => state.read()).toThrow(expect.objectContaining({ code: 'STATE_CORRUPT' }));
    expect(() => state.view('google').incrementUsageBeforeRequest()).toThrow(expect.objectContaining({ code: 'STATE_CORRUPT' }));
    expect(fs.readFileSync(file)).toEqual(before);
  });

  test('malformed JSON and mismatched prepared migration are not rewritten', () => {
    const file = path.join(dir, 'auth', state.V2_NAME);
    const marker = path.join(dir, 'auth', 'keeper-ai-state.json');
    const committed = fs.readFileSync(file);
    fs.writeFileSync(file, '{');
    expect(() => state.read()).toThrow(expect.objectContaining({ code: 'STATE_CORRUPT' }));
    expect(fs.readFileSync(file, 'utf8')).toBe('{');
    fs.writeFileSync(file, committed);
    fs.unlinkSync(marker);
    expect(state.inspectMigration()).toEqual({ state: 'prepared' });
    fs.writeFileSync(marker, '{}', { mode: 0o600 });
    expect(() => state.inspectMigration()).toThrow(expect.objectContaining({ code: 'STATE_MUTATION_CONFLICT' }));
    expect(fs.readFileSync(file)).toEqual(committed);
  });

  test.each([
    ['missing connection', record => { delete record.connection; }],
    ['key without connection', record => { record.key = 'key'; }],
    ['array connection', record => { record.connection = []; }],
    ['missing deployment', record => { record.connection = { resource: 'resource' }; }],
    ['extra connection field', record => { record.connection = { resource: 'resource', deployment: 'deployment', extra: 1 }; }],
    ['bad resource', record => { record.connection = { resource: '-bad', deployment: 'deployment' }; }],
    ['bad deployment', record => { record.connection = { resource: 'resource', deployment: '../bad' }; }]
  ])('rejects Azure %s without rewriting bytes', (_label, damage) => {
    state.select('azure_foundry');
    const file = path.join(dir, 'auth', state.V2_NAME);
    const root = JSON.parse(fs.readFileSync(file, 'utf8'));
    damage(root.provider_extension_v1.providers.azure_foundry);
    fs.writeFileSync(file, JSON.stringify(root));
    const before = fs.readFileSync(file);
    expect(() => state.read()).toThrow(expect.objectContaining({ code: 'STATE_CORRUPT' }));
    expect(() => state.select('google')).toThrow(expect.objectContaining({ code: 'STATE_CORRUPT' }));
    expect(fs.readFileSync(file)).toEqual(before);
  });

  test('selection disables on hosted switches and built-in return; same selection is a no-op', () => {
    state.view('google').mutateState(s => { s.enabled = true; }, { configuration: true });
    state.select('opencode_zen');
    state.view('opencode_zen').mutateState(s => { s.enabled = true; }, { configuration: true });
    const enabled = state.read();
    state.select('opencode_zen');
    expect(state.read()).toEqual(enabled);
    state.select('openrouter');
    expect(state.activeProvider()).toBe('openrouter');
    expect(state.view('openrouter').readState().enabled).toBe(false);
    expect(state.view('opencode_zen').readState().enabled).toBe(false);
    state.view('openrouter').mutateState(s => { s.enabled = true; }, { configuration: true });
    state.select('google');
    expect(state.activeProvider()).toBe('google');
    expect(state.view('google').readState().enabled).toBe(false);
    expect(old.read().enabled).toBe(false);
    expect(state.view('openrouter').readState().enabled).toBe(false);
  });

  test.each([['google', 'openai'], ['openai', 'google']])(
    'old selection %s to %s invalidates hosted routing and later writes cannot revive it', (incumbent, next) => {
      state.select(incumbent);
      state.select('openrouter');
      state.view('openrouter').mutateState(s => { s.enabled = true; }, { configuration: true });
      old.select(next);
      expect(old.read()).toMatchObject({ active_provider: next, enabled: false });
      expect(state.activeProvider()).toBeNull();
      state.view('openrouter').mutateState(s => { s.key = 'synthetic'; }, { configuration: true });
      expect(state.activeProvider()).toBeNull();
      expect(state.view(next).readState().enabled).toBe(false);
      expect(state.view('openrouter').readState().enabled).toBe(false);
      state.select(next);
      expect(state.activeProvider()).toBe(next);
      expect(state.view(next).readState().enabled).toBe(false);
    }
  );

  test('cross-day accounting, limit and compare-and-set conflicts preserve state', () => {
    state.select('opencode_zen');
    const view = state.view('opencode_zen');
    view.mutateState(s => { s.daily_limit = 1; s.key_revision = 'revision'; }, { configuration: true });
    const epoch = view.readState().config_epoch;
    view.incrementUsageBeforeRequest();
    view.recordUsageTokens({ prompt_tokens: 7, output_tokens: 2, unknown: true });
    expect(() => view.incrementUsageBeforeRequest()).toThrow(expect.objectContaining({ code: 'DAILY_LIMIT_EXCEEDED', status: 429 }));
    const file = path.join(dir, 'auth', state.V2_NAME);
    const before = fs.readFileSync(file);
    expect(() => view.mutateState(() => {}, { expectedConfigEpoch: epoch - 1, configuration: true }))
      .toThrow(expect.objectContaining({ code: 'STATE_MUTATION_CONFLICT' }));
    expect(() => view.mutateState(() => {}, { expectedKeyRevision: 'wrong', configuration: true }))
      .toThrow(expect.objectContaining({ code: 'STATE_MUTATION_CONFLICT' }));
    expect(fs.readFileSync(file)).toEqual(before);
    now += 86400000;
    view.recordUsageTokens({ request_day: '2026-11-01', prompt_tokens: 100 });
    expect(view.readState().usage).toMatchObject({ day: '2026-11-02', calls: 0, prompt_tokens: 0 });
    view.incrementUsageBeforeRequest();
    state.view('google').recordUsageTokens({ prompt_tokens: 3, tool_input_tokens: 4 });
    expect(view.readState().usage).toMatchObject({ calls: 1, prompt_tokens: 3, tool_input_tokens: 4, unknown_usage_calls: 0 });
    now -= 86400000;
    expect(() => view.incrementUsageBeforeRequest()).toThrow(expect.objectContaining({ code: 'STATE_CLOCK_INVALID' }));
  });

  test('valid catalog, guarded writes and invalid token accounting', () => {
    const view = state.view('opencode_zen');
    const initial = view.readState();
    initial.key = 'synthetic';
    initial.key_revision = 'rev';
    initial.model = 'gpt-5.4-mini';
    initial.catalog_key_revision = 'rev';
    initial.catalog_models = [{ id: 'gpt-5.4-mini', name: 'Mini', input_token_limit: 100, output_token_limit: 50 }];
    view.writeState(initial);
    const saved = view.readState();
    view.mutateState(s => { s.model_name = 'Mini'; }, {
      expectedConfigEpoch: saved.config_epoch, expectedKeyRevision: 'rev', configuration: true
    });
    view.recordUsageTokens({ prompt_tokens: 1, output_tokens: 2, thinking_tokens: 3, unknown: true });
    expect(view.readState().usage).toMatchObject({ prompt_tokens: 1, output_tokens: 2, thinking_tokens: 3, unknown_usage_calls: 1 });
    expect(() => view.recordUsageTokens({ output_tokens: -1 })).toThrow(expect.objectContaining({ code: 'STATE_CORRUPT' }));
    expect(() => state.view('unknown')).toThrow(expect.objectContaining({ code: 'INVALID_SETTINGS' }));
    expect(() => state.select('unknown')).toThrow(expect.objectContaining({ code: 'INVALID_SETTINGS', status: 400 }));
  });

  test('old explicit enable and disable cannot revive a hosted selection after configuration changes', () => {
    state.select('openrouter');
    state.view('openrouter').mutateState(s => { s.enabled = true; }, { configuration: true });
    old.view('google').mutateState(s => { s.enabled = true; }, { configuration: true });
    expect(state.activeProvider()).toBeNull();
    old.view('google').mutateState(s => { s.enabled = false; }, { configuration: true });
    expect(state.activeProvider()).toBeNull();
    expect(state.view('openrouter').readState().enabled).toBe(false);
    expect(state.view('google').readState().enabled).toBe(false);
  });

  test.each([
    r => { r.providers.google.config_epoch = 0; },
    r => { r.providers.google.key = 1; },
    r => { r.usage = null; },
    r => { r.usage.calls = -1; },
    r => { r.active_provider = 'unknown'; },
    r => { r.providers.google.catalog_models = [{ id: 'not-gemini', name: 'bad', input_token_limit: 1, output_token_limit: 1 }]; },
    r => { r.providers.openai.catalog_models = [{ id: 'gpt-5', name: 'x', input_token_limit: 1, output_token_limit: -1 }]; }
  ])('corrupt legacy projection fails closed alongside a hosted extension', damage => {
    state.select('openrouter');
    const file = path.join(dir, 'auth', state.V2_NAME);
    const root = JSON.parse(fs.readFileSync(file, 'utf8'));
    damage(root);
    fs.writeFileSync(file, JSON.stringify(root));
    const before = fs.readFileSync(file);
    expect(() => state.read()).toThrow(expect.objectContaining({ code: 'STATE_CORRUPT' }));
    expect(fs.readFileSync(file)).toEqual(before);
  });

  test('size cap and failed atomic write preserve committed bytes', () => {
    const file = path.join(dir, 'auth', state.V2_NAME);
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    data.padding = 'x'.repeat(1024 * 1024 - Buffer.byteLength(JSON.stringify(data)) - 20);
    fs.writeFileSync(file, JSON.stringify(data));
    const before = fs.readFileSync(file);
    expect(() => state.select('opencode_zen')).toThrow(expect.objectContaining({ code: 'STATE_FILE_TOO_LARGE' }));
    expect(fs.readFileSync(file)).toEqual(before);
    delete data.padding;
    fs.writeFileSync(file, JSON.stringify(data));
    const clean = fs.readFileSync(file);
    const failingFs = new Proxy(fs, {
      get(target, prop) {
        if (prop === 'writeSync') return () => { throw Object.assign(new Error('injected write failure'), { code: 'EIO' }); };
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });
    const failing = createProviderState({ notesDir: dir, fs: failingFs, path, crypto, clock: () => now });
    expect(() => failing.select('openrouter')).toThrow(expect.objectContaining({ code: 'EIO' }));
    expect(fs.readFileSync(file)).toEqual(clean);
    expect(state.activeProvider()).toBe('google');
  });
});
