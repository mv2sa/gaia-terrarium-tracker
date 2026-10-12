'use strict';

// Each registry belongs to one composition. Creating another registry cannot
// issue tokens accepted by the main authority's private executor.
function createAuthorizationRegistry() {
  const records = new WeakMap();
  return Object.freeze({
    issue(binding, check) {
      const token = Object.freeze({});
      records.set(token, { binding: Object.freeze({ ...binding }), check });
      return { token, revoke: () => records.delete(token) };
    },
    assert(token, basis, action) {
      const record = records.get(token);
      if (!record || record.binding.authorityRoot !== basis.resolved ||
          record.binding.enrollmentSha256 !== basis.enrollRow.enrollment_sha256 ||
          record.binding.transactionId !== basis.plan?.transactionId ||
          record.binding.expectedHeadSha256 !== basis.plan?.head) {
        throw Object.assign(new Error('Exact private auth recovery authorization is required'), { code: 'REFUSED_V6_REQUIRES_AUTH_RECOVERY' });
      }
      record.check(basis, action);
    }
  });
}

module.exports = { createAuthorizationRegistry };
