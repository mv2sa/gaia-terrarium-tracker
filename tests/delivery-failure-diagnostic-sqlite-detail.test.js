'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  beginCommonSnapshot
} = require('../scripts/delivery/deploy-sqlite-snapshot');
const {
  SQLITE_FAILURE_PREFIX,
  attachFailureDiagnostic,
  createFailureDiagnostic,
  failureDiagnosticProperty,
  observedFailureStatus,
  projectFailureDiagnostic,
  projectFailureDiagnosticFrom,
  sqliteFailureFromChildOutput
} = require('../scripts/delivery/failure-diagnostic');
const { safeResult } = require('../scripts/delivery/cli-results');

const RUN_ID = '12345678-1234-4234-8234-123456789abc';
const roots = [];
const tempOs = { tmpdir: () => '/tmp' };
const tempPrefix = '/tmp/evergreen-sqlite-probe-';

afterEach(() => roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true })));

function legacySqliteDiagnostic(overrides = {}) {
  return {
    version: 1,
    domain: 'image-deployment',
    stage: 'sqlite-final-verification',
    cause: 'final-revalidation-failed',
    runId: RUN_ID,
    outcome: 'failed',
    exitCode: null,
    signal: null,
    cleanupCertain: false,
    ...overrides
  };
}

function detailedSqliteDiagnostic(overrides = {}) {
  return {
    ...legacySqliteDiagnostic(),
    probeLeg: 'source',
    sqliteReason: 'metadata-size-mismatch',
    inputRole: 'auth-main',
    ...overrides
  };
}

function snapshotFixture({ sharedParent = false, createAuthShm = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-diagnostic-detail-'));
  roots.push(root);
  fs.chmodSync(root, 0o700);
  const notesDir = path.join(root, 'notes');
  const authDir = path.join(notesDir, 'auth');
  const authorityDir = sharedParent ? authDir : path.join(root, 'authority');
  for (const directory of new Set([notesDir, authDir, authorityDir])) fs.mkdirSync(directory, { mode: 0o700 });
  const authDb = path.join(authDir, 'auth.db');
  const authWal = `${authDb}-wal`;
  const authShm = `${authDb}-shm`;
  const authJournal = `${authDb}-journal`;
  const authorityDb = path.join(authorityDir, 'sensor-authority.db');
  const authorityWal = `${authorityDb}-wal`;
  const authorityShm = `${authorityDb}-shm`;
  const authorityJournal = `${authorityDb}-journal`;
  fs.writeFileSync(authDb, 'synthetic auth database bytes', { mode: 0o600 });
  fs.writeFileSync(authWal, 'synthetic auth WAL bytes', { mode: 0o600 });
  if (createAuthShm) fs.writeFileSync(authShm, 'synthetic auth SHM bytes', { mode: 0o600 });
  fs.writeFileSync(authorityDb, 'synthetic authority database bytes', { mode: 0o600 });
  fs.writeFileSync(authorityWal, 'synthetic authority WAL bytes', { mode: 0o600 });
  return {
    root,
    authDir,
    authDb,
    authWal,
    authShm,
    authJournal,
    authorityDir,
    authorityDb,
    authorityWal,
    authorityShm,
    authorityJournal,
    config: { notesDir, sensorAuthorityDb: authorityDb, authorityState: 'enabled' }
  };
}

function cloneStat(stat, changes) {
  return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, changes);
}

function errorTag(error, name) {
  return Object.getOwnPropertyDescriptor(error, name)?.value;
}

function lstatOverlay(target, readTarget) {
  const injected = Object.create(fs);
  let armed = false;
  const touched = [];
  injected.lstatSync = (candidate, options) => {
    if (armed && candidate === target) {
      touched.push(candidate);
      return readTarget(options);
    }
    return fs.lstatSync(candidate, options);
  };
  return { fsImpl: injected, touched, arm() { armed = true; } };
}

function finalVerificationFailure(snapshot) {
  try { snapshot.finish(); } catch (error) { return error; }
  return null;
}

