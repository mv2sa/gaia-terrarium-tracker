'use strict';

function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

// Each caller gets a separate registry. Only the authority module's private
// instance can mint capabilities that its public operations recognize.
function createAuthorityCapabilityRegistry() {
  const authorities = new WeakMap();
  const enrollments = new WeakMap();
  const states = new WeakMap();
  const sessions = new WeakMap();
  const allocations = new WeakMap();
  const operations = new WeakMap();
  const tickets = new WeakMap();

  function issue(map, publicFields, privateData, mutable = false) {
    if (!publicFields || typeof publicFields !== 'object' ||
        !privateData || typeof privateData !== 'object') throw new TypeError('Capability fields and private data are required');
    const cap = deepFreeze({ ...publicFields });
    map.set(cap, mutable ? privateData : deepFreeze({ ...privateData }));
    return cap;
  }

  function lookup(map, cap, code) {
    const record = cap && typeof cap === 'object' ? map.get(cap) : null;
    if (!record) {
      const error = new Error('Capability was not issued by this authority registry');
      error.code = code;
      throw error;
    }
    return record;
  }

  function assertAuthorityInstance(cap) {
    const record = lookup(authorities, cap, 'FORGED_AUTHORITY_CAPABILITY');
    if (record.isClosed) {
      const error = new Error('Authority instance is closed');
      error.code = 'AUTHORITY_CLOSED';
      throw error;
    }
    return record;
  }

  function getAuthorityInstanceIfOpen(cap) {
    const record = cap && typeof cap === 'object' ? authorities.get(cap) : null;
    return record && !record.isClosed ? record : null;
  }

  function getPrivateAllocationRecord(cap, expectedAuthorityId) {
    const record = cap && typeof cap === 'object' ?
      enrollments.get(cap) || states.get(cap) || allocations.get(cap) : null;
    if (!record) {
      const error = new Error('Allocation capability was not issued by this authority registry');
      error.code = 'FORGED_CAPABILITY';
      throw error;
    }
    const owner = record.authorityId || record.payload?.authorityId;
    if (expectedAuthorityId && owner !== expectedAuthorityId) {
      const error = new Error('Allocation capability belongs to another authority');
      error.code = 'AUTHORITY_MISMATCH';
      throw error;
    }
    return record.allocationRecord;
  }

  return Object.freeze({
    createAuthorityInstance: (fields, record) => issue(authorities, fields, record, true),
    assertAuthorityInstance,
    getAuthorityInstanceIfOpen,
    createEnrollmentCap: (fields, record) => issue(enrollments, fields, record),
    assertEnrollmentCap: cap => lookup(enrollments, cap, 'FORGED_ENROLLMENT_CAPABILITY'),
    createAuthenticatedStateCap: (fields, record) => issue(states, fields, record),
    assertAuthenticatedStateCap: cap => lookup(states, cap, 'FORGED_STATE_CAPABILITY'),
    createSessionCap: (fields, record) => issue(sessions, fields, record),
    assertSessionCap: cap => lookup(sessions, cap, 'FORGED_SESSION_CAPABILITY'),
    createAllocationBindingCap: (fields, record) => issue(allocations, fields, record),
    assertAllocationBindingCap: cap => lookup(allocations, cap, 'FORGED_ALLOCATION_CAPABILITY'),
    createObservationOperationCap: (fields, record) => issue(operations, fields, record, true),
    assertObservationOperationCap: cap => lookup(operations, cap, 'FORGED_OBSERVATION_OPERATION_CAPABILITY'),
    createReservationTicketCap: (fields, record) => issue(tickets, fields, record),
    assertReservationTicketCap: cap => lookup(tickets, cap, 'FORGED_RESERVATION_TICKET'),
    getReservationTicketRecord: cap => tickets.get(cap),
    getPrivateAllocationRecord
  });
}

module.exports = { deepFreeze, createAuthorityCapabilityRegistry };
