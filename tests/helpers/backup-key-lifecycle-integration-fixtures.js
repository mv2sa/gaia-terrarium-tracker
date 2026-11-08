'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const NativeDatabase = require('better-sqlite3');
const { createFixtureKeyAdapter, getKeyAdapterFailure } = require('../../lib/backup-key-material');
const { createKeyLifecycleModel } = require('../../lib/backup-key-lifecycle-model');
const { createFixtureLifecycleCoordinator } = require('../../lib/backup-key-lifecycle-coordinator');
const { createFixtureLifecycleStore } = require('../../lib/backup-key-lifecycle-store');

const NATIVE_SHA256 = 'df9fbd0d061f360d81fb51e265c53c9605020bd68219e34f33c07c85de15719a';
const MODEL_ID = '00000000-0000-4000-8000-000000070001';
const IDS = Object.freeze({ key1: '00000000-0000-4000-8000-000000000701',
  key2: '00000000-0000-4000-8000-000000000702', key3: '00000000-0000-4000-8000-000000000703',
  export1: '00000000-0000-4000-8000-000000001701', export2: '00000000-0000-4000-8000-000000001702',
  create1: '00000000-0000-4000-8000-000000002701', exportOp1: '00000000-0000-4000-8000-000000002702',
  ack1: '00000000-0000-4000-8000-000000002703', activate1: '00000000-0000-4000-8000-000000002704',
  archive: '00000000-0000-4000-8000-000000002705', create2: '00000000-0000-4000-8000-000000002706',
  exportOp2: '00000000-0000-4000-8000-000000002707', ack2: '00000000-0000-4000-8000-000000002708',
  activate2: '00000000-0000-4000-8000-000000002709', decrypt: '00000000-0000-4000-8000-000000002710',
  lose2: '00000000-0000-4000-8000-000000002711', consumer: '00000000-0000-4000-8000-000000002712',
  conflict: '00000000-0000-4000-8000-000000002713', lostEncrypt1: '00000000-0000-4000-8000-000000002714',
  lostEncrypt2: '00000000-0000-4000-8000-000000002715', create3: '00000000-0000-4000-8000-000000002716',
  leaseCrash: '00000000-0000-4000-8000-000000002717', leaseRebase: '00000000-0000-4000-8000-000000002718',
  raceCreate: '00000000-0000-4000-8000-000000002719', export3: '00000000-0000-4000-8000-000000001703',
  exportOp3: '00000000-0000-4000-8000-000000002720', ack3: '00000000-0000-4000-8000-000000002721',
  activate3: '00000000-0000-4000-8000-000000002722' });
const REGISTRY = Object.freeze({ default_terrarium: 'habitat', terrariums: Object.freeze([
  Object.freeze({ id: 'habitat', name: 'Habitat', role: 'animal', has_camera: false, has_sensors: false })
]) });
const CONFIG_BYTES = Buffer.from('{"temperature":23.5,"fixture":"blue-whale-c07c"}', 'utf8');

function fixedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function validatePrivateDirectory(directory) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory) || path.resolve(directory) !== directory) {
    throw fixedError('C07C_FIXTURE_ROOT_INVALID');
  }
  let stat;
  try { stat = fs.lstatSync(directory); }
  catch { throw fixedError('C07C_FIXTURE_ROOT_INVALID'); }
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() ||
      (stat.mode & 0o777) !== 0o700 || fs.realpathSync(directory) !== directory) {
    throw fixedError('C07C_FIXTURE_ROOT_INVALID');
  }
  return directory;
}

function validatePrivateFile(file) {
  let stat;
  try { stat = fs.lstatSync(file); }
  catch { throw fixedError('C07C_CASE_FILE_INVALID'); }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== process.getuid() ||
      (stat.mode & 0o777) !== 0o600 || stat.nlink !== 1) throw fixedError('C07C_CASE_FILE_INVALID');
  return file;
}

function validateNativeBinding(binding, { optional = false } = {}) {
  if ((binding === undefined || binding === null || binding === '') && optional) return undefined;
  if (typeof binding !== 'string' || !path.isAbsolute(binding) || path.resolve(binding) !== binding) {
    throw fixedError('C07C_NATIVE_BINDING_INVALID');
  }
  let stat;
  let digest;
  try {
    stat = fs.lstatSync(binding);
    digest = crypto.createHash('sha256').update(fs.readFileSync(binding)).digest('hex');
  } catch { throw fixedError('C07C_NATIVE_BINDING_INVALID'); }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== process.getuid() || digest !== NATIVE_SHA256) {
    throw fixedError('C07C_NATIVE_BINDING_INVALID');
  }
  return binding;
}

