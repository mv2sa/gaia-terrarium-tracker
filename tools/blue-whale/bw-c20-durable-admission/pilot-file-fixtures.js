'use strict';

const fs = require('fs');
const path = require('path');
const { contextEpoch, validateOccupancyAuthority } = require('../../../lib/occupancy-authority');
const { createAtomicBaselinePersistence, createDurableAtomicWriter } = require('../../../lib/occupancy-persistence');
const { makeProfile, RESIDENT_ID } = require('../../../lib/resident-profile-schema');
const { createPilotFileCohort, createCostCounters } = require('./pilot-file-cohort');

function seedTerrariumFixtureData({
  roots,
  terrariumId,
  registry,
  historyRows = 0
}) {
  const tDirN = path.join(roots.N, terrariumId);
  const tDirR = path.join(roots.R, terrariumId);
  fs.mkdirSync(tDirN, { recursive: true, mode: 0o700 });
  fs.mkdirSync(tDirR, { recursive: true, mode: 0o700 });

  // Keep generated resident identities valid independently of an explicit
  // terrarium ID's case/characters. Arbitrary valid terrarium identifiers are not
  // a closed list and must not leak into the resident-ID grammar.
  const generatedActive = `resident-${terrariumId}-active`;
  const generatedArchived = `resident-${terrariumId}-archived`;
  const residentActive = RESIDENT_ID.test(generatedActive) ? generatedActive : 'resident-active';
  const residentArchived = RESIDENT_ID.test(generatedArchived) ? generatedArchived : 'resident-archived';

  const baseline = {
    schema_version: 2,
    installation_timezone: 'Etc/UTC',
    residents: [
      { id: residentActive, active: true },
      { id: residentArchived, active: false }
    ],
    primary_resident_id: residentActive,
    periods: [
      {
        resident_id: residentActive,
        start_at: '2020-01-01T00:00:00Z',
        end_at: null,
        arrival_date: '2020-01-01',
        departure_date: null,
        recognition_namespace: `gen-${terrariumId}`,
        primary: true
      }
    ],
    provenance: { source: 'pilot-test-fixture' }
  };

  baseline.context_epoch = contextEpoch(baseline);
  if (!validateOccupancyAuthority(baseline).valid) {
    throw new Error('Generated baseline schema invalid in pilot fixture');
  }

  registry.contexts[terrariumId] = baseline.context_epoch;

  const atomicWriter = createDurableAtomicWriter({ fs });
  const baselinePersistence = createAtomicBaselinePersistence({ fs, writeDurably: atomicWriter });

  const baselineJson = path.join(tDirN, 'enclosure_baseline.json');
  const baselineTxt = path.join(tDirN, 'enclosure_baseline.txt');

  if (!fs.existsSync(baselineJson)) {
    baselinePersistence({
      jsonFile: baselineJson,
      markdownFile: baselineTxt,
      baseline,
      markdown: `Generated enclosure baseline for ${terrariumId}\n`
    });
  }

  const terrariumJson = path.join(tDirN, 'terrarium.json');
  if (!fs.existsSync(terrariumJson)) {
    atomicWriter(terrariumJson, Buffer.from(JSON.stringify({ id: terrariumId, has_camera: false, has_sensors: false }) + '\n'));
  }

  const obsDir = path.join(tDirN, 'observations');
  fs.mkdirSync(obsDir, { recursive: true, mode: 0o700 });
  const obsFile = path.join(obsDir, '2026-10-01-observations.jsonl');

  if (!fs.existsSync(obsFile) && historyRows > 0) {
    const lines = [];
    for (let i = 0; i < historyRows; i++) {
      const entry = {
        timestamp: `2026-10-01T10:00:${String(i).padStart(2, '0')}.000Z`,
        resident_sighted: true,
        resident_notes: `Initial history record ${i}`
      };
      lines.push(JSON.stringify(entry));
    }
    atomicWriter(obsFile, Buffer.from(lines.join('\n') + '\n', 'utf8'));
  }

  const archivedProfileFile = path.join(tDirR, `${residentArchived}.json`);
  if (!fs.existsSync(archivedProfileFile)) {
    const initialProfile = makeProfile({
      terrariumId,
      residentId: residentArchived,
      story: `Initial archived story for ${residentArchived}`,
      highlights: []
    });
    atomicWriter(archivedProfileFile, Buffer.from(JSON.stringify(initialProfile) + '\n', 'utf8'));
  }

  const regFile = path.join(roots.N, 'terrariums.json');
  if (!fs.existsSync(regFile)) {
    atomicWriter(regFile, Buffer.from(JSON.stringify(registry, null, 2) + '\n', 'utf8'));
  }

  return { residentActive, residentArchived };
}

