'use strict';

const { Linter } = require('eslint');
const path = require('node:path');
const {
  createSourceLintEngine,
  effectiveConfigIsSafe,
  createBrowserSourceLintEngine,
  effectiveBrowserConfigIsSafe,
} = require('./test-source-lint-config');

const REVIEWED_HELPER = 'tests/smoke/trends-loading-helpers.js';
const REVIEWED_FUNCTIONS = Object.freeze([
  'installChartPaintInstrumentation',
  'assertAllCardsCovered',
  'assertSensorMetadata',
  'collectLayoutMetrics',
]);
const MAX_AST_NODES = 100000;

function parseSource(source) {
  const linter = new Linter();
  const messages = linter.verify(source, [{
    languageOptions: { ecmaVersion: 'latest', sourceType: 'module' },
    rules: {},
  }]);
  const sourceCode = linter.getSourceCode();
  if (messages.some(message => message.fatal) || !sourceCode?.ast || !sourceCode.scopeManager) return null;
  return { ast: sourceCode.ast, scopeManager: sourceCode.scopeManager };
}

function unwrapChain(node) {
  return node?.type === 'ChainExpression' ? node.expression : node;
}

function memberCall(call) {
  const expression = unwrapChain(call);
  const callee = unwrapChain(expression?.callee);
  return expression?.type === 'CallExpression' && callee?.type === 'MemberExpression'
    ? { expression, callee, receiver: callee.object,
      method: !callee.computed && callee.property.type === 'Identifier' ? callee.property.name : null }
    : null;
}

function withinAstLimit(ast) {
  let visitedNodes = 0;
  const pending = [ast];
  while (pending.length > 0) {
    const node = pending.pop();
    if (!node || typeof node !== 'object') continue;
    if (Array.isArray(node)) {
      for (const child of node) if (child && typeof child === 'object') pending.push(child);
      continue;
    }
    visitedNodes += 1;
    if (visitedNodes > MAX_AST_NODES) return false;
    for (const [key, child] of Object.entries(node)) {
      if (!['parent', 'loc', 'range', 'start', 'end', 'tokens', 'comments'].includes(key)
        && child && typeof child === 'object') {
        pending.push(child);
      }
    }
  }
  return true;
}

function scopeInformation(manager) {
  const references = new Map();
  for (const scope of manager.scopes) {
    for (const reference of scope.references) references.set(reference.identifier, reference);
  }
  return {
    manager,
    variableFor(identifier) { return references.get(identifier)?.resolved || null; },
  };
}

function isPlaywrightImport(ast, scope) {
  for (const statement of ast.body) {
    if (statement.type === 'ImportDeclaration' && statement.source.value === '@playwright/test'
      && statement.specifiers.length > 0) return true;
    if (statement.type !== 'VariableDeclaration' || statement.kind !== 'const') continue;
    for (const declaration of statement.declarations) {
      const init = declaration.init;
      if (init?.type !== 'CallExpression' || init.callee?.type !== 'Identifier'
        || init.callee.name !== 'require' || init.arguments.length !== 1
        || init.arguments[0]?.type !== 'Literal' || init.arguments[0].value !== '@playwright/test') continue;
      if (scope.variableFor(init.callee)) continue;
      if (declaration.id.type === 'Identifier' || declaration.id.type === 'ObjectPattern'
        || declaration.id.type === 'ArrayPattern') return true;
    }
  }
  return false;
}

function isWriteOutsideInitialization(variable) {
  return variable.references.some(reference => reference.isWrite() && !reference.init);
}

function variableDefinition(variable, kind) {
  if (!variable || variable.defs.length !== 1) return null;
  const [definition] = variable.defs;
  return definition.type === 'Variable' && definition.parent?.kind === kind
    && definition.node?.type === 'VariableDeclarator' ? definition.node : null;
}

