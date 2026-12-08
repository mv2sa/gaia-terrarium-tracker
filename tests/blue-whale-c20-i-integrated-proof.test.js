'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const Database = require('better-sqlite3');
const { createBlueWhaleC02aFixture, CREDENTIAL_DROP_CANARY } = require('./helpers/blue-whale-c02a-fixture');
const { createSelectiveBackupArchiveToFile } = require('../lib/backup-selective-export');
const { snapshotBaselineFiles } = require('../lib/backup-export');
const { listZipEntries, readZipEntryBuffer } = require('../lib/archive-helper');
const { readBackupManifest } = require('../lib/restore-preview');
const { restoreDla } = require('../lib/sensor-authority-dla');
const { openDlaReadOnly } = require('../lib/sensor-authority-dla/schema');
const { createPointIndex } = require('../lib/backup-recovery/descriptor');
const { REQUIRED_CATEGORIES, readCompletedRestoreJob } = require('../lib/backup-recovery/completed-job');
const { restoreJobPaths, writeRestoreJobRecord } = require('../lib/restore-jobs');
const { initializeRestoreMarker } = require('../lib/app-data-format-marker-core');
const { WIRE_FORMAT, AUTHORITY_FORMAT } = require('../lib/keeper-continuity-schema');
const { resolveRestoredInstallationContext } = require('../lib/server-wiring/restored-installation-group');
const { launchServer, stopServer, assertLoopbackListener } = require('./helpers/gaia-http-process');
const {
  createMemoryBackupDestinationJournal,
  prepareService,
  independentFileHash,
  deliveryPath,
  removeFixtureRoot
} = require('./helpers/backup-destinations-backend-fixture');

const ROOT_DIR = path.resolve(__dirname, '..');
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const jobId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const recoveryId = 'd'.repeat(32);

function privateDir(directory) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.chmodSync(directory, 0o700);
  return directory;
}

function privateFile(file, data) {
  privateDir(path.dirname(file));
  fs.writeFileSync(file, data, { mode: 0o600 });
}

function runCameraCli(args, expectFail = false) {
  const cliArgs = [
    '-I', '-S', '-B', '-c',
    'import sys; sys.path.insert(0, "."); from raw_camera_backup.cli import main; sys.exit(main(sys.argv[1:]))',
    ...args
  ];
  try {
    const stdout = execFileSync('python3', cliArgs, {
      cwd: ROOT_DIR,
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', TMPDIR: process.env.TMPDIR || '/tmp' },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30000
    });
    expect(expectFail).toBe(false);
    return JSON.parse(stdout);
  } catch (err) {
    expect(expectFail).toBe(true);
    expect(err.status).toBe(1);
    return JSON.parse(String(err.stderr || ''));
  }
}

function rootDevIno(target) {
  const st = fs.statSync(target, { bigint: true });
  return `${st.dev}:${st.ino}`;
}

function createExactFileArtifactProvider(filePath, sourceJobId, expectedSha256) {
  const st = fs.lstatSync(filePath);
  const identity = Object.freeze({
    dev: st.dev, ino: st.ino, uid: st.uid, mode: st.mode & 0o7777,
    nlink: st.nlink, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs
  });
  const metadata = Object.freeze({
    jobId: sourceJobId, sha256: expectedSha256, bytes: st.size,
    kind: 'plain', selection: null, archiveVersion: 2, identity
  });
  const provider = Object.freeze({
    acquire({ jobId: reqJobId, expectedSha256: reqSha, expectedBytes }) {
      if (reqJobId !== metadata.jobId || reqSha !== metadata.sha256 || expectedBytes !== metadata.bytes) {
        throw Object.assign(new Error('Source is unavailable.'), { code: 'BACKUP_DELIVERY_SOURCE_UNAVAILABLE' });
      }
      const stream = fs.createReadStream(filePath);
      let resolveClosed;
      const closed = new Promise(resolve => { resolveClosed = resolve; });
      stream.once('close', () => resolveClosed(Object.freeze({ closed: true })));
      let releasePromise;
      return Object.freeze({
        metadata,
        stream,
        closed,
        release() {
          if (releasePromise) return releasePromise;
          if (!stream.destroyed) stream.destroy();
          releasePromise = closed.then(() => Object.freeze({ closed: true, released: true }));
          return releasePromise;
        }
      });
    }
  });
  return { provider, metadata, stat: st };
}

async function awaitDeliveryTerminal(service, req, attemptId) {
  const terminal = new Set(['verified', 'failed', 'cancelled', 'completion-uncertain', 'reconciliation-required']);
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const result = await service.get(req, attemptId);
    if (terminal.has(result.status)) return result;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error('C09 destination attempt did not settle within 10s.');
}

