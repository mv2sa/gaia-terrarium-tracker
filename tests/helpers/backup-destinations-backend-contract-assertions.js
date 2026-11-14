'use strict';

const crypto = require('node:crypto');
const { journalAttempt } = require('./backup-destinations-backend-fixture');
const {
  MAX_BACKUP_UPLOAD_BYTES, exactRecord, validBytes, validUuid, validSha256, deliveryError, fixedErrorCode,
  parseCreationRequest, parsePreviewQuery, requestFingerprint, sameRequest,
  validSourceIdentity, validSourceSelection, validateSourceHandle, readDecimal,
  destinationJournalIdentity, riskCondition, isoInstant, safeCapacity, receiptBytes,
  validateReceiptBytes, phaseIsPublished, cancellable, publicAttempt,
  sourceMetadataMatches, directoryIdentityMatches
} = require('../../lib/backup-destination-contract');
const { safeCode } = require('../../lib/backup-destination-publication');

async function assertServiceContracts(fixture) {
  const body = fixture.request();
  const request = parseCreationRequest(body);
  for (const invalid of [null, [], { ...body, bytes: '21' }, { ...body, destination_id: '../root' },
    { ...body, risk_acknowledgement: { accepted: false, condition: 'unknown' } }, { ...body, extra: true }]) {
    expect(() => parseCreationRequest(invalid)).toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_INVALID_INPUT' }));
  }
  expect(exactRecord({ a: 1 }, ['a'])).toBe(true);
  expect(exactRecord(null, [])).toBe(false);
  expect(exactRecord(new Proxy({ a: 1 }, {}), ['a'])).toBe(false);
  expect(exactRecord(new Proxy({}, { ownKeys() { throw new Error('proxy keys'); } }), [])).toBe(false);
  expect(exactRecord(Object.defineProperty({}, 'a', { enumerable: true, get() { return 1; } }), ['a'])).toBe(false);
  expect(validBytes(1)).toBe(true);
  expect(validBytes(MAX_BACKUP_UPLOAD_BYTES + 1)).toBe(false);
  expect(validBytes(Number.NaN)).toBe(false);
  expect(validUuid('00000000-0000-4000-8000-000000000101')).toBe(true);
  expect(validUuid('not-a-uuid')).toBe(false);
  expect(validSha256('a'.repeat(64))).toBe(true);
  expect(validSha256('A'.repeat(64))).toBe(false);
  expect(deliveryError('unknown-code').code).toBe('unknown-code');
  expect(fixedErrorCode(Object.assign(new Error('x'), { code: 'BACKUP_DELIVERY_NOT_FOUND' }), safeCode))
    .toBe('BACKUP_DELIVERY_NOT_FOUND');
  expect(fixedErrorCode(new Error('x'), safeCode)).toBe('BACKUP_DELIVERY_IO_FAILED');
  expect(fixedErrorCode(new Error('x'))).toBe('BACKUP_DELIVERY_IO_FAILED');
  expect(parsePreviewQuery({})).toBeNull();
  expect(parsePreviewQuery({ source_job_id: request.sourceJobId, sha256: request.sourceSha256,
    bytes: String(request.sourceBytes) })).toMatchObject({ sourceBytes: request.sourceBytes });
  expect(() => parsePreviewQuery(null)).toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_INVALID_INPUT' }));
  expect(() => parsePreviewQuery({ source_job_id: request.sourceJobId, sha256: request.sourceSha256,
    bytes: '0' })).toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_INVALID_INPUT' }));
  const accessorQuery = { sha256: request.sourceSha256, bytes: String(request.sourceBytes) };
  Object.defineProperty(accessorQuery, 'source_job_id', { enumerable: true, get() { return request.sourceJobId; } });
  expect(() => parsePreviewQuery(accessorQuery)).toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_INVALID_INPUT' }));
  expect(() => parsePreviewQuery({ extra: 'x' })).toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_INVALID_INPUT' }));
  expect(requestFingerprint(request, crypto)).toBe(requestFingerprint(request, crypto));
  const attempt = journalAttempt(fixture);
  expect(sameRequest(attempt, request, requestFingerprint(request, crypto))).toBe(true);
  expect(sameRequest(attempt, { ...request, riskCondition: 'unknown' }, requestFingerprint(request, crypto))).toBe(false);
  expect(validSourceIdentity(fixture.sourceProvider.metadata.identity, request.sourceBytes)).toBe(true);
  expect(validSourceIdentity({ ...fixture.sourceProvider.metadata.identity, nlink: 2 }, request.sourceBytes)).toBe(false);
  expect(validSourceIdentity({ ...fixture.sourceProvider.metadata.identity, mtimeMs: Number.NaN }, request.sourceBytes)).toBe(false);
  expect(validSourceSelection(null, 'plain')).toBe(true);
  expect(validSourceSelection(null, 'managed')).toBe(false);
  expect(validSourceSelection({ mode: 'managed-key', modelId: '00000000-0000-4000-8000-000000000401',
    keyId: '00000000-0000-4000-8000-000000000402', fingerprint: 'a'.repeat(64), expectedRevision: 1 }, 'managed')).toBe(true);
  expect(validSourceSelection({ mode: 'plain' }, 'managed')).toBe(false);
  expect(readDecimal(123)).toBe('123');
  expect(readDecimal(4n)).toBe('4');
  expect(readDecimal('04')).toBeNull();
  expect(readDecimal(-1)).toBeNull();
  const identity = destinationJournalIdentity(fixture.configured.snapshot.destinations[0], crypto);
  expect(directoryIdentityMatches(identity, attempt.destinationIdentity)).toBe(true);
  expect(directoryIdentityMatches(identity, { ...attempt.destinationIdentity, ino: identity.ino + 1 })).toBe(false);
  expect(() => destinationJournalIdentity({ kind: 'local', identity: { dev: 'x', ino: '2',
    uid: String(process.getuid()), mode: 0o700 } }, crypto)).toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_FILESYSTEM_UNSUPPORTED' }));
  expect(destinationJournalIdentity({ kind: 'mounted', identity, mountFingerprint: 'd'.repeat(64),
    mount: { mountPoint: '/tmp', root: '/', fsType: 'ext4', source: '/dev/test', majorMinor: '8:1' } }, crypto))
    .toMatchObject({ mountFingerprint: 'd'.repeat(64) });
  expect(riskCondition(fixture.sourceProvider.metadata.identity, identity)).toBe('same-filesystem');
  expect(riskCondition({}, identity)).toBe('unknown');
  expect(riskCondition({ dev: String(Number(identity.dev) + 1) }, identity)).toBe('different-filesystem-unverified');
  expect(() => destinationJournalIdentity({ kind: 'mounted', identity: { dev: '9007199254740993', ino: '2',
    uid: String(process.getuid()), mode: 0o700 }, mount: null }, crypto))
    .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_FILESYSTEM_UNSUPPORTED' }));
  expect(isoInstant('2026-01-02T03:04:05.000Z')).toBe('2026-01-02T03:04:05.000Z');
  expect(isoInstant(new Date('2026-01-02T03:04:05.000Z'))).toBe('2026-01-02T03:04:05.000Z');
  expect(isoInstant('not a date')).toBeNull();
  const redacted = safeCapacity({ status: 'advisory', checked_at: '2026-01-02T03:04:05.000Z',
    process_identity: 'non_root', members: [{ id: 'dest', status: 'unknown', targetPath: '/private/path',
      available_bytes: '42', phase_demands: [{ phase: 'copy', kind: 'lower_bound', minimum_bytes: '1' }] }],
    pools: [{ id: 'pool-1', status: 'advisory', members: ['dest'], phase_minimum_bytes: { copy: '1' } }] });
  expect(redacted.members[0].available_bytes).toBe('42');
  expect(JSON.stringify(redacted)).not.toContain('/private/path');
  expect(safeCapacity(null)).toMatchObject({ status: 'unknown', members: [], pools: [] });
  expect(safeCapacity({ members: [{ id: 'bad id', phase_demands: 'invalid' }],
    pools: [{ id: 'bad', phase_minimum_bytes: new Proxy({}, {}) }] }).members[0])
    .toMatchObject({ id: null, target_state: 'unsupported', phase_demands: [] });
  const verifiedAt = '2026-01-02T03:04:05.000Z';
  const bytes = receiptBytes(attempt, verifiedAt);
  expect(validateReceiptBytes(bytes, attempt)).toMatchObject({ attempt_id: attempt.attemptId, verified_at: verifiedAt });
  expect(validateReceiptBytes(Buffer.from(bytes.toString('utf8').replace('verified', 'tampered')), attempt)).toBeNull();
  expect(validateReceiptBytes(Buffer.from('{bad json'), attempt)).toBeNull();
  expect(validateReceiptBytes(new Uint8Array(bytes), attempt)).toBeNull();
  expect(validateReceiptBytes(Buffer.alloc(9 * 1024), attempt)).toBeNull();
  expect(phaseIsPublished({ phase: 'published' })).toBe(true);
  expect(phaseIsPublished({ phase: 'copying' })).toBe(false);
  expect(cancellable(attempt)).toBe(true);
  expect(cancellable({ ...attempt, status: 'verified', phase: 'complete' })).toBe(false);
  expect(phaseIsPublished({ phase: 'reconciliation-required', status: 'reconciliation-required',
    resumePhase: 'published', tempIdentity: null })).toBe(true);
  expect(phaseIsPublished({ phase: 'reconciliation-required', status: 'reconciliation-required',
    resumePhase: 'copying', tempIdentity: { ino: 1 } })).toBe(false);
  expect(publicAttempt(attempt).source).toMatchObject({ encryption: 'plain' });
  expect(publicAttempt(attempt)).toMatchObject({ idempotency_key: attempt.idempotencyKey,
    reconciliation_required: false, source_release_reconciliation_required: false });
  expect(sourceMetadataMatches(attempt, fixture.sourceProvider.metadata)).toBe(true);
  expect(sourceMetadataMatches(attempt, { ...fixture.sourceProvider.metadata, sha256: 'c'.repeat(64) })).toBe(false);
  const handle = fixture.sourceProvider.provider.acquire({ jobId: request.sourceJobId,
    expectedSha256: request.sourceSha256, expectedBytes: request.sourceBytes,
    consumerId: '00000000-0000-4000-8000-000000000251' });
  expect(validateSourceHandle(handle, request)).toMatchObject({ archiveVersion: 2, kind: 'plain' });
  expect(() => validateSourceHandle(handle, { ...request, sourceSha256: 'c'.repeat(64) }))
    .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_SOURCE_UNAVAILABLE' }));
  await handle.release();
  await handle.closed;
}

module.exports = Object.freeze({ assertServiceContracts });
