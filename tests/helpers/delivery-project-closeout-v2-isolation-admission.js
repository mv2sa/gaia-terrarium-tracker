'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createRequire } = require('module');
const { sourceIdentity } = require('../../scripts/local-ci/candidate-inputs');
const supervision = require('../../scripts/local-ci/delivery-supervision');

const MARKER_ENV = 'PROJECT_CLOSEOUT_V2_OWNED_CHILD';
const ADMISSION_ENV = 'PROJECT_CLOSEOUT_V2_OWNED_ADMISSION';
const INTERNAL_MARKER = 'project-closeout-v2-owned-child-v1';
const SOURCE_RELATIVE = 'tests/delivery-project-closeout-v2-native.test.js';
const ADMISSION_FILE = 'admission.json';
const COVERAGE_DIRECTORY = 'coverage';
const CACHE_DIRECTORY = 'jest-cache';
const JEST_CONFIG_FILE = 'jest-config.json';
const ELIGIBLE_FILE = 'eligible-coverage.json';
const LOADED_FILE = 'loaded-coverage.json';
const PROCESSOR_RELATIVE = 'tests/helpers/delivery-project-closeout-v2-isolation-result-processor.js';
const MAX_ADMISSION_BYTES = 8192;
const MAX_MANIFEST_BYTES = 8 * 1024 * 1024;
const MAX_JEST_CONFIG_BYTES = 1024 * 1024;
const CAPTURED_EXEC_PATH = process.execPath;
const PHASES = Object.freeze(['childstartup', 'fixture', 'publicvalidation', 'Husky', 'transport-review', 'closing']);
const SCENARIOS = Object.freeze({
  'public-cli-hook': Object.freeze({
    fullName: 'project-closeout-v2 native public and hook composition public CLI/worker runs the real six-command snapshot, then a witnessed Git hook admits local-bare transport',
    expectedMasks: Object.freeze(['public-set-077', 'public-restore-original'])
  }),
  'owned-snapshot-mask': Object.freeze({
    fullName: 'project-closeout-v2 native public and hook composition owned v2 snapshot child runs its fixed profile under umask 022 from a 002 parent',
    expectedMasks: Object.freeze(['owned-snapshot-set-002', 'owned-snapshot-restore-parent'])
  }),
  'closeout-reconnect': Object.freeze({
    fullName: 'project-closeout-v2 native public and hook composition reconnects after both interruption cuts and authorizes one typed successor',
    expectedMasks: Object.freeze([])
  })
});

let activeAdmission = null;

const isRecord = value => Boolean(value && typeof value === 'object' && !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === null || Object.getPrototypeOf(Object.getPrototypeOf(value)) === null));
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const exactKeys = (value, names) => isRecord(value) && Object.keys(value).sort().join('\0') === [...names].sort().join('\0');

function safePath(value) {
  return typeof value === 'string' && path.isAbsolute(value) && path.normalize(value) === value && !value.includes('\0');
}

function scenarioFor(id) {
  const scenario = SCENARIOS[id];
  if (!scenario) throw new Error('Owned native scenario identity is invalid.');
  return scenario;
}

function testNamePattern(id) {
  const { fullName } = scenarioFor(id);
  return `^${fullName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`;
}

function bootIdentity(fsImpl = fs) {
  const boot = fsImpl.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  if (!/^[a-f0-9-]{36}$/.test(boot)) throw new Error('Owned child identity unavailable.');
  return boot;
}

function captureSourceIdentity(sourceRoot, { sourceIdentityImpl = sourceIdentity, fsImpl = fs } = {}) {
  const sourcePath = path.join(sourceRoot, SOURCE_RELATIVE);
  const stat = fsImpl.lstatSync(sourcePath);
  if (!stat.isFile() || stat.isSymbolicLink() || fsImpl.realpathSync(sourcePath) !== sourcePath) {
    throw new Error('Owned native source file is unsafe.');
  }
  const source = sourceIdentityImpl(sourceRoot);
  if (!Array.isArray(source.entries) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(source.candidateTree || '') ||
      !/^[a-f0-9]{64}$/.test(source.sourceDigest || '')) throw new Error('Owned candidate source identity is incomplete.');
  const sourceEntry = source.entries.find(entry => entry.path === SOURCE_RELATIVE);
  const testBytes = fsImpl.readFileSync(sourcePath);
  if (!sourceEntry || sourceEntry.sha256 !== sha256(testBytes)) throw new Error('Owned native test source differs from its candidate identity.');
  return { sourceRoot, sourcePath, testSha256: sourceEntry.sha256,
    sourceIdentity: { candidateTree: source.candidateTree, sourceDigest: source.sourceDigest }, entries: source.entries };
}