async function buildDeliveredAllCategoryArchive() {
  const source = await createBlueWhaleC02aFixture();
  const c09List = [];
  let externalRoot = null;
  try {
    const registryPath = path.join(source.notesDir, 'terrariums.json');
    const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    for (const item of registry.terrariums) {
      if (item.id === 'terra') {
        item.has_camera = true;
        item.camera_prefix = 'terra_';
      }
    }
    fs.writeFileSync(registryPath, JSON.stringify(registry, null, 2), { mode: 0o600 });
    const baseline = {
      schema_version: 2, terrarium_id: 'terra', bioactive: false, plants: [], equipment: [],
      installation_timezone: 'Etc/UTC', provenance: { source: 'seed' }, residents: [],
      primary_resident_id: null, periods: []
    };
    baseline.context_epoch = require('../lib/occupancy-authority').contextEpoch(baseline);
    const baselineBytes = Buffer.from(JSON.stringify(baseline), 'utf8');
    privateFile(path.join(source.notesDir, 'terra', 'enclosure_baseline.json'), baselineBytes);

    // Seed real payloads in all six v2 portable categories:
    // core (config.json + baseline + registry), observations, reports, uploads, sensor_cache, sensor_authority.
    const configBytes = Buffer.from(JSON.stringify({ min_temp_c: 20, max_temp_c: 30 }), 'utf8');
    const reportBytes = Buffer.from(JSON.stringify({ generated_at: '2026-10-01T12:00:00.000Z', summary: 'c20i-diagnostic-snapshot' }), 'utf8');
    const uploadBytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('c20i-upload-photo'), Buffer.from([0xff, 0xd9])]);
    const sensorCacheBytes = Buffer.from('{"timestamp":"2026-09-30T10:00:00.000Z","probes":{"temp":{"temp_c":19.75}}}\n', 'utf8');
    privateFile(path.join(source.notesDir, 'terra', 'config.json'), configBytes);
    privateFile(path.join(source.notesDir, 'terra', 'diagnostics', '2026-10-01T12-00-00-000Z.json'), reportBytes);
    privateFile(path.join(source.notesDir, 'terra', 'photos', 'c20i-upload-sample.jpg'), uploadBytes);
    privateFile(path.join(source.notesDir, 'terra', 'sensors', '2026-09-30-sensors.jsonl'), sensorCacheBytes);

    const observation = {
      id: 'c20i-observation',
      timestamp: '2026-10-01T11:00:00.000Z',
      type: 'caretaker_note',
      note: 'c20i integrated historical note',
      resident_sighted: true,
      resident_confirmed: true
    };
    const candidateObservation = {
      id: 'c20i-candidate-only',
      timestamp: '2026-10-01T11:05:00.000Z',
      type: 'caretaker_note',
      note: 'c20i candidate only excluded',
      resident_sighted: true
    };
    privateFile(
      path.join(source.notesDir, 'terra', 'observations', '2026-10-01-observations.jsonl'),
      `${JSON.stringify(observation)}\n${JSON.stringify(candidateObservation)}\n`
    );

    const expectedCategoryFiles = {
      'terra/config.json': { bytes: configBytes, category: 'core' },
      'terra/enclosure_baseline.json': { bytes: baselineBytes, category: 'core' },
      'terra/diagnostics/2026-10-01T12-00-00-000Z.json': { bytes: reportBytes, category: 'reports' },
      'terra/photos/c20i-upload-sample.jpg': { bytes: uploadBytes, category: 'uploads' },
      'terra/sensors/2026-09-30-sensors.jsonl': { bytes: sensorCacheBytes, category: 'sensor_cache' }
    };

    const frameARel = '2026/09/30/terra_20260930120000.jpg';
    const frameBRel = '2026/10/01/terra_20261001120000.jpg';
    const frameABytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('c20i-raw-frame-a'), Buffer.from([0xff, 0xd9])]);
    const frameBBytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('c20i-raw-frame-b'), Buffer.from([0xff, 0xd9])]);
    const sourceTimelapse = privateDir(path.join(source.root, 'source-timelapse'));
    privateFile(path.join(sourceTimelapse, frameARel), frameABytes);
    privateFile(path.join(sourceTimelapse, frameBRel), frameBBytes);
    fs.utimesSync(path.join(sourceTimelapse, frameARel), new Date('2026-09-30T12:00:00.000Z'), new Date('2026-09-30T12:00:00.000Z'));
    fs.utimesSync(path.join(sourceTimelapse, frameBRel), new Date('2026-10-01T12:00:00.000Z'), new Date('2026-10-01T12:00:00.000Z'));

    const cutoff = '2026-10-02T00:00:00.000Z';
    const stagingZip = path.join(source.root, 'c20i-export.zip');
    await createSelectiveBackupArchiveToFile({
      notesDir: source.notesDir,
      registry,
      generatedAt: cutoff,
      selection: {
        format_version: 2,
        categories: ['core', 'observations', 'reports', 'uploads', 'sensor_cache', 'sensor_authority'],
        terrariums: registry.terrariums.map(item => item.id)
      },
      tmpPath: `${stagingZip}.tmp`,
      destPath: stagingZip,
      scratchDir: path.join(source.root, 'c20i-export-scratch'),
      ports: {
        sensorAuthorityArchiveEnabled: true,
        snapshotLogicalAuthorityForExport: source.snapshotProvider,
        Database,
        fs,
        snapshotBaselineFiles
      }
    });

    const zipBytes = fs.readFileSync(stagingZip);
    const zipSha256 = hash(zipBytes);
    const entries = await listZipEntries(zipBytes);
    expect(entries.some(e => e.name === 'backup-manifest.json')).toBe(true);
    expect(entries.some(e => e.name === 'sensor-authority/manifest.json')).toBe(true);
    expect(entries.some(e => /(?:\.sqlite|\.db|sensor_node_credentials)/i.test(e.name))).toBe(false);
    for (const entry of entries) {
      const content = await readZipEntryBuffer(zipBytes, entry.name);
      expect(content.includes(Buffer.from('SQLite format 3', 'ascii'))).toBe(false);
      expect(content.includes(Buffer.from(CREDENTIAL_DROP_CANARY, 'utf8'))).toBe(false);
      expect(content.includes(Buffer.from(source.root, 'utf8'))).toBe(false);
    }

    // Bind C09 metadata, stat identity, and read stream directly to the exact stagingZip file on disk.
    const c09JobId = '00000000-0000-4000-8000-000000000201';
    const fileArtifact = createExactFileArtifactProvider(stagingZip, c09JobId, zipSha256);
    const c09 = prepareService('c20i-all-category', zipBytes, {
      jobId: c09JobId,
      artifactProvider: fileArtifact.provider
    });
    c09List.push(c09);
    // Remove the helper's unused buffer copy immediately so C09 can only use stagingZip.
    fs.unlinkSync(c09.sourceProvider.sourcePath);
    const destStat = fs.lstatSync(c09.destination);
    const expectedRiskCondition = String(fileArtifact.stat.dev) === String(destStat.dev)
      ? 'same-filesystem' : 'different-filesystem-unverified';
    const preview = await c09.service.status(c09.req, {
      source_job_id: c09JobId,
      sha256: zipSha256,
      bytes: String(zipBytes.length)
    });
    expect(preview.destinations[0]).toMatchObject({
      state: 'available',
      independence: 'unverified',
      risk_condition: expectedRiskCondition
    });
    const accepted = await c09.service.create(c09.req, {
      ...c09.request(),
      risk_acknowledgement: { accepted: true, condition: expectedRiskCondition }
    });
    const complete = await awaitDeliveryTerminal(c09.service, c09.req, accepted.attempt_id);
    expect(complete).toMatchObject({
      status: 'verified',
      phase: 'complete',
      reconciliation_required: false,
      receipt: { version: 1, attempt_id: accepted.attempt_id, sha256: zipSha256, bytes: zipBytes.length }
    });
    const persistedAttempt = c09.journal.getAttempt(accepted.attempt_id);
    expect(String(persistedAttempt.sourceIdentity.dev)).toBe(String(fileArtifact.stat.dev));
    expect(String(persistedAttempt.sourceIdentity.ino)).toBe(String(fileArtifact.stat.ino));
    expect(persistedAttempt.riskCondition).toBe(expectedRiskCondition);
    const deliveredZipPath = deliveryPath(c09.destination, accepted.attempt_id, 'zip');
    expect(independentFileHash(deliveredZipPath)).toMatchObject({ bytes: zipBytes.length, sha256: zipSha256 });
    const receiptText = fs.readFileSync(deliveryPath(c09.destination, accepted.attempt_id, 'receipt.json'), 'utf8');
    const completeText = JSON.stringify(complete);
    expect(typeof c09.req.actor.sessionId).toBe('string');
    for (const forbidden of [c09.destination, stagingZip, c09.sourceProvider.sourcePath, source.root, c09.req.actor.sessionId, CREDENTIAL_DROP_CANARY]) {
      expect(receiptText).not.toContain(forbidden);
      expect(completeText).not.toContain(forbidden);
    }
    expect(receiptText).not.toMatch(/passphrase|sessionId|cookie/i);
    expect(c09.journal.holdsSourceJob(c09JobId)).toBe(false);

    externalRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'c20i-recovery-'));
    fs.chmodSync(externalRoot, 0o700);
    const c13RepoDir = privateDir(path.join(externalRoot, 'c13-camera-repo'));
    const backedUp = runCameraCli([
      'backup', '--source-dir', sourceTimelapse, '--dest', c13RepoDir,
      '--registry-file', registryPath, '--min-free-bytes', '0', '--min-free-inodes', '0'
    ]);
    expect(backedUp).toMatchObject({ ok: true, receipt: { status: 'VERIFIED_RAW_CAMERA_POINT', files: 2 } });
    expect(runCameraCli(['verify', '--dest', c13RepoDir, '--all'])).toMatchObject({ ok: true, hashes_verified: true });
    expect(runCameraCli(['status', '--dest', c13RepoDir])).toMatchObject({ ok: true, verified_point_count: 1 });

    // Destroy entire source workspace & stagingZip before clean-host recovery.
    const seriesId = source.generated.seriesId;
    const premapIdentity = { ...source.premapIdentity };
    const oldSourceRoot = source.root;
    await source.cleanup();
    expect(fs.existsSync(oldSourceRoot)).toBe(false);
    expect(fs.existsSync(stagingZip)).toBe(false);
    expect(fs.existsSync(c09.sourceProvider.sourcePath)).toBe(false);

    return {
      c09,
      c09List,
      externalRoot,
      c13RepoDir,
      deliveredZipPath,
      deliveredZipSha256: zipSha256,
      cutoff,
      seriesId,
      premapIdentity,
      observation,
      expectedCategoryFiles,
      frameARel,
      frameBRel,
      frameABytes,
      frameBBytes
    };
  } catch (err) {
    for (const c09 of c09List) {
      await c09.service.close().catch(() => {});
      c09.sourceProvider.close();
      removeFixtureRoot(c09.root);
    }
    if (externalRoot) fs.rmSync(externalRoot, { recursive: true, force: true });
    await source.cleanup().catch(() => {});
    throw err;
  }
}

