'use strict';

const path = require('path');

const DEFAULT_JEST_TIMEOUT_MS = 5000;
const JEST_TIMEOUT_CLASSES = Object.freeze({
  integration: 15000,
  'cold-server': 30000,
  native: 300000
});

const TEST_CALL_NAMES = new Set(['test', 'it']);
const TEST_MODIFIER_NAMES = new Set(['each', 'only', 'skip', 'concurrent', 'failing']);
const JEST_HOOK_CALL_NAMES = new Set(['beforeEach', 'afterEach', 'beforeAll', 'afterAll']);
const SUBPROCESS_CALL_NAMES = new Set(['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']);
const CHILD_PROCESS_OBJECT_NAMES = new Set(['child_process', 'childProcess', 'cp']);
const HTTP_BOUNDARY_NAMES = new Set(['request', 'fetch', 'supertest', 'createServer', 'listen']);
const NATIVE_OPERATION_NAMES = new Set(['initialize', 'backup', 'restore', 'verify', 'runNative', 'runNativeCommand']);
const NATIVE_DATABASE_METHODS = new Set(['exec']);

const PROCESS_INTEGRATION_TEST_FILES = new Set([
  // Audited local Git/Node worker fixtures are process-backed integrations, not native engines.
  'tests/delivery-source-hook-native.test.js',
  'tests/source-push-recovery-native-observation.test.js'
]);

// Approval binds the test title to the exact callback token stream. A matching title alone
// never exempts a changed/helpfully renamed body from integration classification.
const FAST_CLI_SMOKE_CALLBACKS = new Map([
  ['mirror-server prints usage on empty invocation or help', '8e975c3d7ecff5d25371df6a268bc1431f5838fb845cda49b32c533df227c0a8'],
  ['detect-flaky-tests handles --help flag', '8947ca276e55d6a66c731fde9675fc989d91b9c60e6105bf6f5cd47cc0206f18'],
  ['check-test-hygiene handles --help flag', 'ae783991546ae81e553002b4d0dfda5d966b0d597ed8723eb7dc200d04e71101'],
  ['check-schema-versions handles --help flag and passes on clean registry', '8e0eab1781685895c4541dc5ae10de5d6186be2d5f84074f19ccac1147539340'],
  ['report-data-versions enforces read-only mode against write flags', 'b802c38678f405fce9e10d9ea5924fe49ab484096ee4a27b4a76cecf83b53113'],
  ['portable-receipt CLI reports usage when invoked without valid arguments', '85c567e0a964f008a523f4c89c2bcfabd8913346d2880572591ef5f01ed2c4fc']
]);
const FAST_CLI_SMOKE_FILE = 'tests/gandalf-command-integration.test.js';

function staticNumericValue(node, constants = new Map()) {
  if (!node) return null;
  if (node.type === 'Literal' && typeof node.value === 'number') return node.value;
  if (node.type === 'Identifier') return constants.has(node.name) ? constants.get(node.name) : null;
  if (node.type === 'UnaryExpression' && (node.operator === '+' || node.operator === '-')) {
    const value = staticNumericValue(node.argument, constants);
    return value === null ? null : node.operator === '-' ? -value : value;
  }
  return null;
}

function collectTopLevelNumericConstants(ast) {
  const constants = new Map();
  for (const statement of ast.body || []) {
    if (statement.type !== 'VariableDeclaration' || statement.kind !== 'const') continue;
    for (const declaration of statement.declarations) {
      if (declaration.id.type !== 'Identifier') continue;
      const value = staticNumericValue(declaration.init, constants);
      if (value !== null) constants.set(declaration.id.name, value);
    }
  }
  return constants;
}

function calleeRootName(callee) {
  if (!callee) return null;
  if (callee.type === 'Identifier') return callee.name;
  if (callee.type === 'MemberExpression') return calleeRootName(callee.object);
  if (callee.type === 'CallExpression') return calleeRootName(callee.callee);
  if (callee.type === 'TaggedTemplateExpression') return calleeRootName(callee.tag);
  return null;
}

