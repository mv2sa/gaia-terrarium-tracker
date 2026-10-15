'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createV11PreferenceFixture, weightPreferenceRequest } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-weight-preference-fixtures');
const { assertCohortTicket } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-cohort');
const authority = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
const { careBody, UUID } = require('./helpers/bw-c20-care-fixtures');
const { checkRelativeRequiresForProof, QUALIFIED_GRAPH, semanticDigest } = require('./helpers/bw-c20-pilot-import-inventory');
const { sourceContractInventory, computeSourceContractBindings } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-contract');

const repoRoot = path.resolve(__dirname, '..');
const durableAdmissionRoot = path.join(repoRoot, 'tools/blue-whale/bw-c20-durable-admission');
const V11_OPTIONS = Object.freeze({ careEnabled: true, weightPreferenceEnabled: true });
const V11_OFFLINE_FILES = Object.freeze([
  'pilot-care-continuity-authority.js', 'pilot-component-comparison-proof.js',
  'pilot-control-offline-comparison.js', 'pilot-control-comparison-binding.js',
  'pilot-control-comparison-record.js', 'oracle-restoration-compare.js', 'reconstruct-v11.js',
  'pilot-weight-preference-worker.js', 'pilot-weight-preference-process-evidence.js',
  'pilot-length-preference-native-io.js', 'pilot-care-preference-owner-phase.js'
]);
const CONTROL_ADAPTER_HELPERS = Object.freeze(['pilot-control-view-files.js', 'pilot-control-empty-media.js']);
const SHARED_L_DIRECT_FILES = Object.freeze([
  'pilot-length-native.js',
  'pilot-length-preference-fs-adapter.js',
  'pilot-length-preference-fs-pins.js',
  '../../../lib/services/resident-lengths.js',
  '../../../lib/resident-length-ledger.js'
]);
const SHARED_R_DIRECT_FILES = Object.freeze([
  'restoration-origin.js',
  '../bw-c20-synthetic-evaluation/source-oracle.js',
  '../bw-c20-synthetic-evaluation/baselines.js',
  '../../../lib/auth-data-protection.js',
  '../../../lib/sensor-authority-dla/archive-contract.js'
]);
const CONTROL_ADAPTER_HELPER_HASHES = Object.freeze({
  'pilot-control-view-files.js': '29e245a4c819c204dae15536536cb6297072b065435cf9a770c0d0357cc5298a',
  'pilot-control-empty-media.js': 'd98f95415387c421dc4bee3898fa656c73f9041a66476d74945709dbfb0c6133'
});

const LEGACY_INVENTORY_HASHES = Object.freeze({
  v1: '4d8f896e1eff4bf0f11215218f296feb7d088b48ee9148f1992f21c5c8e1744a',
  v2: '02484702de1165355ea9e0e9f552d82f260fd9a52c426b1ce2bd6e967ffde310',
  v3_birth: '09febca3dbf05cb692f7d0141a4531d1ec0d765020c45fab2287cbb9a47c5829',
  v3_cont_birth: '5b84b0d919f7ba72115cbe190f80291f687d86a7e13acf451546efe09d7b1766',
  v4: 'c277a563910fdb171ad04a8ae2a1586bc92db6cd7ef89ee7464baa3726af0d20',
  v4_birth: '9a9a90a63e4a58bc8d09ad0e3cff372af1174744840f306a844ec03fdb2e9dc8',
  v5: 'c277a563910fdb171ad04a8ae2a1586bc92db6cd7ef89ee7464baa3726af0d20',
  v5_birth: '9a9a90a63e4a58bc8d09ad0e3cff372af1174744840f306a844ec03fdb2e9dc8',
  v6: '5ef2e0461510068535c45de1b617ae745f15053f9efd286abaf50fd8623f9a80',
  v6_birth: 'ce385d1f55ee36ed521dbe9ac3f30b254ce86aa36bfbf2ecb65f2696539a7e2a',
  v7: '86ee45d3f761fbe682a9042772724c9d8fe373d92553b8ec50cde40da3a57d61',
  v8: '491c189473d679f21cde820ef83305a9336c79163dd320b80e95aec058b6add2',
  v9: 'cd71a430c6ca6f873713ed30f1fe442cdd2ad24b3c95e1be049330f1ab8d77a6',
  v10: 'bc98be6d86c476d6747b96dc077749e67133843866e9286f7f5bd4f66b8fdb35'
});
const executableSuffixExpectations = require('./fixtures/bw-c20-care-executable-suffix-expected.json');

