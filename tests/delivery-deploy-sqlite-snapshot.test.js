'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { beginCommonSnapshot } = require('../scripts/delivery/deploy-sqlite-snapshot');

const roots = [];
const databases = [];
const tempRoot = '/tmp';
const tempPrefix = path.join(tempRoot, 'evergreen-sqlite-probe-');
const tempOs = { tmpdir: () => tempRoot };
afterEach(() => {
  databases.splice(0).forEach(database => { if (database.open) database.close(); });
  roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true }));
});

function track(database) { databases.push(database); return database; }

function makeRoot({ auth = true, authority = true, authorityWal = false } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-deploy-snapshot-'));
  roots.push(base); fs.chmodSync(base, 0o700);
  const notesDir = path.join(base, 'notes'), authDir = path.join(notesDir, 'auth'), authorityDir = path.join(base, 'authority');
  fs.mkdirSync(notesDir, { mode: 0o700 }); fs.mkdirSync(authorityDir, { mode: 0o700 });
  if (auth) fs.mkdirSync(authDir, { mode: 0o700 });
  const authDb = path.join(authDir, 'auth.db'), sensorAuthorityDb = path.join(authorityDir, 'sensor-authority.db');
  const createDb = (file, wal = false) => {
    const db = track(new Database(file));
    db.exec('CREATE TABLE proof_rows(id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
    if (wal) {
      db.pragma('journal_mode = WAL');
      db.pragma('wal_checkpoint(TRUNCATE)');
      const insert = db.prepare('INSERT INTO proof_rows(value) VALUES (?)');
      db.transaction(() => { for (let index = 0; index < 96; index++) insert.run(`${index}:${'x'.repeat(900)}`); })();
    } else db.prepare('INSERT INTO proof_rows(value) VALUES (?)').run('stable');
    return db;
  };
  if (auth) createDb(authDb).close();
  const writer = authority ? createDb(sensorAuthorityDb, authorityWal) : null;
  return { base, notesDir, authDir, authDb, authorityDir, sensorAuthorityDb, writer,
    config: { notesDir, sensorAuthorityDb, authorityState: 'enabled' }, createDb };
}

function copyGroup(snapshot, source, walPresent) {
  const directory = snapshot.fsImpl.mkdtempSync(tempPrefix);
  const destination = path.join(directory, 'authority.db');
  snapshot.fsImpl.copyFileSync(source, destination);
  if (walPresent) snapshot.fsImpl.copyFileSync(`${source}-wal`, `${destination}-wal`);
  return destination;
}

function runCopies(value, { hooks, mutateFiles = [] } = {}) {
  let snapshot;
  try {
    snapshot = beginCommonSnapshot({ config: value.config, osImpl: tempOs, hooks, limits: { chunkBytes: 512, maxElapsedMs: 10000 } });
    if (mutateFiles.includes('auth')) copyGroup(snapshot, value.authDb, fs.existsSync(`${value.authDb}-wal`));
    if (mutateFiles.includes('authority')) copyGroup(snapshot, value.sensorAuthorityDb, fs.existsSync(`${value.sensorAuthorityDb}-wal`));
    snapshot.finish();
  } finally { if (snapshot) snapshot.close(); }
}

function liveRecord(file) {
  let stat;
  try { stat = fs.lstatSync(file, { bigint: true }); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  return {
    bytes: fs.readFileSync(file), dev: stat.dev, ino: stat.ino, size: stat.size, mtimeNs: stat.mtimeNs,
    ctimeNs: stat.ctimeNs, mode: stat.mode, uid: stat.uid, gid: stat.gid, nlink: stat.nlink
  };
}

function fileMetadata(file) {
  const stat = fs.lstatSync(file, { bigint: true });
  return { dev: stat.dev, ino: stat.ino, size: stat.size, mtimeNs: stat.mtimeNs, ctimeNs: stat.ctimeNs,
    mode: stat.mode, uid: stat.uid, gid: stat.gid, nlink: stat.nlink };
}

function hashFile(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  const hash = crypto.createHash('sha256'), buffer = Buffer.alloc(64 * 1024);
  try {
    for (let position = 0;;) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, position);
      if (!read) break;
      hash.update(buffer.subarray(0, read)); position += read;
    }
    return hash.digest('hex');
  } finally { fs.closeSync(fd); }
}

