'use strict';

const crypto = require('node:crypto');
const { createStateFile } = require('./keeper-ai/state-file');
const { readState, emptyState } = require('./buzz-state');
const { observe, interrupt } = require('./buzz-evaluator');
const { buzzError, timestamp, identifier, trimHistory, review, mute, unmute, snapshot } = require('./buzz-episodes');

function applyDecision(state, value) {
  if (state.monitoring === value) return;
  interrupt(state);
  state.epoch = crypto.randomUUID();
  state.monitoring = value;
  if (value) state.everStarted = true;
}

function createBuzzStore({ fs, path, notesDir, now = Date.now }) {
  const local = { fs, path, notesDir, crypto };
  const file = createStateFile({ ...local, filename: 'buzz-incidents.json', limit: 64 * 1024 * 1024 });
  const control = createStateFile({ ...local, filename: 'buzz-monitoring.json', limit: 16 });
  let storageGap = false, established = false;
  let confirmedDecision = null;

  function storage(operation) {
    try { return operation(); } catch {
      storageGap = true;
      throw buzzError('BUZZ_UNAVAILABLE');
    }
  }

  function writeDecision(value) {
    // A rename can publish the new bytes before directory fsync fails.
    confirmedDecision = null;
    control.write(value);
    confirmedDecision = value;
  }

  function load(decision) {
    let saved = control.read();
    if (![null, 'true', 'false'].includes(saved)) throw new Error('Invalid monitoring decision');
    // Publish a pause before reading history. A restored older ledger must still respect it.
    if (decision === false && saved === 'true') {
      writeDecision('false');
      saved = 'false';
    }
    const content = file.read();
    if (content === null) {
      if (established || saved !== null) throw new Error('Incident history unavailable');
      return { state: emptyState(), saved, legacy: false, upgraded: false };
    }
    established = true;
    const { state, legacy, upgraded } = readState(content);
    if (saved === null || saved !== confirmedDecision) {
      // Only a v1 legacy ledger predates the control file. An established v2/v3 ledger without
      // its control (including an interrupted first start) requires an explicit resume.
      saved ??= String(legacy && decision !== false && state.monitoring);
      // Confirm the visible decision on first use and after an uncertain write.
      writeDecision(saved);
    }
    return { state, saved, legacy, upgraded };
  }

  // Each read/modify/replace finishes synchronously on Gaia's single installation server.
  // A failed write never becomes the next reader's in-memory truth.
  function access(change, decision) {
    const { state, saved, legacy, upgraded } = storage(() => load(decision));
    const paused = saved === 'false' && state.monitoring;
    if (!change && decision === undefined && !storageGap && !upgraded && !paused) return state;
    const before = JSON.stringify(state);
    if (paused) applyDecision(state, false);
    if (decision !== undefined) applyDecision(state, decision);
    if ((storageGap || legacy || upgraded) && state.monitoring) interrupt(state);
    if (change) {
      change(state);
      trimHistory(state);
    }
    const after = JSON.stringify(state);
    if (upgraded || after !== before) {
      storage(() => file.write(after));
      established = true;
    }
    // A start is authoritative only after the incident ledger has been safely written.
    if (decision !== undefined && established && saved !== String(decision)) storage(() => writeDecision(String(decision)));
    storageGap = false;
    return state;
  }

  function setMonitoring(value) {
    if (typeof value !== 'boolean') throw buzzError('BUZZ_INVALID');
    return snapshot(access(null, value));
  }

  function confirmPaused() {
    return storage(() => {
      if (control.read() !== 'false') return false;
      // A prior write can have failed after rename but before directory fsync.
      // Confirm the independent decision durably before acknowledging an unavailable history.
      writeDecision('false');
      return true;
    });
  }

  function act(action, input, actor) {
    if (!identifier(actor)) throw buzzError('BUZZ_INVALID');
    const at = now();
    if (!timestamp(at)) throw buzzError('BUZZ_UNAVAILABLE');
    return snapshot(access(state => {
      if (state.checkedAt !== null && at < state.checkedAt) throw buzzError('BUZZ_UNAVAILABLE');
      action(state, input, actor, at);
    }));
  }

  return {
    snapshot: () => snapshot(access()),
    setMonitoring, confirmPaused,
    interrupt: () => snapshot(access(interrupt)),
    observe: (observation, onOutcome) => {
      let outcome = 'ignored';
      let diagnostics = null;
      const result = snapshot(access(state => {
        outcome = observe(state, observation, now(), value => { diagnostics = value; });
      }));
      onOutcome?.(outcome, diagnostics);
      return result;
    },
    hubFor(endpoint) {
      const { hub } = access();
      return identifier(endpoint) && hub?.endpoint === endpoint ? hub.identity : null;
    },
    review: (input, actor) => act(review, input, actor),
    mute: (input, actor) => act(mute, input, actor),
    unmute: (input, actor) => act(unmute, input, actor)
  };
}

module.exports = { createBuzzStore };
