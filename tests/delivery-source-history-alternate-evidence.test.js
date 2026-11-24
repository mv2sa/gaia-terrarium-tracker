'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSourceRetentionTestRepository } = require('./helpers/source-retention-test-repository');
const { createSourceJournal } = require('../scripts/delivery/source-journal');
const { initializeSourceHistoryControl, createIsolatedSourceHistoryAdoption } = require('../scripts/delivery/source-history-control');
const { createIsolatedSourceHistoryCoordinator } = require('../scripts/delivery/source-history-coordinator');
const { recordedHistoryUnbound } = require('./helpers/source-history-native-fixture');
const { recordedUnbound } = require('./helpers/source-supervision-retirement-fixture');

const pin = { repo: 'fixture/native-evidence', head: 'a'.repeat(40), tree: 'b'.repeat(40),
  branch: 'fixture', base: 'main', baseOid: 'c'.repeat(40) };
const acceptance = { runId: 'fixture-run', fingerprint: 'fixture-fingerprint',
  candidateTree: pin.tree, comparisonBase: pin.baseOid };

function verifiedExternal(repository, stateDir = path.join(repository.cwd, 'alternate-operations')) {
  if (!fs.existsSync(stateDir)) fs.mkdirSync(stateDir, { mode: 0o700 });
  const journal = createSourceJournal({ cwd: repository.cwd, commonDir: repository.common, stateDir });
  const operation = journal.begin('pr', pin, 41, 'fixture-request', acceptance, {});
  operation.intent();
  operation.verification();
  operation.finish('verified');
  operation.close();
  return { journal, stateDir, operationId: operation.operationId };
}

function verifiedWithoutVerification(repository) {
  const stateDir = path.join(repository.cwd, 'alternate-without-verification');
  fs.mkdirSync(stateDir, { mode: 0o700 });
  const journal = createSourceJournal({ cwd: repository.cwd, commonDir: repository.common, stateDir });
  const operation = journal.begin('pr', pin, 43, 'unverified-request', acceptance, {});
  operation.intent();
  operation.finish('verified');
  expect(operation.close()).toMatchObject({ outcome: 'verified', lockState: 'released' });
  return { stateDir, operationId: operation.operationId };
}

function replaceSameBytes(file) {
  const bytes = fs.readFileSync(file);
  const replacement = `${file}.replacement`;
  fs.writeFileSync(replacement, bytes, { mode: 0o600, flag: 'wx' });
  fs.renameSync(replacement, file);
}

function snapshot(directory) {
  return fs.readdirSync(directory).sort().map(name => {
    const file = path.join(directory, name), stat = fs.lstatSync(file);
    return [name, stat.dev, stat.ino, stat.mode, stat.size,
      stat.isFile() ? fs.readFileSync(file).toString('base64') : null];
  });
}

function snapshotTree(root) {
  const result = [];
  const visit = directory => {
    for (const name of fs.readdirSync(directory).sort()) {
      const file = path.join(directory, name), stat = fs.lstatSync(file);
      result.push([path.relative(root, file), stat.dev, stat.ino, stat.mode, stat.uid, stat.size,
        stat.isFile() ? fs.readFileSync(file).toString('base64') : null]);
      if (stat.isDirectory()) visit(file);
    }
  };
  visit(root);
  return result;
}

