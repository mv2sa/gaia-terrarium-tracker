'use strict';

const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');
const { createOccupancyAuthority } = require('../lib/occupancy-authority');
const { createRegistryGroup } = require('../lib/server-wiring/registry-baseline-group');
const { writeFileAtomicDurable } = require('../lib/atomic-write');
const { observeRestoreRename } = require('../lib/restore-job/publication-progress');
const { fs, path, notesDir, archiveFor, mountedBackup, resetFixtures, cleanTestDir, loadRegistry } =
  createRoutesBackupFixtures('direct-restore-publication');

beforeEach(resetFixtures);
afterAll(cleanTestDir);

const entry = { id: 'fern', name: 'Fern', role: 'animal', has_camera: false, has_sensors: false };
const config = { path: 'notes/fern/config.json', buffer: Buffer.from('{"fixture":true}') };
const target = path.join(notesDir, 'fern', 'config.json');
const detail = 'private storage detail';

async function apply(client, files, mode = 'additive') {
  const archive = await archiveFor({ terrariums: [{ ...entry, has_sensors: files.some(file => file.path.includes('/sensors/')) }], files });
  const body = { archiveBase64: archive.buffer.toString('base64'), mode };
  const preview = await client.post('/api/backup/restore/dry-run').send(body).expect(200);
  return client.post('/api/backup/restore/apply').send({ ...body, care_preimage_token: preview.body.care_preimage_token });
}

const registryFile = path.join(notesDir, 'terrariums.json');
const journal = registryFile + '.publication-journal';
const observation = { path: 'notes/fern/observations/2026-07-09-observations.jsonl', buffer: Buffer.from('{"fixture":1}\n') };

// This filesystem instance belongs only to the synthetic operation. Fail
// the directory barrier after the requested destination actually appears.
function faultAt(destination, phase) {
  const io = Object.create(fs);
  let published = false;
  let attempts = 0;
  const fail = () => { attempts++; throw Object.assign(new Error(detail), { code: 'EIO' }); };
  for (const operation of ['renameSync', 'linkSync']) {
    io[operation] = (from, to) => {
      if (to !== destination) return fs[operation](from, to);
      if (phase === 'before') fail();
      fs[operation](from, to);
      published = true;
    };
  }
  io.fsyncSync = fd => {
    if (published && fs.fstatSync(fd).isDirectory() && fs.readlinkSync(`/proc/self/fd/${fd}`) === path.dirname(destination)) {
      published = false;
      fail();
    }
    fs.fsyncSync(fd);
  };
  return { io, attempts: () => attempts };
}

function mount(io, options = {}) {
  const registry = createRegistryGroup({ fs: io, notesDir, registryFile, path, ...options });
  return mountedBackup({ fs: io, crypto: require('node:crypto'), loadRegistry: registry.loadRegistry,
    mutateRegistryDurably: registry.mutateBackupRegistryDurably });
}

for (const phase of ['before', 'after']) {
  test.each(['journal', 'registry', 'observation', 'ledger', 'baseline creation', 'baseline replacement'])(
    `direct %s: failure ${phase} publication preserves visibility and restart semantics`, async kind => {
      const baseline = { path: 'notes/fern/enclosure_baseline.json', buffer: Buffer.from(JSON.stringify(
        createOccupancyAuthority({ baseline: { residents: [] }, installationTimezone: 'Etc/UTC' }))) };
      const ledger = { path: 'notes/fern/sensors/2026-07-09-sensors.jsonl', buffer: Buffer.from('{"fixture":2}\n') };
      const file = kind === 'observation' ? observation : kind === 'ledger' ? ledger : kind.startsWith('baseline') ? baseline : null;
      const destination = file ? path.join(notesDir, file.path.slice('notes/'.length)) : kind === 'journal' ? journal : registryFile;
      const replacement = kind === 'baseline replacement';
      if (replacement) {
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.writeFileSync(destination, '{}');
      }
      const { io, attempts } = faultAt(destination, phase);
      const { client, deps } = mount(io);
      const response = await apply(client, file ? [file] : [], replacement ? 'overwrite' : 'additive');
      expect(attempts()).toBe(1);
      const visible = phase === 'after';
      const pending = kind === 'registry' || (kind === 'journal' && visible);
      const partial = visible || pending;
      expect(loadRegistry().terrariums.some(row => row.id === 'fern')).toBe(kind === 'registry' && visible);
      expect(fs.existsSync(journal)).toBe(pending);
      const contents = () => file && fs.existsSync(destination) ? fs.readFileSync(destination) : null;
      const expected = file && visible ? file.buffer : replacement ? Buffer.from('{}') : null;
      expect(contents()).toEqual(expected);
      expect(response.status).toBe(partial ? 503 : 500);
      expect(response.body.code).toBe(pending ? 'REGISTRY_PUBLICATION_PENDING' : partial ? 'RESTORE_APPLY_INTERRUPTED' : 'RESTORE_APPLY_FAILED');
      expect(response.body.partial_apply === true).toBe(partial);
      expect(JSON.stringify([response.body, deps.logger.error.mock.calls])).not.toContain(detail);
      const restart = createRegistryGroup({ fs, path, notesDir, registryFile });
      expect(restart.recoverPendingPublicationAtStartup()).toBe(pending);
      expect(restart.recoverPendingPublicationAtStartup()).toBe(false);
      expect(restart.loadRegistry({ strict: true }).terrariums.some(row => row.id === 'fern')).toBe(pending);
      expect(contents()).toEqual(expected);
    });
}

