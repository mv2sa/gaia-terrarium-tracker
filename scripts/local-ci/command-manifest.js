'use strict';

// Local-CI command manifest (Project Amora 2.0, A2-03).
//
// Single source of truth for every command the local orchestrator (scripts/local-ci.js) can run.
// scripts/check-local-ci-parity.js reads this SAME table (never a second, hand-typed list) and
// fails if it and .github/workflows/ci.yml disagree about what commands exist. Do not add a
// command here without a matching `ciText`/`ciLines` entry (or an explicit, documented
// `ciOnly`/local-only reason) — that is the whole point of the parity guard.
//
// Every row below implements the reviewed A2-03 contract in
// docs/projects/project-amora-2.md. `stage` is one of STAGE_ORDER for the seven real stages, or
// 'preflight' for a tier-2 bootstrap install that also appears as a literal `ci.yml` step.

const STAGE_ORDER = ['structure', 'lint', 'node', 'frontend', 'python', 'browser', 'visual'];

function npm(scriptName, extraArgs = []) {
  return { cmd: 'npm', args: ['run', scriptName, ...(extraArgs.length ? ['--', ...extraArgs] : [])] };
}

// Structure: cheapest, most structural checks first (design doc section 2).
const STRUCTURE_COMMANDS = [
  { id: 'check-design', stage: 'structure', run: npm('check:design'), ciText: 'npm run check:design' },
  { id: 'check-size', stage: 'structure', run: npm('check:size'), ciText: 'npm run check:size' },
  { id: 'check-deadcode', stage: 'structure', run: npm('check:deadcode'), ciText: 'npm run check:deadcode' },
  { id: 'check-baseline', stage: 'structure', run: npm('check:baseline'), ciText: 'npm run check:baseline' },
  { id: 'check-coverage-ignores', stage: 'structure', run: npm('check:coverage-ignores'), ciText: 'npm run check:coverage-ignores' },
  { id: 'check-architecture', stage: 'structure', run: npm('check:architecture'), ciText: 'npm run check:architecture' },
  { id: 'check-observation-writes', stage: 'structure', run: npm('check:observation-writes'), ciText: 'npm run check:observation-writes' },
  { id: 'check-resident-consumers', stage: 'structure', run: npm('check:resident-consumers'), ciText: 'npm run check:resident-consumers' },
  { id: 'check-complexity', stage: 'structure', run: npm('check:complexity'), ciText: 'npm run check:complexity' },
  { id: 'check-vendor-chart', stage: 'structure', run: npm('check:vendor-chart'), ciText: 'npm run check:vendor-chart' },
  { id: 'check-vendor-simplewebauthn', stage: 'structure', run: npm('check:vendor-simplewebauthn'), ciText: 'npm run check:vendor-simplewebauthn' },
  { id: 'check-vendor-sentry', stage: 'structure', run: npm('check:vendor-sentry'), ciText: 'npm run check:vendor-sentry' },
  // Full (non---staged) project-docs check — distinct from pre-commit's check:project-docs:staged.
  { id: 'check-project-docs', stage: 'structure', run: npm('check:project-docs'), ciText: 'npm run check:project-docs' },
  // Documentation context budget (issue #364): hard budgets on the always-loaded agent context set
  // plus a shrink-only ratchet on the routed reference docs. Deliberately excludes
  // docs/projects/** — those are durable archival records, and a size rule there would pressure
  // deleting decision and welfare history to pass a gate.
  { id: 'check-docs-size', stage: 'structure', run: npm('check:docs-size'), ciText: 'npm run check:docs-size' },
  // Self-referential by design: once the parity guard exists it
  // becomes a structure-stage command like any other check:* gate.
  { id: 'check-local-ci-parity', stage: 'structure', run: npm('check:local-ci-parity'), ciText: 'npm run check:local-ci-parity' },
  // Release dry-run parity (A2-12.3c): verifies the dry-run workflow and local fallback script
  // agree with the command-manifest contract and contain no forbidden patterns.
  { id: 'check-release-dry-run-parity', stage: 'structure', run: npm('check:release-dry-run-parity'), ciText: 'npm run check:release-dry-run-parity' },
  // Evergreen rename contract (EV-04): verifies active runtime, route, and test references
  // match the evergreen rename manifest before deployment/merge.
  { id: 'check-evergreen-rename', stage: 'structure', run: npm('check:evergreen-rename'), ciText: 'npm run check:evergreen-rename' },
  // A2-03 refinement: non-mutating byte-identical HTML rebuild + partial-sequence check (wraps
  // scripts/build-html.js's bundleHtml()/validatePartialSequence(), rebuilding into a scratch dir
  // rather than public/index.html itself — see scripts/check-html-drift.js).
  { id: 'check-html-drift', stage: 'structure', run: npm('check:html-drift'), ciText: 'npm run check:html-drift' },
  // Historical schema window and user_version policy guard (Chronos CH-00).
  { id: 'check-schema-versions', stage: 'structure', run: npm('check:schema-versions'), ciText: 'npm run check:schema-versions' },
  // Test hygiene hazard guard (Gandalf GD-03): detects fixed sleeps, unasserted conditional branches,
  // and browser-skip masking in test files.
  { id: 'check-test-hygiene', stage: 'structure', run: npm('check:test-hygiene'), ciText: 'npm run check:test-hygiene' }
];

