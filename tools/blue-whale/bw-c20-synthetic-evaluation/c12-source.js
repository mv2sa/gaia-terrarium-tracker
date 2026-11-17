'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const { runBoundedCommand } = require('./safety');

const HELPER = path.resolve(__dirname, '../../../tests/helpers/blue-whale-c12-corpus.py');
const MAX_DAYS = 365;
const DEFAULT_LIMITS = Object.freeze({ maxPayloadEntries: 17000, maxFileBytes: 2 * 1024 * 1024,
  maxTotalBytes: 20 * 1024 ** 3 });
const roots = new Map();
const created = new Map();
const SAFE_CODES = new Set(['INVALID_SPEC', 'INVALID_LIMITS', 'INVALID_DAYS', 'ROOT_INVALID',
  'IDENTITY_DRIFT', 'GENERATOR_FAILED', 'INVALID_DEPENDENCY', 'INVALID_CALIBRATION', 'ENTRY_QUOTA',
  'RUNROOT_INVALID', 'ROOT_COLLISION', 'QUOTA_EXCEEDED', 'FILE_INVALID', 'INVALID_PATH', 'FILE_DRIFT',
  'EXTRA_ENTRY', 'MEMBERSHIP_MISMATCH', 'INVALID_EXPECTATIONS', 'CONTENT_MISMATCH', 'OWNERSHIP_UNKNOWN',
  'WRITE_FAILED', 'FD_CLOSE_FAILED', 'TARGET_DRIFT', 'DIRECTORY_INVALID', 'DIRECTORY_FAILED',
  'RESET_OWNERSHIP_MISMATCH', 'RESET_FAILED', 'NONREGULAR', 'COUNTER_OVERFLOW', 'IO_FAILED',
  'BUDGET_EXCEEDED', 'APPEND_PENDING'].map(code => `C12_SOURCE_${code}`));
