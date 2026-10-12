'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  acquireOperation,
  readJournal,
  transitionJournal
} = require('../scripts/evergreen/update-journal');
const {
  beginMigrationBoundary,
  beginRecoveryBoundary,
  assertRecoveryConfirmation,
  runMigrationAction,
  recoverFromBackupAction,
  activateEnvironment,
  verifyComposeBinding,
  perform
} = require('../scripts/evergreen-cutover-operation');
const { renderFormat2Marker } = require('../scripts/evergreen/app-data-format-marker');
const { copyPreimages } = require('../scripts/evergreen/migration-recovery');

const roots = [];
afterEach(() => roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true })));

function tempDir(prefix = 'cutover-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(dir);
  fs.chmodSync(dir, 0o700);
  return dir;
}

function fixture() {
  const base = tempDir('cutover-fixture-');
  const stateDir = path.join(base, 'state');
  const notesDir = path.join(base, 'notes');
  const markerDir = path.join(base, 'marker');
  fs.mkdirSync(stateDir, { mode: 0o700 });
  fs.mkdirSync(notesDir, { mode: 0o700 });
  fs.mkdirSync(markerDir, { mode: 0o700 });

  const instant = '2026-08-19T12:00:00.000Z';
  const operationId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const planSha256 = '9'.repeat(64);

  const rendered = renderFormat2Marker({
    operationId,
    migrationInstant: instant,
    planSha256
  });

  const identities = {
    source_image_id: `sha256:${'1'.repeat(64)}`,
    target_image_ref: `ghcr.io/mv2sa/gaia-terrarium-tracker@sha256:${'2'.repeat(64)}`,
    old_image_archive_sha256: '3'.repeat(64),
    environment_sha256: '4'.repeat(64),
    compose_sha256: '5'.repeat(64),
    pi_baseline_sha256: '6'.repeat(64),
    release_version: '2.1.12',
    release_revision: '7'.repeat(40),
    authority_state: 'disabled',
    operation_config_sha256: '8'.repeat(64)
  };

  const migration = {
    required: true,
    state: 'planned',
    plan_sha256: planSha256,
    preimage_sha256: 'a'.repeat(64),
    output_sha256: 'b'.repeat(64),
    preimage_manifest_sha256: 'e'.repeat(64),
    marker_preimage_sha256: null,
    instant
  };

  const operation = acquireOperation({ stateDir, operationId, identities, migration });

  transitionJournal({
    stateDir,
    token: operation.token,
    phase: 'verified',
    nextAction: 'run-migration',
    identities: {
      notes_backup_sha256: 'c'.repeat(64),
      evidence_manifest_sha256: 'd'.repeat(64)
    }
  });

  return { base, stateDir, notesDir, markerDir, token: operation.token, operationId, planSha256, instant, rendered };
}

test('durable migration boundary sets in-progress and incompatible before any migration command', () => {
  const value = fixture();
  const journal = readJournal({ stateDir: value.stateDir });
  const next = beginMigrationBoundary({ stateDir: value.stateDir, token: value.token, journal });
  expect(next).toMatchObject({
    incompatible_writes: true,
    migration: { state: 'in_progress' },
    next_action: 'run-migration'
  });
  expect(readJournal({ stateDir: value.stateDir }).completed_steps).toContain('migration-boundary');
});

test('migration boundary is idempotent and refuses an unrelated state', () => {
  const value = fixture();
  const first = beginMigrationBoundary({
    stateDir: value.stateDir,
    token: value.token,
    journal: readJournal({ stateDir: value.stateDir })
  });
  expect(beginMigrationBoundary({ stateDir: value.stateDir, token: value.token, journal: first })).toBe(first);
  expect(() =>
    beginMigrationBoundary({
      stateDir: value.stateDir,
      token: value.token,
      journal: { ...first, migration: { ...first.migration, state: 'verified' } }
    })
  ).toThrow('not resumable');
});

