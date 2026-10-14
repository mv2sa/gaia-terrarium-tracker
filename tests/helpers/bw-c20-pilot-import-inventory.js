'use strict';

const fs = require('fs');
const path = require('path');
const acorn = require('acorn');
const crypto = require('crypto');

// A deliberately finite compatibility proof, not a general data-flow analyzer.
// These semantic AST identities bind the selector definitions, protected/private
// binding origins, gateway bodies AND their existing callers. A new expression,
// argument, caller or selector origin requires fresh review; matching names alone
// cannot authorize an unpinned edge. Formatting/comments do not change the AST.
const QUALIFIED_GRAPH = Object.freeze({
  'pilot-care-authority-preference-operations.js': 'a794bec67fd45ba52158ed4ef1c4ff670e382eb073208a436c79b6a8c5ccc395',
  'pilot-care-authority-protocol.js': '7ad102c6390305911f04752d467ae5e7078ac6b6a0fcefed81e8d5b1a62dd0b1',
  'pilot-care-continuity-authority.js': '53ee9819131c76f878acff7a320feacf70f3d6e1769839579590bde3e31b38ac',
  'pilot-care-continuity-worker.js': '0f288605381b42b697c0a2aec9dca324e16e9f9c2d58486e94a9347b00a8d245',
  'pilot-care-preference-resolver.js': '14a3fd53f712bb65e2f9882a4d8071d6d42aa5fdbd51ab2e1ad202acc4f10ff1',
  'pilot-component-authority-contract.js': 'bb06aa1670726c53d7df94b8ab1ba4bf56ac15552b1a9895b15ad5f6cfa6f958',
  'pilot-component-authority-preferences.js': 'fe150d70472919115bc3026a41deb5968a383cf3d5103c4b61f8b34ccd19ed03',
  'pilot-component-authority-proof.js': 'af2565b71e3f61d40b0f0b92a2edcabaed598371fd3311a8eb44d305c8fb334a',
  'pilot-component-authority-session.js': 'e6a7ab411b15f45805dc171e0d52bafe3495c36482e8fffae246633c19bf9f31',
  'pilot-component-authority.js': '4d72bc427eb825e3bfaba2c60e174085cd36511d44a8fa6550540726cc125edf',
  'pilot-component-bootstrap-worker-comparison.js': 'e55b975a4f635a7df37654074a3596b961b680d081a933f81d93e9f015d561d5',
  'pilot-component-bootstrap-worker.js': '4ea9c021e98cb9ec4838166bdf1d7557d0040c1372631d76d7ad0172510ac2f5',
  'pilot-component-bootstrap.js': 'e8ab5963bd68746924657f3b7e7b4b129e4a02b5a58687bfa872aabbd8b32264',
  'pilot-component-care-consumers.js': 'edd0ab1fe5bf0190ae57d705356791685caf626745b7cb56eac1f763a0e6eab6',
  'pilot-control-runner.js': '66968ff6dcf5380b2d64a8c830ccfcacd014456a5ab3e1a1a47088e0cf1a1f2e',
  'pilot-file-care-execution-seam.js': 'eafe18ea3710c3b4dba4227ab9348c4852e3247bfc39893318ffc2408036a206',
  'pilot-file-cohort.js': '254789de1538f3069a8faab772c66be68b95f4aed09521eb9d9d7b969ea755ce',
  'pilot-file-fixtures.js': '3d76b63513dde03b3e29cf18560a1352754c7f34e22d2403bc43d1b624ebb679'
});
const semanticCache = new Map();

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

