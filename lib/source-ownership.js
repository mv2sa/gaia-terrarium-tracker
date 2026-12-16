'use strict';

const APPROVED_PLATFORM_EXECUTABLES = new Set([
  'docker',
  'ffmpeg',
  // Read-only stream inspection used only by the fixed TS-00 qualification harness
  // (scripts/ts00_video.py). Qualification-only trusted tool: never a request-selected command.
  'ffprobe',
  'node',
  // npm/npx/pip/which: dev-tooling-only dispatch for the local-CI orchestrator
  // (scripts/local-ci/). Never runs on a live/request path.
  'npm',
  'npx',
  'pip',
  // Fixed Linux kernel-lock helper; never a caller-selected command.
  'flock',
  // Optional AE validation dispatch only: the qualified binary is SHA-256 pinned.
  'dagu',
  // Controlled staging candidate only; the adapter verifies the pinned binary
  // digest before execution. This inventory is not production engine adoption.
  'restic',
  'python3',
  // EX-02 controlled-toolset preparation/discovery and Git context checks only.
  // These inventory identities do not authorize caller-selected runtime commands.
  'git',
  // Delivery source handoff uses the fixed-location trusted GitHub CLI resolver;
  // curl is restricted to image-runtime health/version checks and opt-in rehearsal.
  'gh',
  'curl',
  'tar',
  'ldconfig',
  'readelf',
  'sh',
  'mktemp',
  'rm',
  'which',
  // Fixed Linux bubblewrap sandbox helper for mirror process isolation; never caller-selected commands.
  'bwrap'
]);

const OPERATIONAL_ROOT_REASONS = new Map([
  ['scripts', 'operational-scripts'],
  ['tests', 'operational-tests'],
  ['test', 'operational-tests'],
  ['.venv', 'virtualenv'],
  ['venv', 'virtualenv'],
  ['virtualenv', 'virtualenv'],
  ['cache', 'cache'],
  ['.cache', 'cache'],
  ['__pycache__', 'bytecode-cache'],
  ['.pytest_cache', 'tool-cache'],
  ['.mypy_cache', 'tool-cache'],
  ['.ruff_cache', 'tool-cache'],
  ['.tox', 'tool-cache'],
  ['node_modules', 'tool-cache'],
  // Cross-process observation mutation lock directories (issue #238 PR4B0). These are transient
  // filesystem locks, never care data: exclude them from backups and operational-data traversal.
  ['.locks', 'observation-lock'],
  ['.feedback-transactions', 'feedback-transaction'],
  ['enclosure_baseline.json.lifecycle-journals', 'lifecycle-journal'],
  ['enclosure_baseline.json.lifecycle-replays', 'lifecycle-replay'],
  ['enclosure_baseline.json.restore-repair-journals', 'restore-repair-journal'],
  ['.keeper-reports', 'derived-report'],
  // Historical marker names remain excluded as metadata, never as authority.
  ['.gaia-managed-source.json', 'managed-source-profile'],
  ['.gaia-source.lease', 'managed-source-lease'],
  ['.gaia-source-session.json', 'temporary-source-session'],
  ['.gaia-source-session.lease', 'temporary-source-session-lease']
]);

// source always names repository-owned dispatch/inline code, not an installed
// package or interpreter. toolDependencies describe those separately: controlled
// installations may intentionally be external to the checkout, never care roots.
function localCiExecution(id, file, invocation, executables, classification, target, toolDependencies = [], source = file) {
  return Object.freeze({ id: `local-ci-${id}`, callsite: `scripts/local-ci/${file}`, invocation,
    executable: executables.join('|'), approvedExecutables: Object.freeze(executables),
    source: `scripts/local-ci/${source}`, classification, target, toolDependencies: Object.freeze(toolDependencies) });
}

function deliveryExecution(id, callsite, invocation, executables, classification, target, source = callsite) {
  return Object.freeze({ id: `delivery-${id}`, callsite, invocation, executable: executables.join('|'),
    approvedExecutables: Object.freeze(executables), source, classification, target });
}

