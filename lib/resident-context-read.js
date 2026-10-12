'use strict';

const { snapshotResidentContext } = require('./occupancy-persistence');

function createResidentContextReader({ capabilities, snapshot = snapshotResidentContext, now = () => new Date() } = {}) {
  const enabled = capabilities?.resident_context_runtime === true;
  return {
    enabled,
    project: projectResidentContext,
    current(tPaths) {
      return enabled ? snapshot({ baselineJsonFile: tPaths?.baselineJsonFile, timestamp: now().toISOString() }) : { outcome: 'disabled' };
    },
    at(tPaths, timestamp) {
      return enabled ? snapshot({ baselineJsonFile: tPaths?.baselineJsonFile, timestamp }) : { outcome: 'disabled' };
    }
  };
}

function residentContextError(context) {
  if (!['unavailable', 'ambiguous'].includes(context?.outcome)) return null;
  return {
    status: 503,
    body: {
      outcome: context.outcome,
      data: null,
      code: context.outcome === 'ambiguous' ? 'RESIDENT_CONTEXT_AMBIGUOUS' : 'RESIDENT_CONTEXT_UNAVAILABLE',
      reason: context.reason || (context.outcome === 'ambiguous' ? 'overlapping_occupancy' : 'authority_unavailable')
    }
  };
}

function projectResidentContext(context) {
  if (!context || !['active', 'not_applicable', 'unavailable', 'ambiguous'].includes(context.outcome)) return { outcome: 'unavailable', reason: 'invalid_context' };
  const projection = { outcome: context.outcome };
  if (typeof context.reason === 'string' && context.reason) projection.reason = context.reason.slice(0, 120);
  if (typeof context.context_epoch === 'string') projection.context_epoch = context.context_epoch;
  if (context.outcome === 'active') {
    const resident = context.resident && typeof context.resident === 'object' ? context.resident : null;
    const residentId = context.resident_id || resident?.id;
    if (residentId) projection.resident_id = String(residentId);
    if (resident) projection.resident = Object.fromEntries(['id', 'name', 'species'].filter(key => resident[key] != null).map(key => [key, resident[key]]));
  }
  if (context.provenance && typeof context.provenance === 'object') {
    const approved = ['source', 'boundary', 'migration_instant'];
    const provenance = Object.fromEntries(approved.filter(key => context.provenance[key] != null).map(key => [key, context.provenance[key]]));
    if (Object.keys(provenance).length) projection.provenance = provenance;
  }
  return projection;
}

function hasResidentId(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

module.exports = { createResidentContextReader, residentContextError, hasResidentId };
