'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const {
  encodeRecoveryCandidate,
  decodeRecoveryCandidateSource,
  getArtifactFailure
} = require('../../lib/backup-recovery-artifact');
const {
  parseBackupKeyOwnerConfig,
  isBackupKeyOwnerConfig
} = require('../../lib/backup-key-owner-config');
const {
  createBackupKeyOwnerRoots,
  isBackupKeyOwnerRoots,
  getBackupKeyOwnerRootPaths,
  assertBackupKeyOwnerRoots,
  currentBackupKeyOwnerDataRoots
} = require('../../lib/backup-key-owner-roots');
const {
  createBackupKeyOwnerMaterial,
  getBackupKeyOwnerMaterialFailure
} = require('../../lib/backup-key-owner-material');
const { createOwnerKeyAdapter, getKeyAdapterFailure } = require('../../lib/backup-key-material');
const { createBackupKeyOwnerStore } = require('../../lib/backup-key-owner-store');
const { createBackupKeyOwnerCoordinator } = require('../../lib/backup-key-owner-coordinator');
const { createBackupKeyOwnerAuthority } = require('../../lib/backup-key-owner-authority');
const {
  createBackupKeyOwnerConfirmation,
  GRANT_LIMIT,
  BUCKET_LIMIT
} = require('../../lib/backup-key-owner-confirmation');
const {
  parseOwnerActionRequest,
  parseOwnerSelection,
  parseOwnerRestoreBinding,
  parseOwnerBinding,
  stripOwnerRestoreFields
} = require('../../lib/backup-key-owner-validation');
const { makeBackupKeyOwnerFixture, uuid } = require('./backup-key-owner-fixtures');

const fixtures = [];
function fixture(options) {
  const value = makeBackupKeyOwnerFixture(options);
  fixtures.push(value);
  return value;
}

afterEach(async () => {
  for (const value of fixtures.splice(0)) await value.close();
});

function configFor(value, changes = {}) {
  return parseBackupKeyOwnerConfig({ env: {
    BACKUP_KEY_MANAGEMENT_ENABLED: '1',
    BACKUP_KEY_MODEL_ID: uuid(8300),
    BACKUP_KEY_RECOVERY_DELIVERY_DIR: value.deliveryRoot,
    ...changes
  }, notesDir: value.notesDir, dataRoots: [value.notesDir, value.sourceRoot, value.stagingRoot] });
}

function actor(id = 1, revision = 0) {
  return Object.freeze({ userId: uuid(id), sessionId: uuid(id + 1000), authorityRevision: revision });
}

test('configuration parser rejects malformed inputs, accessor data, bad root lists and aliased recovery paths', () => {
  const value = fixture();
  expect(isBackupKeyOwnerConfig(value.config)).toBe(true);
  for (const input of [null, [], { env: {}, notesDir: value.notesDir },
    { env: {}, notesDir: value.notesDir, dataRoots: [value.notesDir], extra: true }]) {
    expect(parseBackupKeyOwnerConfig(input).state).toBe('not-configured');
  }
  const accessor = { notesDir: value.notesDir, dataRoots: [value.notesDir] };
  Object.defineProperty(accessor, 'env', { enumerable: true, get() { throw new Error('must not execute'); } });
  expect(parseBackupKeyOwnerConfig(accessor).state).toBe('not-configured');
  const malformedEnabled = {};
  Object.defineProperty(malformedEnabled, 'BACKUP_KEY_MANAGEMENT_ENABLED', {
    enumerable: true, get() { throw new Error('environment getter'); }
  });
  expect(parseBackupKeyOwnerConfig({ env: malformedEnabled, notesDir: value.notesDir,
    dataRoots: [value.notesDir] }).state).toBe('not-configured');
  expect(parseBackupKeyOwnerConfig({ env: null, notesDir: value.notesDir,
    dataRoots: [value.notesDir] }).state).toBe('not-configured');
  expect(parseBackupKeyOwnerConfig({ env: undefined, notesDir: value.notesDir,
    dataRoots: [value.notesDir] }).state).toBe('not-configured');
  expect(parseBackupKeyOwnerConfig({ env: { BACKUP_KEY_MANAGEMENT_ENABLED: '1' },
    notesDir: value.notesDir, dataRoots: [value.notesDir] }).state).toBe('not-configured');
  expect(parseBackupKeyOwnerConfig({ env: new Proxy({}, {}), notesDir: value.notesDir,
    dataRoots: [value.notesDir] }).state).toBe('not-configured');
  expect(parseBackupKeyOwnerConfig({ env: Object.create({ BACKUP_KEY_MANAGEMENT_ENABLED: '1' }),
    notesDir: value.notesDir, dataRoots: [value.notesDir] }).state).toBe('not-configured');

  const roots = new Array(1);
  expect(configFor(value, {}).state).toBe('not-initialized');
  expect(parseBackupKeyOwnerConfig({ env: { BACKUP_KEY_MANAGEMENT_ENABLED: '1',
    BACKUP_KEY_MODEL_ID: uuid(8301), BACKUP_KEY_RECOVERY_DELIVERY_DIR: value.deliveryRoot },
  notesDir: value.notesDir, dataRoots: roots }).state).toBe('not-configured');
  expect(parseBackupKeyOwnerConfig({ env: { BACKUP_KEY_MANAGEMENT_ENABLED: '1',
    BACKUP_KEY_MODEL_ID: uuid(8302), BACKUP_KEY_RECOVERY_DELIVERY_DIR: value.deliveryRoot },
  notesDir: value.notesDir, dataRoots: new Proxy([value.notesDir], {}) }).state).toBe('not-configured');
  const badRoot = [value.notesDir];
  Object.defineProperty(badRoot, '0', { enumerable: true, get() { throw new Error('root getter'); } });
  expect(parseBackupKeyOwnerConfig({ env: { BACKUP_KEY_MANAGEMENT_ENABLED: '1',
    BACKUP_KEY_MODEL_ID: uuid(8303), BACKUP_KEY_RECOVERY_DELIVERY_DIR: value.deliveryRoot },
  notesDir: value.notesDir, dataRoots: badRoot }).state).toBe('not-configured');
  expect(parseBackupKeyOwnerConfig({ env: { BACKUP_KEY_MANAGEMENT_ENABLED: '1',
    BACKUP_KEY_MODEL_ID: uuid(8307), BACKUP_KEY_RECOVERY_DELIVERY_DIR: value.deliveryRoot },
  notesDir: value.notesDir, dataRoots: [value.notesDir, value.notesDir] }).state).toBe('not-configured');
  expect(parseBackupKeyOwnerConfig({ env: { BACKUP_KEY_MANAGEMENT_ENABLED: '1',
    BACKUP_KEY_MODEL_ID: uuid(8308), BACKUP_KEY_RECOVERY_DELIVERY_DIR: value.deliveryRoot },
  notesDir: value.notesDir, dataRoots: [value.sourceRoot] }).state).toBe('not-configured');
  expect(configFor(value, { BACKUP_KEY_RECOVERY_DELIVERY_DIR: `${value.notesDir}/auth/backup-keys` }).state)
    .toBe('not-configured');
  const rateAccessor = { BACKUP_KEY_MANAGEMENT_ENABLED: '1', BACKUP_KEY_MODEL_ID: uuid(8304),
    BACKUP_KEY_RECOVERY_DELIVERY_DIR: value.deliveryRoot };
  Object.defineProperty(rateAccessor, 'BACKUP_KEY_CONFIRM_WINDOW_MS', { enumerable: true, get() { return '60000'; } });
  expect(parseBackupKeyOwnerConfig({ env: rateAccessor, notesDir: value.notesDir,
    dataRoots: [value.notesDir] }).state).toBe('not-configured');
});

