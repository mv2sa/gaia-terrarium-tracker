'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { once } = require('node:events');
const { MIB, BUDGETS, splitPayload, createGeneratedSources, preflight } = require('./blue-whale-c05b');
const { runSevenZip, assertNativePayloads } = require('./blue-whale-c05a-native');
const { C05ProbeError } = require('./blue-whale-c05a-policy');
const { createStorageObserver, directoryInventory, hashFile, verifySourceFixture,
  findLocalDataOffset, damageRecordedArchive, installNoRemoteAssets,
  observePreparedRootsAtAdmission, dateString, validDate, writeSmall, prepareTarget,
  hashForReport, routeQuiescentNow } = require('./blue-whale-c06b-profile-observation');
const pins = require('../fixtures/blue-whale-c05a-artifacts.json');
const { openLoopback, closeLoopbacks, waitForRouteQuiescence: waitForOwnedRouteQuiescence,
  abortActualPreviewDuringDecrypt: abortOwnedHttpPreview } = require('./blue-whale-c06b-profile-http');
const { installMemoryObservation } = require('./blue-whale-c06b-profile-memory');
const { installDatasetIoObservation } = require('./blue-whale-c06b-profile-io');
const { phaseBudget, phaseExceeded, phaseBudgetPolicy } = require('./blue-whale-c06b-profile-budgets');
const { createPhaseProgress } = require('./blue-whale-c06b-phase-progress');
const { prepareOrdinaryCase, installApplyCostObserver } = require('./blue-whale-c06b-case-setup');

const CASES = new Set(['baseline', 'pattern-1mib', 'pattern-50mib', 'pattern-512mib', 'entries-5000', 'native-lifecycle']);
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const fail = code => { throw Object.assign(new Error('C06-b qualification stopped.'), { code }); };
const check = condition => { if (!condition) fail('C06B_EVIDENCE_INVALID'); };
const safeCode = error => /^[A-Z0-9_]+$/.test(error?.code || '') ? error.code : 'C06B_PROFILE_FAILED';
const requireQuiescent = condition => { if (!condition) fail('C06B_GROUP_UNCONFIRMED'); };
let activeStorageObservers = [];
let progressPath;
let phaseProgress;

function markProgress(stage) {
  if (!progressPath) return;
  fs.writeFileSync(progressPath, `${stage}\n`, { mode: 0o600 });
}

function verifySourcePins(artifactRoot) {
  check(process.platform === 'linux' && process.arch === 'x64' && Number(process.versions.node.split('.')[0]) === 22);
  const installedPackage = path.dirname(require.resolve('@zip.js/zip.js/package.json'));
  const installedNativePath = path.join(installedPackage, 'index-native.cjs');
  const nativeSha256 = hash(fs.readFileSync(installedNativePath));
  const frozen = JSON.parse(fs.readFileSync(path.join(artifactRoot,
    'reports/c05b-reviewed-candidate-20261104-r3/source-manifest.json'), 'utf8'));
  const supervisor = frozen.sources.find(entry => entry.path === 'tests/helpers/blue-whale-c05b.js');
  const supervisorSha256 = hash(fs.readFileSync(require.resolve('./blue-whale-c05b')));
  const sevenZipPath = path.join(artifactRoot, '7zip/7zz');
  const sevenZipStat = fs.lstatSync(sevenZipPath);
  const sevenZipSha256 = hash(fs.readFileSync(sevenZipPath));
  check(nativeSha256 === pins.candidate.entrySha256 && supervisor?.sha256 === supervisorSha256 &&
    sevenZipStat.isFile() && !sevenZipStat.isSymbolicLink() && sevenZipStat.uid === process.getuid() &&
    sevenZipSha256 === pins.sevenZip.binarySha256);
  return { installedNativeSha256: nativeSha256, c05SupervisorSha256: supervisorSha256,
    sevenZipBinarySha256: sevenZipSha256, zipJsVersion: pins.candidate.version,
    sevenZipVersion: pins.sevenZip.version };
}

function sourceSizes(id) {
  if (id === 'baseline') return [];
  if (id === 'pattern-1mib') return [MIB];
  if (id === 'pattern-50mib') return [50 * MIB];
  if (id === 'pattern-512mib') return splitPayload(510 * MIB);
  if (id === 'entries-5000') return Array(4997).fill(1024);
  if (id === 'native-lifecycle') return [50 * MIB];
  fail('C06B_INVALID_CASE');
}

function sourceKind(id) { return id === 'native-lifecycle' ? 'random' : 'pattern'; }

function refreshDescriptor(file) {
  const stat = fs.statSync(file);
  return { size: stat.size, sha256: hashFile(file) };
}

