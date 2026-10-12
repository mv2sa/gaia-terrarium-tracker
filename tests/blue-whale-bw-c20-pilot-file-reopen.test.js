'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  createPilotFileCohort,
  reopenPilotFileCohort,
  validateEnrolledPilotCohort
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-cohort');
const { verifyPilotFileCohortReopen } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-reopen');
const { createPilotFileFixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-fixtures');
const {
  UnknownTerrariumError,
  BlockedStateError,
  IntegrityViolationError,
  IncarnationMismatchError,
  FilePublisherError
} = require('../tools/blue-whale/bw-c20-durable-admission/file-errors');

describe('BW-C20 Pilot File Cohort Reopen Lane', () => {
  let tmpRoot;
  let fixture;

  function reopenFixture(overrides = {}) {
    return createPilotFileCohort({
      root: fixture.root,
      roots: fixture.roots,
      journalRoot: fixture.journalRoot,
      registry: fixture.registry,
      incarnations: fixture.incarnations,
      terrariumId: 'forest-1',
      reopenOnly: true,
      ...overrides
    });
  }

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-pilot-reopen-test-'));
    fs.chmodSync(tmpRoot, 0o700);

    fixture = createPilotFileFixture({
      root: tmpRoot,
      terrariumId: 'forest-1',
      historyRows: 3
    });
  });

  afterEach(() => {
    if (fixture) {
      fixture.cleanup();
    }
    if (fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('same persisted fixture normal close/reopen works and resumes mutations', async () => {
    const cohort = fixture.cohort;

    await cohort.appendObservation({
      transactionId: 'tx-obs-seq-1',
      terrariumId: 'forest-1',
      record: {
        timestamp: '2026-10-01T11:00:00.000Z',
        resident_sighted: true,
        resident_notes: 'Observation before close'
      }
    });

    const initialProfilePath = path.join(fixture.roots.R, 'forest-1', `${fixture.residentArchived}.json`);
    const initialDoc = JSON.parse(fs.readFileSync(initialProfilePath, 'utf8'));

    await cohort.putProfile({
      transactionId: 'tx-prof-seq-2',
      terrariumId: 'forest-1',
      residentId: fixture.residentArchived,
      contextEpoch: cohort.contextEvidence.contextEpoch,
      expectedRevision: initialDoc.revision,
      profile: {
        story: 'Story before close',
        highlights: []
      }
    });

    const cursorBeforeClose = cohort.cursor();
    expect(cursorBeforeClose.sequence).toBe('2');

    const recordsBeforeClose = cohort.readRange({
      after: { sequence: '0', digest: '0'.repeat(64), rootIncarnations: fixture.incarnations },
      through: cursorBeforeClose
    });
    expect(recordsBeforeClose).toHaveLength(2);

    cohort.close();
    expect(cohort.isOpen()).toBe(false);

    const reopened = reopenFixture();
    expect(reopened.isOpen()).toBe(true);

    const cursorAfterReopen = reopened.cursor();
    expect(cursorAfterReopen.sequence).toBe(cursorBeforeClose.sequence);
    expect(cursorAfterReopen.digest).toBe(cursorBeforeClose.digest);

    const recordsAfterReopen = reopened.readRange({
      after: { sequence: '0', digest: '0'.repeat(64), rootIncarnations: fixture.incarnations },
      through: cursorAfterReopen
    });
    expect(recordsAfterReopen).toEqual(recordsBeforeClose);

    await reopened.appendObservation({
      transactionId: 'tx-obs-seq-3',
      terrariumId: 'forest-1',
      record: {
        timestamp: '2026-10-01T12:00:00.000Z',
        resident_sighted: true,
        resident_notes: 'Observation after reopen'
      }
    });

    expect(reopened.cursor().sequence).toBe('3');
    reopened.close();
    expect(reopened.isOpen()).toBe(false);

    const reopenedSecondTime = reopenPilotFileCohort({
      root: fixture.root,
      roots: fixture.roots,
      journalRoot: fixture.journalRoot,
      registry: fixture.registry,
      incarnations: fixture.incarnations,
      terrariumId: 'forest-1'
    });
    expect(reopenedSecondTime.isOpen()).toBe(true);
    expect(reopenedSecondTime.cursor().sequence).toBe('3');
    reopenedSecondTime.close();
  });

  describe('absent artifacts fail closed and do NOT recreate missing state', () => {
    beforeEach(() => {
      fixture.cohort.close();
    });

    test.each([
      ['root N', () => fs.rmSync(fixture.roots.N, { recursive: true, force: true }), () => fixture.roots.N, FilePublisherError],
      ['root T', () => fs.rmSync(fixture.roots.T, { recursive: true, force: true }), () => fixture.roots.T, FilePublisherError],
      ['root R', () => fs.rmSync(fixture.roots.R, { recursive: true, force: true }), () => fixture.roots.R, FilePublisherError],
      ['baseline json', () => fs.unlinkSync(path.join(fixture.roots.N, 'forest-1', 'enclosure_baseline.json')), () => path.join(fixture.roots.N, 'forest-1', 'enclosure_baseline.json'), BlockedStateError],
      ['baseline directory', () => fs.rmSync(path.join(fixture.roots.N, 'forest-1'), { recursive: true, force: true }), () => path.join(fixture.roots.N, 'forest-1'), BlockedStateError],
      ['binding.json', () => fs.unlinkSync(path.join(fixture.journalRoot, 'binding.json')), () => path.join(fixture.journalRoot, 'binding.json'), BlockedStateError],
      ['marker N', () => fs.unlinkSync(path.join(fixture.roots.N, '.bw-research-incarnation')), () => path.join(fixture.roots.N, '.bw-research-incarnation'), IncarnationMismatchError],
      ['empty T marker', () => fs.unlinkSync(path.join(fixture.roots.T, '.bw-research-incarnation')), () => path.join(fixture.roots.T, '.bw-research-incarnation'), IncarnationMismatchError],
      ['marker R', () => fs.unlinkSync(path.join(fixture.roots.R, '.bw-research-incarnation')), () => path.join(fixture.roots.R, '.bw-research-incarnation'), IncarnationMismatchError],
      ['publications.jsonl', () => fs.unlinkSync(path.join(fixture.journalRoot, 'publications', 'publications.jsonl')), () => path.join(fixture.journalRoot, 'publications', 'publications.jsonl'), BlockedStateError],
      ['publication-tip.json', () => fs.unlinkSync(path.join(fixture.journalRoot, 'publications', 'publication-tip.json')), () => path.join(fixture.journalRoot, 'publications', 'publication-tip.json'), BlockedStateError],
      ['intents directory', () => fs.rmSync(path.join(fixture.journalRoot, 'intents'), { recursive: true, force: true }), () => path.join(fixture.journalRoot, 'intents'), BlockedStateError]
    ])('absent %s fails closed without recreation', (_, removeFn, pathFn, errorType) => {
      removeFn();
      expect(fs.existsSync(pathFn())).toBe(false);
      expect(() => reopenFixture()).toThrow(errorType);
      expect(fs.existsSync(pathFn())).toBe(false);
    });
  });

  describe('corrupt history fails closed retaining source bytes', () => {
    test.each([
      ['torn publication log (missing trailing newline)', original => original.slice(0, -1)],
      ['malformed JSON line in publication log', () => '{"corrupted_raw_bytes": missing_brackets\n'],
      ['digest corruption in publication log', original => {
        const parsed = JSON.parse(original.trim());
        parsed.digest = 'a'.repeat(64);
        return JSON.stringify(parsed) + '\n';
      }]
    ])('%s fails closed retaining bytes', async (_, corruptFn) => {
      const cohort = fixture.cohort;
      await cohort.appendObservation({
        transactionId: 'tx-obs-to-corrupt',
        terrariumId: 'forest-1',
        record: { timestamp: '2026-10-01T12:00:00.000Z', resident_sighted: true }
      });
      cohort.close();

      const pubsLogPath = path.join(fixture.journalRoot, 'publications', 'publications.jsonl');
      const originalContent = fs.readFileSync(pubsLogPath, 'utf8');
      const corruptedContent = corruptFn(originalContent);
      fs.writeFileSync(pubsLogPath, corruptedContent, { mode: 0o600 });

      expect(() => reopenFixture()).toThrow(IntegrityViolationError);
      expect(fs.readFileSync(pubsLogPath, 'utf8')).toBe(corruptedContent);
    });
  });

  describe('partial intent remains preserved and rejected with no autoheal', () => {
    test('partial intent file is preserved on reopen, write is rejected, recovery separately callable', async () => {
      fixture.cohort.close();

      const intentsDir = path.join(fixture.journalRoot, 'intents');
      const intentPath = path.join(intentsDir, 'tx-unresolved-1.json');
      const intentData = {
        transactionId: 'tx-unresolved-1',
        kind: 'observation_append',
        root: 'N',
        path: 'forest-1/observations/2026-10-01-observations.jsonl',
        sourceIncarnation: fixture.incarnations.N,
        basis: {
          terrariumId: 'forest-1',
          observationState: {
            category: 'observation',
            capturedRawSize: 99999,
            completedLfOffset: 99999,
            rawCarryHex: '',
            lastEofFragmentHash: null,
            publicationSequence: '0',
            publicationDigest: '0'.repeat(64)
          }
        },
        expectedStart: 99999,
        expectedEnd: 100050,
        expectedBytesHash: 'f'.repeat(64),
        requestDigest: 'e'.repeat(64)
      };
      fs.writeFileSync(intentPath, JSON.stringify(intentData, null, 2) + '\n', { mode: 0o600 });

      const reopened = reopenFixture();
      expect(reopened.isOpen()).toBe(true);
      expect(fs.existsSync(intentPath)).toBe(true);
      expect(JSON.parse(fs.readFileSync(intentPath, 'utf8'))).toEqual(intentData);

      await expect(reopened.appendObservation({
        transactionId: 'tx-obs-blocked-by-intent',
        terrariumId: 'forest-1',
        record: { timestamp: '2026-10-01T15:00:00.000Z', resident_sighted: true }
      })).rejects.toThrow(BlockedStateError);

      await expect(reopened.putProfile({
        transactionId: 'tx-prof-blocked-by-intent',
        terrariumId: 'forest-1',
        residentId: fixture.residentArchived,
        contextEpoch: reopened.contextEvidence.contextEpoch,
        expectedRevision: null,
        profile: { story: 'Blocked' }
      })).rejects.toThrow(BlockedStateError);

      expect(fs.existsSync(intentPath)).toBe(true);

      const recoveryOutcomes = await reopened.recover();
      expect(recoveryOutcomes).toHaveLength(1);
      expect(recoveryOutcomes[0].status).toBe('BLOCKED');
      expect(recoveryOutcomes[0].reason).toBe('conflicting-or-partial-state');
      expect(fs.existsSync(intentPath)).toBe(true);

      reopened.close();
    });

    test('corrupt intent JSON residue remains preserved and blocks mutations', async () => {
      fixture.cohort.close();

      const intentsDir = path.join(fixture.journalRoot, 'intents');
      const corruptIntentPath = path.join(intentsDir, 'tx-corrupt-intent.json');
      fs.writeFileSync(corruptIntentPath, '{"broken_json":\n', { mode: 0o600 });

      const reopened = reopenFixture();
      expect(reopened.isOpen()).toBe(true);
      expect(fs.existsSync(corruptIntentPath)).toBe(true);

      await expect(reopened.appendObservation({
        transactionId: 'tx-obs-fail-corrupt',
        terrariumId: 'forest-1',
        record: { timestamp: '2026-10-01T15:00:00.000Z', resident_sighted: true }
      })).rejects.toThrow(BlockedStateError);

      const outcomes = await reopened.recover();
      expect(outcomes[0].status).toBe('BLOCKED');
      expect(outcomes[0].reason).toBe('corrupt-intent-residue');
      expect(fs.existsSync(corruptIntentPath)).toBe(true);

      reopened.close();
    });
  });

  describe('wrong arbitrary tid fails before paths', () => {
    test('unknown explicit tid fails before resolving paths or checking filesystem', () => {
      const nonExistentPath = path.join(fixture.root, 'never-created-path-' + Date.now());
      expect(() => {
        reopenFixture({
          root: nonExistentPath,
          terrariumId: 'unknown-tid-999',
          registry: { version: 1, terrariums: [{ id: 'forest-1' }], contexts: {} }
        });
      }).toThrow(UnknownTerrariumError);
      expect(fs.existsSync(nonExistentPath)).toBe(false);
    });

    test('path traversal in terrariumId fails before path checks', () => {
      expect(() => {
        reopenFixture({ terrariumId: '../forest-escape' });
      }).toThrow(UnknownTerrariumError);
    });

    test('arbitrary valid registered tid is accepted by registry check', () => {
      const customTid = 'desert-custom-42';
      const customRegistry = {
        version: 1,
        terrariums: [{ id: customTid, name: 'Custom Desert' }],
        contexts: {}
      };
      expect(() => {
        reopenFixture({
          registry: customRegistry,
          terrariumId: customTid
        });
      }).toThrow(BlockedStateError);
    });

    test('verifyPilotFileCohortReopen rejects invalid/unknown explicit tid before filesystem paths', () => {
      expect(() => {
        verifyPilotFileCohortReopen({
          roots: { N: '/nonexistent/N', T: '/nonexistent/T', R: '/nonexistent/R' },
          journalRoot: '/nonexistent/journal',
          terrariumId: 'unregistered-tid',
          registry: { version: 1, terrariums: [{ id: 'forest-1' }] },
          incarnations: fixture.incarnations
        });
      }).toThrow(UnknownTerrariumError);
    });
  });

  describe('capabilities and method security guards', () => {
    test('cohort is frozen: direct property mutation throws in strict mode', () => {
      const cohort = fixture.cohort;
      expect(Object.isFrozen(cohort)).toBe(true);
      expect(() => { cohort.cursor = () => ({ fake: true }); }).toThrow(TypeError);
      expect(() => { cohort.isOpen = () => false; }).toThrow(TypeError);
    });

    test.each([
      ['shallow clone', c => ({ ...c })],
      ['prototypal inheritance', c => Object.create(c)],
      ['proxy', c => new Proxy(c, {})]
    ])('validateEnrolledPilotCohort rejects %s with FORGED_SOURCE_CONTEXT', (_, wrapperFn) => {
      const cohort = fixture.cohort;
      expect(validateEnrolledPilotCohort(cohort)).toBeDefined();
      expect(() => validateEnrolledPilotCohort(wrapperFn(cohort))).toThrow(
        expect.objectContaining({ code: 'UNSUPPORTED_NATIVE_SOURCE', reason: 'FORGED_SOURCE_CONTEXT' })
      );
    });

    test.each([
      ['cursor', { cursor: () => ({ sequence: '999', digest: 'fake' }) }],
      ['recover', { recover: async () => [] }],
      ['readRange', { readRange: () => [] }]
    ])('validateEnrolledPilotCohort detects replaced method %s', (_, methodOverride) => {
      const fake = { ...fixture.cohort, ...methodOverride };
      expect(() => validateEnrolledPilotCohort(fake)).toThrow(
        expect.objectContaining({ code: 'UNSUPPORTED_NATIVE_SOURCE', reason: 'FORGED_SOURCE_CONTEXT' })
      );
    });

    test('closed handle rejects with COHORT_CLOSED regardless of caller-supplied isOpen', () => {
      const cohort = fixture.cohort;
      cohort.close();
      expect(() => validateEnrolledPilotCohort(cohort)).toThrow(
        expect.objectContaining({ code: 'UNSUPPORTED_NATIVE_SOURCE', reason: 'COHORT_CLOSED' })
      );
      expect(() => validateEnrolledPilotCohort({ ...cohort, isOpen: () => true })).toThrow(
        expect.objectContaining({ code: 'UNSUPPORTED_NATIVE_SOURCE', reason: 'FORGED_SOURCE_CONTEXT' })
      );
    });

    test('existing guards on expectedRoots, expectedJournalRoot, expectedIncarnations remain enforced', () => {
      const cohort = fixture.cohort;
      expect(() => validateEnrolledPilotCohort(cohort, { expectedJournalRoot: '/mismatched/journal' })).toThrow(
        expect.objectContaining({ code: 'UNSUPPORTED_NATIVE_SOURCE', reason: 'ROOT_PATH_MISMATCH' })
      );
      expect(() => validateEnrolledPilotCohort(cohort, {
        expectedRoots: { N: '/mismatched/N', T: fixture.roots.T, R: fixture.roots.R }
      })).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_NATIVE_SOURCE', reason: 'ROOT_PATH_MISMATCH' }));
      expect(() => validateEnrolledPilotCohort(cohort, {
        expectedIncarnations: { N: 'forged-inc', T: fixture.incarnations.T, R: fixture.incarnations.R }
      })).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_NATIVE_SOURCE', reason: 'INCARNATION_MISMATCH' }));
    });
  });

  describe('default create behavior regression', () => {
    test('default createPilotFileCohort (reopenOnly: false) generates complete fixture as before', () => {
      const freshRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-fresh-default-'));
      fs.chmodSync(freshRoot, 0o700);

      try {
        const cohort = createPilotFileCohort({
          root: freshRoot,
          terrariumId: 'forest-1',
          historyRows: 2
        });

        expect(cohort.isOpen()).toBe(true);
        expect(fs.existsSync(path.join(freshRoot, 'N', 'forest-1', 'enclosure_baseline.json'))).toBe(true);
        expect(fs.existsSync(path.join(freshRoot, 'pilot-journal', 'binding.json'))).toBe(true);
        expect(fs.existsSync(path.join(freshRoot, 'pilot-journal', 'publications', 'publications.jsonl'))).toBe(true);
        expect(fs.existsSync(path.join(freshRoot, 'pilot-journal', 'publications', 'publication-tip.json'))).toBe(true);
        expect(fs.existsSync(path.join(freshRoot, 'N', '.bw-research-incarnation'))).toBe(true);
        expect(fs.existsSync(path.join(freshRoot, 'T', '.bw-research-incarnation'))).toBe(true);
        expect(fs.existsSync(path.join(freshRoot, 'R', '.bw-research-incarnation'))).toBe(true);

        cohort.close();
      } finally {
        if (fs.existsSync(freshRoot)) {
          fs.rmSync(freshRoot, { recursive: true, force: true });
        }
      }
    });
  });
});
