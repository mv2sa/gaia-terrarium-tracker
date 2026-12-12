'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { NODE_VERSION, LIMITS, MANIFESTS, SYSTEM_ROOTS, inside, controlledEnvironment, execute, defaultToolRoot,
  assertPrivateRoot, assertLinuxProfile, systemTool, executionPaths, sourceInputs, fingerprint, resolveToolPaths, preparedTools } = require('./toolset-profile');
const { nativeSeeds, nativeClosure, classifyNativeSeeds, loadMuslPins } = require('./toolset-native');
const { freshPython, admitApportHook, assertApportAbsent, admitSetuptools, verifyInstalledPython, canonicalPythonSites, admitCoverage } = require('./python-startup-policy');
const { createToolsetCaptureMetrics } = require('./capture-metrics');

function browserInputs(root, io = fs, { run = execute, node = path.join(root, 'node/bin/node'), packageRoot = path.join(root, 'dependencies/node_modules/playwright-core') } = {}) {
  const env = controlledEnvironment({ root });
  const definition = JSON.parse(io.readFileSync(path.join(packageRoot, 'browsers.json'), 'utf8'));
  // The public install dry-run resolves the actual platform/revisionOverrides without private
  // imports or downloading/launching anything. Unknown CLI output/layouts fail closed.
  const plan = run(node, [path.join(packageRoot, 'cli.js'), 'install', '--dry-run', 'chromium'], { env });
  const locations = [...plan.matchAll(/^\s*Install location:\s+(.+)$/gm)].map(match => match[1].trim());
  if (locations.length !== 3 || new Set(locations).size !== 3) throw new Error('Unsupported Playwright Chromium install plan');
  const chromium = run(node, ['-e', 'process.stdout.write(require(process.argv[1]).chromium.executablePath())', packageRoot], { env }).trim();
  const browsers = definition.browsers.filter(browser => ['chromium', 'chromium-headless-shell', 'ffmpeg'].includes(browser.name));
  if (browsers.length !== 3 || new Set(browsers.map(browser => browser.name)).size !== 3) throw new Error('Missing pinned Playwright browser definitions');
  const cache = path.join(root, 'browsers');
  if (io.realpathSync(cache) !== cache) throw new Error('Playwright cache root is not canonical');
  const inputs = browsers.map(browser => {
    const revisions = [browser.revision, ...Object.entries(browser.revisionOverrides || {})
      .filter(([platform]) => /^(ubuntu|debian)[\d.]+-x64$/.test(platform)).map(([, revision]) => revision)];
    if (revisions.some(revision => !/^\d+$/.test(revision))) throw new Error('Unsupported Playwright browser revision profile');
    const matches = locations.filter(file => revisions.some(revision => file === path.join(cache, `${browser.name.replace(/-/g, '_')}-${revision}`)));
    if (matches.length !== 1) throw new Error(`Missing pinned browser installation: ${browser.name}`);
    const file = matches[0], directory = path.basename(file);
    if (io.realpathSync(file) !== file || !io.statSync(file).isDirectory()) throw new Error('Browser directory escapes pinned cache');
    if (!io.existsSync(path.join(file, 'INSTALLATION_COMPLETE'))) throw new Error(`Missing pinned browser installation: ${directory}`);
    const binary = browser.name === 'chromium' ? chromium : path.join(file, browser.name === 'ffmpeg'
      ? 'ffmpeg-linux' : 'chrome-headless-shell-linux64/chrome-headless-shell');
    if (!inside(binary, file) || io.realpathSync(binary) !== binary || !io.statSync(binary).isFile()) throw new Error('Browser executable escapes pinned cache');
    io.accessSync(binary, fs.constants.X_OK);
    return { id: `browser-${browser.name}`, kind: 'tree', path: file };
  });
  return inputs;
}

