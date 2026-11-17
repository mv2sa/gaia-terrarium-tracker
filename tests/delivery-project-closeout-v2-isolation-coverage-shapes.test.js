'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createRequire } = require('module');
const { spawnSync } = require('child_process');
const { snapshotFixtureDirectory } = require('./helpers/local-ci-snapshot-fixture');
const { mergeExecutedCoverage, readCoverageFile } = require('./helpers/delivery-project-closeout-v2-isolation-coverage');
const {
  CACHE_DIRECTORY, COVERAGE_DIRECTORY, JEST_CONFIG_FILE, PROCESSOR_RELATIVE,
  readPrivateJestConfig, resolveJestBinary, validateCoverageBinding, writePrivateFile
} = require('./helpers/delivery-project-closeout-v2-isolation-admission');

const HASH = 'd'.repeat(40);
const SOURCE_TEXT = 'if (value) return 1; else return 0;\n';
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const sourceRoot = path.resolve(__dirname, '..');

function fixture() {
  const handle = snapshotFixtureDirectory(), root = fs.realpathSync(handle.directory);
  const directory = path.join(root, 'lib');
  fs.mkdirSync(directory, { mode: 0o700 });
  fs.chmodSync(directory, 0o700);
  const file = path.join(directory, 'fixture.js'), bytes = Buffer.from(SOURCE_TEXT);
  fs.writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
  return { handle, root, file, bytes, sourceSha256: sha256(bytes) };
}

function point(startColumn = 0, endColumn = 3) {
  return { start: { line: 1, column: startColumn }, end: { line: 1, column: endColumn } };
}

function liveImplicitLocation() {
  return { start: { line: undefined, column: undefined }, end: { line: undefined, column: undefined } };
}

function branchMap(location = liveImplicitLocation()) {
  return { 0: { type: 'if', line: 1, loc: point(0, 3), locations: [point(0, 4), location] } };
}

function entryFor(source, { statement = 1, fn = 2, branch = [3, 4], hash = HASH,
  implicitLocation = liveImplicitLocation() } = {}) {
  const location = point(0, 3);
  return { path: source.file, hash, statementMap: { 0: location },
    fnMap: { 0: { name: 'fixture', decl: location, loc: location, line: 1 } },
    branchMap: branchMap(implicitLocation), s: { 0: statement }, f: { 0: fn }, b: { 0: [...branch] } };
}

function jsonTransport(value) { return JSON.parse(JSON.stringify(value)); }

function expectedMapFor(source, shape = liveImplicitLocation()) {
  const entry = jsonTransport(entryFor(source, { statement: 0, fn: 0, branch: [0, 0], implicitLocation: shape }));
  return { path: source.file, hash: HASH, gcv: '__coverage__', coverageData: {
    s: entry.s, f: entry.f, b: entry.b, statementMap: entry.statementMap,
    fnMap: entry.fnMap, branchMap: entry.branchMap
  } };
}

function mergeOptions(source, outerCoverage, childEntry, overrides = {}) {
  const digest = source.sourceSha256;
  return { outerCoverage, childCoverage: { [source.file]: childEntry }, root: source.root,
    sourceManifest: new Map([['lib/fixture.js', { sha256: digest }]]),
    eligibleManifest: new Map([['lib/fixture.js', digest]]),
    loadedManifest: new Map([['lib/fixture.js', digest]]), ...overrides };
}

function captureOuter(outer, file) {
  const entry = outer[file], branch = entry.branchMap[0], location = branch.locations[1];
  return { entry, s: entry.s, f: entry.f, b: entry.b, sValues: { ...entry.s }, fValues: { ...entry.f },
    branchArrays: Object.fromEntries(Object.entries(entry.b).map(([id, values]) => [id, { ref: values, values: [...values] }])),
    statementMap: entry.statementMap, fnMap: entry.fnMap, branchMap: entry.branchMap,
    branchRecord: branch, locations: branch.locations, implicitLocation: location, implicitStart: location?.start,
    implicitEnd: location?.end, implicitShape: location && { rootKeys: Reflect.ownKeys(location).sort(),
      startKeys: Reflect.ownKeys(location.start).sort(), endKeys: Reflect.ownKeys(location.end).sort(),
      startLine: location.start.line, startColumn: location.start.column,
      endLine: location.end.line, endColumn: location.end.column } };
}

