'use strict';

// Local-CI / hosted workflow safety guard (Project Gandalf GD-07).
//
// Single authoritative source of truth: scripts/local-ci/command-manifest.js.
// Complete acceptance is local. Public PR feedback is advisory; receipt verification is manual.
//
// This guard enforces a closed, allowlist-only schema for all hosted workflows.

const fs = require('fs');
const path = require('path');
const YAML = require('yaml');
const {
  STAGE_ORDER,
  ALL_STAGE_COMMANDS,
  PREFLIGHT_BOOTSTRAP_COMMANDS,
  manifestCommandLines
} = require('./local-ci/command-manifest');

const {
  PINNED_CHECKOUT_ACTION,
  PUBLIC_PR_WORKFLOW_NAME,
  PR_INTAKE_WORKFLOW_NAME,
  ISSUE_TRIAGE_WORKFLOW_NAME,
  PR_REVIEW_WORKFLOW_NAME,
  COPILOT_WATCHER_WORKFLOW_NAME,
  checkPublicPrWorkflowStructure,
  checkPrIntakeWorkflowStructure,
  checkIssueTriageWorkflowStructure,
  checkPrReviewWorkflowStructure,
  checkCopilotWatcherWorkflowStructure
} = require('./local-ci/public-pr-workflow-guard');

const WORKFLOWS_DIR = path.resolve(__dirname, '../.github/workflows');
const CI_WORKFLOW_PATH = path.join(WORKFLOWS_DIR, 'ci.yml');
const ALLOWED_WORKFLOW_FILES = Object.freeze(new Set([
  'ci.yml',
  PUBLIC_PR_WORKFLOW_NAME,
  PR_INTAKE_WORKFLOW_NAME,
  ISSUE_TRIAGE_WORKFLOW_NAME,
  PR_REVIEW_WORKFLOW_NAME,
  COPILOT_WATCHER_WORKFLOW_NAME
]));
const CHECKOUT_ACTION_PATTERN = /^actions\/checkout@[0-9a-f]{40}$/;
const VERIFY_RUN_CMD = 'node scripts/local-ci/portable-receipt.js --verify';

// Trusted verifier execution is a closed contract, not just a run-command allowlist.
// In particular checkout inputs and loader/shell environment must never select code.
const HOSTED_SCHEMA = {
  name: 'CI',
  on: { workflow_dispatch: { inputs: {
    receipt_json: { description: 'Owner-reported portable gate receipt JSON', required: true, type: 'string' },
    target_commit: { description: 'Target commit SHA to verify', required: true, type: 'string' }
  } } },
  permissions: { contents: 'read' },
  jobs: { 'verify-receipt': {
    name: 'Verify portable receipt', 'runs-on': 'ubuntu-latest', 'timeout-minutes': 5,
    steps: [
      { uses: PINNED_CHECKOUT_ACTION, with: { ref: 'master', 'persist-credentials': false, 'fetch-depth': 0 } },
      { name: 'Verify owner-reported local evidence consistency',
        env: { RECEIPT_JSON: '${{ inputs.receipt_json }}', TARGET_COMMIT: '${{ inputs.target_commit }}' },
        run: VERIFY_RUN_CMD }
    ]
  } }
};

function checkClosedSchema(actual, expected, location) {
  if (expected === null || typeof expected !== 'object') {
    return actual === expected ? [] : [`${location}: forbidden value; only the approved hosted value is permitted`];
  }
  if (!actual || typeof actual !== 'object' || Array.isArray(actual) !== Array.isArray(expected)) {
    return [`${location}: forbidden shape; only the approved hosted schema is permitted`];
  }
  const errors = Object.keys(actual).filter(key => !Object.hasOwn(expected, key))
    .map(key => `${location}.${key}: forbidden additional property`);
  for (const key of Object.keys(expected)) {
    errors.push(...checkClosedSchema(actual[key], expected[key], `${location}.${key}`));
  }
  return errors;
}

function defaultReadFile(filePath) {
  return fs.readFileSync(filePath, 'utf8');
}