test('root initializer is dormant, creates only exact absent leaves, and refuses partial or unsafe children', () => {
  const value = fixture();
  const roots = createBackupKeyOwnerRoots({ config: value.config, fsImpl: fs, uid: process.getuid() });
  expect(isBackupKeyOwnerRoots(roots)).toBe(true);
  expect(getBackupKeyOwnerRootPaths(roots).modelId).toBe(value.config.modelId);
  expect(() => getBackupKeyOwnerRootPaths({})).toThrow('C07B_INVALID_INPUT');
  expect(() => assertBackupKeyOwnerRoots({})).toThrow('C07B_INVALID_INPUT');
  expect(() => currentBackupKeyOwnerDataRoots({})).toThrow('C07B_INVALID_INPUT');
  expect(roots.inspect()).toEqual({ state: 'not-initialized' });
  expect(fs.existsSync(`${value.authDir}/backup-keys`)).toBe(false);
  roots.initialize();
  expect(roots.inspect()).toEqual({ state: 'initialized' });
  expect(() => roots.initialize()).toThrow('C07B_CONFLICT');

  const partial = fixture();
  fs.mkdirSync(`${partial.authDir}/backup-keys`, { mode: 0o700 });
  const partialRoots = createBackupKeyOwnerRoots({ config: partial.config, fsImpl: fs, uid: process.getuid() });
  expect(partialRoots.inspect().state).toBe('recovery-required');
  expect(() => partialRoots.initialize()).toThrow('C07B_CONFLICT');
  expect(fs.existsSync(`${partial.authDir}/backup-lifecycle`)).toBe(false);

  const replaced = fixture();
  const pinnedRoots = createBackupKeyOwnerRoots({ config: replaced.config, fsImpl: fs, uid: process.getuid() });
  pinnedRoots.initialize();
  fs.renameSync(`${replaced.authDir}/backup-keys`, `${replaced.authDir}/backup-keys.original`);
  fs.mkdirSync(`${replaced.authDir}/backup-keys`, { mode: 0o700 });
  expect(pinnedRoots.inspect().state).toBe('recovery-required');

  const unsafe = fixture();
  for (const directory of [`${unsafe.authDir}/backup-keys`, `${unsafe.authDir}/backup-lifecycle`, unsafe.deliveryRoot]) {
    fs.mkdirSync(directory, { mode: 0o755 });
  }
  const unsafeRoots = createBackupKeyOwnerRoots({ config: unsafe.config, fsImpl: fs, uid: process.getuid() });
  expect(unsafeRoots.inspect().state).toBe('recovery-required');
});

test('root initialization refuses create races, leaves partial evidence, and verifies each created leaf', () => {
  const conflict = fixture();
  const conflictFs = Object.create(fs);
  conflictFs.mkdirSync = () => { throw Object.assign(new Error('create race'), { code: 'EEXIST' }); };
  const conflictRoots = createBackupKeyOwnerRoots({ config: conflict.config, fsImpl: conflictFs,
    uid: process.getuid() });
  expect(() => conflictRoots.initialize()).toThrow('C07B_CONFLICT');
  expect(fs.existsSync(`${conflict.authDir}/backup-keys`)).toBe(false);

  const partial = fixture();
  let created = 0;
  const partialFs = Object.create(fs);
  partialFs.mkdirSync = (directory, options) => {
    created++;
    if (created === 2) throw Object.assign(new Error('second child failed'), { code: 'EIO' });
    return fs.mkdirSync(directory, options);
  };
  const partialRoots = createBackupKeyOwnerRoots({ config: partial.config, fsImpl: partialFs,
    uid: process.getuid() });
  expect(() => partialRoots.initialize()).toThrow('C07B_UNSAFE_PATH');
  expect(partialRoots.inspect().state).toBe('recovery-required');
  expect(fs.existsSync(`${partial.authDir}/backup-keys`)).toBe(true);
  expect(fs.existsSync(`${partial.authDir}/backup-lifecycle`)).toBe(false);

  const absent = fixture();
  const absentFs = Object.create(fs);
  absentFs.mkdirSync = () => undefined;
  const absentRoots = createBackupKeyOwnerRoots({ config: absent.config, fsImpl: absentFs,
    uid: process.getuid() });
  expect(() => absentRoots.initialize()).toThrow('C07B_UNSETTLED');

  const raced = fixture();
  let destinationAppeared = false;
  const raceFs = Object.create(fs);
  raceFs.openSync = (target, ...args) => {
    try { return fs.openSync(target, ...args); }
    catch (error) {
      if (String(target).endsWith('/recovery') && error.code === 'ENOENT') destinationAppeared = true;
      throw error;
    }
  };
  raceFs.lstatSync = (target, ...args) => {
    if (destinationAppeared && String(target).includes('/proc/self/fd/') && String(target).endsWith('/recovery')) {
      return fs.lstatSync(raced.sourceRoot, ...args);
    }
    return fs.lstatSync(target, ...args);
  };
  const racedRoots = createBackupKeyOwnerRoots({ config: raced.config, fsImpl: raceFs, uid: process.getuid() });
  expect(() => racedRoots.initialize()).toThrow('C07B_CONFLICT');
  expect(fs.existsSync(raced.deliveryRoot)).toBe(false);

  const unsafeParentStat = fixture();
  const badStatFs = Object.create(fs);
  badStatFs.lstatSync = (target, ...args) => {
    if (String(target).includes('/proc/self/fd/') && String(target).endsWith('/backup-keys')) {
      throw Object.assign(new Error('destination became inaccessible'), { code: 'EACCES' });
    }
    return fs.lstatSync(target, ...args);
  };
  const badStatRoots = createBackupKeyOwnerRoots({ config: unsafeParentStat.config,
    fsImpl: badStatFs, uid: process.getuid() });
  expect(() => badStatRoots.initialize()).toThrow('C07B_UNSAFE_PATH');

  const finalInspect = fixture({ includeMissingDataRoot: true });
  let createdChildren = 0;
  const finalInspectFs = Object.create(fs);
  finalInspectFs.mkdirSync = (directory, options) => {
    const result = fs.mkdirSync(directory, options);
    createdChildren++;
    if (createdChildren === 3) fs.symlinkSync(`${finalInspect.authDir}/backup-keys`,
      finalInspect.optionalSourceRoot);
    return result;
  };
  const finalInspectRoots = createBackupKeyOwnerRoots({ config: finalInspect.config,
    fsImpl: finalInspectFs, uid: process.getuid() });
  expect(() => finalInspectRoots.initialize()).toThrow('C07B_UNSETTLED');
  expect(finalInspectRoots.inspect().state).toBe('recovery-required');
});

