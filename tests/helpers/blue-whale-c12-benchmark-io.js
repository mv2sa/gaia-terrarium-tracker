'use strict';

const defaultFs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { assessFutureAllocations } = require('../../lib/backup-capacity-preflight');
const { runBoundedCommand } = require('../../tools/blue-whale/bw-c20-synthetic-evaluation/safety');
const { fail } = require('./blue-whale-c12-benchmark-errors');
const { RESTIC_PINNED_SHA256 } = require('../../lib/backup-engine-restic');

const PROJECT_ROOT = path.resolve(__dirname, '../..');
const GiB = 1024 ** 3;
const same = (stat, pin) => stat.dev === pin.dev && stat.ino === pin.ino && stat.uid === pin.uid &&
  (stat.mode & 0o7777) === pin.mode;

function canonicalParent(value, fs) {
  try {
  if (typeof value !== 'string' || !path.isAbsolute(value) || path.resolve(value) !== value ||
      fs.realpathSync(value) !== value) throw fail('C12_PARENT_UNTRUSTED');
  let cursor = value;
  while (true) {
    const stat = fs.lstatSync(cursor);
    const stickyRoot = stat.uid === 0 && (stat.mode & 0o1000) !== 0;
    if (!stat.isDirectory() || stat.isSymbolicLink() ||
        (stat.uid !== 0 && stat.uid !== process.getuid()) || ((stat.mode & 0o022) && !stickyRoot)) {
      throw fail('C12_PARENT_UNTRUSTED');
    }
    if (cursor === '/') break;
    cursor = path.dirname(cursor);
  }
  if (fs.lstatSync(value).uid !== process.getuid()) throw fail('C12_PARENT_UNTRUSTED');
  return value;
  } catch (_) { throw fail('C12_PARENT_UNTRUSTED'); }
}

function captureCodeInputs(fs = defaultFs) {
  const files = new Set(Object.keys(require.cache));
  for (const relative of ['package-lock.json', 'tests/helpers/blue-whale-c12-corpus.py',
    'tests/helpers/blue-whale-c12-wait4.py']) files.add(path.join(PROJECT_ROOT, relative));
  const inputs = [];
  for (const filename of files) {
    let label;
    if (filename.startsWith(`${PROJECT_ROOT}/`)) label = path.relative(PROJECT_ROOT, filename);
    else {
      const marker = filename.indexOf('/node_modules/');
      if (marker < 0) continue;
      label = `dependency/${filename.slice(marker + 14)}`;
    }
    const bytes = fs.readFileSync(filename);
    inputs.push({ label, sha256: crypto.createHash('sha256').update(bytes).digest('hex') });
  }
  inputs.sort((a, b) => a.label.localeCompare(b.label));
  if (!inputs.length || inputs.length > 4096) throw fail('C12_IDENTITY_UNKNOWN');
  return inputs;
}

function hashTool(filename, restic, fs, hashing, maxBytes = 100 * 1024 ** 2) {
  const resolved = fs.realpathSync(filename);
  const before = fs.lstatSync(resolved);
  const regular = stat => stat.isFile() && !stat.isSymbolicLink() && Number.isSafeInteger(stat.size) &&
    stat.size > 0 && stat.size <= maxBytes && !(stat.mode & 0o022) &&
    (stat.uid === 0 || stat.uid === process.getuid());
  const unchanged = stat => regular(stat) && ['dev', 'ino', 'uid', 'mode', 'nlink', 'size', 'mtimeMs', 'ctimeMs']
    .every(key => stat[key] === before[key]);
  if (!regular(before)) throw fail('C12_IDENTITY_UNKNOWN');
  if (restic) {
    const parent = fs.lstatSync(path.dirname(resolved));
    if (resolved !== filename || before.uid !== process.getuid() || before.nlink !== 1 ||
        !(before.mode & 0o100) || !parent.isDirectory() || parent.uid !== process.getuid() ||
        (parent.mode & 0o7777) !== 0o700) throw fail('C12_IDENTITY_UNKNOWN');
  }
  const fd = fs.openSync(resolved, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    if (!unchanged(fs.fstatSync(fd))) throw fail('C12_IDENTITY_UNKNOWN');
    const hash = hashing.createHash('sha256');
    const buffer = Buffer.alloc(65536);
    let offset = 0;
    while (offset < before.size) {
      const read = fs.readSync(fd, buffer, 0, Math.min(buffer.length, before.size - offset), offset);
      if (!Number.isInteger(read) || read <= 0 || read > Math.min(buffer.length, before.size - offset)) {
        throw fail('C12_IDENTITY_UNKNOWN');
      }
      hash.update(buffer.subarray(0, read)); offset += read;
    }
    if (!unchanged(fs.fstatSync(fd)) || !unchanged(fs.lstatSync(resolved)) ||
        fs.realpathSync(filename) !== resolved) throw fail('C12_IDENTITY_UNKNOWN');
    const sha256 = hash.digest('hex');
    if (restic && sha256 !== RESTIC_PINNED_SHA256) throw fail('C12_IDENTITY_UNKNOWN');
    return { sha256, bytes: offset };
  } finally { fs.closeSync(fd); }
}

