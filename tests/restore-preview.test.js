'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createZipBuffer, sha256Hex } = require('../lib/archive-helper');
const { BACKUP_MANIFEST_ENTRY, BACKUP_FORMAT_VERSION, buildBackupManifest } = require('../lib/backup-export');
const {
  RestorePreviewError,
  decodeBackupBase64,
  validateManifest,
  readBackupManifest,
  fileTargetPath,
  assertRestoreManifestPathAllowed,
  verifyManifestChecksums,
  roomReferenceChanges,
  validateRestoreTerrariumIds,
  buildRestorePreview,
  effectiveBaselineManifestFiles
} = require('../lib/restore-preview');
const { trackTempDir, cleanupTempDirs } = require('./temp-dir-cleanup')(fs);

// Canonical frozen backup wire format, derived from the export manifest builder
// rather than re-declaring the literal in this file.
const BACKUP_WIRE_FORMAT = buildBackupManifest().format;

afterAll(cleanupTempDirs);

test('filters baseline archive members to the effective restorable generation', () => {
  const marker = { path: 'notes/a/enclosure_baseline.txt.regeneration-required' };
  const json = { path: 'notes/a/enclosure_baseline.json' };
  const markdown = { path: 'notes/a/enclosure_baseline.txt' };
  const config = { path: 'notes/a/config.json' };
  expect(effectiveBaselineManifestFiles([marker, config])).toEqual([config]);
  expect(effectiveBaselineManifestFiles([json, markdown, marker, config])).toEqual([config, json]);
  expect(effectiveBaselineManifestFiles([markdown, config])).toEqual([config, markdown]);
  expect(effectiveBaselineManifestFiles([json, markdown, config])).toEqual([config, json, markdown]);
});

test('rejects a marker-only baseline path under an auth-protected root before filtering', async () => {
  const marker = Buffer.from('pending');
  const manifest = { format: 'terrarium-tracker-backup', version: BACKUP_FORMAT_VERSION, terrariums: [], files: [{ path: 'notes/auth/enclosure_baseline.txt.regeneration-required', size: marker.length, sha256: sha256Hex(marker) }] };
  const archive = await createZipBuffer([{ name: BACKUP_MANIFEST_ENTRY, content: JSON.stringify(manifest) }, { name: manifest.files[0].path, buffer: marker }]);
  await expect(buildRestorePreview({ buffer: archive.buffer, notesDir: tempDir(), existingRegistry: {} }))
    .rejects.toMatchObject({ code: 'UNSUPPORTED_MANIFEST_PATH' });
});

test('rejects a registry publication journal from restore manifests', () => {
  expect(() => assertRestoreManifestPathAllowed('notes/terrariums.json.publication-journal', {
    terrariums: []
  })).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_MANIFEST_PATH' }));
});

function tempDir() {
  return trackTempDir(path.join(os.tmpdir(), 'restore-preview-'));
}

async function sampleArchive({ badChecksum = false } = {}) {
  const config = Buffer.from('{"ok":true}', 'utf8');
  const manifest = {
    format: 'terrarium-tracker-backup',
    version: BACKUP_FORMAT_VERSION,
    default_terrarium: 'primary',
    terrariums: [
      { id: 'primary', name: 'Primary', role: 'animal' },
      { id: 'ambient', name: 'Room Reference', role: 'reference' }
    ],
    files: [
      { path: 'notes/primary/config.json', size: config.length, sha256: badChecksum ? 'bad' : sha256Hex(config) }
    ]
  };
  return createZipBuffer([
    { name: BACKUP_MANIFEST_ENTRY, content: JSON.stringify(manifest, null, 2) },
    { name: 'notes/primary/config.json', buffer: config }
  ]);
}

