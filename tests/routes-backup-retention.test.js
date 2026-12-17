'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const request = require('supertest');
const { createBackupRetentionService } = require('../lib/services/backup-retention');
const { createBackupRetentionRouter, errorCode, statusFor, sendFailure } = require('../routes/backup-retention');
const { decideApplicationAccess, APPLICATION_ROUTE_POLICY_TABLE } = require('../lib/application-authorization');
const { createAuthorizationGate } = require('../lib/middleware/authorization-gate');

const URL = '/api/backup/retention/preview';
const BODY = { policy: { keep_last: 1 } };
const OWNER = { id: 'owner', role: 'owner' };
const ACTOR = { userId: 'owner', sessionId: 'session', authorityRevision: 1 };
const NOW = Date.parse('2026-01-01T00:00:00.000Z');
const DESTINATIONS = [{ id: 'dest-a', state: 'available' }, { id: 'dest-b', state: 'available' }];
const snapshot = destinations => ({ enabled: true, state: 'available', destinations });
const archive = ({ destination }) => ({ category: 'application_archives', scope_id: `dest:${destination.id}`,
  destination_id: destination.id, status: 'empty', points: [], unverified_entries: [] });
const camera = () => ({ category: 'raw_camera_media', scope_id: 'camera:default', status: 'empty',
  points: [], unverified_entries: [] });
function deps(extra = {}) {
  return { getOwner: req => req.user?.role === 'owner' && !req.user.disabled ? ACTOR : null,
    isOwnerLive: actor => actor.userId === 'owner',
    now: () => NOW,
    inspectActiveRestoreAnchorsFn: () => ({}), inspectScheduleAndDeliveryAnchorsFn: () => ({}),
    destinationConfig: { snapshot: () => snapshot(DESTINATIONS) },
    inspectArchiveDestinationFn: archive, inspectRawCameraDestFn: camera, ...extra };
}
function appFor(service, options) {
  const app = express();
  app.use(express.json());
  if (options) {
    app.use((req, _res, next) => { req.auth = { user: options.user }; next(); });
    app.use(createAuthorizationGate({ localAuthEnabled: () => options.localAuthEnabled,
      isDemoScope: () => options.isDemoScope }));
  }
  app.use(createBackupRetentionRouter({ service }));
  return app;
}

describe('retention service', () => {
  test('requires both owner authority dependencies', () => {
    expect(() => createBackupRetentionService()).toThrow(TypeError);
    expect(() => createBackupRetentionService({ getOwner: () => OWNER })).toThrow(TypeError);
    expect(() => createBackupRetentionService({ isOwnerLive: () => true })).toThrow(TypeError);
  });
  test.each([() => NaN, () => -1, () => { throw new Error('clock'); }])('invalid clocks fail closed', now => {
    expect(() => createBackupRetentionService(deps({ now })).previewDirect(BODY))
      .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_PREVIEW_UNAVAILABLE', status: 503 }));
  });
  test.each([
    [{}, {}], [{ user: { ...OWNER, disabled: true } }, {}], [{ user: { id: 'k', role: 'keeper' } }, {}],
    [{ user: OWNER }, { getOwner: () => { throw new Error('private'); } }],
    [{ user: OWNER }, { isOwnerLive: () => { throw new Error('private'); } }]
  ])('rejects missing, inactive, keeper or failing authority', async (req, overrides) => {
    await expect(createBackupRetentionService(deps(overrides)).preview(req, BODY))
      .rejects.toMatchObject({ code: 'BACKUP_RETENTION_AUTHORITY_REQUIRED', status: 403 });
  });
  test('rechecks owner after inventory before returning', async () => {
    const isOwnerLive = jest.fn().mockReturnValueOnce(true).mockReturnValueOnce(false);
    await expect(createBackupRetentionService(deps({ isOwnerLive })).preview({ user: OWNER }, BODY))
      .rejects.toMatchObject({ code: 'BACKUP_RETENTION_AUTHORITY_REQUIRED', status: 403 });
    expect(isOwnerLive).toHaveBeenCalledTimes(2);
  });
  test('single flight rejects concurrent owner but checks unauthorized callers first, and releases after completion', async () => {
    const service = createBackupRetentionService(deps());
    const first = service.preview({ user: OWNER }, BODY);
    await expect(service.preview({ user: OWNER }, BODY))
      .rejects.toMatchObject({ code: 'BACKUP_RETENTION_PREVIEW_UNAVAILABLE', status: 503 });
    await expect(service.preview({}, BODY))
      .rejects.toMatchObject({ code: 'BACKUP_RETENTION_AUTHORITY_REQUIRED', status: 403 });
    await expect(first).resolves.toMatchObject({ read_only: true });
    await expect(service.preview({ user: OWNER }, BODY)).resolves.toMatchObject({ read_only: true });
  });
  test.each(['userId', 'sessionId', 'authorityRevision'])('rejects changed post-preview actor %s', async field => {
    const changed = { ...ACTOR, [field]: field === 'authorityRevision' ? 2 : 'different' };
    const getOwner = jest.fn().mockReturnValueOnce(ACTOR).mockReturnValueOnce(changed);
    const isOwnerLive = jest.fn(() => true);
    const service = createBackupRetentionService(deps({ getOwner, isOwnerLive }));
    await expect(service.preview({ user: OWNER }, BODY))
      .rejects.toMatchObject({ code: 'BACKUP_RETENTION_AUTHORITY_REQUIRED', status: 403 });
    expect(isOwnerLive).toHaveBeenCalledWith(ACTOR);
    expect(isOwnerLive).toHaveBeenCalledWith(changed);
  });
  test('rejects when the original actor is revoked despite a live replacement and releases on error', async () => {
    const getOwner = jest.fn().mockReturnValue({ ...ACTOR });
    const isOwnerLive = jest.fn().mockReturnValueOnce(true).mockReturnValueOnce(true).mockReturnValueOnce(false)
      .mockReturnValue(true);
    const service = createBackupRetentionService(deps({ getOwner, isOwnerLive }));
    await expect(service.preview({ user: OWNER }, BODY)).rejects.toMatchObject({ code: 'BACKUP_RETENTION_AUTHORITY_REQUIRED' });
    await expect(service.preview({ user: OWNER }, BODY)).resolves.toMatchObject({ read_only: true });
  });
  test('releases the single flight guard after preview validation throws', async () => {
    const service = createBackupRetentionService(deps());
    await expect(service.preview({ user: OWNER }, {})).rejects.toMatchObject({ code: 'BACKUP_RETENTION_INVALID_POLICY' });
    await expect(service.preview({ user: OWNER }, BODY)).resolves.toMatchObject({ read_only: true });
  });
  test.each([undefined, { enabled: false }, { enabled: true, state: 'available', destinations: [] }])(
    'absent or disabled destinations are not configured', value => {
      const service = createBackupRetentionService(deps({ destinationConfig: { snapshot: () => value } }));
      expect(service.previewDirect({ ...BODY, categories: ['application_archives'] }).scopes[0].status).toBe('not_configured');
    });
  test.each([
    () => ({ state: 'invalid-configuration' }), () => { throw new Error('path'); },
    () => ({ enabled: true, state: 'unavailable' }), () => ({ enabled: true, state: 'available' })
  ])('invalid destination configuration fails closed', getSnapshot => {
    const result = createBackupRetentionService(deps({ destinationConfig: { snapshot: getSnapshot } }))
      .previewDirect({ ...BODY, categories: ['application_archives'] });
    expect(result.scopes[0].fail_closed_reason).toBe('destination_config_invalid');
    expect(result.totals.candidate_points).toBe(0);
  });
  test('scheduled latest belongs only to its destination and selection fails closed for unknown destinations', () => {
    const inspect = jest.fn(archive);
    const service = createBackupRetentionService(deps({ inspectArchiveDestinationFn: inspect,
      inspectScheduleAndDeliveryAnchorsFn: () => ({ latestScheduledDestinationId: 'dest-a', latestScheduledAttemptId: 'attempt' }) }));
    service.previewDirect({ ...BODY, categories: ['application_archives'] });
    expect(inspect.mock.calls.map(([arg]) => [arg.destination.id, arg.latestScheduledAttemptId]))
      .toEqual([['dest-a', 'attempt'], ['dest-b', null]]);
    const selected = service.previewDirect({ ...BODY, categories: ['application_archives'], destination_ids: ['dest-b', 'unknown'] });
    expect(selected.scopes.map(scope => [scope.destination_id, scope.status]))
      .toEqual([['dest-b', 'empty'], ['unknown', 'destination_unavailable']]);
    const unavailable = createBackupRetentionService(deps({ destinationConfig: { snapshot: () =>
      snapshot([{ id: 'dest-a', state: 'unavailable' }]) } })).previewDirect(BODY);
    expect(unavailable.scopes[0].fail_closed_reason).toBe('destination_unavailable');
  });
  test.each([
    [{ appFailClosedReason: 'active_restore_state_unreadable' }, {}, 'active_restore_state_unreadable'],
    [{}, { destinationJournalUnavailable: true }, 'journal_unavailable'],
    [{}, { scheduleUnavailable: true, latestScheduledDestinationId: 'dest-a' }, 'schedule_journal_unavailable']
  ])('overlays archive failures without erasing pre-existing corruption', (restore, journal, reason) => {
    const inspect = jest.fn(({ destination }) => ({ ...archive({ destination }),
      ...(destination.id === 'dest-b' ? { status: 'pins_unreadable', fail_closed_reason: 'pins_unreadable' } : {}) }));
    const result = createBackupRetentionService(deps({ inspectArchiveDestinationFn: inspect,
      inspectActiveRestoreAnchorsFn: () => restore, inspectScheduleAndDeliveryAnchorsFn: () => journal })).previewDirect(BODY);
    expect(result.scopes[0].fail_closed_reason).toBe(reason);
    expect(result.scopes[1].fail_closed_reason).toBe('pins_unreadable');
    expect(result.totals.candidate_points).toBe(0);
  });
  test('schedule overlay blocks all archives and configured camera only', () => {
    const extra = { inspectScheduleAndDeliveryAnchorsFn: () => ({ scheduleUnavailable: true,
      latestScheduledDestinationId: 'dest-a' }) };
    const result = createBackupRetentionService(deps(extra)).previewDirect(BODY);
    expect(result.scopes.map(s => s.fail_closed_reason)).toEqual([
      'schedule_journal_unavailable', 'schedule_journal_unavailable', 'schedule_journal_unavailable']);
    const notConfigured = createBackupRetentionService(deps({ ...extra, inspectRawCameraDestFn: () =>
      ({ ...camera(), status: 'not_configured' }) })).previewDirect(BODY);
    expect(notConfigured.scopes[2].status).toBe('not_configured');
  });
  test('unresolved active schedule blocks archives and configured camera', () => {
    const service = createBackupRetentionService(deps({ inspectScheduleAndDeliveryAnchorsFn: () =>
      ({ scheduleActiveRunUnresolved: true, latestScheduledDestinationId: 'dest-a' }) }));
    const result = service.previewDirect(BODY);
    expect(result.scopes.map(scope => scope.fail_closed_reason)).toEqual([
      'active_scheduled_run_in_progress', 'active_scheduled_run_in_progress', 'active_scheduled_run_in_progress']);
    expect(result.totals.candidate_points).toBe(0);
  });
  test('preserves corrupt inventory entries instead of masking them with schedule failure', () => {
    const entry = { leaf: 'orphan.zip', reason: 'unexpected_entry' };
    const service = createBackupRetentionService(deps({
      inspectArchiveDestinationFn: input => ({ ...archive(input), unverified_entries: [entry] }),
      inspectRawCameraDestFn: () => ({ ...camera(), unverified_entries: [entry] }),
      inspectScheduleAndDeliveryAnchorsFn: () => ({ scheduleUnavailable: true })
    }));
    const result = service.previewDirect(BODY);
    expect(result.scopes.map(scope => scope.fail_closed_reason)).toEqual([
      'corrupt_inventory', 'corrupt_inventory', 'corrupt_inventory']);
    expect(result.scopes.map(scope => scope.unverified_entries)).toEqual([[entry], [entry], [entry]]);
  });
  test.each([() => 'invalid_configuration', () => { throw new Error('private'); }])(
    'invalid or unreadable camera config fails closed instead of not configured', getCameraConfigState => {
      const inspectCamera = jest.fn(() => ({ ...camera(), status: 'not_configured' }));
      const result = createBackupRetentionService(deps({ getCameraConfigState, inspectRawCameraDestFn: inspectCamera }))
        .previewDirect({ ...BODY, categories: ['raw_camera_media'] });
      expect(result.scopes[0].fail_closed_reason).toBe('camera_config_invalid');
      expect(result.totals.candidate_points).toBe(0);
      expect(inspectCamera).not.toHaveBeenCalled();
    });
  test.each([() => { throw new Error('private'); }, () => 'not-an-array'])(
    'scratch resolution failure blocks camera but not archive-only previews', cameraScratchDirs => {
      const service = createBackupRetentionService(deps({ cameraScratchDirs }));
      const cameraResult = service.previewDirect({ ...BODY, categories: ['raw_camera_media'] });
      expect(cameraResult.scopes[0]).toMatchObject({ fail_closed_reason: 'active_restore_state_unreadable',
        restore_anchors_inspected: false });
      const archiveResult = service.previewDirect({ ...BODY, categories: ['application_archives'] });
      expect(archiveResult.scopes.map(scope => scope.fail_closed_reason)).toEqual([null, null]);
    });
  test('null scratch dirs resolve to an empty list', () => {
    const inspect = jest.fn(() => ({}));
    const result = createBackupRetentionService(deps({ cameraScratchDirs: null, inspectActiveRestoreAnchorsFn: inspect }))
      .previewDirect({ ...BODY, categories: ['raw_camera_media'] });
    expect(inspect).toHaveBeenCalledWith(expect.objectContaining({ cameraScratchDirs: [] }));
    expect(result.scopes[0]).toMatchObject({ fail_closed_reason: null, restore_anchors_inspected: false });
  });
  test('camera getter errors fail closed and scratch dirs are resolved in both forms', () => {
    const inspect = jest.fn(() => ({}));
    const service = createBackupRetentionService(deps({ getCameraDestRoot: () => { throw new Error('secret'); },
      cameraScratchDirs: () => ['/scratch'], inspectActiveRestoreAnchorsFn: inspect }));
    expect(service.previewDirect({ ...BODY, categories: ['raw_camera_media'] }).scopes[0].fail_closed_reason)
      .toBe('inventory_unreadable');
    expect(inspect).toHaveBeenCalledWith(expect.objectContaining({ cameraScratchDirs: ['/scratch'] }));
    createBackupRetentionService(deps({ cameraScratchDirs: ['/other'], inspectActiveRestoreAnchorsFn: inspect }))
      .previewDirect(BODY);
    expect(inspect).toHaveBeenLastCalledWith(expect.objectContaining({ cameraScratchDirs: ['/other'] }));
  });
  test.each([
    [['application_archives'], ['application_archives', 'application_archives']],
    [['raw_camera_media'], ['raw_camera_media']],
    [['application_archives', 'raw_camera_media'], ['application_archives', 'application_archives', 'raw_camera_media']]
  ])('filters categories', (categories, expected) => {
    expect(createBackupRetentionService(deps()).previewDirect({ ...BODY, categories }).scopes.map(s => s.category)).toEqual(expected);
  });
});

