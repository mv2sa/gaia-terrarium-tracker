'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const { NODE_VERSION, LIMITS, MANIFESTS, REQUIREMENTS, controlledEnvironment, execute, defaultToolRoot,
  assertPrivateRoot, assertLinuxProfile, systemTool, sourceInputs, fingerprint, assertToolElf, resolveToolPaths, preparedTools,
  checkToolsetPrerequisites } = require('./toolset-profile');
const { captureToolset, pythonInputs } = require('./toolchain-inputs');
const { preparePythonWheels, freshPython, bootstrapPip, WHEELS, assertCoveragePlatform, preparePythonBytecode } = require('./python-startup-policy');
const TOOLSET_CONSTRAINTS = Object.freeze([
  ...WHEELS.map(wheel => `${wheel.name}==${wheel.version}`),
  'Adafruit-Blinka==9.2.0'
]);

const ARCHIVE = `node-v${NODE_VERSION}-linux-x64.tar.xz`;
const CHECKSUM_URL = `https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt`;

function lifecycleLock(cwd) {
  const { receiptStore, bootId } = require('./gate-receipt');
  const directory = path.join(path.dirname(defaultToolRoot(cwd)), 'ex02-full-gate');
  if (!fs.existsSync(directory)) fs.mkdirSync(directory, { mode: 0o700 });
  assertPrivateRoot(directory);
  const lock = path.join(directory, 'lock'), token = crypto.randomUUID();
  // Same exclusion directory and owner protocol as receiptStore.lock. Unlike that API,
  // lifecycle operations never reclaim any existing owner, including stale/unknown ones.
  try { fs.mkdirSync(lock, { mode: 0o700 }); }
  catch (error) { if (error.code === 'EEXIST') throw new Error('Existing full-gate lock blocks toolset lifecycle'); throw error; }
  const raw = fs.readFileSync(`/proc/${process.pid}/stat`, 'utf8');
  fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({
    version: 1,
    role: 'lifecycle',
    kind: 'lifecycle',
    phase: 'retiring',
    pid: process.pid,
    startTicks: raw.slice(raw.lastIndexOf(')') + 2).split(' ')[19],
    bootId: bootId(),
    token
  }), { flag: 'wx', mode: 0o600 });
  return { store: receiptStore(cwd), release() {
    if (JSON.parse(fs.readFileSync(path.join(lock, 'owner.json'), 'utf8')).token !== token) throw new Error('Lifecycle lock ownership lost');
    fs.unlinkSync(path.join(lock, 'owner.json')); fs.rmdirSync(lock);
  } };
}