function calleePropertyNames(callee, names = []) {
  if (!callee) return names;
  if (callee.type === 'MemberExpression') {
    if (callee.optional) names.push('$optional-member');
    const property = callee.computed
      ? callee.property.type === 'Literal' && typeof callee.property.value === 'string'
        ? callee.property.value
        : '$dynamic-member'
      : callee.property.name;
    names.push(property);
    return calleePropertyNames(callee.object, names);
  }
  if (callee.type === 'CallExpression') {
    if (callee.optional) names.push('$optional-call');
    return calleePropertyNames(callee.callee, names);
  }
  if (callee.type === 'TaggedTemplateExpression') return calleePropertyNames(callee.tag, names);
  return names;
}

function isFunction(node) {
  return node?.type === 'ArrowFunctionExpression' || node?.type === 'FunctionExpression';
}

function getTestCallInfo(node) {
  if (!node || node.type !== 'CallExpression' || node.optional) return null;
  const rootName = calleeRootName(node.callee);
  if (!TEST_CALL_NAMES.has(rootName)) return null;
  const properties = calleePropertyNames(node.callee);
  if (properties.some(property => !TEST_MODIFIER_NAMES.has(property))) return null;

  // Jest's callback and optional timeout are positions 2 and 3. Require an actual
  // callback; in particular, Playwright's test.skip(condition, reason) is not a Jest test.
  if (isFunction(node.arguments[1])) {
    return {
      kind: 'test',
      callback: node.arguments[1],
      title: node.arguments[0],
      timeout: node.arguments[2] || null
    };
  }

  // Playwright uses test(title, details, callback). Preserve test assertion context but
  // never interpret the callback as a Jest timeout or apply this Jest budget policy.
  if (rootName === 'test' && node.arguments[1]?.type === 'ObjectExpression' && isFunction(node.arguments[2])) {
    return { kind: 'playwright', callback: node.arguments[2], title: node.arguments[0], timeout: null };
  }
  return null;
}

function getJestHookInfo(node) {
  if (!node || node.type !== 'CallExpression' || node.callee.type !== 'Identifier' ||
      !JEST_HOOK_CALL_NAMES.has(node.callee.name) || !isFunction(node.arguments[0])) return null;
  return { kind: 'hook', callback: node.arguments[0], title: null, timeout: node.arguments[1] || null };
}

function walkAst(node, visit) {
  if (!node || typeof node !== 'object') return;
  visit(node);
  for (const key of Object.keys(node)) {
    if (key === 'parent' || key === 'loc') continue;
    const child = node[key];
    if (Array.isArray(child)) {
      for (const item of child) walkAst(item, visit);
    } else if (child && typeof child === 'object') {
      walkAst(child, visit);
    }
  }
}

function getStaticTestTitle(titleNode) {
  if (titleNode?.type === 'Literal' && typeof titleNode.value === 'string') return titleNode.value;
  if (titleNode?.type === 'TemplateLiteral' && titleNode.expressions.length === 0) {
    return titleNode.quasis[0]?.value?.cooked || '';
  }
  return '';
}

function isSubprocessCall(node) {
  if (node?.type !== 'CallExpression') return false;
  const root = calleeRootName(node.callee);
  if (SUBPROCESS_CALL_NAMES.has(root)) return true;
  const member = calleePropertyNames(node.callee)[0];
  return CHILD_PROCESS_OBJECT_NAMES.has(root) && SUBPROCESS_CALL_NAMES.has(member);
}

function isIntegrationBoundaryCall(node) {
  if (isSubprocessCall(node)) return true;
  if (node?.type !== 'CallExpression') return false;
  const root = calleeRootName(node.callee);
  const property = calleePropertyNames(node.callee)[0];
  return HTTP_BOUNDARY_NAMES.has(root) || HTTP_BOUNDARY_NAMES.has(property);
}

function isNativeDatabaseCall(node) {
  if (node?.type !== 'CallExpression') return false;
  const root = calleeRootName(node.callee);
  const properties = calleePropertyNames(node.callee);
  return NATIVE_DATABASE_METHODS.has(properties[0]) && (root === 'db' || properties.includes('db'));
}

