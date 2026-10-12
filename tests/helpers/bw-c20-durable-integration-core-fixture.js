'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createDbFixture } = require('../../tools/blue-whale/bw-c20-durable-admission/db-fixtures');
const { createFileFixtureFactory } = require('../../tools/blue-whale/bw-c20-durable-admission/file-fixtures');
const { createBarrier } = require('../../tools/blue-whale/bw-c20-durable-admission/barrier');
const {
  prepareCandidate,
  sealCandidate,
  captureCandidate,
  makeCandidateRecord,
  verifyCandidate,
  publishCandidate,
  resumePublishedState
} = require('../../tools/blue-whale/bw-c20-durable-admission/coordinator');
const { reconstructFromArtifacts } = require('../../tools/blue-whale/bw-c20-durable-admission/reconstruct');
const {
  FORMAT_PUBLICATION,
  ZERO_DIGEST,
  canonicalJson,
  sha256Hex,
  IntegrationContractError
} = require('../../tools/blue-whale/bw-c20-durable-admission/contracts');
const { getCanonicalSpecDataSha256 } = require('../../lib/sensor-authority-dla/source-spec');

function createPublicationVector(ordinal, parent = null, overrides = {}) {
  const specDigest = getCanonicalSpecDataSha256();
  const pub = {
    format: FORMAT_PUBLICATION,
    version: 1,
    ordinal: String(ordinal),
    publication_id: `pub-vector-${ordinal}`,
    parent: parent ? { publication_id: parent.publication_id, sha256: parent.sha256 } : null,
    seal_sha256: sha256Hex(`seal-vector-${ordinal}`),
    authority: {
      sequence: String(ordinal),
      digest: sha256Hex(`auth-${ordinal}`),
      incarnation: 'inc-authority',
      schemaDigest: sha256Hex('schema-v10'),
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

async function createStrictCoreFixture({ root, scale = 16, terrariumIds = ['terra-1', 'unusual_zone-7'] }) {
  const authRoot = path.join(root, 'authority');
  const filesRoot = path.join(root, 'files');
  const sealsRoot = path.join(root, 'seals');
  const stageRoot = path.join(root, 'stage');
  const pubsRoot = path.join(root, 'publication');

  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  fs.mkdirSync(sealsRoot, { recursive: true, mode: 0o700 });
  fs.mkdirSync(stageRoot, { recursive: true, mode: 0o700 });
  fs.mkdirSync(pubsRoot, { recursive: true, mode: 0o700 });

  const database = createDbFixture({ scratchRoot: authRoot, scale });
  const scopes = database.db.prepare('SELECT DISTINCT terrarium_id FROM sensor_producers').all().map(r => r.terrarium_id);
  const combinedTids = [...new Set([...scopes, ...(terrariumIds || [])])];

  const files = createFileFixtureFactory({ root: filesRoot, terrariumIds: combinedTids });
  await files.seedAllCategories();

  const barrier = createBarrier({
    registeredWriters: [
      'sensor-authority',
      'assignment-domain',
      'native-care',
      'native-obs',
      'native-config',
      'native-baseline',
      'native-profile',
      'native-continuity',
      'enhanced-media',
      'enhanced-unclassified'
    ]
  });

  const binding = {
    fixtureId: 'strict-core-fixture',
    registry: files.registry,
    authorityTerrariums: scopes,
    incarnations: {
      ...files.incarnations,
      A: database.recorder.cursor().incarnation
    },
    epochSha256: sha256Hex('strict-core-epoch')
  };

  function getInventory() {
    return files.publisher.catalog().map(pub => ({
      root: pub.root,
      entity: pub.path,
      version: pub.afterVersion,
      owner_terrarium: pub.basis.scope === 'installation' ? null : pub.basis.terrariumId
    }));
  }

  async function seal({ candidate = null, parentPublication = null, dependencyIndex = [], freezeOracle = () => ({ pinOnly: true }), sealRoot = null } = {}) {
    const cand = candidate || prepareCandidate({
      fixtureBinding: binding,
      parentPublication,
      dbRecorder: database.recorder,
      filePublisher: files.publisher
    });
    const sRoot = sealRoot || sealsRoot;
    const inventory = getInventory();
    return sealCandidate({
      candidate: cand,
      barrier,
      dbRecorder: database.recorder,
      filePublisher: files.publisher,
      resolvedInventory: inventory,
      dependencyIndex,
      sealRoot: sRoot,
      freezeOracle
    });
  }

  async function capture({ seal: targetSeal, parentCaptureState = null, stagingRoot = null } = {}) {
    const sRoot = stagingRoot || path.join(stageRoot, targetSeal.sha256);
    return captureCandidate({
      seal: targetSeal,
      parentCaptureState,
      dbRecorder: database.recorder,
      filePublisher: files.publisher,
      stagingRoot: sRoot,
      rawDb: database.db
    });
  }

  function makeRecord({ seal: targetSeal, capture: targetCapture, parentPublication = null, receipts = null } = {}) {
    return makeCandidateRecord({
      seal: targetSeal,
      capture: targetCapture,
      parentPublication,
      dbRecorder: database.recorder,
      transportReadbacks: {
        receipts: receipts || [
          { engine: 'restic', app: { native_id: '1'.repeat(64) }, media: { native_id: '2'.repeat(64) }, readback_sha256: '3'.repeat(64) }
        ]
      }
    });
  }

  function reconstruct({ publicationRecord, capture: targetCapture, freshTarget, limits = {} }) {
    return reconstructFromArtifacts({
      publicationRecord,
      restoredAppArtifacts: targetCapture.appViewDir,
      restoredMediaArtifacts: targetCapture.mediaViewDir,
      freshTarget,
      limits
    });
  }

  function close() {
    try { files.publisher.close(); } catch (_) {}
    try { database.close(); } catch (_) {}
  }

  return {
    root,
    database,
    files,
    barrier,
    binding,
    sealsRoot,
    stageRoot,
    pubsRoot,
    getInventory,
    seal,
    capture,
    makeRecord,
    reconstruct,
    close
  };
}

module.exports = {
  createStrictCoreFixture,
  createPublicationVector
};
