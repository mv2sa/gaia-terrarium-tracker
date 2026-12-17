'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { validateImagePolicy, imageModeConfig, renderComposeJson } = require('./check-compose-env');
const { FILE, FRESH_SOURCE, readRaw } = require('../lib/app-data-format-marker-core');
const {
  JOURNAL_FILE, JOURNAL_VERSION, MAX_JOURNAL_BYTES,
  validateState, readExactPrivateFile, sameRootIdentity
} = require('../lib/backup-schedule-journal-schema');
const { fsyncDirectory } = require('../lib/atomic-write');
const { openPrivateStagingRoot } = require('../lib/backup-managed-export-staging');

const BINDS = [
  ['notes', '/data/notes'],
  ['resident-profile-authority', '/data/resident-profile-authority'],
  ['demo-notes', '/data/demo-notes'],
  ['timelapse', '/data/timelapse'],
  ['generated-timelapse', '/app/public/timelapse'],
  ['sensor-authority', '/data/sensor-authority'],
  ['evergreen-installation-state', '/data/evergreen-installation-state'],
  ['backup-retention-audit', '/data/backup-retention-audit'],
  ['backup-scheduler-state', '/data/backup-scheduler-state'],
  ['media-quality-cache', '/data/media-quality-cache']
];

const STATE_ROOT = 'evergreen-installation-state';
const NATIVE_ROOTS = {
  NOTES_DIR: 'notes',
  RESIDENT_PROFILE_AUTHORITY_DIR: 'resident-profile-authority',
  DEMO_NOTES_DIR: 'demo-notes',
  TIMELAPSE_DIR: 'timelapse',
  SENSOR_AUTHORITY_DIR: 'sensor-authority',
  EVERGREEN_INSTALLATION_STATE_DIR: STATE_ROOT,
  MEDIA_QUALITY_CACHE_DIR: 'media-quality-cache',
  BACKUP_EXPORT_STAGING_DIR: 'backup-export-staging',
  BACKUP_RESTORE_STAGING_DIR: 'backup-restore-staging',
  UPLOAD_STAGING_DIR: 'upload-staging',
  TMPDIR: 'tmp'
};
// Keep the first-start profile closed so unchecked environment overrides cannot
// point the documented native launch at other state or enable integrations.
const NATIVE_ENV_KEYS = new Set([
  ...Object.keys(NATIVE_ROOTS), 'PATH', 'HOME', 'LANG', 'TZ', 'PORT', 'BIND_HOST',
  'NODE_ENV', 'PI_API_URL', 'TRUST_PROXY', 'LOCAL_AUTH_COOKIE_SECURE'
]);

function refuse() { throw new Error('Fresh source initialization refused; verify the documented fresh-install prerequisites.'); }

