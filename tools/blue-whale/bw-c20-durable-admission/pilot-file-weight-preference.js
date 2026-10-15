'use strict';

// Exact tools-to-native seam for one weight-preference operation. The service and
// atomic writer remain the production implementations; this module only composes them.

const fs = require('fs');
const path = require('path');
const {
  WEIGHT_UNIT_PREFERENCE_REQUEST_FIELDS, WEIGHT_UNIT_PREFERENCE_BODY_FIELDS, readPlain,
  validateWeightPreferenceRequest, canonicalWeightPreferenceRequestDigest
} = require('./pilot-weight-preference-policy');
const { createCareService, createCareScope } = require('./pilot-component-bootstrap-care');
const { normalizeSourceStat } = require('./pilot-weight-preference-fs-pins');

function createReadOnlyPreferenceSourceFs({ fsImpl = fs, rootPath, sourceAllocations } = {}) {
  if (!Array.isArray(sourceAllocations) || !sourceAllocations.length) {
    throw new TypeError('Exact authenticated native source identities are required');
  }
  const canonicalRoot = path.resolve(rootPath || '');
  if (!path.isAbsolute(canonicalRoot) || canonicalRoot !== rootPath) throw new TypeError('Canonical native care root is required');
  const careDirectory = path.join(canonicalRoot, 'care');
  const sources = new Map();
  for (const value of sourceAllocations) {
    const sourcePath = path.resolve(value?.sourcePath || '');
    if (!path.isAbsolute(sourcePath) || sourcePath !== value.sourcePath ||
        path.dirname(sourcePath) !== careDirectory || !/^\d+$/.test(value.dev || '') ||
        !/^\d+$/.test(value.ino || '') || sources.has(sourcePath)) {
      throw new TypeError('Exact authenticated native source identity is invalid');
    }
    sources.set(sourcePath, Object.freeze({ dev: value.dev, ino: value.ino, nlink: value.nlink ?? 2n }));
  }
  const opened = new Map();
  const sourceReads = new Map([...sources.keys()].map(sourcePath => [sourcePath, 0]));
  const C = fsImpl.constants;
  const DIR_FLAGS = C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW;
  const READ_FLAGS = C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK;
  const refuse = (reason, detail) => Object.assign(
    new Error(`WEIGHT_UNIT_PREFERENCE_READONLY_FS: ${reason}${detail ? ` (${detail})` : ''}`),
    { code: 'WEIGHT_UNIT_PREFERENCE_READONLY_FS', reason }
  );

  function openSync(target, flags, mode) {
    let requested;
    let kind;
    if (target === canonicalRoot) {
      requested = canonicalRoot;
      kind = 'directory';
    } else {
      const match = typeof target === 'string' && /^\/proc\/self\/fd\/(\d+)\/([^/]+)$/.exec(target);
      const parent = match && opened.get(Number(match[1]));
      if (!match || !parent || parent.kind !== 'directory') throw refuse('UNAUTHENTICATED_PROC_PARENT', String(target));
      requested = path.join(parent.path, match[2]);
      kind = requested === careDirectory ? 'directory' : sources.has(requested) ? 'source' : 'invalid';
    }
    if (kind === 'directory' ? flags !== DIR_FLAGS : kind === 'source' ? flags !== READ_FLAGS : true) {
      throw refuse('OPEN_PATH_OR_FLAGS', `${String(target)}:${String(flags)}`);
    }
    let fd;
    try { fd = fsImpl.openSync(target, flags, mode); }
    catch (error) { throw error; }
    try {
      const stat = fsImpl.fstatSync(fd, { bigint: true });
      if (kind === 'directory') {
        if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== BigInt(process.getuid()) ||
            (stat.mode & 0o777n) !== 0o700n) throw refuse('DIRECTORY_IDENTITY', requested);
        opened.set(fd, { kind, path: requested, dev: stat.dev, ino: stat.ino, mode: stat.mode, uid: stat.uid });
      } else {
        const expected = sources.get(requested);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== BigInt(process.getuid()) ||
            (stat.mode & 0o777n) !== 0o600n || String(stat.dev) !== expected.dev ||
            String(stat.ino) !== expected.ino || stat.nlink !== BigInt(expected.nlink)) {
          throw refuse('SOURCE_ALLOCATION', requested);
        }
        opened.set(fd, { kind, path: requested, dev: stat.dev, ino: stat.ino, size: stat.size,
          mode: stat.mode, uid: stat.uid, nlink: stat.nlink, mtimeNs: stat.mtimeNs, ctimeNs: stat.ctimeNs });
      }
      return fd;
    } catch (error) {
      try { fsImpl.closeSync(fd); } catch (_) {}
      throw error;
    }
  }

  function fstatSync(fd, options) {
    const expected = opened.get(fd);
    if (!expected) throw refuse('UNOWNED_DESCRIPTOR', String(fd));
    const pinned = fsImpl.fstatSync(fd, { bigint: true });
    const typeMatches = expected.kind === 'source' ? pinned.isFile() && !pinned.isSymbolicLink()
      : pinned.isDirectory() && !pinned.isSymbolicLink();
    if (pinned.dev !== expected.dev || pinned.ino !== expected.ino || pinned.mode !== expected.mode ||
        pinned.uid !== expected.uid || !typeMatches) {
      throw refuse('DESCRIPTOR_IDENTITY', expected.path);
    }
    if (expected.kind === 'directory') return fsImpl.fstatSync(fd, options);
    if (pinned.size !== expected.size || pinned.nlink !== expected.nlink ||
        pinned.mtimeNs !== expected.mtimeNs || pinned.ctimeNs !== expected.ctimeNs) {
      throw refuse('SOURCE_CHANGED_DURING_READ', expected.path);
    }
    const stat = fsImpl.fstatSync(fd, options);
    return normalizeSourceStat(stat);
  }

  function readlinkSync(target) {
    const match = typeof target === 'string' && /^\/proc\/self\/fd\/(\d+)$/.exec(target);
    const descriptor = match && opened.get(Number(match[1]));
    if (!descriptor) throw refuse('UNOWNED_PROC_DESCRIPTOR', String(target));
    const result = fsImpl.readlinkSync(target);
    if (result !== descriptor.path) throw refuse('PROC_PATH_CHANGED', descriptor.path);
    return result;
  }

  function readSync(fd, buffer, offset, length, position) {
    const descriptor = opened.get(fd);
    if (!descriptor || descriptor.kind !== 'source') throw refuse('READ_UNOWNED_DESCRIPTOR', String(fd));
    const count = fsImpl.readSync(fd, buffer, offset, length, position);
    if (count > 0) sourceReads.set(descriptor.path, sourceReads.get(descriptor.path) + count);
    return count;
  }

  function closeSync(fd) {
    if (!opened.has(fd)) throw refuse('CLOSE_UNOWNED_DESCRIPTOR', String(fd));
    try { return fsImpl.closeSync(fd); } finally { opened.delete(fd); }
  }

  const allowed = Object.freeze({
    constants: C,
    realpathSync(target) {
      if (target !== canonicalRoot) throw refuse('REALPATH_SCOPE', String(target));
      const resolved = fsImpl.realpathSync(target);
      if (resolved !== canonicalRoot) throw refuse('REALPATH_CHANGED', target);
      return resolved;
    }, openSync, fstatSync, readlinkSync, readSync, closeSync,
    assertSourcesVisited() {
      for (const [sourcePath, bytes] of sourceReads) if (bytes < 1) throw refuse('EXPECTED_SOURCE_NOT_READ', sourcePath);
      if (opened.size) throw refuse('DESCRIPTORS_LEFT_OPEN', String(opened.size));
      return Object.freeze({ count: sourceReads.size,
        bytes: [...sourceReads.values()].reduce((sum, bytes) => sum + bytes, 0) });
    }
  });
  return new Proxy(Object.create(null), {
    get(_target, property) {
      if (Object.prototype.hasOwnProperty.call(allowed, property)) return allowed[property];
      if (typeof property === 'symbol') return undefined;
      throw refuse('METHOD_NOT_ALLOWLISTED', String(property));
    },
    set() { throw refuse('MUTATION_NOT_ALLOWLISTED'); },
    defineProperty() { throw refuse('MUTATION_NOT_ALLOWLISTED'); },
    deleteProperty() { throw refuse('MUTATION_NOT_ALLOWLISTED'); }
  });
}