test('root inspection refuses symlinks, missing parents, aliased data roots and uncertain descriptor closure', () => {
  const linked = fixture();
  fs.symlinkSync(linked.sourceRoot, linked.deliveryRoot);
  const linkedRoots = createBackupKeyOwnerRoots({ config: linked.config, fsImpl: fs, uid: process.getuid() });
  expect(linkedRoots.inspect().state).toBe('recovery-required');

  const linkedParent = fixture();
  fs.renameSync(linkedParent.notesDir, `${linkedParent.notesDir}.real`);
  fs.symlinkSync(`${linkedParent.notesDir}.real`, linkedParent.notesDir);
  const linkedParentRoots = createBackupKeyOwnerRoots({ config: linkedParent.config,
    fsImpl: fs, uid: process.getuid() });
  expect(linkedParentRoots.inspect().state).toBe('recovery-required');

  const groupWritable = fixture();
  fs.chmodSync(groupWritable.sourceRoot, 0o770);
  const writableRoots = createBackupKeyOwnerRoots({ config: groupWritable.config,
    fsImpl: fs, uid: process.getuid() });
  expect(writableRoots.inspect().state).toBe('recovery-required');

  const missingParent = fixture();
  fs.rmdirSync(missingParent.deliveryParent);
  const missingConfig = parseBackupKeyOwnerConfig({ env: {
    BACKUP_KEY_MANAGEMENT_ENABLED: '1', BACKUP_KEY_MODEL_ID: uuid(8305),
    BACKUP_KEY_RECOVERY_DELIVERY_DIR: `${missingParent.deliveryParent}/recovery`
  }, notesDir: missingParent.notesDir, dataRoots: [missingParent.notesDir] });
  const missingRoots = createBackupKeyOwnerRoots({ config: missingConfig, fsImpl: fs, uid: process.getuid() });
  expect(missingRoots.inspect().state).toBe('recovery-required');

  const missingData = fixture();
  const missingSource = `${missingData.root}/not-created-source`;
  const missingSourceConfig = parseBackupKeyOwnerConfig({ env: {
    BACKUP_KEY_MANAGEMENT_ENABLED: '1', BACKUP_KEY_MODEL_ID: uuid(8306),
    BACKUP_KEY_RECOVERY_DELIVERY_DIR: missingData.deliveryRoot
  }, notesDir: missingData.notesDir, dataRoots: [missingData.notesDir, missingSource] });
  expect(createBackupKeyOwnerRoots({ config: missingSourceConfig, fsImpl: fs, uid: process.getuid() })
    .inspect().state).toBe('not-initialized');

  const proxyErrorSource = fixture({ includeMissingDataRoot: true });
  const proxyErrorFs = Object.create(fs);
  proxyErrorFs.openSync = (target, ...args) => {
    if (String(target).endsWith('/optional-source')) {
      throw new Proxy(new Error('untrusted fs error'), { get: (error, key, receiver) =>
        key === 'code' ? undefined : Reflect.get(error, key, receiver) });
    }
    return fs.openSync(target, ...args);
  };
  const proxyErrorRoots = createBackupKeyOwnerRoots({ config: proxyErrorSource.config,
    fsImpl: proxyErrorFs, uid: process.getuid() });
  expect(proxyErrorRoots.inspect().state).toBe('recovery-required');

  for (const [index, thrown] of [null, 'untrusted fs result', () => undefined].entries()) {
    const primitiveError = fixture({ includeMissingDataRoot: true, modelId: uuid(8320 + index) });
    const primitiveErrorFs = Object.create(fs);
    primitiveErrorFs.openSync = (target, ...args) => {
      if (String(target).endsWith('/optional-source')) throw thrown;
      return fs.openSync(target, ...args);
    };
    const primitiveErrorRoots = createBackupKeyOwnerRoots({ config: primitiveError.config,
      fsImpl: primitiveErrorFs, uid: process.getuid() });
    expect(primitiveErrorRoots.inspect().state).toBe('recovery-required');
  }

  const invalidRootStat = fixture();
  const invalidRootFs = Object.create(fs);
  invalidRootFs.fstatSync = fd => {
    const stat = fs.fstatSync(fd);
    if (fs.realpathSync(`/proc/self/fd/${fd}`) !== '/') return stat;
    return new Proxy(stat, { get(target, key, receiver) {
      if (key === 'isDirectory') return () => false;
      return Reflect.get(target, key, receiver);
    } });
  };
  const invalidRootRoots = createBackupKeyOwnerRoots({ config: invalidRootStat.config,
    fsImpl: invalidRootFs, uid: process.getuid() });
  expect(invalidRootRoots.inspect().state).toBe('recovery-required');

  const closeFailure = fixture();
  let shouldFail = true;
  const closeFaultFs = Object.create(fs);
  closeFaultFs.closeSync = fd => {
    fs.closeSync(fd);
    if (shouldFail) { shouldFail = false; throw new Error('injected close error'); }
  };
  const closeFaultRoots = createBackupKeyOwnerRoots({ config: closeFailure.config,
    fsImpl: closeFaultFs, uid: process.getuid() });
  expect(closeFaultRoots.inspect().state).toBe('recovery-required');

  const alias = fixture();
  const authIdentity = fs.statSync(alias.authDir);
  const aliasFs = Object.create(fs);
  const withAliasedIdentity = (stat, aliasPath) => aliasPath ? new Proxy(stat, {
    get(target, key, receiver) {
      if (key === 'dev') return authIdentity.dev;
      if (key === 'ino') return authIdentity.ino;
      return Reflect.get(target, key, receiver);
    }
  }) : stat;
  aliasFs.fstatSync = fd => withAliasedIdentity(fs.fstatSync(fd),
    fs.realpathSync(`/proc/self/fd/${fd}`) === alias.deliveryParent);
  aliasFs.lstatSync = target => withAliasedIdentity(fs.lstatSync(target), target === alias.deliveryParent);
  const aliasRoots = createBackupKeyOwnerRoots({ config: alias.config, fsImpl: aliasFs, uid: process.getuid() });
  expect(aliasRoots.inspect().state).toBe('recovery-required');

  const partialData = fixture();
  fs.renameSync(partialData.stagingRoot, `${partialData.stagingRoot}.moved`);
  fs.symlinkSync(`${partialData.stagingRoot}.moved`, partialData.stagingRoot);
  const partialDataRoots = createBackupKeyOwnerRoots({ config: partialData.config,
    fsImpl: fs, uid: process.getuid() });
  const descriptorsBefore = fs.readdirSync('/proc/self/fd').length;
  for (let index = 0; index < 12; index++) expect(partialDataRoots.inspect().state).toBe('recovery-required');
  const descriptorsAfter = fs.readdirSync('/proc/self/fd').length;
  expect(descriptorsAfter).toBeLessThanOrEqual(descriptorsBefore + 1);

  const failedOpen = fixture();
  fs.renameSync(failedOpen.notesDir, `${failedOpen.notesDir}.real`);
  fs.symlinkSync(`${failedOpen.notesDir}.real`, failedOpen.notesDir);
  let failedOpenClose = true;
  const openCleanupFs = Object.create(fs);
  openCleanupFs.closeSync = fd => {
    fs.closeSync(fd);
    if (failedOpenClose) { failedOpenClose = false; throw new Error('injected open-tree close'); }
  };
  const failedOpenRoots = createBackupKeyOwnerRoots({ config: failedOpen.config,
    fsImpl: openCleanupFs, uid: process.getuid() });
  expect(failedOpenRoots.inspect().state).toBe('recovery-required');

  const failedLeaf = fixture();
  for (const directory of [`${failedLeaf.authDir}/backup-keys`, `${failedLeaf.authDir}/backup-lifecycle`,
    failedLeaf.deliveryRoot]) fs.mkdirSync(directory, { mode: 0o700 });
  let leafFaulted = false;
  let leafCloseFailed = false;
  const leafCleanupFs = Object.create(fs);
  leafCleanupFs.lstatSync = (target, ...args) => {
    if (!leafFaulted && String(target).includes('/proc/self/fd/') && String(target).endsWith('/backup-keys')) {
      leafFaulted = true;
      throw Object.assign(new Error('injected leaf stat'), { code: 'EIO' });
    }
    return fs.lstatSync(target, ...args);
  };
  leafCleanupFs.closeSync = fd => {
    fs.closeSync(fd);
    if (leafFaulted && !leafCloseFailed) {
      leafCloseFailed = true;
      throw new Error('injected leaf close');
    }
  };
  const failedLeafRoots = createBackupKeyOwnerRoots({ config: failedLeaf.config,
    fsImpl: leafCleanupFs, uid: process.getuid() });
  expect(failedLeafRoots.inspect().state).toBe('recovery-required');

  const failedLeafRead = fixture();
  for (const directory of [`${failedLeafRead.authDir}/backup-keys`, `${failedLeafRead.authDir}/backup-lifecycle`,
    failedLeafRead.deliveryRoot]) fs.mkdirSync(directory, { mode: 0o700 });
  const leafReadFs = Object.create(fs);
  leafReadFs.lstatSync = (target, ...args) => {
    if (String(target).includes('/proc/self/fd/') && String(target).endsWith('/backup-keys')) {
      throw Object.assign(new Error('injected leaf stat without close fault'), { code: 'EIO' });
    }
    return fs.lstatSync(target, ...args);
  };
  const failedLeafReadRoots = createBackupKeyOwnerRoots({ config: failedLeafRead.config,
    fsImpl: leafReadFs, uid: process.getuid() });
  expect(failedLeafReadRoots.inspect().state).toBe('recovery-required');
});

