'use strict';

const fs = require('fs');
const path = require('path');

const EVENT_FILE = path.join(process.cwd(), '.local-ci-tmp/diagnostic-phase-events.jsonl');
const MAX_BYTES = 4096;
const REPORTS = Object.freeze(['coverage-final.json', 'lcov.info', 'clover.xml']);

function safeReport(file) {
  try {
    const stat = fs.lstatSync(file);
    return stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && stat.size > 0 &&
      fs.realpathSync(file) === file;
  } catch (_) { return false; }
}

function append(status) {
  if (!['present', 'missing'].includes(status)) throw new Error('FIXTURE_PHASE_STATUS_INVALID');
  const timestampNs = process.hrtime.bigint().toString();
  if (!/^\d{1,20}$/.test(timestampNs)) throw new Error('FIXTURE_PHASE_TIME_INVALID');
  const bytes = Buffer.from(`${JSON.stringify({ version: 1, phase: 'coverage-report-boundary', timestampNs, status })}\n`);
  const stat = fs.lstatSync(EVENT_FILE);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== process.getuid() || (stat.mode & 0o077) ||
      stat.nlink !== 1 || stat.size + bytes.length > MAX_BYTES || fs.realpathSync(EVENT_FILE) !== EVENT_FILE) {
    throw new Error('FIXTURE_PHASE_FILE_UNSAFE');
  }
  fs.appendFileSync(EVENT_FILE, bytes);
}

module.exports = results => {
  const coverageArgument = process.argv.find(argument => argument.startsWith('--coverageDirectory='));
  if (!coverageArgument) throw new Error('FIXTURE_COVERAGE_DIRECTORY_MISSING');
  const coverageDirectory = coverageArgument.slice('--coverageDirectory='.length);
  const reportsPresent = path.isAbsolute(coverageDirectory) && path.resolve(coverageDirectory) === coverageDirectory &&
    REPORTS.every(name => safeReport(path.join(coverageDirectory, name)));
  append(reportsPresent ? 'present' : 'missing');
  if (!reportsPresent) throw new Error('FIXTURE_COVERAGE_REPORT_MISSING');
  return results;
};
