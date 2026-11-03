'use strict';

const fs = require('fs');
const path = require('path');
const acorn = require('acorn');
const crypto = require('crypto');
const { sourceContractInventory } = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-contract');
const {
  CALL_SITES,
  verifyGateway,
  verifyWorkerCallSites,
  verifyClosedCliImport,
  verifyWeightWorkerOrigin
} = require('./bw-c20-pilot-import-call-sites');

// A deliberately finite compatibility proof, not a general data-flow analyzer.
// These semantic AST identities bind the selector definitions, protected/private
// binding origins, gateway bodies AND their existing callers. A new expression,
// argument, caller or selector origin requires fresh review; matching names alone
// cannot authorize an unpinned edge. Formatting/comments do not change the AST.
const QUALIFIED_GRAPH = Object.freeze({
  'pilot-care-authority-preference-operations.js': '9d385012d5cdaf1afc102a83c123dc587e42bfb844791f239dea260a0ba7709d',
  'pilot-care-authority-protocol.js': 'c37065e943f7d0b6d70454de7a9a4b0341df8dd31ed3fcc5a809628e6fd07e36',
  'pilot-care-continuity-authority.js': '53ee9819131c76f878acff7a320feacf70f3d6e1769839579590bde3e31b38ac',
  'pilot-care-continuity-worker.js': '0f288605381b42b697c0a2aec9dca324e16e9f9c2d58486e94a9347b00a8d245',
  'pilot-care-preference-resolver.js': '9db24d5153d3f59d19c25e954cac898562dd30b3237c1e8ca59d81ece5e51bd5',
  'pilot-component-authority-contract.js': 'f5ff8e69817d27f4377d9d62ad2999ab0b3b04e5cab1702872e02872edb34870',
  'pilot-component-authority-preferences.js': '989eb680f5339615f0459ca2995dde1155ac45b3298e44029911a11e3049f02c',
  'pilot-component-authority-proof.js': '3235e34a602ad3c93f7cce0cea7e48d5c732016fabd0b60938dc55472875b36a',
  'pilot-component-authority-session.js': '8bc254d5ada47a5f13870cbc339eac38fbb97fcb55b465d4d9bf9ba098487343',
  'pilot-component-authority.js': 'da8928231221f26d25d6129b92580a07ca6910e75a16a0c230106d3325569200',
  'pilot-component-bootstrap-worker-comparison.js': 'b8edc23bd6d7b217146943b08a9f0812a26b22f5ab67a8fc4b16665de4ea5192',
  'pilot-component-bootstrap-worker.js': 'c62ca1d8b0b9c5f899ce9a264548e50886c022ca4a88e5cca007476a5dbe8def',
  'pilot-weight-preference-worker.js': '38cf21fea3141403bbcfba25b0ef23e6d93a080b56d4a52433b17c98ddd99ca4',
  'pilot-component-bootstrap.js': '8b8de092fee6e9ab3548ea86acd0468d7fd667199d67918efcf1bb7ad9e8bfe9',
  'pilot-component-care-consumers.js': 'dd1bc7b9929e00276d8fa931432e1316de43f2936ca63e874bf344a1aa73beaa',
  'pilot-control-runner.js': '66968ff6dcf5380b2d64a8c830ccfcacd014456a5ab3e1a1a47088e0cf1a1f2e',
  'pilot-file-care-execution-seam.js': 'f914b629e8a461d725bffb41049ac869609c71897074d46e382ae08a25ff1806',
  'pilot-file-cohort.js': 'c866cc59e8ddcea69e013499af47dfb88b1a62c80f63c2bc2e224860a50ac5f2',
  'pilot-file-fixtures.js': '048671f4f927481b1e015da80d147fc681f5fa29b59948e9be2a8c1ede469618'
});

