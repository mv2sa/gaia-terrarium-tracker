'use strict';

// Test-only pinned-object fixture. Synthetic historical acceptance/review/journal
// records exercise native joins but never represent production authority.

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFileSync, spawn } = require('child_process');
const { once } = require('events');
const { makeGit } = require('../../scripts/delivery/admin-acceptance-private');
const { createAdminStore, contentHash } = require('../../scripts/delivery/admin-store');
const { createSourceJournal } = require('../../scripts/delivery/source-journal');
const { createReservationCheckerReadScope } = require('../../scripts/delivery/release-reservation-v2-dependencies');
const { formatLedgerEntry, DUAL_IMAGE_REPOSITORIES } = require('../../lib/services/release-ledger');
const { PUBLIC_ROOT_ANCESTOR } = require('../../scripts/release-ci/release-source');
const { ALL_STAGE_COMMANDS, commandIdentity } = require('../../scripts/local-ci/command-manifest');
const { sourceIdentity } = require('../../scripts/local-ci/candidate-inputs');
const { captureCandidate: readOnlyCaptureCandidate } = require('../../scripts/local-ci/candidate-inputs');
const { resolveGateToolset } = require('../../scripts/local-ci/toolchain-inputs');
const { defaultToolRoot, MANIFESTS } = require('../../scripts/local-ci/toolset-profile');
const { bootId: currentBootId } = require('../../scripts/local-ci/gate-receipt');

const PROJECT_ROOT = path.resolve(__dirname, '../..');
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const MAX_SOURCE_INDEX_BYTES = 64 * 1024 * 1024;
const MAX_PINNED_BLOB_BYTES = 16 * 1024 * 1024;
const MAX_PINNED_BLOB_CACHE_BYTES = 256 * 1024 * 1024;
const MAX_PINNED_BLOB_OBJECTS = 8192;
let cachedBlobTree;
let cachedBlobBytes = 0;
const pinnedBlobCache = new Map();
const gitEnv = {
  PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Marcos Santanna', GIT_COMMITTER_NAME: 'Marcos Santanna',
  GIT_AUTHOR_EMAIL: '2573094+mv2sa@users.noreply.github.com',
  GIT_COMMITTER_EMAIL: '2573094+mv2sa@users.noreply.github.com'
};

function readIndexSnapshot(file) {
  const before = fs.lstatSync(file);
  if (!before.isFile() || before.isSymbolicLink() || before.uid !== process.getuid() ||
      (before.mode & 0o022) !== 0 || before.nlink !== 1 || before.size > MAX_SOURCE_INDEX_BYTES || fs.realpathSync(file) !== file) {
    throw new Error('Pinned v2 fixture source index is unsafe or exceeds its bound.');
  }
  const descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  let bytes;
  try {
    const opened = fs.fstatSync(descriptor);
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino ||
        opened.uid !== before.uid || opened.nlink !== 1 || opened.size !== before.size ||
        opened.mode !== before.mode) throw new Error('Pinned v2 fixture source index changed while opening.');
    if (!Number.isSafeInteger(opened.size) || opened.size < 0 || opened.size > MAX_SOURCE_INDEX_BYTES) {
      throw new Error('Pinned v2 fixture source index has an invalid size.');
    }
    const output = Buffer.alloc(opened.size + 1);
    let length = 0;
    while (length < output.length) {
      const count = fs.readSync(descriptor, output, length, output.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length !== opened.size || length > MAX_SOURCE_INDEX_BYTES) {
      throw new Error('Pinned v2 fixture source index changed while reading.');
    }
    const after = fs.fstatSync(descriptor);
    if (after.dev !== opened.dev || after.ino !== opened.ino || after.size !== opened.size ||
        after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs) {
      throw new Error('Pinned v2 fixture source index changed during read.');
    }
    bytes = output.subarray(0, length);
  } finally { fs.closeSync(descriptor); }
  const afterPath = fs.lstatSync(file);
  if (afterPath.dev !== before.dev || afterPath.ino !== before.ino || afterPath.size !== before.size ||
      afterPath.mtimeMs !== before.mtimeMs || afterPath.ctimeMs !== before.ctimeMs) {
    throw new Error('Pinned v2 fixture source index path changed during read.');
  }
  return { bytes, sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    identity: { dev: before.dev, ino: before.ino, uid: before.uid, nlink: before.nlink,
      size: before.size, mode: before.mode, mtimeMs: before.mtimeMs, ctimeMs: before.ctimeMs } };
}

function writePrivateIndex(file, bytes) {
  const descriptor = fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_EXCL |
    fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW, 0o600);
  try {
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600) {
      throw new Error('Private pinned source index has unsafe inode attributes.');
    }
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.writeSync(descriptor, bytes, offset, bytes.length - offset, null);
      if (!Number.isInteger(count) || count <= 0) throw new Error('Short write to private pinned source index.');
      offset += count;
    }
    fs.fsyncSync(descriptor);
  } finally { fs.closeSync(descriptor); }
}

