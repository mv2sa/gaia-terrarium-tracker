'use strict';

const fs = require('fs');
const path = require('path');

const INPUT_ISSUES = new Set(['syntax', 'action', 'flag', 'argument', 'file', 'path', 'schema', 'assertion', 'state', 'permission', 'hooks', 'invalid']);

function refuse(issue = 'invalid') {
  const error = new Error('DELIVERY_INPUT');
  error.inputIssue = INPUT_ISSUES.has(issue) ? issue : 'invalid';
  throw error;
}

function keys(value, required, optional = []) {
  if (!value || Array.isArray(value) || typeof value !== 'object' ||
      required.some(key => !Object.hasOwn(value, key)) ||
      Object.keys(value).some(key => !required.includes(key) && !optional.includes(key))) refuse('schema');
  return value;
}
function text(value) { if (typeof value !== 'string' || !value || value.includes('\0')) refuse('schema'); return value; }
function root(value, io = fs) {
  if (!path.isAbsolute(value) || io.realpathSync(value) !== value || !io.lstatSync(value).isDirectory()) refuse('path');
  return value;
}
function privateParent(file, io = fs) {
  if (!path.isAbsolute(file) || path.normalize(file) !== file) refuse('path');
  const parent = path.dirname(file); root(parent, io);
  const stat = io.lstatSync(parent);
  if (stat.uid !== process.getuid() || (stat.mode & 0o077)) refuse('file');
  for (let directory = parent; ; directory = path.dirname(directory)) {
    const entry = io.lstatSync(directory);
    if (!entry.isDirectory() || (entry.uid !== 0 && entry.uid !== process.getuid()) || ((entry.mode & 0o022) && !(entry.mode & 0o1000))) refuse('file');
    if (directory === path.dirname(directory)) break;
  }
}
function readPrivate(file, json = true, io = fs) {
  privateParent(file, io);
  const before = io.lstatSync(file);
  if (!before.isFile() || before.uid !== process.getuid() || (before.mode & 0o077) || before.size > 1024 * 1024 || io.realpathSync(file) !== file) refuse('file');
  const fd = io.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = io.fstatSync(fd);
    if (stat.dev !== before.dev || stat.ino !== before.ino || !stat.isFile() || stat.uid !== process.getuid() ||
        (stat.mode & 0o077) || stat.size > 1024 * 1024) refuse('file');
    const bytes = Buffer.alloc(1024 * 1024 + 1); let size = 0, count;
    while (size < bytes.length && (count = io.readSync(fd, bytes, size, bytes.length - size, null))) size += count;
    const after = io.fstatSync(fd);
    if (size > 1024 * 1024 || after.size !== stat.size || after.mode !== stat.mode || after.uid !== stat.uid ||
        after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) refuse('file');
    const value = bytes.subarray(0, size).toString('utf8');
    if (!Buffer.from(value).equals(bytes.subarray(0, size)) || value.includes('\0')) refuse('file');
    return json ? JSON.parse(value) : value;
  } finally { io.closeSync(fd); }
}
function privateFile(file, io = fs) {
  privateParent(file, io);
  const stat = io.lstatSync(file);
  if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) || stat.size > 1024 * 1024 ||
      io.realpathSync(file) !== file) refuse('file');
  return file;
}
function privateFileIdentity(file, maxBytes, io = fs) {
  privateParent(file, io);
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) refuse('argument');
  const before = io.lstatSync(file, { bigint: true });
  const mode = Number(before.mode & 0o7777n);
  if (!before.isFile() || before.isSymbolicLink() || before.uid !== BigInt(process.getuid()) ||
      mode !== 0o600 || before.nlink !== 1n || before.size < 1n || before.size > BigInt(maxBytes) ||
      io.realpathSync(file) !== file) refuse('file');
  const fd = io.openSync(file, io.constants.O_RDONLY | io.constants.O_NOFOLLOW);
  try {
    const opened = io.fstatSync(fd, { bigint: true });
    const stable = stat => stat.dev === before.dev && stat.ino === before.ino && stat.uid === before.uid &&
      stat.mode === before.mode && stat.nlink === before.nlink && stat.size === before.size &&
      stat.mtimeNs === before.mtimeNs && stat.ctimeNs === before.ctimeNs;
    if (!opened.isFile() || !stable(opened)) refuse('file');
    const bytes = Buffer.alloc(Number(opened.size));
    let offset = 0;
    while (offset < bytes.length) {
      const count = io.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) refuse('file');
      offset += count;
    }
    const after = io.fstatSync(fd, { bigint: true });
    const pathAfter = io.lstatSync(file, { bigint: true });
    if (!stable(after) || !stable(pathAfter) || io.realpathSync(file) !== file) refuse('file');
    return { path: file, device: before.dev.toString(), inode: before.ino.toString(), uid: Number(before.uid),
      mode, nlink: Number(before.nlink), size: Number(before.size), mtimeNs: before.mtimeNs.toString(),
      ctimeNs: before.ctimeNs.toString(), sha256: require('crypto').createHash('sha256').update(bytes).digest('hex') };
  } finally { io.closeSync(fd); }
}
function outputPath(file, io = fs) { privateParent(file, io); if (io.existsSync(file)) refuse('file'); return file; }
function workspacePath(file, io = fs) {
  if (!path.isAbsolute(file) || path.normalize(file) !== file) refuse('path');
  const parent = path.dirname(file);
  root(parent, io);
  const stat = io.lstatSync(parent);
  if (stat.uid !== process.getuid() || (stat.mode & 0o077)) refuse('file');
  for (let directory = parent; ; directory = path.dirname(directory)) {
    const entry = io.lstatSync(directory);
    if (!entry.isDirectory() || (entry.uid !== 0 && entry.uid !== process.getuid()) || ((entry.mode & 0o022) && !(entry.mode & 0o1000))) refuse('file');
    if (directory === path.dirname(directory)) break;
  }
  if (io.existsSync(file)) {
    root(file, io);
    if ((io.lstatSync(file).mode & 0o7777) !== 0o700) refuse('file');
  }
  return file;
}
function privateStateDir(value, io = fs) {
  // Require existing storage: parsing must never create journal directories or locks.
  if (!path.isAbsolute(value) || path.normalize(value) !== value) refuse('path');
  root(value, io);
  privateParent(path.join(value, '.delivery-path-check'), io);
  if ((io.lstatSync(value).mode & 0o7777) !== 0o700) refuse('state');
  return value;
}
function operationId(value) {
  if (typeof value !== 'string' || value.length !== 32 || !/^[a-f0-9]{32}$/.test(value)) refuse('argument');
  return value;
}
function evidenceId(value) { if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) refuse('argument'); return value; }
function adminClass(value) {
  if (!require('./admin-change-policy').SELECTABLE_CLASSES.includes(value)) refuse('argument');
  return value;
}
function savePrivate(file, value, io = fs) {
  const fd = io.openSync(file, 'wx', 0o600);
  try { io.writeFileSync(fd, JSON.stringify(value)); io.fsyncSync(fd); } finally { io.closeSync(fd); }
}
const oid = value => { if (typeof value !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)) refuse('schema'); };
const hash = value => { if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) refuse('schema'); };
function pin(value) {
  keys(value, ['repo', 'head', 'tree', 'branch', 'base', 'baseOid']);
  if (!/^[\w.-]+\/[\w.-]+$/.test(text(value.repo))) refuse('schema');
  for (const key of ['head', 'tree', 'baseOid']) oid(value[key]);
  for (const key of ['base', 'branch']) ref(value[key]);
  return value;
}
function ref(value) { if (!/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,200}$/.test(text(value)) || value.includes('..') || value.includes('//')) refuse('argument'); return value; }
function sourceAck(value) {
  keys(value, ['repo', 'head', 'tree', 'base', 'baseOid', 'owner', 'acknowledged', 'requiredChecks'],
    ['session', 'authorSession', 'remotePolicyAssurance', 'policyObservedAt']);
  pin(Object.fromEntries(['repo', 'head', 'tree', 'base', 'baseOid'].map(key => [key, value[key]]).concat([['branch', value.base]])));
  if (value.acknowledged !== true || !/^[\w-]{1,100}$/.test(text(value.owner)) || !Array.isArray(value.requiredChecks) || value.requiredChecks.length > 100) refuse('schema');
  for (const check of value.requiredChecks) {
    if (typeof check === 'string') text(check);
    else { keys(check, ['context', 'app_id']); text(check.context); if (check.app_id !== null && !Number.isSafeInteger(check.app_id)) refuse('schema'); }
  }
  if (Object.hasOwn(value, 'session') || Object.hasOwn(value, 'authorSession')) {
    identity(value.session); identity(value.authorSession);
  }
  if (Object.hasOwn(value, 'remotePolicyAssurance') || Object.hasOwn(value, 'policyObservedAt')) {
    if (value.remotePolicyAssurance !== 'no-required-github-approvals-or-codeowners' ||
        !Number.isSafeInteger(value.policyObservedAt) || value.policyObservedAt < 0) refuse('schema');
  }
  return value;
}
function identity(value) { if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,199}$/.test(value)) refuse('schema'); }
function localReview(value) {
  keys(value, ['artifactPath', 'artifactSha256', 'reviewerIdentity', 'reviewerSession', 'operatorSession', 'authorSession']);
  hash(value.artifactSha256);
  for (const key of ['reviewerIdentity', 'reviewerSession', 'operatorSession', 'authorSession']) identity(value[key]);
  const raw = readPrivate(value.artifactPath, false);
  const stat = fs.lstatSync(value.artifactPath);
  if (stat.nlink !== 1 || Buffer.byteLength(raw) > 65536 ||
      require('crypto').createHash('sha256').update(raw).digest('hex') !== value.artifactSha256) refuse('file');
  const artifact = JSON.parse(raw);
  keys(artifact, ['version', 'policy', 'status', 'disposition', 'report', 'repo', 'head', 'tree', 'baseOid', 'fingerprint', 'runId',
    'reviewerIdentity', 'reviewerSession', 'operatorIdentity', 'operatorSession', 'authorIdentity', 'authorSession']);
  if (JSON.stringify(artifact) !== raw.trim() || artifact.version !== 1 || artifact.policy !== 'local-independent-v1' ||
      artifact.status !== 'terminal' || artifact.disposition !== 'approve' || !text(artifact.report).trim()) refuse('schema');
  pin({ repo: artifact.repo, head: artifact.head, tree: artifact.tree, baseOid: artifact.baseOid, base: 'master', branch: 'review' });
  hash(artifact.fingerprint); identity(artifact.runId);
  for (const key of ['reviewerIdentity', 'reviewerSession', 'operatorIdentity', 'operatorSession', 'authorIdentity', 'authorSession']) identity(artifact[key]);
  for (const key of ['reviewerIdentity', 'reviewerSession', 'operatorSession', 'authorSession']) if (artifact[key] !== value[key]) refuse('schema');
  if ([artifact.operatorIdentity, artifact.authorIdentity].some(name => name.toLowerCase() === value.reviewerIdentity.toLowerCase()) ||
      [value.operatorSession, value.authorSession].some(session => session.toLowerCase() === value.reviewerSession.toLowerCase())) refuse('schema');
  return value;
}
function bindLocalReview(review, ack, pinned) {
  if (!ack || !ack.session || !ack.authorSession || review.operatorSession !== ack.session || review.authorSession !== ack.authorSession ||
      review.reviewerIdentity.toLowerCase() === ack.owner.toLowerCase()) refuse('schema');
  const artifact = readPrivate(review.artifactPath);
  if (artifact.operatorIdentity !== ack.owner) refuse('schema');
  for (const key of ['repo', 'head', 'tree', 'baseOid']) if (artifact[key] !== pinned[key]) refuse('schema');
}
function binding(value) { keys(value, ['stateDir', 'planHash']); root(value.stateDir); hash(value.planHash); return value; }
function approval(value) { keys(value, ['approvalId']); hash(value.approvalId); return value; }
function deployAck(value) {
  keys(value, ['scope', 'owner', 'reviewer', 'review']);
  if (!['image-only-app', 'image-rollback-app', 'image-resume-target', 'image-resume-source'].includes(value.scope)) refuse('schema');
  for (const key of ['owner', 'reviewer']) {
    keys(value[key], ['name', 'sessionId', 'attested']); deployPerson(value[key]);
    if (value[key].attested !== true) refuse('schema');
  }
  keys(value.review, ['path', 'sha256']); hash(value.review.sha256);
  if (value.owner.name === value.reviewer.name || value.owner.sessionId === value.reviewer.sessionId) refuse('schema'); return value;
}
function deployPerson(value) {
  if (!/^[a-zA-Z0-9_.@-]{1,100}$/.test(text(value.name)) || !/^[a-zA-Z0-9_.-]{1,150}$/.test(text(value.sessionId))) refuse('schema');
}
function bindDeploymentReview(ack, bound) {
  const raw = readPrivate(ack.review.path, false);
  if (fs.lstatSync(ack.review.path).nlink !== 1 || require('crypto').createHash('sha256').update(raw).digest('hex') !== ack.review.sha256) refuse('file');
  const report = JSON.parse(raw);
  keys(report, ['schemaVersion', 'kind', 'status', 'verdict', 'provenance', 'planHash', 'implementationHash', 'scope',
    'operator', 'reviewer', 'report', 'findings', 'completedAt']);
  if (report.schemaVersion !== 1 || report.kind !== 'deployment-review' || report.status !== 'completed' || report.verdict !== 'approve' ||
      report.provenance !== 'operator-attested-independent-session' || report.scope !== ack.scope || report.planHash !== bound.planHash ||
      typeof report.report !== 'string' || report.report.trim().length < 20 || report.report.length > 100000 ||
      !Array.isArray(report.findings) || report.findings.length || typeof report.completedAt !== 'string' || !Number.isFinite(Date.parse(report.completedAt))) refuse('schema');
  hash(report.implementationHash);
  for (const [field, person] of [['operator', ack.owner], ['reviewer', ack.reviewer]]) {
    keys(report[field], ['name', 'sessionId'], ['attested']); deployPerson(report[field]);
    if (report[field].name !== person.name || report[field].sessionId !== person.sessionId ||
        (Object.hasOwn(report[field], 'attested') && report[field].attested !== true)) refuse('schema');
  }
  const saved = readPrivate(path.join(bound.stateDir, 'deployment-plan.json'));
  if (saved.planHash !== bound.planHash || saved.plan?.implementationHash !== report.implementationHash) refuse('schema');
}
function bindDeploymentAuthorization(token, bound, scope) {
  const file = scope === 'image-only-app' ? 'deployment-approval.json' : `authorization-${token.approvalId}.json`;
  const saved = readPrivate(path.join(bound.stateDir, file));
  if (saved.approvalId !== token.approvalId || saved.planHash !== bound.planHash || saved.scope !== scope) refuse('schema');
}
function request(value) {
  keys(value, ['installation', 'stateDir', 'context', 'projectName', 'composeFiles', 'healthUrl', 'target']);
  root(value.installation); root(value.stateDir);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(text(value.context)) || !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(text(value.projectName))) refuse('schema');
  const files = ['docker-compose.yml', 'docker-compose.internal.yml', 'docker-compose.sensor-recovery.yml'];
  if (!Array.isArray(value.composeFiles) || ![2, 3].includes(value.composeFiles.length) || value.composeFiles.some((file, i) => file !== files[i])) refuse('schema');
  const url = new URL(text(value.healthUrl));
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/api/version') refuse('schema');
  keys(value.target, ['ref', 'platform', 'version', 'revision', 'dataFormat']);
  if (!/^[a-zA-Z0-9./:_-]+@sha256:[a-f0-9]{64}$/.test(text(value.target.ref)) || !['linux/amd64', 'linux/arm64'].includes(value.target.platform) ||
      !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(text(value.target.version)) || value.target.dataFormat !== 2) refuse('schema');
  if (!/^[a-f0-9]{40}$/.test(text(value.target.revision))) refuse('schema'); return value;
}
function releaseRequest(value) {
  keys(value, ['version', 'expectedDigest', 'revision', 'platform']);
  if (typeof value.version !== 'string' || value.version.length > 128 ||
      !require('../../lib/services/release-ledger').isStrictSemver(value.version) ||
      typeof value.expectedDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(value.expectedDigest) ||
      typeof value.revision !== 'string' || !/^[a-f0-9]{40}$/.test(value.revision) ||
      !['linux/amd64', 'linux/arm64'].includes(value.platform)) refuse('schema');
  return value;
}
function releasePreviewRequest(value) {
  keys(value, ['version', 'revision'], ['healthUrl']);
  const release = require('../../lib/services/release-ledger');
  if (typeof value.version !== 'string' || value.version.length > 128 || !release.isStrictSemver(value.version) ||
      typeof value.revision !== 'string' || !release.isFullRevision(value.revision)) refuse('schema');
  if (Object.hasOwn(value, 'healthUrl')) {
    try { value.healthUrl = require('./release-preview').validateHealthUrl(value.healthUrl); }
    catch (_) { refuse('schema'); }
  }
  return value;
}
function reviewIdentities(value) {
  keys(value, ['reviewerIdentity', 'reviewerSession', 'operatorIdentity', 'operatorSession', 'authorIdentity', 'authorSession']);
  for (const key of ['reviewerIdentity', 'reviewerSession', 'operatorIdentity', 'operatorSession', 'authorIdentity', 'authorSession']) identity(value[key]);
  return value;
}
function issueDisposition(value) {
  keys(value, ['close', 'keepOpen']);
  if (!Array.isArray(value.close) || !Array.isArray(value.keepOpen) || value.close.length > 100 || value.keepOpen.length > 100 ||
      [...value.close, ...value.keepOpen].some(item => typeof item !== 'string' || !item || item.length > 256)) refuse('schema');
  return value;
}

module.exports = {
  INPUT_ISSUES, refuse, root, privateParent, readPrivate, privateFile, privateFileIdentity, outputPath, workspacePath, savePrivate, privateStateDir, operationId, evidenceId, adminClass, pin, ref, sourceAck, localReview, bindLocalReview,
  binding, approval, deployAck, bindDeploymentReview, bindDeploymentAuthorization, request, releaseRequest, releasePreviewRequest,
  reviewIdentities, issueDisposition
};
