'use strict';

const { PUBLIC_PR_FEEDBACK_COMMANDS } = require('./command-manifest');

const PINNED_CHECKOUT_ACTION = 'actions/checkout@11d5960a326750d5838078e36cf38b85af677262';
const PINNED_SETUP_NODE_ACTION = 'actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020';
const PUBLIC_PR_WORKFLOW_NAME = 'public-pr.yml';
const PUBLIC_PR_SCHEMA = {
  name: 'Public PR Feedback',
  on: { pull_request: { branches: ['master'] } },
  permissions: { contents: 'read' },
  concurrency: { group: 'public-pr-${{ github.ref }}', 'cancel-in-progress': true },
  jobs: { 'public-pr-feedback': {
    name: 'Public PR feedback (advisory)', 'runs-on': 'ubuntu-24.04', 'timeout-minutes': 15,
    env: { CI: '1', HUSKY: '0', npm_config_audit: 'false', npm_config_fund: 'false',
      npm_config_update_notifier: 'false' },
    steps: [
      { uses: PINNED_CHECKOUT_ACTION, with: { 'persist-credentials': false, 'fetch-depth': 0 } },
      { uses: PINNED_SETUP_NODE_ACTION, with: { 'node-version': '22.22.1' } },
      { name: 'Install public npm dependencies', run: 'npm ci' },
      { name: 'Run canonical structure, web-lint, and frontend feedback checks',
        run: `${PUBLIC_PR_FEEDBACK_COMMANDS.map(command => command.ciText).join('\n')}\n` }
    ]
  } }
};

function compare(actual, expected, location) {
  if (expected === null || typeof expected !== 'object') {
    return actual === expected ? [] : [`${location}: forbidden value`];
  }
  if (!actual || typeof actual !== 'object' || Array.isArray(actual) !== Array.isArray(expected)) {
    return [`${location}: forbidden shape`];
  }
  const errors = Object.keys(actual).filter(key => !Object.hasOwn(expected, key))
    .map(key => `${location}.${key}: forbidden additional property`);
  for (const key of Object.keys(expected)) errors.push(...compare(actual[key], expected[key], `${location}.${key}`));
  return errors;
}

function checkPublicPrWorkflowStructure(parsed, rawText, label) {
  const errors = compare(parsed, PUBLIC_PR_SCHEMA, label);
  if (/\b(?:secrets|vars)\s*\./i.test(rawText)) errors.push(`${label}: forbidden context`);
  return errors;
}

module.exports = { PINNED_CHECKOUT_ACTION, PINNED_SETUP_NODE_ACTION, PUBLIC_PR_WORKFLOW_NAME,
  PUBLIC_PR_SCHEMA, checkPublicPrWorkflowStructure };
