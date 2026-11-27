'use strict';

const { createStateFile } = require('./state-file');
const { createStateStore, MAX_STATE_BYTES } = require('./state-store');
const { withAnchoredDirs } = require('../resident-care-anchor');
const { STATE_FILE_NAME } = require('./constants');
const { createKeeperStateLock } = require('./state-lock');
const { HOSTED_REQUEST_BYTES, isHostedProvider, isAzureResource, isAzureDeployment, isHostedModelId } = require('./hosted-provider-policy');
const V2_NAME = 'keeper-ai-state-v2.json';
const PROVIDERS = ['google', 'openai'];
const fail = code => Object.assign(new Error(code), { code, status: 503 });
const copy = value => JSON.parse(JSON.stringify(value));
const integer = value => Number.isSafeInteger(value) && value >= 0;

function createProviderState({ notesDir, fs, path, crypto, clock = Date.now, resolveDay, offlineCapability = null }) {
  const legacy = createStateStore({ notesDir, fs, path, crypto, clock: () => new Date(clock()), resolveDay, legacyOnly: true });
  const file = createStateFile({ notesDir, fs, path, crypto, filename: V2_NAME, limit: MAX_STATE_BYTES * 2 });
  const oldFile = createStateFile({ notesDir, fs, path, crypto, filename: STATE_FILE_NAME, limit: MAX_STATE_BYTES });
  const locks = createKeeperStateLock({ notesDir, fs, path, crypto });
  const today = () => (resolveDay || (date => date.toISOString().slice(0, 10)))(new Date(clock()));
  const fingerprint = text => crypto.createHash('sha256').update(text === null ? 'absent' : text).digest('hex');
  const blank = () => ({
    key: null, key_revision: null, model: null, model_name: null,
    validated_key_revision: null, validated_model: null, validated_model_version: null, validated_contract: null,
    validation_block_reason: null, care_validation: null, config_epoch: 1, catalog_models: [], catalog_key_revision: null
  });
  const extension = root => root.provider_extension_v1;
  const anchored = root => {
    const ext = extension(root);
    return ext && ext.anchor_provider === root.active_provider && ext.anchor_generation === root.generation && !root.enabled;
  };
  const activeProvider = root => extension(root) && extension(root).provider !== null
    ? (anchored(root) ? extension(root).provider : null) : root.active_provider;
  function validateExtension(root) {
    const ext = extension(root);
    if (ext === undefined) return;
    const object = value => value && typeof value === 'object' && !Array.isArray(value);
    const keys = (value, allowed) => object(value) && Object.keys(value).every(key => allowed.includes(key));
    if (!keys(ext, ['provider', 'enabled', 'anchor_provider', 'anchor_generation', 'providers']) ||
        !(ext.provider === null || isHostedProvider(ext.provider)) || typeof ext.enabled !== 'boolean' ||
        !PROVIDERS.includes(ext.anchor_provider) || !integer(ext.anchor_generation) || ext.anchor_generation < 1 ||
        !object(ext.providers) || Object.keys(ext.providers).some(id => !isHostedProvider(id)) ||
        (ext.provider !== null && !Object.hasOwn(ext.providers, ext.provider))) throw fail('STATE_CORRUPT');
    for (const [id, record] of Object.entries(ext.providers)) {
      if (!keys(record, [...Object.keys(blank()), ...(id === 'azure_foundry' ? ['connection'] : [])]) ||
          Object.keys(blank()).some(key => !Object.hasOwn(record, key)) ||
          !integer(record.config_epoch) || record.config_epoch < 1 || record.config_epoch > root.generation ||
          !Array.isArray(record.catalog_models) || record.catalog_models.length > 1) throw fail('STATE_CORRUPT');
      for (const key of ['key', 'key_revision', 'model', 'model_name', 'validated_key_revision', 'validated_model',
        'validated_model_version', 'validated_contract', 'catalog_key_revision']) {
        if (record[key] !== null && (typeof record[key] !== 'string' || record[key].length > (key === 'key' ? 4096 : 256))) throw fail('STATE_CORRUPT');
      }
      if ((record.model !== null && !isHostedModelId(id, record.model)) ||
          (record.validated_model !== null && !isHostedModelId(id, record.validated_model)) ||
          ![null, 'key_changed', 'model_changed'].includes(record.validation_block_reason) ||
          record.care_validation !== null) throw fail('STATE_CORRUPT');
      if (id === 'azure_foundry') {
        const conn = record.connection;
        if (conn !== null && (!keys(conn, ['resource', 'deployment']) ||
            Object.keys(conn).length !== 2 || !isAzureResource(conn.resource) || !isAzureDeployment(conn.deployment))) throw fail('STATE_CORRUPT');
        if (record.key && !conn) throw fail('STATE_CORRUPT');
      }
      for (const model of record.catalog_models) {
        if (!keys(model, ['id', 'name', 'input_token_limit', 'output_token_limit']) ||
            !isHostedModelId(id, model.id) || typeof model.name !== 'string' || model.name.length > 256 ||
            !integer(model.input_token_limit) || !integer(model.output_token_limit)) throw fail('STATE_CORRUPT');
      }
    }
  }
  function newExtension(root) {
    return { provider: null, enabled: false, anchor_provider: root.active_provider,
      anchor_generation: root.generation, providers: {} };
  }
  const hostedBlank = id => ({ ...blank(), ...(id === 'azure_foundry' ? { connection: null } : {}) });
  function recordOf(state) {
    const { usage: _usage, enabled: _enabled, daily_limit: _daily, provider: _provider, ...record } = state;
    return record;
  }
  function marker() {
    return withAnchoredDirs(fs, path, notesDir, ['auth'], false, ctx => {
      if (!ctx) return false;
      if ((fs.fstatSync(ctx.dirFd).mode & 0o777) !== 0o700) throw fail('STATE_PATH_UNSAFE');
      const name = `/proc/self/fd/${ctx.dirFd}/${STATE_FILE_NAME}`;
      let stat;
      try { stat = fs.lstatSync(name); } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
      if (!stat.isSymbolicLink()) return false;
      if (stat.uid !== process.getuid() || fs.readlinkSync(name) !== V2_NAME) throw fail('STATE_PATH_UNSAFE');
      ctx.recheck();
      return true;
    }, 'KEEPER_AI');
  }
  function validate(root) {
    if (!root || root.version !== 2 || !PROVIDERS.includes(root.active_provider) ||
        typeof root.enabled !== 'boolean' || !integer(root.generation) || root.generation < 1 ||
        !integer(root.daily_limit) || root.daily_limit < 1 || !/^[a-f0-9]{64}$/.test(root.legacy_fingerprint) ||
        !root.providers || Object.keys(root.providers).some(id => !PROVIDERS.includes(id))) throw fail('STATE_CORRUPT');
    for (const id of PROVIDERS) {
      const record = root.providers[id];
      if (!record || Object.keys(record).some(key => !Object.hasOwn(blank(), key)) ||
          !integer(record.config_epoch) || record.config_epoch < 1 ||
          record.config_epoch > root.generation || !Array.isArray(record.catalog_models) || record.catalog_models.length > 500) throw fail('STATE_CORRUPT');
      for (const key of ['key', 'key_revision', 'model', 'model_name', 'validated_key_revision', 'validated_model',
        'validated_model_version', 'validated_contract', 'catalog_key_revision']) {
        if (record[key] !== null && typeof record[key] !== 'string') throw fail('STATE_CORRUPT');
      }
      for (const model of record.catalog_models) {
        const syntax = id === 'google' ? /^gemini-[a-z0-9._-]+$/ : /^gpt-[a-z0-9._-]+$/;
        if (!model || !syntax.test(model.id) || model.id.length > 128 || typeof model.name !== 'string' ||
            model.name.length > 256 || !integer(model.input_token_limit) || !integer(model.output_token_limit)) throw fail('STATE_CORRUPT');
      }
    }
    if (!root.usage || !/^\d{4}-\d{2}-\d{2}$/.test(root.usage.day)) throw fail('STATE_CORRUPT');
    for (const key of ['calls', 'prompt_tokens', 'tool_input_tokens', 'output_tokens', 'thinking_tokens', 'unknown_usage_calls']) {
      if (!integer(root.usage[key])) throw fail('STATE_CORRUPT');
    }
    validateExtension(root);
    const day = today();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw fail('STATE_CLOCK_INVALID');
    if (root.usage.day < day) root.usage = { day, calls: 0, prompt_tokens: 0, tool_input_tokens: 0,
      output_tokens: 0, thinking_tokens: 0, unknown_usage_calls: 0 };
    return root;
  }
  function prepared() {
    const text = file.read();
    if (text === null) return null;
    try { return validate(JSON.parse(text)); } catch (error) {
      if (error.code) throw error;
      throw fail('STATE_CORRUPT');
    }
  }
  function read() {
    const root = prepared();
    const committed = marker();
    if (committed && !root) throw fail('STATE_CORRUPT');
    if (root && !committed) throw fail('STATE_MIGRATION_PENDING');
    if (root) return root;
    const captured = oldFile.read();
    const state = captured === null ? legacy.readState() : legacy.parseStateBytes(captured);
    return { version: 2, active_provider: 'google', enabled: state.enabled,
      generation: state.config_epoch, daily_limit: state.daily_limit, usage: state.usage,
      legacy_fingerprint: fingerprint(captured),
      providers: { google: recordOf(state), openai: blank() } };
  }
  function commitMarker(root) {
    withAnchoredDirs(fs, path, notesDir, ['auth'], true, ctx => {
      if (fingerprint(oldFile.read()) !== root.legacy_fingerprint) throw fail('STATE_MUTATION_CONFLICT');
      const temporary = `.keeper-ai-owner-${crypto.randomUUID()}`;
      const tmp = `/proc/self/fd/${ctx.dirFd}/${temporary}`;
      fs.symlinkSync(V2_NAME, tmp);
      try {
        ctx.recheck();
        fs.renameSync(tmp, `/proc/self/fd/${ctx.dirFd}/${STATE_FILE_NAME}`);
        ctx.markCommitted();
        fs.fsyncSync(ctx.dirFd);
        ctx.recheck();
      } finally {
        try { fs.unlinkSync(tmp); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
    }, 'KEEPER_AI');
  }
  function ensureUnlocked({ recover = false, legacyRuntimeStopped = false } = {}) {
    const existing = prepared();
    if (marker()) {
      if (!existing) throw fail('STATE_CORRUPT');
      return existing;
    }
    if (existing) {
      if (!recover) throw fail('STATE_MIGRATION_PENDING');
      if (!legacyRuntimeStopped) throw fail('STATE_MIGRATION_PENDING');
      commitMarker(existing);
      return existing;
    }
    if (oldFile.read() !== null && !legacyRuntimeStopped) throw fail('STATE_MIGRATION_PENDING');
    const root = read();
    file.write(JSON.stringify(validate(root)));
    commitMarker(root);
    return root;
  }
  function write(root) { file.write(JSON.stringify(validate(root))); return root; }
  function transaction(work) {
    return locks.withOnlineTransaction(work, { offlineCapability });
  }
  function inspectMigration() {
    const existing = prepared();
    if (marker()) {
      if (!existing) throw fail('STATE_CORRUPT');
      return { state: 'committed' };
    }
    const captured = oldFile.read();
    if (existing) {
      if (fingerprint(captured) !== existing.legacy_fingerprint) throw fail('STATE_MUTATION_CONFLICT');
      return { state: 'prepared' };
    }
    if (captured !== null) legacy.parseStateBytes(captured);
    return { state: captured === null ? 'empty' : 'legacy' };
  }
  const ensure = options => transaction(() => ensureUnlocked(options));
  function view(id) {
    const hosted = isHostedProvider(id);
    if (!PROVIDERS.includes(id) && !hosted) throw fail('INVALID_SETTINGS');
    const flat = root => ({ ...copy(hosted ? extension(root)?.providers[id] || hostedBlank(id) : root.providers[id]), provider: id, usage: copy(root.usage),
      daily_limit: root.daily_limit, enabled: activeProvider(root) === id && (hosted ? extension(root).enabled : root.enabled) });
    function mutateState(mutator, { expectedConfigEpoch, expectedKeyRevision, configuration = false } = {}) {
      return transaction(() => {
      const root = ensureUnlocked();
      const matched = anchored(root);
      const selected = activeProvider(root);
      const current = flat(root);
      if ((expectedConfigEpoch !== undefined && expectedConfigEpoch !== current.config_epoch) ||
          (expectedKeyRevision !== undefined && expectedKeyRevision !== current.key_revision)) throw fail('STATE_MUTATION_CONFLICT');
      const next = mutator(current) || current;
      if (configuration) next.config_epoch = ++root.generation;
      root.generation = Math.max(root.generation, next.config_epoch);
      if (hosted) {
        root.provider_extension_v1 ||= newExtension(root);
        extension(root).providers[id] = recordOf(next);
      } else root.providers[id] = recordOf(next);
      root.usage = next.usage;
      root.daily_limit = next.daily_limit;
      if (hosted && selected === id) extension(root).enabled = next.enabled;
      if (!hosted && selected === id) root.enabled = next.enabled;
      if (matched && !root.enabled) extension(root).anchor_generation = root.generation;
      return flat(write(root));
      });
    }
    return {
      ...legacy, readState: () => flat(read()), mutateState,
      ...(hosted ? { toSanitizedDTO: (state, options) => {
        const dto = legacy.toSanitizedDTO(state, options);
        dto.capabilities.care = { ...dto.capabilities.care, ready: false, validation_state: 'unsupported' };
        dto.limits.request_bytes = HOSTED_REQUEST_BYTES;
        return dto;
      } } : {}),
      writeState: state => mutateState(() => state),
      incrementUsageBeforeRequest: () => mutateState(state => {
        if (state.usage.day > today()) throw fail('STATE_CLOCK_INVALID');
        if (state.usage.calls >= state.daily_limit) throw Object.assign(fail('DAILY_LIMIT_EXCEEDED'), { status: 429 });
        state.usage.calls++;
      }),
      recordUsageTokens: ({ request_day, unknown = false, ...tokens } = {}) => mutateState(state => {
        if (request_day && request_day !== state.usage.day) return;
        for (const key of ['prompt_tokens', 'tool_input_tokens', 'output_tokens', 'thinking_tokens']) {
          const count = tokens[key] ?? 0;
          if (!integer(count) || !integer(state.usage[key] + count)) throw fail('STATE_CORRUPT');
          state.usage[key] += count;
        }
        if (unknown) state.usage.unknown_usage_calls++;
      })
    };
  }
  function select(id) {
    if (!PROVIDERS.includes(id) && !isHostedProvider(id)) throw Object.assign(fail('INVALID_SETTINGS'), { status: 400 });
    return transaction(() => {
    const root = ensureUnlocked();
    if (activeProvider(root) !== id) {
      root.enabled = false;
      root.generation++;
      for (const provider of PROVIDERS) root.providers[provider].config_epoch = root.generation;
      if (isHostedProvider(id)) {
        root.provider_extension_v1 ||= newExtension(root);
        const ext = extension(root);
        ext.providers[id] ||= hostedBlank(id);
        ext.provider = id;
        ext.enabled = false;
        ext.anchor_provider = root.active_provider;
        ext.anchor_generation = root.generation;
        for (const record of Object.values(ext.providers)) record.config_epoch = root.generation;
      } else {
        root.active_provider = id;
        if (extension(root)) {
          extension(root).provider = null;
          extension(root).enabled = false;
          for (const record of Object.values(extension(root).providers)) record.config_epoch = root.generation;
        }
      }
      write(root);
    }
    return id;
    });
  }
  return { read, view, select, ensure, marker, inspectMigration, activeProvider: () => activeProvider(read()), V2_NAME };
}

module.exports = { createProviderState };
