'use strict';

const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const request = require('supertest');
const Database = require('better-sqlite3');
const { createBackupSensorRetentionService } = require('../lib/services/backup-sensor-retention');
const { createBackupSensorRetentionRouter, errorCode, statusFor, sendFailure } = require('../routes/backup-sensor-retention');
const { decideApplicationAccess } = require('../lib/application-authorization');
const { createAuthorizationGate } = require('../lib/middleware/authorization-gate');
const {
  createSensorRetentionFixture,
  exportVerifiedProofArchive,
  snapshotDirectoryHashes
} = require('./helpers/sensor-retention-preview-fixture');

const URL = '/api/backup/retention/sensor-preview';
const BODY = { policy: { older_than_iso: '2025-06-01T00:00:00.000Z' } };
const OWNER = { id: 'owner', role: 'owner' };
const ACTOR = { userId: 'owner', sessionId: 'session', authorityRevision: 1 };
const NOW = Date.parse('2026-01-01T00:00:00.000Z');
const TERRARIUMS = [
  { id: 'paludarium-north', name: 'Paludarium North', role: 'animal' },
  { id: 'vivarium-west', name: 'Vivarium West', role: 'animal' }
];
const DESTINATIONS = [{ id: 'dest-a', label: 'NAS', state: 'available' }];

function baseDeps(extra = {}) {
  return {
    getOwner: req => (req.user?.role === 'owner' && !req.user.disabled ? ACTOR : null),
    isOwnerLive: actor => actor.userId === 'owner',
    now: () => NOW,
    sensorAuthorityConfig: { enabled: true, runtimeSchema: 'v10', dbPath: '/ignored.db' },
    loadRegistry: () => ({ terrariums: TERRARIUMS }),
    getRegistryTerrariums: reg => reg.terrariums,
    destinationConfig: { snapshot: () => ({ enabled: true, state: 'available', destinations: DESTINATIONS }) },
    inspectActiveRestoreAnchorsFn: async () => ({ ok: true, appAnchors: [], appFailClosedReason: null }),
    inspectScheduleAndDeliveryAnchorsFn: () => ({}),
    inspectAuthorityFn: async () => ({ status: 'empty', schema_version: 10, maintenance_lock_active: false, migration_state: 'none', series: [] }),
    inspectProofDestinationFn: async ({ destination }) => ({
      destination: { destination_id: destination.id, destination_label: destination.label, status: 'empty', fail_closed_reason: null, verified_proofs: 0, unverified_proofs: 0 },
      verifiedProofs: [],
      unverifiedProofs: []
    }),
    ...extra
  };
}

function appFor(service, gateOptions) {
  const app = express();
  app.use(express.json());
  if (gateOptions) {
    app.use((req, _res, next) => { req.auth = { user: gateOptions.user }; next(); });
    app.use(createAuthorizationGate({
      localAuthEnabled: () => gateOptions.localAuthEnabled,
      isDemoScope: () => gateOptions.isDemoScope
    }));
  }
  app.use(createBackupSensorRetentionRouter({ service }));
  return app;
}