describe('BW-C20 v11 native care ticket and preference composition', () => {
  let scratchRoot;
  let fixture;

  beforeEach(async () => {
    scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-v11-care-compose-'));
    fs.chmodSync(scratchRoot, 0o700);
    fixture = await createV11PreferenceFixture({ scratchRoot: path.join(scratchRoot, 'fixture') });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fixture?.cleanup();
    fs.rmSync(scratchRoot, { recursive: true, force: true });
  });

  function weightRecord(operationId, date, value = '525') {
    return {
      workflow: 'weight_record',
      terrariumId: fixture.terrariumId,
      residentId: fixture.residentActive,
      recordId: null,
      body: careBody({
        operationId,
        contextEpoch: fixture.fileContext.registry.contexts[fixture.terrariumId],
        value,
        date
      })
    };
  }

  function snapshotTree(root) {
    const result = new Map();
    function walk(directory) {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name);
        const relative = path.relative(root, full);
        const stat = fs.lstatSync(full);
        if (stat.isSymbolicLink()) result.set(relative, `symlink:${fs.readlinkSync(full)}`);
        else if (stat.isDirectory()) {
          result.set(`${relative}/`, 'directory');
          walk(full);
        } else if (stat.isFile()) result.set(relative, fs.readFileSync(full));
      }
    }
    walk(root);
    return result;
  }

  function expectSameTree(before, after) {
    expect([...after.keys()].sort()).toEqual([...before.keys()].sort());
    for (const [relative, value] of before) {
      const actual = after.get(relative);
      if (Buffer.isBuffer(value)) expect(actual).toEqual(value);
      else expect(actual).toBe(value);
    }
  }

  test('real v11 append receives the active writer ticket and interleaves with preference without cross-writing', async () => {
    const cohort = fixture.fileFixture.cohort;
    const preferenceRequest = weightPreferenceRequest(fixture, 1601, 'kg');
    const preferenceResult = await cohort.replaceWeightUnitPreference(preferenceRequest);
    expect(preferenceResult).toMatchObject({ status: 'NATIVE_COMMITTED', preferenceVersion: '2' });
    const preferenceBytes = fs.readFileSync(fixture.weightPreferencePath);
    const preferenceBefore = JSON.parse(preferenceBytes.toString('utf8'));
    const ledgerBefore = fs.readFileSync(fixture.ledgerPath);
    const activeTickets = [];
    const executeWithTicket = authority.executeCareAppendWithTicket;
    jest.spyOn(authority, 'executeCareAppendWithTicket').mockImplementation((actualCohort, request, ticket) => {
      expect(actualCohort).toBe(cohort);
      expect(assertCohortTicket(actualCohort, ticket, 'writer')).toBe(true);
      activeTickets.push(ticket);
      return executeWithTicket(actualCohort, request, ticket);
    });

    const appendResult = await cohort.appendCare(weightRecord(UUID(1602), '2026-10-03'));
    expect(appendResult).toMatchObject({ status: 'NATIVE_COMMITTED', replayed: false });
    expect(activeTickets).toHaveLength(1);
    expect(() => assertCohortTicket(cohort, activeTickets[0], 'writer'))
      .toThrow(expect.objectContaining({ code: 'CARE_READ_ADMISSION_REFUSED', reason: 'INVALID_OR_INACTIVE_READ_TICKET' }));

    const ledgerAfter = fs.readFileSync(fixture.ledgerPath);
    expect(ledgerAfter.length).toBeGreaterThan(ledgerBefore.length);
    expect(ledgerAfter.subarray(0, ledgerBefore.length)).toEqual(ledgerBefore);
    const appendedEvent = JSON.parse(ledgerAfter.subarray(ledgerBefore.length).toString('utf8').trim());
    expect(appendedEvent.record_id).toBe(UUID(1602));
    expect(fs.readFileSync(fixture.weightPreferencePath)).toEqual(preferenceBytes);
    expect(JSON.parse(fs.readFileSync(fixture.weightPreferencePath, 'utf8'))).toEqual(preferenceBefore);
  });

  test('preference-publication UUID cannot append and weight-ledger UUID cannot replace preference; both preserve the observed tree', async () => {
    const cohort = fixture.fileFixture.cohort;
    const preferenceRequest = weightPreferenceRequest(fixture, 1701, 'kg');
    const prefResult = await cohort.replaceWeightUnitPreference(preferenceRequest);
    expect(prefResult.status).toBe('NATIVE_COMMITTED');

    const prefCollisionBefore = snapshotTree(scratchRoot);
    let appendError;
    try { await cohort.appendCare(weightRecord(preferenceRequest.operationId, '2026-10-04')); }
    catch (error) { appendError = error; }
    expect(appendError).toBeDefined();
    expect(['CARE_AUTHORITY_REFUSED', 'BLOCKED_STATE']).toContain(appendError.code);
    expect(/OPERATION_ID_CONFLICT|different native\/journal transaction kind/i.test(
      `${appendError.reason || ''} ${appendError.message || ''}`)).toBe(true);
    expectSameTree(prefCollisionBefore, snapshotTree(scratchRoot));

    const appendId = UUID(1702);
    const ledgerBefore = fs.readFileSync(fixture.ledgerPath);
    const prefBytesBeforeAppend = fs.readFileSync(fixture.weightPreferencePath);
    const appendResult = await cohort.appendCare(weightRecord(appendId, '2026-10-05', '535'));
    expect(appendResult).toMatchObject({ status: 'NATIVE_COMMITTED', replayed: false });
    expect(fs.readFileSync(fixture.weightPreferencePath)).toEqual(prefBytesBeforeAppend);
    const ledgerAfterAppend = fs.readFileSync(fixture.ledgerPath);
    expect(ledgerAfterAppend.subarray(0, ledgerBefore.length)).toEqual(ledgerBefore);
    expect(JSON.parse(ledgerAfterAppend.subarray(ledgerBefore.length).toString('utf8').trim()).record_id).toBe(appendId);

    const setterCalls = fixture.fileFixture.costs.careCustody.preference.setterCalls;
    const reverseCollisionBefore = snapshotTree(scratchRoot);
    let preferenceError;
    try {
      await cohort.replaceWeightUnitPreference(Object.freeze({
        ...weightPreferenceRequest(fixture, 1703, 'oz'), operationId: appendId
      }));
    } catch (error) { preferenceError = error; }
    expect(preferenceError).toMatchObject({ code: 'CARE_AUTHORITY_REFUSED', reason: 'CARE_OPERATION_ID_CONFLICT' });
    expect(fixture.fileFixture.costs.careCustody.preference.setterCalls).toBe(setterCalls);
    expectSameTree(reverseCollisionBefore, snapshotTree(scratchRoot));
  });

  test('forged tickets are refused; v11 does not accept a caller-created ticket as an active writer', () => {
    const forged = Object.freeze({ kind: 'writer', sequence: 1 });
    expect(() => assertCohortTicket(fixture.fileFixture.cohort, forged, 'writer'))
      .toThrow(expect.objectContaining({ code: 'CARE_READ_ADMISSION_REFUSED', reason: 'INVALID_OR_INACTIVE_READ_TICKET' }));
  });

  test('the shared ticketed caller rejects a graph-valid request spoof of its constructor-enrolled selector', () => {
    const authorityPath = path.join(durableAdmissionRoot, 'pilot-component-authority.js');
    const seamPath = path.join(durableAdmissionRoot, 'pilot-file-care-execution-seam.js');
    const authoritySource = fs.readFileSync(authorityPath, 'utf8');
    const seamSource = fs.readFileSync(seamPath, 'utf8');
    const forgedSeam = seamSource.replace('enrolledCohort?.weightPreferenceEnabled === true',
      'request.weightPreferenceEnabled === true');
    expect(forgedSeam).not.toBe(seamSource);

    // The continuity gateway remains source-bound for its signed v10 and v11 uses. This checks that
    // the shared seam's additional v11 selector comes only from constructor-owned enrollment data.
    const selected = sourceContractInventory({ careEnabled: true, lengthEnabled: true, lengthPreferenceEnabled: true });
    const selectedV10 = sourceContractInventory({ careEnabled: true, lengthEnabled: true,
      lengthPreferenceEnabled: true, continuityEnabled: true, careContinuityEnabled: true });
    const selectedPaths = new Set(Object.values(selected).flat().map(relative => path.resolve(durableAdmissionRoot, relative)));
    const selectedV10Paths = new Set(Object.values(selectedV10).flat().map(relative => path.resolve(durableAdmissionRoot, relative)));
    const graph = { ...QUALIFIED_GRAPH, 'pilot-file-care-execution-seam.js': semanticDigest(forgedSeam) };

    expect(() => checkRelativeRequiresForProof('pilot-component-authority.js', authoritySource, authorityPath,
      selectedPaths, selectedV10Paths, durableAdmissionRoot, {
        qualifiedGraph: graph,
        sourceOverrides: { 'pilot-file-care-execution-seam.js': forgedSeam }
      })).toThrow(/call-site proof failed: combined care-ticket selector is not the exact enrolled v10\/v11 predicate/i);
  });

  test('the v11 ticket gateway and approved helper delta preserve fourteen legacy inventory baselines', () => {
    const legacyOptions = {
      v1: {},
      v2: { continuityEnabled: true },
      v3_birth: { birthEnabled: true },
      v3_cont_birth: { birthEnabled: true, continuityEnabled: true },
      v4: { continuityEnabled: true, reservedPublication: true },
      v4_birth: { birthEnabled: true, continuityEnabled: true, reservedPublication: true },
      v5: { continuityEnabled: true, recoveryEnabled: true, reservedPublication: true },
      v5_birth: { birthEnabled: true, continuityEnabled: true, recoveryEnabled: true, reservedPublication: true },
      v6: { authOutboxEnabled: true, continuityEnabled: true, reservedPublication: true },
      v6_birth: { authOutboxEnabled: true, birthEnabled: true, continuityEnabled: true, reservedPublication: true },
      v7: { careEnabled: true },
      v8: { careEnabled: true, lengthEnabled: true },
      v9: { careEnabled: true, lengthEnabled: true, lengthPreferenceEnabled: true },
      v10: { careContinuityEnabled: true, careEnabled: true, continuityEnabled: true,
        lengthEnabled: true, lengthPreferenceEnabled: true }
    };
    for (const [selection, options] of Object.entries(legacyOptions)) {
      const inventory = sourceContractInventory(options);
      const canonical = Object.fromEntries(Object.entries(inventory).sort(([a], [b]) => a.localeCompare(b))
        .map(([name, files]) => [name, [...files].filter(file => {
          if (name !== 'care') return true;
          const preceding = executableSuffixExpectations.selections[selection];
          if (preceding && files.indexOf(file) >= preceding.priorCareCount) return false;
          if (['v7', 'v8', 'v9'].includes(selection) && CONTROL_ADAPTER_HELPERS.includes(file)) return false;
          if (selection === 'v7' && SHARED_L_DIRECT_FILES.includes(file)) return false;
          if (['v7', 'v8', 'v9'].includes(selection) && SHARED_R_DIRECT_FILES.includes(file)) return false;
          return true;
        })]));
      expect(crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex'))
        .toBe(LEGACY_INVENTORY_HASHES[selection]);
    }

    for (const selection of ['v7', 'v8', 'v9', 'v10']) {
      const careFiles = sourceContractInventory(legacyOptions[selection]).care;
      CONTROL_ADAPTER_HELPERS.forEach(file => expect(careFiles.filter(item => item === file)).toHaveLength(1));
    }
    CONTROL_ADAPTER_HELPERS.forEach(file =>
      expect(sourceContractInventory(V11_OPTIONS).care.filter(item => item === file)).toHaveLength(1));
    for (const selection of ['v1', 'v2', 'v3_birth', 'v3_cont_birth', 'v4', 'v4_birth',
      'v5', 'v5_birth', 'v6', 'v6_birth']) {
      const files = Object.values(sourceContractInventory(legacyOptions[selection])).flat();
      CONTROL_ADAPTER_HELPERS.forEach(file => expect(files).not.toContain(file));
    }

    for (const file of SHARED_L_DIRECT_FILES) {
      for (const selection of ['v7', 'v8', 'v9', 'v10']) {
        expect(sourceContractInventory(legacyOptions[selection]).care).toContain(file);
      }
      expect(sourceContractInventory(V11_OPTIONS).care).toContain(file);
      for (const selection of ['v1', 'v2', 'v3_birth', 'v3_cont_birth', 'v4', 'v4_birth', 'v5', 'v5_birth', 'v6', 'v6_birth']) {
        expect(Object.values(sourceContractInventory(legacyOptions[selection])).flat()).not.toContain(file);
      }
    }

    for (const file of SHARED_R_DIRECT_FILES) {
      for (const selection of ['v7', 'v8', 'v9', 'v10']) {
        expect(sourceContractInventory(legacyOptions[selection]).care).toContain(file);
      }
      expect(sourceContractInventory(V11_OPTIONS).care).toContain(file);
      for (const selection of ['v1', 'v2', 'v3_birth', 'v3_cont_birth', 'v4', 'v4_birth', 'v5', 'v5_birth', 'v6', 'v6_birth']) {
        expect(Object.values(sourceContractInventory(legacyOptions[selection])).flat()).not.toContain(file);
      }
    }

    const commonCare = sourceContractInventory(legacyOptions.v7).care;
    const v11Care = sourceContractInventory(V11_OPTIONS).care;
    expect(v11Care.filter(file => !commonCare.includes(file))).toEqual(V11_OFFLINE_FILES);
    expect(sourceContractInventory(legacyOptions.v10).care.filter(file => file === 'pilot-care-continuity-authority.js'))
      .toHaveLength(1);

    const gatewayRelative = 'pilot-care-continuity-authority.js';
    const gatewayPath = path.join(durableAdmissionRoot, gatewayRelative);
    const gatewayBytes = fs.readFileSync(gatewayPath);
    expect(crypto.createHash('sha256').update(gatewayBytes).digest('hex'))
      .toBe('b6d7dce0edfd080b9d1949667f8e8842074498d142ee1d3e6e13d13ad0bfa374');
    const mutateGatewayReader = {
      readSourceBytes(relative, fullPath) {
        const bytes = fs.readFileSync(fullPath);
        return relative === gatewayRelative ? Buffer.concat([bytes, Buffer.from('\n// hash-binding probe\n')]) : bytes;
      }
    };
    const v11Bindings = computeSourceContractBindings(V11_OPTIONS);
    const v11Mutated = computeSourceContractBindings(V11_OPTIONS, mutateGatewayReader);
    expect(v11Mutated.careContractDigest).not.toBe(v11Bindings.careContractDigest);
    const v7Bindings = computeSourceContractBindings(legacyOptions.v7);
    const v7Mutated = computeSourceContractBindings(legacyOptions.v7, mutateGatewayReader);
    expect(v7Mutated.careContractDigest).toBe(v7Bindings.careContractDigest);
  });

  test('the two eagerly loaded adapter helpers are hash-bound only to the inventory selections that load them', () => {
    for (const [relative, expectedHash] of Object.entries(CONTROL_ADAPTER_HELPER_HASHES)) {
      const fullPath = path.join(durableAdmissionRoot, relative);
      const bytes = fs.readFileSync(fullPath);
      expect(crypto.createHash('sha256').update(bytes).digest('hex')).toBe(expectedHash);
      const tamperedReader = {
        readSourceBytes(name, sourcePath) {
          const source = fs.readFileSync(sourcePath);
          return name === relative ? Buffer.concat([source, Buffer.from('\n// controlled hash probe\n')]) : source;
        }
      };
      for (const options of Object.values({
        v7: { careEnabled: true },
        v8: { careEnabled: true, lengthEnabled: true },
        v9: { careEnabled: true, lengthEnabled: true, lengthPreferenceEnabled: true },
        v10: { careContinuityEnabled: true, careEnabled: true, continuityEnabled: true,
          lengthEnabled: true, lengthPreferenceEnabled: true },
        v11: V11_OPTIONS
      })) {
        const original = computeSourceContractBindings(options);
        const changed = computeSourceContractBindings(options, tamperedReader);
        expect(changed.careContractDigest).not.toBe(original.careContractDigest);
      }
      expect(computeSourceContractBindings({}, tamperedReader)).toEqual(computeSourceContractBindings({}));
    }
  });

  test('the shared length and oracle direct dependencies are hash-bound only to the inventory selections that load them', () => {
    for (const relative of [...SHARED_L_DIRECT_FILES, ...SHARED_R_DIRECT_FILES]) {
      const fullPath = path.resolve(durableAdmissionRoot, relative);
      const originalBytes = fs.readFileSync(fullPath);
      const tamperedReader = {
        readSourceBytes(name, sourcePath) {
          const source = fs.readFileSync(sourcePath);
          return name === relative ? Buffer.concat([source, Buffer.from('\n// controlled probe\n')]) : source;
        }
      };
      for (const options of Object.values({
        v7: { careEnabled: true },
        v8: { careEnabled: true, lengthEnabled: true },
        v9: { careEnabled: true, lengthEnabled: true, lengthPreferenceEnabled: true },
        v10: { careContinuityEnabled: true, careEnabled: true, continuityEnabled: true,
          lengthEnabled: true, lengthPreferenceEnabled: true },
        v11: V11_OPTIONS
      })) {
        const original = computeSourceContractBindings(options);
        const changed = computeSourceContractBindings(options, tamperedReader);
        expect(changed.careContractDigest).not.toBe(original.careContractDigest);
      }
      expect(computeSourceContractBindings({}, tamperedReader)).toEqual(computeSourceContractBindings({}));
    }
  });
});