function validateSourceIdentity(value) {
  if (!exactKeys(value, ['candidateTree', 'sourceDigest']) ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value.candidateTree || '') ||
      !/^[a-f0-9]{64}$/.test(value.sourceDigest || '')) throw new Error('Owned child source identity is invalid.');
}

function validateCoverageBinding(value) {
  if (value === null) return;
  if (!exactKeys(value, ['mode', 'configSha256', 'configStringSha256', 'nodeVersion', 'execPath', 'babelEnvSha256',
    'eligibleManifestSha256', 'eligibleSourceCount', 'versions']) ||
      value.mode !== 'babel-instrumented-v1' || !/^[a-f0-9]{64}$/.test(value.configSha256 || '') ||
      !/^[a-f0-9]{64}$/.test(value.configStringSha256 || '') ||
      typeof value.nodeVersion !== 'string' || value.nodeVersion.length > 64 || !safePath(value.execPath) ||
      value.babelEnvSha256 !== null && !/^[a-f0-9]{64}$/.test(value.babelEnvSha256 || '') ||
      !/^[a-f0-9]{64}$/.test(value.eligibleManifestSha256 || '') ||
      !Number.isSafeInteger(value.eligibleSourceCount) || value.eligibleSourceCount < 1 ||
      !isRecord(value.versions) || !Object.keys(value.versions).length ||
      Object.entries(value.versions).some(([name, version]) => !/^[a-z0-9@/.-]+$/.test(name) ||
        !exactKeys(version, ['version', 'packageSha256']) || typeof version.version !== 'string' ||
        version.version.length > 64 || !/^[a-f0-9]{64}$/.test(version.packageSha256 || ''))) {
    throw new Error('Owned Babel coverage binding is invalid.');
  }
}

function validateAdmissionShape(admission, expectedScenarioId) {
  const keys = ['version', 'scenarioId', 'fullName', 'sourceRoot', 'sourcePath', 'sourceRelative',
      'testSha256', 'sourceIdentity', 'ownedRoot', 'ownedRootDev', 'ownedRootIno', 'parent', 'execPath',
    'jestBin', 'jestSha256', 'jestConfigSha256', 'babelEnvSha256', 'coverageBinding'];
  if (!exactKeys(admission, keys) || admission.version !== 1) throw new Error('Owned child admission is malformed.');
  const scenario = scenarioFor(admission.scenarioId);
  if (expectedScenarioId !== undefined && admission.scenarioId !== expectedScenarioId) {
    throw new Error('Owned child admission is foreign to this scenario.');
  }
  if (admission.fullName !== scenario.fullName || admission.sourceRelative !== SOURCE_RELATIVE ||
      !safePath(admission.sourceRoot) || !safePath(admission.sourcePath) ||
      admission.sourcePath !== path.join(admission.sourceRoot, SOURCE_RELATIVE) || !safePath(admission.ownedRoot) ||
      admission.ownedRoot === admission.sourceRoot || !Number.isSafeInteger(admission.ownedRootDev) ||
      admission.ownedRootDev < 0 || !Number.isSafeInteger(admission.ownedRootIno) || admission.ownedRootIno < 0 ||
      !/^[a-f0-9]{64}$/.test(admission.testSha256 || '') || !safePath(admission.execPath) ||
      !safePath(admission.jestBin) || !/^[a-f0-9]{64}$/.test(admission.jestSha256 || '') ||
      !/^[a-f0-9]{64}$/.test(admission.jestConfigSha256 || '') ||
      admission.babelEnvSha256 !== null && !/^[a-f0-9]{64}$/.test(admission.babelEnvSha256 || '')) {
    throw new Error('Owned child admission identity is invalid.');
  }
  validateSourceIdentity(admission.sourceIdentity);
  validateCoverageBinding(admission.coverageBinding);
  if (!exactKeys(admission.parent, ['pid', 'start', 'bootId']) || !Number.isSafeInteger(admission.parent.pid) ||
      admission.parent.pid < 2 || !/^\d+$/.test(admission.parent.start || '') ||
      !/^[a-f0-9-]{36}$/.test(admission.parent.bootId || '')) {
    throw new Error('Owned child parent identity is invalid.');
  }
  if (admission.coverageBinding && (admission.coverageBinding.execPath !== admission.execPath ||
      admission.coverageBinding.babelEnvSha256 !== admission.babelEnvSha256)) {
    throw new Error('Owned child coverage admission differs from its runtime identity.');
  }
  return admission;
}

