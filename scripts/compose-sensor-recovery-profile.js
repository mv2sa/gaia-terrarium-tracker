'use strict';

const fs = require('fs');
const path = require('path');
const { isDeepStrictEqual } = require('util');

const SENSOR_RECOVERY_TARGET = '/data/sensor-recovery';
const SENSOR_RECOVERY_HOST_SOURCE = '${SENSOR_RECOVERY_HOST_DIR:?Set the approved private sensor recovery host directory}';
const SENSOR_RECOVERY_ROOT_EXPRESSION = '${SENSOR_RECOVERY_ROOT:-/data/sensor-recovery}';
const SENSOR_HISTORY_PROFILE_DORMANT = 'dormant';
const SENSOR_HISTORY_PROFILE_BACKUP = 'backup';
const SENSOR_HISTORY_PROFILES = Object.freeze([
  SENSOR_HISTORY_PROFILE_DORMANT,
  SENSOR_HISTORY_PROFILE_BACKUP
]);
const SENSOR_CONTROL_FLAGS = Object.freeze([
  'SENSOR_ASSIGNMENT_CONTROLS_ENABLED',
  'SENSOR_ASSIGNMENT_PUBLISH_ENABLED',
  'SENSOR_PURPOSE_EDIT_ENABLED'
]);

function fail(message) {
  throw new Error(`Compose preflight failed: ${message}`);
}

function isDisabled(value) {
  return value === undefined || value === null || value === '' || value === '0';
}

function effectiveHistorySource(value) {
  if (value !== undefined && value !== null && value !== '' && typeof value !== 'string') {
    fail('SENSOR_HISTORY_SOURCE must be pi or server in .env and the reviewed Compose render.');
  }
  const selected = value || 'server';
  const normalized = selected.trim().toLowerCase();
  if (normalized !== 'pi' && normalized !== 'server') {
    fail('SENSOR_HISTORY_SOURCE must be pi or server in .env and the reviewed Compose render.');
  }
  return normalized;
}

function validateBackupPosture({ envContent, baselineEnvironment, environment, parseEnvValue }) {
  for (const [key, expected] of [
    ['SENSOR_AUTHORITY_ARCHIVE_ENABLED', '1'],
    ['SENSOR_AUTHORITY_ENABLED', '1'],
    ['SENSOR_AUTHORITY_RUNTIME_SCHEMA', 'v10']
  ]) {
    if (parseEnvValue(envContent, key) !== expected ||
        baselineEnvironment[key] !== expected || environment[key] !== expected) {
      fail(`${key} must be ${expected} in .env and the reviewed Compose render.`);
    }
  }

  for (const key of SENSOR_CONTROL_FLAGS) {
    if (!isDisabled(parseEnvValue(envContent, key)) ||
        !isDisabled(baselineEnvironment[key]) || !isDisabled(environment[key])) {
      fail(`${key} must remain disabled in .env and the reviewed Compose render.`);
    }
  }

  const configuredSource = effectiveHistorySource(parseEnvValue(envContent, 'SENSOR_HISTORY_SOURCE'));
  const baselineSource = effectiveHistorySource(baselineEnvironment.SENSOR_HISTORY_SOURCE);
  const renderedSource = effectiveHistorySource(environment.SENSOR_HISTORY_SOURCE);
  if (configuredSource !== baselineSource || configuredSource !== renderedSource) {
    fail('SENSOR_HISTORY_SOURCE must match its configured effective source in the reviewed Compose render.');
  }
}

