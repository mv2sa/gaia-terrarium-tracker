'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { isBuiltin } = require('node:module');

const acorn = require('acorn');
const { createSourceLintEngine, effectiveConfigIsSafe } = require('./test-source-lint-config');
const { resolveFixtureCopyEdges } = require('./test-source-lint-fixture-edges');

const MAX_SELECTED_TESTS = 123;
const MAX_CLOSURE_FILES = 256;
const MAX_AST_NODES_PER_FILE = 100000;
const MAX_SOURCE_FILE_BYTES = 512 * 1024;
const MAX_TOTAL_SOURCE_BYTES = 4 * 1024 * 1024;
const MAX_DIAGNOSTICS = 40;
const MAX_PATH_LENGTH = 240;

const DIAGNOSTIC_MESSAGES = Object.freeze({
  'bad-selection': 'Selection must contain repository-relative tests/*.test.js paths.',
  'over-limit': 'Selected test source limit exceeded.',
  'unsupported-file': 'Selected source type or path is unsupported.',
  'missing-file': 'A selected source file is unavailable.',
  'symlinked-file': 'A selected source path contains a symbolic link.',
  'escaped-path': 'A selected source path escapes the repository test tree.',
  'source-read-failed': 'A selected source file could not be read safely.',
  'unresolved-helper': 'A static test-helper import could not be resolved safely.',
  'unsafe-helper-import': 'A static test-helper import is outside the supported test tree.',
  'source-parse-failed': 'A selected source could not be analyzed for static imports.',
  'ignored-file': 'ESLint ignored or omitted a selected source file.',
  'config-invalid': 'The explicit test-source ESLint configuration is unavailable.',
  'lint-output-invalid': 'ESLint did not return one result for every selected source.',
  'lint-failed': 'The selected source contains an undefined identifier.',
  'internal-error': 'Test-source linting could not be completed safely.',
});

const JEST_LOADERS = new Set(['mock', 'doMock', 'requireActual', 'requireMock']);