function locatorOrigin(identifier, pageVariable, scope, knownLocators, visiting = new Set()) {
  const variable = scope.variableFor(identifier);
  if (!variable) return null;
  if (variable === pageVariable) return 'page';
  if (visiting.has(variable)) return null;
  visiting.add(variable);
  const declaration = variableDefinition(variable, 'const');
  const initializer = declaration?.init;
  const call = initializer?.type === 'CallExpression' ? memberCall(initializer) : null;
  if (call?.method !== 'locator' || call.expression.optional || call.callee.optional
    || call.receiver?.type !== 'Identifier' || isWriteOutsideInitialization(variable)) return null;
  knownLocators.add(identifier.name);
  return locatorOrigin(call.receiver, pageVariable, scope, knownLocators, visiting)
    ? 'locator' : null;
}

function topLevelReviewedFunctions(ast) {
  const result = new Map();
  for (const statement of ast.body) {
    if (statement.type !== 'FunctionDeclaration' || !REVIEWED_FUNCTIONS.includes(statement.id?.name)) continue;
    if (result.has(statement.id.name)) return null;
    result.set(statement.id.name, statement);
  }
  return result;
}

function rangesForHelper(helper, scope, source) {
  if (helper.params[0]?.type !== 'Identifier' || helper.params[0].name !== 'page') return { error: true };
  const helperScope = scope.manager.acquire(helper);
  const pageVariable = helperScope?.variables.find(variable => variable.name === 'page'
    && variable.defs.some(definition => definition.type === 'Parameter' && definition.node === helper));
  if (!pageVariable || isWriteOutsideInitialization(pageVariable)) return { error: true };

  const knownLocators = new Set();
  const helperNodes = [];
  const pending = [helper.body];
  while (pending.length > 0) {
    const node = pending.pop();
    if (!node || typeof node !== 'object') continue;
    if (Array.isArray(node)) { pending.push(...node); continue; }
    if (node !== helper.body && node.type === 'FunctionDeclaration' && node.id?.name === helper.id.name) continue;
    if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.init?.type === 'CallExpression') {
      if (memberCall(node.init)?.method === 'locator') knownLocators.add(node.id.name);
    }
    helperNodes.push(node);
    for (const [key, child] of Object.entries(node)) {
      if (!['parent', 'loc', 'range', 'start', 'end', 'tokens', 'comments'].includes(key)
        && child && typeof child === 'object') pending.push(child);
    }
  }

  const calls = helperNodes.filter(node => node.type === 'CallExpression').sort((a, b) => a.start - b.start);
  const callbackRanges = [];
  for (const callNode of calls) {
    if (callbackRanges.some(range => callNode.start >= range.start && callNode.end <= range.end)) continue;
    const call = memberCall(callNode);
    if (!call || !['evaluate', 'addInitScript', 'evaluateHandle', 'evaluateAll'].includes(call.method)
      || call.receiver?.type !== 'Identifier') continue;

    const origin = locatorOrigin(call.receiver, pageVariable, scope, knownLocators);
    const looksReviewed = call.receiver.name === 'page' || knownLocators.has(call.receiver.name);
    if (!origin) {
      if (looksReviewed) return { error: true };
      continue;
    }
    if (call.method === 'evaluateHandle' || call.method === 'evaluateAll'
      || (call.method === 'addInitScript' && origin !== 'page')) return { error: true };
    if ((call.method === 'evaluate' || call.method === 'addInitScript')
      && (call.expression.optional || call.callee.optional)) return { error: true };
    const callback = call.expression.arguments[0];
    if (!callback || !['ArrowFunctionExpression', 'FunctionExpression'].includes(callback.type)) return { error: true };
    if (callback.start < 0 || callback.end > source.length || callback.start >= callback.end) return { error: true };
    callbackRanges.push({ start: callback.start, end: callback.end, helper: helper.id.name });
  }
  return { callbackRanges };
}

/**
 * Only this reviewed helper module gets browser realms. The parameter/import contract and
 * lexical references are checked before any callback source is projected or browser-linted.
 */
