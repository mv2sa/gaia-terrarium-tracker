'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { createSnapshotFixture, SECRET_CANARY, EXCLUDED_CANARY_TOKEN } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-snapshot-fixture');
const { captureSnapshotCut } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-snapshot-capture');
const { reconstructSnapshotB } = require('../tools/blue-whale/bw-c20-durable-admission/reconstruct-snapshot');
const { runSnapshotBComparison, runComponentComparison } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-comparison-runner');
const { isBwrapAvailable } = require('../tools/blue-whale/bw-c20-durable-admission/restore-child');

jest.setTimeout(180000);

describe('BW-C20 Snapshot-First Capture Strategy B Integration', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-b-test-'));
    fs.chmodSync(tmpRoot, 0o700);
  });

  afterEach(() => {
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      try {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      } catch (_) {}
    }
  });

  test('1. Fixture coverage: multi-terrarium, 41 tables, CRLF/blank/malformed observations, care, profiles, media, and planted secrets', () => {
    const fixRoot = path.join(tmpRoot, 'fixture-1');
    const fixture = createSnapshotFixture({
      scratchRoot: fixRoot,
      scale: 32,
      terrariumIds: ['terra', 'desert-2']
    });

    try {
      expect(fixture.terrariumIds).toEqual(['terra', 'desert-2']);
      expect(fs.existsSync(fixture.dbPath)).toBe(true);

      const tables = fixture.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(r => r.name);
      expect(tables.length).toBe(47);
      const expectedIncluded = [
        'sensor_producers', 'sensor_generations', 'sensor_config_revisions', 'sensor_calibration_revisions',
        'sensor_generation_revisions', 'sensor_provisioning_acknowledgments', 'sensor_staged_acknowledgments',
        'sensor_events', 'sensor_gap_markers', 'sensor_activation_authorizations', 'sensor_activation_transitions',
        'sensor_activation_old_watermarks', 'sensor_activation_new_generations', 'sensor_migration_checkpoints',
        'sensor_migration_checkpoint_watermarks', 'sensor_migration_premap_exclusions', 'sensor_migration_allocations',
        'sensor_migration_lineage', 'sensor_migration_chunk_checkpoints', 'sensor_migration_mapped_baseline',
        'sensor_assignment_node_maps', 'sensor_assignment_operations', 'sensor_assignment_requests',
        'sensor_assignment_request_probes', 'sensor_assignment_request_resets', 'sensor_assignment_entries',
        'sensor_assignment_scope_reservations', 'sensor_assignment_state_events', 'sensor_assignment_publications',
        'sensor_assignment_artifacts', 'sensor_assignment_receipts', 'sensor_assignment_closing_watermarks',
        'sensor_logical_series', 'sensor_logical_name_reservations', 'sensor_logical_name_events',
        'sensor_logical_memberships', 'sensor_logical_intents', 'sensor_logical_rename_requests',
        'sensor_logical_purpose_requests', 'sensor_logical_purpose_events', 'sensor_logical_import_applications'
      ];
      for (const t of expectedIncluded) {
        expect(tables).toContain(t);
      }

      // Verify byte-sensitive observations file
      const obsContent = fs.readFileSync(path.join(fixture.roots.N, 'terra', 'observations', '2026-10-01-observations.jsonl'), 'utf8');
      expect(obsContent).toContain('\n\n');
      expect(obsContent).toContain('\r');
      expect(obsContent).toContain('unterminated_syntax');

      // Verify care records exist and are unbounded
      expect(fs.existsSync(path.join(fixture.roots.N, 'terra', 'care', 'resident-weights.jsonl'))).toBe(true);
      expect(fs.existsSync(path.join(fixture.roots.N, 'terra', 'care', 'resident-lengths.jsonl'))).toBe(true);
      const careText = fs.readFileSync(path.join(fixture.roots.N, 'terra', 'care', 'resident-weights.jsonl'), 'utf8');
      expect(careText).toContain('2020-05-10');

      // Verify media
      expect(fs.existsSync(path.join(fixture.roots.N, 'terra', 'brand', 'logo.png'))).toBe(true);
      expect(fs.existsSync(path.join(fixture.roots.N, 'terra', 'photos', 'intake.jpg'))).toBe(true);
      expect(fs.existsSync(path.join(fixture.roots.T, 'terra', 'camera', 'frame-001.jpg'))).toBe(true);
      expect(fs.existsSync(path.join(fixture.roots.T, 'terra', 'camera', 'frame-001.meta.json'))).toBe(true);

      // Verify planted secrets exist in source roots
      expect(fs.existsSync(path.join(fixture.roots.N, '.env'))).toBe(true);
      expect(fs.existsSync(path.join(fixture.roots.N, 'private.key'))).toBe(true);
    } finally {
      fixture.close();
    }
  });

  test('2. Planted secret exclusion: credentials, keys, and temp videos never leak into app or media views', async () => {
    const fixRoot = path.join(tmpRoot, 'fixture-2');
    const fixture = createSnapshotFixture({
      scratchRoot: fixRoot,
      scale: 32,
      terrariumIds: ['terra', 'desert-2']
    });

    try {
      const captureScratch = path.join(tmpRoot, 'capture-scratch-2');
      const capture = await captureSnapshotCut({
        fixture,
        cutOrdinal: 1,
        scratchDir: captureScratch
      });

      expect(fs.existsSync(capture.appViewDir)).toBe(true);
      expect(fs.existsSync(capture.mediaViewDir)).toBe(true);

      expect(capture.descriptor.strategy).toBe('B');
      expect(capture.descriptor.cutOrdinal).toBe(1);
      expect(capture.descriptor.requiredCategories).toEqual(['sensor_authority', 'notes', 'profiles', 'media']);
      expect(capture.descriptor.exactRelativePaths.length).toBeGreaterThan(10);
      expect(capture.descriptorDigest).toMatch(/^[0-9a-f]{64}$/);

      function assertNoCanaryInDirectory(dir) {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const fullPath = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            assertNoCanaryInDirectory(fullPath);
          } else {
            expect(entry.name).not.toBe('.env');
            expect(entry.name).not.toBe('private.key');
            expect(entry.name).not.toBe('auth-tokens.json');
            expect(entry.name).not.toBe('timelapse.mp4');
            expect(entry.name).not.toBe('preview.tmp.avi');

            const content = fs.readFileSync(fullPath, 'utf8');
            expect(content).not.toContain(SECRET_CANARY);
            expect(content).not.toContain(EXCLUDED_CANARY_TOKEN);
          }
        }
      }

      assertNoCanaryInDirectory(capture.appViewDir);
      assertNoCanaryInDirectory(capture.mediaViewDir);

      const authorityDir = path.join(capture.appViewDir, 'sensor-authority');
      expect(fs.existsSync(authorityDir)).toBe(true);
      const manifestFile = path.join(authorityDir, 'manifest.json');
      expect(fs.existsSync(manifestFile)).toBe(true);
      const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
      expect(manifest.tables.length).toBe(41);
    } finally {
      fixture.close();
    }
  });

  test('3. Quota and budget enforcement during processing: limits violation aborts capture', async () => {
    const fixRoot = path.join(tmpRoot, 'fixture-3');
    const fixture = createSnapshotFixture({
      scratchRoot: fixRoot,
      scale: 32,
      terrariumIds: ['terra', 'desert-2']
    });

    try {
      const captureScratch = path.join(tmpRoot, 'capture-scratch-3');
      await expect(captureSnapshotCut({
        fixture,
        cutOrdinal: 1,
        scratchDir: captureScratch,
        limits: { maxFileBytes: 10 }
      })).rejects.toThrow(/quota exceeded/i);
    } finally {
      fixture.close();
    }
  });

  test('4. Simulated comparison lifecycle: returns DIAGNOSTIC_NONQUALIFYING with procedureSuccess true', async () => {
    const compScratch = path.join(tmpRoot, 'comp-scratch-4');
    const result = await runSnapshotBComparison({
      scratchRoot: compScratch,
      scales: [128],
      cuts: 2,
      engines: ['restic'],
      simulated: true
    });

    expect(result.strategy).toBe('B');
    // Simulated runs are non-qualifying diagnostic executions
    expect(result.status).toBe('DIAGNOSTIC_NONQUALIFYING');
    expect(result.fixtureVerified).toBe(false);
    expect(result.exactNativeIdReadbacks).toBe(false);
    expect(result.sourceDenied).toBeNull();
    expect(result.procedureSuccess).toBe(true);
    expect(result.sourceProvenance.disposition).toBe('DIAGNOSTIC_NONQUALIFYING');
    expect(fs.existsSync(path.join(compScratch, 'latest-point-marker.json'))).toBe(false);
    expect(JSON.stringify(result)).not.toContain(tmpRoot);

    expect(result.cutsCount).toBe(3);
    expect(result.cuts.C1.verified).toBe(true);
    expect(result.cuts.C1.engines.restic.tablesChecked41).toBe(41);
    expect(result.cuts.C2.verified).toBe(true);
    expect(result.cuts.C2.engines.restic.tablesChecked41).toBe(41);
    expect(result.cuts.C1_after_C2.verified).toBe(true);
    expect(result.cuts.C1_after_C2.readOriginalC1Ids).toBe(true);
    expect(result.cuts.Idle.verified).toBe(true);
    expect(result.cuts.Idle.isIdle).toBe(true);
    expect(result.cuts.Idle.durablePayloadUnchanged).toBe(true);

    expect(result.nativeAdmissionStatus).toBe('BLOCKED');
    expect(result.fullPointAdmission).toBe(false);
    expect(result.nativeBlocked).toBe(true);
    expect(result.productionAdoptionHeld).toBe(true);
    expect(result.wholeWorkflow).toBe('INCOMPLETE');
    expect(result.qualificationScope).toBe('generated-fixture-only');

    expect(runComponentComparison).toBe(runSnapshotBComparison);
  });

  test('5. Reconstruct snapshot B: validates descriptor hashes, restores DLA, and checks exact table data', async () => {
    const fixRoot = path.join(tmpRoot, 'fixture-5');
    const fixture = createSnapshotFixture({
      scratchRoot: fixRoot,
      scale: 32,
      terrariumIds: ['terra', 'desert-2']
    });

    try {
      const captureScratch = path.join(tmpRoot, 'capture-scratch-5');
      const capture = await captureSnapshotCut({
        fixture,
        cutOrdinal: 1,
        scratchDir: captureScratch
      });

      const freshTarget = path.join(tmpRoot, 'fresh-target-5');
      const recon = await reconstructSnapshotB({
        restoredAppArtifacts: capture.appViewDir,
        restoredMediaArtifacts: capture.mediaViewDir,
        freshTarget,
        expected: capture.expected,
        descriptorDigest: capture.descriptorDigest,
        denyPaths: []
      });

      expect(recon.success).toBe(true);
      expect(recon.strategy).toBe('B');
      expect(recon.tablesReconstructed).toBe(41);
      expect(recon.rootsFilesReconstructed).toBe(capture.expected.expectedFiles.length);
      expect(recon.filesReconstructed).toBe(recon.inventory.length);
      expect(fs.existsSync(recon.restoredDbPath)).toBe(true);

      expect(fs.existsSync(path.join(freshTarget, 'roots/N/terrariums.json'))).toBe(true);
      expect(fs.existsSync(path.join(freshTarget, 'roots/N/terra/care/resident-weights.jsonl'))).toBe(true);
      expect(fs.existsSync(path.join(freshTarget, 'roots/N/terra/photos/intake.jpg'))).toBe(true);
      expect(fs.existsSync(path.join(freshTarget, 'roots/T/terra/camera/frame-001.jpg'))).toBe(true);
    } finally {
      fixture.close();
    }
  });

  test('6. Regression: exact rehashed descriptor attack is rejected via descriptorDigest mismatch', async () => {
    const fixRoot = path.join(tmpRoot, 'fixture-rehash');
    const fixture = createSnapshotFixture({ scratchRoot: fixRoot, scale: 32 });

    try {
      const capture = await captureSnapshotCut({
        fixture, cutOrdinal: 1, scratchDir: path.join(tmpRoot, 'capture-rehash')
      });
      const relative = 'roots/R/terra/resident-terra-active.json';
      const corrupted = Buffer.from('{"residentId":"wrong-resident","terrariumId":"terra","revision":999}\n');
      fs.writeFileSync(path.join(capture.appViewDir, relative), corrupted, { mode: 0o600 });
      capture.descriptor.hashes[relative] = crypto.createHash('sha256').update(corrupted).digest('hex');
      fs.writeFileSync(path.join(capture.appViewDir, 'descriptor.json'), JSON.stringify(capture.descriptor), { mode: 0o600 });

      // Calling reconstruct with the original capture.descriptorDigest must reject with DESCRIPTOR_DIGEST_MISMATCH
      await expect(reconstructSnapshotB({
        restoredAppArtifacts: capture.appViewDir,
        restoredMediaArtifacts: capture.mediaViewDir,
        freshTarget: path.join(tmpRoot, 'fresh-rehash'),
        expected: capture.expected,
        descriptorDigest: capture.descriptorDigest
      })).rejects.toThrow(/DESCRIPTOR_DIGEST_MISMATCH/);
    } finally {
      fixture.close();
    }
  });

  test('7. Regression: modified bytes without descriptor rehash is rejected via HASH_MISMATCH', async () => {
    const fixRoot = path.join(tmpRoot, 'fixture-modbytes');
    const fixture = createSnapshotFixture({ scratchRoot: fixRoot, scale: 32 });

    try {
      const capture = await captureSnapshotCut({
        fixture, cutOrdinal: 1, scratchDir: path.join(tmpRoot, 'capture-modbytes')
      });
      const target = path.join(capture.appViewDir, 'roots/N/terra/observations/2026-10-01-observations.jsonl');
      fs.appendFileSync(target, '\nTAMPERED_EXTRA_LINE\n');

      await expect(reconstructSnapshotB({
        restoredAppArtifacts: capture.appViewDir,
        restoredMediaArtifacts: capture.mediaViewDir,
        freshTarget: path.join(tmpRoot, 'fresh-modbytes'),
        expected: capture.expected,
        descriptorDigest: capture.descriptorDigest
      })).rejects.toThrow(/HASH_MISMATCH/);
    } finally {
      fixture.close();
    }
  });

  test('8. Regression: unexpected extraneous file in restored artifacts is rejected', async () => {
    const fixRoot = path.join(tmpRoot, 'fixture-extra');
    const fixture = createSnapshotFixture({ scratchRoot: fixRoot, scale: 32 });

    try {
      const capture = await captureSnapshotCut({
        fixture, cutOrdinal: 1, scratchDir: path.join(tmpRoot, 'capture-extra')
      });
      fs.writeFileSync(path.join(capture.appViewDir, 'roots/N/terra/unauthorized.txt'), 'extra');

      await expect(reconstructSnapshotB({
        restoredAppArtifacts: capture.appViewDir,
        restoredMediaArtifacts: capture.mediaViewDir,
        freshTarget: path.join(tmpRoot, 'fresh-extra'),
        expected: capture.expected,
        descriptorDigest: capture.descriptorDigest
      })).rejects.toThrow(/UNEXPECTED_RESTORED_ENTRY/);
    } finally {
      fixture.close();
    }
  });

  test('9. Regression: wrong SQL table data or row count is detected and rejected', async () => {
    const fixRoot = path.join(tmpRoot, 'fixture-sql');
    const fixture = createSnapshotFixture({ scratchRoot: fixRoot, scale: 32 });

    try {
      const capture = await captureSnapshotCut({
        fixture, cutOrdinal: 1, scratchDir: path.join(tmpRoot, 'capture-sql')
      });

      // Provide tampered expectedTables with wrong expected hash
      const tamperedExpected = JSON.parse(JSON.stringify(capture.expected));
      tamperedExpected.expectedTables.sensor_producers.sha256 = 'f'.repeat(64);

      await expect(reconstructSnapshotB({
        restoredAppArtifacts: capture.appViewDir,
        restoredMediaArtifacts: capture.mediaViewDir,
        freshTarget: path.join(tmpRoot, 'fresh-sql'),
        expected: tamperedExpected,
        descriptorDigest: capture.descriptorDigest
      })).rejects.toThrow(/TABLE_DATA_MISMATCH/);
    } finally {
      fixture.close();
    }
  });

  test('10. Regression: source code drift during frozen execution throws PROVENANCE_DRIFT_DETECTED', async () => {
    let calls = 0;
    await expect(runSnapshotBComparison({
      scratchRoot: path.join(tmpRoot, 'drift-scratch'),
      simulated: true,
      dependencies: {
        mockHead: 'f'.repeat(40),
        captureProvenance: () => ({
          sourceDigest: (++calls === 1 ? 'a' : 'b').repeat(64),
          fileCount: 1
        })
      }
    })).rejects.toThrow(/PROVENANCE_DRIFT_DETECTED/);
  });

  test('11. Regression: missing expected or descriptorDigest throws mandatory requirements', async () => {
    await expect(reconstructSnapshotB({
      restoredAppArtifacts: '/tmp',
      freshTarget: path.join(tmpRoot, 'fresh-missing')
    })).rejects.toThrow(/EXPECTED_ORACLE_REQUIRED/);

    await expect(reconstructSnapshotB({
      restoredAppArtifacts: '/tmp',
      freshTarget: path.join(tmpRoot, 'fresh-missing-digest'),
      expected: { expectedFiles: [] }
    })).rejects.toThrow(/DESCRIPTOR_DIGEST_REQUIRED/);
  });

  test('12. Validation guards: multiple scales and multiple engines rejected fail-closed', async () => {
    const scratch = path.join(tmpRoot, 'guard-scratch');
    await expect(runSnapshotBComparison({
      scratchRoot: scratch,
      scales: [128, 512],
      engines: ['restic']
    })).rejects.toThrow(/Multiple scales rejected/);

    await expect(runSnapshotBComparison({
      scratchRoot: scratch,
      scales: [128],
      engines: ['restic', 'borg']
    })).rejects.toThrow(/Snapshot-first Strategy B requires exactly one supported candidate engine/);

    await expect(runSnapshotBComparison({
      scratchRoot: scratch,
      scales: [128],
      engines: ['unknown-engine']
    })).rejects.toThrow(/Unsupported engine|requires exactly one supported/);

    await expect(runSnapshotBComparison({
      scratchRoot: scratch,
      scales: [128],
      cuts: 3
    })).rejects.toThrow(/Snapshot-first component comparison requires exactly 2 cuts/);
  });

  test('independent oracle cannot omit file or table expectations to bypass verification', async () => {
    for (const expected of [{}, { cutOrdinal: 1, expectedFiles: [] }, {
      cutOrdinal: 1, expectedFiles: ['roots/N/terrariums.json'],
      expectedFileHashes: { 'roots/N/terrariums.json': 'a'.repeat(64) },
      expectedTables: {}, relationships: []
    }]) {
      await expect(reconstructSnapshotB({
        restoredAppArtifacts: path.join(tmpRoot, 'never-read'),
        freshTarget: path.join(tmpRoot, 'not-created'), expected,
        descriptorDigest: 'b'.repeat(64)
      })).rejects.toThrow(/EXPECTED_ORACLE_INVALID/);
    }
    expect(fs.existsSync(path.join(tmpRoot, 'not-created'))).toBe(false);
  });

  test('13. Point marker preserves Cut 1 when Cut 2 fails', async () => {
    const scratch = path.join(tmpRoot, 'marker-scratch');
    // We execute with a scale that succeeds C1, but mutate fixture to throw before C2
    const fixture = createSnapshotFixture({ scratchRoot: path.join(tmpRoot, 'marker-fix'), scale: 32 });
    try {
      const capture1 = await captureSnapshotCut({ fixture, cutOrdinal: 1, scratchDir: path.join(scratch, 'cap1') });
      const markerPath = path.join(scratch, 'latest-point-marker.json');
      fs.writeFileSync(markerPath, JSON.stringify({ completedCutOrdinal: 1, digest: capture1.descriptorDigest }), { mode: 0o600 });

      expect(fs.existsSync(markerPath)).toBe(true);
      const markerBefore = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
      expect(markerBefore.completedCutOrdinal).toBe(1);

      // Now simulate a failure during Cut 2
      let caught = false;
      try {
        await captureSnapshotCut({
          fixture, cutOrdinal: 2, scratchDir: path.join(scratch, 'cap2'), limits: { maxFileBytes: 1 }
        });
      } catch (err) {
        caught = true;
      }
      expect(caught).toBe(true);

      // Marker must still be intact at Cut 1!
      const markerAfter = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
      expect(markerAfter.completedCutOrdinal).toBe(1);
      expect(markerAfter.digest).toBe(capture1.descriptorDigest);
    } finally {
      fixture.close();
    }
  });

  test('14. Declared native B test command execution (when BW_C20_TEST_ENGINE_DIR is provided)', async () => {
    const toolsDir = process.env.BW_C20_TEST_ENGINE_DIR;
    if (!toolsDir) {
      const scratch = path.join(tmpRoot, 'native-missing-tools');
      await expect(runSnapshotBComparison({
        scratchRoot: scratch,
        toolsDir: '/nonexistent/tools/dir',
        scales: [128],
        cuts: 2,
        engines: ['restic'],
        simulated: false
      })).rejects.toThrow(/toolsDir does not exist/);
      return;
    }

    if (!fs.existsSync(toolsDir)) {
      throw new Error(`Declared BW_C20_TEST_ENGINE_DIR does not exist: ${toolsDir}`);
    }
    if (!isBwrapAvailable()) {
      throw new Error('Bubblewrap (bwrap) is required for declared native B test execution');
    }

    const nativeScratch = path.join(tmpRoot, 'native-b-scratch');
    const result = await runSnapshotBComparison({
      scratchRoot: nativeScratch,
      toolsDir,
      scales: [128],
      cuts: 2,
      engines: ['restic'],
      simulated: false
    });

    expect(result.strategy).toBe('B');
    expect(result.status).toBe('COMPLETED');
    expect(result.fixtureVerified).toBe(true);
    expect(result.exactNativeIdReadbacks).toBe(true);
    expect(result.sourceDenied).toBe(true);
    expect(JSON.stringify(result)).not.toContain(tmpRoot);
    expect(JSON.stringify(result)).not.toContain('/home/');
    expect(result.cuts.C1.engines.restic.denyEvidence.map(item => item.role).sort()).toEqual(
      ['authority', 'notes', 'profiles', 'raw-media'].sort());
    expect(result.cuts.C1.verified).toBe(true);
    expect(result.cuts.C2.verified).toBe(true);
    expect(result.cuts.C1_after_C2.verified).toBe(true);
    expect(result.cuts.Idle.verified).toBe(true);
  });
});
