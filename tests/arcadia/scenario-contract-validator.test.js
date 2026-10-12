'use strict';

// Focused coverage for lib/arcadia/validate-scenario-contract.js's own failure branches.
// tests/arcadia/scenario-generator.test.js (owned by a separate concurrent workstream) only ever
// feeds this validator a genuinely valid, fully-assembled scenario, so every `fail(...)` call
// here is otherwise unreachable. This file builds one real valid scenario via
// buildArcadiaScenario(), then feeds validateScenarioContract()/assertScenarioContract() (both
// exported, pure functions of plain data) deliberately broken clones to exercise each contract
// check's invalid-input branch directly, asserting the specific expected error substring rather
// than snapshotting the whole error list.

const arcadiaContract = require('../../lib/arcadia-contract.json');
const { buildArcadiaScenario } = require('../../lib/arcadia/scenario-engine');
const { validateScenarioContract, assertScenarioContract } = require('../../lib/arcadia/validate-scenario-contract');

const FIXED_ANCHOR = '2024-06-15';
const FIXED_SEED = 'contract-validator-seed';

function observationEntries(scenario) {
  return Object.values(scenario.observations).flatMap(entries => entries.filter(entry => entry.type === 'observation'));
}

function metaFor(scenario, { anchorDate = FIXED_ANCHOR, highResolutionDays = arcadiaContract.history.high_resolution_days } = {}) {
  const entries = observationEntries(scenario);
  const recentFloor = new Date(anchorDate);
  recentFloor.setUTCDate(recentFloor.getUTCDate() - (highResolutionDays - 1));
  const recentFloorStr = recentFloor.toISOString().slice(0, 10);
  const recentEntries = entries.filter(entry => entry.image_time.slice(0, 10) >= recentFloorStr);
  return {
    observationCount: entries.length,
    recentObservationCount: recentEntries.length,
    recentObservationDays: new Set(recentEntries.map(entry => entry.image_time.slice(0, 10))).size,
    showcaseDayCount: entries.filter(entry => entry.image_time.slice(0, 10) === anchorDate).length,
    includedStates: new Set(entries.map(entry => entry.state))
  };
}

// Built once and only ever read via structuredClone below — every test mutates its own private
// deep copy so tests can never leak a broken fixture into another test.
const baseScenario = buildArcadiaScenario({ anchorDate: FIXED_ANCHOR, seed: FIXED_SEED });
const baseMeta = metaFor(baseScenario);
const baseOptions = { partialHistory: false };

function cloneScenario() {
  return structuredClone(baseScenario);
}

describe('validate-scenario-contract sanity baseline', () => {
  test('the valid scenario/meta/options fixture passes with zero errors', () => {
    const result = validateScenarioContract(baseScenario, baseMeta, baseOptions);
    expect(result).toEqual({ valid: true, errors: [] });
  });

  test('assertScenarioContract returns the same passing result without throwing', () => {
    expect(assertScenarioContract(baseScenario, baseMeta, baseOptions)).toEqual({ valid: true, errors: [] });
  });

  test('assertScenarioContract throws a combined error message when the scenario is invalid', () => {
    const scenario = cloneScenario();
    delete scenario.caretaker_notes;
    expect(() => assertScenarioContract(scenario, baseMeta, baseOptions))
      .toThrow(/Arcadia scenario failed contract validation:\n- Missing required fixture section "caretaker_notes"\./);
  });
});

describe('checkFixtureSections', () => {
  test('flags a missing required fixture section', () => {
    const scenario = cloneScenario();
    delete scenario.uploads;
    const { valid, errors } = validateScenarioContract(scenario, baseMeta, baseOptions);
    expect(valid).toBe(false);
    expect(errors).toContain('Missing required fixture section "uploads".');
  });
});