function beginCompleteSnapshot(value, options = {}) {
  const snapshot = beginCommonSnapshot({ config: value.config, ...options });
  try {
    for (const source of [value.authDb, value.authorityDb]) {
      const directory = snapshot.fsImpl.mkdtempSync(tempPrefix);
      const destination = path.join(directory, 'authority.db');
      snapshot.fsImpl.copyFileSync(source, destination);
      const wal = `${source}-wal`;
      if (snapshot.fsImpl.lstatSync(wal)) snapshot.fsImpl.copyFileSync(wal, `${destination}-wal`);
      if (source === value.authDb) snapshot.fsImpl.rmSync(directory, { recursive: true, force: true });
    }
    return snapshot;
  } catch (error) {
    try { snapshot.close(); } catch (_) { /* Preserve the primary fixture failure. */ }
    throw error;
  }
}

function expectSnapshotDiagnostic(error, reason, role) {
  expect(error).toBeInstanceOf(Error);
  expect(error.message).toBe('SQLite snapshot refused.');
  expect(errorTag(error, 'deliverySnapshotFailureStage')).toBe('final-verification');
  expect(errorTag(error, 'deliverySnapshotFailureReason')).toBe(reason);
  expect(errorTag(error, 'deliverySnapshotInputRole')).toBe(role);
  expect(Object.keys(error)).not.toContain('deliverySnapshotFailureReason');
  expect(Object.keys(error)).not.toContain('deliverySnapshotInputRole');
}

test('SQLite detail group is complete, enum-closed, and restricted to final verification', () => {
  const detail = detailedSqliteDiagnostic();
  expect(projectFailureDiagnostic(detail)).toEqual(detail);
  const { version, ...fields } = detail;
  expect(createFailureDiagnostic(fields)).toEqual(detail);
  expect(projectFailureDiagnostic(legacySqliteDiagnostic())).toEqual(legacySqliteDiagnostic());

  const partial = { ...detail };
  delete partial.inputRole;
  expect(projectFailureDiagnostic(partial)).toBeNull();
  expect(projectFailureDiagnostic({ ...detail, sqliteReason: 'private-path' })).toBeNull();
  expect(projectFailureDiagnostic({ ...detail, inputRole: 'auth-private-file' })).toBeNull();
  expect(projectFailureDiagnostic({ ...detail, probeLeg: 'backward' })).toBeNull();
  expect(projectFailureDiagnostic({ ...detail, stage: 'local-image-inspection', cause: 'unknown' })).toBeNull();
});

test('legacy SQLite markers normalize to unknown and detailed child legs must match the trusted caller', () => {
  const status = { outcome: 'nonzero', exitCode: 23, signal: null };
  const legacy = `${SQLITE_FAILURE_PREFIX}${JSON.stringify(legacySqliteDiagnostic())}`;
  expect(sqliteFailureFromChildOutput(legacy, { runId: RUN_ID, status, probeLeg: 'target' })).toEqual({
    ...legacySqliteDiagnostic(),
    outcome: 'nonzero',
    exitCode: 23,
    probeLeg: 'unknown',
    sqliteReason: 'unknown',
    inputRole: 'unknown'
  });

  const detail = detailedSqliteDiagnostic();
  const output = `${SQLITE_FAILURE_PREFIX}${JSON.stringify(detail)}`;
  expect(sqliteFailureFromChildOutput(output, { runId: RUN_ID, status, probeLeg: 'source' })).toEqual({
    ...detail,
    outcome: 'nonzero',
    exitCode: 23
  });
  expect(sqliteFailureFromChildOutput(`${SQLITE_FAILURE_PREFIX}${JSON.stringify(detail, null, 2)}`,
    { runId: RUN_ID, status, probeLeg: 'source' })).toBeNull();
  expect(sqliteFailureFromChildOutput(output, {
    runId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', status, probeLeg: 'source'
  })).toBeNull();
  expect(sqliteFailureFromChildOutput(output, {
    runId: RUN_ID, status: { outcome: 'signaled', exitCode: null, signal: 'SIGTERM' }, probeLeg: 'source'
  })).toMatchObject({ outcome: 'signaled', exitCode: null, signal: 'SIGTERM', probeLeg: 'source' });
  expect(sqliteFailureFromChildOutput(output, { runId: RUN_ID, status, probeLeg: 'target' })).toBeNull();
  expect(sqliteFailureFromChildOutput(output, { runId: RUN_ID, status })).toBeNull();
  expect(sqliteFailureFromChildOutput(`${SQLITE_FAILURE_PREFIX}${'x'.repeat(4097)}`, { runId: RUN_ID, status })).toBeNull();
});

