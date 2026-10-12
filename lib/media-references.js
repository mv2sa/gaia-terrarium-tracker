'use strict';

const { randomBytes, createHash } = require('crypto');
const { Readable } = require('stream');

// Each issuance owns a nonrenewable lease: at most 15 minutes of snapshot
// preparation plus 15 minutes of published cursor lifetime. Builders must reject
// preparation beyond that bound; cursors expire at their exclusive deadline.
// Earlier revocation, restart or FIFO eviction can still make a reference absent.
const TTL = 30 * 60 * 1000;
const MAX_ENTRIES = 100_000;
const FILE_KEYS = ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'];

function unavailable(code = 'MEDIA_NOT_FOUND') {
  return Object.assign(new Error('Media unavailable.'), { code });
}

function scopeKey(scope) {
  return JSON.stringify([scope.key, scope.generation, scope.id]);
}

function bufferOriginal(buffer, identity) {
  let closed = false;
  let stream;
  function close() { closed = true; stream?.destroy(); }
  function streamRange({ start = 0, end = buffer.length - 1 } = {}) {
    if (closed || stream) throw unavailable('MEDIA_CLOSED');
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 ||
        end < start || end >= buffer.length) throw unavailable('MEDIA_INVALID_RANGE');
    stream = Readable.from([buffer.subarray(start, end + 1)]);
    return stream;
  }
  return { size: buffer.length, identity, close, streamRange,
    get stream() { return stream || streamRange(); } };
}