function liveInputs(value) {
  return [value.authDb, `${value.authDb}-wal`, `${value.authDb}-shm`, `${value.authDb}-journal`,
    value.sensorAuthorityDb, `${value.sensorAuthorityDb}-wal`, `${value.sensorAuthorityDb}-shm`,
    `${value.sensorAuthorityDb}-journal`].map(file => [file, liveRecord(file)]);
}

function mutateAtCopy(value, mutation) {
  let fired = false;
  const hooks = {
    onCopyChunk({ source, kind }) {
      if (fired || !mutation.matches(source, kind)) return;
      fired = true;
      mutation.apply();
    }
  };
  expect(() => runCopies(value, { hooks, mutateFiles: mutation.copyGroups || ['auth', 'authority'] })).toThrow();
  expect(fired).toBe(true);
}

test('clean DELETE-journal snapshots pass; orphan WAL, rollback journals, symlinks, and non-files refuse', () => {
  const clean = makeRoot({ authorityWal: false });
  try { runCopies(clean, { mutateFiles: ['auth', 'authority'] }); }
  finally { clean.writer?.close(); }

  const orphan = makeRoot({ auth: false, authority: false });
  fs.writeFileSync(`${orphan.sensorAuthorityDb}-wal`, Buffer.from('orphan'), { mode: 0o600 });
  expect(() => runCopies(orphan, { mutateFiles: [] })).toThrow();

  const journal = makeRoot({ auth: false });
  journal.writer.exec('BEGIN EXCLUSIVE');
  journal.writer.prepare('INSERT INTO proof_rows(value) VALUES (?)').run('uncommitted rollback-journal row');
  expect(fs.existsSync(`${journal.sensorAuthorityDb}-journal`)).toBe(true);
  expect(() => runCopies(journal, { mutateFiles: [] })).toThrow();
  journal.writer.exec('ROLLBACK'); journal.writer.close();

  const linked = makeRoot({ auth: false });
  const original = `${linked.sensorAuthorityDb}.original`;
  fs.renameSync(linked.sensorAuthorityDb, original);
  fs.symlinkSync(original, linked.sensorAuthorityDb);
  expect(() => runCopies(linked, { mutateFiles: [] })).toThrow();

  const typed = makeRoot({ auth: false });
  fs.unlinkSync(typed.sensorAuthorityDb); fs.mkdirSync(typed.sensorAuthorityDb, { mode: 0o700 });
  expect(() => runCopies(typed, { mutateFiles: [] })).toThrow();
});

test('read-only copy reconstructs private SHM from live main plus WAL and reads only committed rows', () => {
  const value = makeRoot({ auth: false, authorityWal: true });
  const liveMainBefore = fs.readFileSync(value.sensorAuthorityDb);
  const mainBeforeCommit = Buffer.from(liveMainBefore);
  const walBefore = fs.readFileSync(`${value.sensorAuthorityDb}-wal`);
  const insert = value.writer.prepare('INSERT INTO proof_rows(value) VALUES (?)');
  insert.run('committed-after-main-checkpoint');
  expect(fs.readFileSync(value.sensorAuthorityDb)).toEqual(mainBeforeCommit);
  expect(fs.readFileSync(`${value.sensorAuthorityDb}-wal`).length).toBeGreaterThan(walBefore.length);

  value.writer.pragma('cache_size = 1');
  value.writer.pragma('cache_spill = ON');
  const mainBeforeUncommitted = fs.readFileSync(value.sensorAuthorityDb);
  const walBeforeUncommitted = fs.readFileSync(`${value.sensorAuthorityDb}-wal`);
  value.writer.exec('BEGIN IMMEDIATE');
  for (let index = 0; index < 600; index++) insert.run(`uncommitted-tail-${index}:${'y'.repeat(900)}`);
  expect(fs.readFileSync(value.sensorAuthorityDb)).toEqual(mainBeforeUncommitted);
  expect(fs.readFileSync(`${value.sensorAuthorityDb}-wal`).length).toBeGreaterThan(walBeforeUncommitted.length);
  expect(value.writer.inTransaction).toBe(true);
  const before = liveInputs(value);
  expect(before.find(([file]) => file === `${value.sensorAuthorityDb}-shm`)[1]).not.toBeNull();
  let snapshot, reader;
  try {
    snapshot = beginCommonSnapshot({ config: value.config, osImpl: tempOs });
    expect(snapshot.fsImpl.lstatSync(`${value.sensorAuthorityDb}-shm`)).toBeNull();
    const copy = copyGroup(snapshot, value.sensorAuthorityDb, true);
    expect(fs.existsSync(`${copy}-shm`)).toBe(false);
    reader = track(new Database(copy, { readonly: true, fileMustExist: true }));
    const values = reader.prepare('SELECT value FROM proof_rows ORDER BY id').all().map(row => row.value);
    expect(values).toContain('committed-after-main-checkpoint');
    expect(values.some(value => value.startsWith('uncommitted-tail-'))).toBe(false);
    expect(values).toHaveLength(97);
    expect(fs.existsSync(`${copy}-shm`)).toBe(true);
    expect(reader.pragma('quick_check', { simple: true })).toBe('ok');
    reader.close(); reader = null;
    snapshot.finish();
    expect(liveInputs(value)).toEqual(before);
  } finally {
    reader?.close();
    snapshot?.close();
    value.writer.exec('ROLLBACK');
    value.writer.close();
  }
});