function resizeGeneratedFile(file, delta) {
  const current = fs.statSync(file).size, wanted = current + delta;
  check(Number.isSafeInteger(wanted) && wanted >= 0 && wanted <= 50 * MIB);
  if (delta < 0) {
    fs.truncateSync(file, wanted);
    return;
  }
  const fd = fs.openSync(file, 'a');
  const block = Buffer.alloc(65536, 0x5a);
  try {
    for (let remaining = delta; remaining > 0;) {
      const count = Math.min(remaining, block.length);
      let written = 0;
      while (written < count) written += fs.writeSync(fd, block, written, count - written);
      remaining -= count;
    }
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}

function manifestBytes(manifest) { return Buffer.from(JSON.stringify(manifest, null, 2)); }

function bindFixtureInventory(manifest, expected) {
  check(Array.isArray(manifest.files) && manifest.files.length === expected.size);
  const seen = new Set();
  for (const row of manifest.files) {
    const wanted = expected.get(row.path);
    check(wanted && !seen.has(row.path) && row.size === wanted.size && row.sha256 === wanted.sha256);
    seen.add(row.path);
  }
  const bytes = manifestBytes(manifest);
  return { manifestBytes: bytes, totalBytes: [...expected.values()].reduce((sum, item) => sum + item.size, 0) + bytes.length };
}

function projectFixtureArchive(id, archive, finalBound) {
  const projection = {
    archive: Object.freeze({ path: archive.path, size: archive.size, sha256: archive.sha256 }),
    uncompressedBytes: finalBound.totalBytes,
    manifestBytesLength: finalBound.manifestBytes.length,
    fixtureManifestSha256: hash(finalBound.manifestBytes)
  };
  if (id === 'native-lifecycle') projection.manifestBytes = finalBound.manifestBytes;
  return projection;
}

function makeExportApi({ notesDir, registry, outputDir, passphrase }) {
  const { createBackupArchiveToFile } = require('../../lib/backup-export');
  let sequence = 0;
  return async signal => {
    const index = sequence++;
    return createBackupArchiveToFile({ notesDir, registry,
      generatedAt: '2026-01-01T00:00:00.000Z',
      tmpPath: path.join(outputDir, `archive-${index}.tmp`),
      destPath: path.join(outputDir, `archive-${index}.zip`),
      scratchDir: path.join(outputDir, `scratch-${index}`), signal,
      encryption: { mode: 'aes-256-zip', passphrase } });
  };
}

async function prepareFixture(id, workspace, passphrase, phase) {
  const sourceRoot = path.join(workspace, 'generated-source');
  const notesDir = path.join(sourceRoot, 'notes');
  const habitatDir = path.join(notesDir, 'habitat');
  const payloadDir = path.join(habitatDir, 'photos', 'payload');
  const outputDir = path.join(sourceRoot, 'exports');
  for (const directory of [notesDir, habitatDir, path.join(habitatDir, 'photos'), outputDir]) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
  const registry = { default_terrarium: 'habitat', terrariums: [{ id: 'habitat',
    name: 'Qualification habitat', role: 'animal', has_camera: false, has_sensors: false }] };
  const baseEntries = new Map([
    ['notes/terrariums.json', Buffer.from(`${JSON.stringify(registry, null, 2)}\n`)],
    ['notes/habitat/config.json', Buffer.from('{"qualification":"c06b","version":1}\n')]
  ]);
  if (id === 'pattern-512mib') {
    const { migrateLegacyOccupancy, contextEpoch, validateOccupancyAuthority } = require('../../lib/occupancy-authority');
    const { canonicalizeBaseline } = require('../../lib/legacy-baseline-classifier');
    const migrated = migrateLegacyOccupancy({ baseline: { bioactive: false, residents: [] },
      installationTimezone: 'Etc/UTC', migrationInstant: '2026-01-01T00:00:00.000Z' });
    const baseline = { ...migrated, schema_version: 1,
      periods: migrated.periods.map(({ resident_id, start_at, end_at, primary }) => ({
        resident_id, start_at, end_at, ...(primary === undefined ? {} : { primary })
      })), context_epoch: '' };
    baseline.context_epoch = contextEpoch(baseline);
    check(validateOccupancyAuthority(baseline).valid);
    check(migrateLegacyOccupancy({ baseline, installationTimezone: 'Etc/UTC',
      migrationInstant: '2026-01-01T00:00:00.000Z' }) === baseline);
    check(canonicalizeBaseline(baseline) === baseline);
    baseEntries.set('notes/habitat/enclosure_baseline.json', Buffer.from(JSON.stringify(baseline, null, 2)));
  }
  for (const [name, bytes] of baseEntries) writeSmall(path.join(sourceRoot, name), bytes);
  const generated = sourceSizes(id).length
    ? await phase('generate-independent-source-files', () => createGeneratedSources(
      payloadDir, sourceSizes(id), sourceKind(id)))
    : { sourceRoot: payloadDir, names: [], expected: new Map(), totalBytes: 0 };
  const expected = new Map([...baseEntries].map(([name, bytes]) =>
    [name, { size: bytes.length, sha256: hash(bytes) }]));
  for (const [name, descriptor] of generated.expected) {
    expected.set(`notes/habitat/photos/payload/${name}`, descriptor);
  }
  const exportApi = makeExportApi({ notesDir, registry, outputDir, passphrase });
  let archive = await phase('create-encrypted-fixture-through-gaia-export-api', exportApi);
  let bound = bindFixtureInventory(archive.manifest, expected);

  if (id === 'pattern-512mib') {
    // C06-a's calibration principle only: use a real manifest to measure its
    // bounded overhead, fill the last generated file in 64-KiB blocks, then
    // require the final independent plaintext+manifest total to be exact.
    const target = 512 * MIB;
    let gap = target - bound.totalBytes;
    check(gap > 0 && gap < 50 * MIB);
    const lastName = generated.names.at(-1);
    const lastPath = path.join(payloadDir, lastName);
    resizeGeneratedFile(lastPath, gap);
    expected.set(`notes/habitat/photos/payload/${lastName}`, refreshDescriptor(lastPath));
    fs.unlinkSync(archive.path);
    archive = await phase('create-exact-512mib-encrypted-fixture', exportApi);
    bound = bindFixtureInventory(archive.manifest, expected);
    if (bound.totalBytes !== target) {
      const adjustment = target - bound.totalBytes;
      check(Math.abs(adjustment) <= 16);
      resizeGeneratedFile(lastPath, adjustment);
      expected.set(`notes/habitat/photos/payload/${lastName}`, refreshDescriptor(lastPath));
      fs.unlinkSync(archive.path);
      archive = await phase('calibrate-exact-512mib-manifest-boundary', exportApi);
      bound = bindFixtureInventory(archive.manifest, expected);
    }
    check(bound.totalBytes === target);
  }
  if (id === 'entries-5000') check(expected.size + 1 === 5000);
  check(hashFile(path.join(sourceRoot, 'notes/terrariums.json')) === expected.get('notes/terrariums.json').sha256);
  for (const [name, descriptor] of expected) check(hashFile(path.join(sourceRoot, name)) === descriptor.sha256);
  const projected = projectFixtureArchive(id, archive, bound);
  return { sourceRoot, notesDir, registry, outputDir, archive: projected.archive, expected,
    ...(projected.manifestBytes ? { manifestBytes: projected.manifestBytes } : {}),
    manifestBytesLength: projected.manifestBytesLength,
    fixtureManifestSha256: projected.fixtureManifestSha256,
    uncompressedBytes: projected.uncompressedBytes,
    generatedFileCount: generated.names.length, generatedSourceBytes: generated.totalBytes };
}

function copyFileTreeFromFixture(fixture, externalDir) {
  for (const [name] of fixture.expected) {
    const destination = path.join(externalDir, name);
    fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
    fs.copyFileSync(path.join(fixture.sourceRoot, name), destination, fs.constants.COPYFILE_EXCL);
  }
  const manifestPath = path.join(externalDir, 'backup-manifest.json');
  writeSmall(manifestPath, fixture.manifestBytes);
  return [...fixture.expected.keys(), 'backup-manifest.json'];
}

async function createExternalSevenZipFixture(fixture, workspace, artifactRoot, passphrase, phase) {
  const externalDir = path.join(workspace, 'external-7zip-source');
  fs.mkdirSync(externalDir, { mode: 0o700 });
  const names = copyFileTreeFromFixture(fixture, externalDir);
  const externalArchive = path.join(externalDir, 'external-input.zip');
  const binary = path.join(artifactRoot, '7zip/7zz');
  await phase('fixture-only-external-7zip-aes-source', () => runSevenZip({ mode: 'create', binary,
    cwd: externalDir, archivePath: externalArchive, names, password: passphrase, quiet: true,
    deadlineMs: BUDGETS.operationMs }));
  const expected = new Map(fixture.expected);
  expected.set('backup-manifest.json', { size: fixture.manifestBytes.length, sha256: hash(fixture.manifestBytes) });
  const listing = await phase('verify-external-7zip-fixture-listing', signal => runSevenZip({ mode: 'list', binary,
    cwd: externalDir, archivePath: externalArchive, signal, stdoutLimit: BUDGETS.listingBytes,
    deadlineMs: BUDGETS.operationMs }));
  assertNativePayloads(listing.entries, expected);
  return { path: externalArchive, expected, sha256: hashFile(externalArchive), size: fs.statSync(externalArchive).size,
    source: 'fixture-only pinned 7-Zip AES-256; no runtime 7-Zip dependency' };
}

function writeAtomic(file, bytes) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(temporary, bytes, { flag: 'wx', mode: 0o600 });
  const fileFd = fs.openSync(temporary, 'r');
  try { fs.fsyncSync(fileFd); } finally { fs.closeSync(fileFd); }
  fs.renameSync(temporary, file);
  const directoryFd = fs.openSync(path.dirname(file), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try { fs.fsyncSync(directoryFd); } finally { fs.closeSync(directoryFd); }
}

async function makeEnvironment(workspace, label, { interruptAfterSecondWrite = false, baselineMigration = false } = {}) {
  const express = require('express');
  const { createBackupRouter } = require('../../routes/backup');
  const { createBackupArchive } = require('../../lib/backup-export');
  const archive = require('../../lib/archive-helper');
  const preview = require('../../lib/restore-preview');
  const { correctLegacyJsonPaths } = require('../../lib/legacy-path-correction');
  const { cameraConfigurationValidation } = require('../../lib/camera-filename');
  const { assertNotAuthProtectedPath } = require('../../lib/auth-data-protection');
  const notesDir = path.join(workspace, 'installation', 'notes');
  const stagingDir = path.join(workspace, 'installation', 'restore-staging');
  const exportStagingDir = path.join(workspace, 'installation', 'export-staging');
  fs.mkdirSync(notesDir, { recursive: true, mode: 0o700 });
  const registryFile = path.join(notesDir, 'terrariums.json');
  const loadRegistry = () => fs.existsSync(registryFile)
    ? JSON.parse(fs.readFileSync(registryFile, 'utf8')) : { default_terrarium: null, terrariums: [] };
  const saveRegistry = registry => writeAtomic(registryFile, `${JSON.stringify(registry, null, 2)}\n`);
  let writes = 0;
  const writeFileAtomic = (file, bytes) => {
    writes += 1;
    if (interruptAfterSecondWrite && writes === 2) throw Object.assign(new Error('generated disk-full fault'), { code: 'ENOSPC' });
    writeAtomic(file, bytes);
  };
  const writeFileAtomicFromStream = (file, readable, options) => {
    writes += 1;
    const injectDiskFull = interruptAfterSecondWrite && writes === 2;
    const streamFs = injectDiskFull ? { ...fs, openSync(target, flags, ...args) {
      if (typeof flags === 'number' && (flags & fs.constants.O_CREAT) && (flags & fs.constants.O_EXCL)) {
        throw Object.assign(new Error('generated stream disk-full fault'), { code: 'ENOSPC' });
      }
      return fs.openSync(target, flags, ...args);
    } } : fs;
    // Fail through the actual primitive so its private cleanup evidence remains
    // authoritative; an unbranded callback exception must not certify cleanup.
    return require('../../lib/atomic-write-stream').writeFileAtomicFromStream(streamFs, file, readable, options);
  };
  const logger = { error() {}, log() {} };
  const lifecycleObservations = { withRestoreLocksCalls: 0, resumeAdmission: null };
  let router, storageObserver;
  const lifecycleRestoreHooks = baselineMigration ? { async withRestoreLocks(options, callback) {
    lifecycleObservations.withRestoreLocksCalls += 1;
    const interrupted = label === 'restart' && [...(router?.restoreJobs?.values() || [])]
      .some(job => job.status === 'applying' && Array.isArray(job.filesWritten) && job.filesWritten.length > 0);
    if (interrupted) {
      try { lifecycleObservations.resumeAdmission = observePreparedRootsAtAdmission(storageObserver, 2); }
      catch (_) { fail('C06B_PREPARED_STORE_PROOF_FAILED'); }
    }
    return callback({ baselineLocksHeld: new Set() });
  } } : undefined;
  const deps = {
    fs, path, crypto, notesDir, registryFile,
    parseRestoreArchiveUpload: (req, res, next) => next(),
    createBackupArchive, decodeBackupBase64: preview.decodeBackupBase64,
    readBackupManifest: preview.readBackupManifest,
    readZipEntryBuffer: archive.readZipEntryBuffer,
    listZipEntries: archive.listZipEntries,
    assertNoSymlinkPathComponents: archive.assertNoSymlinkPathComponents,
    assertNotAuthProtectedPath, buildRestorePreview: preview.buildRestorePreview,
    fileTargetPath: preview.fileTargetPath, RestorePreviewError: preview.RestorePreviewError,
    correctLegacyJsonPaths, loadRegistry, saveRegistry,
    async mutateRegistryDurably(mutator) {
      const next = await mutator(loadRegistry()); saveRegistry(next); return next;
    },
    getRegistryTerrariums(registry = loadRegistry()) {
      return (Array.isArray(registry?.terrariums) ? registry.terrariums : []).filter(item =>
        item && typeof item.id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(item.id));
    },
    getTerrariumPathsStrict(id) {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(id)) throw new Error('invalid terrarium identifier');
      const base = path.join(notesDir, id);
      return { baseDir: base, photosDir: path.join(base, 'photos'), observationsDir: path.join(base, 'observations'),
        sensorsDir: path.join(base, 'sensors') };
    },
    cameraConfigurationValidation, writeFileAtomic, writeFileAtomicFromStream, isValidTrendDate: validDate,
    getLocalDateStr: dateString, backupExportJobs: new Map(), backupExportState: { activeJobId: null },
    env: { BACKUP_RESTORE_STAGING_DIR: stagingDir, BACKUP_EXPORT_STAGING_DIR: exportStagingDir },
    logger, authorizeOwner: async () => true,
    setImmediateFn: fn => setImmediate(fn), setIntervalFn: () => ({ unref() {} }), clearIntervalFn() {},
    nowFn: () => Date.now(), dateFactory: () => new Date('2026-01-01T00:00:00.000Z'),
    ...(lifecycleRestoreHooks ? { lifecycleRestoreHooks } : {}),
    ...(baselineMigration ? { evergreenCutover: { baseline_migration: true } } : {})
  };
  router = createBackupRouter(deps);
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use(router);
  const endpoint = await openLoopback(app);
  return { label, app: endpoint, router, deps, notesDir, stagingDir, registryFile, lifecycleObservations,
    setStorageObserver(observer) { storageObserver = observer; } };
}

