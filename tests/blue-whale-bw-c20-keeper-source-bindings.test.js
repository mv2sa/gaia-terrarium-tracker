'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { auditWriterDispositions } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions');
const { computeSourceContractBindings, assertSourceContractBindings } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-contract');
const { EXPECTED_REVIEWED_DIGEST_TUPLES, REVIEWED_SELECTION_FLAGS } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-data');

const PRIOR_CARE_DIGESTS = Object.freeze({
  v7: '755f6477d7bf604dca3d503b872b792b99508d6f370705560ee13a1e0072b8cd',
  v8: '4bd8d8a2ba57e91aea201d967e9aaf54a357ce9808e344ec3492c7e8652f6ded',
  v9: 'd73c332b63f47a82f374a6bb3216710afbb8a3b7a244fb45616606af8c793e0d',
  v10: 'a2038e9130208011a1857fb3a794c3486faea543a265c29129a23dff0d5f7e7d',
  v11_weight_preference: '1d4e5ef34d571813fa2819a120d132b649739eb263d4ff47ec71511f88d6786a'
});

function baselineSourceBytes() {
  const root = path.resolve(__dirname, '..');
  const baseline = '9152f2692a90eaa13186067bdc47504f748ba0cc';
  const expected = {
    'lib/source-ownership.js': 'b7b46b296f8e14c1ef94c92f006b701e4bfed82235351821463c8ae44eeedb85',
    'package.json': 'd44e7250f3ccf7d352fc3040397a842d70f8a7c07f7303e97105673bb7b32ed7'
  };
  const bytes = new Map();
  for (const [file, digest] of Object.entries(expected)) {
    const blob = execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', 'show', `${baseline}:${file}`], {
      cwd: root, encoding: null, maxBuffer: 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0' }
    });
    expect(crypto.createHash('sha256').update(blob).digest('hex')).toBe(digest);
    bytes.set(path.join(root, file), blob);
  }
  return bytes;
}

describe('BW-C20 Keeper source bindings canary verification', () => {
  test.each(Object.entries(REVIEWED_SELECTION_FLAGS))('delivery-only inventory refresh restores authoritative baseline tuple %s', (key, flags) => {
    const old = baselineSourceBytes();
    const options = Object.fromEntries(flags.map(flag => [flag, true]));
    const current = computeSourceContractBindings(options);
    // Historical blobs are data passed only through the existing test-only reader;
    // no historical JavaScript is executed and no live enrollment is read.
    const restored = computeSourceContractBindings(options, {
      readSourceBytes: (_relative, absolute) => old.get(absolute) || fs.readFileSync(absolute)
    });
    const expected = EXPECTED_REVIEWED_DIGEST_TUPLES[key];
    for (const [field, value] of Object.entries(expected)) {
      expect(restored[field]).toBe(field === 'careContractDigest' ? PRIOR_CARE_DIGESTS[key] : value);
    }
    for (const [field, value] of Object.entries(current).filter(([field]) => field !== 'careContractDigest')) {
      expect(value).toEqual(restored[field]);
    }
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
      expect(positiveRes.selection.contractDigests.authContractDigest).toBe('4ccd91c544068eb7185d9075d3d7f9f28ce24ccad072c0cd4bc99b5f47df0dc6');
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
        expect(res.selection.contractDigests.authContractDigest).not.toBe('4ccd91c544068eb7185d9075d3d7f9f28ce24ccad072c0cd4bc99b5f47df0dc6');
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
      { key: 'v7', options: { careEnabled: true }, baselineCareDigest: '9c5d566f4fabdf3ef96ef6e937d6f12be3adc1cb5207ec97292cc40906d4bcba' },
      { key: 'v8', options: { careEnabled: true, lengthEnabled: true }, baselineCareDigest: '3b1caba991623b74d8b61b176d4df6877be1db4a782c9d8f65156a3f677b1735' },
      { key: 'v9', options: { careEnabled: true, lengthEnabled: true, lengthPreferenceEnabled: true }, baselineCareDigest: '689f5e2b9466c6a74665d9b81a2c88e04632843b4a9687dcc6d8f1dac625cd3c' },
      { key: 'v10', options: { careEnabled: true, lengthEnabled: true, lengthPreferenceEnabled: true, continuityEnabled: true, careContinuityEnabled: true }, baselineCareDigest: '8c4bfa3e818ca3da6e8e396e7d8a5b3b53e52f4ca727f4ffdc6544fd9da022a9' },
      { key: 'v11_weight_preference', options: { careEnabled: true, weightPreferenceEnabled: true }, baselineCareDigest: 'afca210ca6bd0c98b2cbb76a27206c213f0a186f6ee87c623481e8b4846174ea' }
    ];

    const originalDigests = new Map();
    for (const sel of careSelections) {
      const positiveRes = auditWriterDispositions({ options: sel.options });
      expect(positiveRes.valid).toBe(true);
      expect(positiveRes.selection.reviewed).toBe(true);
      expect(positiveRes.issues).toHaveLength(0);
      expect(positiveRes.selection.contractDigests.careContractDigest).toBe(sel.baselineCareDigest);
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
          expect(res.selection.contractDigests.careContractDigest).not.toBe(sel.baselineCareDigest);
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
