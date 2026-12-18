'use strict';

const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {
  QUARANTINED_INTERNAL_RELEASES,
  quarantinedReleaseForImage
} = require('./release-ci/quarantined-releases');
const {
  SENSOR_HISTORY_PROFILE_BACKUP,
  SENSOR_HISTORY_PROFILE_DORMANT,
  SENSOR_HISTORY_PROFILES,
  validateSensorRecoveryProfile
} = require('./compose-sensor-recovery-profile');
const {
  JOURNAL_FILE: SCHEDULE_JOURNAL_FILE,
  JOURNAL_TEMP: SCHEDULE_JOURNAL_TEMP,
  MAX_JOURNAL_BYTES: SCHEDULE_MAX_JOURNAL_BYTES,
  validateState: validateScheduleJournalState,
  readExactPrivateFile: readExactPrivateScheduleFile,
  sameRootIdentity: sameScheduleRootIdentity
} = require('../lib/backup-schedule-journal-schema');

const DEFAULT_DEVELOPMENT_IMAGE = 'terrarium-tracker-dev:local';
const INTERNAL_IMAGE_RE = /^ghcr\.io\/mv2sa\/(?:terrarium-tracker|gaia-terrarium-tracker)@sha256:[a-f0-9]{64}$/;
const OFFLINE_IMAGE_RE = /^terrarium-tracker-beta:[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?-(?:amd64|arm64)$/;
const DEVELOPMENT_IMAGE_RE = /^terrarium-tracker-dev:[0-9A-Za-z._-]+$/;
const QUARANTINED_RELEASE_2_1_0_DIGESTS = QUARANTINED_INTERNAL_RELEASES['2.1.0'].digests;
const QUARANTINED_RELEASE_2_1_0_ERROR =
  'Compose preflight failed: release 2.1.0 is quarantined and undeployable due to superseded unapproved identity.';
const BASE_COMPOSE_FILE = 'docker-compose.yml';
const INTERNAL_COMPOSE_FILE = 'docker-compose.internal.yml';
const SENSOR_RECOVERY_COMPOSE_FILE = 'docker-compose.sensor-recovery.yml';
const INTERNAL_REQUIRED_MOUNTS = Object.freeze([
  '/data/notes',
  '/data/resident-profile-authority',
  '/data/demo-notes',
  '/data/timelapse',
  '/app/public/timelapse',
  '/data/sensor-authority',
  '/data/backup-export-staging',
  '/data/backup-restore-staging',
  '/data/evergreen-installation-state'
]);

function isQuarantinedInternalImage(image) {
  return quarantinedReleaseForImage(image) !== null;
}

function parseEnvValue(content, key) {
  const prefix = `${key}=`;
  let line = '';
  for (const rawEntry of String(content).split(/\r?\n/)) {
    const entry = rawEntry.trim().replace(/^export\s+/, '');
    if (entry.startsWith(prefix)) line = entry;
  }
  if (!line) return '';

  const value = line.slice(prefix.length).trim();
  if (value.length >= 2) {
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.at(-1) === quote) {
      return value.slice(1, -1);
    }
  }
  return value;
}

function validatePiApiUrl(expected, composeConfig) {
  if (!expected) return;

  const rendered = composeConfig?.services?.app?.environment?.PI_API_URL;
  if (!rendered) {
    throw new Error(
      'Compose preflight failed: .env configures PI_API_URL, but the app container environment omits it.'
    );
  }
  if (String(rendered) !== expected) {
    throw new Error(
      'Compose preflight failed: the app container PI_API_URL differs from the value configured in .env.'
    );
  }
}

function imageModeConfig(envContent) {
  return {
    mode: parseEnvValue(envContent, 'TERRARIUM_IMAGE_MODE') || 'development',
    image: parseEnvValue(envContent, 'TERRARIUM_IMAGE_REF') || DEFAULT_DEVELOPMENT_IMAGE,
    pullPolicy: parseEnvValue(envContent, 'TERRARIUM_PULL_POLICY') || 'build',
    buildTarget: parseEnvValue(envContent, 'TERRARIUM_BUILD_TARGET') || 'development',
    uid: parseEnvValue(envContent, 'TERRARIUM_UID') || '0',
    gid: parseEnvValue(envContent, 'TERRARIUM_GID') || '0'
  };
}

function expectedModePolicy(mode) {
  if (mode === 'development') {
    return {
      imagePattern: DEVELOPMENT_IMAGE_RE,
      pullPolicy: 'build',
      buildTarget: 'development',
      // Development may run as any numeric host uid:gid (commonly the host user, so bind-mounted files
      // stay host-owned rather than root-owned). The `.env`-configured value is authoritative and the
      // rendered Compose user must match it. Production modes below stay pinned to the non-root runtime
      // user — that fail-closed policy is deliberately NOT relaxed.
      user: 'configured'
    };
  }
  if (mode === 'internal') {
    return {
      imagePattern: INTERNAL_IMAGE_RE,
      pullPolicy: 'always',
      buildTarget: 'runtime',
      user: '10001:10001'
    };
  }
  if (mode === 'offline') {
    return {
      imagePattern: OFFLINE_IMAGE_RE,
      pullPolicy: 'never',
      buildTarget: 'runtime',
      user: '10001:10001'
    };
  }
  throw new Error('Compose preflight failed: TERRARIUM_IMAGE_MODE must be development, internal, or offline.');
}

