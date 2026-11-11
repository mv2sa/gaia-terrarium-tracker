'use strict';

const path = require('node:path');
const fs = require('node:fs');

const {
  createSourceLintEngine,
  lintSelectedTestSources,
} = require('../scripts/local-ci/test-source-lint');
const { PREFLIGHT_TEST_FILES } = require('../scripts/local-ci/delivery-preflight-profile');
const { IMPACT_TEST_FAMILIES } = require('../scripts/local-ci/delivery-test-selection');

const repositoryRoot = path.resolve(__dirname, '..');
const ORIGINAL_SOURCE_OPERATION_TESTS = Object.freeze([
  'tests/delivery-source.test.js',
  'tests/delivery-source-command.test.js',
  'tests/delivery-source-journal.test.js',
  'tests/delivery-source-lifecycle.test.js',
  'tests/delivery-source-hook.test.js',
  'tests/delivery-source-hook-native.test.js',
  'tests/delivery-source-supervision-evidence.test.js',
  'tests/delivery-source-push-recovery-public-native.test.js',
  'tests/delivery-source-push-recovery-native.test.js',
  'tests/delivery-source-push-recovery-cli.test.js',
  'tests/delivery-source-push-recovery-journal.test.js',
  'tests/delivery-source-push-recovery-store.test.js',
  'tests/delivery-source-push-recovery-operations.test.js',
  'tests/delivery-source-push-recovery-policy.test.js',
  'tests/delivery-source-push-recovery-proof.test.js',
]);
const REQUIRED_SOURCE_OPERATION_HELPERS = Object.freeze([
  'tests/helpers/source-push-recovery-public-native-fixture.js',
  'tests/helpers/source-push-recovery-native-observation-transport.js',
  'tests/helpers/source-push-recovery-native-observation.js',
  'tests/helpers/source-push-recovery-native-proof-fixture.js',
  'tests/helpers/delivery-waits.js',
]);

const NATIVE_TRANSPORT_PATH = 'tests/helpers/source-push-recovery-native-observation-transport.js';
const NATIVE_OBSERVATION_PATH = 'tests/helpers/source-push-recovery-native-observation.js';

function nativeTransportFiles({ transportSource, observationSource, symlinks = {} } = {}) {
  return makeMemoryFileSystem({
    'tests/virtual.test.js': "const transport = require('./helpers/source-push-recovery-native-observation-transport'); test('loads statically', () => { expect(transport).toBeDefined(); });",
    [NATIVE_TRANSPORT_PATH]: transportSource || require('node:fs').readFileSync(path.join(repositoryRoot, NATIVE_TRANSPORT_PATH), 'utf8'),
    [NATIVE_OBSERVATION_PATH]: observationSource || require('node:fs').readFileSync(path.join(repositoryRoot, NATIVE_OBSERVATION_PATH), 'utf8'),
    'scripts/delivery/source-supervision-evidence.js': 'module.exports = {};',
    'scripts/local-ci/delivery-supervision.js': 'module.exports = {};',
  }, symlinks);
}

function makeStat({ file = false, directory = false, symlink = false, size = 0 } = {}) {
  return {
    size,
    isFile: () => file,
    isDirectory: () => directory,
    isSymbolicLink: () => symlink,
  };
}

function makeMemoryFileSystem(files, symlinks = {}, realpathFallback = false) {
  const normalizedFiles = new Map(Object.entries(files));
  const normalizedSymlinks = new Map(Object.entries(symlinks));
  const directories = new Set(['']);
  for (const relativePath of [...normalizedFiles.keys(), ...normalizedSymlinks.keys()]) {
    const parts = relativePath.split('/');
    parts.pop();
    while (parts.length > 0) {
      directories.add(parts.join('/'));
      parts.pop();
    }
  }

  const toRelative = (absolutePath) => path.relative(repositoryRoot, absolutePath).split(path.sep).join('/');
  return {
    lstatSync(absolutePath) {
      const relativePath = toRelative(absolutePath);
      if (relativePath === '') return makeStat({ directory: true });
      if (normalizedSymlinks.has(relativePath)) return makeStat({ symlink: true });
      if (normalizedFiles.has(relativePath)) {
        return makeStat({ file: true, size: Buffer.byteLength(normalizedFiles.get(relativePath), 'utf8') });
      }
      if (directories.has(relativePath)) return makeStat({ directory: true });
      throw new Error('not found');
    },
    realpathSync(absolutePath) {
      if (realpathFallback && !absolutePath.startsWith(`${path.join(repositoryRoot, 'tests')}${path.sep}`)) {
        return fs.realpathSync(absolutePath);
      }
      const relativePath = toRelative(absolutePath);
      if (normalizedSymlinks.has(relativePath)) return normalizedSymlinks.get(relativePath);
      if (relativePath === '' || directories.has(relativePath) || normalizedFiles.has(relativePath)) return absolutePath;
      throw new Error('not found');
    },
    readFileSync(absolutePath) {
      const relativePath = toRelative(absolutePath);
      if (!normalizedFiles.has(relativePath)) throw new Error('not found');
      return normalizedFiles.get(relativePath);
    },
  };
}