function inspectPythonStartup(prefix, probe, io, options) {
  if (!/^3\.\d+$/.test(probe.version || '') || !Array.isArray(probe.paths)) throw new Error('Invalid Python no-site probe');
  const { sites, aliases } = canonicalPythonSites(prefix,
    ['lib', 'lib64'].map(lib => path.join(prefix, lib, `python${probe.version}`, 'site-packages')), io);
  const known = [...new Set([...probe.paths, ...sites])];
  for (const site of sites) {
    if (!io.existsSync(site)) continue;
    if (!inside(io.realpathSync(site), prefix)) throw new Error('Python site packages escape private venv');
    for (const name of io.readdirSync(site).filter(file => file.endsWith('.pth'))) {
      for (const line of io.readFileSync(path.join(site, name), 'utf8').split(/\r?\n/)) {
        const value = line.trim();
        if (!value || value.startsWith('#')) continue;
        if (/^import(?:\s|$)/.test(value)) {
          if (name === 'a1_coverage.pth') {
            admitCoverage(path.dirname(prefix), site, { ...options, startupRoots: known, fsImpl: io });
            continue;
          }
          if (name !== 'distutils-precedence.pth') throw new Error('Executable Python .pth startup hooks are unsupported');
          admitSetuptools(path.dirname(prefix), site, { ...options, startupRoots: known, fsImpl: io });
          continue;
        }
        const target = path.resolve(site, value);
        // Reject even currently missing external targets: their later appearance must never
        // silently widen sys.path. No editable-package or arbitrary extra module roots.
        if (!known.includes(aliases.get(target) || target)) throw new Error('External or undeclared Python .pth path');
      }
    }
  }
  for (const directory of known) {
    if (!path.isAbsolute(directory)) throw new Error('Unsupported Python startup path');
    if (!io.existsSync(directory)) continue;
    if (!io.statSync(directory).isDirectory()) throw new Error('Python startup archives are unsupported until hook inspection is available');
    for (const name of ['sitecustomize', 'usercustomize']) {
      for (const entry of io.readdirSync(directory).filter(entry => entry === name || entry.startsWith(`${name}.`))) {
        admitApportHook(path.join(directory, entry), { stdlibs: probe.paths.filter(file => /\/python3\.\d+$/.test(file)), io });
      }
    }
  }
  assertApportAbsent(path.dirname(prefix), options.executable, known, { ...options, fsImpl: io });
  return { known, aliases };
}

