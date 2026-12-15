'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');

// Independently verified PyPI release metadata supplied by the integration owner (2026-09-07).
const WHEELS = Object.freeze([
  { name: 'pip', version: '26.2.1', sha256: '71138adf1f4ca900cdb7d289c21b7494329f2332b6d85f0e1c42108c0384ed3e',
    url: 'https://files.pythonhosted.org/packages/f3/6e/1736e5b4ae2b778ef2f81c47d797de9f891d4d8acb047a24ca37a60294dd/pip-26.2.1-py3-none-any.whl' },
  { name: 'setuptools', version: '84.0.0', sha256: '51a52592b3b99e102b609654876bd65f19f999935166d1352678931132b0c670',
    url: 'https://files.pythonhosted.org/packages/95/9c/c510029fc6ef33a6275cd2c5d3cecd6613dfd6aa401d57c54f1c18852ccf/setuptools-84.0.0-py3-none-any.whl' },
  { name: 'coverage', version: '7.16.0', sha256: 'f98d438add63546745e5e847192e3e9ab897ed6f2ca96f8281e2f5a15958ae62',
    url: 'https://files.pythonhosted.org/packages/a3/9c/a1bda6439c19c4783d50df896142b67b9e7d432db36675d339a32778669d/coverage-7.16.0-cp314-cp314-manylinux1_x86_64.manylinux_2_28_x86_64.manylinux_2_5_x86_64.whl' },
  { name: 'pytest-cov', version: '7.1.0', sha256: 'a0461110b7865f9a271aa1b51e516c9a95de9d696734a2f71e3e78f46e1d4678',
    url: 'https://files.pythonhosted.org/packages/9d/7a/d968e294073affff457b041c2be9868a40c1c71f4a35fcc1e45e5493067b/pytest_cov-7.1.0-py3-none-any.whl' }
]);
const APPORT_HOOK = '# install the apport exception handler if available\ntry:\n    import apport_python_hook\nexcept ImportError:\n    pass\nelse:\n    apport_python_hook.install()\n';
const SETUPTOOLS_PTH = "import os; var = 'SETUPTOOLS_USE_DISTUTILS'; enabled = os.environ.get(var, 'local') == 'local'; enabled and __import__('_distutils_hack').add_shim(); \n";
const COVERAGE_PTH = 'import sys; exec(\'import os\\n\\nif os.getenv("COVERAGE_PROCESS_START") or os.getenv("COVERAGE_PROCESS_CONFIG"):\\n try:\\n  import coverage\\n except:\\n  pass\\n else:\\n  coverage.process_startup(slug="pth")\')\n';
const wheelFor = name => WHEELS.find(wheel => wheel.name === name);
// pip installs files with open()/mkdir() modes governed by the process umask, not the wheel's
// archived permission bits. A caller with umask 0002 otherwise produces writable 0664 members.
// Restrict only the isolated child before executing the hash-verified pip wheel; admission still
// verifies every installed member and does not repair or grandfather insecure existing installs.
const BOOTSTRAP_PIP = 'import os,sys,runpy; os.umask(0o077); sys.path.insert(0,sys.argv.pop(1)); sys.argv[0]="pip"; runpy.run_module("pip",run_name="__main__")';
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function wheelPath(root, wheel) { return path.join(root, 'python-wheels', new URL(wheel.url).pathname.split('/').at(-1)); }

function checkedWheel(root, wheel, io = fs) {
  const file = wheelPath(root, wheel), stat = io.lstatSync(file);
  if (!stat.isFile() || io.realpathSync(file) !== file || (stat.mode & 0o022) ||
      stat.uid !== process.getuid() || sha(io.readFileSync(file)) !== wheel.sha256) throw new Error('Pinned Python wheel integrity failed');
  return file;
}

const TRANSIENT_FETCH_CODES = Object.freeze(new Set([
  'ENETUNREACH', 'ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN', 'EHOSTUNREACH'
]));
const FETCH_WHEEL_MAX_ATTEMPTS = 3;
const FETCH_WHEEL_RETRY_DELAY_MS = 1000;
const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function isTransientFetchError(error) {
  if (!error || typeof error !== 'object') return false;
  if (typeof error.code === 'string' && TRANSIENT_FETCH_CODES.has(error.code)) return true;
  if (Array.isArray(error.errors) && error.errors.length > 0) {
    return error.errors.every(isTransientFetchError);
  }
  return false;
}

