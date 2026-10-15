'use strict';

// Fixed, named care consumer wrappers. This factory is instantiated only in the
// main authority closure. It contains no general callback API: each method calls
// one existing synchronous core after reserving a genuine FIFO read ticket,
// acquiring the actual baseline and sorted observation locks, checking protected
// care custody, and issuing a closure-owned admission that expires before return.

const fs = require('fs');
const path = require('path');
const { withObservationLocksCadence } = require('./pilot-file-observation-cadence');
const { createCareScope } = require('./pilot-component-bootstrap-care');
const { privateDirectory, readPrivateJson } = require('./pilot-file-security');
const { withCareBaselineLock: acquireCareBaselineLock } = require('./pilot-care-baseline-lock');

function refusal(reason, detail) {
  const error = new Error(`CARE_READ_ADMISSION_REFUSED: ${reason}${detail === undefined ? '' : ` (${detail})`}`);
  error.code = 'CARE_READ_ADMISSION_REFUSED';
  error.reason = reason;
  return error;
}

function clonePlain(value) {
  if (Buffer.isBuffer(value)) return Buffer.from(value);
  if (Array.isArray(value)) return Object.freeze(value.map(clonePlain));
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return value;
  const copy = {};
  for (const [key, item] of Object.entries(value)) copy[key] = clonePlain(item);
  return Object.freeze(copy);
}

async function withCareBaselineLock(lockPath, operation, beforeAcquire = null) {
  try { return await acquireCareBaselineLock(lockPath, operation, beforeAcquire); }
  catch (error) {
    if (error.code === 'CARE_BASELINE_LOCK_REFUSED') throw refusal(error.reason, error.path || lockPath);
    throw error;
  }
}

function freezeConsumerArgs(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new TypeError('Care consumer arguments must be an object');
  const frozen = { ...args };
  // Copy mutable request/source composition before the FIFO may await. Opaque
  // contexts, capabilities, cohort and DB/ledger instances retain identity.
  for (const key of [
    'record', 'body', 'profile', 'events', 'seedData', 'scope', 'basis', 'candidate', 'expectedHead'
  ]) {
    if (Object.prototype.hasOwnProperty.call(args, key)) frozen[key] = clonePlain(args[key]);
  }
  if (args.source && typeof args.source === 'object') {
    frozen.source = Object.freeze({ dbLedger: args.source.dbLedger, fileCohort: args.source.fileCohort });
  }
  if (args.roots && typeof args.roots === 'object') frozen.roots = Object.freeze({ ...args.roots });
  return Object.freeze(frozen);
}

function freezeCareConsumerArgs(args, cohort) {
  const frozen = freezeConsumerArgs(args);
  if (frozen.source?.fileCohort !== cohort) throw refusal('CARE_COHORT_REQUIRED');
  return frozen;
}

function createCohortCareConsumerMethods({ cohort, careEnabled, assertOpen, blockedCare } = {}) {
  if (!cohort || typeof assertOpen !== 'function' || typeof blockedCare !== 'function') {
    throw new TypeError('Cohort care consumer bindings are required');
  }
  function dispatch(name, args) {
    assertOpen();
    if (!careEnabled) return blockedCare();
    const frozen = freezeCareConsumerArgs(args, cohort);
    require('./pilot-component-authority').assertCareReadRequestTransactionsClear({
      cohort, source: frozen.source, authority: frozen.authority || null,
      enrollment: frozen.enrollment || null, dbContext: frozen.dbContext || null
    });
    const consumer = require('./pilot-component-authority')[name];
    if (typeof consumer !== 'function') throw new Error(`Care consumer ${name} is unavailable`);
    // The named consumer reserves synchronously before its first await.
    return consumer(frozen);
  }
  return Object.freeze({
    captureCareSeed: args => dispatch('captureCareSeed', args),
    enrollCareSources: args => dispatch('enrollCareSources', args),
    stageCareDelta: args => dispatch('stageCareDelta', args),
    commitCareHandoff: args => dispatch('commitCareHandoff', args),
    bridgeCareCut: args => dispatch('bridgeCareCut', args)
  });
}

