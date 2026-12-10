'use strict';

const path = require('path');
const crypto = require('crypto');
const { builtinModules } = require('module');
const { domainHash } = require('./project-closeout-store');
const objectValues = Object.values;
const arrayIsArray = Array.isArray;

const CHECKER_ROOTS = Object.freeze([
  'scripts/check-project-docs.js',
  'scripts/check-docs-size.js',
  'scripts/check-design-drift.js',
  'scripts/check-baseline-frozen.js',
  'scripts/build-html.js',
  'scripts/release-ci/check-evergreen-rename.js',
  'scripts/release-ci/evergreen-rename-manifest.js',
  'scripts/delivery.js',
  'scripts/delivery/cli.js',
  'scripts/delivery/cli-args.js',
  'scripts/delivery/cli-inputs.js',
  'scripts/delivery/cli-worker.js',
  'scripts/delivery/cli-results.js',
  'scripts/delivery/cli-process.js',
  'scripts/delivery/project-closeout-policy.js',
  'scripts/delivery/project-closeout-store.js',
  'scripts/delivery/project-closeout-qualification.js',
  'scripts/delivery/project-closeout-dependencies.js',
  'scripts/delivery/project-closeout-profile.js',
  'scripts/delivery/project-closeout-acceptance.js',
  'scripts/delivery/admin-change-policy.js',
  'scripts/delivery/admin-store-private.js',
  'scripts/delivery/admin-store.js',
  'scripts/delivery/admin-anchor.js',
  'scripts/delivery/source-acceptance.js',
  'scripts/delivery/source-hook.js',
  'scripts/delivery/delivery-hook-entry.js',
  'scripts/delivery/review-package.js',
  'scripts/delivery/source-operations.js',
  'scripts/delivery/source-lifecycle.js',
  'scripts/delivery/source-journal.js',
  'scripts/delivery/source-local-review.js',
  'scripts/delivery/source-state.js',
  'scripts/delivery/source-errors.js',
  'scripts/delivery/source-command.js',
  'scripts/delivery/source-tools.js',
  'scripts/delivery/source-reconcile.js',
  'scripts/delivery/readonly-remote.js',
  'scripts/delivery/deploy-probe.js',
  'scripts/delivery/deploy-sqlite-snapshot.js',
  'scripts/delivery/deploy-probe-semantics.js',
  'scripts/evergreen/startup-probe.js',
  'scripts/evergreen/baseline-markdown-renderer.js',
  'scripts/local-ci/pre-push.js',
  'scripts/local-ci/commit-checks.js',
  'scripts/local-ci/push-context-checks.js',
  'scripts/local-ci/hook-environment.js',
  'scripts/local-ci/admin-profile.js',
  'scripts/local-ci/snapshot-process.js',
  'scripts/local-ci/snapshot-runner.js',
  'scripts/local-ci/candidate-inputs.js',
  'scripts/local-ci/candidate-snapshot.js',
  'scripts/local-ci/command-manifest.js',
  'scripts/local-ci/delivery-supervision.js',
  'scripts/local-ci/lane-runner.js',
  'scripts/local-ci/scratch-env.js',
  'scripts/local-ci/toolset-prepare.js',
  '.docs-size-baseline.json',
  '.gitignore',
  '.filesize-baseline.json',
  '.knip-baseline.json',
  '.complexity-baseline.json',
  '.markdownlint-cli2.jsonc',
  '.husky/pre-commit',
  '.husky/pre-push',
  '.husky/install.mjs',
  'package.json',
  'package-lock.json',
  'docker-compose.yml',
  'docker-compose.internal.yml',
  'docker-compose.sensor-recovery.yml',
  'lib/app-data-format-marker-core.js'
]);

