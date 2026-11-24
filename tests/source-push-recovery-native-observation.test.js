'use strict';

const crypto = require('crypto');
const { fork } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const acorn = require('acorn');
const {
  createNativeVerifierObserver,
  projectNativeVerifierObservation,
  projectNativeVerifierDiagnostics
} = require('./helpers/source-push-recovery-native-observation');
const {
  createNativeVerifierObservationDirectory,
  writeNativeVerifierObservation,
  writeNativeVerifierSummary,
  readNativeVerifierDiagnostics,
  createNativeVerifierWorkerObserver,
  createNativeVerifierWorkerObserverFromConfig,
  NATIVE_STACK_BOOTSTRAP_SOURCE
} = require('./helpers/source-push-recovery-native-observation-transport');
const { projectRecoveryFailure } = require('./helpers/source-push-recovery-failure-diagnostic');
const { waitForChildMessage, waitForChildClose } = require('./helpers/delivery-waits');

const originSourceFile = fs.realpathSync(path.resolve(__dirname, '../scripts/delivery/source-supervision-evidence.js'));
const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'native-observation-source-'));
fs.chmodSync(checkout, 0o700);
const sourceDirectory = path.join(checkout, 'scripts', 'delivery');
fs.mkdirSync(sourceDirectory, { recursive: true, mode: 0o700 });
const sourceFile = path.join(sourceDirectory, 'source-supervision-evidence.js');
fs.copyFileSync(originSourceFile, sourceFile);
fs.chmodSync(sourceFile, 0o600);
const sourceSha256 = crypto.createHash('sha256').update(fs.readFileSync(sourceFile)).digest('hex');
const processStat = (pid, { parent = 1, group = 0, start = '100', state = 'S' } = {}) => {
  const fields = Array(20).fill('1');
  fields[0] = state;
  fields[1] = String(parent);
  fields[2] = String(group);
  fields[19] = String(start);
  return `${pid} (RAW_PROC_COMMAND_CANARY) ${fields.join(' ')}`;
};

function fenceError(functionName, line) {
  const error = new Error('PRIVATE_ERROR_MESSAGE_CANARY');
  Object.defineProperty(error, 'stack', { configurable: true,
    value: `Error: PRIVATE_STACK_CANARY\n    at ${functionName} (${sourceFile}:${line}:3)` });
  return error;
}

function harness({ identity = () => ({ pid: 3, parent: 1, group: 4, start: '10', state: 'S' }),
  current = () => ({ proof: true }), transferred = () => ({ proof: true }), writeObservation,
  writeIdentityRefusal, sidecarRequired = false, recordedRootPids = [], recordedRootIdentities = [],
  supervisionModule: suppliedSupervision, context = 'fixture-setup', configPath,
  expectedSourceSha256 = sourceSha256, omitExpectedSourceSha256 = false } = {}) {
  const supervisionModule = suppliedSupervision || { identity };
  const evidenceModule = { verifyCurrentPushTermination: current, verifyTransferredPushTermination: transferred };
  const observerOptions = { evidenceModule, supervisionModule, checkout, sourceFile, context,
    recordedRootPids, recordedRootIdentities, writeObservation, writeIdentityRefusal, sidecarRequired, configPath };
  if (!omitExpectedSourceSha256) observerOptions.expectedSourceSha256 = expectedSourceSha256;
  const observer = createNativeVerifierObserver(observerOptions);
  return { observer, evidenceModule, supervisionModule };
}

function withProcRead(valueForPath, run) {
  const descriptor = Object.getOwnPropertyDescriptor(fs, 'readFileSync');
  const tracker = { reads: 0 };
  const replacement = function controlledProcRead(file, ...args) {
    if (typeof file === 'string' && /^\/proc\/\d+\/stat$/.test(file)) {
      tracker.reads++;
      return typeof valueForPath === 'function' ? valueForPath(file) : valueForPath;
    }
    return Reflect.apply(descriptor.value, this, [file, ...args]);
  };
  Object.defineProperty(fs, 'readFileSync', { ...descriptor, value: replacement });
  try { return run(tracker, replacement); }
  finally { Object.defineProperty(fs, 'readFileSync', descriptor); }
}

function captureThrow(callback) {
  try { return { returned: true, value: callback() }; }
  catch (error) { return { returned: false, error }; }
}

function privateRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-observation-test-'));
  fs.chmodSync(root, 0o700);
  const workerRecords = path.join(root, 'workers');
  fs.mkdirSync(workerRecords, { mode: 0o700 });
  fs.chmodSync(workerRecords, 0o700);
  return { root, workerRecords };
}

