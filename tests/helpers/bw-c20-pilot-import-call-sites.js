'use strict';

const fs = require('fs');
const path = require('path');
const acorn = require('acorn');

const repoRoot = path.resolve(__dirname, '../..');
const durableAdmissionRoot = path.join(repoRoot, 'tools/blue-whale/bw-c20-durable-admission');

const CALL_SITES = Object.freeze({
  executeCareAppendWithTicket: [
    { file: 'tools/blue-whale/bw-c20-durable-admission/pilot-component-authority.js' },
    { file: 'tools/blue-whale/bw-c20-durable-admission/pilot-file-care-execution-seam.js',
      fnName: 'appendCareEnabled', guardIdent: 'combined', origin: 'constructor-enrolled-care-ticket-flags' }
  ],
  preparePilotControlArchivePair: [
    { file: 'tools/blue-whale/bw-c20-durable-admission/pilot-care-continuity-worker.js' },
    { file: 'tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-worker-comparison.js' },
    { file: 'tools/blue-whale/bw-c20-durable-admission/pilot-weight-preference-worker.js' }
  ],
  runPreparedPilotControlComparison: [
    { file: 'tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-worker-comparison.js' },
    { file: 'tests/blue-whale-bw-c20-pilot-care-continuity-process.test.js' },
    { file: 'tests/blue-whale-bw-c20-pilot-weight-preference-process.test.js' }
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
  const callback = nearestFunction(ancestors);
  const selector = bindingTools.resolveLexicalBinding(ancestors, callback, 'combined');
  const selectorDecl = selector?.nearestDecl;
  if (!selectorDecl || selectorDecl.kind !== 'const' || selectorDecl.isDestructured ||
      selector.declarationCount !== 1 || selector.reassigned ||
      bindingTools.semanticDigest(selectorDecl.init) !== '594854bc9cbaaedf6c7f6b038861f4b17bdfb544d3c8d9ed9dcf04a499fa71b9') {
    throw new Error('call-site proof failed: combined care-ticket selector is not the exact enrolled v10/v11 predicate');
  }

  const enrolled = bindingTools.resolveLexicalBinding(ancestors, callback, 'enrolledCohort');
  const enrolledDecl = enrolled?.nearestDecl;
  if (!enrolledDecl || enrolledDecl.kind !== 'const' || enrolledDecl.isDestructured ||
      enrolled.declarationCount !== 1 || enrolled.reassigned ||
      bindingTools.semanticDigest(enrolledDecl.init) !== 'bb2d4772a10cab7fd9d182cdd420218645ed3afbce0752515b47d06ccff8e404') {
    throw new Error('call-site proof failed: ticket selector does not originate from private enrolled cohort membership');
  }

  const appendOwner = ancestors.findLast(node => node.type === 'FunctionDeclaration' && node.id?.name === 'appendCareEnabled');
  const cohortOrigin = bindingTools.resolveLexicalBinding(ancestors, appendOwner, 'cohort');
  if (!appendOwner || !cohortOrigin || cohortOrigin.nearestDecl?.kind !== 'param-destructure' ||
      cohortOrigin.nearestDecl.index !== 0 || cohortOrigin.declarationCount !== 1 || cohortOrigin.reassigned ||
      cohortOrigin.nearestDecl.digest !== 'param#0:destructure:ff52e1c6a4f86009a68310783e19c56cf70d6655c8a883136bb4b37436531a0c') {
    throw new Error('call-site proof failed: enrolled cohort identity is not the constructor-bound first argument');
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
      bindingTools.semanticDigest(decl.init) !== '80734104d7a46acd40dabd2e2dd0c77ac40ec6768491f34e35820a9e035a8a2b') {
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

function verifyWeightWorkerOrigin(relativeRoot, targetRel, node, ancestors, resolveBinding) {
  if (relativeRoot !== 'pilot-component-bootstrap-worker-comparison.js' ||
      !['pilot-weight-preference-worker.js', 'pilot-length-preference-worker.js'].includes(targetRel)) return false;
  const fn = [...ancestors].reverse().find(item => item.type === 'FunctionDeclaration');
  const guard = ancestors.find(item => item.type === 'ConditionalExpression' && item.consequent === node);
  if (fn?.id?.name !== 'phaseMode' || !guard) return false;
  const origin = resolveBinding(ancestors, fn, 'careWorker');
  const worker = origin?.nearestDecl;
  const selector = resolveBinding(ancestors, fn, 'weightPreferenceEnabled');
  const declaration = selector?.nearestDecl;
  const weightBranch = guard.test?.type === 'Identifier' && guard.test.name === 'weightPreferenceEnabled';
  const lengthBranch = targetRel === 'pilot-length-preference-worker.js' && guard.test?.type === 'BinaryExpression' &&
    guard.test.operator === '===' && guard.test.right?.value === true && guard.test.left?.type === 'MemberExpression' &&
    !guard.test.left.computed && guard.test.left.object?.name === 'config' && guard.test.left.property?.name === 'lengthPreference' &&
    ancestors.some(item => item.type === 'ConditionalExpression' && item.alternate === guard &&
      item.test?.type === 'Identifier' && item.test.name === 'weightPreferenceEnabled');
  return (targetRel === 'pilot-weight-preference-worker.js' ? weightBranch : lengthBranch) &&
    origin?.declarationCount === 1 && !origin.reassigned && worker?.kind === 'const' &&
    worker.init?.type === 'CallExpression' && worker.init.callee?.name === 'require' &&
    worker.init.arguments.length === 1 && worker.init.arguments[0]?.value === './pilot-care-worker' &&
    selector?.declarationCount === 1 && !selector.reassigned && declaration?.kind === 'const' &&
    !resolveBinding(ancestors, fn, 'config')?.reassigned && !resolveBinding(ancestors, fn, 'phase')?.reassigned &&
    fn.params.length === 3 && fn.params[0]?.type === 'Identifier' && fn.params[0].name === 'config' &&
    fn.params[2]?.type === 'AssignmentPattern' && fn.params[2].left?.name === 'careContinuityEnabled' &&
    fn.params[2].right?.name === 'undefined' && declaration.init?.type === 'CallExpression' &&
    declaration.init.callee?.type === 'MemberExpression' && !declaration.init.callee.computed &&
    declaration.init.callee.object?.name === 'careWorker' && declaration.init.callee.property?.name === 'assertWeightPreferenceMode' &&
    declaration.init.arguments.length === 2 && declaration.init.arguments[0]?.name === 'config' &&
    declaration.init.arguments[1]?.name === 'phase';
}

function verifyExcludedAuthDispatch(fn, ancestors, bindingTools) {
  const digests = { runPhase1: '9b733d4b1fdd7bb2658915c16ab7668ed25343d69784799867ad7f2831c60047',
    runPhase2Auth: 'a6ba07d0070266fd96bfeeb7a63c5ced5f8b114ff7706da22c4ecf37723715eb' };
  if (!Object.hasOwn(digests, fn.id?.name) || bindingTools.semanticDigest(fn) !== digests[fn.id.name]) return false;
  const program = ancestors.find(item => item.type === 'Program');
  const origin = bindingTools.resolveLexicalBinding(ancestors, program, 'workerComparison');
  const declaration = origin?.nearestDecl;
  if (origin?.reassigned || declaration?.kind !== 'const' || declaration.init?.callee?.name !== 'require' ||
      declaration.init.arguments?.[0]?.value !== './pilot-component-bootstrap-worker-comparison') return false;
  if (fn.id.name === 'runPhase1') return true;
  const caller = program?.body.find(item => item.type === 'FunctionDeclaration' && item.id?.name === 'runPhase2');
  if (!caller || bindingTools.semanticDigest(caller) !== '90b0c0774b3d75f1930936314fda1781d7e42cde685a942b8b4c9984f05eabf0') return false;
  let calls = 0;
  function walk(value) {
    if (!value || typeof value !== 'object') return;
    if (value.type === 'CallExpression' && value.callee?.name === 'runPhase2Auth') calls += 1;
    for (const child of Object.values(value)) {
      if (Array.isArray(child)) child.forEach(walk);
      else if (child?.type) walk(child);
    }
  }
  walk(program);
  return calls === 1;
}

function verifyClosedCliImport(relativeRoot, targetRel, node, ancestors, bindingTools) {
  if (relativeRoot !== 'pilot-component-bootstrap-worker.js') return null;
  const fn = nearestFunction(ancestors);
  // Finite existing v10-only phase/caught-error sites, not a main-tree exemption.
  // Their immutable semantic bodies include exact mode validation and forwarding.
  if (['pilot-care-continuity-worker.js', 'pilot-care-continuity-process-evidence.js'].includes(targetRel)) {
    const permitted = targetRel === 'pilot-care-continuity-process-evidence.js'
      ? ['a732c53af8947511ad0d413234ebb06df670414b4b9bc9b59cb2dbd375dbcf83']
      : ['90b0c0774b3d75f1930936314fda1781d7e42cde685a942b8b4c9984f05eabf0',
        'efccc645d3c0c58217d725c938fbcc03d69d67e8420a16fbde8eabdead410135'];
    return Boolean(fn && permitted.includes(bindingTools.semanticDigest(fn)));
  }
  const phases = {
    'pilot-auth-orchestration.js': ['auth-p2-crash', 'runAuthPhase2Crash'],
    'pilot-length-preference-worker.js': ['pref-fault', 'runPreferenceFault'],
    'pilot-weight-preference-worker.js': ['weight-pref-fault', 'runPreferenceFault']
  };
  if (!Object.hasOwn(phases, targetRel)) return null;
  if (targetRel === 'pilot-auth-orchestration.js' && fn) return verifyExcludedAuthDispatch(fn, ancestors, bindingTools);
  const [phase, member] = phases[targetRel];
  const main = ancestors.find(item => item.type === 'IfStatement' && item.test?.type === 'BinaryExpression' &&
    item.test.operator === '===' && item.test.left?.type === 'MemberExpression' && !item.test.left.computed &&
    item.test.left.object?.name === 'require' && item.test.left.property?.name === 'main' && item.test.right?.name === 'module');
  const branch = ancestors.find(item => item.type === 'IfStatement' && item.test?.type === 'BinaryExpression' &&
    item.test.operator === '===' && item.test.left?.name === 'phase' && item.test.right?.value === phase);
  const call = ancestors.find(item => item.type === 'CallExpression' && item.callee?.type === 'MemberExpression' &&
    item.callee.object === node && !item.callee.computed && item.callee.property?.name === member);
  return Boolean(main && branch && call && call.arguments.length === 1 && call.arguments[0]?.type === 'Identifier' &&
    call.arguments[0].name === 'config');
}

module.exports = {
  CALL_SITES,
  verifyGateway,
  verifyWorkerCallSites,
  verifyClosedCliImport,
  verifyWeightWorkerOrigin
};