describe('checkBaselineSections', () => {
  test('flags a missing required baseline section', () => {
    const scenario = cloneScenario();
    delete scenario.baseline.cleanup_crew;
    const { errors } = validateScenarioContract(scenario, baseMeta, baseOptions);
    expect(errors).toContain('Missing required baseline section "cleanup_crew".');
  });

  test('flags a missing required schedule section', () => {
    const scenario = cloneScenario();
    delete scenario.baseline.schedules.ventilation;
    const { errors } = validateScenarioContract(scenario, baseMeta, baseOptions);
    expect(errors).toContain('Missing required schedule section "ventilation".');
  });

  test('treats an entirely missing schedules object as every schedule section missing', () => {
    const scenario = cloneScenario();
    delete scenario.baseline.schedules;
    const { errors } = validateScenarioContract(scenario, baseMeta, baseOptions);
    for (const section of arcadiaContract.content.required_schedule_sections) {
      expect(errors).toContain(`Missing required schedule section "${section}".`);
    }
  });

  test('flags a missing required environment_targets field', () => {
    const scenario = cloneScenario();
    delete scenario.baseline.environment_targets.humidity_day;
    const { errors } = validateScenarioContract(scenario, baseMeta, baseOptions);
    expect(errors).toContain('Missing required environment_targets field "humidity_day".');
  });

  test('treats an entirely missing environment_targets object as every target field missing', () => {
    const scenario = cloneScenario();
    delete scenario.baseline.environment_targets;
    const { errors } = validateScenarioContract(scenario, baseMeta, baseOptions);
    for (const field of arcadiaContract.content.required_environment_targets) {
      expect(errors).toContain(`Missing required environment_targets field "${field}".`);
    }
  });

  test('falls back to an empty baseline object when scenario.baseline itself is missing', () => {
    const scenario = cloneScenario();
    delete scenario.baseline;
    const { errors } = validateScenarioContract(scenario, baseMeta, baseOptions);
    expect(errors).toContain('Missing required baseline section "resident".');
    expect(errors).toContain('Missing required schedule section "main_lights".');
  });
});

describe('checkAssetReferences', () => {
  test('flags every required asset id as missing, and every real reference as dangling, when scenario.assets is absent', () => {
    const scenario = cloneScenario();
    delete scenario.assets;
    const { errors } = validateScenarioContract(scenario, baseMeta, baseOptions);
    expect(errors).toContain(`Missing required asset id "${arcadiaContract.content.required_asset_ids[0]}".`);
    const danglingErrors = errors.filter(error => error.startsWith('Observation/upload references unknown asset id'));
    expect(danglingErrors.length).toBeGreaterThan(0);
  });

  test('flags an asset missing a contract-required field', () => {
    const scenario = cloneScenario();
    delete scenario.assets[0].sha256;
    const { errors } = validateScenarioContract(scenario, baseMeta, baseOptions);
    expect(errors).toContain(`Asset "${scenario.assets[0].id}" is missing required field "sha256".`);
  });

  test('flags a dangling asset_id on an observation entry', () => {
    const scenario = cloneScenario();
    const someDate = Object.keys(scenario.observations)[0];
    scenario.observations[someDate][0].asset_id = 'not-a-real-asset-id';
    const { errors } = validateScenarioContract(scenario, baseMeta, baseOptions);
    expect(errors).toContain('Observation/upload references unknown asset id "not-a-real-asset-id".');
  });

  test('flags a dangling asset_id on an upload, and tolerates a missing uploads list', () => {
    const withBadUpload = cloneScenario();
    withBadUpload.uploads[0].asset_id = 'also-not-a-real-asset-id';
    const { errors: badUploadErrors } = validateScenarioContract(withBadUpload, baseMeta, baseOptions);
    expect(badUploadErrors).toContain('Observation/upload references unknown asset id "also-not-a-real-asset-id".');

    const withoutUploads = cloneScenario();
    delete withoutUploads.uploads;
    const { errors: missingUploadsErrors } = validateScenarioContract(withoutUploads, baseMeta, baseOptions);
    expect(missingUploadsErrors.some(error => error.includes('unknown asset id'))).toBe(false);
  });

  test('accepts observations passed as a Map instead of a plain object (toEntries dual-shape support)', () => {
    const scenario = cloneScenario();
    scenario.observations = new Map(Object.entries(scenario.observations));
    const { valid, errors } = validateScenarioContract(scenario, baseMeta, baseOptions);
    expect(valid).toBe(true);
    expect(errors).toEqual([]);
  });

  test('treats a non-object observations value as having zero entries rather than throwing', () => {
    const scenario = cloneScenario();
    scenario.observations = null;
    expect(() => validateScenarioContract(scenario, baseMeta, baseOptions)).not.toThrow();
    const { errors } = validateScenarioContract(scenario, baseMeta, baseOptions);
    expect(errors.some(error => error.includes('unknown asset id'))).toBe(false);
    expect(errors.some(error => error.includes('unknown species-fact id'))).toBe(false);
  });
});

