'use strict';

// Function complexity cap (Project Sane Tiger).
//
// The monoliths grew from ever-larger helper functions (server.js once had a 686-line function).
// This guard caps a function's OWN length (lines excluding nested function bodies) and its parameter
// count, so new god-functions can't appear. It measures with acorn (real AST), enforces only NAMED
// functions (anonymous inline callbacks are exempt — their keys would be unstable), and grandfathers
// the functions that already exceed the cap via .complexity-baseline.json (a ratchet: a baselined
// function may only shrink; a new/grown function over the cap fails).

const fs = require('fs');
const acorn = require('acorn');
const { execFileSync } = require('child_process');

const BASELINE_FILE = '.complexity-baseline.json';
// Strictness knobs are CODE constants (not baseline data) so they can't be silently weakened by
// editing the baseline JSON — the same reason check-file-size.js hardcodes its caps.
const MAX_SELF_LINES = 120;
const MAX_PARAMS = 8;
const SCAN_PREFIXES = ['lib/', 'routes/', 'scripts/', 'public/'];
const SCAN_ROOT_FILES = new Set(['server.js']);
// public/vendor/** is byte-verified third-party source (scripts/verify-vendor-simplewebauthn.js),
// not first-party code subject to the complexity cap.
const EXCLUDED = /(^|\/)(node_modules|dist|coverage|public\/vendor)\//;

function normalizePath(file) {
  return String(file || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function defaultTrackedFiles({ execImpl = execFileSync } = {}) {
  return execImpl('git', ['ls-files', '-z'], { encoding: 'utf8' })
    .split('\0')
    .map(normalizePath)
    .filter(Boolean);
}

function isScannedSource(file) {
  if (!/\.(js|mjs)$/.test(file)) return false;
  if (EXCLUDED.test(file)) return false;
  if (/\.test\.js$|\.vitest\.js$/.test(file)) return false;
  if (/(^|\/)tests\//.test(file)) return false;
  if (file === 'public/app/module-entry.js') return false;
  return SCAN_ROOT_FILES.has(file) || SCAN_PREFIXES.some(p => file.startsWith(p));
}

function parse(source, file) {
  const opts = { ecmaVersion: 'latest', allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true };
  const asModule = file.startsWith('public/') || /(^|\n)\s*(import|export)\b/.test(source);
  try {
    return acorn.parse(source, { ...opts, sourceType: asModule ? 'module' : 'script' });
  } catch (_) {
    try {
      return acorn.parse(source, { ...opts, sourceType: asModule ? 'script' : 'module' });
    } catch (_2) {
      return null;
    }
  }
}

function lineSpan(source, start, end) {
  return source.slice(start, end).split('\n').length;
}

// Derive a stable name for a function node from its own id or its immediate binding context.
function functionName(node, parent, key) {
  if (node.id && node.id.name) return node.id.name;
  if (parent) {
    if (parent.type === 'VariableDeclarator' && parent.id && parent.id.name) return parent.id.name;
    if ((parent.type === 'Property' || parent.type === 'MethodDefinition' || parent.type === 'PropertyDefinition') && parent.key) {
      return parent.key.name || parent.key.value || null;
    }
    if (parent.type === 'AssignmentExpression' && parent.left) {
      if (parent.left.type === 'Identifier') return parent.left.name;
      if (parent.left.type === 'MemberExpression' && parent.left.property) return parent.left.property.name || null;
    }
  }
  return null;
}

// Collect every function with its self line-count (total minus directly-nested function lines),
// its parameter count, and a derived name (null for anonymous).
function collectFunctions(source, ast) {
  const funcs = [];
  const visit = (node, immediateParent, nearestFn, key) => {
    if (!node || typeof node !== 'object') return;
    const isFn = /Function(Declaration|Expression)$|^ArrowFunctionExpression$/.test(node.type);
    let fnForChildren = nearestFn;
    if (isFn) {
      node.__childFns = [];
      node.__meta = { name: functionName(node, immediateParent, key), params: (node.params || []).length };
      if (nearestFn && nearestFn.__childFns) nearestFn.__childFns.push(node);
      funcs.push(node);
      fnForChildren = node;
    }
    for (const k of Object.keys(node)) {
      if (k.startsWith('__')) continue;
      const v = node[k];
      if (Array.isArray(v)) v.forEach(child => visit(child, node, fnForChildren, k));
      else if (v && typeof v === 'object' && typeof v.type === 'string') visit(v, node, fnForChildren, k);
    }
  };
  visit(ast, null, null, null);
  return funcs.map(n => {
    const total = lineSpan(source, n.start, n.end);
    const childLines = n.__childFns.reduce((s, c) => s + lineSpan(source, c.start, c.end), 0);
    return { name: n.__meta.name, params: n.__meta.params, selfLines: total - childLines };
  });
}

function loadBaseline(readFile = f => fs.readFileSync(f, 'utf8')) {
  try {
    return JSON.parse(readFile(BASELINE_FILE));
  } catch (_) {
    return { functions: {} };
  }
}

function checkComplexity({ files, readFile = f => fs.readFileSync(f, 'utf8'), baseline = loadBaseline(readFile) } = {}) {
  const grandfathered = baseline.functions || {};
  const violations = [];
  for (const file of files.filter(isScannedSource)) {
    let source;
    try { source = readFile(file); } catch (_) { continue; }
    const ast = parse(source, file);
    if (!ast) continue;
    const seen = new Map();
    for (const fn of collectFunctions(source, ast)) {
      if (!fn.name) continue; // only named functions have stable keys
      const n = (seen.get(fn.name) || 0) + 1;
      seen.set(fn.name, n);
      // Disambiguate same-named functions in a file so a grandfathered entry can't mask a different one.
      const key = n === 1 ? `${file}::${fn.name}` : `${file}::${fn.name}#${n}`;
      if (fn.params > MAX_PARAMS) {
        violations.push(`${key} has ${fn.params} parameters (max ${MAX_PARAMS}) — pass an options object instead.`);
      }
      if (fn.selfLines > MAX_SELF_LINES) {
        const allowed = Object.prototype.hasOwnProperty.call(grandfathered, key);
        if (!allowed) {
          violations.push(`${key} is ${fn.selfLines} lines of its own code (max ${MAX_SELF_LINES}) — split it into smaller helpers.`);
        } else if (fn.selfLines > grandfathered[key]) {
          violations.push(`${key} grew to ${fn.selfLines} lines (grandfathered at ${grandfathered[key]}) — a baselined long function may only shrink.`);
        }
      }
    }
  }
  return { ok: violations.length === 0, violations };
}

function main({
  logger = console,
  trackedFilesImpl = defaultTrackedFiles,
  readFile = f => fs.readFileSync(f, 'utf8'),
  exit = process.exit
} = {}) {
  const result = checkComplexity({ files: trackedFilesImpl(), readFile });
  if (result.ok) {
    logger.log('Complexity cap passed (no new/grown over-cap functions).');
    return exit(0);
  }
  logger.error('Complexity cap FAILED — functions are too large:');
  result.violations.forEach(v => logger.error(`  - ${v}`));
  logger.error(`\nSee .complexity-baseline.json. Keep functions small (own length <= cap); do not add a function to the baseline to grandfather new bloat — split it.`);
  return exit(1);
}

if (require.main === module) {
  main();
}

module.exports = {
  BASELINE_FILE,
  MAX_SELF_LINES,
  MAX_PARAMS,
  normalizePath,
  defaultTrackedFiles,
  isScannedSource,
  parse,
  lineSpan,
  functionName,
  collectFunctions,
  loadBaseline,
  checkComplexity,
  main
};
