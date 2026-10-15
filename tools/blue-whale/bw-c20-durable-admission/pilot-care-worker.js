'use strict';

// Shared native care helpers for the EXISTING component worker's generated p1/p2
// records, independent C1 ledger expectations, and Phase 2B fault/inspection
// phases. This is neither a standalone executable nor a new harness. Faults exit
// only inside the real worker child at the actual native or publication boundary.

const fs = require('fs');
const path = require('path');
const { createHash } = require('crypto');
const { types } = require('util');

const weightId = suffix => `00000000-0000-4000-8000-00000000${suffix}`;
const lengthLedgerRelativePath = tid => `${tid}/care/resident-lengths.jsonl`;
const weightLedgerRelativePath = tid => `${tid}/care/resident-weights.jsonl`;

function sha256(bytes) { return createHash('sha256').update(bytes).digest('hex'); }

function assertCareContinuityMode(config) {
  const option = config && Object.getOwnPropertyDescriptor(config, 'careContinuityEnabled');
  if (!option) return false;
  if (!Object.hasOwn(option, 'value') || typeof option.value !== 'boolean') {
    throw Object.assign(new Error('CARE_CONTINUITY_MODE_INVALID: care-continuity mode must be an own boolean'), {
      code: 'CARE_CONTINUITY_MODE_INVALID'
    });
  }
  if (option.value !== true) return false;
  const required = ['care', 'length', 'lengthPreference', 'continuity'];
  const excluded = ['birth', 'reservedPublication', 'recovery', 'recoveryEnabled', 'authOutbox'];
  if (required.some(name => config[name] !== true) || excluded.some(name => Boolean(config[name]))) {
    throw Object.assign(new Error('CARE_CONTINUITY_MODE_INVALID: v10 requires the exact care/length/preference/continuity tuple'), {
      code: 'CARE_CONTINUITY_MODE_INVALID'
    });
  }
  return true;
}

const WEIGHT_MODE_FLAGS = Object.freeze([
  'care', 'length', 'lengthEnabled', 'lengthPreference', 'lengthPreferenceEnabled',
  'continuity', 'careContinuityEnabled', 'birth', 'reservedPublication', 'recovery',
  'recoveryEnabled', 'authOutbox', 'authOutboxEnabled'
]);

function invalidWeightMode(reason) {
  throw Object.assign(new Error(`WEIGHT_PREFERENCE_MODE_INVALID: ${reason}`), {
    code: 'WEIGHT_PREFERENCE_MODE_INVALID', reason
  });
}

function hasInheritedWeightSelector(config, name) {
  let prototype = Object.getPrototypeOf(config);
  while (prototype) {
    if (Object.prototype.hasOwnProperty.call(prototype, name)) return true;
    prototype = Object.getPrototypeOf(prototype);
  }
  return false;
}

function readWorkerBoolean(config, name) {
  if (hasInheritedWeightSelector(config, name)) invalidWeightMode(`inherited ${name}`);
  const descriptor = Object.getOwnPropertyDescriptor(config, name);
  if (!descriptor) return false;
  if (!Object.prototype.hasOwnProperty.call(descriptor, 'value') || typeof descriptor.value !== 'boolean') {
    invalidWeightMode(`${name} must be an own Boolean data property`);
  }
  return descriptor.value;
}

function assertWeightPreferenceMode(config, phase = null) {
  if (!config || typeof config !== 'object' || Array.isArray(config) || types.isProxy(config)) {
    invalidWeightMode('configuration must be plain inspectable data');
  }
  let prototype;
  try { prototype = Object.getPrototypeOf(config); }
  catch (_) { invalidWeightMode('configuration prototype is not inspectable'); }
  if (prototype !== Object.prototype && prototype !== null) invalidWeightMode('configuration must be plain data');
  const weightPreference = readWorkerBoolean(config, 'weightPreference');
  if (!weightPreference) return false;
  const values = Object.fromEntries(WEIGHT_MODE_FLAGS.map(name => [name, readWorkerBoolean(config, name)]));
  if (readWorkerBoolean(config, 'simulated')) invalidWeightMode('simulated mode is not a native v11 process qualification');
  try {
    require('./pilot-weight-preference-contract').assertWeightPreferenceOptions({
      careEnabled: values.care,
      weightPreferenceEnabled: true,
      lengthEnabled: values.length || values.lengthEnabled,
      lengthPreferenceEnabled: values.lengthPreference || values.lengthPreferenceEnabled,
      continuityEnabled: values.continuity,
      careContinuityEnabled: values.careContinuityEnabled,
      birthEnabled: values.birth,
      reservedPublication: values.reservedPublication,
      recoveryEnabled: values.recovery || values.recoveryEnabled,
      authOutboxEnabled: values.authOutbox || values.authOutboxEnabled
    });
  } catch (error) { invalidWeightMode(error.message); }
  if (!['p2', 'p3'].includes(phase)) return true;
  const identityName = phase === 'p2' ? 'phase1ProcessIdentity' : 'phase2ProcessIdentity';
  const identity = config[identityName];
  const isDead = identity && require('./pilot-component-authority-process').isKnownDeadOwner({
    pid: identity.pid, owner_boot_id: identity.bootId, owner_start_ticks: identity.startTicks
  });
  if (!isDead) invalidWeightMode(`${phase.toUpperCase()} requires supervisor-observed predecessor death`);
  return true;
}

