'use strict';

const path = require('node:path');
const { validatePreviewRequest, evaluateRetentionPreview, canonicalJson } = require('../../lib/backup-retention-preview');
const { inspectArchiveDestinationReadOnly, inspectRawCameraDestReadOnly,
  inspectActiveRestoreAnchorsReadOnly } = require('../../lib/backup-retention-inventory');

function cliError(code) {
  return Object.assign(new Error(code), { code });
}

function parseCliArgs(args) {
  const result = { archiveDestinations: [], cameraScratchDirs: [], pins: [], anchors: [], policy: {} };
  const forbidden = new Set(['--apply', '--delete', '--prune', '--force']);
  const repeated = { '--archive-dest': 'archiveDestinations', '--camera-scratch-dir': 'cameraScratchDirs',
    '--pin': 'pins', '--active-anchor': 'anchors' };
  const singular = { '--camera-dest': 'cameraDestination', '--restore-staging-dir': 'restoreStagingDir', '--now': 'now' };
  const policies = { '--keep-last': 'keep_last', '--keep-days': 'keep_days', '--older-than': 'older_than_iso' };
  const seen = new Set();
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (forbidden.has(flag.split('=')[0])) throw cliError('APPLY_NOT_SUPPORTED');
    if (!Object.hasOwn(repeated, flag) && !Object.hasOwn(singular, flag) && !Object.hasOwn(policies, flag)) {
      throw cliError('INVALID_ARGUMENT');
    }
    const value = args[++index];
    if (!value || value.startsWith('--')) throw cliError('INVALID_ARGUMENT');
    if (!Object.hasOwn(repeated, flag) && seen.has(flag)) throw cliError('INVALID_ARGUMENT');
    seen.add(flag);
    if (Object.hasOwn(repeated, flag)) result[repeated[flag]].push(value);
    else if (Object.hasOwn(singular, flag)) result[singular[flag]] = value;
    else if (flag === '--older-than') result.policy.older_than_iso = value;
    else {
      if (!/^[1-9][0-9]*$/.test(value)) throw cliError('INVALID_ARGUMENT');
      result.policy[policies[flag]] = Number(value);
    }
  }
  if (!result.archiveDestinations.length && !result.cameraDestination) throw cliError('INVALID_ARGUMENT');
  for (const value of [...result.archiveDestinations, ...result.cameraScratchDirs,
    result.cameraDestination, result.restoreStagingDir].filter(Boolean)) {
    if (!path.isAbsolute(value) || path.resolve(value) !== value) throw cliError('INVALID_ARGUMENT');
  }
  if (new Set(result.archiveDestinations).size !== result.archiveDestinations.length) throw cliError('INVALID_ARGUMENT');
  return result;
}

function runRetentionPreviewCli({ args = process.argv.slice(2), stdout = process.stdout, stderr = process.stderr,
  now = Date.now } = {}) {
  try {
    const options = parseCliArgs(args);
    const nowMs = options.now === undefined ? now() : Date.parse(options.now);
    if (options.now !== undefined && (!Number.isFinite(nowMs) || nowMs < 0 || new Date(nowMs).toISOString() !== options.now)) {
      throw cliError('INVALID_ARGUMENT');
    }
    const request = validatePreviewRequest({ policy: options.policy, pinned_point_ids: options.pins,
      active_restore_anchors: options.anchors }, nowMs);
    const restore = inspectActiveRestoreAnchorsReadOnly({ restoreStagingDir: options.restoreStagingDir,
      cameraScratchDirs: options.cameraScratchDirs });
    const scopes = options.archiveDestinations.map((root, index) => inspectArchiveDestinationReadOnly({
      destination: { id: `archive-${index + 1}`, label: `archive-${index + 1}`, root }, allowReadOnlyRoot: true,
      enforceDestinationId: false, activeAnchors: restore.appAnchors }));
    if (options.cameraDestination) scopes.push(inspectRawCameraDestReadOnly({
      destRoot: options.cameraDestination, scopeId: 'camera', destinationLabel: 'camera', activeAnchors: restore.cameraAnchors }));
    for (const scope of scopes) {
      scope.restore_anchors_inspected = scope.category === 'application_archives' ?
        Boolean(options.restoreStagingDir) : options.cameraScratchDirs.length > 0;
      const failure = scope.category === 'application_archives' ? restore.appFailClosedReason : restore.cameraFailClosedReason;
      if (failure && !scope.fail_closed_reason && !scope.unverified_entries?.length) {
        scope.status = failure; scope.fail_closed_reason = failure;
      }
    }
    const preview = evaluateRetentionPreview({ request, scopes, nowMs });
    stdout.write(`${canonicalJson(preview)}\n`);
    return 0;
  } catch (error) {
    const codes = ['APPLY_NOT_SUPPORTED', 'INVALID_ARGUMENT', 'BACKUP_RETENTION_INVALID_INPUT',
      'BACKUP_RETENTION_INVALID_POLICY', 'BACKUP_RETENTION_PREVIEW_UNAVAILABLE'];
    stderr.write(`${JSON.stringify({ code: codes.includes(error.code) ? error.code : 'BACKUP_RETENTION_PREVIEW_UNAVAILABLE', ok: false })}\n`);
    return 1;
  }
}

if (require.main === module) process.exitCode = runRetentionPreviewCli();

module.exports = { parseCliArgs, runRetentionPreviewCli };