function deriveBrowserRealmPlan(relativePath, source) {
  if (relativePath !== REVIEWED_HELPER) return { callbackRanges: [], browserCallbacks: [] };
  let parsed;
  try { parsed = parseSource(source); } catch { return { error: 'unsupported' }; }
  if (!parsed) return { error: 'unsupported' };
  const { ast, scopeManager } = parsed;
  if (!withinAstLimit(ast)) return { error: 'over-limit' };
  let scope;
  try { scope = scopeInformation(scopeManager); } catch { return { error: 'unsupported' }; }
  if (!isPlaywrightImport(ast, scope)) return { error: 'unsupported' };
  const helpers = topLevelReviewedFunctions(ast);
  if (!helpers || REVIEWED_FUNCTIONS.some(name => !helpers.has(name))) return { error: 'unsupported' };

  const callbackRanges = [];
  for (const name of REVIEWED_FUNCTIONS) {
    let result;
    try { result = rangesForHelper(helpers.get(name), scope, source); }
    catch { return { error: 'unsupported' }; }
    if (result.error) return { error: 'unsupported' };
    callbackRanges.push(...result.callbackRanges);
  }
  callbackRanges.sort((a, b) => a.start - b.start);
  const uniqueRanges = [];
  for (const range of callbackRanges) {
    const previous = uniqueRanges[uniqueRanges.length - 1];
    if (previous && range.start < previous.end) return { error: 'unsupported' };
    uniqueRanges.push(range);
  }
  const browserCallbacks = uniqueRanges.map(range => ({ ...range, source: source.slice(range.start, range.end) }));
  return { callbackRanges: uniqueRanges, browserCallbacks };
}

function projectNodeSource(source, callbackRanges) {
  if (callbackRanges.length === 0) return source;
  const projected = source.split('');
  for (const { start, end } of callbackRanges) {
    let placeholder = false;
    for (let index = start; index < end; index += 1) {
      if (projected[index] === '\r' || projected[index] === '\n') continue;
      if (!placeholder) { projected[index] = '0'; placeholder = true; }
      else projected[index] = ' ';
    }
    if (!placeholder) throw new Error('Empty browser callback range');
  }
  return projected.join('');
}

function lineStarts(source) {
  const starts = [0];
  for (let index = 0; index < source.length; index += 1) {
    if (source[index] === '\r') {
      if (source[index + 1] === '\n') index += 1;
      starts.push(index + 1);
    } else if (source[index] === '\n') starts.push(index + 1);
  }
  return starts;
}

function offsetAt(starts, line, column) {
  if (!Number.isInteger(line) || line < 1 || line > starts.length || !Number.isInteger(column) || column < 1) return null;
  return starts[line - 1] + column - 1;
}

function locationAt(starts, offset, sourceLength) {
  if (!Number.isInteger(offset) || offset < 0 || offset > sourceLength) return null;
  let low = 0;
  let high = starts.length;
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2);
    if (starts[middle] <= offset) low = middle;
    else high = middle;
  }
  return { line: low + 1, column: offset - starts[low] + 1 };
}

function mapWrappedMessage(message, callback, source) {
  const callbackSource = callback.source;
  const starts = lineStarts(`(${callbackSource});`);
  const sourceStarts = lineStarts(source);
  const wrapperOffset = offsetAt(starts, message.line, message.column);
  const callbackOffset = wrapperOffset === null ? null : wrapperOffset - 1;
  if (callbackOffset === null || callbackOffset < 0 || callbackOffset >= callbackSource.length) return null;
  const mapped = locationAt(sourceStarts, callback.start + callbackOffset, source.length);
  if (!mapped) return null;
  if (message.endLine !== undefined || message.endColumn !== undefined) {
    const endOffset = offsetAt(starts, message.endLine, message.endColumn);
    const callbackEndOffset = endOffset === null ? null : endOffset - 1;
    if (callbackEndOffset === null || callbackEndOffset < 0 || callbackEndOffset > callbackSource.length
      || !locationAt(sourceStarts, callback.start + callbackEndOffset, source.length)) return null;
  }
  return mapped;
}