const PROOF_SITES = Object.freeze([
  // R-A: signed-version classifier (15 sites)
  { file: 'pilot-component-authority.js', fnName: 'commitLockedComponentHandoff', rule: 'R-A', target: 'pilot-care-continuity-contract.js', member: 'isCareContinuityEnrollment', rootIdent: 'enrolledPriv', originDigest: '922f3c80c1773734709891cecc8dc6f90de72c0591196aa6684ba1d20dd68eab' },
  { file: 'pilot-component-authority.js', fnName: 'readAuthenticatedComponentState', rule: 'R-A', target: 'pilot-care-continuity-contract.js', member: 'isCareContinuityEnrollment', rootIdent: 'signedEnrollment', originDigest: '5ed1ca0ddb6172ac87e7e58749b50d9f533f898755b6724ebe422103d79c6aff' },
  { file: 'pilot-component-authority.js', fnName: 'rebindComponentEnrollment', rule: 'R-A', target: 'pilot-care-continuity-contract.js', member: 'isCareContinuityEnrollment', rootIdent: 'protectedEnrollment', originDigest: 'bf6d4066cd3355c974f80b20b1de2bb66e4c2457a6bb7514efc919186cf58f5f' },
  { file: 'pilot-component-authority-preferences.js', fnName: 'commitGenesis', rule: 'R-A', target: 'pilot-care-continuity-contract.js', member: 'isCareContinuityEnrollment', rootIdent: 'enrolled', originDigest: '922f3c80c1773734709891cecc8dc6f90de72c0591196aa6684ba1d20dd68eab' },
  { file: 'pilot-component-authority-session.js', fnName: 'assertAuthenticatedSessionAllocationFile', rule: 'R-A', target: 'pilot-care-continuity-contract.js', member: 'isCareContinuityEnrollment', rootIdent: 'enrollment', originDigest: '75f66e760f01751291cce4d2a943df9529ce46ea5c9f3d314ebe5e22f17e4a33' },
  { file: 'pilot-component-authority-session.js', fnName: 'readAuthenticatedProof', rule: 'R-A', target: 'pilot-care-continuity-contract.js', member: 'isCareContinuityEnrollment', rootIdent: 'enrollment', originDigest: '2c2b79f77285825b647f4c9530cb7892459de15977d0e31d2d413d7472c45d44' },
  { file: 'pilot-component-authority-session.js', fnName: 'assertCurrentComponentSession', rule: 'R-A', target: 'pilot-care-continuity-contract.js', member: 'isCareContinuityEnrollment', rootIdent: 'enrollment', originDigest: '620dcc5dc6e31f16cb97c769e6f0dc6b74afca3288ca228efa566bf2926698a5' },
  { file: 'pilot-component-authority-proof.js', fnName: 'validateAuthenticatedRowsWithPublicIdentity', rule: 'R-A', target: 'pilot-care-continuity-contract.js', member: 'isCareContinuityEnrollment', rootIdent: 'enrollment', originDigest: 'b37a8fa78002e002438269c3f771bff9c10e5f788ef2234b8c1b158788608a59' },
  { file: 'pilot-component-bootstrap.js', fnName: 'bootstrapColdComponentCore', rule: 'R-A', target: 'pilot-care-continuity-contract.js', member: 'isCareContinuityEnrollment', rootIdent: 'signedEnrollPayload', originDigest: '9ea3a9425d0db467064a0c09c6a6ee741d13cdca08a56f84518b6ac04ba8a684' },
  { file: 'pilot-care-preference-resolver.js', fnName: 'resolve', rule: 'R-A', target: 'pilot-care-continuity-contract.js', member: 'isCareContinuityEnrollment', rootIdent: 'auth', originDigest: '4316c33cfd021af9ecd34709672cfd7cfadf5889802a7f86be7e5c8d6e453cf2' },
  { file: 'pilot-care-authority-protocol.js', fnName: 'installBinding', rule: 'R-A', target: 'pilot-care-continuity-contract.js', member: 'isCareContinuityEnrollment', rootIdent: 'enrolled', originDigest: 'param#1:destructure:7607543c3042812f2c3a640067aeca01b867c727fd1da7961b81e88470b6c4eb' },
  { file: 'pilot-care-authority-protocol.js', fnName: 'bindFromProtected', rule: 'R-A', target: 'pilot-care-continuity-contract.js', member: 'isCareContinuityEnrollment', rootIdent: 'payload', originDigest: 'bbee1bb1976da438875909b827f6851b8bf750a8b58fd0d0e85f58ce38be7e4e' },
  { file: 'pilot-care-authority-protocol.js', fnName: 'assertColdPendingClear', rule: 'R-A', target: 'pilot-care-continuity-contract.js', member: 'isCareContinuityEnrollment', rootIdent: 'payload', originDigest: 'f4defaa11da5674ffcf9746a42742c254782613da8577f54f3bf45ef6f38ea2a' },
  { file: 'pilot-component-authority-contract.js', fnName: 'assertSourceContractBindings', rule: 'R-A', target: 'pilot-care-continuity-contract.js', member: 'isCareContinuityEnrollment', rootIdent: 'enrollment', originDigest: 'param#0' },
  { file: 'pilot-component-care-consumers.js', fnName: 'bootstrapCareComponent', rule: 'R-A', target: 'pilot-care-continuity-contract.js', member: 'isCareContinuityEnrollment', rootIdent: 'enrollment', originDigest: '9ea3a9425d0db467064a0c09c6a6ee741d13cdca08a56f84518b6ac04ba8a684' },

  // R-B: shared own-options reader (2 sites)
  { file: 'pilot-file-cohort.js', fnName: 'createPilotFileCohort', rule: 'R-B', target: 'pilot-care-continuity-contract.js', member: 'assertCareContinuityOptions', rootIdent: 'careContinuityEnabled', originDigest: 'c0283f84e08c3f1ea2cb383cf227884556db2e3d0174f21800df5d557471700a' },
  { file: 'pilot-file-fixtures.js', fnName: 'createPilotFileFixture', rule: 'R-B', target: 'pilot-care-continuity-contract.js', member: 'assertCareContinuityOptions', rootIdent: 'careContinuityEnabled', originDigest: 'c0283f84e08c3f1ea2cb383cf227884556db2e3d0174f21800df5d557471700a' },

  // R-B2: source-option values (1 site)
  { file: 'pilot-component-authority-contract.js', fnName: 'readSourceContractOptions', rule: 'R-B2', target: 'pilot-care-continuity-contract.js', member: 'assertCareContinuityOptions', rootIdent: 'values', originDigest: '5a0558cc3dd7bd81811dcb4f31d7f383aa05ebb3614dcae6b26bb215f996afef' },

  // R-C: derived const (1 site)
  { file: 'pilot-component-care-consumers.js', fnName: 'bootstrapCareComponent', rule: 'R-C', target: 'pilot-care-continuity-preflight.js', member: 'assertCareContinuityPreopenSource', rootIdent: 'careContinuityEnabled', originDigest: '1f0669c7e3cf6571a6cfbc3cccd253f25969d56606aa56d376be92977a56ffc1' },

  // R-D: worker third boolean argument (1 site)
  { file: 'pilot-component-bootstrap-worker-comparison.js', fnName: 'assertFreshPhase2Base', rule: 'R-D', target: 'pilot-care-continuity-worker.js', member: 'assertFreshC1Head', rootIdent: 'careContinuityEnabled', originDigest: 'param#2=483a76f169f3a9985e9d36e9023a0e24eff4f7db6d885838d46b781488f16694' },

  // Gateways (4 sites)
  { file: 'pilot-component-authority.js', fnName: 'executeCareAppendWithTicket', rule: 'GATEWAY', target: 'pilot-care-continuity-authority.js', member: 'executeCareAppendWithTicket', rootIdent: null, originDigest: null },
  { file: 'pilot-care-authority-protocol.js', fnName: 'getCareContinuityAuthority', rule: 'GATEWAY', target: 'pilot-care-continuity-authority.js', member: 'createCareContinuityAuthorityForProtocol', rootIdent: null, originDigest: null },
  { file: 'pilot-component-bootstrap-worker-comparison.js', fnName: 'preparePilotControlArchivePair', rule: 'GATEWAY', target: 'pilot-control-offline-comparison.js', member: 'preparePilotControlArchivePair', rootIdent: 'options', originDigest: 'param#0' },
  { file: 'pilot-component-bootstrap-worker-comparison.js', fnName: 'runPreparedPilotControlComparison', rule: 'GATEWAY', target: 'pilot-control-offline-comparison.js', member: 'runPreparedPilotControlComparison', rootIdent: 'options', originDigest: 'param#0' }
]);