function pythonInputs(root, { fsImpl: io = fs, run = execute, env, readOnly = false }) {
  const executable = path.join(root, 'venv/bin/python');
  const cfg = io.readFileSync(path.join(root, 'venv/pyvenv.cfg'), 'utf8');
  if (!/^include-system-site-packages\s*=\s*false\s*$/m.test(cfg)) throw new Error('Python venv must exclude system site packages');
  // -I alone still executes .pth and sitecustomize. Discover safe base paths with -S,
  // inspect startup declarations first, and only then query the actual site-enabled runtime.
  const invoke = args => freshPython(root, executable, args, { run, env, fsImpl: io, readOnly });
  const probe = JSON.parse(invoke(['-I', '-S', '-c',
    'import json,sys; print(json.dumps(dict(version="%d.%d" % sys.version_info[:2],paths=sys.path)))']));
  if (probe.paths?.some(file => !/^\/usr\/(?:local\/)?lib\/python3(?:\.\d+(?:\/lib-dynload)?|\d+\.zip)$/.test(file))) {
    throw new Error('Unsupported Python no-site search path');
  }
  const { known: knownPaths, aliases } = inspectPythonStartup(path.join(root, 'venv'), probe, io, { executable, run, env, readOnly });
  verifyInstalledPython(root, executable, knownPaths.filter(file => file.endsWith('/site-packages')), { run, env, fsImpl: io, readOnly });
  const info = JSON.parse(invoke(['-I', '-c',
    'import json,sys,sysconfig; print(json.dumps(dict(prefix=sys.prefix,base=sys.base_prefix,executable=sys.executable,stdlib=sysconfig.get_path("stdlib"),platstdlib=sysconfig.get_path("platstdlib"),purelib=sysconfig.get_path("purelib"),platlib=sysconfig.get_path("platlib"),paths=sys.path)))']));
  if (info.prefix !== path.join(root, 'venv') || info.prefix === info.base) throw new Error('Unexpected Python prefix');
  if (![info.purelib, info.platlib].every(file => aliases.has(file))) throw new Error('Python modules escape declared private sites');
  if (!Array.isArray(info.paths) || info.paths.some(file => !knownPaths.includes(aliases.get(file) || file))) throw new Error('Python effective sys.path escapes declared runtime');
  const inputs = [{ id: 'python-venv', kind: 'tree', path: info.prefix }];
  for (const directory of new Set([info.stdlib, info.platstdlib])) {
    if (inside(directory, info.prefix)) continue;
    if (!/^\/usr\/(?:local\/)?lib\/python3\.\d+$/.test(directory)) throw new Error('Unsupported Python stdlib profile');
    // Only external third-party package roots are omitted; stdlib tests/docs remain fingerprinted.
    inputs.push({ id: `python-stdlib-${inputs.length}`, kind: 'tree', path: directory,
      exclusions: ['site-packages', 'dist-packages'] });
    inputs.push({ id: `python-stdlib-zip-${inputs.length}`, kind: 'optional-file',
      path: directory.replace(/python(3)\.(\d+)$/, 'python$1$2.zip') });
  }
  inputs.push({ id: 'python-interpreter', kind: 'file', path: executable });
  for (const directory of probe.paths.filter(file => /^\/usr\/lib\/python3\.\d+$/.test(file))) {
    const hook = path.join(directory, 'sitecustomize.py');
    if (io.existsSync(hook) && io.lstatSync(hook).isSymbolicLink()) {
      const target = admitApportHook(hook, { stdlibs: [directory], io });
      // The stdlib tree fingerprints the link text; explicitly declare its reviewed /etc
      // target too. Both live under the already admitted /usr + /etc fingerprint roots.
      inputs.push({ id: `python-distro-hook-${inputs.length}`, kind: 'file', path: target });
    }
  }
  return inputs;
}