function assertCareLengthMode(config, phase = null) {
  assertWeightPreferenceMode(config, phase);
  const careContinuityEnabled = assertCareContinuityMode(config);
  if (config.length !== undefined && typeof config.length !== 'boolean') {
    throw Object.assign(new Error('Tools length mode must be an explicit boolean'), { code: 'LENGTH_MODE_INVALID' });
  }
  if (config.length === true && config.care !== true) {
    throw Object.assign(new Error('LENGTH_REQUIRES_CARE: tools length mode requires explicit care:true'), {
      code: 'LENGTH_REQUIRES_CARE'
    });
  }
  if (config.lengthPreference !== undefined && typeof config.lengthPreference !== 'boolean') {
    throw Object.assign(new Error('Tools length preference mode must be an explicit boolean when supplied'), {
      code: 'LENGTH_PREFERENCE_MODE_INVALID'
    });
  }
  if (config.lengthPreference === true && (config.care !== true || config.length !== true)) {
    throw Object.assign(new Error('LENGTH_PREFERENCE_REQUIRES_CARE_AND_LENGTH'), {
      code: 'LENGTH_PREFERENCE_REQUIRES_CARE_AND_LENGTH'
    });
  }
  if (config.lengthPreference === true && ((config.continuity && !careContinuityEnabled) || config.birth || config.reservedPublication ||
      config.recovery || config.recoveryEnabled || config.authOutbox)) {
    throw Object.assign(new Error('LENGTH_PREFERENCE_OPTIONAL_COMBINATION_UNQUALIFIED'), {
      code: 'LENGTH_PREFERENCE_OPTIONAL_COMBINATION_UNQUALIFIED'
    });
  }
  if (careContinuityEnabled && ['p2', 'p3'].includes(phase)) {
    const identity = config[phase === 'p2' ? 'phase1ProcessIdentity' : 'phase2ProcessIdentity'];
    const knownDead = identity && require('./pilot-component-authority-process').isKnownDeadOwner({
      pid: identity.pid, owner_boot_id: identity.bootId, owner_start_ticks: identity.startTicks
    });
    if (!knownDead) throw new Error(`V10 ${phase.toUpperCase()} requires observed death of the preceding participant`);
  }
  return careContinuityEnabled;
}

function residentFor(roots, terrariumId) {
  const file = path.join(roots.N, terrariumId, 'enclosure_baseline.json');
  return JSON.parse(fs.readFileSync(file, 'utf8')).primary_resident_id;
}

async function generateInitialCareLedgers({ roots, terrariumId, residentId, contextEpoch, lengthEnabled }) {
  await require('./pilot-component-bootstrap-care').generateInitialCareLedger({
    roots, terrariumId, residentId,
    events: [{ operation_id: weightId('c001'), context_epoch: contextEpoch, source_value: '512',
      source_unit: 'g', measured_date: '2026-10-01', note: 'Native C1 initial care weight' }]
  });
  if (!lengthEnabled) return;
  await require('./pilot-length-native').generateInitialLengthLedger({
    roots, terrariumId, residentId,
    events: [{ operation_id: weightId('c101'), context_epoch: contextEpoch,
      measurement_type: 'svl', measurement_label: null, source_value: '120.50', source_unit: 'mm',
      measured_date: '2026-10-01', note: 'Native C1 initial resident length' }]
  });
}

async function appendCareC1({ cohort, terrariumId, residentId, contextEpoch, lengthEnabled }) {
  const weight = await cohort.appendCare({
    workflow: 'weight_record', terrariumId, residentId, recordId: null,
    body: { operation_id: weightId('c000'), context_epoch: contextEpoch,
      source_value: '510', source_unit: 'g', measured_date: '2026-10-02' }
  });
  if (weight.status !== 'NATIVE_COMMITTED') throw new Error('Care C1 native weight record did not settle');
  if (!lengthEnabled) return;
  const length = await cohort.appendCare({
    workflow: 'length_record', terrariumId, residentId, recordId: null,
    body: { operation_id: weightId('c100'), context_epoch: contextEpoch,
      measurement_type: 'svl', measurement_label: null, source_value: '121.25', source_unit: 'mm',
      measured_date: '2026-10-02', note: 'Native C1 length record' }
  });
  if (length.status !== 'NATIVE_COMMITTED') throw new Error('Care C1 native length record did not settle');
}