const semanticCache = new Map();
const V11_WEIGHT_SOURCE_PATHS = new Set(Object.values(sourceContractInventory({
  careEnabled: true, weightPreferenceEnabled: true
})).flat().map(relative => path.resolve(__dirname,
  '../../tools/blue-whale/bw-c20-durable-admission', relative)));

function semanticAst(value) {
  if (typeof value === 'bigint') return { $bigint: value.toString() };
  if (Array.isArray(value)) return value.map(semanticAst);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort()
      .filter(key => !['start', 'end', 'loc', 'raw'].includes(key))
      .map(key => [key, semanticAst(value[key])]));
  }
  return value;
}

function semanticDigest(sourceOrNode) {
  const ast = typeof sourceOrNode === 'string'
    ? acorn.parse(sourceOrNode, { ecmaVersion: 'latest' })
    : sourceOrNode;
  return crypto.createHash('sha256').update(JSON.stringify(semanticAst(ast))).digest('hex');
}

function getRootIdentifier(node) {
  let cur = node;
  while (cur && (cur.type === 'MemberExpression' || cur.type === 'ChainExpression')) {
    cur = cur.type === 'ChainExpression' ? cur.expression : cur.object;
  }
  return cur && cur.type === 'Identifier' ? cur.name : null;
}

function qualifiedGraphMatches(relativeRoot, source, ast, root, sourceOverrides, qualifiedGraph = QUALIFIED_GRAPH) {
  if (!Object.hasOwn(qualifiedGraph, relativeRoot)) return false;
  for (const [relative, expected] of Object.entries(qualifiedGraph)) {
    const bytes = relative === relativeRoot ? source : Object.hasOwn(sourceOverrides, relative)
      ? sourceOverrides[relative] : fs.readFileSync(path.join(root, relative), 'utf8');
    let entry = semanticCache.get(relative);
    if (!entry || entry.source !== bytes) {
      const tree = relative === relativeRoot ? ast : acorn.parse(bytes, { ecmaVersion: 'latest' });
      entry = { source: bytes, digest: semanticDigest(tree) };
      semanticCache.set(relative, entry);
    }
    if (entry.digest !== expected) return false;
  }
  return true;
}

function isExactV11WeightWorkerRequire(relativeRoot, targetRel, node, ancestors) {
  return require('./bw-c20-pilot-import-call-sites').verifyWeightWorkerOrigin(
    relativeRoot, targetRel, node, ancestors, resolveLexicalBinding);
}

function resolveLexicalBinding(ancestors, fnNode, rootName) {
  if (!fnNode || !rootName) return null;
  function patternContains(node) {
    if (!node) return false;
    if (node.type === 'Identifier') return node.name === rootName;
    if (node.type === 'Property') return patternContains(node.value);
    if (node.type === 'AssignmentPattern') return patternContains(node.left);
    if (node.type === 'RestElement') return patternContains(node.argument);
    return (node.properties || node.elements || []).some(patternContains);
  }

  // 1. Walk from require node up through its block ancestors to find nearest declaration
  let nearestDecl = null;
  const fnIdx = ancestors.indexOf(fnNode);
  const searchAncestors = fnIdx >= 0 ? ancestors.slice(fnIdx) : ancestors;

  for (let i = searchAncestors.length - 1; i >= 0; i--) {
    const ancestor = searchAncestors[i];
    if (ancestor.type === 'CatchClause' && patternContains(ancestor.param)) {
      nearestDecl = { kind: 'catch', pattern: ancestor.param };
      break;
    }
    const statements = ancestor.body
      ? (Array.isArray(ancestor.body) ? ancestor.body : [ancestor.body])
      : (Array.isArray(ancestor) ? ancestor : []);

    for (const stmt of statements) {
      if (['FunctionDeclaration', 'ClassDeclaration'].includes(stmt?.type) && stmt.id?.name === rootName) {
        nearestDecl = { kind: stmt.type, decl: stmt };
        break;
      }
      if (stmt?.type === 'VariableDeclaration') {
        for (const decl of stmt.declarations) {
          if (decl.id?.type === 'Identifier' && decl.id.name === rootName) {
            nearestDecl = { kind: stmt.kind, decl, isDestructured: false, init: decl.init };
            break;
          }
          if (decl.id?.type === 'ObjectPattern' || decl.id?.type === 'ArrayPattern') {
            let foundInPattern = false;
            function checkPattern(pat) {
              if (!pat || typeof pat !== 'object') return;
              if (pat.type === 'Identifier' && pat.name === rootName) foundInPattern = true;
              if (pat.type === 'Property') checkPattern(pat.value);
              if (Array.isArray(pat.properties)) pat.properties.forEach(checkPattern);
              if (Array.isArray(pat.elements)) pat.elements.forEach(checkPattern);
            }
            checkPattern(decl.id);
            if (foundInPattern) {
              nearestDecl = { kind: stmt.kind, decl, isDestructured: true, pattern: decl.id };
              break;
            }
          }
        }
      }
      if (nearestDecl) break;
    }
    if (nearestDecl) break;
  }

  // 2. If not in a block, check function parameters
  if (!nearestDecl) {
    for (let idx = 0; idx < (fnNode.params || []).length; idx++) {
      const p = fnNode.params[idx];
      if (p.type === 'Identifier' && p.name === rootName) {
        nearestDecl = { kind: 'param', index: idx, digest: `param#${idx}` };
        break;
      }
      if (p.type === 'AssignmentPattern' && p.left?.type === 'Identifier' && p.left.name === rootName) {
        nearestDecl = { kind: 'param', index: idx, digest: `param#${idx}=${semanticDigest(p.right)}` };
        break;
      }
      if (p.type === 'ObjectPattern' || (p.type === 'AssignmentPattern' && p.left?.type === 'ObjectPattern')) {
        const pat = p.left || p;
        const prop = pat.properties?.find(pr => pr.value?.name === rootName);
        if (prop) {
          nearestDecl = { kind: 'param-destructure', index: idx, digest: `param#${idx}:destructure:${semanticDigest(pat)}` };
          break;
        }
      }
    }
  }

  // 3. Count declarations across entire fnNode to reject any shadowing
  let declarationCount = 0;
  function countDecls(node) {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'VariableDeclarator') {
      if (node.id?.type === 'Identifier' && node.id.name === rootName) declarationCount++;
      if (node.id?.type === 'ObjectPattern' || node.id?.type === 'ArrayPattern') {
        function checkPattern(pat) {
          if (!pat || typeof pat !== 'object') return;
          if (pat.type === 'Identifier' && pat.name === rootName) declarationCount++;
          if (pat.type === 'Property') checkPattern(pat.value);
          if (Array.isArray(pat.properties)) pat.properties.forEach(checkPattern);
          if (Array.isArray(pat.elements)) pat.elements.forEach(checkPattern);
        }
        checkPattern(node.id);
      }
    }
    if (node.type === 'CatchClause' && patternContains(node.param)) declarationCount++;
    if (['FunctionDeclaration', 'ClassDeclaration'].includes(node.type) && node.id?.name === rootName) declarationCount++;
    for (const k of Object.keys(node)) {
      if (k === 'loc' || k === 'range') continue;
      const c = node[k];
      if (Array.isArray(c)) c.forEach(countDecls);
      else if (c && typeof c === 'object') countDecls(c);
    }
  }
  for (const p of (fnNode.params || [])) {
    if (patternContains(p)) declarationCount++;
  }
  countDecls(fnNode.body);

  // 4. Mutability and reassignment check across entire function
  let reassigned = false;
  function checkMutations(node, parents = []) {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'AssignmentExpression') {
      // The original own-data collection loop initializes values before classification.
      // Certify that whole loop, not a generic permission to mutate a named object.
      const collection = rootName === 'values' && fnNode.id?.name === 'readSourceContractOptions' &&
        parents.findLast(parent => parent.type === 'ForOfStatement');
      const originalCollection = collection && semanticDigest(collection) ===
        'b5ee60103513096adbd27c2a6c083601d2376dcdf287beadb1f157a00718225b';
      if (getRootIdentifier(node.left) === rootName && !originalCollection) reassigned = true;
      if (node.left?.type === 'Identifier' && node.left.name === rootName) reassigned = true;
      if (node.left?.type === 'ObjectPattern' || node.left?.type === 'ArrayPattern') {
        function checkPattern(pat) {
          if (!pat || typeof pat !== 'object') return;
          if (pat.type === 'Identifier' && pat.name === rootName) reassigned = true;
          if (pat.type === 'Property') checkPattern(pat.value);
          if (Array.isArray(pat.properties)) pat.properties.forEach(checkPattern);
          if (Array.isArray(pat.elements)) pat.elements.forEach(checkPattern);
        }
        checkPattern(node.left);
      }
    }
    if (node.type === 'UpdateExpression') {
      if (getRootIdentifier(node.argument) === rootName) reassigned = true;
    }
    if (node.type === 'UnaryExpression' && node.operator === 'delete' && getRootIdentifier(node.argument) === rootName) reassigned = true;
    for (const k of Object.keys(node)) {
      if (k === 'loc' || k === 'range') continue;
      const c = node[k];
      if (Array.isArray(c)) c.forEach(child => checkMutations(child, [...parents, node]));
      else if (c && typeof c === 'object') checkMutations(c, [...parents, node]);
    }
  }
  checkMutations(fnNode.body);

  return {
    nearestDecl,
    declarationCount,
    reassigned
  };
}