function runtimeInputs(io = fs) {
  const requiredTrees = ['/etc/fonts', '/usr/share/fonts', '/usr/share/fontconfig'];
  const optionalTrees = ['/usr/local/share/fonts', '/etc/ld.so.conf.d', '/etc/ssl/certs',
    '/usr/lib/x86_64-linux-gnu/gconv', '/usr/lib/x86_64-linux-gnu/ossl-modules',
    '/usr/lib/x86_64-linux-gnu/dri', '/usr/lib/git-core', '/usr/share/git-core'];
  const inputs = requiredTrees.map((file, index) => ({ id: `runtime-${index}`, kind: 'tree', path: file }));
  for (const file of optionalTrees) if (io.existsSync(file)) inputs.push({ id: `runtime-${inputs.length}`, kind: 'tree', path: file });
  for (const file of ['/etc/ld.so.cache', '/etc/ld.so.conf', '/etc/ld.so.preload', '/etc/nsswitch.conf', '/etc/ssl/openssl.cnf']) {
    if (file.endsWith('preload') && io.existsSync(file) && io.readFileSync(file, 'utf8').replace(/#.*$/gm, '').trim()) {
      throw new Error('System loader preloads are unsupported');
    }
    inputs.push({ id: `runtime-${inputs.length}`, kind: 'optional-file', path: file });
  }
  for (const name of io.readdirSync('/usr/lib/x86_64-linux-gnu').filter(name => /^libnss_[\w-]+\.so(?:\.\d+)*$/.test(name)).sort()) {
    inputs.push({ id: `runtime-${inputs.length}`, kind: 'file', path: path.join('/usr/lib/x86_64-linux-gnu', name) });
  }
  for (const name of ['sh', 'bash', 'readelf']) inputs.push({ id: `runtime-${name}`, kind: 'file', path: systemTool(name, io) });
  return inputs;
}

function discoverInputs({ root, fsImpl = fs, run = execute, readOnly = false }) {
  const systems = resolveToolPaths(root, fsImpl);
  const execution = executionPaths(root, systems), env = controlledEnvironment({ root });
  // A private HOME is not permission to add an untracked user configuration surface.
  for (const directory of ['home/config', 'home/data']) {
    if (fsImpl.readdirSync(path.join(root, directory)).length) throw new Error('Private toolset user configuration must remain empty');
  }
  for (const name of fsImpl.readdirSync(path.join(root, 'home'))) {
    if (!['config', 'cache', 'data'].includes(name)) throw new Error('Unexpected private toolset HOME input');
  }
  const version = run(execution.node, ['--version'], { env }).trim();
  for (const file of ['npm-user.npmrc', 'npm-global.npmrc']) {
    const config = path.join(root, file), stat = fsImpl.lstatSync(config);
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) || fsImpl.readFileSync(config, 'utf8') !== '') {
      throw new Error('Private npm configuration must remain regular, private and empty');
    }
  }
  if (version !== `v${NODE_VERSION}`) throw new Error('Controlled Node version mismatch');
  const report = JSON.parse(run(execution.node, ['-e', 'process.report.excludeNetwork=true;process.stdout.write(JSON.stringify({platform:process.platform,arch:process.arch,glibc:process.report.getReport().header.glibcVersionRuntime}))'], { env }));
  const ldd = '/usr/bin/ldd', lddStat = fsImpl.lstatSync(ldd), lddText = fsImpl.readFileSync(ldd, 'utf8');
  if (report.platform !== 'linux' || report.arch !== 'x64' || !report.glibc || !lddStat.isFile() || lddStat.uid !== 0 || (lddStat.mode & 0o022) ||
      lddText.includes('musl') || !lddText.includes('GNU C Library')) throw new Error('Unsupported native libc selector profile');
  const detector = path.join(root, 'dependencies/node_modules/detect-libc/lib/detect-libc.js');
  if (crypto.createHash('sha256').update(fsImpl.readFileSync(detector)).digest('hex') !== '5de6a1c1abec8bba5ea1261cf819d83a73c92ebe72b879ae48c59ca12320a462') throw new Error('Reviewed libc detector changed');
  const inputs = [{ id: 'node', kind: 'tree', path: path.join(root, 'node'),
    exclusions: ['share/doc', 'share/man'] },
  { id: 'launchers', kind: 'tree', path: execution.launcherDir },
  { id: 'home-config', kind: 'tree', path: path.join(root, 'home/config') },
  { id: 'home-data', kind: 'tree', path: path.join(root, 'home/data') },
  { id: 'home-cache', kind: 'tree', path: path.join(root, 'home/cache') },
  { id: 'python-inventory', kind: 'file', path: path.join(root, 'python-inventory.json') },
  { id: 'python-wheels', kind: 'tree', path: path.join(root, 'python-wheels') },
  { id: 'npm-user-config', kind: 'file', path: path.join(root, 'npm-user.npmrc') },
  { id: 'npm-global-config', kind: 'file', path: path.join(root, 'npm-global.npmrc') },
  { id: 'private-tool-declarations', kind: 'file', path: path.join(root, 'tools.json') },
  { id: 'libc-selector-ldd', kind: 'file', path: ldd },
   ...pythonInputs(root, { fsImpl, run, env, readOnly }), ...browserInputs(root, fsImpl, { run, node: execution.node }), ...runtimeInputs(fsImpl),
  ...Object.entries(systems).map(([name, file]) => ({ id: `system-${name}`, kind: 'file', path: file }))];
  for (const [name, file] of Object.entries(execution)) {
    if (name.endsWith('Root') || name === 'launcherDir') continue;
    fsImpl.accessSync(file, fs.constants.X_OK);
  }
  return { execution, inputs, env, glibc: true };
}

