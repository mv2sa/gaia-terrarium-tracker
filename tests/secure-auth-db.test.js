'use strict';

const { openSecureAuthDatabase, AUTH_DIR_MODE, AUTH_DB_FILE_MODE, AUTH_DB_BUSY_TIMEOUT_MS } = require('../lib/auth-v2/secure-auth-db');

const AUTH_DIR = '/notes/auth';
const AUTH_DB = '/notes/auth/auth.db';

const dirStat = (mode = 0o700) => ({ isSymbolicLink: () => false, isDirectory: () => true, isFile: () => false, mode: 0o40000 | mode });
const fileStat = (mode = 0o600) => ({ isSymbolicLink: () => false, isDirectory: () => false, isFile: () => true, mode: 0o100000 | mode });
const symlinkStat = () => ({ isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false, mode: 0o120777 });
const notFileStat = () => ({ isSymbolicLink: () => false, isDirectory: () => false, isFile: () => false, mode: 0o140700 });

// Per-path queue of lstat outcomes. A string 'ENOENT'/'EACCES' throws that errno; a stat object is
// returned; the final entry repeats for any further calls on that path.
function makeFs(map, { mkdir, chmod } = {}) {
  const queues = {};
  for (const key of Object.keys(map)) queues[key] = Array.isArray(map[key]) ? [...map[key]] : [map[key]];
  function next(filePath) {
    const queue = queues[filePath];
    const value = queue ? (queue.length > 1 ? queue.shift() : queue[0]) : undefined;
    if (value === undefined || value === 'ENOENT') { const err = new Error('missing'); err.code = 'ENOENT'; throw err; }
    if (value === 'EACCES') { const err = new Error('denied'); err.code = 'EACCES'; throw err; }
    return value;
  }
  return {
    lstatSync: jest.fn(next),
    mkdirSync: jest.fn(mkdir || (() => {})),
    chmodSync: jest.fn(chmod || (() => {}))
  };
}

function FakeDatabase() { this.pragma = jest.fn(() => this); }

function reject(message, cause) { throw Object.assign(new Error(message), { code: 'TEST_REJECT', cause }); }

function open(fs, { Database = FakeDatabase, busyTimeoutMs } = {}) {
  return openSecureAuthDatabase({ authDir: AUTH_DIR, authDbFile: AUTH_DB, Database, fs, reject, logger: { info: () => {} }, busyTimeoutMs });
}

describe('openSecureAuthDatabase', () => {
  test('opens an existing hardened directory and file, enforcing pragmas and exact modes', () => {
    const fs = makeFs({ [AUTH_DIR]: dirStat(0o700), [AUTH_DB]: fileStat(0o600) });
    const database = open(fs);
    expect(database).toBeInstanceOf(FakeDatabase);
    expect(AUTH_DB_BUSY_TIMEOUT_MS).toBe(5000);
    expect(database.pragma).toHaveBeenCalledWith('foreign_keys = ON');
    expect(database.pragma).toHaveBeenCalledWith(`busy_timeout = ${AUTH_DB_BUSY_TIMEOUT_MS}`);
    expect(fs.chmodSync).toHaveBeenCalledWith(AUTH_DIR, AUTH_DIR_MODE);
    expect(fs.chmodSync).toHaveBeenCalledWith(AUTH_DB, AUTH_DB_FILE_MODE);
    expect(fs.mkdirSync).not.toHaveBeenCalled();
  });

  test('creates the auth directory when absent', () => {
    const created = [];
    const fs = makeFs({ [AUTH_DIR]: ['ENOENT', 'ENOENT', dirStat(0o700)], [AUTH_DB]: fileStat(0o600) }, { mkdir: (dir, opts) => created.push([dir, opts.mode]) });
    open(fs);
    expect(created).toEqual([[AUTH_DIR, AUTH_DIR_MODE]]);
  });

  test('applies an explicit busy-timeout override', () => {
    const fs = makeFs({ [AUTH_DIR]: dirStat(0o700), [AUTH_DB]: fileStat(0o600) });
    const database = open(fs, { busyTimeoutMs: 1234 });
    expect(database.pragma).toHaveBeenCalledWith('busy_timeout = 1234');
  });

  test('rejects a symlinked auth directory', () => {
    const fs = makeFs({ [AUTH_DIR]: symlinkStat() });
    expect(() => open(fs)).toThrow(/auth directory must not be a symbolic link/);
  });

  test('rejects when the auth path exists but is not a directory', () => {
    const fs = makeFs({ [AUTH_DIR]: notFileStat() });
    expect(() => open(fs)).toThrow(/Auth path exists but is not a directory/);
  });

  test('rejects when auth directory creation fails', () => {
    const fs = makeFs({ [AUTH_DIR]: 'ENOENT' }, { mkdir: () => { throw new Error('no space'); } });
    expect(() => open(fs)).toThrow(/Auth directory creation failed/);
  });

  test('rejects when auth directory chmod fails', () => {
    const fs = makeFs({ [AUTH_DIR]: dirStat(0o700) }, { chmod: () => { throw new Error('perm'); } });
    expect(() => open(fs)).toThrow(/Auth directory chmod failed/);
  });

  test('rejects when auth directory mode is not exactly 0700', () => {
    const fs = makeFs({ [AUTH_DIR]: dirStat(0o755) });
    expect(() => open(fs)).toThrow(/Auth directory mode is 0755 but required 0700/);
  });

  test('rejects when the auth directory vanishes after the permission set', () => {
    const fs = makeFs({ [AUTH_DIR]: [dirStat(0o700), dirStat(0o700), 'ENOENT'] });
    expect(() => open(fs)).toThrow(/Auth directory is not present after permission set/);
  });

  test('rejects a symlinked auth database file', () => {
    const fs = makeFs({ [AUTH_DIR]: dirStat(0o700), [AUTH_DB]: symlinkStat() });
    expect(() => open(fs)).toThrow(/auth database file must not be a symbolic link/);
  });

  test('rejects when the database path exists but is not a regular file', () => {
    const fs = makeFs({ [AUTH_DIR]: dirStat(0o700), [AUTH_DB]: notFileStat() });
    expect(() => open(fs)).toThrow(/Auth database path exists but is not a regular file/);
  });

  test('rejects when the database is not a regular file after open', () => {
    const fs = makeFs({ [AUTH_DIR]: dirStat(0o700), [AUTH_DB]: 'ENOENT' });
    expect(() => open(fs)).toThrow(/Auth database is not a regular file after open/);
  });

  test('rejects when the database chmod fails', () => {
    const fs = makeFs({ [AUTH_DIR]: dirStat(0o700), [AUTH_DB]: fileStat(0o600) }, { chmod: (target) => { if (target === AUTH_DB) throw new Error('perm'); } });
    expect(() => open(fs)).toThrow(/Auth database chmod failed/);
  });

  test('rejects when the database mode is not exactly 0600', () => {
    const fs = makeFs({ [AUTH_DIR]: dirStat(0o700), [AUTH_DB]: fileStat(0o644) });
    expect(() => open(fs)).toThrow(/Auth database file mode is 0644 but required 0600/);
  });

  test('re-throws non-ENOENT stat errors instead of treating the path as absent', () => {
    const fs = makeFs({ [AUTH_DIR]: 'EACCES' });
    expect(() => open(fs)).toThrow(/denied/);
  });
});