test('a committed live write after the last physical copy does not invalidate its sealed private snapshot', () => {
  const value = makeRoot({ auth: false, authorityWal: true });
  let snapshot, reader;
  try {
    snapshot = beginCommonSnapshot({ config: value.config, osImpl: tempOs });
    const rowsBeforeCopy = value.writer.prepare('SELECT COUNT(*) AS count FROM proof_rows').get().count;
    const copy = copyGroup(snapshot, value.sensorAuthorityDb, true);
    value.writer.prepare('INSERT INTO proof_rows(value) VALUES (?)').run('post-copy-commit');
    reader = track(new Database(copy, { readonly: true, fileMustExist: true }));
    expect(reader.prepare('SELECT COUNT(*) AS count FROM proof_rows').get().count).toBe(rowsBeforeCopy);
    expect(reader.prepare('SELECT value FROM proof_rows WHERE value = ?').get('post-copy-commit')).toBeUndefined();
    expect(reader.pragma('quick_check', { simple: true })).toBe('ok');
    expect(reader.pragma('foreign_key_check')).toEqual([]);
    reader.close(); reader = null;
    expect(() => snapshot.finish()).not.toThrow();
  } finally {
    reader?.close();
    snapshot?.close();
    value.writer?.close();
  }
});

test('a write to an already copied auth database refuses while the authority group is still pending', () => {
  const value = makeRoot({ auth: true, authorityWal: false });
  let snapshot, authWriter;
  try {
    snapshot = beginCommonSnapshot({ config: value.config, osImpl: tempOs });
    copyGroup(snapshot, value.authDb, false);
    authWriter = track(new Database(value.authDb));
    authWriter.prepare('INSERT INTO proof_rows(value) VALUES (?)').run('auth-changed-before-seal');
    authWriter.close(); authWriter = null;
    const directory = snapshot.fsImpl.mkdtempSync(tempPrefix);
    expect(() => snapshot.fsImpl.copyFileSync(value.sensorAuthorityDb, path.join(directory, 'authority.db'))).toThrow();
  } finally {
    authWriter?.close();
    snapshot?.close();
    value.writer?.close();
  }
});

test('a native WAL commit during acquisition refuses with fixed seal diagnostics', () => {
  const value = makeRoot({ auth: false, authorityWal: true });
  let snapshot, mutated = false, failure;
  try {
    snapshot = beginCommonSnapshot({ config: value.config, osImpl: tempOs, hooks: {
      onCopyChunk({ source, kind }) {
        if (mutated || source !== value.sensorAuthorityDb || kind !== 'main') return;
        mutated = true;
        value.writer.prepare('INSERT INTO proof_rows(value) VALUES (?)').run('commit-during-acquisition');
      }
    } });
    const directory = snapshot.fsImpl.mkdtempSync(tempPrefix);
    const destination = path.join(directory, 'authority.db');
    snapshot.fsImpl.copyFileSync(value.sensorAuthorityDb, destination);
    try {
      snapshot.fsImpl.copyFileSync(`${value.sensorAuthorityDb}-wal`, `${destination}-wal`);
    } catch (error) { failure = error; }
    expect(mutated).toBe(true);
    expect(failure).toBeInstanceOf(Error);
    expect(Object.getOwnPropertyDescriptor(failure, 'deliverySnapshotFailureStage')).toMatchObject({
      value: 'final-verification', enumerable: false
    });
    expect(Object.getOwnPropertyDescriptor(failure, 'deliverySnapshotFailureReason')).toMatchObject({
      value: 'metadata-size-mismatch', enumerable: false
    });
    expect(Object.getOwnPropertyDescriptor(failure, 'deliverySnapshotInputRole')).toMatchObject({
      value: 'authority-wal', enumerable: false
    });
  } finally {
    snapshot?.close();
    value.writer?.close();
  }
});