describe('checkSensorIdentity', () => {
  test('skips entirely when sensor_history itself is missing', () => {
    const scenario = cloneScenario();
    // Set (rather than delete) so checkFixtureSections still sees the key present; only
    // checkSensorIdentity's own `if (!sensorHistory) return;` guard is under test here.
    // partialHistory:true also skips checkVolumeMinimums, which otherwise unconditionally reads
    // scenario.sensor_history.rows and would throw on a falsy sensor_history.
    scenario.sensor_history = null;
    const { errors } = validateScenarioContract(scenario, baseMeta, { partialHistory: true });
    expect(errors.some(error => error.includes('probe') || error.includes('Sensor row'))).toBe(false);
  });

  test('flags too few sensor probes', () => {
    const scenario = cloneScenario();
    scenario.sensor_history.probe_labels = [scenario.sensor_history.probe_labels[0]];
    const { errors } = validateScenarioContract(scenario, baseMeta, baseOptions);
    expect(errors).toContain(
      `Expected at least ${arcadiaContract.content.minimum_sensor_probes} sensor probes, found 1.`
    );
  });

  test('flags a sensor row missing the terrarium identity field', () => {
    const scenario = cloneScenario();
    delete scenario.sensor_history.rows[0].terrarium;
    const { errors } = validateScenarioContract(scenario, baseMeta, baseOptions);
    expect(errors).toContain('Sensor row is missing identity field "terrarium".');
  });

  test('flags a sensor row whose probe label is outside probe_labels (channel-keyed identity)', () => {
    const scenario = cloneScenario();
    const nonGapRow = scenario.sensor_history.rows.slice(0, 5).find(row => Object.keys(row.probes).length > 0);
    nonGapRow.probes['mux-channel-3'] = { temp_c: 21, humidity_pct: 60 };
    const { errors } = validateScenarioContract(scenario, baseMeta, baseOptions);
    expect(errors).toContain(
      'Sensor row has a probe label outside probe_labels (identity must be keyed by "label", not channel).'
    );
  });
});

describe('checkFactReferences', () => {
  test('flags an observation referencing an unknown species-fact id', () => {
    const scenario = cloneScenario();
    const someDate = Object.keys(scenario.observations)[0];
    scenario.observations[someDate][0].fact_ids = ['not-a-real-fact-id'];
    scenario.observations[someDate].push({ fact_ids: ['crepuscular-nocturnal-activity'] });
    const { errors } = validateScenarioContract(scenario, baseMeta, baseOptions);
    expect(errors).toContain('Observation references unknown species-fact id "not-a-real-fact-id".');
  });
});

describe('checkProvenance', () => {
  test('flags a provenance object missing a required artifact field', () => {
    const scenario = cloneScenario();
    delete scenario.provenance.generation_source;
    const { errors } = validateScenarioContract(scenario, baseMeta, baseOptions);
    expect(errors).toContain('Provenance is missing required field "generation_source".');
  });

  test('treats a missing provenance object as missing every field and every forbidden-source restatement', () => {
    const scenario = cloneScenario();
    delete scenario.provenance;
    const { errors } = validateScenarioContract(scenario, baseMeta, baseOptions);
    for (const field of arcadiaContract.provenance.required_artifact_fields) {
      expect(errors).toContain(`Provenance is missing required field "${field}".`);
    }
    for (const source of arcadiaContract.provenance.forbidden_sources) {
      expect(errors).toContain(`Provenance does not restate forbidden source "${source}".`);
    }
  });

  test('flags a forbidden source that provenance fails to restate', () => {
    const scenario = cloneScenario();
    scenario.provenance.forbidden_sources = scenario.provenance.forbidden_sources.filter(source => source !== 'live_ai');
    const { errors } = validateScenarioContract(scenario, baseMeta, baseOptions);
    expect(errors).toContain('Provenance does not restate forbidden source "live_ai".');
  });
});

describe('checkObservationStates', () => {
  test('flags a required observation state that never appears in the generated window', () => {
    const missingStates = new Set(baseMeta.includedStates);
    missingStates.delete('camera_frame');
    const { errors } = validateScenarioContract(baseScenario, { ...baseMeta, includedStates: missingStates }, baseOptions);
    expect(errors).toContain('Missing required observation state "camera_frame" in the generated window.');
  });

  test('is skipped entirely for the partial-history profile', () => {
    const missingStates = new Set();
    const { errors } = validateScenarioContract(baseScenario, { ...baseMeta, includedStates: missingStates }, { partialHistory: true });
    expect(errors.some(error => error.includes('required observation state'))).toBe(false);
  });
});

