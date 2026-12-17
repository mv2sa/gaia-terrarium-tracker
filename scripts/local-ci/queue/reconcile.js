'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { git, observeCommittedCandidate, sourceIdentity, digest } = require('../candidate-inputs');
const { defaultToolRoot, systemTool } = require('../toolset-profile');
const { resolveGateToolset } = require('../toolchain-inputs');
const { MUSL_PINS_REL, parseMuslPinsFile } = require('../toolset-native');
const { bootId, validateOwner, processAlive, readPrivateJson } = require('../gate-receipt');
const { inspectHeavyRunAdmission, scanHeavyProcesses, defaultLeasePath } = require('../resource-readiness');
const { identity, groupAlive } = require('../delivery-supervision');
const { createReadonlyRemote } = require('../../delivery/readonly-remote');
const { trustedDirectory } = require('../../delivery/admin-store-private');
const { readChecked, safeArgument } = require('../ae02/profile');
const { createAdmissionStore } = require('../ae02/store');
const { SHA40, KINDS, BASE_MODES, TERMINAL, CANDIDATE_PIN_KEYS, SOURCE_PIN_KEYS } = require('./state');

const COORDINATOR_ROOTS = Object.freeze(['scripts/local-ci/full-gate.js', 'scripts/local-ci/snapshot-runner.js',
  'scripts/local-ci/toolset-prepare.js', 'scripts/local-ci/gate-status.js']);
const COORDINATOR_EXTRA = Object.freeze(['.github/local-merge-policy.json']);
function statEntry(root, rel) {
  const parts = rel.split('/').filter(Boolean);
  let current = root, leaf = null;
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i]);
    const partial = parts.slice(0, i + 1).join('/');
    try {
      const st = fs.lstatSync(current);
      if (st.isSymbolicLink()) throw Object.assign(new Error('GAIA_QUEUE_COORDINATOR_SYMLINK'), { mismatched: [partial] });
      leaf = st;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }
  return leaf;
}
function requireRegularEntry(root, rel) {
  const st = statEntry(root, rel);
  if (!st?.isFile()) throw Object.assign(new Error('GAIA_QUEUE_COORDINATOR_MISSING'), { mismatched: [rel] });
  return st;
}
function resolveLocalModule(root, fromRel, specifier) {
  const base = specifier.startsWith('./scripts/')
    ? path.posix.normalize(specifier.slice(2))
    : path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), specifier));
  if (base === '..' || base.startsWith('../') || path.posix.isAbsolute(base)) {
    throw Object.assign(new Error('GAIA_QUEUE_COORDINATOR_ESCAPE'), { mismatched: [base] });
  }
  const candidates = [base, `${base}.js`, `${base}.json`, `${base}.node`];
  for (const candidate of candidates) {
    const st = statEntry(root, candidate);
    if (st?.isFile()) return candidate;
  }
  const dirStat = statEntry(root, base);
  if (dirStat?.isDirectory()) {
    const pkg = path.posix.join(base, 'package.json');
    if (statEntry(root, pkg)?.isFile()) {
      const main = JSON.parse(fs.readFileSync(path.join(root, pkg), 'utf8')).main;
      if (typeof main === 'string' && main) return resolveLocalModule(root, pkg, main.startsWith('.') ? main : `./${main}`);
    }
    for (const index of ['index.js', 'index.json', 'index.node']) {
      const target = path.posix.join(base, index);
      if (statEntry(root, target)?.isFile()) return target;
    }
  }
  throw Object.assign(new Error('GAIA_QUEUE_COORDINATOR_MISSING'), { mismatched: [base.endsWith('.js') ? base : `${base}.js`] });
}
function discoverCoordinatorClosure(root) {
  const pending = [...COORDINATOR_ROOTS], found = new Set();
  for (const extra of COORDINATOR_EXTRA) { requireRegularEntry(root, extra); found.add(extra); }
  while (pending.length) {
    const rel = pending.pop();
    if (found.has(rel)) continue;
    requireRegularEntry(root, rel);
    found.add(rel);
    let source;
    try { source = fs.readFileSync(path.join(root, rel), 'utf8'); }
    catch (_) { throw Object.assign(new Error('GAIA_QUEUE_COORDINATOR_MISSING'), { mismatched: [rel] }); }
    if (rel.endsWith('.json') || rel.endsWith('.node')) continue;
    for (const match of source.matchAll(/require\(\s*['"](\.[^'"]+)['"]\s*\)/g)) {
      pending.push(resolveLocalModule(root, rel, match[1]));
    }
  }
  return [...found].sort();
}
const COORDINATOR_FILES = Object.freeze(discoverCoordinatorClosure(path.resolve(__dirname, '../../..')));