// All resolver/validation callbacks are synchronous trusted adapters. No callback
// may resolve an unknown explicit scope to a default. Camera adapters must use
// current canonical ownership; demo adapters return only hash-checked manifest bytes.
function createMediaReferences({ path, originals, resolveScope, resolveCamera, resolveDemoAsset, resolveResidentReference, validateScope, now }) {
  if (!path || typeof originals?.open !== 'function' ||
      [resolveScope, resolveCamera, resolveDemoAsset, resolveResidentReference, validateScope, now].some(fn => typeof fn !== 'function')) {
    throw new TypeError('Trusted media reference dependencies are required.');
  }
  const entries = new Map();

  function current(scope) {
    if (!scope || ![scope.key, scope.id].every(value => typeof value === 'string' && value.length > 0 && value.length <= 4096) ||
        !['string', 'number'].includes(typeof scope.generation) || !String(scope.generation) || String(scope.generation).length > 4096 ||
        (typeof scope.generation === 'number' && !Number.isSafeInteger(scope.generation))) throw unavailable();
    const context = resolveScope(scope);
    if (!context || scopeKey(context) !== scopeKey(scope) || typeof context.demo !== 'boolean' ||
        validateScope(scope, context) !== true) throw unavailable();
    return context;
  }

  function identity(reference) {
    const keys = reference.kind === 'demo_asset' ? ['sha256', 'size', 'mtimeMs'] : FILE_KEYS;
    const value = Object.fromEntries(keys.map(key => [key, reference.identity?.[key]]));
    if (keys.some(key => key === 'sha256' ? !/^[a-f0-9]{64}$/.test(value[key])
      : !Number.isFinite(value[key])) || !Number.isSafeInteger(value.size) || value.size <= 0) throw unavailable();
    return Object.freeze(value);
  }

  function sameIdentity(left, right) {
    return Object.keys(left).every(key => left[key] === right?.[key]);
  }

  function resolvedSource(scope, reference) {
    const context = current(scope);
    const { kind, relativePath, identity: expectedIdentity } = reference;
    if (kind === 'demo_asset') {
      if (!context.demo) throw unavailable();
      const asset = resolveDemoAsset(context, reference);
      if (!asset || !Buffer.isBuffer(asset.buffer) || asset.buffer.length > 25 * 1024 * 1024 ||
          createHash('sha256').update(asset.buffer).digest('hex') !== asset.sha256 ||
          !sameIdentity(expectedIdentity, { sha256: asset.sha256, size: asset.buffer.length, mtimeMs: asset.mtimeMs })) {
        throw unavailable('MEDIA_CHANGED');
      }
      return bufferOriginal(asset.buffer, expectedIdentity);
    }
    let root = context.uploadRoot;
    if (kind === 'camera') {
      if (context.demo) throw unavailable();
      const camera = resolveCamera(context, reference);
      if (!camera || camera.relativePath !== relativePath || !sameIdentity(expectedIdentity, camera.identity)) {
        throw unavailable('MEDIA_CHANGED');
      }
      root = camera.root;
    }
    if (kind === 'resident_reference') {
      if (context.demo) throw unavailable();
      const resident = resolveResidentReference(context, reference);
      if (!resident || resident.relativePath !== relativePath || !sameIdentity(expectedIdentity, resident.identity)) {
        throw unavailable('MEDIA_CHANGED');
      }
      root = resident.root;
    }
    // uploadRoot must be the currently authorized real OR demo-workspace root;
    // it is supplied by resolveScope, never inferred from a client path or ID.
    if (typeof root !== 'string' || !path.isAbsolute(root)) throw unavailable();
    return originals.open({ root, relativePath, expectedIdentity, lazy: true });
  }

  function lookup(scope, id) {
    current(scope);
    const entry = entries.get(id);
    const time = now();
    if (!entry) throw unavailable();
    if (time < entry.issued || time >= entry.issued + TTL) { entries.delete(id); throw unavailable(); }
    if (entry.scopeKey !== scopeKey(scope)) throw unavailable();
    return entry;
  }

  function issue(scope, reference) {
    current(scope);
    if (!reference || !['camera', 'upload', 'demo_asset', 'resident_reference'].includes(reference.kind) ||
        typeof reference.relativePath !== 'string' || !reference.relativePath || reference.relativePath.length > 4096 ||
        path.isAbsolute(reference.relativePath) || /[\0\\]/.test(reference.relativePath) ||
        reference.relativePath.split('/').some(part => !part || part === '.' || part === '..')) throw unavailable();
    const trusted = Object.freeze({ kind: reference.kind, relativePath: reference.relativePath, identity: identity(reference) });
    const source = resolvedSource(scope, trusted);
    source.close();
    const time = now();
    // Never reuse or renew an earlier ID, even for unchanged source identity.
    // A newly published snapshot must not inherit an older overview's deadline.
    // FIFO eviction bounds the registry even if callers repeatedly issue one file.
    if (entries.size >= MAX_ENTRIES) {
      entries.delete(entries.keys().next().value);
    }
    const id = randomBytes(24).toString('base64url');
    const query = `?terrarium=${encodeURIComponent(scope.id)}`;
    const publicReference = Object.freeze({ id, original_url: `/api/media/${id}/original${query}`,
      thumbnail_url: `/api/media/${id}/thumbnail${query}` });
    entries.set(id, { reference: trusted, scopeKey: scopeKey(scope),
      scope: Object.freeze({ key: scope.key, generation: scope.generation, id: scope.id }),
      issued: time });
    return publicReference;
  }

  function validate(scope, id, expectedIdentity) {
    const entry = lookup(scope, id);
    if (!sameIdentity(entry.reference.identity, expectedIdentity)) throw unavailable('MEDIA_CHANGED');
    const source = resolvedSource(scope, entry.reference);
    source.close();
    return true;
  }

  function open(scope, id) {
    const entry = lookup(scope, id);
    const source = resolvedSource(scope, entry.reference);
    let closed = false;
    const close = () => { if (!closed) { closed = true; source.close(); } };
    return { size: source.size, identity: source.identity, sourceKind: entry.reference.kind,
      scopeKey: entry.scopeKey, get stream() { return source.stream; },
      streamRange: range => source.streamRange(range), close,
      verify: expectedIdentity => validate(entry.scope, id, expectedIdentity) };
  }

  function invalidateScope(scope) {
    for (const [id, entry] of entries) {
      if (entry.scope.key === scope.key && entry.scope.id === scope.id) entries.delete(id);
    }
  }

  return { issue, open, validate, invalidateScope };
}

module.exports = { createMediaReferences };
