'use strict';

const acorn = require('acorn');

const PUBLIC_NATIVE_TEST = 'tests/delivery-source-push-recovery-public-native.test.js';
const PUBLIC_NATIVE_FIXTURE = 'tests/helpers/source-push-recovery-public-native-fixture.js';
const OBSERVATION_TRANSPORT = 'tests/helpers/source-push-recovery-native-observation-transport.js';
const OBSERVATION_SOURCE = 'tests/helpers/source-push-recovery-native-observation.js';
const OBSERVATION_SOURCE_RELATIVE = 'scripts/delivery/source-supervision-evidence.js';
const MAX_SOURCE_AST_NODES = 100000;

const CHECKOUT_TARGETS = Object.freeze({
  [PUBLIC_NATIVE_TEST]: Object.freeze({ root: 'value.checkout', targets: Object.freeze([
    'scripts/delivery/source-push-recovery-policy',
    'scripts/delivery/source-supervision-evidence',
    'scripts/local-ci/delivery-supervision',
  ]) }),
  [PUBLIC_NATIVE_FIXTURE]: Object.freeze({ root: 'checkout', targets: Object.freeze([
    'scripts/delivery/cli',
    'scripts/delivery/cli-process',
    'scripts/delivery/source-hook',
    'scripts/delivery/source-journal',
    'scripts/delivery/source-operations',
    'scripts/delivery/source-push-recovery-policy',
    'scripts/delivery/source-push-recovery-store',
    'scripts/local-ci/delivery-supervision',
    'tests/helpers/delivery-waits',
    'tests/helpers/source-push-recovery-native-proof-fixture',
  ]) }),
  [OBSERVATION_TRANSPORT]: Object.freeze({ root: 'checkout', targets: Object.freeze([
    'scripts/local-ci/delivery-supervision',
  ]) }),
  'tests/helpers/delivery-project-closeout-v2-reconnect-process.js': Object.freeze({ root: 'cwd', targets: Object.freeze([
    'scripts/delivery/cli', 'scripts/delivery/cli-process', 'scripts/delivery/cli-worker', 'scripts/delivery/source-operations',
    'scripts/local-ci/delivery-supervision',
  ]) }),
});

// These are reviewed source-copy relationships for this fixture family, not runtime checkout-root provenance proofs.

function staticString(node) {
  return node?.type === 'Literal' && typeof node.value === 'string' ? node.value : null;
}

function propertyName(node) {
  if (!node || node.type !== 'MemberExpression') return null;
  if (!node.computed && node.property?.type === 'Identifier') return node.property.name;
  if (node.computed && staticString(node.property) !== null) return node.property.value;
  return null;
}

function staticKey(node) {
  if (node?.type === 'Identifier') return node.name;
  return staticString(node);
}

function unwrap(node) {
  return node?.type === 'ChainExpression' ? node.expression : node;
}

function memberCall(node, objectName, methodName) {
  const expression = unwrap(node);
  if (expression?.type !== 'CallExpression' || expression.optional) return null;
  const callee = unwrap(expression.callee);
  return callee?.type === 'MemberExpression' && !callee.optional && !callee.computed &&
    callee.object?.type === 'Identifier' && callee.object.name === objectName &&
    propertyName(callee) === methodName ? expression : null;
}

function staticTarget(call, pathAlias, expectedRoot) {
  const joined = memberCall(call.arguments?.[0], pathAlias, 'join');
  if (!joined || joined.arguments.length !== 2 || joined.arguments.some(argument => argument.type === 'SpreadElement')) return null;
  const [root, targetNode] = joined.arguments;
  if (staticString(targetNode) === null) return null;
  if (expectedRoot === 'value.checkout') {
    const rootExpression = unwrap(root);
    if (rootExpression?.type !== 'MemberExpression' || rootExpression.computed || rootExpression.optional ||
        rootExpression.object?.type !== 'Identifier' || rootExpression.object.name !== 'value' ||
        propertyName(rootExpression) !== 'checkout') return null;
  } else if (root?.type !== 'Identifier' || root.name !== expectedRoot) return null;
  return targetNode.value;
}

function bindingNodes(bindings, name) {
  return bindings.get(name)?.map(item => item.node) || [];
}

function hasOneUnwrittenBinding(bindings, nodes, name, declaration, writtenIdentifiers) {
  const found = bindingNodes(bindings, name);
  return found.length === 1 && (!declaration || found[0] === declaration) && !writtenIdentifiers(nodes).has(name);
}

function requireCall(node) {
  const call = unwrap(node);
  return call?.type === 'CallExpression' && !call.optional && call.callee?.type === 'Identifier' &&
    call.callee.name === 'require' ? call : null;
}

function isModuleExports(node) {
  const left = unwrap(node);
  return left?.type === 'MemberExpression' && !left.computed && left.object?.type === 'Identifier' &&
    left.object.name === 'module' && propertyName(left) === 'exports';
}

