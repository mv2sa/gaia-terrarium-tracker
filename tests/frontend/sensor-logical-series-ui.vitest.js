import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  attachLogicalSeriesToMaps,
  buildReassignRequest,
  buildFirstAssignmentRequest,
  buildRenameRequest,
  logicalActionPanelHtml,
  validLogicalText
} from '../../public/app/domain/sensor-logical-series.js';
import { assignmentEditorRowHtml, sensorProbeRowHtml, validateDraftRows } from '../../public/app/domain/sensor-assignment.js';
import { sensorSeriesDescriptors } from '../../public/app/features/trends/sensor-charts.js';
import { pendingAssignmentHtml } from '../../public/app/domain/sensor-assignment-pending.js';

const escapeHtml = value => String(value).replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[char]));

describe('logical sensor series UI contracts', () => {
  function render(html) {
    document.body.innerHTML = html;
    return document.body;
  }

  function visibleLabel(field) {
    const labels = Array.from(field.labels || []);
    return labels.find(label => !label.hidden && label.textContent.trim()) || null;
  }

  function visibleLabelText(field) {
    const label = visibleLabel(field);
    return label?.querySelector('.form-label, .form-label-sm')?.textContent.trim() || label?.childNodes[0]?.textContent.trim();
  }

  it('gives V7 and V8 visible semantic labels that persist independently of values', () => {
    const registry = [{ id: 'primary', name: 'Primary', role: 'enclosure' }];
    let body = render(sensorProbeRowHtml({ channel: 3, terrarium: 'primary', label: 'Basking', detected: true }, registry, escapeHtml));
    expect(visibleLabelText(body.querySelector('.sensor-probe-terrarium'))).toBe('Terrarium');
    expect(visibleLabelText(body.querySelector('.sensor-probe-label'))).toBe('Label');

    body = render(assignmentEditorRowHtml({
      channel: 3, terrarium: 'primary', label: 'Basking', originalChannel: 3,
      originalTerrarium: 'primary', originalLabel: 'Basking'
    }, { terrariumsRegistry: registry, escapeHtml }, false));
    const fields = Array.from(body.querySelectorAll('[data-assignment-field]:not([type="hidden"])'));
    expect(fields.map(visibleLabelText)).toEqual(['Channel', 'Terrarium', 'Label']);
    body.querySelector('[data-assignment-field="label"]').value = '';
    expect(visibleLabelText(body.querySelector('[data-assignment-field="label"]'))).toBe('Label');
    expect(body.querySelector('.sensor-assignment-purpose')).toBeNull();
  });

  it.each([
    ['controls off', -1],
    ['controls on', true]
  ])('shows the escaped immutable purpose on V9 logical-series rows with %s', (_state, logical) => {
    const body = render(assignmentEditorRowHtml({
      channel: 0, terrarium: 'primary', label: 'recorded-warm', originalChannel: 0,
      originalTerrarium: 'primary', originalLabel: 'recorded-warm', seriesId: 'series-a',
      name: 'Upper ledge', purpose: 'Monitor <canopy> & basking', nameVersion: 2
    }, { terrariumsRegistry: [{ id: 'primary', name: 'Primary', role: 'enclosure' }], escapeHtml }, logical));
    const purpose = body.querySelector('.sensor-assignment-purpose');
    expect(purpose).not.toBeNull();
    expect(purpose.closest('[hidden]')).toBeNull();
    expect(purpose.textContent.replace(/\s+/g, ' ').trim()).toBe('Purpose: Monitor <canopy> & basking');
    expect(purpose.innerHTML).toContain('Monitor &lt;canopy&gt; &amp; basking');
    expect(purpose.querySelector('canopy')).toBeNull();
  });

  it('labels the V9 Change connection field and strips ARIA from hidden state inputs', () => {
    const body = render(assignmentEditorRowHtml({
      channel: 0, terrarium: 'primary', label: 'recorded-warm', originalChannel: 0,
      originalTerrarium: 'primary', originalLabel: 'recorded-warm', seriesId: 'series-a',
      name: 'Upper ledge', purpose: 'Track upper warmth', nameVersion: 2
    }, { terrariumsRegistry: [{ id: 'primary', name: 'Primary', role: 'enclosure' }], escapeHtml }));
    const channel = body.querySelector('[data-assignment-field="channel"]');
    expect(visibleLabelText(channel)).toBe('Channel');
    expect(channel.getAttribute('aria-label')).toContain('Upper ledge');
    expect(Array.from(body.querySelectorAll('input[type="hidden"]')).every(field => !field.hasAttribute('aria-label') && !field.hasAttribute('aria-labelledby'))).toBe(true);
  });

  it('rejects an unknown recorded terrarium while arbitrary registered IDs remain valid', () => {
    const registry = [{ id: 'arbitrary-enclosure', name: 'Arbitrary Enclosure', role: 'enclosure' }];
    expect(validateDraftRows([{ channel: 0, terrarium: 'retired-enclosure', label: 'Warm' }], { terrariumsRegistry: registry }).valid).toBe(false);
    expect(validateDraftRows([{ channel: 0, terrarium: 'arbitrary-enclosure', label: 'Warm' }], { terrariumsRegistry: registry }).valid).toBe(true);
  });

  it('names repeated pending cancellation by node and operation', () => {
    const operation = { operation_id: '11234567-89ab-4cde-8123-456789abcdef', intent: 'save', phase: 'requested', blocked_code: null, desired_probes: [] };
    const body = render(pendingAssignmentHtml({ nodeId: 'node-a', nodeVersion: 'v1', probeRows: [], pending: { operationId: operation.operation_id, intent: 'save', phase: 'requested', blocked: false, cancellable: true, desiredProbes: [] }, validMaps: [{ node_id: 'node-a', unresolved_operation: operation }] }, { escapeHtml }));
    const names = Array.from(body.querySelectorAll('[data-assignment-action="cancel"]'), button => button.getAttribute('aria-label'));
    expect(names).toHaveLength(2);
    expect(names.every(name => name.includes('node-a') && name.includes(operation.operation_id))).toBe(true);
    expect(new Set(names).size).toBe(2);
  });

  it('annotates authority-map scopes without replacing recorded identity', () => {
    const maps = [{ node_id: 'node-1', node_version: 'v1', probes: [
      { channel: 0, terrarium: 'primary', label: 'recorded-warm' },
      { channel: 1, terrarium: 'ambient', label: 'heater' }
    ] }];
    const result = attachLogicalSeriesToMaps(maps, {
      contract_version: 'sensor-logical-series-browser-v1',
      series: [{ series_id: 'series-a', terrarium_id: 'primary', recorded_label: 'recorded-warm', name: 'Upper ledge', purpose: 'Track the upper warm zone', name_version: 2, status: 'active' }]
    });
    expect(result[0].probes[0]).toMatchObject({ label: 'recorded-warm', series_id: 'series-a', name: 'Upper ledge' });
    expect(result[0].probes[1]).toEqual(maps[0].probes[1]);
  });

  it('renders distinct routine actions and no Start fresh trigger', () => {
    const html = assignmentEditorRowHtml({
      kind: 'existing', channel: 0, terrarium: 'primary', label: 'recorded-warm',
      originalChannel: 0, originalTerrarium: 'primary', originalLabel: 'recorded-warm',
      seriesId: 'series-a', name: 'Upper ledge', purpose: 'Track upper warmth', nameVersion: 2
    }, { terrariumsRegistry: [{ id: 'primary', name: 'Primary', role: 'enclosure' }], escapeHtml });
    expect(html).toContain('data-assignment-action="rename"');
    expect(html).toContain('data-assignment-action="reassign"');
    expect(html).toContain('data-assignment-action="change-connection"');
    expect(html).toContain('data-assignment-action="move-cross-node"');
    expect(html).toContain('data-assignment-action="remove-row"');
    expect(html).not.toMatch(/start-fresh|Start fresh/);
    expect(html).not.toContain('recorded-warm in');
    expect(html).toContain('Upper ledge in Primary');
  });

  it('renders added probes only through the explicit Assign entry point', () => {
    const html = logicalActionPanelHtml({ kind: 'assign', step: 'edit', channel: 3, nextChannel: 3, nextTerrarium: '', nextName: '', nextPurpose: '' }, { terrariumsRegistry: [{ id: 'primary', name: 'Primary', role: 'enclosure' }], escapeHtml });
    expect(html).toContain('Review assignment');
    expect(html).toContain('data-assignment-role="logical-purpose"');
    expect((html.match(/class="btn primary"/g) || [])).toHaveLength(1);
    const body = render(html);
    expect(Array.from(body.querySelectorAll('input, select, textarea')).map(visibleLabelText)).toEqual([
      'Terrarium', 'Channel', 'New display name', 'Purpose'
    ]);
  });

  it('states the consequences of rename and reassignment in their focused flows', () => {
    const rename = logicalActionPanelHtml({ kind: 'rename', step: 'edit', name: 'Upper ledge', nextName: 'Upper ledge', purpose: 'Warm zone' }, { escapeHtml });
    expect(rename).toContain('Same logical series');
    expect(rename).toContain('All history, calibration, purpose, and the current connection');
    expect((rename.match(/class="btn primary"/g) || [])).toHaveLength(1);
    expect(rename).not.toContain('Warm zone');
    expect(render(rename).querySelector('[data-assignment-role="logical-purpose"]')).toBeNull();

    const reassign = logicalActionPanelHtml({ kind: 'reassign', step: 'review', name: 'Upper ledge', nextName: 'Canopy pocket', nextPurpose: 'Track canopy pocket', terrarium: 'primary', channel: 0 }, { terrariumsRegistry: [{ id: 'primary', name: 'Primary', role: 'enclosure' }], escapeHtml });
    expect(reassign).toContain('New logical series');
    expect(reassign).toContain('default calibration');
    expect(reassign).toContain('history retained');
    expect((reassign.match(/class="btn primary"/g) || [])).toHaveLength(1);
  });

  it('builds the frozen rename and reassignment browser request shapes', () => {
    expect(buildRenameRequest({ operationId: 'op-1', baseNameVersion: 2, name: ' Upper ledge ' })).toEqual({
      operation_id: 'op-1', base_name_version: 2, name: 'Upper ledge'
    });
    expect(buildReassignRequest({
      operationId: 'op-2', nodeId: 'node-1', baseVersion: 'v1',
      source: { terrarium: 'primary', label: 'recorded-warm' },
      destination: { channel: 0, terrarium: 'primary', name: ' Canopy ', purpose: ' Upper planting ' }
    })).toEqual({
      operation_id: 'op-2', node_id: 'node-1', base_version: 'v1',
      source: { terrarium: 'primary', label: 'recorded-warm' },
      destination: { channel: 0, terrarium: 'primary', name: 'Canopy', purpose: 'Upper planting' },
      confirm_remove_all: false
    });
    expect(buildRenameRequest({ operationId: 'op-4', baseNameVersion: 2, name: ' \u00A0\u2007\uFEFFUpper ledge\uFEFF\u2007\u00A0 ' }).name)
      .toBe('\u00A0\u2007\uFEFFUpper ledge\uFEFF\u2007\u00A0');
    for (const whitespaceOnly of ['\u00A0', '\u3000', '\uFEFF']) {
      expect(validLogicalText(whitespaceOnly)).toBe(false);
    }
  });

  it('builds a first assignment with name and purpose, never a generic map add', () => {
    expect(buildFirstAssignmentRequest({ operationId: 'op-3', nodeId: 'node-1', baseVersion: 'v1', destination: { channel: 3, terrarium: 'primary', name: ' Canopy ', purpose: ' Upper pocket ' } })).toEqual({
      operation_id: 'op-3', node_id: 'node-1', base_version: 'v1',
      destination: { channel: 3, terrarium: 'primary', name: 'Canopy', purpose: 'Upper pocket' }
    });
  });

  it('uses stable series ids as chart keys while exposing current names only', () => {
    expect(sensorSeriesDescriptors({ probe_series: [
      { series_id: 'series-a', name: 'Upper ledge', purpose: 'Do not show me', recorded_label: 'recorded-warm', metadata_status: 'resolved' }
    ] })).toEqual([{ seriesId: 'series-a', name: 'Upper ledge' }]);
  });

  it('has no reachable routine Start fresh trigger or handler', () => {
    const files = [
      'public/app/domain/sensor-assignment.js',
      'public/app/features/settings/sensors.js',
      'public/app/features/settings/sensors-cross-node.js',
      'public/style-guide.html'
    ];
    files.forEach(file => {
      const source = readFileSync(file, 'utf8');
      expect(source).not.toMatch(/data-(?:assignment|canary)-action=["']start-fresh["']/);
      expect(source).not.toMatch(/submitStartFresh/);
    });
  });
});