describe('native-only alternate-store evidence', () => {
  let repository;
  beforeEach(() => {
    repository = createSourceRetentionTestRepository();
    initializeSourceHistoryControl(repository, { retentionDays: 1 });
    const journal = createSourceJournal({ cwd: repository.cwd, commonDir: repository.common });
    const local = journal.begin('pr', pin, 40, 'local-request', acceptance, {});
    local.intent();
    local.verification();
    local.finish('verified');
    local.close();
  });
  afterEach(() => repository.cleanup());

  test('native-only preview and real archive accept a verified released alternate record', async () => {
    const external = verifiedExternal(repository);
    const before = snapshot(external.stateDir);
    const journal = createSourceJournal({ cwd: repository.cwd, commonDir: repository.common });
    const preview = journal.inspectNativeOnlyHistoryCandidates(view => {
      expect(view.operations.map(item => item.operation.operationId)).toContain(external.operationId);
      expect(view.operations.find(item => item.operation.operationId === external.operationId))
        .toMatchObject({ cleanup: 'released', reservation: null, binding: { stateDir: external.stateDir } });
      return view.fingerprint;
    });
    expect(journal.withNativeOnlyHistoryAllocation(view => view.fingerprint)).toBe(preview);
    expect(snapshot(external.stateDir)).toEqual(before);
    expect(() => journal.inspectSourceHistoryCandidates(({ inspectPr }) => inspectPr(external.operationId))).toThrow();
    const { requestId } = await recordedHistoryUnbound(repository);
    const coordinator = createIsolatedSourceHistoryCoordinator(repository, { clock: () => 20000 });
    expect(coordinator.apply(coordinator.planArchive({ requestId }))).toEqual({ state: 'archived' });
    expect(snapshot(external.stateDir)).toEqual(before);
  });

  test('populated adoption and reversible batch preserve an outside-repository operation', async () => {
    const legacy = createSourceRetentionTestRepository();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'settled-alternate-history-'));
    try {
      const requestIds = ['a', 'b', 'c', 'd'].map(letter => letter.repeat(32));
      for (const id of requestIds) await recordedUnbound(legacy.cwd, id);
      const journal = createSourceJournal({ cwd: legacy.cwd, commonDir: legacy.common });
      const local = journal.begin('pr', pin, 40, 'local-request', acceptance, {});
      local.finish('rejected'); local.close();
      const external = verifiedExternal(legacy, outside);
      const before = snapshot(outside), original = journal.read(external.operationId);
      const adopter = createIsolatedSourceHistoryAdoption(legacy);
      const adoption = adopter.plan({ legacyRequestIds: requestIds });
      expect(snapshot(outside)).toEqual(before);
      const { cohort } = adopter.apply(adoption);
      const coordinator = createIsolatedSourceHistoryCoordinator(legacy, { clock: () => 20000 });
      const archived = coordinator.apply(coordinator.planLegacyArchiveBatch({ cohort }));
      expect(archived).toMatchObject({ state: 'archived', count: 4 });
      expect(journal.read(external.operationId)).toEqual(original);
      expect(snapshot(outside)).toEqual(before);
      expect(coordinator.apply(coordinator.planLegacyRestoreBatch({ receipt: archived.receipt })))
        .toEqual({ state: 'restored', count: 4 });
      expect(journal.read(external.operationId)).toEqual(original);
      expect(snapshot(outside)).toEqual(before);
    } finally {
      try { legacy.cleanup(); } finally { fs.rmSync(outside, { recursive: true }); }
    }
  });

  test.each(['unknown', 'missing-cleanup'])('refuses alternate evidence with %s release state', attack => {
    const external = verifiedExternal(repository);
    const cleanup = path.join(repository.common, 'delivery-source-v1', `${external.operationId}.cleanup`);
    if (attack === 'unknown') {
      const record = path.join(external.stateDir, `${external.operationId}.json`);
      const value = JSON.parse(fs.readFileSync(record, 'utf8'));
      value.outcome = 'unknown';
      fs.writeFileSync(record, JSON.stringify(value), { mode: 0o600 });
    } else fs.unlinkSync(cleanup);
    const journal = createSourceJournal({ cwd: repository.cwd, commonDir: repository.common });
    expect(() => journal.inspectNativeOnlyHistoryCandidates(() => null)).toThrow();
  });

  test('refuses a released verified terminal record missing the verification phase without writes', () => {
    const external = verifiedWithoutVerification(repository);
    const store = createSourceJournal({ cwd: repository.cwd, commonDir: repository.common });
    const status = store.status().find(item => item.operationId === external.operationId);
    expect(status).toMatchObject({ outcome: 'verified', cleanupState: 'released' });
    expect(status.phases.some(item => item.phase === 'verification')).toBe(false);
    const journalRoot = path.join(repository.common, 'delivery-source-v1');
    const externalBefore = snapshotTree(external.stateDir), journalBefore = snapshotTree(journalRoot);
    expect(() => store.inspectNativeOnlyHistoryCandidates(() => null)).toThrow();
    expect(() => store.withNativeOnlyHistoryAllocation(() => null)).toThrow();
    expect(snapshotTree(external.stateDir)).toEqual(externalBefore);
    expect(snapshotTree(journalRoot)).toEqual(journalBefore);
  });

  test('same-byte alternate record replacement changes preview evidence and fails the stale guard', () => {
    const external = verifiedExternal(repository);
    const journal = createSourceJournal({ cwd: repository.cwd, commonDir: repository.common });
    const preview = journal.inspectNativeOnlyHistoryCandidates(view => view.fingerprint);
    replaceSameBytes(path.join(external.stateDir, `${external.operationId}.json`));
    expect(() => journal.withNativeOnlyHistoryAllocation(view => {
      if (view.fingerprint !== preview) throw new Error('Stale external evidence rejected.');
    })).toThrow('Stale external evidence rejected.');
  });
});