function checkWorkflowTextSecurity(rawText, label, { allowSecretsAndVars = false } = {}) {
  const errors = [];
  if (!allowSecretsAndVars && /\b(?:secrets|vars)\s*(?:\.|\[)/i.test(rawText)) {
    errors.push(`${label}: secrets and vars contexts are forbidden`);
  }
  if (/\$\{\{\s*(?:github\.(?:event\.|head_ref|base_ref)|inputs\.)[\s\S]*?\}\}/.test(rawText) &&
      /^\s*(?:-\s+)?run:\s*[|>]/m.test(rawText)) {
    errors.push(`${label}: direct context interpolation into run steps is forbidden`);
  }
  const lines = rawText.replace(/\r\n/g, '\n').split('\n');

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (/^\s*%(?:YAML|TAG)\b/i.test(line)) {
      errors.push(`${label}:${i + 1}: YAML directives are forbidden in hosted workflows`);
    }
    // Reject YAML anchors, aliases, and merge keys, including flow collections.
    if (/(?:^|[\s\[{,:])[&*][a-zA-Z0-9_-]+/.test(trimmed.replace(/\s+#.*$/, '')) || /^<<\s*:/.test(trimmed)) {
      errors.push(`${label}:${i + 1}: YAML anchors, aliases, and merge keys are forbidden in hosted workflows`);
    }

    // Reject direct shell interpolation of inputs/github context into run commands
    if (/^\s*(?:-\s+)?run:/.test(line) && /\$\{\{\s*(?:inputs|github)\./.test(line)) {
      errors.push(`${label}:${i + 1}: direct context interpolation into run steps is forbidden; pass parameters via env: mapping`);
    }

    // Reject multiline expression injection
    if (/\$\{\{[\s\S]*?\n[\s\S]*?\}\}/.test(line)) {
      errors.push(`${label}:${i + 1}: multiline expression injection is forbidden`);
    }
  }

  return errors;
}

function checkWorkflowTriggers(triggers, label) {
  const errors = [];
  if (!triggers || typeof triggers !== 'object' || Array.isArray(triggers)) {
    return [`${label}: workflow must define an 'on:' mapping object`];
  }

  const triggerKeys = Object.keys(triggers);
  for (const key of triggerKeys) {
    if (key !== 'workflow_dispatch') {
      errors.push(`${label}: automatic trigger '${key}' is forbidden; triggers must contain only 'workflow_dispatch'`);
    }
  }
  if (!triggerKeys.includes('workflow_dispatch')) {
    errors.push(`${label}: workflow must include 'workflow_dispatch' trigger`);
  }

  const dispatch = triggers.workflow_dispatch;
  if (!dispatch || typeof dispatch !== 'object' || !dispatch.inputs) {
    errors.push(`${label}: workflow_dispatch must declare 'inputs' for receipt verification`);
  } else {
    const inputs = dispatch.inputs;
    if (!inputs.receipt_json || !inputs.target_commit) {
      errors.push(`${label}: workflow_dispatch inputs must declare both 'receipt_json' and 'target_commit'`);
    }
  }

  return errors;
}

function checkWorkflowPermissions(permissions, label) {
  const errors = [];
  if (!permissions) {
    return [`${label}: top-level permissions must be declared`];
  }

  if (typeof permissions === 'string') {
    if (permissions !== 'contents: read') {
      errors.push(`${label}: top-level permissions must be 'contents: read' (found '${permissions}')`);
    }
    return errors;
  }

  if (typeof permissions === 'object' && !Array.isArray(permissions)) {
    const keys = Object.keys(permissions);
    if (keys.length !== 1 || keys[0] !== 'contents' || permissions.contents !== 'read') {
      errors.push(`${label}: permissions must be strictly 'contents: read' (found ${JSON.stringify(permissions)})`);
    }
    return errors;
  }

  errors.push(`${label}: permissions must be a mapping or 'contents: read'`);
  return errors;
}

function checkJobStepOne(step, jobId, label) {
  if (!step || typeof step !== 'object') return [`${label}: forbidden checkout step shape`];
  const errors = [];
  if (!CHECKOUT_ACTION_PATTERN.test(step.uses)) {
    errors.push(`${label}: job '${jobId}' step 1 must use a pinned actions/checkout SHA (found '${step.uses}')`);
  }

  const withArgs = step.with;
  if (!withArgs || typeof withArgs !== 'object') {
    errors.push(`${label}: job '${jobId}' step 1 checkout must specify with: parameters`);
  } else {
    if (withArgs.ref !== 'master') {
      errors.push(`${label}: job '${jobId}' step 1 checkout must specify 'ref: master'`);
    }
    if (withArgs['persist-credentials'] !== false) {
      errors.push(`${label}: job '${jobId}' step 1 checkout must specify 'persist-credentials: false'`);
    }
    if (withArgs['fetch-depth'] !== 0) {
      errors.push(`${label}: job '${jobId}' step 1 checkout must specify 'fetch-depth: 0'`);
    }
  }
  return errors;
}

function checkJobStepTwo(step, jobId, label) {
  if (!step || typeof step !== 'object') return [`${label}: forbidden verifier step shape`];
  const errors = [];
  if (step.run !== VERIFY_RUN_CMD) {
    errors.push(`${label}: job '${jobId}' step 2 must run '${VERIFY_RUN_CMD}' (found '${step.run}')`);
  }

  const env = step.env;
  if (!env || typeof env !== 'object') {
    errors.push(`${label}: job '${jobId}' step 2 must declare env: mapping for inputs`);
  } else {
    if (env.RECEIPT_JSON !== '${{ inputs.receipt_json }}' || env.TARGET_COMMIT !== '${{ inputs.target_commit }}') {
      errors.push(`${label}: job '${jobId}' step 2 env must map RECEIPT_JSON and TARGET_COMMIT exactly`);
    }
  }
  return errors;
}

function checkJobStructureAndSteps(job, jobId, label) {
  if (!job || typeof job !== 'object') return [`${label}: forbidden job shape`];
  const errors = [];

  for (const forbiddenKey of ['matrix', 'services', 'container', 'defaults', 'if', 'continue-on-error', 'uses', 'permissions']) {
    if (Object.prototype.hasOwnProperty.call(job, forbiddenKey)) {
      errors.push(`${label}: job '${jobId}' declares forbidden '${forbiddenKey}' property`);
    }
  }

  if (job['runs-on'] !== 'ubuntu-latest') {
    errors.push(`${label}: job '${jobId}' runs-on must be 'ubuntu-latest' (found '${job['runs-on']}')`);
  }

  const timeout = job['timeout-minutes'];
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 10) {
    errors.push(`${label}: job '${jobId}' timeout-minutes must be a safe integer between 1 and 10`);
  }

  const steps = job.steps;
  if (!Array.isArray(steps)) {
    errors.push(`${label}: job '${jobId}' steps must be an array`);
    return errors;
  }

  for (let idx = 0; idx < steps.length; idx++) {
    const step = steps[idx];
    if (step && typeof step === 'object') {
      if (typeof step.uses === 'string' && !CHECKOUT_ACTION_PATTERN.test(step.uses)) {
        errors.push(`${label}: job '${jobId}' step ${idx + 1} uses forbidden action '${step.uses}'`);
      }
      if (typeof step.run === 'string' && step.run !== VERIFY_RUN_CMD) {
        errors.push(`${label}: job '${jobId}' step ${idx + 1} runs forbidden step '${step.run}'`);
      }
    }
  }

  if (steps.length !== 2) {
    errors.push(`${label}: job '${jobId}' steps must contain exactly 2 allowed steps (checkout and verify)`);
    return errors;
  }

  errors.push(...checkJobStepOne(steps[0], jobId, label));
  errors.push(...checkJobStepTwo(steps[1], jobId, label));

  return errors;
}

function checkWorkflowStructure(parsedYaml, label) {
  const errors = [];
  if (!parsedYaml || typeof parsedYaml !== 'object' || Array.isArray(parsedYaml)) {
    return [`${label}: workflow must be a valid YAML mapping object`];
  }

  errors.push(...checkClosedSchema(parsedYaml, HOSTED_SCHEMA, label));

  errors.push(...checkWorkflowTriggers(parsedYaml.on, label));
  errors.push(...checkWorkflowPermissions(parsedYaml.permissions, label));

  const jobs = parsedYaml.jobs;
  if (!jobs || typeof jobs !== 'object' || Array.isArray(jobs)) {
    errors.push(`${label}: workflow must define a 'jobs:' mapping`);
    return errors;
  }

  const jobKeys = Object.keys(jobs);
  if (jobKeys.length !== 1) {
    errors.push(`${label}: workflow must define exactly 1 job (found ${jobKeys.length})`);
    return errors;
  }

  errors.push(...checkJobStructureAndSteps(jobs[jobKeys[0]], jobKeys[0], label));
  return errors;
}

function checkLocalManifestIntegrity() {
  const errors = [];

  if (!Array.isArray(STAGE_ORDER) || STAGE_ORDER.length !== 7) {
    errors.push('Manifest STAGE_ORDER must contain exactly 7 canonical stages');
  }

  if (!Array.isArray(ALL_STAGE_COMMANDS) || ALL_STAGE_COMMANDS.length === 0) {
    errors.push('Manifest ALL_STAGE_COMMANDS must be a non-empty array of gate commands');
  } else {
    for (const command of ALL_STAGE_COMMANDS) {
      if (!command.id || !command.stage || !command.run) {
        errors.push(`Manifest command '${command.id || 'unknown'}' is malformed`);
      }
      if (command.blocking === false) {
        errors.push(`Manifest command '${command.id}' must be blocking`);
      }
    }
  }

  if (!Array.isArray(PREFLIGHT_BOOTSTRAP_COMMANDS) || PREFLIGHT_BOOTSTRAP_COMMANDS.length === 0) {
    errors.push('Manifest PREFLIGHT_BOOTSTRAP_COMMANDS must be preserved for local bootstrap');
  }

  return errors;
}

function checkParity({
  workflowPath = null,
  workflowDir = WORKFLOWS_DIR,
  readFileImpl = defaultReadFile
} = {}) {
  const errors = [];
  errors.push(...checkLocalManifestIntegrity());

  let workflowFiles = [];
  if (workflowPath) {
    workflowFiles = [workflowPath];
  } else if (fs.existsSync(workflowDir)) {
    const entries = fs.readdirSync(workflowDir);
    workflowFiles = entries
      .filter(name => name.endsWith('.yml') || name.endsWith('.yaml'))
      .map(name => path.join(workflowDir, name));

    for (const name of ALLOWED_WORKFLOW_FILES) {
      if (!entries.includes(name)) errors.push(`Missing required hosted workflow '${name}'`);
    }

    // Forbid unexpected or rogue workflows in .github/workflows/
    for (const name of entries) {
      if ((name.endsWith('.yml') || name.endsWith('.yaml')) && !ALLOWED_WORKFLOW_FILES.has(name)) {
        errors.push(`Unexpected hosted workflow '${name}'; only approved workflows are permitted.`);
      }
    }
  }

  if (workflowFiles.length === 0) {
    errors.push(`No workflow files found in ${workflowDir}`);
  }

  for (const filePath of workflowFiles) {
    let rawText;
    try {
      rawText = readFileImpl(filePath);
    } catch (err) {
      errors.push(`Unable to read workflow file ${filePath}: ${err.message}`);
      continue;
    }

    const label = path.basename(filePath);
    errors.push(...checkWorkflowTextSecurity(rawText, label, {
      allowSecretsAndVars: label === ISSUE_TRIAGE_WORKFLOW_NAME || label === PR_REVIEW_WORKFLOW_NAME
    }));

    let parsed;
    try {
      parsed = YAML.parse(rawText, { version: '1.2', merge: false, uniqueKeys: true, maxAliasCount: 0 });
    } catch (yamlErr) {
      errors.push(`${label}: invalid YAML syntax: ${yamlErr.message}`);
      continue;
    }

    if (label === PUBLIC_PR_WORKFLOW_NAME) {
      errors.push(...checkPublicPrWorkflowStructure(parsed, rawText, label));
    } else if (label === PR_INTAKE_WORKFLOW_NAME) {
      errors.push(...checkPrIntakeWorkflowStructure(parsed, rawText, label));
    } else if (label === ISSUE_TRIAGE_WORKFLOW_NAME) {
      errors.push(...checkIssueTriageWorkflowStructure(parsed, rawText, label));
    } else if (label === PR_REVIEW_WORKFLOW_NAME) {
      errors.push(...checkPrReviewWorkflowStructure(parsed, rawText, label));
    } else if (label === COPILOT_WATCHER_WORKFLOW_NAME) {
      errors.push(...checkCopilotWatcherWorkflowStructure(parsed, rawText, label));
    } else {
      errors.push(...checkWorkflowStructure(parsed, label));
    }
  }

  const ok = errors.length === 0;
  return {
    ok,
    errors,
    missingFromManifest: [],
    missingFromWorkflow: [],
    countMismatches: [],
    policyErrors: errors,
    manifestCommandLines: manifestCommandLines()
  };
}

function main({
  logger = console,
  exit = process.exit,
  workflowPath = null,
  workflowDir = WORKFLOWS_DIR,
  readFileImpl = defaultReadFile
} = {}) {
  const result = checkParity({ workflowPath, workflowDir, readFileImpl });
  if (result.ok) {
    logger.log('Local-CI / hosted workflow safety guard passed — full acceptance remains local; hosted PR feedback is advisory and receipt verification is manual.');
    return exit(0);
  }

  logger.error('Local-CI / hosted workflow safety guard FAILED:');
  result.errors.forEach(err => logger.error(`    - ${err}`));
  return exit(1);
}

if (require.main === module) {
  main();
}

module.exports = {
  checkParity,
  main,
  checkWorkflowTextSecurity,
  checkWorkflowTriggers,
  checkWorkflowPermissions,
  checkJobStructureAndSteps,
  checkWorkflowStructure,
  checkLocalManifestIntegrity,
  CI_WORKFLOW_PATH,
  WORKFLOWS_DIR,
  ALLOWED_WORKFLOW_FILES
};