test('recovery journals its boundary before restore and can resolve from recovering', () => {
  const value = fixture();
  const migrated = beginMigrationBoundary({
    stateDir: value.stateDir,
    token: value.token,
    journal: readJournal({ stateDir: value.stateDir })
  });
  expect(beginRecoveryBoundary({ stateDir: value.stateDir, token: value.token, journal: migrated, apply: false })).toBe(migrated);
  expect(readJournal({ stateDir: value.stateDir }).phase).toBe('verified');
  const recovering = beginRecoveryBoundary({ stateDir: value.stateDir, token: value.token, journal: migrated, apply: true });
  expect(recovering).toMatchObject({ phase: 'recovering', next_action: 'restore-backup' });
  const verifying = transitionJournal({
    stateDir: value.stateDir,
    token: value.token,
    phase: 'recovering',
    nextAction: 'verify-recovery'
  });
  expect(beginRecoveryBoundary({ stateDir: value.stateDir, token: value.token, journal: verifying, apply: true })).toBe(verifying);
  expect(
    transitionJournal({
      stateDir: value.stateDir,
      token: value.token,
      phase: 'resolved',
      nextAction: 'none',
      migration: { state: 'recovered' }
    }).phase
  ).toBe('resolved');
});

test('recovery confirmation is supplied after backup and binds journaled evidence', () => {
  const value = fixture();
  const journal = transitionJournal({
    stateDir: value.stateDir,
    token: value.token,
    phase: 'verified',
    nextAction: 'run-migration',
    identities: { evidence_manifest_sha256: 'd'.repeat(64) },
    migration: { preimage_manifest_sha256: 'e'.repeat(64) }
  });
  const confirmation = {
    operationId: journal.operation_id,
    evidenceSha256: journal.identities.evidence_manifest_sha256
  };
  expect(assertRecoveryConfirmation(confirmation, journal)).toBe(true);
  expect(() => assertRecoveryConfirmation({ ...confirmation, evidenceSha256: '0'.repeat(64) }, journal)).toThrow('does not match');
  expect(() => assertRecoveryConfirmation(undefined, journal)).toThrow('does not match');
});

test('post-migration action generates fresh ACL plan, journals plan hash before setfacl, and verifies probe', () => {
  const value = fixture();
  const journal = beginMigrationBoundary({ stateDir: value.stateDir, token: value.token, journal: readJournal({ stateDir: value.stateDir }) });

  // Create a note baseline to be replaced during migration
  const baselineFile = path.join(value.notesDir, 'terrariums.json');
  fs.writeFileSync(baselineFile, '{"original":true}\n', { mode: 0o600 });

  const run = jest.fn(() => {
    // Simulate atomic replacement of terrariums.json (new inode)
    const tempFile = path.join(value.notesDir, 'terrariums.json.tmp');
    fs.writeFileSync(tempFile, '{"migrated":true}\n', { mode: 0o600 });
    fs.renameSync(tempFile, baselineFile);
    return JSON.stringify({
      applied: true,
      state: 'verified',
      operation_id: journal.operation_id,
      migration_plan_sha256: journal.migration.plan_sha256,
      migration_instant: journal.migration.instant,
      notes_dir: value.notesDir
    });
  });

  const probe = jest.fn();
  const config = {
    stateDir: value.stateDir,
    preflight: { notesDir: value.notesDir },
    ownership: {
      sharedRoots: [value.notesDir],
      privateRoots: []
    },
    migrationCommand: { command: 'migrate' },
    targetProbe: { config: { requireMarker: true } }
  };

  const next = runMigrationAction({ config, journal, token: value.token, run, probe });

  expect(probe).toHaveBeenCalledWith(
    expect.objectContaining({
      expectedMigration: false,
      spec: expect.objectContaining({ config: expect.objectContaining({ requireMarker: false }) })
    })
  );
  expect(next.next_action).toBe('initialize-marker');
  expect(next.migration.marker_output_sha256).toBe(value.rendered.sha256);
  expect(next.completed_steps).toContain('post-migration-acl');

  // Verify post-migration plan file exists with -post-migration suffix and 0600 permissions
  const planFile = path.join(value.stateDir, `ownership-acl-plan-${journal.operation_id}-post-migration.json`);
  expect(fs.existsSync(planFile)).toBe(true);
  expect(fs.statSync(planFile).mode & 0o777).toBe(0o600);
});

