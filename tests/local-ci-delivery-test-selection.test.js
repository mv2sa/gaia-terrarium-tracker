'use strict';

const { parseNameStatusDiff, selectDependentTests } = require('../scripts/local-ci/delivery-test-selection');
const { selectProfile } = require('../scripts/local-ci/delivery-ready-profile');
const { PREFLIGHT_TEST_FILES } = require('../scripts/local-ci/delivery-preflight-profile');

const candidate = { fingerprint: 'a'.repeat(64), candidateTree: 'b'.repeat(40), comparisonBase: 'c'.repeat(40) };
const delta = (...records) => records.flatMap(([status, ...paths]) => [status, ...paths, '']).join('\0');
const PROCESS_SUPERVISION_OWNERS = Object.freeze([
  'tests/delivery-supervision.test.js',
  'tests/local-ci-receipt-review-regressions.test.js',
  'tests/delivery-admin-snapshot.test.js',
  'tests/delivery-cli-process.test.js',
  'tests/delivery-source-supervision-evidence.test.js',
  'tests/delivery-supervisor-integration.test.js',
  'tests/delivery-source-hook-native.test.js',
  'tests/delivery-source-push-recovery-proof.test.js',
  'tests/local-ci-pre-push.test.js',
  'tests/local-ci-full-gate.test.js',
  'tests/source-ownership.test.js'
].sort());