describe('backup sensor retention service', () => {
  test('requires owner authority dependencies', () => {
    expect(() => createBackupSensorRetentionService()).toThrow(TypeError);
    expect(() => createBackupSensorRetentionService({ getOwner: () => ACTOR })).toThrow(TypeError);
    expect(() => createBackupSensorRetentionService({ isOwnerLive: () => true })).toThrow(TypeError);
  });

  test.each([() => NaN, () => -1, () => { throw new Error('clock'); }])('invalid clock fails closed', async now => {
    await expect(createBackupSensorRetentionService(baseDeps({ now })).previewDirect(BODY))
      .rejects.toMatchObject({ code: 'BACKUP_SENSOR_RETENTION_PREVIEW_UNAVAILABLE', status: 503 });
  });

  test.each([
    [{}, {}],
    [{ user: { ...OWNER, disabled: true } }, {}],
    [{ user: { id: 'k', role: 'keeper' } }, {}],
    [{ user: OWNER }, { getOwner: () => { throw new Error('private'); } }],
    [{ user: OWNER }, { isOwnerLive: () => { throw new Error('private'); } }]
  ])('rejects missing, disabled, keeper, or failing authority', async (req, overrides) => {
    await expect(createBackupSensorRetentionService(baseDeps(overrides)).preview(req, BODY))
      .rejects.toMatchObject({ code: 'BACKUP_SENSOR_RETENTION_AUTHORITY_REQUIRED', status: 403 });
  });

  test('rechecks live owner after scan and rejects changed session/revision/revocation', async () => {
    const isOwnerLive = jest.fn().mockReturnValueOnce(true).mockReturnValueOnce(false);
    await expect(createBackupSensorRetentionService(baseDeps({ isOwnerLive })).preview({ user: OWNER }, BODY))
      .rejects.toMatchObject({ code: 'BACKUP_SENSOR_RETENTION_AUTHORITY_REQUIRED', status: 403 });
    expect(isOwnerLive).toHaveBeenCalledTimes(2);

    for (const field of ['userId', 'sessionId', 'authorityRevision']) {
      const changed = { ...ACTOR, [field]: field === 'authorityRevision' ? 2 : 'other' };
      const getOwner = jest.fn().mockReturnValueOnce(ACTOR).mockReturnValueOnce(changed);
      await expect(createBackupSensorRetentionService(baseDeps({ getOwner })).preview({ user: OWNER }, BODY))
        .rejects.toMatchObject({ code: 'BACKUP_SENSOR_RETENTION_AUTHORITY_REQUIRED', status: 403 });
    }
  });

  test('single-flight blocks concurrent owner, checks unauthorized first, and releases on completion/error', async () => {
    const service = createBackupSensorRetentionService(baseDeps());
    const first = service.preview({ user: OWNER }, BODY);
    await expect(service.preview({ user: OWNER }, BODY))
      .rejects.toMatchObject({ code: 'BACKUP_SENSOR_RETENTION_PREVIEW_UNAVAILABLE', status: 503 });
    await expect(service.preview({}, BODY))
      .rejects.toMatchObject({ code: 'BACKUP_SENSOR_RETENTION_AUTHORITY_REQUIRED', status: 403 });
    await expect(first).resolves.toMatchObject({ read_only: true, apply_supported: false });
    await expect(service.preview({ user: OWNER }, {})).rejects.toMatchObject({ code: 'BACKUP_SENSOR_RETENTION_INVALID_POLICY' });
    await expect(service.preview({ user: OWNER }, BODY)).resolves.toMatchObject({ read_only: true });
  });

  test('refuses unknown explicit terrariums and missing/broken registry without fallback', async () => {
    const service = createBackupSensorRetentionService(baseDeps());
    await expect(service.previewDirect({ ...BODY, terrarium_ids: ['nonexistent-tank'] }))
      .rejects.toMatchObject({ code: 'BACKUP_SENSOR_RETENTION_UNKNOWN_TERRARIUM', status: 400 });
    await expect(service.previewDirect({ ...BODY, pinned_series: [{ terrarium_id: 'nonexistent-tank', label: 'temp' }] }))
      .rejects.toMatchObject({ code: 'BACKUP_SENSOR_RETENTION_UNKNOWN_TERRARIUM', status: 400 });
    await expect(createBackupSensorRetentionService(baseDeps({ loadRegistry: null })).previewDirect(BODY))
      .rejects.toMatchObject({ code: 'BACKUP_SENSOR_RETENTION_PREVIEW_UNAVAILABLE', status: 503 });
    await expect(createBackupSensorRetentionService(baseDeps({ loadRegistry: () => { throw new Error('corrupt'); } })).previewDirect(BODY))
      .rejects.toMatchObject({ code: 'BACKUP_SENSOR_RETENTION_PREVIEW_UNAVAILABLE', status: 503 });
    await expect(createBackupSensorRetentionService(baseDeps({ getRegistryTerrariums: () => null })).previewDirect(BODY))
      .rejects.toMatchObject({ code: 'BACKUP_SENSOR_RETENTION_PREVIEW_UNAVAILABLE', status: 503 });
  });

  test('handles disabled/misconfigured authority, invalid destination config, and restore/journal/schedule fences', async () => {
    // Disabled authority -> not_configured
    const notCfg = await createBackupSensorRetentionService(baseDeps({
      sensorAuthorityConfig: { enabled: false }
    })).previewDirect(BODY);
    expect(notCfg.status).toBe('not_configured');

    // Non-v10 schema or missing dbPath or throwing config getter -> fail closed
    expect((await createBackupSensorRetentionService(baseDeps({
      sensorAuthorityConfig: { enabled: true, runtimeSchema: 'v9', dbPath: '/a' }
    })).previewDirect(BODY)).fail_closed_reason).toBe('authority_schema_invalid');
    expect((await createBackupSensorRetentionService(baseDeps({
      sensorAuthorityConfig: { enabled: true, runtimeSchema: 'v10', dbPath: '' }
    })).previewDirect(BODY)).fail_closed_reason).toBe('authority_db_unreadable');
    expect((await createBackupSensorRetentionService(baseDeps({
      sensorAuthorityConfig: () => { throw new Error('secret'); }
    })).previewDirect(BODY)).fail_closed_reason).toBe('authority_db_unreadable');

    // Invalid destination config (both state and throwing snapshot) fails closed
    expect((await createBackupSensorRetentionService(baseDeps({
      destinationConfig: { snapshot: () => ({ state: 'invalid-configuration' }) }
    })).previewDirect(BODY)).fail_closed_reason).toBe('destination_config_invalid');
    expect((await createBackupSensorRetentionService(baseDeps({
      destinationConfig: { snapshot: () => { throw new Error('bad config'); } }
    })).previewDirect(BODY)).fail_closed_reason).toBe('destination_config_invalid');

    // Disabled destinationConfig produces empty proof inventory (and fails closed for older events)
    const disabledDest = await createBackupSensorRetentionService(baseDeps({
      destinationConfig: { snapshot: () => ({ enabled: false }) }
    })).previewDirect(BODY);
    expect(disabledDest.proof_inventory.destinations_inspected).toBe(0);

    // Proof destination budget overflow propagates inventory_budget_exceeded globally
    expect((await createBackupSensorRetentionService(baseDeps({
      inspectProofDestinationFn: async ({ destination }) => ({
        destination: { destination_id: destination.id, status: 'inventory_budget_exceeded', fail_closed_reason: 'inventory_budget_exceeded', verified_proofs: 0, unverified_proofs: 0 },
        verifiedProofs: [],
        unverifiedProofs: []
      })
    })).previewDirect(BODY)).fail_closed_reason).toBe('inventory_budget_exceeded');

    // Explicit unavailable destination_id fails closed
    expect((await createBackupSensorRetentionService(baseDeps()).previewDirect({
      ...BODY, destination_ids: ['dest-missing']
    })).fail_closed_reason).toBe('proof_inventory_unhealthy');

    // Explicit destination failing closed -> proof_inventory_unhealthy
    expect((await createBackupSensorRetentionService(baseDeps({
      inspectProofDestinationFn: async ({ destination }) => ({
        destination: { destination_id: destination.id, status: 'corrupt_proof_inventory', fail_closed_reason: 'corrupt_proof_inventory', verified_proofs: 0, unverified_proofs: 1 },
        verifiedProofs: [],
        unverifiedProofs: [{ proof_id: 'bad', reason: 'archive_sha256_mismatch' }]
      })
    })).previewDirect({ ...BODY, destination_ids: ['dest-a'] })).fail_closed_reason).toBe('proof_inventory_unhealthy');

    // Active restore anchor, restore unreadable, journal unavailable, schedule unavailable, active schedule
    expect((await createBackupSensorRetentionService(baseDeps({
      inspectActiveRestoreAnchorsFn: async () => ({ ok: true, appAnchors: ['job-1'], appFailClosedReason: null })
    })).previewDirect(BODY)).fail_closed_reason).toBe('active_restore_anchor');
    expect((await createBackupSensorRetentionService(baseDeps({
      inspectActiveRestoreAnchorsFn: async () => ({ ok: false, appAnchors: [], appFailClosedReason: 'active_restore_state_unreadable' })
    })).previewDirect(BODY)).fail_closed_reason).toBe('active_restore_state_unreadable');
    expect((await createBackupSensorRetentionService(baseDeps({
      inspectScheduleAndDeliveryAnchorsFn: () => ({ destinationJournalUnavailable: true })
    })).previewDirect(BODY)).fail_closed_reason).toBe('journal_unavailable');
    expect((await createBackupSensorRetentionService(baseDeps({
      inspectScheduleAndDeliveryAnchorsFn: () => ({ scheduleUnavailable: true })
    })).previewDirect(BODY)).fail_closed_reason).toBe('schedule_journal_unavailable');
    expect((await createBackupSensorRetentionService(baseDeps({
      inspectScheduleAndDeliveryAnchorsFn: () => ({ scheduleActiveRunUnresolved: true })
    })).previewDirect(BODY)).fail_closed_reason).toBe('active_scheduled_run_in_progress');
    expect((await createBackupSensorRetentionService(baseDeps({
      inspectScheduleAndDeliveryAnchorsFn: () => ({ deliveryAnchors: ['attempt-1'], scheduleActiveRunUnresolved: false })
    })).previewDirect(BODY)).fail_closed_reason).toBe('active_delivery_in_progress');
    expect((await createBackupSensorRetentionService(baseDeps({
      inspectScheduleAndDeliveryAnchorsFn: () => ({ scheduleAppAnchors: ['cycle-1'], scheduleActiveRunUnresolved: false })
    })).previewDirect(BODY)).fail_closed_reason).toBe('active_scheduled_run_in_progress');
  });
});