function validateImagePolicy(envContent, composeConfig) {
  const configured = imageModeConfig(envContent);
  const expected = expectedModePolicy(configured.mode);
  const app = composeConfig?.services?.app || {};
  const renderedUser = String(app.user || '');
  const renderedTarget = app.build && typeof app.build === 'object' ? app.build.target : '';

  if (!expected.imagePattern.test(configured.image)) {
    throw new Error(`Compose preflight failed: ${configured.mode} image reference does not match its immutable allowlist.`);
  }
  if (
    configured.mode === 'internal' &&
    (isQuarantinedInternalImage(configured.image) || isQuarantinedInternalImage(app.image))
  ) {
    const version = quarantinedReleaseForImage(configured.image) || quarantinedReleaseForImage(app.image);
    if (version === '2.1.0') throw new Error(QUARANTINED_RELEASE_2_1_0_ERROR);
    throw new Error(`Compose preflight failed: release ${version} is quarantined and undeployable due to ${QUARANTINED_INTERNAL_RELEASES[version].reason}.`);
  }
  if (app.image !== configured.image) {
    throw new Error('Compose preflight failed: rendered image reference differs from the configured value.');
  }
  if (
    configured.pullPolicy !== expected.pullPolicy ||
    app.pull_policy !== expected.pullPolicy
  ) {
    throw new Error(`Compose preflight failed: ${configured.mode} pull policy is not fail-closed.`);
  }
  if (
    configured.buildTarget !== expected.buildTarget ||
    renderedTarget !== expected.buildTarget
  ) {
    throw new Error(`Compose preflight failed: ${configured.mode} build target is not allowed.`);
  }
  // Development takes its (non-root-capable) user from `.env`; production modes require the fixed
  // pinned runtime user. Either way the configured and rendered users must agree and be a numeric pair.
  const configuredUser = `${configured.uid}:${configured.gid}`;
  const expectedUser = expected.user === 'configured' ? configuredUser : expected.user;
  if (!/^[0-9]+:[0-9]+$/.test(expectedUser)) {
    throw new Error(`Compose preflight failed: ${configured.mode} container user must be a numeric uid:gid.`);
  }
  if (
    configuredUser !== expectedUser ||
    renderedUser !== expectedUser
  ) {
    throw new Error(`Compose preflight failed: ${configured.mode} container user is not allowed.`);
  }
  return configured.mode;
}

function validateVersionHealthcheck(composeConfig) {
  const test = composeConfig?.services?.app?.healthcheck?.test;
  const command = Array.isArray(test) ? test.join(' ') : '';
  if (!command.includes('/api/version') || !command.includes('${p}')) {
    throw new Error('Compose preflight failed: app healthcheck must probe /api/version on the configured PORT.');
  }
}

function validateRenderedPort(composeConfig) {
  const port = composeConfig?.services?.app?.environment?.PORT;
  if (typeof port !== 'string' || !port || /[^0-9]/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    throw new Error('Compose preflight failed: rendered app PORT must be a decimal port from 1 to 65535.');
  }
}

function validateHostBinding(envContent, composeConfig) {
  const hostBind = parseEnvValue(envContent, 'TERRARIUM_HOST_BIND');
  if (!hostBind) return;

  const ports = composeConfig.services.app.ports || [];
  const port = ports[0];
  const expectedPort = parseEnvValue(envContent, 'PORT') || '3003';
  if (ports.length !== 1 || port?.host_ip !== hostBind ||
      String(port.target) !== expectedPort || String(port.published) !== expectedPort ||
      (port.protocol || 'tcp') !== 'tcp') {
    throw new Error('Compose preflight failed: TERRARIUM_HOST_BIND requires exactly one TCP mapping for PORT on the configured host address. Check shell variables and Compose overrides.');
  }
}

function parsePreflightArgs(argv) {
  const composeFiles = [];
  let sensorHistoryProfile = SENSOR_HISTORY_PROFILE_DORMANT;
  let sensorHistoryProfileSeen = false;
  for (let index = 0; index < argv.length; index += 1) {
    const option = argv[index];
    if (option === '--compose-file') {
      const file = argv[index + 1];
      if (index + 1 >= argv.length || !file || file.startsWith('--')) {
        throw new Error('Usage: check-compose-env [--sensor-history-profile <dormant|backup>] [--compose-file <path>]...');
      }
      composeFiles.push(file);
      index += 1;
      continue;
    }
    if (option === '--sensor-history-profile') {
      const profile = argv[index + 1];
      if (sensorHistoryProfileSeen || index + 1 >= argv.length || !profile || profile.startsWith('--') ||
          !SENSOR_HISTORY_PROFILES.includes(profile)) {
        throw new Error('Usage: check-compose-env [--sensor-history-profile <dormant|backup>] [--compose-file <path>]...');
      }
      sensorHistoryProfile = profile;
      sensorHistoryProfileSeen = true;
      index += 1;
      continue;
    }
    throw new Error('Usage: check-compose-env [--sensor-history-profile <dormant|backup>] [--compose-file <path>]...');
  }
  return { composeFiles, sensorHistoryProfile };
}

function parseArgs(argv = []) {
  return parsePreflightArgs(argv).composeFiles;
}

function validateComposeFiles({ cwd, composeFiles, lstatSync = fs.lstatSync, realpathSync = fs.realpathSync }) {
  if (!composeFiles.length) return [];
  const root = realpathSync(cwd);
  const resolved = composeFiles.map(file => path.resolve(cwd, file));
  if (new Set(resolved).size !== resolved.length) {
    throw new Error('Compose preflight failed: compose file list contains duplicates.');
  }
  for (const file of resolved) {
    const relative = path.relative(root, file);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error('Compose preflight failed: compose files must be regular files inside the canonical checkout.');
    }
    const stat = lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile() || realpathSync(file) !== file) {
      throw new Error('Compose preflight failed: compose files must be regular non-symlink files.');
    }
  }
  return resolved;
}

function expectedInternalComposeFiles(cwd) {
  return [BASE_COMPOSE_FILE, INTERNAL_COMPOSE_FILE].map(file => path.resolve(cwd, file));
}

function validateInternalComposeFiles(
  cwd,
  mode,
  composeFiles,
  sensorHistoryProfile = SENSOR_HISTORY_PROFILE_DORMANT
) {
  if (!SENSOR_HISTORY_PROFILES.includes(sensorHistoryProfile)) {
    throw new Error('Compose preflight failed: sensor history profile must be dormant or backup.');
  }
  if (mode !== 'internal') {
    if (sensorHistoryProfile === SENSOR_HISTORY_PROFILE_BACKUP) {
      throw new Error('Compose preflight failed: backup sensor history profile is restricted to the internal deployment profile.');
    }
    if (composeFiles.includes(path.resolve(cwd, SENSOR_RECOVERY_COMPOSE_FILE))) {
      throw new Error('Compose preflight failed: sensor recovery overlay is restricted to the internal deployment profile.');
    }
    return false;
  }
  const expected = expectedInternalComposeFiles(cwd);
  const recovery = [...expected, path.resolve(cwd, SENSOR_RECOVERY_COMPOSE_FILE)];
  const isRecoveryProfile = composeFiles.length === recovery.length &&
    composeFiles.every((file, index) => file === recovery[index]);
  if (sensorHistoryProfile === SENSOR_HISTORY_PROFILE_BACKUP) {
    if (isRecoveryProfile) return true;
    throw new Error(`Compose preflight failed: backup sensor history profile requires exactly ${BASE_COMPOSE_FILE}, then ${INTERNAL_COMPOSE_FILE}, then ${SENSOR_RECOVERY_COMPOSE_FILE}.`);
  }
  if (composeFiles.length === expected.length && composeFiles.every((file, index) => file === expected[index])) return false;
  if (isRecoveryProfile) return true;
  throw new Error(`Compose preflight failed: internal mode requires exactly ${BASE_COMPOSE_FILE} then ${INTERNAL_COMPOSE_FILE}, optionally followed by ${SENSOR_RECOVERY_COMPOSE_FILE}.`);
}