test('incomplete acquisition remains poisoned after a required copy is attempted later', () => {
  const missing = makeRoot({ auth: false });
  let snapshot;
  try {
    snapshot = beginCommonSnapshot({ config: missing.config, osImpl: tempOs });
    const directory = snapshot.fsImpl.mkdtempSync(tempPrefix);
    expect(() => snapshot.finish()).toThrow();
    expect(() => snapshot.fsImpl.copyFileSync(missing.sensorAuthorityDb, path.join(directory, 'authority.db'))).toThrow();
  } finally {
    snapshot?.close();
    missing.writer?.close();
  }
});

test('duplicate pre-seal group copy poisons acquisition while another required group is pending', () => {
  const duplicate = makeRoot({ auth: true, authorityWal: false });
  let snapshot;
  try {
    snapshot = beginCommonSnapshot({ config: duplicate.config, osImpl: tempOs });
    const authDirectory = snapshot.fsImpl.mkdtempSync(tempPrefix);
    const duplicateAuthDirectory = snapshot.fsImpl.mkdtempSync(tempPrefix);
    const authorityDirectory = snapshot.fsImpl.mkdtempSync(tempPrefix);
    snapshot.fsImpl.copyFileSync(duplicate.authDb, path.join(authDirectory, 'authority.db'));
    expect(() => snapshot.fsImpl.copyFileSync(duplicate.authDb,
      path.join(duplicateAuthDirectory, 'authority.db'))).toThrow();
    expect(() => snapshot.fsImpl.copyFileSync(duplicate.sensorAuthorityDb,
      path.join(authorityDirectory, 'authority.db'))).toThrow();
    expect(() => snapshot.finish()).toThrow();
  } finally {
    snapshot?.close();
    duplicate.writer?.close();
  }
});

test('post-seal private-directory creation is explicitly refused', () => {
  const value = makeRoot({ auth: false });
  let snapshot;
  try {
    snapshot = beginCommonSnapshot({ config: value.config, osImpl: tempOs });
    copyGroup(snapshot, value.sensorAuthorityDb, false);
    expect(() => snapshot.fsImpl.mkdtempSync(tempPrefix)).toThrow('SQLite snapshot refused.');
    expect(() => snapshot.finish()).toThrow('SQLite snapshot refused.');
  } finally {
    snapshot?.close();
    value.writer?.close();
  }
});

test('zero present SQLite inputs seal only after their absent baseline has been verified', () => {
  const value = makeRoot({ auth: false, authority: false });
  value.config.authorityState = 'disabled';
  let snapshot;
  try {
    snapshot = beginCommonSnapshot({ config: value.config, osImpl: tempOs });
    expect(() => snapshot.finish()).not.toThrow();
  } finally { snapshot?.close(); }
});

test('bounded copy drains short input reads and output writes without losing bytes', () => {
  const value = makeRoot({ auth: false, authorityWal: false });
  const expected = fs.readFileSync(value.sensorAuthorityDb), injected = Object.create(fs);
  injected.readSync = (fd, buffer, offset, length, position) => fs.readSync(fd, buffer, offset, Math.min(length, 13), position);
  injected.writeSync = (fd, buffer, offset, length, position) => fs.writeSync(fd, buffer, offset, Math.min(length, 17), position);
  let snapshot;
  try {
    snapshot = beginCommonSnapshot({ config: value.config, fsImpl: injected, osImpl: tempOs, limits: { chunkBytes: 512 } });
    const directory = snapshot.fsImpl.mkdtempSync(tempPrefix), copy = path.join(directory, 'authority.db');
    snapshot.fsImpl.copyFileSync(value.sensorAuthorityDb, copy);
    expect(fs.readFileSync(copy)).toEqual(expected);
    snapshot.finish();
    expect(fs.existsSync(directory)).toBe(false);
  } finally {
    snapshot?.close();
    value.writer?.close();
  }
});