const JOB_PATH = '/api/backup/restore/jobs';
const uploadJob = (app, archivePath) => require('supertest')(app).post(JOB_PATH).set('Connection', 'close').attach('archive', archivePath);
const previewJob = (app, job, passphrase) => require('supertest')(app).post(`${JOB_PATH}/${job.id}/preview`)
  .set('Connection', 'close').send(passphrase === undefined ? {} : { passphrase });
const applyJob = (app, job, passphrase) => require('supertest')(app).post(`${JOB_PATH}/${job.id}/apply`)
  .set('Connection', 'close').send({ sha256: job.sha256, mode: 'additive', ...(passphrase === undefined ? {} : { passphrase }) });

function attachStorageObserver(environment, archivePath, workspaceRoot) {
  const observer = createStorageObserver({ stagingDir: environment.stagingDir,
    notesDir: environment.notesDir, sourceArchive: archivePath, workspaceRoot });
  observer.start();
  environment.setStorageObserver(observer);
  environment.storageObserver = observer;
  activeStorageObservers.push(observer);
  return observer;
}

async function postMeasured(phase, name, requestFactory, environment) {
  return phase(name, signal => new Promise((resolve, reject) => {
    const testRequest = requestFactory();
    let settled = false;
    const finish = async result => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', abortRequest);
      try {
        if (result.clientAborted && environment) requireQuiescent(await waitForRouteQuiescence(environment));
        resolve(result);
      } catch (error) { reject(error); }
    };
    // Node EventTarget adopts thenables returned by listeners. SuperTest's
    // abort() returns the request; returning it would invoke then() after end().
    const abortRequest = () => { testRequest.abort(); };
    signal.addEventListener('abort', abortRequest, { once: true });
    testRequest.once('abort', () => { void finish({ clientAborted: true, status: null, code: null, response: null }); });
    testRequest.end((error, response) => {
      if (error && !response) {
        if (signal.aborted) { void finish({ clientAborted: true, status: null, code: null, response: null }); return; }
        reject(error); return;
      }
      void finish({ clientAborted: false, status: response.status,
        code: response.body?.code || null, response: response.body });
    });
  }));
}