test('sealed verification ignores live content size changes after acquisition', () => {
  const value = snapshotFixture();
  const injected = Object.create(fs);
  let armed = false;
  const observedInputs = [];
  injected.lstatSync = (candidate, options) => {
    const stat = fs.lstatSync(candidate, options);
    if (!armed || ![value.authDb, value.authWal, value.authorityDb, value.authorityWal].includes(candidate)) return stat;
    observedInputs.push(candidate);
    return candidate === value.authDb ? cloneStat(stat, { size: stat.size + 1n }) : stat;
  };

  let snapshot;
  try {
    snapshot = beginCompleteSnapshot(value, { fsImpl: injected, osImpl: tempOs });
    armed = true;
    expect(() => snapshot.finish()).not.toThrow();
    expect(observedInputs).toContain(value.authDb);
  } finally {
    snapshot?.close();
  }
});

test.each([
  ['device on auth main', 'authDb', 'metadata-dev-mismatch', 'auth-main', stat => ({ dev: stat.dev + 1n })],
  ['inode on auth WAL', 'authWal', 'metadata-ino-mismatch', 'auth-wal', stat => ({ ino: stat.ino + 1n })],
  ['mode on authority main', 'authorityDb', 'metadata-mode-mismatch', 'authority-main', stat => ({ mode: stat.mode ^ 0o100n })],
  ['uid on auth WAL', 'authWal', 'metadata-uid-mismatch', 'auth-wal', stat => ({ uid: stat.uid + 1n })],
  ['gid on authority WAL', 'authorityWal', 'metadata-gid-mismatch', 'authority-wal', stat => ({ gid: stat.gid + 1n })],
  ['link count on auth main', 'authDb', 'metadata-nlink-mismatch', 'auth-main', stat => ({ nlink: stat.nlink + 1n })]
])('final verification attributes %s to its first changed metadata field', (_label, targetKey, reason, role, change) => {
  const value = snapshotFixture();
  const target = value[targetKey];
  const before = fs.readFileSync(target);
  const overlay = lstatOverlay(target, options => {
    const stat = fs.lstatSync(target, options);
    return cloneStat(stat, change(stat));
  });
  let snapshot;
  try {
    snapshot = beginCompleteSnapshot(value, { fsImpl: overlay.fsImpl, osImpl: tempOs });
    overlay.arm();
    expectSnapshotDiagnostic(finalVerificationFailure(snapshot), reason, role);
    expect(overlay.touched).toEqual([target]);
    expect(fs.readFileSync(target)).toEqual(before);
  } finally {
    snapshot?.close();
  }
});

test.each([
  ['size', 'authDb', stat => ({ size: stat.size + 1n })],
  ['mtime', 'authorityWal', stat => ({ mtimeNs: stat.mtimeNs + 1n })],
  ['ctime', 'authDb', stat => ({ ctimeNs: stat.ctimeNs + 1n })]
])('post-seal live %s changes do not invalidate the coherent private copy', (_label, targetKey, change) => {
  const value = snapshotFixture();
  const target = value[targetKey];
  const overlay = lstatOverlay(target, options => {
    const stat = fs.lstatSync(target, options);
    return cloneStat(stat, change(stat));
  });
  let snapshot;
  try {
    snapshot = beginCompleteSnapshot(value, { fsImpl: overlay.fsImpl, osImpl: tempOs });
    overlay.arm();
    expect(() => snapshot.finish()).not.toThrow();
    expect(overlay.touched).toContain(target);
  } finally {
    snapshot?.close();
  }
});

