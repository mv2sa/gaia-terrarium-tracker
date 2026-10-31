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
      { key: 'v7', options: { careEnabled: true }, baselineCareDigest: '143cc201a0f8506b815274a6abd84e9cbd85977dce1d0688763ef48d0432e246' },
      { key: 'v8', options: { careEnabled: true, lengthEnabled: true }, baselineCareDigest: '5ba7e5f3411b506bc8cfb0740568685f7ae408a9a0edebe95c1be6da0dc6a6c1' },
      { key: 'v9', options: { careEnabled: true, lengthEnabled: true, lengthPreferenceEnabled: true }, baselineCareDigest: '3aa0bfce029a47034574d6c7e3d94cee9a90db3b05d7115726e955585fa135e2' },
      { key: 'v10', options: { careEnabled: true, lengthEnabled: true, lengthPreferenceEnabled: true, continuityEnabled: true, careContinuityEnabled: true }, baselineCareDigest: '8a21dcdbd2aefba19b87b3dbe028c3b0ecaaec9409b99ac66b4086a5f06a9baa' },
      { key: 'v11_weight_preference', options: { careEnabled: true, weightPreferenceEnabled: true }, baselineCareDigest: 'a182a0a32b0142b31c9a36179f1a71b5f50773441c5436f180d99c4d8fd37477' }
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
