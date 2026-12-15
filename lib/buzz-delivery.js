'use strict';

const { createHash, randomUUID } = require('node:crypto');
const {
  timestamp, identifier, affectedSource, activeFor, openEpisode, finishEpisode
} = require('./buzz-episodes');

const DELIVERY_STALL_MS = 30 * 60 * 1000;
const DELIVERY_FUTURE_SKEW_MS = 5 * 60 * 1000;
const BOUNDED_TAIL_LIMIT = 8;
const HEX64 = /^[a-f0-9]{64}$/;
const MACHINE_ID = /^[A-Za-z0-9_-]{1,64}$/;

function scopeKey(row) {
  return JSON.stringify([row.terrarium, row.label]);
}

function lineageKey(row) {
  return JSON.stringify([row.terrarium, row.label, row.identity, row.authorityIdentity || null]);
}

function lineageEntry(probe) {
  return {
    terrarium: probe.terrarium,
    label: probe.label,
    identity: probe.identity,
    authorityIdentity: probe.authorityIdentity
  };
}

function parseReceived(value) {
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isSafeInteger(ms) && ms >= 0 ? ms : null;
}

function readBuzzDeliveryWatermarks({ config, open, nodeId, expectedSequences = null }) {
  if (!config?.enabled) return { status: 'unconfigured', assignments: [] };
  if (typeof nodeId !== 'string' || !MACHINE_ID.test(nodeId) || typeof open !== 'function') {
    return { status: 'unavailable', assignments: [] };
  }
  const database = open();
  if (!database) return { status: 'unconfigured', assignments: [] };
  if (database.prepare('SELECT 1 FROM sensor_writer_coordinator WHERE singleton=1').get()) {
    return { status: 'maintenance', assignments: [] };
  }
  const assignments = database.prepare("SELECT p.producer_id,p.terrarium_id,p.label,g.generation_id,g.fence FROM sensor_producers p JOIN sensor_generations g ON g.producer_id=p.producer_id AND g.state='active' AND g.purpose='capture' WHERE p.node_id=? ORDER BY p.terrarium_id,p.label").all(nodeId);
  // Every query below uses PRIMARY KEY(producer_id, generation_id, sequence) with exact point lookup
  // or a strictly bounded LIMIT 8 tail read, keeping worst-case work O(log N) regardless of trailing
  // non-reading events.
  const latestStmt = database.prepare('SELECT /* physical-authority: buzz delivery watermark */ e.sequence,e.event_type,e.received_at_utc,COALESCE(g.range_end,e.sequence) AS range_end FROM sensor_events e LEFT JOIN sensor_gap_markers g USING(producer_id,generation_id,sequence) WHERE e.producer_id=? AND e.generation_id=? ORDER BY e.sequence DESC LIMIT 1');
  const exactReadingStmt = database.prepare("SELECT /* physical-authority: buzz delivery exact reading check */ sequence,received_at_utc FROM sensor_events WHERE producer_id=? AND generation_id=? AND sequence=? AND event_type='reading'");
  const tailStmt = database.prepare(`SELECT /* physical-authority: buzz delivery bounded tail */ sequence,event_type,received_at_utc FROM sensor_events WHERE producer_id=? AND generation_id=? ORDER BY sequence DESC LIMIT ${BOUNDED_TAIL_LIMIT}`);
  return {
    status: 'ok',
    assignments: assignments.map(assignment => {
      const latest = latestStmt.get(assignment.producer_id, assignment.generation_id);
      let readingRow = latest?.event_type === 'reading' ? latest : null;
      if (!readingRow && latest) {
        const tail = tailStmt.all(assignment.producer_id, assignment.generation_id);
        readingRow = tail.find(row => row.event_type === 'reading') || null;
        const expectedSeq = expectedSequences?.get?.(JSON.stringify([assignment.terrarium_id, assignment.label]));
        if (Number.isSafeInteger(expectedSeq) && expectedSeq > 0 && (!readingRow || expectedSeq > readingRow.sequence)) {
          const exact = exactReadingStmt.get(assignment.producer_id, assignment.generation_id, expectedSeq);
          if (exact) readingRow = exact;
        }
      }
      return {
        terrarium: assignment.terrarium_id,
        label: assignment.label,
        authorityIdentity: createHash('sha256').update(JSON.stringify([assignment.producer_id, assignment.generation_id, assignment.fence])).digest('hex'),
        deliveredThrough: latest ? latest.range_end : 0,
        latestReceivedAt: latest ? parseReceived(latest.received_at_utc) : null,
        latestReadingSequence: readingRow ? readingRow.sequence : 0,
        latestReadingReceivedAt: readingRow ? parseReceived(readingRow.received_at_utc) : null
      };
    })
  };
}

