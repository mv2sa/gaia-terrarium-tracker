'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createZipBuffer, sha256Hex } = require('../lib/archive-helper');
const { parseSelectionRequest, buildSelectionPlan } = require('../lib/backup-v2-selection');
const { buildSelectiveManifest } = require('../lib/backup-manifest-v2');
const { classifyRestoreManifest } = require('../lib/restore-protected-preview');
const { buildSelectiveRestorePlan, validateSelectiveBaselines, buildSelectiveFilePreviewItem } = require('../lib/restore-job/selective');

describe('selective restore preflight storage and care failures', () => {
  let notesDir;
  beforeEach(() => {
    notesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'selective-safety-'));
    fs.mkdirSync(path.join(notesDir, 'alpha'));
  });
  afterEach(() => fs.rmSync(notesDir, { recursive: true, force: true }));

  async function fixture(extraFiles = [], baselineBytes = Buffer.from('{"bioactive":true,"residents":[]}'), entry = { id: 'alpha', name: 'Alpha', role: 'animal', has_camera: false, has_sensors: false }) {
    const registry = { default_terrarium: 'alpha', terrariums: [entry] };
    const files = [
      { relativePath: 'terrariums.json', buffer: Buffer.from(JSON.stringify(registry)) },
      { relativePath: 'alpha/enclosure_baseline.json', buffer: baselineBytes },
      ...extraFiles
    ];
    const selection = parseSelectionRequest({ format_version: 2, categories: [] }, registry).selection;
    const plan = buildSelectionPlan({ registry, selection, scan: { files: files.map(file => ({ relativePath: file.relativePath, size: file.buffer.length })) } });
    const staged = plan.files.map(file => {
      const original = files.find(item => item.relativePath === file.relativePath);
      return { path: file.path, size: original.buffer.length, sha256: sha256Hex(original.buffer), transform: 'verbatim' };
    });
    const manifest = buildSelectiveManifest(plan, staged, '2026-10-03T00:00:00.000Z');
    const archive = await createZipBuffer([
      { name: 'backup-manifest.json', content: JSON.stringify(manifest) },
      ...files.map(file => ({ name: `notes/${file.relativePath}`, buffer: file.buffer }))
    ]);
    const classified = await classifyRestoreManifest(archive.buffer);
    expect(classified.kind).toBe('selective');
    return { source: archive.buffer, manifest: classified.manifest, entries: classified.entries, notesDir };
  }

  test.each([
    ['resident-weight-preferences.json', 'RESTORE_WEIGHT_INVALID'],
    ['resident-length-preferences.json', 'RESTORE_LENGTH_INVALID']
  ])('rejects malformed %s before changing any destination', async (name, code) => {
    const args = await fixture([{ relativePath: `alpha/care/${name}`, buffer: Buffer.from('{invalid preferences') }]);
    await expect(buildSelectiveRestorePlan(args)).rejects.toMatchObject({ code, status: 409 });
    expect(fs.readdirSync(path.join(notesDir, 'alpha'))).toEqual([]);
  });

  test('propagates a storage collaborator failure without converting it to a care conflict', async () => {
    const args = await fixture();
    const failure = new Error('Synthetic storage binding unavailable');
    await expect(buildSelectiveRestorePlan({
      ...args,
      fileTargetPathImpl(root, name) {
        if (name.endsWith('/resident-weights.jsonl')) throw failure;
        return path.join(root, name.slice('notes/'.length));
      }
    })).rejects.toBe(failure);
    expect(fs.readdirSync(path.join(notesDir, 'alpha'))).toEqual([]);
  });

  test('preflights an empty care ledger and captures both retained measurement preimages', async () => {
    const args = await fixture([{ relativePath: 'alpha/care/resident-weights.jsonl', buffer: Buffer.alloc(0) }]);
    const plan = await buildSelectiveRestorePlan(args);
    const baseline = plan.publicPreview.files.find(file => file.path.endsWith('enclosure_baseline.json'));
    expect(baseline.retained_weight_snapshot).toEqual({ exists: false, sha256: null });
    expect(baseline.retained_length_snapshot).toEqual({ exists: false, sha256: null });
    expect(plan.publicPreview.files.find(file => file.path.endsWith('resident-weights.jsonl')).care_file_snapshot).toEqual({ exists: false, sha256: null });
  });

  test.each([null, false, [], 123])('rejects non-object baseline %j rather than blessing unsupported core authority', async value => {
    const bytes = Buffer.from(JSON.stringify(value));
    const archive = await createZipBuffer([{ name: 'notes/alpha/enclosure_baseline.json', buffer: bytes }]);
    await expect(validateSelectiveBaselines(archive.buffer, [{ path: 'notes/alpha/enclosure_baseline.json' }], {})).rejects.toMatchObject({ code: 'BASELINE_MALFORMED' });
  });

  test('discovers archive entry closure when no classified entry list is supplied', async () => {
    const { entries, ...args } = await fixture([], undefined, { id: 'alpha' });
    const plan = await buildSelectiveRestorePlan(args);
    expect(plan.publicPreview.archive.entries).toBe(entries.length);
    expect(plan.publicPreview.terrariums[0]).toMatchObject({ id: 'alpha', name: 'alpha', role: 'animal', action: 'create' });
    expect(plan.engineInput.terrariums).toEqual([{ id: 'alpha' }]);
  });

  test('accepts classified entry names as well as descriptors and retains an existing enclosure conflict', async () => {
    const args = await fixture();
    const plan = await buildSelectiveRestorePlan({ ...args, entries: args.entries.map(entry => entry.name), existingRegistry: { terrariums: [{ id: 'alpha' }] } });
    expect(plan.publicPreview.terrariums[0].action).toBe('conflict');
  });

  test.each([null, false, [], { terrariums: {} }, { terrariums: null }, { terrariums: [null] }, { terrariums: [{ id: 1 }] }])('refuses a malformed destination registry %j instead of assuming an empty installation', async existingRegistry => {
    const args = await fixture();
    await expect(buildSelectiveRestorePlan({ ...args, existingRegistry })).rejects.toMatchObject({ code: 'RESTORE_REGISTRY_CONFLICT' });
    expect(fs.readdirSync(path.join(notesDir, 'alpha'))).toEqual([]);
  });

  test('binds manifest size to actual archived bytes even when the declared checksum matches', async () => {
    const args = await fixture();
    const manifest = structuredClone(args.manifest);
    manifest.files[0].size += 1;
    await expect(buildSelectiveRestorePlan({ ...args, manifest })).rejects.toMatchObject({ code: 'CHECKSUM_MISMATCH' });
  });

  test('plans a newly created observation from its single absent preimage snapshot', () => {
    const item = buildSelectiveFilePreviewItem(
      { path: 'notes/alpha/observations/2026-01-01-observations.jsonl' }, notesDir,
      (root, name) => path.join(root, name.slice('notes/'.length)), fs
    );
    expect(item.action).toBe('write');
    expect(item.observation_baseline).toEqual({ exists: false, sha256: null });
  });

  test('marks an existing observation as a conflict using the same byte preimage', () => {
    const name = 'notes/alpha/observations/2026-01-01-observations.jsonl';
    const target = path.join(notesDir, name.slice('notes/'.length));
    const bytes = Buffer.from('retained malformed keeper line\r\n\r\n');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes);
    const item = buildSelectiveFilePreviewItem({ path: name }, notesDir, (root, file) => path.join(root, file.slice('notes/'.length)), fs);
    expect(item.action).toBe('replace_conflict');
    expect(item.observation_baseline).toEqual({ exists: true, sha256: sha256Hex(bytes) });
    expect(fs.readFileSync(target)).toEqual(bytes);
  });
});
