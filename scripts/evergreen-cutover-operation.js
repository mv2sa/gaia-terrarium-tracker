#!/usr/bin/env node
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const {
  acquireOperation,
  readJournal,
  transitionJournal,
  assertOperationOwner,
  releaseResolvedOperation
} = require('./evergreen/update-journal');
const { advanceMarkerToFormat2, renderFormat2Marker } = require('./evergreen/app-data-format-marker');
const { planOwnershipMigration, applyOwnershipMigration, planSharedAcl, applySharedAcl } = require('./evergreen/ownership-migration');
const { writeFileAtomicDurable } = require('../lib/atomic-write');
const { runPreflight, sourceFingerprint } = require('./evergreen-populated-install-preflight');
const { run: checkCompose } = require('./check-compose-env');
const { restorePreimages } = require('./evergreen/migration-recovery');
const { assertImageDeployable } = require('./release-ci/quarantined-releases');

const MOUNT_PROBE_SCRIPT = "const fs=require('fs'),path=require('path'),items=JSON.parse(Buffer.from(process.argv[1],'base64url')),O_TMPFILE=0x410000;for(const item of items){const fd=fs.openSync(item.target,O_TMPFILE|fs.constants.O_RDWR,0o600);try{const stat=fs.fstatSync(fd);if(!stat.isFile())throw new Error('anonymous mount probe is not a file');fs.writeFileSync(fd,Buffer.from('ok'));fs.fsyncSync(fd);const value=Buffer.alloc(2);if(fs.readSync(fd,value,0,2,0)!==2||value.toString()!=='ok')throw new Error('anonymous mount probe verification failed');const dir=fs.opendirSync(item.target);try{for(let count=0;count<3;count++){const entry=dir.readSync();if(!entry)break;fs.lstatSync(path.join(item.target,entry.name));}}finally{dir.closeSync()}}finally{fs.closeSync(fd)}}";