function captureToolset({ root, cwd, fsImpl: io = fs, run = execute, fingerprintImpl = fingerprint,
  discover = discoverInputs, native = nativeClosure, seeds = nativeSeeds, readOnly = false, metricsClock } = {}) {
  const captureMetrics = createToolsetCaptureMetrics({ clock: metricsClock });
  const discovered = captureMetrics.measure('discovery', () => discover({ root, fsImpl: io, run, readOnly }));
  const { execution, inputs, env, glibc = false } = discovered;
  const dependencyRoot = path.join(root, 'dependencies/node_modules');
  const dependencies = [{ id: 'node-dependencies', kind: 'tree', path: dependencyRoot }];
  // Canonical directory roots only; only declared trees/files are traversed. Native discovery
  // resolves Linux /bin and /lib aliases beneath /usr before declaring library files.
  const admitted = [...new Set([root, '/usr', '/etc', ...inputs.map(input => input.kind === 'tree' ? input.path : path.dirname(input.path))]
    .filter(file => io.existsSync(file)).map(file => io.realpathSync(file)))];
  const preliminary = captureMetrics.measure('preliminaryFingerprint', () => fingerprintImpl({
    inputs: [...inputs, ...dependencies], allowedRoots: admitted, limits: LIMITS, fsImpl: io
  }));
  captureMetrics.recordFingerprint('preliminaryFingerprint', preliminary);
  let classification, closure;
  const muslPins = loadMuslPins({ cwd, io });
  captureMetrics.measure('nativeClosure', () => {
    classification = classifyNativeSeeds(seeds([...inputs, ...dependencies], { fsImpl: io, maxEntries: LIMITS.entries }),
      { fsImpl: io, glibc, muslPayloads: muslPins.payloads });
    closure = native({ seeds: classification.runtimeSeeds, payloads: classification.payloads,
      allowedRoots: [...admitted, ...SYSTEM_ROOTS], fsImpl: io, run, env, maxEntries: LIMITS.entries });
  });
  // One bounded combined traversal is authoritative. Separate digests permit the coordinator
  // to distinguish dependency changes, but never bypass the aggregate 100k / 4 GiB limit.
  const all = captureMetrics.measure('combinedFingerprint', () => fingerprintImpl({
    inputs: [...inputs, ...dependencies, ...closure],
    allowedRoots: admitted,
    limits: LIMITS,
    fsImpl: io,
    groups: {
      base: [...inputs, ...dependencies].map(input => input.id),
      deps: dependencies.map(input => input.id)
    }
  }));
  captureMetrics.recordFingerprint('combinedFingerprint', all);
  const baseDigest = all.groups?.base?.digest || all.groups?.base;
  captureMetrics.measure('driftVerification', () => {
    if (baseDigest !== preliminary.digest) {
      throw Object.assign(new Error('Toolset changed during native discovery: UNSTABLE'), { code: 'INPUT_FINGERPRINT_UNSTABLE' });
    }
  });
  const depDigest = all.groups?.deps?.digest || all.groups?.deps;
  const depFiles = all.groups?.deps?.files ?? 0;
  const depBytes = all.groups?.deps?.bytes ?? 0;
  const toolchainDigest = crypto.createHash('sha256').update(JSON.stringify({ profile: 'linux-x64-v1',
    content: all.digest, classification, muslPinsDigest: muslPins.sha256, execution, environment: env })).digest('hex');
  return { toolchainDigest, dependencyDigest: depDigest, execution, dependencyRoot,
    accounting: { files: all.files, bytes: all.bytes, depFiles, depBytes, dependencies: { files: depFiles, bytes: depBytes } },
    environment: env, nativeClassification: classification, captureMetrics: captureMetrics.snapshot() };
}

