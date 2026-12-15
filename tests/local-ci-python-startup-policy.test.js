'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { APPORT_HOOK, SETUPTOOLS_PTH, admitApportHook, assertApportAbsent, admitSetuptools,
  fetchWheel, isTransientFetchError, freshPython, preparePythonWheels, bootstrapPip, WHEELS, BOOTSTRAP_PIP, canonicalPythonSites, COVERAGE_PTH, admitCoverage, assertCoveragePlatform, preparePythonBytecode } = require('../scripts/local-ci/python-startup-policy');
const { fingerprintInputs } = require('../scripts/local-ci/input-fingerprint');
const { controlledEnvironment } = require('../scripts/local-ci/toolset-profile');

describe('bounded reviewed Python startup policy', () => {
  let root, stdlib, env;
  const run = (command, args, options) => execFileSync(command, args, { ...options, encoding: 'utf8' });
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'python-policy-'));
    stdlib = path.join(root, 'stdlib'); fs.mkdirSync(stdlib);
    env = controlledEnvironment({ root });
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
  it('reproduces isolated sys.executable child bypass and prepares stable startup bytes without importing hooks', () => {
    const venv = path.join(root, 'venv');
    run('/usr/bin/python3', ['-I', '-S', '-m', 'venv', '--without-pip', '--copies', venv], { env });
    const executable = path.join(venv, 'bin/python');
    const site = run(executable, ['-I', '-S', '-c', 'import sysconfig; print(sysconfig.get_path("purelib"))'], { env }).trim();
    const marker = path.join(root, 'hook-ran');
    fs.mkdirSync(path.join(site, '_distutils_hack'));
    fs.writeFileSync(path.join(site, '_distutils_hack/__init__.py'), `def add_shim():\n open(${JSON.stringify(marker)}, 'w').write('startup')\n`);
    fs.writeFileSync(path.join(site, 'distutils-precedence.pth'), SETUPTOOLS_PTH);
    const capture = () => fingerprintInputs({ inputs: [{ id: 'venv', kind: 'tree', path: venv }], allowedRoots: [root] }).digest;
    const before = capture();
    // The parent has -B and an isolated cache, but neither is inherited by -I children.
    freshPython(root, executable, ['-I', '-S', '-c',
      'import subprocess,sys; subprocess.run([sys.executable,"-I","-c","pass"],check=True)'], { run, env });
    expect(capture()).not.toBe(before);
    fs.unlinkSync(marker);
    fs.rmSync(path.join(site, '_distutils_hack/__pycache__'), { recursive: true });
    expect(capture()).toBe(before);
    preparePythonBytecode(root, executable, { run, env });
    expect(fs.existsSync(marker)).toBe(false); // compile-only; no startup execution.
    const prepared = capture();
    for (const flags of [[], ['-O'], ['-OO']]) {
      run(executable, ['-I', ...flags, '-c', 'pass'], { env });
      expect(capture()).toBe(prepared);
    }
    preparePythonBytecode(root, executable, { run, env });
    expect(capture()).toBe(prepared);
    fs.appendFileSync(path.join(site, '_distutils_hack/__init__.py'), '# mutation\n');
    expect(capture()).not.toBe(prepared); // bytecode remains fully fingerprinted.
  });
  it('read-only probes create no cache directories and retain explicit no-write flags', () => {
    const before = fs.readdirSync(root);
    const output = freshPython(root, '/usr/bin/python3', ['-I', '-S', '-c', 'import sys; print(sys.dont_write_bytecode)'], { run, env, readOnly: true });
    expect(output.trim()).toBe('True');
    expect(fs.readdirSync(root)).toEqual(before);
  });
  it('admits only exact reviewed root-owned regular hook bytes', () => {
    const file = path.join(stdlib, 'sitecustomize.py'); fs.writeFileSync(file, APPORT_HOOK, { mode: 0o644 });
    const io = Object.create(fs);
    io.lstatSync = target => {
      const stat = fs.lstatSync(target);
      return Object.assign(stat, { uid: 0, mode: stat.isDirectory() ? 0o40755 : stat.mode });
    };
    expect(() => admitApportHook(file, { stdlibs: [stdlib], io })).not.toThrow();
    fs.appendFileSync(file, '# changed\n');
    expect(() => admitApportHook(file, { stdlibs: [stdlib], io })).toThrow();
    fs.writeFileSync(file, APPORT_HOOK); fs.chmodSync(file, 0o666);
    expect(() => admitApportHook(file, { stdlibs: [stdlib], io })).toThrow();
  });
  it.each(['valid', 'wrong-target', 'different-version', 'chain', 'writable', 'changed', 'unsafe-parent'])('bounds the distro hook symlink: %s', variant => {
    const file = '/usr/lib/python3.14/sitecustomize.py', target = '/etc/python3.14/sitecustomize.py';
    const regular = { uid: 0, mode: 0o100644, isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false };
    const link = { uid: 0, mode: 0o120777, isFile: () => false, isDirectory: () => false, isSymbolicLink: () => true };
    const directory = { uid: 0, mode: 0o40755, isFile: () => false, isDirectory: () => true, isSymbolicLink: () => false };
    const io = {
      lstatSync: name => name === file ? link : name === target
        ? variant === 'chain' ? link : { ...regular, mode: variant === 'writable' ? 0o100666 : regular.mode }
        : { ...directory, mode: variant === 'unsafe-parent' && name === '/etc/python3.14' ? 0o40777 : directory.mode },
      readlinkSync: () => variant === 'wrong-target' ? '/tmp/sitecustomize.py' : variant === 'different-version' ? '/etc/python3.13/sitecustomize.py' : target,
      realpathSync: name => name,
      readFileSync: () => APPORT_HOOK + (variant === 'changed' ? '# unexpected\n' : '')
    };
    const check = () => admitApportHook(file, { stdlibs: ['/usr/lib/python3.14'], io });
    if (variant === 'valid') expect(check()).toBe(target);
    else expect(check).toThrow();
  });
  it.each(['sitecustomize.pyc', 'sitecustomize.so', 'usercustomize.py'])('rejects startup shadow %s', name => {
    const file = path.join(stdlib, name); fs.writeFileSync(file, APPORT_HOOK);
    expect(() => admitApportHook(file, { stdlibs: [stdlib] })).toThrow();
  });
  it.each(['source', 'native', 'namespace'])('finds apport %s without importing it or running a sentinel', kind => {
    const sentinel = path.join(root, 'executed');
    if (kind === 'namespace') fs.mkdirSync(path.join(stdlib, 'apport_python_hook'));
    else fs.writeFileSync(path.join(stdlib, `apport_python_hook.${kind === 'source' ? 'py' : 'so'}`), `open(${JSON.stringify(sentinel)}, 'w').write('bad')`);
    expect(() => assertApportAbsent(root, '/usr/bin/python3', [stdlib], { run, env })).toThrow(/apport_python_hook is present/);
    expect(fs.existsSync(sentinel)).toBe(false);
  });
  it('checks absent apport and uses explicit fresh pycache flags despite -I', () => {
    expect(() => assertApportAbsent(root, '/usr/bin/python3', [stdlib], { run, env })).not.toThrow();
    const result = JSON.parse(freshPython(root, '/usr/bin/python3', ['-I', '-S', '-c',
      'import json,sys; print(json.dumps([sys.dont_write_bytecode,sys.pycache_prefix]))'], { run, env }));
    expect(result[0]).toBe(true); expect(result[1]).toContain('python-probe-');
    expect(fs.existsSync(result[1])).toBe(false);
    expect(env.SETUPTOOLS_USE_DISTUTILS).toBe('local');
    expect(env).not.toHaveProperty('PYTHONPATH');
  });
  it('checks every installed wheel member before admitting the pinned pth', () => {
    const prefix = path.join(root, 'venv');
    const site = path.join(prefix, 'lib/python3.14/site-packages'); fs.mkdirSync(site, { recursive: true });
    fs.symlinkSync('lib', path.join(prefix, 'lib64'));
    const alias = path.join(prefix, 'lib64/python3.14/site-packages');
    const admitted = canonicalPythonSites(prefix, [site, alias]);
    expect(admitted.sites).toEqual([site]);
    expect(admitted.aliases.get(alias)).toBe(site);
    for (const module of ['_distutils_hack', 'setuptools']) {
      fs.mkdirSync(path.join(site, module)); fs.writeFileSync(path.join(site, module, '__init__.py'), 'VALUE = 1\n', { mode: 0o600 });
    }
    fs.writeFileSync(path.join(site, 'distutils-precedence.pth'), SETUPTOOLS_PTH, { mode: 0o600 });
    const archive = path.join(root, 'fixture.whl');
    run('/usr/bin/python3', ['-I', '-S', '-c',
      'import zipfile,pathlib,sys; base=pathlib.Path(sys.argv[1]); z=zipfile.ZipFile(sys.argv[2],"w"); [z.write(p,p.relative_to(base)) for p in base.rglob("*") if p.is_file()]; z.close()', site, archive], { env });
    const options = { executable: '/usr/bin/python3', run, env, verifyWheel: () => archive };
    expect(() => admitSetuptools(root, admitted.sites[0], { ...options, startupRoots: admitted.sites })).not.toThrow();
    fs.writeFileSync(path.join(site, '_distutils_hack.py'), 'shadow', { mode: 0o600 });
    expect(() => admitSetuptools(root, admitted.sites[0], options)).toThrow(/shadow/);
    fs.unlinkSync(path.join(site, '_distutils_hack.py'));
    fs.appendFileSync(path.join(site, '_distutils_hack/__init__.py'), 'VALUE = 2\n');
    expect(() => admitSetuptools(root, site, options)).toThrow();
    fs.appendFileSync(path.join(site, 'distutils-precedence.pth'), 'import evil\n');
    expect(() => admitSetuptools(root, site, options)).toThrow(/Unsupported executable/);
  });
  it.each(['external', 'returning-chain', 'descendant-link'])('rejects site alias %s before startup checks', variant => {
    const prefix = path.join(root, 'venv'), lib = path.join(prefix, 'lib');
    fs.mkdirSync(path.join(lib, 'python3.14/site-packages'), { recursive: true });
    const outside = path.join(root, 'outside'); fs.mkdirSync(outside);
    if (variant === 'external') fs.symlinkSync(outside, path.join(prefix, 'lib64'));
    if (variant === 'returning-chain') {
      fs.symlinkSync(lib, path.join(outside, 'back'));
      fs.symlinkSync(path.join(outside, 'back'), path.join(prefix, 'lib64'));
    }
    if (variant === 'descendant-link') {
      fs.symlinkSync('lib', path.join(prefix, 'lib64'));
      fs.rmdirSync(path.join(lib, 'python3.14/site-packages'));
      fs.symlinkSync(outside, path.join(lib, 'python3.14/site-packages'));
    }
    expect(() => canonicalPythonSites(prefix, [path.join(prefix, 'lib64/python3.14/site-packages')])).toThrow(/alias|escape/);
  });
  it('fingerprints both the admitted alias text and canonical module bytes', () => {
    const prefix = path.join(root, 'venv'), site = path.join(prefix, 'lib/python3.14/site-packages');
    fs.mkdirSync(site, { recursive: true }); fs.writeFileSync(path.join(site, 'module.py'), 'one');
    const capture = () => fingerprintInputs({ inputs: [{ id: 'venv', kind: 'tree', path: prefix }], allowedRoots: [root] }).digest;
    const before = capture(); fs.symlinkSync('lib', path.join(prefix, 'lib64'));
    const aliased = capture(); expect(aliased).not.toBe(before);
    fs.writeFileSync(path.join(site, 'module.py'), 'two'); expect(capture()).not.toBe(aliased);
  });
  it('does not execute bootstrap on a wrong pinned wheel checksum', async () => {
    await expect(preparePythonWheels(root, { fetchImpl: async () => Buffer.from('bad wheel') })).rejects.toThrow(/checksum mismatch/);
    const execute = jest.fn();
    expect(() => bootstrapPip(root, '/usr/bin/python3', path.join(root, 'site'), { run: execute, env })).toThrow();
    expect(execute).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(root, 'ready.json'))).toBe(false);
    expect(WHEELS.map(wheel => wheel.version)).toEqual(['26.2.1', '84.0.0', '7.16.0', '7.1.0']);
  });
  it('admits only exact coverage hook and unchanged private wheel members', () => {
    const site = path.join(root, 'site'); fs.mkdirSync(path.join(site, 'coverage'), { recursive: true });
    const member = path.join(site, 'coverage/__init__.py'); fs.writeFileSync(member, 'VALUE = 1\n', { mode: 0o600 });
    fs.writeFileSync(path.join(site, 'a1_coverage.pth'), COVERAGE_PTH, { mode: 0o600 });
    const archive = path.join(root, 'coverage-fixture.whl');
    run('/usr/bin/python3', ['-I', '-S', '-c',
      'import zipfile,pathlib,sys; base=pathlib.Path(sys.argv[1]); z=zipfile.ZipFile(sys.argv[2],"w"); [z.write(p,p.relative_to(base)) for p in base.rglob("*") if p.is_file()]; z.close()', site, archive], { env });
    const options = { executable: '/usr/bin/python3', run, env, startupRoots: [site], verifyWheel: () => archive };
    expect(() => admitCoverage(root, site, options)).not.toThrow();
    fs.appendFileSync(member, 'VALUE = 2\n'); expect(() => admitCoverage(root, site, options)).toThrow();
    fs.appendFileSync(path.join(site, 'a1_coverage.pth'), 'import unreviewed\n');
    expect(() => admitCoverage(root, site, options)).toThrow(/Unsupported coverage/);
  });
  it('coverage hook stays inactive initially but runs for intentional child coverage configuration', () => {
    const site = path.join(root, 'site'), marker = path.join(root, 'coverage-started');
    fs.mkdirSync(path.join(site, 'coverage'), { recursive: true });
    fs.writeFileSync(path.join(site, 'coverage/__init__.py'), `def process_startup(slug):\n open(${JSON.stringify(marker)},'w').write(slug)\n`);
    const script = 'import sys,subprocess,os; sys.path.insert(0,sys.argv[1]); exec(sys.argv[2]); ';
    run('/usr/bin/python3', ['-I', '-S', '-c', script, site, COVERAGE_PTH], { env });
    expect(fs.existsSync(marker)).toBe(false);
    run('/usr/bin/python3', ['-I', '-S', '-c',
      'import sys,os,subprocess; child=dict(os.environ,COVERAGE_PROCESS_CONFIG="intentional-fixture"); subprocess.run([sys.executable,"-I","-S","-c",sys.argv[1],*sys.argv[2:]],env=child,check=True)',
      script, site, COVERAGE_PTH], { env });
    expect(fs.readFileSync(marker, 'utf8')).toBe('pth');
    for (const key of ['COVERAGE_PROCESS_START', 'COVERAGE_PROCESS_CONFIG', 'COVERAGE_CORE']) expect(env).not.toHaveProperty(key);
  });
  it('selects the pinned native wheel only for CPython 3.14 non-free-threaded Linux x64', () => {
    const accepted = ['cpython', [3, 14], false, 'linux', 'x86_64'];
    const probe = jest.fn(() => JSON.stringify(accepted));
    expect(() => assertCoveragePlatform(root, '/synthetic/python', { run: probe, env })).not.toThrow();
    expect(probe).toHaveBeenCalledWith('/synthetic/python', expect.arrayContaining(['-I', '-S', '-c']), expect.any(Object));
    for (const profile of [
      ['cpython', [3, 12], false, 'linux', 'x86_64'], ['pypy', [3, 14], false, 'linux', 'x86_64'],
      ['cpython', [3, 14], true, 'linux', 'x86_64'], ['cpython', [3, 14], false, 'darwin', 'x86_64'],
      ['cpython', [3, 14], false, 'linux', 'aarch64']
    ]) expect(() => assertCoveragePlatform(root, '/synthetic/python', { run: () => JSON.stringify(profile), env }))
      .toThrow(/non-free-threaded CPython 3.14 Linux x86_64/);
  });
  it('enforces the exact profile on the actual selected interpreter, including rejection on other supported app runtimes', () => {
    // Discovery also runs through the candidate-aware launcher, whose admitted
    // flags are -I/-B. The resolved interpreter receives -S for the policy probe.
    const executable = execFileSync('python3', ['-I', '-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).trim();
    const profile = JSON.parse(run(executable, ['-I', '-S', '-c',
      'import sys,sysconfig,platform,json; print(json.dumps([sys.implementation.name,list(sys.version_info[:2]),bool(sysconfig.get_config_var("Py_GIL_DISABLED")),sys.platform,platform.machine()]))'], { env }));
    const expected = JSON.stringify(profile) === JSON.stringify(['cpython', [3, 14], false, 'linux', 'x86_64']);
    let accepted = false;
    try { assertCoveragePlatform(root, executable, { run, env }); accepted = true; }
    catch (error) { expect(error.message).toBe('Pinned coverage wheel requires non-free-threaded CPython 3.14 Linux x86_64'); }
    expect(accepted).toBe(expected);
  });
  it('isolated bootstrap restricts pip-created files and directories despite an inherited group-writable umask', () => {
    const archive = path.join(root, 'synthetic-pip.whl');
    const target = path.join(root, 'installed');
    // A self-contained zip module exercises the exact runpy bootstrap and pip's ordinary
    // open/mkdir installation mechanism. No installed pip/setuptools or external artifact executes.
    run('/usr/bin/python3', ['-I', '-S', '-c', `import zipfile,sys
with zipfile.ZipFile(sys.argv[1],'w') as wheel:
 wheel.writestr('pip/__init__.py','')
 wheel.writestr('pip/__main__.py', '''import os,sys,json,pathlib,stat
assert sys.argv[0] != 'pip' or sys.argv[1] == 'install'
target=pathlib.Path(sys.argv[sys.argv.index('--target')+1])
target.mkdir()
(target/'member.py').write_text('verified fixture')
print(json.dumps({'directory':stat.S_IMODE(target.stat().st_mode),'file':stat.S_IMODE((target/'member.py').stat().st_mode),'arguments':sys.argv[1:],'site_loaded':'site' in sys.modules}))
''')`, archive], { env });
    const result = JSON.parse(run('/usr/bin/python3', ['-I', '-S', '-c',
      'import os,sys; os.umask(0o002); os.execv(sys.executable,[sys.executable,"-B","-I","-S","-c",*sys.argv[1:]])',
      BOOTSTRAP_PIP, archive, 'install', '--no-index', '--no-deps', '--no-compile', '--target', target], { env }));
    expect(result).toMatchObject({ directory: 0o700, file: 0o600, site_loaded: false });
    expect(result.arguments).toEqual(['install', '--no-index', '--no-deps', '--no-compile', '--target', target]);
  });

  it('matching wheel bytes with group-writable installed members remain rejected, never chmod-repaired', () => {
    const site = path.join(root, 'site'); fs.mkdirSync(site, { mode: 0o700 });
    for (const name of ['_distutils_hack', 'setuptools']) {
      fs.mkdirSync(path.join(site, name), { mode: 0o700 });
      fs.writeFileSync(path.join(site, name, '__init__.py'), 'VALUE = 1\n', { mode: 0o600 });
    }
    fs.writeFileSync(path.join(site, 'distutils-precedence.pth'), SETUPTOOLS_PTH, { mode: 0o600 });
    const archive = path.join(root, 'fixture.whl');
    run('/usr/bin/python3', ['-I', '-S', '-c',
      'import zipfile,pathlib,sys; base=pathlib.Path(sys.argv[1]); z=zipfile.ZipFile(sys.argv[2],"w"); [z.write(p,p.relative_to(base)) for p in base.rglob("*") if p.is_file()]; z.close()', site, archive], { env });
    const member = path.join(site, 'setuptools/__init__.py'); fs.chmodSync(member, 0o664);
    expect(() => admitSetuptools(root, site, { executable: '/usr/bin/python3', run, env, verifyWheel: () => archive })).toThrow();
    expect(fs.statSync(member).mode & 0o777).toBe(0o664);
    expect(fs.readFileSync(member, 'utf8')).toBe('VALUE = 1\n');
  });

  describe('fetchWheel bounded transient retry', () => {
    const { EventEmitter } = require('events');

    function fakeHttps(outcomes) {
      let index = 0;
      return {
        get: jest.fn((_url, _opts, onResponse) => {
          const outcome = outcomes[index++];
          const req = new EventEmitter();
          req.destroy = err => {
            if (err) process.nextTick(() => req.emit('error', err));
          };
          process.nextTick(() => {
            if (outcome.timeout) {
              req.emit('timeout');
            } else if (outcome.error) {
              req.emit('error', outcome.error);
            } else {
              const res = new EventEmitter();
              res.statusCode = outcome.statusCode ?? 200;
              res.resume = jest.fn();
              onResponse(res);
              if (res.statusCode === 200) {
                if (outcome.chunk) res.emit('data', outcome.chunk);
                if (!outcome.oversize) res.emit('end');
              }
            }
          });
          return req;
        })
      };
    }

    it('retries bounded transient ENETUNREACH, ETIMEDOUT, timeout, and AggregateError before succeeding', async () => {
      const delays = [];
      const sleepImpl = jest.fn(async ms => { delays.push(ms); });
      const aggregate = new AggregateError([
        Object.assign(new Error('ipv6 unreachable'), { code: 'ENETUNREACH' }),
        Object.assign(new Error('ipv4 timeout'), { code: 'ETIMEDOUT' })
      ], 'connect failed');
      const httpsImpl = fakeHttps([
        { error: aggregate },
        { timeout: true },
        { statusCode: 200, chunk: Buffer.from('wheel-bytes') }
      ]);
      const data = await fetchWheel('https://files.pythonhosted.org/fixture.whl', {
        httpsImpl, maxAttempts: 3, retryDelayMs: 50, sleepImpl
      });
      expect(data.toString('utf8')).toBe('wheel-bytes');
      expect(httpsImpl.get).toHaveBeenCalledTimes(3);
      expect(delays).toEqual([50, 100]);
    });

    it('stops retrying once the bounded attempt limit is exhausted', async () => {
      const sleepImpl = jest.fn(async () => {});
      const err = Object.assign(new Error('network unreachable'), { code: 'ENETUNREACH' });
      const httpsImpl = fakeHttps([{ error: err }, { error: err }, { error: err }]);
      await expect(fetchWheel('https://files.pythonhosted.org/fixture.whl', {
        httpsImpl, maxAttempts: 3, retryDelayMs: 10, sleepImpl
      })).rejects.toMatchObject({ code: 'ENETUNREACH' });
      expect(httpsImpl.get).toHaveBeenCalledTimes(3);
      expect(sleepImpl).toHaveBeenCalledTimes(2);
    });

    it.each([
      ['non-200 HTTP status', { statusCode: 503 }, /HTTPS request failed/],
      ['TLS certificate error', { error: Object.assign(new Error('cert expired'), { code: 'CERT_HAS_EXPIRED' }) }, /cert expired/],
      ['mixed AggregateError with non-transient child', {
        error: new AggregateError([
          Object.assign(new Error('unreachable'), { code: 'ENETUNREACH' }),
          Object.assign(new Error('cert bad'), { code: 'CERT_HAS_EXPIRED' })
        ], 'mixed')
      }, /mixed/],
      ['wheel size limit', { statusCode: 200, chunk: Buffer.alloc(16 * 1024 * 1024 + 1), oversize: true }, /Wheel size limit/]
    ])('fails closed without retrying on %s', async (_label, outcome, pattern) => {
      const sleepImpl = jest.fn(async () => {});
      const httpsImpl = fakeHttps([outcome, { statusCode: 200, chunk: Buffer.from('never') }]);
      await expect(fetchWheel('https://files.pythonhosted.org/fixture.whl', {
        httpsImpl, maxAttempts: 3, retryDelayMs: 10, sleepImpl
      })).rejects.toThrow(pattern);
      expect(httpsImpl.get).toHaveBeenCalledTimes(1);
      expect(sleepImpl).not.toHaveBeenCalled();
    });

    it('classifies transient error objects defensively', () => {
      expect(isTransientFetchError(null)).toBe(false);
      expect(isTransientFetchError('ENETUNREACH')).toBe(false);
      expect(isTransientFetchError({ code: 'ENETUNREACH' })).toBe(true);
      expect(isTransientFetchError({ code: 'ETIMEDOUT' })).toBe(true);
      expect(isTransientFetchError({ errors: [] })).toBe(false);
      expect(isTransientFetchError({ code: 'CERT_HAS_EXPIRED' })).toBe(false);
    });
  });
});