test('production wrapper constructors require the branded root boundary and recheck placement on store access', () => {
  const value = fixture();
  expect(() => createBackupKeyOwnerRoots(null)).toThrow('C07B_INVALID_INPUT');
  expect(() => createBackupKeyOwnerRoots({ config: value.config, fsImpl: {}, uid: process.getuid() }))
    .toThrow('C07B_INVALID_INPUT');
  expect(() => createBackupKeyOwnerRoots({ config: value.config, fsImpl: new Proxy(fs, {}),
    uid: process.getuid() })).toThrow('C07B_INVALID_INPUT');
  expect(() => createBackupKeyOwnerRoots({ config: value.config, fsImpl: fs, uid: -1 }))
    .toThrow('C07B_INVALID_INPUT');
  expect(() => createBackupKeyOwnerMaterial(null)).toThrow('C07B_INVALID_INPUT');
  expect(() => createBackupKeyOwnerStore(null)).toThrow('C07C_INVALID_INPUT');
  expect(() => createBackupKeyOwnerCoordinator(null)).toThrow('C07C_INVALID_INPUT');

  const roots = createBackupKeyOwnerRoots({ config: value.config, fsImpl: fs, uid: process.getuid() });
  roots.initialize();
  expect(() => createBackupKeyOwnerMaterial({ roots, fsImpl: fs, crypto: {},
    assertAuthority: () => true })).toThrow('C07B_INVALID_INPUT');
  const store = createBackupKeyOwnerStore({ roots, fsImpl: fs, Database: require('better-sqlite3') });
  expect(Object.isFrozen(store)).toBe(true);
  fs.renameSync(value.deliveryRoot, `${value.deliveryRoot}.moved`);
  expect(() => store.read()).toThrow('C07C_UNSAFE_PATH');
  expect(store.close()).toBeUndefined();
});

test('production material failure evidence is branded and unknown errors stay unclassified', async () => {
  const value = fixture();
  const roots = createBackupKeyOwnerRoots({ config: value.config, fsImpl: fs, uid: process.getuid() });
  roots.initialize();
  const material = createBackupKeyOwnerMaterial({ roots, fsImpl: fs, crypto,
    assertAuthority: () => false });
  const error = await material.createGeneratedKey({ keyId: uuid(8350) }, {}).catch(failure => failure);
  expect(getBackupKeyOwnerMaterialFailure(error)).toEqual({ published: false, durable: false,
    quiescent: true, cleanupComplete: true });
  expect(getBackupKeyOwnerMaterialFailure(new Error('unbranded'))).toBeUndefined();
});