function fail(message, code = 'EVERGREEN_CUTOVER_FAILED') {
  throw Object.assign(new Error(message), { code });
}
function sha(file) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(file));
  return hash.digest('hex');
}
function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    const value = argv[++index];
    if (!value) fail(`Missing value for ${key}.`, 'EVERGREEN_CUTOVER_USAGE');
    if (key === '--action') options.action = value;
    else if (key === '--request') options.request = value;
    else if (key === '--token') options.token = value;
    else if (key === '--confirm-operation') options.confirmOperation = value;
    else if (key === '--confirm-evidence') options.confirmEvidence = value;
    else fail(`Unknown argument: ${key}.`, 'EVERGREEN_CUTOVER_USAGE');
  }
  if (!options.action || !options.request) {
    fail('Usage: --action <phase> --request <json> [--token <token>].', 'EVERGREEN_CUTOVER_USAGE');
  }
  return options;
}
function runCommand(command, args, options = {}) {
  return execFileSync(command, args, { encoding: 'utf8', stdio: 'pipe', ...options });
}
function loadOperation(requestFile) {
  const bytes = fs.readFileSync(requestFile);
  const config = JSON.parse(bytes.toString('utf8'));
  return { config, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
}
function requireFields(value, names, label = 'operation config') {
  for (const name of names) if (value[name] === undefined) fail(`${label} is missing ${name}.`);
}
function assertBoundConfig(journal, configSha256) {
  if (journal.identities.operation_config_sha256 !== configSha256) {
    fail('Operation config differs from the journal-bound request.');
  }
}
const ROLLBACK_PROBE_SCRIPT = [
  "const fs=require('fs'),path=require('path'),Database=require('better-sqlite3');",
  "const config=JSON.parse(fs.readFileSync('/run/evergreen-probe.json','utf8'));",
  "if(String(process.env.APP_DATA_FORMAT_VERSION)!=='1')throw new Error('rollback image data format is not 1');",
  "if(config.requireMarker!==false){const marker=JSON.parse(fs.readFileSync(path.join(config.stateDir,'app-data-format.json'),'utf8'));if(marker.schema_version!==1||marker.app_data_format_version!==1)throw new Error('marker is incompatible');}",
  "const registry=JSON.parse(fs.readFileSync(path.join(config.notesDir,'terrariums.json'),'utf8'));",
  "if(!registry||!Array.isArray(registry.terrariums))throw new Error('registry is incompatible');",
  "for(const item of registry.terrariums){if((item.role||'animal')==='reference')continue;const baseline=JSON.parse(fs.readFileSync(path.join(config.notesDir,item.id,'enclosure_baseline.json'),'utf8'));if(!baseline||typeof baseline!=='object'||(baseline.schema_version!==undefined&&baseline.schema_version!==1)||(!('resident'in baseline)&&!Array.isArray(baseline.residents)))throw new Error('baseline is incompatible');}",
  "for(const file of [config.authDb,config.sensorAuthorityDb].filter(Boolean)){let stat;try{stat=fs.lstatSync(file);}catch(error){if(error.code==='ENOENT')continue;throw error;}if(stat.isSymbolicLink()||!stat.isFile())throw new Error('sqlite path is unsafe');const db=new Database(file,{readonly:true,fileMustExist:true});try{if(db.pragma('quick_check',{simple:true})!=='ok'||db.pragma('foreign_key_check').length)throw new Error('sqlite integrity failed');}finally{db.close();}}",
  "process.stdout.write(JSON.stringify({migration_required:false,app_data_format_version:1,registry:{terrariums:registry.terrariums.length}}));"
].join('');
function imageProbe({ image, spec, mode = 'target', expectedMigration, run = runCommand }) {
  assertImageDeployable(image);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'evergreen-image-probe-'));
  const configFile = path.join(directory, 'probe.json');
  try {
    const inspect = JSON.parse(run('docker', ['image', 'inspect', image]));
    const metadata = Array.isArray(inspect) ? inspect[0] : inspect;
    const env = Object.fromEntries((metadata.Config?.Env || []).map(item => item.split(/=(.*)/s).slice(0,2)));
    const labels = metadata.Config?.Labels || {};
    if (mode === 'target' && (labels['org.opencontainers.image.version'] !== spec.version ||
        labels['org.opencontainers.image.revision'] !== spec.revision || Number(env.APP_DATA_FORMAT_VERSION) !== 2)) {
      fail('Target image metadata differs from the journaled release identity.');
    }
    if (mode === 'rollback' && (Number(env.APP_DATA_FORMAT_VERSION) !== 1 ||
        labels['org.opencontainers.image.version'] !== spec.version ||
        labels['org.opencontainers.image.revision'] !== spec.revision)) fail('Rollback image metadata differs from the journaled source identity.');
    fs.writeFileSync(configFile, `${JSON.stringify(spec.config)}\n`, { mode: 0o600 });
    const args = ['run', '--rm', '--user', spec.user || '1000:1000'];
    for (const volume of spec.mounts) {
      args.push('-v', `${volume.source}:${volume.target}:${volume.readOnly === false ? 'rw' : 'ro'}`);
    }
    args.push('-v', `${configFile}:/run/evergreen-probe.json:ro`, image, 'node');
    if (mode === 'rollback') args.push('-e', ROLLBACK_PROBE_SCRIPT);
    else args.push('scripts/evergreen-startup-probe-cli.js', '--config', '/run/evergreen-probe.json');
    const result = JSON.parse(run('docker', args));
    if (expectedMigration !== undefined && result.migration_required !== expectedMigration) fail('Image startup probe migration result differs from the operation expectation.');
    return result;
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}
function mountProbe({ image, volumes, run = runCommand }) {
  assertImageDeployable(image);
  const seenSources = new Set(), seenTargets = new Set();
  const bindings = volumes.map((volume, index) => {
    const source = path.resolve(volume.source), target = path.posix.normalize(volume.target);
    let stat; try { stat = fs.lstatSync(source); } catch (_) { fail('Mount probe source is unsafe.'); }
    if (stat.isSymbolicLink() || !stat.isDirectory() || fs.realpathSync(source) !== source) fail('Mount probe source is unsafe.');
    if (!target.startsWith('/') || target !== volume.target || target.includes(',') || source.includes(',')) fail('Mount probe target is unsafe.');
    if (seenSources.has(source) || seenTargets.has(target)) fail('Mount probe contains duplicate bindings.');
    seenSources.add(source); seenTargets.add(target);
    return { source, target, index };
  });
  const args = ['run', '--rm', '--user', '10001:10001'];
  for (const binding of bindings) args.push('--mount', `type=bind,src=${binding.source},dst=${binding.target}`);
  args.push(image, 'node', '-e', MOUNT_PROBE_SCRIPT,
    Buffer.from(JSON.stringify(bindings.map(({ target }) => ({ target })))).toString('base64url'));
  run('docker', args);
  return true;
}
function activateEnvironment({ envFile, imageRef, expectedSha256, bindings = {} }) {
  if (sha(envFile) !== expectedSha256) fail('Environment changed after journal preparation.');
  const forbidden = ['IMAGE_VERSION', 'IMAGE_REVISION', 'APP_DATA_FORMAT_VERSION'];
  const allowedBindings = new Set([
    'BACKUP_EXPORT_STAGING_HOST_DIR',
    'BACKUP_RESTORE_STAGING_HOST_DIR',
    'EVERGREEN_INSTALLATION_STATE_HOST_DIR',
    'RESIDENT_PROFILE_AUTHORITY_HOST_BASE_DIR'
  ]);
  if (Object.keys(bindings).some(key => !allowedBindings.has(key))) {
    fail('Environment bindings contain an unsupported key.');
  }
  if (bindings.RESIDENT_PROFILE_AUTHORITY_HOST_BASE_DIR !== undefined &&
      (typeof bindings.RESIDENT_PROFILE_AUTHORITY_HOST_BASE_DIR !== 'string' ||
       !path.isAbsolute(bindings.RESIDENT_PROFILE_AUTHORITY_HOST_BASE_DIR))) {
    fail('Resident profile authority host base directory must be an absolute path.');
  }
  const values = {
    TERRARIUM_IMAGE_MODE: 'internal', TERRARIUM_IMAGE_REF: imageRef,
    TERRARIUM_PULL_POLICY: 'always', TERRARIUM_BUILD_TARGET: 'runtime',
    TERRARIUM_UID: '10001', TERRARIUM_GID: '10001', ...bindings
  };
  const seen = new Set();
  const lines = fs.readFileSync(envFile, 'utf8').split(/(?<=\n)/).map(line => {
    const match = /^(?:export\s+)?([A-Z0-9_]+)=/.exec(line.trimStart());
    if (!match) return line;
    if (forbidden.includes(match[1]) && line.slice(line.indexOf('=') + 1).trim()) {
      fail(`Environment must not override ${match[1]}.`);
    }
    if (values[match[1]] !== undefined) {
      if (seen.has(match[1])) fail(`Environment contains duplicate ${match[1]}.`);
      seen.add(match[1]);
      return `${match[1]}=${values[match[1]]}\n`;
    }
    return line;
  });
  for (const [key, value] of Object.entries(values)) if (!seen.has(key)) lines.push(`${key}=${value}\n`);
  writeFileAtomicDurable(fs, envFile, lines.join(''), { mode: 0o600 });
  fs.chmodSync(envFile, 0o600);
  return sha(envFile);
}
function verifyOperationalEvidence({ healthJson, piJson, version, revision, dataFormat = 2 }) {
  const health = JSON.parse(healthJson);
  const pi = JSON.parse(piJson);
  if (health.version !== version || health.revision !== revision || health.appDataFormatVersion !== dataFormat) {
    fail('Runtime health metadata differs from the journaled release.');
  }
  if (pi.same_pid !== true || pi.database_integrity !== 'ok' || pi.sequences_monotonic !== true ||
      pi.acknowledged_monotonic !== true || pi.backlog_healthy !== true) {
    fail('Pi continuity evidence is not healthy.');
  }
  return true;
}
function verifyComposeBinding(config, expectedHash) {
  if (!expectedHash || typeof expectedHash !== 'string' || !/^[a-f0-9]{64}$/.test(expectedHash)) {
    fail('Expected Compose configuration hash is required.');
  }
  const result = checkCompose({ argv: config.composeFiles.flatMap(file => ['--compose-file', file]), cwd: config.cwd });
  if (result.renderedHash !== expectedHash) {
    fail('Rendered Compose configuration differs from the journal binding.');
  }
  if (path.resolve(result.markerStateSource) !== path.resolve(config.markerStateDir)) {
    fail('Rendered Compose marker-state source differs from the operation binding.');
  }
  return result;
}
function collectQuiescence(config) {
  requireFields(config, ['quiescenceCheck']);
  const value = JSON.parse(runCommand(config.quiescenceCheck.command, config.quiescenceCheck.args || []));
  if (value.app_stopped !== true || value.pi_same_pid !== true || value.acquisition_active !== true) {
    fail('Application/Pi quiescence evidence is not healthy.');
  }
  return value;
}
function validatePublishedEvidence({ config, journal, configSha256 }) {
  const evidenceFile = path.join(config.preflight.outputDir, 'evidence.json');
  const evidence = JSON.parse(fs.readFileSync(evidenceFile, 'utf8'));
  if (evidence.operation_id !== journal.operation_id || evidence.operation_config_sha256 !== configSha256 ||
      evidence.backup_verified !== true || evidence.migration_required !== journal.migration.required ||
      evidence.migration.plan_sha256 !== journal.migration.plan_sha256 ||
      evidence.quiescence.before.app_stopped !== true || evidence.quiescence.after.app_stopped !== true) {
    fail('Published backup evidence does not belong to this operation.');
  }
  const registry = JSON.parse(fs.readFileSync(path.join(config.preflight.notesDir, 'terrariums.json'), 'utf8'));
  const current = sourceFingerprint({ notesDir: config.preflight.notesDir, registry,
    sensorAuthorityDb: config.preflight.sensorAuthorityDb, authorityState: config.preflight.authorityState });
  if (current.sha256 !== evidence.source_fingerprint.sha256 ||
      sha(path.join(config.preflight.outputDir, 'notes-backup.zip')) !== evidence.notes.sha256 ||
      (evidence.authority && sha(path.join(config.preflight.outputDir, 'sensor-authority.db')) !== evidence.authority.sha256)) {
    fail('Published backup evidence or current source fingerprint has drifted.');
  }
  return { evidence, evidenceFile };
}
function transitionAfterPublishedBackup({ config, journal, token, configSha256 }) {
  const { evidence, evidenceFile } = validatePublishedEvidence({ config, journal, configSha256 });
  const bundle = path.join(config.preflight.outputDir, 'migration-preimages');
  const manifestFile=path.join(bundle,'manifest.json');
  if (!fs.existsSync(manifestFile) || sha(manifestFile)!==evidence.migration.preimage_manifest_sha256) fail('Published migration preimage bundle is missing or unbound.');
  const identities = {
    notes_backup_sha256: evidence.notes.sha256,
    evidence_manifest_sha256: sha(evidenceFile),
    ...(evidence.authority ? { authority_snapshot_sha256: evidence.authority.sha256 } : {})
  };
  return transitionJournal({ stateDir: config.stateDir, token, phase: 'verified',
    nextAction: 'migrate-ownership', identities, migration: { state: 'planned', preimage_manifest_sha256: evidence.migration.preimage_manifest_sha256, marker_preimage_sha256: evidence.migration.marker_preimage_sha256 }, completedStep: 'backup' });
}
async function backupAction({ config, journal, token }) {
  if (journal.phase !== 'prepared' || journal.next_action !== 'create-backup') fail('Journal does not authorize backup.');
  imageProbe({ image: journal.identities.target_image_ref, expectedMigration: journal.migration.required, spec: { ...config.targetProbe, config: { ...config.targetProbe.config, requireMarker: false } } });
  imageProbe({ image: journal.identities.source_image_id, mode: 'rollback', spec: { ...config.rollbackProbe, config: { ...config.rollbackProbe.config, requireMarker: false } } });
  const configSha256 = journal.identities.operation_config_sha256;
  if (fs.existsSync(path.join(config.preflight.outputDir, 'evidence.json'))) {
    collectQuiescence(config);
    return transitionAfterPublishedBackup({ config, journal, token, configSha256 });
  }
  const before = collectQuiescence(config);
  await runPreflight({ ...config.preflight, requireMarker: false, operationId: journal.operation_id,
    operationConfigSha256: configSha256, quiescenceBefore: before,
    quiescenceCheck: () => collectQuiescence(config) });
  return transitionAfterPublishedBackup({ config, journal, token, configSha256 });
}
function markerAction({ config, journal, token, apply }) {
  if (journal.next_action !== 'initialize-marker') fail('Journal does not authorize marker initialization.');
  const markerFile = path.join(config.markerStateDir, 'app-data-format.json');
  const result = advanceMarkerToFormat2({ stateDir: config.stateDir,
    markerStateDir: config.markerStateDir, token,
    artifacts: config.markerArtifacts, operationId: journal.operation_id,
    planSha256: journal.migration.plan_sha256, apply });
  if (!apply) return result;
  imageProbe({ image: journal.identities.target_image_ref, expectedMigration: false, spec: config.targetProbe });
  return transitionJournal({ stateDir: config.stateDir, token, phase: 'verified',
    nextAction: 'activate-environment', identities: { marker_sha256: sha(markerFile) }, completedStep: 'marker' });
}
function loadOrCreateAclPlan({ stateDir, operationId, ownership }) {
  const aclPlanFile = path.join(stateDir, `ownership-acl-plan-${operationId}.json`);
  const expectedPrivateRoots = (ownership?.privateRoots || []).map(root => path.resolve(typeof root === 'string' ? root : root.root));
  try {
    const fd = fs.openSync(aclPlanFile, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || (stat.mode & 0o777) !== 0o600) fail('Durable ACL plan file is unsafe.');
      const plan = JSON.parse(fs.readFileSync(fd, 'utf8'));
      if (JSON.stringify((plan.private_roots || []).map(root => root.path)) !== JSON.stringify(expectedPrivateRoots)) {
        fail('Durable ACL plan private exclusions differ from the operation.');
      }
      return plan;
    } finally { fs.closeSync(fd); }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const plan = planSharedAcl({ roots: ownership?.sharedRoots || [],
      privateRoots: (ownership?.privateRoots || []).map(root => typeof root === 'string' ? root : root.root) });
    writeFileAtomicDurable(fs, aclPlanFile, `${JSON.stringify(plan)}\n`, { mode: 0o600 });
    fs.chmodSync(aclPlanFile, 0o600);
    return plan;
  }
}
function loadOrCreateOwnershipPlan({ stateDir, operationId, ownership }) {
  const planFile = path.join(stateDir, `ownership-plan-${operationId}.json`);
  try {
    const fd = fs.openSync(planFile, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || (stat.mode & 0o777) !== 0o600) fail('Durable ownership plan file is unsafe.');
      return JSON.parse(fs.readFileSync(fd, 'utf8'));
    } finally { fs.closeSync(fd); }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const plan = planOwnershipMigration(ownership);
    writeFileAtomicDurable(fs, planFile, `${JSON.stringify(plan)}\n`, { mode: 0o600 });
    fs.chmodSync(planFile, 0o600);
    return plan;
  }
}
function ownershipAction({ config, journal, token, apply }) {
  if (journal.next_action !== 'migrate-ownership') fail('Journal does not authorize ownership migration.');
  const aclPlan = loadOrCreateAclPlan({ stateDir: config.stateDir,
    operationId: journal.operation_id, ownership: config.ownership });
  const aclResult = applySharedAcl({ plan: aclPlan, manifestFile: config.ownership.aclManifestFile, apply: false });
  const plan = loadOrCreateOwnershipPlan({ stateDir: config.stateDir,
    operationId: journal.operation_id, ownership: config.ownership });
  const result = applyOwnershipMigration({ plan, manifestFile: config.ownership.manifestFile, apply });
  if (!apply || !result.complete) return { ...result, acl: aclResult };
  applySharedAcl({ plan: aclPlan, manifestFile: config.ownership.aclManifestFile, apply: true });
  mountProbe({ image: journal.identities.target_image_ref, volumes: config.mountProbeVolumes });
  mountProbe({ image: journal.identities.source_image_id, volumes: config.mountProbeVolumes });
  return transitionJournal({ stateDir: config.stateDir, token, phase: 'verified',
    nextAction: 'run-migration', identities: { ownership_manifest_sha256: sha(config.ownership.manifestFile),
      acl_manifest_sha256: sha(config.ownership.aclManifestFile) },
    completedStep: 'ownership' });
}
function beginMigrationBoundary({ stateDir, token, journal }) {
  if (journal.phase !== 'verified' || journal.next_action !== 'run-migration') fail('Journal does not authorize supervised migration.');
  if (journal.migration.state === 'planned') {
    return transitionJournal({ stateDir, token, phase: 'verified', nextAction: 'run-migration',
      migration: { state: 'in_progress' }, incompatibleWrites: true, completedStep: 'migration-boundary' });
  }
  if (journal.migration.state !== 'in_progress') fail('Migration is not resumable from its current journal state.');
  return journal;
}
function beginRecoveryBoundary({ stateDir, token, journal, apply }) {
  if (journal.migration.state !== 'in_progress' && journal.migration.state !== 'verified') {
    fail('Recovery is not authorized before the migration boundary.');
  }
  if (journal.phase === 'recovering') {
    if (journal.next_action !== 'restore-backup' && journal.next_action !== 'verify-recovery') {
      fail('Journal does not authorize recovery resume.');
    }
    return journal;
  }
  if (!apply) return journal;
  return transitionJournal({ stateDir, token, phase: 'recovering', nextAction: 'restore-backup',
    completedStep: 'recovery-authorized' });
}
function assertRecoveryConfirmation(confirmation, journal) {
  if (confirmation?.operationId !== journal.operation_id ||
      confirmation?.evidenceSha256 !== journal.identities.evidence_manifest_sha256) {
    fail('Recovery confirmation does not match the journal.');
  }
  return true;
}
function runMigrationAction({ config, journal, token, run = runCommand, probe = imageProbe }) {
  if (journal.next_action !== 'run-migration' && journal.next_action !== 'apply-post-migration-acl') {
    fail('Journal does not authorize migration.');
  }

  let currentJournal = journal;
  if (currentJournal.next_action === 'run-migration') {
    currentJournal = beginMigrationBoundary({ stateDir: config.stateDir, token, journal: currentJournal });
    const output = JSON.parse(run(config.migrationCommand.command, config.migrationCommand.args || [], { cwd: config.migrationCommand.cwd }));
    if (output.applied !== true || output.state !== 'verified' || output.operation_id !== currentJournal.operation_id ||
        output.migration_plan_sha256 !== currentJournal.migration.plan_sha256 || output.migration_instant !== currentJournal.migration.instant ||
        path.resolve(output.notes_dir) !== path.resolve(config.preflight.notesDir)) {
      fail('Migration command result differs from the journal.');
    }
  }

  const ownership = config.ownership || { sharedRoots: [config.preflight.notesDir], privateRoots: [] };
  const postOperationId = `${currentJournal.operation_id}-post-migration`;
  const postAclPlanFile = path.join(config.stateDir, `ownership-acl-plan-${postOperationId}.json`);
  const postAclManifestFile = config.ownership?.postMigrationAclManifestFile ||
    config.postMigrationAclManifestFile ||
    path.join(config.stateDir, `ownership-acl-manifest-${postOperationId}.json`);

  let postPlan;
  const journalPlanHash = currentJournal.identities.post_migration_acl_plan_sha256 || currentJournal.migration.post_migration_acl_plan_sha256;
  if (journalPlanHash) {
    if (!fs.existsSync(postAclPlanFile)) fail('Persisted post-migration ACL plan is missing on resume.');
    postPlan = loadOrCreateAclPlan({ stateDir: config.stateDir, operationId: postOperationId, ownership });
    if (postPlan.plan_sha256 !== journalPlanHash) {
      fail('Persisted post-migration ACL plan hash differs from journal.');
    }
  } else {
    postPlan = loadOrCreateAclPlan({ stateDir: config.stateDir, operationId: postOperationId, ownership });
    currentJournal = transitionJournal({
      stateDir: config.stateDir,
      token,
      phase: 'verified',
      nextAction: 'apply-post-migration-acl',
      identities: { post_migration_acl_plan_sha256: postPlan.plan_sha256 },
      migration: { post_migration_acl_plan_sha256: postPlan.plan_sha256 }
    });
  }

  applySharedAcl({ plan: postPlan, manifestFile: postAclManifestFile, apply: true });
  const manifestSha = sha(postAclManifestFile);

  if (currentJournal.identities.post_migration_acl_manifest_sha256 !== manifestSha ||
      !currentJournal.completed_steps.includes('post-migration-acl')) {
    currentJournal = transitionJournal({
      stateDir: config.stateDir,
      token,
      phase: 'verified',
      nextAction: 'apply-post-migration-acl',
      identities: { post_migration_acl_manifest_sha256: manifestSha },
      completedStep: 'post-migration-acl'
    });
  }

  probe({
    image: currentJournal.identities.target_image_ref,
    expectedMigration: false,
    spec: { ...config.targetProbe, config: { ...config.targetProbe.config, requireMarker: false } },
    run
  });

  const markerRender = renderFormat2Marker({
    operationId: currentJournal.operation_id,
    migrationInstant: currentJournal.migration.instant,
    planSha256: currentJournal.migration.plan_sha256
  });

  return transitionJournal({
    stateDir: config.stateDir,
    token,
    phase: 'verified',
    nextAction: 'initialize-marker',
    migration: { state: 'verified', marker_output_sha256: markerRender.sha256 },
    completedStep: 'migration'
  });
}
function recoverFromBackupAction({ config, journal, token, apply, recoveryConfirmation, run = runCommand, probe = imageProbe }) {
  assertRecoveryConfirmation(recoveryConfirmation, journal);
  const recoveryJournal = beginRecoveryBoundary({ stateDir: config.stateDir, token, journal, apply });
  if (journal.phase !== 'recovering' || journal.next_action === 'restore-backup') {
    const quiescence = collectQuiescence(config);
    if (!quiescence.app_stopped) fail('Recovery requires the app to be stopped.');
    const expectedMarkerHash = (journal.migration?.marker_output_sha256 !== undefined && journal.migration?.marker_output_sha256 !== null)
      ? journal.migration.marker_output_sha256
      : (journal.migration?.marker_preimage_sha256 || null);
    const expectedOutputs = {
      ...config.recoveryExpectedOutputs,
      'app-data-format.json': expectedMarkerHash
    };
    const result = restorePreimages({ notesDir: config.preflight.notesDir, stateDir: config.markerStateDir,
      bundle: path.join(config.preflight.outputDir, 'migration-preimages'),
      operationId: recoveryJournal.operation_id, evidenceSha256: recoveryJournal.identities.operation_config_sha256,
      expectedManifestSha256: recoveryJournal.migration.preimage_manifest_sha256,
      expectedOutputs, checkpointFile: config.recoveryCheckpointFile, apply });
    if (!apply) return result;
    const recoveryOwnership = { ...config.ownership,
      aclManifestFile: config.recoveryAclManifestFile };
    const aclPlan = loadOrCreateAclPlan({ stateDir: config.stateDir,
      operationId: `${journal.operation_id}-recovery`, ownership: recoveryOwnership });
    applySharedAcl({ plan: aclPlan, manifestFile: config.recoveryAclManifestFile, apply: true });
    transitionJournal({ stateDir: config.stateDir, token, phase: 'recovering',
      nextAction: 'verify-recovery', completedStep: 'recovery-files-restored' });
  }
  if (!apply) return { applied: false, phase: 'recovering', next_action: 'verify-recovery' };
  probe({ image: journal.identities.source_image_id, mode: 'rollback', spec: config.rollbackProbe, run });
  run(config.recoveryStartCommand.command, config.recoveryStartCommand.args || [], { cwd: config.recoveryStartCommand.cwd });
  const health = run(config.rollbackHealthCheck.command, config.rollbackHealthCheck.args || []);
  const pi = run(config.piCheck.command, config.piCheck.args || []);
  verifyOperationalEvidence({ healthJson: health, piJson: pi, version: config.rollbackVersion,
    revision: config.rollbackRevision, dataFormat: 1 });
  return transitionJournal({ stateDir: config.stateDir, token, phase: 'resolved', nextAction: 'none',
    migration: { state: 'recovered' }, completedStep: 'recovered', incompatibleWrites: false });
}