test('invalid input metadata and changed file type receive fixed reasons without reading replacements', () => {
  const invalid = snapshotFixture();
  const invalidBytes = fs.readFileSync(invalid.authDb);
  const invalidOverlay = lstatOverlay(invalid.authDb, options => {
    const stat = fs.lstatSync(invalid.authDb, options);
    return cloneStat(stat, { size: 'invalid-size' });
  });
  let invalidSnapshot;
  try {
    invalidSnapshot = beginCompleteSnapshot(invalid, { fsImpl: invalidOverlay.fsImpl, osImpl: tempOs });
    invalidOverlay.arm();
    expectSnapshotDiagnostic(finalVerificationFailure(invalidSnapshot), 'metadata-invalid', 'auth-main');
    expect(fs.readFileSync(invalid.authDb)).toEqual(invalidBytes);
  } finally {
    invalidSnapshot?.close();
  }

  const typed = snapshotFixture();
  const typedBytes = fs.readFileSync(typed.authDb);
  const typedOverlay = lstatOverlay(typed.authDb, options => fs.lstatSync(typed.authDir, options));
  let typedSnapshot;
  try {
    typedSnapshot = beginCompleteSnapshot(typed, { fsImpl: typedOverlay.fsImpl, osImpl: tempOs });
    typedOverlay.arm();
    expectSnapshotDiagnostic(finalVerificationFailure(typedSnapshot), 'type-mismatch', 'auth-main');
    expect(fs.readFileSync(typed.authDb)).toEqual(typedBytes);
  } finally {
    typedSnapshot?.close();
  }
});

test.each([
  ['auth shared-memory', 'authShm', 'authDb', 'auth-shm'],
  ['auth rollback journal', 'authJournal', 'authDb', 'auth-journal'],
  ['authority shared-memory', 'authorityShm', 'authorityDb', 'authority-shm'],
  ['authority rollback journal', 'authorityJournal', 'authorityDb', 'authority-journal']
])('new %s input is a presence mismatch with its fixed role', (_label, sidecarKey, witnessKey, role) => {
  const value = snapshotFixture();
  const sidecar = value[sidecarKey], witness = value[witnessKey];
  const before = fs.readFileSync(witness);
  const overlay = lstatOverlay(sidecar, options => fs.lstatSync(witness, options));
  let snapshot;
  try {
    snapshot = beginCompleteSnapshot(value, { fsImpl: overlay.fsImpl, osImpl: tempOs });
    overlay.arm();
    expectSnapshotDiagnostic(finalVerificationFailure(snapshot), 'presence-mismatch', role);
    expect(overlay.touched).toEqual([sidecar]);
    expect(fs.existsSync(sidecar)).toBe(false);
    expect(fs.readFileSync(witness)).toEqual(before);
  } finally {
    snapshot?.close();
  }
});

test('a disappeared main input is attributed as a presence mismatch without deleting its bytes', () => {
  const value = snapshotFixture();
  const before = fs.readFileSync(value.authorityDb);
  const overlay = lstatOverlay(value.authorityDb, () => { const error = new Error('synthetic absence'); error.code = 'ENOENT'; throw error; });
  let snapshot;
  try {
    snapshot = beginCompleteSnapshot(value, { fsImpl: overlay.fsImpl, osImpl: tempOs });
    overlay.arm();
    expectSnapshotDiagnostic(finalVerificationFailure(snapshot), 'presence-mismatch', 'authority-main');
    expect(overlay.touched).toEqual([value.authorityDb]);
    expect(fs.readFileSync(value.authorityDb)).toEqual(before);
  } finally {
    snapshot?.close();
  }
});

test.each([
  ['auth', false, 'authDir', 'auth-parent', stat => ({ size: stat.size + 1n })],
  ['authority', false, 'authorityDir', 'authority-parent', stat => ({ gid: stat.gid + 1n })],
  ['deduplicated', true, 'authDir', 'shared-parent', stat => ({ mode: stat.mode ^ 0o100n })]
])('%s parent metadata mismatch retains its fixed parent role', (_label, sharedParent, targetKey, role, change) => {
  const value = snapshotFixture({ sharedParent });
  const target = value[targetKey];
  const overlay = lstatOverlay(target, options => {
    const stat = fs.lstatSync(target, options);
    return cloneStat(stat, change(stat));
  });
  let snapshot;
  try {
    snapshot = beginCompleteSnapshot(value, { fsImpl: overlay.fsImpl, osImpl: tempOs });
    overlay.arm();
    const reason = role === 'auth-parent' ? 'metadata-size-mismatch'
      : role === 'authority-parent' ? 'metadata-gid-mismatch' : 'metadata-mode-mismatch';
    expectSnapshotDiagnostic(finalVerificationFailure(snapshot), reason, role);
    expect(overlay.touched).toEqual([target]);
  } finally {
    snapshot?.close();
  }
});