describe('backup sensor retention router, central authorization, and live end-to-end HTTP', () => {
  const roots = [];
  afterEach(() => {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  test('validates factory deps, maps error codes safely without path leaks, and sets private no-store', async () => {
    expect(() => createBackupSensorRetentionRouter()).toThrow(TypeError);
    expect(() => createBackupSensorRetentionRouter({ serviceDeps: baseDeps() })).not.toThrow();

    const okRes = await request(appFor({ preview: async (_req, body) => ({ read_only: true, body }) })).post(URL).send(BODY);
    expect(okRes.status).toBe(200);
    expect(okRes.headers['cache-control']).toBe('private, no-store');

    for (const [code, status, copy] of [
      ['BACKUP_SENSOR_RETENTION_AUTHORITY_REQUIRED', 403, 'Owner authorization is required.'],
      ['BACKUP_SENSOR_RETENTION_INVALID_POLICY', 400, 'The sensor retention policy is invalid.'],
      ['BACKUP_SENSOR_RETENTION_INVALID_INPUT', 400, 'The sensor retention preview request is invalid.'],
      ['BACKUP_SENSOR_RETENTION_UNKNOWN_TERRARIUM', 400, 'Unknown terrarium identifier.'],
      ['BACKUP_SENSOR_RETENTION_PREVIEW_UNAVAILABLE', 503, 'The sensor retention preview is unavailable.'],
      ['RAW_INTERNAL_SECRET', 503, 'The sensor retention preview is unavailable.']
    ]) {
      const res = await request(appFor({
        preview: async () => { throw Object.assign(new Error('/private/secret/path'), { code }); }
      })).post(URL).send(BODY);
      expect(res.status).toBe(status);
      expect(res.body).toEqual({
        code: status === 503 ? 'BACKUP_SENSOR_RETENTION_PREVIEW_UNAVAILABLE' : code,
        error: copy
      });
      expect(JSON.stringify(res.body)).not.toContain('/private/secret/path');
      expect(statusFor(code)).toBe(status);
    }

    expect(errorCode(null)).toBe('');
    expect(errorCode({ code: 42 })).toBe('');
    expect(errorCode(Object.create({ code: 'BACKUP_SENSOR_RETENTION_INVALID_INPUT' }))).toBe('');
    expect(errorCode(Object.defineProperty({}, 'code', { get() { throw new Error('boom'); } }))).toBe('');
    const destroy = jest.fn();
    expect(sendFailure({ headersSent: true, destroy }, null)).toBeUndefined();
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(sendFailure({ headersSent: true }, null)).toBeUndefined();
  });

  test.each([
    [OWNER, true, false, 200],
    [{ id: 'keeper', role: 'keeper' }, true, false, 403],
    [OWNER, true, true, 403],
    [null, true, false, 403],
    [OWNER, false, false, 403],
    [{ ...OWNER, disabled: true }, true, false, 403],
    [{ ...OWNER, id: ' ' }, true, false, 403]
  ])('central gate and direct authorization agree (%#)', async (user, localAuthEnabled, isDemoScope, status) => {
    const decision = decideApplicationAccess({ method: 'POST', path: URL, user, localAuthEnabled, isDemoScope });
    expect(decision.allowed).toBe(status === 200);
    const res = await request(appFor({ preview: async () => ({ read_only: true }) },
      { user, localAuthEnabled, isDemoScope })).post(URL).send(BODY);
    expect(res.status).toBe(status);
    expect(res.headers['cache-control']).toBe(status === 200 ? 'private, no-store' : 'no-store');
  });

  test('real SQLite + DLA proof HTTP preview yields, enforces shared deadline, leaks zero paths, and mutates zero DB bytes', async () => {
    const fixture = createSensorRetentionFixture({ walMode: true });
    roots.push(fixture.root);
    await exportVerifiedProofArchive(fixture, { destinationId: 'dest-a', scheduled: true });
    const beforeHashes = snapshotDirectoryHashes(fixture.authorityDir);

    let yields = 0;
    const events = [];
    const service = createBackupSensorRetentionService({
      Database,
      now: () => NOW,
      getOwner: req => (req.auth?.user?.role === 'owner' ? ACTOR : null),
      isOwnerLive: () => true,
      sensorAuthorityConfig: { enabled: true, runtimeSchema: 'v10', dbPath: fixture.dbPath },
      loadRegistry: () => fixture.registry,
      getRegistryTerrariums: reg => reg.terrariums,
      restoreStagingDir: fixture.restoreDir,
      destinationConfig: {
        snapshot: () => ({ enabled: true, state: 'available', destinations: [{ id: 'dest-a', label: 'NAS', state: 'available', root: fixture.destDir }] }),
        openDestination: () => {
          const fd = fs.openSync(fixture.destDir, 'r');
          return { fd, close: () => fs.closeSync(fd) };
        }
      },
      yieldEvery: 1,
      yieldSliceMs: 10000,
      yieldFn: () => new Promise(resolve => setImmediate(() => { yields++; resolve(); }))
    });

    const app = appFor(service, { user: OWNER, localAuthEnabled: true, isDemoScope: false });
    const firstPromise = request(app).post(URL).send(BODY).then(res => { events.push('preview-done'); return res; });
    await expect(service.preview({}, BODY)).rejects.toMatchObject({ code: 'BACKUP_SENSOR_RETENTION_AUTHORITY_REQUIRED', status: 403 });
    events.push('unauth-resolved');
    const first = await firstPromise;
    const second = await request(app).post(URL).send(BODY);

    expect(first.status).toBe(200);
    expect(first.headers['cache-control']).toBe('private, no-store');
    expect(first.body).toMatchObject({
      read_only: true,
      apply_supported: false,
      automatic_deletion_enabled: false,
      status: 'ok',
      totals: { terrariums_inspected: 2, candidate_events: 7 }
    });
    expect(first.body.preview_digest).toBe(second.body.preview_digest);
    expect(JSON.stringify(first.body)).not.toContain(fixture.root);
    expect(yields).toBeGreaterThan(5);
    expect(events).toEqual(['unauth-resolved', 'preview-done']);

    // Unknown terrarium over HTTP returns 400
    const unknownRes = await request(app).post(URL).send({ ...BODY, terrarium_ids: ['unknown-enclosure'] });
    expect(unknownRes.status).toBe(400);
    expect(unknownRes.body.code).toBe('BACKUP_SENSOR_RETENTION_UNKNOWN_TERRARIUM');

    // Shared deadline overflow returns fail_closed with inventory_budget_exceeded
    let tick = NOW;
    const expiredService = createBackupSensorRetentionService({
      Database,
      now: () => { tick += 500; return tick; },
      maxDurationMs: 100,
      getOwner: () => ACTOR,
      isOwnerLive: () => true,
      sensorAuthorityConfig: { enabled: true, runtimeSchema: 'v10', dbPath: fixture.dbPath },
      loadRegistry: () => fixture.registry,
      getRegistryTerrariums: reg => reg.terrariums,
      restoreStagingDir: fixture.restoreDir,
      destinationConfig: {
        snapshot: () => ({ enabled: true, state: 'available', destinations: [{ id: 'dest-a', label: 'NAS', state: 'available', root: fixture.destDir }] }),
        openDestination: () => {
          const fd = fs.openSync(fixture.destDir, 'r');
          return { fd, close: () => fs.closeSync(fd) };
        }
      }
    });
    const expired = await expiredService.preview({ auth: { user: OWNER } }, BODY);
    expect(expired.status).toBe('fail_closed');
    expect(expired.fail_closed_reason).toBe('inventory_budget_exceeded');
    expect(expired.totals.candidate_events).toBe(0);

    // Active restore lock in restoreStagingDir fences HTTP preview globally
    const restoreJobId = '00000000-0000-4000-8000-000000000042';
    fs.writeFileSync(path.join(fixture.restoreDir, 'restore.lock'), JSON.stringify({ jobId: restoreJobId }), { mode: 0o600 });
    fs.writeFileSync(path.join(fixture.restoreDir, `restore-job-${restoreJobId}.json`), JSON.stringify({
      id: restoreJobId, status: 'staging', sha256: 'a'.repeat(64)
    }), { mode: 0o600 });
    const fenced = await request(app).post(URL).send(BODY);
    expect(fenced.status).toBe(200);
    expect(fenced.body.status).toBe('fail_closed');
    expect(fenced.body.fail_closed_reason).toBe('active_restore_anchor');
    expect(fenced.body.totals.candidate_events).toBe(0);

    expect(snapshotDirectoryHashes(fixture.authorityDir)).toEqual(beforeHashes);
  }, 15000);
});