describe('bounded dependency-sensitive delivery test selection', () => {
  test('public PR workflow guard selects its parity test', () => {
    const selected = selectDependentTests(parseNameStatusDiff(delta(['M', 'scripts/local-ci/public-pr-workflow-guard.js'])));
    expect(selected.tests).toEqual(['tests/check-local-ci-parity.test.js']);
    expect(selected.unsupportedPaths).toEqual([]);
  });
  test('production-only source operation changes select the independent owner and public/native recovery subset', () => {
    const records = parseNameStatusDiff(delta(['M', 'scripts/delivery/source-operations.js']));
    const selected = selectDependentTests(records);
    expect(selected.tests).toEqual([
      'tests/delivery-source.test.js',
      'tests/delivery-source-command.test.js',
      'tests/delivery-source-journal.test.js',
      'tests/delivery-source-lifecycle.test.js',
      'tests/delivery-source-hook.test.js',
      'tests/delivery-source-hook-native.test.js',
      'tests/delivery-source-push-locator.test.js',
      'tests/delivery-source-supervision-evidence.test.js',
      'tests/delivery-source-reconcile.test.js',
      'tests/delivery-source-handoff.test.js',
      'tests/delivery-source-tools.test.js',
      'tests/delivery-source-ff-admission.test.js',
      'tests/delivery-source-push-recovery-crash.test.js',
      'tests/delivery-source-push-recovery-codec.test.js',
      'tests/delivery-source-push-recovery-public-native.test.js',
      'tests/delivery-source-push-recovery-native.test.js',
      'tests/delivery-source-push-recovery-cli.test.js',
      'tests/delivery-source-push-recovery-journal.test.js',
      'tests/delivery-source-push-recovery-store.test.js',
      'tests/delivery-source-push-recovery-operations.test.js',
      'tests/delivery-source-push-recovery-policy.test.js',
      'tests/delivery-source-push-recovery-proof.test.js',
      'tests/delivery-source-push-recovery-review.test.js',
      'tests/delivery-cli-local-review.test.js',
      'tests/delivery-public-pipeline.test.js',
      'tests/delivery-readonly-entrypoint.test.js',
      'tests/delivery-supervisor-integration.test.js',
      'tests/delivery-supervision.test.js',
      'tests/source-push-recovery-native-observation.test.js',
      'tests/source-ownership.test.js',
      'tests/delivery-source-inventory.test.js'
    ].sort());
    expect(selected.unsupportedPaths).toEqual([]);

    const profile = selectProfile({ cwd: '/repo', candidate,
      gitImpl: (_cwd, args) => {
        expect(args.slice(0, 3)).toEqual(['diff', '--name-status', '-z']);
        return delta(['M', 'scripts/delivery/source-operations.js']);
      } });
    expect(profile.impactAssessed).toBe(true);
    expect(profile.selectedTestFiles).toEqual([...new Set([...PREFLIGHT_TEST_FILES, ...selected.tests])].sort());
    expect(profile.selectedCommandIds).toEqual(expect.arrayContaining([
      'delivery-ready-test-source-lint', 'delivery-ready-node'
    ]));
    const lint = profile.trustedCommands.find(command => command.id === 'delivery-ready-test-source-lint');
    const node = profile.trustedCommands.find(command => command.id === 'delivery-ready-node');
    expect(lint.stage).toBe('lint');
    expect(node.stage).toBe('node');
    expect(lint.run.args[2]).toBe(JSON.stringify(profile.selectedTestFiles));
  });

  test('helper-only closeout mirror changes select unchanged v2 qualification owners', () => {
    const profile = selectProfile({ cwd: '/repo', candidate,
      gitImpl: () => delta(['M', 'tests/helpers/delivery-project-closeout-qualification-source.js']) });
    expect(profile.impactAssessed).toBe(true);
    expect(profile.selectedTestFiles).toEqual([...new Set([...PREFLIGHT_TEST_FILES,
      'tests/delivery-project-closeout-v2-policy.test.js', 'tests/delivery-project-closeout-v2-profile.test.js',
      'tests/delivery-project-closeout-v2-qualification.test.js', 'tests/delivery-project-closeout-v2-acceptance.test.js',
      'tests/delivery-project-closeout-v2-native.test.js', 'tests/delivery-project-closeout-v2-native-failure.test.js'])].sort());
  });

  test('retention fixture changes select coupled history and negative authority regressions', () => {
    const records = parseNameStatusDiff(delta(['M', 'tests/helpers/source-history-native-fixture.js']));
    const selected = selectDependentTests(records);
    expect(selected.tests).toEqual(expect.arrayContaining([
      'tests/delivery-source-history-integration.test.js', 'tests/delivery-source-history-coordinator.test.js',
      'tests/delivery-release-reservation-v2-lineage.test.js', 'tests/delivery-project-closeout-v2-qualification.test.js'
    ]));
    expect(selected.unsupportedPaths).toEqual([]);
  });

  test('the native directory lock selects adoption, initialization and first-publication owners in addition to source operations', () => {
    const select = file => selectDependentTests(parseNameStatusDiff(delta(['M', file])));
    const generic = select('scripts/delivery/source-operations.js');
    const lock = 'scripts/delivery/source-native-directory-lock.js';
    const owners = ['tests/delivery-source-history-adoption.test.js', 'tests/delivery-source-history-control.test.js',
      'tests/delivery-source-supervision-evidence.test.js'];
    expect(select(lock)).toEqual({ tests: [...new Set([...generic.tests, ...owners])].sort(),
      changedPaths: [lock], matchedPaths: [lock], unsupportedPaths: [] });
  });

  test('helper-only recovery fixture changes select unchanged public/native recovery owners', () => {
    const helper = 'tests/helpers/source-push-recovery-transition-fixture.js';
    const expected = [
      'tests/delivery-source-push-recovery-crash.test.js',
      'tests/delivery-source-push-recovery-public-native.test.js', 'tests/delivery-source-push-recovery-native.test.js',
      'tests/delivery-source-push-recovery-cli.test.js', 'tests/delivery-source-push-recovery-journal.test.js',
      'tests/delivery-source-push-recovery-store.test.js', 'tests/delivery-source-push-recovery-operations.test.js',
      'tests/delivery-source-push-recovery-policy.test.js', 'tests/delivery-source-push-recovery-proof.test.js',
      'tests/delivery-source-push-recovery-review.test.js', 'tests/source-push-recovery-native-observation.test.js'
    ].sort();
    const selected = selectDependentTests(parseNameStatusDiff(delta(['M', helper])));
    expect(selected.tests).toEqual(expected);
    expect(selected.tests).not.toContain(helper);
    expect(selected.unsupportedPaths).toEqual([]);
    expect(() => expect(selected.tests.filter(file => file !== 'tests/delivery-source-push-recovery-review.test.js'))
      .toEqual(expected)).toThrow();
  });

  test('shared delivery wait helper selects every unchanged process owner', () => {
    const selected = selectDependentTests(parseNameStatusDiff(delta(['M', 'tests/helpers/delivery-waits.js'])));
    expect(selected.tests).toEqual([
      'tests/delivery-source-push-recovery-public-native.test.js', 'tests/delivery-source-push-recovery-native.test.js',
      'tests/delivery-source-push-recovery-proof.test.js', 'tests/delivery-source-supervision-evidence.test.js',
      'tests/delivery-project-closeout-v2-acceptance.test.js', 'tests/delivery-supervisor-integration.test.js',
      'tests/delivery-supervision.test.js', 'tests/source-push-recovery-native-observation.test.js'
    ].sort());
    expect(selected.unsupportedPaths).toEqual([]);
  });

  test('readonly native guard helper selects its public entrypoint owner', () => {
    const selected = selectDependentTests(parseNameStatusDiff(delta([
      'M', 'tests/helpers/delivery-readonly-native-guards.js'
    ])));
    expect(selected.tests).toEqual(['tests/delivery-readonly-entrypoint.test.js']);
    expect(selected.unsupportedPaths).toEqual([]);
  });

  test('retirement fixture selects native admission, archive, and locator owners', () => {
    const selected = selectDependentTests(parseNameStatusDiff(delta([
      'M', 'tests/helpers/source-supervision-retirement-fixture.js'
    ])));
    expect(selected.tests).toEqual([
      'tests/delivery-cli-process.test.js', 'tests/delivery-source-push-locator.test.js',
      'tests/delivery-source-supervision-admission.test.js', 'tests/delivery-source-supervision-retirement.test.js',
      'tests/delivery-supervisor-integration.test.js'
    ]);
    expect(selected.unsupportedPaths).toEqual([]);
  });

  test.each([
    'scripts/local-ci/delivery-preflight-profile.js',
    'scripts/local-ci/test-source-lint-fixture-edges.js',
    'scripts/local-ci/test-source-lint-config.js'
  ])('production-only readiness dependency %s selects independent preflight and execution-closure contracts', file => {
    const records = parseNameStatusDiff(delta(['M', file]));
    const expected = [
      'tests/delivery-ready.test.js', 'tests/delivery-preflight.test.js', 'tests/delivery-public-readiness.test.js',
      'tests/local-ci-browser-node-inventory.test.js', 'tests/delivery-diagnostic-finalization.test.js',
      'tests/delivery-diagnostic-evidence.test.js', 'tests/delivery-diagnostic-ownership.test.js',
      'tests/node-tests-wrapper.test.js', 'tests/local-ci-test-source-lint.test.js',
      'tests/local-ci-delivery-test-selection.test.js', 'tests/local-ci-preflight.test.js',
      'tests/local-ci-native-phase-measurements.test.js', 'tests/source-ownership.test.js'
    ].sort();
    const selected = selectDependentTests(records).tests;
    expect(selected).toEqual(expected);
    expect(expected).toContain('tests/local-ci-preflight.test.js');
    expect(expected).toContain('tests/local-ci-native-phase-measurements.test.js');
    expect(expected).toContain('tests/source-ownership.test.js');
    expect(() => expect(selected.filter(file => file !== 'tests/source-ownership.test.js')).toEqual(expected)).toThrow();
    const profile = selectProfile({ cwd: '/repo', candidate, gitImpl: () => delta(['M', file]) });
    expect(profile.impactAssessed).toBe(true);
    expect(profile.selectedTestFiles).toEqual([...new Set([...PREFLIGHT_TEST_FILES, ...expected])].sort());
  });

  test('production-only resource runner changes select CLI, preflight, and ownership contracts', () => {
    const records = parseNameStatusDiff(delta(['M', 'scripts/local-ci/resource-readiness.js']));
    const expected = [
      'tests/local-ci-resource-readiness.test.js', 'tests/local-ci-resource-node-boundary.test.js',
      'tests/local-ci-resource-admission.test.js', 'tests/local-ci-lane-runner.test.js',
      'tests/local-ci-preflight.test.js', 'tests/local-ci-native-phase-measurements.test.js',
      'tests/local-ci-cli.test.js', 'tests/source-ownership.test.js'
    ].sort();
    const selected = selectDependentTests(records).tests;
    expect(selected).toEqual(expected);
    expect(expected).toContain('tests/local-ci-cli.test.js');
    expect(expected).toContain('tests/local-ci-preflight.test.js');
    expect(expected).toContain('tests/local-ci-native-phase-measurements.test.js');
    expect(() => expect(selected.filter(file => file !== 'tests/local-ci-cli.test.js')).toEqual(expected)).toThrow();
  });

  test('recurrence storage-only changes select the unchanged evidence owners', () => {
    const file = 'scripts/local-ci/gate-recurrence.js';
    const result = selectDependentTests(parseNameStatusDiff(delta(['M', file])));
    expect(result.matchedPaths).toEqual([file]);
    expect(result.unsupportedPaths).toEqual([]);
    expect(result.tests).toEqual([
      'tests/local-ci-gate-evidence.test.js',
      'tests/local-ci-gate-recurrence-integration.test.js',
      'tests/local-ci-gate-recurrence-view.test.js',
      'tests/local-ci-gate-recurrence.test.js',
      'tests/local-ci-recurrence-jest.test.js',
      'tests/local-ci-resource-node-boundary.test.js'
    ]);
  });

  test('AE-02 adapter and worktree fixture changes select their admission and ownership tests', () => {
    const changed = ['scripts/local-ci/ae02/transport.js', 'tests/helpers/local-ci-ae02-state-fixture.js'];
    const selected = selectDependentTests(parseNameStatusDiff(
      changed.map(file => delta(['M', file])).join('')
    ));
    expect(selected.matchedPaths).toEqual(changed);
    expect(selected.unsupportedPaths).toEqual([]);
    expect(selected.tests).toEqual([
      'tests/local-ci-ae02-cli.test.js',
      'tests/local-ci-ae02-probe.test.js',
      'tests/local-ci-ae02-state.test.js',
      'tests/local-ci-ae02-transport.test.js',
      'tests/local-ci-resource-admission.test.js',
      'tests/source-ownership.test.js'
    ]);
  });

  test('execution-closure production changes select both inventory and independent qualification canaries', () => {
    const records = parseNameStatusDiff(delta(['M', 'scripts/delivery/project-closeout-dependencies.js']));
    const expected = [
      'tests/delivery-project-closeout-v2-policy.test.js', 'tests/delivery-project-closeout-v2-profile.test.js',
      'tests/delivery-project-closeout-v2-qualification.test.js', 'tests/delivery-project-closeout-v2-acceptance.test.js',
      'tests/delivery-project-closeout-v2-native.test.js', 'tests/delivery-project-closeout-v2-native-failure.test.js',
      'tests/source-ownership.test.js', 'tests/delivery-source-inventory.test.js',
      'tests/blue-whale-bw-c20-keeper-source-bindings.test.js',
      'tests/blue-whale-bw-c20-pilot-care-executable-closure.test.js',
      'tests/blue-whale-bw-c20-pilot-allocation-inventory.test.js'
    ].sort();
    const selected = selectDependentTests(records).tests;
    expect(selected).toEqual(expected);
    expect(expected).toContain('tests/source-ownership.test.js');
    expect(expected).toContain('tests/delivery-project-closeout-v2-qualification.test.js');
    expect(() => expect(selected.filter(file => file !== 'tests/delivery-project-closeout-v2-qualification.test.js'))
      .toEqual(expected)).toThrow();
  });

  test('renamed helper selects its known owner canaries from both Git delta sides without scheduling the helper', () => {
    const oldHelper = 'tests/helpers/delivery-project-closeout-qualification-source.js';
    const newHelper = 'tests/helpers/delivery-project-closeout-qualification-source-v2.js';
    const selected = selectDependentTests(parseNameStatusDiff(delta(['R100', oldHelper, newHelper])));
    expect(selected.changedPaths).toEqual([oldHelper, newHelper].sort());
    expect(selected.matchedPaths).toEqual([oldHelper, newHelper].sort());
    expect(selected.tests).toEqual([
      'tests/delivery-project-closeout-v2-policy.test.js', 'tests/delivery-project-closeout-v2-profile.test.js',
      'tests/delivery-project-closeout-v2-qualification.test.js', 'tests/delivery-project-closeout-v2-acceptance.test.js',
      'tests/delivery-project-closeout-v2-native.test.js', 'tests/delivery-project-closeout-v2-native-failure.test.js'
    ].sort());
    expect(selected.tests).not.toContain(oldHelper);
    expect(selected.tests).not.toContain(newHelper);
    expect(selected.unsupportedPaths).toEqual([]);
  });

  test('deleted helper still selects the unchanged owner canaries and never executes the removed path', () => {
    const helper = 'tests/helpers/delivery-project-closeout-qualification-source.js';
    const profile = selectProfile({ cwd: '/repo', candidate,
      gitImpl: () => delta(['D', helper]) });
    const expectedOwners = [
      'tests/delivery-project-closeout-v2-policy.test.js', 'tests/delivery-project-closeout-v2-profile.test.js',
      'tests/delivery-project-closeout-v2-qualification.test.js', 'tests/delivery-project-closeout-v2-acceptance.test.js',
      'tests/delivery-project-closeout-v2-native.test.js', 'tests/delivery-project-closeout-v2-native-failure.test.js'
    ];
    expect(profile.impactAssessed).toBe(true);
    expect(profile.selectedTestFiles).toEqual([...new Set([...PREFLIGHT_TEST_FILES, ...expectedOwners])].sort());
    expect(profile.selectedTestFiles).not.toContain(helper);
    expect(profile.changedFiles).toEqual([helper]);
  });

  test('renamed tests run only at the surviving candidate path', () => {
    const selected = selectDependentTests(parseNameStatusDiff(delta([
      'R100', 'tests/local-ci-owner-old.test.js', 'tests/local-ci-owner-new.test.js'
    ])));
    expect(selected.tests).toEqual(['tests/local-ci-owner-new.test.js']);
    expect(selected.tests).not.toContain('tests/local-ci-owner-old.test.js');
    expect(selected.unsupportedPaths).toEqual([]);
  });

  test('deleted tests are not scheduled and leave impact explicitly unassessed', () => {
    const profile = selectProfile({ cwd: '/repo', candidate,
      gitImpl: () => delta(['D', 'tests/local-ci-owner-deleted.test.js']) });
    expect(profile.selectedTestFiles).not.toContain('tests/local-ci-owner-deleted.test.js');
    expect(profile.impactAssessed).toBe(false);
    expect(profile.readyAdvisory).toBe(false);
  });

  test('deleting a fixed preflight owner refuses rather than scheduling an absent test', () => {
    expect(() => selectProfile({ cwd: '/repo', candidate,
      gitImpl: () => delta(['D', 'tests/delivery-source.test.js']) })).toThrow('READY_REQUIRED_TEST_MISSING');
  });

  test('unmapped production ownership remains unassessed instead of selecting a misleading green subset', () => {
    const profile = selectProfile({ cwd: '/repo', candidate,
      gitImpl: () => delta(['M', 'scripts/delivery/new-unmapped-helper.js']) });
    expect(profile.profile).toBe('delivery');
    expect(profile.impactAssessed).toBe(false);
    expect(profile.readyAdvisory).toBe(false);
  });

  test('production-only process supervision change selects its exact eleven independent owners', () => {
    const changedPath = 'scripts/local-ci/delivery-supervision.js';
    const selected = selectDependentTests(parseNameStatusDiff(delta(['M', changedPath])));
    expect(selected.tests).toEqual(PROCESS_SUPERVISION_OWNERS);
    expect(selected.changedPaths).toEqual([changedPath]);
    expect(selected.matchedPaths).toEqual([changedPath]);
    expect(selected.unsupportedPaths).toEqual([]);

    const profile = selectProfile({ cwd: '/repo', candidate, gitImpl: () => delta(['M', changedPath]) });
    expect(profile.profile).toBe('delivery');
    expect(profile.impactAssessed).toBe(true);
    expect(profile.readyAdvisory).toBe(true);
    expect(profile.selectedTestFiles).toEqual([...new Set([...PREFLIGHT_TEST_FILES, ...PROCESS_SUPERVISION_OWNERS])].sort());
    expect(new Set(profile.selectedTestFiles).size).toBe(profile.selectedTestFiles.length);
  });

  test('helper-only native proc-stat fixture change selects the same exact process supervision owners', () => {
    const changedPath = 'tests/helpers/native-proc-stat-fixture.js';
    const selected = selectDependentTests(parseNameStatusDiff(delta(['M', changedPath])));
    expect(selected.tests).toEqual(PROCESS_SUPERVISION_OWNERS);
    expect(selected.changedPaths).toEqual([changedPath]);
    expect(selected.matchedPaths).toEqual([changedPath]);
    expect(selected.unsupportedPaths).toEqual([]);
    const profile = selectProfile({ cwd: '/repo', candidate, gitImpl: () => delta(['M', changedPath]) });
    expect(profile.profile).toBe('delivery');
    expect(profile.impactAssessed).toBe(true);
    expect(profile.readyAdvisory).toBe(true);
    expect(profile.selectedTestFiles).toEqual([...new Set([...PREFLIGHT_TEST_FILES, ...PROCESS_SUPERVISION_OWNERS])].sort());
    expect(new Set(profile.selectedTestFiles).size).toBe(profile.selectedTestFiles.length);
  });

  test('nearby unmapped process-supervision path remains unassessed', () => {
    const changedPath = 'scripts/local-ci/delivery-supervision-unknown.js';
    const selected = selectDependentTests(parseNameStatusDiff(delta(['M', changedPath])));
    expect(selected.tests).toEqual([]);
    expect(selected.matchedPaths).toEqual([]);
    expect(selected.unsupportedPaths).toEqual([changedPath]);
    const profile = selectProfile({ cwd: '/repo', candidate, gitImpl: () => delta(['M', changedPath]) });
    expect(profile.impactAssessed).toBe(false);
    expect(profile.readyAdvisory).toBe(false);
  });

  test('named native cohort keeps its fixed four files, command identity and omitted stages for the mapped core path', () => {
    const fixedFiles = [
      'tests/delivery-project-closeout-v2-native.test.js',
      'tests/observation-lock-multiprocess.test.js',
      'tests/restore-atomic-publication.test.js',
      'tests/keeper-ai-owner-acceptance.test.js'
    ];
    const nativeBaseline = selectProfile({ cwd: '/repo', candidate, cohort: 'native',
      gitImpl: () => delta(['M', 'tests/other.test.js']) });
    const nativeCore = selectProfile({ cwd: '/repo', candidate, cohort: 'native',
      gitImpl: () => delta(['M', 'scripts/local-ci/delivery-supervision.js']) });
    expect(nativeCore.cohort).toBe('native');
    expect(nativeCore.selectedTestFiles).toEqual(fixedFiles);
    expect(nativeCore.selectedTestFiles).toEqual(nativeBaseline.selectedTestFiles);
    expect(nativeCore.selectedCommandIds).toEqual(nativeBaseline.selectedCommandIds);
    expect(nativeCore.expectedCommands).toEqual(nativeBaseline.expectedCommands);
    expect(nativeCore.stages).toEqual(['structure', 'lint', 'node']);
    expect(nativeCore.omittedStages).toEqual(['frontend', 'python', 'browser', 'visual']);
    expect(nativeCore.impactAssessed).toBe(true);
    expect(nativeCore.readyAdvisory).toBe(true);
    const node = nativeCore.trustedCommands.find(command => command.id === 'delivery-ready-node');
    expect(node.run.args[1]).toContain('nativeMode:"diagnostic-native-cohort-v1"');
  });

  test('malformed name-status streams and unsafe paths fail closed', () => {
    expect(() => parseNameStatusDiff('M\0tests/ok.test.js')).toThrow('READY_CHANGED_PATH_INVALID');
    expect(() => parseNameStatusDiff(delta(['M', '../outside.js']))).toThrow('READY_CHANGED_PATH_INVALID');
    expect(() => parseNameStatusDiff(delta(['X', 'tests/unknown.test.js']))).toThrow('READY_CHANGED_PATH_INVALID');
  });
});
