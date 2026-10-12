'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { writeFileAtomicDurable, fsyncDirectory } = require('../../lib/atomic-write');

const PHASE_ACTIONS = Object.freeze({
  prepared: new Set(['create-backup']),
  verified: new Set(['migrate-ownership', 'run-migration', 'apply-post-migration-acl', 'initialize-marker', 'activate-environment']),
  starting: new Set(['start-target', 'verify-target']),
  recovering: new Set(['restore-backup', 'verify-recovery']),
  healthy: new Set(['resolve']),
  'rollback-starting': new Set(['start-rollback', 'verify-rollback']),
  resolved: new Set(['none'])
});
const TRANSITIONS = Object.freeze({
  prepared: new Set(['verified']), verified: new Set(['verified', 'starting', 'recovering', 'resolved']),
  starting: new Set(['starting', 'healthy', 'rollback-starting', 'recovering']), healthy: new Set(['resolved']),
  recovering: new Set(['recovering', 'resolved']),
  'rollback-starting': new Set(['rollback-starting', 'resolved']), resolved: new Set()
});
const REQUIRED_IDENTITIES = Object.freeze([
  'source_image_id', 'target_image_ref', 'old_image_archive_sha256', 'environment_sha256',
  'compose_sha256', 'pi_baseline_sha256', 'release_version', 'release_revision', 'authority_state'
]);
const REQUIRED_VERIFIED_ARTIFACTS = Object.freeze([
  'notes_backup_sha256', 'evidence_manifest_sha256', 'old_image_archive_sha256',
  'environment_sha256', 'compose_sha256', 'pi_baseline_sha256'
]);
const HASH_FIELDS = new Set([
  'old_image_archive_sha256', 'environment_sha256', 'compose_sha256', 'pi_baseline_sha256',
  'notes_backup_sha256', 'authority_snapshot_sha256', 'evidence_manifest_sha256',
  'marker_sha256', 'ownership_manifest_sha256', 'activated_environment_sha256',
  'activated_compose_sha256', 'operation_config_sha256', 'acl_manifest_sha256',
  'post_migration_acl_plan_sha256', 'post_migration_acl_manifest_sha256'
]);
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

const PRE_MARKER_ACTIONS = Object.freeze(new Set([
  'create-backup', 'migrate-ownership', 'run-migration', 'apply-post-migration-acl',
  'start-rollback', 'verify-rollback'
]));
const POST_MARKER_ACTIONS = Object.freeze(new Set([
  'initialize-marker', 'activate-environment', 'start-target', 'verify-target', 'resolve'
]));

function fail(message, code = 'EVERGREEN_UPDATE_JOURNAL_INVALID') { throw Object.assign(new Error(message), { code }); }
function journalPath(stateDir) { return path.join(path.resolve(stateDir), 'evergreen-update.json'); }
function lockDir(stateDir) { return path.join(path.resolve(stateDir), 'evergreen-update.lock'); }
function ownerPath(stateDir) { return path.join(lockDir(stateDir), 'owner.json'); }
function validHash(value) { return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value); }
function canonicalUtc(value) { return typeof value === 'string' && UTC.test(value) && new Date(value).toISOString() === value; }

function assertPrivateDirectory(directory, fsImpl = fs) {
  const stat = fsImpl.lstatSync(directory);
  if (stat.isSymbolicLink() || !stat.isDirectory() || (stat.mode & 0o777) !== 0o700) fail('Evergreen state directory is unsafe.');
}

