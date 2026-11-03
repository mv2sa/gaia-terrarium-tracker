'use strict';

const fs = require('fs');
const path = require('path');
const acorn = require('acorn');
const { createSourceGraph, discoverSpecs } = require('./visual-comparison-graph');
const { loadRegistry, validateComparisonExecutions } = require('./visual-comparison-results');

/**
 * Returns structured inventory groupings and metrics for visual comparisons.
 *
 * @param {object} [options]
 * @param {string} [options.repoRoot]
 * @param {Array<object>} [options.registry]
 */
function getVisualComparisonInventory(options = {}) {
  const registry = options.registry || loadRegistry(options.registryPath);

  const byCommand = {
    'test-visual': [],
    'test-arcadia-visual': [],
    'test-evergreen-visual': [],
    'test-settings-visual': []
  };

  const bySurface = {
    'style-guide': [],
    'application': []
  };

  const bySpecFile = {};

  for (const entry of registry) {
    if (byCommand[entry.commandId]) {
      byCommand[entry.commandId].push(entry);
    } else {
      byCommand[entry.commandId] = [entry];
    }

    if (bySurface[entry.surface]) {
      bySurface[entry.surface].push(entry);
    } else {
      bySurface[entry.surface] = [entry];
    }

    if (!bySpecFile[entry.specFile]) {
      bySpecFile[entry.specFile] = [];
    }
    bySpecFile[entry.specFile].push(entry);
  }

  return {
    totalCases: registry.length,
    registry,
    byCommand,
    bySurface,
    bySpecFile
  };
}

/**
 * Parses JavaScript source and traverses AST with Acorn to discover helper calls
 * and detect raw comparison bypasses while ignoring comments and string literals.
 *
 * @param {string} source Code to parse
 * @param {object} [options]
 * @param {string} [options.filePath] Optional path for context/reporting
 */
function scanVisualComparisonAST(source, options = {}) {
  let ast;
  try {
    ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script', locations: true });
  } catch (_) {
    ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
  }

  const helperCalls = [];
  const rawBypasses = [];
  const imports = new Set();

  function walk(node) {
    if (!node || typeof node !== 'object') return;

    const imported = node.type === 'ImportDeclaration' || node.type === 'ExportNamedDeclaration' ||
      node.type === 'ExportAllDeclaration' || node.type === 'ImportExpression' ? node.source : null;
    if (imported?.type === 'Literal' && typeof imported.value === 'string' && imported.value.startsWith('.')) imports.add(imported.value);

    if (node.type === 'CallExpression') {
      const callee = node.callee;
      if (callee.type === 'Identifier' && callee.name === 'require' && node.arguments[0]?.type === 'Literal' &&
          typeof node.arguments[0].value === 'string' && node.arguments[0].value.startsWith('.')) imports.add(node.arguments[0].value);

      // 1. Check for raw .toHaveScreenshot(...)
      if (callee.type === 'MemberExpression' && callee.property) {
        if ((!callee.computed && callee.property.name === 'toHaveScreenshot') ||
            (callee.computed && callee.property.type === 'Literal' && callee.property.value === 'toHaveScreenshot')) {
          rawBypasses.push({
            line: node.loc ? node.loc.start.line : null,
            column: node.loc ? node.loc.start.column : null
          });
        }
      }

      // 2. Check for expectVisualComparison(...) or expectVisualComparison.soft(...)
      let isHelper = false;
      let isSoft = false;

      if (callee.type === 'Identifier' && callee.name === 'expectVisualComparison') {
        isHelper = true;
      } else if (
        callee.type === 'MemberExpression' &&
        callee.object &&
        callee.object.name === 'expectVisualComparison' &&
        callee.property &&
        callee.property.name === 'soft'
      ) {
        isHelper = true;
        isSoft = true;
      }

      if (isHelper) {
        // Signature: (target, caseId, snapshotName, options)
        const caseIdArg = node.arguments[1];
        let caseId = null;
        if (caseIdArg && caseIdArg.type === 'Literal') {
          caseId = String(caseIdArg.value);
        }

        helperCalls.push({
          caseId,
          soft: isSoft,
          line: node.loc ? node.loc.start.line : null,
          column: node.loc ? node.loc.start.column : null
        });
      }
    }

    for (const key of Object.keys(node)) {
      if (key === 'loc') continue;
      const child = node[key];
      if (Array.isArray(child)) {
        for (const item of child) walk(item);
      } else if (child && typeof child === 'object') {
        walk(child);
      }
    }
  }

  walk(ast);

  return {
    filePath: options.filePath || null,
    helperCalls,
    rawBypasses,
    hasRawBypass: rawBypasses.length > 0,
    imports: [...imports]
  };
}

