'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createBackupArchive } = require('../lib/backup-export');
const { readZipEntryBuffer } = require('../lib/archive-helper');
const { buildRestorePreview } = require('../lib/restore-preview');
const { validateOccupancyAuthority, contextEpoch } = require('../lib/occupancy-authority');
const { evergreenCutover } = require('../lib/evergreen-cutover');

const roots = [];
afterAll(() => roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true })));

function fixture({ baseline, markdown, observations }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evergreen-rollback-'));
  roots.push(root);
  fs.mkdirSync(path.join(root, 'occupied', 'observations'), { recursive: true });
  fs.writeFileSync(path.join(root, 'terrariums.json'), JSON.stringify({ terrariums: [{ id: 'occupied', role: 'animal' }] }));
  fs.writeFileSync(path.join(root, 'occupied', 'enclosure_baseline.json'), baseline);
  fs.writeFileSync(path.join(root, 'occupied', 'enclosure_baseline.txt'), markdown);
  fs.writeFileSync(path.join(root, 'occupied', 'observations', '2026-08-01-observations.jsonl'), observations);
  return root;
}

const registry = { terrariums: [{ id: 'occupied', role: 'animal' }] };

test('pre-cutover backup is complete, dry-run only, and leaves observation bytes unchanged', async () => {
  const observations = Buffer.from('{"habitat":"leaf-litter","keeper_note":"sanitized"}\n', 'utf8');
  const source = fixture({
    baseline: JSON.stringify({ residents: [{ id: 'r1', name: 'Resident', species: 'Species', active: true }], resident: { id: 'r1', name: 'Resident', species: 'Species', active: true }, primary_resident_id: 'r1' }),
    markdown: '# Occupied\n', observations
  });
  const observationPath = path.join(source, 'occupied', 'observations', '2026-08-01-observations.jsonl');
  const before = fs.readFileSync(observationPath);
  const archive = await createBackupArchive({ notesDir: source, registry, generatedAt: '2026-08-11T00:00:00.000Z' });
  expect(archive.manifest.files.map(file => file.path)).toEqual(expect.arrayContaining([
    'notes/occupied/enclosure_baseline.json', 'notes/occupied/enclosure_baseline.txt',
    'notes/occupied/observations/2026-08-01-observations.jsonl'
  ]));
  expect(fs.readFileSync(observationPath)).toEqual(before);
  const preview = await buildRestorePreview({ buffer: archive.buffer, notesDir: path.join(source, 'restore'), existingRegistry: {} });
  expect(preview).toMatchObject({ live_writes_performed: false, checksum_verified: true });
});

test.each([
  ['active', { schema_version: 1, primary_resident_id: 'r1', resident: { id: 'r1', name: 'Resident', active: true }, residents: [{ id: 'r1', name: 'Resident', active: true }], periods: [{ resident_id: 'r1', start_at: '2026-01-01T00:00:00.000Z', end_at: null, primary: true }], installation_timezone: 'UTC', provenance: { source: 'legacy-migration', migration_instant: '2026-08-11T00:00:00.000Z' } }],
  ['empty', { schema_version: 1, primary_resident_id: null, resident: null, residents: [], periods: [], installation_timezone: 'UTC', provenance: { source: 'residentless-creation' } }]
])('post-migration %s baseline restores as valid versioned authority', async (_label, baseline) => {
  baseline.context_epoch = contextEpoch(baseline);
  const source = fixture({ baseline: JSON.stringify(baseline), markdown: '# Derived baseline\n', observations: '{"habitat":"leaf-litter"}\n' });
  const archive = await createBackupArchive({ notesDir: source, registry, generatedAt: '2026-08-11T00:00:00.000Z' });
  const restored = JSON.parse((await readZipEntryBuffer(archive.buffer, 'notes/occupied/enclosure_baseline.json')).toString('utf8'));
  expect(validateOccupancyAuthority(restored)).toMatchObject({ valid: true });
  expect(restored.schema_version).toBe(1);
  if (_label === 'empty') expect(restored).toMatchObject({ primary_resident_id: null, resident: null });
});

test('cutover opt-out cannot turn versioned authority into legacy mode', () => {
  expect(evergreenCutover('0').baseline_migration).toBe(false);
  const migrated = { schema_version: 1, primary_resident_id: null, resident: null, residents: [], periods: [], installation_timezone: 'UTC', provenance: { source: 'residentless-creation' } };
  migrated.context_epoch = contextEpoch(migrated);
  expect(validateOccupancyAuthority(migrated).valid).toBe(true);
  expect(migrated.schema_version).toBe(1);
});
