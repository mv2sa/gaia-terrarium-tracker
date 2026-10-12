'use strict';

// BW-C20:F native assignment workflow factories.
//
// These wrap the REAL public factories (sensor-assignment-domain,
// services/sensor-assignment-machine, services/sensor-authority) inside genuine
// pilot ledger transactions (pilotFixture.ledger.transact) and disposable
// in-memory secrets. Nothing here edits the schema, triggers or dropped-table
// lifecycle: it only drives the existing public APIs through the recorder.
//
// Scope limits, stated explicitly:
// - The signing secret is a disposable, in-memory fixture bound to the genuine
//   canary credential identity; it is NOT production signer/key provisioning.
// - The ledger `requestDigest` values are qualification-only synthetic labels
//   binding a transaction id, NOT a production request commitment.

const crypto = require('crypto');
const { createSensorAssignmentDomain } = require('../../../lib/sensor-assignment-domain');
const { createSensorAssignmentMachine } = require('../../../lib/services/sensor-assignment-machine');
const { createSensorAuthorityService } = require('../../../lib/services/sensor-authority');
const { hashSensorPayload } = require('../../../lib/sensor-authority-canonical');
const canonical = require('../../../lib/sensor-assignment-canonical');
const v3 = require('../../../lib/sensor-assignment-v3-canonical');
const { sha256Hex } = require('./pilot-db-fixtures');

const FIXED_NOW = 1760000000000;

