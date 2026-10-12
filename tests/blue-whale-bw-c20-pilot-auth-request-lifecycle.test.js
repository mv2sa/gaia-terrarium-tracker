'use strict';

// BW-C20:F bounded public auth REQUEST-LIFECYCLE unit (TEST-ONLY).
//
// Covers the request lifecycle of the public native auth runtime on a genuine v6 source:
// terminal-denial replay, concurrent-request isolation, close/drain semantics, a native
// pre-reservation 503 seam, the explicitly-refused login workflow and the privacy scanner's
// nested JSON/base64 buffer handling. It asserts BOUNDED REQUEST BEHAVIOR only, not full-F or
// production trust.
//
// Reuses the terminal tests/helpers/bw-auth-live-fixture.js READ-ONLY. No production, tool,
// helper, invariant or admission file is modified, and no AUTH DB/state is mutated to fake a
// pending operation.

const fs = require('fs');
const path = require('path');
const os = require('os');
const Database = require('better-sqlite3');

const { scanCanariesInPayloads } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-auth-custody');
const { loadState } = require('../lib/local-auth-store');
const {
  createPilotAuthFixture,
  fileIdentity,
  readAuthorityMeta
} = require('./helpers/bw-auth-live-fixture');

const TERRARIUM_ID = 'forest-1';

const ACTOR = { id: '00000000-0000-4000-8000-0000000000d1', username: 'lifecycleActor', password: 'lifecycle-actor-pass-1', role: 'owner' };
const TARGET_B = { id: '00000000-0000-4000-8000-0000000000d2', username: 'lifecycleTargetB', password: 'lifecycle-target-b-1', role: 'owner' };
const TARGET_C = { id: '00000000-0000-4000-8000-0000000000d3', username: 'lifecycleTargetC', password: 'lifecycle-target-c-1', role: 'owner' };

function readAllAuthorityMeta(authorityRoot) {
  const db = new Database(path.join(authorityRoot, 'authority.db'), { readonly: true, fileMustExist: true });
  try {
    const rows = db.prepare('SELECT key, value FROM authority_meta ORDER BY key').all();
    return Object.fromEntries(rows.map(row => [row.key, row.value]));
  } finally { db.close(); }
}

function readAuthorityHead(authorityRoot) {
  const db = new Database(path.join(authorityRoot, 'authority.db'), { readonly: true, fileMustExist: true });
  try {
    return db.prepare('SELECT head_sha256, ordinal, cut_sha256, signed_head_json FROM authority_head WHERE id=1').get() || null;
  } finally { db.close(); }
}

function reservationsPath(roots) {
  return path.join(roots.N, 'keeper-continuity', 'reservations.json');
}

function readReservations(roots) {
  const file = reservationsPath(roots);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).reservations : [];
}

function readCompletions(authorityRoot) {
  const value = readAuthorityMeta(authorityRoot, ['auth-outbox-completions-v1'])['auth-outbox-completions-v1'];
  return value ? JSON.parse(value) : [];
}

function readPending(authorityRoot) {
  const value = readAuthorityMeta(authorityRoot, ['auth-outbox-pending-v1'])['auth-outbox-pending-v1'];
  return value ? JSON.parse(value) : null;
}

// Read-only lifecycle snapshot: source bytes/inode, audit log, publication cursor, protected
// authority meta (including the current allocation) and the signed head.
function authSnapshot(fix) {
  return {
    authSource: fileIdentity(fix.authFilePath),
    auditLog: fileIdentity(path.join(fix.authDir, 'auth', 'recovery-audit.log')),
    pubLog: fileIdentity(path.join(fix.filesRoot, 'pilot-journal', 'publications', 'publications.jsonl')),
    pubTip: fileIdentity(path.join(fix.filesRoot, 'pilot-journal', 'publications', 'publication-tip.json')),
    meta: readAllAuthorityMeta(fix.authorityRoot),
    head: readAuthorityHead(fix.authorityRoot)
  };
}

