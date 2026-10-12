'use strict';

// Private care-operation capability registry FACTORY.
//
// The single live instance is created INSIDE the authority module closure and is
// never exported. This module exposes no live issuer, no singleton and no custody
// mutator: a capability minted by any other instance is refused because its object
// identity is not in that instance's WeakMap. The capability carries no raw issuer,
// DB handle, key or lock flag.

function createCareOperationRegistry() {
  const operations = new WeakMap();

  function issue(fields, record) {
    if (!fields || typeof fields !== 'object' || !record || typeof record !== 'object') {
      throw new TypeError('Care operation fields and private record are required');
    }
    const cap = Object.freeze({ format: 'bw-c20-care-operation', version: 1, ...fields });
    operations.set(cap, Object.freeze({ ...record }));
    return cap;
  }

  function lookup(cap) {
    const record = cap && typeof cap === 'object' ? operations.get(cap) : null;
    if (!record) {
      const err = new Error('Care operation was not issued by the genuine native care cohort');
      err.code = 'FORGED_CARE_OPERATION_CAPABILITY';
      throw err;
    }
    return record;
  }

  return Object.freeze({ issue, lookup, has: cap => operations.has(cap) });
}

module.exports = { createCareOperationRegistry };