function createCareConsumerProtocol(deps) {
  const {
    isBound,
    withBoundCadence,
    getCohortObservationPaths,
    resolveFileContext,
    assertReadRequestTransactionsClear
  } = deps || {};
  if ([isBound, withBoundCadence, getCohortObservationPaths, resolveFileContext, assertReadRequestTransactionsClear]
    .some(fn => typeof fn !== 'function')) throw new TypeError('Care consumer dependencies are incomplete');

  const cadenceChannel = require('./pilot-component-bootstrap-continuity')
    .createCareContinuityInvocationChannel();
  const serializations = new WeakMap();
  const admissions = new WeakMap();

  function registerCohortSerialization(cohort, serialization) {
    require('./pilot-file-cohort').validateEnrolledPilotCohort(cohort);
    if (!serialization || typeof serialization.runWriter !== 'function' || typeof serialization.runRead !== 'function' ||
        typeof serialization.assertTicket !== 'function' || typeof serialization.isQuiescent !== 'function' || serializations.has(cohort)) {
      throw Object.assign(new Error('Genuine cohort serialization is required and may be registered once'), {
        code: 'CARE_COHORT_SERIALIZATION_REFUSED', reason: serializations.has(cohort) ? 'SERIALIZATION_ALREADY_REGISTERED' : 'SERIALIZATION_INVALID'
      });
    }
    serializations.set(cohort, serialization);
    return true;
  }

  function getSerialization(cohort) {
    const value = cohort && typeof cohort === 'object' ? serializations.get(cohort) : null;
    if (!value) throw Object.assign(new Error('Genuine cohort serialization is required'), {
      code: 'CARE_COHORT_SERIALIZATION_REFUSED', reason: 'SERIALIZATION_UNREGISTERED'
    });
    return value;
  }

  function assertReadTicket(cohort, ticket) { return getSerialization(cohort).assertTicket(ticket, 'read'); }

  function issueAdmission(cohort, ticket, kind, assertCurrent = null, pin = null,
    baselinePath = null, signedScope = null, readScope = null, authorityRef = null, continuityCadence = null) {
    const serialization = getSerialization(cohort);
    serialization.assertTicket(ticket, 'read');
    const binding = require('./pilot-file-cohort').validateEnrolledPilotCohort(cohort);
    const validFresh = ['capture_seed', 'enroll'].includes(kind) && serialization.freshGenesis === true;
    const validCold = kind === 'bootstrap' && signedScope && binding.careEnabled === true &&
      Boolean(binding.lengthEnabled) === Boolean(signedScope.lengthEnabled) &&
      Boolean(binding.careContinuityEnabled) === Boolean(signedScope.careContinuityEnabled) &&
      binding.terrariumId === signedScope.terrariumId && path.resolve(binding.journalRoot) === path.resolve(signedScope.journalRoot) &&
      ['N', 'T', 'R'].every(root => path.resolve(binding.roots[root]) === path.resolve(signedScope.roots[root])) &&
      ['N', 'T', 'R'].every(root => binding.incarnations[root] === signedScope.incarnations[root]);
    if (!isBound(cohort) && !validFresh && !validCold) {
      throw Object.assign(new Error('Care consumer requires an authenticated bound cohort or fresh genesis'), {
        code: 'CARE_READ_ADMISSION_REFUSED', reason: kind === 'bootstrap' ? 'CARE_COLD_SCOPE_MISMATCH' : 'CARE_COHORT_UNBOUND'
      });
    }
    const admission = Object.freeze({});
    admissions.set(admission, {
      cohort, ticket, kind, serialization, assertCurrent, pin, baselinePath, signedScope, readScope,
      authorityRef, continuityCadence,
      source: readScope?.source || null,
      dbContext: readScope?.dbContext || null,
      fileContext: readScope?.fileContext || null
    });
    return admission;
  }

  function assertAdmission(admission, cohort, kind, readScope = null, authorityRef = null) {
    const record = admission && typeof admission === 'object' ? admissions.get(admission) : null;
    if (!record || record.cohort !== cohort || record.kind !== kind ||
        (record.readScope !== null && record.readScope !== readScope) ||
        (record.authorityRef !== null && record.authorityRef !== authorityRef)) {
      throw Object.assign(new Error('Care read admission is absent, copied, foreign or for another consumer'), {
        code: 'CARE_READ_ADMISSION_REFUSED', reason: 'INVALID_CARE_READ_ADMISSION'
      });
    }
    record.serialization.assertTicket(record.ticket, 'read');
    const binding = require('./pilot-file-cohort').validateEnrolledPilotCohort(cohort);
    if (binding.careContinuityEnabled) {
      if (!record.continuityCadence) refusal('CARE_CONTINUITY_CADENCE_REQUIRED');
      require('./pilot-component-bootstrap-continuity').assertContinuityCadence(record.continuityCadence, binding.roots);
    }
    if (record.assertCurrent) record.assertCurrent();
    return true;
  }

  function assertLockEntry(admission, cohort, directory) {
    const record = admission && typeof admission === 'object' ? admissions.get(admission) : null;
    const canonical = path.resolve(directory || '');
    if (!record || record.cohort !== cohort || !record.pin || record.baselinePath !== canonical || record.pin.path !== canonical) {
      throw Object.assign(new Error('Only the exact active care baseline lock may be excluded from the source inventory'), {
        code: 'CARE_READ_ADMISSION_REFUSED', reason: 'BASELINE_LOCK_NOT_ADMITTED'
      });
    }
    assertAdmission(admission, cohort, record.kind, record.readScope, record.authorityRef);
    privateDirectory(canonical);
    const stat = fs.lstatSync(canonical, { bigint: true });
    const owner = readPrivateJson(path.join(canonical, 'owner.json'));
    const identity = require('./pilot-component-authority-process').currentProcessIdentity();
    if (!stat.isDirectory() || stat.isSymbolicLink() || String(stat.dev) !== record.pin.dev || String(stat.ino) !== record.pin.ino ||
        owner.token !== record.pin.token || owner.pid !== record.pin.pid || owner.start_ticks !== record.pin.start_ticks ||
        owner.boot_id !== record.pin.boot_id || identity.startTicks !== record.pin.start_ticks || identity.bootId !== record.pin.boot_id) {
      throw Object.assign(new Error('Care baseline lock pin changed during source inventory'), {
        code: 'CARE_READ_ADMISSION_REFUSED', reason: 'BASELINE_LOCK_PIN_CHANGED'
      });
    }
    return true;
  }

  function bindBootstrapSource(admission, { source, dbContext, fileContext } = {}) {
    const record = admission && typeof admission === 'object' ? admissions.get(admission) : null;
    if (!record || record.kind !== 'bootstrap' || record.cohort !== source?.fileCohort || record.source) {
      throw Object.assign(new Error('Cold care source pair cannot be rebound or supplied by a caller'), {
        code: 'CARE_READ_ADMISSION_REFUSED', reason: 'COLD_SOURCE_PAIR_INVALID'
      });
    }
    record.serialization.assertTicket(record.ticket, 'read');
    const db = require('./pilot-context').validatePilotContext(dbContext, 'db', source.dbLedger);
    const files = require('./pilot-context').validatePilotContext(fileContext, 'file', source.fileCohort);
    const scope = record.signedScope;
    if (!scope || files.careEnabled !== true || Boolean(files.lengthEnabled) !== Boolean(scope.lengthEnabled) ||
        Boolean(files.careContinuityEnabled) !== Boolean(scope.careContinuityEnabled) ||
        files.terrariumId !== scope.terrariumId ||
        path.resolve(files.journalRoot) !== path.resolve(scope.journalRoot) ||
        ['N', 'T', 'R'].some(root => path.resolve(files.roots[root]) !== path.resolve(scope.roots[root])) ||
        ['N', 'T', 'R'].some(root => files.incarnations[root] !== scope.incarnations[root]) ||
        path.resolve(db.dbPath) !== path.resolve(scope.dbPath) || db.epoch !== scope.epoch) {
      throw Object.assign(new Error('Cold care source pair differs from its authenticated signed scope'), {
        code: 'CARE_READ_ADMISSION_REFUSED', reason: 'COLD_SOURCE_SCOPE_MISMATCH'
      });
    }
    record.source = Object.freeze({ dbLedger: source.dbLedger, fileCohort: source.fileCohort });
    record.dbContext = dbContext;
    record.fileContext = fileContext;
    return true;
  }

  function assertInventoryAdmission(admission, cohort, sourceLedger, binding) {
    const record = admission && typeof admission === 'object' ? admissions.get(admission) : null;
    if (!record || record.cohort !== cohort || !record.source || record.source.fileCohort !== cohort ||
        record.source.dbLedger !== sourceLedger || binding.careEnabled !== true) {
      throw Object.assign(new Error('Care source inventory requires the exact active admitted source pair'), {
        code: 'CARE_READ_ADMISSION_REFUSED', reason: 'CARE_SOURCE_PAIR_NOT_ADMITTED'
      });
    }
    assertAdmission(admission, cohort, record.kind, record.readScope, record.authorityRef);
    const cohortBinding = require('./pilot-file-cohort').validateEnrolledPilotCohort(cohort);
    const fileContext = record.fileContext || resolveFileContext(record.readScope);
    const expected = record.signedScope || require('./pilot-context').validatePilotContext(fileContext, 'file', cohort);
    if (expected.terrariumId !== binding.terrariumId ||
        path.resolve(expected.journalRoot) !== path.resolve(binding.journalRoot) ||
        ['N', 'T', 'R'].some(root => path.resolve(expected.roots[root]) !== path.resolve(binding.roots[root])) ||
        ['N', 'T', 'R'].some(root => (expected.incarnations || expected.rootIncarnations)[root] !== cohortBinding.incarnations[root]) ||
        !cohortBinding.careEnabled || Boolean(cohortBinding.lengthEnabled) !== Boolean(expected.lengthEnabled) ||
        Boolean(cohortBinding.careContinuityEnabled) !== Boolean(expected.careContinuityEnabled)) {
      throw Object.assign(new Error('Care inventory scope differs from its private read admission'), {
        code: 'CARE_READ_ADMISSION_REFUSED', reason: 'CARE_INVENTORY_SCOPE_MISMATCH'
      });
    }
    return true;
  }

  function assertHandoffAdmission(admission, cohort, readScope = null) {
    assertAdmission(admission, cohort, 'handoff', readScope, admissions.get(admission)?.authorityRef || null);
    const record = admissions.get(admission);
    if (!record.serialization.isActiveReadTicket(record.ticket)) {
      throw Object.assign(new Error('Handoff does not own the active care read ticket'), {
        code: 'CARE_READ_ADMISSION_REFUSED', reason: 'HANDOFF_TICKET_NOT_ACTIVE'
      });
    }
    return true;
  }

  function revokeAdmission(admission) {
    if (admission && typeof admission === 'object') admissions.delete(admission);
  }

  function assertSeedMatchesLiveSource({ fileContext, seedRef, cohort, admission, readScope }) {
    assertAdmission(admission, cohort, 'enroll', readScope);
    const provenance = require('./pilot-component-seed').getSeedProvenance(seedRef);
    const files = require('./pilot-file-cohort').validateEnrolledPilotCohort(cohort);
    const names = ['weights', ...(files.lengthEnabled ? ['lengths'] : [])];
    for (const name of names) {
      const relative = `${fileContext.terrariumId}/care/resident-${name}.jsonl`;
      const projection = provenance?.projections?.find(item => item.category === 'care' && item.root === 'N' && item.path === relative);
      if (!projection) throw Object.assign(new Error(`Missing signed native care seed: ${relative}`), { code: 'SOURCE_CONTRACT_MISMATCH' });
      const expected = Buffer.from(projection.bytes, 'base64');
      if (expected.toString('base64') !== projection.bytes || expected.length === 0) {
        throw Object.assign(new Error(`Native care seed is empty or noncanonical: ${relative}`), { code: 'SOURCE_CONTRACT_MISMATCH' });
      }
      const sourcePath = path.join(fileContext.roots.N, relative);
      const before = fs.lstatSync(sourcePath, { bigint: true });
      if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n ||
          (before.mode & 0o777n) !== 0o600n || before.uid !== BigInt(process.getuid())) {
        throw Object.assign(new Error('Pre-enrollment care source is not a private single-link file'), { code: 'CARE_SOURCE_ALLOCATION_UNSAFE' });
      }
      const fd = fs.openSync(sourcePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        const pinned = fs.fstatSync(fd, { bigint: true });
        if (pinned.dev !== before.dev || pinned.ino !== before.ino) {
          throw Object.assign(new Error('Care source changed before enrollment read'), { code: 'CARE_SOURCE_AHEAD_OF_SEED' });
        }
        const live = fs.readFileSync(fd);
        const after = fs.fstatSync(fd, { bigint: true });
        if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size || !live.equals(expected)) {
          throw Object.assign(new Error(`Care source changed between seed capture and enrollment: ${relative}`), { code: 'CARE_SOURCE_AHEAD_OF_SEED' });
        }
      } finally { fs.closeSync(fd); }
    }
  }

  function observationFiles(cohort) {
    return [...getCohortObservationPaths(cohort)].sort();
  }

  function withObservationCadence(cohort, files, fn, beforeAcquire = null) {
    const binding = require('./pilot-file-cohort').validateEnrolledPilotCohort(cohort);
    return withObservationLocksCadence({
      roots: binding.roots,
      terrariumId: binding.terrariumId,
      observationRelPaths: files,
      fn,
      beforeAcquire
    });
  }

  function withFreshInstallationCadence(cohort, ticket, operation) {
    const binding = require('./pilot-file-cohort').validateEnrolledPilotCohort(cohort);
    if (!binding.careContinuityEnabled) return operation(null);
    getSerialization(cohort).assertTicket(ticket, ticket.kind);
    const invocation = cadenceChannel.createInvocation({ roots: binding.roots, cohort, ticket, operation });
    return cadenceChannel.executeInvocation(invocation);
  }

  function careScopeFor(cohort) {
    const binding = require('./pilot-file-cohort').validateEnrolledPilotCohort(cohort);
    return createCareScope({ roots: binding.roots, terrariumId: binding.terrariumId,
      errorPrefix: binding.lengthEnabled ? 'LENGTH' : 'WEIGHT' });
  }

  function createCareScopeForRead(roots, terrariumId, errorPrefix = 'WEIGHT') {
    return createCareScope({ roots, terrariumId, errorPrefix });
  }

  async function assertLifecycleClear(cohort) {
    const binding = require('./pilot-file-cohort').validateEnrolledPilotCohort(cohort);
    const scope = careScopeFor(cohort);
    if (scope.restoreBlocked()) throw Object.assign(new Error('Restore operation is active'), {
      code: binding.lengthEnabled ? 'LENGTH_RESTORE_BLOCKED' : 'WEIGHT_RESTORE_BLOCKED'
    });
    await scope.assertRepairClearLocked({
      terrariumId: binding.terrariumId,
      baselineJsonFile: path.join(binding.roots.N, binding.terrariumId, 'enclosure_baseline.json')
    });
  }

  // Bound cohort read: FIFO read ticket -> protected pending/current preflight ->
  // genuine baseline lock -> exact sorted observation locks -> boundary recheck ->
  // synchronous core.
  function runBoundRead(cohort, kind, frozen, core, suppliedTicket = null) {
    const serialization = getSerialization(cohort);
    const cohortBinding = require('./pilot-file-cohort').validateEnrolledPilotCohort(cohort);
    const beforeAcquire = () => assertReadRequestTransactionsClear({
      cohort, source: frozen.source, authority: frozen.authority || null,
      enrollment: frozen.enrollment || null, dbContext: frozen.dbContext || null
    });
    const execute = ticket => {
      serialization.assertTicket(ticket, 'read');
      beforeAcquire();
      require('./pilot-component-authority').assertCarePendingBeforeBaseline(cohort);
      serialization.assertReadReady();
      const runCadence = () => withBoundCadence(cohort, ticket, async cadence => {
      require('./pilot-component-authority').assertCareReadRequestTransactionsClear({
        cohort, source: frozen.source, authority: frozen.authority || null,
        enrollment: frozen.enrollment || null, dbContext: frozen.dbContext || null,
        lockBoundary: 'baseline'
      });
      await assertLifecycleClear(cohort);
      const admission = issueAdmission(cohort, ticket, kind, cadence.assertCurrent,
        cadence.baselinePin, cadence.baselinePath, null, frozen, null, cadence.continuity || null);
      try {
        return await withObservationCadence(cohort, observationFiles(cohort), observationCadence => {
          cadence.assertCurrent();
          assertAdmission(admission, cohort, kind, frozen);
          require('./pilot-component-authority').assertCareReadRequestTransactionsClear({
            cohort, source: frozen.source, authority: frozen.authority || null,
            enrollment: frozen.enrollment || null, dbContext: frozen.dbContext || null,
            lockBoundary: 'observations'
          });
          return core({ ...frozen, careReadAdmission: admission, careReadScope: frozen,
            careObservationCadence: observationCadence, continuity: cadence.continuity || null });
        }, beforeAcquire);
      } finally { revokeAdmission(admission); }
      }, beforeAcquire);
      return cohortBinding.careContinuityEnabled
        ? withFreshInstallationCadence(cohort, ticket, runCadence) : runCadence();
    };
    return suppliedTicket ? execute(suppliedTicket) : serialization.runRead(execute);
  }

  // Fresh pre-enrollment genesis read. The constructor-private serialization
  // disposition is not sufficient by itself: verify the genuine zero-cursor file
  // cohort, acquire a real baseline lock with a privately chosen token, pin its
  // owner/directory, lock actual observation files, and revalidate before capture.
  function runFreshRead(cohort, kind, frozen, core, suppliedTicket = null) {
    const serialization = getSerialization(cohort);
    if (!serialization.freshGenesis || !['capture_seed', 'enroll'].includes(kind)) {
      throw refusal('FRESH_CARE_GENESIS_REQUIRED');
    }
    const beforeAcquire = () => assertReadRequestTransactionsClear({
      cohort, source: frozen.source, authority: frozen.authority || null,
      enrollment: frozen.enrollment || null, dbContext: frozen.dbContext || null
    });
    const execute = ticket => {
      serialization.assertTicket(ticket, 'read');
      beforeAcquire();
      serialization.assertReadReady();
      const binding = require('./pilot-file-cohort').validateEnrolledPilotCohort(cohort);
      const assertFreshCombinedClear = () => {
        beforeAcquire();
        if (!binding.careContinuityEnabled) return;
        require('./pilot-file-continuity').assertNoPendingReservations(binding.roots);
        const intents = require('./pilot-file-journal').listPreparedIntents(path.join(binding.journalRoot, 'intents'));
        if (intents.length) throw refusal('PENDING_UNCERTAIN_APPEND', intents[0].intent?.transactionId || 'unknown');
      };
      assertFreshCombinedClear();
      const lockPath = path.join(binding.roots.N, binding.terrariumId, 'enclosure_baseline.json.mutation-lock');
      const runBaseline = continuityCadence => (binding.careContinuityEnabled
        ? require('./pilot-care-baseline-lock').withCareContinuityBaselineLock
        : withCareBaselineLock)(lockPath, async ({ token, ownerPayload }) => {
        assertFreshCombinedClear();
        if (path.resolve(lockPath) !== lockPath) throw refusal('BASELINE_PATH_NOT_CANONICAL');
        privateDirectory(lockPath);
        const pinnedDir = fs.lstatSync(lockPath, { bigint: true });
        const owner = readPrivateJson(path.join(lockPath, 'owner.json'));
        if (!owner || owner.token !== token || owner.pid !== process.pid || owner.start_ticks !== ownerPayload.start_ticks ||
            owner.boot_id !== ownerPayload.boot_id) {
          throw refusal('BASELINE_OWNER_IDENTITY_MISMATCH');
        }
        const pin = Object.freeze({ path: lockPath, dev: String(pinnedDir.dev), ino: String(pinnedDir.ino),
          token, pid: owner.pid, start_ticks: owner.start_ticks, boot_id: owner.boot_id });
        const assertPin = () => {
          serialization.assertTicket(ticket, 'read');
          privateDirectory(lockPath);
          const current = fs.lstatSync(lockPath, { bigint: true });
          const currentOwner = readPrivateJson(path.join(lockPath, 'owner.json'));
          if (String(current.dev) !== pin.dev || String(current.ino) !== pin.ino || currentOwner.token !== pin.token ||
              currentOwner.pid !== pin.pid || currentOwner.start_ticks !== pin.start_ticks ||
              currentOwner.boot_id !== pin.boot_id ||
              require('./pilot-component-authority-process').currentProcessIdentity().startTicks !== pin.start_ticks) {
            throw refusal('BASELINE_PIN_CHANGED');
          }
        };
        assertPin();
        require('./pilot-component-authority').assertCareReadRequestTransactionsClear({
          cohort, source: frozen.source, authority: frozen.authority || null,
          enrollment: frozen.enrollment || null, dbContext: frozen.dbContext || null,
          lockBoundary: 'baseline'
        });
        await assertLifecycleClear(cohort);
        const admission = issueAdmission(cohort, ticket, kind, assertPin, pin, lockPath, null, frozen,
          null, continuityCadence);
        try {
          return await withObservationCadence(cohort, observationFiles(cohort), observationCadence => {
            assertPin();
            assertAdmission(admission, cohort, kind, frozen);
            require('./pilot-component-authority').assertCareReadRequestTransactionsClear({
              cohort, source: frozen.source, authority: frozen.authority || null,
              enrollment: frozen.enrollment || null, dbContext: frozen.dbContext || null,
              lockBoundary: 'observations'
            });
            return core({ ...frozen, careReadAdmission: admission, careReadScope: frozen,
              careObservationCadence: observationCadence, continuity: continuityCadence });
          }, beforeAcquire);
        } finally { revokeAdmission(admission); }
      }, beforeAcquire);
      return withFreshInstallationCadence(cohort, ticket, cadence => {
        assertFreshCombinedClear();
        return runBaseline(cadence);
      });
    };
    return suppliedTicket ? execute(suppliedTicket) : serialization.runRead(execute);
  }

  function runRead(kind, cohort, args, core, ticket = null) {
    if (!cohort) throw refusal('CARE_COHORT_REQUIRED');
    const frozen = freezeCareConsumerArgs(args, cohort);
    const bound = Boolean(require('./pilot-component-authority').isCareCohortBound(cohort));
    return bound ? runBoundRead(cohort, kind, frozen, core, ticket) : runFreshRead(cohort, kind, frozen, core, ticket);
  }

  function captureCareSeed(cohort, args, ticket) {
    return runRead('capture_seed', cohort, args, admitted => require('./pilot-component-seed').captureTrustedSeed(admitted), ticket);
  }

  function enrollCareSources(cohort, args, ticket) {
    return runRead('enroll', cohort, args, admitted => require('./pilot-component-authority').enrollComponentSources(admitted), ticket);
  }

  function stageCareDelta(cohort, args, ticket) {
    return runRead('stage', cohort, args, admitted => require('./pilot-component-stage').stageComponentDelta(admitted), ticket);
  }

  function commitCareHandoff(cohort, args, ticket) {
    return runRead('handoff', cohort, args, admitted => require('./pilot-component-authority').commitComponentHandoff(admitted), ticket);
  }

  function bridgeCareCut(cohort, args, ticket) {
    return runRead('bridge', cohort, args, admitted => {
      const bridgeInput = { ...admitted };
      if (!bridgeInput.parentControlView) {
        if (!bridgeInput.seedData || !bridgeInput.seedRef) throw refusal('IMMUTABLE_ROOT_SEED_REQUIRED');
        const captured = require('./pilot-comparison-bridge').bridgeSeedToControl({
          seedData: bridgeInput.seedData,
          seedRef: bridgeInput.seedRef
        });
        bridgeInput.seedTables = captured.seedTables;
        bridgeInput.seedFiles = captured.seedFiles;
      } else {
        bridgeInput.seedTables = null;
        bridgeInput.seedFiles = [];
      }
      const bridged = require('./pilot-comparison-bridge').bridgeCutDeltaToControl(bridgeInput);
      const db = require('./pilot-context').validatePilotContext(admitted.dbContext, 'db', admitted.source.dbLedger);
      const files = require('./pilot-context').validatePilotContext(admitted.fileContext, 'file', admitted.source.fileCohort);
      const oracleSnapshot = require('./pilot-control-oracle').freezePilotControlSourceOracle({
        db: db.db, dbPath: db.dbPath, roots: files.roots, registry: db.registry,
        journalRoot: files.journalRoot, seal: bridged.controlView.seal, materialize: true,
        accounting: admitted.oracleAccounting || null,
        observationCadence: admitted.careObservationCadence,
        careReadAdmission: admitted.careReadAdmission,
        careFileCohort: admitted.source.fileCohort,
        terrariumId: files.terrariumId
      });
      bridged.controlView.oracleSnapshot = oracleSnapshot;
      return bridged;
    }, ticket);
  }

  function publicRead(kind, args, core) {
    const frozen = freezeConsumerArgs(args);
    const cohort = frozen.source?.fileCohort;
    if (!cohort) throw refusal('CARE_COHORT_REQUIRED');
    assertReadRequestTransactionsClear({
      cohort, source: frozen.source, authority: frozen.authority || null,
      enrollment: frozen.enrollment || null, dbContext: frozen.dbContext || null
    });
    return runRead(kind, cohort, frozen, core);
  }

  function captureCareSeedFromArgs(args) {
    return publicRead('capture_seed', args,
      admitted => require('./pilot-component-seed').captureTrustedSeed(admitted));
  }
  function enrollCareSourcesFromArgs(args) {
    return publicRead('enroll', args,
      admitted => require('./pilot-component-authority').enrollComponentSources(admitted));
  }
  function stageCareDeltaFromArgs(args) {
    return publicRead('stage', args,
      admitted => require('./pilot-component-stage').stageComponentDelta(admitted));
  }
  function commitCareHandoffFromArgs(args) {
    return publicRead('handoff', args,
      admitted => require('./pilot-component-authority').commitComponentHandoff(admitted));
  }
  function bridgeCareCutFromArgs(args) {
    const frozen = freezeConsumerArgs(args);
    const cohort = frozen.source?.fileCohort;
    if (!cohort) throw refusal('CARE_COHORT_REQUIRED');
    assertReadRequestTransactionsClear({
      cohort, source: frozen.source, authority: frozen.authority || null,
      enrollment: frozen.enrollment || null, dbContext: frozen.dbContext || null
    });
    return runRead('bridge', cohort, frozen, admitted => {
      const bridgeInput = { ...admitted };
      if (!bridgeInput.parentControlView) {
        if (!bridgeInput.seedData || !bridgeInput.seedRef) throw refusal('IMMUTABLE_ROOT_SEED_REQUIRED');
        const captured = require('./pilot-comparison-bridge').bridgeSeedToControl({
          seedData: bridgeInput.seedData, seedRef: bridgeInput.seedRef
        });
        bridgeInput.seedTables = captured.seedTables;
        bridgeInput.seedFiles = captured.seedFiles;
      } else {
        bridgeInput.seedTables = null;
        bridgeInput.seedFiles = [];
      }
      const bridged = require('./pilot-comparison-bridge').bridgeCutDeltaToControl(bridgeInput);
      const db = require('./pilot-context').validatePilotContext(admitted.dbContext, 'db', admitted.source.dbLedger);
      const files = require('./pilot-context').validatePilotContext(admitted.fileContext, 'file', admitted.source.fileCohort);
      bridged.controlView.oracleSnapshot = require('./pilot-control-oracle').freezePilotControlSourceOracle({
        db: db.db, dbPath: db.dbPath, roots: files.roots, registry: db.registry,
        journalRoot: files.journalRoot, seal: bridged.controlView.seal, materialize: true,
        accounting: admitted.oracleAccounting || null,
        observationCadence: admitted.careObservationCadence,
        careReadAdmission: admitted.careReadAdmission,
        careFileCohort: admitted.source.fileCohort,
        terrariumId: files.terrariumId
      });
      return bridged;
    });
  }

  function bootstrapCareComponent(args) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new TypeError('Care bootstrap arguments are required');
    // Freeze scalar public inputs before the first asynchronous boundary. Trusted
    // pin is ordinary signed data; no context/authority capability is serialized.
    const options = Object.freeze({
      authorityRoot: args.authorityRoot,
      trustedPin: clonePlain(args.trustedPin),
      expectedTerrariumId: args.expectedTerrariumId
    });
    if (typeof options.authorityRoot !== 'string' || typeof options.expectedTerrariumId !== 'string') {
      throw new TypeError('Care bootstrap requires the authority root and explicit terrarium ID');
    }
    const authority = deps.openPinnedFixtureAuthority({ authorityRoot: options.authorityRoot, trustedPin: options.trustedPin });
    let fileCohort = null;
    let allocationScope = null;
    let transferred = false;
    let coreResult = null;
    try {
      // Protected PREPARED/NATIVE_PREPUBLISHED state and real care intents win
      // before source allocations, journal reopen, or stale owner cleanup.
      require('./pilot-component-authority').assertCareColdPendingClear(authority, options.expectedTerrariumId);
      const state = deps.readAuthenticatedComponentState({ authority, expectedTerrariumId: options.expectedTerrariumId });
      const proof = deps.readAuthenticatedProof({ authority, expectedTerrariumId: options.expectedTerrariumId });
      const enrollment = proof.signedEnrollment.payload;
        require('./pilot-component-authority-contract').assertSourceContractBindings(enrollment);
        const lengthEnabled = enrollment.enabledCohorts?.includes('care_length_append') === true;
        const lengthPreferenceEnabled = enrollment.enabledCohorts?.includes('care_preference_replace') === true;
        const weightPreferenceEnabled = enrollment.enabledCohorts?.includes('care_weight_unit_preference_replace') === true;
        const careContinuityEnabled = enrollment.contractVersion === 10 && require('./pilot-care-continuity-contract')
          .isCareContinuityEnrollment(enrollment);
        const weightPreferenceV11 = enrollment.contractVersion === 11 &&
          require('./pilot-weight-preference-contract').isWeightPreferenceEnrollment(enrollment);
        if (![7, 8, 9].includes(enrollment.contractVersion) && !careContinuityEnabled && !weightPreferenceV11 ||
            !enrollment.enabledCohorts?.includes('care_append') ||
            lengthEnabled !== [8, 9, 10].includes(enrollment.contractVersion) ||
            lengthPreferenceEnabled !== [9, 10].includes(enrollment.contractVersion) ||
            weightPreferenceEnabled !== weightPreferenceV11) {
          throw refusal('SIGNED_CARE_V7_OR_V8_REQUIRED');
        }
      // V7 stays weight-only; v8 adds only the explicitly signed length writer.
      if (enrollment.enabledCohorts.some(name => ![
            'observation_append', 'profile_put', 'profile_delete', 'care_append',
            ...(lengthEnabled ? ['care_length_append'] : []),
            ...(lengthPreferenceEnabled ? ['care_preference_replace'] : []),
            ...(weightPreferenceEnabled ? ['care_weight_unit_preference_replace'] : []),
            ...(careContinuityEnabled ? ['continuity_merge'] : [])
      ].includes(name))) throw refusal('CARE_OPTIONAL_COMBINATION_UNQUALIFIED');

       deps.validateSourceAllocations({ authority, enrollmentOrState: state });
       allocationScope = deps.admitAuthorityAllocationScope({ authority, enrollmentOrState: state });
       if (careContinuityEnabled) require('./pilot-care-continuity-preflight')
         .assertCareContinuityPreopenSource({ authority, state });

      // Open the real cohort publisher owner AFTER protected pending preflight and
      // BEFORE the baseline/observation locks, as required by the lock graph.
      fileCohort = require('./pilot-file-cohort').reopenPilotFileCohort({
        roots: state.roots,
        journalRoot: state.journalRoot,
        terrariumId: state.terrariumId,
        registry: enrollment.registry,
        incarnations: enrollment.rootIncarnations,
        authenticatedSession: true,
        continuityEnabled: careContinuityEnabled, careContinuityEnabled,
         careEnabled: true, lengthEnabled, lengthPreferenceEnabled, weightPreferenceEnabled
      });
      allocationScope.release();
      allocationScope = null;
      const intents = require('./pilot-file-journal').listPreparedIntents(path.join(state.journalRoot, 'intents'));
        const careIntent = intents.find(entry => ['care_append', 'care_length_append', 'care_preference_replace', 'care_weight_unit_preference_replace'].includes(entry.intent?.kind));
      if (careIntent) throw refusal('PENDING_UNCERTAIN_APPEND', careIntent.intent.transactionId);
      if (intents.length) throw Object.assign(new Error('Other pending intent blocks care cold bootstrap'), { code: 'BLOCKED_STATE' });

      const serialization = getSerialization(fileCohort);
      const signedScope = Object.freeze({
        terrariumId: enrollment.terrariumId,
        roots: Object.freeze({ ...enrollment.roots }),
        journalRoot: enrollment.journalRoot,
        epoch: enrollment.epoch,
        dbPath: state.dbPath,
        incarnations: Object.freeze({ ...enrollment.rootIncarnations }),
        lengthEnabled, careContinuityEnabled
      });
      const bootstrapCore = deps.bootstrapCareColdCore;
      if (typeof bootstrapCore !== 'function') throw new TypeError('Private care cold core is unavailable');
      const beforeAcquire = () => require('./pilot-component-authority').assertCareAuthorityTransactionClear({
        authority, cohort: fileCohort
      });
      return serialization.runRead(ticket => {
        beforeAcquire();
        serialization.assertReadReady();
        if (careContinuityEnabled) require('./pilot-component-authority').assertCareColdPendingClear(authority, state.terrariumId);
        const binding = require('./pilot-file-cohort').validateEnrolledPilotCohort(fileCohort);
        const lockPath = path.join(binding.roots.N, binding.terrariumId, 'enclosure_baseline.json.mutation-lock');
        const runBaseline = continuityCadence => (careContinuityEnabled
          ? require('./pilot-care-baseline-lock').withCareContinuityBaselineLock
          : withCareBaselineLock)(lockPath, async ({ token, ownerPayload }) => {
          if (path.resolve(lockPath) !== lockPath) throw refusal('BASELINE_PATH_NOT_CANONICAL');
          privateDirectory(lockPath);
          const stat = fs.lstatSync(lockPath, { bigint: true });
          const owner = readPrivateJson(path.join(lockPath, 'owner.json'));
          if (!owner || owner.token !== token || owner.pid !== process.pid || owner.start_ticks !== ownerPayload.start_ticks ||
              owner.boot_id !== ownerPayload.boot_id) {
            throw refusal('BASELINE_OWNER_IDENTITY_MISMATCH');
          }
          const pin = Object.freeze({ path: lockPath, dev: String(stat.dev), ino: String(stat.ino),
            token, pid: owner.pid, start_ticks: owner.start_ticks, boot_id: owner.boot_id });
          const assertPin = () => {
            serialization.assertTicket(ticket, 'read');
            privateDirectory(lockPath);
            const now = fs.lstatSync(lockPath, { bigint: true });
            const current = readPrivateJson(path.join(lockPath, 'owner.json'));
            if (!now.isDirectory() || now.isSymbolicLink() || String(now.dev) !== pin.dev || String(now.ino) !== pin.ino ||
                current.token !== pin.token || current.pid !== pin.pid || current.start_ticks !== pin.start_ticks ||
                current.boot_id !== pin.boot_id ||
                require('./pilot-component-authority-process').currentProcessIdentity().startTicks !== pin.start_ticks) {
              throw refusal('BASELINE_PIN_CHANGED');
            }
            require('./pilot-component-authority').assertCareColdPendingClear(authority, state.terrariumId);
          };
          assertPin();
          require('./pilot-component-authority').assertCareAuthorityTransactionClear({
            authority, cohort: fileCohort, lockBoundary: 'baseline'
          });
          const errorPrefix = binding.lengthEnabled ? 'LENGTH' : 'WEIGHT';
          const scope = createCareScopeForRead(binding.roots, binding.terrariumId, errorPrefix);
          if (scope.restoreBlocked()) throw Object.assign(new Error('Restore operation is active'), { code: `${errorPrefix}_RESTORE_BLOCKED` });
          await scope.assertRepairClearLocked({
            terrariumId: binding.terrariumId,
            baselineJsonFile: path.join(binding.roots.N, binding.terrariumId, 'enclosure_baseline.json')
          });
          const admission = issueAdmission(fileCohort, ticket, 'bootstrap', assertPin, pin, lockPath,
            signedScope, null, authority, continuityCadence);
          try {
            return await withObservationCadence(fileCohort, observationFiles(fileCohort), () => {
              assertPin();
              assertAdmission(admission, fileCohort, 'bootstrap', null, authority);
              require('./pilot-component-authority').assertCareAuthorityTransactionClear({
                authority, cohort: fileCohort, lockBoundary: 'observations'
              });
              coreResult = bootstrapCore(continuityCadence ? { ...options, continuity: continuityCadence } : options,
                admission, authority, fileCohort);
              return coreResult;
            }, beforeAcquire);
          } finally { revokeAdmission(admission); }
        }, beforeAcquire);
        return careContinuityEnabled
          ? withFreshInstallationCadence(fileCohort, ticket, async cadence => {
              require('./pilot-component-authority').assertCareColdPendingClear(authority, state.terrariumId);
              beforeAcquire();
              return runBaseline(cadence);
            })
          : runBaseline(null);
      }).then(result => {
        transferred = true;
        return result;
      }).finally(() => {
        if (!transferred) {
          if (coreResult?.close) {
            try { coreResult.close(); } catch (_) {}
          } else {
            try { allocationScope?.release(); } catch (_) {}
            try { fileCohort.close(); } catch (_) {}
            try { authority.close(); } catch (_) {}
          }
        }
      });
    } catch (error) {
      if (!transferred) {
        try { allocationScope?.release(); } catch (_) {}
        try { fileCohort?.close(); } catch (_) {}
        try { authority.close(); } catch (_) {}
      }
      throw error;
    }
  }

  return Object.freeze({
    captureCareSeed, enrollCareSources, stageCareDelta, commitCareHandoff, bridgeCareCut,
    captureCareSeedFromArgs, enrollCareSourcesFromArgs, stageCareDeltaFromArgs,
    commitCareHandoffFromArgs, bridgeCareCutFromArgs,
    bootstrapCareComponent,
    registerCohortSerialization,
    assertReadTicket,
    assertAdmission,
    assertLockEntry,
    assertHandoffAdmission,
    bindBootstrapSource,
    assertInventoryAdmission,
    assertSeedMatchesLiveSource
  });
}


module.exports = { createCareConsumerProtocol, freezeCareConsumerArgs, createCohortCareConsumerMethods };
