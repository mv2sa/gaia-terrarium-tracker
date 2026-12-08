'use strict';

const { randomUUID } = require('node:crypto');
const {
  timestamp, identifier, affectedSource, activeFor, openEpisode, finishEpisode
} = require('./buzz-episodes');

const CHECK_INTERVAL_MS = 5 * 60 * 1000;
const OVERDUE_MS = 30 * 60 * 1000;

function resetProbe(probe) {
  probe.observedSince = null;
  probe.firstMissAt = null;
}

function interrupt(state) {
  if (state.coverage !== 'unknown') state.epoch = randomUUID();
  state.coverage = 'unknown';
  if (state.hub) state.hub.firstMissAt = null;
  state.probes.forEach(resetProbe);
}

function unverifiedSource(state) {
  // An endpoint can be reconfigured to a different Pi. A reply that cannot establish
  // identity breaks attribution of subsequent transport failures until a verified reply.
  if (state.hub) {
    state.hub.endpoint = null;
    state.hub.lastOkAt = null;
  }
  interrupt(state);
}

function retireProbe(state, probe, at) {
  finishEpisode(state, probe.rule, at, false, 'Assignment ended. Monitoring stopped for this source.');
}

function retireHub(state, at) {
  if (state.hub) {
    finishEpisode(state, state.hub.rule, at, false, 'Hub configuration changed. Monitoring stopped for this source.');
    state.probes.forEach(probe => retireProbe(state, probe, at));
  }
  state.hub = null;
  state.probes = [];
}

function timeout(state, observation) {
  const { hub, at } = observation;
  const known = state.hub && state.hub.identity === hub && state.hub.lastOkAt !== null && state.probes.length > 0;
  if (!known) return interrupt(state);
  state.coverage = 'partial';
  state.probes.forEach(resetProbe);
  const current = state.hub;
  if (current.firstMissAt === null) {
    current.firstMissAt = at;
  } else if (!activeFor(state, current.rule)) {
    openEpisode(state, { kind: 'hub', rule: current.rule, source: 'Sensor hub',
      affected: state.probes.map(affectedSource) }, at, [
      { at: current.lastOkAt, text: 'Last valid hub response.' },
      { at: current.firstMissAt, text: 'First independently observed connection failure.' },
      { at, text: 'A second connection check failed. Hub incident opened.' }
    ]);
  }
}

function newProbe(row) {
  const { terrarium, label, identity } = row;
  return { terrarium, label, identity, rule: randomUUID(), lastSequence: 0, rejectedThrough: 0, sampledAt: null,
    observedSince: null, firstMissAt: null };
}

function updateProbe(state, probe, row, at) {
  const { sampledAt: sample, sequence } = row;
  const previous = probe.sampledAt;
  if (!Number.isSafeInteger(sequence) || sequence <= probe.rejectedThrough || sequence < probe.lastSequence) {
    resetProbe(probe);
    return false;
  }
  const advanced = sequence > probe.lastSequence;
  const fresh = timestamp(sample) && at - sample <= OVERDUE_MS;
  if (!timestamp(sample) || sample > at || (!advanced && sample !== previous) || (previous === null && !fresh)) {
    // A rejected capture cannot turn into recovery as Gaia's clock catches up or its database is restored.
    probe.rejectedThrough = sequence;
    resetProbe(probe);
    return false;
  }
  if (advanced) {
    probe.lastSequence = sequence;
    probe.sampledAt = sample;
    resetProbe(probe);
    // Advancing old timestamps can be backfill or a Pi clock change. They establish
    // progress, but neither a new miss nor recovery from an open incident.
    if (!fresh || (previous !== null && sample <= previous)) return false;
    probe.observedSince = at;
    const episode = activeFor(state, probe.rule);
    if (episode && sample > episode.openedAt) {
      finishEpisode(state, probe.rule, at, true, 'A newer, fresh reading from this probe confirmed recovery.');
    }
    return true;
  }
  if (probe.observedSince === null) probe.observedSince = at;
  if (at - sample >= CHECK_INTERVAL_MS && probe.firstMissAt === null) probe.firstMissAt = at;
  // A stale Pi sample can survive a hub outage or a paused evaluator. Time spent without
  // observations cannot establish a new probe episode on the first successful check back.
  const observedFrom = Math.max(sample, probe.observedSince);
  if (at - observedFrom > OVERDUE_MS && !activeFor(state, probe.rule)) {
    openEpisode(state, { kind: 'probe', rule: probe.rule, source: `${probe.terrarium} / ${probe.label}`,
      affected: [affectedSource(probe)] }, at, [
      { at: sample, text: 'Last valid reading from this probe.' },
      { at: probe.firstMissAt, text: 'First check without an expected new reading.' },
      { at, text: 'Readings remained overdue for more than 30 minutes. Probe incident opened.' }
    ]);
  }
  return true;
}

