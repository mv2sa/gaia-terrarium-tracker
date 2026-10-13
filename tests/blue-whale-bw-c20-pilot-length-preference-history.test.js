'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { createCarePreferenceHistoryStore } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-care-preference-history');
const { canonicalJson } = require('../tools/blue-whale/bw-c20-durable-admission/db-projection');

const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const REFUSED = expect.objectContaining({ code: 'CARE_PREFERENCE_HISTORY_REFUSED' });
const FORMAT = 'bw-c20-length-preference-history';

function raw(text) { return Buffer.from(text, 'utf8'); }

function scopeKey(tid = 'terrarium_7-A') {
  return `${tid}__${hash(Buffer.from(`${tid}/care/resident-length-preferences.json`))}`;
}

function makeFs(overrides = {}) {
  return Object.assign({}, fs, overrides, { constants: fs.constants });
}

function sameReportedInodeFs(targetPath) {
  let firstIdentity = null;
  let descriptorAliases = 0;
  let pathnameAliases = 0;
  function projected(stat) {
    if (!firstIdentity) firstIdentity = { dev: stat.dev, ino: stat.ino };
    return {
      dev: firstIdentity.dev,
      ino: firstIdentity.ino,
      mode: stat.mode,
      nlink: stat.nlink,
      uid: stat.uid,
      size: stat.size,
      mtimeNs: stat.mtimeNs,
      ctimeNs: stat.ctimeNs,
      isFile: () => stat.isFile(),
      isDirectory: () => stat.isDirectory(),
      isSymbolicLink: () => stat.isSymbolicLink()
    };
  }
  function targetPathname(candidate) {
    try { return fs.realpathSync(candidate) === targetPath; }
    catch (_) { return false; }
  }
  function targetDescriptor(fd) {
    try { return fs.readlinkSync(`/proc/self/fd/${fd}`) === targetPath; }
    catch (_) { return false; }
  }
  return {
    fsImpl: makeFs({
      fstatSync(fd, options) {
        const stat = fs.fstatSync(fd, options);
        if (!targetDescriptor(fd)) return stat;
        descriptorAliases += 1;
        return projected(stat);
      },
      lstatSync(candidate, options) {
        const stat = fs.lstatSync(candidate, options);
        if (!targetPathname(candidate)) return stat;
        pathnameAliases += 1;
        return projected(stat);
      }
    }),
    aliasCounts() { return { descriptorAliases, pathnameAliases }; },
    reportedIdentity(stat) {
      if (!firstIdentity) throw new Error('No target object identity was observed');
      return { dev: String(firstIdentity.dev), ino: String(firstIdentity.ino), ctimeNs: String(stat.ctimeNs) };
    }
  };
}