function foreignOwnerFs() {
  return new Proxy(fs, {
    get(target, property) {
      if (property === 'lstatSync' || property === 'fstatSync') {
        return (...args) => {
          const stat = Reflect.apply(target[property], target, args);
          return new Proxy(stat, { get(value, key) {
            if (key === 'uid') return process.getuid() + 1;
            const result = Reflect.get(value, key, value);
            return typeof result === 'function' ? result.bind(value) : result;
          } });
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
}

function astNodes(value, predicate, result = []) {
  if (!value || typeof value !== 'object') return result;
  if (Array.isArray(value)) {
    for (const child of value) astNodes(child, predicate, result);
    return result;
  }
  if (typeof value.type === 'string' && predicate(value)) result.push(value);
  for (const child of Object.values(value)) {
    if (child && typeof child === 'object') astNodes(child, predicate, result);
  }
  return result;
}

function astProperty(object, name) {
  return object?.properties?.find(property => property.type === 'Property' && !property.computed &&
    (property.key.type === 'Identifier' ? property.key.name === name : property.key.value === name));
}

function parseScript(source) { return acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script' }); }

describe('source-push recovery native verifier observations', () => {
  afterAll(() => fs.rmSync(checkout, { recursive: true, force: true }));

  test('fixture config aliases the declared guard hash and copied worker parses with both helpers', () => {
    const fixtureFile = path.resolve(__dirname, 'helpers/source-push-recovery-public-native-fixture.js');
    const fixtureAst = parseScript(fs.readFileSync(fixtureFile, 'utf8'));
    const build = astNodes(fixtureAst, node => node.type === 'FunctionDeclaration' &&
      node.id?.name === 'buildSourcePushRecoveryPublicNativeFixture')[0];
    const declarations = astNodes(build, node => node.type === 'VariableDeclarator');
    expect(declarations.some(node => node.id.type === 'Identifier' && node.id.name === 'verifierSourceSha256')).toBe(true);
    const config = declarations.find(node => node.id.type === 'Identifier' && node.id.name === 'config' &&
      node.init?.type === 'ObjectExpression');
    const sourceHash = astProperty(config?.init, 'nativeVerifierSourceSha256');
    expect(sourceHash).toMatchObject({ shorthand: false,
      value: { type: 'Identifier', name: 'verifierSourceSha256' } });

    const copySource = astNodes(fixtureAst, node => node.type === 'FunctionDeclaration' && node.id?.name === 'copySource')[0];
    const copiedHelpers = astNodes(copySource, node => node.type === 'ArrayExpression').find(array => {
      const names = array.elements.map(item => item?.value);
      return names.includes('source-push-recovery-native-observation.js') &&
        names.includes('source-push-recovery-native-observation-transport.js');
    });
    expect(copiedHelpers).toBeDefined();

    const workerBootstrap = astNodes(fixtureAst, node => node.type === 'FunctionDeclaration' &&
      node.id?.name === 'workerBootstrap')[0];
    const template = astNodes(workerBootstrap, node => node.type === 'TemplateLiteral')[0];
    expect(template.expressions).toHaveLength(2);
    expect(template.expressions[0]).toMatchObject({ type: 'Identifier', name: 'NATIVE_STACK_BOOTSTRAP_SOURCE' });
    expect(template.expressions[1]).toMatchObject({ type: 'CallExpression',
      callee: { type: 'MemberExpression', object: { name: 'JSON' }, property: { name: 'stringify' } },
      arguments: [{ type: 'Identifier', name: 'configPath' }] });
    const interpolations = [NATIVE_STACK_BOOTSTRAP_SOURCE, JSON.stringify('/fixture/seam.json')];
    const workerSource = template.quasis.map((quasi, index) =>
      (quasi.value.cooked || '') + (index < template.expressions.length ? interpolations[index] : '')).join('');
    const workerAst = parseScript(workerSource);
    const observer = astNodes(workerAst, node => node.type === 'CallExpression' &&
      node.callee.type === 'MemberExpression' && node.callee.property.name === 'createNativeVerifierWorkerObserverFromConfig')[0];
    expect(astProperty(observer?.arguments[0], 'initialConfig')?.value)
      .toMatchObject({ type: 'Identifier', name: 'initialConfig' });
    expect(astProperty(observer?.arguments[0], 'nativeStackProvenance')?.value)
      .toMatchObject({ type: 'Identifier', name: 'nativeStackProvenance' });

    const transportFile = path.resolve(__dirname, 'helpers/source-push-recovery-native-observation-transport.js');
    const transportAst = parseScript(fs.readFileSync(transportFile, 'utf8'));
    const workerFactory = astNodes(transportAst, node => node.type === 'FunctionDeclaration' &&
      node.id?.name === 'createNativeVerifierWorkerObserverFromConfig')[0];
    const expectedHash = astNodes(workerFactory, node => node.type === 'Property' &&
      node.key.type === 'Identifier' && node.key.name === 'expectedSourceSha256')[0];
    expect(expectedHash?.value).toMatchObject({ type: 'MemberExpression',
      object: { type: 'Identifier', name: 'initialConfig' },
      property: { type: 'Identifier', name: 'nativeVerifierSourceSha256' } });
  });

  test('uses a frozen Node-native stack baseline captured before worker module imports', async () => {
    const observerFile = path.resolve(__dirname, 'helpers/source-push-recovery-native-observation.js');
    const workerSource = [
      NATIVE_STACK_BOOTSTRAP_SOURCE,
      `const fs = require('fs'), vm = require('vm');`,
      `const checkout = ${JSON.stringify(checkout)}, sourceFile = ${JSON.stringify(sourceFile)};`,
      `const sourceSha256 = ${JSON.stringify(sourceSha256)}, observerFile = ${JSON.stringify(observerFile)};`,
      `const procPath = '/proc/73/stat', procText = ${JSON.stringify(processStat(73, { group: 23, start: '321' }))};`,
      `const realRead = fs.readFileSync; let procReads = 0;`,
      `const controlledRead = function (file, ...args) { if (file === procPath) { procReads++; return procText; } return Reflect.apply(realRead, this, [file, ...args]); };`,
      `fs.readFileSync = controlledRead;`,
      `const supervisionModule = { identity(pid) { fs.readFileSync('/proc/' + pid + '/stat', 'utf8'); return { pid, parent: 1, group: 23, start: '321', state: 'S' }; } };`,
      `globalThis.nativeSupervision = supervisionModule; globalThis.nativeErrorMode = 'native';`,
      `globalThis.stackGetterCalls = 0; globalThis.nameGetterCalls = 0; globalThis.messageGetterCalls = 0;`,
      `globalThis.proxyGetterCalls = 0; globalThis.formatterCalls = 0; globalThis.formatterGetterCalls = 0;`,
      `globalThis.prototypeNameGetterCalls = 0;`,
      `const strictAbsence = vm.runInThisContext([`,
      `  'function strictAbsence() {',`,
      `  '  globalThis.nativeSupervision.identity(73);',`,
      `  '  let error = new Error("PRIVATE_NATIVE_MESSAGE_CANARY");',`,
      `  '  if (globalThis.nativeErrorMode === "stack-getter") Object.defineProperty(error, "stack", { configurable: true, get: function () { globalThis.stackGetterCalls++; return "PRIVATE_STACK_CANARY"; } });',`,
      `  '  if (globalThis.nativeErrorMode === "name-getter") Object.defineProperty(error, "name", { configurable: true, get: function () { globalThis.nameGetterCalls++; return "PRIVATE_NAME_CANARY"; } });',`,
      `  '  if (globalThis.nativeErrorMode === "message-getter") Object.defineProperty(error, "message", { configurable: true, get: function () { globalThis.messageGetterCalls++; return "PRIVATE_MESSAGE_CANARY"; } });',`,
      `  '  if (globalThis.nativeErrorMode === "proxy") error = new Proxy(error, { get: function (target, key, receiver) { globalThis.proxyGetterCalls++; return Reflect.get(target, key, receiver); } });',`,
      `  '  if (globalThis.nativeErrorMode === "nonstandard-prototype") Object.setPrototypeOf(error, Object.create(Error.prototype));',`,
      `  '  if (globalThis.nativeErrorMode === "prototype-name-getter") Object.defineProperty(Error.prototype, "name", { configurable: true, get: function () { globalThis.prototypeNameGetterCalls++; return "PRIVATE_PROTO_NAME_CANARY"; } });',`,
      `  '  globalThis.nativeFenceError = error;',`,
      `  '  throw error;',`,
      `  '}',`,
      `  'strictAbsence'`,
      `].join('\\n'), { filename: sourceFile, lineOffset: 531 });`,
      `const prepareBaseline = Object.getOwnPropertyDescriptor(Error, 'prepareStackTrace');`,
      `const errorPrototypeNameBaseline = Object.getOwnPropertyDescriptor(Error.prototype, 'name');`,
      `const observerModule = require(observerFile);`,
      `function runScenario(mode, prepareMode) {`,
      `  globalThis.nativeErrorMode = mode; globalThis.stackGetterCalls = 0; globalThis.nameGetterCalls = 0;`,
      `  globalThis.messageGetterCalls = 0; globalThis.proxyGetterCalls = 0; globalThis.formatterCalls = 0; globalThis.formatterGetterCalls = 0;`,
      `  globalThis.prototypeNameGetterCalls = 0; let prepareMutated = false, prototypeMutated = false;`,
      `  if (prepareMode === 'function') { Object.defineProperty(Error, 'prepareStackTrace', { ...prepareBaseline, value: function () { globalThis.formatterCalls++; return 'PRIVATE_FORMATTER_CANARY'; } }); prepareMutated = true; }`,
      `  if (prepareMode === 'accessor') { Object.defineProperty(Error, 'prepareStackTrace', { configurable: true, enumerable: prepareBaseline.enumerable, get: function () { globalThis.formatterGetterCalls++; return prepareBaseline.value; } }); prepareMutated = true; }`,
      `  if (mode === 'prototype-name-getter') { Object.defineProperty(Error.prototype, 'name', { configurable: true, get: function () { globalThis.prototypeNameGetterCalls++; return 'PRIVATE_PROTO_NAME_CANARY'; } }); prototypeMutated = true; }`,
      `  const observer = observerModule.createNativeVerifierObserver({`,
      `    evidenceModule: { verifyCurrentPushTermination: strictAbsence, verifyTransferredPushTermination: function () {} },`,
      `    supervisionModule, fsImpl: fs, checkout, sourceFile, expectedSourceSha256: sourceSha256,`,
      `    context: 'fixture-setup', recordedRootPids: [73], recordedRootIdentities: [{ pid: 73, pgid: 23, start: '321' }],`,
      `    nativeStackProvenance`,
      `  });`,
      `  let thrown; try { observer.verifyCurrentPushTermination({}); } catch (error) { thrown = error; }`,
      `  const record = observer.records()[0];`,
      `  if (prepareMutated) Object.defineProperty(Error, 'prepareStackTrace', prepareBaseline);`,
      `  if (prototypeMutated) Object.defineProperty(Error.prototype, 'name', errorPrototypeNameBaseline);`,
      `  return { mode, prepareMode, exactError: thrown === globalThis.nativeFenceError, record,`,
      `    customCalls: { stack: stackGetterCalls, name: nameGetterCalls, message: messageGetterCalls, proxy: proxyGetterCalls, formatter: formatterCalls, formatterGetter: formatterGetterCalls, prototypeName: prototypeNameGetterCalls },`,
      `    referencesRestored: supervisionModule.identity === originalIdentity && fs.readFileSync === controlledRead &&`,
      `      Object.getOwnPropertyDescriptor(Error, 'prepareStackTrace').value === prepareBaseline.value &&`,
      `      Object.getOwnPropertyDescriptor(Error.prototype, 'name').value === errorPrototypeNameBaseline.value };`,
      `}`,
      `const originalIdentity = supervisionModule.identity;`,
      `const probes = [new Error('probe one'), new Error('probe two')].map(error => Object.getOwnPropertyDescriptor(error, 'stack'));`,
      `const result = { baseline: { available: nativeStackProvenance.available, frozen: Object.isFrozen(nativeStackProvenance),`,
      `  sameNativeGetter: probes.every(descriptor => descriptor.get === nativeStackProvenance.stackGetter),`,
      `  prepareDescriptorData: nativeStackProvenance.prepareStackTraceDescriptor.data,`,
      `  prepareFunctionSame: nativeStackProvenance.prepareStackTraceDescriptor.value === prepareBaseline.value },`,
      `  runtime: { execArgvEmpty: process.execArgv.length === 0, nodeOptionsAbsent: process.env.NODE_OPTIONS === undefined },`,
      `  positive: runScenario('native', null),`,
      `  negatives: [runScenario('stack-getter', null), runScenario('name-getter', null),`,
      `    runScenario('message-getter', null), runScenario('proxy', null), runScenario('nonstandard-prototype', null),`,
      `    runScenario('prototype-name-getter', null), runScenario('native', 'function'), runScenario('native', 'accessor')] };`,
      `process.send({ kind: 'native-stack-regression-result', result }, () => process.disconnect());`
    ].join('\n');
    const workerFile = path.join(checkout, 'native-stack-provenance-worker.js');
    fs.writeFileSync(workerFile, workerSource, { mode: 0o600 });
    const child = fork(workerFile, [], { cwd: checkout, execArgv: [],
      env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    const message = waitForChildMessage(child, { accept: value => value?.kind === 'native-stack-regression-result' });
    const closed = waitForChildClose(child);
    let output;
    try { output = await message; }
    finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await closed.catch(() => {});
    }
    expect(output.result.baseline).toMatchObject({ available: true, frozen: true,
      sameNativeGetter: true, prepareDescriptorData: true, prepareFunctionSame: true });
    expect(output.result.runtime).toEqual({ execArgvEmpty: true, nodeOptionsAbsent: true });
    expect(output.result.positive).toMatchObject({ exactError: true, referencesRestored: true,
      record: { sourceVerified: true, captureComplete: true,
        fence: { function: 'strictAbsence', site: 'strictAbsence.owned-pid-presence', line: 534 },
        procObservation: { identitySequence: 1, readType: 'string', groupValid: true, startValid: true } } });
    expect(output.result.negatives).toHaveLength(8);
    for (const negative of output.result.negatives) {
      expect(negative).toMatchObject({ exactError: true, referencesRestored: true,
        record: { sourceVerified: true, captureComplete: false,
          fence: { function: 'unknown', site: 'unclassified', line: null }, procObservation: null },
        customCalls: { stack: 0, name: 0, message: 0, proxy: 0, formatter: 0, formatterGetter: 0, prototypeName: 0 } });
    }
    expect(JSON.stringify(output.result)).not.toContain('PRIVATE_NATIVE_MESSAGE_CANARY');
    expect(JSON.stringify(output.result)).not.toContain('PRIVATE_STACK_CANARY');
    expect(JSON.stringify(output.result)).not.toContain('PRIVATE_PATH');
  }, 15000); // Isolated Node worker/IPC fixture, not a native-engine workload.

  test('applies semantic line mapping only to the pinned verifier source hash', () => {
    expect(sourceSha256).toBe('7c8cf939109d7f0faa21354e00d2b3e3f5045489ec34a4bf4e2e3557367f9365');
    for (const options of [{ omitExpectedSourceSha256: true }, { expectedSourceSha256: '0'.repeat(64) }]) {
      let activeHarness;
      const identity = pid => {
        fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
        return { pid, parent: 1, group: 23, start: '321', state: 'S' };
      };
      const expectedError = fenceError('strictAbsence', 534);
      activeHarness = harness({ ...options, identity, current() {
        activeHarness.supervisionModule.identity(91);
        throw expectedError;
      }, recordedRootPids: [91], recordedRootIdentities: [{ pid: 91, pgid: 23, start: '321' }] });
      withProcRead(processStat(91), tracker => {
        const result = captureThrow(() => activeHarness.observer.verifyCurrentPushTermination({}));
        expect(result.error).toBe(expectedError);
        expect(tracker.reads).toBe(1);
      });
      expect(activeHarness.observer.records()[0]).toMatchObject({ sourceVerified: false, captureComplete: false,
        fence: { function: 'unknown', site: 'unclassified', line: null, sourceSha256: null },
        procObservation: null, causalIdentitySequence: null });
    }
  });

  test('accepts the closed bounded observation projection and keeps legacy fences separate', () => {
    const sample = { version: 1, context: 'fixture-setup', processHash: 'a'.repeat(24), sourceVerified: true,
      sequence: 1, operation: 'verify-current', outcome: 'returned', verifierErrorClass: 'none', verifierErrno: null,
      fence: { function: 'verifyCurrentPushTermination', site: 'returned', line: null, sourceSha256 },
      identityCallCount: 0, identityReturnedCount: 0, identityKnownErrnoCount: 0, identityUnclassifiedErrorCount: 0,
      identityObservationsTruncated: false, lastIdentity: null, causalIdentitySequence: null,
      procObservation: null, captureComplete: true };
    expect(projectNativeVerifierObservation(sample)).toEqual(sample);
    expect(projectNativeVerifierObservation({ ...sample, rawStack: 'PRIVATE_STACK_CANARY' })).toBeNull();

    const legacy = { ...sample, outcome: 'threw', verifierErrorClass: 'identity-read-error',
      fence: { function: 'strictAbsence', site: 'strictAbsence.proc-enumeration-read-error', line: 347,
        sourceSha256: '6e50e779d4b59776a81f49d3a2beb01c63a6e82ad482817b17cbdd7bc73575b0' },
      identityCallCount: 1, identityUnclassifiedErrorCount: 1,
      lastIdentity: { sequence: 1, pidHash: 'b'.repeat(24), recordedRootMembership: 'not-recorded-root',
        rootGroupMembership: 'unknown', incarnation: 'unknown', outcome: 'identity-parse-or-unclassified',
        errno: null, pidMatchesRequest: null, parentValid: false, groupValid: false, startValid: false,
        startNonzero: false, stateClass: 'unknown' },
      causalIdentitySequence: 1,
      procObservation: { identitySequence: 1, readType: 'string', empty: true, parentValid: false,
        groupValid: false, startValid: false, startNonzero: false, stateClass: 'unknown',
        readErrorClass: 'none', readErrno: null } };
    expect(projectNativeVerifierObservation(legacy)).toEqual(legacy);
    const legacyMembership = { ...legacy, verifierErrorClass: 'guard-refusal',
      fence: { ...legacy.fence, site: 'strictAbsence.proc-membership', line: 348 } };
    expect(projectNativeVerifierObservation(legacyMembership)).toEqual(legacyMembership);

    const pid = 73;
    const identity = value => {
      fs.readFileSync(`/proc/${value}/stat`, 'utf8');
      return { pid: value, parent: 1, group: 23, start: '321', state: 'S' };
    };
    for (const line of [347, 348]) {
      const currentError = fenceError('strictAbsence', line);
      const activeHarness = harness({ identity, current() {
        activeHarness.supervisionModule.identity(pid);
        throw currentError;
      } });
      const currentRecord = withProcRead(processStat(pid, { group: 23, start: '321' }), tracker => {
        expect(captureThrow(() => activeHarness.observer.verifyCurrentPushTermination({})).error).toBe(currentError);
        expect(tracker.reads).toBe(1);
        return activeHarness.observer.records()[0];
      });
      expect(currentRecord).toMatchObject({ verifierErrorClass: 'unclassified', sourceVerified: true,
        fence: { function: 'unknown', site: 'unclassified', line, sourceSha256 },
        lastIdentity: null, causalIdentitySequence: null, procObservation: null });
    }
  });

  test('returns and rethrows the exact verifier value while restoring identity and proc-read references after writer failures', () => {
    const success = Object.freeze({ proof: 'exact-return' });
    const successHarness = harness({ current: () => success, writeObservation() { throw new Error('writer canary'); } });
    const originalIdentity = successHarness.supervisionModule.identity;
    const originalRead = fs.readFileSync;
    expect(successHarness.observer.verifyCurrentPushTermination({})).toBe(success);
    expect(successHarness.supervisionModule.identity).toBe(originalIdentity);
    expect(fs.readFileSync).toBe(originalRead);
    expect(successHarness.observer.summary()).toMatchObject({ writerFailed: true, captureComplete: false });

    const verifierError = fenceError('strictAbsence', 534);
    let activeHarness;
    const identity = pid => {
      fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      return { pid, parent: 1, group: 0, start: '100', state: 'S' };
    };
    activeHarness = harness({ identity, current() {
      activeHarness.supervisionModule.identity(71);
      throw verifierError;
    }, writeObservation() { throw new Error('writer canary'); } });
    const patchedIdentity = activeHarness.supervisionModule.identity;
    const thrown = withProcRead(processStat(71), (tracker, patchedRead) => {
      const result = captureThrow(() => activeHarness.observer.verifyCurrentPushTermination({}));
      expect(tracker.reads).toBe(1);
      expect(activeHarness.supervisionModule.identity).toBe(patchedIdentity);
      expect(fs.readFileSync).toBe(patchedRead);
      return result;
    });
    expect(thrown.returned).toBe(false);
    expect(thrown.error).toBe(verifierError);
    expect(activeHarness.supervisionModule.identity).toBe(patchedIdentity);
    expect(fs.readFileSync).toBe(originalRead);
  });

  test('records group zero as valid and keeps root membership/incarnation annotations diagnostic-only', () => {
    const pid = 987654321;
    let activeHarness;
    activeHarness = harness({ current() { return activeHarness.supervisionModule.identity(pid); },
      supervisionModule: require('../scripts/local-ci/delivery-supervision'),
      recordedRootPids: [pid], recordedRootIdentities: [{ pid, pgid: 0, start: '100' }] });
    withProcRead(processStat(pid, { group: 0, start: '200' }), tracker => {
      expect(activeHarness.observer.verifyCurrentPushTermination({})).toMatchObject({
        pid, parent: 1, group: 0, start: '200', state: 'S'
      });
      expect(tracker.reads).toBe(1);
    });
    const record = activeHarness.observer.records()[0];
    expect(record.lastIdentity).toMatchObject({ groupValid: true, startValid: true, startNonzero: true,
      recordedRootMembership: 'recorded-root', rootGroupMembership: 'recorded-root-group',
      incarnation: 'different-recorded-incarnation' });
    const serialized = JSON.stringify(record);
    expect(serialized).not.toContain(String(pid));
    expect(serialized).not.toContain('RAW_PROC_COMMAND_CANARY');
    expect(serialized).not.toContain(sourceFile);
  });

  test.each([
    [534, 'strictAbsence.owned-pid-presence'],
    [531, 'strictAbsence.owned-pid-presence-or-read-error'],
    [566, 'strictAbsence.proc-membership-or-candidate-reappearance']
  ])('attaches the same-read witness for successful identity presence at strictAbsence line %i', (line, site) => {
    const pid = line + 1000;
    let activeHarness;
    const identity = value => {
      fs.readFileSync(`/proc/${value}/stat`, 'utf8');
      return { pid: value, parent: 1, group: 23, start: '321', state: 'S' };
    };
    const expectedError = fenceError('strictAbsence', line);
    activeHarness = harness({ identity, current() {
      activeHarness.supervisionModule.identity(pid);
      throw expectedError;
    }, recordedRootPids: [pid], recordedRootIdentities: [{ pid, pgid: 23, start: '321' }] });
    withProcRead(processStat(pid, { group: 23, start: '321' }), tracker => {
      const result = captureThrow(() => activeHarness.observer.verifyCurrentPushTermination({}));
      expect(result.error).toBe(expectedError);
      expect(tracker.reads).toBe(1);
    });
    expect(activeHarness.observer.records()[0]).toMatchObject({ sourceVerified: true,
      fence: { function: 'strictAbsence', site, line },
      verifierErrorClass: 'guard-refusal',
      lastIdentity: { outcome: 'returned', incarnation: 'same-recorded-incarnation' },
      causalIdentitySequence: 1,
      procObservation: { identitySequence: 1, readType: 'string', empty: false,
        parentValid: true, groupValid: true, startValid: true, startNonzero: true }
    });
  });

  test('classifies the strictAbsence guard as an identity read error only when the captured read failed', () => {
    const pid = 44, identityError = Object.assign(new Error('PRIVATE_IDENTITY_ERROR_CANARY'), { code: 'EIO' });
    const verifierError = fenceError('strictAbsence', 531);
    let activeHarness;
    activeHarness = harness({ identity: value => {
      fs.readFileSync(`/proc/${value}/stat`, 'utf8');
      throw identityError;
    }, current() {
      try { activeHarness.supervisionModule.identity(pid); }
      catch (_) { throw verifierError; }
      return null;
    } });
    withProcRead(() => { throw identityError; }, tracker => {
      const result = captureThrow(() => activeHarness.observer.verifyCurrentPushTermination({}));
      expect(result.error).toBe(verifierError);
      expect(tracker.reads).toBe(1);
    });
    expect(activeHarness.observer.records()[0]).toMatchObject({ verifierErrorClass: 'identity-read-error',
      fence: { function: 'strictAbsence', site: 'strictAbsence.owned-pid-presence-or-read-error', line: 531 },
      lastIdentity: { outcome: 'known-errno', errno: 'EIO' },
      procObservation: { identitySequence: 1, readType: 'error', readErrorClass: 'known-errno', readErrno: 'EIO' }
    });
  });

  test.each(['', 'malformed proc text'])('classifies empty or malformed proc data from the identity call’s sole read', text => {
    const pid = 42;
    const identityError = new Error('PRIVATE_IDENTITY_ERROR_CANARY');
    let activeHarness;
    const legacyRecords = [];
    const identity = value => {
      fs.readFileSync(`/proc/${value}/stat`, 'utf8');
      throw identityError;
    };
    const verifierError = fenceError('strictAbsence', 552);
    activeHarness = harness({ identity, current() {
      try { activeHarness.supervisionModule.identity(pid); }
      catch (_) { throw verifierError; }
      return null;
    }, writeIdentityRefusal: record => legacyRecords.push(record) });
    withProcRead(text, tracker => {
      const result = captureThrow(() => activeHarness.observer.verifyCurrentPushTermination({}));
      expect(result.error).toBe(verifierError);
      expect(tracker.reads).toBe(1);
    });
    const record = activeHarness.observer.records()[0];
    expect(record).toMatchObject({ verifierErrorClass: 'guard-refusal',
      fence: { function: 'strictAbsence', site: 'strictAbsence.proc-entry-read-or-terminal-conflict', line: 552 },
      lastIdentity: { outcome: 'identity-parse-or-unclassified', errno: null },
      procObservation: { readType: 'string', empty: text.length === 0, readErrorClass: 'none' } });
    if (text) expect(record.procObservation).toMatchObject({ parentValid: false, groupValid: false, startValid: false });
    else expect(record.procObservation).toMatchObject({ parentValid: false, groupValid: false, startValid: false });
    expect(JSON.stringify(record)).not.toContain('PRIVATE_IDENTITY_ERROR_CANARY');
    expect(legacyRecords).toHaveLength(1);
    expect(Object.keys(legacyRecords[0]).sort()).toEqual(['failure', 'pidHash', 'recordedRootMembership']);
    expect(legacyRecords[0]).toMatchObject({ failure: 'identity-parse-or-unclassified',
      recordedRootMembership: 'not-recorded-root' });
  });

  test.each([505, 507, 516, 517, 525, 538, 545, 557, 560, 572])(
    'leaves strictAbsence pre-read, confirmation and reappearance line %i unclassified without stale proc metadata', line => {
      const pid = 73;
      const identity = value => {
        fs.readFileSync(`/proc/${value}/stat`, 'utf8');
        return { pid: value, parent: 1, group: 23, start: '321', state: 'S' };
      };
      const expectedError = fenceError('strictAbsence', line);
      const activeHarness = harness({ identity, current() {
        activeHarness.supervisionModule.identity(pid);
        throw expectedError;
      } });
      const record = withProcRead(processStat(pid, { group: 23, start: '321' }), tracker => {
        expect(captureThrow(() => activeHarness.observer.verifyCurrentPushTermination({})).error).toBe(expectedError);
        expect(tracker.reads).toBe(1);
        return activeHarness.observer.records()[0];
      });
      expect(record).toMatchObject({ sourceVerified: true, captureComplete: true,
        verifierErrorClass: 'unclassified', fence: { function: 'unknown', site: 'unclassified', line },
        identityCallCount: 1, identityReturnedCount: 1, lastIdentity: null,
        causalIdentitySequence: null, procObservation: null });
      expect(JSON.stringify(record)).not.toContain('RAW_PROC_COMMAND_CANARY');
    });

  test.each([
    ['verify-current', 'stableNativeProof', 596, 'stableNativeProof.consistency-check'],
    ['verify-transferred', 'verifyTransferredPushTermination', 777,
      'verifyTransferredPushTermination.recovery-consistency']
  ])('does not attach strictAbsence proc metadata to a later %s fence', (operation, functionName, line, site) => {
    let activeHarness;
    const identity = pid => {
      fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      return { pid, parent: 1, group: 23, start: '321', state: 'S' };
    };
    const verifier = () => {
      activeHarness.supervisionModule.identity(51);
      throw fenceError(functionName, line);
    };
    activeHarness = harness({ identity,
      current: operation === 'verify-current' ? verifier : () => ({ unexpected: true }),
      transferred: operation === 'verify-transferred' ? verifier : () => ({ unexpected: true }) });
    withProcRead(processStat(51), tracker => {
      const result = captureThrow(() => operation === 'verify-current'
        ? activeHarness.observer.verifyCurrentPushTermination({})
        : activeHarness.observer.verifyTransferredPushTermination({}));
      expect(result.returned).toBe(false);
      expect(tracker.reads).toBe(1);
    });
    expect(activeHarness.observer.records()[0]).toMatchObject({
      fence: { function: functionName, line, site }, identityCallCount: 1, lastIdentity: null,
      causalIdentitySequence: null, procObservation: null
    });
  });

  test('does not invoke stack or returned-value accessors and never serializes raw stack or error text', () => {
    let stackGetterCalls = 0, identityGetterCalls = 0;
    const hostileError = {};
    Object.defineProperty(hostileError, 'stack', { get() { stackGetterCalls++; return 'PRIVATE_STACK_CANARY'; } });
    const returnedIdentity = {};
    Object.defineProperty(returnedIdentity, 'pid', { get() { identityGetterCalls++; return 61; } });
    let activeHarness;
    activeHarness = harness({ identity: () => returnedIdentity, current() {
      activeHarness.supervisionModule.identity(61);
      throw hostileError;
    } });
    const thrown = captureThrow(() => activeHarness.observer.verifyCurrentPushTermination({}));
    expect(thrown.error).toBe(hostileError);
    expect(stackGetterCalls).toBe(0);
    expect(identityGetterCalls).toBe(0);
    const record = activeHarness.observer.records()[0];
    expect(record.fence).toMatchObject({ function: 'unknown', site: 'unclassified', line: null });
    expect(JSON.stringify(record)).not.toContain('PRIVATE_STACK_CANARY');
    expect(JSON.stringify(record)).not.toContain('PRIVATE_ERROR_MESSAGE_CANARY');
    const accessorRecord = { ...record };
    let projectionGetterCalls = 0;
    Object.defineProperty(accessorRecord, 'operation', { get() { projectionGetterCalls++; return 'verify-current'; } });
    expect(projectNativeVerifierObservation(accessorRecord)).toBeNull();
    const accessorFence = { ...record.fence };
    Object.defineProperty(accessorFence, 'site', { get() { projectionGetterCalls++; return '/PRIVATE_SITE_CANARY'; } });
    expect(projectNativeVerifierObservation({ ...record, fence: accessorFence })).toBeNull();
    expect(projectNativeVerifierObservation({ ...record,
      fence: { ...record.fence, site: '/PRIVATE_PATH_SITE_CANARY' } })).toBeNull();
    expect(projectNativeVerifierObservation(null)).toBeNull();
    expect(projectionGetterCalls).toBe(0);
  });

  test('writes and projects bounded private sidecars, while preserving incomplete evidence when summaries are missing', () => {
    const { root, workerRecords } = privateRoot();
    try {
      const directory = createNativeVerifierObservationDirectory(workerRecords, 'fixture-setup');
      const activeHarness = harness({ sidecarRequired: true,
        writeObservation: record => writeNativeVerifierObservation(directory, record) });
      const result = activeHarness.observer.verifyCurrentPushTermination({});
      expect(result).toEqual({ proof: true });
      expect(activeHarness.observer.records()[0].sourceVerified).toBe(true);
      expect(activeHarness.observer.summary().captureComplete).toBe(true);
      writeNativeVerifierSummary(directory, activeHarness.observer.summary());
      const file = path.join(directory, 'observation-1.json'), stat = fs.lstatSync(file);
      expect(stat.isFile()).toBe(true);
      expect(stat.uid).toBe(process.getuid());
      expect(stat.nlink).toBe(1);
      expect(stat.mode & 0o7777).toBe(0o600);
      const diagnostics = readNativeVerifierDiagnostics(workerRecords);
      expect(Buffer.byteLength(JSON.stringify(diagnostics))).toBeLessThanOrEqual(3072);
      expect(diagnostics).toMatchObject({ captureComplete: true,
        invalidSidecars: 0, missingSummaries: 0, observations: [expect.objectContaining({ sequence: 1 })] });
      expect(() => writeNativeVerifierObservation(directory, activeHarness.observer.records()[0])).toThrow();

      const orphan = { ...activeHarness.observer.records()[0] };
      expect(projectNativeVerifierDiagnostics({ version: 1, captureComplete: false, observations: [orphan], summaries: [],
        invalidSidecars: 0, missingSummaries: 1, truncated: false })).toMatchObject({
        captureComplete: false, missingSummaries: 1, observations: [expect.objectContaining({ sequence: 1 })]
      });
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test('plumbs the actual CLI-worker verifier seam through private sidecars and preserves its config counters', () => {
    const { root, workerRecords } = privateRoot();
    const cwd = jest.spyOn(process, 'cwd').mockReturnValue(checkout);
    try {
      const directory = createNativeVerifierObservationDirectory(workerRecords, 'cli-worker');
      const configPath = path.join(root, 'worker-config.json');
      fs.writeFileSync(configPath, JSON.stringify({ observeNativeProof: true }), { mode: 0o600 });
      const observer = createNativeVerifierWorkerObserverFromConfig({
        evidenceModule: { verifyCurrentPushTermination: () => ({ proof: true }),
          verifyTransferredPushTermination: () => ({ proof: true }) },
        supervisionModule: { identity: () => ({}) },
        initialConfig: { nativeVerifierSourceSha256: sourceSha256, nativeRootPids: [],
          nativeRootIdentities: [], workerRecords }, observationDirectory: directory,
        configPath, writeSummaryOnExit: false
      });
      expect(observer.verifyCurrentPushTermination({})).toEqual({ proof: true });
      expect(JSON.parse(fs.readFileSync(configPath, 'utf8'))).toMatchObject({
        nativeCurrentProofCalls: 1, nativeCurrentProofPasses: 1
      });
      expect(observer.writeSummary()).toBe(true);
      expect(readNativeVerifierDiagnostics(workerRecords)).toMatchObject({ captureComplete: true,
        observations: [expect.objectContaining({ context: 'cli-worker', operation: 'verify-current', outcome: 'returned' })] });
    } finally { cwd.mockRestore(); fs.rmSync(root, { recursive: true, force: true }); }
  });

  test('aggregates success calls and preserves a late transferred refusal through bounded multisummary projection', () => {
    const { root, workerRecords } = privateRoot();
    try {
      const successfulDirectories = [];
      for (let index = 0; index < 15; index++) {
        const directory = createNativeVerifierObservationDirectory(workerRecords, 'fixture-setup');
        const successful = harness({ writeObservation: record => writeNativeVerifierObservation(directory, record) });
        successful.observer.verifyCurrentPushTermination({});
        writeNativeVerifierSummary(directory, successful.observer.summary());
        successfulDirectories.push(path.basename(directory));
      }
      const directory = createNativeVerifierObservationDirectory(workerRecords, 'cli-worker');
      const pid = 73, expectedError = fenceError('strictAbsence', 534);
      const supervisionModule = { identity(value) {
        fs.readFileSync(`/proc/${value}/stat`, 'utf8');
        return { pid: value, parent: 1, group: 23, start: '321', state: 'S' };
      } };
      const observer = createNativeVerifierWorkerObserver({
        evidenceModule: {
          verifyCurrentPushTermination: () => ({ proof: true }),
          verifyTransferredPushTermination() {
            supervisionModule.identity(pid);
            throw expectedError;
          }
        },
        supervisionModule, checkout, sourceFile, expectedSourceSha256: sourceSha256, context: 'cli-worker',
        recordedRootPids: [pid], recordedRootIdentities: [{ pid, pgid: 23, start: '321' }],
        workerRecords, observationDirectory: directory, writeSummaryOnExit: false
      });
      for (let call = 0; call < 16; call++) expect(observer.verifyCurrentPushTermination({})).toEqual({ proof: true });
      const refused = withProcRead(processStat(pid, { group: 23, start: '321' }), tracker => {
        const result = captureThrow(() => observer.verifyTransferredPushTermination({}));
        expect(tracker.reads).toBe(1);
        return result;
      });
      expect(refused.error).toBe(expectedError);
      expect(observer.summary()).toMatchObject({ verifierCalls: 17, verifierSuccessCount: 16,
        verifierRefusalCount: 1, identityCallCount: 1, captureComplete: true, recordsTruncated: false });
      expect(observer.writeSummary()).toBe(true);

      const directories = fs.readdirSync(workerRecords).filter(name => /^native-observations-[a-f0-9]{32}$/.test(name));
      expect(directories).toHaveLength(16);
      expect(directories.every(name => fs.existsSync(path.join(workerRecords, name, 'summary.json')))).toBe(true);
      const orderedFs = Object.create(fs);
      orderedFs.readdirSync = (file, options) => file === workerRecords
        ? [...successfulDirectories, path.basename(directory)].map(name => ({ name, isDirectory: () => true }))
        : fs.readdirSync(file, options);
      const diagnostics = readNativeVerifierDiagnostics(workerRecords, orderedFs);
      const refusal = diagnostics.observations.find(record => record.outcome === 'threw');
      expect(Buffer.byteLength(JSON.stringify(diagnostics))).toBeLessThanOrEqual(3072);
      expect(diagnostics.truncated).toBe(true);
      expect(diagnostics.captureComplete).toBe(false);
      expect(refusal).toMatchObject({ operation: 'verify-transferred', sequence: 17,
        fence: { function: 'strictAbsence', site: 'strictAbsence.owned-pid-presence', line: 534 },
        procObservation: { identitySequence: 1, readType: 'string', groupValid: true, startValid: true } });
      expect(diagnostics.summaries).toContainEqual(expect.objectContaining({
        context: refusal.context, processHash: refusal.processHash, verifierCalls: 17,
        verifierSuccessCount: 16, verifierRefusalCount: 1, identityCallCount: 1,
        identityReturnedCount: 1, identityKnownErrnoCount: 0, identityUnclassifiedErrorCount: 0,
        captureComplete: true, recordsTruncated: false
      }));
      expect(fs.readdirSync(directory).filter(name => /^observation-/.test(name))).toHaveLength(16);
      expect(fs.statSync(path.join(directory, 'observation-17.json')).size).toBeLessThanOrEqual(16 * 1024);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test('reports symlinked, oversized, malformed and foreign-owned sidecars as incomplete', () => {
    const { root, workerRecords } = privateRoot();
    try {
      const maliciousDirectory = createNativeVerifierObservationDirectory(workerRecords, 'cli-worker');
      const validRecord = harness().observer;
      validRecord.verifyCurrentPushTermination({});
      const maliciousRecord = { ...validRecord.records()[0],
        fence: { ...validRecord.records()[0].fence, site: '/PRIVATE_PATH_SITE_CANARY' } };
      fs.writeFileSync(path.join(maliciousDirectory, 'observation-1.json'), JSON.stringify(maliciousRecord), { mode: 0o600 });
      const malicious = readNativeVerifierDiagnostics(workerRecords);
      expect(malicious.captureComplete).toBe(false);
      expect(malicious.invalidSidecars).toBeGreaterThan(0);
      expect(JSON.stringify(malicious)).not.toContain('PRIVATE_PATH_SITE_CANARY');
      fs.rmSync(maliciousDirectory, { recursive: true, force: true });

      const linkedDirectory = createNativeVerifierObservationDirectory(workerRecords, 'cli-worker');
      const external = path.join(root, 'external.json');
      fs.writeFileSync(external, '{}', { mode: 0o600 });
      fs.symlinkSync(external, path.join(linkedDirectory, 'observation-1.json'));
      const linked = readNativeVerifierDiagnostics(workerRecords);
      expect(linked.captureComplete).toBe(false);
      expect(linked.invalidSidecars).toBeGreaterThan(0);

      fs.rmSync(linkedDirectory, { recursive: true, force: true });
      const oversizedDirectory = createNativeVerifierObservationDirectory(workerRecords, 'cli-worker');
      fs.writeFileSync(path.join(oversizedDirectory, 'observation-1.json'), Buffer.alloc(16 * 1024 + 1), { mode: 0o600 });
      expect(readNativeVerifierDiagnostics(workerRecords)).toMatchObject({ captureComplete: false });

      fs.rmSync(oversizedDirectory, { recursive: true, force: true });
      const malformedDirectory = createNativeVerifierObservationDirectory(workerRecords, 'cli-worker');
      fs.writeFileSync(path.join(malformedDirectory, 'observation-1.json'), '{not-json}', { mode: 0o600 });
      expect(readNativeVerifierDiagnostics(workerRecords)).toMatchObject({ captureComplete: false });
      expect(readNativeVerifierDiagnostics(workerRecords, foreignOwnerFs())).toMatchObject({ captureComplete: false });
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test('keeps the existing four-field worker failure projection separate from native verifier records', () => {
    expect(projectRecoveryFailure({ stage: 'predecessor_native_proof', category: 'local-state',
      name: 'Error', code: 'DELIVERY_OPERATION_REFUSED', extra: 'discarded' })).toEqual({
      stage: 'predecessor_native_proof', category: 'local-state', name: 'Error', code: 'DELIVERY_OPERATION_REFUSED'
    });
  });
});
