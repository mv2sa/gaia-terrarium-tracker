'use strict';

const fs = require('fs');
const path = require('path');
const YAML = require('yaml');
const { REQUIRED_MOUNT_TARGETS } = require('./deploy-mounts');
const { readMarker, FILE: MARKER_FILE } = require('../../lib/app-data-format-marker-core');

const CLOSED_ACTIONS = Object.freeze(new Set([
  'PROVIDE_CANONICAL_INSTALLATION_PATH',
  'RESTRICT_INSTALLATION_PERMISSIONS',
  'PROVIDE_REGULAR_COMPOSE_FILES',
  'RESTRICT_COMPOSE_PERMISSIONS',
  'PROVIDE_REGULAR_ENV_FILE',
  'RESTRICT_ENV_PERMISSIONS',
  'PROVIDE_PRIVATE_STATE_DIRECTORY',
  'RESTRICT_STATE_PERMISSIONS',
  'ISOLATE_PRIVATE_STATE_DIRECTORY',
  'PROVIDE_MUTABLE_DATA_DIRECTORIES',
  'RESTRICT_SENSOR_RECOVERY_PERMISSIONS',
  'RESTRICT_MEDIA_QUALITY_CACHE_PERMISSIONS',
  'RESTRICT_BACKUP_RETENTION_AUDIT_PERMISSIONS',
  'RESTRICT_BACKUP_SCHEDULE_STATE_PERMISSIONS',
  'CONFIGURE_VALID_COMPOSE_PLUGIN',
  'RESTRICT_PLUGIN_PERMISSIONS',
  'SYNCHRONIZE_TIMEZONE_ENVELOPE',
  'CONFIGURE_VALID_TIMEZONE',
  'INITIALIZE_APP_DATA_FORMAT_MARKER',
  'RESOLVE_PENDING_MARKER_OPERATION',
  'REVIEW_HISTORICAL_MARKER_CHILDREN',
  'CONFIGURE_DECLARED_BIND_MOUNTS'
]));

const ALLOWED_INSPECT_COMMANDS = Object.freeze(new Set([
  'version --format json',
  'info --format {{.ServerVersion}}'
]));

function parseEnvSafely(content) {
  const result = {};
  if (typeof content !== 'string') return result;
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(trimmed);
    if (match) {
      let val = match[2];
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      result[match[1]] = val;
    }
  }
  return result;
}

// A deliberately closed passive Compose subset. Unknown syntax is unassessed,
// never an approximation of Docker's executable configuration authority.
function interpolate(value, environment) {
  if (typeof value !== 'string' || value.includes('\0')) return null;
  const result = value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:-|-)([^}]*))?\}/g,
    (_, key, operator, fallback) => {
      const supplied = environment[key];
      if (supplied !== undefined && (operator !== ':-' || supplied !== '')) return supplied;
      return operator ? fallback : '${UNRESOLVED}';
    });
  return result.includes('$') ? null : result;
}

function declaredBind(volume, environment, installation) {
  let source, target, readOnly = false;
  if (typeof volume === 'string') {
    const resolved = interpolate(volume, environment);
    if (resolved === null) return null;
    const parts = resolved.split(':');
    if (parts.length < 2 || parts.length > 3 || (parts[2] && !['ro', 'rw'].includes(parts[2]))) return null;
    [source, target] = parts; readOnly = parts[2] === 'ro';
    if (!source.startsWith('.') && !path.isAbsolute(source)) return null;
  } else if (volume && volume.type === 'bind') {
    source = interpolate(volume.source, environment); target = interpolate(volume.target, environment);
    readOnly = volume.read_only === true;
  }
  if (!source || !target || !path.posix.isAbsolute(target)) return null;
  return { source: path.resolve(installation, source), target, readOnly };
}

function verifyExecutableSecurity(filePath, io = fs) {
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) return false;
  try {
    if (io.realpathSync(filePath) !== filePath) return false;
    const stat = io.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) return false;
    if ((stat.mode & 0o111) === 0) return false;
    if ((stat.mode & 0o022) !== 0) return false;
    const uid = typeof process.getuid === 'function' ? process.getuid() : stat.uid;
    if (stat.uid !== 0 && stat.uid !== uid) return false;

    // Ancestor checks
    let cur = path.dirname(filePath);
    while (true) {
      const aStat = io.lstatSync(cur);
      if (aStat.isSymbolicLink() || !aStat.isDirectory()) return false;
      if (aStat.uid !== 0 && aStat.uid !== uid) return false;
      if ((aStat.mode & 0o022) && !(aStat.mode & 0o1000)) return false;
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    return true;
  } catch (_) {
    return false;
  }
}

