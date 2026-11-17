'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { createStateStore } = require('../lib/keeper-ai/state-store');
const { createProviderState } = require('../lib/keeper-ai/provider-state');
const { createKeeperStateLock } = require('../lib/keeper-ai/state-lock');
const { runOfflineMigration, parseOfflineArgs } = require('../lib/keeper-ai/offline-migration');
const { main } = require('../scripts/migrate-keeper-ai-state');

jest.setTimeout(15000);
const CLI = path.resolve(__dirname, '../scripts/migrate-keeper-ai-state.js');
const KEY = 'synthetic-key-never-print';

describe('offline migration exclusion, refusal and interruption', () => {
  let scratch, notesDir, authDir, stateFile;
  beforeEach(() => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-offline-safety-'));
    notesDir = path.join(scratch, 'notes');
    fs.mkdirSync(notesDir);
    authDir = path.join(notesDir, 'auth');
    const store = createStateStore({ notesDir });
    store.mutateState(state => {
      state.key = KEY; state.key_revision = 'synthetic-revision'; state.usage.calls = 5;
      state.daily_limit = 37; state.enabled = false;
    });
    stateFile = store.stateFilePath;
  });
  afterEach(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const options = extra => ({ notesDir, apply: true, recover: false, cleanupLock: false,
    confirmRuntimeStopped: true, confirmPidNamespace: false, help: false, ...extra });
  const cli = args => spawnSync(process.execPath, [CLI, '--notes-dir', notesDir, ...args],
    { encoding: 'utf8', timeout: 5000, env: { PATH: process.env.PATH } });
  const bytes = () => ({ data: fs.readFileSync(stateFile), mtime: fs.statSync(stateFile).mtimeMs });
  function deadLock(overrides = {}) {
    const child = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { timeout: 5000 });
    expect(child.status).toBe(0);
    const lock = path.join(authDir, '.keeper-ai-state.lock');
    fs.mkdirSync(lock, { mode: 0o700 });
    fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: child.pid,
      start_ticks: 'historical-value-not-death-authority', token: 'a'.repeat(48),
      createdAt: '2026-01-01T00:00:00Z', leaseUntil: '2099-01-01T00:00:00Z', ...overrides }), { mode: 0o600 });
    return lock;
  }
  function canonicalOwner(input) {
    const match = String(input).match(/^\/proc\/self\/fd\/(\d+)\/owner\.json$/);
    return Boolean(match && fs.readlinkSync(`/proc/self/fd/${match[1]}`) === path.join(authDir, '.keeper-ai-state.lock'));
  }

  test('second actual CLI and legacy charged writer cannot enter an owned maintenance gate', () => {
    const before = bytes();
    const lock = createKeeperStateLock({ notesDir });
    lock.withOfflineGate(() => {
      const second = cli(['--apply', '--confirm-runtime-stopped']);
      expect(second.status).toBe(1);
      expect(JSON.parse(second.stderr).code).toBe('STATE_OFFLINE_LOCKED');
      const child = spawnSync(process.execPath, ['-e', `
        const {createStateStore}=require('./lib/keeper-ai/state-store');
        try { createStateStore({notesDir:process.argv[1]}).incrementUsageBeforeRequest(); }
        catch(e) { process.stdout.write(e.code); }
      `, notesDir], { encoding: 'utf8', timeout: 5000 });
      expect(child.status).toBe(0);
      expect(child.stdout).toBe('STATE_OFFLINE_LOCKED');
      expect(bytes()).toEqual(before);
    });
    expect(bytes()).toEqual(before);
  });

  test('another CLI and modern charge refuse inside the actual canonical cleanup window', () => {
    const lock = deadLock();
    const results = [];
    const chargeResults = [];
    const instrumented = new Proxy(fs, {
      get(target, property) {
        if (property === 'unlinkSync') return file => {
          if (canonicalOwner(file)) {
            const second = cli(['--apply', '--confirm-runtime-stopped', '--cleanup-lock', '--confirm-pid-namespace']);
            results.push([second.status, JSON.parse(second.stderr).code]);
            try {
              createStateStore({ notesDir }).incrementUsageBeforeRequest();
              chargeResults.push('unexpected-success');
            } catch (error) { chargeResults.push(error.code); }
          }
          return target.unlinkSync(file);
        };
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });
    expect(runOfflineMigration(options({ cleanupLock: true, confirmPidNamespace: true }), { fs: instrumented }))
      .toMatchObject({ status: 'applied', cleanup_lock: 'removed' });
    expect(results).toEqual([[1, 'STATE_OFFLINE_LOCKED']]);
    expect(chargeResults).toEqual(['STATE_OFFLINE_LOCKED']);
    expect(fs.existsSync(lock)).toBe(false);
    expect(createProviderState({ notesDir, fs, path, crypto }).read().usage.calls).toBe(5);
  });

  test('a live PID is never abandoned because its recorded incarnation differs or its lease expired', () => {
    const lock = deadLock({ pid: process.pid, start_ticks: 'deliberately-wrong',
      leaseUntil: '2000-01-01T00:00:00Z' });
    const owner = fs.readFileSync(path.join(lock, 'owner.json'));
    const result = cli(['--apply', '--confirm-runtime-stopped', '--cleanup-lock', '--confirm-pid-namespace']);
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stderr).code).toBe('KEEPER_AI_MIGRATION_LOCK_NOT_ABANDONED');
    expect(fs.readFileSync(path.join(lock, 'owner.json'))).toEqual(owner);
    expect(createStateStore({ notesDir }).readState().usage.calls).toBe(5);
  });

  test.each(['EPERM', 'EIO'])('uncertain PID inspection (%s) does not authorize deletion', code => {
    const lock = deadLock();
    const before = bytes();
    expect(() => runOfflineMigration(options({ cleanupLock: true, confirmPidNamespace: true }), {
      process: { kill() { throw Object.assign(new Error(`private ${KEY}`), { code }); } }
    })).toThrow(expect.objectContaining({ code: 'KEEPER_AI_MIGRATION_LOCK_NOT_ABANDONED' }));
    expect(fs.existsSync(path.join(lock, 'owner.json'))).toBe(true);
    expect(bytes()).toEqual(before);
  });

  test('a directory permission change during abandonment inspection refuses before deleting owner metadata', () => {
    const lock = deadLock(), before = bytes();
    const owner = fs.readFileSync(path.join(lock, 'owner.json'));
    let inspections = 0;
    expect(() => runOfflineMigration(options({ cleanupLock: true, confirmPidNamespace: true }), {
      process: { kill() {
        if (++inspections === 1) fs.chmodSync(lock, 0o755);
        throw Object.assign(new Error('Synthetic dead process'), { code: 'ESRCH' });
      } }
    })).toThrow(expect.objectContaining({ code: 'KEEPER_AI_MIGRATION_LOCK_NOT_ABANDONED' }));
    expect(fs.statSync(lock).mode & 0o777).toBe(0o755);
    expect(fs.readFileSync(path.join(lock, 'owner.json'))).toEqual(owner);
    expect(bytes()).toEqual(before);
  });

  test('changed auth-directory privacy refuses destructive cleanup and retains the maintenance gate', () => {
    const lock = deadLock(), before = bytes();
    const owner = fs.readFileSync(path.join(lock, 'owner.json'));
    expect(() => runOfflineMigration(options({ cleanupLock: true, confirmPidNamespace: true }), {
      process: { kill() {
        fs.chmodSync(authDir, 0o755);
        throw Object.assign(new Error('Synthetic dead process'), { code: 'ESRCH' });
      } }
    })).toThrow(expect.objectContaining({ code: 'STATE_PATH_UNSAFE' }));
    expect(fs.readFileSync(path.join(lock, 'owner.json'))).toEqual(owner);
    expect(bytes()).toEqual(before);
    expect(fs.existsSync(path.join(authDir, '.keeper-ai-offline.lock'))).toBe(true);
  });

  test('cleanup needs the separate namespace attestation before any maintenance entry is created', () => {
    deadLock();
    const before = bytes();
    const names = fs.readdirSync(authDir).sort();
    const result = cli(['--apply', '--confirm-runtime-stopped', '--cleanup-lock']);
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stderr).code).toBe('KEEPER_AI_MIGRATION_NAMESPACE_REQUIRED');
    expect(fs.readdirSync(authDir).sort()).toEqual(names);
    expect(bytes()).toEqual(before);
  });

  test('default dry-run publicly reports its advisory lock condition without changing the tree', () => {
    const lock = deadLock();
    const before = bytes(), owner = fs.readFileSync(path.join(lock, 'owner.json'));
    const response = cli([]);
    expect(response.status).toBe(0);
    expect(JSON.parse(response.stdout)).toMatchObject({ status: 'dry_run', migration: 'legacy', canonical_lock: 'dead' });
    expect(response.stdout).not.toContain(KEY);
    expect(bytes()).toEqual(before);
    expect(fs.readFileSync(path.join(lock, 'owner.json'))).toEqual(owner);
  });

  test.each(['owner-symlink', 'owner-hardlink', 'oversized-owner', 'ownerless'])('unsafe %s is retained', shape => {
    const lock = deadLock();
    const owner = path.join(lock, 'owner.json');
    const original = fs.readFileSync(owner);
    fs.unlinkSync(owner);
    const external = path.join(scratch, 'foreign-owner');
    fs.writeFileSync(external, original, { mode: 0o600 });
    if (shape === 'owner-symlink') fs.symlinkSync(external, owner);
    else if (shape === 'owner-hardlink') fs.linkSync(external, owner);
    else if (shape === 'oversized-owner') fs.writeFileSync(owner, 'x'.repeat(4097), { mode: 0o600 });
    const before = bytes(), entries = fs.readdirSync(lock);
    const result = cli(['--apply', '--confirm-runtime-stopped', '--cleanup-lock', '--confirm-pid-namespace']);
    expect(result.status).toBe(1);
    expect(fs.readdirSync(lock)).toEqual(entries);
    expect(fs.readFileSync(external)).toEqual(original);
    expect(bytes()).toEqual(before);
  });

  test.each(['unlink', 'rmdir'])('cleanup %s failure preserves state and never reports migration success', operation => {
    const lock = deadLock(), before = bytes();
    const injected = new Proxy(fs, {
      get(target, property) {
        if (property === (operation === 'unlink' ? 'unlinkSync' : 'rmdirSync')) return file => {
          if ((operation === 'unlink' && canonicalOwner(file)) ||
              (operation === 'rmdir' && String(file).endsWith('/.keeper-ai-state.lock'))) {
            throw Object.assign(new Error(`private ${KEY}`), { code: 'EIO' });
          }
          return target[property](file);
        };
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });
    expect(() => runOfflineMigration(options({ cleanupLock: true, confirmPidNamespace: true }), { fs: injected }))
      .toThrow(expect.objectContaining({ code: 'KEEPER_AI_MIGRATION_FAILED', message: 'KEEPER_AI_MIGRATION_FAILED' }));
    expect(bytes()).toEqual(before);
    expect(fs.lstatSync(lock).isDirectory()).toBe(true);
    expect(fs.readdirSync(lock)).toEqual(operation === 'unlink' ? ['owner.json'] : []);
  });

  test('release failure after commit is a static failure, retains the gate and never rolls back keys or allowance', async () => {
    const logger = { log: jest.fn(), error: jest.fn() };
    const injected = new Proxy(fs, {
      get(target, property) {
        if (property === 'unlinkSync') return file => {
          const match = String(file).match(/^\/proc\/self\/fd\/(\d+)\/owner\.json$/);
          if (match && fs.readlinkSync(`/proc/self/fd/${match[1]}`).endsWith('/.keeper-ai-offline.lock')) {
            throw Object.assign(new Error(`private ${KEY}`), { code: 'EIO' });
          }
          return target.unlinkSync(file);
        };
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });
    const status = await main({ argv: ['--notes-dir', notesDir, '--apply', '--confirm-runtime-stopped'],
      dependencies: { fs: injected }, logger });
    expect(status).toBe(1);
    expect(logger.log).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith('{"status":"error","code":"KEEPER_AI_MIGRATION_FAILED"}');
    const committed = createProviderState({ notesDir, fs, path, crypto });
    expect(committed.inspectMigration()).toEqual({ state: 'committed' });
    expect(committed.read()).toMatchObject({ enabled: false, daily_limit: 37, usage: { calls: 5 } });
    expect(committed.read().providers.google.key).toBe(KEY);
    expect(fs.existsSync(path.join(authDir, '.keeper-ai-offline.lock'))).toBe(true);
  });

  test.each(['legacy', 'v2', 'missing-v2'])('invalid %s state never triggers reset, restore or credential deletion', kind => {
    if (kind !== 'legacy') runOfflineMigration(options());
    const target = kind === 'legacy' ? stateFile : path.join(authDir, 'keeper-ai-state-v2.json');
    if (kind === 'missing-v2') fs.unlinkSync(target);
    else fs.writeFileSync(target, `private-invalid-${KEY}`);
    const before = kind === 'missing-v2' ? null : fs.readFileSync(target);
    const response = cli(['--apply', '--confirm-runtime-stopped', '--recover']);
    expect(response.status).toBe(1);
    expect(JSON.parse(response.stderr).code).toBe('STATE_CORRUPT');
    expect(response.stderr).not.toContain(KEY);
    if (kind === 'missing-v2') expect(fs.existsSync(target)).toBe(false);
    else expect(fs.readFileSync(target)).toEqual(before);
  });

  test('already committed two-provider state remains byte-identical, disabled and allowance-preserving', () => {
    runOfflineMigration(options());
    const provider = createProviderState({ notesDir, fs, path, crypto });
    provider.view('openai').mutateState(state => { state.key = 'synthetic-openai'; state.key_revision = 'openai-rev'; });
    provider.select('openai');
    const file = path.join(authDir, provider.V2_NAME);
    const before = [fs.readFileSync(file), fs.statSync(file).mtimeMs];
    expect(runOfflineMigration(options())).toMatchObject({ status: 'applied', active_provider: 'openai' });
    expect([fs.readFileSync(file), fs.statSync(file).mtimeMs]).toEqual(before);
    expect(provider.read()).toMatchObject({ enabled: false, daily_limit: 37, usage: { calls: 5 },
      providers: { google: { key: KEY }, openai: { key: 'synthetic-openai' } } });
  });

  test.each([[], ['--notes-dir', 'relative'], ['--unknown'], ['--notes-dir', null]].map(argv => ({ argv })))('invalid argv %# refuses safely', ({ argv }) => {
    const before = bytes();
    expect(() => parseOfflineArgs(argv)).toThrow(expect.objectContaining({ code: 'KEEPER_AI_MIGRATION_USAGE_INVALID' }));
    expect(bytes()).toEqual(before);
  });
});
