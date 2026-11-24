'use strict';

// Cold storage only. The coordinator must prove terminal eligibility, expiry,
// and hold the exact pending-intent fence before calling either mutator.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { fsyncDirectory } = require('../../lib/atomic-write');
const { trustedDirectory, readPrivateRegularFile, writeExclusivePrivateFile } = require('./admin-store-private');
const { verifySourceRetentionTestRepository } = require('./source-history-isolation');
const { readNames, absent } = require('./source-supervision-retirement-view');
const { SOURCE_HISTORY_ROOT: ROOT, SOURCE_HISTORY_PENDING } = require('./source-history-control');

const LIVE = 'delivery-supervision-v1', V1 = 'delivery-source-v1';
const ID = /^[a-f0-9]{32}$/, HASH = /^[a-f0-9]{64}$/, LIMIT = 131072;
const fail = () => { throw new Error('Source history bundle unavailable.'); };
const hash = b => crypto.createHash('sha256').update(b).digest('hex');
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const branded = new WeakMap();
const namesSorted = (directory, max) => readNames(directory, max).sort();
function id(value) { if (typeof value !== 'string' || !ID.test(value)) fail(); }
function dates({ settledAtMs, adoptedAtMs }) {
  return Number.isSafeInteger(adoptedAtMs) && adoptedAtMs >= 0 && (settledAtMs === null ||
    Number.isSafeInteger(settledAtMs) && settledAtMs >= 0 && settledAtMs <= adoptedAtMs);
}
function freezeTree(value) {
  if (value && typeof value === 'object') { Object.values(value).forEach(freezeTree); Object.freeze(value); }
  return value;
}
function statDirectory(directory, inodes, device) {
  const s = trustedDirectory(directory, { privateMode: true, inodeMap: inodes });
  if (s.uid !== process.getuid() || s.dev !== device) fail();
  return { device: s.dev, inode: s.ino, mode: s.mode & 0o777 };
}
function fileState(file, inodes, device, name = path.basename(file)) {
  const r = readPrivateRegularFile(file, { maxBytes: LIMIT, inodeMap: inodes });
  if (r.stat.dev !== device) fail();
  return { name, bytes: r.bytes.length, sha256: hash(r.bytes), device: r.stat.dev,
    inode: r.stat.ino, mode: r.stat.mode & 0o777 };
}
function nativeState(directory, inodes, device, bound) {
  const identity = statDirectory(directory, inodes, device);
  const names = namesSorted(directory, 132);
  const seq = names.filter(n => /^[1-9][0-9]*\.json$/.test(n)).map(n => Number(n.slice(0, -5))).sort((a, b) => a - b);
  if (!seq.length || seq.length > 128 || seq.some((n, i) => n !== i + 1)) fail();
  const required = ['registry.json', 'head.json', ...seq.map(n => `${n}.json`)];
  if (bound) required.push('binding.json', 'seal.json');
  if (!eq(names, required.sort())) fail();
  const files = names.map(n => fileState(path.join(directory, n), inodes, device, n));
  if (!eq(namesSorted(directory, 132), names)) fail();
  return { identity, sequence: seq.length, names, files };
}
function journalState(common, op, inodes, device) {
  if (op === null) return null;
  id(op);
  const root = path.join(common, V1);
  const locator = path.join(root, `${op}.locator`);
  const dirIdentity = statDirectory(locator, inodes, device);
  if (!eq(namesSorted(locator, 2), ['binding.json'])) fail();
  const files = [
    { relative: `${op}.locator/binding.json`, file: path.join(locator, 'binding.json') },
    { relative: `${op}.cleanup`, file: path.join(root, `${op}.cleanup`) },
    { relative: `operations/${op}.json`, file: path.join(root, 'operations', `${op}.json`) }
  ].map(x => ({ relative: x.relative, state: fileState(x.file, inodes, device, x.relative) }));
  return { locator: dirIdentity, files };
}
function snapshot(common, requestId, operationId, inodes) {
  id(requestId);
  if (operationId !== null) id(operationId);
  const commonStat = trustedDirectory(common, { privateMode: true, inodeMap: inodes });
  const device = commonStat.dev;
  const liveRoot = path.join(common, LIVE);
  const liveIdentity = statDirectory(liveRoot, inodes, device);
  const native = nativeState(path.join(liveRoot, requestId), inodes, device, operationId !== null);
  const journal = journalState(common, operationId, inodes, device);
  return freezeTree({ version: 2, requestId, operationId,
    common: { device, inode: commonStat.ino }, live: liveIdentity, native, journal });
}
function requireBrand(handle) {
  try { return verifySourceRetentionTestRepository(handle); } catch (_) { fail(); }
}
function statePath(common, requestId) { return path.join(common, ROOT, 'records', requestId.slice(0, 2), requestId); }
function fence(common, digest, inodes, action, requestId, pin) {
  if (typeof digest !== 'string' || !HASH.test(digest)) fail();
  const pending = readPrivateRegularFile(path.join(common, ROOT, SOURCE_HISTORY_PENDING), { maxBytes: 32768, inodeMap: inodes });
  const intent = JSON.parse(pending.text);
  if (hash(pending.bytes) !== digest || pending.text !== JSON.stringify(intent) ||
      intent?.version !== 2 || intent.action !== action) fail();
  if (action === 'archive-batch' || action === 'restore-batch') {
    const member = intent.members?.find(item => item.requestId === requestId);
    if (intent.requestId !== intent.members?.[0]?.requestId || !member || !pin ||
        !eq(member, pin)) fail();
  } else if (intent.requestId !== requestId) fail();
}
function move(source, target) {
  const py = 'import ctypes,os,sys\nf=ctypes.CDLL(None,use_errno=True).renameat2\nr=f(-100,os.fsencode(sys.argv[1]),-100,os.fsencode(sys.argv[2]),1)\nsys.exit(0 if r==0 else ctypes.get_errno())';
  const r = spawnSync('/usr/bin/python3', ['-I', '-S', '-B', '-c', py, source, target], {
    env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' }, stdio: 'ignore', timeout: 5000, killSignal: 'SIGKILL'
  });
  if (r.error || r.status !== 0) fail();
  fsyncDirectory(fs, path.dirname(source));
  fsyncDirectory(fs, path.dirname(target));
}
function verifyArchive(common, requestId, inodes) {
  id(requestId);
  const dir = statePath(common, requestId);
  const ds = trustedDirectory(dir, { privateMode: true, inodeMap: inodes });
  const manifestRead = readPrivateRegularFile(path.join(dir, 'manifest.json'), { maxBytes: 32768, inodeMap: inodes });
  const manifest = JSON.parse(manifestRead.text);
  const keys = 'adoptedAtMs,common,intentDigest,journal,live,native,operationId,requestId,settledAtMs,snapshotDigest,version';
  const commonStat = trustedDirectory(common, { privateMode: true, inodeMap: inodes });
  if (manifestRead.text !== JSON.stringify(manifest) || manifest.version !== 2 || manifest.requestId !== requestId ||
      Object.keys(manifest).sort().join(',') !== keys || typeof manifest.intentDigest !== 'string' ||
      !HASH.test(manifest.intentDigest) || manifest.settledAtMs !== null || !dates(manifest) ||
      !HASH.test(manifest.snapshotDigest) ||
      !eq(namesSorted(dir, 5), manifest.operationId === null
        ? ['completion.json', 'intent.json', 'manifest.json', 'native']
        : ['completion.json', 'intent.json', 'journal', 'manifest.json', 'native'])) fail();
  const intentRead = readPrivateRegularFile(path.join(dir, 'intent.json'), { maxBytes: 32768, inodeMap: inodes });
  const intent = JSON.parse(intentRead.text);
  const intentKeys = 'action,adoptedAtMs,generation,nativeProof,operationId,proofDigest,requestId,scopeId,snapshotDigest,version';
  if (intentRead.text !== JSON.stringify(intent) || hash(intentRead.bytes) !== manifest.intentDigest ||
      intent.version !== 2 || intent.action !== 'archive' || intent.requestId !== requestId ||
      Object.keys(intent).sort().join(',') !== intentKeys || typeof intent.scopeId !== 'string' || !HASH.test(intent.scopeId) ||
      !Number.isSafeInteger(intent.generation) || (manifest.operationId === null
        ? intent.generation !== 0 || intent.scopeId !== '0'.repeat(64)
        : intent.generation < 1 || intent.nativeProof?.generation !== intent.generation ||
          intent.nativeProof?.operationId !== manifest.operationId) ||
      intent.operationId !== manifest.operationId || intent.adoptedAtMs !== manifest.adoptedAtMs ||
      intent.snapshotDigest !== manifest.snapshotDigest || intent.proofDigest !== hash(Buffer.from(JSON.stringify(intent.nativeProof))) ||
      intent.nativeProof?.requestId !== requestId ||
      !eq(intent.nativeProof.identity, { device: manifest.native.identity.device, inode: manifest.native.identity.inode }) ||
      !eq(intent.nativeProof.files, manifest.native.files.map(f => [f.name, f.sha256]))) fail();
  if (commonStat.dev !== ds.dev || !eq(manifest.common, { device: commonStat.dev, inode: commonStat.ino }) ||
      !eq(manifest.live, statDirectory(path.join(common, LIVE), inodes, ds.dev))) fail();
  const native = nativeState(path.join(dir, 'native'), inodes, ds.dev, manifest.operationId !== null);
  if (!eq(native, manifest.native)) fail();
  let journal = null;
  const jdir = path.join(dir, 'journal');
  if (manifest.operationId !== null) {
    id(manifest.operationId);
    if (!eq(namesSorted(jdir, 5), ['cleanup.json', 'operation.json', 'locator'].sort())) fail();
    const locator = path.join(jdir, 'locator');
    const locatorIdentity = statDirectory(locator, inodes, ds.dev);
    if (!eq(namesSorted(locator, 2), ['binding.json'])) fail();
    const files = [
      { relative: `${manifest.operationId}.locator/binding.json`, file: path.join(locator, 'binding.json') },
      { relative: `${manifest.operationId}.cleanup`, file: path.join(jdir, 'cleanup.json') },
      { relative: `operations/${manifest.operationId}.json`, file: path.join(jdir, 'operation.json') }
    ].map(x => ({ relative: x.relative, state: fileState(x.file, inodes, ds.dev, x.relative) }));
    journal = { locator: locatorIdentity, files };
    if (!eq(journal, manifest.journal)) fail();
  } else if (manifest.journal !== null || !absent(jdir)) fail();
  const reconstructed = { version: 2, requestId: manifest.requestId, operationId: manifest.operationId,
    common: manifest.common, live: manifest.live, native: manifest.native, journal: manifest.journal };
  if (hash(Buffer.from(JSON.stringify(reconstructed))) !== manifest.snapshotDigest) fail();
  const completionRead = readPrivateRegularFile(path.join(dir, 'completion.json'), { maxBytes: 4096, inodeMap: inodes });
  const completion = JSON.parse(completionRead.text);
  if (completionRead.text !== JSON.stringify(completion) || !eq(Object.keys(completion).sort(), ['intentDigest', 'manifestDigest', 'version']) ||
      completion.version !== 2 || completion.intentDigest !== manifest.intentDigest ||
      completion.manifestDigest !== hash(manifestRead.bytes)) fail();
  if (!absent(path.join(common, LIVE, requestId))) fail();
  if (manifest.operationId !== null) {
    const root = path.join(common, V1);
    for (const rel of [`${manifest.operationId}.locator`, `${manifest.operationId}.cleanup`, `operations/${manifest.operationId}.json`])
      if (!absent(path.join(root, rel))) fail();
  }
  return { manifest, digest: hash(manifestRead.bytes) };
}