function checkCoordinatorParity({ serviceCheckout, checkout }) {
  let expected, actual;
  try { expected = discoverCoordinatorClosure(serviceCheckout); }
  catch (error) { return { ok: false, mismatched: error.mismatched || [...COORDINATOR_ROOTS] }; }
  try { actual = discoverCoordinatorClosure(checkout); }
  catch (error) { return { ok: false, mismatched: error.mismatched || [...COORDINATOR_ROOTS] }; }
  const expectedSet = new Set(expected), actualSet = new Set(actual);
  const pathDiff = [...new Set([...expected.filter(f => !actualSet.has(f)), ...actual.filter(f => !expectedSet.has(f))])].sort();
  if (pathDiff.length) return { ok: false, mismatched: pathDiff };
  const mismatched = expected.filter(rel => {
    try { return digest(fs.readFileSync(path.join(serviceCheckout, rel))) !== digest(fs.readFileSync(path.join(checkout, rel))); }
    catch (_) { return true; }
  });
  if (mismatched.length) return { ok: false, mismatched };
  if (expectedSet.has('scripts/local-ci/toolset-native.js')) {
    try {
      for (const root of [serviceCheckout, checkout]) {
        requireRegularEntry(root, MUSL_PINS_REL);
        parseMuslPinsFile(path.join(root, MUSL_PINS_REL));
      }
    } catch (_) { return { ok: false, mismatched: [MUSL_PINS_REL] }; }
  }
  return { ok: mismatched.length === 0, mismatched };
}
function checkCheckout({ checkout, commonDir, resolveCommonDir }) {
  let canonical;
  try {
    canonical = fs.realpathSync(checkout);
    safeArgument(canonical);
    if (trustedDirectory(canonical).uid !== process.getuid()) throw new Error('owner');
  } catch (_) { throw new Error('GAIA_QUEUE_CHECKOUT_UNSAFE'); }
  const common = resolveCommonDir ? resolveCommonDir(canonical) : path.dirname(createAdmissionStore({ cwd: canonical }).directory);
  if (common !== commonDir) throw new Error('GAIA_QUEUE_CHECKOUT_SCOPE');
  return canonical;
}

function readLocalBase(cwd) {
  return git(cwd, ['rev-parse', '--verify', 'origin/master^{commit}'], { noLazyFetch: true }).trim();
}

function readLocalBranch(cwd) {
  try {
    const name = git(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { noLazyFetch: true }).trim();
    return name && name !== 'HEAD' ? name : null;
  } catch (_) { return null; }
}

function readSourcePin(cwd, comparisonBase) {
  const source = sourceIdentity(cwd, undefined, true);
  const head = git(cwd, ['rev-parse', '--verify', 'HEAD^{commit}'], { noLazyFetch: true }).trim();
  if (git(cwd, ['rev-parse', '--verify', `${head}^{tree}`], { noLazyFetch: true }).trim() !== source.candidateTree) {
    throw new Error('GAIA_QUEUE_CANDIDATE_DRIFT');
  }
  const entries = source.entries.filter(e => /^(?:scripts\/|\.husky\/|\.github\/|package(?:-lock)?\.json$)|(?:config|rc)(?:\.|$)/.test(e.path));
  return { head, candidateTree: source.candidateTree, comparisonBase, sourceDigest: source.sourceDigest,
    policyDigest: digest(JSON.stringify(entries)) };
}

function readCanonicalRepository(serviceCheckout = path.resolve(__dirname, '../../..')) {
  requireRegularEntry(serviceCheckout, '.github/local-merge-policy.json');
  const policy = JSON.parse(fs.readFileSync(path.join(serviceCheckout, '.github', 'local-merge-policy.json'), 'utf8'));
  if (policy?.version !== 1 || typeof policy.repo !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(policy.repo) ||
    policy.base !== 'master') throw new Error('GAIA_QUEUE_POLICY_INVALID');
  return policy.repo;
}

async function readRemoteMaster({ cwd, serviceCheckout, timeoutMs = 15000 }, deps = {}) {
  try {
    const repo = deps.repository || readCanonicalRepository(serviceCheckout);
    const remote = (deps.createReadonlyRemote || createReadonlyRemote)({ cwd, repository: repo,
      allowHistorical: true, signal: AbortSignal.timeout(timeoutMs), home: deps.home || os.homedir() });
    const res = await remote({ endpoint: `repos/${repo}/git/ref/heads/master` });
    if (res?.ref === 'refs/heads/master' && res?.object?.type === 'commit' && SHA40.test(res?.object?.sha)) {
      return { ok: true, sha: res.object.sha };
    }
  } catch (_) { /* An unavailable remote cannot establish the live base. */ }
  return { ok: false, code: 'LIVE_BASE_UNAVAILABLE' };
}

function currentWorkerIdentity(deps = {}) {
  const info = (deps.identity || identity)(deps.pid ?? process.pid), boot = (deps.bootId || bootId)();
  return { pid: info.pid, pgid: info.group, startTicks: info.start, bootId: boot };
}

function hashToolsetInput(toolset, deps) {
  if (!toolset?.nodeDistribution) throw new Error('GAIA_QUEUE_TOOLSET_DISTRIBUTION_REQUIRED');
  const hashFile = deps.hashFile || (file => readChecked(file, 256 * 1024 * 1024, false));
  const tool = file => file ? { path: safeArgument(file), sha256: hashFile(file) } : null;
  return { nodeDistribution: safeArgument(toolset.nodeDistribution),
    nodeDistributionSha256: hashFile(toolset.nodeDistribution), shellcheck: tool(toolset.shellcheck), hadolint: tool(toolset.hadolint) };
}

