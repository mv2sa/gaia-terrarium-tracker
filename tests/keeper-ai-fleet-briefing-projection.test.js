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
  test('hash is canonical and includes all snapshot evidence and reference context', () => {
    const value = snapshot();
    const hash = computeFleetSnapshotHash(value, { status: 'available', zone_id: 'room' });
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
    expect(computeFleetSnapshotHash({ ...value, counts: { total_active: 1 }, window: {
      end_at: value.window.end_at, start_at: value.window.start_at
    } }, { zone_id: 'room', status: 'available' })).toBe(hash);
    for (const key of ['items', 'enclosures', 'reviewed_items']) {
      expect(computeFleetSnapshotHash({ ...value, [key]: [] }, { status: 'available', zone_id: 'room' })).not.toBe(hash);
    }
    expect(computeFleetSnapshotHash(value, { status: 'unavailable' })).not.toBe(hash);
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
    expect(entries.find(entry => entry.section === 'reviewed_items'))
      .toEqual(expect.objectContaining({ source_view: expect.objectContaining({ kind: 'fleet_queue' }),
        value: expect.objectContaining({ reviewed_at: '2026-01-01T12:00:00Z' }) }));
    expect(result.projectionText).toMatch(/reviewed_at.*@/);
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
});
