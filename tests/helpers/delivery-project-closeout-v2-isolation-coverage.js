'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { createRequire } = require('module');
const { isDeepStrictEqual } = require('util');
const { EXPANDED_COVERAGE_GLOBS } = require('../../scripts/local-ci/node-coverage');
const { coverageInventory } = require('../../scripts/local-ci/node-coverage-inventory');
const { ELIGIBLE_FILE, LOADED_FILE, MAX_MANIFEST_BYTES, SCENARIOS, readPrivateBytes } =
  require('./delivery-project-closeout-v2-isolation-admission');

const MAX_COVERAGE_BYTES = 128 * 1024 * 1024;
const MAX_COVERAGE_FILES = 10000;
const MAX_COUNTERS_PER_FILE = 100000;
const MAX_BRANCH_LOCATIONS = 4096;
const isRecord = value => Boolean(value && typeof value === 'object' && !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === null || Object.getPrototypeOf(Object.getPrototypeOf(value)) === null));
const safeInteger = value => Number.isSafeInteger(value) && value >= 0;
const inside = (parent, child) => child === parent || child.startsWith(parent + path.sep);
const safePath = value => typeof value === 'string' && path.isAbsolute(value) &&
  path.normalize(value) === value && !value.includes('\0');
const exactKeys = (value, names) => isRecord(value) && Object.keys(value).sort().join('\0') === [...names].sort().join('\0');

function sha256(value) {
  return require('crypto').createHash('sha256').update(value).digest('hex');
}

function packageIdentity(jestRequire, root, name) {
  let current = path.dirname(jestRequire.resolve(name));
  while (inside(path.join(root, 'node_modules'), current)) {
    const manifest = path.join(current, 'package.json');
    if (fs.existsSync(manifest)) {
      const bytes = fs.readFileSync(manifest), parsed = JSON.parse(bytes.toString('utf8'));
      if (parsed.name === name && typeof parsed.version === 'string') {
        return { version: parsed.version, packageSha256: sha256(bytes) };
      }
    }
    const next = path.dirname(current);
    if (next === current) break;
    current = next;
  }
  throw new Error('Owned Babel transform package identity is unavailable.');
}