function isWithin(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function toRepoPath(root, absolutePath) {
  return path.relative(root, absolutePath).split(path.sep).join('/');
}

function makeDiagnostic(code, file, extra = {}) {
  const diagnostic = {
    code,
    message: DIAGNOSTIC_MESSAGES[code] || DIAGNOSTIC_MESSAGES['internal-error'],
  };
  if (typeof file === 'string' && file.length <= MAX_PATH_LENGTH) diagnostic.file = file;
  if (Number.isInteger(extra.line) && extra.line > 0) diagnostic.line = extra.line;
  if (Number.isInteger(extra.column) && extra.column > 0) diagnostic.column = extra.column;
  if (extra.rule === 'no-undef') diagnostic.rule = 'no-undef';
  return diagnostic;
}

function reportFailure(code, file) {
  return { ok: false, files: [], diagnostics: [makeDiagnostic(code, file)] };
}

function validSelectedPath(candidate) {
  return typeof candidate === 'string'
    && candidate.length > 0
    && candidate.length <= MAX_PATH_LENGTH
    && !candidate.includes('\0')
    && !candidate.includes('\\')
    && !path.isAbsolute(candidate)
    && candidate.startsWith('tests/')
    && candidate.endsWith('.test.js')
    && path.posix.normalize(candidate) === candidate
    && !candidate.split('/').some((part) => part === '' || part === '.' || part === '..');
}

function inspectRegularFile(root, testsRoot, relativePath, fileSystem) {
  const absolutePath = path.resolve(root, relativePath);
  if (!isWithin(root, absolutePath) || !isWithin(testsRoot, absolutePath)) {
    return { error: 'escaped-path' };
  }

  const segments = path.relative(root, absolutePath).split(path.sep);
  let current = root;
  for (let index = 0; index < segments.length; index += 1) {
    current = path.join(current, segments[index]);
    let stat;
    try {
      stat = fileSystem.lstatSync(current);
    } catch {
      return { error: 'missing-file' };
    }
    if (stat.isSymbolicLink()) return { error: 'symlinked-file' };
    if (index < segments.length - 1 && !stat.isDirectory()) return { error: 'missing-file' };
    if (index === segments.length - 1 && !stat.isFile()) return { error: 'unsupported-file' };
  }

  let realPath;
  try {
    realPath = fileSystem.realpathSync(absolutePath);
  } catch {
    return { error: 'missing-file' };
  }
  if (!isWithin(root, realPath) || !isWithin(testsRoot, realPath)) return { error: 'escaped-path' };

  return { absolutePath, relativePath: toRepoPath(root, absolutePath) };
}

function isStaticString(node) {
  return node && node.type === 'Literal' && typeof node.value === 'string';
}

function memberCall(node, objectName, propertyName) {
  const expression = node && node.type === 'ChainExpression' ? node.expression : node;
  return expression
    && expression.type === 'CallExpression'
    && expression.callee
    && expression.callee.type === 'MemberExpression'
    && expression.callee.object
    && expression.callee.object.type === 'Identifier'
    && expression.callee.object.name === objectName
    && !expression.callee.computed
    && expression.callee.property
    && expression.callee.property.type === 'Identifier'
    && expression.callee.property.name === propertyName
    ? expression
    : null;
}

function patternNames(pattern, names = []) {
  if (!pattern || typeof pattern !== 'object') return names;
  if (pattern.type === 'Identifier') names.push(pattern.name);
  else if (pattern.type === 'MemberExpression') {
    const root = memberRootIdentifier(pattern);
    if (root) names.push(root);
  }
  else if (pattern.type === 'RestElement') patternNames(pattern.argument, names);
  else if (pattern.type === 'AssignmentPattern') patternNames(pattern.left, names);
  else if (pattern.type === 'ArrayPattern') pattern.elements.forEach((element) => patternNames(element, names));
  else if (pattern.type === 'ObjectPattern') {
    pattern.properties.forEach((property) => patternNames(property.type === 'RestElement' ? property.argument : property.value, names));
  }
  return names;
}

function patternIdentifiers(pattern, identifiers = []) {
  if (!pattern || typeof pattern !== 'object') return identifiers;
  if (pattern.type === 'Identifier') identifiers.push(pattern);
  else if (pattern.type === 'RestElement') patternIdentifiers(pattern.argument, identifiers);
  else if (pattern.type === 'AssignmentPattern') patternIdentifiers(pattern.left, identifiers);
  else if (pattern.type === 'ArrayPattern') pattern.elements.forEach(element => patternIdentifiers(element, identifiers));
  else if (pattern.type === 'ObjectPattern') {
    pattern.properties.forEach(property => patternIdentifiers(property.type === 'RestElement' ? property.argument : property.value, identifiers));
  }
  return identifiers;
}

function collectStaticBindings(ast, nodes) {
  const bindings = new Map();
  const bindingIdentifiers = new Set();
  const topLevelDeclarators = new Map();
  for (const statement of ast.body) {
    if (statement.type !== 'VariableDeclaration') continue;
    for (const declaration of statement.declarations) {
      if (declaration.id.type === 'Identifier') {
        topLevelDeclarators.set(declaration.id.name, { declaration, kind: statement.kind });
      }
    }
  }

  const add = (name, node) => {
    if (!bindings.has(name)) bindings.set(name, []);
    bindings.get(name).push({ node, topLevel: topLevelDeclarators.get(name)?.declaration === node });
  };
  const addPattern = (pattern, node) => {
    for (const identifier of patternIdentifiers(pattern)) {
      bindingIdentifiers.add(identifier);
      add(identifier.name, node);
    }
  };
  for (const node of nodes) {
    if (node.type === 'VariableDeclarator') addPattern(node.id, node);
    else if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression') {
      if (node.id) { bindingIdentifiers.add(node.id); add(node.id.name, node); }
      node.params.forEach(parameter => addPattern(parameter, node));
    } else if (node.type === 'ArrowFunctionExpression') {
      node.params.forEach(parameter => addPattern(parameter, node));
    } else if (node.type === 'ClassDeclaration' || node.type === 'ClassExpression') {
      if (node.id) { bindingIdentifiers.add(node.id); add(node.id.name, node); }
    } else if (node.type === 'CatchClause' && node.param) {
      addPattern(node.param, node);
    } else if (node.type === 'ImportSpecifier' || node.type === 'ImportDefaultSpecifier' || node.type === 'ImportNamespaceSpecifier') {
      bindingIdentifiers.add(node.local);
      add(node.local.name, node);
    }
  }
  return { bindings, topLevelDeclarators, bindingIdentifiers };
}

function memberRootIdentifier(node) {
  let current = node;
  while (current?.type === 'MemberExpression') current = current.object;
  return current?.type === 'Identifier' ? current.name : null;
}

