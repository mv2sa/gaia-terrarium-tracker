'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { git } = require('../scripts/local-ci/candidate-inputs');
const { createSourceJournal } = require('../scripts/delivery/source-journal');
const { retainPushLocator, observePushLocator } = require('../scripts/delivery/source-push-locator');
const { registeredEvidenceKinds } = require('../scripts/delivery/source-acceptance');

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
    expect(() => retainPushLocator({ cwd: sub, file: inside, requestId, pin, evidenceId })).toThrow(/checkout root/);
    expect(fs.existsSync(inside)).toBe(false);
  });
});
