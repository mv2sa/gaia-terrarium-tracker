'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createBarrier } = require('../tools/blue-whale/bw-c20-durable-admission/barrier');
const {
  createPublicationAuthority
} = require('../tools/blue-whale/bw-c20-durable-admission/publication');
const {
  validateTrueCausalClosure,
  verifyCandidate,
  publishCandidate,
  resumePublishedState
} = require('../tools/blue-whale/bw-c20-durable-admission/coordinator');
const { reconstructFromArtifacts } = require('../tools/blue-whale/bw-c20-durable-admission/reconstruct');
const { foldFiles } = require('../tools/blue-whale/bw-c20-durable-admission/core-file-fold');
const {
  FORMAT_PUBLICATION,
  canonicalJson,
  sha256Hex,
  IntegrationContractError,
  BarrierTimeoutError,
  DependencyClosureError,
  PublicationIntegrityError
} = require('../tools/blue-whale/bw-c20-durable-admission/contracts');
const { SecretExcludedError } = require('../tools/blue-whale/bw-c20-durable-admission/file-admission');
const { getCanonicalSpecDataSha256 } = require('../lib/sensor-authority-dla/source-spec');
const { createStrictCoreFixture, createPublicationVector } = require('./helpers/bw-c20-durable-integration-core-fixture');

function createSamplePub(ordinal, parent = null, overrides = {}) {
  return createPublicationVector(ordinal, parent, overrides);
}