describe('BW-C20:F bounded native auth request lifecycle', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-auth-request-lifecycle-'));
    fs.chmodSync(tmpDir, 0o700);
  });

  afterEach(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
    }
  });

  test('1. final-owner denial is settled and an exact same-ID/revision/fingerprint request returns the SAME 403 with no source/meta/audit/cursor updates', async () => {
    const fix = await createPilotAuthFixture({
      tmpDir,
      subName: 'req-final-owner',
      terrariumId: TERRARIUM_ID,
      users: [ACTOR],
      sessionId: 'session-sole',
      sessionUserId: ACTOR.id
    });
    const authService = fix.createAuthService();
    try {
      await authService.ready();

      const operationId = '00000000-0000-4000-8000-0000000000d0';
      const request = {
        actorLabel: 'Sole Owner',
        actorPassword: ACTOR.password,
        actorUserId: ACTOR.id,
        authorityRevision: 1,
        operationId,
        sessionId: 'session-sole',
        subjectLabel: 'Sole Owner',
        targetUserId: ACTOR.id
      };

      const first = await authService.demoteOwner(request);
      expect(first.status).toBe(403);
      expect(first.code).toBe('FINAL_OWNER_REQUIRED');

      // Native denial is recorded with its audit fully acknowledged.
      const after = loadState(fix.authFilePath);
      const op = after.operations.find(item => item.operation_id === operationId);
      expect(op).toBeDefined();
      expect(op.phase).toBe('denied');
      expect(op.audit_published_event_ids.slice().sort()).toEqual(op.audit_events.map(event => event.eventId).sort());

      // Protected denied completion is retained for the operation.
      const completion = readCompletions(fix.authorityRoot).find(item => item.operationId === operationId);
      expect(completion).toBeDefined();
      expect(completion.denied).toBe(true);
      expect(completion.result.code).toBe('FINAL_OWNER_REQUIRED');
      expect(readPending(fix.authorityRoot)).toBeNull();

      const before = authSnapshot(fix);

      // Exact same ID/revision/fingerprint request returns the SAME 403 without touching the source.
      const second = await authService.demoteOwner({ ...request });
      expect(second).toEqual(first);
      expect(authSnapshot(fix)).toEqual(before);

      // Changed same-ID request conflicts without effects.
      await expect(authService.demoteOwner({ ...request, actorLabel: 'Changed Actor' }))
        .rejects.toMatchObject({ code: 'AUTH_REQUEST_CONFLICT' });
      expect(authSnapshot(fix)).toEqual(before);
    } finally {
      try { await authService.close(); } catch (_) { /* already closed */ }
      fix.cleanup();
    }
  });

  test('2. concurrent distinct requests from one live actor do not cross-bind; the stale-revision second request is denied and leaves no pending/ticket', async () => {
    const actor = { ...ACTOR };
    const b = { ...TARGET_B };
    const c = { ...TARGET_C };
    const fix = await createPilotAuthFixture({
      tmpDir,
      subName: 'req-concurrent',
      terrariumId: TERRARIUM_ID,
      users: [actor, b, c],
      sessionId: 'session-conc',
      sessionUserId: actor.id
    });
    const authService = fix.createAuthService();
    try {
      await authService.ready();

      const opB = '00000000-0000-4000-8000-0000000000e1';
      const opC = '00000000-0000-4000-8000-0000000000e2';
      const base = {
        actorLabel: 'Conc Actor',
        actorPassword: actor.password,
        actorUserId: actor.id,
        authorityRevision: 1,
        sessionId: 'session-conc',
        subjectLabel: 'Conc Subject'
      };

      // Both admitted from the same live actor with the SAME captured revision 1.
      const [rB, rC] = await Promise.all([
        authService.demoteOwner({ ...base, operationId: opB, targetUserId: b.id }),
        authService.demoteOwner({ ...base, operationId: opC, targetUserId: c.id })
      ]);

      expect(rB.status).toBe(200);
      expect(rB.phase).toBe('complete');
      expect(rC.status).toBe(403);
      expect(rC.code).toBe('OWNER_MUTATION_DENIED');

      const after = loadState(fix.authFilePath);
      expect(after.authorityRevision).toBe(2);
      expect(after.users.find(user => user.id === b.id).role).toBe('keeper');
      expect(after.users.find(user => user.id === c.id).role).toBe('owner');
      expect(after.continuityOutbox).toHaveLength(0);

      // Exactly one native operation (the completed first) with a settled audit.
      const firstOp = after.operations.find(item => item.operation_id === opB);
      expect(firstOp).toBeDefined();
      expect(firstOp.phase).toBe('complete');
      expect(firstOp.audit_published_event_ids.slice().sort()).toEqual(firstOp.audit_events.map(event => event.eventId).sort());
      expect(after.operations.some(item => item.operation_id === opC)).toBe(false);

      // Exactly one continuity event, mapping the completed first request.
      const events = JSON.parse(fs.readFileSync(path.join(fix.fileFixture.roots.N, 'keeper-continuity', 'events.json'))).events;
      expect(events.filter(event => event.transition === 'owner_demoted')).toHaveLength(1);
      expect(events.filter(event => event.subject_label === 'Conc Subject')).toHaveLength(1);

      // No reservation/ticket retained and no pending ownership left behind.
      expect(readReservations(fix.fileFixture.roots)).toEqual([]);
      expect(readPending(fix.authorityRoot)).toBeNull();

      const completions = readCompletions(fix.authorityRoot);
      expect(completions.find(item => item.operationId === opB && !item.denied)).toBeDefined();
      const deniedC = completions.find(item => item.operationId === opC);
      expect(deniedC).toBeDefined();
      expect(deniedC.denied).toBe(true);
      expect(deniedC.result.code).toBe('OWNER_MUTATION_DENIED');
    } finally {
      try { await authService.close(); } catch (_) { /* already closed */ }
      fix.cleanup();
    }
  });

  test('3. close drains admitted work, then refuses new requests with REFUSED_AUTH_CLOSED and no mutation', async () => {
    const actor = { ...ACTOR };
    const b = { ...TARGET_B };
    const fix = await createPilotAuthFixture({
      tmpDir,
      subName: 'req-close-drain',
      terrariumId: TERRARIUM_ID,
      users: [actor, b],
      sessionId: 'session-close',
      sessionUserId: actor.id
    });
    const authService = fix.createAuthService();
    try {
      await authService.ready();

      const request = {
        actorLabel: 'Close Actor',
        actorPassword: actor.password,
        actorUserId: actor.id,
        authorityRevision: 1,
        operationId: '00000000-0000-4000-8000-0000000000f1',
        sessionId: 'session-close',
        subjectLabel: 'Close Subject',
        targetUserId: b.id
      };

      // Admit the request, then close immediately: the admitted work must drain first.
      const admitted = authService.demoteOwner(request);
      const closing = authService.close();
      const [result] = await Promise.all([admitted, closing]);

      expect(result.status).toBe(200);
      expect(result.phase).toBe('complete');
      expect(loadState(fix.authFilePath).users.find(user => user.id === b.id).role).toBe('keeper');

      // After close, a new request refuses with the exact code and mutates nothing.
      const before = authSnapshot(fix);
      await expect(authService.demoteOwner({ ...request, operationId: '00000000-0000-4000-8000-0000000000f2' }))
        .rejects.toMatchObject({ code: 'REFUSED_AUTH_CLOSED' });
      expect(authSnapshot(fix)).toEqual(before);
    } finally {
      try { await authService.close(); } catch (_) { /* already closed */ }
      fix.cleanup();
    }
  });

  test('4. a native pre-reservation 503 does not strand the protected request and a later legitimate request completes', async () => {
    const actor = { ...ACTOR };
    const b = { ...TARGET_B };
    const fix = await createPilotAuthFixture({
      tmpDir,
      subName: 'req-native-503',
      terrariumId: TERRARIUM_ID,
      users: [actor, b],
      sessionId: 'session-503',
      sessionUserId: actor.id
    });

    // One-shot deterministic native fault injected BEFORE the real credential-cleanup readiness
    // probe; the native coordinator catches it and returns its OWN 503 disposition.
    let armed = true;
    const crashInjector = point => {
      if (point === 'auth-cleanup-ready' && armed) {
        armed = false;
        throw new Error('INJECTED_CLEANUP_READY');
      }
    };
    const authService = fix.createAuthService({ crashInjector });
    try {
      await authService.ready();

      const base = {
        actorLabel: '503 Actor',
        actorPassword: actor.password,
        actorUserId: actor.id,
        authorityRevision: 1,
        sessionId: 'session-503',
        subjectLabel: '503 Subject',
        targetUserId: b.id
      };

      const first = await authService.demoteOwner({ ...base, operationId: '00000000-0000-4000-8000-0000000000a1' });
      expect(first.status).toBe(503);
      expect(first.code).toBe('OWNER_CREDENTIAL_CLEANUP_UNAVAILABLE');

      // Nothing was reserved or written natively; the source revision is unchanged.
      const afterFirst = loadState(fix.authFilePath);
      expect(afterFirst.authorityRevision).toBe(1);
      expect(afterFirst.users.find(user => user.id === b.id).role).toBe('owner');
      expect(afterFirst.operations).toEqual([]);
      expect(afterFirst.continuityOutbox).toHaveLength(0);
      expect(readPending(fix.authorityRoot)).toBeNull();
      expect(readReservations(fix.fileFixture.roots)).toEqual([]);
      const denied = readCompletions(fix.authorityRoot).find(item => item.operationId === '00000000-0000-4000-8000-0000000000a1');
      expect(denied).toBeDefined();
      expect(denied.denied).toBe(true);
      expect(denied.result.code).toBe('OWNER_CREDENTIAL_CLEANUP_UNAVAILABLE');

      // A subsequent legitimate request passes the real native absent-DB readiness branch.
      const second = await authService.demoteOwner({ ...base, operationId: '00000000-0000-4000-8000-0000000000a2' });
      expect(second.status).toBe(200);
      expect(second.phase).toBe('complete');
      expect(loadState(fix.authFilePath).users.find(user => user.id === b.id).role).toBe('keeper');
    } finally {
      try { await authService.close(); } catch (_) { /* already closed */ }
      fix.cleanup();
    }
  });

  test('5. the login workflow is explicitly refused with no source/meta/audit effects', async () => {
    const fix = await createPilotAuthFixture({
      tmpDir,
      subName: 'req-login-refusal',
      terrariumId: TERRARIUM_ID,
      users: [{ ...ACTOR }, { ...TARGET_B }],
      sessionId: 'session-login',
      sessionUserId: ACTOR.id
    });
    const authService = fix.createAuthService();
    try {
      await authService.ready();
      const before = authSnapshot(fix);
      await expect(authService.login()).rejects.toMatchObject({ code: 'REFUSED_AUTH_LOGIN_WORKFLOW' });
      expect(authSnapshot(fix)).toEqual(before);
    } finally {
      try { await authService.close(); } catch (_) { /* already closed */ }
      fix.cleanup();
    }
  });

  describe('6. privacy scanner decodes nested JSON/base64 payload bytes', () => {
    test('a full JSON buffer carrying a base64-encoded canary field is rejected', () => {
      const canary = 'json-buffer-canary-9c3f';
      const buffer = Buffer.from(JSON.stringify({
        role: 'authority_fragment',
        payload: { encoded: Buffer.from(canary, 'utf8').toString('base64') }
      }), 'utf8');
      expect(() => scanCanariesInPayloads(buffer, [canary])).toThrow(/Canary|Privacy violation/i);
    });

    test('a full JSON buffer carrying the canary as an object key is rejected', () => {
      const canary = 'json-key-canary-77aa';
      const buffer = Buffer.from(JSON.stringify({ [canary]: 'value' }), 'utf8');
      expect(() => scanCanariesInPayloads(buffer, [canary])).toThrow(/Canary|Privacy violation/i);
    });

    test('a benign JSON buffer passes', () => {
      const canary = 'json-buffer-canary-9c3f';
      const buffer = Buffer.from(JSON.stringify({ payload: { note: 'nothing-secret-here' } }), 'utf8');
      expect(() => scanCanariesInPayloads(buffer, [canary])).not.toThrow();
    });
  });
});
