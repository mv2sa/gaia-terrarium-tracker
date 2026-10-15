'use strict';

// Private allocation validation operations composed by the sole authority owner.
// All authority/capability state and dedicated custody dispatch remain injected closures.

function createAuthorityAllocationOps(deps) {
  const {
    assertAuthorityInstance, getPrivateAllocationRecord, createAllocationBindingCap,
    validateSourceAllocationRecord, validateOrdinaryAllocationMembers = null,
    assertAllocationFileRaw, assertOrdinaryAllocationFile = null, authScopes, parseStrict,
    validateAuthCustody, validateCompletedBornAllocations, readContinuityAllocation,
    readReservedWitnessAllocation, readBornAllocation, validatePreferenceAllocation,
    assertPreferenceAllocationFile
  } = deps;

  function validateSourceAllocations({ authority, enrollmentOrState } = {}) {
    const inst = assertAuthorityInstance(authority);
    const allocationRecord = getPrivateAllocationRecord(enrollmentOrState, inst.authorityId);
    validatePreferenceAllocation({ authority, enrollmentOrState, allocationRecord });
    const bindingResult = (allocationRecord.version === 2 || allocationRecord.version === 3)
      ? typeof validateOrdinaryAllocationMembers === 'function'
        ? validateOrdinaryAllocationMembers({ allocationRecord })
        : (() => { throw Object.assign(new Error('Private v2/v3 ordinary-member validator is unavailable'), {
          code: 'PREFERENCE_RESOLVER_REQUIRED'
        }); })()
      : validateSourceAllocationRecord({ allocationRecord });
    const row = inst.db.prepare('SELECT signed_enrollment_json FROM authority_enrollments WHERE terrarium_id=?')
      .get(bindingResult.terrariumId);
    if (row) {
      const scope = authScopes.get(enrollmentOrState);
      if (scope) scope.check();
      validateAuthCustody(inst, parseStrict(Buffer.from(row.signed_enrollment_json)).payload,
        { allowPending: Boolean(scope) });
    }
    if (inst.db.prepare('SELECT 1 FROM authority_meta WHERE key=?').get('observation-birth-inventory-v1')) {
      validateCompletedBornAllocations(inst);
    }
    return createAllocationBindingCap({
      format: 'bw-c20-source-allocation-binding', version: 1, authorityId: authority.authorityId,
      terrariumId: bindingResult.terrariumId, dbPath: bindingResult.dbPath,
      linkPath: bindingResult.linkPath, validatedAtMs: bindingResult.validatedAtMs
    }, { authorityId: inst.authorityId, allocationRecord, validatedAtMs: bindingResult.validatedAtMs });
  }

  function assertAuthenticatedAllocationFile({ authority, enrollmentOrState, filePath } = {}) {
    const inst = assertAuthorityInstance(authority);
    const allocationRecord = getPrivateAllocationRecord(enrollmentOrState, inst.authorityId);
    const preference = assertPreferenceAllocationFile({ authority, enrollmentOrState, allocationRecord, filePath });
    if (preference) return preference;
    const dynamic = readContinuityAllocation(inst, filePath);
    if (dynamic) return dynamic;
    const witness = readReservedWitnessAllocation(inst, filePath);
    if (witness) return witness;
    const born = readBornAllocation(inst, filePath);
    if (born) return born;
    if (allocationRecord.version === 2 || allocationRecord.version === 3) {
      if (typeof assertOrdinaryAllocationFile !== 'function') {
        throw Object.assign(new Error('Private v2/v3 ordinary-file validator is unavailable'), { code: 'PREFERENCE_RESOLVER_REQUIRED' });
      }
      return assertOrdinaryAllocationFile({ allocationRecord, filePath });
    }
    return assertAllocationFileRaw({ allocationRecord, filePath });
  }

  return Object.freeze({ validateSourceAllocations, assertAuthenticatedAllocationFile });
}

module.exports = { createAuthorityAllocationOps };