function validateIdentities(identities, phase) {
  if (!identities || typeof identities !== 'object' || Array.isArray(identities)) fail('Evergreen identities are missing.');
  for (const field of REQUIRED_IDENTITIES) if (!(field in identities)) fail(`Evergreen identity is missing ${field}.`);
  if (!/^sha256:[a-f0-9]{64}$/.test(identities.source_image_id) ||
      !/^ghcr\.io\/mv2sa\/gaia-terrarium-tracker@sha256:[a-f0-9]{64}$/.test(identities.target_image_ref) ||
      !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(identities.release_version) ||
      !/^[a-f0-9]{40}$/.test(identities.release_revision) || !['enabled', 'disabled'].includes(identities.authority_state)) fail('Evergreen release identities are malformed.');
  if (!validHash(identities.operation_config_sha256)) fail('Evergreen operation config identity is malformed.');
  for (const [field, value] of Object.entries(identities)) {
    if (HASH_FIELDS.has(field) && value !== null && !validHash(value)) fail(`Evergreen identity ${field} is malformed.`);
  }
  if (phase !== 'prepared') {
    for (const field of REQUIRED_VERIFIED_ARTIFACTS) if (!validHash(identities[field])) fail(`Verified journal is missing ${field}.`);
    if (identities.authority_state === 'enabled' && !validHash(identities.authority_snapshot_sha256)) fail('Enabled authority requires a verified snapshot.');
  }
  return identities;
}

function validateJournal(value) {
  const phases = Object.keys(PHASE_ACTIONS);
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.schema_version !== 1 ||
      typeof value.operation_id !== 'string' || !/^[a-f0-9]{8}-[a-f0-9-]{27}$/.test(value.operation_id) ||
      !phases.includes(value.phase) || !PHASE_ACTIONS[value.phase].has(value.next_action) ||
      typeof value.incompatible_writes !== 'boolean' || !Array.isArray(value.completed_steps) ||
      new Set(value.completed_steps).size !== value.completed_steps.length ||
      !canonicalUtc(value.created_at) || !canonicalUtc(value.updated_at) ||
      !value.migration || !['planned','in_progress','verified','recovered'].includes(value.migration.state) ||
      typeof value.migration.required !== 'boolean' || !validHash(value.migration.plan_sha256) ||
      !validHash(value.migration.preimage_sha256) || !validHash(value.migration.output_sha256) ||
      !canonicalUtc(value.migration.instant)) fail('Evergreen update journal is malformed.');
  if (value.phase !== 'prepared' && !validHash(value.migration.preimage_manifest_sha256)) fail('Verified migration journal is missing the recovery manifest hash.');
  if (value.phase !== 'prepared' && value.migration.marker_preimage_sha256 !== null && !validHash(value.migration.marker_preimage_sha256)) fail('Verified migration journal has an invalid marker preimage hash.');
  if (PRE_MARKER_ACTIONS.has(value.next_action)) {
    if (value.migration.marker_output_sha256 !== undefined && value.migration.marker_output_sha256 !== null) {
      fail('Evergreen update journal must not contain marker output hash before marker initialization.');
    }
  }
  if (POST_MARKER_ACTIONS.has(value.next_action) || (value.next_action === 'none' && value.migration.state === 'verified')) {
    if (!validHash(value.migration.marker_output_sha256)) {
      fail('Evergreen update journal is missing marker output hash.');
    }
  }
  if (value.migration.marker_output_sha256 !== undefined && value.migration.marker_output_sha256 !== null && !validHash(value.migration.marker_output_sha256)) {
    fail('Evergreen update journal has an invalid marker output hash.');
  }
  if (value.migration.post_migration_acl_plan_sha256 !== undefined && value.migration.post_migration_acl_plan_sha256 !== null && !validHash(value.migration.post_migration_acl_plan_sha256)) {
    fail('Evergreen update journal has an invalid post-migration ACL plan hash.');
  }
  validateIdentities(value.identities, value.phase);
  return value;
}

function readNoFollowJson(file, expectedMode, fsImpl = fs) {
  const flags = fsImpl.constants.O_RDONLY | (fsImpl.constants.O_NOFOLLOW || 0);
  const fd = fsImpl.openSync(file, flags); try {
    const stat = fsImpl.fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o777) !== expectedMode) fail('Evergreen private file is unsafe.');
    return JSON.parse(fsImpl.readFileSync(fd, 'utf8'));
  } finally { fsImpl.closeSync(fd); }
}

