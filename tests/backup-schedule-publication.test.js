'use strict';

jest.mock('../lib/backup-capacity-preflight', () => ({
  ...jest.requireActual('../lib/backup-capacity-preflight'),
  assessFutureAllocations: jest.fn(jest.requireActual('../lib/backup-capacity-preflight').assessFutureAllocations)
}));
jest.mock('../lib/backup-destination-publication', () => {
  const actual = jest.requireActual('../lib/backup-destination-publication');
  return { ...actual, readOwnedFile: jest.fn(actual.readOwnedFile),
    inspectOwnedLeaf: jest.fn(actual.inspectOwnedLeaf), publishHardLink: jest.fn(actual.publishHardLink),
    removeOwnedLink: jest.fn(actual.removeOwnedLink) };
});

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { scheduledFileNames, scheduledReceiptDocument, validateScheduledReceiptBytes,
  publishScheduledAppArchive } = require('../lib/backup-schedule-publication');

const attemptId = '12345678-1234-4234-8234-123456789abc';
const cycleId = '12345678-1234-4234-8234-123456789abd';
const instant = '2026-01-01T00:00:00.000Z';
const publication = require('../lib/backup-destination-publication');
const capacity = require('../lib/backup-capacity-preflight');
const actualPublication = jest.requireActual('../lib/backup-destination-publication');
const actualCapacity = jest.requireActual('../lib/backup-capacity-preflight');

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scheduled-publish-'));
  const root = path.join(dir, 'destination');
  fs.mkdirSync(root, { mode: 0o700 });
  const stat = fs.statSync(root);
  const sourcePath = path.join(dir, 'source.zip');
  const source = Buffer.from('archive');
  fs.writeFileSync(sourcePath, source);
  return { dir, root, sourcePath, options: {
    destination: { id: 'test', kind: 'local', root, mount: null,
      expectedRoot: { dev: String(stat.dev), ino: String(stat.ino), uid: String(stat.uid), mode: 0o700 } },
    configRevision: 'a'.repeat(64), sourcePath, sourceSha256: crypto.createHash('sha256').update(source).digest('hex'),
    sourceBytes: source.length, cycleId, attemptId, scheduleDay: '2026-01-01',
    categories: ['notes'], generatedAt: instant
  } };
}

afterEach(() => {
  for (const name of ['readOwnedFile', 'inspectOwnedLeaf', 'publishHardLink', 'removeOwnedLink']) {
    publication[name].mockReset().mockImplementation(actualPublication[name]);
  }
  capacity.assessFutureAllocations.mockReset().mockImplementation(actualCapacity.assessFutureAllocations);
});

async function expectCode(fn, code) {
  try { await fn(); throw new Error('Expected failure'); } catch (error) { expect(error.code).toBe(code); }
}

test('validates canonical receipt and names', () => {
  const expected = { attemptId, cycleId, scheduleDay: '2026-01-01', destination: { id: 'a', kind: 'local' },
    destinationIdentity: { dev: 1, ino: 2, uid: 3, mode: 448 }, configRevision: 'a'.repeat(64),
    sourceSha256: 'b'.repeat(64), sourceBytes: 3, categories: ['notes'], generatedAt: instant,
    riskCondition: 'same-filesystem', verifiedAt: instant };
  const bytes = Buffer.from(`${JSON.stringify(scheduledReceiptDocument(expected))}\n`);
  expect(validateScheduledReceiptBytes(bytes, expected)).toMatchObject({ attempt_id: attemptId });
  expect(validateScheduledReceiptBytes(Buffer.from('{}'), expected)).toBeNull();
  expect(validateScheduledReceiptBytes(Buffer.from('bad'), expected)).toBeNull();
  expect(validateScheduledReceiptBytes(null, expected)).toBeNull();
  expect(scheduledFileNames(attemptId).archive).toContain(attemptId);
  expect(() => scheduledFileNames('bad')).toThrow();
});

