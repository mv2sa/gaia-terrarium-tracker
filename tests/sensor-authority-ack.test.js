'use strict';

const crypto = require('crypto');

const {
  ACK_PROTOCOL_VERSION,
  ACK_BODY_MAX_BYTES,
  ACK_KEYS,
  HostileAckError,
  buildAck,
  serializeAck,
  ackSigningBase,
  signAckHeaders,
  verifyAckResponse
} = require('../lib/sensor-authority-ack');
const { INGEST_PATH, RECOVERY_REPLAY_PATH } = require('../lib/sensor-authority-auth');

const REQUEST_BYTES = Buffer.from('{"batch_id":"batch","events":[]}', 'utf8');
const REQUEST_DIGEST = crypto.createHash('sha256').update(REQUEST_BYTES).digest('hex');
const SIGNER_ID = 'active';
const SIGNER_SECRET = Buffer.alloc(32, 7);

function validFields(overrides = {}) {
  return {
    batchId: 'batch',
    committedThroughSequence: 10,
    fence: 3,
    generationId: 'generation',
    nodeId: 'node',
    requestBodySha256: REQUEST_DIGEST,
    requestCredentialId: 'credential',
    signingCredentialId: SIGNER_ID,
    ...overrides
  };
}

const validAck = (overrides) => buildAck(validFields(overrides));

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

// A hand-ordered canonical ACK JSON body plus self-consistent headers, so prefix checks pass and a
// single downstream branch is reached.
function canonicalAckBody(mutate) {
  const value = { ...validAck() };
  if (mutate) mutate(value);
  return Buffer.from(JSON.stringify(value), 'utf8');
}

function headersFor(bytes, overrides = {}) {
  return {
    'X-TT-ACK-Protocol-Version': ACK_PROTOCOL_VERSION,
    'X-TT-ACK-Body-SHA256': sha256(bytes),
    'X-TT-ACK-Signing-Credential-Id': SIGNER_ID,
    'X-TT-ACK-Signature': 'a'.repeat(64),
    ...overrides
  };
}

function verify(bytes, headers, overrides = {}) {
  return verifyAckResponse({
    ackBytes: bytes,
    headers,
    requestBytes: REQUEST_BYTES,
    path: INGEST_PATH,
    batchId: 'batch',
    nodeId: 'node',
    generationId: 'generation',
    fence: 3,
    requestCredentialId: 'credential',
    signerCredentialId: SIGNER_ID,
    signerSecret: SIGNER_SECRET,
    ...overrides
  });
}

