'use strict';

function createReservationOperationRegistry() {
  const active = new WeakMap();
  async function execute(context, callback) {
    const token = Object.freeze({ kind: 'native-reservation-operation' });
    active.set(token, Object.freeze({ ...context }));
    try { return await callback(token); }
    finally { active.delete(token); }
  }
  function lookup(token) {
    const record = token && active.get(token);
    if (!record) throw new Error('Reservation operation lacks genuine native-lock provenance');
    return record;
  }
  return Object.freeze({ execute, lookup });
}

module.exports = { createReservationOperationRegistry };