function verifyReadyManifest(root, toolset, deps) {
  if (!toolset?.nodeDistribution && !toolset?.shellcheck && !toolset?.hadolint) return null;
  const spec = hashToolsetInput(toolset, deps);
  const readyFile = path.join(root, 'ready.json');
  let manifest, stat;
  try {
    stat = fs.lstatSync(readyFile);
    manifest = (deps.readPrivateJson || readPrivateJson)(readyFile);
  } catch (_) { throw new Error('GAIA_QUEUE_TOOLSET_MANIFEST_MISMATCH'); }
  const actual = manifest?.tools && typeof manifest.tools === 'object' && !Array.isArray(manifest.tools) ? manifest.tools : {};
  const toolsOk = Object.keys(actual).every(name => ['shellcheck', 'hadolint'].includes(name)) &&
    ['shellcheck', 'hadolint'].every(name => spec[name] ? actual[name]?.sha256 === spec[name].sha256 : !Object.hasOwn(actual, name));
  if (manifest?.distribution?.sha256 !== spec.nodeDistributionSha256 || !toolsOk) {
    throw new Error('GAIA_QUEUE_TOOLSET_MANIFEST_MISMATCH');
  }
  return { spec, identity: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${JSON.stringify(manifest)}` };
}

function preflightToolsetPrerequisites(toolset, deps) {
  const lookup = deps.systemTool || systemTool, io = deps.fsImpl || fs;
  const missing = name => Object.assign(new Error('GAIA_QUEUE_TOOLSET_PREREQUISITE_MISSING'),
    { code: 'GAIA_QUEUE_TOOLSET_PREREQUISITE_MISSING', missingTools: [name] });
  for (const name of ['sh', 'bash', 'git', 'python3', 'tar', 'readelf', 'docker']) {
    try { lookup(name, io); } catch (_) { throw missing(name); }
  }
  for (const name of ['shellcheck', 'hadolint']) {
    let available = false;
    try { lookup(name, io); available = true; }
    catch (error) { if (!toolset?.[name] || error?.code !== 'TOOL_UNAVAILABLE') throw missing(name); }
    if (available && toolset?.[name]) throw Object.assign(new Error('GAIA_QUEUE_TOOLSET_EXPLICIT_CONFLICT'),
      { code: 'GAIA_QUEUE_TOOLSET_EXPLICIT_CONFLICT', tool: name });
  }
}

function toolsetForSubmit(cwd, kind, toolset, deps) {
  const root = (deps.defaultToolRoot || defaultToolRoot)(cwd);
  const ready = fs.existsSync(path.join(root, 'ready.json'));
  if (!ready && (fs.existsSync(path.join(root, 'node')) || fs.existsSync(path.join(root, 'prepare.lock')))) {
    throw new Error('GAIA_QUEUE_TOOLSET_RETIRE_REQUIRED');
  }
  if (ready) {
    (deps.resolveGateToolset || resolveGateToolset)({ cwd, readOnly: true });
    if (kind === 'toolset-prepare') throw new Error('GAIA_QUEUE_TOOLSET_ALREADY_READY');
  }
  if (ready && !toolset?.nodeDistribution && !toolset?.shellcheck && !toolset?.hadolint) return null;
  const spec = hashToolsetInput(toolset, deps);
  preflightToolsetPrerequisites(toolset, deps);
  return spec;
}

async function inspectCandidateForSubmit({ checkout, kind = 'validate', baseMode = 'live-master', expectedBase = null,
  designReviewed = false, toolset = null, serviceCheckout = path.resolve(__dirname, '../../..'), commonDir }, deps = {}) {
  if (!KINDS.includes(kind) || !BASE_MODES.includes(baseMode)) throw new Error('GAIA_QUEUE_SPEC_INVALID');
  const canonical = checkCheckout({ checkout, commonDir, resolveCommonDir: deps.resolveCommonDir });
  const parity = (deps.checkCoordinatorParity || checkCoordinatorParity)({ serviceCheckout, checkout: canonical });
  if (!parity.ok) throw Object.assign(new Error('GAIA_QUEUE_COORDINATOR_SKEW'),
    { code: 'GAIA_QUEUE_COORDINATOR_SKEW', mismatched: parity.mismatched });
  const localBase = (deps.readLocalBase || readLocalBase)(canonical);
  if (baseMode === 'pinned-base' && (!expectedBase || !SHA40.test(expectedBase) || expectedBase !== localBase)) {
    throw new Error('GAIA_QUEUE_BASE_MISMATCH');
  }
  if (baseMode === 'live-master') {
    const remote = await (deps.readRemoteMaster || readRemoteMaster)({ cwd: canonical, serviceCheckout }, deps);
    if (!remote.ok) throw new Error('GAIA_QUEUE_LIVE_BASE_UNAVAILABLE');
    if (remote.sha !== localBase) throw Object.assign(new Error('GAIA_QUEUE_LIVE_BASE_STALE'),
      { code: 'GAIA_QUEUE_LIVE_BASE_STALE', observedRemoteMaster: remote.sha, expectedBase: localBase });
  }
  const branch = (deps.readLocalBranch || readLocalBranch)(canonical);
  const toolRoot = kind === 'prepare-and-validate' ? (deps.defaultToolRoot || defaultToolRoot)(canonical) : null;
  const ready = Boolean(toolRoot && fs.existsSync(path.join(toolRoot, 'ready.json')));
  let verifiedReady = null;
  if (ready) {
    (deps.resolveGateToolset || resolveGateToolset)({ cwd: canonical, readOnly: true });
    verifiedReady = verifyReadyManifest(toolRoot, toolset, deps);
  }
  if (kind === 'validate' || ready) {
    const cand = (deps.observeCommittedCandidate || observeCommittedCandidate)({
      cwd: canonical, env: designReviewed ? { DESIGN_REVIEWED: '1' } : {} });
    if (verifiedReady) {
      const afterReady = verifyReadyManifest(toolRoot, toolset, deps);
      if (!afterReady || afterReady.identity !== verifiedReady.identity) {
        throw new Error('GAIA_QUEUE_TOOLSET_MANIFEST_MISMATCH');
      }
    }
    const project = keys => Object.fromEntries(keys.map(key => [key, cand[key]]));
    return { checkout: canonical, branch, expectedBase: localBase, sourcePin: project(SOURCE_PIN_KEYS),
      candidatePin: project(CANDIDATE_PIN_KEYS), toolset: verifiedReady ? verifiedReady.spec : null };
  }
  const sourcePin = (deps.readSourcePin || readSourcePin)(canonical, localBase);
  return { checkout: canonical, branch, expectedBase: localBase, sourcePin, candidatePin: null,
    toolset: toolsetForSubmit(canonical, kind, toolset, deps) };
}

function present(name) {
  try { fs.lstatSync(name); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

function inspectWorktreeLock(input, currentBoot, deps = {}) {
  const checkout = typeof input === 'string' ? input : input.checkout;
  const gitDir = deps.gitDir ? deps.gitDir(checkout) :
    git(checkout, ['rev-parse', '--absolute-git-dir'], { noLazyFetch: true }).trim();
  const lock = path.join(gitDir, 'ex02-full-gate', 'lock');
  if (!present(lock)) return { present: false, consumersDead: true, ownerDead: true, lifecycleLock: false,
    terminalLock: false, reclaimInProgress: false, reclaimable: true };
  const reclaimInProgress = present(path.join(lock, 'reclaim'));
  let lifecycleLock = false, terminalLock = false;
  try {
    const owner = (deps.readPrivateJson || readPrivateJson)(path.join(lock, 'owner.json'));
    lifecycleLock = owner?.role === 'lifecycle' || owner?.kind === 'lifecycle';
    terminalLock = owner?.phase === 'terminal';
    validateOwner(owner);
    const alive = deps.processAlive || processAlive, group = deps.groupAlive || groupAlive;
    const ownerDead = owner.bootId !== currentBoot || !alive(owner);
    const consumersDead = (owner.consumers || []).every(c => !group(c.pid) && !alive(c));
    return { present: true, ownerDead, consumersDead, lifecycleLock, terminalLock, reclaimInProgress,
      reclaimable: ownerDead && consumersDead && !lifecycleLock && !terminalLock && !reclaimInProgress };
  } catch (_) {
    return { present: true, consumersDead: false, ownerDead: false, lifecycleLock, terminalLock,
      reclaimInProgress, reclaimable: false };
  }
}

function inspectLease(req, leasePath, deps) {
  if (!present(leasePath)) return { present: false, ownedByTarget: false };
  try {
    const stat = fs.lstatSync(leasePath);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== (deps.uid ?? process.getuid()) ||
      (stat.mode & 0o077) || fs.realpathSync(leasePath) !== path.resolve(leasePath)) throw new Error('Unsafe lease');
    const owner = (deps.readPrivateJson || readPrivateJson)(path.join(leasePath, 'owner.json'));
    if (!owner || Array.isArray(owner) || Object.keys(owner).sort().join(',') !== 'pid,startTicks,token,version' ||
      owner.version !== 1 || !Number.isSafeInteger(owner.pid) || owner.pid < 2 ||
      typeof owner.startTicks !== 'string' || !/^(?:0|[1-9]\d{0,19})$/.test(owner.startTicks) ||
      typeof owner.token !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(owner.token)) {
      throw new Error('Invalid lease owner');
    }
    const ownerDead = !(deps.processAlive || processAlive)({ pid: owner.pid, startTicks: owner.startTicks }) &&
      !(deps.groupAlive || groupAlive)(owner.pid);
    return { present: true, ownerDead, ownedByTarget: Boolean(req.worker && owner.pid === req.worker.pid &&
      owner.startTicks === req.worker.startTicks), unsafe: false, dirDev: stat.dev, dirIno: stat.ino,
    owner: { pid: owner.pid, startTicks: owner.startTicks, token: owner.token } };
  } catch (_) { return { present: true, ownedByTarget: false, unsafe: true }; }
}

function quarantine(req, leasePath, lease, deps) {
  const again = inspectLease(req, leasePath, deps);
  if (!again.present || again.unsafe || !again.ownedByTarget || !again.ownerDead || again.dirDev !== lease.dirDev ||
    again.dirIno !== lease.dirIno || again.owner.token !== lease.owner.token) throw new Error('GAIA_QUEUE_RECONCILE_REFUSED');
  const uid = deps.uid ?? process.getuid();
  const dir = path.join(path.dirname(leasePath), `.terrarium-local-ci-heavy-run-${uid}-quarantine-${crypto.randomUUID()}`);
  fs.mkdirSync(dir, { mode: 0o700 });
  fs.renameSync(leasePath, path.join(dir, 'archived-lease'));
  const admission = (deps.inspectHeavyRunAdmission || inspectHeavyRunAdmission)({ leasePath });
  if (admission.status !== 'clear' || admission.lease !== 'none') throw new Error('GAIA_QUEUE_RECONCILE_LEASE_UNCLEAR');
  return dir;
}

function ancestorPids(startPid, idFn) {
  const set = new Set();
  let pid = startPid;
  for (let i = 0; i < 64 && Number.isSafeInteger(pid) && pid >= 2 && !set.has(pid); i++) {
    set.add(pid);
    try { pid = idFn(pid).parent; } catch (_) { break; }
  }
  return set;
}

function referencesRoot(text, roots) {
  return Boolean(text && roots.some(root => text === root || text.includes(`${root}/`) || text.includes(`${root}\0`) || text.endsWith(root)));
}

const isProcGone = error => error?.code === 'ENOENT' || error?.code === 'ESRCH';
const TICK_RE = /^(?:0|[1-9]\d{0,19})$/;
function processExited(pid, idFn) {
  try { return ['Z', 'X'].includes(idFn(pid).state); }
  catch (error) { return isProcGone(error); }
}

function readProcField(fn, pid, idFn) {
  try { return { ok: true, value: fn() }; }
  catch (error) {
    if (isProcGone(error) && processExited(pid, idFn)) return { ok: true, exited: true, value: '' };
    return { ok: false, code: error?.code || null, value: '' };
  }
}

function parseStatusUids(text) {
  const lines = text.split(/\r?\n/).filter(line => /^Uid:/.test(line));
  if (lines.length !== 1 || !/^Uid:\s+\S+(?:\s+\S+){3}\s*$/.test(lines[0])) return null;
  const parts = lines[0].slice(4).trim().split(/\s+/);
  if (!parts.every(part => /^(?:0|[1-9]\d{0,9})$/.test(part) && Number(part) <= 0xffffffff)) return null;
  return parts.map(Number);
}

function rootOwnedCallerProcess(procRoot, entry, pid, info, uid, idFn) {
  if (typeof info.start !== 'string' || !TICK_RE.test(info.start)) return 'unknown';
  const read = readProcField(() => fs.readFileSync(path.join(procRoot, entry, 'status'), 'utf8'), pid, idFn);
  if (!read.ok) return 'unknown';
  if (read.exited) return 'skip';
  let after;
  try { after = idFn(pid); }
  catch (error) { return isProcGone(error) ? 'skip' : 'unknown'; }
  if (['Z', 'X'].includes(after.state)) return 'skip';
  if (after.start !== info.start) return 'unknown';
  const uids = parseStatusUids(read.value);
  return !uids ? 'unknown' : uids.includes(uid) ? 'inspect' : 'skip';
}

function hasNonEmptyCmdline(text) {
  return typeof text === 'string' && text.replace(/\0/g, '').trim().length > 0;
}

const MAX_ROOT_ANCESTOR_DEPTH = 16;

function readVerifiedRootAncestor(procRoot, pid, childStart, roots, idFn) {
  if (!Number.isSafeInteger(pid) || pid < 2) return null;
  let stat;
  try { stat = fs.lstatSync(path.join(procRoot, String(pid))); }
  catch (_) { return null; }
  if (stat.uid !== 0) return null;
  let info;
  try { info = idFn(pid); }
  catch (_) { return null; }
  if (['Z', 'X'].includes(info.state) || typeof info.start !== 'string' ||
      !TICK_RE.test(info.start) || BigInt(info.start) > BigInt(childStart)) return null;
  const status = readProcField(() => fs.readFileSync(path.join(procRoot, String(pid), 'status'), 'utf8'), pid, idFn);
  if (!status.ok || status.exited) return null;
  const uids = parseStatusUids(status.value);
  if (!uids || !uids.every(value => value === 0)) return null;
  const cmdline = readProcField(() => fs.readFileSync(path.join(procRoot, String(pid), 'cmdline'), 'utf8'), pid, idFn);
  if (!cmdline.ok || cmdline.exited || !hasNonEmptyCmdline(cmdline.value) || referencesRoot(cmdline.value, roots)) return null;
  let after;
  try { after = idFn(pid); }
  catch (_) { return null; }
  if (['Z', 'X'].includes(after.state) || after.start !== info.start || after.parent !== info.parent) return null;
  return { pid, start: info.start, parent: info.parent };
}

function verifiedPreWorkerRootChain(procRoot, info, workerStartTicks, roots, idFn) {
  if (typeof workerStartTicks !== 'string' || !TICK_RE.test(workerStartTicks)) return null;
  const workerStart = BigInt(workerStartTicks);
  const seen = new Set([info.pid]);
  const chain = [];
  let childStart = info.start;
  let cursor = info.parent;
  for (let depth = 0; depth < MAX_ROOT_ANCESTOR_DEPTH; depth++) {
    if (!Number.isSafeInteger(cursor) || cursor < 2 || seen.has(cursor)) return null;
    seen.add(cursor);
    const ancestor = readVerifiedRootAncestor(procRoot, cursor, childStart, roots, idFn);
    if (!ancestor) return null;
    chain.push(ancestor);
    if (BigInt(ancestor.start) < workerStart) return chain;
    childStart = ancestor.start;
    cursor = ancestor.parent;
  }
  return null;
}

function verifyChainStillLive(pid, info, chain, idFn) {
  let current;
  try { current = idFn(pid); }
  catch (error) { return isProcGone(error) ? 'exited' : 'unknown'; }
  if (['Z', 'X'].includes(current.state)) return 'exited';
  if (current.start !== info.start || current.parent !== chain[0].pid) return 'unknown';
  for (let i = 0; i < chain.length; i++) {
    const node = chain[i];
    let now;
    try { now = idFn(node.pid); }
    catch (_) { return 'unknown'; }
    if (['Z', 'X'].includes(now.state) || now.start !== node.start) return 'unknown';
    if (i + 1 < chain.length && now.parent !== chain[i + 1].pid) return 'unknown';
  }
  return 'skip';
}

function allowInaccessibleField({ procRoot, pid, info, predatesWorker, isRootOwnedCaller, unrelatedCmdline, workerStartTicks, roots, idFn, rootChainRef }) {
  if (predatesWorker) {
    let current;
    try { current = idFn(pid); }
    catch (error) { return isProcGone(error) ? 'exited' : 'unknown'; }
    if (['Z', 'X'].includes(current.state)) return 'exited';
    return current.start === info.start ? 'skip' : 'unknown';
  }
  if (!isRootOwnedCaller || !unrelatedCmdline) return 'unknown';
  if (rootChainRef.value === undefined) {
    rootChainRef.value = verifiedPreWorkerRootChain(procRoot, info, workerStartTicks, roots, idFn);
  }
  if (!rootChainRef.value) return 'unknown';
  return verifyChainStillLive(pid, info, rootChainRef.value, idFn);
}

function scanWorktreeProcesses(toolRoot, checkout, deps = {}) {
  const procRoot = deps.procRoot || '/proc', uid = deps.uid ?? process.getuid();
  const idFn = deps.identity || identity, roots = [toolRoot, checkout].filter(Boolean);
  const workerStartTicks = deps.workerStartTicks;
  const validWorkerStart = typeof workerStartTicks === 'string' && TICK_RE.test(workerStartTicks);
  const ignored = ancestorPids(deps.currentPid ?? process.pid, idFn);
  const matchedPids = [];
  let entries;
  try { entries = fs.readdirSync(procRoot); } catch (_) { return { status: 'unknown', matchedPids: [] }; }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid < 2 || ignored.has(pid)) continue;
    let stat;
    try { stat = fs.lstatSync(path.join(procRoot, entry)); }
    catch (error) { if (isProcGone(error)) continue; return { status: 'unknown', matchedPids }; }
    if (stat.uid !== uid && stat.uid !== 0) continue;
    let info;
    try { info = idFn(pid); }
    catch (error) { if (isProcGone(error)) continue; return { status: 'unknown', matchedPids }; }
    if (['Z', 'X'].includes(info.state)) continue;
    const isRootOwnedCaller = stat.uid === 0 && uid !== 0;
    if (isRootOwnedCaller) {
      const classification = rootOwnedCallerProcess(procRoot, entry, pid, info, uid, idFn);
      if (classification === 'skip') continue;
      if (classification === 'unknown') return { status: 'unknown', matchedPids };
    }
    const predatesWorker = Boolean(validWorkerStart && typeof info.start === 'string' &&
      TICK_RE.test(info.start) && BigInt(info.start) < BigInt(workerStartTicks));
    const fields = [
      ['cmdline', () => fs.readFileSync(path.join(procRoot, entry, 'cmdline'), 'utf8')],
      ['cwd', () => fs.readlinkSync(path.join(procRoot, entry, 'cwd'))],
      ['exe', () => fs.readlinkSync(path.join(procRoot, entry, 'exe'))],
      ['environ', () => fs.readFileSync(path.join(procRoot, entry, 'environ'), 'utf8')]
    ];
    let unrelatedCmdline = false;
    const rootChainRef = { value: undefined };
    for (const [name, reader] of fields) {
      const read = readProcField(reader, pid, idFn);
      if (!read.ok) {
        if (read.code === 'EACCES' && name !== 'cmdline') {
          const verdict = allowInaccessibleField({
            procRoot, pid, info, predatesWorker, isRootOwnedCaller, unrelatedCmdline,
            workerStartTicks, roots, idFn, rootChainRef
          });
          if (verdict === 'exited') break;
          if (verdict === 'skip') continue;
        }
        return { status: 'unknown', matchedPids };
      }
      if (read.exited) break;
      if (referencesRoot(read.value, roots)) { matchedPids.push(pid); break; }
      if (name === 'cmdline' && hasNonEmptyCmdline(read.value)) unrelatedCmdline = true;
    }
  }
  return { status: matchedPids.length ? 'active' : 'clear', matchedPids };
}

function safetyChecks(req, leasePath, deps) {
  const currentBoot = (deps.bootId || bootId)();
  const alive = deps.processAlive || processAlive, group = deps.groupAlive || groupAlive;
  const workerDead = !req.worker || req.worker.bootId !== currentBoot ||
    (!alive({ pid: req.worker.pid, startTicks: req.worker.startTicks }) && !group(req.worker.pgid));
  const worktreeLock = inspectWorktreeLock(req.checkout, currentBoot, deps);
  const heavyProcessesClear = (deps.scanHeavyProcesses || scanHeavyProcesses)().status === 'clear';
  const uncertainPrepDescendants = Boolean(req.boot === currentBoot && (req.phase === 'preparing-toolset' ||
    (req.kind !== 'validate' && req.result?.cleanup === 'unknown' && !req.result?.toolsetPrepared)));
  let prepProcesses = { status: 'not-applicable', matchedPids: [] };
  if (uncertainPrepDescendants) {
    try {
      const toolRoot = (deps.defaultToolRoot || defaultToolRoot)(req.checkout);
      const workerStartTicks = req.worker?.bootId === currentBoot ? req.worker.startTicks : null;
      prepProcesses = (deps.scanWorktreeProcesses || scanWorktreeProcesses)(toolRoot, req.checkout, { ...deps, workerStartTicks });
    } catch (_) { prepProcesses = { status: 'unknown', matchedPids: [] }; }
  }
  return { workerDead, worktreeLock, heavyProcessesClear, heavyLease: inspectLease(req, leasePath, deps),
    uncertainPrepDescendants, prepProcesses };
}

function eligible(checks, { quarantineAllowed, confirmNoPrepDescendants }) {
  const { workerDead, worktreeLock, heavyProcessesClear, heavyLease, uncertainPrepDescendants, prepProcesses } = checks;
  const prepOk = !uncertainPrepDescendants || (prepProcesses.status === 'clear' && confirmNoPrepDescendants);
  return workerDead && worktreeLock.reclaimable && heavyProcessesClear && prepOk &&
    (!heavyLease.present || (!heavyLease.unsafe && heavyLease.ownedByTarget && heavyLease.ownerDead && quarantineAllowed));
}

function reconcileQueue({ store, requestId = null, apply = false, quarantineLease = false,
  confirmNoPrepDescendants = false }, deps = {}) {
  const view = store.status(), targetId = requestId || view.blocked?.requestId || view.active?.id || null;
  if (!targetId) return { ok: true, dryRun: !apply, nothingToReconcile: true, queueHealth: view.queueHealth };
  const leasePath = deps.leasePath || defaultLeasePath();
  if (!apply) {
    const checks = safetyChecks(store.getRequest(targetId), leasePath, deps);
    return { ok: true, dryRun: true, targetId,
      canReconcile: eligible(checks, { quarantineAllowed: true, confirmNoPrepDescendants: true }),
      needsQuarantineLease: checks.heavyLease.present,
      needsConfirmNoPrepDescendants: checks.uncertainPrepDescendants, checks };
  }
  let quarantinedTo = null;
  const beforeCommit = ({ request }) => {
    const checks = safetyChecks(request, leasePath, deps);
    if (!eligible(checks, { quarantineAllowed: quarantineLease, confirmNoPrepDescendants })) {
      throw Object.assign(new Error('GAIA_QUEUE_RECONCILE_REFUSED'), { code: 'GAIA_QUEUE_RECONCILE_REFUSED', checks });
    }
    if (checks.heavyLease.present) quarantinedTo = quarantine(request, leasePath, checks.heavyLease, deps);
  };
  const status = store.applyReconcile(targetId, { reason: 'operator-reconciled', result: {
    outcome: 'aborted', nativeRunId: null, reused: false, cleanup: 'confirmed', deliveryAuthoritative: false,
    liveBaseMatchedAtEnd: null, observedRemoteMaster: null, toolsetPrepared: false, toolsetPartial: false, drift: []
  }, beforeCommit });
  return { ok: true, dryRun: false, targetId, reconciled: true, quarantinedTo, status };
}
const QUEUE_PATH_RE = /(?:^|\/)scripts\/local-ci\/queue(?:\/|$)/;
const QUEUE_REL_RE = /(?:^|\/)local-ci\/queue(?:\/|$)/;
function matchesQueueArg(arg, cwd) {
  if (!arg) return false;
  if (QUEUE_PATH_RE.test(arg) || QUEUE_REL_RE.test(arg)) return true;
  if (!cwd || !path.isAbsolute(cwd)) return false;
  const candidates = arg.includes('=') ? [arg, arg.slice(arg.indexOf('=') + 1)] : [arg];
  return candidates.some(candidate => candidate && QUEUE_PATH_RE.test(path.resolve(cwd, candidate)));
}

function scanQueueClientProcesses(deps = {}) {
  const procRoot = deps.procRoot || '/proc', uid = deps.uid ?? process.getuid();
  const idFn = deps.identity || identity, ignored = ancestorPids(deps.currentPid ?? process.pid, idFn);
  const matchedPids = [];
  let entries;
  try { entries = fs.readdirSync(procRoot); } catch (_) { return { status: 'unknown', matchedPids }; }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid < 2 || ignored.has(pid)) continue;
    let stat, info;
    try { stat = fs.lstatSync(path.join(procRoot, entry)); }
    catch (error) { if (isProcGone(error)) continue; return { status: 'unknown', matchedPids }; }
    if (stat.uid !== uid) continue;
    try { info = idFn(pid); }
    catch (error) { if (isProcGone(error)) continue; return { status: 'unknown', matchedPids }; }
    if (['Z', 'X'].includes(info.state)) continue;
    const cmdRead = readProcField(() => fs.readFileSync(path.join(procRoot, entry, 'cmdline'), 'utf8'), pid, idFn);
    if (!cmdRead.ok) return { status: 'unknown', matchedPids };
    if (cmdRead.exited) continue;
    const commRead = readProcField(() => fs.readFileSync(path.join(procRoot, entry, 'comm'), 'utf8').trim(), pid, idFn);
    if (!commRead.ok) return { status: 'unknown', matchedPids };
    if (commRead.exited) continue;
    const cmdline = cmdRead.value, comm = commRead.value;
    const argv = cmdline.split('\0').filter(Boolean);
    if (argv.some(arg => matchesQueueArg(arg, null))) {
      matchedPids.push(pid); continue;
    }
    if (comm === 'node' || cmdline.includes('node') || cmdline.includes('queue')) {
      const cwdRead = readProcField(() => fs.readlinkSync(path.join(procRoot, entry, 'cwd')), pid, idFn);
      if (!cwdRead.ok) return { status: 'unknown', matchedPids };
      if (!cwdRead.exited && (QUEUE_PATH_RE.test(cwdRead.value) ||
          argv.slice(1).some(arg => matchesQueueArg(arg, cwdRead.value)))) {
        matchedPids.push(pid);
      }
    }
  }
  return { status: matchedPids.length ? 'active' : 'clear', matchedPids };
}

function enableReadableIds({ store, profile, apply = false, supportsReadableId,
  scanQueueClients = scanQueueClientProcesses }, deps = {}) {
  const alreadyEnabled = Boolean(store.readableIdsEnabled?.());
  const serviceCheckoutReady = typeof supportsReadableId === 'function' ? Boolean(supportsReadableId(profile.serviceCheckout)) : false;
  const view = store.status();
  const requests = view.requests || [];
  const pendingRuns = requests.filter(r => !TERMINAL.has(r.phase)).length;
  const pendingDequeues = requests.filter(r => r.dequeue === 'pending').length;
  const blocked = Boolean(view.blocked);
  const idle = pendingRuns === 0 && pendingDequeues === 0 && !blocked;
  const scan = () => { try { return scanQueueClients(deps); } catch (_) { return { status: 'unknown', matchedPids: [] }; } };
  const readers = scan();
  const readersClear = readers.status === 'clear';
  const canEnable = !alreadyEnabled && serviceCheckoutReady && idle && readersClear;
  if (!apply) {
    return { ok: true, dryRun: true, alreadyEnabled, enabled: alreadyEnabled, canEnable,
      serviceCheckoutReady, readersClear, readerScanStatus: readers.status, pendingRuns, pendingDequeues, blocked };
  }
  if (alreadyEnabled) {
    return { ok: true, dryRun: false, alreadyEnabled: true, enabled: true, canEnable: false,
      serviceCheckoutReady, readersClear, readerScanStatus: readers.status, pendingRuns, pendingDequeues, blocked };
  }
  if (!serviceCheckoutReady) throw new Error('GAIA_QUEUE_SERVICE_CHECKOUT_OUTDATED');
  if (!idle || !readersClear) throw new Error('GAIA_QUEUE_READABLE_IDS_CUTOVER_REFUSED');
  const committed = store.enableReadableIds({
    beforeCommit: () => {
      if (!supportsReadableId(profile.serviceCheckout)) throw new Error('GAIA_QUEUE_SERVICE_CHECKOUT_OUTDATED');
      if (scan().status !== 'clear') throw new Error('GAIA_QUEUE_READABLE_IDS_CUTOVER_REFUSED');
    }
  });
  return { ok: true, dryRun: false, alreadyEnabled: committed.alreadyEnabled, enabled: committed.enabled,
    canEnable: false, serviceCheckoutReady: true, readersClear: true, readerScanStatus: 'clear',
    pendingRuns: 0, pendingDequeues: 0, blocked: false };
}

module.exports = { COORDINATOR_FILES, discoverCoordinatorClosure, checkCoordinatorParity, checkCheckout, readLocalBase, readLocalBranch, readSourcePin,
  readRemoteMaster, currentWorkerIdentity, inspectCandidateForSubmit, inspectWorktreeLock, scanWorktreeProcesses,
  scanQueueClientProcesses, enableReadableIds, reconcileQueue };
