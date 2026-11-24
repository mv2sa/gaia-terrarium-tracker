'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const { createSourceRetentionTestRepository } = require('../../scripts/delivery/source-history-isolation');
const { initializeSourceHistoryControl } = require('../../scripts/delivery/source-history-control');
const { createIsolatedSourceHistoryCoordinator } = require('../../scripts/delivery/source-history-coordinator');
const { createSourceJournal } = require('../../scripts/delivery/source-journal');
const { recordedHistoryOperation } = require('./source-history-native-fixture');

function withRecordedSecondScopeAccess(common, run) {
  const methods = ['lstatSync', 'openSync', 'mkdirSync', 'renameSync', 'unlinkSync'].map(key => [key, fs[key]]);
  const hits = [];
  for (const [key, perform] of methods) fs[key] = (...args) => {
    if (args.some(arg => typeof arg === 'string' && (arg === common || arg.startsWith(common + path.sep)))) hits.push(key);
    return perform(...args);
  };
  try { run(); assert.deepEqual(hits, []); }
  finally { for (const [key, perform] of methods) fs[key] = perform; }
}

async function proveIsolation() {
  const first = createSourceRetentionTestRepository();
  let second;
  const previous = { GIT_DIR: process.env.GIT_DIR, GIT_COMMON_DIR: process.env.GIT_COMMON_DIR };
  try {
    second = createSourceRetentionTestRepository();
    initializeSourceHistoryControl(first); initializeSourceHistoryControl(second);
    const pr = await recordedHistoryOperation(first, 'pr');
    const merge = await recordedHistoryOperation(second, 'merge');
    const journal = createSourceJournal({ cwd: second.cwd, commonDir: second.common });
    const before = journal.read(merge.operationId), capacity = journal.capacitySnapshot();
    assert.equal(before.outcome, 'verified');
    process.env.GIT_DIR = second.common;
    process.env.GIT_COMMON_DIR = second.common;
    // No explicit env: prove that the ordinary inherited Git call chooses the wrong fixture.
    const inherited = execFileSync('/usr/bin/git', ['rev-parse', '--path-format=absolute', '--git-common-dir'],
      { cwd: first.cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim();
    assert.equal(inherited, second.common);
    withRecordedSecondScopeAccess(second.common, () => {
      const coordinator = createIsolatedSourceHistoryCoordinator(first, { clock: () => 1000 });
      assert.deepEqual(coordinator.apply(coordinator.planArchive(pr)), { state: 'archived' });
      assert.equal(coordinator.readArchive(pr.requestId).manifest.operationId, pr.operationId);
    });
    assert.deepEqual(journal.read(merge.operationId), before);
    assert.deepEqual(journal.capacitySnapshot(), capacity);
    assert.equal(journal.allocationStatus().state, 'idle');
    return { inheritedScopeRedirected: true, archivedInBrandedScope: true, otherScopeUnchanged: true };
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    second?.cleanup(); first.cleanup();
  }
}

if (require.main === module) proveIsolation().then(report => process.stdout.write(JSON.stringify(report))).catch(() => {
  process.stderr.write('Isolated Git override proof refused.\n');
  process.exitCode = 1;
});
