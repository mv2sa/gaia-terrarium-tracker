'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { runProfile, validateAdmission } = require('./profiles/blue-whale-c07-owner-workflow.profile.js');
const { createPrivateFixtureScratch, createExternalFixtureScratch } = require('./helpers/private-fixture-scratch');
const { NATIVE_SHA256, validatePrivateDirectory } = require('./helpers/backup-key-lifecycle-integration-fixtures');
const pinnedZip = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'blue-whale-c05a-artifacts.json'), 'utf8'));

let fixtureRoot;
let successful = false;
let profileReportPath;

afterAll(() => {
  if (!fixtureRoot || !fs.existsSync(fixtureRoot)) return;
  if (successful && fs.readdirSync(fixtureRoot).length === 0) fs.rmdirSync(fixtureRoot);
});

test('profile admission keeps the report beside the empty private workflow fixture', () => {
  const parent = createPrivateFixtureScratch('c07-admission-control-');
  try {
    const empty = createPrivateFixtureScratch('admit-', parent);
    const other = createPrivateFixtureScratch('unrelated-workflow-', parent);
    const checkAdmission = () => {
      const { reportPath, reportRoot } = validateAdmission({ fixtureRoot: empty });
      expect(reportRoot).toBe(path.dirname(empty));
      expect(path.dirname(reportPath)).toBe(reportRoot);
    };
    checkAdmission();
    fs.mkdirSync(path.join(other, 'synthetic-retained-case'), { mode: 0o700 });
    expect(() => validateAdmission({ fixtureRoot: other })).toThrow('C07_OWNER_PROFILE_FIXTURE_ROOT_NOT_EMPTY');
    checkAdmission();
    expect(fs.readdirSync(other)).toEqual(['synthetic-retained-case']);
  } finally { fs.rmSync(parent, { recursive: true }); }
});

test('generated authenticated Owner routes complete K1/R1/A, K2/R2/B, isolated recovery, wrong-pair, restart/replay, and loss proof', async () => {
  const reportRoot = createExternalFixtureScratch('c07-owner-workflow-report-', process.env.EXTERNAL_SCRATCH_PARENT);
  fixtureRoot = createPrivateFixtureScratch('c07-owner-workflow-jest-', reportRoot);
  validatePrivateDirectory(fixtureRoot);
  const result = await runProfile(['--fixture-root', fixtureRoot]);
  profileReportPath = result.reportPath;
  expect(result.ok).toBe(true);
  expect(result.report.status).toBe('PASS');
  expect(result.report.acceptance).toEqual({ P1: true, P2: true, P3: true, P4: true, P5: true, P6: true, R3: true });
  expect(result.report.cases.every(item => item.passed === true)).toBe(true);
  expect(result.report.fullGate).toBe(false);
  expect(result.report.productionActivated).toBe(false);
  expect(result.report.liveKeysUsed).toBe(false);
  expect(result.report.realCareDataUsed).toBe(false);
  expect(result.report.toolIdentity.before.nodeVersion).toBe('v22.22.1');
  expect(result.report.toolIdentity.before.nodeExecutableSha256).toMatch(/^[a-f0-9]{64}$/);
  expect(result.report.toolIdentity.before.betterSqliteNativeSha256).toBe(NATIVE_SHA256);
  expect(result.report.toolIdentity.before.zipVersion).toBe('2.23.0');
  expect(result.report.toolIdentity.before.zipNativeSha256).toBe(pinnedZip.candidate.entrySha256);
  expect(result.report.toolIdentity.after).toEqual(result.report.toolIdentity.before);
  expect(result.report.sourceSha256.after).toEqual(result.report.sourceSha256.before);
  expect(result.report.runtimeSourceClosure.fileCount).toBeGreaterThan(0);
  for (const file of ['lib/backup-managed-export-staging.js', 'lib/services/backup-keys.js',
    'lib/backup-owner-auth.js', 'lib/local-auth.js', 'routes/auth.js']) {
    expect(result.report.runtimeSourceClosure.filesSha256[file]).toMatch(/^[a-f0-9]{64}$/);
  }
  expect(result.report.sourcePreservation.originalRootPassedToFreshWorker).toBe(false);
  expect(fs.statSync(profileReportPath).mode & 0o777).toBe(0o600);
  successful = true;
}, 240000);

afterAll(() => {
  if (successful && profileReportPath) {
    expect(fs.readFileSync(profileReportPath, 'utf8')).not.toMatch(/generated-owner-password|passphrase\s*[:=]/i);
  }
});
