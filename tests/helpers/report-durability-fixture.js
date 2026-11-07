'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createAuthorityFixture } = require('./report-liveness-v10');
const { contextEpoch, validateOccupancyAuthority } = require('../../lib/occupancy-authority');
const { encodeReportArtifact } = require('../../lib/report-artifact-codec');
const { validateLatestRecord } = require('../../lib/report-response-validation');
const { validReport } = require('../report-latest-fixture');

function createReportDurabilityFixture() {
  const base = path.resolve(__dirname, '../../.local-ci-tmp');
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  const root = fs.mkdtempSync(path.join(base, 'report-durability-'));
  const terrariumId = 'terra-1', asOf = '2026-11-07T03:02:36.000Z';
  const notesDir = path.join(root, 'notes'), enclosureDir = path.join(notesDir, terrariumId), spoolRoot = path.join(root, 'spool');
  for (const dir of [notesDir, enclosureDir, spoolRoot, path.join(enclosureDir, 'care'), path.join(enclosureDir, 'observations')]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const baseline = {
    schema_version: 2, installation_timezone: 'America/Los_Angeles', bioactive: true,
    residents: [
      { id: 'prior-resident', name: 'Prior synthetic resident', active: false, reference_photos: { profile: 'residents/prior-resident/profile.jpg' } },
      { id: 'current-resident', name: 'Current synthetic resident', active: true, care_profile_id: 'profile-a',
        reference_photos: { profile: 'residents/current-resident/profile.jpg', head: 'residents/current-resident/head.jpg',
          body: 'residents/current-resident/body.jpg', side: 'residents/current-resident/side.jpg' } }
    ], primary_resident_id: 'current-resident',
    periods: [
      { resident_id: 'prior-resident', start_at: '2025-01-01T08:00:00Z', end_at: '2026-09-01T07:00:00Z', arrival_date: '2025-01-01',
        departure_date: '2026-08-31', archive_reason: 'rehomed', recognition_namespace: 'fixture-prior' },
      { resident_id: 'current-resident', start_at: '2026-09-01T07:00:00Z', end_at: null, arrival_date: '2026-09-01', departure_date: null,
        recognition_namespace: 'fixture-current', primary: true }
    ], provenance: { source: 'synthetic-test' },
    general_instructions: 'Synthetic keeper context.', care_profiles: [{ id: 'profile-a', species: 'Synthetic species', care_sheet: 'Synthetic saved profile.', source: 'keeper' }],
    environment_targets: { temperature_day: { min_c: 22, max_c: 26 }, temperature_night: { min_c: 19, max_c: 23 }, humidity: { min_pct: 50, max_pct: 75 } },
    schedules: { main_lights: [{ id: 'day', label: 'Day cycle', start_time: '08:00', end_time: '20:00', action: 'ON' }] }
  };
  baseline.context_epoch = contextEpoch(baseline);
  if (!validateOccupancyAuthority(baseline).valid) throw new Error('Invalid synthetic occupancy fixture.');
  const baselineFile = path.join(enclosureDir, 'enclosure_baseline.json');
  fs.writeFileSync(baselineFile, JSON.stringify(baseline), { mode: 0o600 });
  const registryFile = path.join(root, 'terrariums.json');
  fs.writeFileSync(registryFile, JSON.stringify({ default_terrarium: terrariumId, terrariums: [{ id: terrariumId, name: 'Synthetic Habitat', has_sensors: true, has_camera: false }] }), { mode: 0o600 });
  const common = { record_id: crypto.randomUUID(), resident_id: 'current-resident', terrarium_id: terrariumId, context_epoch: baseline.context_epoch,
    request_hash: '1'.repeat(64), entered_at: asOf, measured_date: '2026-11-01', corrects: null, note: 'Synthetic measurement note.', actor: { kind: 'local', label: 'Test keeper' } };
  const weightFile = path.join(enclosureDir, 'care', 'resident-weights.jsonl');
  const lengthFile = path.join(enclosureDir, 'care', 'resident-lengths.jsonl');
  const noteFile = path.join(enclosureDir, 'observations', '2026-11-01-observations.jsonl');
  fs.writeFileSync(weightFile, JSON.stringify({ ...common, version: 2, type: 'resident_weight', source_value: '12.5', source_unit: 'g', grams: '12.5' }) + '\n\nmalformed retained line\n', { mode: 0o600 });
  fs.writeFileSync(lengthFile, JSON.stringify({ ...common, record_id: crypto.randomUUID(), version: 1, type: 'resident_length', source_value: '75', source_unit: 'mm', millimetres: '75',
    measurement_type: 'svl', measurement_label: null, series_key: 'svl' }) + '\n\nmalformed retained line\n', { mode: 0o600 });
  fs.writeFileSync(noteFile, '\n' + JSON.stringify({ type: 'caretaker_note', timestamp: '2026-11-01T16:00:00.000Z', note: 'Synthetic keeper observation.', resident_sighted: true }) + '\nnot json\n', { mode: 0o600 });
  const reportDir = path.join(enclosureDir, '.keeper-reports'); fs.mkdirSync(reportDir, { mode: 0o700 });
  const latestFile = path.join(reportDir, 'latest.json');
  const prior = { contract_version: 'keeper-report-latest-v1', scope: { id: terrariumId, kind: 'enclosure' }, status: 'saved',
    saved_at: '2026-10-15T12:00:00.000Z', report_id: 'prior-valid', report: validReport(terrariumId) };
  validateLatestRecord(prior, prior.scope);
  fs.writeFileSync(latestFile, encodeReportArtifact(prior), { mode: 0o600 });
  const authority = createAuthorityFixture(32, { asOfMs: Date.parse(asOf), cadenceMs: 15 * 60000 });
  const primaryFiles = [baselineFile, registryFile, weightFile, lengthFile, noteFile, authority.dbPath];
  const sourceBytes = () => primaryFiles.map(file => fs.readFileSync(file));
  const originalSourceBytes = sourceBytes();
  return { root, terrariumId, notesDir, registryFile, spoolRoot, dbPath: authority.dbPath, asOf, latestFile, prior,
    sourceBytes, originalSourceBytes, scope: prior.scope,
    cleanup() { fs.rmSync(root, { recursive: true }); fs.rmSync(authority.tempDir, { recursive: true }); }
  };
}

module.exports = { createReportDurabilityFixture };