function createPilotAssignmentEnvironment({
  pilotFixture,
  terrariumId = 'forest-1',
  secondaryTerrariumId = 'canopy-2',
  now = () => FIXED_NOW,
  secretStore = null
} = {}) {
  if (!pilotFixture || !pilotFixture.db || !pilotFixture.ledger) {
    throw new TypeError('Valid pilotFixture with db and ledger is required');
  }
  const secrets = secretStore instanceof Map ? secretStore : new Map();
  const validTerrariumIds = new Set([terrariumId, secondaryTerrariumId]);
  const validateTerrarium = id => typeof id === 'string' && validTerrariumIds.has(id);

  // The genuine canary metadata already exists in the fixture:
  // sensor_node_credentials holds cred-canary-1 as node-a's active credential and
  // sensor_credential_terrariums grants it this terrarium. We never fabricate production
  // storage; we bind a disposable, in-memory signing secret to that real credential
  // identity so the machine's resolveActiveSigner -> readSecret path exercises the true
  // public APIs.
  const signingCredentialId = 'cred-canary-1';
  const ownedCredentialIds = new Set();
  let disposed = false;

  const bindGeneratedSecret = credentialId => {
    if (secrets.has(credentialId)) throw new Error('Generated credential collides with an existing secret');
    const secret = crypto.randomBytes(32);
    secrets.set(credentialId, secret);
    ownedCredentialIds.add(credentialId);
    return secret;
  };
  const disposableSecret = bindGeneratedSecret(signingCredentialId);

  const writeCredentialSecret = ({ credentialId, secret }) => {
    if (secrets.has(credentialId)) throw new Error('Generated credential collides with an existing secret');
    secrets.set(credentialId, Buffer.from(secret));
    ownedCredentialIds.add(credentialId);
  };
  // Returns ONLY the secret generated for this exact credential id; an unknown id (or a
  // caller-owned entry) yields null so the machine fails closed instead of reusing one key
  // for an arbitrary requested id.
  const readCredentialSecret = ({ credentialId }) => ownedCredentialIds.has(credentialId) ? secrets.get(credentialId) || null : null;
  const deleteCredentialSecret = ({ credentialId }) => {
    const value = secrets.get(credentialId);
    if (value) value.fill(0);
    secrets.delete(credentialId);
    ownedCredentialIds.delete(credentialId);
  };
  const proxiedDb = new Proxy(pilotFixture.db, {
    get(target, prop) { if (prop === 'close') return () => {}; return Reflect.get(target, prop); }
  });

  const service = createSensorAuthorityService({
    config: { enabled: true, runtimeSchema: 'v11', dbPath: pilotFixture.dbPath },
    openStore: () => proxiedDb,
    hashPayload: hashSensorPayload,
    writeCredentialSecret,
    readCredentialSecret,
    deleteCredentialSecret,
    validateTerrarium,
    now,
    staleAfterMs: 60000,
    randomBytes: crypto.randomBytes
  });

  let counter = 0;
  const nextTransactionId = label => {
    counter += 1;
    return `tx-pilot-assignment-${label}-${counter}-${crypto.randomUUID()}`;
  };
  // requestDigest here is a qualification-only label derived from the transaction id. It
  // binds the recorder row for replay detection but is explicitly NOT a production request
  // commitment.
  const transact = (label, writerId, fn) => {
    const transactionId = nextTransactionId(label);
    return pilotFixture.ledger.transact({
      transactionId,
      writerId,
      requestDigest: sha256Hex(`req-${transactionId}`)
    }, fn);
  };

  const createDomain = database => createSensorAssignmentDomain({ database, now, randomUUID: crypto.randomUUID });

  // Public assignment request scope: one genuine ledger transaction per machine call.
  function withAssignmentRequest(run) {
    const transactionId = nextTransactionId('machine');
    const tx = pilotFixture.ledger.transact({
      transactionId,
      writerId: 'assignment-machine',
      requestDigest: sha256Hex(`req-${transactionId}`)
    }, db => run(createDomain(db), service));
    return tx.result;
  }

  // Identity-bound signing: the machine resolves the genuine active credential from the
  // domain (domain.activeSigner) and readSecret returns ONLY that credential's generated
  // in-memory secret, so a wrong credential id fails closed.
  const machine = createSensorAssignmentMachine({
    withAssignmentRequest,
    readSecret: ({ credentialId }) => readCredentialSecret({ credentialId }),
    resolveActiveSigner: ({ nodeId, domain }) => domain.activeSigner(nodeId),
    assignmentPublishEnabled: true,
    now
  });

  // Close the authority ownership wrapper and zero/delete ONLY the secrets this environment
  // generated. The proxied handle's close is a no-op, so the caller-owned fixture database
  // stays open for fixture.close(); unrelated caller Map entries are retained untouched.
  // Idempotent so repeated dispose() calls are safe.
  function dispose() {
    if (disposed) return;
    disposed = true;
    try { service.close(); } catch (_) { /* already closing */ }
    for (const credentialId of ownedCredentialIds) {
      const value = secrets.get(credentialId);
      if (value) value.fill(0);
      secrets.delete(credentialId);
    }
    ownedCredentialIds.clear();
  }

  return Object.freeze({
    pilotFixture,
    service,
    machine,
    now,
    terrariumId,
    secondaryTerrariumId,
    validateTerrarium,
    validTerrariumIds,
    signingCredentialId,
    disposableSecret,
    // Run a domain operation inside a real ledger transaction.
    runDomain: (label, fn, writerId = 'assignment-domain') => transact(label, writerId, db => fn(createDomain(db))).result,
    createDomain,
    journalRecords: () => pilotFixture.db.prepare(
      'SELECT sequence, transaction_id, writer_id, request_digest, parent_digest, digest, transaction_json FROM _bw_journal ORDER BY sequence'
    ).all().map(row => ({ ...row, wire: JSON.parse(row.transaction_json) })),
    cursor: () => pilotFixture.ledger.cursor(),
    dispose
  });
}

// ---- cohesive workflow helpers ------------------------------------------------

