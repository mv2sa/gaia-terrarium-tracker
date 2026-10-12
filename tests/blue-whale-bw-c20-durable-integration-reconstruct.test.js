'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { reconstructFromArtifacts } = require('../tools/blue-whale/bw-c20-durable-admission/reconstruct');
const { runChildReconstruction, isBwrapAvailable } = require('../tools/blue-whale/bw-c20-durable-admission/restore-child');
const { INCLUDED_TABLES, DROPPED_TABLES } = require('../lib/sensor-authority-dla/source-spec');
const { createStrictCoreFixture } = require('./helpers/bw-c20-durable-integration-core-fixture');

describe('BW-C20 Integration Lane: Source-Inaccessible Reconstruction and Multi-Cut Survival', () => {
  let tmpRoot;
  let fixture;

  beforeEach(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-recon-test-'));
    fs.chmodSync(tmpRoot, 0o700);

    fixture = await createStrictCoreFixture({
      root: tmpRoot,
      scale: 8,
      terrariumIds: ['terra-1']
    });
  });

  afterEach(() => {
    if (fixture) {
      fixture.close();
    }
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('RECONSTRUCTION: reconstructFromArtifacts requires NO source parameters and materializes 41 tables and files', async () => {
    const { seal: seal0 } = await fixture.seal();
    const capture0 = await fixture.capture({ seal: seal0 });
    const record0 = fixture.makeRecord({ seal: seal0, capture: capture0, parentPublication: null });

    // Reconstruct purely from restored artifacts into fresh target
    const targetDir = path.join(tmpRoot, 'fresh-reconstructed-target');
    const recon = reconstructFromArtifacts({
      publicationRecord: record0,
      restoredAppArtifacts: capture0.appViewDir,
      restoredMediaArtifacts: capture0.mediaViewDir,
      freshTarget: targetDir
    });

    expect(recon.tablesReconstructed).toBe(41);
    expect(recon.filesReconstructed).toBeGreaterThan(0);

    // Verify all 41 tables exist and match known initial source
    const authDir = path.join(targetDir, 'sensor-authority');
    for (const table of INCLUDED_TABLES) {
      const tableFile = path.join(authDir, `${table}.jsonl`);
      expect(fs.existsSync(tableFile)).toBe(true);
    }

    // Verify source matching for primary table
    const countInDb = fixture.database.db.prepare('SELECT count(*) as c FROM sensor_producers').get().c;
    const prodLines = fs.readFileSync(path.join(authDir, 'sensor_producers.jsonl'), 'utf8').trim().split('\n').filter(Boolean);
    expect(prodLines.length).toBe(countInDb);

    // Verify all 6 dropped tables are strictly absent
    for (const droppedTable of DROPPED_TABLES) {
      expect(fs.existsSync(path.join(authDir, `${droppedTable}.jsonl`))).toBe(false);
    }
  });

  (isBwrapAvailable() ? test : test.skip)('SOURCE DENIAL: child reconstruction verifies explicit denial of source roots and journals', async () => {
    const { seal: seal0 } = await fixture.seal();
    const capture0 = await fixture.capture({ seal: seal0 });
    const record0 = fixture.makeRecord({ seal: seal0, capture: capture0, parentPublication: null });

    const childTarget = path.join(tmpRoot, 'child-target');

    // Case 1: Deny paths that positively exist outside on the host but are denied inside child namespace
    const existingSourcePathsOutside = [
      fixture.database.dbPath,
      fixture.files.roots.N,
      fixture.files.journalRoot
    ];

    const childRes = await runChildReconstruction({
      publicationRecord: record0,
      restoredAppArtifacts: capture0.appViewDir,
      restoredMediaArtifacts: capture0.mediaViewDir,
      freshTarget: childTarget,
      denyPaths: existingSourcePathsOutside
    });

    expect(childRes.tablesReconstructed).toBe(41);
    expect(childRes.namespaceType).toBe('bwrap');

    // Case 2: If a denied path IS accessible, child reconstruction fails closed
    const accessiblePath = path.join(capture0.appViewDir, 'seal.json');
    await expect(runChildReconstruction({
      publicationRecord: record0,
      restoredAppArtifacts: capture0.appViewDir,
      restoredMediaArtifacts: capture0.mediaViewDir,
      freshTarget: path.join(tmpRoot, 'should-fail-target'),
      denyPaths: [accessiblePath]
    })).rejects.toMatchObject({ code: 'DENIED_PATH_IN_BOUND_TREE' });
  });
});
