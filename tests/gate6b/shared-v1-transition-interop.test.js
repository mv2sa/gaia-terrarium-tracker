'use strict';

const crypto = require('crypto');
const path = require('path');
const { spawnSync } = require('child_process');

const {
  ACK_KEYS,
  buildAck,
  serializeAck,
  signAckHeaders,
  verifyAckResponse,
  HostileAckError
} = require('../../lib/sensor-authority-ack');
const {
  INGEST_PATH,
  RECOVERY_REPLAY_PATH,
  verifyRecoveryReplayRequest,
  signSignedRequest
} = require('../../lib/sensor-authority-auth');
const { validateReplayCursorProgress, validateReplayWireBindings } = require('../../lib/sensor-recovery-canonical');

const REPO_ROOT = path.join(__dirname, '..', '..');
const PYTHON = process.env.GATE6B_PYTHON || 'python3';
const SIGNER_SECRET = Buffer.alloc(32, 7);
const REQUEST_BYTES = Buffer.from('{"batch_id":"batch","events":[]}');

// The Python verifier is the shared implementation under test. It prints exactly one JSON object.
const PY_VERIFY = `
import json, sys
sys.path.insert(0, ".")
from sensors.sensor_v1_transport import HostileAckError, verify_ack
payload = json.load(sys.stdin)
try:
    result = verify_ack(
        bytes.fromhex(payload["ack_hex"]),
        payload["headers"],
        bytes.fromhex(payload["request_hex"]),
        path=payload["path"],
        batch_id=payload["batch_id"],
        node_id=payload["node_id"],
        generation_id=payload["generation_id"],
        fence=payload["fence"],
        request_credential_id=payload["request_credential_id"],
        signer_credential_id=payload["signer_credential_id"],
        signer_secret=bytes.fromhex(payload["signer_secret_hex"]),
    )
except HostileAckError as error:
    print(json.dumps({"hostile": str(error)}))
else:
    print(json.dumps({"verified": result}))
`;

