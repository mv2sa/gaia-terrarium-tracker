import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { generateReport } from '../../public/app/features/reports/request.js';
import {
  element,
  selected,
  changes,
  report,
  setupReportsTestContext,
  teardownReportsTestContext
} from './helpers/reports-test-context.js';

let ctx;
let controller;

beforeEach(() => {
  ({ ctx, controller } = setupReportsTestContext());
});

afterEach(() => {
  teardownReportsTestContext(controller);
});

describe('Reports evidence rendering - saved changes and comparisons', () => {
  it('renders supported-time comparisons from the DTO with dates, coverage, units and retained saved changes', async () => {
    const data = report('orchard', { temperature_unit: 'f', changes: changes() });
    const before = JSON.stringify(data);
    ctx.deps.requestReport.mockResolvedValue(data);
    await generateReport(ctx, selected('orchard'));
    const root = document.querySelector('.reports-changes');
    for (const text of ['What changed', '+<0.1 °F', '75.2 °F', '2026-06-11', '2026-07-09', '50% coverage', '75% coverage', '12 h supported of 24 h', '2 comparable of 29 expected complete dates', 'Saved configuration changes', '2026-07-01T12:00:00Z', 'Recorded null', 'Keeper note 2.345', 'up to 100 events', 'historic completeness is unknown']) expect(root.textContent).toContain(text);
    expect(root.querySelectorAll('.reports-info > summary')).toHaveLength(2);
    expect(element('reports-details-content').textContent).toContain('Complete change evidence');
    expect(element('reports-details-content').textContent).toContain('enclosure_change_log');
    expect(element('reports-markdown-text').textContent).toBe(data.markdown);
    expect(JSON.stringify(data)).toBe(before);
  });

  it.each([[100, 1], [0, 0]])('shows explicit retained and invalid-timestamp counts (%s, %s)', async (retained, invalid) => {
    const data = report('orchard', { changes: changes() });
    Object.assign(data.changes.configuration.provenance, { retained_count: retained, invalid_timestamp_count: invalid });
    ctx.deps.requestReport.mockResolvedValue(data);
    await generateReport(ctx, selected('orchard'));
    expect(document.querySelector('.reports-changes').textContent).toContain(`${retained} retained events · ${invalid} with invalid timestamps`);
  });

  it.each([100, 0])('shows optional excluded count %s only in the existing saved-change disclosure', async excluded => {
    const data = report('orchard', { changes: changes() });
    data.changes.configuration.provenance.excluded_count = excluded;
    ctx.deps.requestReport.mockResolvedValue(data);
    await generateReport(ctx, selected('orchard'));
    const disclosure = [...document.querySelectorAll('.reports-changes .reports-info')]
      .find(details => details.querySelector('summary').textContent === 'About saved changes');
    expect(disclosure.textContent).toContain(`${excluded} excluded events or fields.`);
    expect(disclosure.open).toBe(false);
    expect(document.querySelector('.reports-saved-change').textContent).not.toContain('excluded events or fields');
    delete data.changes.configuration.provenance.excluded_count;
    await generateReport(ctx, selected('orchard'));
    expect(document.querySelector('.reports-changes').textContent).not.toContain('excluded events or fields');
  });

  it.each([
    ['72 °F', '73 °F'], ['50% RH', '55% RH'], ['+<0.1 percentage points', '-2 percentage points'], ['<1 min', '1 h 5 min']
  ])('renders backend-generated saved-value presentation exactly: %s → %s', async (oldDisplay, newDisplay) => {
    const data = report('orchard', { temperature_unit: 'f', changes: changes(), markdown: `# Saved change\n\n${oldDisplay} → ${newDisplay}\n` });
    Object.assign(data.changes.configuration.events[0], { action: 'changed', old_value: 22.22, new_value: 22.78,
      old_value_state: 'recorded', new_value_state: 'recorded', old_display: oldDisplay, new_display: newDisplay });
    const before = JSON.stringify(data);
    ctx.deps.requestReport.mockResolvedValue(data);
    await generateReport(ctx, selected('orchard'));
    const card = document.querySelector('.reports-saved-change');
    expect([...card.querySelectorAll('.reports-change-endpoints > section > p')].map(node => node.textContent))
      .toEqual([oldDisplay, newDisplay]);
    expect(card.textContent).not.toContain('22.2');
    expect(card.textContent).not.toContain('°C');
    expect(JSON.stringify(data)).toBe(before);
    expect(element('reports-markdown-text').textContent).toBe(data.markdown);
  });

  it('treats supplied saved-value display strings as escaped plain text, not markup', async () => {
    const data = report('orchard', { changes: changes() });
    const oldDisplay = '<safe>72 °F</safe>';
    const newDisplay = '<img src=x onerror=alert(1)>73 °F';
    Object.assign(data.changes.configuration.events[0], { old_value: 22.22, new_value: 22.78,
      old_value_state: 'recorded', new_value_state: 'recorded', old_display: oldDisplay, new_display: newDisplay });
    ctx.deps.requestReport.mockResolvedValue(data);
    await generateReport(ctx, selected('orchard'));
    const card = document.querySelector('.reports-saved-change');
    expect(card.textContent).toContain(oldDisplay);
    expect(card.textContent).toContain(newDisplay);
    expect(card.querySelector('safe, img')).toBeNull();
  });

  it.each([
    ['unset', 'Unset'], ['unavailable', 'Not recorded in this event'], ['withheld', 'Value unavailable']
  ])('renders explicit %s state before any supplied display hint', async (state, label) => {
    const data = report('orchard', { changes: changes() });
    Object.assign(data.changes.configuration.events[0], { old_value: null, new_value: null,
      old_value_state: state, new_value_state: state, old_display: 'SYNTHETIC_SECRET', new_display: 'SYNTHETIC_SECRET' });
    ctx.deps.requestReport.mockResolvedValue(data);
    await generateReport(ctx, selected('orchard'));
    const card = document.querySelector('.reports-saved-change');
    expect([...card.querySelectorAll('.reports-change-endpoints > section > p')].map(node => node.textContent))
      .toEqual([label, label]);
    expect(card.textContent).not.toContain('SYNTHETIC_SECRET');
  });

  it('keeps recorded null distinct from unset when supplied safe presentation is available', async () => {
    const data = report('orchard', { changes: changes() });
    Object.assign(data.changes.configuration.events[0], { old_value: null, new_value: null,
      old_value_state: 'recorded', new_value_state: 'unset', old_display: 'Recorded null', new_display: 'SYNTHETIC_SECRET' });
    ctx.deps.requestReport.mockResolvedValue(data);
    await generateReport(ctx, selected('orchard'));
    const card = document.querySelector('.reports-saved-change');
    expect([...card.querySelectorAll('.reports-change-endpoints > section > p')].map(node => node.textContent))
      .toEqual(['Recorded null', 'Unset']);
    expect(card.textContent).not.toContain('SYNTHETIC_SECRET');
  });

  it.each(['added', 'removed'])('keeps explicit recorded null distinct from inferred legacy unset for %s events', async action => {
    const data = report('orchard', { changes: changes() });
    Object.assign(data.changes.configuration.events[0], { action, old_value: null, new_value: null,
      old_value_state: 'recorded', new_value_state: 'recorded' });
    ctx.deps.requestReport.mockResolvedValue(data);
    await generateReport(ctx, selected('orchard'));
    expect([...document.querySelectorAll('.reports-saved-change .reports-change-endpoints > section > p')]
      .map(node => node.textContent)).toEqual(['Recorded null', 'Recorded null']);
  });

  it.each([
    ['added', null, 'New setting', ['Unset', 'New setting']],
    ['removed', 'Previous setting', null, ['Previous setting', 'Unset']],
    ['changed', null, null, ['Recorded null', 'Recorded null']],
    ['changed', 22.22, 22.78, ['22.2', '22.8']]
  ])('retains the no-state legacy fallback for %s values', async (action, oldValue, newValue, labels) => {
    const data = report('orchard', { changes: changes() });
    Object.assign(data.changes.configuration.events[0], { action, old_value: oldValue, new_value: newValue });
    ctx.deps.requestReport.mockResolvedValue(data);
    await generateReport(ctx, selected('orchard'));
    expect([...document.querySelectorAll('.reports-saved-change .reports-change-endpoints > section > p')]
      .map(node => node.textContent)).toEqual(labels);
  });

  it('keeps missing/unavailable legacy values unavailable even when optional presentation hints are supplied', async () => {
    const data = report('orchard', { changes: changes() });
    const event = data.changes.configuration.events[0];
    Object.assign(event, { old_value: 'SYNTHETIC_SECRET', old_value_available: false,
      old_display: 'SYNTHETIC_SECRET', new_display: 'SYNTHETIC_SECRET' });
    delete event.new_value;
    ctx.deps.requestReport.mockResolvedValue(data);
    await generateReport(ctx, selected('orchard'));
    const card = document.querySelector('.reports-saved-change');
    expect([...card.querySelectorAll('.reports-change-endpoints > section > p')].map(node => node.textContent))
      .toEqual(['Not recorded in this event', 'Not recorded in this event']);
    expect(card.textContent).not.toContain('SYNTHETIC_SECRET');
  });

  it.each([
    ['old_value_state', 'unknown'], ['new_value_state', null], ['old_display', 72], ['new_display', { text: '73 °F' }]
  ])('rejects the whole report when supplied event metadata %s is malformed', async (key, value) => {
    const data = report('orchard', { changes: changes() });
    data.changes.configuration.events[0][key] = value;
    ctx.deps.requestReport.mockResolvedValue(data);
    await generateReport(ctx, selected('orchard'));
    expect(element('reports-result').hidden).toBe(true);
    expect(ctx.state.reportsView.result).toBeNull();
    expect(element('reports-markdown-text').textContent).toBe('');
    expect(element('reports-error').textContent).toContain('could not be read');
  });

  it.each(['retained_count', 'invalid_timestamp_count', 'excluded_count']
    .flatMap(key => ['100', -1, 0.5, null].map(value => [key, value])))
  ('rejects the whole report for malformed optional provenance count %s=%s', async (key, value) => {
    const data = report('orchard', { changes: changes() });
    data.changes.configuration.provenance[key] = value;
    ctx.deps.requestReport.mockResolvedValue(data);
    await generateReport(ctx, selected('orchard'));
    expect(element('reports-result').hidden).toBe(true);
    expect(ctx.state.reportsView.result).toBeNull();
    expect(element('reports-error').textContent).toContain('could not be read');
  });

  it('keeps deselected changes empty when the optional event presentation contract is available', async () => {
    const data = report('orchard', { changes: changes(), telemetry: null });
    data.sections.forEach(section => { section.state = 'not_included'; });
    for (const key of ['climate', 'reference']) Object.assign(data.changes[key], { status: 'not_included', reason: 'deselected', comparisons: [] });
    Object.assign(data.changes.configuration, { status: 'not_included', reason: 'deselected', events: [] });
    data.changes.configuration.provenance.excluded_count = 0;
    ctx.deps.requestReport.mockResolvedValue(data);
    await generateReport(ctx, selected('orchard'));
    expect(document.querySelector('.reports-saved-change')).toBeNull();
    expect(document.querySelector('.reports-change-card')).toBeNull();
    expect(document.querySelector('.reports-changes').textContent).toContain('Not included');
  });

  it('uses the supplied delta, never subtracts endpoint means, and keeps RH deltas in percentage points', async () => {
    const data = report('orchard', { changes: changes() });
    const row = data.changes.climate.comparisons[0];
    Object.assign(row, { metric: 'humidity_pct', unit: '%RH', delta_unit: 'percentage_points', delta: -0.001 });
    row.from.value = 79.999;
    row.to.value = 80.001;
    ctx.deps.requestReport.mockResolvedValue(data);
    await generateReport(ctx, selected('orchard'));
    const card = document.querySelector('.reports-change-card');
    expect(card.textContent).toContain('-<0.1 percentage points');
    expect(card.textContent).toContain('<80% RH');
    expect(card.textContent).toContain('>80% RH');
  });

  it('keeps configured room comparison secondary and discloses unavailable/series-changed rows', async () => {
    const data = report('orchard', { changes: changes() });
    data.changes.reference = { status: 'partial', reason: 'series_changed', source_id: 'room', source_name: 'Room reference', comparisons: [{ ...data.changes.climate.comparisons[0], status: 'unavailable', reason: 'series_changed', continuity: 'series_changed', delta: null }] };
    ctx.deps.requestReport.mockResolvedValue(data);
    await generateReport(ctx, selected('orchard'));
    expect(document.querySelector('.reports-changes').textContent).toContain('Configured room reference: Room reference');
    expect(document.querySelector('.reports-changes').textContent).toContain('Comparison unavailable · Series changed');
    expect(element('reports-enclosure-name').textContent).toBe('Example orchard');
    expect(element('reports-scope')).toBeNull();
  });

  it.each(['missing-continuity', 'wrong-delta-unit', 'malformed-endpoint'])('rejects the entire report for a malformed present changes DTO, without a fallback (%s)', async problem => {
    const data = report('orchard', { changes: changes() });
    const row = data.changes.climate.comparisons[0];
    if (problem === 'missing-continuity') delete row.continuity;
    if (problem === 'wrong-delta-unit') row.delta_unit = 'F';
    if (problem === 'malformed-endpoint') row.from.supported_ms = null;
    ctx.deps.requestReport.mockResolvedValue(data);
    await generateReport(ctx, selected('orchard'));
    expect(element('reports-result').hidden).toBe(true);
    expect(element('reports-details-content').textContent).toBe('');
    expect(element('reports-markdown-text').textContent).toBe('');
    expect(ctx.state.reportsView.result).toBeNull();
    expect(element('reports-error').textContent).toContain('could not be read');
    expect(element('btn-generate-report').textContent).toBe('Retry report');
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
  });

  it('distinguishes absent enhancements, not-included sections, empty retained events and missing old values', async () => {
    await generateReport(ctx, selected('orchard'));
    expect(document.querySelector('.reports-changes').textContent).toContain('does not mean nothing changed');
    const data = report('orchard', { changes: changes() });
    data.sections[7].state = 'not_included';
    data.sections[0].state = 'not_included';
    data.changes.configuration.events[0].old_value_available = false;
    ctx.deps.requestReport.mockResolvedValue(data);
    await generateReport(ctx, selected('orchard'));
    expect(document.querySelector('.reports-climate')).toBeNull();
    expect(document.querySelector('.reports-change-card')).toBeNull();
    expect(document.querySelector('[data-report-target]')).toBeNull();
    expect(document.querySelector('.reports-changes').textContent).toContain('Not recorded in this event');
    data.changes.configuration.events = [];
    data.changes.configuration.status = 'empty';
    await generateReport(ctx, selected('orchard'));
    expect(document.querySelector('.reports-changes').textContent).toContain('No retained changes recorded in this range');
  });
});