/** Request a channel transition (replaced probe) through the real domain. */
function requestChannelTransition(env, { operationId, nodeId, terrariumId, label, channel, intent = 'save' }) {
  const nodeMap = env.createDomain(env.pilotFixture.db).getNodeMap(nodeId);
  return env.runDomain('request', domain => domain.request({
    operation_id: operationId,
    node_id: nodeId,
    base_version: nodeMap.node_version,
    intent,
    history_policy: 'preserve',
    probes: [{ channel, terrarium: terrariumId, label }],
    reset_scopes: [],
    confirm_remove_all: false
  }));
}

/** Publish (fetch) and acknowledge the operation through the real machine. */
function publishAndAcknowledge(env, { operationId, nodeId }) {
  const fetchResult = env.machine.fetch({ node_id: nodeId, allow_publish: true });
  if (!fetchResult || !fetchResult.value || !fetchResult.value.operation) {
    throw new Error('Assignment publication did not produce an operation');
  }
  const db = env.pilotFixture.db;
  const operation = db.prepare('SELECT * FROM sensor_assignment_operations WHERE operation_id=?').get(operationId);
  const request = db.prepare('SELECT request_hash FROM sensor_assignment_requests WHERE operation_id=?').get(operationId);
  const set = JSON.parse(operation.operation_set_blob.toString('utf8'));
  const ackResult = env.machine.acknowledge({
    node_id: nodeId,
    operation_id: operationId,
    request_sha256: request.request_hash,
    operation_set_sha256: operation.operation_set_hash,
    staged: [...set.replaced, ...set.added].map(entry => entry.new)
  });
  return {
    fetchResult,
    ackResult,
    requestHash: request.request_hash,
    operationSetHash: operation.operation_set_hash,
    oldPointers: [...set.replaced, ...set.removed].map(entry => entry.old).filter(Boolean),
    newPointers: [...set.replaced, ...set.added].map(entry => entry.new).filter(Boolean),
    set
  };
}

/** Canonical receipt bytes + HMAC signature over the disposable in-memory secret. */
function buildSignedReceipt(env, {
  operationId, requestSha256, operationSetSha256, authorizationSha256, grantSha256,
  newPointers, oldSeals, localCommittedAt = FIXED_NOW
}) {
  const receipt = canonical.canonicalReceipt({
    contract_version: 'bw07-config-transition-receipt-v1',
    operation_id: operationId,
    request_sha256: requestSha256,
    operation_set_sha256: operationSetSha256,
    authorization_sha256: authorizationSha256,
    grant_sha256: grantSha256,
    retained: [],
    new: newPointers,
    old_seals: oldSeals,
    local_committed_at: localCommittedAt
  });
  const signature = v3.hmac(env.disposableSecret, 'bw07-config-transition-receipt-v1', operationId, receipt.sha256);
  return { receipt, signature };
}

/** Build a valid transport envelope with a fresh 64-hex nonce. */
function buildTransport(env, { credentialId = env.signingCredentialId, nodeId, nonceHex = null, lifetimeMs = 60000 } = {}) {
  const timestampMs = env.now();
  return {
    credentialId,
    nodeId,
    nonce: nonceHex || crypto.randomBytes(32).toString('hex'),
    timestampSeconds: Math.floor(timestampMs / 1000),
    expiresAtMs: timestampMs + lifetimeMs
  };
}

/** Maximum server event/gap sequence for a producer generation (closing watermark). */
function serverWatermark(env, producerId, generationId) {
  const db = env.pilotFixture.db;
  return Math.max(
    db.prepare('SELECT COALESCE(MAX(sequence),0) v FROM sensor_events WHERE producer_id=? AND generation_id=?').get(producerId, generationId).v,
    db.prepare('SELECT COALESCE(MAX(range_end),0) v FROM sensor_gap_markers WHERE producer_id=? AND generation_id=?').get(producerId, generationId).v
  );
}

module.exports = {
  FIXED_NOW,
  createPilotAssignmentEnvironment,
  requestChannelTransition,
  publishAndAcknowledge,
  buildSignedReceipt,
  buildTransport,
  serverWatermark
};
