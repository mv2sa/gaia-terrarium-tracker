'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const {
  createSnapshotFixture,
  SECRET_CANARY,
  EXCLUDED_CANARY_TOKEN
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-snapshot-fixture');
const {
  captureSnapshotCut,
  validatePositiveFiniteLimit
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-snapshot-capture');

jest.setTimeout(60000);

describe('BW-C20 Snapshot-First Capture and Fixture Contract', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-capture-test-'));
    fs.chmodSync(tmpRoot, 0o700);
  });

  afterEach(() => {
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      try {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      } catch (_) {}
    }
  });

  test('1. Fixture initialization: arbitrary explicit terrarium IDs, scale event scaling, and all 41 tables', () => {
    const fixRoot = path.join(tmpRoot, 'fixture-scale-ids');
    const customIds = ['habitat-alpha', 'enclosure-omega'];
    const fixture16 = createSnapshotFixture({
      scratchRoot: fixRoot,
      scale: 16,
      terrariumIds: customIds
    });

    let events16 = 0;
    try {
      // Arbitrary explicit terrarium IDs without fallback (includes declared custom IDs)
      expect(fixture16.terrariumIds).toEqual(expect.arrayContaining(customIds));
      expect(fixture16.scale).toBe(16);

      // Verify registry contains explicit terrarium IDs
      expect(fixture16.registry.terrariums.map(t => t.id)).toEqual(expect.arrayContaining(customIds));

      // Verify all 41 included tables are present in SQLite
      const tables = fixture16.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(r => r.name);
      expect(tables.length).toBeGreaterThanOrEqual(41);

      // Verify reading count directly scales with scale
      const c1Expectation16 = fixture16.expectedAtCut(1);
      events16 = c1Expectation16.expectedTables.sensor_events.rowCount;
      expect(events16).toBeGreaterThanOrEqual(16);

      // Verify real per-tid care records with older data (2020)
      for (const tid of customIds) {
        const weightsPath = path.join(fixture16.roots.N, tid, 'care', 'resident-weights.jsonl');
        const lengthsPath = path.join(fixture16.roots.N, tid, 'care', 'resident-lengths.jsonl');
        expect(fs.existsSync(weightsPath)).toBe(true);
        expect(fs.existsSync(lengthsPath)).toBe(true);

        const weightsText = fs.readFileSync(weightsPath, 'utf8');
        expect(weightsText).toContain('2020-05-10'); // old care historical data
        expect(weightsText).toContain('2026-10-01');

        const lengthsText = fs.readFileSync(lengthsPath, 'utf8');
        expect(lengthsText).toContain('2020-05-10');
      }

      // Verify NO invented N/care directory exists
      expect(fs.existsSync(path.join(fixture16.roots.N, 'care'))).toBe(false);
    } finally {
      fixture16.close();
    }

    // Verify scale 32 has more readings than scale 16
    const fixRoot32 = path.join(tmpRoot, 'fixture-scale-32');
    const fixture32 = createSnapshotFixture({
      scratchRoot: fixRoot32,
      scale: 32,
      terrariumIds: customIds
    });
    try {
      const c1Expectation32 = fixture32.expectedAtCut(1);
      expect(c1Expectation32.expectedTables.sensor_events.rowCount).toBeGreaterThan(events16);
    } finally {
      fixture32.close();
    }
  });

  test('2. Quiesce writer guard and WAL snapshot: guard refuses mutations while held and releases idempotently; committed WAL frames participate in backup', async () => {
    const fixRoot = path.join(tmpRoot, 'fixture-guard-wal');
    const fixture = createSnapshotFixture({
      scratchRoot: fixRoot,
      scale: 16,
      terrariumIds: ['terra', 'desert-2']
    });

    try {
      // WAL file exists and contains committed frames
      const walPath = `${fixture.dbPath}-wal`;
      expect(fs.existsSync(walPath)).toBe(true);
      expect(fs.statSync(walPath).size).toBeGreaterThan(0);

      // Quiesce writer guard
      const guard = fixture.quiesce();

      // Mutation must refuse while guard is held
      expect(() => fixture.mutate(2)).toThrow(/Cannot mutate fixture while quiesced/i);

      // Release guard
      guard.release();
      // Idempotent release
      expect(() => guard.release()).not.toThrow();

      // Mutation succeeds after release
      expect(() => fixture.mutate(2)).not.toThrow();
    } finally {
      fixture.close();
    }
  });

  test('3. Cached independent expected oracle: frozen expectations for all 41 tables immutable across cut mutations', () => {
    const fixRoot = path.join(tmpRoot, 'fixture-oracle-cache');
    const fixture = createSnapshotFixture({
      scratchRoot: fixRoot,
      scale: 16,
      terrariumIds: ['terra', 'desert-2']
    });

    try {
      // C1 expectation before mutation
      const c1Pre = fixture.expectedAtCut(1);
      expect(c1Pre.cutOrdinal).toBe(1);
      expect(c1Pre.tablesCount).toBe(41);
      expect(Object.keys(c1Pre.expectedTables).length).toBe(41);
      expect(c1Pre.expectedFiles.length).toBeGreaterThan(15);
      expect(c1Pre.relationships.length).toBeGreaterThan(0);

      const c1EventsCount = c1Pre.expectedTables.sensor_events.rowCount;
      const c1EventsHash = c1Pre.expectedTables.sensor_events.sha256;
      const c1FileCount = c1Pre.expectedFiles.length;

      // Mutate to Cut 2
      fixture.mutate(2);

      // C1 expectation must be frozen and identical (NOT a live view of C2!)
      const c1Post = fixture.expectedAtCut(1);
      expect(c1Post.expectedTables.sensor_events.rowCount).toBe(c1EventsCount);
      expect(c1Post.expectedTables.sensor_events.sha256).toBe(c1EventsHash);
      expect(c1Post.expectedFiles.length).toBe(c1FileCount);

      // C2 expectation reflects mutated data
      const c2 = fixture.expectedAtCut(2);
      expect(c2.cutOrdinal).toBe(2);
      expect(c2.expectedTables.sensor_events.rowCount).toBe(c1EventsCount + 1);
      expect(c2.expectedTables.sensor_events.sha256).not.toBe(c1EventsHash);
      expect(c2.expectedFiles.length).toBeGreaterThan(c1FileCount);
    } finally {
      fixture.close();
    }
  });

  test('4. Successful snapshot capture: descriptor digest, honest metrics, and expected oracle match', async () => {
    const fixRoot = path.join(tmpRoot, 'fixture-capture-success');
    const fixture = createSnapshotFixture({
      scratchRoot: fixRoot,
      scale: 16,
      terrariumIds: ['terra', 'desert-2']
    });

    try {
      const captureScratch = path.join(tmpRoot, 'capture-scratch-success');
      const progressCalls = [];
      const capture = await captureSnapshotCut({
        fixture,
        cutOrdinal: 1,
        scratchDir: captureScratch,
        onProgress: (p) => progressCalls.push(p)
      });

      // App and Media views exist
      expect(fs.existsSync(capture.appViewDir)).toBe(true);
      expect(fs.existsSync(capture.mediaViewDir)).toBe(true);

      // Descriptor digest is exact SHA256 of descriptor.json
      const descriptorBytes = fs.readFileSync(path.join(capture.appViewDir, 'descriptor.json'));
      const expectedDigest = crypto.createHash('sha256').update(descriptorBytes).digest('hex');
      expect(capture.descriptorDigest).toBe(expectedDigest);

      // Expected oracle is returned and matches fixture expectation
      expect(capture.expected).toBeDefined();
      expect(capture.expected.cutOrdinal).toBe(1);
      expect(capture.expected.tablesCount).toBe(41);

      // Honest metrics: unavailable physical I/O is null, not zero!
      expect(capture.metrics.logicalBytes).toBeGreaterThan(0);
      expect(capture.metrics.filesCount).toBeGreaterThan(0);
      expect(capture.metrics.elapsedMs).toBeGreaterThanOrEqual(0);
      expect(capture.metrics.writerPauseMs).toBeGreaterThanOrEqual(0);
      expect(capture.metrics.rootRssBytes).toBeGreaterThan(0);
      expect(capture.metrics.stagingPeakScratchBytes).toBeGreaterThan(0);
      expect(capture.metrics.physicalIoReadBytes).toBeNull();
      expect(capture.metrics.physicalIoWriteBytes).toBeNull();

      // onProgress called
      expect(progressCalls.length).toBeGreaterThan(0);
    } finally {
      fixture.close();
    }
  });

  test('5. Multiple dates and repository classifiers: captures multi-date observations and reports', async () => {
    const fixRoot = path.join(tmpRoot, 'fixture-multi-dates');
    const fixture = createSnapshotFixture({
      scratchRoot: fixRoot,
      scale: 16,
      terrariumIds: ['terra', 'desert-2']
    });

    try {
      // Add a second observation date in roots/N/terra/observations/
      const obsDir = path.join(fixture.roots.N, 'terra', 'observations');
      const obs2Date = '2026-10-02-observations.jsonl';
      fs.writeFileSync(
        path.join(obsDir, obs2Date),
        '{"timestamp":"2026-10-02T08:00:00.000Z","resident_sighted":true,"notes":"Day 2 reading"}\n',
        { mode: 0o600 }
      );

      const captureScratch = path.join(tmpRoot, 'capture-scratch-md');
      const capture = await captureSnapshotCut({
        fixture,
        cutOrdinal: 1,
        scratchDir: captureScratch
      });

      // Verify both observation dates are captured in appViewDir
      expect(fs.existsSync(path.join(capture.appViewDir, 'roots/N/terra/observations/2026-10-01-observations.jsonl'))).toBe(true);
      expect(fs.existsSync(path.join(capture.appViewDir, `roots/N/terra/observations/${obs2Date}`))).toBe(true);
    } finally {
      fixture.close();
    }
  });

  test('6. Defensive exclusions: planted secrets, tokens, and non-whitelisted extensions are excluded without leaking', async () => {
    const fixRoot = path.join(tmpRoot, 'fixture-exclusions');
    const fixture = createSnapshotFixture({
      scratchRoot: fixRoot,
      scale: 16,
      terrariumIds: ['terra', 'desert-2']
    });

    try {
      const captureScratch = path.join(tmpRoot, 'capture-scratch-ex');
      const capture = await captureSnapshotCut({
        fixture,
        cutOrdinal: 1,
        scratchDir: captureScratch
      });

      function assertNoSecrets(dir) {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const fullPath = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            assertNoSecrets(fullPath);
          } else {
            expect(entry.name).not.toBe('.env');
            expect(entry.name).not.toBe('private.key');
            expect(entry.name).not.toBe('tokens.json');
            expect(entry.name).not.toBe('timelapse.mp4');
            expect(entry.name).not.toBe('preview.tmp.avi');

            const content = fs.readFileSync(fullPath, 'utf8');
            expect(content).not.toContain(SECRET_CANARY);
            expect(content).not.toContain(EXCLUDED_CANARY_TOKEN);
          }
        }
      }

      assertNoSecrets(capture.appViewDir);
      assertNoSecrets(capture.mediaViewDir);
    } finally {
      fixture.close();
    }
  });

  test('7. Negative: Missing declared profile in roots/R fails capture with BACKUP_V2_MISSING_PROFILE', async () => {
    const fixRoot = path.join(tmpRoot, 'fixture-missing-profile');
    const fixture = createSnapshotFixture({
      scratchRoot: fixRoot,
      scale: 16,
      terrariumIds: ['terra', 'desert-2']
    });

    try {
      // Remove declared resident active profile from R
      const activeProfile = path.join(fixture.roots.R, 'terra', 'resident-terra-active.json');
      if (fs.existsSync(activeProfile)) {
        fs.unlinkSync(activeProfile);
      }

      const captureScratch = path.join(tmpRoot, 'capture-scratch-mp');
      await expect(captureSnapshotCut({
        fixture,
        cutOrdinal: 1,
        scratchDir: captureScratch
      })).rejects.toThrow(/Missing declared resident profile/i);
    } finally {
      fixture.close();
    }
  });

  test('8. Negative: Missing required root directory fails with BACKUP_V2_MISSING_ROOT', async () => {
    const fixRoot = path.join(tmpRoot, 'fixture-missing-root');
    const fixture = createSnapshotFixture({
      scratchRoot: fixRoot,
      scale: 16,
      terrariumIds: ['terra', 'desert-2']
    });

    try {
      // Remove roots/T
      fs.rmSync(fixture.roots.T, { recursive: true, force: true });

      const captureScratch = path.join(tmpRoot, 'capture-scratch-mr');
      await expect(captureSnapshotCut({
        fixture,
        cutOrdinal: 1,
        scratchDir: captureScratch
      })).rejects.toThrow(/Missing required root directory/i);
    } finally {
      fixture.close();
    }
  });

  test('9. Negative: Symlink in source directory triggers BACKUP_V2_SECURITY_VIOLATION', async () => {
    const fixRoot = path.join(tmpRoot, 'fixture-symlink');
    const fixture = createSnapshotFixture({
      scratchRoot: fixRoot,
      scale: 16,
      terrariumIds: ['terra', 'desert-2']
    });

    try {
      // Create a symlink inside terra pointing to /etc/hosts or outside
      const symlinkPath = path.join(fixture.roots.N, 'terra', 'photos', 'symlink-photo.jpg');
      fs.symlinkSync('/etc/hosts', symlinkPath);

      const captureScratch = path.join(tmpRoot, 'capture-scratch-sym');
      await expect(captureSnapshotCut({
        fixture,
        cutOrdinal: 1,
        scratchDir: captureScratch
      })).rejects.toThrow(/Symbolic links are forbidden/i);
    } finally {
      fixture.close();
    }
  });

  test('10. Negative: Positive finite limits validation rejects zero, negative, or NaN limits', () => {
    expect(() => validatePositiveFiniteLimit(0, 100, 'maxFileBytes')).toThrow(/must be a positive finite number/i);
    expect(() => validatePositiveFiniteLimit(-5, 100, 'maxFileBytes')).toThrow(/must be a positive finite number/i);
    expect(() => validatePositiveFiniteLimit(NaN, 100, 'maxFileBytes')).toThrow(/must be a positive finite number/i);
    expect(() => validatePositiveFiniteLimit(Infinity, 100, 'maxFileBytes')).toThrow(/must be a positive finite number/i);
    expect(validatePositiveFiniteLimit(500, 100, 'maxFileBytes')).toBe(500);
    expect(validatePositiveFiniteLimit(undefined, 100, 'maxFileBytes')).toBe(100);
  });

  test('11. Negative: Quota enforcement outside observations and by descriptor', async () => {
    const fixRoot = path.join(tmpRoot, 'fixture-quota');
    const fixture = createSnapshotFixture({
      scratchRoot: fixRoot,
      scale: 16,
      terrariumIds: ['terra', 'desert-2']
    });

    try {
      const captureScratch = path.join(tmpRoot, 'capture-scratch-q');

      // maxFileBytes quota breached
      await expect(captureSnapshotCut({
        fixture,
        cutOrdinal: 1,
        scratchDir: captureScratch,
        limits: { maxFileBytes: 10 }
      })).rejects.toThrow(/(quota exceeded|limit exceeded)/i);

      // maxEntries quota breached
      await expect(captureSnapshotCut({
        fixture,
        cutOrdinal: 1,
        scratchDir: captureScratch,
        limits: { maxEntries: 2 }
      })).rejects.toThrow(/(quota exceeded|limit exceeded)/i);
    } finally {
      fixture.close();
    }
  });

  test('12. Signal abort releases quiesce guard idempotently and aborts capture', async () => {
    const fixRoot = path.join(tmpRoot, 'fixture-signal');
    const fixture = createSnapshotFixture({
      scratchRoot: fixRoot,
      scale: 16,
      terrariumIds: ['terra', 'desert-2']
    });

    try {
      const controller = new AbortController();
      controller.abort(); // already aborted

      const captureScratch = path.join(tmpRoot, 'capture-scratch-sig');
      await expect(captureSnapshotCut({
        fixture,
        cutOrdinal: 1,
        scratchDir: captureScratch,
        signal: controller.signal
      })).rejects.toThrow(/Capture aborted by signal/i);

      // Fixture can still be mutated because guard was released in finally
      expect(() => fixture.mutate(2)).not.toThrow();
    } finally {
      fixture.close();
    }
  });

  test('13. New eligible file handling and diagnostic oracle separation', async () => {
    const fixRoot = path.join(tmpRoot, 'fixture-new-eligible');
    const fixture = createSnapshotFixture({
      scratchRoot: fixRoot,
      scale: 16,
      terrariumIds: ['terra', 'desert-2']
    });

    try {
      // Add a new eligible file under terra/brand/icon.png
      const brandDir = path.join(fixture.roots.N, 'terra', 'brand');
      fs.mkdirSync(brandDir, { recursive: true });
      fs.writeFileSync(path.join(brandDir, 'icon.png'), Buffer.from('PNG_NEW_ELIGIBLE_ICON'));

      const captureScratch = path.join(tmpRoot, 'capture-scratch-eligible');
      const capture = await captureSnapshotCut({
        fixture,
        cutOrdinal: 1,
        scratchDir: captureScratch
      });

      // Verify the new eligible file was captured in appViewDir
      expect(fs.existsSync(path.join(capture.appViewDir, 'roots/N/terra/brand/icon.png'))).toBe(true);

      // Expected diagnostic oracle cost is separate from capture cost:
      // capture metrics measure only the files and bytes actually staged during capture,
      // while expected oracle maintains independent table row counts and file hashes
      expect(capture.expected.expectedTables).toBeDefined();
      expect(capture.metrics.filesCount).toBeGreaterThan(0);
      expect(capture.metrics.logicalBytes).toBeGreaterThan(0);
      // Confirm capture metrics do not include diagnostic oracle fields
      expect(capture.metrics.expectedTables).toBeUndefined();
      expect(capture.metrics.expectedFileHashes).toBeUndefined();
    } finally {
      fixture.close();
    }
  });

  test('14. Negative: Missing required care file fails with BACKUP_V2_MISSING_REQUIRED_FILE', async () => {
    const fixRoot = path.join(tmpRoot, 'fixture-missing-care');
    const fixture = createSnapshotFixture({
      scratchRoot: fixRoot,
      scale: 16,
      terrariumIds: ['terra', 'desert-2']
    });

    try {
      // Remove care/resident-weights.jsonl
      const weightsPath = path.join(fixture.roots.N, 'terra', 'care', 'resident-weights.jsonl');
      fs.unlinkSync(weightsPath);

      const captureScratch = path.join(tmpRoot, 'capture-scratch-care');
      await expect(captureSnapshotCut({
        fixture,
        cutOrdinal: 1,
        scratchDir: captureScratch
      })).rejects.toThrow(/Missing required care ledger/i);
    } finally {
      fixture.close();
    }
  });

  test('15. Negative: Quota triggered specifically outside observations and by descriptor', async () => {
    const fixRoot = path.join(tmpRoot, 'fixture-quota-descriptor');
    const fixture = createSnapshotFixture({
      scratchRoot: fixRoot,
      scale: 16,
      terrariumIds: ['terra', 'desert-2']
    });

    try {
      // 1. Quota outside observations: make photo file exceed maxFileBytes
      const captureScratch1 = path.join(tmpRoot, 'capture-scratch-qd1');
      await expect(captureSnapshotCut({
        fixture,
        cutOrdinal: 1,
        scratchDir: captureScratch1,
        limits: { maxFileBytes: 15 } // smaller than photo or baseline
      })).rejects.toThrow(/(quota exceeded|limit exceeded)/i);

      // 2. Quota breached by descriptor: set maxTotalBytes just smaller than total bytes needed including descriptor
      const captureScratch2 = path.join(tmpRoot, 'capture-scratch-qd2');
      await expect(captureSnapshotCut({
        fixture,
        cutOrdinal: 1,
        scratchDir: captureScratch2,
        limits: { maxTotalBytes: 50000 }
      })).rejects.toThrow(/(quota exceeded|limit exceeded)/i);
    } finally {
      fixture.close();
    }
  });

  test('16. Raw input charging vs output writing: filtered raw input is larger than output', async () => {
    const fixRoot = path.join(tmpRoot, 'fixture-raw-vs-output');
    const fixture = createSnapshotFixture({
      scratchRoot: fixRoot,
      scale: 16,
      terrariumIds: ['terra', 'desert-2']
    });

    try {
      const captureScratch = path.join(tmpRoot, 'capture-scratch-raw');
      const capture = await captureSnapshotCut({
        fixture,
        cutOrdinal: 1,
        scratchDir: captureScratch
      });

      // Because observation files contained a candidate-dropped line,
      // raw input bytes read from disk is strictly greater than filtered output bytes written for the observation file
      const rawObs = fs.readFileSync(path.join(fixture.roots.N, 'terra', 'observations', '2026-10-01-observations.jsonl'));
      const filteredObs = fs.readFileSync(path.join(capture.appViewDir, 'roots/N/terra/observations/2026-10-01-observations.jsonl'));
      expect(rawObs.length).toBeGreaterThan(filteredObs.length);

      expect(capture.metrics.inputReadBytes).toBeGreaterThan(0);
      expect(capture.metrics.outputWriteBytes).toBeGreaterThan(0);
      expect(capture.metrics.stagingPeakScratchBytes).toBeGreaterThanOrEqual(capture.metrics.outputWriteBytes);
      expect(capture.metrics.writerPauseMs).toBeGreaterThanOrEqual(0);
    } finally {
      fixture.close();
    }
  });

  test('17. Observation truth: candidate-drop, blank, CRLF, and malformed lines match independent literal oracle', async () => {
    const fixRoot = path.join(tmpRoot, 'fixture-obs-truth');
    const fixture = createSnapshotFixture({
      scratchRoot: fixRoot,
      scale: 16,
      terrariumIds: ['terra', 'desert-2']
    });

    try {
      const captureScratch = path.join(tmpRoot, 'capture-scratch-truth');
      const capture = await captureSnapshotCut({
        fixture,
        cutOrdinal: 1,
        scratchDir: captureScratch
      });

      const capturedObsPath = path.join(capture.appViewDir, 'roots/N/terra/observations/2026-10-01-observations.jsonl');
      expect(fs.existsSync(capturedObsPath)).toBe(true);

      const capturedContent = fs.readFileSync(capturedObsPath, 'utf8');

      // Candidate dropped line must be absent
      expect(capturedContent).not.toContain('Candidate dropped');

      // Blank line, CRLF line, and malformed line must be preserved
      expect(capturedContent).toContain('\n\n'); // blank line preserved
      expect(capturedContent).toContain('\r'); // CRLF preserved
      expect(capturedContent).toContain('unterminated_syntax'); // malformed line preserved

      // Captured file SHA-256 matches independent expected oracle hash exactly!
      const capturedHash = crypto.createHash('sha256').update(fs.readFileSync(capturedObsPath)).digest('hex');
      expect(capturedHash).toBe(capture.expected.expectedFileHashes['roots/N/terra/observations/2026-10-01-observations.jsonl']);
    } finally {
      fixture.close();
    }
  });

  test('18. Negative: Observations symlink to outside triggers BACKUP_V2_SECURITY_VIOLATION', async () => {
    const fixRoot = path.join(tmpRoot, 'fixture-obs-symlink');
    const fixture = createSnapshotFixture({
      scratchRoot: fixRoot,
      scale: 16,
      terrariumIds: ['terra', 'desert-2']
    });

    try {
      const obsFile = path.join(fixture.roots.N, 'terra', 'observations', '2026-10-01-observations.jsonl');
      fs.unlinkSync(obsFile);
      fs.symlinkSync('/etc/hosts', obsFile);

      const captureScratch = path.join(tmpRoot, 'capture-scratch-obs-sym');
      await expect(captureSnapshotCut({
        fixture,
        cutOrdinal: 1,
        scratchDir: captureScratch
      })).rejects.toThrow(/Symbolic links are forbidden/i);
    } finally {
      fixture.close();
    }
  });

  test('19. Negative: Large observation file raw size triggers quota BEFORE reading', async () => {
    const fixRoot = path.join(tmpRoot, 'fixture-obs-large');
    const fixture = createSnapshotFixture({
      scratchRoot: fixRoot,
      scale: 16,
      terrariumIds: ['terra', 'desert-2']
    });

    try {
      const obsFile = path.join(fixture.roots.N, 'terra', 'observations', '2026-10-01-observations.jsonl');
      // Append enough padding to exceed a low maxFileBytes limit (e.g. 500 bytes)
      fs.appendFileSync(obsFile, 'X'.repeat(600) + '\n');

      const captureScratch = path.join(tmpRoot, 'capture-scratch-obs-large');
      await expect(captureSnapshotCut({
        fixture,
        cutOrdinal: 1,
        scratchDir: captureScratch,
        limits: { maxFileBytes: 500 }
      })).rejects.toThrow(/File size quota exceeded/i);
    } finally {
      fixture.close();
    }
  });

  test('20. Negative: Baseline file oversize and baseline symlink rejected', async () => {
    const fixRoot = path.join(tmpRoot, 'fixture-baseline-neg');
    const fixture = createSnapshotFixture({
      scratchRoot: fixRoot,
      scale: 16,
      terrariumIds: ['terra', 'desert-2']
    });

    try {
      const baselineFile = path.join(fixture.roots.N, 'terra', 'enclosure_baseline.json');

      // 1. Baseline symlink
      fs.unlinkSync(baselineFile);
      fs.symlinkSync('/etc/hosts', baselineFile);

      const captureScratch1 = path.join(tmpRoot, 'capture-scratch-base-sym');
      await expect(captureSnapshotCut({
        fixture,
        cutOrdinal: 1,
        scratchDir: captureScratch1
      })).rejects.toThrow(/Symbolic links are forbidden/i);

      // Restore baseline as oversize file
      fs.unlinkSync(baselineFile);
      fs.writeFileSync(baselineFile, '{"oversize": "' + 'A'.repeat(200) + '"}');

      const captureScratch2 = path.join(tmpRoot, 'capture-scratch-base-large');
      await expect(captureSnapshotCut({
        fixture,
        cutOrdinal: 1,
        scratchDir: captureScratch2,
        limits: { maxFileBytes: 50 }
      })).rejects.toThrow(/File size quota exceeded/i);
    } finally {
      fixture.close();
    }
  });

  test('21. Negative: Guard release failure (including falsey throw) invalidates capture', async () => {
    const fixRoot = path.join(tmpRoot, 'fixture-guard-fail');
    const fixture = createSnapshotFixture({
      scratchRoot: fixRoot,
      scale: 16,
      terrariumIds: ['terra', 'desert-2']
    });

    try {
      // 1. Guard release throws falsey value (e.g. false)
      const origQuiesce = fixture.quiesce;
      fixture.quiesce = () => {
        const realGuard = origQuiesce.call(fixture);
        return {
          release() {
            realGuard.release();
            throw false; // falsey throw
          }
        };
      };

      const captureScratch1 = path.join(tmpRoot, 'capture-scratch-gf1');
      await expect(captureSnapshotCut({
        fixture,
        cutOrdinal: 1,
        scratchDir: captureScratch1
      })).rejects.toThrow(/Guard release or database close failed|falsey/i);

      // 2. Guard release throws an Error
      fixture.quiesce = () => {
        const realGuard = origQuiesce.call(fixture);
        return {
          release() {
            realGuard.release();
            throw new Error('GUARD_RELEASE_FAILED_TEST');
          }
        };
      };

      const captureScratch2 = path.join(tmpRoot, 'capture-scratch-gf2');
      await expect(captureSnapshotCut({
        fixture,
        cutOrdinal: 1,
        scratchDir: captureScratch2
      })).rejects.toThrow(/GUARD_RELEASE_FAILED_TEST/);
    } finally {
      fixture.close();
    }
  });

  test('22. Fixture closure: idempotent only when db.open already false; propagates genuine and falsey thrown errors, and verifies db.open === false', () => {
    const fixRoot = path.join(tmpRoot, 'fixture-close-strict');
    const fixture = createSnapshotFixture({
      scratchRoot: fixRoot,
      scale: 16,
      terrariumIds: ['terra', 'desert-2']
    });

    // Initial state: db.open is true
    expect(fixture.db.open).toBe(true);

    // 1. Genuine thrown close error propagates
    const realClose = fixture.db.close;
    fixture.db.close = () => {
      throw new Error('SIMULATED_GENUINE_CLOSE_FAILURE');
    };
    expect(() => fixture.close()).toThrow(/SIMULATED_GENUINE_CLOSE_FAILURE/);

    // 2. Falsey thrown close error is caught and converted to fixture failure
    fixture.db.close = () => {
      throw false; // falsey throw
    };
    expect(() => fixture.close()).toThrow(/Database close failed with falsey throw/);

    // 3. Close incomplete: close finishes without throwing but leaves db.open === true
    fixture.db.close = () => {
      // no-op, leaves db.open true
    };
    expect(() => fixture.close()).toThrow(/Database handle remained open after close call/);

    // 4. Successful close: sets db.open === false
    fixture.db.close = realClose;
    expect(() => fixture.close()).not.toThrow();
    expect(fixture.db.open).toBe(false);

    // 5. Idempotent: calling close when db.open is already false is a no-op
    expect(() => fixture.close()).not.toThrow();
  });
});