test.each([
  ['cycleId', 'x'], ['attemptId', 'x'], ['scheduleDay', null], ['scheduleDay', 'bad'],
  ['configRevision', 'x'], ['sourceSha256', 'x'], ['sourceBytes', 0], ['categories', null],
  ['categories', []], ['generatedAt', 'bad'], ['sensorSnapshotTime', 'bad'],
  ['sourcePath', null], ['sourcePath', '']
])('rejects invalid %s', async (field, value) => {
  const f = fixture();
  try {
    await expectCode(() => publishScheduledAppArchive({ ...f.options, [field]: value }), 'BACKUP_DELIVERY_INVALID_INPUT');
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

test('rejects malformed and altered receipts', () => {
  const expected = { attemptId, cycleId, scheduleDay: '2026-01-01', destination: { id: 'a', kind: 'local' },
    destinationIdentity: { dev: 1, ino: 2, uid: 3, mode: 448, mountFingerprint: 'b'.repeat(64) },
    configRevision: 'a'.repeat(64), sourceSha256: 'b'.repeat(64), sourceBytes: 3,
    categories: ['notes'], generatedAt: instant, sensorSnapshotTime: instant,
    riskCondition: 'same-filesystem', verifiedAt: instant };
  const doc = scheduledReceiptDocument(expected);
  const encode = value => Buffer.from(`${JSON.stringify(value)}\n`);
  expect(validateScheduledReceiptBytes(Buffer.alloc(0), expected)).toBeNull();
  expect(validateScheduledReceiptBytes(Buffer.alloc(9000), expected)).toBeNull();
  expect(validateScheduledReceiptBytes(Buffer.from(JSON.stringify(doc)), expected)).toBeNull();
  for (const changed of [
    { ...doc, source: {} }, { ...doc, destination: {} },
    { ...doc, destination: { ...doc.destination, root_identity: {} } },
    { ...doc, verification: {} }, { ...doc, verification: { outcome: 'verified', verified_at: 1 } },
    { ...doc, verification: { outcome: 'verified', verified_at: 'bad' } },
    { ...doc, cycle_id: cycleId.replace('abd', 'abc') },
    { ...doc, source: { ...doc.source, categories: ['other'] } },
    { ...doc, destination: { ...doc.destination, root_identity: { ...doc.destination.root_identity, dev: '9' } } }
  ]) expect(validateScheduledReceiptBytes(encode(changed), expected)).toBeNull();
  expect(validateScheduledReceiptBytes(encode(doc), expected)).not.toBeNull();
});

test.each(['missing', 'directory', 'wrong-size', 'insufficient', 'aborted', 'mismatch', 'short-read', 'fenced', 'mid-abort', 'deadline'])(
  'cleans up on %s', async scenario => {
    const f = fixture();
    const options = { ...f.options };
    let fenceCalls = 0;
    let reads = 0;
    if (scenario === 'missing') options.sourcePath += '.missing';
    if (scenario === 'directory') options.sourcePath = f.dir;
    if (scenario === 'wrong-size') options.sourceBytes++;
    if (scenario === 'insufficient') capacity.assessFutureAllocations.mockReturnValue({ status: 'insufficient' });
    if (scenario === 'aborted') options.signal = { aborted: true };
    if (scenario === 'mismatch') options.sourceSha256 = 'a'.repeat(64);
    if (scenario === 'short-read') options.fs = { ...fs, readSync: (...args) => {
      if (args[2] === 0 && args[3] === f.options.sourceBytes && reads++ === 0) return 0;
      return fs.readSync(...args);
    } };
    if (scenario === 'fenced') options.checkFence = () => {
      if (++fenceCalls === 2) throw Object.assign(new Error('fenced'), { code: 'BACKUP_SCHEDULE_RESTORE_FENCED' });
    };
    if (scenario === 'mid-abort') options.onIntent = intent => {
      if (intent.phase === 'temp-owned') options.signal.aborted = true;
    };
    if (scenario === 'mid-abort') options.signal = { aborted: false };
    if (scenario === 'deadline') {
      let nowVal = 1000;
      options.nowFn = () => { nowVal += 500; return nowVal; };
      options.deadlineMs = 1800;
    }
    const codes = { missing: 'SOURCE_UNAVAILABLE', directory: 'SOURCE_UNAVAILABLE', 'wrong-size': 'SOURCE_UNAVAILABLE',
      insufficient: 'CAPACITY_INSUFFICIENT', aborted: 'CANCELLED', mismatch: 'SOURCE_MISMATCH',
      'short-read': 'SOURCE_MISMATCH', fenced: null, 'mid-abort': 'CANCELLED', deadline: null };
    try {
      const expectedCode = scenario === 'fenced'
        ? 'BACKUP_SCHEDULE_RESTORE_FENCED'
        : (scenario === 'deadline' ? 'BACKUP_SCHEDULE_APP_TIMEOUT' : `BACKUP_DELIVERY_${codes[scenario]}`);
      await expectCode(() => publishScheduledAppArchive(options), expectedCode);
      expect(fs.readdirSync(f.root)).toEqual([]);
    } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
  }
);

test('closes the writer before unlinking and preserves temp if close fails (both mismatch and normal syncAndClose)', async () => {
  for (const mismatch of [true, false]) {
    const f = fixture();
    let writer;
    const fakeFs = { ...fs, openSync: (...args) => {
      const fd = fs.openSync(...args);
      if (String(args[0]).endsWith('.tmp')) writer = fd;
      return fd;
    }, closeSync: fd => {
      if (fd === writer) { fs.closeSync(fd); throw new Error('close failed'); }
      return fs.closeSync(fd);
    } };
    try {
      const opts = mismatch ? { ...f.options, fs: fakeFs, sourceSha256: 'a'.repeat(64) } : { ...f.options, fs: fakeFs };
      await expectCode(() => publishScheduledAppArchive(opts), 'BACKUP_DELIVERY_CLOSE_UNCERTAIN');
      expect(fs.readdirSync(f.root)).toEqual([scheduledFileNames(attemptId).archiveTemp]);
    } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
  }
});

test('rejects readback mismatch and preserves published archive on later fault', async () => {
  for (const stage of ['temp', 'published']) {
    const f = fixture();
    let calls = 0;
    const readArchiveFn = async (ctx, leaf, identity, links, maxBytes, o) => {
      calls++;
      if (calls === (stage === 'temp' ? 1 : 2)) {
        return { identity, bytes: f.options.sourceBytes, sha256: '0'.repeat(64) };
      }
      return actualPublication.readOwnedFile({
        fs: ctx.fs, rootFd: ctx.session.fd, uid: ctx.uid, crypto: ctx.crypto,
        leaf, expectedIdentity: identity, expectedLinks: links, maxBytes
      });
    };
    try {
      await expectCode(() => publishScheduledAppArchive({ ...f.options, readArchiveFn }), 'BACKUP_DELIVERY_READBACK_UNCERTAIN');
      expect(fs.existsSync(path.join(f.root, scheduledFileNames(attemptId).archive))).toBe(stage === 'published');
      expect(fs.readdirSync(f.root).sort()).toEqual(
        stage === 'temp' ? [] : [scheduledFileNames(attemptId).archiveTemp, scheduledFileNames(attemptId).archive].sort()
      );
    } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
  }
});

test('revalidates destination placement and deadline/abort before receipt link and final success', async () => {
  const f = fixture();
  const movedRoot = path.join(f.dir, 'destination-moved');
  let reads = 0;
  publication.readOwnedFile.mockImplementation(args => {
    const result = actualPublication.readOwnedFile(args);
    reads++;
    if (reads === 1) fs.renameSync(f.root, movedRoot);
    return result;
  });
  try {
    await expectCode(() => publishScheduledAppArchive(f.options), 'BACKUP_DELIVERY_COMPLETION_UNCERTAIN');
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }

  // Abort firing during receipt yield after archive hardlink MUST surface BACKUP_DELIVERY_COMPLETION_UNCERTAIN (never retryable cancel!)
  const f2 = fixture();
  const signal = { aborted: false };
  publication.readOwnedFile.mockImplementation(args => {
    signal.aborted = true;
    return actualPublication.readOwnedFile(args);
  });
  try {
    await expectCode(() => publishScheduledAppArchive({ ...f2.options, signal }), 'BACKUP_DELIVERY_COMPLETION_UNCERTAIN');
    expect(fs.existsSync(path.join(f2.root, scheduledFileNames(attemptId).receipt))).toBe(false);
  } finally { fs.rmSync(f2.dir, { recursive: true, force: true }); }

  // Async archive readback detects short read, mode/ownership tamper, and close failure
  for (const mode of ['short-read', 'bad-mode', 'changed-final', 'close-fail']) {
    const f3 = fixture();
    let archiveReadFd;
    let readFstatCalls = 0;
    const fakeFs = {
      ...fs,
      openSync: (...args) => {
        const fd = fs.openSync(...args);
        if (String(args[0]).endsWith('.tmp') && (args[1] & fs.constants.O_WRONLY) === 0) archiveReadFd = fd;
        return fd;
      },
      fstatSync: (fd, ...args) => {
        const st = fs.fstatSync(fd, ...args);
        if (fd === archiveReadFd) {
          readFstatCalls++;
          if (mode === 'bad-mode' && readFstatCalls === 1) return { ...st, mode: 0o100644, isFile: () => true };
          if (mode === 'changed-final' && readFstatCalls === 2) return { ...st, ino: st.ino + 1, isFile: () => true };
        }
        return st;
      },
      readSync: (fd, ...args) => (mode === 'short-read' && fd === archiveReadFd ? 0 : fs.readSync(fd, ...args)),
      closeSync: fd => {
        fs.closeSync(fd);
        if (mode === 'close-fail' && fd === archiveReadFd) throw new Error('close failed');
      }
    };
    const expected = mode === 'short-read' ? 'BACKUP_DELIVERY_READBACK_UNCERTAIN'
      : (mode === 'close-fail' ? 'BACKUP_DELIVERY_CLOSE_UNCERTAIN' : 'BACKUP_DELIVERY_OWNERSHIP_UNCERTAIN');
    try {
      await expectCode(() => publishScheduledAppArchive({ ...f3.options, fs: fakeFs }), expected);
    } finally { fs.rmSync(f3.dir, { recursive: true, force: true }); }
  }
});

test.each(['conflict', 'missing-final', 'large-receipt', 'bad-temp-receipt', 'bad-final-receipt', 'cleanup'])(
  'handles injected %s fault', async stage => {
    const f = fixture();
    let reads = 0;
    if (stage === 'conflict') publication.publishHardLink.mockReturnValue({ published: false });
    if (stage === 'missing-final') publication.inspectOwnedLeaf.mockReturnValue({ present: false });
    if (stage === 'large-receipt') f.options.categories = ['x'.repeat(9000)];
    if (stage === 'bad-temp-receipt' || stage === 'bad-final-receipt') {
      publication.readOwnedFile.mockImplementation(args => {
        const result = actualPublication.readOwnedFile(args);
        reads++;
        return reads === (stage === 'bad-temp-receipt' ? 1 : 2)
          ? { ...result, content: Buffer.from('bad') } : result;
      });
    }
    if (stage === 'cleanup') {
      f.options.sourceSha256 = 'a'.repeat(64);
      publication.removeOwnedLink.mockImplementation(() => { throw new Error('cleanup failed'); });
    }
    const codes = { conflict: 'CONFLICT', 'missing-final': 'OWNERSHIP_UNCERTAIN',
      'large-receipt': 'FILESYSTEM_UNSUPPORTED', 'bad-temp-receipt': 'READBACK_UNCERTAIN',
      'bad-final-receipt': 'READBACK_UNCERTAIN', cleanup: 'COMPLETION_UNCERTAIN' };
    try {
      await expectCode(() => publishScheduledAppArchive(f.options), `BACKUP_DELIVERY_${codes[stage]}`);
    } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
  }
);

test.each([false, true])('rejects untrusted temporary descriptor (close fails: %s)', async failClose => {
  const f = fixture();
  let writer;
  const fakeFs = { ...fs, openSync: (...args) => {
    const fd = fs.openSync(...args);
    if (String(args[0]).endsWith('.tmp')) writer = fd;
    return fd;
  }, fstatSync: (fd, ...args) => {
    const stat = fs.fstatSync(fd, ...args);
    if (fd === writer) stat.isFile = () => false;
    return stat;
  }, closeSync: fd => {
    fs.closeSync(fd);
    if (fd === writer && failClose) throw new Error('close failed');
  } };
  try {
    await expectCode(() => publishScheduledAppArchive({ ...f.options, fs: fakeFs }),
      failClose ? 'BACKUP_DELIVERY_CLOSE_UNCERTAIN' : 'BACKUP_DELIVERY_COMPLETION_UNCERTAIN');
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

test('reports source descriptor close failure', async () => {
  const f = fixture();
  let sourceFd;
  const fakeFs = { ...fs, openSync: (...args) => {
    const fd = fs.openSync(...args);
    if (args[0] === f.sourcePath) sourceFd = fd;
    return fd;
  }, closeSync: fd => {
    fs.closeSync(fd);
    if (fd === sourceFd) throw new Error('close failed');
  } };
  try {
    await expectCode(() => publishScheduledAppArchive({ ...f.options, fs: fakeFs }), 'BACKUP_DELIVERY_CLOSE_UNCERTAIN');
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

test('publishes and verifies a real private archive', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scheduled-publish-'));
  try {
    const root = path.join(dir, 'destination');
    fs.mkdirSync(root, { mode: 0o700 });
    const stat = fs.statSync(root);
    const sourcePath = path.join(dir, 'source.zip');
    const source = Buffer.from('archive');
    fs.writeFileSync(sourcePath, source);
    const destination = { id: 'test', kind: 'local', root, mount: null,
      expectedRoot: { dev: String(stat.dev), ino: String(stat.ino), uid: String(stat.uid), mode: 0o700 } };
    const result = await publishScheduledAppArchive({ destination, configRevision: 'a'.repeat(64), sourcePath,
      sourceSha256: crypto.createHash('sha256').update(source).digest('hex'), sourceBytes: source.length,
      cycleId, attemptId, scheduleDay: '2026-01-01', categories: ['notes'], generatedAt: instant });
    expect(fs.readFileSync(path.join(root, result.archiveLeaf))).toEqual(source);
    expect(fs.existsSync(path.join(root, result.receiptLeaf))).toBe(true);

    // Multi-chunk (>1 MiB) async publication yields across chunks without blocking
    const bigSource = Buffer.alloc(1024 * 1024 + 64, 0x61);
    const bigPath = path.join(dir, 'big.zip');
    fs.writeFileSync(bigPath, bigSource);
    const bigAttempt = '22345678-1234-4234-8234-123456789abc';
    const bigRes = await publishScheduledAppArchive({ destination, configRevision: 'a'.repeat(64), sourcePath: bigPath,
      sourceSha256: crypto.createHash('sha256').update(bigSource).digest('hex'), sourceBytes: bigSource.length,
      cycleId, attemptId: bigAttempt, scheduleDay: '2026-01-01', categories: ['notes'], generatedAt: instant });
    expect(bigRes.bytes).toBe(bigSource.length);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
