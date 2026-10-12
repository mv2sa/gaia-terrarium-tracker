'use strict';

// Local-CI / ci.yml parity guard (Project Amora 2.0, A2-03).
//
// scripts/local-ci.js and .github/workflows/ci.yml must always agree on which commands exist —
// otherwise the local orchestrator could silently drift from what CI actually runs. This guard
// reads scripts/local-ci/command-manifest.js (the ONE place command strings are typed) and
// scripts/local-ci/workflow-run-steps.js's safe extraction of ci.yml's `run:` step text, then
// fails on unknown, missing, duplicated, conditional, or non-blocking validation. There is no
// second, hand-typed command list anywhere in this repository.

const fs = require('fs');
const path = require('path');
const { manifestCommandLines, ALL_STAGE_COMMANDS } = require('./local-ci/command-manifest');
const { extractMeaningfulCommandLines, extractRunSteps } = require('./local-ci/workflow-run-steps');

const WORKFLOW_PATH = path.join(__dirname, '..', '.github', 'workflows', 'ci.yml');

function defaultReadFile(filePath) {
  return fs.readFileSync(filePath, 'utf8');
}

function counts(lines) {
  const result = new Map();
  for (const line of lines) result.set(line, (result.get(line) || 0) + 1);
  return result;
}

// Narrowly accept the repository's existing vision cleanup wrapper, which preserves pytest's
// exit status. Every other validation step must be the literal command, not shell control flow.
function safeValidationStep(step, command) {
  const lines = step.lines.filter(line => line && !line.startsWith('#'));
  const expected = command.id === 'test-vision-pytest'
    ? ['set +e', 'mkdir -p .local-ci-tmp', command.ciText, 'status=$?', 'rm -rf .local-ci-tmp/vision-pytest', 'exit $status']
    : [command.ciText];
  return JSON.stringify(lines) === JSON.stringify([command.ciText]) || JSON.stringify(lines) === JSON.stringify(expected);
}

function validationPolicyErrors(workflowText) {
  const lines = workflowText.split('\n');
  const errors = [];
  for (const step of extractRunSteps(workflowText)) {
    const command = ALL_STAGE_COMMANDS.find(entry => step.lines.includes(entry.ciText));
    if (!command) continue; // Unknown/altered command text fails the multiset check below.
    let start = step.lineNumber - 1;
    while (start > 0 && !/^\s*- /.test(lines[start])) start -= 1;
    let end = start + 1;
    while (end < lines.length && !/^\s{0,6}\S/.test(lines[end])) end += 1;
    let jobStart = start;
    while (jobStart > 0 && !/^  [\w-]+:/.test(lines[jobStart])) jobStart -= 1;
    let jobEnd = jobStart + 1;
    while (jobEnd < lines.length && !/^\S|^  [\w-]+:/.test(lines[jobEnd])) jobEnd += 1;
    const jobPolicy = lines.slice(jobStart, jobEnd).filter(line => /^    (if|continue-on-error):/.test(line));
    const stepPolicy = lines.slice(start, end).filter(line => /^\s*(?:- )?(if|continue-on-error):/.test(line));
    if ([...jobPolicy, ...stepPolicy].length || !safeValidationStep(step, command)) {
      errors.push(`${command.ciText}: validation must be blocking and unconditional (line ${step.lineNumber})`);
    }
    if (command.blocking === false) errors.push(`${command.id}: manifest validation must be blocking`);
  }
  return errors;
}

function checkParity({ workflowPath = WORKFLOW_PATH, readFileImpl = defaultReadFile } = {}) {
  const workflowText = readFileImpl(workflowPath);
  const ciLines = counts(extractMeaningfulCommandLines(workflowText));
  const manifestLines = counts(manifestCommandLines());

  const missingFromManifest = [...ciLines.keys()].filter(line => !manifestLines.has(line)).sort();
  const missingFromWorkflow = [...manifestLines.keys()].filter(line => !ciLines.has(line)).sort();
  const countMismatches = [...manifestLines].filter(([line, count]) => ciLines.has(line) && ciLines.get(line) !== count)
    .map(([line, count]) => `${line}: expected ${count}, found ${ciLines.get(line)}`);
  const policyErrors = validationPolicyErrors(workflowText);

  return { ok: ![missingFromManifest, missingFromWorkflow, countMismatches, policyErrors].some(list => list.length), missingFromManifest, missingFromWorkflow, countMismatches, policyErrors };
}

function main({ logger = console, exit = process.exit, workflowPath = WORKFLOW_PATH, readFileImpl = defaultReadFile } = {}) {
  const result = checkParity({ workflowPath, readFileImpl });
  if (result.ok) {
    logger.log('Local-CI / ci.yml parity guard passed — command counts match and validation is blocking and unconditional.');
    return exit(0);
  }

  logger.error('Local-CI / ci.yml parity guard FAILED:');
  [...result.countMismatches, ...result.policyErrors].forEach(error => logger.error(`    - ${error}`));
  if (result.missingFromManifest.length > 0) {
    logger.error('  Commands in .github/workflows/ci.yml with no scripts/local-ci/command-manifest.js entry (add a command, or a ciOnly-style acknowledgement):');
    result.missingFromManifest.forEach(line => logger.error(`    - ${line}`));
  }
  if (result.missingFromWorkflow.length > 0) {
    logger.error('  Commands in scripts/local-ci/command-manifest.js with no matching .github/workflows/ci.yml line (the workflow drifted, or the manifest is stale):');
    result.missingFromWorkflow.forEach(line => logger.error(`    - ${line}`));
  }
  logger.error('\nSee docs/backend-architecture.md and scripts/local-ci/command-manifest.js — this manifest is the single source of truth for both the local orchestrator and this guard.');
  return exit(1);
}

if (require.main === module) {
  main();
}

module.exports = { checkParity, main };
