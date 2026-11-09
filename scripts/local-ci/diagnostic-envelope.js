'use strict';

const fs = require('fs');
const path = require('path');
const { isDeepStrictEqual } = require('util');
const { digest, sourceIdentity, EXECUTION_POLICY_ID } = require('./candidate-inputs');
const { SYSTEM_ROOTS, assertPrivateRoot } = require('./toolset-profile');
const { readPrivateRegularFile, trustedDirectory } = require('../delivery/admin-store-private');

const HASH = /^[a-f0-9]{64}$/;
const OBJECT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const MODES = new Set(['inspect', 'run', 'delivery-preflight', 'delivery-ready',
  'admin-release-reservation-v1', 'admin-project-closeout-v1', 'admin-project-closeout-v2']);
const EXECUTABLES = Object.freeze(['node', 'npm', 'npx', 'python', 'git', 'ruff', 'yamllint', 'shellcheck', 'hadolint', 'docker']);
const EXECUTION_KEYS = Object.freeze([...EXECUTABLES, 'browserRoot', 'launcherDir'].sort());
const PYTHON_BINDING_KEYS = Object.freeze(['origin', 'root', 'tree', 'version']);
const ENV_BINDINGS = Object.freeze(['EX02_PYTHON_SNAPSHOT', 'EX02_ADMIN_PROFILE_BINDING', 'EX02_PROJECT_CLOSEOUT_V2_BINDING']);
const SCRATCH_POLICY_ID = 'private-per-run-v1';
const NPM_ALIASES = Object.freeze({
  npm: '../lib/node_modules/npm/bin/npm-cli.js',
  npx: '../lib/node_modules/npm/bin/npx-cli.js'
});
const REFUSALS = new WeakSet();

function refusal(code) {
  const error = new Error(code);
  error.name = 'DiagnosticEnvelopeRefusal';
  error.code = code;
  error.stack = `${error.name}: ${code}`;
  REFUSALS.add(error);
  return error;
}

function reject(code) { throw refusal(code); }
function isRefusal(error) {
  return error !== null && (typeof error === 'object' || typeof error === 'function') && REFUSALS.has(error);
}
function plainRecord(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null));
}
function exactKeys(value, expected) {
  return plainRecord(value) && Object.keys(value).sort().join('\0') === [...expected].sort().join('\0');
}
function inside(parent, child) { return child === parent || child.startsWith(parent + path.sep); }

function sameFileState(first, second) {
  return ['dev', 'ino', 'uid', 'gid', 'mode', 'nlink', 'size', 'mtimeMs', 'ctimeMs']
    .every(key => first[key] === second[key]);
}

function environmentValue(env, key) {
  if (!env || typeof env !== 'object' || Array.isArray(env)) reject('DIAGNOSTIC_ENVELOPE_CALLER_ENV_INVALID');
  let descriptor;
  try { descriptor = Object.getOwnPropertyDescriptor(env, key); }
  catch (_) { reject('DIAGNOSTIC_ENVELOPE_CALLER_ENV_INVALID'); }
  if (!descriptor) return undefined;
  if (!Object.hasOwn(descriptor, 'value') || (descriptor.value !== undefined && typeof descriptor.value !== 'string')) {
    reject('DIAGNOSTIC_ENVELOPE_CALLER_ENV_INVALID');
  }
  return descriptor.value;
}

function verifyRoots(cwd, origin) {
  if (typeof cwd !== 'string' || typeof origin !== 'string' || cwd.length > 4096 || origin.length > 4096 ||
      !path.isAbsolute(cwd) || !path.isAbsolute(origin) ||
      path.resolve(cwd) !== cwd || path.resolve(origin) !== origin || inside(origin, cwd) || inside(cwd, origin)) {
    reject('DIAGNOSTIC_ENVELOPE_ROOTS_INVALID');
  }
  try {
    trustedDirectory(cwd, { privateMode: true });
    const originStat = trustedDirectory(origin);
    if (originStat.uid !== process.getuid()) reject('DIAGNOSTIC_ENVELOPE_ROOTS_INVALID');
  } catch (error) {
    if (isRefusal(error)) throw error;
    reject('DIAGNOSTIC_ENVELOPE_ROOTS_INVALID');
  }
}