function qualifiedGraphMatches(relativeRoot, source, ast, root, sourceOverrides) {
  if (!Object.hasOwn(QUALIFIED_GRAPH, relativeRoot) ||
      Object.keys(sourceOverrides).some(key => !Object.hasOwn(QUALIFIED_GRAPH, key))) return false;
  for (const [relative, expected] of Object.entries(QUALIFIED_GRAPH)) {
    const bytes = relative === relativeRoot ? source : Object.hasOwn(sourceOverrides, relative)
      ? sourceOverrides[relative] : fs.readFileSync(path.join(root, relative), 'utf8');
    let entry = semanticCache.get(relative);
    if (!entry || entry.source !== bytes) {
      const tree = relative === relativeRoot ? ast : acorn.parse(bytes, { ecmaVersion: 'latest' });
      entry = { source: bytes, digest: crypto.createHash('sha256')
        .update(JSON.stringify(semanticAst(tree))).digest('hex') };
      semanticCache.set(relative, entry);
    }
    if (entry.digest !== expected) return false;
  }
  return true;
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

function isPrivateCohortOrSelectorGuard(node) {
  if (!node) return false;
  if (node.type === 'BinaryExpression') {
    if (node.operator !== '===') return false;
    const isTrue = n => n && n.type === 'Literal' && n.value === true && typeof n.value === 'boolean';
    const isFlag = n => n && ((n.type === 'Identifier' && n.name === 'careContinuityEnabled') ||
      (n.type === 'MemberExpression' && !n.computed && n.property.type === 'Identifier' && n.property.name === 'careContinuityEnabled'));
    return (isTrue(node.left) && isFlag(node.right)) ||
           (isTrue(node.right) && isFlag(node.left));
  }
  if (node.type === 'Identifier' && node.name === 'careContinuityEnabled') return true;
  if (node.type === 'MemberExpression' && !node.computed && node.property.type === 'Identifier' && node.property.name === 'careContinuityEnabled') return true;
  return false;
}

function isVerifiedGuard(node) {
  if (!node) return false;
  if (isAuthenticatedVersionGuard(node)) return true;
  if (isPrivateCohortOrSelectorGuard(node)) return true;
  if (node.type === 'LogicalExpression' && node.operator === '&&') {
    return isVerifiedGuard(node.left) || isVerifiedGuard(node.right);
  }
  return false;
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

function isProvedByInScopeGuard(node, ancestors) {
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const ancestor = ancestors[i];
    if (ancestor.type === 'FunctionDeclaration' ||
        ancestor.type === 'FunctionExpression' ||
        ancestor.type === 'ArrowFunctionExpression') {
      return false;
    }
    if (ancestor.type === 'IfStatement') {
      if (ancestor.consequent === node || isDescendant(node, ancestor.consequent)) {
        if (isVerifiedGuard(ancestor.test)) return true;
      }
      if (ancestor.alternate === node || isDescendant(node, ancestor.alternate)) {
        return false;
      }
    }
    if (ancestor.type === 'LogicalExpression' && ancestor.operator === '&&') {
      if (ancestor.right === node || isDescendant(node, ancestor.right)) {
        if (isVerifiedGuard(ancestor.left)) return true;
      }
    }
  }
  return false;
}

function isVerifiedGateway(relativeRoot, targetRel, node, ancestors, ast) {
  const edge = `${relativeRoot} -> ${targetRel}`;
  if (edge === 'pilot-component-authority.js -> pilot-care-continuity-authority.js') {
    const prop = ancestors.find(a => a.type === 'Property' && a.key &&
      (a.key.name === 'executeCareAppendWithTicket' || a.key.value === 'executeCareAppendWithTicket'));
    if (!prop || prop.kind !== 'init') return false;
    if (prop.value.type !== 'ArrowFunctionExpression') return false;
    const body = prop.value.body;
    if (body.type !== 'CallExpression') return false;
    if (body.callee.type !== 'MemberExpression' || body.callee.computed || body.callee.property.name !== 'executeCareAppendWithTicket') return false;
    if (body.callee.object !== node) return false;
    if (prop.value.params.length !== 1 || prop.value.params[0].type !== 'RestElement' ||
        prop.value.params[0].argument.name !== 'args' || body.arguments.length !== 2 ||
        body.arguments[0].type !== 'Identifier' || body.arguments[0].name !== 'careAuthorityProtocol' ||
        body.arguments[1].type !== 'SpreadElement' || body.arguments[1].argument.name !== 'args') return false;
    return true;
  }
  if (edge === 'pilot-care-authority-protocol.js -> pilot-care-continuity-authority.js') {
    const decl = ancestors.find(a => a.type === 'VariableDeclarator' && a.id && a.id.name === 'getCareContinuityAuthority');
    if (!decl || decl.init.type !== 'ArrowFunctionExpression') return false;
    // Every invocation and binding origin is bound by qualifiedGraphMatches;
    // one guarded invocation cannot excuse an additional unguarded invocation.
    return decl.init.params.length === 0 && decl.init.body.type === 'LogicalExpression' &&
      decl.init.body.operator === '||' && decl.init.body.left.name === 'careContinuityAuthority';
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
    return true;
  }
  return false;
}

function checkRelativeRequires(relativeRoot, source, filePath, selectedPaths, selectedV10Paths, durableAdmissionRoot, sourceOverrides = {}) {
  const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script', locations: true });
  let graphQualified;
  if (Object.hasOwn(QUALIFIED_GRAPH, relativeRoot)) {
    graphQualified = qualifiedGraphMatches(relativeRoot, source, ast, durableAdmissionRoot, sourceOverrides);
    if (!graphQualified) throw new Error(`${relativeRoot} has unproved unpinned require: selector/gateway/caller AST graph changed`);
  }

  function walk(node, ancestors = []) {
    if (!node || typeof node !== 'object') return;
    const currentAncestors = [...ancestors, node];

    const parent = ancestors.at(-1);
    if (node.type === 'Identifier' && node.name === 'require' &&
        !(parent?.type === 'CallExpression' && parent.callee === node) &&
        !(parent?.type === 'MemberExpression' && parent.object === node && !parent.computed && parent.property.name === 'resolve')) {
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
        if (!selectedPaths.has(target)) {
          const targetRel = path.relative(durableAdmissionRoot, target);
          if (!selectedV10Paths.has(target)) {
            throw new Error(`${relativeRoot} requires unpinned ${targetRel} outside v10 inventory`);
          }
          const hasInScopeGuard = isProvedByInScopeGuard(node, currentAncestors);
          const isGateway = isVerifiedGateway(relativeRoot, targetRel, node, currentAncestors, ast);
          graphQualified ??= qualifiedGraphMatches(relativeRoot, source, ast, durableAdmissionRoot, sourceOverrides);
          if (!graphQualified || (!hasInScopeGuard && !isGateway)) {
            throw new Error(`${relativeRoot} has unproved unpinned require to ${targetRel} at line ${node.loc.start.line}`);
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

function runCheckerNegativeTests(selectedPaths, selectedV10Paths, durableAdmissionRoot) {
  // 1. Same-entry mutations (Item 2b)
  // 1a. Getter mutation
  const authPath = path.join(durableAdmissionRoot, 'pilot-component-authority.js');
  const authCode = fs.readFileSync(authPath, 'utf8');
  const getterMutated = authCode.replace(
    "executeCareAppendWithTicket: (...args) => require('./pilot-care-continuity-authority').executeCareAppendWithTicket(careAuthorityProtocol, ...args),",
    "get executeCareAppendWithTicket() { return require('./pilot-care-continuity-authority').executeCareAppendWithTicket; },"
  );
  let threwGetter = false;
  try {
    checkRelativeRequires('pilot-component-authority.js', getterMutated, authPath, selectedPaths, selectedV10Paths, durableAdmissionRoot);
  } catch (err) {
    if (err.message.includes('has unproved unpinned require')) threwGetter = true;
  }
  if (!threwGetter) throw new Error('Checker failed to reject getter mutation on executeCareAppendWithTicket');

  // 1b. Unconditional inserted import
  const insertedImport = "const leaked = require('./pilot-care-continuity-authority');\n" + authCode;
  let threwInserted = false;
  try {
    checkRelativeRequires('pilot-component-authority.js', insertedImport, authPath, selectedPaths, selectedV10Paths, durableAdmissionRoot);
  } catch (err) {
    if (err.message.includes('has unproved unpinned require')) threwInserted = true;
  }
  if (!threwInserted) throw new Error('Checker failed to reject unconditional inserted import');

  // 1c. Changed forwarding
  const changedForwarding = authCode.replace(
    "executeCareAppendWithTicket: (...args) => require('./pilot-care-continuity-authority').executeCareAppendWithTicket(careAuthorityProtocol, ...args),",
    "executeCareAppendWithTicket: (...args) => { require('./pilot-care-continuity-authority'); return null; },"
  );
  let threwChanged = false;
  try {
    checkRelativeRequires('pilot-component-authority.js', changedForwarding, authPath, selectedPaths, selectedV10Paths, durableAdmissionRoot);
  } catch (err) {
    if (err.message.includes('has unproved unpinned require')) threwChanged = true;
  }
  if (!threwChanged) throw new Error('Checker failed to reject changed forwarding body');

  // 1d. Removed caller guard
  const protoPath = path.join(durableAdmissionRoot, 'pilot-care-authority-protocol.js');
  const protoCode = fs.readFileSync(protoPath, 'utf8');
  const removedCallerGuard = protoCode.replace(
    'if (binding?.careContinuityEnabled) return getCareContinuityAuthority().withBaseline(lockPath, operation, beforeAcquire, binding);',
    'return getCareContinuityAuthority().withBaseline(lockPath, operation, beforeAcquire, binding);'
  );
  let threwRemovedGuard = false;
  try {
    checkRelativeRequires('pilot-care-authority-protocol.js', removedCallerGuard, protoPath, selectedPaths, selectedV10Paths, durableAdmissionRoot);
  } catch (err) {
    if (err.message.includes('has unproved unpinned require')) threwRemovedGuard = true;
  }
  if (!threwRemovedGuard) throw new Error('Checker failed to reject removed caller guard');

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
  const callerFrom = "require('./pilot-file-cohort').getEnrolledPilotCohort(cohort)?.careContinuityEnabled === true";
  if (!callerCode.includes(callerFrom)) throw new Error('Caller mutation anchor is absent');
  let callerRefused = false;
  try {
    checkRelativeRequires('pilot-component-authority.js', authCode, authPath,
      selectedPaths, selectedV10Paths, durableAdmissionRoot,
      { [callerRelative]: callerCode.replace(callerFrom, 'true') });
  } catch (error) { callerRefused = /unproved unpinned require/.test(error.message); }
  if (!callerRefused) throw new Error('Checker admitted a gateway whose private caller guard was removed');

  // 2. Direct require non-literal arguments (Item 3)
  const dummyPath = path.join(durableAdmissionRoot, 'dummy.js');
  const nonLiteralCases = [
    ['identifier-held path', "const p = './pilot-care-continuity-contract'; require(p);", /identifier-held path/],
    ['quoted concatenation', "require('./pilot-care-' + 'continuity-contract');", /quoted concatenation/],
    ['path.join', "require(path.join('.', 'pilot-care-continuity-contract'));", /function\/path\.join call/],
    ['interpolated template', "const t = 'pilot-care-continuity-contract'; require(`target-${t}`);", /interpolated template/],
    ['unknown function result', 'require(getModulePath());', /function\/path\.join call/]
    ,['loader alias', "const load = require; load('./pilot-care-continuity-contract');", /loader alias/]
    ,['member loader', "module.require('./pilot-care-continuity-contract');", /member loader/]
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

  // 3. Condition and branch negatives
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
  runCheckerNegativeTests
};