function checkInstallationAndComposeFiles({ installation, composeFiles, io, addBlocker }) {
  let filesBlocked = false;
  let composePermissionsBlocked = false;
  let instStat = null;
  const parsedComposeDocs = [];
  let envConfig = {};

  if (!installation || typeof installation !== 'string' || !path.isAbsolute(installation)) {
    addBlocker('files', 'INSTALLATION_PATH_INVALID', 'PROVIDE_CANONICAL_INSTALLATION_PATH');
    filesBlocked = true;
  } else {
    try {
      const real = io.realpathSync(installation);
      if (real !== installation) {
        addBlocker('files', 'INSTALLATION_NOT_CANONICAL', 'PROVIDE_CANONICAL_INSTALLATION_PATH');
        filesBlocked = true;
      }
      const parent = path.dirname(installation);
      if (io.realpathSync(parent) !== parent) {
        addBlocker('files', 'INSTALLATION_PARENT_SYMLINK', 'PROVIDE_CANONICAL_INSTALLATION_PATH');
        filesBlocked = true;
      }
      instStat = io.lstatSync(installation);
      if (!instStat.isDirectory()) {
        addBlocker('files', 'INSTALLATION_NOT_DIRECTORY', 'PROVIDE_CANONICAL_INSTALLATION_PATH');
        filesBlocked = true;
      }
      if (instStat.mode & 0o002) {
        addBlocker('composePermissions', 'INSTALLATION_DIR_WORLD_WRITABLE', 'RESTRICT_INSTALLATION_PERMISSIONS');
        composePermissionsBlocked = true;
      }
    } catch (_) {
      addBlocker('files', 'INSTALLATION_INACCESSIBLE', 'PROVIDE_CANONICAL_INSTALLATION_PATH');
      filesBlocked = true;
    }
  }

  if (filesBlocked) instStat = null;

  if (!Array.isArray(composeFiles) || composeFiles.length === 0) {
    addBlocker('files', 'COMPOSE_FILES_EMPTY', 'PROVIDE_REGULAR_COMPOSE_FILES');
    filesBlocked = true;
  } else {
    for (const filename of composeFiles) {
      if (typeof filename !== 'string' || path.isAbsolute(filename) || path.normalize(filename).startsWith('..')) {
        addBlocker('files', 'COMPOSE_FILE_TRAVERSAL', 'PROVIDE_REGULAR_COMPOSE_FILES');
        filesBlocked = true;
        continue;
      }

      if (installation && instStat && instStat.isDirectory()) {
        const filePath = path.join(installation, filename);
        try {
          const fileStat = io.lstatSync(filePath);
          if (fileStat.isSymbolicLink()) {
            addBlocker('composePermissions', 'COMPOSE_FILE_SYMLINK', 'PROVIDE_REGULAR_COMPOSE_FILES');
            composePermissionsBlocked = true;
          } else if (!fileStat.isFile()) {
            addBlocker('files', 'COMPOSE_FILE_NOT_REGULAR', 'PROVIDE_REGULAR_COMPOSE_FILES');
            filesBlocked = true;
          } else {
            if (fileStat.mode & 0o022) {
              addBlocker('composePermissions', 'COMPOSE_FILE_GROUP_WORLD_WRITABLE', 'RESTRICT_COMPOSE_PERMISSIONS');
              composePermissionsBlocked = true;
            }
            try {
              const raw = io.readFileSync(filePath, 'utf8');
              parsedComposeDocs.push(YAML.parse(raw, { uniqueKeys: true }));
            } catch (_) {
              addBlocker('files', 'COMPOSE_FILE_UNREADABLE', 'PROVIDE_REGULAR_COMPOSE_FILES');
              filesBlocked = true;
            }
          }
        } catch (_) {
          addBlocker('files', 'COMPOSE_FILE_MISSING', 'PROVIDE_REGULAR_COMPOSE_FILES');
          filesBlocked = true;
        }
      }
    }
  }

  if (installation && instStat && instStat.isDirectory()) {
    const envPath = path.join(installation, '.env');
    try {
      const envStat = io.lstatSync(envPath);
      if (envStat.isSymbolicLink()) {
        addBlocker('composePermissions', 'ENV_FILE_SYMLINK', 'PROVIDE_REGULAR_ENV_FILE');
        composePermissionsBlocked = true;
      } else if (!envStat.isFile()) {
        addBlocker('files', 'ENV_FILE_NOT_REGULAR', 'PROVIDE_REGULAR_ENV_FILE');
        filesBlocked = true;
      } else {
        if (envStat.mode & 0o077) {
          addBlocker('composePermissions', 'ENV_FILE_INSECURE_PERMISSIONS', 'RESTRICT_ENV_PERMISSIONS');
          composePermissionsBlocked = true;
        }
        try {
          const raw = io.readFileSync(envPath, 'utf8');
          envConfig = parseEnvSafely(raw);
        } catch (_) {
          addBlocker('files', 'ENV_FILE_UNREADABLE', 'PROVIDE_REGULAR_ENV_FILE');
          filesBlocked = true;
        }
      }
    } catch (_) {
      addBlocker('files', 'ENV_FILE_MISSING', 'PROVIDE_REGULAR_ENV_FILE');
      filesBlocked = true;
    }
  }

  return {
    filesBlocked,
    composePermissionsBlocked,
    instStat,
    parsedComposeDocs,
    envConfig
  };
}