describe('local CI selected test source lint', () => {
  test('uses an explicit no-undef configuration with Node and Jest globals', async () => {
    const eslint = createSourceLintEngine(repositoryRoot);
    const filePath = path.join(__dirname, 'local-ci-test-source-lint.test.js');
    const config = await eslint.calculateConfigForFile(filePath);

    expect(config.rules['no-undef'][0]).toBe(2);
    expect(config.languageOptions.globals.process).toBeDefined();
    expect(config.languageOptions.globals.require).toBeDefined();
    expect(config.languageOptions.globals.describe).toBeDefined();
    expect(config.languageOptions.globals.expect).toBeDefined();
    expect(config.languageOptions.globals.jest).toBeDefined();

    const [validResult] = await eslint.lintText(
      'describe("globals", () => { test("Node and Jest names", () => { expect(process.version).toEqual(expect.any(String)); jest.fn(); require("node:assert/strict"); }); });',
      { filePath },
    );
    expect(validResult.messages.filter((message) => message.ruleId === 'no-undef')).toEqual([]);

    // This callback is never executed: lintText must catch the free identifier first.
    const [invalidResult] = await eslint.lintText(
      'expect(() => undeclaredBeforeRuntime()).toThrow();',
      { filePath },
    );
    expect(invalidResult.messages.some((message) => message.ruleId === 'no-undef')).toBe(true);
  });

  test('rejects bad and unsupported selected paths', async () => {
    const result = await lintSelectedTestSources(['../package.json'], { rootDir: repositoryRoot });
    expect(result.ok).toBe(false);
    expect(result.diagnostics[0].code).toBe('bad-selection');
  });

  test('does not allow source directives to disable no-undef or invent globals', async () => {
    const eslint = createSourceLintEngine(repositoryRoot);
    const filePath = path.join(__dirname, 'local-ci-test-source-lint.test.js');
    const [result] = await eslint.lintText(
      '/* eslint-disable no-undef */\n/* global inventedGlobal */\nexpect(() => inventedGlobal()).toThrow();',
      { filePath },
    );
    expect(result.messages.some((message) => message.ruleId === 'no-undef')).toBe(true);
  });

  test('admits Node-prefixed builtins without treating them as repository helpers', async () => {
    const fileSystem = makeMemoryFileSystem({
      'tests/virtual.test.js': 'const assert = require("node:assert/strict"); test("builtin", () => { assert.ok(true); });',
    });
    const result = await lintSelectedTestSources(['tests/virtual.test.js'], { rootDir: repositoryRoot, fileSystem });
    expect(result).toEqual({ ok: true, files: ['tests/virtual.test.js'], diagnostics: [] });
  });

  test('rejects a selected file that is missing', async () => {
    const fileSystem = makeMemoryFileSystem({});
    const result = await lintSelectedTestSources(['tests/missing.test.js'], {
      rootDir: repositoryRoot,
      fileSystem,
    });
    expect(result.ok).toBe(false);
    expect(result.diagnostics[0].code).toBe('missing-file');
  });

  test('rejects a symlink escape in a selected path', async () => {
    const outsidePath = path.resolve(repositoryRoot, '..', 'outside.test.js');
    const fileSystem = makeMemoryFileSystem({}, { 'tests/escape.test.js': outsidePath });
    const result = await lintSelectedTestSources(['tests/escape.test.js'], {
      rootDir: repositoryRoot,
      fileSystem,
    });
    expect(result.ok).toBe(false);
    expect(result.diagnostics[0].code).toBe('symlinked-file');
  });

  test('rejects selections over the configured bound', async () => {
    const selection = Array.from({ length: 124 }, () => 'tests/virtual.test.js');
    const result = await lintSelectedTestSources(selection, { rootDir: repositoryRoot });
    expect(result.ok).toBe(false);
    expect(result.diagnostics[0].code).toBe('over-limit');
  });

  test('lints the complete selected test and static test-helper closure', async () => {
    const fileSystem = makeMemoryFileSystem({
      'tests/virtual.test.js': 'const helper = require("./helpers/value"); test("uses helper", () => { expect(helper()).toBe(7); });',
      'tests/helpers/value.js': 'module.exports = () => 7;',
    });
    const result = await lintSelectedTestSources(['tests/virtual.test.js'], {
      rootDir: repositoryRoot,
      fileSystem,
    });

    expect(result.ok).toBe(true);
    expect(result.files).toEqual(['tests/virtual.test.js', 'tests/helpers/value.js']);
    expect(result.diagnostics).toEqual([]);
  });

  test('admits static Jest mock factories and options while traversing nested helper imports', async () => {
    const fileSystem = makeMemoryFileSystem({
      'tests/virtual.test.js': [
        "jest.mock('../lib/virtual-module', () => require('./helpers/value'));",
        "jest.doMock('virtual-package', () => require('./helpers/value'), { virtual: true, filename: require.resolve('./helpers/value') });",
        "test('mock declarations stay static', () => { expect(true).toBe(true); });",
      ].join('\n'),
      'tests/helpers/value.js': 'module.exports = { value: 7 };',
    });
    const result = await lintSelectedTestSources(['tests/virtual.test.js'], { rootDir: repositoryRoot, fileSystem });
    expect(result).toEqual({ ok: true, files: ['tests/virtual.test.js', 'tests/helpers/value.js'], diagnostics: [] });
  });

  test('admits single-specifier module and Jest require loaders', async () => {
    const fileSystem = makeMemoryFileSystem({
      'tests/virtual.test.js': [
        "const moduleValue = module.require('./helpers/module-value');",
        "const actual = jest.requireActual('./helpers/jest-actual');",
        "const mocked = jest.requireMock('./helpers/jest-mock');",
        'const mainModule = require.main, cachedModule = require.cache[__filename];',
        "test('single static loader specifiers', () => { expect(moduleValue).toBeDefined(); expect(actual).toBeDefined(); expect(mocked).toBeDefined(); });",
      ].join('\n'),
      'tests/helpers/module-value.js': 'module.exports = true;',
      'tests/helpers/jest-actual.js': 'module.exports = true;',
      'tests/helpers/jest-mock.js': 'module.exports = true;',
    });
    const result = await lintSelectedTestSources(['tests/virtual.test.js'], { rootDir: repositoryRoot, fileSystem });
    expect(result.ok).toBe(true);
    expect(result.files).toEqual(expect.arrayContaining([
      'tests/virtual.test.js',
      'tests/helpers/module-value.js',
      'tests/helpers/jest-actual.js',
      'tests/helpers/jest-mock.js',
    ]));
    expect(result.files).toHaveLength(4);
  });

  test('no-undef remains effective inside an admitted Jest mock factory', async () => {
    const fileSystem = makeMemoryFileSystem({
      'tests/virtual.test.js': "jest.mock('../lib/virtual-module', () => require('./helpers/value'), { virtual: true });\nexpect(undeclaredFactorySentinel).toBeDefined();",
      'tests/helpers/value.js': 'module.exports = true;',
    });
    const result = await lintSelectedTestSources(['tests/virtual.test.js'], { rootDir: repositoryRoot, fileSystem });
    expect(result.ok).toBe(false);
    expect(result.files).toContain('tests/helpers/value.js');
    expect(result.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'lint-failed', rule: 'no-undef', file: 'tests/virtual.test.js' }),
    ]));
  });

  test('resolves static require.resolve helper edges without loading the target', async () => {
    const fileSystem = makeMemoryFileSystem({
      'tests/virtual.test.js': "const workerPath = require.resolve('./helpers/worker');\nrequire.resolve('husky', { paths: [__dirname] });\ntest('resolve only', () => { expect(workerPath).toBeDefined(); });",
      'tests/helpers/worker.js': 'module.exports = () => true;',
    });
    const result = await lintSelectedTestSources(['tests/virtual.test.js'], { rootDir: repositoryRoot, fileSystem });
    expect(result).toEqual({ ok: true, files: ['tests/virtual.test.js', 'tests/helpers/worker.js'], diagnostics: [] });
  });

  test.each([
    ['dynamic resolve specifier', "const helperName = './helpers/value'; require.resolve(helperName);"],
    ['relative resolve options', "require.resolve('./helpers/value', { paths: [] });"],
    ['resolve spread argument', "require.resolve('husky', ...options);"],
    ['resolve excessive arity', "require.resolve('husky', {}, {});"],
    ['mock spread argument', "jest.mock('../lib/virtual', ...options);"],
    ['mock excessive arity', "jest.mock('../lib/virtual', () => true, {}, {});"],
  ])('refuses unsupported loader form: %s', async (_label, source) => {
    const fileSystem = makeMemoryFileSystem({ 'tests/virtual.test.js': source });
    const result = await lintSelectedTestSources(['tests/virtual.test.js'], { rootDir: repositoryRoot, fileSystem });
    expect(result.ok).toBe(false);
    expect(result.diagnostics[0].code).toBe('unsafe-helper-import');
  });

  test('refuses an unresolved require.resolve helper before any module execution', async () => {
    const fileSystem = makeMemoryFileSystem({ 'tests/virtual.test.js': "require.resolve('./helpers/undefined-worker');" });
    const result = await lintSelectedTestSources(['tests/virtual.test.js'], { rootDir: repositoryRoot, fileSystem });
    expect(result.ok).toBe(false);
    expect(result.diagnostics[0].code).toBe('unresolved-helper');
  });

  test('refuses loader aliases, shadowing, and relevant member mutation', async () => {
    const cases = [
      "const loader = require; loader('./helpers/value');",
      "function load(require) { return require('./helpers/value'); }",
      "const path = require('path'); path.join = path.resolve; require(path.join(__dirname, 'helpers/value'));",
      "require.resolve = () => './helpers/value'; require.resolve('./helpers/value');",
      "jest.mock = () => {}; jest.mock('../lib/virtual', () => true);",
    ];
    for (const source of cases) {
      const fileSystem = makeMemoryFileSystem({
        'tests/virtual.test.js': source,
        'tests/helpers/value.js': 'module.exports = true;',
      });
      const result = await lintSelectedTestSources(['tests/virtual.test.js'], { rootDir: repositoryRoot, fileSystem });
      expect(result.ok).toBe(false);
      expect(result.diagnostics[0].code).toBe('unsafe-helper-import');
    }
  });

  test.each([
    ['require.call', "require.call(null, './helpers/probe-value');"],
    ['require.bind alias', "const load = require.bind(null); load('./helpers/probe-value');"],
    ['computed require.resolve', "require['res' + 'olve']('./helpers/probe-value');"],
    ['module.require.call', "module.require.call(null, './helpers/probe-value');"],
    ['jest loader bind alias', "const load = jest.requireActual.bind(jest); load('./helpers/probe-value');"],
    ['Reflect.apply of require', "Reflect.apply(require, null, ['./helpers/probe-value']);"],
  ])('refuses an unadmitted loader-rooted use: %s', async (_label, expression) => {
    const fileSystem = makeMemoryFileSystem({
      'tests/virtual.test.js': expression,
      'tests/helpers/probe-value.js': 'module.exports = true;',
    });
    const result = await lintSelectedTestSources(['tests/virtual.test.js'], { rootDir: repositoryRoot, fileSystem });
    expect(result.ok).toBe(false);
    expect(result.diagnostics[0].code).toBe('unsafe-helper-import');
  });

  test.each([
    ['object destructuring assignment', '({ temp } = { temp: __dirname });'],
    ['nested member write in destructuring', "({ join: path.join } = { join: () => __dirname + '/helpers/probe-value' });"],
    ['array destructuring assignment', '([temp] = [__dirname]);'],
    ['rest destructuring assignment', '([temp, ...rest] = [__dirname, ...rest]);'],
    ['object for-of target', 'for ({ temp } of [{ temp: __dirname }]) {}'],
    ['array for-of target', 'for ([temp] of [[__dirname]]) {}'],
  ])('invalidates a temporary-root proof after %s', async (_label, write) => {
    const fileSystem = makeMemoryFileSystem({
      'tests/virtual.test.js': [
        "const fs = require('fs'), os = require('os'), path = require('path');",
        "let temp = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-probe-'));",
        'let rest = [];',
        write,
        "require(path.join(temp, 'helpers/probe-value'));",
      ].join('\n'),
      'tests/helpers/probe-value.js': 'module.exports = true;',
    }, {}, true);
    const result = await lintSelectedTestSources(['tests/virtual.test.js'], { rootDir: repositoryRoot, fileSystem });
    expect(result.ok).toBe(false);
    expect(result.diagnostics[0].code).toBe('unsafe-helper-import');
  });

  test('retains the declared temporary-root proof when no unsupported writes occur', async () => {
    const fileSystem = makeMemoryFileSystem({
      'tests/virtual.test.js': [
        "const fs = require('fs'), os = require('os'), path = require('path');",
        "const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-probe-'));",
        "require(path.join(temp, 'helpers/probe-value'));",
      ].join('\n'),
      'tests/helpers/probe-value.js': 'module.exports = true;',
    }, {}, true);
    const result = await lintSelectedTestSources(['tests/virtual.test.js'], { rootDir: repositoryRoot, fileSystem });
    expect(result).toEqual({ ok: true, files: ['tests/virtual.test.js'], diagnostics: [] });
  });

  test('closes only the enumerated public-native fixture-copy helper edges', async () => {
    const testSource = "const fixture = require('./helpers/source-push-recovery-public-native-fixture'); test('static copy edge', () => { expect(fixture).toBeDefined(); });";
    const fixtureSource = "const path = require('path'); function load(checkout) { return require(path.join(checkout, 'tests/helpers/source-push-recovery-native-proof-fixture')); }";
    const fileSystem = makeMemoryFileSystem({
      'tests/virtual.test.js': testSource,
      'tests/helpers/source-push-recovery-public-native-fixture.js': fixtureSource,
      'tests/helpers/source-push-recovery-native-proof-fixture.js': 'module.exports = true;',
    });
    const result = await lintSelectedTestSources(['tests/virtual.test.js'], { rootDir: repositoryRoot, fileSystem });
    expect(result.ok).toBe(true);
    expect(result.files).toEqual([
      'tests/virtual.test.js',
      'tests/helpers/source-push-recovery-public-native-fixture.js',
      'tests/helpers/source-push-recovery-native-proof-fixture.js',
    ]);
  });

  test('refuses a missing or symlinked copied fixture counterpart', async () => {
    const testSource = "require('./helpers/source-push-recovery-public-native-fixture');";
    const fixtureSource = "const path = require('path'); function load(checkout) { return require(path.join(checkout, 'tests/helpers/source-push-recovery-native-proof-fixture')); }";
    const baseFiles = {
      'tests/virtual.test.js': testSource,
      'tests/helpers/source-push-recovery-public-native-fixture.js': fixtureSource,
    };
    const missing = await lintSelectedTestSources(['tests/virtual.test.js'], {
      rootDir: repositoryRoot,
      fileSystem: makeMemoryFileSystem(baseFiles),
    });
    expect(missing.ok).toBe(false);
    expect(missing.diagnostics[0].code).toBe('missing-file');

    const symlinked = await lintSelectedTestSources(['tests/virtual.test.js'], {
      rootDir: repositoryRoot,
      fileSystem: makeMemoryFileSystem(baseFiles, {
        'tests/helpers/source-push-recovery-native-proof-fixture.js': path.resolve(repositoryRoot, 'tests/helpers/delivery-waits.js'),
      }),
    });
    expect(symlinked.ok).toBe(false);
    expect(symlinked.diagnostics[0].code).toBe('symlinked-file');
  });

  test.each([
    ['unregistered importer', 'tests/unregistered.test.js', 'tests/helpers/source-push-recovery-native-proof-fixture'],
    ['unregistered target', 'tests/delivery-source-push-recovery-public-native.test.js', 'tests/helpers/unregistered-helper'],
    ['traversal target', 'tests/delivery-source-push-recovery-public-native.test.js', '../tests/helpers/source-push-recovery-native-proof-fixture'],
  ])('rejects closed fixture-edge control: %s', async (_label, importer, target) => {
    const source = importer === 'tests/delivery-source-push-recovery-public-native.test.js'
      ? `const path = require('path'); function load(value) { return require(path.join(value.checkout, '${target}')); }`
      : `const path = require('path'); function load(value) { return require(path.join(value.checkout, '${target}')); }`;
    const fileSystem = makeMemoryFileSystem({
      [importer]: source,
      'tests/helpers/source-push-recovery-native-proof-fixture.js': 'module.exports = true;',
      'tests/helpers/unregistered-helper.js': 'module.exports = true;',
    });
    const result = await lintSelectedTestSources([importer], { rootDir: repositoryRoot, fileSystem });
    expect(result.ok).toBe(false);
    expect(result.diagnostics[0].code).toBe('unsafe-helper-import');
  });

  test('binds native observation fixture targets to the static exported source-relative literal', async () => {
    const transportSource = require('node:fs').readFileSync(path.join(repositoryRoot, NATIVE_TRANSPORT_PATH), 'utf8');
    const observationSource = require('node:fs').readFileSync(path.join(repositoryRoot, NATIVE_OBSERVATION_PATH), 'utf8');
    const changedSources = [
      [transportSource, observationSource.replace(
        "const SOURCE_RELATIVE = 'scripts/delivery/source-supervision-evidence.js';",
        "const SOURCE_RELATIVE = 'scripts/delivery/unreviewed-source.js';",
      )],
      [transportSource.replace(
        'const sourceFile = path.join(checkout, SOURCE_RELATIVE);',
        "const sourceFile = path.join(checkout, 'scripts/delivery/source-supervision-evidence.js');",
      ), observationSource],
    ];
    for (const [changedTransport, changedObservation] of changedSources) {
      const result = await lintSelectedTestSources(['tests/virtual.test.js'], {
        rootDir: repositoryRoot,
        fileSystem: nativeTransportFiles({ transportSource: changedTransport, observationSource: changedObservation }),
      });
      expect(result.ok).toBe(false);
      expect(result.diagnostics[0].code).toBe('unsafe-helper-import');
    }
  });

  test.each([
    ['duplicate protocol key', source => source.replace(
      'sourceRelative: SOURCE_RELATIVE,',
      "sourceRelative: SOURCE_RELATIVE, sourceRelative: 'tests/helpers/unregistered-helper.js',",
    )],
    ['protocol spread overwrite', source => source.replace(
      'sourceRelative: SOURCE_RELATIVE,',
      "sourceRelative: SOURCE_RELATIVE, ...{ sourceRelative: 'tests/helpers/unregistered-helper.js' },",
    )],
    ['computed protocol overwrite', source => source.replace(
      'sourceRelative: SOURCE_RELATIVE,',
      "sourceRelative: SOURCE_RELATIVE, ['sourceRelative']: 'tests/helpers/unregistered-helper.js',",
    )],
    ['protocol getter overwrite', source => source.replace(
      'sourceRelative: SOURCE_RELATIVE,',
      "sourceRelative: SOURCE_RELATIVE, get sourceRelative() { return 'tests/helpers/unregistered-helper.js'; },",
    )],
    ['duplicate export key', source => source.replace(
      '  TRANSPORT_PROTOCOL\n};',
      '  TRANSPORT_PROTOCOL,\n  TRANSPORT_PROTOCOL: {}\n};',
    )],
    ['export spread overwrite', source => source.replace(
      '  TRANSPORT_PROTOCOL\n};',
      '  TRANSPORT_PROTOCOL,\n  ...{ TRANSPORT_PROTOCOL: {} }\n};',
    )],
    ['computed export overwrite', source => source.replace(
      '  TRANSPORT_PROTOCOL\n};',
      "  TRANSPORT_PROTOCOL,\n  ['TRANSPORT_PROTOCOL']: {}\n};",
    )],
    ['export getter overwrite', source => source.replace(
      '  TRANSPORT_PROTOCOL\n};',
      "  TRANSPORT_PROTOCOL,\n  get TRANSPORT_PROTOCOL() { return {}; }\n};",
    )],
    ['module export alias overlay', source => source.replace(
      'module.exports = {',
      'const moduleAlias = module;\nmoduleAlias.exports = {',
    )],
    ['export mutation through module.exports', source => source.replace(
      'module.exports = {',
      "module.exports = {",
    ).replace(
      '  TRANSPORT_PROTOCOL\n};',
      "  TRANSPORT_PROTOCOL\n};\nObject.defineProperty(module.exports, 'TRANSPORT_PROTOCOL', { value: {} });",
    )],
  ])('refuses an ambiguous static fixture protocol/export object: %s', async (_label, mutateObservation) => {
    const observationSource = require('node:fs').readFileSync(path.join(repositoryRoot, NATIVE_OBSERVATION_PATH), 'utf8');
    const result = await lintSelectedTestSources(['tests/virtual.test.js'], {
      rootDir: repositoryRoot,
      fileSystem: nativeTransportFiles({ observationSource: mutateObservation(observationSource) }),
    });
    expect(result.ok).toBe(false);
    expect(result.diagnostics[0].code).toBe('unsafe-helper-import');
  });

  test('refuses shadowed or mutated native transport bindings and symlinked production targets', async () => {
    const transportSource = require('node:fs').readFileSync(path.join(repositoryRoot, NATIVE_TRANSPORT_PATH), 'utf8');
    const observationSource = require('node:fs').readFileSync(path.join(repositoryRoot, NATIVE_OBSERVATION_PATH), 'utf8');
    const changedTransports = [
      `const require = globalThis.require;\n${transportSource}`,
      transportSource.replace("const path = require('path');", "const path = require('path');\npath.join = path.resolve;"),
    ];
    for (const changedTransport of changedTransports) {
      const result = await lintSelectedTestSources(['tests/virtual.test.js'], {
        rootDir: repositoryRoot,
        fileSystem: nativeTransportFiles({ transportSource: changedTransport, observationSource }),
      });
      expect(result.ok).toBe(false);
      expect(result.diagnostics[0].code).toBe('unsafe-helper-import');
    }

    const symlinked = await lintSelectedTestSources(['tests/virtual.test.js'], {
      rootDir: repositoryRoot,
      fileSystem: nativeTransportFiles({ observationSource,
        symlinks: { 'scripts/local-ci/delivery-supervision.js': path.resolve(repositoryRoot, 'scripts/delivery/cli.js') } }),
    });
    expect(symlinked.ok).toBe(false);
    expect(symlinked.diagnostics[0].code).toBe('symlinked-file');
  });

  test.each([
    'projectNativeVerifierObservation: TRANSPORT_PROTOCOL',
    'TRANSPORT_PROTOCOL = {}',
    "['TRANSPORT_PROTOCOL']: TRANSPORT_PROTOCOL",
  ])('refuses an unverified protocol import binding: %s', async binding => {
    const source = fs.readFileSync(path.join(repositoryRoot, NATIVE_TRANSPORT_PATH), 'utf8');
    const transportSource = source.replace('createNativeVerifierObserver, TRANSPORT_PROTOCOL',
      `createNativeVerifierObserver, ${binding}`);
    expect(transportSource).not.toBe(source);
    const result = await lintSelectedTestSources(['tests/virtual.test.js'], {
      rootDir: repositoryRoot, fileSystem: nativeTransportFiles({ transportSource }),
    });
    expect(result.ok).toBe(false);
    expect(result.diagnostics[0].code).toBe('unsafe-helper-import');
  });

  test('lints the current source-operation selection and retains the independently enumerated owner subset', async () => {
    const family = IMPACT_TEST_FAMILIES.find(item => item.id === 'source-operations');
    expect(family).toBeDefined();
    expect(family.tests).toEqual(expect.arrayContaining(ORIGINAL_SOURCE_OPERATION_TESTS));
    expect(family.tests.length).toBeLessThanOrEqual(123);
    const result = await lintSelectedTestSources(family.tests, { rootDir: repositoryRoot });
    expect(result.ok).toBe(true);
    expect(result.files).toEqual(expect.arrayContaining(family.tests));
    expect(result.files).toEqual(expect.arrayContaining(REQUIRED_SOURCE_OPERATION_HELPERS));
    expect(new Set(result.files).size).toBe(result.files.length);
  }, 30000);

  test('lints every requested file and helper in the fixed 23-file preflight selection', async () => {
    expect(PREFLIGHT_TEST_FILES).toHaveLength(23);
    const result = await lintSelectedTestSources(PREFLIGHT_TEST_FILES, { rootDir: repositoryRoot });

    expect(result.ok).toBe(true);
    expect(result.files).toEqual(expect.arrayContaining(PREFLIGHT_TEST_FILES));
    expect(result.files).toContain('tests/helpers/local-ci-snapshot-fixture.js');
    expect(result.files.length).toBeGreaterThan(PREFLIGHT_TEST_FILES.length);
    expect(new Set(result.files).size).toBe(result.files.length);
  });
});
