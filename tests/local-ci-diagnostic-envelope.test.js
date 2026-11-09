'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { captureCandidate, digest } = require('../scripts/local-ci/candidate-inputs');
const { runSnapshotProcess } = require('../scripts/local-ci/snapshot-process');
const { verifyDiagnosticExecutionEnvelope } = require('../scripts/local-ci/diagnostic-envelope');
const { executionPaths } = require('../scripts/local-ci/toolset-profile');
const { buildAdminProfileBinding } = require('../scripts/local-ci/admin-profile');
const { buildProjectCloseoutBinding } = require('../scripts/delivery/project-closeout-profile');
const { canonicalJsonString } = require('../scripts/delivery/project-closeout-store');

const REPO = path.resolve(__dirname, '..');
const SNAPSHOT_RUNNER = path.join(REPO, 'scripts/local-ci/snapshot-runner.js');
const EXPECTED_NPM_LINK = '../lib/node_modules/npm/bin/npm-cli.js';
const EXPECTED_NPX_LINK = '../lib/node_modules/npm/bin/npx-cli.js';
const roots = new Set();

afterEach(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  roots.clear();
});

function git(cwd, args) {
  return execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_ATTR_NOSYSTEM: '1', HOME: cwd, GIT_AUTHOR_NAME: 'Marcos Santanna',
      GIT_AUTHOR_EMAIL: '2573094+mv2sa@users.noreply.github.com', GIT_COMMITTER_NAME: 'Marcos Santanna',
      GIT_COMMITTER_EMAIL: '2573094+mv2sa@users.noreply.github.com' },
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
}

function shellQuote(value) { return `'${value.replace(/'/g, "'\\''")}'`; }