async function createBabelExpectedMapProvider({ sourceRoot, jestBin, childArgs, ownedRoot, scenarioId,
  sourceEntries, execPath, babelEnvSha256, fsImpl = fs } = {}) {
  if (!safePath(sourceRoot) || fsImpl.realpathSync(sourceRoot) !== sourceRoot ||
      !safePath(jestBin) || fsImpl.realpathSync(jestBin) !== jestBin ||
      !safePath(ownedRoot) || !Array.isArray(childArgs) ||
      path.join(ownedRoot, 'jest-cache') === sourceRoot || execPath !== process.execPath ||
      babelEnvSha256 !== (typeof process.env.BABEL_ENV === 'string' ? sha256(process.env.BABEL_ENV) : null)) {
    throw new Error('Owned Babel transform context is invalid.');
  }
  const jestRequire = createRequire(jestBin);
  const { buildArgv } = jestRequire('jest-cli');
  const { readConfig } = jestRequire('jest-config');
  const argv = await buildArgv(childArgs);
  const { projectConfig, globalConfig } = await readConfig(argv, sourceRoot);
  const cacheDirectory = path.join(ownedRoot, 'jest-cache');
  if (projectConfig.rootDir !== sourceRoot || projectConfig.cacheDirectory !== cacheDirectory ||
      globalConfig.rootDir !== sourceRoot || globalConfig.coverageProvider !== 'babel' ||
      globalConfig.testResultsProcessor !== path.join(sourceRoot, 'tests/helpers/delivery-project-closeout-v2-isolation-result-processor.js') ||
      globalConfig.collectCoverage !== true || !Array.isArray(globalConfig.collectCoverageFrom) ||
      globalConfig.collectCoverageFrom.length !== 0 ||
      globalConfig.coverageDirectory !== path.join(ownedRoot, 'coverage')) {
    throw new Error('Owned Babel coverage configuration differs from the native child.');
  }
  const eligibleFiles = coverageInventory(sourceRoot, fsImpl, { configs: [projectConfig],
    globalConfig: { ...globalConfig, collectCoverageFrom: [...EXPANDED_COVERAGE_GLOBS] } }, jestBin);
  if (!Array.isArray(sourceEntries)) throw new Error('Owned full-inventory source identity is unavailable.');
  const sourceByPath = new Map(sourceEntries.map(entry => [entry.path, entry]));
  const eligibleManifest = eligibleFiles.map(file => {
    const source = sourceByPath.get(file);
    if (!source || !/^[a-f0-9]{64}$/.test(source.sha256 || '')) throw new Error('Owned eligible source SHA is unavailable.');
    return { path: file, sha256: source.sha256 };
  });
  if (!eligibleManifest.length || eligibleManifest.length !== eligibleFiles.length ||
      eligibleManifest.some((entry, index) => entry.path !== eligibleFiles[index])) {
    throw new Error('Owned eligible source manifest is malformed.');
  }
  if (!SCENARIOS[scenarioId]) throw new Error('Owned coverage scenario is invalid.');
  const eligibleManifestBytes = Buffer.from(`${JSON.stringify({ version: 1, scenarioId, entries: eligibleManifest })}\n`);
  const eligibleManifestSha256 = sha256(eligibleManifestBytes);
  const versionNames = ['jest-cli', 'jest-config', '@jest/transform', 'babel-jest', '@babel/core',
    'babel-plugin-istanbul', 'istanbul-lib-instrument'];
  const versions = Object.fromEntries(versionNames.map(name => [name, packageIdentity(jestRequire, sourceRoot, name)]));
  const configString = JSON.stringify({ projectConfig, globalConfig,
    parentEligibility: { collectCoverageFrom: EXPANDED_COVERAGE_GLOBS, eligibleSourceCount: eligibleFiles.length,
      eligibleManifestSha256 } });
  const configStringSha256 = sha256(configString);
  const normalizedConfig = JSON.stringify({ configStringSha256, argv, versions,
    execPath, nodeVersion: process.version, babelEnvSha256, instrumentationMode: 'babel-instrumented-v1' });
  const binding = { mode: 'babel-instrumented-v1', configSha256: sha256(normalizedConfig), configStringSha256,
    nodeVersion: process.version, execPath, babelEnvSha256, eligibleManifestSha256,
    eligibleSourceCount: eligibleManifest.length, versions };
  const { createScriptTransformer } = jestRequire('@jest/transform');
  const { readInitialCoverage } = jestRequire('istanbul-lib-instrument');
  const cacheFS = new Map();
  const transformer = await createScriptTransformer(projectConfig, cacheFS);
  const transformOptions = { isInternalModule: false, supportsDynamicImport: false,
    supportsExportNamespaceFrom: false, supportsStaticESM: false, supportsTopLevelAwait: false,
    collectCoverage: true, collectCoverageFrom: globalConfig.collectCoverageFrom,
    coverageProvider: globalConfig.coverageProvider, globalRootDir: globalConfig.rootDir };
  function expectedFor(file, sourceText) {
    if (!safePath(file) || !inside(sourceRoot, file) || file === sourceRoot || typeof sourceText !== 'string') {
      throw new Error('Owned Babel expected-map path is invalid.');
    }
    const transformed = transformer.transform(file, transformOptions, sourceText);
    if (!isRecord(transformed) || typeof transformed.code !== 'string') throw new Error('Owned Babel transform output is invalid.');
    const initial = readInitialCoverage(transformed.code);
    if (!initial) throw new Error('Owned Babel expected coverage maps are missing.');
    return initial;
  }
  function assertCurrent() {
    if (process.version !== binding.nodeVersion || process.execPath !== binding.execPath ||
        (typeof process.env.BABEL_ENV === 'string' ? sha256(process.env.BABEL_ENV) : null) !== binding.babelEnvSha256) {
      throw new Error('Owned Babel transform runtime changed.');
    }
    for (const name of versionNames) {
      if (!isDeepStrictEqual(packageIdentity(jestRequire, sourceRoot, name), binding.versions[name])) {
        throw new Error('Owned Babel transform package changed.');
      }
    }
    const currentFiles = coverageInventory(sourceRoot, fsImpl, { configs: [projectConfig],
      globalConfig: { ...globalConfig, collectCoverageFrom: [...EXPANDED_COVERAGE_GLOBS] } }, jestBin);
    if (JSON.stringify(currentFiles) !== JSON.stringify(eligibleFiles)) throw new Error('Owned eligible source inventory changed.');
  }
  return { binding, expectedFor, assertCurrent, eligibleManifest, eligibleManifestBytes };
}