function createCaseRoot(parent, label = 'case') {
  validatePrivateDirectory(parent);
  if (typeof label !== 'string' || !/^[a-z0-9-]{1,40}$/.test(label)) {
    throw fixedError('C07C_CASE_LABEL_INVALID');
  }
  const root = path.join(parent, `${label}-${crypto.randomBytes(8).toString('hex')}`);
  try { fs.mkdirSync(root, { mode: 0o700 }); }
  catch { throw fixedError('C07C_CASE_CREATE_FAILED'); }
  fs.chmodSync(root, 0o700);
  return root;
}

function ensureDirectory(directory) {
  try { fs.mkdirSync(directory, { mode: 0o700 }); }
  catch { throw fixedError('C07C_CASE_LAYOUT_EXISTS'); }
  fs.chmodSync(directory, 0o700);
}

function prepareCaseRoot(caseRoot) {
  validatePrivateDirectory(caseRoot);
  const notesDir = path.join(caseRoot, 'notes');
  const authDir = path.join(notesDir, 'auth');
  const habitatDir = path.join(notesDir, 'habitat');
  const layout = {
    notesDir,
    authDir,
    protectedRoot: path.join(authDir, 'backup-keys'),
    storeRoot: path.join(authDir, 'backup-lifecycle'),
    recoveryRoot: path.join(caseRoot, 'recovery'),
    archiveRoot: path.join(caseRoot, 'archives'),
    quarantineRoot: path.join(caseRoot, 'quarantine'),
    scratchRoot: path.join(caseRoot, 'scratch')
  };
  for (const directory of [notesDir, authDir, habitatDir, layout.protectedRoot, layout.storeRoot,
    layout.recoveryRoot, layout.archiveRoot, layout.quarantineRoot, layout.scratchRoot]) {
    ensureDirectory(directory);
  }
  fs.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify(REGISTRY), { flag: 'wx', mode: 0o600 });
  fs.writeFileSync(path.join(habitatDir, 'config.json'), CONFIG_BYTES, { flag: 'wx', mode: 0o600 });
  return Object.freeze({ ...layout, modelId: MODEL_ID });
}

