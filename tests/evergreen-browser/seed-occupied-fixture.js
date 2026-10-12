'use strict';

// Pre-serve fixture seeding for the Evergreen browser-journey suite (EV-01A2). This must run
// BEFORE `node server.js` starts (invoked as a separate step in playwright.evergreen.config.js's
// webServer command), because the server's pre-serve baseline activation reads every registered
// terrarium's baseline at true process startup and fails closed if any registered terrarium has no
// readable, valid-or-migratable baseline. Writing an already-migrated (schema-versioned) authority
// file directly -- using the same pure, exported `migrateLegacyOccupancy` helper the server itself
// uses -- keeps the "occupied" parity fixture correct independent of activation timing, and proves
// an existing legacy-shaped occupied enclosure keeps working once migrated.
//
// The resident-less, unavailable, and ambiguous terrariums are NOT seeded here: they are created at
// runtime by the spec itself (through the real onboarding UI and API), which is the more faithful,
// more interesting journey and does not need pre-boot seeding since resident-less creation always
// writes valid authority directly.

const fs = require('fs');
const path = require('path');
const { migrateLegacyOccupancy } = require('../../lib/occupancy-authority');

const tempDir = path.join(__dirname, '..', '.tmp', 'evergreen-browser');
const notesDir = path.join(tempDir, 'notes');
const installationStateDir = path.join(tempDir, 'evergreen-installation-state');

const OCCUPIED_TERRARIUM = {
  id: 'gaia-enclosure',
  name: 'Gaia Enclosure',
  theme: 'tropical',
  has_camera: false,
  has_sensors: false,
  resident: 'Gaia',
  species: 'Abronia graminea'
};

function occupiedBaseline() {
  const legacy = {
    resident: { id: 'gaia', name: 'Gaia', species: 'Abronia graminea', gender: 'female', gender_confirmed: true, active: true },
    residents: [{ id: 'gaia', name: 'Gaia', species: 'Abronia graminea', gender: 'female', gender_confirmed: true, active: true }],
    primary_resident_id: 'gaia',
    care_profiles: [],
    care_sheet: '',
    general_instructions: '',
    enclosure: { dimensions: '', door: '', camera: '', camera_location: 'unknown' },
    soil: { leaf_litter: '', deep_soil: '', drainage: '' },
    environment_targets: {},
    schedules: { main_lights: [], uvb_lights: { bulb: '', last_changed_date: '', timer: [] }, fogger: [], mist_king: [], ventilation: { fans: '', airflow: '', timer: [] } },
    cleanup_crew: { springtails: [], isopods: [], other: [] },
    plants: { background: [], cork_mounted: [], ground: [] }
  };
  // Fixed, clearly-historical instant: this occupancy period must already be open at any
  // evidence timestamp the browser journey exercises "now".
  return migrateLegacyOccupancy({ baseline: legacy, installationTimezone: 'Etc/UTC', migrationInstant: '2020-01-01T00:00:00.000Z' });
}

fs.mkdirSync(path.join(notesDir, OCCUPIED_TERRARIUM.id, 'observations'), { recursive: true });
fs.mkdirSync(path.join(notesDir, OCCUPIED_TERRARIUM.id, 'photos'), { recursive: true });
fs.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify({
  default_terrarium: OCCUPIED_TERRARIUM.id,
  terrariums: [OCCUPIED_TERRARIUM]
}, null, 2));
fs.writeFileSync(
  path.join(notesDir, OCCUPIED_TERRARIUM.id, 'enclosure_baseline.json'),
  JSON.stringify(occupiedBaseline(), null, 2)
);
fs.mkdirSync(installationStateDir, { recursive: true, mode: 0o700 });
fs.chmodSync(installationStateDir, 0o700);
fs.writeFileSync(path.join(installationStateDir, 'app-data-format.json'), `${JSON.stringify({
  schema_version: 1,
  app_data_format_version: 2,
  initialized_from: 'supervised_occupancy_schema_v2',
  initialized_at: '2020-01-01T00:00:00.000Z',
  migration_operation_id: '00000000-0000-4000-8000-000000000001',
  migration_plan_sha256: '0'.repeat(64)
})}\n`, { mode: 0o600 });

module.exports = { OCCUPIED_TERRARIUM, notesDir };
