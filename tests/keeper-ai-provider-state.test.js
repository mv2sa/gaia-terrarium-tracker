'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { processStartTicks } = require('../lib/fs-mutation-lock');
const { createStateStore } = require('../lib/keeper-ai/state-store');
const { createProviderState } = require('../lib/keeper-ai/provider-state');

describe('Keeper AI provider-state migration and authority boundaries', () => {
  let root;
  let notesDir;
  let legacyStore;
  let providerState;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-ai-provider-state-'));
    notesDir = path.join(root, 'notes');
    fs.mkdirSync(path.join(notesDir, 'auth'), { recursive: true, mode: 0o700 });
    fs.chmodSync(path.join(notesDir, 'auth'), 0o700);
    legacyStore = createStateStore({ notesDir });
    providerState = createProviderState({ notesDir, fs, path, crypto, clock: Date.now });
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  function seedLegacy() {
    legacyStore.mutateState(state => {
      state.key = 'legacy-google-key-synthetic';
      state.key_revision = 'legacy-revision';
      state.model = 'gemini-2.5-flash';
      state.model_name = 'Gemini Flash';
      state.catalog_key_revision = 'legacy-revision';
      state.catalog_models = [{ id: 'gemini-2.5-flash', name: 'Gemini Flash',
        input_token_limit: 1000000, output_token_limit: 8192 }];
      state.validated_key_revision = 'legacy-revision';
      state.validated_model = 'gemini-2.5-flash';
      state.validated_model_version = 'gemini-2.5-flash-001';
      state.validated_contract = legacyStore.validationContract;
      state.enabled = true;
      state.usage.calls = 7;
      state.usage.prompt_tokens = 41;
    });
    return legacyStore.stateFilePath;
  }

  test('legacy reads are virtual, preserve Google receipt and usage, and do not write v2 or marker', () => {
    const oldPath = seedLegacy();
    const before = fs.readFileSync(oldPath);
    const view = providerState.read();
    expect(view).toMatchObject({ active_provider: 'google', enabled: true, usage: { calls: 7, prompt_tokens: 41 } });
    expect(view.providers.google).toMatchObject({
      key: 'legacy-google-key-synthetic', validated_key_revision: 'legacy-revision',
      validated_model: 'gemini-2.5-flash', validated_contract: legacyStore.validationContract
    });
    expect(fs.readFileSync(oldPath)).toEqual(before);
    expect(fs.existsSync(path.join(notesDir, 'auth', providerState.V2_NAME))).toBe(false);
    expect(fs.lstatSync(oldPath).isFile()).toBe(true);
  });

  test('fresh missing state reads adapt numeric clocks for the Date-based legacy day resolver without writes', () => {
    const writes = [];
    const readOnlyFs = new Proxy(fs, {
      get(target, property) {
        if (['writeFileSync', 'appendFileSync', 'mkdirSync', 'renameSync', 'symlinkSync', 'unlinkSync', 'rmSync']
          .includes(property)) {
          return (...args) => {
            writes.push(property);
            return target[property](...args);
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });
    const timestamp = Date.UTC(2026, 10, 16, 12);
    const resolveDay = date => {
      if (!(date instanceof Date)) throw new TypeError('resolver requires a Date');
      return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    };
    const state = createProviderState({
      notesDir, fs: readOnlyFs, path, crypto, clock: () => timestamp, resolveDay
    });

    const google = state.view('google').readState();
    const openai = state.view('openai').readState();
    expect(google).toMatchObject({
      provider: 'google', enabled: false, usage: { day: '2026-11-16', calls: 0 }
    });
    expect(openai).toMatchObject({
      provider: 'openai', enabled: false, usage: { day: '2026-11-16', calls: 0 }
    });
    expect(writes).toEqual([]);
    expect(fs.readdirSync(path.join(notesDir, 'auth')).sort()).toEqual([]);
    expect(fs.existsSync(path.join(notesDir, 'auth', state.V2_NAME))).toBe(false);
    expect(fs.existsSync(path.join(notesDir, 'auth', 'keeper-ai-state.json'))).toBe(false);
  });

  test('fresh missing state reads retain compatibility with Date-returning clocks', () => {
    const state = createProviderState({
      notesDir, fs, path, crypto,
      clock: () => new Date(Date.UTC(2026, 10, 16, 12)),
      resolveDay: date => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
    });
    expect(state.view('google').readState().usage.day).toBe('2026-11-16');
  });

  test('explicit migration creates private v2 plus exact legacy symlink and retains legacy allowance', () => {
    seedLegacy();
    const migrated = providerState.ensure({ recover: true, legacyRuntimeStopped: true });
    const authDir = path.join(notesDir, 'auth');
    const legacyPath = path.join(authDir, 'keeper-ai-state.json');
    const v2Path = path.join(authDir, providerState.V2_NAME);
    expect(migrated.active_provider).toBe('google');
    expect(migrated.providers.google.key).toBe('legacy-google-key-synthetic');
    expect(migrated.usage).toMatchObject({ calls: 7, prompt_tokens: 41 });
    expect(fs.readlinkSync(legacyPath)).toBe(providerState.V2_NAME);
    expect(fs.lstatSync(v2Path).mode & 0o777).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(v2Path, 'utf8')).legacy_fingerprint).toMatch(/^[a-f0-9]{64}$/);
  });

  test('prepared state blocks ordinary reads and writes until explicit fingerprint-matching recovery', () => {
    seedLegacy();
    const legacyPath = path.join(notesDir, 'auth', 'keeper-ai-state.json');
    const legacyBefore = fs.readFileSync(legacyPath);
    providerState.ensure({ recover: true, legacyRuntimeStopped: true });
    const v2Path = path.join(notesDir, 'auth', providerState.V2_NAME);
    const prepared = fs.readFileSync(v2Path);
    fs.unlinkSync(legacyPath);
    fs.writeFileSync(legacyPath, legacyBefore, { mode: 0o600 });
    fs.chmodSync(legacyPath, 0o600);
    fs.writeFileSync(v2Path, prepared, { mode: 0o600 });
    expect(() => providerState.read()).toThrow(expect.objectContaining({ code: 'STATE_MIGRATION_PENDING' }));
    expect(() => providerState.view('google').incrementUsageBeforeRequest())
      .toThrow(expect.objectContaining({ code: 'STATE_MIGRATION_PENDING' }));
    expect(() => legacyStore.readState()).toThrow(expect.objectContaining({ code: 'STATE_MIGRATION_PENDING' }));
    expect(() => legacyStore.mutateState(state => { state.enabled = false; }))
      .toThrow(expect.objectContaining({ code: 'STATE_MIGRATION_PENDING' }));
    expect(() => legacyStore.incrementUsageBeforeRequest())
      .toThrow(expect.objectContaining({ code: 'STATE_MIGRATION_PENDING' }));
    const freshLegacyStore = createStateStore({ notesDir });
    expect(() => freshLegacyStore.readState()).toThrow(expect.objectContaining({ code: 'STATE_MIGRATION_PENDING' }));
    expect(fs.readFileSync(legacyPath)).toEqual(legacyBefore);
    expect(providerState.ensure({ recover: true, legacyRuntimeStopped: true }).usage.calls).toBe(7);
    expect(fs.readlinkSync(legacyPath)).toBe(providerState.V2_NAME);
    expect(fs.existsSync(v2Path)).toBe(true);
  });

  test('recovery refuses a changed legacy fingerprint without committing the marker', () => {
    const legacyPath = seedLegacy();
    const originalLegacyBytes = fs.readFileSync(legacyPath);
    providerState.ensure({ recover: true, legacyRuntimeStopped: true });
    fs.unlinkSync(legacyPath);
    fs.writeFileSync(legacyPath, originalLegacyBytes, { mode: 0o600 });
    fs.chmodSync(legacyPath, 0o600);
    fs.appendFileSync(legacyPath, ' ');
    expect(() => providerState.ensure({ recover: true, legacyRuntimeStopped: true }))
      .toThrow(expect.objectContaining({ code: 'STATE_MUTATION_CONFLICT' }));
    expect(fs.lstatSync(path.join(notesDir, 'auth', 'keeper-ai-state.json')).isFile()).toBe(true);
  });

  test('provider-specific record updates retain the shared installation allowance', () => {
    seedLegacy();
    const rootState = providerState.ensure({ recover: true, legacyRuntimeStopped: true });
    const before = rootState.usage;
    providerState.view('openai').mutateState(state => {
      state.key = 'sk-openai-independent-synthetic';
      state.key_revision = 'openai-revision';
      state.model = 'gpt-5.4-mini';
      state.model_name = 'GPT-5.4 Mini';
    }, { configuration: true });
    expect(providerState.read().usage).toEqual(before);
    providerState.view('google').mutateState(state => { state.daily_limit = 19; });
    expect(providerState.read().usage).toEqual(before);
    expect(providerState.view('openai').readState().key).toBe('sk-openai-independent-synthetic');
  });

  test('a held canonical v2 mutation lock refuses a second entrant', () => {
    seedLegacy();
    providerState.ensure({ recover: true, legacyRuntimeStopped: true });
    const lock = path.join(notesDir, 'auth', '.keeper-ai-state.lock');
    fs.mkdirSync(lock, { mode: 0o700 });
    // No fake clock: startup admission must refuse instead of entering the shared
    // helper's ordinary ten-minute synchronous waiting path.
    const wait = jest.spyOn(Atomics, 'wait').mockImplementation(() => { throw new Error('Unexpected synchronous waiting'); });
    try {
      expect(() => providerState.view('google').incrementUsageBeforeRequest())
        .toThrow(expect.objectContaining({ code: 'STATE_MUTATION_CONFLICT' }));
      expect(wait).not.toHaveBeenCalled();
    } finally { wait.mockRestore(); }
  });

  test.each(['live', 'terminated'])('online admission refuses a %s recorded process without reclamation', kind => {
    seedLegacy();
    providerState.ensure({ legacyRuntimeStopped: true });
    const lock = path.join(notesDir, 'auth', '.keeper-ai-state.lock');
    fs.mkdirSync(lock, { mode: 0o700 });
    const owner = kind === 'live' ? { pid: process.pid, start_ticks: processStartTicks(process.pid) }
      : JSON.parse(execFileSync(process.execPath, ['-e',
        "process.stdout.write(JSON.stringify({pid:process.pid,start_ticks:require('fs').readFileSync('/proc/self/stat','ascii').trim().split(' ')[21]}))"],
      { encoding: 'utf8' }));
    fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ ...owner, token: 'recorded-owner',
      leaseUntil: kind === 'live' ? '2000-01-01T00:00:00Z' : '2099-01-01T00:00:00Z' }));
    const before = fs.readFileSync(path.join(lock, 'owner.json'));
    expect(() => providerState.view('openai').incrementUsageBeforeRequest())
      .toThrow(expect.objectContaining({ code: 'STATE_MUTATION_CONFLICT' }));
    expect(providerState.read().usage.calls).toBe(7);
    expect(fs.readFileSync(path.join(lock, 'owner.json'))).toEqual(before);
  });

  test('a delayed dead-owner observer cannot displace a live successor or admit a third writer', () => {
    seedLegacy();
    providerState.ensure({ legacyRuntimeStopped: true });
    const lock = path.join(notesDir, 'auth', '.keeper-ai-state.lock');
    fs.mkdirSync(lock, { mode: 0o700 });
    const gone = JSON.parse(execFileSync(process.execPath, ['-e',
      "process.stdout.write(JSON.stringify({pid:process.pid,start_ticks:require('fs').readFileSync('/proc/self/stat','ascii').trim().split(' ')[21]}))"],
    { encoding: 'utf8' }));
    const ownerFile = path.join(lock, 'owner.json');
    fs.writeFileSync(ownerFile, JSON.stringify({ ...gone, token: 'dead-D', leaseUntil: '2099-01-01T00:00:00Z' }));
    const successor = JSON.stringify({ pid: process.pid, start_ticks: processStartTicks(process.pid),
      token: 'live-B', leaseUntil: '2099-01-01T00:00:00Z' });
    let observedDead = false, displaced = false, thirdEntered = false;
    const third = () => providerState.view('google').mutateState(state => { thirdEntered = true; state.usage.calls++; });
    const delayedFs = new Proxy(fs, {
      get(target, property) {
        if (property === 'readFileSync') return (file, ...args) => {
          const bytes = target.readFileSync(file, ...args);
          if (!observedDead && String(file).endsWith('/.keeper-ai-state.lock/owner.json')) {
            observedDead = true;
            // B acquires after A captured D but before A resumes its recovery decision.
            target.writeFileSync(ownerFile, successor);
          }
          return bytes;
        };
        if (property === 'renameSync') return (from, to) => {
          const result = target.renameSync(from, to);
          if (String(from).endsWith('/.keeper-ai-state.lock')) {
            displaced = true;
            // With the unsafe reclaimer this executes while B still owns its transaction.
            third();
          }
          return result;
        };
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });
    const delayed = createProviderState({ notesDir, fs: delayedFs, path, crypto });
    expect(() => delayed.view('openai').incrementUsageBeforeRequest())
      .toThrow(expect.objectContaining({ code: 'STATE_MUTATION_CONFLICT' }));
    expect(observedDead).toBe(true);
    expect(displaced).toBe(false);
    expect(() => third()).toThrow(expect.objectContaining({ code: 'STATE_MUTATION_CONFLICT' }));
    expect(thirdEntered).toBe(false);
    expect(fs.readFileSync(ownerFile, 'utf8')).toBe(successor);
    expect(providerState.read().usage.calls).toBe(7);
  });

  test.each([
    ['temporary-write', 'writeSync', 1],
    ['file-fsync', 'fsyncSync', 1],
    ['canonical-rename', 'renameSync', 1],
    ['canonical-directory-fsync', 'fsyncSync', 2],
    ['marker-create', 'symlinkSync', 1],
    ['marker-rename', 'renameSync', 2],
    ['marker-directory-fsync', 'fsyncSync', 3]
  ])('fault at %s preserves allowance and leaves only readable or explicitly recoverable ownership', (_label, method, cut) => {
    const oldPath = seedLegacy();
    const original = fs.readFileSync(oldPath);
    let seen = 0, tripped = false;
    const injected = new Proxy(fs, {
      get(target, property) {
        if (property === method) return (...args) => {
          const canonicalOperation = method !== 'renameSync' || /\/keeper-ai-state(?:-v2)?\.json$/.test(String(args[1]));
          if (canonicalOperation && ++seen === cut) {
            tripped = true;
            throw Object.assign(new Error('Synthetic interruption'), { code: 'EIO' });
          }
          return target[property](...args);
        };
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });
    const crashing = createProviderState({ notesDir, fs: injected, path, crypto });
    expect(() => crashing.ensure({ legacyRuntimeStopped: true })).toThrow();
    expect(tripped).toBe(true);
    if (providerState.marker()) {
      expect(providerState.read().usage.calls).toBe(7);
    } else {
      expect(fs.readFileSync(oldPath)).toEqual(original);
      if (fs.existsSync(path.join(notesDir, 'auth', providerState.V2_NAME))) {
        expect(() => providerState.read()).toThrow(expect.objectContaining({ code: 'STATE_MIGRATION_PENDING' }));
        expect(providerState.ensure({ recover: true, legacyRuntimeStopped: true }).usage.calls).toBe(7);
      } else expect(providerState.read().usage.calls).toBe(7);
    }
    expect(providerState.read().providers.google.key).toBe('legacy-google-key-synthetic');
  });

  test('v2 without exact symlink marker and forged legacy symlink fail closed', () => {
    const authDir = path.join(notesDir, 'auth');
    seedLegacy();
    providerState.ensure({ recover: true, legacyRuntimeStopped: true });
    const legacyPath = path.join(authDir, 'keeper-ai-state.json');
    const v2 = path.join(authDir, providerState.V2_NAME);
    fs.unlinkSync(legacyPath);
    expect(() => providerState.read()).toThrow(expect.objectContaining({ code: 'STATE_MIGRATION_PENDING' }));
    fs.rmSync(v2);
    fs.symlinkSync('other-state.json', path.join(authDir, 'keeper-ai-state.json'));
    expect(() => providerState.read()).toThrow(expect.objectContaining({ code: 'STATE_PATH_UNSAFE' }));
  });

  test('v2 preparation without committed marker remains detectable after a marker-write crash', () => {
    seedLegacy();
    const authDir = path.join(notesDir, 'auth');
    const proxy = new Proxy(fs, {
      get(target, property) {
        if (property === 'renameSync') return (from, to) => {
          if (String(to).endsWith('/keeper-ai-state.json')) throw Object.assign(new Error('simulated crash'), { code: 'EIO' });
          return target.renameSync(from, to);
        };
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });
    const crashState = createProviderState({ notesDir, fs: proxy, path, crypto, clock: Date.now });
    expect(() => crashState.ensure({ recover: true, legacyRuntimeStopped: true })).toThrow();
    expect(fs.existsSync(path.join(authDir, providerState.V2_NAME))).toBe(true);
    expect(fs.lstatSync(path.join(authDir, 'keeper-ai-state.json')).isFile()).toBe(true);
    expect(() => providerState.read()).toThrow(expect.objectContaining({ code: 'STATE_MIGRATION_PENDING' }));
  });
});
