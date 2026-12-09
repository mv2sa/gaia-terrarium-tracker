'use strict';

const path = require('path');
const { execFileSync } = require('child_process');
const contract = require('../../lib/arcadia-contract.json');
const { buildArcadiaScenario } = require('../../lib/arcadia/scenario-engine');
const { knownProfileNames } = require('../../lib/arcadia/content-profiles');
const { SPECIES_FACTS } = require('../../lib/arcadia/content-species-facts');
const { ARCADIA_ASSET_MANIFEST } = require('../../lib/arcadia/asset-manifest');
const anchorDate = '2024-06-15';
const build = options => buildArcadiaScenario({ anchorDate, seed: 'retained-arcadia', ...options });
const captures = scenario => Object.values(scenario.observations).flat().filter(row => row.type === 'observation');

describe('provider-free Arcadia scenario API', () => {
  test('is deterministic for fixed input, varies by seed and rebases raw history', () => {
    const first = build();
    expect(build()).toEqual(first);
    const other = build({ seed: 'another' });
    expect(other).not.toEqual(first);
    expect(Object.keys(other)).toEqual(Object.keys(first));
    expect(other.sensor_history.rows.length).toBe(first.sensor_history.rows.length);
    const shifted = build({ anchorDate: '2024-08-14' });
    expect(shifted.history_gap.offset_days).toBe(first.history_gap.offset_days);
    expect((Date.parse(shifted.history_gap.date) - Date.parse(first.history_gap.date)) / 86400000).toBe(60);
    expect(shifted.baseline.resident.id).toBe(first.baseline.resident.id);
  });
  test('runtime defaults use the local calendar date, including a non-UTC boundary', () => {
    const enginePath = path.resolve(__dirname, '../../lib/arcadia/scenario-engine');
    const script = `const RealDate = Date; global.Date = class extends RealDate {
      constructor(...args) { super(...(args.length ? args : ['2024-06-16T06:30:00.000Z'])); }
    }; process.stdout.write(require(${JSON.stringify(enginePath)}).buildArcadiaScenario().meta.anchorDate);`;
    expect(execFileSync(process.execPath, ['-e', script], { env: { ...process.env, TZ: 'America/Los_Angeles' }, encoding: 'utf8' })).toBe(anchorDate);
  });
  test('meets retained section, volume, sensor identity and media provenance contracts', () => {
    const scenario = build();
    for (const section of contract.content.required_fixture_sections) expect(scenario).toHaveProperty(section);
    const entries = captures(scenario);
    const recent = entries.filter(row => row.image_time.slice(0, 10) >= '2024-05-02');
    expect(entries.length).toBeGreaterThanOrEqual(contract.history.minimum_observation_entries);
    expect(recent.length).toBeGreaterThanOrEqual(contract.history.minimum_recent_observation_entries);
    expect(new Set(recent.map(row => row.image_time.slice(0, 10))).size).toBeGreaterThanOrEqual(30);
    expect(captures(scenario).filter(row => row.image_time.startsWith(anchorDate)).length).toBeGreaterThanOrEqual(8);
    expect(scenario.sensor_history.rows.length + scenario.sensor_history.omissions.length).toBeGreaterThanOrEqual(12000);
    for (const row of scenario.sensor_history.rows) {
      expect(row.terrarium).toBe(contract.identity.terrarium_id);
      for (const label of Object.keys(row.probes)) expect(scenario.sensor_history.probe_labels).toContain(label);
    }
    const gap = scenario.sensor_history.rows.find(row => row.gap);
    expect(gap.probes).toEqual({});
    expect(scenario.observations[scenario.history_gap.date]).toBeUndefined();
    const ids = scenario.assets.map(asset => asset.id);
    expect(ids).toEqual(ARCADIA_ASSET_MANIFEST.map(asset => asset.id));
    for (const row of [...entries, ...scenario.uploads]) expect(ids).toContain(row.asset_id);
    for (const asset of scenario.assets) {
      for (const key of contract.provenance.required_asset_fields) expect(asset).toHaveProperty(key);
      expect(asset.owner_authorized).toBe(true);
      expect(asset.metadata_stripped).toBe(true);
    }
    expect(scenario.provenance).toMatchObject({ demo: true, fixture_version: 3, contains_real_photos: true,
      contains_unredacted_private_photos: false,
      contains_real_animal_records: false, contains_live_pi_data: false, contains_live_ai_output: false });
    expect(scenario.source_ledger.map(fact => fact.id)).toEqual(SPECIES_FACTS.map(fact => fact.id));
    expect(scenario.source_ledger.every(fact => fact.hedge_level === 'general_reference')).toBe(true);
  });
  test('emits raw media and free-text notes, no generated analysis, queues, awards or reports', () => {
    const scenario = build();
    expect(scenario.reports).toBeUndefined();
    expect(scenario.confirmations).toBeUndefined();
    expect(scenario.baseline.care_reconciliation).toBeUndefined();
    expect(scenario.baseline.care_profiles[0].source).toBe('keeper');
    expect(scenario.config).toEqual({ temperatureUnit: 'c', demo: true });
    for (const row of [...captures(scenario), ...scenario.uploads]) {
      for (const key of ['resident_sighted', 'resident_confirmed', 'resident_sightings', 'observation', 'analyzed_at',
        'photo_award_score', 'insect_activity', 'plant_note', 'concerns']) expect(row).not.toHaveProperty(key);
    }
    for (const note of scenario.caretaker_notes) {
      expect(note.note.length).toBeGreaterThan(0);
      expect(note.actions).toBeUndefined();
    }
    for (const upload of scenario.uploads) expect(scenario.observations[upload.date].some(row => row.id === upload.id)).toBe(true);
    expect(scenario.provenance.integrations.oracle_provider).toBe('not_available_in_demo');
  });
  test.each(contract.test_profiles)('retained profile %s builds with isolated references', profile => {
    expect(knownProfileNames()).toEqual(contract.test_profiles);
    const scenario = build({ profile });
    expect(scenario.meta.profile).toBe(profile);
    expect(captures(scenario).every(row => row.demo)).toBe(true);
  });
  test('gap, short-history, offline and mutation profiles preserve their distinct semantics', () => {
    expect(build({ profile: 'sensor-gap' }).sensor_history.gaps.length).toBeGreaterThan(build().sensor_history.gaps.length);
    const short = build({ profile: 'partial-history' });
    expect(short.meta.options.rollingDays).toBe(14);
    expect(short.meta.options.partialHistory).toBe(true);
    expect(Object.keys(short.observations).length).toBeLessThan(20);
    expect(Object.values(build({ profile: 'offline-integrations' }).provenance.integrations))
      .toEqual(Array(4).fill('explicitly_unavailable_offline_profile'));
    const note = build({ profile: 'mutated' }).caretaker_notes.find(row => row.date === anchorDate);
    expect(note.mutated).toBe(true);
    expect(note.note).toMatch(/reservoir topped off/);
  });
  test.each(['2024-02-29', '2025-12-31', '2026-01-01'])('partial raw history rebases across %s', date => {
    const scenario = build({ anchorDate: date, profile: 'partial-history' });
    expect(scenario.observations[date].length).toBeGreaterThan(0);
    expect(Object.keys(scenario.observations).every(day => day <= date)).toBe(true);
  });
  test.each([{ anchorDate: 'bad' }, { seed: '' }, { profile: 'pending-review' }, { profile: 'ai-rejection' },
    { overrides: { aiRejectionCase: true } }, { overrides: { rollingDays: -1 } }, { overrides: 'bad' }])('rejects invalid/retired input %p', options => {
    expect(() => build(options)).toThrow();
  });
  test('declarative retained-state emphasis adds a raw capture only', () => {
    const scenario = build({ overrides: { forceShowcaseState: 'camera_frame' } });
    expect(captures(scenario).length).toBe(captures(build()).length + 1);
  });
});