test('185 MiB synthetic SQLite copy stays single-stage, 64 KiB streamed, valid, and cleaned', () => {
  const value = makeRoot({ auth: false, authority: false });
  const database = track(new Database(value.sensorAuthorityDb));
  const payloadBytes = 185 * 1024 * 1024;
  database.exec('CREATE TABLE large_payload(value BLOB NOT NULL)');
  database.prepare('INSERT INTO large_payload(value) VALUES(zeroblob(?))').run(payloadBytes);
  database.close();
  const originalMetadata = fileMetadata(value.sensorAuthorityDb), originalHash = hashFile(value.sensorAuthorityDb);
  expect(Number(originalMetadata.size)).toBeGreaterThan(180 * 1024 * 1024);
  expect(Number(originalMetadata.size)).toBeLessThan(240 * 1024 * 1024);
  let bytesCopied = 0, priorOffset = 0, largestChunk = 0, snapshot, reader;
  try {
    snapshot = beginCommonSnapshot({ config: value.config, osImpl: tempOs, hooks: {
      onCopyChunk({ source, offset }) {
        if (source !== value.sensorAuthorityDb) return;
        largestChunk = Math.max(largestChunk, offset - priorOffset);
        priorOffset = offset; bytesCopied = offset;
      }
    } });
    const directory = snapshot.fsImpl.mkdtempSync(tempPrefix), copy = path.join(directory, 'authority.db');
    snapshot.fsImpl.copyFileSync(value.sensorAuthorityDb, copy);
    expect(fs.readdirSync(directory)).toEqual(['authority.db']);
    expect(fileMetadata(copy).size).toBe(originalMetadata.size);
    expect(hashFile(copy)).toBe(originalHash);
    expect(bytesCopied).toBe(Number(originalMetadata.size));
    expect(largestChunk).toBeLessThanOrEqual(64 * 1024);
    reader = track(new Database(copy, { readonly: true, fileMustExist: true }));
    expect(reader.prepare('SELECT length(value) AS size FROM large_payload').get().size).toBe(payloadBytes);
    expect(reader.pragma('quick_check', { simple: true })).toBe('ok');
    reader.close(); reader = null;
    snapshot.finish();
    expect(fs.existsSync(directory)).toBe(false);
    expect(fileMetadata(value.sensorAuthorityDb)).toEqual(originalMetadata);
    expect(hashFile(value.sensorAuthorityDb)).toBe(originalHash);
  } finally {
    reader?.close();
    snapshot?.close();
    if (database.open) database.close();
    value.writer?.close();
  }
}, 30000);

test.each([
  ['main append', ({ value }) => fs.appendFileSync(value.sensorAuthorityDb, Buffer.from('append')), (source, kind, value) => source === value.sensorAuthorityDb && kind === 'main'],
  ['main truncation', ({ value }) => fs.truncateSync(value.sensorAuthorityDb, 512), (source, kind, value) => source === value.sensorAuthorityDb && kind === 'main'],
  ['main replacement', ({ value }) => {
    const replacement = `${value.sensorAuthorityDb}.replacement`;
    fs.copyFileSync(value.sensorAuthorityDb, replacement); fs.renameSync(replacement, value.sensorAuthorityDb);
  }, (source, kind, value) => source === value.sensorAuthorityDb && kind === 'main'],
  ['main disappearance', ({ value }) => fs.unlinkSync(value.sensorAuthorityDb), (source, kind, value) => source === value.sensorAuthorityDb && kind === 'main'],
  ['WAL append by committed writer', ({ writer }) => writer.prepare('INSERT INTO proof_rows(value) VALUES (?)').run('late-commit'), (source, kind, value) => source === value.sensorAuthorityDb && kind === 'main', true],
  ['WAL truncation', ({ value }) => fs.truncateSync(`${value.sensorAuthorityDb}-wal`, 512), (source, kind, value) => source === `${value.sensorAuthorityDb}-wal` && kind === 'wal', true],
  ['WAL replacement', ({ value }) => {
    const wal = `${value.sensorAuthorityDb}-wal`, replacement = `${wal}.replacement`;
    fs.copyFileSync(wal, replacement); fs.renameSync(replacement, wal);
  }, (source, kind, value) => source === `${value.sensorAuthorityDb}-wal` && kind === 'wal', true],
  ['WAL checkpoint', ({ writer }) => writer.pragma('wal_checkpoint(FULL)'), (source, kind, value) => source === value.sensorAuthorityDb && kind === 'main', true],
  ['WAL disappearance', ({ value }) => fs.unlinkSync(`${value.sensorAuthorityDb}-wal`), (source, kind, value) => source === value.sensorAuthorityDb && kind === 'main', true],
  ['WAL appearance', ({ value }) => {
    const writer = track(new Database(value.sensorAuthorityDb));
    writer.pragma('journal_mode = WAL'); writer.prepare('INSERT INTO proof_rows(value) VALUES (?)').run('new-wal'); writer.close();
  }, (source, kind, value) => source === value.sensorAuthorityDb && kind === 'main'],
  ['main appearance', ({ value }) => {
    const writer = track(new Database(value.authDb));
    writer.exec('CREATE TABLE proof_rows(id INTEGER PRIMARY KEY, value TEXT NOT NULL)'); writer.close();
  }, (source, kind, value) => source === value.sensorAuthorityDb && kind === 'main', false, ['authority']]
])('%s at a deterministic copy cut refuses while unchanged controls pass', (...args) => {
  const [name, apply, matches, wal, copyGroups] = args;
  const value = makeRoot({ auth: copyGroups !== false, authorityWal: Boolean(wal) });
  const mutation = { matches: (source, kind) => matches(source, kind, value), apply: () => apply({ value, writer: value.writer }),
    copyGroups: Array.isArray(copyGroups) ? copyGroups : undefined };
  if (name === 'main appearance') {
    fs.rmSync(value.authDb, { force: true });
    fs.rmSync(value.authDir, { recursive: true, force: true });
    fs.mkdirSync(value.authDir, { mode: 0o700 });
  }
  mutateAtCopy(value, mutation);
  value.writer?.close();
});

