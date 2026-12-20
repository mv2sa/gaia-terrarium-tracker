'use strict';

const fs = require('fs');
const path = require('path');
const PNG_HEADER = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const PNG_END = Buffer.from('0000000049454e44ae426082', 'hex');

function redactUiReviewText(value, secrets = {}) {
  const setupToken = secrets.setupToken || '__unset_setup_token__';
  const username = secrets.username || '';
  const email = secrets.email || '';
  const password = secrets.password || '';

  let text = String(value || '')
    .replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, '')
    .replaceAll(setupToken, '[redacted-token]');
  if (username) text = text.replaceAll(username, '[redacted-user]');
  if (email) text = text.replaceAll(email, '[redacted-email]');
  if (password) text = text.replaceAll(password, '[redacted-password]');

  text = text
    .replace(/\b[\w.+-]+@[\w.-]+\b/g, '[redacted-email]')
    .replace(/\b(tt_session|setupToken|password|token|cookie|authorization)(\s*[:=]\s*)[^\s,;]+/gi, '$1$2[redacted]');

  text = text.replace(/https?:\/\/[^\s)]+/gi, raw => {
    try {
      const parsed = new URL(raw);
      return `${parsed.origin}${parsed.pathname}`;
    } catch (_error) {
      return '[redacted-url]';
    }
  });
  return text.slice(0, 500);
}

function primaryScreenshotName(targetId, viewportName) {
  return `${String(targetId).replaceAll('/', '--')}-${viewportName}.png`;
}

function screenshotFilePath(evidenceRoot, screenshotRef) {
  const raw = String(screenshotRef || '').replaceAll('\\', '/');
  const fileName = path.posix.basename(raw);
  if (raw !== fileName && raw !== `tests/.tmp/ui-review/evidence/${fileName}`) return null;
  if (!/^[a-z0-9-]+\.png$/.test(fileName)) return null;
  return path.join(evidenceRoot, fileName);
}

function hasFreshScreenshot(evidenceRoot, screenshotRef, { fsImpl = fs } = {}) {
  if (!evidenceRoot) return false;
  const fullPath = screenshotFilePath(evidenceRoot, screenshotRef);
  if (!fullPath) return false;
  try {
    const stat = fsImpl.lstatSync(fullPath);
    if (!stat.isFile() || stat.size < 57) return false;
    const bytes = fsImpl.readFileSync(fullPath);
    return bytes.subarray(0, PNG_HEADER.length).equals(PNG_HEADER) && bytes.subarray(-PNG_END.length).equals(PNG_END);
  } catch (_error) {
    return false;
  }
}

function verifyCapturesOnDisk(captures, evidenceRoot, { fsImpl = fs } = {}) {
  const validCaptures = [];
  const missingErrors = [];
  for (const capture of Array.isArray(captures) ? captures : []) {
    if (!capture || typeof capture !== 'object' || !capture.screenshot) {
      missingErrors.push('Capture entry is missing a screenshot reference.');
      continue;
    }
    if (hasFreshScreenshot(evidenceRoot, capture.screenshot, { fsImpl })) {
      validCaptures.push(capture);
    } else {
      missingErrors.push(`Fresh screenshot missing or empty on disk: ${path.posix.basename(String(capture.screenshot))}`);
    }
  }
  return { validCaptures, missingErrors };
}

async function executeTargetViewportPlan({
  targetIds,
  viewports,
  runPair,
  evidenceRoot,
  redact = value => redactUiReviewText(value),
  fsImpl = fs
}) {
  const results = [];
  const allCaptures = [];
  const allFailures = [];

  for (const targetId of targetIds) {
    for (const viewportName of viewports) {
      let rawCaptures = [];
      const pairFailures = [];

      try {
        const outcome = await runPair({ targetId, viewportName });
        rawCaptures = Array.isArray(outcome?.captures) ? outcome.captures : [];
        if (Array.isArray(outcome?.failures)) {
          for (const failure of outcome.failures) {
            const clean = redact(failure);
            if (clean) pairFailures.push(clean);
          }
        }
      } catch (error) {
        pairFailures.push(redact(error && error.message ? error.message : String(error)));
      }

      const { validCaptures, missingErrors } = verifyCapturesOnDisk(rawCaptures, evidenceRoot, { fsImpl });
      for (const error of missingErrors) {
        pairFailures.push(redact(error));
      }

      const expectedPrimary = primaryScreenshotName(targetId, viewportName);
      const hasPrimary = validCaptures.some(capture =>
        capture.target === targetId &&
        capture.viewport === viewportName &&
        path.posix.basename(String(capture.screenshot || '')) === expectedPrimary
      );
      if (!hasPrimary && pairFailures.length === 0) {
        pairFailures.push(redact(`Missing fresh primary screenshot for ${targetId} (${viewportName}).`));
      }

      const status = pairFailures.length === 0 && hasPrimary ? 'passed' : 'failed';
      results.push({
        target: targetId,
        viewport: viewportName,
        status,
        captures: validCaptures,
        failures: pairFailures
      });
      allCaptures.push(...validCaptures);
      for (const failure of pairFailures) {
        allFailures.push(redact(`${targetId} [${viewportName}]: ${failure}`));
      }
    }
  }

  const failedResults = results.filter(entry => entry.status !== 'passed');
  const outcome = failedResults.length === 0 && allFailures.length === 0 ? 'passed' : 'failed';
  const failureMessage = failedResults.length
    ? redact(
      `${failedResults.length} of ${results.length} target × viewport capture(s) failed: ` +
      failedResults.map(entry => `${entry.target} (${entry.viewport}): ${entry.failures[0] || 'unknown failure'}`).join('; ')
    )
    : null;

  return {
    outcome,
    results,
    captures: allCaptures,
    failures: allFailures,
    failureMessage
  };
}