function verifyToolDirectory(toolRoot, relative) {
  const directory = path.join(toolRoot, relative);
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(directory) !== directory ||
      stat.uid !== process.getuid() || (stat.mode & 0o022)) reject('DIAGNOSTIC_ENVELOPE_TOOL_INVALID');
  return directory;
}

function verifyRegularExecutable(file, owner) {
  const before = fs.lstatSync(file);
  if (!before.isFile() || before.isSymbolicLink() || fs.realpathSync(file) !== file ||
      ![0, owner].includes(before.uid) || !(before.mode & 0o111) || (before.mode & 0o022)) {
    reject('DIAGNOSTIC_ENVELOPE_TOOL_INVALID');
  }
  const descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const opened = fs.fstatSync(descriptor);
    if (!opened.isFile() || !sameFileState(before, opened)) reject('DIAGNOSTIC_ENVELOPE_TOOL_INVALID');
  } finally { fs.closeSync(descriptor); }
  if (!sameFileState(before, fs.lstatSync(file))) reject('DIAGNOSTIC_ENVELOPE_TOOL_INVALID');
}

function verifyNpmAlias(file, name, toolRoot, owner) {
  const before = fs.lstatSync(file);
  if (!before.isSymbolicLink() || before.uid !== owner || before.nlink !== 1) {
    reject('DIAGNOSTIC_ENVELOPE_TOOL_INVALID');
  }
  const linkText = fs.readlinkSync(file);
  if (linkText !== NPM_ALIASES[name]) reject('DIAGNOSTIC_ENVELOPE_TOOL_INVALID');
  const target = path.join(toolRoot, 'node/lib/node_modules/npm/bin', name === 'npm' ? 'npm-cli.js' : 'npx-cli.js');
  if (path.resolve(path.dirname(file), linkText) !== target || !inside(toolRoot, target) ||
      fs.realpathSync(file) !== target) reject('DIAGNOSTIC_ENVELOPE_TOOL_INVALID');

  const targetBefore = fs.lstatSync(target);
  if (!targetBefore.isFile() || targetBefore.isSymbolicLink() || fs.realpathSync(target) !== target ||
      targetBefore.uid !== owner || !(targetBefore.mode & 0o111) || (targetBefore.mode & 0o022)) {
    reject('DIAGNOSTIC_ENVELOPE_TOOL_INVALID');
  }
  const descriptor = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const opened = fs.fstatSync(descriptor);
    if (!opened.isFile() || !sameFileState(targetBefore, opened)) reject('DIAGNOSTIC_ENVELOPE_TOOL_INVALID');
  } finally { fs.closeSync(descriptor); }

  const after = fs.lstatSync(file);
  if (!sameFileState(before, after) || fs.readlinkSync(file) !== NPM_ALIASES[name] ||
      !sameFileState(targetBefore, fs.lstatSync(target)) || fs.realpathSync(file) !== target) {
    reject('DIAGNOSTIC_ENVELOPE_TOOL_INVALID');
  }
}

// Validate executionPaths structure only; qualified content identity remains the pinned candidate's concern.
function verifyExecutionLayout(execution) {
  if (typeof execution.node !== 'string' || !path.isAbsolute(execution.node) || path.resolve(execution.node) !== execution.node) {
    reject('DIAGNOSTIC_ENVELOPE_TOOL_INVALID');
  }
  const toolRoot = path.resolve(execution.node, '../../..');
  const layout = {
    node: path.join(toolRoot, 'node/bin/node'), npm: path.join(toolRoot, 'node/bin/npm'),
    npx: path.join(toolRoot, 'node/bin/npx'), python: path.join(toolRoot, 'launchers/python'),
    ruff: path.join(toolRoot, 'venv/bin/ruff'), yamllint: path.join(toolRoot, 'launchers/yamllint'),
    browserRoot: path.join(toolRoot, 'browsers'), launcherDir: path.join(toolRoot, 'launchers')
  };
  if (Object.entries(layout).some(([key, value]) => execution[key] !== value)) {
    reject('DIAGNOSTIC_ENVELOPE_TOOL_INVALID');
  }
  try {
    assertPrivateRoot(toolRoot);
    trustedDirectory(toolRoot, { privateMode: true });
    for (const relative of ['node', 'node/bin', 'node/lib', 'node/lib/node_modules',
      'node/lib/node_modules/npm', 'node/lib/node_modules/npm/bin', 'launchers', 'venv', 'venv/bin', 'browsers']) {
      verifyToolDirectory(toolRoot, relative);
    }
  } catch (error) {
    if (isRefusal(error)) throw error;
    reject('DIAGNOSTIC_ENVELOPE_TOOL_INVALID');
  }
  const owner = fs.lstatSync(toolRoot).uid;
  verifyRegularExecutable(execution.node, owner);
  verifyNpmAlias(execution.npm, 'npm', toolRoot, owner);
  verifyNpmAlias(execution.npx, 'npx', toolRoot, owner);
  for (const name of ['python', 'ruff', 'yamllint']) verifyRegularExecutable(execution[name], owner);
  for (const name of ['git', 'shellcheck', 'hadolint', 'docker']) {
    const file = execution[name];
    const explicitTool = name === 'shellcheck' || name === 'hadolint';
    const expectedLocal = path.join(toolRoot, 'tools', name);
    if (!(explicitTool && file === expectedLocal) && !SYSTEM_ROOTS.some(root => inside(root, file))) {
      reject('DIAGNOSTIC_ENVELOPE_TOOL_INVALID');
    }
    verifyRegularExecutable(file, owner);
  }
  verifyToolDirectory(toolRoot, 'browsers');
  verifyToolDirectory(toolRoot, 'launchers');
}

