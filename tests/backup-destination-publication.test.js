'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const { createBackupDestinationService } = require('../lib/services/backup-destinations');
const { assessFutureAllocations } = require('../lib/backup-capacity-preflight');
const {
  MAX_RECEIPT_BYTES, createOwnedTemp, writeAll, syncAndClose, readOwnedFile,
  inspectOwnedLeaf, inspectReceipt, publishHardLink, removeOwnedLink, syncDirectory, fileNames,
  identityFromStat, sameObject, sameState, mapFsError, safeCode, publicationError,
  archiveLeaf, archiveTempLeaf, receiptLeaf, receiptTempLeaf
} = require('../lib/backup-destination-publication');
const { createFixtureRoot, createDirectory, createConfig, createMemoryBackupDestinationJournal,
  prepareService, waitForAttempt, deliveryPath, assertTempIdentitySizeFault,
  assertArchiveTempReadbackFault, assertReceiptReadbackFaults, assertProviderRefusalAndClosureFaults,
  assertReceiptTempIdentityFault, assertDestinationRootCloseFault, removeFixtureRoot } =
  require('./helpers/backup-destinations-backend-fixture');

const ATTEMPT = '00000000-0000-4000-8000-000000000201';

function throwingFs(overrides) {
  return new Proxy(fs, { get(target, key) {
    if (Object.hasOwn(overrides, key)) return overrides[key];
    const value = target[key];
    return typeof value === 'function' ? value.bind(target) : value;
  } });
}

test('bounded temp copy is independently read back, hard-link published create-only, and directory-synced', () => {
  const root = createFixtureRoot('publication-happy');
  let session;
  try {
    const destination = createDirectory(root, 'destination');
    createDirectory(root, 'notes'); createDirectory(root, 'source');
    session = createConfig(root, destination).config.openDestination(createConfig(root, destination).snapshot.destinations[0]);
    const names = fileNames(ATTEMPT);
    const content = Buffer.alloc(192 * 1024 + 17);
    for (let index = 0; index < content.length; index++) content[index] = (index * 31) % 251;
    const expectedHash = crypto.createHash('sha256').update(content).digest('hex');
    const temp = createOwnedTemp({ fs, rootFd: session.fd, attemptId: ATTEMPT });
    expect(temp.identity).toMatchObject({ uid: process.getuid(), mode: 0o600, nlink: 1, size: 0 });
    expect(writeAll({ fs, fd: temp.fd, bytes: content.subarray(0, 100_000) })).toBe(100_000);
    expect(writeAll({ fs, fd: temp.fd, bytes: content.subarray(100_000) })).toBe(content.length - 100_000);
    syncAndClose({ fs, fd: temp.fd });
    const copied = inspectOwnedLeaf({ fs, rootFd: session.fd, leaf: names.archiveTemp,
      expectedIdentity: temp.identity, uid: process.getuid(), allowedLinks: [1], maxBytes: content.length });
    const tempRead = readOwnedFile({ fs, rootFd: session.fd, leaf: names.archiveTemp,
      expectedIdentity: copied.identity, uid: process.getuid(), maxBytes: content.length,
      expectedLinks: [1], crypto });
    expect(tempRead).toMatchObject({ bytes: content.length, sha256: expectedHash });

    const typedTemp = createOwnedTemp({ fs, rootFd: session.fd, attemptId: '00000000-0000-4000-8000-000000000209' });
    const typedBytes = new Uint8Array([0x43, 0x30, 0x39]);
    expect(writeAll({ fs, fd: typedTemp.fd, bytes: typedBytes })).toBe(typedBytes.byteLength);
    syncAndClose({ fs, fd: typedTemp.fd });
    const typedIdentity = inspectOwnedLeaf({ fs, rootFd: session.fd, leaf: typedTemp.leaf,
      expectedIdentity: typedTemp.identity, uid: process.getuid(), allowedLinks: [1] }).identity;
    expect(readOwnedFile({ fs, rootFd: session.fd, leaf: typedTemp.leaf, expectedIdentity: typedIdentity,
      uid: process.getuid(), maxBytes: 16, expectedLinks: [1], crypto })).toMatchObject({
      bytes: typedBytes.byteLength,
      sha256: crypto.createHash('sha256').update(Buffer.from(typedBytes)).digest('hex')
    });
    removeOwnedLink({ fs, rootFd: session.fd, leaf: typedTemp.leaf,
      expectedIdentity: typedIdentity, uid: process.getuid(), allowedLinks: [1] });

    const published = publishHardLink({ fs, rootFd: session.fd, sourceLeaf: names.archiveTemp,
      finalLeaf: names.archive, expectedIdentity: copied.identity, uid: process.getuid() });
    expect(published).toMatchObject({ published: true, replayed: false });
    expect(published.identity.nlink).toBe(2);
    expect(publishHardLink({ fs, rootFd: session.fd, sourceLeaf: names.archiveTemp,
      finalLeaf: names.archive, expectedIdentity: copied.identity, uid: process.getuid() }))
      .toMatchObject({ published: true, replayed: true });
    const finalRead = readOwnedFile({ fs, rootFd: session.fd, leaf: names.archive,
      expectedIdentity: published.identity, uid: process.getuid(), maxBytes: content.length,
      expectedLinks: [2], crypto });
    expect(finalRead).toMatchObject({ bytes: content.length, sha256: expectedHash });
    removeOwnedLink({ fs, rootFd: session.fd, leaf: names.archiveTemp,
      expectedIdentity: published.identity, uid: process.getuid(), allowedLinks: [2] });
    syncDirectory({ fs, rootFd: session.fd });
    const durable = inspectOwnedLeaf({ fs, rootFd: session.fd, leaf: names.archive,
      expectedIdentity: published.identity, uid: process.getuid(), allowedLinks: [1], maxBytes: content.length });
    expect(durable.identity.nlink).toBe(1);
    expect(fs.readFileSync(path.join(destination, names.archive))).toEqual(content);
    session.assertPlacement();
    content.fill(0);
  } finally {
    if (session) session.close();
    removeFixtureRoot(root);
  }
});