function fetchWheelOnce(url, httpsImpl = https) {
  return new Promise((resolve, reject) => {
    const request = httpsImpl.get(url, { timeout: 30000 }, response => {
      if (response.statusCode !== 200) { response.resume(); reject(new Error('Pinned wheel HTTPS request failed')); return; }
      const chunks = []; let size = 0;
      response.on('data', chunk => { size += chunk.length; if (size > 16 * 1024 * 1024) request.destroy(new Error('Wheel size limit')); else chunks.push(chunk); });
      response.on('end', () => resolve(Buffer.concat(chunks))); response.on('error', reject);
    });
    request.on('timeout', () => request.destroy(Object.assign(new Error('Wheel request timed out'), { code: 'ETIMEDOUT' })));
    request.on('error', reject);
  });
}

async function fetchWheel(url, {
  httpsImpl = https,
  maxAttempts = FETCH_WHEEL_MAX_ATTEMPTS,
  retryDelayMs = FETCH_WHEEL_RETRY_DELAY_MS,
  sleepImpl = defaultSleep
} = {}) {
  const attempts = Number.isInteger(maxAttempts) && maxAttempts >= 1 && maxAttempts <= 5
    ? maxAttempts : FETCH_WHEEL_MAX_ATTEMPTS;
  const baseDelay = Number.isFinite(retryDelayMs) && retryDelayMs >= 0 && retryDelayMs <= 30000
    ? retryDelayMs : FETCH_WHEEL_RETRY_DELAY_MS;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fetchWheelOnce(url, httpsImpl);
    } catch (error) {
      if (attempt >= attempts || !isTransientFetchError(error)) throw error;
      await sleepImpl(baseDelay * attempt);
    }
  }
}

async function preparePythonWheels(root, { fsImpl: io = fs, fetchImpl = fetchWheel } = {}) {
  io.mkdirSync(path.join(root, 'python-wheels'), { mode: 0o700 });
  for (const wheel of WHEELS) {
    const bytes = await fetchImpl(wheel.url);
    if (sha(bytes) !== wheel.sha256) throw new Error('Pinned Python wheel checksum mismatch');
    io.writeFileSync(wheelPath(root, wheel), bytes, { flag: 'wx', mode: 0o600 });
    checkedWheel(root, wheel, io);
  }
}

function freshPython(root, executable, args, { run, env, fsImpl: io = fs, readOnly = false }) {
  if (readOnly) return run(executable, ['-B', ...args], { env });
  const parent = path.join(root, 'home/cache'); io.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const cache = io.mkdtempSync(path.join(parent, 'python-probe-'));
  try { return run(executable, ['-B', '-X', `pycache_prefix=${cache}`, ...args], { env }); }
  finally { io.rmSync(cache, { recursive: true }); }
}

// Compile, never import, installed source. Isolated sys.executable children ignore
// PYTHON* environment variables (including the launcher's no-write/cache policy).
// Prepare all optimization variants before publication rather than warming executable hooks.
function preparePythonBytecode(root, executable, { run, env }) {
  return run(executable, ['-I', '-S', '-B', '-c',
    'import compileall,os,sys; os.umask(0o077); ok=compileall.compile_dir(sys.argv[1],quiet=2,optimize=[0,1,2]); sys.exit(0 if ok else 1)',
    path.join(root, 'venv')], { env });
}

function admitApportHook(file, { stdlibs, io = fs }) {
  const stat = io.lstatSync(file);
  if (!stdlibs.includes(path.dirname(file)) || path.basename(file) !== 'sitecustomize.py') throw new Error('Unsupported Python startup/import hook');
  let source = file;
  if (stat.isSymbolicLink()) {
    const match = /^\/usr\/lib\/(python3\.\d+)\/sitecustomize\.py$/.exec(file);
    if (!match || stat.uid !== 0) throw new Error('Unsupported Python startup hook symlink');
    source = `/etc/${match[1]}/sitecustomize.py`;
    if (io.readlinkSync(file) !== source) throw new Error('Unsupported Python startup hook symlink target');
  }
  for (const input of [file, source]) {
    let parent = path.dirname(input);
    while (true) {
      const ancestor = io.lstatSync(parent);
      if (!ancestor.isDirectory() || ancestor.uid !== 0 || (ancestor.mode & 0o022)) throw new Error('Unsafe Python startup hook ancestor');
      if (parent === '/') break;
      parent = path.dirname(parent);
    }
  }
  const target = io.lstatSync(source);
  if (!target.isFile() || target.uid !== 0 || (target.mode & 0o022) || io.realpathSync(source) !== source ||
      io.readFileSync(source, 'utf8') !== APPORT_HOOK) throw new Error('Unsupported Python startup/import hook');
  return source;
}