describe('router and authorization', () => {
  test('factory validates service and can construct one from dependencies', () => {
    expect(() => createBackupRetentionRouter()).toThrow(TypeError);
    expect(() => createBackupRetentionRouter({ serviceDeps: deps() })).not.toThrow();
  });
  test('successful preview returns structured JSON and private no-store', async () => {
    const res = await request(appFor({ preview: async (_req, body) => ({ read_only: true, body }) })).post(URL).send(BODY);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.body).toEqual({ read_only: true, body: BODY });
  });
  test.each([
    ['BACKUP_RETENTION_AUTHORITY_REQUIRED', 403, 'Owner authorization is required.'],
    ['BACKUP_RETENTION_INVALID_POLICY', 400, 'The retention policy is invalid.'],
    ['BACKUP_RETENTION_INVALID_INPUT', 400, 'The retention preview request is invalid.'],
    ['BACKUP_RETENTION_PREVIEW_UNAVAILABLE', 503, 'The retention preview is unavailable.'],
    ['PRIVATE_PATH', 503, 'The retention preview is unavailable.']
  ])('maps %s to fixed safe response', async (code, status, copy) => {
    const res = await request(appFor({ preview: async () => { throw Object.assign(new Error('/private/path'), { code }); } }))
      .post(URL).send(BODY);
    expect(res.status).toBe(status);
    expect(res.body).toEqual({ code: status === 503 ? 'BACKUP_RETENTION_PREVIEW_UNAVAILABLE' : code, error: copy });
    expect(JSON.stringify(res.body)).not.toContain('/private/path');
    expect(statusFor(code)).toBe(status);
  });
  test('error classification rejects accessors, inherited, non-string and non-object codes', () => {
    expect(errorCode(null)).toBe('');
    expect(errorCode('private')).toBe('');
    expect(errorCode({ code: 42 })).toBe('');
    expect(errorCode(Object.create({ code: 'BACKUP_RETENTION_INVALID_INPUT' }))).toBe('');
    expect(errorCode(Object.defineProperty({}, 'code', { get() { throw new Error('secret'); } }))).toBe('');
    const destroy = jest.fn();
    expect(sendFailure({ headersSent: true, destroy }, null)).toBeUndefined();
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(sendFailure({ headersSent: true }, null)).toBeUndefined();
  });
  test.each([
    [OWNER, true, false, 200], [{ id: 'keeper', role: 'keeper' }, true, false, 403],
    [OWNER, true, true, 403], [null, true, false, 403], [OWNER, false, false, 403],
    [{ ...OWNER, disabled: true }, true, false, 403], [{ ...OWNER, id: ' ' }, true, false, 403]
  ])('gate and direct authorization agree', async (user, localAuthEnabled, isDemoScope, status) => {
    const decision = decideApplicationAccess({ method: 'POST', path: URL, user, localAuthEnabled, isDemoScope });
    expect(decision.allowed).toBe(status === 200);
    const res = await request(appFor({ preview: async () => ({ read_only: true }) },
      { user, localAuthEnabled, isDemoScope })).post(URL).send(BODY);
    expect(res.status).toBe(status);
    expect(res.headers['cache-control']).toBe(status === 200 ? 'private, no-store' : 'no-store');
    expect(res.body).toEqual(status === 200 ? { read_only: true } : { error: 'Forbidden', code: 'FORBIDDEN' });
  });
  test('real inventory is read-only, deterministic and does not disclose filesystem paths', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retention-http-'));
    try {
      const archiveRoot = path.join(root, 'archive'), cameraRoot = path.join(root, 'camera');
      fs.mkdirSync(archiveRoot, { mode: 0o700 }); fs.mkdirSync(cameraRoot, { mode: 0o700 });
      const id = '00000000-0000-4000-8000-000000000001';
      fs.writeFileSync(path.join(archiveRoot, `backup-delivery-${id}.zip`), 'x', { mode: 0o600 });
      fs.writeFileSync(path.join(archiveRoot, `backup-delivery-${id}.receipt.json`), JSON.stringify({
        version: 1, attempt_id: id, destination: { id: 'dest-a' }, source: { sha256: 'a'.repeat(64), bytes: 1, archive_version: 2 },
        verification: { outcome: 'verified', verified_at: '2025-01-01T00:00:00.000Z' }
      }), { mode: 0o600 });
      const cameraIds = ['1'.repeat(32), '2'.repeat(32)];
      const frameRel = '2025/01/01/terra_20250101000000.jpg';
      const firstFramePath = path.join(cameraRoot, `point-${cameraIds[0]}`, 'frames', frameRel);
      cameraIds.forEach((cameraId, index) => {
        const point = path.join(cameraRoot, `point-${cameraId}`);
        const dayDir = path.join(point, 'frames', '2025', '01', '01');
        fs.mkdirSync(dayDir, { recursive: true, mode: 0o700 });
        for (const dir of [point, path.join(point, 'frames'), path.join(point, 'frames', '2025'),
          path.join(point, 'frames', '2025', '01'), dayDir]) fs.chmodSync(dir, 0o700);
        const frame = path.join(point, 'frames', frameRel);
        if (index === 0) fs.writeFileSync(frame, 'frame', { mode: 0o600 });
        else fs.linkSync(firstFramePath, frame);
        const manifest = JSON.stringify({
          version: 1, run_id: cameraId, inventory_ns: 1735689600000000000,
          files: [{ path: frameRel, size: 5, mtime_ns: 1735689600000000000, sha256: crypto.createHash('sha256').update('frame').digest('hex') }]
        });
        fs.writeFileSync(path.join(point, 'expected.json'), manifest, { mode: 0o600 });
        fs.writeFileSync(path.join(cameraRoot, `receipt-${cameraId}.json`), JSON.stringify({
          run_id: cameraId, status: 'VERIFIED_AS_FOUND',
          manifest_sha256: crypto.createHash('sha256').update(manifest).digest('hex'),
          inventory_ns: 1735689600000000000, published_ns: 1735689600000000000,
          published_seq: index + 1, files: 1, bytes: 5
        }), { mode: 0o600 });
      });
      const service = createBackupRetentionService(deps({ getOwner: req => req.auth.user ? ACTOR : null,
        restoreStagingDir: root, cameraScratchDirs: [root],
        destinationConfig: { snapshot: () => snapshot([{ id: 'dest-a', state: 'available', root: archiveRoot }]),
          openDestination: () => { const fd = fs.openSync(archiveRoot, 'r'); return { fd, close: () => fs.closeSync(fd) }; } },
        inspectArchiveDestinationFn: undefined, inspectRawCameraDestFn: undefined, getCameraDestRoot: () => cameraRoot }));
      const client = request(appFor(service, { user: OWNER, localAuthEnabled: true, isDemoScope: false }));
      const first = await client.post(URL).send(BODY), second = await client.post(URL).send(BODY);
      expect(first.status).toBe(200);
      expect(first.body).toMatchObject({ read_only: true, apply_supported: false, automatic_deletion_enabled: false });
      expect(first.body.preview_digest).toBe(second.body.preview_digest);
      expect(JSON.stringify(first.body)).not.toContain(root);
      expect(first.body.totals.verified_points).toBe(3);
      expect(first.body.scopes.map(scope => [scope.restore_anchors_inspected, scope.verification_mode]))
        .toEqual([[true, 'receipt_metadata_only'], [true, 'receipt_metadata_only']]);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test('HTTP preview yields during scanning so interleaved requests complete before scan finishes, and enforces shared deadline', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retention-yield-'));
    try {
      const archiveRoot = path.join(root, 'archive'), cameraRoot = path.join(root, 'camera');
      fs.mkdirSync(archiveRoot, { mode: 0o700 }); fs.mkdirSync(cameraRoot, { mode: 0o700 });
      for (let i = 1; i <= 4; i++) {
        const id = `00000000-0000-4000-8000-00000000000${i}`;
        fs.writeFileSync(path.join(archiveRoot, `backup-delivery-${id}.zip`), 'x', { mode: 0o600 });
        fs.writeFileSync(path.join(archiveRoot, `backup-delivery-${id}.receipt.json`), JSON.stringify({
          version: 1, attempt_id: id, destination: { id: 'dest-a' }, source: { sha256: 'a'.repeat(64), bytes: 1, archive_version: 2 },
          verification: { outcome: 'verified', verified_at: `2025-01-0${i}T00:00:00.000Z` }
        }), { mode: 0o600 });
      }
      const events = [];
      let yields = 0;
      const service = createBackupRetentionService(deps({
        destinationConfig: { snapshot: () => snapshot([{ id: 'dest-a', state: 'available', root: archiveRoot },
          { id: 'dest-offline', state: 'unavailable' }]),
        openDestination: () => { const fd = fs.openSync(archiveRoot, 'r'); return { fd, close: () => fs.closeSync(fd) }; } },
        inspectArchiveDestinationFn: undefined, inspectRawCameraDestFn: undefined, inspectActiveRestoreAnchorsFn: undefined,
        getCameraDestRoot: () => cameraRoot, yieldEvery: 1, yieldSliceMs: 10000,
        yieldFn: () => new Promise(resolve => setImmediate(() => { yields++; resolve(); }))
      }));
      const scanPromise = service.preview({ user: OWNER }, BODY).then(res => { events.push('scan-done'); return res; });
      await expect(service.preview({}, BODY)).rejects.toMatchObject({ code: 'BACKUP_RETENTION_AUTHORITY_REQUIRED', status: 403 });
      events.push('unauth-resolved');
      const result = await scanPromise;
      expect(result.read_only).toBe(true);
      expect(yields).toBeGreaterThan(2);
      expect(events).toEqual(['unauth-resolved', 'scan-done']);
      expect(result.scopes.find(s => s.destination_id === 'dest-offline').fail_closed_reason).toBe('destination_unavailable');

      // Shared wall-clock deadline fails closed across archive + camera when clock advances past maxDurationMs
      let tick = NOW;
      const expired = createBackupRetentionService(deps({
        now: () => { tick += 500; return tick; }, maxDurationMs: 100,
        destinationConfig: { snapshot: () => snapshot([{ id: 'dest-a', state: 'available', root: archiveRoot }]),
          openDestination: () => { const fd = fs.openSync(archiveRoot, 'r'); return { fd, close: () => fs.closeSync(fd) }; } },
        inspectArchiveDestinationFn: undefined, inspectRawCameraDestFn: undefined, inspectActiveRestoreAnchorsFn: undefined,
        getCameraDestRoot: () => cameraRoot
      }));
      const timedOut = await expired.preview({ user: OWNER }, BODY);
      expect(timedOut.scopes.every(s => s.fail_closed_reason === 'inventory_budget_exceeded')).toBe(true);

      // Early archive config refusal works cleanly in async preview too
      const invalidDest = createBackupRetentionService(deps({
        destinationConfig: { snapshot: () => ({ state: 'invalid-configuration' }) },
        inspectArchiveDestinationFn: undefined, inspectRawCameraDestFn: undefined, inspectActiveRestoreAnchorsFn: undefined
      }));
      const invalidRes = await invalidDest.preview({ user: OWNER }, { ...BODY, categories: ['application_archives'] });
      expect(invalidRes.scopes[0].fail_closed_reason).toBe('destination_config_invalid');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test('POST /api/backup/retention/reconcile enforces route unavailable, Proxy/getter/bad payload rejection, and in-lock Owner + restored-mode revalidation', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retention-reconcile-guard-'));
    try {
      // Route returns 503 when service.reconcile is absent
      const noReconcileApp = appFor({ preview: async () => ({}), apply: async () => ({}) },
        { user: OWNER, localAuthEnabled: true, isDemoScope: false });
      const missingRes = await request(noReconcileApp).post('/api/backup/retention/reconcile').send({});
      expect(missingRes.status).toBe(503);
      expect(missingRes.body.code).toBe('BACKUP_RETENTION_APPLY_UNAVAILABLE');

      const { createBackupRetentionAuditStore } = require('../lib/backup-retention-audit');
      const auditDir = path.join(root, 'audit');
      const store = createBackupRetentionAuditStore({ auditDir });
      const appId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
      await store.recordIntent({
        apply_id: appId, status: 'in_progress', started_at: '2026-01-15T00:00:00.000Z',
        preview_digest: 'a'.repeat(64), interface_kind: 'http', policy: { keep_last: 1 },
        totals: { scopes_applied: 0 }, scopes: []
      });

      let ownerLive = true;
      let restored = false;
      let hookAction = null;
      const wrappedStore = {
        reconcileInterrupted: opts => store.reconcileInterrupted({
          ...opts,
          beforeWrite: () => {
            if (hookAction === 'revoke') ownerLive = false;
            if (hookAction === 'restore') restored = true;
            opts.beforeWrite?.();
          }
        })
      };
      const service = createBackupRetentionService(deps({
        getOwner: req => req.user ? ACTOR : null,
        isOwnerLive: () => ownerLive,
        restoredInstallation: () => restored,
        auditStore: wrappedStore
      }));

      // Rejects Proxy, getter property, array, unknown key, non-string apply_id, and missing auditStore
      await expect(service.reconcile({ user: OWNER }, new Proxy({}, {})))
        .rejects.toMatchObject({ code: 'BACKUP_RETENTION_INVALID_INPUT', status: 400 });
      const getterBody = {};
      Object.defineProperty(getterBody, 'apply_id', { enumerable: true, get: () => appId });
      await expect(service.reconcile({ user: OWNER }, getterBody))
        .rejects.toMatchObject({ code: 'BACKUP_RETENTION_INVALID_INPUT', status: 400 });
      await expect(service.reconcile({ user: OWNER }, { extra: 1 }))
        .rejects.toMatchObject({ code: 'BACKUP_RETENTION_INVALID_INPUT', status: 400 });
      await expect(service.reconcile({ user: OWNER }, { apply_id: 123 }))
        .rejects.toMatchObject({ code: 'BACKUP_RETENTION_INVALID_INPUT', status: 400 });
      const noStoreSvc = createBackupRetentionService(deps({ getOwner: () => ACTOR, isOwnerLive: () => true }));
      await expect(noStoreSvc.reconcile({ user: OWNER }, {}))
        .rejects.toMatchObject({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE', status: 503 });

      // Owner revoked inside audit lock BEFORE ledger mutation prevents reconciliation!
      hookAction = 'revoke';
      await expect(service.reconcile({ user: OWNER }, { apply_id: appId }))
        .rejects.toMatchObject({ code: 'BACKUP_RETENTION_AUTHORITY_REQUIRED', status: 403 });
      expect(store.listInterrupted().map(r => r.apply_id)).toEqual([appId]);

      // Restored read-only flipped inside audit lock BEFORE ledger mutation prevents reconciliation!
      ownerLive = true;
      hookAction = 'restore';
      await expect(service.reconcile({ user: OWNER }, { apply_id: appId }))
        .rejects.toMatchObject({ code: 'BACKUP_RETENTION_RESTORED_READ_ONLY', status: 403 });
      expect(store.listInterrupted().map(r => r.apply_id)).toEqual([appId]);

      // Aborted signal fails closed
      restored = false;
      hookAction = null;
      const ac = new AbortController();
      ac.abort();
      await expect(service.reconcile({ user: OWNER }, {}, { signal: ac.signal }))
        .rejects.toMatchObject({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503 });
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test('classifies preview routes separately from mutating apply and reconcile routes in APPLICATION_ROUTE_POLICY_TABLE', () => {
    const previewPolicy = APPLICATION_ROUTE_POLICY_TABLE.find(p => p.id === 'owner_backup_retention_preview');
    const applyPolicy = APPLICATION_ROUTE_POLICY_TABLE.find(p => p.id === 'owner_backup_retention_apply');
    expect(previewPolicy.routes).toEqual(expect.arrayContaining([
      'POST /api/backup/retention/preview',
      'POST /api/backup/retention/sensor-preview'
    ]));
    expect(previewPolicy.routes).not.toContain('POST /api/backup/retention/apply');
    expect(previewPolicy.routes).not.toContain('POST /api/backup/retention/reconcile');
    expect(applyPolicy.routes).toEqual(expect.arrayContaining([
      'POST /api/backup/retention/apply',
      'POST /api/backup/retention/reconcile'
    ]));
  });

  test('rechecks archive pins after progress checkpoint and removes run lock on zero-deletion failure', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retention-post-cp-arch-'));
    try {
      const { createBackupRetentionAuditStore } = require('../lib/backup-retention-audit');
      const { buildValidSelectiveArchiveSync } = require('./helpers/retention-valid-archive');
      const ID1 = '11111111-1111-4111-8111-111111111111';
      const ID2 = '22222222-2222-4222-8222-222222222222';
      const archDir = path.join(root, 'arch'), restDir = path.join(root, 'rest'), audDir = path.join(root, 'aud');
      fs.mkdirSync(archDir, { mode: 0o700 }); fs.mkdirSync(restDir, { mode: 0o700 }); fs.mkdirSync(audDir, { mode: 0o700 });
      for (const [id, at] of [[ID1, '2025-01-01T00:00:00.000Z'], [ID2, '2025-01-10T00:00:00.000Z']]) {
        const buf = buildValidSelectiveArchiveSync(id);
        fs.writeFileSync(path.join(archDir, `backup-delivery-${id}.zip`), buf, { mode: 0o600 });
        fs.writeFileSync(path.join(archDir, `backup-delivery-${id}.receipt.json`), JSON.stringify({
          version: 1, attempt_id: id, destination: { id: 'dest-a' },
          source: { sha256: crypto.createHash('sha256').update(buf).digest('hex'), bytes: buf.length, archive_version: 2 },
          verification: { outcome: 'verified', verified_at: at }
        }), { mode: 0o600 });
      }
      const realStore = createBackupRetentionAuditStore({ auditDir: audDir });
      const pinDuringCheckpointStore = {
        auditDir: realStore.auditDir,
        acquireRunLock: id => realStore.acquireRunLock(id),
        recordIntent: (rec, opts) => realStore.recordIntent(rec, opts),
        recordProgress: async (id, rec) => {
          const out = await realStore.recordProgress(id, rec);
          fs.writeFileSync(path.join(archDir, '.retention-pins.json'),
            JSON.stringify({ version: 1, pinned_point_ids: [ID1] }), { mode: 0o600 });
          return out;
        },
        recordOutcome: (id, rec) => realStore.recordOutcome(id, rec)
      };
      const destObj = { id: 'dest-a', label: 'A', state: 'available', root: archDir };
      const svcArch = createBackupRetentionService({
        getOwner: () => ACTOR, isOwnerLive: () => true, now: () => NOW,
        destinationConfig: {
          snapshot: () => ({ enabled: true, state: 'available', revision: 'a'.repeat(64), destinations: [destObj] }),
          openDestination: () => { const fd = fs.openSync(archDir, 'r'); return { fd, close: () => fs.closeSync(fd) }; }
        },
        restoreStagingDir: restDir, auditStore: pinDuringCheckpointStore, repoRoot: path.resolve(__dirname, '..')
      });
      const prevA = await svcArch.preview({ user: OWNER }, { policy: { keep_last: 1 }, categories: ['application_archives'] });
      await expect(svcArch.apply({ user: OWNER }, {
        policy: { keep_last: 1 }, categories: ['application_archives'], confirm_preview_digest: prevA.preview_digest
      })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_PREVIEW_STALE', status: 409 });
      expect(fs.existsSync(path.join(archDir, `backup-delivery-${ID1}.zip`))).toBe(true);
      expect(fs.readdirSync(audDir).filter(f => f.endsWith('.lock'))).toEqual([]);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test('revalidates camera survivors after progress checkpoint and detects archive survivor mutation during camera revalidation', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retention-post-cp-cam-'));
    try {
      const { createBackupRetentionAuditStore } = require('../lib/backup-retention-audit');
      const { buildValidSelectiveArchiveSync, writeCameraMountWitnessSync } = require('./helpers/retention-valid-archive');
      const ID1 = '11111111-1111-4111-8111-111111111111';
      const ID2 = '22222222-2222-4222-8222-222222222222';
      const archDir = path.join(root, 'arch'), restDir = path.join(root, 'rest');
      const camDir = path.join(root, 'cam'), scratchDir = path.join(root, 'scratch'), audCam = path.join(root, 'aud-cam');
      for (const d of [archDir, restDir, camDir, scratchDir, audCam]) fs.mkdirSync(d, { mode: 0o700 });
      for (const [id, at] of [[ID1, '2025-01-01T00:00:00.000Z'], [ID2, '2025-01-10T00:00:00.000Z']]) {
        const buf = buildValidSelectiveArchiveSync(id);
        fs.writeFileSync(path.join(archDir, `backup-delivery-${id}.zip`), buf, { mode: 0o600 });
        fs.writeFileSync(path.join(archDir, `backup-delivery-${id}.receipt.json`), JSON.stringify({
          version: 1, attempt_id: id, destination: { id: 'dest-a' },
          source: { sha256: crypto.createHash('sha256').update(buf).digest('hex'), bytes: buf.length, archive_version: 2 },
          verification: { outcome: 'verified', verified_at: at }
        }), { mode: 0o600 });
      }
      const witFile = writeCameraMountWitnessSync(camDir, path.join(root, 'cam-wit.json'));
      const c1 = '1'.repeat(32), c2 = '2'.repeat(32);
      const frameRel = '2025/01/01/cam_20250101000000.jpg';
      for (const [idx, id] of [c1, c2].entries()) {
        const pt = path.join(camDir, `point-${id}`);
        const dayDir = path.join(pt, 'frames', '2025', '01', '01');
        fs.mkdirSync(dayDir, { recursive: true, mode: 0o700 });
        for (const d of [pt, path.join(pt, 'frames'), path.join(pt, 'frames', '2025'),
          path.join(pt, 'frames', '2025', '01'), dayDir]) fs.chmodSync(d, 0o700);
        fs.writeFileSync(path.join(pt, 'frames', frameRel), 'frame', { mode: 0o600 });
        const invNs = 1735689600000000000 + idx * 1000000000;
        const manifest = JSON.stringify({
          version: 1, run_id: id, inventory_ns: invNs,
          files: [{ path: frameRel, size: 5, mtime_ns: invNs, sha256: crypto.createHash('sha256').update('frame').digest('hex') }]
        });
        fs.writeFileSync(path.join(pt, 'expected.json'), manifest, { mode: 0o600 });
        fs.writeFileSync(path.join(camDir, `receipt-${id}.json`), JSON.stringify({
          run_id: id, status: 'VERIFIED_AS_FOUND',
          manifest_sha256: crypto.createHash('sha256').update(manifest).digest('hex'),
          inventory_ns: invNs, published_ns: invNs, published_seq: idx + 1, files: 1, bytes: 5
        }), { mode: 0o600 });
      }
      const events = [];
      let camCorruptAfterCheckpoint = false;
      const realCamStore = createBackupRetentionAuditStore({ auditDir: audCam });
      const camSpyStore = {
        auditDir: realCamStore.auditDir,
        acquireRunLock: id => realCamStore.acquireRunLock(id),
        recordIntent: (rec, opts) => realCamStore.recordIntent(rec, opts),
        recordProgress: async (id, rec) => {
          events.push('checkpoint');
          camCorruptAfterCheckpoint = true;
          return realCamStore.recordProgress(id, rec);
        },
        recordOutcome: (id, rec) => realCamStore.recordOutcome(id, rec)
      };
      const svcCam = createBackupRetentionService({
        getOwner: () => ACTOR, isOwnerLive: () => true, now: () => NOW,
        getCameraDestRoot: () => camDir, getCameraConfigState: () => 'idle',
        getCameraTargetConfig: () => ({ dest: camDir, pythonBin: '/usr/bin/python3', scriptMode: 'module', timezone: 'Etc/UTC', mountWitnessFile: witFile }),
        cameraScratchDirs: [scratchDir], auditStore: camSpyStore, repoRoot: path.resolve(__dirname, '..'),
        openCameraSessionFn: async () => ({
          survivingPointsVerified: 1, isAlive: () => true, assertAlive: () => {},
          awaitReadyForPoint: async () => { events.push('ready'); },
          revalidateSurvivors: async () => {
            events.push('reval_cam');
            if (camCorruptAfterCheckpoint) {
              throw Object.assign(new Error('corrupt'), { code: 'BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', status: 409 });
            }
          },
          authorizeRetire: async () => { events.push('retire'); throw new Error('should not retire'); },
          finish: async () => {}, abort: async () => {}
        })
      });
      const prevC = await svcCam.preview({ user: OWNER }, { policy: { keep_last: 1 }, categories: ['raw_camera_media'] });
      await expect(svcCam.apply({ user: OWNER }, {
        policy: { keep_last: 1 }, categories: ['raw_camera_media'], confirm_preview_digest: prevC.preview_digest
      })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', status: 409 });
      expect(events).not.toContain('retire');
      expect(events.lastIndexOf('reval_cam')).toBeGreaterThan(events.indexOf('checkpoint'));
      expect(fs.readdirSync(audCam).filter(f => f.endsWith('.lock'))).toEqual([]);

      // Archive survivor modified during camera revalidateSurvivors() is caught before deleting candidates
      const audBoth = path.join(root, 'aud-both');
      fs.mkdirSync(audBoth, { mode: 0o700 });
      const destObj = { id: 'dest-a', label: 'A', state: 'available', root: archDir };
      let tamperOnSecondReval = 0;
      const svcBoth = createBackupRetentionService({
        getOwner: () => ACTOR, isOwnerLive: () => true, now: () => NOW,
        destinationConfig: {
          snapshot: () => ({ enabled: true, state: 'available', revision: 'a'.repeat(64), destinations: [destObj] }),
          openDestination: () => { const fd = fs.openSync(archDir, 'r'); return { fd, close: () => fs.closeSync(fd) }; }
        },
        getCameraDestRoot: () => camDir, getCameraConfigState: () => 'idle',
        getCameraTargetConfig: () => ({ dest: camDir, pythonBin: '/usr/bin/python3', scriptMode: 'module', timezone: 'Etc/UTC', mountWitnessFile: witFile }),
        restoreStagingDir: restDir, cameraScratchDirs: [scratchDir], auditDir: audBoth,
        repoRoot: path.resolve(__dirname, '..'),
        openCameraSessionFn: async () => ({
          survivingPointsVerified: 1, isAlive: () => true, assertAlive: () => {},
          awaitReadyForPoint: async () => {},
          revalidateSurvivors: async () => {
            tamperOnSecondReval++;
            if (tamperOnSecondReval >= 3) fs.appendFileSync(path.join(archDir, `backup-delivery-${ID2}.zip`), 'X');
          },
          authorizeRetire: async () => { throw new Error('should not retire'); },
          finish: async () => {}, abort: async () => {}
        })
      });
      const prevBoth = await svcBoth.preview({ user: OWNER }, { policy: { keep_last: 1 }, categories: ['application_archives', 'raw_camera_media'] });
      await expect(svcBoth.apply({ user: OWNER }, {
        policy: { keep_last: 1 }, categories: ['application_archives', 'raw_camera_media'],
        confirm_preview_digest: prevBoth.preview_digest
      })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', status: 409 });
      expect(fs.existsSync(path.join(archDir, `backup-delivery-${ID1}.zip`))).toBe(true);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test('fails closed when export staging directory identity changes between destination journal reads', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retention-exp-drift-'));
    try {
      const archDir = path.join(root, 'arch');
      const expDir = path.join(root, 'export-staging');
      fs.mkdirSync(archDir, { mode: 0o700 });
      fs.mkdirSync(expDir, { mode: 0o700 });
      const svcExp = createBackupRetentionService({
        getOwner: () => ACTOR, isOwnerLive: () => true, now: () => NOW,
        destinationConfig: { snapshot: () => snapshot([{ id: 'dest-a', state: 'available', root: archDir }]), openDestination: () => ({ fd: 0, close() {} }) },
        destinationJournal: { status: () => ({ blocked: false, stagingIdentity: { dev: '0', ino: '0', uid: 0, mode: 0 } }), listPending: () => [] },
        exportStagingDir: expDir,
        inspectArchiveDestinationFn: () => ({ scope_id: 'dest:dest-a', category: 'application_archives', destination_id: 'dest-a', destination_label: 'A', status: 'ok', fail_closed_reason: null, byte_accounting_mode: 'exact_file_size', points: [], unverified_entries: [], pinned_ids: [], active_anchors: [], required_latest_point_id: null, inode_sizes: null, restore_anchors_inspected: false })
      });
      const prevExp = await svcExp.preview({ user: OWNER }, { policy: { keep_last: 1 }, categories: ['application_archives'] });
      expect(prevExp.scopes[0].fail_closed_reason).toBe('journal_unavailable');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test('provisions private 0700 schedule fence root during HTTP composition when C10 scheduling is disabled', async () => {
    const { buildBackupRetentionComposition } = require('../lib/route-wiring/backup-diagnostics-routes');
    const { createBackupSchedulerService } = require('../lib/services/backup-scheduler');
    const { buildValidSelectiveArchiveSync } = require('./helpers/retention-valid-archive');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ret-comp-c10-off-'));
    fs.chmodSync(root, 0o700);
    try {
      const mkDir = sub => {
        const p = path.join(root, sub);
        fs.mkdirSync(p, { mode: 0o700 });
        fs.chmodSync(p, 0o700);
        return p;
      };
      const compNotes = mkDir('notes');
      const compArch = mkDir('arch');
      const compRestore = mkDir('restore');
      const compExport = mkDir('export');
      const compAudit = mkDir('audit');
      const compSched = path.join(root, 'fresh-schedule-state');
      expect(fs.existsSync(compSched)).toBe(false);
      const id1 = '11111111-1111-4111-8111-111111111111';
      const id2 = '22222222-2222-4222-8222-222222222222';
      for (const [id, tag, at] of [[id1, 'c1', '2026-01-01T00:00:00.000Z'], [id2, 'c2', '2026-01-10T00:00:00.000Z']]) {
        const buf = buildValidSelectiveArchiveSync(id, { payload: tag });
        const sha = crypto.createHash('sha256').update(buf).digest('hex');
        fs.writeFileSync(path.join(compArch, `backup-delivery-${id}.zip`), buf, { mode: 0o600 });
        fs.writeFileSync(path.join(compArch, `backup-delivery-${id}.receipt.json`), JSON.stringify({
          version: 1, attempt_id: id, destination: { id: 'dest-a' },
          source: { sha256: sha, bytes: buf.length, archive_version: 2, encryption: 'plain', job_id: `job-${tag}` },
          verification: { outcome: 'verified', verified_at: at }
        }), { mode: 0o600 });
      }
      const compEnv = {
        BACKUP_SCHEDULE_ENABLED: '0',
        BACKUP_SCHEDULE_STATE_DIR: compSched,
        BACKUP_RESTORE_STAGING_DIR: compRestore,
        BACKUP_EXPORT_STAGING_DIR: compExport,
        BACKUP_RETENTION_AUDIT_DIR: compAudit
      };
      const disabledScheduler = createBackupSchedulerService({
        fs, path, crypto, env: compEnv, notesDir: compNotes, logger: { info() {}, warn() {}, error() {} }
      });
      expect(disabledScheduler.inspectStatus().schedule_enabled).toBe(false);
      expect(fs.existsSync(compSched)).toBe(false);
      const compRouter = buildBackupRetentionComposition({
        deps: {
          core: { fs, path, crypto, spawn: require('node:child_process').spawn },
          paths: { NOTES_DIR: compNotes },
          rootDir: path.resolve(__dirname, '..'),
          restoreStagingDir: compRestore,
          constants: { EVERGREEN_CUTOVER: { baseline_migration: true }, INSTALLATION_TIMEZONE: 'Etc/UTC' },
          auth: {
            localAuthEnabled: () => true,
            getLocalAuthService: () => ({
              humanAuthAvailable: () => true,
              sessionFromRequest: () => ({
                user: { id: ACTOR.userId, role: 'owner', status: 'active' },
                session: { id: ACTOR.sessionId }
              }),
              getAuthorityRevision: () => ACTOR.authorityRevision,
              isLiveActiveOwnerSession: () => true
            })
          },
          routeRuntime: {}
        },
        destinationRuntime: {
          destinationConfig: {
            snapshot: () => ({
              enabled: true, state: 'available', revision: 'e'.repeat(64),
              destinations: [{ id: 'dest-a', label: 'A', state: 'available', root: compArch }]
            }),
            openDestination: () => {
              const fd = fs.openSync(compArch, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
              return { fd, close() { try { fs.closeSync(fd); } catch (_) { /* ok */ } } };
            }
          },
          destinationJournal: null,
          excludedRoots: []
        },
        backupScheduler: disabledScheduler,
        getCameraDestRoot: () => null,
        getCameraConfigState: () => 'disabled',
        getCameraTargetConfig: () => null,
        env: compEnv,
        installationTimezone: 'Etc/UTC'
      });
      const compApp = express();
      compApp.use(express.json());
      compApp.use(compRouter);
      const compPrev = await request(compApp).post('/api/backup/retention/preview')
        .send({ policy: { keep_last: 1 }, categories: ['application_archives'] });
      expect(compPrev.status).toBe(200);
      const compApply = await request(compApp).post('/api/backup/retention/apply')
        .send({ policy: { keep_last: 1 }, categories: ['application_archives'], confirm_preview_digest: compPrev.body.preview_digest });
      expect(compApply.status).toBe(200);
      expect(compApply.body.totals.deleted_points).toBe(1);
      expect(fs.existsSync(compSched)).toBe(true);
      expect(fs.lstatSync(compSched).mode & 0o7777).toBe(0o700);
      expect(fs.existsSync(path.join(compArch, `backup-delivery-${id1}.zip`))).toBe(false);
      expect(fs.existsSync(path.join(compArch, `backup-delivery-${id2}.zip`))).toBe(true);

      // Durable .backup-schedule.restore-fenced marker blocks destructive apply with 409 ACTIVE_CONTENTION
      // while read-only preview remains available!
      const id3 = '33333333-3333-4333-8333-333333333333';
      const buf3 = buildValidSelectiveArchiveSync(id3, { payload: 'c3' });
      const sha3 = crypto.createHash('sha256').update(buf3).digest('hex');
      fs.writeFileSync(path.join(compArch, `backup-delivery-${id3}.zip`), buf3, { mode: 0o600 });
      fs.writeFileSync(path.join(compArch, `backup-delivery-${id3}.receipt.json`), JSON.stringify({
        version: 1, attempt_id: id3, destination: { id: 'dest-a' },
        source: { sha256: sha3, bytes: buf3.length, archive_version: 2, encryption: 'plain', job_id: 'job-c3' },
        verification: { outcome: 'verified', verified_at: '2026-01-12T00:00:00.000Z' }
      }), { mode: 0o600 });
      const fenceMarkerPath = path.join(compSched, '.backup-schedule.restore-fenced');
      fs.writeFileSync(fenceMarkerPath, '{"version":1}\n', { mode: 0o600 });
      const fencedPrev = await request(compApp).post('/api/backup/retention/preview')
        .send({ policy: { keep_last: 1 }, categories: ['application_archives'] });
      expect(fencedPrev.status).toBe(200);
      const fencedApply = await request(compApp).post('/api/backup/retention/apply')
        .send({ policy: { keep_last: 1 }, categories: ['application_archives'], confirm_preview_digest: fencedPrev.body.preview_digest });
      expect(fencedApply.status).toBe(409);
      expect(fencedApply.body.code).toBe('BACKUP_RETENTION_ACTIVE_CONTENTION');
      fs.unlinkSync(fenceMarkerPath);

      // Invalid BACKUP_SCHEDULE_STATE_DIR with C10 disabled fails closed on apply instead of skipping the fence!
      const badSchedEnv = { ...compEnv, BACKUP_SCHEDULE_STATE_DIR: 'relative/invalid-sched-dir' };
      const badRouter = buildBackupRetentionComposition({
        deps: {
          core: { fs, path, crypto, spawn: require('node:child_process').spawn },
          paths: { NOTES_DIR: compNotes },
          rootDir: path.resolve(__dirname, '..'),
          restoreStagingDir: compRestore,
          constants: { EVERGREEN_CUTOVER: { baseline_migration: true }, INSTALLATION_TIMEZONE: 'Etc/UTC' },
          auth: {
            localAuthEnabled: () => true,
            getLocalAuthService: () => ({
              humanAuthAvailable: () => true,
              sessionFromRequest: () => ({
                user: { id: ACTOR.userId, role: 'owner', status: 'active' },
                session: { id: ACTOR.sessionId }
              }),
              getAuthorityRevision: () => ACTOR.authorityRevision,
              isLiveActiveOwnerSession: () => true
            })
          },
          routeRuntime: {}
        },
        destinationRuntime: {
          destinationConfig: {
            snapshot: () => ({
              enabled: true, state: 'available', revision: 'e'.repeat(64),
              destinations: [{ id: 'dest-a', label: 'A', state: 'available', root: compArch }]
            }),
            openDestination: () => {
              const fd = fs.openSync(compArch, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
              return { fd, close() { try { fs.closeSync(fd); } catch (_) { /* ok */ } } };
            }
          },
          destinationJournal: null,
          excludedRoots: []
        },
        backupScheduler: disabledScheduler,
        getCameraDestRoot: () => null,
        getCameraConfigState: () => 'disabled',
        getCameraTargetConfig: () => null,
        env: badSchedEnv,
        installationTimezone: 'Etc/UTC'
      });
      const badApp = express();
      badApp.use(express.json());
      badApp.use(badRouter);
      const badApply = await request(badApp).post('/api/backup/retention/apply')
        .send({ policy: { keep_last: 1 }, categories: ['application_archives'], confirm_preview_digest: 'a'.repeat(64) });
      expect(badApply.status).toBe(409);
      expect(badApply.body.code).toBe('BACKUP_RETENTION_SCOPE_FAIL_CLOSED');

      // Standalone BACKUP_CAMERA_STATUS_JSON dest root is excluded from auditExcludedRoots without filesystem I/O!
      const { buildBackupDestinationComposition } = require('../lib/route-wiring/backup-diagnostics-routes');
      const standaloneCamDest = path.join(root, 'standalone-camera-dest');
      const destComp = buildBackupDestinationComposition({
        core: { fs, path, crypto },
        paths: { NOTES_DIR: compNotes, PUBLIC_DIR: path.join(root, 'pub'), TIMELAPSE_DIR: path.join(root, 'tl') },
        rootDir: path.resolve(__dirname, '..'),
        restoreStagingDir: compRestore,
        auth: { localAuthEnabled: () => false },
        routeRuntime: {}
      }, new Map(), {
        ...compEnv,
        BACKUP_CAMERA_STATUS_JSON: JSON.stringify({ version: 1, dest: standaloneCamDest })
      });
      expect(destComp.auditExcludedRoots).toContain(path.resolve(standaloneCamDest));
      expect(fs.existsSync(standaloneCamDest)).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 20000);

  test('readDestinationJournalAsync bounds pending read by AbortSignal with deferred close, rechecks .tmp after yield, and fails closed on close error', async () => {
    const { readDestinationJournalAsync } = require('../lib/services/backup-retention');
    const { INDEX_FILE, TEMP_FILE, validateIndex } = require('../lib/backup-destination-journal');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ret-dest-j-async-'));
    fs.chmodSync(root, 0o700);
    try {
      const stage = path.join(root, 'stage');
      fs.mkdirSync(stage, { mode: 0o700 });
      fs.chmodSync(stage, 0o700);
      const st = fs.lstatSync(stage);
      const state = validateIndex({
        version: 1,
        rootIdentity: { dev: st.dev, ino: st.ino, uid: st.uid, mode: st.mode & 0o7777 },
        attempts: []
      });
      fs.writeFileSync(path.join(stage, INDEX_FILE), `${JSON.stringify(state)}\n`, { mode: 0o600 });
      // 1. Aborted signal rejects immediately while fs.read is pending, deferring closeSync until callback settles,
      //    and a late EIO callback MUST close readFd without triggering an unhandledRejection!
      let heldCb = null;
      let readFd = null;
      const closedFds = [];
      const hangFs = Object.create(fs);
      hangFs.read = (fd, _buf, _off, _len, _pos, cb) => { closedFds.length = 0; readFd = fd; heldCb = cb; };
      hangFs.closeSync = targetFd => { closedFds.push(targetFd); return fs.closeSync(targetFd); };
      const unhandled = [];
      const onUnhandled = reason => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      try {
        const ac = new AbortController();
        const pAbort = readDestinationJournalAsync({ stagingDir: stage, fs: hangFs, path, signal: ac.signal });
        await new Promise(resolve => setImmediate(resolve));
        expect(typeof heldCb).toBe('function');
        ac.abort();
        await expect(pAbort).rejects.toMatchObject({ code: 'BACKUP_RETENTION_ABORTED' });
        expect(closedFds).not.toContain(readFd);
        heldCb(Object.assign(new Error('late EIO'), { code: 'EIO' }));
        await new Promise(resolve => setImmediate(resolve));
        await new Promise(resolve => setImmediate(resolve));
        expect(closedFds).toContain(readFd);
        expect(unhandled).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }

      // 1b. Happy path, deadline expiry, missing staging dir, missing index, and pre-existing .tmp!
      const okSnap = await readDestinationJournalAsync({ stagingDir: stage, fs, path, deadlineMs: Date.now() + 5000 });
      expect(okSnap).toMatchObject({ blocked: false, pending: [] });
      await expect(readDestinationJournalAsync({ stagingDir: stage, fs, path, deadlineMs: 1, nowFn: () => 100 }))
        .rejects.toMatchObject({ code: 'INVENTORY_BUDGET_EXCEEDED' });
      expect(await readDestinationJournalAsync({ stagingDir: path.join(root, 'absent-stage'), fs, path }))
        .toMatchObject({ blocked: false, stagingIdentity: null, pending: [] });
      const emptyStage = path.join(root, 'empty-stage');
      fs.mkdirSync(emptyStage, { mode: 0o700 });
      expect(await readDestinationJournalAsync({ stagingDir: emptyStage, fs, path }))
        .toMatchObject({ blocked: false, pending: [] });
      fs.writeFileSync(path.join(emptyStage, TEMP_FILE), '{}', { mode: 0o600 });
      expect(await readDestinationJournalAsync({ stagingDir: emptyStage, fs, path }))
        .toMatchObject({ blocked: true, preserveAll: true });

      // 2. Temp file appearing during async read fails closed!
      const raceFs = Object.create(fs);
      raceFs.read = (fd, buf, off, len, pos, cb) => {
        fs.writeFileSync(path.join(stage, TEMP_FILE), '{}', { mode: 0o600 });
        fs.read(fd, buf, off, len, pos, cb);
      };
      await expect(readDestinationJournalAsync({ stagingDir: stage, fs: raceFs, path }))
        .rejects.toThrow(/temp appeared/);
      fs.unlinkSync(path.join(stage, TEMP_FILE));

      // 3. Close error on normal path fails closed instead of swallowing!
      const closeErrFs = Object.create(fs);
      let afterRead = false;
      closeErrFs.read = (fd, buf, off, len, pos, cb) => {
        afterRead = true;
        fs.read(fd, buf, off, len, pos, cb);
      };
      closeErrFs.closeSync = targetFd => {
        fs.closeSync(targetFd);
        if (afterRead) { afterRead = false; throw Object.assign(new Error('EIO'), { code: 'EIO' }); }
      };
      await expect(readDestinationJournalAsync({ stagingDir: stage, fs: closeErrFs, path }))
        .rejects.toMatchObject({ code: 'EIO' });

      // 4. Route attachDisconnectAbort immediately aborts signal when req.aborted is already true!
      const { EventEmitter } = require('node:events');
      let seenAborted = null;
      const preAbortRouter = createBackupRetentionRouter({
        service: {
          preview: async (_req, _body, opts) => { seenAborted = opts.signal.aborted; return { ok: true }; }
        }
      });
      const previewLayer = preAbortRouter.stack.find(l => l.route?.path === '/api/backup/retention/preview');
      const handler = previewLayer.route.stack.at(-1).handle;
      const fakeReq = Object.assign(new EventEmitter(), { aborted: true, body: {} });
      const fakeRes = Object.assign(new EventEmitter(), {
        destroyed: false, writableEnded: false, headersSent: false,
        setHeader() {}, status() { return this; }, json() { return this; }
      });
      await handler(fakeReq, fakeRes);
      expect(seenAborted).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('orchestrator final sync survivor witness catches older required scheduled archive mutation during post-rename contention scan', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ret-sched-witness-race-'));
    fs.chmodSync(root, 0o700);
    try {
      const { buildValidSelectiveArchiveSync } = require('./helpers/retention-valid-archive');
      const archDir = path.join(root, 'arch');
      const restDir = path.join(root, 'rest');
      const audDir = path.join(root, 'aud');
      for (const d of [archDir, restDir, audDir]) { fs.mkdirSync(d, { mode: 0o700 }); fs.chmodSync(d, 0o700); }
      const ID1 = '11111111-1111-4111-8111-111111111111';
      const ID2 = '22222222-2222-4222-8222-222222222222';
      const ID3 = '33333333-3333-4333-8333-333333333333';
      const writePt = (id, prefix, at) => {
        const buf = buildValidSelectiveArchiveSync(id, { payload: id });
        const sha = crypto.createHash('sha256').update(buf).digest('hex');
        fs.writeFileSync(path.join(archDir, `${prefix}-${id}.zip`), buf, { mode: 0o600 });
        fs.writeFileSync(path.join(archDir, `${prefix}-${id}.receipt.json`), JSON.stringify({
          version: 1, attempt_id: id,
          ...(prefix === 'scheduled-backup' ? { kind: 'scheduled_backup_app_archive', cycle_id: id } : {}),
          destination: { id: 'dest-a' },
          source: { sha256: sha, bytes: buf.length, archive_version: 2, encryption: 'plain' },
          verification: { outcome: 'verified', verified_at: at }
        }), { mode: 0o600 });
      };
      // ID1 oldest manual (candidate), ID2 middle scheduled (required latest pair), ID3 newest manual!
      writePt(ID1, 'backup-delivery', '2025-01-01T00:00:00.000Z');
      writePt(ID2, 'scheduled-backup', '2025-01-05T00:00:00.000Z');
      writePt(ID3, 'backup-delivery', '2025-01-10T00:00:00.000Z');

      let restoreInspectCount = 0;
      let mutated = false;
      const svc = createBackupRetentionService({
        getOwner: () => ACTOR, isOwnerLive: () => true, now: () => NOW,
        destinationConfig: {
          snapshot: () => ({
            enabled: true, state: 'available', revision: 'f'.repeat(64),
            destinations: [{ id: 'dest-a', label: 'A', state: 'available', root: archDir }]
          }),
          openDestination: () => {
            const fd = fs.openSync(archDir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
            return { fd, close: () => fs.closeSync(fd) };
          }
        },
        inspectScheduleStatus: () => ({
          schedule_enabled: true, state: 'ready', history_visibility: 'inspected', active_run: null,
          latest_verified_cycle: { attempt_id: ID2, track1: { destination_id: 'dest-a' } }
        }),
        inspectActiveRestoreAnchorsFn: async () => {
          restoreInspectCount++;
          // During post-rename contention scan (receipt already quarantined, AFTER async survivor check passed!),
          // mutate the older required scheduled archive ID2 while newest manual ID3 stays untouched!
          if (!mutated && !fs.existsSync(path.join(archDir, `backup-delivery-${ID1}.receipt.json`))) {
            mutated = true;
            fs.appendFileSync(path.join(archDir, `scheduled-backup-${ID2}.zip`), 'X');
          }
          return { appAnchors: [], cameraAnchors: [], appFailClosedReason: null, cameraFailClosedReason: null };
        },
        restoreStagingDir: restDir, auditDir: audDir, repoRoot: path.resolve(__dirname, '..')
      });
      const prev = await svc.preview({ user: OWNER }, { policy: { keep_last: 1 }, categories: ['application_archives'] });
      expect(prev.scopes[0].candidates.map(c => c.point_id)).toEqual([ID1]);
      await expect(svc.apply({ user: OWNER }, {
        policy: { keep_last: 1 }, categories: ['application_archives'], confirm_preview_digest: prev.preview_digest
      })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', status: 409 });
      expect(mutated).toBe(true);
      expect(restoreInspectCount).toBeGreaterThanOrEqual(4);
      // Candidate ID1 was NOT unlinked (receipt rolled back cleanly, archive untouched)!
      expect(fs.existsSync(path.join(archDir, `backup-delivery-${ID1}.receipt.json`))).toBe(true);
      expect(fs.existsSync(path.join(archDir, `backup-delivery-${ID1}.zip`))).toBe(true);

      // Older pinned survivor (NEITHER newest NOR required scheduled!) mutated during post-rename contention
      // scan is ALSO caught by post-contention cooperative survivor revalidation before candidate unlink!
      const pinArchDir = path.join(root, 'pin-arch');
      const pinAudDir = path.join(root, 'pin-aud');
      for (const d of [pinArchDir, pinAudDir]) { fs.mkdirSync(d, { mode: 0o700 }); fs.chmodSync(d, 0o700); }
      const ID4 = '44444444-4444-4444-8444-444444444444';
      const writePinPt = (id, at) => {
        const buf = buildValidSelectiveArchiveSync(id, { payload: id });
        const sha = crypto.createHash('sha256').update(buf).digest('hex');
        fs.writeFileSync(path.join(pinArchDir, `backup-delivery-${id}.zip`), buf, { mode: 0o600 });
        fs.writeFileSync(path.join(pinArchDir, `backup-delivery-${id}.receipt.json`), JSON.stringify({
          version: 1, attempt_id: id, destination: { id: 'dest-a' },
          source: { sha256: sha, bytes: buf.length, archive_version: 2, encryption: 'plain' },
          verification: { outcome: 'verified', verified_at: at }
        }), { mode: 0o600 });
      };
      // ID1 oldest pinned survivor, ID2 middle candidate, ID4 newest keep-last survivor!
      writePinPt(ID1, '2025-01-01T00:00:00.000Z');
      writePinPt(ID2, '2025-01-05T00:00:00.000Z');
      writePinPt(ID4, '2025-01-10T00:00:00.000Z');
      fs.writeFileSync(path.join(pinArchDir, '.retention-pins.json'),
        JSON.stringify({ version: 1, pinned_point_ids: [ID1] }), { mode: 0o600 });
      let pinMutated = false;
      const pinSvc = createBackupRetentionService({
        getOwner: () => ACTOR, isOwnerLive: () => true, now: () => NOW,
        destinationConfig: {
          snapshot: () => ({
            enabled: true, state: 'available', revision: 'e'.repeat(64),
            destinations: [{ id: 'dest-a', label: 'A', state: 'available', root: pinArchDir }]
          }),
          openDestination: () => {
            const fd = fs.openSync(pinArchDir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
            return { fd, close: () => fs.closeSync(fd) };
          }
        },
        inspectActiveRestoreAnchorsFn: async () => {
          if (!pinMutated && !fs.existsSync(path.join(pinArchDir, `backup-delivery-${ID2}.receipt.json`))) {
            pinMutated = true;
            fs.appendFileSync(path.join(pinArchDir, `backup-delivery-${ID1}.zip`), 'Z');
          }
          return { appAnchors: [], cameraAnchors: [], appFailClosedReason: null, cameraFailClosedReason: null };
        },
        restoreStagingDir: restDir, auditDir: pinAudDir, repoRoot: path.resolve(__dirname, '..')
      });
      const pinPrev = await pinSvc.preview({ user: OWNER }, { policy: { keep_last: 1 }, categories: ['application_archives'] });
      expect(pinPrev.scopes[0].candidates.map(c => c.point_id)).toEqual([ID2]);
      await expect(pinSvc.apply({ user: OWNER }, {
        policy: { keep_last: 1 }, categories: ['application_archives'], confirm_preview_digest: pinPrev.preview_digest
      })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', status: 409 });
      expect(pinMutated).toBe(true);
      expect(fs.existsSync(path.join(pinArchDir, `backup-delivery-${ID2}.receipt.json`))).toBe(true);
      expect(fs.existsSync(path.join(pinArchDir, `backup-delivery-${ID2}.zip`))).toBe(true);

      // Recovery archive post-unlink fstatSync failure AFTER receipt unlink still records archive_unlinked + mutation_uncertain!
      const { recoverArchiveQuarantine, ARCHIVE_JOURNAL_LEAF, ARCHIVE_QUARANTINE_DIR_PREFIX } = require('../lib/backup-retention-apply');
      const { createBackupRetentionAuditStore } = require('../lib/backup-retention-audit');
      const slotDir = path.join(root, 'slot-dir'), slotSched = path.join(root, 'slot-sched'), slotAud = path.join(root, 'slot-aud');
      for (const d of [slotDir, slotSched, slotAud]) { fs.mkdirSync(d, { mode: 0o700 }); fs.chmodSync(d, 0o700); }
      const writeSlotPt = (id, at) => {
        const buf = buildValidSelectiveArchiveSync(id, { payload: id });
        const sha = crypto.createHash('sha256').update(buf).digest('hex');
        const zipPath = path.join(slotDir, `backup-delivery-${id}.zip`);
        const recPath = path.join(slotDir, `backup-delivery-${id}.receipt.json`);
        fs.writeFileSync(zipPath, buf, { mode: 0o600 });
        fs.writeFileSync(recPath, JSON.stringify({
          version: 1, attempt_id: id, destination: { id: 'dest-q' },
          source: { sha256: sha, bytes: buf.length, archive_version: 2, encryption: 'plain', job_id: 'job-sl' },
          verification: { outcome: 'verified', verified_at: at }
        }), { mode: 0o600 });
        return { zipPath, recPath, sha256: sha, timestamp_ms: Date.parse(at) };
      };
      const ptSlot = writeSlotPt(ID1, '2026-01-01T00:00:00.000Z');
      writeSlotPt(ID2, '2026-01-10T00:00:00.000Z');
      const qName = `${ARCHIVE_QUARANTINE_DIR_PREFIX}${'d'.repeat(32)}.d`, qPath = path.join(slotDir, qName);
      fs.mkdirSync(qPath, { mode: 0o700 }); fs.chmodSync(qPath, 0o700);
      const rSt = fs.lstatSync(ptSlot.recPath, { bigint: true }), zSt = fs.lstatSync(ptSlot.zipPath, { bigint: true });
      fs.renameSync(ptSlot.recPath, path.join(qPath, '1'.repeat(32)));
      fs.writeFileSync(path.join(slotDir, ARCHIVE_JOURNAL_LEAF), JSON.stringify({
        version: 1, state: 'retiring_point', apply_id: 'apply-slot',
        quarantine_dir: qName, quarantine_dir_ino: String(fs.lstatSync(qPath, { bigint: true }).ino),
        point_id: ID1, archive_prefix: 'backup-delivery', sha256: ptSlot.sha256,
        source_job_id: 'job-sl', cycle_id: null, timestamp_ms: ptSlot.timestamp_ms,
        receipt: { leaf: `backup-delivery-${ID1}.receipt.json`, dev: String(rSt.dev), ino: String(rSt.ino), size: Number(rSt.size), mtime_ns: String(rSt.mtimeNs), status: 'quarantining', quarantine_entry: '1'.repeat(32) },
        archive: { leaf: `backup-delivery-${ID1}.zip`, dev: String(zSt.dev), ino: String(zSt.ino), size: Number(zSt.size), mtime_ns: String(zSt.mtimeNs), status: 'live', quarantine_entry: null }
      }), { mode: 0o600 });
      let unlinkHits = 0, throwNextFstat = false;
      const slotFs = Object.assign(Object.create(fs), {
        unlinkSync: p => { const r = fs.unlinkSync(p); if (String(p).includes('/proc/self/fd/') && ++unlinkHits === 2) throwNextFstat = true; return r; },
        fstatSync: (fd, o) => { if (throwNextFstat) { throwNextFstat = false; throw Object.assign(new Error('EIO'), { code: 'EIO' }); } return fs.fstatSync(fd, o); }
      });
      let slotErr = null;
      try {
        await recoverArchiveQuarantine({
          destination: { id: 'dest-q', root: slotDir },
          openDestination: () => { const fd = fs.openSync(slotDir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY); return { fd, close: () => fs.closeSync(fd) }; },
          apply: true, restoreStagingDir: restDir, scheduleStateDir: slotSched,
          auditStore: createBackupRetentionAuditStore({ auditDir: slotAud }), fs: slotFs
        });
      } catch (e) { slotErr = e; }
      expect(slotErr).toMatchObject({ code: 'BACKUP_RETENTION_APPLY_PARTIAL', status: 503 });
      expect(slotErr.partialApply.scopes[0].reclaimed_bytes).toBe(Number(rSt.size) + Number(zSt.size));
      expect(slotErr.partialApply.scopes[0].failed_points[0]).toMatchObject({
        point_id: ID1, receipt_unlinked: true, archive_unlinked: true, mutation_uncertain: true,
        reclaimed_bytes: Number(rSt.size) + Number(zSt.size)
      });

      // Normal apply post-unlink fstatSync failure also preserves unlinked file size + mutationUncertain!
      const { openApplyDestinationRoot, unlinkPinnedArchivePointAsync } = require('../lib/backup-retention-apply');
      const jDir = path.join(root, 'j-fault-dir');
      fs.mkdirSync(jDir, { mode: 0o700 }); fs.chmodSync(jDir, 0o700);
      const jBuf = buildValidSelectiveArchiveSync(ID4, { payload: ID4 });
      const jSha = crypto.createHash('sha256').update(jBuf).digest('hex');
      const jZip = path.join(jDir, `backup-delivery-${ID4}.zip`), jRec = path.join(jDir, `backup-delivery-${ID4}.receipt.json`);
      fs.writeFileSync(jZip, jBuf, { mode: 0o600 });
      fs.writeFileSync(jRec, JSON.stringify({
        version: 1, attempt_id: ID4, destination: { id: 'dest-q' },
        source: { sha256: jSha, bytes: jBuf.length, archive_version: 2, encryption: 'plain', job_id: 'job-j' },
        verification: { outcome: 'verified', verified_at: '2026-01-02T00:00:00.000Z' }
      }), { mode: 0o600 });
      const jrSt = fs.lstatSync(jRec, { bigint: true }), jzSt = fs.lstatSync(jZip, { bigint: true });
      let jFault = false;
      const jFaultFs = Object.assign(Object.create(fs), {
        unlinkSync: p => { const r = fs.unlinkSync(p); if (String(p).includes('/proc/self/fd/')) jFault = true; return r; },
        fstatSync: (fd, o) => { if (jFault) { jFault = false; throw Object.assign(new Error('EIO'), { code: 'EIO' }); } return fs.fstatSync(fd, o); }
      });
      const sessJ = openApplyDestinationRoot({
        destination: { id: 'dest-q', root: jDir },
        openDestination: () => { const fd = fs.openSync(jDir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY); return { fd, close: () => fs.closeSync(fd) }; }
      });
      try {
        let jErr = null;
        try {
          await unlinkPinnedArchivePointAsync({
            fs: jFaultFs, session: sessJ, rootDev: sessJ.dev, uid: process.getuid(),
            point: {
              point_id: ID4, archive_prefix: 'backup-delivery', sha256: jSha,
              source_job_id: 'job-j', cycle_id: null, timestamp_ms: Date.parse('2026-01-02T00:00:00.000Z'),
              receipt_stat: jrSt, archive_stat: jzSt
            }
          });
        } catch (e) { jErr = e; }
        expect(jErr).toMatchObject({
          code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503,
          partialUnlink: true, receiptUnlinked: true, archiveUnlinked: false,
          reclaimedBytes: Number(jrSt.size), mutationUncertain: true
        });
      } finally { sessJ.close(); }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