test('exclusive temp creation and hard-link publication preserve foreign files', () => {
  const root = createFixtureRoot('publication-noclobber');
  let session;
  try {
    const destination = createDirectory(root, 'destination');
    createDirectory(root, 'notes'); createDirectory(root, 'source');
    const config = createConfig(root, destination);
    session = config.config.openDestination(config.snapshot.destinations[0]);
    const names = fileNames(ATTEMPT);
    const tempName = path.join(destination, names.archiveTemp);
    fs.writeFileSync(tempName, 'foreign-temp', { flag: 'wx', mode: 0o600 });
    expect(() => createOwnedTemp({ fs, rootFd: session.fd, attemptId: ATTEMPT }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_CONFLICT' }));
    const foreign = Buffer.from('foreign-final');
    const finalName = path.join(destination, names.archive);
    fs.writeFileSync(finalName, foreign, { flag: 'wx', mode: 0o600 });
    const own = createOwnedTemp({ fs, rootFd: session.fd, attemptId: '00000000-0000-4000-8000-000000000202' });
    writeAll({ fs, fd: own.fd, bytes: Buffer.from('owned') });
    syncAndClose({ fs, fd: own.fd });
    const ownLeaf = 'backup-delivery-00000000-0000-4000-8000-000000000202.tmp';
    const current = inspectOwnedLeaf({ fs, rootFd: session.fd, leaf: ownLeaf,
      expectedIdentity: own.identity, uid: process.getuid(), allowedLinks: [1] });
    expect(publishHardLink({ fs, rootFd: session.fd, sourceLeaf: ownLeaf, finalLeaf: names.archive,
      expectedIdentity: current.identity, uid: process.getuid() })).toMatchObject({ published: false, conflict: true });
    expect(fs.readFileSync(finalName)).toEqual(foreign);
    removeOwnedLink({ fs, rootFd: session.fd, leaf: ownLeaf, expectedIdentity: own.identity,
      uid: process.getuid(), allowedLinks: [1] });
    expect(fs.readFileSync(tempName, 'utf8')).toBe('foreign-temp');
  } finally {
    if (session) session.close();
    removeFixtureRoot(root);
  }
});

test('bounded receipt reader enforces its cap and exact private-file ownership', () => {
  const root = createFixtureRoot('publication-receipt');
  let session;
  try {
    const destination = createDirectory(root, 'destination');
    createDirectory(root, 'notes'); createDirectory(root, 'source');
    const config = createConfig(root, destination);
    session = config.config.openDestination(config.snapshot.destinations[0]);
    const names = fileNames(ATTEMPT);
    const temp = createOwnedTemp({ fs, rootFd: session.fd, attemptId: ATTEMPT, purpose: 'receipt' });
    const receipt = Buffer.from(JSON.stringify({ version: 1, attempt_id: ATTEMPT }) + '\n');
    writeAll({ fs, fd: temp.fd, bytes: receipt });
    syncAndClose({ fs, fd: temp.fd });
    const actual = inspectOwnedLeaf({ fs, rootFd: session.fd, leaf: names.receiptTemp,
      expectedIdentity: temp.identity, uid: process.getuid(), maxBytes: MAX_RECEIPT_BYTES });
    const linked = publishHardLink({ fs, rootFd: session.fd, sourceLeaf: names.receiptTemp,
      finalLeaf: names.receipt, expectedIdentity: actual.identity, uid: process.getuid() });
    const read = inspectReceipt({ fs, rootFd: session.fd, leaf: names.receipt,
      expectedIdentity: linked.identity, uid: process.getuid() });
    expect(read.content).toEqual(receipt);
    read.content.fill(0);
    expect(() => readOwnedFile({ fs, rootFd: session.fd, leaf: names.receipt,
      expectedIdentity: linked.identity, uid: process.getuid(), maxBytes: 2, expectedLinks: [2] }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_FILESYSTEM_UNSUPPORTED' }));
    removeOwnedLink({ fs, rootFd: session.fd, leaf: names.receiptTemp,
      expectedIdentity: linked.identity, uid: process.getuid(), allowedLinks: [2] });
    syncDirectory({ fs, rootFd: session.fd });
  } finally {
    if (session) session.close();
    removeFixtureRoot(root);
  }
});

test('filesystem write, sync, close, readback and directory-sync faults are typed uncertain failures', () => {
  const root = createFixtureRoot('publication-faults');
  let session;
  try {
    const destination = createDirectory(root, 'destination');
    createDirectory(root, 'notes'); createDirectory(root, 'source');
    const config = createConfig(root, destination);
    session = config.config.openDestination(config.snapshot.destinations[0]);
    const error = code => Object.assign(new Error('generated I/O fault'), { code });
    const badWrite = throwingFs({ writeSync: () => { throw error('ENOSPC'); } });
    const temp = createOwnedTemp({ fs, rootFd: session.fd, attemptId: ATTEMPT });
    expect(() => writeAll({ fs: badWrite, fd: temp.fd, bytes: Buffer.from('x') }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_DISK_FULL', uncertain: true }));
    fs.closeSync(temp.fd);
    removeOwnedLink({ fs, rootFd: session.fd, leaf: fileNames(ATTEMPT).archiveTemp,
      expectedIdentity: temp.identity, uid: process.getuid() });

    const syncTemp = createOwnedTemp({ fs, rootFd: session.fd, attemptId: '00000000-0000-4000-8000-000000000203' });
    const badSync = throwingFs({ fsyncSync: () => { throw error('EIO'); } });
    expect(() => syncAndClose({ fs: badSync, fd: syncTemp.fd }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_COMPLETION_UNCERTAIN', uncertain: true }));

    const closeTemp = createOwnedTemp({ fs, rootFd: session.fd, attemptId: '00000000-0000-4000-8000-000000000204' });
    const realClose = fs.closeSync.bind(fs);
    const badClose = throwingFs({ closeSync: fd => { realClose(fd); throw error('EIO'); } });
    expect(() => syncAndClose({ fs: badClose, fd: closeTemp.fd }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN', uncertain: true }));

    const badDirectory = throwingFs({ fsyncSync: () => { throw error('EIO'); } });
    expect(() => syncDirectory({ fs: badDirectory, rootFd: session.fd }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_COMPLETION_UNCERTAIN', uncertain: true }));
  } finally {
    if (session) session.close();
    removeFixtureRoot(root);
  }
});

test('a sync or ENOSPC error cannot mask an unclosed owned descriptor and close is attempted once', () => {
  const root = createFixtureRoot('publication-sync-and-close-uncertain');
  let session;
  try {
    const destination = createDirectory(root, 'destination');
    createDirectory(root, 'notes'); createDirectory(root, 'source');
    const config = createConfig(root, destination);
    session = config.config.openDestination(config.snapshot.destinations[0]);
    for (const [attemptId, fsyncCode, priorCode] of [
      ['00000000-0000-4000-8000-000000000221', 'EIO', 'BACKUP_DELIVERY_COMPLETION_UNCERTAIN'],
      ['00000000-0000-4000-8000-000000000222', 'ENOSPC', 'BACKUP_DELIVERY_DISK_FULL']
    ]) {
      const temp = createOwnedTemp({ fs, rootFd: session.fd, attemptId });
      let closeCalls = 0;
      const combinedFailure = throwingFs({
        fsyncSync() { throw Object.assign(new Error('generated sync failure'), { code: fsyncCode }); },
        closeSync() { closeCalls++; throw Object.assign(new Error('generated close failure'), { code: 'EIO' }); }
      });
      let thrown;
      try { syncAndClose({ fs: combinedFailure, fd: temp.fd }); } catch (error) { thrown = error; }
      expect(thrown).toMatchObject({ code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN', priorCode });
      expect(closeCalls).toBe(1);
      expect(fs.fstatSync(temp.fd).isFile()).toBe(true);
      fs.closeSync(temp.fd);
      removeOwnedLink({ fs, rootFd: session.fd, leaf: temp.leaf,
        expectedIdentity: temp.identity, uid: process.getuid(), allowedLinks: [1] });
    }
  } finally {
    if (session) session.close();
    removeFixtureRoot(root);
  }
});

test('publication primitives reject malformed descriptors, names, identities, short reads and ambiguous link outcomes', () => {
  const root = createFixtureRoot('publication-schemas');
  let session;
  try {
    const destination = createDirectory(root, 'destination');
    createDirectory(root, 'notes'); createDirectory(root, 'source');
    const config = createConfig(root, destination);
    session = config.config.openDestination(config.snapshot.destinations[0]);
    const codeError = code => Object.assign(new Error('generated fault'), { code });
    const names = fileNames(ATTEMPT);
    expect(safeCode(null)).toBe('');
    expect(safeCode('not an error')).toBe('');
    expect(safeCode(new Proxy({}, {}))).toBe('');
    expect(safeCode({ get code() { return 'ENOSPC'; } })).toBe('');
    expect(mapFsError(Object.assign(new Error('x'), { code: 'ENOSPC' }), true))
      .toMatchObject({ code: 'BACKUP_DELIVERY_DISK_FULL', uncertain: true });
    const alreadyClassified = Object.assign(new Error('x'), { code: 'BACKUP_DELIVERY_CONFLICT' });
    expect(mapFsError(alreadyClassified)).toBe(alreadyClassified);
    expect(mapFsError(Object.assign(new Error('x'), { code: 'EEXIST' }))).toMatchObject({ code: 'BACKUP_DELIVERY_CONFLICT' });
    expect(mapFsError(new Error('x'), false)).toMatchObject({ code: 'BACKUP_DELIVERY_IO_FAILED', uncertain: false });
    expect(publicationError('BACKUP_DELIVERY_IO_FAILED').code).toBe('BACKUP_DELIVERY_IO_FAILED');
    expect(() => identityFromStat({ dev: Number.MAX_SAFE_INTEGER + 1, ino: 1, uid: 1,
      mode: 0o100600, nlink: 1, size: 1 })).toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_FILESYSTEM_UNSUPPORTED' }));
    expect(() => identityFromStat({ dev: -1, ino: 1, uid: 1, mode: 0o100600, nlink: 1, size: 1 }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_FILESYSTEM_UNSUPPORTED' }));
    expect(sameObject(null, {})).toBe(false);
    expect(sameState({ dev: 1, ino: 2, uid: 3, mode: 0o600, nlink: 1, size: 4 },
      { dev: 1, ino: 2, uid: 3, mode: 0o600, nlink: 2, size: 4 })).toBe(false);
    expect(() => createOwnedTemp({ fs, rootFd: session.fd, attemptId: 'not-an-uuid' }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_INVALID_INPUT' }));
    expect(() => createOwnedTemp({ fs, rootFd: session.fd, attemptId: ATTEMPT, purpose: 'unknown' }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_INVALID_INPUT' }));
    expect(() => createOwnedTemp()).toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_INVALID_INPUT' }));
    expect(() => writeAll()).toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_INVALID_INPUT' }));
    expect(() => syncAndClose()).toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_INVALID_INPUT' }));
    expect(() => readOwnedFile()).toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_INVALID_INPUT' }));
    expect(() => inspectOwnedLeaf()).toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_INVALID_INPUT' }));
    expect(() => publishHardLink()).toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_INVALID_INPUT' }));
    expect(() => removeOwnedLink()).toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_INVALID_INPUT' }));
    expect(() => syncDirectory()).toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_INVALID_INPUT' }));
    expect(() => inspectReceipt()).toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_INVALID_INPUT' }));
    const wrongModeFs = new Proxy(fs, { get(target, key) {
      if (key === 'fstatSync') return fd => {
        const stat = fs.fstatSync(fd);
        return { ...stat, isFile: () => true, mode: (stat.mode & ~0o7777) | 0o644 };
      };
      const value = target[key];
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    const wrongModeId = '00000000-0000-4000-8000-000000000206';
    expect(() => createOwnedTemp({ fs: wrongModeFs, rootFd: session.fd, attemptId: wrongModeId }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_COMPLETION_UNCERTAIN', uncertain: true }));
    fs.unlinkSync(path.join(destination, `backup-delivery-${wrongModeId}.tmp`));
    expect(() => writeAll({ fs, fd: -1, bytes: Buffer.from('x') }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_INVALID_INPUT' }));
    expect(() => writeAll({ fs, fd: 1, bytes: new Proxy(Buffer.from('x'), {}) }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_INVALID_INPUT' }));
    const zeroWriteFs = throwingFs({ writeSync: () => 0 });
    expect(() => writeAll({ fs: zeroWriteFs, fd: 1, bytes: Buffer.from('x') }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_COMPLETION_UNCERTAIN', uncertain: true }));
    expect(() => syncAndClose({ fs, fd: -1 })).toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_INVALID_INPUT' }));
    expect(() => readOwnedFile({ fs, rootFd: session.fd, leaf: names.archive,
      expectedIdentity: null, maxBytes: -1 })).toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_INVALID_INPUT' }));
    expect(() => syncDirectory({ fs, rootFd: -1 })).toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_INVALID_INPUT' }));
    for (const leafFunction of [archiveLeaf, archiveTempLeaf, receiptLeaf, receiptTempLeaf]) {
      expect(() => leafFunction('invalid')).toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_INVALID_INPUT' }));
      expect(() => leafFunction()).toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_INVALID_INPUT' }));
    }

    const temp = createOwnedTemp({ fs, rootFd: session.fd, attemptId: ATTEMPT });
    writeAll({ fs, fd: temp.fd, bytes: Buffer.from('short-read-check') });
    syncAndClose({ fs, fd: temp.fd });
    const actual = inspectOwnedLeaf({ fs, rootFd: session.fd, leaf: names.archiveTemp,
      expectedIdentity: temp.identity, uid: process.getuid(), maxBytes: 64 });
    expect(() => readOwnedFile({ fs, rootFd: session.fd, leaf: 'absent-generated.tmp',
      expectedIdentity: temp.identity, uid: process.getuid(), maxBytes: 64, expectedLinks: [1] }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_IO_FAILED', uncertain: false }));
    expect(inspectOwnedLeaf({ fs, rootFd: session.fd, leaf: names.archiveTemp,
      expectedIdentity: { ...actual.identity, ino: actual.identity.ino + 1 }, uid: process.getuid() }))
      .toMatchObject({ present: true, owned: false });
    const stalledReader = new Proxy(fs, { get(target, key) {
      if (key === 'readSync') return () => 0;
      const value = target[key];
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    expect(() => readOwnedFile({ fs: stalledReader, rootFd: session.fd, leaf: names.archiveTemp,
      expectedIdentity: actual.identity, uid: process.getuid(), maxBytes: 64, expectedLinks: [1] }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_READBACK_UNCERTAIN', uncertain: true }));
    expect(() => readOwnedFile({ fs, rootFd: session.fd, leaf: names.archiveTemp,
      expectedIdentity: { ...actual.identity, ino: actual.identity.ino + 1 }, uid: process.getuid(), maxBytes: 64 }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_OWNERSHIP_UNCERTAIN', uncertain: true }));
    expect(removeOwnedLink({ fs, rootFd: session.fd, leaf: 'absent.tmp', expectedIdentity: temp.identity,
      uid: process.getuid() })).toMatchObject({ removed: false, absent: true });
    removeOwnedLink({ fs, rootFd: session.fd, leaf: names.archiveTemp, expectedIdentity: temp.identity,
      uid: process.getuid(), allowedLinks: [1] });

    const badLink = new Proxy(fs, { get(target, key) {
      if (key === 'linkSync') return () => { throw Object.assign(new Error('ambiguous'), { code: 'EIO' }); };
      const value = target[key];
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    const second = createOwnedTemp({ fs, rootFd: session.fd, attemptId: '00000000-0000-4000-8000-000000000205' });
    writeAll({ fs, fd: second.fd, bytes: Buffer.from('link-test') });
    syncAndClose({ fs, fd: second.fd });
    const secondName = 'backup-delivery-00000000-0000-4000-8000-000000000205.tmp';
    const secondActual = inspectOwnedLeaf({ fs, rootFd: session.fd, leaf: secondName,
      expectedIdentity: second.identity, uid: process.getuid(), allowedLinks: [1] });
    expect(() => publishHardLink({ fs: badLink, rootFd: session.fd, sourceLeaf: secondName,
      finalLeaf: 'backup-delivery-00000000-0000-4000-8000-000000000205.zip',
      expectedIdentity: secondActual.identity, uid: process.getuid() }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_COMPLETION_UNCERTAIN', uncertain: true }));
    expect(() => publishHardLink({ fs, rootFd: -1, sourceLeaf: secondName, finalLeaf: 'bad',
      expectedIdentity: secondActual.identity, uid: process.getuid() }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_INVALID_INPUT' }));
    expect(() => removeOwnedLink({ fs, rootFd: session.fd, leaf: secondName,
      expectedIdentity: { ...secondActual.identity, ino: secondActual.identity.ino + 1 }, uid: process.getuid() }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_OWNERSHIP_UNCERTAIN' }));

    const silentLinkId = '00000000-0000-4000-8000-000000000208';
    const silentLinkTemp = createOwnedTemp({ fs, rootFd: session.fd, attemptId: silentLinkId });
    writeAll({ fs, fd: silentLinkTemp.fd, bytes: Buffer.from('link call did not publish') });
    syncAndClose({ fs, fd: silentLinkTemp.fd });
    const silentLinkFs = new Proxy(fs, { get(target, key) {
      if (key === 'linkSync') return () => {};
      const value = target[key];
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    expect(() => publishHardLink({ fs: silentLinkFs, rootFd: session.fd,
      sourceLeaf: `backup-delivery-${silentLinkId}.tmp`, finalLeaf: `backup-delivery-${silentLinkId}.zip`,
      expectedIdentity: silentLinkTemp.identity, uid: process.getuid() }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_COMPLETION_UNCERTAIN', uncertain: true }));
    expect(fs.existsSync(path.join(destination, `backup-delivery-${silentLinkId}.zip`))).toBe(false);
    removeOwnedLink({ fs, rootFd: session.fd, leaf: `backup-delivery-${silentLinkId}.tmp`,
      expectedIdentity: silentLinkTemp.identity, uid: process.getuid(), allowedLinks: [1] });

    expect(inspectReceipt({ fs, rootFd: session.fd, leaf: names.receipt,
      expectedIdentity: null, uid: process.getuid() })).toMatchObject({ present: false, content: null });
    expect(() => inspectOwnedLeaf({ fs: throwingFs({ lstatSync: () => { throw codeError('EACCES'); } }),
      rootFd: session.fd, leaf: names.archive, expectedIdentity: null }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_COMPLETION_UNCERTAIN', uncertain: true }));

    const third = createOwnedTemp({ fs, rootFd: session.fd, attemptId: '00000000-0000-4000-8000-000000000207' });
    writeAll({ fs, fd: third.fd, bytes: Buffer.from('create-only conflict') });
    syncAndClose({ fs, fd: third.fd });
    const thirdName = 'backup-delivery-00000000-0000-4000-8000-000000000207.tmp';
    const thirdActual = inspectOwnedLeaf({ fs, rootFd: session.fd, leaf: thirdName,
      expectedIdentity: third.identity, uid: process.getuid(), allowedLinks: [1] });
    const noFinalLink = throwingFs({ linkSync: () => { throw codeError('EEXIST'); } });
    expect(publishHardLink({ fs: noFinalLink, rootFd: session.fd, sourceLeaf: thirdName,
      finalLeaf: 'backup-delivery-00000000-0000-4000-8000-000000000207.zip',
      expectedIdentity: thirdActual.identity, uid: process.getuid() }))
      .toMatchObject({ published: false, conflict: true, identity: null });
    const unreadableLink = throwingFs({ linkSync: () => { throw codeError('EIO'); },
      lstatSync: () => { throw codeError('EACCES'); } });
    expect(() => publishHardLink({ fs: unreadableLink, rootFd: session.fd, sourceLeaf: thirdName,
      finalLeaf: 'backup-delivery-00000000-0000-4000-8000-000000000207.zip',
      expectedIdentity: thirdActual.identity, uid: process.getuid() }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_COMPLETION_UNCERTAIN', uncertain: true }));
    expect(() => removeOwnedLink({ fs: throwingFs({ unlinkSync: () => { throw codeError('EIO'); } }),
      rootFd: session.fd, leaf: thirdName, expectedIdentity: third.identity, uid: process.getuid(), allowedLinks: [1] }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_COMPLETION_UNCERTAIN', uncertain: true }));
    expect(() => removeOwnedLink({ fs: throwingFs({ unlinkSync: () => {} }), rootFd: session.fd,
      leaf: thirdName, expectedIdentity: third.identity, uid: process.getuid(), allowedLinks: [1] }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_OWNERSHIP_UNCERTAIN', uncertain: true }));
  } finally {
    if (session) session.close();
    removeFixtureRoot(root);
  }
});

test('post-open identity, read, and close faults remain uncertain and never authorize cleanup by path alone', () => {
  const root = createFixtureRoot('publication-post-open-faults');
  let session;
  try {
    const destination = createDirectory(root, 'destination');
    createDirectory(root, 'notes'); createDirectory(root, 'source');
    const config = createConfig(root, destination);
    session = config.config.openDestination(config.snapshot.destinations[0]);
    const fakeCode = code => Object.assign(new Error('generated filesystem fault'), { code });

    const lstatMismatchId = '00000000-0000-4000-8000-000000000231';
    const lstatMismatchFs = new Proxy(fs, { get(target, key) {
      if (key === 'lstatSync') return (candidate, options) => {
        const stat = fs.lstatSync(candidate, options);
        if (String(candidate).endsWith(`backup-delivery-${lstatMismatchId}.tmp`)) {
          return { ...stat, isFile: () => true, ino: stat.ino + 1 };
        }
        return stat;
      };
      const value = target[key];
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    expect(() => createOwnedTemp({ fs: lstatMismatchFs, rootFd: session.fd, attemptId: lstatMismatchId }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_COMPLETION_UNCERTAIN', uncertain: true }));
    fs.unlinkSync(path.join(destination, `backup-delivery-${lstatMismatchId}.tmp`));

    const closeFaultId = '00000000-0000-4000-8000-000000000232';
    const realClose = fs.closeSync.bind(fs);
    const closeFaultFs = new Proxy(fs, { get(target, key) {
      if (key === 'fstatSync') return fd => {
        const stat = fs.fstatSync(fd);
        return { ...stat, isFile: () => true, mode: (stat.mode & ~0o7777) | 0o644 };
      };
      if (key === 'closeSync') return fd => { realClose(fd); throw fakeCode('EIO'); };
      const value = target[key];
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    expect(() => createOwnedTemp({ fs: closeFaultFs, rootFd: session.fd, attemptId: closeFaultId }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN', uncertain: true }));
    fs.unlinkSync(path.join(destination, `backup-delivery-${closeFaultId}.tmp`));

    const readId = '00000000-0000-4000-8000-000000000233';
    const readTemp = createOwnedTemp({ fs, rootFd: session.fd, attemptId: readId });
    writeAll({ fs, fd: readTemp.fd, bytes: Buffer.from('readback state') });
    syncAndClose({ fs, fd: readTemp.fd });
    const readLeaf = `backup-delivery-${readId}.tmp`;
    const readIdentity = inspectOwnedLeaf({ fs, rootFd: session.fd, leaf: readLeaf,
      expectedIdentity: readTemp.identity, uid: process.getuid(), allowedLinks: [1] }).identity;
    let fstats = 0;
    const changedStatFs = new Proxy(fs, { get(target, key) {
      if (key === 'fstatSync') return fd => {
        const stat = fs.fstatSync(fd);
        fstats++;
        return fstats === 2 ? { ...stat, size: stat.size + 1 } : stat;
      };
      const value = target[key];
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    expect(() => readOwnedFile({ fs: changedStatFs, rootFd: session.fd, leaf: readLeaf,
      expectedIdentity: readIdentity, uid: process.getuid(), maxBytes: 64, expectedLinks: [1] }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_OWNERSHIP_UNCERTAIN', uncertain: true }));
    const readErrorFs = new Proxy(fs, { get(target, key) {
      if (key === 'readSync') return () => { throw fakeCode('EIO'); };
      if (key === 'closeSync') return fd => { realClose(fd); throw fakeCode('EIO'); };
      const value = target[key];
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    expect(() => readOwnedFile({ fs: readErrorFs, rootFd: session.fd, leaf: readLeaf,
      expectedIdentity: readIdentity, uid: process.getuid(), maxBytes: 64, expectedLinks: [1] }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN', uncertain: true }));
    removeOwnedLink({ fs, rootFd: session.fd, leaf: readLeaf, expectedIdentity: readIdentity,
      uid: process.getuid(), allowedLinks: [1] });

    expect(() => publishHardLink({ fs, rootFd: session.fd, sourceLeaf: readLeaf,
      finalLeaf: 'backup-delivery-00000000-0000-4000-8000-000000000233.zip',
      expectedIdentity: null, uid: process.getuid() })).toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_INVALID_INPUT' }));
  } finally {
    if (session) session.close();
    removeFixtureRoot(root);
  }
});

test('exclusive temp and receipt conflicts preserve foreign files and never retry under another name', async () => {
  const attemptId = '00000000-0000-4000-8000-000000000291';
  const customCrypto = { ...crypto, randomUUID: () => attemptId,
    createHash: crypto.createHash.bind(crypto) };
  const tempFixture = prepareService('service-temp-conflict', Buffer.from('foreign temp sentinel'), { crypto: customCrypto });
  fs.writeFileSync(path.join(tempFixture.destination, `backup-delivery-${attemptId}.tmp`), 'foreign-temp', { mode: 0o600 });
  const receiptFixture = prepareService('service-receipt-conflict', Buffer.from('foreign receipt sentinel'), {
    crypto: customCrypto, journal: createMemoryBackupDestinationJournal()
  });
  fs.writeFileSync(path.join(receiptFixture.destination, `backup-delivery-${attemptId}.receipt.tmp`), 'foreign-receipt', { mode: 0o600 });
  const archiveId = '00000000-0000-4000-8000-000000000292';
  const archiveCrypto = { ...crypto, randomUUID: () => archiveId, createHash: crypto.createHash.bind(crypto) };
  const archiveFixture = prepareService('service-archive-conflict', Buffer.from('foreign archive sentinel'), {
    crypto: archiveCrypto, journal: createMemoryBackupDestinationJournal()
  });
  const foreignArchive = deliveryPath(archiveFixture.destination, archiveId, 'zip');
  fs.writeFileSync(foreignArchive, 'foreign-archive', { flag: 'wx', mode: 0o600 });
  const receiptFinalId = '00000000-0000-4000-8000-000000000293';
  const receiptFinalCrypto = { ...crypto, randomUUID: () => receiptFinalId, createHash: crypto.createHash.bind(crypto) };
  const receiptFinalFixture = prepareService('service-receipt-final-conflict', Buffer.from('receipt final sentinel'), {
    crypto: receiptFinalCrypto, journal: createMemoryBackupDestinationJournal()
  });
  const foreignReceipt = deliveryPath(receiptFinalFixture.destination, receiptFinalId, 'receipt.json');
  fs.writeFileSync(foreignReceipt, 'foreign-receipt-final', { flag: 'wx', mode: 0o600 });
  try {
    const tempAttempt = await tempFixture.service.create(tempFixture.req, tempFixture.request());
    const tempFailed = await waitForAttempt(tempFixture.service, tempFixture.req, tempAttempt.attempt_id);
    expect(tempFailed).toMatchObject({ status: 'failed', error: { code: 'BACKUP_DELIVERY_CONFLICT' } });
    expect(fs.readFileSync(path.join(tempFixture.destination, `backup-delivery-${attemptId}.tmp`), 'utf8'))
      .toBe('foreign-temp');

    const receiptAttempt = await receiptFixture.service.create(receiptFixture.req, receiptFixture.request());
    const receiptUncertain = await waitForAttempt(receiptFixture.service, receiptFixture.req, receiptAttempt.attempt_id);
    expect(receiptUncertain).toMatchObject({ status: 'completion-uncertain', reconciliation_required: true });
    expect(fs.readFileSync(path.join(receiptFixture.destination, `backup-delivery-${attemptId}.receipt.tmp`), 'utf8'))
      .toBe('foreign-receipt');
    expect(fs.existsSync(path.join(receiptFixture.destination, `backup-delivery-${attemptId}.zip`))).toBe(true);
    expect(receiptFixture.journal.holdsSourceJob(receiptFixture.sourceProvider.metadata.jobId)).toBe(true);
    const archiveAttempt = await archiveFixture.service.create(archiveFixture.req, archiveFixture.request());
    expect(await waitForAttempt(archiveFixture.service, archiveFixture.req, archiveAttempt.attempt_id))
      .toMatchObject({ status: 'failed', error: { code: 'BACKUP_DELIVERY_CONFLICT' } });
    expect(fs.readFileSync(foreignArchive, 'utf8')).toBe('foreign-archive');
    expect(archiveFixture.journal.holdsSourceJob(archiveFixture.sourceProvider.metadata.jobId)).toBe(false);
    const receiptFinalAttempt = await receiptFinalFixture.service.create(receiptFinalFixture.req, receiptFinalFixture.request());
    expect(await waitForAttempt(receiptFinalFixture.service, receiptFinalFixture.req, receiptFinalAttempt.attempt_id))
      .toMatchObject({ status: 'completion-uncertain', reconciliation_required: true });
    expect(fs.readFileSync(foreignReceipt, 'utf8')).toBe('foreign-receipt-final');
    expect(receiptFinalFixture.journal.holdsSourceJob(receiptFinalFixture.sourceProvider.metadata.jobId)).toBe(true);
  } finally {
    await tempFixture.service.close(); await receiptFixture.service.close(); await archiveFixture.service.close();
    await receiptFinalFixture.service.close(); tempFixture.sourceProvider.close(); receiptFixture.sourceProvider.close();
    archiveFixture.sourceProvider.close(); receiptFinalFixture.sourceProvider.close();
    removeFixtureRoot(tempFixture.root); removeFixtureRoot(receiptFixture.root);
    removeFixtureRoot(archiveFixture.root); removeFixtureRoot(receiptFinalFixture.root);
  }
});

test('receipt writer and closer uncertainty retains the published archive and source HOLD', async () => {
  const journal = createMemoryBackupDestinationJournal();
  const realWrite = fs.writeSync.bind(fs), realClose = fs.closeSync.bind(fs);
  const receiptFaultFs = new Proxy(fs, { get(target, key) {
    if (key === 'writeSync') return (fd, ...args) => {
      const current = fs.realpathSync(`/proc/self/fd/${fd}`);
      if (current.endsWith('.receipt.tmp')) throw Object.assign(new Error('receipt ENOSPC'), { code: 'ENOSPC' });
      return realWrite(fd, ...args);
    };
    if (key === 'closeSync') return fd => {
      const current = fs.realpathSync(`/proc/self/fd/${fd}`);
      realClose(fd);
      if (current.endsWith('.receipt.tmp')) throw Object.assign(new Error('receipt close'), { code: 'EIO' });
    };
    const value = target[key];
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  const fixture = prepareService('service-receipt-close-fault', Buffer.from('published before receipt'), {
    fs: receiptFaultFs, journal, assessFutureAllocations: () => ({ status: 'unknown', members: [], pools: [] })
  });
  try {
    const accepted = await fixture.service.create(fixture.req, fixture.request());
    const uncertain = await waitForAttempt(fixture.service, fixture.req, accepted.attempt_id);
    expect(uncertain).toMatchObject({ status: 'completion-uncertain',
      error: { code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN' }, receipt: null });
    expect(fs.existsSync(deliveryPath(fixture.destination, accepted.attempt_id, 'zip'))).toBe(true);
    expect(fs.readFileSync(path.join(fixture.destination,
      `backup-delivery-${accepted.attempt_id}.receipt.tmp`)).length).toBe(0);
    expect(journal.holdsSourceJob(fixture.sourceProvider.metadata.jobId)).toBe(true);
    await expect(fixture.service.close()).rejects.toMatchObject({ code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN' });
  } finally {
    try { await fixture.service.close(); } catch (_) {}
    fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('archive and receipt writer close uncertainty is unsafe, holds source, and consumes each descriptor once', async () => {
  const heldDescriptors = [];
  const closeCalls = new Map();
  const faultDestinationRoots = new Set();
  function fdFaultFs(suffix) {
    return new Proxy(fs, { get(target, key) {
      if (key === 'fsyncSync') return fd => {
        const current = fs.realpathSync(`/proc/self/fd/${fd}`);
        const leaf = path.basename(current);
        if (faultDestinationRoots.has(path.dirname(current)) && leaf.startsWith('backup-delivery-') &&
            leaf.endsWith(suffix)) throw Object.assign(new Error('generated fsync fault'), { code: 'EIO' });
        return fs.fsyncSync(fd);
      };
      if (key === 'closeSync') return fd => {
        const current = fs.realpathSync(`/proc/self/fd/${fd}`);
        const leaf = path.basename(current);
        if (faultDestinationRoots.has(path.dirname(current)) && leaf.startsWith('backup-delivery-') &&
            leaf.endsWith(suffix)) {
          heldDescriptors.push(fd);
          closeCalls.set(suffix, (closeCalls.get(suffix) || 0) + 1);
          throw Object.assign(new Error('generated close fault'), { code: 'EIO' });
        }
        return fs.closeSync(fd);
      };
      const value = target[key];
      return typeof value === 'function' ? value.bind(target) : value;
    } });
  }
  const archiveFixture = prepareService('service-archive-close-uncertain', Buffer.from('archive writer close'), {
    fs: fdFaultFs('.tmp')
  });
  faultDestinationRoots.add(fs.realpathSync(archiveFixture.destination));
  const receiptFixture = prepareService('service-receipt-close-uncertain', Buffer.from('receipt writer close'), {
    fs: fdFaultFs('.receipt.tmp')
  });
  faultDestinationRoots.add(fs.realpathSync(receiptFixture.destination));
  try {
    const archiveAccepted = await archiveFixture.service.create(archiveFixture.req, archiveFixture.request());
    const archiveUncertain = await waitForAttempt(archiveFixture.service, archiveFixture.req, archiveAccepted.attempt_id);
    expect(archiveUncertain).toMatchObject({ status: 'reconciliation-required',
      error: { code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN' } });
    expect(archiveFixture.journal.holdsSourceJob(archiveFixture.sourceProvider.metadata.jobId)).toBe(true);
    await expect(archiveFixture.service.close()).rejects.toMatchObject({ code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN' });
    expect(closeCalls.get('.tmp')).toBe(1);

    const receiptAccepted = await receiptFixture.service.create(receiptFixture.req, receiptFixture.request());
    const receiptUncertain = await waitForAttempt(receiptFixture.service, receiptFixture.req, receiptAccepted.attempt_id);
    expect(receiptUncertain).toMatchObject({ status: 'completion-uncertain',
      error: { code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN' } });
    expect(fs.existsSync(deliveryPath(receiptFixture.destination, receiptAccepted.attempt_id, 'zip'))).toBe(true);
    expect(receiptFixture.journal.holdsSourceJob(receiptFixture.sourceProvider.metadata.jobId)).toBe(true);
    await expect(receiptFixture.service.close()).rejects.toMatchObject({ code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN' });
    expect(closeCalls.get('.receipt.tmp')).toBe(1);
    for (const fd of heldDescriptors) expect(fs.fstatSync(fd).isFile()).toBe(true);
  } finally {
    for (const fd of heldDescriptors) { try { fs.closeSync(fd); } catch (_) {} }
    try { await archiveFixture.service.close(); } catch (_) {}
    try { await receiptFixture.service.close(); } catch (_) {}
    archiveFixture.sourceProvider.close(); receiptFixture.sourceProvider.close();
    removeFixtureRoot(archiveFixture.root); removeFixtureRoot(receiptFixture.root);
  }
});

test('published archive readback disagreement never falls back, retries or clears the source hold', async () => {
  const attemptId = '00000000-0000-4000-8000-000000000294';
  const customCrypto = { ...crypto, randomUUID: () => attemptId, createHash: crypto.createHash.bind(crypto) };
  const fixture = prepareService('service-published-readback-fault', Buffer.from('published readback expected bytes'), {
    crypto: customCrypto, journal: createMemoryBackupDestinationJournal()
  });
  const realRead = fs.readSync.bind(fs);
  const corruptReadFs = new Proxy(fs, { get(target, key) {
    if (key === 'readSync') return (fd, buffer, offset, length, position) => {
      const current = fs.realpathSync(`/proc/self/fd/${fd}`);
      const read = realRead(fd, buffer, offset, length, position);
      if (current.startsWith(`${fixture.destination}${path.sep}`) && current.endsWith('.zip') && read > 0) {
        buffer[offset] ^= 0xff;
      }
      return read;
    };
    const value = target[key];
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  const service = createBackupDestinationService({ fs: corruptReadFs, path, crypto: customCrypto,
    now: () => 1_800_000_000_000, getOwner: req => req?.actor || null, isOwnerLive: () => true,
    artifactProvider: fixture.sourceProvider.provider, journal: fixture.journal,
    assessFutureAllocations: () => ({ status: 'unknown', members: [], pools: [] }), config: fixture.configured.config });
  try {
    const accepted = await service.create(fixture.req, fixture.request());
    const uncertain = await waitForAttempt(service, fixture.req, accepted.attempt_id);
    expect(uncertain).toMatchObject({ status: 'completion-uncertain',
      error: { code: 'BACKUP_DELIVERY_READBACK_UNCERTAIN' }, receipt: null });
    expect(fs.existsSync(deliveryPath(fixture.destination, attemptId, 'zip'))).toBe(true);
    expect(fixture.journal.holdsSourceJob(fixture.sourceProvider.metadata.jobId)).toBe(true);
    expect(fs.existsSync(deliveryPath(fixture.destination, attemptId, 'receipt.json'))).toBe(false);
  } finally {
    await fixture.service.close(); await service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('lost owned temp link after publication retains the published archive and reconciliation HOLD', async () => {
  const attemptId = '00000000-0000-4000-8000-000000000295';
  const customCrypto = { ...crypto, randomUUID: () => attemptId, createHash: crypto.createHash.bind(crypto) };
  const fixture = prepareService('service-temp-link-lost', Buffer.from('published temp link missing'), {
    crypto: customCrypto, journal: createMemoryBackupDestinationJournal()
  });
  let tempStats = 0;
  const lostTempFs = new Proxy(fs, { get(target, key) {
    if (key === 'lstatSync') return (candidate, ...args) => {
      if (String(candidate).endsWith(`backup-delivery-${attemptId}.tmp`) && ++tempStats === 5) {
        throw Object.assign(new Error('generated missing temp'), { code: 'ENOENT' });
      }
      return fs.lstatSync(candidate, ...args);
    };
    const value = target[key];
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  const service = createBackupDestinationService({ fs: lostTempFs, path, crypto: customCrypto,
    now: () => 1_800_000_000_000, getOwner: req => req?.actor || null, isOwnerLive: () => true,
    artifactProvider: fixture.sourceProvider.provider, journal: fixture.journal,
    assessFutureAllocations: () => ({ status: 'unknown', members: [], pools: [] }), config: fixture.configured.config });
  try {
    const accepted = await service.create(fixture.req, fixture.request());
    const uncertain = await waitForAttempt(service, fixture.req, accepted.attempt_id);
    expect(uncertain).toMatchObject({ status: 'completion-uncertain',
      error: { code: 'BACKUP_DELIVERY_OWNERSHIP_UNCERTAIN' } });
    expect(tempStats).toBeGreaterThanOrEqual(5);
    expect(fs.existsSync(deliveryPath(fixture.destination, attemptId, 'zip'))).toBe(true);
    expect(fixture.journal.holdsSourceJob(fixture.sourceProvider.metadata.jobId)).toBe(true);
  } finally {
    await fixture.service.close(); await service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('provider refusal, false closure and writer-close uncertainty never claim an empty successful attempt', async () => {
  await assertProviderRefusalAndClosureFaults();
});

test('owned temp size changes refuse publication and retain only verified failure cleanup', async () => {
  await assertTempIdentitySizeFault();
});

test('archive temp readback mismatch never publishes or releases uncertain source ownership', async () => {
  await assertArchiveTempReadbackFault();
});

test('temp and final receipt readback mismatch retain same-attempt completion uncertainty', async () => {
  await assertReceiptReadbackFaults();
});

test('receipt temp identity disagreement and destination-root close ambiguity keep HOLD', async () => {
  await assertReceiptTempIdentityFault();
  await assertDestinationRootCloseFault();
});

test('malformed provider evidence is released and a source-stream fault is terminal only after closure', async () => {
  const malformed = prepareService('service-malformed-source', Buffer.from('source evidence'));
  const originalProvider = malformed.sourceProvider.provider;
  const malformedProvider = Object.freeze({ acquire(args) {
    const handle = originalProvider.acquire(args);
    return Object.freeze({ ...handle, metadata: { ...handle.metadata, sha256: 'not-a-digest' },
      async release() { await handle.release(); throw new Error('generated release error'); } });
  } });
  const malformedService = createBackupDestinationService({ fs, path, crypto, now: () => 1_800_000_000_000,
    getOwner: req => req?.actor || null, isOwnerLive: () => true,
    artifactProvider: malformedProvider, journal: malformed.journal,
    assessFutureAllocations, config: malformed.configured.config });

  const streamFailure = prepareService('service-stream-error', Buffer.from('source will error'), {
    streamFactory: () => new Readable({ read() { this.destroy(new Error('generated stream failure')); } })
  });
  try {
    await expect(malformedService.create(malformed.req, malformed.request()))
      .rejects.toMatchObject({ code: 'BACKUP_DELIVERY_SOURCE_UNAVAILABLE', status: 409 });
    expect(malformed.journal.status().attempts).toBe(0);

    const accepted = await streamFailure.service.create(streamFailure.req, streamFailure.request());
    const failed = await waitForAttempt(streamFailure.service, streamFailure.req, accepted.attempt_id);
    expect(failed).toMatchObject({ status: 'failed', error: { code: 'BACKUP_DELIVERY_IO_FAILED' } });
    expect(streamFailure.journal.holdsSourceJob(streamFailure.sourceProvider.metadata.jobId)).toBe(false);
    expect(fs.readdirSync(streamFailure.destination)).toEqual([]);
    await expect(malformedService.close()).rejects.toMatchObject({ code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN' });
  } finally {
    try { await malformedService.close(); } catch (_) {}
    await malformed.service.close(); await streamFailure.service.close();
    malformed.sourceProvider.close(); streamFailure.sourceProvider.close();
    removeFixtureRoot(malformed.root); removeFixtureRoot(streamFailure.root);
  }
});

test('a changed receipt inode readback cannot be marked verified even when its bytes are present', async () => {
  const attemptId = '00000000-0000-4000-8000-000000000311';
  const customCrypto = { ...crypto, randomUUID: () => attemptId, createHash: crypto.createHash.bind(crypto) };
  const fixture = prepareService('publication-receipt-identity-fault', Buffer.from('receipt identity mismatch'), {
    crypto: customCrypto, journal: createMemoryBackupDestinationJournal()
  });
  const realLstat = fs.lstatSync.bind(fs);
  let finalReads = 0;
  const changedReceiptFs = new Proxy(fs, { get(target, key) {
    if (key === 'lstatSync') return (candidate, ...args) => {
      const stat = realLstat(candidate, ...args);
      if (String(candidate).endsWith(`backup-delivery-${attemptId}.receipt.json`) && ++finalReads === 5) {
        return { ...stat, isFile: () => true, ino: stat.ino + 1 };
      }
      return stat;
    };
    const value = target[key];
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  const service = createBackupDestinationService({ fs: changedReceiptFs, path, crypto: customCrypto,
    now: () => 1_800_000_000_000, getOwner: req => req?.actor || null, isOwnerLive: () => true,
    artifactProvider: fixture.sourceProvider.provider, journal: fixture.journal,
    assessFutureAllocations: () => ({ status: 'unknown', members: [], pools: [] }), config: fixture.configured.config });
  try {
    const accepted = await service.create(fixture.req, fixture.request());
    const uncertain = await waitForAttempt(service, fixture.req, accepted.attempt_id);
    expect(uncertain).toMatchObject({ status: 'completion-uncertain',
      error: { code: 'BACKUP_DELIVERY_OWNERSHIP_UNCERTAIN' }, receipt: null });
    expect(finalReads).toBeGreaterThanOrEqual(5);
    expect(fixture.journal.holdsSourceJob(fixture.sourceProvider.metadata.jobId)).toBe(true);
  } finally { await fixture.service.close(); await service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root); }
});