function resetDelivery(state) {
  if (state.delivery) state.delivery.observedSince = null;
  for (const probe of state.probes) probe.deliveryFirstLagAt = null;
}

function retireDelivery(state, at, text) {
  if (state.delivery) {
    finishEpisode(state, state.delivery.rule, at, false, text);
  }
  state.delivery = null;
  for (const probe of state.probes) {
    probe.lastDeliveredSeq = null;
    probe.lastDeliveredAt = null;
    probe.deliveryFirstLagAt = null;
  }
}

function validOptionalReceived(value, at) {
  return value === null || (timestamp(value) && value <= at + DELIVERY_FUTURE_SKEW_MS);
}

function readServerAssignments(rows, at) {
  if (!Array.isArray(rows)) return null;
  const entries = new Map();
  for (const row of rows) {
    if (!row || typeof row !== 'object' || !identifier(row.terrarium) || !identifier(row.label) ||
        typeof row.authorityIdentity !== 'string' || !HEX64.test(row.authorityIdentity) ||
        !Number.isSafeInteger(row.deliveredThrough) || row.deliveredThrough < 0 ||
        !Number.isSafeInteger(row.latestReadingSequence) || row.latestReadingSequence < 0 ||
        row.latestReadingSequence > row.deliveredThrough ||
        !validOptionalReceived(row.latestReceivedAt, at) ||
        !validOptionalReceived(row.latestReadingReceivedAt, at)) {
      return null;
    }
    const key = scopeKey(row);
    if (entries.has(key)) return null;
    entries.set(key, {
      authorityIdentity: row.authorityIdentity,
      deliveredThrough: row.deliveredThrough,
      latestReceivedAt: row.latestReceivedAt,
      latestReadingSequence: row.latestReadingSequence,
      latestReadingReceivedAt: row.latestReadingReceivedAt
    });
  }
  return entries;
}

function recordDeliveredTime(state, probe, deliveredReadingAt) {
  if (deliveredReadingAt === null) return;
  if (probe.lastDeliveredAt === null || deliveredReadingAt > probe.lastDeliveredAt) {
    probe.lastDeliveredAt = deliveredReadingAt;
  }
  if (state.delivery.lastDeliveredAt === null || deliveredReadingAt > state.delivery.lastDeliveredAt) {
    state.delivery.lastDeliveredAt = deliveredReadingAt;
  }
}

function evaluateProbeDelivery(state, probe, serverMap, activeEpisode, affectedLineageSet, { at, overdueMs }) {
  const key = scopeKey(probe);
  const probeOut = Boolean(activeFor(state, probe.rule));
  const locallyFresh = probe.sampledAt !== null && probe.lastSequence > 0 &&
    probe.observedSince !== null && at - probe.sampledAt <= overdueMs && !probeOut;
  const affectedWithBacklog = Boolean(
    activeEpisode && typeof probe.authorityIdentity === 'string' &&
    affectedLineageSet.has(lineageKey(probe)) && probe.lastSequence > 0
  );
  if (!locallyFresh && !affectedWithBacklog) {
    probe.deliveryFirstLagAt = null;
    return {
      matched: false, assessed: probeOut, lineageUnverified: false,
      lagging: false, stalled: false, readingCaughtUp: false, freshPostOpen: false
    };
  }
  const serverRow = serverMap.get(key);
  if (typeof probe.authorityIdentity !== 'string' || !HEX64.test(probe.authorityIdentity) ||
      !serverRow || serverRow.authorityIdentity !== probe.authorityIdentity) {
    probe.deliveryFirstLagAt = null;
    return {
      matched: false, assessed: false, lineageUnverified: true,
      lagging: false, stalled: false, readingCaughtUp: false, freshPostOpen: false
    };
  }
  const deliveredReadingAt = serverRow.latestReadingReceivedAt;
  recordDeliveredTime(state, probe, deliveredReadingAt);
  const readingCaughtUp = serverRow.latestReadingSequence >= probe.lastSequence;
  if (serverRow.deliveredThrough >= probe.lastSequence) {
    probe.lastDeliveredSeq = serverRow.deliveredThrough;
    probe.deliveryFirstLagAt = null;
    const freshPostOpen = Boolean(activeEpisode && readingCaughtUp &&
      deliveredReadingAt !== null && deliveredReadingAt > activeEpisode.openedAt);
    return {
      matched: true, assessed: locallyFresh || probeOut, lineageUnverified: false,
      lagging: false, stalled: false, readingCaughtUp, freshPostOpen
    };
  }
  if (!locallyFresh) {
    // An already-affected probe that later stopped sampling still blocks recovery until its
    // backlog is delivered, but never opens or extends a new local-sampling stall timer.
    probe.lastDeliveredSeq = serverRow.deliveredThrough;
    probe.deliveryFirstLagAt = null;
    return {
      matched: true, assessed: probeOut, lineageUnverified: false,
      lagging: true, stalled: false, readingCaughtUp: false, freshPostOpen: false
    };
  }
  const baselineOrProgress = state.delivery.observedSince === null ||
    probe.lastDeliveredSeq === null || serverRow.deliveredThrough > probe.lastDeliveredSeq;
  probe.lastDeliveredSeq = serverRow.deliveredThrough;
  if (baselineOrProgress) {
    probe.deliveryFirstLagAt = null;
    return {
      matched: true, assessed: true, lineageUnverified: false,
      lagging: true, stalled: false, readingCaughtUp: false, freshPostOpen: false
    };
  }
  if (probe.deliveryFirstLagAt === null) probe.deliveryFirstLagAt = at;
  return {
    matched: true, assessed: true, lineageUnverified: false, lagging: true,
    stalled: at - probe.deliveryFirstLagAt > DELIVERY_STALL_MS, readingCaughtUp: false, freshPostOpen: false
  };
}

