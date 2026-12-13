'use strict';

const { buildFleetBriefingProjection: project, computeFleetSnapshotHash, FLEET_PROMPT_LIMIT_BYTES,
  EXCLUDED_CATEGORIES } = require('../lib/keeper-ai/fleet-briefing-projection');

const snapshot = () => ({
  window: { start_at: '2026-01-01T00:00:00Z', end_at: '2026-01-02T00:00:00Z' },
  counts: { total_active: 1 }, items: [{
    terrarium_id: 'alpha', enclosure_name: 'Alpha', metric: 'temperature', title: 'Temperature',
    evidence: { peak_exceedance: 2.4, out_ms: 5400000 }, target_band: { min_c: 24, max_c: 28 }
  }], enclosures: [{ id: 'alpha', checks: {} }, { id: 'beta', checks: {
    humidity: { status: 'not_measured' }, basking: { status: 'insufficient_coverage', reason: 'timeout' }
  } }], reviewed_items: [{ terrarium_id: 'alpha', title: 'Reviewed', reviewed_by: 'private-actor' }]
});

describe('fleet briefing projection', () => {
  test.each([
    { id: 'openai/gpt-5.4-mini', name: 'openai/gpt-5.4-mini' },
    { id: 'openai/gpt-5.4-mini' },
    { id: 'models/gemini-2.5-flash', name: 'models/gemini-2.5-flash' }
  ])('preserves allowlisted model identifiers %p', model => {
    const expected = { id: model.id, name: model.name || model.id };
    expect(project({ snapshot: snapshot(), model }).manifest.model).toEqual(expected);
  });

  test.each([
    ['/etc/passwd', '[redacted-path]'],
    ['C:\\secret\\key.pem', '[redacted-path]'],
    ['C:/private', '[redacted-path]'],
    ['notes/secret.json', '[redacted-path]'],
    ['notes/secret.pdf', '[redacted-path]'],
    ['a/b/c', '[redacted-path]'],
    ['user@example.com', '[redacted-email]']
  ])('redacts non-allowlisted model value %s', (value, token) => {
    const model = project({ snapshot: snapshot(), model: { id: value, name: value } }).manifest.model;
    expect(model.id).not.toContain(value);
    expect(model.name).not.toContain(value);
    expect(model.id).toContain(token);
    expect(model.name).toContain(token);
  });
  test('hash is canonical and includes snapshot evidence and timezone', () => {
    const value = snapshot();
    const hash = computeFleetSnapshotHash(value, { status: 'available', zone_id: 'room' });
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
    expect(computeFleetSnapshotHash({ ...value, counts: { total_active: 1 }, window: {
      end_at: value.window.end_at, start_at: value.window.start_at
    } }, { zone_id: 'room', status: 'available' })).toBe(hash);
    for (const key of ['items', 'enclosures', 'reviewed_items']) {
      expect(computeFleetSnapshotHash({ ...value, [key]: [] }, { status: 'available', zone_id: 'room' })).not.toBe(hash);
    }
    expect(computeFleetSnapshotHash({ ...value, timezone: 'America/New_York' })).not.toBe(hash);
    expect(computeFleetSnapshotHash({ ...value, degraded: true })).not.toBe(hash);
  });

  test.each([null, [], { scope: 'demo', items: [], enclosures: [] }, {}, { items: [] }, { enclosures: [] }])
  ('rejects invalid snapshot %#', value => {
    expect(() => project({ snapshot: value })).toThrow(expect.objectContaining({ code: 'PROJECTION_INVALID_STATE', status: 409 }));
  });

  test('includes ranked, typed evidence, explicit gaps, source views and no actor data', () => {
    const value = snapshot();
    value.items.push({ terrarium_id: 'alpha', issue_type: 'basking_probe_unavailable', title: 'Probe unavailable' });
    const result = project({ snapshot: value, referenceContext: { status: 'available', zone_id: 'room',
      temperature: { min: 20, max: 25, mean: 22 }, humidity: { min: 40, max: 60 } } });
    expect(result.evidenceMap.get('F-01').value).toEqual(expect.objectContaining({ type: 'fleet_summary' }));
    expect(result.evidenceMap.get('F-02').value).toEqual(expect.objectContaining({ type: 'fleet_active_item', rank: 1 }));
    expect(result.evidenceMap.get('F-03').source_view.kind).toBe('enclosure_settings');
    expect(result.projectionText).toMatch(/@1/);
    expect(result.projectionText).toContain('not_measured');
    expect(result.projectionText).toContain('insufficient_coverage');
    expect(result.projectionText).toContain('timeout');
    expect(result.projectionText).not.toMatch(/private-actor|healthy|safe|normal/i);
    expect(result.validScopeIds).toEqual(new Set(['alpha', 'beta', 'room']));
    expect(result.manifest).toEqual(expect.objectContaining({
      projection_version: 'fleet-briefing-projection-v1', evidence_count: result.evidenceMap.size,
      excluded_categories: EXCLUDED_CATEGORIES,
      scope_counts: expect.objectContaining({ enclosures_total: 2, active_items: 2, coverage_gaps: 2 })
    }));
  });

  test.each(['available', 'insufficient_coverage', 'unavailable', 'not_configured'])
  ('handles reference status %s', status => {
    const result = project({ snapshot: snapshot(), referenceContext: { status, zone_id: 'room' } });
    expect([...result.evidenceMap.values()].some(entry => entry.section === 'reference_context'))
      .toBe(status !== 'not_configured');
    expect(result.validScopeIds.has('room')).toBe(status !== 'not_configured');
    expect(result.manifest.reference_status).toBe(status);
  });

  test('ignores basking probe arrays and other non-check values in coverage gaps', () => {
    const value = snapshot();
    value.enclosures = [{ id: 'alpha', checks: { basking_probes: [],
      basking: { status: 'available' }, temperature: { status: 'available' },
      ignored: {}, invalid: 'unavailable' } }];
    const result = project({ snapshot: value });
    expect(result.manifest.scope_counts.coverage_gaps).toBe(0);
    expect([...result.evidenceMap.values()].filter(entry => entry.section === 'coverage_limitations')).toEqual([]);
  });

  test('rounds exceedance and out-of-range share to one decimal before projection', () => {
    const value = snapshot();
    value.items[0].evidence = { peak_exceedance: 2.46, out_share_pct: 12.34 };
    const result = project({ snapshot: value });
    expect(result.evidenceMap.get('F-02').value).toEqual(expect.objectContaining({
      peak_exceedance: { value: 2.5, unit: 'c' }, out_share: { value: 12.3, unit: '%' }
    }));
  });

  test('does not project private unrelated fields', () => {
    const value = snapshot();
    Object.assign(value.items[0], { keeper_notes: 'PRIVATE_NOTE', care_sheet: 'PRIVATE_CARE',
      raw_history: ['PRIVATE_HISTORY'], path: '/home/private/file', key: 'sk-secretcredential' });
    const result = project({ snapshot: value });
    expect(`${result.projectionText}${JSON.stringify([...result.evidenceMap])}`)
      .not.toMatch(/PRIVATE_NOTE|PRIVATE_CARE|PRIVATE_HISTORY|\/home\/private|sk-secretcredential|private-actor/);
  });

  test('projects optional fields, fallback identities, humidity, reviewed dates and generic queue items', () => {
    const result = project({ snapshot: {
      items: [
        { metric: 'humidity_pct', terrarium_id: 'one', target_band: { min_pct: 40, max_pct: 60 },
          evidence: { peak_exceedance: 4, out_share_pct: 12 } },
        { issue_type: 'basking_probe_ambiguous', terrarium_id: 'one' },
        { title: 'Fleet fault' }
      ],
      enclosures: [{ terrarium_id: 'one', enclosure_name: 'One' }, { id: 'two', name: 'Two' }],
      reviewed_items: [{ title: 'Reviewed', reviewed_at: '2026-01-01T12:00:00Z' }]
    }, model: null, referenceContext: { status: 'available', zone_id: 'room',
      temperature: { min: 20, max: 22 }, humidity: { min: 45, max: 55 } } });
    const entries = [...result.evidenceMap.values()];
    expect(entries[1].value).toEqual(expect.objectContaining({ target_band: { min_pct: 40, max_pct: 60 },
      peak_exceedance: { value: 4, unit: 'percentage_points' } }));
    expect(entries[2].source_view.kind).toBe('enclosure_settings');
    expect(entries[3].source_view.kind).toBe('fleet_queue');
    expect(entries.find(entry => entry.section === 'reference_context').value)
      .toEqual(expect.objectContaining({ temperature: expect.objectContaining({ min_c: 20, max_c: 22 }),
        humidity: expect.objectContaining({ min_pct: 45, max_pct: 55 }) }));
    expect(entries.some(entry => entry.value.type === 'fleet_reviewed_item')).toBe(false);
    expect(result.projectionText).not.toMatch(/reviewed_at|fleet_reviewed_item/);
    expect(result.manifest.model.id).toBe('unknown');
    expect(result.manifest.timezone).toBe('Etc/UTC');
  });

  test('compacts oversized fleets with a visible omission notice', () => {
    const value = snapshot();
    value.items = Array.from({ length: 200 }, (_, i) => ({
      terrarium_id: 'alpha', title: `item ${i} ${'x'.repeat(800)}`, metric: 'temperature'
    }));
    const result = project({ snapshot: value });
    expect(Buffer.byteLength(result.projectionText)).toBeLessThanOrEqual(FLEET_PROMPT_LIMIT_BYTES);
    expect(result.manifest.compacted).toBe(true);
    expect(result.manifest.omissions.length).toBeGreaterThan(0);
    expect(result.projectionText).toContain('Additional evidence omitted due to projection byte budget.');
  });

  test.each([
    ['available', { temperature: { status: 'available' } }, false, [], 'evaluated_no_active_items'],
    ['timeout', { temperature: { status: 'available' } }, false, [], 'unavailable'],
    ['unavailable', { temperature: { status: 'available' } }, false, [], 'unavailable'],
    ['available', { temperature: { status: 'not_measured' } }, false, [], 'not_measured'],
    ['available', { temperature: { status: 'available' }, humidity: { status: 'insufficient_coverage' } }, false, [], 'limited'],
    ['available', { temperature: { status: 'available' } }, true, [], 'limited'],
    ['available', { temperature: { status: 'available' } }, false, [{ terrarium_id: 'tank' }], 'reviewed_active_only']
  ])('classifies %s with evidence state %#', (sensor_status, checks, degraded, reviewed_items, state) => {
    const result = project({ snapshot: { items: [], enclosures: [{ id: 'tank', sensor_status, checks }], degraded, reviewed_items } });
    const entry = [...result.evidenceMap.values()].find(item => item.section === 'enclosure_summaries').value;
    expect(entry).toMatchObject({ type: 'enclosure_no_active_items',
      evidence_state: state });
    expect(entry.coverage_gap_checks?.includes('humidity') || false).toBe(Boolean(checks.humidity));
    expect(entry.reviewed_item_count?.count || 0).toBe(reviewed_items.length);
  });

  test('below-threshold excursions remain neutral and reviewed details remain private', () => {
    const value = { items: [], reviewed_items: [], enclosures: [{ id: 'tank', sensor_status: 'available',
      checks: { temperature_day: { status: 'available', above: { out_ms: 1800000, severity: null } } } }] };
    const result = project({ snapshot: value });
    expect(result.evidenceMap.get('F-02').value).toMatchObject({ type: 'enclosure_no_active_items',
      evidence_state: 'evaluated_no_active_items' });
    expect(result.projectionText).not.toMatch(/within.target/i);
    value.reviewed_items.push({ terrarium_id: 'tank', title: 'PRIVATE_REVIEW' });
    const reviewed = project({ snapshot: value });
    expect(reviewed.evidenceMap.get('F-01').value.counts.reviewed_items.count).toBe(1);
    expect(reviewed.evidenceMap.get('F-02').value.reviewed_item_count.count).toBe(1);
    expect(reviewed.projectionText).not.toMatch(/PRIVATE_REVIEW|fleet_reviewed_item/);
  });

  test('projection hash binds limited reference context independently of fleet hash', () => {
    const value = snapshot();
    const first = project({ snapshot: value, referenceContext: { status: 'limited', zone_id: 'room',
      supported_metrics: [], temperature: { sample_count: 1, supported_ms: 0 } } });
    const second = project({ snapshot: value, referenceContext: { status: 'limited', zone_id: 'other',
      supported_metrics: [] } });
    expect(first.manifest.prepared_projection_hash).toBe(first.preparedProjectionHash);
    expect(first.fleetSnapshotHash).toBe(second.fleetSnapshotHash);
    expect(first.preparedProjectionHash).not.toBe(second.preparedProjectionHash);
    expect(first.manifest.reference_status).toBe('limited');
    expect([...first.evidenceMap.values()].find(entry => entry.is_reference).value.supported_metrics).toEqual([]);
  });

  test.each(['Tank 7 35C＠1', 'Tank 7 35C@1'])('neutralizes unicode annotations and paths in %s', label => {
    const value = snapshot();
    value.items[0].enclosure_name = label;
    value.items[0].title = 'Paths \\\\server\\share\\notes.txt ./secrets/key.txt ../auth/file';
    const result = project({ snapshot: value });
    expect(result.evidenceMap.get('F-02').value.enclosure_name).toBe('Tank 7 35C at 1');
    expect(result.projectionText).not.toMatch(/server|secrets\/key|auth\/file/);
    expect(result.projectionText).toContain('[redacted-path]');
  });

  test('compaction retains only evidenced scope IDs and reports omitted reference', () => {
    const value = { items: Array.from({ length: 100 }, (_, i) => ({
      terrarium_id: `tank-${i}`, title: 'x'.repeat(1000)
    })), enclosures: [], reviewed_items: [] };
    const result = project({ snapshot: value, referenceContext: { status: 'available', zone_id: 'room', zone_name: 'x'.repeat(40000) } });
    expect(result.validScopeIds.has('tank-99')).toBe(false);
    expect(result.validScopeIds.has('room')).toBe(false);
    expect(result.manifest.scope_counts.reference_zone_included).toBe(false);
    expect(result.manifest.reference_status).toBe('omitted');
  });

  test('neutralizes untrusted annotation and marker strings and preserves recognizable names', () => {
    const value = snapshot();
    Object.assign(value.items[0], { enclosure_name: 'Tank 7 @1 {{q:F-01:1}}', probe_label: 'Probe @9 {{bad}}' });
    const result = project({ snapshot: value });
    const entry = result.evidenceMap.get('F-02');
    expect(JSON.stringify(entry.value)).not.toMatch(/@\d+|\{\{|\}\}/);
    expect(result.projectionText).toContain('Tank 7 at 1 (q:F-01:1)');
    expect([...result.knownDisplayNames].some(name => name.includes('Tank 7'))).toBe(true);
  });

  test.each(['~/private/keeper-records.json', 'private/keeper-records.json', 'dir/sub/file', 'dir/sub/file.txt'])
  ('redacts path labels and dynamic check keys: %s', label => {
    const value = snapshot();
    value.timezone = 'America/Sao_Paulo';
    Object.assign(value.items[0], { enclosure_name: label, probe_label: label });
    value.enclosures[1].name = label;
    value.enclosures[1].checks = { [label]: { status: 'not_measured' } };
    const result = project({ snapshot: value, referenceContext: { status: 'available', zone_id: 'room',
      zone_name: label, probe_labels: [label], probes: [{ label }] } });
    expect(result.evidenceMap.get('F-02').value).toMatchObject({ enclosure_name: '[redacted-path]', probe_label: '[redacted-path]' });
    const reference = [...result.evidenceMap.values()].find(entry => entry.is_reference).value;
    expect(reference).toMatchObject({ zone_name: '[redacted-path]', probe_labels: ['[redacted-path]'],
      probes: [{ label: '[redacted-path]' }] });
    const gap = [...result.evidenceMap.values()].find(entry => entry.section === 'coverage_limitations').value;
    expect(gap).toMatchObject({ enclosure_name: '[redacted-path]', gaps: [{ check: '[redacted-path]' }] });
    expect(result.projectionText).not.toContain(label);
    expect(result.projectionText).toContain('America/Sao_Paulo');
    value.items[0].enclosure_name = 'Gecko/Frog';
    value.items[0].probe_label = "Gaia's Cloud Forest";
    expect(project({ snapshot: value }).evidenceMap.get('F-02').value)
      .toMatchObject({ enclosure_name: 'Gecko/Frog', probe_label: "Gaia's Cloud Forest" });
  });

  test.each([['above', 'above_target_by'], ['below', 'below_target_by']])('frames %s exceedance', (direction, expected) => {
    const value = snapshot(); value.items[0].direction = direction;
    expect(project({ snapshot: value }).evidenceMap.get('F-02').value.exceedance_direction).toBe(expected);
  });
});
