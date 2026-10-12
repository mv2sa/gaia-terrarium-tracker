'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createPublicationAuthority } = require('../tools/blue-whale/bw-c20-durable-admission/publication');
const {
  FORMAT_PUBLICATION,
  ZERO_DIGEST,
  canonicalJson,
  sha256Hex,
  PublicationIntegrityError
} = require('../tools/blue-whale/bw-c20-durable-admission/contracts');
const { getCanonicalSpecDataSha256 } = require('../lib/sensor-authority-dla/source-spec');

function createSamplePublication(ordinal, parent = null, overrides = {}) {
  const specDigest = getCanonicalSpecDataSha256();
  const pub = {
    format: FORMAT_PUBLICATION,
    version: 1,
    ordinal: String(ordinal),
    publication_id: `pub-test-${ordinal}`,
    parent: parent ? { publication_id: parent.publication_id, sha256: parent.sha256 } : null,
    seal_sha256: sha256Hex(`seal-${ordinal}`),
    authority: {
      sequence: String(ordinal),
      digest: sha256Hex(`auth-${ordinal}`),
      incarnation: 'inc-db',
      schemaDigest: sha256Hex('schema'),
      specDigest
    },
    files: {
      sequence: String(ordinal),
      digest: sha256Hex(`files-${ordinal}`),
      rootIncarnations: { N: 'inc-n', T: 'inc-t', R: 'inc-r' }
    },
    descriptor_sha256: sha256Hex(`desc-${ordinal}`),
    closure_sha256: sha256Hex(`closure-${ordinal}`),
    coverage_sha256: sha256Hex(`cov-${ordinal}`),
    engine_receipts: [
      {
        engine: 'restic',
        app: { native_id: sha256Hex(`app-${ordinal}`), snapshot_tag: `tag-${ordinal}` },
        media: { native_id: sha256Hex(`media-${ordinal}`), snapshot_tag: `tag-${ordinal}` },
        readback_sha256: sha256Hex(`rb-${ordinal}`)
      }
    ],
    verification_scope: {
      new_payload_readback: 'complete',
      required_metadata: 'complete',
      unread_ancestor_payload: 'not-scrubbed'
    },
    ...overrides
  };
  pub.sha256 = sha256Hex(canonicalJson(pub));
  return pub;
}