function assertApportAbsent(root, executable, roots, options) {
  const output = freshPython(root, executable, ['-I', '-S', '-c',
    'import sys,json; from importlib.machinery import PathFinder; print(json.dumps(PathFinder.find_spec("apport_python_hook", json.loads(sys.argv[1])) is None))',
    JSON.stringify(roots)], options).trim();
  if (output !== 'true') throw new Error('apport_python_hook is present in admitted startup roots');
}

// Compare every top-level wheel member, not nested vendored RECORD inventories. Installed
// RECORD is rewritten by pip; all other wheel bytes must match the pinned archive exactly.
const VERIFY_INSTALLED = `import sys,zipfile,pathlib,stat
site=pathlib.Path(sys.argv[1])
for archive in sys.argv[2:]:
 with zipfile.ZipFile(archive) as wheel:
  for member in wheel.infolist():
   name=member.filename
   if member.is_dir(): continue
   parts=pathlib.PurePosixPath(name).parts
   if name.startswith('/') or '..' in parts or any(p.endswith('.data') for p in parts): raise RuntimeError('unsupported wheel member')
   if len(parts)==2 and parts[0].endswith('.dist-info') and parts[1]=='RECORD': continue
   target=site.joinpath(*parts)
   if target.is_symlink() or target.resolve()!=target or not target.is_file() or target.stat().st_uid!=site.stat().st_uid or target.stat().st_mode & 0o022 or target.read_bytes()!=wheel.read(member): raise RuntimeError('installed wheel member mismatch')
print('verified')`;

// Only the conventional lib64 -> lib edge is admitted, before resolving any descendants.
// An intermediate escape that later returns into the venv must never pass a realpath check.
function canonicalPythonSites(prefix, sites, io = fs) {
  if (io.realpathSync(prefix) !== prefix) throw new Error('Python venv root is not canonical');
  const aliases = new Map();
  for (const site of sites) {
    const relative = path.relative(prefix, site);
    if (!/^(lib|lib64)\/python3\.\d+\/site-packages$/.test(relative)) throw new Error('Undeclared Python site-package root');
    let current = prefix;
    for (const part of relative.split('/')) {
      current = path.join(current, part);
      let stat;
      try { stat = io.lstatSync(current); }
      catch (error) { if (error.code === 'ENOENT') break; throw error; }
      if (stat.isSymbolicLink()) {
        if (current !== path.join(prefix, 'lib64') || io.readlinkSync(current) !== 'lib' ||
            stat.uid !== process.getuid() || !io.lstatSync(path.join(prefix, 'lib')).isDirectory()) {
          throw new Error('Unsupported Python site-package alias or escape');
        }
        current = path.join(prefix, 'lib');
      } else if (!stat.isDirectory()) throw new Error('Python site-package component is not a directory');
    }
    const canonical = io.existsSync(site) ? io.realpathSync(site) : site;
    if (!canonical.startsWith(prefix + path.sep)) throw new Error('Python site packages escape private venv');
    aliases.set(site, canonical);
  }
  return { sites: [...new Set(aliases.values())], aliases };
}

function admitSetuptools(root, site, { executable, run, env, startupRoots = [site], fsImpl: io = fs, verifyWheel = checkedWheel, readOnly = false }) {
  const pth = path.join(site, 'distutils-precedence.pth');
  const stat = io.lstatSync(pth);
  if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o022) || io.readFileSync(pth, 'utf8') !== SETUPTOOLS_PTH ||
      env.SETUPTOOLS_USE_DISTUTILS !== 'local') throw new Error('Unsupported executable Python .pth startup hook');
  for (const module of ['_distutils_hack', 'setuptools']) {
    const directory = path.join(site, module);
    if (io.realpathSync(directory) !== directory || !io.statSync(directory).isDirectory()) throw new Error('Setuptools module root is not private');
    for (const name of io.readdirSync(site)) {
      if (name.startsWith(`${module}.`)) throw new Error('Setuptools module shadow is unsupported');
    }
  }
  const archive = verifyWheel(root, wheelFor('setuptools'), io);
  const origins = JSON.parse(freshPython(root, executable, ['-I', '-S', '-c',
    'import json,sys; from importlib.machinery import PathFinder; roots=json.loads(sys.argv[1]); print(json.dumps([getattr(PathFinder.find_spec(n,roots),"origin",None) for n in ["_distutils_hack","setuptools"]]))',
    JSON.stringify(startupRoots)], { run, env, fsImpl: io, readOnly }));
  if (JSON.stringify(origins) !== JSON.stringify(['_distutils_hack', 'setuptools'].map(name => path.join(site, name, '__init__.py')))) {
    throw new Error('Setuptools startup import shadow is unsupported');
  }
  freshPython(root, executable, ['-I', '-S', '-c', VERIFY_INSTALLED, site, archive], { run, env, fsImpl: io, readOnly });
}

