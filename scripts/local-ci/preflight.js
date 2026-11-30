'use strict';

// Preflight checks for the local-CI orchestrator (A2-03): tier 1 (verify-only, always runs) and
// tier 2 (bootstrap installs, `--bootstrap` only). See docs/projects/project-amora-2.md (A2-03).
//
// Tier 1 never installs anything — it only inspects the checkout and reports actionable
// findings, so a missing external lint tool (ruff/yamllint/shellcheck/hadolint — none of which
// come from node_modules) produces a specific "here's how to install it" message instead of a
// raw ENOENT from the child process.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { PREFLIGHT_BOOTSTRAP_COMMANDS, STAGE_ORDER } = require('./command-manifest');
const { buildCommandEnv, repoRoot } = require('./scratch-env');
const { runCommand } = require('./process-runner');
const { HEADROOM_BYTES, assessResourceReadiness, formatResourceReadiness } = require('./resource-readiness');

const NODE_MODULES_STAGES = STAGE_ORDER.filter(stage => stage !== 'python');
const HEAVY_STAGES = new Set(['node', 'frontend', 'python', 'browser', 'visual']);

const EXTERNAL_LINT_TOOLS = [
  { binary: 'ruff', installHint: 'pip install ruff==0.15.21 (version pinned by CI)' },
  { binary: 'yamllint', installHint: 'pip install yamllint==1.38.0 (version pinned by CI)' },
  { binary: 'shellcheck', installHint: 'install via your OS package manager, e.g. `apt install shellcheck`' },
  { binary: 'hadolint', installHint: 'download the pinned v2.14.0 binary from https://github.com/hadolint/hadolint/releases' }
];

// bootstrappable=true marks a finding `--bootstrap` can actually resolve (missing node_modules,
// missing Playwright browsers) — external lint tools (ruff/yamllint/shellcheck/hadolint) are
// deliberately never installed by bootstrap (see module docstring), so their findings stay false.
// describeTier1Failure() below uses this flag so error messages never claim --bootstrap installs
// something it does not.
function finding(level, stage, message, bootstrappable = false) {
  return { level, stage, message, bootstrappable };
}

function checkGitHistory({ stagesToRun, execImpl, root }) {
  if (!stagesToRun.includes('structure')) {
    return [];
  }
  try {
    const isShallow = execImpl('git rev-parse --is-shallow-repository', { cwd: root }).trim();
    if (isShallow === 'true') {
      return [
        finding(
          'warn',
          'structure',
          'This checkout is a shallow git clone; check:baseline\'s cross-branch diff may behave unexpectedly. Consider `git fetch --unshallow`.'
        )
      ];
    }
  } catch {
    return [finding('warn', 'structure', 'Could not determine whether this is a shallow git clone (git rev-parse failed).')];
  }
  return [];
}

function checkNodeModulesFreshness({ stagesToRun, existsSyncImpl, statSyncImpl, root }) {
  if (!NODE_MODULES_STAGES.some(stage => stagesToRun.includes(stage))) {
    return [];
  }
  const nodeModulesDir = path.join(root, 'node_modules');
  if (!existsSyncImpl(nodeModulesDir)) {
    return [
      finding('error', 'preflight', 'node_modules is missing. Run with --bootstrap to install dependencies (npm ci), or provide dependencies yourself first.', true)
    ];
  }
  const markerPath = path.join(nodeModulesDir, '.package-lock.json');
  const lockPath = path.join(root, 'package-lock.json');
  if (!existsSyncImpl(markerPath) || !existsSyncImpl(lockPath)) {
    return [finding('warn', 'preflight', 'node_modules is present but freshness could not be verified (missing .package-lock.json marker).')];
  }
  const markerMtime = statSyncImpl(markerPath).mtimeMs;
  const lockMtime = statSyncImpl(lockPath).mtimeMs;
  if (lockMtime > markerMtime) {
    return [
      finding(
        'warn',
        'preflight',
        'node_modules may be stale (package-lock.json is newer than node_modules/.package-lock.json). Re-run with --bootstrap if commands fail unexpectedly.'
      )
    ];
  }
  return [];
}

