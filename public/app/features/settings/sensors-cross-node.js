// Cross-node move assistant.
//
// Source removal completes before a separately reviewed destination request. A same-terrarium move
// retains series identity; cross-terrarium changes belong to Reassign.
import { appState } from '../../app-state.js';
import * as sensorAssignment from '../../domain/sensor-assignment.js';
import { bindEditor, publishProjection, readProjection } from './sensors/editor-binding.js';
import { sensorsState } from './sensors/state.js';

const CROSSNODE_AUTO_POLL_INTERVAL_MS = 2000;
const CROSSNODE_AUTO_POLL_MAX_ATTEMPTS = 5;

export function createCrossNodeController(host) {
  let assignmentCrossNode = null;
  let crossNodePollTimer = null;
  let generation = 0;

  function render() {
    const body = document.getElementById('sensor-assignment-body');
    if (!body || !assignmentCrossNode) return;
    const focused = host.captureFocus();
    host.setView('crossnode');
    body.innerHTML = sensorAssignment.crossNodeAssistantHtml(assignmentCrossNode, {
      terrariumsRegistry: appState.terrariumsRegistry, escapeHtml: host.escapeHtml
    });
    host.restoreFocus(focused);
  }

  function stopAutoPoll() {
    if (crossNodePollTimer) {
      clearTimeout(crossNodePollTimer);
      crossNodePollTimer = null;
    }
  }

  async function readFleet() {
    const resp = await host.assignmentApi().fetchMap();
    if (!resp.ok) throw new Error('Could not check the sensor nodes. Try again.');
    const maps = await resp.json();
    if (!Array.isArray(maps) || !maps.every(map => sensorAssignment.isValidCanaryNodeMap(map) && map.probes.every(p => p && typeof p === 'object'))) {
      throw new Error('Could not verify the sensor maps. Try again.');
    }
    return maps;
  }

  const destinationsFor = (maps, sourceNodeId, scope, registry = appState.terrariumsRegistry) =>
    sensorAssignment.moveDestinations(maps, sourceNodeId, scope, registry);

  // Read the registry without changing the active enclosure or discarding the editor.
  // The map can be unchanged even after another keeper has removed an enclosure.
  async function readMoveRegistry() {
    const response = await host.assignmentApi().fetchRegistry().catch(() => null);
    const data = response?.ok && !response.redirected ? await response.json().catch(() => null) : null;
    const rows = data?.terrariums;
    if (appState.demoModeActive || (data?.scope !== undefined && data.scope !== 'real') || !Array.isArray(rows) ||
        !rows.every(row => typeof row?.id === 'string' && row.id.trim() && !row.demo) || new Set(rows.map(row => row.id)).size !== rows.length) {
      throw new Error('Could not verify the current terrarium registry. Try again.');
    }
    return rows;
  }

  async function verifySeries(maps, scope, requireActive) {
    // Modern fleet maps carry only the wire scope. Re-read its logical
    // identity so a recycled label cannot redirect an in-progress move.
    if (!sensorsState.assignmentLogicalProjection?.valid) return;
    const { projection } = await readProjection(maps);
    const matches = projection.series.filter(row => row.series_id === scope.seriesId);
    const row = matches[0];
    if (matches.length !== 1 || row.terrarium_id !== scope.terrarium || row.recorded_label !== scope.label ||
        (requireActive && row.status !== 'active')) {
      throw new Error('The sensor series changed. Reload the sensor card before moving this probe.');
    }
  }

  async function verifySource(view, scope, current) {
    const maps = await readFleet();
    if (!current()) return false;
    const source = maps.find(m => m?.node_id === view.nodeId);
    if (source?.node_version !== view.nodeVersion || !source.probes.some(p =>
      p.terrarium === scope.terrarium && p.label === scope.label && p.channel === scope.channel &&
      (p.series_id == null || p.series_id === scope.seriesId))) {
      return false;
    }
    await verifySeries(maps, scope, true);
    if (!current()) return false;
    const registry = await readMoveRegistry();
    const prior = destinationsFor(view.validMaps, view.nodeId, scope);
    if (!destinationsFor(maps, view.nodeId, scope, registry).some(dest => prior.some(old => old.node_id === dest.node_id && old.node_version === dest.node_version))) {
      throw new Error('No eligible destination. Check pending requests and free channels before moving this probe.');
    }
    return true;
  }

  async function readDestination(pending, current) {
    const maps = await readFleet();
    if (!current()) return null;
    const { sourceNodeId, scope, destNodeId } = pending;
    const readiness = sensorAssignment.evaluateCrossNodeReadiness({ maps, sourceNodeId, scope });
    if (!readiness.ready) throw new Error('The series is assigned or a request is pending. Check the node maps before retrying.');
    await verifySeries(maps, scope, false);
    if (!current()) return null;
    const registry = await readMoveRegistry();
    const dest = destinationsFor(maps, sourceNodeId, scope, registry).find(m => m.node_id === destNodeId);
    if (!dest) throw new Error('The destination node is no longer available. Check again for another free channel.');
    if (sensorAssignment.moveChannel(dest, scope, registry, pending.destChannel) === null) {
      throw new Error(`Channel ${pending.destChannel} is already assigned on node “${destNodeId}”. Choose a different channel.`);
    }
    return dest;
  }

  async function startMove(scope, sourceNodeId) {
    if (assignmentCrossNode) return;
    const opGen = ++generation;
    const context = host.captureContext?.();
    const isCurrent = () => generation === opGen && (!host.contextIsCurrent || host.contextIsCurrent(context));
    stopAutoPoll();
    const viewModel = host.currentViewModel();
    if (viewModel.nodeId !== sourceNodeId) return;
    const editorCurrent = bindEditor();
    const sourceCurrent = () => generation === opGen && editorCurrent();
    const sourceProbe = viewModel.editableProbes?.find(probe => probe.terrarium === scope.terrarium && probe.label === scope.label);
    if (typeof sourceProbe?.series_id !== 'string' || !sourceProbe.series_id.trim() || (scope.seriesId != null && scope.seriesId !== sourceProbe.series_id) ||
        (scope.channel != null && scope.channel !== sourceProbe.channel) || !destinationsFor(viewModel.validMaps, sourceNodeId, scope).length) {
      host.showToast('Check the series and enclosure assignments. The destination needs an idle node with a free channel.', 'error');
      return;
    }
    let preDiscardDraftRows = null;
    if (host.isDirty()) {
      preDiscardDraftRows = host.readDraftRows();
      const discard = await host.confirmDiscard('move a probe to another node', { resetOnConfirm: false });
      if (!discard || !sourceCurrent()) return;
    }
    const moveScope = { ...scope, channel: sourceProbe.channel, seriesId: sourceProbe.series_id, name: sourceProbe.name || scope.label };
    const remainingEditableProbes = sensorAssignment.buildEditorRowsFromActive(viewModel.editableProbes)
      .filter(r => !(r.terrarium === scope.terrarium && r.label === scope.label));
    const terrariumName = sensorAssignment.terrariumDisplayName(scope.terrarium, appState.terrariumsRegistry, str => str);

    const isRemoveAll = sensorAssignment.crossNodeSourceRemovalIsRemoveAll({ heaterProbes: viewModel.heaterProbes, remainingEditableProbes });
    if (isRemoveAll) {
      const confirmedRemoveAll = await host.showConfirmDialog({
        title: 'This is the last assignment on this node',
        message: `Moving \u201C${scope.label}\u201D in ${terrariumName} off node \u201C${sourceNodeId}\u201D will leave it with no assignments at all. Every existing history is preserved \u2014 nothing is deleted \u2014 but removing the last assignment needs its own explicit confirmation before continuing.`,
        icon: '⚠️',
        confirmLabel: 'Remove the last assignment and continue',
        cancelLabel: 'Cancel',
        variant: 'danger'
      });
      if (!confirmedRemoveAll || !sourceCurrent()) return;
    }

    const confirmed = await host.showConfirmDialog({
      title: 'Move to another node?',
      message: `This moves \u201C${scope.name || scope.label}\u201D in ${terrariumName} off node “${sourceNodeId}” in TWO separate steps: first the removal here is requested and confirmed, then the destination connection is separately reviewed and requested.\n\n` +
        'Monitoring stops after removal and stays interrupted until the destination connects. Closing or a failed second step does not undo removal. History and calibration are preserved.',
      confirmLabel: 'Start the move',
      cancelLabel: 'Cancel'
    });
    if (!confirmed || !sourceCurrent()) return;
    let operationId;
    try {
      const unchanged = await verifySource(viewModel, moveScope, sourceCurrent);
      if (!sourceCurrent()) return;
      if (!unchanged) {
        host.setDraftRows(host.readDraftRows());
        host.renderStaleCasBanner();
        return;
      }
      operationId = sensorAssignment.generateCanaryOperationId();
    } catch (err) {
      if (sourceCurrent()) host.showToast(err.message, 'error');
      return;
    }
    host.discardDraft();

    const move = { operationId, sourceNodeId, scope: moveScope };
    assignmentCrossNode = { ...move, step: 'removing' };
    render();

    const remainingProbes = sensorAssignment.computeCompleteMapProbes({ heaterProbes: viewModel.heaterProbes, draftRows: remainingEditableProbes });
    const requestBody = sensorAssignment.buildAssignmentSaveRequest({ operationId, nodeId: viewModel.nodeId, baseVersion: viewModel.nodeVersion, probes: remainingProbes, confirmRemoveAll: isRemoveAll });
    host.beginOperation?.('cross-node-removal');
    try {
      const resp = await host.assignmentApi().saveMap(requestBody, moveScope.terrarium);
      if (!isCurrent()) return;
      const data = await resp.json();
      if (!isCurrent()) return;
      if (!resp.ok) {
        if (data.code === 'SENSOR_ASSIGNMENT_STALE_VERSION') {
          // The rejected removal never became a draft. Restore the prior edit
          // and require a fresh map before exposing mutation controls again.
          assignmentCrossNode = null;
          host.setDraftRows(preDiscardDraftRows ?? sensorAssignment.buildEditorRowsFromActive(viewModel.editableProbes));
          host.renderStaleCasBanner();
          return;
        }
        host.showToast(data.error || data.code || 'Failed to request the removal.', 'error');
        move.unconfirmed = true;
        move.rejected = true;
      } else if (data.operation_id && data.operation_id !== operationId) {
        move.unconfirmed = true;
      }
    } catch (_) {
      if (!isCurrent()) return;
      // The source may have committed. Never retry the removal or return to
      // the cached assigned row on the strength of a missing acknowledgement.
      move.unconfirmed = true;
    } finally {
      host.endOperation?.('cross-node-removal');
    }
    assignmentCrossNode = { ...move, step: 'waiting' };
    render();
    await pollSourceCleared(1);
  }

  // Performs ONE fetch+evaluate cycle of the cross-node completion gate (Oracle ora-20 1b): checks
  // ALL authoritative node maps — never just the source — for scope clearance, a conflicting
  // reappearance elsewhere, and any unresolved operation install-wide. Transitions state and
  // renders immediately when the destination step can open or a genuine conflict is found;
  // otherwise the caller (manual "Check now" or the automatic poll loop) decides whether to keep
  // waiting.
  async function performClearanceCheck() {
    const pending = assignmentCrossNode;
    if (pending?.step !== 'waiting') return 'waiting';
    const opGen = generation;
    const context = host.captureContext?.();
    const isCurrent = () => assignmentCrossNode === pending && generation === opGen &&
      (!host.contextIsCurrent || host.contextIsCurrent(context));
    const { sourceNodeId, scope } = assignmentCrossNode;
    let data;
    try {
      data = await readFleet();
      if (!isCurrent()) return;
    } catch (_) {
      if (!isCurrent()) return;
      return 'network-error';
    }
    const source = data.find(map => map.node_id === sourceNodeId);
    if (source?.unresolved_operation?.operation_id === pending.operationId) pending.unconfirmed = false;
    if (pending.unconfirmed && pending.rejected && source?.probes.some(p => p.terrarium === scope.terrarium && p.label === scope.label) &&
        !sensorAssignment.findCanaryUnresolvedNodeMap(data)) {
      // An explicit rejection plus a verified idle source permits another
      // attempt. Restore only from a fresh projection, never cached controls.
      let snapshot;
      try {
        snapshot = sensorsState.assignmentLogicalProjection?.valid ? await readProjection(data) : { maps: data };
      } catch (_) {
        return 'network-error';
      }
      if (!isCurrent()) return;
      publishProjection(snapshot);
      assignmentCrossNode = null;
      host.renderFull();
      return 'rejected';
    }
    host.setMaps(data);
    const readiness = sensorAssignment.evaluateCrossNodeReadiness({ maps: data, sourceNodeId, scope });
    if (readiness.conflictNodeId) {
      // The scope has reappeared on a DIFFERENT node — a genuine, truthfully reported conflict,
      // never silently kept as "waiting"/"unassigned everywhere" once this is known.
      assignmentCrossNode = { ...pending, step: 'conflict', conflictNodeId: readiness.conflictNodeId, unresolvedNodeId: null };
      render();
      return 'conflict';
    }
    pending.noDestination = false;
    if (!readiness.ready) return 'waiting';
    const destinations = destinationsFor(data, sourceNodeId, scope);
    if (!destinations.length) {
      pending.noDestination = true;
      return 'waiting';
    }
    const destinationOptions = destinations.map(m => m.node_id);
    assignmentCrossNode = {
      step: 'destination', operationId: pending.operationId, sourceNodeId, scope, destinationOptions,
      seriesId: scope.seriesId || null,
      seriesName: scope.name || scope.label,
      destNodeId: destinationOptions[0], destTerrarium: scope.terrarium,
      destLabel: scope.name || scope.label,
      destChannel: sensorAssignment.moveChannel(destinations[0], scope, appState.terrariumsRegistry), error: null
    };
    render();
    return 'ready';
  }

  // Bounded automatic polling (Oracle ora-20 1c), reused for BOTH the automatic loop kicked off
  // right after the source removal is accepted AND the manual "Check now" button — pressing it is
  // equivalent to the Owner actively re-engaging, so it restarts the bound from attempt 1 rather
  // than merely making one more silent attempt. `attempt` is 1-based; any already-scheduled timer
  // from a prior attempt is always cancelled first, since this attempt supersedes it.
  async function pollSourceCleared(attempt) {
    stopAutoPoll();
    if (!assignmentCrossNode || assignmentCrossNode.step !== 'waiting') return;
    const pending = assignmentCrossNode;
    const result = await performClearanceCheck();
    if (result === 'ready' || result === 'conflict') return; // already transitioned + rendered
    if (result === undefined || assignmentCrossNode !== pending) return;
    if (!assignmentCrossNode || assignmentCrossNode.step !== 'waiting') return; // superseded meanwhile
    if (attempt >= CROSSNODE_AUTO_POLL_MAX_ATTEMPTS) {
      assignmentCrossNode = { ...assignmentCrossNode, pollAttempt: attempt, maxPollAttempts: CROSSNODE_AUTO_POLL_MAX_ATTEMPTS, pollExhausted: true };
      render();
      return;
    }
    assignmentCrossNode = { ...assignmentCrossNode, pollAttempt: attempt, maxPollAttempts: CROSSNODE_AUTO_POLL_MAX_ATTEMPTS, pollExhausted: false };
    render();
    crossNodePollTimer = setTimeout(() => { pollSourceCleared(attempt + 1); }, CROSSNODE_AUTO_POLL_INTERVAL_MS);
  }

  async function checkNow() {
    // Oracle ora-20 re-review (2): the SAME "Check now"/"Check again" action is also rendered from
    // the terminal 'conflict' step (see the domain module's `crossNodeAssistantHtml`) — a genuine
    // conflict must never become a permanent dead end. Re-arm it back to 'waiting' (clearing the
    // prior conflict's details) BEFORE polling, so `pollSourceCleared` actually performs a fresh,
    // full readiness check across every node rather than no-op'ing because the step wasn't
    // 'waiting'. If the conflict has genuinely resolved (scope gone, nothing unresolved), the
    // destination step opens; if the same or a new conflict is still true, it renders again,
    // truthfully, rather than silently clearing.
    if (assignmentCrossNode && ['conflict', 'destination'].includes(assignmentCrossNode.step)) {
      const { operationId, sourceNodeId, scope, unconfirmed } = assignmentCrossNode;
      assignmentCrossNode = { step: 'waiting', operationId, sourceNodeId, scope, unconfirmed };
    }
    await pollSourceCleared(1);
  }

  function close() {
    reset();
    return host.settleAfterMutation();
  }

  // Clears any in-progress cross-node state WITHOUT rendering — used only when a fresh
  // GET /api/sensors/map load is about to render its own body anyway (see sensors.js's
  // `loadAssignmentEditor`), so a lingering move from a previous session can never leak into it.
  function reset() {
    ++generation;
    stopAutoPoll();
    assignmentCrossNode = null;
  }

  // ─── Destination add: validate → separate review → confirm ───────────────────────────────────
  async function openDestinationReview() {
    if (!assignmentCrossNode || assignmentCrossNode.step !== 'destination') return;
    const body = document.getElementById('sensor-assignment-body');
    const destNodeId = body.querySelector('[data-assignment-role="crossnode-dest-node"]')?.value || '';
    const destTerrarium = body.querySelector('[data-assignment-role="crossnode-dest-terrarium"]')?.value || '';
    const destLabel = body.querySelector('[data-assignment-role="crossnode-dest-label"]')?.value || '';
    const destChannel = Number(body.querySelector('[data-assignment-role="crossnode-dest-channel"]')?.value);
    assignmentCrossNode = { ...assignmentCrossNode, destNodeId, destTerrarium, destLabel, destChannel };
    const pending = assignmentCrossNode;
    const opGen = generation;
    const context = host.captureContext?.();
    const isCurrent = () => assignmentCrossNode === pending && generation === opGen &&
      (!host.contextIsCurrent || host.contextIsCurrent(context));
    if (!host.validateFieldGroup(body.querySelectorAll('[data-assignment-role^="crossnode-dest-"]'), host.fieldError).ok) return;
    if (destTerrarium !== assignmentCrossNode.scope.terrarium) {
      assignmentCrossNode.error = 'Move keeps this logical series in the same terrarium. Use Reassign to move it to another terrarium.';
      render();
      return;
    }

    let destMapPayload;
    try {
      destMapPayload = await readDestination(pending, isCurrent);
      if (!isCurrent()) return;
    } catch (err) {
      if (!isCurrent()) return;
      assignmentCrossNode.error = err.message;
      render();
      return;
    }

    assignmentCrossNode = {
      ...assignmentCrossNode,
      step: 'destination-review',
      destMapVersion: destMapPayload.node_version,
      error: null
    };
    render();
  }

  function closeDestinationReview() {
    if (!assignmentCrossNode || assignmentCrossNode.busy) return;
    assignmentCrossNode = { ...assignmentCrossNode, step: 'destination' };
    render();
  }

  async function confirmDestinationAdd() {
    if (!assignmentCrossNode || assignmentCrossNode.step !== 'destination-review' || assignmentCrossNode.busy) return;
    const pending = assignmentCrossNode;
    const opGen = generation;
    const context = host.captureContext?.();
    const isCurrent = () => assignmentCrossNode === pending && generation === opGen &&
      (!host.contextIsCurrent || host.contextIsCurrent(context));
    const { destNodeId, destTerrarium, destChannel, destMapVersion, seriesId } = assignmentCrossNode;

    pending.busy = true;
    host.beginOperation?.('cross-node-destination');
    try {
      const confirmed = await host.showConfirmDialog({
        title: 'Connect?',
        message: `Connect \u201C${pending.seriesName}\u201D in ${destTerrarium}, channel ${destChannel}, on “${destNodeId}”. Series, history, purpose, and calibration continue.`,
        icon: '🛰️',
        confirmLabel: 'Move',
        cancelLabel: 'Cancel'
      });
      if (!confirmed || !isCurrent()) return;

      const latest = await readDestination(pending, isCurrent);
      if (!isCurrent()) return;
      if (latest.node_version !== destMapVersion) {
        throw new Error('The destination changed. Review the connection again.');
      }
      const requestBody = { operation_id: sensorAssignment.generateCanaryOperationId(), node_id: destNodeId,
        base_version: destMapVersion, series_id: seriesId, channel: destChannel, terrarium: destTerrarium };
      const resp = await host.assignmentApi().moveDestination(requestBody);
      if (!isCurrent()) return;
      const data = await resp.json().catch(() => ({}));
      if (!isCurrent()) return;
      if (!resp.ok) {
        if (data.code === 'SENSOR_ASSIGNMENT_SCOPE_CONFLICT') {
          throw new Error('Someone else already reserved that scope on the destination. Check the node maps before retrying.');
        }
        throw new Error(data.error || data.code || 'Failed to request the destination add.');
      }
      host.showToast('Move requested. Check for new readings before relying on monitoring.', 'success');
      assignmentCrossNode = null;
      await host.settleAfterMutation();
    } catch (err) {
      if (!isCurrent()) return;
      assignmentCrossNode = { ...pending, busy: false, step: 'destination', error: err.message };
      render();
      return;
    } finally {
      pending.busy = false;
      host.endOperation?.('cross-node-destination');
    }
  }

  return {
    reset,
    startMove,
    checkNow,
    close,
    openDestinationReview,
    closeDestinationReview,
    confirmDestinationAdd
  };
}
