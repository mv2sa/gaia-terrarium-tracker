'use strict';

const fs = require('fs');
const path = require('path');
const acorn = require('acorn');

const repoRoot = path.resolve(__dirname, '../..');
const durableAdmissionRoot = path.join(repoRoot, 'tools/blue-whale/bw-c20-durable-admission');

const CALL_SITES = Object.freeze({
  executeCareAppendWithTicket: [
    { file: 'tools/blue-whale/bw-c20-durable-admission/pilot-component-authority.js' },
    { file: 'tools/blue-whale/bw-c20-durable-admission/pilot-file-care-execution-seam.js', fnName: 'appendCareEnabled', guardIdent: 'combined' }
  ],
  preparePilotControlArchivePair: [
    { file: 'tools/blue-whale/bw-c20-durable-admission/pilot-care-continuity-worker.js' },
    { file: 'tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-worker-comparison.js' }
  ],
  runPreparedPilotControlComparison: [
    { file: 'tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-worker-comparison.js' },
    { file: 'tests/blue-whale-bw-c20-pilot-care-continuity-process.test.js' }
  ],
  assertFreshPhase2Base: [{ file: 'tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-worker.js' }],
  // protocol getCareContinuityAuthority() enclosing call-sites (12 exact invocations)
  // withBaselineMutationCadence binding parameter remains documented pin/callsite-certified.
  getCareContinuityAuthority: [
    { enclosure: 'withBaselineMutationCadence', branch: 'IfStatement', guard: '0f5568c4ed6acc788fd08d12adee72e440ffd50bb0b6352654f4491d6f83a0dd' },
    { enclosure: 'assertOperationIdAvailableHeld', branch: 'IfStatement', guard: '91dbfafad19d2a66d862aeab75eca365c6dc6e219093f43899286f42c7e17dd5' },
    { enclosure: 'assertCombinedPendingBeforeBaseline', branch: 'ConditionalExpression', guard: '301d3d009ea88968d183ec54adc25a02f89e0aa5b1f389af8be9c56a56bef3b5' },
    { enclosure: 'execute', branch: 'IfStatement', guard: '91dbfafad19d2a66d862aeab75eca365c6dc6e219093f43899286f42c7e17dd5' },
    { enclosure: 'assertColdPendingClear', branch: 'IfStatement', guard: 'ebdbebd54676b0bcb1d7678ef34d5e078c2c3c6015b9c81130641a22b73eb799' },
    ...['withInstallationMutationCadence', 'assertCareContinuityWriterReady',
      'assertCareContinuityOperationIdAvailable', 'withCareContinuityCadence',
      'executeNativeUnreservedContinuity', 'executeNativeContinuityReplay',
      'assertHeldNativeContinuityScope'].map(enclosure => ({ enclosure, pinOnly: true }))
  ]
});

function parseCaller(source, file) {
  try { return acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script', locations: true }); }
  catch (_) {
    try { return acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module', locations: true }); }
    catch (_) { throw new Error(`call-site proof failed: unparseable candidate ${file}`); }
  }
}

function nearestFunction(ancestors) {
  return ancestors.findLast(node => /^(FunctionDeclaration|FunctionExpression|ArrowFunctionExpression)$/.test(node.type));
}

function enclosureName(ancestors) {
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const node = ancestors[i];
    if (node.type === 'FunctionDeclaration' && node.id?.name !== 'createCareAuthorityProtocol') return node.id?.name;
    if (node.type === 'VariableDeclarator' && /FunctionExpression$/.test(node.init?.type || '')) return node.id?.name;
    if (node.type === 'Property' && /FunctionExpression$/.test(node.value?.type || '')) return node.key?.name || node.key?.value;
  }
  return 'top-level';
}

function memberName(node) {
  if (node?.type !== 'MemberExpression') return null;
  return node.computed ? (node.property.type === 'Literal' ? node.property.value : null) : node.property.name;
}

function getSourceForFile(relPath, sourceOverrides = {}) {
  const base = path.basename(relPath);
  if (Object.hasOwn(sourceOverrides, relPath)) return sourceOverrides[relPath];
  if (Object.hasOwn(sourceOverrides, base)) return sourceOverrides[base];
  const candidates = [
    path.join(durableAdmissionRoot, base),
    path.join(repoRoot, relPath),
    relPath
  ];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) {
      return fs.readFileSync(c, 'utf8');
    }
  }
  return null;
}

