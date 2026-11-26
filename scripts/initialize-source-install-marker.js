'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { validateImagePolicy, imageModeConfig, renderComposeJson } = require('./check-compose-env');
const { FILE, FRESH_SOURCE, readRaw } = require('../lib/app-data-format-marker-core');
const { fsyncDirectory } = require('../lib/atomic-write');

const BINDS = [
  ['notes', '/data/notes'],
  ['resident-profile-authority', '/data/resident-profile-authority'],
  ['demo-notes', '/data/demo-notes'],
  ['timelapse', '/data/timelapse'],
  ['generated-timelapse', '/app/public/timelapse'],
  ['sensor-authority', '/data/sensor-authority'],
  ['evergreen-installation-state', '/data/evergreen-installation-state'],
  ['media-quality-cache', '/data/media-quality-cache']
];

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

function inspectRoots(root, uid, gid, allowedTemp) {
  const data = path.join(root, 'data');
  const dirs = [data, ...BINDS.map(([name]) => path.join(data, name))];
  const identities = dirs.map(dir => {
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(dir) !== dir ||
        (stat.mode & 0o7777) !== 0o700 || stat.uid !== uid || stat.gid !== gid) refuse();
    return `${stat.dev}:${stat.ino}`;
  });
  if (new Set(identities).size !== identities.length) refuse();
  const entries = fs.readdirSync(data).sort();
  if (entries.join('\0') !== BINDS.map(([name]) => name).sort().join('\0')) refuse();
  for (const [name] of BINDS) {
    const entriesInDir = fs.readdirSync(path.join(data, name));
    if (name === 'evergreen-installation-state' && allowedTemp) {
      if (entriesInDir.length !== 1 || entriesInDir[0] !== allowedTemp) refuse();
    } else if (entriesInDir.length) refuse();
  }
  return identities;
}

function run({ argv = [], cwd = path.resolve(__dirname, '..'), execFile,
  environment = process.env, uid = process.getuid(), gid = process.getgid(), now = () => new Date() } = {}) {
  if (argv.length !== 1 || argv[0] !== '--apply') refuse();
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
  const identities = inspectRoots(root, uid, gid);
  const state = path.join(root, 'data', 'evergreen-installation-state');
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
    if (inspectRoots(root, uid, gid, tempName).some((id, i) => id !== identities[i])) refuse();
    const tempStat = fs.lstatSync(temp);
    if (!tempStat.isFile() || tempStat.nlink !== 1 || `${tempStat.dev}:${tempStat.ino}` !== tempIdentity) refuse();
    fs.linkSync(temp, path.join(state, FILE));
    owned = false;
    fs.unlinkSync(temp);
    fsyncDirectory(fs, state);
    const result = readRaw(state);
    const stat = fs.lstatSync(path.join(state, FILE));
    if (stat.uid !== uid || stat.gid !== gid || !result.bytes.equals(bytes)) refuse();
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

if (require.main === module) {
  try {
    run({ argv: process.argv.slice(2) });
    console.log('Fresh source installation marker initialized.');
  } catch (_) {
    console.error('Fresh source initialization refused; verify the documented fresh-install prerequisites.');
    process.exitCode = 1;
  }
}

module.exports = { BINDS, checkConfiguration, inspectRoots, run };
