'use strict';

// Generated pilot terrarium baseline fixture. Cohesive extraction from the cohort
// module; behavior is preserved exactly. It writes the private baseline, terrarium
// descriptor, optional observation history and the archived resident profile used
// by the file fixture.

const fs = require('fs');
const path = require('path');
const { contextEpoch } = require('../../../lib/occupancy-authority');
const { makeProfile } = require('../../../lib/resident-profile-schema');

function ensureTerrariumBaseline({ roots, terrariumId, registry, historyRows = 0 }) {
  const tDirN = path.join(roots.N, terrariumId);
  const tDirR = path.join(roots.R, terrariumId);
  fs.mkdirSync(tDirN, { recursive: true, mode: 0o700 });
  fs.mkdirSync(tDirR, { recursive: true, mode: 0o700 });

  const baselineJson = path.join(tDirN, 'enclosure_baseline.json');
  if (!fs.existsSync(baselineJson)) {
    const residentActive = `resident-${terrariumId}-active`;
    const residentArchived = `resident-${terrariumId}-archived`;
    const baseline = {
      schema_version: 2, installation_timezone: 'Etc/UTC',
      residents: [{ id: residentActive, active: true }, { id: residentArchived, active: false }],
      primary_resident_id: residentActive,
      periods: [{ resident_id: residentActive, start_at: '2020-01-01T00:00:00Z', end_at: null,
        arrival_date: '2020-01-01', departure_date: null, recognition_namespace: `gen-${terrariumId}`, primary: true }],
      provenance: { source: 'pilot-test-fixture' }
    };
    baseline.context_epoch = contextEpoch(baseline);
    registry.contexts[terrariumId] = baseline.context_epoch;
    fs.writeFileSync(baselineJson, JSON.stringify(baseline, null, 2) + '\n', { mode: 0o600 });
    fs.writeFileSync(path.join(tDirN, 'enclosure_baseline.txt'), `Generated baseline for ${terrariumId}\n`, { mode: 0o600 });
    fs.writeFileSync(path.join(tDirN, 'terrarium.json'), JSON.stringify({ id: terrariumId, has_camera: false, has_sensors: false }) + '\n', { mode: 0o600 });

    const obsDir = path.join(tDirN, 'observations');
    fs.mkdirSync(obsDir, { recursive: true, mode: 0o700 });
    const obsFile = path.join(obsDir, '2026-10-01-observations.jsonl');
    if (!fs.existsSync(obsFile) && historyRows > 0) {
      const lines = Array.from({ length: historyRows }, (_, i) => JSON.stringify({
        timestamp: `2026-10-01T10:00:${String(i).padStart(2, '0')}.000Z`,
        resident_sighted: true,
        resident_notes: `Initial history record ${i}`
      }));
      fs.writeFileSync(obsFile, lines.join('\n') + '\n', { mode: 0o600 });
    }

    const archivedProfileFile = path.join(tDirR, `${residentArchived}.json`);
    if (!fs.existsSync(archivedProfileFile)) {
      const initialProfile = makeProfile({
        terrariumId, residentId: residentArchived,
        story: `Initial archived story for ${residentArchived}`, highlights: []
      });
      fs.writeFileSync(archivedProfileFile, JSON.stringify(initialProfile, null, 2) + '\n', { mode: 0o600 });
    }
  } else {
    try {
      const bDoc = JSON.parse(fs.readFileSync(baselineJson, 'utf8'));
      if (bDoc.context_epoch) registry.contexts[terrariumId] = bDoc.context_epoch;
    } catch (_) {}
  }
}

module.exports = { ensureTerrariumBaseline };