function checkPrivateStateSeparation({ stateDir, installation, instStat, io, addBlocker }) {
  let separationBlocked = false;
  let stateStat = null;

  if (!stateDir || typeof stateDir !== 'string' || !path.isAbsolute(stateDir)) {
    addBlocker('privateStateSeparation', 'STATE_DIR_INVALID', 'PROVIDE_PRIVATE_STATE_DIRECTORY');
    separationBlocked = true;
  } else {
    try {
      const realState = io.realpathSync(stateDir);
      if (realState !== stateDir) {
        addBlocker('privateStateSeparation', 'STATE_DIR_NOT_CANONICAL', 'PROVIDE_PRIVATE_STATE_DIRECTORY');
        separationBlocked = true;
      }
      const parent = path.dirname(stateDir);
      if (io.realpathSync(parent) !== parent) {
        addBlocker('privateStateSeparation', 'STATE_PARENT_SYMLINK', 'PROVIDE_PRIVATE_STATE_DIRECTORY');
        separationBlocked = true;
      }
      stateStat = io.lstatSync(stateDir);
      if (!stateStat.isDirectory()) {
        addBlocker('privateStateSeparation', 'STATE_DIR_NOT_DIRECTORY', 'PROVIDE_PRIVATE_STATE_DIRECTORY');
        separationBlocked = true;
      }
      const uid = typeof process.getuid === 'function' ? process.getuid() : stateStat.uid;
      if (stateStat.uid !== uid) {
        addBlocker('privateStateSeparation', 'STATE_DIR_UNSAFE_OWNER', 'RESTRICT_STATE_PERMISSIONS');
        separationBlocked = true;
      }
      if ((stateStat.mode & 0o777) !== 0o700) {
        addBlocker('privateStateSeparation', 'STATE_DIR_UNSAFE_MODE', 'RESTRICT_STATE_PERMISSIONS');
        separationBlocked = true;
      }
    } catch (_) {
      addBlocker('privateStateSeparation', 'STATE_DIR_INACCESSIBLE', 'PROVIDE_PRIVATE_STATE_DIRECTORY');
      separationBlocked = true;
    }

    if (installation && instStat && stateStat) {
      const relStateFromInst = path.relative(installation, stateDir);
      const relInstFromState = path.relative(stateDir, installation);
      const inside = relative => relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`));
      const isNested = inside(relStateFromInst) || inside(relInstFromState);
      const isSameInode = instStat.dev === stateStat.dev && instStat.ino === stateStat.ino;
      if (isNested || isSameInode) {
        addBlocker('privateStateSeparation', 'STATE_DIR_INSIDE_INSTALLATION', 'ISOLATE_PRIVATE_STATE_DIRECTORY');
        separationBlocked = true;
      }
    }
  }

  return { separationBlocked, stateStat };
}

function resolveDeclaredVolumesAndEnv({ parsedComposeDocs, envConfig, installation }) {
  const configuredEnvironment = { ...envConfig };
  const declaredVolumes = new Map();
  let volumeSyntaxUnknown = false;

  for (const doc of parsedComposeDocs) {
    const appEnvironment = doc?.services?.app?.environment;
    if (appEnvironment && !Array.isArray(appEnvironment) && typeof appEnvironment === 'object') {
      for (const [key, value] of Object.entries(appEnvironment)) {
        const resolved = interpolate(value === null ? null : String(value), envConfig);
        if (resolved !== null) configuredEnvironment[key] = resolved;
      }
    }
    const volumes = doc?.services?.app?.volumes;
    if (Array.isArray(volumes)) {
      for (const vol of volumes) {
        const binding = declaredBind(vol, envConfig, installation);
        if (binding) declaredVolumes.set(binding.target, binding);
        else volumeSyntaxUnknown = true;
      }
    }
  }

  return { configuredEnvironment, declaredVolumes, volumeSyntaxUnknown };
}

function checkPrivateMountPermissions(item, matchVol, rStat, addBlocker) {
  const mode = rStat.mode & 0o7777;
  const badOwnerOrMode = mode !== 0o700 || rStat.uid !== 10001 || rStat.gid !== 10001 || Boolean(rStat.mode & 0o7000);
  if (item.role === 'sensor-recovery' && badOwnerOrMode) {
    addBlocker('mutableRoots', 'SENSOR_RECOVERY_ROOT_INVALID_PERMISSIONS', 'RESTRICT_SENSOR_RECOVERY_PERMISSIONS');
    return true;
  }
  if (item.role === 'media-quality-cache' && (matchVol.readOnly ||
      mode !== 0o700 || rStat.uid !== 10001 || rStat.gid !== 10001)) {
    addBlocker('mutableRoots', 'MEDIA_QUALITY_CACHE_INVALID_PERMISSIONS', 'RESTRICT_MEDIA_QUALITY_CACHE_PERMISSIONS');
    return true;
  }
  if (item.role === 'backup-retention-audit' && (matchVol.readOnly || badOwnerOrMode)) {
    addBlocker('mutableRoots', 'BACKUP_RETENTION_AUDIT_INVALID_PERMISSIONS', 'RESTRICT_BACKUP_RETENTION_AUDIT_PERMISSIONS');
    return true;
  }
  if (item.role === 'backup-scheduler-state' && (matchVol.readOnly || badOwnerOrMode)) {
    addBlocker('mutableRoots', 'BACKUP_SCHEDULE_STATE_INVALID_PERMISSIONS', 'RESTRICT_BACKUP_SCHEDULE_STATE_PERMISSIONS');
    return true;
  }
  return false;
}

function checkMutableRoots({
  installation,
  stateDir,
  stateStat,
  parsedComposeDocs,
  composeFiles,
  envConfig,
  io,
  addBlocker,
  addUnknown
}) {
  let mutableRootsBlocked = false;
  let mutableRootsUnknown = false;
  let separationBlocked = false;
  let markerRoot;

  const { configuredEnvironment, declaredVolumes, volumeSyntaxUnknown } = resolveDeclaredVolumesAndEnv({
    parsedComposeDocs,
    envConfig,
    installation
  });

  if (volumeSyntaxUnknown) {
    addUnknown('mutableRoots', 'COMPOSE_VOLUME_SYNTAX_UNASSESSED', 'Declared volume syntax is outside the passive subset');
    mutableRootsUnknown = true;
  }

  const mountRoles = [...REQUIRED_MOUNT_TARGETS];
  const hasRecovery = composeFiles.some(f => f.includes('sensor-recovery'));
  if (hasRecovery) {
    mountRoles.push({ role: 'sensor-recovery', envKey: 'SENSOR_RECOVERY_DIR', fallback: '/data/sensor-recovery' });
  }
  const cacheDirectory = configuredEnvironment.MEDIA_QUALITY_CACHE_DIR;
  if ((cacheDirectory && cacheDirectory !== '/tmp/gaia-media-quality-cache') || declaredVolumes.has('/data/media-quality-cache')) {
    mountRoles.push({ role: 'media-quality-cache', fallback: '/data/media-quality-cache' });
  }
  const auditDirectory = configuredEnvironment.BACKUP_RETENTION_AUDIT_DIR;
  if (auditDirectory || declaredVolumes.has('/data/backup-retention-audit')) {
    mountRoles.push({ role: 'backup-retention-audit', fallback: '/data/backup-retention-audit' });
  }
  const scheduleStateDirectory = configuredEnvironment.BACKUP_SCHEDULE_STATE_DIR;
  if (scheduleStateDirectory || declaredVolumes.has('/data/backup-scheduler-state')) {
    mountRoles.push({ role: 'backup-scheduler-state', envKey: 'BACKUP_SCHEDULE_STATE_DIR', fallback: '/data/backup-scheduler-state' });
  }

  for (const item of mountRoles) {
    let expectedTarget = configuredEnvironment[item.envKey] || item.fallback;
    if (item.suffix) {
      expectedTarget = `${configuredEnvironment[item.envKey] || item.fallback}${item.suffix}`;
    }

    const matchVol = declaredVolumes.get(expectedTarget);
    if (!matchVol) {
      addUnknown('mutableRoots', 'MOUNT_MAPPING_UNDETERMINED', 'Declared bind mount mapping cannot be safely determined');
      mutableRootsUnknown = true;
      continue;
    }

    const rawSource = matchVol.source;
    let rStat = null;
    try {
      rStat = io.lstatSync(rawSource);
    } catch (err) {
      if (err && err.code === 'EACCES') {
        addUnknown('mutableRoots', 'MUTABLE_ROOT_INACCESSIBLE', 'Data root exists but is inaccessible');
        mutableRootsUnknown = true;
        continue;
      }
      addBlocker('mutableRoots', 'MUTABLE_ROOT_MISSING', 'PROVIDE_MUTABLE_DATA_DIRECTORIES');
      mutableRootsBlocked = true;
      continue;
    }

    if (rStat.isSymbolicLink()) {
      addBlocker('mutableRoots', 'MUTABLE_ROOT_SYMLINK', 'PROVIDE_MUTABLE_DATA_DIRECTORIES');
      mutableRootsBlocked = true;
      continue;
    }

    if (!rStat.isDirectory()) {
      addBlocker('mutableRoots', 'MUTABLE_ROOT_NOT_DIRECTORY', 'PROVIDE_MUTABLE_DATA_DIRECTORIES');
      mutableRootsBlocked = true;
      continue;
    }

    if (io.realpathSync(rawSource) !== rawSource) {
      addBlocker('mutableRoots', 'MUTABLE_ROOT_ANCESTRY_SYMLINK', 'PROVIDE_MUTABLE_DATA_DIRECTORIES');
      mutableRootsBlocked = true;
      continue;
    }

    if (item.role === 'evergreen-installation-state') markerRoot = rawSource;

    if (checkPrivateMountPermissions(item, matchVol, rStat, addBlocker)) {
      mutableRootsBlocked = true;
    }

    if (stateDir && stateStat && rStat) {
      const relStateFromRoot = path.relative(rawSource, stateDir);
      const relRootFromState = path.relative(stateDir, rawSource);
      const inside = relative => relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`));
      const isNested = inside(relStateFromRoot) || inside(relRootFromState);
      const isSameInode = rStat.dev === stateStat.dev && rStat.ino === stateStat.ino;
      if (isNested || isSameInode) {
        addBlocker('privateStateSeparation', 'MUTABLE_ROOT_OVERLAPS_STATE_DIR', 'ISOLATE_PRIVATE_STATE_DIRECTORY');
        separationBlocked = true;
      }
    }
  }

  return {
    mutableRootsBlocked,
    mutableRootsUnknown,
    separationBlocked,
    markerRoot,
    configuredEnvironment
  };
}

