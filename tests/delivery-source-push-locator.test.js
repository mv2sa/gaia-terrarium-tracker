'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { git } = require('../scripts/local-ci/candidate-inputs');
const { createSourceJournal } = require('../scripts/delivery/source-journal');
const { retainPushLocator, observePushLocator } = require('../scripts/delivery/source-push-locator');
const { registeredEvidenceKinds } = require('../scripts/delivery/source-acceptance');
const { operation } = require('../scripts/delivery/cli-process');
const { createSourceRetentionTestRepository } = require('./helpers/source-retention-test-repository');
const { initializeSourceHistoryControl, proposeSourceHistoryId, createIsolatedSourceHistoryAdoption } =
  require('../scripts/delivery/source-history-control');
const { recordedHistoryOperation } = require('./helpers/source-history-native-fixture');
const { recordedUnbound } = require('./helpers/source-supervision-retirement-fixture');
const admissionApi = require('../scripts/delivery/source-supervision-admission');

jest.mock('../scripts/delivery/source-acceptance', () => ({
  ...jest.requireActual('../scripts/delivery/source-acceptance'), registeredEvidenceKinds: jest.fn()
}));

const pin = { repo: 'owner/repo', head: 'a'.repeat(40), tree: 'b'.repeat(40),
  branch: 'closeout', base: 'master', baseOid: 'c'.repeat(40) };
const requestId = 'd'.repeat(32), evidenceId = 'e'.repeat(64);
const acceptance = { policy: 'project-closeout-v2', receiptId: evidenceId, runId: 'closeout-run',
  fingerprint: 'f'.repeat(64), candidateTree: pin.tree, comparisonBase: pin.baseOid };

