'use strict';

const fs = require('fs');
const crypto = require('crypto');

const ID = /^[a-f0-9]{32}$/;
const PHASES = new Set(['submitting', 'queued', 'running', 'completed', 'failed', 'cancelled', 'expired', 'refused']);
const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'expired', 'refused']);
const WAIT = 2 * 60 * 60 * 1000;
const RETAIN = 7 * 24 * 60 * 60 * 1000;
const LIMIT = 512;
const fail = code => { const error = new Error(`AE-02 admission refused: ${code}.`); error.code = code; throw error; };

function now() {
  return { boot: fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(),
    monotonic: Math.floor(Number(process.hrtime.bigint() / 1000000n)), wall: Date.now() };
}

function sample(clock) {
  let value;
  try { value = clock(); } catch (_) { fail('CLOCK_UNAVAILABLE'); }
  if (!value || typeof value.boot !== 'string' || !/^[a-zA-Z0-9-]{1,80}$/.test(value.boot) ||
      !Number.isSafeInteger(value.monotonic) || value.monotonic < 0 ||
      !Number.isSafeInteger(value.wall) || value.wall < 0) fail('CLOCK_UNAVAILABLE');
  return value;
}

function validate(state, time) {
  if (!state || Object.keys(state).sort().join(',') !== 'boot,monotonic,next,requests,scope,version,wall' ||
      state.version !== 1 || typeof state.boot !== 'string' || !Array.isArray(state.requests) ||
      !state.scope || Object.keys(state.scope).sort().join(',') !== 'device,inode' ||
      !Number.isSafeInteger(state.scope.device) || state.scope.device < 0 ||
      !Number.isSafeInteger(state.scope.inode) || state.scope.inode < 1 ||
      state.requests.length > LIMIT || !Number.isSafeInteger(state.next) || state.next < 1 ||
      !Number.isSafeInteger(state.monotonic) || !Number.isSafeInteger(state.wall)) fail('STATE_INVALID');
  if (state.boot !== time.boot || time.monotonic < state.monotonic ||
      Math.abs((time.wall - state.wall) - (time.monotonic - state.monotonic)) > 5000) fail('CLOCK_CHANGED');
  let last = 0, running = 0;
  const ids = new Set();
  for (const r of state.requests) {
    if (!r || Object.keys(r).sort().join(',') !== 'deadlineAt,deadlineMono,dequeue,id,phase,reason,sequence,terminalAt' ||
        typeof r.id !== 'string' || !ID.test(r.id) || ids.has(r.id) || !Number.isSafeInteger(r.sequence) || r.sequence <= last ||
        r.sequence >= state.next || !PHASES.has(r.phase) || !Number.isSafeInteger(r.deadlineAt) ||
        !Number.isSafeInteger(r.deadlineMono) || ![null, 'pending', 'confirmed'].includes(r.dequeue) ||
        ![null, 'deadline', 'fifo'].includes(r.reason) ||
        !(r.terminalAt === null || Number.isSafeInteger(r.terminalAt)) ||
        TERMINAL.has(r.phase) !== (r.terminalAt !== null) ||
        (r.phase === 'cancelled' ? r.dequeue === null : r.dequeue !== null) ||
        (r.phase === 'expired' ? r.reason !== 'deadline' : r.phase === 'refused' ? r.reason !== 'fifo' : r.reason !== null)) fail('STATE_INVALID');
    ids.add(r.id); last = r.sequence;
    if (r.phase === 'running') running++;
  }
  if (running > 1) fail('STATE_INVALID');
}

function projection(state, id) {
  const pending = state.requests.filter(r => !TERMINAL.has(r.phase));
  return { version: 1, capacity: 1, requests: state.requests.filter(r => !id || r.id === id).map(r => ({
    id: r.id, sequence: r.sequence, phase: r.phase,
    position: pending.includes(r) ? pending.indexOf(r) + 1 : null,
    deadlineAt: r.deadlineAt, reason: r.reason, dequeue: r.dequeue
  })) };
}

function terminal(r, phase, time, reason = null) {
  r.phase = phase; r.terminalAt = time.wall; r.reason = reason;
}

module.exports = { ID, TERMINAL, WAIT, RETAIN, LIMIT, fail, now, sample, validate, projection, terminal,
  newClaim: () => Object.freeze({ key: crypto.randomBytes(32).toString('hex') }) };