function snapshotRequest(value) {
  const raw = readPlain(value, 'WEIGHT_UNIT_PREFERENCE_REQUEST', 'Weight unit preference request');
  if (Object.keys(raw).length !== WEIGHT_UNIT_PREFERENCE_REQUEST_FIELDS.length ||
      WEIGHT_UNIT_PREFERENCE_REQUEST_FIELDS.some(field => !Object.prototype.hasOwnProperty.call(raw, field))) {
    throw Object.assign(new Error('Weight unit preference request must carry exactly its frozen fields'), {
      code: 'WEIGHT_UNIT_PREFERENCE_REQUEST'
    });
  }
  const body = readPlain(raw.body, 'WEIGHT_UNIT_PREFERENCE_REQUEST_BODY', 'Weight unit preference request body');
  if (Object.keys(body).length !== WEIGHT_UNIT_PREFERENCE_BODY_FIELDS.length ||
      WEIGHT_UNIT_PREFERENCE_BODY_FIELDS.some(field => !Object.prototype.hasOwnProperty.call(body, field))) {
    throw Object.assign(new Error('Weight unit preference body must carry exactly context_epoch and unit'), {
      code: 'WEIGHT_UNIT_PREFERENCE_REQUEST_BODY'
    });
  }
  const request = Object.freeze({
    workflow: raw.workflow, operationId: raw.operationId, terrariumId: raw.terrariumId,
    residentId: raw.residentId,
    body: Object.freeze({ context_epoch: body.context_epoch, unit: body.unit })
  });
  validateWeightPreferenceRequest(request);
  return request;
}