test('production material adapter rejects unbranded ports and rechecks trusted roots before every provider call', async () => {
  const value = fixture();
  const roots = createBackupKeyOwnerRoots({ config: value.config, fsImpl: fs, uid: process.getuid() });
  roots.initialize();
  const assertAuthority = () => true;
  expect(() => createOwnerKeyAdapter(null, crypto)).toThrow('C07B_INVALID_INPUT');
  expect(() => createOwnerKeyAdapter({ roots: {}, fsImpl: fs, assertAuthority }, crypto))
    .toThrow('C07B_INVALID_INPUT');
  expect(() => createOwnerKeyAdapter({ roots, fsImpl: fs, assertAuthority }, {}))
    .toThrow('C07B_INVALID_INPUT');
  expect(() => createOwnerKeyAdapter({ roots, fsImpl: fs,
    assertAuthority: new Proxy(assertAuthority, {}) }, crypto)).toThrow('C07B_INVALID_INPUT');
  const accessor = { roots, fsImpl: fs };
  Object.defineProperty(accessor, 'assertAuthority', { enumerable: true, get() { throw new Error('callback getter'); } });
  expect(() => createOwnerKeyAdapter(accessor, crypto)).toThrow('C07B_INVALID_INPUT');

  const material = createOwnerKeyAdapter({ roots, fsImpl: fs, assertAuthority }, crypto);
  const binding = { modelId: value.config.modelId, purpose: 'portable-backup', keyId: uuid(8351),
    fingerprint: 'a'.repeat(64), keyGeneration: 1, exportId: uuid(8352), exportGeneration: 1,
    descriptorVersion: 1, descriptorSha256: 'b'.repeat(64) };
  await expect(material.withRecoveryArtifact(binding, {}, null)).rejects.toHaveProperty('code', 'C07B_INVALID_INPUT');
  fs.renameSync(value.deliveryRoot, `${value.deliveryRoot}.moved`);
  let error;
  try { await material.createGeneratedKey({ keyId: uuid(8353) }, {}); }
  catch (failure) { error = failure; }
  expect(error.code).toBe('C07B_UNSAFE_PATH');
  expect(getKeyAdapterFailure(error)).toMatchObject({ quiescent: true, cleanupComplete: true });
});

test('Owner recovery adapter rejects a canonical v2 source binding before opening or reading its private file', async () => {
  const value = fixture();
  const exportId = uuid(8355);
  let artifactOpens = 0;
  let artifactReads = 0;
  const fsPort = Object.create(fs);
  fsPort.openSync = (target, ...args) => {
    if (String(target).endsWith(`/${exportId}.recovery.key`)) artifactOpens++;
    return fs.openSync(target, ...args);
  };
  fsPort.readSync = (fd, ...args) => {
    const location = fs.realpathSync(`/proc/self/fd/${fd}`);
    if (location.endsWith(`/${exportId}.recovery.key`)) artifactReads++;
    return fs.readSync(fd, ...args);
  };
  const roots = createBackupKeyOwnerRoots({ config: value.config, fsImpl: fsPort, uid: process.getuid() });
  roots.initialize();
  const owner = Object.freeze({ userId: uuid(8356), sessionId: uuid(8357), authorityRevision: 4 });
  const req = {};
  const authority = createBackupKeyOwnerAuthority({ modelId: value.config.modelId,
    getOwner: () => owner, isOwnerLive: () => true });
  const binding = Object.freeze({ modelId: value.config.modelId, purpose: 'portable-backup',
    keyId: uuid(8358), fingerprint: 'a'.repeat(64), keyGeneration: 1, exportId,
    exportGeneration: 1, descriptorVersion: 2, descriptorSha256: 'b'.repeat(64) });
  const context = authority.mint(req, owner, { kind: 'download', recoveryBinding: binding });
  const material = createBackupKeyOwnerMaterial({ roots, fsImpl: fsPort, crypto,
    assertAuthority: authority.assertAuthority });
  let useCount = 0;
  await expect(material.withRecoveryArtifact(binding, context, () => { useCount++; }))
    .rejects.toHaveProperty('code', 'C07B_BINDING_MISMATCH');
  expect(useCount).toBe(0);
  expect(artifactOpens).toBe(0);
  expect(artifactReads).toBe(0);
});