function checkSelectedPluginMode({ runtimeObservations, io, addBlocker, addUnknown }) {
  const pluginExecutablePath = runtimeObservations.composePluginPath || null;
  const buildxExecutablePath = runtimeObservations.buildxPluginPath || null;

  if (pluginExecutablePath) {
    const isPluginSecure = verifyExecutableSecurity(pluginExecutablePath, io);
    const isBuildxSecure = buildxExecutablePath ? verifyExecutableSecurity(buildxExecutablePath, io) : true;
    if (!isPluginSecure || !isBuildxSecure) {
      addBlocker('selectedPluginMode', 'PLUGIN_EXECUTABLE_INSECURE', 'RESTRICT_PLUGIN_PERMISSIONS');
      return { pluginBlocked: true, pluginUnknown: false };
    }
    addUnknown('selectedPluginMode', 'PLUGIN_METADATA_UNASSESSED', 'Docker plugin metadata unassessed in passive inspection');
    return { pluginBlocked: false, pluginUnknown: true };
  }

  addUnknown('selectedPluginMode', 'PLUGIN_EXECUTABLE_UNASSESSED', 'Docker compose plugin executable unassessed in passive inspection');
  return { pluginBlocked: false, pluginUnknown: true };
}

function checkRuntimeTzEnvelope({ configuredEnvironment, runtimeObservations, addBlocker, addUnknown }) {
  const configuredTz = configuredEnvironment.TZ || 'Etc/UTC';
  const observedTz = runtimeObservations.observedTz || runtimeObservations.tz || null;

  if (!observedTz) {
    addUnknown('runtimeTzEnvelope', 'TZ_OBSERVATION_MISSING', 'Observed runtime timezone unavailable');
    return { tzBlocked: false, tzUnknown: true };
  }

  if (typeof observedTz !== 'string' || !/^[A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+)*$/.test(observedTz)) {
    addBlocker('runtimeTzEnvelope', 'TZ_FORMAT_INVALID', 'CONFIGURE_VALID_TIMEZONE');
    return { tzBlocked: true, tzUnknown: false };
  }

  if (configuredTz !== observedTz) {
    addBlocker('runtimeTzEnvelope', 'TZ_MISMATCH', 'SYNCHRONIZE_TIMEZONE_ENVELOPE');
    return { tzBlocked: true, tzUnknown: false };
  }

  return { tzBlocked: false, tzUnknown: false };
}

