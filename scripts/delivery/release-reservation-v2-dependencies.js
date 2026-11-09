'use strict';

const crypto = require('crypto');
const { adminProfileCommandTokens, RELEASE_TEST_FILES } = require('../local-ci/admin-profile');
const {
  CHECKER_ROOTS,
  createCheckerDependencyReader,
  resolveRelativeModule,
  isBuiltin,
  validateExternal
} = require('./project-closeout-dependencies');
const { refuse } = require('./release-reservation-v2-provenance');

const PRODUCTION_ROOTS = Object.freeze([
  'scripts/delivery/release-reservation-v2-provenance.js',
  'scripts/delivery/release-reservation-v2-dependencies.js',
  'scripts/delivery/release-reservation-v2-qualification.js',
  'scripts/delivery/release-reservation-v2-store.js',
  'scripts/delivery/release-reservation-v2-lineage.js',
  'scripts/delivery/release-reservation-v2-core.js',
  'scripts/delivery/release-reservation-v2-operation.js'
]);
const FIXED_CHILD_ROOTS = Object.freeze([
  'scripts/check-schema-versions.js',
  'scripts/release-ci/dry-run-parity.js'
]);
const OPTIONAL_CONFIG_PATH = '.npmrc';
const PROFILE_CLASS = 'release-reservation-v1';
const PROFILE_TOKENS = Object.freeze(adminProfileCommandTokens(PROFILE_CLASS));
const READ_SCOPES = new WeakMap();
const MAX_BLOB_BYTES = 16 * 1024 * 1024;
const MAX_PREFETCH_OUTPUT_BYTES = MAX_BLOB_BYTES; // Matches makeGit's existing MAX_BLOB_OUTPUT ceiling.
const PREFETCH_REFUSAL = 'Immutable checker blob prefetch was refused.';
const PREFETCH_ENTRY_KEYS = Object.freeze(['mode', 'oid', 'path', 'type']);
const READ_LIMITS = Object.freeze({ blobs: 1024, blobBytes: 64 * 1024 * 1024,
  closures: 8, closureBytes: 8 * 1024 * 1024 });