function verifyExecution(execution) {
  if (!exactKeys(execution, EXECUTION_KEYS)) reject('DIAGNOSTIC_ENVELOPE_TOOL_INVALID');
  try {
    for (const key of EXECUTION_KEYS) {
      const value = execution[key];
      if (typeof value !== 'string' || !value || value.length > 4096 || !path.isAbsolute(value) ||
          path.resolve(value) !== value || value.includes('\0')) reject('DIAGNOSTIC_ENVELOPE_TOOL_INVALID');
      if (key !== 'browserRoot' && value.split(path.sep).includes('node_modules')) {
        reject('DIAGNOSTIC_ENVELOPE_TOOL_INVALID');
      }
    }
    verifyExecutionLayout(execution);
  } catch (error) {
    if (isRefusal(error)) throw error;
    reject('DIAGNOSTIC_ENVELOPE_TOOL_INVALID');
  }
}

function verifyCandidate(candidate) {
  if (!plainRecord(candidate) || !OBJECT_ID.test(candidate.candidateTree || '') ||
      !OBJECT_ID.test(candidate.comparisonBase || '') || !OBJECT_ID.test(candidate.head || '') ||
      ![candidate.sourceDigest, candidate.policyDigest, candidate.dependencyDigest, candidate.toolchainDigest,
        candidate.environmentDigest, candidate.fingerprint].every(value => HASH.test(value || '')) ||
      !Array.isArray(candidate.entries) || candidate.entries.length > 100000 || !plainRecord(candidate.environment)) {
    reject('DIAGNOSTIC_ENVELOPE_CANDIDATE_INVALID');
  }
  verifyExecution(candidate.execution);

  const environment = candidate.environment;
  const keys = Object.keys(environment);
  if (keys.length > 128) reject('DIAGNOSTIC_ENVELOPE_CANDIDATE_INVALID');
  let environmentBytes = 0;
  for (const [key, value] of Object.entries(environment)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || key.startsWith('EX02_') || typeof value !== 'string' ||
        value.length > 8192 || value.includes('\0')) reject('DIAGNOSTIC_ENVELOPE_CANDIDATE_INVALID');
    environmentBytes += Buffer.byteLength(key) + Buffer.byteLength(value);
    if (environmentBytes > 65536) reject('DIAGNOSTIC_ENVELOPE_CANDIDATE_INVALID');
  }

  const capturedPath = environment.PATH;
  if (typeof capturedPath !== 'string' || !capturedPath || capturedPath.length > 8192) {
    reject('DIAGNOSTIC_ENVELOPE_PATH_INVALID');
  }
  const admitted = new Set([candidate.execution.launcherDir, '/usr/bin', '/bin',
    ...EXECUTABLES.map(name => path.dirname(candidate.execution[name]))]);
  const directories = capturedPath.split(path.delimiter);
  if (!directories.length || directories.some(directory => !directory || !path.isAbsolute(directory) ||
      path.resolve(directory) !== directory || directory.split(path.sep).includes('node_modules') || !admitted.has(directory))) {
    reject('DIAGNOSTIC_ENVELOPE_PATH_INVALID');
  }

  const expectedEnvironmentDigest = digest(JSON.stringify({ environment, scratchPolicy: SCRATCH_POLICY_ID,
    executionPolicy: EXECUTION_POLICY_ID }));
  if (expectedEnvironmentDigest !== candidate.environmentDigest) reject('DIAGNOSTIC_ENVELOPE_CANDIDATE_INVALID');
}