function readCoverageFile(coveragePath) {
  if (!safePath(coveragePath) || fs.realpathSync(coveragePath) !== coveragePath) {
    throw new Error('Owned child coverage path is invalid.');
  }
  const stat = fs.lstatSync(coveragePath);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== process.getuid() || stat.nlink !== 1 ||
      (stat.mode & 0o7000) !== 0 || stat.size > MAX_COVERAGE_BYTES) {
    throw new Error('Owned child coverage file is unsafe.');
  }
  const fd = fs.openSync(coveragePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  let bytes;
  try {
    const opened = fs.fstatSync(fd);
    const same = current => current.isFile() && current.uid === stat.uid && current.dev === stat.dev &&
      current.ino === stat.ino && current.nlink === 1 && current.size === stat.size &&
      current.mtimeMs === stat.mtimeMs && current.ctimeMs === stat.ctimeMs;
    if (!same(opened)) throw new Error('Owned child coverage file changed.');
    const buffer = Buffer.alloc(stat.size + 1);
    let length = 0, count;
    while ((count = fs.readSync(fd, buffer, length, buffer.length - length, null)) > 0) {
      length += count;
      if (length > stat.size || length > MAX_COVERAGE_BYTES) throw new Error('Owned child coverage payload exceeded its bound.');
    }
    const after = fs.fstatSync(fd), pathAfter = fs.lstatSync(coveragePath);
    if (length !== stat.size || !same(after) || !same(pathAfter) || fs.realpathSync(coveragePath) !== coveragePath) {
      throw new Error('Owned child coverage file changed during read.');
    }
    bytes = Buffer.from(buffer.subarray(0, length));
  } finally { fs.closeSync(fd); }
  let map;
  try { map = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch (_) { throw new Error('Owned child coverage payload is malformed.'); }
  if (!isRecord(map) || Object.keys(map).length > MAX_COVERAGE_FILES) {
    throw new Error('Owned child coverage payload exceeded its bound.');
  }
  return map;
}

function parseBoundManifest(file, root, expectedHash, maxBytes = MAX_MANIFEST_BYTES, fsImpl = fs) {
  const bytes = readPrivateBytes(file, { expectedRoot: root, maxBytes, fsImpl });
  let document;
  try { document = JSON.parse(bytes.toString('utf8')); }
  catch (_) { throw new Error('Owned coverage manifest is malformed.'); }
  if (!Buffer.from(`${JSON.stringify(document)}\n`).equals(bytes) || sha256(bytes) !== expectedHash) {
    throw new Error('Owned coverage manifest digest differs.');
  }
  return document;
}

function validManifestEntries(document, expectedCount, permitted) {
  if (!isRecord(document) || Object.keys(document).sort().join(',') !== 'entries,scenarioId,version' ||
      document.version !== 1 || typeof document.scenarioId !== 'string' || !Array.isArray(document.entries) ||
      document.entries.length !== expectedCount) throw new Error('Owned coverage manifest shape is invalid.');
  const result = new Map();
  let prior = '';
  for (const entry of document.entries) {
    if (!isRecord(entry) || Object.keys(entry).sort().join(',') !== 'path,sha256' ||
        typeof entry.path !== 'string' || path.isAbsolute(entry.path) || entry.path.includes('\\') ||
        entry.path.split('/').some(part => !part || part === '.' || part === '..' || part === '.git') ||
        prior && entry.path <= prior || !/^[a-f0-9]{64}$/.test(entry.sha256 || '') ||
        permitted && permitted.get(entry.path) !== entry.sha256) throw new Error('Owned coverage manifest entry is invalid.');
    prior = entry.path;
    result.set(entry.path, entry.sha256);
  }
  return result;
}

function readEligibleManifest(root, scenarioId, binding, fsImpl = fs) {
  const document = parseBoundManifest(path.join(root, ELIGIBLE_FILE), root,
    binding.eligibleManifestSha256, MAX_MANIFEST_BYTES, fsImpl);
  if (document.scenarioId !== scenarioId) throw new Error('Owned eligible manifest scenario differs.');
  return validManifestEntries(document, binding.eligibleSourceCount);
}

function readLoadedManifest(root, scenarioId, eligible, completion, fsImpl = fs) {
  if (!completion || !Number.isSafeInteger(completion.loadedCount) || completion.loadedCount < 0 ||
      !/^[a-f0-9]{64}$/.test(completion.loadedSha256 || '')) throw new Error('Owned loaded manifest completion binding is invalid.');
  const document = parseBoundManifest(path.join(root, LOADED_FILE), root,
    completion.loadedSha256, MAX_MANIFEST_BYTES, fsImpl);
  if (document.scenarioId !== scenarioId) throw new Error('Owned loaded manifest scenario differs.');
  return validManifestEntries(document, completion.loadedCount, eligible);
}

function validateLocation(value) {
  if (!isRecord(value) || !exactKeys(value, ['start', 'end'])) return false;
  const point = item => isRecord(item) && exactKeys(item, ['line', 'column']) &&
    Number.isSafeInteger(item.line) && item.line > 0 && Number.isSafeInteger(item.column) && item.column >= 0;
  if (!point(value.start) || !point(value.end)) return false;
  return value.start.line < value.end.line || value.start.line === value.end.line &&
    value.start.column <= value.end.column;
}

function locationWithinSource(value, lines) {
  if (!validateLocation(value)) return false;
  for (const point of [value.start, value.end]) {
    if (point.line > lines.length || point.column > lines[point.line - 1].length) return false;
  }
  return true;
}

function exactOwnKeys(value, names) {
  try {
    if (!isRecord(value)) return false;
    const keys = Reflect.ownKeys(value);
    return keys.length === names.length && keys.every(key => typeof key === 'string') &&
      keys.sort().join('\0') === [...names].sort().join('\0');
  } catch (_) { return false; }
}

function hasUndefinedPosition(point) {
  try {
    if (!exactOwnKeys(point, ['line', 'column'])) return false;
    return ['line', 'column'].every(key => {
      const descriptor = Object.getOwnPropertyDescriptor(point, key);
      return descriptor && Object.hasOwn(descriptor, 'value') && descriptor.enumerable && descriptor.value === undefined;
    });
  } catch (_) { return false; }
}

function isImplicitLocationShape(value) {
  try {
    if (!exactOwnKeys(value, ['start', 'end'])) return false;
    const descriptors = ['start', 'end'].map(key => Object.getOwnPropertyDescriptor(value, key));
    if (descriptors.some(descriptor => !descriptor || !Object.hasOwn(descriptor, 'value') || !descriptor.enumerable)) return false;
    const points = descriptors.map(descriptor => descriptor.value);
    return points.every(point => exactOwnKeys(point, [])) || points.every(hasUndefinedPosition);
  } catch (_) { return false; }
}

function validateEntry(entry, file, sourceText) {
  const lines = sourceText.split('\n');
  const required = ['path', 's', 'f', 'b', 'statementMap', 'fnMap', 'branchMap'];
  const allowed = [...required, 'hash', '_coverageSchema'];
  if (!isRecord(entry) || Object.keys(entry).some(key => !allowed.includes(key)) ||
      !required.every(key => key in entry) || entry.path !== file ||
      !['s', 'f', 'b', 'statementMap', 'fnMap', 'branchMap'].every(key => isRecord(entry[key]))) {
    throw new Error('Owned child coverage entry is malformed.');
  }
  for (const [counter, mapName] of [['s', 'statementMap'], ['f', 'fnMap'], ['b', 'branchMap']]) {
    const counters = entry[counter], map = entry[mapName], counterKeys = Object.keys(counters);
    if (counterKeys.length > MAX_COUNTERS_PER_FILE || counterKeys.sort().join('\0') !== Object.keys(map).sort().join('\0')) {
      throw new Error('Owned child coverage map/counter identity differs.');
    }
    for (const id of Object.keys(counters)) {
      if (!/^(?:0|[1-9]\d*)$/.test(id)) throw new Error('Owned child coverage counter id is invalid.');
      const value = counters[id], mapped = map[id];
      if (counter === 's') {
        if (!safeInteger(value) || !locationWithinSource(mapped, lines)) throw new Error('Owned child statement counter is invalid.');
      } else if (counter === 'f') {
        if (!safeInteger(value) || !isRecord(mapped) || !locationWithinSource(mapped.loc, lines) ||
            !locationWithinSource(mapped.decl, lines) || typeof mapped.name !== 'string' || mapped.name.length > 256 ||
            !Number.isSafeInteger(mapped.line) || mapped.line < 1 || mapped.line > lines.length) {
          throw new Error('Owned child function counter is invalid.');
        }
      } else {
        if (!Array.isArray(value) || !value.length || value.length > MAX_BRANCH_LOCATIONS ||
            !isRecord(mapped) || typeof mapped.type !== 'string' || mapped.type.length > 32 ||
            !locationWithinSource(mapped.loc, lines) || !Array.isArray(mapped.locations) || mapped.locations.length !== value.length ||
            value.some(count => !safeInteger(count)) || mapped.locations.some(location =>
              !locationWithinSource(location, lines) && !isImplicitLocationShape(location))) {
          throw new Error('Owned child branch counter is invalid.');
        }
      }
    }
  }
  if (entry.hash !== undefined && (typeof entry.hash !== 'string' || !/^[a-f0-9]{40,64}$/.test(entry.hash)) ||
      entry._coverageSchema !== undefined && (typeof entry._coverageSchema !== 'string' || entry._coverageSchema.length > 256)) {
    throw new Error('Owned child coverage metadata is invalid.');
  }
}

function hasExecution(entry) {
  return Object.values(entry.s).some(value => value > 0) || Object.values(entry.f).some(value => value > 0) ||
    Object.values(entry.b).some(values => values.some(value => value > 0));
}

function validateCoveragePath(entryPath, root, sourceManifest) {
  if (!safePath(entryPath) || path.normalize(entryPath) !== entryPath || fs.realpathSync(entryPath) !== entryPath ||
      !inside(root, entryPath) || entryPath === root) throw new Error('Owned child coverage source is outside the current root.');
  const relative = path.relative(root, entryPath).split(path.sep).join('/');
  const manifest = sourceManifest.get(relative);
  const stat = fs.lstatSync(entryPath);
  if (!manifest || stat.isSymbolicLink() || !stat.isFile() || sha256(fs.readFileSync(entryPath)) !== manifest.sha256) {
    throw new Error('Owned child coverage source SHA differs.');
  }
  return fs.readFileSync(entryPath, 'utf8');
}

function cloneEntry(entry) {
  const clone = { path: entry.path, s: { ...entry.s }, f: { ...entry.f },
    b: Object.fromEntries(Object.entries(entry.b).map(([id, values]) => [id, [...values]])),
    statementMap: JSON.parse(JSON.stringify(entry.statementMap)), fnMap: JSON.parse(JSON.stringify(entry.fnMap)),
    branchMap: JSON.parse(JSON.stringify(entry.branchMap)) };
  if (entry.hash !== undefined) clone.hash = entry.hash;
  if (entry._coverageSchema !== undefined) clone._coverageSchema = entry._coverageSchema;
  return clone;
}

function normalizedMap(entry, name) { return JSON.parse(JSON.stringify(entry[name])); }

function expectedEntryMatches(entry, file, sourceText, expectedMapProvider) {
  if (typeof expectedMapProvider !== 'function') throw new Error('Owned child-only coverage has no independent map provider.');
  const expected = expectedMapProvider(file, sourceText);
  if (!exactKeys(expected, ['path', 'hash', 'gcv', 'coverageData']) || expected.path !== file ||
      !/^[a-f0-9]{40}$/.test(expected.hash || '') || expected.gcv !== '__coverage__' || !isRecord(expected.coverageData)) {
    throw new Error('Owned child-only expected coverage maps are missing or unsupported.');
  }
  const expectedData = JSON.parse(JSON.stringify({ path: expected.path, hash: expected.hash,
    s: expected.coverageData.s, f: expected.coverageData.f, b: expected.coverageData.b,
    statementMap: expected.coverageData.statementMap, fnMap: expected.coverageData.fnMap,
    branchMap: expected.coverageData.branchMap }));
  validateEntry(expectedData, file, sourceText);
  if (entry.hash !== expected.hash) throw new Error('Owned child coverage emitted hash differs from configured Babel output.');
  for (const mapName of ['statementMap', 'fnMap', 'branchMap']) {
    if (!isDeepStrictEqual(normalizedMap(entry, mapName), normalizedMap(expectedData, mapName))) {
      throw new Error('Owned child-only coverage maps differ from configured Babel output.');
    }
  }
}

function prepareMerge({ outerCoverage, childCoverage, root, sourceManifest, eligibleManifest,
  loadedManifest, expectedMapProvider }) {
  if (!isRecord(outerCoverage) || !isRecord(childCoverage) || !(sourceManifest instanceof Map) ||
      !(eligibleManifest instanceof Map) || !(loadedManifest instanceof Map) || !safePath(root) ||
      fs.realpathSync(root) !== root || Object.keys(childCoverage).length > MAX_COVERAGE_FILES) {
    throw new Error('Owned coverage merge context is invalid.');
  }
  const plans = [], seen = new Set(), childEligible = new Map();
  for (const [key, entry] of Object.entries(childCoverage)) {
    if (!safePath(key) || !isRecord(entry) || !safePath(entry.path)) throw new Error('Owned child coverage path is malformed.');
    const resolvedKey = path.resolve(root, key), resolvedPath = path.resolve(root, entry.path);
    if (resolvedKey !== resolvedPath || seen.has(resolvedPath)) throw new Error('Owned child coverage paths are duplicated or mismatched.');
    seen.add(resolvedPath);
    const sourceText = validateCoveragePath(resolvedPath, root, sourceManifest);
    validateEntry(entry, resolvedPath, sourceText);
    const relative = path.relative(root, resolvedPath).split(path.sep).join('/');
    if (!eligibleManifest.has(relative)) continue;
    const expectedSha = eligibleManifest.get(relative);
    if (expectedSha !== sourceManifest.get(relative)?.sha256 || loadedManifest.get(relative) !== expectedSha) {
      throw new Error('Owned eligible coverage and loaded-source inventories differ.');
    }
    childEligible.set(relative, expectedSha);
    const current = outerCoverage[resolvedPath];
    if (current === undefined) {
      expectedEntryMatches(entry, resolvedPath, sourceText, expectedMapProvider);
      if (!hasExecution(entry)) continue;
      plans.push({ absolute: resolvedPath, created: cloneEntry(entry) });
      continue;
    }
    validateEntry(current, resolvedPath, sourceText);
    for (const mapName of ['statementMap', 'fnMap', 'branchMap']) {
      const currentMap = normalizedMap(current, mapName), childMap = normalizedMap(entry, mapName);
      if (!isDeepStrictEqual(currentMap, childMap)) throw new Error('Owned coverage instrumentation maps differ.');
    }
    if (current.hash !== undefined && entry.hash !== undefined && current.hash !== entry.hash) {
      throw new Error('Owned coverage source hashes differ.');
    }
    if (!hasExecution(entry)) continue;
    const sum = (left, right) => {
      const value = left + right;
      if (!Number.isSafeInteger(value) || value < 0) throw new Error('Owned coverage counter sum exceeded its bound.');
      return value;
    };
    const additions = { s: {}, f: {}, b: {} };
    for (const [id, value] of Object.entries(entry.s)) additions.s[id] = sum(current.s[id], value);
    for (const [id, value] of Object.entries(entry.f)) additions.f[id] = sum(current.f[id], value);
    for (const [id, values] of Object.entries(entry.b)) {
      additions.b[id] = values.map((value, index) => sum(current.b[id][index], value));
    }
    plans.push({ absolute: resolvedPath, current, additions });
  }
  if (childEligible.size !== loadedManifest.size || [...loadedManifest].some(([file, hash]) =>
    childEligible.get(file) !== hash || eligibleManifest.get(file) !== hash)) {
    throw new Error('Owned loaded-source and coverage artifact key sets differ.');
  }
  return plans;
}

function applyMerge(outerCoverage, plans) {
  for (const plan of plans) {
    if (plan.created) {
      outerCoverage[plan.absolute] = plan.created;
      continue;
    }
    for (const section of ['s', 'f']) {
      for (const [id, total] of Object.entries(plan.additions[section])) plan.current[section][id] = total;
    }
    for (const [id, values] of Object.entries(plan.additions.b)) {
      for (let index = 0; index < values.length; index++) plan.current.b[id][index] = values[index];
    }
  }
}

function mergeExecutedCoverage(options) {
  const plans = prepareMerge(options);
  applyMerge(options.outerCoverage, plans);
  return { mergedFiles: plans.length };
}

function manifestFromEntries(entries) {
  if (!Array.isArray(entries)) throw new Error('Owned source inventory is unavailable.');
  const manifest = new Map();
  for (const entry of entries) {
    if (!isRecord(entry) || typeof entry.path !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256 || '') ||
        manifest.has(entry.path)) throw new Error('Owned source inventory is malformed.');
    manifest.set(entry.path, entry);
  }
  return manifest;
}

module.exports = { readCoverageFile, mergeExecutedCoverage, manifestFromEntries, createBabelExpectedMapProvider,
  readEligibleManifest, readLoadedManifest };
