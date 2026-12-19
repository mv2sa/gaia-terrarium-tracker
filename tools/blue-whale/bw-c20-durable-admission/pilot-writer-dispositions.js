'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { types } = require('util');
const acorn = require('acorn');
const { computeSourceContractBindings } = require('./pilot-component-authority-contract');
const {
  REVIEWED_BASE, REVIEWED_HASHES, CANONICAL_21_CLASSES,
  NATIVE_TEST_CITATIONS, EXPECTED_REVIEWED_DIGEST_TUPLES, REVIEWED_SELECTION_FLAGS,
  STRUCTURAL_BASE, ROW_SCHEMAS, AUDIT_LIMITS
} = require('./pilot-writer-dispositions-data');
const { BABYLON_SOURCE_DESCENDANT } = require('./pilot-writer-dispositions-babylon-source-descendant');
const { MIRROR_STONE_SOURCE_DESCENDANT } = require('./pilot-writer-dispositions-mirror-stone-source-descendant');

const REPO_ROOT = path.resolve(__dirname, '../../..');
const COVERAGE = 'docs/features/blue-whale-bw-c20-writer-coverage.md';
const CONTRACT = 'tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-contract.js';
const FLAGS = new Set(['continuityEnabled', 'birthEnabled', 'reservedPublication', 'recoveryEnabled',
  'authOutboxEnabled', 'careEnabled', 'lengthEnabled', 'lengthPreferenceEnabled', 'careContinuityEnabled',
  'weightPreferenceEnabled']);
const CLAIM_FIELDS = new Set(['pattern', 'category', 'root', 'operation', 'portable', 'status',
  'cohort', 'careWorkflow', 'sourceRefs', 'evidenceRefs']);
const sha256 = text => crypto.createHash('sha256').update(text).digest('hex');
const issue = (issues, reason) => issues.push(`DISPOSITION_AUDIT_INVALID: ${reason}`);

function fixedCanonicalRepoReader(relative) {
  if (typeof relative !== 'string' || !relative || relative.includes('\0') || path.isAbsolute(relative)) {
    throw new Error('Invalid relative repository source path');
  }
  const root = fs.realpathSync(REPO_ROOT), file = path.resolve(root, relative);
  const inside = path.relative(root, file);
  if (inside.startsWith('..') || path.isAbsolute(inside) || fs.realpathSync(file) !== file) {
    throw new Error('Repository containment or symlink policy failed');
  }
  const before = fs.lstatSync(file);
  if (!before.isFile()) throw new Error('Repository source is not a regular file');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) {
      throw new Error('Repository source identity changed');
    }
    const text = fs.readFileSync(fd, 'utf8');
    const after = fs.fstatSync(fd), named = fs.lstatSync(file);
    if (after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs ||
        named.dev !== after.dev || named.ino !== after.ino || fs.realpathSync(file) !== file) {
      throw new Error('Repository source changed during reading');
    }
    return text;
  } finally { fs.closeSync(fd); }
}

function deepFreeze(value, seen = new Set()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  for (const child of Object.values(value)) deepFreeze(child, seen);
  return Object.freeze(value);
}

// Copy data, never caller references. Proxy detection precedes all reflection.
function copyData(value, label, seen = new Set(), depth = 0) {
  if (value === null || ['string', 'boolean', 'undefined'].includes(typeof value)) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (!value || typeof value !== 'object' || depth > 16) throw new Error(`Non-data value in ${label}`);
  if (types.isProxy(value)) throw new Error(`Proxy ${label} prohibited`);
  if (seen.has(value)) throw new Error(`Cyclic data in ${label}`);
  const array = Array.isArray(value), proto = Object.getPrototypeOf(value);
  if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) {
    throw new Error(`Custom prototype inheritance on ${label} prohibited`);
  }
  seen.add(value);
  const result = array ? [] : Object.create(null), keys = Reflect.ownKeys(value);
  if (keys.length > 4096) throw new Error(`Data limit exceeded in ${label}`);
  const length = array ? Object.getOwnPropertyDescriptor(value, 'length').value : 0;
  if (array && keys.length !== length + 1) throw new Error(`Sparse or extended array in ${label}`);
  for (const key of keys) {
    if (array && key === 'length') continue;
    if (typeof key !== 'string') throw new Error(`Symbol keys on ${label} prohibited`);
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw new Error(`Accessor property forbidden on ${label}: ${key}`);
    if (!descriptor.enumerable) throw new Error(`Non-enumerable ${label} property prohibited: ${key}`);
    if (array && (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= length)) throw new Error(`Invalid array key in ${label}`);
    result[key] = copyData(descriptor.value, label, seen, depth + 1);
  }
  seen.delete(value);
  return result;
}

