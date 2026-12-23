'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { execFileSync } = require('node:child_process');
const { createRegistryGroup } = require('../lib/server-wiring/registry-baseline-group');
const { contextEpoch } = require('../lib/occupancy-authority');
const { writeCameraLiveConfig } = require('../lib/camera-credentials');
const { main: currentPreflight } = require('../scripts/evergreen-rollback-preflight');
const { trackTempDir, cleanupTempDirs } = require('./temp-dir-cleanup')(fs);

afterAll(cleanupTempDirs);

// Actual #113 composition and readers from c3800218, including the preflight
// that predates the camera publication check. No checkout or live operation.
function previous(relative, blob, overrides = {}) {
  const filename = path.resolve(__dirname, '..', relative);
  const instance = new Module(filename, module);
  instance.filename = filename;
  instance.paths = Module._nodeModulePaths(path.dirname(filename));
  const requireOriginal = instance.require.bind(instance);
  instance.require = name => Object.hasOwn(overrides, name) ? overrides[name] : requireOriginal(name);
  const code = execFileSync('git', ['cat-file', 'blob', blob], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  instance._compile(code, filename);
  return instance.exports;
}

function predecessor() {
  const publication = previous('lib/registry-publication.js', 'b20ddaac01a3d0f1c7bbb5e7dd24913ced2a70f4');
  const registry = previous('lib/services/registry.js', '34d0dbb0fc42843d4a15b364db8933a9c3f2527c', { '../registry-publication': publication });
  return previous('lib/server-wiring/registry-baseline-group.js', '21de101a86850a647015692d55826f01deedd5fc',
    { '../services/registry': registry }).createRegistryGroup;
}

function preflight(main, notesDir) {
  const output = [];
  const sink = { write: text => output.push(text) };
  const status = main(['--max-schema', '1'], { NOTES_DIR: notesDir }, { stdout: sink, stderr: sink });
  return { status, text: output.join('') };
}

test('the #113 ordinary job checkpoint reconstructs expected membership, excluding planned additions', () => {
  const planner = previous('lib/restore-job/registry-plan.js', '37b2f60891b779a9b29fdb6979c244b0c995be39');
  const before = { default_terrarium: 'one', terrariums: [{ id: 'one', name: 'Original' }] };
  const target = { ...before, terrariums: [{ id: 'one', name: 'Updated' }, { id: 'two' }] };
  const rows = r => r.terrariums;
  const plan = planner.makeRegistryPlan(before, target, ['one', 'two'], rows);
  expect(planner.plannedRegistry(before, plan, rows)).toEqual(before);
  expect(planner.plannedRegistry(target, plan, rows)).toEqual(before);
  expect(planner.applyRegistryPlan(before, plan, rows, { allowPublishedTarget: false })).toEqual(target);
});

test.each(['active', 'inactive', 'target written', 'no orphan'])('a pending %s restore holds only until compatible recovery completes', async phase => {
  const notesDir = trackTempDir(path.join(os.tmpdir(), 'camera-rollback-'));
  const registryFile = path.join(notesDir, 'terrariums.json'), journal = registryFile + '.publication-journal';
  const authDir = path.join(notesDir, 'auth');
  const old = predecessor();
  const oldPreflight = previous('scripts/evergreen-rollback-preflight.js', 'cb62fdb9a837cbb7d58aa459046115da2fb7a7f4').main;
  const before = { default_terrarium: 'one', terrariums: [{ id: 'one' }] };
  const after = { ...before, terrariums: [...before.terrariums, { id: 'two' }] };
  fs.writeFileSync(registryFile, JSON.stringify(before));
  for (const { id } of after.terrariums) {
    fs.mkdirSync(path.join(notesDir, id));
    const baseline = { schema_version: 1, installation_timezone: 'UTC', residents: [], primary_resident_id: null,
      periods: [], provenance: { source: 'test' } };
    baseline.context_epoch = contextEpoch(baseline);
    fs.writeFileSync(path.join(notesDir, id, 'enclosure_baseline.json'), JSON.stringify(baseline));
    if (phase !== 'no orphan' || id === 'one') writeCameraLiveConfig({ authDir, terrariumId: id, host: 'fixture.invalid', username: 'example', password: 'synthetic' });
  }
  const deps = { fs, path, notesDir, registryFile };
  const previousReader = old(deps);
  expect(previousReader.loadRegistry({ strict: true })).toEqual(before);
  expect(preflight(currentPreflight, notesDir).status).toBe(0);
  const files = path.join(authDir, 'camera-credentials');
  const kept = path.join(files, 'one.json');
  const active = path.join(files, 'two.json'), inactive = path.join(files, '.two.json.disconnecting');
  const unrelated = fs.readFileSync(kept), inode = fs.statSync(kept).ino;
  const storage = Object.create(fs);
  const fail = () => { throw new Error('synthetic failure'); };
  if (phase === 'active') storage.linkSync = fail;
  else if (phase === 'inactive') storage.unlinkSync = file => file.endsWith('.disconnecting') ? fail() : fs.unlinkSync(file);
  else storage.rmSync = (file, ...args) => file === journal ? fail() : fs.rmSync(file, ...args);
  await expect(createRegistryGroup({ ...deps, fs: storage }).mutateBackupRegistryDurably(() => after)).rejects.toThrow();
  const outstanding = phase === 'active' ? active : inactive;
  const published = ['target written', 'no orphan'].includes(phase);
  expect(JSON.parse(fs.readFileSync(registryFile))).toEqual(published ? after : before);
  expect(fs.existsSync(outstanding)).toBe(!published);
  const observed = () => [registryFile, journal, kept, ...(published ? [] : [outstanding])].map(file => [fs.statSync(file).ino, fs.readFileSync(file)]);
  const snapshot = observed();
  expect(JSON.parse(fs.readFileSync(journal)).version).toBe(4);
  expect(() => previousReader.recoverPendingPublicationAtStartup()).toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING' }));
  expect(() => previousReader.ensureTerrariumManifests()).toThrow();
  expect(() => previousReader.loadRegistry({ strict: true })).toThrow();
  expect(fs.existsSync(path.join(notesDir, 'two', 'terrarium.json'))).toBe(false);
  expect(preflight(oldPreflight, notesDir).status).toBe(0);
  const blocked = preflight(currentPreflight, notesDir);
  expect(blocked.status).toBe(1);
  expect(blocked.text).toContain('publication pending');
  expect(blocked.text).not.toContain(notesDir);
  expect(observed()).toEqual(snapshot);
  expect([active, inactive].map(file => fs.existsSync(file))).toEqual([phase === 'active', phase === 'inactive']);
  expect(createRegistryGroup(deps).recoverPendingPublicationAtStartup()).toBe(true);
  expect([active, inactive, journal].map(file => fs.existsSync(file))).toEqual([false, false, false]);
  expect(preflight(currentPreflight, notesDir).status).toBe(0);
  const restarted = old(deps);
  expect(restarted.recoverPendingPublicationAtStartup()).toBe(false);
  expect(restarted.loadRegistry({ strict: true })).toEqual(after);
  restarted.ensureTerrariumManifests();
  expect(restarted.loadRegistry({ strict: true })).toEqual(after);
  expect(fs.readFileSync(kept)).toEqual(unrelated);
  expect(fs.statSync(kept).ino).toBe(inode);
  fs.writeFileSync(registryFile + '.camera-review', JSON.stringify(['one']));
  expect(preflight(oldPreflight, notesDir).status).toBe(0);
  expect(preflight(currentPreflight, notesDir).status).toBe(1);
  expect(() => createRegistryGroup(deps).cameraRetirement.registration('one')).toThrow();
  expect(fs.readFileSync(kept)).toEqual(unrelated);
});
