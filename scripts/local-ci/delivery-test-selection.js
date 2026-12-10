'use strict';

const MAX_SELECTED_TEST_FILES = 123;
const NODE_TEST = /^tests\/[A-Za-z0-9_./-]+\.test\.js$/;
const SAFE_PATH = /^[A-Za-z0-9_./-]+$/;

function selectionError(code) { return Object.assign(new Error(code), { code }); }

const IMPACT_TEST_FAMILIES = Object.freeze([
  Object.freeze({ id: 'ready-diagnostics', exact: Object.freeze([
    'scripts/local-ci/delivery-preflight-profile.js', 'scripts/local-ci/delivery-ready-profile.js',
    'scripts/local-ci/delivery-preflight.js', 'scripts/local-ci/delivery-ready.js', 'scripts/local-ci/node-tests.js',
    'scripts/local-ci/diagnostic-report.js', 'scripts/local-ci/failure-summary.js',
    'scripts/local-ci/diagnostic-evidence.js', 'scripts/local-ci/test-source-lint.js',
    'scripts/local-ci/test-source-lint-fixture-edges.js',
    'scripts/local-ci/test-source-lint-config.js',
    'scripts/local-ci/delivery-test-selection.js'
  ]), tests: Object.freeze([
    'tests/delivery-ready.test.js', 'tests/delivery-preflight.test.js', 'tests/delivery-public-readiness.test.js',
    'tests/local-ci-browser-node-inventory.test.js', 'tests/delivery-diagnostic-finalization.test.js',
    'tests/delivery-diagnostic-evidence.test.js', 'tests/delivery-diagnostic-ownership.test.js',
    'tests/node-tests-wrapper.test.js', 'tests/local-ci-test-source-lint.test.js',
    'tests/local-ci-delivery-test-selection.test.js', 'tests/local-ci-preflight.test.js',
    'tests/local-ci-native-phase-measurements.test.js', 'tests/source-ownership.test.js'
  ]) }),
  Object.freeze({ id: 'local-ci-resources', exact: Object.freeze([
    'scripts/local-ci/resource-readiness.js', 'scripts/local-ci/candidate-snapshot.js',
    'scripts/local-ci/scratch-env.js', 'scripts/local-ci/lane-runner.js',
    'scripts/local-ci/snapshot-process.js', 'scripts/local-ci/snapshot-runner.js',
    'scripts/local-ci/preflight.js', 'scripts/local-ci/full-gate.js'
  ]), tests: Object.freeze([
    'tests/local-ci-resource-readiness.test.js', 'tests/local-ci-resource-node-boundary.test.js',
    'tests/local-ci-resource-admission.test.js', 'tests/local-ci-lane-runner.test.js',
    'tests/local-ci-preflight.test.js', 'tests/local-ci-native-phase-measurements.test.js',
    'tests/local-ci-cli.test.js', 'tests/source-ownership.test.js'
  ]) }),
  Object.freeze({ id: 'ae02-admission', prefixes: Object.freeze([
    'scripts/local-ci/ae02/', 'tests/helpers/local-ci-ae02-'
  ]), tests: Object.freeze([
    'tests/local-ci-ae02-state.test.js', 'tests/local-ci-ae02-probe.test.js',
    'tests/local-ci-ae02-transport.test.js', 'tests/local-ci-ae02-cli.test.js',
    'tests/local-ci-resource-admission.test.js', 'tests/source-ownership.test.js'
  ]) }),
  Object.freeze({ id: 'ae03-pilot', prefixes: Object.freeze([
    'scripts/local-ci/ae03/', 'tests/helpers/local-ci-ae03-'
  ]), tests: Object.freeze([
    'tests/local-ci-ae03-handoff.test.js', 'tests/local-ci-ae03-live-base.test.js', 'tests/local-ci-ae03-runner.test.js',
    'tests/local-ci-ae03-supervise.test.js', 'tests/local-ci-ae03-native-evidence.test.js',
    'tests/local-ci-resource-admission.test.js', 'tests/local-ci-full-gate.test.js',
    'tests/local-ci-delivery-test-selection.test.js', 'tests/source-ownership.test.js'
  ]) }),
  Object.freeze({ id: 'source-operations', prefixes: Object.freeze(['scripts/delivery/source-']), exact: Object.freeze([
    'scripts/delivery/readonly-remote.js', 'scripts/delivery/cli-process.js', 'scripts/delivery/cli-worker.js',
    'scripts/delivery/delivery-hook-entry.js'
  ]), tests: Object.freeze([
    'tests/delivery-source.test.js', 'tests/delivery-source-command.test.js', 'tests/delivery-source-journal.test.js',
    'tests/delivery-source-lifecycle.test.js', 'tests/delivery-source-hook.test.js',
    'tests/delivery-source-push-locator.test.js',
    'tests/delivery-source-hook-native.test.js', 'tests/delivery-source-supervision-evidence.test.js',
    'tests/delivery-source-reconcile.test.js', 'tests/delivery-source-handoff.test.js',
    'tests/delivery-source-tools.test.js', 'tests/delivery-source-ff-admission.test.js',
    'tests/delivery-source-push-recovery-crash.test.js', 'tests/delivery-source-push-recovery-codec.test.js',
    'tests/delivery-source-push-recovery-public-native.test.js', 'tests/delivery-source-push-recovery-native.test.js',
    'tests/delivery-source-push-recovery-cli.test.js', 'tests/delivery-source-push-recovery-journal.test.js',
    'tests/delivery-source-push-recovery-store.test.js', 'tests/delivery-source-push-recovery-operations.test.js',
    'tests/delivery-source-push-recovery-policy.test.js', 'tests/delivery-source-push-recovery-proof.test.js',
    'tests/delivery-source-push-recovery-review.test.js', 'tests/delivery-cli-local-review.test.js',
    'tests/delivery-public-pipeline.test.js', 'tests/delivery-readonly-entrypoint.test.js',
    'tests/delivery-supervisor-integration.test.js', 'tests/delivery-supervision.test.js',
    'tests/source-push-recovery-native-observation.test.js', 'tests/source-ownership.test.js',
    'tests/delivery-source-inventory.test.js'
  ]) }),
  Object.freeze({ id: 'supervision-retention', exact: Object.freeze([
    'scripts/delivery/source-supervision-admission.js', 'scripts/delivery/source-supervision-retirement.js',
    'scripts/delivery/source-supervision-retirement-view.js', 'tests/helpers/source-supervision-retirement-fixture.js',
    'tests/helpers/source-supervision-admission-race.js'
  ]), tests: Object.freeze([
    'tests/delivery-source-supervision-admission.test.js', 'tests/delivery-source-supervision-retirement.test.js',
    'tests/delivery-cli-process.test.js', 'tests/delivery-source-push-locator.test.js',
    'tests/delivery-supervisor-integration.test.js'
  ]) }),
  Object.freeze({ id: 'source-capacity-contract', exact: Object.freeze([
    'scripts/delivery/source-capacity-policy.js', 'scripts/delivery/source-capacity-status-projection.js'
  ]), tests: Object.freeze([
    'tests/delivery-source-capacity-projection.test.js', 'tests/delivery-source-journal.test.js',
    'tests/delivery-cli-process.test.js', 'tests/delivery-source-supervision-retirement.test.js'
  ]) }),
  Object.freeze({ id: 'source-native-directory-lock', exact: Object.freeze(['scripts/delivery/source-native-directory-lock.js']),
    tests: Object.freeze(['tests/delivery-source-history-adoption.test.js', 'tests/delivery-source-history-control.test.js',
      'tests/delivery-source-supervision-evidence.test.js']) }),
  Object.freeze({ id: 'source-history-retention', prefixes: Object.freeze([
    'scripts/delivery/source-history-', 'tests/helpers/source-history-'
  ]), exact: Object.freeze([
    'tests/helpers/source-retention-test-repository.js', 'tests/helpers/source-supervision-legacy-retirement-fixture.js'
  ]), tests: Object.freeze([
    'tests/delivery-source-history-policy.test.js', 'tests/delivery-source-history-control.test.js',
    'tests/delivery-source-history-bundle.test.js', 'tests/delivery-source-history-coordinator.test.js',
    'tests/delivery-source-history-native-fixture.test.js', 'tests/delivery-source-history-integration.test.js',
    'tests/delivery-source-supervision-retirement.test.js', 'tests/delivery-admin-lineage.test.js',
    'tests/delivery-release-reservation-v2-lineage.test.js', 'tests/delivery-project-closeout-v2-qualification.test.js'
  ]) }),
  Object.freeze({ id: 'process-supervision', exact: Object.freeze([
    'scripts/local-ci/delivery-supervision.js', 'tests/helpers/native-proc-stat-fixture.js'
  ]), tests: Object.freeze([
    'tests/delivery-admin-snapshot.test.js', 'tests/delivery-cli-process.test.js',
    'tests/delivery-source-hook-native.test.js', 'tests/delivery-source-supervision-evidence.test.js',
    'tests/delivery-source-push-recovery-proof.test.js',
    'tests/delivery-supervision.test.js', 'tests/delivery-supervisor-integration.test.js',
    'tests/local-ci-full-gate.test.js', 'tests/local-ci-pre-push.test.js',
    'tests/local-ci-receipt-review-regressions.test.js', 'tests/source-ownership.test.js'
  ]) }),
  Object.freeze({ id: 'source-recovery-fixtures', prefixes: Object.freeze([
    'tests/helpers/source-push-recovery-'
  ]), tests: Object.freeze([
    'tests/delivery-source-push-recovery-crash.test.js',
    'tests/delivery-source-push-recovery-public-native.test.js', 'tests/delivery-source-push-recovery-native.test.js',
    'tests/delivery-source-push-recovery-cli.test.js', 'tests/delivery-source-push-recovery-journal.test.js',
    'tests/delivery-source-push-recovery-store.test.js', 'tests/delivery-source-push-recovery-operations.test.js',
    'tests/delivery-source-push-recovery-policy.test.js', 'tests/delivery-source-push-recovery-proof.test.js',
    'tests/delivery-source-push-recovery-review.test.js', 'tests/source-push-recovery-native-observation.test.js'
  ]) }),
  Object.freeze({ id: 'delivery-wait-helper', exact: Object.freeze(['tests/helpers/delivery-waits.js']), tests: Object.freeze([
    'tests/delivery-source-push-recovery-public-native.test.js', 'tests/delivery-source-push-recovery-native.test.js',
    'tests/delivery-source-push-recovery-proof.test.js', 'tests/delivery-source-supervision-evidence.test.js',
    'tests/delivery-project-closeout-v2-acceptance.test.js', 'tests/delivery-supervisor-integration.test.js',
    'tests/delivery-supervision.test.js', 'tests/source-push-recovery-native-observation.test.js'
  ]) }),
  Object.freeze({ id: 'readonly-native-guard-helper', exact: Object.freeze([
    'tests/helpers/delivery-readonly-native-guards.js'
  ]), tests: Object.freeze([
    'tests/delivery-readonly-entrypoint.test.js'
  ]) }),
  Object.freeze({ id: 'delivery-cli', exact: Object.freeze([
    'scripts/delivery/cli.js', 'scripts/delivery/cli-args.js', 'scripts/delivery/cli-results.js'
  ]), tests: Object.freeze([
    'tests/delivery-cli.test.js', 'tests/delivery-cli-process.test.js', 'tests/delivery-public-readiness.test.js',
    'tests/delivery-public-pipeline.test.js', 'tests/delivery-public-noop.test.js',
    'tests/delivery-lifecycle-args.test.js', 'tests/delivery-lifecycle-dispatch.test.js',
    'tests/delivery-lifecycle-results.test.js'
  ]) }),
  Object.freeze({ id: 'admin-anchor', exact: Object.freeze([
    'scripts/delivery/admin-anchor.js', 'scripts/delivery/admin-store.js', 'scripts/delivery/admin-store-private.js',
    'scripts/delivery/admin-acceptance-private.js'
  ]), tests: Object.freeze([
    'tests/delivery-admin-anchor.test.js', 'tests/delivery-admin-source.test.js', 'tests/delivery-cli.test.js',
    'tests/delivery-project-closeout-v2-qualification.test.js'
  ]) }),
  Object.freeze({ id: 'project-closeout', prefixes: Object.freeze([
    'scripts/delivery/project-closeout-', 'tests/helpers/delivery-project-closeout-'
  ]), exact: Object.freeze([
    'scripts/delivery/admin-change-policy.js', 'scripts/delivery/admin-store.js',
    'scripts/delivery/source-acceptance.js', 'scripts/local-ci/admin-profile.js',
    'scripts/local-ci/candidate-snapshot.js', 'scripts/local-ci/snapshot-process.js',
    'scripts/local-ci/snapshot-runner.js'
  ]), tests: Object.freeze([
    'tests/delivery-project-closeout-v2-policy.test.js', 'tests/delivery-project-closeout-v2-profile.test.js',
    'tests/delivery-project-closeout-v2-qualification.test.js', 'tests/delivery-project-closeout-v2-acceptance.test.js',
    'tests/delivery-project-closeout-v2-native.test.js', 'tests/delivery-project-closeout-v2-native-failure.test.js'
  ]) }),
  Object.freeze({ id: 'source-inventory', exact: Object.freeze([
    'lib/source-ownership.js', 'scripts/delivery/project-closeout-dependencies.js',
    'scripts/local-ci/node-coverage-inventory.js', 'scripts/local-ci/command-manifest.js',
    'scripts/local-ci/candidate-inputs.js', 'scripts/local-ci/process-runner.js'
  ]), tests: Object.freeze([
    'tests/source-ownership.test.js', 'tests/delivery-source-inventory.test.js',
    'tests/blue-whale-bw-c20-keeper-source-bindings.test.js',
    'tests/blue-whale-bw-c20-pilot-care-executable-closure.test.js',
    'tests/blue-whale-bw-c20-pilot-allocation-inventory.test.js',
    'tests/delivery-project-closeout-v2-qualification.test.js'
  ]) }),
  Object.freeze({ id: 'test-hygiene', exact: Object.freeze([
    'scripts/check-test-hygiene.js'
  ]), prefixes: Object.freeze(['scripts/test-hygiene/']), tests: Object.freeze([
    'tests/gandalf-test-hygiene.test.js', 'tests/gandalf-hygiene-diff.test.js'
  ]) }),
  Object.freeze({ id: 'local-ci-parity', exact: Object.freeze(['scripts/check-local-ci-parity.js',
    'scripts/local-ci/public-pr-workflow-guard.js']), tests: Object.freeze([
    'tests/check-local-ci-parity.test.js'
  ]) }),
  Object.freeze({ id: 'delivery-test-selection', exact: Object.freeze(['scripts/local-ci/delivery-test-selection.js']), tests: Object.freeze([
    'tests/local-ci-delivery-test-selection.test.js', 'tests/delivery-ready.test.js'
  ]) }),
  Object.freeze({ id: 'flake-inventory', exact: Object.freeze(['scripts/detect-flaky-tests.js']), tests: Object.freeze([
    'tests/detect-flaky-tests.test.js', 'tests/gandalf-flake-diagnostics.test.js',
    'tests/local-ci-browser-node-inventory.test.js'
  ]) }),
  Object.freeze({ id: 'gate-recurrence', exact: Object.freeze([
    'scripts/local-ci/gate-recurrence.js', 'scripts/local-ci/gate-recurrence-view.js',
    'scripts/local-ci/recurrence-jest.js', 'scripts/local-ci/gate-evidence.js',
    'scripts/local-ci/gate-status.js', 'scripts/local-ci/full-gate.js',
    'scripts/local-ci/node-tests.js', 'scripts/delivery/cli-results.js'
  ]), tests: Object.freeze([
    'tests/local-ci-gate-recurrence.test.js', 'tests/local-ci-gate-recurrence-view.test.js',
    'tests/local-ci-gate-recurrence-integration.test.js', 'tests/local-ci-recurrence-jest.test.js',
    'tests/local-ci-gate-evidence.test.js', 'tests/local-ci-resource-node-boundary.test.js'
  ]) }),
  Object.freeze({ id: 'static-writer-catalog', exact: Object.freeze([
    'tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-data.js'
  ]), tests: Object.freeze([
    'tests/blue-whale-bw-c20-pilot-writer-dispositions.test.js',
    'tests/blue-whale-bw-c20-keeper-source-bindings.test.js',
    'tests/blue-whale-bw-c20-pilot-allocation-inventory.test.js'
  ]) }),
  Object.freeze({ id: 'visual-reporter', exact: Object.freeze(['tests/visual-comparison-reporter.js']), tests: Object.freeze([
    'tests/visual-comparison-inventory.test.js', 'tests/visual-comparison-runtime.test.js'
  ]) })
]);