function volumeTargets(app = {}) {
  return new Set((Array.isArray(app.volumes) ? app.volumes : []).map(volume =>
    typeof volume === 'string' ? volume.split(':')[1] : volume && volume.target
  ).filter(Boolean));
}

function validateInternalRuntimePolicy(composeConfig, {
  sensorRecoveryProfile = false, mediaCache = false, retentionAudit = false, scheduleState = false
} = {}) {
  const app = composeConfig?.services?.app || {};
  const environment = app.environment || {};
  if (environment.AGY_CLI_PATH !== '' || environment.COPILOT_CLI_PATH !== '') {
    throw new Error('Compose preflight failed: internal runtime must disable personal local AI CLI paths.');
  }
  const targets = volumeTargets(app);
  const expectedTargets = [
    environment.NOTES_DIR || INTERNAL_REQUIRED_MOUNTS[0],
    environment.RESIDENT_PROFILE_AUTHORITY_DIR || INTERNAL_REQUIRED_MOUNTS[1],
    environment.DEMO_NOTES_DIR || INTERNAL_REQUIRED_MOUNTS[2],
    environment.TIMELAPSE_DIR || INTERNAL_REQUIRED_MOUNTS[3],
    `${environment.PUBLIC_DIR || '/app/public'}/timelapse`,
    environment.SENSOR_AUTHORITY_DIR || INTERNAL_REQUIRED_MOUNTS[5],
    environment.BACKUP_EXPORT_STAGING_DIR || INTERNAL_REQUIRED_MOUNTS[6],
    environment.BACKUP_RESTORE_STAGING_DIR || INTERNAL_REQUIRED_MOUNTS[7],
    environment.EVERGREEN_INSTALLATION_STATE_DIR || INTERNAL_REQUIRED_MOUNTS[8]
  ];
  if (sensorRecoveryProfile) expectedTargets.push('/data/sensor-recovery');
  if (mediaCache) expectedTargets.push('/data/media-quality-cache');
  if (retentionAudit) expectedTargets.push('/data/backup-retention-audit');
  if (scheduleState) expectedTargets.push('/data/backup-scheduler-state');
  const renderedVolumes = Array.isArray(app.volumes) ? app.volumes : [];
  const missing = expectedTargets.filter(target => !targets.has(target));
  if (missing.length) throw new Error('Compose preflight failed: internal runtime is missing required persistent mounts.');
  if (targets.size !== expectedTargets.length || renderedVolumes.length !== expectedTargets.length) throw new Error('Compose preflight failed: internal runtime contains unexpected extra mounts.');
  const ports = Array.isArray(app.ports) ? app.ports : [];
  if (ports.length !== 1) throw new Error('Compose preflight failed: internal runtime must publish exactly one app port.');
  const mtu = composeConfig?.networks?.default?.driver_opts?.['com.docker.network.driver.mtu'];
  if (!/^\d+$/.test(String(mtu)) || Number(mtu) > 1280) {
    throw new Error('Compose preflight failed: Docker network MTU must be 1280 or lower.');
  }
  const tmpfs = Array.isArray(app.tmpfs) ? app.tmpfs : [];
  if (tmpfs.length !== 0) {
    throw new Error('Compose preflight failed: internal runtime contains unexpected tmpfs mounts.');
  }
  // The image has a standard writable /tmp. Timelapse copies use private 0700
  // directories there with their own aggregate-byte and statfs headroom limits;
  // they are disposable scratch, not persistent data or an analyzer tmpfs.
  if (environment.TMPDIR !== '/tmp' || app.read_only === true) {
    throw new Error('Compose preflight failed: internal runtime requires writable /tmp scratch.');
  }
}

function pathsOverlap(a, b) {
  const inside = (parent, child) => {
    const relative = path.relative(parent, child);
    return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
  };
  return inside(a, b) || inside(b, a);
}

const POSIX_ACL_CHECK_SCRIPT = [
  'import errno, os, stat, sys',
  'p = sys.argv[1]',
  'fd = os.open(p, os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)',
  'try:',
  '    st1 = os.fstat(fd)',
  '    if (not stat.S_ISDIR(st1.st_mode) or (st1.st_mode & 0o7777) != 0o700 or',
  '        str(st1.st_dev) != sys.argv[2] or str(st1.st_ino) != sys.argv[3] or',
  '        str(st1.st_uid) != sys.argv[4] or str(st1.st_gid) != sys.argv[5]):',
  '        sys.exit(2)',
  '    proc_path = f"/proc/self/fd/{fd}"',
  '    pst1 = os.stat(proc_path)',
  '    if (pst1.st_dev, pst1.st_ino) != (st1.st_dev, st1.st_ino):',
  '        sys.exit(2)',
  '    for attr in ("system.posix_acl_access", "system.posix_acl_default"):',
  '        try:',
  '            os.getxattr(proc_path, attr)',
  '            sys.exit(3)',
  '        except OSError as e:',
  '            if e.errno != errno.ENODATA:',
  '                sys.exit(2)',
  '    st2 = os.fstat(fd)',
  '    if (st1.st_dev, st1.st_ino, st1.st_uid, st1.st_gid, st1.st_mode) != (',
  '        st2.st_dev, st2.st_ino, st2.st_uid, st2.st_gid, st2.st_mode):',
  '        sys.exit(2)',
  'finally:',
  '    os.close(fd)'
].join('\n');

function assertNoPosixAcls({ source, stat, uid, gid, execFile = execFileSync }) {
  try {
    execFile('/usr/bin/python3', [
      '-I', '-S', '-B', '-c', POSIX_ACL_CHECK_SCRIPT,
      source, String(stat.dev), String(stat.ino), String(uid), String(gid)
    ], { env: { LC_ALL: 'C' }, stdio: 'ignore', timeout: 5000 });
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw Object.assign(new Error('MISSING_ACL_INSPECTOR'), { code: 'MISSING_ACL_INSPECTOR' });
    }
    throw error;
  }
}

function hasUnsafeMountSourceChars(value) {
  return typeof value !== 'string' || !value || /[,\r\n\0]/.test(value);
}