test('an unrelated temporary rename cannot turn a refused journal into a pending publication', async () => {
  const unrelated = journal + '.other.tmp';
  const { client, deps } = mount(fs, { writeFileAtomicDurable(io, file, bytes) {
    if (file === journal) {
      writeFileAtomicDurable(io, unrelated, 'other');
      throw new Error(detail);
    }
    writeFileAtomicDurable(io, file, bytes);
  } });
  const response = await apply(client, []);
  expect(fs.readFileSync(unrelated, 'utf8')).toBe('other');
  expect(fs.existsSync(journal)).toBe(false);
  expect(response.status).toBe(500);
  expect(response.body.partial_apply).not.toBe(true);
  expect(JSON.stringify([response.body, deps.logger.error.mock.calls])).not.toContain(detail);
});

test('overlapping writers for one destination only report their own successful rename', () => {
  const rename = fs.renameSync;
  const committed = jest.fn();
  const refused = jest.fn();
  const destination = path.join(notesDir, 'result.json');
  const a = observeRestoreRename(fs, destination, committed);
  const b = observeRestoreRename(fs, destination, refused);
  const temporary = destination + '.tmp';
  fs.writeFileSync(temporary, 'synthetic');
  b.renameSync(temporary, temporary + '.other');
  a.renameSync(temporary + '.other', destination);
  expect(() => b.renameSync(temporary, destination)).toThrow();
  expect(fs.readFileSync(destination, 'utf8')).toBe('synthetic');
  expect(committed).toHaveBeenCalledTimes(1);
  expect(refused).not.toHaveBeenCalled();
  expect(fs.renameSync).toBe(rename);
});

test('the second journal directory barrier still reports the visible journal and preserves replay', async () => {
  const { client, deps } = mount(fs, { fsyncDirectory(io, dir) {
    if (dir === notesDir && fs.existsSync(journal)) throw new Error(detail);
    require('../lib/atomic-write').fsyncDirectory(io, dir);
  } });
  const result = await apply(client, []);
  expect(result.status).toBe(503);
  expect(result.body).toMatchObject({ partial_apply: true, code: 'REGISTRY_PUBLICATION_PENDING' });
  expect(result.body.error).toMatch(/recover the registry/i);
  expect(JSON.stringify([result.body, deps.logger.error.mock.calls])).not.toContain(detail);
  expect(fs.existsSync(journal)).toBe(true);
  const next = createRegistryGroup({ fs, path, notesDir, registryFile });
  expect(next.recoverPendingPublicationAtStartup()).toBe(true);
  expect(next.loadRegistry({ strict: true }).terrariums.map(row => row.id)).toContain('fern');
});

test('missing authority publisher refuses before any file, intent or mutation callback', async () => {
  const { client, router } = mountedBackup({ crypto: require('node:crypto'), evergreenCutover: { baseline_migration: true } });
  router.onRestoreMutation = jest.fn();
  const baseline = createOccupancyAuthority({ baseline: { residents: [] }, installationTimezone: 'Etc/UTC' });
  const response = await apply(client, [config, { path: 'notes/fern/enclosure_baseline.json', buffer: Buffer.from(JSON.stringify(baseline)) }]);
  expect(router.onRestoreMutation).not.toHaveBeenCalled();
  expect(fs.existsSync(path.dirname(target))).toBe(false);
  expect(response.status).toBe(500);
  expect(response.body).toMatchObject({ code: 'RESTORE_APPLY_FAILED', partial_apply: false, files_written: [] });
});

