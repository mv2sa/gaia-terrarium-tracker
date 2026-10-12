'use strict';

// Care bootstrap support uses the real resident-lifecycle authority. Before its
// repair assertion (which can recover journals), check real pending lifecycle,
// regeneration and restore-lock state under the held baseline lock and refuse
// pending work without auto-repair. Process-local active restore-owner state is
// not represented by an offline generated tools fixture.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createResidentWeightsService } = require('../../../lib/services/resident-weights');
const { createResidentLifecycleService } = require('../../../lib/services/resident-lifecycle');
const { withFileMutationLock } = require('../../../lib/fs-mutation-lock');
const { createCareHistoryStore } = require('./pilot-care-history');
const { BlockedStateError } = require('./file-errors');
const { weightError } = require('../../../lib/resident-weight-values');
const { lengthError } = require('../../../lib/resident-length-values');

const DEFAULT_TIMEZONE = 'Etc/UTC';
// Generated tools fixtures use a local actor, not an authenticated keeper.
const REVIEWED_CARE_ACTOR = Object.freeze({ kind: 'local', label: 'generated-pilot' });

function careLedgerPath({ roots, terrariumId }) {
  return path.join(roots.N, terrariumId, 'care', 'resident-weights.jsonl');
}

function careDir({ roots, terrariumId }) {
  return path.join(roots.N, terrariumId, 'care');
}

function careStateError(errorPrefix, code, status = 503) {
  return errorPrefix === 'LENGTH' ? lengthError(code, status) : weightError(code, status);
}

function pathExistsStrict(file, errorPrefix = 'WEIGHT') {
  try {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink()) throw careStateError(errorPrefix, 'CARE_STATE_PATH_UNSAFE');
    return true;
  } catch (error) {
    if (error && error.code === 'ENOENT') return false;
    throw error;
  }
}

function createLifecycleService() {
  // The care scope uses only strict reads and pending-state checks; all mutating
  // lifecycle operations remain outside this tools-only care lane.
  return createResidentLifecycleService({ fs });
}

function assertLifecycleDirectoryIfPresent(directory, errorPrefix) {
  let stat;
  try { stat = fs.lstatSync(directory); }
  catch (error) { if (error && error.code === 'ENOENT') return false; throw error; }
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700) {
    throw careStateError(errorPrefix, 'CARE_LIFECYCLE_PATH_UNSAFE');
  }
  return true;
}

function lifecyclePathsFor(roots, terrariumId) {
  return {
    terrariumId,
    baselineJsonFile: path.join(roots.N, terrariumId, 'enclosure_baseline.json'),
    baselineFile: path.join(roots.N, terrariumId, 'enclosure_baseline.txt'),
    restoreStagingDir: path.join(path.dirname(roots.N), 'backup-restore-staging')
  };
}

function assertCareRepairClear({ lifecycleService, paths, errorPrefix = 'WEIGHT' }) {
  // The real lifecycle service enumerates these durable journals. Pin their
  // filesystem type/owner/mode first so an unknown symlink/path is never treated
  // as an absent repair set.
  assertLifecycleDirectoryIfPresent(`${paths.baselineJsonFile}.lifecycle-journals`, errorPrefix);
  assertLifecycleDirectoryIfPresent(`${paths.baselineJsonFile}.restore-repair-journals`, errorPrefix);
  lifecycleService.load(paths);
  if (lifecycleService.hasPendingRepair(paths)) throw careStateError(errorPrefix, 'CARE_REPAIR_PENDING');
  if (pathExistsStrict(`${paths.baselineFile}.regeneration-required`, errorPrefix)) {
    throw careStateError(errorPrefix, 'CARE_REGENERATION_PENDING');
  }
  const restoreLock = path.join(paths.restoreStagingDir, 'restore.lock');
  if (pathExistsStrict(restoreLock, errorPrefix)) throw careStateError(errorPrefix, 'CARE_RESTORE_LOCKED');
  try {
    const st = fs.lstatSync(paths.restoreStagingDir);
    if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== process.getuid() || (st.mode & 0o777) !== 0o700) {
      throw careStateError(errorPrefix, 'CARE_RESTORE_STAGING_UNSAFE');
    }
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error;
  }
  // Under the actual baseline lock, this call now has no durable repair work to
  // recover; refusing pending state above prevents silent repair/migration.
  return lifecycleService.assertRepairClearLocked(paths);
}

