'use strict';

const fs = require('fs');
const path = require('path');
const util = require('util');
const { auditWriterDispositions } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions');
const { computeSourceContractBindings } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-contract');

const REPO_ROOT = path.resolve(__dirname, '..');

function defaultReader(relPath) {
  const full = path.resolve(REPO_ROOT, relPath);
  return fs.readFileSync(full, 'utf8');
}

function createMemoryReader(overrides = {}) {
  return function memoryReader(relPath) {
    if (Object.hasOwn(overrides, relPath)) {
      return overrides[relPath];
    }
    return defaultReader(relPath);
  };
}

describe('BW-C20 F-G01 pilot writer dispositions audit', () => {
  describe('Parent takeover falsifiers', () => {
    test('all 21 reported identities and categories agree with a separate raw-column projection', () => {
      const lines = defaultReader('docs/features/blue-whale-bw-c20-writer-coverage.md').split('\n');
      const independent = lines.filter(line => line.startsWith('| `N/') || line.startsWith('| `R/')).map(line => {
        const cells = line.split('|');
        return { pattern: cells[1].replaceAll('`', '').trim(),
          category: cells[2].split('(')[0].replaceAll('`', '').trim(), root: cells[1].includes('`R/') ? 'R' : 'N' };
      });
      expect(independent).toHaveLength(21);
      expect(auditWriterDispositions().rows.map(({ pattern, category, root }) => ({ pattern, category, root }))).toEqual(independent);
    });
    test.each([null, false, 0, ''])('does not normalize malformed options %p into a valid default', options => {
      expect(auditWriterDispositions({ options }).valid).toBe(false);
    });
    test('inherited claim getters and nested reference Proxies never execute', () => {
      let reads = 0;
      const inherited = Object.create({ get pattern() { reads++; return 'N/<tid>/care/resident-weights.jsonl'; } });
      expect(auditWriterDispositions({ claims: [inherited] }).valid).toBe(false);
      const refs = new Proxy(['lib/services/resident-weights.js'], {
        get() { reads++; throw new Error('PROXY_READ'); },
        getOwnPropertyDescriptor() { reads++; throw new Error('PROXY_DESCRIPTOR'); }
      });
      expect(auditWriterDispositions({ claims: [{ pattern: 'N/<tid>/care/resident-weights.jsonl', sourceRefs: refs }] }).valid).toBe(false);
      expect(reads).toBe(0);
    });
    test('every asserted cohort, workflow, evidence and unknown field is checked', () => {
      const base = { pattern: 'N/<tid>/care/resident-weights.jsonl', operation: 'record' };
      for (const assertion of [{ cohort: 'forged' }, { careWorkflow: 'forged' }, { evidenceRefs: [] }, { ignoredField: true }]) {
        const res = auditWriterDispositions({ options: { careEnabled: true }, claims: [{ ...base, ...assertion }] });
        expect(res.valid).toBe(false);
        expect(res.unknownClaims[0].status).toBe('unknown-refused');
      }
      expect(auditWriterDispositions({ claims: [42] }).unknownClaims[0].status).toBe('unknown-refused');
    });
    test('partial claims matching computed structured references remain valid', () => {
      const options = { careEnabled: true }, report = auditWriterDispositions({ options });
      const row = report.rows.find(r => r.pattern.endsWith('resident-weights.jsonl')), facet = row.facets[0];
      const claims = [{ pattern: row.pattern, operation: facet.operation, sourceRefs: facet.sourceRefs,
        evidenceRefs: facet.evidenceRefs, cohort: facet.cohort, careWorkflow: facet.careWorkflow, status: facet.status }];
      expect(auditWriterDispositions({ options, claims }).valid).toBe(true);
    });
    test('cosmetic source drift withholds only dependent native references', () => {
      const file = 'lib/services/resident-weights.js';
      const res = auditWriterDispositions({ options: { careEnabled: true }, readText: createMemoryReader({ [file]: defaultReader(file) + '\n// drift\n' }) });
      const weights = res.rows.find(r => r.pattern.endsWith('resident-weights.jsonl')).facets[0];
      expect(res.valid).toBe(false);
      expect(weights.status).toBe('functional-only');
      expect(weights.sourceRefs[0].structuralMatches).toBe(true);
      expect(weights.evidenceRefs).toEqual([]);
      expect(res.issues.some(i => i.includes('Origin/anchor') || i.includes('Factory lexical/return'))).toBe(false);
      const v1 = auditWriterDispositions({ readText: createMemoryReader({ [file]: defaultReader(file) + '\n// drift\n' }) });
      expect(v1.rows.find(r => r.root === 'R').facets[0].status).toBe('native-fixture-reference');
    });
    test.each(['argument', 'computed-export', 'length-target'])('finite structural pins refuse %s beyond source hashes', variant => {
      const file = variant === 'length-target' ? 'lib/services/resident-lengths.js' : 'lib/services/resident-weights.js';
      const text = defaultReader(file);
      const mutated = variant === 'argument' ? text.replace('storage.append(p, state.bytes, event);', 'storage.append(untrusted, state.bytes, event);') :
        variant === 'computed-export' ? text + '\nmodule["exports"] = {};\n' : text.replace('return { record, preference, history, exportHistory };',
          'return { record, preference, target: preference, history, exportHistory };');
      expect(mutated).not.toBe(text);
      const res = auditWriterDispositions({ readText: createMemoryReader({ [file]: mutated }) });
      expect(res.valid).toBe(false);
      expect(res.issues.some(i => i.includes('Structural origin') || i.includes('Origin/anchor') || i.includes('Factory lexical/return'))).toBe(true);
    });
    test.each(['duplicate', 'skip', 'range', 'callback', 'describe'])('exact test citation refuses %s independently of hash drift', variant => {
      const file = 'tests/blue-whale-bw-c20-pilot-native-files.test.js', original = defaultReader(file);
      const title = 'OBSERVATION APPEND: Real withObservationLock, byte-preserving prefix, EOF repair, and routine append bounded cost';
      let mutated;
      if (variant === 'duplicate') mutated = original.replace(`test('${title}',`, `test('${title}', () => {});\n  test('${title}',`);
      else if (variant === 'skip') mutated = original.replace(`test('${title}',`, `test.skip('${title}',`);
      else if (variant === 'range') mutated = '\n' + original;
      else if (variant === 'describe') mutated = original.replace('BW-C20 Pilot Native File Research Lane Qualification', 'Wrong describe path');
      else {
        const acorn = require('acorn'), ast = acorn.parse(original, { ecmaVersion: 'latest' });
        let callback;
        const walk = n => { if (!n?.type) return; if (n.type === 'CallExpression' && n.arguments[0]?.value === title) callback = n.arguments[1];
          for (const value of Object.values(n)) { if (Array.isArray(value)) value.forEach(walk); else if (value?.type) walk(value); } };
        walk(ast); expect(callback).toBeDefined();
        mutated = original.slice(0, callback.start) + 'null' + original.slice(callback.end);
      }
      const res = auditWriterDispositions({ readText: createMemoryReader({ [file]: mutated }) });
      expect(res.valid).toBe(false);
      expect(res.issues).toContainEqual(expect.stringMatching(/Citation /));
      expect(res.rows.flatMap(r => r.facets).filter(f => f.cohort === 'observation_append')[0].status).not.toBe('native-fixture-reference');
    });
    test.each(['duplicate', 'substitute', 'extra'])('live table refuses %s using independent class evidence', variant => {
      const file = 'docs/features/blue-whale-bw-c20-writer-coverage.md', text = defaultReader(file);
      const row = text.split('\n').find(line => line.startsWith('| `N/<tid>/diagnostics/'));
      const mutated = variant === 'duplicate' ? text.replace(row, `${row}\n${row}`) : variant === 'extra' ?
        text.replace(row, `${row}\n| \`N/<tid>/new-store.db\` | \`core\` (\`N\`) | unknown |`) :
        text.replace(row, row.replace('N/<tid>/diagnostics/YYYY-MM-DDTHH-mm-ss-sssZ.json', 'N/<tid>/new-store.db'));
      expect(auditWriterDispositions({ readText: createMemoryReader({ [file]: mutated }) }).valid).toBe(false);
    });
    test('unknown data remains unknown, and app-managed replacement is not labelled unmanaged', () => {
      const res = auditWriterDispositions();
      expect(res.rows.find(r => r.pattern.endsWith('<unclassified_path>')).facets[0].status).toBe('unknown-refused');
      expect(res.rows.find(r => r.category === 'observations').facets.find(f => f.operation === 'durableReplace').status).toBe('functional-only');
      expect(res.rows.find(r => r.root === 'R').facets.find(f => f.operation === 'profile_active_lifetime').status).toBe('functional-only');
    });
    test('v3 continuity keeps its own complete tuple and does not borrow a v2 native reference', () => {
      const options = { birthEnabled: true, continuityEnabled: true }, res = auditWriterDispositions({ options });
      expect(res.selection.selectionKey).toBe('v3_cont_birth');
      expect(res.selection.contractDigests).toEqual(Object.fromEntries(Object.entries(computeSourceContractBindings(options))
        .filter(([key]) => key.endsWith('ContractDigest'))));
      expect(res.rows.find(r => r.category === 'continuity').facets.some(f => f.status === 'native-fixture-reference')).toBe(false);
    });
  });
  describe('R1: Options validation, proxy rejection, and selection derivation', () => {
    test('rejects Proxy options before reflective operations without invoking traps', () => {
      let trapInvoked = false;
      const proxyOptions = new Proxy({ careEnabled: true }, {
        get(target, prop, receiver) {
          trapInvoked = true;
          return Reflect.get(target, prop, receiver);
        },
        has(target, prop) {
          trapInvoked = true;
          return Reflect.has(target, prop);
        },
        ownKeys(target) {
          trapInvoked = true;
          return Reflect.ownKeys(target);
        }
      });

      expect(util.types.isProxy(proxyOptions)).toBe(true);
      const res = auditWriterDispositions({ options: proxyOptions });
      expect(trapInvoked).toBe(false);
      expect(res.valid).toBe(false);
      expect(res.issues).toContainEqual(expect.stringMatching(/Proxy options prohibited/));
    });

    test('rejects Proxy outer argument before reflective operations without invoking traps', () => {
      let trapInvoked = false;
      const proxyInput = new Proxy({}, {
        get(t, p, r) {
          trapInvoked = true;
          return Reflect.get(t, p, r);
        },
        has(t, p) {
          trapInvoked = true;
          return Reflect.has(t, p);
        },
        ownKeys(t) {
          trapInvoked = true;
          return Reflect.ownKeys(t);
        }
      });

      expect(util.types.isProxy(proxyInput)).toBe(true);
      const res = auditWriterDispositions(proxyInput);
      expect(trapInvoked).toBe(false);
      expect(res.valid).toBe(false);
      expect(res.issues).toContainEqual(expect.stringMatching(/Proxy audit argument prohibited/));
    });

    test('rejects outer argument with accessor on options/claims/readText without executing getter', () => {
      let getterInvoked = false;
      const accessorArg = {};
      Object.defineProperty(accessorArg, 'options', {
        get() {
          getterInvoked = true;
          throw new Error('OUTER_GETTER_ACCIDENTAL_EXECUTION');
        },
        enumerable: true
      });

      const res = auditWriterDispositions(accessorArg);
      expect(getterInvoked).toBe(false);
      expect(res.valid).toBe(false);
      expect(res.issues).toContainEqual(expect.stringMatching(/Accessor or non-enumerable argument: options/));
    });

    test('rejects options with custom prototype inheritance', () => {
      class CustomOptions {
        constructor() { this.careEnabled = true; }
      }
      const res = auditWriterDispositions({ options: new CustomOptions() });
      expect(res.valid).toBe(false);
      expect(res.issues).toContainEqual(expect.stringMatching(/Custom prototype inheritance on options prohibited/));
    });

    test('rejects options containing Symbol keys', () => {
      const symOptions = { [Symbol('forbidden')]: true, careEnabled: true };
      const res = auditWriterDispositions({ options: symOptions });
      expect(res.valid).toBe(false);
      expect(res.issues).toContainEqual(expect.stringMatching(/Symbol keys on options prohibited/));
    });

    test('rejects options containing non-enumerable properties', () => {
      const nonEnumOptions = {};
      Object.defineProperty(nonEnumOptions, 'careEnabled', { value: true, enumerable: false });
      const res = auditWriterDispositions({ options: nonEnumOptions });
      expect(res.valid).toBe(false);
      expect(res.issues).toContainEqual(expect.stringMatching(/Non-enumerable options property prohibited/));
    });

    test('rejects inherited accessor properties without executing the getter', () => {
      let getterFired = false;
      const parentObj = {
        get careEnabled() {
          getterFired = true;
          throw new Error('GETTER_ACCIDENTAL_EXECUTION');
        }
      };
      const childObj = Object.create(parentObj);
      childObj.continuityEnabled = true;

      const res = auditWriterDispositions({ options: childObj });
      expect(getterFired).toBe(false);
      expect(res.valid).toBe(false);
      expect(res.issues).toContainEqual(expect.stringMatching(/Custom prototype inheritance on options prohibited/));
    });

    test('rejects own accessor properties on options without executing getter', () => {
      let getterFired = false;
      const optionsWithGetter = {};
      Object.defineProperty(optionsWithGetter, 'careContinuityEnabled', {
        get() {
          getterFired = true;
          throw new Error('GETTER_ACCIDENTAL_EXECUTION');
        },
        enumerable: true
      });

      const res = auditWriterDispositions({ options: optionsWithGetter });
      expect(getterFired).toBe(false);
      expect(res.valid).toBe(false);
      expect(res.issues).toContainEqual(expect.stringMatching(/Accessor property forbidden on option/));
    });

    test('all 14 reviewed option selections derive exact version, cohorts, careWorkflows, and pinned contract digests', () => {
      const valid14Selections = [
        { options: {}, expectedVersion: 1, expectedCohorts: ['observation_append', 'profile_put', 'profile_delete'], expectedCareWorkflows: null },
        { options: { continuityEnabled: true }, expectedVersion: 2, expectedCohorts: ['observation_append', 'profile_put', 'profile_delete', 'continuity_merge'], expectedCareWorkflows: null },
        { options: { birthEnabled: true }, expectedVersion: 3, expectedCohorts: ['observation_append', 'profile_put', 'profile_delete', 'observation_birth'], expectedCareWorkflows: null },
        { options: { continuityEnabled: true, birthEnabled: true }, expectedVersion: 3, expectedCohorts: ['observation_append', 'profile_put', 'profile_delete', 'continuity_merge', 'observation_birth'], expectedCareWorkflows: null },
        { options: { continuityEnabled: true, reservedPublication: true }, expectedVersion: 4, expectedCohorts: ['observation_append', 'profile_put', 'profile_delete', 'continuity_merge', 'continuity_reserved_publish'], expectedCareWorkflows: null },
        { options: { continuityEnabled: true, reservedPublication: true, birthEnabled: true }, expectedVersion: 4, expectedCohorts: ['observation_append', 'profile_put', 'profile_delete', 'continuity_merge', 'observation_birth', 'continuity_reserved_publish'], expectedCareWorkflows: null },
        { options: { continuityEnabled: true, reservedPublication: true, recoveryEnabled: true }, expectedVersion: 5, expectedCohorts: ['observation_append', 'profile_put', 'profile_delete', 'continuity_merge', 'continuity_reserved_publish'], expectedCareWorkflows: null },
        { options: { continuityEnabled: true, reservedPublication: true, recoveryEnabled: true, birthEnabled: true }, expectedVersion: 5, expectedCohorts: ['observation_append', 'profile_put', 'profile_delete', 'continuity_merge', 'observation_birth', 'continuity_reserved_publish'], expectedCareWorkflows: null },
        { options: { continuityEnabled: true, reservedPublication: true, authOutboxEnabled: true }, expectedVersion: 6, expectedCohorts: ['observation_append', 'profile_put', 'profile_delete', 'continuity_merge', 'continuity_reserved_publish', 'auth_outbox'], expectedCareWorkflows: null },
        { options: { continuityEnabled: true, reservedPublication: true, authOutboxEnabled: true, birthEnabled: true }, expectedVersion: 6, expectedCohorts: ['observation_append', 'profile_put', 'profile_delete', 'continuity_merge', 'observation_birth', 'continuity_reserved_publish', 'auth_outbox'], expectedCareWorkflows: null },
        { options: { careEnabled: true }, expectedVersion: 7, expectedCohorts: ['observation_append', 'profile_put', 'profile_delete', 'care_append'], expectedCareWorkflows: ['weight_record'] },
        { options: { careEnabled: true, lengthEnabled: true }, expectedVersion: 8, expectedCohorts: ['observation_append', 'profile_put', 'profile_delete', 'care_append', 'care_length_append'], expectedCareWorkflows: ['weight_record', 'length_record'] },
        { options: { careEnabled: true, lengthEnabled: true, lengthPreferenceEnabled: true }, expectedVersion: 9, expectedCohorts: ['observation_append', 'profile_put', 'profile_delete', 'care_append', 'care_length_append', 'care_preference_replace'], expectedCareWorkflows: ['weight_record', 'length_record', 'length_preference'] },
        { options: { careEnabled: true, lengthEnabled: true, lengthPreferenceEnabled: true, continuityEnabled: true, careContinuityEnabled: true }, expectedVersion: 10, expectedCohorts: ['observation_append', 'profile_put', 'profile_delete', 'care_append', 'care_length_append', 'care_preference_replace', 'continuity_merge'], expectedCareWorkflows: ['weight_record', 'length_record', 'length_preference'] }
      ];

      for (const s of valid14Selections) {
        const res = auditWriterDispositions({ options: s.options });
        expect(res.valid).toBe(true);
        expect(res.issues).toHaveLength(0);
        expect(res.selection.contractVersion).toBe(s.expectedVersion);
        expect(res.selection.enabledCohorts).toEqual(s.expectedCohorts);
        expect(res.selection.careWorkflows).toEqual(s.expectedCareWorkflows);
        expect(res.selection.contractDigests.projectionContractDigest).toMatch(/^[a-f0-9]{64}$/);
        expect(res.selection.contractDigests.ledgerContractDigest).toMatch(/^[a-f0-9]{64}$/);
        expect(res.selection.contractDigests.writersContractDigest).toMatch(/^[a-f0-9]{64}$/);
        const bindings = computeSourceContractBindings(s.options);
        expect(res.selection.contractDigests).toEqual(Object.fromEntries(Object.entries(bindings)
          .filter(([key]) => key.endsWith('ContractDigest'))));
      }
    });

    test('refuses forbidden option combinations', () => {
      const v10Base = { careEnabled: true, lengthEnabled: true, lengthPreferenceEnabled: true, continuityEnabled: true, careContinuityEnabled: true };
      for (const flag of ['birthEnabled', 'reservedPublication', 'recoveryEnabled', 'authOutboxEnabled']) {
        const res = auditWriterDispositions({ options: { ...v10Base, [flag]: true } });
        expect(res.valid).toBe(false);
        expect(res.issues).toContainEqual(expect.stringMatching(/cannot combine with birth, reserved, recovery or auth outbox|v10 forbids birth/));
      }

      // Incomplete v10
      expect(auditWriterDispositions({ options: { careContinuityEnabled: true } }).valid).toBe(false);

      // Legacy care + continuity without careContinuityEnabled
      expect(auditWriterDispositions({ options: { careEnabled: true, continuityEnabled: true } }).valid).toBe(false);

      // careEnabled + birth
      expect(auditWriterDispositions({ options: { careEnabled: true, birthEnabled: true } }).valid).toBe(false);

      // lengthPreference without length or care
      expect(auditWriterDispositions({ options: { lengthPreferenceEnabled: true } }).valid).toBe(false);
      expect(auditWriterDispositions({ options: { careEnabled: true, lengthPreferenceEnabled: true } }).valid).toBe(false);
    });

    test('negative canary: otherwise valid v6 and v6_birth bindings remain invalid when only auth digest is altered', () => {
      const v6Options = [
        { continuityEnabled: true, reservedPublication: true, authOutboxEnabled: true },
        { continuityEnabled: true, reservedPublication: true, authOutboxEnabled: true, birthEnabled: true }
      ];
      const originalReadFileSync = fs.readFileSync.bind(fs);
      const readSpy = jest.spyOn(fs, 'readFileSync').mockImplementation((targetPath, ...args) => {
        if (typeof targetPath === 'string' && targetPath.endsWith('lib/authorization.js')) {
          const content = originalReadFileSync(targetPath, ...args);
          return Buffer.concat([Buffer.from(content), Buffer.from('\n// tampered auth digest canary\n')]);
        }
        return originalReadFileSync(targetPath, ...args);
      });

      try {
        for (const options of v6Options) {
          const res = auditWriterDispositions({ options });
          expect(res.valid).toBe(false);
          expect(res.selection.reviewed).toBe(false);
          expect(res.issues).toContainEqual(expect.stringMatching(/Contract selection or complete digest tuple is not the reviewed baseline/));
          const bindings = computeSourceContractBindings(options);
          expect(res.selection.contractDigests.authContractDigest).toBe(bindings.authContractDigest);
          expect(res.selection.contractDigests.authContractDigest).not.toBe('30b9d7cc1087b21a85acc57424ce801b3784fd6333479679caef3231b6944d5b');
          expect(res.selection.contractDigests.projectionContractDigest).toBe(bindings.projectionContractDigest);
          expect(res.selection.contractDigests.ledgerContractDigest).toBe(bindings.ledgerContractDigest);
          expect(res.selection.contractDigests.writersContractDigest).toBe(bindings.writersContractDigest);
          expect(res.selection.contractDigests.continuityContractDigest).toBe(bindings.continuityContractDigest);
          expect(res.selection.contractDigests.reservedContractDigest).toBe(bindings.reservedContractDigest);
          if (options.birthEnabled) {
            expect(res.selection.contractDigests.birthContractDigest).toBe(bindings.birthContractDigest);
          }
        }
      } finally {
        readSpy.mockRestore();
      }
    });
  });

  describe('R2: Lexical AST structural selectors and write anchors', () => {
    test('positive: all 5 reviewed production modules pass structural factory/return/anchor verification', () => {
      const res = auditWriterDispositions();
      expect(res.valid).toBe(true);
      expect(res.issues).toHaveLength(0);
    });

    test('rejects module.exports with spread element or multiple assignments', () => {
      const orig = defaultReader('lib/services/resident-weights.js');
      const mutated = orig.replace(
        'module.exports = { createResidentWeightsService };',
        'const extra = {}; module.exports = { ...extra, createResidentWeightsService };'
      );
      const readText = createMemoryReader({ 'lib/services/resident-weights.js': mutated });
      const res = auditWriterDispositions({ readText });
      expect(res.valid).toBe(false);
      expect(res.issues).toContainEqual(expect.stringMatching(/Spread or computed module\.exports mapping/));
    });

    test('rejects factory own return with spread element', () => {
      const orig = defaultReader('lib/services/resident-weights.js');
      const mutated = orig.replace(
        'return { record, preference, target, history, exportHistory };',
        'const decoy = {}; return { ...decoy, record, preference, target, history, exportHistory };'
      );
      const readText = createMemoryReader({ 'lib/services/resident-weights.js': mutated });
      const res = auditWriterDispositions({ readText });
      expect(res.valid).toBe(false);
      expect(res.issues).toContainEqual(expect.stringMatching(/Computed, spread, accessor or duplicate factory return mapping/));
    });

    test('rejects wrong returned method mapping (record: history)', () => {
      const orig = defaultReader('lib/services/resident-weights.js');
      const mutated = orig.replace(
        'return { record, preference, target, history, exportHistory };',
        'return { record: history, preference, target, history, exportHistory };'
      );
      const readText = createMemoryReader({ 'lib/services/resident-weights.js': mutated });
      const res = auditWriterDispositions({ readText });
      expect(res.valid).toBe(false);
      expect(res.issues).toContainEqual(expect.stringMatching(/Return mapping mismatch for record/));
    });

    test('rejects wrong receiver append call in resident-weights.js (counterexample 5)', () => {
      const orig = defaultReader('lib/services/resident-weights.js');
      const mutated = orig.replace(
        'storage.append(p, state.bytes, event);',
        'wrongReceiver.append(p, state.bytes, event);'
      );
      const readText = createMemoryReader({ 'lib/services/resident-weights.js': mutated });
      const res = auditWriterDispositions({ readText });
      expect(res.valid).toBe(false);
      expect(res.issues).toContainEqual(expect.stringMatching(/Origin\/anchor lib\/services\/resident-weights\.js#record: Writer shape\/anchor changed/));
    });

    test('rejects unexecuted nested decoy function in resident-weights.js (counterexample 6)', () => {
      const orig = defaultReader('lib/services/resident-weights.js');
      const mutated = orig.replace(
        'storage.append(p, state.bytes, event);',
        'function unexecutedDecoy() { storage.append(p, state.bytes, event); } return { record: event, replayed: false };'
      );
      const readText = createMemoryReader({ 'lib/services/resident-weights.js': mutated });
      const res = auditWriterDispositions({ readText });
      expect(res.valid).toBe(false);
      expect(res.issues).toContainEqual(expect.stringMatching(/Origin\/anchor lib\/services\/resident-weights\.js#record: Writer shape\/anchor changed/));
    });

    test('rejects nested record implementation decoy not in factory direct scope (counterexample 7)', () => {
      const orig = defaultReader('lib/services/resident-weights.js');
      const mutated = orig.replace(
        'async function record(input) {',
        'function decoyScope() { async function record(input) {'
      ).replace(
        'return { record: event, replayed: false };\n    });\n  }',
        'return { record: event, replayed: false };\n    });\n  }}'
      );
      const readText = createMemoryReader({ 'lib/services/resident-weights.js': mutated });
      const res = auditWriterDispositions({ readText });
      expect(res.valid).toBe(false);
      expect(res.issues).toContainEqual(expect.stringMatching(/Implementation function record missing in direct scope/));
    });

    test('positive: profile delete aliasing remove in resident-profile-authority.js is verified and accepted', () => {
      const res = auditWriterDispositions();
      const profileRow = res.rows.find(r => r.pattern === 'R/<tid>/<resident>.json');
      const deleteFacet = profileRow.facets.find(f => f.operation === 'delete');
      expect(deleteFacet.status).toBe('native-fixture-reference');
    });

    test('rejects wrong alias for profile delete (delete: get) in resident-profile-authority.js', () => {
      const orig = defaultReader('lib/services/resident-profile-authority.js');
      const mutated = orig.replace(
        'return { get, put, delete: remove, fileFor, withArchivedProfile, withRestoreTarget };',
        'return { get, put, delete: get, fileFor, withArchivedProfile, withRestoreTarget };'
      );
      const readText = createMemoryReader({ 'lib/services/resident-profile-authority.js': mutated });
      const res = auditWriterDispositions({ readText });
      expect(res.valid).toBe(false);
      expect(res.issues).toContainEqual(expect.stringMatching(/Return mapping mismatch.*for delete/));
    });

    test('rejects missing write anchor in observation-log-store.js', () => {
      const orig = defaultReader('lib/observation-log-store.js');
      const mutated = orig.replace(
        'appendLocked(observationsDir, fileName, [entry])',
        'Promise.resolve({ appended: 1 })'
      );
      const readText = createMemoryReader({ 'lib/observation-log-store.js': mutated });
      const res = auditWriterDispositions({ readText });
      expect(res.valid).toBe(false);
      expect(res.issues).toContainEqual(expect.stringMatching(/Origin\/anchor .*#appendObservationEntry: Writer shape\/anchor changed/));
    });

    test('rejects missing write anchor in keeper-continuity.js applyMerge', () => {
      const orig = defaultReader('lib/services/keeper-continuity.js');
      const mutated = orig.replace(
        'writeAuthority(authorityPath, newDoc, fsImpl, writeDurable);',
        '/* no-op writeAuthority */'
      );
      const readText = createMemoryReader({ 'lib/services/keeper-continuity.js': mutated });
      const res = auditWriterDispositions({ options: { continuityEnabled: true }, readText });
      expect(res.valid).toBe(false);
      expect(res.issues).toContainEqual(expect.stringMatching(/Origin\/anchor .*#applyMerge: Writer shape\/anchor changed/));
    });
  });

  describe('R3: Exact AST test citations and evidence limits', () => {
    test('positive: all native-fixture-reference facets cite exact AST test cases, line ranges, and reviewed sha256', () => {
      const res = auditWriterDispositions({
        options: {
          careEnabled: true,
          lengthEnabled: true,
          lengthPreferenceEnabled: true,
          continuityEnabled: true,
          careContinuityEnabled: true
        }
      });
      expect(res.valid).toBe(true);

      const nativeFacets = res.rows.flatMap(r => r.facets).filter(f => f.status === 'native-fixture-reference');
      expect(nativeFacets.map(f => f.operation)).toEqual(['record', 'record', 'preference', 'applyMergeAtBoundary']);
      for (const facet of nativeFacets) {
        expect(facet.evidenceRefs).toHaveLength(1);
        const ref = facet.evidenceRefs[0];
        expect(ref.file).toBeTruthy();
        expect(ref.testName).toBeTruthy();
        expect(ref.lineRange).toMatch(/^\d+-\d+$/);
        expect(ref.sha256).toMatch(/^[a-f0-9]{64}$/);
      }
    });

    test('v1 base references actual native-files observation and profile cases, not unbound legacy compatibility test', () => {
      const res = auditWriterDispositions({ options: {} });
      expect(res.valid).toBe(true);

      const obsRow = res.rows.find(r => r.pattern === 'N/<tid>/observations/YYYY-MM-DD-observations.jsonl');
      const obsFacet = obsRow.facets.find(f => f.operation === 'appendObservationEntry');
      expect(obsFacet.status).toBe('native-fixture-reference');
      expect(obsFacet.evidenceRefs[0].file).toBe('tests/blue-whale-bw-c20-pilot-native-files.test.js');
      expect(obsFacet.evidenceRefs[0].testName).toContain('OBSERVATION APPEND: Real withObservationLock');

      const profileRow = res.rows.find(r => r.pattern === 'R/<tid>/<resident>.json');
      const putFacet = profileRow.facets.find(f => f.operation === 'put');
      const delFacet = profileRow.facets.find(f => f.operation === 'delete');
      expect(putFacet.status).toBe('native-fixture-reference');
      expect(putFacet.evidenceRefs[0].file).toBe('tests/blue-whale-bw-c20-pilot-native-files.test.js');
      expect(delFacet.status).toBe('native-fixture-reference');
      expect(delFacet.evidenceRefs[0].file).toBe('tests/blue-whale-bw-c20-pilot-native-files.test.js');
    });

    test('v2 continuity cites continuity.test.js, while v10 cites care-continuity.test.js', () => {
      const resV2 = auditWriterDispositions({ options: { continuityEnabled: true } });
      expect(resV2.valid).toBe(true);
      const v2Row = resV2.rows.find(r => r.pattern === 'N/keeper-continuity/events.json');
      const v2Facet = v2Row.facets.find(f => f.operation === 'applyMerge');
      expect(v2Facet.status).toBe('native-fixture-reference');
      expect(v2Facet.evidenceRefs[0].file).toBe('tests/blue-whale-bw-c20-pilot-continuity.test.js');

      const resV10 = auditWriterDispositions({
        options: {
          careEnabled: true,
          lengthEnabled: true,
          lengthPreferenceEnabled: true,
          continuityEnabled: true,
          careContinuityEnabled: true
        }
      });
      expect(resV10.valid).toBe(true);
      const v10Row = resV10.rows.find(r => r.pattern === 'N/keeper-continuity/events.json');
      const v10Facet = v10Row.facets.find(f => f.operation === 'applyMergeAtBoundary');
      expect(v10Facet.status).toBe('native-fixture-reference');
      expect(v10Facet.evidenceRefs[0].file).toBe('tests/blue-whale-bw-c20-pilot-care-continuity.test.js');
    });

    test('mutant: test case renamed in cited test file invalidates citation', () => {
      const orig = defaultReader('tests/blue-whale-bw-c20-pilot-native-files.test.js');
      const mutated = orig.replace(
        "test('OBSERVATION APPEND: Real withObservationLock, byte-preserving prefix, EOF repair, and routine append bounded cost',",
        "test('RENAMED TEST CASE TITLE',"
      );
      const readText = createMemoryReader({ 'tests/blue-whale-bw-c20-pilot-native-files.test.js': mutated });
      const res = auditWriterDispositions({ readText });
      expect(res.valid).toBe(false);
      expect(res.issues).toContainEqual(expect.stringMatching(/Citation .*: Cited test case missing, duplicate or under a different describe path/));
    });

    test('mutant: test file hash drifted from reviewed pin invalidates citation', () => {
      const orig = defaultReader('tests/blue-whale-bw-c20-pilot-native-files.test.js');
      const mutated = orig + '\n// cosmetic test drift comment\n';
      const readText = createMemoryReader({ 'tests/blue-whale-bw-c20-pilot-native-files.test.js': mutated });
      const res = auditWriterDispositions({ readText });
      expect(res.valid).toBe(false);
      expect(res.issues).toContainEqual(expect.stringMatching(/Source hash mismatch for tests\/blue-whale-bw-c20-pilot-native-files\.test\.js/));
      expect(res.rows.flatMap(r => r.facets).some(f => f.status === 'native-fixture-reference')).toBe(false);
    });
  });

  describe('R4: Safe claims validation and deep output immutability', () => {
    test('deepFreeze freezes all children even if parent array was already frozen', () => {
      const res = auditWriterDispositions();
      expect(Object.isFrozen(res)).toBe(true);
      expect(Object.isFrozen(res.source)).toBe(true);
      expect(Object.isFrozen(res.selection)).toBe(true);
      expect(Object.isFrozen(res.rows)).toBe(true);
      expect(Object.isFrozen(res.rows[0])).toBe(true);
      expect(Object.isFrozen(res.rows[0].facets)).toBe(true);
      expect(Object.isFrozen(res.rows[0].facets[0])).toBe(true);
      expect(Object.isFrozen(res.queue)).toBe(true);
      expect(Object.isFrozen(res.queue[0])).toBe(true);
      expect(Object.isFrozen(res.issues)).toBe(true);
      expect(Object.isFrozen(res.limits)).toBe(true);

      // Verify mutation fails
      expect(() => { res.rows[0].pattern = 'mutated'; }).toThrow();
      expect(() => { res.rows[0].facets[0].status = 'mutated'; }).toThrow();
      expect(() => { res.queue[0].reason = 'mutated'; }).toThrow();
    });

    test('does not freeze caller input objects', () => {
      const callerOptions = { careEnabled: true };
      const callerClaims = [{ pattern: 'N/terrariums.json', category: 'core', operation: 'publishSync' }];
      auditWriterDispositions({ options: callerOptions, claims: callerClaims });
      expect(Object.isFrozen(callerOptions)).toBe(false);
      expect(Object.isFrozen(callerClaims)).toBe(false);
      expect(Object.isFrozen(callerClaims[0])).toBe(false);
    });

    test('rejects Proxy claims before reflective operations without invoking traps', () => {
      let trapInvoked = false;
      const proxyClaim = new Proxy({ pattern: 'N/terrariums.json' }, {
        get(t, p, r) { trapInvoked = true; return Reflect.get(t, p, r); }
      });
      const res = auditWriterDispositions({ claims: [proxyClaim] });
      expect(trapInvoked).toBe(false);
      expect(res.valid).toBe(false);
      expect(res.issues).toContainEqual(expect.stringMatching(/Malformed claim record|Proxy claims prohibited/));
    });

    test('rejects accessor properties on claim objects without invoking getters', () => {
      let getterInvoked = false;
      const claimWithGetter = { pattern: 'N/terrariums.json' };
      Object.defineProperty(claimWithGetter, 'status', {
        get() { getterInvoked = true; throw new Error('CLAIM_GETTER_ACCIDENTAL_EXECUTION'); },
        enumerable: true
      });
      const res = auditWriterDispositions({ claims: [claimWithGetter] });
      expect(getterInvoked).toBe(false);
      expect(res.valid).toBe(false);
      expect(res.issues).toContainEqual(expect.stringMatching(/Accessor property forbidden on claim/));
    });

    test('refuses claim asserting portable: true on protected reservations.json (counterexample 2)', () => {
      const res = auditWriterDispositions({
        claims: [{ pattern: 'N/keeper-continuity/reservations.json', portable: true }]
      });
      expect(res.valid).toBe(false);
      expect(res.issues).toContainEqual(expect.stringMatching(/Claim 0: portable mismatch/));
    });

    test('refuses claim asserting wrong sourceRefs (counterexample 3)', () => {
      const res = auditWriterDispositions({
        claims: [{
          pattern: 'N/<tid>/care/resident-weights.jsonl',
          operation: 'record',
          sourceRefs: ['lib/services/wrong-source.js']
        }]
      });
      expect(res.valid).toBe(false);
      expect(res.issues).toContainEqual(expect.stringMatching(/sourceRefs mismatch/));
    });

    test('refuses claim asserting unknown/fabricated operation (counterexample 4)', () => {
      const res = auditWriterDispositions({
        claims: [{
          pattern: 'N/<tid>/care/resident-weights.jsonl',
          operation: 'fabricated_append'
        }]
      });
      expect(res.valid).toBe(false);
      expect(res.issues).toContainEqual(expect.stringMatching(/Unknown or ambiguous operation/));
    });

    test('refuses claim with unknown pattern, marks unknown-refused, and adds to queue', () => {
      const res = auditWriterDispositions({
        claims: [{ pattern: 'N/extra_store.db', operation: 'write_extra' }]
      });
      expect(res.valid).toBe(false);
      expect(res.issues).toContainEqual(expect.stringMatching(/Claim 0: Unknown class claimed/));
      expect(res.unknownClaims).toContainEqual(expect.objectContaining({ pattern: 'N/extra_store.db', status: 'unknown-refused' }));
      expect(res.queue).toContainEqual(expect.objectContaining({ pattern: 'N/extra_store.db' }));
    });

    test('refuses prohibited status names and unauthorized status promotions', () => {
      expect(auditWriterDispositions({ claims: [{ pattern: 'N/terrariums.json', status: 'native-supported' }] }).valid).toBe(false);
      expect(auditWriterDispositions({ claims: [{ pattern: 'N/terrariums.json', status: 'native-admitted' }] }).valid).toBe(false);
      expect(auditWriterDispositions({ claims: [{ pattern: 'N/<tid>/config.json', status: 'native-fixture-reference' }] }).valid).toBe(false);
    });
  });

  describe('R5: Truthful facets, portability, and queue', () => {
    test('enclosure_baseline.txt is portable, while .regeneration-required is protected non-portable', () => {
      const res = auditWriterDispositions();
      const row = res.rows.find(r => r.pattern === 'N/<tid>/enclosure_baseline.txt & .regeneration-required');
      expect(row.facets).toHaveLength(2);
      const textFacet = row.facets.find(f => f.operation === 'persist_baseline_text');
      const markerFacet = row.facets.find(f => f.operation === 'regeneration_marker');
      expect(textFacet.portable).toBe(true);
      expect(textFacet.status).toBe('functional-only');
      expect(markerFacet.portable).toBe(false);
      expect(markerFacet.status).toBe('protected');
    });

    test('backup-eligible categories are marked portable: true even when unmanaged or functional', () => {
      const res = auditWriterDispositions();
      const weightPrefs = res.rows.find(r => r.pattern === 'N/<tid>/care/resident-weight-preferences.json');
      expect(weightPrefs.facets[0].portable).toBe(true);

      const reports = res.rows.find(r => r.pattern === 'N/<tid>/observations/*-report.json');
      expect(reports.facets[0].portable).toBe(true);

      const cache = res.rows.find(r => r.pattern === 'N/<tid>/sensors/YYYY-MM-DD-sensors.jsonl');
      expect(cache.facets[0].portable).toBe(true);

      const uploads = res.rows.find(r => r.pattern === 'N/<tid>/photos/**');
      expect(uploads.facets[0].portable).toBe(true);
    });

    test('queue derives unresolved boundaries and excludes delivered v9/v10 features', () => {
      const res = auditWriterDispositions({
        options: {
          careEnabled: true,
          lengthEnabled: true,
          lengthPreferenceEnabled: true,
          continuityEnabled: true,
          careContinuityEnabled: true
        }
      });
      const queuePatterns = res.queue.map(q => q.pattern);
      expect(queuePatterns).toContain('N/<tid>/config.json');
      expect(queuePatterns).toContain('N/<tid>/sensors/YYYY-MM-DD-sensors.jsonl');
      expect(queuePatterns).toContain('N/<tid>/<unclassified_path>');

      // Delivered v9/v10 and protected payloads must not be in queue
      expect(queuePatterns).not.toContain('N/<tid>/care/resident-weights.jsonl');
      expect(queuePatterns).not.toContain('N/<tid>/care/resident-lengths.jsonl');
      expect(queuePatterns).not.toContain('N/<tid>/care/resident-length-preferences.json');
      expect(queuePatterns).not.toContain('N/keeper-continuity/events.json');
      expect(queuePatterns).not.toContain('N/keeper-continuity/reservations.json');
    });
  });

  describe('R6: Canonical readonly reader security invariants', () => {
    test('the real default reader refuses a symlinked parent before opening source bytes', () => {
      const original = fs.realpathSync.bind(fs);
      const spy = jest.spyOn(fs, 'realpathSync').mockImplementation(file =>
        String(file).endsWith('lib/services/resident-weights.js') ? '/outside/source.js' : original(file));
      try {
        const res = auditWriterDispositions({ options: { careEnabled: true } });
        expect(res.valid).toBe(false);
        expect(res.issues).toContainEqual(expect.stringMatching(/Repository containment or symlink policy failed/));
        expect(res.rows.find(r => r.pattern.endsWith('resident-weights.jsonl')).facets[0].status).not.toBe('native-fixture-reference');
      } finally { spy.mockRestore(); }
    });
  });

  describe('R7: Source drift vs structural mutant discrimination', () => {
    test('cosmetic comment drift reports source hash mismatch while structural checks still pass', () => {
      const orig = defaultReader('lib/services/resident-weights.js');
      const mutated = orig + '\n// cosmetic trailing comment drift\n';
      const readText = createMemoryReader({ 'lib/services/resident-weights.js': mutated });

      const res = auditWriterDispositions({ readText });
      expect(res.valid).toBe(false);
      expect(res.issues).toContainEqual(expect.stringMatching(/Source hash mismatch for lib\/services\/resident-weights\.js/));
      expect(res.issues.some(i => i.includes('Missing exported factory') || i.includes('Missing or invalid write anchor'))).toBe(false);
    });

    test('structural mutation emits specific write anchor issue in addition to hash mismatch', () => {
      const orig = defaultReader('lib/services/resident-weights.js');
      const mutated = orig.replace('storage.append(p, state.bytes, event);', '// deleted anchor\n');
      const readText = createMemoryReader({ 'lib/services/resident-weights.js': mutated });

      const res = auditWriterDispositions({ readText });
      expect(res.valid).toBe(false);
      expect(res.issues).toContainEqual(expect.stringMatching(/Source hash mismatch for lib\/services\/resident-weights\.js/));
      expect(res.issues).toContainEqual(expect.stringMatching(/Origin\/anchor lib\/services\/resident-weights\.js#record: Writer shape\/anchor changed/));
    });
  });
});
