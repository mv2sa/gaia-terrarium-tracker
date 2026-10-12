'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  AUDIT_LOG_FILE,
  RECOVERY_EVENT,
  RECOVERY_OUTCOMES,
  auditLogPath,
  sanitizeAuditEvent,
  parsePersistedAuditEvent,
  appendAuditEvent,
  createAuthAuditRecorder,
  readAuditLog
} = require('../lib/auth-audit');
const { AUTH_DIR } = require('../lib/auth-bootstrap');
const { trackTempDir, cleanupTempDirs } = require('./temp-dir-cleanup')(fs);

afterAll(cleanupTempDirs);

describe('auth-audit', () => {
  function tempDir(prefix = 'auth-audit-') {
    return trackTempDir(path.join(os.tmpdir(), prefix));
  }

  test('auditLogPath resolves under NOTES_DIR/auth', () => {
    const root = tempDir();
    expect(auditLogPath(root)).toBe(path.join(path.resolve(root), AUTH_DIR, AUDIT_LOG_FILE));
  });

  test('RECOVERY_OUTCOMES enumerates exactly the six sanitized recovery outcomes', () => {
    expect(RECOVERY_OUTCOMES).toEqual({
      SUCCESS: 'success',
      INVALID_CREDENTIALS: 'invalid_credentials',
      INVALID_PASSWORD: 'invalid_password',
      RATE_LIMITED: 'rate_limited',
      TRANSACTION_FAILED: 'transaction_failed',
      CLEANUP_PENDING: 'cleanup_pending'
    });
    expect(Object.isFrozen(RECOVERY_OUTCOMES)).toBe(true);
  });

  describe('sanitizeAuditEvent', () => {
    test('preserves validated sensor authority identifiers', () => {
      const fields = { event: 'sensor_authority_revisions', outcome: 'success', actorUserId: 'owner-1', eventId: '00000000-0000-0000-0000-000000000000', producerId: 'p1', generationId: 'g1', configRevisionId: 'r1', calibrationRevisionId: 'c1' };
      const sanitized = sanitizeAuditEvent(fields);
      expect(sanitized).toMatchObject({ producerId: 'p1', generationId: 'g1', configRevisionId: 'r1', calibrationRevisionId: 'c1' });
      expect(parsePersistedAuditEvent(sanitized)).toMatchObject({ producerId: 'p1', generationId: 'g1' });
      expect(() => sanitizeAuditEvent({ ...fields, nodeId: 'bad id' })).toThrow('Invalid nodeId format.');
      expect(() => parsePersistedAuditEvent({ ...sanitized, nodeId: 'bad id' })).toThrow('Invalid nodeId format.');
    });

    test('accepts sensor logical series audit events with identifier/hash-only fields and rejects raw name/purpose', () => {
      const renameFields = {
        event: 'sensor_logical_series_renamed',
        outcome: 'success',
        actorUserId: 'owner-1',
        operationId: '11111111-1111-4111-8111-111111111111',
        seriesId: 'series-11111111-1111-4111-8111-111111111111'
      };
      const sanitizedRename = sanitizeAuditEvent(renameFields);
      expect(sanitizedRename).toMatchObject(renameFields);
      expect(parsePersistedAuditEvent(sanitizedRename)).toMatchObject(renameFields);

      const purposeFields = {
        ...renameFields,
        event: 'sensor_logical_series_purpose_updated',
        requestHash: 'b'.repeat(64)
      };
      expect(parsePersistedAuditEvent(sanitizeAuditEvent(purposeFields))).toMatchObject(purposeFields);

      // Raw name/purpose fields are rejected as noncanonical in persisted records
      expect(() => parsePersistedAuditEvent({ ...sanitizedRename, name: 'Basking Spot' })).toThrow('Unexpected field in persisted record: name.');
      expect(() => parsePersistedAuditEvent({ ...sanitizedRename, purpose: 'Basking temp' })).toThrow('Unexpected field in persisted record: purpose.');

      const importFields = {
        event: 'sensor_logical_series_imported',
        outcome: 'success',
        actorUserId: 'owner-1',
        documentSha256: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
      };
      const sanitizedImport = sanitizeAuditEvent(importFields);
      expect(sanitizedImport).toMatchObject(importFields);
      expect(parsePersistedAuditEvent(sanitizedImport)).toMatchObject(importFields);
    });
    test('returns exactly event, actorUserId, outcome, and timestamp for a minimal valid call', () => {
      const now = new Date('2024-02-03T04:05:06.000Z');
      const record = sanitizeAuditEvent({ event: RECOVERY_EVENT, outcome: RECOVERY_OUTCOMES.SUCCESS, now });
      expect(record).toEqual({
        event: RECOVERY_EVENT,
        actorUserId: null,
        outcome: RECOVERY_OUTCOMES.SUCCESS,
        timestamp: '2024-02-03T04:05:06.000Z'
      });
      expect(Object.keys(record).sort()).toEqual(['actorUserId', 'event', 'outcome', 'timestamp']);
    });

    test('accepts exact nonportable Owner authority audit metadata', () => {
      const record = sanitizeAuditEvent({ event: 'owner_authority_change', outcome: 'success',
        actorUserId: 'owner-1', targetUserId: 'keeper-1', eventId: '550e8400-e29b-41d4-a716-446655440000',
        fromRole: 'keeper', toRole: 'owner', authorityRevision: 4,
        now: '2026-08-15T00:00:00.000Z' });
      expect(parsePersistedAuditEvent(record)).toEqual(record);
      expect(() => sanitizeAuditEvent({ ...record, targetUserId: undefined })).toThrow('owner authority');
      expect(() => parsePersistedAuditEvent({ ...record, targetUserId: undefined })).toThrow('owner authority');
    });

    test('accepts pending Owner-to-Keeper authority evidence without labels or credentials', () => {
      const record = sanitizeAuditEvent({ event: 'owner_authority_change', outcome: 'pending',
        actorUserId: 'owner-1', targetUserId: 'owner-2', operationId: 'operation-1',
        eventId: '550e8400-e29b-41d4-a716-446655440001', fromRole: 'owner', toRole: 'keeper',
        authorityRevision: 5, now: '2026-08-15T00:00:00.000Z' });
      expect(parsePersistedAuditEvent(record)).toEqual(record);
      expect(record).not.toHaveProperty('actor_label'); expect(record).not.toHaveProperty('subject_label');
      expect(() => sanitizeAuditEvent({ ...record, now: record.timestamp, nodeId: 'node' })).toThrow('Unexpected Owner');
      expect(() => parsePersistedAuditEvent({ ...record, nodeId: 'node' })).toThrow('Unexpected Owner');
    });

    test('stringifies a non-null actorUserId', () => {
      const record = sanitizeAuditEvent({ event: RECOVERY_EVENT, actorUserId: 42, outcome: RECOVERY_OUTCOMES.SUCCESS });
      expect(record.actorUserId).toBe('42');
    });

    test('accepts a plain timestamp value (non-Date) and normalizes it to an ISO string', () => {
      const record = sanitizeAuditEvent({
        event: RECOVERY_EVENT,
        outcome: RECOVERY_OUTCOMES.SUCCESS,
        now: '2024-02-03T04:05:06.000Z'
      });
      expect(record.timestamp).toBe('2024-02-03T04:05:06.000Z');
    });

    test('defaults now to the current time when omitted', () => {
      const before = Date.now();
      const record = sanitizeAuditEvent({ event: RECOVERY_EVENT, outcome: RECOVERY_OUTCOMES.SUCCESS });
      const after = Date.now();
      const parsed = new Date(record.timestamp).getTime();
      expect(parsed).toBeGreaterThanOrEqual(before);
      expect(parsed).toBeLessThanOrEqual(after);
    });

    test('rejects a missing or blank event name', () => {
      expect(() => sanitizeAuditEvent({ outcome: RECOVERY_OUTCOMES.SUCCESS })).toThrow('Audit event name is required.');
      expect(() => sanitizeAuditEvent({ event: '   ', outcome: RECOVERY_OUTCOMES.SUCCESS })).toThrow('Audit event name is required.');
      expect(() => sanitizeAuditEvent({ event: 42, outcome: RECOVERY_OUTCOMES.SUCCESS })).toThrow('Audit event name is required.');
      expect(() => sanitizeAuditEvent()).toThrow('Audit event name is required.');
      expect(() => sanitizeAuditEvent(null)).toThrow('Audit event name is required.');
    });

    test('rejects an invalid event name', () => {
      expect(() => sanitizeAuditEvent({ event: 'invalid_event', outcome: RECOVERY_OUTCOMES.SUCCESS }))
        .toThrow(/Audit event must be one of/);
    });

    test('rejects an invalid role', () => {
      expect(() => sanitizeAuditEvent({ event: RECOVERY_EVENT, outcome: RECOVERY_OUTCOMES.SUCCESS, role: 'invalid_role' }))
        .toThrow('Invalid role in audit metadata.');
    });

    test('rejects an outcome outside the allow-listed vocabulary', () => {
      expect(() => sanitizeAuditEvent({ event: RECOVERY_EVENT, outcome: 'unexpected_outcome' }))
        .toThrow(/Audit outcome must be one of/);
      expect(() => sanitizeAuditEvent({ event: RECOVERY_EVENT })).toThrow(/Audit outcome must be one of/);
    });
  });

  describe('appendAuditEvent', () => {
    test('creates the auth directory and appends one sanitized JSON line, mode 0600', () => {
      const root = tempDir();
      const record = appendAuditEvent(root, { event: RECOVERY_EVENT, actorUserId: 'user-1', outcome: RECOVERY_OUTCOMES.SUCCESS });
      const filePath = auditLogPath(root);
      expect(fs.existsSync(filePath)).toBe(true);
      expect(fs.statSync(filePath).mode & 0o777).toBe(0o600);
      const lines = fs.readFileSync(filePath, 'utf8').trim().split('\n');
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0])).toEqual(record);
    });

    test('appends subsequent events instead of overwriting prior ones', () => {
      const root = tempDir();
      appendAuditEvent(root, { event: RECOVERY_EVENT, outcome: RECOVERY_OUTCOMES.RATE_LIMITED });
      appendAuditEvent(root, { event: RECOVERY_EVENT, actorUserId: 'user-2', outcome: RECOVERY_OUTCOMES.SUCCESS });
      const lines = fs.readFileSync(auditLogPath(root), 'utf8').trim().split('\n');
      expect(lines).toHaveLength(2);
      expect(JSON.parse(lines[0]).outcome).toBe(RECOVERY_OUTCOMES.RATE_LIMITED);
      expect(JSON.parse(lines[1]).outcome).toBe(RECOVERY_OUTCOMES.SUCCESS);
    });

    test('propagates sanitizeAuditEvent validation errors without writing a partial line', () => {
      const root = tempDir();
      expect(() => appendAuditEvent(root, { event: RECOVERY_EVENT, outcome: 'not-a-real-outcome' })).toThrow(/Audit outcome must be one of/);
      expect(fs.existsSync(auditLogPath(root))).toBe(false);
    });
  });

  describe('createAuthAuditRecorder', () => {
    test('returns a function bound to notesDir that appends sanitized events', () => {
      const root = tempDir();
      const recordAuditEvent = createAuthAuditRecorder(root);
      const record = recordAuditEvent({ event: RECOVERY_EVENT, actorUserId: 'user-9', outcome: RECOVERY_OUTCOMES.INVALID_PASSWORD });
      expect(record.actorUserId).toBe('user-9');
      const lines = fs.readFileSync(auditLogPath(root), 'utf8').trim().split('\n');
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0]).outcome).toBe(RECOVERY_OUTCOMES.INVALID_PASSWORD);
    });

    test('never writes a token, password, or free-text care content field', () => {
      const root = tempDir();
      const recordAuditEvent = createAuthAuditRecorder(root);
      recordAuditEvent({
        event: RECOVERY_EVENT,
        actorUserId: 'user-1',
        outcome: RECOVERY_OUTCOMES.SUCCESS,
        // Extra fields a careless call site might pass through must be dropped by the
        // allow-listed shape in sanitizeAuditEvent, not merely "not currently used".
        setupToken: 'super-secret-token',
        password: 'super-secret-password',
        residentNotes: 'private care content'
      });
      const raw = fs.readFileSync(auditLogPath(root), 'utf8');
      expect(raw).not.toContain('super-secret-token');
      expect(raw).not.toContain('super-secret-password');
      expect(raw).not.toContain('private care content');
      expect(Object.keys(JSON.parse(raw.trim()))).toEqual(['event', 'actorUserId', 'outcome', 'timestamp']);
    });
  });

  describe('retention and pruning', () => {
    test('prunes events older than 90 days', () => {
      const root = tempDir();
      const now = new Date('2026-07-17T12:00:00.000Z');

      // Write an old event directly to the file
      const oldRecord = {
        event: RECOVERY_EVENT,
        actorUserId: 'user-old',
        outcome: RECOVERY_OUTCOMES.SUCCESS,
        timestamp: new Date(now.getTime() - 91 * 24 * 60 * 60 * 1000).toISOString()
      };
      const filePath = auditLogPath(root);
      fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(filePath, JSON.stringify(oldRecord) + '\n', 'utf8');

      // Append a new event
      appendAuditEvent(root, {
        event: RECOVERY_EVENT,
        actorUserId: 'user-new',
        outcome: RECOVERY_OUTCOMES.SUCCESS,
        now
      });

      const records = readAuditLog(root);
      expect(records).toHaveLength(1);
      expect(records[0].actorUserId).toBe('user-new');
    });

    test('prunes oldest events when file size exceeds 10 MiB', () => {
      const root = tempDir();
      const now = new Date('2026-07-17T12:00:00.000Z');
      const filePath = auditLogPath(root);
      fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });

      // Write 100,000 small records directly to the file to exceed 10 MiB
      const records = [];
      for (let i = 0; i < 100000; i++) {
        records.push(JSON.stringify({
          event: RECOVERY_EVENT,
          actorUserId: `user-${i}`,
          outcome: RECOVERY_OUTCOMES.SUCCESS,
          timestamp: now.toISOString()
        }));
      }
      fs.writeFileSync(filePath, records.join('\n') + '\n', 'utf8');

      // Append a new event
      appendAuditEvent(root, {
        event: RECOVERY_EVENT,
        actorUserId: 'user-new',
        outcome: RECOVERY_OUTCOMES.SUCCESS,
        now
      });

      const readRecords = readAuditLog(root);
      expect(readRecords.length).toBeLessThan(100000);
      expect(readRecords[readRecords.length - 1].actorUserId).toBe('user-new');
    });

    test('handles read errors gracefully by bailing out to append-only and preserving existing content', () => {
      const root = tempDir();
      const filePath = auditLogPath(root);
      fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(filePath, 'existing_raw_line\n', 'utf8');

      const spy = jest.spyOn(fs, 'readFileSync').mockImplementationOnce(() => {
        throw new Error('read error');
      });

      appendAuditEvent(root, {
        event: RECOVERY_EVENT,
        outcome: RECOVERY_OUTCOMES.SUCCESS,
        actorUserId: 'user-1'
      });

      spy.mockRestore();

      // Read the file directly to verify both the existing line and the new record are present
      const content = fs.readFileSync(filePath, 'utf8');
      expect(content).toContain('existing_raw_line\n');
      expect(content).toContain('"event":"local_auth_recovery"');
    });

    test('concurrency/lock: throws AUDIT_LOCK_BUSY if lock cannot be acquired', () => {
      const root = tempDir();
      const lockPath = `${auditLogPath(root)}.lock`;
      fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
      fs.mkdirSync(lockPath, { mode: 0o700 }); // acquire lock manually

      expect(() => appendAuditEvent(root, {
        event: RECOVERY_EVENT,
        outcome: RECOVERY_OUTCOMES.SUCCESS
      })).toThrow('Audit log is locked by another process.');

      fs.rmdirSync(lockPath); // clean up
    });

    test('malformed-line preservation: bails out to append-only and preserves malformed lines', () => {
      const root = tempDir();
      const filePath = auditLogPath(root);
      fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(filePath, 'invalid_json_line\n', 'utf8');

      appendAuditEvent(root, {
        event: RECOVERY_EVENT,
        outcome: RECOVERY_OUTCOMES.SUCCESS,
        actorUserId: 'user-1'
      });

      const content = fs.readFileSync(filePath, 'utf8');
      expect(content).toContain('invalid_json_line\n');
      expect(content).toContain('"event":"local_auth_recovery"');
    });

    test('timestamp fidelity: preserves stored ISO timestamp exactly through append->read', () => {
      const root = tempDir();
      const specificTime = new Date('2025-05-05T05:05:05.000Z');

      appendAuditEvent(root, {
        event: RECOVERY_EVENT,
        outcome: RECOVERY_OUTCOMES.SUCCESS,
        now: specificTime
      });

      const records = readAuditLog(root);
      expect(records).toHaveLength(1);
      expect(records[0].timestamp).toBe('2025-05-05T05:05:05.000Z');
    });

    test('handles malformed records (null) in filter gracefully', () => {
      const root = tempDir();
      const filePath = auditLogPath(root);
      fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(filePath, 'null\n', 'utf8');

      expect(() => appendAuditEvent(root, {
        event: RECOVERY_EVENT,
        outcome: RECOVERY_OUTCOMES.SUCCESS
      })).not.toThrow();
    });

    test('additional validation coverage', () => {
      // 1. validateActorUserId invalid format
      expect(() => sanitizeAuditEvent({ event: RECOVERY_EVENT, outcome: RECOVERY_OUTCOMES.SUCCESS, actorUserId: 'invalid@user' }))
        .toThrow('Invalid actorUserId format.');
      expect(() => sanitizeAuditEvent({ event: RECOVERY_EVENT, outcome: RECOVERY_OUTCOMES.SUCCESS, actorUserId: '' }))
        .toThrow('Invalid actorUserId format.');

      // 2. validateInvitationId invalid format
      expect(() => sanitizeAuditEvent({ event: 'invitation_issue', outcome: 'success', actorUserId: 'user-1', invitationId: 'not-a-uuid', role: 'keeper' }))
        .toThrow('Invalid invitationId format.');

      // 3. validateEventSpecificFields for local_auth_recovery with invitationId or role
      expect(() => sanitizeAuditEvent({ event: RECOVERY_EVENT, outcome: RECOVERY_OUTCOMES.SUCCESS, invitationId: '00000000-0000-0000-0000-000000000000' }))
        .toThrow('invitationId is forbidden for local_auth_recovery.');
      expect(() => sanitizeAuditEvent({ event: RECOVERY_EVENT, outcome: RECOVERY_OUTCOMES.SUCCESS, role: 'keeper' }))
        .toThrow('role is forbidden for local_auth_recovery.');

      // 4. validateEventSpecificFields for invitation events
      expect(() => sanitizeAuditEvent({ event: 'invitation_issue', outcome: 'success', actorUserId: 'user-1', role: 'keeper' }))
        .toThrow('invitationId is required for invitation events.');
      expect(() => sanitizeAuditEvent({ event: 'invitation_issue', outcome: 'success', actorUserId: 'user-1', invitationId: '00000000-0000-0000-0000-000000000000' }))
        .toThrow('role is required for invitation events.');
      expect(() => sanitizeAuditEvent({ event: 'invitation_issue', outcome: 'success', actorUserId: 'user-1', invitationId: '00000000-0000-0000-0000-000000000000', role: 'owner' }))
        .toThrow('Invalid role in audit metadata.');
      expect(() => sanitizeAuditEvent({ event: 'invitation_accept', outcome: 'success', actorUserId: 'user-1', invitationId: '00000000-0000-0000-0000-000000000000', role: 'keeper' }))
        .toThrow('actorUserId is forbidden for invitation_accept.');
      expect(() => sanitizeAuditEvent({ event: 'invitation_issue', outcome: 'success', invitationId: '00000000-0000-0000-0000-000000000000', role: 'keeper' }))
        .toThrow('actorUserId is required for invitation events.');

      // 5. local_auth_passkey_signin validation
      const signinSuccess = sanitizeAuditEvent({ event: 'local_auth_passkey_signin', outcome: 'success', actorUserId: 'owner-1' });
      expect(signinSuccess.actorUserId).toBe('owner-1');
      expect(signinSuccess.outcome).toBe('success');

      const signinFailure = sanitizeAuditEvent({ event: 'local_auth_passkey_signin', outcome: 'failure' });
      expect(signinFailure.actorUserId).toBeNull();
      expect(signinFailure.outcome).toBe('failure');

      expect(() => sanitizeAuditEvent({ event: 'local_auth_passkey_signin', outcome: 'success', invitationId: '00000000-0000-0000-0000-000000000000' }))
        .toThrow('invitationId is forbidden for local_auth_passkey_signin.');
      expect(() => sanitizeAuditEvent({ event: 'local_auth_passkey_signin', outcome: 'success', role: 'keeper' }))
        .toThrow('role is forbidden for local_auth_passkey_signin.');
    });

    test('rejects a malformed eventId', () => {
      expect(() => sanitizeAuditEvent({ event: 'invitation_issue', outcome: 'success', actorUserId: 'owner-1', invitationId: '00000000-0000-0000-0000-000000000000', role: 'keeper', eventId: 'not-a-uuid' }))
        .toThrow('Invalid eventId format.');
    });

  });
});