function verifyNativeWeightPreferenceScope(binding, request, native) {
  const nativeAuthority = native.scope.loadAuthority(native.nativeScope);
  if (native.contextEpoch !== request.body.context_epoch) {
    throw Object.assign(new Error('Native preference context epoch differs from request'), {
      code: 'WEIGHT_EPOCH_CONFLICT', reason: 'NATIVE_CONTEXT_EPOCH_MISMATCH'
    });
  }
  if (!nativeAuthority.residents.some(row => row.id === request.residentId)) {
    throw Object.assign(new Error('Native resident scope does not contain request resident'), {
      code: 'WEIGHT_RESIDENT_NOT_FOUND'
    });
  }
  if (path.resolve(native.nativeScope.notesDir) !== path.resolve(binding.roots.N, binding.terrariumId)) {
    throw Object.assign(new Error('Native preference scope path differs from authenticated binding'), {
      code: 'WEIGHT_UNIT_PREFERENCE_RECORD_REFUSED', reason: 'NATIVE_SCOPE_PATH'
    });
  }
  return nativeAuthority;
}

function runNativeWeightPreference({ scope, adapter, nativeIo, lockPath, assertPin, request, now, onSetterCall = null } = {}) {
  const frozen = snapshotRequest(request);
  if (!scope || !adapter || !nativeIo || typeof assertPin !== 'function' || typeof lockPath !== 'string') {
    throw new TypeError('Native weight preference execution requires the pinned owner and real service dependencies');
  }
  const lock = (requested, work) => {
    if (path.resolve(requested) !== path.resolve(lockPath)) throw new Error('Native preference requested a foreign baseline lock');
    assertPin();
    return work();
  };
  const service = createCareService({
    fs: adapter, lock, scope, now, crypto: nativeIo.crypto
  });
  const input = Object.freeze({
    request: Object.freeze({ generated: 'pilot-native-weight-preference' }),
    query: Object.freeze({ terrarium: frozen.terrariumId, resident_id: frozen.residentId }),
    body: frozen.body
  });
  return adapter.runAnchored(() => {
    if (onSetterCall) onSetterCall();
    return service.preference(input);
  });
}