test('newly appearing optional parent path is not mistaken for stable absence', () => {
  const value = makeRoot({ auth: false, authorityWal: false });
  const hooks = { onCopyChunk() { fs.mkdirSync(value.authDir, { mode: 0o700 }); } };
  expect(() => runCopies(value, { hooks, mutateFiles: ['authority'] })).toThrow();
  value.writer?.close();
});

test.each(['-wal', '-journal'])('transient namespace %s creation and removal refuses with unchanged main input', suffix => {
  const value = makeRoot({ auth: false, authorityWal: false });
  const mainBefore = liveRecord(value.sensorAuthorityDb);
  let created = false;
  const hooks = { onCopyChunk() {
    if (created) return;
    created = true;
    const sidecar = `${value.sensorAuthorityDb}${suffix}`;
    fs.writeFileSync(sidecar, Buffer.from('synthetic transient sidecar'), { mode: 0o600 });
    fs.unlinkSync(sidecar);
  } };
  expect(() => runCopies(value, { hooks, mutateFiles: ['authority'] })).toThrow();
  expect(created).toBe(true);
  expect(liveRecord(value.sensorAuthorityDb)).toEqual(mainBefore);
  expect(fs.existsSync(`${value.sensorAuthorityDb}${suffix}`)).toBe(false);
  value.writer?.close();
});

test('input namespace under the private scratch root refuses rather than weakening either fence', () => {
  const value = makeRoot({ auth: false });
  const scratch = fs.mkdtempSync(path.join(tempRoot, 'deploy-scratch-overlap-'));
  const sensorAuthorityDb = path.join(tempRoot, `${path.basename(scratch)}.db`);
  fs.rmSync(scratch, { recursive: true, force: true });
  fs.writeFileSync(sensorAuthorityDb, 'synthetic snapshot input', { mode: 0o600 });
  try {
    expect(() => beginCommonSnapshot({ config: { ...value.config, sensorAuthorityDb }, osImpl: tempOs })).toThrow();
  } finally {
    fs.rmSync(sensorAuthorityDb, { force: true });
    value.writer?.close();
  }
});

test('direct reads of live databases refuse without poisoning unrelated attempts', () => {
  const value = makeRoot({ auth: false });
  let snapshot;
  try {
    snapshot = beginCommonSnapshot({ config: value.config, osImpl: tempOs });
    expect(() => snapshot.fsImpl.readFileSync(value.sensorAuthorityDb)).toThrow('SQLite snapshot refused.');
    expect(() => snapshot.fsImpl.openSync(value.sensorAuthorityDb, fs.constants.O_RDONLY)).toThrow('SQLite snapshot refused.');
  } finally {
    snapshot?.close();
    value.writer?.close();
  }
});