function writtenIdentifiers(nodes) {
  const writes = new Set();
  for (const node of nodes) {
    if (node.type === 'AssignmentExpression') {
      const names = patternNames(node.left);
      const root = memberRootIdentifier(node.left);
      if (root) names.push(root);
      names.forEach(name => writes.add(name));
    } else if (node.type === 'UpdateExpression') {
      const names = patternNames(node.argument);
      const root = memberRootIdentifier(node.argument);
      if (root) names.push(root);
      names.forEach(name => writes.add(name));
    } else if (node.type === 'UnaryExpression' && node.operator === 'delete') {
      const names = patternNames(node.argument);
      const root = memberRootIdentifier(node.argument);
      if (root) names.push(root);
      names.forEach(name => writes.add(name));
    } else if (node.type === 'ForInStatement' || node.type === 'ForOfStatement') {
      const targets = node.left.type === 'VariableDeclaration' ? node.left.declarations.map(declaration => declaration.id) : [node.left];
      for (const target of targets) {
        const names = patternNames(target);
        const root = memberRootIdentifier(target);
        if (root) names.push(root);
        names.forEach(name => writes.add(name));
      }
    }
  }
  return writes;
}

function aliasesIdentifier(node, name) {
  const value = node?.type === 'VariableDeclarator' ? node.init
    : node?.type === 'AssignmentExpression' ? node.right : null;
  if (value?.type === 'Identifier') return value.name === name;
  if (value?.type !== 'MemberExpression' || memberRootIdentifier(value) !== name) return false;
  const property = value.computed && isStaticString(value.property) ? value.property.value
    : !value.computed && value.property?.type === 'Identifier' ? value.property.name : null;
  if (name === 'module') return property === 'require';
  if (name === 'require') return property === 'resolve';
  if (name === 'jest') return JEST_LOADERS.has(property);
  return true;
}

function globalBindingMutated(name, nodes) {
  return nodes.some(node => {
    if (node.type === 'CallExpression' && node.callee?.type === 'MemberExpression') {
      const owner = node.callee.object?.type === 'Identifier' ? node.callee.object.name : null;
      const method = node.callee.property?.type === 'Identifier' ? node.callee.property.name : null;
      const mutators = owner === 'Object' ? ['assign', 'defineProperty', 'setPrototypeOf']
        : owner === 'Reflect' ? ['set', 'defineProperty', 'setPrototypeOf'] : [];
      if (mutators.includes(method) && node.arguments.some(argument => argument.type === 'Identifier' && argument.name === name)) {
        return true;
      }
    }
    let target;
    if (node.type === 'AssignmentExpression') target = node.left;
    else if (node.type === 'UpdateExpression') target = node.argument;
    else if (node.type === 'UnaryExpression' && node.operator === 'delete') target = node.argument;
    else if (node.type === 'ForInStatement' || node.type === 'ForOfStatement') {
      const targets = node.left.type === 'VariableDeclaration' ? node.left.declarations.map(declaration => declaration.id) : [node.left];
      return targets.some(candidate => patternNames(candidate).includes(name));
    }
    else return false;
    if (target.type !== 'MemberExpression' && patternNames(target).includes(name)) return true;
    if (target.type !== 'MemberExpression' || memberRootIdentifier(target) !== name) return false;
    const property = target.computed && isStaticString(target.property) ? target.property.value
      : !target.computed && target.property?.type === 'Identifier' ? target.property.name : null;
    if (name === 'module') return property === 'require';
    if (name === 'require') return property === 'resolve';
    if (name === 'jest') return JEST_LOADERS.has(property);
    return true;
  });
}

function trustedGlobal(name, nodes, bindings) {
  if ((bindings.get(name)?.length || 0) > 0 || globalBindingMutated(name, nodes)) return false;
  return !nodes.some(node => aliasesIdentifier(node, name));
}

function trustedBuiltinAliases(ast, nodes, bindings, topLevelDeclarators) {
  const aliases = new Map();
  if (!trustedGlobal('require', nodes, bindings)) return aliases;
  const writes = writtenIdentifiers(nodes);
  for (const [name, topLevel] of topLevelDeclarators) {
    const binding = bindings.get(name);
    if (!binding || binding.length !== 1 || !binding[0].topLevel) continue;
    const init = topLevel.declaration.init;
    if (!init || init.type !== 'CallExpression' || !init.callee || init.callee.type !== 'Identifier'
      || init.callee.name !== 'require' || init.arguments.length !== 1 || !isStaticString(init.arguments[0])) continue;
    const moduleName = init.arguments[0].value.replace(/^node:/, '');
    if (['fs', 'path', 'os'].includes(moduleName) && !writes.has(name) && !globalBindingMutated(name, nodes)) {
      aliases.set(name, moduleName);
    }
  }
  return aliases;
}

