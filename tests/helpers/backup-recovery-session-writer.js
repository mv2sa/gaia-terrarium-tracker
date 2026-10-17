'use strict';

// Test-only named child for proving real writes remain inside the same temporary
// session boundary. Operational backup code never imports this helper.
const fs = require('fs');
const path = require('path');
const { resolveManagedSourceLease } = require('../../lib/server-wiring/managed-source-group');

const context = resolveManagedSourceLease({
  notesDir: process.env.NOTES_DIR,
  runtimeConstants: {
    RESIDENT_PROFILE_AUTHORITY_DIR: process.env.RESIDENT_PROFILE_AUTHORITY_DIR,
    TIMELAPSE_DIR: process.env.TIMELAPSE_DIR
  },
  env: process.env
});
if (!context.enabled) throw new Error('A controlled source session is required');
const [operation, file] = process.argv.slice(2);
const expected = path.join(context.roots.N, 'terra-1', 'reports', '2026-10-01-daily-report.md');
if (file !== expected || !['create', 'append'].includes(operation)) throw new Error('Unsupported test writer request');
if (operation === 'create') {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, 'Independent C1 report; must not become the C2 report.\n', { flag: 'wx', mode: 0o600 });
} else fs.appendFileSync(file, '\nThis text belongs only to C2.\n');