function scanCallers(fnName, opts = {}) {
  const overrides = opts.sourceOverrides || {};
  const callers = [];
  const searchDirs = [path.join(repoRoot, 'tools/blue-whale'), path.join(repoRoot, 'tests')];

  function findInAst(file, src, ast) {
    function walk(node, anc = []) {
      if (!node || typeof node !== 'object') return;
      const cur = [...anc, node];
      if (node.type === 'CallExpression') {
        let matches = false;
        if (node.callee.type === 'Identifier' && node.callee.name === fnName) matches = true;
        else if (memberName(node.callee) === fnName) matches = true;
        if (matches) {
          callers.push({ file, line: node.loc?.start?.line, node, ancestors: anc, ast, src });
        }
      }
      for (const k of Object.keys(node)) {
        if (k === 'loc' || k === 'range') continue;
        const c = node[k];
        if (Array.isArray(c)) c.forEach(x => walk(x, cur));
        else if (c && typeof c === 'object') walk(c, cur);
      }
    }
    walk(ast);
  }

  // Scan virtual and in-memory overrides first
  for (const [rel, src] of Object.entries(overrides)) {
    if (typeof src === 'string' && src.includes(fnName)) {
      findInAst(rel, src, parseCaller(src, rel));
    }
  }

  function getFiles(d) {
    const res = [];
    if (!fs.existsSync(d)) return res;
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      if (ent.name === 'node_modules' || ent.name.startsWith('.')) continue;
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) res.push(...getFiles(full));
      else if (/\.(js|mjs|cjs|jsx)$/.test(ent.name)) res.push(full);
    }
    return res;
  }

  const allFiles = searchDirs.flatMap(getFiles);
  for (const full of allFiles) {
    const rel = path.relative(repoRoot, full);
    const base = path.basename(rel);
    if (Object.hasOwn(overrides, rel) || Object.hasOwn(overrides, base)) continue;
    const src = fs.readFileSync(full, 'utf8');
    if (!src.includes(fnName)) continue;
    findInAst(rel, src, parseCaller(src, rel));
  }

  return callers;
}

function certifiedCallers(name, sourceOverrides) {
  const callers = scanCallers(name, { sourceOverrides });
  const canonical = file => path.isAbsolute(file) ? path.relative(repoRoot, file) :
    file.includes('/') ? file : path.relative(repoRoot, path.join(durableAdmissionRoot, file));
  const actual = callers.map(caller => canonical(caller.file)).sort();
  const expected = CALL_SITES[name].map(site => site.file).sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`call-site proof failed: unexpected ${name} caller set`);
  }
  return callers;
}

function verifySeamCaller({ durableAdmissionRoot, sourceOverrides = {} }, bindingTools) {
  const callerRel = 'pilot-file-care-execution-seam.js';
  const seamSrc = getSourceForFile(callerRel, sourceOverrides);
  if (!seamSrc) {
    throw new Error(`call-site proof failed: ${callerRel} source missing`);
  }
  const ast = acorn.parse(seamSrc, { ecmaVersion: 'latest', locations: true });

  const calls = [];

  function walk(node, ancestors = []) {
    if (!node || typeof node !== 'object') return;
    const cur = [...ancestors, node];

    if (node.type === 'CallExpression' && memberName(node.callee) === 'executeCareAppendWithTicket') {
      calls.push({ node, ancestors });
    }

    for (const k of Object.keys(node)) {
      if (k === 'loc' || k === 'range') continue;
      const c = node[k];
      if (Array.isArray(c)) c.forEach(x => walk(x, cur));
      else if (c && typeof c === 'object') walk(c, cur);
    }
  }

  walk(ast);

  if (calls.length !== 1) {
    throw new Error('call-site proof failed: seam must have exactly one gateway call');
  }
  const { node, ancestors } = calls[0];
  const cond = ancestors.findLast(a => a.type === 'ConditionalExpression');
  if (!cond || cond.consequent !== node || cond.test.type !== 'Identifier' || cond.test.name !== 'combined') {
    throw new Error('call-site proof failed: seam caller guard missing or altered');
  }
  const proof = bindingTools.resolveLexicalBinding(ancestors, nearestFunction(ancestors), 'combined');
  const decl = proof?.nearestDecl;
  if (!decl || decl.kind !== 'const' || decl.isDestructured || proof.declarationCount !== 1 || proof.reassigned ||
      bindingTools.semanticDigest(decl.init) !== 'bd752a8357b712081dc2523754aae5ef529a0ce6079c0d151898a0e345eb14b1') {
    throw new Error('call-site proof failed: seam combined selector declaration missing or forged');
  }

  // Foreign callers check
  const allCallers = certifiedCallers('executeCareAppendWithTicket', sourceOverrides);
  const nonV10Callers = allCallers.filter(c => {
    const f = path.basename(c.file);
    return f !== 'pilot-component-authority.js' &&
           f !== 'pilot-care-continuity-authority.js' &&
           f !== 'pilot-care-continuity-worker.js';
  });

  for (const c of nonV10Callers) {
    if (path.basename(c.file) !== 'pilot-file-care-execution-seam.js') {
      throw new Error(`call-site proof failed: unexpected foreign caller of executeCareAppendWithTicket in ${c.file}`);
    }
  }

  return true;
}