/**
 * Scans active visual spec files, ensuring all comparison sites use the wrapper helper,
 * all case IDs match the declared registry, and zero raw bypasses exist.
 *
 * @param {string} repoRoot Absolute repository root
 * @param {object} [options]
 */
function validateVisualInventoryAST(repoRoot, options = {}) {
  const registry = options.registry || loadRegistry(options.registryPath);
  const registeredCaseIds = new Set(registry.map(c => c.caseId));
  const errors = [];
  const scannedCalls = [];
  const graph = createSourceGraph(repoRoot, scanVisualComparisonAST);
  const specs = new Set([...discoverSpecs(repoRoot), ...registry.map(entry => entry.specFile)]);
  for (const specFile of specs) {
    try {
      const result = graph.inspect(specFile);
      if (result.raw.length) errors.push(`Raw screenshot comparison in source graph for ${specFile}`);
      for (const call of result.calls) {
        // Parameter forwarding in a shared helper is legitimate. Runtime identities,
        // not implementation call counts, establish every declared case's execution.
        if (call.caseId && !registeredCaseIds.has(call.caseId)) errors.push(`Unregistered comparison in ${call.sourceFile}`);
        scannedCalls.push(call);
      }
    } catch (_) { errors.push(`Unavailable or unsafe source graph for ${specFile}`); }
  }

  return {
    ok: errors.length === 0,
    errors,
    totalScannedCalls: scannedCalls.length,
    scannedCalls,
    declaredCaseIds: [...registeredCaseIds].sort()
  };
}

/**
 * Validates browser stage command test files, ensuring zero visual comparisons
 * (neither raw toHaveScreenshot nor expectVisualComparison) exist in browser commands.
 *
 * @param {string} repoRoot Absolute repository root
 * @param {object} [options]
 */
function validateBrowserStageExclusion(repoRoot, options = {}) {
  const registry = options.registry || loadRegistry(options.registryPath);

  // 1. Verify no registry entry belongs to a browser stage command
  const browserCommandIds = new Set([
    'test-smoke',
    'test-arcadia-browser',
    'test-evergreen-browser',
    'test-evergreen-owner-browser'
  ]);

  const misplacedInRegistry = registry.filter(c => browserCommandIds.has(c.commandId));
  if (misplacedInRegistry.length > 0) {
    return {
      ok: false,
      error: `Browser commands must have zero visual comparisons, but registry has: ${misplacedInRegistry.map(c => c.caseId).join(', ')}`
    };
  }

  // 2. Discover active smoke specs that run in browser stage (exclude settings-followup.spec.js)
  const smokeDir = path.join(repoRoot, 'tests', 'smoke');
  const smokeSpecs = fs.existsSync(smokeDir)
    ? fs.readdirSync(smokeDir)
        .filter(name => name.endsWith('.spec.js') && !name.endsWith('settings-followup.spec.js'))
        .map(name => path.join('tests', 'smoke', name))
    : [];

  // Also check evergreen-browser-owner specs (browser command only)
  const ownerDir = path.join(repoRoot, 'tests', 'evergreen-browser-owner');
  const ownerSpecs = fs.existsSync(ownerDir)
    ? fs.readdirSync(ownerDir)
        .filter(name => name.endsWith('.spec.js'))
        .map(name => path.join('tests', 'evergreen-browser-owner', name))
    : [];

  const browserStageSpecs = [...smokeSpecs, ...ownerSpecs];
  const violations = [];
  const graph = createSourceGraph(repoRoot, scanVisualComparisonAST);

  for (const relPath of browserStageSpecs) {
    try {
      const scan = graph.inspect(relPath);
      if (scan.raw.length > 0 || scan.calls.length > 0) {
        violations.push({ specFile: relPath, rawCount: scan.raw.length, helperCount: scan.calls.length });
      }
    } catch (_) {
      violations.push({
        specFile: relPath,
        code: 'VISUAL_SOURCE_UNASSESSED'
      });
    }
  }

  return {
    ok: violations.length === 0,
    activeBrowserSmokeCount: smokeSpecs.length,
    violations
  };
}

module.exports = {
  loadRegistry,
  getVisualComparisonInventory,
  scanVisualComparisonAST,
  validateVisualInventoryAST,
  validateBrowserStageExclusion,
  validateComparisonExecutions
};