const OPTIONAL_CONFIG_PATH = '.npmrc';
const RUNTIME_HELPERS = Object.freeze(['deploy-sqlite-snapshot.js', 'deploy-probe-semantics.js']);
const HELPER_IMPORTS = Object.freeze(['fs', 'path', 'os', 'crypto', 'node:fs', 'node:path', 'node:os', 'node:crypto', 'node:util']);
const INLINE_DEPENDENCIES = Object.freeze([
  { specifier: 'fs', repositoryPath: null },
  { specifier: 'crypto', repositoryPath: null },
  { specifier: 'path', repositoryPath: null },
  { specifier: 'os', repositoryPath: null },
  { specifier: 'module', repositoryPath: null },
  { specifier: 'node:util', repositoryPath: null },
  { specifier: './scripts/evergreen/startup-probe', repositoryPath: 'scripts/evergreen/startup-probe.js' },
  { specifier: './lib/app-data-format-marker-core', repositoryPath: 'lib/app-data-format-marker-core.js' },
  { specifier: './scripts/evergreen/baseline-markdown-renderer', repositoryPath: 'scripts/evergreen/baseline-markdown-renderer.js' },
  { specifier: 'better-sqlite3', repositoryPath: null }
]);
const BUILTINS = new Set(builtinModules.flatMap(name => [name, `node:${name}`]));
const DEPENDENCY_SECTIONS = Object.freeze(['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']);

function fail(message) {
  throw new Error(message || 'A checker dependency is not statically closed.');
}

function sortedTree(treeOutput) {
  if (typeof treeOutput !== 'string') fail('Git checker manifest is unavailable.');
  const entries = [];
  for (const raw of treeOutput.split('\0').filter(Boolean)) {
    const match = /^(\d+) (\w+) ([a-f0-9]{40})\t([\s\S]+)$/.exec(raw);
    if (!match) fail('Git checker manifest is malformed.');
    const [, mode, type, oid, file] = match;
    if (!['100644', '100755', '120000', '160000'].includes(mode)) fail('Git checker manifest contains an unsafe mode.');
    entries.push({ path: file, mode, type, oid });
  }
  if (new Set(entries.map(entry => entry.path)).size !== entries.length) fail('Git checker manifest has duplicate paths.');
  return new Map(entries.map(entry => [entry.path, entry]));
}

function readBlobText(git, entry) {
  const bytes = git.buffer(['cat-file', 'blob', entry.oid]);
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) fail('Checker source is not valid UTF-8.');
  return text;
}

function loadAcorn() {
  try { return require('acorn'); }
  catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND' || !error.message.startsWith("Cannot find module 'acorn'")) throw error;
    throw Object.assign(new Error('Required parser dependency "acorn" is unavailable; run from a checkout with installed dependencies or inside the prepared private toolset.'),
      { code: 'PREREQUISITE_ACORN_UNAVAILABLE' });
  }
}

function parseAst(source, file) {
  const acorn = loadAcorn();
  const options = { ecmaVersion: 'latest', allowHashBang: true };
  const preferred = file.endsWith('.mjs') ? 'module' : 'script';
  for (const sourceType of [preferred, preferred === 'module' ? 'script' : 'module']) {
    try { return acorn.parse(source, { ...options, sourceType }); }
    catch (_) { /* Try the other syntax goal before refusing. */ }
  }
  fail(`Checker source cannot be parsed for dependencies: ${file}`);
}

function memberName(node) {
  if (node?.type !== 'MemberExpression') return null;
  if (!node.computed && node.property?.type === 'Identifier') return node.property.name;
  if (node.computed && node.property?.type === 'Literal' && typeof node.property.value === 'string') return node.property.value;
  if (node.computed && node.property?.type === 'TemplateLiteral' && !node.property.expressions.length) {
    return node.property.quasis[0]?.value?.cooked ?? null;
  }
  return null;
}

function isRequireFunction(node) {
  return node?.type === 'Identifier' && node.name === 'require' ||
    node?.type === 'MemberExpression' && node.object?.type === 'Identifier' && node.object.name === 'module' &&
      memberName(node) === 'require';
}

