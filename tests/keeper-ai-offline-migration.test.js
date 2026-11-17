'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { createStateStore } = require('../lib/keeper-ai/state-store');
const { createProviderState } = require('../lib/keeper-ai/provider-state');
const { parseOfflineArgs, runOfflineMigration } = require('../lib/keeper-ai/offline-migration');

const CLI = path.resolve(__dirname, '../scripts/migrate-keeper-ai-state.js');
const KEY_SENTINEL = 'synthetic-private-key-sentinel';
const PATH_SENTINEL = 'private-path-sentinel';

describe('offline Keeper AI state migration CLI', () => {
  let scratch;
  let notesDir;

  beforeEach(() => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-ai-offline-migration-'));
    notesDir = path.join(scratch, 'notes');
  });
  afterEach(() => fs.rmSync(scratch, { recursive: true, force: true }));

  function seedLegacy({ calls = 5 } = {}) {
    fs.mkdirSync(notesDir, { recursive: true });
    const store = createStateStore({ notesDir });
    store.mutateState(state => {
      state.key = KEY_SENTINEL;
      state.key_revision = 'synthetic-google-revision';
      state.model = 'gemini-2.5-flash';
      state.model_name = 'Gemini Flash';
      state.catalog_key_revision = state.key_revision;
      state.catalog_models = [{ id: state.model, name: state.model_name,
        input_token_limit: 100000, output_token_limit: 8192 }];
      state.validated_key_revision = state.key_revision;
      state.validated_model = state.model;
      state.validated_model_version = 'gemini-2.5-flash-001';
      state.validated_contract = store.validationContract;
      state.enabled = true;
      state.usage.calls = calls;
      state.usage.prompt_tokens = 71;
      state.usage.output_tokens = 19;
    });
    return store;
  }
  function runCli(args) {
    return spawnSync(process.execPath, [CLI, ...args], {
      encoding: 'utf8', env: { PATH: process.env.PATH }, timeout: 5000
    });
  }
  function snapshotTree(root) {
    if (!fs.existsSync(root)) return null;
    const result = [];
    const visit = dir => {
      for (const name of fs.readdirSync(dir).sort()) {
        const target = path.join(dir, name);
        const stat = fs.lstatSync(target);
        result.push([path.relative(root, target), stat.mode & 0o777, stat.mtimeMs,
          stat.isFile() ? fs.readFileSync(target) : stat.isSymbolicLink() ? fs.readlinkSync(target) : null]);
        if (stat.isDirectory()) visit(target);
      }
    };
    visit(root);
    return result;
  }
  const stoppedApply = ['--apply', '--confirm-runtime-stopped'];

  test('CLI help and arguments are static, strict, and never infer a notes directory', () => {
    expect(parseOfflineArgs(['--help'])).toMatchObject({ help: true });
    expect(() => parseOfflineArgs([])).toThrow(expect.objectContaining({ code: 'KEEPER_AI_MIGRATION_USAGE_INVALID' }));
    expect(() => parseOfflineArgs(['--notes-dir', notesDir, '--notes-dir', notesDir]))
      .toThrow(expect.objectContaining({ code: 'KEEPER_AI_MIGRATION_USAGE_INVALID' }));
    expect(() => parseOfflineArgs(['--notes-dir', notesDir, '--apply']))
      .toThrow(expect.objectContaining({ code: 'KEEPER_AI_MIGRATION_CONFIRMATION_REQUIRED' }));
    const help = runCli(['--help']);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('Usage:');
    expect(help.stderr).toBe('');
    expect(help.stdout).not.toContain(notesDir);
  });

  test('empty-state dry-run creates no auth directory, gate, or canonical lock', () => {
    fs.mkdirSync(notesDir, { recursive: true });
    const before = snapshotTree(scratch);
    const result = runOfflineMigration({ notesDir, apply: false, recover: false, cleanupLock: false,
      confirmRuntimeStopped: false, confirmPidNamespace: false, help: false });
    expect(result).toEqual({ status: 'dry_run', migration: 'empty', canonical_lock: 'absent' });
    expect(snapshotTree(scratch)).toEqual(before);
    expect(fs.existsSync(path.join(notesDir, 'auth'))).toBe(false);
  });

  test('legacy dry-run preserves bytes, mtimes, key receipt, and allowance without leaking sentinels', () => {
    seedLegacy();
    fs.writeFileSync(path.join(notesDir, PATH_SENTINEL), 'synthetic fixture path marker');
    const before = snapshotTree(notesDir);
    const result = runCli(['--notes-dir', notesDir]);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: 'dry_run', migration: 'legacy' });
    expect(result.stdout).not.toContain(KEY_SENTINEL);
    expect(result.stdout).not.toContain(PATH_SENTINEL);
    expect(result.stderr).toBe('');
    expect(snapshotTree(notesDir)).toEqual(before);
  });

  test('apply requires confirmation and rejects without changing the legacy tree', () => {
    seedLegacy();
    const before = snapshotTree(notesDir);
    const result = runCli(['--notes-dir', notesDir, '--apply']);
    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('KEEPER_AI_MIGRATION_CONFIRMATION_REQUIRED');
    expect(result.stderr).not.toContain(KEY_SENTINEL);
    expect(snapshotTree(notesDir)).toEqual(before);
  });

  test('confirmed offline apply migrates a synthetic legacy fixture and preserves report authority and usage', () => {
    seedLegacy();
    const result = runCli(['--notes-dir', notesDir, ...stoppedApply]);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: 'applied', migration: 'committed' });
    expect(result.stdout).not.toContain(KEY_SENTINEL);
    expect(result.stderr).toBe('');
    const auth = path.join(notesDir, 'auth');
    expect(fs.readlinkSync(path.join(auth, 'keeper-ai-state.json'))).toBe('keeper-ai-state-v2.json');
    const migrated = createProviderState({ notesDir, fs, path, crypto }).read();
    expect(migrated).toMatchObject({ active_provider: 'google', enabled: true,
      usage: { calls: 5, prompt_tokens: 71, output_tokens: 19 } });
    expect(migrated.providers.google).toMatchObject({
      key: KEY_SENTINEL, validated_key_revision: 'synthetic-google-revision',
      validated_contract: createStateStore({ notesDir }).validationContract
    });
    expect(migrated.providers.openai.key).toBeNull();
    expect(fs.lstatSync(path.join(auth, 'keeper-ai-state-v2.json')).mode & 0o777).toBe(0o600);
  });

  test('committed migration is idempotent and leaves v2 bytes and mtime untouched', () => {
    seedLegacy();
    expect(runCli(['--notes-dir', notesDir, ...stoppedApply]).status).toBe(0);
    const v2 = path.join(notesDir, 'auth', 'keeper-ai-state-v2.json');
    const before = [fs.readFileSync(v2), fs.statSync(v2).mtimeMs];
    expect(runCli(['--notes-dir', notesDir, ...stoppedApply]).status).toBe(0);
    expect([fs.readFileSync(v2), fs.statSync(v2).mtimeMs]).toEqual(before);
  });

  test('prepared matching state requires --recover and recovers only under stopped-runtime attestation', () => {
    const store = seedLegacy();
    const provider = createProviderState({ notesDir, fs, path, crypto });
    const stateFile = require('../lib/keeper-ai/state-file').createStateFile({
      notesDir, fs, path, crypto, filename: provider.V2_NAME, limit: 1024 * 1024
    });
    stateFile.write(JSON.stringify(provider.read()));
    const legacyBytes = fs.readFileSync(store.stateFilePath);
    const dry = runCli(['--notes-dir', notesDir]);
    expect(dry.status).toBe(0);
    expect(JSON.parse(dry.stdout).migration).toBe('prepared');
    const refused = runCli(['--notes-dir', notesDir, ...stoppedApply]);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('KEEPER_AI_MIGRATION_RECOVERY_REQUIRED');
    expect(fs.readFileSync(store.stateFilePath)).toEqual(legacyBytes);
    const recovered = runCli(['--notes-dir', notesDir, ...stoppedApply, '--recover']);
    expect(recovered.status).toBe(0);
    expect(JSON.parse(recovered.stdout).migration).toBe('committed');
  });

  test('prepared state with changed legacy bytes refuses recovery and reveals no private content', () => {
    const store = seedLegacy();
    const provider = createProviderState({ notesDir, fs, path, crypto });
    const stateFile = require('../lib/keeper-ai/state-file').createStateFile({
      notesDir, fs, path, crypto, filename: provider.V2_NAME, limit: 1024 * 1024
    });
    stateFile.write(JSON.stringify(provider.read()));
    const old = fs.readFileSync(store.stateFilePath);
    fs.writeFileSync(store.stateFilePath, Buffer.concat([old, Buffer.from('\nchanged')]));
    const changed = fs.readFileSync(store.stateFilePath);
    const result = runCli(['--notes-dir', notesDir, ...stoppedApply, '--recover']);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('STATE_MUTATION_CONFLICT');
    expect(result.stderr).not.toContain(KEY_SENTINEL);
    expect(fs.readFileSync(store.stateFilePath)).toEqual(changed);
    expect(fs.lstatSync(store.stateFilePath).isFile()).toBe(true);
  });

  test.each([
    ['live', process.pid, () => require('../lib/fs-mutation-lock').processStartTicks(process.pid, fs)],
    ['unknown', 99999999, () => null]
  ])('canonical lock cleanup refuses %s owners without deleting lock entries', (label, pid, ticks) => {
    seedLegacy();
    const auth = path.join(notesDir, 'auth');
    fs.mkdirSync(auth, { recursive: true, mode: 0o700 });
    fs.chmodSync(auth, 0o700);
    const lock = path.join(auth, '.keeper-ai-state.lock');
    fs.mkdirSync(lock, { mode: 0o700 });
    const owner = { pid, start_ticks: ticks(), token: 'a'.repeat(48),
      createdAt: new Date().toISOString(), leaseUntil: new Date(Date.now() - 86400000).toISOString() };
    fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify(owner), { mode: 0o600 });
    const before = snapshotTree(auth);
    const result = runCli(['--notes-dir', notesDir, ...stoppedApply, '--cleanup-lock', '--confirm-pid-namespace']);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('KEEPER_AI_MIGRATION_LOCK_NOT_ABANDONED');
    expect(snapshotTree(auth)).toEqual(before);
    expect(result.stderr).not.toContain(String(pid));
  });

  test.each(['symlink', 'extra-entry', 'unsafe-owner-mode'])('canonical cleanup refuses unsafe %s lock shape', shape => {
    seedLegacy();
    const auth = path.join(notesDir, 'auth');
    fs.mkdirSync(auth, { recursive: true, mode: 0o700 });
    fs.chmodSync(auth, 0o700);
    const lock = path.join(auth, '.keeper-ai-state.lock');
    if (shape === 'symlink') {
      fs.symlinkSync(path.join(scratch, 'elsewhere'), lock);
    } else {
      fs.mkdirSync(lock, { mode: 0o700 });
      if (shape === 'extra-entry') fs.writeFileSync(path.join(lock, 'foreign'), 'retain');
      if (shape === 'extra-entry' || shape === 'unsafe-owner-mode') {
        const owner = shape === 'extra-entry' ? '{}' : JSON.stringify({ pid: 99999999, start_ticks: 'old',
          token: 'a'.repeat(48), createdAt: new Date().toISOString(), leaseUntil: new Date().toISOString() });
        const ownerPath = path.join(lock, 'owner.json');
        fs.writeFileSync(ownerPath, owner, { mode: shape === 'unsafe-owner-mode' ? 0o666 : 0o600 });
        if (shape === 'unsafe-owner-mode') fs.chmodSync(ownerPath, 0o666);
      }
    }
    const before = snapshotTree(auth);
    const result = runCli(['--notes-dir', notesDir, ...stoppedApply, '--cleanup-lock', '--confirm-pid-namespace']);
    expect(result.status).toBe(1);
    expect(snapshotTree(auth)).toEqual(before);
    expect(result.stdout).not.toContain(PATH_SENTINEL);
    expect(result.stderr).not.toContain(notesDir);
  });

  test('dead owner cleanup removes only validated owner.json and canonical lock directory', () => {
    seedLegacy();
    const auth = path.join(notesDir, 'auth');
    fs.mkdirSync(auth, { recursive: true, mode: 0o700 });
    fs.chmodSync(auth, 0o700);
    const lock = path.join(auth, '.keeper-ai-state.lock');
    fs.mkdirSync(lock, { mode: 0o700 });
    const owner = { pid: 99999999, start_ticks: 'old-process-incarnation', token: 'b'.repeat(48),
      createdAt: new Date().toISOString(), leaseUntil: new Date(Date.now() - 86400000).toISOString() };
    fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify(owner), { mode: 0o644 });
    const result = runCli(['--notes-dir', notesDir, ...stoppedApply, '--cleanup-lock', '--confirm-pid-namespace']);
    if (result.status !== 0) throw new Error(JSON.stringify({ status: result.status, stdout: result.stdout, stderr: result.stderr }));
    expect(JSON.parse(result.stdout)).toMatchObject({ status: 'applied', cleanup_lock: 'removed' });
    expect(fs.existsSync(lock)).toBe(false);
  });

  test('I/O errors are static and do not reveal paths, keys, owner data, or raw error messages', () => {
    seedLegacy();
    const badFs = new Proxy(fs, {
      get(target, name) {
        if (name === 'lstatSync') return () => { throw new Error(`${PATH_SENTINEL} ${KEY_SENTINEL}`); };
        const value = Reflect.get(target, name, target);
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });
    let caught;
    try {
      runOfflineMigration({ notesDir, apply: false, recover: false, cleanupLock: false,
        confirmRuntimeStopped: false, confirmPidNamespace: false, help: false }, { fs: badFs, path, crypto });
    } catch (error) { caught = error; }
    expect(caught).toMatchObject({ code: 'KEEPER_AI_MIGRATION_FAILED' });
    expect(caught.message).toBe('KEEPER_AI_MIGRATION_FAILED');
    expect(caught.message).not.toContain(PATH_SENTINEL);
    expect(caught.message).not.toContain(KEY_SENTINEL);
    const failed = runCli(['--notes-dir', path.join(scratch, `${PATH_SENTINEL}-${KEY_SENTINEL}`)]);
    expect(failed.status).toBe(1);
    expect(failed.stdout).toBe('');
    expect(failed.stderr).toContain('KEEPER_AI_MIGRATION_FAILED');
    expect(failed.stderr).not.toContain(PATH_SENTINEL);
    expect(failed.stderr).not.toContain(KEY_SENTINEL);
  });
});