describe('restore-preview', () => {
  test('decodes base64 archives and rejects missing input', () => {
    expect(new RestorePreviewError('x', 'CODE')).toMatchObject({ name: 'RestorePreviewError', code: 'CODE', message: 'x' });
    expect(decodeBackupBase64(Buffer.from('x').toString('base64')).toString()).toBe('x');
    expect(() => decodeBackupBase64('')).toThrow(RestorePreviewError);
  });

  test('validates backup manifests', () => {
    expect(validateManifest({ format: 'terrarium-tracker-backup', version: BACKUP_FORMAT_VERSION }).version).toBe(BACKUP_FORMAT_VERSION);
    expect(() => validateManifest({ format: 'other', version: 1 })).toThrow('supported Gaia Terrarium Tracker backup');
    expect(() => validateManifest(null)).toThrow(RestorePreviewError);
  });

  test('reads manifest and verifies checksums', async () => {
    const archive = await sampleArchive();
    const manifest = await readBackupManifest(archive.buffer);
    expect(manifest.terrariums).toHaveLength(2);
    await expect(verifyManifestChecksums(archive.buffer, manifest)).resolves.toEqual([
      expect.objectContaining({ path: 'notes/primary/config.json', ok: true })
    ]);
    await expect(verifyManifestChecksums(archive.buffer, {})).resolves.toEqual([]);
  });

  test('captures baseline JSON existence and hash in the restore preview', async () => {
    const root = tempDir(); const target = path.join(root, 'primary', 'enclosure_baseline.json');
    fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, 'current');
    const incoming = Buffer.from('{"resident":{"id":"incoming"}}');
    const manifest = { format: 'terrarium-tracker-backup', version: BACKUP_FORMAT_VERSION, terrariums: [{ id: 'primary' }], files: [{ path: 'notes/primary/enclosure_baseline.json', size: incoming.length, sha256: sha256Hex(incoming) }] };
    const archive = await createZipBuffer([{ name: BACKUP_MANIFEST_ENTRY, content: JSON.stringify(manifest) }, { name: manifest.files[0].path, buffer: incoming }]);
    const preview = await buildRestorePreview({ buffer: archive.buffer, notesDir: root, existingRegistry: { terrariums: [{ id: 'primary' }] } });
    expect(preview.files[0].baseline_json_snapshot).toEqual({ exists: true, sha256: sha256Hex(Buffer.from('current')) });
  });

  test('propagates baseline JSON snapshot read failures', async () => {
    const root = tempDir(); const incoming = Buffer.from('{"resident":{"id":"incoming"}}');
    const manifest = { format: 'terrarium-tracker-backup', version: BACKUP_FORMAT_VERSION, terrariums: [{ id: 'primary' }], files: [{ path: 'notes/primary/enclosure_baseline.json', size: incoming.length, sha256: sha256Hex(incoming) }] };
    const archive = await createZipBuffer([{ name: BACKUP_MANIFEST_ENTRY, content: JSON.stringify(manifest) }, { name: manifest.files[0].path, buffer: incoming }]);
    const originalRead = fs.readFileSync; const target = path.join(root, 'primary', 'enclosure_baseline.json');
    const spy = jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...args) => {
      if (file === target) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return originalRead.call(fs, file, ...args);
    });
    try {
      await expect(buildRestorePreview({ buffer: archive.buffer, notesDir: root, existingRegistry: { terrariums: [{ id: 'primary' }] } })).rejects.toThrow('denied');
    } finally { spy.mockRestore(); }
  });

  test('rejects unsupported manifest paths', () => {
    expect(fileTargetPath('/notes', 'notes/primary/config.json')).toBe(path.join('/notes', 'primary', 'config.json'));
    expect(() => fileTargetPath('/notes', 'auth/auth.db')).toThrow(RestorePreviewError);
    expect(() => assertRestoreManifestPathAllowed(null, {})).toThrow(RestorePreviewError);
    expect(() => assertRestoreManifestPathAllowed('', {})).toThrow(RestorePreviewError);
    expect(() => assertRestoreManifestPathAllowed('notes/')).toThrow(RestorePreviewError);
    expect(() => assertRestoreManifestPathAllowed('notes//scripts/analyze_enclosure.py', { terrariums: [{ id: '' }] })).toThrow(RestorePreviewError);
    expect(() => assertRestoreManifestPathAllowed('notes/primary//config.json', { terrariums: [{ id: 'primary' }] })).toThrow(RestorePreviewError);
    expect(() => assertRestoreManifestPathAllowed('notes/primary/../scripts/x.py', { terrariums: [{ id: 'primary' }] })).toThrow(RestorePreviewError);
    expect(() => fileTargetPath('/notes', 'notes//scripts/analyze_enclosure.py')).toThrow(RestorePreviewError);
    expect(() => fileTargetPath('/notes', 'notes/primary\\config.json')).toThrow(RestorePreviewError);
    expect(() => assertRestoreManifestPathAllowed('notes/primary\\config.json', { terrariums: [{ id: 'primary' }] })).toThrow(RestorePreviewError);
    expect(() => assertRestoreManifestPathAllowed('notes/primary/config.json')).toThrow(RestorePreviewError);
    expect(() => assertRestoreManifestPathAllowed('notes/setup-token.txt', {})).toThrow(RestorePreviewError);
    expect(() => assertRestoreManifestPathAllowed('notes/.hidden/state.json', { terrariums: [{ id: '.hidden' }] })).toThrow(RestorePreviewError);
    expect(() => assertRestoreManifestPathAllowed('notes/tmp/work.json', { terrariums: [{ id: 'tmp' }] })).toThrow(RestorePreviewError);
    expect(() => assertRestoreManifestPathAllowed('notes/Scripts/analyze_enclosure.py', { terrariums: [{ id: 'Scripts' }] })).toThrow(RestorePreviewError);
    expect(() => assertRestoreManifestPathAllowed('notes/Auth/auth.db', { terrariums: [{ id: 'Auth' }] })).toThrow(RestorePreviewError);
    expect(() => assertRestoreManifestPathAllowed('notes/unknown/config.json', { terrariums: [{ id: 'primary' }] })).toThrow(RestorePreviewError);
    expect(() => assertRestoreManifestPathAllowed('notes/primary/config.json', { terrariums: [{ id: 'auth' }] })).toThrow(RestorePreviewError);
    expect(() => assertRestoreManifestPathAllowed('notes/primary/scripts/maintenance.py', { terrariums: [{ id: 'primary' }] })).toThrow(RestorePreviewError);
    expect(() => assertRestoreManifestPathAllowed('notes/primary/tests/report.test.js', { terrariums: [{ id: 'primary' }] })).toThrow(RestorePreviewError);
    expect(() => assertRestoreManifestPathAllowed('notes/primary/venv/pyvenv.cfg', { terrariums: [{ id: 'primary' }] })).toThrow(RestorePreviewError);
    expect(() => assertRestoreManifestPathAllowed('notes/primary/custom-environment/pyvenv.cfg', { terrariums: [{ id: 'primary' }] })).toThrow(RestorePreviewError);
    expect(() => assertRestoreManifestPathAllowed('notes/primary/__pycache__/tool.pyc', { terrariums: [{ id: 'primary' }] })).toThrow(RestorePreviewError);
    expect(() => assertRestoreManifestPathAllowed('notes/primary/maintenance.py', { terrariums: [{ id: 'primary' }] })).toThrow(RestorePreviewError);
    expect(() => assertRestoreManifestPathAllowed('notes/primary/config.json', { terrariums: [{ name: 'Missing id' }] })).toThrow(RestorePreviewError);
    expect(() => assertRestoreManifestPathAllowed('notes/primary/config.json', { terrariums: [null, { id: 'primary' }] })).not.toThrow();
    expect(assertRestoreManifestPathAllowed('notes/primary/config.json', { terrariums: [{ id: 'primary' }] })).toBe(true);
    expect(() => validateRestoreTerrariumIds({ terrariums: [{ id: 'scripts' }] })).toThrow(RestorePreviewError);
    expect(() => validateRestoreTerrariumIds({ terrariums: [{ id: 'auth' }] })).toThrow(RestorePreviewError);
    expect(() => validateRestoreTerrariumIds({ terrariums: [{ id: 'Scripts' }] })).toThrow(RestorePreviewError);
    expect(() => validateRestoreTerrariumIds({ terrariums: [{ id: 'Auth' }] })).toThrow(RestorePreviewError);
    expect(() => validateRestoreTerrariumIds({ terrariums: [{ id: '' }] })).toThrow(RestorePreviewError);
    expect(() => validateRestoreTerrariumIds({ terrariums: [{ id: '../scripts' }] })).toThrow(RestorePreviewError);
    expect(() => validateRestoreTerrariumIds({ terrariums: [{ name: 'Missing id' }] })).toThrow(RestorePreviewError);
    expect(validateRestoreTerrariumIds({ terrariums: [null, { id: 'primary' }] })).toBe(true);
    expect(validateRestoreTerrariumIds({ terrariums: [{ id: 'primary' }] })).toBe(true);
    expect(validateRestoreTerrariumIds()).toBe(true);
  });

  test('reports Room Reference changes separately', () => {
    expect(roomReferenceChanges({ terrariums: [{ id: 'ambient', role: 'reference' }, { id: 'primary' }] }))
      .toEqual([{ id: 'ambient', name: 'ambient', role: 'reference' }]);
    expect(roomReferenceChanges()).toEqual([]);
  });

  test('builds a no-write dry-run preview with file conflicts and reference zone info', async () => {
    const archive = await sampleArchive();
    const notesDir = tempDir();
    fs.mkdirSync(path.join(notesDir, 'primary'), { recursive: true });
    fs.writeFileSync(path.join(notesDir, 'primary', 'config.json'), '{"existing":true}', 'utf8');
    const preview = await buildRestorePreview({
      buffer: archive.buffer,
      notesDir,
      existingRegistry: { terrariums: [{ id: 'primary' }] }
    });

    expect(preview).toMatchObject({
      source: 'restore_dry_run',
      live_writes_performed: false,
      checksum_verified: true
    });
    expect(preview.terrariums.find(t => t.id === 'primary')).toMatchObject({ action: 'conflict' });
    expect(preview.terrariums.find(t => t.id === 'ambient')).toMatchObject({ role: 'reference', action: 'create' });
    expect(preview.room_reference).toEqual([{ id: 'ambient', name: 'Room Reference', role: 'reference' }]);
    expect(preview.files).toEqual([expect.objectContaining({ path: 'notes/primary/config.json', action: 'replace_conflict', auth_protected: false })]);
    expect(preview.legacy_path_candidates).toEqual([]);
  });

  test('reports write and replace actions for terrarium-scoped files', async () => {
    const first = Buffer.from('one', 'utf8');
    const second = Buffer.from('two', 'utf8');
    const archive = await createZipBuffer([
      { name: BACKUP_MANIFEST_ENTRY, content: JSON.stringify({
        format: 'terrarium-tracker-backup',
        version: BACKUP_FORMAT_VERSION,
        terrariums: [{ id: 'primary', role: 'animal' }],
        files: [
          { path: 'notes/primary/existing.json', size: first.length, sha256: sha256Hex(first) },
          { path: 'notes/primary/new.json', size: second.length, sha256: sha256Hex(second) }
        ]
      }) },
      { name: 'notes/primary/existing.json', buffer: first },
      { name: 'notes/primary/new.json', buffer: second }
    ]);
    const notesDir = tempDir();
    fs.mkdirSync(path.join(notesDir, 'primary'), { recursive: true });
    fs.writeFileSync(path.join(notesDir, 'primary', 'existing.json'), 'old', 'utf8');
    const preview = await buildRestorePreview({ buffer: archive.buffer, notesDir });
    expect(preview.files).toEqual([
      expect.objectContaining({ path: 'notes/primary/existing.json', action: 'replace_conflict' }),
      expect.objectContaining({ path: 'notes/primary/new.json', action: 'write' })
    ]);
  });

  test('captures a per-observation-file compare-and-swap baseline (present, absent, and unreadable)', async () => {
    const obs = Buffer.from('{"image":"a.jpg"}\n', 'utf8');
    const obsRel = 'notes/primary/observations/2026-07-09-observations.jsonl';
    const archive = await createZipBuffer([
      { name: BACKUP_MANIFEST_ENTRY, content: JSON.stringify({
        format: 'terrarium-tracker-backup',
        version: BACKUP_FORMAT_VERSION,
        default_terrarium: 'primary',
        terrariums: [{ id: 'primary', name: 'Primary', role: 'animal' }],
        files: [{ path: obsRel, size: obs.length, sha256: sha256Hex(obs) }]
      }) },
      { name: obsRel, buffer: obs }
    ]);

    // Absent on disk → the baseline records non-existence so restore-apply can fail closed if it appears.
    const previewAbsent = await buildRestorePreview({ buffer: archive.buffer, notesDir: tempDir() });
    expect(previewAbsent.files[0]).toMatchObject({ path: obsRel, action: 'write', observation_baseline: { exists: false, sha256: null } });

    // Present on disk → the baseline records existence + the sha256 of the CURRENT (not archive) bytes.
    const dirPresent = tempDir();
    const onDisk = Buffer.from('{"image":"live.jpg"}\n', 'utf8');
    const target = path.join(dirPresent, 'primary', 'observations', '2026-07-09-observations.jsonl');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, onDisk);
    const previewPresent = await buildRestorePreview({ buffer: archive.buffer, notesDir: dirPresent });
    expect(previewPresent.files[0]).toMatchObject({ path: obsRel, action: 'replace_conflict', observation_baseline: { exists: true, sha256: sha256Hex(onDisk) } });

    // A non-ENOENT read failure must propagate (fail closed) rather than guess the baseline.
    const eacces = Object.assign(new Error('denied'), { code: 'EACCES' });
    const orig = fs.readFileSync;
    const spy = jest.spyOn(fs, 'readFileSync').mockImplementation((p, ...rest) => {
      if (String(p) === target) throw eacces;
      return orig.call(fs, p, ...rest);
    });
    try {
      await expect(buildRestorePreview({ buffer: archive.buffer, notesDir: dirPresent })).rejects.toMatchObject({ code: 'EACCES' });
    } finally {
      spy.mockRestore();
    }
  });

  test('handles empty manifests and defaults terrarium names/roles', async () => {
    const manifest = {
      format: 'terrarium-tracker-backup',
      version: BACKUP_FORMAT_VERSION,
      terrariums: [{ id: 'unnamed' }],
      files: []
    };
    const archive = await createZipBuffer([
      { name: BACKUP_MANIFEST_ENTRY, content: JSON.stringify(manifest) }
    ]);
    const preview = await buildRestorePreview({ buffer: archive.buffer, notesDir: tempDir() });
    expect(preview.files).toEqual([]);
    expect(preview.auth_exclusions).toEqual([]);
    expect(preview.terrariums).toEqual([expect.objectContaining({
      id: 'unnamed',
      name: 'unnamed',
      role: 'animal',
      action: 'create'
    })]);
  });

  test('handles manifests without terrariums or files arrays', async () => {
    const archive = await createZipBuffer([
      { name: BACKUP_MANIFEST_ENTRY, content: JSON.stringify({
        format: 'terrarium-tracker-backup',
        version: BACKUP_FORMAT_VERSION
      }) }
    ]);
    const preview = await buildRestorePreview({ buffer: archive.buffer, notesDir: tempDir() });
    expect(preview.terrariums).toEqual([]);
    expect(preview.files).toEqual([]);
  });

  test('marks registry file entries as registry merge actions', async () => {
    const registryBytes = Buffer.from('{"terrariums":[]}', 'utf8');
    const archive = await createZipBuffer([
      { name: BACKUP_MANIFEST_ENTRY, content: JSON.stringify({
        format: 'terrarium-tracker-backup',
        version: BACKUP_FORMAT_VERSION,
        files: [{ path: 'notes/terrariums.json', size: registryBytes.length, sha256: sha256Hex(registryBytes) }]
      }) },
      { name: 'notes/terrariums.json', buffer: registryBytes }
    ]);
    const preview = await buildRestorePreview({ buffer: archive.buffer, notesDir: tempDir() });
    expect(preview.files).toEqual([expect.objectContaining({
      path: 'notes/terrariums.json',
      action: 'registry_merge'
    })]);
  });

  test('rejects operational and auth-protected manifest paths in dry-run previews', async () => {
    const authState = Buffer.from('{}', 'utf8');
    const archive = await createZipBuffer([
      { name: BACKUP_MANIFEST_ENTRY, content: JSON.stringify({
        format: 'terrarium-tracker-backup',
        version: BACKUP_FORMAT_VERSION,
        terrariums: [],
        files: [{ path: 'notes/auth/local-auth.json', size: authState.length, sha256: sha256Hex(authState) }]
      }) },
      { name: 'notes/auth/local-auth.json', buffer: authState }
    ]);
    await expect(buildRestorePreview({ buffer: archive.buffer, notesDir: tempDir(), existingRegistry: { terrariums: 'bad' } }))
      .rejects.toMatchObject({ code: 'UNSUPPORTED_MANIFEST_PATH' });

    const scriptBytes = Buffer.from('print("bad")', 'utf8');
    const scriptArchive = await createZipBuffer([
      { name: BACKUP_MANIFEST_ENTRY, content: JSON.stringify({
        format: 'terrarium-tracker-backup',
        version: BACKUP_FORMAT_VERSION,
        terrariums: [{ id: 'primary', role: 'animal' }],
        files: [{ path: 'notes/scripts/analyze_enclosure.py', size: scriptBytes.length, sha256: sha256Hex(scriptBytes) }]
      }) },
      { name: 'notes/scripts/analyze_enclosure.py', buffer: scriptBytes }
    ]);
    await expect(buildRestorePreview({ buffer: scriptArchive.buffer, notesDir: tempDir() }))
      .rejects.toMatchObject({ code: 'UNSUPPORTED_MANIFEST_PATH' });

    const disguisedScriptArchive = await createZipBuffer([
      { name: BACKUP_MANIFEST_ENTRY, content: JSON.stringify({
        format: 'terrarium-tracker-backup',
        version: BACKUP_FORMAT_VERSION,
        terrariums: [{ id: 'scripts', role: 'animal' }],
        files: [{ path: 'notes/scripts/analyze_enclosure.py', size: scriptBytes.length, sha256: sha256Hex(scriptBytes) }]
      }) },
      { name: 'notes/scripts/analyze_enclosure.py', buffer: scriptBytes }
    ]);
    await expect(buildRestorePreview({ buffer: disguisedScriptArchive.buffer, notesDir: tempDir() }))
      .rejects.toMatchObject({ code: 'UNSUPPORTED_TERRARIUM_ID' });

    const emptyScriptsArchive = await createZipBuffer([
      { name: BACKUP_MANIFEST_ENTRY, content: JSON.stringify({
        format: 'terrarium-tracker-backup',
        version: BACKUP_FORMAT_VERSION,
        terrariums: [{ id: 'scripts', role: 'animal' }],
        files: []
      }) }
    ]);
    await expect(buildRestorePreview({ buffer: emptyScriptsArchive.buffer, notesDir: tempDir() }))
      .rejects.toMatchObject({ code: 'UNSUPPORTED_TERRARIUM_ID' });
  });

  test('blocks checksum mismatches', async () => {
    const archive = await sampleArchive({ badChecksum: true });
    await expect(buildRestorePreview({ buffer: archive.buffer, notesDir: tempDir() }))
      .rejects.toMatchObject({ code: 'CHECKSUM_MISMATCH' });
  });

  test('assertRestoreManifestPathAllowed rejects misplaced secrets in selective v2 manifests before writes', () => {
    const v2Manifest = {
      format: BACKUP_WIRE_FORMAT,
      version: 2,
      archive_scope: 'selective',
      terrariums: [{ id: 'primary', name: 'Primary', role: 'animal' }]
    };

    // Rejects .env, .env.<variant>, and directory subtrees
    expect(() => assertRestoreManifestPathAllowed('notes/primary/.env', v2Manifest))
      .toThrow(expect.objectContaining({ code: 'UNSUPPORTED_MANIFEST_PATH' }));
    expect(() => assertRestoreManifestPathAllowed('notes/primary/.ENV', v2Manifest))
      .toThrow(expect.objectContaining({ code: 'UNSUPPORTED_MANIFEST_PATH' }));
    expect(() => assertRestoreManifestPathAllowed('notes/primary/photos/.env.local', v2Manifest))
      .toThrow(expect.objectContaining({ code: 'UNSUPPORTED_MANIFEST_PATH' }));
    expect(() => assertRestoreManifestPathAllowed('notes/primary/.env/config.json', v2Manifest))
      .toThrow(expect.objectContaining({ code: 'UNSUPPORTED_MANIFEST_PATH' }));

    // Rejects .key, *.key, and directory subtrees
    expect(() => assertRestoreManifestPathAllowed('notes/primary/.key', v2Manifest))
      .toThrow(expect.objectContaining({ code: 'UNSUPPORTED_MANIFEST_PATH' }));
    expect(() => assertRestoreManifestPathAllowed('notes/primary/server.key', v2Manifest))
      .toThrow(expect.objectContaining({ code: 'UNSUPPORTED_MANIFEST_PATH' }));
    expect(() => assertRestoreManifestPathAllowed('notes/primary/residents/gecko-01/token.key', v2Manifest))
      .toThrow(expect.objectContaining({ code: 'UNSUPPORTED_MANIFEST_PATH' }));
    expect(() => assertRestoreManifestPathAllowed('notes/primary/.key/id_rsa', v2Manifest))
      .toThrow(expect.objectContaining({ code: 'UNSUPPORTED_MANIFEST_PATH' }));

    // Rejects .pem, *.pem, and directory subtrees
    expect(() => assertRestoreManifestPathAllowed('notes/primary/.pem', v2Manifest))
      .toThrow(expect.objectContaining({ code: 'UNSUPPORTED_MANIFEST_PATH' }));
    expect(() => assertRestoreManifestPathAllowed('notes/primary/certs/ca.pem', v2Manifest))
      .toThrow(expect.objectContaining({ code: 'UNSUPPORTED_MANIFEST_PATH' }));
    expect(() => assertRestoreManifestPathAllowed('notes/primary/certs/CERT.PEM', v2Manifest))
      .toThrow(expect.objectContaining({ code: 'UNSUPPORTED_MANIFEST_PATH' }));

    // Rejects support.log exact
    expect(() => assertRestoreManifestPathAllowed('notes/primary/support.log', v2Manifest))
      .toThrow(expect.objectContaining({ code: 'UNSUPPORTED_MANIFEST_PATH' }));
    expect(() => assertRestoreManifestPathAllowed('notes/primary/logs/SUPPORT.LOG', v2Manifest))
      .toThrow(expect.objectContaining({ code: 'UNSUPPORTED_MANIFEST_PATH' }));
    expect(() => assertRestoreManifestPathAllowed('notes/primary/support.log/subfile.txt', v2Manifest))
      .toThrow(expect.objectContaining({ code: 'UNSUPPORTED_MANIFEST_PATH' }));

    // Accepts legitimate files and suffix near-misses
    expect(assertRestoreManifestPathAllowed('notes/primary/config.json', v2Manifest)).toBe(true);
    expect(assertRestoreManifestPathAllowed('notes/primary/.environment', v2Manifest)).toBe(true);
    expect(assertRestoreManifestPathAllowed('notes/primary/my_support.log', v2Manifest)).toBe(true);
    expect(assertRestoreManifestPathAllowed('notes/primary/photos/monkey.jpg', v2Manifest)).toBe(true);
    expect(assertRestoreManifestPathAllowed('notes/terrariums.json', v2Manifest)).toBe(true);

    // Rejects non-registry root file and unlisted terrarium in selective v2 branch
    expect(() => assertRestoreManifestPathAllowed('notes/random.txt', v2Manifest))
      .toThrow(expect.objectContaining({ code: 'UNSUPPORTED_MANIFEST_PATH' }));
    expect(() => assertRestoreManifestPathAllowed('notes/unknown-enclosure/config.json', v2Manifest))
      .toThrow(expect.objectContaining({ code: 'UNSUPPORTED_MANIFEST_PATH' }));
    expect(assertRestoreManifestPathAllowed('notes/terrariums.json', { format: BACKUP_WIRE_FORMAT, version: 2, archive_scope: 'selective' })).toBe(true);
  });
});
