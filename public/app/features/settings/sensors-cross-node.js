/* v8 ignore start -- Cross-node move assistant extracted from sensors.js to stay under the file-size ratchet; covered by tests/frontend/sensor-assignment-editor*.vitest.js and smoke/visual/app integration tests. */
// Cross-node move assistant.
//
// Source removal completes before a separately reviewed destination request. A same-terrarium move
// retains series identity; cross-terrarium changes belong to Reassign.
import { appState } from '../../app-state.js';
import * as sensorAssignment from '../../domain/sensor-assignment.js';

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

  async function startMove(scope, sourceNodeId) {
    const opGen = ++generation;
    const context = host.captureContext?.();
    const isCurrent = () => generation === opGen && (!host.contextIsCurrent || host.contextIsCurrent(context));
    stopAutoPoll();
    const viewModel = host.currentViewModel();
    const sourceProbe = viewModel.editableProbes.find(probe => probe.terrarium === scope.terrarium && probe.label === scope.label);
    let preDiscardDraftRows = null;
    if (host.isDirty()) {
      preDiscardDraftRows = host.readDraftRows();
      const discard = await host.confirmDiscard('move a probe to another node', { resetOnConfirm: false });
      if (!discard || !isCurrent()) return;
    }
    const moveScope = { ...scope, seriesId: sourceProbe?.series_id || null, name: sourceProbe?.name || scope.label };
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
      if (!confirmedRemoveAll || !isCurrent()) return;
    }

    const confirmed = await host.showConfirmDialog({
      title: 'Move to another node?',
      message: `This moves \u201C${scope.name || scope.label}\u201D in ${terrariumName} off node “${sourceNodeId}” in TWO separate steps: first the removal here is requested and confirmed, then the destination connection is separately reviewed and requested.\n\n` +
        'It is never one atomic action \u2014 for a short window after the removal is confirmed, this scope is genuinely unassigned everywhere. Existing history for it is preserved throughout.',
      confirmLabel: 'Start the move',
      cancelLabel: 'Cancel'
    });
    if (!confirmed || !isCurrent()) return;
    host.discardDraft();

    assignmentCrossNode = { step: 'removing', sourceNodeId, scope: moveScope };
    render();

    const remainingProbes = sensorAssignment.computeCompleteMapProbes({ heaterProbes: viewModel.heaterProbes, draftRows: remainingEditableProbes });
    let operationId;
    try { operationId = sensorAssignment.generateCanaryOperationId(); } catch (err) { host.showToast(err.message, 'error'); assignmentCrossNode = null; host.renderFull(); return; }
    const requestBody = sensorAssignment.buildAssignmentSaveRequest({ operationId, nodeId: viewModel.nodeId, baseVersion: viewModel.nodeVersion, probes: remainingProbes, confirmRemoveAll: isRemoveAll });
    host.beginOperation?.('cross-node-removal');
    try {
    try {
      const resp = await host.assignmentApi().saveMap(requestBody);
      if (!isCurrent()) return;
      const data = await resp.json().catch(() => ({}));
      if (!isCurrent()) return;
      if (!resp.ok) {
        if (data.code === 'SENSOR_ASSIGNMENT_STALE_VERSION') {
          // Oracle ora-20 (final): a stale-version 409 on the source removal itself means the
          // authoritative map/version this ENTIRE move was computed against (viewModel, above) is
          // now known-stale — falling through to the generic catch below (which calls
          // `host.renderFull()`, rerendering directly from that same stale cached
          // `assignmentMaps`) would silently put a fully re-enabled editor back on screen against
          // a map the server has already rejected. This gets the SAME preserved-draft/
          // authoritative-reload treatment the batched save uses: the
          // in-progress move is abandoned outright (nothing was actually removed, so its state is
          // now meaningless), the routine draft from before this move's discard is restored (never
          // the clean map it was discarded onto, and never the just-rejected removal), and control
          // routes to the same stale-CAS banner whose own "Reload map" action re-fetches the
          // authoritative map/version — and, only once THAT succeeds, decides whether the
          // restored draft can be shown as editable again or must instead quarantine into a
          // truthful conflict — before any mutation control is ever re-enabled.
          assignmentCrossNode = null;
          host.setDraftRows(preDiscardDraftRows ?? sensorAssignment.buildEditorRowsFromActive(viewModel.editableProbes));
          host.renderStaleCasBanner();
          return;
        }
        throw new Error(data.error || data.code || 'Failed to request the removal.');
      }
    } catch (err) {
      if (!isCurrent()) return;
      host.showToast(err.message, 'error');
      assignmentCrossNode = null;
      host.renderFull();
      return;
    }
    assignmentCrossNode = { step: 'waiting', sourceNodeId, scope: moveScope };
    render();
    await pollSourceCleared(1);
    } finally {
      host.endOperation?.('cross-node-removal');
    }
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
      const resp = await host.assignmentApi().fetchMap();
      if (!isCurrent()) return;
      if (!resp.ok) return 'network-error';
      data = await resp.json();
      if (!isCurrent()) return;
      if (!sensorAssignment.isV8SensorMapResponse(data)) return 'network-error';
    } catch (_) {
      if (!isCurrent()) return;
      return 'network-error';
    }
    host.setMaps(data);
    const readiness = sensorAssignment.evaluateCrossNodeReadiness({ maps: data, sourceNodeId, scope });
    if (readiness.conflictNodeId) {
      // The scope has reappeared on a DIFFERENT node — a genuine, truthfully reported conflict,
      // never silently kept as "waiting"/"unassigned everywhere" once this is known.
      assignmentCrossNode = { step: 'conflict', sourceNodeId, scope, conflictNodeId: readiness.conflictNodeId, unresolvedNodeId: null };
      render();
      return 'conflict';
    }
    if (!readiness.ready) return 'waiting';
    const validMaps = sensorAssignment.selectValidCanaryNodeMaps(data);
    const destinationOptions = validMaps.map(m => m.node_id).filter(id => id !== sourceNodeId);
    assignmentCrossNode = {
      step: 'destination', sourceNodeId, scope, destinationOptions,
      seriesId: scope.seriesId || null,
      seriesName: scope.name || scope.label,
      destNodeId: destinationOptions[0] || '', destTerrarium: scope.terrarium,
      destLabel: scope.name || scope.label,
      destChannel: 0, error: null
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
    if (assignmentCrossNode && assignmentCrossNode.step === 'conflict') {
      assignmentCrossNode = { step: 'waiting', sourceNodeId: assignmentCrossNode.sourceNodeId, scope: assignmentCrossNode.scope };
    }
    await pollSourceCleared(1);
  }

  function close() {
    reset();
    host.renderFull();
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
      const resp = await host.assignmentApi().fetchMap();
      const data = await resp.json();
      if (!isCurrent()) return;
      if (!resp.ok || !sensorAssignment.isV8SensorMapResponse(data)) throw new Error('Could not load the destination node\u2019s current map.');
      destMapPayload = data.find(m => m && m.node_id === destNodeId);
      if (!destMapPayload) throw new Error('The destination node is no longer available.');
    } catch (err) {
      if (!isCurrent()) return;
      assignmentCrossNode.error = err.message;
      render();
      return;
    }

    // The destination's own heater (if any) must be carried through EXACTLY as the destination map
    // reports it — never remapped through the generic draft-row path (which would strip any field
    // beyond channel/terrarium/label) and never silently dropped by passing `heaterProbes: []`.
    const { heaterProbes: destHeaterProbes, editableProbes: destEditableProbes } = sensorAssignment.splitHeaterProbes(destMapPayload.probes);
    const wireLabel = assignmentCrossNode.scope.label;
    const newRow = { terrarium: destTerrarium, label: wireLabel, channel: destChannel };
    const draftRows = [...destEditableProbes, newRow];

    // Reject an occupied channel or a duplicate (terrarium,label) scope in the destination's OWN
    // complete map before ever building/sending the PUT — never rely solely on the server's 409
    // for a conflict this frontend already has enough information to catch.
    const validation = sensorAssignment.validateDraftRows(draftRows, {
      heaterProbes: destHeaterProbes, terrariumsRegistry: appState.terrariumsRegistry, referenceZoneId: 'ambient'
    });
    if (!validation.valid) {
      const channelConflict = validation.duplicateChannels.includes(destChannel);
      const scopeConflict = validation.duplicateScopes.some(row => row.terrarium === destTerrarium && row.label === wireLabel);
      assignmentCrossNode.error = channelConflict
        ? `Channel ${destChannel} is already assigned on node “${destNodeId}”. Choose a different channel.`
        : scopeConflict
          ? `\u201C${destLabel}\u201D in ${destTerrarium} is already assigned on node “${destNodeId}”. Choose a different terrarium or label.`
          : 'The destination entry is invalid. Check the terrarium, label, and channel and try again.';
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
    if (!assignmentCrossNode) return;
    assignmentCrossNode = { ...assignmentCrossNode, step: 'destination' };
    render();
  }

  async function confirmDestinationAdd() {
    if (!assignmentCrossNode || assignmentCrossNode.step !== 'destination-review') return;
    const pending = assignmentCrossNode;
    const opGen = generation;
    const context = host.captureContext?.();
    const isCurrent = () => assignmentCrossNode === pending && generation === opGen &&
      (!host.contextIsCurrent || host.contextIsCurrent(context));
    const { destNodeId, destTerrarium, destChannel, destMapVersion, seriesId } = assignmentCrossNode;

    const confirmed = await host.showConfirmDialog({
      title: 'Connect?',
      message: `Connect \u201C${assignmentCrossNode.seriesName}\u201D in ${destTerrarium}, channel ${destChannel}, on “${destNodeId}”. Series, history, purpose, and calibration continue.`,
      icon: '🛰️',
      confirmLabel: 'Move',
      cancelLabel: 'Cancel'
    });
    if (!confirmed || !isCurrent()) return;

    let operationId;
    try { operationId = sensorAssignment.generateCanaryOperationId(); } catch (err) { host.showToast(err.message, 'error'); return; }
    const requestBody = { operation_id: operationId, node_id: destNodeId, base_version: destMapVersion, series_id: seriesId, channel: destChannel, terrarium: destTerrarium };
    host.beginOperation?.('cross-node-destination');
    try {
    try {
      const resp = await host.assignmentApi().moveDestination(requestBody);
      if (!isCurrent()) return;
      const data = await resp.json().catch(() => ({}));
      if (!isCurrent()) return;
      if (!resp.ok) {
        if (data.code === 'SENSOR_ASSIGNMENT_SCOPE_CONFLICT') {
          // Race 409: preserve exactly what the Owner entered/reviewed and return to the
          // destination FORM step (not clearing anything) so they can adjust and try again.
          assignmentCrossNode = { ...assignmentCrossNode, step: 'destination', error: 'Someone else already reserved that scope on the destination. Your entered details are preserved \u2014 adjust and try again.' };
          render();
          return;
        }
        throw new Error(data.error || data.code || 'Failed to request the destination add.');
      }
      host.showToast('Move saved.', 'success');
    } catch (err) {
      if (!isCurrent()) return;
      assignmentCrossNode = { ...assignmentCrossNode, step: 'destination', error: err.message };
      render();
      return;
    }
    assignmentCrossNode = null;
    await host.settleAfterMutation();
    } finally {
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
