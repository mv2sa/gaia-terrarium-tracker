'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { createReportLatestStore, LATEST_LIMIT } = require('../lib/report-latest-store');
const { validReport } = require('./report-latest-fixture');

const scope = { id: 'fixture-enclosure', kind: 'enclosure' };
const roots = new Set();

function makeStore(overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-latest-store-'));
  roots.add(root);
  const notesDir = path.join(root, 'notes');
  fs.mkdirSync(path.join(notesDir, scope.id), { recursive: true });
  return {
    root,
    notesDir,
    directory: path.join(notesDir, scope.id, '.keeper-reports'),
    latest: path.join(notesDir, scope.id, '.keeper-reports', 'latest.json'),
    store: createReportLatestStore({ fs, path, notesDir, ...overrides })
  };
}

function fsWith(overrides) {
  return new Proxy(fs, { get(target, key) { return Object.hasOwn(overrides, key) ? overrides[key] : Reflect.get(target, key); } });
}

function writePrivate(file, content) {
  fs.writeFileSync(file, content, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

afterAll(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

test('persists one complete record for restart/cross-client reads and preserves exact Markdown and source bytes', () => {
  const { notesDir, store } = makeStore();
  const baseline = Buffer.from('{"resident":{"id":"fixture"}}\r\n');
  const observations = Buffer.from('{"type":"caretaker_note","note":"keep exact"}\nnot-json\n');
  fs.writeFileSync(path.join(notesDir, scope.id, 'enclosure_baseline.json'), baseline);
  fs.mkdirSync(path.join(notesDir, scope.id, 'observations'));
  fs.writeFileSync(path.join(notesDir, scope.id, 'observations', '2026-10-15-observations.jsonl'), observations);

  const report = validReport();
  const saved = store.publish(scope, report);
  const secondClientStore = createReportLatestStore({ fs, path, notesDir });
  const restored = secondClientStore.read(scope);
  expect(saved.status).toBe('saved');
  expect(saved.saved_at).toBeTruthy();
  expect(restored).toEqual(saved);
  expect(restored.report.markdown).toBe('# Report\r\n\nExact Markdown bytes 🐸\n');
  expect(restored.report.telemetry.details.source_exclusion_provenance[0].hidden.count).toBe(2);
  expect(fs.readFileSync(path.join(notesDir, scope.id, 'enclosure_baseline.json'))).toEqual(baseline);
  expect(fs.readFileSync(path.join(notesDir, scope.id, 'observations', '2026-10-15-observations.jsonl'))).toEqual(observations);
  expect(fs.statSync(path.join(notesDir, scope.id, '.keeper-reports')).mode & 0o777).toBe(0o700);
  expect(fs.statSync(path.join(notesDir, scope.id, '.keeper-reports', 'latest.json')).mode & 0o777).toBe(0o600);
});

test('only missing artifacts are absent; malformed, unsupported, and wrong-scope records are unavailable', () => {
  const { store, latest } = makeStore();
  expect(store.read(scope)).toMatchObject({ status: 'absent', saved_at: null, report: null });
  fs.mkdirSync(path.dirname(latest), { mode: 0o700 });
  writePrivate(latest, '{broken');
  expect(() => store.read(scope)).toThrow(expect.objectContaining({ code: 'REPORT_LATEST_UNAVAILABLE' }));
  writePrivate(latest, JSON.stringify({
    contract_version: 'keeper-report-latest-v99', scope, status: 'saved', saved_at: '2026-10-15T12:00:00.000Z', report: validReport()
  }));
  expect(() => store.read(scope)).toThrow(expect.objectContaining({ code: 'REPORT_LATEST_UNAVAILABLE' }));
  writePrivate(latest, JSON.stringify({
    contract_version: 'keeper-report-latest-v1', scope: { id: 'other-enclosure', kind: 'enclosure' },
    status: 'saved', saved_at: '2026-10-15T12:00:00.000Z', report: validReport()
  }));
  expect(() => store.read(scope)).toThrow(expect.objectContaining({ code: 'REPORT_LATEST_UNAVAILABLE' }));
  writePrivate(latest, JSON.stringify({
    contract_version: 'keeper-report-latest-v1', scope, status: 'synthetic', saved_at: null, report: validReport()
  }));
  expect(() => store.read(scope)).toThrow(expect.objectContaining({ code: 'REPORT_LATEST_UNAVAILABLE' }));
});

test('rejects malformed hidden evidence before replacement and preserves the prior snapshot', () => {
  const { store } = makeStore();
  const original = store.publish(scope, validReport());
  const malformed = validReport();
  malformed.telemetry.details.source_exclusion_provenance = 'silently-pruned';
  expect(() => store.publish(scope, malformed)).toThrow(expect.objectContaining({ code: 'REPORT_SAVE_FAILED' }));
  const hiddenConfiguration = validReport();
  hiddenConfiguration.changes.configuration.events = [{ type: 'hidden-unsupported-change' }];
  expect(() => store.publish(scope, hiddenConfiguration)).toThrow(expect.objectContaining({ code: 'REPORT_SAVE_FAILED' }));
  expect(store.read(scope)).toEqual(original);
});

test('persisted corruption in hidden configuration changes makes the entire latest record unavailable', () => {
  const { store, latest } = makeStore();
  fs.mkdirSync(path.dirname(latest), { mode: 0o700 });
  const report = validReport();
  report.changes.configuration.events = [{
    timestamp: '2026-10-14T12:00:00.000Z', category: 'private-secret', field: 'private.token',
    action: 'changed', summary: 'token=must-not-be-served', old_value: null, old_value_available: true, old_value_state: 'recorded',
    new_value: 'secret', new_value_available: true, new_value_state: 'recorded'
  }];
  writePrivate(latest, JSON.stringify({ contract_version: 'keeper-report-latest-v1', scope, status: 'saved',
    saved_at: '2026-10-15T12:00:00.000Z', report }));
  expect(() => store.read(scope)).toThrow(expect.objectContaining({ code: 'REPORT_LATEST_UNAVAILABLE' }));
});

test('reports positively identified missing latest files as absent and all other I/O failures unavailable', () => {
  const existingDirectory = makeStore();
  fs.mkdirSync(existingDirectory.directory, { mode: 0o700 });
  expect(existingDirectory.store.read(scope)).toMatchObject({ status: 'absent', report: null });

  const missingRoot = makeStore();
  fs.rmSync(missingRoot.notesDir, { recursive: true, force: true });
  expect(() => missingRoot.store.read(scope)).toThrow(expect.objectContaining({ code: 'REPORT_LATEST_UNAVAILABLE' }));

  const inaccessible = makeStore();
  const denied = createReportLatestStore({ fs: fsWith({ lstatSync() { throw Object.assign(new Error('denied'), { code: 'EACCES' }); } }),
    path, notesDir: inaccessible.notesDir });
  expect(() => denied.read(scope)).toThrow(expect.objectContaining({ code: 'REPORT_LATEST_UNAVAILABLE' }));

  const racedSegment = makeStore();
  const notDirectoryFs = fsWith({ lstatSync(target) {
    const stat = fs.lstatSync(target);
    if (typeof target === 'string' && target.endsWith(`/${scope.id}`)) return new Proxy(stat, { get(object, key, receiver) {
      if (key === 'isDirectory') return () => false;
      if (key === 'isSymbolicLink') return () => false;
      return Reflect.get(object, key, receiver);
    } });
    return stat;
  } });
  expect(() => createReportLatestStore({ fs: notDirectoryFs, path, notesDir: racedSegment.notesDir }).read(scope))
    .toThrow(expect.objectContaining({ code: 'REPORT_LATEST_UNAVAILABLE' }));

  const insecure = makeStore();
  fs.mkdirSync(insecure.directory, { mode: 0o755 });
  fs.chmodSync(insecure.directory, 0o755);
  expect(() => insecure.store.read(scope)).toThrow(expect.objectContaining({ code: 'REPORT_LATEST_UNAVAILABLE' }));
});

test('rejects oversized artifacts and read races without returning sampled or partial JSON', () => {
  const oversized = makeStore();
  fs.mkdirSync(oversized.directory, { mode: 0o700 });
  fs.writeFileSync(oversized.latest, Buffer.alloc(LATEST_LIMIT + 1), { mode: 0o600 });
  expect(() => oversized.store.read(scope)).toThrow(expect.objectContaining({ code: 'REPORT_LATEST_UNAVAILABLE' }));

  const oversizedWrite = makeStore({ maxReportBytes: 1024 });
  const report = validReport();
  report.markdown = 'x'.repeat(4096);
  expect(() => oversizedWrite.store.publish(scope, report)).toThrow(expect.objectContaining({ code: 'REPORT_SAVE_TOO_LARGE' }));
  expect(oversizedWrite.store.read(scope)).toMatchObject({ status: 'absent' });

  const oversizedDecoded = makeStore({ maxDecodedBytes: 512 });
  expect(() => oversizedDecoded.store.publish(scope, report)).toThrow(expect.objectContaining({ code: 'REPORT_SAVE_TOO_LARGE' }));
  expect(oversizedDecoded.store.read(scope)).toMatchObject({ status: 'absent' });

  const readFailure = makeStore();
  readFailure.store.publish(scope, validReport());
  const noProgress = createReportLatestStore({ fs: fsWith({ readSync() { return 0; } }), path, notesDir: readFailure.notesDir });
  expect(() => noProgress.read(scope)).toThrow(expect.objectContaining({ code: 'REPORT_LATEST_UNAVAILABLE' }));

  let reads = 0;
  const changedDuringRead = createReportLatestStore({ fs: fsWith({ readSync(fd, buffer, offset, length, position) {
    reads += 1;
    if (reads === 2) return 1;
    return fs.readSync(fd, buffer, offset, length, position);
  } }), path, notesDir: readFailure.notesDir });
  expect(() => changedDuringRead.read(scope)).toThrow(expect.objectContaining({ code: 'REPORT_LATEST_UNAVAILABLE' }));
});

test('maps leaf-open and close errors to unavailable without treating them as absence', () => {
  const { notesDir, latest } = makeStore();
  const nativeOpen = fs.openSync;
  const nativeClose = fs.closeSync;
  fs.mkdirSync(path.dirname(latest), { mode: 0o700 });
  fs.writeFileSync(latest, JSON.stringify({ status: 'broken' }), { mode: 0o600 });
  const denied = createReportLatestStore({ fs: fsWith({
    openSync(target, ...args) {
      if (typeof target === 'string' && target.endsWith('/latest.json')) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return nativeOpen(target, ...args);
    }
  }), path, notesDir });
  expect(() => denied.read(scope)).toThrow(expect.objectContaining({ code: 'REPORT_LATEST_UNAVAILABLE' }));

  const closeError = createReportLatestStore({ fs: fsWith({
    closeSync(fd) { nativeClose(fd); throw Object.assign(new Error('close failed'), { code: 'EIO' }); }
  }), path, notesDir });
  expect(() => closeError.read(scope)).toThrow(expect.objectContaining({ code: 'REPORT_LATEST_UNAVAILABLE' }));

  const readAlreadyUnavailable = Object.assign(new Error('already bounded'), { code: 'REPORT_LATEST_UNAVAILABLE' });
  const preservedError = createReportLatestStore({ fs: fsWith({ readSync() { throw readAlreadyUnavailable; } }), path, notesDir });
  expect(() => preservedError.read(scope)).toThrow(readAlreadyUnavailable);

  const closeAfterReadError = createReportLatestStore({ fs: fsWith({
    readSync() { throw Object.assign(new Error('read failed'), { code: 'EIO' }); },
    closeSync(fd) { nativeClose(fd); throw Object.assign(new Error('second close failure'), { code: 'EBADF' }); }
  }), path, notesDir });
  expect(() => closeAfterReadError.read(scope)).toThrow(expect.objectContaining({ code: 'REPORT_LATEST_UNAVAILABLE' }));
});

test('uses canonical timestamp fallback and rejects a report directory that remains group/world accessible', () => {
  const timestamp = makeStore();
  const timestampStore = createReportLatestStore({ fs, path, notesDir: timestamp.notesDir, dateFactory: () => '2026-10-15T12:00:00.000Z' });
  expect(timestampStore.publish(scope, validReport()).saved_at).toBe('2026-10-15T12:00:00.000Z');

  const insecure = makeStore();
  fs.mkdirSync(insecure.directory, { mode: 0o755 });
  fs.chmodSync(insecure.directory, 0o755);
  const noChmodFs = fsWith({ fchmodSync() {} });
  const noChmodStore = createReportLatestStore({ fs: noChmodFs, path, notesDir: insecure.notesDir });
  expect(() => noChmodStore.publish(scope, validReport())).toThrow(expect.objectContaining({ code: 'REPORT_SAVE_FAILED' }));

  const badClock = makeStore();
  const invalidDateStore = createReportLatestStore({ fs, path, notesDir: badClock.notesDir,
    dateFactory: () => new Date(Number.NaN) });
  expect(() => invalidDateStore.publish(scope, validReport())).toThrow(expect.objectContaining({ code: 'REPORT_SAVE_FAILED' }));
});

test('rejects symlinked directories, symlinked destinations, and hard-linked latest files', () => {
  const symlinked = makeStore();
  const outside = path.join(symlinked.root, 'outside');
  fs.mkdirSync(outside);
  fs.rmSync(path.join(symlinked.notesDir, scope.id), { recursive: true });
  fs.symlinkSync(outside, path.join(symlinked.notesDir, scope.id));
  expect(() => symlinked.store.read(scope)).toThrow(expect.objectContaining({ code: 'REPORT_LATEST_UNAVAILABLE' }));
  expect(() => symlinked.store.publish(scope, validReport())).toThrow(expect.objectContaining({ code: 'REPORT_SAVE_FAILED' }));

  const dangling = makeStore();
  fs.rmSync(path.join(dangling.notesDir, scope.id), { recursive: true });
  fs.symlinkSync(path.join(dangling.root, 'missing-target'), path.join(dangling.notesDir, scope.id));
  expect(() => dangling.store.read(scope)).toThrow(expect.objectContaining({ code: 'REPORT_LATEST_UNAVAILABLE' }));

  const linked = makeStore();
  linked.store.publish(scope, validReport());
  const link = path.join(linked.root, 'outside-link.json');
  fs.unlinkSync(linked.latest);
  fs.symlinkSync(link, linked.latest);
  expect(() => linked.store.read(scope)).toThrow(expect.objectContaining({ code: 'REPORT_LATEST_UNAVAILABLE' }));
  expect(() => linked.store.publish(scope, validReport())).toThrow(expect.objectContaining({ code: 'REPORT_SAVE_FAILED' }));

  const hardLinked = makeStore();
  hardLinked.store.publish(scope, validReport());
  fs.linkSync(hardLinked.latest, path.join(hardLinked.root, 'hard-link.json'));
  expect(() => hardLinked.store.read(scope)).toThrow(expect.objectContaining({ code: 'REPORT_LATEST_UNAVAILABLE' }));
});

test('rejects FIFO destinations without blocking', () => {
  const { directory, store } = makeStore();
  fs.mkdirSync(directory, { mode: 0o700 });
  execFileSync('mkfifo', [path.join(directory, 'latest.json')]);
  expect(() => store.read(scope)).toThrow(expect.objectContaining({ code: 'REPORT_LATEST_UNAVAILABLE' }));
});

test('fails closed when an anchored report directory is swapped for a symlink during traversal', () => {
  const { notesDir, directory, root } = makeStore();
  const movedDirectory = `${directory}-moved`;
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  let swapped = false;
  const nativeOpen = fs.openSync;
  const swapFs = fsWith({
    openSync(target, ...args) {
      const fd = nativeOpen(target, ...args);
      if (!swapped && typeof target === 'string' && target.endsWith('/.keeper-reports')) {
        swapped = true;
        fs.renameSync(directory, movedDirectory);
        fs.symlinkSync(outside, directory);
      }
      return fd;
    }
  });
  const store = createReportLatestStore({ fs: swapFs, path, notesDir });
  expect(() => store.publish(scope, validReport())).toThrow(expect.objectContaining({ code: 'REPORT_SAVE_FAILED' }));
  expect(fs.readdirSync(outside)).toEqual([]);
});

test('pre-publication failures preserve old bytes; post-rename directory-fsync failure is uncertain', () => {
  const { notesDir, latest } = makeStore();
  const originalStore = createReportLatestStore({ fs, path, notesDir });
  const previous = originalStore.publish(scope, validReport());
  const changed = validReport();
  changed.markdown = '# Replacement\n';
  const renameFailureStore = createReportLatestStore({
    fs: fsWith({ renameSync() { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); } }), path, notesDir
  });
  expect(() => renameFailureStore.publish(scope, changed)).toThrow(expect.objectContaining({ code: 'REPORT_SAVE_FAILED' }));
  expect(originalStore.read(scope)).toEqual(previous);

  let syncCount = 0;
  const directorySyncFailureStore = createReportLatestStore({
    fs: fsWith({ fsyncSync(fd) {
      syncCount += 1;
      if (syncCount === 2) throw Object.assign(new Error('directory sync failed'), { code: 'EIO' });
      return fs.fsyncSync(fd);
    } }), path, notesDir
  });
  expect(() => directorySyncFailureStore.publish(scope, changed)).toThrow(expect.objectContaining({ code: 'REPORT_SAVE_UNCERTAIN' }));
  expect(originalStore.read(scope).report.markdown).toBe('# Replacement\n');
  expect(fs.statSync(latest).isFile()).toBe(true);
});

test('an exclusive temporary-name collision is preserved and never cleaned up as ours', () => {
  const { notesDir, directory } = makeStore();
  fs.mkdirSync(directory, { mode: 0o700 });
  const temporaryName = '.latest.42.7.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.tmp';
  const collisionPath = path.join(directory, temporaryName);
  fs.writeFileSync(collisionPath, 'foreign collision');
  const store = createReportLatestStore({
    fs, path, notesDir, processId: 42, nowMs: () => 7, randomBytes: () => Buffer.alloc(16, 0xaa)
  });
  expect(() => store.publish(scope, validReport())).toThrow(expect.objectContaining({ code: 'REPORT_SAVE_FAILED' }));
  expect(fs.readFileSync(collisionPath, 'utf8')).toBe('foreign collision');
});

test('does not unlink a temporary pathname after its inode acquires a foreign hard link', () => {
  const { notesDir, directory } = makeStore();
  fs.mkdirSync(directory, { mode: 0o700 });
  let foreignLink;
  const linkedTempFs = fsWith({ renameSync(source) {
    foreignLink = path.join(path.dirname(directory), 'foreign-temp-link');
    fs.linkSync(source, foreignLink);
    throw Object.assign(new Error('rename blocked'), { code: 'EIO' });
  } });
  const linkedTempStore = createReportLatestStore({ fs: linkedTempFs, path, notesDir });
  expect(() => linkedTempStore.publish(scope, validReport())).toThrow(expect.objectContaining({ code: 'REPORT_SAVE_FAILED' }));
  const remaining = fs.readdirSync(directory).filter(name => name.endsWith('.tmp'));
  expect(remaining).toHaveLength(1);
  expect(fs.statSync(path.join(directory, remaining[0])).nlink).toBe(2);
  fs.unlinkSync(path.join(directory, remaining[0]));
  fs.unlinkSync(foreignLink);
});

test('rejects failed writes, unsafe temporary inodes, and a changed destination before replacement', () => {
  const { notesDir, directory } = makeStore();
  fs.mkdirSync(directory, { mode: 0o700 });
  const noWriteProgress = createReportLatestStore({ fs: fsWith({ writeSync() { return 0; } }), path, notesDir });
  expect(() => noWriteProgress.publish(scope, validReport())).toThrow(expect.objectContaining({ code: 'REPORT_SAVE_FAILED' }));
  expect(fs.readdirSync(directory)).toEqual([]);

  const unsafeTemp = makeStore();
  let tempFd = null;
  const unsafeFs = fsWith({
    openSync(target, ...args) {
      const fd = fs.openSync(target, ...args);
      if (typeof target === 'string' && target.includes('/.latest.')) tempFd = fd;
      return fd;
    },
    fstatSync(fd) {
      const stat = fs.fstatSync(fd);
      if (fd === tempFd) return new Proxy(stat, { get(target, key, receiver) {
        if (key === 'nlink') return 2;
        if (key === 'isFile') return () => true;
        return Reflect.get(target, key, receiver);
      } });
      return stat;
    }
  });
  const unsafeTempStore = createReportLatestStore({ fs: unsafeFs, path, notesDir: unsafeTemp.notesDir });
  expect(() => unsafeTempStore.publish(scope, validReport())).toThrow(expect.objectContaining({ code: 'REPORT_SAVE_FAILED' }));
  expect(fs.existsSync(unsafeTemp.latest)).toBe(false);
  expect(fs.readdirSync(unsafeTemp.directory)).toEqual([]);

  const changed = makeStore();
  changed.store.publish(scope, validReport());
  let destinationChecks = 0;
  const changedFs = fsWith({ lstatSync(target) {
    const stat = fs.lstatSync(target);
    if (typeof target === 'string' && target.endsWith('/latest.json')) {
      destinationChecks += 1;
      if (destinationChecks === 2) return new Proxy(stat, { get(object, key, receiver) {
        if (key === 'ino') return object.ino + 1;
        return Reflect.get(object, key, receiver);
      } });
    }
    return stat;
  } });
  const changedStore = createReportLatestStore({ fs: changedFs, path, notesDir: changed.notesDir });
  const oldRecord = changed.store.read(scope);
  expect(() => changedStore.publish(scope, validReport())).toThrow(expect.objectContaining({ code: 'REPORT_SAVE_FAILED' }));
  expect(changed.store.read(scope)).toEqual(oldRecord);

  const noIdentity = makeStore();
  let temporaryFd = null;
  const noIdentityFs = fsWith({
    openSync(target, ...args) {
      const fd = fs.openSync(target, ...args);
      if (typeof target === 'string' && target.includes('/.latest.')) temporaryFd = fd;
      return fd;
    },
    fstatSync(fd) {
      const stat = fs.fstatSync(fd);
      if (fd === temporaryFd) return new Proxy(stat, { get(object, key, receiver) {
        if (key === 'dev' || key === 'ino') return Number.NaN;
        return Reflect.get(object, key, receiver);
      } });
      return stat;
    }
  });
  const noIdentityStore = createReportLatestStore({ fs: noIdentityFs, path, notesDir: noIdentity.notesDir });
  expect(noIdentityStore.publish(scope, validReport()).status).toBe('saved');
  expect(noIdentity.store.read(scope).status).toBe('saved');
});

test('per-scope generation admission survives request completion ownership and permits independent scopes', async () => {
  const { store } = makeStore();
  let settle;
  const active = store.withGeneration(scope.id, () => new Promise(resolve => { settle = resolve; }));
  await Promise.resolve();
  await expect(store.withGeneration(scope.id, async () => 'second')).rejects.toMatchObject({ code: 'REPORT_GENERATION_IN_PROGRESS' });
  await expect(store.withGeneration('other-enclosure', async () => 'independent')).resolves.toBe('independent');
  settle('done');
  await expect(active).resolves.toBe('done');
  await expect(store.withGeneration(scope.id, async () => 'after-settle')).resolves.toBe('after-settle');
});

test('accepts a later admitted snapshot after clock rollback without ordering by mtime', () => {
  const { notesDir } = makeStore();
  let current = new Date('2026-10-15T12:00:00.000Z');
  const store = createReportLatestStore({ fs, path, notesDir, dateFactory: () => current });
  const first = store.publish(scope, validReport());
  current = new Date('2026-10-14T12:00:00.000Z');
  const next = store.publish(scope, validReport());
  expect(Date.parse(next.saved_at)).toBeLessThan(Date.parse(first.saved_at));
  expect(store.read(scope)).toEqual(next);
});

test('rejects invalid scope components before deriving a storage path', () => {
  const { store } = makeStore();
  expect(() => store.read({ id: '../primary', kind: 'enclosure' })).toThrow(expect.objectContaining({ code: 'REPORT_SCOPE_INVALID' }));
  expect(() => store.read({ id: 'fixture-enclosure', kind: 'demo' })).toThrow(expect.objectContaining({ code: 'REPORT_SCOPE_INVALID' }));
});

test('persists optional reportId as report_id in envelope when provided', () => {
  const { store } = makeStore();
  const report = validReport();
  const saved = store.publish(scope, report, { reportId: 'report-custom-id-99' });
  expect(saved.report_id).toBe('report-custom-id-99');
  const readBack = store.read(scope);
  expect(readBack.report_id).toBe('report-custom-id-99');
  expect(readBack).toEqual(saved);

  // Also support snake_case options.report_id
  const savedSnake = store.publish(scope, report, { report_id: 'report-snake-id' });
  expect(savedSnake.report_id).toBe('report-snake-id');
  expect(store.read(scope).report_id).toBe('report-snake-id');
});

test('legacy plain latest.json remains readable and is never rewritten on read', () => {
  const { store, latest } = makeStore();
  fs.mkdirSync(path.dirname(latest), { mode: 0o700 });
  const legacyRecord = {
    contract_version: 'keeper-report-latest-v1',
    scope,
    status: 'saved',
    saved_at: '2026-10-15T12:00:00.000Z',
    report: validReport()
  };
  const legacyBytes = Buffer.from(JSON.stringify(legacyRecord), 'utf8');
  writePrivate(latest, legacyBytes);

  const readBack = store.read(scope);
  expect(readBack).toEqual(legacyRecord);

  // Assert file on disk was NOT rewritten to compressed format
  const bytesAfterRead = fs.readFileSync(latest);
  expect(bytesAfterRead.equals(legacyBytes)).toBe(true);
});
