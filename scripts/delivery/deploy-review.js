'use strict';

const path = require('path');
const { fail, hash } = require('./deploy-policy');

function validateReview({ input, bound, storage }) {
  const name = value => typeof value === 'string' && /^[a-zA-Z0-9_.@-]{1,100}$/.test(value);
  const session = value => typeof value === 'string' && /^[a-zA-Z0-9_.-]{1,150}$/.test(value);
  const { owner, reviewer, review } = input;
  if (!owner || !reviewer || owner.attested !== true || reviewer.attested !== true || !name(owner.name) || !name(reviewer.name) ||
      !session(owner.sessionId) || !session(reviewer.sessionId) || owner.name === reviewer.name || owner.sessionId === reviewer.sessionId ||
      !review || !path.isAbsolute(review.path) || !/^[a-f0-9]{64}$/.test(review.sha256)) fail('DEPLOY_REVIEW');
  storage.root(path.dirname(review.path), true);
  const bytes = storage.read(review.path, true);
  if (hash(bytes) !== review.sha256) fail('DEPLOY_REVIEW');
  const report = JSON.parse(bytes.toString('utf8'));
  if (report.schemaVersion !== 1 || report.kind !== 'deployment-review' || report.status !== 'completed' || report.verdict !== 'approve' ||
      report.provenance !== 'operator-attested-independent-session' || report.planHash !== bound.planHash ||
      report.implementationHash !== bound.plan.implementationHash || report.scope !== input.scope ||
      report.reviewer?.name !== reviewer.name || report.reviewer?.sessionId !== reviewer.sessionId ||
      report.operator?.name !== owner.name || report.operator?.sessionId !== owner.sessionId ||
      typeof report.report !== 'string' || report.report.trim().length < 20 || report.report.length > 100000 ||
      !Array.isArray(report.findings) || report.findings.length || !Number.isFinite(Date.parse(report.completedAt))) fail('DEPLOY_REVIEW');
  return { owner: owner.name, ownerSession: owner.sessionId, reviewer: reviewer.name, reviewerSession: reviewer.sessionId,
    reviewSha256: review.sha256, attestationOnly: true,
    trust: 'operator-attested provenance; retained terminal report, not cryptographic authentication' };
}
module.exports = { validateReview };
