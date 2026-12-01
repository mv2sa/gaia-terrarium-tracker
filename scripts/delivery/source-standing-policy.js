'use strict';

const { isDeepStrictEqual } = require('node:util');
const { fail } = require('./source-errors');
const { ASSURANCE } = require('./source-local-review');

const POLICY_PATH = '.github/local-merge-policy.json';
const STATUS_PARAMETERS = new Set(['required_status_checks', 'strict_required_status_checks_policy', 'do_not_enforce_on_create']);
const REVIEW_PARAMETERS = new Set(['required_approving_review_count', 'require_code_owner_review',
  'require_last_push_approval', 'required_review_thread_resolution', 'required_reviewers', 'dismiss_stale_reviews_on_push',
  'require_extra_approval_for_unattributed_changes', 'allowed_merge_methods']);

function supportedRule(rule) {
  const parameters = rule?.parameters;
  if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) return false;
  if (rule.type === 'required_status_checks') {
    return Object.keys(parameters).every(key => STATUS_PARAMETERS.has(key))
      && [false, undefined].includes(parameters.strict_required_status_checks_policy);
  }
  return rule.type === 'pull_request'
    && Object.keys(parameters).every(key => REVIEW_PARAMETERS.has(key))
    && [false, undefined].includes(parameters.required_review_thread_resolution)
    && [false, undefined].includes(parameters.require_extra_approval_for_unattributed_changes)
    && (parameters.required_reviewers === undefined || (Array.isArray(parameters.required_reviewers) && parameters.required_reviewers.length === 0))
    && (parameters.allowed_merge_methods === undefined || (Array.isArray(parameters.allowed_merge_methods) && parameters.allowed_merge_methods.includes('squash')));
}

function standingAcknowledgment({ pin, policy, localReview, repository, user, git, now }) {
  if (!localReview || policy.state !== 'unavailable-403'
    || (!policy.branchRules && !policy.rulesUnavailable403)
    || policy.branchRules?.some(rule => !supportedRule(rule))
    || repository.private !== true || repository.full_name !== pin.repo) fail('protection');
  const owner = repository.owner?.login;
  const expected = { version: 1, repo: pin.repo, base: pin.base, owner,
    assurance: ASSURANCE, requiredChecks: [] };
  let observed;
  try { observed = JSON.parse(git(['--no-replace-objects', 'show', `${pin.baseOid}:${POLICY_PATH}`])); }
  catch { fail('protection'); }
  if (typeof owner !== 'string' || owner !== user.login || repository.permissions?.admin !== true
    || !isDeepStrictEqual(observed, expected)) fail('protection');
  return { ...pin, owner, acknowledged: true, requiredChecks: [],
    session: localReview.operatorSession, authorSession: localReview.authorSession,
    remotePolicyAssurance: ASSURANCE, policyObservedAt: now };
}

module.exports = { standingAcknowledgment };