const EXECUTION_SOURCE_INVENTORY = Object.freeze([
  Object.freeze({
    id: 'reports-compute-child', callsite: 'lib/report-executor/supervisor.js',
    invocation: 'fork(workerEntry, [], {', executable: 'node',
    approvedExecutables: Object.freeze(['node']),
    source: 'lib/server-wiring/report-worker-entry.js', classification: 'repository-module',
    target: 'Fixed read-only report compiler and latest-artifact decoder; closed capabilities/environment, bounded IPC and resources, parent-only publication, supervised actual-exit ownership'
  }),
  deliveryExecution('setup-child', 'scripts/delivery/cli-process.js', "(deps.spawnSync || spawnSync)('/bin/sh', args,", ['sh', 'node'],
    'repository-module', 'Fixed umask-only shell trampoline invokes the current Node runtime and repository toolset preparation; explicit pinned provisioning inputs are argv data, never shell source', 'scripts/local-ci/toolset-prepare.js'),
  deliveryExecution('operation-worker', 'scripts/delivery/cli-process.js', "fork(path.join(__dirname, 'cli-worker.js')", ['node'],
    'repository-module', 'Fixed repository source/validation IPC worker with empty execArgv and closed environment; no caller-selected module', 'scripts/delivery/cli-worker.js'),
  deliveryExecution('rehearsal-native', 'scripts/delivery-rehearsal.js', "execute(['docker', 'curl', 'python3'].includes(binary)", ['docker', 'curl', 'python3', 'tar'],
    'approved-platform-executable', 'Explicit DELIVERY_ENGINE_TEST disposable engine rehearsal: inspect/save already-local immutable images, extract verified OCI archive blobs, run isolated Python metadata probes and operate only generated labeled installations and their HTTP probes; no image publication/pull/build or live mounts'),
  deliveryExecution('deploy-native', 'scripts/delivery/deploy-image.js', 'nativeExec(command, args, options)', ['docker', 'curl', 'python3'],
    'approved-platform-executable', 'Native asynchronous adapter for fixed /usr/bin Docker, curl and python3 paths; explicit image-only plan/apply/verify/recovery boundaries, bounded closed environment and no shell'),
  deliveryExecution('deploy-dispatch', 'scripts/delivery/deploy-image.js', 'run(`/usr/bin/${name}`, args,', ['docker', 'curl', 'python3'],
    'approved-platform-executable', 'Injected/default transport dispatch for bound Docker context, approved image-only installation lifecycle, bounded runtime version HTTP requests and isolated mount metadata queries; never caller-selected executable names'),
  deliveryExecution('deploy-mounts-native', 'scripts/delivery/deploy-mounts.js', "nativeExec('/usr/bin/python3', args,", ['python3'],
    'repository-module', 'Native asynchronous metadata collection invokes the fixed repository Python helper under an isolated environment; stdout JSON is data, never executable source', 'scripts/delivery/deploy-mount-metadata.py'),
  deliveryExecution('deploy-readiness-docker', 'scripts/delivery/deploy-readiness-docker.js', 'execFilePromisified(dockerBin, args, execOptions)', ['docker'],
    'approved-platform-executable', 'Passive read-only Docker CLI inspection adapter permitted only for trusted version, context inspect, filtered ps and container timezone inspect templates; no mutation or active probes'),
  deliveryExecution('release-identity', 'scripts/delivery/release-plan.js', 'exec(binary, args,', ['git', 'docker'],
    'approved-platform-executable', 'Read-only local Git ancestry and existing dual-namespace OCI index/platform metadata verifiers; fixed binaries, bounded argv, no ledger mutation, pull, publication or deployment authority'),
  deliveryExecution('source-transport', 'scripts/delivery/source-operations.js', 'exec(binary, args, { cwd, env,', ['git'],
    'approved-platform-executable', 'Fixed local Git identity/object/context queries only; network Git and GitHub API commands use the separately inventoried bounded asynchronous source adapter'),
  deliveryExecution('source-hook-git', 'scripts/delivery/source-hook.js', "exec('/usr/bin/git', args,", ['git'],
    'approved-platform-executable', 'Read-only trusted Git repository queries for installed hook verification, git directory resolution and private hook preparation'),
  deliveryExecution('change-impact-git', 'scripts/delivery/change-impact.js', "execFileSync('/usr/bin/git', args,", ['git'],
    'approved-platform-executable', 'Read-only Git plumbing diff-tree, rev-parse and cat-file queries for change classification and authentic preimage retrieval'),
  deliveryExecution('source-command-child', 'scripts/delivery/source-command.js', 'spawnImpl(binary, args, { cwd, env, shell: false,', ['git', 'gh'],
    'approved-platform-executable', 'Bounded cancellable asynchronous child adapter for fixed Git and provenance-verified GitHub CLI; closed environment, bounded output and TERM/KILL cleanup, never shell execution'),
  deliveryExecution('source-command-git', 'scripts/delivery/source-command.js', "runImpl('/usr/bin/git', args, { cwd, env: sourceEnvironment({ home, control:", ['git'],
    'approved-platform-executable', 'Only ls-remote or fresh-authorized push through the bounded source adapter; push carries the supervisor bridge for real hook group registration'),
  deliveryExecution('source-command-fetch-object', 'scripts/delivery/source-command.js', "runImpl('/usr/bin/git', args, { cwd, env: sourceEnvironment({ home }),", ['git'],
    'approved-platform-executable', 'Fetch only a fixed 40-hex object SHA without tracking refs, tags or FETCH_HEAD writes; bounded cancellation/deadline and hooks disabled'),
  deliveryExecution('source-command-gh', 'scripts/delivery/source-command.js', 'runImpl(binary, args,', ['gh'],
    'approved-platform-executable', 'Only api argv through the bounded source adapter after fixed-location GitHub CLI provenance verification; read-only observation or explicitly authorized PR/merge effects'),
  deliveryExecution('admin-anchor-git', 'scripts/delivery/admin-anchor.js', "execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', ...args],", ['git'],
    'approved-platform-executable', 'Fixed read-only Git queries for administrative anchor export/import; checkout-owned source identity and private evidence paths only'),
  deliveryExecution('admin-store-common-dir', 'scripts/delivery/admin-store.js', "gitImpl('/usr/bin/git', ['rev-parse', '--path-format=absolute', '--git-common-dir']", ['git'],
    'approved-platform-executable', 'Resolve the canonical Git common directory for private administrative evidence storage; no repository mutation'),
  deliveryExecution('admin-private-git-text', 'scripts/delivery/admin-acceptance-private.js', "execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', ...args], {\n      cwd, env: gitEnvironment(), encoding: 'utf8'", ['git'],
    'approved-platform-executable', 'Fixed read-only Git text queries for private administrative acceptance evidence; bounded repository metadata and object reads'),
  deliveryExecution('admin-private-git-buffer', 'scripts/delivery/admin-acceptance-private.js', "execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', ...args], {\n        cwd, env: gitEnvironment(), encoding: null", ['git'],
    'approved-platform-executable', 'Fixed binary Git object reads for private administrative acceptance evidence; bytes are data, never executable source'),
  deliveryExecution('admin-availability-transport', 'scripts/delivery/admin-acceptance-private.js', 'spawnSyncImpl(command, args,', ['git', 'docker'],
    'approved-platform-executable', 'Read-only release tag availability transport using the candidate-bound fixed Git or Docker executable with closed environment, timeout and output bounds'),
  deliveryExecution('hook-readiness-injected-git', 'scripts/delivery/hook-readiness.js', "execFileSyncImpl('/usr/bin/git', args,", ['git'],
    'approved-platform-executable', 'Injected fixed Git query for repository hook readiness; bounded local configuration inspection only'),
  deliveryExecution('hook-readiness-run-git', 'scripts/delivery/hook-readiness.js', "run('/usr/bin/git', args,", ['git'],
    'approved-platform-executable', 'Bounded source-adapter Git query for repository hook readiness; fixed executable and local configuration inspection only'),
  deliveryExecution('hook-readiness-default-git', 'scripts/delivery/hook-readiness.js', "execFileSync('/usr/bin/git', args,", ['git'],
    'approved-platform-executable', 'Default fixed Git query for repository hook readiness; bounded local configuration inspection only'),
  deliveryExecution('checkout-hooks-query', 'scripts/delivery/checkout-prepare.js', "spawnSync('/usr/bin/git', ['config', '--local', '--get', 'core.hooksPath']", ['git'],
    'approved-platform-executable', 'Read-only local Git hooksPath query during explicit checkout hook preparation'),
  deliveryExecution('checkout-repository-top-level', 'scripts/delivery/checkout-prepare.js', "execFileSync('/usr/bin/git', ['rev-parse', '--show-toplevel']", ['git'],
    'approved-platform-executable', 'Read-only repository top-level verification before explicit hook preparation'),
  deliveryExecution('checkout-repository-git-dir', 'scripts/delivery/checkout-prepare.js', "execFileSync('/usr/bin/git', ['rev-parse', '--absolute-git-dir']", ['git'],
    'approved-platform-executable', 'Read-only Git directory resolution before explicit hook preparation'),
  deliveryExecution('checkout-repository-common-dir', 'scripts/delivery/checkout-prepare.js', "execFileSync('/usr/bin/git', ['rev-parse', '--path-format=absolute', '--git-common-dir']", ['git'],
    'approved-platform-executable', 'Read-only Git common-directory resolution before explicit hook preparation'),
  deliveryExecution('checkout-config-query', 'scripts/delivery/checkout-prepare.js', "spawnSync('/usr/bin/git', ['config', ...args]", ['git'],
    'approved-platform-executable', 'Read-only bounded Git configuration queries during explicit checkout hook preparation'),
  deliveryExecution('checkout-husky-shell', 'scripts/delivery/checkout-prepare.js', "execFileSync('/bin/sh', args,", ['sh'],
    'approved-platform-executable', 'Explicit checkout hook preparation invokes the fixed repository-owned Husky shell setup with a closed environment and no caller shell source'),
  deliveryExecution('checkout-set-hooks-path', 'scripts/delivery/checkout-prepare.js', "execFileSync('/usr/bin/git', ['config', '--local', 'core.hooksPath', '.husky/_']", ['git'],
    'approved-platform-executable', 'Explicit checkout preparation writes only the repository-local core.hooksPath after safety validation'),
  deliveryExecution('release-preview-git-query', 'scripts/delivery/release-preview.js', "exec('/usr/bin/git', args,", ['git'],
    'approved-platform-executable', 'Read-only Git metadata query for local release preview; fixed executable and bounded local repository scope'),
  deliveryExecution('release-preview-git-commit-existence', 'scripts/delivery/release-preview.js', "exec('/usr/bin/git', ['cat-file', '-e', `${revision}^{commit}`]", ['git'],
    'approved-platform-executable', 'Read-only Git commit-object existence probe for release preview ancestry'),
  deliveryExecution('release-preview-target-commit-existence', 'scripts/delivery/release-preview.js', "exec('/usr/bin/git', ['cat-file', '-e', `${targetSha}^{commit}`]", ['git'],
    'approved-platform-executable', 'Read-only Git target commit-object existence probe for release preview ancestry'),
  deliveryExecution('release-preview-ancestor-query', 'scripts/delivery/release-preview.js', "exec('/usr/bin/git', ['merge-base', '--is-ancestor', revision, targetSha]", ['git'],
    'approved-platform-executable', 'Read-only Git ancestry query for release preview; no ref or object mutation'),
  deliveryExecution('source-journal-common-dir', 'scripts/delivery/source-journal.js', "execFileSync('/usr/bin/git',\n    ['rev-parse', '--path-format=absolute', '--git-common-dir']", ['git'],
    'approved-platform-executable', 'Read-only canonical Git common-directory query for repository-wide source coordination; query itself creates no journal or locks'),
  deliveryExecution('source-supervision-common-dir', 'scripts/delivery/source-supervision-evidence.js', "execFileSync('/usr/bin/git', ['rev-parse', '--path-format=absolute', '--git-common-dir']", ['git'],
    'approved-platform-executable', 'Read-only canonical Git common-directory query locating private supervisor termination evidence; no remote mutation or Git configuration changes'),
  deliveryExecution('source-native-directory-lock', 'scripts/delivery/source-native-directory-lock.js',
    "execFileSync('/usr/bin/flock', ['--exclusive', '--timeout', '1', '3'],\n      { stdio: ['ignore', 'ignore', 'ignore', fd]", ['flock'],
    'approved-platform-executable', 'Dev tooling only: lock the verified open directory inherited as fd 3; fixed argv with a one-second wait, no path or child command'),
  deliveryExecution('source-admission-git-scope', 'scripts/delivery/source-supervision-admission.js',
    "execFileSync('/usr/bin/git', [\n    'rev-parse', '--show-toplevel', '--path-format=absolute', '--git-common-dir'\n  ]", ['git'],
    'approved-platform-executable', 'Read-only local Git top-level and common-directory lookup for source supervision admission'),
  deliveryExecution('source-history-fixture-common-dir', 'scripts/delivery/source-history-isolation.js',
    "execFileSync('/usr/bin/git', ['rev-parse', '--path-format=absolute', '--git-common-dir']", ['git'],
    'approved-platform-executable', 'Read-only Git common-directory verification for an owned disposable source-history checkout'),
  deliveryExecution('source-history-fixture-init', 'scripts/delivery/source-history-isolation.js',
    "execFileSync('/usr/bin/git', ['init', '-q', '--template=']", ['git'],
    'approved-platform-executable', 'Initialize only a newly created private fixture directory with an empty Git template'),
  deliveryExecution('source-history-bundle-rename', 'scripts/delivery/source-history-bundle.js',
    "spawnSync('/usr/bin/python3', ['-I', '-S', '-B', '-c', py, source, target]", ['python3'],
    'repository-inline-source', 'Fixed isolated Python renameat2(RENAME_NOREPLACE) helper for source-history bundle moves; source and destination are positional path data'),
  localCiExecution('admin-profile', 'admin-profile.js', 'spawn(cmd, args, { ...options, signal })', ['git', 'node', 'npm'],
    'approved-platform-executable', 'Dev-tooling-only dispatch of the fixed administrative release-reservation and project-closeout command profiles; executable names and argv come from closed repository-owned command lists'),
  localCiExecution('delivery-preflight-child', 'delivery-preflight-profile.js', 'spawn(command, args, { ...options, signal })', ['node'],
    'repository-inline-source', 'Fixed PROFILE_COMMAND Node inline entry invokes runInstrumentedDiagnostic for the repository-owned selected test list inside a verified snapshot; diagnostic only, no receipt or acceptance authority'),
  localCiExecution('native-qualification-diagnostic-child', 'native-qualification-profile.js', 'spawn(command, args, { ...options, signal })', ['node'],
    'repository-inline-source', 'Fixed Node child from closed buildDiagnosticCommand modes and test-file lists for native qualification diagnostics; diagnostic only, no receipt or admission authority'),
  localCiExecution('doctor-python', 'doctor.js', "run(executable, ['-I', '-S', '-B', '-c',", ['python3'],
    'repository-inline-source', 'Read-only isolated CPython implementation/version/free-threaded profile query; no user startup configuration'),
  localCiExecution('doctor-git-identity', 'doctor.js', "run(executable, ['var', variable]", ['git'],
    'approved-platform-executable', 'Read-only author and committer identity checks using trusted Git, a bounded environment and private output'),
  localCiExecution('compose-readiness', 'compose-readiness.js', "run(DOCKER, ['compose', '--project-name', 'gaia-readiness'", ['docker'],
    'approved-platform-executable', 'Daemon-free rendering of a fixed synthetic Compose model from stdin with isolated system configuration; no pull, build or deployment'),
  localCiExecution('python-readonly-probe', 'python-startup-policy.js', "freshPython: run(executable, ['-B', ...args]", ['python3'],
    'approved-platform-executable', 'Read-only Python startup admission probe with bytecode writes disabled; no private cache creation'),
  localCiExecution('python-prepare-bytecode', 'python-startup-policy.js', "preparePythonBytecode: run(executable, ['-I', '-S', '-B', '-c',", ['python3'],
    'repository-inline-source', 'Explicit preparation compiles all optimization variants of private installed venv source before fingerprint publication; never imports care/runtime code'),
  Object.freeze({
    id: 'manual-b-restic-candidate',
    callsite: 'lib/backup-engine-restic.js',
    invocation: 'spawnFunc(binaryPath, args',
    executable: 'restic',
    source: 'lib/backup-engine-restic.js',
    classification: 'approved-tool-dependency',
    toolDependencies: Object.freeze(['Explicit caller-owned restic 0.19.1 binary, pinned SHA-256 20d4142678d0d95ec11a4759def1b73fd9190abc9ca19e4b62d067c0b387e639']),
    target: 'Pinned local staging candidate with closed environment, bounded output and child lifecycle; no shell, remote repository or production-adoption authority'
  }),
  Object.freeze({
    id: 'managed-source-flock',
    callsite: 'lib/source-lease.js',
    invocation: 'spawnSyncImpl(FLOCK_EXECUTABLE, lockArgs',
    executable: 'flock',
    source: 'lib/source-lease.js',
    classification: 'approved-platform-executable',
    target: 'Fixed /usr/bin/flock shared-writer/exclusive-capture lock on a private temporary operator-session anchor; never a caller-selected command'
  }),
  Object.freeze({
    id: 'temporary-source-named-writer',
    callsite: 'lib/source-session.js',
    invocation: 'spawn(executable, actualArgs',
    executable: 'node|ffmpeg',
    approvedExecutables: Object.freeze(['node', 'ffmpeg']),
    source: 'lib/source-session.js',
    classification: 'approved-platform-executable',
    target: 'Finite operator-registered writer names resolve only to the fixed Node runtime or stock FFmpeg executable; argv never uses a shell'
  }),
  Object.freeze({
    id: 'media-thumbnail-worker',
    callsite: 'lib/media-thumbnail-worker.js',
    invocation: "spawn(python, ['-I', '-B', workerPath]",
    executable: 'python3',
    source: 'scripts/media-thumbnail.py',
    classification: 'repository-module',
    target: 'Fixed isolated JPEG thumbnail worker selected by trusted composition; stdin image bytes are data, never executable source',
    toolDependencies: Object.freeze(['Configured Python interpreter and installed Pillow decoder'])
  }),
  Object.freeze({
    id: 'timelapse-quality',
    callsite: 'lib/timelapse-quality-runner.js',
    invocation: "spawn('python3'",
    executable: 'python3',
    source: 'vision/timelapse_quality.py',
    classification: 'repository-module',
    target: 'vision.timelapse_quality'
  }),
  Object.freeze({
    id: 'timelapse-stabilization',
    callsite: 'lib/timelapse-stabilization-job.js',
    invocation: "spawn('python3', ['-B', '-m', 'vision.timelapse_stabilization_worker']",
    executable: 'python3',
    source: 'vision/timelapse_stabilization_worker.py',
    classification: 'repository-module',
    target: 'Fixed render-stage worker; verified private snapshots are data, never executable source'
  }),
  Object.freeze({
    id: 'upload-exif-reader',
    callsite: 'lib/services/uploads.js',
    invocation: "spawn('python3'",
    executable: 'python3',
    source: 'lib/services/uploads.js',
    classification: 'repository-inline-source',
    target: 'Pillow EXIF reader'
  }),
  Object.freeze({
    id: 'api-timelapse-render',
    callsite: 'lib/timelapse-encoder.js',
    invocation: "spawn('ffmpeg'",
    executable: 'ffmpeg',
    source: 'lib/timelapse-encoder.js',
    classification: 'approved-platform-executable',
    target: 'FFmpeg API render'
  }),
  Object.freeze({
    id: 'local-ci-lint-tool-presence-check',
    callsite: 'scripts/local-ci/preflight.js',
    invocation: "spawnImpl('which'",
    executable: 'which',
    source: 'scripts/local-ci/preflight.js',
    classification: 'approved-platform-executable',
    target: 'read-only PATH existence probe for external lint tools (ruff/yamllint/shellcheck/hadolint); never installs or executes them'
  }),
  Object.freeze({
    id: 'local-ci-playwright-cache-check',
    callsite: 'scripts/local-ci/preflight.js',
    invocation: "spawnImpl('npx'",
    executable: 'npx',
    source: 'scripts/local-ci/preflight.js',
    classification: 'approved-platform-executable',
    target: 'read-only Playwright Chromium cache dry-run check (--dry-run, no install)'
  }),
  Object.freeze({
    id: 'local-ci-command-dispatch',
    callsite: 'scripts/local-ci/process-runner.js',
    invocation: 'spawnImpl(command.run.cmd',
    executable: 'npm|npx|pip|python3',
    approvedExecutables: ['npm', 'npx', 'pip', 'python3'],
    source: 'scripts/local-ci/command-manifest.js',
    classification: 'approved-platform-executable',
    target: 'dev-tooling-only dispatch of the fixed local-CI command manifest (mirrors .github/workflows/ci.yml); never a live/request path'
  }),
  Object.freeze({
    id: 'local-ci-lane-dispatch',
    callsite: 'scripts/local-ci/lane-runner.js',
    invocation: 'spawnImpl(command.run.cmd',
    executable: 'npm|npx|pip|python3',
    approvedExecutables: ['npm', 'npx', 'pip', 'python3'],
    source: 'scripts/local-ci/command-manifest.js',
    classification: 'approved-platform-executable',
    target: 'dev-tooling-only concurrent full-gate dispatch of the same fixed local-CI command manifest inside the verified snapshot; never a live/request path'
  }),
  Object.freeze({
    id: 'sensor-operational-audit-docker-observer',
    callsite: 'scripts/sensor-operational-audit-lib.js',
    invocation: "execFileSyncImpl('docker'",
    executable: 'docker',
    source: 'scripts/sensor-operational-audit-lib.js',
    classification: 'approved-platform-executable',
    target: 'read-only Docker container and network observation for sensor operations audit'
  }),
  localCiExecution('jest-focused', 'node-tests.js', 'runFocusedDiagnostic: spawn(process.execPath, command,', ['node'],
    'approved-tool-dependency', 'Focused Jest diagnostic test execution with coverage checks skipped', ['jest/bin/jest resolved from installed dependencies']),
  localCiExecution('jest-instrumented-diagnostic', 'node-tests.js', 'runInstrumentedDiagnostic: spawn(process.execPath, args,', ['node'],
    'approved-tool-dependency', 'Private selected-test Jest expanded instrumentation and normalized-config queries; bounded output and cancellation, no full-inventory coverage judgment or acceptance receipt', ['jest/bin/jest resolved from installed dependencies']),
  localCiExecution('jest-config', 'node-tests.js', "runNodeTests: spawn(process.execPath, [...command, '--showConfig']", ['node'],
    'approved-tool-dependency', 'Jest normalized-config query; no tests', ['jest/bin/jest resolved from installed dependencies']),
  localCiExecution('jest-tests', 'node-tests.js', 'runNodeTests: spawn(process.execPath, command,', ['node'],
    'approved-tool-dependency', 'One Jest test execution with strict backend and expanded coverage evaluation', ['jest/bin/jest resolved from installed dependencies']),
  localCiExecution('snapshot-child', 'snapshot-process.js', "spawn(node, [path.join(cwd, 'scripts/local-ci/snapshot-runner.js')", ['node'],
    'repository-module', 'Verified candidate snapshot runner in a fresh controlled Node child', ['execution.node from the prepared toolset'], 'snapshot-runner.js'),
  localCiExecution('native-diagnostic-delegate', 'native-diagnostic-delegate-transport.js',
    "spawn(python, ['-I', '-S', '-B', helper, '--closeout-v2', candidate.execution.node, nonce], {", ['python3'],
    'repository-module', 'Private fixed-mode diagnostic delegate in the verified snapshot; no receipt, test acceptance or authorization',
    ['Owner-verified private venv Python from the captured toolset'], 'native-diagnostic-delegate.py'),
  localCiExecution('native-diagnostic-delegate-fork', 'native-diagnostic-delegate.py', 'run: os.fork()', ['python3'],
    'repository-module', 'Fixed diagnostic delegate forks its own runner child after source binding and descriptor checks; not a generic executor or authority',
    ['Owner-verified private venv Python from the captured toolset'], 'native-diagnostic-delegate.py'),
  localCiExecution('native-diagnostic-delegate-node', 'native-diagnostic-delegate.py',
    'run: os.execve(node, [node, runner_path, "diagnostic-native-closeout-v2"], dict(os.environ))', ['node'],
    'repository-module', 'Guarded Python child executes only the fixed snapshot runner in diagnostic closeout mode; no generic executor, grant or test acceptance',
    ['Captured toolset Node'], 'snapshot-runner.js'),
  localCiExecution('ae02-git-common', 'ae02/store.js', "execFileSync('/usr/bin/git', ['rev-parse'", ['git'],
    'approved-platform-executable', 'Fixed bounded read-only Git-common directory query for optional probe admission'),
  localCiExecution('ae02-dagu-dispatch', 'ae02/transport.js', 'execute(profile.binary, args,', ['dagu'],
    'approved-platform-executable', 'Optional SHA-256-pinned local Dagu client: fixed probe enqueue, exact-ID status and dequeue only'),
  localCiExecution('ae03-dagu-dispatch', 'ae03/transport.js', 'execute(profile.binary, args,', ['dagu'],
    'approved-platform-executable', 'One-shot SHA-256-pinned local Dagu client: fixed standalone gate enqueue, exact-ID status, dequeue and stop only'),
  localCiExecution('queue-dagu-dispatch', 'queue/transport.js', 'execute(selected.binary, args,', ['dagu'],
    'approved-platform-executable', 'Persistent capacity-1 SHA-256-pinned local Dagu client: fixed ci-all enqueue with validated run-id and labels, exact-ID status, dequeue and stop only'),
  localCiExecution('ae03-stock-gate', 'ae03/supervise.js', "spawn(npm, ['run', 'ci:all',", ['npm'],
    'repository-module', 'One fixed standalone full gate with owned process-group supervision; native lease and receipt authority unchanged',
    ['execution.npm from the prepared toolset'], 'cli.js'),
  localCiExecution('candidate-git', 'candidate-inputs.js', "execFileSync('/bin/sh', ['-c', 'umask 022; exec \"$@\"', 'candidate-git', '/usr/bin/git'", ['sh', 'git'],
    'approved-platform-executable', 'Fixed shell trampoline applies umask 022 only to the fixed Git child, protecting newly materialized candidate snapshot metadata and tracked file modes; all Git arguments remain positional data'),
  localCiExecution('commit-unstaged', 'commit-checks.js', "execImpl('git', ['diff'", ['git'],
    'approved-platform-executable', 'Read unstaged context-check inputs'),
  localCiExecution('commit-untracked', 'commit-checks.js', "execImpl('git', ['ls-files'", ['git'],
    'approved-platform-executable', 'Read untracked context-check inputs'),
  localCiExecution('push-context-child', 'commit-checks.js', "execImpl(process.execPath, [path.join(__dirname, 'push-context-checks.js')", ['node'],
    'repository-module', 'Exact outgoing context checks', [], 'push-context-checks.js'),
  localCiExecution('commit-context-dispatch', 'commit-checks.js', 'execImpl(command, args,', ['git', 'node'],
    'repository-module', 'Fixed CONTEXT_COMMANDS: staged whitespace, project docs, design drift and frozen baseline checks'),
  localCiExecution('canonical-index', 'hook-environment.js', "execImpl('git', ['rev-parse'", ['git'],
    'approved-platform-executable', 'Resolve the canonical Git index without an inherited alternate-index override'),
  localCiExecution('outgoing-commit', 'pre-push.js', "execImpl('git', ['rev-parse', '--verify', `${update.localOid}^{commit}`]", ['git'],
    'approved-platform-executable', 'Verify outgoing commit objects'),
  localCiExecution('outgoing-tree', 'pre-push.js', "execImpl('git', ['rev-parse', '--verify', `${commit}^{tree}`]", ['git'],
    'approved-platform-executable', 'Resolve outgoing tree objects'),
  localCiExecution('outgoing-base', 'pre-push.js', "execImpl('git', args,", ['git'],
    'approved-platform-executable', 'Pinned comparison-base and unique outgoing merge-base queries'),
  localCiExecution('outgoing-safe-exec', 'pre-push.js', 'execImpl(command, args,', ['git'],
    'approved-platform-executable', 'Environment-filtered adapter for outgoing Git object/base queries'),
  localCiExecution('push-context-git', 'push-context-checks.js', "execImpl('git', args,", ['git'],
    'approved-platform-executable', 'Read exact outgoing Git object bytes and check contextual whitespace/baseline changes'),
  localCiExecution('preflight-history', 'preflight.js', "execImpl('git rev-parse --is-shallow-repository'", ['git'],
    'approved-platform-executable', 'Read-only shallow-history probe'),
  localCiExecution('preflight-shell-adapter', 'preflight.js', 'execSync(command,', ['git'],
    'approved-platform-executable', 'Shell adapter for the fixed git rev-parse shallow-history command; no source under data roots'),
  localCiExecution('summary-head', 'summary.js', "execImpl('git rev-parse HEAD'", ['git'],
    'approved-platform-executable', 'Diagnostic summary HEAD query, not acceptance identity'),
  localCiExecution('snapshot-history', 'snapshot-runner.js', "execFileSync('git', ['rev-parse'", ['git'],
    'approved-platform-executable', 'Read-only shallow-history probe inside the private snapshot'),
  localCiExecution('snapshot-preflight-adapter', 'snapshot-runner.js', 'spawnSync(command, args,', ['which', 'npx'],
    'approved-platform-executable', 'Controlled-environment adapter for tool-presence and Playwright --no-install cache dry-run checks'),
  localCiExecution('toolset-exec-adapter', 'toolset-profile.js', 'execFileSync(command, args,', ['git', 'tar', 'node', 'python3', 'ldconfig', 'readelf'],
    'approved-platform-executable', 'Shared adapter for the individually inventoried fixed preparation and discovery calls; never request-path execution'),
  localCiExecution('toolset-root', 'toolset-profile.js', "run('/usr/bin/git'", ['git'],
    'approved-platform-executable', 'Resolve the worktree-private toolset directory'),
  localCiExecution('toolset-extract', 'toolset-prepare.js', "run('/usr/bin/tar'", ['tar'],
    'approved-platform-executable', 'Explicit preparation only: extract the verified private pinned Node archive', ['TLS-checksummed Node distribution; tar invokes xz decompression']),
  localCiExecution('prepared-node-version', 'toolset-prepare.js', "run(node, ['--version']", ['node'],
    'approved-tool-dependency', 'Verify the explicitly prepared Node version', ['private node/bin/node']),
  localCiExecution('prepare-venv', 'toolset-prepare.js', "freshPython(root, python, ['-I', '-S', '-m', 'venv'", ['python3'],
    'approved-tool-dependency', 'Explicit preparation: create private venv without site startup or implicit pip', ['system Python stdlib venv module']),
  localCiExecution('prepare-python-site', 'toolset-prepare.js', "freshPython(root, privatePython, ['-I', '-c'", ['python3'],
    'repository-inline-source', 'Read the inspected private purelib install target', ['private interpreter and sysconfig']),
  localCiExecution('prepare-pip-bootstrap', 'toolset-prepare.js', 'bootstrap(root, privatePython, site,', ['python3'],
    'repository-module', 'Dispatch the pinned-wheel no-site bootstrap', ['verified private pip, setuptools, coverage and pytest-cov wheels'], 'python-startup-policy.js'),
  localCiExecution('prepare-python-platform', 'toolset-prepare.js', 'checkPlatform(root, privatePython,', ['python3'],
    'repository-module', 'Require the pinned coverage wheel CPython 3.14 non-free-threaded Linux x64 profile', [], 'python-startup-policy.js'),
  localCiExecution('prepare-python-packages', 'toolset-prepare.js', "freshPython(root, privatePython, ['-I', '-m', 'pip', 'install'", ['python3'],
    'approved-tool-dependency', 'Explicit preparation: install repository requirements and gate Python tools, including normal package build hooks', ['private venv pip and installed Python packages']),
  localCiExecution('prepare-python-inventory', 'toolset-prepare.js', "freshPython(root, privatePython, ['-I', '-m', 'pip', 'list'", ['python3'],
    'approved-tool-dependency', 'Record prepared Python package inventory', ['private venv pip']),
  localCiExecution('prepare-node-packages', 'toolset-prepare.js', "run(node, [npm, 'ci'", ['node'],
    'approved-tool-dependency', 'Explicit preparation: npm ci from copied manifests with native lifecycle hooks; exact repository Husky installer copied with HUSKY=0', ['private Node distribution npm-cli.js; lockfile-resolved package lifecycle code']),
  localCiExecution('prepare-browser', 'toolset-prepare.js', "run(node, [path.join(root, 'dependencies/node_modules/playwright/cli.js')", ['node'],
    'approved-tool-dependency', 'Explicit preparation: install pinned Chromium into the private browser root', ['prepared playwright/cli.js and downloaded browser artifacts']),
  localCiExecution('python-probe-adapter', 'toolchain-inputs.js', 'freshPython(root, executable, args,', ['python3'],
    'repository-module', 'Private fresh-cache adapter for the two inventoried probes', [], 'python-startup-policy.js'),
  localCiExecution('python-no-site-probe', 'toolchain-inputs.js', "invoke(['-I', '-S', '-c'", ['python3'],
    'repository-inline-source', 'Query Python base search paths before startup-hook inspection', ['private venv interpreter and system stdlib']),
  localCiExecution('python-runtime-probe', 'toolchain-inputs.js', "invoke(['-I', '-c'", ['python3'],
    'repository-inline-source', 'Query actual Python prefix/sysconfig/search paths after startup-hook inspection', ['private venv interpreter, inspected site startup and system stdlib']),
  localCiExecution('capture-node-version', 'toolchain-inputs.js', "run(execution.node, ['--version']", ['node'],
    'approved-tool-dependency', 'Check controlled Node version during toolset capture', ['execution.node']),
  localCiExecution('capture-glibc-profile', 'toolchain-inputs.js', "run(execution.node, ['-e'", ['node'],
    'repository-inline-source', 'Query controlled Node platform/architecture/glibc report with network reporting excluded; ldd selector is read, not executed', ['execution.node and inspected GNU ldd selector bytes']),
  localCiExecution('playwright-install-plan', 'toolchain-inputs.js', "run(node, [path.join(packageRoot, 'cli.js')", ['node'],
    'approved-tool-dependency', 'Public Playwright Chromium install --dry-run plan; no download or browser launch', ['prepared playwright-core/cli.js']),
  localCiExecution('playwright-executable-path', 'toolchain-inputs.js', "run(node, ['-e'", ['node'],
    'repository-inline-source', 'Public Playwright chromium.executablePath query for pinned browser layout', ['prepared playwright-core public API']),
  localCiExecution('native-loader-cache', 'toolset-native.js', "run('/usr/sbin/ldconfig'", ['ldconfig'],
    'approved-platform-executable', 'Read-only ldconfig -p loader-cache discovery; never modifies the loader cache'),
  localCiExecution('native-elf-metadata', 'toolset-native.js', "run('/usr/bin/readelf'", ['readelf'],
    'approved-platform-executable', 'Parse admitted ELF program/dynamic metadata; never execute candidate binaries via ldd or a loader'),
  localCiExecution('python-fresh-dispatch', 'python-startup-policy.js', "freshPython: run(executable, ['-B', '-X'", ['python3'],
    'repository-inline-source', 'Controlled Python execution with a fresh pycache prefix and bytecode writes disabled', ['private interpreter']),
  localCiExecution('apport-absence', 'python-startup-policy.js', "assertApportAbsent: freshPython(root, executable, ['-I', '-S', '-c'", ['python3'],
    'repository-inline-source', 'PathFinder-only apport absence probe; never imports apport', ['private interpreter and stdlib']),
  localCiExecution('setuptools-origins', 'python-startup-policy.js', "admitSetuptools: freshPython(root, executable, ['-I', '-S', '-c',\n    'import json,sys;", ['python3'],
    'repository-inline-source', 'Inspect startup module origins without importing the package', ['private interpreter and stdlib']),
  localCiExecution('setuptools-members', 'python-startup-policy.js', "admitSetuptools: freshPython(root, executable, ['-I', '-S', '-c', VERIFY_INSTALLED, site, archive]", ['python3'],
    'repository-inline-source', 'Verify installed setuptools members against the pinned wheel', ['verified setuptools wheel']),
  localCiExecution('pip-wheel-execution', 'python-startup-policy.js', "bootstrapPip: freshPython(root, executable, ['-I', '-S', '-c',\n    BOOTSTRAP_PIP", ['python3'],
    'approved-tool-dependency', 'Repository inline bootstrap sets private umask and dispatches checksum-verified pip to install pinned wheels without index/dependencies/compile', ['pip 26.2.1, setuptools 84.0.0, coverage 7.16.0 and pytest-cov 7.1.0 verified wheels']),
  localCiExecution('bootstrap-wheel-members', 'python-startup-policy.js', "bootstrapPip: freshPython(root, executable, ['-I', '-S', '-c', VERIFY_INSTALLED, site, ...wheels], {", ['python3'],
    'repository-inline-source', 'Verify installed wheel members immediately after bootstrap', ['verified private Python wheels']),
  localCiExecution('capture-wheel-members', 'python-startup-policy.js', "verifyInstalledPython: freshPython(root, executable, ['-I', '-S', '-c', VERIFY_INSTALLED, site, ...wheels], options)", ['python3'],
    'repository-inline-source', 'Reverify installed wheel members during candidate capture', ['verified private Python wheels']),
  localCiExecution('coverage-platform', 'python-startup-policy.js', "assertCoveragePlatform: freshPython(root, executable, ['-I', '-S', '-c'", ['python3'],
    'repository-inline-source', 'No-site CPython version/GIL/platform probe for the pinned coverage wheel', ['private interpreter and stdlib']),
  localCiExecution('coverage-origin', 'python-startup-policy.js', "admitCoverage: freshPython(root, executable, ['-I', '-S', '-c',\n    'import sys,json;", ['python3'],
    'repository-inline-source', 'PathFinder-only coverage startup module origin verification', ['private interpreter and stdlib']),
  localCiExecution('coverage-members', 'python-startup-policy.js', "admitCoverage: freshPython(root, executable, ['-I', '-S', '-c', VERIFY_INSTALLED, site, archive]", ['python3'],
    'repository-inline-source', 'Verify installed coverage members against the pinned wheel before admitting its exact startup hook', ['verified coverage wheel']),
  localCiExecution('launcher-shell', 'toolset-prepare.js', '#!/bin/sh', ['sh'],
    'repository-inline-source', 'Interpreter for generated private Python/python3/yamllint launcher template'),
  localCiExecution('launcher-cache', 'toolset-prepare.js', '/usr/bin/mktemp -d', ['mktemp'],
    'approved-platform-executable', 'Generated launcher allocates its owned fresh Python cache'),
  localCiExecution('launcher-cleanup', 'toolset-prepare.js', '/bin/rm -rf "$cache"', ['rm'],
    'approved-platform-executable', 'Generated launcher trap removes only its allocated cache'),
  localCiExecution('launcher-snapshot-python', 'toolset-prepare.js', '${quote(privatePython)} -I -B -X "pycache_prefix=$cache" -c ${quote(SNAPSHOT_PYTHON)}', ['python3'],
    'repository-inline-source', 'Generated launcher validates private python-source.json and admits only the bound snapshot source root before running candidate code', ['private interpreter; snapshot-bound repository Python modules']),
  localCiExecution('launcher-python', 'toolset-prepare.js', '${quote(privatePython)} -I -B -X "pycache_prefix=$cache" ${name', ['python3'],
    'repository-inline-source', 'Generated launcher invokes the inspected private interpreter; optional yamllint module is a tool dependency', ['private interpreter; private installed yamllint']),
  localCiExecution('portable-receipt-git', 'portable-receipt.js', "execFileSync('git', args, {\n    cwd,\n    encoding: 'utf8',", ['git'],
    'approved-platform-executable', 'Verified Git commit/tree/parent and policy-file queries for portable local evidence receipt generation'),
  localCiExecution('portable-receipt-git-buffer', 'portable-receipt.js', "execFileSync('git', args, {\n    cwd,\n    encoding: null,", ['git'],
    'approved-platform-executable', 'Binary Git tree and blob object reads for receipt content hashing'),
  Object.freeze({
    id: 'ts00-qualification-worker-spawn',
    callsite: 'scripts/timelapse_stabilization_qualification.py',
    invocation: 'QualificationRunner.spawn_worker: subprocess.Popen(',
    executable: 'python3',
    source: 'scripts/timelapse_stabilization_qualification.py',
    classification: 'repository-module',
    target: 'Fixed TS-00 qualification worker: the current interpreter runs this repository harness with --worker; staged frame bytes are data, never executable source',
    toolDependencies: Object.freeze(['Current CPython interpreter executing the qualification harness'])
  }),
  Object.freeze({
    id: 'ts00-video-tool-version',
    callsite: 'scripts/ts00_video.py',
    invocation: 'get_tool_version: subprocess.run(',
    executable: 'ffmpeg|ffprobe',
    approvedExecutables: Object.freeze(['ffmpeg', 'ffprobe']),
    source: 'scripts/ts00_video.py',
    classification: 'approved-platform-executable',
    target: 'Fixed FFmpeg/FFprobe version probes inside the TS-00 qualification harness; trusted platform tools, never request-selected commands',
    toolDependencies: Object.freeze(['Fixed ffmpeg and ffprobe version executables'])
  }),
  Object.freeze({
    id: 'ts00-video-encode',
    callsite: 'scripts/ts00_video.py',
    invocation: 'run_ffmpeg_encode: subprocess.Popen(',
    executable: 'ffmpeg',
    source: 'scripts/ts00_video.py',
    classification: 'approved-platform-executable',
    target: 'Fixed FFmpeg encode of derived TS-00 qualification clips inside the private scratch directory; inputs are qualification artifacts, never request-selected commands',
    toolDependencies: Object.freeze(['Fixed ffmpeg encoder'])
  }),
  Object.freeze({
    id: 'ts00-video-probe',
    callsite: 'scripts/ts00_video.py',
    invocation: 'probe_video_file: subprocess.Popen(',
    executable: 'ffprobe',
    source: 'scripts/ts00_video.py',
    classification: 'approved-platform-executable',
    target: 'Read-only FFprobe stream inspection of TS-00 qualification clips; never executes candidate code or request-selected commands',
    toolDependencies: Object.freeze(['Fixed ffprobe inspector'])
  }),
  Object.freeze({
    id: 'native-flake-runner',
    callsite: 'scripts/detect-flaky-tests.js',
    invocation: 'spawnImpl(cmdInfo.cmd, cmdInfo.args,',
    executable: 'npx|python3',
    approvedExecutables: Object.freeze(['npx', 'python3']),
    source: 'scripts/detect-flaky-tests.js',
    classification: 'approved-platform-executable',
    target: 'Controlled test runner dispatch (Playwright/Jest/Vitest via npx or pytest via python3) for repeated flaky test detection'
  }),
  Object.freeze({
    id: 'mirror-sandbox-bwrap',
    callsite: 'scripts/mirror-sandbox.js',
    invocation: "spawn('/usr/bin/bwrap', args,",
    executable: 'bwrap',
    source: 'scripts/mirror-sandbox.js',
    classification: 'approved-platform-executable',
    target: 'Fixed bubblewrap sandbox unshares user/mount/pid/net namespaces for offline mirror execution; only state root is host-writable'
  }),
  Object.freeze({
    id: 'mirror-server-proxy',
    callsite: 'scripts/mirror-server.js',
    invocation: "spawn(process.execPath, [path.join(__dirname, 'mirror-proxy.js'),",
    executable: 'node',
    source: 'scripts/mirror-proxy.js',
    classification: 'repository-module',
    target: 'Fixed loopback HTTP reverse proxy forwarding requests to isolated mirror domain socket'
  }),
  Object.freeze({
    id: 'schema-import-parser-python-ast',
    callsite: 'scripts/schema-import-parser.js',
    invocation: "spawnSync('python3', ['-c', PY_AST_PARSER_SCRIPT],",
    executable: 'python3',
    source: 'scripts/schema-import-parser.js',
    classification: 'repository-inline-source',
    target: 'Fixed stdlib Python AST import parser receiving source on stdin; never executes or imports candidate code'
  }),
  Object.freeze({
    id: 'schema-version-policy-admission-parser',
    callsite: 'scripts/schema-version-policy.js',
    invocation: "spawnSync('python3', ['-c', PY_ADMISSION_SELECTOR_PARSER],",
    executable: 'python3',
    source: 'scripts/schema-version-policy.js',
    classification: 'repository-inline-source',
    target: 'Fixed stdlib Python AST admission selector parser receiving source on stdin; never executes or imports candidate code'
  })
]);