const LINT_COMMANDS = [
  { id: 'lint-css', stage: 'lint', run: npm('lint:css'), ciText: 'npm run lint:css' },
  { id: 'lint-js', stage: 'lint', run: npm('lint:js'), ciText: 'npm run lint:js' },
  { id: 'lint-html', stage: 'lint', run: npm('lint:html'), ciText: 'npm run lint:html' },
  { id: 'lint-yaml', stage: 'lint', run: npm('lint:yaml'), ciText: 'npm run lint:yaml' },
  { id: 'lint-md', stage: 'lint', run: npm('lint:md'), ciText: 'npm run lint:md' },
  { id: 'lint-sh', stage: 'lint', run: npm('lint:sh'), ciText: 'npm run lint:sh' },
  { id: 'lint-docker', stage: 'lint', run: npm('lint:docker'), ciText: 'npm run lint:docker' },
  // Replaces ci.yml's formerly-bare `ruff check .` (python-tests job) so both sides share one name.
  { id: 'lint-py', stage: 'lint', run: npm('lint:py'), ciText: 'npm run lint:py' }
];

const NODE_COMMANDS = [
  // One full Jest corpus, with strict runtime and expanded aggregate coverage in one wrapper.
  // Focused wiring/vision/backup/Arcadia package scripts remain available for diagnosis.
  { id: 'test', stage: 'node', run: npm('test'), ciText: 'npm test' },
  // A real-process timing profile runs serially after coverage, not inside the parallel Jest corpus.
  // It proves receipt delivery and meaningful acquisition checkpoints while generation is active.
  { id: 'test-reports-liveness', stage: 'node', run: npm('test:reports:liveness'), ciText: 'npm run test:reports:liveness', blocking: true }
];

const FRONTEND_COMMANDS = [
  { id: 'build-frontend', stage: 'frontend', run: npm('build:frontend'), ciText: 'npm run build:frontend' },
  { id: 'check-bundle', stage: 'frontend', run: npm('check:bundle'), ciText: 'npm run check:bundle' },
  { id: 'test-coverage-frontend', stage: 'frontend', run: npm('test:coverage:frontend'), ciText: 'npm run test:coverage:frontend' }
];

// All three python commands run with an injected PYTHONPATH=. (task-mandated defensive
// convention, applied uniformly even on the one ci.yml row that does not itself set it); the two
// that actually import sensors.* additionally get TERRARIUM_SENSORS_DIR — see
// scripts/local-ci/scratch-env.js. Order mirrors ci.yml's python-tests job exactly: import smoke
// check, then sensors pytest, then vision pytest.
const PYTHON_COMMANDS = [
  {
    id: 'vision-import-check',
    stage: 'python',
    // ci.yml formerly ran this as a bare `python3 -c`
    // smoke check with no equivalent npm script before A2-03. Both ci.yml and this manifest now
    // call the same `vision:import-check` script name rather than each encoding the raw command.
    run: npm('vision:import-check'),
    ciText: 'npm run vision:import-check',
    needsPythonPath: true
  },
  {
    id: 'test-coverage-python',
    stage: 'python',
    // package.json already had `test:coverage:python` before A2-03; this design adapts to that
    // existing name (rather than inventing a new `test:coverage:sensors` script) and adds the `-q`
    // flag ci.yml's row already used, so both sides run byte-identical text.
    run: npm('test:coverage:python'),
    ciText: 'npm run test:coverage:python',
    needsSensorsEnv: true
  },
  {
    id: 'test-vision-pytest',
    stage: 'python',
    // Deliberately bare: vision/tests already scopes its own temp paths via --basetemp; the orchestrator
    // only needs to clean that directory before/after (see scripts/local-ci/scratch-env.js).
    run: {
      cmd: 'python3',
      args: ['-m', 'pytest', 'vision/tests', '--basetemp=.local-ci-tmp/vision-pytest', '--cov=vision', '--cov-branch', '--cov-report=term-missing', '--cov-fail-under=100']
    },
    ciText: 'python3 -m pytest vision/tests --basetemp=.local-ci-tmp/vision-pytest --cov=vision --cov-branch --cov-report=term-missing --cov-fail-under=100',
    needsPythonPath: true
  }
];