function activateAction({ config, journal, token }) {
  if (journal.next_action !== 'activate-environment') fail('Journal does not authorize environment activation.');
  if (!config.expectedActivatedComposeSha256) {
    fail('Operation config is missing expectedActivatedComposeSha256.');
  }
  const currentHash = sha(config.envFile);
  if (currentHash !== journal.identities.environment_sha256 &&
      currentHash !== config.expectedActivatedEnvironmentSha256) {
    fail('Environment is neither the journaled preimage nor the expected activated bytes.');
  }
  const cwdStat = fs.lstatSync(config.cwd);
  if (cwdStat.isSymbolicLink() || !cwdStat.isDirectory() || fs.realpathSync(config.cwd) !== path.resolve(config.cwd)) {
    fail('Canonical checkout directory is unsafe.');
  }
  const canonicalCwd = fs.realpathSync(config.cwd);
  const bindings = { ...(config.environmentBindings || {}) };
  if (bindings.RESIDENT_PROFILE_AUTHORITY_HOST_BASE_DIR !== undefined &&
      bindings.RESIDENT_PROFILE_AUTHORITY_HOST_BASE_DIR !== canonicalCwd) {
    fail('Resident profile host base binding differs from canonical checkout.');
  }
  bindings.RESIDENT_PROFILE_AUTHORITY_HOST_BASE_DIR = canonicalCwd;
  const activatedHash = currentHash === journal.identities.environment_sha256
    ? activateEnvironment({ envFile: config.envFile, imageRef: journal.identities.target_image_ref,
      expectedSha256: journal.identities.environment_sha256,
      bindings })
    : currentHash;
  if (activatedHash !== config.expectedActivatedEnvironmentSha256) {
    fail('Activated environment hash differs from the operation binding.');
  }
  const compose = verifyComposeBinding(config, config.expectedActivatedComposeSha256);
  return transitionJournal({ stateDir: config.stateDir, token, phase: 'starting', nextAction: 'start-target',
    identities: { activated_environment_sha256: activatedHash, activated_compose_sha256: compose.renderedHash },
    completedStep: 'environment' });
}