test('operation authority is branded, fresh-session checked and rejects forged or malformed lower-level contexts', () => {
  let currentActor = actor(8400, 3);
  const request = {};
  const authority = createBackupKeyOwnerAuthority({ modelId: uuid(8401),
    getOwner(req) { if (req === 'throw') throw new Error('auth unavailable'); return currentActor; },
    isOwnerLive(value) { if (value.userId === uuid(8402)) throw new Error('session lookup'); return true; } });
  expect(authority.isCurrentOwner(request, currentActor)).toBe(true);
  expect(authority.isCurrentOwner(request, null)).toBe(false);
  expect(authority.isCurrentOwner('throw', currentActor)).toBe(false);
  expect(authority.isCurrentOwner(request, { userId: currentActor.userId,
    sessionId: currentActor.sessionId, authorityRevision: 2 })).toBe(false);
  expect(authority.isCurrentOwner(request, { userId: currentActor.userId,
    sessionId: currentActor.sessionId, authorityRevision: -1 })).toBe(false);
  expect(authority.isCurrentOwner(request, { ...currentActor, unexpected: true })).toBe(false);
  expect(authority.isCurrentOwner(request,
    Object.assign(Object.create({ userId: currentActor.userId }), currentActor))).toBe(false);
  expect(authority.isCurrentOwner(request, { userId: uuid(8402), sessionId: uuid(9402), authorityRevision: 3 }))
    .toBe(false);
  const accessorActor = {};
  Object.defineProperties(accessorActor, { userId: { enumerable: true, get() { throw new Error('actor getter'); } },
    sessionId: { enumerable: true, value: currentActor.sessionId },
    authorityRevision: { enumerable: true, value: currentActor.authorityRevision } });
  expect(authority.isCurrentOwner(request, accessorActor)).toBe(false);

  const query = [1, Object.freeze({ value: 'public' })];
  const statusContext = authority.mint(request, currentActor, { kind: 'status', query });
  expect(authority.assertAuthority(statusContext, 'C07C_STATUS', [1, { value: 'public' }])).toBe(true);
  expect(authority.assertAuthority({}, 'C07C_STATUS', query)).toBe(false);
  expect(authority.assertAuthority(statusContext, 'wrong-action', query)).toBe(false);
  expect(authority.assertAuthority(statusContext, 'C07C_STATUS', new Proxy([], {}))).toBe(false);
  expect(authority.assertAuthority(statusContext, 'C07C_STATUS', new Proxy({}, {}))).toBe(false);
  expect(authority.assertAuthority(authority.mint(request, currentActor,
    { kind: 'status', query: new Date(0) }), 'C07C_STATUS', new Date(0))).toBe(false);
  const sparse = new Array(1);
  expect(authority.assertAuthority(authority.mint(request, currentActor, { kind: 'status', query: sparse }),
    'C07C_STATUS', sparse)).toBe(false);
  const getterData = {};
  Object.defineProperty(getterData, 'value', { enumerable: true, get() { throw new Error('metadata getter'); } });
  expect(authority.assertAuthority(statusContext, 'C07C_STATUS', [1, getterData])).toBe(false);
  const getterArray = [];
  Object.defineProperty(getterArray, '0', { enumerable: true, get() { throw new Error('array getter'); } });
  getterArray.length = 1;
  expect(authority.assertAuthority(authority.mint(request, currentActor,
    { kind: 'status', query: getterArray }), 'C07C_STATUS', getterArray)).toBe(false);
  expect(authority.assertAuthority(authority.mint(request, currentActor,
    { kind: 'status', query: undefined }), 'C07C_STATUS', undefined)).toBe(false);
  currentActor = actor(8400, 4);
  expect(authority.assertAuthority(statusContext, 'C07C_STATUS', query)).toBe(false);

  expect(() => createBackupKeyOwnerAuthority(null)).toThrow('BACKUP_KEY_AUTHORITY_INVALID');
  expect(() => createBackupKeyOwnerAuthority({ modelId: 'invalid', getOwner() {}, isOwnerLive() {} }))
    .toThrow('BACKUP_KEY_AUTHORITY_INVALID');
  const stillLive = actor(8410, 1);
  const specialized = createBackupKeyOwnerAuthority({ modelId: uuid(8411), getOwner: () => stillLive,
    isOwnerLive: () => true });
  const specialReq = {};
  expect(specialized.mint(specialReq, null, { kind: 'status', query: {} })).toBeNull();
  expect(specialized.mint(specialReq, stillLive, new Proxy({}, {}))).toBeNull();
  const specialContext = specialized.mint(specialReq, stillLive, { kind: 'status', query: null });
  expect(specialized.assertAuthority(specialContext, 'C07C_STATUS', null)).toBe(true);
  expect(specialized.assertAuthority(specialContext, 'C07C_STATUS', undefined)).toBe(false);
  const symbolMetadata = { value: true };
  symbolMetadata[Symbol('extra')] = false;
  expect(specialized.assertAuthority(specialized.mint(specialReq, stillLive,
    { kind: 'status', query: symbolMetadata }), 'C07C_STATUS', symbolMetadata)).toBe(false);

  const actionRequest = Object.freeze({ opId: uuid(8412), expectedRevision: 0,
    type: 'ACTIVATE_CANDIDATE', keyId: uuid(8413) });
  const actionContext = specialized.mint(specialReq, stillLive,
    { kind: 'operation', request: actionRequest });
  expect(specialized.assertAuthority(actionContext, 'ACTIVATE_CANDIDATE', { modelId: uuid(8411),
    purpose: 'portable-backup', keyId: actionRequest.keyId, fingerprint: 'a'.repeat(64), keyGeneration: 1 }))
    .toBe(false);
  expect(specialized.assertAuthority(actionContext, 'other-action', {})).toBe(false);

  const exportRequest = Object.freeze({ opId: uuid(8414), expectedRevision: 0,
    type: 'EXPORT_RECOVERY', keyId: uuid(8415), exportId: uuid(8416) });
  const exportContext = specialized.mint(specialReq, stillLive,
    { kind: 'operation', request: exportRequest });
  expect(specialized.assertAuthority(exportContext, 'BEGIN_EXPORT', { descriptorSha256: 'a'.repeat(64) })).toBe(false);
  expect(specialized.assertAuthority(exportContext, 'EXPORT_PUBLISHED', {})).toBe(false);
  expect(specialized.assertAuthority(exportContext, 'C07B_DESCRIBE_RECOVERY', {})).toBe(false);
  expect(specialized.assertAuthority(exportContext, 'C07B_PUBLISH_RECOVERY', {})).toBe(false);
  expect(specialized.assertAuthority(exportContext, 'C07B_BORROW_KEY', {})).toBe(false);
  expect(specialized.assertAuthority(exportContext, 'C07B_BORROW_RECOVERY', {})).toBe(false);

  const exportDescription = { modelId: uuid(8411), purpose: 'portable-backup', keyId: exportRequest.keyId,
    fingerprint: 'b'.repeat(64), keyGeneration: 1, exportId: exportRequest.exportId,
    exportGeneration: 1, descriptorVersion: 1 };
  const derivedContext = specialized.mint(specialReq, stillLive, { kind: 'operation', request: exportRequest,
    exportDescription });
  expect(specialized.assertAuthority(derivedContext, 'C07B_DESCRIBE_RECOVERY', exportDescription)).toBe(true);
  const descriptorSha256 = 'c'.repeat(64);
  const derivedBinding = { ...exportDescription, descriptorSha256 };
  expect(specialized.assertAuthority(derivedContext, 'BEGIN_EXPORT',
    { ...derivedBinding, fingerprint: 'e'.repeat(64) })).toBe(false);
  expect(specialized.assertAuthority(derivedContext, 'BEGIN_EXPORT', derivedBinding)).toBe(true);
  expect(specialized.assertAuthority(derivedContext, 'C07B_PUBLISH_RECOVERY',
    { ...derivedBinding, descriptorSha256: 'd'.repeat(64) })).toBe(false);
  expect(specialized.assertAuthority(derivedContext, 'C07B_PUBLISH_RECOVERY', derivedBinding)).toBe(true);
  expect(specialized.assertAuthority(derivedContext, 'EXPORT_PUBLISHED', derivedBinding)).toBe(true);
  const liveFailure = createBackupKeyOwnerAuthority({ modelId: uuid(8417), getOwner: () => stillLive,
    isOwnerLive() { throw new Error('live session lookup failure'); } });
  expect(liveFailure.isCurrentOwner(specialReq, stillLive)).toBe(false);
});