test('post-migration action resumes cleanly from apply-post-migration-acl and rejects altered plan', () => {
  const value = fixture();
  const journal = beginMigrationBoundary({ stateDir: value.stateDir, token: value.token, journal: readJournal({ stateDir: value.stateDir }) });

  const baselineFile = path.join(value.notesDir, 'terrariums.json');
  fs.writeFileSync(baselineFile, '{"migrated":true}\n', { mode: 0o600 });

  const run = jest.fn();
  const probe = jest.fn();
  const config = {
    stateDir: value.stateDir,
    preflight: { notesDir: value.notesDir },
    ownership: {
      sharedRoots: [value.notesDir],
      privateRoots: []
    },
    migrationCommand: { command: 'migrate' },
    targetProbe: { config: { requireMarker: true } }
  };

  // Simulate crash right after journal transition to apply-post-migration-acl
  const postOperationId = `${journal.operation_id}-post-migration`;
  const postPlanFile = path.join(value.stateDir, `ownership-acl-plan-${postOperationId}.json`);
  const { planSharedAcl } = require('../scripts/evergreen/ownership-migration');
  const plan = planSharedAcl({ roots: [value.notesDir], privateRoots: [] });
  fs.writeFileSync(postPlanFile, `${JSON.stringify(plan)}\n`, { mode: 0o600 });

  const inAclJournal = transitionJournal({
    stateDir: value.stateDir,
    token: value.token,
    phase: 'verified',
    nextAction: 'apply-post-migration-acl',
    identities: { post_migration_acl_plan_sha256: plan.plan_sha256 },
    migration: { post_migration_acl_plan_sha256: plan.plan_sha256 }
  });

  // Resume should succeed without running migration command again
  const resumed = runMigrationAction({ config, journal: inAclJournal, token: value.token, run, probe });
  expect(run).not.toHaveBeenCalled();
  expect(probe).toHaveBeenCalled();
  expect(resumed.next_action).toBe('initialize-marker');

  // If persisted plan file has mismatched hash on resume, fail closed
  fs.writeFileSync(postPlanFile, `${JSON.stringify({ ...plan, plan_sha256: '0'.repeat(64) })}\n`, { mode: 0o600 });
  expect(() =>
    runMigrationAction({ config, journal: inAclJournal, token: value.token, run, probe })
  ).toThrow('differs');
});

