'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const roots = [];
afterEach(() => roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true })));

test('startup probe uses the pure canonical renderer without importing server runtime', () => {
  const server = require.resolve('../server');
  expect(require.cache[server]).toBeUndefined();
  const { run } = require('../scripts/evergreen-startup-probe-cli');
  expect(require.cache[server]).toBeUndefined();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'readonly-startup-probe-')); roots.push(root);
  const notesDir = path.join(root, 'notes'), stateDir = path.join(root, 'state');
  fs.mkdirSync(path.join(notesDir, 'gaia'), { recursive: true }); fs.mkdirSync(stateDir);
  fs.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify({
    default_terrarium: 'gaia', terrariums: [{ id: 'gaia', name: 'Gaia' }]
  }));
  fs.writeFileSync(path.join(notesDir, 'gaia', 'enclosure_baseline.json'), JSON.stringify({
    resident: { id: 'gaia', name: 'Gaia', species: 'Abronia graminea', active: true },
    residents: [{ id: 'gaia', name: 'Gaia', species: 'Abronia graminea', active: true }],
    primary_resident_id: 'gaia', enclosure: { camera_location: 'outside_glass' }, schedules: {}, cleanup_crew: {}, plants: {}
  }));
  const chmod = jest.spyOn(fs, 'chmodSync').mockImplementation(() => { throw new Error('probe attempted chmod'); });
  const mkdir = jest.spyOn(fs, 'mkdirSync').mockImplementation(() => { throw new Error('probe attempted mkdir'); });
  try {
    expect(run({ notesDir, stateDir, sensorAuthorityDb: path.join(root, 'absent.db'),
      authorityState: 'disabled', requireMarker: false,
      migrationInstant: '2026-08-19T18:55:49.229Z' })).toMatchObject({
      migration_required: true, migration_kind: 'occupancy_schema_v2', target_data_format: 2
    });
  } finally { chmod.mockRestore(); mkdir.mockRestore(); }
  expect(require.cache[server]).toBeUndefined();
});

test('pure renderer matches the application renderer for authority markdown', () => {
  const { createBaselineMarkdownRenderer } = require('../scripts/evergreen/baseline-markdown-renderer');
  const render = createBaselineMarkdownRenderer();
  const authority = {
    schema_version: 2,
    installation_timezone: 'Etc/UTC',
    residents: [],
    periods: [],
    primary_resident_id: null,
    provenance: { source: 'test' },
    context_epoch: '0'.repeat(64),
    enclosure: { camera_location: 'outside_glass' },
    environment_targets: { humidity: { min_pct: 55, max_pct: 65 } },
    schedules: { main_lights: [{ start_time: '08:00', end_time: '18:00' }] },
    cleanup_crew: {}, plants: {}
  };
  expect(render(authority, { name: 'Rainforest' }, { authority: true })).toContain('#Rainforest#');
  expect(render(authority, { name: 'Rainforest' }, { authority: true })).toContain('Humidity target: 55–65% RH');
  expect(path.isAbsolute(require.resolve('../scripts/evergreen/baseline-markdown-renderer'))).toBe(true);
});