function validateAdmissionContext(record, expectedScenarioId, context = {}) {
  validateAdmissionShape(record, expectedScenarioId);
  const expected = context || {};
  for (const [field, value] of Object.entries({ sourceRoot: expected.sourceRoot, sourcePath: expected.sourcePath,
    testSha256: expected.testSha256, ownedRoot: expected.ownedRoot, execPath: expected.execPath,
    jestBin: expected.jestBin, jestSha256: expected.jestSha256, babelEnvSha256: expected.babelEnvSha256 })) {
    if (value !== undefined && record[field] !== value) throw new Error('Owned child admission context differs.');
  }
  if (expected.parentPid !== undefined && record.parent.pid !== expected.parentPid ||
      expected.parentStart !== undefined && record.parent.start !== expected.parentStart ||
      expected.parentBootId !== undefined && record.parent.bootId !== expected.parentBootId ||
      expected.coverageMode !== undefined && Boolean(record.coverageBinding) !== expected.coverageMode) {
    throw new Error('Owned child admission parent or coverage context differs.');
  }
  return record;
}

function baseJestArguments(admission, coverageEnabled = Boolean(admission.coverageBinding)) {
  const args = ['--runInBand', '--runTestsByPath', admission.sourcePath, '--testNamePattern',
    testNamePattern(admission.scenarioId), '--silent', '--json',
    `--cacheDirectory=${path.join(admission.ownedRoot, CACHE_DIRECTORY)}`];
  if (!coverageEnabled) return [...args, '--coverage=false'];
  return [...args, '--coverage', '--coverageProvider=babel',
    '--collectCoverageFrom=[]', '--coverageThreshold={}',
    `--coverageDirectory=${path.join(admission.ownedRoot, COVERAGE_DIRECTORY)}`, '--coverageReporters=json', '--seed=42'];
}

function expectedJestArguments(record) {
  return [`--config=${path.join(record.ownedRoot, JEST_CONFIG_FILE)}`, ...baseJestArguments(record)];
}

async function createPrivateJestConfig({ scenarioId, sourceRoot, sourcePath, ownedRoot, jestBin,
  coverageEnabled, fsImpl = fs } = {}) {
  const args = baseJestArguments({ scenarioId, sourcePath, ownedRoot, coverageBinding: coverageEnabled ? {} : null }, coverageEnabled);
  const jestRequire = createRequire(jestBin);
  const parsed = await jestRequire('jest-cli').buildArgv(args);
  const { readInitialOptions, readConfig } = jestRequire('jest-config');
  const { config: initialConfig } = await readInitialOptions(undefined, { packageRootOrConfig: sourceRoot });
  const config = { ...initialConfig, rootDir: sourceRoot,
    cacheDirectory: path.join(ownedRoot, CACHE_DIRECTORY),
    coverageDirectory: path.join(ownedRoot, COVERAGE_DIRECTORY),
    testResultsProcessor: path.join(sourceRoot, PROCESSOR_RELATIVE) };
  const bytes = Buffer.from(`${JSON.stringify(config)}\n`);
  if (bytes.length > MAX_JEST_CONFIG_BYTES) throw new Error('Owned Jest config exceeded its bound.');
  const configPath = path.join(ownedRoot, JEST_CONFIG_FILE);
  writePrivateFile(configPath, bytes, 0o600, fsImpl);
  await readConfig({ ...parsed, config: configPath }, sourceRoot);
  return { configPath, configSha256: sha256(bytes) };
}

function validateChildCommand(admission, { argv = process.argv, execPath = process.execPath,
  cwd = process.cwd(), env = process.env, fsImpl = fs } = {}) {
  if (!Array.isArray(argv) || argv[1] !== admission.jestBin || execPath !== admission.execPath ||
      fsImpl.realpathSync(cwd) !== admission.sourceRoot ||
      JSON.stringify(argv.slice(2)) !== JSON.stringify(expectedJestArguments(admission)) ||
      (typeof env.BABEL_ENV === 'string' ? sha256(env.BABEL_ENV) : null) !== admission.babelEnvSha256 ||
      admission.coverageBinding && admission.coverageBinding.nodeVersion !== process.version) {
    throw new Error('Owned child Jest command differs from its admission.');
  }
  return true;
}