async function generateInitialNativeWeightPreference({ roots, terrariumId, residentId, unit = 'g', timezone = 'Etc/UTC', now } = {}) {
  if (!roots?.N || typeof terrariumId !== 'string' || typeof residentId !== 'string') {
    throw new TypeError('Native weight preference generation requires exact roots and resident scope');
  }
  const scope = createCareScope({ roots, terrariumId, timezone, errorPrefix: 'WEIGHT' });
  const p = scope.resolveScope(Object.freeze({ generated: 'pre-enrollment-preference' }), terrariumId);
  const authority = scope.loadAuthority(p);
  const service = createCareService({ fs, scope, now });
  return service.preference({
    request: Object.freeze({ generated: 'pre-enrollment-preference' }),
    query: { terrarium: terrariumId, resident_id: residentId },
    body: { context_epoch: authority.context_epoch, unit }
  });
}

async function readNativeWeightPreferenceScope({ fsImpl = fs, scope, lockPath, assertPin, request, preferenceSource, now } = {}) {
  const frozen = snapshotRequest(request);
  const lock = (requested, work) => {
    if (path.resolve(requested) !== path.resolve(lockPath)) throw new Error('Native preference scope requested a foreign baseline lock');
    assertPin();
    return work();
  };
  const sourceFs = createReadOnlyPreferenceSourceFs({ fsImpl, ...preferenceSource });
  const service = createCareService({ fs: sourceFs, lock, scope, now });
  const result = await service.history({
    request: Object.freeze({ generated: 'pilot-native-weight-preference-read' }),
    query: Object.freeze({ terrarium: frozen.terrariumId, resident_id: frozen.residentId, limit: '1' })
  });
  const sourceReads = sourceFs.assertSourcesVisited();
  if (result.terrarium_id !== frozen.terrariumId || result.resident_id !== frozen.residentId ||
      result.context_epoch !== frozen.body.context_epoch) {
    throw Object.assign(new Error('Native read-only weight preference scope differs from the frozen request'), {
      code: 'WEIGHT_UNIT_PREFERENCE_SCOPE_MISMATCH'
    });
  }
  return Object.freeze({ ...result, sourceReads });
}

function readOnlyNativeWeightCheck(binding, request, protocol, allocation) {
  const scope = createCareScope({
    roots: binding.roots, terrariumId: binding.terrariumId, errorPrefix: 'WEIGHT'
  });
  return readNativeWeightPreferenceScope({
    scope, lockPath: binding.baselineLockPath, assertPin: () => protocol.assertCadencePin(binding), request,
    preferenceSource: { rootPath: path.join(binding.roots.N, binding.terrariumId), sourceAllocations: [
      { sourcePath: allocation.sourcePath, dev: allocation.dev, ino: allocation.ino, nlink: 2n },
      { sourcePath: binding.ledgers.weight.ledgerPath,
        dev: binding.ledgers.weight.allocation.dev, ino: binding.ledgers.weight.allocation.ino, nlink: 2n }
    ] }
  }).then(result => {
    binding.costs.preference.nativeScopeSourceReads.count += result.sourceReads.count;
    binding.costs.preference.nativeScopeSourceReads.bytes += result.sourceReads.bytes;
    return result;
  });
}

module.exports = {
  snapshotRequest,
  snapshotWeightPreferenceRequest: snapshotRequest,
  canonicalWeightPreferenceRequestDigest,
  runNativeWeightPreference,
  runNativePreference: runNativeWeightPreference,
  readNativeWeightPreferenceScope,
  readNativePreferenceScope: readNativeWeightPreferenceScope,
  readOnlyNativeWeightCheck,
  readOnlyNativeCheck: readOnlyNativeWeightCheck,
  generateInitialNativeWeightPreference,
  generateInitialNativePreference: generateInitialNativeWeightPreference,
  createReadOnlyPreferenceSourceFs,
  createReadOnlyWeightPreferenceSourceFs: createReadOnlyPreferenceSourceFs,
  verifyNativeWeightPreferenceScope,
  verifyNativePreferenceScope: verifyNativeWeightPreferenceScope
};