function readJournal({ stateDir, fsImpl = fs }) {
  assertPrivateDirectory(path.resolve(stateDir), fsImpl);
  try { return validateJournal(readNoFollowJson(journalPath(stateDir), 0o600, fsImpl)); }
  catch (error) { if (error.code) throw error; fail('Evergreen update journal is unreadable or invalid.'); }
}

function readLock({ stateDir, fsImpl = fs }) {
  const dirStat = fsImpl.lstatSync(lockDir(stateDir));
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory() || (dirStat.mode & 0o777) !== 0o700) fail('Evergreen update lock is unsafe.');
  const owner = readNoFollowJson(ownerPath(stateDir), 0o600, fsImpl);
  if (!owner || typeof owner.token !== 'string' || !/^[a-f0-9]{48}$/.test(owner.token) ||
      !Number.isSafeInteger(owner.pid) || !canonicalUtc(owner.created_at) || !canonicalUtc(owner.lease_until)) fail('Evergreen update lock owner is malformed.');
  return owner;
}

function acquireOperation({ stateDir, operationId, identities, migration, now = () => new Date(), leaseMs = 30 * 60 * 1000, fsImpl = fs }) {
  const state = path.resolve(stateDir); assertPrivateDirectory(state, fsImpl);
  const token = crypto.randomBytes(24).toString('hex');
  try { fsImpl.mkdirSync(lockDir(state), { mode: 0o700 }); } catch (error) { if (error.code === 'EEXIST') fail('Evergreen update operation is already locked.', 'EVERGREEN_UPDATE_LOCKED'); throw error; }
  try {
    const instant = now();
    const owner = { pid: process.pid, token, created_at: instant.toISOString(), lease_until: new Date(instant.getTime() + leaseMs).toISOString() };
    writeFileAtomicDurable(fsImpl, ownerPath(state), `${JSON.stringify(owner)}\n`, { mode: 0o600 }); fsImpl.chmodSync(ownerPath(state), 0o600);
    const journal = { schema_version: 1, operation_id: operationId, phase: 'prepared', next_action: 'create-backup',
      incompatible_writes: false, completed_steps: [], identities, migration, created_at: instant.toISOString(), updated_at: instant.toISOString() };
    validateJournal(journal);
    const fd = fsImpl.openSync(journalPath(state), fsImpl.constants.O_CREAT | fsImpl.constants.O_EXCL | fsImpl.constants.O_WRONLY | (fsImpl.constants.O_NOFOLLOW || 0), 0o600);
    try { const bytes=Buffer.from(`${JSON.stringify(journal)}\n`);let offset=0;while(offset<bytes.length){const written=fsImpl.writeSync(fd,bytes,offset,bytes.length-offset,null);if(!Number.isInteger(written)||written<=0)fail('Short write while creating Evergreen journal.');offset+=written;}fsImpl.fsyncSync(fd); } finally { fsImpl.closeSync(fd); }
    fsyncDirectory(fsImpl, state); return { token, journal };
  } catch (error) { try { fsImpl.rmSync(lockDir(state), { recursive: true }); fsyncDirectory(fsImpl, state); } catch (_) {} throw error; }
}

function assertOperationOwner({ stateDir, token, now = () => new Date(), leaseMs = 30 * 60 * 1000, fsImpl = fs }) {
  const owner = readLock({ stateDir, fsImpl });
  if (owner.token !== token) fail('Evergreen update lock ownership is invalid.', 'EVERGREEN_UPDATE_LOCKED');
  const instant=now(),renewed={...owner,lease_until:new Date(instant.getTime()+leaseMs).toISOString()};
  writeFileAtomicDurable(fsImpl,ownerPath(stateDir),`${JSON.stringify(renewed)}\n`,{mode:0o600});fsImpl.chmodSync(ownerPath(stateDir),0o600);
  return renewed;
}