function validateMarkerEnvironment(env = process.env) {
  const marker = env[MARKER_ENV], file = env[ADMISSION_ENV];
  if (marker === undefined && file === undefined) return false;
  if (marker !== INTERNAL_MARKER || !safePath(file) || path.basename(file) !== ADMISSION_FILE) {
    throw new Error('Owned child marker or admission is malformed.');
  }
  return true;
}

function samePrivateFile(first, second) {
  return first.isFile() && second.isFile() && first.uid === second.uid && first.dev === second.dev &&
    first.ino === second.ino && first.nlink === 1 && second.nlink === 1 &&
    (first.mode & 0o7777) === 0o600 && (second.mode & 0o7777) === 0o600 &&
    first.size === second.size && first.mtimeMs === second.mtimeMs && first.ctimeMs === second.ctimeMs;
}

function readPrivateBytes(file, { expectedRoot, maxBytes = MAX_ADMISSION_BYTES, fsImpl = fs } = {}) {
  if (!safePath(file) || fsImpl.realpathSync(file) !== file || expectedRoot && path.dirname(file) !== expectedRoot) {
    throw new Error('Owned private file path is invalid.');
  }
  const before = fsImpl.lstatSync(file);
  if (!before.isFile() || before.isSymbolicLink() || before.uid !== process.getuid() ||
      (before.mode & 0o7777) !== 0o600 || before.nlink !== 1 || before.size > maxBytes) {
    throw new Error('Owned private file is unsafe.');
  }
  const fd = fsImpl.openSync(file, fsImpl.constants.O_RDONLY | fsImpl.constants.O_NOFOLLOW);
  try {
    if (!samePrivateFile(before, fsImpl.fstatSync(fd))) throw new Error('Owned private file changed.');
    const buffer = Buffer.alloc(before.size + 1);
    let length = 0, count;
    while ((count = fsImpl.readSync(fd, buffer, length, buffer.length - length, null)) > 0) {
      length += count;
      if (length > before.size || length > maxBytes) throw new Error('Owned private file exceeded its bound.');
    }
    const after = fsImpl.fstatSync(fd), pathAfter = fsImpl.lstatSync(file);
    if (length !== before.size || !samePrivateFile(before, after) || !samePrivateFile(before, pathAfter) ||
        fsImpl.realpathSync(file) !== file) throw new Error('Owned private file changed during read.');
    return Buffer.from(buffer.subarray(0, length));
  } finally { fsImpl.closeSync(fd); }
}

function validatePrivateOwnedRoot(root, expected, fsImpl = fs) {
  if (!safePath(root) || fsImpl.realpathSync(root) !== root) throw new Error('Owned fixture root is not canonical.');
  const stat = fsImpl.lstatSync(root);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() ||
      (stat.mode & 0o7777) !== 0o700 || expected && (stat.dev !== expected.dev || stat.ino !== expected.ino)) {
    throw new Error('Owned fixture root is unsafe.');
  }
  return stat;
}

function readPrivateJestConfig(record, fsImpl = fs) {
  const file = path.join(record.ownedRoot, JEST_CONFIG_FILE);
  const bytes = readPrivateBytes(file, { expectedRoot: record.ownedRoot, maxBytes: MAX_JEST_CONFIG_BYTES, fsImpl });
  if (sha256(bytes) !== record.jestConfigSha256) throw new Error('Owned Jest config digest differs.');
  let config;
  try { config = JSON.parse(bytes.toString('utf8')); }
  catch (_) { throw new Error('Owned Jest config is malformed.'); }
  if (!Buffer.from(`${JSON.stringify(config)}\n`).equals(bytes) || !isRecord(config) ||
      config.rootDir !== record.sourceRoot ||
      config.testResultsProcessor !== path.join(record.sourceRoot, PROCESSOR_RELATIVE) ||
      config.cacheDirectory !== path.join(record.ownedRoot, CACHE_DIRECTORY) ||
      config.coverageDirectory !== path.join(record.ownedRoot, COVERAGE_DIRECTORY)) {
    throw new Error('Owned Jest config binding differs.');
  }
  return config;
}

