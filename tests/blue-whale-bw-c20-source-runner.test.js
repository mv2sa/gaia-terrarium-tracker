'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { createControlledFixture, applyFixtureDelta, BASE_ROWID } = require('../tools/blue-whale/bw-c20-source-proof/fixtures');
const { createWitness, computeWitnessDigest } = require('../tools/blue-whale/bw-c20-source-proof/witness');
const { captureAuthorityDelta } = require('../tools/blue-whale/bw-c20-source-proof/capture');
const { seedJsonlState, captureJsonlDelta, sha256 } = require('../tools/blue-whale/bw-c20-source-proof/jsonl');
const { seedFragments, stageDelta, loadAdmissionIndex } = require('../tools/blue-whale/bw-c20-source-proof/fragments');
const { reconstructPoint } = require('../tools/blue-whale/bw-c20-source-proof/reconstruct');
const { runWorkerTask } = require('../tools/blue-whale/bw-c20-source-proof/worker');
const { parseStraceOutput, calibrateStraceProbe, NodeExecutionMeter } = require('../tools/blue-whale/bw-c20-source-proof/meter');
const { updatePhysicalEngineViews, assembleRestoredArchive } = require('../tools/blue-whale/bw-c20-source-proof/engine-points');
const { issueResearchReceipt, runEvaluation } = require('../tools/blue-whale/bw-c20-source-proof/runner');
const { parseRunArgs } = require('../tools/blue-whale/bw-c20-source-proof/run');
const { createFullPositiveProjection } = require('../tools/blue-whale/bw-c20-synthetic-evaluation/projection');
const { verifySourceToRestored } = require('../tools/blue-whale/bw-c20-synthetic-evaluation/oracle');
const { verifySourceOracleIndependent } = require('../tools/blue-whale/bw-c20-source-proof/proof');

