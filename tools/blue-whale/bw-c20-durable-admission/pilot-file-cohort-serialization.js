'use strict';

// Cohort-wide FIFO serialization. A reservation is enqueued SYNCHRONOUSLY by
// runWriter/runRead before the returned promise can be awaited, so a queued reader
// excludes every later observation/profile/care writer while it waits for real
// filesystem locks. Work is exclusive (not reader-shared) because every consumer
// reads and seals one source cursor. Tickets are closure-local WeakMap identities;
// only a successful callback receives its ephemeral ticket, and quiescence includes
// queued reservations as well as the active operation.

function createCohortSerialization({ cohort, assertOpen, assertWriterReady, assertReservedReady = () => {}, freshGenesis = false } = {}) {
  if (!cohort || typeof cohort !== 'object' || typeof assertOpen !== 'function' ||
      typeof assertWriterReady !== 'function' || typeof assertReservedReady !== 'function') {
    throw new TypeError('Cohort serialization requires readiness assertions');
  }
  const queue = [];
  const tickets = new WeakMap();
  let active = null;
  let draining = false;
  let sequence = 0;

  function makeTicket(kind) {
    const ticket = Object.freeze({ kind, sequence: ++sequence });
    tickets.set(ticket, { active: true, kind, cohort, baselinePin: null, observationPins: [] });
    return ticket;
  }

  function finish(ticket) {
    const record = tickets.get(ticket);
    if (record) record.active = false;
    active = null;
    drain();
  }

  function drain() {
    if (draining || active || !queue.length) return;
    draining = true;
    const request = queue.shift();
    const ticket = makeTicket(request.kind);
    active = ticket;
    // Start in a microtask after setting `active`: any later synchronous call
    // reserves behind this ticket rather than racing its readiness check.
    Promise.resolve().then(async () => {
      try {
        assertOpen();
        if (request.kind === 'writer') assertWriterReady();
        else if (request.kind === 'reserved') assertReservedReady();
        const value = await request.operation(ticket);
        request.resolve(value);
      } catch (error) {
        request.reject(error);
      } finally {
        finish(ticket);
        draining = false;
        drain();
      }
    });
  }

  function reserve(kind, operation) {
    if (typeof operation !== 'function') throw new TypeError('Cohort operation is required');
    // This synchronous push is the FIFO reservation point, before the caller's
    // first await or filesystem acquisition.
    const promise = new Promise((resolve, reject) => {
      queue.push({ kind, operation, resolve, reject });
    });
    drain();
    return promise;
  }

  function assertTicket(ticket, kind = null) {
    const record = ticket && typeof ticket === 'object' ? tickets.get(ticket) : null;
    if (!record || !record.active || record.cohort !== cohort || ticket !== active || (kind && record.kind !== kind)) {
      const error = new Error('Care source read admission is absent, stale or foreign');
      error.code = 'CARE_READ_ADMISSION_REFUSED';
      error.reason = 'INVALID_OR_INACTIVE_READ_TICKET';
      throw error;
    }
    return true;
  }

  function assertReadReady() {
    assertOpen();
    assertWriterReady();
    return true;
  }

  function isActiveReadTicket(ticket) {
    try { assertTicket(ticket, 'read'); return true; }
    catch (_) { return false; }
  }

  function pinBaseline(ticket, pin) {
    assertTicket(ticket, 'read');
    if (!pin || typeof pin !== 'object') throw new TypeError('Private baseline pin required');
    tickets.get(ticket).baselinePin = Object.freeze({ ...pin });
  }

  function pinObservation(ticket, pin) {
    assertTicket(ticket, 'read');
    if (!pin || typeof pin !== 'object') throw new TypeError('Private observation pin required');
    tickets.get(ticket).observationPins.push(Object.freeze({ ...pin }));
  }

  function assertReadAdmission(ticket, { requireBaseline = true } = {}) {
    assertTicket(ticket, 'read');
    const record = tickets.get(ticket);
    if (requireBaseline && !record.baselinePin) {
      const error = new Error('Care source read admission has no real baseline-lock pin');
      error.code = 'CARE_READ_ADMISSION_REFUSED';
      error.reason = 'BASELINE_PIN_MISSING';
      throw error;
    }
    return true;
  }

  return Object.freeze({
    runWriter: operation => reserve('writer', operation),
    runReserved: operation => reserve('reserved', operation),
    runRecovery: operation => reserve('recovery', operation),
    runRead: operation => reserve('read', operation),
    assertReadReady,
    freshGenesis: Boolean(freshGenesis),
    assertTicket,
    isActiveReadTicket,
    pinBaseline,
    pinObservation,
    assertReadAdmission,
    isQuiescent: () => !active && queue.length === 0,
    isActive: () => Boolean(active),
    queuedCount: () => queue.length
  });
}

module.exports = { createCohortSerialization };
