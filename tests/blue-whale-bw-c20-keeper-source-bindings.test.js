'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { auditWriterDispositions } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions');
const { computeSourceContractBindings, assertSourceContractBindings } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-contract');
const {
  AUDIT_LIMITS,
  EXPECTED_REVIEWED_DIGEST_TUPLES,
  REVIEWED_SELECTION_FLAGS
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-data');

const PREVIOUS_REVIEWED_DIGESTS = Object.freeze({
  v6: { authContractDigest: '4ccd91c544068eb7185d9075d3d7f9f28ce24ccad072c0cd4bc99b5f47df0dc6' },
  v6_birth: { authContractDigest: '4ccd91c544068eb7185d9075d3d7f9f28ce24ccad072c0cd4bc99b5f47df0dc6' },
  v7: { careContractDigest: '9c5d566f4fabdf3ef96ef6e937d6f12be3adc1cb5207ec97292cc40906d4bcba' },
  v8: { careContractDigest: '3b1caba991623b74d8b61b176d4df6877be1db4a782c9d8f65156a3f677b1735' },
  v9: { careContractDigest: '689f5e2b9466c6a74665d9b81a2c88e04632843b4a9687dcc6d8f1dac625cd3c' },
  v10: { careContractDigest: '8c4bfa3e818ca3da6e8e396e7d8a5b3b53e52f4ca727f4ffdc6544fd9da022a9' },
  v11_weight_preference: { careContractDigest: 'afca210ca6bd0c98b2cbb76a27206c213f0a186f6ee87c623481e8b4846174ea' }
});

const HISTORICAL_9152_SOURCE_HASHES = Object.freeze({
  'lib/source-ownership.js': 'b7b46b296f8e14c1ef94c92f006b701e4bfed82235351821463c8ae44eeedb85',
  'package.json': 'd44e7250f3ccf7d352fc3040397a842d70f8a7c07f7303e97105673bb7b32ed7',
  'lib/authorization.js': '608835889404b3bc04c958aa724abbe67c0be7be80a8df22a0a4bc8ade424063',
  'lib/arcadia-contract.json': '38e7a0fdb3b129e0ba3b2b2431b81a90bd2d6122adb94486e57256b48d3c6069'
});

const PREVIOUS_8614_SOURCE_HASHES = Object.freeze({
  'lib/source-ownership.js': 'ce0c401a78619a26508ce4d0bb3fba8133f86d4ef50d2e691b134a59ae8900e5',
  'package.json': 'd44e7250f3ccf7d352fc3040397a842d70f8a7c07f7303e97105673bb7b32ed7',
  'lib/authorization.js': '608835889404b3bc04c958aa724abbe67c0be7be80a8df22a0a4bc8ade424063',
  'lib/arcadia-contract.json': '38e7a0fdb3b129e0ba3b2b2431b81a90bd2d6122adb94486e57256b48d3c6069'
});

const PRIOR_CARE_DIGESTS = Object.freeze({
  v7: '755f6477d7bf604dca3d503b872b792b99508d6f370705560ee13a1e0072b8cd',
  v8: '4bd8d8a2ba57e91aea201d967e9aaf54a357ce9808e344ec3492c7e8652f6ded',
  v9: 'd73c332b63f47a82f374a6bb3216710afbb8a3b7a244fb45616606af8c793e0d',
  v10: 'a2038e9130208011a1857fb3a794c3486faea543a265c29129a23dff0d5f7e7d',
  v11_weight_preference: '1d4e5ef34d571813fa2819a120d132b649739eb263d4ff47ec71511f88d6786a'
});

function reviewedRevisionSourceBytes(revision, expectedHashes) {
  const root = path.resolve(__dirname, '..');
  const bytes = new Map();
  const env = { PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0' };
  for (const [file, digest] of Object.entries(expectedHashes)) {
    const blob = execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', 'show', `${revision}:${file}`], {
      cwd: root, encoding: null, maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
      env
    });
    expect(crypto.createHash('sha256').update(blob).digest('hex')).toBe(digest);
    bytes.set(path.resolve(root, file), blob);
  }
  return bytes;
}