test('confirmation helper bounds attempts and grants, deletes mismatched tokens, and refuses broken clocks/random providers', () => {
  const value = fixture();
  let now = 100;
  const confirmation = createBackupKeyOwnerConfirmation({ config: value.config, crypto, now: () => now });
  const first = actor(8500);
  expect(confirmation.admit(null, '192.0.2.1')).toBeNull();
  expect(confirmation.admit(new Proxy(first, {}), '192.0.2.1')).toBeNull();
  expect(confirmation.admit({ ...first, extra: true }, '192.0.2.1')).toBeNull();
  expect(confirmation.admit(Object.assign(Object.create({ role: 'owner' }), first), '192.0.2.1')).toBeNull();
  const symbolActor = { ...first, [Symbol('extra')]: true };
  expect(confirmation.admit(symbolActor, '192.0.2.1')).toBeNull();
  const getterActor = {};
  Object.defineProperties(getterActor, { userId: { enumerable: true, get() { throw new Error('actor getter'); } },
    sessionId: { enumerable: true, value: first.sessionId },
    authorityRevision: { enumerable: true, value: first.authorityRevision } });
  expect(confirmation.admit(getterActor, '192.0.2.1')).toBeNull();
  expect(confirmation.admit(first, '')).toBeNull();
  expect(confirmation.admit(first, 'x'.repeat(256))).toBeNull();
  expect(confirmation.admit(first, '192.0.2.1')).toBe(true);
  for (let index = 1; index < value.config.limits.actorAttempts; index++) {
    expect(confirmation.admit(first, '192.0.2.1')).toBe(true);
  }
  expect(confirmation.admit(first, '192.0.2.1')).toBeNull();
  now += value.config.limits.windowMs;
  expect(confirmation.admit(first, '192.0.2.1')).toBe(true);

  const action = JSON.stringify({ type: 'INITIALIZE', expectedRevision: 0 });
  const issued = confirmation.issue(first, value.config.modelId, 'portable-backup', action);
  expect(issued.expiresAt).toBe(new Date(now + 300_000).toISOString());
  expect(confirmation.consume(issued.grant, actor(8501), value.config.modelId, 'portable-backup', action)).toBe(false);
  expect(confirmation.consume(issued.grant, first, value.config.modelId, 'portable-backup', action)).toBe(false);
  const replay = confirmation.issue(first, value.config.modelId, 'portable-backup', action);
  expect(confirmation.consume(replay.grant, first, value.config.modelId, 'portable-backup', `${action} `)).toBe(false);
  expect(confirmation.consume(replay.grant, first, value.config.modelId, 'portable-backup', action)).toBe(false);
  expect(confirmation.consume('not-a-grant', first, value.config.modelId, 'portable-backup', action)).toBe(false);
  expect(confirmation.consume('A'.repeat(43), first, value.config.modelId, 'portable-backup', action)).toBe(false);
  expect(confirmation.issue(null, value.config.modelId, 'portable-backup', action)).toBeNull();
  expect(confirmation.issue(first, 'invalid', 'portable-backup', action)).toBeNull();
  expect(confirmation.issue(first, value.config.modelId, 'account', action)).toBeNull();
  expect(confirmation.issue(first, value.config.modelId, 'portable-backup', '')).toBeNull();
  expect(confirmation.retryAfter()).toBe(900);

  const many = createBackupKeyOwnerConfirmation({ config: value.config, crypto, now: () => now });
  for (let index = 0; index < GRANT_LIMIT; index++) {
    expect(many.issue(first, value.config.modelId, 'portable-backup', action)).toBeTruthy();
  }
  expect(many.issue(first, value.config.modelId, 'portable-backup', action)).toBeNull();
  now += 5 * 60 * 1000 + 1;
  expect(many.issue(first, value.config.modelId, 'portable-backup', action)).toBeTruthy();
  expect(BUCKET_LIMIT).toBe(1024);

  const malformedConfig = parseBackupKeyOwnerConfig({ env: { BACKUP_KEY_MANAGEMENT_ENABLED: '0' },
    notesDir: value.notesDir, dataRoots: [value.notesDir] });
  expect(() => createBackupKeyOwnerConfirmation({ config: malformedConfig, crypto, now: () => now }))
    .toThrow('C07B_INVALID_INPUT');
  expect(() => createBackupKeyOwnerConfirmation(null)).toThrow('C07B_INVALID_INPUT');
  expect(() => createBackupKeyOwnerConfirmation({ config: value.config, crypto, now: null }))
    .toThrow('C07B_INVALID_INPUT');

  const brokenClock = createBackupKeyOwnerConfirmation({ config: value.config, crypto, now: () => Number.NaN });
  expect(brokenClock.admit(first, '192.0.2.1')).toBeNull();
  expect(brokenClock.issue(first, value.config.modelId, 'portable-backup', action)).toBeNull();
  expect(brokenClock.consume(issued.grant, first, value.config.modelId, 'portable-backup', action)).toBe(false);

  const brokenRandom = createBackupKeyOwnerConfirmation({ config: value.config,
    crypto: Object.assign(Object.create(crypto), { randomBytes() { throw new Error('random failure'); } }), now: () => now });
  expect(() => brokenRandom.issue(first, value.config.modelId, 'portable-backup', action))
    .toThrow('BACKUP_KEY_CONFIRM_UNAVAILABLE');
  const shortRandom = createBackupKeyOwnerConfirmation({ config: value.config,
    crypto: Object.assign(Object.create(crypto), { randomBytes() { return Buffer.alloc(31); } }), now: () => now });
  expect(() => shortRandom.issue(first, value.config.modelId, 'portable-backup', action))
    .toThrow('BACKUP_KEY_CONFIRM_UNAVAILABLE');
  const noFillRandom = createBackupKeyOwnerConfirmation({ config: value.config,
    crypto: Object.assign(Object.create(crypto), { randomBytes() { return {}; } }), now: () => now });
  expect(() => noFillRandom.issue(first, value.config.modelId, 'portable-backup', action))
    .toThrow('BACKUP_KEY_CONFIRM_UNAVAILABLE');
  const overflowClock = createBackupKeyOwnerConfirmation({ config: value.config, crypto,
    now: () => Number.MAX_SAFE_INTEGER - 1 });
  expect(overflowClock.issue(first, value.config.modelId, 'portable-backup', action)).toBeNull();
  expect(() => createBackupKeyOwnerConfirmation({ config: value.config, crypto: null, now: () => now }))
    .toThrow('C07B_INVALID_INPUT');
});