test('recoverFromBackupAction replaces request marker expectation with journal marker_output_sha256', () => {
  const value = fixture();
  const journal = beginMigrationBoundary({ stateDir: value.stateDir, token: value.token, journal: readJournal({ stateDir: value.stateDir }) });

  // Setup preimages and bundle
  const outputDir = path.join(value.base, 'preflight-output');
  const bundle = path.join(outputDir, 'migration-preimages');
  fs.mkdirSync(outputDir, { mode: 0o700 });

  fs.writeFileSync(path.join(value.notesDir, 'terrariums.json'), '{"original":true}\n');
  fs.writeFileSync(path.join(value.markerDir, 'app-data-format.json'), '{"schema_version":1,"app_data_format_version":1,"initialized_at":"2026-08-01T00:00:00.000Z"}\n');

  const copied = copyPreimages({
    notesDir: value.notesDir,
    stateDir: value.markerDir,
    registry: { terrariums: [] },
    destination: bundle,
    operationId: journal.operation_id,
    evidenceSha256: journal.identities.operation_config_sha256
  });

  // Transition journal to verified with preimage manifest hash and marker_output_sha256
  const verifiedJournal = transitionJournal({
    stateDir: value.stateDir,
    token: value.token,
    phase: 'verified',
    nextAction: 'initialize-marker',
    identities: {
      evidence_manifest_sha256: journal.identities.evidence_manifest_sha256
    },
    migration: {
      state: 'verified',
      preimage_manifest_sha256: copied.manifest_sha256,
      marker_preimage_sha256: copied.entries.find(e => e.path === 'app-data-format.json').sha256,
      marker_output_sha256: value.rendered.sha256
    },
    incompatibleWrites: true
  });

  // Simulate migration wrote replacement terrariums.json and format-2 marker
  fs.writeFileSync(path.join(value.notesDir, 'terrariums.json'), '{"migrated":true}\n');
  fs.writeFileSync(path.join(value.markerDir, 'app-data-format.json'), value.rendered.bytes);

  const checkpointFile = path.join(value.stateDir, 'recovery-checkpoint.json');
  const recoveryAclManifestFile = path.join(value.stateDir, 'recovery-acl-manifest.json');

  const config = {
    stateDir: value.stateDir,
    markerStateDir: value.markerDir,
    preflight: { notesDir: value.notesDir, outputDir },
    ownership: {
      sharedRoots: [value.notesDir],
      privateRoots: [{ root: value.markerDir }]
    },
    // Pass WRONG request marker prediction in config.recoveryExpectedOutputs to verify it is ignored
    recoveryExpectedOutputs: {
      'terrariums.json': crypto.createHash('sha256').update(Buffer.from('{"migrated":true}\n')).digest('hex'),
      'app-data-format.json': 'wrong_request_hash_prediction_that_should_be_ignored'
    },
    recoveryCheckpointFile: checkpointFile,
    recoveryAclManifestFile,
    quiescenceCheck: { command: 'node', args: ['-e', 'process.stdout.write(JSON.stringify({app_stopped:true,pi_same_pid:true,acquisition_active:true}))'] },
    rollbackProbe: { config: { stateDir: value.markerDir, notesDir: value.notesDir, requireMarker: false }, mounts: [] },
    recoveryStartCommand: { command: 'node', args: ['-e', ''] },
    rollbackHealthCheck: { command: 'node', args: ['-e', `process.stdout.write(JSON.stringify({version:"2.1.2",revision:"${'7'.repeat(40)}",appDataFormatVersion:1}))`] },
    piCheck: { command: 'node', args: ['-e', 'process.stdout.write(JSON.stringify({same_pid:true,database_integrity:"ok",sequences_monotonic:true,acknowledged_monotonic:true,backlog_healthy:true}))'] },
    rollbackVersion: '2.1.2',
    rollbackRevision: '7'.repeat(40)
  };

  const recoveryConfirmation = {
    operationId: verifiedJournal.operation_id,
    evidenceSha256: verifiedJournal.identities.evidence_manifest_sha256
  };

  const recoveryResult = recoverFromBackupAction({
    config,
    journal: verifiedJournal,
    token: value.token,
    apply: true,
    recoveryConfirmation,
    probe: jest.fn()
  });

  expect(recoveryResult.phase).toBe('resolved');
  expect(recoveryResult.migration.state).toBe('recovered');

  // Verify original terrariums.json restored
  expect(fs.readFileSync(path.join(value.notesDir, 'terrariums.json'), 'utf8')).toBe('{"original":true}\n');
  // Verify original format-1 marker restored
  expect(JSON.parse(fs.readFileSync(path.join(value.markerDir, 'app-data-format.json'), 'utf8')).app_data_format_version).toBe(1);

  // Verify fresh recovery ACL plan was generated
  const recoveryPlanFile = path.join(value.stateDir, `ownership-acl-plan-${verifiedJournal.operation_id}-recovery.json`);
  expect(fs.existsSync(recoveryPlanFile)).toBe(true);
});

test('activateEnvironment derives and binds canonical RESIDENT_PROFILE_AUTHORITY_HOST_BASE_DIR', () => {
  const base = tempDir('activate-test-');
  const envFile = path.join(base, '.env');
  fs.writeFileSync(envFile, 'PORT=3003\nTERRARIUM_IMAGE_MODE=development\n', { mode: 0o600 });
  const beforeSha = crypto.createHash('sha256').update(fs.readFileSync(envFile)).digest('hex');

  const afterSha = activateEnvironment({
    envFile,
    imageRef: `ghcr.io/mv2sa/gaia-terrarium-tracker@sha256:${'2'.repeat(64)}`,
    expectedSha256: beforeSha,
    bindings: {
      RESIDENT_PROFILE_AUTHORITY_HOST_BASE_DIR: base,
      BACKUP_EXPORT_STAGING_HOST_DIR: '/data/export'
    }
  });

  expect(afterSha).toMatch(/^[a-f0-9]{64}$/);
  const contents = fs.readFileSync(envFile, 'utf8');
  expect(contents).toContain(`RESIDENT_PROFILE_AUTHORITY_HOST_BASE_DIR=${base}\n`);
  expect(contents).toContain('BACKUP_EXPORT_STAGING_HOST_DIR=/data/export\n');
  expect(contents).toContain('TERRARIUM_IMAGE_MODE=internal\n');
});