function hasSafePathSegments(values) {
  return values.length > 0 && values.every((value) => isStaticString(value)
    && value.value.length > 0
    && !path.isAbsolute(value.value)
    && !value.value.includes('\\')
    && !value.value.includes('\0')
    && !value.value.split('/').some((segment) => segment === '..' || segment === '.'));
}

function isTemporaryDirectoryValue(node, aliases, testsRoot, fileSystem) {
  const mkdtemp = memberCall(node, [...aliases].find(([, moduleName]) => moduleName === 'fs')?.[0], 'mkdtempSync');
  if (!mkdtemp || mkdtemp.arguments.length !== 1) return false;
  const pathAlias = [...aliases].find(([, moduleName]) => moduleName === 'path')?.[0];
  const pathJoin = memberCall(mkdtemp.arguments[0], pathAlias, 'join');
  if (!pathJoin || pathJoin.arguments.length < 1) return false;
  const osAlias = [...aliases].find(([, moduleName]) => moduleName === 'os')?.[0];
  const tmpdir = memberCall(pathJoin.arguments[0], osAlias, 'tmpdir');
  if (!tmpdir || tmpdir.arguments.length !== 0 || !hasSafePathSegments(pathJoin.arguments.slice(1))) return false;

  try {
    const prefix = path.join(require('node:os').tmpdir(), ...pathJoin.arguments.slice(1).map((part) => part.value));
    const realParent = fileSystem.realpathSync(path.dirname(prefix));
    return !isWithin(testsRoot, realParent);
  } catch {
    return false;
  }
}

function temporaryRootNames(ast, nodes, bindings, topLevelDeclarators, aliases, testsRoot, fileSystem) {
  const candidates = new Set();
  for (const node of nodes) {
    if (node.type !== 'CallExpression') continue;
    const pathAlias = [...aliases].find(([, moduleName]) => moduleName === 'path')?.[0];
    const join = memberCall(node, pathAlias, 'join');
    if (join && join.arguments[0]?.type === 'Identifier') candidates.add(join.arguments[0].name);
  }

  const safeRoots = new Set();
  for (const name of candidates) {
    const binding = bindings.get(name);
    const topLevel = topLevelDeclarators.get(name);
    if (!topLevel || !binding || binding.length !== 1 || !binding[0].topLevel) continue;
    let safeWrites = 0;
    let hasUnsafeWrite = false;
    if (topLevel.declaration.init) {
      if (isTemporaryDirectoryValue(topLevel.declaration.init, aliases, testsRoot, fileSystem)) safeWrites += 1;
      else hasUnsafeWrite = true;
    }
    for (const node of nodes) {
      if (node.type === 'AssignmentExpression' && patternNames(node.left).includes(name)) {
        if (node.left.type === 'Identifier' && node.left.name === name && node.operator === '=' &&
            isTemporaryDirectoryValue(node.right, aliases, testsRoot, fileSystem)) safeWrites += 1;
        else hasUnsafeWrite = true;
      } else if (node.type === 'UpdateExpression' && patternNames(node.argument).includes(name)) hasUnsafeWrite = true;
      else if (node.type === 'UnaryExpression' && node.operator === 'delete' && patternNames(node.argument).includes(name)) {
        hasUnsafeWrite = true;
      } else if (node.type === 'ForInStatement' || node.type === 'ForOfStatement') {
        const targets = node.left.type === 'VariableDeclaration' ? node.left.declarations.map(declaration => declaration.id) : [node.left];
        if (targets.some(target => patternNames(target).includes(name))) hasUnsafeWrite = true;
      }
    }
    if (safeWrites > 0 && !hasUnsafeWrite) safeRoots.add(name);
  }
  return safeRoots;
}

function isProvenExternalPathJoin(node, safeRoots, aliases) {
  const pathAlias = [...aliases].find(([, moduleName]) => moduleName === 'path')?.[0];
  const join = memberCall(node, pathAlias, 'join');
  if (!join || join.arguments.length < 2 || join.arguments[0].type !== 'Identifier'
    || !safeRoots.has(join.arguments[0].name)) return false;
  return hasSafePathSegments(join.arguments.slice(1));
}

function loaderKind(call) {
  const callee = call?.callee?.type === 'ChainExpression' ? call.callee.expression : call?.callee;
  if (callee?.type === 'Identifier' && callee.name === 'require') return 'require';
  if (callee?.type !== 'MemberExpression' || callee.computed) return null;
  const name = callee.property?.type === 'Identifier' ? callee.property.name : null;
  if (callee.object?.type === 'Identifier' && callee.object.name === 'require' && name === 'resolve') return 'require-resolve';
  if (callee.object?.type === 'Identifier' && callee.object.name === 'module' && name === 'require') return 'module-require';
  if (callee.object?.type === 'Identifier' && callee.object.name === 'jest' && JEST_LOADERS.has(name)) return `jest-${name}`;
  return null;
}