// Exercises the REAL Pi mapping/outbox/TransitionStore recovery completion path, not a shim.
const PY_TRANSITION = `
import json, sqlite3, sys, tempfile, os, hashlib
sys.path.insert(0, ".")
from sensors.sensor_mapping import initialize_mapping
from sensors.sensor_outbox import SensorOutboxStore
from sensors.sensor_recovery_completion import complete_recovery_switch
from sensors.sensor_transition_store import TransitionStore

def rev(identifier, payload):
    return {"id": identifier, "sha256": hashlib.sha256(payload.encode()).hexdigest(), "payload": payload}

def ptr(generation, fence, channel):
    config = '{"channel":%d,"terrarium":"terra","label":"temp"}' % channel
    cal = '{"temp_offset_c":0,"humidity_offset_pct":0}'
    return {"terrarium_id":"terra","label":"temp","producer_id":"p1","generation_id":generation,
            "fence":fence,"config_revision":rev("c"+generation,config),"calibration_revision":rev("a"+generation,cal)}

def assignment(pointer):
    return {"terrarium_id":pointer["terrarium_id"],"label":pointer["label"],"producer_id":pointer["producer_id"],
            "generation_id":pointer["generation_id"],"fence":pointer["fence"],
            "config_revision_id":pointer["config_revision"]["id"],"config_revision_sha256":pointer["config_revision"]["sha256"],
            "calibration_revision_id":pointer["calibration_revision"]["id"],"calibration_revision_sha256":pointer["calibration_revision"]["sha256"]}

with tempfile.TemporaryDirectory() as directory:
    db_path = os.path.join(directory, "transition.db")
    db = sqlite3.connect(db_path)
    db.execute("CREATE TABLE sensor_samples(id INTEGER PRIMARY KEY,timestamp TEXT,terrarium TEXT,label TEXT,temp_c REAL,humidity_pct REAL,heater_active INTEGER)")
    db.execute("CREATE TABLE sensor_capture_faults(id INTEGER PRIMARY KEY,reason TEXT,resolved INTEGER)")
    old, new = ptr("g1",1,0), ptr("g2",2,1)
    initialize_mapping(db, [(assignment(old), old["config_revision"]["payload"].encode(), old["calibration_revision"]["payload"].encode())], expected_scopes=[("terra","temp")])
    SensorOutboxStore(db_path, lambda *_: True).initialize(connection=db)
    db.execute("INSERT INTO sensor_outbox_sequences VALUES (?,?,?)", ("p1","g1",10))
    db.execute("INSERT INTO sensor_outbox VALUES (?,?,?,?,?,?,0,'unsent')", ("p1","g1",7,"a"*64,"gap_marker", json.dumps({"sequence":7,"gap_range_end":10})))
    db.commit()
    store = TransitionStore(db, clock=lambda: 10)
    db.execute("CREATE TABLE recovery_commit(receipt TEXT NOT NULL,trust_epoch TEXT NOT NULL)")
    db.commit()
    def validate(connection):
        assert connection.in_transaction
        rows = connection.execute("SELECT slot,generation_id,fence FROM sensor_capture_assignments").fetchall()
        assert rows == [("active", "g1", 1)]
        assert connection.execute("SELECT COUNT(*) FROM sensor_config_transition_operations").fetchone()[0] == 0
    def persist(connection):
        assert connection.in_transaction
        receipt = json.dumps({"old_seals":[{"pointer":old,"final_sequence":10}],"new_assignments":[new]}, separators=(",",":"))
        connection.execute("INSERT INTO recovery_commit VALUES (?,?)", (receipt,"fresh-epoch"))
        return "fresh-epoch"
    result = complete_recovery_switch(
        store,
        seal_owner="recovery-interop",
        old_pointers=[old],
        new_assignments=[new],
        receipt_old_seals=[{"pointer":old,"final_sequence":10}],
        validate=validate,
        persist=persist,
    )
    seals = db.execute("SELECT activation_id,producer_id,generation_id,final_sequence FROM sensor_generation_seals").fetchall()
    active = db.execute("SELECT slot,generation_id FROM sensor_capture_assignments ORDER BY slot").fetchall()
    v3_operations = db.execute("SELECT COUNT(*) FROM sensor_config_transition_operations").fetchone()[0]
    v3_sealed = db.execute("SELECT COUNT(*) FROM sensor_config_transition_sealed_assignments").fetchone()[0]
    delivery = db.execute("SELECT sequence,delivery_state,acknowledged FROM sensor_outbox ORDER BY sequence").fetchall()
    persisted = db.execute("SELECT trust_epoch FROM recovery_commit").fetchall()
    db.close()
    print(json.dumps({"result": result, "seals": seals, "active": active, "v3_operations": v3_operations,
                       "v3_sealed": v3_sealed, "delivery": delivery, "persisted": persisted}))
`;