test('a registry-only commit followed by a finalization error is partial', async () => {
  const { client, deps } = mountedBackup({ crypto: require('node:crypto'), lifecycleRestoreHooks: {
    markRestorePublicationCompleted() { throw new Error(detail); }
  } });
  const response = await apply(client, []);
  expect(loadRegistry().terrariums.map(item => item.id)).toContain('fern');
  expect(response.status).toBe(503);
  expect(response.body).toMatchObject({ code: 'RESTORE_APPLY_INTERRUPTED', partial_apply: true });
  expect(JSON.stringify([response.body, deps.logger.error.mock.calls])).not.toContain(detail);
});

for (const written of [false, true]) {
  test.each(['REGISTRY_CAS_MISMATCH', 'REGISTRY_PUBLICATION_PENDING', 'CAMERA_PREFIX_CONFLICT'])(
    `direct %s reports actual publication progress (file written: ${written})`, async code => {
      const validation = code === 'CAMERA_PREFIX_CONFLICT';
      const cameraConfigurationValidation = jest.fn().mockReturnValueOnce(null).mockReturnValue({ body: { error: detail, code } });
      const mutateRegistryDurably = jest.fn(async mutate => {
        if (validation) return mutate(loadRegistry());
        throw Object.assign(new Error(detail), { code });
      });
      const { client, deps } = mountedBackup({ crypto: require('node:crypto'), cameraConfigurationValidation, mutateRegistryDurably });
      const response = await apply(client, written ? [config] : []);
      const conflict = code === 'REGISTRY_CAS_MISMATCH';
      const partial = written || code === 'REGISTRY_PUBLICATION_PENDING';
      expect(mutateRegistryDurably).toHaveBeenCalledTimes(1);
      expect(cameraConfigurationValidation).toHaveBeenCalledTimes(validation ? 2 : 1);
      expect(response.status).toBe(conflict ? 409 : partial ? 503 : 500);
      expect(response.body.code).toBe(validation ? (written ? 'RESTORE_APPLY_INTERRUPTED' : 'RESTORE_APPLY_FAILED') : code);
      expect(response.body.partial_apply === true).toBe(partial);
      expect(fs.existsSync(target) && fs.readFileSync(target)).toEqual(written && config.buffer);
      expect(JSON.stringify([response.body, deps.logger.error.mock.calls])).not.toContain(detail);
    });

  test(`ordinary file failure preserves previous writes and redacts the error (file written: ${written})`, async () => {
    const writeFileAtomic = jest.fn((file, bytes) => {
      if (file.endsWith('second.json')) throw new Error(detail);
      fs.writeFileSync(file, bytes);
    });
    const { client, deps } = mountedBackup({ crypto: require('node:crypto'), writeFileAtomic });
    const response = await apply(client, [...(written ? [config] : []), { path: 'notes/fern/second.json', buffer: Buffer.from('{}') }]);
    expect(writeFileAtomic).toHaveBeenCalledTimes(written ? 2 : 1);
    expect(fs.existsSync(target) && fs.readFileSync(target)).toEqual(written && config.buffer);
    expect(response.status).toBe(500);
    expect(response.body.code).toBe(written ? 'RESTORE_APPLY_INTERRUPTED' : 'RESTORE_APPLY_FAILED');
    expect(response.body.partial_apply === true).toBe(written);
    expect(JSON.stringify([response.body, deps.logger.error.mock.calls])).not.toContain(detail);
  });
}

test.each([false, true])('an ordinary writer reports its own visible replacement, independent of prior writes: %s', async visible => {
  const { client, deps } = mountedBackup({ crypto: require('node:crypto'), writeFileAtomic(file, bytes) {
    if (file.endsWith('second.json')) {
      if (visible) fs.writeFileSync(file, bytes);
      throw Object.assign(new Error(detail), { code: 'EIO', replacementVisible: visible });
    }
    fs.writeFileSync(file, bytes);
  } });
  const second = path.join(notesDir, 'fern', 'second.json');
  const result = await apply(client, [config, { path: 'notes/fern/second.json', buffer: Buffer.from('{}') }]);
  expect(result.status).toBe(visible ? 503 : 500);
  expect(result.body).toMatchObject({ code: 'RESTORE_APPLY_INTERRUPTED', partial_apply: true });
  expect(result.body.error).toMatch(/preview/i);
  expect(fs.readFileSync(target)).toEqual(config.buffer);
  expect(fs.existsSync(second) && fs.readFileSync(second, 'utf8')).toBe(visible && '{}');
  expect(JSON.stringify([result.body, deps.logger.error.mock.calls])).not.toContain(detail);
});