async function appendCareC2({ cohort, terrariumId, residentId, contextEpoch, lengthEnabled }) {
  const weightBody = { operation_id: weightId('c002'), context_epoch: contextEpoch,
    source_value: '515', source_unit: 'g', measured_date: '2026-10-02' };
  const weightRequest = { workflow: 'weight_record', terrariumId, residentId,
    recordId: weightId('c000'), body: weightBody };
  const weight = await cohort.appendCare(weightRequest);
  if (weight.status !== 'NATIVE_COMMITTED') throw new Error('Care C2 weight correction did not settle');
  if (!(await cohort.appendCare(weightRequest)).replayed) throw new Error('Care C2 weight replay was not replayed');
  if (!lengthEnabled) return;
  const lengthRequest = {
    workflow: 'length_record', terrariumId, residentId, recordId: weightId('c100'),
    body: { operation_id: weightId('c102'), context_epoch: contextEpoch,
      measurement_type: 'other', measurement_label: 'Tail', source_value: '1.25', source_unit: 'in',
      measured_date: '2026-10-02', note: 'Native C2 series-changing length correction' }
  };
  const length = await cohort.appendCare(lengthRequest);
  if (length.status !== 'NATIVE_COMMITTED') throw new Error('Care C2 length correction did not settle');
  if (!(await cohort.appendCare(lengthRequest)).replayed) throw new Error('Care C2 length replay was not replayed');
}

function materializeC1CareExpectations({ controlView, config, weightOnly = false }) {
  const families = [['weight', weightLedgerRelativePath(config.terrariumId), weightId('c000'), 'resident_weight']];
  if (!weightOnly) families.push(['length', lengthLedgerRelativePath(config.terrariumId), weightId('c100'), 'resident_length']);
  const root = path.join(path.resolve(config.stagingRoot), 'c1-care-ledger-expectations');
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const expectations = {};
  for (const [family, relative, operationId, eventType] of families) {
    const state = controlView.fileState.get(`N:${relative}`);
    if (!state || !Buffer.isBuffer(state.bytes) || !state.bytes.length) {
      throw new Error(`C1 control cut is missing the materialized ${family} ledger`);
    }
    const events = state.bytes.toString('utf8').trimEnd().split('\n').map(line => JSON.parse(line));
    if (!events.some(event => event.record_id === operationId && event.type === eventType)) {
      throw new Error(`C1 control cut omitted native ${family} operation ${operationId}`);
    }
    const file = path.join(root, `${family}.jsonl`);
    fs.writeFileSync(file, state.bytes, { flag: 'wx', mode: 0o600 });
    expectations[family] = { file, size: state.bytes.length, sha256: sha256(state.bytes) };
  }
  return Object.freeze(expectations);
}

function assertC2CarePrefixes({ controlView, expectations, config, weightOnly = false }) {
  const families = [['weight', weightLedgerRelativePath(config.terrariumId)]];
  if (!weightOnly) families.push(['length', lengthLedgerRelativePath(config.terrariumId)]);
  for (const [family, relative] of families) {
    const expected = fs.readFileSync(expectations[family].file);
    const current = controlView.fileState.get(`N:${relative}`)?.bytes;
    if (!Buffer.isBuffer(current) || !current.subarray(0, expected.length).equals(expected) ||
        sha256(expected) !== expectations[family].sha256 || expected.length !== expectations[family].size) {
      throw new Error(`C2 control cut does not retain the independent C1 ${family} raw prefix`);
    }
  }
  return true;
}

function crashAtCarePoint(point, info = {}) {
  const proc = require('./pilot-component-authority-process').currentProcessIdentity();
  process.stdout.write(JSON.stringify({ status: 'CRASHED', exitCode: 42, pid: proc.pid,
    bootId: proc.bootId, startTicks: proc.startTicks, isDead: true, point, ...info }) + '\n');
  process.exit(42);
}