function createSourceHistoryBundleStore(repository) {
  const common = requireBrand(repository);
  const store = Object.freeze({
    capture(requestId, operationId = null) {
      requireBrand(repository);
      const value = snapshot(common, requestId, operationId, new Map());
      branded.set(value, repository);
      return value;
    },
    moveToArchive(value, options) {
      requireBrand(repository);
      const inodes = new Map();
      const cap = require('./source-history-coordinator').verifySourceHistoryTransactionCapability(options, repository);
      if (branded.get(value) !== repository || cap.common !== common || !['archive', 'archive-batch'].includes(cap.action) ||
          (cap.action === 'archive' ? cap.requestId !== value.requestId : cap.memberRequestId !== value.requestId) ||
          cap.operationId !== value.operationId ||
          cap.snapshotDigest !== hash(Buffer.from(JSON.stringify(value))) || !Number.isSafeInteger(cap.adoptedAtMs)) fail();
      const batch = cap.action === 'archive-batch';
      const memberIntent = batch ? Buffer.from(JSON.stringify(cap.memberIntent)) : null;
      const memberPin = batch ? { requestId: value.requestId, intentDigest: hash(memberIntent),
        snapshotDigest: cap.snapshotDigest } : null;
      const check = () => { requireBrand(repository); fence(common, cap.intentDigest, inodes, cap.action,
        value.requestId, memberPin); };
      check();
      const pending = readPrivateRegularFile(path.join(common, ROOT, SOURCE_HISTORY_PENDING), { maxBytes: 32768, inodeMap: inodes });
      const pendingValue = JSON.parse(pending.text);
      const intentBytes = batch ? memberIntent : pending.bytes;
      if (hash(pending.bytes) !== cap.intentDigest || pending.text !== JSON.stringify(pendingValue) ||
          pendingValue.action !== cap.action || (batch ? pendingValue.requestId !== cap.outerRequestId :
            pendingValue.requestId !== cap.requestId) || batch &&
          (!pendingValue.members?.some(member => member.requestId === value.requestId &&
            member.intentDigest === hash(memberIntent) && member.snapshotDigest === cap.snapshotDigest) ||
            cap.outerDigest !== cap.intentDigest) || !batch && pendingValue.requestId !== cap.requestId ||
          pendingValue.operationId !== cap.operationId || pendingValue.scopeId !== cap.scopeId ||
          !batch && (pendingValue.snapshotDigest !== cap.snapshotDigest || pendingValue.adoptedAtMs !== cap.adoptedAtMs ||
          pendingValue.proofDigest !== hash(Buffer.from(JSON.stringify(pendingValue.nativeProof))))) fail();
      if (!eq(snapshot(common, value.requestId, value.operationId, inodes), value)) fail();
      const destination = statePath(common, value.requestId);
      const records = path.join(common, ROOT, 'records');
      if (absent(records)) { fs.mkdirSync(records, { mode: 0o700 }); fsyncDirectory(fs, path.dirname(records)); }
      trustedDirectory(records, { privateMode: true, inodeMap: inodes });
      const parent = path.dirname(destination);
      if (absent(parent)) fs.mkdirSync(parent, { mode: 0o700 });
      trustedDirectory(parent, { privateMode: true, inodeMap: inodes });
      fsyncDirectory(fs, records);
      fs.mkdirSync(destination, { mode: 0o700 }); // exclusive: never adopt a partial destination
      fsyncDirectory(fs, parent);
      trustedDirectory(destination, { privateMode: true, inodeMap: inodes });
      writeExclusivePrivateFile(path.join(destination, 'intent.json'), intentBytes, { maxBytes: 32768, inodeMap: inodes });
      const nativeSource = path.join(common, LIVE, value.requestId);
      check();
      move(nativeSource, path.join(destination, 'native'));
      if (value.operationId !== null) {
        const jdir = path.join(destination, 'journal');
        fs.mkdirSync(jdir, { mode: 0o700 });
        fsyncDirectory(fs, destination);
        const op = value.operationId, live = path.join(common, V1);
        check();
        move(path.join(live, `${op}.locator`), path.join(jdir, 'locator'));
        check();
        move(path.join(live, `${op}.cleanup`), path.join(jdir, 'cleanup.json'));
        check();
        move(path.join(live, 'operations', `${op}.json`), path.join(jdir, 'operation.json'));
        fsyncDirectory(fs, path.join(jdir, 'locator'));
      }
      check();
      const manifest = { version: 2, requestId: value.requestId, operationId: value.operationId,
        common: value.common, live: value.live, intentDigest: hash(intentBytes), settledAtMs: null,
        adoptedAtMs: cap.adoptedAtMs, native: value.native, journal: value.journal,
        snapshotDigest: cap.snapshotDigest };
      writeExclusivePrivateFile(path.join(destination, 'manifest.json'), JSON.stringify(manifest), { inodeMap: inodes });
      const manifestDigest = hash(Buffer.from(JSON.stringify(manifest)));
      writeExclusivePrivateFile(path.join(destination, 'completion.json'),
        JSON.stringify({ version: 2, intentDigest: hash(intentBytes), manifestDigest }), { inodeMap: inodes });
      return store.readArchive(value.requestId);
    },
    readArchive(requestId) {
      requireBrand(repository);
      id(requestId);
      const dir = statePath(common, requestId);
      if (absent(dir)) return null;
      return freezeTree(verifyArchive(common, requestId, new Map()));
    },
    removeArchive(requestId, options) {
      requireBrand(repository);
      id(requestId);
      const inodes = new Map();
      const cap = require('./source-history-coordinator').verifySourceHistoryTransactionCapability(options, repository);
      if (cap.common !== common || cap.action !== 'expire' || cap.requestId !== requestId ||
          typeof cap.manifestDigest !== 'string') fail();
      const pending = readPrivateRegularFile(path.join(common, ROOT, SOURCE_HISTORY_PENDING), { maxBytes: 32768, inodeMap: inodes });
      const pendingValue = JSON.parse(pending.text);
      if (hash(pending.bytes) !== cap.intentDigest || pending.text !== JSON.stringify(pendingValue) ||
          pendingValue.operationId !== cap.operationId || pendingValue.scopeId !== cap.scopeId ||
          pendingValue.manifestDigest !== cap.manifestDigest) fail();
      fence(common, cap.intentDigest, inodes, 'expire', requestId);
      const valid = verifyArchive(common, requestId, inodes);
      if (valid.digest !== cap.manifestDigest) fail();
      const dir = statePath(common, requestId);
      requireBrand(repository);
      fence(common, cap.intentDigest, inodes, 'expire', requestId);
      fs.rmSync(dir, { recursive: true });
      fsyncDirectory(fs, path.dirname(dir));
      return true;
    },
    restoreBatchMember(requestId, manifestDigest, options) {
      requireBrand(repository);
      id(requestId);
      const inodes = new Map();
      const cap = require('./source-history-coordinator').verifySourceHistoryTransactionCapability(options, repository);
      if (cap.common !== common || cap.action !== 'restore-batch' || cap.memberRequestId !== requestId ||
          cap.manifestDigest !== manifestDigest || typeof cap.outerDigest !== 'string' ||
          !HASH.test(cap.outerDigest)) fail();
      const pendingRead = readPrivateRegularFile(path.join(common, ROOT, SOURCE_HISTORY_PENDING),
        { maxBytes: 32768, inodeMap: inodes });
      const pending = JSON.parse(pendingRead.text);
      const pin = pending.members?.find(member => member.requestId === requestId);
      if (hash(pendingRead.bytes) !== cap.intentDigest || pendingRead.text !== JSON.stringify(pending) ||
          pending.action !== 'restore-batch' || pending.requestId !== cap.outerRequestId ||
          cap.outerDigest !== cap.intentDigest || !pin || pin.manifestDigest !== manifestDigest ||
          cap.memberIntentDigest !== pin.intentDigest) fail();
      const archive = verifyArchive(common, requestId, inodes);
      if (archive.digest !== manifestDigest || archive.manifest.operationId !== null) fail();
      const preserved = ['intent.json', 'manifest.json', 'completion.json'].map(name =>
        readPrivateRegularFile(path.join(statePath(common, requestId), name), { maxBytes: LIMIT, inodeMap: inodes })
          .bytes);
      const live = path.join(common, LIVE, requestId), dir = statePath(common, requestId);
      if (!absent(live)) fail();
      const root = path.join(common, ROOT), batches = path.join(root, 'batches');
      if (absent(batches)) { fs.mkdirSync(batches, { mode: 0o700 }); fsyncDirectory(fs, root); }
      trustedDirectory(batches, { privateMode: true, inodeMap: inodes });
      const audit = path.join(batches, cap.outerDigest), envelopes = path.join(audit, 'envelopes');
      if (absent(audit)) { fs.mkdirSync(audit, { mode: 0o700 }); fsyncDirectory(fs, batches); }
      trustedDirectory(audit, { privateMode: true, inodeMap: inodes });
      if (absent(envelopes)) { fs.mkdirSync(envelopes, { mode: 0o700 }); fsyncDirectory(fs, audit); }
      trustedDirectory(envelopes, { privateMode: true, inodeMap: inodes });
      const retained = path.join(envelopes, requestId);
      if (!absent(retained)) fail();
      const liveRoot = path.join(common, LIVE);
      trustedDirectory(liveRoot, { privateMode: true, inodeMap: inodes });
      if (!absent(live)) fail();
      requireBrand(repository);
      fence(common, cap.intentDigest, inodes, 'restore-batch', requestId,
        { requestId, intentDigest: pin.intentDigest, manifestDigest: pin.manifestDigest });
      move(dir, retained);
      const retainedNative = path.join(retained, 'native');
      if (!absent(live)) fail();
      move(retainedNative, live);
      const restoredNative = nativeState(live, inodes, archive.manifest.common.device, false);
      if (!eq(restoredNative, archive.manifest.native) || !absent(dir)) fail();
      ['intent.json', 'manifest.json', 'completion.json'].forEach((name, index) => {
        const current = readPrivateRegularFile(path.join(retained, name), { maxBytes: LIMIT, inodeMap: inodes });
        if (!current.bytes.equals(preserved[index])) fail();
      });
      fence(common, cap.intentDigest, inodes, 'restore-batch', requestId,
        { requestId, intentDigest: pin.intentDigest, manifestDigest: pin.manifestDigest });
      return Object.freeze({ requestId, manifestDigest, identity: archive.manifest.native.identity });
    }
  });
  return store;
}
module.exports = { createSourceHistoryBundleStore, SOURCE_HISTORY_ROOT: ROOT };