function createC12Infrastructure({ plan, limits, source }, dependencies = {}) {
  const fs = dependencies.fs || defaultFs;
  const commandRunner = dependencies.commandRunner || runBoundedCommand;
  const assess = dependencies.assess || assessFutureAllocations;
  const hashing = dependencies.crypto || crypto;
  const pins = [];
  const owned = new Map();
  const withheld = new WeakMap();
  let roots;
  function assertRoots() {
    for (const pin of pins) {
      if (pin.fd === null || !same(fs.fstatSync(pin.fd), pin) || !same(fs.lstatSync(pin.path), pin) ||
          fs.realpathSync(`/proc/self/fd/${pin.fd}`) !== pin.path) throw fail('C12_ROOT_CHANGED');
    }
  }
  function remember(filename, directory) {
    const observed = fs.lstatSync(filename);
    if ((directory ? !observed.isDirectory() : !observed.isFile()) || observed.uid !== process.getuid() ||
        (observed.mode & 0o7777) !== (directory ? 0o700 : 0o600) || observed.isSymbolicLink()) {
      throw fail('C12_ROOT_CHANGED');
    }
    const pin = { path: filename, dev: observed.dev, ino: observed.ino, uid: observed.uid,
      mode: observed.mode & 0o7777, directory, size: observed.size,
      mtimeMs: observed.mtimeMs, ctimeMs: observed.ctimeMs };
    owned.set(filename, pin);
    return pin;
  }
  function createRoots() {
    const archive = canonicalParent(plan.archiveParent, fs);
    const ssd = canonicalParent(plan.ssdParent, fs);
    const name = `bw-c12-${plan.runId}`;
    roots = { archiveRoot: path.join(archive, name), ssdRoot: path.join(ssd, name) };
    for (const filename of [roots.archiveRoot, roots.ssdRoot]) {
      fs.mkdirSync(filename, { mode: 0o700 });
      fs.chmodSync(filename, 0o700);
      const pin = remember(filename, true);
      pin.fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
      pins.push(pin);
    }
    assertRoots();
    return Object.freeze({ ...roots });
  }
  function mkdir(filename) {
    assertRoots();
    if (![roots.archiveRoot, roots.ssdRoot].some(root => path.dirname(filename) === root)) throw fail('C12_ROOT_CHANGED');
    fs.mkdirSync(filename, { mode: 0o700 }); fs.chmodSync(filename, 0o700);
    remember(filename, true);
    return filename;
  }
  function password(filename) {
    assertRoots();
    if (path.dirname(filename) !== roots.ssdRoot) throw fail('C12_ROOT_CHANGED');
    const fd = fs.openSync(filename, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY |
      fs.constants.O_NOFOLLOW, 0o600);
    try { fs.fchmodSync(fd, 0o600); fs.writeFileSync(fd, crypto.randomBytes(32).toString('hex')); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    remember(filename, false);
  }
  function availableMemory() {
    const text = fs.readFileSync('/proc/meminfo', 'utf8');
    const memory = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(text);
    const bytes = memory ? Number(memory[1]) * 1024 : NaN;
    if (!Number.isSafeInteger(bytes) || bytes < 0) throw fail('C12_MEMORY_RESERVE');
    return bytes;
  }
  async function capacity(checkBudget) {
    assertRoots();
    const maxSsd = limits.ssdBytes;
    const maxArchive = limits.archiveBytes;
    const ssd = await source.measureC12Allocation({ root: roots.ssdRoot, maxEntries: 200000 }, { checkBudget });
    const archive = await source.measureC12Allocation({ root: roots.archiveRoot, maxEntries: 200000 }, { checkBudget });
    if (ssd.allocatedBytes > maxSsd || archive.allocatedBytes > maxArchive) throw fail('C12_ALLOCATION_LIMIT');
    const sameDevice = fs.statSync(roots.ssdRoot).dev === fs.statSync(roots.archiveRoot).dev;
    const ssdReserve = sameDevice ? 0 : 12 * GiB;
    const allocations = [
      { id: 'ssd', targetPath: roots.ssdRoot,
        phases: { remaining: { kind: 'exact', bytes: Math.max(0, maxSsd - ssd.allocatedBytes) + ssdReserve } } },
      { id: 'archive', targetPath: roots.archiveRoot,
        phases: { remaining: { kind: 'exact', bytes: Math.max(0, maxArchive - archive.allocatedBytes) + 32 * GiB } } }
    ];
    const assessment = assess(allocations, { fs });
    if (assessment.status !== 'sufficient') throw fail(assessment.status === 'insufficient'
      ? 'C12_CAPACITY_INSUFFICIENT' : 'C12_CAPACITY_UNKNOWN');
    if (availableMemory() < 8 * GiB) throw fail('C12_MEMORY_RESERVE');
    return { status: assessment.status, ssdAllocatedBytes: ssd.allocatedBytes,
      archiveAllocatedBytes: archive.allocatedBytes, devicePools: assessment.pools.length,
      quotaScope: 'statfs observations; external quotas are not a hard-cap guarantee' };
  }
  function publish(leaf, record) {
    assertRoots();
    if (!/^[a-z0-9][a-z0-9.-]{0,63}$/.test(leaf)) throw fail('C12_REPORT_FAILED');
    const buffer = Buffer.from(JSON.stringify(record));
    if (buffer.length > 1024 * 1024) throw fail('C12_REPORT_FAILED');
    const root = pins[0];
    const temporary = `.${leaf}.${crypto.randomBytes(8).toString('hex')}.tmp`;
    const anchored = name => `/proc/self/fd/${root.fd}/${name}`;
    let fd = fs.openSync(anchored(temporary), fs.constants.O_CREAT | fs.constants.O_EXCL |
      fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, 0o600);
    let original;
    try {
      fs.fchmodSync(fd, 0o600); original = fs.fstatSync(fd);
      let written = 0;
      while (written < buffer.length) {
        const count = fs.writeSync(fd, buffer, written, buffer.length - written, written);
        if (!Number.isInteger(count) || count <= 0 || count > buffer.length - written) throw fail('C12_REPORT_FAILED');
        written += count;
      }
      fs.fsyncSync(fd);
      const closing = fd; fd = null; fs.closeSync(closing);
      assertRoots();
      fs.linkSync(anchored(temporary), anchored(leaf));
      const readFd = fs.openSync(anchored(leaf), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        const actual = fs.fstatSync(readFd);
        if (actual.dev !== original.dev || actual.ino !== original.ino || actual.uid !== process.getuid() ||
            (actual.mode & 0o7777) !== 0o600 || actual.size !== buffer.length || actual.nlink !== 2) throw fail('C12_REPORT_FAILED');
        const received = Buffer.alloc(buffer.length); let offset = 0;
        while (offset < received.length) {
          const count = fs.readSync(readFd, received, offset, received.length - offset, offset);
          if (!Number.isInteger(count) || count <= 0 || count > received.length - offset) throw fail('C12_REPORT_FAILED');
          offset += count;
        }
        if (!received.equals(buffer)) throw fail('C12_REPORT_FAILED');
      } finally { fs.closeSync(readFd); }
      const current = fs.lstatSync(anchored(temporary));
      if (current.dev !== original.dev || current.ino !== original.ino || !current.isFile()) throw fail('C12_REPORT_FAILED');
      fs.unlinkSync(anchored(temporary)); fs.fsyncSync(root.fd); assertRoots();
      return true;
    } finally { if (fd !== null) fs.closeSync(fd); }
  }
  async function captureBindings() {
    try {
    const tools = [];
    // Reject an unpinned or nonregular caller-selected binary before any subprocess or corpus generation.
    for (const [role, filename] of [['restic', plan.binaryPath], ['node', process.execPath],
      ['python', '/usr/bin/python3'], ['strace', '/usr/bin/strace'], ['prlimit', '/usr/bin/prlimit']]) {
      // The pinned Node 22.22.1 Linux x64 executable is 124,674,920 bytes, unlike
      // the small distro launcher. Only this role needs more than Restic's 100 MiB cap.
      const maxBytes = (role === 'node' ? 160 : 100) * 1024 ** 2;
      tools.push({ role, ...hashTool(filename, role === 'restic', fs, hashing, maxBytes) });
    }
    const inputs = captureCodeInputs(fs);
    const python = await commandRunner({ command: '/usr/bin/python3', args: ['-I', '-B', '-c',
      'import json,PIL,PIL._imaging;print(json.dumps({"version":PIL.__version__,"imaging":PIL._imaging.__file__}))'],
    cwd: PROJECT_ROOT, env: { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' }, timeoutMs: 10000, maxOutputBytes: 8192 });
    if (python.code !== 0 || python.truncated) throw fail('C12_IDENTITY_UNKNOWN');
    const pillow = JSON.parse(python.stdout);
    if (typeof pillow.version !== 'string' || typeof pillow.imaging !== 'string' ||
        !path.isAbsolute(pillow.imaging)) throw fail('C12_IDENTITY_UNKNOWN');
    const imaging = fs.realpathSync(pillow.imaging);
    if ((!imaging.startsWith('/usr/lib/') && !imaging.startsWith('/usr/local/lib/')) ||
        !/^_imaging[^/]*\.so$/.test(path.basename(imaging))) throw fail('C12_IDENTITY_UNKNOWN');
    const imagingHash = hashTool(imaging, false, fs, hashing).sha256;
    const value = { inputs, tools, nodeVersion: process.version,
      pillow: { version: pillow.version, imagingSha256: imagingHash }, pythonStdlibScope: 'not-hermetically-qualified' };
    return Object.freeze({ ...value, sha256: crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex') });
    } catch (_) { throw fail('C12_IDENTITY_UNKNOWN'); }
  }
  function retire(filenames) {
    assertRoots();
    for (const filename of filenames) {
      const pin = owned.get(filename);
      const current = fs.lstatSync(filename);
      if (!pin || !same(current, pin) || (!pin.directory && (current.nlink !== 1 ||
          current.size !== pin.size || current.mtimeMs !== pin.mtimeMs || current.ctimeMs !== pin.ctimeMs)) ||
          ![roots.archiveRoot, roots.ssdRoot].some(root => path.dirname(filename) === root)) throw fail('C12_CLEANUP_UNCERTAIN');
    }
    for (const filename of filenames) {
      assertRoots();
      const pin = owned.get(filename);
      if (!same(fs.lstatSync(filename), pin)) throw fail('C12_CLEANUP_UNCERTAIN');
      fs.rmSync(filename, { recursive: pin.directory, force: false }); owned.delete(filename);
    }
    assertRoots();
  }
  function withholdSource(sourceRoot, ordinal) {
    assertRoots();
    if (sourceRoot !== path.join(roots.archiveRoot, 'source') || ![1, 2].includes(ordinal)) throw fail('C12_ROOT_CHANGED');
    const observed = fs.lstatSync(sourceRoot);
    const sourcePin = { dev: observed.dev, ino: observed.ino, uid: observed.uid, mode: 0o700 };
    if (!observed.isDirectory() || !same(observed, sourcePin)) throw fail('C12_ROOT_CHANGED');
    const container = mkdir(path.join(roots.archiveRoot, `withheld-${ordinal}`));
    const hidden = path.join(container, 'source');
    fs.renameSync(sourceRoot, hidden);
    if (!same(fs.lstatSync(hidden), sourcePin)) throw fail('C12_ROOT_CHANGED');
    try { fs.lstatSync(sourceRoot); throw fail('C12_ROOT_CHANGED'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const token = Object.freeze({ sourceRoot, hidden, container });
    withheld.set(token, sourcePin);
    return token;
  }
  function restoreSource(token) {
    assertRoots();
    const pin = withheld.get(token);
    if (!pin || !same(fs.lstatSync(token.hidden), pin)) throw fail('C12_ROOT_CHANGED');
    try { fs.lstatSync(token.sourceRoot); throw fail('C12_ROOT_CHANGED'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    fs.renameSync(token.hidden, token.sourceRoot);
    if (!same(fs.lstatSync(token.sourceRoot), pin)) throw fail('C12_ROOT_CHANGED');
    withheld.delete(token);
  }
  function close() {
    let uncertain = false;
    for (const pin of [...pins].reverse()) {
      if (pin.fd === null) continue;
      const fd = pin.fd; pin.fd = null;
      try { fs.closeSync(fd); } catch (_) { uncertain = true; }
    }
    if (uncertain) throw fail('C12_CLEANUP_UNCERTAIN');
  }
  return Object.freeze({ createRoots, mkdir, password, capacity, publish, captureBindings, retire, close,
    assertRoots, withholdSource, restoreSource, availableMemory });
}

module.exports = { createC12Infrastructure, captureCodeInputs, canonicalParent };