function verifyCurrentSource(cwd, candidate) {
  let current;
  try { current = sourceIdentity(cwd); }
  catch (_) { reject('DIAGNOSTIC_ENVELOPE_SOURCE_MISMATCH'); }
  if (current.candidateTree !== candidate.candidateTree || current.sourceDigest !== candidate.sourceDigest ||
      JSON.stringify(current.entries) !== JSON.stringify(candidate.entries)) {
    reject('DIAGNOSTIC_ENVELOPE_SOURCE_MISMATCH');
  }
  const policyEntries = current.entries.filter(entry =>
    /^(?:scripts\/|\.husky\/|\.github\/|package(?:-lock)?\.json$)|(?:config|rc)(?:\.|$)/.test(entry.path));
  if (digest(JSON.stringify(policyEntries)) !== candidate.policyDigest) reject('DIAGNOSTIC_ENVELOPE_CANDIDATE_INVALID');
  const identity = { ...current, comparisonBase: candidate.comparisonBase, policyDigest: candidate.policyDigest,
    dependencyDigest: candidate.dependencyDigest, toolchainDigest: candidate.toolchainDigest,
    environmentDigest: candidate.environmentDigest };
  if (digest(JSON.stringify(identity)) !== candidate.fingerprint) reject('DIAGNOSTIC_ENVELOPE_CANDIDATE_INVALID');
}

function verifyPythonBinding({ cwd, origin, candidate }) {
  const file = path.join(path.dirname(cwd), 'python-source.json');
  let text;
  try { text = readPrivateRegularFile(file, { maxBytes: 4096 }).text; }
  catch (error) {
    reject(error?.code === 'ENOENT' ? 'DIAGNOSTIC_ENVELOPE_PYTHON_BINDING_MISSING'
      : 'DIAGNOSTIC_ENVELOPE_PYTHON_BINDING_INVALID');
  }
  let binding;
  try { binding = JSON.parse(text); }
  catch (_) { reject('DIAGNOSTIC_ENVELOPE_PYTHON_BINDING_INVALID'); }
  if (!exactKeys(binding, PYTHON_BINDING_KEYS) || binding.version !== 1 || typeof binding.root !== 'string' ||
      typeof binding.origin !== 'string' || typeof binding.tree !== 'string') {
    reject('DIAGNOSTIC_ENVELOPE_PYTHON_BINDING_INVALID');
  }
  if (binding.root !== cwd || binding.origin !== origin || binding.tree !== candidate.candidateTree) {
    reject('DIAGNOSTIC_ENVELOPE_PYTHON_BINDING_MISMATCH');
  }
  return file;
}

