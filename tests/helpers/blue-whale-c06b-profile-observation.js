'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const CATEGORIES = ['ciphertextBytes', 'quarantineBytes', 'writePreparedBytes',
  'comparisonPreparedBytes', 'destinationTemporaryBytes', 'recoveryLogicalStorageBytes',
  'destinationDataBytes', 'otherScratchBytes'];

function dateString(date = new Date('2026-01-01T12:00:00.000Z')) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) return false;
  const date = new Date(`${value}T12:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && dateString(date) === value;
}

function writeSmall(file, bytes, fsImpl = fs) {
  fsImpl.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fsImpl.writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
}

function prepareTarget(environment, fsImpl = fs) {
  fsImpl.mkdirSync(environment.notesDir, { recursive: true, mode: 0o700 });
  fsImpl.writeFileSync(environment.registryFile,
    `${JSON.stringify({ default_terrarium: null, terrariums: [] }, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
}

function safePath(value) {
  const resolved = path.resolve(Buffer.isBuffer(value) ? value.toString() : String(value));
  const anchored = /^\/proc\/self\/fd\/(\d+)(?:\/(.+))?$/.exec(resolved);
  if (anchored || Number.isInteger(value)) {
    try {
      // Resolve only the owned directory/file descriptor. Do not follow a
      // possibly substituted child symlink merely to collect measurements.
      const directory = fs.readlinkSync(`/proc/self/fd/${anchored ? anchored[1] : value}`);
      return anchored?.[2] ? path.join(directory, anchored[2]) : directory;
    } catch (_) { /* An already-closed descriptor cannot authorize an observation. */ }
  }
  return resolved;
}

function createStorageObserver({ stagingDir, notesDir, sourceArchive, workspaceRoot, fsImpl = fs }) {
  const stage = path.resolve(stagingDir), notes = path.resolve(notesDir);
  const workspace = path.resolve(workspaceRoot || path.dirname(path.dirname(notes)));
  const archive = path.resolve(sourceArchive);
  const attemptRoots = new Set(), preparedRootKinds = new Map(), fdPaths = new Map();
  const files = new Map(), current = Object.fromEntries(CATEGORIES.map(key => [key, 0]));
  const peak = Object.fromEntries(CATEGORIES.map(key => [key, 0]));
  let originals, active = false;

  const beneath = (parent, candidate) => candidate === parent || candidate.startsWith(`${parent}${path.sep}`);
  const account = (category, delta) => {
    if (!category || !Object.hasOwn(current, category) || !delta) return;
    current[category] = Math.max(0, current[category] + delta);
    peak[category] = Math.max(peak[category], current[category]);
  };
  const attemptRootFor = file => [...attemptRoots].find(root => beneath(root, file));
  function categoryFor(file) {
    const absolute = path.resolve(file);
    if (absolute === archive || (beneath(workspace, absolute) && path.extname(absolute).toLowerCase() === '.zip') ||
        /^(?:restore-job-[^/]+\.upload|restore-upload-[^/]+\.tmp)$/.test(path.basename(absolute))) return 'ciphertextBytes';
    const root = attemptRootFor(absolute);
    if (root) {
      const relative = path.relative(root, absolute), first = relative.split(path.sep)[0];
      if (first === 'owner.json' || first === '.owner') return 'recoveryLogicalStorageBytes';
      if (first.startsWith('encrypted-restore-')) return 'quarantineBytes';
      if (preparedRootKinds.has(path.join(root, first))) return preparedRootKinds.get(path.join(root, first));
      return 'otherScratchBytes';
    }
    if (beneath(notes, absolute)) {
      if (/\.tmp(?:\.|$)/i.test(path.basename(absolute))) return 'destinationTemporaryBytes';
      return 'destinationDataBytes';
    }
    if (beneath(stage, absolute) && (/\.json$/i.test(absolute) || /lock|journal|checkpoint/i.test(path.basename(absolute)))) {
      return 'recoveryLogicalStorageBytes';
    }
    if (beneath(workspace, absolute)) return 'otherScratchBytes';
    return null;
  }
  function observePath(file, forcedCategory) {
    const absolute = path.resolve(file), category = forcedCategory || categoryFor(absolute);
    if (!category) return;
    let stat;
    try { stat = fsImpl.lstatSync(absolute); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    if (!stat.isFile() || stat.isSymbolicLink()) return;
    const previous = files.get(absolute);
    const next = { category, size: stat.size };
    if (previous) account(previous.category, -previous.size);
    files.set(absolute, next);
    account(category, next.size);
  }
  function forgetPath(file, recursive = false) {
    const absolute = path.resolve(file);
    if (!recursive) {
      const item = files.get(absolute);
      if (item) { account(item.category, -item.size); files.delete(absolute); }
      return;
    }
    for (const [known, item] of files) {
      if (known === absolute || beneath(absolute, known)) {
        account(item.category, -item.size);
        files.delete(known);
      }
    }
  }
  function registerAttemptRoot(directory) {
    const absolute = path.resolve(directory);
    const name = path.basename(absolute);
    if (path.dirname(absolute) === stage && /^restore-attempt-[1-9]\d*-[A-Za-z0-9]{6}$/.test(name)) {
      attemptRoots.add(absolute);
    }
  }
  function registerPrivateChild(directory) {
    const absolute = path.resolve(directory), parent = path.dirname(absolute), name = path.basename(absolute);
    if (!attemptRoots.has(parent)) return;
    if (name.startsWith('encrypted-restore-')) return;
    if (preparedRootKinds.has(absolute)) return;
    const kinds = [...preparedRootKinds.entries()].filter(([root]) => path.dirname(root) === parent);
    const category = kinds.length === 0 ? 'writePreparedBytes' : kinds.length === 1 ? 'comparisonPreparedBytes' : 'otherScratchBytes';
    preparedRootKinds.set(absolute, category);
  }

  function scanTree(directory) {
    const summary = { files: 0, bytes: 0 };
    const walk = currentPath => {
      for (const entry of fsImpl.readdirSync(currentPath, { withFileTypes: true })) {
        const absolute = path.join(currentPath, entry.name), stat = fsImpl.lstatSync(absolute);
        if (stat.isSymbolicLink() || stat.uid !== process.getuid()) throw new Error('unsafe prepared-root entry');
        if (stat.isDirectory()) walk(absolute);
        else if (stat.isFile()) {
          if ((stat.mode & 0o777) !== 0o600) throw new Error('unsafe prepared-root file mode');
          summary.files += 1; summary.bytes += stat.size;
        } else throw new Error('unsafe prepared-root entry type');
      }
    };
    walk(directory);
    return summary;
  }
  function preparedRootsAtAdmission() {
    const roots = [];
    for (const attempt of attemptRoots) {
      let entries;
      try { entries = fsImpl.readdirSync(attempt, { withFileTypes: true }); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('encrypted-restore-')) continue;
        const directory = path.join(attempt, entry.name), stat = fsImpl.lstatSync(directory);
        if (stat.isSymbolicLink() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700) {
          throw new Error('unsafe prepared root');
        }
        const summary = scanTree(directory);
        roots.push({ directory, birthtimeMs: stat.birthtimeMs, dev: stat.dev, ino: stat.ino, ...summary });
      }
    }
    roots.sort((a, b) => a.birthtimeMs - b.birthtimeMs || a.ino - b.ino);
    return roots.map((root, index) => ({
      role: index === 0 ? 'write-prepared' : 'comparison-prepared',
      fileCount: root.files, logicalBytes: root.bytes,
      privateRoot: true, identitySha256: hash(Buffer.from(`${root.dev}:${root.ino}`))
    }));
  }
  function seedTree(directory) {
    let entries;
    try { entries = fsImpl.readdirSync(directory, { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    for (const entry of entries) {
      const file = path.join(directory, entry.name), stat = fsImpl.lstatSync(file);
      if (stat.isSymbolicLink()) throw new Error('unsafe storage observation path');
      if (stat.isDirectory()) {
        registerAttemptRoot(file); registerPrivateChild(file); seedTree(file);
      } else if (stat.isFile()) observePath(file);
    }
  }
  function start() {
    if (active) throw new Error('observer already active');
    active = true;
    originals = {
      mkdtempSync: fsImpl.mkdtempSync, mkdirSync: fsImpl.mkdirSync,
      openSync: fsImpl.openSync, closeSync: fsImpl.closeSync, writeSync: fsImpl.writeSync,
      writeFileSync: fsImpl.writeFileSync, appendFileSync: fsImpl.appendFileSync,
      renameSync: fsImpl.renameSync, unlinkSync: fsImpl.unlinkSync, rmSync: fsImpl.rmSync,
      rmdirSync: fsImpl.rmdirSync, write: fsImpl.write, writeFile: fsImpl.writeFile,
      createWriteStream: fsImpl.createWriteStream, promisesOpen: fsImpl.promises.open,
      promisesWriteFile: fsImpl.promises.writeFile, promisesMkdtemp: fsImpl.promises.mkdtemp,
      promisesMkdir: fsImpl.promises.mkdir, promisesRename: fsImpl.promises.rename,
      promisesUnlink: fsImpl.promises.unlink, promisesRm: fsImpl.promises.rm,
      mkdir: fsImpl.mkdir, mkdtemp: fsImpl.mkdtemp
    };
    fsImpl.mkdtempSync = function (prefix, ...args) {
      const result = originals.mkdtempSync.call(this, prefix, ...args);
      registerAttemptRoot(result); registerPrivateChild(result);
      return result;
    };
    fsImpl.mkdirSync = function (directory, ...args) {
      const result = originals.mkdirSync.call(this, directory, ...args);
      if (result !== undefined || fsImpl.existsSync(directory)) {
        registerAttemptRoot(directory); registerPrivateChild(directory);
      }
      return result;
    };
    if (typeof originals.mkdir === 'function') fsImpl.mkdir = function (directory, ...args) {
      const callbackIndex = args.findIndex(value => typeof value === 'function');
      if (callbackIndex < 0) return originals.mkdir.call(this, directory, ...args);
      const callback = args[callbackIndex], absolute = safePath(directory);
      args[callbackIndex] = function (error, ...callbackArgs) {
        if (!error) { registerAttemptRoot(absolute); registerPrivateChild(absolute); }
        return callback.call(this, error, ...callbackArgs);
      };
      return originals.mkdir.call(this, directory, ...args);
    };
    if (typeof originals.mkdtemp === 'function') fsImpl.mkdtemp = function (prefix, ...args) {
      const callbackIndex = args.findIndex(value => typeof value === 'function');
      if (callbackIndex < 0) return originals.mkdtemp.call(this, prefix, ...args);
      const callback = args[callbackIndex];
      args[callbackIndex] = function (error, directory, ...callbackArgs) {
        if (!error) { registerAttemptRoot(directory); registerPrivateChild(directory); }
        return callback.call(this, error, directory, ...callbackArgs);
      };
      return originals.mkdtemp.call(this, prefix, ...args);
    };
    fsImpl.promises.mkdtemp = async function (prefix, ...args) {
      const result = await originals.promisesMkdtemp.call(this, prefix, ...args);
      registerAttemptRoot(result); registerPrivateChild(result);
      return result;
    };
    fsImpl.promises.mkdir = async function (directory, ...args) {
      const result = await originals.promisesMkdir.call(this, directory, ...args);
      registerAttemptRoot(directory); registerPrivateChild(directory);
      return result;
    };
    fsImpl.openSync = function (file, ...args) {
      const fd = originals.openSync.call(this, file, ...args);
      const absolute = safePath(file);
      fdPaths.set(fd, absolute);
      observePath(absolute);
      return fd;
    };
    fsImpl.closeSync = function (fd) {
      try { return originals.closeSync.call(this, fd); }
      finally { fdPaths.delete(fd); }
    };
    fsImpl.writeSync = function (fd, ...args) {
      const count = originals.writeSync.call(this, fd, ...args);
      const file = fdPaths.get(fd);
      if (file) observePath(file);
      return count;
    };
    fsImpl.writeFileSync = function (file, ...args) {
      const result = originals.writeFileSync.call(this, file, ...args);
      observePath(safePath(file));
      return result;
    };
    fsImpl.appendFileSync = function (file, ...args) {
      const result = originals.appendFileSync.call(this, file, ...args);
      observePath(safePath(file));
      return result;
    };
    fsImpl.renameSync = function (oldPath, newPath) {
      const oldFile = safePath(oldPath), newFile = safePath(newPath);
      const result = originals.renameSync.call(this, oldPath, newPath);
      forgetPath(oldFile); observePath(newFile);
      return result;
    };
    fsImpl.unlinkSync = function (file) {
      const absolute = safePath(file), result = originals.unlinkSync.call(this, file);
      forgetPath(absolute);
      return result;
    };
    fsImpl.rmSync = function (file, options) {
      const absolute = safePath(file), result = originals.rmSync.call(this, file, options);
      forgetPath(absolute, true);
      return result;
    };
    fsImpl.rmdirSync = function (directory, options) {
      const absolute = safePath(directory), result = originals.rmdirSync.call(this, directory, options);
      forgetPath(absolute, true);
      return result;
    };
    if (typeof originals.write === 'function') fsImpl.write = function (fd, ...args) {
      const callbackIndex = args.findIndex(value => typeof value === 'function');
      if (callbackIndex < 0) return originals.write.call(this, fd, ...args);
      const callback = args[callbackIndex], file = fdPaths.get(fd);
      args[callbackIndex] = function (...callbackArgs) {
        if (file) observePath(file);
        return callback.apply(this, callbackArgs);
      };
      return originals.write.call(this, fd, ...args);
    };
    if (typeof originals.writeFile === 'function') fsImpl.writeFile = function (file, data, ...args) {
      const callbackIndex = args.findIndex(value => typeof value === 'function');
      if (callbackIndex < 0) return originals.writeFile.call(this, file, data, ...args);
      const callback = args[callbackIndex], absolute = safePath(file);
      args[callbackIndex] = function (...callbackArgs) {
        if (!callbackArgs[0]) observePath(absolute);
        return callback.apply(this, callbackArgs);
      };
      return originals.writeFile.call(this, file, data, ...args);
    };
    if (typeof originals.createWriteStream === 'function') fsImpl.createWriteStream = function (file, ...args) {
      const absolute = safePath(file), stream = originals.createWriteStream.call(this, file, ...args);
      stream.on('finish', () => observePath(absolute));
      return stream;
    };
    fsImpl.promises.open = async function (file, ...args) {
      const absolute = safePath(file), handle = await originals.promisesOpen.call(this, file, ...args);
      const originalWrite = handle.write.bind(handle), originalWriteFile = handle.writeFile.bind(handle);
      const originalClose = handle.close.bind(handle);
      handle.write = async (...writeArgs) => { const result = await originalWrite(...writeArgs); observePath(absolute); return result; };
      handle.writeFile = async (...writeArgs) => { const result = await originalWriteFile(...writeArgs); observePath(absolute); return result; };
      handle.close = async (...closeArgs) => { try { return await originalClose(...closeArgs); } finally { observePath(absolute); } };
      observePath(absolute);
      return handle;
    };
    fsImpl.promises.writeFile = async function (file, data, ...args) {
      const result = await originals.promisesWriteFile.call(this, file, data, ...args);
      observePath(safePath(file));
      return result;
    };
    fsImpl.promises.rename = async function (oldPath, newPath) {
      const oldFile = safePath(oldPath), newFile = safePath(newPath);
      const result = await originals.promisesRename.call(this, oldPath, newPath);
      forgetPath(oldFile); observePath(newFile);
      return result;
    };
    fsImpl.promises.unlink = async function (file) {
      const absolute = safePath(file), result = await originals.promisesUnlink.call(this, file);
      forgetPath(absolute);
      return result;
    };
    fsImpl.promises.rm = async function (file, options) {
      const absolute = safePath(file), result = await originals.promisesRm.call(this, file, options);
      forgetPath(absolute, true);
      return result;
    };
    observePath(archive);
    seedTree(workspace);
  }
  function stop() {
    if (!active) return;
    Object.assign(fsImpl, {
      mkdtempSync: originals.mkdtempSync, mkdirSync: originals.mkdirSync,
      openSync: originals.openSync, closeSync: originals.closeSync, writeSync: originals.writeSync,
      writeFileSync: originals.writeFileSync, appendFileSync: originals.appendFileSync,
      renameSync: originals.renameSync, unlinkSync: originals.unlinkSync, rmSync: originals.rmSync,
      rmdirSync: originals.rmdirSync, write: originals.write, writeFile: originals.writeFile,
      createWriteStream: originals.createWriteStream, mkdir: originals.mkdir, mkdtemp: originals.mkdtemp
    });
    fsImpl.promises.open = originals.promisesOpen;
    fsImpl.promises.writeFile = originals.promisesWriteFile;
    fsImpl.promises.mkdtemp = originals.promisesMkdtemp;
    fsImpl.promises.mkdir = originals.promisesMkdir;
    fsImpl.promises.rename = originals.promisesRename;
    fsImpl.promises.unlink = originals.promisesUnlink;
    fsImpl.promises.rm = originals.promisesRm;
    fdPaths.clear(); active = false;
  }
  function report() { return { current: { ...current }, peak: { ...peak } }; }
  return { start, stop, report, preparedRootsAtAdmission, get attemptRoots() { return [...attemptRoots]; } };
}

function directoryInventory(directory, fsImpl = fs) {
  const rows = [];
  function walk(current, prefix = '') {
    if (!fsImpl.existsSync(current)) return;
    for (const name of fsImpl.readdirSync(current).sort()) {
      const absolute = path.join(current, name), relative = path.posix.join(prefix, name), stat = fsImpl.lstatSync(absolute);
      if (stat.isSymbolicLink()) throw new Error('unsafe inventory path');
      if (stat.isDirectory()) walk(absolute, relative);
      else if (stat.isFile()) rows.push({ path: relative, size: stat.size, sha256: hashFile(absolute) });
      else throw new Error('unsafe inventory entry');
    }
  }
  walk(directory);
  return { count: rows.length, digest: hash(Buffer.from(JSON.stringify(rows))), rows };
}

function hashFile(file, fsImpl = fs) {
  const block = Buffer.alloc(65536), digest = crypto.createHash('sha256'), fd = fsImpl.openSync(file, 'r');
  try { let count; while ((count = fsImpl.readSync(fd, block, 0, block.length, null))) digest.update(block.subarray(0, count)); }
  finally { fsImpl.closeSync(fd); }
  return digest.digest('hex');
}

function findLocalDataOffset(archivePath, wantedName, fsImpl = fs) {
  const fd = fsImpl.openSync(archivePath, 'r');
  const block = Buffer.alloc(65536), signature = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
  let position = 0, carry = Buffer.alloc(0), result = null;
  try {
    for (;;) {
      const count = fsImpl.readSync(fd, block, 0, block.length, position);
      if (!count) break;
      const joined = carry.length ? Buffer.concat([carry, block.subarray(0, count)]) : block.subarray(0, count);
      const base = position - carry.length;
      let offset = 0;
      while ((offset = joined.indexOf(signature, offset)) >= 0) {
        const absolute = base + offset, header = Buffer.alloc(30);
        if (fsImpl.readSync(fd, header, 0, header.length, absolute) === header.length &&
            header.readUInt32LE(0) === 0x04034b50) {
          const nameLength = header.readUInt16LE(26), extraLength = header.readUInt16LE(28);
          if (nameLength > 0 && nameLength < 4096) {
            const nameBytes = Buffer.alloc(nameLength);
            if (fsImpl.readSync(fd, nameBytes, 0, nameLength, absolute + 30) === nameLength &&
                nameBytes.toString('utf8') === wantedName) result = absolute + 30 + nameLength + extraLength;
          }
        }
        offset += 4;
      }
      position += count;
      carry = Buffer.from(joined.subarray(Math.max(0, joined.length - 3)));
    }
  } finally { fsImpl.closeSync(fd); }
  if (!Number.isSafeInteger(result)) throw new Error('wanted encrypted entry was not found');
  return result;
}

function damageRecordedArchive(archivePath, outputPath, entryName, fsImpl = fs) {
  fsImpl.copyFileSync(archivePath, outputPath, fs.constants.COPYFILE_EXCL);
  const offset = findLocalDataOffset(outputPath, entryName, fsImpl) + 18;
  const fd = fsImpl.openSync(outputPath, 'r+'), byte = Buffer.alloc(1);
  try {
    if (fsImpl.readSync(fd, byte, 0, 1, offset) !== 1) throw new Error('encrypted payload byte missing');
    byte[0] ^= 0x01;
    if (fsImpl.writeSync(fd, byte, 0, 1, offset) !== 1) throw new Error('encrypted payload byte could not be changed');
    fsImpl.fsyncSync(fd);
  } finally { fsImpl.closeSync(fd); }
  return { sha256: hashFile(outputPath, fsImpl), size: fsImpl.statSync(outputPath).size };
}

function verifySourceFixture(fixture) {
  for (const [archiveName, expected] of fixture.expected) {
    const file = path.join(fixture.sourceRoot, archiveName);
    const stat = fs.statSync(file);
    if (stat.size !== expected.size || hashFile(file) !== expected.sha256) throw new Error('source fixture changed');
  }
  return true;
}

function instrumentEntryDecode(zip, targetName, onProgress) {
  const prototype = zip.ZipReader?.prototype;
  if (!prototype || typeof prototype.getEntriesGenerator !== 'function') throw new Error('native entry lifecycle unavailable');
  const originalGenerator = prototype.getEntriesGenerator;
  prototype.getEntriesGenerator = async function* (...args) {
    for await (const entry of originalGenerator.apply(this, args)) {
      if (entry.filename !== targetName) { yield entry; continue; }
      const originalGetData = entry.getData;
      entry.getData = async function (output, options = {}) {
        await onProgress({ lifecycle: 'started', sourceBytes: 0, decodedBytes: 0, completed: false, signal: options.signal });
        const forwardingController = new AbortController();
        const abort = () => forwardingController.abort();
        options.signal?.addEventListener('abort', abort, { once: true });
        if (options.signal?.aborted) abort();
        const transform = new TransformStream({ async transform(chunk, controller) {
          await onProgress({ lifecycle: 'reading', decodedBytes: chunk.byteLength, signal: options.signal });
          controller.enqueue(chunk);
        } });
        const forwarding = transform.readable.pipeTo(output, {
          signal: forwardingController.signal, preventAbort: Boolean(options.preventAbort), preventClose: Boolean(options.preventClose)
        });
        forwarding.catch(() => {});
        try {
          const value = await originalGetData.call(this, transform.writable, options);
          await forwarding;
          onProgress({ lifecycle: 'completed', completed: true });
          return value;
        } catch (error) {
          forwardingController.abort();
          await forwarding.catch(() => {});
          onProgress({ lifecycle: 'failed', completed: false });
          throw error;
        } finally { options.signal?.removeEventListener('abort', abort); }
      };
      yield entry;
    }
  };
  return () => { prototype.getEntriesGenerator = originalGenerator; };
}

function installNoRemoteAssets() {
  const counters = { fetch: 0, worker: 0, wasm: 0 };
  const threads = require('node:worker_threads');
  const saved = { fetch: global.fetch, Worker: global.Worker, threadWorker: threads.Worker, wasm: {} };
  global.fetch = async () => { counters.fetch += 1; throw new Error('remote asset use forbidden'); };
  global.Worker = class { constructor() { counters.worker += 1; throw new Error('worker use forbidden'); } };
  threads.Worker = global.Worker;
  for (const name of ['compile', 'compileStreaming', 'instantiate', 'instantiateStreaming']) {
    saved.wasm[name] = WebAssembly[name];
    WebAssembly[name] = async () => { counters.wasm += 1; throw new Error('WebAssembly use forbidden'); };
  }
  return { counters, restore() {
    Object.assign(global, { fetch: saved.fetch, Worker: saved.Worker });
    threads.Worker = saved.threadWorker;
    for (const [name, value] of Object.entries(saved.wasm)) WebAssembly[name] = value;
  } };
}

function observePreparedRootsAtAdmission(observer, expected = 2) {
  const roots = observer.preparedRootsAtAdmission();
  if (roots.length !== expected || roots.some(root => !root.privateRoot || root.fileCount < 1 || root.logicalBytes < 1)) {
    throw new Error('prepared-root admission proof failed');
  }
  return { observedAtMutationLockAdmission: true, preparedRootCount: roots.length,
    roots, rootIdentitiesDistinct: new Set(roots.map(root => root.identitySha256)).size === roots.length };
}

function routeQuiescentNow(environment, fsImpl = fs) {
  const names = fsImpl.existsSync(environment.stagingDir) ? fsImpl.readdirSync(environment.stagingDir) : [];
  return environment.router.restoreOperationInFlight.size === 0 &&
    !names.some(name => /attempt|operation/i.test(name) || /^restore-upload-.*\.tmp$/.test(name));
}

module.exports = { createStorageObserver, directoryInventory, hashFile, verifySourceFixture,
  findLocalDataOffset, damageRecordedArchive, instrumentEntryDecode, installNoRemoteAssets,
  observePreparedRootsAtAdmission, dateString, validDate, writeSmall, prepareTarget,
  hashForReport: hash, routeQuiescentNow };
