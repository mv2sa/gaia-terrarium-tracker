'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  workspacePath,
  privateParent,
  pin: validatePin,
  refuse
} = require('./cli-inputs');
const { verifyLocalReview, POLICY } = require('./source-local-review');
const { fsyncDirectory } = require('../../lib/atomic-write');

const TERMINAL_EXPORT_KEYS = Object.freeze([
  'version', 'kind', 'sessionId', 'messageId', 'role', 'state', 'text'
]);

const REVIEW_TEXT_KEYS = Object.freeze([
  'verdict', 'head', 'tree', 'baseOid', 'fingerprint', 'runId', 'findings', 'report'
]);

const IDENTITY_KEYS = Object.freeze([
  'reviewerIdentity', 'reviewerSession', 'operatorIdentity', 'operatorSession', 'authorIdentity', 'authorSession'
]);

function isValidId(val) {
  return typeof val === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,199}$/.test(val);
}

function readTerminalExport(file, io) {
  if (typeof file !== 'string') refuse('path');
  privateParent(file, io);
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;

  const before = io.lstatSync(file);
  if (!before.isFile() || before.isSymbolicLink() || before.uid !== uid ||
      (before.mode & 0o077) || before.nlink !== 1 || before.size <= 0 ||
      before.size > 1024 * 1024 || io.realpathSync(file) !== file) refuse('file');

  const fd = io.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const opened = io.fstatSync(fd);
    if (opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size ||
        opened.mode !== before.mode || opened.uid !== uid || opened.nlink !== 1 || !opened.isFile()) refuse('file');
    const bytes = Buffer.alloc(opened.size);
    let offset = 0;
    while (offset < opened.size) {
      const count = io.readSync(fd, bytes, offset, opened.size - offset, null);
      if (count <= 0) break;
      offset += count;
    }
    const after = io.fstatSync(fd);
    const current = io.lstatSync(file);
    if (offset !== opened.size || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs ||
        after.ctimeMs !== opened.ctimeMs || current.dev !== opened.dev || current.ino !== opened.ino ||
        current.nlink !== 1 || current.mode !== opened.mode || current.uid !== opened.uid) refuse('file');
    const text = bytes.toString('utf8');
    if (!Buffer.from(text).equals(bytes) || text.includes('\0')) refuse('file');
    return JSON.parse(text);
  } finally {
    io.closeSync(fd);
  }
}

function validateTerminalMessage(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) refuse('schema');
  const msgKeys = Object.keys(msg);
  if (msgKeys.length !== TERMINAL_EXPORT_KEYS.length || msgKeys.some(k => !TERMINAL_EXPORT_KEYS.includes(k))) {
    refuse('schema');
  }
  if (msg.version !== 1 || msg.kind !== 'terminal-review-message' || msg.role !== 'assistant' || msg.state !== 'completed') {
    refuse('schema');
  }
  if (!isValidId(msg.sessionId) || !isValidId(msg.messageId)) refuse('schema');
  if (typeof msg.text !== 'string' || !msg.text.trim() || msg.text.length > 65536) refuse('schema');
  return msg;
}

function parseAndValidateReviewText(text, pin, accepted) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (_) {
    refuse('schema');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) refuse('schema');
  const keys = Object.keys(parsed);
  if (keys.length !== REVIEW_TEXT_KEYS.length || keys.some(k => !REVIEW_TEXT_KEYS.includes(k))) {
    refuse('schema');
  }
  if (parsed.verdict !== 'approve' || !Array.isArray(parsed.findings) || parsed.findings.length !== 0) {
    refuse('schema');
  }
  if (typeof parsed.report !== 'string' || !parsed.report.trim()) refuse('schema');

  // Exact bindings required; no rebind of old text even for same tree
  if (parsed.head !== pin.head || parsed.tree !== pin.tree || parsed.baseOid !== pin.baseOid) {
    refuse('schema');
  }
  if (parsed.fingerprint !== accepted.fingerprint || parsed.runId !== accepted.runId) {
    refuse('schema');
  }
  return parsed;
}