function checkConfiguration(root, config, envContent, uid, gid) {
  if (!uid || !gid || Object.keys(config.services || {}).join(',') !== 'app') refuse();
  const app = config.services.app;
  const mode = imageModeConfig(envContent);
  if (mode.mode !== 'development' || Number(mode.uid) !== uid || Number(mode.gid) !== gid ||
      validateImagePolicy(envContent, config) !== 'development' ||
      !app.build || app.build.context !== root || app.user !== `${uid}:${gid}`) refuse();
  const env = app.environment || {};
  if (![undefined, null, '', '1'].includes(env.EVERGREEN_CUTOVER) ||
      env.LOCAL_AUTH_ENABLED === '0' || env.TERRARIUM_HELPERS_ONLY === '1' ||
      env.JEST_WORKER_ID != null) refuse();
  const expectedPaths = {
    NOTES_DIR: '/data/notes', RESIDENT_PROFILE_AUTHORITY_DIR: '/data/resident-profile-authority',
    DEMO_NOTES_DIR: '/data/demo-notes', TIMELAPSE_DIR: '/data/timelapse',
    PUBLIC_DIR: '/app/public', SENSOR_AUTHORITY_DIR: '/data/sensor-authority',
    EVERGREEN_INSTALLATION_STATE_DIR: '/data/evergreen-installation-state',
    BACKUP_RETENTION_AUDIT_DIR: '/data/backup-retention-audit',
    BACKUP_SCHEDULE_STATE_DIR: '/data/backup-scheduler-state',
    MEDIA_QUALITY_CACHE_DIR: '/data/media-quality-cache'
  };
  for (const [key, value] of Object.entries(expectedPaths)) if (env[key] !== value) refuse();
  const safeSensitive = {
    SENSOR_AUTHORITY_ENABLED: '0', SENSOR_AUTHORITY_ARCHIVE_ENABLED: '0', SENSOR_HISTORY_SOURCE: 'pi',
    SENSOR_AUTHORITY_DIR: '/data/sensor-authority', SENSOR_AUTHORITY_HOST_DIR: './data/sensor-authority',
    SENSOR_RECOVERY_HOST_DIR: './data/sensor-recovery',
    SMTP_PORT: '587', SMTP_SECURE: 'false'
  };
  for (const [key, value] of Object.entries(env)) {
    if (/(SENSOR|AUTHORITY|PI_API|SMTP|CAMERA|OPENAI|OPENROUTER|ANTHROPIC|GEMINI|GOOGLE_API|GITHUB_TOKEN|GITHUB_MODELS|AI_PROVIDER|AGY_CLI|COPILOT_CLI|RESTORE)/i.test(key) &&
        value != null && String(value) !== '' && String(value) !== safeSensitive[key] &&
        !['RESIDENT_PROFILE_AUTHORITY_DIR', 'RESIDENT_PROFILE_AUTHORITY_HOST_DIR'].includes(key) &&
        !['BACKUP_RESTORE_STAGING_DIR', 'BACKUP_RESTORE_STAGING_HOST_DIR'].includes(key)) refuse();
  }
  const volumes = app.volumes;
  if (!Array.isArray(volumes) || volumes.length !== BINDS.length) refuse();
  for (const [name, target] of BINDS) {
    const matches = volumes.filter(v => v && v.target === target);
    if (matches.length !== 1 || matches[0].type !== 'bind' || matches[0].read_only === true ||
        matches[0].source !== path.join(root, 'data', name)) refuse();
  }
}

function readResumableFreshMarker(stateDir, uid, gid) {
  try {
    const stat = fs.lstatSync(path.join(stateDir, FILE));
    if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== uid || stat.gid !== gid ||
        (stat.mode & 0o777) !== 0o600 || stat.nlink !== 1) return null;
    const raw = readRaw(stateDir);
    if (raw.value?.initialized_from !== FRESH_SOURCE || raw.value?.app_data_format_version !== 2) return null;
    return raw.value;
  } catch (_) {
    return null;
  }
}

const FRESH_SCHEDULE_TEMP_RE = /^\.fresh-schedule-[0-9a-f]{32}\.tmp$/;

function inspectRoots({ data, names }, uid, gid, allowedStateEntry = null, allowScheduleArtifacts = false) {
  const dirs = [data, ...names.map(name => path.join(data, name))];
  const identities = dirs.map(dir => {
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(dir) !== dir ||
        (stat.mode & 0o7777) !== 0o700 || stat.uid !== uid || stat.gid !== gid) refuse();
    return `${stat.dev}:${stat.ino}`;
  });
  if (new Set(identities).size !== identities.length) refuse();
  const entries = fs.readdirSync(data).sort();
  if (entries.join('\0') !== [...names].sort().join('\0')) refuse();
  for (const name of names) {
    const entriesInDir = fs.readdirSync(path.join(data, name));
    if (name === STATE_ROOT && allowedStateEntry) {
      if (entriesInDir.length !== 1 || entriesInDir[0] !== allowedStateEntry) refuse();
    } else if (name === 'backup-scheduler-state' && allowScheduleArtifacts) {
      const okEmpty = entriesInDir.length === 0;
      const okTempOnly = entriesInDir.length === 1 && FRESH_SCHEDULE_TEMP_RE.test(entriesInDir[0]);
      const okTempAndJournal = entriesInDir.length === 2 &&
        entriesInDir.includes(JOURNAL_FILE) &&
        entriesInDir.some(e => FRESH_SCHEDULE_TEMP_RE.test(e));
      if (!okEmpty && !okTempOnly && !okTempAndJournal) refuse();
    } else if (entriesInDir.length) refuse();
  }
  return identities;
}

