'use strict';

const fs = require('fs');
const path = require('path');

const EVENT_FILE = path.join(process.cwd(), '.local-ci-tmp/diagnostic-phase-events.jsonl');
const MAX_BYTES = 4096;

function append(status) {
  if (!['completed', 'refused'].includes(status)) throw new Error('FIXTURE_PHASE_STATUS_INVALID');
  const timestampNs = process.hrtime.bigint().toString();
  if (!/^\d{1,20}$/.test(timestampNs)) throw new Error('FIXTURE_PHASE_TIME_INVALID');
  const bytes = Buffer.from(`${JSON.stringify({ version: 1, phase: 'test-body-boundary', timestampNs, status })}\n`);
  const stat = fs.lstatSync(EVENT_FILE);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== process.getuid() || (stat.mode & 0o077) ||
      stat.nlink !== 1 || stat.size + bytes.length > MAX_BYTES || fs.realpathSync(EVENT_FILE) !== EVENT_FILE) {
    throw new Error('FIXTURE_PHASE_FILE_UNSAFE');
  }
  fs.appendFileSync(EVENT_FILE, bytes);
}

module.exports = class DiagnosticPhaseReporter {
  onTestFileResult(_test, result) {
    const settled = Number.isSafeInteger(result?.numFailingTests) && result.numFailingTests >= 0;
    const status = settled && !result.testExecError && result.numFailingTests === 0 ? 'completed' : 'refused';
    append(status);
  }
};