function rollbackAction({ config, journal, token }) {
  if (journal.migration.state !== 'planned' || journal.incompatible_writes) fail('Rollback is forbidden after the supervised migration boundary.');
  if (journal.phase === 'starting' && journal.next_action === 'verify-target') {
    const compatibility = JSON.parse(runCommand(config.writeCompatibilityCheck.command,
      config.writeCompatibilityCheck.args || []));
    if (compatibility.incompatible_writes !== false) fail('Automatic rollback compatibility is not proven.');
    imageProbe({ image: journal.identities.source_image_id, mode: 'rollback', spec: config.rollbackProbe });
    transitionJournal({ stateDir: config.stateDir, token, phase: 'rollback-starting',
      nextAction: 'start-rollback', completedStep: 'rollback-authorized', incompatibleWrites: false });
  } else if (journal.phase !== 'rollback-starting' || journal.next_action !== 'start-rollback') {
    fail('Journal does not authorize automatic rollback.');
  }
  runCommand(config.rollbackCommand.command, config.rollbackCommand.args || [], { cwd: config.rollbackCommand.cwd });
  return transitionJournal({ stateDir: config.stateDir, token, phase: 'rollback-starting',
    nextAction: 'verify-rollback', completedStep: 'rollback-start' });
}

function verifyRollbackAction({ config, journal, token }) {
  if (journal.phase !== 'rollback-starting' || journal.next_action !== 'verify-rollback') {
    fail('Journal does not authorize rollback verification.');
  }
  const health = runCommand(config.rollbackHealthCheck.command, config.rollbackHealthCheck.args || []);
  const pi = runCommand(config.piCheck.command, config.piCheck.args || []);
  verifyOperationalEvidence({ healthJson: health, piJson: pi,
    version: config.rollbackVersion, revision: config.rollbackRevision, dataFormat: 1 });
  const next = transitionJournal({ stateDir: config.stateDir, token, phase: 'resolved',
    nextAction: 'none', completedStep: 'rollback-verified' });
  return releaseResolvedOperation({ stateDir: config.stateDir, token }) || next;
}

