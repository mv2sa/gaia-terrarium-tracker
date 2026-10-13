'use strict';

// Shared native care helpers for the EXISTING component worker's generated p1/p2
// records, independent C1 ledger expectations, and Phase 2B fault/inspection
// phases. This is neither a standalone executable nor a new harness. Faults exit
// only inside the real worker child at the actual native or publication boundary.

const fs = require('fs');
const path = require('path');
const { createHash } = require('crypto');

const weightId = suffix => `00000000-0000-4000-8000-00000000${suffix}`;
const lengthLedgerRelativePath = tid => `${tid}/care/resident-lengths.jsonl`;
const weightLedgerRelativePath = tid => `${tid}/care/resident-weights.jsonl`;

function sha256(bytes) { return createHash('sha256').update(bytes).digest('hex'); }

function assertCareLengthMode(config) {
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
  if (config.lengthPreference === true && (config.continuity || config.birth || config.reservedPublication ||
      config.recovery || config.recoveryEnabled || config.authOutbox)) {
    throw Object.assign(new Error('LENGTH_PREFERENCE_OPTIONAL_COMBINATION_UNQUALIFIED'), {
      code: 'LENGTH_PREFERENCE_OPTIONAL_COMBINATION_UNQUALIFIED'
    });
  }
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

function materializeC1CareExpectations({ controlView, config }) {
  const families = [
    ['weight', weightLedgerRelativePath(config.terrariumId), weightId('c000'), 'resident_weight'],
    ['length', lengthLedgerRelativePath(config.terrariumId), weightId('c100'), 'resident_length']
  ];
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

function assertC2CarePrefixes({ controlView, expectations, config }) {
  for (const [family, relative] of [['weight', weightLedgerRelativePath(config.terrariumId)],
    ['length', lengthLedgerRelativePath(config.terrariumId)]]) {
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
  process.stdout.write(JSON.stringify({ status: 'CRASHED', exitCode: 42, pid: proc.pid, isDead: true, point, ...info }) + '\n');
  process.exit(42);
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

async function runCareInspect(config) {
  let bootstrap;
  try {
    bootstrap = await require('./pilot-component-authority').bootstrapCareComponent({
      authorityRoot: config.authorityRoot, trustedPin: config.trustedPin, expectedTerrariumId: config.terrariumId
    });
  } catch (error) {
    process.stdout.write(JSON.stringify({
      blocked: `${error.code || error.name}:${error.message}`,
      blockedCode: error.code || error.name,
      blockedReason: error.reason || null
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
  crashAtCarePoint, armCareProcessFault, runCareFault, runCareInspect,
  assertCareLengthMode, generateInitialCareLedgers, appendCareC1, appendCareC2,
  materializeC1CareExpectations, assertC2CarePrefixes, residentFor
};
