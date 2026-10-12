// Focused coverage for the issue #589 migration of the Sensor Manage tray and the logical-series
// modal form help. Covers only:
//   - public/app/features/settings/sensors-summary.js
//   - public/app/domain/sensor-logical-series.js
//   - public/app/features/settings/sensors/logical-action.js
//
// The contract (docs/features/tooltip-help.md): essential consequences stay persistent and are
// linked with `aria-describedby`; only genuinely supplementary terminology uses a tooltip. A
// dedicated `button.help-trigger` (a display-only affordance, so it opts into touch toggle) carries
// the help instead of the actionable control itself.
import { beforeEach, describe, expect, it } from 'vitest';
import { appState } from '../../public/app/app-state.js';
import { assignmentPickerHtml, sensorSummaryHtml } from '../../public/app/features/settings/sensors-summary.js';
import {
  LOGICAL_NEW_SERIES_HELP_ID,
  LOGICAL_RENAME_HELP_ID,
  logicalActionPanelHtml
} from '../../public/app/domain/sensor-logical-series.js';
import { renderLogicalAction } from '../../public/app/features/settings/sensors/logical-action.js';
import { sensorsState } from '../../public/app/features/settings/sensors/state.js';

const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[char]));

const render = html => { document.body.innerHTML = html; return document.body; };

function summaryModel(overrides = {}) {
  return {
    available: true,
    assignmentControlsEnabled: true,
    capabilityMessage: '',
    capabilityTone: 'info',
    nodeOptions: [],
    selectedNodeKey: '',
    unassignedChannels: [],
    heaters: [],
    technical: null,
    rows: [{
      key: 'sensor-row-1',
      name: 'Upper canopy',
      purpose: 'Track canopy',
      connection: 'Sensor node 1 · channel 0',
      accessibleName: 'Upper canopy, Sensor node 1, channel 0',
      channel: 0,
      terrarium: 'primary',
      recordedLabel: 'recorded-upper',
      detected: true,
      identityActions: true,
      connectionActions: true,
      purposeEditEnabled: true,
      menuOpen: false,
      connectionEditing: false
    }],
    ...overrides
  };
}

// The persistent consequence is linked to each control, not to the grid wrapper, so a screen-reader
// user hears it on every field focus. `role="group"` stays for structure but must stay undescribed,
// or the same sentence is announced twice.
const FORM_CONTROL_ROLES = ['logical-terrarium', 'logical-channel', 'logical-name', 'logical-purpose'];
const formControls = root => FORM_CONTROL_ROLES.map(role => root.querySelector(`[data-assignment-role="${role}"]`));

function expectDescribedControlsNotGroup(root, helpId) {
  const controls = formControls(root);
  expect(controls).toHaveLength(4);
  expect(controls.every(control => control.getAttribute('aria-describedby') === helpId)).toBe(true);

  const grid = root.querySelector('.sensor-logical-form-grid');
  expect(grid.getAttribute('role')).toBe('group');
  expect(grid.hasAttribute('aria-describedby')).toBe(false);
  expect(root.querySelectorAll(`[aria-describedby~="${helpId}"]`)).toHaveLength(4);
}

function expectUndescribedControls(root) {
  expect(formControls(root).every(control => !control.hasAttribute('aria-describedby'))).toBe(true);
  expect(root.querySelectorAll('[aria-describedby]')).toHaveLength(0);
  expect(root.querySelector('.sensor-logical-form-grid').getAttribute('role')).toBe('group');
}