function expectOuterReferences(outer, file, before, countersUnchanged = false) {
  const current = outer[file], branch = current.branchMap[0];
  expect(current).toBe(before.entry);
  expect(current.s).toBe(before.s);
  expect(current.f).toBe(before.f);
  expect(current.b).toBe(before.b);
  expect(current.statementMap).toBe(before.statementMap);
  expect(current.fnMap).toBe(before.fnMap);
  expect(current.branchMap).toBe(before.branchMap);
  expect(branch).toBe(before.branchRecord);
  expect(branch.locations).toBe(before.locations);
  expect(branch.locations[1]).toBe(before.implicitLocation);
  expect(branch.locations[1]?.start).toBe(before.implicitStart);
  expect(branch.locations[1]?.end).toBe(before.implicitEnd);
  for (const [id, saved] of Object.entries(before.branchArrays)) {
    expect(current.b[id]).toBe(saved.ref);
    if (countersUnchanged) expect(current.b[id]).toEqual(saved.values);
  }
  if (countersUnchanged) {
    expect(current.s).toEqual(before.sValues);
    expect(current.f).toEqual(before.fValues);
    expect(Reflect.ownKeys(before.implicitLocation).sort()).toEqual(before.implicitShape.rootKeys);
    expect(Reflect.ownKeys(before.implicitStart).sort()).toEqual(before.implicitShape.startKeys);
    expect(Reflect.ownKeys(before.implicitEnd).sort()).toEqual(before.implicitShape.endKeys);
    expect(before.implicitStart.line).toBe(before.implicitShape.startLine);
    expect(before.implicitStart.column).toBe(before.implicitShape.startColumn);
    expect(before.implicitEnd.line).toBe(before.implicitShape.endLine);
    expect(before.implicitEnd.column).toBe(before.implicitShape.endColumn);
  }
}

function expectLiveUndefined(location) {
  expect(Reflect.ownKeys(location).sort()).toEqual(['end', 'start']);
  for (const pointValue of [location.start, location.end]) {
    expect(Reflect.ownKeys(pointValue).sort()).toEqual(['column', 'line']);
    expect(Object.hasOwn(pointValue, 'line')).toBe(true);
    expect(Object.hasOwn(pointValue, 'column')).toBe(true);
    expect(pointValue.line).toBeUndefined();
    expect(pointValue.column).toBeUndefined();
  }
}

function expectJsonEmpty(location) {
  expect(Reflect.ownKeys(location).sort()).toEqual(['end', 'start']);
  expect(Reflect.ownKeys(location.start)).toEqual([]);
  expect(Reflect.ownKeys(location.end)).toEqual([]);
}

function withFixture(run) {
  const source = fixture();
  try { run(source); }
  finally { source.handle.cleanup(); }
}