function isNamedNativeEngineCall(node) {
  if (node?.type !== 'CallExpression') return false;
  const root = calleeRootName(node.callee);
  const properties = calleePropertyNames(node.callee);
  if (NATIVE_OPERATION_NAMES.has(root) || NATIVE_OPERATION_NAMES.has(properties[0])) return true;

  // A named native executable is an engine boundary; generic Node/Git child processes are not.
  if (!isSubprocessCall(node)) return false;
  const command = node.arguments[0];
  const value = command?.type === 'Literal' && typeof command.value === 'string'
    ? command.value
    : command?.type === 'Identifier' ? command.name : '';
  return /(?:^|[/\\])(?:restic|ffmpeg|sqlite3|native(?:[-_][^/\\]*)?|bw-c\d+)(?:$|\s)/i.test(value);
}

function isNativeEngineCall(node) {
  return isNamedNativeEngineCall(node) || isNativeDatabaseCall(node);
}

function sourceHelperNames(ast, predicate) {
  const names = new Set();
  walkAst(ast, node => {
    let name = null;
    let body = null;
    if (node.type === 'FunctionDeclaration' && node.id) {
      name = node.id.name;
      body = node.body;
    } else if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && isFunction(node.init)) {
      name = node.id.name;
      body = node.init.body;
    }
    if (!name || !body) return;
    let qualifies = false;
    walkAst(body, child => { if (predicate(child)) qualifies = true; });
    if (qualifies) names.add(name);
  });
  return names;
}

function callbackHasCall(callback, predicate, helperNames = new Set()) {
  if (!callback) return false;
  let found = false;
  walkAst(callback.body, node => {
    if (predicate(node)) found = true;
    if (node.type === 'CallExpression' && helperNames.has(calleeRootName(node.callee))) found = true;
  });
  return found;
}

function callbackUsesIdentifier(callback, names) {
  if (!callback) return false;
  let found = false;
  walkAst(callback.body, node => { if (node.type === 'Identifier' && names.has(node.name)) found = true; });
  return found;
}

function hasColdServerStartup(ast) {
  let found = false;
  walkAst(ast, node => {
    if (!isSubprocessCall(node)) return;
    if (node.arguments.some(arg => arg.type === 'ArrayExpression' && arg.elements.some(element =>
      element?.type === 'Literal' && typeof element.value === 'string' && /(?:^|[\\/])server\.js$/.test(element.value)))) found = true;
  });
  return found;
}

function isJestSetTimeoutCall(node) {
  return node?.type === 'CallExpression' && node.callee.type === 'MemberExpression' &&
    !node.callee.computed && !node.callee.optional && node.callee.object.type === 'Identifier' &&
    node.callee.object.name === 'jest' && node.callee.property.name === 'setTimeout';
}

function collectFileTimeouts(ast, constants) {
  const values = [];

  // Jest 30 writes jest.setTimeout to a per-file global symbol; jest-circus copies the
  // final value into testTimeout at run_start. Thus an unconditional setter in a later
  // describe applies to earlier/sibling tests too. Only walk direct registration-time
  // statements; never infer execution through conditionals, loops, helpers, or test bodies.
  function visitExpression(expression) {
    if (!expression || expression.type !== 'CallExpression') return;
    if (isJestSetTimeoutCall(expression)) {
      values.push(expression.arguments.length === 1 ? staticNumericValue(expression.arguments[0], constants) : null);
      return;
    }
    if (calleeRootName(expression.callee) !== 'describe' || !isFunction(expression.arguments[1])) return;
    visitDescribeCallback(expression.arguments[1]);
  }

  function visitStatement(statement) {
    if (statement.type === 'ExpressionStatement') visitExpression(statement.expression);
    else if (statement.type === 'BlockStatement') visitStatements(statement.body);
  }

  function visitStatements(statements) {
    for (const statement of statements || []) visitStatement(statement);
  }

  function visitDescribeCallback(callback) {
    if (callback.body.type === 'BlockStatement') visitStatements(callback.body.body);
    else visitExpression(callback.body);
  }

  visitStatements(ast.body);
  return values;
}

