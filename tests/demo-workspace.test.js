'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { DEMO_TERRARIUM_ID, buildDemoFixtures } = require('../lib/demo-fixtures');
const { formatLocalDateStr } = require('../lib/arcadia/scenario-clock');
const {
  assertDemoRootIsSeparate,
  atomicReplaceDirectory,
  demoWorkspacePaths,
  provisionDemoWorkspace,
  deleteDemoWorkspace,
  demoWorkspaceStatus
} = require('../lib/demo-workspace');
const contract = require('../lib/arcadia-contract.json');

const FIXED_ANCHOR_DATE = '2026-03-15';

const createdTempDirs = [];
function tempDir(prefix = 'demo-workspace-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  createdTempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of createdTempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function directoryStats(root) {
  let files = 0;
  let bytes = 0;
  for (const entry of fs.readdirSync(root, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) {
      files += 1;
      bytes += fs.statSync(path.join(entry.parentPath || entry.path || root, entry.name)).size;
    }
  }
  return { files, bytes };
}

describe('demo-workspace', () => {
  test('requires demo root separate from real NOTES_DIR', () => {
    const root = tempDir();
    expect(assertDemoRootIsSeparate(path.join(root, 'demo'), path.join(root, 'notes'))).toBe(path.join(root, 'demo'));
    expect(() => assertDemoRootIsSeparate(root, root)).toThrow('separate from real NOTES_DIR');
    expect(() => assertDemoRootIsSeparate(root, path.join(root, 'notes'))).toThrow('separate from real NOTES_DIR');
    expect(() => assertDemoRootIsSeparate(path.join(root, 'notes', 'demo'), path.join(root, 'notes'))).toThrow('separate from real NOTES_DIR');
    expect(() => assertDemoRootIsSeparate('', '')).toThrow('separate from real NOTES_DIR');
  });

  test('propagates filesystem errors while checking workspace ancestors', () => {
    const root = tempDir();
    const lstat = jest.spyOn(fs, 'lstatSync').mockImplementation(() => {
      const err = new Error('permission denied');
      err.code = 'EACCES';
      throw err;
    });
    expect(() => assertDemoRootIsSeparate(path.join(root, 'demo'), path.join(root, 'notes')))
      .toThrow('permission denied');
    lstat.mockRestore();
  });

  test('resolves expected workspace paths, including the new config file', () => {
    const root = tempDir();
    expect(demoWorkspacePaths(root)).toEqual({
      root: path.resolve(root),
      registryFile: path.join(root, 'terrariums.json'),
      provenanceFile: path.join(root, 'demo-provenance.json'),
      terrariumDir: path.join(root, DEMO_TERRARIUM_ID),
      configFile: path.join(root, DEMO_TERRARIUM_ID, 'config.json'),
      baselineJsonFile: path.join(root, DEMO_TERRARIUM_ID, 'enclosure_baseline.json'),
      observationsDir: path.join(root, DEMO_TERRARIUM_ID, 'observations'),
      photosDir: path.join(root, DEMO_TERRARIUM_ID, 'photos'),
      sensorsDir: path.join(root, DEMO_TERRARIUM_ID, 'sensors')
    });
  });

  describe('atomicReplaceDirectory', () => {
    test('swaps a freshly built temp directory into place and leaves no tmp/stale siblings', () => {
      const root = path.join(tempDir(), 'workspace');
      const result = atomicReplaceDirectory(root, tmpRoot => {
        fs.writeFileSync(path.join(tmpRoot, 'marker.txt'), 'v1');
        return { marker: 'v1' };
      });
      expect(result).toEqual({ marker: 'v1' });
      expect(fs.readFileSync(path.join(root, 'marker.txt'), 'utf8')).toBe('v1');
      const siblings = fs.readdirSync(path.dirname(root));
      expect(siblings.every(name => !name.includes('.tmp-') && !name.includes('.stale-'))).toBe(true);
    });

    test('replaces prior content atomically -- readers never see an empty/partial directory', () => {
      const root = path.join(tempDir(), 'workspace');
      atomicReplaceDirectory(root, tmpRoot => fs.writeFileSync(path.join(tmpRoot, 'marker.txt'), 'v1'));
      atomicReplaceDirectory(root, tmpRoot => fs.writeFileSync(path.join(tmpRoot, 'marker.txt'), 'v2'));
      expect(fs.readFileSync(path.join(root, 'marker.txt'), 'utf8')).toBe('v2');
    });

    test('leaves the previous directory untouched and cleans up its temp directory if the builder throws', () => {
      const root = path.join(tempDir(), 'workspace');
      atomicReplaceDirectory(root, tmpRoot => fs.writeFileSync(path.join(tmpRoot, 'marker.txt'), 'v1'));
      expect(() => atomicReplaceDirectory(root, () => { throw new Error('build failed'); })).toThrow('build failed');
      expect(fs.readFileSync(path.join(root, 'marker.txt'), 'utf8')).toBe('v1');
      const siblings = fs.readdirSync(path.dirname(root));
      expect(siblings.every(name => !name.includes('.tmp-') && !name.includes('.stale-'))).toBe(true);
    });
  });

  describe('provisionDemoWorkspace with the materialized Arcadia scenario', () => {
    function provisionFixed(demoRoot, notesDir) {
      return provisionDemoWorkspace({ demoRoot, notesDir, scenario: buildDemoFixtures({ anchorDate: FIXED_ANCHOR_DATE }) });
    }

    test('materializes the full rolling scenario into the normal on-disk layout and never touches NOTES_DIR', () => {
      const root = tempDir();
      const notesDir = path.join(root, 'notes');
      const demoRoot = path.join(root, 'demo');
      fs.mkdirSync(notesDir);
      fs.writeFileSync(path.join(notesDir, 'real.txt'), 'real');

      const result = provisionFixed(demoRoot, notesDir);

      expect(result.terrariumId).toBe(DEMO_TERRARIUM_ID);
      expect(result.demoRoot).toBe(path.resolve(demoRoot));
      expect(fs.existsSync(path.join(notesDir, 'real.txt'))).toBe(true);
      expect(fs.readFileSync(path.join(notesDir, 'real.txt'), 'utf8')).toBe('real');

      const registry = JSON.parse(fs.readFileSync(path.join(demoRoot, 'terrariums.json'), 'utf8'));
      expect(registry.default_terrarium).toBe(DEMO_TERRARIUM_ID);
      expect(registry.terrariums[0].demo).toBe(true);

      const provenance = JSON.parse(fs.readFileSync(path.join(demoRoot, 'demo-provenance.json'), 'utf8'));
      expect(provenance.contains_real_photos).toBe(true);
      expect(provenance.contains_unredacted_private_photos).toBe(false);
      expect(provenance.contains_real_animal_records).toBe(false);
      expect(provenance.contains_live_pi_data).toBe(false);
      expect(provenance.contains_live_ai_output).toBe(false);

      const config = JSON.parse(fs.readFileSync(path.join(demoRoot, DEMO_TERRARIUM_ID, 'config.json'), 'utf8'));
      expect(config.demo).toBe(true);

      const baseline = JSON.parse(fs.readFileSync(path.join(demoRoot, DEMO_TERRARIUM_ID, 'enclosure_baseline.json'), 'utf8'));
      expect(baseline.demo).toBe(true);
      expect(baseline.primary_resident_id).toBe(contract.identity.resident_id);
      const primaryResident = baseline.residents.find(r => r.id === contract.identity.resident_id);
      expect(primaryResident.species).toBe('Abronia graminea');
      expect(primaryResident.photo).toBe('residents/godofredo/profile.jpg');
      expect(primaryResident.reference_photos).toEqual({
        head: 'residents/godofredo/head.jpg',
        side: 'residents/godofredo/side.jpg'
      });
      for (const rel of [primaryResident.photo, primaryResident.reference_photos.head, primaryResident.reference_photos.side]) {
        expect(fs.existsSync(path.join(demoRoot, DEMO_TERRARIUM_ID, rel))).toBe(true);
      }

      const anchorObservationsFile = path.join(demoRoot, DEMO_TERRARIUM_ID, 'observations', `${FIXED_ANCHOR_DATE}-observations.jsonl`);
      const anchorLines = fs.readFileSync(anchorObservationsFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      expect(anchorLines.length).toBeGreaterThan(0);
      for (const entry of anchorLines) {
        if (entry.image) expect(entry.image).toMatch(/^demo:\/\//);
      }

      const anchorSensorFile = path.join(demoRoot, DEMO_TERRARIUM_ID, 'sensors', `${FIXED_ANCHOR_DATE}-sensors.jsonl`);
      const sensorLines = fs.readFileSync(anchorSensorFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      expect(sensorLines.length).toBeGreaterThan(0);
      expect(sensorLines[0]).toMatchObject({ terrarium: DEMO_TERRARIUM_ID, demo: true });

      const photosDir = path.join(demoRoot, DEMO_TERRARIUM_ID, 'photos');
      expect(fs.readdirSync(photosDir).filter(name => name.endsWith('.jpg'))).toHaveLength(6);

      const dailyReportFile = path.join(demoRoot, DEMO_TERRARIUM_ID, 'observations', `${FIXED_ANCHOR_DATE}-daily-report.json`);
      expect(fs.existsSync(dailyReportFile)).toBe(false);
    });

    test('materializes raw observations without generating retired reports', () => {
      const root = tempDir();
      const demoRoot = path.join(root, 'demo');
      provisionFixed(demoRoot, path.join(root, 'notes'));
      const observationsDir = path.join(demoRoot, DEMO_TERRARIUM_ID, 'observations');
      const scenario = buildDemoFixtures({ anchorDate: FIXED_ANCHOR_DATE });
      expect(scenario).not.toHaveProperty('reports');
      expect(fs.readdirSync(observationsDir).filter(file => file.endsWith('-report.json'))).toEqual([]);
      expect(fs.readdirSync(observationsDir).some(file => file.endsWith('-observations.jsonl'))).toBe(true);
    });

    test('stays within the contract fixture budgets', () => {
      const root = tempDir();
      const demoRoot = path.join(root, 'demo');
      const start = Date.now();
      provisionFixed(demoRoot, path.join(root, 'notes'));
      const elapsedMs = Date.now() - start;
      const { files, bytes } = directoryStats(demoRoot);
      expect(elapsedMs).toBeLessThan(contract.budgets.maximum_provision_milliseconds);
      expect(files).toBeLessThanOrEqual(contract.budgets.maximum_pristine_workspace_files);
      expect(bytes).toBeLessThanOrEqual(contract.budgets.maximum_pristine_workspace_bytes);
    });

    test('reset (re-provisioning) atomically removes prior mutations', () => {
      const root = tempDir();
      const demoRoot = path.join(root, 'demo');
      provisionFixed(demoRoot, path.join(root, 'notes'));
      const mutatedFile = path.join(demoRoot, DEMO_TERRARIUM_ID, 'observations', 'mutation-marker.txt');
      fs.writeFileSync(mutatedFile, 'mutated by a demo session');
      expect(fs.existsSync(mutatedFile)).toBe(true);

      provisionFixed(demoRoot, path.join(root, 'notes'));

      expect(fs.existsSync(mutatedFile)).toBe(false);
    });

    test('is byte-for-byte deterministic for the same fixed anchor date', () => {
      const rootA = tempDir();
      const rootB = tempDir();
      const demoRootA = path.join(rootA, 'demo');
      const demoRootB = path.join(rootB, 'demo');
      provisionFixed(demoRootA, path.join(rootA, 'notes'));
      provisionFixed(demoRootB, path.join(rootB, 'notes'));
      const fileName = `${FIXED_ANCHOR_DATE}-observations.jsonl`;
      const contentsA = fs.readFileSync(path.join(demoRootA, DEMO_TERRARIUM_ID, 'observations', fileName), 'utf8');
      const contentsB = fs.readFileSync(path.join(demoRootB, DEMO_TERRARIUM_ID, 'observations', fileName), 'utf8');
      expect(contentsA).toBe(contentsB);
    });

    test('defaults to the current local date as a rolling anchor when no scenario is provided', () => {
      const root = tempDir();
      const demoRoot = path.join(root, 'demo');
      const result = provisionDemoWorkspace({ demoRoot, notesDir: path.join(root, 'notes') });
      const today = formatLocalDateStr(new Date());
      const todaysFrames = path.join(demoRoot, result.terrariumId, 'observations', `${today}-observations.jsonl`);
      expect(fs.existsSync(todaysFrames)).toBe(true);
    });
  });

  test('status and delete are scoped to demo root', () => {
    const root = tempDir();
    const notesDir = path.join(root, 'notes');
    const demoRoot = path.join(root, 'demo');
    provisionDemoWorkspace({ demoRoot, notesDir, scenario: buildDemoFixtures({ anchorDate: FIXED_ANCHOR_DATE }) });
    expect(demoWorkspaceStatus({ demoRoot, notesDir })).toMatchObject({ provisioned: true });
    expect(deleteDemoWorkspace({ demoRoot, notesDir })).toEqual({ demoRoot: path.resolve(demoRoot), deleted: true });
    expect(demoWorkspaceStatus({ demoRoot, notesDir })).toMatchObject({ provisioned: false });
  });
});