function checkNodePermissions({ stagesToRun, root, existsSyncImpl, statSyncImpl, umask }) {
  if (!stagesToRun.includes('node')) return [];
  const findings = [];
  if (umask !== 0o022) {
    findings.push(finding('error', 'node', 'Node fixtures require umask 022. Run (umask 022; npm run ci:node).'));
  }
  const permissionChecks = [
    {
      file: 'node_modules/husky/husky', label: 'The installed Husky bridge',
      remedy: 'Reinstall checkout dependencies with (umask 022; npm ci).', bootstrappable: true
    },
    {
      file: 'scripts/delivery/delivery-hook-entry.js', label: 'The delivery hook entry',
      remedy: 'Remove write access for group and others with chmod go-w scripts/delivery/delivery-hook-entry.js.'
    }
  ];
  for (const { file, label, remedy, bootstrappable } of permissionChecks) {
    const target = path.join(root, file);
    if (existsSyncImpl(target) && (statSyncImpl(target).mode & 0o022)) {
      findings.push(finding('error', 'node', `${label} is group- or other-writable. ${remedy}`, bootstrappable));
    }
  }
  return findings;
}

function checkExternalLintTools({ stagesToRun, spawnImpl }) {
  if (!stagesToRun.includes('lint')) {
    return [];
  }
  const findings = [];
  for (const tool of EXTERNAL_LINT_TOOLS) {
    const result = spawnImpl('which', [tool.binary], { stdio: 'ignore' });
    if (result.status !== 0) {
      findings.push(finding('error', 'lint', `${tool.binary} was not found on PATH. Install it with: ${tool.installHint}`));
    }
  }
  return findings;
}

function checkPlaywrightCache({ stagesToRun, spawnImpl, existsSyncImpl }) {
  if (!stagesToRun.some(stage => stage === 'browser' || stage === 'visual')) {
    return [];
  }
  // --no-install: tier 1 is verify-only by contract (never installs anything, module docstring
  // above) — without it, `npx` could itself silently fetch the playwright CLI package if it were
  // not already resolvable from node_modules, which is an install this "check" must never trigger.
  const dryRun = spawnImpl('npx', ['--no-install', 'playwright', 'install', '--dry-run', 'chromium'], { encoding: 'utf8' });
  if (dryRun.status !== 0 || !dryRun.stdout) {
    // npx/playwright itself failing to resolve is a node_modules problem, already reported by
    // checkNodeModulesFreshness — avoid a confusing duplicate error here.
    return [];
  }
  const installPaths = dryRun.stdout
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.toLowerCase().startsWith('install location:'))
    .map(line => line.split(':').slice(1).join(':').trim());
  if (installPaths.length === 0) {
    return [
      finding(
        'error',
        'browser/visual',
        'Playwright dry-run returned no install locations, so the Chromium cache could not be verified. ' +
          'Check the installed Playwright version/output before running browser stages.'
      )
    ];
  }
  const missing = installPaths.filter(installPath => installPath && !existsSyncImpl(installPath));
  // ANY missing install location fails this check, not just "every location is missing": a
  // partial cache (e.g. chromium present but the ffmpeg build used for video capture missing)
  // previously passed this check yet could still fail individual browser/visual tests.
  if (missing.length > 0) {
    return [
      finding(
        'error',
        'browser/visual',
        `Playwright is missing ${missing.length} of ${installPaths.length} required install location(s): ${missing.join(', ')}. ` +
          'Run with --bootstrap to install them (npx playwright install --with-deps chromium), or install them yourself.',
        true
      )
    ];
  }
  return [];
}

function defaultExecImpl(command, options) {
  const { execSync } = require('child_process');
  return execSync(command, { encoding: 'utf8', ...options });
}