async function readSupervisorDirective(expected, receipt) {
  if (process.env.NODE_ENV !== 'test') throw new Error('Live continuity fault hold is test-only');
  await new Promise((resolve, reject) => process.stdout.write(
    JSON.stringify(receipt) + '\n', error => error ? reject(error) : resolve()));
  const directive = await new Promise((resolve, reject) => {
    let buffered = '', settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      for (const event of ['data', 'end', 'close', 'error']) process.stdin.off(event, listeners[event]);
      if (error) reject(error); else resolve(value);
    };
    const onData = chunk => {
      buffered += chunk;
      const newline = buffered.indexOf('\n');
      if (newline < 0) return;
      finish(null, buffered.slice(0, newline + 1));
    };
    const onEnd = () => finish(new Error('Live continuity fault supervisor ended input before a directive'));
    const onError = error => finish(error);
    const listeners = { data: onData, end: onEnd, close: onEnd, error: onError };
    process.stdin.setEncoding('utf8');
    for (const [event, listener] of Object.entries(listeners)) process.stdin.on(event, listener);
    process.stdin.resume();
  });
  if (directive !== `${expected}\n`) throw new Error('Live continuity fault supervisor directive is invalid');
}

async function awaitContinuityFaultRelease(point, info = {}) {
  const identity = require('./pilot-component-authority-process').currentProcessIdentity();
  await readSupervisorDirective('throw', { status: 'LIVE_PENDING', point, ...identity, ...info });
  throw new Error(`Injected live continuity fault at ${point}`);
}

async function awaitContinuityPostThrowRelease(point, error, probes) {
  const identity = require('./pilot-component-authority-process').currentProcessIdentity();
  await readSupervisorDirective('exit', { status: 'LIVE_AFTER_THROW', point, ...identity,
    thrownMessage: String(error?.message || error), probes });
}

function armCareProcessFault(point) {
  require('./pilot-file-care').setCareTestFault(actual => {
    if (actual === point) crashAtCarePoint(actual);
  });
  require('./pilot-care-native-io').setNativeIoTestFault({ point, onCrash: crashAtCarePoint });
  require('./pilot-care-authority-protocol').setCareProtocolTestFault(actual => {
    if (actual === point) crashAtCarePoint(actual);
  });
}

async function runCareFault(config) {
  assertCareLengthMode(config);
  const bootstrap = await require('./pilot-component-authority').bootstrapCareComponent({
    authorityRoot: config.authorityRoot, trustedPin: config.trustedPin, expectedTerrariumId: config.terrariumId
  });
  armCareProcessFault(config.careFaultPoint);
  const epoch = JSON.parse(fs.readFileSync(
    path.join(bootstrap.state.roots.N, config.terrariumId, 'enclosure_baseline.json'), 'utf8'
  )).context_epoch;
  await bootstrap.source.fileCohort.appendCare({
    workflow: config.workflow || 'weight_record', terrariumId: config.terrariumId, residentId: config.residentId,
    recordId: config.recordId ?? null, body: { ...config.body, context_epoch: epoch }
  });
  process.exit(0);
}

function normalizeProtectedContinuityPending(error) {
  if (error?.message !== 'Protected continuity operation is pending; positive capture remains blocked') return error;
  return Object.assign(new Error('CARE_AUTHORITY: PENDING_UNCERTAIN_APPEND'), {
    code: 'CARE_AUTHORITY_REFUSED', reason: 'PENDING_UNCERTAIN_APPEND', cause: error
  });
}

async function runCareInspect(config) {
  let bootstrap;
  try {
    bootstrap = await require('./pilot-component-authority').bootstrapCareComponent({
      authorityRoot: config.authorityRoot, trustedPin: config.trustedPin, expectedTerrariumId: config.terrariumId
    });
  } catch (error) {
    const refusal = normalizeProtectedContinuityPending(error);
    process.stdout.write(JSON.stringify({
      blocked: `${refusal.code || refusal.name}:${refusal.message}`,
      blockedCode: refusal.code || refusal.name,
      blockedReason: refusal.reason || null
    }) + '\n');
    process.exit(0);
  }
  const cohort = bootstrap.source.fileCohort;
  const custody = require('./pilot-component-authority').readCareCustody(cohort);
  const sourcePath = path.join(bootstrap.state.roots.N, config.terrariumId, 'care', 'resident-weights.jsonl');
  const sourceLength = fs.statSync(sourcePath).size;
  let settled = true;
  try { require('./pilot-component-authority').assertCareSettled(cohort); }
  catch (error) { settled = `${error.code}:${error.reason || ''}`; }
  bootstrap.close();
  process.stdout.write(JSON.stringify({ custody, sourceLength, settled }) + '\n');
  process.exit(0);
}

module.exports = {
  crashAtCarePoint, awaitContinuityFaultRelease, awaitContinuityPostThrowRelease,
  armCareProcessFault, runCareFault, runCareInspect,
  assertCareLengthMode, generateInitialCareLedgers, appendCareC1, appendCareC2,
  materializeC1CareExpectations, assertC2CarePrefixes, residentFor,
  normalizeProtectedContinuityPending,
  assertWeightPreferenceMode
};