function scopeKey(row) {
  return JSON.stringify([row.terrarium, row.label]);
}

function readInventory(rows) {
  const entries = new Map();
  let partial = false;
  for (const row of rows) {
    if (!identifier(row?.terrarium) || !identifier(row.label)) {
      partial = true;
      continue;
    }
    const key = scopeKey(row);
    if (entries.has(key)) {
      // Conflicting or duplicated assignments cannot establish continuity for this scope.
      partial = true;
      entries.set(key, null);
    } else {
      entries.set(key, row);
    }
  }
  return { entries, partial };
}

function applyInventory(state, observation) {
  const { entries, partial } = readInventory(observation.probes);
  const incomplete = partial || observation.partial === true;
  let assessed = !incomplete;
  const previous = new Map(state.probes.map(probe => [scopeKey(probe), probe]));
  const current = [];
  for (const [key, row] of entries) {
    if (!row) continue;
    let probe = previous.get(key);
    previous.delete(key);
    if (!identifier(row.identity)) {
      assessed = false;
      if (probe) {
        resetProbe(probe);
        current.push(probe);
      }
      continue;
    }
    if (probe && probe.identity !== row.identity) {
      retireProbe(state, probe, observation.at);
      probe = null;
    }
    if (!probe) probe = newProbe(row);
    if (!updateProbe(state, probe, row, observation.at)) assessed = false;
    current.push(probe);
  }
  for (const probe of previous.values()) {
    if (incomplete) {
      resetProbe(probe);
      current.push(probe);
    } else {
      retireProbe(state, probe, observation.at);
    }
  }
  state.probes = current;
  if (!assessed) return 'partial';
  return current.length ? 'available' : 'unconfigured';
}

function received(state, observation) {
  const { at, hub, endpoint, probes } = observation;
  if (!identifier(hub) || !Array.isArray(probes)) return unverifiedSource(state);
  if (state.hub?.identity !== hub) {
    retireHub(state, at);
    state.hub = { identity: hub, endpoint: null, rule: randomUUID(), lastOkAt: at, firstMissAt: null };
  }
  finishEpisode(state, state.hub.rule, at, true, 'A fresh, valid response from the same hub confirmed contact.');
  state.hub.endpoint = identifier(endpoint) ? endpoint : null;
  state.hub.lastOkAt = at;
  state.hub.firstMissAt = null;
  state.coverage = applyInventory(state, observation);
}

function observe(state, observation, now) {
  if (!state.monitoring) return 'ignored';
  const at = observation?.at;
  if (!timestamp(now) || !timestamp(at) || at > now || (state.checkedAt !== null && at < state.checkedAt)) {
    interrupt(state);
    return 'rejected';
  }
  if (state.checkedAt !== null) {
    const elapsed = at - state.checkedAt;
    // Only misses need spacing. A fresh reply can change the hub or its inventory,
    // recover an outage, or invalidate our attribution even immediately after startup.
    if (observation.status === 'timeout' && elapsed < CHECK_INTERVAL_MS * 0.8) return 'ignored';
    if (elapsed > CHECK_INTERVAL_MS * 1.5) interrupt(state);
  }
  state.checkedAt = at;
  if (observation.status === 'ok') received(state, observation);
  else if (observation.status === 'timeout') timeout(state, observation);
  else if (observation.status === 'unconfigured') {
    retireHub(state, at);
    state.coverage = 'unconfigured';
  } else unverifiedSource(state);
  return 'applied';
}

module.exports = { CHECK_INTERVAL_MS, interrupt, observe };