function composeLayout({ cwd, execFile, environment, uid, gid }) {
  const root = path.resolve(cwd);
  if (fs.realpathSync(root) !== root || !fs.lstatSync(root).isDirectory()) refuse();
  if (Object.keys(environment).some(key => key.startsWith('COMPOSE_'))) refuse();
  if (!fs.lstatSync(path.join(root, 'docker-compose.yml')).isFile()) refuse();
  for (const name of ['compose.yaml', 'compose.yml', 'docker-compose.yaml',
    'compose.override.yml', 'compose.override.yaml', 'docker-compose.override.yml', 'docker-compose.override.yaml']) {
    try { fs.lstatSync(path.join(root, name)); refuse(); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  const envContent = fs.readFileSync(path.join(root, '.env'), 'utf8');
  if (/^[^\S\r\n]*(?:export[^\S\r\n]+)?COMPOSE_\w+[^\S\r\n]*(?:[=:]|$)/m.test(envContent)) refuse();
  // Match the file discovery used by the documented preflight and deploy:app.
  const rendered = renderComposeJson({ cwd: root, execFile, environment });
  checkConfiguration(root, JSON.parse(rendered), envContent, uid, gid);
  return { data: path.join(root, 'data'), names: BINDS.map(([name]) => name) };
}

function nativeLayout(environment, uid, gid) {
  if (!uid || !gid || Object.keys(environment).some(key => !NATIVE_ENV_KEYS.has(key))) refuse();
  if (environment.PI_API_URL || (environment.NODE_ENV !== undefined && environment.NODE_ENV !== 'production')) refuse();
  if (!environment.NOTES_DIR || !path.isAbsolute(environment.NOTES_DIR)) refuse();
  const data = path.dirname(environment.NOTES_DIR);
  for (const [key, name] of Object.entries(NATIVE_ROOTS)) {
    if (environment[key] !== path.join(data, name)) refuse();
  }
  // Startup opens this staging root through Linux directory descriptors and
  // verifies every ancestor. Check the same boundary before publishing.
  const { fd } = openPrivateStagingRoot(fs, path, environment.BACKUP_EXPORT_STAGING_DIR, false);
  fs.closeSync(fd);
  return { data, names: Object.values(NATIVE_ROOTS) };
}

function buildExpectedFreshScheduleBytes(schedDir, uid, gid) {
  const dirStat = fs.lstatSync(schedDir);
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink() || fs.realpathSync(schedDir) !== schedDir ||
      (dirStat.mode & 0o7777) !== 0o700 || dirStat.uid !== uid || dirStat.gid !== gid) refuse();
  const rootIdentity = { dev: dirStat.dev, ino: dirStat.ino, uid: dirStat.uid, mode: dirStat.mode & 0o7777 };
  const initialState = validateState({
    version: JOURNAL_VERSION, rootIdentity,
    latestVerifiedCycle: null, activeCycle: null, retryState: null,
    reconciliationLatched: null, restoreFenced: false, runs: []
  }, uid);
  if (!initialState) refuse();
  return { rootIdentity, bytes: Buffer.from(`${JSON.stringify(initialState)}\n`, 'utf8') };
}

function recoverInterruptedScheduleState(schedDir, uid, gid) {
  const { rootIdentity, bytes: expectedBytes } = buildExpectedFreshScheduleBytes(schedDir, uid, gid);
  const entries = fs.readdirSync(schedDir);
  if (entries.length === 0) return false;
  const tempName = entries.find(e => FRESH_SCHEDULE_TEMP_RE.test(e));
  if (!tempName) refuse();
  const tempPath = path.join(schedDir, tempName);
  const journalPath = path.join(schedDir, JOURNAL_FILE);
  const readOwned = (p, expectedNlink) => {
    const lst = fs.lstatSync(p);
    if (!lst.isFile() || lst.isSymbolicLink() || lst.uid !== uid || lst.gid !== gid ||
        (lst.mode & 0o7777) !== 0o600 || lst.nlink !== expectedNlink || lst.size > MAX_JOURNAL_BYTES) refuse();
    const fd = fs.openSync(p, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) |
      (fs.constants.O_CLOEXEC || 0) | (fs.constants.O_NONBLOCK || 0));
    try {
      const fst = fs.fstatSync(fd);
      if (!fst.isFile() || fst.dev !== lst.dev || fst.ino !== lst.ino || fst.size !== lst.size || fst.nlink !== expectedNlink) refuse();
      return { stat: fst, bytes: fs.readFileSync(fd) };
    } finally { fs.closeSync(fd); }
  };
  if (entries.length === 1) {
    // Interrupted after creating temp (before linkSync): allow empty/truncated OR matching expected bytes owned by uid:gid
    const { bytes } = readOwned(tempPath, 1);
    if (bytes.length > expectedBytes.length || !expectedBytes.subarray(0, bytes.length).equals(bytes)) refuse();
    fs.unlinkSync(tempPath);
    fsyncDirectory(fs, schedDir);
    return false;
  }
  if (entries.length === 2 && entries.includes(JOURNAL_FILE)) {
    // Interrupted after linkSync and before unlinkSync(temp): both names must share the exact same inode and expected bytes!
    const t = readOwned(tempPath, 2);
    const j = readOwned(journalPath, 2);
    if (t.stat.dev !== j.stat.dev || t.stat.ino !== j.stat.ino || !j.bytes.equals(expectedBytes)) refuse();
    fs.unlinkSync(tempPath);
    fsyncDirectory(fs, schedDir);
    const { bytes: verifiedBytes } = readExactPrivateFile(
      fs, journalPath, uid, MAX_JOURNAL_BYTES, 'BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE'
    );
    const verified = validateState(JSON.parse(verifiedBytes.toString('utf8')), uid);
    if (!verified || !sameRootIdentity(verified.rootIdentity, rootIdentity) || !verifiedBytes.equals(expectedBytes)) refuse();
    return true;
  }
  refuse();
}