function safeChangedPath(file) {
  return typeof file === 'string' && file.length > 0 && file.length <= 512 && !pathIsAbsolute(file) &&
    !file.includes('\\') && SAFE_PATH.test(file) &&
    file.split('/').every(part => part && part !== '.' && part !== '..' && part !== '.git');
}

function pathIsAbsolute(file) {
  return file.startsWith('/') || /^[A-Za-z]:[\\/]/.test(file);
}

function parseNameStatusDiff(raw) {
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > 16 * 1024 * 1024 || raw && !raw.endsWith('\0')) {
    throw selectionError('READY_CHANGED_PATH_INVALID');
  }
  if (!raw) return [];
  const tokens = raw.split('\0');
  tokens.pop();
  const records = [];
  for (let index = 0; index < tokens.length;) {
    const status = tokens[index++];
    let paths;
    if (/^(?:A|D|M|T)$/.test(status)) paths = [tokens[index++]];
    else if (/^R(?:[0-9]{1,3})$/.test(status)) paths = [tokens[index++], tokens[index++]];
    else throw selectionError('READY_CHANGED_PATH_INVALID');
    if (paths.length !== (status.startsWith('R') ? 2 : 1) || paths.some(file => !safeChangedPath(file))) {
      throw selectionError('READY_CHANGED_PATH_INVALID');
    }
    const deleted = status === 'D';
    records.push(Object.freeze({ status, paths: Object.freeze(paths),
      candidatePaths: Object.freeze(deleted ? [] : [paths[paths.length - 1]]) }));
  }
  if (records.length > 20000) throw selectionError('READY_CHANGED_PATH_LIMIT');
  return records;
}