function validateStrictPrivateBindMount({
  cwd, envContent, composeConfig, hostEnvKey, dirEnvKey, target, defaultHostRel, label,
  legacyDirValues = [undefined], requireConfigured = false,
  lstatSync = fs.lstatSync, realpathSync = fs.realpathSync,
  checkPosixAcls = assertNoPosixAcls
}) {
  const app = composeConfig?.services?.app || {};
  const env = app.environment || {};
  const host = parseEnvValue(envContent, hostEnvKey);
  const configuredDir = parseEnvValue(envContent, dirEnvKey);
  const volumes = app.volumes || [];
  const matches = volumes.filter(v => v?.target === target);
  if (!host && !configuredDir && !matches.length && legacyDirValues.includes(env[dirEnvKey])) {
    if (requireConfigured) {
      throw new Error(`Compose preflight failed: ${label} mount is required for this backup-enabled configuration.`);
    }
    return false;
  }
  if (configuredDir && configuredDir !== target) {
    throw new Error(`Compose preflight failed: ${label} ${dirEnvKey} differs from ${target}; migrate or explicitly reconcile existing state before switching to the reviewed bind.`);
  }
  const source = path.resolve(cwd, host || defaultHostRel);
  if (hasUnsafeMountSourceChars(source)) {
    throw new Error(`Compose preflight failed: ${label} host path contains characters disallowed in Docker bind mount specifications.`);
  }
  const volume = matches[0];
  if (!volume || matches.length !== 1 || env[dirEnvKey] !== target ||
      volume.type !== 'bind' || volume.source !== source ||
      volume.read_only === true || volume.bind?.create_host_path === true) {
    throw new Error(`Compose preflight failed: ${label} mount differs from the reviewed writable bind configuration.`);
  }
  let stat;
  const [uid, gid] = String(app.user).split(':').map(Number);
  try {
    stat = lstatSync === fs.lstatSync ? fs.lstatSync(source, { bigint: true }) : lstatSync(source);
    if (!stat.isDirectory() || realpathSync(source) !== source ||
        (Number(stat.mode) & 0o7777) !== 0o700 || Number(stat.uid) !== uid || Number(stat.gid) !== gid) {
      throw new Error('invalid');
    }
    checkPosixAcls({ source, stat, uid, gid });
  } catch (error) {
    if (error?.code === 'MISSING_ACL_INSPECTOR') {
      throw new Error(`Compose preflight failed: cannot verify POSIX ACLs on ${label} host directory because /usr/bin/python3 is missing on the host; install Python 3 on the host and re-run preflight.`);
    }
    throw new Error(`Compose preflight failed: ${label} host directory must exist, be canonical, non-symlink, 0700, owned by rendered app uid:gid, and have no POSIX access or default ACLs; preflight never provisions it.`);
  }
  for (const other of volumes) {
    if (other === volume) continue;
    if (pathsOverlap(target, other.target) || (other.type === 'bind' && pathsOverlap(source, other.source))) {
      throw new Error(`Compose preflight failed: ${label} overlaps another data mount.`);
    }
    if (other.type !== 'bind') continue;
    let otherReal, otherStat;
    try {
      otherReal = realpathSync(other.source);
      otherStat = lstatSync === fs.lstatSync ? fs.lstatSync(otherReal, { bigint: true }) : lstatSync(otherReal);
    } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    if (pathsOverlap(source, otherReal) ||
        (String(stat.dev) === String(otherStat.dev) && String(stat.ino) === String(otherStat.ino))) {
      throw new Error(`Compose preflight failed: ${label} aliases another data mount.`);
    }
  }
  return true;
}

function validateMediaQualityCache(opts) {
  return validateStrictPrivateBindMount({
    ...opts,
    hostEnvKey: 'MEDIA_QUALITY_CACHE_HOST_DIR',
    dirEnvKey: 'MEDIA_QUALITY_CACHE_DIR',
    target: '/data/media-quality-cache',
    defaultHostRel: './data/media-quality-cache',
    label: 'media-quality cache',
    legacyDirValues: [undefined, '/tmp/gaia-media-quality-cache']
  });
}

function validateRetentionAuditMount(opts) {
  const appEnv = opts.composeConfig?.services?.app?.environment || {};
  const requireConfigured = parseEnvValue(opts.envContent, 'BACKUP_DESTINATIONS_ENABLED') === '1' ||
    parseEnvValue(opts.envContent, 'BACKUP_SCHEDULE_ENABLED') === '1' ||
    String(appEnv.BACKUP_DESTINATIONS_ENABLED || '') === '1' ||
    String(appEnv.BACKUP_SCHEDULE_ENABLED || '') === '1';
  return validateStrictPrivateBindMount({
    ...opts,
    hostEnvKey: 'BACKUP_RETENTION_AUDIT_HOST_DIR',
    dirEnvKey: 'BACKUP_RETENTION_AUDIT_DIR',
    target: '/data/backup-retention-audit',
    defaultHostRel: './data/backup-retention-audit',
    label: 'backup retention audit',
    legacyDirValues: [undefined],
    requireConfigured
  });
}

function hasExistingInstallationData({ cwd, envContent, composeConfig, readdirSync = fs.readdirSync }) {
  const app = composeConfig?.services?.app || {};
  const env = app.environment || {};
  const volumes = Array.isArray(app.volumes) ? app.volumes : [];
  const existingTargets = new Set([
    env.NOTES_DIR || '/data/notes',
    env.EVERGREEN_INSTALLATION_STATE_DIR || '/data/evergreen-installation-state',
    env.SENSOR_AUTHORITY_DIR || '/data/sensor-authority',
    env.BACKUP_EXPORT_STAGING_DIR || '/data/backup-export-staging'
  ]);
  const candidateSources = new Set();
  for (const vol of volumes) {
    if (vol?.type === 'bind' && typeof vol.source === 'string' && existingTargets.has(vol.target)) {
      candidateSources.add(path.resolve(cwd, vol.source));
    }
  }
  for (const [hostKey, fallback] of [
    ['NOTES_HOST_DIR', './data/notes'],
    ['EVERGREEN_INSTALLATION_STATE_HOST_DIR', './data/evergreen-installation-state'],
    ['SENSOR_AUTHORITY_HOST_DIR', './data/sensor-authority'],
    ['BACKUP_EXPORT_STAGING_HOST_DIR', './data/backup-export-staging']
  ]) {
    const val = parseEnvValue(envContent, hostKey);
    if (val) candidateSources.add(path.resolve(cwd, val));
    else {
      const defPath = path.resolve(cwd, fallback);
      if (fs.existsSync(defPath)) candidateSources.add(defPath);
    }
  }
  for (const dir of candidateSources) {
    try {
      if (readdirSync(dir).length > 0) return true;
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      return true;
    }
  }
  return false;
}

