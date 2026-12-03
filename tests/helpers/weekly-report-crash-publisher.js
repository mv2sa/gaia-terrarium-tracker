'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createReportExecutionGroup } = require('../../lib/server-wiring/report-execution-group');
const { createReportLatestStore } = require('../../lib/report-latest-store');
const { createWeeklyReports } = require('../../lib/weekly-reports');

async function main(root, action, timestamp) {
  const notesDir = path.join(root, 'notes');
  const registryFile = path.join(root, 'registry.json');
  const scope = { id: 'fern', kind: 'enclosure' };
  const saturday = '2026-12-05';
  const now = () => Number(timestamp);
  const store = createReportLatestStore({ fs, path, notesDir, nowMs: now });
  const executor = createReportExecutionGroup({ notesDir, registryFile, installationTimezone: 'Etc/UTC' });
  try {
    if (action === 'sweep') {
      const reports = createWeeklyReports({ store, executor, timezone: 'Etc/UTC', now, scopes: () => [scope],
        pathsFor: () => ({ terrarium: scope }), resolveScope: () => scope, restoreEpoch: () => 0, logger: console });
      await reports.sweep(saturday);
      return;
    }
    const prepared = await executor.generateWeeklyReport({ scope, saturday, now });
    try {
      await store.publishPrepared(scope, prepared.manifest, prepared.spoolDir, { reportId: prepared.manifest.reportId, weekly: true,
        beforeCommit: action === 'hold' ? () => {
          fs.writeSync(1, prepared.spoolDir + '\n');
          fs.readSync(0, Buffer.alloc(1), 0, 1, null);
        } : undefined });
    } finally { await prepared.releaseLease(); }
  } finally { await executor.stop(); }
}

main(...process.argv.slice(2)).catch(error => { console.error(error); process.exitCode = 1; });
