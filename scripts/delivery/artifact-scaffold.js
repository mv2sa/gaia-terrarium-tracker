'use strict';

const fs = require('fs');
const path = require('path');
const cliInputs = require('./cli-inputs');

function refuse(message = 'ARTIFACT_SCAFFOLD_REFUSED') {
  const err = new Error(message);
  err.code = 'DELIVERY_INPUT';
  throw err;
}

function verifyAncestors(directory, io = fs) {
  let cur = directory;
  while (true) {
    let stat;
    try {
      stat = io.lstatSync(cur);
    } catch (_) {
      refuse('ANCESTOR_STAT_FAILED');
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) refuse('ANCESTOR_NOT_DIRECTORY');
    let real;
    try {
      real = io.realpathSync(cur);
    } catch (_) {
      refuse('ANCESTOR_REALPATH_FAILED');
    }
    if (real !== cur) refuse('ANCESTOR_NOT_CANONICAL');

    const uid = typeof process.getuid === 'function' ? process.getuid() : stat.uid;
    if (stat.uid !== 0 && stat.uid !== uid) refuse('ANCESTOR_UNSAFE_OWNERSHIP');
    if ((stat.mode & 0o022) && !(stat.mode & 0o1000)) refuse('ANCESTOR_UNSAFE_PERMISSIONS');
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
}

function initArtifactWorkspace({ dir, io = fs }) {
  if (typeof dir !== 'string' || !dir || dir.includes('\0')) refuse('INVALID_WORKSPACE_PATH');
  if (!path.isAbsolute(dir) || path.normalize(dir) !== dir) refuse('NON_CANONICAL_WORKSPACE_PATH');

  const uid = typeof process.getuid === 'function' ? process.getuid() : null;

  if (io.existsSync(dir)) {
    let real;
    try {
      real = io.realpathSync(dir);
    } catch (_) {
      refuse('WORKSPACE_REALPATH_FAILED');
    }
    if (real !== dir) refuse('WORKSPACE_PATH_NOT_REAL');

    const stat = io.lstatSync(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) refuse('WORKSPACE_NOT_DIRECTORY');
    if (uid !== null && stat.uid !== uid) refuse('WORKSPACE_UNSAFE_OWNER');
    if ((stat.mode & 0o777) !== 0o700) refuse('WORKSPACE_UNSAFE_MODE');

    verifyAncestors(path.dirname(dir), io);
    return { dir, created: false, existing: true };
  }

  const parent = path.dirname(dir);
  if (!io.existsSync(parent)) refuse('PARENT_DIRECTORY_MISSING');
  let realParent;
  try {
    realParent = io.realpathSync(parent);
  } catch (_) {
    refuse('PARENT_REALPATH_FAILED');
  }
  if (realParent !== parent) refuse('PARENT_NOT_CANONICAL');
  verifyAncestors(parent, io);

  io.mkdirSync(dir, { mode: 0o700 });
  const createdStat = io.lstatSync(dir);
  if ((createdStat.mode & 0o777) !== 0o700) {
    io.chmodSync(dir, 0o700);
  }

  return { dir, created: true, existing: false };
}

function privateParent(file, io = fs) {
  if (!path.isAbsolute(file) || path.normalize(file) !== file) refuse('NON_CANONICAL_FILE_PATH');
  const parent = path.dirname(file);
  cliInputs.root(parent, io);
  const stat = io.lstatSync(parent);
  const uid = typeof process.getuid === 'function' ? process.getuid() : stat.uid;
  if (stat.uid !== uid || (stat.mode & 0o077)) refuse('PARENT_UNSAFE_PERMISSIONS');
  for (let directory = parent; ; directory = path.dirname(directory)) {
    const entry = io.lstatSync(directory);
    if (!entry.isDirectory() || (entry.uid !== 0 && entry.uid !== uid) || ((entry.mode & 0o022) && !(entry.mode & 0o1000))) {
      refuse('ANCESTOR_UNSAFE_PERMISSIONS');
    }
    if (directory === path.dirname(directory)) break;
  }
}

function writeArtifactFile({ filePath, content, io = fs }) {
  if (typeof filePath !== 'string' || !filePath || filePath.includes('\0')) refuse('INVALID_FILE_PATH');
  if (!path.isAbsolute(filePath) || path.normalize(filePath) !== filePath) refuse('NON_CANONICAL_FILE_PATH');

  // Enforce caller-private parent and safe ancestry guards
  privateParent(filePath, io);

  if (io.existsSync(filePath)) {
    const before = io.lstatSync(filePath);
    if (before.isSymbolicLink() || !before.isFile()) refuse('UNSAFE_FILE_NOT_REGULAR');
    const uid = typeof process.getuid === 'function' ? process.getuid() : before.uid;
    if (before.uid !== uid || (before.mode & 0o077) !== 0) refuse('UNSAFE_FILE_PERMISSIONS');
    if (io.realpathSync(filePath) !== filePath) refuse('UNSAFE_FILE_PATH_NOT_REAL');

    // Race protection: open with O_RDONLY | O_NOFOLLOW and check descriptor
    const fd = io.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      const stat = io.fstatSync(fd);
      if (stat.dev !== before.dev || stat.ino !== before.ino || !stat.isFile() ||
          stat.uid !== uid || (stat.mode & 0o077) !== 0 || stat.nlink !== 1) {
        refuse('UNSAFE_FILE_DESCRIPTOR');
      }
    } finally {
      io.closeSync(fd);
    }

    return { path: filePath, written: false, preserved: true };
  }

  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);
  const fd = io.openSync(filePath, flags, 0o600);
  try {
    const stat = io.fstatSync(fd);
    const uid = typeof process.getuid === 'function' ? process.getuid() : stat.uid;
    if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o077) !== 0) {
      refuse('UNSAFE_CREATED_FILE_DESCRIPTOR');
    }
    const buffer = Buffer.isBuffer(content) ? content : Buffer.from(typeof content === 'string' ? content : JSON.stringify(content, null, 2) + '\n', 'utf8');
    io.writeFileSync(fd, buffer);
    if (typeof io.fsyncSync === 'function') {
      io.fsyncSync(fd);
    }
  } finally {
    io.closeSync(fd);
  }

  return { path: filePath, written: true, preserved: false };
}