const RUNTIME_SCHEDULE_READ_SCRIPT = [
  'const fs = require("node:fs"), path = require("node:path");',
  'const dir = process.argv[1], maxBytes = Number(process.argv[2]), expectedUid = Number(process.argv[3]);',
  'const tmpPath = path.join(dir, ".backup-schedule-journal.json.tmp");',
  'try { fs.lstatSync(tmpPath); process.exit(2); } catch (e) { if (e.code !== "ENOENT") process.exit(2); }',
  'const p = path.join(dir, ".backup-schedule-journal.json");',
  'const lst = fs.lstatSync(p);',
  'if (!lst.isFile() || lst.uid !== expectedUid || (lst.mode & 0o7777) !== 0o600 || lst.nlink !== 1 || lst.size <= 0 || lst.size > maxBytes) process.exit(2);',
  'const fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC | (fs.constants.O_NONBLOCK || 0));',
  'try {',
  '  const fst = fs.fstatSync(fd);',
  '  if (!fst.isFile() || fst.dev !== lst.dev || fst.ino !== lst.ino || fst.size !== lst.size || fst.uid !== lst.uid || fst.mode !== lst.mode) process.exit(2);',
  '  const buf = fs.readFileSync(fd);',
  '  if (buf.length !== fst.size) process.exit(2);',
  '  process.stdout.write(buf);',
  '} finally { fs.closeSync(fd); }'
].join('\n');

function validateScheduleJournalBytes(bytes, uid, dirIdentity) {
  const parsed = JSON.parse(bytes.toString('utf8'));
  const validated = validateScheduleJournalState(parsed, uid);
  return Boolean(
    validated &&
    sameScheduleRootIdentity(validated.rootIdentity, dirIdentity) &&
    Buffer.from(`${JSON.stringify(validated)}\n`, 'utf8').equals(bytes)
  );
}

function buildRuntimeScheduleLineageArgs({ source, uid, gid, image, context = null }) {
  if (typeof image !== 'string' || !image || !Number.isInteger(uid) || !Number.isInteger(gid) ||
      hasUnsafeMountSourceChars(source)) return null;
  const prefix = typeof context === 'string' && context ? ['--context', context] : [];
  return [
    ...prefix,
    'run', '--rm', '--pull', 'never', '--network', 'none', '--read-only',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true',
    '--user', `${uid}:${gid}`,
    '--mount', `type=bind,src=${source},dst=/state,readonly`,
    '--entrypoint', 'node', image,
    '-e', RUNTIME_SCHEDULE_READ_SCRIPT, '/state', String(SCHEDULE_MAX_JOURNAL_BYTES), String(uid)
  ];
}

function inspectRuntimeScheduleLineage({ source, uid, gid, image, context = null, execFile = execFileSync }) {
  const args = buildRuntimeScheduleLineageArgs({ source, uid, gid, image, context });
  if (!args) return null;
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    LC_ALL: 'C',
    ...(process.env.DOCKER_CONFIG ? { DOCKER_CONFIG: process.env.DOCKER_CONFIG } : {}),
    ...(!context && process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {})
  };
  try {
    return execFile('docker', args, {
      env,
      maxBuffer: SCHEDULE_MAX_JOURNAL_BYTES + 4096,
      timeout: 15000
    });
  } catch (_) {
    return null;
  }
}

function needsRuntimeScheduleLineageProbe({
  cwd, envContent, composeConfig, lstatSync = fs.lstatSync, readdirSync = fs.readdirSync
}) {
  const app = composeConfig?.services?.app || {};
  const env = app.environment || {};
  if (env.BACKUP_SCHEDULE_STATE_DIR !== '/data/backup-scheduler-state') return null;
  if (parseEnvValue(envContent, 'BACKUP_SCHEDULE_STATE_MIGRATION_ACKNOWLEDGED') === '1') return null;
  const notesDir = env.NOTES_DIR || parseEnvValue(envContent, 'NOTES_DIR') || '/data/notes';
  if (path.dirname(path.resolve(notesDir)) !== '/data') return null;
  if (!hasExistingInstallationData({ cwd, envContent, composeConfig, readdirSync })) return null;
  const [uid, gid] = String(app.user || '').split(':').map(Number);
  if (!Number.isInteger(uid) || !Number.isInteger(gid) || typeof app.image !== 'string' || !app.image) return null;
  const host = parseEnvValue(envContent, 'BACKUP_SCHEDULE_STATE_HOST_DIR');
  const source = path.resolve(cwd, host || './data/backup-scheduler-state');
  if (hasUnsafeMountSourceChars(source)) return null;
  try {
    lstatSync(path.join(source, SCHEDULE_JOURNAL_TEMP));
    return null;
  } catch (tmpErr) {
    if (tmpErr?.code === 'EACCES' || tmpErr?.code === 'EPERM') {
      return { source, uid, gid, image: app.image };
    }
    if (tmpErr?.code !== 'ENOENT') return null;
  }
  const journalPath = path.join(source, SCHEDULE_JOURNAL_FILE);
  try {
    const jst = lstatSync(journalPath);
    if (jst.isFile()) {
      const fd = fs.openSync(journalPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW |
        fs.constants.O_CLOEXEC | (fs.constants.O_NONBLOCK || 0));
      try { /* readable on host */ } finally { fs.closeSync(fd); }
    }
    return null;
  } catch (err) {
    if (err?.code === 'EACCES' || err?.code === 'EPERM') {
      return { source, uid, gid, image: app.image };
    }
    return null;
  }
}