function validateIdentities(identities, exportSessionId) {
  if (!identities || typeof identities !== 'object' || Array.isArray(identities)) refuse('schema');
  const keys = Object.keys(identities);
  if (keys.length !== IDENTITY_KEYS.length || keys.some(k => !IDENTITY_KEYS.includes(k))) refuse('schema');

  for (const k of IDENTITY_KEYS) {
    if (!isValidId(identities[k])) refuse('schema');
  }
  if (identities.reviewerSession !== exportSessionId) refuse('schema');

  const revId = identities.reviewerIdentity.toLowerCase();
  const revSes = identities.reviewerSession.toLowerCase();
  if (revId === identities.operatorIdentity.toLowerCase() || revId === identities.authorIdentity.toLowerCase()) {
    refuse('schema');
  }
  if (revSes === identities.operatorSession.toLowerCase() || revSes === identities.authorSession.toLowerCase()) {
    refuse('schema');
  }
}

function ensureWorkspace(workspace, io) {
  workspacePath(workspace, io);
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  if (!io.existsSync(workspace)) {
    io.mkdirSync(workspace, { mode: 0o700 });
    fsyncDirectory(io, path.dirname(workspace));
  }
  const stat = io.lstatSync(workspace);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== uid || (stat.mode & 0o7777) !== 0o700) {
    refuse('file');
  }
  return stat;
}

function sameOwnedFile(actual, expected) {
  return actual.isFile() && !actual.isSymbolicLink() && actual.nlink === 1 &&
    ['dev', 'ino', 'uid', 'mode', 'size', 'mtimeMs', 'ctimeMs'].every(key => actual[key] === expected[key]);
}

function sameOwnedDirectory(dir, expected, io) {
  const actual = io.lstatSync(dir);
  return actual.isDirectory() && !actual.isSymbolicLink() && io.realpathSync(dir) === dir &&
    ['dev', 'ino', 'uid', 'mode'].every(key => actual[key] === expected[key]);
}

function writePackageFile(file, value, written, io) {
  const fd = io.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
  const record = { file, identity: io.fstatSync(fd) };
  written.push(record);
  try { io.writeFileSync(fd, JSON.stringify(value)); io.fsyncSync(fd); }
  finally {
    try { record.identity = io.fstatSync(fd); } finally { io.closeSync(fd); }
  }
}

function cleanupWrittenFiles(files, dir, directoryIdentity, io) {
  let unknown = false;
  for (const { file, identity } of files) {
    try {
      if (!sameOwnedDirectory(dir, directoryIdentity, io) || !sameOwnedFile(io.lstatSync(file), identity)) {
        unknown = true;
        continue;
      }
      io.unlinkSync(file);
    } catch (_) { unknown = true; }
  }
  try {
    if (sameOwnedDirectory(dir, directoryIdentity, io)) fsyncDirectory(io, dir);
    else unknown = true;
  } catch (_) { unknown = true; }
  return unknown;
}