function runTier1Checks(
  stagesToRun,
  { execImpl = defaultExecImpl, spawnImpl = spawnSync, existsSyncImpl = fs.existsSync, statSyncImpl = fs.statSync,
    root = repoRoot(), resourceTarget = root, resourceObservers = {}, umask = process.umask() } = {}
) {
  let resourceReadiness = null;
  const findings = [
    ...checkGitHistory({ stagesToRun, execImpl, root }),
    ...checkNodeModulesFreshness({ stagesToRun, existsSyncImpl, statSyncImpl, root }),
    ...checkNodePermissions({ stagesToRun, root, existsSyncImpl, statSyncImpl, umask }),
    ...checkExternalLintTools({ stagesToRun, spawnImpl }),
    ...checkPlaywrightCache({ stagesToRun, spawnImpl, existsSyncImpl })
  ];
  if (stagesToRun.length > 0) {
    resourceReadiness = assessResourceReadiness({ target: resourceTarget, requiredBytes: 0, requiredInodes: 1,
      headroomBytes: HEADROOM_BYTES, observers: resourceObservers });
    const heavyRequested = stagesToRun.some(stage => HEAVY_STAGES.has(stage));
    const capacityErrors = ['insufficient', 'unavailable'].some(status =>
      resourceReadiness.disk.status === status || resourceReadiness.inodes.status === status);
    const admissionErrors = ['active', 'unknown', 'unavailable'].includes(resourceReadiness.admission.status);
    const storageError = heavyRequested && (resourceReadiness.storage.status !== 'available' ||
      resourceReadiness.storage.performanceClass !== 'solid-state');
    const state = formatResourceReadiness(resourceReadiness);
    if (heavyRequested && (capacityErrors || admissionErrors || storageError)) {
      findings.push(finding('error', 'resources', `Heavy-stage resource admission refused: ${state}; no expensive stage should start.`));
    }
    if (resourceReadiness.status === 'conditional') {
      findings.push(finding('warn', 'resources', `${state}; no quota or storage guarantee is inferred.`));
    }
  }
  const ok = !findings.some(item => item.level === 'error');
  return { ok, findings, resourceReadiness };
}

// Builds one actionable message from a failed tier-1 result that never overstates what
// `--bootstrap` can fix — it only recommends `--bootstrap` when at least one error finding is
// actually bootstrappable, and always calls out findings that require manual installation
// regardless (external lint tools), so the two are never conflated (A2-03 refinement).
function describeTier1Failure(findings) {
  const errors = findings.filter(item => item.level === 'error');
  const anyBootstrappable = errors.some(item => item.bootstrappable);
  const missingLintTools = errors.some(item => item.stage === 'lint' && !item.bootstrappable);
  const parts = ['preflight failed; see errors above.'];
  if (anyBootstrappable) {
    parts.push('Re-run with --bootstrap to install the missing dependencies it is able to install (npm ci / Playwright browsers).');
  }
  if (missingLintTools) {
    parts.push('--bootstrap does not install external lint tools (ruff/yamllint/shellcheck/hadolint); install those yourself using the hints logged above.');
  }
  return parts.join(' ');
}

function bootstrapCommandsForStages(stagesToRun) {
  const commands = [];
  if (NODE_MODULES_STAGES.some(stage => stagesToRun.includes(stage))) {
    commands.push(PREFLIGHT_BOOTSTRAP_COMMANDS.find(cmd => cmd.id === 'bootstrap-npm-ci'));
  }
  if (stagesToRun.includes('python')) {
    commands.push(PREFLIGHT_BOOTSTRAP_COMMANDS.find(cmd => cmd.id === 'bootstrap-pip-install-python-deps'));
  }
  if (stagesToRun.includes('browser') || stagesToRun.includes('visual')) {
    commands.push(PREFLIGHT_BOOTSTRAP_COMMANDS.find(cmd => cmd.id === 'bootstrap-playwright-install'));
  }
  return commands;
}

function runTier2Bootstrap(stagesToRun, { baseEnv = process.env, cwd = repoRoot(), runCommandImpl = runCommand, scratchOpts = {} } = {}) {
  const commands = bootstrapCommandsForStages(stagesToRun);
  const results = [];
  for (const command of commands) {
    const env = buildCommandEnv(command, { baseEnv, opts: scratchOpts });
    results.push({ id: command.id, ...runCommandImpl(command, { env, cwd }) });
  }
  const ok = results.every(result => result.status === 'pass');
  return { ok, results };
}

module.exports = {
  EXTERNAL_LINT_TOOLS,
  runTier1Checks,
  runTier2Bootstrap,
  bootstrapCommandsForStages,
  describeTier1Failure
};