function isAuthenticatedVersionGuard(node) {
  if (!node || node.type !== 'BinaryExpression') return false;
  if (node.operator !== '===') return false;

  const isTen = n => n && n.type === 'Literal' && n.value === 10 && typeof n.value === 'number';
  const isContractVersion = n => {
    if (!n) return false;
    if (n.type === 'MemberExpression' && !n.computed) {
      return n.property.type === 'Identifier' && n.property.name === 'contractVersion';
    }
    return false;
  };

  return (isTen(node.left) && isContractVersion(node.right)) ||
         (isTen(node.right) && isContractVersion(node.left));
}

function isPrivateCohortOrSelectorGuard(node, rootIdent = 'values') {
  if (!node) return false;
  if (node.type === 'BinaryExpression') {
    if (node.operator !== '===') return false;
    const isTrue = n => n && n.type === 'Literal' && n.value === true && typeof n.value === 'boolean';
    const isAllowedSelector = n => n?.type === 'MemberExpression' && !n.computed &&
      n.object.type === 'Identifier' && n.object.name === rootIdent &&
      n.property.type === 'Identifier' && n.property.name === 'careContinuityEnabled';
    return (isTrue(node.left) && isAllowedSelector(node.right)) ||
           (isTrue(node.right) && isAllowedSelector(node.left));
  }
  return false;
}

function assertOwnOptionsParameter(ancestors, fn) {
  const proof = resolveLexicalBinding(ancestors, fn, 'options');
  if (!proof || proof.nearestDecl?.kind !== 'param' || proof.nearestDecl.index !== 0 ||
      proof.declarationCount !== 1 || proof.reassigned) {
    throw new Error('origin proof failed: options must be the unchanged first parameter');
  }
}

function isDescendant(node, parent) {
  if (!node || !parent) return false;
  let found = false;
  function walk(cur) {
    if (found || !cur || typeof cur !== 'object') return;
    if (cur === node) { found = true; return; }
    for (const k of Object.keys(cur)) {
      if (k === 'loc' || k === 'range') continue;
      const c = cur[k];
      if (Array.isArray(c)) c.forEach(walk);
      else if (c && typeof c === 'object' && c.type) walk(c);
    }
  }
  walk(parent);
  return found;
}