function isImportMetaResolve(node) {
  return node?.type === 'MemberExpression' && memberName(node) === 'resolve' &&
    node.object?.type === 'MetaProperty' && node.object.meta?.name === 'import' && node.object.property?.name === 'meta';
}
function isRequireResolver(node) {
  return node?.type === 'MemberExpression' && memberName(node) === 'resolve' && isRequireFunction(node.object);
}

function staticSpecifier(node) {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0 && node.quasis.length === 1) {
    return node.quasis[0].value.cooked;
  }
  fail('Checker uses a dynamic module dependency.');
}

function parseScriptDependencies(source, file = 'checker.js') {
  return dependencyListFromAst(parseAst(source, file));
}

function dependencyListFromAst(ast) {
  const dependencies = [];
  const add = (specifier, kind) => {
    if (typeof specifier !== 'string' || !specifier || specifier.includes('\0')) fail('Checker module specifier is malformed.');
    dependencies.push({ specifier, kind });
  };
  function visit(node) {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'ImportDeclaration' || node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') {
      if (node.source) add(staticSpecifier(node.source), 'import');
    } else if (node.type === 'ImportExpression') {
      add(staticSpecifier(node.source), 'import');
    } else if (node.type === 'CallExpression') {
      const callee = node.callee;
      if (callee?.type === 'Import') {
        if (node.arguments.length !== 1) fail('Checker uses an unsupported dynamic import form.');
        add(staticSpecifier(node.arguments[0]), 'import');
      } else if (isRequireFunction(callee)) {
        if (node.arguments.length !== 1) fail('Checker uses a noncanonical require call.');
        add(staticSpecifier(node.arguments[0]), 'require');
      } else if (isRequireResolver(callee)) {
        if (node.arguments.length !== 1) fail('Checker uses a noncanonical require.resolve call.');
        add(staticSpecifier(node.arguments[0]), 'resolve');
      } else if (isImportMetaResolve(callee)) {
        if (node.arguments.length !== 1) fail('Checker uses a noncanonical import.meta.resolve call.');
        add(staticSpecifier(node.arguments[0]), 'import');
      } else if ((callee?.type === 'Identifier' && ['createRequire', 'requireModule'].includes(callee.name)) ||
          (callee?.type === 'MemberExpression' && memberName(callee) === 'createRequire')) {
        fail('Checker uses an unsupported dynamic module loader.');
      } else if (callee?.type === 'MemberExpression' && memberName(callee) === 'require') {
        fail('Checker uses an unsupported require member form.');
      } else if (callee?.type === 'MemberExpression' && callee.object?.type === 'Identifier' &&
          callee.object.name === 'module' && callee.computed) {
        fail('Checker uses a computed dynamic module loader.');
      }
    } else if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier' &&
        ['createRequire', 'requireModule'].includes(node.id.name)) {
      fail('Checker aliases an unsupported dynamic module loader.');
    } else if (node.type === 'VariableDeclarator' && (isRequireFunction(node.init) || isRequireResolver(node.init) ||
        memberName(node.init) === 'require')) {
      fail('Checker aliases require through an unsupported module loader.');
    } else if (node.type === 'AssignmentExpression' &&
        (node.left?.type === 'Identifier' && node.left.name === 'require' || isRequireFunction(node.right) ||
          isRequireResolver(node.right) || memberName(node.right) === 'require')) {
      fail('Checker replaces the module loader dynamically.');
    }
    for (const value of objectValues(node)) {
      if (arrayIsArray(value)) value.forEach(child => { if (child && typeof child.type === 'string') visit(child); });
      else if (value && typeof value.type === 'string') visit(value);
    }
  }
  visit(ast);
  return dependencies;
}