function readScenarioAdmission(expectedScenarioId, { env = process.env, fsImpl = fs,
  identityImpl = supervision.identity, bootIdentityImpl = () => bootIdentity(fsImpl),
  sourceIdentityImpl = sourceIdentity, testPath = path.resolve(__dirname, '../delivery-project-closeout-v2-native.test.js'),
  execPath = CAPTURED_EXEC_PATH, jestBin, argv = process.argv, cwd = process.cwd() } = {}) {
  if (!validateMarkerEnvironment(env)) return null;
  const file = env[ADMISSION_ENV], ownedRoot = path.dirname(file);
  validatePrivateOwnedRoot(ownedRoot, undefined, fsImpl);
  const bytes = readPrivateBytes(file, { expectedRoot: ownedRoot, fsImpl });
  let admission;
  try { admission = JSON.parse(bytes.toString('utf8')); }
  catch (_) { throw new Error('Owned child admission cannot be parsed.'); }
  if (!Buffer.from(`${JSON.stringify(admission)}\n`).equals(bytes)) throw new Error('Owned child admission is not canonical.');
  const sourceRoot = fsImpl.realpathSync(path.resolve(__dirname, '../..'));
  const sourcePath = fsImpl.realpathSync(testPath);
  const binary = fsImpl.realpathSync(jestBin || require.resolve('jest/bin/jest', { paths: [sourceRoot] }));
  const source = captureSourceIdentity(sourceRoot, { sourceIdentityImpl, fsImpl });
  validateAdmissionShape(admission, expectedScenarioId);
  if (admission.sourceRoot !== sourceRoot || admission.sourcePath !== sourcePath ||
      admission.testSha256 !== source.testSha256 ||
      admission.sourceIdentity.candidateTree !== source.sourceIdentity.candidateTree ||
      admission.sourceIdentity.sourceDigest !== source.sourceIdentity.sourceDigest ||
      admission.ownedRoot !== ownedRoot || admission.execPath !== execPath || admission.jestBin !== binary ||
      admission.jestSha256 !== sha256(fsImpl.readFileSync(binary)) || fsImpl.realpathSync(process.cwd()) !== sourceRoot) {
    throw new Error('Owned child admission source or root identity differs.');
  }
  readPrivateJestConfig(admission, fsImpl);
  const parent = identityImpl(admission.parent.pid);
  if (process.ppid !== admission.parent.pid || parent.start !== admission.parent.start ||
      bootIdentityImpl() !== admission.parent.bootId) throw new Error('Owned child parent incarnation differs.');
  validateChildCommand(admission, { argv, execPath, cwd, env, fsImpl });
  validatePrivateOwnedRoot(ownedRoot, { dev: admission.ownedRootDev, ino: admission.ownedRootIno }, fsImpl);
  return admission;
}

function assertOwnedFixtureParent(rootParent) {
  if (!activeAdmission || rootParent !== activeAdmission.ownedRoot) {
    throw new Error('Fixture root injection requires an admitted owned child.');
  }
  validatePrivateOwnedRoot(activeAdmission.ownedRoot,
    { dev: activeAdmission.ownedRootDev, ino: activeAdmission.ownedRootIno });
  return activeAdmission;
}

function activateAdmission(admission) {
  validateAdmissionShape(admission);
  activeAdmission = admission;
}

function clearAdmission() { activeAdmission = null; }

function makeAdmission({ scenarioId, source, root, rootIdentity, parent, execPath, jestBin,
  jestConfigSha256, coverageBinding, babelEnvSha256 }) {
  const admission = { version: 1, scenarioId, fullName: scenarioFor(scenarioId).fullName,
    sourceRoot: source.sourceRoot, sourcePath: source.sourcePath, sourceRelative: SOURCE_RELATIVE,
    testSha256: source.testSha256, sourceIdentity: source.sourceIdentity, ownedRoot: root,
    ownedRootDev: rootIdentity.dev, ownedRootIno: rootIdentity.ino, parent, execPath, jestBin,
    jestSha256: sha256(fs.readFileSync(jestBin)), jestConfigSha256, babelEnvSha256, coverageBinding };
  validateAdmissionShape(admission, scenarioId);
  return admission;
}