describe('BW-C20 immutable care preference full-version history', () => {
  let scratch;
  let root;
  let key;

  beforeEach(() => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-pref-history-'));
    fs.chmodSync(scratch, 0o700);
    root = path.join(scratch, 'history');
    key = scopeKey();
  });

  afterEach(() => fs.rmSync(scratch, { recursive: true, force: true }));

  function store(fsImpl = fs, preferenceCosts = null, at = root) {
    return createCarePreferenceHistoryStore({ root: at, fsImpl, preferenceCosts });
  }

  function paths(ordinal, targetKey = key) {
    const dir = path.join(root, targetKey, 'versions');
    return {
      dir,
      object: path.join(dir, `${ordinal}.bin`),
      manifest: path.join(dir, `${ordinal}.manifest.json`)
    };
  }

  function createHistory(api = store()) {
    const first = raw('{"version":1,"future":{"keep":true},"residents":{"resident-1":{"unit":"mm","extra":"retained"}}}\n');
    const second = raw('{"version":1,"future":{"keep":true},"residents":{"resident-1":{"unit":"cm","extra":"retained"}}}\n');
    const genesis = api.ensureInitial({ scopeKey: key, bytes: first });
    const version2 = api.retainVersion({ scopeKey: key, version: '2', predecessorDigest: genesis.manifestDigest, bytes: second });
    const version3 = api.retainVersion({ scopeKey: key, version: '3', predecessorDigest: version2.manifestDigest, bytes: second });
    return { api, first, second, genesis, version2, version3 };
  }

  test('stores full opaque versions separately with exact manifest schema and a contiguous manifest-digest chain', () => {
    const { api, first, second, genesis, version2, version3 } = createHistory();
    expect(genesis).toMatchObject({ version: '1', versionOrdinal: '1', byteLength: first.length, objectHash: hash(first) });
    expect(genesis.manifest).toEqual({
      format: FORMAT,
      version: 1,
      scopeKey: key,
      ordinal: '1',
      predecessorDigest: null,
      byteLength: first.length,
      objectHash: hash(first),
      objectAllocation: {
        dev: genesis.objectAllocation.dev,
        ino: genesis.objectAllocation.ino,
        ctimeNs: genesis.objectAllocation.ctimeNs
      }
    });
    expect(Object.keys(genesis.manifest).sort()).toEqual([
      'byteLength', 'format', 'objectAllocation', 'objectHash', 'ordinal', 'predecessorDigest', 'scopeKey', 'version'
    ]);
    expect(fs.readFileSync(paths('1').object).equals(first)).toBe(true);
    expect(fs.readFileSync(paths('2').object).equals(second)).toBe(true);
    expect(fs.readFileSync(paths('3').object).equals(second)).toBe(true);
    expect(paths('2').object).not.toBe(paths('3').object);
    expect(version2.manifest.predecessorDigest).toBe(genesis.manifestDigest);
    expect(version3.manifest.predecessorDigest).toBe(version2.manifestDigest);
    expect(version2.manifestDigest).not.toBe(version3.manifestDigest);
    expect(genesis.manifestDigest).toBe(hash(Buffer.from(canonicalJson(genesis.manifest), 'utf8')));
    for (const record of [genesis, version2, version3]) {
      const objectStat = fs.lstatSync(paths(record.version).object, { bigint: true });
      const manifestStat = fs.lstatSync(paths(record.version).manifest, { bigint: true });
      for (const stat of [objectStat, manifestStat]) {
        expect(stat.isFile()).toBe(true);
        expect(stat.mode & 0o777n).toBe(0o600n);
        expect(stat.uid).toBe(BigInt(process.getuid()));
        expect(stat.nlink).toBe(1n);
      }
      expect(record.objectAllocation.ctimeNs).toBe(String(objectStat.ctimeNs));
      expect(record.manifest.objectAllocation).toEqual(record.objectAllocation);
      expect(record.manifestDigest).toBe(hash(Buffer.from(canonicalJson(record.manifest), 'utf8')));
    }

    const chain = api.verifyChain({ scopeKey: key, expectedTipVersion: '3', expectedTipDigest: version3.manifestDigest });
    expect(chain.versions.map(entry => entry.version)).toEqual(['1', '2', '3']);
    expect(chain.versions.map(entry => entry.bytes.toString('utf8'))).toEqual([
      first.toString('utf8'), second.toString('utf8'), second.toString('utf8')
    ]);
    expect(chain).toMatchObject({ tipVersion: '3', tipManifestDigest: version3.manifestDigest });
    expect(chain.versions.every(entry => entry.bytes.length === entry.byteLength)).toBe(true);
  });

  test('treats retained bytes as opaque and returns independent caller-owned byte copies', () => {
    const api = store();
    const arbitraryNativeBytes = Buffer.from([0x00, 0xff, 0xc3, 0x28, 0x0a, 0x7b, 0x7d]);
    const initial = api.ensureInitial({ scopeKey: key, bytes: arbitraryNativeBytes });
    expect(initial.bytes.equals(arbitraryNativeBytes)).toBe(true);
    initial.bytes.fill(0);
    expect(api.readVersion({ scopeKey: key, version: '1' }).bytes.equals(arbitraryNativeBytes)).toBe(true);
    const next = api.retainVersion({ scopeKey: key, version: '2', predecessorDigest: initial.manifestDigest, bytes: arbitraryNativeBytes });
    expect(next.bytes.equals(arbitraryNativeBytes)).toBe(true);
    expect(next.manifest.objectHash).toBe(hash(arbitraryNativeBytes));
  });

  test('keeps same-byte replacements as separate ordinals and never concatenates full versions', () => {
    const api = store();
    const bytes = raw('{"version":1,"residents":{}}\n');
    const first = api.ensureInitial({ scopeKey: key, bytes });
    const second = api.retainVersion({ scopeKey: key, version: '2', predecessorDigest: first.manifestDigest, bytes });
    expect(second.manifest.objectHash).toBe(first.manifest.objectHash);
    expect(second.version).not.toBe(first.version);
    expect(api.readVersion({ scopeKey: key, version: '1' }).bytes).toEqual(bytes);
    expect(api.readVersion({ scopeKey: key, version: '2' }).bytes).toEqual(bytes);
    expect(fs.readdirSync(paths('1').dir).sort()).toEqual([
      '1.bin', '1.manifest.json', '2.bin', '2.manifest.json'
    ]);
  });

  test('initial and exact historical retains are idempotent only after validating the entire chain', () => {
    const { api, first, second, genesis, version2, version3 } = createHistory();
    const againInitial = api.ensureInitial({ scopeKey: key, bytes: first });
    expect(againInitial.manifestDigest).toBe(genesis.manifestDigest);
    const againOldVersion = api.retainVersion({
      scopeKey: key, version: '2', predecessorDigest: genesis.manifestDigest, bytes: second
    });
    expect(againOldVersion.manifestDigest).toBe(version2.manifestDigest);
    expect(api.verifyChain({ scopeKey: key }).tipVersion).toBe(version3.version);
    expect(fs.readdirSync(paths('1').dir).length).toBe(6);
  });

  test('rejects a changed genesis and conflicting or non-successor full versions without changing old objects', () => {
    const { api, first, genesis, version2 } = createHistory();
    const firstObject = fs.readFileSync(paths('1').object);
    const secondObject = fs.readFileSync(paths('2').object);
    expect(() => api.ensureInitial({ scopeKey: key, bytes: raw('different') })).toThrow(REFUSED);
    expect(() => api.retainVersion({ scopeKey: key, version: '2', predecessorDigest: genesis.manifestDigest, bytes: raw('conflict') }))
      .toThrow(REFUSED);
    expect(() => api.retainVersion({ scopeKey: key, version: '4', predecessorDigest: version2.manifestDigest, bytes: raw('gap') }))
      .toThrow(REFUSED);
    expect(() => api.retainVersion({ scopeKey: key, version: '3', predecessorDigest: 'f'.repeat(64), bytes: raw('bad parent') }))
      .toThrow(REFUSED);
    expect(fs.readFileSync(paths('1').object).equals(firstObject)).toBe(true);
    expect(fs.readFileSync(paths('2').object).equals(secondObject)).toBe(true);
    expect(api.verifyChain({ scopeKey: key }).tipVersion).toBe('3');
    expect(first.length).toBeGreaterThan(0);
  });

  test('rejects retain before genesis and refuses a missing version one rather than reseeding', () => {
    const api = store();
    expect(() => api.retainVersion({ scopeKey: key, version: '2', predecessorDigest: 'a'.repeat(64), bytes: raw('x') }))
      .toThrow(REFUSED);
    fs.mkdirSync(path.join(root, key, 'versions'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(paths('2').object, raw('orphan'), { mode: 0o600, flag: 'wx' });
    expect(() => api.ensureInitial({ scopeKey: key, bytes: raw('new seed') })).toThrow(REFUSED);
    expect(() => api.verifyChain({ scopeKey: key })).toThrow(REFUSED);
    expect(fs.existsSync(paths('1').object)).toBe(false);
  });

  test('missing version one cannot be reseeded when later manifests and objects remain', () => {
    const { api } = createHistory();
    fs.unlinkSync(paths('1').object);
    fs.unlinkSync(paths('1').manifest);
    expect(() => api.verifyChain({ scopeKey: key })).toThrow(REFUSED);
    expect(() => api.ensureInitial({ scopeKey: key, bytes: raw('replacement genesis') })).toThrow(REFUSED);
    expect(fs.existsSync(paths('1').object)).toBe(false);
    expect(fs.existsSync(paths('2').object)).toBe(true);
  });

  test('reissued same ordinal changes its digest, recording bounded physical inode-reuse evidence', () => {
    let reuseObserved = false;
    let attempts = 0;
    let finalEvidence = null;
    for (let attempt = 0; attempt < 64 && !reuseObserved; attempt += 1) {
      attempts += 1;
      const attemptRoot = path.join(scratch, `reuse-${attempt}`);
      const api = store(fs, null, attemptRoot);
      const initial = api.ensureInitial({ scopeKey: key, bytes: raw('stable genesis') });
      const bytes = raw('same version bytes');
      const old = api.retainVersion({ scopeKey: key, version: '2', predecessorDigest: initial.manifestDigest, bytes });
      const objectPath = path.join(attemptRoot, key, 'versions', '2.bin');
      const manifestPath = path.join(attemptRoot, key, 'versions', '2.manifest.json');
      const oldStat = fs.lstatSync(objectPath, { bigint: true });
      fs.unlinkSync(objectPath);
      fs.unlinkSync(manifestPath);
      const replacement = api.retainVersion({ scopeKey: key, version: '2', predecessorDigest: initial.manifestDigest, bytes });
      const newStat = fs.lstatSync(objectPath, { bigint: true });
      expect(fs.readFileSync(objectPath)).toEqual(bytes);
      expect(newStat.ctimeNs).not.toBe(oldStat.ctimeNs);
      expect(replacement.manifestDigest).not.toBe(old.manifestDigest);
      finalEvidence = {
        physicalReuse: oldStat.dev === newStat.dev && oldStat.ino === newStat.ino,
        generationChanged: oldStat.ctimeNs !== newStat.ctimeNs,
        bytesPreserved: fs.readFileSync(objectPath).equals(bytes),
        digestChanged: replacement.manifestDigest !== old.manifestDigest
      };
      if (oldStat.dev === newStat.dev && oldStat.ino === newStat.ino) {
        reuseObserved = true;
        expect(replacement.objectAllocation.ino).toBe(String(oldStat.ino));
        expect(replacement.objectAllocation.ctimeNs).toBe(String(newStat.ctimeNs));
      }
    }
    expect(finalEvidence).toEqual({
      physicalReuse: reuseObserved,
      generationChanged: true,
      bytesPreserved: true,
      digestChanged: true
    });
    expect(attempts).toBeGreaterThan(0);
    expect(attempts).toBeLessThanOrEqual(64);
  });

  test('same-byte recreation refuses a surviving manifest and records physical reuse if observed', () => {
    let reuseObserved = false;
    let attempts = 0;
    let finalEvidence = null;
    for (let attempt = 0; attempt < 64 && !reuseObserved; attempt += 1) {
      attempts += 1;
      const attemptRoot = path.join(scratch, `manifest-reuse-${attempt}`);
      const api = store(fs, null, attemptRoot);
      const initial = api.ensureInitial({ scopeKey: key, bytes: raw('initial') });
      const bytes = raw('same immutable object bytes');
      const old = api.retainVersion({ scopeKey: key, version: '2', predecessorDigest: initial.manifestDigest, bytes });
      const objectPath = path.join(attemptRoot, key, 'versions', '2.bin');
      const oldStat = fs.lstatSync(objectPath, { bigint: true });
      fs.unlinkSync(objectPath);
      fs.writeFileSync(objectPath, bytes, { mode: 0o600, flag: 'wx' });
      const replacementStat = fs.lstatSync(objectPath, { bigint: true });
      expect(fs.readFileSync(objectPath)).toEqual(bytes);
      expect(replacementStat.ctimeNs).not.toBe(oldStat.ctimeNs);
      expect(() => api.verifyChain({
        scopeKey: key, expectedTipVersion: old.version, expectedTipDigest: old.manifestDigest
      })).toThrow(expect.objectContaining({
        code: 'CARE_PREFERENCE_HISTORY_REFUSED', reason: 'VERSION_OBJECT_MISMATCH'
      }));
      expect(fs.existsSync(objectPath)).toBe(true);
      expect(fs.existsSync(path.join(attemptRoot, key, 'versions', '2.manifest.json'))).toBe(true);
      const sameInode = oldStat.dev === replacementStat.dev && oldStat.ino === replacementStat.ino;
      finalEvidence = {
        physicalReuse: sameInode,
        generationChanged: oldStat.ctimeNs !== replacementStat.ctimeNs,
        bytesPreserved: fs.readFileSync(objectPath).equals(bytes),
        oldManifestStillPresent: fs.existsSync(path.join(attemptRoot, key, 'versions', '2.manifest.json')),
        refused: true
      };
      if (sameInode) reuseObserved = true;
    }
    expect(finalEvidence).toEqual({
      physicalReuse: reuseObserved,
      generationChanged: true,
      bytesPreserved: true,
      oldManifestStillPresent: true,
      refused: true
    });
    expect(attempts).toBeGreaterThan(0);
    expect(attempts).toBeLessThanOrEqual(64);
  });

  test('delegated non-reuse stat model proves ctime alone detects replacement with old reported dev/ino', () => {
    const attemptRoot = path.join(scratch, 'model-surviving-manifest');
    const target = path.join(attemptRoot, key, 'versions', '2.bin');
    const identityFs = sameReportedInodeFs(target);
    const api = store(identityFs.fsImpl, null, attemptRoot);
    const initial = api.ensureInitial({ scopeKey: key, bytes: raw('initial') });
    const bytes = raw('same bytes, new object generation');
    const old = api.retainVersion({ scopeKey: key, version: '2', predecessorDigest: initial.manifestDigest, bytes });
    const oldStat = fs.lstatSync(target, { bigint: true });
    const oldReported = identityFs.reportedIdentity(oldStat);

    fs.unlinkSync(target);
    fs.writeFileSync(target, bytes, { mode: 0o600, flag: 'wx' });
    const replacementStat = fs.lstatSync(target, { bigint: true });
    const replacementReported = identityFs.reportedIdentity(replacementStat);
    expect(fs.readFileSync(target)).toEqual(bytes);
    expect(replacementReported.dev).toBe(oldReported.dev);
    expect(replacementReported.ino).toBe(oldReported.ino);
    expect(replacementReported.ctimeNs).not.toBe(oldReported.ctimeNs);
    expect(old.manifest.objectHash).toBe(hash(bytes));
    expect(old.manifest.byteLength).toBe(bytes.length);
    expect(() => api.verifyChain({ scopeKey: key, expectedTipVersion: '2', expectedTipDigest: old.manifestDigest }))
      .toThrow(expect.objectContaining({ code: 'CARE_PREFERENCE_HISTORY_REFUSED', reason: 'VERSION_OBJECT_MISMATCH' }));
    expect(identityFs.aliasCounts().descriptorAliases).toBeGreaterThan(0);
    expect(identityFs.aliasCounts().pathnameAliases).toBeGreaterThan(0);
  });

  test('delegated non-reuse stat model changes reissued digest while preserving old reported dev/ino', () => {
    const attemptRoot = path.join(scratch, 'model-reissued-tip');
    const target = path.join(attemptRoot, key, 'versions', '2.bin');
    const identityFs = sameReportedInodeFs(target);
    const api = store(identityFs.fsImpl, null, attemptRoot);
    const initial = api.ensureInitial({ scopeKey: key, bytes: raw('initial') });
    const bytes = raw('same bytes reissued at version two');
    const old = api.retainVersion({ scopeKey: key, version: '2', predecessorDigest: initial.manifestDigest, bytes });
    const oldStat = fs.lstatSync(target, { bigint: true });
    const oldReported = identityFs.reportedIdentity(oldStat);

    fs.unlinkSync(target);
    fs.unlinkSync(path.join(attemptRoot, key, 'versions', '2.manifest.json'));
    const replacement = api.retainVersion({ scopeKey: key, version: '2', predecessorDigest: initial.manifestDigest, bytes });
    const replacementStat = fs.lstatSync(target, { bigint: true });
    const replacementReported = identityFs.reportedIdentity(replacementStat);
    expect(replacement.bytes).toEqual(bytes);
    expect(replacementReported.dev).toBe(oldReported.dev);
    expect(replacementReported.ino).toBe(oldReported.ino);
    expect(replacementReported.ctimeNs).not.toBe(oldReported.ctimeNs);
    expect(replacement.manifestDigest).not.toBe(old.manifestDigest);
    expect(replacement.objectAllocation).toEqual({
      dev: old.objectAllocation.dev,
      ino: old.objectAllocation.ino,
      ctimeNs: String(replacementStat.ctimeNs)
    });
    expect(identityFs.aliasCounts().descriptorAliases).toBeGreaterThan(0);
    expect(identityFs.aliasCounts().pathnameAliases).toBeGreaterThan(0);
  });

  test('manifest objectAllocation requires exact canonical dev, ino and ctimeNs strings', () => {
    const mutations = [
      ['missing ctimeNs', allocation => { delete allocation.ctimeNs; }],
      ['numeric ctimeNs', allocation => { allocation.ctimeNs = 1; }],
      ['negative ctimeNs', allocation => { allocation.ctimeNs = '-1'; }],
      ['padded ctimeNs', allocation => { allocation.ctimeNs = '01'; }],
      ['different canonical ctimeNs', allocation => { allocation.ctimeNs = '9999999999999999999'; }],
      ['missing ino', allocation => { delete allocation.ino; }],
      ['unknown allocation field', allocation => { allocation.generation = '2'; }],
      ['array allocation', (_allocation, manifest) => { manifest.objectAllocation = []; }]
    ];
    for (const [label, mutate] of mutations) {
      const { api } = createHistory();
      const targetManifest = paths('2').manifest;
      const original = fs.readFileSync(targetManifest);
      const manifest = JSON.parse(original.toString('utf8'));
      mutate(manifest.objectAllocation, manifest);
      fs.writeFileSync(targetManifest, `${canonicalJson(manifest)}\n`, { mode: 0o600 });
      expect(() => api.verifyChain({ scopeKey: key })).toThrow(REFUSED);
      expect(label).toBeTruthy();
      fs.writeFileSync(targetManifest, original, { mode: 0o600 });
    }
  });

  test.each([
    ['number', 1], ['zero', '0'], ['leading zero', '01'], ['negative', '-1'], ['empty', ''], ['float', '1.0']
  ])('rejects noncanonical version ordinal (%s)', (_name, version) => {
    const api = store();
    const initial = api.ensureInitial({ scopeKey: key, bytes: raw('initial') });
    expect(() => api.retainVersion({ scopeKey: key, version, predecessorDigest: initial.manifestDigest, bytes: raw('next') }))
      .toThrow(REFUSED);
    expect(() => api.readVersion({ scopeKey: key, version })).toThrow(REFUSED);
    expect(api.verifyChain({ scopeKey: key }).tipVersion).toBe('1');
  });

  test.each([
    ['empty', Buffer.alloc(0)], ['too large', Buffer.alloc(1024 * 1024 + 1)], ['string coercion', 'raw bytes'], ['array', [1, 2]]
  ])('rejects invalid or over-cap full bytes (%s)', (_name, bytes) => {
    const api = store();
    expect(() => api.ensureInitial({ scopeKey: key, bytes })).toThrow(REFUSED);
    expect(fs.existsSync(root)).toBe(false);
  });

  test('rejects malformed scopes, noncanonical roots and roots that are not private owner directories', () => {
    expect(() => store(fs, null, `${root}/../history`)).toThrow(TypeError);
    expect(() => store(fs, null, path.parse(root).root)).toThrow(TypeError);
    const api = store();
    for (const bad of ['../x__' + 'a'.repeat(64), 'x__' + 'A'.repeat(64), 'x/' + 'a'.repeat(64), null]) {
      expect(() => api.ensureInitial({ scopeKey: bad, bytes: raw('x') })).toThrow(REFUSED);
    }
    fs.mkdirSync(root, { mode: 0o700 });
    fs.chmodSync(root, 0o755);
    expect(() => api.ensureInitial({ scopeKey: key, bytes: raw('x') })).toThrow(REFUSED);
  });

  test('refuses a symlink anywhere in the absolute root path', () => {
    const realParent = path.join(scratch, 'real-parent');
    fs.mkdirSync(realParent, { mode: 0o700 });
    const link = path.join(scratch, 'link-parent');
    fs.symlinkSync(realParent, link);
    const api = store(fs, null, path.join(link, 'history'));
    expect(() => api.ensureInitial({ scopeKey: key, bytes: raw('x') })).toThrow(REFUSED);
    expect(fs.existsSync(path.join(realParent, 'history'))).toBe(false);
  });

  test('expected tip checks detect rollback or incorrect digest', () => {
    const { api, version2 } = createHistory();
    expect(() => api.verifyChain({ scopeKey: key, expectedTipVersion: '2' })).toThrow(REFUSED);
    expect(() => api.verifyChain({ scopeKey: key, expectedTipDigest: 'f'.repeat(64) })).toThrow(REFUSED);
    expect(() => api.verifyChain({ scopeKey: key, expectedTipVersion: 3 })).toThrow(REFUSED);
    expect(() => api.verifyChain({ scopeKey: key, expectedTipVersion: '3', expectedTipDigest: version2.manifestDigest }))
      .toThrow(REFUSED);
  });

  test.each([
    ['missing manifest', '2.manifest.json'], ['missing object', '2.bin']
  ])('detects a dropped pair member (%s)', (_name, member) => {
    const { api } = createHistory();
    fs.unlinkSync(path.join(paths('2').dir, member));
    expect(() => api.verifyChain({ scopeKey: key })).toThrow(REFUSED);
    expect(() => api.ensureInitial({ scopeKey: key, bytes: raw('cannot reseed') })).toThrow(REFUSED);
  });

  test.each([
    ['unpaired object', dir => fs.writeFileSync(path.join(dir, '4.bin'), raw('orphan'), { mode: 0o600, flag: 'wx' })],
    ['unpaired manifest', dir => fs.writeFileSync(path.join(dir, '4.manifest.json'), '{}', { mode: 0o600, flag: 'wx' })],
    ['unexpected temp', dir => fs.writeFileSync(path.join(dir, '.tmp'), 'residue', { mode: 0o600, flag: 'wx' })]
  ])('rejects unexpected on-disk residue (%s)', (_name, create) => {
    const { api } = createHistory();
    create(paths('1').dir);
    expect(() => api.verifyChain({ scopeKey: key })).toThrow(REFUSED);
  });

  test.each([
    ['unknown manifest key', manifest => { manifest.unreviewed = true; }],
    ['wrong scope', manifest => { manifest.scopeKey = 'other__' + 'a'.repeat(64); }],
    ['wrong ordinal', manifest => { manifest.ordinal = '7'; }],
    ['broken predecessor', manifest => { manifest.predecessorDigest = 'f'.repeat(64); }],
    ['array object allocation', manifest => { manifest.objectAllocation = []; }],
    ['object hash coercion', manifest => { manifest.objectHash = ['0'.repeat(64)]; }],
    ['unsafe byte length', manifest => { manifest.byteLength = 1.5; }]
  ])('refuses altered manifest fields (%s)', (_name, mutate) => {
    const { api } = createHistory();
    const manifest = JSON.parse(fs.readFileSync(paths('2').manifest, 'utf8'));
    mutate(manifest);
    fs.writeFileSync(paths('2').manifest, `${JSON.stringify(manifest)}\n`, { mode: 0o600 });
    expect(() => api.verifyChain({ scopeKey: key })).toThrow(REFUSED);
  });

  test.each([
    ['object bytes changed', file => fs.writeFileSync(file, raw('tampered bytes'), { mode: 0o600 })],
    ['object allocation changed', file => {
      const replacement = `${file}.replacement`;
      fs.writeFileSync(replacement, fs.readFileSync(file), { mode: 0o600, flag: 'wx' });
      fs.renameSync(replacement, file);
    }],
    ['object mode changed', file => fs.chmodSync(file, 0o640)],
    ['object symlink', file => {
      fs.unlinkSync(file);
      fs.symlinkSync(paths('1').object, file);
    }],
    ['object hardlink', file => {
      const extra = path.join(scratch, 'outside-hardlink');
      fs.linkSync(file, extra);
    }]
  ])('detects immutable object integrity failure (%s)', (_name, mutate) => {
    const { api } = createHistory();
    mutate(paths('2').object);
    expect(() => api.readVersion({ scopeKey: key, version: '2' })).toThrow(REFUSED);
  });

  test('refuses FIFO entries without opening or blocking on them', () => {
    const { api } = createHistory();
    const fifo = paths('2').object;
    fs.unlinkSync(fifo);
    execFileSync('mkfifo', [fifo]);
    expect(() => api.verifyChain({ scopeKey: key })).toThrow(REFUSED);
  });

  test('partial writes are retried by write-all and valid history is read back', () => {
    const partialFs = makeFs({
      writeSync(fd, bytes, offset, length, position) {
        return fs.writeSync(fd, bytes, offset, Math.min(length, 3), position);
      }
    });
    const api = store(partialFs);
    const bytes = raw('{"opaque":"short writes remain exact"}\n');
    const result = api.ensureInitial({ scopeKey: key, bytes });
    expect(result.bytes.equals(bytes)).toBe(true);
    expect(api.readVersion({ scopeKey: key, version: '1' }).bytes.equals(bytes)).toBe(true);
  });

  test.each([
    ['partial write failure', (original, file) => {
      let calls = 0;
      return (fd, bytes, offset, length, position) => {
        calls += 1;
        if (calls === 1) return original(fd, bytes, offset, Math.min(length, 4), position);
        throw Object.assign(new Error('injected short write failure'), { code: 'EIO' });
      };
    }, 'writeSync'],
    ['readback failure', (original) => () => { throw Object.assign(new Error('injected readback failure'), { code: 'EIO' }); }, 'readSync'],
    ['close failure', (original, _file, impl) => {
      let failed = false;
      return fd => {
        const isFile = impl.fstatSync(fd).isFile();
        const value = original(fd);
        if (isFile && !failed) { failed = true; throw Object.assign(new Error('injected close failure'), { code: 'EIO' }); }
        return value;
      };
    }, 'closeSync']
  ])('preserves actual residue after %s and blocks silent recovery', (label, wrap, method) => {
    const overrides = {};
    const original = fs[method];
    overrides[method] = wrap(original, root, fs);
    const api = store(makeFs(overrides));
    expect(() => api.ensureInitial({ scopeKey: key, bytes: raw(`initial ${label}`) })).toThrow(REFUSED);
    expect(fs.existsSync(path.join(root, key, 'versions'))).toBe(true);
    expect(() => api.verifyChain({ scopeKey: key })).toThrow(REFUSED);
    expect(fs.existsSync(paths('1').object)).toBe(true);
    expect(fs.existsSync(paths('1').manifest)).toBe(false);
  });

  test.each([
    ['file sync failure', fd => fs.fstatSync(fd).isFile()],
    ['parent sync failure', (fd, hasWritten) => hasWritten && fs.fstatSync(fd).isDirectory()]
  ])('preserves residue after %s', (label, shouldFail) => {
    let hasWritten = false;
    const injected = makeFs({
      writeSync(fd, bytes, offset, length, position) {
        const amount = fs.writeSync(fd, bytes, offset, length, position);
        if (amount > 0) hasWritten = true;
        return amount;
      },
      fsyncSync(fd) {
        const failThis = shouldFail.length >= 2 ? shouldFail(fd, hasWritten) : shouldFail(fd);
        if (failThis) throw Object.assign(new Error(`injected ${label}`), { code: 'EIO' });
        return fs.fsyncSync(fd);
      }
    });
    const api = store(injected);
    expect(() => api.ensureInitial({ scopeKey: key, bytes: raw(label) })).toThrow(REFUSED);
    expect(fs.existsSync(paths('1').object)).toBe(true);
    expect(() => api.verifyChain({ scopeKey: key })).toThrow(REFUSED);
  });

  test('manifest-write interruption preserves the object and malformed manifest residue', () => {
    let writes = 0;
    const injected = makeFs({
      writeSync(fd, bytes, offset, length, position) {
        writes += 1;
        if (writes === 1) return fs.writeSync(fd, bytes, offset, length, position);
        if (writes === 2) return fs.writeSync(fd, bytes, offset, Math.min(5, length), position);
        throw Object.assign(new Error('injected manifest partial'), { code: 'EIO' });
      }
    });
    const api = store(injected);
    expect(() => api.ensureInitial({ scopeKey: key, bytes: raw('manifest interrupted') })).toThrow(REFUSED);
    expect(fs.existsSync(paths('1').object)).toBe(true);
    expect(fs.existsSync(paths('1').manifest)).toBe(true);
    expect(() => api.verifyChain({ scopeKey: key })).toThrow(REFUSED);
  });

  test('a distinct decoy cannot capture pinned directory writes and residue stays in the moved directory', () => {
    let moved = false;
    let movedPath;
    let decoyPath;
    const wrapped = makeFs({
      fsyncSync(fd) {
        const stat = fs.fstatSync(fd);
        const result = fs.fsyncSync(fd);
        if (stat.isFile() && !moved) {
          moved = true;
          const versions = paths('1').dir;
          movedPath = `${versions}.moved`;
          decoyPath = `${versions}.decoy`;
          fs.renameSync(versions, movedPath);
          fs.mkdirSync(decoyPath, { mode: 0o700 });
          fs.symlinkSync(decoyPath, versions);
        }
        return result;
      }
    });
    const api = store(wrapped);
    expect(() => api.ensureInitial({ scopeKey: key, bytes: raw('race') })).toThrow(
      expect.objectContaining({ code: 'CARE_PREFERENCE_HISTORY_REFUSED', reason: expect.stringMatching(/^DIRECTORY_(UNSAFE|NAME_CHANGED)$/) })
    );
    expect(moved).toBe(true);
    expect(fs.readdirSync(decoyPath)).toEqual([]);
    expect(fs.readdirSync(movedPath).sort()).toEqual(['1.bin', '1.manifest.json']);
    expect(fs.readFileSync(path.join(movedPath, '1.bin'))).toEqual(raw('race'));
  });

  test('verifyChain pins its versions-directory snapshot across a delegated readdir mutation', () => {
    createHistory();
    let attacked = false;
    const originalReadDir = fs.readdirSync;
    const injected = makeFs({
      readdirSync(directory, ...args) {
        const entries = originalReadDir(directory, ...args);
        if (!attacked && entries.includes('1.bin') && entries.includes('3.manifest.json')) {
          attacked = true;
          fs.writeFileSync(path.join(directory, '4.bin'), raw('unexpected orphan'), { mode: 0o600, flag: 'wx' });
          fs.writeFileSync(path.join(directory, '4.manifest.json'), raw('unexpected pair'), { mode: 0o600, flag: 'wx' });
        }
        return entries;
      }
    });
    const api = store(injected);
    expect(() => api.verifyChain({ scopeKey: key })).toThrow(
      expect.objectContaining({ code: 'CARE_PREFERENCE_HISTORY_REFUSED', reason: 'VERSION_DIRECTORY_CHANGED' })
    );
    expect(attacked).toBe(true);
    expect(fs.readFileSync(paths('4').object)).toEqual(raw('unexpected orphan'));
    expect(fs.readFileSync(paths('4').manifest)).toEqual(raw('unexpected pair'));
  });

  test('attaches one cost record and refuses rebinding to another', () => {
    const metrics = { hashes: { count: 0, bytes: 0 }, chainVerifications: { count: 0, bytes: 0 } };
    const api = store();
    api.attachCosts(metrics);
    const record = api.ensureInitial({ scopeKey: key, bytes: raw('costed') });
    expect(record.objectHash).toBe(hash(raw('costed')));
    expect(metrics.hashes.count).toBeGreaterThan(0);
    expect(metrics.chainVerifications.count).toBeGreaterThan(0);
    expect(() => api.attachCosts({})).toThrow(REFUSED);
    api.attachCosts(metrics);
  });

  test('store exposes only the four bounded history operations and cost attachment', () => {
    const api = store();
    expect(Object.keys(api).sort()).toEqual(['attachCosts', 'ensureInitial', 'readVersion', 'retainVersion', 'verifyChain']);
  });
});