function snapshotInput(raw, issues) {
  try {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Audit argument must be a plain object');
    if (types.isProxy(raw)) throw new Error('Proxy audit argument prohibited');
    const proto = Object.getPrototypeOf(raw);
    if (proto !== Object.prototype && proto !== null) throw new Error('Custom prototype on audit argument prohibited');
    const result = { options: Object.create(null), claims: undefined, readText: fixedCanonicalRepoReader };
    for (const key of Reflect.ownKeys(raw)) {
      if (!['options', 'claims', 'readText'].includes(key)) throw new Error('Unknown or symbol audit argument key');
      const d = Object.getOwnPropertyDescriptor(raw, key);
      if (!d || !Object.hasOwn(d, 'value') || !d.enumerable) throw new Error(`Accessor or non-enumerable argument: ${key}`);
      if (key === 'readText') {
        if (typeof d.value !== 'function') throw new Error('readText argument must be a trusted function');
        result.readText = d.value;
      } else if (d.value !== undefined) result[key] = copyData(d.value, key);
    }
    return result;
  } catch (error) { issue(issues, error.message); return null; }
}

function selectionFrom(options, issues, basis) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    issue(issues, 'Options must be a plain boolean data object'); return null;
  }
  for (const [key, value] of Object.entries(options)) {
    if (!FLAGS.has(key) || typeof value !== 'boolean') {
      issue(issues, `Unknown flag or non-boolean option: ${key}`); return null;
    }
  }
  try {
    const { REVIEWED_AUTH_SOURCE_DESCENDANT } = require('./pilot-writer-dispositions-c07-source-descendant');
    const { C09_AUTH_SOURCE_DESCENDANT } = require('./pilot-writer-dispositions-c09-source-descendant');
    const { EXPERIMENTAL_AUTH_SOURCE_DESCENDANT } = require('./pilot-writer-dispositions-experimental-source-descendant');
    const { MANIFEST_CARE_SOURCE_DESCENDANT } = require('./pilot-writer-dispositions-manifest-source-descendant');
    const { ARCADIA_CARE_SOURCE_DESCENDANT } = require('./pilot-writer-dispositions-arcadia-source-descendant');
    const { DEPENDABOT_CARE_SOURCE_DESCENDANT } = require('./pilot-writer-dispositions-dependabot-source-descendant');
    const { DEPENDABOT_WAVE2_CARE_SOURCE_DESCENDANT } = require('./pilot-writer-dispositions-dependabot-wave2-source-descendant');
    const { DEPENDABOT_WAVE3A_CARE_SOURCE_DESCENDANT } = require('./pilot-writer-dispositions-dependabot-wave3a-source-descendant');
    const { DEPENDABOT_WAVE3B_CARE_SOURCE_DESCENDANT } = require('./pilot-writer-dispositions-dependabot-wave3b-source-descendant');
    const bindings = computeSourceContractBindings(Object.freeze(options));
    const digests = Object.fromEntries(Object.entries(bindings).filter(([key]) => key.endsWith('ContractDigest')));
    const trueFlags = Object.keys(options).filter(key => options[key]).sort();
    const selectionKey = Object.keys(REVIEWED_SELECTION_FLAGS).find(key =>
      equalData([...REVIEWED_SELECTION_FLAGS[key]].sort(), trueFlags)) || null;
    const expected = selectionKey && EXPECTED_REVIEWED_DIGEST_TUPLES[selectionKey];
    const c07Descendant = selectionKey && REVIEWED_AUTH_SOURCE_DESCENDANT.affectedSelections[selectionKey];
    const c09Descendant = selectionKey && C09_AUTH_SOURCE_DESCENDANT.affectedSelections[selectionKey];
    const experimentalDescendant = selectionKey && EXPERIMENTAL_AUTH_SOURCE_DESCENDANT.affectedSelections[selectionKey];
    const matchesTuple = tuple => Boolean(tuple && tuple.contractVersion === bindings.contractVersion && equalData(tuple, {
      contractVersion: bindings.contractVersion, ...digests
    }));
    const babylonCandidate = selectionKey && [
      [BABYLON_SOURCE_DESCENDANT.reviewId, BABYLON_SOURCE_DESCENDANT.selections[selectionKey]],
      [MANIFEST_CARE_SOURCE_DESCENDANT.reviewId, MANIFEST_CARE_SOURCE_DESCENDANT.affectedSelections[selectionKey]],
      [ARCADIA_CARE_SOURCE_DESCENDANT.reviewId, ARCADIA_CARE_SOURCE_DESCENDANT.affectedSelections[selectionKey]],
      [DEPENDABOT_CARE_SOURCE_DESCENDANT.reviewId, DEPENDABOT_CARE_SOURCE_DESCENDANT.affectedSelections[selectionKey]],
      [DEPENDABOT_WAVE2_CARE_SOURCE_DESCENDANT.reviewId, DEPENDABOT_WAVE2_CARE_SOURCE_DESCENDANT.affectedSelections[selectionKey]],
      [DEPENDABOT_WAVE3A_CARE_SOURCE_DESCENDANT.reviewId, DEPENDABOT_WAVE3A_CARE_SOURCE_DESCENDANT.affectedSelections[selectionKey]],
      [DEPENDABOT_WAVE3B_CARE_SOURCE_DESCENDANT.reviewId, DEPENDABOT_WAVE3B_CARE_SOURCE_DESCENDANT.affectedSelections[selectionKey]]
    ].find(([, tuple]) => matchesTuple(tuple));
    const matchedReviewBasis = basis === 'mirror-stone'
      ? matchesTuple(MIRROR_STONE_SOURCE_DESCENDANT.selections[selectionKey])
        ? { label: 'source-only-descendant', reviewId: MIRROR_STONE_SOURCE_DESCENDANT.reviewId } : null
      : basis === 'babylon'
      ? babylonCandidate ? { label: 'source-only-descendant', reviewId: babylonCandidate[0] } : null
      : basis !== 'legacy' ? null
      : matchesTuple(expected)
      ? { label: 'retained-reviewed-baseline', reviewId: REVIEWED_BASE }
      : matchesTuple(c07Descendant)
        ? { label: 'reviewed-source-descendant', reviewId: REVIEWED_AUTH_SOURCE_DESCENDANT.reviewId }
        : matchesTuple(c09Descendant)
          ? { label: 'reviewed-source-descendant', reviewId: C09_AUTH_SOURCE_DESCENDANT.reviewId }
          : matchesTuple(experimentalDescendant)
            ? { label: 'reviewed-source-descendant', reviewId: EXPERIMENTAL_AUTH_SOURCE_DESCENDANT.reviewId }
            : null;
    const reviewed = matchedReviewBasis !== null;
    if (!reviewed) issue(issues, 'Contract selection or complete digest tuple is not the reviewed baseline or authorized source descendant');
    return { options, contractVersion: bindings.contractVersion, writerEnvelope: bindings.writerEnvelope,
      enabledCohorts: [...bindings.enabledCohorts], careWorkflows: bindings.careWorkflows ? [...bindings.careWorkflows] : null,
      contractDigests: digests, selectionKey, reviewed, matchedReviewBasis };
  } catch (error) { issue(issues, `computeSourceContractBindings failed: ${error.message}`); return null; }
}

