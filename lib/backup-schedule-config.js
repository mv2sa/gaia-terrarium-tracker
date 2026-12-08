'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { types } = require('node:util');
const { parseTree } = require('jsonc-parser');
const { validAbsolutePath, pathsOverlap, comparisonPath, normalizeExcludedRoots,
  hasUnpairedSurrogate } = require('./backup-destination-config');
const { isValidIanaTimezone, resolveInstallationTimezone } = require('./trend-window');

const DEFAULT_STATE_SUBDIR = 'backup-scheduler-state';
const DEFAULT_APP_PHASE_TIMEOUT_SECONDS = 600;
const MAX_APP_PHASE_TIMEOUT_SECONDS = 1800;
const DEFAULT_CAMERA_PHASE_TIMEOUT_SECONDS = 1800;
const MAX_CAMERA_PHASE_TIMEOUT_SECONDS = 7200;
const DEFAULT_PYTHON_BIN = '/usr/bin/python3';
const MAX_CONFIG_BYTES = 32 * 1024;
const TOP_FIELDS = ['version', 'hour', 'minute', 'timezone', 'destinationId', 'encryptionMode',
  'appPhaseTimeoutSeconds', 'cameraPhaseTimeoutSeconds', 'pythonBin', 'scriptMode', 'zipappPath',
  'zipappSha256', 'camera'];
const CAMERA_FIELDS = ['dest', 'sourceMode', 'mountWitnessFile', 'minFreeBytes', 'minFreeInodes',
  'maxAllocatedBytes', 'checkQuota', 'allowUnknownQuota', 'sourceDir', 'registryFile', 'sourceSsh',
  'forcedCommand', 'remoteCommand', 'identityFile', 'knownHosts', 'hostKeyAlias', 'port', 'connectTimeout'];
const SSH_FIELDS = ['sourceSsh', 'forcedCommand', 'remoteCommand', 'identityFile', 'knownHosts',
  'hostKeyAlias', 'port', 'connectTimeout'];

function ownString(env, name) {
  if (!env || typeof env !== 'object' || types.isProxy(env)) return { invalid: true };
  const descriptor = Object.getOwnPropertyDescriptor(env, name);
  if (!descriptor) return { present: false };
  if (!Object.hasOwn(descriptor, 'value') || typeof descriptor.value !== 'string') return { invalid: true };
  return { present: true, value: descriptor.value };
}

function resolveScheduleStateDir({ env = {}, notesDir, path: pathImpl = path } = {}) {
  try {
    const value = ownString(env, 'BACKUP_SCHEDULE_STATE_DIR');
    if (value.invalid) return null;
    if (value.present && value.value !== '') return validAbsolutePath(value.value, pathImpl) ? value.value : null;
    if (typeof notesDir !== 'string' || !notesDir) return null;
    return pathImpl.join(pathImpl.dirname(pathImpl.resolve(notesDir)), DEFAULT_STATE_SUBDIR);
  } catch (_) { return null; }
}

function uniqueKeys(node) {
  if (!node.children) return true;
  if (node.type === 'object') {
    const keys = node.children.map(child => child.children[0].value);
    if (new Set(keys).size !== keys.length) return false;
  }
  return node.children.every(uniqueKeys);
}

function parseJson(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_CONFIG_BYTES || hasUnpairedSurrogate(text)) return null;
  try {
    const errors = [];
    const tree = parseTree(text, errors, { disallowComments: true, allowTrailingComma: false, allowEmptyContent: false });
    if (!tree || tree.type !== 'object' || errors.length || !uniqueKeys(tree)) return null;
    return JSON.parse(text);
  } catch (_) { return null; }
}

const APPROVED_PYTHON_BINS = Object.freeze(new Set(['/usr/bin/python3', '/usr/local/bin/python3', '/bin/python3']));

