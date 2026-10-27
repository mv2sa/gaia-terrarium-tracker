'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const {
  BACKUP_MANIFEST_ENTRY,
  BACKUP_FORMAT_VERSION,
  posixPath,
  terrariumById,
  registryRootNames,
  isReservedOperationalRootName,
  capabilityEnabled,
  includeNotesRelativePath,
  walkFiles,
  buildBackupManifest,
  archiveRelativePath,
  isObservationLogPath,
  backupContentForFile,
  createBackupArchive
} = require('../lib/backup-export');
const { readZipEntryBuffer, listZipEntries } = require('../lib/archive-helper');
const { createLegacyV1BackupFixture } = require('./helpers/legacy-v1-backup-fixture');

const tempRoots = [];

function tempDir() {
  const root = path.join(os.tmpdir(), 'backup-export-');
  const dir = fs.mkdtempSync(root);
  tempRoots.push(dir);
  return dir;
}

function writeFile(filePath, content = 'x') {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

describe('backup-export', () => {
  afterEach(() => {
    while (tempRoots.length) {
      fs.rmSync(tempRoots.pop(), { recursive: true, force: true });
    }
  });

  const registry = {
    default_terrarium: 'primary',
    terrariums: [
      { id: 'primary', name: 'Primary', has_camera: true, has_sensors: true },
      { id: 'manual', name: 'Manual', has_camera: false, has_sensors: false },
      { id: 'ambient', name: 'Room Reference', role: 'reference', has_camera: false, has_sensors: true }
    ]
  };

  test('normalizes paths and maps terrariums by id', () => {
    expect(posixPath(path.join('primary', 'config.json'))).toBe('primary/config.json');
    expect(terrariumById(registry).get('primary').name).toBe('Primary');
    expect(terrariumById().size).toBe(0);
    expect(terrariumById({ terrariums: [null, { id: 123 }, { id: 'ok' }] }).has('ok')).toBe(true);
    expect([...registryRootNames()]).toEqual([]);
    expect([...registryRootNames({ terrariums: [{ id: 'ok' }, { id: 'bad/path' }, { id: '..' }, { id: '' }] })]).toEqual(['ok']);
    expect(isReservedOperationalRootName('scripts')).toBe(true);
    expect(isReservedOperationalRootName()).toBe(false);
    expect(isReservedOperationalRootName('.hidden')).toBe(true);
    expect(isReservedOperationalRootName('tmp')).toBe(true);
    expect(isReservedOperationalRootName('gaia')).toBe(false);
    expect(capabilityEnabled({}, 'camera')).toBe(true);
    expect(capabilityEnabled()).toBe(true);
    expect(capabilityEnabled({ has_camera: false }, 'camera')).toBe(false);
    expect(capabilityEnabled({}, 'sensors')).toBe(true);
    expect(capabilityEnabled({ has_sensors: false }, 'sensors')).toBe(false);
  });

  test('includes files according to registry ownership and explicit capability intent', () => {
    expect(includeNotesRelativePath('terrariums.json.publication-journal', registry)).toBe(false);
    expect(includeNotesRelativePath('primary/photos/a.jpg', registry)).toBe(true);
    expect(includeNotesRelativePath('primary/sensors/day.jsonl', registry)).toBe(true);
    expect(includeNotesRelativePath('primary/scripts/maintenance.py', registry)).toBe(false);
    expect(includeNotesRelativePath('primary/tests/report.test.js', registry)).toBe(false);
    expect(includeNotesRelativePath('primary/.venv/pyvenv.cfg', registry)).toBe(false);
    expect(includeNotesRelativePath('primary/custom-environment/pyvenv.cfg', registry)).toBe(false);
    expect(includeNotesRelativePath('primary/__pycache__/tool.pyc', registry)).toBe(false);
    expect(includeNotesRelativePath('primary/maintenance.py', registry)).toBe(false);
    expect(includeNotesRelativePath('manual/photos/a.jpg', registry)).toBe(false);
    expect(includeNotesRelativePath('manual/sensors/day.jsonl', registry)).toBe(false);
    expect(includeNotesRelativePath('manual/config.json', registry)).toBe(true);
    expect(includeNotesRelativePath('ambient/sensors/room.jsonl', registry)).toBe(true);
    expect(includeNotesRelativePath('unknown/photos/a.jpg', registry)).toBe(false);
    expect(includeNotesRelativePath('terrariums.json', registry)).toBe(true);
    expect(includeNotesRelativePath('notes.md', registry)).toBe(false);
    expect(includeNotesRelativePath('primary/photos/a.jpg')).toBe(false);
    expect(includeNotesRelativePath('legacy/photos/a.jpg', { terrariums: [{ id: 'legacy' }] })).toBe(true);
    expect(includeNotesRelativePath('legacy/sensors/day.jsonl', { terrariums: [{ id: 'legacy' }] })).toBe(true);
    expect(includeNotesRelativePath('primary/.feedback-transactions/item.json', registry)).toBe(false);
  });

  test('never traverses an external report staging sibling into backup inventory', () => {
    const parent = tempDir();
    const notesDir = path.join(parent, 'notes');
    const reportStagingDir = path.join(parent, 'terrarium-tracker-report-staging');
    writeFile(path.join(notesDir, 'terrariums.json'), JSON.stringify({ default_terrarium: 'primary', terrariums: [{ id: 'primary' }] }));
    writeFile(path.join(notesDir, 'primary', 'config.json'), '{}');
    writeFile(path.join(reportStagingDir, 'report-run-123e4567-e89b-42d3-a456-426614174000', 'input.json'), '{"private":true}');
    const files = walkFiles(notesDir, { registry: { terrariums: [{ id: 'primary' }] } });
    expect(files.map(item => item.relativePath)).toEqual(['primary/config.json', 'terrariums.json']);
    expect(files.some(item => item.filePath.startsWith(reportStagingDir))).toBe(false);
  });

  test('drops pending candidate sightings from observation logs during backup', () => {
    const root = tempDir();
    const obsPath = path.join(root, 'primary', 'observations', '2026-07-07-observations.jsonl');
    const confirmed = { image: '/frames/confirmed.jpg', resident_sighted: true, resident_confirmed: true };
    const pending = { image: '/frames/pending.jpg', resident_sighted: true };
    const falsePositive = { image: '/frames/nope.jpg', resident_sighted: false, resident_confirmed: false };
    writeFile(obsPath, [
      JSON.stringify(confirmed),
      JSON.stringify(pending),
      JSON.stringify(falsePositive),
      '{not-json}'
    ].join('\n') + '\n');

    expect(isObservationLogPath('primary/observations/2026-07-07-observations.jsonl')).toBe(true);
    expect(isObservationLogPath()).toBe(false);
    const content = backupContentForFile({ filePath: obsPath, relativePath: 'primary/observations/2026-07-07-observations.jsonl' }).toString('utf8');
    expect(content).toContain('confirmed.jpg');
    expect(content).not.toContain('pending.jpg');
    expect(content).toContain('nope.jpg');
    expect(content).toContain('{not-json}');

    writeFile(obsPath, JSON.stringify(pending) + '\n');
    expect(backupContentForFile({ filePath: obsPath, relativePath: 'primary/observations/2026-07-07-observations.jsonl' })).toBeNull();
  });

  test('exports a coherent baseline generation and omits an active operational marker', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry));
    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{"generation":1}');
    writeFile(path.join(root, 'primary', 'enclosure_baseline.txt'), 'generation 1\n');
    writeFile(path.join(root, 'primary', 'enclosure_baseline.txt.regeneration-required'), 'pending\n');

    const result = await createBackupArchive({ notesDir: root, registry, generatedAt: '2026-01-01T00:00:00.000Z' });
    const names = (await listZipEntries(result.buffer)).map(entry => entry.name);
    expect(names).toContain('notes/primary/enclosure_baseline.json');
    expect(names).not.toContain('notes/primary/enclosure_baseline.txt');
    expect(names).not.toContain('notes/primary/enclosure_baseline.txt.regeneration-required');
    expect((await readZipEntryBuffer(result.buffer, 'notes/primary/enclosure_baseline.json')).toString()).toBe('{"generation":1}');
  });

  test('buffered export rejects a symlinked baseline sibling', async () => {
    const root = tempDir(); writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry));
    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{"generation":1}');
    const outside = path.join(tempDir(), 'private-baseline.txt'); writeFile(outside, 'outside secret');
    fs.symlinkSync(outside, path.join(root, 'primary', 'enclosure_baseline.txt'));
    await expect(createBackupArchive({ notesDir: root, registry })).rejects.toThrow();
  });

  test('buffered export rejects a non-regular baseline sibling', async () => {
    const root = tempDir(); writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry));
    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{}');
    const realFstat = fs.fstatSync;
    const fstatSpy = jest.spyOn(fs, 'fstatSync').mockImplementation(fd => ({ ...realFstat(fd), isFile: () => false }));
    try { await expect(createBackupArchive({ notesDir: root, registry })).rejects.toThrow('no longer a regular file'); }
    finally { fstatSpy.mockRestore(); }
  });

  test('buffered export handles Markdown-only and marker transitions fail-closed', async () => {
    const root = tempDir(); writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry));
    writeFile(path.join(root, 'primary', 'enclosure_baseline.txt'), 'legacy markdown');
    const first = await createBackupArchive({ notesDir: root, registry });
    expect((await readZipEntryBuffer(first.buffer, 'notes/primary/enclosure_baseline.txt')).toString()).toBe('legacy markdown');

    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{}');
    const exists = fs.existsSync;
    let markerChecks = 0;
    const marker = path.join(root, 'primary', 'enclosure_baseline.txt.regeneration-required');
    jest.spyOn(fs, 'existsSync').mockImplementation(file => {
      if (file === marker && markerChecks++ === 1) return true;
      return exists(file);
    });
    try {
      await expect(createBackupArchive({ notesDir: root, registry })).rejects.toMatchObject({ code: 'FILE_LOCK_BUSY' });
    } finally { fs.existsSync.mockRestore(); }
  });

  test('buffered export ignores a marker-only baseline generation', async () => {
    const root = tempDir(); writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry));
    writeFile(path.join(root, 'primary', 'enclosure_baseline.txt.regeneration-required'), 'pending');
    const archive = await createBackupArchive({ notesDir: root, registry });
    expect((await listZipEntries(archive.buffer)).map(entry => entry.name).some(name => name.includes('enclosure_baseline'))).toBe(false);
  });

  test('walks files while excluding non-registry roots, auth state, disabled capability data, and symlinks', () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry));
    writeFile(path.join(root, 'setup-token.txt'), 'secret');
    writeFile(path.join(root, 'safety-acceptance.json'), '{"accepted":true}');
    writeFile(path.join(root, 'onboarding-checklist.json'), '{"acknowledged":["safety-language-reviewed"]}');
    writeFile(path.join(root, 'auth', 'local-auth.json'), '{}');
    writeFile(path.join(root, 'scripts', 'maintenance.js'), 'console.log("skip");');
    writeFile(path.join(root, '.venv', 'pyvenv.cfg'), 'skip');
    writeFile(path.join(root, 'cache', 'latest.json'), '{}');
    writeFile(path.join(root, 'staging_photos', 'queued.jpg'), 'jpg');
    writeFile(path.join(root, 'misc', 'notes.txt'), 'skip');
    writeFile(path.join(root, 'observations', 'legacy.jsonl'), '{}\n');
    writeFile(path.join(root, 'diagnoses', 'legacy.jsonl'), '{}\n');
    writeFile(path.join(root, '.hidden', 'state.json'), '{}');
    writeFile(path.join(root, 'tmp', 'work.json'), '{}');
    writeFile(path.join(root, 'unknown', 'config.json'), '{}');
    writeFile(path.join(root, 'root-notes.md'), 'skip');
    writeFile(path.join(root, 'primary', 'config.json'), '{}');
    writeFile(path.join(root, 'primary', 'scripts', 'maintenance.py'), 'print("skip")');
    writeFile(path.join(root, 'primary', 'venv', 'pyvenv.cfg'), 'skip');
    writeFile(path.join(root, 'primary', '__pycache__', 'maintenance.pyc'), 'skip');
    writeFile(path.join(root, 'primary', '.ruff_cache', 'state.json'), '{}');
    writeFile(path.join(root, 'primary', 'loose-tool.js'), 'console.log("skip");');
    writeFile(path.join(root, 'primary', 'photos', 'a.jpg'), 'jpg');
    writeFile(path.join(root, 'primary', 'sensors', 'day.jsonl'), '{}\n');
    writeFile(path.join(root, 'manual', 'config.json'), '{}');
    writeFile(path.join(root, 'manual', 'photos', 'skip.jpg'), 'jpg');
    writeFile(path.join(root, 'manual', 'sensors', 'skip.jsonl'), '{}\n');
    writeFile(path.join(root, 'ambient', 'sensors', 'room.jsonl'), '{}\n');
    fs.symlinkSync(path.join(root, 'primary', 'config.json'), path.join(root, 'primary', 'config-link.json'));
    fs.symlinkSync(path.join(root, 'primary'), path.join(root, 'linked-primary'));

    const excludedRoots = [];
    const files = walkFiles(root, { registry, excludedRoots }).map(file => file.relativePath);
    expect(files).toEqual([
      'ambient/sensors/room.jsonl',
      'manual/config.json',
      'primary/config.json',
      'primary/photos/a.jpg',
      'primary/sensors/day.jsonl',
      'terrariums.json'
    ]);
    expect(excludedRoots).toEqual(expect.arrayContaining([
      { root: 'auth/', reason: 'auth-safety-checklist-state' },
      { root: 'setup-token.txt', reason: 'auth-safety-checklist-state' },
      { root: 'safety-acceptance.json', reason: 'auth-safety-checklist-state' },
      { root: 'onboarding-checklist.json', reason: 'auth-safety-checklist-state' },
      { root: 'scripts/', reason: 'operational-scripts' },
      { root: '.venv/', reason: 'virtualenv' },
      { root: 'cache/', reason: 'cache' },
      { root: 'staging_photos/', reason: 'staging-photos' },
      { root: 'misc/', reason: 'misc-root' },
      { root: 'observations/', reason: 'legacy-root-observations' },
      { root: 'diagnoses/', reason: 'legacy-root-diagnoses' },
      { root: '.hidden/', reason: 'hidden-operational-root' },
      { root: 'tmp/', reason: 'temporary-root' },
      { root: 'unknown/', reason: 'not-listed-in-terrariums-json' },
      { root: 'root-notes.md', reason: 'root-file-not-in-backup-scope' },
      { root: 'linked-primary', reason: 'symbolic-link' },
      { root: 'primary/scripts/', reason: 'operational-scripts' },
      { root: 'primary/venv/', reason: 'virtualenv' },
      { root: 'primary/__pycache__/', reason: 'bytecode-cache' },
      { root: 'primary/.ruff_cache/', reason: 'tool-cache' }
    ]));
    expect(walkFiles(root).map(file => file.relativePath)).toEqual(['terrariums.json']);
    expect(walkFiles(path.join(root, 'missing'), { registry })).toEqual([]);
    expect(walkFiles()).toEqual([]);
  });

  test('keeps reserved operational roots excluded even if listed as registry ids', () => {
    const root = tempDir();
    const poisonedRegistry = { terrariums: [{ id: 'scripts', name: 'Scripts' }] };
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(poisonedRegistry));
    writeFile(path.join(root, 'scripts', 'analyze_enclosure.py'), 'print("bad")');
    const excludedRoots = [];
    expect(walkFiles(root, { registry: poisonedRegistry, excludedRoots }).map(file => file.relativePath)).toEqual(['terrariums.json']);
    expect(excludedRoots).toContainEqual({ root: 'scripts/', reason: 'operational-scripts' });
  });

  test('builds a manifest without raw auth/secret entries', () => {
    const manifest = buildBackupManifest({
      registry,
      generatedAt: '2026-01-01T00:00:00.000Z',
      excludedRoots: [{ root: 'scripts/', reason: 'operational-scripts' }],
      files: [{ relativePath: 'primary/config.json', size: 2, sha256: 'abc' }]
    });
    expect(manifest).toMatchObject({
      format: 'terrarium-tracker-backup',
      version: BACKUP_FORMAT_VERSION,
      generated_at: '2026-01-01T00:00:00.000Z',
      default_terrarium: 'primary'
    });
    expect(manifest.terrariums.find(t => t.id === 'primary')).toMatchObject({ has_camera: true, has_sensors: true });
    expect(buildBackupManifest().default_terrarium).toBeNull();
    expect(buildBackupManifest({ registry: { terrariums: [{ id: 'unnamed' }] } }).terrariums[0]).toMatchObject({
      name: 'unnamed',
      has_camera: true,
      has_sensors: true,
      role: 'animal'
    });
    expect(manifest.exclusions).toContain('auth-protected-paths');
    expect(manifest.exclusions).toContain('non-registry-root-paths');
    expect(manifest.excluded_roots).toEqual([{ root: 'scripts/', reason: 'operational-scripts' }]);
    expect(buildBackupManifest({ excludedRoots: null }).excluded_roots).toEqual([]);
    expect(JSON.stringify(manifest)).not.toContain('setup-token');
  });

  test('creates a ZIP archive with manifest and selected files', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry));
    writeFile(path.join(root, 'setup-token.txt'), 'secret');
    writeFile(path.join(root, 'safety-acceptance.json'), '{"accepted":true}');
    writeFile(path.join(root, 'onboarding-checklist.json'), '{"acknowledged":["safety-language-reviewed"]}');
    writeFile(path.join(root, 'scripts', 'maintenance.js'), 'console.log("skip");');
    writeFile(path.join(root, 'staging_photos', 'queued.jpg'), 'jpg');
    writeFile(path.join(root, 'unknown', 'config.json'), '{}');
    writeFile(path.join(root, 'primary', 'config.json'), '{"ok":true}');
    writeFile(path.join(root, 'primary', 'scripts', 'maintenance.py'), 'print("skip")');
    writeFile(path.join(root, 'primary', 'maintenance.js'), 'console.log("skip");');
    writeFile(path.join(root, 'manual', 'photos', 'skip.jpg'), 'jpg');

    const archive = await createBackupArchive({
      notesDir: root,
      registry,
      generatedAt: '2026-01-01T00:00:00.000Z'
    });
    expect(archive.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(archive.manifest.files.map(file => file.path)).toEqual([
      'notes/terrariums.json',
      'notes/manual/photos/skip.jpg',
      'notes/primary/config.json'
    ]);
    const entries = await listZipEntries(archive.buffer);
    expect(entries.map(entry => entry.name).sort()).toEqual([
      BACKUP_MANIFEST_ENTRY,
      'notes/manual/photos/skip.jpg',
      'notes/primary/config.json',
      'notes/terrariums.json'
    ]);
    const manifest = JSON.parse((await readZipEntryBuffer(archive.buffer, BACKUP_MANIFEST_ENTRY)).toString('utf8'));
    expect(manifest.files[0].sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(manifest.excluded_roots).toEqual(expect.arrayContaining([
      { root: 'scripts/', reason: 'operational-scripts' },
      { root: 'staging_photos/', reason: 'staging-photos' },
      { root: 'unknown/', reason: 'not-listed-in-terrariums-json' }
    ]));
    await expect(readZipEntryBuffer(archive.buffer, 'notes/setup-token.txt')).rejects.toMatchObject({ code: 'ENTRY_NOT_FOUND' });
    await expect(readZipEntryBuffer(archive.buffer, 'notes/safety-acceptance.json')).rejects.toMatchObject({ code: 'ENTRY_NOT_FOUND' });
    await expect(readZipEntryBuffer(archive.buffer, 'notes/onboarding-checklist.json')).rejects.toMatchObject({ code: 'ENTRY_NOT_FOUND' });
    await expect(readZipEntryBuffer(archive.buffer, 'notes/scripts/maintenance.js')).rejects.toMatchObject({ code: 'ENTRY_NOT_FOUND' });
    await expect(readZipEntryBuffer(archive.buffer, 'notes/staging_photos/queued.jpg')).rejects.toMatchObject({ code: 'ENTRY_NOT_FOUND' });
    await expect(readZipEntryBuffer(archive.buffer, 'notes/unknown/config.json')).rejects.toMatchObject({ code: 'ENTRY_NOT_FOUND' });
    await expect(readZipEntryBuffer(archive.buffer, 'notes/primary/scripts/maintenance.py')).rejects.toMatchObject({ code: 'ENTRY_NOT_FOUND' });
    await expect(readZipEntryBuffer(archive.buffer, 'notes/primary/maintenance.js')).rejects.toMatchObject({ code: 'ENTRY_NOT_FOUND' });
  });

  test('archives sanitized observation logs without pending candidate sightings', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry));
    writeFile(path.join(root, 'primary', 'observations', '2026-07-07-observations.jsonl'), [
      JSON.stringify({ image: '/frames/confirmed.jpg', resident_sighted: true, resident_confirmed: true }),
      JSON.stringify({ image: '/frames/pending.jpg', resident_sighted: true })
    ].join('\n') + '\n');
    writeFile(path.join(root, 'primary', 'observations', '2026-07-08-observations.jsonl'), JSON.stringify({ image: '/frames/pending-only.jpg', resident_sighted: true }) + '\n');

    const archive = await createBackupArchive({ notesDir: root, registry });

    expect(archive.manifest.files.map(file => file.path)).toContain('notes/primary/observations/2026-07-07-observations.jsonl');
    expect(archive.manifest.files.map(file => file.path)).not.toContain('notes/primary/observations/2026-07-08-observations.jsonl');
    const restoredLog = (await readZipEntryBuffer(archive.buffer, 'notes/primary/observations/2026-07-07-observations.jsonl')).toString('utf8');
    expect(restoredLog).toContain('confirmed.jpg');
    expect(restoredLog).not.toContain('pending.jpg');
    await expect(readZipEntryBuffer(archive.buffer, 'notes/primary/observations/2026-07-08-observations.jsonl')).rejects.toMatchObject({ code: 'ENTRY_NOT_FOUND' });
  });

  test('reports backup archive progress using archive-relative paths only', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry));
    writeFile(path.join(root, 'primary', 'config.json'), '{"ok":true}');
    writeFile(path.join(root, 'auth', 'local-auth.json'), '{}');
    const progress = [];

    const archive = await createBackupArchive({
      notesDir: root,
      registry,
      generatedAt: '2026-01-01T00:00:00.000Z',
      onProgress: event => progress.push({ ...event, excludedRoots: [...(event.excludedRoots || [])] })
    });

    expect(archiveRelativePath({ relativePath: 'primary/config.json' })).toBe('notes/primary/config.json');
    expect(progress.map(event => event.phase)).toEqual(expect.arrayContaining(['scanning', 'hashing', 'archiving']));
    expect(progress.some(event => event.currentItem === 'notes/primary/config.json')).toBe(true);
    expect(progress.every(event => !JSON.stringify(event).includes(root))).toBe(true);
    const archiving = progress.find(event => event.phase === 'archiving');
    expect(archiving).toMatchObject({
      filesProcessed: 2,
      filesTotal: 2,
      bytesTotal: Buffer.byteLength(JSON.stringify(archive.manifest, null, 2)),
      currentItem: BACKUP_MANIFEST_ENTRY
    });
    expect(archiving.excludedRoots).toEqual([{ root: 'auth/', reason: 'not-listed-in-terrariums-json' }]);
  });

  test('excludes auth.db and auth sidecar files from the backup archive', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry));
    writeFile(path.join(root, 'primary', 'config.json'), '{"ok":true}');
    fs.mkdirSync(path.join(root, 'auth'), { recursive: true, mode: 0o700 });
    writeFile(path.join(root, 'auth', 'auth.db'), 'sqlite data');
    writeFile(path.join(root, 'auth', 'local-auth.json'), '{}');
    writeFile(path.join(root, 'auth', 'legacy-import-staging.json'), '{}');
    writeFile(path.join(root, 'auth', 'oracle-providers.json'), '{}');
    writeFile(path.join(root, 'auth', 'oracle-ledger.json'), '{}');
    writeFile(path.join(root, 'setup-token.txt'), 'secret');

    const archive = await createBackupArchive({ notesDir: root, registry });
    const entries = await listZipEntries(archive.buffer);
    const names = entries.map(entry => entry.name);
    expect(names).toContain('notes/primary/config.json');
    expect(names).toContain('notes/terrariums.json');
    expect(names).not.toContain('notes/auth/auth.db');
    expect(names).not.toContain('notes/auth/local-auth.json');
    expect(names).not.toContain('notes/auth/legacy-import-staging.json');
    expect(names).not.toContain('notes/auth/oracle-providers.json');
    expect(names).not.toContain('notes/auth/oracle-ledger.json');
    expect(names).not.toContain('notes/setup-token.txt');
    expect(archive.manifest.excluded_roots).toEqual(expect.arrayContaining([
      { root: 'auth/', reason: 'not-listed-in-terrariums-json' },
      { root: 'setup-token.txt', reason: 'root-file-not-in-backup-scope' }
    ]));
  });

  test('rejects missing registry bytes or an empty registry instead of producing a V1 fallback', async () => {
    await expect(createBackupArchive({ notesDir: path.join(tempDir(), 'missing'), registry })).rejects.toMatchObject({ code: 'BACKUP_V2_MANIFEST_INVALID' });
    await expect(createBackupArchive()).rejects.toMatchObject({ code: 'BACKUP_EXPORT_STAGING_UNSAFE' });
  });

  test('snapshotBaselineFiles supports stageBaseline callbacks for JSON+Markdown, care files, and legacy Markdown-only roots', async () => {
    const { snapshotBaselineFiles } = require('../lib/backup-export');
    const root = tempDir();
    const dualRegistry = {
      default_terrarium: 'primary',
      terrariums: [
        { id: 'primary', name: 'Primary', role: 'animal', has_camera: true, has_sensors: true },
        { id: 'legacy-md', name: 'Legacy MD', role: 'animal', has_camera: true, has_sensors: true }
      ]
    };
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(dualRegistry));
    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{"schema_version":2}');
    writeFile(path.join(root, 'primary', 'enclosure_baseline.txt'), '# Primary\n');
    writeFile(path.join(root, 'primary', 'care', 'resident-weights.jsonl'), '{"weight_g":42}\n');
    writeFile(path.join(root, 'legacy-md', 'enclosure_baseline.txt'), '# Legacy Markdown Only\n');

    const staged = [];
    const result = await snapshotBaselineFiles([], root, {
      buffer: false,
      registry: dualRegistry,
      stageBaseline: async file => {
        staged.push(file.relativePath);
        return { ...file, staged: true };
      }
    });

    expect(staged.sort()).toEqual([
      'legacy-md/enclosure_baseline.txt',
      'primary/care/resident-weights.jsonl',
      'primary/enclosure_baseline.json',
      'primary/enclosure_baseline.txt'
    ]);
    expect(result.every(item => item.staged === true)).toBe(true);
  });

  // BW-00 (docs/projects/project-blue-whale.md) characterizes and freezes the current v1
  // candidate-row filtering behavior of backupContentForFile() *before* any Blue Whale manifest
  // v2 refactor. These tests intentionally lock known v1 discrepancies (whole-file blank-line
  // omission and final-newline normalization) so a future v2 implementation cannot silently
  // carry them forward -- see docs/backup-restore-semantics.md, "Manifest v1 freeze" and
  // "Manifest v2 forward-compatibility requirements". Nested under the outer describe so these
  // tests share its afterEach temp-directory cleanup.
  describe('BW-00: backup-export v1 characterization freeze', () => {
    const fixturesDir = path.join(__dirname, 'fixtures', 'backup-export');

    test('fixture provenance manifest matches the checked-in fixture bytes', () => {
      const manifest = JSON.parse(fs.readFileSync(path.join(fixturesDir, 'fixture-manifest.json'), 'utf8'));
      expect(manifest.fixtures.length).toBeGreaterThan(0);
      for (const fixture of manifest.fixtures) {
        const bytes = fs.readFileSync(path.join(fixturesDir, fixture.asset));
        expect(crypto.createHash('sha256').update(bytes).digest('hex')).toBe(fixture.sha256);
      }
    });

    test('real-shaped sanitized fixture: source stays byte-identical and the exact v1 survivor set is locked', () => {
      const root = tempDir();
      const fixturePath = path.join(fixturesDir, '2026-06-01-observations.jsonl');
      const obsPath = path.join(root, 'primary', 'observations', '2026-06-01-observations.jsonl');
      fs.mkdirSync(path.dirname(obsPath), { recursive: true });
      fs.copyFileSync(fixturePath, obsPath);
      const before = fs.readFileSync(obsPath);

      const kept = backupContentForFile({ filePath: obsPath, relativePath: 'primary/observations/2026-06-01-observations.jsonl' }).toString('utf8');

      // backupContentForFile() must only read the source file, never rewrite it.
      expect(fs.readFileSync(obsPath).equals(before)).toBe(true);
      expect(fs.readFileSync(fixturePath).equals(before)).toBe(true);

      // Derive the expected survivor set directly from the fixture's raw lines by index, rather
      // than re-deriving it from backupContentForFile itself, so this test fails if the set of
      // rows the current implementation keeps or drops ever changes.
      const rawLines = before.toString('utf8').split('\n');
      // 0=confirmed (kept), 1=blank (dropped), 2=unconfirmed candidate (dropped by policy),
      // 3=malformed/truncated JSON (kept -- can't be classified), 4=false positive (kept),
      // 5=blank (dropped), 6=confirmed via unscoped feedback (kept).
      expect(rawLines).toHaveLength(8); // 7 content lines + trailing empty string from the final "\n"
      const expectedKept = `${[rawLines[0], rawLines[3], rawLines[4], rawLines[6]].join('\n')}\n`;
      expect(kept).toBe(expectedKept);

      // Both blank lines are dropped. The second sits between two kept rows, proving that v1
      // removes blanks regardless of candidate context; this is not a v2 requirement.
      expect(kept.split('\n').filter(line => line.trim() === '')).toEqual(['']);
    });

    test('clean-day fixture with no blank/malformed/candidate rows round-trips byte-for-byte', () => {
      const root = tempDir();
      const fixturePath = path.join(fixturesDir, '2026-06-02-observations.jsonl');
      const obsPath = path.join(root, 'primary', 'observations', '2026-06-02-observations.jsonl');
      fs.mkdirSync(path.dirname(obsPath), { recursive: true });
      fs.copyFileSync(fixturePath, obsPath);
      const before = fs.readFileSync(obsPath);

      const kept = backupContentForFile({ filePath: obsPath, relativePath: 'primary/observations/2026-06-02-observations.jsonl' });

      expect(kept.equals(before)).toBe(true);
      expect(fs.readFileSync(obsPath).equals(before)).toBe(true);
    });

    test('uses legacy resident aliases and boolean-like values when classifying candidates', () => {
      const root = tempDir();
      const obsPath = path.join(root, 'primary', 'observations', '2026-06-03-observations.jsonl');
      const legacyPrefix = 'ab' + 'ronia';
      const candidate = JSON.stringify({ [`${legacyPrefix}_sighted`]: 'yes' });
      const confirmed = JSON.stringify({
        [`${legacyPrefix}_sighted`]: 'true',
        [`${legacyPrefix}_confirmed`]: '1'
      });
      const source = `${candidate}\n${confirmed}\n`;
      writeFile(obsPath, source);

      const kept = backupContentForFile({
        filePath: obsPath,
        relativePath: 'primary/observations/2026-06-03-observations.jsonl'
      });

      expect(kept.toString('utf8')).toBe(`${confirmed}\n`);
      expect(fs.readFileSync(obsPath, 'utf8')).toBe(source);
    });

    test('retains malformed invalid-UTF-8 text only after v1 replacement-character decoding', () => {
      const root = tempDir();
      const obsPath = path.join(root, 'primary', 'observations', '2026-06-04-observations.jsonl');
      const confirmed = JSON.stringify({ resident_sighted: true, resident_confirmed: true });
      const source = Buffer.concat([
        Buffer.from(`${confirmed}\n{"truncated":"`, 'utf8'),
        Buffer.from([0xc3]),
        Buffer.from('\n', 'utf8')
      ]);
      writeFile(obsPath, source);

      const kept = backupContentForFile({
        filePath: obsPath,
        relativePath: 'primary/observations/2026-06-04-observations.jsonl'
      });

      expect(kept).toEqual(Buffer.from(`${confirmed}\n{"truncated":"\uFFFD\n`, 'utf8'));
      expect(kept.equals(source)).toBe(false);
      expect(fs.readFileSync(obsPath)).toEqual(source);
    });

    test('full archive pipeline preserves the real-shaped fixture survivor set and never touches the source directory', async () => {
      const root = tempDir();
      const fixturePath = path.join(fixturesDir, '2026-06-01-observations.jsonl');
      const obsRelative = 'primary/observations/2026-06-01-observations.jsonl';
      const obsPath = path.join(root, obsRelative);
      fs.mkdirSync(path.dirname(obsPath), { recursive: true });
      fs.copyFileSync(fixturePath, obsPath);
      writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry));
      const before = fs.readFileSync(obsPath);

      const archive = await createLegacyV1BackupFixture({ notesDir: root, registry });

      expect(fs.readFileSync(obsPath).equals(before)).toBe(true);
      expect(archive.manifest.files.map(file => file.path)).toContain(`notes/${obsRelative}`);
      const restored = (await readZipEntryBuffer(archive.buffer, `notes/${obsRelative}`)).toString('utf8');
      const rawLines = before.toString('utf8').split('\n');
      expect(restored).toBe(`${[rawLines[0], rawLines[3], rawLines[4], rawLines[6]].join('\n')}\n`);
    });

    test('drops a blank line even when neither neighbor is a dropped candidate row', () => {
      const root = tempDir();
      const obsPath = path.join(root, 'primary', 'observations', '2026-07-01-observations.jsonl');
      const rowA = JSON.stringify({ image: '/frames/a.jpg', resident_sighted: true, resident_confirmed: true });
      const rowB = JSON.stringify({ image: '/frames/b.jpg', resident_sighted: false, resident_confirmed: false });
      // Neither rowA nor rowB is a pending candidate -- the blank line between two already-kept
      // rows carries no candidate content, yet v1 removes it anyway.
      writeFile(obsPath, `${rowA}\n\n${rowB}\n`);

      const kept = backupContentForFile({ filePath: obsPath, relativePath: 'primary/observations/2026-07-01-observations.jsonl' }).toString('utf8');

      // v1 characterization only: manifest v2's selective candidate filtering must NOT
      // replicate this. See docs/backup-restore-semantics.md, "Manifest v2 forward-compatibility
      // requirements".
      expect(kept).toBe(`${rowA}\n${rowB}\n`);
    });

    test('adds a trailing newline the source did not have', () => {
      const root = tempDir();
      const obsPath = path.join(root, 'primary', 'observations', '2026-07-02-observations.jsonl');
      const rowA = JSON.stringify({ image: '/frames/a.jpg', resident_sighted: true, resident_confirmed: true });
      const rowB = JSON.stringify({ image: '/frames/b.jpg', resident_sighted: false, resident_confirmed: false });
      writeFile(obsPath, `${rowA}\n${rowB}`); // no trailing newline in the source
      expect(fs.readFileSync(obsPath, 'utf8').endsWith('\n')).toBe(false);

      const kept = backupContentForFile({ filePath: obsPath, relativePath: 'primary/observations/2026-07-02-observations.jsonl' }).toString('utf8');

      // v1 characterization only: the source's final-newline state (absent, here) is not
      // preserved. Manifest v2 must preserve it exactly instead of always appending one "\n".
      expect(kept).toBe(`${rowA}\n${rowB}\n`);
    });

    test('treats whitespace-only lines as blank and collapses multiple trailing blank lines to a single newline', () => {
      const root = tempDir();
      const obsPath = path.join(root, 'primary', 'observations', '2026-07-03-observations.jsonl');
      const rowA = JSON.stringify({ image: '/frames/a.jpg', resident_sighted: true, resident_confirmed: true });
      writeFile(obsPath, `${rowA}\n   \n\n\n`);

      const kept = backupContentForFile({ filePath: obsPath, relativePath: 'primary/observations/2026-07-03-observations.jsonl' }).toString('utf8');

      expect(kept).toBe(`${rowA}\n`);
    });
  });
});
