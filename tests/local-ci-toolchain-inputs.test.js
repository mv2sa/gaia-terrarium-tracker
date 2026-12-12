'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const crypto = require('crypto');
const { fingerprintInputs } = require('../scripts/local-ci/input-fingerprint');
const { resolveGateToolset, captureToolset, browserInputs, pythonInputs, runtimeInputs } = require('../scripts/local-ci/toolchain-inputs');
const { nativeClosure, nativeSeeds, parseDynamic, classifyNativeSeeds, parseMuslPinsFile, loadMuslPins, MUSL_PINS_REL } = require('../scripts/local-ci/toolset-native');
const { sourceInputs, MANIFESTS, NODE_VERSION, controlledEnvironment } = require('../scripts/local-ci/toolset-profile');

function runtimeElf() {
  const header = Buffer.alloc(64);
  header.set([127, 69, 76, 70, 2, 1, 1]);
  header.writeUInt16LE(62, 18); header.writeUInt16LE(3, 16);
  return header;
}

describe('private controlled gate toolset inputs', () => {
  let dir, cwd, root, runtime, options;
  function write(file, content = 'fixture') {
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content);
  }
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ex02-tool-inputs-'));
    cwd = path.join(dir, 'checkout'); root = path.join(dir, 'toolset'); runtime = path.join(dir, 'runtime');
    for (const folder of [cwd, root, runtime]) fs.mkdirSync(folder, { mode: 0o700 });
    for (const name of MANIFESTS) write(path.join(cwd, name));
    write(path.join(root, 'dependencies/node_modules/pkg/index.js'));
    write(path.join(root, 'venv/lib/module.py'));
    write(path.join(root, 'venv/pyvenv.cfg'), 'include-system-site-packages = false\n');
    write(path.join(root, 'launchers/node'), 'launcher-one');
    write(path.join(runtime, 'fonts/example.ttf'));
    write(path.join(runtime, 'lib/libc.so'), 'ELF-dependency');
    fs.symlinkSync(path.join(runtime, 'lib/libc.so'), path.join(root, 'venv/lib/native.so'));
    const digest = fingerprintInputs({ inputs: sourceInputs(cwd), allowedRoots: [cwd] }).digest;
    write(path.join(root, 'ready.json'), JSON.stringify({ version: 1, nodeVersion: NODE_VERSION, sourceDigest: digest }));
    options = { cwd, toolRoot: root, seeds: () => [], native: () => [], discover: () => ({
      inputs: [{ id: 'venv', kind: 'tree', path: path.join(root, 'venv') },
        { id: 'launchers', kind: 'tree', path: path.join(root, 'launchers') },
        { id: 'fonts', kind: 'tree', path: path.join(runtime, 'fonts') },
        { id: 'closure', kind: 'tree', path: path.join(runtime, 'lib') }],
      execution: { node: path.join(root, 'launchers/node'), browserRoot: path.join(root, 'browsers'), launcherDir: path.join(root, 'launchers') },
      env: controlledEnvironment({ root })
    }) };
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  it('classifies only RECORD-owned hardware payloads while preserving content/mode evidence', () => {
    const site = path.join(root, 'venv/lib/python3.14/site-packages');
    const relative = 'adafruit_blinka/microcontroller/amlogic/a311d/pulseio/libgpiod_pulsein64';
    const file = path.join(site, relative), metadata = path.join(site, 'adafruit_blinka-9.2.0.dist-info');
    const bytes = Buffer.alloc(64); bytes.set([127, 69, 76, 70, 2, 1, 1]); bytes.writeUInt16LE(183, 18); bytes.writeUInt16LE(3, 16);
    write(file, bytes); fs.chmodSync(file, 0o700);
    write(path.join(metadata, 'METADATA'), 'Name: Adafruit-Blinka\nVersion: 9.2.0\n'); fs.chmodSync(path.join(metadata, 'METADATA'), 0o600);
    const record = () => { write(path.join(metadata, 'RECORD'), `${relative},sha256=${crypto.createHash('sha256').update(fs.readFileSync(file)).digest('base64url')},64\n`); fs.chmodSync(path.join(metadata, 'RECORD'), 0o600); };
    record(); const first = classifyNativeSeeds([file]);
    expect(first.runtimeSeeds).toEqual([]); expect(first.payloads).toHaveLength(1);
    const fingerprint = () => fingerprintInputs({ inputs: [{ id: 'venv', kind: 'tree', path: path.join(root, 'venv') }], allowedRoots: [root, runtime] }).digest;
    const before = fingerprint(); fs.chmodSync(file, 0o500); expect(fingerprint()).not.toBe(before);
    fs.chmodSync(file, 0o700); bytes[63] = 1; fs.writeFileSync(file, bytes); expect(() => classifyNativeSeeds([file])).toThrow(/RECORD/);
    record(); expect(classifyNativeSeeds([file]).payloads[0].sha256).not.toBe(first.payloads[0].sha256);
    expect(() => nativeClosure({ seeds: [file], payloads: first.payloads, allowedRoots: [root], run: () => '', env: {} })).toThrow('NATIVE_REQUIRED_PAYLOAD_CONFLICT');
    write(path.join(metadata, 'METADATA'), 'Name: Adafruit-Blinka\nVersion: 9.3.0\n'); expect(() => classifyNativeSeeds([file])).toThrow(/distribution/);
    const extra = path.join(site, 'other.so'); write(extra, bytes); expect(() => classifyNativeSeeds([extra])).toThrow(/Undeclared/);
    bytes.writeUInt16LE(40, 18); write(file, bytes); expect(() => classifyNativeSeeds([file])).toThrow(/Undeclared/);
  });
  it('classifies only the exact root-owned CPython 3.14 relocatable build object', () => {
    const file = '/usr/lib/python3.14/config-3.14-x86_64-linux-gnu/python.o';
    const fixture = path.join(runtime, 'python.o');
    const bytes = Buffer.alloc(64); bytes.set([127, 69, 76, 70, 2, 1, 1]); bytes.writeUInt16LE(62, 18); bytes.writeUInt16LE(1, 16);
    write(fixture, bytes);
    const io = Object.create(fs);
    io.openSync = (name, flags) => fs.openSync(name === file ? fixture : name, flags);
    io.readFileSync = (name, ...args) => fs.readFileSync(name === file ? fixture : name, ...args);
    io.realpathSync = name => name === file ? file : fs.realpathSync(name);
    const ancestors = new Map(['/', '/usr', '/usr/lib', '/usr/lib/python3.14', path.dirname(file)].map(name => [name,
      { uid: 0, mode: 0o40755, isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false }]));
    io.lstatSync = name => name === file ? Object.assign(fs.lstatSync(fixture), { uid: 0, mode: 0o100644 })
      : ancestors.get(name) || fs.lstatSync(name);
    const first = classifyNativeSeeds([file], { fsImpl: io });
    expect(first.runtimeSeeds).toEqual([]); expect(first.payloads[0].classification).toBe('relocatable-build-object');
    bytes[63] = 1; write(fixture, bytes);
    expect(classifyNativeSeeds([file], { fsImpl: io }).payloads[0].sha256).not.toBe(first.payloads[0].sha256);
    for (const ancestor of ancestors.keys()) {
      const original = ancestors.get(ancestor);
      for (const invalid of [{ ...original, mode: 0o40777 }, { ...original, uid: 1000 },
        { ...original, isDirectory: () => false }]) {
        ancestors.set(ancestor, invalid);
        expect(() => classifyNativeSeeds([file], { fsImpl: io })).toThrow('Unsafe CPython build-object ancestor');
      }
      ancestors.set(ancestor, original);
    }
    expect(() => classifyNativeSeeds([fixture])).toThrow(/Undeclared foreign/);
    bytes.writeUInt16LE(183, 18); write(fixture, bytes);
    expect(() => classifyNativeSeeds([file], { fsImpl: io })).toThrow(/declaration mismatch/);
    bytes.writeUInt16LE(62, 18); bytes.writeUInt16LE(2, 16); write(fixture, bytes);
    expect(() => classifyNativeSeeds([file], { fsImpl: io })).toThrow(/declaration mismatch/);
    expect(classifyNativeSeeds([fixture]).runtimeSeeds).toEqual([fixture]);
  });
  it('declares Android x64 separately from Linux and validates npm ownership and selector', () => {
    const modules = path.join(root, 'dependencies/node_modules'), pkg = path.join(modules, 'bare-fs');
    const file = path.join(pkg, 'prebuilds/android-x64/bare-fs.bare');
    const bytes = Buffer.alloc(64); bytes.set([127, 69, 76, 70, 2, 1, 1]); bytes.writeUInt16LE(62, 18); bytes.writeUInt16LE(3, 16);
    const put = (file, value) => { write(file, value); fs.chmodSync(file, 0o600); };
    put(file, bytes);
    put(path.join(pkg, 'package.json'), JSON.stringify({ name: 'bare-fs', version: '4.7.3', addon: true }));
    put(path.join(pkg, 'binding.js'), 'module.exports = require.addon()\n');
    const selector = path.join(modules, 'tar-stream/package.json');
    put(selector, JSON.stringify({ name: 'tar-stream', version: '3.2.0', imports: { fs: { bare: 'bare-fs', default: 'fs' } } }));
    put(path.join(modules, '../package-lock.json'), JSON.stringify({ packages: { 'node_modules/bare-fs': {
      version: '4.7.3', resolved: 'https://registry.npmjs.org/bare-fs/-/bare-fs-4.7.3.tgz',
      integrity: 'sha512-xRgplks8SvcKkdlv2M6Z2LZmRsmqd+x0nXXGXeMEjwdibj1HSDrlnqBRLeYdMvsgCox7Bq0e+DHwfczOfsn6IA==' } } }));
    const first = classifyNativeSeeds([file]); expect(first.runtimeSeeds).toEqual([]); expect(first.payloads[0].platform).toBe('android-x64');
    bytes[63] = 4; put(file, bytes); expect(classifyNativeSeeds([file]).payloads[0].sha256).not.toBe(first.payloads[0].sha256);
    const host = path.join(pkg, 'prebuilds/linux-x64/bare-fs.bare'); put(host, bytes);
    expect(classifyNativeSeeds([host]).runtimeSeeds).toEqual([host]);
    const extra = path.join(pkg, 'prebuilds/android-other/bare-fs.bare'); put(extra, bytes);
    expect(() => classifyNativeSeeds([extra])).toThrow(/Undeclared/);
    bytes.writeUInt16LE(183, 18); put(file, bytes); expect(() => classifyNativeSeeds([file])).toThrow(/ELF declaration/);
    bytes.writeUInt16LE(62, 18); put(file, bytes);
    put(selector, '{}'); expect(() => classifyNativeSeeds([file])).toThrow(/selector/);
    put(path.join(pkg, 'package.json'), JSON.stringify({ name: 'bare-fs', version: '9.9.9', addon: true }));
    expect(() => classifyNativeSeeds([file])).toThrow(/ownership/);
    expect(() => classifyNativeSeeds([], { platform: 'android', arch: 'x64' })).toThrow(/controlled Linux/);
  });
  it('classifies only the reviewed unselected musl alternative with an available GNU sibling', () => {
    const modules = path.join(root, 'dependencies/node_modules');
    const sourceModules = path.resolve(__dirname, '../node_modules');
    const pkg = '@resvg/resvg-js-linux-x64-musl', relative = `${pkg}/resvgjs.linux-x64-musl.node`;
    const file = path.join(modules, relative), host = file.replaceAll('linux-x64-musl', 'linux-x64-gnu');
    const bytes = Buffer.alloc(64); bytes.set([127, 69, 76, 70, 2, 1, 1]); bytes.writeUInt16LE(62, 18); bytes.writeUInt16LE(3, 16);
    const put = (file, value) => { write(file, value); fs.chmodSync(file, 0o600); };
    put(file, bytes); put(host, bytes);
    for (const relative of [`${pkg}/package.json`, '@resvg/resvg-js/js-binding.js']) {
      put(path.join(modules, relative), fs.readFileSync(path.join(sourceModules, relative)));
    }
    put(path.join(modules, '../package-lock.json'), fs.readFileSync(path.resolve(__dirname, '../package-lock.json')));
    expect(() => classifyNativeSeeds([file])).toThrow(/controlled glibc/);
    const first = classifyNativeSeeds([file, host], { glibc: true });
    expect(first.payloads).toHaveLength(1); expect(first.runtimeSeeds).toEqual([host]);
    const hash = () => fingerprintInputs({ inputs: [{ id: 'dependencies', kind: 'tree', path: modules }], allowedRoots: [root] }).digest;
    const before = hash(); bytes[63] = 1; put(file, bytes); expect(hash()).not.toBe(before);
    expect(classifyNativeSeeds([file], { glibc: true }).payloads[0].sha256).not.toBe(first.payloads[0].sha256);
    fs.unlinkSync(host); expect(() => classifyNativeSeeds([file], { glibc: true })).toThrow(); put(host, bytes);
    const extra = path.join(modules, '@unknown/binding-musl/unknown.node'); put(extra, bytes);
    expect(() => classifyNativeSeeds([extra], { glibc: true })).toThrow(/Undeclared musl/);
    fs.appendFileSync(path.join(modules, '@resvg/resvg-js/js-binding.js'), '\n// selector changed\n');
    expect(() => classifyNativeSeeds([file], { glibc: true })).toThrow(/selector mismatch/);
  });

  it('classifies musl payloads whose glibc sibling uses the linux-x64-glibc suffix and explicit .node main', () => {
    const modules = path.join(root, 'dependencies/node_modules');
    const sourceModules = path.resolve(__dirname, '../node_modules');
    const pkg = '@parcel/watcher-linux-x64-musl', relative = `${pkg}/watcher.node`;
    const file = path.join(modules, relative), host = file.replaceAll('linux-x64-musl', 'linux-x64-glibc');
    const bytes = runtimeElf();
    const put = (target, value) => { write(target, value); fs.chmodSync(target, 0o600); };
    put(file, bytes); put(host, bytes);
    put(path.join(modules, `${pkg}/package.json`), JSON.stringify({
      name: pkg, version: '2.6.0', main: 'watcher.node', os: ['linux'], cpu: ['x64'], libc: ['musl']
    }));
    put(path.join(modules, '@parcel/watcher/index.js'), fs.readFileSync(path.join(sourceModules, '@parcel/watcher/index.js')));
    put(path.join(modules, '../package-lock.json'), fs.readFileSync(path.resolve(__dirname, '../package-lock.json')));
    const result = classifyNativeSeeds([file, host], { glibc: true });
    expect(result.payloads).toHaveLength(1);
    expect(result.payloads[0].name).toBe(pkg);
    expect(result.runtimeSeeds).toEqual([host]);
    fs.unlinkSync(host);
    expect(() => classifyNativeSeeds([file], { glibc: true })).toThrow();
  });

  it('captures a valid admitted cross-root module closure and accounting', () => {
    const result = resolveGateToolset(options);
    expect(result.toolchainDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(result.dependencyDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(result.dependencyRoot).toBe(path.join(root, 'dependencies/node_modules'));
    expect(result.accounting.files).toBeGreaterThan(0);
    expect(result.accounting.bytes).toBeGreaterThan(0);
    expect(result.accounting.depFiles).toBeGreaterThan(0);
    expect(result.accounting.depBytes).toBeGreaterThan(0);
  });
  it('sorts NSS library enumeration before assigning IDs while retaining byte, mode, and link invalidation', () => {
    const virtualRoot = '/usr/lib/x86_64-linux-gnu', fixtureRoot = path.join(dir, 'nss-libraries');
    fs.mkdirSync(fixtureRoot, { mode: 0o700 });
    const names = ['libnss_zeta.so.2', 'libnss_alias.so.1', 'libnss_alpha.so'];
    fs.writeFileSync(path.join(fixtureRoot, 'libnss_alpha.so'), 'same payload\n', { mode: 0o600 });
    fs.writeFileSync(path.join(fixtureRoot, 'libnss_zeta.so.2'), 'same payload\n', { mode: 0o600 });
    fs.symlinkSync('libnss_alpha.so', path.join(fixtureRoot, 'libnss_alias.so.1'));
    const capture = order => {
      const io = Object.create(fs);
      const localPath = file => file === virtualRoot || file.startsWith(`${virtualRoot}${path.sep}`)
        ? path.join(fixtureRoot, path.relative(virtualRoot, file)) : file;
      io.readdirSync = (file, ...args) => file === virtualRoot ? [...order] : fs.readdirSync(localPath(file), ...args);
      for (const method of ['lstatSync', 'openSync', 'readlinkSync']) {
        io[method] = (file, ...args) => fs[method](localPath(file), ...args);
      }
      io.realpathSync = (file, ...args) => file === virtualRoot || file.startsWith(`${virtualRoot}${path.sep}`)
        ? file : fs.realpathSync(file, ...args);
      const inputs = runtimeInputs(io).filter(input => /^libnss_[\w-]+\.so(?:\.\d+)*$/.test(path.basename(input.path)));
      return { inputs, digest: fingerprintInputs({ inputs, allowedRoots: [virtualRoot], fsImpl: io }).digest };
    };
    const first = capture(names);
    expect(first.inputs.map(input => path.basename(input.path))).toEqual([...names].sort());
    expect(capture([...names].reverse())).toEqual(first);

    fs.writeFileSync(path.join(fixtureRoot, 'libnss_alpha.so'), 'changed payload\n', { mode: 0o600 });
    expect(capture(names).digest).not.toBe(first.digest);
    fs.writeFileSync(path.join(fixtureRoot, 'libnss_alpha.so'), 'same payload\n', { mode: 0o600 });
    fs.chmodSync(path.join(fixtureRoot, 'libnss_alpha.so'), 0o640);
    expect(capture(names).digest).not.toBe(first.digest);
    fs.chmodSync(path.join(fixtureRoot, 'libnss_alpha.so'), 0o600);
    fs.unlinkSync(path.join(fixtureRoot, 'libnss_alias.so.1'));
    fs.symlinkSync('libnss_zeta.so.2', path.join(fixtureRoot, 'libnss_alias.so.1'));
    expect(capture(names).digest).not.toBe(first.digest);
  });
  it('reduces toolset traversals to 2 and detects mutation during native discovery as UNSTABLE', () => {
    const calls = [];
    const spy = jest.fn(opt => {
      calls.push(opt);
      return fingerprintInputs(opt);
    });
    const result = captureToolset({
      root,
      fsImpl: fs,
      run: () => '',
      fingerprintImpl: spy,
      discover: options.discover,
      native: options.native,
      seeds: options.seeds
    });
    expect(spy).toHaveBeenCalledTimes(2);
    expect(calls[0].groups).toBeUndefined();
    expect(calls[1].groups).toBeDefined();
    expect(calls[1].groups.base).toBeDefined();
    expect(calls[1].groups.deps).toBeDefined();
    expect(result.dependencyDigest).toMatch(/^[a-f0-9]{64}$/);

    // Mutation during native discovery
    const tampered = {
      ...options,
      native: () => {
        write(path.join(root, 'venv/lib/module.py'), 'tampered during native discovery');
        return [];
      }
    };
    expect(() => resolveGateToolset(tampered)).toThrow(/UNSTABLE/);
  });
  it('measures bounded toolset phases separately from the unchanged two-pass accounting', () => {
    let tick = 0n;
    const metricsClock = () => { tick += 2000000n; return tick; };
    const baseline = captureToolset({ ...options, root });
    const before = fs.readdirSync(root).sort();
    const measured = captureToolset({ ...options, root, metricsClock });
    const metrics = measured.captureMetrics;

    expect(measured.toolchainDigest).toBe(baseline.toolchainDigest);
    expect(measured.dependencyDigest).toBe(baseline.dependencyDigest);
    expect(measured.accounting).toEqual(baseline.accounting);
    expect(metrics).toMatchObject({
      schemaVersion: 1,
      durationUnit: 'ms',
      captureCount: 1,
      fingerprintPassCount: 2,
      phases: {
        discovery: { status: 'completed', timingStatus: 'available', durationMs: 2 },
        preliminaryFingerprint: { status: 'completed', timingStatus: 'available', durationMs: 2 },
        nativeClosure: { status: 'completed', timingStatus: 'available', durationMs: 2 },
        combinedFingerprint: { status: 'completed', timingStatus: 'available', durationMs: 2 },
        driftVerification: { status: 'completed', timingStatus: 'available', durationMs: 2 }
      },
      inspections: {
        discovery: { status: 'unobserved', files: null, bytes: null },
        preliminaryFingerprint: { status: 'available' },
        nativeClosure: { status: 'unobserved', files: null, bytes: null },
        combinedFingerprint: { status: 'available' },
        driftVerification: { status: 'available', files: 0, bytes: 0 }
      },
      authoritative: { status: 'available', files: measured.accounting.files, bytes: measured.accounting.bytes }
    });
    expect(metrics.fingerprintInspections.files).toBe(
      metrics.inspections.preliminaryFingerprint.files + metrics.inspections.combinedFingerprint.files);
    expect(metrics.fingerprintInspections.bytes).toBe(
      metrics.inspections.preliminaryFingerprint.bytes + metrics.inspections.combinedFingerprint.bytes);
    expect(JSON.stringify(metrics)).not.toContain(root);
    expect(fs.readdirSync(root).sort()).toEqual(before);

    const primary = new Error('primary discovery failure');
    let observed;
    try { captureToolset({ ...options, root, discover: () => { throw primary; }, metricsClock: () => { throw new Error('private clock detail'); } }); }
    catch (error) { observed = error; }
    expect(observed).toBe(primary);
  });
  it.each(['venv/lib/module.py', 'launchers/node', 'dependencies/node_modules/pkg/index.js'])('invalidates %s by content, not timestamps', file => {
    const first = resolveGateToolset(options);
    write(path.join(root, file), 'changed runtime');
    expect(resolveGateToolset(options).toolchainDigest).not.toBe(first.toolchainDigest);
  });
  it.each(['fonts/example.ttf', 'lib/libc.so'])('invalidates admitted cross-root %s', file => {
    const first = resolveGateToolset(options);
    write(path.join(runtime, file), 'changed native/font bytes');
    expect(resolveGateToolset(options).toolchainDigest).not.toBe(first.toolchainDigest);
  });
  it('rejects missing ready evidence without installation or discovery', () => {
    fs.unlinkSync(path.join(root, 'ready.json'));
    const discover = jest.fn();
    expect(() => resolveGateToolset({ ...options, discover })).toThrow();
    expect(discover).not.toHaveBeenCalled();
  });
  it('binds declared private binary bytes to prepared status before discovery', () => {
    const bytes = Buffer.alloc(64); bytes.set([127, 69, 76, 70, 2, 1, 1]);
    bytes.writeUInt16LE(2, 16); bytes.writeUInt16LE(62, 18);
    const file = path.join(root, 'tools/shellcheck');
    fs.mkdirSync(path.dirname(file), { mode: 0o700 }); fs.writeFileSync(file, bytes, { mode: 0o700 });
    const tools = { shellcheck: { sha256: crypto.createHash('sha256').update(bytes).digest('hex'), size: bytes.length } };
    fs.writeFileSync(path.join(root, 'tools.json'), JSON.stringify(tools), { mode: 0o600 });
    const statusFile = path.join(root, 'ready.json');
    const status = JSON.parse(fs.readFileSync(statusFile));
    expect(() => resolveGateToolset(options)).toThrow(/prepared status/);
    fs.writeFileSync(statusFile, JSON.stringify({ ...status, tools }));
    expect(resolveGateToolset(options).toolchainDigest).toMatch(/^[a-f0-9]{64}$/);
    bytes[63] = 1; fs.writeFileSync(file, bytes);
    expect(() => resolveGateToolset(options)).toThrow(/content changed/);
  });
  it('never accepts a symlinked or public toolset root', () => {
    const link = path.join(dir, 'alias'); fs.symlinkSync(root, link);
    expect(() => resolveGateToolset({ ...options, toolRoot: link })).toThrow(/non-symlink/);
    fs.chmodSync(root, 0o755);
    expect(() => resolveGateToolset(options)).toThrow(/0700/);
  });
  it('rejects an unadmitted cross-root module link', () => {
    write(path.join(dir, 'unadmitted/module.so'), 'outside');
    fs.unlinkSync(path.join(root, 'venv/lib/native.so'));
    fs.symlinkSync(path.join(dir, 'unadmitted/module.so'), path.join(root, 'venv/lib/native.so'));
    expect(() => resolveGateToolset(options)).toThrow(/ROOT_ESCAPE/);
  });
  it('rejects changed manifests and concurrent preparation before discovery', () => {
    write(path.join(cwd, 'package-lock.json'), 'new lock');
    expect(() => resolveGateToolset(options)).toThrow(/manifests changed/);
    fs.mkdirSync(path.join(root, 'prepare.lock'));
    expect(() => resolveGateToolset(options)).toThrow(/preparation/);
  });
  it.each([false, true])('diagnoses writable lockfile with snapshot %s', snapshot => {
    const file = path.join(cwd, 'package-lock.json'), ready = path.join(root, 'ready.json');
    fs.chmodSync(file, 0o644);
    const status = JSON.parse(fs.readFileSync(ready));
    status.sourceDigest = fingerprintInputs({ inputs: sourceInputs(cwd), allowedRoots: [cwd] }).digest;
    if (snapshot) status.sourceManifests = { 'package-lock.json': {
      mode: 0o644, sha256: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') } };
    fs.writeFileSync(ready, JSON.stringify(status));
    fs.chmodSync(file, 0o664);
    expect(() => resolveGateToolset(options)).toThrow(/manifests changed.*package-lock\.json.*0664 vs 0644.*umask 002.*prepare explicitly/);
  });
  it('diagnoses manifest content drift against the legacy dependency copy', () => {
    write(path.join(root, 'dependencies/package.json'), fs.readFileSync(path.join(cwd, 'package.json')));
    write(path.join(cwd, 'package.json'), 'changed');
    expect(() => resolveGateToolset(options)).toThrow(/package\.json.*content changed/);
  });
  it('validates musl pin files and binds their bytes to toolchain capture', () => {
    const file = path.join(cwd, MUSL_PINS_REL);
    write(file, fs.readFileSync(path.resolve(__dirname, '..', MUSL_PINS_REL)));
    fs.chmodSync(file, 0o644);
    const original = fs.readFileSync(file, 'utf8'), valid = JSON.parse(original);
    expect(loadMuslPins({ cwd }).payloads).toHaveLength(8);
    const before = resolveGateToolset(options).toolchainDigest;
    fs.writeFileSync(file, `${original} `);
    expect(resolveGateToolset(options).toolchainDigest).not.toBe(before);
    for (const mutate of [
      data => { data.extra = 1; },
      data => { data.payloads[0].extra = 1; },
      data => { data.payloads[0].selector = '../escape'; },
      data => { data.payloads[0].selectorHash = 'bad'; },
      data => { data.payloads.push(data.payloads[0]); }
    ]) {
      const data = JSON.parse(JSON.stringify(valid)); mutate(data);
      fs.writeFileSync(file, JSON.stringify(data));
      expect(() => parseMuslPinsFile(file)).toThrow();
    }
    fs.writeFileSync(file, original); fs.chmodSync(file, 0o664);
    expect(() => loadMuslPins({ cwd })).toThrow(/Unsafe/);
    fs.unlinkSync(file); fs.symlinkSync(path.resolve(__dirname, '..', MUSL_PINS_REL), file);
    expect(() => loadMuslPins({ cwd })).toThrow(/Unsafe/);
    fs.unlinkSync(file);
    write(path.join(cwd, 'scripts/local-ci/toolset-native.js'), '');
    expect(() => loadMuslPins({ cwd })).toThrow();
  });
  it('fails for missing required runtime tools and unsupported platform', () => {
    expect(() => resolveGateToolset({ ...options, discover: () => { throw new Error('Required system tool unavailable'); } })).toThrow(/tool unavailable/);
    expect(() => resolveGateToolset({ ...options, platform: 'darwin' })).toThrow(/Unsupported/);
  });
  it('does not inspect unrelated Firefox locks or origin dependencies', () => {
    const first = resolveGateToolset(options);
    write(path.join(root, 'browsers/firefox-999/lock'), 'not admitted');
    write(path.join(cwd, 'node_modules/invalid/package.json'), '{');
    expect(resolveGateToolset(options).toolchainDigest).toBe(first.toolchainDigest);
  });
  it('builds a controlled environment without inherited execution overrides', () => {
    const env = controlledEnvironment({ root });
    expect(env.PATH.split(':')).toEqual([path.join(root, 'launchers'), path.join(root, 'node/bin'), path.join(root, 'venv/bin'), '/usr/bin', '/bin']);
    expect(env).not.toHaveProperty('NODE_OPTIONS');
    expect(env).not.toHaveProperty('PYTHONPATH');
    expect(env.PLAYWRIGHT_BROWSERS_PATH).toBe(path.join(root, 'browsers'));
    expect(env.HOME).not.toBe(os.homedir());
  });
  it('selects only pinned Chromium/headless/FFmpeg and rejects a wrong revision', () => {
    const browsers = ['chromium', 'chromium-headless-shell', 'ffmpeg', 'firefox'].map(name => ({ name, revision: '123' }));
    write(path.join(root, 'dependencies/node_modules/playwright-core/browsers.json'), JSON.stringify({ browsers }));
    for (const { name } of browsers.slice(0, 3)) write(path.join(root, 'browsers', `${name.replace(/-/g, '_')}-123/INSTALLATION_COMPLETE`));
    const executables = ['chromium-123/chrome-linux64/chrome', 'chromium_headless_shell-123/chrome-headless-shell-linux64/chrome-headless-shell', 'ffmpeg-123/ffmpeg-linux'];
    for (const file of executables) { write(path.join(root, 'browsers', file)); fs.chmodSync(path.join(root, 'browsers', file), 0o700); }
    const run = (_, args) => args.includes('--dry-run') ? browsers.slice(0, 3).map(browser =>
      `  Install location: ${root}/browsers/${browser.name.replace(/-/g, '_')}-123`).join('\n') : path.join(root, 'browsers', executables[0]);
    expect(browserInputs(root, fs, { run }).map(input => input.id)).toEqual(['browser-chromium', 'browser-chromium-headless-shell', 'browser-ffmpeg']);
    fs.renameSync(path.join(root, 'browsers/chromium-123'), path.join(root, 'browsers/chromium-124'));
    expect(() => browserInputs(root, fs, { run })).toThrow();
  });
  it('characterizes current installed Playwright public API and dry-run without network or launch', () => {
    // Inspect the browser installation supplied by the declared Playwright test dependency.
    const packageRoot = path.resolve(path.dirname(require.resolve('@playwright/test/package.json')), '../../playwright-core');
    const definition = JSON.parse(fs.readFileSync(path.join(packageRoot, 'browsers.json')));
    fs.mkdirSync(path.join(root, 'browsers'));
    const env = controlledEnvironment({ root });
    const plan = execFileSync(process.execPath, [path.join(packageRoot, 'cli.js'), 'install', '--dry-run', 'chromium'], { env, encoding: 'utf8' });
    const locations = [...plan.matchAll(/^\s*Install location:\s+(.+)$/gm)].map(match => match[1].trim());
    expect(locations).toHaveLength(3);
    const chromium = execFileSync(process.execPath, ['-e', 'process.stdout.write(require(process.argv[1]).chromium.executablePath())', packageRoot], { env, encoding: 'utf8' });
    for (const location of locations) {
      expect(path.dirname(location)).toBe(path.join(root, 'browsers'));
      write(path.join(location, 'INSTALLATION_COMPLETE'));
      const file = path.basename(location).startsWith('chromium_headless_shell-') ? path.join(location, 'chrome-headless-shell-linux64/chrome-headless-shell')
        : path.basename(location).startsWith('ffmpeg-') ? path.join(location, 'ffmpeg-linux') : chromium;
      write(file); fs.chmodSync(file, 0o700);
    }
    const inputs = browserInputs(root, fs, { node: process.execPath, packageRoot });
    expect(inputs).toHaveLength(3);
    expect(definition.browsers.some(browser => browser.name === 'chromium')).toBe(true);
    write(path.join(root, 'browsers/firefox-999/lock'), 'unrelated');
    expect(browserInputs(root, fs, { node: process.execPath, packageRoot })).toEqual(inputs);
    fs.unlinkSync(chromium); fs.symlinkSync('/usr/bin/true', chromium);
    expect(() => browserInputs(root, fs, { node: process.execPath, packageRoot })).toThrow(/escapes/);
  });
  it('requires a private venv and includes stdlib plus interpreter and metadata', () => {
    const prefix = path.join(root, 'venv');
    const run = jest.fn((_, args) => args.some(arg => arg.includes('PathFinder')) ? 'true' : JSON.stringify(args.includes('-S')
      ? { version: '3.12', paths: ['/usr/lib/python3.12'] }
      : { prefix, base: '/usr', stdlib: '/usr/lib/python3.12', platstdlib: prefix,
        purelib: path.join(prefix, 'lib/python3.12/site-packages'), platlib: path.join(prefix, 'lib/python3.12/site-packages'), paths: ['/usr/lib/python3.12'] }));
    const inputs = pythonInputs(root, { run, env: {} });
    expect(inputs).toContainEqual({ id: 'python-stdlib-1', kind: 'tree', path: '/usr/lib/python3.12', exclusions: ['site-packages', 'dist-packages'] });
    write(path.join(root, 'venv/pyvenv.cfg'), 'include-system-site-packages = true\n');
    expect(() => pythonInputs(root, { run, env: {} })).toThrow(/exclude system/);
  });
  it('rejects an unexpected effective sys.path despite a clean no-site probe', () => {
    const prefix = path.join(root, 'venv');
    const run = (_, args) => args.some(arg => arg.includes('PathFinder')) ? 'true' : JSON.stringify(args.includes('-S') ? { version: '3.12', paths: ['/usr/lib/python3.12'] }
      : { prefix, base: '/usr', purelib: path.join(prefix, 'lib/python3.12/site-packages'),
        platlib: path.join(prefix, 'lib/python3.12/site-packages'), paths: ['/usr/lib/python3.12', '/tmp/external'] });
    expect(() => pythonInputs(root, { run, env: {} })).toThrow(/effective sys.path/);
  });
  it('parses ELF closure without ldd or execution of candidate binaries', () => {
    const elf = runtimeElf();
    write(path.join(runtime, 'program'), elf); write(path.join(runtime, 'lib/dependency.so'), elf);
    const run = jest.fn((command, args) => command.endsWith('ldconfig') ? '' : args[2].endsWith('program')
      ? '(RUNPATH) Library runpath: [$ORIGIN/lib]\n(NEEDED) Shared library: [dependency.so]' : '');
    const result = nativeClosure({ seeds: [path.join(runtime, 'program')], allowedRoots: [runtime], run, env: {} });
    expect(result).toHaveLength(2);
    expect(run.mock.calls.every(([command]) => ['/usr/sbin/ldconfig', '/usr/bin/readelf'].includes(command))).toBe(true);
    expect(nativeSeeds([{ kind: 'tree', path: runtime }])).toHaveLength(2);
    expect(() => parseDynamic('(AUDIT) entry')).toThrow(/injection/);
  });
  it.each(['needed', 'interpreter'])('validates every %s edge outside seed trees before readelf', edge => {
    const entry = path.join(runtime, 'A');
    const external = path.join(dir, 'admitted-library-root/B.so');
    write(entry, runtimeElf());
    const run = jest.fn((command, args) => {
      if (command.endsWith('ldconfig')) return ` B.so (libc6,x86-64) => ${external}`;
      if (args[2] !== entry) return '';
      return edge === 'needed' ? '(NEEDED) Shared library: [B.so]' : `[Requesting program interpreter: ${external}]`;
    });
    const options = { seeds: [entry], allowedRoots: [runtime, path.dirname(external)], run, env: {} };
    for (const mutate of [
      bytes => bytes.writeUInt16LE(183, 18),
      bytes => { bytes[4] = 1; },
      bytes => { bytes[5] = 2; },
      bytes => bytes.writeUInt16LE(1, 16),
      bytes => { bytes[0] = 0; }
    ]) {
      const bytes = runtimeElf(); mutate(bytes); write(external, bytes); run.mockClear();
      expect(() => nativeClosure(options)).toThrow(/Unsupported.*ELF/);
      expect(run.mock.calls.some(([command, args]) => command.endsWith('readelf') && args[2] === external)).toBe(false);
    }
    for (const type of [2, 3]) {
      const bytes = runtimeElf(); bytes.writeUInt16LE(type, 16); write(external, bytes);
      expect(nativeClosure(options).some(input => input.path === external)).toBe(true);
    }
    const foreign = runtimeElf(); foreign.writeUInt16LE(183, 18); write(external, foreign);
    expect(() => nativeClosure({ ...options, payloads: [{ path: external }] })).toThrow('NATIVE_REQUIRED_PAYLOAD_CONFLICT');
  });
  it('inherits ancestor RPATH A->B->C instead of fingerprinting a cached wrong C', () => {
    const elf = runtimeElf();
    for (const name of ['A', 'private/B.so', 'private/C.so', 'cached/C.so']) write(path.join(runtime, name), elf);
    const run = jest.fn((command, args) => {
      if (command.endsWith('ldconfig')) return ` C.so (libc6,x86-64) => ${runtime}/cached/C.so`;
      if (args[2].endsWith('/A')) return '(RPATH) Library rpath: [$ORIGIN/private]\n(NEEDED) Shared library: [B.so]';
      if (args[2].endsWith('/B.so')) return '(NEEDED) Shared library: [C.so]';
      return '';
    });
    const closure = nativeClosure({ seeds: [path.join(runtime, 'A')], allowedRoots: [runtime], run, env: {} });
    expect(closure.some(input => input.path === path.join(runtime, 'private/C.so'))).toBe(true);
    expect(run.mock.calls.some(([, args]) => args.includes(path.join(runtime, 'cached/C.so')))).toBe(false);
  });
  it.each(['valid', 'missing', 'escape', 'orphan'])('requires real entry context for wheel bundle: %s', variant => {
    const base = path.join(runtime, 'site-packages'), entry = path.join(base, 'PIL/_imaging.so');
    const bundle = path.join(base, 'pillow.libs'), b = path.join(bundle, 'B.so'), c = path.join(bundle, 'C.so');
    const elf = runtimeElf();
    for (const file of [entry, b, c]) write(file, elf);
    if (variant === 'missing') fs.unlinkSync(c);
    if (variant === 'escape') {
      const outside = path.join(dir, 'outside.so'); write(outside, elf);
      fs.unlinkSync(c); fs.symlinkSync(outside, c);
    }
    if (variant === 'orphan') write(path.join(bundle, 'orphan.so'), elf);
    const run = (command, args) => command.endsWith('ldconfig') ? '' : args[2] === entry
      ? '(RPATH) Library rpath: [$ORIGIN/../pillow.libs]\n(NEEDED) Shared library: [B.so]'
      : args[2] === b ? '(NEEDED) Shared library: [C.so]' : '';
    const check = () => nativeClosure({ seeds: nativeSeeds([{ kind: 'tree', path: runtime }]), allowedRoots: [runtime], run, env: {} });
    if (variant === 'valid') expect(check().map(input => input.path)).toEqual(expect.arrayContaining([entry, b, c]));
    else expect(check).toThrow(/Unresolved|outside profile|no verified loader context/);
  });
  it('keeps RUNPATH distinct and ignores RPATH when both tags exist', () => {
    const elf = runtimeElf();
    for (const name of ['A', 'legacy/B.so', 'direct/B.so']) write(path.join(runtime, name), elf);
    const run = (command, args) => command.endsWith('ldconfig') ? '' : args[2].endsWith('/A')
      ? '(RPATH) Library rpath: [$ORIGIN/legacy]\n(RUNPATH) Library runpath: [$ORIGIN/direct]\n(NEEDED) Shared library: [B.so]' : '';
    const closure = nativeClosure({ seeds: [path.join(runtime, 'A')], allowedRoots: [runtime], run, env: {} });
    expect(closure.some(input => input.path === path.join(runtime, 'direct/B.so'))).toBe(true);
    expect(closure.some(input => input.path === path.join(runtime, 'legacy/B.so'))).toBe(false);
  });

  describe('actual isolated interpreter startup fixtures (no package installation)', () => {
    let site, env;
    beforeEach(() => {
      const info = JSON.parse(execFileSync('/usr/bin/python3', ['-I', '-S', '-c',
        'import json,sys; print(json.dumps(dict(executable=sys.executable,version="%d.%d" % sys.version_info[:2])))'], { encoding: 'utf8' }));
      write(path.join(root, 'venv/pyvenv.cfg'), `home = ${path.dirname(fs.realpathSync(info.executable))}\ninclude-system-site-packages = false\n`);
      fs.mkdirSync(path.join(root, 'venv/bin'), { recursive: true });
      fs.symlinkSync(info.executable, path.join(root, 'venv/bin/python'));
      site = path.join(root, `venv/lib/python${info.version}/site-packages`);
      fs.mkdirSync(site, { recursive: true });
      env = controlledEnvironment({ root });
    });
    it('inspects actual interpreter startup and refuses host distro hooks instead of silently trusting them', () => {
      const executable = path.join(root, 'venv/bin/python');
      const paths = JSON.parse(execFileSync(executable, ['-I', '-S', '-c', 'import json,sys; print(json.dumps(sys.path))'], { env, encoding: 'utf8' }));
      const hook = paths.some(directory => fs.existsSync(directory) && fs.statSync(directory).isDirectory() &&
        fs.readdirSync(directory).some(name => /^(?:sitecustomize|usercustomize)(?:\.|$)/.test(name)));
      expect(typeof hook).toBe('boolean');
      expect(pythonInputs(root, { env }).some(input => input.id === 'python-venv')).toBe(true);
    });
    it('rejects external .pth paths before and after external module changes', () => {
      write(path.join(dir, 'external/module.py'), 'VALUE = 1\n');
      write(path.join(site, 'external.pth'), `${path.join(dir, 'external')}\n`);
      expect(() => pythonInputs(root, { env })).toThrow(/undeclared Python .pth path/);
      write(path.join(dir, 'external/module.py'), 'VALUE = 2\n');
      expect(() => pythonInputs(root, { env })).toThrow(/undeclared Python .pth path/);
    });
    it('accepts and deduplicates the actual private lib64 -> lib site alias', () => {
      fs.symlinkSync('lib', path.join(root, 'venv/lib64'));
      const calls = [];
      const run = (command, args, opts) => {
        calls.push(args);
        return execFileSync(command, args, { ...opts, encoding: 'utf8' });
      };
      const inputs = pythonInputs(root, { env, run });
      expect(inputs.filter(input => input.id === 'python-venv')).toHaveLength(1);
      const absence = calls.find(args => args.some(arg => arg.includes('apport_python_hook')));
      const roots = JSON.parse(absence.at(-1));
      expect(roots.filter(file => file.endsWith('/site-packages'))).toEqual([site]);
      fs.writeFileSync(path.join(root, 'venv/lib64', path.relative(path.join(root, 'venv/lib'), site), 'sitecustomize.py'), 'raise RuntimeError("shadow")\n');
      expect(() => pythonInputs(root, { env })).toThrow(/startup\/import hook/);
    });
    it('read-only resolver Python inspection never creates probe scratch or bytecode', () => {
      const before = fs.readdirSync(root);
      const calls = [];
      const run = (command, args, opts) => {
        calls.push(args);
        return execFileSync(command, args, { ...opts, encoding: 'utf8' });
      };
      expect(pythonInputs(root, { env, run, readOnly: true }).some(input => input.id === 'python-venv')).toBe(true);
      expect(calls.every(args => args.includes('-B'))).toBe(true);
      expect(fs.readdirSync(root)).toEqual(before);
    });
    it.each(['import sys; sys.path.append("/tmp/external")', 'import\tos'])('rejects executable .pth without running it: %s', hook => {
      const marker = path.join(dir, 'executed');
      write(path.join(site, 'startup.pth'), `${hook}; open(${JSON.stringify(marker)}, "w").write("executed")\n`);
      expect(() => pythonInputs(root, { env })).toThrow(/Executable Python .pth/);
      expect(fs.existsSync(marker)).toBe(false);
    });
    it('rejects sitecustomize before it can execute', () => {
      const marker = path.join(dir, 'executed');
      write(path.join(site, 'sitecustomize.py'), `open(${JSON.stringify(marker)}, "w").write("executed")\n`);
      expect(() => pythonInputs(root, { env })).toThrow(/startup\/import hook/);
      expect(fs.existsSync(marker)).toBe(false);
    });
  });
});