function equalData(left, right) {
  if (left === right) return true;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  const lkeys = Object.keys(left).sort(), rkeys = Object.keys(right).sort();
  return lkeys.length === rkeys.length && lkeys.every((key, i) => key === rkeys[i] && equalData(left[key], right[key]));
}

function semantic(node) {
  if (typeof node === 'bigint') return `${node}n`;
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map(semantic);
  return Object.fromEntries(Object.keys(node).filter(key => !['start', 'end', 'loc', 'raw'].includes(key))
    .sort().map(key => [key, semantic(node[key])]));
}
const shape = node => sha256(JSON.stringify(semantic(node)));
const span = node => `${node.loc.start.line}-${node.loc.end.line}`;

function returnedMethods(factory) {
  const returns = factory.body.body.filter(node => node.type === 'ReturnStatement');
  const last = factory.body.body.at(-1);
  if (returns.length !== 1 || last !== returns[0] || last.argument?.type !== 'ObjectExpression') {
    throw new Error('Own final returned object missing or ambiguous');
  }
  const methods = new Map();
  for (const p of last.argument.properties) {
    if (p.type !== 'Property' || p.computed || p.kind !== 'init' || p.value.type !== 'Identifier' || methods.has(p.key.name)) {
      throw new Error('Computed, spread, accessor or duplicate factory return mapping');
    }
    methods.set(p.key.name, p.value.name);
  }
  return methods;
}

