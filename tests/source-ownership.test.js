'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const acorn = require('acorn');
const {
  APPROVED_PLATFORM_EXECUTABLES,
  EXECUTION_SOURCE_INVENTORY,
  REPOSITORY_OPERATIONAL_TARGETS,
  assertRepositoryOwnedSource,
  assertExecutionSourceInventory,
  operationalDataPathReason,
  createSourceOwnershipDiagnostic
} = require('../lib/source-ownership');
const {
  APPLICATION_EXECUTION_SOURCE_INVENTORY,
  assertApplicationExecutionSourceInventory
} = require('../lib/application-source-ownership');
const { optionValue, main } = require('../scripts/audit-notes-source-ownership');
const { pythonExecutionCalls, pythonExecutionCallsBatch } = require('./source-ownership-python-helpers');

const ROOT = path.resolve(__dirname, '..');
const tempRoots = [];
const DELIVERY_EXECUTION_ALIASES = Object.freeze({
  'scripts/delivery.js': [],
  'scripts/delivery-rehearsal.js': ['execute'],
  'scripts/delivery/cli-process.js': ['spawnSync', 'fork'],
  'scripts/delivery/deploy-image.js': ['nativeExec', 'run'],
  'scripts/delivery/deploy-mounts.js': ['nativeExec'],
  'scripts/delivery/release-plan.js': ['exec'],
  'scripts/delivery/source-operations.js': ['exec'],
  'scripts/delivery/source-journal.js': ['execFileSync'],
  'scripts/delivery/source-supervision-evidence.js': ['execFileSync'],
  'scripts/delivery/source-native-directory-lock.js': ['execFileSync'],
  'scripts/delivery/source-supervision-admission.js': ['execFileSync'],
  'scripts/delivery/source-history-isolation.js': ['execFileSync'],
  'scripts/delivery/source-history-bundle.js': ['spawnSync'],
  'scripts/delivery/source-command.js': ['spawnImpl', 'runImpl'],
  'scripts/local-ci/delivery-preflight-profile.js': ['spawn'],
  'scripts/delivery/source-hook.js': ['exec'],
  'scripts/delivery/change-impact.js': ['execFileSync'],
  'scripts/delivery/delivery-hook-entry.js': [],
  'scripts/delivery/deploy-readiness-docker.js': ['execFilePromisified'],
  'scripts/delivery/admin-anchor.js': ['execFileSync'],
  'scripts/delivery/admin-store.js': ['gitImpl'],
  'scripts/delivery/admin-acceptance-private.js': ['execFileSync', 'spawnSyncImpl'],
  'scripts/delivery/hook-readiness.js': ['run', 'execFileSync'],
  'scripts/delivery/checkout-prepare.js': ['spawnSync', 'execFileSync'],
  'scripts/delivery/release-preview.js': ['exec'],
  'scripts/local-ci/admin-profile.js': ['spawn'],
  'scripts/local-ci/ae02/transport.js': ['execute'],
  'scripts/local-ci/ae03/transport.js': ['execute'],
  'scripts/local-ci/queue/transport.js': ['execute']
});

function tempDir() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'source-ownership-'));
  tempRoots.push(directory);
  return directory;
}

function write(relativePath, content = 'x', root = tempRoots.at(-1)) {
  const filePath = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
  return filePath;
}

function javascriptExecutionCalls(filePath, source = fs.readFileSync(filePath, 'utf8')) {
  const names = new Set([
    'execFile',
    'execFileAsync',
    'execFileAsyncImpl',
    'execFileSyncImpl',
    'spawn',
    'spawnImpl',
    'spawnFunc',
    'spawnSyncImpl',
    'fork'
  ]);
  const relative = path.relative(ROOT, filePath).split(path.sep).join('/');
  for (const name of DELIVERY_EXECUTION_ALIASES[relative] || []) names.add(name);
  // Retain the existing live-call scan and extend local-CI coverage to synchronous
  // adapters. run is an execution alias only in modules importing execute from
  // toolset-profile; full-gate's run callback is orchestration, not a subprocess.
  if (filePath.startsWith(path.join(ROOT, 'scripts/local-ci') + path.sep)) {
    for (const name of ['execFileSync', 'spawnSync', 'execSync', 'execImpl']) names.add(name);
    if (/\brun = execute\b/.test(source)) names.add('run');
    if (/\bfreshPython\b/.test(source)) names.add('freshPython');
    if (/\bfunction freshPython\(/.test(source)) names.add('run');
    if (/\bconst invoke = args => freshPython\(/.test(source)) names.add('invoke');
    if (/\bbootstrap = bootstrapPip\b/.test(source)) names.add('bootstrap');
    if (/\bcheckPlatform = assertCoveragePlatform\b/.test(source)) names.add('checkPlatform');
  }
  if (['schema-import-parser.js', 'schema-version-policy.js'].includes(path.basename(filePath))) {
    names.add('spawnSync');
  }
  if (/\b(?:util\.)?promisify\((?:childProcess\.)?execFile\)\b/.test(source)) {
    names.add('execFilePromisified');
  }
  const ast = acorn.parse(source, {
    ecmaVersion: 'latest',
    sourceType: 'script'
  });
  const calls = [];
  function visit(node, scope = '') {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'FunctionDeclaration') scope = node.id.name;
    const calleeName = node.callee?.type === 'Identifier'
      ? node.callee.name
      : (node.callee?.type === 'LogicalExpression' && node.callee.right?.type === 'Identifier')
        ? node.callee.right.name
        : null;
    if (node.type === 'CallExpression' && calleeName && names.has(calleeName)) {
      // Identical wheel-verification calls in different policy functions are distinct
      // inventory entries. Scope every call in this module, not just known duplicates.
      const prefix = ['python-startup-policy.js', 'node-tests.js'].includes(path.basename(filePath)) ? `${scope}: ` : '';
      calls.push(prefix + source.slice(node.start, node.end));
    }
    if (node.type === 'TemplateLiteral' && node.quasis[0]?.value.cooked.startsWith('#!/bin/sh\n')) {
      // This is executable source generated by preparation, not a filesystem write exemption.
      // Refuse any unrecognized command line/interpolation rather than silently ignoring it.
      const shell = node.quasis.map((quasi, index) => quasi.value.cooked + (node.expressions[index]
        ? '${' + source.slice(node.expressions[index].start, node.expressions[index].end) + '}' : '')).join('');
      for (const line of shell.split('\n').filter(Boolean)) {
        if (line === '#!/bin/sh') calls.push(line);
        else if (line === 'cache=$(/usr/bin/mktemp -d)') calls.push('/usr/bin/mktemp -d');
        else if (line === 'trap \'/bin/rm -rf "$cache"\' EXIT HUP INT TERM') calls.push('/bin/rm -rf "$cache"');
        else if (line === '${quote(privatePython)} -I -B -X "pycache_prefix=$cache" -c ${quote(SNAPSHOT_PYTHON)} "$@"') calls.push('${quote(privatePython)} -I -B -X "pycache_prefix=$cache" -c ${quote(SNAPSHOT_PYTHON)}');
        else if (line === '${quote(privatePython)} -I -B -X "pycache_prefix=$cache" ${name === \'yamllint\' ? \'-m yamllint \' : \'\'}"$@"') calls.push('${quote(privatePython)} -I -B -X "pycache_prefix=$cache" ${name');
        else if (!['set -eu', 'unset PYTHONPATH PYTHONHOME PYTHONSTARTUP', 'export SETUPTOOLS_USE_DISTUTILS=local',
          'export PYTHONNOUSERSITE=1 PYTHONDONTWRITEBYTECODE=1', 'export PYTHONPYCACHEPREFIX="$cache"',
          'if [ -n "${EX02_PYTHON_SNAPSHOT:-}" ] && [ ${quote(name)} != yamllint ]; then', 'else', 'fi'].includes(line)) {
          throw new Error(`Uninventoried generated launcher command: ${line}`);
        }
      }
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(child => visit(child, scope));
      else if (value && typeof value === 'object' && typeof value.type === 'string') visit(value, scope);
    }
  }
  visit(ast);
  return calls;
}

// Python call sites are parsed by the read-only stdlib AST scanner; JavaScript call
// sites by Acorn. Dispatch by suffix so inventory entries can point at either language.
function executionCalls(filePath) {
  return filePath.endsWith('.py') ? pythonExecutionCalls(filePath) : javascriptExecutionCalls(filePath);
}

function walk(directory, predicate, output = []) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const filePath = path.join(directory, entry.name);
    if (entry.isDirectory()) walk(filePath, predicate, output);
    else if (predicate(filePath)) output.push(filePath);
  }
  return output;
}