// Native scope uses strict resident-lifecycle authority. Restore staging is
// derived only from the protected generated N root, never request data.
function createCareScope({ roots, terrariumId, timezone = DEFAULT_TIMEZONE, errorPrefix = 'WEIGHT', lifecycleService: injectedLifecycle = null }) {
  if (!['WEIGHT', 'LENGTH'].includes(errorPrefix)) throw new TypeError('Care scope error prefix is invalid');
  const notesDir = path.join(roots.N, terrariumId);
  const lifecycleService = injectedLifecycle || createLifecycleService();
  const lifecyclePaths = lifecyclePathsFor(roots, terrariumId);
  const restoreLock = path.join(lifecyclePaths.restoreStagingDir, 'restore.lock');
  return Object.freeze({
    installationTimezone: timezone,
    resolveScope: (_request, terrarium) => ({
      terrariumId: terrarium,
      notesDir: path.join(roots.N, terrarium),
      baselineJsonFile: path.join(roots.N, terrarium, 'enclosure_baseline.json'),
      demo: false,
      workspaceRoot: null,
      workspaceGeneration: null
    }),
    loadAuthority: p => lifecycleService.load({
      ...lifecyclePaths,
      terrariumId: p.terrariumId,
      baselineJsonFile: path.join(roots.N, p.terrariumId, 'enclosure_baseline.json'),
      baselineFile: path.join(roots.N, p.terrariumId, 'enclosure_baseline.txt')
    }),
    authorize: () => REVIEWED_CARE_ACTOR,
    restoreBlocked: () => pathExistsStrict(restoreLock, errorPrefix),
    withDemoFence: (_p, work) => work(),
    assertRepairClearLocked: p => assertCareRepairClear({
      lifecycleService,
      errorPrefix,
      paths: {
        ...lifecyclePaths,
        terrariumId: p.terrariumId,
        baselineJsonFile: p.baselineJsonFile,
        baselineFile: path.join(roots.N, p.terrariumId, 'enclosure_baseline.txt')
      }
    })
  });
}

// Build a native weight service over the given fs facade. `lock` defaults to a
// direct invoke (used only for pre-enrollment fixture generation, before any
// authority exists); the live executor always injects the real baseline-lock
// delegate.
function createCareService({ fs: fsImpl, lock, scope, now = () => new Date(), crypto: cryptoImpl = crypto, path: pathImpl = path }) {
  return createResidentWeightsService({
    fs: fsImpl,
    path: pathImpl,
    crypto: cryptoImpl,
    now,
    lock,
    loadAuthority: scope.loadAuthority,
    assertRepairClearLocked: scope.assertRepairClearLocked,
    resolveScope: scope.resolveScope,
    authorize: scope.authorize,
    restoreBlocked: scope.restoreBlocked,
    withDemoFence: scope.withDemoFence,
    installationTimezone: scope.installationTimezone
  });
}

// Generate the native initial care ledger BEFORE enrollment. Uses the REAL
// native writer against the real filesystem (the pre-enrollment file is nlink 1,
// which the native anchor accepts directly). Returns the exact raw bytes.
async function generateInitialCareLedger({ roots, terrariumId, residentId, events, timezone = DEFAULT_TIMEZONE, now = () => new Date() }) {
  if (!Array.isArray(events) || !events.length) throw new TypeError('generateInitialCareLedger requires at least one native event');
  const dir = careDir({ roots, terrariumId });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const scope = createCareScope({ roots, terrariumId, timezone });
  const lockPath = `${path.join(roots.N, terrariumId, 'enclosure_baseline.json')}.mutation-lock`;
  const lockDelegate = (requestedLock, work) => {
    if (requestedLock !== lockPath) throw new Error('Initial native care generation requested an unexpected baseline lock');
    return work();
  };
  const service = createCareService({ fs, lock: lockDelegate, scope, now });
  for (const event of events) {
    await withFileMutationLock(lockPath, () => service.record({
        recordId: event.corrects ?? null,
        body: {
          operation_id: event.operation_id,
          context_epoch: event.context_epoch,
          source_value: event.source_value,
          source_unit: event.source_unit,
          measured_date: event.measured_date,
          ...(event.note === undefined ? {} : { note: event.note })
        },
        query: { terrarium: terrariumId, resident_id: residentId },
        request: Object.freeze({ generated: 'pilot-fixture' })
      }), { fsImpl: fs });
  }
  return fs.readFileSync(careLedgerPath({ roots, terrariumId }));
}

function initializeCareHistoryRoot(inst) {
  return path.join(inst.authorityRoot, 'care-history');
}

function careHistoryStore(inst) {
  return createCareHistoryStore({ root: initializeCareHistoryRoot(inst) });
}

// Read the enrolled care source bytes exactly (nlink 2 authenticated pair).
function readEnrolledCareBytes({ ledgerPath }) {
  const before = fs.lstatSync(ledgerPath, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 2n || (before.mode & 0o777n) !== 0o600n) {
    throw new BlockedStateError('Enrolled care source is not the exact private allocation pair');
  }
  const fd = fs.openSync(ledgerPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (stat.dev !== before.dev || stat.ino !== before.ino) throw new BlockedStateError('Care source identity changed during read');
    return Buffer.from(fs.readFileSync(fd));
  } finally { fs.closeSync(fd); }
}

module.exports = {
  DEFAULT_TIMEZONE,
  REVIEWED_CARE_ACTOR,
  careLedgerPath,
  careDir,
  assertCareRepairClear,
  createCareScope,
  createCareService,
  generateInitialCareLedger,
  initializeCareHistoryRoot,
  careHistoryStore,
  readEnrolledCareBytes
};