function transitionJournal({ stateDir, token, phase, nextAction, identities = {}, migration, completedStep, incompatibleWrites, now = () => new Date(), fsImpl = fs }) {
  assertOperationOwner({ stateDir, token, now, fsImpl });
  const current = readJournal({ stateDir, fsImpl });
  if (!TRANSITIONS[current.phase].has(phase) || !PHASE_ACTIONS[phase].has(nextAction)) fail(`Illegal Evergreen update transition: ${current.phase} -> ${phase}/${nextAction}.`);
  const next = validateJournal({ ...current, phase, next_action: nextAction,
    incompatible_writes: incompatibleWrites === undefined ? current.incompatible_writes : incompatibleWrites,
    completed_steps: completedStep && !current.completed_steps.includes(completedStep) ? [...current.completed_steps, completedStep] : current.completed_steps,
    identities: { ...current.identities, ...identities }, migration: migration ? { ...current.migration, ...migration } : current.migration, updated_at: now().toISOString() });
  writeFileAtomicDurable(fsImpl, journalPath(stateDir), `${JSON.stringify(next)}\n`, { mode: 0o600 }); fsImpl.chmodSync(journalPath(stateDir), 0o600);
  return next;
}

function verifyArtifact(file, expected, fsImpl = fs) {
  const fd=fsImpl.openSync(file,fsImpl.constants.O_RDONLY|(fsImpl.constants.O_NOFOLLOW||0));const hash=crypto.createHash('sha256');try{const stat=fsImpl.fstatSync(fd);if(!stat.isFile())fail('Evergreen artifact is unsafe.');const buffer=Buffer.alloc(1024*1024);let read;do{read=fsImpl.readSync(fd,buffer,0,buffer.length,null);if(read)hash.update(buffer.subarray(0,read));}while(read);}finally{fsImpl.closeSync(fd);}if(hash.digest('hex')!==expected)fail('Evergreen artifact hash mismatch.');
}

function authorizeMarkerInitialization({ stateDir, token, artifacts, fsImpl = fs }) {
  assertOperationOwner({ stateDir, token, fsImpl }); const journal=readJournal({ stateDir, fsImpl });
  if (journal.phase !== 'verified' || journal.next_action !== 'initialize-marker' || !journal.incompatible_writes || journal.migration.state !== 'verified') fail('Journal does not authorize format-2 marker initialization.');
  const bindings={notes_backup_sha256:artifacts.notesBackup,authority_snapshot_sha256:artifacts.authoritySnapshot,
    old_image_archive_sha256:artifacts.oldImage,environment_sha256:artifacts.environment,compose_sha256:artifacts.compose,
    evidence_manifest_sha256:artifacts.evidence,pi_baseline_sha256:artifacts.piBaseline};
  for(const [field,file] of Object.entries(bindings)){const expected=journal.identities[field];if(expected)verifyArtifact(file,expected,fsImpl);else if(field!=='authority_snapshot_sha256')fail(`Journal is missing ${field}.`);}
  return journal;
}

function releaseOperation({ stateDir, token, fsImpl = fs }) {
  assertOperationOwner({ stateDir, token, fsImpl }); const state=path.resolve(stateDir);fsImpl.rmSync(lockDir(state),{recursive:true});fsyncDirectory(fsImpl,state);
}

function releaseResolvedOperation({ stateDir, token, now = () => new Date(), fsImpl = fs }) {
  const journal = readJournal({ stateDir, fsImpl });
  if (journal.phase !== 'resolved') fail('Only a resolved Evergreen operation may reclaim its lock.');
  let owner;
  try { owner = readLock({ stateDir, fsImpl }); }
  catch (error) {
    if (error.code === 'ENOENT') return journal;
    throw error;
  }
  const expired = Date.parse(owner.lease_until) <= now().getTime();
  if (owner.token !== token && !expired) fail('Resolved Evergreen lock is still owned by another live operation.', 'EVERGREEN_UPDATE_LOCKED');
  const state = path.resolve(stateDir);
  fsImpl.rmSync(lockDir(state), { recursive: true });
  fsyncDirectory(fsImpl, state);
  return journal;
}

module.exports = { readJournal, acquireOperation, assertOperationOwner, transitionJournal,
  authorizeMarkerInitialization, releaseOperation, releaseResolvedOperation };
