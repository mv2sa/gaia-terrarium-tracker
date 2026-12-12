'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { resolveGateToolset } = require('./toolchain-inputs');
const { createCandidateCaptureMetrics } = require('./capture-metrics');
const { resolveComparisonBase } = require('./initial-comparison-base');

const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const SCRATCH_POLICY_ID = 'private-per-run-v1';
// The snapshot runner applies this fixed child-local mask; it is deliberately not
// derived from the caller's umask, which is not an execution input.
const EXECUTION_POLICY_ID = 'snapshot-child-umask-022-v1';
const computeEnvironmentDigest = environment => digest(JSON.stringify({ environment,
  scratchPolicy: SCRATCH_POLICY_ID, executionPolicy: EXECUTION_POLICY_ID }));

function isDesignReviewedOnlyEnvironmentDrift(previous, candidate) {
  if (!previous || !candidate || !candidate.environment || typeof candidate.environment !== 'object' || Array.isArray(candidate.environment) ||
      typeof previous.environmentDigest !== 'string' || previous.environmentDigest === candidate.environmentDigest) return false;
  const toggled = { ...candidate.environment };
  const currentReviewed = toggled.DESIGN_REVIEWED === '1';
  delete toggled.DESIGN_REVIEWED;
  if (!currentReviewed) toggled.DESIGN_REVIEWED = '1';
  return computeEnvironmentDigest(toggled) === previous.environmentDigest;
}
function git(cwd, args, options = {}) {
  const env = { PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1' };
  const { noLazyFetch = false, ...executionOptions } = options;
  if (noLazyFetch) Object.assign(env, { GIT_NO_LAZY_FETCH: '1', GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.fsmonitor', GIT_CONFIG_VALUE_0: 'false' });
  return execFileSync('/bin/sh', ['-c', 'umask 022; exec "$@"', 'candidate-git', '/usr/bin/git',
    '-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, env, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024, ...executionOptions
  });
}

function safeRelative(name) {
  if (!name || path.isAbsolute(name) || name.split('/').some(part => part === '..' || part === '.git')) {
    throw new Error('Unsafe candidate path.');
  }
}

function gateEnvironment(input = process.env) {
  const env = { CI: '1', TZ: 'Etc/UTC', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1',
    PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1', npm_config_update_notifier: 'false',
    npm_config_audit: 'false', npm_config_fund: 'false' };
  // No live data paths, credentials, NODE_OPTIONS, PYTHONPATH, update switches or
  // inherited test bypasses. HOME is replaced by private scratch during execution.
  if (!input.PATH || input.PATH.split(path.delimiter).some(dir => !path.isAbsolute(dir))) {
    throw new Error('Gate PATH must contain only absolute directories.');
  }
  env.PATH = input.PATH;
  return env;
}

function sourceIdentity(cwd, recordSourceRead, observe = false) {
  const read = args => git(cwd, args, { noLazyFetch: observe });
  const entries = read(['ls-files', '--stage', '-z']).split('\0').filter(Boolean).map(line => {
    const match = /^(\d+) ([a-f0-9]+) (\d)\t([\s\S]+)$/.exec(line);
    if (!match || match[3] !== '0' || !['100644', '100755', '120000'].includes(match[1])) {
      throw new Error('Conflicts and submodules are not supported gate candidates.');
    }
    const [, mode, oid, , name] = match;
    safeRelative(name);
    const file = path.join(cwd, name);
    let parent = path.dirname(file);
    while (parent !== cwd) {
      if (fs.lstatSync(parent).isSymbolicLink()) throw new Error('Candidate ancestor is a symlink.');
      parent = path.dirname(parent);
    }
    const stat = fs.lstatSync(file);
    const actualMode = stat.isSymbolicLink() ? '120000' : stat.isFile() ? (stat.mode & 0o111 ? '100755' : '100644') : '';
    const bytes = stat.isSymbolicLink() ? Buffer.from(fs.readlinkSync(file)) : fs.readFileSync(file);
    try { if (typeof recordSourceRead === 'function') recordSourceRead(bytes.length); } catch (_) { /* Measurement is non-authoritative. */ }
    if (stat.isSymbolicLink()) {
      const target = path.resolve(path.dirname(file), bytes.toString());
      if (path.isAbsolute(bytes.toString()) || !target.startsWith(cwd + path.sep)) throw new Error('Candidate symlink escapes checkout.');
    }
    const blob = crypto.createHash(oid.length === 40 ? 'sha1' : 'sha256')
      .update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    if (actualMode !== mode || blob !== oid) throw Object.assign(new Error('Index and working bytes/modes differ; stage the complete candidate.'), { code: 'CANDIDATE_SOURCE_DRIFT' });
    return { path: name, mode, oid, sha256: digest(bytes) };
  });
  if (read(['diff', '--name-only', '--ita-visible-in-index']).trim()) throw Object.assign(new Error('Partial staging or intent-to-add is not allowed.'), { code: 'CANDIDATE_SOURCE_DRIFT' });
  if (read(['ls-files', '--others', '--exclude-standard', '-z'])) throw Object.assign(new Error('Untracked candidate inputs must be staged or explicitly ignored.'), { code: 'CANDIDATE_SOURCE_DRIFT' });
  const candidateTree = read(observe ? ['rev-parse', '--verify', 'HEAD^{tree}'] : ['write-tree']).trim();
  if (observe) read(['diff-index', '--cached', '--quiet', '--no-ext-diff', candidateTree, '--']);
  return { candidateTree, sourceDigest: digest(JSON.stringify(entries)), entries };
}

function captureCandidateWith({ cwd = process.cwd(), env = process.env, resolveToolset = resolveGateToolset,
  toolchain, dependencies, metricsClock, qualificationSlot } = {}, readComparisonBase, observe = false) {
  const captureMetrics = createCandidateCaptureMetrics({ clock: metricsClock });
  cwd = fs.realpathSync(cwd);
  const read = args => git(cwd, args, { noLazyFetch: observe });
  if (read(['rev-parse', '--show-toplevel']).trim() !== cwd) throw new Error('Run the gate from the checkout root.');
  let source, head, comparisonBase;
  captureMetrics.measure('sourceBefore', () => {
    source = sourceIdentity(cwd, captureMetrics.sourceReader('sourceBefore'), observe);
    captureMetrics.recordSourceSnapshot('sourceBefore', source.sourceDigest);
    head = read(['rev-parse', '--verify', 'HEAD^{commit}']).trim();
    comparisonBase = readComparisonBase({ head, candidateTree: source.candidateTree });
  });
  const tools = captureMetrics.measure('toolset', () => {
    // Compatibility for hook unit-test callbacks only. There is no CLI/env seam
    // for injected identities, and execution requires the complete toolset API.
    if (toolchain && dependencies) {
      const environment = gateEnvironment(env);
      return { toolchainDigest: toolchain(environment).digest, dependencyDigest: dependencies(), environment };
    }
    const resolveOptions = { cwd, readOnly: true };
    if (resolveToolset === resolveGateToolset && metricsClock !== undefined) resolveOptions.metricsClock = metricsClock;
    try { return resolveToolset(resolveOptions); } catch (error) {
      throw new Error(`Controlled gate toolset unavailable: ${error.message}. Prepare explicitly: node scripts/local-ci/toolset-prepare.js --node-distribution /absolute/path/to/pinned-node-archive`);
    }
  });
  let finalSource, finalHead, finalComparisonBase;
  captureMetrics.measure('sourceAfter', () => {
    finalSource = sourceIdentity(cwd, captureMetrics.sourceReader('sourceAfter'), observe);
    captureMetrics.recordSourceSnapshot('sourceAfter', finalSource.sourceDigest);
    try {
      if (read(['rev-parse', '--show-toplevel']).trim() !== cwd) {
        throw new Error('Candidate source, index, HEAD, or comparison base changed during toolset resolution.');
      }
      finalHead = read(['rev-parse', '--verify', 'HEAD^{commit}']).trim();
      finalComparisonBase = readComparisonBase({ head: finalHead, candidateTree: finalSource.candidateTree });
    } catch (error) {
      if (error.message === 'Candidate source, index, HEAD, or comparison base changed during toolset resolution.') throw error;
      throw new Error('Candidate source, index, HEAD, or comparison base changed during toolset resolution.');
    }
    if (finalSource.candidateTree !== source.candidateTree ||
        finalSource.sourceDigest !== source.sourceDigest ||
        finalHead !== head ||
        JSON.stringify(finalComparisonBase) !== JSON.stringify(comparisonBase)) {
      throw new Error('Candidate source, index, HEAD, or comparison base changed during toolset resolution.');
    }
  });
  const { dependencyDigest, toolchainDigest } = tools || {};
  const environment = tools?.environment && { ...tools.environment };
  if (environment) {
    delete environment.DESIGN_REVIEWED;
    if (env.DESIGN_REVIEWED === '1') environment.DESIGN_REVIEWED = '1';
  }
  if (typeof toolchainDigest !== 'string' || !toolchainDigest || typeof dependencyDigest !== 'string' || !dependencyDigest || !environment) {
    throw new Error('Gate toolchain and dependency identities are required.');
  }
  const policyEntries = finalSource.entries.filter(entry => /^(?:scripts\/|\.husky\/|\.github\/|package(?:-lock)?\.json$)|(?:config|rc)(?:\.|$)/.test(entry.path));
  const result = { ...finalSource, comparisonBase: finalComparisonBase.comparisonBase, policyDigest: digest(JSON.stringify(policyEntries)),
    dependencyDigest, toolchainDigest, environmentDigest: computeEnvironmentDigest(environment) };
  if (finalComparisonBase.binding) result.comparisonBaseBinding = finalComparisonBase.binding;
  const ordinary = qualificationSlot === undefined ? null : {
    environmentDigest: result.environmentDigest, fingerprint: digest(JSON.stringify(result))
  };
  if (ordinary) {
    const { slotPorts } = require('./ae05/slot-binding').readSlot(qualificationSlot);
    result.environmentDigest = digest(JSON.stringify({ ordinary: ordinary.environmentDigest, ae05: slotPorts }));
  }
  return { ...result, head: finalHead, fingerprint: digest(JSON.stringify(result)), environment,
    execution: tools?.execution, dependencyRoot: tools?.dependencyRoot, accounting: tools?.accounting,
    captureMetrics: captureMetrics.snapshot(tools), ...(ordinary ? { ordinary } : {}) };
}

function captureCandidate(options = {}) {
  const cwd = fs.realpathSync(options.cwd || process.cwd());
  return captureCandidateWith({ ...options, cwd }, identity => resolveComparisonBase({ cwd, ...identity, gitImpl: git }));
}

// For inert planning only: establish the same fingerprint on a committed, clean tree without
// `write-tree`, which can update the index/cache-tree or create objects even on an exact candidate.
function observeCommittedCandidate(options = {}) {
  const cwd = fs.realpathSync(options.cwd || process.cwd());
  const read = args => git(cwd, args, { noLazyFetch: true }).trim();
  const candidate = captureCandidateWith({ ...options, cwd },
    identity => resolveComparisonBase({ cwd, ...identity, gitImpl: (dir, args) => git(dir, args, { noLazyFetch: true }) }), true);
  // The returned commit and tree must name the same exact Git object, even across a concurrent HEAD change.
  if (read(['rev-parse', '--verify', `${candidate.head}^{tree}`]) !== candidate.candidateTree) {
    throw new Error('Committed candidate identity changed during observation.');
  }
  return candidate;
}

function captureCandidateAtAcceptedBase(options = {}, context = {}) {
  if (Object.hasOwn(options, 'toolchain') || Object.hasOwn(options, 'dependencies') ||
      !context || !/^[a-f0-9]{40}$/.test(context.acceptedBase || '') ||
      typeof context.observeSharedBase !== 'function') {
    throw new Error('Invalid accepted-base candidate context.');
  }
  const cwd = fs.realpathSync(options.cwd || process.cwd());
  return captureCandidateWith({ ...options, cwd }, () => {
    context.observeSharedBase();
    return { comparisonBase: context.acceptedBase, binding: null };
  });
}

function compareCandidate(first, second) { return Boolean(first && second && first.fingerprint === second.fingerprint); }

// Fixed labels only: never include paths, environment values, or raw fingerprint input.
function candidateDrift(first, second) {
  const fields = { candidateTree: 'source-tree', sourceDigest: 'source-bytes', policyDigest: 'gate-policy',
    dependencyDigest: 'dependencies', toolchainDigest: 'toolchain', environmentDigest: 'environment-policy', comparisonBase: 'comparison-base' };
  if (!first || !second) return ['missing-identity'];
  const changed = Object.entries(fields).filter(([key]) => first[key] !== second[key]).map(([, label]) => label);
  if (JSON.stringify(first.comparisonBaseBinding || null) !== JSON.stringify(second.comparisonBaseBinding || null)) changed.push('comparison-base-binding');
  if (!changed.length && first.fingerprint !== second.fingerprint) changed.push('aggregate-identity');
  return changed;
}

module.exports = { captureCandidate, observeCommittedCandidate, captureCandidateAtAcceptedBase, compareCandidate, candidateDrift, sourceIdentity, gateEnvironment, git, digest,
  EXECUTION_POLICY_ID, isDesignReviewedOnlyEnvironmentDrift };