const REPOSITORY_OPERATIONAL_TARGETS = Object.freeze([
  'scripts/delivery.js',
  'scripts/delivery-rehearsal.js',
  'scripts/delivery/cli-process.js',
  'scripts/delivery/cli-worker.js',
  'scripts/delivery/deploy-image.js',
  'scripts/delivery/deploy-mounts.js',
  'scripts/delivery/deploy-mount-metadata.py',
  'scripts/delivery/deploy-readiness-docker.js',
  'scripts/delivery/release-plan.js',
  'scripts/delivery/source-operations.js',
  'scripts/delivery/source-command.js',
  'scripts/delivery/source-journal.js',
  'scripts/delivery/source-supervision-evidence.js',
  'scripts/delivery/source-native-directory-lock.js',
  'scripts/delivery/source-supervision-admission.js',
  'scripts/delivery/source-history-isolation.js',
  'scripts/delivery/source-history-bundle.js',
  'scripts/delivery/source-hook.js',
  'scripts/delivery/admin-anchor.js',
  'scripts/delivery/admin-store.js',
  'scripts/delivery/admin-store-private.js',
  'scripts/delivery/admin-acceptance-private.js',
  'scripts/delivery/hook-readiness.js',
  'scripts/delivery/checkout-prepare.js',
  'scripts/delivery/release-preview.js',
  'scripts/delivery/delivery-hook-entry.js',
  'scripts/delivery/change-impact.js',
  'scripts/local-ci/delivery-preflight.js',
  'scripts/local-ci/delivery-preflight-profile.js',
  'scripts/local-ci/admin-profile.js',
  'scripts/local-ci/doctor.js',
  'scripts/local-ci/compose-readiness.js',
  'lib/backup-engine-restic.js',
  'lib/source-lease.js',
  'lib/source-session.js',
  'scripts/media-thumbnail.py',
  'scripts/migrate-environment-events.js',
  'scripts/migrate-keeper-ai-state.js',
  'scripts/audit-sensor-operations.js',
  'scripts/detect-flaky-tests.js',
  'scripts/mirror-sandbox.js',
  'scripts/mirror-proxy.js',
  'scripts/schema-import-parser.js',
  'scripts/schema-version-policy.js',
  'scripts/local-ci/candidate-inputs.js',
  'scripts/local-ci/snapshot-runner.js',
  'scripts/local-ci/node-tests.js',
  'scripts/local-ci/toolset-prepare.js',
  'scripts/local-ci/python-startup-policy.js',
  'scripts/local-ci/toolchain-inputs.js',
  'scripts/local-ci/toolset-profile.js',
  'scripts/local-ci/toolset-native.js',
  'scripts/local-ci/portable-receipt.js',
  'scripts/local-ci/push-context-checks.js',
  'scripts/check-project-docs.js',
  'scripts/check-design-drift.js',
  'scripts/check-baseline-frozen.js',
  'scripts/timelapse_stabilization_qualification.py',
  'scripts/ts00_io.py',
  'scripts/ts00_video.py',
  'scripts/ts00_worker.py',
  '.husky/install.mjs'
]);

