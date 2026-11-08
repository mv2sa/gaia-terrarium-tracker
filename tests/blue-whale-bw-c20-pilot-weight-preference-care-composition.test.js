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
  // Shared writer inventory now also binds the extracted canonical history reader.
  v1: '4eb1b792e5fa2775d717cd1ecba6aed9a7477064ab2bb90e391551c7ede3173c',
  v2: 'ca2e4bcf37661afc2b890e646d3064134145575273474f87d84ba48e3f2ff359',
  v3_birth: '3d27442924f2297e498262474987f8c8f5fe14abeb424125e8bdc04ab9332061',
  v3_cont_birth: '63519f655b76eec11d9548a147b4031680d40379576a76f760b1f24b75d1360c',
  v4: '5d35bf6b09e98ae3b931121f10dc05fd7d945be9eadf1328710ff6eb5e50be8d',
  v4_birth: 'e23d0aa67dc13026120eebf10a73b527c9b70383fd88be5539519ed10f58056c',
  v5: '5d35bf6b09e98ae3b931121f10dc05fd7d945be9eadf1328710ff6eb5e50be8d',
  v5_birth: 'e23d0aa67dc13026120eebf10a73b527c9b70383fd88be5539519ed10f58056c',
  v6: '2b0c5c1a1691b3069bb50c1c53ab5cf0693135fbd9b030e59cc1a73836eadbb3',
  v6_birth: 'cf48e20d7650d44528f1d187dac98ef2074e1d031b9ae2f769bd4951fc1fc8f7',
  v7: 'df01c8dc883e6dee337194988f9d083cee96458efbaae4db2ce13d3574d8871b',
  v8: '9b36fcc9d5af4da6e70210aeea6701c62f546b794586ddd86ad96119a45aa543',
  v9: 'c346cefcc4b9a89f5c57d6dd5f2c541fe9f8f7eb0b9edee5b88b71d1953d0d1a',
  v10: '1cf88d514f05cf1709e49dafd86daf93f55fd971b4005f20edc385e3e67514c3'
});
const executableSuffixExpectations = require('./fixtures/bw-c20-care-executable-suffix-expected.json');
const historicalSourceContracts = require('./fixtures/bw-c20-source-contract-e590.json');
const currentSourceSuffix = require('./fixtures/bw-c20-care-executable-suffix-current.json');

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
      const inventory = historicalSourceContracts.selections[selection].inventory;
      const currentInventory = sourceContractInventory(options);
      expect(Object.keys(currentInventory)).toEqual(Object.keys(inventory));
      for (const [category, files] of Object.entries(currentInventory)) {
        const approved = currentSourceSuffix.selectionCategories[selection][category];
        const descendant = currentSourceSuffix.approvedDescendant.relativePath;
        expect(approved ? files.filter(file => file !== descendant) : files).toEqual(inventory[category]);
        expect(files.filter(file => file === descendant)).toHaveLength(approved ? 1 : 0);
        expect(crypto.createHash('sha256').update(JSON.stringify(files)).digest('hex'))
          .toBe(approved ? approved.currentSha256 : crypto.createHash('sha256').update(JSON.stringify(inventory[category])).digest('hex'));
      }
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
