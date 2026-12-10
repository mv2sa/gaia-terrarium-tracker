'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, spawnSync } = require('child_process');
const { receiptStore } = require('../scripts/local-ci/gate-receipt');
const { retireToolset } = require('../scripts/local-ci/toolset-prepare');
const { prepareToolset, verifyDistribution, provision, copyExplicitTool, prepareExplicitTools, parsePrepareArgs, pythonLauncher } = require('../scripts/local-ci/toolset-prepare');
const { MANIFESTS, NODE_VERSION, preparedTools } = require('../scripts/local-ci/toolset-profile');
const { retire, heldThenRetire } = require('./helpers/local-ci-ae05-lifecycle');

describe('explicit private toolset preparation', () => {
  let dir, cwd, root, options;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ex02-prepare-'));
    cwd = path.join(dir, 'checkout'); root = path.join(dir, 'toolset'); fs.mkdirSync(cwd);
    for (const file of MANIFESTS) {
      fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true }); fs.writeFileSync(path.join(cwd, file), '{}\n');
    }
    options = { cwd, toolRoot: root, nodeDistribution: path.join(dir, 'node.tar.xz'), lookup: name => `/usr/bin/${name}`,
      verify: jest.fn(async (_, { stagingDir }) => {
        const verifiedPath = path.join(stagingDir, `node-v${NODE_VERSION}-linux-x64.tar.xz`);
        fs.writeFileSync(verifiedPath, 'accepted', { mode: 0o600 });
        return { sha256: 'verified-fixture', verifiedPath };
      }), install: jest.fn(), validate: jest.fn() };
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  it('refuses readiness if repeated captures drift, without publishing or repairing', async () => {
    options.validate.mockResolvedValueOnce({ toolchainDigest: 'first', dependencyDigest: 'same' })
      .mockResolvedValueOnce({ toolchainDigest: 'second', dependencyDigest: 'same' });
    await expect(prepareToolset(options)).rejects.toThrow('changed before readiness');
    expect(fs.existsSync(path.join(root, 'ready.json'))).toBe(false);
    expect(options.validate).toHaveBeenCalledTimes(2);
  });
  it('offers truthful setup help without preparing anything', () => {
    expect(parsePrepareArgs(['--help'])).toEqual({ help: true });
    const result = execFileSync(process.execPath, [path.resolve(__dirname, '../scripts/local-ci/toolset-prepare.js'), '--help'], { cwd, encoding: 'utf8' });
    expect(result).toContain('downloads pinned tools');
    expect(result).not.toContain('Prepared private toolset');
    expect(fs.existsSync(root)).toBe(false);
  });
  it('real CLI retires changed-manifest ready tools and permits ordinary preparation again', async () => {
    execFileSync('/usr/bin/git', ['init', '-q', cwd]);
    root = path.join(cwd, '.git/ex02-toolset'); options.toolRoot = undefined;
    await prepareToolset(options);
    fs.writeFileSync(path.join(cwd, 'package-lock.json'), '{"changed":true}\n');
    const store = receiptStore(cwd); store.publish({ fixture: true });
    const result = retire(dir); expect(result.status).toBe(0);
    const output = result.stdout;
    const retired = output.trim().split(' ').at(-1);
    expect(retired).toMatch(/^ex02-toolset-retired-/);
    expect(fs.existsSync(path.join(cwd, '.git', retired, 'ready.json'))).toBe(true);
    expect(fs.existsSync(root)).toBe(false); expect(store.read()).toBeNull();
    await prepareToolset(options);
    expect(JSON.parse(fs.readFileSync(path.join(root, 'ready.json'))).sourceDigest).toMatch(/^[a-f0-9]{64}$/);
  });
  it.each(['gate', 'unknown-gate', 'preparation'])('retirement refuses %s lock without removing artifacts', async kind => {
    execFileSync('/usr/bin/git', ['init', '-q', cwd]);
    root = path.join(cwd, '.git/ex02-toolset'); options.toolRoot = undefined;
    await prepareToolset(options);
    const store = receiptStore(cwd); store.publish({ fixture: true });
    let release;
    if (kind === 'gate') release = store.lock();
    else fs.mkdirSync(kind === 'preparation' ? path.join(root, 'prepare.lock') : path.join(cwd, '.git/ex02-full-gate/lock'));
    try {
      const result = retire(dir);
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(kind === 'preparation' ? /EEXIST/ : /Existing full-gate lock blocks toolset lifecycle/);
      expect(fs.existsSync(path.join(root, 'ready.json'))).toBe(true); expect(store.read()).toEqual({ fixture: true });
      expect(fs.existsSync(path.join(root, 'prepare.lock'))).toBe(kind === 'preparation');
    } finally { release?.(); }
  });
  it('CLI preserves unlocked incomplete tools and rejects arbitrary retirement roots', () => {
    execFileSync('/usr/bin/git', ['init', '-q', cwd]);
    root = path.join(cwd, '.git/ex02-toolset'); fs.mkdirSync(root, { mode: 0o700 }); fs.writeFileSync(path.join(root, 'diagnostic.txt'), 'keep');
    const result = retire(dir); expect(result.status).toBe(0);
    const output = result.stdout;
    expect(fs.readFileSync(path.join(cwd, '.git', output.trim().split(' ').at(-1), 'diagnostic.txt'), 'utf8')).toBe('keep');
    expect(() => parsePrepareArgs(['--retire', '--tool-root', '/arbitrary'])).toThrow();
  });
  it('real CLI retires without disturbing a held private stock master lease', async () => {
    execFileSync('/usr/bin/git', ['init', '-q', cwd]);
    root = path.join(cwd, '.git/ex02-toolset'); options.toolRoot = undefined;
    await prepareToolset(options);
    const store = receiptStore(cwd); store.publish({ fixture: true });
    const result = heldThenRetire(dir);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    const evidence = JSON.parse(result.stdout);
    expect(evidence.owner.pid).toBe(evidence.pid);
    expect(evidence.owner.startTicks).toMatch(/^\d+$/);
    expect(evidence.ownerAfter).toEqual(evidence.owner);
    expect(evidence.allowed.status).toBe(0);
    const retired = evidence.allowed.stdout.trim().split(' ').at(-1);
    expect(fs.existsSync(path.join(cwd, '.git', retired, 'ready.json'))).toBe(true);
    expect(fs.existsSync(root)).toBe(false);
    expect(store.read()).toBeNull();
  });
  it('holds the shared gate exclusion through rename and fails safely if rename fails', async () => {
    execFileSync('/usr/bin/git', ['init', '-q', cwd]);
    root = path.join(cwd, '.git/ex02-toolset'); options.toolRoot = undefined; await prepareToolset(options);
    const store = receiptStore(cwd); store.publish({ fixture: true });
    const rename = jest.spyOn(fs, 'renameSync').mockImplementation(() => {
      expect(() => store.lock()).toThrow(/Lifecycle full-gate lock blocks recovery/);
      throw new Error('fixture rename failure');
    });
    try { expect(() => retireToolset({ cwd })).toThrow('fixture rename failure'); }
    finally { rename.mockRestore(); }
    expect(fs.existsSync(path.join(root, 'ready.json'))).toBe(true);
    expect(store.read()).toBeNull();
    const release = store.lock(); release();
  });
  it.each(['symlink', 'mode', 'manifest'])('retirement rejects unsafe %s without removing tools', async variant => {
    execFileSync('/usr/bin/git', ['init', '-q', cwd]);
    root = path.join(cwd, '.git/ex02-toolset'); options.toolRoot = undefined; await prepareToolset(options);
    if (variant === 'mode') fs.chmodSync(root, 0o755);
    if (variant === 'manifest') fs.writeFileSync(path.join(root, 'ready.json'), '{broken');
    if (variant === 'symlink') { fs.renameSync(root, root + '-original'); fs.symlinkSync(root + '-original', root); }
    expect(() => retireToolset({ cwd })).toThrow();
    expect(fs.existsSync(root)).toBe(true);
  });
  it('real generated launcher admits only bound private candidate imports after isolated startup, including deliberate sys.executable children', () => {
    const parent = path.join(dir, 'snapshot'); fs.mkdirSync(parent, { mode: 0o700 });
    const snapshot = path.join(parent, 'checkout'); fs.mkdirSync(snapshot, { mode: 0o700 });
    execFileSync('/usr/bin/git', ['init', '-q', '--template='], { cwd: snapshot });
    fs.mkdirSync(path.join(snapshot, 'vision')); fs.writeFileSync(path.join(snapshot, 'vision/__init__.py'), 'VALUE = "candidate"\n');
    fs.writeFileSync(path.join(snapshot, 'vision/__main__.py'), 'from vision import VALUE; print(VALUE)\n');
    fs.mkdirSync(path.join(snapshot, 'sensors')); fs.writeFileSync(path.join(snapshot, 'sensors/sensor_fixture.py'), 'VALUE = "sensor"\n');
    fs.writeFileSync(path.join(cwd, 'origin_only.py'), 'VALUE = "must not import"\n');
    const sentinel = path.join(dir, 'startup-ran');
    for (const folder of [cwd, snapshot]) fs.writeFileSync(path.join(folder, 'sitecustomize.py'), `open(${JSON.stringify(sentinel)}, 'w').write('bad')\n`);
    const binding = path.join(parent, 'python-source.json');
    fs.writeFileSync(binding, JSON.stringify({ version: 1, root: snapshot, origin: cwd, tree: 'a'.repeat(40) }), { mode: 0o600 });
    // Only a no-pip fixture venv, no installation/network or real toolset preparation.
    const venv = path.join(dir, 'fixture-venv');
    execFileSync('/usr/bin/python3', ['-I', '-S', '-m', 'venv', '--without-pip', '--copies', venv]);
    const python = path.join(venv, 'bin/python'), launcher = path.join(dir, 'python3');
    fs.writeFileSync(launcher, pythonLauncher(python, 'python3'), { mode: 0o700 });
    const env = { PATH: '/usr/bin:/bin', HOME: cwd, TMPDIR: dir, EX02_PYTHON_SNAPSHOT: binding,
      PYTHONPATH: cwd, PYTHONSTARTUP: path.join(cwd, 'sitecustomize.py'), COVERAGE_PROCESS_CONFIG: 'generated-fixture' };
    const code = `import os,sys,json,subprocess,importlib.util,vision
assert sys.flags.isolated and sys.flags.no_user_site
assert 'PYTHONPATH' not in os.environ and 'PYTHONSTARTUP' not in os.environ
assert importlib.util.find_spec('origin_only') is None
assert os.environ['COVERAGE_PROCESS_CONFIG']=='generated-fixture'
assert sys.executable==${JSON.stringify(python)}
child='import sys; sys.path.insert(0,sys.argv[1]); import vision; print(vision.VALUE)'
result=subprocess.check_output([sys.executable,'-I','-B','-X','pycache_prefix='+sys.pycache_prefix,'-c',child,os.getcwd()],text=True)
assert result.strip()=='candidate'
sensor=subprocess.check_output([sys.executable,'-c','import sensor_fixture; print(sensor_fixture.VALUE)'],cwd=os.path.join(os.getcwd(),'sensors'),text=True)
assert sensor.strip()=='sensor'
print(json.dumps([vision.VALUE,sys.pycache_prefix]))`;
    const result = JSON.parse(execFileSync(launcher, ['-B', '-c', code], { cwd: snapshot, env, encoding: 'utf8' }));
    expect(result[0]).toBe('candidate'); expect(fs.existsSync(result[1])).toBe(false);
    expect(fs.existsSync(sentinel)).toBe(false);
    expect(execFileSync(launcher, ['-m', 'vision'], { cwd: snapshot, env, encoding: 'utf8' }).trim()).toBe('candidate');
    expect(spawnSync(launcher, ['-c', 'import origin_only'], { cwd: snapshot, env }).status).not.toBe(0);
    expect(spawnSync(launcher, ['-c', 'import vision'], { cwd, env }).status).not.toBe(0);
    expect(spawnSync(launcher, ['-c', 'import vision'], { cwd: snapshot, env: { ...env, EX02_PYTHON_SNAPSHOT: '/untrusted' } }).status).not.toBe(0);
    fs.chmodSync(binding, 0o666);
    expect(spawnSync(launcher, ['-c', 'import vision'], { cwd: snapshot, env }).status).not.toBe(0);
    expect(fs.existsSync(sentinel)).toBe(false);
  });
  function elf() {
    const bytes = Buffer.alloc(64); bytes.set([127, 69, 76, 70, 2, 1, 1]);
    bytes.writeUInt16LE(2, 16); bytes.writeUInt16LE(62, 18); return bytes;
  }
  it.each(['shellcheck', 'hadolint', 'docker'])('fails preflight before downloads when %s is unavailable', async missing => {
    options.lookup = name => {
      if (name === missing) throw Object.assign(new Error(`missing ${name}`), { code: 'TOOL_UNAVAILABLE' });
      return `/usr/bin/${name}`;
    };
    await expect(prepareToolset(options)).rejects.toThrow(`missing ${missing}`);
    expect(options.verify).not.toHaveBeenCalled();
    expect(options.install).not.toHaveBeenCalled();
  });
  it.each(['shellcheck', 'hadolint'])('admits explicit %s only when absent from the trusted system', async name => {
    const file = path.join(dir, name); fs.writeFileSync(file, elf(), { mode: 0o700 });
    options[name] = file;
    await expect(prepareToolset(options)).rejects.toThrow(`Explicit ${name} is permitted only`);
    expect(options.verify).not.toHaveBeenCalled();
    options.lookup = tool => {
      if (tool === name) throw Object.assign(new Error('missing'), { code: 'TOOL_UNAVAILABLE' });
      return `/usr/bin/${tool}`;
    };
    await expect(prepareToolset(options)).resolves.toHaveProperty('toolRoot', root);
    expect(options.verify).toHaveBeenCalledTimes(1);
  });
  it('copies explicit tools once, fingerprints the private bytes and never retains origin paths', () => {
    fs.mkdirSync(root, { mode: 0o700 }); const source = path.join(dir, 'shellcheck');
    fs.writeFileSync(source, elf(), { mode: 0o700 });
    const lookup = () => { throw Object.assign(new Error('missing'), { code: 'TOOL_UNAVAILABLE' }); };
    const declarations = prepareExplicitTools(root, { shellcheck: source }, { lookup });
    const copied = path.join(root, 'tools/shellcheck');
    expect(fs.statSync(copied).mode & 0o777).toBe(0o700);
    fs.unlinkSync(source); fs.writeFileSync(source, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    expect(fs.readFileSync(copied)).toEqual(elf());
    expect(preparedTools(root)).toEqual(declarations);
    expect(fs.readFileSync(path.join(root, 'tools.json'), 'utf8')).not.toContain(source);
    fs.appendFileSync(copied, 'modified'); expect(() => preparedTools(root)).toThrow(/size changed/);
  });
  it.each(['symlink', 'script', 'nonexec', 'writable', 'wrong-machine', 'replacement'])('rejects explicit tool %s without leaving a copied executable', variant => {
    const file = path.join(dir, 'tool'), destination = path.join(dir, 'copied');
    fs.writeFileSync(file, elf(), { mode: 0o700 });
    if (variant === 'symlink') { fs.renameSync(file, `${file}.real`); fs.symlinkSync(`${file}.real`, file); }
    if (variant === 'script') fs.writeFileSync(file, '#!/bin/sh\nexit 0\n');
    if (variant === 'nonexec') fs.chmodSync(file, 0o600);
    if (variant === 'writable') fs.chmodSync(file, 0o722);
    if (variant === 'wrong-machine') { const bytes = elf(); bytes.writeUInt16LE(183, 18); fs.writeFileSync(file, bytes); }
    const io = Object.create(fs); let replaced = false;
    io.readSync = (...args) => {
      const count = fs.readSync(...args);
      if (variant === 'replacement' && !replaced) { replaced = true; fs.renameSync(file, `${file}.old`); fs.writeFileSync(file, elf(), { mode: 0o700 }); }
      return count;
    };
    expect(() => copyExplicitTool(file, destination, io)).toThrow();
    expect(fs.existsSync(destination)).toBe(false);
  });
  it('does not override an existing or untrusted system tool, nor infer user PATH', () => {
    fs.mkdirSync(root, { mode: 0o700 });
    expect(() => prepareExplicitTools(root, { shellcheck: '/unused' }, { lookup: () => '/usr/bin/shellcheck' })).toThrow(/only when/);
    expect(() => prepareExplicitTools(root, { shellcheck: '/unused' }, { lookup: () => { throw new Error('Untrusted system tool'); } })).toThrow(/Untrusted/);
    expect(preparedTools(root)).toEqual({});
  });
  it('accepts only named unique CLI tool flags with absolute inputs', () => {
    expect(parsePrepareArgs(['--node-distribution', '/archive', '--shellcheck', '/tool', '--hadolint', '/lint']))
      .toEqual({ nodeDistribution: '/archive', shellcheck: '/tool', hadolint: '/lint' });
    expect(() => parsePrepareArgs(['--node-distribution', '/archive', '--shellcheck', 'relative'])).toThrow();
    expect(() => parsePrepareArgs(['--node-distribution', '/archive', '--tool', '/tool'])).toThrow();
    expect(() => parsePrepareArgs(['--node-distribution', '/archive', '--shellcheck', '/a', '--shellcheck', '/b'])).toThrow();
  });
  it('publishes ready atomically only after successful provisioning and validation', async () => {
    options.install.mockImplementation(({ root }) => {
      expect(fs.existsSync(path.join(root, 'prepare.lock'))).toBe(true);
      expect(fs.existsSync(path.join(root, 'ready.json'))).toBe(false);
    });
    const result = await prepareToolset(options);
    expect(result.nodeVersion).toBe(NODE_VERSION);
    expect(JSON.parse(fs.readFileSync(path.join(root, 'ready.json'), 'utf8')).sourceDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(fs.statSync(root).mode & 0o777).toBe(0o700);
    expect(fs.existsSync(path.join(root, 'prepare.lock'))).toBe(false);
    expect(options.validate).toHaveBeenCalledTimes(2);
  });
  it.each(['verify', 'install', 'validate'])('does not publish ready when %s fails', async step => {
    options[step].mockRejectedValue(new Error('fixture failure'));
    await expect(prepareToolset(options)).rejects.toThrow('fixture failure');
    expect(fs.existsSync(path.join(root, 'ready.json'))).toBe(false);
  });
  it('refuses concurrent preparation and leaves the owner lock intact', async () => {
    fs.mkdirSync(root, { mode: 0o700 }); fs.mkdirSync(path.join(root, 'prepare.lock'));
    await expect(prepareToolset(options)).rejects.toThrow(/Concurrent/);
    expect(options.install).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(root, 'prepare.lock'))).toBe(true);
  });
  it('refuses replacing a ready installation', async () => {
    await prepareToolset(options);
    await expect(prepareToolset(options)).rejects.toThrow(/already provisioned/);
    expect(options.install).toHaveBeenCalledTimes(1);
  });
  it('fails when source manifests change during installation', async () => {
    options.install.mockImplementation(() => fs.writeFileSync(path.join(cwd, 'package-lock.json'), 'changed'));
    await expect(prepareToolset(options)).rejects.toThrow(/manifests changed/);
    expect(fs.existsSync(path.join(root, 'ready.json'))).toBe(false);
  });
  it('verifies the exact pinned archive against official HTTPS checksums', async () => {
    const file = path.join(dir, 'node.tar.xz'); fs.writeFileSync(file, 'archive');
    const sha = crypto.createHash('sha256').update('archive').digest('hex');
    const fetchImpl = jest.fn(async () => `${sha}  node-v${NODE_VERSION}-linux-x64.tar.xz\n`);
    const stagingDir = fs.mkdtempSync(path.join(dir, 'archive-'));
    const verified = await verifyDistribution(file, { fetchImpl, stagingDir });
    expect(verified.sha256).toBe(sha);
    expect(fs.readFileSync(verified.verifiedPath, 'utf8')).toBe('archive');
    expect(fs.statSync(verified.verifiedPath).mode & 0o777).toBe(0o600);
    expect(fetchImpl).toHaveBeenCalledWith(`https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt`);
    fs.writeFileSync(file, 'tampered');
    const failureStage = fs.mkdtempSync(path.join(dir, 'archive-'));
    await expect(verifyDistribution(file, { fetchImpl, stagingDir: failureStage })).rejects.toThrow(/checksum mismatch/);
    expect(fs.readdirSync(failureStage)).toEqual([]);
    expect(fs.readFileSync(file, 'utf8')).toBe('tampered');
  });
  it.each([false, true])('extracts only owned verified bytes after source replacement; install failure=%s', fail => {
    const file = options.nodeDistribution;
    fs.writeFileSync(file, 'accepted archive bytes');
    const sha = crypto.createHash('sha256').update('accepted archive bytes').digest('hex');
    let staged;
    options.verify = async (source, opts) => {
      const verified = await verifyDistribution(source, { ...opts,
        fetchImpl: async () => `${sha}  node-v${NODE_VERSION}-linux-x64.tar.xz\n` });
      fs.renameSync(source, `${source}.original`);
      fs.writeFileSync(source, 'replacement malicious bytes');
      staged = verified.verifiedPath;
      return verified;
    };
    options.install = ({ archive }) => {
      expect(archive).toBe(staged);
      expect(archive).not.toBe(file);
      expect(fs.readFileSync(archive, 'utf8')).toBe('accepted archive bytes');
      if (fail) throw new Error('extraction fixture failure');
    };
    const promise = prepareToolset(options);
    return (fail ? expect(promise).rejects.toThrow('extraction fixture failure') : expect(promise).resolves.toHaveProperty('toolRoot', root))
      .then(() => {
        expect(fs.existsSync(staged)).toBe(false);
        expect(fs.readFileSync(file, 'utf8')).toBe('replacement malicious bytes');
        expect(fs.readFileSync(`${file}.original`, 'utf8')).toBe('accepted archive bytes');
      });
  });
  it('real tar extraction reads the accepted private archive, never the replaced original', async () => {
    const payload = path.join(dir, 'payload'); fs.mkdirSync(payload);
    fs.writeFileSync(path.join(payload, 'accepted.txt'), 'accepted distribution content');
    execFileSync('/usr/bin/tar', ['-cJf', options.nodeDistribution, '-C', payload, 'accepted.txt']);
    const sha = crypto.createHash('sha256').update(fs.readFileSync(options.nodeDistribution)).digest('hex');
    options.verify = async (source, opts) => {
      const verified = await verifyDistribution(source, { ...opts,
        fetchImpl: async () => `${sha}  node-v${NODE_VERSION}-linux-x64.tar.xz\n` });
      fs.unlinkSync(source); fs.writeFileSync(source, 'not even an archive');
      return verified;
    };
    options.install = ({ archive, root }) => {
      const output = path.join(root, 'extraction'); fs.mkdirSync(output);
      execFileSync('/usr/bin/tar', ['-xJf', archive, '-C', output]);
      expect(fs.readFileSync(path.join(output, 'accepted.txt'), 'utf8')).toBe('accepted distribution content');
    };
    await prepareToolset(options);
    expect(fs.readFileSync(options.nodeDistribution, 'utf8')).toBe('not even an archive');
    expect(fs.existsSync(path.join(root, 'prepare.lock'))).toBe(false);
  });
  it('clean provisioning never reads malformed origin modules or npm config', async () => {
    const lock = path.join(cwd, 'package-lock.json'); fs.chmodSync(lock, 0o664);
    const original = fs.readFileSync(lock);
    fs.mkdirSync(root, { mode: 0o700 });
    const cache = path.join(root, 'provision-cache'), tmp = path.join(cache, 'tmp');
    fs.mkdirSync(cache, { mode: 0o700 }); fs.writeFileSync(path.join(cache, 'canary'), 'keep');
    fs.mkdirSync(path.join(cwd, 'node_modules'));
    fs.writeFileSync(path.join(cwd, 'node_modules/package.json'), '{broken');
    fs.writeFileSync(path.join(cwd, '.npmrc'), 'script-shell=/bin/true');
    const checkTemp = env => {
      expect(fs.statSync(tmp).mode & 0o777).toBe(0o700);
      expect(env).toEqual(expect.objectContaining({ TMPDIR: tmp, TEMP: tmp, TMP: tmp }));
    };
    const run = jest.fn((command, args, { env }) => {
      checkTemp(env);
      return args.includes('--version') ? `v${NODE_VERSION}` : args.includes('list') ? '[]' : args.some(arg => arg.includes('get_path')) ? path.join(root, 'venv/lib/site-packages') : '';
    });
    // Fixture system tools satisfy discovery without touching/downloading any host installation.
    const io = Object.create(fs);
    io.existsSync = file => file.startsWith('/usr/bin/') ? true : fs.existsSync(file);
    io.realpathSync = file => file.startsWith('/usr/bin/') ? file : fs.realpathSync(file);
    io.statSync = file => file.startsWith('/usr/bin/') ? { isFile: () => true, uid: 0, mode: 0o755 } : fs.statSync(file);
    const inspectPython = jest.fn();
    const bootstrapPip = jest.fn((_, __, ___, { env }) => checkTemp(env));
    await provision({ cwd, root, archive: options.nodeDistribution, run, fsImpl: io, inspectPython, bootstrap: bootstrapPip, checkPlatform: jest.fn(),
      prepareWheels: () => fs.mkdirSync(path.join(root, 'python-wheels')) });
    expect(bootstrapPip).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(tmp)).toBe(false);
    expect(fs.readFileSync(path.join(cache, 'canary'), 'utf8')).toBe('keep');
    expect(fs.readFileSync(path.join(root, 'dependencies/package-lock.json'))).toEqual(original);
    expect(fs.statSync(lock).mode & 0o777).toBe(0o664);
    expect(fs.readFileSync(lock)).toEqual(original);
    for (const file of [...MANIFESTS.map(name => `dependencies/${name}`), 'python-inventory.json', 'python-wheels/constraints.txt']) {
      expect(fs.statSync(path.join(root, file)).mode & 0o777).toBe(0o600);
    }
    expect(fs.readFileSync(path.join(root, 'python-wheels/constraints.txt'), 'utf8')).toContain('Adafruit-Blinka==9.2.0');
    expect(inspectPython).toHaveBeenCalledTimes(3);
    const bootstrap = run.mock.calls.find(([, args]) => args.includes('venv'));
    expect(bootstrap[1]).toEqual(expect.arrayContaining(['-I', '-S', '-m', 'venv', '--without-pip', '--copies', path.join(root, 'venv')]));
    expect(run.mock.calls.some(([, args]) => args.includes('ensurepip'))).toBe(false);
    const npm = run.mock.calls.find(([, args]) => args.includes('ci'));
    expect(npm[1]).toEqual(expect.arrayContaining(['--umask=077']));
    expect(npm[2].cwd).toBe(path.join(root, 'dependencies'));
    expect(npm[2].env.HUSKY).toBe('0');
    expect(npm[2].env.npm_config_userconfig).not.toBe(npm[2].env.npm_config_globalconfig);
    for (const key of ['npm_config_userconfig', 'npm_config_globalconfig']) {
      expect(fs.readFileSync(npm[2].env[key], 'utf8')).toBe('');
      expect(fs.statSync(npm[2].env[key]).mode & 0o777).toBe(0o600);
    }
    expect(npm[1]).not.toContain('--ignore-scripts');
    expect(fs.existsSync(path.join(root, 'dependencies/.npmrc'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'dependencies/node_modules/package.json'))).toBe(false);
    expect(run.mock.calls.some(([, args]) => args.includes('--system-site-packages'))).toBe(false);
    expect(run.mock.calls.find(([, args]) => args.includes('chromium'))[1]).not.toContain('firefox');
  });
  it('provisioning removes private temp after a late child failure without removing siblings', async () => {
    fs.mkdirSync(root, { mode: 0o700 });
    const cache = path.join(root, 'provision-cache'), tmp = path.join(cache, 'tmp');
    fs.mkdirSync(cache, { mode: 0o700 }); fs.writeFileSync(path.join(cache, 'canary'), 'keep');
    const io = Object.create(fs);
    io.existsSync = file => file.startsWith('/usr/bin/') ? true : fs.existsSync(file);
    io.realpathSync = file => file.startsWith('/usr/bin/') ? file : fs.realpathSync(file);
    io.statSync = file => file.startsWith('/usr/bin/') ? { isFile: () => true, uid: 0, mode: 0o755 } : fs.statSync(file);
    const run = jest.fn((_, args, { env }) => {
      expect(env).toEqual(expect.objectContaining({ TMPDIR: tmp, TEMP: tmp, TMP: tmp }));
      expect(fs.statSync(tmp).mode & 0o777).toBe(0o700);
      if (args.includes('pip') && args.includes('install')) {
        fs.writeFileSync(path.join(tmp, 'partial'), 'temporary');
        throw new Error('fixture pip failure');
      }
      return args.includes('--version') ? `v${NODE_VERSION}` : args.some(arg => arg.includes('get_path')) ? path.join(root, 'venv/lib/site-packages') : '';
    });
    await expect(provision({ cwd, root, archive: options.nodeDistribution, fsImpl: io, run,
      inspectPython: jest.fn(), bootstrap: jest.fn(), checkPlatform: jest.fn(),
      prepareWheels: () => fs.mkdirSync(path.join(root, 'python-wheels')) })).rejects.toThrow('fixture pip failure');
    expect(fs.existsSync(tmp)).toBe(false);
    expect(fs.readFileSync(path.join(cache, 'canary'), 'utf8')).toBe('keep');
  });
  it('partial manifest creation failure cannot publish ready or modify the source', async () => {
    const lock = path.join(cwd, 'package-lock.json'); fs.chmodSync(lock, 0o664);
    const original = fs.readFileSync(lock);
    options.install = ({ root, fsImpl: io }) => {
      const target = path.join(root, 'dependencies'); io.mkdirSync(target, { mode: 0o700 });
      io.writeFileSync(path.join(target, 'package.json'), io.readFileSync(path.join(cwd, 'package.json')), { flag: 'wx', mode: 0o600 });
      throw new Error('manifest creation fixture failure');
    };
    await expect(prepareToolset(options)).rejects.toThrow(/manifest creation/);
    expect(fs.existsSync(path.join(root, 'ready.json'))).toBe(false);
    expect(fs.statSync(path.join(root, 'dependencies/package.json')).mode & 0o777).toBe(0o600);
    expect(fs.statSync(lock).mode & 0o777).toBe(0o664);
    expect(fs.readFileSync(lock)).toEqual(original);
  });
  it('actual preparation refuses a startup sentinel before any site-enabled Python or ensurepip child', async () => {
    const marker = path.join(dir, 'startup-executed');
    const probe = JSON.parse(execFileSync('/usr/bin/python3', ['-I', '-S', '-c',
      'import json,sys; print(json.dumps(dict(version="%d.%d" % sys.version_info[:2])))'], { encoding: 'utf8' }));
    const calls = [];
    const run = (command, args, opts) => {
      calls.push([command, args]);
      if (command === '/usr/bin/tar') return ''; // Node archive installation is outside this fixture.
      if (args.includes('--version')) return `v${NODE_VERSION}`;
      // @hygiene-exempt: conditional-assertion (branch assertions executed within child process run wrapper)
      if (args.includes('venv')) {
        expect(args).toContain('-S');
        expect(args).toContain('--without-pip');
        const result = execFileSync('/usr/bin/python3', args, { ...opts, encoding: 'utf8' });
        const site = path.join(root, `venv/lib/python${probe.version}/site-packages`);
        fs.mkdirSync(site, { recursive: true });
        fs.writeFileSync(path.join(site, 'sitecustomize.py'), `open(${JSON.stringify(marker)}, "w").write("executed")\n`);
        return result;
      }
      // The only permitted Python probe before rejection must be site-disabled. A regression
      // would either fail this assertion or execute the harmless sentinel in the real child.
      expect(args).toContain('-S');
      return execFileSync(command, args, { ...opts, encoding: 'utf8' });
    };
    options.install = installOptions => provision({ ...installOptions, run });
    await expect(prepareToolset(options)).rejects.toThrow(/startup\/import hook/);
    expect(fs.existsSync(marker)).toBe(false);
    expect(calls.some(([, args]) => args.includes('ensurepip') || args.includes('pip'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'ready.json'))).toBe(false);
  });
  it('refuses immediately when private startup inspection fails, before ensurepip', async () => {
    fs.mkdirSync(root, { mode: 0o700 });
    const run = jest.fn((_, args) => args.includes('--version') ? `v${NODE_VERSION}` : '');
    await expect(provision({ cwd, root, archive: options.nodeDistribution, run,
      inspectPython: () => { throw new Error('Unsupported Python startup/import hook'); } })).rejects.toThrow(/startup\/import hook/);
    expect(run.mock.calls.filter(([, args]) => args.includes('venv'))[0][1]).toContain('--without-pip');
    expect(run.mock.calls.some(([, args]) => args.includes('ensurepip') || args.includes('pip'))).toBe(false);
  });
});