function verifyGetterInvocations({ protocolSource, durableAdmissionRoot, sourceOverrides = {} }, bindingTools) {
  const ast = acorn.parse(protocolSource, { ecmaVersion: 'latest', locations: true });

  const seen = new Set();
  let aliasFound = false;

  function walk(node, ancestors = []) {
    if (!node || typeof node !== 'object') return;
    const cur = [...ancestors, node];

    if (node.type === 'Identifier' && node.name === 'getCareContinuityAuthority') {
      const parent = ancestors.at(-1);
      const isCall = parent?.type === 'CallExpression' && parent.callee === node;
      const isDef = parent?.type === 'VariableDeclarator' && parent.id === node;
      if (!isCall && !isDef) {
        aliasFound = true;
      }
    }

    if (node.type === 'CallExpression' && node.callee?.name === 'getCareContinuityAuthority') {
      const fnIdx = ancestors.findLastIndex(a =>
        a.type === 'FunctionDeclaration' || a.type === 'FunctionExpression' || a.type === 'ArrowFunctionExpression'
      );
      const fnName = enclosureName(ancestors);
      const site = CALL_SITES.getCareContinuityAuthority.find(entry => entry.enclosure === fnName);
      if (!site || seen.has(fnName)) {
        throw new Error(`call-site proof failed: uncertified or duplicate getter enclosure ${fnName}`);
      }
      seen.add(fnName);
      if (!site.pinOnly) {
        const guard = ancestors.slice(fnIdx).findLast(a => a.type === site.branch);
        if (!guard || !(guard.consequent === node || ancestors.includes(guard.consequent)) ||
            bindingTools.semanticDigest(guard.test) !== site.guard) {
          throw new Error(`call-site proof failed: ${fnName} guard missing or altered`);
        }
      }
    }

    for (const k of Object.keys(node)) {
      if (k === 'loc' || k === 'range') continue;
      const c = node[k];
      if (Array.isArray(c)) c.forEach(x => walk(x, cur));
      else if (c && typeof c === 'object') walk(c, cur);
    }
  }

  walk(ast);

  if (aliasFound) {
    throw new Error('call-site proof failed: getCareContinuityAuthority loader alias or reference escape');
  }

  if (seen.size !== CALL_SITES.getCareContinuityAuthority.length) {
    throw new Error(`call-site proof failed: getter enclosure set is incomplete (${seen.size})`);
  }

  return true;
}

function verifyWorkerCallSites({ durableAdmissionRoot, sourceOverrides = {} }, bindingTools) {
  const callers = certifiedCallers('assertFreshPhase2Base', sourceOverrides);
  if (callers.length !== 1) {
    throw new Error(`call-site proof failed: unexpected assertFreshPhase2Base caller count: ${callers.length}`);
  }

  const caller = callers[0];
  if (path.basename(caller.file) !== 'pilot-component-bootstrap-worker.js') {
    throw new Error(`call-site proof failed: unexpected caller file ${caller.file}`);
  }

  const callArgs = caller.node.arguments || [];
  if (callArgs.length < 3) {
    throw new Error('call-site proof failed: assertFreshPhase2Base called with fewer than 3 arguments');
  }

  const thirdArg = callArgs[2];
  if (thirdArg.type !== 'Identifier') {
    throw new Error('call-site proof failed: assertFreshPhase2Base third argument must be an Identifier');
  }

  const proof = bindingTools.resolveLexicalBinding(caller.ancestors, nearestFunction(caller.ancestors), thirdArg.name);
  const decl = proof?.nearestDecl;
  if (!decl || decl.kind !== 'const' || decl.isDestructured || proof.declarationCount !== 1 || proof.reassigned ||
      bindingTools.semanticDigest(decl.init) !== 'f009928bfc0140c09114862b6cfeab96e84b7b3699adab1dd0e28623bcb0f5e1') {
    throw new Error(`call-site proof failed: assertFreshPhase2Base third argument ${thirdArg.name} forged or mutated`);
  }

  return true;
}