test('strict action/selection/restore validators strip request-local sources without invoking getters', async () => {
  const value = fixture();
  const binding = { modelId: value.config.modelId, purpose: 'portable-backup', keyId: uuid(8600),
    fingerprint: 'a'.repeat(64), keyGeneration: 1, exportId: uuid(8601), exportGeneration: 1,
    descriptorVersion: 1, descriptorSha256: 'b'.repeat(64) };
  expect(parseOwnerBinding(binding)).toEqual(binding);
  expect(parseOwnerBinding(Object.assign(Object.create(null), binding))).toEqual(binding);
  expect(() => parseOwnerBinding(new Proxy({}, {}))).toThrow('BACKUP_KEY_INVALID_INPUT');
  const bindingGetter = { ...binding };
  Object.defineProperty(bindingGetter, 'modelId', { enumerable: true, get() { throw new Error('binding getter'); } });
  expect(() => parseOwnerBinding(bindingGetter)).toThrow('BACKUP_KEY_INVALID_INPUT');
  expect(parseOwnerActionRequest({ opId: uuid(8602), expectedRevision: 2, type: 'DOWNLOAD_RECOVERY', binding }))
    .toMatchObject({ type: 'DOWNLOAD_RECOVERY', binding });
  expect(() => parseOwnerActionRequest({ opId: uuid(8602), expectedRevision: -1,
    type: 'DOWNLOAD_RECOVERY', binding })).toThrow('BACKUP_KEY_INVALID_INPUT');
  expect(parseOwnerActionRequest({ opId: uuid(8603), expectedRevision: 0, type: 'INITIALIZE' }).type)
    .toBe('INITIALIZE');
  expect(parseOwnerActionRequest(Object.assign(Object.create(null), {
    opId: uuid(8611), expectedRevision: 0, type: 'INITIALIZE'
  })).type).toBe('INITIALIZE');
  expect(parseOwnerActionRequest({ opId: uuid(8604), expectedRevision: 3, type: 'RESTORE_MATERIAL',
    jobId: uuid(8605), sha256: 'c'.repeat(64), phase: 'apply', sourceSha256: 'd'.repeat(64) }).phase)
    .toBe('apply');
  expect(parseOwnerSelection({ mode: 'managed-key', modelId: value.config.modelId,
    keyId: uuid(8606), fingerprint: 'e'.repeat(64), expectedRevision: 3 }).mode).toBe('managed-key');
  expect(parseOwnerRestoreBinding({ jobId: uuid(8607), sha256: 'f'.repeat(64), phase: 'preview' }).phase)
    .toBe('preview');
  for (const invalid of [null, { ...binding, extra: true }, { ...binding, descriptorVersion: 2 },
    { mode: 'plain', modelId: value.config.modelId, keyId: uuid(8606), fingerprint: 'e'.repeat(64), expectedRevision: 3 }]) {
    expect(() => (Object.hasOwn(invalid || {}, 'mode') ? parseOwnerSelection(invalid) : parseOwnerBinding(invalid)))
      .toThrow('BACKUP_KEY_INVALID_INPUT');
  }
  expect(() => parseOwnerRestoreBinding({ jobId: uuid(8607), sha256: 'bad', phase: 'preview' }))
    .toThrow('BACKUP_KEY_INVALID_INPUT');
  expect(() => parseOwnerRestoreBinding({ jobId: uuid(8607), sha256: 'f'.repeat(64), phase: 'resume' }))
    .toThrow('BACKUP_KEY_INVALID_INPUT');
  expect(() => parseOwnerSelection({ mode: 'managed-key', modelId: value.config.modelId,
    keyId: uuid(8606), fingerprint: 'e'.repeat(64), expectedRevision: -1 })).toThrow('BACKUP_KEY_INVALID_INPUT');
  expect(() => parseOwnerActionRequest({ opId: uuid(8608), expectedRevision: 0, type: 'UNKNOWN' }))
    .toThrow('BACKUP_KEY_INVALID_INPUT');
  expect(() => parseOwnerActionRequest({ opId: uuid(8608), expectedRevision: 0,
    type: 'RESTORE_MATERIAL', jobId: uuid(8605), sha256: 'c'.repeat(64), phase: 'preview', sourceSha256: 'bad' }))
    .toThrow('BACKUP_KEY_INVALID_INPUT');
  expect(() => parseOwnerActionRequest(new Proxy({}, {}))).toThrow('BACKUP_KEY_INVALID_INPUT');
  const typeGetter = { opId: uuid(8609), expectedRevision: 0 };
  Object.defineProperty(typeGetter, 'type', { enumerable: true, get() { throw new Error('type getter'); } });
  expect(() => parseOwnerActionRequest(typeGetter)).toThrow('BACKUP_KEY_INVALID_INPUT');
  expect(() => parseOwnerActionRequest({ opId: uuid(8610), expectedRevision: 0 }))
    .toThrow('BACKUP_KEY_INVALID_INPUT');
  const actionGetter = { expectedRevision: 0, type: 'INITIALIZE' };
  Object.defineProperty(actionGetter, 'opId', { enumerable: true, get() { throw new Error('op getter'); } });
  expect(() => parseOwnerActionRequest(actionGetter)).toThrow('BACKUP_KEY_INVALID_INPUT');
  const sourceBody = { passphrase: 'fixture passphrase', extra: 'retained' };
  const stripped = stripOwnerRestoreFields(sourceBody);
  expect(stripped).toMatchObject({ valid: true, values: { passphrase: 'fixture passphrase' } });
  expect(sourceBody).toEqual({ extra: 'retained' });
  expect(stripOwnerRestoreFields(null).valid).toBe(false);
  expect(stripOwnerRestoreFields('invalid').valid).toBe(false);
  expect(stripOwnerRestoreFields(new Date()).valid).toBe(false);
  const fixed = {};
  Object.defineProperty(fixed, 'recoveryFile', { value: 'not removable', enumerable: true, configurable: false });
  expect(stripOwnerRestoreFields(fixed).valid).toBe(false);
  expect(stripOwnerRestoreFields(new Proxy({}, {})).valid).toBe(false);
  const getterBody = {};
  Object.defineProperty(getterBody, 'passphrase', { enumerable: true, get() { throw new Error('secret getter'); } });
  expect(stripOwnerRestoreFields(getterBody).valid).toBe(false);
  const writableFixed = {};
  Object.defineProperty(writableFixed, 'passphrase', { value: 'temporary', enumerable: true,
    configurable: false, writable: true });
  expect(stripOwnerRestoreFields(writableFixed).valid).toBe(true);
  expect(writableFixed.passphrase).toBeUndefined();
});

test('uploaded recovery source uses the exact canonical portable v1 binding without a local model anchor', () => {
  const material = Buffer.alloc(32, 0x37).toString('base64url');
  const passphrase = Buffer.from(material, 'utf8');
  const fingerprint = crypto.createHash('sha256').update(passphrase).digest('hex');
  passphrase.fill(0);
  const description = { modelId: uuid(8700), purpose: 'portable-backup', keyId: uuid(8701), fingerprint,
    keyGeneration: 1, exportId: uuid(8702), exportGeneration: 1, descriptorVersion: 1 };
  const artifact = encodeRecoveryCandidate(description, material);
  const handle = decodeRecoveryCandidateSource(artifact);
  expect(handle.binding).toEqual({ ...description,
    descriptorSha256: crypto.createHash('sha256').update(artifact).digest('hex') });
  expect(handle.material.toString('utf8')).toBe(material);
  handle.release();
  expect(handle.material.every(byte => byte === 0)).toBe(true);

  const wrongPurpose = JSON.parse(artifact.toString('utf8'));
  wrongPurpose.purpose = 'another-purpose';
  const nonPortable = Buffer.from(`${JSON.stringify(wrongPurpose)}\n`, 'utf8');
  const error = (() => { try { decodeRecoveryCandidateSource(nonPortable); } catch (caught) { return caught; } })();
  expect(getArtifactFailure(error)).toMatchObject({ code: 'C07B_INVALID_ARTIFACT' });
  artifact.fill(0);
  nonPortable.fill(0);
});
