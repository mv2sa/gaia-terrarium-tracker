import { attachLogicalSeriesToMaps, isValidCanaryNodeMap } from '../../../domain/sensor-assignment.js';
import { assignmentApi, captureSensorContext, sensorContextIsCurrent, sensorsState } from './state.js';

// The same installation (and even the same node) can be reopened while a
// dialog, import or request is outstanding. A matching value alone is not
// permission to replace a later editor.
export function bindEditor() {
  const context = captureSensorContext();
  const node = sensorsState.assignmentSelectedNodeId;
  const draft = sensorsState.assignmentDraftRows;
  const revision = sensorsState.assignmentReviewRevision;
  const view = sensorsState.assignmentView;
  return () => node === sensorsState.assignmentSelectedNodeId && view === sensorsState.assignmentView &&
    draft === sensorsState.assignmentDraftRows && revision === sensorsState.assignmentReviewRevision &&
    sensorContextIsCurrent(context, { draft: true });
}

export function lockReviewControls() {
  const body = document.getElementById('sensor-assignment-body');
  const focus = document.activeElement;
  const enabled = [...body.querySelectorAll('button,input,select,textarea')].filter(control => !control.disabled);
  for (const control of enabled) control.disabled = true;
  return () => {
    for (const control of enabled) control.disabled = false;
    if (body.contains(focus) && document.activeElement === document.body) focus.focus({ preventScroll: true });
  };
}

export function logicalMode(capabilities) {
  if (capabilities.malformed || capabilities.controlsHeader === 'disabled') return -1;
  return capabilities.logicalSeriesAvailable ? 1 : 0;
}

export async function readFleetMaps(response) {
  if (!response.ok || response.redirected) throw new Error('Could not check the sensor nodes. Try again.');
  const maps = await response.json().catch(() => null);
  if (!validFleet(maps)) throw new Error('Could not verify the sensor maps. Try again.');
  return maps;
}

function byChannel(rows) {
  if (!Array.isArray(rows)) return null;
  const index = new Map();
  for (const row of rows) {
    const channel = row?.channel;
    if (!Number.isInteger(channel) || channel < 0 || channel > 7 || index.has(channel)) return null;
    index.set(channel, row);
  }
  return index;
}

function validProbes(probes, identities, legacy = false) {
  if (!byChannel(probes)) return false;
  for (const { terrarium, label, requires_confirmation } of probes) {
    if ((terrarium == null || terrarium === '') && (label == null || label === '')) continue;
    if (typeof terrarium !== 'string' || !terrarium.trim() || typeof label !== 'string' || !label.trim()) return false;
    const key = JSON.stringify([terrarium, label]);
    // Legacy calibration collisions deliberately retain both paused rows.
    const held = legacy && requires_confirmation === true;
    if (identities.has(key) && !(held && identities.get(key))) return false;
    identities.set(key, held);
  }
  return true;
}

// Legacy Save replaces the complete map from these rows. Detection alone
// cannot establish that an assignment was removed or a hold was cleared.
export function legacyScan(probes, scan) {
  const rows = byChannel(scan?.channels);
  if (!rows) return null;
  for (const probe of probes) {
    const row = rows.get(probe.channel);
    if (probe.requires_confirmation === true) {
      rows.set(probe.channel, { ...probe, detected: row?.detected === true });
    } else if (probe.terrarium && (row?.terrarium !== probe.terrarium || row.label !== probe.label)) return null;
  }
  return { channels: [...rows.values()] };
}

function validFleet(maps) {
  const identities = new Map();
  return Array.isArray(maps) && maps.every(map => isValidCanaryNodeMap(map) && map.node_id.trim() && map.node_version.trim() &&
    validProbes(map.probes, identities)) && new Set(maps.map(m => m.node_id)).size === maps.length;
}

export function verifiedMap(body, { logicalHeader, controlsHeader, purposeHeader, malformed }, verifyRestore = true) {
  if (!Array.isArray(body) && [logicalHeader, controlsHeader, purposeHeader].every(value => value === null)) {
    return validProbes(body?.probes, new Map(), true);
  }
  return validFleet(body) && (!verifyRestore || (!malformed && [null, 'enabled', 'disabled'].includes(controlsHeader) &&
    [null, 'enabled', 'disabled', 'unavailable'].includes(purposeHeader)));
}

// Nothing is published until the caller rechecks the editor generation. Each
// logical response must agree with the headers from this particular map read.
export async function readProjection(response, mapPayload) {
  const maps = mapPayload ?? await readFleetMaps(response);
  const mapCapabilities = sensorsState.sensorV10.parseSensorMapCapabilities(response.headers);
  if (mapCapabilities.malformed || !['enabled', 'disabled'].includes(mapCapabilities.controlsHeader)) {
    throw Object.assign(new Error('Sensor controls could not be verified. Reload the map.'), { controlsUnavailable: true });
  }
  if (!mapCapabilities.logicalSeriesAvailable) return { maps, mapCapabilities, projection: null };
  const format = mapCapabilities.requestedFormat;
  const resp = await assignmentApi().fetchLogicalSeries(format);
  if (!resp.ok || resp.redirected) throw new Error('Sensor details unavailable');
  const payload = await resp.json();
  const projection = sensorsState.sensorV10.parseLogicalSeriesProjection(payload, {
    format, mapCapabilities, responseHeaders: resp.headers
  });
  if (!projection.valid) throw new Error('Sensor details could not be confirmed');
  return { maps: attachLogicalSeriesToMaps(maps, payload), projection, mapCapabilities };
}

export function publishProjection({ maps, projection, mapCapabilities }) {
  sensorsState.assignmentMaps = maps;
  sensorsState.assignmentCapabilities = mapCapabilities;
  sensorsState.assignmentLogicalSeriesAvailable = logicalMode(mapCapabilities);
  sensorsState.assignmentLogicalProjection = projection;
  sensorsState.assignmentProjectionState = projection ? 'ready' : 'idle';
}
