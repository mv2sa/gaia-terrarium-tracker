'use strict';

// Inventoried here rather than lib/source-ownership.js to keep the frozen BW-C20-BABYLON-SOURCE-01
// executable-source care digests untouched while enforcing identical child-process source ownership
// and approved-executable verification for new application modules.
const {
  APPROVED_PLATFORM_EXECUTABLES,
  EXECUTION_SOURCE_INVENTORY,
  assertRepositoryOwnedSource,
  assertExecutionSourceInventory
} = require('./source-ownership');

const APPLICATION_EXECUTION_ADDITIONS = Object.freeze([
  Object.freeze({
    id: 'local-ci-feature-push-stages',
    callsite: 'scripts/local-ci/fast-push.js',
    invocation: "spawn(process.execPath, ['scripts/local-ci.js', 'structure', 'lint'],",
    executable: 'node',
    approvedExecutables: Object.freeze(['node']),
    source: 'scripts/local-ci.js',
    classification: 'repository-module',
    target: 'Fixed structure and lint diagnostics for feature-branch pushes'
  }),
  Object.freeze({
    id: 'backup-schedule-camera-cli',
    callsite: 'lib/backup-schedule-runner.js',
    invocation: 'spawnImpl(pythonBin, args, { cwd, env, stdio:',
    executable: 'python3',
    approvedExecutables: Object.freeze(['python3']),
    source: 'raw_camera_backup/cli.py',
    classification: 'repository-module',
    target: 'Opt-in default-off BW-C10 scheduled raw camera backup status/backup invocation under python3 -I -S -B with trusted interpreter/source validation, minimal secret-free environment, bounded output, and detached process-group TERM/KILL cleanup'
  }),
  Object.freeze({
    id: 'backup-schedule-journal-flock',
    callsite: 'lib/backup-schedule-journal.js',
    invocation: "spawnSyncImpl('/usr/bin/flock', ['--exclusive', '--nonblock', '3'],",
    executable: 'flock',
    approvedExecutables: Object.freeze(['flock']),
    source: 'lib/backup-schedule-journal.js',
    classification: 'approved-platform-executable',
    target: 'Fixed /usr/bin/flock kernel-backed non-blocking exclusive lock on the pinned backup-scheduler state directory fd; automatically released by the kernel on process exit or SIGKILL'
  }),
  Object.freeze({
    id: 'backup-retention-c14-lock-probe',
    callsite: 'lib/backup-retention-camera-manifest.js',
    invocation: "spawnSyncImpl('/usr/bin/flock', ['--shared', '--nonblock', '--conflict-exit-code', '75', '3'],",
    executable: 'flock',
    approvedExecutables: Object.freeze(['flock']),
    source: 'lib/backup-retention-camera-manifest.js',
    classification: 'approved-platform-executable',
    target: 'Fixed /usr/bin/flock kernel-backed read-only non-blocking shared lock probe on an O_RDONLY pinned C14 .c14-restore.lock fd to detect active exclusive restore locks across PID namespaces and filesystems'
  }),
  Object.freeze({
    id: 'local-ci-queue-dagu-dispatch',
    callsite: 'scripts/local-ci/queue/transport.js',
    invocation: 'execute(selected.binary, args,',
    executable: 'dagu',
    approvedExecutables: Object.freeze(['dagu']),
    source: 'scripts/local-ci/queue/transport.js',
    classification: 'approved-platform-executable',
    target: 'Persistent capacity-1 SHA-256-pinned local Dagu client: fixed ci-all enqueue with validated run-id and labels, exact-ID status, dequeue and stop only'
  }),
  Object.freeze({
    id: 'backup-retention-admission-flock',
    callsite: 'lib/backup-retention-fences.js',
    invocation: "spawnSyncImpl('/usr/bin/flock', [modeFlag, '--nonblock', '--conflict-exit-code', '75', '3'],",
    executable: 'flock',
    approvedExecutables: Object.freeze(['flock']),
    source: 'lib/backup-retention-fences.js',
    classification: 'approved-platform-executable',
    target: 'Fixed /usr/bin/flock kernel-backed non-blocking shared/exclusive admission fence across archive destinations, C09 delivery, C10 publication, C10 schedule state, and restore staging roots during confirmed BW-C15-b retention apply'
  }),
  Object.freeze({
    id: 'backup-retention-audit-flock',
    callsite: 'lib/backup-retention-audit.js',
    invocation: "spawnImpl('/usr/bin/flock', ['--exclusive', '--timeout', '5', '3'],",
    executable: 'flock',
    approvedExecutables: Object.freeze(['flock']),
    source: 'lib/backup-retention-audit.js',
    classification: 'approved-platform-executable',
    target: 'Fixed /usr/bin/flock kernel-backed asynchronous exclusive lock on the private 0700 retention audit directory fd to serialize cross-process HTTP and CLI audit ledger updates without blocking the event loop'
  }),
  Object.freeze({
    id: 'backup-retention-verify-child',
    callsite: 'lib/backup-retention-archive-verify.js',
    invocation: "spawnImpl(process.execPath, ['--max-old-space-size=256', WORKER_SCRIPT_PATH],",
    executable: 'node',
    approvedExecutables: Object.freeze(['node']),
    source: 'lib/backup-retention-verify-worker.js',
    classification: 'repository-module',
    target: 'Memory-bounded, SIGKILL-cancellable isolated Node child process performing resident-care ledger validation and sensor-authority DLA SQLite reconstruction/closure verification directly over a pinned read-only archive file descriptor'
  }),
  Object.freeze({
    id: 'backup-retention-admission-flock-async',
    callsite: 'lib/backup-retention-fences.js',
    invocation: "spawnImpl('/usr/bin/flock', [modeFlag, '--nonblock', '--conflict-exit-code', '75', '3'],",
    executable: 'flock',
    approvedExecutables: Object.freeze(['flock']),
    source: 'lib/backup-retention-fences.js',
    classification: 'approved-platform-executable',
    target: 'Fixed /usr/bin/flock non-blocking asynchronous shared/exclusive admission fence for HTTP restore, delivery, publication, schedule state, and confirmed BW-C15-b retention apply/recovery'
  }),
  Object.freeze({
    id: 'backup-retention-renameat2',
    callsite: 'lib/backup-retention-fences.js',
    invocation: "spawnSyncImpl('/usr/bin/python3', ['-I', '-S', '-B', '-c', RENAMEAT2_SCRIPT, srcLeaf, dstLeaf],",
    executable: 'python3',
    approvedExecutables: Object.freeze(['python3']),
    source: 'lib/backup-retention-fences.js',
    classification: 'approved-platform-executable',
    target: 'Fixed /usr/bin/python3 -I -S -B Linux libc.renameat2(RENAME_NOREPLACE) bridge operating solely on inherited directory descriptors 3 and 4 for atomic no-replace archive quarantine and rollback'
  }),
  Object.freeze({
    id: 'backup-retention-renameat2-async',
    callsite: 'lib/backup-retention-fences.js',
    invocation: "spawnImpl('/usr/bin/python3', ['-I', '-S', '-B', '-c', RENAMEAT2_SCRIPT, srcLeaf, dstLeaf],",
    executable: 'python3',
    approvedExecutables: Object.freeze(['python3']),
    source: 'lib/backup-retention-fences.js',
    classification: 'approved-platform-executable',
    target: 'Fixed /usr/bin/python3 -I -S -B asynchronous Linux libc.renameat2(RENAME_NOREPLACE) bridge operating solely on inherited directory descriptors 3 and 4 for non-blocking archive quarantine and rollback'
  })
]);

const APPLICATION_EXECUTION_SOURCE_INVENTORY = Object.freeze([
  ...EXECUTION_SOURCE_INVENTORY,
  ...APPLICATION_EXECUTION_ADDITIONS
]);

function assertApplicationExecutionSourceInventory({ repositoryRoot, dataRoots = [], path: pathImpl, entries = APPLICATION_EXECUTION_ADDITIONS }) {
  assertExecutionSourceInventory({ repositoryRoot, dataRoots, path: pathImpl });
  for (const item of entries) {
    for (const executable of item.approvedExecutables) {
      if (!APPROVED_PLATFORM_EXECUTABLES.has(executable)) {
        throw new Error(`Unapproved execution binary in application source inventory: ${executable}`);
      }
    }
    assertRepositoryOwnedSource(item.source, {
      repositoryRoot,
      dataRoots,
      path: pathImpl
    });
  }
  return true;
}

module.exports = Object.freeze({
  APPLICATION_EXECUTION_ADDITIONS,
  APPLICATION_EXECUTION_SOURCE_INVENTORY,
  assertApplicationExecutionSourceInventory
});