function describeManifestDrift({ cwd, root, status, io }) {
  try {
    const details = [], hash = file => crypto.createHash('sha256').update(io.readFileSync(file)).digest('hex');
    const octal = mode => mode.toString(8).padStart(4, '0');
    for (const rel of MANIFESTS) {
      const file = path.join(cwd, rel);
      let stat;
      try { stat = io.lstatSync(file); }
      catch (error) { if (error.code === 'ENOENT') { details.push(`${rel}: missing`); continue; } throw error; }
      if (stat.isSymbolicLink()) { details.push(`${rel}: symlink`); continue; }
      if (!stat.isFile()) { details.push(`${rel}: not a regular file`); continue; }
      const currentMode = stat.mode & 0o7777, currentSha = hash(file), entry = status?.sourceManifests?.[rel];
      const expectedMode = typeof entry?.mode === 'number' && Number.isInteger(entry.mode) ? entry.mode : undefined;
      let expectedSha = typeof entry?.sha256 === 'string' ? entry.sha256 : undefined;
      if (!entry) {
        const baseline = path.join(root, 'dependencies', rel);
        if (io.existsSync(baseline) && io.lstatSync(baseline).isFile()) expectedSha = hash(baseline);
      }
      const reasons = [];
      if (expectedSha && currentSha !== expectedSha) reasons.push('content changed');
      if (expectedMode !== undefined && currentMode !== expectedMode) {
        const writable = (currentMode & 0o022) !== 0 && (expectedMode & 0o022) === 0;
        reasons.push(`mode ${octal(currentMode)} vs ${octal(expectedMode)}${writable ? ' (group/world-writable, e.g. umask 002 rebase)' : ''}`);
      } else if (expectedMode === undefined && (currentMode & 0o022) !== 0) {
        reasons.push(`mode ${octal(currentMode)} vs ${octal(currentMode & ~0o022)} (group/world-writable, e.g. umask 002 rebase)`);
      }
      if (reasons.length) details.push(`${rel} (${reasons.join(', ')})`);
    }
    return details.join('; ');
  } catch (_) { return ''; }
}

function resolveGateToolset({ cwd, toolRoot, fsImpl: io = fs, run = execute, fingerprintImpl = fingerprint,
  discover = discoverInputs, native = nativeClosure, seeds = nativeSeeds, platform = process.platform, arch = process.arch,
  readOnly = false, metricsClock } = {}) {
  assertLinuxProfile(platform, arch);
  cwd = io.realpathSync(cwd);
  const root = toolRoot || defaultToolRoot(cwd, run);
  assertPrivateRoot(root, io);
  if (io.existsSync(path.join(root, 'prepare.lock'))) throw new Error('Toolset preparation is active or interrupted');
  const status = JSON.parse(io.readFileSync(path.join(root, 'ready.json'), 'utf8'));
  if (status.version !== 1 || status.nodeVersion !== NODE_VERSION) throw new Error('Toolset is not ready; prepare explicitly');
  if (JSON.stringify(preparedTools(root, io)) !== JSON.stringify(status.tools || {})) throw new Error('Tool declarations differ from prepared status');
  const source = fingerprintImpl({ inputs: sourceInputs(cwd), allowedRoots: [cwd], limits: LIMITS, fsImpl: io });
  if (source.digest !== status.sourceDigest) {
    const details = describeManifestDrift({ cwd, root, status, io });
    throw new Error(details ? `Toolset manifests changed (${details}); prepare explicitly` : 'Toolset manifests changed; prepare explicitly');
  }
  const captureOptions = { root, cwd, fsImpl: io, run, fingerprintImpl, discover, native, seeds, readOnly };
  if (metricsClock !== undefined) captureOptions.metricsClock = metricsClock;
  const result = captureToolset(captureOptions);
  if (io.existsSync(path.join(root, 'prepare.lock')) || io.readFileSync(path.join(root, 'ready.json'), 'utf8') !== JSON.stringify(status)) {
    throw new Error('Toolset publication changed during capture');
  }
  return result;
}

module.exports = { resolveGateToolset, captureToolset, discoverInputs, browserInputs, pythonInputs, runtimeInputs };