function pinnedSourceTree(git, { cwd = PROJECT_ROOT, execFileSyncImpl = execFileSync } = {}) {
  cwd = path.resolve(cwd);
  if (fs.realpathSync(cwd) !== cwd || typeof execFileSyncImpl !== 'function') {
    throw new Error('Pinned v2 fixture working directory is unsafe.');
  }
  const index = path.resolve(cwd, git.text(['rev-parse', '--path-format=absolute', '--git-path', 'index']));
  const original = readIndexSnapshot(index);
  const privateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'release-reservation-v2-index-'));
  fs.chmodSync(privateRoot, 0o700);
  const privateStat = fs.lstatSync(privateRoot);
  const privateIndex = path.join(privateRoot, 'index');
  let tree;
  try {
    const assertPrivateRoot = () => {
      const current = fs.lstatSync(privateRoot);
      if (!current.isDirectory() || current.isSymbolicLink() || current.uid !== process.getuid() ||
          current.dev !== privateStat.dev || current.ino !== privateStat.ino ||
          (current.mode & 0o777) !== 0o700 || fs.realpathSync(privateRoot) !== privateRoot) {
        throw new Error('Private pinned source index root is unsafe.');
      }
    };
    assertPrivateRoot();
    writePrivateIndex(privateIndex, original.bytes);
    assertPrivateRoot();
    const runWithPrivateIndex = (selectedIndex, args, encoding = 'utf8') => {
      assertPrivateRoot();
      const result = execFileSyncImpl('/usr/bin/git',
        ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding,
          env: { ...gitEnv, GIT_OPTIONAL_LOCKS: '0', GIT_ATTR_NOSYSTEM: '1', GIT_INDEX_FILE: selectedIndex },
          maxBuffer: 256 * 1024 * 1024 });
      assertPrivateRoot();
      return encoding === null ? result : String(result);
    };
    const inspectPrivateIndex = selectedIndex => {
      // The ordinary view rejects even an empty intent-to-add path.
      runWithPrivateIndex(selectedIndex, ['diff', '--quiet']);
      const staged = runWithPrivateIndex(selectedIndex, ['ls-files', '--stage', '-v', '-z'], null);
      const output = runWithPrivateIndex(selectedIndex, ['write-tree']);
      const selectedTree = output.trim();
      if (!/^[a-f0-9]{40}$/.test(selectedTree)) throw new Error('Pinned v2 fixture tree identity is malformed.');
      return { staged, tree: selectedTree };
    };
    const firstView = inspectPrivateIndex(privateIndex);
    tree = firstView.tree;
    const final = readIndexSnapshot(index);
    assertPrivateRoot();
    if (final.sha256 !== original.sha256 || JSON.stringify(final.identity) !== JSON.stringify(original.identity)) {
      if (final.identity.dev !== original.identity.dev || final.identity.mode !== original.identity.mode) {
        throw new Error('Pinned v2 fixture source index trust attributes changed.');
      }
      const finalPrivateIndex = path.join(privateRoot, 'index-final');
      assertPrivateRoot();
      writePrivateIndex(finalPrivateIndex, final.bytes);
      assertPrivateRoot();
      const finalView = inspectPrivateIndex(finalPrivateIndex);
      if (!firstView.staged.equals(finalView.staged) || firstView.tree !== finalView.tree) {
        throw new Error('Pinned v2 fixture source index staged view changed during tree capture.');
      }
      const stable = readIndexSnapshot(index);
      assertPrivateRoot();
      if (stable.sha256 !== final.sha256 || JSON.stringify(stable.identity) !== JSON.stringify(final.identity)) {
        throw new Error('Pinned v2 fixture source index remained unstable during equivalence proof.');
      }
    }
  } finally {
    const current = fs.lstatSync(privateRoot);
    if (current.dev !== privateStat.dev || current.ino !== privateStat.ino || fs.realpathSync(privateRoot) !== privateRoot) {
      throw new Error('Private pinned source index ownership changed before cleanup.');
    }
    fs.rmSync(privateRoot, { recursive: true });
  }
  return { git, tree };
}