test('unexpected source is refused by the source allowlist on a fresh acquisition', () => {
  const value = makeRoot({ auth: false });
  let snapshot;
  try {
    snapshot = beginCommonSnapshot({ config: value.config, osImpl: tempOs });
    expect(() => snapshot.fsImpl.copyFileSync(path.join(value.base, 'unrelated'),
      path.join(tempRoot, 'untrusted.db'))).toThrow('SQLite snapshot refused.');
  } finally {
    snapshot?.close();
    value.writer?.close();
  }
});

test('a sentinel alias is refused as an unsafe private destination without deleting the sentinel', () => {
  const value = makeRoot({ auth: false });
  const sentinel = path.join(value.base, 'sentinel');
  fs.writeFileSync(sentinel, 'keep', { mode: 0o600 });
  const injected = Object.create(fs);
  injected.mkdtempSync = prefix => {
    const directory = fs.mkdtempSync(prefix);
    fs.symlinkSync(sentinel, path.join(directory, 'authority.db'));
    return directory;
  };
  let snapshot;
  try {
    snapshot = beginCommonSnapshot({ config: value.config, fsImpl: injected, osImpl: tempOs });
    const directory = snapshot.fsImpl.mkdtempSync(tempPrefix);
    expect(() => snapshot.fsImpl.copyFileSync(value.sensorAuthorityDb, path.join(directory, 'authority.db')))
      .toThrow('SQLite snapshot refused.');
  } finally {
    snapshot?.close();
    value.writer?.close();
  }
  expect(fs.readFileSync(sentinel, 'utf8')).toBe('keep');
});

test('an untrusted temp prefix is refused on a fresh acquisition', () => {
  const value = makeRoot({ auth: false });
  let snapshot;
  try {
    snapshot = beginCommonSnapshot({ config: value.config, osImpl: tempOs });
    expect(() => snapshot.fsImpl.mkdtempSync(path.join(tempRoot, 'untrusted-')))
      .toThrow('SQLite snapshot refused.');
  } finally {
    snapshot?.close();
    value.writer?.close();
  }
});

test('read-only private destination refuses and leaves live SQLite bytes untouched', () => {
  const value = makeRoot({ auth: false });
  const before = liveInputs(value), injected = Object.create(fs);
  let denied = false;
  injected.openSync = (file, flags, ...args) => {
    if (path.basename(String(file)) === 'authority.db' && (Number(flags) & fs.constants.O_WRONLY)) {
      denied = true; throw Object.assign(new Error('private copy destination is read-only'), { code: 'EACCES' });
    }
    return fs.openSync(file, flags, ...args);
  };
  let snapshot;
  try {
    snapshot = beginCommonSnapshot({ config: value.config, fsImpl: injected, osImpl: tempOs });
    const directory = snapshot.fsImpl.mkdtempSync(tempPrefix);
    expect(() => snapshot.fsImpl.copyFileSync(value.sensorAuthorityDb, path.join(directory, 'authority.db'))).toThrow();
    expect(denied).toBe(true);
  } finally {
    snapshot?.close();
    value.writer?.close();
  }
  expect(liveInputs(value)).toEqual(before);
});

test('descriptor-close failure prevents completion and still closes the remaining snapshot FDs', () => {
  const value = makeRoot({ auth: false });
  const before = liveInputs(value), injected = Object.create(fs);
  let armed = false, faulted = false;
  injected.closeSync = fd => {
    const result = fs.closeSync(fd);
    if (armed && !faulted) { faulted = true; throw new Error('injected descriptor close failure'); }
    return result;
  };
  let snapshot;
  try {
    snapshot = beginCommonSnapshot({ config: value.config, fsImpl: injected, osImpl: tempOs });
    const directory = snapshot.fsImpl.mkdtempSync(tempPrefix);
    snapshot.fsImpl.copyFileSync(value.sensorAuthorityDb, path.join(directory, 'authority.db'));
    armed = true;
    expect(() => snapshot.finish()).toThrow();
    expect(faulted).toBe(true);
    expect(snapshot.close()).toBeUndefined();
  } finally {
    snapshot?.close();
    value.writer?.close();
  }
  expect(liveInputs(value)).toEqual(before);
});

