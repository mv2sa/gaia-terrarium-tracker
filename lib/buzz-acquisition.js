'use strict';

const { createHash, randomBytes } = require('node:crypto');

const TRANSPORT_MISSES = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT',
  'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET'
]);

function digest(parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function configuredEndpoint(baseUrl) {
  try {
    const url = new URL(baseUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null;
    return digest(['pi', url.href.replace(/\/+$/, '')]);
  } catch (_) {
    return null;
  }
}

function transportMiss(error) {
  if (error?.status != null) return false; // Even a stalled HTTP error body proves the endpoint answered.
  return error?.code === 'PI_TIMEOUT' || TRANSPORT_MISSES.has(error?.code) || TRANSPORT_MISSES.has(error?.cause?.code);
}

function validEnvelope(data, check) {
  return data?.buzz_check === check && ['pi', 'server'].includes(data.config_source) &&
    typeof data.node_id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(data.node_id) &&
    typeof data.sender_enabled === 'boolean' && typeof data.config_sync_enabled === 'boolean' &&
    data.transition?.available === true && Number.isSafeInteger(data.transition.unresolved_count) &&
    data.transition.unresolved_count >= 0 && Array.isArray(data.active_scopes) && data.active_scopes.length <= 8;
}

function sampleTime(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return null;
  const time = Date.parse(value);
  return time > 0 && new Date(time).toISOString() === value ? time : null;
}

function projectAssignments(scopes) {
  const seen = new Set(), probes = [];
  for (const scope of scopes) {
    if (typeof scope?.terrarium_id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(scope.terrarium_id) ||
        typeof scope.label !== 'string' || !scope.label.trim() || scope.label.length > 64 ||
        !Number.isInteger(scope.channel) || scope.channel < 0 || scope.channel > 7) {
      return { probes: [], partial: true };
    }
    const { terrarium_id: terrarium, label, assignment_identity: identity } = scope;
    const keys = ['channel:' + scope.channel, JSON.stringify([terrarium, label])];
    const verified = typeof identity === 'string' && /^[a-f0-9]{64}$/.test(identity);
    if (verified) keys.push('lineage:' + identity);
    if (keys.some(key => seen.has(key))) return { probes: [], partial: true };
    keys.forEach(key => seen.add(key));
    const sequence = scope.latest_sample_sequence;
    const proven = verified && Number.isSafeInteger(sequence) && sequence > 0;
    probes.push({ terrarium, label, identity: verified ? identity : null, sequence: proven ? sequence : null,
      sampledAt: proven ? sampleTime(scope.latest_sample_timestamp) : null });
  }
  return { probes, partial: false };
}

function createBuzzAcquisition({ piClient, hubFor, now = Date.now }) {
  return async function acquire(signal) {
    const baseUrl = piClient?.baseUrl;
    const endpoint = configuredEndpoint(baseUrl);
    const empty = status => ({ status, at: now(), hub: '', probes: [] });
    if (!baseUrl) return empty('unconfigured');
    if (!endpoint) return empty('unknown');
    // Echoing a unique check also protects against an intermediary returning a previous status.
    const check = randomBytes(16).toString('hex');
    let data;
    try {
      data = await piClient.getJson('/api/sensors/operational-status?buzz=true&check=' + check, {
        signal, timeoutMs: 10000,
        init: { cache: 'no-store', redirect: 'error', headers: { 'Cache-Control': 'no-cache, no-store' } }
      });
    } catch (error) {
      if (!signal.aborted && transportMiss(error)) {
        const hub = hubFor(endpoint);
        if (hub) return { at: now(), status: 'timeout', hub, probes: [] };
      }
      return empty('unknown');
    }
    if (!validEnvelope(data, check)) return empty('unknown');
    const at = now(), hub = digest([endpoint, data.node_id]);
    const inventory = data.transition.unresolved_count === 0
      ? projectAssignments(data.active_scopes) : { probes: [], partial: true };
    return { at, status: 'ok', hub, endpoint, ...inventory };
  };
}

module.exports = { createBuzzAcquisition };