describe('Sensor Manage tray help affordance (#589)', () => {
  it('renders one adjacent help trigger per manageable row, outside the role="menu" tray', () => {
    const body = render(sensorSummaryHtml(summaryModel(), { escapeHtml }));
    const article = body.querySelector('.sensor-series-row');
    const help = article.querySelector('button.help-trigger');

    expect(help).not.toBeNull();
    expect(help.getAttribute('type')).toBe('button');
    expect(help.getAttribute('data-tooltip')).toMatch(/Rename keeps this series/i);
    expect(help.getAttribute('data-tooltip')).toMatch(/Remove assignment keeps recorded history/i);
    expect(help.getAttribute('data-tooltip-touch')).toBe('toggle');
    expect(help.getAttribute('aria-label')).toBe('About the Manage actions for Upper canopy, Sensor node 1, channel 0');
    expect(help.hasAttribute('onclick')).toBe(false);

    // Menu semantics stay intact: the help affordance is a sibling of the tray, never a menuitem.
    expect(help.closest('[role="menu"]')).toBeNull();
    expect(body.querySelectorAll('[role="menuitem"]').length).toBeGreaterThan(0);

    // It sits in the same manage cell as the unchanged Manage toggle, immediately after it.
    const manage = article.querySelector('[data-assignment-action="manage-toggle"]');
    expect(manage).not.toBeNull();
    expect(manage.getAttribute('aria-haspopup')).toBe('menu');
    expect(manage.getAttribute('aria-expanded')).toBe('false');
    expect(help.parentElement.contains(manage)).toBe(true);
    expect(help.parentElement.classList.contains('sensor-row-actions')).toBe(true);
    expect(help.previousElementSibling).toBe(manage);
    expect(body.querySelectorAll('[data-assignment-action="manage-toggle"]')).toHaveLength(1);
    expect(body.querySelectorAll('[title]')).toHaveLength(0);
  });

  it('does not attach a help trigger to a read-only row with no tray', () => {
    const body = render(sensorSummaryHtml(summaryModel({
      rows: [{
        key: 'sensor-row-1', name: 'Upper canopy', purpose: 'Track canopy', connection: 'Sensor node 1 · channel 0',
        accessibleName: 'Upper canopy, Sensor node 1, channel 0', channel: 0, terrarium: 'primary', recordedLabel: 'recorded-upper',
        detected: true, identityActions: false, connectionActions: false, purposeEditEnabled: false, menuOpen: false, connectionEditing: false
      }]
    }), { escapeHtml }));

    expect(body.querySelector('button.help-trigger')).toBeNull();
    expect(body.querySelector('[data-tooltip]')).toBeNull();
    expect(body.querySelector('.sensor-series-readonly')).not.toBeNull();
  });

  it('omits the tray help affordance when only purpose editing is available', () => {
    const body = render(sensorSummaryHtml(summaryModel({
      rows: [{
        key: 'sensor-row-2', name: 'Lower ledge', purpose: 'Track basking', connection: 'Sensor node 1 · channel 1',
        accessibleName: 'Lower ledge, Sensor node 1, channel 1', channel: 1, terrarium: 'primary', recordedLabel: 'recorded-lower',
        detected: true, identityActions: false, connectionActions: false, purposeEditEnabled: true, menuOpen: false, connectionEditing: false
      }]
    }), { escapeHtml }));

    // The copy names Rename/Reassign/Remove, so it must not appear for a purpose-only tray.
    expect(body.querySelector('button.help-trigger')).toBeNull();
    expect(body.querySelector('[data-tooltip]')).toBeNull();
    expect(body.querySelectorAll('[data-assignment-action="manage-toggle"]')).toHaveLength(1);
  });

  it('describes only the actions a connection-only tray offers', () => {
    const body = render(sensorSummaryHtml(summaryModel({
      rows: [{
        key: 'sensor-row-3', name: 'Map probe', purpose: 'Track canopy', connection: 'Sensor node 1 · channel 2',
        accessibleName: 'Map probe, Sensor node 1, channel 2', channel: 2, terrarium: 'primary', recordedLabel: '',
        detected: true, identityActions: false, connectionActions: true, purposeEditEnabled: false, menuOpen: false, connectionEditing: false
      }]
    }), { escapeHtml }));

    const help = body.querySelector('button.help-trigger');
    expect(help).not.toBeNull();
    const copy = help.getAttribute('data-tooltip');
    expect(copy).toMatch(/Remove assignment keeps recorded history/);
    expect(copy).not.toMatch(/Rename|Reassign/);
  });

  it('links each assign picker control to persistent help only when asked', () => {
    const linked = render(assignmentPickerHtml({
      channel: 3, nextChannel: 3, nextTerrarium: '', nextName: '', nextPurpose: '',
      detectedChannels: [], terrariumsRegistry: [], describedBy: LOGICAL_NEW_SERIES_HELP_ID, escapeHtml
    }));
    expectDescribedControlsNotGroup(linked, LOGICAL_NEW_SERIES_HELP_ID);

    const plain = render(assignmentPickerHtml({ channel: 3, nextChannel: 3, nextTerrarium: '', nextName: '', nextPurpose: '', detectedChannels: [], terrariumsRegistry: [], escapeHtml }));
    expectUndescribedControls(plain);
  });
});