function isProvedByInScopeGuard(node, ancestors, relativeRoot, targetRel, proofSites, sourceOverrides, durableAdmissionRoot) {
  // Reject crossing function boundaries between guard and require
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const ancestor = ancestors[i];
    if (ancestor.type === 'FunctionDeclaration' ||
        ancestor.type === 'FunctionExpression' ||
        ancestor.type === 'ArrowFunctionExpression') {
      return false;
    }

    if (ancestor.type === 'IfStatement' || (ancestor.type === 'LogicalExpression' && ancestor.operator === '&&')) {
      if (ancestor.type === 'IfStatement' && (ancestor.alternate === node || isDescendant(node, ancestor.alternate))) {
        return false;
      }
      const inConsequent = ancestor.type === 'IfStatement' && (ancestor.consequent === node || isDescendant(node, ancestor.consequent));
      const onRight = ancestor.type === 'LogicalExpression' && (ancestor.right === node || isDescendant(node, ancestor.right));
      if (!inConsequent && !onRight) continue;

      const fnIdx = ancestors.findLastIndex(a =>
        a.type === 'FunctionDeclaration' || a.type === 'FunctionExpression' || a.type === 'ArrowFunctionExpression'
      );
      const fn = ancestors[fnIdx];
      let fnName = null;
      if (fn?.type === 'FunctionDeclaration') fnName = fn.id?.name;
      else if (fn) {
        const parent = ancestors[fnIdx - 1];
        if (parent?.type === 'VariableDeclarator') fnName = parent.id?.name;
        else if (parent?.type === 'Property') fnName = parent.key?.name || parent.key?.value;
      }

      const site = proofSites.find(s => s.file === relativeRoot && s.target === targetRel &&
        (s.fnName === fnName || s.fnName === null));
      if (!site) {
        throw new Error(`${relativeRoot} has unproved unpinned require to ${targetRel} at line ${node.loc.start.line}: call-site proof failed (site not in PROOF_SITES)`);
      }

      // Lexical binding resolution and mutation/shadow check
      if (site.rootIdent) {
        const bindingRes = resolveLexicalBinding(ancestors, fn, site.rootIdent);
        if (!bindingRes || !bindingRes.nearestDecl) {
          throw new Error(`${relativeRoot} has unproved unpinned require to ${targetRel} at line ${node.loc.start.line}: origin proof failed (variable ${site.rootIdent} not declared)`);
        }
        if (bindingRes.declarationCount > 1) {
          throw new Error(`${relativeRoot} has unproved unpinned require to ${targetRel} at line ${node.loc.start.line}: origin proof failed (shadowing or multiple declarations of ${site.rootIdent})`);
        }
        if (bindingRes.reassigned) {
          throw new Error(`${relativeRoot} has unproved unpinned require to ${targetRel} at line ${node.loc.start.line}: origin proof failed (variable ${site.rootIdent} is reassigned or mutated)`);
        }

        const decl = bindingRes.nearestDecl;
        if (decl.kind === 'param') {
          if (decl.digest !== site.originDigest) {
            throw new Error(`${relativeRoot} has unproved unpinned require to ${targetRel} at line ${node.loc.start.line}: origin proof failed (parameter origin does not match pinned origin)`);
          }
        } else if (decl.kind === 'param-destructure') {
          if (decl.digest !== site.originDigest) {
            throw new Error(`${relativeRoot} has unproved unpinned require to ${targetRel} at line ${node.loc.start.line}: origin proof failed (destructured parameter shape does not match pinned origin)`);
          }
        } else {
          if (decl.kind !== 'const') {
            throw new Error(`${relativeRoot} has unproved unpinned require to ${targetRel} at line ${node.loc.start.line}: origin proof failed (declaration of ${site.rootIdent} must be const, found ${decl.kind})`);
          }
          if (decl.isDestructured) {
            throw new Error(`${relativeRoot} has unproved unpinned require to ${targetRel} at line ${node.loc.start.line}: origin proof failed (destructuring of ${site.rootIdent} not permitted)`);
          }
          const initDigest = decl.init ? semanticDigest(decl.init) : null;
          if (initDigest !== site.originDigest) {
            throw new Error(`${relativeRoot} has unproved unpinned require to ${targetRel} at line ${node.loc.start.line}: origin proof failed (initializer of ${site.rootIdent} does not match pinned origin)`);
          }
        }
      }

      // Rule-specific branch/call-site verification
      if (site.rule === 'R-A') {
        const parentCall = ancestors.findLast(a => a.type === 'CallExpression' && a.callee.object === node);
        if (!parentCall || parentCall.callee.property?.name !== site.member) {
          throw new Error(`${relativeRoot} has unproved unpinned require to ${targetRel} at line ${node.loc.start.line}: branch guard proof failed (member mismatch)`);
        }
        const classifierArg = parentCall.arguments?.[0];
        const root = getRootIdentifier(classifierArg);
        if (root !== site.rootIdent) {
          throw new Error(`${relativeRoot} has unproved unpinned require to ${targetRel} at line ${node.loc.start.line}: branch guard proof failed (classifier argument root mismatch)`);
        }

        // Check version guard node
        let verGuard = null;
        if (ancestor.type === 'LogicalExpression' && ancestor.operator === '&&') {
          verGuard = ancestor.left.type === 'LogicalExpression' && ancestor.left.operator === '&&'
            ? ancestor.left.right : ancestor.left;
        } else if (ancestor.type === 'IfStatement') {
          verGuard = ancestor.test.type === 'LogicalExpression' && ancestor.test.operator === '&&'
            ? ancestor.test.left : ancestor.test;
        }

        if (!verGuard || !isAuthenticatedVersionGuard(verGuard)) {
          throw new Error(`${relativeRoot} has unproved unpinned require to ${targetRel} at line ${node.loc.start.line}: branch guard proof failed (strict contractVersion === 10 guard required)`);
        }

        const isTen = n => n && n.type === 'Literal' && n.value === 10;
        const verObj = isTen(verGuard.left) ? verGuard.right?.object : verGuard.left?.object;
        if (!verObj || JSON.stringify(semanticAst(verObj)) !== JSON.stringify(semanticAst(classifierArg))) {
          throw new Error(`${relativeRoot} has unproved unpinned require to ${targetRel} at line ${node.loc.start.line}: branch guard proof failed (version guard object does not match classifier argument)`);
        }

        return true;
      }

      if (site.rule === 'R-B') {
        assertOwnOptionsParameter(ancestors, fn);
        if (ancestor.test?.type !== 'Identifier' || ancestor.test.name !== site.rootIdent) {
          throw new Error(`${relativeRoot} has unproved unpinned require to ${targetRel} at line ${node.loc.start.line}: branch guard proof failed (must test ${site.rootIdent})`);
        }
        const parentCall = ancestors.findLast(a => a.type === 'CallExpression' && a.callee.object === node);
        if (!parentCall || parentCall.callee.property?.name !== site.member) {
          throw new Error(`${relativeRoot} has unproved unpinned require to ${targetRel} at line ${node.loc.start.line}: branch guard proof failed (member mismatch)`);
        }
        if (parentCall.arguments?.[0]?.type !== 'Identifier' || parentCall.arguments[0].name !== 'options') {
          throw new Error(`${relativeRoot} has unproved unpinned require to ${targetRel} at line ${node.loc.start.line}: branch guard proof failed (options argument mismatch)`);
        }
        return true;
      }

      if (site.rule === 'R-B2') {
        assertOwnOptionsParameter(ancestors, fn);
        if (!isPrivateCohortOrSelectorGuard(ancestor.test, site.rootIdent)) {
          throw new Error(`${relativeRoot} has unproved unpinned require to ${targetRel} at line ${node.loc.start.line}: branch guard proof failed (strict values.careContinuityEnabled === true required)`);
        }
        const parentCall = ancestors.findLast(a => a.type === 'CallExpression' && a.callee.object === node);
        if (!parentCall || parentCall.callee.property?.name !== site.member) {
          throw new Error(`${relativeRoot} has unproved unpinned require to ${targetRel} at line ${node.loc.start.line}: branch guard proof failed (member mismatch)`);
        }
        if (parentCall.arguments?.[0]?.type !== 'Identifier' || parentCall.arguments[0].name !== 'options') {
          throw new Error(`${relativeRoot} has unproved unpinned require to ${targetRel} at line ${node.loc.start.line}: branch guard proof failed (options argument mismatch)`);
        }
        return true;
      }

      if (site.rule === 'R-C') {
        if (ancestor.test?.type !== 'Identifier' || ancestor.test.name !== site.rootIdent) {
          throw new Error(`${relativeRoot} has unproved unpinned require to ${targetRel} at line ${node.loc.start.line}: branch guard proof failed (must test ${site.rootIdent})`);
        }
        return true;
      }

      if (site.rule === 'R-D') {
        if (ancestor.test?.type !== 'Identifier' || ancestor.test.name !== site.rootIdent) {
          throw new Error(`${relativeRoot} has unproved unpinned require to ${targetRel} at line ${node.loc.start.line}: branch guard proof failed (must test ${site.rootIdent})`);
        }
        verifyWorkerCallSites({ durableAdmissionRoot, sourceOverrides }, { resolveLexicalBinding, semanticDigest });
        return true;
      }
    }
  }

  return false;
}