function bootstrapPip(root, executable, site, { run, env, fsImpl: io = fs }) {
  const wheels = WHEELS.map(wheel => checkedWheel(root, wheel, io));
  const pip = checkedWheel(root, wheelFor('pip'), io);
  freshPython(root, executable, ['-I', '-S', '-c',
    BOOTSTRAP_PIP,
    pip, 'install', '--no-index', '--no-deps', '--no-compile', '--target', site, ...wheels], { run, env, fsImpl: io });
  freshPython(root, executable, ['-I', '-S', '-c', VERIFY_INSTALLED, site, ...wheels], { run, env, fsImpl: io });
}

function verifyInstalledPython(root, executable, sites, options) {
  const io = options.fsImpl || fs;
  if (!io.existsSync(path.join(root, 'python-wheels'))) return; // Initial no-pip venv admission.
  for (const site of new Set(sites)) {
    if (!io.existsSync(path.join(site, 'pip'))) continue;
    const wheels = WHEELS.map(wheel => checkedWheel(root, wheel, io));
    freshPython(root, executable, ['-I', '-S', '-c', VERIFY_INSTALLED, site, ...wheels], options);
  }
}

function assertCoveragePlatform(root, executable, options) {
  const profile = freshPython(root, executable, ['-I', '-S', '-c',
    'import sys,sysconfig,platform,json; print(json.dumps([sys.implementation.name,list(sys.version_info[:2]),bool(sysconfig.get_config_var("Py_GIL_DISABLED")),sys.platform,platform.machine()]))'], options);
  if (JSON.stringify(JSON.parse(profile)) !== JSON.stringify(['cpython', [3, 14], false, 'linux', 'x86_64'])) {
    throw new Error('Pinned coverage wheel requires non-free-threaded CPython 3.14 Linux x86_64');
  }
}

function admitCoverage(root, site, { executable, run, env, startupRoots, fsImpl: io = fs, verifyWheel = checkedWheel, readOnly = false }) {
  const file = path.join(site, 'a1_coverage.pth'), stat = io.lstatSync(file);
  if (!stat.isFile() || io.realpathSync(file) !== file || stat.uid !== process.getuid() || (stat.mode & 0o022) ||
      io.readFileSync(file, 'utf8') !== COVERAGE_PTH) throw new Error('Unsupported coverage .pth startup hook');
  const archive = verifyWheel(root, wheelFor('coverage'), io);
  const origin = freshPython(root, executable, ['-I', '-S', '-c',
    'import sys,json; from importlib.machinery import PathFinder; print(json.dumps(getattr(PathFinder.find_spec("coverage",json.loads(sys.argv[1])),"origin",None)))',
    JSON.stringify(startupRoots)], { run, env, fsImpl: io, readOnly }).trim();
  if (origin !== JSON.stringify(path.join(site, 'coverage/__init__.py'))) throw new Error('Coverage startup module shadow');
  freshPython(root, executable, ['-I', '-S', '-c', VERIFY_INSTALLED, site, archive], { run, env, fsImpl: io, readOnly });
}

module.exports = { WHEELS, APPORT_HOOK, SETUPTOOLS_PTH, COVERAGE_PTH, BOOTSTRAP_PIP, fetchWheel, isTransientFetchError, preparePythonWheels, checkedWheel, freshPython, preparePythonBytecode,
  admitApportHook, assertApportAbsent, admitSetuptools, bootstrapPip, verifyInstalledPython, canonicalPythonSites, assertCoveragePlatform, admitCoverage };
