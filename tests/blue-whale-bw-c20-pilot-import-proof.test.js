'use strict';

const fs = require('fs');
const path = require('path');
const acorn = require('acorn');
const {
  checkRelativeRequires,
  checkRelativeRequiresForProof,
  proofPredicates,
  semanticDigest,
  QUALIFIED_GRAPH,
  PROOF_SITES,
  CALL_SITES
} = require('./helpers/bw-c20-pilot-import-inventory');

const durableAdmissionRoot = path.resolve(__dirname, '../tools/blue-whale/bw-c20-durable-admission');
const { sourceContractInventory } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-contract');

function getInventories() {
  const selected = sourceContractInventory({ careEnabled: true, lengthEnabled: true, lengthPreferenceEnabled: true });
  const selectedPaths = new Set(Object.values(selected).flat().map(rel => path.resolve(durableAdmissionRoot, rel)));
  const selectedV10 = sourceContractInventory({ careEnabled: true, lengthEnabled: true, lengthPreferenceEnabled: true, continuityEnabled: true, careContinuityEnabled: true });
  const selectedV10Paths = new Set(Object.values(selectedV10).flat().map(rel => path.resolve(durableAdmissionRoot, rel)));
  return { selectedPaths, selectedV10Paths };
}

describe('Pilot import proof: direct predicates and mutant origin/callsite validation', () => {
  const { selectedPaths, selectedV10Paths } = getInventories();

  function checkProof(rel, src, opts = {}) {
    const mutatedDigest = semanticDigest(src);
    const qualifiedGraph = { ...QUALIFIED_GRAPH, [rel]: mutatedDigest };
    return checkRelativeRequiresForProof(
      rel, src, path.join(durableAdmissionRoot, rel),
      selectedPaths, selectedV10Paths, durableAdmissionRoot,
      { qualifiedGraph, ...opts }
    );
  }

  function findNode(source, predicate) {
    let found;
    const walk = node => {
      if (!node?.type) return;
      if (!found && predicate(node)) found = node;
      for (const value of Object.values(node)) {
        if (Array.isArray(value)) value.forEach(walk);
        else if (value?.type) walk(value);
      }
    };
    walk(acorn.parse(source, { ecmaVersion: 'latest' }));
    expect(found).toBeDefined();
    return found;
  }

  function rejectValidGraph(rel, mutated, expected, sourceOverrides = {}) {
    const qualifiedGraph = { ...QUALIFIED_GRAPH, [rel]: semanticDigest(mutated) };
    for (const [file, text] of Object.entries(sourceOverrides)) {
      if (Object.hasOwn(QUALIFIED_GRAPH, file)) qualifiedGraph[file] = semanticDigest(text);
    }
    let error;
    try { checkProof(rel, mutated, { qualifiedGraph, sourceOverrides }); }
    catch (caught) { error = caught; }
    expect(error).toBeDefined();
    expect(error.message).toMatch(expected);
    expect(error.message).not.toMatch(/AST graph changed/i);
  }

  test.each(['extra-call', 'forged-test', 'shadow-combined'])('review2 seam mutant %s refuses with graph valid', variant => {
    const rel = 'pilot-component-authority.js';
    const original = fs.readFileSync(path.join(durableAdmissionRoot, rel), 'utf8');
    const caller = 'pilot-file-care-execution-seam.js';
    const source = fs.readFileSync(path.join(durableAdmissionRoot, caller), 'utf8');
    const ret = findNode(source, n => n.type === 'ReturnStatement' && n.argument?.type === 'AwaitExpression' &&
      n.argument.argument?.type === 'ConditionalExpression');
    let mutated;
    if (variant === 'extra-call') {
      mutated = source.slice(0, ret.start) + 'await authority.executeCareAppendWithTicket(cohort, request, ticket);\n' + source.slice(ret.start);
    } else if (variant === 'forged-test') {
      const test = ret.argument.argument.test;
      mutated = source.slice(0, test.start) + 'request.careContinuityEnabled === true' + source.slice(test.end);
    } else {
      mutated = source.slice(0, ret.start) + '{ const combined = true;\n' + source.slice(ret.start, ret.end) + '\n}' + source.slice(ret.end);
    }
    rejectValidGraph(rel, original, /call-site proof failed/i, { [caller]: mutated });
  });

  test.each(['forged-baseline-root', 'alternate-id-branch', 'unconditional-cold'])('review2 getter mutant %s refuses with graph valid', variant => {
    const rel = 'pilot-care-authority-protocol.js';
    const source = fs.readFileSync(path.join(durableAdmissionRoot, rel), 'utf8');
    let mutated;
    if (variant === 'forged-baseline-root') {
      mutated = source.replace('if (binding?.careContinuityEnabled)', 'if (request?.careContinuityEnabled)');
    } else if (variant === 'alternate-id-branch') {
      mutated = source.replace('if (binding.careContinuityEnabled) getCareContinuityAuthority()',
        'if (binding.careContinuityEnabled) {} else getCareContinuityAuthority()');
    } else {
      const fn = findNode(source, n => n.type === 'FunctionDeclaration' && n.id.name === 'assertColdPendingClear');
      const body = source.slice(fn.start, fn.end);
      const branch = findNode(body, n => n.type === 'IfStatement' && n.consequent.type === 'ExpressionStatement' &&
        n.consequent.expression.callee?.object?.callee?.name === 'getCareContinuityAuthority');
      mutated = source.slice(0, fn.start + branch.test.start) + 'true' + source.slice(fn.start + branch.test.end);
    }
    expect(mutated).not.toBe(source);
    rejectValidGraph(rel, mutated, /call-site proof failed/i);
  });

  test('review2 worker proof resolves the p2 declaration, not another same-name declaration', () => {
    const rel = 'pilot-component-bootstrap-worker-comparison.js';
    const source = fs.readFileSync(path.join(durableAdmissionRoot, rel), 'utf8');
    const caller = 'pilot-component-bootstrap-worker.js';
    const original = fs.readFileSync(path.join(durableAdmissionRoot, caller), 'utf8');
    const init = findNode(original, n => n.type === 'VariableDeclarator' && n.id.name === 'careContinuityEnabled' &&
      n.init?.arguments?.[1]?.value === 'p2').init;
    const mutated = original.slice(0, init.start) + 'config.careContinuityEnabled === true' + original.slice(init.end);
    rejectValidGraph(rel, source, /call-site proof failed/i, { [caller]: mutated });
  });

  test('review2 B2 cannot borrow another object while the values declaration survives', () => {
    const rel = 'pilot-component-authority-contract.js';
    const source = fs.readFileSync(path.join(durableAdmissionRoot, rel), 'utf8');
    const mutated = source.replace('if (values.careContinuityEnabled === true)',
      'const binding = options; if (binding.careContinuityEnabled === true)');
    expect(mutated).not.toBe(source);
    rejectValidGraph(rel, mutated, /branch guard proof failed/i);
  });

  test.each(['catch-shadow', 'property-write', 'property-delete', 'class-shadow'])('review2 origin mutant %s refuses with graph valid', variant => {
    const rel = 'pilot-component-authority.js';
    const source = fs.readFileSync(path.join(durableAdmissionRoot, rel), 'utf8');
    const anchor = 'const enrolledPriv = assertEnrollmentCap(enrollment);';
    const classifier = "enrolledPriv.payload.contractVersion === 10 && require('./pilot-care-continuity-contract').isCareContinuityEnrollment(enrolledPriv.payload);";
    const payload = variant === 'catch-shadow' ? `try {} catch (enrolledPriv) { ${classifier} }` :
      variant === 'property-write' ? 'enrolledPriv.payload = request.payload;' :
      variant === 'property-delete' ? 'delete enrolledPriv.payload;' : `{ class enrolledPriv {} ${classifier} }`;
    expect(source).toContain(anchor);
    rejectValidGraph(rel, source.replace(anchor, `${anchor}\n${payload}`), /origin proof failed/i);
  });

  test('review2 own-options parameter reassignment refuses independently of the selector origin', () => {
    const rel = 'pilot-file-cohort.js';
    const source = fs.readFileSync(path.join(durableAdmissionRoot, rel), 'utf8');
    const mutated = source.replace('const careContinuityEnabled =', 'options = request;\nconst careContinuityEnabled =');
    expect(mutated).not.toBe(source);
    rejectValidGraph(rel, mutated, /origin proof failed/i);
  });

  test.each(['esm-computed', 'unparseable'])('review2 caller scan fails closed on %s virtual candidate', variant => {
    const rel = 'pilot-component-authority.js';
    const source = fs.readFileSync(path.join(durableAdmissionRoot, rel), 'utf8');
    const text = variant === 'esm-computed' ?
      "import x from 'virtual-only'; x['executeCareAppendWithTicket'](cohort, request, ticket);" :
      'const broken = ; x.executeCareAppendWithTicket(cohort, request, ticket);';
    rejectValidGraph(rel, source, /call-site proof failed/i, { 'tests/virtual-diligence.vitest.js': text });
  });

  test('assert helper exports exist cleanly', () => {
    expect(typeof checkRelativeRequires).toBe('function');
    expect(typeof checkRelativeRequiresForProof).toBe('function');
    expect(typeof semanticDigest).toBe('function');
    expect(typeof proofPredicates).toBe('object');
    expect(typeof QUALIFIED_GRAPH).toBe('object');
    expect(Array.isArray(PROOF_SITES)).toBe(true);
    expect(typeof CALL_SITES).toBe('object');
    expect(proofPredicates).not.toHaveProperty('isVerifiedGuard');
  });

  describe('Direct predicate discrimination', () => {
    test('positive controls: genuine version and selector guard AST shapes are accepted', () => {
      const verNode = acorn.parse('if (enrolledPriv.payload.contractVersion === 10) {}', { ecmaVersion: 'latest' }).body[0].test;
      const verInverted = acorn.parse('if (10 === payload.contractVersion) {}', { ecmaVersion: 'latest' }).body[0].test;
      expect(proofPredicates.isAuthenticatedVersionGuard(verNode)).toBe(true);
      expect(proofPredicates.isAuthenticatedVersionGuard(verInverted)).toBe(true);

      const selValues = acorn.parse('if (values.careContinuityEnabled === true) {}', { ecmaVersion: 'latest' }).body[0].test;
      const selBinding = acorn.parse('if (binding?.careContinuityEnabled) {}', { ecmaVersion: 'latest' }).body[0].test;
      const selCombined = acorn.parse('if (combined === true) {}', { ecmaVersion: 'latest' }).body[0].test;
      expect(proofPredicates.isPrivateCohortOrSelectorGuard(selValues)).toBe(true);
      expect(proofPredicates.isPrivateCohortOrSelectorGuard(selBinding)).toBe(false);
      expect(proofPredicates.isPrivateCohortOrSelectorGuard(selCombined)).toBe(false);
      const inverted = acorn.parse('if (true === values.careContinuityEnabled) {}', { ecmaVersion: 'latest' }).body[0].test;
      expect(proofPredicates.isPrivateCohortOrSelectorGuard(inverted, 'values')).toBe(true);
    });

    test('negative controls: forged request selector and local variable predicates are rejected', () => {
      const forgedRequest = acorn.parse('if (request.careContinuityEnabled === true) {}', { ecmaVersion: 'latest' }).body[0].test;
      const forgedLocal = acorn.parse('const careContinuityEnabled = true; if (careContinuityEnabled) {}', { ecmaVersion: 'latest' }).body[1].test;
      expect(proofPredicates.isPrivateCohortOrSelectorGuard(forgedRequest)).toBe(false);
      expect(proofPredicates.isPrivateCohortOrSelectorGuard(forgedLocal)).toBe(false);
    });

    test('negative controls: non-strict, computed, and loose version guards are rejected', () => {
      const computed = acorn.parse('if (payload[contractVersion] === 10) {}', { ecmaVersion: 'latest' }).body[0].test;
      const loose = acorn.parse('if (payload.contractVersion == 10) {}', { ecmaVersion: 'latest' }).body[0].test;
      const stringVer = acorn.parse("if (payload.contractVersion === '10') {}", { ecmaVersion: 'latest' }).body[0].test;
      const notEqual = acorn.parse('if (payload.contractVersion !== 10) {}', { ecmaVersion: 'latest' }).body[0].test;

      expect(proofPredicates.isAuthenticatedVersionGuard(computed)).toBe(false);
      expect(proofPredicates.isAuthenticatedVersionGuard(loose)).toBe(false);
      expect(proofPredicates.isAuthenticatedVersionGuard(stringVer)).toBe(false);
      expect(proofPredicates.isAuthenticatedVersionGuard(notEqual)).toBe(false);
    });
  });

  describe('Mutants with graph-valid injection fail on specific origin/branch/callsite controls', () => {
    test('M1 counterexample: forged if guard (request.contractVersion === 10) fails branch guard proof', () => {
      const rel = 'pilot-component-authority.js';
      const orig = fs.readFileSync(path.join(durableAdmissionRoot, rel), 'utf8');
      const from = '  const enrolledPriv = assertEnrollmentCap(enrollment);';
      const to = "  const enrolledPriv = assertEnrollmentCap(enrollment);\n  if (request.contractVersion === 10) require('./pilot-care-continuity-contract').isCareContinuityEnrollment(enrolledPriv.payload);";
      expect(orig).toContain(from);
      const mutated = orig.replace(from, to);

      expect(() => {
        checkProof(rel, mutated);
      }).toThrow(/branch guard proof failed.*version guard object does not match classifier argument/i);
    });

    test('M1: classifier argument mismatch (guard on payload, argument without payload) fails branch guard proof', () => {
      const rel = 'pilot-component-authority.js';
      const orig = fs.readFileSync(path.join(durableAdmissionRoot, rel), 'utf8');
      const from = "require('./pilot-care-continuity-contract').isCareContinuityEnrollment(enrolledPriv.payload)";
      const to = "require('./pilot-care-continuity-contract').isCareContinuityEnrollment(enrolledPriv)";
      expect(orig).toContain(from);
      const mutated = orig.replace(from, to);

      expect(() => {
        checkProof(rel, mutated);
      }).toThrow(/branch guard proof failed.*version guard object does not match classifier argument/i);
    });

    test('M2 counterexample: nested shadow origin before real declaration fails origin proof', () => {
      const rel = 'pilot-component-authority.js';
      const orig = fs.readFileSync(path.join(durableAdmissionRoot, rel), 'utf8');
      const from = '  const enrolledPriv = assertEnrollmentCap(enrollment);';
      const to = "  { const enrolledPriv = request; enrolledPriv.payload.contractVersion === 10 && require('./pilot-care-continuity-contract').isCareContinuityEnrollment(enrolledPriv.payload); }\n  const enrolledPriv = assertEnrollmentCap(enrollment);";
      expect(orig).toContain(from);
      const mutated = orig.replace(from, to);

      expect(() => {
        checkProof(rel, mutated);
      }).toThrow(/origin proof failed.*shadowing or multiple declarations/i);
    });

    test('M2: parameter reassignment inside assertSourceContractBindings fails origin proof', () => {
      const rel = 'pilot-component-authority-contract.js';
      const orig = fs.readFileSync(path.join(durableAdmissionRoot, rel), 'utf8');
      const from = 'function assertSourceContractBindings(enrollment, testIo = null) {';
      const to = 'function assertSourceContractBindings(enrollment, testIo = null) {\n  enrollment = request;';
      expect(orig).toContain(from);
      const mutated = orig.replace(from, to);

      expect(() => {
        checkProof(rel, mutated);
      }).toThrow(/origin proof failed.*variable enrollment is reassigned or mutated/i);
    });

    test('M2: worker boolean parameter reassignment inside assertFreshPhase2Base fails origin proof', () => {
      const rel = 'pilot-component-bootstrap-worker-comparison.js';
      const orig = fs.readFileSync(path.join(durableAdmissionRoot, rel), 'utf8');
      const from = 'function assertFreshPhase2Base(bootstrap, config, careContinuityEnabled = false) {';
      const to = 'function assertFreshPhase2Base(bootstrap, config, careContinuityEnabled = false) {\n  careContinuityEnabled = true;';
      expect(orig).toContain(from);
      const mutated = orig.replace(from, to);

      expect(() => {
        checkProof(rel, mutated);
      }).toThrow(/origin proof failed.*variable careContinuityEnabled is reassigned or mutated/i);
    });

    test('M2: declaration kind mutated from const to let fails origin proof', () => {
      const rel = 'pilot-file-cohort.js';
      const orig = fs.readFileSync(path.join(durableAdmissionRoot, rel), 'utf8');
      const from = "const careContinuityEnabled = require('./pilot-component-authority-contract').readCareContinuityFlag(options);";
      const to = "let careContinuityEnabled = require('./pilot-component-authority-contract').readCareContinuityFlag(options);";
      expect(orig).toContain(from);
      const mutated = orig.replace(from, to);

      expect(() => {
        checkProof(rel, mutated);
      }).toThrow(/origin proof failed.*must be const, found let/i);
    });

    test('M2: replaced const initializer (signedEnrollment = request) fails origin proof', () => {
      const rel = 'pilot-component-authority.js';
      const orig = fs.readFileSync(path.join(durableAdmissionRoot, rel), 'utf8');
      const from = 'const signedEnrollment = signedEnrollmentEnvelope.payload;';
      const to = 'const signedEnrollment = request;';
      expect(orig).toContain(from);
      const mutated = orig.replace(from, to);

      expect(() => {
        checkProof(rel, mutated);
      }).toThrow(/origin proof failed.*initializer.*does not match pinned origin/i);
    });

    test('R-A mutant: mismatched member (assertCareContinuityEnrollment) fails branch guard proof', () => {
      const rel = 'pilot-component-authority.js';
      const orig = fs.readFileSync(path.join(durableAdmissionRoot, rel), 'utf8');
      const from = "require('./pilot-care-continuity-contract').isCareContinuityEnrollment";
      const to = "require('./pilot-care-continuity-contract').assertCareContinuityEnrollment";
      expect(orig).toContain(from);
      const mutated = orig.replace(from, to);

      expect(() => {
        checkProof(rel, mutated);
      }).toThrow(/branch guard proof failed.*member mismatch/i);
    });

    test('R-B mutant: reading careContinuityEnabled directly from options fails origin proof', () => {
      const rel = 'pilot-file-cohort.js';
      const orig = fs.readFileSync(path.join(durableAdmissionRoot, rel), 'utf8');
      const from = "const careContinuityEnabled = require('./pilot-component-authority-contract').readCareContinuityFlag(options);";
      const to = 'const careContinuityEnabled = options.careContinuityEnabled;';
      expect(orig).toContain(from);
      const mutated = orig.replace(from, to);

      expect(() => {
        checkProof(rel, mutated);
      }).toThrow(/origin proof failed/i);
    });

    test('R-B mutant: passing secondary parameter instead of first parameter options fails origin proof', () => {
      const rel = 'pilot-file-cohort.js';
      const orig = fs.readFileSync(path.join(durableAdmissionRoot, rel), 'utf8');
      const from = "const careContinuityEnabled = require('./pilot-component-authority-contract').readCareContinuityFlag(options);";
      const to = "const careContinuityEnabled = require('./pilot-component-authority-contract').readCareContinuityFlag(secondArg);";
      expect(orig).toContain(from);
      const mutated = orig.replace(from, to);

      expect(() => {
        checkProof(rel, mutated);
      }).toThrow(/origin proof failed/i);
    });

    test('R-B2 mutant: values init replaced with options fails origin proof', () => {
      const rel = 'pilot-component-authority-contract.js';
      const orig = fs.readFileSync(path.join(durableAdmissionRoot, rel), 'utf8');
      const from = 'const values = Object.create(null);';
      const to = 'const values = options;';
      expect(orig).toContain(from);
      const mutated = orig.replace(from, to);

      expect(() => {
        checkProof(rel, mutated);
      }).toThrow(/origin proof failed/i);
    });

    test('R-D mutant: worker default changed from false to true fails origin proof', () => {
      const rel = 'pilot-component-bootstrap-worker-comparison.js';
      const orig = fs.readFileSync(path.join(durableAdmissionRoot, rel), 'utf8');
      const from = 'careContinuityEnabled = false';
      const to = 'careContinuityEnabled = true';
      expect(orig).toContain(from);
      const mutated = orig.replace(from, to);

      expect(() => {
        checkProof(rel, mutated);
      }).toThrow(/origin proof failed/i);
    });

    test('M3 counterexample: getter guard removed in withBaselineMutationCadence fails call-site proof', () => {
      const rel = 'pilot-care-authority-protocol.js';
      const orig = fs.readFileSync(path.join(durableAdmissionRoot, rel), 'utf8');
      const from = 'if (binding?.careContinuityEnabled) return getCareContinuityAuthority().withBaseline(lockPath, operation, beforeAcquire, binding);';
      const to = 'return getCareContinuityAuthority().withBaseline(lockPath, operation, beforeAcquire, binding);';
      expect(orig).toContain(from);
      const mutated = orig.replace(from, to);

      expect(() => {
        checkProof(rel, mutated);
      }).toThrow(/call-site proof failed.*withBaselineMutationCadence guard missing/i);
    });

    test('M3 counterexample: seam unconditional gateway return fails call-site proof', () => {
      const authRel = 'pilot-component-authority.js';
      const authSrc = fs.readFileSync(path.join(durableAdmissionRoot, authRel), 'utf8');
      const seamRel = 'pilot-file-care-execution-seam.js';
      const seamSrc = fs.readFileSync(path.join(durableAdmissionRoot, seamRel), 'utf8');
      const from = 'return await (combined\n        ? authority.executeCareAppendWithTicket(cohort, request, ticket)\n        : authority.executeCareAppend(cohort, request));';
      const to = 'return await authority.executeCareAppendWithTicket(cohort, request, ticket);';
      expect(seamSrc).toContain(from);
      const mutatedSeam = seamSrc.replace(from, to);
      const mutatedSeamDigest = semanticDigest(mutatedSeam);

      expect(() => {
        checkProof(authRel, authSrc, {
          qualifiedGraph: { ...QUALIFIED_GRAPH, [seamRel]: mutatedSeamDigest },
          sourceOverrides: { [seamRel]: mutatedSeam }
        });
      }).toThrow(/call-site proof failed.*seam caller guard missing or altered/i);
    });

    test('M3 counterexample: worker forged third argument (true literal) fails call-site proof', () => {
      const workerCompRel = 'pilot-component-bootstrap-worker-comparison.js';
      const workerCompSrc = fs.readFileSync(path.join(durableAdmissionRoot, workerCompRel), 'utf8');
      const workerRel = 'pilot-component-bootstrap-worker.js';
      const workerSrc = fs.readFileSync(path.join(durableAdmissionRoot, workerRel), 'utf8');
      const from = "require('./pilot-component-bootstrap-worker-comparison').assertFreshPhase2Base(bootstrap, config, careContinuityEnabled);";
      const to = "require('./pilot-component-bootstrap-worker-comparison').assertFreshPhase2Base(bootstrap, config, true);";
      expect(workerSrc).toContain(from);
      const mutatedWorker = workerSrc.replace(from, to);
      const mutatedWorkerDigest = semanticDigest(mutatedWorker);

      expect(() => {
        checkProof(workerCompRel, workerCompSrc, {
          qualifiedGraph: { ...QUALIFIED_GRAPH, [workerRel]: mutatedWorkerDigest },
          sourceOverrides: { [workerRel]: mutatedWorker }
        });
      }).toThrow(/call-site proof failed.*assertFreshPhase2Base third argument must be an Identifier/i);
    });

    test('M3: foreign caller added in virtual override fixture fails call-site proof', () => {
      const authRel = 'pilot-component-authority.js';
      const authSrc = fs.readFileSync(path.join(durableAdmissionRoot, authRel), 'utf8');
      const foreignRel = 'tests/fixtures/foreign-seam-caller.js';
      const foreignSrc = "const auth = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');\nauth.executeCareAppendWithTicket();";

      expect(() => {
        checkProof(authRel, authSrc, {
          sourceOverrides: { [foreignRel]: foreignSrc }
        });
      }).toThrow(/call-site proof failed.*unexpected executeCareAppendWithTicket caller set/i);
    });

    test('M3: second caller added for assertFreshPhase2Base fails call-site proof', () => {
      const workerCompRel = 'pilot-component-bootstrap-worker-comparison.js';
      const workerCompSrc = fs.readFileSync(path.join(durableAdmissionRoot, workerCompRel), 'utf8');
      const secondCallerRel = 'tests/fixtures/second-worker-caller.js';
      const secondCallerSrc = "require('./pilot-component-bootstrap-worker-comparison').assertFreshPhase2Base();";

      expect(() => {
        checkProof(workerCompRel, workerCompSrc, {
          sourceOverrides: { [secondCallerRel]: secondCallerSrc }
        });
      }).toThrow(/call-site proof failed.*unexpected assertFreshPhase2Base caller set/i);
    });

    test('M3: getCareContinuityAuthority loader alias or reference escape fails call-site proof', () => {
      const rel = 'pilot-care-authority-protocol.js';
      const orig = fs.readFileSync(path.join(durableAdmissionRoot, rel), 'utf8');
      const from = 'const withInstallationMutationCadence = (...args) => getCareContinuityAuthority().withInstallation(...args);';
      const to = 'const alias = getCareContinuityAuthority;\n  const withInstallationMutationCadence = (...args) => alias().withInstallation(...args);';
      expect(orig).toContain(from);
      const mutated = orig.replace(from, to);

      expect(() => {
        checkProof(rel, mutated);
      }).toThrow(/call-site proof failed.*loader alias or reference escape/i);
    });

    test('Dynamic import (ImportExpression) is rejected', () => {
      const rel = 'pilot-component-authority.js';
      const orig = fs.readFileSync(path.join(durableAdmissionRoot, rel), 'utf8');
      const mutated = "import('./pilot-care-continuity-contract');\n" + orig;

      expect(() => {
        checkProof(rel, mutated);
      }).toThrow(/dynamic import/i);
    });

    test('Positive control: unmutated graph and semantically neutral edit pass under injection', () => {
      const rel = 'pilot-component-authority-proof.js';
      const orig = fs.readFileSync(path.join(durableAdmissionRoot, rel), 'utf8');

      // Unmutated passes under proof check
      expect(() => checkProof(rel, orig)).not.toThrow();

      // Semantically neutral edit in a non-proof function
      const neutral = orig + '\nfunction __probeUnused() { const __probe = 1; return __probe; }\n';
      const neutralDigest = semanticDigest(neutral);
      const injectedGraph = { ...QUALIFIED_GRAPH, [rel]: neutralDigest };

      // Injected check passes with updated graph
      expect(() => checkProof(rel, neutral, { qualifiedGraph: injectedGraph })).not.toThrow();

      // Default check rejects because frozen QUALIFIED_GRAPH pin changed
      expect(() => {
        checkRelativeRequires(rel, neutral, path.join(durableAdmissionRoot, rel), selectedPaths, selectedV10Paths, durableAdmissionRoot);
      }).toThrow(/AST graph changed/i);
    });
  });
});