function hasValidatedScheduleStateLineage({
  source, uid, gid, image, lstatSync = fs.lstatSync,
  inspectRuntimeLineage = null
}) {
  let dirIdentity;
  try {
    const dirStat = lstatSync(source);
    dirIdentity = {
      dev: Number(dirStat.dev), ino: Number(dirStat.ino),
      uid: Number(dirStat.uid), mode: Number(dirStat.mode) & 0o7777
    };
  } catch (_) {
    return false;
  }
  try {
    try {
      lstatSync(path.join(source, SCHEDULE_JOURNAL_TEMP));
      return false;
    } catch (tmpErr) {
      if (tmpErr?.code === 'EACCES' || tmpErr?.code === 'EPERM') throw tmpErr;
      if (tmpErr?.code !== 'ENOENT') return false;
    }
    const journalPath = path.join(source, SCHEDULE_JOURNAL_FILE);
    const { bytes } = readExactPrivateScheduleFile(
      fs, journalPath, uid, SCHEDULE_MAX_JOURNAL_BYTES, 'BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE'
    );
    return validateScheduleJournalBytes(bytes, uid, dirIdentity);
  } catch (error) {
    if ((error?.code === 'EACCES' || error?.code === 'EPERM') && typeof inspectRuntimeLineage === 'function') {
      try {
        const raw = inspectRuntimeLineage({ source, uid, gid, image, dirIdentity });
        if (!raw) return false;
        const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), 'utf8');
        if (bytes.length === 0 || bytes.length > SCHEDULE_MAX_JOURNAL_BYTES) return false;
        return validateScheduleJournalBytes(bytes, uid, dirIdentity);
      } catch (_) {
        return false;
      }
    }
    return false;
  }
}

function validateScheduleStateMount(opts) {
  const appEnv = opts.composeConfig?.services?.app?.environment || {};
  const requireConfigured = parseEnvValue(opts.envContent, 'BACKUP_SCHEDULE_ENABLED') === '1' ||
    String(appEnv.BACKUP_SCHEDULE_ENABLED || '') === '1';
  const active = validateStrictPrivateBindMount({
    ...opts,
    hostEnvKey: 'BACKUP_SCHEDULE_STATE_HOST_DIR',
    dirEnvKey: 'BACKUP_SCHEDULE_STATE_DIR',
    target: '/data/backup-scheduler-state',
    defaultHostRel: './data/backup-scheduler-state',
    label: 'backup scheduler state',
    legacyDirValues: [undefined],
    requireConfigured
  });
  if (active) {
    const acknowledged = parseEnvValue(opts.envContent, 'BACKUP_SCHEDULE_STATE_MIGRATION_ACKNOWLEDGED') === '1';
    if (acknowledged) return true;
    const readdirSync = opts.readdirSync || fs.readdirSync;
    const lstatSync = opts.lstatSync || fs.lstatSync;
    const app = opts.composeConfig?.services?.app || {};
    const env = app.environment || {};
    const [uid, gid] = String(app.user).split(':').map(Number);
    const host = parseEnvValue(opts.envContent, 'BACKUP_SCHEDULE_STATE_HOST_DIR');
    const source = path.resolve(opts.cwd, host || './data/backup-scheduler-state');
    const notesDir = env.NOTES_DIR || parseEnvValue(opts.envContent, 'NOTES_DIR') || '/data/notes';
    if (path.dirname(path.resolve(notesDir)) !== '/data') {
      throw new Error('Compose preflight failed: backup scheduler state switches away from the NOTES_DIR sibling state path; migrate or explicitly reconcile existing schedule state and set BACKUP_SCHEDULE_STATE_MIGRATION_ACKNOWLEDGED=1 in .env.');
    }
    if (!hasExistingInstallationData({
      cwd: opts.cwd, envContent: opts.envContent, composeConfig: opts.composeConfig, readdirSync
    })) {
      return true;
    }
    const hasValidatedLineage = hasValidatedScheduleStateLineage({
      source, uid, gid, image: app.image, lstatSync,
      ...(typeof opts.inspectRuntimeLineage === 'function' ? { inspectRuntimeLineage: opts.inspectRuntimeLineage } : {})
    });
    if (!hasValidatedLineage) {
      throw new Error('Compose preflight failed: existing installation lacks validated backup scheduler state lineage; migrate or explicitly reconcile any prior BW-C10 scheduler state (even if scheduling is currently disabled) into BACKUP_SCHEDULE_STATE_HOST_DIR or set BACKUP_SCHEDULE_STATE_MIGRATION_ACKNOWLEDGED=1 in .env before switching.');
    }
  }
  return active;
}

function validateReleaseMetadataOverrides(envContent) {
  for (const key of ['IMAGE_VERSION', 'IMAGE_REVISION', 'APP_DATA_FORMAT_VERSION']) {
    if (parseEnvValue(envContent, key) !== '') throw new Error(`Compose preflight failed: .env must not override image-owned ${key}.`);
  }
}

function expectedVolumeSources({ cwd, envContent, composeConfig }) {
  const environment=composeConfig.services.app.environment||{},resolve=value=>path.resolve(cwd,value),value=(key,fallback)=>parseEnvValue(envContent,key)||fallback;
  const expected = new Map([
    [environment.NOTES_DIR||'/data/notes',resolve(value('NOTES_HOST_DIR','./data/notes'))],
    [environment.RESIDENT_PROFILE_AUTHORITY_DIR||'/data/resident-profile-authority',resolve(value('RESIDENT_PROFILE_AUTHORITY_HOST_DIR','./data/resident-profile-authority'))],
    [environment.DEMO_NOTES_DIR||'/data/demo-notes',resolve(value('DEMO_NOTES_HOST_DIR','./data/demo-notes'))],
    [environment.TIMELAPSE_DIR||'/data/timelapse',resolve(value('TIMELAPSE_HOST_DIR','./data/timelapse'))],
    [`${environment.PUBLIC_DIR||'/app/public'}/timelapse`,resolve(value('PUBLIC_TIMELAPSE_HOST_DIR','./data/generated-timelapse'))],
    [environment.SENSOR_AUTHORITY_DIR||'/data/sensor-authority',resolve(value('SENSOR_AUTHORITY_HOST_DIR','./data/sensor-authority'))],
    [environment.BACKUP_EXPORT_STAGING_DIR||'/data/backup-export-staging',resolve(value('BACKUP_EXPORT_STAGING_HOST_DIR','./data/backup-export-staging'))],
    [environment.BACKUP_RESTORE_STAGING_DIR||'/data/backup-restore-staging',resolve(value('BACKUP_RESTORE_STAGING_HOST_DIR','./data/backup-restore-staging'))],
    [environment.EVERGREEN_INSTALLATION_STATE_DIR||'/data/evergreen-installation-state',resolve(value('EVERGREEN_INSTALLATION_STATE_HOST_DIR','./data/evergreen-installation-state'))]
  ]);
  if (environment.MEDIA_QUALITY_CACHE_DIR === '/data/media-quality-cache') expected.set(environment.MEDIA_QUALITY_CACHE_DIR,
    resolve(value('MEDIA_QUALITY_CACHE_HOST_DIR', './data/media-quality-cache')));
  if (environment.BACKUP_RETENTION_AUDIT_DIR === '/data/backup-retention-audit') expected.set(environment.BACKUP_RETENTION_AUDIT_DIR,
    resolve(value('BACKUP_RETENTION_AUDIT_HOST_DIR', './data/backup-retention-audit')));
  if (environment.BACKUP_SCHEDULE_STATE_DIR === '/data/backup-scheduler-state') expected.set(environment.BACKUP_SCHEDULE_STATE_DIR,
    resolve(value('BACKUP_SCHEDULE_STATE_HOST_DIR', './data/backup-scheduler-state')));
  return expected;
}