describe('BW-C20 Keeper source bindings canary verification', () => {
  test('reviewed UI source transition recomputes 9152, 8614, and current tuples for all 15 static selections', () => {
    const historical9152 = reviewedRevisionSourceBytes('9152f2692a90eaa13186067bdc47504f748ba0cc', HISTORICAL_9152_SOURCE_HASHES);
    const previous8614 = reviewedRevisionSourceBytes('8614c0b0c3c653dba3f6e95b94b30a084615dae6', PREVIOUS_8614_SOURCE_HASHES);
    const readWith = sourceBytes => ({
      readSourceBytes: (_relative, absolute) => sourceBytes.get(absolute) || fs.readFileSync(absolute)
    });
    const changedTupleFields = [];

    for (const [key, flags] of Object.entries(REVIEWED_SELECTION_FLAGS)) {
      const options = Object.fromEntries(flags.map(flag => [flag, true]));
      const current = computeSourceContractBindings(options);
      const previous = computeSourceContractBindings(options, readWith(previous8614));
      const historical = computeSourceContractBindings(options, readWith(historical9152));
      const currentTuple = EXPECTED_REVIEWED_DIGEST_TUPLES[key];
      const previousTuple = { ...currentTuple, ...PREVIOUS_REVIEWED_DIGESTS[key] };
      const historicalTuple = { ...previousTuple,
        ...(Object.hasOwn(PRIOR_CARE_DIGESTS, key) ? { careContractDigest: PRIOR_CARE_DIGESTS[key] } : {}) };

      for (const [field, expected] of Object.entries(currentTuple)) expect(current[field]).toBe(expected);
      for (const [field, expected] of Object.entries(previousTuple)) expect(previous[field]).toBe(expected);
      for (const [field, expected] of Object.entries(historicalTuple)) expect(historical[field]).toBe(expected);
      for (const field of Object.keys(currentTuple).filter(field => field !== 'contractVersion')) {
        if (previousTuple[field] !== currentTuple[field]) changedTupleFields.push(`${key}.${field}`);
      }

      const audit = auditWriterDispositions({ options });
      expect(audit.valid).toBe(true);
      expect(audit.selection.reviewed).toBe(true);
      expect(audit.selection.contractDigests).toEqual(Object.fromEntries(
        Object.entries(currentTuple).filter(([field]) => field.endsWith('ContractDigest'))
      ));
      expect(audit.issues).toEqual([]);
      expect(audit.unknownClaims).toEqual([]);
      expect(audit.evidenceLevel).toBe('static-source-audit');
      expect(audit.limits).toEqual(AUDIT_LIMITS);
      expect(audit.selection.careWorkflows).toEqual(current.careWorkflows || null);
      const careFacets = audit.rows.flatMap(row => row.facets).filter(facet => facet.careWorkflow);
      expect(careFacets.every(facet => options.careEnabled || facet.selected === false)).toBe(true);
    }

    expect(changedTupleFields.sort()).toEqual([
      'v6.authContractDigest',
      'v6_birth.authContractDigest',
      'v7.careContractDigest',
      'v8.careContractDigest',
      'v9.careContractDigest',
      'v10.careContractDigest',
      'v11_weight_preference.careContractDigest'
    ].sort());
  });

  test.each(Object.entries(PRIOR_CARE_DIGESTS))('refreshed synthetic %s tuple passes while its prior care digest remains rejected', (key, priorCareDigest) => {
    const options = Object.fromEntries(REVIEWED_SELECTION_FLAGS[key].map(flag => [flag, true]));
    const current = computeSourceContractBindings(options);
    expect(assertSourceContractBindings(current)).toEqual(current);
    expect(() => assertSourceContractBindings({ ...current, careContractDigest: priorCareDigest }))
      .toThrow(expect.objectContaining({ code: 'SOURCE_CONTRACT_MISMATCH' }));
  });

  test('negative canary: otherwise valid v6 and v6_birth bindings remain invalid when only auth digest is altered', () => {
    const v6Options = [
      { continuityEnabled: true, reservedPublication: true, authOutboxEnabled: true },
      { continuityEnabled: true, reservedPublication: true, authOutboxEnabled: true, birthEnabled: true }
    ];
    for (const options of v6Options) {
      const positiveRes = auditWriterDispositions({ options });
      expect(positiveRes.valid).toBe(true);
      expect(positiveRes.selection.reviewed).toBe(true);
      expect(positiveRes.issues).toHaveLength(0);
      const key = options.birthEnabled ? 'v6_birth' : 'v6';
      expect(positiveRes.selection.contractDigests.authContractDigest)
        .toBe(EXPECTED_REVIEWED_DIGEST_TUPLES[key].authContractDigest);
    }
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
        expect(res.selection.contractDigests.authContractDigest)
          .not.toBe(PREVIOUS_REVIEWED_DIGESTS.v6.authContractDigest);
        expect(res.selection.contractDigests.projectionContractDigest).toBe(bindings.projectionContractDigest);
        expect(res.selection.contractDigests.ledgerContractDigest).toBe(bindings.ledgerContractDigest);
        expect(res.selection.contractDigests.writersContractDigest).toBe(bindings.writersContractDigest);
        expect(res.selection.contractDigests.continuityContractDigest).toBe(bindings.continuityContractDigest);
        expect(res.selection.contractDigests.reservedContractDigest).toBe(bindings.reservedContractDigest);
        if (options.birthEnabled) {
          expect(res.selection.contractDigests.birthContractDigest).toBe(bindings.birthContractDigest);
        } else {
          expect(res.selection.contractDigests.birthContractDigest).toBeUndefined();
          expect(bindings.birthContractDigest).toBeUndefined();
        }
      }
    } finally {
      readSpy.mockRestore();
    }
  });

  test('negative canaries: all five care selections remain invalid when auth or arcadia source inputs drift', () => {
    const careSelections = [
      { key: 'v7', options: { careEnabled: true } },
      { key: 'v8', options: { careEnabled: true, lengthEnabled: true } },
      { key: 'v9', options: { careEnabled: true, lengthEnabled: true, lengthPreferenceEnabled: true } },
      { key: 'v10', options: { careEnabled: true, lengthEnabled: true, lengthPreferenceEnabled: true, continuityEnabled: true, careContinuityEnabled: true } },
      { key: 'v11_weight_preference', options: { careEnabled: true, weightPreferenceEnabled: true } }
    ];

    const originalDigests = new Map();
    for (const sel of careSelections) {
      const positiveRes = auditWriterDispositions({ options: sel.options });
      expect(positiveRes.valid).toBe(true);
      expect(positiveRes.selection.reviewed).toBe(true);
      expect(positiveRes.issues).toHaveLength(0);
      expect(positiveRes.selection.contractDigests.careContractDigest)
        .toBe(EXPECTED_REVIEWED_DIGEST_TUPLES[sel.key].careContractDigest);
      originalDigests.set(sel.key, positiveRes.selection.contractDigests);
    }

    const driftTargets = [
      { fileSuffix: 'lib/authorization.js', tamperedBytes: Buffer.from('\n// tampered auth care canary\n') },
      { fileSuffix: 'lib/arcadia-contract.json', tamperedBytes: Buffer.from('\n// tampered arcadia care canary\n') }
    ];

    for (const target of driftTargets) {
      const originalReadFileSync = fs.readFileSync.bind(fs);
      const readSpy = jest.spyOn(fs, 'readFileSync').mockImplementation((targetPath, ...args) => {
        if (typeof targetPath === 'string' && targetPath.endsWith(target.fileSuffix)) {
          const content = originalReadFileSync(targetPath, ...args);
          return Buffer.concat([Buffer.from(content), target.tamperedBytes]);
        }
        return originalReadFileSync(targetPath, ...args);
      });

      try {
        for (const sel of careSelections) {
          const res = auditWriterDispositions({ options: sel.options });
          expect(res.valid).toBe(false);
          expect(res.selection.reviewed).toBe(false);
          expect(res.issues).toContainEqual(expect.stringMatching(/Contract selection or complete digest tuple is not the reviewed baseline/));
          const bindings = computeSourceContractBindings(sel.options);
          expect(res.selection.contractDigests.careContractDigest).toBe(bindings.careContractDigest);
          expect(res.selection.contractDigests.careContractDigest)
            .not.toBe(EXPECTED_REVIEWED_DIGEST_TUPLES[sel.key].careContractDigest);
          for (const [field, digest] of Object.entries(originalDigests.get(sel.key)).filter(([field]) => field !== 'careContractDigest')) {
            expect(res.selection.contractDigests[field]).toBe(digest);
          }
          expect(res.selection.contractDigests.projectionContractDigest).toBe(bindings.projectionContractDigest);
          expect(res.selection.contractDigests.ledgerContractDigest).toBe(bindings.ledgerContractDigest);
          expect(res.selection.contractDigests.writersContractDigest).toBe(bindings.writersContractDigest);
          if (sel.options.continuityEnabled) {
            expect(res.selection.contractDigests.continuityContractDigest).toBe(bindings.continuityContractDigest);
          } else {
            expect(res.selection.contractDigests.continuityContractDigest).toBeUndefined();
            expect(bindings.continuityContractDigest).toBeUndefined();
          }
        }
      } finally {
        readSpy.mockRestore();
      }
    }
  });
});