function createReservationCheckerReadScope(rawGit, { policyDigest, limits = {} } = {}) {
  const existing = READ_SCOPES.get(rawGit);
  if (existing) {
    if (policyDigest !== undefined && existing.policyDigest !== policyDigest) fail('Read scope policy changed.');
    return existing.scope;
  }
  if (!rawGit || typeof rawGit.buffer !== 'function' || typeof rawGit.text !== 'function' ||
      typeof rawGit.nulText !== 'function' ||
      policyDigest !== undefined && !/^[a-f0-9]{64}$/.test(policyDigest)) fail('Invalid immutable read scope.');
  const budget = Object.fromEntries(Object.entries(READ_LIMITS).map(([key, maximum]) => {
    const value = limits[key] === undefined ? maximum : limits[key];
    if (!Number.isSafeInteger(value) || value < 0 || value > maximum) fail('Invalid immutable read budget.');
    return [key, value];
  }));
  const blobs = new Map(), closures = new Map();
  const dependencyReader = createCheckerDependencyReader({ entries: budget.blobs,
    bytes: Math.min(budget.blobBytes, 4 * 1024 * 1024) });
  let blobBytes = 0, closureBytes = 0, frontierAttempted = false;
  const git = { ...rawGit, buffer(args, bufferImpl) {
    const immutable = Array.isArray(args) && args.length === 3 && args[0] === 'cat-file' &&
      args[1] === 'blob' && /^[a-f0-9]{40}$/.test(args[2]) && bufferImpl === undefined;
    if (!immutable) return rawGit.buffer(args, bufferImpl);
    const oid = args[2];
    if (blobs.has(oid)) return Buffer.from(blobs.get(oid));
    const value = rawGit.buffer(args);
    if (!Buffer.isBuffer(value) || value.length > MAX_BLOB_BYTES) fail('Immutable blob read exceeded its bound.');
    const bytes = Buffer.from(value);
    const actual = crypto.createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    if (actual !== oid) fail('Immutable blob identity mismatch.');
    if (blobs.size < budget.blobs && blobBytes + bytes.length <= budget.blobBytes) {
      blobs.set(oid, bytes); blobBytes += bytes.length;
    }
    return Buffer.from(bytes);
  } };
  function prefetchBlobs(input) {
    // Prefetched bytes only populate the verified OID cache; readClosure still derives every verdict.
    let entries, tree;
    try {
      const keys = Reflect.ownKeys(input);
      if (keys.length !== 2 || keys.some(key => typeof key !== 'string') ||
          keys.sort().join('\0') !== 'entries\0tree' || Object.getPrototypeOf(input) !== Object.prototype) {
        fail(PREFETCH_REFUSAL);
      }
      const entriesValue = Object.getOwnPropertyDescriptor(input, 'entries');
      const treeValue = Object.getOwnPropertyDescriptor(input, 'tree');
      if (!entriesValue || !Object.hasOwn(entriesValue, 'value') || !entriesValue.enumerable ||
          !treeValue || !Object.hasOwn(treeValue, 'value') || !treeValue.enumerable) {
        fail(PREFETCH_REFUSAL);
      }
      entries = entriesValue.value;
      tree = treeValue.value;
      if (typeof tree !== 'string' || !/^[a-f0-9]{40}$/.test(tree) || !Array.isArray(entries) ||
          Object.getPrototypeOf(entries) !== Array.prototype || entries.length > 1024) {
        fail(PREFETCH_REFUSAL);
      }
      let previous = '';
      const validated = [];
      for (let index = 0; index < entries.length; index++) {
        const slot = Object.getOwnPropertyDescriptor(entries, String(index));
        if (!slot || !Object.hasOwn(slot, 'value') || !slot.enumerable) fail(PREFETCH_REFUSAL);
        const entry = slot.value;
        const keys = entry && typeof entry === 'object' && !Array.isArray(entry) ? Reflect.ownKeys(entry) : [];
        if (!entry || typeof entry !== 'object' || Array.isArray(entry) || Object.getPrototypeOf(entry) !== Object.prototype ||
            keys.length !== PREFETCH_ENTRY_KEYS.length || keys.some(key => typeof key !== 'string') ||
            keys.sort().join('\0') !== PREFETCH_ENTRY_KEYS.join('\0')) fail(PREFETCH_REFUSAL);
        const values = Object.fromEntries(PREFETCH_ENTRY_KEYS.map(key => {
          const descriptor = Object.getOwnPropertyDescriptor(entry, key);
          if (!descriptor || !Object.hasOwn(descriptor, 'value') || !descriptor.enumerable) fail(PREFETCH_REFUSAL);
          return [key, descriptor.value];
        }));
        if (typeof values.path !== 'string' || !values.path || values.path.length > 1024 ||
            values.path.includes('\0') || values.path.includes('\\') || values.path.startsWith('/') ||
            values.path.split('/').some(part => !part || part === '.' || part === '..' || part === '.git') ||
            values.path <= previous || !['100644', '100755'].includes(values.mode) || values.type !== 'blob' ||
            typeof values.oid !== 'string' || !/^[a-f0-9]{40}$/.test(values.oid)) fail(PREFETCH_REFUSAL);
        previous = values.path;
        validated.push(values);
      }
      entries = validated;
    } catch (error) {
      if (error?.code === 'RELEASE_RESERVATION_V2_REFUSED') throw error;
      fail(PREFETCH_REFUSAL);
    }
    if (!entries.length) return 0;

    let treeOutput;
    try { treeOutput = rawGit.nulText(['ls-tree', '-r', '-l', '-z', tree]); }
    catch (_) { fail(PREFETCH_REFUSAL); }
    const metadata = parseBlobTreeMetadata(treeOutput);
    const sizes = new Map();
    for (const hint of entries) {
      const observed = metadata.get(hint.path);
      if (!observed || observed.mode !== hint.mode || observed.type !== hint.type || observed.oid !== hint.oid ||
          observed.size === null) fail(PREFETCH_REFUSAL);
      const previousSize = sizes.get(hint.oid);
      if (previousSize !== undefined && previousSize !== observed.size) fail(PREFETCH_REFUSAL);
      sizes.set(hint.oid, observed.size);
    }

    const selected = [];
    const selectedOids = new Set();
    for (const hint of entries) {
      if (selectedOids.has(hint.oid)) continue;
      selectedOids.add(hint.oid);
      if (blobs.has(hint.oid)) {
        if (blobs.get(hint.oid).length !== Number(sizes.get(hint.oid))) fail(PREFETCH_REFUSAL);
      } else {
        selected.push({ oid: hint.oid, size: sizes.get(hint.oid) });
      }
    }
    if (!selected.length) return 0;

    let outputBytes = 0;
    for (const item of selected) {
      const size = Number(item.size);
      if (!Number.isSafeInteger(size) || size < 0 || size > MAX_BLOB_BYTES ||
          size > MAX_PREFETCH_OUTPUT_BYTES - outputBytes) return 0;
      outputBytes += size;
    }
    if (budget.blobs === 0 || budget.blobBytes === 0 || blobs.size >= budget.blobs ||
        blobBytes >= budget.blobBytes || blobs.size + selected.length > budget.blobs ||
        blobBytes + outputBytes > budget.blobBytes || outputBytes > MAX_PREFETCH_OUTPUT_BYTES) return 0;

    let output;
    try {
      output = rawGit.buffer(['show', '--no-ext-diff', '--no-textconv', '--no-notes', '--format=',
        ...selected.map(item => item.oid)]);
    } catch (_) { fail(PREFETCH_REFUSAL); }
    if (!Buffer.isBuffer(output) || output.length !== outputBytes) fail(PREFETCH_REFUSAL);

    const verified = [];
    let offset = 0;
    for (const item of selected) {
      const size = Number(item.size), end = offset + size;
      const bytes = output.subarray(offset, end);
      if (bytes.length !== size || crypto.createHash('sha1')
        .update(`blob ${size}\0`).update(bytes).digest('hex') !== item.oid) fail(PREFETCH_REFUSAL);
      verified.push([item.oid, Buffer.from(bytes)]);
      offset = end;
    }
    if (offset !== output.length) fail(PREFETCH_REFUSAL);
    for (const [oid, bytes] of verified) {
      blobs.set(oid, bytes);
      blobBytes += bytes.length;
    }
    return verified.length;
  }

  const scope = Object.freeze({ git, prefetchBlobs, readClosure(tree) {
    if (!/^[a-f0-9]{40}$/.test(tree || '')) fail('Invalid immutable closure tree.');
    const key = `${policyDigest || 'standalone'}:${tree}`;
    if (closures.has(key)) return structuredClone(closures.get(key));
    if (!frontierAttempted) {
      frontierAttempted = true;
      prefetchCheckerFrontier({ rawGit, prefetchBlobs, tree, blobs, budget, blobBytes, dependencyReader });
    }
    const result = deriveReservationCheckerClosureUncached({ git, tree }, dependencyReader);
    const owned = structuredClone(result);
    const size = Buffer.byteLength(canonicalJsonString({ closure: owned.closure,
      manifest: [...owned.manifest.entries()] }));
    if (closures.size < budget.closures && closureBytes + size <= budget.closureBytes) {
      closures.set(key, owned); closureBytes += size;
    }
    return structuredClone(owned);
  } });
  READ_SCOPES.set(git, { scope, policyDigest });
  return scope;
}

