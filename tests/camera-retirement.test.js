'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { writeFileAtomicDurable } = require('../lib/atomic-write');
const { cameraCredentialFile, readCameraLiveConfig, writeCameraLiveConfig } = require('../lib/camera-credentials');
const { stageCameraRemoval } = require('../lib/camera-retirement-store');
const { createCameraRetirement } = require('../lib/camera-retirement');
const { createRegistryGroup } = require('../lib/server-wiring/registry-baseline-group');
const { makeRegistryPlan } = require('../lib/restore-job/registry-plan');
const { registryPlanSha256 } = require('../lib/restore-job/registry-publication-proof');
const { createRegistryService } = require('../lib/services/registry');
const { createTerrariumsService } = require('../lib/services/terrariums');
const { trackTempDir, cleanupTempDirs } = require('./temp-dir-cleanup')(fs);

afterAll(cleanupTempDirs);
const id = 'fern';
const logger = { error: jest.fn(), warn: jest.fn() };
const failure = () => { throw new Error('private fixture detail'); };

function fixture({ inject = {}, write = writeFileAtomicDurable, configure = true } = {}) {
  const notesDir = trackTempDir(path.join(os.tmpdir(), 'camera-removal-'));
  const authDir = path.join(notesDir, 'auth');
  const registryFile = path.join(notesDir, 'terrariums.json');
  const options = { authDir, terrariumId: id, path };
  const target = cameraCredentialFile(authDir, id);
  const directory = path.dirname(target);
  const staged = path.join(directory, '.fern.json.disconnecting');
  const registry = { default_terrarium: id, terrariums: [{ id, name: 'Fern' }, { id: 'orchid' }] };
  fs.writeFileSync(registryFile, JSON.stringify(registry));
  const configureCamera = () => writeCameraLiveConfig({ ...options, host: 'fixture.invalid', username: 'example', password: 'synthetic' });
  if (configure) configureCamera();
  const read = () => readCameraLiveConfig(options);
  const storage = Object.assign(Object.create(fs), inject);
  const stage = (_id, cleanupOnly) => stageCameraRemoval({ ...options, fs: storage, cleanupOnly });
  const start = (writer = writeFileAtomicDurable) => {
    const service = createRegistryService({ fs, path, notesDir, registryFile, logger, writeFileAtomicDurable: writer });
    const cameras = createCameraRetirement({ loadRegistry: service.loadRegistry, stageConfig: stage });
    const manager = createTerrariumsService({ ...service, fs, path, notesDir, logger, cameraRetirement: cameras,
      renderStates: new Map(), getTerrariumTimelapseOutputDir: key => path.join(notesDir, 'videos', key) });
    return { service, cameras, remove: preserveData => manager.deleteTerrarium(id, { preserveData }) };
  };
  return { ...start(write), start, stage, read, configureCamera, registry, registryFile, authDir, target, directory, staged, storage };
}