function familyMatches(family, file) {
  return family.exact?.includes(file) || family.prefixes?.some(prefix => file.startsWith(prefix)) || false;
}

function selectDependentTests(records) {
  const tests = new Set();
  const matchedPaths = new Set();
  const unsupportedPaths = new Set();
  const deletedTests = new Set();
  const renamedTests = new Map();
  const paths = [...new Set(records.flatMap(record => record.paths))].sort();
  for (const record of records) {
    for (const file of record.candidatePaths) if (NODE_TEST.test(file)) tests.add(file);
    if (record.status === 'D' && NODE_TEST.test(record.paths[0])) deletedTests.add(record.paths[0]);
    if (record.status.startsWith('R') && NODE_TEST.test(record.paths[0])) {
      if (NODE_TEST.test(record.paths[1])) {
        renamedTests.set(record.paths[0], record.paths[1]);
        deletedTests.add(record.paths[0]);
      }
      else deletedTests.add(record.paths[0]);
    }
  }
  for (const file of paths) {
    const families = IMPACT_TEST_FAMILIES.filter(family => familyMatches(family, file));
    if (families.length) {
      matchedPaths.add(file);
      for (const family of families) for (const test of family.tests) tests.add(test);
      continue;
    }
    if (NODE_TEST.test(file)) {
      if (!deletedTests.has(file)) matchedPaths.add(file);
      continue;
    }
    if (/^(?:scripts\/(?:local-ci|delivery|test-hygiene)\/|scripts\/(?:detect-flaky-tests|check-test-hygiene|local-ci)\.js$|tests\/(?:delivery|local-ci)-)/.test(file)) {
      unsupportedPaths.add(file);
    }
  }
  const surviving = new Set();
  for (const file of tests) {
    if (deletedTests.has(file)) {
      const replacement = renamedTests.get(file);
      if (replacement) surviving.add(replacement);
      else unsupportedPaths.add(file);
    } else surviving.add(file);
  }
  for (const file of deletedTests) if (!renamedTests.has(file)) unsupportedPaths.add(file);
  return { tests: [...surviving].sort(), changedPaths: paths, unsupportedPaths: [...unsupportedPaths].sort(),
    matchedPaths: [...matchedPaths].sort() };
}

module.exports = { IMPACT_TEST_FAMILIES, MAX_SELECTED_TEST_FILES, NODE_TEST, safeChangedPath,
  parseNameStatusDiff, selectDependentTests };
