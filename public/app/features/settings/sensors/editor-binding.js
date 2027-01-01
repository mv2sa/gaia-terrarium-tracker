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
  const maps = await response.json();
  if (!validFleet(maps)) throw new Error('Could not verify the sensor maps. Try again.');
  return maps;
}

function validFleet(maps) {
  return Array.isArray(maps) && maps.every(map => isValidCanaryNodeMap(map) && map.node_id.trim() && map.node_version.trim() &&
    map.probes.every(p => p && typeof p === 'object' && !Array.isArray(p))) && new Set(maps.map(m => m.node_id)).size === maps.length;
}

export function verifiedMap(body, { logicalHeader, controlsHeader, purposeHeader, malformed }) {
  if (!Array.isArray(body) && [logicalHeader, controlsHeader, purposeHeader].every(value => value === null)) return Array.isArray(body?.probes);
  return !malformed && [null, 'enabled', 'disabled'].includes(controlsHeader) &&
    [null, 'enabled', 'disabled', 'unavailable'].includes(purposeHeader) && validFleet(body);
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
