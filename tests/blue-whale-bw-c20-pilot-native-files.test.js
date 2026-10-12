'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createPilotFileCohort } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-cohort');
const { createPilotFileFixture, buildCorruptedObservationPrefix } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-fixtures');
const {
  UnknownTerrariumError,
  BlockedStateError,
  CapsExceededError,
  InvalidRangeError,
  IntegrityViolationError,
  IncarnationMismatchError,
  TruncatedSourceError
} = require('../tools/blue-whale/bw-c20-durable-admission/file-errors');

describe('BW-C20 Pilot Native File Research Lane Qualification', () => {
  let tmpRoot;
  let fixture;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-pilot-files-test-'));
    fs.chmodSync(tmpRoot, 0o700);

    fixture = createPilotFileFixture({
      root: tmpRoot,
      terrariumId: 'forest-1',
      historyRows: 5
    });
  });

  afterEach(() => {
    if (fixture) {
      fixture.cleanup();
    }
  });

  test('STRICT REGISTRY RESOLVER & PATH INJECTION: Unknown explicit ID and traversal rejected before resolving paths', async () => {
    const cohort = fixture.cohort;

    expect(cohort.registry.terrariums.some(t => t.id === 'forest-1')).toBe(true);

    // Unknown explicit ID rejected
    await expect(cohort.appendObservation({
      transactionId: 'tx-unknown-terra-obs',
      terrariumId: 'unknown-forest-999',
      record: { timestamp: '2026-10-01T12:00:00.000Z', resident_sighted: true }
    })).rejects.toThrow(UnknownTerrariumError);

    // Path traversal in terrariumId rejected
    await expect(cohort.appendObservation({
      transactionId: 'tx-dotdot-terra',
      terrariumId: '../forest-1',
      record: { timestamp: '2026-10-01T12:00:00.000Z', resident_sighted: true }
    })).rejects.toThrow(UnknownTerrariumError);

    // Invalid transactionId rejected
    await expect(cohort.appendObservation({
      transactionId: '../../bad-tx',
      terrariumId: 'forest-1',
      record: { timestamp: '2026-10-01T12:00:00.000Z', resident_sighted: true }
    })).rejects.toThrow(TypeError);

    // Malformed timestamp rejected before file resolution
    await expect(cohort.appendObservation({
      transactionId: 'tx-bad-ts',
      terrariumId: 'forest-1',
      record: { timestamp: 'not-a-timestamp', resident_sighted: true }
    })).rejects.toThrow(TypeError);
  });

  test('CONTROLLED POSITIVE COHORT BOUNDARIES: Only observation append and profile put/delete positive; other categories blocked', () => {
    const cohort = fixture.cohort;
    const evidence = cohort.contextEvidence;

    expect(evidence.supportedPositiveCohorts).toEqual(['observation_append', 'profile_put', 'profile_delete']);
    expect(evidence.blockedFileWorkflows).toContain('care');
    expect(evidence.blockedFileWorkflows).toContain('continuity');
    expect(evidence.blockedFileWorkflows).toContain('baseline');
    expect(evidence.blockedFileWorkflows).toContain('config');
    expect(evidence.blockedFileWorkflows).toContain('uploads');
    expect(evidence.blockedFileWorkflows).toContain('reference');
    expect(evidence.blockedFileWorkflows).toContain('rawT');
    expect(evidence.blockedFileWorkflows).toContain('unclassified');
    expect(evidence.admissionDisposition).toBe('CONTROLLED_POSITIVE_PILOT');

    expect(() => cohort.appendCare()).toThrow(BlockedStateError);
    expect(() => cohort.appendContinuity()).toThrow(BlockedStateError);
    expect(() => cohort.putBaseline()).toThrow(BlockedStateError);
    expect(() => cohort.putConfig()).toThrow(BlockedStateError);
    expect(() => cohort.uploadMedia()).toThrow(BlockedStateError);
  });

  test('OBSERVATION APPEND: Real withObservationLock, byte-preserving prefix, EOF repair, and routine append bounded cost', async () => {
    const cohort = fixture.cohort;
    const obsFilePath = path.join(fixture.roots.N, 'forest-1', 'observations', '2026-10-01-observations.jsonl');

    const complexPrefix = buildCorruptedObservationPrefix();
    fs.writeFileSync(obsFilePath, complexPrefix, { mode: 0o600 });
    const initialPrefixLen = complexPrefix.length;

    const costsBefore = JSON.parse(JSON.stringify(cohort.costCounters));

    const newRecord = {
      timestamp: '2026-10-01T12:00:00.000Z',
      resident_sighted: true,
      resident_notes: 'Confirmed sighting under pilot lock'
    };

    const res = await cohort.appendObservation({
      transactionId: 'tx-obs-append-001',
      terrariumId: 'forest-1',
      record: newRecord
    });

    expect(res.status).toBe('COMMITTED');
    expect(res.sequence).toBe('1');
    expect(cohort.cursor().sequence).toBe('1');

    const contentAfter = fs.readFileSync(obsFilePath);
    expect(contentAfter.subarray(0, initialPrefixLen).equals(complexPrefix)).toBe(true);
    expect(contentAfter[initialPrefixLen]).toBe(0x0a);

    const costsAfter = cohort.costCounters;
    const readDelta = costsAfter.sourceReads.bytes - costsBefore.sourceReads.bytes;
    const expectedAppendedLength = 1 + Buffer.byteLength(JSON.stringify(newRecord) + '\n', 'utf8');

    const tailLength = complexPrefix.length - complexPrefix.lastIndexOf(10) - 1;
    expect(readDelta).toBe(tailLength + 2 * expectedAppendedLength);
    expect(costsAfter.writes.bytes).toBe(expectedAppendedLength);
  });

  test('CANDIDATE PRIVACY EXCLUSION: Projected payload excludes unconfirmed candidate sighting and canary bytes', async () => {
    const cohort = fixture.cohort;
    const obsFilePath = path.join(fixture.roots.N, 'forest-1', 'observations', '2026-10-02-observations.jsonl');

    // Seed file with valid entry + unterminated candidate observation (sightingTier = candidate)
    const validEntry = '{"timestamp":"2026-10-02T10:00:00.000Z","resident_sighted":true,"resident_confirmed":true}\n';
    const unconfirmedCandidate = '{"timestamp":"2026-10-02T10:01:00.000Z","resident_sighted":true,"resident_notes":"Unconfirmed candidate sighting"}';
    fs.writeFileSync(obsFilePath, Buffer.from(validEntry + unconfirmedCandidate, 'utf8'), { mode: 0o600 });

    const confirmedRecord = {
      timestamp: '2026-10-02T10:02:00.000Z',
      resident_sighted: true,
      resident_confirmed: true,
      resident_notes: 'Keeper verified'
    };

    const appendRes = await cohort.appendObservation({
      transactionId: 'tx-obs-candidate-privacy',
      terrariumId: 'forest-1',
      record: confirmedRecord
    });

    expect(appendRes.status).toBe('COMMITTED');

    const range = cohort.readRange({ after: { sequence: '0', digest: '0'.repeat(64), rootIncarnations: fixture.incarnations }, through: cohort.cursor() });
    expect(range.length).toBe(1);

    const decodedProjected = Buffer.from(range[0].projectedBytes, 'base64').toString('utf8');

    // The projected portable payload MUST include the confirmed entry and MUST NOT contain candidate data
    expect(decodedProjected).toContain('Keeper verified');
    expect(decodedProjected).not.toContain('Unconfirmed candidate sighting');

    // Source raw file still retains all original bytes on disk
    const diskContent = fs.readFileSync(obsFilePath, 'utf8');
    expect(diskContent).toContain('Unconfirmed candidate sighting');
    expect(diskContent).toContain('Keeper verified');
  });

  test('RESIDENT PROFILE MUTATION: Real baseline mutation lock, epoch/revision/archival enforcement, and atomic rewrite', async () => {
    const cohort = fixture.cohort;
    const contextEpoch = fixture.registry.contexts['forest-1'];
    const archivedResident = fixture.residentArchived;
    const activeResident = fixture.residentActive;

    // 1. Put on active resident rejected
    await expect(cohort.putProfile({
      transactionId: 'tx-prof-active-reject',
      terrariumId: 'forest-1',
      residentId: activeResident,
      contextEpoch,
      expectedRevision: null,
      profile: { story: 'Active resident attempt', highlights: [] }
    })).rejects.toThrow('Resident must be archived');

    const profilePath = path.join(fixture.roots.R, 'forest-1', `${archivedResident}.json`);
    const initialBytes = fs.readFileSync(profilePath);
    const initialDoc = JSON.parse(initialBytes.toString('utf8'));

    // 2. Put with stale epoch rejected
    await expect(cohort.putProfile({
      transactionId: 'tx-prof-stale-epoch',
      terrariumId: 'forest-1',
      residentId: archivedResident,
      contextEpoch: '0'.repeat(64),
      expectedRevision: initialDoc.revision,
      profile: { story: 'Stale epoch story', highlights: [] }
    })).rejects.toThrow('Context epoch is stale');

    expect(fs.readFileSync(profilePath).equals(initialBytes)).toBe(true);

    // 3. Put with stale revision rejected
    await expect(cohort.putProfile({
      transactionId: 'tx-prof-stale-rev',
      terrariumId: 'forest-1',
      residentId: archivedResident,
      contextEpoch,
      expectedRevision: 'wrong-revision-hash-1234',
      profile: { story: 'Stale revision story', highlights: [] }
    })).rejects.toThrow('Profile revision is stale');

    expect(fs.readFileSync(profilePath).equals(initialBytes)).toBe(true);

    // 4. Put with oversized payload (> 256 KiB) rejected
    const bigStory = 'A'.repeat(260 * 1024);
    await expect(cohort.putProfile({
      transactionId: 'tx-prof-oversized',
      terrariumId: 'forest-1',
      residentId: archivedResident,
      contextEpoch,
      expectedRevision: initialDoc.revision,
      profile: { story: bigStory, highlights: [] }
    })).rejects.toThrow(CapsExceededError);

    expect(fs.readFileSync(profilePath).equals(initialBytes)).toBe(true);

    // 5. Valid put succeeds and advances revision
    const validPut = await cohort.putProfile({
      transactionId: 'tx-prof-valid-put',
      terrariumId: 'forest-1',
      residentId: archivedResident,
      contextEpoch,
      expectedRevision: initialDoc.revision,
      profile: {
        story: 'Updated narrative for qualification pilot',
        highlights: [{ id: '00000000-0000-4000-8000-000000000088', date: '2026-10-01', text: 'Milestone reached' }]
      }
    });

    expect(validPut.status).toBe('COMMITTED');
    expect(validPut.profile.story).toBe('Updated narrative for qualification pilot');
    expect(cohort.cursor().sequence).toBe('1');

    // 6. Valid delete unlinks profile and records tombstone
    const validDel = await cohort.deleteProfile({
      transactionId: 'tx-prof-valid-del',
      terrariumId: 'forest-1',
      residentId: archivedResident,
      contextEpoch,
      expectedRevision: validPut.profile.revision
    });

    expect(validDel.status).toBe('COMMITTED');
    expect(fs.existsSync(profilePath)).toBe(false);
    expect(cohort.cursor().sequence).toBe('2');
  });

  test('TRANSACTION ID REPLAY IDEMPOTENCE: Same transactionId with same input returns replayed; conflicting input rejected', async () => {
    const cohort = fixture.cohort;

    const opRecord = { timestamp: '2026-10-01T13:00:00.000Z', resident_sighted: true, resident_notes: 'Idempotent test entry' };

    // Initial append
    const tx1 = await cohort.appendObservation({
      transactionId: 'tx-replay-obs-001',
      terrariumId: 'forest-1',
      record: opRecord
    });
    expect(tx1.status).toBe('COMMITTED');
    expect(tx1.replayed).toBeFalsy();

    // Exact idempotent replay with identical transactionId and input
    const tx1Replay = await cohort.appendObservation({
      transactionId: 'tx-replay-obs-001',
      terrariumId: 'forest-1',
      record: opRecord
    });
    expect(tx1Replay.status).toBe('COMMITTED');
    expect(tx1Replay.replayed).toBe(true);
    expect(tx1Replay.sequence).toBe(tx1.sequence);
    expect(tx1Replay.digest).toBe(tx1.digest);

    // Conflicting request with same transactionId but different payload rejected
    await expect(cohort.appendObservation({
      transactionId: 'tx-replay-obs-001',
      terrariumId: 'forest-1',
      record: { timestamp: '2026-10-01T13:00:00.000Z', resident_sighted: false, resident_notes: 'Conflicting record' }
    })).rejects.toThrow(BlockedStateError);
  });

  test('CONCURRENCY & DISTINCT PATH INDEPENDENCE: Concurrent distinct path operations complete without race conditions', async () => {
    const cohort = fixture.cohort;
    const profilePath = path.join(fixture.roots.R, 'forest-1', `${fixture.residentArchived}.json`);
    const initialArchivedDoc = JSON.parse(fs.readFileSync(profilePath, 'utf8'));

    // Dispatch two operations concurrently on distinct paths
    const op1 = cohort.appendObservation({
      transactionId: 'tx-concurrent-obs-1',
      terrariumId: 'forest-1',
      record: { timestamp: '2026-10-01T13:30:00.000Z', resident_sighted: true, resident_notes: 'Concurrent obs 1' }
    });

    const op2 = cohort.putProfile({
      transactionId: 'tx-concurrent-prof-2',
      terrariumId: 'forest-1',
      residentId: fixture.residentArchived,
      contextEpoch: fixture.registry.contexts['forest-1'],
      expectedRevision: initialArchivedDoc.revision,
      profile: { story: 'Concurrent profile narrative', highlights: [] }
    });

    const [res1, res2] = await Promise.all([op1, op2]);
    expect(res1.status).toBe('COMMITTED');
    expect(res2.status).toBe('COMMITTED');
    expect(res1.transactionId).toBe('tx-concurrent-obs-1');
    expect(res2.transactionId).toBe('tx-concurrent-prof-2');
  });

  test('CURSOR AND READ-RANGE: Immutable journal sequence, parent digest chain, and borrowed cursor rejection', async () => {
    const cohort = fixture.cohort;
    const initialCursor = cohort.cursor();
    expect(initialCursor.sequence).toBe('0');

    const tx1 = await cohort.appendObservation({
      transactionId: 'tx-chain-obs-1',
      terrariumId: 'forest-1',
      record: { timestamp: '2026-10-01T14:00:00.000Z', resident_sighted: true, resident_notes: 'Chain entry 1' }
    });

    const profilePath = path.join(fixture.roots.R, 'forest-1', `${fixture.residentArchived}.json`);
    const initialArchivedDoc = JSON.parse(fs.readFileSync(profilePath, 'utf8'));

    const tx2 = await cohort.putProfile({
      transactionId: 'tx-chain-prof-2',
      terrariumId: 'forest-1',
      residentId: fixture.residentArchived,
      contextEpoch: fixture.registry.contexts['forest-1'],
      expectedRevision: initialArchivedDoc.revision,
      profile: { story: 'Chain profile story', highlights: [] }
    });

    const finalCursor = cohort.cursor();
    expect(finalCursor.sequence).toBe('2');

    const range = cohort.readRange({ after: initialCursor, through: finalCursor });
    expect(range.length).toBe(2);

    expect(range[0].sequence).toBe('1');
    expect(range[0].transactionId).toBe('tx-chain-obs-1');
    expect(range[0].parentDigest).toBe(initialCursor.digest);
    expect(range[0].digest).toBe(tx1.digest);

    expect(range[1].sequence).toBe('2');
    expect(range[1].transactionId).toBe('tx-chain-prof-2');
    expect(range[1].parentDigest).toBe(tx1.digest);
    expect(range[1].digest).toBe(tx2.digest);

    // Borrowed cursor with mismatched rootIncarnations strictly rejected
    expect(() => cohort.readRange({
      after: { ...initialCursor, rootIncarnations: { ...initialCursor.rootIncarnations, N: 'borrowed-foreign-incarnation' } },
      through: finalCursor
    })).toThrow(IncarnationMismatchError);

    // Invalid range (after > through) rejected
    expect(() => cohort.readRange({ after: finalCursor, through: initialCursor })).toThrow(InvalidRangeError);

    // Corrupt cursor digest rejected
    expect(() => cohort.readRange({
      after: { ...initialCursor, digest: 'f'.repeat(64) },
      through: finalCursor
    })).toThrow(IntegrityViolationError);
  });

  test('REOPEN & TRUNCATION DETECTION: Durable checkpoint across reopen detects truncation fail-closed without silent reseed', async () => {
    const cohort = fixture.cohort;
    const obsFilePath = path.join(fixture.roots.N, 'forest-1', 'observations', '2026-10-01-observations.jsonl');

    await cohort.appendObservation({
      transactionId: 'tx-obs-before-reopen',
      terrariumId: 'forest-1',
      record: { timestamp: '2026-10-01T14:30:00.000Z', resident_sighted: true, resident_notes: 'Pre-reopen note' }
    });
    cohort.close();

    // Maliciously truncate observation file below verified boundary
    fs.truncateSync(obsFilePath, 10);

    const reopened = createPilotFileCohort({
      root: tmpRoot,
      terrariumId: 'forest-1',
      roots: fixture.roots,
      journalRoot: fixture.journalRoot,
      registry: fixture.registry,
      incarnations: fixture.incarnations
    });

    // Attempting append on truncated file fails closed with TruncatedSourceError
    await expect(reopened.appendObservation({
      transactionId: 'tx-obs-after-truncation',
      terrariumId: 'forest-1',
      record: { timestamp: '2026-10-01T14:31:00.000Z', resident_sighted: true }
    })).rejects.toThrow(TruncatedSourceError);

    reopened.close();
  });

  test('COST COUNTERS: Exposes logical sourceReads, sourceSeed, writes, hash, meta, journal, and startup metrics', async () => {
    const cohort = fixture.cohort;
    const costs = cohort.costCounters;

    expect(costs.logicalCountersLimited).toBe(true);
    expect(costs).toHaveProperty('sourceReads');
    expect(costs).toHaveProperty('sourceSeed');
    expect(costs).toHaveProperty('writes');
    expect(costs).toHaveProperty('hash');
    expect(costs).toHaveProperty('meta');
    expect(costs).toHaveProperty('journal');
    expect(costs).toHaveProperty('journalMetadata');
    expect(costs).toHaveProperty('startup');
    expect(costs).toHaveProperty('retainedBytes');

    expect(costs.sourceReads.count).toBeGreaterThanOrEqual(0);
    expect(costs.sourceSeed.count).toBeGreaterThanOrEqual(0);
    expect(costs.writes.count).toBeGreaterThanOrEqual(0);
    expect(costs.hash.count).toBeGreaterThanOrEqual(0);
    expect(costs.meta.count).toBeGreaterThanOrEqual(0);
    expect(costs.journal.count).toBeGreaterThanOrEqual(0);
    expect(costs.journalMetadata.count).toBeGreaterThanOrEqual(0);
    expect(costs.startup.count).toBeGreaterThanOrEqual(0);
    expect(costs.retainedBytes).toBeGreaterThanOrEqual(0);

    expect(cohort.costs).toBe(cohort.costCounters);
  });
});