test('activateEnvironment rejects relative or unsupported bindings', () => {
  const base = tempDir('activate-reject-');
  const envFile = path.join(base, '.env');
  fs.writeFileSync(envFile, 'PORT=3003\n', { mode: 0o600 });
  const beforeSha = crypto.createHash('sha256').update(fs.readFileSync(envFile)).digest('hex');

  expect(() =>
    activateEnvironment({
      envFile,
      imageRef: `ghcr.io/mv2sa/gaia-terrarium-tracker@sha256:${'2'.repeat(64)}`,
      expectedSha256: beforeSha,
      bindings: { RESIDENT_PROFILE_AUTHORITY_HOST_BASE_DIR: './relative' }
    })
  ).toThrow('absolute path');

  expect(() =>
    activateEnvironment({
      envFile,
      imageRef: `ghcr.io/mv2sa/gaia-terrarium-tracker@sha256:${'2'.repeat(64)}`,
      expectedSha256: beforeSha,
      bindings: { UNKNOWN_UNSUPPORTED_BINDING: 'bad' }
    })
  ).toThrow('unsupported key');
});

test('activation action binds canonical checkout directory and enforces expected activated hash', async () => {
  const value = fixture();
  const envFile = path.join(value.base, '.env');
  fs.writeFileSync(envFile, 'PORT=3003\nTERRARIUM_IMAGE_MODE=development\n', { mode: 0o600 });
  const envSha = crypto.createHash('sha256').update(fs.readFileSync(envFile)).digest('hex');

  const journal = transitionJournal({
    stateDir: value.stateDir,
    token: value.token,
    phase: 'verified',
    nextAction: 'activate-environment',
    identities: { environment_sha256: envSha },
    migration: { marker_output_sha256: value.rendered.sha256 }
  });

  const expectedActivatedEnvSha = activateEnvironment({
    envFile,
    imageRef: journal.identities.target_image_ref,
    expectedSha256: envSha,
    bindings: { RESIDENT_PROFILE_AUTHORITY_HOST_BASE_DIR: value.base }
  });

  // Restore envFile to preimage for the test
  fs.writeFileSync(envFile, 'PORT=3003\nTERRARIUM_IMAGE_MODE=development\n', { mode: 0o600 });

  const composeFile = path.join(value.base, 'docker-compose.yml');
  const internalComposeFile = path.join(value.base, 'docker-compose.internal.yml');
  fs.writeFileSync(composeFile, 'services:\n  app:\n    image: ghcr.io/mv2sa/gaia-terrarium-tracker\n');
  fs.writeFileSync(internalComposeFile, 'services:\n  app:\n    user: "10001:10001"\n');

  const config = {
    stateDir: value.stateDir,
    cwd: value.base,
    envFile,
    expectedActivatedEnvironmentSha256: expectedActivatedEnvSha,
    expectedActivatedComposeSha256: '5'.repeat(64),
    composeFiles: ['docker-compose.yml', 'docker-compose.internal.yml'],
    markerStateDir: path.join(value.base, 'data/evergreen-installation-state'),
    environmentBindings: {
      RESIDENT_PROFILE_AUTHORITY_HOST_BASE_DIR: value.base
    }
  };

  const bytes = Buffer.from(JSON.stringify(config));
  const configSha256 = crypto.createHash('sha256').update(bytes).digest('hex');

  // Update operation config sha in journal
  const syncedJournal = transitionJournal({
    stateDir: value.stateDir,
    token: value.token,
    phase: 'verified',
    nextAction: 'activate-environment',
    identities: { operation_config_sha256: configSha256 }
  });

  // Test that mismatched RESIDENT_PROFILE_AUTHORITY_HOST_BASE_DIR binding fails
  const badConfig = {
    ...config,
    environmentBindings: {
      RESIDENT_PROFILE_AUTHORITY_HOST_BASE_DIR: '/other/path'
    }
  };
  const badBytes = Buffer.from(JSON.stringify(badConfig));
  const badSha = crypto.createHash('sha256').update(badBytes).digest('hex');
  transitionJournal({
    stateDir: value.stateDir,
    token: value.token,
    phase: 'verified',
    nextAction: 'activate-environment',
    identities: { operation_config_sha256: badSha }
  });

  await expect(
    perform({
      action: 'activate',
      config: badConfig,
      configSha256: badSha,
      token: value.token
    })
  ).rejects.toThrow('Resident profile host base binding differs from canonical checkout');
});

