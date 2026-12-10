'use strict';

const {
  DEMO_FIXTURE_VERSION,
  DEMO_TERRARIUM_ID,
  DEMO_RESIDENT_ID,
  buildDemoFixtures,
  describeArcadiaFixtures,
  demoSetupValidationSnapshot
} = require('../lib/demo-fixtures');
const { isDemoTerrariumId } = require('../lib/demo-mode');
const contract = require('../lib/arcadia-contract.json');

const FIXED_ANCHOR_DATE = '2026-03-15';

describe('demo-fixtures', () => {
  test('derives its identity constants from the canonical Arcadia contract', () => {
    expect(DEMO_FIXTURE_VERSION).toBe(contract.contract_version);
    expect(DEMO_TERRARIUM_ID).toBe(contract.identity.terrarium_id);
    expect(DEMO_RESIDENT_ID).toBe(contract.identity.resident_id);
    expect(isDemoTerrariumId(DEMO_TERRARIUM_ID)).toBe(true);
  });

  describe('buildDemoFixtures', () => {
    test('is a facade over buildArcadiaScenario -- no runtime demo-tropical/Fern content remains', () => {
      const scenario = buildDemoFixtures({ anchorDate: FIXED_ANCHOR_DATE });
      expect(scenario.registry.default_terrarium).toBe(DEMO_TERRARIUM_ID);
      expect(scenario.registry.terrariums[0].resident).toBe('Godofredo');
      expect(scenario.baseline.primary_resident_id).toBe(DEMO_RESIDENT_ID);
      expect(JSON.stringify(scenario)).not.toContain('demo-tropical');
      expect(JSON.stringify(scenario)).not.toContain('"Fern"');
    });

    test('is byte-for-byte deterministic for the same fixed anchor date', () => {
      const first = buildDemoFixtures({ anchorDate: FIXED_ANCHOR_DATE });
      const second = buildDemoFixtures({ anchorDate: FIXED_ANCHOR_DATE });
      expect(first).toEqual(second);
    });

    test('defaults to the current local rolling date when no anchor is given', () => {
      const { formatLocalDateStr } = require('../lib/arcadia/scenario-clock');
      const scenario = buildDemoFixtures();
      expect(scenario.meta.anchorDate).toBe(formatLocalDateStr(new Date()));
    });

    test('exposes every section normal readers materialize from', () => {
      const scenario = buildDemoFixtures({ anchorDate: FIXED_ANCHOR_DATE });
      for (const section of contract.content.required_fixture_sections) {
        expect(scenario).toHaveProperty(section);
      }
    });
  });

  describe('describeArcadiaFixtures', () => {
    test('stays small and bounded -- it never builds the full scenario', () => {
      const description = describeArcadiaFixtures();
      expect(JSON.stringify(description).length).toBeLessThan(5000);
      expect(description).not.toHaveProperty('observations');
      expect(description).not.toHaveProperty('sensor_history');
      expect(description).not.toHaveProperty('reports');
    });

    test('is useful: reports identity, history minimums, test profiles, and fixture budgets', () => {
      const description = describeArcadiaFixtures();
      expect(description).toEqual({
        contract_version: contract.contract_version,
        identity: contract.identity,
        anchor_date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
        anchor_strategy: contract.history.anchor_strategy,
        history: contract.history,
        required_fixture_sections: contract.content.required_fixture_sections,
        test_profiles: contract.test_profiles,
        budgets: contract.budgets,
        provenance: {
          generation_source: contract.provenance.generation_source,
          contains_real_photos: true,
          contains_unredacted_private_photos: false,
          contains_real_animal_records: false,
          contains_live_pi_data: false,
          contains_live_ai_output: false,
          forbidden_sources: contract.provenance.forbidden_sources
        }
      });
    });
  });

  describe('demoSetupValidationSnapshot', () => {
    test('never performs a live check and reflects the demo-scoped tPaths', () => {
      const snapshot = demoSetupValidationSnapshot({
        notesDir: '/does/not/matter',
        terrarium: { id: DEMO_TERRARIUM_ID, has_camera: true, has_sensors: true, demo: true }
      });
      expect(snapshot.source).toBe('passive_setup_validation');
      expect(snapshot.live_checks_performed).toBe(false);
      expect(snapshot.terrariums).toHaveLength(1);
      expect(snapshot.terrariums[0].terrarium_id).toBe(DEMO_TERRARIUM_ID);
    });

    test('falls back to a synthetic terrarium record when tPaths has none', () => {
      const snapshot = demoSetupValidationSnapshot(undefined);
      expect(snapshot.terrariums).toHaveLength(1);
      expect(snapshot.terrariums[0]).toMatchObject({ terrarium_id: DEMO_TERRARIUM_ID });
    });
  });
});
