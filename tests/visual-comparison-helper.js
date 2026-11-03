'use strict';

const crypto = require('crypto');
const path = require('path');
const playwright = require('@playwright/test');
const registry = require('./visual-comparison-registry.json');

const SAFE_SNAPSHOT_REGEX = /^[a-zA-Z0-9_.-]+\.png$/;
const SAFE_PROJECT_REGEX = /^[a-zA-Z0-9_-]*$/;

/**
 * Computes a pseudonymous hash for test identity so no raw titles or private
 * paths are recorded in annotations or persisted reports.
 */
function computeTestId(testInfo) {
  const seed = `${testInfo.testId || ''}::repeat:${testInfo.repeatEachIndex ?? 0}::retry:${testInfo.retry ?? 0}`;
  return crypto.createHash('sha256').update(seed, 'utf8').digest('hex').slice(0, 16);
}

/**
 * Determines whether the current test has been aborted, interrupted, or timed out.
 */
function isTestAborted(testInfo, error) {
  if (testInfo && (testInfo.status === 'timedOut' || testInfo.status === 'interrupted')) {
    return true;
  }
  if (error) {
    if (error.name === 'AbortError') return true;
    const msg = String(error.message || '');
    if (/interrupted|timed?out/i.test(msg)) return true;
  }
  return false;
}

/**
 * Mechanically wrapped visual comparison assertion.
 *
 * Validates test context and case registration, delegates hard/soft assertion to
 * Playwright's toHaveScreenshot matcher, and records completed comparison execution.
 *
 * @param {import('@playwright/test').Locator | import('@playwright/test').Page} target
 * @param {string} caseId Stable registered comparison case ID
 * @param {string | object} [snapshotName] Snapshot filename or options
 * @param {object} [options] Expect options (animations, maxDiffPixelRatio, etc.)
 */
async function expectVisualComparison(target, caseId, snapshotName, options = {}) {
  return await _executeVisualComparison(false, target, caseId, snapshotName, options);
}

/**
 * Soft variant of expectVisualComparison.
 */
expectVisualComparison.soft = async function(target, caseId, snapshotName, options = {}) {
  return await _executeVisualComparison(true, target, caseId, snapshotName, options);
};

async function _executeVisualComparison(isSoft, target, caseId, snapshotName, options) {
  // 1. Native helper must require test.info() context
  let testInfo;
  try {
    testInfo = playwright.test.info();
  } catch (_) {}
  if (!testInfo) {
    throw new Error('ERR_VISUAL_CONTEXT_REQUIRED');
  }

  // 2. Validate testInfo file and project
  if (typeof testInfo.file !== 'string' || !testInfo.file) {
    throw new Error('ERR_VISUAL_FILE_REQUIRED');
  }
  if (!testInfo.project || typeof testInfo.project.name !== 'string') {
    throw new Error('ERR_VISUAL_PROJECT_REQUIRED');
  }
  const projectName = testInfo.project.name;
  if (!SAFE_PROJECT_REGEX.test(projectName) || projectName.length > 64) {
    throw new Error('ERR_VISUAL_PROJECT_INVALID');
  }

  // 3. Validate caseId string
  if (!caseId || typeof caseId !== 'string' || caseId.length > 128) {
    throw new Error('ERR_VISUAL_INVALID_CASE_ID');
  }

  // 4. Validate caseId against registered 49 cases
  const registryEntry = registry.find(e => e.caseId === caseId);
  if (!registryEntry) {
    throw new Error('ERR_VISUAL_UNREGISTERED_CASE');
  }

  // 5. Validate owning spec file
  const currentFile = path.normalize(testInfo.file).replace(/\\/g, '/');
  const expectedSpec = path.normalize(registryEntry.specFile).replace(/\\/g, '/');
  if (path.relative(process.cwd(), currentFile).split(path.sep).join('/') !== expectedSpec) {
    throw new Error('ERR_VISUAL_SPEC_MISMATCH');
  }

  // 6. Resolve arguments for toHaveScreenshot
  let resolvedSnapshotName = '';
  let resolvedOptions = {};
  let args = [];

  if (typeof snapshotName === 'string') {
    if (snapshotName !== '' && (!SAFE_SNAPSHOT_REGEX.test(snapshotName) || snapshotName.length > 128)) {
      throw new Error('ERR_VISUAL_SNAPSHOT_INVALID');
    }
    resolvedSnapshotName = snapshotName;
    if (options && typeof options === 'object' && Object.keys(options).length > 0) {
      resolvedOptions = { ...options };
      args = [resolvedSnapshotName, resolvedOptions];
    } else {
      args = [resolvedSnapshotName];
    }
  } else if (snapshotName && typeof snapshotName === 'object') {
    resolvedOptions = { ...snapshotName };
    args = [resolvedOptions];
  } else if (options && typeof options === 'object' && Object.keys(options).length > 0) {
    resolvedOptions = { ...options };
    args = [resolvedOptions];
  }

  const testId = computeTestId(testInfo);

  // 7. Execute delegation (hard vs soft)
  if (isSoft) {
    const errorCountBefore = Array.isArray(testInfo.errors) ? testInfo.errors.length : 0;
    let softThrew = false;
    let softError = null;

    try {
      await playwright.expect.soft(target).toHaveScreenshot(...args);
    } catch (err) {
      softThrew = true;
      softError = err;
    }

    if (isTestAborted(testInfo, softError)) {
      if (softThrew) throw softError;
      return;
    }

    const errorCountAfter = Array.isArray(testInfo.errors) ? testInfo.errors.length : 0;
    const status = (softThrew || errorCountAfter > errorCountBefore) ? 'failed' : 'passed';

    if (Array.isArray(testInfo.annotations)) {
      testInfo.annotations.push({
        type: 'visual-comparison',
        description: JSON.stringify({
          version: 1,
          caseId,
          snapshotName: resolvedSnapshotName,
          project: projectName,
          testId,
          status,
          soft: true
        })
      });
    }

    if (softThrew) {
      throw softError;
    }
  } else {
    let hardError = null;
    let status = null;

    try {
      await playwright.expect(target).toHaveScreenshot(...args);
      status = 'passed';
    } catch (err) {
      hardError = err;
      if (!isTestAborted(testInfo, err)) {
        status = 'failed';
      }
    }

    if (status !== null && Array.isArray(testInfo.annotations)) {
      testInfo.annotations.push({
        type: 'visual-comparison',
        description: JSON.stringify({
          version: 1,
          caseId,
          snapshotName: resolvedSnapshotName,
          project: projectName,
          testId,
          status,
          soft: false
        })
      });
    }

    if (hardError) {
      throw hardError;
    }
  }
}

module.exports = { expectVisualComparison };