function performSync({ action, config, configSha256, token, apply, recoveryConfirmation }) {
  if (action === 'prepare') {
    requireFields(config, ['stateDir', 'operationId', 'identities']);
    return acquireOperation({ stateDir: config.stateDir, operationId: config.operationId,
      identities: { ...config.identities, operation_config_sha256: configSha256 }, migration: config.migration });
  }
  if (action === 'resolve' || action === 'verify-rollback') {
    const existing = readJournal({ stateDir: config.stateDir });
    assertBoundConfig(existing, configSha256);
    if (existing.phase === 'resolved') return releaseResolvedOperation({ stateDir: config.stateDir, token });
  }
  assertOperationOwner({ stateDir: config.stateDir, token });
  const journal = readJournal({ stateDir: config.stateDir });
  assertBoundConfig(journal, configSha256);
  if (action === 'marker') return markerAction({ config, journal, token, apply });
  if (action === 'ownership') return ownershipAction({ config, journal, token, apply });
  if (action === 'migrate') {
    return runMigrationAction({ config, journal, token });
  }
  if (action === 'activate') {
    return activateAction({ config, journal, token });
  }
  if (action === 'start') {
    if (journal.next_action !== 'start-target') fail('Journal does not authorize target start.');
    if (!journal.identities.activated_compose_sha256) {
      fail('Journal is missing activated Compose configuration hash.');
    }
    verifyComposeBinding(config, journal.identities.activated_compose_sha256);
    imageProbe({ image: journal.identities.target_image_ref, expectedMigration: false, spec: config.targetProbe });
    runCommand('docker', ['compose', ...config.composeFiles.flatMap(file => ['-f', file]),
      'up', '-d', '--no-build', 'app'], { cwd: config.cwd });
    return transitionJournal({ stateDir: config.stateDir, token, phase: 'starting', nextAction: 'verify-target',
      completedStep: 'target-start', incompatibleWrites: true });
  }
  if (action === 'verify') {
    if (journal.next_action !== 'verify-target') fail('Journal does not authorize target verification.');
    const health = runCommand(config.healthCheck.command, config.healthCheck.args || []);
    const pi = runCommand(config.piCheck.command, config.piCheck.args || []);
    verifyOperationalEvidence({ healthJson: health, piJson: pi,
      version: journal.identities.release_version, revision: journal.identities.release_revision });
    return transitionJournal({ stateDir: config.stateDir, token, phase: 'healthy', nextAction: 'resolve',
      completedStep: 'target-verified' });
  }
  if (action === 'rollback') {
    return rollbackAction({ config, journal, token });
  }
  if (action === 'recover-from-backup') {
    return recoverFromBackupAction({ config, journal, token, apply, recoveryConfirmation });
  }
  if (action === 'verify-rollback') {
    return verifyRollbackAction({ config, journal, token });
  }
  if (action === 'resolve') {
    if (journal.phase !== 'healthy') fail('Target journal cannot resolve before healthy verification.');
    const next = transitionJournal({ stateDir: config.stateDir, token, phase: 'resolved',
      nextAction: 'none', completedStep: 'resolved' });
    return releaseResolvedOperation({ stateDir: config.stateDir, token }) || next;
  }
  fail(`Unknown cutover action: ${action}.`, 'EVERGREEN_CUTOVER_USAGE');
}
async function perform(options) {
  const { action, config, configSha256, token, apply, recoveryConfirmation } = options;
  if (action === 'backup') {
    assertOperationOwner({ stateDir: config.stateDir, token });
    const journal = readJournal({ stateDir: config.stateDir });
    assertBoundConfig(journal, configSha256);
    return backupAction({ config, journal, token });
  }
  return performSync({ action, config, configSha256, token, apply, recoveryConfirmation });
}
async function main(argv = process.argv.slice(2), io = process) {
  try {
    const options = parseArgs(argv);
    const request = loadOperation(options.request);
    const result = await perform({ action: options.action, config: request.config,
      configSha256: request.sha256, token: options.token, apply: request.config.apply === true,
      recoveryConfirmation: { operationId: options.confirmOperation,
        evidenceSha256: options.confirmEvidence } });
    io.stdout.write(`${JSON.stringify(result)}\n`);
    return 0;
  } catch (error) {
    io.stderr.write(`Evergreen cutover operation failed: ${error.message}\n`);
    return error.code === 'EVERGREEN_CUTOVER_USAGE' ? 2 : 1;
  }
}
if (require.main === module) main().then(code => { process.exitCode = code; });
module.exports = { parseArgs, loadOperation, imageProbe, mountProbe, activateEnvironment,
  verifyOperationalEvidence, loadOrCreateAclPlan, loadOrCreateOwnershipPlan,
  beginMigrationBoundary, beginRecoveryBoundary, assertRecoveryConfirmation,
  runMigrationAction, recoverFromBackupAction, verifyComposeBinding, perform, main, MOUNT_PROBE_SCRIPT };