test('scratch ancestor metadata is attributed without consulting a path-derived role', () => {
  const value = snapshotFixture();
  const overlay = lstatOverlay('/tmp', options => {
    const stat = fs.lstatSync('/tmp', options);
    return cloneStat(stat, { gid: stat.gid + 1n });
  });
  let snapshot;
  try {
    snapshot = beginCompleteSnapshot(value, { fsImpl: overlay.fsImpl, osImpl: tempOs });
    overlay.arm();
    expectSnapshotDiagnostic(finalVerificationFailure(snapshot), 'metadata-gid-mismatch', 'scratch-parent');
    expect(overlay.touched).toEqual(['/tmp']);
  } finally {
    snapshot?.close();
  }
});

test('a canonical parent path change is diagnosed before reading any input', () => {
  const value = snapshotFixture();
  const injected = Object.create(fs);
  let armed = false;
  const changedPaths = [];
  injected.realpathSync = (candidate, ...args) => {
    if (armed && candidate === value.authDir) {
      changedPaths.push(candidate);
      return path.join(value.root, 'different-auth-path');
    }
    return fs.realpathSync(candidate, ...args);
  };
  let snapshot;
  try {
    snapshot = beginCompleteSnapshot(value, { fsImpl: injected, osImpl: tempOs });
    armed = true;
    expectSnapshotDiagnostic(finalVerificationFailure(snapshot), 'canonical-path-mismatch', 'auth-parent');
    expect(changedPaths).toEqual([value.authDir]);
  } finally {
    snapshot?.close();
  }
});

test.each([
  ['invalid', 'clock-invalid', 'not-a-clock', {}],
  ['backwards', 'clock-backwards', -1n, {}],
  ['elapsed limit', 'elapsed-limit', 1000001n, { maxElapsedMs: 1 }]
])('final clock %s is attributed without masking the refusal', (_label, reason, finalReading, limits) => {
  const value = snapshotFixture();
  let reading = 0n;
  let snapshot;
  try {
    snapshot = beginCompleteSnapshot(value, { osImpl: tempOs, clock: () => reading, limits });
    reading = finalReading;
    expectSnapshotDiagnostic(finalVerificationFailure(snapshot), reason, 'unknown');
  } finally {
    snapshot?.close();
  }
});

test('unexpected final observation errors retain their identity and receive only a fixed observation reason', () => {
  const value = snapshotFixture();
  const primary = new Error('SYNTHETIC_PRIVATE_OBSERVATION_SENTINEL');
  const injected = Object.create(fs);
  let armed = false;
  injected.realpathSync = (candidate, ...args) => {
    if (armed && candidate === value.authDir) throw primary;
    return fs.realpathSync(candidate, ...args);
  };
  let snapshot;
  try {
    snapshot = beginCompleteSnapshot(value, { fsImpl: injected, osImpl: tempOs });
    armed = true;
    const failure = finalVerificationFailure(snapshot);
    expect(failure).toBe(primary);
    expect(errorTag(failure, 'deliverySnapshotFailureReason')).toBe('observation-failed');
    expect(errorTag(failure, 'deliverySnapshotInputRole')).toBe('auth-parent');
  } finally {
    snapshot?.close();
  }
});

