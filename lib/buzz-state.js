'use strict';

const { timestamp, identifier } = require('./buzz-episodes');

const boolean = value => typeof value === 'boolean';
const text = value => typeof value === 'string' && value.length > 0;
const nullable = check => value => value === null || check(value);
const list = check => value => Array.isArray(value) && value.every(check);
const instant = nullable(timestamp);
const sequence = value => Number.isSafeInteger(value) && value >= 0;
const coverageValue = value => ['unknown', 'available', 'partial', 'unconfigured'].includes(value);
const frameStamp = value => typeof value === 'string' && /^\d{14}$/.test(value);
const hex64 = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const boundedList = (check, max) => value => Array.isArray(value) && value.length <= max && value.every(check);

// Check the complete versioned document before reading or replacing any shared decisions.
function fields(schema) {
  const entries = Object.entries(schema);
  return value => value !== null && typeof value === 'object' &&
    Object.keys(value).length === entries.length &&
    entries.every(([key, check]) => Object.hasOwn(value, key) && check(value[key]));
}

const scope = { terrarium: identifier, label: identifier };
const event = fields({ at: timestamp, text });
const probeBaseFields = { ...scope, identity: identifier, rule: identifier, sampledAt: instant, observedSince: instant, firstMissAt: instant };
const probeV2Fields = { ...probeBaseFields, lastSequence: sequence, rejectedThrough: sequence };
const probeV3 = fields({
  ...probeV2Fields,
  authorityIdentity: nullable(identifier),
  lastDeliveredSeq: nullable(sequence),
  lastDeliveredAt: instant,
  deliveryFirstLagAt: instant
});
const probeV2 = fields(probeV2Fields);
const legacyProbe = fields({ ...probeBaseFields, boundAt: timestamp });
const hub = fields({ identity: identifier, endpoint: nullable(identifier), rule: identifier,
  lastOkAt: instant, firstMissAt: instant });
const deliveryAffected = fields({ ...scope, identity: identifier, authorityIdentity: hex64 });
const delivery = fields({
  hubIdentity: identifier, rule: identifier, observedSince: instant, lastDeliveredAt: instant,
  affectedLineage: list(deliveryAffected)
});
const camera = fields({
  terrarium: identifier,
  prefix: nullable(identifier),
  identity: identifier,
  rule: identifier,
  scheduleKey: nullable(identifier),
  lastFrameStamp: nullable(frameStamp),
  lastFrameAt: instant,
  lastFrameMtimeAt: instant,
  quarantinedFrames: boundedList(hex64, 16),
  observedSince: instant,
  observedExpectedMs: sequence,
  firstMissAt: instant
});
const domains = fields({ sensors: coverageValue, historyDelivery: coverageValue, cameras: coverageValue });
const episodeFields = kindCheck => fields({
  id: identifier, rule: identifier, kind: kindCheck,
  source: text, affected: list(fields(scope)), openedAt: timestamp, recoveredAt: instant, retiredAt: instant,
  reviewedAt: instant, reviewedBy: nullable(identifier), revision: value => Number.isSafeInteger(value) && value > 0,
  historyOnly: boolean, alertEligible: boolean, events: list(event), ruleActions: list(event)
});
const episodeV2 = episodeFields(value => ['hub', 'probe'].includes(value));
const episodeV3 = episodeFields(value => ['hub', 'probe', 'history_delivery', 'camera'].includes(value));
const mute = fields({ rule: identifier, source: text, at: timestamp, actor: identifier });
const commonStateFields = {
  monitoring: boolean, everStarted: boolean, epoch: nullable(identifier),
  coverage: coverageValue, checkedAt: instant, hub: nullable(hub), mutes: list(mute)
};
const validState = fields({
  ...commonStateFields, version: value => value === 3, domains,
  delivery: nullable(delivery), probes: list(probeV3), cameras: list(camera), episodes: list(episodeV3)
});
const validV2 = fields({
  ...commonStateFields, version: value => value === 2, probes: list(probeV2), episodes: list(episodeV2)
});
const validV1 = fields({
  ...commonStateFields, version: value => value === 1, probes: list(legacyProbe), episodes: list(episodeV2)
});

function upgradeProbe(row, resetCapture) {
  return {
    terrarium: row.terrarium,
    label: row.label,
    identity: row.identity,
    rule: row.rule,
    lastSequence: resetCapture ? 0 : row.lastSequence,
    rejectedThrough: resetCapture ? 0 : row.rejectedThrough,
    sampledAt: resetCapture ? null : row.sampledAt,
    observedSince: resetCapture ? null : row.observedSince,
    firstMissAt: resetCapture ? null : row.firstMissAt,
    authorityIdentity: null,
    lastDeliveredSeq: null,
    lastDeliveredAt: null,
    deliveryFirstLagAt: null
  };
}

function readState(content) {
  const state = JSON.parse(content);
  if (validState(state)) return { state, legacy: false, upgraded: false };
  const isV2 = validV2(state);
  const isV1 = !isV2 && validV1(state);
  if (!isV2 && !isV1) throw new Error('Invalid incident state');
  state.version = 3;
  state.domains = { sensors: state.coverage, historyDelivery: 'unknown', cameras: 'unknown' };
  state.delivery = null;
  state.cameras = [];
  state.probes = state.probes.map(row => upgradeProbe(row, isV1));
  return { state, legacy: isV1, upgraded: true };
}

function emptyState() {
  return {
    version: 3,
    monitoring: false,
    everStarted: false,
    epoch: null,
    coverage: 'unknown',
    domains: { sensors: 'unknown', historyDelivery: 'unknown', cameras: 'unknown' },
    checkedAt: null,
    hub: null,
    delivery: null,
    probes: [],
    cameras: [],
    episodes: [],
    mutes: []
  };
}

module.exports = { readState, emptyState };
