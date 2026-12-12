'use strict';

const { sha256 } = require('../lib/sensor-recovery-canonical-types');
const { constantTimeEqual, validateReplayCursorProgress, verifyRecoveryReplayHeaders } = require('../lib/sensor-recovery-canonical-transport');
const {
  verifyReplayResponseDigests,
  verifyReplayResponsePendingContext,
  verifyReplayResponseAckAndSharedVerifier
} = require('../lib/sensor-recovery-replay-verify');

const request = Buffer.from('request');
const batch = Buffer.from('batch');
const ack = Buffer.from('ack');
const pending = {
  receipt_sha256: 'a'.repeat(64),
  nonce: 'b'.repeat(64),
  batch_id: 'batch-1',
  cursor_before: 0,
  cursor_after: 1
};
const payload = {
  ...pending,
  request_sha256: sha256(request),
  batch_body_sha256: sha256(batch),
  ack_body_hex: ack.toString('hex')
};
const digestOptions = {
  requestBytes: request,
  batchBytes: batch,
  expectedRequestSha256: payload.request_sha256,
  expectedBatchBodySha256: payload.batch_body_sha256,
  constantTimeEqual
};

function expectCanonicalError(fn, message) {
  try {
    fn();
    throw new Error('Expected canonical error');
  } catch (err) {
    expect(err.message).toBe(message);
    expect(err.code).toBe('SENSOR_RECOVERY_CANONICAL_INVALID');
  }
}

