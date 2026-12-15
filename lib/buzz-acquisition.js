'use strict';

const { createHash, randomBytes } = require('node:crypto');
const { createCameraBuzzAcquisition } = require('./buzz-cameras');

const TRANSPORT_MISSES = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT',
  'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET'
]);
const HEX64 = /^[a-f0-9]{64}$/;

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
  return error?.code === 'PI_TIMEOUT' || TRANSPORT_MISSES.has(error?.code) || TRANSPORT_MISSES.has(error?.cause?.code);
}

function validStructure(data) {
  return ['pi', 'server'].includes(data.config_source) &&
    typeof data.sender_enabled === 'boolean' && typeof data.config_sync_enabled === 'boolean' &&
    data.transition?.available === true && Number.isSafeInteger(data.transition.unresolved_count) &&
    data.transition.unresolved_count >= 0 && Array.isArray(data.active_scopes) && data.active_scopes.length <= 8;
}

function envelopeReason(data, check) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return 'pi_invalid_response';
  const prototype = Object.getPrototypeOf(data);
  if (prototype !== null && Object.getPrototypeOf(prototype) !== null) return 'pi_invalid_response';
  if (Object.hasOwn(data, 'buzz_check') && data.buzz_check !== check) return 'pi_cached_response';
  if (!validStructure(data)) return 'pi_invalid_response';
  if (!Object.hasOwn(data, 'buzz_check')) return 'pi_upgrade_required';
  if (typeof data.node_id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(data.node_id)) return 'pi_node_id_missing';
  return null;
}

function fetchReason(error) {
  if (error?.status != null) return error.status >= 200 && error.status < 300 ? 'pi_invalid_response' : 'pi_http_error';
  if (error?.code === 'PI_BAD_JSON') return 'pi_invalid_response';
  if (error?.cause?.message === 'unexpected redirect') return 'pi_redirect_rejected';
  return 'pi_unreachable';
}

function sampleTime(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return null;
  const time = Date.parse(value);
  return time > 0 && new Date(time).toISOString() === value ? time : null;
}

function projectAssignments(scopes, configSource) {
  const seen = new Set(), probes = [];
  for (const scope of scopes) {
    if (typeof scope?.terrarium_id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(scope.terrarium_id) ||
        typeof scope.label !== 'string' || !scope.label.trim() || scope.label.length > 64 ||
        !Number.isInteger(scope.channel) || scope.channel < 0 || scope.channel > 7) {
      return { probes: [], partial: true };
    }
    const { terrarium_id: terrarium, label, assignment_identity: identity } = scope;
    const keys = ['channel:' + scope.channel, JSON.stringify([terrarium, label])];
    const verified = typeof identity === 'string' && HEX64.test(identity);
    if (verified) keys.push('lineage:' + identity);
    if (keys.some(key => seen.has(key))) return { probes: [], partial: true };
    keys.forEach(key => seen.add(key));
    const sequence = scope.latest_sample_sequence;
    const proven = verified && Number.isSafeInteger(sequence) && sequence > 0;
    const rawAuthority = configSource === 'server' ? identity : scope.authority_identity;
    const authorityIdentity = typeof rawAuthority === 'string' && HEX64.test(rawAuthority) ? rawAuthority : null;
    probes.push({
      terrarium, label, identity: verified ? identity : null,
      ...(authorityIdentity !== null ? { authorityIdentity } : {}),
      sequence: proven ? sequence : null,
      sampledAt: proven ? sampleTime(scope.latest_sample_timestamp) : null
    });
  }
  return { probes, partial: false };
}

function readDeliverySnapshot(readServerDelivery, nodeId, expectedSequences, restoreBlocked) {
  if (typeof readServerDelivery !== 'function') return undefined;
  if (restoreBlocked?.()) return { status: 'maintenance', reason: 'restore_in_progress', assignments: [] };
  try {
    const result = readServerDelivery(nodeId, expectedSequences);
    if (!result || typeof result !== 'object') return { status: 'unavailable', assignments: [] };
    return result;
  } catch {
    return { status: 'unavailable', assignments: [] };
  }
}