function verifyProfile({ cwd, mode, candidate, env, adminBinding, adminBindingPath }) {
  const v1Modes = new Set(['admin-release-reservation-v1', 'admin-project-closeout-v1']);
  const v2Mode = mode === 'admin-project-closeout-v2';
  const adminMode = v1Modes.has(mode) || v2Mode;
  if (!adminMode) {
    if (adminBinding !== undefined || adminBindingPath !== undefined) reject('DIAGNOSTIC_ENVELOPE_PROFILE_FORBIDDEN');
    if (environmentValue(env, 'EX02_ADMIN_PROFILE_BINDING') !== undefined ||
        environmentValue(env, 'EX02_PROJECT_CLOSEOUT_V2_BINDING') !== undefined) {
      reject('DIAGNOSTIC_ENVELOPE_PROFILE_ENV_FORBIDDEN');
    }
    return 'none';
  }
  if (!adminBinding || typeof adminBinding !== 'object' || !adminBindingPath) {
    reject('DIAGNOSTIC_ENVELOPE_PROFILE_BINDING_MISSING');
  }
  const name = v2Mode ? 'project-closeout-v2-binding.json' : 'admin-profile-binding.json';
  const expectedPath = path.join(path.dirname(cwd), name);
  if (typeof adminBindingPath !== 'string' || adminBindingPath.length > 4096 || !path.isAbsolute(adminBindingPath) ||
      path.resolve(adminBindingPath) !== adminBindingPath || adminBindingPath !== expectedPath) {
    reject('DIAGNOSTIC_ENVELOPE_PROFILE_PATH_INVALID');
  }
  const expectedKey = v2Mode ? 'EX02_PROJECT_CLOSEOUT_V2_BINDING' : 'EX02_ADMIN_PROFILE_BINDING';
  const otherKey = v2Mode ? 'EX02_ADMIN_PROFILE_BINDING' : 'EX02_PROJECT_CLOSEOUT_V2_BINDING';
  const envPath = environmentValue(env, expectedKey);
  if (envPath === undefined) reject('DIAGNOSTIC_ENVELOPE_PROFILE_ENV_MISSING');
  if (envPath !== adminBindingPath || environmentValue(env, otherKey) !== undefined) {
    reject('DIAGNOSTIC_ENVELOPE_PROFILE_ENV_MISMATCH');
  }
  let recorded;
  try {
    recorded = v2Mode
      ? require('../delivery/project-closeout-profile').readProjectCloseoutBinding({
        cwd, mode, file: adminBindingPath, candidate
      })
      : require('./admin-profile').readAdminProfileBinding({
        cwd, mode, file: adminBindingPath, candidate
      });
  } catch (_) {
    reject('DIAGNOSTIC_ENVELOPE_PROFILE_BINDING_INVALID');
  }
  if (!isDeepStrictEqual(recorded, adminBinding)) reject('DIAGNOSTIC_ENVELOPE_PROFILE_BINDING_MISMATCH');
  return mode;
}

// Programmatic admission only: never construct runtime files, alter caller env, or spawn a runner.
function verifyDiagnosticExecutionEnvelope(options = {}) {
  try {
    if (!plainRecord(options)) reject('DIAGNOSTIC_ENVELOPE_INPUT_INVALID');
    const { cwd, origin, candidate, mode, adminBinding, adminBindingPath } = options;
    const env = options.env === undefined ? process.env : options.env;
    if (typeof mode !== 'string' || !MODES.has(mode)) reject('DIAGNOSTIC_ENVELOPE_MODE_INVALID');
    verifyRoots(cwd, origin);
    verifyCandidate(candidate);
    verifyCurrentSource(cwd, candidate);

    let pythonBinding = 'not-required';
    if (mode === 'inspect') {
      for (const key of ENV_BINDINGS) {
        if (environmentValue(env, key) !== undefined) reject('DIAGNOSTIC_ENVELOPE_INSPECT_BINDING_FORBIDDEN');
      }
      if (adminBinding !== undefined || adminBindingPath !== undefined) reject('DIAGNOSTIC_ENVELOPE_PROFILE_FORBIDDEN');
    } else {
      const pythonPath = verifyPythonBinding({ cwd, origin, candidate });
      const callerPythonPath = environmentValue(env, 'EX02_PYTHON_SNAPSHOT');
      if (callerPythonPath === undefined) reject('DIAGNOSTIC_ENVELOPE_PYTHON_ENV_MISSING');
      if (callerPythonPath !== pythonPath) reject('DIAGNOSTIC_ENVELOPE_PYTHON_ENV_MISMATCH');
      pythonBinding = 'verified';
    }

    const profile = verifyProfile({ cwd, mode, candidate, env, adminBinding, adminBindingPath });
    const identity = Object.freeze({ candidateTree: candidate.candidateTree, sourceDigest: candidate.sourceDigest,
      policyDigest: candidate.policyDigest, dependencyDigest: candidate.dependencyDigest,
      toolchainDigest: candidate.toolchainDigest, environmentDigest: candidate.environmentDigest,
      fingerprint: candidate.fingerprint });
    return Object.freeze({ version: 1, admitted: true, mode, identity, pythonBinding, profile,
      executionPathsValidated: true, capturedPathValidated: true, authority: false, fullRun: false, receiptPublished: false });
  } catch (error) {
    if (isRefusal(error)) throw error;
    reject('DIAGNOSTIC_ENVELOPE_INPUT_INVALID');
  }
}

module.exports = { verifyDiagnosticExecutionEnvelope };