function verifyTargetFidelity(fixture, environment) {
  for (const [archiveName, wanted] of fixture.expected) {
    if (archiveName === 'notes/terrariums.json') continue;
    const targetPath = path.join(environment.notesDir, archiveName.slice('notes/'.length));
    check(fs.existsSync(targetPath));
    const actual = refreshDescriptor(targetPath);
    check(actual.size === wanted.size && actual.sha256 === wanted.sha256);
  }
  const registryActual = JSON.parse(fs.readFileSync(environment.registryFile, 'utf8'));
  const registryExpected = { default_terrarium: fixture.registry.default_terrarium,
    terrariums: fixture.registry.terrariums };
  check(JSON.stringify(registryActual) === JSON.stringify(registryExpected));
}

function redactRouteRecordLeaks(environment, passphrase) {
  for (const name of fs.readdirSync(environment.stagingDir)) {
    if (!/\.json$/.test(name)) continue;
    const bytes = fs.readFileSync(path.join(environment.stagingDir, name), 'utf8');
    check(!bytes.includes(passphrase) && !bytes.includes('encrypted-restore-dataset'));
  }
}

async function waitForRouteQuiescence(environment) {
  return waitForOwnedRouteQuiescence(environment);
}

async function waitForFdBaseline(baseline) {
  const deadline = process.hrtime.bigint() + 2000000000n;
  let current = fs.readdirSync('/proc/self/fd').length;
  while (current !== baseline && process.hrtime.bigint() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 25));
    current = fs.readdirSync('/proc/self/fd').length;
  }
  return current;
}