// Smoke has per-worker servers. Each subsequent journey owns a distinct server,
// fixture tree and Playwright output directory; keep its internal order serial.
// Only these reviewed journeys may overlap. Visual comparisons run separately.
const SMOKE_WORKERS = 6;
const JOURNEYS = ['arcadia', 'evergreen', 'evergreen-owner'];

function journeyOutput(id) {
  return JOURNEYS.some(name => id === `test-${name}-browser`) ? `test-results/${id}` : null;
}

const BROWSER_COMMANDS = [
  { id: 'test-smoke', stage: 'browser', run: npm('test:smoke', [`--workers=${SMOKE_WORKERS}`]), ciText: 'npm run test:smoke' },
  ...JOURNEYS.map(name => {
    const id = `test-${name}-browser`, script = `test:${name}:browser`;
    return { id, stage: 'browser', run: npm(script, ['--workers=1', `--output=${journeyOutput(id)}`]), ciText: `npm run ${script}` };
  })
];

// All visual suites block the local full gate and use one worker each with isolated servers,
// fixture roots, per-lane TMPDIR and Playwright output directories; hosted CI only checks receipts.
// Tolerances: 0.005 for style-guide surfaces, 0.02 for application surfaces (Arcadia, Evergreen, settings visual).
const VISUAL_IDS = Object.freeze(['test-visual', 'test-arcadia-visual', 'test-evergreen-visual', 'test-settings-visual']);

function visualOutput(id) {
  return VISUAL_IDS.includes(id) ? `test-results/${id}` : null;
}

const VISUAL_COMMANDS = [
  { id: 'test-visual', stage: 'visual', run: npm('test:visual', ['--workers=1', `--output=${visualOutput('test-visual')}`]), ciText: 'npm run test:visual -- --workers=1', blocking: true },
  { id: 'test-arcadia-visual', stage: 'visual', run: npm('test:arcadia:visual', ['--workers=1', `--output=${visualOutput('test-arcadia-visual')}`]), ciText: 'npm run test:arcadia:visual -- --workers=1', blocking: true },
  { id: 'test-evergreen-visual', stage: 'visual', run: npm('test:evergreen:visual', ['--workers=1', `--output=${visualOutput('test-evergreen-visual')}`]), ciText: 'npm run test:evergreen:visual -- --workers=1', blocking: true },
  { id: 'test-settings-visual', stage: 'visual', run: { cmd: 'npx', args: ['--no-install', 'playwright', 'test', '--config=playwright.settings-visual.config.js', '--workers=1', `--output=${visualOutput('test-settings-visual')}`] }, ciText: 'npx --no-install playwright test --config=playwright.settings-visual.config.js --workers=1', blocking: true }
];

// Optional local bootstrap installs (--bootstrap only); never executed by hosted receipt verification.
const PREFLIGHT_BOOTSTRAP_COMMANDS = [
  { id: 'bootstrap-npm-ci', stage: 'preflight', run: { cmd: 'npm', args: ['ci'] }, ciText: 'npm ci', ciOccurrences: 3 },
  {
    id: 'bootstrap-pip-install-python-deps',
    stage: 'preflight',
    run: { cmd: 'pip', args: ['install', '-r', 'sensors/requirements.txt', '-r', 'sensors/requirements-test.txt', '-r', 'vision/requirements.txt'] },
    ciText: 'pip install -r sensors/requirements.txt -r sensors/requirements-test.txt -r vision/requirements.txt',
    // node-tests job installs only the vision subset of the same union; running the broader
    // python-tests install once locally covers both — this second ciText only exists so the
    // parity guard recognizes the narrower ci.yml line as accounted for, not as a second spawn.
    extraCiTexts: ['pip install -r vision/requirements.txt', 'python -m pip install -r vision/requirements.txt']
  },
  {
    id: 'bootstrap-playwright-install',
    stage: 'preflight',
    run: { cmd: 'npx', args: ['playwright', 'install', '--with-deps', 'chromium'] },
    ciText: 'npx playwright install --with-deps chromium',
    ciOccurrences: 2
  }
];