function parseGeneratedDependencies(source, ast) {
  const literalImports = [], dynamicImports = [];
  function inspectText(text) {
    const pattern = /\brequire\s*\(\s*(?:(['"])([^'"\\]*)\1|([A-Za-z_$][A-Za-z0-9_$]*))\s*\)/g;
    for (const match of text.matchAll(pattern)) {
      if (match[3]) dynamicImports.push(match[3]);
      else literalImports.push(match[2]);
    }
    if (/\bimport\s*(?:\(|\.)/.test(text)) fail('Generated checker source contains an unlisted import form.');
  }
  function visit(node) {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'Literal' && typeof node.value === 'string') inspectText(node.value);
    if (node.type === 'TemplateElement') inspectText(node.value?.cooked || '');
    for (const value of objectValues(node)) {
      if (arrayIsArray(value)) value.forEach(child => { if (child && typeof child.type === 'string') visit(child); });
      else if (value && typeof value.type === 'string') visit(value);
    }
  }
  visit(ast);
  const expected = INLINE_DEPENDENCIES.map(item => item.specifier).sort();
  if (literalImports.sort().join('\0') !== expected.join('\0') ||
      dynamicImports.length !== 1 || dynamicImports[0] !== 'specifier' ||
      !source.includes('helperModule.require=specifier=>{if(HELPER_IMPORTS.includes(specifier))return require(specifier);throw Error(\'Unsupported fixed helper dependency\');}')) {
    fail('Generated deployment checker imports differ from their fixed inventory.');
  }
  const helperArray = findArrayInitializer(ast, 'HELPER_IMPORTS');
  if (!helperArray || helperArray.map(item => item.value).join('\0') !== HELPER_IMPORTS.join('\0')) {
    fail('Generated deployment helper import allowlist differs from its fixed inventory.');
  }
  const runtimeHelpers = findArrayInitializer(ast, 'RUNTIME_HELPERS');
  if (!runtimeHelpers || runtimeHelpers.map(item => item.value).join('\0') !== RUNTIME_HELPERS.join('\0')) {
    fail('Raw deployment helper inventory differs from its fixed source list.');
  }
  return INLINE_DEPENDENCIES;
}

function findArrayInitializer(ast, name) {
  let result = null;
  function visit(node) {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier' && node.id.name === name) {
      if (node.init?.type !== 'ArrayExpression' || node.init.elements.some(item => item?.type !== 'Literal' || typeof item.value !== 'string')) {
        fail(`Checker ${name} inventory is not a fixed string array.`);
      }
      result = node.init.elements;
    }
    for (const value of objectValues(node)) {
      if (arrayIsArray(value)) value.forEach(child => { if (child && typeof child.type === 'string') visit(child); });
      else if (value && typeof value.type === 'string') visit(value);
    }
  }
  visit(ast);
  return result;
}

function packageName(specifier) {
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : null;
  }
  return specifier.split('/')[0] || null;
}

function parsePackageManifests(manifest, git) {
  const readJson = file => {
    const entry = manifest.get(file);
    if (!entry || !['100644', '100755'].includes(entry.mode) || entry.type !== 'blob') {
      fail(`Pinned checker dependency manifest is missing or unsafe: ${file}`);
    }
    let value;
    try { value = JSON.parse(readBlobText(git, entry)); }
    catch (_) { fail(`Pinned checker dependency manifest is malformed: ${file}`); }
    return value;
  };
  const packageJson = readJson('package.json'), lock = readJson('package-lock.json');
  if (!packageJson || typeof packageJson !== 'object' || !lock || typeof lock !== 'object' ||
      !lock.packages || typeof lock.packages !== 'object' || !lock.packages['']) {
    fail('Pinned checker package manifest is incomplete.');
  }
  return { packageJson, lockRoot: lock.packages[''], packages: lock.packages };
}

function isBuiltin(specifier) {
  if (BUILTINS.has(specifier)) return true;
  return specifier.startsWith('node:') && BUILTINS.has(specifier.slice(5));
}

function validateExternal(specifier, pinned) {
  if (isBuiltin(specifier)) return;
  if (path.posix.isAbsolute(specifier) || /^[A-Za-z]:[\\/]/.test(specifier) || specifier.includes('\\') ||
      specifier.startsWith('file:') || specifier.startsWith('#')) fail('Checker uses an absolute or unsupported external module path.');
  const name = packageName(specifier);
  if (!name || !/^(?:@[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+|[A-Za-z0-9_.-]+)$/.test(name)) {
    fail('Checker external package specifier is not a fixed package name.');
  }
  const direct = DEPENDENCY_SECTIONS.some(section => pinned.packageJson[section]?.[name] !== undefined &&
    pinned.lockRoot[section]?.[name] === pinned.packageJson[section][name]);
  const record = pinned.packages[`node_modules/${name}`];
  if (!direct || !record || typeof record.version !== 'string' ||
      typeof record.integrity !== 'string' && typeof record.resolved !== 'string') {
    fail(`Checker external package is not in the pinned dependency manifest: ${name}`);
  }
  // The committed manifest/lock pins the package selection; the current installed package bytes
  // are separately bound by the closeout candidate's controlled dependencyDigest.
}

function validateSpecifier(specifier) {
  if (typeof specifier !== 'string' || !specifier || specifier.includes('\0') || specifier.includes('\\') ||
      path.posix.isAbsolute(specifier) || /^[A-Za-z]:[\\/]/.test(specifier) || specifier.startsWith('file:')) {
    fail('Checker dependency uses an absolute or unsafe path.');
  }
}

function resolveRelativeModule(fromFile, specifier, kind, manifest) {
  validateSpecifier(specifier);
  if (!/^(?:\.\.?)(?:\/|$)/.test(specifier)) return null;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), specifier));
  if (base === '..' || base.startsWith('../') || base.startsWith('/')) fail('Checker dependency escapes the repository.');
  const candidates = kind === 'import'
    ? [base]
    : path.posix.extname(base) ? [base] : [base, `${base}.js`, `${base}.cjs`, `${base}.mjs`, `${base}.json`, `${base}.node`,
      `${base}/index.js`, `${base}/index.cjs`, `${base}/index.mjs`, `${base}/index.json`, `${base}/index.node`];
  const resolved = candidates.find(file => manifest.has(file));
  if (!resolved) fail('Checker source imports a missing repository module.');
  return resolved;
}