let cachedSourceSnapshot;
function sourceSnapshot() {
  const sourceGit = makeGit(PROJECT_ROOT);
  const pinned = pinnedSourceTree(sourceGit);
  const tree = pinned.tree;
  if (cachedSourceSnapshot?.tree === tree) return cachedSourceSnapshot;
  if (cachedBlobTree !== tree) {
    pinnedBlobCache.clear();
    cachedBlobTree = tree;
    cachedBlobBytes = 0;
  }
  const scope = createReservationCheckerReadScope(sourceGit);
  const observed = scope.readClosure(tree);
  const derived = {
    closure: JSON.parse(JSON.stringify(observed.closure)),
    manifest: new Map(Array.from(observed.manifest, ([file, entry]) => [file, { ...entry }]))
  };
  if (derived.closure.entries.length > 1024) throw new Error('Pinned v2 fixture manifest exceeds its fixed entry bound.');
  const requiredEntries = new Map(derived.closure.entries.map(entry => [entry.path, entry]));
  const extraPaths = [...MANIFESTS, ...(derived.closure.optionalConfig.present ? ['.npmrc'] : [])];
  for (const file of extraPaths) {
    const entry = derived.manifest.get(file);
    if (!entry) throw new Error('Pinned v2 fixture lacks an explicitly required manifest.');
    requiredEntries.set(file, entry);
  }
  if (requiredEntries.size > MAX_PINNED_BLOB_OBJECTS) throw new Error('Pinned v2 fixture source exceeds its object bound.');
  for (const entry of requiredEntries.values()) readPinnedBlob(scope.git, tree, entry);
  const git = {
    text: args => sourceGit.text(args),
    nulText: args => sourceGit.nulText(args),
    buffer: args => {
      if (args[0] !== 'cat-file' || args[1] !== 'blob' || !/^[a-f0-9]{40}$/.test(args[2] || '')) {
        throw new Error('Pinned fixture accepts only exact Git blob reads.');
      }
      return readPinnedBlob(sourceGit, tree, { type: 'blob', mode: '100644', oid: args[2] });
    }
  };
  const required = require('../../scripts/delivery/release-reservation-v2-dependencies').PRODUCTION_ROOTS;
  for (const file of required) {
    if (!derived.closure.entries.some(entry => entry.path === file)) {
      throw new Error(`Pinned v2 fixture tree is missing required implementation leaf: ${file}`);
    }
  }
  cachedSourceSnapshot = { git, tree, manifest: derived.manifest, closure: derived.closure };
  return cachedSourceSnapshot;
}

function readPinnedBlob(git, tree, entry) {
  if (!entry || entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode) ||
      !/^[a-f0-9]{40}$/.test(entry.oid || '')) throw new Error('Pinned fixture object identity is unsafe.');
  const cacheKey = `${tree}\0${entry.oid}`;
  const cached = pinnedBlobCache.get(cacheKey);
  if (cached) return Buffer.from(cached);
  const bytes = git.buffer(['cat-file', 'blob', entry.oid]);
  if (!Buffer.isBuffer(bytes) || bytes.length > MAX_PINNED_BLOB_BYTES ||
      cachedBlobBytes + bytes.length > MAX_PINNED_BLOB_CACHE_BYTES) {
    throw new Error('Pinned fixture Git blob cache exceeded its fixed byte bound.');
  }
  const oid = crypto.createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  if (oid !== entry.oid) throw new Error('Pinned fixture blob failed its Git object identity check.');
  pinnedBlobCache.set(cacheKey, Buffer.from(bytes));
  cachedBlobBytes += bytes.length;
  return Buffer.from(bytes);
}

function writeTrackedFile(cwd, item, git, tree, createdDirectories) {
  const target = path.join(cwd, item.path);
  const missing = [];
  for (let directory = path.dirname(target); directory !== cwd && !createdDirectories.has(directory);
    directory = path.dirname(directory)) missing.push(directory);
  for (const directory of missing.reverse()) {
    if (!fs.existsSync(directory)) fs.mkdirSync(directory, { mode: 0o700 });
    createdDirectories.add(directory);
  }
  fs.writeFileSync(target, readPinnedBlob(git, tree, item), { mode: item.mode === '100755' ? 0o755 : 0o644 });
}

function preparedInterpreterToolRoot() {
  const local = defaultToolRoot(PROJECT_ROOT);
  if (fs.existsSync(path.join(local, 'ready.json'))) return local;
  const root = path.resolve(process.execPath, '../../..');
  if (path.join(root, 'node/bin/node') !== process.execPath) {
    throw new Error('Native v2 fixture requires the prepared interpreter or a local prepared toolset.');
  }
  // This is only a locator. resolveGateToolset still admits all current bytes,
  // ownership, manifests and runtime inputs before any native profile executes.
  return root;
}