test('frozen observation errors cannot be replaced when diagnostic tags cannot be attached', () => {
  const value = snapshotFixture();
  const primary = Object.freeze(new Error('SYNTHETIC_FROZEN_OBSERVATION_SENTINEL'));
  const injected = Object.create(fs);
  let armed = false;
  injected.realpathSync = (candidate, ...args) => {
    if (armed && candidate === value.authDir) throw primary;
    return fs.realpathSync(candidate, ...args);
  };
  let snapshot;
  try {
    snapshot = beginCompleteSnapshot(value, { fsImpl: injected, osImpl: tempOs });
    armed = true;
    const failure = finalVerificationFailure(snapshot);
    expect(failure).toBe(primary);
    expect(Object.getOwnPropertyDescriptor(failure, 'deliverySnapshotFailureReason')).toBeUndefined();
    expect(Object.getOwnPropertyDescriptor(failure, 'deliverySnapshotFailureStage')).toBeUndefined();
  } finally {
    snapshot?.close();
  }
});

test('SHM size and timestamps remain outside the existing comparator', () => {
  const value = snapshotFixture({ createAuthShm: true });
  const before = fs.readFileSync(value.authShm);
  const overlay = lstatOverlay(value.authShm, options => {
    const stat = fs.lstatSync(value.authShm, options);
    return cloneStat(stat, { size: stat.size + 1n, mtimeNs: stat.mtimeNs + 1n, ctimeNs: stat.ctimeNs + 1n });
  });
  let snapshot;
  try {
    snapshot = beginCompleteSnapshot(value, { fsImpl: overlay.fsImpl, osImpl: tempOs });
    overlay.arm();
    expect(() => snapshot.finish()).not.toThrow();
    expect(overlay.touched).toEqual([value.authShm]);
    expect(fs.readFileSync(value.authShm)).toEqual(before);
  } finally {
    snapshot?.close();
  }
});

test.each([
  ['auth', false, 'authDir', 'auth-parent', stat => ({ size: stat.size + 1n }), 'metadata-size-mismatch'],
  ['authority', false, 'authorityDir', 'authority-parent', stat => ({ gid: stat.gid + 1n }), 'metadata-gid-mismatch'],
  ['deduplicated', true, 'authDir', 'shared-parent', stat => ({ mode: stat.mode ^ 0o100n }), 'metadata-mode-mismatch']
])('%s parent groups receive only their trusted role', (_label, sharedParent, targetKey, role, change, reason) => {
  const value = snapshotFixture({ sharedParent });
  const target = value[targetKey];
  const overlay = lstatOverlay(target, options => {
    const stat = fs.lstatSync(target, options);
    return cloneStat(stat, change(stat));
  });
  let snapshot;
  try {
    snapshot = beginCompleteSnapshot(value, { fsImpl: overlay.fsImpl, osImpl: tempOs });
    overlay.arm();
    expectSnapshotDiagnostic(finalVerificationFailure(snapshot), reason, role);
    expect(overlay.touched).toEqual([target]);
  } finally {
    snapshot?.close();
  }
});

test('scratch-parent diagnostic role comes from the fixed scratch-root specification', () => {
  const value = snapshotFixture();
  const overlay = lstatOverlay('/tmp', options => {
    const stat = fs.lstatSync('/tmp', options);
    return cloneStat(stat, { gid: stat.gid + 1n });
  });
  let snapshot;
  try {
    snapshot = beginCompleteSnapshot(value, { fsImpl: overlay.fsImpl, osImpl: tempOs });
    overlay.arm();
    expectSnapshotDiagnostic(finalVerificationFailure(snapshot), 'metadata-gid-mismatch', 'scratch-parent');
    expect(overlay.touched).toEqual(['/tmp']);
  } finally {
    snapshot?.close();
  }
});