async function lintCollectedSources(sources, realmPlans, root, options, helpers) {
  const { reportFailure, makeDiagnostic, maxDiagnostics } = helpers;
  let eslint;
  try { eslint = createSourceLintEngine(root, options.ESLintClass || undefined); }
  catch { return reportFailure('config-invalid', '<selection>'); }

  const failures = [];
  const lintedPaths = [];
  let browserEslint;
  for (const [relativePath, item] of sources) {
    let effectiveConfig;
    try { effectiveConfig = await eslint.calculateConfigForFile(item.absolutePath); }
    catch { return reportFailure('config-invalid', relativePath); }
    if (!effectiveConfig) return reportFailure('ignored-file', relativePath);
    if (!effectiveConfigIsSafe(effectiveConfig)) return reportFailure('config-invalid', relativePath);

    const plan = realmPlans.get(relativePath);
    let nodeSource;
    try { nodeSource = projectNodeSource(item.source, plan.callbackRanges); }
    catch { return reportFailure('lint-output-invalid', relativePath); }
    let results;
    try { results = await eslint.lintText(nodeSource, { filePath: item.absolutePath }); }
    catch { return reportFailure('lint-output-invalid', relativePath); }
    if (!Array.isArray(results) || results.length !== 1) return reportFailure('lint-output-invalid', relativePath);
    const result = results[0];
    if (!result || path.resolve(result.filePath) !== item.absolutePath) return reportFailure('lint-output-invalid', relativePath);
    if (result.messages.some(message => message.messageId === 'file-ignored')) return reportFailure('ignored-file', relativePath);
    lintedPaths.push(relativePath);
    for (const message of result.messages) {
      if (failures.length >= maxDiagnostics) break;
      failures.push(makeDiagnostic(message.fatal ? 'source-parse-failed' : 'lint-failed', relativePath, {
        line: message.line,
        column: message.column,
        rule: message.ruleId === 'no-undef' ? 'no-undef' : undefined,
      }));
    }

    for (const callback of plan.browserCallbacks) {
      if (!browserEslint) {
        try { browserEslint = createBrowserSourceLintEngine(root, options.BrowserESLintClass || undefined); }
        catch { return reportFailure('config-invalid', relativePath); }
      }
      let browserConfig;
      try { browserConfig = await browserEslint.calculateConfigForFile(item.absolutePath); }
      catch { return reportFailure('config-invalid', relativePath); }
      if (!browserConfig || !effectiveBrowserConfigIsSafe(browserConfig)) return reportFailure('config-invalid', relativePath);

      let browserResults;
      try { browserResults = await browserEslint.lintText(`(${callback.source});`, { filePath: item.absolutePath }); }
      catch { return reportFailure('lint-output-invalid', relativePath); }
      if (!Array.isArray(browserResults) || browserResults.length !== 1) return reportFailure('lint-output-invalid', relativePath);
      const browserResult = browserResults[0];
      if (!browserResult || path.resolve(browserResult.filePath) !== item.absolutePath) return reportFailure('lint-output-invalid', relativePath);
      if (browserResult.messages.some(message => message.messageId === 'file-ignored')) return reportFailure('ignored-file', relativePath);
      for (const message of browserResult.messages) {
        if (failures.length >= maxDiagnostics) break;
        const location = mapWrappedMessage(message, callback, item.source);
        if (!location) return reportFailure('lint-output-invalid', relativePath);
        failures.push(makeDiagnostic(message.fatal ? 'source-parse-failed' : 'lint-failed', relativePath, {
          line: location.line,
          column: location.column,
          rule: message.ruleId === 'no-undef' ? 'no-undef' : undefined,
        }));
      }
    }
  }

  if (lintedPaths.length !== sources.size) return reportFailure('lint-output-invalid', '<selection>');
  return { ok: failures.length === 0, files: lintedPaths, diagnostics: failures };
}

module.exports = {
  deriveBrowserRealmPlan,
  projectNodeSource,
  mapWrappedMessage,
  lintCollectedSources,
};
