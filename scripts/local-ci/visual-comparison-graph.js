'use strict';

const fs = require('fs');
const path = require('path');

const SPEC_DIRECTORIES = ['tests/visual', 'tests/arcadia-browser', 'tests/evergreen-browser', 'tests/smoke'];
const WRAPPER = 'tests/visual-comparison-helper.js';
const LIMITS = Object.freeze({ files: 512, bytes: 8 * 1024 * 1024, depth: 40 });

function safeSource(root, relative) {
  if (typeof relative !== 'string' || path.isAbsolute(relative) || relative.includes('\\') ||
      relative.split('/').some(part => !part || part === '..' || part === '.')) throw new Error('VISUAL_SOURCE_PATH_INVALID');
  const file = path.join(root, relative);
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || fs.realpathSync(file) !== file || stat.size > LIMITS.bytes) {
    throw new Error('VISUAL_SOURCE_INVALID');
  }
  return { file, stat };
}

function resolveImport(root, source, requested) {
  const location = path.resolve(root, path.dirname(source), requested);
  if (!location.startsWith(root + path.sep)) throw new Error('VISUAL_IMPORT_ESCAPES_ROOT');
  const candidates = path.extname(location) ? [location] : [location + '.js', location + '.mjs', location + '.cjs', path.join(location, 'index.js')];
  const file = candidates.find(candidate => fs.existsSync(candidate) && fs.lstatSync(candidate).isFile());
  if (!file) {
    if (/\.(?:json|css|html|png|svg)$/.test(location)) return null;
    throw new Error('VISUAL_IMPORT_UNAVAILABLE');
  }
  if (!/\.[cm]?js$/.test(file)) return null;
  const relative = path.relative(root, file).split(path.sep).join('/');
  safeSource(root, relative);
  return relative;
}

function discoverSpecs(root, directories = SPEC_DIRECTORIES) {
  const result = [];
  let entries = 0;
  function walk(directory, depth) {
    if (depth > LIMITS.depth) throw new Error('VISUAL_SOURCE_LIMIT');
    if (!fs.existsSync(directory)) return;
    if (fs.realpathSync(directory) !== directory) throw new Error('VISUAL_SOURCE_PATH_INVALID');
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (++entries > 10000) throw new Error('VISUAL_SOURCE_LIMIT');
      if (entry.name.startsWith('.') || entry.name.endsWith('-snapshots')) continue;
      const file = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error('VISUAL_SOURCE_PATH_INVALID');
      if (entry.isDirectory()) walk(file, depth + 1);
      else if (entry.isFile() && entry.name.endsWith('.spec.js')) result.push(path.relative(root, file).split(path.sep).join('/'));
    }
  }
  directories.forEach(relative => walk(path.join(root, relative), 0));
  return result.sort();
}

function createSourceGraph(root, scan) {
  if (!path.isAbsolute(root) || fs.realpathSync(root) !== root) throw new Error('VISUAL_SOURCE_PATH_INVALID');
  const cache = new Map();
  let bytes = 0;
  function read(relative) {
    if (relative === WRAPPER) return { helperCalls: [], rawBypasses: [], imports: [] };
    if (cache.has(relative)) return cache.get(relative);
    const source = safeSource(root, relative);
    bytes += source.stat.size;
    if (cache.size >= LIMITS.files || bytes > LIMITS.bytes) throw new Error('VISUAL_SOURCE_LIMIT');
    const result = scan(fs.readFileSync(source.file, 'utf8'), { filePath: relative });
    cache.set(relative, result);
    return result;
  }
  function inspect(entry) {
    const visited = new Set();
    const calls = [];
    const raw = [];
    function walk(relative, depth) {
      if (visited.has(relative)) return;
      if (depth > LIMITS.depth) throw new Error('VISUAL_SOURCE_LIMIT');
      visited.add(relative);
      const result = read(relative);
      calls.push(...result.helperCalls.map(call => ({ ...call, sourceFile: relative, specFile: entry })));
      raw.push(...result.rawBypasses.map(call => ({ ...call, sourceFile: relative, specFile: entry })));
      for (const requested of result.imports || []) {
        const dependency = resolveImport(root, relative, requested);
        if (dependency) walk(dependency, depth + 1);
      }
    }
    walk(entry, 0);
    return { calls, raw, files: [...visited] };
  }
  return { inspect };
}

module.exports = { createSourceGraph, discoverSpecs };
