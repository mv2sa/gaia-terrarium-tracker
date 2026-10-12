'use strict';

// Project Blue Whale BW-07 PR6a sensor recovery configuration. This module owns the single source
// of truth for the default-off logical sensor-history recovery capability: whether an archive may
// SELECT the `sensor_authority` category, and whether a fully operational trusted recovery port
// (root + SQLite constructor + protected-roots separation) may be assembled for a dormant DLA
// restore.
//
// Isolation invariants (see docs/features/blue-whale-bw07-recovery.md and the approved Gate 0
// contract):
//   - The archive capability defaults OFF. It is a distinct flag from SENSOR_AUTHORITY_ENABLED
//     (live transport/writer enablement) and neither implies the other.
//   - The recovery root defaults UNSET. An unset root never provisions, creates, or touches any
//     filesystem path; it only means "no operational recovery port".
//   - Boolean flags must be exactly '0'/'1' (or unset). Any other spelled value fails closed.
//   - Unknown explicit terrarium identifiers never fall back to default real data; this module
//     never invents a terrarium list.
//   - No request input may ever influence the recovery root or the assembled port; the port is
//     server-composed here and passed downward as a frozen value.

const path = require('path');

function recoveryConfigError(code, message) {
  return Object.assign(new Error(message), { code, status: 500 });
}

function parseTernaryFlag(raw, name) {
  if (raw === undefined || raw === null || raw === '') return false;
  if (raw === '0') return false;
  if (raw === '1') return true;
  throw recoveryConfigError('SENSOR_RECOVERY_FLAG_INVALID', `${name} must be 0 or 1.`);
}

// A recovery root must be an absolute, canonical (normalized, non-trailing-slash) path. Relative
// or ambiguous spellings fail closed so a misconfigured deployment can never resolve the root
// against an unexpected working directory.
function parseRecoveryRoot(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') {
    throw recoveryConfigError('SENSOR_RECOVERY_ROOT_INVALID', 'SENSOR_RECOVERY_ROOT must be a non-empty path.');
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw recoveryConfigError('SENSOR_RECOVERY_ROOT_INVALID', 'SENSOR_RECOVERY_ROOT must be a non-empty path.');
  }
  if (trimmed !== raw) {
    throw recoveryConfigError('SENSOR_RECOVERY_ROOT_INVALID', 'SENSOR_RECOVERY_ROOT must not contain surrounding whitespace.');
  }
  if (trimmed.includes('\0')) {
    throw recoveryConfigError('SENSOR_RECOVERY_ROOT_INVALID', 'SENSOR_RECOVERY_ROOT must not contain NUL bytes.');
  }
  if (!path.isAbsolute(trimmed)) {
    throw recoveryConfigError('SENSOR_RECOVERY_ROOT_INVALID', 'SENSOR_RECOVERY_ROOT must be an absolute path.');
  }
  if (path.normalize(trimmed) !== trimmed || (trimmed.length > 1 && trimmed.endsWith(path.sep))) {
    throw recoveryConfigError('SENSOR_RECOVERY_ROOT_INVALID', 'SENSOR_RECOVERY_ROOT must be a canonical path.');
  }
  return trimmed;
}

// Whether the export/preview/apply capability is merely *selected* on. This does NOT assert an
// operational port exists; composition only ever exposes the category as available when BOTH this
// flag is on and a fully operational port (root + Database + protected roots) was assembled.
function resolveSensorRecoveryConfig({ env = {} } = {}) {
  const archiveEnabled = parseTernaryFlag(env.SENSOR_AUTHORITY_ARCHIVE_ENABLED, 'SENSOR_AUTHORITY_ARCHIVE_ENABLED');
  const recoveryRoot = parseRecoveryRoot(env.SENSOR_RECOVERY_ROOT);
  return Object.freeze({
    archiveEnabled,
    recoveryRoot,
    restoreDla: null,
    databaseConfigured: false,
    protectedRoots: null
  });
}

// Full server-side composition. `capabilities` is expected to provide the actual runtime pieces:
//   - machineAuthority.snapshotLogicalAuthorityForExport (real G2 export provider)
//   - machineAuthority.service / runtimeSchema (real V10 source)
//   - Database (SQLite constructor)
//   - protected roots derived from the real notes/auth/live-authority/media/staging separation
// A capability is exposed only when its actual dependency exists; missing pieces degrade to an
// inert (non-operational) config rather than a fail-open flag.
function createSensorRecoveryConfig({ env = {}, runtimeConstants = {}, machineAuthority = null, Database = null, mediaDir = null, notesDir = null, authDir = null } = {}) {
  const base = resolveSensorRecoveryConfig({ env });
  const service = machineAuthority?.service || null;
  const runtimeSchema = machineAuthority?.runtimeSchema || null;
  const snapshotProvider = typeof machineAuthority?.snapshotLogicalAuthorityForExport === 'function'
    ? machineAuthority.snapshotLogicalAuthorityForExport
    : null;
  const hasDatabase = typeof Database === 'function';

  const effectiveProtectedRoots = buildProtectedRoots({
    machineAuthority, notesDir: notesDir || runtimeConstants.NOTES_DIR, authDir,
    mediaDir, runtimeConstants
  });

  const sourceOperational = Boolean(service && snapshotProvider && runtimeSchema === 'v10' && machineAuthority.config?.enabled === true);
  const portOperational = Boolean(base.recoveryRoot && hasDatabase && effectiveProtectedRoots);

  return Object.freeze({
    archiveEnabled: base.archiveEnabled,
    recoveryRoot: base.recoveryRoot,
    portOperational,
    sourceOperational,
    snapshotProvider,
    Database: hasDatabase ? Database : null,
    protectedRoots: effectiveProtectedRoots,
    // The assembled trusted port is exposed only when the capability is on AND the root + Database +
    // protected roots are all present. It is a frozen, server-only value; no caller-supplied path
    // is ever merged into it.
    recoveryPort: (base.archiveEnabled && portOperational) ? Object.freeze({
      enabled: true,
      recoveryRoot: base.recoveryRoot,
      Database,
      protectedRoots: effectiveProtectedRoots
    }) : null
  });
}

function buildProtectedRoots({ machineAuthority, notesDir, authDir, mediaDir, runtimeConstants = {} }) {
  const authorityDir = machineAuthority?.config?.authorityDir || null;
  const liveDir = machineAuthority?.config?.dbPath ? path.dirname(machineAuthority.config.dbPath) : authorityDir;
  const resolvedNotes = notesDir || runtimeConstants.NOTES_DIR || null;
  const resolvedAuth = authDir || (resolvedNotes ? path.join(resolvedNotes, 'auth') : null);
  // Only roots the shared recovery-path guards accept as protected descriptors are included:
  // authorityDir/liveDir/notesDir/authDir/mediaDir. Staging separation is enforced by the runtime
  // persistent-roots guard, not by this descriptor set.
  const roots = Object.freeze({
    authorityDir,
    liveDir,
    notesDir: resolvedNotes,
    authDir: resolvedAuth,
    ...(mediaDir ? { mediaDir } : {})
  });
  if (!roots.authorityDir || !roots.liveDir || !roots.notesDir || !roots.authDir) return null;
  return roots;
}

module.exports = {
  recoveryConfigError,
  parseTernaryFlag,
  parseRecoveryRoot,
  resolveSensorRecoveryConfig,
  createSensorRecoveryConfig,
  buildProtectedRoots
};