describe.each([true, false])('automatic camera disconnection (preserve data: %s)', preserve => {
  test('a committed removal deletes only the private file for the removed enclosure', () => {
    const f = fixture();
    const other = path.join(f.directory, 'orchid.json');
    fs.writeFileSync(other, 'unrelated', { mode: 0o600 });
    const original = f.cameras.registration(id);
    expect(f.remove(preserve).body).toMatchObject({ removed: id, preservedData: preserve });
    expect(f.cameras.registration(id)).toBeNull();
    expect(original.retired).toBe(true);
    expect(f.read()).toBeNull();
    expect(fs.readdirSync(f.directory)).toEqual(['orchid.json']);
    expect(fs.readFileSync(other, 'utf8')).toBe('unrelated');
  });

  test('a publication refusal restores the exact original file and keeps the editor valid', () => {
    const f = fixture({ write: () => { expect(f.read()).toBeNull(); failure(); } });
    const original = f.cameras.registration(id);
    const bytes = fs.readFileSync(f.target), inode = fs.statSync(f.target).ino;
    expect(f.remove(preserve).status).toBe(500);
    expect(f.cameras.registration(id)).toBe(original);
    expect(original.retired).toBe(false);
    expect(fs.readFileSync(f.target)).toEqual(bytes);
    expect(fs.statSync(f.target).ino).toBe(inode);
    expect(fs.existsSync(f.staged)).toBe(false);
    expect(f.read().configured).toBe(true);
  });

  test('restart after a durable journal and independent restore cannot reactivate the camera', async () => {
    const f = fixture({ write: (io, file, content) => {
      if (file === f.registryFile) failure();
      writeFileAtomicDurable(io, file, content);
    } });
    const original = f.cameras.registration(id);
    const result = f.remove(preserve);
    expect(result).toMatchObject({ status: 503, body: { code: 'CAMERA_RECOVERY_REQUIRED' } });
    expect(JSON.stringify(result)).not.toContain('private fixture');
    expect(original.retired).toBe(true);
    expect(() => f.cameras.registration(id)).toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING' }));
    expect(f.read()).toBeNull();
    const restarted = f.start();
    expect(restarted.service.recoverPendingPublicationAtStartup()).toBe(true);
    expect(restarted.cameras.registration(id)).toBeNull();
    await restarted.service.mutateRestoreRegistryDurably(() => f.registry, {
      buildParticipant: hashes => ({ jobId: '12345678-1234-4123-8123-123456789abc', archiveSha256: 'a'.repeat(64),
        mode: 'additive', lockToken: 'b'.repeat(48), planSha256: 'c'.repeat(64), repairSha256: 'd'.repeat(64), ...hashes }),
      verifyAuthority: () => true, assertBeforeCommit: () => {}, sealReceipt: () => {}
    });
    expect(restarted.cameras.registration(id).key).not.toBe(original.key);
    expect(f.read()).toBeNull();
    expect(restarted.remove(preserve).body.removed).toBe(id);
    expect(fs.readdirSync(f.directory)).toEqual([]);
  });
});

test.each(['stage', 'rollback'])('restart can retire the exact two-name intermediate after interrupted %s', phase => {
  const f = fixture();
  if (phase === 'rollback') fs.renameSync(f.target, f.staged);
  fs.linkSync(phase === 'stage' ? f.target : f.staged, phase === 'stage' ? f.staged : f.target);
  const restarted = f.start();
  expect(restarted.remove(true).body.removed).toBe(id);
  expect(f.read()).toBeNull();
  expect(fs.existsSync(f.staged)).toBe(false);
});

test('a fresh configuration cleans up an inactive leftover without reviving it', () => {
  const f = fixture();
  f.stage()('hold');
  const restarted = f.start();
  restarted.cameras.prepareSave(id);
  expect(f.read()).toBeNull();
  expect(fs.existsSync(f.staged)).toBe(false);
  f.configureCamera();
  expect(restarted.remove(false).body.removed).toBe(id);
  expect(fs.readdirSync(f.directory)).toEqual([]);
});

test('a distinct valid replacement beside an earlier inactive file stays held even on removal', () => {
  const f = fixture();
  f.stage()('hold');
  f.configureCamera();
  const original = [f.target, f.staged].map(file => [fs.statSync(file).ino, fs.readFileSync(file)]);
  expect(f.start().remove(true).body.code).toBe('CAMERA_REVIEW_REQUIRED');
  expect([f.target, f.staged].map(file => [fs.statSync(file).ino, fs.readFileSync(file)])).toEqual(original);
  expect(f.service.loadRegistry({ strict: true })).toEqual(f.registry);
});

test.each(['typed', 'ordinary'])('a %s restore retires only new registry IDs before publication', async mode => {
  const f = fixture();
  const current = { ...f.registry, default_terrarium: 'orchid', terrariums: [{ id: 'orchid' }] };
  f.registry.terrariums.reverse();
  const plan = makeRegistryPlan(current, f.registry, [id], registry => registry.terrariums);
  fs.writeFileSync(f.registryFile, JSON.stringify(current));
  const other = path.join(f.directory, 'orchid.json');
  fs.writeFileSync(other, 'unrelated', { mode: 0o600 });
  const options = { buildParticipant: hashes => ({ jobId: '12345678-1234-4123-8123-123456789abc', archiveSha256: 'a'.repeat(64),
    mode: 'additive', lockToken: 'b'.repeat(48), planSha256: registryPlanSha256(plan), repairSha256: 'd'.repeat(64), ...hashes }),
    readCameraPlan: () => plan, verifyAuthority: () => true, assertBeforeCommit: () => {}, sealReceipt: () => {} };
  const open = () => createRegistryGroup({ fs: f.storage, path, notesDir: path.dirname(f.registryFile), registryFile: f.registryFile });
  const service = open();
  const restore = mode === 'typed' ? service.mutateRestoreRegistryDurably : service.mutateBackupRegistryDurably;
  f.storage.linkSync = failure;
  await expect(restore(() => f.registry, options)).rejects.toThrow();
  expect(f.service.loadRegistry({ raw: true })).toEqual(current);
  expect(() => service.loadRegistry({ strict: true })).toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING' }));
  f.storage.linkSync = fs.linkSync;
  const restart = open();
  if (mode === 'typed') await restart.resumeRestoreRegistryPublication(restart.readPendingRestorePublication(), { ...options, allowRegistryWrite: true });
  else restart.recoverPendingPublicationAtStartup();
  expect(f.service.loadRegistry({ strict: true })).toEqual(f.registry);
  expect(f.read()).toBeNull();
  expect(fs.readFileSync(other, 'utf8')).toBe('unrelated');
  f.configureCamera();
  await restart.mutateBackupRegistryDurably(registry => registry);
  expect(f.read().configured).toBe(true);
});