function parseBlobTreeMetadata(output) {
  if (typeof output !== 'string' || output && !output.endsWith('\0')) fail(PREFETCH_REFUSAL);
  const entries = new Map(), objects = new Map();
  for (const raw of output ? output.slice(0, -1).split('\0') : []) {
    const separator = raw.indexOf('\t');
    const match = separator > 0 && /^([0-7]{6}) (blob|tree|commit|tag) ([a-f0-9]{40}) +([0-9]+|-)$/.exec(raw.slice(0, separator));
    const file = raw.slice(separator + 1);
    if (!match || !file || entries.has(file)) fail(PREFETCH_REFUSAL);
    const [, mode, type, oid, sizeValue] = match;
    let size = null;
    const normalizedSize = sizeValue === '-' ? null : sizeValue.replace(/^0+(?=\d)/, '');
    if (type === 'blob') {
      if (sizeValue === '-') fail(PREFETCH_REFUSAL);
      size = normalizedSize;
    }
    const prior = objects.get(oid);
    if (prior && (prior.type !== type || prior.size !== normalizedSize)) fail(PREFETCH_REFUSAL);
    objects.set(oid, { type, size: normalizedSize });
    entries.set(file, { mode, type, oid, size });
  }
  return entries;
}

function prefetchCheckerFrontier({ rawGit, prefetchBlobs, tree, blobs, budget, blobBytes, dependencyReader }) {
  const roots = [...new Set([...CHECKER_ROOTS, ...uniqueRoots()])]
    .sort((first, second) => first < second ? -1 : first > second ? 1 : 0);
  if (!budget.blobs || !budget.blobBytes || blobs.size >= budget.blobs || blobBytes >= budget.blobBytes ||
      roots.length > budget.blobs) return;
  let output;
  try { output = rawGit.nulText(['ls-tree', '-r', '-l', '-z', tree]); }
  catch (_) { fail(PREFETCH_REFUSAL); }
  const manifest = parseBlobTreeMetadata(output), discovered = new Set(roots);
  let frontier = roots;
  while (frontier.length) {
    if (discovered.size > budget.blobs) return;
    const hints = [];
    for (const file of frontier) {
      const entry = manifest.get(file);
      if (!entry || !['100644', '100755'].includes(entry.mode) || entry.type !== 'blob' ||
          !/^[a-f0-9]{40}$/.test(entry.oid)) return;
      hints.push({ path: file, mode: entry.mode, type: entry.type, oid: entry.oid });
    }
    prefetchBlobs({ entries: hints, tree });
    if (hints.some(entry => !blobs.has(entry.oid))) return;

    const next = new Set();
    for (const entry of hints) {
      // The broad walker also supplies generated edges for this source; leave it authoritative.
      if (entry.path === 'scripts/delivery/deploy-probe.js' || !/\.(?:js|cjs|mjs)$/.test(entry.path)) continue;
      const bytes = blobs.get(entry.oid);
      if (!Buffer.isBuffer(bytes)) return;
      const source = bytes.toString('utf8');
      if (!Buffer.from(source, 'utf8').equals(bytes)) return;
      let dependencies;
      try { dependencies = dependencyReader.parseScriptDependencies(source, entry.path); }
      catch (_) { return; }
      for (const dependency of dependencies) {
        if (isBuiltin(dependency.specifier)) continue;
        let resolved;
        try { resolved = resolveRelativeModule(entry.path, dependency.specifier, dependency.kind, manifest); }
        catch (_) { return; }
        if (!resolved || discovered.has(resolved)) continue;
        if (discovered.size >= budget.blobs) return;
        discovered.add(resolved);
        next.add(resolved);
      }
    }
    frontier = [...next].sort((first, second) => first < second ? -1 : first > second ? 1 : 0);
  }
}