function runPython(script, input) {
  const result = spawnSync(PYTHON, ['-I', '-B', '-c', script], {
    cwd: REPO_ROOT,
    input,
    encoding: 'utf8',
    env: process.env
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`python exited ${result.status}: ${result.stderr}`);
  return JSON.parse(result.stdout.trim());
}

function ackFor(overrides = {}) {
  return buildAck({
    batchId: 'batch',
    committedThroughSequence: 10,
    fence: 3,
    generationId: 'generation',
    nodeId: 'node',
    requestBodySha256: crypto.createHash('sha256').update(REQUEST_BYTES).digest('hex'),
    requestCredentialId: 'credential',
    signingCredentialId: 'active',
    ...overrides
  });
}

function pythonPayload(bytes, headers, overrides = {}) {
  return {
    ack_hex: bytes.toString('hex'),
    request_hex: REQUEST_BYTES.toString('hex'),
    headers,
    path: INGEST_PATH,
    batch_id: 'batch',
    node_id: 'node',
    generation_id: 'generation',
    fence: 3,
    request_credential_id: 'credential',
    signer_credential_id: 'active',
    signer_secret_hex: SIGNER_SECRET.toString('hex'),
    ...overrides
  };
}

function verifyWithPython(bytes, headers, overrides = {}) {
  return runPython(PY_VERIFY, JSON.stringify(pythonPayload(bytes, headers, overrides)));
}

describe('gate6b shared v1 ACK and transition interop', () => {
  test('the frozen ACK keys are exactly nine ordered keys with no final_sequence', () => {
    expect(ACK_KEYS).toEqual([
      'batch_id', 'committed_through_sequence', 'fence', 'generation_id', 'node_id',
      'protocol_version', 'request_body_sha256', 'request_credential_id', 'signing_credential_id'
    ]);
    expect(ACK_KEYS).not.toContain('final_sequence');
    expect(ACK_KEYS).not.toContain('events');
  });

  test('a real Node ACK verifies in the shared Python verifier', () => {
    const ack = ackFor();
    const bytes = serializeAck(ack);
    const headers = signAckHeaders({ ackBytes: bytes, ack, path: INGEST_PATH, signerCredentialId: 'active', signerSecret: SIGNER_SECRET });
    const outcome = verifyWithPython(bytes, headers);
    expect(outcome.verified).toMatchObject({ batch_id: 'batch', committed_through_sequence: 10, signing_credential_id: 'active' });
    expect(outcome.verified.final_sequence).toBeUndefined();
    expect(verifyAckResponse({ ackBytes: bytes, headers, requestBytes: REQUEST_BYTES, path: INGEST_PATH, batchId: 'batch', nodeId: 'node', generationId: 'generation', fence: 3, requestCredentialId: 'credential', signerCredentialId: 'active', signerSecret: SIGNER_SECRET }).committed_through_sequence).toBe(10);
  });

  test('the same ACK verifies over the isolated recovery replay path', () => {
    const ack = ackFor();
    const bytes = serializeAck(ack);
    const headers = signAckHeaders({ ackBytes: bytes, ack, path: RECOVERY_REPLAY_PATH, signerCredentialId: 'active', signerSecret: SIGNER_SECRET });
    const outcome = verifyWithPython(bytes, headers, { path: RECOVERY_REPLAY_PATH });
    expect(outcome.verified.committed_through_sequence).toBe(10);
  });

  test('missing, wrong and path-bound headers reject', () => {
    const ack = ackFor();
    const bytes = serializeAck(ack);
    const headers = signAckHeaders({ ackBytes: bytes, ack, path: INGEST_PATH, signerCredentialId: 'active', signerSecret: SIGNER_SECRET });

    const missing = { ...headers }; delete missing['X-TT-ACK-Body-SHA256'];
    expect(verifyWithPython(bytes, missing).verified).toBeNull();

    const wrongProtocol = { ...headers, 'X-TT-ACK-Protocol-Version': 'v2' };
    expect(verifyWithPython(bytes, wrongProtocol).verified).toBeNull();

    const wrongDigest = { ...headers, 'X-TT-ACK-Body-SHA256': '0'.repeat(64) };
    expect(verifyWithPython(bytes, wrongDigest).verified).toBeNull();

    // Signed for the production path but replayed on the recovery path.
    expect(verifyWithPython(bytes, headers, { path: RECOVERY_REPLAY_PATH }).hostile).toBeTruthy();
  });

  test('extra keys, wrong order and digest tampering reject', () => {
    const ack = ackFor();
    const extra = Buffer.from(JSON.stringify({ ...ack, extra: 1, committed_through_sequence: 10 }), 'utf8');
    const extraHeaders = {
      'X-TT-ACK-Protocol-Version': 'v1',
      'X-TT-ACK-Body-SHA256': crypto.createHash('sha256').update(extra).digest('hex'),
      'X-TT-ACK-Signing-Credential-Id': 'active',
      'X-TT-ACK-Signature': 'a'.repeat(64)
    };
    expect(verifyWithPython(extra, extraHeaders).verified).toBeNull();

    const reordered = Buffer.from(JSON.stringify({ committed_through_sequence: 10, batch_id: 'batch', fence: 3, generation_id: 'generation', node_id: 'node', protocol_version: 'v1', request_body_sha256: ack.request_body_sha256, request_credential_id: 'credential', signing_credential_id: 'active' }), 'utf8');
    const reorderedHeaders = { ...extraHeaders, 'X-TT-ACK-Body-SHA256': crypto.createHash('sha256').update(reordered).digest('hex') };
    expect(verifyWithPython(reordered, reorderedHeaders).verified).toBeNull();

    const bytes = serializeAck(ack);
    const headers = signAckHeaders({ ackBytes: bytes, ack, path: INGEST_PATH, signerCredentialId: 'active', signerSecret: SIGNER_SECRET });
    const tampered = Buffer.from(bytes.toString('utf8').replace('"fence":3', '"fence":4'), 'utf8');
    expect(verifyWithPython(tampered, headers).verified).toBeNull();
  });

  test('identity and credential mismatches reject', () => {
    const ack = ackFor();
    const bytes = serializeAck(ack);
    const headers = signAckHeaders({ ackBytes: bytes, ack, path: INGEST_PATH, signerCredentialId: 'active', signerSecret: SIGNER_SECRET });
    expect(verifyWithPython(bytes, headers, { batch_id: 'other' }).verified).toBeNull();
    expect(verifyWithPython(bytes, headers, { generation_id: 'other' }).verified).toBeNull();
    expect(verifyWithPython(bytes, headers, { request_credential_id: 'other' }).verified).toBeNull();
    expect(verifyWithPython(bytes, headers, { signer_credential_id: 'other' }).hostile).toBeTruthy();
  });

  test('the ACK coverage field is committed_through_sequence, not final_sequence', () => {
    const { validB } = require('../helpers/sensor-recovery-canonical-fixture').createCanonicalTestVectors();
    const vBytes = Buffer.from('{"events":[]}');
    const wBytes = Buffer.from('w');
    const aBytes = Buffer.from('a');
    const sha = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');
    const pending = {
      receipt_sha256: 'f'.repeat(64), nonce: 'd'.repeat(64), cursor_before: 7, cursor_after: 7,
      batch_id: 'b-1', generation_id: validB.node_id, fence: 5, final_sequence: 10,
      b: validB
    };
    const recoveryAck = { ...validB, request_sha256: sha(wBytes), batch_body_sha256: sha(vBytes), receipt_sha256: 'f'.repeat(64), nonce: 'd'.repeat(64), cursor_before: 7, cursor_after: 7, batch_id: 'b-1', generation_id: validB.node_id, fence: 5 };
    const wire = (committed) => validateReplayWireBindings({
      vBytes, wBytes, aBytes, zBytes: Buffer.from('z'),
      requestHeaders: { 'x-tt-body-sha256': sha(wBytes) },
      responseHeaders: { 'x-tt-ack-body-sha256': sha(aBytes) },
      recoveryAckPayload: recoveryAck,
      innerAckPayload: { request_body_sha256: sha(wBytes), generation_id: validB.node_id, fence: 5, committed_through_sequence: committed },
      expectedPending: pending,
      sharedV1Verified: true
    });
    // A gap endpoint of 10: an ACK covering 9 is under-cover and rejects; 10 passes.
    expect(() => wire(9)).toThrow(/committed_through_sequence does not cover/);
    expect(wire(10).isAuthorized).toBe(true);
    // The saved cursor stays at the submitted starting sequence (7), never the ACK high-water (10).
    expect(validateReplayCursorProgress({ cursorBefore: 0, cursorAfter: 7, submittedStartingSequences: [7], ackFinalSequence: 10, finalCoveredSequence: 10 })).toBe(true);
    expect(() => validateReplayCursorProgress({ cursorBefore: 0, cursorAfter: 10, submittedStartingSequences: [7] })).toThrow(/cursorAfter must equal/);
  });

  test('the explicit recovery dispatch accepts only the recovery route while production stays narrow', () => {
    const fields = {
      protocol_version: 'v1', method: 'POST', path: RECOVERY_REPLAY_PATH, credential_id: 'credential',
      node_id: 'node', batch_id: 'batch', generation_id: 'generation', fence: '3',
      body_sha256: crypto.createHash('sha256').update(REQUEST_BYTES).digest('hex'),
      timestamp: '1700000000', nonce: 'a'.repeat(64)
    };
    const headersFor = (pathValue) => {
      const signed = { ...fields, path: pathValue };
      return {
        'x-tt-protocol-version': 'v1', 'x-tt-method': 'POST', 'x-tt-path': pathValue,
        'x-tt-credential-id': 'credential', 'x-tt-node-id': 'node', 'x-tt-batch-id': 'batch',
        'x-tt-generation-id': 'generation', 'x-tt-fence': '3', 'x-tt-body-sha256': signed.body_sha256,
        'x-tt-timestamp': '1700000000', 'x-tt-nonce': 'a'.repeat(64),
        'x-tt-signature': signSignedRequest(Buffer.alloc(32, 5), signed)
      };
    };
    const recovery = verifyRecoveryReplayRequest({ headers: headersFor(RECOVERY_REPLAY_PATH), rawBody: REQUEST_BYTES, path: RECOVERY_REPLAY_PATH, secret: Buffer.alloc(32, 5), now: () => 1700000000000 });
    expect(recovery.fields.path).toBe(RECOVERY_REPLAY_PATH);
    // The shared verifier's narrow production default rejects the recovery route.
    const { verifySignedRequest } = require('../../lib/sensor-authority-auth');
    expect(() => verifySignedRequest({ headers: headersFor(RECOVERY_REPLAY_PATH), rawBody: REQUEST_BYTES, path: RECOVERY_REPLAY_PATH, secret: Buffer.alloc(32, 5), now: () => 1700000000000 })).toThrow(/route is invalid/);
  });

  test('the real mapping/outbox/TransitionStore recovery completion commits seals and leaves delivery states untouched', () => {
    const outcome = runPython(PY_TRANSITION, '');
    expect(outcome.result).toBe('fresh-epoch');
    expect(outcome.persisted).toEqual([['fresh-epoch']]);
    expect(outcome.seals).toEqual([['recovery-interop', 'p1', 'g1', 10]]);
    expect(outcome.active).toEqual([['active', 'g2']]);
    expect(outcome.v3_operations).toBe(0);
    expect(outcome.v3_sealed).toBe(0);
    // The replay/verification and recovery completion never invoke ordinary delivery mutations.
    expect(outcome.delivery).toEqual([[7, 'unsent', 0]]);
  });

  test('a hostile signature is a typed HostileAckError in Node', () => {
    const ack = ackFor();
    const bytes = serializeAck(ack);
    const headers = signAckHeaders({ ackBytes: bytes, ack, path: INGEST_PATH, signerCredentialId: 'active', signerSecret: SIGNER_SECRET });
    expect(() => verifyAckResponse({ ackBytes: bytes, headers: { ...headers, 'X-TT-ACK-Signature': '0'.repeat(64) }, requestBytes: REQUEST_BYTES, path: INGEST_PATH, batchId: 'batch', nodeId: 'node', generationId: 'generation', fence: 3, requestCredentialId: 'credential', signerCredentialId: 'active', signerSecret: SIGNER_SECRET })).toThrow(HostileAckError);
  });
});