function declarations(body, name) {
  return body.filter(node => node.type === 'FunctionDeclaration' && node.id.name === name);
}

function helperBinding(factory, member, helperName) {
  return factory.body.body.some(statement => statement.type === 'VariableDeclaration' && statement.kind === 'const' &&
    statement.declarations.some(d => d.id.type === 'ObjectPattern' && d.init?.type === 'CallExpression' &&
      d.init.callee.type === 'Identifier' && d.init.callee.name === helperName && d.id.properties.some(p =>
        p.type === 'Property' && !p.computed && p.key.name === member && p.value.name === member)));
}

// Finite reviewed AST shape certification: no global name search or flow inference.
function structuralSource(file, source, record, issues) {
  const result = { valid: false, methods: Object.create(null) };
  try {
    const ast = acorn.parse(source.text, { ecmaVersion: 'latest', locations: true });
    const exports = ast.body.filter(node => node.type === 'ExpressionStatement' && node.expression.type === 'AssignmentExpression' &&
      node.expression.left.type === 'MemberExpression' && node.expression.left.object.name === 'module' &&
      (node.expression.left.property.name === 'exports' || node.expression.left.property.value === 'exports'));
    if (exports.length !== 1 || exports[0].expression.left.computed || exports[0].expression.operator !== '=') {
      throw new Error('Expected exactly one non-computed module.exports assignment');
    }
    const exported = exports[0].expression.right;
    if (exported.type !== 'ObjectExpression' || exported.properties.some(p => p.type !== 'Property' || p.computed || p.kind !== 'init')) {
      throw new Error('Spread or computed module.exports mapping');
    }
    const matches = exported.properties.filter(p => p.key.name === record.factory && p.value.name === record.factory);
    const factories = declarations(ast.body, record.factory);
    if (matches.length !== 1 || factories.length !== 1) throw new Error(`Factory export ${record.factory} missing or ambiguous`);
    const factory = factories[0], methods = returnedMethods(factory), before = issues.length;
    if (shape(exported) !== record.exportShape || shape(factory) !== record.factoryShape) {
      issue(issues, `Factory lexical/return shape changed in ${file}`);
    }
    for (const [member, expected] of Object.entries(record.methods)) {
      const implementation = expected.implementation || member;
      try {
        if (methods.get(member) !== implementation) throw new Error(`Return mapping mismatch for ${member}`);
        let owner = factory;
        if (expected.owner !== record.factory) {
          const helpers = declarations(ast.body, expected.owner);
          if (helpers.length !== 1 || !helperBinding(factory, member, expected.owner)) throw new Error('Helper destructuring origin missing');
          owner = helpers[0];
          if (shape(owner) !== record.helperShape || returnedMethods(owner).get(member) !== implementation) {
            throw new Error('Helper factory shape or returned origin changed');
          }
        }
        const functions = declarations(owner.body.body, implementation);
        if (functions.length !== 1) throw new Error(`Implementation function ${implementation} missing in direct scope`);
        const fn = functions[0];
        if (shape(fn) !== expected.shape) throw new Error(`Writer shape/anchor changed in ${implementation}`);
        result.methods[member] = { level: 'reviewed-method-shape', file, export: record.factory,
          factory: record.factory, owner: expected.owner, member, implementation, lineRange: span(fn), selectorDigest: expected.shape };
      } catch (error) { issue(issues, `Origin/anchor ${file}#${member}: ${error.message}`); }
    }
    result.valid = issues.length === before;
  } catch (error) { issue(issues, `Structural origin ${file}: ${error.message}`); }
  return result;
}

