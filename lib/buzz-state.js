'use strict';

const { timestamp, identifier } = require('./buzz-episodes');

const boolean = value => typeof value === 'boolean';
const text = value => typeof value === 'string' && value.length > 0;
const nullable = check => value => value === null || check(value);
const list = check => value => Array.isArray(value) && value.every(check);
const instant = nullable(timestamp);

// Check the complete versioned document before reading or replacing any shared decisions.
function fields(schema) {
  const entries = Object.entries(schema);
  return value => value !== null && typeof value === 'object' &&
    Object.keys(value).length === entries.length &&
    entries.every(([key, check]) => Object.hasOwn(value, key) && check(value[key]));
}

const scope = { terrarium: identifier, label: identifier };
const event = fields({ at: timestamp, text });
const probeFields = { ...scope, identity: identifier, rule: identifier, sampledAt: instant, observedSince: instant, firstMissAt: instant };
const sequence = value => Number.isSafeInteger(value) && value >= 0;
const probe = fields({ ...probeFields, lastSequence: sequence, rejectedThrough: sequence });
const legacyProbe = fields({ ...probeFields, boundAt: timestamp });
const hub = fields({ identity: identifier, endpoint: nullable(identifier), rule: identifier,
  lastOkAt: instant, firstMissAt: instant });
const episode = fields({ id: identifier, rule: identifier, kind: value => ['hub', 'probe'].includes(value),
  source: text, affected: list(fields(scope)), openedAt: timestamp, recoveredAt: instant, retiredAt: instant,
  reviewedAt: instant, reviewedBy: nullable(identifier), revision: value => Number.isSafeInteger(value) && value > 0,
  historyOnly: boolean, alertEligible: boolean, events: list(event), ruleActions: list(event) });
const mute = fields({ rule: identifier, source: text, at: timestamp, actor: identifier });
const stateFields = { monitoring: boolean, everStarted: boolean,
  epoch: nullable(identifier), coverage: value => ['unknown', 'available', 'partial', 'unconfigured'].includes(value),
  checkedAt: instant, hub: nullable(hub), episodes: list(episode), mutes: list(mute) };
const validState = fields({ ...stateFields, version: value => value === 2, probes: list(probe) });
const validLegacy = fields({ ...stateFields, version: value => value === 1, probes: list(legacyProbe) });

function readState(content) {
  const state = JSON.parse(content);
  if (validState(state)) return { state, legacy: false };
  if (!validLegacy(state)) throw new Error('Invalid incident state');
  state.version = 2;
  state.probes = state.probes.map(({ terrarium, label, rule, identity }) => ({ terrarium, label, rule, identity,
    lastSequence: 0, rejectedThrough: 0, observedSince: null, firstMissAt: null, sampledAt: null }));
  return { state, legacy: true };
}

function emptyState() {
  return { version: 2, monitoring: false, everStarted: false, epoch: null, coverage: 'unknown',
    checkedAt: null, hub: null, probes: [], episodes: [], mutes: [] };
}

module.exports = { readState, emptyState };