async function runOrdinaryJob(fixture, environment, passphrase, phase, resumeCase) {
  const uploaded = await postMeasured(phase, 'actual-http-job-upload', () => uploadJob(environment.app, fixture.archive.path), environment);
  check(uploaded.status === 201);
  const job = uploaded.response;
  check(typeof job.id === 'string' && job.sha256 === fixture.archive.sha256 && job.size === fixture.archive.size);
  const preview = await postMeasured(phase, 'fresh-key-authenticated-preview', () => previewJob(environment.app, job, passphrase), environment);
  check(preview.status === 200 && preview.response.encrypted === true && preview.response.requires_passphrase === true);

  if (resumeCase) {
    const failed = await postMeasured(phase, 'confirmed-apply-checkpointed-interruption', () => applyJob(environment.app, job, passphrase), environment);
    check(failed.status === 500 && failed.code === 'RESTORE_DISK_FULL');
    check(environment.router.restoreJobs.get(job.id)?.status === 'interrupted');
    const partialPaths = [...(environment.router.restoreJobs.get(job.id)?.filesWritten || [])];
    check(partialPaths.length >= 1);
    for (const archivePath of partialPaths) {
      const expected = fixture.expected.get(archivePath);
      check(expected);
      const written = path.join(environment.notesDir, archivePath.slice('notes/'.length));
      const actual = refreshDescriptor(written);
      check(actual.size === expected.size && actual.sha256 === expected.sha256);
    }
    const firstApplyStorage = environment.storageObserver.report();
    environment.storageObserver.stop();
    const { restoreJobPaths, restoreLockPath } = require('../../lib/restore-jobs');
    const recordPath = restoreJobPaths(environment.stagingDir, job.id).recordPath;
    const lockPath = restoreLockPath(environment.stagingDir);
    const recordBefore = fs.readFileSync(recordPath);
    const lockBefore = fs.readFileSync(lockPath);
    const restarted = await makeEnvironment(path.dirname(path.dirname(environment.notesDir)), 'restart', { baselineMigration: true });
    check(restarted.router.restoreJobs.get(job.id)?.status === 'interrupted');
    attachStorageObserver(restarted, fixture.archive.path, path.dirname(path.dirname(environment.notesDir)));
    const missing = await postMeasured(phase, 'resume-missing-key-refusal', () => applyJob(restarted.app, job, undefined), restarted);
    check(missing.status === 400 && missing.code === 'RESTORE_PASSPHRASE_REQUIRED');
    check(fs.readFileSync(recordPath).equals(recordBefore) && fs.readFileSync(lockPath).equals(lockBefore));
    const wrong = await postMeasured(phase, 'resume-wrong-key-refusal', () => applyJob(restarted.app, job, 'independent wrong material 123'), restarted);
    check(wrong.status === 400 && wrong.code === 'RESTORE_AUTHENTICATION_FAILED');
    check(fs.readFileSync(recordPath).equals(recordBefore) && fs.readFileSync(lockPath).equals(lockBefore));
    const resumed = await postMeasured(phase, 'fresh-key-confirmed-resume', () => applyJob(restarted.app, job, passphrase), restarted);
    check(resumed.status === 200 && resumed.response.success === true);
    check(restarted.router.restoreJobs.get(job.id)?.status === 'applied');
    verifyTargetFidelity(fixture, restarted);
    const replay = await postMeasured(phase, 'terminal-applied-replay-without-key', () => applyJob(restarted.app, job, undefined), restarted);
    check(replay.status === 200 && replay.response.idempotent_replay === true);
    redactRouteRecordLeaks(restarted, passphrase);
    const quiescent = await waitForRouteQuiescence(restarted);
    requireQuiescent(quiescent);
    const admission = restarted.lifecycleObservations.resumeAdmission;
    check(admission?.observedAtMutationLockAdmission && admission.preparedRootCount === 2 && admission.rootIdentitiesDistinct);
    const resumeStorage = restarted.storageObserver.report();
    restarted.storageObserver.stop();
    return { jobIdShape: 'uuid', jobStatus: 'applied-after-restart', previewStatus: preview.status,
      interruptedFilesWritten: partialPaths.length, interruptedPathsInventorySha256: hash(Buffer.from(JSON.stringify(partialPaths.sort()))),
      partialContentsVerified: true, missingKeyCode: missing.code, wrongKeyCode: wrong.code,
      resumedStatus: resumed.status, appliedReplayWithoutKey: true,
      authorityRestoreEnabled: true, baselineMigrationEnabled: true,
      preparedStoreAdmissionProof: admission,
      fidelityEntries: fixture.expected.size, fidelityInventorySha256: hashForReport(Buffer.from(JSON.stringify([...fixture.expected].map(([name, item]) => [name, item.size, item.sha256])))),
      storageAfterInterruptedApply: firstApplyStorage, storageAfterResume: resumeStorage,
      ownedCleanupQuiescent: true };
  }

  const applied = await postMeasured(phase, 'fresh-key-confirmed-apply', () => applyJob(environment.app, job, passphrase), environment);
  check(applied.status === 200 && applied.response.success === true);
  check(environment.router.restoreJobs.get(job.id)?.status === 'applied');
  verifyTargetFidelity(fixture, environment);
  const replay = await postMeasured(phase, 'terminal-applied-replay-without-key', () => applyJob(environment.app, job, undefined), environment);
  check(replay.status === 200 && replay.response.idempotent_replay === true);
  redactRouteRecordLeaks(environment, passphrase);
  const quiescent = await waitForRouteQuiescence(environment);
  requireQuiescent(quiescent);
  const storageEvidence = environment.storageObserver.report();
  environment.storageObserver.stop();
  return { jobIdShape: 'uuid', jobStatus: 'applied', previewStatus: preview.status,
    applyStatus: applied.status, appliedReplayWithoutKey: true,
    fidelityEntries: fixture.expected.size,
    fidelityInventorySha256: hashForReport(Buffer.from(JSON.stringify([...fixture.expected].map(([name, item]) => [name, item.size, item.sha256])))),
    storageLogicalCurrentAndPeak: storageEvidence,
    ownedCleanupQuiescent: true };
}