function verifyGateway(relativeRoot, targetRel, node, ancestors, ast, sourceOverrides = {}, durableAdmissionRoot, currentSource = null, bindingTools) {
  const edge = `${relativeRoot} -> ${targetRel}`;

  if (edge === 'pilot-component-authority.js -> pilot-care-continuity-authority.js') {
    const prop = ancestors.find(a => a.type === 'Property' && a.key &&
      (a.key.name === 'executeCareAppendWithTicket' || a.key.value === 'executeCareAppendWithTicket'));
    if (!prop || prop.kind !== 'init' || prop.value.type !== 'ArrowFunctionExpression') return false;
    const body = prop.value.body;
    if (body.type !== 'CallExpression' || body.callee.type !== 'MemberExpression' || body.callee.computed ||
        body.callee.property.name !== 'executeCareAppendWithTicket' || body.callee.object !== node) return false;
    if (prop.value.params.length !== 1 || prop.value.params[0].type !== 'RestElement' ||
        prop.value.params[0].argument.name !== 'args' || body.arguments.length !== 2 ||
        body.arguments[0].type !== 'Identifier' || body.arguments[0].name !== 'careAuthorityProtocol' ||
        body.arguments[1].type !== 'SpreadElement' || body.arguments[1].argument.name !== 'args') return false;

    verifySeamCaller({ durableAdmissionRoot, sourceOverrides }, bindingTools);
    return true;
  }

  if (edge === 'pilot-care-authority-protocol.js -> pilot-care-continuity-authority.js') {
    const decl = ancestors.find(a => a.type === 'VariableDeclarator' && a.id && a.id.name === 'getCareContinuityAuthority');
    if (!decl || decl.init.type !== 'ArrowFunctionExpression') return false;
    if (decl.init.params.length !== 0 || decl.init.body.type !== 'LogicalExpression' ||
        decl.init.body.operator !== '||' || decl.init.body.left.name !== 'careContinuityAuthority') return false;

    const protoSrc = (relativeRoot === 'pilot-care-authority-protocol.js' && currentSource)
      ? currentSource
      : (Object.hasOwn(sourceOverrides, relativeRoot)
        ? sourceOverrides[relativeRoot]
        : getSourceForFile(relativeRoot, sourceOverrides));
    verifyGetterInvocations({ protocolSource: protoSrc, durableAdmissionRoot, sourceOverrides }, bindingTools);
    return true;
  }

  if (edge === 'pilot-component-bootstrap-worker-comparison.js -> pilot-control-offline-comparison.js') {
    const fn = ancestors.find(a => a.type === 'FunctionDeclaration' &&
      ['preparePilotControlArchivePair', 'runPreparedPilotControlComparison'].includes(a.id && a.id.name));
    if (!fn) return false;
    const body = fn.body.body;
    if (body.length !== 1 || body[0].type !== 'ReturnStatement') return false;
    const ret = body[0].argument;
    if (!ret || ret.type !== 'CallExpression') return false;
    if (ret.callee.type !== 'MemberExpression' || ret.callee.computed || ret.callee.object !== node ||
        ret.callee.property.name !== fn.id.name || fn.params.length !== 1 || fn.params[0].name !== 'options' ||
        ret.arguments.length !== 1 || ret.arguments[0].type !== 'Identifier' || ret.arguments[0].name !== 'options') return false;
    certifiedCallers(fn.id.name, sourceOverrides);
    return true;
  }

  return false;
}

module.exports = {
  CALL_SITES,
  verifyGateway,
  verifyWorkerCallSites
};