async function materializeCleanHostFromArtifacts(bundle) {
  const cleanHost = privateDir(path.join(bundle.externalRoot, 'clean-host'));
  const paths = Object.fromEntries(Object.entries({
    notesDir: 'notes',
    profileDir: 'resident-profile-authority',
    timelapseDir: 'timelapse',
    authorityDir: 'sensor-authority',
    installationStateDir: 'evergreen-installation-state'
  }).map(([key, name]) => [key, privateDir(path.join(cleanHost, name))]));
  const historyRoot = privateDir(path.join(cleanHost, 'sensor-history'));
  privateDir(path.join(paths.notesDir, 'auth'));

  // Parse and validate manifest strictly from the C09-delivered destination ZIP bytes.
  const zip = fs.readFileSync(bundle.deliveredZipPath);
  const archiveSha256 = hash(zip);
  expect(archiveSha256).toBe(bundle.deliveredZipSha256);
  const manifest = await readBackupManifest(zip, { sensorAuthorityArchiveEnabled: true });
  const manifestByPath = new Map((manifest.files || []).map(item => [item.path, item]));
  expect(manifestByPath.get('notes/terrariums.json')).toMatchObject({ category: 'core' });
  expect(manifestByPath.get('notes/terra/observations/2026-10-01-observations.jsonl')).toMatchObject({ category: 'observations' });
  for (const [rel, spec] of Object.entries(bundle.expectedCategoryFiles)) {
    expect(manifestByPath.get(`notes/${rel}`)).toMatchObject({ category: spec.category });
  }
  expect(manifest.categories).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 'sensor_authority', status: 'included' })
  ]));

  const entries = await listZipEntries(zip);
  for (const entry of entries) {
    if (!entry.name.startsWith('notes/')) continue;
    const rel = entry.name.slice('notes/'.length);
    if (!rel || rel.endsWith('/')) continue;
    const expectedEntry = manifestByPath.get(entry.name);
    expect(expectedEntry).toBeDefined();
    const bytes = await readZipEntryBuffer(zip, entry.name);
    expect(bytes.length).toBe(expectedEntry.size);
    expect(hash(bytes)).toBe(expectedEntry.sha256);
    privateFile(path.join(paths.notesDir, rel), bytes);
  }
  for (const [rel, spec] of Object.entries(bundle.expectedCategoryFiles)) {
    expect(fs.readFileSync(path.join(paths.notesDir, rel))).toEqual(spec.bytes);
  }

  await restoreDla({
    manifest,
    readChunk: entry => readZipEntryBuffer(zip, entry),
    recoveryRoot: historyRoot,
    recoveryId,
    archiveSha256,
    jobId,
    fs,
    Database,
    protectedRoots: {
      authorityDir: paths.authorityDir,
      liveDir: paths.authorityDir,
      notesDir: paths.notesDir,
      authDir: path.join(paths.notesDir, 'auth'),
      mediaDir: paths.timelapseDir
    }
  });
  paths.historyDbPath = path.join(historyRoot, recoveryId, 'dla.sqlite');

  // Verify physical premap-excluded event and exclusion row survive in the restored DLA.
  const dla = openDlaReadOnly(paths.historyDbPath, { Database, fs });
  try {
    const premapRow = dla.prepare(
      'SELECT producer_id, generation_id, sequence, payload_hash, event_type FROM sensor_migration_premap_exclusions WHERE sequence=?'
    ).get(bundle.premapIdentity.sequence);
    expect(premapRow).toEqual({
      producer_id: bundle.premapIdentity.producer_id,
      generation_id: bundle.premapIdentity.generation_id,
      sequence: bundle.premapIdentity.sequence,
      payload_hash: bundle.premapIdentity.payload_hash,
      event_type: bundle.premapIdentity.event_type
    });
    const physicalExcluded = dla.prepare(
      'SELECT sequence, observed_at_utc FROM sensor_events WHERE producer_id=? AND generation_id=? AND sequence=?'
    ).get(bundle.premapIdentity.producer_id, bundle.premapIdentity.generation_id, bundle.premapIdentity.sequence);
    expect(physicalExcluded).toEqual({ sequence: bundle.premapIdentity.sequence, observed_at_utc: '2026-10-01T12:00:00.000Z' });
  } finally {
    dla.close();
  }

  // Reconstruct raw camera media strictly from C13 backup repo via C14 BEFORE marking job complete.
  const c14ScratchDir = privateDir(path.join(bundle.externalRoot, 'c14-scratch'));
  const staged = runCameraCli([
    'restore-stage', '--dest', bundle.c13RepoDir, '--scratch', c14ScratchDir,
    '--min-free-bytes', '0', '--min-free-inodes', '0'
  ]);
  expect(staged).toMatchObject({ ok: true, files: 2, hashes_verified: true, disjoint_inodes_verified: true, nlink_one_verified: true });
  expect(runCameraCli(['restore-verify', '--scratch', c14ScratchDir])).toMatchObject({ ok: true, files: 2, hashes_verified: true, nlink_one_verified: true });
  const preview = runCameraCli(['merge-preview', '--scratch', c14ScratchDir, '--target', paths.timelapseDir]);
  expect(preview).toMatchObject({ ok: true, can_apply: true, dry_run: true, summary: { to_add_count: 2, conflict_count: 0 } });
  const merged = runCameraCli([
    'merge-apply', '--scratch', c14ScratchDir, '--target', paths.timelapseDir,
    '--confirm-plan', preview.plan_sha256, '--min-free-bytes', '0', '--min-free-inodes', '0'
  ]);
  expect(merged).toMatchObject({ ok: true, already_completed: false, copied_files: 2, overwritten_files: 0, total_target_verified_files: 2 });
  const idempotent = runCameraCli([
    'merge-apply', '--scratch', c14ScratchDir, '--target', paths.timelapseDir,
    '--confirm-plan', preview.plan_sha256, '--min-free-bytes', '0', '--min-free-inodes', '0'
  ]);
  expect(idempotent).toMatchObject({ ok: true, already_completed: true, copied_files: 0, overwritten_files: 0, total_target_verified_files: 2 });
  expect(fs.readFileSync(path.join(paths.timelapseDir, bundle.frameARel))).toEqual(bundle.frameABytes);
  expect(fs.readFileSync(path.join(paths.timelapseDir, bundle.frameBRel))).toEqual(bundle.frameBBytes);
  expect(runCameraCli(['verify', '--dest', bundle.c13RepoDir, '--all'])).toMatchObject({ ok: true, hashes_verified: true });

  // Bind format-2 restore marker and completed restore job only after all category outputs are verified.
  const authorityBytes = await readZipEntryBuffer(zip, 'sensor-authority/manifest.json');
  const manifestBytes = await readZipEntryBuffer(zip, 'backup-manifest.json');
  const continuityBytes = Buffer.from(JSON.stringify({
    format: WIRE_FORMAT, version: 2, archive_scope: 'keeper_continuity', generated_at: bundle.cutoff, events: []
  }));
  privateFile(
    path.join(paths.notesDir, 'keeper-continuity', 'events.json'),
    JSON.stringify({ format: AUTHORITY_FORMAT, version: 1, events: [] })
  );
  const evidenceDir = path.join(paths.installationStateDir, 'recovery-evidence');
  for (const [name, bytes] of [
    ['backup-manifest.json', manifestBytes],
    ['sensor-authority-manifest.json', authorityBytes],
    ['keeper-continuity-events.json', continuityBytes]
  ]) {
    privateFile(path.join(evidenceDir, name), bytes);
  }
  initializeRestoreMarker({
    stateDir: paths.installationStateDir,
    restoreOperationId: jobId,
    pointBinding: archiveSha256,
    restoreInstant: bundle.cutoff
  });
  const rootIdentity = Object.fromEntries(Object.entries({
    notes: paths.notesDir,
    profile: paths.profileDir,
    timelapse: paths.timelapseDir,
    authority: paths.authorityDir,
    installationState: paths.installationStateDir
  }).map(([key, dir]) => {
    const st = fs.statSync(dir, { bigint: true });
    return [key, { dev: String(st.dev), ino: String(st.ino) }];
  }));
  const dlaRoot = manifest.sensor_authority.dla_root;
  const point = createPointIndex({
    pointId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    sourceCutoff: bundle.cutoff,
    nativeIds: { app: archiveSha256, media: staged.manifest_sha256 },
    manifestSha256: hash(manifestBytes)
  });
  const job = {
    id: jobId,
    sha256: archiveSha256,
    status: 'applied',
    recoveryId,
    dlaPublished: true,
    dlaCheckpoint: { phase: 'published', recoveryId, dlaRoot },
    sensorAuthorityResult: { recovery_id: recoveryId, dla_root: dlaRoot },
    sensorAuthorityManifestSha256: hash(authorityBytes),
    continuityEvidenceSha256: hash(continuityBytes),
    continuityPlan: { archive_scope: 'keeper_continuity', archive_sha256: hash(continuityBytes), event_count: 0 },
    categoryCheckpoints: Object.fromEntries(REQUIRED_CATEGORIES.map(category => [category, { phase: 'complete' }])),
    manualRecovery: {
      point,
      paths,
      completedCategories: [...REQUIRED_CATEGORIES],
      rootIdentity,
      historySha256: hash(fs.readFileSync(paths.historyDbPath))
    }
  };
  const jobStore = privateDir(path.join(bundle.externalRoot, 'restore-jobs'));
  const jobPath = restoreJobPaths(jobStore, jobId).recordPath;
  writeRestoreJobRecord(jobPath, job);
  expect(readCompletedRestoreJob({ jobPath, configuredPaths: paths, fs, Database }).status).toBe('applied');

  // Cross-root closure: every admitted directory root has a distinct device:inode identity.
  const admittedRoots = [
    bundle.c09.destination, bundle.c13RepoDir, c14ScratchDir,
    paths.notesDir, paths.profileDir, paths.timelapseDir,
    paths.authorityDir, paths.installationStateDir, historyRoot
  ].map(rootDevIno);
  expect(new Set(admittedRoots).size).toBe(admittedRoots.length);

  return { paths, jobPath, evidenceDir, c14ScratchDir };
}

