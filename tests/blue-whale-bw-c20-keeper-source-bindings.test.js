'use strict';

const fs = require('fs');
const { auditWriterDispositions } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions');
const { computeSourceContractBindings } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-contract');

describe('BW-C20 Keeper source bindings canary verification', () => {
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
        }
      }
    } finally {
      readSpy.mockRestore();
    }
  });

  test('negative canaries: all five care selections remain invalid when auth or arcadia source inputs drift', () => {
    const careSelections = [
      { key: 'v7', options: { careEnabled: true }, baselineCareDigest: '6fcb2cfad8aebea707c6456fe9edc78c7bc96418b94466f0f5d8b9fd8b6741fa' },
      { key: 'v8', options: { careEnabled: true, lengthEnabled: true }, baselineCareDigest: '3f3c04c0ae9af9296c84e23481e80b5cbda1a1d41b6ab4c559b4b75c2d2b20c0' },
      { key: 'v9', options: { careEnabled: true, lengthEnabled: true, lengthPreferenceEnabled: true }, baselineCareDigest: '871c8b25d2b6eaa69f31896f081642e796490cd06512004a5bd6f4680f3e7b7b' },
      { key: 'v10', options: { careEnabled: true, lengthEnabled: true, lengthPreferenceEnabled: true, continuityEnabled: true, careContinuityEnabled: true }, baselineCareDigest: '22218e988fdefde12dbef2febc05722d82d063263bcd279d43deaea7f6ded36c' },
      { key: 'v11_weight_preference', options: { careEnabled: true, weightPreferenceEnabled: true }, baselineCareDigest: 'ebf53df7cee8bfc803f1b39de3ad47e2f06e653b5525b43c69a10c8f31040d4a' }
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
          for (const [field, digest] of Object.entries(originalDigests.get(sel.key))) {
            if (field !== 'careContractDigest') expect(res.selection.contractDigests[field]).toBe(digest);
          }
          expect(res.selection.contractDigests.projectionContractDigest).toBe(bindings.projectionContractDigest);
          expect(res.selection.contractDigests.ledgerContractDigest).toBe(bindings.ledgerContractDigest);
          expect(res.selection.contractDigests.writersContractDigest).toBe(bindings.writersContractDigest);
          if (sel.options.continuityEnabled) {
            expect(res.selection.contractDigests.continuityContractDigest).toBe(bindings.continuityContractDigest);
          }
        }
      } finally {
        readSpy.mockRestore();
      }
    }
  });
});
