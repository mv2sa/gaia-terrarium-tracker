'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { canonicalJson } = require('../tools/blue-whale/bw-c20-durable-admission/db-projection');
const { sha256Hex } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-cut');
const {
  computeSourceContractBindings, assertSourceContractBindings, sourceContractInventory
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-contract');
const { createEnrolledCareFixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-care-fixtures');
const {
  readAuthenticatedProof, provisionFixtureAuthority
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
const { createPilotDbFixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-db-fixtures');
const { createPilotFileFixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-fixtures');
const { mintPilotDbContext, mintPilotFileContext } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-context');
const { generateInitialCareLedger } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-care');
const { generateInitialLengthLedger } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-length-native');
const { generateInitialNativePreference } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-length-preference');
const { checkRelativeRequires, runCheckerNegativeTests } = require('./helpers/bw-c20-pilot-import-inventory');

const allocationPath = path.resolve(__dirname,
  '../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-allocations.js');
const appendedPolicyBytes = Buffer.from('\n// Inventory byte-policy regression marker.\n', 'utf8');

const contractCases = [
  ['v3 birth allocation', { continuityEnabled: true, birthEnabled: true }, 3, 'birthContractDigest'],
  ['v4 reserved allocation', { continuityEnabled: true, reservedPublication: true }, 4, 'reservedContractDigest'],
  ['v5 recovery allocation', { continuityEnabled: true, reservedPublication: true, recoveryEnabled: true }, 5, 'reservedContractDigest'],
  ['v6 auth allocation', { continuityEnabled: true, reservedPublication: true, authOutboxEnabled: true }, 6, 'reservedContractDigest'],
  ['v7 care allocation', { careEnabled: true }, 7, 'careContractDigest'],
  ['v8 length care allocation', { careEnabled: true, lengthEnabled: true }, 8, 'careContractDigest'],
  ['v9 length preference allocation', { careEnabled: true, lengthEnabled: true, lengthPreferenceEnabled: true }, 9, 'careContractDigest']
];

const durableAdmissionRoot = path.resolve(__dirname, '../tools/blue-whale/bw-c20-durable-admission');
const repositoryRoot = path.resolve(durableAdmissionRoot, '../../..');
const v9Dependencies = Object.freeze([
  'pilot-length-preference-policy.js', 'pilot-length-preference-wire.js',
  'pilot-file-records.js', 'pilot-file-journal.js', 'file-journal.js', 'pilot-file-checkpoints.js',
  'pilot-control-wire.js', 'core-file-fold.js', 'pilot-component-authority-proof.js',
  'pilot-component-authority-session.js', 'pilot-component-authority-crypto.js',
  'pilot-component-authority-instances.js', 'pilot-component-authority-store.js',
  'pilot-component-authority-schema.js', 'pilot-component-authority-reserved.js',
  'pilot-component-authority-continuity-bridge.js', 'pilot-component-authority-continuity.js',
  'pilot-component-authority-birth.js', 'pilot-component-authority-birth-bridge.js',
  'pilot-component-authority-recovery.js', 'pilot-auth-recovery-authorization.js', 'pilot-auth-authority-protocol.js',
  'pilot-component-bootstrap-continuity.js', 'pilot-component-bootstrap-birth.js',
  'pilot-auth-custody.js', 'pilot-auth-factory.js', 'pilot-auth-recovery.js', 'pilot-auth-source-binding.js',
  'pilot-component-authority-contract.js', 'file-errors.js', 'pilot-file-continuity-noops.js', 'pilot-file-continuity.js',
  'file-continuity.js', 'pilot-file-continuity-reserved.js', 'pilot-care-authority-protocol.js',
  'pilot-auth-validation.js', 'pilot-component-authority-process.js', 'pilot-file-observation-cadence.js',
  'pilot-component-authority-preferences.js', 'pilot-care-preference-records.js',
  'pilot-care-preference-history.js', 'pilot-care-preference-resolver.js', 'pilot-care-preference-custody.js',
  'pilot-care-authority-preference-operations.js', 'pilot-file-cohort.js',
  'pilot-db-fixtures.js',
  'pilot-file-recovery.js', 'pilot-file-obs.js', 'pilot-file-reopen.js', 'pilot-file-continuity-operation.js',
  'pilot-file-observation-operation.js', 'pilot-file-reservation-operation.js', 'pilot-file-profile.js',
  'pilot-file-cost-counters.js', 'pilot-file-registry.js', 'pilot-file-observation-birth.js',
  'pilot-file-cohort-preference.js', 'pilot-file-cohort-care-entries.js',
  'pilot-file-cohort-members.js', 'pilot-file-cohort-workflow-gates.js',
  'pilot-component-authority-allocations.js', 'pilot-component-authority-files.js',
  'pilot-component-authority.js',
  'pilot-component-bootstrap.js', 'pilot-component-bootstrap-fold.js', 'pilot-component-bootstrap-verify.js',
  'pilot-component-base-cache.js',
  'pilot-component-handoff-validation.js', 'pilot-component-seed-files.js', 'pilot-source-allocation.js',
  'pilot-file-length-preference.js', 'pilot-length-preference-fs-adapter.js',
  'pilot-length-preference-fs-pins.js', 'pilot-length-preference-native-io.js',
  'pilot-length-preference-process-faults.js', 'pilot-length-preference-worker.js',
  'pilot-care-preference-owner-phase.js',
  'pilot-component-bootstrap-worker.js', 'pilot-care-worker.js',
  'pilot-component-bootstrap-worker-comparison.js',
  'pilot-control-runner.js', 'pilot-comparison-runner.js', 'pilot-cost-fixtures.js', 'transport.js',
  'restore-child.js', 'pilot-control-meter.js', 'pilot-control-binding.js', 'pilot-costs.js',
  'pilot-cost-trace.js', 'pilot-cost-guards.js', 'qualification-meter.js', 'qualification-instrumented.js',
  'qualification-trace-stream.js', 'qualification-analysis-result.js', 'qualification-source-provenance.js',
  '../../../tests/helpers/dla-fixture.js', '../bw-c20-synthetic-evaluation/fixtures.js',
  '../../../lib/sensor-authority-store-v10.js', '../../../lib/sensor-authority-canonical.js', 'pilot-control-adapter.js',
  'pilot-snapshot-fixture.js', 'pilot-snapshot-capture.js', 'pilot-snapshot-io.js', 'reconstruct-snapshot.js',
  '../../../tests/helpers/dla-closure-fixture.js', '../../../lib/backup-manifest-v2-validation.js',
  '../../../lib/backup-path-policy.js', '../../../lib/backup-selective-quota.js',
  '../../../lib/backup-sensor-authority-export.js', '../../../lib/backup-v2-categories.js',
  '../../../lib/sensor-logical-authority-export-maintenance.js',
  '../../../lib/sensor-logical-authority-export-snapshot.js',
  '../../../lib/sensor-logical-series-v2-domain.js', '../../../lib/source-ownership.js', '../../../package.json',
  'pilot-length-native.js', 'pilot-care-append-custody.js', 'pilot-care-source-bindings.js',
  'pilot-component-bootstrap-care.js', '../../../lib/keeper-continuity-schema.js',
  '../../../lib/services/keeper-continuity.js'
]);
const v9DependencyRoots = Object.freeze([
  'pilot-component-authority.js', 'pilot-component-authority-preferences.js',
  'pilot-component-authority-session.js', 'pilot-component-authority-proof.js',
  'pilot-component-authority-allocations.js', 'pilot-component-authority-files.js',
  'pilot-component-bootstrap.js', 'pilot-component-bootstrap-verify.js',
  'pilot-component-handoff-validation.js', 'pilot-component-seed-files.js',
  'pilot-control-wire.js', 'core-file-fold.js', 'pilot-file-records.js',
  'pilot-file-cohort.js', 'pilot-file-cohort-preference.js', 'pilot-file-cohort-care-entries.js',
  'pilot-file-care-execution-seam.js', 'pilot-file-care-journal.js', 'pilot-care-append-custody.js',
  'pilot-source-allocation.js', 'pilot-care-preference-history.js', 'pilot-care-preference-records.js',
  'pilot-care-preference-custody.js', 'pilot-care-preference-resolver.js',
  'pilot-care-authority-preference-operations.js', 'pilot-file-length-preference.js',
  'pilot-file-length-preference-journal.js', 'pilot-length-preference-policy.js',
  'pilot-length-preference-wire.js', 'pilot-length-preference-fs-adapter.js',
  'pilot-length-preference-fs-pins.js', 'pilot-length-preference-native-io.js', 'pilot-length-native.js',
  'pilot-file-cohort-members.js', 'pilot-file-cohort-workflow-gates.js',
  'pilot-care-authority-protocol.js', 'pilot-care-fixtures.js', 'pilot-component-authority-birth-bridge.js',
  'pilot-component-authority-contract.js', 'pilot-component-authority-crypto.js',
  'pilot-component-authority-source.js', 'pilot-component-care-consumers.js',
  'pilot-component-verify.js', 'pilot-context.js', 'pilot-file-fixtures.js', 'pilot-file-journal.js',
  'pilot-care-worker.js', 'pilot-length-preference-worker.js',
  'pilot-component-bootstrap-worker-comparison.js',
  'pilot-length-preference-process-faults.js', 'pilot-care-preference-custody.js',
  'pilot-file-length-preference-journal.js', 'pilot-component-authority-preferences.js',
  'pilot-care-preference-owner-phase.js',
  'pilot-snapshot-fixture.js', 'pilot-snapshot-capture.js', 'pilot-snapshot-io.js', 'reconstruct-snapshot.js',
  '../../../tests/helpers/dla-closure-fixture.js', '../../../lib/backup-manifest-v2-validation.js',
  '../../../lib/backup-path-policy.js', '../../../lib/backup-selective-quota.js',
  '../../../lib/backup-sensor-authority-export.js', '../../../lib/backup-v2-categories.js',
  '../../../lib/sensor-logical-authority-export-maintenance.js',
  '../../../lib/sensor-logical-authority-export-snapshot.js',
  '../../../lib/sensor-logical-series-v2-domain.js', '../../../lib/source-ownership.js'
]);

function observeV9Inventory(tamperRelative = null) {
  const realReadFileSync = fs.readFileSync.bind(fs);
  const counts = new Map();
  const tamperPath = tamperRelative ? path.resolve(durableAdmissionRoot, tamperRelative) : null;
  const spy = jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...args) => {
    const bytes = realReadFileSync(file, ...args);
    if (typeof file !== 'string') return bytes;
    const resolved = path.resolve(file);
    if (resolved.startsWith(`${repositoryRoot}${path.sep}`)) {
      const relative = path.relative(durableAdmissionRoot, resolved);
      counts.set(relative, (counts.get(relative) || 0) + 1);
    }
    return resolved === tamperPath ? Buffer.concat([Buffer.from(bytes), appendedPolicyBytes]) : bytes;
  });
  return { counts, restore: () => spy.mockRestore() };
}

function enrollmentShape(bindings) {
  if (bindings.contractVersion !== 6) return bindings;
  const authSource = { initialAllocation: { fixture: 'inventory-only' } };
  return {
    ...bindings, authSource,
    authSourceDigest: sha256Hex(canonicalJson(authSource))
  };
}

describe('component authority allocation helper code inventory', () => {
  test.each(contractCases)('%s binds helper bytes and rejects a prior digest after byte-only change',
    (_label, options, contractVersion, digestField) => {
      const baselineBytes = fs.readFileSync(allocationPath);
      const baseline = computeSourceContractBindings(options);
      expect(baseline.contractVersion).toBe(contractVersion);
      expect(baseline[digestField]).toMatch(/^[a-f0-9]{64}$/);
      const priorEnrollment = enrollmentShape(baseline);
      expect(assertSourceContractBindings(priorEnrollment)).toMatchObject({ contractVersion });

      const realReadFileSync = fs.readFileSync.bind(fs);
      let helperReads = 0;
      const spy = jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...args) => {
        const bytes = realReadFileSync(file, ...args);
        if (typeof file === 'string' && path.resolve(file) === allocationPath) {
          helperReads += 1;
          return Buffer.concat([Buffer.from(bytes), appendedPolicyBytes]);
        }
        return bytes;
      });
      try {
        const changed = computeSourceContractBindings(options);
        expect(helperReads).toBe(1);
        expect(changed.contractVersion).toBe(baseline.contractVersion);
        expect(changed[digestField]).not.toBe(baseline[digestField]);
        for (const [key, value] of Object.entries(baseline)) {
          if (key !== digestField) expect(changed[key]).toEqual(value);
        }

        let error;
        try { assertSourceContractBindings(priorEnrollment); } catch (caught) { error = caught; }
        expect(error).toMatchObject({ code: 'SOURCE_CONTRACT_MISMATCH' });
        expect(helperReads).toBe(2);
      } finally {
        spy.mockRestore();
      }
      expect(fs.readFileSync(allocationPath).equals(baselineBytes)).toBe(true);
    }
  );

  test('v9 selected inventories read policy, wire, base record/journal and sealed-proof dependencies', () => {
    const observed = observeV9Inventory();
    let bindings;
    try { bindings = computeSourceContractBindings({ careEnabled: true, lengthEnabled: true, lengthPreferenceEnabled: true }); }
    finally { observed.restore(); }
    expect(bindings.contractVersion).toBe(9);
    for (const relative of v9Dependencies) {
      if (!(observed.counts.get(relative) > 0)) throw new Error(`v9 inventory did not hash ${relative}`);
    }
    expect(observed.counts.get('pilot-length-preference-policy.js')).toBeGreaterThanOrEqual(3);
    expect(observed.counts.get('pilot-length-preference-wire.js')).toBeGreaterThanOrEqual(3);
    expect(assertSourceContractBindings(bindings)).toMatchObject({ contractVersion: 9 });
  });

  test('selected v9 bridge relative requires resolve to inventoried regular JS/JSON files', () => {
    const selected = sourceContractInventory({ careEnabled: true, lengthEnabled: true,
      lengthPreferenceEnabled: true });
    const selectedPaths = new Set(Object.values(selected).flat().map(relative => path.resolve(
      path.join(durableAdmissionRoot, relative)
    )));
    const selectedV10 = sourceContractInventory({ careEnabled: true, lengthEnabled: true,
      lengthPreferenceEnabled: true, continuityEnabled: true, careContinuityEnabled: true });
    const selectedV10Paths = new Set(Object.values(selectedV10).flat().map(relative => path.resolve(
      path.join(durableAdmissionRoot, relative)
    )));
    const bootstrapWorkerPath = path.join(durableAdmissionRoot, 'pilot-component-bootstrap-worker.js');
    const bootstrapWorkerBytes = fs.readFileSync(bootstrapWorkerPath, 'utf8');
    const preferenceWorkerPath = path.join(durableAdmissionRoot, 'pilot-length-preference-worker.js');
    const comparisonWorkerPath = path.join(durableAdmissionRoot, 'pilot-component-bootstrap-worker-comparison.js');
    expect(bootstrapWorkerBytes).toContain("require('./pilot-length-preference-worker')");
    expect(selectedPaths.has(preferenceWorkerPath)).toBe(true);
    expect(bootstrapWorkerBytes).toContain("require('./pilot-component-bootstrap-worker-comparison')");
    expect(selectedPaths.has(comparisonWorkerPath)).toBe(true);
    for (const relativeRoot of v9DependencyRoots) {
      const sourcePath = path.join(durableAdmissionRoot, relativeRoot);
      const source = fs.readFileSync(sourcePath, 'utf8');
      checkRelativeRequires(relativeRoot, source, sourcePath, selectedPaths, selectedV10Paths, durableAdmissionRoot);
    }
  });

  test('checker negatives reject same-entry mutations, non-literal requires, and unproved conditionals', () => {
    const selected = sourceContractInventory({ careEnabled: true, lengthEnabled: true,
      lengthPreferenceEnabled: true });
    const selectedPaths = new Set(Object.values(selected).flat().map(relative => path.resolve(
      path.join(durableAdmissionRoot, relative)
    )));
    const selectedV10 = sourceContractInventory({ careEnabled: true, lengthEnabled: true,
      lengthPreferenceEnabled: true, continuityEnabled: true, careContinuityEnabled: true });
    const selectedV10Paths = new Set(Object.values(selectedV10).flat().map(relative => path.resolve(
      path.join(durableAdmissionRoot, relative)
    )));
    expect(runCheckerNegativeTests(selectedPaths, selectedV10Paths, durableAdmissionRoot)).toBe(true);
  });

  test('authority NOOP bridge calls the native read-only seam without importing process workers', () => {
    const bridgePath = path.join(durableAdmissionRoot, 'pilot-component-authority-preferences.js');
    const source = fs.readFileSync(bridgePath, 'utf8');
    const literalRequire = /\brequire\s*\(\s*(['"])(\.[^'"]+)\1\s*\)/g;
    const relatives = [...source.matchAll(literalRequire)].map(match => match[2]);
    expect(relatives).toContain('./pilot-file-length-preference');
    expect(relatives).not.toContain('./pilot-length-preference-worker');
    expect(relatives).not.toContain('./pilot-care-worker');
    expect(source).toMatch(/\bawait\s+require\(['"]\.\/pilot-file-length-preference['"]\)\.readOnlyNativeCheck\s*\(/);
  });

  test.each([
    ['pilot-length-preference-policy.js', ['projectionContractDigest', 'ledgerContractDigest', 'careContractDigest']],
    ['pilot-length-preference-wire.js', ['projectionContractDigest', 'ledgerContractDigest', 'careContractDigest']],
    ['pilot-component-authority-proof.js', ['careContractDigest']]
  ])('v9 dependency byte tampering invalidates every selected digest for %s', (relative, digestFields) => {
    const sourcePath = path.join(durableAdmissionRoot, relative);
    const sourceBytes = fs.readFileSync(sourcePath);
    const baseline = computeSourceContractBindings({ careEnabled: true, lengthEnabled: true, lengthPreferenceEnabled: true });
    const prior = enrollmentShape(baseline);
    const observed = observeV9Inventory(relative);
    try {
      const altered = computeSourceContractBindings({ careEnabled: true, lengthEnabled: true, lengthPreferenceEnabled: true });
      for (const field of digestFields) expect(altered[field]).not.toBe(baseline[field]);
      expect(observed.counts.get(relative)).toBeGreaterThan(0);
      expect(() => assertSourceContractBindings(prior)).toThrow(expect.objectContaining({ code: 'SOURCE_CONTRACT_MISMATCH' }));
    } finally { observed.restore(); }
    expect(fs.readFileSync(sourcePath)).toEqual(sourceBytes);
  });

  test.each([
    ['legacy v1 baseline', {}, 1],
    ['legacy v8 length care', { careEnabled: true, lengthEnabled: true }, 8]
  ])('%s base projection/ledger inventories bind preference policy and wire bytes', (label, options, contractVersion) => {
    for (const relative of ['pilot-length-preference-policy.js', 'pilot-length-preference-wire.js']) {
      const baseline = computeSourceContractBindings(options);
      const prior = enrollmentShape(baseline);
      const observed = observeV9Inventory(relative);
      try {
        const changed = computeSourceContractBindings(options);
        expect(changed.contractVersion).toBe(contractVersion);
        expect(changed.projectionContractDigest).not.toBe(baseline.projectionContractDigest);
        expect(changed.ledgerContractDigest).not.toBe(baseline.ledgerContractDigest);
        expect(observed.counts.get(relative)).toBeGreaterThan(0);
        expect(() => assertSourceContractBindings(prior)).toThrow(
          expect.objectContaining({ code: 'SOURCE_CONTRACT_MISMATCH' })
        );
      } finally { observed.restore(); }
    }
  });

  test('fresh isolated v9 journey runs without loading v10 care-continuity modules and without lock effects', async () => {
    const v10ModuleRel = [
      'pilot-care-continuity-contract.js',
      'pilot-care-continuity-authority.js',
      'pilot-care-continuity-lock.js',
      'pilot-care-continuity-preflight.js',
      'pilot-care-continuity-worker.js',
      'pilot-care-continuity-process-evidence.js',
      'pilot-control-comparison-binding.js',
      'pilot-component-comparison-proof.js',
      'pilot-control-comparison-record.js',
      'pilot-control-offline-comparison.js',
      'oracle-restoration-compare.js'
    ];

    const scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'v9-isolated-journey-'));
    const terrariumId = 'forest-v9-isolated';

    // Observe call-through filesystem operations on the real N/keeper-continuity/events.json.mutation-lock
    // and releasing-prefix paths
    const touchedForbiddenPaths = [];
    const origOpenSync = fs.openSync;
    const origWriteFileSync = fs.writeFileSync;
    const origMkdirSync = fs.mkdirSync;
    const origRenameSync = fs.renameSync;
    const originalRemovers = Object.fromEntries(['unlinkSync', 'rmdirSync', 'rmSync']
      .map(name => [name, fs[name]]));

    function checkForbidden(target) {
      if (typeof target !== 'string') return;
      const norm = path.normalize(target);
      if (norm.includes('keeper-continuity') &&
          (norm.includes('events.json.mutation-lock') || norm.split(path.sep).some(p => p.includes('.releasing-')))) {
        touchedForbiddenPaths.push(target);
      }
    }

    let fixture = null;
    let cold = null;
    const tripwireKeys = [];
    const tripwireLoads = [];

    try {
      await jest.isolateModulesAsync(async () => {
        // Install exact-path fail-on-load tripwires on all v10 care-continuity modules before fixture construction
        for (const rel of v10ModuleRel) {
          const absPath = path.resolve(durableAdmissionRoot, rel);
          tripwireKeys.push(absPath);
          jest.doMock(absPath, () => {
            tripwireLoads.push(rel);
            throw new Error(`V10_LOADER_TRIPWIRE:${rel}`);
          });
        }
        // Demonstrate every installed loader guard, then measure the real journey separately.
        for (const absPath of tripwireKeys) {
          expect(() => require(absPath)).toThrow(`V10_LOADER_TRIPWIRE:${path.basename(absPath)}`);
        }
        expect(tripwireLoads).toEqual(v10ModuleRel);
        tripwireLoads.length = 0;
        const { createEnrolledCareFixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-care-fixtures');
        const { readAuthenticatedProof } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');

      fs.openSync = function(...args) { checkForbidden(args[0]); return origOpenSync.apply(this, args); };
      fs.writeFileSync = function(...args) { checkForbidden(args[0]); return origWriteFileSync.apply(this, args); };
      fs.mkdirSync = function(...args) { checkForbidden(args[0]); return origMkdirSync.apply(this, args); };
      fs.renameSync = function(...args) { checkForbidden(args[0]); checkForbidden(args[1]); return origRenameSync.apply(this, args); };
      for (const [name, original] of Object.entries(originalRemovers)) {
        fs[name] = function(...args) { checkForbidden(args[0]); return original.apply(this, args); };
      }

      // Observer self-test: exercise patched fs operations on probe path before fixture construction
      const probeDir = path.join(scratchRoot, 'observer-probe', 'keeper-continuity', 'events.json.mutation-lock');
      origMkdirSync.call(fs, path.dirname(probeDir), { recursive: true });
      fs.mkdirSync(probeDir);
      fs.rmdirSync(probeDir);
      expect(touchedForbiddenPaths).toEqual([probeDir, probeDir]);
      touchedForbiddenPaths.length = 0;

      try {
        fixture = await createEnrolledCareFixture({
        scratchRoot,
        terrariumId,
        historyRows: 0,
        lengthEnabled: true,
        lengthPreferenceEnabled: true
      });

      const { authority, fileFixture, dbFixture, source, dbContext, fileContext, seedRef, enrollment } = fixture;
      const cohort = source.fileCohort;
      const contextEpoch = fileFixture.registry.contexts[terrariumId];
      const nativeSnapshot = () => ({
        weight: fs.readFileSync(fixture.ledgerPath),
        preference: fs.readFileSync(fixture.preferencePath),
        cursor: cohort.cursor()
      });

      // 1. Care append (status: NATIVE_COMMITTED)
      const op1 = '00000000-0000-4000-8000-00000000a001';
      const appendRes = await cohort.appendCare({
        workflow: 'weight_record', terrariumId, residentId: fileFixture.residentActive, recordId: null,
        body: { operation_id: op1, context_epoch: contextEpoch, source_value: '520', source_unit: 'g', measured_date: '2026-10-02' }
      });
      expect(appendRes.status).toBe('NATIVE_COMMITTED');

      // 2. Correction (status: NATIVE_COMMITTED)
      const op2 = '00000000-0000-4000-8000-00000000a002';
      const corrRes = await cohort.appendCare({
        workflow: 'weight_record', terrariumId, residentId: fileFixture.residentActive, recordId: op1,
        body: { operation_id: op2, context_epoch: contextEpoch, source_value: '525', source_unit: 'g', measured_date: '2026-10-02' }
      });
      expect(corrRes.status).toBe('NATIVE_COMMITTED');

      // 3. Weight replay (status: REPLAYED, replayed: true)
      const beforeReplay = nativeSnapshot();
      const replayRes = await cohort.appendCare({
        workflow: 'weight_record', terrariumId, residentId: fileFixture.residentActive, recordId: null,
        body: { operation_id: op1, context_epoch: contextEpoch, source_value: '520', source_unit: 'g', measured_date: '2026-10-02' }
      });
      expect(replayRes).toMatchObject({ status: 'REPLAYED', replayed: true });
      expect(nativeSnapshot()).toEqual(beforeReplay);

      // 4. Preference replace (status: NATIVE_COMMITTED)
      const op3 = '00000000-0000-4000-8000-00000000a003';
      const prefRes = await cohort.replaceLengthPreference({
        workflow: 'length_preference', operationId: op3, terrariumId, residentId: fileFixture.residentActive,
        body: { context_epoch: contextEpoch, unit: 'cm' }
      });
      expect(prefRes.status).toBe('NATIVE_COMMITTED');

      // 5. Preference exact replay (status: TOOLS_NOOP, replayed: true)
      const beforeNoop = nativeSnapshot();
      const noopRes = await cohort.replaceLengthPreference({
        workflow: 'length_preference', operationId: op3, terrariumId, residentId: fileFixture.residentActive,
        body: { context_epoch: contextEpoch, unit: 'cm' }
      });
      expect(noopRes).toMatchObject({ status: 'TOOLS_NOOP', replayed: true });
      expect(nativeSnapshot()).toEqual(beforeNoop);

      // 6. New same-unit ID (status: NATIVE_COMMITTED)
      const op4 = '00000000-0000-4000-8000-00000000a004';
      const newPrefRes = await cohort.replaceLengthPreference({
        workflow: 'length_preference', operationId: op4, terrariumId, residentId: fileFixture.residentActive,
        body: { context_epoch: contextEpoch, unit: 'cm' }
      });
      expect(newPrefRes.status).toBe('NATIVE_COMMITTED');

      // 7. Cut & bound-read admission
      const stageRoot = path.join(scratchRoot, 'staging');
      fs.mkdirSync(stageRoot, { recursive: true, mode: 0o700 });
      const candidate = await cohort.stageCareDelta({
        dbContext, fileContext, source, parentVerifiedCut: null, ownedStagingRoot: stageRoot, verifiedSeed: seedRef, authority
      });
      const verifiedCut = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-verify')
        .verifyComponentDelta({ candidate, parentVerifiedCut: null, stagingRoot: stageRoot });
      const committed = await cohort.commitCareHandoff({
        authority, enrollment, source, verifiedCut, stagingRoot: stageRoot, expectedHead: null
      });

      // Proof check via readAuthenticatedProof
      const proof = readAuthenticatedProof({ authority, expectedTerrariumId: terrariumId });
      expect(proof.signedEnrollment.payload.contractVersion).toBe(9);
      expect(proof.signedEnrollment.payload.careContinuityEnabled).toBeUndefined();

      // 8. Cold bootstrap with cold.close() cleanup
      cohort.close();
      dbFixture.close();
      authority.close();

      cold = await require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority').bootstrapCareComponent({
        authorityRoot: fixture.authorityRoot, trustedPin: fixture.trustedPin, expectedTerrariumId: terrariumId
      });
      expect(cold.authority.readHead().headSha256).toBe(committed.headSha256);
      const proofCold = readAuthenticatedProof({ authority: cold.authority, expectedTerrariumId: terrariumId });
      expect(proofCold.signedEnrollment.payload.contractVersion).toBe(9);
      expect(proofCold.signedEnrollment.payload.careContinuityEnabled).toBeUndefined();
      expect(proofCold.signedHead.payload.continuityCustodyDigest).toBeNull();
      expect(proofCold.signedHead.payload.careContinuityEnabled).toBeUndefined();

      const coldCursor = cold.source.fileCohort.cursor();
      const coldHead = cold.authority.readHead();
      const coldNativeBytes = [fixture.ledgerPath, fixture.preferencePath].map(file => fs.readFileSync(file));
      const bridged = await cold.source.fileCohort.bridgeCareCut({
        verifiedCut: cold.base, source: cold.source, dbContext: cold.dbContext,
        fileContext: cold.fileContext, seedData: cold.seedData, seedRef: cold.seedRef,
        controlRoot: path.join(scratchRoot, 'cold-bound-read'), parentControlView: null
      });
      expect(bridged.controlView.oracleSnapshot.isMaterialized).toBe(true);
      expect(cold.source.fileCohort.cursor()).toEqual(coldCursor);
      expect(cold.authority.readHead()).toEqual(coldHead);
      expect([fixture.ledgerPath, fixture.preferencePath].map(file => fs.readFileSync(file))).toEqual(coldNativeBytes);

      // Real absence check while fixture is alive before closure/cleanup
      const lockPath = path.join(scratchRoot, 'files', 'N', 'keeper-continuity', 'events.json.mutation-lock');
      expect(() => fs.lstatSync(lockPath)).toThrow(expect.objectContaining({ code: 'ENOENT' }));
      const keeperDir = path.join(scratchRoot, 'files', 'N', 'keeper-continuity');
      if (fs.existsSync(keeperDir)) {
        const releasing = fs.readdirSync(keeperDir).filter(f => f.includes('events.json.mutation-lock.releasing-'));
        expect(releasing).toEqual([]);
      }
      expect(touchedForbiddenPaths).toEqual([]);
      } finally {
        if (cold) cold.close();
        if (fixture) fixture.cleanup();
      }

      expect(touchedForbiddenPaths).toEqual([]);
      expect(tripwireLoads).toEqual([]);
      });
    } finally {
      fs.openSync = origOpenSync;
      fs.writeFileSync = origWriteFileSync;
      fs.mkdirSync = origMkdirSync;
      fs.renameSync = origRenameSync;
      for (const [name, original] of Object.entries(originalRemovers)) fs[name] = original;
      for (const key of tripwireKeys) jest.dontMock(key);
      if (cold) {
        try { cold.close(); } catch (_) {}
      }
      if (fixture) {
        try { fixture.cleanup(); } catch (_) {}
      }
      try { fs.rmSync(scratchRoot, { recursive: true, force: true }); } catch (_) {}
    }
  });

  test('executes actual v10 authority helper via public fixture operations, and verifies helper tampering behavior', async () => {
    const authHelper = require('../tools/blue-whale/bw-c20-durable-admission/pilot-care-continuity-authority');
    let helperCalled = 0;
    const origCreate = authHelper.createCareContinuityAuthorityForProtocol;
    authHelper.createCareContinuityAuthorityForProtocol = function(...args) {
      helperCalled++;
      return origCreate.apply(this, args);
    };

    const scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'v10-callthrough-'));
    const terrariumId = 'forest-v10-callthrough';

    let fileFixture = null;
    let dbFixture = null;
    let authority = null;

    try {
      const authorityRoot = path.join(scratchRoot, 'authority');
      const prov = provisionFixtureAuthority({ authorityRoot });
      authority = prov.authority;
      dbFixture = createPilotDbFixture({ scratchRoot: path.join(scratchRoot, 'db'), scale: 4, terrariumId });
      fileFixture = createPilotFileFixture({
        root: path.join(scratchRoot, 'files'),
        terrariumId,
        historyRows: 0,
        careEnabled: true,
        lengthEnabled: true,
        lengthPreferenceEnabled: true,
        continuityEnabled: true,
        careContinuityEnabled: true
      });
      const source = { dbLedger: dbFixture.ledger, fileCohort: fileFixture.cohort };
      const dbContext = mintPilotDbContext({ ledger: source.dbLedger, dbPath: dbFixture.dbPath, epoch: dbFixture.epoch, registry: dbFixture.registry });
      const fileContext = mintPilotFileContext({ cohort: source.fileCohort, roots: fileFixture.roots, journalRoot: fileFixture.journalRoot, incarnations: fileFixture.incarnations, registry: fileFixture.registry });

      const contextEpoch = fileFixture.registry.contexts[terrariumId];
      await generateInitialCareLedger({ roots: fileFixture.roots, terrariumId, residentId: fileFixture.residentActive, events: [{
        operation_id: '00000000-0000-4000-8000-00000000c001', context_epoch: contextEpoch, source_value: '512', source_unit: 'g', measured_date: '2026-10-01', note: 'v10'
      }] });
      await generateInitialLengthLedger({ roots: fileFixture.roots, terrariumId, residentId: fileFixture.residentActive, events: [{
        operation_id: '00000000-0000-4000-8000-00000000c002', context_epoch: contextEpoch, measurement_type: 'svl', measurement_label: null, source_value: '120', source_unit: 'mm', measured_date: '2026-10-01'
      }] });
      await generateInitialNativePreference({ roots: fileFixture.roots, terrariumId, residentId: fileFixture.residentActive, unit: 'mm' });

      const seedRoot = path.join(scratchRoot, 'seed');
      fs.mkdirSync(seedRoot, { mode: 0o700 });
      const { seedRef } = await fileFixture.cohort.captureCareSeed({ db: dbFixture.db, dbContext, fileContext, source, stagingRoot: seedRoot });
      await fileFixture.cohort.enrollCareSources({ authority, dbContext, fileContext, seedRef, source });

      expect(helperCalled).toBe(0);

      // Call-through execution of pilot-care-continuity-authority.js via public cohort operation
      const appendRes = await fileFixture.cohort.appendCare({
        workflow: 'weight_record', terrariumId, residentId: fileFixture.residentActive, recordId: null,
        body: { operation_id: '00000000-0000-4000-8000-00000000c003', context_epoch: contextEpoch, source_value: '530', source_unit: 'g', measured_date: '2026-10-02' }
      });
      expect(appendRes.status).toBe('NATIVE_COMMITTED');
      expect(helperCalled).toBeGreaterThanOrEqual(1);
    } finally {
      authHelper.createCareContinuityAuthorityForProtocol = origCreate;
      if (fileFixture?.cohort) {
        try { fileFixture.cohort.close(); } catch (_) {}
      }
      if (dbFixture) {
        try { dbFixture.close(); } catch (_) {}
      }
      if (authority) {
        try { authority.close(); } catch (_) {}
      }
      try { fs.rmSync(scratchRoot, { recursive: true, force: true }); } catch (_) {}
    }

    // Tamper the actually invoked helper through readSourceBytes
    const v10Options = {
      careEnabled: true,
      lengthEnabled: true,
      lengthPreferenceEnabled: true,
      continuityEnabled: true,
      careContinuityEnabled: true
    };
    const v9Options = {
      careEnabled: true,
      lengthEnabled: true,
      lengthPreferenceEnabled: true
    };

    const helperRelative = 'pilot-care-continuity-authority.js';
    const baselineV10 = computeSourceContractBindings(v10Options);
    expect(baselineV10.contractVersion).toBe(10);
    expect(baselineV10.careContractDigest).toBeDefined();
    expect(baselineV10.continuityContractDigest).toBeDefined();
    expect(assertSourceContractBindings(baselineV10)).toMatchObject({ contractVersion: 10 });

    let v10HelperReads = 0;
    const testIoV10 = {
      readSourceBytes: (rel, abs) => {
        const bytes = fs.readFileSync(abs);
        if (rel === helperRelative) {
          v10HelperReads++;
          return Buffer.concat([bytes, Buffer.from('\n// Tampered invoked helper\n', 'utf8')]);
        }
        return bytes;
      }
    };

    const alteredV10 = computeSourceContractBindings(v10Options, testIoV10);
    expect(v10HelperReads).toBeGreaterThanOrEqual(1);
    expect(alteredV10.careContractDigest).not.toBe(baselineV10.careContractDigest);
    expect(alteredV10.continuityContractDigest).not.toBe(baselineV10.continuityContractDigest);

    // Old binding refusal under tampered helper
    expect(() => assertSourceContractBindings(baselineV10, testIoV10)).toThrow(
      expect.objectContaining({ code: 'SOURCE_CONTRACT_MISMATCH' })
    );

    // Verify v9 computeSourceContractBindings does not read the helper
    let v9HelperReads = 0;
    const testIoV9 = {
      readSourceBytes: (rel, abs) => {
        if (rel === helperRelative) v9HelperReads++;
        return fs.readFileSync(abs);
      }
    };
    const baselineV9 = computeSourceContractBindings(v9Options, testIoV9);
    expect(baselineV9.contractVersion).toBe(9);
    expect(v9HelperReads).toBe(0);
  });
});