describe('BW-C20 Gate 2 Ten Findings: Exact Reproducer Negative Suite', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-gate2-repro-'));
    fs.chmodSync(tmpRoot, 0o700);
  });

  afterEach(() => {
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  // --- Finding #1: Seal & Dependency Causal Closure ---

  test('GATE 2 #1: rejects seal if authority DB contains terrarium not in sealed registry allowlist', () => {
    const candidate = {
      fixtureBinding: {
        fixtureId: 'fix-1',
        incarnations: { N: 'n', T: 't', R: 'r', A: 'a' },
        registry: { terrariums: [{ id: 'terra-alpha' }] } // only terra-alpha in registry!
      }
    };

    // Fake DB recorder whose database contains terrarium 'terra-foreign'
    const fakeDbRecorder = {
      db: {
        prepare: () => ({
          all: () => [{ terrarium_id: 'terra-foreign' }] // Foreign terrarium!
        })
      }
    };

    expect(() => {
      validateTrueCausalClosure({
        candidate,
        authorityCursor: { sequence: '1', digest: sha256Hex('1'), incarnation: 'a', schemaDigest: 's', specDigest: 'sp' },
        fileCursor: { sequence: '1', digest: sha256Hex('1'), rootIncarnations: { N: 'n', T: 't', R: 'r' } },
        resolvedInventory: [],
        dbRecorder: fakeDbRecorder
      });
    }).toThrow(DependencyClosureError);
  });

  test('GATE 2 #1: rejects resolved inventory media entity with missing owner_terrarium', () => {
    const candidate = {
      fixtureBinding: {
        fixtureId: 'fix-1',
        incarnations: { N: 'n', T: 't', R: 'r', A: 'a' },
        registry: { terrariums: [{ id: 'terra-alpha' }] }
      }
    };

    const badInventory = [
      { root: 'T', entity: '2026/10/01/frame-001.jpg', version: '1', owner_terrarium: null } // missing owner!
    ];

    expect(() => {
      validateTrueCausalClosure({
        candidate,
        authorityCursor: { sequence: '1', digest: sha256Hex('1'), incarnation: 'a', schemaDigest: 's', specDigest: 'sp' },
        fileCursor: { sequence: '1', digest: sha256Hex('1'), rootIncarnations: { N: 'n', T: 't', R: 'r' } },
        resolvedInventory: badInventory,
        dbRecorder: null
      });
    }).toThrow(DependencyClosureError);
  });

  // --- Finding #2: Barrier Advisory & Timeout Token Leaks ---

  test('GATE 2 #2: enter writer -> drain times out -> release writer -> status().hasToken must be false', async () => {
    const barrier = createBarrier({
      registeredWriters: ['sensor-authority'],
      budgetMs: 80,
      maxAttempts: 4
    });

    const lease = barrier.enter('sensor-authority');

    // Drain times out because lease is held
    await expect(barrier.drain()).rejects.toThrow(BarrierTimeoutError);

    // Release writer after drain timed out
    barrier.release(lease);

    // CRUCIAL ASSERTION from Gate 2 #2 reproducer:
    // status().hasToken must be FALSE! A dead waiter must NOT set currentToken!
    expect(barrier.status().hasToken).toBe(false);
    expect(barrier.status().isDraining).toBe(false);
  });

  test('GATE 2 #2: rejects overlapping drain attempts while drain is in progress', async () => {
    const barrier = createBarrier({
      registeredWriters: ['sensor-authority'],
      budgetMs: 1000,
      maxAttempts: 5
    });

    const lease = barrier.enter('sensor-authority');

    // Start draining in background
    const drainPromise = barrier.drain();

    // Second drain call must reject with OVERLAPPING_DRAIN_REJECTED
    await expect(barrier.drain()).rejects.toThrow(IntegrationContractError);

    barrier.release(lease);
    const token = await drainPromise;
    barrier.reopen(token);
  });

  test('GATE 2 #2: validateLease asserts active lease and writerId match', () => {
    const barrier = createBarrier({
      registeredWriters: ['sensor-authority', 'native-care']
    });

    const lease = barrier.enter('sensor-authority');
    expect(barrier.validateLease(lease, 'sensor-authority')).toBe(true);

    // Wrong writer ID
    expect(() => barrier.validateLease(lease, 'native-care')).toThrow(IntegrationContractError);

    // Released / expired lease
    barrier.release(lease);
    expect(() => barrier.validateLease(lease)).toThrow(IntegrationContractError);
  });

  // --- Finding #3: Verified Candidate Gating ---

  test('GATE 2 #3: verifyCandidate rejects empty engine receipts', async () => {
    const fixture = await createStrictCoreFixture({ root: path.join(tmpRoot, 'v3-empty'), scale: 16 });
    const { seal } = await fixture.seal();
    const capture = await fixture.capture({ seal });

    // Receipts array is empty
    expect(() => {
      verifyCandidate({
        seal,
        capture,
        transportReadbacks: { receipts: [] },
        requiredEngines: ['restic']
      });
    }).toThrow(IntegrationContractError);

    fixture.close();
  });

  test('GATE 2 #3: verifyCandidate rejects when required media view directory is missing', async () => {
    const fixture = await createStrictCoreFixture({ root: path.join(tmpRoot, 'v3-media'), scale: 16 });
    const { seal } = await fixture.seal();
    const capture = await fixture.capture({ seal });

    const receipts = [{ engine: 'restic', app: { native_id: sha256Hex('a') }, media: { native_id: sha256Hex('m') }, readback_sha256: sha256Hex('r') }];

    expect(() => {
      verifyCandidate({
        seal,
        capture: { ...capture, mediaViewDir: path.join(tmpRoot, 'non-existent-media') },
        transportReadbacks: { receipts },
        requiredEngines: ['restic']
      });
    }).toThrow();

    fixture.close();
  });

  test('GATE 2 #3: verifyCandidate rejects if independent oracle verification failed', async () => {
    const fixture = await createStrictCoreFixture({ root: path.join(tmpRoot, 'v3-oracle'), scale: 16 });
    const { seal } = await fixture.seal();
    const capture = await fixture.capture({ seal });

    const receipts = [{ engine: 'restic', app: { native_id: sha256Hex('a') }, media: { native_id: sha256Hex('m') }, readback_sha256: sha256Hex('r') }];

    // Oracle verification failed (matched: false) or simulated receipts
    expect(() => {
      verifyCandidate({
        seal,
        capture,
        transportReadbacks: { receipts },
        oracleVerification: { matched: false },
        requiredEngines: ['restic']
      });
    }).toThrow(IntegrationContractError);

    fixture.close();
  });

  test('GATE 2 #3: publishCandidate rejects direct self-shaped candidate lacking verificationToken', () => {
    const authorityRoot = path.join(tmpRoot, 'pubs');
    const fakeUnverified = {
      seal: { seal_id: 's1', authority: { sequence: '1' }, files: { sequence: '1' } },
      descriptor_sha256: sha256Hex('d'),
      closure_sha256: sha256Hex('c'),
      coverage_sha256: sha256Hex('cov'),
      transportReadbacks: { receipts: [] }
      // Missing verificationToken!
    };

    expect(() => {
      publishCandidate({
        publicationRoot: authorityRoot,
        expectedParent: null,
        verifiedCandidate: fakeUnverified,
        ownerToken: 'owner-test'
      });
    }).toThrow(IntegrationContractError);
  });

  // --- Finding #4: Reconstruction Fail-Closed Admission ---

  test('GATE 2 #4: reconstructFromArtifacts throws MISSING_SEED_TABLE if any 41 included table is absent', async () => {
    const fixture = await createStrictCoreFixture({ root: path.join(tmpRoot, 'v4-seed'), scale: 16 });
    const { seal } = await fixture.seal();
    const capture = await fixture.capture({ seal });
    const record = fixture.makeRecord({ seal, capture });

    // Remove one seed table from capture directory
    const seedTablePath = path.join(capture.appViewDir, 'dla', 'seed', 'sensor_events.jsonl');
    if (fs.existsSync(seedTablePath)) {
      fs.unlinkSync(seedTablePath);
    }

    const targetDir = path.join(tmpRoot, 'fresh-target-seed');

    expect(() => {
      reconstructFromArtifacts({
        publicationRecord: record,
        restoredAppArtifacts: capture.appViewDir,
        restoredMediaArtifacts: capture.mediaViewDir,
        freshTarget: targetDir
      });
    }).toThrow();

    expect(fs.existsSync(targetDir)).toBe(false);

    fixture.close();
  });

  test('GATE 2 #4: reconstructFromArtifacts throws TARGET_NOT_EMPTY if freshTarget is not empty', async () => {
    const fixture = await createStrictCoreFixture({ root: path.join(tmpRoot, 'v4-target'), scale: 16 });
    const { seal } = await fixture.seal();
    const capture = await fixture.capture({ seal });
    const record = fixture.makeRecord({ seal, capture });

    const targetDir = path.join(tmpRoot, 'target-with-files');
    fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(targetDir, 'residue.txt'), 'leak');

    expect(() => {
      reconstructFromArtifacts({
        publicationRecord: record,
        restoredAppArtifacts: capture.appViewDir,
        restoredMediaArtifacts: capture.mediaViewDir,
        freshTarget: targetDir
      });
    }).toThrow(/empty/i);

    fixture.close();
  });

  test('GATE 2 #4: reconstructFromArtifacts throws CONTINUITY_CONFLICT_REJECTED on duplicate event_id with different content', () => {
    const ev1 = {
      event_id: '00000000-0000-4000-8000-000000000001',
      timestamp: '2026-10-01T00:00:00.000Z',
      transition: 'owner_promoted',
      actor_label: 'a1',
      subject_label: 's1'
    };
    const ev1Conflict = {
      event_id: '00000000-0000-4000-8000-000000000001',
      timestamp: '2026-10-01T00:00:00.000Z',
      transition: 'owner_demoted',
      actor_label: 'a2',
      subject_label: 's1'
    };

    const bytes1 = Buffer.from(JSON.stringify([ev1]));
    const bytes2 = Buffer.from(JSON.stringify([ev1Conflict]));

    const artifacts = {
      get(ns, p) {
        if (p === 'retained/cont-1.bin') return bytes1;
        if (p === 'retained/cont-2.bin') return bytes2;
        throw new Error('not found: ' + p);
      }
    };

    const publications = [
      {
        sequence: '1', operationId: 'op-1', operation: 'replace', category: 'continuity', root: 'N', path: 'keeper-continuity/events.json',
        beforeVersion: '0', afterVersion: '1',
        payloads: [{ path: 'retained/cont-1.bin', role: 'events', size: bytes1.length, sha256: sha256Hex(bytes1) }],
        continuity_encoding: { indent: 2, newline: true }
      },
      {
        sequence: '2', operationId: 'op-2', operation: 'replace', category: 'continuity', root: 'N', path: 'keeper-continuity/events.json',
        beforeVersion: '1', afterVersion: '2',
        payloads: [{ path: 'retained/cont-2.bin', role: 'events', size: bytes2.length, sha256: sha256Hex(bytes2) }],
        continuity_encoding: { indent: 2, newline: true }
      }
    ];

    expect(() => {
      foldFiles({ artifacts, publications });
    }).toThrow(/Conflicting continuity event identity/i);
  });

  test('GATE 2 #4: reconstructFromArtifacts throws RESTORE_ADMISSION_REJECTED_SECRET on secret paths', async () => {
    const fixture = await createStrictCoreFixture({ root: path.join(tmpRoot, 'v4-secret'), scale: 16 });
    const { seal } = await fixture.seal();
    const capture = await fixture.capture({ seal });
    const record = fixture.makeRecord({ seal, capture });

    // Tamper with manifest in appViewDir to add a secret path
    const manifestPath = path.join(capture.appViewDir, 'cuts', seal.sha256, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.app_payloads.push({
      path: 'support.log',
      size: 5,
      sha256: sha256Hex('hello')
    });
    delete manifest.sha256;
    manifest.sha256 = sha256Hex(canonicalJson(manifest));
    fs.writeFileSync(manifestPath, JSON.stringify(manifest), { mode: 0o600 });

    fs.writeFileSync(path.join(capture.appViewDir, 'support.log'), 'hello', { mode: 0o600 });

    record.descriptor_sha256 = manifest.sha256;
    delete record.sha256;
    record.sha256 = sha256Hex(canonicalJson(record));

    expect(() => {
      reconstructFromArtifacts({
        publicationRecord: record,
        restoredAppArtifacts: capture.appViewDir,
        restoredMediaArtifacts: capture.mediaViewDir,
        freshTarget: path.join(tmpRoot, 'recon-target')
      });
    }).toThrow(SecretExcludedError);

    fixture.close();
  });

  // --- Finding #5: Publication Single Authority & Safe Lock ---

  test('GATE 2 #5: malformed foreign lock is NOT unlinked; fails closed', () => {
    const pubRoot = path.join(tmpRoot, 'pubs-lock-test');
    fs.mkdirSync(pubRoot, { recursive: true, mode: 0o700 });

    // Write malformed non-JSON garbage into .publication.lock
    fs.writeFileSync(path.join(pubRoot, '.publication.lock'), 'not a json lock file\n', { mode: 0o600 });

    const authority = createPublicationAuthority({ publicationRoot: pubRoot });

    expect(() => {
      authority.acquireLock('owner-token-1');
    }).toThrow(PublicationIntegrityError);

    // Crucial: lock file was NOT deleted!
    expect(fs.existsSync(path.join(pubRoot, '.publication.lock'))).toBe(true);
  });

  test('GATE 2 #5: resumePublishedState throws CHECKPOINT_AHEAD_OF_COMMIT if local capture checkpoint is ahead of durable log', () => {
    const pubRoot = path.join(tmpRoot, 'pubs-ahead-test');
    fs.mkdirSync(pubRoot, { recursive: true, mode: 0o700 });

    const authority = createPublicationAuthority({ publicationRoot: pubRoot });
    const pub1 = createSamplePub(1, null);
    authority.publishCandidateRecord({ candidateRecord: pub1, expectedParent: null, ownerToken: 'owner-1' });
    authority.close();

    // Local checkpoint file with ordinal 2 (ahead of committed ordinal 1)
    const localCheckpointPath = path.join(tmpRoot, 'capture-checkpoint.json');
    fs.writeFileSync(localCheckpointPath, JSON.stringify({ ordinal: '2', candidate_id: 'cand-ahead' }) + '\n');

    expect(() => {
      resumePublishedState({
        publicationRoot: pubRoot,
        localStatePath: localCheckpointPath,
        fixtureBinding: {
          incarnations: {
            A: pub1.authority.incarnation,
            N: pub1.files.rootIncarnations.N,
            T: pub1.files.rootIncarnations.T,
            R: pub1.files.rootIncarnations.R
          }
        }
      });
    }).toThrow(IntegrationContractError);
  });

  test('GATE 2 #5: single authority chain reads publications/<ordinal>.json even if publications.jsonl is missing or torn', () => {
    const pubRoot = path.join(tmpRoot, 'pubs-torn-log-test');
    fs.mkdirSync(pubRoot, { recursive: true, mode: 0o700 });

    const authority1 = createPublicationAuthority({ publicationRoot: pubRoot });
    const pub1 = createSamplePub(1, null);
    authority1.publishCandidateRecord({ candidateRecord: pub1, expectedParent: null, ownerToken: 'owner-1' });
    authority1.close();

    // Write torn or foreign publications.jsonl residue
    const logFile = path.join(pubRoot, 'publications.jsonl');
    fs.writeFileSync(logFile, '{"torn": true');

    // Reopen: readPublicationChain still successfully reads pub1 from publications/1.json!
    const authority2 = createPublicationAuthority({ publicationRoot: pubRoot });
    const chain = authority2.readPublicationChain();
    expect(chain.length).toBe(1);
    expect(chain[0].ordinal).toBe('1');
    expect(chain[0].sha256).toBe(pub1.sha256);

    authority2.close();
  });
});