function checkWithContext(relativeRoot, source, filePath, selectedPaths, selectedV10Paths, durableAdmissionRoot, opts = {}) {
  const qualifiedGraph = opts.qualifiedGraph || QUALIFIED_GRAPH;
  const proofSites = opts.proofSites || PROOF_SITES;
  const sourceOverrides = opts.sourceOverrides || {};

  const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script', locations: true });
  let graphQualified;
  if (Object.hasOwn(qualifiedGraph, relativeRoot)) {
    graphQualified = qualifiedGraphMatches(relativeRoot, source, ast, durableAdmissionRoot, sourceOverrides, qualifiedGraph);
    if (!graphQualified) throw new Error(`${relativeRoot} has unproved unpinned require: selector/gateway/caller AST graph changed`);
  }

  function walk(node, ancestors = []) {
    if (!node || typeof node !== 'object') return;
    const currentAncestors = [...ancestors, node];

    if (node.type === 'ImportExpression') {
      throw new Error(`${relativeRoot} has an unreviewed dynamic import at line ${node.loc.start.line}`);
    }

    const parent = ancestors.at(-1);
    if (node.type === 'Identifier' && node.name === 'require' &&
        !(parent?.type === 'CallExpression' && parent.callee === node) &&
        !(parent?.type === 'MemberExpression' && parent.object === node && !parent.computed && ['resolve', 'main'].includes(parent.property.name))) {
      throw new Error(`${relativeRoot} has an unreviewed dynamic relative require (loader alias)`);
    }
    if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression' &&
        (node.callee.property.name === 'require' || node.callee.property.value === 'require')) {
      throw new Error(`${relativeRoot} has an unreviewed dynamic relative require (member loader)`);
    }

    if (node.type === 'CallExpression' && node.callee && node.callee.name === 'require') {
      if (node.arguments.length !== 1) {
        throw new Error(`${relativeRoot} has an unreviewed require call (invalid argument count: ${node.arguments.length})`);
      }
      const arg = node.arguments[0];
      if (arg.type !== 'Literal' || typeof arg.value !== 'string') {
        let label = 'unresolved non-literal require';
        if (arg.type === 'Identifier') label = `identifier-held path: ${arg.name}`;
        else if (arg.type === 'BinaryExpression') label = 'quoted concatenation';
        else if (arg.type === 'CallExpression') label = 'function/path.join call';
        else if (arg.type === 'TemplateLiteral') label = 'interpolated template';
        throw new Error(`${relativeRoot} has an unreviewed dynamic relative require (${label}) at line ${node.loc.start.line}`);
      }

      if (arg.value.startsWith('.')) {
        const requested = path.resolve(path.dirname(filePath), arg.value);
        const candidates = path.extname(requested) ? [requested] : [
          `${requested}.js`, `${requested}.json`, path.join(requested, 'index.js'), path.join(requested, 'index.json')
        ];
        const target = candidates.find(candidate => {
          try {
            const stat = fs.lstatSync(candidate);
            return stat.isFile() && !stat.isSymbolicLink();
          } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
        });
        if (!target) throw new Error(`${relativeRoot} require could not be resolved`);
        const targetRel = path.relative(durableAdmissionRoot, target);
        const cliProof = require('./bw-c20-pilot-import-call-sites').verifyClosedCliImport(relativeRoot, targetRel, node,
          currentAncestors, { resolveLexicalBinding, semanticDigest });
        if (cliProof !== null && (!cliProof || !graphQualified)) throw new Error(`${relativeRoot} has an unproved CLI phase/member/forwarding origin`);
        const familyProof = relativeRoot === 'pilot-component-bootstrap-worker-comparison.js' &&
          ['pilot-weight-preference-worker.js', 'pilot-length-preference-worker.js'].includes(targetRel)
          ? isExactV11WeightWorkerRequire(relativeRoot, targetRel, node, currentAncestors) : null;
        if (familyProof !== null && (!familyProof || !graphQualified)) throw new Error('Unproved bound v11 worker origin');
        if (selectedPaths.has(target) && proofSites.some(site => site.file === relativeRoot && site.target === targetRel)) {
          if (!graphQualified || (!isProvedByInScopeGuard(node, currentAncestors, relativeRoot,
            targetRel, proofSites, sourceOverrides, durableAdmissionRoot) && !verifyGateway(relativeRoot, targetRel,
            node, currentAncestors, ast, sourceOverrides, durableAdmissionRoot, source, { resolveLexicalBinding, semanticDigest }))) {
            throw new Error(`${relativeRoot} has unproved bound-target loader origin to ${targetRel}`);
          }
        }
        if (!selectedPaths.has(target) && cliProof !== true && familyProof !== true) {
          if (V11_WEIGHT_SOURCE_PATHS.has(target) && relativeRoot === 'pilot-component-bootstrap-worker-comparison.js' &&
              targetRel === 'pilot-weight-preference-worker.js') {
            if (!isExactV11WeightWorkerRequire(relativeRoot, targetRel, node, currentAncestors)) {
              throw new Error(`${relativeRoot} has an unproved v11 weight-worker origin proof at line ${node.loc.start.line}`);
            }
            graphQualified ??= qualifiedGraphMatches(relativeRoot, source, ast, durableAdmissionRoot,
              sourceOverrides, qualifiedGraph);
            if (!graphQualified) throw new Error(`${relativeRoot} has an unproved v11 weight-worker branch`);
          } else if (!selectedV10Paths.has(target)) {
            throw new Error(`${relativeRoot} requires unpinned ${targetRel} outside v10 inventory`);
          } else {
            const hasInScopeGuard = isProvedByInScopeGuard(node, currentAncestors, relativeRoot,
              targetRel, proofSites, sourceOverrides, durableAdmissionRoot);
            const isGateway = verifyGateway(relativeRoot, targetRel, node, currentAncestors, ast,
              sourceOverrides, durableAdmissionRoot, source, { resolveLexicalBinding, semanticDigest });
            graphQualified ??= qualifiedGraphMatches(relativeRoot, source, ast, durableAdmissionRoot,
              sourceOverrides, qualifiedGraph);
            if (!graphQualified || (!hasInScopeGuard && !isGateway)) {
              throw new Error(`${relativeRoot} has unproved unpinned require to ${targetRel} at line ${node.loc.start.line}`);
            }
          }
        }
      }
    }

    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'range') continue;
      const child = node[key];
      if (Array.isArray(child)) {
        for (const c of child) if (c && typeof c === 'object' && c.type) walk(c, currentAncestors);
      } else if (child && typeof child === 'object' && child.type) {
        walk(child, currentAncestors);
      }
    }
  }

  walk(ast);
}