function pathIsInside(candidate, root, pathImpl) {
  const relative = pathImpl.relative(pathImpl.resolve(root), pathImpl.resolve(candidate));
  return relative === '' || (!relative.startsWith('..') && !pathImpl.isAbsolute(relative));
}

function assertRepositoryOwnedSource(sourcePath, {
  repositoryRoot,
  dataRoots = [],
  path: pathImpl
} = {}) {
  if (!sourcePath || !repositoryRoot || !pathImpl) {
    throw new Error('Source path, repository root, and path implementation are required.');
  }
  const resolved = pathImpl.resolve(repositoryRoot, sourcePath);
  if (!pathIsInside(resolved, repositoryRoot, pathImpl)) {
    throw new Error(`Executable source is outside the repository: ${sourcePath}`);
  }
  if (dataRoots.filter(Boolean).some(root => pathIsInside(resolved, root, pathImpl))) {
    throw new Error(`Executable source is under a data root: ${sourcePath}`);
  }
  return resolved;
}

function assertExecutionSourceInventory({
  repositoryRoot,
  dataRoots = [],
  path: pathImpl,
  inventory = EXECUTION_SOURCE_INVENTORY,
  operationalTargets = REPOSITORY_OPERATIONAL_TARGETS
}) {
  for (const item of inventory) {
    const executables = item.approvedExecutables || [item.executable];
    if (!executables.every(executable => APPROVED_PLATFORM_EXECUTABLES.has(executable))) {
      throw new Error(`Unapproved platform executable in inventory: ${item.id}`);
    }
    assertRepositoryOwnedSource(item.source, { repositoryRoot, dataRoots, path: pathImpl });
  }
  for (const source of operationalTargets) {
    assertRepositoryOwnedSource(source, { repositoryRoot, dataRoots, path: pathImpl });
  }
  return true;
}