function validateInternalSources({ cwd, envContent, composeConfig, sensorRecoveryProfile = false }) {
  const expected=expectedVolumeSources({cwd,envContent,composeConfig}),volumes=composeConfig.services.app.volumes||[];
  for(const volume of volumes){if(sensorRecoveryProfile&&volume&&volume.target==='/data/sensor-recovery')continue;if(!volume||typeof volume!=='object'||Array.isArray(volume))throw new Error('Compose preflight failed: rendered internal volumes must be structured.');const source=path.resolve(volume.source),wanted=expected.get(volume.target);if(!wanted||source!==wanted||volume.read_only===true)throw new Error('Compose preflight failed: internal runtime mount source or mode differs from the reviewed configuration.');}
  const configuredPort=parseEnvValue(envContent,'PORT')||'3003',port=composeConfig.services.app.ports[0];if(String(port.target)!==configuredPort||String(port.published)!==configuredPort)throw new Error('Compose preflight failed: internal runtime port differs from the configured app port.');
}

function validateResidentProfileHostBase({
  cwd,
  envContent,
  composeConfig,
  realpathSync = fs.realpathSync,
  lstatSync = fs.lstatSync
}) {
  const hostDirKeys = [
    'NOTES_HOST_DIR',
    'RESIDENT_PROFILE_AUTHORITY_HOST_DIR',
    'DEMO_NOTES_HOST_DIR',
    'TIMELAPSE_HOST_DIR',
    'PUBLIC_TIMELAPSE_HOST_DIR',
    'SENSOR_AUTHORITY_HOST_DIR',
    'BACKUP_EXPORT_STAGING_HOST_DIR',
    'BACKUP_RESTORE_STAGING_HOST_DIR',
    'BACKUP_RETENTION_AUDIT_HOST_DIR',
    'BACKUP_SCHEDULE_STATE_HOST_DIR',
    'EVERGREEN_INSTALLATION_STATE_HOST_DIR'
  ];
  const defaultValues = {
    NOTES_HOST_DIR: './data/notes',
    RESIDENT_PROFILE_AUTHORITY_HOST_DIR: './data/resident-profile-authority',
    DEMO_NOTES_HOST_DIR: './data/demo-notes',
    TIMELAPSE_HOST_DIR: './data/timelapse',
    PUBLIC_TIMELAPSE_HOST_DIR: './data/generated-timelapse',
    SENSOR_AUTHORITY_HOST_DIR: './data/sensor-authority',
    BACKUP_EXPORT_STAGING_HOST_DIR: './data/backup-export-staging',
    BACKUP_RESTORE_STAGING_HOST_DIR: './data/backup-restore-staging',
    BACKUP_RETENTION_AUDIT_HOST_DIR: './data/backup-retention-audit',
    BACKUP_SCHEDULE_STATE_HOST_DIR: './data/backup-scheduler-state',
    EVERGREEN_INSTALLATION_STATE_HOST_DIR: './data/evergreen-installation-state'
  };
  const configuredPaths = hostDirKeys.map(key => parseEnvValue(envContent, key) || defaultValues[key]);
  const hasAbsolute = configuredPaths.some(p => path.isAbsolute(p));
  const hasRelative = configuredPaths.some(p => !path.isAbsolute(p));
  const isMixed = hasAbsolute && hasRelative;
  const envBase = parseEnvValue(envContent, 'RESIDENT_PROFILE_AUTHORITY_HOST_BASE_DIR');
  const renderedBase = composeConfig?.services?.app?.environment?.RESIDENT_PROFILE_AUTHORITY_HOST_BASE_DIR || '';

  if (isMixed && !envBase) {
    throw new Error('Compose preflight failed: mixed host data paths require RESIDENT_PROFILE_AUTHORITY_HOST_BASE_DIR.');
  }
  if (envBase) {
    if (!path.isAbsolute(envBase)) {
      throw new Error('Compose preflight failed: RESIDENT_PROFILE_AUTHORITY_HOST_BASE_DIR must be an absolute path.');
    }
    let canonicalCwd;
    try {
      const stat = lstatSync(cwd);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new Error('Compose preflight failed: canonical checkout directory is unsafe.');
      }
      canonicalCwd = realpathSync(cwd);
    } catch (error) {
      if (error.message.startsWith('Compose preflight failed:')) throw error;
      throw new Error('Compose preflight failed: canonical checkout directory is unsafe.');
    }
    if (path.resolve(envBase) !== canonicalCwd || realpathSync(envBase) !== canonicalCwd) {
      throw new Error('Compose preflight failed: RESIDENT_PROFILE_AUTHORITY_HOST_BASE_DIR must match the canonical checkout directory.');
    }
    if (renderedBase !== envBase) {
      throw new Error('Compose preflight failed: rendered app container RESIDENT_PROFILE_AUTHORITY_HOST_BASE_DIR differs from .env.');
    }
  } else if (renderedBase) {
    throw new Error('Compose preflight failed: rendered app container RESIDENT_PROFILE_AUTHORITY_HOST_BASE_DIR differs from .env.');
  }
}

function renderComposeJson({ cwd, composeFiles = [], execFile = execFileSync, environment } = {}) {
  const args = ['compose', ...composeFiles.flatMap(file => ['-f', file]), 'config', '--format', 'json'];
  const options = { cwd, encoding: 'utf8' };
  if (environment !== undefined) options.env = environment;
  return execFile('docker', args, options);
}