function canonicalJsonString(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJsonString).join(',')}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJsonString(value[key])}`).join(',')}}`;
}

function fail(message) {
  refuse('checker-closure-unavailable', message || 'Reservation checker dependency closure is unavailable.');
}

function readBlob(git, entry) {
  if (!entry || entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode) ||
      !/^[a-f0-9]{40}$/.test(entry.oid || '') || typeof git.buffer !== 'function') {
    fail('Reservation checker dependency has an unsafe Git object.');
  }
  const bytes = git.buffer(['cat-file', 'blob', entry.oid]);
  if (!Buffer.isBuffer(bytes)) fail('Reservation checker source bytes are unavailable.');
  return bytes;
}

function readSource(git, entry, file) {
  const bytes = readBlob(git, entry);
  const source = bytes.toString('utf8');
  if (!Buffer.from(source, 'utf8').equals(bytes)) fail(`Reservation checker source is not UTF-8: ${file}`);
  return source;
}

function pinnedManifests(manifest, git) {
  const readJson = file => {
    const entry = manifest.get(file);
    let value;
    try { value = JSON.parse(readSource(git, entry, file)); }
    catch (_) { fail(`Pinned reservation dependency manifest is malformed: ${file}`); }
    return value;
  };
  const packageJson = readJson('package.json');
  const lock = readJson('package-lock.json');
  if (!packageJson || typeof packageJson !== 'object' || Array.isArray(packageJson) ||
      !lock || typeof lock !== 'object' || Array.isArray(lock) ||
      !lock.packages || typeof lock.packages !== 'object' || !lock.packages['']) {
    fail('Pinned reservation dependency manifests are incomplete.');
  }
  return { packageJson, lockRoot: lock.packages[''], packages: lock.packages };
}