function readOptionalConfig(manifest) {
  const entry = manifest.get(OPTIONAL_CONFIG_PATH);
  if (!entry) return { path: OPTIONAL_CONFIG_PATH, present: false };
  if (!['100644', '100755'].includes(entry.mode) || entry.type !== 'blob' || !/^[a-f0-9]{40}$/.test(entry.oid)) {
    fail('Project .npmrc checker configuration has an unsafe Git mode or type.');
  }
  return { path: OPTIONAL_CONFIG_PATH, present: true, mode: entry.mode, type: entry.type, oid: entry.oid };
}

function generatedEdges(file, source, ast) {
  if (file !== 'scripts/delivery/deploy-probe.js') return [];
  const inventory = parseGeneratedDependencies(source, ast);
  return inventory.map(item => ({ ...item, kind: 'import' }));
}

function analyzeCheckerSource(source, file) {
  const ast = parseAst(source, file);
  return { dependencies: dependencyListFromAst(ast), generated: generatedEdges(file, source, ast) };
}

function createCheckerDependencyReader(limits = {}) {
  const maximum = { entries: 1024, bytes: 4 * 1024 * 1024 };
  if (!limits || Object.getPrototypeOf(limits) !== Object.prototype ||
      Reflect.ownKeys(limits).some(key => typeof key !== 'string' || !Object.hasOwn(maximum, key))) {
    fail('Checker dependency-analysis budget is invalid.');
  }
  const budget = Object.fromEntries(Object.entries(maximum).map(([key, cap]) => {
    const descriptor = Object.getOwnPropertyDescriptor(limits, key);
    if (descriptor && !Object.hasOwn(descriptor, 'value')) fail('Checker dependency-analysis budget is invalid.');
    const value = descriptor?.value === undefined ? cap : descriptor.value;
    if (!Number.isSafeInteger(value) || value < 0 || value > cap) fail('Checker dependency-analysis budget is invalid.');
    return [key, value];
  }));
  const products = new Map();
  let retainedBytes = 0;
  const readAnalysis = (source, file) => {
    const sourceBytes = Buffer.isBuffer(source) ? Buffer.from(source) : null;
    const text = sourceBytes ? sourceBytes.toString('utf8') : source;
    if (typeof text !== 'string' || typeof file !== 'string' || !file ||
        Buffer.from(text, 'utf8').toString('utf8') !== text ||
        sourceBytes && !Buffer.from(text, 'utf8').equals(sourceBytes)) fail('Checker source is not valid UTF-8.');
    const key = JSON.stringify([file, crypto.createHash('sha256').update(text, 'utf8').digest('hex')]);
    if (products.has(key)) return structuredClone(products.get(key));
    const product = analyzeCheckerSource(text, file);
    const bytes = Buffer.byteLength(key) + Buffer.byteLength(JSON.stringify(product));
    if (products.size < budget.entries && retainedBytes + bytes <= budget.bytes) {
      products.set(key, structuredClone(product)); retainedBytes += bytes;
    }
    return structuredClone(product);
  };
  return Object.freeze({
    parseScriptDependencies(source, file = 'checker.js') { return readAnalysis(source, file).dependencies; },
    deriveCheckerClosure({ git, tree }) { return deriveCheckerClosureWithReader({ git, tree }, readAnalysis); }
  });
}