function publishFreshScheduleJournal(schedDir, uid, gid) {
  const { rootIdentity, bytes } = buildExpectedFreshScheduleBytes(schedDir, uid, gid);
  const tempName = `.fresh-schedule-${crypto.randomBytes(16).toString('hex')}.tmp`;
  const temp = path.join(schedDir, tempName);
  let owned = false;
  let tempIdentity;
  try {
    const fd = fs.openSync(temp, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY |
      (fs.constants.O_NOFOLLOW || 0), 0o600);
    owned = true;
    try {
      fs.fchmodSync(fd, 0o600);
      const stat = fs.fstatSync(fd);
      if (stat.uid !== uid || stat.gid !== gid || stat.nlink !== 1) refuse();
      tempIdentity = `${stat.dev}:${stat.ino}`;
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.linkSync(temp, path.join(schedDir, JOURNAL_FILE));
    owned = false;
    fs.unlinkSync(temp);
    fsyncDirectory(fs, schedDir);
    const { bytes: verifiedBytes } = readExactPrivateFile(
      fs, path.join(schedDir, JOURNAL_FILE), uid, MAX_JOURNAL_BYTES, 'BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE'
    );
    const verified = validateState(JSON.parse(verifiedBytes.toString('utf8')), uid);
    if (!verified || !sameRootIdentity(verified.rootIdentity, rootIdentity) || !verifiedBytes.equals(bytes)) refuse();
  } finally {
    if (owned && tempIdentity) {
      try {
        const stat = fs.lstatSync(temp);
        if (stat.isFile() && `${stat.dev}:${stat.ino}` === tempIdentity) fs.unlinkSync(temp);
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }
}

function publishMarker(layout, uid, gid, now) {
  const state = path.join(layout.data, STATE_ROOT);
  const needsScheduleJournal = layout.names.includes('backup-scheduler-state');
  const existingStateEntries = (() => {
    try { return fs.readdirSync(state); } catch (_) { return []; }
  })();
  // Safely resume an interrupted fresh-install publication where app-data-format.json was
  // committed with fresh_source_install provenance before backup-scheduler-state was initialized,
  // while every other root remains strictly empty and verified against its exact identity.
  if (needsScheduleJournal && existingStateEntries.length === 1 && existingStateEntries[0] === FILE) {
    const identities = inspectRoots(layout, uid, gid, FILE, true);
    const resumed = readResumableFreshMarker(state, uid, gid);
    if (!resumed) refuse();
    const schedDir = path.join(layout.data, 'backup-scheduler-state');
    const alreadyPublished = recoverInterruptedScheduleState(schedDir, uid, gid);
    if (!alreadyPublished) publishFreshScheduleJournal(schedDir, uid, gid);
    const afterDirs = [layout.data, ...layout.names.map(name => path.join(layout.data, name))];
    const afterIds = afterDirs.map(dir => {
      const st = fs.lstatSync(dir);
      return `${st.dev}:${st.ino}`;
    });
    if (afterIds.some((id, i) => id !== identities[i])) refuse();
    return resumed;
  }
  const identities = inspectRoots(layout, uid, gid);
  const tempName = `.fresh-source-${crypto.randomBytes(16).toString('hex')}.tmp`;
  const temp = path.join(state, tempName);
  const bytes = Buffer.from(`${JSON.stringify({ schema_version: 1, app_data_format_version: 2,
    initialized_from: FRESH_SOURCE, initialized_at: now().toISOString() })}\n`);
  let owned = false;
  let tempIdentity;
  try {
    const fd = fs.openSync(temp, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY |
      (fs.constants.O_NOFOLLOW || 0), 0o600);
    owned = true;
    try {
      fs.fchmodSync(fd, 0o600);
      const stat = fs.fstatSync(fd);
      if (stat.uid !== uid || stat.gid !== gid || stat.nlink !== 1) refuse();
      tempIdentity = `${stat.dev}:${stat.ino}`;
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    if (inspectRoots(layout, uid, gid, tempName).some((id, i) => id !== identities[i])) refuse();
    const tempStat = fs.lstatSync(temp);
    if (!tempStat.isFile() || tempStat.nlink !== 1 || `${tempStat.dev}:${tempStat.ino}` !== tempIdentity) refuse();
    fs.linkSync(temp, path.join(state, FILE));
    owned = false;
    fs.unlinkSync(temp);
    fsyncDirectory(fs, state);
    const result = readRaw(state);
    const stat = fs.lstatSync(path.join(state, FILE));
    if (stat.uid !== uid || stat.gid !== gid || !result.bytes.equals(bytes)) refuse();
    if (needsScheduleJournal) {
      if (inspectRoots(layout, uid, gid, FILE).some((id, i) => id !== identities[i])) refuse();
      publishFreshScheduleJournal(path.join(layout.data, 'backup-scheduler-state'), uid, gid);
    }
    return result.value;
  } finally {
    if (owned && tempIdentity) {
      try {
        const stat = fs.lstatSync(temp);
        if (stat.isFile() && `${stat.dev}:${stat.ino}` === tempIdentity) fs.unlinkSync(temp);
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }
}

function run({ argv = [], cwd = path.resolve(__dirname, '..'), execFile,
  environment = process.env, uid = process.getuid(), gid = process.getgid(), now = () => new Date() } = {}) {
  const native = argv.length === 2 && argv.includes('--native') && argv.includes('--apply');
  if (!native && (argv.length !== 1 || argv[0] !== '--apply')) refuse();
  const layout = native
    ? nativeLayout(environment, uid, gid)
    : composeLayout({ cwd, execFile, environment, uid, gid });
  return publishMarker(layout, uid, gid, now);
}

if (require.main === module) {
  try {
    run({ argv: process.argv.slice(2) });
    console.log('Fresh source installation marker initialized.');
  } catch (_) {
    console.error('Fresh source initialization refused; verify the documented fresh-install prerequisites.');
    process.exitCode = 1;
  }
}

module.exports = { BINDS, run };