function readRegularNoFollow(file, maxBytes) {
  const before = fs.lstatSync(file);
  if (!before.isFile() || before.isSymbolicLink() || fs.realpathSync(file) !== file ||
      before.uid !== process.getuid() || before.nlink !== 1 ||
      !Number.isSafeInteger(before.size) || before.size < 0 || before.size > maxBytes) {
    throw new Error('Native fixture manifest source is unsafe or exceeds its bound.');
  }
  const descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  let bytes;
  try {
    const opened = fs.fstatSync(descriptor);
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino ||
        opened.mode !== before.mode || opened.size !== before.size ||
        opened.uid !== before.uid || opened.nlink !== 1) {
      throw new Error('Native fixture manifest source changed while opening.');
    }
    const output = Buffer.alloc(opened.size + 1);
    let length = 0;
    while (length < output.length) {
      const count = fs.readSync(descriptor, output, length, output.length - length, null);
      if (!count) break;
      length += count;
    }
    bytes = output.subarray(0, length);
    const after = fs.fstatSync(descriptor);
    if (bytes.length !== opened.size || after.dev !== opened.dev || after.ino !== opened.ino ||
        after.uid !== opened.uid || after.nlink !== 1 ||
        after.mode !== opened.mode || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs ||
        after.ctimeMs !== opened.ctimeMs) throw new Error('Native fixture manifest source changed while reading.');
  } finally { fs.closeSync(descriptor); }
  const afterPath = fs.lstatSync(file);
  if (afterPath.dev !== before.dev || afterPath.ino !== before.ino || afterPath.mode !== before.mode ||
      afterPath.uid !== before.uid || afterPath.nlink !== 1 ||
      afterPath.size !== before.size || afterPath.mtimeMs !== before.mtimeMs ||
      afterPath.ctimeMs !== before.ctimeMs || fs.realpathSync(file) !== file) {
    throw new Error('Native fixture manifest path changed while reading.');
  }
  return { bytes, mode: before.mode & 0o7777 };
}

function readGitLocator(file, maxBytes = 4096) {
  const { bytes } = readRegularNoFollow(file, maxBytes);
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) throw new Error('Native fixture Git locator is not UTF-8.');
  const line = text.endsWith('\n') ? text.slice(0, -1) : text;
  if (!line || line.includes('\n') || line.includes('\r')) throw new Error('Native fixture Git locator is malformed.');
  return line;
}

function ownerWorktreeForToolRoot(toolRoot) {
  const selected = path.resolve(toolRoot);
  if (fs.realpathSync(selected) !== selected || path.basename(selected) !== 'ex02-toolset') {
    throw new Error('Native fixture toolset root is not canonical.');
  }
  let localRoot = null;
  try { localRoot = fs.realpathSync(defaultToolRoot(PROJECT_ROOT)); } catch (_) { /* Resolve a fallback through its Git directory. */ }
  if (localRoot === selected) return fs.realpathSync(PROJECT_ROOT);

  const gitDir = path.dirname(selected);
  if (fs.realpathSync(gitDir) !== gitDir || !fs.statSync(gitDir).isDirectory()) {
    throw new Error('Native fixture toolset Git directory is not canonical.');
  }
  let ownerRoot;
  if (path.basename(gitDir) === '.git') {
    ownerRoot = path.dirname(gitDir);
    if (fs.realpathSync(path.join(ownerRoot, '.git')) !== gitDir) {
      throw new Error('Native fixture main worktree binding is invalid.');
    }
  } else {
    const worktreeGitFile = path.resolve(gitDir, readGitLocator(path.join(gitDir, 'gitdir')));
    if (fs.realpathSync(worktreeGitFile) !== worktreeGitFile) {
      throw new Error('Native fixture linked-worktree marker is not canonical.');
    }
    ownerRoot = path.dirname(worktreeGitFile);
    if (fs.realpathSync(ownerRoot) !== ownerRoot) throw new Error('Native fixture worktree root is not canonical.');
    const marker = readGitLocator(worktreeGitFile);
    const match = /^gitdir:\s*(.+)$/.exec(marker);
    if (!match || fs.realpathSync(path.resolve(ownerRoot, match[1])) !== gitDir) {
      throw new Error('Native fixture linked-worktree Git binding is invalid.');
    }
  }
  if (fs.realpathSync(defaultToolRoot(ownerRoot)) !== selected) {
    throw new Error('Native fixture toolset does not identify its source worktree.');
  }
  return ownerRoot;
}

function gitBlobOid(bytes) {
  return crypto.createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

function chmodRegularNoFollow(file, mode) {
  const before = fs.lstatSync(file);
  if (!before.isFile() || before.isSymbolicLink() || fs.realpathSync(file) !== file) {
    throw new Error('Native fixture manifest destination is unsafe.');
  }
  const descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const opened = fs.fstatSync(descriptor);
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.mode !== before.mode) {
      throw new Error('Native fixture manifest destination changed while opening.');
    }
    fs.fchmodSync(descriptor, mode);
    if ((fs.fstatSync(descriptor).mode & 0o7777) !== mode) {
      throw new Error('Native fixture manifest mode projection failed.');
    }
  } finally { fs.closeSync(descriptor); }
  const after = fs.lstatSync(file);
  if (after.dev !== before.dev || after.ino !== before.ino || !after.isFile() || after.isSymbolicLink() ||
      (after.mode & 0o7777) !== mode || fs.realpathSync(file) !== file) {
    throw new Error('Native fixture manifest mode projection changed its path.');
  }
}