describe('owned coverage implicit branch-location shapes', () => {
  test('live undefined implicit else merges a JSON child in place across all counters', () => {
    withFixture(source => {
      const outerEntry = entryFor(source, { statement: 1, fn: 2, branch: [3, 4] });
      const outer = { [source.file]: outerEntry }, before = captureOuter(outer, source.file);
      const childEntry = jsonTransport(entryFor(source, { statement: 5, fn: 6, branch: [7, 8] }));
      expectJsonEmpty(childEntry.branchMap[0].locations[1]);
      expectLiveUndefined(outerEntry.branchMap[0].locations[1]);

      expect(mergeExecutedCoverage(mergeOptions(source, outer, childEntry))).toEqual({ mergedFiles: 1 });
      expectOuterReferences(outer, source.file, before);
      expect(outerEntry.s).toEqual({ 0: 6 });
      expect(outerEntry.f).toEqual({ 0: 8 });
      expect(outerEntry.b[0]).toEqual([10, 12]);
      expectLiveUndefined(outerEntry.branchMap[0].locations[1]);
    });
  });

  test('JSON-empty implicit else remains a valid parent and child shape', () => {
    withFixture(source => {
      const outerEntry = jsonTransport(entryFor(source, { statement: 2, fn: 1, branch: [4, 5] }));
      const outer = { [source.file]: outerEntry }, before = captureOuter(outer, source.file);
      const childEntry = jsonTransport(entryFor(source, { statement: 3, fn: 2, branch: [6, 7] }));
      expectJsonEmpty(outerEntry.branchMap[0].locations[1]);
      expectJsonEmpty(childEntry.branchMap[0].locations[1]);

      expect(mergeExecutedCoverage(mergeOptions(source, outer, childEntry))).toEqual({ mergedFiles: 1 });
      expectOuterReferences(outer, source.file, before);
      expect(outerEntry.s[0]).toBe(5);
      expect(outerEntry.f[0]).toBe(3);
      expect(outerEntry.b[0]).toEqual([10, 12]);
      expectJsonEmpty(outerEntry.branchMap[0].locations[1]);
    });
  });

  test('malformed, mixed and partial implicit locations refuse before mutating outer counters', () => {
    withFixture(source => {
      const undefinedPoint = () => ({ line: undefined, column: undefined });
      const hiddenExtra = undefinedPoint();
      Object.defineProperty(hiddenExtra, 'extra', { value: true });
      const malformed = [
        { start: {}, end: undefinedPoint() },
        { start: { line: undefined }, end: undefinedPoint() },
        { start: undefinedPoint(), end: { column: undefined } },
        { start: { line: undefined, column: 0 }, end: undefinedPoint() },
        { start: { line: undefined, column: undefined, extra: true }, end: undefinedPoint() },
        { start: hiddenExtra, end: undefinedPoint() },
        { start: undefinedPoint(), end: undefinedPoint(), extra: true },
        { start: null, end: undefinedPoint() },
        { start: { line: NaN, column: undefined }, end: undefinedPoint() },
        { start: { line: '1', column: undefined }, end: undefinedPoint() },
        { start: { line: 0, column: -1 }, end: undefinedPoint() }
      ];
      for (const location of malformed) {
        const outerEntry = entryFor(source, { statement: 1, fn: 2, branch: [3, 4] });
        const outer = { [source.file]: outerEntry }, before = captureOuter(outer, source.file);
        const childEntry = entryFor(source, { statement: 9, fn: 9, branch: [9, 9], implicitLocation: location });
        expect(() => mergeExecutedCoverage(mergeOptions(source, outer, childEntry)))
          .toThrow('Owned child branch counter is invalid.');
        expectOuterReferences(outer, source.file, before, true);
      }
    });
  });

  test('configured geometry, emitted hash and source SHA fences still refuse', () => {
    withFixture(source => {
      const digest = source.sourceSha256;
      const sourceManifest = new Map([['lib/fixture.js', { sha256: digest }]]);
      const eligibleManifest = new Map([['lib/fixture.js', digest]]);
      const loadedManifest = new Map([['lib/fixture.js', digest]]);
      const configured = expectedMapFor(source, liveImplicitLocation());
      const expectedMapProvider = (file, text) => file === source.file && sha256(text) === digest ? configured : null;
      const configuredOuter = {};
      const base = childEntry => mergeOptions(source, configuredOuter, childEntry,
        { sourceManifest, eligibleManifest, loadedManifest, expectedMapProvider });

      const wrongGeometry = entryFor(source, { statement: 1, fn: 1, branch: [1, 1],
        implicitLocation: point(8, 10) });
      expect(() => mergeExecutedCoverage(base(wrongGeometry)))
        .toThrow('Owned child-only coverage maps differ from configured Babel output.');
      expect(Object.keys(configuredOuter)).toEqual([]);

      const wrongHash = entryFor(source, { hash: 'e'.repeat(40) });
      expect(() => mergeExecutedCoverage(base(wrongHash)))
        .toThrow('Owned child coverage emitted hash differs from configured Babel output.');
      expect(Object.keys(configuredOuter)).toEqual([]);

      const wrongSource = { ...base(entryFor(source)), sourceManifest: new Map([['lib/fixture.js', { sha256: 'f'.repeat(64) }]]) };
      expect(() => mergeExecutedCoverage(wrongSource)).toThrow('Owned child coverage source SHA differs.');
      expect(Object.keys(configuredOuter)).toEqual([]);

      const outerEntry = entryFor(source), outer = { [source.file]: outerEntry };
      const before = captureOuter(outer, source.file);
      expect(() => mergeExecutedCoverage(mergeOptions(source, outer, wrongGeometry)))
        .toThrow('Owned coverage instrumentation maps differ.');
      expectOuterReferences(outer, source.file, before, true);
      const childHashMismatch = jsonTransport(entryFor(source, { hash: 'e'.repeat(40) }));
      expect(() => mergeExecutedCoverage(mergeOptions(source, outer, childHashMismatch)))
        .toThrow('Owned coverage source hashes differ.');
      expectOuterReferences(outer, source.file, before, true);
    });
  });

  test('private Jest config and Babel coverage binding validators retain their identity fences', () => {
    withFixture(source => {
      const ownedRoot = path.join(source.root, 'owned-child');
      fs.mkdirSync(ownedRoot, { mode: 0o700 });
      fs.chmodSync(ownedRoot, 0o700);
      const config = { rootDir: source.root, testResultsProcessor: path.join(source.root, PROCESSOR_RELATIVE),
        cacheDirectory: path.join(ownedRoot, CACHE_DIRECTORY), coverageDirectory: path.join(ownedRoot, COVERAGE_DIRECTORY) };
      const configBytes = Buffer.from(`${JSON.stringify(config)}\n`);
      writePrivateFile(path.join(ownedRoot, JEST_CONFIG_FILE), configBytes);
      const record = { sourceRoot: source.root, ownedRoot, jestConfigSha256: sha256(configBytes) };
      expect(readPrivateJestConfig(record)).toEqual(config);

      const binding = { mode: 'babel-instrumented-v1', configSha256: 'c'.repeat(64),
        configStringSha256: 'e'.repeat(64), nodeVersion: process.version, execPath: process.execPath,
        babelEnvSha256: null, eligibleManifestSha256: 'f'.repeat(64), eligibleSourceCount: 1,
        versions: { 'jest-config': { version: '30.4.0', packageSha256: 'd'.repeat(64) } } };
      expect(validateCoverageBinding(binding)).toBeUndefined();
      expect(() => validateCoverageBinding({ ...binding, eligibleSourceCount: 0 }))
        .toThrow('Owned Babel coverage binding is invalid.');
    });
  });
});

