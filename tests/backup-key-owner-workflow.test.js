'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runProfile } = require('./profiles/blue-whale-c07-owner-workflow.profile.js');
const { NATIVE_SHA256, validatePrivateDirectory } = require('./helpers/backup-key-lifecycle-integration-fixtures');
const pinnedZip = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'blue-whale-c05a-artifacts.json'), 'utf8'));

const TOOL_SCRATCH = '/tmp/opencode';
let fixtureRoot;
let successful = false;
let profileReportPath;

beforeAll(() => {
  validatePrivateDirectory(TOOL_SCRATCH);
  fixtureRoot = fs.mkdtempSync(path.join(TOOL_SCRATCH, 'c07-owner-workflow-jest-'));
  fs.chmodSync(fixtureRoot, 0o700);
  validatePrivateDirectory(fixtureRoot);
});

afterAll(() => {
  if (!fixtureRoot || !fs.existsSync(fixtureRoot)) return;
  if (successful && fs.readdirSync(fixtureRoot).length === 0) fs.rmdirSync(fixtureRoot);
});

test('generated authenticated Owner routes complete K1/R1/A, K2/R2/B, isolated recovery, wrong-pair, restart/replay, and loss proof', async () => {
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