function sourceBasis(issues) {
  try {
    const observed = Object.fromEntries(Object.keys(REVIEWED_HASHES).map(file => [file, sha256(fixedCanonicalRepoReader(file))]));
    if (equalData(observed, REVIEWED_HASHES)) return 'legacy';
    if (equalData(observed, BABYLON_SOURCE_DESCENDANT.sourcePins)) return 'babylon';
    for (const file of ['lib/registry-occupied-creation.js', 'lib/upload-file-identity.js']) {
      observed[file] = sha256(fixedCanonicalRepoReader(file));
    }
    if (equalData(observed, MIRROR_STONE_SOURCE_DESCENDANT.sourcePins)) return 'mirror-stone';
  } catch (error) { issue(issues, `Canonical source pins unreadable: ${error.message}`); return null; }
  issue(issues, 'Canonical source pin manifest is not an authorized complete basis');
  return null;
}

function readSources(readText, issues, expectedPins) {
  const records = Object.create(null);
  for (const [file, expected] of Object.entries(expectedPins)) {
    try {
      const text = readText(file);
      if (typeof text !== 'string') throw new Error('Source reader did not return text');
      const hash = sha256(text), pinned = hash === expected;
      records[file] = { text, hash, pinned };
      if (!pinned) issue(issues, `Source hash mismatch for ${file}`);
    } catch (error) { issue(issues, `Cannot read source file ${file}: ${error.message}`); }
  }
  return records;
}