function optionalConfig(manifest) {
  const entry = manifest.get(OPTIONAL_CONFIG_PATH);
  if (!entry) return { path: OPTIONAL_CONFIG_PATH, present: false };
  if (!['100644', '100755'].includes(entry.mode) || entry.type !== 'blob' ||
      !/^[a-f0-9]{40}$/.test(entry.oid || '')) fail('Optional reservation checker configuration is unsafe.');
  return { path: OPTIONAL_CONFIG_PATH, present: true, mode: entry.mode, type: entry.type, oid: entry.oid };
}

function uniqueRoots() {
  if (!Array.isArray(RELEASE_TEST_FILES) || RELEASE_TEST_FILES.length !== 6 ||
      PROFILE_TOKENS.length !== 8 || new Set(PROFILE_TOKENS).size !== PROFILE_TOKENS.length) {
    fail('The fixed eight-command reservation profile or its six test entrypoints changed.');
  }
  const roots = [...PRODUCTION_ROOTS, ...RELEASE_TEST_FILES, ...FIXED_CHILD_ROOTS];
  if (new Set(roots).size !== roots.length) fail('Reservation checker roots contain duplicates.');
  return roots;
}

function closureDigest(entries, config, profileTokens) {
  const body = { entries, optionalConfig: config, executionProfileTokens: profileTokens };
  return crypto.createHash('sha256').update(Buffer.concat([
    Buffer.from('gaia-terrarium:release-reservation-v2:checker-closure:v2\0', 'utf8'),
    Buffer.from(canonicalJsonString(body), 'utf8')
  ])).digest('hex');
}

function deriveReservationCheckerClosureUncached({ git, tree } = {}, dependencyReader = createCheckerDependencyReader()) {
  if (!git || !/^[a-f0-9]{40}$/.test(tree || '')) fail('Reservation checker Git tree identity is invalid.');
  try {
    const base = dependencyReader.deriveCheckerClosure({ git, tree });
    const entries = new Map(base.closure.entries.map(entry => [entry.path, { ...entry }]));
    const manifest = base.manifest;
    const roots = uniqueRoots();
    const pinned = pinnedManifests(manifest, git);
    const pending = [...roots];
    while (pending.length) {
      const file = pending.pop();
      if (entries.has(file)) continue;
      const entry = manifest.get(file);
      if (!entry || !['100644', '100755'].includes(entry.mode) || entry.type !== 'blob' ||
          !/^[a-f0-9]{40}$/.test(entry.oid || '')) {
        fail(`Required reservation checker or profile entrypoint is missing or unsafe: ${file}`);
      }
      entries.set(file, { path: file, mode: entry.mode, type: entry.type, oid: entry.oid });
      if (!/\.(?:js|cjs|mjs)$/.test(file)) continue;
      const source = readSource(git, entry, file);
      for (const dependency of dependencyReader.parseScriptDependencies(source, file)) {
        if (isBuiltin(dependency.specifier)) continue;
        const resolved = resolveRelativeModule(file, dependency.specifier, dependency.kind, manifest);
        if (resolved) pending.push(resolved);
        else validateExternal(dependency.specifier, pinned);
      }
    }
    const ordered = [...entries.values()].sort((first, second) => first.path < second.path ? -1 : first.path > second.path ? 1 : 0);
    const config = optionalConfig(manifest);
    const profileTokens = [...PROFILE_TOKENS];
    const closure = {
      version: 2,
      digest: closureDigest(ordered, config, profileTokens),
      entries: ordered,
      optionalConfig: config,
      executionProfileTokens: profileTokens
    };
    return { manifest, closure };
  } catch (error) {
    if (error?.code === 'RELEASE_RESERVATION_V2_REFUSED') throw error;
    fail('Static reservation checker dependency analysis refused an open or unsupported dependency.');
  }
}

function deriveReservationCheckerClosure({ git, tree } = {}) {
  const scope = git && READ_SCOPES.get(git);
  return scope ? scope.scope.readClosure(tree) : deriveReservationCheckerClosureUncached({ git, tree });
}

function sameReservationCheckerClosure(first, second) {
  return Boolean(first && second && first.digest === second.digest &&
    canonicalJsonString(first) === canonicalJsonString(second));
}

module.exports = {
  PRODUCTION_ROOTS,
  FIXED_CHILD_ROOTS,
  PROFILE_CLASS,
  PROFILE_TOKENS,
  createReservationCheckerReadScope,
  deriveReservationCheckerClosure,
  sameReservationCheckerClosure,
  reservationClosureDigest: closureDigest,
  canonicalJsonString
};
