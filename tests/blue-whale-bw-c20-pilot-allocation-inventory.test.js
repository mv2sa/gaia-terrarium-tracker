'use strict';

const fs = require('fs');
const path = require('path');
const { canonicalJson } = require('../tools/blue-whale/bw-c20-durable-admission/db-projection');
const { sha256Hex } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-cut');
const {
  computeSourceContractBindings, assertSourceContractBindings, sourceContractInventory
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-contract');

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
  'pilot-care-preference-owner-phase.js'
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
    const bootstrapWorkerPath = path.join(durableAdmissionRoot, 'pilot-component-bootstrap-worker.js');
    const bootstrapWorkerBytes = fs.readFileSync(bootstrapWorkerPath, 'utf8');
    const preferenceWorkerPath = path.join(durableAdmissionRoot, 'pilot-length-preference-worker.js');
    const comparisonWorkerPath = path.join(durableAdmissionRoot, 'pilot-component-bootstrap-worker-comparison.js');
    expect(bootstrapWorkerBytes).toContain("require('./pilot-length-preference-worker')");
    expect(selectedPaths.has(preferenceWorkerPath)).toBe(true);
    expect(bootstrapWorkerBytes).toContain("require('./pilot-component-bootstrap-worker-comparison')");
    expect(selectedPaths.has(comparisonWorkerPath)).toBe(true);
    const requirePattern = /\brequire\s*\(\s*(['"])(\.[^'"]+)\1\s*\)/g;
    const anyRequirePattern = /\brequire\s*\(([^)]*)\)/g;
    for (const relativeRoot of v9DependencyRoots) {
      const sourcePath = path.join(durableAdmissionRoot, relativeRoot);
      const source = fs.readFileSync(sourcePath, 'utf8');
      let dynamic;
      while ((dynamic = anyRequirePattern.exec(source))) {
        const argument = dynamic[1].trim();
        const isLiteral = /^(['"])\.[^'"]+\1$/.test(argument);
        if (!isLiteral && /(['"`])\.\.?\//.test(argument)) {
          throw new Error(`${relativeRoot} has an unreviewed dynamic relative require ${argument}`);
        }
      }
      let match;
      while ((match = requirePattern.exec(source))) {
        const requested = path.resolve(path.dirname(sourcePath), match[2]);
        const candidates = path.extname(requested) ? [requested] : [
          `${requested}.js`, `${requested}.json`, path.join(requested, 'index.js'), path.join(requested, 'index.json')
        ];
        const target = candidates.find(candidate => {
          try {
            const stat = fs.lstatSync(candidate);
            return stat.isFile() && !stat.isSymbolicLink();
          } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
        });
        expect(target).toBeDefined();
        if (!selectedPaths.has(target)) throw new Error(
          `${relativeRoot} requires unpinned ${path.relative(durableAdmissionRoot, target)}`
        );
      }
    }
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
});