function projectQualifiedManifestModes(fixtureRoot, toolRoot, pinnedManifest) {
  if (!Array.isArray(MANIFESTS) || MANIFESTS.length !== 6 || new Set(MANIFESTS).size !== MANIFESTS.length) {
    throw new Error('Native fixture manifest inventory changed.');
  }
  const ownerRoot = ownerWorktreeForToolRoot(toolRoot);
  for (const name of MANIFESTS) {
    const pin = pinnedManifest.get(name);
    if (!pin || pin.type !== 'blob' || !['100644', '100755'].includes(pin.mode) ||
        !/^[a-f0-9]{40}$/.test(pin.oid || '')) throw new Error('Native fixture manifest is not pinned in its source tree.');
    const ownerPath = path.join(ownerRoot, name), fixturePath = path.join(fixtureRoot, name);
    const owner = readRegularNoFollow(ownerPath, MAX_PINNED_BLOB_BYTES);
    const fixture = readRegularNoFollow(fixturePath, MAX_PINNED_BLOB_BYTES);
    const modeClass = mode => mode & 0o111 ? '100755' : '100644';
    if (gitBlobOid(owner.bytes) !== pin.oid || gitBlobOid(fixture.bytes) !== pin.oid ||
        !owner.bytes.equals(fixture.bytes) || modeClass(owner.mode) !== pin.mode || modeClass(fixture.mode) !== pin.mode) {
      throw new Error('Native fixture manifest differs from its pinned owner bytes or executable mode.');
    }
    chmodRegularNoFollow(fixturePath, owner.mode);
    const projected = readRegularNoFollow(fixturePath, MAX_PINNED_BLOB_BYTES);
    if (projected.mode !== owner.mode || gitBlobOid(projected.bytes) !== pin.oid ||
        !projected.bytes.equals(owner.bytes)) throw new Error('Native fixture manifest projection differs from its owner.');
  }
}