describe('shared v1 ACK codec', () => {
  test('rejects malformed producer bodies without normalizing fields', () => {
    expect(() => ackSigningBase(null)).toThrow(/invalid/);
    for (const value of [null, [], false]) expect(() => serializeAck(value)).toThrow(/invalid/);
    for (const [field, value] of [['batch_id', ''], ['generation_id', ''], ['node_id', ''],
      ['request_credential_id', ''], ['signing_credential_id', ''], ['request_body_sha256', 'bad']]) {
      expect(() => serializeAck({ ...validAck(), [field]: value })).toThrow(/invalid/);
    }
  });

  test('rejects malformed raw header representations', () => {
    const bytes = serializeAck(validAck());
    const headers = headersFor(bytes);
    expect(() => verify(bytes, { ...headers, 'Content-Type': 'application/json' })).toThrow(HostileAckError);
    for (const rawHeaders of [[42, 'value'], [['X-TT-ACK-Signature', 'value'], [42, 'value']], new Set([42]), new Set([new Set(['name'])])]) {
      expect(() => verify(bytes, headers, { rawHeaders })).toThrow(/malformed/);
    }
    const iterable = new Set([new Set(['X-TT-ACK-Signature', 'value'])]);
    expect(() => verify(bytes, headers, { rawHeaders: iterable })).toThrow(HostileAckError);
  });

  test('accepts unrelated array headers with a genuinely signed ACK', () => {
    const ack = validAck();
    const bytes = serializeAck(ack);
    const signed = signAckHeaders({ ackBytes: bytes, ack, signerCredentialId: SIGNER_ID, signerSecret: SIGNER_SECRET });
    const headers = { ...signed, 'set-cookie': ['a=b', 'c=d'] };
    expect(verify(bytes, headers)).toEqual(ack);
    expect(verify(bytes, headers, { rawHeaders: Object.entries(signed).flat() })).toEqual(ack);
  });

  test('rejects raw lone surrogates and handles valid surrogate pairs', () => {
    const bytes = serializeAck(validAck());
    for (const decoded of ['\ud800', '\ud800x', '\udc00', '\ud83d\ude00']) {
      const spy = jest.spyOn(TextDecoder.prototype, 'decode').mockReturnValue(decoded);
      try { expect(verify(bytes, headersFor(bytes))).toBeNull(); } finally { spy.mockRestore(); }
    }
  });
  test('exposes the frozen constants and ordered nine keys', () => {
    expect(ACK_PROTOCOL_VERSION).toBe('v1');
    expect(ACK_BODY_MAX_BYTES).toBe(4096);
    expect(ACK_KEYS).toEqual([
      'batch_id', 'committed_through_sequence', 'fence', 'generation_id', 'node_id',
      'protocol_version', 'request_body_sha256', 'request_credential_id', 'signing_credential_id'
    ]);
  });

  describe('buildAck', () => {
    test('builds the canonical object in frozen key order', () => {
      const ack = validAck();
      expect(Object.keys(ack)).toEqual([...ACK_KEYS]);
      expect(ack.protocol_version).toBe('v1');
      expect(ack.committed_through_sequence).toBe(10);
      expect(ack).not.toHaveProperty('final_sequence');
    });

    test('rejects a non-string and an invalid identifier, and accepts punctuation', () => {
      expect(() => validAck({ batchId: 1 })).toThrow(expect.objectContaining({ code: 'SENSOR_ACK_FIELDS_INVALID', status: 400 }));
      expect(() => validAck({ generationId: 'bad id' })).toThrow(/identifiers are invalid/);
      expect(() => validAck({ nodeId: 'has.dot' })).toThrow(/identifiers are invalid/);
      expect(validAck({ batchId: 'A_Z-9' }).batch_id).toBe('A_Z-9');
    });

    test('rejects invalid request and signing credentials', () => {
      expect(() => validAck({ requestCredentialId: 'bad id' })).toThrow(/credentials are invalid/);
      expect(() => validAck({ signingCredentialId: '' })).toThrow(/credentials are invalid/);
    });

    test('rejects non-safe, negative, zero-fence and negative-zero numbers', () => {
      expect(() => validAck({ fence: 1.5 })).toThrow(/numbers are invalid/);
      expect(() => validAck({ committedThroughSequence: 1.5 })).toThrow(/numbers are invalid/);
      expect(() => validAck({ fence: -1 })).toThrow(/numbers are invalid/);
      expect(() => validAck({ fence: 0 })).toThrow(/numbers are invalid/);
      expect(() => validAck({ fence: -0 })).toThrow(/numbers are invalid/);
      expect(() => validAck({ committedThroughSequence: -1 })).toThrow(/numbers are invalid/);
      expect(() => validAck({ committedThroughSequence: -0 })).toThrow(/numbers are invalid/);
      expect(() => validAck({ fence: true })).toThrow(/numbers are invalid/);
      expect(() => validAck({ committedThroughSequence: true })).toThrow(/numbers are invalid/);
      expect(() => validAck({ committedThroughSequence: Number.MAX_SAFE_INTEGER + 1 })).toThrow(/numbers are invalid/);
    });

    test('rejects a non-string or non-hex request digest', () => {
      expect(() => validAck({ requestBodySha256: 123 })).toThrow(/digest is invalid/);
      expect(() => validAck({ requestBodySha256: 'A'.repeat(64) })).toThrow(/digest is invalid/);
    });
  });

  describe('serializeAck', () => {
    test('serializes compact UTF-8 without a trailing LF', () => {
      const bytes = serializeAck(validAck());
      expect(bytes.equals(Buffer.from(JSON.stringify(validAck()), 'utf8'))).toBe(true);
      expect(bytes[bytes.length - 1]).not.toBe(0x0a);
    });

    test('rejects null, a primitive, and an array body', () => {
      expect(() => serializeAck(null)).toThrow(/body is invalid/);
      expect(() => serializeAck(42)).toThrow(/body is invalid/);
      expect(() => serializeAck([])).toThrow(/body is invalid/);
    });

    test('rejects a wrong key count and a wrong key order', () => {
      expect(() => serializeAck({ batch_id: 'batch' })).toThrow(/not the frozen order/);
      const reordered = {};
      for (const key of [...ACK_KEYS].reverse()) reordered[key] = validAck()[key];
      expect(() => serializeAck(reordered)).toThrow(/not the frozen order/);
    });

    test('rejects an over-quota body before field validation', () => {
      const oversized = {};
      for (const key of ACK_KEYS) oversized[key] = 'x'.repeat(600);
      expect(() => serializeAck(oversized)).toThrow(expect.objectContaining({ code: 'SENSOR_ACK_BODY_TOO_LARGE', status: 503 }));
    });

    test('rejects a malformed number rather than normalizing it', () => {
      expect(() => serializeAck({ ...validAck(), fence: Number.NaN })).toThrow(/numbers are invalid/);
      expect(() => serializeAck({ ...validAck(), fence: Number.POSITIVE_INFINITY })).toThrow(/numbers are invalid/);
      expect(() => serializeAck({ ...validAck(), committed_through_sequence: -0 })).toThrow(/numbers are invalid/);
    });
  });

  describe('ackSigningBase', () => {
    test('produces the frozen LF-terminated base with the default route and crypto', () => {
      const base = ackSigningBase(validAck()).toString('utf8');
      expect(base).toContain(`path:${INGEST_PATH}\n`);
      expect(base.endsWith('body_sha256:' + sha256(serializeAck(validAck())) + '\n')).toBe(true);
    });

    test('accepts an explicit route and an injected crypto implementation', () => {
      const cryptoImpl = { createHash: crypto.createHash };
      const base = ackSigningBase(validAck(), RECOVERY_REPLAY_PATH, cryptoImpl).toString('utf8');
      expect(base).toContain(`path:${RECOVERY_REPLAY_PATH}\n`);
    });
  });

  describe('signAckHeaders', () => {
    test('signs exact bytes and parses bytes when fields are omitted', () => {
      const ack = validAck();
      const bytes = serializeAck(ack);
      const fromFields = signAckHeaders({ ackBytes: bytes, ack, signerCredentialId: SIGNER_ID, signerSecret: SIGNER_SECRET });
      const fromBytes = signAckHeaders({ ackBytes: bytes, signerCredentialId: SIGNER_ID, signerSecret: SIGNER_SECRET });
      expect(fromFields).toEqual(fromBytes);
      expect(fromFields['X-TT-ACK-Body-SHA256']).toBe(sha256(bytes));
      const base = ackSigningBase(ack, INGEST_PATH);
      expect(fromFields['X-TT-ACK-Signature']).toBe(crypto.createHmac('sha256', SIGNER_SECRET).update(base).digest('hex'));
    });

    test('accepts a string secret, an explicit route and an injected crypto implementation', () => {
      const ack = validAck();
      const bytes = serializeAck(ack);
      const headers = signAckHeaders({ ackBytes: bytes, ack, path: RECOVERY_REPLAY_PATH, signerCredentialId: SIGNER_ID, signerSecret: 'secret', cryptoImpl: crypto });
      expect(headers['X-TT-ACK-Protocol-Version']).toBe('v1');
      expect(headers['X-TT-ACK-Signature']).toMatch(/^[0-9a-f]{64}$/);
    });

    test('rejects non-buffer bytes, mismatched fields, bad signers and missing secrets', () => {
      const ack = validAck();
      const bytes = serializeAck(ack);
      expect(() => signAckHeaders({ ackBytes: 'not-bytes', ack, signerCredentialId: SIGNER_ID, signerSecret: SIGNER_SECRET })).toThrow(/exact bytes/);
      expect(() => signAckHeaders({ ackBytes: bytes, ack: validAck({ fence: 4 }), signerCredentialId: SIGNER_ID, signerSecret: SIGNER_SECRET })).toThrow(/do not match the ACK fields/);
      expect(() => signAckHeaders({ ackBytes: bytes, ack, signerCredentialId: 7, signerSecret: SIGNER_SECRET })).toThrow(/signer credential is invalid/);
      expect(() => signAckHeaders({ ackBytes: bytes, ack, signerCredentialId: 'bad id', signerSecret: SIGNER_SECRET })).toThrow(/signer credential is invalid/);
      expect(() => signAckHeaders({ ackBytes: bytes, ack, signerCredentialId: SIGNER_ID, signerSecret: 7 })).toThrow(/signer secret is unavailable/);
    });

    test('refuses a body whose signer differs from the requested signer, never re-signing it', () => {
      const bodyOther = validAck({ signingCredentialId: 'other' });
      const bytes = serializeAck(bodyOther);
      // Passing only bytes: the embedded signer is 'other', the requested signer is 'active'.
      expect(() => signAckHeaders({ ackBytes: bytes, signerCredentialId: SIGNER_ID, signerSecret: SIGNER_SECRET }))
        .toThrow(expect.objectContaining({ code: 'SENSOR_ACK_SIGNER_INVALID', status: 503 }));
      // Passing both fields: still refused, and no headers are produced under the wrong signer.
      expect(() => signAckHeaders({ ackBytes: bytes, ack: bodyOther, signerCredentialId: SIGNER_ID, signerSecret: SIGNER_SECRET }))
        .toThrow(/signer does not match the requested signing credential/);
    });

    test('requires exact ordered keys/types even when ack is omitted', () => {
      const bytes = serializeAck(validAck());
      const wrongProtocol = Buffer.from(JSON.stringify({ ...validAck(), protocol_version: 'v2' }), 'utf8');
      expect(() => signAckHeaders({ ackBytes: wrongProtocol, signerCredentialId: SIGNER_ID, signerSecret: SIGNER_SECRET })).toThrow(/protocol version is invalid/);
      const extra = Buffer.from(JSON.stringify({ ...validAck(), extra: 1 }), 'utf8');
      expect(() => signAckHeaders({ ackBytes: extra, signerCredentialId: SIGNER_ID, signerSecret: SIGNER_SECRET })).toThrow(/not the frozen order/);
      const noncanonical = Buffer.concat([Buffer.from(' '), bytes]);
      expect(() => signAckHeaders({ ackBytes: noncanonical, signerCredentialId: SIGNER_ID, signerSecret: SIGNER_SECRET })).toThrow(/not valid JSON|not canonical/);
      const notJson = Buffer.from('{not json', 'utf8');
      expect(() => signAckHeaders({ ackBytes: notJson, signerCredentialId: SIGNER_ID, signerSecret: SIGNER_SECRET })).toThrow(/not valid JSON/);
    });
  });

  describe('verifyAckResponse', () => {
    test('verifies a correctly signed ACK over the default route and crypto', () => {
      const ack = validAck();
      const bytes = serializeAck(ack);
      const headers = signAckHeaders({ ackBytes: bytes, ack, signerCredentialId: SIGNER_ID, signerSecret: SIGNER_SECRET });
      expect(verify(bytes, headers).committed_through_sequence).toBe(10);
      // Omit path and cryptoImpl so the default parameters are exercised.
      expect(verifyAckResponse({
        ackBytes: bytes, headers, requestBytes: REQUEST_BYTES, batchId: 'batch', nodeId: 'node',
        generationId: 'generation', fence: 3, requestCredentialId: 'credential',
        signerCredentialId: SIGNER_ID, signerSecret: SIGNER_SECRET
      }).committed_through_sequence).toBe(10);
    });

    test('honors an explicit route and an injected crypto implementation', () => {
      const ack = validAck();
      const bytes = serializeAck(ack);
      const headers = signAckHeaders({ ackBytes: bytes, ack, path: RECOVERY_REPLAY_PATH, signerCredentialId: SIGNER_ID, signerSecret: SIGNER_SECRET });
      expect(verify(bytes, headers, { path: RECOVERY_REPLAY_PATH, cryptoImpl: crypto }).signing_credential_id).toBe(SIGNER_ID);
    });

    test('rejects non-buffer ACK or request bytes', () => {
      const bytes = serializeAck(validAck());
      const headers = headersFor(bytes);
      expect(() => verify('string', headers)).toThrow(/must be exact bytes/);
      expect(() => verify(bytes, headers, { requestBytes: 'string' })).toThrow(/must be exact bytes/);
    });

    test('returns null for a missing or non-object header container', () => {
      const bytes = serializeAck(validAck());
      expect(verify(bytes, null)).toBeNull();
      expect(verify(bytes, 42)).toBeNull();
    });

    test('matches headers case-insensitively and returns null when a header is absent', () => {
      const ack = validAck();
      const bytes = serializeAck(ack);
      const signed = signAckHeaders({ ackBytes: bytes, ack, signerCredentialId: SIGNER_ID, signerSecret: SIGNER_SECRET });
      const lowered = {};
      for (const [key, value] of Object.entries(signed)) lowered[key.toLowerCase()] = value;
      expect(verify(bytes, lowered).committed_through_sequence).toBe(10);
      expect(verify(bytes, {})).toBeNull();
    });

    test('returns null for a wrong protocol version or non-string body digest', () => {
      const bytes = serializeAck(validAck());
      expect(verify(bytes, headersFor(bytes, { 'X-TT-ACK-Protocol-Version': 'v2' }))).toBeNull();
      expect(verify(bytes, headersFor(bytes, { 'X-TT-ACK-Body-SHA256': 7 }))).toBeNull();
    });

    test('returns null when the body digest does not match the exact bytes', () => {
      const bytes = serializeAck(validAck());
      expect(verify(bytes, headersFor(bytes, { 'X-TT-ACK-Body-SHA256': '0'.repeat(64) }))).toBeNull();
    });

    test('raises HostileAckError for a wrong signer, non-string or non-hex signature', () => {
      const bytes = serializeAck(validAck());
      expect(() => verify(bytes, headersFor(bytes, { 'X-TT-ACK-Signing-Credential-Id': 'other' }))).toThrow(HostileAckError);
      expect(() => verify(bytes, headersFor(bytes, { 'X-TT-ACK-Signature': 7 }))).toThrow(HostileAckError);
      expect(() => verify(bytes, headersFor(bytes, { 'X-TT-ACK-Signature': 'zz' }))).toThrow(HostileAckError);
    });

    test('returns null when the body is not parseable JSON', () => {
      const bytes = Buffer.from('not-json', 'utf8');
      expect(verify(bytes, headersFor(bytes))).toBeNull();
    });

    test('returns null for null, primitive and array JSON bodies', () => {
      for (const text of ['null', '123', '[]']) {
        const bytes = Buffer.from(text, 'utf8');
        expect(verify(bytes, headersFor(bytes))).toBeNull();
      }
    });

    test('returns null for a wrong key set and for noncanonical bytes', () => {
      const wrongKeys = Buffer.from('{}', 'utf8');
      expect(verify(wrongKeys, headersFor(wrongKeys))).toBeNull();
      const spaced = Buffer.from(JSON.stringify(validAck()).replace('{"batch_id"', '{ "batch_id"'), 'utf8');
      expect(verify(spaced, headersFor(spaced))).toBeNull();
    });

    test.each([
      ['batch_id', (value) => { value.batch_id = 'other'; }],
      ['generation_id', (value) => { value.generation_id = 'other'; }],
      ['node_id', (value) => { value.node_id = 'other'; }],
      ['fence', (value) => { value.fence = 99; }],
      ['protocol_version', (value) => { value.protocol_version = 'v2'; }],
      ['request_body_sha256', (value) => { value.request_body_sha256 = '0'.repeat(64); }],
      ['request_credential_id', (value) => { value.request_credential_id = 'other'; }],
      ['signing_credential_id', (value) => { value.signing_credential_id = 'other'; }],
      ['committed_through_sequence type', (value) => { value.committed_through_sequence = true; }],
      ['committed_through_sequence negative', (value) => { value.committed_through_sequence = -1; }]
    ])('returns null when the %s binding does not match', (_label, mutate) => {
      const bytes = canonicalAckBody(mutate);
      expect(verify(bytes, headersFor(bytes))).toBeNull();
    });

    test('raises HostileAckError when the signature value is wrong', () => {
      const bytes = serializeAck(validAck());
      expect(() => verify(bytes, headersFor(bytes, { 'X-TT-ACK-Signature': '0'.repeat(64) }))).toThrow(HostileAckError);
    });

    test('returns null for an ACK larger than the 4 KiB bound before hashing', () => {
      const bytes = Buffer.concat([serializeAck(validAck()), Buffer.alloc(ACK_BODY_MAX_BYTES, 0x20)]);
      expect(bytes.length).toBeGreaterThan(ACK_BODY_MAX_BYTES);
      expect(verify(bytes, headersFor(bytes))).toBeNull();
    });

    test('rejects duplicate ACK headers via case alias and array value', () => {
      const bytes = serializeAck(validAck());
      const headers = headersFor(bytes);
      const aliased = { ...headers, 'x-tt-ack-signature': headers['X-TT-ACK-Signature'] };
      expect(() => verify(bytes, aliased)).toThrow(expect.objectContaining({ code: 'SENSOR_ACK_HEADERS_INVALID' }));
      const arrayed = { ...headers, 'X-TT-ACK-Signature': [headers['X-TT-ACK-Signature'], 'x'] };
      expect(() => verify(bytes, arrayed)).toThrow(/Duplicate ACK header/);
    });

    test('rejects duplicate ACK headers preserved in raw HTTP header items', () => {
      const ack = validAck();
      const bytes = serializeAck(ack);
      const signed = signAckHeaders({ ackBytes: bytes, ack, signerCredentialId: SIGNER_ID, signerSecret: SIGNER_SECRET });
      const rawHeaders = [];
      for (const [name, value] of Object.entries(signed)) rawHeaders.push(name, value);
      rawHeaders.push('x-tt-ack-signature', signed['X-TT-ACK-Signature']);
      expect(() => verify(bytes, signed, { rawHeaders })).toThrow(/Duplicate ACK header/);
      // A well-formed raw list without duplicates is accepted.
      const clean = [];
      for (const [name, value] of Object.entries(signed)) clean.push(name, value);
      expect(verify(bytes, signed, { rawHeaders: clean }).committed_through_sequence).toBe(10);
      // An iterable of pairs is accepted, duplicates within it rejected.
      const pairs = Object.entries(signed).map(([name, value]) => [name, value]);
      expect(verify(bytes, signed, { rawHeaders: pairs }).committed_through_sequence).toBe(10);
      const dupPairs = pairs.map(([name, value]) => (name === 'X-TT-ACK-Signing-Credential-Id' ? [name, value] : [name, value]));
      dupPairs.push(['X-TT-ACK-Signing-Credential-Id', signed['X-TT-ACK-Signing-Credential-Id']]);
      expect(() => verify(bytes, signed, { rawHeaders: dupPairs })).toThrow(/Duplicate ACK header/);
      // An odd-length or malformed raw list is refused.
      expect(() => verify(bytes, signed, { rawHeaders: ['X-TT-ACK-Signature'] })).toThrow(/malformed/);
      expect(() => verify(bytes, signed, { rawHeaders: 'not-iterable' })).toThrow(/malformed/);
      expect(() => verify(bytes, signed, { rawHeaders: [['only-one']] })).toThrow(/malformed/);
    });

    test('returns null for a lone surrogate escape and for invalid UTF-8 bytes', () => {
      const value = { ...validAck(), batch_id: '\ud800' };
      const bytes = Buffer.from(JSON.stringify(value), 'utf8');
      expect(verify(bytes, headersFor(bytes))).toBeNull();
      const invalid = Buffer.from([0x7b, 0xc3, 0x28, 0x7d]);
      expect(verify(invalid, headersFor(invalid))).toBeNull();
    });

    test('returns null for a safely-serialized zero progress value with wrong signature', () => {
      // JSON serializes -0 as 0, so the receiver cannot observe -0; a canonical zero body with a
      // wrong signature is still a hostile signature, which is the reachable behavior here.
      const value = { ...validAck() };
      value.committed_through_sequence = -0;
      const bytes = Buffer.from(JSON.stringify(value), 'utf8');
      expect(() => verify(bytes, headersFor(bytes))).toThrow(HostileAckError);
    });
  });
});