async function probeHeldVerifiedStream(fixture, workspace, passphrase, signal) {
  const { openEncryptedRestoreDataset } = require('../../lib/restore-encrypted-dataset');
  const scratchParent = path.join(workspace, 'held-stream-scratch');
  fs.mkdirSync(scratchParent, { mode: 0o700 });
  let dataset;
  try {
    dataset = await openEncryptedRestoreDataset({
      archivePath: fixture.archive.path, expectedSha256: fixture.archive.sha256, expectedSize: fixture.archive.size,
      passphrase, scratchParent, signal
    });
    const known = [...fixture.expected].find(([name, item]) => name.includes('/photos/payload/') && item.size >= 8 * MIB);
    check(known);
    const [knownName, knownDescriptor] = known;
    const candidate = dataset.entries.find(entry => entry.name === knownName);
    check(candidate && candidate.uncompressedSize === knownDescriptor.size && candidate.sha256 === knownDescriptor.sha256);
    const stream = await dataset.openEntryReadStream(candidate.name, { signal });
    stream.pause();
    let firstChunk = stream.read(65536);
    while (!firstChunk) { await once(stream, 'readable'); firstChunk = stream.read(65536); }
    check(firstChunk && firstChunk.length > 0);
    const digest = crypto.createHash('sha256');
    digest.update(firstChunk);
    let consumed = firstChunk.length, peakHeldReadableBytes = stream.readableLength;
    let prior = -1, stable = 0;
    let plateauObserved = false;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 50));
      const current = stream.readableLength;
      peakHeldReadableBytes = Math.max(peakHeldReadableBytes, current);
      check(current <= 2 * 65536);
      if (current >= 65536 && current === prior) stable += 1;
      else stable = 0;
      prior = current;
      if (stable >= 2) { plateauObserved = true; break; }
    }
    check(plateauObserved && peakHeldReadableBytes >= 65536 && consumed < knownDescriptor.size && stream.readableLength > 0);
    const ended = once(stream, 'end');
    stream.on('data', chunk => { digest.update(chunk); consumed += chunk.length; });
    stream.resume();
    await ended;
    check(consumed === knownDescriptor.size && digest.digest('hex') === knownDescriptor.sha256);
    const close = await dataset.close();
    dataset = null;
    requireQuiescent(close.quiescent === true && close.cleanupComplete === true);
    return { componentOnly: true, entryNameInventorySha256: hash(Buffer.from(knownName)), entryBytes: knownDescriptor.size,
      heldReadableBytes: peakHeldReadableBytes, resumedToEof: true,
      plateauObserved, plateauSamples: stable, queueCeilingBytes: 2 * 65536,
      knownFixtureHashVerified: true, closeQuiescent: close.quiescent, closeCleanupComplete: close.cleanupComplete };
  } finally {
    if (dataset) {
      const close = await dataset.close();
      requireQuiescent(close.quiescent === true && close.cleanupComplete === true);
    }
  }
}

async function abortActualPreviewDuringDecrypt(environment, job, uploadPath, passphrase,
  payloadName, payloadExpectedBytes, expectedCipherBytes, phase) {
  return abortOwnedHttpPreview({ environment, job, uploadPath, passphrase,
    payloadName, payloadExpectedBytes, expectedCipherBytes, phase });
}

async function runNativeLifecycle(fixture, workspace, artifactRoot, passphrase, phase, probeOptions) {
  const external = await createExternalSevenZipFixture(fixture, workspace, artifactRoot, passphrase, phase);
  const importedFixture = { ...fixture, archive: external };
  const targetRoot = path.dirname(path.dirname(path.join(workspace, 'installation', 'notes')));
  const environment = await makeEnvironment(targetRoot, 'native-lifecycle');
  const storageObserver = attachStorageObserver(environment, external.path, workspace);
    prepareTarget(environment);
  const before = directoryInventory(environment.notesDir);
  const uploaded = await postMeasured(phase, 'actual-http-job-upload-external-7zip-source',
    () => uploadJob(environment.app, external.path), environment);
  check(uploaded.status === 201 && uploaded.response.sha256 === external.sha256);
  const job = uploaded.response;
  const { restoreJobPaths } = require('../../lib/restore-jobs');
  const uploadPath = restoreJobPaths(environment.stagingDir, job.id).uploadPath;
  const knownPayload = [...fixture.expected].find(([name, item]) => name.includes('/photos/payload/') && item.size >= 8 * MIB);
  check(knownPayload);
  const cancellation = await abortActualPreviewDuringDecrypt(environment, job, uploadPath, passphrase,
    knownPayload[0], knownPayload[1].size, external.size, phase);
  markProgress('native-cancellation-request-settled');
  requireQuiescent(routeQuiescentNow(environment));
  check(directoryInventory(environment.notesDir).digest === before.digest);
  const cancellationStorage = storageObserver.report();
  storageObserver.stop();
  if (probeOptions.injectPostCancellationFailure) fail('C06B_INTENTIONAL_POST_CANCEL_FAILURE');

  // Independent component-only consumer pressure probe. The job cancellation
  // above remains a separate HTTP operation and is not replaced by this check.
  const heldStream = await phase('verified-held-stream-pressure-resume-close', signal =>
    probeHeldVerifiedStream(importedFixture, workspace, passphrase, signal));
  markProgress('native-held-stream-probe-settled');

  // Damage a late encrypted payload byte after the fixture's own valid export;
  // upload then records this damaged ciphertext's own hash before authentication.
  const lateEntry = [...fixture.expected.keys()].filter(name => name !== 'notes/terrariums.json' &&
    name !== 'notes/habitat/config.json').at(-1);
  check(lateEntry);
  const damagedPath = path.join(workspace, 'late-auth-damaged.zip');
  const damaged = damageRecordedArchive(external.path, damagedPath, lateEntry);
  const badEnvironment = await makeEnvironment(path.join(workspace, 'late-auth-install'), 'late-auth');
  const badStorageObserver = attachStorageObserver(badEnvironment, damagedPath, workspace);
  prepareTarget(badEnvironment);
  const badBefore = directoryInventory(badEnvironment.notesDir);
  const badUpload = await postMeasured(phase, 'actual-http-upload-own-recorded-damaged-ciphertext',
    () => uploadJob(badEnvironment.app, damagedPath), badEnvironment);
  check(badUpload.status === 201 && badUpload.response.sha256 === damaged.sha256 && badUpload.response.size === damaged.size);
  const badPreview = await postMeasured(phase, 'late-authentication-refusal-before-mutation',
    () => previewJob(badEnvironment.app, badUpload.response, passphrase), badEnvironment);
  check(badPreview.status === 400 && badPreview.code === 'RESTORE_AUTHENTICATION_FAILED');
  check(directoryInventory(badEnvironment.notesDir).digest === badBefore.digest);
  requireQuiescent(await waitForRouteQuiescence(badEnvironment));
  const lateAuthStorage = badStorageObserver.report();
  badStorageObserver.stop();
  markProgress('native-late-auth-refusal-settled');
  verifySourceFixture(fixture);
  return { externalSevenZipSource: true, externalSevenZipFixtureOnly: true,
    externalCiphertextBytes: external.size, cancellation, heldStream,
    lateAuthenticationRefusal: { status: badPreview.status, code: badPreview.code,
      uploadedHashMatchedDamagedCiphertext: badUpload.response.sha256 === damaged.sha256,
      liveMutation: false, sourceEntryInventorySha256: hashForReport(Buffer.from(JSON.stringify([...fixture.expected.keys()]))) },
    cancellationLiveMutation: false, cancellationQuiescent: true,
    storageAfterCancellation: cancellationStorage,
    storageAfterLateRefusal: lateAuthStorage };
}