function makeFixture({ historicalAgeMs = 0, omitProductionLeaf, fullTree = false, nativeRuntime = false,
  nativeToolRoot, baseMutation } = {}) {
  const sourceFiles = sourceSnapshot();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-reservation-v2-'));
  const cwd = path.join(root, 'repo');
  fs.mkdirSync(cwd, { mode: 0o700 });
  const gitRaw = (args, { encoding = 'utf8', input } = {}) => execFileSync('/bin/sh', [
    '-c', 'umask 022; exec "$@"', 'release-reservation-v2-fixture-git', '/usr/bin/git', ...args
  ], {
    cwd, encoding, input, maxBuffer: 256 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'], env: gitEnv
  });
  const git = args => String(gitRaw(args)).trim();
  const pinnedOids = new Set(sourceFiles.closure.entries.map(entry => entry.oid));
  const fixtureBlobCache = new Map();
  let fixtureBlobBytes = 0;
  function gitImpl(_cwd, args) {
    if (args[0] === 'cat-file' && args[1] === 'blob') {
      const oid = args[2], key = `${sourceFiles.tree}\0${oid}`;
      if (fixtureBlobCache.has(key)) return Buffer.from(fixtureBlobCache.get(key));
      const bytes = pinnedOids.has(oid)
        ? sourceFiles.git.buffer(['cat-file', 'blob', oid])
        : gitRaw(args, { encoding: null });
      if (!Buffer.isBuffer(bytes) || bytes.length > MAX_PINNED_BLOB_BYTES ||
          fixtureBlobBytes + bytes.length > MAX_PINNED_BLOB_CACHE_BYTES ||
          crypto.createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex') !== oid) {
        throw new Error('Temporary fixture Git blob failed its fixed object bound or identity.');
      }
      fixtureBlobCache.set(key, Buffer.from(bytes));
      fixtureBlobBytes += bytes.length;
      return Buffer.from(bytes);
    }
    return gitRaw(args, { encoding: 'utf8' });
  }
  git(['init', '-b', 'master']);
  git(['remote', 'add', 'origin', 'https://github.com/owner/repo.git']);
  let baseCommit;
  if (fullTree) {
    const pack = execFileSync('/bin/sh', [
      '-c', 'umask 022; exec "$@"', 'release-reservation-v2-fixture-pack', '/usr/bin/git',
      'pack-objects', '--stdout', '--revs'
    ], { cwd: PROJECT_ROOT, encoding: null, input: `${sourceFiles.tree}\n${PUBLIC_ROOT_ANCESTOR}\n`, maxBuffer: 256 * 1024 * 1024, env: gitEnv });
    gitRaw(['index-pack', '--stdin'], { encoding: null, input: pack });
    git(['read-tree', '--reset', sourceFiles.tree]);
    git(['checkout-index', '-a']);
    const addedLedger = !fs.existsSync(path.join(cwd, 'release-ledger.jsonl'));
    if (addedLedger) {
      const initialLedger = `${formatLedgerEntry({ version: '1.0.0', revision: '0'.repeat(40),
        reserved_at: '2026-01-01T00:00:00Z', reserved_by: 'fixture' })}\n`;
      fs.writeFileSync(path.join(cwd, 'release-ledger.jsonl'), initialLedger, { mode: 0o644 });
      git(['add', 'release-ledger.jsonl']);
    }
    baseMutation?.({ cwd, git, fsImpl: fs });
    git(['add', '-A']);
    const baseTree = git(['write-tree']);
    if (!baseMutation && !addedLedger && baseTree !== sourceFiles.tree) {
      throw new Error('Pinned full-tree fixture changed while materializing Git objects.');
    }
    baseCommit = git(['commit-tree', baseTree, '-p', PUBLIC_ROOT_ANCESTOR, '-m', 'fixture qualification base']);
    git(['update-ref', 'refs/heads/master', baseCommit]);
    git(['symbolic-ref', 'HEAD', 'refs/heads/master']);
  } else {
    const createdDirectories = new Set([cwd]);
    for (const item of sourceFiles.closure.entries) {
      if (item.path === omitProductionLeaf) continue;
      writeTrackedFile(cwd, item, sourceFiles.git, sourceFiles.tree, createdDirectories);
    }
    const optional = sourceFiles.closure.optionalConfig;
    if (optional.present && !sourceFiles.closure.entries.some(entry => entry.path === '.npmrc')) {
      writeTrackedFile(cwd, sourceFiles.manifest.get('.npmrc'), sourceFiles.git, sourceFiles.tree, createdDirectories);
    }
    const initialLedger = `${formatLedgerEntry({ version: '1.0.0', revision: '0'.repeat(40),
      reserved_at: '2026-01-01T00:00:00Z', reserved_by: 'fixture' })}\n`;
    fs.writeFileSync(path.join(cwd, 'release-ledger.jsonl'), initialLedger, { mode: 0o644 });
    git(['add', '-A']);
    git(['commit', '-m', 'fixture qualification base']);
    baseCommit = git(['rev-parse', 'HEAD']);
  }
  git(['update-ref', 'refs/remotes/origin/master', baseCommit]);
  git(['checkout', '-b', 'source-feature']);
  const rootSourceFile = path.join(cwd, 'tests/fixtures/release-reservation-v2-source.txt');
  if (fs.existsSync(rootSourceFile)) throw new Error('Pinned fixture tree already owns its reserved synthetic source path.');
  fs.mkdirSync(path.dirname(rootSourceFile), { recursive: true, mode: 0o700 });
  fs.writeFileSync(rootSourceFile, 'historically reviewed source\n', { mode: 0o644 });
  git(['add', 'tests/fixtures/release-reservation-v2-source.txt']);
  git(['commit', '-m', 'reviewed application source']);
  const sourceHead = git(['rev-parse', 'HEAD']);
  const sourceTree = git(['rev-parse', 'HEAD^{tree}']);
  const sourceCommit = git(['commit-tree', sourceTree, '-p', baseCommit, '-m', 'registered squash F']);
  const gitDir = git(['rev-parse', '--absolute-git-dir']);
  const commonDir = git(['rev-parse', '--path-format=absolute', '--git-common-dir']);
  git(['update-ref', 'refs/remotes/origin/master', sourceCommit]);
  git(['checkout', '-B', 'admin-reservation', sourceCommit]);
  const rootStartedAt = Date.now() - historicalAgeMs - 10000;
  const rootEndedAt = rootStartedAt + 1000;
  const boot = crypto.randomUUID();
  const rootRunId = crypto.randomUUID();
  const source = sourceIdentity(cwd);
  const selectedToolRoot = nativeRuntime ? nativeToolRoot || preparedInterpreterToolRoot() : null;
  if (nativeRuntime) projectQualifiedManifestModes(cwd, selectedToolRoot, sourceFiles.manifest);
  // The native control injects only the already-prepared root location. The
  // original captureCandidate and read-only resolveGateToolset policies run intact.
  const captureNative = () => readOnlyCaptureCandidate({ cwd, resolveToolset: captureOptions =>
    resolveGateToolset({ ...captureOptions, toolRoot: selectedToolRoot }) });
  function captureCandidateImpl() {
    if (nativeRuntime) return captureNative();
    const currentSource = sourceIdentity(cwd);
    const fields = {
      head: git(['rev-parse', 'HEAD^{commit}']),
      candidateTree: currentSource.candidateTree,
      comparisonBase: git(['rev-parse', 'refs/remotes/origin/master^{commit}']),
      sourceDigest: currentSource.sourceDigest,
      policyDigest: currentComponents.policyDigest,
      dependencyDigest: currentComponents.dependencyDigest,
      toolchainDigest: currentComponents.toolchainDigest,
      environmentDigest: currentComponents.environmentDigest
    };
    return { ...fields, fingerprint: sha(JSON.stringify(fields)),
      execution: { git: '/usr/bin/git', docker: '/usr/bin/docker' }, environment: { PATH: '/usr/bin:/bin' } };
  }
  const admittedRootCandidate = nativeRuntime ? captureCandidateImpl() : null;
  const components = {
    sourceDigest: source.sourceDigest,
    policyDigest: admittedRootCandidate?.policyDigest || sha('historical-policy'),
    dependencyDigest: admittedRootCandidate?.dependencyDigest || sha('historical-installed-dependencies'),
    toolchainDigest: sha('historical-toolchain'),
    environmentDigest: sha('historical-environment')
  };
  const currentComponents = {
    ...components,
    toolchainDigest: admittedRootCandidate?.toolchainDigest || sha('admitted-current-toolchain'),
    environmentDigest: admittedRootCandidate?.environmentDigest || sha('admitted-current-environment')
  };
  const fingerprint = sha(JSON.stringify({ rootRunId, sourceHead, sourceTree, baseCommit, components }));
  const receipt = {
    version: 1,
    status: 'passed',
    runId: rootRunId,
    fingerprint,
    candidateTree: sourceTree,
    ...components,
    comparisonBase: baseCommit,
    startedAt: rootStartedAt,
    endedAt: rootEndedAt,
    bootId: boot,
    commands: ALL_STAGE_COMMANDS.map(commandIdentity).map(id => ({ id, status: 'pass' }))
  };
  const review = {
    version: 1,
    policy: 'local-independent-v1',
    status: 'terminal',
    disposition: 'approve',
    report: 'Reviewed the exact application source and delivery requirements.',
    repo: 'owner/repo',
    head: sourceHead,
    tree: sourceTree,
    baseOid: baseCommit,
    fingerprint,
    runId: rootRunId,
    reviewerIdentity: 'reviewer-user',
    reviewerSession: 'reviewer-session',
    operatorIdentity: 'operator-user',
    operatorSession: 'operator-session',
    authorIdentity: 'author-user',
    authorSession: 'author-session'
  };
  const reviewBytes = Buffer.from(JSON.stringify(review));
  const reviewSha256 = sha(reviewBytes);
  const store = createAdminStore({ cwd, commonDir });
  const journal = createSourceJournal({ cwd, commonDir });

  function registerRootAnchor() {
    const operation = journal.begin('merge', {
      repo: 'owner/repo', head: sourceHead, tree: sourceTree, branch: 'source-feature', base: 'master', baseOid: baseCommit
    }, 40, 'historical-root-source-merge', {
      runId: rootRunId, fingerprint, candidateTree: sourceTree, comparisonBase: baseCommit
    }, { policy: 'local-independent-v1', artifactDigest: reviewSha256 });
    operation.intent();
    operation.response({ number: 40 });
    operation.verification({ mergedTree: sourceTree });
    operation.finish('verified', { mergedCommit: sourceCommit, mergedTree: sourceTree, parent: baseCommit });
    operation.close();
    const body = {
      version: 1,
      kind: 'delivery-admin-anchor',
      mergeOperationId: operation.operationId,
      sourceCommit,
      sourceTree,
      baseOid: baseCommit,
      repo: 'owner/repo',
      branch: 'source-feature',
      base: 'master',
      rootReceipt: {
        receiptSha256: sha(JSON.stringify(receipt)),
        rawReceipt: JSON.stringify(receipt),
        startedAt: receipt.startedAt,
        endedAt: receipt.endedAt,
        runId: rootRunId,
        bootId: boot,
        fingerprint,
        head: sourceHead,
        candidateTree: sourceTree,
        comparisonBase: baseCommit,
        ...components
      },
      sourceAcceptance: { runId: rootRunId, fingerprint, candidateTree: sourceTree, comparisonBase: baseCommit },
      review: {
        artifactSha256: reviewSha256,
        artifactContents: reviewBytes.toString('utf8'),
        reviewerIdentity: review.reviewerIdentity,
        reviewerSession: review.reviewerSession,
        operatorIdentity: review.operatorIdentity,
        operatorSession: review.operatorSession,
        authorIdentity: review.authorIdentity,
        authorSession: review.authorSession
      },
      proof: {
        repo: 'owner/repo', head: sourceHead, tree: sourceTree, branch: 'source-feature', base: 'master',
        baseOid: baseCommit, number: 40, mergedCommit: sourceCommit, mergedTree: sourceTree, parent: baseCommit
      },
      originContext: {
        cwd: path.join(root, 'retired-origin', operation.operationId),
        gitDir: path.join(root, 'retired-origin', 'git-dir'),
        commonDir,
        bootId: boot,
        createdAt: rootStartedAt + 2000
      }
    };
    const anchor = { anchorId: contentHash(body), ...body };
    store.writeAnchor(anchor);
    return anchor;
  }

  const anchor = registerRootAnchor();
  let candidate = null;
  const state = { runnerCalls: 0, modes: [], availabilityCalls: 0, remoteCalls: [], cleanupCalls: 0 };

  function commitReservation(version = '1.0.1') {
    git(['checkout', '-B', 'admin-reservation', sourceCommit]);
    git(['update-ref', 'refs/remotes/origin/master', sourceCommit]);
    const entry = {
      version,
      revision: sourceCommit,
      reserved_at: '2026-01-02T00:00:00Z',
      reserved_by: 'fixture-operator'
    };
    fs.appendFileSync(path.join(cwd, 'release-ledger.jsonl'), `${formatLedgerEntry(entry)}\n`);
    git(['add', 'release-ledger.jsonl']);
    git(['commit', '-m', `reserve ${version}`]);
    candidate = { head: git(['rev-parse', 'HEAD']), tree: git(['rev-parse', 'HEAD^{tree}']), entry };
    return candidate;
  }

  const availability = ({ version, revision, now, boot: currentBoot }) => {
    state.availabilityCalls++;
    return {
      version: 1,
      releaseVersion: version,
      releaseRevision: revision,
      checkedAt: now(),
      boot: currentBoot,
      gitTagExists: false,
      imageResults: DUAL_IMAGE_REPOSITORIES.map(repositoryName => ({ repository: repositoryName, exists: false }))
    };
  };

  async function snapshotImpl() {
    const directory = path.join(root, `snapshot-${crypto.randomUUID()}`);
    const checkout = path.join(directory, 'checkout');
    fs.mkdirSync(checkout, { recursive: true, mode: 0o700 });
    return {
      cwd: checkout,
      verify: () => true,
      cleanup: () => { state.cleanupCalls++; fs.rmSync(directory, { recursive: true, force: true }); }
    };
  }

  async function runSnapshotProcessImpl(request) {
    state.runnerCalls++;
    state.modes.push(request.mode);
    const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], {
      detached: true, stdio: ['pipe', 'ignore', 'ignore']
    });
    const release = request.registerConsumer({ pid: child.pid });
    child.stdin.end();
    await once(child, 'close');
    release();
    return {
      acceptanceClass: request.adminBinding.acceptanceClass,
      commands: [...request.adminBinding.commands],
      results: request.adminBinding.commands.map(id => ({
        id, status: 'pass', exitCode: 0, signal: null, durationMs: 1
      })),
      wallTimeMs: request.adminBinding.commands.length,
      fullRun: false,
      receiptPublished: false,
      authority: false
    };
  }

  const readRemote = async request => {
    state.remoteCalls.push(request);
    if (request.method !== 'GET' || request.endpoint !== 'repos/owner/repo/git/ref/heads/master') {
      throw new Error('fixture permits only the fresh master GET');
    }
    return { object: { sha: sourceCommit } };
  };

  function baseOptions(extra = {}) {
    return {
      cwd,
      applicationAnchorId: anchor.anchorId,
      fsImpl: fs,
      captureCandidateImpl,
      snapshotImpl,
      runSnapshotProcessImpl,
      checkAvailabilityImpl: availability,
      readRemote,
      now: () => Date.now(),
      bootIdImpl: currentBootId,
      ...extra
    };
  }

  function registerAlternateRoot() {
    const original = registerRootAnchor();
    return original;
  }

  return {
    root,
    cwd,
    gitDir,
    commonDir,
    baseCommit,
    sourceCommit,
    sourceTree,
    sourceHead,
    rootStartedAt,
    rootRunId,
    rootBoot: boot,
    rootReceipt: receipt,
    rootReview: review,
    components,
    currentComponents,
    anchor,
    store,
    journal,
    closure: sourceFiles.closure,
    state,
    git,
    makeGit: () => makeGit(cwd, gitImpl),
    gitImpl,
    commitReservation,
    get candidate() { return candidate; },
    captureCandidateImpl,
    availability,
    snapshotImpl,
    runSnapshotProcessImpl,
    readRemote,
    baseOptions,
    registerAlternateRoot,
    sha
  };
}

function caught(promise) {
  return promise.then(() => null, error => error);
}

module.exports = { makeFixture, pinnedSourceTree, caught };