function packageReview({
  workspace,
  terminalMessageFile,
  pin,
  accepted,
  identities,
  io = fs,
  verifyLocalReviewImpl = verifyLocalReview
} = {}) {
  // Input validation first, prior to filesystem modifications
  validatePin(pin);
  if (!accepted || typeof accepted !== 'object' || Array.isArray(accepted)) refuse('schema');
  if (Object.keys(accepted).length !== 2 || typeof accepted.fingerprint !== 'string' ||
      !/^[a-f0-9]{64}$/.test(accepted.fingerprint) || !isValidId(accepted.runId)) refuse('schema');

  const rawExport = readTerminalExport(terminalMessageFile, io);
  const terminalMsg = validateTerminalMessage(rawExport);
  validateIdentities(identities, terminalMsg.sessionId);
  parseAndValidateReviewText(terminalMsg.text, pin, accepted);

  workspacePath(workspace, io);
  const artifactPath = path.join(workspace, 'review-artifact.json');
  const descriptorPath = path.join(workspace, 'review-descriptor.json');
  const provenancePath = path.join(workspace, 'review-capture-provenance.json');

  if (io.existsSync(artifactPath) || io.existsSync(descriptorPath) || io.existsSync(provenancePath)) {
    refuse('file');
  }

  // Contract: artifact.report MUST be exact terminalMsg.text
  const artifactObj = {
    version: 1,
    policy: POLICY,
    status: 'terminal',
    disposition: 'approve',
    report: terminalMsg.text,
    repo: pin.repo,
    head: pin.head,
    tree: pin.tree,
    baseOid: pin.baseOid,
    fingerprint: accepted.fingerprint,
    runId: accepted.runId,
    reviewerIdentity: identities.reviewerIdentity,
    reviewerSession: identities.reviewerSession,
    operatorIdentity: identities.operatorIdentity,
    operatorSession: identities.operatorSession,
    authorIdentity: identities.authorIdentity,
    authorSession: identities.authorSession
  };

  const artifactRaw = JSON.stringify(artifactObj);
  if (Buffer.byteLength(artifactRaw) > 65536) refuse('file');
  const artifactSha256 = crypto.createHash('sha256').update(artifactRaw).digest('hex');

  const descriptorObj = {
    artifactPath,
    artifactSha256,
    reviewerIdentity: identities.reviewerIdentity,
    reviewerSession: identities.reviewerSession,
    operatorSession: identities.operatorSession,
    authorSession: identities.authorSession
  };

  const originalTextHash = crypto.createHash('sha256').update(terminalMsg.text, 'utf8').digest('hex');
  const provenanceObj = {
    version: 1,
    kind: 'review-capture-provenance',
    sessionId: terminalMsg.sessionId,
    messageId: terminalMsg.messageId,
    originalText: terminalMsg.text,
    originalTextHash,
    artifactSha256,
    capturedAt: new Date().toISOString()
  };

  const written = [];
  const directoryIdentity = ensureWorkspace(workspace, io);
  try {
    writePackageFile(artifactPath, artifactObj, written, io);
    writePackageFile(descriptorPath, descriptorObj, written, io);
    writePackageFile(provenancePath, provenanceObj, written, io);
    fsyncDirectory(io, workspace);

    const ack = {
      owner: identities.operatorIdentity,
      session: identities.operatorSession,
      authorSession: identities.authorSession
    };
    const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
    verifyLocalReviewImpl({
      disk: io,
      review: descriptorObj,
      pin,
      accepted,
      ack,
      author: identities.authorIdentity,
      uid
    });
  } catch (err) {
    if (cleanupWrittenFiles(written, workspace, directoryIdentity, io)) {
      throw Object.assign(new Error('Review package cleanup unconfirmed.'), { code: 'REVIEW_PACKAGE_CLEANUP_UNKNOWN', cleanupUnknown: true });
    }
    throw err;
  }

  return {
    ok: true,
    artifactPath,
    descriptorPath,
    provenancePath,
    artifactSha256,
    originalTextHash,
    reviewerIdentity: identities.reviewerIdentity,
    reviewerSession: identities.reviewerSession,
    messageId: terminalMsg.messageId
  };
}

function toPublicProjection(result) {
  if (!result || !result.ok) return { ok: false };
  return {
    ok: true,
    artifactSha256: result.artifactSha256,
    originalTextHash: result.originalTextHash,
    reviewerIdentity: result.reviewerIdentity,
    reviewerSession: result.reviewerSession,
    messageId: result.messageId
  };
}

module.exports = {
  packageReview,
  toPublicProjection,
  readTerminalExport,
  TERMINAL_EXPORT_KEYS,
  REVIEW_TEXT_KEYS
};