function extractCameraDestForExclusion(env = {}, pathImpl = path) {
  try {
    const enabled = ownString(env, 'BACKUP_SCHEDULE_ENABLED');
    if (enabled.invalid || !enabled.present || enabled.value !== '1') return null;
    const input = ownString(env, 'BACKUP_SCHEDULE_JSON');
    const parsed = parseJson(input.value);
    return validAbsolutePath(parsed?.camera?.dest, pathImpl) ? parsed.camera.dest : null;
  } catch (_) { return null; }
}

function extractScheduleStateDirForExclusion(env = {}, notesDir = null, pathImpl = path) {
  try {
    const enabled = ownString(env, 'BACKUP_SCHEDULE_ENABLED');
    if (enabled.invalid || !enabled.present || enabled.value !== '1') return null;
    const stateDir = resolveScheduleStateDir({ env, notesDir, path: pathImpl });
    return validAbsolutePath(stateDir, pathImpl) ? stateDir : null;
  } catch (_) { return null; }
}

function allowedObject(value, fields) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || types.isProxy(value)) return false;
  return Reflect.ownKeys(value).every(key => {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    return typeof key === 'string' && fields.includes(key) && desc && Object.hasOwn(desc, 'value') && desc.enumerable;
  });
}

function integer(value, min, max) {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

function optionalPath(value, pathImpl) {
  return value === null || validAbsolutePath(value, pathImpl);
}

function defaultIfMissing(value, fallback) {
  return value === undefined ? fallback : value;
}

function normalizeCamera(raw, options) {
  const { path: pathImpl, notesDir, timelapseDir } = options;
  if (!allowedObject(raw, CAMERA_FIELDS) || !validAbsolutePath(raw.dest, pathImpl) ||
      !['local', 'ssh'].includes(raw.sourceMode)) return null;
  const camera = { dest: raw.dest, sourceMode: raw.sourceMode, mountWitnessFile: raw.mountWitnessFile ?? null,
    minFreeBytes: raw.minFreeBytes ?? null, minFreeInodes: raw.minFreeInodes ?? null,
    maxAllocatedBytes: raw.maxAllocatedBytes ?? null, checkQuota: defaultIfMissing(raw.checkQuota, false),
    allowUnknownQuota: defaultIfMissing(raw.allowUnknownQuota, false) };
  if (!optionalPath(camera.mountWitnessFile, pathImpl) ||
      !['minFreeBytes', 'minFreeInodes', 'maxAllocatedBytes'].every(key =>
        camera[key] === null || integer(camera[key], 0, Number.MAX_SAFE_INTEGER)) ||
      typeof camera.checkQuota !== 'boolean' || typeof camera.allowUnknownQuota !== 'boolean') return null;
  if (raw.sourceMode === 'local') {
    if (SSH_FIELDS.some(key => Object.hasOwn(raw, key))) return null;
    camera.sourceDir = defaultIfMissing(raw.sourceDir, timelapseDir ? pathImpl.resolve(timelapseDir) : null);
    camera.registryFile = defaultIfMissing(raw.registryFile, notesDir ? pathImpl.join(pathImpl.resolve(notesDir), 'terrariums.json') : null);
    if (!validAbsolutePath(camera.sourceDir, pathImpl) || !validAbsolutePath(camera.registryFile, pathImpl)) return null;
  } else if (!normalizeSsh(camera, raw, pathImpl)) return null;
  return Object.freeze(camera);
}

function validSshName(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 255 &&
    !value.startsWith('-') && !/[\s\u0000-\u001f\u007f]/.test(value) && !hasUnpairedSurrogate(value);
}

function normalizeSsh(camera, raw, pathImpl) {
  if (Object.hasOwn(raw, 'sourceDir') || Object.hasOwn(raw, 'registryFile') || !validSshName(raw.sourceSsh)) return false;
  Object.assign(camera, { sourceSsh: raw.sourceSsh, forcedCommand: defaultIfMissing(raw.forcedCommand, false),
    remoteCommand: raw.remoteCommand ?? null, identityFile: raw.identityFile ?? null,
    knownHosts: raw.knownHosts ?? null, hostKeyAlias: raw.hostKeyAlias ?? null,
    port: raw.port ?? null, connectTimeout: defaultIfMissing(raw.connectTimeout, 10) });
  const command = camera.remoteCommand;
  return typeof camera.forcedCommand === 'boolean' &&
    (command === null || (typeof command === 'string' && command.length <= 1024 && command.trim().length > 0 &&
      !/[\u0000-\u001f\u007f]/.test(command) && !hasUnpairedSurrogate(command))) &&
    (camera.forcedCommand ? command === null : command !== null) &&
    optionalPath(camera.identityFile, pathImpl) && optionalPath(camera.knownHosts, pathImpl) &&
    (camera.hostKeyAlias === null || validSshName(camera.hostKeyAlias)) &&
    (camera.port === null || integer(camera.port, 1, 65535)) && integer(camera.connectTimeout, 1, 120);
}

function normalizeSchedule(raw, options) {
  const { path: pathImpl, installationTimezone } = options;
  if (!allowedObject(raw, TOP_FIELDS) || raw.version !== 1 || !integer(raw.hour, 0, 23) ||
      !integer(raw.minute, 0, 59) || typeof raw.destinationId !== 'string' ||
      !/^[A-Za-z0-9_-]{1,64}$/.test(raw.destinationId)) return null;
  const timezone = raw.timezone === undefined ? resolveInstallationTimezone(installationTimezone) : raw.timezone;
  const schedule = { version: 1, hour: raw.hour, minute: raw.minute, timezone,
    destinationId: raw.destinationId, encryptionMode: raw.encryptionMode,
    appPhaseTimeoutSeconds: defaultIfMissing(raw.appPhaseTimeoutSeconds, DEFAULT_APP_PHASE_TIMEOUT_SECONDS),
    cameraPhaseTimeoutSeconds: defaultIfMissing(raw.cameraPhaseTimeoutSeconds, DEFAULT_CAMERA_PHASE_TIMEOUT_SECONDS),
    pythonBin: defaultIfMissing(raw.pythonBin, DEFAULT_PYTHON_BIN), scriptMode: defaultIfMissing(raw.scriptMode, 'zipapp'),
    zipappPath: raw.zipappPath ?? null, zipappSha256: raw.zipappSha256 ?? null,
    camera: normalizeCamera(raw.camera, options) };
  if (!isValidIanaTimezone(timezone) || !integer(schedule.appPhaseTimeoutSeconds, 1, MAX_APP_PHASE_TIMEOUT_SECONDS) ||
      !integer(schedule.cameraPhaseTimeoutSeconds, 1, MAX_CAMERA_PHASE_TIMEOUT_SECONDS) ||
      !validAbsolutePath(schedule.pythonBin, pathImpl) || !APPROVED_PYTHON_BINS.has(schedule.pythonBin) ||
      !schedule.camera) return null;
  if (schedule.scriptMode === 'zipapp') {
    if (!validAbsolutePath(schedule.zipappPath, pathImpl) ||
        (schedule.zipappSha256 !== null && !/^[0-9a-f]{64}$/.test(schedule.zipappSha256))) return null;
  } else if (schedule.scriptMode !== 'module' || schedule.zipappPath !== null || schedule.zipappSha256 !== null) return null;
  return Object.freeze(schedule);
}

function invalid(code = 'BACKUP_SCHEDULE_CONFIG_INVALID') {
  return Object.freeze({ enabled: true, state: 'invalid-configuration', configRevision: null,
    stateDir: null, schedule: null, code });
}

function overlaps(pairs, fsImpl, pathImpl) {
  for (const [left, right] of pairs) {
    if (pathsOverlap(left, right, pathImpl)) return true;
    const a = comparisonPath(left, fsImpl, pathImpl), b = comparisonPath(right, fsImpl, pathImpl);
    if (!a || !b || pathsOverlap(a.path, b.path, pathImpl) ||
        (a.identity && b.identity && a.identity.dev === b.identity.dev && a.identity.ino === b.identity.ino)) return true;
  }
  return false;
}

function checkPaths({ stateDir, schedule, roots, destinationRoot, fs: fsImpl, path: pathImpl }) {
  const dest = schedule.camera.dest;
  const protectedRoots = [...roots, ...(destinationRoot ? [destinationRoot] : [])];
  const pairs = [[stateDir, dest], ...protectedRoots.flatMap(root => [[stateDir, root], [dest, root]])];
  if (schedule.camera.sourceMode === 'local') pairs.push([schedule.camera.sourceDir, dest], [schedule.camera.sourceDir, stateDir]);
  return overlaps(pairs, fsImpl, pathImpl);
}

function parseBackupScheduleConfig({ env = {}, notesDir, timelapseDir = null, installationTimezone = 'Etc/UTC',
  destinationConfigSnapshot = null, excludedRoots = [], fs: fsImpl = fs, path: pathImpl = path,
  crypto: cryptoImpl = crypto } = {}) {
  try {
    const enabled = ownString(env, 'BACKUP_SCHEDULE_ENABLED');
    if (enabled.invalid) return invalid();
    if (!enabled.present || enabled.value === '0') return Object.freeze({ enabled: false, state: 'disabled',
      configRevision: null, stateDir: null, schedule: null, code: null });
    if (enabled.value !== '1') return invalid();
    const input = ownString(env, 'BACKUP_SCHEDULE_JSON');
    const raw = parseJson(input.value);
    if (!raw) return invalid();
    if (raw.encryptionMode !== 'plain') return invalid('BACKUP_SCHEDULE_ENCRYPTION_ACK_REQUIRED');
    const stateDir = resolveScheduleStateDir({ env, notesDir, path: pathImpl });
    const schedule = normalizeSchedule(raw, { notesDir, timelapseDir, installationTimezone, path: pathImpl });
    if (!validAbsolutePath(stateDir, pathImpl) || !schedule) return invalid();
    let destinationRoot = null;
    if (destinationConfigSnapshot !== null) {
      const snapshot = destinationConfigSnapshot;
      const destination = snapshot.enabled === true && snapshot.state === 'available' &&
        Array.isArray(snapshot.destinations) && snapshot.destinations.find(item => item.id === schedule.destinationId);
      if (!destination || !validAbsolutePath(destination.root, pathImpl)) return invalid('BACKUP_SCHEDULE_DESTINATION_UNCONFIGURED');
      destinationRoot = destination.root;
    }
    const roots = normalizeExcludedRoots(excludedRoots, pathImpl);
    if (!roots) return invalid('BACKUP_SCHEDULE_PATH_OVERLAP');
    for (const root of [notesDir, timelapseDir]) if (typeof root === 'string' && root) roots.push(pathImpl.resolve(root));
    if (checkPaths({ stateDir, schedule, roots, destinationRoot, fs: fsImpl, path: pathImpl })) {
      return invalid('BACKUP_SCHEDULE_PATH_OVERLAP');
    }
    const configRevision = cryptoImpl.createHash('sha256').update(JSON.stringify({ schedule, stateDir }), 'utf8').digest('hex');
    return Object.freeze({ enabled: true, state: 'available', configRevision, stateDir, schedule, code: null });
  } catch (_) { return invalid(); }
}

module.exports = Object.freeze({ DEFAULT_STATE_SUBDIR, DEFAULT_APP_PHASE_TIMEOUT_SECONDS,
  MAX_APP_PHASE_TIMEOUT_SECONDS, DEFAULT_CAMERA_PHASE_TIMEOUT_SECONDS, MAX_CAMERA_PHASE_TIMEOUT_SECONDS,
  DEFAULT_PYTHON_BIN, APPROVED_PYTHON_BINS, MAX_CONFIG_BYTES, resolveScheduleStateDir,
  extractCameraDestForExclusion, extractScheduleStateDirForExclusion, parseBackupScheduleConfig });