function makeDatabaseConstructor(nativeBinding, hooks = {}) {
  const transactionCounts = { read: 0, write: 0 };
  function Database(filename, options) {
    const database = new NativeDatabase(filename, { ...options, ...(nativeBinding ? { nativeBinding } : {}) });
    let activeTransaction = null;
    const exec = database.exec.bind(database);
    const wrappedExec = sql => {
      const statement = String(sql).trim().replace(/\s+/g, ' ').replace(/;$/, '').toUpperCase();
      if (statement === 'BEGIN IMMEDIATE') activeTransaction = 'write';
      else if (statement === 'BEGIN') activeTransaction = 'read';
      if (statement === 'COMMIT' && activeTransaction) {
        const type = activeTransaction;
        const ordinal = ++transactionCounts[type];
        const before = type === 'read' ? hooks.beforeReadCommit : hooks.beforeWriteCommit;
        const after = type === 'read' ? hooks.afterReadCommit : hooks.afterWriteCommit;
        if (typeof before === 'function') before(ordinal);
        const result = exec(sql);
        activeTransaction = null;
        if (typeof after === 'function') after(ordinal);
        return result;
      }
      const result = exec(sql);
      if (statement === 'ROLLBACK') activeTransaction = null;
      return result;
    };
    return new Proxy(database, { get(target, key) {
      if (key === 'exec') return wrappedExec;
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
  }
  return Database;
}

function openIntegrationFixture(caseRoot, options = {}) {
  const layout = prepareExistingCase(caseRoot);
  const nativeBinding = validateNativeBinding(options.nativeBinding || process.env.C07C_NATIVE_BINDING,
    { optional: options.allowDefaultBinding === true });
  const localAUTH = Object.freeze({ fixtureAuthority: true });
  const assertAuthority = context => context === localAUTH;
  const materialAdapter = createFixtureKeyAdapter({ modelId: layout.modelId, notesDir: layout.notesDir,
    protectedRoot: layout.protectedRoot, recoveryRoot: layout.recoveryRoot,
    dataRoots: Object.freeze([layout.notesDir]), assertAuthority });
  const model = createKeyLifecycleModel({ assertAuthority });
  const store = createFixtureLifecycleStore({ notesDir: layout.notesDir, storeRoot: layout.storeRoot,
    modelId: layout.modelId, Database: makeDatabaseConstructor(nativeBinding, options.databaseHooks), fsImpl: fs });
  const providerCalls = { create: 0, describe: 0, publish: 0, borrow: 0 };
  const providerSuccesses = { create: 0, describe: 0, publish: 0, borrow: 0 };
  const hooks = options.providerHooks || {};
  async function counted(name, method, args) {
    const before = hooks[`before${method[0].toUpperCase()}${method.slice(1)}`];
    if (typeof before === 'function') before();
    providerCalls[name]++;
    const result = await materialAdapter[method](...args);
    providerSuccesses[name]++;
    if (typeof hooks[`after${method[0].toUpperCase()}${method.slice(1)}`] === 'function') {
      hooks[`after${method[0].toUpperCase()}${method.slice(1)}`]();
    }
    return result;
  }
  const material = Object.freeze({
    createGeneratedKey: (...args) => counted('create', 'createGeneratedKey', args),
    describeRecovery: (...args) => counted('describe', 'describeRecovery', args),
    publishRecovery: (...args) => counted('publish', 'publishRecovery', args),
    withKeyMaterial: async (identity, context, use) => {
      if (typeof hooks.beforeWithKeyMaterial === 'function') hooks.beforeWithKeyMaterial();
      providerCalls.borrow++;
      const wrappedUse = async value => {
        await use(value);
        if (typeof hooks.afterMaterialUseBeforeRelease === 'function') hooks.afterMaterialUseBeforeRelease();
      };
      const result = await materialAdapter.withKeyMaterial(identity, context, wrappedUse);
      providerSuccesses.borrow++;
      if (typeof hooks.afterKeyMaterialRelease === 'function') hooks.afterKeyMaterialRelease();
      return result;
    }
  });
  const coordinator = createFixtureLifecycleCoordinator({ store, model, material,
    getMaterialFailure: getKeyAdapterFailure, assertAuthority });
  let closed = false;
  return Object.freeze({ ...layout, caseId: path.basename(caseRoot), caseRoot, localAUTH, coordinator,
    providerCalls, providerSuccesses,
    initialize: () => coordinator.initialize(localAUTH),
    status: () => coordinator.status({}, localAUTH),
    close() { coordinator.close(); closed = true; },
    get closed() { return closed; }
  });
}

function prepareExistingCase(caseRoot) {
  validatePrivateDirectory(caseRoot);
  const notesDir = path.join(caseRoot, 'notes');
  const authDir = path.join(notesDir, 'auth');
  const layout = { notesDir, authDir, protectedRoot: path.join(authDir, 'backup-keys'),
    storeRoot: path.join(authDir, 'backup-lifecycle'), recoveryRoot: path.join(caseRoot, 'recovery'),
    archiveRoot: path.join(caseRoot, 'archives'), quarantineRoot: path.join(caseRoot, 'quarantine'),
    scratchRoot: path.join(caseRoot, 'scratch') };
  for (const directory of [notesDir, authDir, layout.protectedRoot, layout.storeRoot,
    layout.recoveryRoot, layout.archiveRoot, layout.quarantineRoot, layout.scratchRoot]) {
    validatePrivateDirectory(directory);
  }
  validatePrivateDirectory(path.join(notesDir, 'habitat'));
  validatePrivateFile(path.join(notesDir, 'terrariums.json'));
  validatePrivateFile(path.join(notesDir, 'habitat', 'config.json'));
  if (!path.relative(authDir, layout.archiveRoot).startsWith('..') ||
      !path.relative(authDir, layout.recoveryRoot).startsWith('..')) throw fixedError('C07C_CASE_LAYOUT_INVALID');
  return Object.freeze({ ...layout, modelId: MODEL_ID });
}

function cleanupCaseRoot(caseRoot, fixtureParent, settlementKnown) {
  if (settlementKnown !== true) return false;
  validatePrivateDirectory(fixtureParent);
  validatePrivateDirectory(caseRoot);
  if (path.dirname(caseRoot) !== fixtureParent || !path.basename(caseRoot).startsWith('case-') &&
      !path.basename(caseRoot).startsWith('c07c-')) throw fixedError('C07C_CLEANUP_PATH_INVALID');
  fs.rmSync(caseRoot, { recursive: true, force: false });
  return true;
}

function createTinyArchive(fixture, keyId, operationId) {
  const { createBackupArchiveToFile } = require('../../lib/backup-export');
  const { ENCRYPTION_MODE } = require('../../lib/backup-encrypted-zip');
  const registry = JSON.parse(fs.readFileSync(path.join(fixture.notesDir, 'terrariums.json'), 'utf8'));
  const archivePath = path.join(fixture.archiveRoot, 'k1-encrypted.zip');
  const expectedConfigSha256 = crypto.createHash('sha256').update(CONFIG_BYTES).digest('hex');
  let archiveMetadata = null;
  const status = fixture.status();
  return fixture.coordinator.withMaterial({ opId: operationId, expectedRevision: status.head.modelRevision,
    keyId, usage: 'encrypt' }, fixture.localAUTH, async material => {
    const passphrase = material.toString('utf8');
    const encrypted = await createBackupArchiveToFile({ notesDir: fixture.notesDir, registry,
      generatedAt: '2026-01-01T00:00:00.000Z', tmpPath: path.join(fixture.archiveRoot, 'k1.tmp'),
      destPath: archivePath, scratchDir: path.join(fixture.archiveRoot, 'writer-scratch'),
      encryption: { mode: ENCRYPTION_MODE, passphrase } });
    const ciphertext = fs.readFileSync(encrypted.path);
    archiveMetadata = { size: ciphertext.length,
      sha256: crypto.createHash('sha256').update(ciphertext).digest('hex'), expectedConfigSha256,
      archivePath };
    ciphertext.fill(0);
  }).then(() => archiveMetadata);
}

async function verifyTinyArchive(fixture, keyId, operationId) {
  const { openEncryptedRestoreDataset } = require('../../lib/restore-encrypted-dataset');
  const archivePath = path.join(fixture.archiveRoot, 'k1-encrypted.zip');
  const ciphertext = fs.readFileSync(archivePath);
  const archiveSize = ciphertext.length;
  const archiveSha256 = crypto.createHash('sha256').update(ciphertext).digest('hex');
  const expectedConfigSha256 = crypto.createHash('sha256').update(CONFIG_BYTES).digest('hex');
  const expectedRegistry = Buffer.from(JSON.stringify(REGISTRY), 'utf8');
  const expectedRegistrySha256 = crypto.createHash('sha256').update(expectedRegistry).digest('hex');
  const protectedLeaves = fs.readdirSync(fixture.protectedRoot);
  const recoveryLeaves = fs.readdirSync(fixture.recoveryRoot);
  for (const leaf of protectedLeaves) validatePrivateFile(path.join(fixture.protectedRoot, leaf));
  for (const leaf of recoveryLeaves) validatePrivateFile(path.join(fixture.recoveryRoot, leaf));
  const databasePath = path.join(fixture.storeRoot, 'lifecycle.sqlite');
  validatePrivateFile(databasePath);
  const status = fixture.status();
  let payloadVerified = false;
  let actualKeyBytesAbsent = true;
  let publicInventoryCanariesPresent = false;
  let privateInventoryExcluded = false;
  try {
    await fixture.coordinator.withMaterial({ opId: operationId, expectedRevision: status.head.modelRevision,
      keyId, usage: 'decrypt' }, fixture.localAUTH, async material => {
      const dataset = await openEncryptedRestoreDataset({ archivePath,
        expectedSha256: archiveSha256, expectedSize: archiveSize,
        passphrase: material.toString('utf8'), scratchParent: fixture.quarantineRoot });
      try {
        const names = dataset.entries.map(entry => entry.name);
        let configMatched = false;
        let registryMatched = false;
        for (const entry of dataset.entries) {
          const bytes = await dataset.readEntryBuffer(entry.name);
          actualKeyBytesAbsent = actualKeyBytesAbsent && !bytes.includes(material);
          if (entry.name === 'notes/habitat/config.json') {
            configMatched = bytes.equals(CONFIG_BYTES) &&
              crypto.createHash('sha256').update(bytes).digest('hex') === expectedConfigSha256;
          }
          if (entry.name === 'notes/terrariums.json') {
            registryMatched = bytes.equals(expectedRegistry) &&
              crypto.createHash('sha256').update(bytes).digest('hex') === expectedRegistrySha256;
          }
          bytes.fill(0);
        }
        publicInventoryCanariesPresent = configMatched && registryMatched;
        privateInventoryExcluded = !names.some(name => name.startsWith('notes/auth/') ||
          name.endsWith('.key') || name.endsWith('.recovery.key') ||
          protectedLeaves.some(leaf => name.endsWith(leaf)) ||
          recoveryLeaves.some(leaf => name.endsWith(leaf)) || name.endsWith('lifecycle.sqlite'));
        payloadVerified = publicInventoryCanariesPresent && privateInventoryExcluded && actualKeyBytesAbsent;
      } finally { await dataset.close(); }
    });
  } finally { ciphertext.fill(0); }
  return Object.freeze({ verified: payloadVerified, actualKeyBytesAbsent, publicInventoryCanariesPresent,
    privateInventoryExcluded, protectedKeyCount: protectedLeaves.length, recoveryArtifactCount: recoveryLeaves.length,
    lifecycleDatabasePresent: true,
    quarantineEmpty: fs.readdirSync(fixture.quarantineRoot).length === 0,
    archiveSize, sha256: archiveSha256, plaintextSha256: expectedConfigSha256,
    registrySha256: expectedRegistrySha256 });
}

module.exports = Object.freeze({ NATIVE_SHA256, MODEL_ID, IDS, REGISTRY, CONFIG_BYTES,
  fixedError, validatePrivateDirectory, validatePrivateFile, validateNativeBinding, createCaseRoot, prepareCaseRoot,
  prepareExistingCase, makeDatabaseConstructor, openIntegrationFixture, cleanupCaseRoot,
  createTinyArchive, verifyTinyArchive });