test('pre-marker recovery rejects stray format-2 marker and restores only preimage or absence', () => {
  const value = fixture();
  // Journal is in run-migration state before marker output is bound (marker_output_sha256 is null)
  const outputDir = path.join(value.base, 'preflight-output-premarker');
  const bundle = path.join(outputDir, 'migration-preimages');
  fs.mkdirSync(outputDir, { mode: 0o700 });

  fs.writeFileSync(path.join(value.notesDir, 'terrariums.json'), '{"original":true}\n');
  // Marker is absent initially
  const copied = copyPreimages({
    notesDir: value.notesDir,
    stateDir: value.markerDir,
    registry: { terrariums: [] },
    destination: bundle,
    operationId: value.operationId,
    evidenceSha256: '8'.repeat(64)
  });

  const preMarkerJournal = transitionJournal({
    stateDir: value.stateDir,
    token: value.token,
    phase: 'verified',
    nextAction: 'run-migration',
    identities: {
      evidence_manifest_sha256: 'd'.repeat(64)
    },
    migration: {
      state: 'in_progress',
      preimage_manifest_sha256: copied.manifest_sha256,
      marker_preimage_sha256: null
    },
    incompatibleWrites: true
  });

  // Simulate a stray third-party format-2 marker written on disk
  fs.writeFileSync(
    path.join(value.markerDir, 'app-data-format.json'),
    JSON.stringify({ schema_version: 1, app_data_format_version: 2, migration_operation_id: 'stray' }) + '\n'
  );

  const checkpointFile = path.join(value.stateDir, 'recovery-checkpoint-premarker.json');
  const recoveryAclManifestFile = path.join(value.stateDir, 'recovery-acl-manifest-premarker.json');

  const config = {
    stateDir: value.stateDir,
    markerStateDir: value.markerDir,
    preflight: { notesDir: value.notesDir, outputDir },
    ownership: {
      sharedRoots: [value.notesDir],
      privateRoots: [{ root: value.markerDir }]
    },
    recoveryExpectedOutputs: {
      'terrariums.json': crypto.createHash('sha256').update(Buffer.from('{"original":true}\n')).digest('hex'),
      // Passing wrong format-2 marker prediction here will be ignored in-memory
      'app-data-format.json': 'hypothetical_format2_hash'
    },
    recoveryCheckpointFile: checkpointFile,
    recoveryAclManifestFile,
    quiescenceCheck: { command: 'node', args: ['-e', 'process.stdout.write(JSON.stringify({app_stopped:true,pi_same_pid:true,acquisition_active:true}))'] },
    rollbackProbe: { config: { stateDir: value.markerDir, notesDir: value.notesDir, requireMarker: false }, mounts: [] },
    recoveryStartCommand: { command: 'node', args: ['-e', ''] },
    rollbackHealthCheck: { command: 'node', args: ['-e', `process.stdout.write(JSON.stringify({version:"2.1.2",revision:"${'7'.repeat(40)}",appDataFormatVersion:1}))`] },
    piCheck: { command: 'node', args: ['-e', 'process.stdout.write(JSON.stringify({same_pid:true,database_integrity:"ok",sequences_monotonic:true,acknowledged_monotonic:true,backlog_healthy:true}))'] },
    rollbackVersion: '2.1.2',
    rollbackRevision: '7'.repeat(40)
  };

  const recoveryConfirmation = {
    operationId: preMarkerJournal.operation_id,
    evidenceSha256: preMarkerJournal.identities.evidence_manifest_sha256
  };

  // Stray format-2 marker on disk drifted from the expected null preimage, so recovery fails closed
  expect(() =>
    recoverFromBackupAction({
      config,
      journal: preMarkerJournal,
      token: value.token,
      apply: true,
      recoveryConfirmation,
      probe: jest.fn()
    })
  ).toThrow('Recovery target drifted: app-data-format.json');

  // When marker is absent as expected by preimage null, recovery succeeds
  fs.unlinkSync(path.join(value.markerDir, 'app-data-format.json'));
  const recoveryResult = recoverFromBackupAction({
    config,
    journal: preMarkerJournal,
    token: value.token,
    apply: true,
    recoveryConfirmation,
    probe: jest.fn()
  });

  expect(recoveryResult.phase).toBe('resolved');
  expect(recoveryResult.migration.state).toBe('recovered');
  expect(fs.existsSync(path.join(value.markerDir, 'app-data-format.json'))).toBe(false);
});

