'use strict';

const path = require('path');
const crypto = require('crypto');
const { fail } = require('./source-errors');

const POLICY = 'local-independent-v1';
const ASSURANCE = 'no-required-github-approvals-or-codeowners';
const identity = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,199}$/.test(value);
const equal = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();

/**
 * Operator-attested review, NOT cryptographic reviewer authentication. An owner
 * could fabricate a reviewer; this policy relies on their explicit assurance of
 * independence and retained actual review report. No signing authority is implied.
 *
 * localReview: {artifactPath:absolute canonical path,artifactSha256:hex SHA256,
 * reviewerIdentity,reviewerSession,operatorSession,authorSession}.
 * Private UTF-8 JSON artifact (<=64KiB): version:1,policy:local-independent-v1,
 * status:terminal,disposition:approve,report:nonempty review report, plus repo,
 * head,tree,baseOid,fingerprint,runId,reviewerIdentity,reviewerSession,
 * operatorIdentity,operatorSession,authorIdentity,authorSession.
 * Every bound field must match independently supplied request/receipt/PR data.
 * The caller must retain this file; this module never deletes or rewrites it.
 */
function verifyLocalReview({ disk, review, pin, accepted, ack, author, uid }) {
  try {
    if (!review || typeof review.artifactPath !== 'string' || !path.isAbsolute(review.artifactPath)
      || path.resolve(review.artifactPath) !== review.artifactPath
      || !/^[a-f0-9]{64}$/.test(review.artifactSha256)) fail('review');
    const identities = [review.reviewerIdentity, review.reviewerSession, review.operatorSession,
      review.authorSession, ack.owner, ack.session, ack.authorSession, author];
    if (!identities.every(identity) || review.operatorSession !== ack.session
      || review.authorSession !== ack.authorSession
      || equal(review.reviewerIdentity, ack.owner) || equal(review.reviewerIdentity, author)
      || equal(review.reviewerSession, ack.session) || equal(review.reviewerSession, ack.authorSession)) fail('review');
    const file = review.artifactPath;
    if (disk.realpathSync(file) !== file) fail('review');
    const before = disk.lstatSync(file);
    if (!before.isFile() || before.isSymbolicLink() || before.uid !== uid
      || before.mode & 0o077 || before.nlink !== 1 || before.size <= 0 || before.size > 65536) fail('review');
    // O_NOFOLLOW prevents a final-component swap between lstat/open. fstat binds
    // the bytes to that inode; a second read before merge catches later replacement.
    const fd = disk.openSync(file, disk.constants.O_RDONLY | disk.constants.O_NOFOLLOW);
    let bytes;
    try {
      const opened = disk.fstatSync(fd);
      if (opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size
        || opened.mode !== before.mode || opened.uid !== uid || opened.nlink !== 1) fail('review');
      bytes = disk.readFileSync(fd);
      const after = disk.fstatSync(fd);
      if (after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs) fail('review');
    } finally { disk.closeSync(fd); }
    if (bytes.length > 65536 || crypto.createHash('sha256').update(bytes).digest('hex') !== review.artifactSha256) fail('review');
    const artifact = JSON.parse(bytes.toString('utf8'));
    if (JSON.stringify(artifact) !== bytes.toString('utf8').trim() || artifact.version !== 1
      || artifact.policy !== POLICY || artifact.status !== 'terminal' || artifact.disposition !== 'approve'
      || typeof artifact.report !== 'string' || !artifact.report.trim()) fail('review');
    const expected = { repo: pin.repo, head: pin.head, tree: pin.tree, baseOid: pin.baseOid,
      fingerprint: accepted.fingerprint, runId: accepted.runId,
      reviewerIdentity: review.reviewerIdentity, reviewerSession: review.reviewerSession,
      operatorIdentity: ack.owner, operatorSession: ack.session, authorIdentity: author,
      authorSession: ack.authorSession };
    for (const [key, value] of Object.entries(expected)) if (!value || artifact[key] !== value) fail('review');
    return { dev: before.dev, ino: before.ino, sha256: review.artifactSha256 };
  } catch (_) { fail('review'); }
}

function localPolicyAllowed(policy, ack, now) {
  const configurations = [];
  if (policy.rules) configurations.push({ config: policy.rules.required_pull_request_reviews, codeowners: 'require_code_owner_reviews' });
  for (const rule of policy.branchRules || []) if (rule.type === 'pull_request') {
    configurations.push({ config: rule.parameters, codeowners: 'require_code_owner_review' });
  }
  for (const { config, codeowners } of configurations) {
    if (config === null) continue;
    if (!config || config.required_approving_review_count !== 0
      || config[codeowners] !== false || config.require_last_push_approval === true) fail('review');
  }
  if (policy.state !== 'configured') {
    if (ack.remotePolicyAssurance !== ASSURANCE || !Number.isSafeInteger(ack.policyObservedAt) || ack.policyObservedAt < 0
      || ack.policyObservedAt > now || now - ack.policyObservedAt > 300000) fail('protection');
  }
}
module.exports = { POLICY, ASSURANCE, verifyLocalReview, localPolicyAllowed };