function staticMemberName(node) {
  return node?.type === 'MemberExpression' && !node.computed && node.property?.type === 'Identifier'
    ? node.property.name : null;
}

function requireMetadataMember(node) {
  if (node?.type !== 'MemberExpression') return false;
  if (node.object?.type === 'Identifier' && node.object.name === 'require') {
    return !node.computed && ['main', 'cache'].includes(staticMemberName(node));
  }
  if (requireMetadataMember(node.object)) return !['require', 'resolve'].includes(staticMemberName(node));
  return false;
}

function nonReferenceIdentifier(node, parent, bindingIdentifiers) {
  if (bindingIdentifiers.has(node)) return true;
  if (parent?.type === 'MemberExpression' && parent.property === node && !parent.computed) return true;
  if (parent?.type === 'Property' && parent.key === node && !parent.computed && !parent.shorthand) return true;
  if (parent?.type === 'MethodDefinition' && parent.key === node && !parent.computed) return true;
  if (parent?.type === 'LabeledStatement' && parent.label === node) return true;
  if ((parent?.type === 'BreakStatement' || parent?.type === 'ContinueStatement') && parent.label === node) return true;
  return false;
}

function hasUnsupportedLoaderRootUse(nodes, parents, bindings, bindingIdentifiers, loaderCalls) {
  const moduleIsGlobal = !bindings.has('module');
  const jestIsGlobal = !bindings.has('jest');
  const admittedCallMembers = new Map();
  const allowedRoots = new Set();
  for (const { call, kind } of loaderCalls) {
    const callee = call.callee?.type === 'ChainExpression' ? call.callee.expression : call.callee;
    if (callee?.type === 'Identifier' && kind === 'require') allowedRoots.add(callee);
    else if (callee?.type === 'MemberExpression') {
      admittedCallMembers.set(callee, kind);
      if (callee.object?.type === 'Identifier') allowedRoots.add(callee.object);
    }
  }

  for (const node of nodes) {
    if (node.type === 'MemberExpression') {
      const property = staticMemberName(node);
      const root = memberRootIdentifier(node);
      if (root === 'require') {
        if (admittedCallMembers.get(node) === 'require-resolve' && property === 'resolve') continue;
        if (requireMetadataMember(node)) {
          let metadata = node;
          while (metadata.type === 'MemberExpression' && metadata.object.type === 'MemberExpression') metadata = metadata.object;
          if (metadata.object?.type === 'Identifier' && metadata.object.name === 'require') allowedRoots.add(metadata.object);
          continue;
        }
        return true;
      }
      if (moduleIsGlobal && node.object?.type === 'Identifier' && node.object.name === 'module' &&
          (node.computed || property === 'require')) {
        if (!node.computed && property === 'require' && admittedCallMembers.get(node) === 'module-require') continue;
        return true;
      }
      if (jestIsGlobal && node.object?.type === 'Identifier' && node.object.name === 'jest' &&
          (node.computed || JEST_LOADERS.has(property))) {
        const kind = admittedCallMembers.get(node);
        if (!node.computed && kind === `jest-${property}`) continue;
        return true;
      }
    } else if (node.type === 'CallExpression') {
      const callee = node.callee?.type === 'ChainExpression' ? node.callee.expression : node.callee;
      if (callee?.type === 'MemberExpression' && memberRootIdentifier(callee) === 'require' &&
          admittedCallMembers.get(callee) !== 'require-resolve' && requireMetadataMember(callee)) return true;
    } else if (node.type === 'Identifier' && node.name === 'require' &&
        !nonReferenceIdentifier(node, parents.get(node), bindingIdentifiers) && !allowedRoots.has(node)) {
      return true;
    }
  }
  return false;
}

