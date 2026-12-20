import { attachLogicalSeriesToMaps } from '../../../domain/sensor-assignment.js';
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

export async function readProjection(maps) {
  if (!sensorsState.assignmentLogicalSeriesAvailable) return { maps };
  const mapCapabilities = sensorsState.assignmentCapabilities;
  const format = mapCapabilities.requestedFormat;
  const resp = await assignmentApi().fetchLogicalSeries(format);
  if (!resp.ok) throw new Error('Sensor details unavailable');
  const payload = await resp.json();
  const projection = sensorsState.sensorV10.parseLogicalSeriesProjection(payload, {
    format, mapCapabilities, responseHeaders: resp.headers
  });
  if (!projection.valid) throw new Error('Sensor details could not be confirmed');
  return { maps: attachLogicalSeriesToMaps(maps, payload), projection };
}

export function publishProjection({ maps, projection }) {
  sensorsState.assignmentMaps = maps;
  if (projection) {
    sensorsState.assignmentLogicalProjection = projection;
    sensorsState.assignmentProjectionState = 'ready';
  }
}