describe('executable source ownership', () => {
  afterEach(() => {
    while (tempRoots.length) fs.rmSync(tempRoots.pop(), { recursive: true, force: true });
  });

  test('inventories every live child-process call and repository maintenance target', () => {
    const jsFiles = [
      path.join(ROOT, 'server.js'),
      ...['catch_up.js'].filter(file => fs.existsSync(path.join(ROOT, file))).map(file => path.join(ROOT, file)),
      ...walk(path.join(ROOT, 'lib'), file => file.endsWith('.js')),
      ...walk(path.join(ROOT, 'routes'), file => file.endsWith('.js')),
      ...walk(path.join(ROOT, 'scripts'), file => file.endsWith('.js') &&
        !/^check-|^build-/.test(path.basename(file)))
    ];
    const discovered = new Map();
    for (const file of jsFiles) {
      const calls = javascriptExecutionCalls(file);
      const relative = path.relative(ROOT, file).split(path.sep).join('/');
      if (calls.length) discovered.set(relative, calls.length);
      for (const call of calls) {
        const matches = APPLICATION_EXECUTION_SOURCE_INVENTORY.filter(item => item.callsite === relative && call.startsWith(item.invocation));
        if (matches.length !== 1) throw new Error(`Expected one source-ownership entry for ${relative}: ${call}; found ${matches.length}.`);
      }
    }
    const pythonFiles = walk(path.join(ROOT, 'scripts'), file => file.endsWith('.py'));
    pythonExecutionCallsBatch(pythonFiles);
    for (const file of pythonFiles) {
      const calls = pythonExecutionCalls(file);
      const relative = path.relative(ROOT, file).split(path.sep).join('/');
      if (calls.length) discovered.set(relative, calls.length);
      for (const call of calls) {
        expect(APPLICATION_EXECUTION_SOURCE_INVENTORY.filter(item => item.callsite === relative && call.startsWith(item.invocation))).toHaveLength(1);
      }
    }

    const inventoried = new Map();
    for (const item of APPLICATION_EXECUTION_SOURCE_INVENTORY) {
      inventoried.set(item.callsite, (inventoried.get(item.callsite) || 0) + 1);
      const matches = executionCalls(path.join(ROOT, item.callsite)).filter(call => call.startsWith(item.invocation));
      if (matches.length !== 1) throw new Error(`Inventory entry ${item.id} does not match exactly one discovered call; found ${matches.length}.`);
      expect(fs.existsSync(path.join(ROOT, item.source))).toBe(true);
    }
    expect([...discovered.entries()].sort()).toEqual([...inventoried.entries()].sort());
    expect(REPOSITORY_OPERATIONAL_TARGETS.every(target => fs.existsSync(path.join(ROOT, target)))).toBe(true);
    expect(assertApplicationExecutionSourceInventory({
      repositoryRoot: ROOT,
      dataRoots: [path.join(ROOT, 'tests', 'temp_env')],
      path
    })).toBe(true);
    expect(() => assertApplicationExecutionSourceInventory({
      repositoryRoot: ROOT,
      path,
      entries: [{ approvedExecutables: ['unapproved-bin'], source: 'raw_camera_backup/cli.py' }]
    })).toThrow(/Unapproved execution binary/);
  });
  test('delivery entrypoint delegates without launching a direct child', () => {
    expect(javascriptExecutionCalls(path.join(ROOT, 'scripts/delivery.js'))).toEqual([]);
    expect(REPOSITORY_OPERATIONAL_TARGETS).toContain('scripts/delivery.js');
  });
  test('delivery hook entry delegates without launching a direct child', () => {
    expect(javascriptExecutionCalls(path.join(ROOT, 'scripts/delivery/delivery-hook-entry.js'))).toEqual([]);
    expect(REPOSITORY_OPERATIONAL_TARGETS).toContain('scripts/delivery/delivery-hook-entry.js');
  });
  test.each(Object.entries(DELIVERY_EXECUTION_ALIASES).flatMap(([file, aliases]) =>
    (aliases.length ? aliases : ['execFile']).map(alias => [file, alias])))
  ('detects additional uninventoried %s transport calls through %s', (file, alias) => {
    const absolute = path.join(ROOT, file);
    const source = fs.readFileSync(absolute, 'utf8');
    const baseline = javascriptExecutionCalls(absolute, source);
    const injected = `${alias}(unregisteredExecutable, unregisteredArguments)`;
    const discovered = javascriptExecutionCalls(absolute, `${source}\n${injected};\n`);
    expect(discovered).toHaveLength(baseline.length + 1);
    expect(discovered.at(-1)).toBe(injected);
    expect(APPLICATION_EXECUTION_SOURCE_INVENTORY.filter(item => item.callsite === file && injected.startsWith(item.invocation))).toEqual([]);
  });
  test.each(Object.keys(DELIVERY_EXECUTION_ALIASES).filter(file => !['scripts/delivery.js', 'scripts/delivery/delivery-hook-entry.js'].includes(file)))
  ('detects a duplicated existing transport in %s rather than accepting its shared prefix', file => {
    const absolute = path.join(ROOT, file);
    const source = fs.readFileSync(absolute, 'utf8');
    const original = javascriptExecutionCalls(absolute, source)[0];
    const entry = APPLICATION_EXECUTION_SOURCE_INVENTORY.find(item => item.callsite === file && original.startsWith(item.invocation));
    expect(entry).toBeDefined();
    const discovered = javascriptExecutionCalls(absolute, `${source}\n${original};\n`);
    expect(discovered.filter(call => call.startsWith(entry.invocation))).toHaveLength(2);
  });

  test('source-session and historical marker names are metadata exclusions, never executable-source authority', () => {
    expect(operationalDataPathReason('N/.gaia-managed-source.json')).toBe('managed-source-profile');
    expect(operationalDataPathReason('N/.gaia-source.lease')).toBe('managed-source-lease');
    expect(operationalDataPathReason('session/.gaia-source-session.json')).toBe('temporary-source-session');
    expect(operationalDataPathReason('session/.gaia-source-session.lease')).toBe('temporary-source-session-lease');
    const lease = EXECUTION_SOURCE_INVENTORY.find(item => item.id === 'managed-source-flock');
    expect(lease.target).toMatch(/temporary operator-session anchor/);
    expect(APPROVED_PLATFORM_EXECUTABLES.has('flock')).toBe(true);
  });

  test('delivery hardening inventories every new execution boundary without broad adapter exemptions', () => {
    const entries = [
      ['delivery-source-command-child', 'scripts/delivery/source-command.js', ['git', 'gh'], 'approved-platform-executable'],
      ['delivery-source-command-git', 'scripts/delivery/source-command.js', ['git'], 'approved-platform-executable'],
      ['delivery-source-command-fetch-object', 'scripts/delivery/source-command.js', ['git'], 'approved-platform-executable'],
      ['delivery-source-command-gh', 'scripts/delivery/source-command.js', ['gh'], 'approved-platform-executable'],
      ['delivery-source-journal-common-dir', 'scripts/delivery/source-journal.js', ['git'], 'approved-platform-executable'],
      ['delivery-source-supervision-common-dir', 'scripts/delivery/source-supervision-evidence.js', ['git'], 'approved-platform-executable'],
      ['delivery-source-native-directory-lock', 'scripts/delivery/source-native-directory-lock.js', ['flock'], 'approved-platform-executable'],
      ['delivery-source-admission-git-scope', 'scripts/delivery/source-supervision-admission.js', ['git'], 'approved-platform-executable'],
      ['delivery-source-history-fixture-common-dir', 'scripts/delivery/source-history-isolation.js', ['git'], 'approved-platform-executable'],
      ['delivery-source-history-fixture-init', 'scripts/delivery/source-history-isolation.js', ['git'], 'approved-platform-executable'],
      ['delivery-source-history-bundle-rename', 'scripts/delivery/source-history-bundle.js', ['python3'], 'repository-inline-source'],
      ['delivery-source-hook-git', 'scripts/delivery/source-hook.js', ['git'], 'approved-platform-executable'],
      ['delivery-change-impact-git', 'scripts/delivery/change-impact.js', ['git'], 'approved-platform-executable'],
      ['delivery-deploy-readiness-docker', 'scripts/delivery/deploy-readiness-docker.js', ['docker'], 'approved-platform-executable'],
      ['local-ci-delivery-preflight-child', 'scripts/local-ci/delivery-preflight-profile.js', ['node'], 'repository-inline-source'],
      ['local-ci-jest-instrumented-diagnostic', 'scripts/local-ci/node-tests.js', ['node'], 'approved-tool-dependency'],
      ['delivery-admin-anchor-git', 'scripts/delivery/admin-anchor.js', ['git'], 'approved-platform-executable'],
      ['delivery-admin-store-common-dir', 'scripts/delivery/admin-store.js', ['git'], 'approved-platform-executable'],
      ['delivery-admin-private-git-text', 'scripts/delivery/admin-acceptance-private.js', ['git'], 'approved-platform-executable'],
      ['delivery-admin-private-git-buffer', 'scripts/delivery/admin-acceptance-private.js', ['git'], 'approved-platform-executable'],
      ['delivery-admin-availability-transport', 'scripts/delivery/admin-acceptance-private.js', ['git', 'docker'], 'approved-platform-executable'],
      ['delivery-hook-readiness-injected-git', 'scripts/delivery/hook-readiness.js', ['git'], 'approved-platform-executable'],
      ['delivery-hook-readiness-run-git', 'scripts/delivery/hook-readiness.js', ['git'], 'approved-platform-executable'],
      ['delivery-hook-readiness-default-git', 'scripts/delivery/hook-readiness.js', ['git'], 'approved-platform-executable'],
      ['delivery-checkout-hooks-query', 'scripts/delivery/checkout-prepare.js', ['git'], 'approved-platform-executable'],
      ['delivery-checkout-repository-top-level', 'scripts/delivery/checkout-prepare.js', ['git'], 'approved-platform-executable'],
      ['delivery-checkout-repository-git-dir', 'scripts/delivery/checkout-prepare.js', ['git'], 'approved-platform-executable'],
      ['delivery-checkout-repository-common-dir', 'scripts/delivery/checkout-prepare.js', ['git'], 'approved-platform-executable'],
      ['delivery-checkout-config-query', 'scripts/delivery/checkout-prepare.js', ['git'], 'approved-platform-executable'],
      ['delivery-checkout-husky-shell', 'scripts/delivery/checkout-prepare.js', ['sh'], 'approved-platform-executable'],
      ['delivery-checkout-set-hooks-path', 'scripts/delivery/checkout-prepare.js', ['git'], 'approved-platform-executable'],
      ['delivery-release-preview-git-query', 'scripts/delivery/release-preview.js', ['git'], 'approved-platform-executable'],
      ['delivery-release-preview-git-commit-existence', 'scripts/delivery/release-preview.js', ['git'], 'approved-platform-executable'],
      ['delivery-release-preview-target-commit-existence', 'scripts/delivery/release-preview.js', ['git'], 'approved-platform-executable'],
      ['delivery-release-preview-ancestor-query', 'scripts/delivery/release-preview.js', ['git'], 'approved-platform-executable'],
      ['local-ci-admin-profile', 'scripts/local-ci/admin-profile.js', ['git', 'node', 'npm'], 'approved-platform-executable']
    ];
    for (const [id, callsite, approvedExecutables, classification] of entries) {
      const items = EXECUTION_SOURCE_INVENTORY.filter(item => item.id === id);
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ callsite, source: callsite, approvedExecutables, classification });
      expect(REPOSITORY_OPERATIONAL_TARGETS).toContain(callsite);
      expect(javascriptExecutionCalls(path.join(ROOT, callsite)).filter(call => call.startsWith(items[0].invocation))).toHaveLength(1);
    }
    expect(REPOSITORY_OPERATIONAL_TARGETS).toContain('scripts/local-ci/delivery-preflight.js');
    expect(EXECUTION_SOURCE_INVENTORY.find(item => item.id === 'delivery-source-transport').approvedExecutables).toEqual(['git']);
    const directoryLock = EXECUTION_SOURCE_INVENTORY.find(item => item.id === 'delivery-source-native-directory-lock');
    expect(directoryLock.invocation.replace(/\s+/g, ' ')).toBe(
      "execFileSync('/usr/bin/flock', ['--exclusive', '--timeout', '1', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd]");
    const sourceCommandEntries = EXECUTION_SOURCE_INVENTORY.filter(item =>
      ['delivery-source-command-git', 'delivery-source-command-fetch-object'].includes(item.id));
    expect(sourceCommandEntries.map(item => item.invocation)).toEqual([
      "runImpl('/usr/bin/git', args, { cwd, env: sourceEnvironment({ home, control:",
      "runImpl('/usr/bin/git', args, { cwd, env: sourceEnvironment({ home }),"
    ]);
    for (const call of javascriptExecutionCalls(path.join(ROOT, 'scripts/delivery/source-command.js'))
      .filter(call => call.startsWith("runImpl('/usr/bin/git', args,"))) {
      expect(sourceCommandEntries.filter(item => call.startsWith(item.invocation))).toHaveLength(1);
    }
    expect(sourceCommandEntries.find(item => item.id === 'delivery-source-command-git').target)
      .not.toMatch(/fetch/i);
    expect(sourceCommandEntries.find(item => item.id === 'delivery-source-command-fetch-object').target)
      .toMatch(/40-hex.*without tracking refs, tags or FETCH_HEAD writes.*cancellation\/deadline.*hooks disabled/);
    const mountEntry = EXECUTION_SOURCE_INVENTORY.find(item => item.id === 'delivery-deploy-mounts-native');
    expect(mountEntry).toMatchObject({
      callsite: 'scripts/delivery/deploy-mounts.js',
      source: 'scripts/delivery/deploy-mount-metadata.py',
      approvedExecutables: ['python3'],
      classification: 'repository-module'
    });
    expect(REPOSITORY_OPERATIONAL_TARGETS).toContain('scripts/delivery/deploy-mounts.js');
    expect(REPOSITORY_OPERATIONAL_TARGETS).toContain('scripts/delivery/deploy-mount-metadata.py');
    expect(javascriptExecutionCalls(path.join(ROOT, 'scripts/delivery/deploy-mounts.js')).filter(call => call.startsWith(mountEntry.invocation))).toHaveLength(1);
    const file = path.join(ROOT, 'scripts/local-ci/node-tests.js');
    const extra = javascriptExecutionCalls(file, fs.readFileSync(file, 'utf8') +
      '\nfunction unregisteredDiagnostic() { spawn(dynamicExecutable, dynamicArguments); }');
    expect(extra.at(-1)).toBe('unregisteredDiagnostic: spawn(dynamicExecutable, dynamicArguments)');
    expect(EXECUTION_SOURCE_INVENTORY.filter(item => item.callsite === 'scripts/local-ci/node-tests.js' && extra.at(-1).startsWith(item.invocation))).toEqual([]);
  });

  test('candidate Git has one exact fixed-shell umask boundary and approved executable chain', () => {
    const item = EXECUTION_SOURCE_INVENTORY.find(entry => entry.id === 'local-ci-candidate-git');
    expect(item).toMatchObject({
      callsite: 'scripts/local-ci/candidate-inputs.js',
      invocation: "execFileSync('/bin/sh', ['-c', 'umask 022; exec \"$@\"', 'candidate-git', '/usr/bin/git'",
      source: 'scripts/local-ci/candidate-inputs.js',
      approvedExecutables: ['sh', 'git'],
      classification: 'approved-platform-executable'
    });
    expect(item.target).toMatch(/only to the fixed Git child/);
    expect(REPOSITORY_OPERATIONAL_TARGETS).toContain(item.callsite);
    expect(javascriptExecutionCalls(path.join(ROOT, item.callsite))
      .filter(call => call.startsWith(item.invocation))).toHaveLength(1);
    expect(assertExecutionSourceInventory({ repositoryRoot: ROOT, path, inventory: [item], operationalTargets: [] })).toBe(true);
    expect(() => assertExecutionSourceInventory({ repositoryRoot: ROOT, path, inventory: [item],
      operationalTargets: [], dataRoots: [path.join(ROOT, 'scripts/local-ci')] })).toThrow('data root');
  });

  test('rejects unapproved executables and repository sources outside ownership boundaries', () => {
    expect(() => assertRepositoryOwnedSource()).toThrow('required');
    expect(() => assertRepositoryOwnedSource('tool.js', { repositoryRoot: ROOT })).toThrow('required');
    expect(() => assertRepositoryOwnedSource('tool.js', { path })).toThrow('required');
    expect(() => assertRepositoryOwnedSource('../tool.js', { repositoryRoot: ROOT, path })).toThrow('outside');
    expect(() => assertRepositoryOwnedSource('vision/timelapse_quality.py', {
      repositoryRoot: ROOT,
      dataRoots: ['', ROOT],
      path
    })).toThrow('data root');
    expect(assertRepositoryOwnedSource('vision/timelapse_quality.py', {
      repositoryRoot: ROOT,
      dataRoots: [path.join(ROOT, 'unrelated')],
      path
    })).toBe(path.join(ROOT, 'vision', 'timelapse_quality.py'));
    expect(() => assertExecutionSourceInventory({
      repositoryRoot: ROOT,
      path,
      inventory: [{ id: 'bad', executable: 'wget', source: 'server.js' }]
    })).toThrow('Unapproved');
    expect(APPROVED_PLATFORM_EXECUTABLES.has('python3')).toBe(true);
  });
  test('thumbnail execution owns the fixed script, not the decoder package or image data', () => {
    const worker = EXECUTION_SOURCE_INVENTORY.filter(item => item.id === 'media-thumbnail-worker');
    expect(worker).toHaveLength(1);
    expect(worker[0]).toMatchObject({ callsite: 'lib/media-thumbnail-worker.js',
      invocation: "spawn(python, ['-I', '-B', workerPath]", executable: 'python3',
      source: 'scripts/media-thumbnail.py', classification: 'repository-module' });
    expect(worker[0].toolDependencies).toEqual(['Configured Python interpreter and installed Pillow decoder']);
    expect(javascriptExecutionCalls(path.join(ROOT, worker[0].callsite))).toHaveLength(1);
    expect(REPOSITORY_OPERATIONAL_TARGETS).toContain('scripts/media-thumbnail.py');
    const script = fs.readFileSync(path.join(ROOT, worker[0].source), 'utf8');
    // Pillow operations stay inside this worker process, not invented subprocess callsites.
    expect(script).not.toMatch(/\bsubprocess\.(?:run|Popen)\s*\(/);
    expect(operationalDataPathReason('enclosure/photo.jpg')).toBeNull();
    expect(operationalDataPathReason('scripts/media-thumbnail.py')).toBe('operational-scripts');
    expect(() => assertExecutionSourceInventory({ repositoryRoot: ROOT, path,
      inventory: [{ ...worker[0], source: 'data/media-thumbnail.py' }], operationalTargets: [],
      dataRoots: [path.join(ROOT, 'data')] })).toThrow('data root');
  });

  test('toolset packages are dependencies, never repository script targets or data-root exemptions', () => {
    const dependencies = EXECUTION_SOURCE_INVENTORY.filter(item => item.classification === 'approved-tool-dependency' &&
      item.callsite.startsWith('scripts/local-ci/'));
    expect(dependencies.map(item => item.id)).toEqual([
      'local-ci-jest-focused', 'local-ci-jest-instrumented-diagnostic', 'local-ci-jest-config', 'local-ci-jest-tests', 'local-ci-prepared-node-version', 'local-ci-prepare-venv',
      'local-ci-prepare-python-packages', 'local-ci-prepare-python-inventory',
      'local-ci-prepare-node-packages', 'local-ci-prepare-browser', 'local-ci-capture-node-version',
      'local-ci-playwright-install-plan', 'local-ci-pip-wheel-execution'
    ]);
    for (const item of dependencies) {
      expect(item.toolDependencies.length).toBeGreaterThan(0);
      expect(item.source).toMatch(/^scripts\/local-ci\//);
      expect(() => assertExecutionSourceInventory({ repositoryRoot: ROOT, path, inventory: [item],
        operationalTargets: [], dataRoots: [path.join(ROOT, 'scripts')] })).toThrow('data root');
      expect(() => assertExecutionSourceInventory({ repositoryRoot: ROOT, path,
        inventory: [{ ...item, source: '/external/toolset/package.js' }], operationalTargets: [] })).toThrow('outside');
    }
    expect(REPOSITORY_OPERATIONAL_TARGETS).toEqual(expect.arrayContaining([
      'scripts/local-ci/snapshot-runner.js', 'scripts/local-ci/node-tests.js', 'scripts/local-ci/toolset-prepare.js',
      'scripts/local-ci/python-startup-policy.js', 'scripts/local-ci/toolchain-inputs.js', '.husky/install.mjs'
    ]));
    expect(REPOSITORY_OPERATIONAL_TARGETS.some(target => target.includes('node_modules') || target.includes('venv'))).toBe(false);
    expect(new Set(EXECUTION_SOURCE_INVENTORY.map(item => item.id)).size).toBe(EXECUTION_SOURCE_INVENTORY.length);
  });

  test('the restic candidate adapter is inventoried as pinned tooling, not an executable-source exemption', () => {
    const candidates = EXECUTION_SOURCE_INVENTORY.filter(item => item.executable === 'restic');
    expect(candidates).toHaveLength(1);
    const candidate = candidates[0];
    expect(candidate).toMatchObject({
      id: 'manual-b-restic-candidate', callsite: 'lib/backup-engine-restic.js', source: 'lib/backup-engine-restic.js',
      classification: 'approved-tool-dependency', invocation: 'spawnFunc(binaryPath, args'
    });
    const { RESTIC_PINNED_SHA256 } = require('../lib/backup-engine-restic');
    expect(candidate.toolDependencies).toEqual([expect.stringContaining(RESTIC_PINNED_SHA256)]);
    expect(javascriptExecutionCalls(path.join(ROOT, candidate.callsite))).toEqual([expect.stringMatching(/^spawnFunc\(binaryPath, args/)]);
    expect(() => assertExecutionSourceInventory({ repositoryRoot: ROOT, path, inventory: [candidate],
      operationalTargets: [], dataRoots: [path.join(ROOT, 'lib')] })).toThrow('data root');
  });

  test('execution scanner exposes new Python adapter calls and rejects uninventoried launcher commands', () => {
    const file = path.join(ROOT, 'scripts/local-ci/toolset-prepare.js');
    const source = fs.readFileSync(file, 'utf8');
    const calls = javascriptExecutionCalls(file);
    expect(calls.filter(call => call.startsWith('freshPython('))).toHaveLength(4);
    expect(calls).toEqual(expect.arrayContaining(['#!/bin/sh', '/usr/bin/mktemp -d', '/bin/rm -rf "$cache"',
      '${quote(privatePython)} -I -B -X "pycache_prefix=$cache" -c ${quote(SNAPSHOT_PYTHON)}',
      '${quote(privatePython)} -I -B -X "pycache_prefix=$cache" ${name']));
    expect(() => javascriptExecutionCalls(file, source.replace('${quote(SNAPSHOT_PYTHON)}', '${quote(UNREVIEWED_PYTHON)}'))).toThrow(/Uninventoried/);
    expect(() => javascriptExecutionCalls(file, source.replace('cache=$(/usr/bin/mktemp -d)', 'cache=$(/tmp/untrusted-tool)'))).toThrow(/Uninventoried/);
    const extra = javascriptExecutionCalls(file, source + '\nfreshPython(root, executable, ["unexpected"], options);');
    expect(extra).toHaveLength(calls.length + 1);
    expect(EXECUTION_SOURCE_INVENTORY.filter(item => extra.at(-1).startsWith(item.invocation))).toEqual([]);
    expect(javascriptExecutionCalls(path.join(ROOT, 'scripts/local-ci/node-tests.js')).filter(call => call.includes('spawn('))).toHaveLength(4);
    expect(javascriptExecutionCalls(path.join(ROOT, 'scripts/local-ci/node-tests.js')).some(call => call.startsWith('runInstrumentedDiagnostic: '))).toBe(true);
    expect(javascriptExecutionCalls(path.join(ROOT, 'scripts/local-ci/node-tests.js')).some(call => call.startsWith('runFocusedDiagnostic: '))).toBe(true);
    expect(javascriptExecutionCalls(path.join(ROOT, 'scripts/local-ci/node-tests.js')).some(call => call.startsWith('runNodeTests: '))).toBe(true);
    expect(javascriptExecutionCalls(path.join(ROOT, 'scripts/local-ci/snapshot-process.js')).filter(call => call.startsWith('spawn('))).toHaveLength(1);
    const policy = javascriptExecutionCalls(path.join(ROOT, 'scripts/local-ci/python-startup-policy.js'));
    expect(policy.filter(call => call.includes('VERIFY_INSTALLED, site, archive]'))).toHaveLength(2);
    expect(policy.some(call => call.startsWith('admitSetuptools: '))).toBe(true);
    expect(policy.some(call => call.startsWith('admitCoverage: '))).toBe(true);
  });

  test('qualification python execution binds four callsites to repository-scoped records', () => {
    const ids = [
      'ts00-qualification-worker-spawn',
      'ts00-video-tool-version',
      'ts00-video-encode',
      'ts00-video-probe'
    ];
    const items = EXECUTION_SOURCE_INVENTORY.filter(item => ids.includes(item.id));
    expect(items).toHaveLength(4);
    expect(items.map(item => item.id).sort()).toEqual([...ids].sort());

    for (const item of items) {
      // Source is the repository dispatcher file, never an installed binary.
      expect(item.source).toMatch(/^scripts\//);
      expect(fs.existsSync(path.join(ROOT, item.source))).toBe(true);
      for (const executable of item.approvedExecutables || [item.executable]) {
        expect(APPROVED_PLATFORM_EXECUTABLES.has(executable)).toBe(true);
      }
    }

    const worker = items.find(item => item.id === 'ts00-qualification-worker-spawn');
    expect(worker).toMatchObject({
      callsite: 'scripts/timelapse_stabilization_qualification.py',
      invocation: 'QualificationRunner.spawn_worker: subprocess.Popen(',
      executable: 'python3',
      source: 'scripts/timelapse_stabilization_qualification.py',
      classification: 'repository-module'
    });

    // ffprobe is an approved qualification-only trusted tool, never a request-selected command.
    const probe = items.find(item => item.id === 'ts00-video-probe');
    expect(probe).toMatchObject({ executable: 'ffprobe', source: 'scripts/ts00_video.py',
      classification: 'approved-platform-executable' });
    expect(probe.target).toMatch(/never executes candidate code or request-selected commands/);
    expect(APPROVED_PLATFORM_EXECUTABLES.has('ffprobe')).toBe(true);

    const toolVersion = items.find(item => item.id === 'ts00-video-tool-version');
    expect(toolVersion.approvedExecutables).toEqual(['ffmpeg', 'ffprobe']);

    // Each inventoried invocation binds to exactly one discovered Python call site.
    const videoCalls = pythonExecutionCalls(path.join(ROOT, 'scripts/ts00_video.py'));
    expect(videoCalls.filter(call => call.startsWith('get_tool_version: subprocess.run('))).toHaveLength(1);
    expect(videoCalls.filter(call => call.startsWith('run_ffmpeg_encode: subprocess.Popen('))).toHaveLength(1);
    expect(videoCalls.filter(call => call.startsWith('probe_video_file: subprocess.Popen('))).toHaveLength(1);
    const qualCalls = pythonExecutionCalls(path.join(ROOT, 'scripts/timelapse_stabilization_qualification.py'));
    expect(qualCalls.filter(call => call.startsWith('QualificationRunner.spawn_worker: subprocess.Popen(')))
      .toHaveLength(1);

    expect(REPOSITORY_OPERATIONAL_TARGETS).toEqual(expect.arrayContaining([
      'scripts/timelapse_stabilization_qualification.py',
      'scripts/ts00_io.py',
      'scripts/ts00_video.py',
      'scripts/ts00_worker.py'
    ]));
  });

  test('fixed native diagnostic delegate inventories its Python fork and exact Node replacement', () => {
    const callsite = 'scripts/local-ci/native-diagnostic-delegate.py';
    const records = EXECUTION_SOURCE_INVENTORY.filter(item => item.callsite === callsite);
    expect(records).toHaveLength(2);
    expect(records.find(item => item.id === 'local-ci-native-diagnostic-delegate-fork')).toMatchObject({
      invocation: 'run: os.fork()', executable: 'python3', source: callsite, classification: 'repository-module'
    });
    expect(records.find(item => item.id === 'local-ci-native-diagnostic-delegate-node')).toMatchObject({
      invocation: 'run: os.execve(node, [node, runner_path, "diagnostic-native-closeout-v2"], dict(os.environ))',
      executable: 'node', source: 'scripts/local-ci/snapshot-runner.js', classification: 'repository-module'
    });
    const bridge = EXECUTION_SOURCE_INVENTORY.find(item => item.id === 'local-ci-native-diagnostic-delegate');
    expect(bridge).toMatchObject({ callsite: 'scripts/local-ci/native-diagnostic-delegate-transport.js',
      source: callsite, executable: 'python3', classification: 'repository-module' });
    const file = path.join(ROOT, callsite), source = fs.readFileSync(file, 'utf8');
    const calls = pythonExecutionCalls(file, source);
    expect(calls).toHaveLength(2);
    for (const item of records) expect(calls.filter(call => call.startsWith(item.invocation))).toHaveLength(1);
    for (const expression of ['os.fork()', 'os.execve(node, [node, runner_path, "diagnostic-native-closeout-v2"], dict(os.environ))']) {
      const indent = expression === 'os.fork()' ? '    ' : '            ';
      const duplicate = source.replace(expression, `${expression}\n${indent}${expression}`);
      const duplicateCalls = pythonExecutionCalls(file, duplicate);
      const entry = records.find(item => item.invocation === `run: ${expression}`);
      expect(duplicateCalls.filter(call => call.startsWith(entry.invocation))).toHaveLength(2);
      const extra = pythonExecutionCalls(file, `${source}\ndef unexpected():\n    ${expression}\n`);
      const unmatched = extra.find(call => call.startsWith(`unexpected: ${expression}`));
      expect(unmatched).toBeDefined();
      expect(records.filter(item => unmatched.startsWith(item.invocation))).toHaveLength(0);
    }
  });

  test('controlled tools inventory mirror, flake runner, schema python AST parsers, and portable receipts', () => {
    expect(APPROVED_PLATFORM_EXECUTABLES.has('bwrap')).toBe(true);

    const bwrap = EXECUTION_SOURCE_INVENTORY.find(item => item.id === 'mirror-sandbox-bwrap');
    expect(bwrap).toMatchObject({
      callsite: 'scripts/mirror-sandbox.js',
      executable: 'bwrap',
      classification: 'approved-platform-executable'
    });

    const proxy = EXECUTION_SOURCE_INVENTORY.find(item => item.id === 'mirror-server-proxy');
    expect(proxy).toMatchObject({
      callsite: 'scripts/mirror-server.js',
      source: 'scripts/mirror-proxy.js',
      executable: 'node',
      classification: 'repository-module'
    });

    const flake = EXECUTION_SOURCE_INVENTORY.find(item => item.id === 'native-flake-runner');
    expect(flake).toMatchObject({
      callsite: 'scripts/detect-flaky-tests.js',
      approvedExecutables: ['npx', 'python3'],
      classification: 'approved-platform-executable'
    });

    const schemaAst = EXECUTION_SOURCE_INVENTORY.find(item => item.id === 'schema-import-parser-python-ast');
    expect(schemaAst).toMatchObject({
      callsite: 'scripts/schema-import-parser.js',
      executable: 'python3',
      classification: 'repository-inline-source'
    });

    const schemaSelector = EXECUTION_SOURCE_INVENTORY.find(item => item.id === 'schema-version-policy-admission-parser');
    expect(schemaSelector).toMatchObject({
      callsite: 'scripts/schema-version-policy.js',
      executable: 'python3',
      classification: 'repository-inline-source'
    });

    const receiptGit = EXECUTION_SOURCE_INVENTORY.find(item => item.id === 'local-ci-portable-receipt-git');
    expect(receiptGit).toMatchObject({
      callsite: 'scripts/local-ci/portable-receipt.js',
      executable: 'git',
      classification: 'approved-platform-executable'
    });
  });

  test('python AST scanner resolves nested scopes uniquely without executing parsed code', () => {
    const sentinel = path.join(tempDir(), 'executed');
    const source = [
      'import subprocess',
      'def outer():',
      '    subprocess.run(["a"])',
      '    def inner():',
      '        subprocess.Popen(["b"])',
      '    return inner',
      'class Handler:',
      '    def handle(self):',
      '        subprocess.check_output(["c"])',
      `open(${JSON.stringify(sentinel)}, "w").write("pwned")`
    ].join('\n');

    const calls = pythonExecutionCalls('synthetic_nested.py', source);
    expect(calls).toHaveLength(3);
    expect(calls.filter(call => call.startsWith('outer: subprocess.run('))).toHaveLength(1);
    expect(calls.filter(call => call.startsWith('outer.inner: subprocess.Popen('))).toHaveLength(1);
    expect(calls.filter(call => call.startsWith('Handler.handle: subprocess.check_output('))).toHaveLength(1);
    // Parsed source is never executed: the top-level write must not have run.
    expect(fs.existsSync(sentinel)).toBe(false);

    // A new unexpected Python call is discovered and matches no inventory entry.
    const extended = pythonExecutionCalls('synthetic_nested.py', `${source}\ndef extra():\n    subprocess.call(["d"])\n`);
    expect(extended).toHaveLength(4);
    expect(extended.filter(call => call.startsWith('extra: subprocess.call('))).toHaveLength(1);
    expect(EXECUTION_SOURCE_INVENTORY.filter(item => extended.at(-1).startsWith(item.invocation))).toEqual([]);
  });

  test('private image and snapshot data are never executable-source exemptions', () => {
    const dataDir = tempDir();
    const snapshot = write('snapshots/frame.png', 'png', dataDir);
    expect(() => assertRepositoryOwnedSource(snapshot, {
      repositoryRoot: dataDir,
      dataRoots: [path.join(dataDir, 'snapshots')],
      path
    })).toThrow('data root');
    // No extension-based carve-out: an image below a repository data root is rejected too.
    expect(() => assertRepositoryOwnedSource('data/snapshots/frame.png', {
      repositoryRoot: ROOT,
      dataRoots: [path.join(ROOT, 'data')],
      path
    })).toThrow('data root');
    expect(() => assertExecutionSourceInventory({
      repositoryRoot: ROOT,
      path,
      operationalTargets: [],
      inventory: [{ id: 'unowned-snapshot', executable: 'ffprobe', source: 'data/snapshots/frame.png' }],
      dataRoots: [path.join(ROOT, 'data')]
    })).toThrow('data root');
  });

  test('classifies operational data paths without treating keeper data as code', () => {
    expect(operationalDataPathReason()).toBeNull();
    expect(operationalDataPathReason('primary/scripts/tool.py')).toBe('operational-scripts');
    expect(operationalDataPathReason('primary\\VENV\\pyvenv.cfg')).toBe('virtualenv');
    expect(operationalDataPathReason('primary/custom-environment/pyvenv.cfg')).toBe('virtualenv');
    expect(operationalDataPathReason('primary/tests/case.json')).toBe('operational-tests');
    expect(operationalDataPathReason('primary/tool.py')).toBe('executable-source');
    expect(operationalDataPathReason('primary/cache/data.bin')).toBe('cache');
    expect(operationalDataPathReason('primary/enclosure_baseline.json.mutation-lock/owner.json')).toBe('baseline-mutation-lock');
    expect(operationalDataPathReason('primary/enclosure_baseline.json.mutation-lock.stale-token/owner.json')).toBe('baseline-mutation-lock');
    expect(operationalDataPathReason('primary/enclosure_baseline.json.mutation-lock.releasing-token/owner.json')).toBe('baseline-mutation-lock');
    expect(operationalDataPathReason('primary/observations/day.jsonl')).toBeNull();
  });

  test('diagnostic reports scoped legacy artifacts and never deletes them', () => {
    const root = tempDir();
    write('scripts/analyze.py');
    write('scripts/test_flow.py');
    write('primary/helper.js');
    write('.venv/pyvenv.cfg');
    write('custom-environment/pyvenv.cfg');
    write('__pycache__/tool.pyc');
    write('.pytest_cache/state');
    const external = write('external.py');
    fs.symlinkSync(external, path.join(root, 'linked.py'));

    const report = createSourceOwnershipDiagnostic({ fs, path }).auditNotesRoot(root);
    expect(report).toMatchObject({
      scope: root,
      exists: true,
      clean: false,
      automatic_deletion: false
    });
    expect(report.findings.executable_source).toEqual([
      'external.py',
      'primary/helper.js',
      'scripts/analyze.py',
      'scripts/test_flow.py'
    ]);
    expect(report.findings.tests).toEqual(['scripts/test_flow.py']);
    expect(report.findings.virtualenvs).toEqual(['.venv', 'custom-environment/pyvenv.cfg']);
    expect(report.findings.bytecode).toEqual(['__pycache__']);
    expect(report.findings.tool_caches).toEqual(['.pytest_cache']);
    expect(fs.existsSync(path.join(root, 'scripts', 'analyze.py'))).toBe(true);

    const clean = tempDir();
    write('terrariums.json', '{"terrariums":[]}', clean);
    expect(createSourceOwnershipDiagnostic({ fs, path }).auditNotesRoot(clean).clean).toBe(true);
    expect(createSourceOwnershipDiagnostic({ fs, path }).auditNotesRoot(path.join(clean, 'missing')))
      .toMatchObject({ exists: false, clean: true, automatic_deletion: false });
  });

  test('standalone diagnostic requires explicit scope and reports clean or finding exits', () => {
    const messages = [];
    const logger = {
      log: value => messages.push(value),
      error: value => messages.push(value)
    };
    expect(optionValue(['--notes-dir', '/notes'], '--notes-dir')).toBe('/notes');
    expect(optionValue([], '--notes-dir')).toBeNull();
    expect(main({ argv: [], env: {}, logger })).toBe(2);

    const clean = tempDir();
    expect(main({ argv: [], env: { NOTES_DIR: clean }, logger })).toBe(0);
    write('maintenance.sh', '#!/bin/sh\n', clean);
    expect(main({
      argv: ['--notes-dir', clean],
      env: { NOTES_DIR: path.join(clean, 'ignored') },
      logger
    })).toBe(1);
    expect(JSON.parse(messages.at(-1))).toMatchObject({
      scope: clean,
      clean: false,
      automatic_deletion: false
    });
  });
});