function staticImports(source, importer, root, testsRoot, fileSystem) {
  let ast;
  try {
    ast = acorn.parse(source, {
      ecmaVersion: 'latest',
      sourceType: 'module',
      locations: false,
      ranges: false,
    });
  } catch {
    return { error: 'source-parse-failed' };
  }

  const imports = [];
  const dynamicImportArguments = [];
  const loaderCalls = [];
  const pendingNodes = [{ node: ast, parent: null }];
  const parents = new Map();
  const nodes = [];
  let visitedNodes = 0;
  while (pendingNodes.length > 0) {
    const pending = pendingNodes.pop();
    const node = pending.node;
    if (!node || typeof node !== 'object') continue;
    if (Array.isArray(node)) {
      for (const child of node) {
        if (child && typeof child === 'object') pendingNodes.push({ node: child, parent: pending.parent });
        if (pendingNodes.length > MAX_AST_NODES_PER_FILE) return { error: 'over-limit' };
      }
      continue;
    }
    visitedNodes += 1;
    if (visitedNodes > MAX_AST_NODES_PER_FILE) return { error: 'over-limit' };
    nodes.push(node);
    parents.set(node, pending.parent);

    if ((node.type === 'ImportDeclaration'
      || node.type === 'ExportNamedDeclaration'
      || node.type === 'ExportAllDeclaration') && node.source) {
      if (isStaticString(node.source)) imports.push(node.source.value);
      else return { error: 'unsafe-helper-import' };
    } else if (node.type === 'ImportExpression') {
      if (isStaticString(node.source)) imports.push(node.source.value);
      else dynamicImportArguments.push(node.source);
    } else if (node.type === 'CallExpression') {
      const kind = loaderKind(node);
      if (kind) loaderCalls.push({ call: node, kind });
    }

    for (const [key, child] of Object.entries(node)) {
      if (key !== 'parent' && key !== 'loc' && key !== 'range' && key !== 'tokens' && key !== 'comments') {
        if (child && typeof child === 'object') {
          pendingNodes.push({ node: child, parent: node });
          if (pendingNodes.length > MAX_AST_NODES_PER_FILE) return { error: 'over-limit' };
        }
      }
    }
  }

  const { bindings, topLevelDeclarators, bindingIdentifiers } = collectStaticBindings(ast, nodes);
  if (nodes.some(node => ['require', 'module', 'jest'].some(name => aliasesIdentifier(node, name)))) {
    return { error: 'unsafe-helper-import' };
  }
  if (hasUnsupportedLoaderRootUse(nodes, parents, bindings, bindingIdentifiers, loaderCalls)) {
    return { error: 'unsafe-helper-import' };
  }
  for (const { kind } of loaderCalls) {
    const globalName = kind.startsWith('jest-') ? 'jest'
      : kind === 'module-require' ? 'module' : 'require';
    if (!trustedGlobal(globalName, nodes, bindings)) return { error: 'unsafe-helper-import' };
  }
  const aliases = trustedBuiltinAliases(ast, nodes, bindings, topLevelDeclarators);
  const fixtureEdges = resolveFixtureCopyEdges({ importer, loaderCalls, nodes, bindings, aliases,
    collectStaticBindings, writtenIdentifiers, trustedGlobal,
    readSource(relativePath) {
      const inspected = inspectRegularFile(root, testsRoot, relativePath, fileSystem);
      if (inspected.error) return null;
      try {
        const stat = fileSystem.lstatSync(inspected.absolutePath);
        if (!Number.isFinite(stat.size) || stat.size > MAX_SOURCE_FILE_BYTES) return null;
        const content = fileSystem.readFileSync(inspected.absolutePath, 'utf8');
        return typeof content === 'string' && Buffer.byteLength(content, 'utf8') <= MAX_SOURCE_FILE_BYTES
          ? content : null;
      } catch { return null; }
    } });
  if (fixtureEdges.error) return { error: fixtureEdges.error };
  const fixtureTargets = [];
  for (const { call, kind } of loaderCalls) {
    const args = call.arguments;
    if (call.optional || call.callee?.type === 'ChainExpression' || call.callee?.optional ||
        args.some(argument => argument.type === 'SpreadElement')) {
      return { error: 'unsafe-helper-import' };
    }
    if (kind === 'jest-mock' || kind === 'jest-doMock') {
      if (args.length < 1 || args.length > 3 || !isStaticString(args[0])) return { error: 'unsafe-helper-import' };
      imports.push(args[0].value);
      continue;
    }
    if (kind === 'require-resolve') {
      if (args.length < 1 || args.length > 2 || !isStaticString(args[0])) return { error: 'unsafe-helper-import' };
      if (args.length === 2 && args[0].value.startsWith('.')) return { error: 'unsafe-helper-import' };
      imports.push(args[0].value);
      continue;
    }
    if (args.length !== 1) return { error: 'unsafe-helper-import' };
    if (isStaticString(args[0])) {
      imports.push(args[0].value);
      continue;
    }
    const fixtureTargetsForCall = fixtureEdges.edges.get(call);
    if (fixtureTargetsForCall) {
      fixtureTargets.push(...fixtureTargetsForCall);
      continue;
    }
    if (kind.startsWith('jest-')) return { error: 'unsafe-helper-import' };
    dynamicImportArguments.push(args[0]);
  }

  if (dynamicImportArguments.length > 0) {
    const safeRoots = temporaryRootNames(ast, nodes, bindings, topLevelDeclarators, aliases, testsRoot, fileSystem);
    if (dynamicImportArguments.some((argument) => !isProvenExternalPathJoin(argument, safeRoots, aliases))) {
      return { error: 'unsafe-helper-import' };
    }
  }
  return { imports, fixtureTargets, extraSourceBytes: fixtureEdges.sourceBytesRead || 0 };
}