async function qualifyRestoreJob(id, artifactRoot, workspace, probeOptions = {}) {
  if (!CASES.has(id)) fail('C06B_INVALID_CASE');
  preflight(workspace);
  const started = process.hrtime.bigint(), phases = [];
  progressPath = path.join(workspace, '.c06b-progress');
  markProgress(`worker-start:${id}`);
  let budgetExceeded = null, peakFdSample = 0, peakNodeRssBytes = 0;
  let baselineFd = 0, finalFd = null;
  let assetGuard, fixture, ioObservation, applyCostObservation, currentStage = 'initialization';
  const memoryObservation = installMemoryObservation(() => currentStage);
  activeStorageObservers = [];
  const sample = () => {
    peakFdSample = Math.max(peakFdSample, fs.readdirSync('/proc/self/fd').length);
    peakNodeRssBytes = Math.max(peakNodeRssBytes, process.resourceUsage().maxRSS * 1024);
    if (peakFdSample > BUDGETS.fileDescriptors) budgetExceeded = 'C06B_FD_BUDGET';
    if (peakNodeRssBytes > BUDGETS.nodeRssBytes) budgetExceeded = 'C06B_NODE_RSS_BUDGET';
  };
  const monitor = setInterval(sample, 25);
  monitor.unref();
  baselineFd = fs.readdirSync('/proc/self/fd').length;
  const fdLimits = fs.readFileSync('/proc/self/limits', 'utf8').match(/^Max open files\s+(\d+)\s+(\d+)/m);
  check(fdLimits && Number(fdLimits[2]) === BUDGETS.childFdLimit);
  const pinsObserved = verifySourcePins(artifactRoot);
  const phase = async (name, fn) => {
    currentStage = name; memoryObservation.record(`${name}:before`);
    process.title = `c06b-worker:${id}:${name}`;
    markProgress(`phase-start:${name}`);
    const budgetMs = phaseBudget(id, name);
    phaseProgress?.write({ caseId: id, currentPhase: name, transition: 'start', limitMs: budgetMs,
      budgetMs, phases, peakNodeRssBytes, peakFdSample,
      ioDiagnostics: ioObservation?.report(), memoryDiagnostics: memoryObservation.report(),
      applyCosts: applyCostObservation?.report() });
    const begin = process.hrtime.bigint(), controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), budgetMs);
    let value, primary;
    try { value = await fn(controller.signal); }
    catch (error) { primary = error; }
    finally { clearTimeout(timer); }
    const elapsedMs = Number(process.hrtime.bigint() - begin) / 1e6;
    sample(); memoryObservation.record(`${name}:after`);
    const timeout = phaseExceeded(id, name, elapsedMs, controller.signal.aborted);
    const code = primary ? safeCode(primary) : null;
    const observedCode = value && typeof value === 'object' && typeof value.code === 'string' ? value.code : null;
    phases.push({ name, elapsedMs, limitMs: budgetMs, budgetMs, operationOutcome: code || observedCode || 'completed',
      outcome: budgetExceeded || (timeout ? 'C06B_RESOURCE_BUDGET' : code || observedCode || 'completed'),
      ...(Number.isSafeInteger(primary?.exitCode) ? { childExitCode: primary.exitCode } : {}) });
    markProgress(`phase-settled:${name}:${timeout ? 'timeout' : code || observedCode || 'completed'}`);
    sample();
    phaseProgress?.write({ caseId: id, currentPhase: name, transition: 'settled', limitMs: budgetMs,
      budgetMs, phases, peakNodeRssBytes, peakFdSample,
      ioDiagnostics: ioObservation?.report(), memoryDiagnostics: memoryObservation.report(),
      applyCosts: applyCostObservation?.report() });
    if (budgetExceeded) fail(budgetExceeded);
    if (timeout) fail('C06B_RESOURCE_BUDGET');
    if (primary) throw primary;
    return value;
  };
  const installApplyCosts = () => installApplyCostObserver({
    caseId: id, currentPhase: () => currentStage, phaseProgress, phaseBudget,
    getSnapshot: () => ({ phases, peakNodeRssBytes, peakFdSample,
      ioDiagnostics: ioObservation?.report(), memoryDiagnostics: memoryObservation.report() }),
    getApplyCosts: () => applyCostObservation?.report()
  });
  let passphrase;
  try {
    try { phaseProgress = createPhaseProgress(workspace, id); } catch (_) { phaseProgress = undefined; }
    check(!require.cache[require.resolve('../../lib/restore-job-operation')]);
    ioObservation = installDatasetIoObservation({ datasetModule: require('../../lib/restore-encrypted-dataset'),
      currentPhase: () => currentStage });
    assetGuard = installNoRemoteAssets();
    const generatedSecret = crypto.randomBytes(24).toString('base64url');
    passphrase = id === 'native-lifecycle' ? `c06b-${generatedSecret}` : `  c06b ${generatedSecret} π  `;
    let details;
    if (id === 'native-lifecycle') {
      fixture = await prepareFixture(id, workspace, passphrase, phase);
      applyCostObservation = installApplyCosts();
      details = await runNativeLifecycle(fixture, workspace, artifactRoot, passphrase, phase, probeOptions);
    } else {
      const baselineMigration = id === 'pattern-512mib';
      applyCostObservation = installApplyCosts();
      const prepared = await prepareOrdinaryCase({
        id,
        workspace,
        passphrase,
        baselineMigration,
        phase,
        makeEnvironment,
        prepareFixture,
        attachStorageObserver,
        prepareTarget,
        closeOwnedServers: closeLoopbacks
      });
      fixture = prepared.fixture;
      const environment = prepared.environment;
      details = await runOrdinaryJob(fixture, environment, passphrase, phase, baselineMigration);
      details.storageLogicalEvidence = environment.storageObserver.report();
    }
    sample();
    check(!budgetExceeded && peakFdSample <= BUDGETS.fileDescriptors && peakNodeRssBytes <= BUDGETS.nodeRssBytes);
    const sourcePreserved = verifySourceFixture(fixture);
    markProgress('source-preservation-verified');
    check(assetGuard.counters.fetch === 0 && assetGuard.counters.worker === 0 && assetGuard.counters.wasm === 0);
    await phase('close-owned-loopback-servers', closeLoopbacks);
    finalFd = await waitForFdBaseline(baselineFd);
    requireQuiescent(finalFd === baselineFd);
    const archiveSize = fs.statSync(fixture.archive.path).size;
    const inventoryRows = [...fixture.expected].map(([name, item]) => [name, item.size, item.sha256]);
    return { id, passed: true, milestone: 'C06-b', peakNodeRssBytes, peakFdSample,
      fdEndEqualsBaseline: true, fdBaseline: baselineFd, fdEnd: finalFd,
      inheritedHardFdLimit: Number(fdLimits[2]),
      unsettledCleanup: false, elapsedMs: Number(process.hrtime.bigint() - started) / 1e6,
      sourceFixture: { entryCountExcludingManifest: fixture.expected.size,
        entryInventorySha256: hashForReport(Buffer.from(JSON.stringify(inventoryRows))),
         totalUncompressedBytesIncludingManifest: fixture.uncompressedBytes,
          encryptedInputBytes: archiveSize, fixtureManifestBytes: fixture.manifestBytesLength,
          fixtureManifestSha256: fixture.fixtureManifestSha256,
         fixtureWasGeneratedFromIndependentBoundedFiles: true,
         sourcePreserved },
       phases, sourceIdentities: pinsObserved, phaseBudgetPolicy: phaseBudgetPolicy(),
       noAssetActivity: { ...assetGuard.counters },
       memoryDiagnostics: memoryObservation.report(),
       ioDiagnostics: ioObservation.report(),
       applyCosts: applyCostObservation?.report(),
       resourceScope: 'fresh supervised Node worker maxRSS and sampled process descriptors only; native child, whole-server memory and page cache excluded',
      storageAccountingScope: 'test-observed logical file-size peaks for ciphertext, quarantine, distinct prepared stores, destination temporaries, destination and recovery metadata; not physical allocation or page-cache high-water',
      ...details };
  } catch (error) {
    const code = safeCode(error);
    throw Object.assign(new C05ProbeError(/^C06B_[A-Z0-9_]+$/.test(code) ? code : 'C06B_PROFILE_FAILED'), {
      phase: error.phase, measurements: { failureType: error.name || 'Error',
        failureCode: /^[A-Z0-9_]+$/.test(error.code || '') ? error.code : null,
        stackFrames: String(error.stack || '').split('\n').slice(1, 6).map(line =>
          line.match(/\bat ([A-Za-z0-9_.<>]+)\b/)?.[1] || 'anonymous').slice(0, 5),
        peakNodeRssBytes, peakFdSample, fdBaseline: baselineFd, fdEnd: finalFd,
         phase: phases.at(-1) || null, operationCount: phases.length, memoryDiagnostics: memoryObservation.report(),
           ioDiagnostics: ioObservation?.report(), applyCosts: applyCostObservation?.report() }
    });
  } finally {
    clearInterval(monitor);
    for (const observer of activeStorageObservers) observer.stop();
    try { await closeLoopbacks(); }
    finally { applyCostObservation?.restore(); }
    ioObservation?.restore();
    assetGuard?.restore();
    memoryObservation.restore();
    sample();
    passphrase = undefined;
    progressPath = undefined;
    phaseProgress = undefined;
  }
}

if (require.main === module) {
  const [id, artifactRoot, workspace] = process.argv.slice(2);
  qualifyRestoreJob(id, artifactRoot, workspace).then(result => process.send(result, () => process.disconnect()), error => {
    process.exitCode = 1;
    process.send({ id, passed: false, code: error.code === 'C06B_GROUP_UNCONFIRMED'
      ? 'C05_GROUP_UNCONFIRMED' : 'C05_WORKER_REJECTED',
      measurements: { diagnosticCode: safeCode(error), ...(error.measurements || {}) } }, () => process.disconnect());
  });
}

module.exports = { qualifyRestoreJob, bindFixtureInventory, projectFixtureArchive, waitForFdBaseline,
  postMeasured, phaseBudget, phaseExceeded };