function openDeliveryEpisode(state, stalledProbes, at) {
  const earliestLag = Math.min(...stalledProbes.map(probe => probe.deliveryFirstLagAt));
  const deliveredTimes = stalledProbes.map(probe => probe.lastDeliveredAt).filter(timestamp);
  const lastDelivered = deliveredTimes.length ? Math.max(...deliveredTimes) : state.delivery.lastDeliveredAt;
  state.delivery.affectedLineage = stalledProbes.map(lineageEntry);
  openEpisode(state, {
    kind: 'history_delivery',
    rule: state.delivery.rule,
    source: 'Sensor hub',
    affected: stalledProbes.map(affectedSource)
  }, at, [
    {
      at: lastDelivered ?? state.delivery.observedSince ?? earliestLag,
      text: lastDelivered !== null
        ? 'Last sensor reading delivered to server history.'
        : 'Observed server history behind local hub sampling.'
    },
    { at: earliestLag, text: 'First check showing fresh hub readings not delivered to server history.' },
    { at, text: 'Expected server sensor-history delivery remained stalled for more than 30 minutes. Delivery incident opened.' }
  ]);
}

function expandActiveDelivery(state, activeEpisode, stalledProbes, at) {
  const existingLineage = new Set(state.delivery.affectedLineage.map(lineageKey));
  const added = stalledProbes.filter(probe => !existingLineage.has(lineageKey(probe)));
  if (!added.length) return;
  const existingScopes = new Set(activeEpisode.affected.map(scopeKey));
  for (const probe of added) {
    state.delivery.affectedLineage.push(lineageEntry(probe));
    if (!existingScopes.has(scopeKey(probe))) {
      activeEpisode.affected.push(affectedSource(probe));
      existingScopes.add(scopeKey(probe));
    }
  }
  const labels = added.map(probe => `${probe.terrarium} / ${probe.label}`).join(', ');
  activeEpisode.reviewedAt = null;
  activeEpisode.reviewedBy = null;
  activeEpisode.alertEligible = !state.mutes.some(mute => mute.rule === activeEpisode.rule);
  activeEpisode.revision += 1;
  activeEpisode.events.push({
    at,
    text: `Additional probe readings remained undelivered to server history for more than 30 minutes: ${labels}.`
  });
}

function remainingAffectedLineages(state) {
  const presentLineages = new Set(
    state.probes.filter(probe => typeof probe.authorityIdentity === 'string').map(lineageKey)
  );
  return state.delivery.affectedLineage.filter(item => presentLineages.has(lineageKey(item)));
}

function retireEndedDelivery(state, at) {
  if (!state.delivery.affectedLineage.length) return false;
  if (remainingAffectedLineages(state).length > 0) return false;
  finishEpisode(state, state.delivery.rule, at, false, 'Affected assignments ended. Monitoring stopped for this source.');
  state.delivery.affectedLineage = [];
  return true;
}

function settleActiveDelivery(state, outcomesByLineage, { at, matchedCount, laggingCount, lineageUnverified }) {
  if (matchedCount === 0 || laggingCount > 0 || lineageUnverified) return;
  const remaining = remainingAffectedLineages(state);
  const targets = remaining.length > 0 ? remaining.map(lineageKey) : [...outcomesByLineage.keys()];
  const allCaughtUp = targets.every(key => {
    const outcome = outcomesByLineage.get(key);
    return Boolean(outcome && outcome.matched && !outcome.lagging && outcome.readingCaughtUp);
  });
  const anyFreshPostOpen = targets.some(key => outcomesByLineage.get(key)?.freshPostOpen === true);
  if (allCaughtUp && anyFreshPostOpen) {
    finishEpisode(state, state.delivery.rule, at, true, 'Fresh hub readings were delivered to server history, confirming recovery.');
    state.delivery.affectedLineage = [];
  }
}