function run({
  argv = [],
  cwd = path.resolve(__dirname, '..'),
  readFileSync = fs.readFileSync,
  existsSync = fs.existsSync,
  lstatSync = fs.lstatSync,
  realpathSync = fs.realpathSync,
  readdirSync = fs.readdirSync,
  checkPosixAcls = assertNoPosixAcls,
  dockerContext = null,
  inspectRuntimeLineage = undefined,
  execFile = execFileSync,
  logger = console
} = {}) {
  const envPath = path.join(cwd, '.env');
  if (!existsSync(envPath)) {
    throw new Error(
      'Compose preflight failed: .env is missing. Deploy from the configured canonical checkout.'
    );
  }

  const envContent = readFileSync(envPath, 'utf8');
  validateReleaseMetadataOverrides(envContent);
  const expected = parseEnvValue(envContent, 'PI_API_URL');
  const configuredMode = imageModeConfig(envContent).mode;
  const parsedArgs = parsePreflightArgs(argv);
  const requestedFiles = parsedArgs.composeFiles;
  const sensorHistoryProfile = parsedArgs.sensorHistoryProfile;
  const composeFiles = validateComposeFiles({ cwd, composeFiles: requestedFiles, lstatSync, realpathSync });
  const sensorRecoveryProfile = validateInternalComposeFiles(cwd, configuredMode, composeFiles, sensorHistoryProfile);
  const renderedJson = renderComposeJson({ cwd, composeFiles, execFile });
  const composeConfig = JSON.parse(renderedJson);
  let baselineConfig;
  let rawSensorRecoveryOverlay;
  if (sensorRecoveryProfile) {
    const baselineFiles = expectedInternalComposeFiles(cwd);
    baselineConfig = JSON.parse(renderComposeJson({ cwd, composeFiles: baselineFiles, execFile }));
    try {
      rawSensorRecoveryOverlay = readFileSync(composeFiles[2], 'utf8');
    } catch (_) {
      throw new Error('Compose preflight failed: reviewed sensor recovery overlay source could not be read.');
    }
  }
  validatePiApiUrl(expected, composeConfig);
  const imageMode = validateImagePolicy(envContent, composeConfig);
  validateVersionHealthcheck(composeConfig);
  validateRenderedPort(composeConfig);
  validateHostBinding(envContent, composeConfig);
  if (imageMode !== 'internal' && (composeConfig.services.app.ports || []).length > 1) {
    throw new Error('Compose preflight failed: non-internal runtime must not publish multiple app ports.');
  }
  validateResidentProfileHostBase({ cwd, envContent, composeConfig, realpathSync, lstatSync });
  const mediaCache = validateMediaQualityCache({ cwd, envContent, composeConfig, lstatSync, realpathSync, checkPosixAcls });
  const retentionAudit = validateRetentionAuditMount({ cwd, envContent, composeConfig, lstatSync, realpathSync, checkPosixAcls });
  const runtimeLineageInspector = inspectRuntimeLineage === undefined
    ? (params => inspectRuntimeScheduleLineage({ ...params, context: dockerContext, execFile }))
    : inspectRuntimeLineage;
  const scheduleState = validateScheduleStateMount({
    cwd, envContent, composeConfig, lstatSync, realpathSync, readdirSync, checkPosixAcls,
    ...(typeof runtimeLineageInspector === 'function' ? { inspectRuntimeLineage: runtimeLineageInspector } : {})
  });
  if (imageMode === 'internal') {
    validateInternalRuntimePolicy(composeConfig, { sensorRecoveryProfile, mediaCache, retentionAudit, scheduleState });
    validateInternalSources({ cwd, envContent, composeConfig, sensorRecoveryProfile });
    if (sensorRecoveryProfile) {
      validateSensorRecoveryProfile({
        cwd,
        envContent,
        rawOverlay: rawSensorRecoveryOverlay,
        baselineConfig,
        composeConfig,
        protectedRoots: [...expectedVolumeSources({ cwd, envContent, composeConfig: baselineConfig }).values()],
        parseEnvValue,
        sensorHistoryProfile,
        lstatSync,
        realpathSync
      });
    }
  }
  const renderedHash=crypto.createHash('sha256').update(renderedJson).digest('hex');
  logger.log(
    expected
      ? 'Compose sensor preflight passed: PI_API_URL is present and matches .env.'
      : 'Compose sensor preflight passed: sensorless mode is intentionally configured.'
  );
  logger.log(`Compose image preflight passed: ${imageMode} mode is fail-closed.`);
  logger.log(`Compose sensor history profile selected: ${sensorHistoryProfile}.`);
  logger.log(`Compose render binding: ${renderedHash}; files: ${composeFiles.join(',') || 'implicit-development-defaults'}.`);
  return { imageMode, renderedHash, composeFiles, sensorHistoryProfile,
    markerStateSource: expectedVolumeSources({ cwd, envContent, composeConfig })
      .get(composeConfig.services.app.environment.EVERGREEN_INSTALLATION_STATE_DIR || '/data/evergreen-installation-state') };
}

function runCli(isMain, execute, argv, logger, processLike) {
  if (!isMain) return false;
  try {
    execute({ argv });
    return true;
  } catch (error) {
    logger.error(error.message);
    processLike.exitCode = 1;
    return false;
  }
}

runCli(require.main === module, run, process.argv.slice(2), console, process);

module.exports = {
  DEFAULT_DEVELOPMENT_IMAGE,
  INTERNAL_IMAGE_RE,
  OFFLINE_IMAGE_RE,
  DEVELOPMENT_IMAGE_RE,
  QUARANTINED_RELEASE_2_1_0_DIGESTS,
  QUARANTINED_RELEASE_2_1_0_ERROR,
  QUARANTINED_INTERNAL_RELEASES,
  BASE_COMPOSE_FILE,
  INTERNAL_COMPOSE_FILE,
  SENSOR_RECOVERY_COMPOSE_FILE,
  INTERNAL_REQUIRED_MOUNTS,
  isQuarantinedInternalImage,
  quarantinedReleaseForImage,
  parseEnvValue,
  imageModeConfig,
  expectedModePolicy,
  renderComposeJson,
  run,
  validatePiApiUrl,
  validateImagePolicy,
  validateVersionHealthcheck,
  parseArgs,
  validateComposeFiles,
  expectedInternalComposeFiles,
  validateInternalComposeFiles,
  volumeTargets,
  validateInternalRuntimePolicy
  ,validateReleaseMetadataOverrides
  ,expectedVolumeSources
  ,validateInternalSources
  ,validateResidentProfileHostBase
  ,runCli
  ,validateMediaQualityCache
  ,validateRetentionAuditMount
  ,validateScheduleStateMount
  ,assertNoPosixAcls
  ,buildRuntimeScheduleLineageArgs
  ,inspectRuntimeScheduleLineage
  ,needsRuntimeScheduleLineageProbe
};