describe('checkVolumeMinimums', () => {
  test('flags every individual volume/report/asset minimum when meta and scenario are deliberately deficient', () => {
    const scenario = cloneScenario();
    scenario.sensor_history.rows = scenario.sensor_history.rows.slice(0, 1);
    scenario.assets = [];
    const deficientMeta = {
      ...baseMeta,
      observationCount: 1,
      recentObservationCount: 1,
      recentObservationDays: 1,
      showcaseDayCount: 0
    };

    const { valid, errors } = validateScenarioContract(scenario, deficientMeta, { partialHistory: false });

    expect(valid).toBe(false);
    const history = arcadiaContract.history;
    expect(errors).toContain(`Expected at least ${history.minimum_observation_entries} observations, found 1.`);
    const sensorOpportunities = scenario.sensor_history.rows.length + (scenario.sensor_history.omissions?.length || 0);
    expect(errors).toContain(`Expected at least ${history.minimum_sensor_rows} sensor rows or documented nonexistent-time omissions, found ${sensorOpportunities}.`);
    expect(errors).toContain(`Expected at least ${history.minimum_recent_observation_entries} recent observations, found 1.`);
    expect(errors).toContain(`Expected at least ${history.minimum_recent_observation_days} distinct recent observation days, found 1.`);
    expect(errors).toContain(`Expected at least ${history.minimum_showcase_day_observations} showcase-day observations, found 0.`);
    expect(errors).toContain(`Expected at least ${arcadiaContract.content.minimum_assets} assets, found 0.`);
  });

  test('is skipped entirely for the partial-history profile even when every metric is far under the minimum', () => {
    const scenario = cloneScenario();
    scenario.assets = [];
    const deficientMeta = { ...baseMeta, observationCount: 0, recentObservationCount: 0, recentObservationDays: 0, showcaseDayCount: 0 };
    const { errors } = validateScenarioContract(scenario, deficientMeta, { partialHistory: true });
    expect(errors.some(error => error.startsWith('Expected at least'))).toBe(false);
  });

  test('rejects malformed, duplicate, valid-time, and row-backed sensor omissions and accepts valid omissions', () => {
    const nonArrayScenario = cloneScenario();
    nonArrayScenario.sensor_history.omissions = 'not-an-array';
    const nonArrayRes = validateScenarioContract(nonArrayScenario, baseMeta, { partialHistory: false });
    expect(nonArrayRes.errors).toContain('Sensor omissions must be an array.');

    const noRowsScenario = cloneScenario();
    noRowsScenario.sensor_history = { omissions: [{ timestamp: '2026-03-08T02:15:00', reason: 'nonexistent_civil_time', timezone: 'America/Los_Angeles' }] };
    const noRowsRes = validateScenarioContract(noRowsScenario, baseMeta, { partialHistory: false });
    expect(noRowsRes.valid).toBe(false);

    const scenario = cloneScenario();
    const existingTimestamp = scenario.sensor_history.rows[0].timestamp;
    scenario.sensor_history.rows.push({ timestamp: null, terrarium: 'demo-arcadia', probes: {}, demo: true });
    scenario.sensor_history.omissions = [
      null,
      'string-omission',
      [],
      { timestamp: '2026-03-08T02:15:00', reason: 'nonexistent_civil_time', timezone: 'America/Los_Angeles' },
      { timestamp: '2026-03-08T02:15:00', reason: 'nonexistent_civil_time', timezone: 'America/Los_Angeles' },
      { timestamp: '2026-03-08T03:15:00', reason: 'nonexistent_civil_time', timezone: 'America/Los_Angeles' },
      { timestamp: existingTimestamp, reason: 'nonexistent_civil_time', timezone: 'America/Los_Angeles' },
      { timestamp: 12345, reason: 'nonexistent_civil_time', timezone: 'America/Los_Angeles' },
      { timestamp: 'bad-format', reason: 'nonexistent_civil_time', timezone: 'America/Los_Angeles' },
      { timestamp: '2026-03-08T02:30:00', reason: 'wrong', timezone: 'America/Los_Angeles' },
      { timestamp: '2026-03-08T02:30:00', reason: 'nonexistent_civil_time', timezone: 'UTC' },
      { invalid_shape: true }
    ];
    const { valid, errors } = validateScenarioContract(scenario, baseMeta, { partialHistory: false });
    expect(valid).toBe(false);
    expect(errors).toContain('Sensor omission has an invalid shape.');
  });
});