function createJestTimeoutContext(ast, source, tokenIdentity) {
  const numericConstants = collectTopLevelNumericConstants(ast);
  return {
    source,
    tokenIdentity,
    helperNames: sourceHelperNames(ast, isIntegrationBoundaryCall),
    nativeHelperNames: sourceHelperNames(ast, isNativeEngineCall),
    coldServerStartup: hasColdServerStartup(ast),
    numericConstants,
    fileTimeouts: collectFileTimeouts(ast, numericConstants)
  };
}

function testHasIntegrationBoundary(info, context) {
  return callbackHasCall(info.callback, isIntegrationBoundaryCall, context.helperNames);
}

function testHasNativeBoundary(info, context) {
  return callbackHasCall(info.callback, isNativeEngineCall, context.nativeHelperNames);
}

function isAuditedFastCliCallback(filePath, info, context) {
  if (normalizePath(filePath) !== FAST_CLI_SMOKE_FILE || !info.callback) return false;
  const expected = FAST_CLI_SMOKE_CALLBACKS.get(getStaticTestTitle(info.title));
  if (!expected) return false;
  return context.tokenIdentity(context.source.slice(info.callback.start, info.callback.end)) === expected;
}

function normalizePath(file) {
  return String(file || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function classifyTestBudget(filePath, info, context) {
  if (info.kind === 'playwright') return null;
  const normalizedPath = normalizePath(filePath);
  const nativePath = /(?:^|[-/])native(?:[-.]|$)/i.test(normalizedPath);

  // A proved native operation takes priority over any process-integration path: spawn/git
  // alone is never enough to acquire the 300s native class.
  if (info.kind === 'test' && nativePath && testHasNativeBoundary(info, context)) return 'native';

  if (context.coldServerStartup && (info.kind === 'hook'
    ? callbackUsesIdentifier(info.callback, new Set(['server', 'startServer', 'startServerWithRetry', 'stopServer']))
    : testHasIntegrationBoundary(info, context))) return 'cold-server';

  if (info.kind === 'test' && isAuditedFastCliCallback(filePath, info, context)) return null;
  if (info.kind === 'test' && PROCESS_INTEGRATION_TEST_FILES.has(normalizedPath) &&
      testHasIntegrationBoundary(info, context)) return 'integration';
  if (info.kind === 'test' && /(?:^|-)integration\.test\.js$/i.test(path.posix.basename(normalizedPath)) &&
      (testHasIntegrationBoundary(info, context) || /\b(?:integration|real server|real adapter|child process)\b/i.test(getStaticTestTitle(info.title)))) {
    return 'integration';
  }
  return null;
}

function jestTimeoutViolation(filePath, info, context) {
  const budgetClass = classifyTestBudget(filePath, info, context);
  if (!budgetClass) return null;
  const timeoutNode = info.timeout;
  const timeoutValue = timeoutNode
    ? staticNumericValue(timeoutNode, context.numericConstants)
    : context.fileTimeouts.length ? context.fileTimeouts[context.fileTimeouts.length - 1] : null;
  if (Number.isSafeInteger(timeoutValue) && timeoutValue > DEFAULT_JEST_TIMEOUT_MS) return null;

  const expected = JEST_TIMEOUT_CLASSES[budgetClass];
  const reason = timeoutNode || context.fileTimeouts.length
    ? `Explicit Jest timeout must be a static safe integer greater than ${DEFAULT_JEST_TIMEOUT_MS}ms.`
    : `Likely ${budgetClass} case inherits Jest's ${DEFAULT_JEST_TIMEOUT_MS}ms unit default; the reviewed class budget is ${expected}ms.`;
  return `${reason} Add a literal/constant per-test timeout or a file-level jest.setTimeout(...) value greater than ${DEFAULT_JEST_TIMEOUT_MS}ms; use @hygiene-exempt: jest-test-timeout (<reason>) only for a documented exception.`;
}

module.exports = {
  createJestTimeoutContext,
  getJestHookInfo,
  getTestCallInfo,
  jestTimeoutViolation
};
