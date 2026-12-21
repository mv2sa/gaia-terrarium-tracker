'use strict';

const { PUBLIC_PR_FEEDBACK_COMMANDS } = require('./command-manifest');

const PINNED_CHECKOUT_ACTION = 'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1';
const PINNED_SETUP_NODE_ACTION = 'actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce';
const PINNED_GOVERNANCE_SHA = '9fae7d113a04c174d9ba171c3c4ab247601b0e0c';
const PUBLIC_PR_WORKFLOW_NAME = 'public-pr.yml';
const PR_INTAKE_WORKFLOW_NAME = 'pr-intake.yml';
const ISSUE_TRIAGE_WORKFLOW_NAME = 'issue-triage.yml';
const PR_REVIEW_WORKFLOW_NAME = 'pr-review.yml';
const ALLOWED_AI_SECRETS = new Set(['OPENCODE_API_KEY', 'AZURE_API_KEY', 'AZURE_RESOURCE_NAME', 'OPENAI_API_KEY']);
const ALLOWED_TRIAGE_VARS = new Set(['ISSUE_TRIAGE_MODELS']);
const ALLOWED_REVIEW_VARS = new Set(['PR_REVIEW_MODELS', 'PR_REVIEW_DELTA_MODELS', 'ISSUE_TRIAGE_MODELS']);
const GAIA_SENSITIVE_PATH_REGEX = '(^|/)AGENTS\\.md$|(^|/)CLAUDE\\.md$|^(CONTRIBUTING\\.md$|\\.github/workflows/|\\.github/PULL_REQUEST_TEMPLATE\\.md$|\\.github/copilot-instructions\\.md$|\\.github/instructions/|\\.github/skills/|\\.github/local-merge-policy\\.json$|\\.opencode/agent/|docs/agent/review-planning-guide\\.md$|docs/agent/review-convergence\\.md$|docs/agent/label-workflow\\.md$|scripts/check-local-ci-parity\\.js$|scripts/local-ci/public-pr-workflow-guard\\.js$)';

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

const PR_INTAKE_SCHEMA = {
  name: 'PR intake',
  on: {
    pull_request_target: {
      types: ['opened', 'reopened', 'synchronize', 'ready_for_review', 'converted_to_draft', 'edited', 'labeled', 'unlabeled', 'closed']
    },
    workflow_dispatch: {
      inputs: {
        'pr-number': { description: 'Pull request number to refresh', required: true, type: 'string' },
        'invalidate-approval': {
          description: 'Revoke existing review:approved before a re-review', required: false, type: 'boolean', default: false
        }
      }
    }
  },
  permissions: { contents: 'read', 'pull-requests': 'write', issues: 'write', statuses: 'write' },
  concurrency: { group: 'pr-intake-${{ github.event.pull_request.number || inputs.pr-number }}', 'cancel-in-progress': false },
  jobs: { intake: {
    uses: `mv2sa/.github/.github/workflows/pr-intake.yml@${PINNED_GOVERNANCE_SHA}`,
    with: {
      'pr-number': "${{ fromJSON(format('{0}', github.event.pull_request.number || inputs.pr-number)) }}",
      'invalidate-approval': "${{ inputs.invalidate-approval == true || inputs.invalidate-approval == 'true' }}",
      'allowed-media-prefixes': 'docs/assets/product/,public/demo/arcadia/,tests/visual/,tests/arcadia-browser/,tests/evergreen-browser/,tests/smoke/,vision/fixtures/,vision/tests/fixtures/',
      'extra-size-excludes': 'public/index.html,public/index.css,public/vendor/',
      'enable-provenance-gate': true,
      'provenance-enforcement': 'advisory',
      'provenance-scope': 'maintainers'
    },
    permissions: { contents: 'read', 'pull-requests': 'write', issues: 'write', statuses: 'write' }
  } }
};

const ISSUE_TRIAGE_SCHEMA = {
  name: 'Issue triage',
  on: { issue_comment: { types: ['created'] } },
  permissions: { contents: 'read', issues: 'write', 'pull-requests': 'read' },
  jobs: { triage: {
    if: "!github.event.issue.pull_request && (github.event.comment.body == '/triage' || startsWith(github.event.comment.body, '/triage '))",
    uses: `mv2sa/.github/.github/workflows/issue-triage.yml@${PINNED_GOVERNANCE_SHA}`,
    with: {
      'issue-number': '${{ github.event.issue.number }}',
      commenter: '${{ github.event.comment.user.login }}',
      'author-association': '${{ github.event.comment.author_association }}',
      'comment-body': '${{ github.event.comment.body }}',
      models: '${{ vars.ISSUE_TRIAGE_MODELS }}'
    },
    secrets: {
      OPENCODE_API_KEY: '${{ secrets.OPENCODE_API_KEY }}',
      AZURE_API_KEY: '${{ secrets.AZURE_API_KEY }}',
      AZURE_RESOURCE_NAME: '${{ secrets.AZURE_RESOURCE_NAME }}',
      OPENAI_API_KEY: '${{ secrets.OPENAI_API_KEY }}'
    },
    permissions: { contents: 'read', issues: 'write', 'pull-requests': 'read' }
  } }
};

