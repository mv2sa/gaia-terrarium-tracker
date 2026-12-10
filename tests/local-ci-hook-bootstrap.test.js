'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { snapshotFixtureDirectory } = require('./helpers/local-ci-snapshot-fixture');

test('full-gate receipt and failure-summary bootstrap without checkout-local Acorn', () => {
  const { directory: root, cleanup } = snapshotFixtureDirectory();
  try {
    fs.cpSync(path.join(__dirname, '..', 'scripts', 'local-ci'), path.join(root, 'scripts', 'local-ci'),
      { recursive: true });
    fs.cpSync(path.join(__dirname, '..', 'lib'), path.join(root, 'lib'), { recursive: true });

    const args = ['--no-global-search-paths', '-e', [
      "require('./scripts/local-ci/full-gate')",
      "require('./scripts/local-ci/gate-receipt')",
      "require('./scripts/local-ci/failure-summary')"
    ].join(';')];
    const result = spawnSync(process.execPath, args, {
      cwd: root,
      env: { PATH: '/usr/bin:/bin', HOME: root, LC_ALL: 'C' },
      encoding: 'utf8',
      timeout: 5000
    });
    if (result.error) throw result.error;
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  } finally {
    cleanup();
  }
});

test('evidence registry loads cold without Acorn while the checker parser still requires it', () => {
  const { directory: root, cleanup } = snapshotFixtureDirectory();
  try {
    fs.cpSync(path.join(__dirname, '..', 'scripts'), path.join(root, 'scripts'), { recursive: true });
    fs.cpSync(path.join(__dirname, '..', 'lib'), path.join(root, 'lib'), { recursive: true });
    const commonDir = path.join(root, 'common');
    fs.mkdirSync(commonDir, { mode: 0o700 });
    fs.mkdirSync(path.join(root, 'tests'), { mode: 0o700 });
    fs.writeFileSync(path.join(root, 'tests/sample.test.js'), 'test("a", () => {});\n', { mode: 0o600 });
    const program = [
      "const assert = require('node:assert/strict')",
      "assert.throws(() => require.resolve('acorn'), { code: 'MODULE_NOT_FOUND' })",
      "const { registeredEvidenceKinds } = require('./scripts/delivery/source-acceptance')",
      "assert.deepEqual(registeredEvidenceKinds({ cwd: process.cwd(), commonDir: process.argv[1], evidenceId: 'a'.repeat(64) }), { v1: false, v2: false, reservationV2: false })",
      "const { parseScriptDependencies } = require('./scripts/delivery/project-closeout-dependencies')",
      "assert.throws(() => parseScriptDependencies('require(\"fs\")'), { code: 'PREREQUISITE_ACORN_UNAVAILABLE' })",
      "const { declarations } = require('./scripts/local-ci/browser-cohort')",
      "assert.throws(() => declarations(process.cwd()), { code: 'PREREQUISITE_ACORN_UNAVAILABLE' })",
      "const { computeSelectedSourceIdentity } = require('./scripts/local-ci/diagnostic-report')",
      "assert.deepEqual(computeSelectedSourceIdentity(process.cwd(), ['tests/sample.test.js']), { error: 'PREREQUISITE_ACORN_UNAVAILABLE' })"
    ].join(';');
    const result = spawnSync(process.execPath, ['--no-global-search-paths', '-e', program, commonDir], {
      cwd: root, env: { PATH: '/usr/bin:/bin', HOME: root, LC_ALL: 'C' }, encoding: 'utf8', timeout: 5000
    });
    if (result.error) throw result.error;
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(fs.readdirSync(commonDir)).toEqual([]);
  } finally {
    cleanup();
  }
});

test('unsafe hook ancestry exposes private metadata but readiness remains path-free', () => {
  const { checkAncestry, inspectHookReadiness } = require('../scripts/delivery/hook-readiness');
  const { directory: root, cleanup } = snapshotFixtureDirectory();
  try {
    fs.chmodSync(root, 0o775);
    expect(() => checkAncestry(root)).toThrow(expect.objectContaining({
      code: 'HOOK_ANCESTRY_UNSAFE', offendingPath: root, reason: 'mode', actualMode: 0o775
    }));
    const result = inspectHookReadiness({ cwd: root });
    expect(JSON.stringify(result)).not.toContain(root);
  } finally { cleanup(); }
});