function writePrivateFile(file, bytes, mode = 0o600, fsImpl = fs) {
  const fd = fsImpl.openSync(file, fsImpl.constants.O_WRONLY | fsImpl.constants.O_CREAT |
    fsImpl.constants.O_EXCL | fsImpl.constants.O_NOFOLLOW, mode);
  try {
    const stat = fsImpl.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o7777) !== mode || stat.nlink !== 1) {
      throw new Error('Owned private file creation failed.');
    }
    const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    let offset = 0;
    while (offset < buffer.length) offset += fsImpl.writeSync(fd, buffer, offset, buffer.length - offset);
    fsImpl.fsyncSync(fd);
    const current = fsImpl.fstatSync(fd), byPath = fsImpl.lstatSync(file);
    if (current.dev !== stat.dev || current.ino !== stat.ino || current.nlink !== 1 ||
        byPath.dev !== stat.dev || byPath.ino !== stat.ino || byPath.nlink !== 1 || byPath.size !== buffer.length) {
      throw new Error('Owned private file changed after creation.');
    }
  } finally { fsImpl.closeSync(fd); }
}

function makeChildEnvironment(admission, control, inheritedEnv = process.env) {
  const home = path.join(admission.ownedRoot, 'home'), tmp = path.join(admission.ownedRoot, 'tmp');
  for (const directory of [home, tmp]) {
    fs.mkdirSync(directory, { mode: 0o700 });
    fs.chmodSync(directory, 0o700);
  }
  const env = { PATH: '/usr/bin:/bin', HOME: home, TMPDIR: tmp, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', CI: '1',
    [MARKER_ENV]: INTERNAL_MARKER, [ADMISSION_ENV]: path.join(admission.ownedRoot, ADMISSION_FILE),
    ...supervision.bridgeEnvironment(control) };
  if (typeof inheritedEnv.EX02_PYTHON_SNAPSHOT === 'string') env.EX02_PYTHON_SNAPSHOT = inheritedEnv.EX02_PYTHON_SNAPSHOT;
  if (typeof inheritedEnv.BABEL_ENV === 'string') env.BABEL_ENV = inheritedEnv.BABEL_ENV;
  return env;
}

function resolveJestBinary(root, fsImpl = fs) {
  const binary = fsImpl.realpathSync(require.resolve('jest/bin/jest', { paths: [root] }));
  if (binary !== path.join(root, 'node_modules/jest/bin/jest.js')) {
    throw new Error('Prepared snapshot Jest binary is not the selected project binary.');
  }
  return binary;
}

function assertOutsideSourceAndTmp(root, sourceRoot, inheritedTmp) {
  if (root === sourceRoot || root.startsWith(`${sourceRoot}${path.sep}`) || sourceRoot.startsWith(`${root}${path.sep}`)) {
    throw new Error('Owned fixture root overlaps the source checkout.');
  }
  const tmp = typeof inheritedTmp === 'string' && path.isAbsolute(inheritedTmp) ? path.resolve(inheritedTmp) : null;
  if (tmp && (root === tmp || root.startsWith(`${tmp}${path.sep}`))) throw new Error('Owned fixture root is inside inherited TMPDIR.');
  for (let current = root; ; current = path.dirname(current)) {
    if (path.basename(current) === 'node_modules') throw new Error('Owned fixture root is inside npm ancestry.');
    const stat = fs.lstatSync(current);
    if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(current) !== current ||
        (stat.mode & 0o022) && !(stat.mode & 0o1000)) throw new Error('Owned fixture root ancestry is unsafe.');
    if (current === path.dirname(current)) break;
  }
}

module.exports = {
  MARKER_ENV, ADMISSION_ENV, INTERNAL_MARKER, SOURCE_RELATIVE, ADMISSION_FILE,
  COVERAGE_DIRECTORY, CACHE_DIRECTORY, ELIGIBLE_FILE, LOADED_FILE, JEST_CONFIG_FILE, PROCESSOR_RELATIVE, MAX_MANIFEST_BYTES,
  CAPTURED_EXEC_PATH, PHASES, SCENARIOS, isRecord, sha256,
  safePath, scenarioFor, testNamePattern, bootIdentity, captureSourceIdentity, validateAdmissionShape,
  validateAdmissionContext, validateCoverageBinding, expectedJestArguments, validateChildCommand, validateMarkerEnvironment,
  readPrivateBytes, validatePrivateOwnedRoot, readScenarioAdmission, assertOwnedFixtureParent,
  activateAdmission, clearAdmission, makeAdmission, writePrivateFile, makeChildEnvironment,
  resolveJestBinary, assertOutsideSourceAndTmp, createPrivateJestConfig, readPrivateJestConfig
};