function operationalDataPathReason(relativePath = '') {
  const normalized = String(relativePath).replaceAll('\\', '/');
  const parts = normalized.split('/').filter(Boolean);
  for (const part of parts) {
    const reason = OPERATIONAL_ROOT_REASONS.get(part.toLowerCase());
    if (reason) return reason;
    if (/^enclosure_baseline\.json\.mutation-lock(?:\.(?:stale|releasing)-.+)?$/i.test(part)) return 'baseline-mutation-lock';
  }
  const basename = parts.at(-1) || '';
  if (basename.toLowerCase() === 'pyvenv.cfg') return 'virtualenv';
  if (/\.(?:py|pyc|pyo|js|mjs|cjs|sh)$/i.test(basename)) return 'executable-source';
  return null;
}

function createSourceOwnershipDiagnostic({ fs, path: pathImpl }) {
  function auditNotesRoot(notesDir) {
    const findings = {
      executable_source: [],
      tests: [],
      virtualenvs: [],
      bytecode: [],
      tool_caches: []
    };
    const root = pathImpl.resolve(notesDir);
    if (!fs.existsSync(root)) {
      return { scope: root, exists: false, clean: true, automatic_deletion: false, findings };
    }

    function record(category, relativePath) {
      findings[category].push(relativePath);
    }

    function visit(directory) {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const absolute = pathImpl.join(directory, entry.name);
        const relative = pathImpl.relative(root, absolute).split(pathImpl.sep).join('/');
        if (entry.isSymbolicLink()) continue;
        const lower = entry.name.toLowerCase();
        const reason = OPERATIONAL_ROOT_REASONS.get(lower);
        if (reason === 'virtualenv' || lower === 'pyvenv.cfg') record('virtualenvs', relative);
        if (reason === 'bytecode-cache' || /\.(?:pyc|pyo)$/i.test(entry.name)) record('bytecode', relative);
        if (reason === 'cache' || reason === 'tool-cache') record('tool_caches', relative);
        if (reason === 'operational-tests' || /(?:^test_.*\.py$|.*\.(?:test|spec)\.[cm]?js$)/i.test(entry.name)) {
          record('tests', relative);
        }
        if (entry.isFile() && /\.(?:py|js|mjs|cjs|sh)$/i.test(entry.name)) {
          record('executable_source', relative);
        }
        if (entry.isDirectory() && (
          !reason ||
          reason === 'operational-scripts' ||
          reason === 'operational-tests'
        )) visit(absolute);
      }
    }

    visit(root);
    for (const values of Object.values(findings)) values.sort();
    return {
      scope: root,
      exists: true,
      clean: Object.values(findings).every(values => values.length === 0),
      automatic_deletion: false,
      findings
    };
  }

  return { auditNotesRoot };
}

module.exports = {
  APPROVED_PLATFORM_EXECUTABLES,
  OPERATIONAL_ROOT_REASONS,
  EXECUTION_SOURCE_INVENTORY,
  REPOSITORY_OPERATIONAL_TARGETS,
  assertRepositoryOwnedSource,
  assertExecutionSourceInventory,
  operationalDataPathReason,
  createSourceOwnershipDiagnostic
};