test('diagnostic carrier and status projection reject proxies before invoking traps', () => {
  const localImageDiagnostic = createFailureDiagnostic({
    domain: 'image-deployment',
    stage: 'local-image-inspection',
    cause: 'unknown',
    runId: RUN_ID,
    outcome: 'failed',
    exitCode: null,
    signal: null,
    cleanupCertain: false
  });
  let traps = 0;
  const hostile = new Proxy({}, {
    ownKeys() { traps++; throw new Error('proxy ownKeys trap'); },
    getOwnPropertyDescriptor() { traps++; throw new Error('proxy descriptor trap'); },
    getPrototypeOf() { traps++; throw new Error('proxy prototype trap'); },
    defineProperty() { traps++; throw new Error('proxy define trap'); }
  });

  expect(projectFailureDiagnosticFrom(hostile)).toBeNull();
  expect(failureDiagnosticProperty(hostile)).toMatchObject({ present: true, valid: false });
  expect(observedFailureStatus(hostile)).toEqual({ outcome: 'failed', exitCode: null, signal: null });
  expect(attachFailureDiagnostic(hostile, localImageDiagnostic)).toBe(false);
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  expect(projectFailureDiagnosticFrom(revoked.proxy)).toBeNull();
  expect(observedFailureStatus(revoked.proxy)).toEqual({ outcome: 'failed', exitCode: null, signal: null });
  expect(traps).toBe(0);
});

test('SQLite detail fields participate in same-primary replacement protection', () => {
  const primary = detailedSqliteDiagnostic();
  const cleanup = { ...primary, sqliteReason: 'metadata-mode-mismatch' };
  const error = new Error('synthetic refusal');
  expect(attachFailureDiagnostic(error, primary)).toBe(true);
  expect(attachFailureDiagnostic(error, cleanup, { replaceSamePrimary: true })).toBe(false);
  expect(projectFailureDiagnosticFrom(error)).toEqual(primary);
});

test('hostile and non-data SQLite detail fields are rejected without executing user properties', () => {
  const detail = detailedSqliteDiagnostic();
  let getterCalls = 0, toJSONCalls = 0, proxyTraps = 0;
  const accessor = { ...detail };
  Object.defineProperty(accessor, 'sqliteReason', {
    enumerable: true,
    get() { getterCalls++; throw new Error('PRIVATE_REASON_GETTER_SENTINEL'); }
  });
  const nonEnumerable = { ...detail };
  Object.defineProperty(nonEnumerable, 'inputRole', { value: 'auth-main', enumerable: false });
  const inherited = Object.assign(Object.create({ probeLeg: 'source' }), legacySqliteDiagnostic());
  const withToJSON = { ...detail, toJSON() { toJSONCalls++; throw new Error('PRIVATE_TOJSON_SENTINEL'); } };
  const proxy = new Proxy(detail, {
    ownKeys() { proxyTraps++; throw new Error('proxy keys trap'); },
    getOwnPropertyDescriptor() { proxyTraps++; throw new Error('proxy descriptor trap'); }
  });

  expect(projectFailureDiagnostic(accessor)).toBeNull();
  expect(projectFailureDiagnostic(nonEnumerable)).toBeNull();
  expect(projectFailureDiagnostic(inherited)).toBeNull();
  expect(projectFailureDiagnostic(withToJSON)).toBeNull();
  expect(projectFailureDiagnostic(proxy)).toBeNull();
  expect(getterCalls).toBe(0);
  expect(toJSONCalls).toBe(0);
  expect(proxyTraps).toBe(0);
  expect(attachFailureDiagnostic(Object.freeze(new Error('frozen')), detail)).toBe(false);

  const publicResult = safeResult({ ok: false, code: 'DEPLOY_FAILED', failureDiagnostic: detail }, 'deploy plan');
  expect(publicResult.failureDiagnostic).toEqual(detail);
  expect(JSON.stringify(publicResult)).not.toContain('PRIVATE_');
});

test('SQLite parser rejects hostile status objects without running traps', () => {
  const detail = detailedSqliteDiagnostic();
  const output = `${SQLITE_FAILURE_PREFIX}${JSON.stringify(detail)}`;
  let traps = 0;
  const status = new Proxy({}, {
    getOwnPropertyDescriptor() { traps++; throw new Error('status descriptor trap'); },
    ownKeys() { traps++; throw new Error('status keys trap'); }
  });
  expect(sqliteFailureFromChildOutput(output, { runId: RUN_ID, status, probeLeg: 'source' }))
    .toMatchObject({ probeLeg: 'source', outcome: 'failed', sqliteReason: 'metadata-size-mismatch', inputRole: 'auth-main' });
  expect(traps).toBe(0);
});