function validateUiReviewReport(report, {
  targetIds = [],
  viewports = [],
  runId,
  evidenceRoot,
  fsImpl = fs
} = {}) {
  const errors = [];
  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    return { ok: false, errors: ['UI-review report is missing or not a JSON object.'], passedCount: 0, failedCount: 0, totalCount: 0 };
  }
  if (runId && report.run_id !== runId) errors.push('Evidence belongs to a different UI-review run.');
  if (report.outcome !== 'passed' && report.outcome !== 'failed') {
    errors.push(`Invalid report outcome: ${String(report.outcome)}`);
  }
  if (!Array.isArray(report.results)) {
    errors.push('Report is missing per-target × viewport results.');
    return { ok: false, errors, passedCount: 0, failedCount: 0, totalCount: 0 };
  }

  const byKey = new Map();
  for (const entry of report.results) {
    if (!entry || typeof entry !== 'object') {
      errors.push('Report contains a malformed result entry.');
      continue;
    }
    if (!targetIds.includes(entry.target) || !viewports.includes(entry.viewport)) {
      errors.push('Report contains an unrequested target or viewport.');
      continue;
    }
    const key = `${entry.target}\0${entry.viewport}`;
    if (byKey.has(key)) {
      errors.push(`Duplicate result entry for ${entry.target} (${entry.viewport}).`);
      continue;
    }
    byKey.set(key, entry);
  }

  let passedCount = 0;
  let failedCount = 0;
  const totalCount = targetIds.length * viewports.length;

  for (const targetId of targetIds) {
    for (const viewportName of viewports) {
      const key = `${targetId}\0${viewportName}`;
      const entry = byKey.get(key);
      if (!entry) {
        errors.push(`Missing result for requested ${targetId} (${viewportName}).`);
        continue;
      }
      if (entry.status !== 'passed' && entry.status !== 'failed') {
        errors.push(`Invalid status for ${targetId} (${viewportName}): ${String(entry.status)}.`);
        continue;
      }

      const captures = Array.isArray(entry.captures) ? entry.captures : [];
      const failures = Array.isArray(entry.failures) ? entry.failures.filter(item => typeof item === 'string' && item.trim()) : [];
      const expectedPrimary = primaryScreenshotName(targetId, viewportName);

      if (entry.status === 'passed') {
        passedCount += 1;
        if (failures.length > 0) {
          errors.push(`Passed entry for ${targetId} (${viewportName}) still records failures.`);
        }
        const primaryCapture = captures.find(capture =>
          capture && path.posix.basename(String(capture.screenshot || '')) === expectedPrimary
        );
        if (!primaryCapture) {
          errors.push(`Passed entry for ${targetId} (${viewportName}) lacks its fresh primary screenshot (${expectedPrimary}).`);
        }
        for (const capture of captures) {
          if (capture?.target !== targetId || capture?.viewport !== viewportName) {
            errors.push(`Capture does not belong to ${targetId} (${viewportName}).`);
          } else if (!hasFreshScreenshot(evidenceRoot, capture.screenshot, { fsImpl })) {
            errors.push(capture === primaryCapture
              ? `Passed entry for ${targetId} (${viewportName}) lacks its fresh primary screenshot (${expectedPrimary}).`
              : `Missing or invalid secondary screenshot for ${targetId} (${viewportName}).`);
          }
        }
      } else {
        failedCount += 1;
        if (failures.length === 0) {
          errors.push(`Failed entry for ${targetId} (${viewportName}) is missing a specific failure message.`);
        }
      }
    }
  }

  if (failedCount > 0 && report.outcome !== 'failed') {
    errors.push(`Report outcome is "${report.outcome}" even though ${failedCount} target × viewport entry(ies) failed.`);
  }
  if (Array.isArray(report.failures) && report.failures.length > 0 && report.outcome !== 'failed') {
    errors.push('Report outcome is not "failed" despite top-level failure entries.');
  }

  return {
    ok: errors.length === 0,
    errors,
    passedCount,
    failedCount,
    totalCount
  };
}

function readAndValidateUiReviewReport(evidenceRoot, {
  targetIds = [],
  viewports = [],
  runId,
  fsImpl = fs
} = {}) {
  const reportPath = path.join(evidenceRoot, 'report.json');
  if (!fsImpl.existsSync(reportPath)) {
    return {
      exists: false,
      report: null,
      validation: {
        ok: false,
        errors: ['UI-review report.json was not written.'],
        passedCount: 0,
        failedCount: 0,
        totalCount: targetIds.length * viewports.length
      }
    };
  }
  let report;
  try {
    report = JSON.parse(fsImpl.readFileSync(reportPath, 'utf8'));
  } catch (error) {
    return {
      exists: true,
      report: null,
      validation: {
        ok: false,
        errors: [`UI-review report.json could not be parsed: ${error.message}`],
        passedCount: 0,
        failedCount: 0,
        totalCount: targetIds.length * viewports.length
      }
    };
  }
  return {
    exists: true,
    report,
    validation: validateUiReviewReport(report, { targetIds, viewports, runId, evidenceRoot, fsImpl })
  };
}

module.exports = {
  executeTargetViewportPlan,
  hasFreshScreenshot,
  primaryScreenshotName,
  readAndValidateUiReviewReport,
  redactUiReviewText,
  validateUiReviewReport
};