describe('source push locator', () => {
  let directory, cwd, file;
  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'push-locator-'));
    fs.chmodSync(directory, 0o700);
    cwd = path.join(directory, 'repo');
    fs.mkdirSync(cwd, { mode: 0o700 });
    git(cwd, ['init', '-q']);
    file = path.join(directory, 'resume.json');
    registeredEvidenceKinds.mockReturnValue({ v1: false, v2: true, reservationV2: false });
  });
  afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

  test('persists a private exact request binding and only observes unknown without journal proof', () => {
    const retained = retainPushLocator({ cwd, file, requestId, pin, evidenceId });
    expect(retained.requestId).toBe(requestId);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ kind: 'push', requestId, evidenceId });
    const bytes = fs.readFileSync(file);
    expect(() => retainPushLocator({ cwd, file, requestId: '1'.repeat(32), pin, evidenceId })).toThrow(/already exists/);
    expect(observePushLocator({ cwd, file })).toMatchObject({ readOnly: true, authority: false,
      resume: { requestId, operationId: null, hasIntent: null, state: 'unknown' } });
    expect(fs.readFileSync(file)).toEqual(bytes);
    expect(fs.existsSync(path.join(cwd, '.git/delivery-source-v1'))).toBe(false);
  });

  test.each(['missing', 'ambiguous'])('refuses %s v2 registration before persisting a locator', registration => {
    registeredEvidenceKinds.mockReturnValue({ v1: true, v2: registration === 'ambiguous', reservationV2: false });
    expect(() => retainPushLocator({ cwd, file, requestId, pin, evidenceId })).toThrow(/registered project-closeout-v2/);
    expect(fs.existsSync(file)).toBe(false);
  });

  test('recovers the exact durable id after intent, not the outcome of an unrelated push', () => {
    const persisted = retainPushLocator({ cwd, file, requestId, pin, evidenceId });
    const journal = createSourceJournal({ cwd });
    const other = journal.begin('push', pin, null, 'other-request', acceptance);
    other.finish('rejected');
    other.close();
    const owned = journal.begin('push', pin, null, persisted.requestIdentity, acceptance);
    expect(observePushLocator({ cwd, file }).resume).toMatchObject({ state: 'unknown',
      operationId: owned.operationId, hasIntent: false });
    owned.intent();
    expect(observePushLocator({ cwd, file }).resume).toMatchObject({ state: 'unknown',
      operationId: owned.operationId, hasIntent: true, outcome: 'unknown', coordinationState: 'current' });
    owned.response();
    owned.verification();
    owned.finish('verified');
    expect(observePushLocator({ cwd, file }).resume).toMatchObject({ state: 'confirmed',
      operationId: owned.operationId, outcome: 'verified', cleanupState: 'not-recorded' });
    owned.close();
    expect(observePushLocator({ cwd, file }).resume.cleanupState).toBe('released');
    const locator = JSON.parse(fs.readFileSync(file, 'utf8'));
    locator.requestId = '9'.repeat(32);
    fs.writeFileSync(file, JSON.stringify(locator));
    expect(observePushLocator({ cwd, file }).resume).toMatchObject({ state: 'unknown', operationId: null });
  });

  test('a subdirectory cannot shift the checkout boundary for locator output', () => {
    const sub = path.join(cwd, 'sub'), other = path.join(cwd, 'other');
    fs.mkdirSync(sub, { mode: 0o700 }); fs.mkdirSync(other, { mode: 0o700 });
    const inside = path.join(other, 'resume.json');
    expect(() => retainPushLocator({ cwd: sub, file: inside, requestId, pin, evidenceId }))
      .toThrow(/checkout root/);
    expect(fs.existsSync(inside)).toBe(false);
  });

  test('a real locator from failed pre-native setup cannot observe a later same-pin attempt', async () => {
    const isolated = createSourceRetentionTestRepository();
    const fixturePin = { repo: 'fixture/history', head: pin.head, tree: pin.tree, branch: 'fixture',
      base: 'main', baseOid: pin.baseOid };
    try {
      initializeSourceHistoryControl(isolated);
      const firstId = proposeSourceHistoryId(isolated.common, 'request');
      expect(() => retainPushLocator({ cwd: isolated.cwd, file, requestId: firstId, pin: fixturePin, evidenceId })).toThrow();
      expect(fs.existsSync(file)).toBe(false);
      const fork = jest.fn(), createSupervision = jest.fn(async () => { throw new Error('test setup refusal'); });
      const refused = await operation('source', { cwd: isolated.cwd, pin: fixturePin, adminEvidence: evidenceId,
        resumeFile: file }, 'push', { fork, createSupervision });
      expect(refused).toMatchObject({ ok: false, cleanup: 'unstarted' });
      expect(createSupervision).toHaveBeenCalledTimes(1);
      expect(fork).not.toHaveBeenCalled();
      const bytes = fs.readFileSync(file);
      expect(JSON.parse(bytes).requestId).toBe(firstId);
      expect(fs.existsSync(path.join(isolated.common, 'delivery-supervision-v1', firstId))).toBe(false);
      const later = await recordedHistoryOperation(isolated, 'push');
      expect(later.requestId).not.toBe(firstId);
      expect(createSourceJournal({ cwd: isolated.cwd }).read(later.operationId).pin).toEqual(fixturePin);
      expect(observePushLocator({ cwd: isolated.cwd, file })).toMatchObject({ readOnly: true, authority: false,
        resume: { requestId: firstId, operationId: null, state: 'unknown' } });
      expect(fs.readFileSync(file)).toEqual(bytes);
    } finally { isolated.cleanup(); }
  }, 25000);

  test('adopted locators bind the control epoch and reject v1 or wrong-epoch copies', () => {
    const isolated = createSourceRetentionTestRepository();
    let lease;
    try {
      initializeSourceHistoryControl(isolated);
      const request = proposeSourceHistoryId(isolated.common, 'request');
      const operationId = proposeSourceHistoryId(isolated.common, 'operation');
      lease = admissionApi.acquireSourceSupervisionAdmission(isolated.cwd, 'source', request);
      admissionApi.claimSourceHistoryRequest(lease, isolated.cwd);
      const saved = retainPushLocator({ cwd: isolated.cwd, file, requestId: request, pin,
        evidenceId, admission: lease });
      const journal = createSourceJournal({ cwd: isolated.cwd, operationId });
      const row = journal.begin('push', pin, null, saved.requestIdentity, acceptance);
      row.finish('rejected');
      row.close();
      lease.release(); lease = null;

      const valid = JSON.parse(fs.readFileSync(file, 'utf8'));
      expect(valid).toMatchObject({ version: 2, requestId: request, epoch: expect.any(String) });
      expect(observePushLocator({ cwd: isolated.cwd, file }).resume)
        .toMatchObject({ requestId: request, operationId, state: 'confirmed', outcome: 'rejected' });

      const legacyFile = path.join(directory, 'legacy-copy.json');
      const legacy = { ...valid, version: 1 };
      delete legacy.epoch;
      fs.writeFileSync(legacyFile, JSON.stringify(legacy), { mode: 0o600 });
      expect(observePushLocator({ cwd: isolated.cwd, file: legacyFile }).resume)
        .toMatchObject({ requestId: request, operationId: null, state: 'unknown' });

      const wrongEpochFile = path.join(directory, 'wrong-epoch.json');
      fs.writeFileSync(wrongEpochFile, JSON.stringify({ ...valid, epoch: '0'.repeat(64) }), { mode: 0o600 });
      expect(observePushLocator({ cwd: isolated.cwd, file: wrongEpochFile }).resume)
        .toMatchObject({ requestId: request, operationId: null, state: 'unknown' });
    } finally {
      lease?.release();
      isolated.cleanup();
    }
  });

  test('an exact retained pre-adoption v1 journal match remains observational', async () => {
    const isolated = createSourceRetentionTestRepository();
    const legacyId = 'a'.repeat(32);
    const unboundId = 'b'.repeat(32);
    try {
      await recordedUnbound(isolated.cwd, legacyId);
      await recordedUnbound(isolated.cwd, unboundId);
      const persisted = retainPushLocator({ cwd: isolated.cwd, file, requestId: legacyId, pin, evidenceId });
      const unknownFile = path.join(directory, 'unbound-v1.json');
      retainPushLocator({ cwd: isolated.cwd, file: unknownFile, requestId: unboundId, pin, evidenceId });
      const journal = createSourceJournal({ cwd: isolated.cwd });
      const row = journal.begin('push', pin, null, persisted.requestIdentity, acceptance);
      row.finish('rejected');
      row.close();
      expect(JSON.parse(fs.readFileSync(file, 'utf8')).version).toBe(1);
      expect(observePushLocator({ cwd: isolated.cwd, file }).resume).toMatchObject({
        requestId: legacyId, operationId: row.operationId, state: 'confirmed', outcome: 'rejected'
      });
      expect(observePushLocator({ cwd: isolated.cwd, file: unknownFile }).resume).toMatchObject({
        requestId: unboundId, operationId: null, state: 'unknown'
      });

      const adoption = createIsolatedSourceHistoryAdoption(isolated);
      adoption.apply(adoption.plan());
      expect(observePushLocator({ cwd: isolated.cwd, file }).resume).toMatchObject({
        requestId: legacyId, operationId: row.operationId, state: 'confirmed', outcome: 'rejected'
      });
      expect(observePushLocator({ cwd: isolated.cwd, file: unknownFile })).toMatchObject({
        readOnly: true, authority: false, resume: { requestId: unboundId, operationId: null, state: 'unknown' }
      });
    } finally { isolated.cleanup(); }
  }, 25000);
});