function resolveTestHelper(importer, specifier, root, testsRoot, fileSystem) {
  if (typeof specifier !== 'string' || specifier.length > MAX_PATH_LENGTH
    || specifier.includes('\0') || specifier.includes('\\')) {
    return { error: 'unsafe-helper-import' };
  }

  if (!specifier.startsWith('.')) {
    if (isBuiltin(specifier)) return { ignored: true };
    if (path.isAbsolute(specifier) || specifier.startsWith('file:') || specifier.startsWith('node:')) {
      return { error: 'unsafe-helper-import' };
    }
    return { ignored: true };
  }

  const unresolved = path.resolve(path.dirname(importer), specifier);
  if (!isWithin(root, unresolved)) return { error: 'unsafe-helper-import' };
  if (!isWithin(testsRoot, unresolved)) return { ignored: true };

  const extension = path.extname(unresolved);
  let candidates;
  if (extension) {
    if (extension !== '.js') return { error: 'unsafe-helper-import' };
    candidates = [unresolved];
  } else {
    candidates = [`${unresolved}.js`, path.join(unresolved, 'index.js')];
  }

  const found = [];
  for (const candidate of candidates) {
    const relative = toRepoPath(root, candidate);
    if (relative.length > MAX_PATH_LENGTH) return { error: 'unsafe-helper-import' };
    if (!isWithin(testsRoot, candidate)) return { error: 'unsafe-helper-import' };
    let stat;
    try {
      stat = fileSystem.lstatSync(candidate);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink()) return { error: 'symlinked-file', file: relative };
    if (stat.isFile()) found.push(relative);
  }
  if (found.length !== 1) return { error: 'unresolved-helper', file: toRepoPath(root, unresolved) };
  return { relativePath: found[0] };
}

function includeFixtureCopyTargets(imports, root, testsRoot, fileSystem, sources, pending) {
  for (const fixtureTarget of imports) {
    const inspected = inspectRegularFile(root, root, fixtureTarget, fileSystem);
    if (inspected.error) return reportFailure(inspected.error, fixtureTarget);
    if (!isWithin(testsRoot, inspected.absolutePath) || sources.has(inspected.relativePath) ||
        pending.includes(inspected.relativePath)) continue;
    if (sources.size + pending.length >= MAX_CLOSURE_FILES) return reportFailure('over-limit', '<selection>');
    pending.push(inspected.relativePath);
  }
  return null;
}

/**
 * Lints a bounded selection of repository-relative Jest test files and their static
 * relative JavaScript helper closure. The checker only reads candidate sources; it
 * never executes tests, writes canaries, or uses the repository's ambient ESLint config.
 *
 * @param {string[]} selectedPaths Repository-relative Jest test paths under tests/.
 * @param {object} [options] Internal injection seams for focused tests.
 * @param {string} [options.rootDir=process.cwd()] Absolute or relative repository root.
 * @param {object} [options.fileSystem] Filesystem API implementing sync lstat/realpath/read.
 * @returns {Promise<{ok:boolean, files:string[], diagnostics:object[]}>}
 */
