'use strict';

const {
  TIMELAPSE_CONTRACT,
  checkPathState,
  statusRank,
  overallStatus,
  storageChecks,
  timelapseStorageCheck,
  terrariumSetupChecks,
  normalizeSmtpCheck,
  buildSetupChecks
} = require('../lib/setup-checks');

function fakeFs(writable = new Set(), readable = new Set()) {
  return {
    constants: { W_OK: 2, R_OK: 4 },
    accessSync(targetPath, mode) {
      const table = mode === 2 ? writable : readable;
      if (!table.has(targetPath)) {
        const err = new Error('no access');
        err.code = 'EACCES';
        throw err;
      }
    }
  };
}

describe('setup-checks', () => {
  test('checks path access through injected fs implementation', () => {
    const fsImpl = fakeFs(new Set(['/writable']), new Set(['/readable']));
    expect(checkPathState(fsImpl, '/writable', fsImpl.constants.W_OK)).toBe(true);
    expect(checkPathState(fsImpl, '/missing', fsImpl.constants.W_OK)).toBe(false);
  });

  test('computes status ranking and overall status conservatively', () => {
    expect(statusRank('ok')).toBe(0);
    expect(statusRank('unknown')).toBe(1);
    expect(overallStatus()).toBe('ok');
    expect(overallStatus([{ status: 'ok' }, { status: 'warning' }, { status: 'info' }])).toBe('warning');
    expect(overallStatus([{ status: 'error' }, { status: 'warning' }])).toBe('error');
    expect(overallStatus(null)).toBe('ok');
  });

  test('builds storage checks without exposing raw paths in summaries', () => {
    const checks = storageChecks({
      notesDir: '/notes',
      timelapseDir: '/timelapse',
      publicDir: '/public',
      generatedMediaDir: '/public/timelapse',
      registryFileExists: false,
      fsImpl: fakeFs(new Set(['/notes', '/public/timelapse']), new Set(['/timelapse']))
    });
    expect(checks.map(check => check.status)).toEqual(['ok', 'ok', 'ok', 'info']);
    expect(checks.map(check => check.summary).join(' ')).not.toContain('/notes');
    expect(checks.find(check => check.id === 'storage-timelapse')).toMatchObject({
      timelapse_contract: TIMELAPSE_CONTRACT,
      runtime_path_configured: true,
      docker_host_upload_root_configured: false
    });
    expect(storageChecks({
      notesDir: '/notes',
      publicDir: '/public',
      fsImpl: fakeFs(new Set(['/notes', '/public/timelapse']))
    }).find(check => check.id === 'storage-public')).toMatchObject({ status: 'ok' });
  });

  test('surfaces missing storage as setup warnings/errors, not animal status', () => {
    const checks = storageChecks({ fsImpl: fakeFs() });
    expect(checks.map(check => check.status)).toEqual(['error', 'info', 'warning', 'info']);
    expect(storageChecks().map(check => check.id)).toEqual(['storage-notes', 'storage-timelapse', 'storage-public', 'registry']);
    expect(timelapseStorageCheck()).toMatchObject({
      status: 'info',
      runtime_path_configured: false
    });
  });

  test('describes the timelapse upload contract without leaking configured paths', () => {
    const readableWithHost = timelapseStorageCheck({
      timelapseDir: '/container/timelapse',
      timelapseHostDir: '/private/camera/uploads',
      fsImpl: fakeFs(new Set(), new Set(['/container/timelapse']))
    });
    expect(readableWithHost).toMatchObject({
      status: 'ok',
      timelapse_contract: TIMELAPSE_CONTRACT,
      runtime_path_configured: true,
      docker_host_upload_root_configured: true
    });
    expect(readableWithHost.summary).toContain('TIMELAPSE_HOST_DIR');
    expect(readableWithHost.summary).toContain('TIMELAPSE_DIR/YYYY/MM/DD');
    expect(JSON.stringify(readableWithHost)).not.toContain('/private/camera/uploads');

    const unreadableWithHost = timelapseStorageCheck({
      timelapseDir: '/container/missing',
      timelapseHostDir: '/private/camera/uploads',
      fsImpl: fakeFs()
    });
    expect(unreadableWithHost).toMatchObject({ status: 'warning' });
    expect(unreadableWithHost.summary).toContain('mounts TIMELAPSE_HOST_DIR to TIMELAPSE_DIR');
    expect(JSON.stringify(unreadableWithHost)).not.toContain('/container/missing');

    const unreadableRuntimeOnly = timelapseStorageCheck({
      timelapseDir: '/container/missing',
      fsImpl: fakeFs()
    });
    expect(unreadableRuntimeOnly).toMatchObject({ status: 'warning' });
    expect(unreadableRuntimeOnly.summary).toContain('Point TIMELAPSE_DIR');
  });

  test('builds capability-aware terrarium checks', () => {
    const terrariums = terrariumSetupChecks([
      { id: 'primary', name: 'Primary', has_camera: true, has_sensors: true },
      { id: 'manual', has_camera: false, has_sensors: false }
    ], { timelapseReadable: true, piApiConfigured: false });
    expect(terrariums[0]).toMatchObject({
      terrarium_id: 'primary',
      status: 'warning'
    });
    expect(terrariums[0].capability_checks[0]).toMatchObject({ capability: 'camera', status: 'ok' });
    expect(terrariums[0].capability_checks[1].summary).toContain('PI_API_URL is not configured');
    expect(terrariums[1]).toMatchObject({ terrarium_id: 'manual', status: 'info' });
    const cameraMissing = terrariumSetupChecks([{ id: 'cam', has_camera: true, has_sensors: false }], { timelapseReadable: false, piApiConfigured: false });
    expect(cameraMissing[0].capability_checks[0]).toMatchObject({ status: 'warning' });
    expect(cameraMissing[0].capability_checks[0].summary).toContain('TIMELAPSE_DIR is not readable');
    expect(terrariumSetupChecks()).toEqual([]);
    expect(terrariumSetupChecks(null)).toEqual([]);
  });

  test('uses per-terrarium freshness evidence when available', () => {
    const terrariums = terrariumSetupChecks([
      { id: 'primary', name: 'Primary', has_camera: true, has_sensors: true }
    ], {
      timelapseReadable: true,
      piApiConfigured: true,
      capabilityEvidence: {
        primary: {
          camera: { status: 'warning', summary: 'No matching frame in 24h.' },
          sensors: { status: 'ok', summary: 'Cached reading within 30m.' }
        }
      }
    });

    expect(terrariums[0].capability_checks[0]).toMatchObject({ status: 'warning', summary: 'No matching frame in 24h.' });
    expect(terrariums[0].capability_checks[1]).toMatchObject({ status: 'ok', summary: 'Cached reading within 30m.' });
  });

  test('surfaces ambiguous camera prefix configuration in setup and diagnostic snapshots', () => {
    const terrariums = [
      { id: 'prefix-less' },
      { id: 'north', has_camera: true, camera_prefix: 'north' }
    ];
    const checks = terrariumSetupChecks(terrariums, {
      timelapseReadable: true,
      piApiConfigured: false
    });
    expect(checks[0].capability_checks[0]).toMatchObject({
      status: 'error',
      code: 'CAMERA_PREFIX_REQUIRED',
      camera_status: {
        status: 'configuration_error',
        missingPrefixOwnerIds: ['prefix-less']
      }
    });
    expect(checks[1].capability_checks[0]).toMatchObject({ status: 'ok' });

    const snapshot = buildSetupChecks({ terrariums, fsImpl: fakeFs() });
    expect(snapshot.overall_status).toBe('error');
    expect(snapshot.terrariums[0].capability_checks[0].code).toBe('CAMERA_PREFIX_REQUIRED');

    const duplicateSnapshot = buildSetupChecks({
      terrariums: [
        { id: 'arbitrary-one', has_camera: true, camera_prefix: 'North' },
        { id: 'arbitrary-two', has_camera: true, camera_prefix: 'north' }
      ],
      fsImpl: fakeFs()
    });
    expect(duplicateSnapshot.overall_status).toBe('error');
    expect(duplicateSnapshot.terrariums.map(item => item.capability_checks[0]))
      .toEqual([
        expect.objectContaining({
          status: 'error',
          code: 'CAMERA_PREFIX_REQUIRED',
          camera_status: expect.objectContaining({
            ambiguousOwnerIds: ['arbitrary-one', 'arbitrary-two']
          })
        }),
        expect.objectContaining({ status: 'error', code: 'CAMERA_PREFIX_REQUIRED' })
      ]);
  });

  test('normalizes SMTP checks into setup-check status language', () => {
    expect(normalizeSmtpCheck()).toMatchObject({ status: 'info', missing: [] });
    expect(normalizeSmtpCheck({ severity: 'ok', missing: [] })).toMatchObject({ status: 'ok', missing: [] });
    expect(normalizeSmtpCheck({ severity: 'warning', missing: ['SMTP_HOST'] })).toMatchObject({ status: 'warning', missing: ['SMTP_HOST'] });
    expect(normalizeSmtpCheck({})).toMatchObject({ status: 'info', missing: [] });
  });

  test('legacy AI status is ignored and cannot alter retained health ranking or leak metadata', () => {
    const options = {
      notesDir: '/notes', timelapseDir: '/frames', publicDir: '/public', registryFileExists: true,
      fsImpl: fakeFs(new Set(['/notes', '/public/timelapse']), new Set(['/frames'])),
      smtpCheck: { severity: 'ok' }, now: '2026-01-01T00:00:00.000Z'
    };
    const expected = buildSetupChecks(options);
    expect(expected.overall_status).toBe('ok');
    expect(buildSetupChecks({ ...options, aiStatus: {
      status: 'error', error: 'private-error', provider_statuses: [{ status: 'error', provider: 'retired' }],
      provider_attempts: [{ prompt: 'private-prompt', images: ['private-image'] }]
    } })).toEqual(expected);
    const legacy = { ...options };
    Object.defineProperty(legacy, 'aiStatus', { enumerable: true, get: () => ({
      get status() { throw new Error('Retired AI status must not be inspected'); }
    }) });
    expect(buildSetupChecks(legacy)).toEqual(expected);
    expect(buildSetupChecks({ ...options, smtpCheck: { severity: 'warning' } }).overall_status).toBe('warning');
    expect(buildSetupChecks({ ...options, fsImpl: fakeFs() }).overall_status).toBe('error');
    for (const name of ['aiStatusCheck', 'sanitizeProviderStatuses', 'sanitizeOracleAttemptSummaries']) {
      expect(require('../lib/setup-checks')).not.toHaveProperty(name);
    }
  });

  test('builds a passive setup validation payload', () => {
    const payload = buildSetupChecks({
      notesDir: '/notes',
      timelapseDir: '/timelapse',
      timelapseHostDir: '/host/private/timelapse',
      publicDir: '/public',
      generatedMediaDir: '/public/timelapse',
      registryFileExists: true,
      terrariums: [{ id: 'primary', has_camera: true, has_sensors: true }],
      piApiUrl: 'http://pi.local:8080',
      aiStatus: { status: 'error', error: 'raw failure' },
      smtpCheck: { severity: 'warning', summary: 'SMTP partial', missing: ['SMTP_FROM'] },
      now: '2026-01-01T00:00:00.000Z',
      fsImpl: fakeFs(new Set(['/notes', '/public/timelapse']), new Set(['/timelapse']))
    });
    expect(payload).toMatchObject({
      generated_at: '2026-01-01T00:00:00.000Z',
      source: 'passive_setup_validation',
      live_checks_performed: false,
      overall_status: 'warning'
    });
    expect(payload.global_checks.map(check => check.id)).toEqual([
      'storage-notes', 'storage-timelapse', 'storage-public', 'registry', 'smtp-email-recovery'
    ]);
    expect(payload.global_checks.find(check => check.id === 'storage-timelapse')).toMatchObject({
      timelapse_contract: TIMELAPSE_CONTRACT,
      docker_host_upload_root_configured: true
    });
    expect(payload.terrariums[0].capability_checks[1].summary).toContain('press Retest to contact the Pi');
    expect(JSON.stringify(payload)).not.toContain('raw failure');
    expect(JSON.stringify(payload)).not.toContain('/host/private/timelapse');
    expect(buildSetupChecks()).toMatchObject({
      source: 'passive_setup_validation',
      live_checks_performed: false,
      overall_status: 'error',
      terrariums: []
    });
  });
});
