// Cross-node move assistant.
//
// Source removal completes before a separately reviewed destination request. A same-terrarium move
// retains series identity; cross-terrarium changes belong to Reassign.
import { appState } from '../../app-state.js';
import * as sensorAssignment from '../../domain/sensor-assignment.js';
import { bindEditor, publishProjection, readFleetMaps, readProjection } from './sensors/editor-binding.js';
import { moveReceipt } from './sensors/state.js';

const CROSSNODE_AUTO_POLL_INTERVAL_MS = 2000;
const CROSSNODE_AUTO_POLL_MAX_ATTEMPTS = 5;

export function createCrossNodeController(host) {
  const receipt = moveReceipt();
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
    return readProjection(await host.assignmentApi().fetchMap());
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

  function verifySeries({ projection, mapCapabilities }, scope, requireActive) {
    // Modern fleet maps carry only the wire scope. Re-read its logical
    // identity so a recycled label cannot redirect an in-progress move.
    if (!mapCapabilities.assignmentControlsEnabled) throw Object.assign(new Error('Assignment controls are off. Check again before continuing.'), { controlsUnavailable: true });
    const matches = projection.series.filter(row => row.series_id === scope.seriesId);
    const row = matches[0];
    if (matches.length !== 1 || row.terrarium_id !== scope.terrarium || row.recorded_label !== scope.label ||
        (requireActive && row.status !== 'active')) {
      throw new Error('The sensor series changed. Reload the sensor card before moving this probe.');
    }
  }

  async function verifySource(view, scope, current) {
    const snapshot = await readFleet();
    const { maps } = snapshot;
    if (!current()) return false;
    const source = maps.find(m => m?.node_id === view.nodeId);
    if (source?.node_version !== view.nodeVersion || !source.probes.some(p =>
      p.terrarium === scope.terrarium && p.label === scope.label && p.channel === scope.channel &&
      (p.series_id == null || p.series_id === scope.seriesId))) {
      return false;
    }
    verifySeries(snapshot, scope, true);
    const registry = await readMoveRegistry();
    const prior = destinationsFor(view.validMaps, view.nodeId, scope);
    if (!destinationsFor(maps, view.nodeId, scope, registry).some(dest => prior.some(old => old.node_id === dest.node_id && old.node_version === dest.node_version))) {
      throw new Error('No eligible destination. Check pending requests and free channels before moving this probe.');
    }
    return true;
  }

  async function readDestination(pending, current) {
    const snapshot = await readFleet();
    const { maps } = snapshot;
    if (!current()) return null;
    const { sourceNodeId, scope, destNodeId } = pending;
    const readiness = sensorAssignment.evaluateCrossNodeReadiness({ maps, sourceNodeId, scope });
    if (!readiness.ready) throw new Error('The series is assigned or a request is pending. Check the node maps before retrying.');
    verifySeries(snapshot, scope, false);
    const registry = await readMoveRegistry();
    const dest = destinationsFor(maps, sourceNodeId, scope, registry).find(m => m.node_id === destNodeId);
    if (!dest) throw new Error('The destination node is no longer available. Check again for another free channel.');
    if (sensorAssignment.moveChannel(dest, scope, registry, pending.destChannel) === null) {
      throw new Error(`Channel ${pending.destChannel} is already assigned on node “${destNodeId}”. Choose a different channel.`);
    }
    return dest;
  }

  async function startMove(scope, sourceNodeId) {
    if (assignmentCrossNode || receipt.read()) return;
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
      if (!sourceCurrent()) return;
      if (err.controlsUnavailable) {
        host.setDraftRows(host.readDraftRows());
        host.renderStaleCasBanner({ controlsUnavailable: true });
      }
      host.showToast(err.message, 'error');
      return;
    }
    const move = { operationId, sourceNodeId, scope: moveScope };
    const remainingProbes = sensorAssignment.computeCompleteMapProbes({ heaterProbes: viewModel.heaterProbes, draftRows: remainingEditableProbes });
    const requestBody = sensorAssignment.buildAssignmentSaveRequest({ operationId, nodeId: viewModel.nodeId, baseVersion: viewModel.nodeVersion, probes: remainingProbes, confirmRemoveAll: isRemoveAll });
    try { receipt.save(move, requestBody); } catch (err) { host.showToast(err.message, 'error'); return; }
    host.discardDraft();
    assignmentCrossNode = { ...move, step: 'removing' };
    render();
    host.beginOperation?.('cross-node-removal');
    try {
      const resp = await host.assignmentApi().saveMap(requestBody, moveScope.terrarium, moveScope.seriesId);
      if (!isCurrent()) return;
      const data = await resp.json();
      if (!isCurrent()) return;
      if (!resp.ok) {
        if (!definitiveRejection(resp, data)) throw new Error('Unconfirmed removal');
        receipt.clear(operationId);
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
      } else if (data.result !== 'transition' || data.operation_id !== operationId) {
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
    assignmentCrossNode = { ...move, request: requestBody, step: 'waiting' };
    render();
    await pollSourceCleared(1);
  }

  // A proxy failure or malformed acknowledgement cannot prove rejection.
  function definitiveRejection(resp, data) {
    return !resp.ok && (resp.status < 500 || resp.status === 503 && data?.retryable === true) && Boolean(data?.code);
  }

  function activeMove(pending, maps) {
    const id = pending.connecting ? pending.request.node_id : pending.sourceNodeId;
    const nodes = Array.isArray(maps) ? maps.filter(m => m?.node_id === id) : [];
    const operation = nodes.length === 1 && nodes[0].unresolved_operation;
    return operation?.operation_id === pending.operationId ? sensorAssignment.canaryPendingView(operation) : null;
  }

  async function checkReceipt(pending, current) {
    const { operationId, connecting, sourceNodeId, request } = pending;
    const response = await host.assignmentApi().fetchOperation(operationId);
    if (!response.ok || response.redirected) throw new Error('Operation status unavailable');
    const result = await response.json();
    if (!current()) return false;
    if (result?.operation_id !== operationId) throw new Error('Operation changed');
    if (result.phase === 'unknown') {
      pending.retryable = true;
      return false;
    }
    if (result.node_id !== (connecting ? request.node_id : sourceNodeId)) throw new Error('Unexpected node');
    if (!['committed', 'cancelled'].includes(result.phase)) {
      if (!['requested', 'published', 'acknowledged', 'switched'].includes(result.phase)) throw new Error('Unexpected phase');
      pending.active = sensorAssignment.canaryPendingView(result);
      pending.unconfirmed = false;
      return false;
    }
    receipt.clear(operationId);
    if (result.phase === 'cancelled' || connecting) {
      if (result.phase === 'cancelled') showCancellation(connecting);
      else host.showToast('Destination connected. Check for new readings before relying on monitoring.', 'success');
      assignmentCrossNode = null;
      await host.settleAfterMutation();
      return false;
    }
    pending.confirmed = true;
    pending.unconfirmed = false;
    return true;
  }

  // Clearing the scope alone cannot prove who removed it. Check the original
  // receipt, then the entire fleet, before opening destination selection.
  async function performClearanceCheck() {
    const pending = assignmentCrossNode;
    if (pending?.step !== 'waiting') return 'waiting';
    const opGen = generation;
    const context = host.captureContext?.();
    const isCurrent = () => assignmentCrossNode === pending && generation === opGen &&
      (!host.contextIsCurrent || host.contextIsCurrent(context));
    const { sourceNodeId, scope } = assignmentCrossNode;
    let snapshot;
    // The receipt survives a failed check. Cancellation and replay permission
    // belong only to the latest successful check, including when Close races it.
    pending.active = null;
    pending.retryable = false;
    pending.error = null;
    try {
      const response = await host.assignmentApi().fetchMap();
      const maps = await readFleetMaps(response);
      if (!isCurrent()) return;
      // The pending operation belongs to the map, even when its logical
      // annotations are unavailable or assignment editing has been disabled.
      pending.active = activeMove(pending, maps);
      if (pending.active) {
        pending.unconfirmed = false;
        return 'waiting';
      }
      if (pending.connecting) {
        await checkReceipt(pending, isCurrent);
        return 'waiting';
      }
      snapshot = await readProjection(response, maps);
      if (!isCurrent()) return;
      const source = snapshot.maps.find(map => map.node_id === sourceNodeId);
      if (!pending.rejected && !pending.confirmed && !source?.unresolved_operation) {
        if (!await checkReceipt(pending, isCurrent) || !isCurrent()) return 'waiting';
      }
      if (!pending.rejected && !snapshot.mapCapabilities.assignmentControlsEnabled) throw new Error('Assignment controls are off. Check again before continuing.');
    } catch (err) {
      if (!isCurrent()) return;
      pending.error = /controls/i.test(err.message) ? err.message : 'Could not check the move. Try again.';
      return 'network-error';
    }
    const data = snapshot.maps;
    publishProjection(snapshot);
    if (pending.rejected) {
      assignmentCrossNode = null;
      host.renderFull();
      return 'rejected';
    }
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
      step: 'destination', confirmed: true, operationId: pending.operationId, sourceNodeId, scope, destinationOptions,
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
    const context = host.captureContext();
    const result = await performClearanceCheck();
    if (!host.contextIsCurrent(context)) return;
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
    if (!assignmentCrossNode || assignmentCrossNode.busy) return;
    assignmentCrossNode = { ...assignmentCrossNode, step: 'waiting', closed: false };
    await pollSourceCleared(1);
  }

  function resume(saved, maps, error = null) {
    reset();
    assignmentCrossNode = { ...saved, operationId: saved.request.operation_id, step: 'waiting', closed: true, error };
    assignmentCrossNode.active = activeMove(assignmentCrossNode, maps);
    assignmentCrossNode.unconfirmed = !assignmentCrossNode.active;
    render();
  }

  function showCancellation(connecting) {
    if (connecting) host.showToast('Connection cancelled. Monitoring remains interrupted until you reconnect the probe.', 'warning');
    else host.showToast('Removal cancelled. The source assignment is unchanged.', 'success');
  }

  async function cancel(id) {
    const move = assignmentCrossNode;
    if (!move?.active?.cancellable || move.busy || move.operationId !== id || receipt.read()?.request.operation_id !== id) return;
    stopAutoPoll();
    // Detach any earlier status read. Only a matching cancellation receipt can
    // end recovery, including when publication races the click.
    const pending = { ...move, busy: true, active: null };
    assignmentCrossNode = pending;
    const context = host.captureContext();
    const current = () => assignmentCrossNode === pending && host.contextIsCurrent(context);
    host.beginOperation('cross-node-cancel');
    try {
      render();
      const resp = await host.assignmentApi().cancelOperation(id);
      const data = await resp.json();
      if (!current()) return;
      if (!resp.ok || data?.operation_id !== id || data.phase !== 'cancelled') throw new Error('Cancellation not confirmed');
      receipt.clear(id);
      showCancellation(pending.connecting);
      reset();
      await host.settleAfterMutation();
    } catch (_) {
      if (!current()) return;
      host.showToast('Cancellation not confirmed. Checking the request again.', 'error');
      pending.busy = false;
      await checkNow();
    } finally {
      host.endOperation('cross-node-cancel');
    }
  }

  async function retry() {
    const pending = assignmentCrossNode;
    if (!pending?.retryable || pending.busy) return;
    const { scope, request, connecting, sourceNodeId } = pending;
    const context = host.captureContext();
    const current = () => assignmentCrossNode === pending && host.contextIsCurrent(context);
    stopAutoPoll();
    pending.busy = true;
    host.beginOperation('cross-node-retry');
    try {
      const confirmed = await host.showConfirmDialog({ title: 'Retry the same request?',
        message: `${connecting ? 'Connect' : 'Remove'} “${scope.label}” in ${scope.terrarium} on ${request.node_id}, channel ${connecting ? request.channel : scope.channel}. Monitoring may be interrupted until the destination connects.`,
        confirmLabel: 'Retry', cancelLabel: 'Cancel' });
      if (!current() || !confirmed) return;
      const snapshot = await readFleet();
      if (!current()) return;
      if (!snapshot.mapCapabilities.assignmentControlsEnabled) throw new Error('Assignment controls are off.');
      const api = host.assignmentApi();
      const resp = connecting ? await api.moveDestination(request) : await api.saveMap(request, scope.terrarium, scope.seriesId);
      const data = await resp.json();
      if (!current()) return;
      if (definitiveRejection(resp, data)) {
        receipt.clear(request.operation_id);
        host.showToast('The request was rejected. Check assignments and monitoring.', 'error');
        reset();
        await host.settleAfterMutation();
        return;
      }
      if (!connecting && sourceNodeId === request.node_id && resp.ok && data.operation_id === pending.operationId) pending.unconfirmed = false;
    } catch (_) {
      if (current()) host.showToast('Could not confirm this request. Check its status again.', 'error');
    } finally {
      pending.busy = false;
      host.endOperation('cross-node-retry');
      if (current()) await checkNow();
    }
  }

  function close() {
    if (assignmentCrossNode?.busy) return;
    const saved = receipt.read();
    if (saved) {
      if (assignmentCrossNode?.operationId !== saved.request.operation_id) return resume(saved);
      stopAutoPoll();
      assignmentCrossNode = { ...assignmentCrossNode, closed: true, retryable: false };
      return render();
    }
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
      if (err.controlsUnavailable) assignmentCrossNode = { ...pending, step: 'waiting', closed: true };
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
      receipt.save(pending, requestBody, true);
      const resp = await host.assignmentApi().moveDestination(requestBody);
      if (!isCurrent()) return;
      const data = await resp.json();
      if (!isCurrent()) return;
      if (resp.ok ? data?.operation_id !== requestBody.operation_id || data.result !== 'transition' : !definitiveRejection(resp, data)) {
        throw new Error('Destination not confirmed.');
      }
      receipt.clear(requestBody.operation_id);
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
      const saved = receipt.read();
      if (saved) {
        resume(saved);
        await checkNow();
        return;
      }
      assignmentCrossNode = { ...pending, busy: false, step: err.controlsUnavailable ? 'waiting' : 'destination',
        closed: Boolean(err.controlsUnavailable), error: err.message };
      render();
      return;
    } finally {
      pending.busy = false;
      host.endOperation?.('cross-node-destination');
    }
  }

  return {
    reset,
    resume,
    cancel,
    retry,
    startMove,
    checkNow,
    close,
    openDestinationReview,
    closeDestinationReview,
    confirmDestinationAdd
  };
}