test.each(['ordinary', 'typed'])('pre-upgrade %s replay fences orphaned cameras and keeps its journal on refusal', async mode => {
  const crypto = require('node:crypto');
  const f = fixture();
  const initial = JSON.stringify({ default_terrarium: 'orchid', terrariums: [{ id: 'orchid' }] });
  f.registry.terrariums.reverse();
  const plan = makeRegistryPlan(JSON.parse(initial), f.registry, [id], registry => registry.terrariums);
  const target = JSON.stringify(f.registry, null, 2);
  const hash = value => crypto.createHash('sha256').update(value).digest('hex');
  const participant = { jobId: '12345678-1234-4123-8123-123456789abc', archiveSha256: 'a'.repeat(64),
    mode: 'additive', lockToken: 'b'.repeat(48), planSha256: registryPlanSha256(plan), repairSha256: 'd'.repeat(64),
    preimageSha256: hash(initial), targetSha256: hash(target) };
  const journal = f.registryFile + '.publication-journal';
  const registry = Buffer.from(target).toString('base64');
  const bytes = JSON.stringify(mode === 'typed' ? { version: 2, registry, restoreParticipant: participant }
    : { version: 1, registry, manifests: [] });
  fs.writeFileSync(f.registryFile, initial);
  fs.writeFileSync(journal, bytes);
  const other = path.join(f.directory, 'orchid.json');
  fs.writeFileSync(other, 'other', { mode: 0o600 });
  const sealReceipt = jest.fn();
  const recover = async () => {
    const service = createRegistryGroup({ fs: f.storage, path, notesDir: path.dirname(f.registryFile), registryFile: f.registryFile });
    if (mode === 'ordinary') return service.recoverPendingPublicationAtStartup();
    return service.resumeRestoreRegistryPublication(participant, { verifyAuthority: () => true, readCameraPlan: () => plan,
      assertBeforeCommit: () => {}, sealReceipt, allowRegistryWrite: true });
  };
  f.storage.linkSync = failure;
  f.storage.renameSync = (from, to) => to.endsWith('.camera-review') ? failure() : fs.renameSync(from, to);
  await expect(recover()).rejects.toThrow();
  expect(fs.readFileSync(journal, 'utf8')).toBe(bytes);
  expect(fs.readFileSync(f.registryFile, 'utf8')).toBe(initial);
  expect(sealReceipt).not.toHaveBeenCalled();
  expect(f.read().configured).toBe(true);
  f.storage.linkSync = fs.linkSync;
  f.storage.renameSync = fs.renameSync;
  await recover();
  expect(fs.existsSync(journal)).toBe(false);
  expect(fs.readFileSync(f.registryFile, 'utf8')).toBe(target);
  expect(sealReceipt).toHaveBeenCalledTimes(Number(mode === 'typed'));
  // The typed record proves an addition. Legacy v1 has no proof of who
  // authorized the change, so preserve the file and deny use across restarts.
  expect(Boolean(f.read())).toBe(mode === 'ordinary');
  const restarted = createRegistryGroup({ fs, path, notesDir: path.dirname(f.registryFile), registryFile: f.registryFile });
  expect(restarted.cameraRetirement.isHeld(id)).toBe(mode === 'ordinary');
  expect(restarted.cameraRetirement.registration('orchid')).toBeTruthy();
  expect(fs.readFileSync(other, 'utf8')).toBe('other');
});