function deriveCheckerClosure({ git, tree }) {
  return deriveCheckerClosureWithReader({ git, tree }, analyzeCheckerSource);
}

function deriveCheckerClosureWithReader({ git, tree }, readAnalysis) {
  const manifest = sortedTree(git.nulText(['ls-tree', '-r', '-z', tree]));
  const optionalConfig = readOptionalConfig(manifest);
  const pinned = parsePackageManifests(manifest, git);
  const entries = new Map(), pending = [...CHECKER_ROOTS];
  while (pending.length) {
    const file = pending.pop();
    if (entries.has(file)) continue;
    const entry = manifest.get(file);
    if (!entry || !['100644', '100755'].includes(entry.mode) || entry.type !== 'blob') {
      fail(`A required checker policy or execution dependency is missing or unsafe: ${file}`);
    }
    entries.set(file, { path: file, mode: entry.mode, type: entry.type, oid: entry.oid });
    if (!/\.(?:js|cjs|mjs)$/.test(file)) continue;
    const source = readBlobText(git, entry);
    const analysis = readAnalysis(source, file);
    const dependencies = [...analysis.dependencies, ...analysis.generated];
    for (const dependency of dependencies) {
      validateSpecifier(dependency.specifier);
      if (isBuiltin(dependency.specifier)) continue;
      if (dependency.repositoryPath) {
        if (!manifest.has(dependency.repositoryPath)) {
          fail(`Generated checker source imports a missing repository module: ${dependency.repositoryPath}`);
        }
        pending.push(dependency.repositoryPath);
        continue;
      }
      let resolved;
      try { resolved = resolveRelativeModule(file, dependency.specifier, dependency.kind, manifest); }
      catch (error) {
        if (error.message === 'Checker source imports a missing repository module.') {
          fail(`Checker source imports a missing repository module: ${file} -> ${dependency.specifier}`);
        }
        throw error;
      }
      if (resolved) pending.push(resolved);
      else validateExternal(dependency.specifier, pinned);
    }
    if (file === 'scripts/delivery/deploy-probe.js') pending.push(
      'scripts/delivery/deploy-sqlite-snapshot.js', 'scripts/delivery/deploy-probe-semantics.js');
  }
  const ordered = [...entries.values()].sort((first, second) => first.path < second.path ? -1 : first.path > second.path ? 1 : 0);
  const digest = domainHash('checker-closure', { entries: ordered, optionalConfig }, 'unused');
  const closure = { version: 2, digest, entries: ordered, optionalConfig };
  return { manifest, closure };
}

module.exports = { CHECKER_ROOTS, parseScriptDependencies, createCheckerDependencyReader, resolveRelativeModule, isBuiltin,
  validateExternal, deriveCheckerClosure };