function checkMarkerHistory({ markerRoot, runtimeObservations, io, addBlocker, addUnknown }) {
  let markerBlocked = false;
  let markerUnknown = false;

  if (markerRoot) {
    try {
      readMarker({ stateDir: markerRoot, fsImpl: io });
    } catch (err) {
      if (err && err.code === 'APP_DATA_FORMAT_MARKER_MISSING') {
        addBlocker('markerHistory', 'MARKER_FILE_MISSING', 'INITIALIZE_APP_DATA_FORMAT_MARKER');
        markerBlocked = true;
      } else {
        addUnknown('markerHistory', 'MARKER_STATE_UNREADABLE', 'Marker state file cannot be safely read');
        markerUnknown = true;
      }
    }

    try {
      const entries = io.readdirSync(markerRoot);
      if (entries.length > 256) throw new Error('Marker inspection bound exceeded');
      for (const name of entries) {
        if (name === MARKER_FILE) continue;
        const child = io.lstatSync(path.join(markerRoot, name));
        if (child.isSymbolicLink()) {
          addUnknown('markerHistory', 'MARKER_CHILD_UNASSESSED', 'Marker child cannot be safely classified');
          markerUnknown = true;
        } else if (name.includes('pending') || name.endsWith('.tmp') || name.endsWith('.pending')) {
          addBlocker('markerHistory', 'MARKER_OPERATION_PENDING', 'RESOLVE_PENDING_MARKER_OPERATION');
          markerBlocked = true;
        } else {
          addBlocker('markerHistory', 'MARKER_HISTORY_CHILDREN_DETECTED', 'REVIEW_HISTORICAL_MARKER_CHILDREN');
          markerBlocked = true;
        }
      }
    } catch (_) {
      addUnknown('markerHistory', 'MARKER_STATE_UNREADABLE', 'Marker directory entries cannot be safely read');
      markerUnknown = true;
    }
  } else {
    addUnknown('markerHistory', 'MARKER_MOUNT_UNDETERMINED', 'Installation marker mount cannot be safely determined');
    markerUnknown = true;
  }

  if (runtimeObservations.markerHistory) {
    if (runtimeObservations.markerHistory.status === 'pending') {
      addBlocker('markerHistory', 'MARKER_OPERATION_PENDING', 'RESOLVE_PENDING_MARKER_OPERATION');
      markerBlocked = true;
    }
    if (runtimeObservations.markerHistory.hasHistoricalChildren === true) {
      addBlocker('markerHistory', 'MARKER_HISTORY_CHILDREN_DETECTED', 'REVIEW_HISTORICAL_MARKER_CHILDREN');
      markerBlocked = true;
    }
  }

  return { markerBlocked, markerUnknown };
}