function checkRelativeRequires(relativeRoot, source, filePath, selectedPaths, selectedV10Paths, durableAdmissionRoot, sourceOverrides = {}) {
  return checkWithContext(relativeRoot, source, filePath, selectedPaths, selectedV10Paths, durableAdmissionRoot, {
    qualifiedGraph: QUALIFIED_GRAPH,
    proofSites: PROOF_SITES,
    sourceOverrides
  });
}

function checkRelativeRequiresForProof(relativeRoot, source, filePath, selectedPaths, selectedV10Paths, durableAdmissionRoot, opts = {}) {
  return checkWithContext(relativeRoot, source, filePath, selectedPaths, selectedV10Paths, durableAdmissionRoot, opts);
}

function runCheckerNegativeTests(selectedPaths, selectedV10Paths, durableAdmissionRoot) {
  const authPath = path.join(durableAdmissionRoot, 'pilot-component-authority.js');
  const authCode = fs.readFileSync(authPath, 'utf8');

  function assertRejected(relative, code, label) {
    let threw = false;
    try {
      checkRelativeRequires(relative, code, path.join(durableAdmissionRoot, relative), selectedPaths, selectedV10Paths, durableAdmissionRoot);
    } catch (err) {
      if (err.message.includes('has unproved unpinned require')) threw = true;
    }
    if (!threw) throw new Error(`Checker failed to reject ${label}`);
  }

  // 1a. Getter mutation
  assertRejected('pilot-component-authority.js', authCode.replace(
    "executeCareAppendWithTicket: (...args) => require('./pilot-care-continuity-authority').executeCareAppendWithTicket(careAuthorityProtocol, ...args),",
    "get executeCareAppendWithTicket() { return require('./pilot-care-continuity-authority').executeCareAppendWithTicket; },"
  ), 'getter mutation on executeCareAppendWithTicket');

  // 1b. Unconditional inserted import
  assertRejected('pilot-component-authority.js',
    "const leaked = require('./pilot-care-continuity-authority');\n" + authCode,
    'unconditional inserted import');

  // 1c. Changed forwarding
  assertRejected('pilot-component-authority.js', authCode.replace(
    "executeCareAppendWithTicket: (...args) => require('./pilot-care-continuity-authority').executeCareAppendWithTicket(careAuthorityProtocol, ...args),",
    "executeCareAppendWithTicket: (...args) => { require('./pilot-care-continuity-authority'); return null; },"
  ), 'changed forwarding body');

  // 1d. Removed caller guard
  const protoPath = path.join(durableAdmissionRoot, 'pilot-care-authority-protocol.js');
  const protoCode = fs.readFileSync(protoPath, 'utf8');
  assertRejected('pilot-care-authority-protocol.js', protoCode.replace(
    'if (binding?.careContinuityEnabled) return getCareContinuityAuthority().withBaseline(lockPath, operation, beforeAcquire, binding);',
    'return getCareContinuityAuthority().withBaseline(lockPath, operation, beforeAcquire, binding);'
  ), 'removed caller guard');

  function rejectMutation(relative, original, from, to, callerOverrides = {}) {
    if (!original.includes(from)) throw new Error(`Mutation anchor is absent: ${relative}`);
    const changed = original.replace(from, to);
    let refused = false;
    try {
      checkRelativeRequires(relative, changed, path.join(durableAdmissionRoot, relative),
        selectedPaths, selectedV10Paths, durableAdmissionRoot, callerOverrides);
    } catch (error) { refused = /unproved unpinned require/.test(error.message); }
    if (!refused) throw new Error(`Checker admitted an unproved gateway/selector mutation: ${relative}`);
  }
  rejectMutation('pilot-component-authority.js', authCode,
    '.executeCareAppendWithTicket(careAuthorityProtocol, ...args)',
    '.executeCareAppendWithTicket(null, ...args)');
  rejectMutation('pilot-component-authority.js', authCode,
    '.executeCareAppendWithTicket(careAuthorityProtocol, ...args)',
    '.differentMember(careAuthorityProtocol, ...args)');
  rejectMutation('pilot-care-authority-protocol.js', protoCode,
    'const withBaselineMutationCadence =',
    'getCareContinuityAuthority();\n  const withBaselineMutationCadence =');

  const comparisonRelative = 'pilot-component-bootstrap-worker-comparison.js';
  const comparisonCode = fs.readFileSync(path.join(durableAdmissionRoot, comparisonRelative), 'utf8');
  rejectMutation(comparisonRelative, comparisonCode,
    '.preparePilotControlArchivePair(options)', '.runPreparedPilotControlComparison(options)');
  rejectMutation(comparisonRelative, comparisonCode,
    '.preparePilotControlArchivePair(options)', '.preparePilotControlArchivePair(undefined)');

  const selectorRelative = 'pilot-file-cohort.js';
  const selectorCode = fs.readFileSync(path.join(durableAdmissionRoot, selectorRelative), 'utf8');
  rejectMutation(selectorRelative, selectorCode,
    "require('./pilot-component-authority-contract').readCareContinuityFlag(options)",
    'options.careContinuityEnabled');

  const callerRelative = 'pilot-file-care-execution-seam.js';
  const callerCode = fs.readFileSync(path.join(durableAdmissionRoot, callerRelative), 'utf8');
  const callerFrom = 'const combined = enrolledCohort?.careContinuityEnabled === true || enrolledCohort?.weightPreferenceEnabled === true;';
  if (!callerCode.includes(callerFrom)) throw new Error('Caller mutation anchor is absent');
  const callerMutant = callerCode.replace(callerFrom, 'const combined = true;');
  const callerGraph = { ...QUALIFIED_GRAPH, [callerRelative]: semanticDigest(callerMutant) };
  let callerRefused = false;
  try {
    checkRelativeRequiresForProof('pilot-component-authority.js', authCode, authPath,
      selectedPaths, selectedV10Paths, durableAdmissionRoot, {
        qualifiedGraph: callerGraph,
        sourceOverrides: { [callerRelative]: callerMutant }
      });
  } catch (error) { callerRefused = /call-site proof failed: combined care-ticket selector/.test(error.message); }
  if (!callerRefused) throw new Error('Checker admitted a gateway whose private caller guard was removed');

  const dummyPath = path.join(durableAdmissionRoot, 'dummy.js');
  const nonLiteralCases = [
    ['identifier-held path', "const p = './pilot-care-continuity-contract'; require(p);", /identifier-held path/],
    ['quoted concatenation', "require('./pilot-care-' + 'continuity-contract');", /quoted concatenation/],
    ['path.join', "require(path.join('.', 'pilot-care-continuity-contract'));", /function\/path\.join call/],
    ['interpolated template', "const t = 'pilot-care-continuity-contract'; require(`target-${t}`);", /interpolated template/],
    ['unknown function result', 'require(getModulePath());', /function\/path\.join call/],
    ['loader alias', "const load = require; load('./pilot-care-continuity-contract');", /loader alias/],
    ['member loader', "module.require('./pilot-care-continuity-contract');", /member loader/]
  ];
  for (const [name, code, re] of nonLiteralCases) {
    let threw = false;
    try {
      checkRelativeRequires('dummy.js', code, dummyPath, selectedPaths, selectedV10Paths, durableAdmissionRoot);
    } catch (err) {
      if (re.test(err.message)) threw = true;
    }
    if (!threw) throw new Error(`Checker failed to reject non-literal require: ${name}`);
  }

  const conditionCases = [
    ['forged request selector', "if (request.careContinuityEnabled === true) require('./pilot-care-continuity-contract');", /has unproved unpinned require/],
    ['forged local selector', "const careContinuityEnabled = true; if (careContinuityEnabled) require('./pilot-care-continuity-contract');", /has unproved unpinned require/],
    ['computed version guard', "if (payload[contractVersion] === 10) require('./pilot-care-continuity-contract');", /has unproved unpinned require/],
    ['negated selector', "if (!careContinuityEnabled) require('./pilot-care-continuity-contract');", /has unproved unpinned require/],
    ['deferred callback', "if (payload.contractVersion === 10) { const callback = () => require('./pilot-care-continuity-contract'); }", /has unproved unpinned require/],
    ['false conditional arm', "payload.contractVersion === 10 ? null : require('./pilot-care-continuity-contract');", /has unproved unpinned require/],
    ['unproved conditional', "if (unrelatedFlag) { require('./pilot-care-continuity-contract'); }", /has unproved unpinned require/],
    ['loose equality', "if (payload.contractVersion == 10) { require('./pilot-care-continuity-contract'); }", /has unproved unpinned require/],
    ['else branch', "if (payload.contractVersion === 10) {} else { require('./pilot-care-continuity-contract'); }", /has unproved unpinned require/],
    ['require before guard', "require('./pilot-care-continuity-contract'); if (payload.contractVersion === 10) {}", /has unproved unpinned require/],
    ['unrelated OR', "if (payload.contractVersion === 10 || require('./pilot-care-continuity-contract')) {}", /has unproved unpinned require/]
  ];
  for (const [name, code, re] of conditionCases) {
    let threw = false;
    try {
      checkRelativeRequires('dummy.js', code, dummyPath, selectedPaths, selectedV10Paths, durableAdmissionRoot);
    } catch (err) {
      if (re.test(err.message)) threw = true;
    }
    if (!threw) throw new Error(`Checker failed to reject unproved condition: ${name}`);
  }

  return true;
}

module.exports = {
  checkRelativeRequires,
  checkRelativeRequiresForProof,
  proofPredicates: {
    isAuthenticatedVersionGuard,
    isPrivateCohortOrSelectorGuard
  },
  semanticDigest,
  QUALIFIED_GRAPH,
  PROOF_SITES,
  CALL_SITES,
  runCheckerNegativeTests
};