describe('BW-C20 Source Proof Lane Integration & Runner Test Suite', () => {
  let root;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-runner-unit-'));
  });

  afterEach(() => {
    if (root && fs.existsSync(root)) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('METER: parses expanded syscalls (preadv, copy_file_range, mmap) and marks unparsed source INCOMPLETE', () => {
    const sourceDir = path.join(root, 'source-test');
    fs.mkdirSync(sourceDir, { recursive: true });
    const sourceFile = path.join(sourceDir, 'data.bin');

    // 1. Normal read and copy_file_range syscall trace without source mmap
    const sampleTrace = [
      `[pid 100] openat(AT_FDCWD, "${sourceFile}", O_RDONLY) = 3`,
      `[pid 100] preadv(3<${sourceFile}>, [{"\\0", 16}], 1, 0) = 16`,
      `[pid 100] copy_file_range(3<${sourceFile}>, NULL, 4</tmp/dest>, NULL, 26, 0) = 26`,
      `[pid 100] close(3) = 0`
    ].join('\n');

    const parsed = parseStraceOutput(sampleTrace, { sourceBoundary: sourceDir });
    expect(parsed.status).toBe('COMPLETE');
    expect(parsed.source_reads_bytes).toBe(42); // 16 (preadv) + 26 (copy_file_range) = 42
    expect(parsed.mmap_source_detected).toBe(false);

    // 2. Source mmap marks status INCOMPLETE and detects mmap on source
    const mmapTrace = [
      `[pid 100] openat(AT_FDCWD, "${sourceFile}", O_RDONLY) = 3`,
      `[pid 100] mmap(NULL, 4096, PROT_READ, MAP_SHARED, 3<${sourceFile}>, 0) = 0x7f1000`
    ].join('\n');
    const parsedMmap = parseStraceOutput(mmapTrace, { sourceBoundary: sourceDir });
    expect(parsedMmap.mmap_source_detected).toBe(true);
    expect(parsedMmap.status).toBe('INCOMPLETE');
    expect(parsedMmap.source_reads_bytes).toBeNull();

    // 3. Unparsed/unresolved trace on source file marks status INCOMPLETE (never fake 0 COMPLETE)
    const incompleteTrace = [
      `[pid 100] preadv(3<${sourceFile}>, <unfinished ...>`,
      `[pid 100] <... preadv resumed> ) = ?`
    ].join('\n');

    const parsedIncomplete = parseStraceOutput(incompleteTrace, { sourceBoundary: sourceDir });
    expect(parsedIncomplete.status).toBe('INCOMPLETE');
  });

  test('WORKER: seeds fragments and initializes private RAW source jsonl states without projection borrowing', async () => {
    const sourcesDir = path.join(root, 'sources');
    const projStaging = path.join(root, 'proj-staging');
    const archiveDir = path.join(root, 'archive');

    const fixture = createControlledFixture({ root: sourcesDir, scale: 128 });
    try {
      createFullPositiveProjection({
        sourceAppDir: fixture.appDir,
        db: fixture.db,
        targetDir: projStaging
      });

      const seedResult = await runWorkerTask({
        root,
        kind: 'seed',
        projectionDir: projStaging,
        mediaDir: fixture.mediaDir,
        sourceAppDir: fixture.appDir,
        targetDir: archiveDir,
        context: fixture.context,
        cut: fixture.seedCut
      });

      expect(seedResult.pointId).toMatch(/^[0-9a-f]{64}$/);

      // Verify rawJsonlStates are initialized against RAW source files, NOT projection files
      const weightRel = 'care/resident-weights.jsonl';
      const rawCareState = seedResult.rawJsonlStates[weightRel];
      expect(rawCareState).toBeDefined();

      const rawCareStat = fs.statSync(path.join(fixture.appDir, weightRel));
      expect(rawCareState.sourceIdentity.ino).toBe(rawCareStat.ino);
      expect(rawCareState.sourceIdentity.size).toBe(rawCareStat.size);
    } finally {
      fixture.close();
    }
  });

  test('full-source oracle rejects every unexpected restored file, including excluded secret canaries', () => {
    const fixture = createControlledFixture({ root: path.join(root, 'source-oracle'), scale: 128 });
    try {
      const restored = path.join(root, 'oracle-restored');
      createFullPositiveProjection({ sourceAppDir: fixture.appDir, db: fixture.db, targetDir: restored });
      fs.cpSync(fixture.mediaDir, path.join(restored, 'media'), { recursive: true, preserveTimestamps: true });
      const settings = { sourceDbPath: fixture.dbPath, sourceAppDir: fixture.appDir, mediaDir: fixture.mediaDir,
        restoredDir: restored, scale: 128, deltaOrdinal: 0 };
      expect(verifySourceOracleIndependent(settings).ok).toBe(true);
      const leaked = path.join(restored, 'N/terra/misplaced.env.key.pem');
      fs.copyFileSync(path.join(fixture.appDir, 'N/terra/misplaced.env.key.pem'), leaked);
      const result = verifySourceOracleIndependent(settings);
      expect(result.ok).toBe(false);
      expect(result.unexpectedFiles).toContain('N/terra/misplaced.env.key.pem');
      expect(result.canaryLeaks).toContain('N/terra/misplaced.env.key.pem');
    } finally { fixture.close(); }
  });

  test('OMITTED/REHASHED ROW: full oracle detects unrecorded DB insert or altered witness payload hash', () => {
    const sourcesDir = path.join(root, 'sources');
    const fixture = createControlledFixture({ root: sourcesDir, scale: 128 });
    try {
      // Direct unauthorized write into database that bypasses witness
      fixture.db.prepare(`
        INSERT INTO sensor_events (
          rowid, producer_id, generation_id, sequence, payload_hash, event_type,
          terrarium_id, label, config_revision_id, calibration_revision_id,
          observed_at_utc, original_timestamp, source_timezone, received_at_utc,
          raw_value, raw_unit, calibrated_value, calibrated_unit,
          heater_state, heater_reason
        ) VALUES (
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?
        )
      `).run(
        BASE_ROWID + 7777n, 'producer-a', 'generation-a', 7777, '0'.repeat(64), 'reading',
        'terra', 'temp', 'config-a', 'calibration-a',
        '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z', 'UTC', '2026-10-01T00:00:00.000Z',
        25.0, 'C', 25.0, 'C', null, null
      );

      const emptyRestored = path.join(root, 'empty-restored');
      fs.mkdirSync(path.join(emptyRestored, 'sensor-authority'), { recursive: true });

      // Oracle comparing source DB against empty/omitted restored output must detect mismatch
      const verification = verifySourceToRestored({
        sourceDb: fixture.db,
        sourceAppDir: fixture.appDir,
        mediaDir: fixture.mediaDir,
        restoredDir: emptyRestored,
        obsFixture: { expectedKeptBytes: Buffer.alloc(0) }
      });

      expect(verification.ok).toBe(false);
      expect(verification.missing_files.length + verification.mismatched_files.length).toBeGreaterThan(0);
    } finally {
      fixture.close();
    }
  });

  test('REPLAY & CONTINUITY: stageDelta rejects gapped cut ordinals and conflicting replays', () => {
    const archiveDir = path.join(root, 'archive');
    const projStaging = path.join(root, 'proj');
    const sourcesDir = path.join(root, 'sources');

    const fixture = createControlledFixture({ root: sourcesDir, scale: 128 });
    try {
      createFullPositiveProjection({ sourceAppDir: fixture.appDir, db: fixture.db, targetDir: projStaging });

      const seed = seedFragments({
        projectionDir: projStaging,
        mediaDir: fixture.mediaDir,
        targetDir: archiveDir,
        context: fixture.context,
        cut: { ordinal: 0, parentOrdinal: null }
      });

      const { witness } = applyFixtureDelta(fixture, { ordinal: 1 });

      // Gapped cut: cut ordinal 5 when parent ordinal is 0
      const gappedWitness = {
        ...witness,
        cut: { ordinal: 5, parentOrdinal: 0 }
      };
      gappedWitness.digest = computeWitnessDigest(gappedWitness);

      expect(() => stageDelta({
        targetDir: archiveDir,
        parentPoint: seed.point,
        context: fixture.context,
        witness: gappedWitness,
        tableChanges: {},
        fileChanges: {},
        mediaChanges: []
      })).toThrow(/safe-integer sequence/i);

      // Successfully stage cut 1
      const delta1 = stageDelta({
        targetDir: archiveDir,
        parentPoint: seed.point,
        context: fixture.context,
        witness,
        tableChanges: {},
        fileChanges: {},
        mediaChanges: []
      });

      // Context / incarnation mismatch rejection
      const mismatchWitness = {
        ...witness,
        incarnation: crypto.randomUUID()
      };
      mismatchWitness.digest = computeWitnessDigest(mismatchWitness);

      expect(() => stageDelta({
        targetDir: archiveDir,
        parentPoint: seed.point,
        context: { ...fixture.context, incarnation: mismatchWitness.incarnation },
        witness: mismatchWitness,
        tableChanges: {},
        fileChanges: {},
        mediaChanges: []
      })).toThrow(/Incarnation mismatch/);

      // Conflicting replay: same cut 1, different point content
      expect(() => stageDelta({
        targetDir: archiveDir,
        parentPoint: seed.point,
        context: fixture.context,
        witness,
        tableChanges: {},
        fileChanges: {
          'care/resident-weights.jsonl': {
            category: 'care',
            operation: 'append',
            fragments: [{ bytes: Buffer.from('{"extra":true}\n') }]
          }
        },
        mediaChanges: []
      })).toThrow(/Conflicting delta replay/);

      // Identical replay: returns existing point without error
      const replay = stageDelta({
        targetDir: archiveDir,
        parentPoint: seed.point,
        context: fixture.context,
        witness,
        tableChanges: {},
        fileChanges: {},
        mediaChanges: []
      });
      expect(replay.pointId).toBe(delta1.pointId);
      expect(replay.accounting.replayed).toBe(true);
    } finally {
      fixture.close();
    }
  });

  test('JSONL DELTA: rejects source file truncation and device/inode replacement', () => {
    const careFile = path.join(root, 'resident-weights.jsonl');
    fs.writeFileSync(careFile, '{"date":"2026-10-01","weight_g":45.0}\n');

    const { state } = seedJsonlState({ sourceFile: careFile, category: 'care' });

    // Truncate file
    fs.writeFileSync(careFile, '');
    expect(() => captureJsonlDelta({ sourceFile: careFile, state }))
      .toThrow(/Source file truncated/);

    // Replace file with new inode
    fs.renameSync(careFile, careFile + '.previous');
    fs.writeFileSync(careFile, '{"date":"2026-10-01","weight_g":45.0}\n{"extra":1}\n');
    const oldStat = fs.statSync(careFile + '.previous');
    const repStat = fs.statSync(careFile);
    expect(repStat.dev !== oldStat.dev || repStat.ino !== oldStat.ino).toBe(true);
    expect(() => captureJsonlDelta({ sourceFile: careFile, state }))
      .toThrow(/Source file was replaced/);
  });

  test('CORRUPT FRAGMENTS: reconstructPoint detects corrupted object fragment SHA-256 mismatch', () => {
    const archiveDir = path.join(root, 'archive');
    const projStaging = path.join(root, 'proj');
    const sourcesDir = path.join(root, 'sources');

    const fixture = createControlledFixture({ root: sourcesDir, scale: 128 });
    try {
      createFullPositiveProjection({ sourceAppDir: fixture.appDir, db: fixture.db, targetDir: projStaging });

      const seed = seedFragments({
        projectionDir: projStaging,
        mediaDir: fixture.mediaDir,
        targetDir: archiveDir,
        context: fixture.context,
        cut: { ordinal: 0, parentOrdinal: null }
      });

      // Corrupt a stored fragment file on disk
      const fragDir = path.join(archiveDir, 'fragments');
      const fragFiles = fs.readdirSync(fragDir);
      expect(fragFiles.length).toBeGreaterThan(0);

      const targetFrag = path.join(fragDir, fragFiles[0]);
      const buf = fs.readFileSync(targetFrag);
      buf[0] ^= 0xff; // flip byte
      fs.writeFileSync(targetFrag, buf);

      const targetOut = path.join(root, 'reconstruct-fail');
      expect(() => reconstructPoint({
        archiveDir,
        pointId: seed.pointId,
        targetDir: targetOut
      })).toThrow(/SHA-256 mismatch/i);
    } finally {
      fixture.close();
    }
  });

  test('PENDING & PARTIAL CUT: pending cut does not issue verified receipt or advance cut ordinal', () => {
    const sourcesDir = path.join(root, 'sources');
    const fixture = createControlledFixture({ root: sourcesDir, scale: 128 });
    try {
      const pendingRes = applyFixtureDelta(fixture, { pendingCut: true });
      expect(pendingRes.pending).toBe(true);
      expect(pendingRes.witness).toBeNull();
      expect(fixture.lastCut.ordinal).toBe(0);

      const receiptDir = path.join(root, 'receipts');
      // No receipt should exist
      expect(fs.existsSync(receiptDir)).toBe(false);

      const partialRes = applyFixtureDelta(fixture, { partialCategoryMutation: true });
      expect(partialRes.witness).toBeNull();
      expect(fixture.lastCut.ordinal).toBe(0);
    } finally {
      fixture.close();
    }
  });

  test('DURING-CAPTURE DRIFT: captureAuthorityDelta detects concurrent file mutation during capture', () => {
    const sourcesDir = path.join(root, 'sources');
    const fixture = createControlledFixture({ root: sourcesDir, scale: 128 });
    try {
      const { witness } = applyFixtureDelta(fixture);

      expect(() => captureAuthorityDelta({
        db: fixture.db,
        witness,
        context: fixture.context,
        parentCut: fixture.seedCut,
        containedSourceRoots: { root: fixture.root, appDir: fixture.appDir, mediaDir: fixture.mediaDir, dbPath: fixture.dbPath },
        onDuringCapture: () => {
          // Mutate a file during capture
          const pPath = path.join(fixture.appDir, 'R/terra/synthetic-resident-1.json');
          fs.writeFileSync(pPath, '{"drift": true}\n');
        }
      })).toThrow(/File mutated concurrently during capture/);
    } finally {
      fixture.close();
    }
  });

  test('CONTINUITY ENVELOPE: stageDelta rejects keeper continuity document exceeding 10 MiB research cap', () => {
    const archiveDir = path.join(root, 'archive');
    const projStaging = path.join(root, 'proj');
    const sourcesDir = path.join(root, 'sources');

    const fixture = createControlledFixture({ root: sourcesDir, scale: 128 });
    try {
      createFullPositiveProjection({ sourceAppDir: fixture.appDir, db: fixture.db, targetDir: projStaging });

      const seed = seedFragments({
        projectionDir: projStaging,
        mediaDir: fixture.mediaDir,
        targetDir: archiveDir,
        context: fixture.context,
        cut: { ordinal: 0, parentOrdinal: null }
      });

      const { witness } = applyFixtureDelta(fixture);

      const oversizedBuf = Buffer.alloc(11 * 1024 * 1024, 0x20); // 11 MiB
      const fileChanges = {
        'N/keeper-continuity/events.json': {
          category: 'continuity',
          operation: 'replace',
          bytes: oversizedBuf
        }
      };

      expect(() => stageDelta({
        targetDir: archiveDir,
        parentPoint: seed.point,
        context: fixture.context,
        witness,
        tableChanges: {},
        fileChanges,
        mediaChanges: []
      })).toThrow(/exceeds the named research envelope/i);
    } finally {
      fixture.close();
    }
  });

  test('MODALITY SEPARATION: app view contains no media frames; media view contains no table fragments', () => {
    const archiveDir = path.join(root, 'archive');
    const appView = path.join(root, 'app-view');
    const mediaView = path.join(root, 'media-view');
    const sourcesDir = path.join(root, 'sources');

    const fixture = createControlledFixture({ root: sourcesDir, scale: 128 });
    try {
      const projStaging = path.join(root, 'proj');
      createFullPositiveProjection({ sourceAppDir: fixture.appDir, db: fixture.db, targetDir: projStaging });

      const seed = seedFragments({
        projectionDir: projStaging,
        mediaDir: fixture.mediaDir,
        targetDir: archiveDir,
        context: fixture.context,
        cut: { ordinal: 0, parentOrdinal: null }
      });

      const pointJson = JSON.parse(fs.readFileSync(path.join(archiveDir, 'points', `${seed.pointId}.json`), 'utf8'));

      updatePhysicalEngineViews({
        archiveDir,
        appViewDir: appView,
        mediaViewDir: mediaView,
        point: pointJson,
        pointId: seed.pointId,
        mediaFiles: []
      });

      // App view must have points/ and fragments/ subdirectories
      expect(fs.existsSync(path.join(appView, 'points'))).toBe(true);
      expect(fs.existsSync(path.join(appView, 'fragments'))).toBe(true);
      // App view must NOT have media files
      expect(fs.existsSync(path.join(appView, 'media'))).toBe(false);

      // Media view must NOT have points or fragments directories
      expect(fs.existsSync(path.join(mediaView, 'points'))).toBe(false);
      expect(fs.existsSync(path.join(mediaView, 'fragments'))).toBe(false);
    } finally {
      fixture.close();
    }
  });

  test('RECEIPT: issues research receipt with explicit non-production policy caveat and rejects non-64hex native IDs', () => {
    const scratch = path.join(root, 'scratch-receipt');
    fs.mkdirSync(scratch, { recursive: true });

    // Reject fake non-64-hex native IDs
    expect(() => issueResearchReceipt({
      scratchDir: scratch,
      scale: 128,
      engineName: 'restic',
      pointId: '0'.repeat(64),
      descriptorDigest: '1'.repeat(64),
      witnessDigest: '2'.repeat(64),
      oracleDigest: '3'.repeat(64),
      appNativeId: 'snap-12345',
      mediaNativeId: 'b'.repeat(64)
    })).toThrow(/Invalid app 64-hex native ID/);

    // Valid 64-hex native IDs succeed
    const receipt = issueResearchReceipt({
      scratchDir: scratch,
      scale: 128,
      engineName: 'restic',
      pointId: '0'.repeat(64),
      descriptorDigest: '1'.repeat(64),
      witnessDigest: '2'.repeat(64),
      oracleDigest: '3'.repeat(64),
      appNativeId: 'a'.repeat(64),
      mediaNativeId: 'b'.repeat(64)
    });

    expect(receipt.procedure_status).toBe('PASS');
    expect(receipt.policy_conformance).toMatch(/NOT_DEMONSTRATED/);
    expect(receipt.verified).toBe(true);
    expect(receipt.app_native_id).toBe('a'.repeat(64));
    expect(receipt.media_native_id).toBe('b'.repeat(64));

    const receiptFile = path.join(scratch, 'receipts', 'restic-scale-128-receipt.json');
    expect(fs.existsSync(receiptFile)).toBe(true);
  });

  test('CLI & RUNNER: validates --trace-mode argument parsing, duplicate flags, and invalid mode rejection', async () => {
    // 1. Default when omitted
    const defaultOpts = parseRunArgs(['--tools-dir', '/tmp', '--scratch-root', '/tmp', '--execute']);
    expect(defaultOpts.traceMode).toBe('default');

    // 2. Explicit classic mode
    const classicOpts = parseRunArgs(['--tools-dir', '/tmp', '--scratch-root', '/tmp', '--trace-mode', 'classic', '--execute']);
    expect(classicOpts.traceMode).toBe('classic');

    // 3. Equals format --trace-mode=classic
    const equalsOpts = parseRunArgs(['--tools-dir', '/tmp', '--scratch-root', '/tmp', '--trace-mode=classic', '--execute']);
    expect(equalsOpts.traceMode).toBe('classic');

    // 4. Invalid mode rejection
    expect(() => parseRunArgs(['--trace-mode', 'invalid_mode']))
      .toThrow(/Invalid --trace-mode/);

    // 5. Duplicate flag rejection
    expect(() => parseRunArgs(['--trace-mode', 'classic', '--trace-mode', 'default']))
      .toThrow(/Duplicate --trace-mode/);

    // 6. Missing value rejection
    expect(() => parseRunArgs(['--trace-mode']))
      .toThrow(/--trace-mode requires a mode/);

    // 7. runEvaluation validates traceMode
    await expect(runEvaluation({
      toolsDir: '/tmp',
      scratchRoot: '/tmp/uncreated',
      traceMode: 'unsupported_mode'
    })).rejects.toThrow(/Invalid traceMode/);
  });
});
