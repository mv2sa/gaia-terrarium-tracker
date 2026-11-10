'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_REGISTRY_PATH = path.resolve(__dirname, '../../tests/visual-comparison-registry.json');
const KNOWN_COMMAND_IDS = new Set([
  'test-visual',
  'test-arcadia-visual',
  'test-evergreen-visual',
  'test-settings-visual'
]);
const KNOWN_MODES = new Set(['visual', 'browser', 'partial']);
const VISUAL_REPORT_ROLES = Object.freeze({ full: 'visual-full', browser: 'browser', diagnostic: 'visual-diagnostic' });

const SAFE_SNAPSHOT_REGEX = /^[a-zA-Z0-9_.-]+\.png$/;
const STRICT_HEX_TEST_ID_REGEX = /^[a-f0-9]{16}$|^[a-f0-9]{64}$/;
const SAFE_PROJECT_REGEX = /^[a-zA-Z0-9_-]*$/;

/**
 * Loads the canonical 49-case visual comparison registry.
 *
 * @param {string} [registryPath]
 * @returns {Array<{ caseId: string, specFile: string, commandId: string, surface: string }>}
 */
function loadRegistry(registryPath = DEFAULT_REGISTRY_PATH) {
  const content = fs.readFileSync(registryPath, 'utf8');
  const parsed = JSON.parse(content);
  validateRegistry(parsed);
  return parsed;
}

/**
 * Validates a single execution record against strict version 1 closed schema.
 *
 * @param {object} rec
 * @param {Set<string>} registeredCaseIds
 * @returns {{ valid: boolean, record?: object, errorCode?: string }}
 */
function validateExecutionRecord(rec, registeredCaseIds) {
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) {
    return { valid: false, errorCode: 'RECORD_NOT_OBJECT' };
  }

  const keys = Object.keys(rec);
  if (keys.length !== 7) {
    return { valid: false, errorCode: 'INVALID_FIELD_COUNT' };
  }

  // Exact 7 required fields: version, caseId, snapshotName, project, testId, status, soft
  if (rec.version !== 1) {
    return { valid: false, errorCode: 'INVALID_VERSION' };
  }

  if (typeof rec.caseId !== 'string' || !rec.caseId || rec.caseId.length > 128) {
    return { valid: false, errorCode: 'INVALID_CASE_ID' };
  }

  if (!registeredCaseIds.has(rec.caseId)) {
    return { valid: false, errorCode: 'UNREGISTERED_CASE_ID' };
  }

  if (typeof rec.snapshotName !== 'string' || rec.snapshotName.length > 128) {
    return { valid: false, errorCode: 'INVALID_SNAPSHOT_NAME' };
  }
  if (rec.snapshotName !== '' && !SAFE_SNAPSHOT_REGEX.test(rec.snapshotName)) {
    return { valid: false, errorCode: 'UNSAFE_SNAPSHOT_NAME' };
  }

  if (typeof rec.project !== 'string' || rec.project.length > 64 || !SAFE_PROJECT_REGEX.test(rec.project)) {
    return { valid: false, errorCode: 'INVALID_PROJECT' };
  }

  if (typeof rec.testId !== 'string' || !STRICT_HEX_TEST_ID_REGEX.test(rec.testId)) {
    return { valid: false, errorCode: 'INVALID_TEST_ID' };
  }

  if (rec.status !== 'passed' && rec.status !== 'failed') {
    return { valid: false, errorCode: 'INVALID_STATUS' };
  }

  if (typeof rec.soft !== 'boolean') {
    return { valid: false, errorCode: 'INVALID_SOFT' };
  }

  return {
    valid: true,
    record: {
      version: 1,
      caseId: rec.caseId,
      snapshotName: rec.snapshotName,
      project: rec.project,
      testId: rec.testId,
      status: rec.status,
      soft: rec.soft
    }
  };
}

function validateRegistry(registry) {
  if (!Array.isArray(registry) || registry.length === 0 || registry.length > 500) throw new Error('ERR_REGISTRY_MALFORMED');
  const ids = new Set();
  for (const entry of registry) {
    if (!entry || Object.keys(entry).sort().join(',') !== 'caseId,commandId,specFile,surface' ||
        typeof entry.caseId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9:_.-]{0,127}$/.test(entry.caseId) || ids.has(entry.caseId) ||
        !KNOWN_COMMAND_IDS.has(entry.commandId) || !['application', 'style-guide'].includes(entry.surface) ||
        typeof entry.specFile !== 'string' || path.posix.isAbsolute(entry.specFile) || entry.specFile.includes('\\') ||
        entry.specFile.split('/').some(part => !part || part === '..' || part === '.') || !entry.specFile.endsWith('.spec.js')) {
      throw new Error('ERR_REGISTRY_MALFORMED');
    }
    ids.add(entry.caseId);
  }
}