// Steps that are real `ci.yml` `run:` lines but are deliberately NEVER run by the orchestrator
// (not even under --bootstrap) — lint-tool pinned installs and the hadolint release-binary
// bootstrap. Preflight only ever *verifies* these tools resolve on PATH; listing them here is what
// lets the parity guard treat their ci.yml lines as known
// rather than drift.
const CI_ONLY_COMMANDS = [
  { id: 'ci-only-pip-install-ruff', stage: 'ci-only', ciText: 'pip install ruff==0.15.21' },
  { id: 'ci-only-pip-install-yamllint', stage: 'ci-only', ciText: 'pip install yamllint==1.38.0' },
  {
    id: 'ci-only-hadolint-bootstrap',
    stage: 'ci-only',
    ciLines: [
      'sudo curl -fsSL -o /usr/local/bin/hadolint https://github.com/hadolint/hadolint/releases/download/v2.14.0/hadolint-Linux-x86_64',
      'sudo chmod +x /usr/local/bin/hadolint'
    ]
  }
];

const STAGE_COMMANDS = {
  structure: STRUCTURE_COMMANDS,
  lint: LINT_COMMANDS,
  node: NODE_COMMANDS,
  frontend: FRONTEND_COMMANDS,
  python: PYTHON_COMMANDS,
  browser: BROWSER_COMMANDS,
  visual: VISUAL_COMMANDS
};

// The flat, ordered list of every real-stage command, in canonical stage order. This is what the
// orchestrator iterates for `all` and what the parity guard treats as "must exist in ci.yml".
const ALL_STAGE_COMMANDS = STAGE_ORDER.flatMap(stage => STAGE_COMMANDS[stage]);

const PUBLIC_PR_FEEDBACK_COMMAND_IDS = new Set(['lint-css', 'lint-js', 'lint-html', 'lint-md']);
// check-design inspects staged changes only, staged against base in the authoritative local ci:all snapshot.
const PUBLIC_PR_FEEDBACK_COMMANDS = ALL_STAGE_COMMANDS.filter(command =>
  (command.stage === 'structure' && command.id !== 'check-design') ||
  command.stage === 'frontend' || PUBLIC_PR_FEEDBACK_COMMAND_IDS.has(command.id));

// Every command the parity guard is aware of, including preflight/ci-only rows that are not part
// of any orchestrator stage but still must be accounted for against ci.yml (design section 3 is
// exhaustive over the workflow file, not just the seven stages).
const ALL_MANIFEST_COMMANDS = [...ALL_STAGE_COMMANDS, ...PREFLIGHT_BOOTSTRAP_COMMANDS, ...CI_ONLY_COMMANDS];

// Receipt tokens bind executable policy, not just human-readable command labels.
function commandIdentity(command) {
  return JSON.stringify({ id: command.id, stage: command.stage, run: command.run,
    blocking: command.blocking !== false, needsPythonPath: command.needsPythonPath === true,
    needsSensorsEnv: command.needsSensorsEnv === true });
}

function commandsForStage(stage) {
  if (!Object.prototype.hasOwnProperty.call(STAGE_COMMANDS, stage)) {
    throw new Error(`Unknown stage: ${stage}`);
  }
  return STAGE_COMMANDS[stage];
}

function isBlocking(command) {
  return command.blocking !== false;
}

function blockingCommandsForStage(stage) {
  return commandsForStage(stage).filter(isBlocking);
}

// CI command multiset: validation runs exactly once; repeated dependency installs are explicitly
// counted because separate hosted jobs cannot share an installation. Local bootstrap runs once.
function manifestCommandLines() {
  const lines = [];
  for (const command of ALL_MANIFEST_COMMANDS) {
    if (command.ciText) lines.push(...Array(command.ciOccurrences || 1).fill(command.ciText));
    if (command.extraCiTexts) lines.push(...command.extraCiTexts);
    if (command.ciLines) lines.push(...command.ciLines);
  }
  return lines;
}

module.exports = {
  SMOKE_WORKERS,
  journeyOutput,
  visualOutput,
  STAGE_ORDER,
  STAGE_COMMANDS,
  ALL_STAGE_COMMANDS,
  PUBLIC_PR_FEEDBACK_COMMANDS,
  ALL_MANIFEST_COMMANDS,
  PREFLIGHT_BOOTSTRAP_COMMANDS,
  CI_ONLY_COMMANDS,
  commandsForStage,
  blockingCommandsForStage,
  isBlocking,
  commandIdentity,
  manifestCommandLines
};
