'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const acorn = require('acorn');
const { CHECKER_ROOTS, parseScriptDependencies, resolveRelativeModule, isBuiltin } =
  require('../../scripts/delivery/project-closeout-dependencies');

const GIT_ENV = { PATH: '/usr/bin:/bin', GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1' };

function trackedFiles(root) {
  return execFileSync('/usr/bin/git', ['ls-files', '-co', '--exclude-standard', '-z'], {
    cwd: root, encoding: 'utf8', env: GIT_ENV
  }).split('\0').filter(Boolean);
}

function readManifestPaths(root, available) {
  const file = 'scripts/release-ci/evergreen-rename-manifest.js';
  const source = fs.readFileSync(path.join(root, file), 'utf8');
  const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script' });
  const declarations = new Map();
  function visit(node) {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier') declarations.set(node.id.name, node.init);
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(child => { if (child && typeof child.type === 'string') visit(child); });
      else if (value && typeof value.type === 'string') visit(value);
    }
  }
  visit(ast);
  const paths = new Set();
  for (const name of ['ENTRIES', 'REQUIRED_SEMANTIC_SEAMS', 'REQUIRED_GAIA_IDENTITY_SEAMS']) {
    const rootNode = declarations.get(name);
    if (rootNode?.type !== 'ArrayExpression') throw new Error(`Missing static rename manifest array: ${name}`);
    const stack = [...rootNode.elements];
    while (stack.length) {
      const node = stack.pop();
      if (!node || typeof node !== 'object') continue;
      if (node.type === 'Property' && (node.key?.name === 'path' || node.key?.value === 'path') &&
          node.value?.type === 'Literal' && typeof node.value.value === 'string') paths.add(node.value.value);
      for (const value of Object.values(node)) {
        if (Array.isArray(value)) stack.push(...value);
        else if (value && typeof value.type === 'string') stack.push(value);
      }
    }
  }
  const authoritative = declarations.get('FROZEN_WIRE_AUTHORITATIVE_PATHS');
  if (authoritative?.type !== 'ObjectExpression') throw new Error('Missing static frozen-wire path inventory.');
  const stack = [...authoritative.properties];
  while (stack.length) {
    const node = stack.pop();
    if (!node || typeof node !== 'object') continue;
    if (node.type === 'Literal' && typeof node.value === 'string' && available.has(node.value)) paths.add(node.value);
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) stack.push(...value);
      else if (value && typeof value.type === 'string') stack.push(value);
    }
  }
  return paths;
}

function closeoutFixtureSourceFiles(sourceRoot) {
  const root = fs.realpathSync(sourceRoot), files = trackedFiles(root), available = new Set(files);
  const manifest = new Map(files.map(file => [file, { path: file }]));
  const selected = new Set();
  const pending = [...CHECKER_ROOTS];
  while (pending.length) {
    const file = pending.pop();
    if (selected.has(file)) continue;
    if (!available.has(file)) throw new Error(`Closeout fixture is missing checker source: ${file}`);
    selected.add(file);
    if (!/\.(?:js|cjs|mjs)$/.test(file)) continue;
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    for (const dependency of parseScriptDependencies(source, file)) {
      if (isBuiltin(dependency.specifier)) continue;
      const resolved = resolveRelativeModule(file, dependency.specifier, dependency.kind, manifest);
      if (resolved) pending.push(resolved);
    }
  }
  for (const file of readManifestPaths(root, available)) {
    if (!available.has(file)) throw new Error(`Closeout fixture is missing a rename inventory path: ${file}`);
    selected.add(file);
  }
  for (const file of files) if (file.endsWith('.md')) selected.add(file);
  if (!available.has('server.js')) throw new Error('Closeout fixture is missing the unrelated application-source control.');
  selected.add('server.js');
  if (available.has('.npmrc')) selected.add('.npmrc');
  return [...selected].sort();
}

module.exports = { closeoutFixtureSourceFiles };