function retireToolset({ cwd = process.cwd() } = {}) {
  cwd = fs.realpathSync(cwd);
  const root = defaultToolRoot(cwd);
  assertPrivateRoot(root);
  const guard = lifecycleLock(cwd);
  let ownedLock;
  try {
    assertPrivateRoot(root);
    for (const file of [path.join(root, 'ready.json'), path.join(path.dirname(root), 'ex02-full-gate/current.json')]) {
      let stat;
      try { stat = fs.lstatSync(file); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw new Error('Unsafe lifecycle manifest');
      const status = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (file.endsWith('ready.json') && (status.version !== 1 || status.nodeVersion !== NODE_VERSION || !/^[a-f0-9]{64}$/.test(status.sourceDigest))) {
        throw new Error('Invalid toolset readiness manifest');
      }
    }
    const lock = path.join(root, 'prepare.lock');
    fs.mkdirSync(lock, { mode: 0o700 }); ownedLock = lock;
    const retired = `${root}-retired-${crypto.randomUUID()}`;
    // Failure after invalidation can cost a rerun, never retain acceptance for removed tools.
    guard.store.invalidate();
    fs.renameSync(root, retired); ownedLock = path.join(retired, 'prepare.lock');
    return { retired: path.basename(retired) };
  } finally {
    try { if (ownedLock) fs.rmdirSync(ownedLock); } finally { guard.release(); }
  }
}

// Run only after isolated Python has completed its admitted site startup. Candidate
// modules are test inputs, not startup hooks; no inherited PYTHONPATH is consulted.
const SNAPSHOT_PYTHON = `import os,sys,json,stat,runpy
from pathlib import Path
root=Path.cwd()
parent=root.parent
binding=parent/'python-source.json'
def private(p, directory):
 s=p.lstat()
 return p.resolve()==p and s.st_uid==os.getuid() and not s.st_mode & 0o077 and (stat.S_ISDIR(s.st_mode) if directory else stat.S_ISREG(s.st_mode))
if os.environ.get('EX02_PYTHON_SNAPSHOT')!=str(binding) or not private(parent,True) or not private(root,True) or not private(binding,False):
 raise RuntimeError('Invalid private Python snapshot binding')
record=json.loads(binding.read_text())
if record.get('version')!=1 or record.get('root')!=str(root) or not isinstance(record.get('tree'),str) or len(record['tree']) not in (40,64) or any(c not in '0123456789abcdef' for c in record['tree']):
 raise RuntimeError('Invalid Python candidate identity')
origin=Path(record['origin'])
if not origin.is_absolute() or root==origin or origin in root.parents or not (root/'.git').is_dir() or (root/'.git').is_symlink():
 raise RuntimeError('Python source is not a private repository')
args=sys.argv[1:]
while args and args[0] in ('-B','-I'): args.pop(0)
if not args: raise RuntimeError('Interactive snapshot Python is unsupported')
sys.path.insert(0,str(root))
if args[0]=='-c' and len(args)>1:
 sys.argv=['-c',*args[2:]]
 exec(compile(args[1],'<string>','exec'),{'__name__':'__main__','__builtins__':__builtins__})
elif args[0]=='-m' and len(args)>1:
 sys.argv=args[1:]
 runpy.run_module(args[1],run_name='__main__',alter_sys=True)
elif not args[0].startswith('-'):
 script=(root/args[0]).resolve()
 if root not in script.parents: raise RuntimeError('Script escapes Python snapshot')
 sys.argv=[str(script),*args[1:]]
 runpy.run_path(str(script),run_name='__main__')
else: raise RuntimeError('Unsupported snapshot Python arguments')
`;

function pythonLauncher(privatePython, name) {
  const quote = value => `'${value.replace(/'/g, "'\\''")}'`;
  // Child sys.executable remains the real venv interpreter. It inherits no user
  // startup paths; candidate-aware child code must deliberately add its import root.
  return `#!/bin/sh\nset -eu\nunset PYTHONPATH PYTHONHOME PYTHONSTARTUP\nexport SETUPTOOLS_USE_DISTUTILS=local\nexport PYTHONNOUSERSITE=1 PYTHONDONTWRITEBYTECODE=1\ncache=$(/usr/bin/mktemp -d)\ntrap '/bin/rm -rf "$cache"' EXIT HUP INT TERM\nexport PYTHONPYCACHEPREFIX="$cache"\nif [ -n "\${EX02_PYTHON_SNAPSHOT:-}" ] && [ ${quote(name)} != yamllint ]; then\n${quote(privatePython)} -I -B -X "pycache_prefix=$cache" -c ${quote(SNAPSHOT_PYTHON)} "$@"\nelse\n${quote(privatePython)} -I -B -X "pycache_prefix=$cache" ${name === 'yamllint' ? '-m yamllint ' : ''}"$@"\nfi\n`;
}

function copyExplicitTool(file, destination, io = fs) {
  const identity = stat => [stat.dev, stat.ino, stat.size, stat.mode, stat.uid, stat.mtimeMs, stat.ctimeMs].join(':');
  if (!path.isAbsolute(file) || io.realpathSync(file) !== file) throw new Error('Explicit tool must be an absolute non-symlink file');
  const before = io.lstatSync(file);
  if (!before.isFile() || before.uid !== process.getuid() || (before.mode & 0o022) || !(before.mode & 0o111)) {
    throw new Error('Explicit tool must be caller-owned, executable and not group/world writable');
  }
  let source, target, owned = false;
  const hash = crypto.createHash('sha256'); let size = 0;
  try {
    source = io.openSync(file, io.constants.O_RDONLY | io.constants.O_NOFOLLOW);
    if (identity(io.fstatSync(source)) !== identity(before)) throw new Error('Explicit tool changed before copy');
    target = io.openSync(destination, 'wx', 0o700); owned = true;
    const buffer = Buffer.alloc(65536); let count;
    while ((count = io.readSync(source, buffer, 0, buffer.length, null))) {
      if (!size) assertToolElf(buffer.subarray(0, count));
      size += count;
      if (size > LIMITS.bytes) throw new Error('Explicit tool exceeds size limit');
      hash.update(buffer.subarray(0, count));
      let offset = 0;
      while (offset < count) {
        const written = io.writeSync(target, buffer, offset, count - offset);
        if (!written) throw new Error('Explicit tool copy made no progress');
        offset += written;
      }
    }
    if (size < 64 || identity(io.fstatSync(source)) !== identity(before) || identity(io.lstatSync(file)) !== identity(before) || io.realpathSync(file) !== file) {
      throw new Error('Explicit tool changed during copy');
    }
    io.fsyncSync(target);
    return { sha256: hash.digest('hex'), size }; // No origin path is persisted.
  } catch (error) { if (owned) io.unlinkSync(destination); throw error; }
  finally { if (target !== undefined) io.closeSync(target); if (source !== undefined) io.closeSync(source); }
}

function prepareExplicitTools(root, supplied, { fsImpl: io = fs, lookup = systemTool } = {}) {
  const declarations = {};
  for (const [name, file] of Object.entries(supplied)) {
    if (!['shellcheck', 'hadolint'].includes(name)) throw new Error('Unsupported explicit tool');
    try { lookup(name, io); throw new Error(`Explicit ${name} is permitted only when the trusted system tool is absent`); }
    catch (error) { if (error.code !== 'TOOL_UNAVAILABLE') throw error; }
    if (!io.existsSync(path.join(root, 'tools'))) io.mkdirSync(path.join(root, 'tools'), { mode: 0o700 });
    declarations[name] = copyExplicitTool(file, path.join(root, 'tools', name), io);
  }
  io.writeFileSync(path.join(root, 'tools.json'), JSON.stringify(declarations), { flag: 'wx', mode: 0o600 });
  return declarations;
}

function fetchChecksums(url = CHECKSUM_URL) {
  return new Promise((resolve, reject) => {
    const request = https.get(url, { timeout: 30000 }, response => {
      if (response.statusCode !== 200) { response.resume(); reject(new Error('Node checksum HTTPS request failed')); return; }
      let text = '';
      response.setEncoding('utf8');
      response.on('data', chunk => {
        text += chunk;
        if (text.length > 1024 * 1024) request.destroy(new Error('Oversized checksum response'));
      });
      response.on('end', () => resolve(text));
      response.on('error', reject);
    });
    request.on('timeout', () => request.destroy(new Error('Checksum request timed out')));
    request.on('error', reject);
  });
}

async function verifyDistribution(file, { stagingDir, fsImpl: io = fs, fetchImpl = fetchChecksums } = {}) {
  if (!path.isAbsolute(file) || io.realpathSync(file) !== file || !io.lstatSync(file).isFile()) {
    throw new Error('--node-distribution requires an absolute, regular, non-symlink Node archive');
  }
  const text = await fetchImpl(CHECKSUM_URL);
  const line = text.split('\n').find(entry => entry.endsWith(`  ${ARCHIVE}`));
  const expected = line?.split(/\s+/)[0];
  if (!/^[a-f0-9]{64}$/.test(expected || '')) throw new Error('Pinned Node archive checksum missing');
  assertPrivateRoot(stagingDir, io);
  const verifiedPath = path.join(stagingDir, ARCHIVE);
  const hash = crypto.createHash('sha256');
  let source, destination, owned = false;
  try {
    source = io.openSync(file, io.constants.O_RDONLY | io.constants.O_NOFOLLOW);
    if (!io.fstatSync(source).isFile()) throw new Error('Node archive source is not regular');
    destination = io.openSync(verifiedPath, 'wx', 0o600); owned = true;
    const buffer = Buffer.alloc(65536);
    let count, total = 0;
    while ((count = io.readSync(source, buffer, 0, buffer.length, null))) {
      total += count;
      if (total > LIMITS.bytes) throw new Error('Node archive exceeds preparation limit');
      hash.update(buffer.subarray(0, count));
      let written = 0;
      while (written < count) {
        const size = io.writeSync(destination, buffer, written, count - written);
        if (!size) throw new Error('Node archive copy made no progress');
        written += size;
      }
    }
    io.fsyncSync(destination);
    if (hash.digest('hex') !== expected) throw new Error('Node distribution checksum mismatch');
  } catch (error) {
    if (owned) io.unlinkSync(verifiedPath);
    throw error;
  } finally {
    if (destination !== undefined) io.closeSync(destination);
    if (source !== undefined) io.closeSync(source);
  }
  // Trust is TLS-authenticated official SHASUMS, not a claimed independent signature check.
  return { sha256: expected, source: CHECKSUM_URL, archive: ARCHIVE, verifiedPath };
}

async function provision({ cwd, root, archive, fsImpl: io = fs, run = execute, inspectPython = pythonInputs,
  prepareWheels = preparePythonWheels, bootstrap = bootstrapPip, checkPlatform = assertCoveragePlatform, prepareBytecode = preparePythonBytecode }) {
  assertPrivateRoot(root, io);
  const cache = path.join(root, 'provision-cache');
  if (!io.existsSync(cache)) io.mkdirSync(cache, { mode: 0o700 });
  assertPrivateRoot(cache, io);
  const tmpDir = path.join(cache, 'tmp');
  io.mkdirSync(tmpDir, { mode: 0o700 });
  try {
    const env = { ...controlledEnvironment({ root }), TMPDIR: tmpDir, TEMP: tmpDir, TMP: tmpDir };
    for (const dir of ['home', 'home/config', 'home/cache', 'home/data', 'launchers', 'browsers', 'dependencies', 'node']) {
      io.mkdirSync(path.join(root, dir), { recursive: true, mode: 0o700 });
    }
    for (const file of ['npm-user.npmrc', 'npm-global.npmrc']) {
      io.writeFileSync(path.join(root, file), '', { flag: 'wx', mode: 0o600 });
    }
    run('/usr/bin/tar', ['-xJf', archive, '--strip-components=1', '--no-same-owner', '-C', path.join(root, 'node')], { env });
    const node = path.join(root, 'node/bin/node');
    if (run(node, ['--version'], { env }).trim() !== `v${NODE_VERSION}`) throw new Error('Prepared Node version mismatch');
    const python = systemTool('python3', io);
    // -I still imports host sitecustomize and processes system .pth files. Bootstrap without
    // site, and explicitly suppress venv's implicit ensurepip child until private startup inputs
    // have been inspected. No normal-runtime flags or package hooks are silently disabled.
    freshPython(root, python, ['-I', '-S', '-m', 'venv', '--without-pip', '--copies', path.join(root, 'venv')], { run, env, fsImpl: io });
    const privatePython = path.join(root, 'venv/bin/python');
    inspectPython(root, { fsImpl: io, run, env });
    // Use the same pinned no-site wheel bootstrap on hosts with and without ensurepip. No
    // system pip, get-pip, or unguarded ensurepip child enters this execution path.
    checkPlatform(root, privatePython, { run, env, fsImpl: io });
    await prepareWheels(root, { fsImpl: io });
    const site = freshPython(root, privatePython, ['-I', '-c', 'import sysconfig; print(sysconfig.get_path("purelib"))'], { run, env, fsImpl: io }).trim();
    if (!site.startsWith(path.join(root, 'venv') + path.sep)) throw new Error('Bootstrap target escapes private venv');
    bootstrap(root, privatePython, site, { run, env, fsImpl: io });
    inspectPython(root, { fsImpl: io, run, env });
    for (const file of MANIFESTS) {
      const destination = path.join(root, 'dependencies', file);
      io.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
      // Source checkout permissions are not the private toolset policy. Create exclusively;
      // copyFile would retain a group-writable source mode even under preparation umask 077.
      io.writeFileSync(destination, io.readFileSync(path.join(cwd, file)), { flag: 'wx', mode: 0o600 });
    }
    const constraints = path.join(root, 'python-wheels/constraints.txt');
    io.writeFileSync(constraints, `${TOOLSET_CONSTRAINTS.join('\n')}\n`, { flag: 'wx', mode: 0o600 });
    freshPython(root, privatePython, ['-I', '-m', 'pip', 'install', '--no-compile', '-c', constraints,
      ...REQUIREMENTS.flatMap(file => ['-r', path.join(root, 'dependencies', file)]),
      'pytest-cov', 'ruff==0.15.21', 'yamllint==1.38.0'], { run, env, fsImpl: io });
    inspectPython(root, { fsImpl: io, run, env });
    const inventory = freshPython(root, privatePython, ['-I', '-m', 'pip', 'list', '--format=json'], { run, env, fsImpl: io });
    JSON.parse(inventory);
    io.writeFileSync(path.join(root, 'python-inventory.json'), inventory, { flag: 'wx', mode: 0o600 });
    prepareBytecode(root, privatePython, { run, env, fsImpl: io });
    // Only manifests/requirements and the exact Husky installer are copied, never origin .npmrc
    // or node_modules. Native addon lifecycle runs; the existing installer honors HUSKY=0.
    const npm = path.join(root, 'node/lib/node_modules/npm/bin/npm-cli.js');
    run(node, [npm, 'ci', '--umask=077', '--include=dev'], { cwd: path.join(root, 'dependencies'), env: { ...env, HUSKY: '0' } });
    run(node, [path.join(root, 'dependencies/node_modules/playwright/cli.js'), 'install', 'chromium'], { cwd: root, env });
    const systems = resolveToolPaths(root, io);
    const targets = { ...systems, node, npm: path.join(root, 'node/bin/npm'), npx: path.join(root, 'node/bin/npx'),
      ruff: path.join(root, 'venv/bin/ruff') };
    for (const [name, target] of Object.entries(targets)) io.symlinkSync(target, path.join(root, 'launchers', name));
    for (const name of ['python', 'python3', 'yamllint']) {
      io.writeFileSync(path.join(root, 'launchers', name), pythonLauncher(privatePython, name), { mode: 0o700 });
    }
  } finally {
    io.rmSync(tmpDir, { recursive: true });
  }
}

function snapshotSourceManifests(cwd, io = fs) {
  return Object.fromEntries(MANIFESTS.map(rel => {
    const file = path.join(cwd, rel);
    return [rel, { mode: io.lstatSync(file).mode & 0o7777, sha256: crypto.createHash('sha256').update(io.readFileSync(file)).digest('hex') }];
  }));
}

async function prepareToolset({ cwd = process.cwd(), toolRoot, nodeDistribution, shellcheck, hadolint, fsImpl: io = fs, run = execute,
  verify = verifyDistribution, install = provision, fingerprintImpl = fingerprint, validate = captureToolset,
  platform = process.platform, arch = process.arch, lookup = systemTool } = {}) {
  assertLinuxProfile(platform, arch);
  cwd = io.realpathSync(cwd);
  const root = toolRoot || defaultToolRoot(cwd, run);
  if (!io.existsSync(root)) io.mkdirSync(root, { mode: 0o700 });
  assertPrivateRoot(root, io);
  const lock = path.join(root, 'prepare.lock');
  try { io.mkdirSync(lock, { mode: 0o700 }); }
  catch (error) { if (error.code === 'EEXIST') throw new Error('Concurrent or interrupted toolset preparation; inspect ownership before recovery'); throw error; }
  let stagingDir;
  let lifecycle;
  try {
    if (!toolRoot) lifecycle = lifecycleLock(cwd);
    // No implicit replacement of an installation: an explicit new clean toolroot is required
    // for changed manifests. This protects another validation process using the old runtime.
    if (io.existsSync(path.join(root, 'ready.json')) || io.existsSync(path.join(root, 'node'))) {
      throw new Error('Toolset already provisioned or incomplete; run explicit --retire before preparing again');
    }
    const source = fingerprintImpl({ inputs: sourceInputs(cwd), allowedRoots: [cwd], limits: LIMITS, fsImpl: io });
    const supplied = { ...(shellcheck ? { shellcheck } : {}), ...(hadolint ? { hadolint } : {}) };
    checkToolsetPrerequisites(supplied, { fsImpl: io, lookup });
    const tools = prepareExplicitTools(root, supplied, { fsImpl: io, lookup });
    stagingDir = io.mkdtempSync(path.join(lock, 'archive-'));
    const { verifiedPath, ...distribution } = await verify(nodeDistribution, { stagingDir, fsImpl: io });
    if (verifiedPath !== path.join(stagingDir, ARCHIVE) || io.realpathSync(verifiedPath) !== verifiedPath ||
        !io.lstatSync(verifiedPath).isFile() || (io.statSync(verifiedPath).mode & 0o777) !== 0o600) {
      throw new Error('Verification did not return an owned private archive');
    }
    await install({ cwd, root, archive: verifiedPath, fsImpl: io, run });
    const firstCapture = await validate({ root, cwd, fsImpl: io, run, fingerprintImpl });
    const secondCapture = await validate({ root, cwd, fsImpl: io, run, fingerprintImpl });
    if (firstCapture?.toolchainDigest !== secondCapture?.toolchainDigest || firstCapture?.dependencyDigest !== secondCapture?.dependencyDigest) {
      throw new Error('Toolset inputs changed before readiness publication');
    }
    const after = fingerprintImpl({ inputs: sourceInputs(cwd), allowedRoots: [cwd], limits: LIMITS, fsImpl: io });
    if (after.digest !== source.digest) throw new Error('Source manifests changed during preparation');
    if (JSON.stringify(preparedTools(root, io)) !== JSON.stringify(tools)) throw new Error('Prepared tool declarations changed');
    const status = { version: 1, nodeVersion: NODE_VERSION, sourceDigest: source.digest, distribution, tools,
      sourceManifests: snapshotSourceManifests(cwd, io) };
    const temporary = path.join(root, 'ready.pending');
    io.writeFileSync(temporary, JSON.stringify(status), { flag: 'wx', mode: 0o600 });
    io.renameSync(temporary, path.join(root, 'ready.json'));
    return { toolRoot: root, ...status };
  } finally {
    try { if (stagingDir) io.rmSync(stagingDir, { recursive: true }); }
    finally { try { io.rmdirSync(lock); } finally { lifecycle?.release(); } }
  }
}

function parsePrepareArgs(args) {
  if (args.length === 1 && args[0] === '--help') return { help: true };
  if (args.length === 1 && args[0] === '--retire') return { retire: true };
  const names = { '--node-distribution': 'nodeDistribution', '--shellcheck': 'shellcheck', '--hadolint': 'hadolint' }, options = {};
  for (let index = 0; index < args.length; index += 2) {
    const key = names[args[index]], value = args[index + 1];
    if (!key || options[key] || !value || !path.isAbsolute(value)) throw new Error('Expected unique preparation flags with absolute file paths');
    options[key] = value;
  }
  if (!options.nodeDistribution) throw new Error(`Required: --node-distribution /absolute/path/${ARCHIVE}`);
  return options;
}

async function runExclusiveLifecycle(options) {
  if (options.retire) return retireToolset();
  const release = require('./resource-readiness').acquireHeavyRunLease();
  try {
    return await prepareToolset(options);
  } finally {
    release();
  }
}

if (require.main === module) {
  Promise.resolve().then(() => { const options = parsePrepareArgs(process.argv.slice(2));
    if (options.help) { console.log(`Explicit isolated setup (downloads pinned tools and dependencies; Linux x64 glibc, CPython 3.14):\nnode scripts/local-ci/toolset-prepare.js --node-distribution /absolute/path/${ARCHIVE} [--shellcheck /absolute/path/binary] [--hadolint /absolute/path/binary]\nOptional binaries are admitted only when trusted system tools are absent. No global configuration changes.\n--retire retains the existing worktree-private toolset before explicit replacement; never repairs it in place.`); return { help: true }; }
    return runExclusiveLifecycle(options); })
    .then(result => { if (!result.help) console.log(result.retired ? `Retained retired toolset: ${result.retired}` : `Prepared private toolset: ${result.toolRoot}`); })
    .catch(error => { console.error(`Toolset preparation failed: ${error.message}`); process.exitCode = 1; });
}

module.exports = { prepareToolset, retireToolset, verifyDistribution, provision, copyExplicitTool, prepareExplicitTools, parsePrepareArgs, pythonLauncher };