describe('BW-C20 Integration Lane: Single Publication Authority and Restart Semantics', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-pub-test-'));
    fs.chmodSync(tmpRoot, 0o700);
  });

  afterEach(() => {
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('PUBLICATION: monotonically commits publication records and updates CURRENT pointer', () => {
    const authority = createPublicationAuthority({ publicationRoot: tmpRoot });

    const pub1 = createSamplePublication(1, null);
    const published1 = authority.publishCandidateRecord({
      candidateRecord: pub1,
      expectedParent: null,
      ownerToken: 'owner-1'
    });

    expect(published1.ordinal).toBe('1');
    expect(published1.sha256).toBe(pub1.sha256);

    const pointer1 = authority.readCurrentPointer();
    expect(pointer1.ordinal).toBe('1');
    expect(pointer1.publication_sha256).toBe(pub1.sha256);

    const pub2 = createSamplePublication(2, pub1);
    const published2 = authority.publishCandidateRecord({
      candidateRecord: pub2,
      expectedParent: pub1,
      ownerToken: 'owner-1'
    });

    expect(published2.ordinal).toBe('2');
    const pointer2 = authority.readCurrentPointer();
    expect(pointer2.ordinal).toBe('2');
    expect(pointer2.publication_sha256).toBe(pub2.sha256);

    const chain = authority.readPublicationChain();
    expect(chain.length).toBe(2);
    expect(chain[0].ordinal).toBe('1');
    expect(chain[1].ordinal).toBe('2');
    expect(chain[1].parent.sha256).toBe(chain[0].sha256);

    authority.close();
  });

  test('IDEMPOTENCE: identical commit replay returns existing record without duplicate append', () => {
    const authority = createPublicationAuthority({ publicationRoot: tmpRoot });

    const pub1 = createSamplePublication(1, null);
    authority.publishCandidateRecord({ candidateRecord: pub1, expectedParent: null, ownerToken: 'owner-1' });

    // Replay exact same commit
    const replayed = authority.publishCandidateRecord({
      candidateRecord: pub1,
      expectedParent: null,
      ownerToken: 'owner-1'
    });

    expect(replayed.publication_id).toBe(pub1.publication_id);
    expect(replayed.sha256).toBe(pub1.sha256);

    const chain = authority.readPublicationChain();
    // Chain length must still be 1! No duplicate entry in log!
    expect(chain.length).toBe(1);

    authority.close();
  });

  test('CONFLICT: conflicting commit with same ID but different content is rejected', () => {
    const authority = createPublicationAuthority({ publicationRoot: tmpRoot });

    const pub1 = createSamplePublication(1, null);
    authority.publishCandidateRecord({ candidateRecord: pub1, expectedParent: null, ownerToken: 'owner-1' });

    const conflicting = { ...pub1, seal_sha256: sha256Hex('different-seal') };
    conflicting.sha256 = sha256Hex(canonicalJson(conflicting));

    expect(() => {
      authority.publishCandidateRecord({
        candidateRecord: conflicting,
        expectedParent: null,
        ownerToken: 'owner-1'
      });
    }).toThrow(PublicationIntegrityError);

    authority.close();
  });

  test('RESTART: stale or missing CURRENT pointer repaired idempotently', () => {
    const authority1 = createPublicationAuthority({ publicationRoot: tmpRoot });
    const pub1 = createSamplePublication(1, null);
    authority1.publishCandidateRecord({ candidateRecord: pub1, expectedParent: null, ownerToken: 'owner-1' });
    authority1.close();

    // Delete CURRENT pointer to simulate crash after log append but before pointer update
    const ptrPath = path.join(tmpRoot, 'CURRENT.json');
    fs.unlinkSync(ptrPath);
    expect(fs.existsSync(ptrPath)).toBe(false);

    // Reopening authority should repair the pointer
    const authority2 = createPublicationAuthority({ publicationRoot: tmpRoot });
    const repaired = authority2.repairPointerIfStale();

    expect(repaired.ordinal).toBe('1');
    expect(repaired.publication_sha256).toBe(pub1.sha256);
    expect(fs.existsSync(ptrPath)).toBe(true);

    authority2.close();
  });

  test('AHEAD POINTER: CURRENT pointer ahead of durable log is rejected', () => {
    const authority = createPublicationAuthority({ publicationRoot: tmpRoot });

    // Artificially create CURRENT pointing to ordinal 99 when log is empty
    const ptrPath = path.join(tmpRoot, 'CURRENT.json');
    fs.writeFileSync(
      ptrPath,
      JSON.stringify({ version: 1, publication_id: 'p99', publication_sha256: sha256Hex('99'), ordinal: '99' }) + '\n',
      { mode: 0o600 }
    );

    expect(() => {
      authority.repairPointerIfStale();
    }).toThrow(PublicationIntegrityError);

    authority.close();
  });

  test('ATOMIC COMMIT: fault injection before_record_write and before_record_commit abort cleanly without committing', () => {
    const authority = createPublicationAuthority({ publicationRoot: tmpRoot });
    const pub1 = createSamplePublication(1, null);

    // 1. Fault before record write
    expect(() => {
      authority.publishCandidateRecord({
        candidateRecord: pub1,
        expectedParent: null,
        ownerToken: 'owner-1',
        fault: stage => {
          if (stage === 'before_record_write') throw new Error('injected_fault_before_record_write');
        }
      });
    }).toThrow('injected_fault_before_record_write');

    expect(authority.readPublicationChain().length).toBe(0);

    // 2. Fault before record commit
    expect(() => {
      authority.publishCandidateRecord({
        candidateRecord: pub1,
        expectedParent: null,
        ownerToken: 'owner-1',
        fault: stage => {
          if (stage === 'before_record_commit') throw new Error('injected_fault_before_record_commit');
        }
      });
    }).toThrow('injected_fault_before_record_commit');

    expect(authority.readPublicationChain().length).toBe(0);

    authority.close();
  });

  test('ATOMIC COMMIT: fault injection after_record_commit leaves ordinal committed, repaired on restart', () => {
    const authority = createPublicationAuthority({ publicationRoot: tmpRoot });
    const pub1 = createSamplePublication(1, null);

    // Fault after hardlink record commit but before pointer repair
    expect(() => {
      authority.publishCandidateRecord({
        candidateRecord: pub1,
        expectedParent: null,
        ownerToken: 'owner-1',
        fault: stage => {
          if (stage === 'after_record_commit') throw new Error('injected_fault_after_record_commit');
        }
      });
    }).toThrow('injected_fault_after_record_commit');

    // Ordinal 1 is committed on disk
    expect(authority.readPublicationChain().length).toBe(1);
    // Pointer not yet updated
    expect(authority.readCurrentPointer()).toBeNull();

    // Repair on restart succeeds and links CURRENT pointer to ordinal 1
    const repaired = authority.repairPointerIfStale();
    expect(repaired.ordinal).toBe('1');
    expect(repaired.publication_sha256).toBe(pub1.sha256);
    expect(authority.readCurrentPointer().ordinal).toBe('1');

    authority.close();
  });

  test('ATOMIC COMMIT: fault injection before_pointer_write and after_pointer_write retains terminal publication record with cleanupError', () => {
    const authority = createPublicationAuthority({ publicationRoot: tmpRoot });
    const pub1 = createSamplePublication(1, null);

    // Fault during pointer write returns committed record with cleanupError, terminal not failed
    const res1 = authority.publishCandidateRecord({
      candidateRecord: pub1,
      expectedParent: null,
      ownerToken: 'owner-1',
      fault: stage => {
        if (stage === 'before_pointer_write') throw new Error('injected_fault_before_pointer_write');
      }
    });

    expect(res1.ordinal).toBe('1');
    expect(res1.sha256).toBe(pub1.sha256);
    expect(res1.cleanupError).toBeDefined();
    expect(res1.cleanupError.message).toBe('injected_fault_before_pointer_write');

    // Chain length is 1: committed!
    expect(authority.readPublicationChain().length).toBe(1);

    // Fault after pointer write also attaches cleanupError but returns committed record
    const pub2 = createSamplePublication(2, pub1);
    const res2 = authority.publishCandidateRecord({
      candidateRecord: pub2,
      expectedParent: pub1,
      ownerToken: 'owner-1',
      fault: stage => {
        if (stage === 'after_pointer_write') throw new Error('injected_fault_after_pointer_write');
      }
    });

    expect(res2.ordinal).toBe('2');
    expect(res2.cleanupError).toBeDefined();
    expect(res2.cleanupError.message).toBe('injected_fault_after_pointer_write');
    expect(authority.readPublicationChain().length).toBe(2);

    authority.close();
  });

  test('LOCK CONCURRENCY: same PID 2 writers blocked on active lock; releases cleanly', () => {
    const auth1 = createPublicationAuthority({ publicationRoot: tmpRoot });
    const auth2 = createPublicationAuthority({ publicationRoot: tmpRoot });

    auth1.acquireLock('owner-1');

    // auth2 in same PID trying to lock with different owner token must fail
    expect(() => {
      auth2.acquireLock('owner-2');
    }).toThrow(PublicationIntegrityError);

    // Release auth1 lock
    auth1.close();

    // Now auth2 can acquire lock
    expect(() => {
      auth2.acquireLock('owner-2');
    }).not.toThrow();

    auth2.close();
  });
});