function evaluateHistoryDelivery(state, observation, { at, overdueMs }) {
  if (!observation || observation.delivery === undefined) {
    if (observation?.status === 'timeout' && state.delivery) {
      resetDelivery(state);
      return { coverage: 'partial', reason: null };
    }
    if (observation?.status !== 'ok' && observation?.status !== 'unconfigured') resetDelivery(state);
    return { coverage: 'unconfigured', reason: null };
  }
  const delivery = observation.delivery;
  if (observation.status === 'unconfigured' || delivery?.status === 'unconfigured' || observation.senderEnabled === false) {
    const reasonText = observation.senderEnabled === false
      ? 'Server sensor-history delivery is disabled on the hub. Monitoring stopped for this source.'
      : 'Server sensor-history delivery is not configured. Monitoring stopped for this source.';
    retireDelivery(state, at, reasonText);
    return { coverage: 'unconfigured', reason: null };
  }
  if (observation.status === 'timeout') {
    resetDelivery(state);
    return { coverage: state.delivery ? 'partial' : 'unconfigured', reason: null };
  }
  if (observation.status !== 'ok') {
    resetDelivery(state);
    return { coverage: 'unknown', reason: null };
  }
  if (delivery?.status === 'maintenance') {
    resetDelivery(state);
    return { coverage: 'partial', reason: delivery.reason || 'server_delivery_maintenance' };
  }
  if (delivery?.status !== 'ok') {
    resetDelivery(state);
    return { coverage: 'unknown', reason: delivery?.reason || 'server_delivery_unavailable' };
  }
  if (observation.partial === true) {
    resetDelivery(state);
    return { coverage: 'partial', reason: null };
  }
  if (!state.hub || state.probes.length === 0) {
    retireDelivery(state, at, 'No active sensor assignments remain. Monitoring stopped for this source.');
    return { coverage: 'unconfigured', reason: null };
  }
  const serverMap = readServerAssignments(delivery.assignments, at);
  if (!serverMap) {
    resetDelivery(state);
    return { coverage: 'unknown', reason: 'server_delivery_unavailable' };
  }
  if (state.delivery && state.delivery.hubIdentity !== state.hub.identity) {
    retireDelivery(state, at, 'Hub configuration changed. Monitoring stopped for this source.');
  }
  if (!state.delivery) {
    state.delivery = {
      hubIdentity: state.hub.identity, rule: randomUUID(), observedSince: null, lastDeliveredAt: null,
      affectedLineage: []
    };
  }
  const activeEpisode = activeFor(state, state.delivery.rule);
  const affectedLineageSet = new Set(activeEpisode ? state.delivery.affectedLineage.map(lineageKey) : []);
  const stalledProbes = [];
  const outcomesByLineage = new Map();
  let assessed = true, lineageUnverified = false, matchedCount = 0, laggingCount = 0;
  for (const probe of state.probes) {
    const outcome = evaluateProbeDelivery(state, probe, serverMap, activeEpisode, affectedLineageSet, { at, overdueMs });
    if (typeof probe.authorityIdentity === 'string') outcomesByLineage.set(lineageKey(probe), outcome);
    if (outcome.matched) matchedCount += 1;
    if (!outcome.assessed) assessed = false;
    if (outcome.lineageUnverified) lineageUnverified = true;
    if (outcome.lagging) laggingCount += 1;
    if (outcome.stalled) stalledProbes.push(probe);
  }
  if (state.delivery.observedSince === null && matchedCount > 0) state.delivery.observedSince = at;
  if (activeEpisode) {
    const retired = retireEndedDelivery(state, at);
    if (!retired) {
      if (stalledProbes.length > 0) expandActiveDelivery(state, activeEpisode, stalledProbes, at);
      settleActiveDelivery(state, outcomesByLineage, { at, matchedCount, laggingCount, lineageUnverified });
    } else if (stalledProbes.length > 0) {
      openDeliveryEpisode(state, stalledProbes, at);
    }
  } else if (stalledProbes.length > 0) {
    openDeliveryEpisode(state, stalledProbes, at);
  }
  if (lineageUnverified) return { coverage: 'partial', reason: 'delivery_lineage_unverified' };
  if (!assessed || matchedCount === 0) return { coverage: 'partial', reason: null };
  return { coverage: 'available', reason: null };
}

module.exports = {
  readBuzzDeliveryWatermarks,
  resetDelivery,
  retireDelivery,
  evaluateHistoryDelivery
};