const fail = code => {
  const safe = SAFE_CODES.has(code) ? code : 'C12_SOURCE_IO_FAILED';
  return Object.assign(new Error(safe), { code: safe });
};
function errorCode(error) {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(Object(error), 'code');
    return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : null;
  } catch (_) { return null; }
}
function remainingBudget(check) {
  if (!check) return 120000;
  let remaining;
  try { remaining = check(); } catch (_) { throw fail('C12_SOURCE_BUDGET_EXCEEDED'); }
  if (!Number.isFinite(remaining) || remaining < 3500) throw fail('C12_SOURCE_BUDGET_EXCEEDED');
  return Math.min(120000, Math.floor(remaining) - 2500);
}
function dataRecord(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) return false;
  const own = Reflect.ownKeys(value);
  return own.length === keys.length && own.every(key => typeof key === 'string' && keys.includes(key) &&
    Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), 'value') &&
    Object.getOwnPropertyDescriptor(value, key).enumerable);
}
function recordValues(value, required, optional) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) {
    throw fail('C12_SOURCE_INVALID_SPEC');
  }
  const keys = Reflect.ownKeys(value);
  if (required.some(key => !keys.includes(key)) || keys.length > required.length + optional.length ||
      keys.some(key => typeof key !== 'string' || (!required.includes(key) && !optional.includes(key)))) {
    throw fail('C12_SOURCE_INVALID_SPEC');
  }
  const result = {};
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) throw fail('C12_SOURCE_INVALID_SPEC');
    result[key] = descriptor.value;
  }
  return result;
}
function limitsOf(value) {
  const result = value === undefined ? DEFAULT_LIMITS : value;
  if (!dataRecord(result, ['maxPayloadEntries', 'maxFileBytes', 'maxTotalBytes']) ||
      !Number.isSafeInteger(result.maxPayloadEntries) || result.maxPayloadEntries < 1 || result.maxPayloadEntries > DEFAULT_LIMITS.maxPayloadEntries ||
      !Number.isSafeInteger(result.maxFileBytes) || result.maxFileBytes < 1 || result.maxFileBytes > DEFAULT_LIMITS.maxFileBytes ||
      !Number.isSafeInteger(result.maxTotalBytes) || result.maxTotalBytes < 1 || result.maxTotalBytes > DEFAULT_LIMITS.maxTotalBytes) {
    throw fail('C12_SOURCE_INVALID_LIMITS');
  }
  return Object.freeze({ ...result });
}
function days(value, calibration) {
  if (!Number.isSafeInteger(value) || value < 1 || value > (calibration ? 2 : MAX_DAYS)) {
    throw fail('C12_SOURCE_INVALID_DAYS');
  }
  return value;
}
function identity(root) {
  const st = fs.lstatSync(root);
  if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== process.getuid() || (st.mode & 0o7777) !== 0o700) throw fail('C12_SOURCE_ROOT_INVALID');
  return Object.freeze({ dev: st.dev, ino: st.ino, uid: st.uid });
}
function assertIdentity(root, witness) {
  const now = identity(root);
  if (now.dev !== witness.dev || now.ino !== witness.ino || now.uid !== witness.uid) throw fail('C12_SOURCE_IDENTITY_DRIFT');
}
function sameDirectory(stat, witness) {
  return stat.isDirectory() && !stat.isSymbolicLink() && stat.uid === process.getuid() &&
    (stat.mode & 0o7777) === 0o700 && (!witness ||
      (stat.dev === witness.dev && stat.ino === witness.ino && stat.uid === witness.uid));
}
async function withDirectory(target, operation, witness) {
  const handle = await fsp.open(target, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    const observed = await handle.stat();
    if (!sameDirectory(observed, witness)) throw fail('C12_SOURCE_DIRECTORY_INVALID');
    const result = await operation(handle, observed);
    if (!sameDirectory(await fsp.lstat(target), observed)) throw fail('C12_SOURCE_IDENTITY_DRIFT');
    return result;
  } finally { await handle.close(); }
}
async function withParent(root, relative, create, owned, operation) {
  if (!validFramePath(relative) && !/^timelapse(?:\/\d{4}(?:\/\d{2}(?:\/\d{2})?)?)?$/.test(relative)) {
    throw fail('C12_SOURCE_INVALID_PATH');
  }
  if (await fsp.realpath(root) !== root) throw fail('C12_SOURCE_ROOT_INVALID');
  const witness = identity(root);
  const parts = relative.split('/');
  const leaf = parts.pop();
  async function descend(parent, depth) {
    if (depth === parts.length) return operation(`/proc/self/fd/${parent.fd}/${leaf}`);
    const anchored = `/proc/self/fd/${parent.fd}/${parts[depth]}`;
    let made = false;
    if (create) {
      try { await fsp.mkdir(anchored, { mode: 0o700 }); made = true; }
      catch (error) { if (errorCode(error) !== 'EEXIST') throw fail('C12_SOURCE_DIRECTORY_FAILED'); }
    }
    return withDirectory(anchored, async (handle, observed) => {
      if (made) owned.push({ path: path.join(root, ...parts.slice(0, depth + 1)),
        dev: observed.dev, ino: observed.ino, uid: observed.uid });
      return descend(handle, depth + 1);
    });
  }
  return withDirectory(root, handle => descend(handle, 0), witness);
}
function sameFileState(left, right) {
  return left.isFile() && right.isFile() && left.dev === right.dev && left.ino === right.ino &&
    left.uid === right.uid && left.nlink === 1 && right.nlink === 1 && left.size === right.size &&
    left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs &&
    (left.mode & 0o777) === 0o600 && (right.mode & 0o777) === 0o600;
}
function sameOwnedFile(stat, witness) {
  return stat.isFile() && !stat.isSymbolicLink() && stat.dev === witness.dev && stat.ino === witness.ino &&
    stat.uid === witness.uid && stat.nlink === 1 && stat.size === witness.size &&
    Math.abs(stat.mtimeMs - witness.mtimeMs) <= 1 && stat.ctimeMs === witness.ctimeMs &&
    (stat.mode & 0o7777) === (witness.mode & 0o7777);
}
function runHelper(root, group, startDate, dayCount, frameCount, calibration, limits, runner, timeoutMs) {
  const python = '/usr/bin/python3';
  const args = ['-I', '-B', HELPER, '--batch', root, group, startDate, String(dayCount),
    String(frameCount), calibration ? '1' : '0', JSON.stringify(limits)];
  return runner({ command: python, args, cwd: root,
    env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' }, timeoutMs,
    maxOutputBytes: 8192 }).then(result => {
    if (!dataRecord(result, ['code', 'signal', 'stdout', 'stderr', 'truncated']) ||
        typeof result.code !== 'number' || typeof result.stdout !== 'string' ||
        typeof result.stderr !== 'string' || typeof result.truncated !== 'boolean' ||
        result.code !== 0 || result.truncated) {
      throw fail('C12_SOURCE_GENERATOR_FAILED');
    }
    try { return JSON.parse(result.stdout); } catch (_) { throw fail('C12_SOURCE_GENERATOR_FAILED'); }
  }, () => { throw fail('C12_SOURCE_GENERATOR_FAILED'); });
}
async function generateC12Corpus(spec, dependencies = {}) {
  let ports;
  try { ports = recordValues(dependencies, [], ['commandRunner', 'checkBudget']); }
  catch (_) { throw fail('C12_SOURCE_INVALID_DEPENDENCY'); }
  const runner = ports.commandRunner || runBoundedCommand;
  if (typeof runner !== 'function' || (ports.checkBudget !== undefined && typeof ports.checkBudget !== 'function')) {
    throw fail('C12_SOURCE_INVALID_DEPENDENCY');
  }
  remainingBudget(ports.checkBudget);
  const specKeys = ['runRoot', 'initialDays', 'framesPerDay', 'appendDays', 'startDate', 'calibration'];
  let validSpec = dataRecord(spec, specKeys) || dataRecord(spec, [...specKeys, 'limits']);
  if (!validSpec) {
    throw fail('C12_SOURCE_INVALID_SPEC');
  }
  const input = Object.fromEntries(Reflect.ownKeys(spec).map(key => [key, Object.getOwnPropertyDescriptor(spec, key).value]));
  const calibration = input.calibration;
  if (typeof calibration !== 'boolean' || !Number.isSafeInteger(input.framesPerDay) ||
      input.framesPerDay < 1 || input.framesPerDay > 46 ||
      typeof input.startDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(input.startDate) ||
      !Number.isFinite(Date.parse(`${input.startDate}T00:00:00Z`)) ||
      new Date(`${input.startDate}T00:00:00Z`).toISOString().slice(0, 10) !== input.startDate) throw fail('C12_SOURCE_INVALID_SPEC');
  const initialDays = days(input.initialDays, calibration);
  const appendDays = days(input.appendDays, calibration);
  if (calibration && (initialDays !== 2 || appendDays !== 1 || input.framesPerDay !== 1)) {
    throw fail('C12_SOURCE_INVALID_CALIBRATION');
  }
  const limits = limitsOf(input.limits);
  const total = (initialDays + appendDays) * input.framesPerDay;
  if (total > limits.maxPayloadEntries) throw fail('C12_SOURCE_ENTRY_QUOTA');
  const generationEnd = new Date(Date.parse(`${input.startDate}T00:00:00Z`) +
    (initialDays + appendDays - 1) * 86400000);
  if (!Number.isFinite(generationEnd.getTime()) || generationEnd.getUTCFullYear() > 9999) {
    throw fail('C12_SOURCE_INVALID_SPEC');
  }
  if (typeof input.runRoot !== 'string') throw fail('C12_SOURCE_INVALID_SPEC');
  const runRoot = path.resolve(input.runRoot);
  const rs = await fsp.lstat(runRoot).catch(() => null);
  if (!rs || !rs.isDirectory() || rs.isSymbolicLink() || rs.uid !== process.getuid() || (rs.mode & 0o077)) {
    throw fail('C12_SOURCE_RUNROOT_INVALID');
  }
  if (await fsp.realpath(runRoot) !== runRoot) throw fail('C12_SOURCE_RUNROOT_INVALID');
  const sourceRoot = path.join(runRoot, 'source');
  const appendRoot = path.join(runRoot, 'append-staging');
  const metadataRoot = path.join(runRoot, 'metadata');
  for (const dir of [sourceRoot, appendRoot, metadataRoot]) {
    await fsp.mkdir(dir, { mode: 0o700 }).catch(() => { throw fail('C12_SOURCE_ROOT_COLLISION'); });
    await fsp.chmod(dir, 0o700);
  }
  const start = new Date(`${input.startDate}T00:00:00Z`);
  let generatedBytes = 0;
  for (let offset = 0; offset < initialDays + appendDays; offset++) {
    const date = new Date(start.getTime() + offset * 86400000).toISOString().slice(0, 10);
    const root = offset < initialDays ? sourceRoot : appendRoot;
    const remaining = limits.maxTotalBytes - generatedBytes;
    if (remaining < 1) throw fail('C12_SOURCE_QUOTA_EXCEEDED');
    const result = await runHelper(root, offset < initialDays ? 'initial' : 'append', date, 1,
      input.framesPerDay, calibration, { ...limits, maxTotalBytes: remaining }, runner, remainingBudget(ports.checkBudget));
    remainingBudget(ports.checkBudget);
    if (!result || result.count !== input.framesPerDay || !Number.isSafeInteger(result.bytes) ||
        result.bytes < 1 || generatedBytes + result.bytes > limits.maxTotalBytes) {
      throw fail('C12_SOURCE_GENERATOR_FAILED');
    }
    generatedBytes += result.bytes;
  }
  const initial = (await inventory(sourceRoot, limits, ports.checkBudget)).files;
  const append = (await inventory(appendRoot, limits, ports.checkBudget)).files;
  if (initial.length !== initialDays * input.framesPerDay || append.length !== appendDays * input.framesPerDay ||
      initial.concat(append).reduce((n, f) => n + f.size, 0) > limits.maxTotalBytes) throw fail('C12_SOURCE_GENERATOR_FAILED');
  const expectedPath = path.join(metadataRoot, 'expected.json');
  const data = JSON.stringify({ initial, append });
  const fd = await fsp.open(expectedPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
  try { await fd.writeFile(data); await fd.sync(); }
  finally { await fd.close(); }
  const sourceId = identity(sourceRoot); const appendId = identity(appendRoot);
  roots.set(sourceRoot, { ...sourceId, baseline: initial }); roots.set(appendRoot, appendId);
  return Object.freeze({ sourceRoot, appendRoot,
    initial: Object.freeze(initial),
    append: Object.freeze(append),
    generation: Object.freeze({ status: calibration ? 'CALIBRATION_ONLY' : 'GENERATED',
      initialDays, appendDays, framesPerDay: input.framesPerDay, totalFiles: total,
      totalBytes: initial.concat(append).reduce((n, f) => n + f.size, 0),
      meanBytes: Math.round(initial.concat(append).reduce((n, f) => n + f.size, 0) / total),
      sizeBuckets: Object.freeze([initial, append].flat().reduce((b, f) => {
        const i = f.size < 262144 ? 0 : f.size < 524288 ? 1 : f.size < 1048576 ? 2 : 3;
        b[i]++; return b;
      }, [0, 0, 0, 0])), helperInvocations: total / input.framesPerDay }) });
}
async function inventory(root, limits, checkBudget) {
  const files = [];
  let totalBytes = 0;
  let readBytes = 0;
  let entryCount = 0;
  const directories = new Set();
  async function walk(handle, rel = '') {
    const entries = await fsp.opendir(`/proc/self/fd/${handle.fd}`);
    for await (const ent of entries) {
      remainingBudget(checkBudget);
      if (++entryCount > limits.maxPayloadEntries * 4 + 1) throw fail('C12_SOURCE_QUOTA_EXCEEDED');
      const child = `/proc/self/fd/${handle.fd}/${ent.name}`;
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      const observed = await fsp.lstat(child);
      if (observed.isSymbolicLink()) throw fail('C12_SOURCE_EXTRA_ENTRY');
      if (observed.isDirectory()) {
        const parts = r.split('/');
        const validDirectory = parts.length === 1 && parts[0] === 'timelapse' ||
          parts.length === 2 && parts[0] === 'timelapse' && /^\d{4}$/.test(parts[1]) ||
          parts.length === 3 && parts[0] === 'timelapse' && /^\d{4}\/\d{2}$/.test(parts.slice(1).join('/')) ||
          parts.length === 4 && parts[0] === 'timelapse' && /^\d{4}\/\d{2}\/\d{2}$/.test(parts.slice(1).join('/'));
        if (!validDirectory) throw fail('C12_SOURCE_INVALID_PATH');
        directories.add(r);
        await withDirectory(child, next => walk(next, r), observed);
      }
      else if (observed.isFile() && ent.name.endsWith('.jpg')) {
        const s = observed;
        if (files.length >= limits.maxPayloadEntries || totalBytes + s.size > limits.maxTotalBytes) {
          throw fail('C12_SOURCE_QUOTA_EXCEEDED');
        }
        if (s.nlink !== 1 || s.size < 1 || s.size > limits.maxFileBytes) throw fail('C12_SOURCE_FILE_INVALID');
        if (!validFramePath(r)) throw fail('C12_SOURCE_INVALID_PATH');
        const hash = await hashFile(child, s, limits.maxFileBytes, checkBudget);
        readBytes += hash.bytesRead;
        totalBytes += s.size;
        files.push(Object.freeze({ path: r, size: s.size, sha256: hash.digest, mtimeMs: Math.round(s.mtimeMs) }));
      } else throw fail('C12_SOURCE_EXTRA_ENTRY');
    }
  }
  await withDirectory(root, handle => walk(handle), identity(root));
  const requiredDirectories = new Set();
  for (const file of files) {
    const pieces = file.path.split('/');
    for (let n = 1; n <= 4; n++) requiredDirectories.add(pieces.slice(0, n).join('/'));
  }
  if (directories.size !== requiredDirectories.size || [...directories].some(dir => !requiredDirectories.has(dir))) {
    throw fail('C12_SOURCE_MEMBERSHIP_MISMATCH');
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { files, readBytes };
}
function validFramePath(value) {
  if (typeof value !== 'string' || value.length > 4096 || /[\x00-\x1f\x7f\\]/.test(value)) return false;
  const match = /^timelapse\/(\d{4})\/(\d{2})\/(\d{2})\/([^/]+)_(\d{14})\.jpg$/.exec(value);
  if (!match) return false;
  const [, y, m, d, , stamp] = match;
  if (stamp.slice(0, 8) !== `${y}${m}${d}`) return false;
  const iso = `${y}-${m}-${d}T${stamp.slice(8, 10)}:${stamp.slice(10, 12)}:${stamp.slice(12, 14)}.000Z`;
  const date = new Date(iso);
  return Number.isFinite(date.getTime()) && date.toISOString() === iso;
}
function snapshotExpected(value, limits) {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype ||
      value.length > limits.maxPayloadEntries || Reflect.ownKeys(value).length !== value.length + 1) {
    throw fail('C12_SOURCE_INVALID_EXPECTATIONS');
  }
  const result = [];
  let total = 0;
  for (let i = 0; i < value.length; i++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(i));
    if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) throw fail('C12_SOURCE_INVALID_EXPECTATIONS');
    const item = descriptor.value;
    if (!dataRecord(item, ['path', 'size', 'sha256', 'mtimeMs']) ||
        typeof item.path !== 'string' || !validFramePath(item.path) ||
        !Number.isSafeInteger(item.size) || item.size < 1 || item.size > limits.maxFileBytes ||
        typeof item.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(item.sha256) ||
        !Number.isSafeInteger(item.mtimeMs) || item.mtimeMs < 0 || item.mtimeMs > 8640000000000000) {
      throw fail('C12_SOURCE_INVALID_EXPECTATIONS');
    }
    result.push(Object.freeze({ path: item.path, size: item.size, sha256: item.sha256, mtimeMs: item.mtimeMs }));
    total += item.size;
    if (!Number.isSafeInteger(total) || total > limits.maxTotalBytes) throw fail('C12_SOURCE_QUOTA_EXCEEDED');
  }
  if (new Set(result.map(item => item.path)).size !== result.length) throw fail('C12_SOURCE_INVALID_EXPECTATIONS');
  return result;
}
async function hashFile(file, expected, maxBytes, checkBudget) {
  const fd = await fsp.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const before = await fd.stat();
    if (!before.isFile() || before.nlink !== 1 || before.uid !== process.getuid() ||
        (before.mode & 0o777) !== 0o600 || before.size < 1 || before.size > maxBytes) throw fail('C12_SOURCE_FILE_INVALID');
    if (!sameFileState(before, expected)) throw fail('C12_SOURCE_FILE_DRIFT');
    const h = crypto.createHash('sha256'); const buf = Buffer.alloc(64 * 1024);
    let count = 0;
    while (count < before.size) {
      remainingBudget(checkBudget);
      const { bytesRead } = await fd.read(buf, 0, Math.min(buf.length, before.size - count), null);
      if (!bytesRead || count + bytesRead > before.size) throw fail('C12_SOURCE_FILE_DRIFT');
      count += bytesRead; h.update(buf.subarray(0, bytesRead));
    }
    if (!sameFileState(await fd.stat(), before) || !sameFileState(await fsp.lstat(file), before)) {
      throw fail('C12_SOURCE_FILE_DRIFT');
    }
    return { digest: h.digest('hex'), bytesRead: count };
  } finally { await fd.close(); }
}
async function verifyC12Tree(options, dependencies = {}) {
  const { root, expectedFiles, limits: rawLimits } = recordValues(options, ['root'], ['expectedFiles', 'limits']);
  if (typeof root !== 'string') throw fail('C12_SOURCE_INVALID_SPEC');
  const limits = limitsOf(rawLimits); const abs = path.resolve(root);
  const { checkBudget } = recordValues(dependencies, [], ['checkBudget']);
  if (checkBudget !== undefined && typeof checkBudget !== 'function') throw fail('C12_SOURCE_INVALID_DEPENDENCY');
  const expected = snapshotExpected(expectedFiles, limits);
  const expectedByPath = new Map(expected.map(item => [item.path, item]));
  if (await fsp.realpath(abs) !== abs) throw fail('C12_SOURCE_ROOT_INVALID');
  const rootWitness = identity(abs);
  const scanned = await inventory(abs, limits, checkBudget);
  const actual = scanned.files;
  if (actual.length !== expected.length) throw fail('C12_SOURCE_MEMBERSHIP_MISMATCH');
  let bytes = 0;
  for (let i = 0; i < actual.length; i++) {
    const a = actual[i]; const e = expectedByPath.get(a.path);
    if (!e || a.size !== e.size || a.sha256 !== e.sha256 || Math.abs(a.mtimeMs - e.mtimeMs) > 1) throw fail('C12_SOURCE_CONTENT_MISMATCH');
    bytes += a.size;
  }
  assertIdentity(abs, rootWitness);
  return Object.freeze({ fileCount: actual.length, payloadBytes: bytes, sourceReadBytes: scanned.readBytes });
}
async function applyC12Append(options, dependencies = {}) {
  const { sourceRoot, appendRoot, expectedFiles, limits: rawLimits } = recordValues(options,
    ['sourceRoot', 'appendRoot', 'expectedFiles'], ['limits']);
  if (typeof sourceRoot !== 'string' || typeof appendRoot !== 'string') throw fail('C12_SOURCE_INVALID_SPEC');
  const source = path.resolve(sourceRoot); const append = path.resolve(appendRoot);
  if (!roots.has(source) || !roots.has(append)) throw fail('C12_SOURCE_OWNERSHIP_UNKNOWN');
  assertIdentity(source, roots.get(source)); assertIdentity(append, roots.get(append));
  const limits = limitsOf(rawLimits);
  const bounded = snapshotExpected(expectedFiles, limits);
  const { checkBudget } = recordValues(dependencies, [], ['checkBudget']);
  if (checkBudget !== undefined && typeof checkBudget !== 'function') throw fail('C12_SOURCE_INVALID_DEPENDENCY');
  const baseline = roots.get(source).baseline;
  if (!Array.isArray(baseline) || source === append) throw fail('C12_SOURCE_OWNERSHIP_UNKNOWN');
  if (baseline.length + bounded.length > limits.maxPayloadEntries ||
      [...baseline, ...bounded].reduce((sum, item) => sum + item.size, 0) > limits.maxTotalBytes) {
    throw fail('C12_SOURCE_QUOTA_EXCEEDED');
  }
  if (created.has(source)) throw fail('C12_SOURCE_APPEND_PENDING');
  const sourceProof = await verifyC12Tree({ root: source, expectedFiles: baseline, limits }, { checkBudget });
  const createdFiles = [];
  const createdDirs = [];
  const pending = { files: createdFiles, dirs: createdDirs, complete: false };
  created.set(source, pending);
  let readBytes = sourceProof.sourceReadBytes; let writtenBytes = 0;
  for (const item of bounded) {
    remainingBudget(checkBudget);
    await withParent(append, item.path, false, [], from =>
      withParent(source, item.path, true, createdDirs, async to => {
        const input = await fsp.open(from, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        let output, outputIdentity;
        try {
          const before = await input.stat();
          if (!before.isFile() || before.nlink !== 1 || before.uid !== process.getuid() ||
              (before.mode & 0o777) !== 0o600 || before.size !== item.size ||
              Math.abs(before.mtimeMs - item.mtimeMs) > 1 || !sameFileState(await fsp.lstat(from), before)) {
            throw fail('C12_SOURCE_CONTENT_MISMATCH');
          }
          output = await fsp.open(to, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW, 0o600);
          const firstOutput = await output.stat();
          const hash = crypto.createHash('sha256'); const buf = Buffer.alloc(64 * 1024); let pos = 0;
          while (pos < item.size) {
            remainingBudget(checkBudget);
            const { bytesRead } = await input.read(buf, 0, Math.min(buf.length, item.size - pos), pos);
            if (!bytesRead || pos + bytesRead > item.size) throw fail('C12_SOURCE_CONTENT_MISMATCH');
            hash.update(buf.subarray(0, bytesRead)); readBytes += bytesRead;
            let offset = 0;
            while (offset < bytesRead) {
              const { bytesWritten } = await output.write(buf, offset, bytesRead - offset, null);
              if (!bytesWritten || bytesWritten > bytesRead - offset) throw fail('C12_SOURCE_WRITE_FAILED');
              offset += bytesWritten; writtenBytes += bytesWritten;
            }
            pos += bytesRead;
          }
          if (hash.digest('hex') !== item.sha256 || !sameFileState(await input.stat(), before) ||
              !sameFileState(await fsp.lstat(from), before)) throw fail('C12_SOURCE_CONTENT_MISMATCH');
          await output.chmod(0o600);
          await output.utimes(item.mtimeMs / 1000, item.mtimeMs / 1000);
          await output.sync();
          outputIdentity = await output.stat();
          if (!outputIdentity.isFile() || outputIdentity.ino !== firstOutput.ino ||
              outputIdentity.dev !== firstOutput.dev || outputIdentity.nlink !== 1 ||
              outputIdentity.uid !== process.getuid() || outputIdentity.size !== item.size) throw fail('C12_SOURCE_TARGET_DRIFT');
          createdFiles.push({ path: path.join(source, item.path), dev: outputIdentity.dev,
            ino: outputIdentity.ino, uid: outputIdentity.uid, size: outputIdentity.size,
            mtimeMs: outputIdentity.mtimeMs, ctimeMs: outputIdentity.ctimeMs, mode: outputIdentity.mode });
        } finally {
          const closed = await Promise.allSettled([input.close(), ...(output ? [output.close()] : [])]);
          if (closed.some(result => result.status === 'rejected')) throw fail('C12_SOURCE_FD_CLOSE_FAILED');
        }
        if (!sameFileState(await fsp.lstat(to), outputIdentity)) throw fail('C12_SOURCE_TARGET_DRIFT');
        const copied = await hashFile(to, outputIdentity, limits.maxFileBytes, checkBudget);
        readBytes += copied.bytesRead;
        if (copied.digest !== item.sha256) throw fail('C12_SOURCE_TARGET_DRIFT');
      }));
  }
  pending.complete = true;
  return Object.freeze({ bytesRead: readBytes, bytesWritten: writtenBytes, fileCount: createdFiles.length });
}
async function resetC12Append(options) {
  const { sourceRoot } = recordValues(options, ['sourceRoot', 'appendRoot', 'expectedFiles'], ['limits']);
  if (typeof sourceRoot !== 'string') throw fail('C12_SOURCE_INVALID_SPEC');
  const root = path.resolve(sourceRoot); const owned = created.get(root);
  if (!owned || !owned.complete || !roots.has(root)) throw fail('C12_SOURCE_OWNERSHIP_UNKNOWN');
  assertIdentity(root, roots.get(root));
  for (const item of owned.files) {
    await withParent(root, path.relative(root, item.path), false, [], async anchored => {
      const st = await fsp.lstat(anchored);
      if (!sameOwnedFile(st, item)) throw fail('C12_SOURCE_RESET_OWNERSHIP_MISMATCH');
    });
  }
  for (const item of owned.dirs) {
    const allowed = new Set([...owned.files, ...owned.dirs]
      .filter(entry => path.dirname(entry.path) === item.path).map(entry => path.basename(entry.path)));
    await withParent(root, path.relative(root, item.path), false, [], anchored =>
      withDirectory(anchored, async handle => {
        const entries = await fsp.opendir(`/proc/self/fd/${handle.fd}`);
        for await (const entry of entries) {
          if (!allowed.has(entry.name)) throw fail('C12_SOURCE_RESET_OWNERSHIP_MISMATCH');
        }
      }, item));
  }
  for (const item of owned.files) {
    await withParent(root, path.relative(root, item.path), false, [], async anchored => {
      const current = await fsp.lstat(anchored);
      if (!sameOwnedFile(current, item)) throw fail('C12_SOURCE_RESET_OWNERSHIP_MISMATCH');
      await fsp.unlink(anchored);
    });
  }
  for (const item of [...owned.dirs].reverse()) {
    await withParent(root, path.relative(root, item.path), false, [], async anchored => {
      if (!sameDirectory(await fsp.lstat(anchored), item)) throw fail('C12_SOURCE_RESET_OWNERSHIP_MISMATCH');
      await fsp.rmdir(anchored).catch(() => { throw fail('C12_SOURCE_RESET_FAILED'); });
    });
  }
  created.delete(root);
  return Object.freeze({ removedFiles: owned.files.length, removedDirectories: owned.dirs.length });
}
async function measureC12Allocation(options, dependencies = {}) {
  const { root, maxEntries = 200000 } = recordValues(options, ['root'], ['maxEntries']);
  if (typeof root !== 'string') throw fail('C12_SOURCE_INVALID_SPEC');
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > 1000000) throw fail('C12_SOURCE_INVALID_LIMITS');
  const base = path.resolve(root);
  const { checkBudget } = recordValues(dependencies, [], ['checkBudget']);
  if (checkBudget !== undefined && typeof checkBudget !== 'function') throw fail('C12_SOURCE_INVALID_DEPENDENCY');
  if (await fsp.realpath(base) !== base) throw fail('C12_SOURCE_ROOT_INVALID');
  let allocatedBytes = 0; let logicalBytes = 0; let fileCount = 0; let entryCount = 0;
  const baseIdentity = identity(base);
  async function walk(handle) {
    const list = await fsp.opendir(`/proc/self/fd/${handle.fd}`);
    for await (const ent of list) {
      remainingBudget(checkBudget);
      if (++entryCount > maxEntries) throw fail('C12_SOURCE_ENTRY_QUOTA');
      const target = `/proc/self/fd/${handle.fd}/${ent.name}`; const st = await fsp.lstat(target);
      if (st.isSymbolicLink() || (!st.isDirectory() && !st.isFile()) || (st.isFile() && st.nlink !== 1)) throw fail('C12_SOURCE_NONREGULAR');
      if (st.dev !== baseIdentity.dev) throw fail('C12_SOURCE_IDENTITY_DRIFT');
      allocatedBytes += st.blocks * 512;
      if (st.isDirectory()) await withDirectory(target, next => walk(next), st);
      else { fileCount++; logicalBytes += st.size; }
      if (!Number.isSafeInteger(logicalBytes) || !Number.isSafeInteger(allocatedBytes)) throw fail('C12_SOURCE_COUNTER_OVERFLOW');
    }
  }
  await withDirectory(base, async (handle, observed) => {
    allocatedBytes = observed.blocks * 512;
    if (!Number.isSafeInteger(allocatedBytes) || allocatedBytes < 0) throw fail('C12_SOURCE_COUNTER_OVERFLOW');
    await walk(handle);
  }, baseIdentity);
  assertIdentity(base, baseIdentity);
  return Object.freeze({ allocatedBytes, logicalBytes, fileCount, entryCount });
}
function safeApi(fn) {
  return async (...args) => {
    try { return await fn(...args); }
    catch (error) {
      throw fail(errorCode(error));
    }
  };
}
module.exports = {
  generateC12Corpus: safeApi(generateC12Corpus),
  verifyC12Tree: safeApi(verifyC12Tree),
  applyC12Append: safeApi(applyC12Append),
  resetC12Append: safeApi(resetC12Append),
  measureC12Allocation: safeApi(measureC12Allocation)
};
