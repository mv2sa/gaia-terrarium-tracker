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


  describe('retention and recovery behaviors', () => {
    test('appendAuditEvent lock retry and tmp file cleanup', () => {
      const root = tempDir();
      const lockPath = `${auditLogPath(root)}.lock`;
      fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });

      // Mock fs.mkdirSync to fail once with EEXIST, then succeed
      let count = 0;
      const originalMkdirSync = fs.mkdirSync;
      const spy = jest.spyOn(fs, 'mkdirSync').mockImplementation((p, options) => {
        if (p === lockPath && count === 0) {
          count++;
          const err = new Error('EEXIST');
          err.code = 'EEXIST';
          throw err;
        }
        return originalMkdirSync(p, options);
      });

      appendAuditEvent(root, {
        event: RECOVERY_EVENT,
        outcome: RECOVERY_OUTCOMES.SUCCESS
      });

      expect(count).toBe(1);
      spy.mockRestore();

      // Mock fs.renameSync to throw an error to test tmp file cleanup
      const renameSpy = jest.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
        throw new Error('rename failed');
      });
      // We also need to spy on fs.unlinkSync to verify it is called
      const unlinkSpy = jest.spyOn(fs, 'unlinkSync');

      expect(() => appendAuditEvent(root, {
        event: RECOVERY_EVENT,
        outcome: RECOVERY_OUTCOMES.SUCCESS
      })).toThrow('rename failed');

      expect(unlinkSpy).toHaveBeenCalled();
      renameSpy.mockRestore();
      unlinkSpy.mockRestore();
    });

    test('appendAuditEvent JSON parse failure bails out to append-only', () => {
      const root = tempDir();
      const filePath = auditLogPath(root);
      fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(filePath, '{\n', 'utf8'); // invalid JSON line

      appendAuditEvent(root, {
        event: RECOVERY_EVENT,
        outcome: RECOVERY_OUTCOMES.SUCCESS,
        actorUserId: 'user-1'
      });

      const content = fs.readFileSync(filePath, 'utf8');
      expect(content).toContain('{\n');
      expect(content).toContain('"event":"local_auth_recovery"');
    });

    test('readAuditLog ignores unparseable lines', () => {
      const root = tempDir();
      const filePath = auditLogPath(root);
      fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(filePath, 'invalid_json\n', 'utf8');

      const records = readAuditLog(root);
      expect(records).toEqual([]);
    });

    test('readAuditLog when file does not exist', () => {
      const root = tempDir();
      const records = readAuditLog(root);
      expect(records).toEqual([]);
    });

    test('sanitizeAuditEvent with invitation event', () => {
      const record = sanitizeAuditEvent({
        event: 'invitation_issue',
        outcome: 'success',
        actorUserId: 'user-1',
        invitationId: '00000000-0000-0000-0000-000000000000',
        role: 'keeper'
      });
      expect(record.invitationId).toBe('00000000-0000-0000-0000-000000000000');
      expect(record.role).toBe('keeper');

      // Cover invitation_accept with null actorUserId
      const recordAccept = sanitizeAuditEvent({
        event: 'invitation_accept',
        outcome: 'success',
        actorUserId: null,
        invitationId: '00000000-0000-0000-0000-000000000000',
        role: 'keeper'
      });
      expect(recordAccept.actorUserId).toBeNull();
    });

    test('appendAuditEvent lock retry with stale lock', () => {
      const root = tempDir();
      const lockPath = `${auditLogPath(root)}.lock`;
      fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
      fs.mkdirSync(lockPath, { mode: 0o700 });

      // Mock fs.statSync to return a stale mtimeMs
      const originalStatSync = fs.statSync;
      const statSpy = jest.spyOn(fs, 'statSync').mockImplementation((p) => {
        if (p === lockPath) {
          return { mtimeMs: Date.now() - 200000 };
        }
        return originalStatSync(p);
      });

      appendAuditEvent(root, {
        event: RECOVERY_EVENT,
        outcome: RECOVERY_OUTCOMES.SUCCESS
      });

      expect(fs.existsSync(lockPath)).toBe(false);
      statSpy.mockRestore();
    });

    test('parsePersistedAuditEvent validation', () => {
      expect(() => parsePersistedAuditEvent(null)).toThrow('Invalid record format.');
      expect(() => parsePersistedAuditEvent('not-an-object')).toThrow('Invalid record format.');
      expect(() => parsePersistedAuditEvent({ event: 'invalid_event', outcome: 'success', timestamp: '2025-05-05T05:05:05.000Z' }))
        .toThrow('Invalid event in persisted record.');
      expect(() => parsePersistedAuditEvent({ event: RECOVERY_EVENT, outcome: 'invalid_outcome', timestamp: '2025-05-05T05:05:05.000Z' }))
        .toThrow('Invalid outcome in persisted record.');
      expect(() => parsePersistedAuditEvent({ event: RECOVERY_EVENT, outcome: 'success', timestamp: 'invalid_date' }))
        .toThrow('Invalid timestamp in persisted record.');
      expect(() => parsePersistedAuditEvent({ event: RECOVERY_EVENT, outcome: 'success', timestamp: 12345 }))
        .toThrow('Invalid timestamp in persisted record.');
      expect(() => parsePersistedAuditEvent({ event: RECOVERY_EVENT, outcome: 'success', timestamp: '2025-05-05T05:05:05.000Z', role: 'invalid_role' }))
        .toThrow('Invalid role in audit metadata.');

      // Valid persisted record with invitationId and role
      const parsed = parsePersistedAuditEvent({
        event: 'invitation_issue',
        outcome: 'success',
        actorUserId: 'user-1',
        invitationId: '00000000-0000-0000-0000-000000000000',
        role: 'keeper',
        timestamp: '2025-05-05T05:05:05.000Z'
      });
      expect(parsed.invitationId).toBe('00000000-0000-0000-0000-000000000000');
      expect(parsed.role).toBe('keeper');
    });

    test('appendAuditEvent throws other mkdirSync errors', () => {
      const root = tempDir();
      const spy = jest.spyOn(fs, 'mkdirSync').mockImplementationOnce(() => {
        const err = new Error('EACCES');
        err.code = 'EACCES';
        throw err;
      });
      expect(() => appendAuditEvent(root, {
        event: RECOVERY_EVENT,
        outcome: RECOVERY_OUTCOMES.SUCCESS
      })).toThrow('EACCES');
      spy.mockRestore();
    });

    test('appendAuditEvent throws other statSync errors during lock acquisition', () => {
      const root = tempDir();
      const lockPath = `${auditLogPath(root)}.lock`;
      fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
      fs.mkdirSync(lockPath, { mode: 0o700 });

      const spy = jest.spyOn(fs, 'statSync').mockImplementationOnce(() => {
        const err = new Error('EACCES');
        err.code = 'EACCES';
        throw err;
      });

      expect(() => appendAuditEvent(root, {
        event: RECOVERY_EVENT,
        outcome: RECOVERY_OUTCOMES.SUCCESS
      })).toThrow('EACCES');

      spy.mockRestore();
      fs.rmdirSync(lockPath);
    });

    test('appendAuditEvent throws other mkdirSync errors inside lock loop', () => {
      const root = tempDir();
      const lockPath = `${auditLogPath(root)}.lock`;
      fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });

      const originalMkdirSync = fs.mkdirSync;
      const spy = jest.spyOn(fs, 'mkdirSync').mockImplementation((p, options) => {
        if (p === lockPath) {
          const err = new Error('EACCES');
          err.code = 'EACCES';
          throw err;
        }
        return originalMkdirSync(p, options);
      });

      expect(() => appendAuditEvent(root, {
        event: RECOVERY_EVENT,
        outcome: RECOVERY_OUTCOMES.SUCCESS
      })).toThrow('EACCES');

      spy.mockRestore();
    });

    test('NODE_ENV branches coverage', () => {
      const originalEnv = process.env.NODE_ENV;
      delete process.env.NODE_ENV;
      jest.resetModules();
      const auditModule = require('../lib/auth-audit');
      // restore env
      process.env.NODE_ENV = originalEnv;
      jest.resetModules();
    });
  });

  describe('A2-10 round-2 behaviors', () => {
    const EVENT_ID = '11111111-2222-3333-4444-555555555555';
    const INV_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

    function invitationEvent(overrides = {}) {
      return {
        event: 'invitation_issue',
        actorUserId: 'owner-1',
        outcome: 'success',
        invitationId: INV_ID,
        role: 'keeper',
        eventId: EVENT_ID,
        ...overrides
      };
    }

    test('idempotent add: re-appending the same eventId does not create a duplicate', () => {
      const root = tempDir();
      appendAuditEvent(root, invitationEvent());
      appendAuditEvent(root, invitationEvent()); // retry (append succeeded but outbox row not deleted)

      const records = readAuditLog(root);
      expect(records).toHaveLength(1);
      expect(records[0].eventId).toBe(EVENT_ID);
    });

    test('compaction dedupes pre-existing duplicate eventIds, keeping the earliest', () => {
      const root = tempDir();
      const filePath = auditLogPath(root);
      fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      const dup = JSON.stringify(invitationEvent({ now: undefined, timestamp: '2026-01-01T00:00:00.000Z' }));
      // Two identical-eventId canonical lines written directly.
      const line = JSON.stringify({ event: 'invitation_issue', actorUserId: 'owner-1', outcome: 'success', invitationId: INV_ID, role: 'keeper', eventId: EVENT_ID, timestamp: '2026-01-01T00:00:00.000Z' });
      fs.writeFileSync(filePath, `${line}\n${line}\n`, 'utf8');
      void dup;

      // Append an unrelated recovery event to trigger a clean-read compaction.
      appendAuditEvent(root, { event: RECOVERY_EVENT, outcome: RECOVERY_OUTCOMES.SUCCESS, now: new Date('2026-01-02T00:00:00.000Z') });

      const records = readAuditLog(root);
      expect(records.filter(r => r.eventId === EVENT_ID)).toHaveLength(1);
      expect(records).toHaveLength(2);
    });

    test('append-only fallback inserts a separator when existing content lacks a trailing newline', () => {
      const root = tempDir();
      const filePath = auditLogPath(root);
      fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      // Malformed AND no trailing newline.
      fs.writeFileSync(filePath, 'partial_no_newline', 'utf8');

      appendAuditEvent(root, { event: RECOVERY_EVENT, outcome: RECOVERY_OUTCOMES.SUCCESS, actorUserId: 'user-1' });

      const content = fs.readFileSync(filePath, 'utf8');
      const lines = content.split('\n').filter(Boolean);
      expect(lines[0]).toBe('partial_no_newline');
      expect(JSON.parse(lines[1])).toMatchObject({ event: 'local_auth_recovery', outcome: 'success' });
    });

    test('append-only fallback stays idempotent: a retry with an already-persisted eventId adds no duplicate even when compaction is unsafe', () => {
      const root = tempDir();
      const filePath = auditLogPath(root);
      fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      // A malformed line FIRST, then a valid canonical line carrying eventId E. The malformed
      // prefix forces the append-only fallback AND proves the scanner keeps going past it.
      const valid = JSON.stringify({ event: 'invitation_issue', actorUserId: 'owner-1', outcome: 'success', invitationId: INV_ID, role: 'keeper', eventId: EVENT_ID, timestamp: '2026-01-01T00:00:00.000Z' });
      fs.writeFileSync(filePath, `malformed_line\n${valid}\n`, 'utf8');
      const before = fs.readFileSync(filePath, 'utf8');

      // Retry the same eventId: must be a no-op (idempotent), leaving bytes untouched.
      appendAuditEvent(root, invitationEvent());
      expect(fs.readFileSync(filePath, 'utf8')).toBe(before);

      // A different eventId under the same unsafe condition still appends (preserving bytes).
      appendAuditEvent(root, invitationEvent({ eventId: '99999999-8888-7777-6666-555555555555', invitationId: '11111111-1111-1111-1111-111111111111' }));
      const after = fs.readFileSync(filePath, 'utf8');
      expect(after.startsWith(before)).toBe(true);
      expect(after).toContain('99999999-8888-7777-6666-555555555555');
    });

    test('append-only fallback with an unreadable file and an eventId cannot dedupe, so it appends defensively', () => {
      const root = tempDir();
      const filePath = auditLogPath(root);
      fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(filePath, `${JSON.stringify({ event: RECOVERY_EVENT, actorUserId: 'seed', outcome: 'success', timestamp: '2026-01-01T00:00:00.000Z' })}\n`, 'utf8');

      const spy = jest.spyOn(fs, 'readFileSync').mockImplementationOnce(() => { throw new Error('read error'); });
      appendAuditEvent(root, invitationEvent());
      spy.mockRestore();

      const content = fs.readFileSync(filePath, 'utf8');
      expect(content).toContain('"seed"'); // existing bytes preserved
      expect(content).toContain(EVENT_ID); // new event appended (no dedupe possible)
    });

    test('strict field matrix: a noncanonical record is preserved verbatim, never rewritten', () => {
      const root = tempDir();
      const filePath = auditLogPath(root);
      fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      const noncanonical = JSON.stringify({ event: RECOVERY_EVENT, actorUserId: 'user-x', outcome: 'success', timestamp: '2026-01-01T00:00:00.000Z', legacyField: 'keep-me' });
      fs.writeFileSync(filePath, `${noncanonical}\n`, 'utf8');

      appendAuditEvent(root, { event: RECOVERY_EVENT, outcome: RECOVERY_OUTCOMES.SUCCESS, actorUserId: 'user-1' });

      const content = fs.readFileSync(filePath, 'utf8');
      // The unknown field survives (append-only, not destructive compaction).
      expect(content).toContain('"legacyField":"keep-me"');
      // readAuditLog skips the noncanonical line for display but never mutates the file.
      const records = readAuditLog(root);
      expect(records).toHaveLength(1);
      expect(records[0].actorUserId).toBe('user-1');
    });

    test('90-day retention boundary: a record exactly at the cutoff is kept; one millisecond older is dropped', () => {
      const now = new Date('2026-07-17T12:00:00.000Z');
      const cutoffMs = now.getTime() - 90 * 24 * 60 * 60 * 1000;

      const atBoundary = tempDir();
      let filePath = auditLogPath(atBoundary);
      fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(filePath, JSON.stringify({ event: RECOVERY_EVENT, actorUserId: 'edge', outcome: 'success', timestamp: new Date(cutoffMs).toISOString() }) + '\n', 'utf8');
      appendAuditEvent(atBoundary, { event: RECOVERY_EVENT, actorUserId: 'new', outcome: 'success', now });
      expect(readAuditLog(atBoundary).map(r => r.actorUserId)).toEqual(['edge', 'new']);

      const justBeyond = tempDir();
      filePath = auditLogPath(justBeyond);
      fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(filePath, JSON.stringify({ event: RECOVERY_EVENT, actorUserId: 'edge', outcome: 'success', timestamp: new Date(cutoffMs - 1).toISOString() }) + '\n', 'utf8');
      appendAuditEvent(justBeyond, { event: RECOVERY_EVENT, actorUserId: 'new', outcome: 'success', now });
      expect(readAuditLog(justBeyond).map(r => r.actorUserId)).toEqual(['new']);
    });

    test('10-MiB cap drops the single oldest record and keeps the newest', () => {
      const root = tempDir();
      const now = new Date('2026-07-17T12:00:00.000Z');
      const filePath = auditLogPath(root);
      fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });

      // Build a file just under 10 MiB from canonical recovery records, oldest first.
      const MAX = 10 * 1024 * 1024;
      const lines = [];
      let bytes = 0;
      let i = 0;
      for (;;) {
        const line = JSON.stringify({ event: RECOVERY_EVENT, actorUserId: `u${i}`, outcome: 'success', timestamp: now.toISOString() }) + '\n';
        const size = Buffer.byteLength(line, 'utf8');
        if (bytes + size > MAX) break;
        lines.push(line);
        bytes += size;
        i++;
      }
      fs.writeFileSync(filePath, lines.join(''), 'utf8');
      const oldest = 'u0';

      appendAuditEvent(root, { event: RECOVERY_EVENT, actorUserId: 'newest', outcome: 'success', now });

      const records = readAuditLog(root);
      const actors = records.map(r => r.actorUserId);
      expect(actors[actors.length - 1]).toBe('newest');
      expect(actors).not.toContain(oldest); // the single oldest was evicted to stay under the cap
      expect(records.length).toBe(lines.length); // exactly one old record dropped for the new one
    });
  });
});
