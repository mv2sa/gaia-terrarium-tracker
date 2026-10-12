'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  prepareCandidate,
  verifyCandidate,
  publishCandidate,
  resumePublishedState
} = require('../tools/blue-whale/bw-c20-durable-admission/coordinator');
const { createPublicationAuthority } = require('../tools/blue-whale/bw-c20-durable-admission/publication');
const { ZERO_DIGEST, IntegrationContractError } = require('../tools/blue-whale/bw-c20-durable-admission/contracts');
const { createStrictCoreFixture, createPublicationVector } = require('./helpers/bw-c20-durable-integration-core-fixture');

describe('BW-C20 Integration Lane: Candidate Lifecycle and Cross-Root Seal Proof', () => {
  let tmpRoot;
  let fixture;

  beforeEach(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-lifecycle-test-'));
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

  test('LIFECYCLE: prepare -> seal -> capture -> verify -> publish -> resume across two successive cuts', async () => {
    // 1. Initial Seed Cut
    const cand0 = prepareCandidate({
      fixtureBinding: fixture.binding,
      parentPublication: null,
      dbRecorder: fixture.database.recorder,
      filePublisher: fixture.files.publisher
    });
    expect(cand0.parentPublication).toBeNull();

    const { seal: seal0 } = await fixture.seal({ candidate: cand0, parentPublication: null });

    expect(seal0.format).toBe('bw-c20-generated-seal');
    expect(seal0.root_incarnations).toHaveProperty('N');
    expect(seal0.root_incarnations).toHaveProperty('T');
    expect(seal0.root_incarnations).toHaveProperty('R');
    expect(seal0.root_incarnations).toHaveProperty('A');
    expect(seal0.parent_publication_sha256).toBe(ZERO_DIGEST);

    const capture0 = await fixture.capture({ seal: seal0 });
    const record0 = fixture.makeRecord({ seal: seal0, capture: capture0, parentPublication: null });

    // Explicit UNQUALIFIED candidate semantics: placeholder/simulated receipts cannot qualify
    expect(record0.verification_scope.new_payload_readback).toBe('candidate');
    expect(() => {
      verifyCandidate({
        seal: seal0,
        capture: capture0,
        dbRecorder: fixture.database.recorder,
        transportReadbacks: { receipts: [] },
        requiredEngines: ['restic']
      });
    }).toThrow(IntegrationContractError);

    // CURRENT.json must NEVER have advanced from unverified candidate
    expect(fs.existsSync(path.join(fixture.pubsRoot, 'CURRENT.json'))).toBe(false);

    // Publication authority low-level mechanics: publish vector for Cut 0
    const authority = createPublicationAuthority({ publicationRoot: fixture.pubsRoot });
    const pub0 = authority.publishCandidateRecord({
      candidateRecord: createPublicationVector(1, null, {
        seal_sha256: seal0.sha256,
        descriptor_sha256: capture0.manifest.sha256,
        authority: seal0.authority,
        files: seal0.files
      }),
      expectedParent: null,
      ownerToken: 'owner-test'
    });

    expect(pub0.ordinal).toBe('1');
    expect(pub0.parent).toBeNull();

    // 2. Cut 1 (mutation cut under barrier lease)
    const leaseCut1 = fixture.barrier.enter('sensor-authority');
    try {
      fixture.database.applyDelta(1, { lease: leaseCut1 });
    } finally {
      fixture.barrier.release(leaseCut1);
    }

    const cand1 = prepareCandidate({
      fixtureBinding: fixture.binding,
      parentPublication: pub0,
      dbRecorder: fixture.database.recorder,
      filePublisher: fixture.files.publisher
    });
    expect(cand1.parentPublication.publication_id).toBe(pub0.publication_id);

    const { seal: seal1 } = await fixture.seal({ candidate: cand1, parentPublication: pub0 });
    expect(seal1.parent_publication_sha256).toBe(pub0.sha256);

    const capture1 = await fixture.capture({ seal: seal1, parentCaptureState: capture0 });
    const record1 = fixture.makeRecord({ seal: seal1, capture: capture1, parentPublication: pub0 });
    expect(record1.verification_scope.new_payload_readback).toBe('candidate');

    const pub1 = authority.publishCandidateRecord({
      candidateRecord: createPublicationVector(2, pub0, {
        seal_sha256: seal1.sha256,
        descriptor_sha256: capture1.manifest.sha256,
        authority: seal1.authority,
        files: seal1.files
      }),
      expectedParent: pub0,
      ownerToken: 'owner-test'
    });

    expect(pub1.ordinal).toBe('2');
    expect(pub1.parent.publication_id).toBe(pub0.publication_id);
    expect(pub1.parent.sha256).toBe(pub0.sha256);

    // 3. Cut 2 (second mutation cut under barrier lease)
    const leaseCut2 = fixture.barrier.enter('sensor-authority');
    try {
      fixture.database.applyDelta(2, { lease: leaseCut2 });
    } finally {
      fixture.barrier.release(leaseCut2);
    }

    const cand2 = prepareCandidate({
      fixtureBinding: fixture.binding,
      parentPublication: pub1,
      dbRecorder: fixture.database.recorder,
      filePublisher: fixture.files.publisher
    });

    const { seal: seal2 } = await fixture.seal({ candidate: cand2, parentPublication: pub1 });
    expect(seal2.parent_publication_sha256).toBe(pub1.sha256);

    const capture2 = await fixture.capture({ seal: seal2, parentCaptureState: capture1 });
    const record2 = fixture.makeRecord({ seal: seal2, capture: capture2, parentPublication: pub1 });
    expect(record2.verification_scope.new_payload_readback).toBe('candidate');

    const pub2 = authority.publishCandidateRecord({
      candidateRecord: createPublicationVector(3, pub1, {
        seal_sha256: seal2.sha256,
        descriptor_sha256: capture2.manifest.sha256,
        authority: seal2.authority,
        files: seal2.files
      }),
      expectedParent: pub1,
      ownerToken: 'owner-test'
    });

    expect(pub2.ordinal).toBe('3');
    expect(pub2.parent.publication_id).toBe(pub1.publication_id);
    expect(pub2.parent.sha256).toBe(pub1.sha256);

    authority.close();

    // 4. Test resume on publication authority
    const resumed = resumePublishedState({
      publicationRoot: fixture.pubsRoot,
      localStatePath: null,
      fixtureBinding: fixture.binding
    });

    expect(resumed.latestPublication.ordinal).toBe('3');
    expect(resumed.latestPublication.sha256).toBe(pub2.sha256);
    expect(resumed.publicationChain.length).toBe(3);

    // 5. Test reconstruction of Cut 2
    const target2 = path.join(tmpRoot, 'recon-cut-2');
    const recon2 = fixture.reconstruct({
      publicationRecord: record2,
      capture: capture2,
      freshTarget: target2
    });
    expect(recon2.tablesReconstructed).toBe(41);
    expect(recon2.filesReconstructed).toBe(fixture.files.publisher.catalog().length);
    expect(recon2.verificationDigest).toMatch(/^[0-9a-f]{64}$/);
  });

  test('SEAL INTEGRITY: rejects preparation if fixtureBinding is invalid or missing incarnations', () => {
    expect(() => {
      prepareCandidate({
        fixtureBinding: null,
        parentPublication: null,
        dbRecorder: fixture.database.recorder,
        filePublisher: fixture.files.publisher
      });
    }).toThrow(IntegrationContractError);

    expect(() => {
      prepareCandidate({
        fixtureBinding: { fixtureId: 'bad', incarnations: null },
        parentPublication: null,
        dbRecorder: fixture.database.recorder,
        filePublisher: fixture.files.publisher
      });
    }).toThrow(IntegrationContractError);
  });
});
