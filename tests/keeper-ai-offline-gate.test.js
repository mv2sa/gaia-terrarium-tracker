'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { createStateStore } = require('../lib/keeper-ai/state-store');
const { createKeeperStateLock } = require('../lib/keeper-ai/state-lock');
const { createProviderState } = require('../lib/keeper-ai/provider-state');

describe('Keeper AI offline gate', () => {
  let root;
  let notesDir;
  let authDir;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-ai-offline-gate-'));
    notesDir = path.join(root, 'notes');
    authDir = path.join(notesDir, 'auth');
    fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(authDir, 0o700);
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  function snapshot() {
    const file = path.join(authDir, 'keeper-ai-state.json');
    return { bytes: fs.readFileSync(file), mtime: fs.statSync(file).mtimeMs };
  }

  test('all legacy write surfaces refuse under the offline gate without changing state or charging usage', () => {
    const store = createStateStore({ notesDir });
    store.writeState(store.readState());
    const before = snapshot();
    const lock = createKeeperStateLock({ notesDir, fs, path, crypto });
    lock.withOfflineGate(() => {
      const attempts = [
        () => store.writeState(store.readState()),
        () => store.mutateState(state => { state.enabled = true; }),
        () => store.incrementUsageBeforeRequest(),
        () => store.recordUsageTokens({ prompt_tokens: 17 })
      ];
      for (const attempt of attempts) {
        expect(attempt).toThrow(expect.objectContaining({ code: 'STATE_OFFLINE_LOCKED' }));
      }
      expect(snapshot()).toEqual(before);
    });
    expect(snapshot()).toEqual(before);
  });

  test('all canonical v2 write surfaces refuse under the offline gate without changing state or charging usage', () => {
    const legacy = createStateStore({ notesDir });
    legacy.writeState(legacy.readState());
    const provider = createProviderState({ notesDir, fs, path, crypto });
    provider.ensure({ recover: true, legacyRuntimeStopped: true });
    const stateFile = path.join(authDir, provider.V2_NAME);
    const before = { bytes: fs.readFileSync(stateFile), mtime: fs.statSync(stateFile).mtimeMs };
    const lock = createKeeperStateLock({ notesDir, fs, path, crypto });
    lock.withOfflineGate(() => {
      const view = provider.view('google');
      const attempts = [
        () => view.writeState(view.readState()),
        () => view.mutateState(state => { state.enabled = true; }),
        () => view.incrementUsageBeforeRequest(),
        () => view.recordUsageTokens({ prompt_tokens: 17 })
      ];
      for (const attempt of attempts) {
        expect(attempt).toThrow(expect.objectContaining({ code: 'STATE_OFFLINE_LOCKED' }));
      }
      expect({ bytes: fs.readFileSync(stateFile), mtime: fs.statSync(stateFile).mtimeMs }).toEqual(before);
    });
  });

  test('offline gate is process-wide and online transactions cannot enter from a child process', () => {
    const lock = createKeeperStateLock({ notesDir, fs, path, crypto });
    const child = `
      const fs=require('fs'), path=require('path'), crypto=require('crypto');
      const {createKeeperStateLock}=require('./lib/keeper-ai/state-lock');
      const lock=createKeeperStateLock({notesDir:process.argv[1],fs,path,crypto});
      try { lock.withOnlineTransaction(()=>process.stdout.write('entered')); }
      catch (e) { process.stdout.write(e.code || 'error'); }
    `;
    lock.withOfflineGate(() => {
      const result = spawnSync(process.execPath, ['-e', child, notesDir], {
        cwd: path.resolve(__dirname, '..'), encoding: 'utf8', timeout: 5000
      });
      expect(result.status).toBe(0);
      expect(result.stdout).toBe('STATE_OFFLINE_LOCKED');
    });
  });

  test.each(['live', 'dead', 'ownerless'])('a child process cannot acquire an offline gate held by a %s owner', kind => {
    const gate = path.join(authDir, '.keeper-ai-offline.lock');
    fs.mkdirSync(gate, { mode: 0o700 });
    if (kind === 'live') {
      fs.writeFileSync(path.join(gate, 'owner.json'), JSON.stringify({
        version: 1, pid: process.pid, token: 'synthetic-live-owner'
      }), { mode: 0o600 });
    } else if (kind === 'dead') {
      fs.writeFileSync(path.join(gate, 'owner.json'), JSON.stringify({
        version: 1, pid: 2147483647, token: 'synthetic-dead-owner'
      }), { mode: 0o600 });
    }
    const child = `
      const fs=require('fs'), path=require('path'), crypto=require('crypto');
      const {createKeeperStateLock}=require('./lib/keeper-ai/state-lock');
      const lock=createKeeperStateLock({notesDir:process.argv[1],fs,path,crypto});
      try { lock.withOfflineGate(()=>{}); process.stdout.write('entered'); }
      catch (e) { process.stdout.write(e.code || 'error'); }
    `;
    const result = spawnSync(process.execPath, ['-e', child, notesDir], {
      cwd: path.resolve(__dirname, '..'), encoding: 'utf8', timeout: 5000
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('STATE_OFFLINE_LOCKED');
  });

  test('authorized migration works while gate is held, while a new root without capability is refused', () => {
    const store = createStateStore({ notesDir });
    store.mutateState(state => {
      state.key = 'synthetic-legacy-key';
      state.key_revision = 'legacy-revision';
    });
    const rootState = createProviderState({ notesDir, fs, path, crypto });
    const otherRoot = createProviderState({ notesDir, fs, path, crypto });
    const lock = createKeeperStateLock({ notesDir, fs, path, crypto });
    lock.withOfflineGate(capability => {
      expect(() => otherRoot.ensure({ recover: true, legacyRuntimeStopped: true }))
        .toThrow(expect.objectContaining({ code: 'STATE_OFFLINE_LOCKED' }));
      const authorized = createProviderState({
        notesDir, fs, path, crypto, offlineCapability: capability
      });
      expect(authorized.ensure({ recover: true, legacyRuntimeStopped: true }).providers.google.key)
        .toBe('synthetic-legacy-key');
    });
    expect(rootState.inspectMigration()).toBeDefined();
  });

  test('forged, expired, and tampered capabilities do not authorize work or remove a foreign gate', () => {
    const lock = createKeeperStateLock({ notesDir, fs, path, crypto });
    expect(() => lock.withOfflineAuthority({}, () => {}))
      .toThrow(expect.objectContaining({ code: 'STATE_OFFLINE_LOCKED' }));
    let capability;
    lock.withOfflineGate(cap => { capability = cap; });
    expect(() => lock.withOfflineAuthority(capability, () => {}))
      .toThrow(expect.objectContaining({ code: 'STATE_OFFLINE_LOCKED' }));

    const gate = path.join(authDir, '.keeper-ai-offline.lock');
    fs.mkdirSync(gate, { mode: 0o700 });
    fs.writeFileSync(path.join(gate, 'owner.json'), '{"token":"foreign"}', { mode: 0o600 });
    const foreignBytes = fs.readFileSync(path.join(gate, 'owner.json'));
    expect(() => lock.withOfflineGate(() => {}))
      .toThrow(expect.objectContaining({ code: 'STATE_OFFLINE_LOCKED' }));
    expect(fs.readFileSync(path.join(gate, 'owner.json'))).toEqual(foreignBytes);
  });

  test('owned gate token edits and replacement inodes are rejected and left untouched', () => {
    const lock = createKeeperStateLock({ notesDir, fs, path, crypto });
    expect(() => lock.withOfflineGate(capability => {
      const gate = path.join(authDir, '.keeper-ai-offline.lock');
      const owner = path.join(gate, 'owner.json');
      const original = fs.readFileSync(owner);
      fs.writeFileSync(owner, JSON.stringify({ version: 1, pid: process.pid, token: 'tampered' }));
      const tampered = fs.readFileSync(owner);
      expect(() => lock.withOfflineAuthority(capability, () => {}))
        .toThrow(expect.objectContaining({ code: 'STATE_PATH_UNSAFE' }));
      expect(fs.readFileSync(owner)).toEqual(tampered);
      fs.writeFileSync(owner, original);

      const displaced = path.join(authDir, '.keeper-ai-offline.displaced');
      fs.renameSync(gate, displaced);
      fs.mkdirSync(gate, { mode: 0o700 });
      fs.writeFileSync(path.join(gate, 'owner.json'), '{"token":"foreign"}', { mode: 0o600 });
      expect(() => lock.withOfflineAuthority(capability, () => {}))
        .toThrow(expect.objectContaining({ code: 'STATE_PATH_UNSAFE' }));
      expect(fs.readFileSync(path.join(gate, 'owner.json'), 'utf8')).toBe('{"token":"foreign"}');
      expect(fs.existsSync(path.join(displaced, 'owner.json'))).toBe(true);
    })).toThrow(expect.objectContaining({ code: 'STATE_PATH_UNSAFE' }));
  });

  test.each(['symlink', 'hardlink', 'wrong-mode'])('unsafe gate owner entry (%s) is refused without cleanup', kind => {
    const gate = path.join(authDir, '.keeper-ai-offline.lock');
    fs.mkdirSync(gate, { mode: 0o700 });
    const external = path.join(root, 'external-owner');
    fs.writeFileSync(external, '{"version":1}', { mode: 0o600 });
    if (kind === 'symlink') fs.symlinkSync(external, path.join(gate, 'owner.json'));
    else if (kind === 'hardlink') fs.linkSync(external, path.join(gate, 'owner.json'));
    else {
      fs.writeFileSync(path.join(gate, 'owner.json'), '{"version":1}', { mode: 0o644 });
      fs.chmodSync(path.join(gate, 'owner.json'), 0o644);
    }
    const ownerBefore = fs.lstatSync(path.join(gate, 'owner.json'));
    const lock = createKeeperStateLock({ notesDir, fs, path, crypto });
    expect(() => lock.withOfflineGate(() => {}))
      .toThrow(expect.objectContaining({ code: 'STATE_OFFLINE_LOCKED' }));
    expect(fs.lstatSync(path.join(gate, 'owner.json')).ino).toBe(ownerBefore.ino);
    expect(fs.existsSync(external)).toBe(true);
  });

  test('asynchronous offline callback retains the gate until its promise settles', async () => {
    const lock = createKeeperStateLock({ notesDir, fs, path, crypto });
    let finish;
    const pending = lock.withOfflineGate(() => new Promise(resolve => { finish = resolve; }));
    expect(() => lock.withOnlineTransaction(() => {}))
      .toThrow(expect.objectContaining({ code: 'STATE_OFFLINE_LOCKED' }));
    finish('complete');
    await expect(pending).resolves.toBe('complete');
    expect(() => lock.withOnlineTransaction(() => 'online')).not.toThrow();
  });

  test.each([
    ['mkdir-after-create', 'mkdirSync'],
    ['owner-write', 'writeSync'],
    ['gate-fsync', 'fsyncSync']
  ])('offline gate acquisition failure at %s retains only the gate it created', (_label, method) => {
    const statePath = path.join(authDir, 'sentinel-state');
    fs.writeFileSync(statePath, 'preserve-state');
    const before = fs.readFileSync(statePath);
    let tripped = false;
    const injectedFs = new Proxy(fs, {
      get(target, property) {
        if (property === method) return (...args) => {
          const result = target[property](...args);
          const matches = method !== 'mkdirSync' ||
            String(args[0]).endsWith('.keeper-ai-offline.lock');
          if (!tripped && matches) {
            tripped = true;
            throw Object.assign(new Error('synthetic injected fault'), { code: 'EIO' });
          }
          return result;
        };
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });
    const lock = createKeeperStateLock({ notesDir, fs: injectedFs, path, crypto });
    expect(() => lock.withOfflineGate(() => {})).toThrow();
    expect(tripped).toBe(true);
    const gate = path.join(authDir, '.keeper-ai-offline.lock');
    expect(fs.lstatSync(gate).isDirectory()).toBe(true);
    expect(fs.readdirSync(gate).every(name => name === 'owner.json')).toBe(true);
    expect(fs.readFileSync(statePath)).toEqual(before);
    expect(fs.readdirSync(authDir).sort()).toEqual(['.keeper-ai-offline.lock', 'sentinel-state']);
  });

  test('release failure preserves state and leaves its incomplete gate for manual review', () => {
    const statePath = path.join(authDir, 'sentinel-state');
    fs.writeFileSync(statePath, 'preserve-state');
    const before = fs.readFileSync(statePath);
    let syncCount = 0;
    const injectedFs = new Proxy(fs, {
      get(target, property) {
        if (property === 'fsyncSync') return descriptor => {
          syncCount++;
          if (syncCount === 4) throw Object.assign(new Error('release fsync fault'), { code: 'EIO' });
          return target.fsyncSync(descriptor);
        };
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });
    const lock = createKeeperStateLock({ notesDir, fs: injectedFs, path, crypto });
    expect(() => lock.withOfflineGate(() => {})).toThrow();
    expect(fs.readFileSync(statePath)).toEqual(before);
    const gate = path.join(authDir, '.keeper-ai-offline.lock');
    expect(fs.lstatSync(gate).isDirectory()).toBe(true);
    expect(fs.readdirSync(gate)).toEqual([]);
    expect(fs.readdirSync(authDir).sort()).toEqual(['.keeper-ai-offline.lock', 'sentinel-state']);
  });

  test('a gate appearing after initial online admission is caught before the state commit', () => {
    const initial = createStateStore({ notesDir });
    initial.writeState(initial.readState());
    const before = snapshot();
    let injected = false;
    const racedFs = new Proxy(fs, {
      get(target, property) {
        if (property === 'mkdirSync') return (targetPath, options) => {
          const result = target.mkdirSync(targetPath, options);
          if (!injected && String(targetPath).endsWith('.keeper-ai-state.lock')) {
            injected = true;
            const gate = path.join(authDir, '.keeper-ai-offline.lock');
            target.mkdirSync(gate, { mode: 0o700 });
            target.writeFileSync(path.join(gate, 'owner.json'), '{"token":"foreign"}', { mode: 0o600 });
          }
          return result;
        };
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });
    const raced = createStateStore({ notesDir, fs: racedFs });
    expect(() => raced.mutateState(state => { state.enabled = true; }))
      .toThrow(expect.objectContaining({ code: 'STATE_OFFLINE_LOCKED' }));
    expect(injected).toBe(true);
    expect(snapshot()).toEqual(before);
  });
});