function buildDeployRequest(params) {
  const validated = cliInputs.request(params);
  return { ...validated };
}

function buildDeployBinding(params) {
  const validated = cliInputs.binding(params);
  return { ...validated };
}

const INERT_TEMPLATES = Object.freeze({
  deployRequest: Object.freeze({
    installation: '/PLACEHOLDER/INERT/INSTALLATION',
    stateDir: '/PLACEHOLDER/INERT/STATE_DIR',
    context: 'INERT_INVALID_CONTEXT',
    projectName: 'INERT_INVALID_PROJECT',
    composeFiles: ['docker-compose.yml'],
    healthUrl: 'https://placeholder.invalid/unminted',
    target: {
      ref: 'placeholder-inert-ref',
      platform: 'invalid/platform',
      version: 'invalid-version',
      revision: 'invalid-revision',
      dataFormat: 0
    }
  }),
  deployBinding: Object.freeze({
    stateDir: '/PLACEHOLDER/INERT/STATE_DIR',
    planHash: 'invalid-inert-plan-hash'
  }),
  deployAck: Object.freeze({
    scope: 'unminted-placeholder-scope',
    owner: {
      name: 'PLACEHOLDER_OWNER',
      sessionId: 'PLACEHOLDER_SESSION',
      attested: false
    },
    reviewer: {
      name: 'PLACEHOLDER_REVIEWER',
      sessionId: 'PLACEHOLDER_SESSION',
      attested: false
    },
    review: {
      path: '/PLACEHOLDER/INERT/REVIEW.json',
      sha256: 'invalid-inert-sha256'
    }
  }),
  localReview: Object.freeze({
    version: 0,
    policy: 'unminted-placeholder-policy',
    status: 'pending-unminted-template',
    disposition: 'needs-review',
    report: 'INERT_TEMPLATE_NO_APPROVAL_TOKEN',
    repo: 'placeholder/repo',
    head: 'invalid-head-oid',
    tree: 'invalid-tree-oid',
    baseOid: 'invalid-base-oid',
    fingerprint: 'invalid-fingerprint',
    runId: 'invalid-run-id',
    reviewerIdentity: 'PLACEHOLDER_REVIEWER',
    reviewerSession: 'PLACEHOLDER_SESSION',
    operatorIdentity: 'PLACEHOLDER_OPERATOR',
    operatorSession: 'PLACEHOLDER_SESSION',
    authorIdentity: 'PLACEHOLDER_AUTHOR',
    authorSession: 'PLACEHOLDER_SESSION'
  })
});

function scaffoldWorkspaceArtifacts({
  workspaceDir,
  deployRequest = null,
  deployBinding = null,
  includeTemplates = true,
  io = fs
} = {}) {
  let validatedRequest = null;
  if (deployRequest !== null) {
    validatedRequest = buildDeployRequest(deployRequest);
  }

  let validatedBinding = null;
  if (deployBinding !== null) {
    validatedBinding = buildDeployBinding(deployBinding);
  }

  const ws = initArtifactWorkspace({ dir: workspaceDir, io });

  const files = [];
  const preserved = [];

  function record(result) {
    if (result.written) files.push(result.path);
    if (result.preserved) preserved.push(result.path);
  }

  if (validatedRequest) {
    record(writeArtifactFile({
      filePath: path.join(workspaceDir, 'deploy-request.json'),
      content: validatedRequest,
      io
    }));
  }

  if (validatedBinding) {
    record(writeArtifactFile({
      filePath: path.join(workspaceDir, 'deploy-binding.json'),
      content: validatedBinding,
      io
    }));
  }

  if (includeTemplates) {
    record(writeArtifactFile({
      filePath: path.join(workspaceDir, 'deploy-request.template.json'),
      content: INERT_TEMPLATES.deployRequest,
      io
    }));
    record(writeArtifactFile({
      filePath: path.join(workspaceDir, 'deploy-binding.template.json'),
      content: INERT_TEMPLATES.deployBinding,
      io
    }));
    record(writeArtifactFile({
      filePath: path.join(workspaceDir, 'deploy-ack.template.json'),
      content: INERT_TEMPLATES.deployAck,
      io
    }));
    record(writeArtifactFile({
      filePath: path.join(workspaceDir, 'local-review.template.json'),
      content: INERT_TEMPLATES.localReview,
      io
    }));
  }

  return {
    workspaceDir: ws.dir,
    files,
    preserved,
    authority: false,
    readOnly: false
  };
}

module.exports = {
  initArtifactWorkspace,
  writeArtifactFile,
  buildDeployRequest,
  buildDeployBinding,
  INERT_TEMPLATES,
  scaffoldWorkspaceArtifacts
};