async function lintSelectedTestSources(selectedPaths, options = {}) {
  const rootInput = options.rootDir || process.cwd();
  const fileSystem = options.fileSystem || fs;
  let root;
  try {
    root = fileSystem.realpathSync(path.resolve(rootInput));
  } catch {
    return reportFailure('missing-file', '<selection>');
  }
  const testsRoot = path.join(root, 'tests');

  if (!Array.isArray(selectedPaths) || selectedPaths.length === 0) return reportFailure('bad-selection', '<selection>');
  if (selectedPaths.length > MAX_SELECTED_TESTS) return reportFailure('over-limit', '<selection>');

  const normalizedSelection = [];
  const seenSelection = new Set();
  for (const candidate of selectedPaths) {
    if (!validSelectedPath(candidate)) return reportFailure('bad-selection', '<selection>');
    if (seenSelection.has(candidate)) return reportFailure('bad-selection', '<selection>');
    seenSelection.add(candidate);
    normalizedSelection.push(candidate);
  }

  const pending = [...normalizedSelection];
  const sources = new Map();
  const failures = [];
  let totalBytes = 0;
  while (pending.length > 0) {
    const relativePath = pending.shift();
    if (sources.has(relativePath)) continue;
    if (sources.size >= MAX_CLOSURE_FILES) return reportFailure('over-limit', '<selection>');

    const inspected = inspectRegularFile(root, testsRoot, relativePath, fileSystem);
    if (inspected.error) return reportFailure(inspected.error, relativePath);

    let source;
    try {
      const stat = fileSystem.lstatSync(inspected.absolutePath);
      if (!Number.isFinite(stat.size) || stat.size > MAX_SOURCE_FILE_BYTES) {
        return reportFailure('over-limit', relativePath);
      }
      source = fileSystem.readFileSync(inspected.absolutePath, 'utf8');
    } catch {
      return reportFailure('source-read-failed', relativePath);
    }
    if (typeof source !== 'string') return reportFailure('source-read-failed', relativePath);
    const byteLength = Buffer.byteLength(source, 'utf8');
    totalBytes += byteLength;
    if (byteLength > MAX_SOURCE_FILE_BYTES || totalBytes > MAX_TOTAL_SOURCE_BYTES) {
      return reportFailure('over-limit', relativePath);
    }

    sources.set(relativePath, { absolutePath: inspected.absolutePath, source });
    const imports = staticImports(source, relativePath, root, testsRoot, fileSystem);
    if (imports.error) return reportFailure(imports.error, relativePath);
    if ((totalBytes += imports.extraSourceBytes) > MAX_TOTAL_SOURCE_BYTES) return reportFailure('over-limit', relativePath);

    for (const specifier of imports.imports) {
      const resolved = resolveTestHelper(inspected.absolutePath, specifier, root, testsRoot, fileSystem);
      if (resolved.error) return reportFailure(resolved.error, resolved.file || relativePath);
      if (resolved.relativePath && !sources.has(resolved.relativePath) && !pending.includes(resolved.relativePath)) {
        if (sources.size + pending.length >= MAX_CLOSURE_FILES) return reportFailure('over-limit', '<selection>');
        pending.push(resolved.relativePath);
      }
    }
    const fixtureFailure = includeFixtureCopyTargets(imports.fixtureTargets, root, testsRoot, fileSystem, sources, pending);
    if (fixtureFailure) return fixtureFailure;
  }

  let eslint;
  try {
    eslint = createSourceLintEngine(root, options.ESLintClass || undefined);
  } catch {
    return reportFailure('config-invalid', '<selection>');
  }

  const lintedPaths = [];
  for (const [relativePath, item] of sources) {
    let effectiveConfig;
    try {
      effectiveConfig = await eslint.calculateConfigForFile(item.absolutePath);
    } catch {
      return reportFailure('config-invalid', relativePath);
    }
    if (!effectiveConfig) return reportFailure('ignored-file', relativePath);
    if (!effectiveConfigIsSafe(effectiveConfig)) return reportFailure('config-invalid', relativePath);

    let results;
    try {
      results = await eslint.lintText(item.source, { filePath: item.absolutePath });
    } catch {
      return reportFailure('lint-output-invalid', relativePath);
    }
    if (!Array.isArray(results) || results.length !== 1) return reportFailure('lint-output-invalid', relativePath);
    const result = results[0];
    if (!result || path.resolve(result.filePath) !== item.absolutePath) {
      return reportFailure('lint-output-invalid', relativePath);
    }
    if (result.messages.some((message) => message.messageId === 'file-ignored')) {
      return reportFailure('ignored-file', relativePath);
    }
    lintedPaths.push(relativePath);

    for (const message of result.messages) {
      if (failures.length >= MAX_DIAGNOSTICS) break;
      const code = message.fatal ? 'source-parse-failed' : 'lint-failed';
      failures.push(makeDiagnostic(code, relativePath, {
        line: message.line,
        column: message.column,
        rule: message.ruleId === 'no-undef' ? 'no-undef' : undefined,
      }));
    }
  }

  if (lintedPaths.length !== sources.size) return reportFailure('lint-output-invalid', '<selection>');
  return {
    ok: failures.length === 0,
    files: lintedPaths,
    diagnostics: failures,
  };
}

module.exports = {
  createSourceLintEngine,
  lintSelectedTestSources,
};