describe('project-closeout-v2 owned-child isolation harness', () => {
  test('pinned Jest loaded-only coverage transfers one loaded eligible file and leaves the unloaded parent zero intact', async () => {
    const root = snapshotFixtureDirectory(), scriptDirectory = path.join(root.directory, 'scripts');
    const coverageDirectory = path.join(root.directory, 'coverage'), cacheDirectory = path.join(root.directory, 'jest-cache');
    try {
      for (const directory of [scriptDirectory, coverageDirectory, cacheDirectory]) {
        fs.mkdirSync(directory, { mode: 0o700 });
        fs.chmodSync(directory, 0o700);
      }
      const loaded = path.join(scriptDirectory, 'loaded.js'), unloaded = path.join(scriptDirectory, 'unloaded.js');
      const helper = path.join(root.directory, 'helper.js'), suite = path.join(root.directory, 'suite.test.js');
      const configFile = path.join(root.directory, 'jest.config.json');
      const loadedBytes = Buffer.from('module.exports = value => value + 1;\n');
      const unloadedBytes = Buffer.from('module.exports = value => value * 2;\n');
      const helperBytes = Buffer.from('module.exports = value => value + 1;\n');
      const suiteBytes = Buffer.from("const add = require('./scripts/loaded'); const helper = require('./helper'); " +
        "test('loaded module', () => expect(add(helper(1))).toBe(3));\n");
      const config = { rootDir: root.directory, roots: [root.directory], testEnvironment: 'node',
        testMatch: ['**/suite.test.js'], testPathIgnorePatterns: ['/node_modules/'],
        transform: { '^.+\\.js$': path.join(sourceRoot, 'node_modules/babel-jest') },
        cacheDirectory, collectCoverage: true, collectCoverageFrom: [], coverageProvider: 'babel',
        coverageDirectory, coverageReporters: ['json'] };
      fs.writeFileSync(loaded, loadedBytes, { mode: 0o600 });
      fs.writeFileSync(unloaded, unloadedBytes, { mode: 0o600 });
      fs.writeFileSync(helper, helperBytes, { mode: 0o600 });
      fs.writeFileSync(suite, suiteBytes, { mode: 0o600 });
      fs.writeFileSync(configFile, JSON.stringify(config), { mode: 0o600 });
      const jestBin = resolveJestBinary(sourceRoot);
      const args = [jestBin, '--config', configFile, '--runInBand', '--runTestsByPath', suite,
        '--coverage', '--coverageProvider=babel', '--collectCoverageFrom=[]', '--coverageThreshold={}',
        `--coverageDirectory=${coverageDirectory}`, '--coverageReporters=json', `--cacheDirectory=${cacheDirectory}`];
      const env = { PATH: '/usr/bin:/bin', HOME: root.directory, TMPDIR: path.join(root.directory, 'tmp'),
        LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', CI: '1' };
      fs.mkdirSync(env.TMPDIR, { mode: 0o700 });
      const child = spawnSync(process.execPath, args, { cwd: root.directory, env, timeout: 20000,
        killSignal: 'SIGKILL', stdio: ['ignore', 'ignore', 'ignore'] });
      expect(child.error).toBeUndefined();
      expect(child.status).toBe(0);

      const jestRequire = createRequire(jestBin), argv = await jestRequire('jest-cli').buildArgv(args.slice(1));
      const { projectConfig, globalConfig } = await jestRequire('jest-config').readConfig(argv, root.directory);
      const transformer = await jestRequire('@jest/transform').createScriptTransformer({ ...projectConfig, cwd: root.directory }, new Map());
      const readInitialCoverage = jestRequire('istanbul-lib-instrument').readInitialCoverage;
      const transformOptions = { isInternalModule: false, supportsDynamicImport: false, supportsExportNamespaceFrom: false,
        supportsStaticESM: false, supportsTopLevelAwait: false, collectCoverage: true,
        collectCoverageFrom: globalConfig.collectCoverageFrom, coverageProvider: globalConfig.coverageProvider,
        globalRootDir: globalConfig.rootDir };
      const expectedFor = (file, bytes) => {
        const initial = readInitialCoverage(transformer.transform(file, transformOptions, bytes.toString('utf8')).code);
        expect(initial).not.toBeNull();
        return initial;
      };
      const entryFromInitial = initial => JSON.parse(JSON.stringify({ path: initial.path, hash: initial.hash,
        s: initial.coverageData.s, f: initial.coverageData.f, b: initial.coverageData.b,
        statementMap: initial.coverageData.statementMap, fnMap: initial.coverageData.fnMap,
        branchMap: initial.coverageData.branchMap }));
      const outer = { [loaded]: entryFromInitial(expectedFor(loaded, loadedBytes)),
        [unloaded]: entryFromInitial(expectedFor(unloaded, unloadedBytes)) };
      const unloadedStatements = outer[unloaded].s, unloadedFunctions = outer[unloaded].f;
      const coveragePath = path.join(coverageDirectory, 'coverage-final.json');
      const childCoverage = readCoverageFile(coveragePath);
      expect(Object.keys(childCoverage)).toContain(loaded);
      expect(Object.keys(childCoverage)).not.toContain(unloaded);
      expect(Object.keys(childCoverage)).toContain(helper);
      const loadedSha = sha256(loadedBytes), unloadedSha = sha256(unloadedBytes);
      const sourceManifest = new Map([['scripts/loaded.js', { sha256: loadedSha }],
        ['scripts/unloaded.js', { sha256: unloadedSha }], ['suite.test.js', { sha256: sha256(suiteBytes) }],
        ['helper.js', { sha256: sha256(helperBytes) }],
        ['jest.config.json', { sha256: sha256(fs.readFileSync(configFile)) }]]);
      const merged = mergeExecutedCoverage({ outerCoverage: outer, childCoverage,
        root: root.directory, sourceManifest,
        eligibleManifest: new Map([['scripts/loaded.js', loadedSha], ['scripts/unloaded.js', unloadedSha]]),
        loadedManifest: new Map([['scripts/loaded.js', loadedSha]]), expectedMapProvider: expectedFor });
      expect(merged.mergedFiles).toBe(1);
      expect(Object.values(outer[loaded].s).some(count => count > 0)).toBe(true);
      expect(outer[unloaded].s).toBe(unloadedStatements);
      expect(outer[unloaded].f).toBe(unloadedFunctions);
      expect(Object.values(outer[unloaded].s).every(count => count === 0)).toBe(true);
      expect(outer[helper]).toBeUndefined();
      const extraLoaded = new Map([['scripts/loaded.js', loadedSha], ['scripts/unloaded.js', unloadedSha]]);
      expect(() => mergeExecutedCoverage({ outerCoverage: {}, childCoverage,
        root: root.directory, sourceManifest, eligibleManifest: new Map([['scripts/loaded.js', loadedSha],
          ['scripts/unloaded.js', unloadedSha]]), loadedManifest: extraLoaded,
        expectedMapProvider: (file, text) => expectedFor(file, Buffer.from(text)) })).toThrow(/inventories differ|key sets differ/);
    } finally { fs.rmSync(root.directory, { recursive: true, force: true }); }
  });
});
