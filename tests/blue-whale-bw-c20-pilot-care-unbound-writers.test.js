'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createPilotFileFixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-fixtures');
const { createEnrolledCareFixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-care-fixtures');
const { createAuthorityApi } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-care-operation-ids');

function snapshotTree(rootPath) {
  const result = [];
  if (!fs.existsSync(rootPath)) return result;
  function walk(current) {
    const entries = fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const full = path.join(current, ent.name);
      const rel = path.relative(rootPath, full);
      if (ent.isDirectory()) {
        result.push({ path: rel, kind: 'directory' });
        walk(full);
      } else if (ent.isFile()) {
        const bytes = fs.readFileSync(full);
        result.push({
          path: rel,
          kind: 'file',
          size: bytes.length,
          sha256: crypto.createHash('sha256').update(bytes).digest('hex')
        });
      }
    }
  }
  walk(rootPath);
  return result;
}

describe('Pilot care unbound writers compatibility contract', () => {
  const versions = [
    { name: 'v7', options: { careEnabled: true } },
    { name: 'v8', options: { careEnabled: true, lengthEnabled: true } },
    { name: 'v9', options: { careEnabled: true, lengthEnabled: true, lengthPreferenceEnabled: true } }
  ];

  test.each(versions)('unbound $name cohort allows observation, putProfile, and deleteProfile to COMMIT and advance cursor', async ({ options }) => {
    const scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'unbound-legacy-'));
    const terrariumId = 'forest-unbound-legacy';
    let fileFixture = null;

    try {
      fileFixture = createPilotFileFixture({
        root: path.join(scratchRoot, 'files'),
        terrariumId,
        historyRows: 2,
        ...options
      });

      const { cohort, registry, residentArchived, roots } = fileFixture;
      const contextEpoch = registry.contexts[terrariumId];
      const initialCursor = cohort.cursor();
      const profilePath = path.join(roots.R, terrariumId, `${residentArchived}.json`);
      const initialProfile = JSON.parse(fs.readFileSync(profilePath, 'utf8'));

      // 1. appendObservation
      const op1 = '00000000-0000-4000-8000-000000001001';
      const obsRes = await cohort.appendObservation({
        transactionId: op1,
        terrariumId,
        record: {
          timestamp: '2026-10-01T10:15:00.000Z',
          resident_sighted: true,
          notes: 'unbound legacy observation'
        }
      });
      expect(obsRes.status).toBe('COMMITTED');
      const cursorAfterObs = cohort.cursor();
      expect(cursorAfterObs.sequence).not.toBe(initialCursor.sequence);

      // 2. putProfile on existing residentArchived profile
      const op2 = '00000000-0000-4000-8000-000000001002';
      const putRes = await cohort.putProfile({
        transactionId: op2,
        terrariumId,
        residentId: residentArchived,
        contextEpoch,
        expectedRevision: initialProfile.revision,
        profile: {
          story: 'Updated narrative for unbound legacy writer',
          highlights: []
        }
      });
      expect(putRes.status).toBe('COMMITTED');
      expect(putRes.profile.story).toBe('Updated narrative for unbound legacy writer');
      const cursorAfterPut = cohort.cursor();
      expect(cursorAfterPut.sequence).not.toBe(cursorAfterObs.sequence);

      // 3. deleteProfile on residentArchived
      const op3 = '00000000-0000-4000-8000-000000001003';
      const delRes = await cohort.deleteProfile({
        transactionId: op3,
        terrariumId,
        residentId: residentArchived,
        contextEpoch,
        expectedRevision: putRes.profile.revision
      });
      expect(delRes.status).toBe('COMMITTED');
      const cursorAfterDel = cohort.cursor();
      expect(cursorAfterDel.sequence).not.toBe(cursorAfterPut.sequence);
    } finally {
      if (fileFixture) {
        try { fileFixture.cleanup(); } catch (_) {}
      }
      try { fs.rmSync(scratchRoot, { recursive: true, force: true }); } catch (_) {}
    }
  });

  test('unbound v10 cohort strictly refuses observation, putProfile, and deleteProfile with COHORT_NOT_BOUND without side effects', async () => {
    const scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'unbound-v10-'));
    const terrariumId = 'forest-unbound-v10';
    let fileFixture = null;

    try {
      fileFixture = createPilotFileFixture({
        root: path.join(scratchRoot, 'files'),
        terrariumId,
        historyRows: 2,
        careEnabled: true,
        lengthEnabled: true,
        lengthPreferenceEnabled: true,
        continuityEnabled: true,
        careContinuityEnabled: true
      });

      const { cohort, registry, residentArchived, journalRoot, roots } = fileFixture;
      const contextEpoch = registry.contexts[terrariumId];
      const initialCursor = cohort.cursor();
      const snapshotAll = () => ({
        cursor: cohort.cursor(),
        nativeN: snapshotTree(path.join(roots.N, terrariumId)),
        nativeR: snapshotTree(path.join(roots.R, terrariumId)),
        journal: snapshotTree(journalRoot)
      });
      const beforeState = snapshotAll();

      // 1. appendObservation refusal
      const op1 = '00000000-0000-4000-8000-000000002001';
      await expect(cohort.appendObservation({
        transactionId: op1,
        terrariumId,
        record: {
          timestamp: '2026-10-01T10:20:00.000Z',
          resident_sighted: true,
          notes: 'unbound v10 attempt'
        }
      })).rejects.toMatchObject({
        code: 'CARE_AUTHORITY_REFUSED',
        reason: 'COHORT_NOT_BOUND'
      });
      expect(snapshotAll()).toEqual(beforeState);

      // 2. putProfile refusal
      const profilePath = path.join(roots.R, terrariumId, `${residentArchived}.json`);
      const initialProfile = JSON.parse(fs.readFileSync(profilePath, 'utf8'));
      const op2 = '00000000-0000-4000-8000-000000002002';
      await expect(cohort.putProfile({
        transactionId: op2,
        terrariumId,
        residentId: residentArchived,
        contextEpoch,
        expectedRevision: initialProfile.revision,
        profile: {
          story: 'Unbound v10 put attempt',
          highlights: []
        }
      })).rejects.toMatchObject({
        code: 'CARE_AUTHORITY_REFUSED',
        reason: 'COHORT_NOT_BOUND'
      });
      expect(snapshotAll()).toEqual(beforeState);

      // 3. deleteProfile refusal
      const op3 = '00000000-0000-4000-8000-000000002003';
      await expect(cohort.deleteProfile({
        transactionId: op3,
        terrariumId,
        residentId: residentArchived,
        contextEpoch,
        expectedRevision: initialProfile.revision
      })).rejects.toMatchObject({
        code: 'CARE_AUTHORITY_REFUSED',
        reason: 'COHORT_NOT_BOUND'
      });
      expect(snapshotAll()).toEqual(beforeState);
      expect(cohort.cursor()).toEqual(initialCursor);
    } finally {
      if (fileFixture) {
        try { fileFixture.cleanup(); } catch (_) {}
      }
      try { fs.rmSync(scratchRoot, { recursive: true, force: true }); } catch (_) {}
    }
  });

  test('enrolled v9 cohort survives authority.close() with bindings preserved', async () => {
    const scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'enrolled-v9-close-'));
    const terrariumId = 'forest-enrolled-v9';
    let fixture = null;

    try {
      fixture = await createEnrolledCareFixture({
        scratchRoot,
        terrariumId,
        historyRows: 2,
        lengthEnabled: true,
        lengthPreferenceEnabled: true
      });

      const { authority, source } = fixture;
      const cohort = source.fileCohort;

      // Close authority while cohort remains open
      authority.close();

      // Because bindings survive authority.close(), the cohort remains bound
      // and assertCareOperationIdAvailable routes through the protocol path
      // (which attempts database access on the closed authority) rather than falling back to unbound Promise.resolve(true).
      const authorityMod = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
      const op1 = '00000000-0000-4000-8000-000000003001';
      await expect(authorityMod.assertCareOperationIdAvailable(cohort, op1))
        .rejects.toThrow(/database connection is not open/i);
    } finally {
      if (fixture) {
        try { fixture.cleanup(); } catch (_) {}
      }
      try { fs.rmSync(scratchRoot, { recursive: true, force: true }); } catch (_) {}
    }
  });

  test('createAuthorityApi constructor guard requires all three binding functions', () => {
    expect(() => createAuthorityApi()).toThrow(TypeError);
    expect(() => createAuthorityApi({})).toThrow(TypeError);
    expect(() => createAuthorityApi({ isBound: () => false, protocol: () => ({}) })).toThrow(TypeError);
    expect(() => createAuthorityApi({
      isBound: () => false,
      protocol: () => ({}),
      requiresBinding: 'not-a-function'
    })).toThrow(TypeError);
    expect(() => createAuthorityApi({
      isBound: () => false,
      protocol: () => ({}),
      requiresBinding: () => false
    })).not.toThrow();
  });
});