test('BW-C20:I integrated all-category capture, C09 delivery, C13/C14 media recovery, clean-host HTTP startup, and cross-root closure', async () => {
  const bundle = await buildDeliveredAllCategoryArchive();
  let child, port, trap;
  const outbound = [];
  try {
    const { paths, jobPath } = await materializeCleanHostFromArtifacts(bundle);
    trap = http.createServer((req, res) => { outbound.push(req.url); res.writeHead(503); res.end(); });
    await new Promise(resolve => trap.listen(0, '127.0.0.1', resolve));
    const baseEnv = {
      PATH: process.env.PATH, NODE_PATH: process.env.NODE_PATH, HOME: bundle.externalRoot, TMPDIR: bundle.externalRoot,
      LANG: 'C.UTF-8', TZ: 'Etc/UTC', PORT: '0', BIND_HOST: '0.0.0.0',
      NOTES_DIR: paths.notesDir, RESIDENT_PROFILE_AUTHORITY_DIR: paths.profileDir,
      TIMELAPSE_DIR: paths.timelapseDir, SENSOR_AUTHORITY_DIR: paths.authorityDir,
      EVERGREEN_INSTALLATION_STATE_DIR: paths.installationStateDir, GAIA_RESTORED_JOB: jobPath,
      GAIA_RESTORED_HISTORY_DB: paths.historyDbPath, LOCAL_AUTH_ENABLED: '1',
      SENSOR_HISTORY_SOURCE: 'server', UPLOAD_STAGING_DIR: path.join(bundle.externalRoot, 'uploads'),
      PI_API_URL: `http://127.0.0.1:${trap.address().port}`
    };
    let cookie = '';
    async function call(url, { method = 'GET', body, authenticated = true } = {}) {
      return fetch(`http://127.0.0.1:${port}${url}`, {
        method, signal: AbortSignal.timeout(8000),
        headers: {
          ...(authenticated && cookie ? { Cookie: cookie } : {}),
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      });
    }
    async function json(url, options) {
      const response = await call(url, options);
      expect(response.status).toBe(200);
      return response.json();
    }
    const password = `C20i-${crypto.randomBytes(16).toString('hex')}!`;
    const credentials = { email: 'c20i-owner@example.test', password };
    async function login() {
      const response = await call('/api/auth/login', { method: 'POST', authenticated: false, body: credentials });
      expect(response.status).toBe(200);
      cookie = response.headers.getSetCookie().map(v => v.split(';')[0]).join('; ');
      expect(cookie).not.toBe('');
    }
    async function verifyAllCategoryReads() {
      const checks = await json('/api/setup-checks');
      expect(checks.readiness).toMatchObject({ historicalReadReady: true, liveIngestReady: false, hardwareReady: false });
      expect(checks.backupCutoff).toBe(bundle.cutoff);
      expect(JSON.stringify(checks)).toContain('HISTORICAL_RESTORED');

      const historyV1 = await json('/api/sensors/history?terrarium=terra&date=2026-09-30');
      expect(historyV1.some(r => r.timestamp === '2026-09-30T23:59:00.000Z' && r.probes.temp.temp_c === 22.25)).toBe(true);
      const excludedV1 = await json('/api/sensors/history?terrarium=terra&date=2026-10-01');
      expect(excludedV1.some(r => r.timestamp === '2026-10-01T12:00:00.000Z')).toBe(false);
      const historyV2 = await json('/api/sensors/history?terrarium=terra&date=2026-09-30&format=v2');
      expect(historyV2.contract_version).toBe('sensor-telemetry-v2');
      expect(historyV2.rows.some(r => r.readings[bundle.seriesId]?.temp_c === 22.25)).toBe(true);
      const excludedV2 = await json('/api/sensors/history?terrarium=terra&date=2026-10-01&format=v2');
      expect(excludedV2.contract_version).toBe('sensor-telemetry-v2');
      expect(excludedV2.rows.some(r => r.timestamp === '2026-10-01T12:00:00.000Z')).toBe(false);

      for (const version of ['v1', 'v2']) {
        const catalogue = await json(`/api/sensors/logical-series?format=${version}`);
        expect(catalogue.contract_version).toBe(`sensor-logical-series-browser-${version}`);
        expect(catalogue.series.some(s => s.series_id === bundle.seriesId)).toBe(true);
        const trends = await json(`/api/sensor-trends?terrarium=terra&format=${version}&range=1d&start=2026-09-30&end=2026-09-30&as_of=2026-09-30T23%3A59%3A59.000Z`);
        expect(trends.source).toBe('sensor_telemetry');
        if (version === 'v1') {
          expect(trends.metadata.source_policy).toBe('server_sensor_authority');
          expect(trends.buckets).toEqual(expect.arrayContaining([expect.objectContaining({ samples: 1, temp_c: 22.25 })]));
        } else {
          expect(trends.buckets.some(b => b.samples === 1 && b.probes[bundle.seriesId]?.temp_c === 22.25)).toBe(true);
        }
      }

      const observations = await json('/api/observations?terrarium=terra&date=2026-10-01');
      expect(observations).toContainEqual(expect.objectContaining({ note: bundle.observation.note }));
      expect(observations.some(item => item.note === 'c20i candidate only excluded')).toBe(false);
      expect(observations).toContainEqual(expect.objectContaining({
        type: 'camera_frame',
        image_url: `/api/images/timelapse/${bundle.frameBRel}?terrarium=terra`
      }));

      const report = await json('/api/reports?terrarium=terra&start=2026-09-30&end=2026-10-01');
      expect(report.contract_version).toBe('keeper-report-v1');
      expect(report.telemetry.summary.history_status).toBe('ok');
      const reportProbes = report.telemetry.summary.windows.flatMap(w => w.probes || []);
      expect(reportProbes).toEqual(expect.arrayContaining([
        expect.objectContaining({
          series_id: bundle.seriesId,
          name: 'Ambient Temperature',
          recorded_label: 'temp',
          metrics: expect.objectContaining({
            temp_c: expect.objectContaining({
              sample_count: 1,
              sample_stats: expect.objectContaining({ min: 22.25, max: 22.25, mean: 22.25 })
            })
          })
        })
      ]));
      expect(report.markdown).toContain(bundle.observation.note);
      expect(JSON.stringify(report)).not.toContain('19.75');
      expect(await json('/api/reports/latest?terrarium=terra')).toMatchObject({ status: 'absent' });

      const frameResp = await call(`/api/images/timelapse/${bundle.frameARel}?terrarium=terra`);
      expect(frameResp.status).toBe(200);
      expect(Buffer.from(await frameResp.arrayBuffer())).toEqual(bundle.frameABytes);

      for (const unknownUrl of ['/api/sensors/history?terrarium=unknown-c20i-habitat&date=2026-09-30', '/api/observations?terrarium=unknown-c20i-habitat']) {
        expect([400, 404]).toContain((await call(unknownUrl)).status);
      }
    }

    ({ child, port } = await launchServer(baseEnv));
    assertLoopbackListener(child, port);
    expect((await call('/api/baseline', { authenticated: false })).status).toBe(401);
    expect((await json('/api/auth/status', { authenticated: false })).configured).toBe(false);
    const setupBody = {
      setupToken: fs.readFileSync(path.join(paths.notesDir, 'setup-token.txt'), 'utf8').trim(),
      username: 'RecoveryOwner', ...credentials, confirmPassword: password
    };
    await json('/api/auth/setup', { method: 'POST', authenticated: false, body: setupBody });
    await login();
    await verifyAllCategoryReads();

    for (const [url, method, status, code] of [
      ['/api/node/v1/sensor-batches', 'POST', 503, 'RESTORED_MACHINE_UNAVAILABLE'],
      ['/api/cameras/terra/live', 'GET', 503, 'RESTORED_HARDWARE_UNAVAILABLE'],
      ['/api/reports?terrarium=terra', 'POST', 403, 'RESTORED_INSTALLATION_READ_ONLY'],
      ['/api/setup-checks/retest', 'POST', 403, 'RESTORED_INSTALLATION_READ_ONLY'],
      ['/api/observations', 'POST', 403, 'RESTORED_INSTALLATION_READ_ONLY']
    ]) {
      const response = await call(url, { method, ...(method === 'POST' ? { body: {} } : {}) });
      expect(response.status).toBe(status);
      expect((await response.json()).code).toBe(code);
    }
    expect(outbound).toEqual([]);

    await stopServer(child);
    child = null;
    ({ child, port } = await launchServer(baseEnv));
    assertLoopbackListener(child, port);
    expect((await json('/api/auth/status', { authenticated: false })).configured).toBe(true);
    expect((await call('/api/auth/setup', { method: 'POST', authenticated: false, body: setupBody })).status).toBe(409);
    await login();
    await verifyAllCategoryReads();
    expect(outbound).toEqual([]);
  } finally {
    await stopServer(child);
    if (trap) {
      trap.closeAllConnections();
      await new Promise(resolve => trap.close(resolve));
    }
    for (const c09 of bundle.c09List) {
      await c09.service.close().catch(() => {});
      c09.sourceProvider.close();
      removeFixtureRoot(c09.root);
    }
    fs.rmSync(bundle.externalRoot, { recursive: true, force: true });
  }
}, 90000);

test('BW-C20:I bounded seam failures fail closed across C09 delivery faults, C14 merge conflict, and tampered restore evidence', async () => {
  const bundle = await buildDeliveredAllCategoryArchive();
  try {
    const deliveredZipBytes = fs.readFileSync(bundle.deliveredZipPath);
    const corruptedZipBytes = Buffer.from(deliveredZipBytes);
    corruptedZipBytes[0] ^= 0xff;

    // 1. C09 source-digest mismatch on the actual generated archive fails closed with empty destination and released hold.
    const mismatch = prepareService('c20i-source-mismatch', deliveredZipBytes, { streamBytes: corruptedZipBytes });
    try {
      const accepted = await mismatch.service.create(mismatch.req, mismatch.request());
      const failed = await awaitDeliveryTerminal(mismatch.service, mismatch.req, accepted.attempt_id);
      expect(failed).toMatchObject({ status: 'failed', reconciliation_required: false, error: { code: 'BACKUP_DELIVERY_SOURCE_MISMATCH' } });
      expect(mismatch.journal.holdsSourceJob(mismatch.sourceProvider.metadata.jobId)).toBe(false);
      expect(fs.readdirSync(mismatch.destination)).toEqual([]);
    } finally {
      await mismatch.service.close();
      mismatch.sourceProvider.close();
      removeFixtureRoot(mismatch.root);
    }

    // 2. C09 post-publication uncertainty on the actual generated archive verifies published ZIP digest, absent receipt, and retained hold.
    const uncertainFix = prepareService('c20i-post-pub-uncertain', deliveredZipBytes, {
      now: Number.MAX_SAFE_INTEGER,
      journal: createMemoryBackupDestinationJournal()
    });
    try {
      const accepted = await uncertainFix.service.create(uncertainFix.req, uncertainFix.request());
      const uncertain = await awaitDeliveryTerminal(uncertainFix.service, uncertainFix.req, accepted.attempt_id);
      expect(uncertain).toMatchObject({
        status: 'completion-uncertain',
        reconciliation_required: true,
        error: { code: 'BACKUP_DELIVERY_COMPLETION_UNCERTAIN' },
        receipt: null
      });
      const publishedZip = deliveryPath(uncertainFix.destination, accepted.attempt_id, 'zip');
      expect(fs.existsSync(publishedZip)).toBe(true);
      expect(independentFileHash(publishedZip)).toMatchObject({ bytes: deliveredZipBytes.length, sha256: bundle.deliveredZipSha256 });
      expect(fs.existsSync(deliveryPath(uncertainFix.destination, accepted.attempt_id, 'receipt.json'))).toBe(false);
      expect(uncertainFix.journal.holdsSourceJob(uncertainFix.sourceProvider.metadata.jobId)).toBe(true);
    } finally {
      await uncertainFix.service.close();
      uncertainFix.sourceProvider.close();
      removeFixtureRoot(uncertainFix.root);
    }

    // 3. C14 merge conflict refusal (no overwrite, no partial merge of addable frameB) + cross-target journal mismatch.
    const { paths, jobPath, evidenceDir, c14ScratchDir } = await materializeCleanHostFromArtifacts(bundle);
    const conflictScratch = privateDir(path.join(bundle.externalRoot, 'c14-conflict-scratch'));
    expect(runCameraCli([
      'restore-stage', '--dest', bundle.c13RepoDir, '--scratch', conflictScratch,
      '--min-free-bytes', '0', '--min-free-inodes', '0'
    ])).toMatchObject({ ok: true, files: 2, hashes_verified: true });
    const conflictTarget = privateDir(path.join(bundle.externalRoot, 'conflict-target'));
    const conflictFile = path.join(conflictTarget, bundle.frameARel);
    privateFile(conflictFile, Buffer.from('existing-different-frame'));
    const conflictPreview = runCameraCli(['merge-preview', '--scratch', conflictScratch, '--target', conflictTarget]);
    expect(conflictPreview).toMatchObject({ ok: true, can_apply: false, summary: { conflict_count: 1, to_add_count: 1 } });
    const refused = runCameraCli([
      'merge-apply', '--scratch', conflictScratch, '--target', conflictTarget,
      '--confirm-plan', conflictPreview.plan_sha256, '--min-free-bytes', '0', '--min-free-inodes', '0'
    ], true);
    expect(refused).toEqual({ ok: false, code: 'MERGE_CONFLICTS' });
    expect(fs.readFileSync(conflictFile, 'utf8')).toBe('existing-different-frame');
    expect(fs.existsSync(path.join(conflictTarget, bundle.frameBRel))).toBe(false);
    expect(runCameraCli(['verify', '--dest', bundle.c13RepoDir, '--all'])).toMatchObject({ ok: true, hashes_verified: true });
    expect(runCameraCli([
      'merge-apply', '--scratch', c14ScratchDir, '--target', conflictTarget,
      '--confirm-plan', conflictPreview.plan_sha256, '--min-free-bytes', '0', '--min-free-inodes', '0'
    ], true)).toEqual({ ok: false, code: 'TARGET_MISMATCH' });

    // 4. Cross-category tampered restore evidence fails closed with exact error codes.
    const manifestPath = path.join(evidenceDir, 'backup-manifest.json');
    const originalManifest = fs.readFileSync(manifestPath);
    fs.writeFileSync(manifestPath, Buffer.concat([originalManifest, Buffer.from(' ')]), { mode: 0o600 });
    expect(() => readCompletedRestoreJob({ jobPath, configuredPaths: paths, fs, Database }))
      .toThrow(expect.objectContaining({ code: 'COMPLETED_RESTORE_EVIDENCE_MISMATCH' }));
    expect(() => resolveRestoredInstallationContext({
      env: { GAIA_RESTORED_JOB: jobPath, GAIA_RESTORED_HISTORY_DB: paths.historyDbPath, LOCAL_AUTH_ENABLED: '1' },
      configuredPaths: paths, fs, Database
    })).toThrow(expect.objectContaining({ code: 'COMPLETED_RESTORE_EVIDENCE_MISMATCH' }));

    fs.writeFileSync(manifestPath, originalManifest, { mode: 0o600 });
    expect(readCompletedRestoreJob({ jobPath, configuredPaths: paths, fs, Database }).status).toBe('applied');
    const originalDla = fs.readFileSync(paths.historyDbPath);
    fs.writeFileSync(paths.historyDbPath, Buffer.concat([originalDla, Buffer.from('tamper')]), { mode: 0o600 });
    expect(() => readCompletedRestoreJob({ jobPath, configuredPaths: paths, fs, Database }))
      .toThrow(expect.objectContaining({ code: 'COMPLETED_RESTORE_DLA_HASH_MISMATCH' }));
    expect(() => resolveRestoredInstallationContext({
      env: { GAIA_RESTORED_JOB: jobPath, GAIA_RESTORED_HISTORY_DB: paths.historyDbPath, LOCAL_AUTH_ENABLED: '1' },
      configuredPaths: paths, fs, Database
    })).toThrow(expect.objectContaining({ code: 'COMPLETED_RESTORE_DLA_HASH_MISMATCH' }));
  } finally {
    for (const c09 of bundle.c09List) {
      await c09.service.close().catch(() => {});
      c09.sourceProvider.close();
      removeFixtureRoot(c09.root);
    }
    fs.rmSync(bundle.externalRoot, { recursive: true, force: true });
  }
}, 90000);