test('post-seal source replacement fails final structural revalidation and close completes cleanup', () => {
  const value = makeRoot({ auth: false }), before = liveInputs(value);
  let snapshot;
  try {
    snapshot = beginCommonSnapshot({ config: value.config, osImpl: tempOs });
    const directory = snapshot.fsImpl.mkdtempSync(tempPrefix);
    const copy = path.join(directory, 'authority.db');
    snapshot.fsImpl.copyFileSync(value.sensorAuthorityDb, copy);
    const replacement = `${value.sensorAuthorityDb}.replacement`;
    fs.copyFileSync(value.sensorAuthorityDb, replacement);
    fs.renameSync(replacement, value.sensorAuthorityDb);
    let primary;
    try { snapshot.finish(); } catch (error) { primary = error; }
    expect(primary).toBeInstanceOf(Error);
    expect(Object.getOwnPropertyDescriptor(primary, 'deliverySnapshotFailureStage')).toMatchObject({
      value: 'final-verification',
      enumerable: false
    });
    expect(Object.getOwnPropertyDescriptor(primary, 'deliverySnapshotFailureReason')).toMatchObject({
      value: 'metadata-mtime-mismatch',
      enumerable: false
    });
    expect(Object.getOwnPropertyDescriptor(primary, 'deliverySnapshotInputRole')).toMatchObject({
      value: 'authority-parent',
      enumerable: false
    });
    expect(() => snapshot.close()).not.toThrow();
  } finally {
    snapshot?.close();
    value.writer?.close();
  }
  expect(liveInputs(value)).not.toEqual(before);
});

test('private cleanup failure cannot complete proof; retrying owned cleanup removes its scratch', () => {
  const value = makeRoot({ auth: false }), injected = Object.create(fs);
  let scratch, failCleanup = false;
  injected.rmSync = (file, options) => {
    if (failCleanup && file === scratch) throw new Error('injected private cleanup failure');
    return fs.rmSync(file, options);
  };
  let snapshot;
  try {
    snapshot = beginCommonSnapshot({ config: value.config, fsImpl: injected, osImpl: tempOs });
    scratch = snapshot.fsImpl.mkdtempSync(tempPrefix);
    snapshot.fsImpl.copyFileSync(value.sensorAuthorityDb, path.join(scratch, 'authority.db'));
    failCleanup = true;
    expect(() => snapshot.finish()).toThrow();
    expect(fs.existsSync(scratch)).toBe(true);
    failCleanup = false;
    snapshot.close();
    expect(fs.existsSync(scratch)).toBe(false);
  } finally {
    failCleanup = false;
    snapshot?.close();
    if (scratch && fs.existsSync(scratch)) fs.rmSync(scratch, { recursive: true, force: true });
    value.writer?.close();
  }
});

test('unsafe temp roots and non-private probe directories refuse without leaving scratch behind', () => {
  const value = makeRoot({ auth: false });
  const unsafeRoot = path.join(value.base, 'unsafe-temp-root');
  fs.mkdirSync(unsafeRoot, { mode: 0o777 }); fs.chmodSync(unsafeRoot, 0o777);
  expect(() => beginCommonSnapshot({ config: value.config, osImpl: { tmpdir: () => unsafeRoot } })).toThrow();

  const injected = Object.create(fs);
  let created;
  injected.mkdtempSync = prefix => {
    created = fs.mkdtempSync(prefix);
    fs.chmodSync(created, 0o755);
    return created;
  };
  const snapshot = beginCommonSnapshot({ config: value.config, fsImpl: injected, osImpl: tempOs });
  try { expect(() => snapshot.fsImpl.mkdtempSync(tempPrefix)).toThrow(); }
  finally {
    try { snapshot.close(); } catch (_) { /* Unsafe output is left for test-owned cleanup below. */ }
    if (created) fs.rmSync(created, { recursive: true, force: true });
    value.writer?.close();
  }
});

test('elapsed and input byte bounds refuse without producing a snapshot', () => {
  const elapsedFixture = makeRoot({ auth: false });
  let tick = 0n;
  expect(() => beginCommonSnapshot({ config: elapsedFixture.config, osImpl: tempOs, clock: () => { tick += 1000000000n; return tick; },
    limits: { maxElapsedMs: 1 } })).toThrow();
  elapsedFixture.writer?.close();

  const sizeFixture = makeRoot({ auth: false });
  expect(() => beginCommonSnapshot({ config: sizeFixture.config, osImpl: tempOs, limits: { maxInputBytes: 1, maxDatabaseBytes: 1 } })).toThrow();
  sizeFixture.writer?.close();
});
