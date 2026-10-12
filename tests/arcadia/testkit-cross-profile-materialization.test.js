'use strict';

// Materializes every named Arcadia test profile (lib/arcadia-contract.json -> test_profiles) into
// an isolated on-disk workspace using the real production writer, then asserts each stays within
// the frozen fixture budgets and faithfully persists sensor history and raw recent captures.
// Complements `tests/arcadia/scenario-generator.test.js`
// (in-memory scenario content/profile semantics) and `tests/demo-workspace.test.js` /
// `tests/arcadia-materialize-workspace.test.js` (materializer behavior for the default profile
// only) by covering the on-disk artifacts for the six *other* profiles those suites don't touch.

const {
  ALL_PROFILES,
  buildFixedScenario,
  materializeToTempWorkspace,
  workspaceStats,
  assertWithinPristineBudgets,
  assertRawHistoryMaterialized,
  assertSensorHistoryMaterialized,
  assertVolumeExpectationsForProfile
} = require('./support');

describe('Arcadia test kit: cross-profile materialization', () => {
  test('the contract names exactly the retained profiles this suite covers', () => {
    expect(ALL_PROFILES).toEqual([
      'showcase',
      'sensor-gap',
      'offline-integrations',
      'partial-history',
      'mutated'
    ]);
  });

  describe.each(ALL_PROFILES)('profile "%s"', profile => {
    let workspace;

    afterEach(() => {
      if (workspace) workspace.cleanup();
      workspace = null;
    });

    test('materializes within budget with raw captures and honest sensor/observation volume', () => {
      const scenario = buildFixedScenario({ profile });
      workspace = materializeToTempWorkspace(scenario);

      assertWithinPristineBudgets({ elapsedMs: workspace.elapsedMs });
      assertWithinPristineBudgets(workspaceStats(workspace.root));

      assertRawHistoryMaterialized(workspace.paths, scenario);
      const materializedSensorRows = assertSensorHistoryMaterialized(workspace.paths, scenario);
      assertVolumeExpectationsForProfile(scenario, profile);

      expect(scenario.reports).toBeUndefined();
      expect(materializedSensorRows).toBe(scenario.sensor_history.rows.length);
    });
  });

  test('two materializations of the same profile/seed/anchor preserve raw capture content', () => {
    const scenarioA = buildFixedScenario({ profile: 'mutated' });
    const scenarioB = buildFixedScenario({ profile: 'mutated' });
    const workspaceA = materializeToTempWorkspace(scenarioA);
    const workspaceB = materializeToTempWorkspace(scenarioB);
    try {
      assertRawHistoryMaterialized(workspaceA.paths, scenarioB);
      assertRawHistoryMaterialized(workspaceB.paths, scenarioA);
    } finally {
      workspaceA.cleanup();
      workspaceB.cleanup();
    }
  });
});
