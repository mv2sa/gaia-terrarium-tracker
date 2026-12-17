'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { writeFileAtomicDurable } = require('../../../lib/atomic-write');

const REPORT_SCHEMA_VERSION = 'ba02-bench-report.v1';
const JSON_REPORT_FILENAME = 'ba02-qualification-report.json';
const MARKDOWN_REPORT_FILENAME = 'ba02-qualification-report.md';

function ensurePrivateOutputDir(fsImpl, outputDir) {
  if (typeof outputDir !== 'string' || !outputDir.trim() || outputDir.includes('\0')) {
    const err = new Error('A valid private output directory path is required.');
    err.code = 'BA02_OUTPUT_DIR_INVALID';
    throw err;
  }
  const resolved = path.resolve(outputDir);
  let exists = false;
  try {
    const stat = fsImpl.lstatSync(resolved);
    exists = true;
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      const err = new Error('Output directory must be a regular non-symlink directory.');
      err.code = 'BA02_OUTPUT_DIR_UNSAFE';
      throw err;
    }
    if ((stat.mode & 0o777) !== 0o700 || (typeof process.getuid === 'function' && stat.uid !== process.getuid())) {
      const err = new Error('Existing output directory must be caller-owned with exact mode 0700 (owner read/write/execute only).');
      err.code = 'BA02_OUTPUT_DIR_UNSAFE';
      throw err;
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  if (!exists) {
    fsImpl.mkdirSync(resolved, { recursive: true, mode: 0o700 });
    fsImpl.chmodSync(resolved, 0o700);
    const createdStat = fsImpl.lstatSync(resolved);
    if (createdStat.isSymbolicLink() || !createdStat.isDirectory() || (createdStat.mode & 0o777) !== 0o700) {
      const err = new Error('Created output directory failed 0700 safety verification.');
      err.code = 'BA02_OUTPUT_DIR_UNSAFE';
      throw err;
    }
  }
  return resolved;
}

function assertSafeTargetFile(fsImpl, filePath) {
  try {
    const stat = fsImpl.lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      const err = new Error('Refused to overwrite non-regular or symlink report file.');
      err.code = 'BA02_OUTPUT_FILE_UNSAFE';
      throw err;
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

function hasPhysicalListingRecord(regionalListing) {
  if (typeof regionalListing !== 'string') return false;
  const trimmed = regionalListing.trim();
  return trimmed.length > 0 && trimmed.toLowerCase() !== 'not-recorded';
}

function computeVerdict({ mode, checks, disarm, scratchCleanup, regionalListing, expectedCheckCount = 9 }) {
  if (mode === 'dry-run') return 'dry-run';
  if (disarm?.status === 'failed') return 'fail';
  if (scratchCleanup?.status === 'failed') return 'fail';
  if (checks.some(check => check.status === 'fail')) return 'fail';
  if (checks.length < expectedCheckCount || checks.some(check => check.status !== 'pass')) {
    return 'incomplete';
  }
  if (!hasPhysicalListingRecord(regionalListing)) {
    return 'incomplete';
  }
  return 'pass';
}

function buildQualificationReport({
  mode,
  regionalListing = 'not-recorded',
  timezone = null,
  deviceInfo = null,
  checks = [],
  disarm = { attempted: false, status: 'not-needed', remainingOwnedJobs: null, relayVerifiedOff: null, reason: null },
  scratchCleanup = { status: 'not-needed', reason: null },
  auditSummary = null,
  safetyChecklist = [],
  startedAtIso,
  completedAtIso,
  redactor
}) {
  const verdict = computeVerdict({ mode, checks, disarm, scratchCleanup, regionalListing });
  const counts = {
    total: checks.length,
    passed: checks.filter(c => c.status === 'pass').length,
    failed: checks.filter(c => c.status === 'fail').length,
    skipped: checks.filter(c => c.status === 'skipped').length,
    planned: checks.filter(c => c.status === 'planned').length
  };

  const rawReport = {
    schemaVersion: REPORT_SCHEMA_VERSION,
    mode,
    verdict,
    startedAt: startedAtIso,
    completedAt: completedAtIso,
    holds: {
      isolatedTestBulbOnly: true,
      localAuthOwnerOnly: true,
      enclosureEquipmentPermitted: false,
      wanBlockedRequired: true,
      qualificationNote: mode === 'dry-run'
        ? 'Dry-run plan only; no physical Shelly plug was contacted.'
        : verdict === 'pass'
          ? 'All 9 isolated-bulb bench checks passed against the contacted target. Review physical lab evidence separately before lifting any Babylon project holds.'
          : 'Qualification incomplete or failed; physical BA-02 hold remains in force.'
    },
    device: {
      model: deviceInfo?.model || 'S4PL-00116US (unverified)',
      gen: deviceInfo?.gen ?? null,
      firmwareVersion: deviceInfo?.firmwareVersion || 'unobserved',
      firmwareId: deviceInfo?.firmwareId || 'unobserved',
      regionalListing: typeof regionalListing === 'string' && regionalListing.trim()
        ? regionalListing.trim()
        : 'not-recorded',
      timezone: timezone || 'unobserved'
    },
    summary: counts,
    disarm,
    scratchCleanup,
    auditSummary: auditSummary || {
      auditEventCount: 0,
      canaryLeakCheckPassed: null
    },
    ...(safetyChecklist.length ? { safetyChecklist } : {}),
    checks
  };

  return redactor ? redactor.redactValue(rawReport) : rawReport;
}

function escapeCell(value) {
  return String(value ?? '')
    .replace(/\r?\n/g, ' ')
    .replace(/\|/g, '\\|')
    .trim();
}

function renderMarkdownReport(report) {
  const lines = [
    '# Project Babylon BA-02 Bench Qualification Report',
    '',
    `- **Schema:** \`${report.schemaVersion}\``,
    `- **Mode:** \`${report.mode}\``,
    `- **Verdict:** \`${report.verdict}\``,
    `- **Started (UTC):** ${report.startedAt}`,
    `- **Completed (UTC):** ${report.completedAt}`,
    `- **Hold notice:** ${report.holds.qualificationNote}`,
    '',
    '## Device and listing record (redacted)',
    '',
    '| Field | Value |',
    '| --- | --- |',
    `| Model | ${escapeCell(report.device.model)} |`,
    `| Generation | ${escapeCell(report.device.gen ?? 'unobserved')} |`,
    `| Firmware version | ${escapeCell(report.device.firmwareVersion)} |`,
    `| Firmware ID | ${escapeCell(report.device.firmwareId)} |`,
    `| Regional listing | ${escapeCell(report.device.regionalListing)} |`,
    `| Timezone | ${escapeCell(report.device.timezone)} |`,
    '',
    '## Qualification checks',
    '',
    `Passed: ${report.summary.passed}/${report.summary.total} (failed: ${report.summary.failed}, skipped: ${report.summary.skipped}, planned: ${report.summary.planned}).`,
    '',
    '| # | Check | Status | Expected | Observed |',
    '| --- | --- | --- | --- | --- |'
  ];

  for (const check of report.checks) {
    lines.push(
      `| ${check.number} | ${escapeCell(check.title)} | \`${escapeCell(check.status)}\` | ${escapeCell(check.expected)} | ${escapeCell(check.observed)} |`
    );
  }

  lines.push(
    '',
    '## Safe disarm and redaction verification',
    '',
    '| Field | Value |',
    '| --- | --- |',
    `| Disarm attempted | ${report.disarm.attempted ? 'yes' : 'no'} |`,
    `| Disarm status | \`${escapeCell(report.disarm.status)}\` |`,
    `| Remaining owned jobs | ${escapeCell(report.disarm.remainingOwnedJobs ?? 'n/a')} |`,
    `| Relay verified OFF | ${escapeCell(report.disarm.relayVerifiedOff === null ? 'n/a' : report.disarm.relayVerifiedOff ? 'yes' : 'no')} |`,
    `| Scratch credential cleanup | \`${escapeCell(report.scratchCleanup?.status || 'not-needed')}\` |`,
    `| Audit events verified | ${escapeCell(report.auditSummary?.auditEventCount ?? 0)} |`,
    `| Redaction canary check | ${report.auditSummary?.canaryLeakCheckPassed == null ? 'not-run' : report.auditSummary.canaryLeakCheckPassed ? 'pass' : 'fail'} |`
  );

  if (Array.isArray(report.safetyChecklist) && report.safetyChecklist.length > 0) {
    lines.push('', '## Pre-bench safety checklist', '');
    for (const item of report.safetyChecklist) {
      lines.push(`- [ ] ${item}`);
    }
  }

  lines.push(
    '',
    '## Public records note',
    '',
    'Hardware IPv4/IPv6 addresses, MAC addresses, serial numbers, Shelly device IDs, and local credentials are redacted from this report.',
    ''
  );

  return lines.join('\n');
}

function writeQualificationReports({ fsImpl = fs, outputDir, report, redactor }) {
  const resolvedDir = ensurePrivateOutputDir(fsImpl, outputDir);
  const jsonPath = path.join(resolvedDir, JSON_REPORT_FILENAME);
  const markdownPath = path.join(resolvedDir, MARKDOWN_REPORT_FILENAME);
  assertSafeTargetFile(fsImpl, jsonPath);
  assertSafeTargetFile(fsImpl, markdownPath);

  // Redact structured values BEFORE JSON serialization so regex replacements never corrupt JSON syntax.
  const safeReport = redactor ? redactor.redactValue(report) : report;
  if (redactor) {
    redactor.assertNoSensitiveValueLeaks(safeReport, 'JSON qualification report');
  }
  const jsonText = `${JSON.stringify(safeReport, null, 2)}\n`;

  const rawMarkdown = renderMarkdownReport(safeReport);
  const markdownText = redactor ? redactor.redactMultilineText(rawMarkdown) : rawMarkdown;
  if (redactor) {
    redactor.assertNoSensitiveLeaks(markdownText, 'Markdown qualification report');
  }

  writeFileAtomicDurable(fsImpl, jsonPath, jsonText, { mode: 0o600 });
  writeFileAtomicDurable(fsImpl, markdownPath, markdownText, { mode: 0o600 });

  return { outputDir: resolvedDir, jsonPath, markdownPath };
}

module.exports = {
  REPORT_SCHEMA_VERSION,
  JSON_REPORT_FILENAME,
  MARKDOWN_REPORT_FILENAME,
  ensurePrivateOutputDir,
  computeVerdict,
  buildQualificationReport,
  renderMarkdownReport,
  writeQualificationReports
};
