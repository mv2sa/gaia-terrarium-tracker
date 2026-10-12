'use strict';

// Blue Whale BW-03 route -> REAL exporter limit/error surface (Oracle Gate 1 M2/M3a/M3c).
//
// Unlike tests/routes-backup-v2-export-jobs.test.js (which injects an error object and asserts the
// route's serializer), these tests wire the route's `createBackupArchiveToFile` dependency to the
// ACTUAL selective-v2 exporter with injected test-only ports, so a real ZIP is built (or a real
// quota failure occurs) and the full pipeline -> job.error serialization is exercised end to end.
//
// Proves:
//  - M2: a real preflight quota failure's measured, sanitized category/terrarium breakdown reaches
//    the public job error (err.details is populated by makeQuotaError).
//  - M3a: a real archive that overruns the shared upload cap fails the job with
//    BACKUP_V2_LIMIT_EXCEEDED `limit: 'archive_size'`, a compressed `archive_bytes`, and the
//    uncompressed `total_bytes` kept distinct.
//  - M3c: a real unrepresentable captured registry number fails the job with
//    REGISTRY_NUMBER_NOT_REPRESENTABLE and a sanitized structural pointer, naming no numeric value.

const {
  createSelectiveBackupArchiveToFile
} = require('../lib/backup-selective-export');
const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');

const {
  fs,
  path,
  notesDir,
  cleanTestDir,
  resetFixtures,
  mountedBackup
} = createRoutesBackupFixtures('temp_routes_backup_v2_real_limit_errors');

beforeEach(() => {
  resetFixtures();
});

afterAll(() => {
  cleanTestDir();
});

// Drives a queued export job to its terminal state. The route schedules the runner through
// setImmediateFn; we collect each scheduled task and await it, so the runner's own real
// setImmediate awaits resolve on the event loop while we hold the drain loop.
async function drainScheduled(scheduled) {
  let task = scheduled.shift();
  while (task) {
    await task();
    task = scheduled.shift();
  }
}

function realExporterDeps(quotaRules) {
  const scheduled = [];
  const deps = {
    setImmediateFn: fn => { scheduled.push(fn); },
    createBackupArchiveToFile: args => createSelectiveBackupArchiveToFile({
      ...args,
      selection: args.selectionPlan,
      ports: {
        snapshotBaselineFiles: require('../lib/backup-export').snapshotBaselineFiles,
        quotaRules
      }
    })
  };
  return { deps, scheduled };
}

async function createJobAndSettle(client, scheduled, body) {
  const res = await client.post('/api/backup/export/jobs').send(body);
  await drainScheduled(scheduled);
  return res;
}

describe('POST /api/backup/export/jobs with the real selective exporter', () => {
  test('M2: a real quota failure surfaces the measured sanitized breakdown on the public job error', async () => {
    const { deps, scheduled } = realExporterDeps({ maxFileBytes: 1024 * 1024, maxTotalBytes: 8 });
    const { client } = mountedBackup(deps);

    const res = await createJobAndSettle(client, scheduled, {
      format_version: 2,
      terrariums: ['primary'],
      categories: ['core', 'uploads']
    });
    expect(res.status).toBe(202);

    const jobRes = await client.get(`/api/backup/export/jobs/${res.body.job_id}`);
    expect(jobRes.status).toBe(200);
    expect(jobRes.body.status).toBe('failed');
    expect(jobRes.body.error.code).toBe('BACKUP_V2_LIMIT_EXCEEDED');
    expect(jobRes.body.error.details.total_bytes).toBeGreaterThan(0);

    // Measured, nonzero category and terrarium totals are present (not the zeros the pre-fix
    // route produced) and only ever name the selected primary terrarium / selected categories.
    const totals = jobRes.body.error.details;
    expect(totals.category_totals.core).toBeGreaterThan(0);
    expect(totals.category_totals.uploads).toBeGreaterThan(0);
    expect(totals.terrarium_totals.primary).toBeGreaterThan(0);

    // No unselected terrarium id, no host path, no raw private value.
    const serialized = JSON.stringify(jobRes.body.error);
    expect(serialized).not.toContain('camera-off');
    expect(serialized).not.toContain(notesDir);
    expect(serialized).not.toContain('excluded.jpg');
    expect(serialized).not.toContain('keeper.jpg');
  });

  test('M3a: a real archive overrunning the shared upload cap fails with archive_size and leaves no ready file', async () => {
    const { deps, scheduled } = realExporterDeps({
      maxFileBytes: 1024 * 1024,
      maxTotalBytes: 1024 * 1024,
      maxArchiveBytes: 64
    });
    const { client, deps: builtDeps, router } = mountedBackup(deps);

    const res = await createJobAndSettle(client, scheduled, {
      format_version: 2,
      terrariums: ['primary'],
      categories: ['core', 'uploads']
    });
    expect(res.status).toBe(202);

    const jobRes = await client.get(`/api/backup/export/jobs/${res.body.job_id}`);
    expect(jobRes.status).toBe(200);
    expect(jobRes.body.status).toBe('failed');
    expect(jobRes.body.error.code).toBe('BACKUP_V2_LIMIT_EXCEEDED');
    expect(jobRes.body.error.limit).toBe('archive_size');
    expect(jobRes.body.error.details.archive_bytes).toBeGreaterThan(64);
    // total_bytes stays the uncompressed captured total, distinct from the compressed archive.
    expect(jobRes.body.error.details.total_bytes).not.toBe(jobRes.body.error.details.archive_bytes);

    // The owned ready archive is deleted; the fixture source files are untouched.
    const job = builtDeps.backupExportJobs.get(res.body.job_id);
    expect(job.pendingCleanupPaths.length).toBe(0);
    const readyPath = path.join(router.backupExportStagingDir, `backup-export-${res.body.job_id}.zip`);
    expect(fs.existsSync(readyPath)).toBe(false);
    expect(fs.readFileSync(path.join(notesDir, 'primary', 'photos', 'keeper.jpg'), 'utf8')).toBe('photo');
  });

  test('M3c: a real unrepresentable registry number fails with a sanitized structural pointer', async () => {
    // Replace the fixture registry file with raw bytes carrying 2^53+1 (parses as a lossy number,
    // but the export's exactness guard must reject it before any ready archive exists).
    fs.writeFileSync(
      path.join(notesDir, 'terrariums.json'),
      '{"terrariums":[{"id":"primary","name":"Primary Habitat","role":"animal","has_camera":true,"has_sensors":true,"camera_prefix":"primary","metrics":{"max":9007199254740993}},{"id":"camera-off","name":"Camera Off","role":"animal","has_camera":false,"has_sensors":false}]}'
    );

    const { deps, scheduled } = realExporterDeps();
    const { client } = mountedBackup(deps);

    const res = await createJobAndSettle(client, scheduled, {
      format_version: 2,
      terrariums: ['primary'],
      categories: ['core']
    });
    expect(res.status).toBe(202);

    const jobRes = await client.get(`/api/backup/export/jobs/${res.body.job_id}`);
    expect(jobRes.status).toBe(200);
    expect(jobRes.body.status).toBe('failed');
    expect(jobRes.body.error.code).toBe('REGISTRY_NUMBER_NOT_REPRESENTABLE');
    expect(jobRes.body.error.pointer).toContain('/terrariums/0/metrics/max');
    // No numeric literal leaks into the public error.
    expect(JSON.stringify(jobRes.body.error)).not.toContain('9007199254740993');
  });
});
