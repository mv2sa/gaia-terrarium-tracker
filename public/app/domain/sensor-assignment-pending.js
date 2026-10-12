import { canaryPendingView, terrariumDisplayName } from './sensor-assignment.js';

const badge = pending => pending.blocked ? '<span class="setup-check-badge error">Blocked — needs recovery</span>' : pending.cancellable ? '<span class="setup-check-badge info">Pending</span>' : '<span class="setup-check-badge warning">In progress — read only</span>';

function rows(probes, terrariums, escapeHtml) {
  return probes.map(probe => `<div class="sensor-canary-row"><span class="sensor-canary-channel">Channel ${probe.channel}</span><span class="sensor-canary-scope">${terrariumDisplayName(probe.terrarium, terrariums, escapeHtml)} — ${escapeHtml(probe.label)}</span></div>`).join('');
}

export function pendingAssignmentHtml(viewModel, { terrariumsRegistry = [], escapeHtml = String } = {}) {
  const pending = viewModel.pending;
  const intent = pending.intent === 'start_fresh' ? 'Historical start-fresh recovery' : pending.intent === 'save' ? 'Save' : escapeHtml(pending.intent || 'Unknown');
  const fleet = viewModel.validMaps.filter(map => map.unresolved_operation).map(map => {
    const item = canaryPendingView(map.unresolved_operation);
    return `<div class="sensor-assignment-fleet-row"><span>Node <code>${escapeHtml(map.node_id)}</code></span>${badge(item)}${item.cancellable ? `<button type="button" class="btn secondary small" data-assignment-action="cancel" data-fleet-operation-id="${escapeHtml(item.operationId)}" aria-label="Fleet cancel ${escapeHtml(map.node_id)} ${escapeHtml(item.operationId)}">Cancel</button>` : ''}</div>`;
  }).join('');
  const phaseCopy = pending.blocked ? `Blocked at ${pending.phase}.` : pending.phase === 'requested' ? 'Saved for review. You can cancel this before it is sent to the sensor hub.' : 'In progress — read only.';
  return `${fleet ? `<div class="sensor-assignment-fleet-summary" role="status"><p class="sensor-canary-label">Fleet status — unresolved work</p>${fleet}</div>` : ''}<p class="sensor-canary-note">Node <code>${escapeHtml(viewModel.nodeId)}</code> · version <code>${escapeHtml(viewModel.nodeVersion)}</code></p><p class="sensor-canary-label">Current map</p>${rows(viewModel.probeRows, terrariumsRegistry, escapeHtml)}<div class="sensor-canary-panel" role="status">${badge(pending)}<p class="section-desc">${escapeHtml(phaseCopy)}</p>${pending.blocked ? '<p class="section-desc">This change is not lost — recovery moves forward from here, it never rolls back.</p>' : ''}<dl class="sensor-canary-meta"><div class="sensor-canary-meta-row"><dt>Phase</dt><dd>${escapeHtml(pending.phase || 'unknown')}</dd></div><div class="sensor-canary-meta-row"><dt>Intent</dt><dd>${intent}</dd></div><div class="sensor-canary-meta-row"><dt>History policy</dt><dd>Preserve history</dd></div>${pending.blocked ? `<div class="sensor-canary-meta-row"><dt>Blocked code</dt><dd><code>${escapeHtml(pending.blockedCode || 'unknown')}</code></dd></div>` : ''}</dl><p class="sensor-canary-label">Requested complete map</p>${rows(pending.desiredProbes, terrariumsRegistry, escapeHtml)}${pending.cancellable ? `<button type="button" class="btn secondary" data-assignment-action="cancel" data-canary-action="cancel" aria-label="Cancel ${escapeHtml(viewModel.nodeId)} ${escapeHtml(pending.operationId)}">Cancel</button>` : ''}<p class="sensor-canary-note">Reference for support: <code>${escapeHtml(pending.operationId)}</code></p></div>`;
}