function checkDeployReadiness({
  installation,
  stateDir,
  composeFiles = ['docker-compose.yml', 'docker-compose.internal.yml'],
  runtimeObservations = {},
  dockerInspect = null,
  io = fs
} = {}) {
  const blockers = [];
  const unknown = [];
  const limitations = [
    'genuinely-passive-inspection-no-active-probes-no-mutations',
    'core-static-passive-evaluation-plus-injected-observations',
    'container-roots-always-unassessed-in-passive-tier',
    'startup-compat-always-unassessed-in-passive-tier'
  ];

  function addBlocker(component, code, action) {
    if (!CLOSED_ACTIONS.has(action)) throw new Error(`INVALID_CLOSED_ACTION: ${action}`);
    blockers.push({ component, code, action });
  }

  function addUnknown(component, code, detail) {
    unknown.push({ component, code, detail });
  }

  const filesResult = checkInstallationAndComposeFiles({ installation, composeFiles, io, addBlocker });
  const stateResult = checkPrivateStateSeparation({
    stateDir,
    installation,
    instStat: filesResult.instStat,
    io,
    addBlocker
  });

  const rootsResult = checkMutableRoots({
    installation,
    stateDir,
    stateStat: stateResult.stateStat,
    parsedComposeDocs: filesResult.parsedComposeDocs,
    composeFiles,
    envConfig: filesResult.envConfig,
    io,
    addBlocker,
    addUnknown
  });

  const pluginResult = checkSelectedPluginMode({ runtimeObservations, io, addBlocker, addUnknown });
  const tzResult = checkRuntimeTzEnvelope({
    configuredEnvironment: rootsResult.configuredEnvironment,
    runtimeObservations,
    addBlocker,
    addUnknown
  });

  const markerResult = checkMarkerHistory({
    markerRoot: rootsResult.markerRoot,
    runtimeObservations,
    io,
    addBlocker,
    addUnknown
  });

  addUnknown('mutableRoots', 'CONTAINER_ROOTS_UNASSESSED', 'Live container root measurement unassessed in passive tier');
  const mutableRootsUnknown = true;
  addUnknown('runtimeTzEnvelope', 'STARTUP_COMPATIBILITY_UNASSESSED', 'Startup compatibility probe unassessed in passive tier');

  const filesBlocked = filesResult.filesBlocked;
  const composePermissionsBlocked = filesResult.composePermissionsBlocked;
  const separationBlocked = stateResult.separationBlocked || rootsResult.separationBlocked;
  const mutableRootsBlocked = rootsResult.mutableRootsBlocked;
  const pluginBlocked = pluginResult.pluginBlocked;
  const pluginUnknown = pluginResult.pluginUnknown;
  const tzBlocked = tzResult.tzBlocked;
  const tzUnknown = tzResult.tzUnknown;
  const markerBlocked = markerResult.markerBlocked;
  const markerUnknown = markerResult.markerUnknown;

  function resolveStatus(isBlocked, isUnknown) {
    if (isBlocked) return 'blocked';
    if (isUnknown) return 'unknown';
    return 'pass';
  }

  return {
    ready: false,
    authority: false,
    readOnly: true,
    blockers,
    unknown,
    components: {
      files: { status: resolveStatus(filesBlocked, false) },
      composePermissions: { status: resolveStatus(composePermissionsBlocked, false) },
      privateStateSeparation: { status: resolveStatus(separationBlocked, false) },
      mutableRoots: { status: resolveStatus(mutableRootsBlocked, mutableRootsUnknown) },
      selectedPluginMode: { status: resolveStatus(pluginBlocked, pluginUnknown) },
      runtimeTzEnvelope: { status: resolveStatus(tzBlocked, tzUnknown) },
      markerHistory: { status: resolveStatus(markerBlocked, markerUnknown) }
    },
    limitations
  };
}

module.exports = {
  checkDeployReadiness,
  CLOSED_ACTIONS,
  ALLOWED_INSPECT_COMMANDS,
  parseEnvSafely,
  verifyExecutableSecurity
};
