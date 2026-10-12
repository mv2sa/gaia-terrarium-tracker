'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { createHash } = require('crypto');
const { createMediaOriginals } = require('../lib/media-originals');
const { createMediaReferences } = require('../lib/media-references');

describe('trusted ephemeral media references', () => {
  let root, originals, service, scope, context, clock, camera, asset, authorized, deps, resident;
  const bytes = Buffer.from([255, 216, 255, 217]);
  const residentRelative = 'residents/fern/profile.jpg';
  function identity(filename = 'photo.jpg') {
    const source = originals.open({ root, relativePath: filename, lazy: true });
    source.close();
    return source.identity;
  }
  function ref(kind = 'upload', extra = {}) {
    return { kind, relativePath: 'photo.jpg', identity: identity(), ...extra };
  }
  function residentRef(extra = {}) {
    return { kind: 'resident_reference', relativePath: residentRelative, identity: identity(residentRelative), ...extra };
  }
  async function consume(source) {
    const chunks = [];
    for await (const chunk of source.stream) chunks.push(chunk);
    return Buffer.concat(chunks);
  }
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'media-reference-'));
    fs.writeFileSync(path.join(root, 'photo.jpg'), bytes);
    fs.mkdirSync(path.join(root, 'residents', 'fern'), { recursive: true });
    fs.writeFileSync(path.join(root, residentRelative), bytes);
    originals = createMediaOriginals({ fs, path });
    scope = { key: 'real-private-key', generation: 1, id: 'arbitrary enclosure' };
    context = { ...scope, demo: false, uploadRoot: root };
    clock = 1000;
    authorized = true;
    camera = { root, relativePath: 'photo.jpg', identity: identity() };
    asset = { buffer: bytes, sha256: createHash('sha256').update(bytes).digest('hex'), mtimeMs: 0 };
    resident = { root, relativePath: residentRelative, identity: identity(residentRelative) };
    deps = { fs, path, originals, resolveScope: jest.fn(() => context),
      resolveCamera: jest.fn(() => camera), resolveDemoAsset: jest.fn(() => asset),
      resolveResidentReference: jest.fn(() => resident),
      validateScope: jest.fn(() => authorized), now: () => clock };
    service = createMediaReferences(deps);
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test('fresh opaque URLs contain no path, identity or scope key; lazy original remains unchanged', async () => {
    const read = jest.spyOn(fs, 'createReadStream');
    const reference = ref();
    const issued = service.issue(scope, reference);
    expect(service.issue(scope, reference).id).not.toBe(issued.id);
    expect(issued.id).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(issued.original_url).toBe(`/api/media/${issued.id}/original?terrarium=arbitrary%20enclosure`);
    expect(issued.thumbnail_url).toContain('/thumbnail?terrarium=');
    for (const privateValue of [root, 'photo.jpg', scope.key, String(reference.identity.ino)]) {
      expect(JSON.stringify(issued)).not.toContain(privateValue);
    }
    const opened = service.open(scope, issued.id);
    expect(read).not.toHaveBeenCalled();
    expect(opened).toMatchObject({ sourceKind: 'upload', identity: reference.identity,
      scopeKey: JSON.stringify([scope.key, scope.generation, scope.id]) });
    expect(await consume(opened)).toEqual(bytes);
    expect(opened.verify(opened.identity)).toBe(true);
    opened.close(); opened.close();
    expect(fs.readFileSync(path.join(root, 'photo.jpg'))).toEqual(bytes);
    read.mockRestore();
  });

  test('camera ownership and current identity are checked on issue, open and verify', () => {
    const issued = service.issue(scope, ref('camera'));
    const source = service.open(scope, issued.id);
    expect(source.verify(source.identity)).toBe(true);
    source.close();
    expect(deps.resolveCamera).toHaveBeenCalledTimes(3);
    camera = null;
    expect(() => service.open(scope, issued.id)).toThrow('Media unavailable');
    camera = { root, relativePath: 'other.jpg', identity: identity() };
    expect(() => service.issue(scope, ref('camera'))).toThrow();
    camera.relativePath = 'photo.jpg'; camera.identity = {};
    expect(() => service.issue(scope, ref('camera'))).toThrow();
  });

  test('resident_reference resolves through the trusted adapter with FILE_KEYS identity', async () => {
    const reference = residentRef();
    const issued = service.issue(scope, reference);
    const opened = service.open(scope, issued.id);
    expect(opened.sourceKind).toBe('resident_reference');
    expect(opened.identity).toEqual(reference.identity);
    expect(opened.verify(opened.identity)).toBe(true);
    expect(await consume(opened)).toEqual(bytes);
    opened.close();
    expect(deps.resolveResidentReference).toHaveBeenCalled();
    expect(Object.keys(reference.identity).sort()).toEqual(['ctimeMs', 'dev', 'ino', 'mtimeMs', 'size']);
  });

  test('resident_reference refuses demo scope, cross-resident, identity change and traversal', () => {
    context = { ...context, demo: true };
    expect(() => service.issue(scope, residentRef())).toThrow();
    context = { ...scope, demo: false, uploadRoot: root };
    resident = { root, relativePath: 'residents/moss/profile.jpg', identity: identity(residentRelative) };
    expect(() => service.issue(scope, residentRef())).toThrow(expect.objectContaining({ code: 'MEDIA_CHANGED' }));
    resident = { root, relativePath: residentRelative, identity: { ...identity(residentRelative), ino: 999999 } };
    expect(() => service.issue(scope, residentRef())).toThrow(expect.objectContaining({ code: 'MEDIA_CHANGED' }));
    resident = null;
    expect(() => service.issue(scope, residentRef())).toThrow(expect.objectContaining({ code: 'MEDIA_CHANGED' }));
    for (const relativePath of ['../outside.jpg', 'residents/../fern/profile.jpg', '/residents/fern/profile.jpg',
      'residents//fern/profile.jpg', 'residents\\fern\\profile.jpg', 'residents/fern/profile.jpg\0']) {
      expect(() => service.issue(scope, { ...residentRef(), relativePath })).toThrow();
    }
  });

  test('resident_reference cannot issue or reopen after the source is replaced or symlinked', () => {
    const reference = residentRef();
    const issued = service.issue(scope, reference);
    const pinned = service.open(scope, issued.id);
    fs.writeFileSync(path.join(root, 'residents/fern/next.jpg'), bytes);
    fs.renameSync(path.join(root, 'residents/fern/next.jpg'), path.join(root, residentRelative));
    expect(() => service.issue(scope, reference)).toThrow();
    expect(() => service.open(scope, issued.id)).toThrow();
    expect(() => pinned.verify(pinned.identity)).toThrow();
    pinned.close();
    fs.rmSync(path.join(root, residentRelative));
    fs.symlinkSync(path.join(root, 'photo.jpg'), path.join(root, residentRelative));
    resident = { root, relativePath: residentRelative, identity: identity() };
    expect(() => service.issue(scope, residentRef())).toThrow();
  });

  test('replacement, symlink and parent symlink cannot issue/open/verify old identities', () => {
    const reference = ref();
    const issued = service.issue(scope, reference);
    const pinned = service.open(scope, issued.id);
    fs.writeFileSync(path.join(root, 'next.jpg'), bytes);
    fs.renameSync(path.join(root, 'next.jpg'), path.join(root, 'photo.jpg'));
    expect(() => service.issue(scope, reference)).toThrow();
    expect(() => service.open(scope, issued.id)).toThrow();
    expect(() => pinned.verify(pinned.identity)).toThrow();
    pinned.close();
    fs.symlinkSync(path.join(root, 'photo.jpg'), path.join(root, 'link.jpg'));
    expect(() => service.issue(scope, { ...ref(), relativePath: 'link.jpg' })).toThrow();
    fs.symlinkSync(root, path.join(root, 'parent'));
    expect(() => service.issue(scope, { ...ref(), relativePath: 'parent/photo.jpg' })).toThrow();
  });

  test('scope reset, ownership revocation and explicit invalidation revoke old IDs', () => {
    const issued = service.issue(scope, ref());
    authorized = false;
    expect(() => service.open(scope, issued.id)).toThrow();
    authorized = true;
    const changed = { ...scope, generation: 2 };
    context = { ...context, generation: 2 };
    expect(() => service.open(scope, issued.id)).toThrow();
    expect(() => service.open(changed, issued.id)).toThrow();
    const fresh = service.issue(changed, ref());
    const other = { ...changed, key: 'another-key' };
    context = { ...context, key: other.key };
    const unrelated = service.issue(other, ref());
    service.invalidateScope(scope);
    const source = service.open(other, unrelated.id); source.close();
    context = { ...context, ...changed };
    expect(() => service.open(changed, fresh.id)).toThrow();
    service.invalidateScope({ key: changed.key, id: 'different-id' });
  });

  test('TTL, backward clocks and restart revoke IDs without renewing expiration', () => {
    const reference = ref();
    const issued = service.issue(scope, reference);
    clock += 30 * 60 * 1000;
    expect(() => service.open(scope, issued.id)).toThrow();
    const expired = service.issue(scope, reference);
    clock += 30 * 60 * 1000;
    const fresh = service.issue(scope, reference);
    expect(fresh.id).not.toBe(expired.id);
    clock--;
    expect(() => service.open(scope, fresh.id)).toThrow();
    const backwards = service.issue(scope, reference);
    clock--;
    expect(service.issue(scope, reference).id).not.toBe(backwards.id);
    expect(() => createMediaReferences(deps).open(scope, issued.id)).toThrow();
  });

  test('100k FIFO cap includes repeated identity issuance and evicts with typed absence, never cross-scope access', () => {
    const reference = ref();
    const stub = { open: () => ({ close() {}, identity: reference.identity, size: 4 }) };
    service = createMediaReferences({ ...deps, originals: stub });
    const first = service.issue(scope, reference);
    let last;
    for (let i = 0; i < 100_000; i++) last = service.issue(scope, reference);
    expect(() => service.open(scope, first.id)).toThrow(expect.objectContaining({ code: 'MEDIA_NOT_FOUND' }));
    service.open(scope, last.id).close();
    expect(service.issue(scope, reference).id).not.toBe(first.id);
    const other = { ...scope, key: 'another-scope' };
    context = { ...context, ...other };
    expect(() => service.open(other, last.id)).toThrow(expect.objectContaining({ code: 'MEDIA_NOT_FOUND' }));
  }, 20_000);

  test('fresh timeline issuance at 29m59s does not inherit or renew an overview deadline', () => {
    const reference = ref();
    const start = clock;
    const overview = service.issue(scope, reference);
    clock = start + 29 * 60 * 1000 + 59 * 1000;
    const timeline = service.issue(scope, reference);
    expect(timeline.id).not.toBe(overview.id);
    service.open(scope, overview.id).close();
    service.open(scope, timeline.id).close();
    clock = start + 30 * 60 * 1000;
    expect(() => service.open(scope, overview.id)).toThrow(expect.objectContaining({ code: 'MEDIA_NOT_FOUND' }));
    service.open(scope, timeline.id).close();
    clock = start + 59 * 60 * 1000 + 59 * 1000 - 1;
    expect(service.validate(scope, timeline.id, reference.identity)).toBe(true);
    clock++;
    expect(() => service.validate(scope, timeline.id, reference.identity))
      .toThrow(expect.objectContaining({ code: 'MEDIA_NOT_FOUND' }));
  });

  test('earliest snapshot reference covers 15-minute preparation plus the full exclusive 15-minute cursor window', () => {
    const reference = ref();
    const buildStarted = clock;
    const earliest = service.issue(scope, reference);
    clock = buildStarted + 15 * 60 * 1000;
    const cursorPublished = clock;
    expect(service.validate(scope, earliest.id, reference.identity)).toBe(true);
    clock = cursorPublished + 15 * 60 * 1000 - 1;
    expect(service.validate(scope, earliest.id, reference.identity)).toBe(true);
    const renewedSnapshot = service.issue(scope, reference);
    expect(renewedSnapshot.id).not.toBe(earliest.id);
    clock++;
    expect(() => service.open(scope, earliest.id)).toThrow(expect.objectContaining({ code: 'MEDIA_NOT_FOUND' }));
    service.open(scope, renewedSnapshot.id).close();
    // Preparation exceeding 15 minutes cannot promise a full new cursor window.
    clock = buildStarted + 30 * 60 * 1000 + 1;
    expect(() => service.open(scope, earliest.id)).toThrow(expect.objectContaining({ code: 'MEDIA_NOT_FOUND' }));
  });

  test.each([null, {}, { key: '', generation: 1, id: 'x' }, { key: 'x', id: 'x', generation: null },
    { key: 'x', id: 'x', generation: '' }, { key: 'x', id: 'x', generation: NaN },
    { key: 'x', id: 'x', generation: 'x'.repeat(4097) },
    { key: 'x'.repeat(4097), id: 'x', generation: 1 }])('invalid explicit scope rejects %j', invalid => {
    expect(() => service.issue(invalid, ref())).toThrow();
  });

  test('invalid/missing contexts, roots and dependencies never default', () => {
    for (const bad of [null, { ...context, demo: undefined }, { ...context, id: 'other' }]) {
      context = bad;
      expect(() => service.issue(scope, ref())).toThrow();
    }
    for (const uploadRoot of [undefined, 'relative']) {
      context = { ...scope, demo: false, uploadRoot };
      expect(() => service.issue(scope, ref())).toThrow();
    }
    for (const key of ['path', 'originals', 'resolveScope', 'resolveCamera', 'resolveDemoAsset', 'resolveResidentReference', 'validateScope', 'now']) {
      expect(() => createMediaReferences({ ...deps, [key]: undefined })).toThrow('Trusted');
    }
  });

  test.each([null, { kind: 'unknown' }, ...['', '/absolute', '../a', 'a/../b', 'a//b', 'a\\b', 'a\0b', 'x'.repeat(4097)]
    .map(relativePath => ({ kind: 'upload', relativePath }))])('invalid trusted reference cannot issue %j', partial => {
    expect(() => service.issue(scope, partial === null ? null : { ...ref(), ...partial })).toThrow();
  });

  test('invalid identity and validate mismatch fail closed', () => {
    for (const value of [null, {}, { ...identity(), size: 0 }, { ...identity(), size: 1.5 }]) {
      expect(() => service.issue(scope, ref('upload', { identity: value }))).toThrow();
    }
    const issued = service.issue(scope, ref());
    expect(() => service.validate(scope, issued.id, {})).toThrow();
    expect(() => service.validate(scope, issued.id, undefined)).toThrow();
  });

  test('demo manifest buffers support range and verify without filesystem fallback', async () => {
    context = { ...context, demo: true };
    const reference = { kind: 'demo_asset', relativePath: 'asset-id',
      identity: { sha256: asset.sha256, size: bytes.length, mtimeMs: 0 } };
    const spy = jest.spyOn(originals, 'open');
    const issued = service.issue(scope, reference);
    const full = service.open(scope, issued.id);
    expect(full.stream).toBe(full.stream);
    expect(await consume(full)).toEqual(bytes);
    expect(full.verify(full.identity)).toBe(true);
    full.close(); full.close();
    const ranged = service.open(scope, issued.id);
    const chunks = [];
    for await (const chunk of ranged.streamRange({ start: 1, end: 2 })) chunks.push(chunk);
    expect(Buffer.concat(chunks)).toEqual(bytes.subarray(1, 3));
    expect(() => ranged.streamRange()).toThrow();
    ranged.close();
    const closed = service.open(scope, issued.id); closed.close();
    expect(() => closed.streamRange()).toThrow();
    for (const range of [{ start: -1 }, { start: 1.5 }, { end: 1.5 }, { start: 2, end: 1 }, { end: 4 }]) {
      const source = service.open(scope, issued.id);
      expect(() => source.streamRange(range)).toThrow(); source.close();
    }
    expect(spy).not.toHaveBeenCalled();
    asset = { ...asset, buffer: Buffer.from('changed') };
    expect(() => service.open(scope, issued.id)).toThrow();
    spy.mockRestore();
  });

  test('demo rejects cameras, real scopes reject demo assets, invalid manifest bytes never fall back', () => {
    context.demo = true;
    expect(() => service.issue(scope, ref('camera'))).toThrow();
    const reference = { kind: 'demo_asset', relativePath: 'asset', identity: { sha256: asset.sha256, size: 4, mtimeMs: 0 } };
    const valid = asset;
    for (const bad of [null, {}, { ...valid, buffer: Buffer.alloc(25 * 1024 * 1024 + 1) },
      { ...valid, sha256: 'a'.repeat(64) }, { ...valid, mtimeMs: 1 }]) {
      asset = bad;
      expect(() => service.issue(scope, reference)).toThrow();
    }
    expect(() => service.issue(scope, { ...reference, identity: { ...reference.identity, sha256: '?' } })).toThrow();
    context.demo = false; asset = valid;
    expect(() => service.issue(scope, reference)).toThrow();
    context.demo = true;
    const issued = service.issue(scope, ref('upload'));
    service.open(scope, issued.id).close();
    expect(deps.resolveDemoAsset).not.toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ kind: 'upload' }));
  });

  test('opened validator retains immutable issuance scope despite caller object mutation', () => {
    const issued = service.issue(scope, ref());
    const opened = service.open(scope, issued.id);
    scope.key = 'mutated-caller-key';
    expect(opened.verify(opened.identity)).toBe(true);
    context.key = scope.key;
    expect(() => opened.verify(opened.identity)).toThrow();
    opened.close();
  });
});