function createBuzzAcquisition({
  piClient, hubFor, now = Date.now,
  readServerDelivery, acquireCameras,
  fs, path, timelapseDir, loadRegistry, getTerrariumPaths, timezone, hardwareCardsEnabled,
  restoreBlocked = () => false, restoreEpoch = () => 0
}) {
  const isRestoreBlocked = () => Boolean(restoreBlocked?.());
  const readRestoreEpoch = () => (typeof restoreEpoch === 'function' ? restoreEpoch() : 0);
  const readCameras = acquireCameras || (loadRegistry && fs && path && timelapseDir
    ? createCameraBuzzAcquisition({
      fs, path, timelapseDir, loadRegistry, getTerrariumPaths, timezone, hardwareCardsEnabled,
      restoreBlocked: isRestoreBlocked, restoreEpoch: readRestoreEpoch, now
    })
    : null);

  async function acquirePi(signal) {
    const baseUrl = piClient?.baseUrl;
    const endpoint = configuredEndpoint(baseUrl);
    const empty = (status, reason) => ({ status, at: now(), hub: '', probes: [], ...(reason && { reason }) });
    if (!baseUrl) return empty('unconfigured');
    if (!endpoint) return empty('unknown', 'pi_url_invalid');
    // Echoing a unique check also protects against an intermediary returning a previous status.
    const check = randomBytes(16).toString('hex');
    let data;
    try {
      data = await piClient.getJson('/api/sensors/operational-status?buzz=true&check=' + check, {
        signal, timeoutMs: 10000,
        init: { cache: 'no-store', redirect: 'error', headers: { 'Cache-Control': 'no-cache, no-store' } }
      });
    } catch (error) {
      const reason = fetchReason(error);
      if (reason === 'pi_unreachable' && !signal.aborted && transportMiss(error)) {
        const hub = hubFor(endpoint);
        if (hub) return { at: now(), status: 'timeout', hub, probes: [], reason };
      }
      return empty('unknown', reason);
    }
    const reason = envelopeReason(data, check);
    if (reason) return empty('unknown', reason);
    const at = now(), hub = digest([endpoint, data.node_id]);
    const inventory = data.transition.unresolved_count === 0
      ? projectAssignments(data.active_scopes, data.config_source)
      : { probes: [], partial: true };
    const expectedSequences = new Map();
    for (const probe of inventory.probes) {
      if (Number.isSafeInteger(probe.sequence) && probe.sequence > 0) {
        expectedSequences.set(JSON.stringify([probe.terrarium, probe.label]), probe.sequence);
      }
    }
    const delivery = data.sender_enabled
      ? readDeliverySnapshot(readServerDelivery, data.node_id, expectedSequences, restoreBlocked)
      : (typeof readServerDelivery === 'function' ? { status: 'unconfigured', assignments: [] } : undefined);
    return {
      at, status: 'ok', hub, endpoint,
      ...(typeof readServerDelivery === 'function' ? { senderEnabled: data.sender_enabled, delivery } : {}),
      ...inventory,
      ...(inventory.partial && { reason: data.transition.unresolved_count > 0 ? 'pi_transition_pending' : 'pi_inventory_invalid' })
    };
  }

  return async function acquire(signal) {
    const startEpoch = readRestoreEpoch();
    const blockedBefore = isRestoreBlocked();
    if (!readCameras) {
      const piObs = await acquirePi(signal);
      if ((blockedBefore || isRestoreBlocked() || readRestoreEpoch() !== startEpoch) && typeof readServerDelivery === 'function') {
        return { ...piObs, delivery: { status: 'maintenance', reason: 'restore_in_progress', assignments: [] } };
      }
      return piObs;
    }
    const [piObs, cameraObs] = await Promise.all([
      acquirePi(signal),
      Promise.resolve().then(() => readCameras(signal)).catch(() => ({
        status: 'unknown', reason: 'camera_archive_unavailable', timezone: timezone || 'Etc/UTC', cameras: []
      }))
    ]);
    const spannedRestore = blockedBefore || isRestoreBlocked() || readRestoreEpoch() !== startEpoch;
    const fencedCameras = spannedRestore
      ? { status: 'partial', reason: 'restore_in_progress', timezone: cameraObs?.timezone || timezone || 'Etc/UTC', cameras: [], partial: true }
      : cameraObs;
    const fencedDelivery = spannedRestore && typeof readServerDelivery === 'function'
      ? { delivery: { status: 'maintenance', reason: 'restore_in_progress', assignments: [] } }
      : {};
    return { ...piObs, ...fencedDelivery, at: now(), cameras: fencedCameras };
  };
}

module.exports = { createBuzzAcquisition };