function createPilotFileFixture(options = {}) {
  const careContinuityEnabled = require('./pilot-component-authority-contract').readCareContinuityFlag(options);
  if (careContinuityEnabled) require('./pilot-care-continuity-contract').assertCareContinuityOptions(options);
  const {
  root,
  terrariumId = 'forest-1',
  historyRows = 10,
  incarnations = { N: 'inc-n-pilot-1', T: 'inc-t-pilot-1', R: 'inc-r-pilot-1' },
  fault = () => {},
  costTracker,
  continuityEnabled = false,
  birthEnabled = false,
  reservedPublication = false,
  recoveryEnabled = false,
  authOutboxEnabled = false,
  careEnabled = false,
  lengthEnabled = false,
  lengthPreferenceEnabled = false,
  weightPreferenceEnabled = false
  } = options;
  if (!root || typeof root !== 'string' || !path.isAbsolute(root)) {
    throw new TypeError('Absolute root directory path required');
  }

  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const roots = {
    N: path.join(root, 'N'),
    T: path.join(root, 'T'),
    R: path.join(root, 'R')
  };
  for (const r of Object.values(roots)) {
    fs.mkdirSync(r, { recursive: true, mode: 0o700 });
  }
  if (continuityEnabled) fs.mkdirSync(path.join(roots.N, 'keeper-continuity'), { mode: 0o700 });

  const journalRoot = path.join(root, 'pilot-journal');
  fs.mkdirSync(journalRoot, { recursive: true, mode: 0o700 });

  const registry = {
    version: 1,
    terrariums: [
      { id: terrariumId, name: `Generated ${terrariumId}`, has_camera: false, has_sensors: false }
    ],
    contexts: {}
  };

  const { residentActive, residentArchived } = seedTerrariumFixtureData({
    roots,
    terrariumId,
    registry,
    historyRows
  });

  const costs = costTracker || createCostCounters();

  const cohort = createPilotFileCohort({
    root,
    terrariumId,
    historyRows,
    fault,
    roots,
    journalRoot,
    registry,
    incarnations,
    costTracker: costs,
    continuityEnabled,
    birthEnabled,
    reservedPublication,
    recoveryEnabled: Boolean(recoveryEnabled),
    authOutboxEnabled: Boolean(authOutboxEnabled),
    careEnabled: Boolean(careEnabled),
    lengthEnabled: Boolean(lengthEnabled),
    lengthPreferenceEnabled: Boolean(lengthPreferenceEnabled),
    weightPreferenceEnabled: Boolean(weightPreferenceEnabled),
    careContinuityEnabled
  });

  function cleanup() {
    cohort.close();
    if (fs.existsSync(root)) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  return {
    root,
    journalRoot,
    roots,
    registry,
    incarnations,
    residentActive,
    residentArchived,
    cohort,
    costs,
    cleanup
  };
}

function buildCorruptedObservationPrefix() {
  const line1 = '{"timestamp":"2026-10-01T10:00:00.000Z","resident_sighted":true,"notes":"valid-entry-1"}\n';
  const line2Malformed = '{"corrupted_raw_bytes": missing_quotes_and_brace\n';
  const line3Blank = '\n';
  const line4InvalidUtf8 = Buffer.from([0x80, 0xff, 0xfe, 0x0a]);
  const line5Unrelated = '{"timestamp":"2026-10-01T10:01:00.000Z","resident_sighted":true,"notes":"unrelated-entry-2"}\r\n';
  const line6NoNewline = '{"timestamp":"2026-10-01T10:02:00.000Z","resident_sighted":true,"notes":"no-trailing-newline"}';

  return Buffer.concat([
    Buffer.from(line1 + line2Malformed + line3Blank, 'utf8'),
    line4InvalidUtf8,
    Buffer.from(line5Unrelated + line6NoNewline, 'utf8')
  ]);
}

module.exports = {
  createPilotFileCohort,
  createPilotFileFixture,
  seedTerrariumFixtureData,
  buildCorruptedObservationPrefix
};