function createToolset(parent, capturedPath) {
  const toolRoot = path.join(parent, 'toolset');
  fs.mkdirSync(toolRoot, { mode: 0o700 });
  const directories = ['node/bin', 'node/lib/node_modules/npm/bin', 'launchers', 'venv/bin', 'browsers'];
  for (const relative of directories) fs.mkdirSync(path.join(toolRoot, relative), { recursive: true, mode: 0o755 });
  const realNode = fs.realpathSync(process.execPath);
  const system = { git: fs.realpathSync('/usr/bin/git'), shellcheck: fs.realpathSync('/usr/bin/true'),
    hadolint: fs.realpathSync('/usr/bin/true'), docker: fs.realpathSync('/usr/bin/true') };
  const execution = executionPaths(toolRoot, system);
  fs.writeFileSync(execution.node, `#!/bin/sh\nexec ${shellQuote(realNode)} "$@"\n`, { mode: 0o700 });
  fs.writeFileSync(path.join(toolRoot, 'node/lib/node_modules/npm/bin/npm-cli.js'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  fs.writeFileSync(path.join(toolRoot, 'node/lib/node_modules/npm/bin/npx-cli.js'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  fs.symlinkSync(EXPECTED_NPM_LINK, execution.npm);
  fs.symlinkSync(EXPECTED_NPX_LINK, execution.npx);
  for (const file of [execution.python, execution.yamllint, execution.ruff]) {
    fs.writeFileSync(file, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  }
  const defaultPath = [execution.launcherDir, path.dirname(execution.node), path.dirname(execution.ruff), '/usr/bin', '/bin']
    .join(path.delimiter);
  return { execution, environment: { PATH: capturedPath || defaultPath }, npmPath: execution.npm, toolRoot };
}

function createFixture({ capturedPath } = {}) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'local-ci-diagnostic-envelope-'));
  roots.add(parent);
  fs.chmodSync(parent, 0o700);
  const cwd = path.join(parent, 'snapshot'), origin = path.join(parent, 'origin');
  for (const directory of [cwd, origin]) fs.mkdirSync(directory, { mode: 0o700 });
  const localCi = path.join(cwd, 'scripts/local-ci');
  fs.mkdirSync(localCi, { recursive: true, mode: 0o700 });
  const sourceFile = path.join(cwd, 'scripts/local-ci/fixture.js');
  const profileMarker = path.join(parent, 'profile-started');
  const bindingPath = path.join(parent, 'python-source.json');
  fs.copyFileSync(SNAPSHOT_RUNNER, path.join(localCi, 'snapshot-runner.js'));
  fs.writeFileSync(path.join(localCi, 'command-manifest.js'), `'use strict';
module.exports = { STAGE_ORDER: ['node'], ALL_STAGE_COMMANDS: [{ id: 'tiny-full-gate' }],
  commandIdentity: command => command.id };
`);
  fs.writeFileSync(path.join(localCi, 'delivery-preflight-profile.js'), `'use strict';
const fs = require('fs');
const path = require('path');
exports.executeDeliveryPreflight = async ({ cwd, baseEnv }) => {
  const expected = path.join(path.dirname(cwd), 'python-source.json');
  fs.writeFileSync(${JSON.stringify(profileMarker)}, baseEnv.EX02_PYTHON_SNAPSHOT === expected ? 'verified' : 'mismatch',
    { flag: 'wx', mode: 0o600 });
  return { commands: ['tiny-diagnostic'] };
};
`);
  fs.writeFileSync(sourceFile, 'module.exports = 1;\n');

  git(cwd, ['init', '-q', '-b', 'master']);
  git(cwd, ['add', '--all']);
  git(cwd, ['commit', '-qm', 'fixture']);
  const head = git(cwd, ['rev-parse', 'HEAD']);
  git(cwd, ['update-ref', 'refs/remotes/origin/master', head]);

  const { execution, environment, npmPath, toolRoot } = createToolset(parent, capturedPath);
  const candidate = captureCandidate({ cwd, env: { PATH: '/usr/bin:/bin' }, resolveToolset: () => ({
    toolchainDigest: digest('fixed fixture toolchain'), dependencyDigest: digest('fixed fixture dependencies'),
    execution, environment
  }) });
  fs.writeFileSync(bindingPath, JSON.stringify({ version: 1, root: cwd, origin, tree: candidate.candidateTree }),
    { flag: 'wx', mode: 0o600 });
  return { parent, cwd, origin, candidate, bindingPath, profileMarker, sourceFile, npmPath, toolRoot,
    runtimeDir: path.join(parent, 'runtime') };
}

function optionsFor(fixture, mode = 'delivery-preflight', overrides = {}) {
  return { cwd: fixture.cwd, origin: fixture.origin, candidate: fixture.candidate, mode,
    env: { EX02_PYTHON_SNAPSHOT: fixture.bindingPath }, ...overrides };
}

async function preflightThenRun(options, entrypoint) {
  const observation = verifyDiagnosticExecutionEnvelope(options);
  return { observation, result: await entrypoint(observation) };
}

function snapshotAction(fixture, mode = 'delivery-preflight', extra = {}) {
  return () => runSnapshotProcess({ cwd: fixture.cwd, origin: fixture.origin, candidate: fixture.candidate,
    signal: new AbortController().signal, mode, ...extra });
}

function writePythonBinding(fixture, binding) {
  fs.writeFileSync(fixture.bindingPath, JSON.stringify(binding), { mode: 0o600 });
}

async function expectRefusal(promise, code) {
  await expect(promise).rejects.toMatchObject({ name: 'DiagnosticEnvelopeRefusal', code, message: code });
}

test('valid controlled preflight admits the pinned source before the real snapshot boundary injects its binding', async () => {
  const fixture = createFixture();
  const { observation, result } = await preflightThenRun(optionsFor(fixture), snapshotAction(fixture));

  expect(observation).toMatchObject({ version: 1, admitted: true, mode: 'delivery-preflight', pythonBinding: 'verified',
    profile: 'none', executionPathsValidated: true, capturedPathValidated: true,
    authority: false, fullRun: false, receiptPublished: false,
    identity: { candidateTree: fixture.candidate.candidateTree, sourceDigest: fixture.candidate.sourceDigest,
      toolchainDigest: fixture.candidate.toolchainDigest, dependencyDigest: fixture.candidate.dependencyDigest,
      environmentDigest: fixture.candidate.environmentDigest, fingerprint: fixture.candidate.fingerprint } });
  expect(Object.keys(observation).sort()).toEqual(['admitted', 'authority', 'capturedPathValidated', 'executionPathsValidated',
    'fullRun', 'identity', 'mode', 'profile', 'pythonBinding', 'receiptPublished', 'version'].sort());
  expect(JSON.stringify(observation)).not.toContain(fixture.cwd);
  expect(JSON.stringify(observation)).not.toContain(fixture.origin);
  expect(result).toEqual({ commands: ['tiny-diagnostic'] });
  expect(fs.readFileSync(fixture.profileMarker, 'utf8')).toBe('verified');
});

const pythonRefusals = [
  ['missing sibling Python binding', 'DIAGNOSTIC_ENVELOPE_PYTHON_BINDING_MISSING', fixture => fs.unlinkSync(fixture.bindingPath)],
  ['malformed Python binding', 'DIAGNOSTIC_ENVELOPE_PYTHON_BINDING_INVALID', fixture => fs.writeFileSync(fixture.bindingPath, '{bad', { mode: 0o600 })],
  ['wrong Python binding root', 'DIAGNOSTIC_ENVELOPE_PYTHON_BINDING_MISMATCH', fixture => writePythonBinding(fixture,
    { version: 1, root: fixture.origin, origin: fixture.origin, tree: fixture.candidate.candidateTree })],
  ['wrong Python binding origin', 'DIAGNOSTIC_ENVELOPE_PYTHON_BINDING_MISMATCH', fixture => writePythonBinding(fixture,
    { version: 1, root: fixture.cwd, origin: fixture.cwd, tree: fixture.candidate.candidateTree })],
  ['wrong Python binding tree', 'DIAGNOSTIC_ENVELOPE_PYTHON_BINDING_MISMATCH', fixture => writePythonBinding(fixture,
    { version: 1, root: fixture.cwd, origin: fixture.origin, tree: 'f'.repeat(40) })],
  ['unsupported Python binding version', 'DIAGNOSTIC_ENVELOPE_PYTHON_BINDING_INVALID', fixture => writePythonBinding(fixture,
    { version: 2, root: fixture.cwd, origin: fixture.origin, tree: fixture.candidate.candidateTree })],
  ['missing coordinator-owned caller binding', 'DIAGNOSTIC_ENVELOPE_PYTHON_ENV_MISSING', (_fixture, options) => { options.env = {}; }],
  ['attacker-selected caller binding path', 'DIAGNOSTIC_ENVELOPE_PYTHON_ENV_MISMATCH', (fixture, options) => {
    options.env.EX02_PYTHON_SNAPSHOT = path.join(fixture.parent, 'attacker-python-source.json');
  }],
  ['source bytes changed after candidate capture', 'DIAGNOSTIC_ENVELOPE_SOURCE_MISMATCH', fixture => {
    fs.writeFileSync(fixture.sourceFile, 'module.exports = 2;\n');
  }]
];

test.each(pythonRefusals)('%s refuses before snapshot runtime creation or child execution', async (_label, code, mutate) => {
  const fixture = createFixture();
  const options = optionsFor(fixture);
  mutate(fixture, options);
  const entrypoint = jest.fn(snapshotAction(fixture));

  await expectRefusal(preflightThenRun(options, entrypoint), code);
  expect(entrypoint).not.toHaveBeenCalled();
  expect(fs.existsSync(fixture.profileMarker)).toBe(false);
  expect(fs.existsSync(fixture.runtimeDir)).toBe(false);
});

test.each([
  ['malformed tool digest', candidate => ({ ...candidate, toolchainDigest: 'not-a-digest' }), 'DIAGNOSTIC_ENVELOPE_CANDIDATE_INVALID'],
  ['mismatched qualified tool digest', candidate => ({ ...candidate, toolchainDigest: 'a'.repeat(64) }), 'DIAGNOSTIC_ENVELOPE_CANDIDATE_INVALID'],
  ['malformed dependency digest', candidate => ({ ...candidate, dependencyDigest: 'not-a-digest' }), 'DIAGNOSTIC_ENVELOPE_CANDIDATE_INVALID'],
  ['mismatched environment digest', candidate => ({ ...candidate, environmentDigest: 'e'.repeat(64) }), 'DIAGNOSTIC_ENVELOPE_CANDIDATE_INVALID'],
  ['relative qualified executable', candidate => ({ ...candidate, execution: { ...candidate.execution, node: 'relative/node' } }), 'DIAGNOSTIC_ENVELOPE_TOOL_INVALID'],
  ['missing qualified executable', candidate => ({ ...candidate, execution: { ...candidate.execution, node: '/not/a/qualified/node' } }), 'DIAGNOSTIC_ENVELOPE_TOOL_INVALID'],
  ['uncaptured PATH directory', candidate => candidate, 'DIAGNOSTIC_ENVELOPE_PATH_INVALID']
])('%s is a fixed preflight refusal with no runner artifacts', async (label, alterCandidate, code) => {
  const fixture = createFixture({ capturedPath: label === 'uncaptured PATH directory' ? '/tmp/unadmitted:/usr/bin:/bin' : undefined });
  const options = optionsFor(fixture);
  options.candidate = alterCandidate(fixture.candidate);
  const entrypoint = jest.fn(snapshotAction(fixture));

  await expectRefusal(preflightThenRun(options, entrypoint), code);
  expect(entrypoint).not.toHaveBeenCalled();
  expect(fs.existsSync(fixture.profileMarker)).toBe(false);
  expect(fs.existsSync(fixture.runtimeDir)).toBe(false);
});

test('only executionPaths npm/npx symlinks with the exact relative targets are admitted', async () => {
  const fixture = createFixture();
  const npmTarget = path.join(fixture.toolRoot, 'node/lib/node_modules/npm/bin/npm-cli.js');
  const npxTarget = path.join(fixture.toolRoot, 'node/lib/node_modules/npm/bin/npx-cli.js');
  expect(fs.lstatSync(fixture.npmPath).isSymbolicLink()).toBe(true);
  expect(fs.readlinkSync(fixture.npmPath)).toBe(EXPECTED_NPM_LINK);
  expect(fs.realpathSync(fixture.npmPath)).toBe(npmTarget);
  expect(fs.readlinkSync(path.join(path.dirname(fixture.npmPath), 'npx'))).toBe(EXPECTED_NPX_LINK);
  expect(fs.realpathSync(path.join(path.dirname(fixture.npmPath), 'npx'))).toBe(npxTarget);

  const restoredTime = new Date('2026-01-01T00:00:00.000Z');
  fs.lutimesSync(fixture.npmPath, restoredTime, restoredTime);
  const before = fs.lstatSync(fixture.npmPath);
  fs.unlinkSync(fixture.npmPath);
  fs.symlinkSync(EXPECTED_NPX_LINK, fixture.npmPath);
  fs.lutimesSync(fixture.npmPath, before.atime, before.mtime);
  const mutated = fs.lstatSync(fixture.npmPath);
  expect(mutated.size).toBe(before.size);
  expect(mutated.mtimeMs).toBe(before.mtimeMs);
  expect(fs.readlinkSync(fixture.npmPath)).toBe(EXPECTED_NPX_LINK);

  const entrypoint = jest.fn(snapshotAction(fixture));
  await expectRefusal(preflightThenRun(optionsFor(fixture), entrypoint), 'DIAGNOSTIC_ENVELOPE_TOOL_INVALID');
  expect(entrypoint).not.toHaveBeenCalled();
  expect(fs.existsSync(fixture.runtimeDir)).toBe(false);
  expect(fs.existsSync(fixture.profileMarker)).toBe(false);
});

test.each([
  ['same roots', fixture => ({ cwd: fixture.cwd, origin: fixture.cwd })],
  ['nested roots', fixture => ({ cwd: fixture.cwd, origin: fixture.parent })],
  ['noncanonical root spelling', fixture => ({ cwd: `${fixture.cwd}${path.sep}`, origin: fixture.origin })],
  ['aliased origin root', fixture => {
    const alias = path.join(fixture.parent, 'origin-alias');
    fs.symlinkSync(fixture.origin, alias, 'dir');
    return { cwd: fixture.cwd, origin: alias };
  }],
  ['nonprivate snapshot root', fixture => {
    fs.chmodSync(fixture.cwd, 0o755);
    return { cwd: fixture.cwd, origin: fixture.origin };
  }]
])('%s roots refuse before running the native boundary', async (_label, rootsFor) => {
  const fixture = createFixture();
  const options = optionsFor(fixture, 'delivery-preflight', rootsFor(fixture));
  const entrypoint = jest.fn(snapshotAction(fixture));

  await expectRefusal(preflightThenRun(options, entrypoint), 'DIAGNOSTIC_ENVELOPE_ROOTS_INVALID');
  expect(entrypoint).not.toHaveBeenCalled();
  expect(fs.existsSync(fixture.runtimeDir)).toBe(false);
  expect(fs.existsSync(fixture.profileMarker)).toBe(false);
});

test('candidate fingerprint tampering and invalid modes refuse with exact fixed codes', async () => {
  const fixture = createFixture();
  const badIdentity = optionsFor(fixture);
  badIdentity.candidate = { ...fixture.candidate, fingerprint: 'f'.repeat(64) };
  const identityAction = jest.fn(snapshotAction(fixture));
  await expectRefusal(preflightThenRun(badIdentity, identityAction), 'DIAGNOSTIC_ENVELOPE_CANDIDATE_INVALID');
  expect(identityAction).not.toHaveBeenCalled();

  const badMode = optionsFor(fixture, 'not-a-snapshot-mode');
  const modeAction = jest.fn(snapshotAction(fixture, 'not-a-snapshot-mode'));
  await expectRefusal(preflightThenRun(badMode, modeAction), 'DIAGNOSTIC_ENVELOPE_MODE_INVALID');
  expect(modeAction).not.toHaveBeenCalled();
  expect(fs.existsSync(fixture.runtimeDir)).toBe(false);
});

test('an accessor cannot spoof a branded refusal and leak its private exception payload', () => {
  const primary = Object.assign(new Error('PRIVATE_ENVELOPE_SENTINEL'), { name: 'DiagnosticEnvelopeRefusal' });
  const options = { get mode() { throw primary; } };
  let failure;
  try { verifyDiagnosticExecutionEnvelope(options); } catch (error) { failure = error; }
  expect(failure).not.toBe(primary);
  expect(failure).toMatchObject({ name: 'DiagnosticEnvelopeRefusal', code: 'DIAGNOSTIC_ENVELOPE_INPUT_INVALID',
    message: 'DIAGNOSTIC_ENVELOPE_INPUT_INVALID' });
  expect(failure.stack).not.toContain('PRIVATE_ENVELOPE_SENTINEL');
});

test('inspect admits absent Python binding without discovering malformed administrative files', async () => {
  const fixture = createFixture();
  fs.unlinkSync(fixture.bindingPath);
  fs.writeFileSync(path.join(fixture.parent, 'admin-profile-binding.json'), '{not-a-profile', { mode: 0o600 });
  const { observation, result } = await preflightThenRun(optionsFor(fixture, 'inspect', { env: {} }),
    snapshotAction(fixture, 'inspect'));

  expect(observation).toMatchObject({ mode: 'inspect', pythonBinding: 'not-required', profile: 'none',
    authority: false, fullRun: false, receiptPublished: false });
  expect(result).toEqual({ commands: ['tiny-full-gate'] });
  expect(fs.existsSync(fixture.profileMarker)).toBe(false);
});

test('inspect refuses inherited coordinator binding values without looking up source or profile files', async () => {
  const fixture = createFixture();
  fs.unlinkSync(fixture.bindingPath);
  const options = optionsFor(fixture, 'inspect', { env: { EX02_PYTHON_SNAPSHOT: fixture.bindingPath } });
  const entrypoint = jest.fn(snapshotAction(fixture, 'inspect'));

  await expectRefusal(preflightThenRun(options, entrypoint), 'DIAGNOSTIC_ENVELOPE_INSPECT_BINDING_FORBIDDEN');
  expect(entrypoint).not.toHaveBeenCalled();
  expect(fs.existsSync(fixture.runtimeDir)).toBe(false);
  expect(fs.existsSync(fixture.profileMarker)).toBe(false);
});

function makeAdminBinding(fixture, mode = 'admin-release-reservation-v1') {
  const acceptanceClass = mode === 'admin-release-reservation-v1' ? 'release-reservation-v1' : 'project-closeout-v1';
  const binding = buildAdminProfileBinding({ acceptanceClass, anchorId: 'a'.repeat(64),
    validationRunId: '11111111-1111-4111-8111-111111111111', rootReceiptSha256: 'b'.repeat(64),
    boot: '22222222-2222-4222-8222-222222222222', startedAt: 1, candidate: fixture.candidate });
  const file = path.join(fixture.parent, 'admin-profile-binding.json');
  fs.writeFileSync(file, JSON.stringify(binding), { flag: 'wx', mode: 0o600 });
  return { binding, file, env: { EX02_PYTHON_SNAPSHOT: fixture.bindingPath, EX02_ADMIN_PROFILE_BINDING: file } };
}

test.each(['admin-release-reservation-v1', 'admin-project-closeout-v1'])('%s reads and matches its exact fixed profile binding', mode => {
  const fixture = createFixture();
  const profile = makeAdminBinding(fixture, mode);
  const options = optionsFor(fixture, mode, { env: profile.env, adminBinding: profile.binding, adminBindingPath: profile.file });
  const observation = verifyDiagnosticExecutionEnvelope(options);
  expect(observation).toMatchObject({ mode, profile: mode, pythonBinding: 'verified',
    authority: false, fullRun: false, receiptPublished: false });
});

test('project-closeout v2 uses its own exact fixed reader and coordinator binding', () => {
  const fixture = createFixture();
  const checkerDigest = digest('fixture checker closure');
  const candidate = { ...fixture.candidate, checkerDigest };
  const binding = buildProjectCloseoutBinding({ validationRunId: '33333333-3333-4333-8333-333333333333',
    qualificationId: 'c'.repeat(64), repository: 'owner/repo', boot: '44444444-4444-4444-8444-444444444444',
    startedAt: 2, baseTree: candidate.comparisonBase, candidate, checkerDigest });
  const file = path.join(fixture.parent, 'project-closeout-v2-binding.json');
  fs.writeFileSync(file, canonicalJsonString(binding), { flag: 'wx', mode: 0o600 });
  const options = optionsFor(fixture, 'admin-project-closeout-v2', { candidate,
    env: { EX02_PYTHON_SNAPSHOT: fixture.bindingPath, EX02_PROJECT_CLOSEOUT_V2_BINDING: file },
    adminBinding: binding, adminBindingPath: file });

  expect(verifyDiagnosticExecutionEnvelope(options)).toMatchObject({ mode: 'admin-project-closeout-v2',
    profile: 'admin-project-closeout-v2', pythonBinding: 'verified', authority: false, fullRun: false,
    receiptPublished: false });
});

test('missing, mismatched and malformed administrative bindings refuse without execution', async () => {
  const fixture = createFixture();
  const profile = makeAdminBinding(fixture);
  const missingEnv = optionsFor(fixture, 'admin-release-reservation-v1', {
    env: { EX02_PYTHON_SNAPSHOT: fixture.bindingPath }, adminBinding: profile.binding, adminBindingPath: profile.file
  });
  const missingAction = jest.fn(snapshotAction(fixture, 'admin-release-reservation-v1', {
    adminBinding: profile.binding, adminBindingPath: profile.file
  }));
  await expectRefusal(preflightThenRun(missingEnv, missingAction), 'DIAGNOSTIC_ENVELOPE_PROFILE_ENV_MISSING');
  expect(missingAction).not.toHaveBeenCalled();

  const wrongPath = optionsFor(fixture, 'admin-release-reservation-v1', { env: profile.env,
    adminBinding: profile.binding, adminBindingPath: path.join(fixture.parent, 'other-binding.json') });
  await expectRefusal(Promise.resolve().then(() => verifyDiagnosticExecutionEnvelope(wrongPath)),
    'DIAGNOSTIC_ENVELOPE_PROFILE_PATH_INVALID');

  fs.writeFileSync(profile.file, '{bad', { mode: 0o600 });
  const malformed = optionsFor(fixture, 'admin-release-reservation-v1', { env: profile.env,
    adminBinding: profile.binding, adminBindingPath: profile.file });
  await expectRefusal(Promise.resolve().then(() => verifyDiagnosticExecutionEnvelope(malformed)),
    'DIAGNOSTIC_ENVELOPE_PROFILE_BINDING_INVALID');
  expect(fs.existsSync(fixture.runtimeDir)).toBe(false);
});

test('administrative caller path and supplied profile identity must match the verified file', async () => {
  const fixture = createFixture();
  const profile = makeAdminBinding(fixture);
  const wrongEnvironmentPath = optionsFor(fixture, 'admin-release-reservation-v1', {
    env: { ...profile.env, EX02_ADMIN_PROFILE_BINDING: path.join(fixture.parent, 'attacker-binding.json') },
    adminBinding: profile.binding, adminBindingPath: profile.file
  });
  await expectRefusal(Promise.resolve().then(() => verifyDiagnosticExecutionEnvelope(wrongEnvironmentPath)),
    'DIAGNOSTIC_ENVELOPE_PROFILE_ENV_MISMATCH');

  const wrongProfile = optionsFor(fixture, 'admin-release-reservation-v1', { env: profile.env,
    adminBinding: { ...profile.binding, acceptanceClass: 'project-closeout-v1' }, adminBindingPath: profile.file });
  await expectRefusal(Promise.resolve().then(() => verifyDiagnosticExecutionEnvelope(wrongProfile)),
    'DIAGNOSTIC_ENVELOPE_PROFILE_BINDING_MISMATCH');
  expect(fs.existsSync(fixture.runtimeDir)).toBe(false);
});

test('ordinary mode forbids administrative profiles and unverified EX02 caller paths', async () => {
  const fixture = createFixture();
  const profile = makeAdminBinding(fixture);
  const options = optionsFor(fixture, 'delivery-preflight', { env: { ...profile.env,
    EX02_PROJECT_CLOSEOUT_V2_BINDING: path.join(fixture.parent, 'attacker-binding.json') },
  adminBinding: profile.binding, adminBindingPath: profile.file });

  await expectRefusal(Promise.resolve().then(() => verifyDiagnosticExecutionEnvelope(options)),
    'DIAGNOSTIC_ENVELOPE_PROFILE_FORBIDDEN');

  const inherited = optionsFor(fixture, 'delivery-preflight', { env: { ...profile.env,
    EX02_ADMIN_PROFILE_BINDING: path.join(fixture.parent, 'attacker-binding.json') } });
  await expectRefusal(Promise.resolve().then(() => verifyDiagnosticExecutionEnvelope(inherited)),
    'DIAGNOSTIC_ENVELOPE_PROFILE_ENV_FORBIDDEN');
  expect(fs.existsSync(fixture.runtimeDir)).toBe(false);
});