test('exact Compose binding rejects missing expectedActivatedComposeSha256 and rejects start mismatch without fallback', async () => {
  const value = fixture();
  const envFile = path.join(value.base, '.env');
  fs.writeFileSync(envFile, 'PORT=3003\nTERRARIUM_IMAGE_MODE=development\n', { mode: 0o600 });
  const envSha = crypto.createHash('sha256').update(fs.readFileSync(envFile)).digest('hex');

  const journal = transitionJournal({
    stateDir: value.stateDir,
    token: value.token,
    phase: 'verified',
    nextAction: 'activate-environment',
    identities: { environment_sha256: envSha },
    migration: { marker_output_sha256: value.rendered.sha256 }
  });

  const expectedActivatedEnvSha = activateEnvironment({
    envFile,
    imageRef: journal.identities.target_image_ref,
    expectedSha256: envSha,
    bindings: { RESIDENT_PROFILE_AUTHORITY_HOST_BASE_DIR: value.base }
  });
  fs.writeFileSync(envFile, 'PORT=3003\nTERRARIUM_IMAGE_MODE=development\n', { mode: 0o600 });

  // verifyComposeBinding rejects invalid or missing expected hash
  const verifyConfig = {
    composeFiles: ['docker-compose.yml'],
    cwd: value.base,
    markerStateDir: path.join(value.base, 'data/evergreen-installation-state')
  };
  expect(() => verifyComposeBinding(verifyConfig, null)).toThrow('Expected Compose configuration hash is required');
  expect(() => verifyComposeBinding(verifyConfig, '')).toThrow('Expected Compose configuration hash is required');
  expect(() => verifyComposeBinding(verifyConfig, 'short')).toThrow('Expected Compose configuration hash is required');

  // Config missing expectedActivatedComposeSha256 must fail in activation
  const configMissing = {
    stateDir: value.stateDir,
    cwd: value.base,
    envFile,
    expectedActivatedEnvironmentSha256: expectedActivatedEnvSha,
    composeFiles: ['docker-compose.yml', 'docker-compose.internal.yml'],
    markerStateDir: path.join(value.base, 'data/evergreen-installation-state'),
    environmentBindings: {
      RESIDENT_PROFILE_AUTHORITY_HOST_BASE_DIR: value.base
    }
  };
  const bytesMissing = Buffer.from(JSON.stringify(configMissing));
  const shaMissing = crypto.createHash('sha256').update(bytesMissing).digest('hex');
  transitionJournal({
    stateDir: value.stateDir,
    token: value.token,
    phase: 'verified',
    nextAction: 'activate-environment',
    identities: { operation_config_sha256: shaMissing }
  });

  await expect(
    perform({
      action: 'activate',
      config: configMissing,
      configSha256: shaMissing,
      token: value.token
    })
  ).rejects.toThrow('missing expectedActivatedComposeSha256');

  // Start action requires activated_compose_sha256 in journal and rejects when missing
  const configStart = {
    ...configMissing,
    expectedActivatedComposeSha256: '5'.repeat(64)
  };
  const bytesStart = Buffer.from(JSON.stringify(configStart));
  const shaStart = crypto.createHash('sha256').update(bytesStart).digest('hex');

  const startJournal = transitionJournal({
    stateDir: value.stateDir,
    token: value.token,
    phase: 'starting',
    nextAction: 'start-target',
    identities: { operation_config_sha256: shaStart },
    migration: { marker_output_sha256: value.rendered.sha256 }
  });

  await expect(
    perform({
      action: 'start',
      config: configStart,
      configSha256: shaStart,
      token: value.token
    })
  ).rejects.toThrow('Journal is missing activated Compose configuration hash');
});