test('a replacement file wins over rollback and neither copy is overwritten', () => {
  const f = fixture({ write: () => {
    fs.writeFileSync(f.target, 'replacement', { flag: 'wx', mode: 0o600 });
    failure();
  } });
  const original = f.cameras.registration(id);
  const bytes = fs.readFileSync(f.target);
  expect(f.remove(true).body.code).toBe('CAMERA_RECOVERY_REQUIRED');
  expect(original.retired).toBe(true);
  expect(fs.readFileSync(f.target, 'utf8')).toBe('replacement');
  expect(fs.readFileSync(f.staged)).toEqual(bytes);
  expect(f.remove(true).body.code).toBe('CAMERA_REVIEW_REQUIRED');
});

test('storage failure after commitment never restores the camera and authorized retirement can retry', () => {
  const f = fixture();
  f.storage.unlinkSync = file => file.endsWith('.disconnecting') ? failure() : fs.unlinkSync(file);
  expect(f.remove(true).body).toMatchObject({ removed: id, cameraCleanupPending: true });
  expect(f.read()).toBeNull();
  expect(fs.statSync(f.staged).mode & 0o777).toBe(0o600);
  expect(() => f.cameras.retire(id)).toThrow('Camera cleanup incomplete');
  f.storage.unlinkSync = fs.unlinkSync;
  f.cameras.retire(id);
  expect(fs.readdirSync(f.directory)).toEqual([]);
});

test('a changed inactive file is never deleted', () => {
  const f = fixture();
  const finish = f.stage();
  fs.renameSync(f.staged, f.target);
  fs.writeFileSync(f.staged, 'different file', { mode: 0o600 });
  expect(() => finish('discard')).toThrow('Camera file changed');
  expect(fs.readFileSync(f.staged, 'utf8')).toBe('different file');
});

test.each(['unlink', 'link', 'sync', 'persistent sync'])('a failed %s before registry publication keeps the original camera', fault => {
  const f = fixture();
  if (fault === 'link') f.storage.linkSync = failure;
  if (fault === 'unlink') f.storage.unlinkSync = file => file.endsWith('/fern.json') ? failure() : fs.unlinkSync(file);
  if (fault === 'sync') f.storage.fsyncSync = jest.fn(fs.fsyncSync).mockImplementationOnce(failure);
  if (fault === 'persistent sync') f.storage.fsyncSync = failure;
  const result = f.remove(true);
  expect(result.status).toBe(503);
  expect(result.body.code).toBe(fault === 'persistent sync' ? 'CAMERA_RECOVERY_REQUIRED' : 'CAMERA_RETIREMENT_FAILED');
  expect(f.service.loadRegistry({ strict: true })).toEqual(f.registry);
  expect(f.read().configured).toBe(true);
  expect(fs.existsSync(f.staged)).toBe(false);
});

test.each(['auth', 'directory', 'file', 'extra link', 'unsafe directory', 'unsafe file'])('refuses unsafe storage: %s', fault => {
  const f = fixture();
  if (fault === 'extra link') fs.linkSync(f.target, path.join(f.directory, 'extra'));
  else if (fault === 'unsafe directory') fs.chmodSync(f.directory, 0o755);
  else if (fault === 'unsafe file') fs.chmodSync(f.target, 0o644);
  else {
    const target = { auth: f.authDir, directory: f.directory, file: f.target }[fault];
    fs.renameSync(target, target + '.real');
    fs.symlinkSync(target + '.real', target);
  }
  expect(f.remove(false).body.code).toBe('CAMERA_RETIREMENT_FAILED');
  expect(f.service.loadRegistry({ strict: true })).toEqual(f.registry);
  expect(fs.existsSync(f.target)).toBe(true);
});

test('missing storage and IDs outside the camera domain do not prevent removal', () => {
  const f = fixture({ configure: false });
  expect(f.stage()).toBeNull();
  fs.mkdirSync(f.authDir);
  expect(f.stage()).toBeNull();
  fs.mkdirSync(f.directory, { mode: 0o700 });
  expect(f.stage()).toBeNull();
  expect(f.remove(true).body.removed).toBe(id);
  const stageConfig = jest.fn();
  const cameras = createCameraRetirement({ loadRegistry: f.service.loadRegistry, stageConfig });
  cameras.retire('a'.repeat(65));
  expect(stageConfig).not.toHaveBeenCalled();
});