const PR_REVIEW_SCHEMA = {
  name: 'PR review',
  on: { issue_comment: { types: ['created'] } },
  permissions: { contents: 'read', issues: 'read', 'pull-requests': 'write', actions: 'write' },
  jobs: { review: {
    if: "github.event.issue.pull_request && (github.event.comment.body == '/review' || startsWith(github.event.comment.body, '/review '))",
    uses: `mv2sa/.github/.github/workflows/pr-review.yml@${PINNED_GOVERNANCE_SHA}`,
    with: {
      'pr-number': '${{ github.event.issue.number }}',
      commenter: '${{ github.event.comment.user.login }}',
      'author-association': '${{ github.event.comment.author_association }}',
      'comment-body': '${{ github.event.comment.body }}',
      models: '${{ vars.PR_REVIEW_MODELS || vars.ISSUE_TRIAGE_MODELS }}',
      'delta-models': '${{ vars.PR_REVIEW_DELTA_MODELS }}',
      'convergence-cap': 4,
      'sensitive-path-regex': GAIA_SENSITIVE_PATH_REGEX
    },
    secrets: {
      OPENCODE_API_KEY: '${{ secrets.OPENCODE_API_KEY }}',
      AZURE_API_KEY: '${{ secrets.AZURE_API_KEY }}',
      AZURE_RESOURCE_NAME: '${{ secrets.AZURE_RESOURCE_NAME }}',
      OPENAI_API_KEY: '${{ secrets.OPENAI_API_KEY }}'
    },
    permissions: { contents: 'read', issues: 'read', 'pull-requests': 'write', actions: 'write' }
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

function checkAllowlistedContexts(rawText, label, allowedVars) {
  const errors = [];
  if (/\bsecrets\s*:\s*inherit\b/i.test(rawText)) errors.push(`${label}: secrets: inherit is forbidden`);
  const contextRefPattern = /\b(secrets|vars)\s*(?:\.\s*([A-Za-z0-9_]+)|\[)/gi;
  let match;
  while ((match = contextRefPattern.exec(rawText)) !== null) {
    const kind = match[1].toLowerCase();
    const key = match[2];
    const allowed = kind === 'secrets' ? ALLOWED_AI_SECRETS : allowedVars;
    if (!key || !allowed.has(key)) errors.push(`${label}: forbidden ${kind} reference`);
  }
  return errors;
}

function checkPublicPrWorkflowStructure(parsed, rawText, label) {
  const errors = compare(parsed, PUBLIC_PR_SCHEMA, label);
  if (/\b(?:secrets|vars)\s*(?:\.|\[)/i.test(rawText)) errors.push(`${label}: forbidden context`);
  return errors;
}

function checkPrIntakeWorkflowStructure(parsed, rawText, label) {
  const errors = compare(parsed, PR_INTAKE_SCHEMA, label);
  if (/\b(?:secrets|vars)\s*(?:\.|\[)/i.test(rawText)) errors.push(`${label}: forbidden context`);
  return errors;
}

function checkIssueTriageWorkflowStructure(parsed, rawText, label) {
  return [
    ...compare(parsed, ISSUE_TRIAGE_SCHEMA, label),
    ...checkAllowlistedContexts(rawText, label, ALLOWED_TRIAGE_VARS)
  ];
}

function checkPrReviewWorkflowStructure(parsed, rawText, label) {
  return [
    ...compare(parsed, PR_REVIEW_SCHEMA, label),
    ...checkAllowlistedContexts(rawText, label, ALLOWED_REVIEW_VARS)
  ];
}

module.exports = {
  PINNED_CHECKOUT_ACTION,
  PINNED_SETUP_NODE_ACTION,
  PUBLIC_PR_WORKFLOW_NAME,
  PR_INTAKE_WORKFLOW_NAME,
  ISSUE_TRIAGE_WORKFLOW_NAME,
  PR_REVIEW_WORKFLOW_NAME,
  PUBLIC_PR_SCHEMA,
  GAIA_SENSITIVE_PATH_REGEX,
  checkPublicPrWorkflowStructure,
  checkPrIntakeWorkflowStructure,
  checkIssueTriageWorkflowStructure,
  checkPrReviewWorkflowStructure
};
