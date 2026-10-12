'use strict';

// Test-only semantic assertion helpers for a *materialized* Arcadia workspace (real files under
// a `demoWorkspacePaths()`-shaped `paths` object). These intentionally assert ids/counts/paths --
// never whole-payload snapshots -- and operate on the on-disk artifacts, complementing (not
// duplicating) the in-memory scenario assertions already owned by
// `tests/arcadia/scenario-generator.test.js` and `tests/arcadia/scenario-contract-validator.test.js`.

const fs = require('fs');
const path = require('path');
const contract = require('../../../lib/arcadia-contract.json');

function assertRawHistoryMaterialized(paths, scenario) {
  const names = fs.readdirSync(paths.observationsDir);
  expect(names.every(name => name.endsWith('-observations.jsonl'))).toBe(true);
  for (const name of names) {
    const date = name.slice(0, 10);
    const rows = fs.readFileSync(path.join(paths.observationsDir, name), 'utf8').trim().split('\n').map(JSON.parse);
    expect(rows.length).toBe(scenario.observations[date].length);
    expect(rows.map(row => row.image)).toEqual(scenario.observations[date].map(row => row.image));
    expect(rows.every(row => !row.resident_sighted && !row.photo_award_score && !row.observation)).toBe(true);
  }
}

// Asserts every sensor row the in-memory scenario generated was written to its dated
// `${date}-sensors.jsonl` file under `paths.sensorsDir`, and that the on-disk row count matches
// exactly (no silent truncation or duplication during materialization).
function assertSensorHistoryMaterialized(paths, scenario) {
  const rowsByDate = new Map();
  for (const row of scenario.sensor_history.rows) {
    const dateStr = String(row.timestamp).slice(0, 10);
    rowsByDate.set(dateStr, (rowsByDate.get(dateStr) || 0) + 1);
  }
  let materializedTotal = 0;
  for (const [dateStr, expectedCount] of rowsByDate.entries()) {
    const filePath = path.join(paths.sensorsDir, `${dateStr}-sensors.jsonl`);
    expect(fs.existsSync(filePath)).toBe(true);
    const lineCount = fs.readFileSync(filePath, 'utf8').split('\n').filter(Boolean).length;
    expect(lineCount).toBe(expectedCount);
    materializedTotal += lineCount;
  }
  expect(materializedTotal).toBe(scenario.sensor_history.rows.length);
  return materializedTotal;
}

// Non-`partial-history` profiles must meet the contract's honest full-history volume minimums;
// `partial-history` deliberately trades them away for a shorter, honest window (see
// `lib/arcadia/content-profiles.js` and `lib/arcadia/validate-scenario-contract.js`), so this
// helper asserts the *opposite* direction for that one profile instead of skipping it silently.
function assertVolumeExpectationsForProfile(scenario, profile) {
  const { minimum_observation_entries, minimum_recent_observation_entries, minimum_sensor_rows } = contract.history;
  const observationCount = Object.values(scenario.observations)
    .flat()
    .filter(entry => entry.type === 'observation').length;
  if (profile === 'partial-history') {
    expect(observationCount).toBeLessThan(minimum_observation_entries);
    expect(scenario.sensor_history.rows.length).toBeLessThan(minimum_sensor_rows);
  } else {
    expect(observationCount).toBeGreaterThanOrEqual(minimum_observation_entries);
    expect(scenario.sensor_history.rows.length + (scenario.sensor_history.omissions?.length || 0))
      .toBeGreaterThanOrEqual(minimum_sensor_rows);
  }
  return { observationCount, minimum_recent_observation_entries };
}

module.exports = {
  assertRawHistoryMaterialized,
  assertSensorHistoryMaterialized,
  assertVolumeExpectationsForProfile
};