function isWithin(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function overlaps(left, right) {
  return isWithin(left, right) || isWithin(right, left);
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function hasYamlGraphFeatures(node) {
  if (!node || typeof node !== 'object') return false;
  if (node.constructor?.name === 'Alias' || node.anchor || node.tag) return true;
  if (Array.isArray(node.items) && node.items.some(hasYamlGraphFeatures)) return true;
  return hasYamlGraphFeatures(node.key) || hasYamlGraphFeatures(node.value);
}

function parseRawOverlay(rawOverlay) {
  try {
    const yaml = require('yaml');
    const document = yaml.parseDocument(rawOverlay, { uniqueKeys: true, merge: false });
    if (document.errors.length || document.warnings.length || hasYamlGraphFeatures(document.contents)) {
      fail('sensor recovery overlay source does not match its reviewed raw schema.');
    }
    const value = document.toJS();
    const services = value?.services;
    const app = services?.app;
    const expectedTop = Object.keys(value || {}).sort().join(',') === 'services';
    const expectedServices = Object.keys(services || {}).sort().join(',') === 'app';
    const expectedApp = Object.keys(app || {}).sort().join(',') === 'environment,volumes';
    const environment = app?.environment;
    const expectedEnvironment = Object.keys(environment || {}).sort().join(',') === 'SENSOR_RECOVERY_ROOT';
    const volumes = app?.volumes;
    const volume = Array.isArray(volumes) && volumes.length === 1 ? volumes[0] : null;
    const expectedVolume = Object.keys(volume || {}).sort().join(',') === 'bind,source,target,type';
    const bind = volume?.bind;
    const expectedBind = Object.keys(bind || {}).sort().join(',') === 'create_host_path';
    if (!expectedTop || !expectedServices || !expectedApp || !expectedEnvironment ||
        environment.SENSOR_RECOVERY_ROOT !== SENSOR_RECOVERY_ROOT_EXPRESSION ||
        !expectedVolume || volume.type !== 'bind' || volume.source !== SENSOR_RECOVERY_HOST_SOURCE ||
        volume.target !== SENSOR_RECOVERY_TARGET || !expectedBind || bind.create_host_path !== false) {
      fail('sensor recovery overlay source does not match its reviewed raw schema.');
    }
  } catch (error) {
    if (error && error.message.startsWith('Compose preflight failed:')) throw error;
    fail('sensor recovery overlay source could not be safely parsed.');
  }
}

function validateOverlayDelta(base, rendered) {
  const baseApp = base?.services?.app;
  const renderedApp = rendered?.services?.app;
  if (!baseApp || !renderedApp || !baseApp.environment || !renderedApp.environment) {
    fail('sensor recovery overlay render has an invalid app service.');
  }
  if (renderedApp.environment.SENSOR_RECOVERY_ROOT !== SENSOR_RECOVERY_TARGET) {
    fail('sensor recovery overlay must set the dormant container root to its reviewed target.');
  }
  const baseVolumes = baseApp.volumes;
  const renderedVolumes = renderedApp.volumes;
  if (!Array.isArray(baseVolumes) || !Array.isArray(renderedVolumes) ||
      renderedVolumes.length !== baseVolumes.length + 1 ||
      !baseVolumes.every((volume, index) => isDeepStrictEqual(volume, renderedVolumes[index]))) {
    fail('sensor recovery overlay may add exactly one app bind mount and must preserve existing mounts.');
  }

  const normalized = clone(rendered);
  const normalizedApp = normalized.services.app;
  if (Object.hasOwn(baseApp.environment, 'SENSOR_RECOVERY_ROOT')) {
    normalizedApp.environment.SENSOR_RECOVERY_ROOT = baseApp.environment.SENSOR_RECOVERY_ROOT;
  } else {
    delete normalizedApp.environment.SENSOR_RECOVERY_ROOT;
  }
  normalizedApp.volumes = baseVolumes;
  if (!isDeepStrictEqual(normalized, base)) {
    fail('sensor recovery overlay changes settings outside its reviewed environment root and bind mount.');
  }
  return renderedVolumes.at(-1);
}

function assertHostRoot({ source, cwd, lstatSync, realpathSync }) {
  if (typeof source !== 'string' || source.length === 0 || source.trim() !== source ||
      !path.isAbsolute(source) || path.resolve(source) !== source) {
    fail('SENSOR_RECOVERY_HOST_DIR must be an explicit normalized absolute path.');
  }
  const checkoutPath = path.resolve(cwd);
  let checkoutStat;
  let canonicalCheckout;
  try {
    checkoutStat = lstatSync(checkoutPath);
    canonicalCheckout = realpathSync(checkoutPath);
  } catch (_) {
    fail('canonical checkout directory could not be safely inspected.');
  }
  if (checkoutStat.isSymbolicLink() || !checkoutStat.isDirectory() || canonicalCheckout !== checkoutPath) {
    fail('canonical checkout directory is unsafe.');
  }
  const dataPath = path.join(canonicalCheckout, 'data');
  const approvedLeaf = path.join(dataPath, 'sensor-recovery');
  const inApprovedLeaf = source === approvedLeaf;
  if (overlaps(source, canonicalCheckout) && !inApprovedLeaf) {
    fail('sensor recovery host root must be isolated from the checkout except for its exact approved data leaf.');
  }
  let dataStat = null;
  let canonicalData = null;
  let canonicalDataStat = null;
  try {
    dataStat = lstatSync(dataPath);
    canonicalData = realpathSync(dataPath);
    canonicalDataStat = dataStat.isSymbolicLink() ? lstatSync(canonicalData) : dataStat;
  } catch (error) {
    if (!error || error.code !== 'ENOENT' || inApprovedLeaf) {
      fail('checkout data directory could not be safely inspected.');
    }
  }
  if (inApprovedLeaf && (dataStat.isSymbolicLink() || !dataStat.isDirectory() || canonicalData !== dataPath)) {
    fail('approved sensor recovery root requires the canonical checkout data directory.');
  }
  if (!inApprovedLeaf && canonicalData && overlaps(source, canonicalData)) {
    fail('sensor recovery host root must be isolated from checkout data.');
  }

  let first;
  let canonical;
  try {
    first = lstatSync(source);
    canonical = realpathSync(source);
  } catch (_) {
    fail('sensor recovery host root must already exist as a private directory.');
  }
  if (first.isSymbolicLink() || !first.isDirectory() || canonical !== source ||
      (first.mode & 0o7777) !== 0o700 || first.uid !== 10001 || first.gid !== 10001) {
    fail('sensor recovery host root must be canonical, non-symlink, mode 0700, and owned by uid/gid 10001.');
  }
  if (canonicalDataStat && first.dev === canonicalDataStat.dev && first.ino === canonicalDataStat.ino) {
    fail('sensor recovery host root must not alias the checkout data directory.');
  }
  return { source, first, canonical, checkoutStat, canonicalDataStat };
}

function resolveMappedRoot(lexical, { lstatSync, realpathSync }) {
  let current = lexical;
  const suffix = [];
  while (true) {
    let canonical;
    try {
      canonical = realpathSync(current);
    } catch (error) {
      if (!error || error.code !== 'ENOENT') {
        fail('mapped application data roots could not be safely inspected.');
      }
      let currentExists = false;
      try {
        lstatSync(current);
        currentExists = true;
      } catch (statError) {
        if (!statError || statError.code !== 'ENOENT') {
          fail('mapped application data roots could not be safely inspected.');
        }
      }
      if (currentExists) fail('mapped application data roots could not be safely inspected.');
      const parent = path.dirname(current);
      if (parent === current) fail('mapped application data roots could not be safely inspected.');
      suffix.push(path.basename(current));
      current = parent;
      continue;
    }

    let stat;
    try {
      stat = lstatSync(canonical);
    } catch (_) {
      fail('mapped application data roots could not be safely inspected.');
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      fail('mapped application data roots could not be safely inspected.');
    }
    return {
      canonical: path.resolve(canonical, ...suffix.reverse()),
      stat
    };
  }
}

function assertIsolatedFromMappedRoots({ root, protectedRoots, lstatSync, realpathSync }) {
  if (root.first.dev === root.checkoutStat.dev && root.first.ino === root.checkoutStat.ino) {
    fail('sensor recovery host root must not alias the checkout directory.');
  }
  for (const protectedRoot of protectedRoots) {
    const lexical = path.resolve(protectedRoot);
    const resolved = resolveMappedRoot(lexical, { lstatSync, realpathSync });
    if (overlaps(root.source, lexical)) {
      fail('sensor recovery host root must be isolated from the checkout and mapped application data roots.');
    }
    if (overlaps(root.canonical, resolved.canonical)) {
      fail('sensor recovery host root must be isolated from the checkout and mapped application data roots.');
    }
    if (resolved.stat.dev === root.first.dev && resolved.stat.ino === root.first.ino) {
      fail('sensor recovery host root must be isolated from the checkout and mapped application data roots.');
    }
  }
}

function validateSensorRecoveryProfile({
  cwd,
  envContent,
  rawOverlay,
  baselineConfig,
  composeConfig,
  protectedRoots,
  parseEnvValue,
  sensorHistoryProfile = SENSOR_HISTORY_PROFILE_DORMANT,
  lstatSync = fs.lstatSync,
  realpathSync = fs.realpathSync
}) {
  if (!SENSOR_HISTORY_PROFILES.includes(sensorHistoryProfile)) {
    fail('sensor history profile must be dormant or backup.');
  }
  parseRawOverlay(rawOverlay);
  const volume = validateOverlayDelta(baselineConfig, composeConfig);
  const configuredSource = parseEnvValue(envContent, 'SENSOR_RECOVERY_HOST_DIR');
  const root = assertHostRoot({ source: configuredSource, cwd, lstatSync, realpathSync });
  const volumeKeys = volume && typeof volume === 'object' && !Array.isArray(volume)
    ? Object.keys(volume).sort().join(',')
    : '';
  const bind = volume?.bind;
  const bindRecord = bind !== null && typeof bind === 'object' && !Array.isArray(bind);
  const bindKeys = bindRecord ? Object.keys(bind).sort().join(',') : '';
  if (volume?.type !== 'bind' || volume.target !== SENSOR_RECOVERY_TARGET ||
      (volumeKeys !== 'bind,source,target,type' && volumeKeys !== 'bind,read_only,source,target,type') ||
      volume.source !== root.source || volume.read_only === true ||
      (volume.read_only !== undefined && volume.read_only !== false) ||
       !bindRecord || (bindKeys !== '' && bindKeys !== 'create_host_path') ||
       (bindKeys === 'create_host_path' && bind.create_host_path !== false)) {
    fail('sensor recovery mount must be one writable bind with host auto-creation disabled.');
  }
  const baselineEnvironment = baselineConfig.services.app.environment;
  const environment = composeConfig.services.app.environment;
  if (sensorHistoryProfile === SENSOR_HISTORY_PROFILE_BACKUP) {
    validateBackupPosture({ envContent, baselineEnvironment, environment, parseEnvValue });
  } else if (!isDisabled(parseEnvValue(envContent, 'SENSOR_AUTHORITY_ARCHIVE_ENABLED')) ||
      !isDisabled(baselineEnvironment.SENSOR_AUTHORITY_ARCHIVE_ENABLED) ||
      !isDisabled(environment.SENSOR_AUTHORITY_ARCHIVE_ENABLED)) {
    fail('sensor-authority archive capability must remain disabled for this dormant profile.');
  }
  assertIsolatedFromMappedRoots({ root, protectedRoots, lstatSync, realpathSync });
  try {
    const latest = lstatSync(root.source);
    const latestCanonical = realpathSync(root.source);
    if (latest.isSymbolicLink() || latest.dev !== root.first.dev || latest.ino !== root.first.ino ||
        latest.mode !== root.first.mode || latest.uid !== root.first.uid || latest.gid !== root.first.gid ||
        latestCanonical !== root.canonical) {
      fail('sensor recovery host root changed during preflight.');
    }
  } catch (error) {
    if (error && error.message.startsWith('Compose preflight failed:')) throw error;
    fail('sensor recovery host root changed during preflight.');
  }
}

module.exports = {
  SENSOR_HISTORY_PROFILE_DORMANT,
  SENSOR_HISTORY_PROFILE_BACKUP,
  SENSOR_HISTORY_PROFILES,
  validateSensorRecoveryProfile
};
