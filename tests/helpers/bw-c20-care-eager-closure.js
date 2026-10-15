'use strict';

// Read-only structural evidence. Never grows the production inventory for a test.
const fs = require('fs');
const path = require('path');
const acorn = require('acorn');

function resolveLocal(source, requested) {
  const base = path.resolve(path.dirname(source), requested);
  const candidates = path.extname(base) ? [base] : [base + '.js', base + '.json', path.join(base, 'index.js')];
  const found = candidates.find(file => {
    try { const stat = fs.lstatSync(file); return stat.isFile() && !stat.isSymbolicLink(); }
    catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  });
  if (!found) throw new Error(`Unresolved local source import ${source} -> ${requested}`);
  return found;
}

function importsFrom(source, text) {
  if (!source.endsWith('.js')) return [];
  const ast = acorn.parse(text, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
  const imports = [];
  function walk(node, conditional = false, invoked = false) {
    if (!node || typeof node !== 'object') return;
    if (['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(node.type) && !invoked) return;
    if (node.type === 'IfStatement' || node.type === 'ConditionalExpression') {
      walk(node.test, conditional);
      walk(node.consequent, true);
      walk(node.alternate, true);
      return;
    }
    if (node.type === 'LogicalExpression') {
      walk(node.left, conditional); walk(node.right, true); return;
    }
    if (node.type === 'SwitchStatement') {
      walk(node.discriminant, conditional);
      node.cases.forEach(branch => branch.consequent.forEach(child => walk(child, true)));
      return;
    }
    if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'require' &&
        node.arguments.length === 1 && node.arguments[0].type === 'Literal' &&
        typeof node.arguments[0].value === 'string' && node.arguments[0].value.startsWith('.')) {
      imports.push({ source, line: node.loc.start.line, target: resolveLocal(source, node.arguments[0].value), conditional });
    }
    for (const [key, value] of Object.entries(node)) {
      if (['loc', 'start', 'end'].includes(key)) continue;
      const children = Array.isArray(value) ? value : [value];
      for (const child of children) {
        if (child && typeof child === 'object' && child.type) {
          walk(child, conditional, node.type === 'CallExpression' && key === 'callee');
        }
      }
    }
  }
  walk(ast);
  return imports;
}

function auditEagerClosure(selected, overrides = {}) {
  const selectedPaths = new Set(selected);
  const queue = [...selectedPaths];
  const visited = new Set();
  const missing = new Set();
  const edges = [];
  while (queue.length) {
    const source = queue.shift();
    if (visited.has(source)) continue;
    visited.add(source);
    const text = Object.hasOwn(overrides, source) ? overrides[source] : fs.readFileSync(source, 'utf8');
    for (const edge of importsFrom(source, text)) {
      edges.push(edge);
      if (edge.conditional) continue;
      if (!selectedPaths.has(edge.target)) missing.add(edge.target);
      queue.push(edge.target);
    }
  }
  return { visited: [...visited], missing: [...missing].sort(), edges };
}

function assertEagerClosure(selected, overrides = {}) {
  const report = auditEagerClosure(selected, overrides);
  if (report.missing.length) {
    const edge = report.edges.find(item => !item.conditional && report.missing.includes(item.target));
    throw new Error(`Unbound eager source ${edge.source}:${edge.line} -> ${edge.target}`);
  }
  return report;
}

module.exports = { auditEagerClosure, assertEagerClosure };
