'use strict';

const fs = require('node:fs');
const { C05ProbeError, fail } = require('./blue-whale-c05a-policy');

// A row is evidence only after its case's private workspace has been removed.
// Publishing happens after root cleanup; cleanup faults persist incomplete
// evidence and still throw, keeping the invoking Jest run nonzero.
function createEvidence(expectedIds, remove = fs.rmSync) {
  const rows = [];
  let proposed, cleanupFailed = false;
  return {
    propose(row) {
      if (proposed || !expectedIds.includes(row.id) || rows.some(item => item.id === row.id) || row.passed !== true) fail('C05_INVALID_EVIDENCE');
      proposed = row;
    },
    completeCase(workspace) {
      const row = proposed; proposed = undefined;
      try { remove(workspace, { recursive: true }); }
      catch (_) { cleanupFailed = true; fail('C05_CLEANUP_FAILED'); }
      if (row) rows.push(row);
    },
    publish(root, reportPath, fields, { retainRoot = false } = {}) {
      let cleanupError;
      if (retainRoot) {
        cleanupFailed = true; cleanupError = new C05ProbeError('C05_GROUP_UNCONFIRMED');
      } else {
        try { remove(root, { recursive: true }); }
        catch (_) { cleanupFailed = true; cleanupError = new C05ProbeError('C05_CLEANUP_FAILED'); }
      }
      const complete = !cleanupFailed && !proposed && rows.length === expectedIds.length && expectedIds.every(id => rows.some(row => row.id === id));
      const report = { ...fields, cases: rows, cleanupComplete: !cleanupFailed,
        status: complete ? 'local-probe-passed' : 'incomplete' };
      try { fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx', mode: 0o600 }); }
      catch (_) { fail('C05_EVIDENCE_WRITE_FAILED'); }
      if (cleanupError) throw cleanupError;
      return report;
    }
  };
}

module.exports = { createEvidence };