describe('replay response verification helpers', () => {
  test('cursor progress and header checks remain fail closed', () => {
    const base = { cursorBefore: 1, cursorAfter: 3, submittedStartingSequences: [2, 3] };
    expect(validateReplayCursorProgress({ ...base, ackFinalSequence: 4, finalCoveredSequence: 3 })).toBe(true);
    for (const overrides of [
      { cursorAfter: 1 }, { submittedStartingSequences: null }, { submittedStartingSequences: [] },
      { submittedStartingSequences: [1, 3] }, { submittedStartingSequences: [2, 2] },
      { submittedStartingSequences: [2] }, { ackFinalSequence: 2, finalCoveredSequence: 3 }
    ]) expect(() => validateReplayCursorProgress({ ...base, ...overrides })).toThrow();
    const headers = { 'x-tt-body-sha256': sha256(request), 'x-tt-nonce': 'a'.repeat(64), 'x-tt-timestamp': '1' };
    const options = { headers, requestBytes: request, expectedNonce: headers['x-tt-nonce'], nowSeconds: 1, expectedTimestampSeconds: 1 };
    expect(() => verifyRecoveryReplayHeaders({ ...options, headers: { ...headers, 'X-TT-NONCE': headers['x-tt-nonce'] } })).toThrow();
    expect(() => verifyRecoveryReplayHeaders({ ...options, requestBytes: batch })).toThrow();
    expect(() => verifyRecoveryReplayHeaders({ ...options, expectedNonce: 'b'.repeat(64) })).toThrow();
    expect(() => verifyRecoveryReplayHeaders({ ...options, headers: { ...headers, 'x-tt-timestamp': '9007199254740992' } })).toThrow();
    expect(() => verifyRecoveryReplayHeaders({ ...options, windowSeconds: 31 })).toThrow();
  });

  test('checks byte and expected digests in order with constant-time payload comparisons', () => {
    const compare = jest.fn(constantTimeEqual);
    verifyReplayResponseDigests(payload, { ...digestOptions, constantTimeEqual: compare });
    expect(compare.mock.calls).toEqual([
      [payload.request_sha256, payload.request_sha256],
      [payload.batch_body_sha256, payload.batch_body_sha256]
    ]);
    verifyReplayResponseDigests(payload, { ...digestOptions, requestBytes: 'request', batchBytes: 'batch' });
    verifyReplayResponseDigests(payload, { ...digestOptions, requestBytes: null, batchBytes: null });
    const cases = [
      [{ expectedRequestSha256: '0'.repeat(64), batchBytes: null }, 'expectedRequestSha256 mismatch with requestBytes digest.'],
      [{ requestBytes: null, expectedRequestSha256: null }, 'Response request_sha256 does not match transmitted request envelope digest.'],
      [{ requestBytes: null, expectedRequestSha256: '0'.repeat(64) }, 'Response request_sha256 does not match transmitted request envelope digest.'],
      [{ expectedBatchBodySha256: '0'.repeat(64) }, 'expectedBatchBodySha256 mismatch with batchBytes digest.'],
      [{ batchBytes: null, expectedBatchBodySha256: null }, 'Response batch_body_sha256 does not match submitted batch bytes.'],
      [{ batchBytes: null, expectedBatchBodySha256: '0'.repeat(64) }, 'Response batch_body_sha256 does not match submitted batch bytes.']
    ];
    for (const [overrides, message] of cases) {
      expectCanonicalError(() => verifyReplayResponseDigests(payload, { ...digestOptions, ...overrides }), message);
    }
  });

  test('checks pending shape, types and correlation', () => {
    const compare = jest.fn(constantTimeEqual);
    verifyReplayResponsePendingContext(payload, pending, { constantTimeEqual: compare });
    expect(compare.mock.calls).toEqual([[pending.receipt_sha256, pending.receipt_sha256], [pending.nonce, pending.nonce]]);
    for (const invalid of [null, 'bad', []]) {
      expectCanonicalError(() => verifyReplayResponsePendingContext(payload, invalid, { constantTimeEqual }),
        'expectedPending context is required for replay response verification.');
    }
    for (const field of ['receipt_sha256', 'nonce', 'batch_id', 'cursor_before', 'cursor_after']) {
      expectCanonicalError(() => verifyReplayResponsePendingContext(payload, { ...pending, [field]: null }, { constantTimeEqual }),
        `expectedPending.${field} is required.`);
      const bad = field.startsWith('cursor') ? -1 : '!';
      expect(() => verifyReplayResponsePendingContext(payload, { ...pending, [field]: bad }, { constantTimeEqual }))
        .toThrow(`expectedPending.${field}`);
    }
    const mismatches = [
      ['receipt_sha256', 'c'.repeat(64), 'Response receipt_sha256 does not match expected pending receipt.'],
      ['nonce', 'c'.repeat(64), 'Response nonce does not match expected attempt nonce.'],
      ['batch_id', 'other', 'Response batch_id does not match expected pending batch.'],
      ['cursor_before', 2, 'Response cursor does not match expected pending cursor endpoints.'],
      ['cursor_after', 2, 'Response cursor does not match expected pending cursor endpoints.']
    ];
    for (const [field, value, message] of mismatches) {
      expectCanonicalError(() => verifyReplayResponsePendingContext(payload, { ...pending, [field]: value }, { constantTimeEqual }), message);
    }
  });

  test('checks ACK bytes and synchronous verifier without granting authority', () => {
    const verifier = jest.fn(() => true);
    const result = verifyReplayResponseAckAndSharedVerifier(payload, { expectedV1AckBodyBytes: ack, sharedV1Verifier: verifier });
    expect(result).toEqual({ ackBytes: ack, ackSha256: sha256(ack) });
    expect(verifier).toHaveBeenCalledWith({
      ackBytes: ack, ackSha256: sha256(ack),
      requestSha256: payload.request_sha256, batchBodySha256: payload.batch_body_sha256
    });
    for (const sharedV1Verifier of [null, undefined, () => false, () => ({ then: 'not a function' })]) {
      expect(verifyReplayResponseAckAndSharedVerifier(payload, { sharedV1Verifier })).toEqual(result);
    }
    expectCanonicalError(() => verifyReplayResponseAckAndSharedVerifier(payload, { expectedV1AckBodyBytes: Buffer.from('no') }),
      'Response ack_body_hex does not match expected v1 ACK body.');
    expectCanonicalError(() => verifyReplayResponseAckAndSharedVerifier(payload, { sharedV1Verifier: 'bad' }),
      'sharedV1Verifier must be a function when provided.');
    expectCanonicalError(() => verifyReplayResponseAckAndSharedVerifier(payload, { sharedV1Verifier: () => Promise.resolve(true) }),
      'sharedV1Verifier must be synchronous; unresolved async verification is never authorization.');
  });
});
