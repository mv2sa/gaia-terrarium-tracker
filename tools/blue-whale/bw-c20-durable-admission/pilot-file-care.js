'use strict';

// The live native care executor. It receives ONLY scalars (paths, dev/ino,
// terrarium, timezone) and a narrow hook set from the private authority protocol;
// it never sees a binding, DB handle, key, capability or allocation record. A
// fresh, operation-local care FS adapter drives the ACTUAL native weight service
// `record()`; the native writer remains the only writer (O_APPEND/write-all/file
// fsync/parent fsync unchanged). Custody transitions happen authority-side in the
// hooks; this module performs no custody mutation itself.

const fs = require('fs');
const { createCareFsAdapter } = require('./pilot-care-fs-adapter');
const { createCareScope, createCareService } = require('./pilot-component-bootstrap-care');
const { createNativeCareIo } = require('./pilot-care-native-io');
const { createLengthService } = require('./pilot-length-native');

const RESIDENT_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

function refusal(reason, detail) {
  const suffix = detail === undefined ? '' : ` (${detail})`;
  const err = new Error(`CARE_EXECUTE: ${reason}${suffix}`);
  err.code = 'CARE_EXECUTE_REFUSED';
  err.reason = reason;
  return err;
}

// Test-only fault seam. It is NOT a public append parameter and can only be armed
// under NODE_ENV=test, so a caller cannot run arbitrary code between PREPARED and
// the native write.
let testFault = null;
function setCareTestFault(fn) {
  if (process.env.NODE_ENV !== 'test') throw new Error('setCareTestFault is test-only');
  testFault = typeof fn === 'function' ? fn : null;
}
function injectFault(point) {
  if (testFault) testFault(point);
}

function validateRequest(request, terrariumId) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) throw refusal('REQUEST_REQUIRED');
  if (!['weight_record', 'length_record'].includes(request.workflow)) throw refusal('WORKFLOW_UNSUPPORTED', String(request.workflow));
  if (request.terrariumId !== terrariumId) throw refusal('TERRARIUM_MISMATCH');
  if (typeof request.residentId !== 'string' || !RESIDENT_ID.test(request.residentId)) throw refusal('RESIDENT_INVALID');
  if (request.recordId !== null && request.recordId !== undefined &&
      (typeof request.recordId !== 'string' || !UUID.test(request.recordId))) throw refusal('CORRECTION_ID_INVALID');
  const body = request.body;
  if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.operation_id !== 'string' || !UUID.test(body.operation_id)) {
    throw refusal('OPERATION_ID_INVALID');
  }
  return true;
}

async function runCareAppend({ context, request, hooks, costs }) {
  if (!context || !hooks || typeof hooks.assertBoundary !== 'function' || typeof hooks.onPrepared !== 'function' ||
      typeof hooks.onFileSynced !== 'function' || typeof hooks.onParentSynced !== 'function' ||
      typeof hooks.preStateSize !== 'function' || typeof context.recordNativeMetrics !== 'function') {
    throw new TypeError('runCareAppend requires the scalar context and hook set');
  }
  validateRequest(request, context.terrariumId);
  const correction = request.recordId ?? null;
  const nativeIo = createNativeCareIo({
    sourcePath: context.sourcePath,
    onMetrics: snapshot => context.recordNativeMetrics(snapshot)
  });
  const scope = createCareScope({
    roots: context.roots, terrariumId: context.terrariumId, timezone: context.timezone,
    errorPrefix: request.workflow === 'length_record' ? 'LENGTH' : 'WEIGHT'
  });
  const adapter = createCareFsAdapter({
    sourcePath: context.sourcePath,
    retainedPath: context.retainedPath,
    expectedDev: context.dev,
    expectedIno: context.ino,
    fsImpl: nativeIo.fs,
    assertOperation: op => hooks.assertBoundary(op),
    onBeforeAppend: prepared => {
      injectFault('before_prepare');
      // Revalidate the pinned baseline cadence immediately before the first write.
      hooks.assertBoundary('prewrite');
      nativeIo.recordNativeBuffer(prepared.bytes.length);
      hooks.onPrepared(prepared);
      injectFault('after_prepared');
    },
    onFileSynced: () => { hooks.onFileSynced(); injectFault('after_file_sync'); },
    onDirectorySynced: info => { injectFault('after_parent_sync'); hooks.onParentSynced(info); }
  });
  const lockDelegate = (lockFile, fn) => {
    if (lockFile !== context.baselineLockPath) throw refusal('BASELINE_LOCK_PATH_MISMATCH', lockFile);
    hooks.assertBoundary('lock');
    return fn();
  };
  const service = request.workflow === 'length_record'
    ? createLengthService({ fs: adapter, lock: lockDelegate, scope, crypto: nativeIo.crypto })
    : createCareService({ fs: adapter, lock: lockDelegate, scope, crypto: nativeIo.crypto });
  const input = Object.freeze({
    recordId: correction,
    body: request.body,
    query: Object.freeze({ terrarium: context.terrariumId, resident_id: request.residentId }),
    request
  });

  const result = await adapter.runAnchored(() => service.record(input));
  if (result && result.replayed === true) {
    injectFault('after_complete');
    return Object.freeze({ replayed: true, record: result.record, appendedBytes: null });
  }
  const preSize = hooks.preStateSize();
  if (!Number.isSafeInteger(preSize)) throw refusal('MISSING_PRESTATE');
  const appendedBytes = nativeIo.readAppendedBytes(preSize);
  injectFault('after_complete');
  return Object.freeze({ replayed: false, record: result.record, appendedBytes, nativeCare: nativeIo.snapshot(), ledgerFamily: request.workflow === 'length_record' ? 'length' : 'weight' });
}

module.exports = { runCareAppend, setCareTestFault, refusal };