function incompleteResult(commandId, mode, executions, malformedCount, unknownCount = 0) {
  const ok = mode === 'browser' && executions.length === 0 && malformedCount === 0 && unknownCount === 0;
  const failed = executions.filter(record => record.status === 'failed').map(record => record.caseId);
  return { ok, commandId, mode,
    summary: { registeredCases: 0, executedCases: executions.length, totalExecutions: executions.length,
      failedComparisons: failed.length, completeInventory: false, passed: ok },
    unknownCount, duplicates: [], missing: [], failedComparisons: failed, malformedCount };
}

/**
 * Pure validation of recorded visual comparison executions against registry and role constraints.
 *
 * @param {object} params
 * @param {string} params.commandId Visual command identifier
 * @param {Array<object>} [params.executions] Comparison execution records
 * @param {Array<object>} [params.registry] Registry override
 * @param {boolean} [params.requireComplete=true] Whether complete registered inventory is required
 * @param {string} [params.mode='visual'] Operational mode ('visual' | 'browser' | 'partial')
 */
function validateComparisonExecutions({
  commandId,
  executions = [],
  registry = loadRegistry(),
  requireComplete = true,
  mode = 'visual'
}) {
  validateRegistry(registry);

  if (commandId !== 'all' && commandId !== 'browser' && !KNOWN_COMMAND_IDS.has(commandId)) {
    throw new Error('ERR_UNKNOWN_COMMAND_ID');
  }

  if (!KNOWN_MODES.has(mode)) {
    throw new Error('ERR_UNKNOWN_MODE');
  }

  if (!Array.isArray(executions) || executions.length > 500) {
    return incompleteResult(commandId, mode, [], Array.isArray(executions) ? executions.length : 1);
  }

  const allKnownCaseIds = new Set(registry.map(c => c.caseId));
  const expectedCases = (commandId && commandId !== 'all' && commandId !== 'browser')
    ? registry.filter(c => c.commandId === commandId)
    : registry;
  const expectedCaseIds = new Set(expectedCases.map(c => c.caseId));

  const validExecutions = [];
  let malformedCount = 0;
  let unknownCount = 0;

  for (const item of executions) {
    const check = validateExecutionRecord(item, allKnownCaseIds);
    if (!check.valid) {
      if (check.errorCode === 'UNREGISTERED_CASE_ID') {
        unknownCount++;
      } else {
        malformedCount++;
      }
      continue;
    }

    const rec = check.record;
    if (commandId && commandId !== 'all' && commandId !== 'browser' && !expectedCaseIds.has(rec.caseId)) {
      unknownCount++;
      continue;
    }

    validExecutions.push(rec);
  }

  // Browser stage commands: zero visual comparisons allowed
  if (mode === 'browser') {
    return incompleteResult(commandId, mode, validExecutions, malformedCount, unknownCount);
  }

  // Duplicate execution identities: caseId + project + testId + snapshotName
  const seenIdentities = new Set();
  const duplicates = [];
  for (const rec of validExecutions) {
    const identityKey = `${rec.caseId}::${rec.project}::${rec.testId}::${rec.snapshotName}`;
    if (seenIdentities.has(identityKey)) {
      duplicates.push(identityKey);
    } else {
      seenIdentities.add(identityKey);
    }
  }

  // Failed comparisons
  const failedComparisons = validExecutions.filter(r => r.status === 'failed');

  // Missing case IDs
  const executedCaseIds = new Set(validExecutions.map(r => r.caseId));
  const missing = [];
  for (const expectedId of expectedCaseIds) {
    if (!executedCaseIds.has(expectedId)) {
      missing.push(expectedId);
    }
  }

  const ok = unknownCount === 0 &&
             duplicates.length === 0 &&
             (!requireComplete || missing.length === 0) &&
             failedComparisons.length === 0 &&
             malformedCount === 0;

  const isComplete = Boolean(requireComplete && missing.length === 0);

  return {
    ok,
    commandId: commandId || 'all',
    mode,
    summary: {
      registeredCases: expectedCaseIds.size,
      executedCases: executedCaseIds.size,
      totalExecutions: validExecutions.length,
      failedComparisons: failedComparisons.length,
      completeInventory: isComplete,
      passed: ok
    },
    unknownCount,
    duplicates,
    missing: requireComplete ? missing : [],
    failedComparisons: failedComparisons.map(f => f.caseId),
    malformedCount
  };
}

module.exports = {
  loadRegistry,
  validateComparisonExecutions,
  validateRegistry,
  VISUAL_REPORT_ROLES
};