function closedObjectProperty(object, name) {
  if (object?.type !== 'ObjectExpression') return null;
  const properties = new Map();
  for (const property of object.properties) {
    if (property.type !== 'Property' || property.kind !== 'init' || property.computed || property.method) return null;
    const key = staticKey(property.key);
    if (typeof key !== 'string' || properties.has(key)) return null;
    properties.set(key, property);
  }
  return properties.get(name) || null;
}

function verifyStaticObservationSource(source, collectStaticBindings, writtenIdentifiers, trustedGlobal) {
  let ast;
  try { ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script' }); }
  catch { return null; }
  const nodes = [];
  const pending = [ast];
  while (pending.length) {
    const node = pending.pop();
    if (!node || typeof node !== 'object') continue;
    if (Array.isArray(node)) { pending.push(...node); continue; }
    nodes.push(node);
    if (nodes.length > MAX_SOURCE_AST_NODES) return null;
    for (const value of Object.values(node)) {
      if (value && typeof value === 'object') pending.push(value);
      if (pending.length > MAX_SOURCE_AST_NODES) return null;
    }
  }
  const bindings = collectStaticBindings(ast, nodes).bindings;
  if (bindings.has('exports') || !trustedGlobal('module', nodes, bindings) || !trustedGlobal('Object', nodes, bindings)) return null;
  const writes = writtenIdentifiers(nodes);
  if (writes.has('Object')) return null;
  const declarations = nodes.filter(node => node.type === 'VariableDeclarator' &&
    node.id?.type === 'Identifier' && node.id.name === 'SOURCE_RELATIVE');
  if (declarations.length !== 1 || staticString(declarations[0].init) !== OBSERVATION_SOURCE_RELATIVE ||
      writes.has('SOURCE_RELATIVE') || writes.has('TRANSPORT_PROTOCOL')) return null;
  const protocols = nodes.filter(node => node.type === 'VariableDeclarator' &&
    node.id?.type === 'Identifier' && node.id.name === 'TRANSPORT_PROTOCOL');
  if (protocols.length !== 1) return null;
  const freeze = unwrap(protocols[0].init);
  const protocolObject = freeze?.type === 'CallExpression' && freeze.callee?.type === 'MemberExpression' &&
    !freeze.callee.computed && freeze.callee.object?.type === 'Identifier' && freeze.callee.object.name === 'Object' &&
    propertyName(freeze.callee) === 'freeze' && freeze.arguments.length === 1 ? freeze.arguments[0] : null;
  const sourceRelative = closedObjectProperty(protocolObject, 'sourceRelative');
  if (sourceRelative?.value?.type !== 'Identifier' || sourceRelative.value.name !== 'SOURCE_RELATIVE') return null;
  const exports = nodes.filter(node => node.type === 'AssignmentExpression' && isModuleExports(node.left));
  const moduleExportsMembers = nodes.filter(node => node.type === 'MemberExpression' && node.object?.type === 'Identifier' &&
    node.object.name === 'module' && propertyName(node) === 'exports');
  if (exports.length !== 1 || moduleExportsMembers.length !== 1 || moduleExportsMembers[0] !== exports[0].left ||
      closedObjectProperty(exports[0].right, 'TRANSPORT_PROTOCOL')?.value?.type !== 'Identifier' ||
      closedObjectProperty(exports[0].right, 'TRANSPORT_PROTOCOL').value.name !== 'TRANSPORT_PROTOCOL') return null;
  const moduleRoot = moduleExportsMembers[0].object;
  if (nodes.some(node => node.type === 'Identifier' && node.name === 'module' && node !== moduleRoot)) return null;
  if (nodes.some(node => node.type === 'MemberExpression' && node.object?.type === 'Identifier' &&
      node.object.name === 'module' && node.computed)) return null;
  if (nodes.some(node => node.type === 'Identifier' && node.name === 'exports' &&
      !moduleExportsMembers.some(member => member.property === node))) return null;
  return OBSERVATION_SOURCE_RELATIVE;
}

function verifyTransportBindings({ nodes, bindings, aliases, readSource, collectStaticBindings, writtenIdentifiers, trustedGlobal }) {
  const pathAlias = [...aliases].find(([, moduleName]) => moduleName === 'path')?.[0];
  if (!pathAlias) return null;

  const protocolBinding = bindingNodes(bindings, 'TRANSPORT_PROTOCOL');
  const protocolDeclaration = protocolBinding.length === 1 ? protocolBinding[0] : null;
  const protocolProperties = protocolDeclaration?.id?.type === 'ObjectPattern'
    ? protocolDeclaration.id.properties.filter(property => property.type === 'Property' &&
      !property.computed && !property.method && property.kind === 'init' &&
      staticKey(property.key) === 'TRANSPORT_PROTOCOL' && property.value?.type === 'Identifier' &&
      property.value.name === 'TRANSPORT_PROTOCOL') : [];
  if (protocolProperties.length !== 1) return null;
  const protocolLoader = protocolDeclaration?.type === 'VariableDeclarator' ? requireCall(protocolDeclaration.init) : null;
  if (!protocolLoader || protocolLoader.arguments.length !== 1 ||
      staticString(protocolLoader.arguments[0]) !== './source-push-recovery-native-observation') return null;

  const relativeBinding = bindingNodes(bindings, 'SOURCE_RELATIVE');
  const relativeDeclaration = relativeBinding.length === 1 ? relativeBinding[0] : null;
  const relativeSource = relativeDeclaration?.type === 'VariableDeclarator' ? relativeDeclaration.init : null;
  const relativeProperty = relativeDeclaration?.id?.type === 'ObjectPattern' ? relativeDeclaration.id.properties.find(property =>
    property.type === 'Property' && !property.computed && staticKey(property.key) === 'sourceRelative' &&
    property.value?.type === 'Identifier' && property.value.name === 'SOURCE_RELATIVE') : null;
  if (!relativeProperty || relativeSource?.type !== 'Identifier' || relativeSource.name !== 'TRANSPORT_PROTOCOL') return null;
  if (!hasOneUnwrittenBinding(bindings, nodes, 'TRANSPORT_PROTOCOL', protocolDeclaration, writtenIdentifiers) ||
      !hasOneUnwrittenBinding(bindings, nodes, 'SOURCE_RELATIVE', relativeDeclaration, writtenIdentifiers)) return null;

  const sourceFileBinding = bindingNodes(bindings, 'sourceFile');
  const sourceFileDeclaration = sourceFileBinding.length === 1 ? sourceFileBinding[0] : null;
  if (!sourceFileDeclaration || sourceFileDeclaration.type !== 'VariableDeclarator' ||
      !hasOneUnwrittenBinding(bindings, nodes, 'sourceFile', sourceFileDeclaration, writtenIdentifiers)) return null;
  const sourcePathCall = memberCall(sourceFileDeclaration.init, pathAlias, 'join');
  if (!sourcePathCall || sourcePathCall.arguments.length !== 2 || sourcePathCall.arguments[0]?.type !== 'Identifier' ||
      sourcePathCall.arguments[0].name !== 'checkout' || sourcePathCall.arguments[1]?.type !== 'Identifier' ||
      sourcePathCall.arguments[1].name !== 'SOURCE_RELATIVE') return null;

  const sourceFileLoads = nodes.filter(node => {
    const call = requireCall(node);
    return call?.arguments.length === 1 && call.arguments[0]?.type === 'Identifier' &&
      call.arguments[0].name === 'sourceFile';
  });
  if (sourceFileLoads.length !== 1) return null;
  const observationSource = readSource(OBSERVATION_SOURCE);
  if (typeof observationSource !== 'string' || verifyStaticObservationSource(observationSource, collectStaticBindings,
      writtenIdentifiers, trustedGlobal) !== OBSERVATION_SOURCE_RELATIVE) return null;
  return { pathAlias, sourceFileLoad: sourceFileLoads[0], target: OBSERVATION_SOURCE_RELATIVE,
    sourceBytesRead: Buffer.byteLength(observationSource, 'utf8') };
}

function resolveFixtureCopyEdges({ importer, loaderCalls, nodes, bindings, aliases, readSource,
  collectStaticBindings, writtenIdentifiers, trustedGlobal }) {
  const policy = CHECKOUT_TARGETS[importer];
  if (!policy) return { edges: new Map(), error: null };
  const pathAlias = [...aliases].find(([, moduleName]) => moduleName === 'path')?.[0];
  if (!pathAlias) return { edges: new Map(), error: 'unsafe-helper-import' };

  let transport;
  if (importer === OBSERVATION_TRANSPORT) {
    transport = verifyTransportBindings({ nodes, bindings, aliases, readSource, collectStaticBindings, writtenIdentifiers,
      trustedGlobal });
    if (!transport) return { edges: new Map(), error: 'unsafe-helper-import' };
  }

  const edges = new Map();
  for (const { call, kind } of loaderCalls) {
    const argument = call.arguments[0];
    if (kind !== 'require' || !argument || staticString(argument) !== null) continue;
    if (argument.type === 'Identifier' && argument.name === 'sourceFile' && transport?.sourceFileLoad === call) {
      edges.set(call, [transport.target]);
      continue;
    }
    if (!memberCall(argument, pathAlias, 'join')) return { edges: new Map(), error: 'unsafe-helper-import' };
    const target = staticTarget(call, pathAlias, policy.root);
    if (target === null || !policy.targets.includes(target)) return { edges: new Map(), error: 'unsafe-helper-import' };
    edges.set(call, [`${target}.js`]);
  }
  return { edges, error: null, sourceBytesRead: transport?.sourceBytesRead || 0 };
}

module.exports = { resolveFixtureCopyEdges };