function tableRows(markdown, issues) {
  const section = markdown.split(/^## /m).find(text => text.startsWith('3. Non-Authority Application Roots'));
  if (!section) { issue(issues, 'Section 3 table missing'); return []; }
  const rows = section.split('\n').filter(line => /^\|\s*`[NR]\//.test(line)).map(line => {
    const cells = line.split('|'), pattern = cells[1].replace(/`/g, '').trim();
    const categoryRoot = cells[2].replace(/`/g, '').trim(), match = categoryRoot.match(/^(.*?)\s*\(([NR])\)$/);
    return { pattern, category: match?.[1], root: match?.[2] };
  });
  if (rows.length !== 21 || new Set(rows.map(row => row.pattern)).size !== 21) issue(issues, 'Section 3 class count or duplicate mismatch');
  for (const expected of CANONICAL_21_CLASSES) {
    const actual = rows.find(row => row.pattern === expected.pattern);
    if (!actual) issue(issues, `Missing canonical class in live table: ${expected.pattern}`);
    else if (!equalData(actual, expected)) issue(issues, `Category/root mismatch in live table: ${expected.pattern}`);
  }
  for (const row of rows) if (!CANONICAL_21_CLASSES.some(c => c.pattern === row.pattern)) issue(issues, `Unknown live class: ${row.pattern}`);
  return rows;
}

function caseCandidates(ast) {
  const cases = [];
  function visitStatements(statements, describePath) {
    for (const statement of statements) {
      const call = statement.type === 'ExpressionStatement' && statement.expression;
      if (call?.type !== 'CallExpression') continue;
      if (call.callee.type === 'Identifier' && call.callee.name === 'describe' && call.arguments[0]?.type === 'Literal' &&
          ['ArrowFunctionExpression', 'FunctionExpression'].includes(call.arguments[1]?.type)) {
        visitStatements(call.arguments[1].body.body || [], [...describePath, call.arguments[0].value]);
      } else if (['test', 'it'].includes(call.callee.name) ||
          call.callee.type === 'MemberExpression' && ['test', 'it'].includes(call.callee.object?.name)) {
        cases.push({ node: call, describePath, direct: call.callee.type === 'Identifier' });
      }
    }
  }
  visitStatements(ast.body, []);
  return cases;
}

function verifyCitation(citation, sources, issues) {
  const source = sources[citation.file];
  if (!source) return null;
  try {
    const ast = acorn.parse(source.text, { ecmaVersion: 'latest', locations: true });
    const matches = caseCandidates(ast).filter(c => c.node.arguments[0]?.value === citation.testName && equalData(c.describePath, citation.describePath));
    if (matches.length !== 1) throw new Error('Cited test case missing, duplicate or under a different describe path');
    const match = matches[0], callback = match.node.arguments[1];
    if (!match.direct || !['FunctionExpression', 'ArrowFunctionExpression'].includes(callback?.type)) throw new Error('Cited case is skipped, focused, todo or has no function callback');
    if (span(match.node) !== citation.lineRange) throw new Error('Cited test case line range changed');
    if (shape(callback) !== citation.bodyShape) throw new Error('Cited test case callback selector changed');
    return source.pinned ? { file: citation.file, testName: citation.testName, describePath: [...citation.describePath],
      lineRange: citation.lineRange, sha256: source.hash, selections: [...citation.selections] } : null;
  } catch (error) { issue(issues, `Citation ${citation.file}: ${error.message}`); return null; }
}

function sourceReference(file, operation, sources, structures) {
  const source = sources[file], method = structures[file]?.methods[operation];
  return { ...(method || { level: 'file-pin', file }), sha256: source?.hash || null,
    pinMatches: Boolean(source?.pinned), structuralMatches: method ? structures[file].valid : null };
}

function buildRows(selection, sources, structures, citations, basis) {
  const contractCurrent = selection?.reviewed && sources[CONTRACT]?.pinned;
  return ROW_SCHEMAS.map(schema => ({ pattern: schema.pattern, category: schema.category, root: schema.root,
    facets: schema.facets.map(facet => {
      const files = [...facet.sourceRefs];
      if (basis === 'mirror-stone') {
        if (facet.operation === 'registry_publication') files.push('lib/registry-occupied-creation.js');
        if (facet.operation === 'moveUploadWithoutOverwrite') files.push('lib/upload-file-identity.js');
        if (facet.operation === 'saveConfig') files.push('lib/occupancy-persistence.js');
      }
      const sourceRefs = files.map(file => sourceReference(file, facet.operation, sources, structures));
      let status = facet.status || 'functional-only', evidenceRefs = [];
      const selected = Boolean(!facet.cohort || selection?.enabledCohorts.includes(facet.cohort));
      const workflow = !facet.careWorkflow || selection?.careWorkflows?.includes(facet.careWorkflow);
      const citationKey = facet.citation || facet.careWorkflow || facet.cohort;
      let citation = citations[citationKey];
      // The exact joint v10 case covers its care actors, not unrelated base writers.
      if (selection?.selectionKey === 'v10' && facet.careWorkflow) citation = citations.continuity_merge_v10;
      const exactEvidence = citation?.selections.includes(selection?.selectionKey);
      const sourceCurrent = sourceRefs.every(ref => ref.pinMatches && ref.structuralMatches !== false);
      if (facet.nativeCandidate && contractCurrent && selected && workflow && exactEvidence && sourceCurrent) {
        status = 'native-fixture-reference'; evidenceRefs = [citation];
      }
      const limits = basis === 'mirror-stone' && facet.operation === 'saveConfig'
        ? ['durable atomic replacement; no signed native fixture cohort'] : [...facet.limits];
      if (facet.nativeCandidate && status !== 'native-fixture-reference') limits.push(selected && workflow
        ? 'No current exact-case reference for this selection; this is not an undelivered-feature claim'
        : 'Capability is disabled for this option selection, not queued as missing support');
      return { operation: facet.operation, portable: facet.portable, status, sourceRefs, evidenceRefs, limits,
        ...(facet.cohort ? { cohort: facet.cohort, selected } : {}), ...(facet.careWorkflow ? { careWorkflow: facet.careWorkflow } : {}) };
    }) }));
}

function boundaryQueue(rows) {
  return rows.flatMap(row => row.facets.filter(f => !['native-fixture-reference', 'protected', 'retired-in-selected-review'].includes(f.status) &&
    !(f.cohort && !f.selected) && !ROW_SCHEMAS.find(r => r.pattern === row.pattern)?.facets.find(s => s.operation === f.operation)?.nativeCandidate &&
    ROW_SCHEMAS.find(r => r.pattern === row.pattern)?.facets.find(s => s.operation === f.operation)?.queue !== false)
    .map(f => ({ pattern: row.pattern, operation: f.operation, status: f.status, reason: f.limits[0] })));
}

function checkClaims(claims, rows, issues, queue) {
  const unknownClaims = [];
  if (claims === undefined) return unknownClaims;
  const list = claims && typeof claims === 'object' ? (Array.isArray(claims) ? claims : Object.values(claims)) : [claims];
  for (const [index, claim] of list.entries()) {
    const reject = reason => {
      issue(issues, `Claim ${index}: ${reason}`);
      const record = { index, pattern: typeof claim?.pattern === 'string' ? claim.pattern : null, status: 'unknown-refused', reason };
      unknownClaims.push(record); queue.push({ ...record });
    };
    if (!claim || typeof claim !== 'object' || Array.isArray(claim)) { reject('Malformed claim record'); continue; }
    if (Object.keys(claim).some(key => !CLAIM_FIELDS.has(key))) { reject('Unknown claim field'); continue; }
    if (typeof claim.pattern !== 'string') { reject('Pattern must be a string'); continue; }
    const row = rows.find(r => r.pattern === claim.pattern);
    if (!row) { reject('Unknown class claimed'); continue; }
    let failed = false;
    for (const key of ['pattern', 'category', 'root']) {
      if (Object.hasOwn(claim, key) && !equalData(claim[key], row[key])) { reject(`${key} mismatch`); failed = true; }
    }
    const asserted = Object.keys(claim).filter(key => !['pattern', 'category', 'root'].includes(key));
    if (!asserted.length || failed) continue;
    const facet = Object.hasOwn(claim, 'operation') ? row.facets.find(f => f.operation === claim.operation) :
      row.facets.length === 1 ? row.facets[0] : null;
    if (!facet) { reject('Unknown or ambiguous operation'); continue; }
    for (const key of asserted) if (!equalData(claim[key], facet[key])) reject(`${key} mismatch`);
  }
  return unknownClaims;
}

function emptyReport(issues) {
  const unknownClaims = issues.some(message => message.includes('claim'))
    ? [{ pattern: null, status: 'unknown-refused', reason: 'Unsafe claim data refused before inspection' }] : [];
  return deepFreeze({ valid: false, evidenceLevel: 'static-source-audit', source: { reviewedBase: REVIEWED_BASE, hashes: {} },
    selection: null, rows: [], issues, queue: [...unknownClaims], unknownClaims, limits: [...AUDIT_LIMITS] });
}

function auditWriterDispositions(rawInput = {}) {
  const issues = [], input = snapshotInput(rawInput, issues);
  if (!input) return emptyReport(issues);
  const { options, claims, readText } = input;
  const basis = sourceBasis(issues);
  const selection = selectionFrom(options, issues, basis);
  const pins = basis === 'mirror-stone' ? MIRROR_STONE_SOURCE_DESCENDANT.sourcePins
    : basis === 'babylon' ? BABYLON_SOURCE_DESCENDANT.sourcePins : REVIEWED_HASHES;
  const sources = readSources(readText, issues, pins);
  try { tableRows(readText(COVERAGE), issues); } catch (error) { issue(issues, `Live table unreadable: ${error.message}`); }
  const structures = Object.create(null);
  for (const [file, record] of Object.entries(STRUCTURAL_BASE)) {
    if (sources[file]) structures[file] = structuralSource(file, sources[file], record, issues);
  }
  const citations = Object.fromEntries(Object.entries(NATIVE_TEST_CITATIONS).map(([key, citation]) =>
    [key, verifyCitation(citation, sources, issues)]));
  const rows = buildRows(selection, sources, structures, citations, basis), queue = boundaryQueue(rows);
  const unknownClaims = checkClaims(claims, rows, issues, queue);
  return deepFreeze({ valid: issues.length === 0, evidenceLevel: 'static-source-audit',
    source: { reviewedBase: REVIEWED_BASE, reader: readText === fixedCanonicalRepoReader ? 'canonical' : 'injected',
      hashes: Object.fromEntries(Object.entries(sources).map(([file, source]) => [file, source.hash])) },
    selection, rows, issues, queue, unknownClaims, limits: [...AUDIT_LIMITS] });
}

module.exports = { auditWriterDispositions };
