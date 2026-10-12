'use strict';

// Test-only harness that boots the *real* application (`server.js`, requiring it fresh via
// `jest.resetModules()` the same way `tests/auth-server.test.js` already does) against isolated
// temp directories, instead of a hand-assembled Express app with only a few routers mounted.
// This is what makes the Arcadia API-contract tests in this directory genuine integration tests:
// every real middleware (Local Auth gate, terrarium scoping, mutation guard, ...) and every real
// route is present, exactly as it would be for a live deployment.
//
// Arcadia's own contract requires `allow_external_network: false` and forbids live Pi/camera/
// Oracle/SMTP access (lib/arcadia-contract.json -> runtime), so `PI_API_URL` is pinned to an
// unreachable local address rather than left to default, and Oracle/SMTP are never configured by
// this harness -- combined with `outbound-tripwire.js`, that keeps every test in this directory
// honest about not depending on network access.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { migrateLegacyOccupancy } = require('../../../lib/occupancy-authority');

const ENV_KEYS = [
  'NOTES_DIR',
  'DEMO_NOTES_DIR',
  'TIMELAPSE_DIR',
  'TIMELAPSE_HOST_DIR',
  'PUBLIC_DIR',
  'LOCAL_AUTH_ENABLED',
  'LOCAL_AUTH_COOKIE_SECURE',
  'LOCAL_AUTH_STYLEGUIDE_BYPASS',
  'PI_API_URL',
  'TZ'
];

function snapshotEnv() {
  const snapshot = {};
  for (const key of ENV_KEYS) snapshot[key] = process.env[key];
  return snapshot;
}

function restoreEnv(snapshot) {
  for (const key of ENV_KEYS) {
    if (snapshot[key] === undefined) delete process.env[key];
    else process.env[key] = snapshot[key];
  }
}

function defaultRegistry() {
  return {
    default_terrarium: 'primary',
    terrariums: [
      { id: 'primary', name: 'Primary Habitat', species: 'Example species', theme: 'tropical', has_sensors: false, has_camera: false }
    ]
  };
}

// Boots a fresh, fully-wired app instance rooted at a unique temp directory tree. Returns the
// Express `app` (ready for supertest), the resolved directories (so a test can assert the real
// `notesDir` was never touched), and a `cleanup()` that restores every mutated env var and
// removes the temp tree. Every call gets its own root, so tests may run several harnesses
// side-by-side without collisions.
function createArcadiaApp({ registry = defaultRegistry(), localAuthEnabled = true } = {}) {
  const envSnapshot = snapshotEnv();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'arcadia-testkit-app-'));
  const dirs = {
    root,
    notesDir: path.join(root, 'notes'),
    demoNotesDir: path.join(root, 'demo-notes'),
    timelapseDir: path.join(root, 'timelapse'),
    timelapseHostDir: path.join(root, 'camera-upload-root'),
    publicDir: path.join(root, 'public')
  };

  fs.mkdirSync(path.join(dirs.notesDir, 'primary'), { recursive: true });
  fs.mkdirSync(dirs.timelapseDir, { recursive: true });
  fs.mkdirSync(dirs.timelapseHostDir, { recursive: true });
  fs.mkdirSync(dirs.publicDir, { recursive: true });
  fs.writeFileSync(path.join(dirs.notesDir, 'terrariums.json'), JSON.stringify(registry, null, 2), 'utf8');
  const terrarium = registry.terrariums[0];
  const authority = migrateLegacyOccupancy({
    baseline: { resident: { id: 'fixture-resident', name: 'Fixture Resident', species: terrarium.species || 'fixture' }, primary_resident_id: 'fixture-resident' },
    installationTimezone: 'Etc/UTC', migrationInstant: '2026-01-01T00:00:00.000Z'
  });
  fs.writeFileSync(path.join(dirs.notesDir, terrarium.id, 'enclosure_baseline.json'), JSON.stringify(authority, null, 2), 'utf8');

  process.env.NOTES_DIR = dirs.notesDir;
  process.env.DEMO_NOTES_DIR = dirs.demoNotesDir;
  process.env.TIMELAPSE_DIR = dirs.timelapseDir;
  process.env.TIMELAPSE_HOST_DIR = dirs.timelapseHostDir;
  process.env.PUBLIC_DIR = dirs.publicDir;
  process.env.LOCAL_AUTH_ENABLED = localAuthEnabled ? '1' : '0';
  process.env.LOCAL_AUTH_COOKIE_SECURE = '0';
  process.env.LOCAL_AUTH_STYLEGUIDE_BYPASS = '0';
  // Never a real Pi: this is an unreachable local port, so any accidental live call fails fast
  // and loud rather than silently reaching a real device or hanging on DNS.
  process.env.PI_API_URL = 'http://127.0.0.1:1';
  // Deterministic locale/timezone for every anchor-date/report-window assertion in this suite.
  process.env.TZ = 'UTC';

  jest.resetModules();
  // eslint-disable-next-line global-require -- must load after env vars are set, and fresh per call
  const app = require('../../../server');

  return {
    app,
    dirs,
    cleanup: () => {
      restoreEnv(envSnapshot);
      fs.rmSync(root, { recursive: true, force: true });
    }
  };
}

module.exports = { createArcadiaApp };