describe('Logical-series modal persistent help (#589)', () => {
  it('links the rename field to persistent impact and tooltips only the logical-series term', () => {
    const body = render(logicalActionPanelHtml({ kind: 'rename', step: 'edit', name: 'Upper ledge', nextName: 'Upper ledge', purpose: 'Warm zone' }, { escapeHtml }));
    const input = body.querySelector('#sensor-logical-name');
    expect(input.getAttribute('aria-describedby')).toBe(LOGICAL_RENAME_HELP_ID);

    const help = body.querySelector('button.help-trigger');
    expect(help).not.toBeNull();
    expect(help.getAttribute('data-tooltip-touch')).toBe('toggle');
    expect(help.getAttribute('aria-label')).toBe('About logical series');

    // The essential handoff consequence stays persistent, not hidden in the tooltip.
    const impact = document.getElementById(LOGICAL_RENAME_HELP_ID);
    expect(impact.textContent).toMatch(/All history, calibration, purpose, and the current connection/);
    expect(help.getAttribute('data-tooltip')).not.toMatch(/history, calibration/i);
    expect(body.querySelectorAll('[title]')).toHaveLength(0);
  });

  it('links every new-series form control to the persistent handoff and calibration help', () => {
    const body = render(logicalActionPanelHtml(
      { kind: 'reassign', step: 'edit', name: 'Upper ledge', nextName: '', nextPurpose: '', terrarium: 'primary', channel: 0 },
      { terrariumsRegistry: [{ id: 'primary', name: 'Primary', role: 'enclosure' }], escapeHtml }
    ));
    expectDescribedControlsNotGroup(body, LOGICAL_NEW_SERIES_HELP_ID);

    const impact = document.getElementById(LOGICAL_NEW_SERIES_HELP_ID);
    expect(impact.textContent).toMatch(/old series and its history stay intact/i);
    expect(impact.textContent).toMatch(/default calibration/i);
    expect(body.querySelector('button.help-trigger')).not.toBeNull();
  });

  it('gives the assign step edit form the same per-control help link', () => {
    const body = render(logicalActionPanelHtml(
      { kind: 'assign', step: 'edit', channel: 2, nextTerrarium: '', nextName: '', nextPurpose: '' },
      { terrariumsRegistry: [{ id: 'primary', name: 'Primary', role: 'enclosure' }], escapeHtml }
    ));
    expectDescribedControlsNotGroup(body, LOGICAL_NEW_SERIES_HELP_ID);

    const impact = document.getElementById(LOGICAL_NEW_SERIES_HELP_ID);
    expect(impact.textContent).toMatch(/first reading starts a new logical series/i);
    expect(impact.textContent).toMatch(/default calibration/i);
  });
});

describe('Assign edit flow persistent help (#589)', () => {
  beforeEach(() => {
    document.body.innerHTML = '<div id="sensor-assignment-body"></div>';
    appState.terrariumsRegistry = [];
    sensorsState.activeCtx = { deps: { escapeHtml }, actions: {} };
    sensorsState.assignmentMaps = [];
    sensorsState.assignmentScanChannels = [];
    sensorsState.assignmentSelectedNodeId = '';
    sensorsState.assignmentCapabilities = { logicalSeriesAvailable: true };
    sensorsState.assignmentProjectionState = 'ready';
    sensorsState.assignmentView = 'editor';
    sensorsState.focus = null;
    sensorsState.sensorUiModule = { assignmentPickerHtml };
    sensorsState.assignmentLogicalAction = {
      kind: 'assign', step: 'edit', channel: 3, nextChannel: 3, nextTerrarium: '', nextName: '', nextPurpose: '', error: null
    };
  });

  it('renders the terminology tooltip plus per-control persistent help, never a native title', () => {
    renderLogicalAction();
    const body = document.getElementById('sensor-assignment-body');

    const help = body.querySelector('button.help-trigger');
    expect(help).not.toBeNull();
    expect(help.getAttribute('aria-label')).toBe('About logical series');
    expect(help.getAttribute('data-tooltip-touch')).toBe('toggle');
    expect(body.querySelectorAll('[title]')).toHaveLength(0);

    const impact = document.getElementById(LOGICAL_NEW_SERIES_HELP_ID);
    expect(impact).not.toBeNull();
    expect(impact.textContent).toMatch(/default calibration/i);

    expectDescribedControlsNotGroup(body, LOGICAL_NEW_SERIES_HELP_ID);

    // The reviewed action button still carries its existing hook.
    expect(body.querySelector('[data-assignment-action="assign-review"]')).not.toBeNull();
  });
});
