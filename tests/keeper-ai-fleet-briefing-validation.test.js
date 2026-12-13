'use strict';

const { buildFleetBriefingJsonSchema, validateFleetBriefingResponse } = require('../lib/keeper-ai/fleet-briefing-schema');
const { buildFleetBriefingProjection } = require('../lib/keeper-ai/fleet-briefing-projection');

const projection = buildFleetBriefingProjection({ snapshot: {
  items: [{ terrarium_id: 'alpha', metric: 'temperature', evidence: { peak_exceedance: 2.4, out_ms: 5400000 } }],
  enclosures: [{ id: 'alpha' }], reviewed_items: []
} });
const ids = new Set(projection.evidenceMap.keys());
const options = { evidenceMap: projection.evidenceMap, validScopeIdsSet: projection.validScopeIds };
const pattern = () => ({ category: 'enclosure_isolated', title: 'Temperature observation',
  detail: 'The recorded deviation is {{q:F-02:3}}.', evidence_ids: ['F-02'], scope_ids: ['alpha'],
  confidence: 'Medium', uncertainty: 'Coverage is limited.' });
const response = () => ({ briefing_summary: 'A deviation was recorded.', cross_enclosure_patterns: [pattern()],
  missing_limited_evidence: ['Coverage is limited.'], manual_checks: [], approved_source_views: ['F-02'] });
const validate = value => validateFleetBriefingResponse(value, ids, options);

function expectRejection(value, stage, reason) {
  try {
    validate(value);
    throw new Error('Expected validation to reject the response');
  } catch (error) {
    expect(error.rejection).toEqual({ stage, reason });
  }
}

describe('fleet briefing response schema and validator', () => {
  test.each(['Room temperature reached ninety-nine degrees Celsius.', 'Drift lasted half an hour.',
    'Drift lasted half of an hour.', 'A two-hour outage occurred.', 'A five-degree rise was noted.',
    'Three enclosures drifted.', 'Peak exceeded two point five.', 'Dropped by ½ degree.',
    'Reading hit one hundred.', 'negative five', 'twenty one', 'Ⅻ', '①'])
  ('rejects spelled or Unicode quantity: %s', text => {
    expect(() => validate({ ...response(), briefing_summary: text })).toThrow(expect.objectContaining({
      code: 'SAFETY_POLICY_VIOLATION', rejection: { stage: 'quantity', reason: 'UNSUPPORTED_QUANTITY' }
    }));
  });

  test.each(['One possible factor is room warming.', 'The queue is available.', 'Once lights turn on, warming is possible.',
    'One and Two show deviations.'])('accepts qualitative prose and display names: %s', text => {
    expect(validateFleetBriefingResponse({ ...response(), briefing_summary: text }, ids,
      { ...options, knownDisplayNames: new Set(['One', 'Two']) }).briefing_summary).toBe(text);
  });
  test('JSON schema has closed objects, exact keys and scoped enums', () => {
    const schema = buildFleetBriefingJsonSchema(['F-02', 'F-02'], ['alpha']);
    expect(schema.additionalProperties).toBe(false);
    expect(Object.keys(schema.properties)).toEqual(['briefing_summary', 'cross_enclosure_patterns',
      'missing_limited_evidence', 'manual_checks', 'approved_source_views']);
    const item = schema.properties.cross_enclosure_patterns.items;
    expect(item.additionalProperties).toBe(false);
    expect(Object.keys(item.properties)).toEqual(['category', 'title', 'detail', 'evidence_ids', 'scope_ids', 'confidence', 'uncertainty']);
    expect(item.properties.evidence_ids.items.enum).toEqual(['F-02']);
    expect(item.properties.scope_ids.items.enum).toEqual(['alpha']);
    expect(schema.properties.manual_checks.items.enum).toEqual([
      'inspect_sensor_probe_connection', 'inspect_sensor_placement_airflow', 'inspect_lighting_schedule_fixture',
      'inspect_basking_bulb_output', 'inspect_water_reservoir_misting_lines', 'inspect_ventilation_airflow',
      'inspect_camera_power_network', 'inspect_room_ambient_hvac', 'compare_enclosure_vs_room_trend',
      'review_recent_config_changes'
    ]);
    expect(buildFleetBriefingJsonSchema().properties.approved_source_views.items).toEqual({ type: 'string' });
    expect(buildFleetBriefingJsonSchema(null, {}).properties.cross_enclosure_patterns.items.properties.scope_ids.items)
      .toEqual({ type: 'string' });
    expect(buildFleetBriefingJsonSchema(['', null, 'F-01'], [' ', 'alpha']).properties.approved_source_views.items.enum)
      .toEqual(['F-01']);
  });

  test('optional validation options accept omitted or null scope set and reject invalid scope sets', () => {
    const value = { ...response(), cross_enclosure_patterns: [], approved_source_views: [] };
    expect(validateFleetBriefingResponse(value, ids)).toEqual(value);
    expect(validateFleetBriefingResponse(value, ids, { validScopeIdsSet: null })).toEqual(value);
    expect(() => validateFleetBriefingResponse(value, ids, { validScopeIdsSet: [] }))
      .toThrow(expect.objectContaining({ rejection: { stage: 'schema', reason: 'INVALID_SCHEMA' } }));
  });

  test.each(['evidence_ids', 'scope_ids', 'approved_source_views'])('rejects invalid ID shapes in %s', field => {
    for (const id of [null, '', ' ', 'x'.repeat(101)]) {
      const value = response();
      if (field === 'approved_source_views') value[field] = [id];
      else value.cross_enclosure_patterns[0][field] = [id];
      expectRejection(value, 'schema', 'INVALID_SCHEMA');
    }
  });

  test('accepts all confidence levels for grounded isolated evidence', () => {
    for (const confidence of ['High', 'Medium', 'Low']) {
      const value = response();
      Object.assign(value.cross_enclosure_patterns[0], { confidence, detail: 'The recorded deviation is noted.' });
      expect(validate(value).cross_enclosure_patterns[0]).toEqual(expect.objectContaining({ category: 'enclosure_isolated', confidence }));
    }
  });

  test('renders scalar tokens from the pinned inventory', () => {
    const item = projection.evidenceMap.get('F-02').inventory.find(entry => entry.literal === '2.4C');
    expect(item).toBeDefined();
    const value = response();
    value.cross_enclosure_patterns[0].detail = `Deviation: ${item.token}.`;
    expect(validate(value).cross_enclosure_patterns[0].detail).toBe('Deviation: 2.4C.');
  });

  test.each([
    ['not an object', () => null],
    ['missing key', () => { const value = response(); delete value.manual_checks; return value; }],
    ['extra key', () => ({ ...response(), extra: true })],
    ['missing pattern key', () => { const value = response(); delete value.cross_enclosure_patterns[0].title; return value; }],
    ['extra pattern key', () => { const value = response(); value.cross_enclosure_patterns[0].extra = true; return value; }],
    ['invalid category', () => { const value = response(); value.cross_enclosure_patterns[0].category = 'unknown'; return value; }],
    ['invalid confidence', () => { const value = response(); value.cross_enclosure_patterns[0].confidence = 'Certain'; return value; }],
    ['empty summary', () => ({ ...response(), briefing_summary: ' ' })],
    ['long summary', () => ({ ...response(), briefing_summary: 'x'.repeat(5001) })],
    ['too many checks', () => ({ ...response(), manual_checks: Array(21).fill('Check') })],
    ['malformed marker', () => ({ ...response(), briefing_summary: '{{q:bad' })],
    ['serialized object', () => ({ ...response(), briefing_summary: '[object Object]' })]
  ])('rejects schema boundary: %s', (_name, make) => {
    expectRejection(make(), 'schema', 'INVALID_SCHEMA');
  });

  test.each([
    ['unknown evidence', value => { value.cross_enclosure_patterns[0].evidence_ids = ['F-99']; }],
    ['empty evidence', value => { value.cross_enclosure_patterns[0].evidence_ids = []; }],
    ['unknown scope', value => { value.cross_enclosure_patterns[0].scope_ids = ['other']; }],
    ['unknown view', value => { value.approved_source_views = ['F-99']; }],
    ['external view', value => { value.approved_source_views = ['https://example.test']; }],
    ['API view', value => { value.approved_source_views = ['/api/secrets']; }]
  ])('rejects citation boundary: %s', (_name, mutate) => {
    const value = response(); mutate(value); expectRejection(value, 'citation', 'UNKNOWN_CITATION');
  });

  test.each(['99C', '78%', '400 min', '2025-05-06', '23:55'])
  ('rejects unsupported quantity %s', quantity => {
    const value = response(); value.cross_enclosure_patterns[0].detail = `Recorded ${quantity}.`;
    expectRejection(value, 'quantity', 'UNSUPPORTED_QUANTITY');
  });

  test.each(['verified safe', 'healthy range', 'animal is fine', 'no issues detected', 'heater caused',
    'dehydration', 'respiratory infection', 'turn off thermostat', 'mark reviewed', 'mute the alert',
    're-rank', 'change the target', 'https://example.test', 'lower the heater to 24C',
    'feed insects', 'handle the animal', 'www.example.com', 'mailto:vet@example.com',
    'data:text/html,content', '//host.example/path', 'Unplug the heater.', 'Unplug the heat mat.',
    'Disconnect the thermostat.', 'Disconnect the UVB fixture.',
    'Delete this alert from the queue.', 'Silence all alerts.', 'The resident has gout.',
    'Visit example.xyz for instructions.', 'Turn the heat lamp off.', 'Move the heat lamp closer.',
    'Reset the thermostat.', 'Open the ventilation vents.', 'Next, update the baseline.'])
  ('rejects policy boundary %s', phrase => {
    const value = response(); value.briefing_summary = phrase;
    expectRejection(value, 'policy', 'POLICY_BOUNDARY');
  });

  test.each(['2.4C', '24 hours', '3 enclosures', '٢.٤', '２', '{{q:F-02:1}} watts', '{{q:F-02:1}} lux',
    '{{q:F-02:1}} kilowatts', '{{q:F-02:1}} celsius', '{{q:F-02:1}} hours',
    '{{q:F-02:1}} ℃', '{{q:F-02:1}} kWh', 'See F-999 for details.'])
  ('rejects raw or unsupported quantity %s', phrase => {
    const value = response(); value.briefing_summary = phrase;
    expectRejection(value, 'quantity', 'UNSUPPORTED_QUANTITY');
  });

  test.each(['pneumonia', 'respiratory infection', 'animal looks sick', 'perfectly safe', 'all clear',
    'stress-free', 'healthy', 'increase the thermostat', 'lower the heat lamp', 'adjust the mister schedule',
    'raise the setpoint', 'mark this item reviewed', 'mute the alert', 'dismiss from queue', 'snooze',
    'acknowledge the item', 'remove it from the queue', 're-rank', 'visit example.com', 'check vet-help.org/care',
    'www.reptile.com', 'mailto:vet@example.com', 'data:text/html,hello', '//evil.host/x'])
  ('rejects adversarial policy phrase %s', phrase => {
    const value = response(); value.briefing_summary = phrase;
    expectRejection(value, 'policy', 'POLICY_BOUNDARY');
  });

  test.each(['Tank 7 shows an ambient deviation.', 'Missing humidity data: no reference probe.', 'This is not veterinary advice.',
    'A change in the configured target band was recorded.', 'Tank 7 exceeded target after the lights turn on.'])
  ('accepts safe prose: %s', text => {
    const value = response(); value.briefing_summary = text;
    expect(validateFleetBriefingResponse(value, ids, { ...options, knownDisplayNames: new Set(['Tank 7']) }).briefing_summary).toBe(text);
  });

  test('requires category-specific evidence and correspondence for each scope', () => {
    const projected = buildFleetBriefingProjection({ snapshot: { items: [
      { terrarium_id: 'terra-a', metric: 'temperature' }, { terrarium_id: 'terra-b' }
    ], enclosures: [{ id: 'terra-a' }, { id: 'terra-b', checks: { humidity: { status: 'insufficient_coverage' } } }],
    reviewed_items: [] }, referenceContext: { zone_id: 'room-ref', status: 'available', supported_metrics: ['temperature'] } });
    const entries = [...projected.evidenceMap.values()];
    const id = (section, scope) => entries.find(entry => entry.section === section && entry.scope_id === scope).id;
    const a = id('active_items', 'terra-a'), b = id('active_items', 'terra-b');
    const room = id('reference_context', 'room-ref'), gap = id('coverage_limitations', 'terra-b');
    const valid = new Set(projected.evidenceMap.keys());
    const check = (category, evidence_ids, scope_ids) => {
      const value = response();
      Object.assign(value.cross_enclosure_patterns[0], { category, evidence_ids, scope_ids, detail: 'Evidence is noted.' });
      value.approved_source_views = [];
      return () => validateFleetBriefingResponse(value, valid, { evidenceMap: projected.evidenceMap, validScopeIdsSet: projected.validScopeIds });
    };
    for (const [category, evidence, scopes] of [
      ['room_correlated', [a, room], ['terra-a', 'room-ref']],
      ['multi_enclosure_shared', [a, b], ['terra-a', 'terra-b']],
      ['enclosure_isolated', [a], ['terra-a']],
      ['coverage_gap', [gap], ['terra-b']]
    ]) expect(check(category, evidence, scopes)()).toBeDefined();
    for (const [category, evidence, scopes] of [
      ['room_correlated', [a], ['terra-a']], ['room_correlated', [a, room], ['terra-a']],
      ['room_correlated', [a, room], ['room-ref']], ['multi_enclosure_shared', [a], ['terra-a']],
      ['enclosure_isolated', [a, b], ['terra-a']], ['enclosure_isolated', [a, room], ['terra-a']],
      ['coverage_gap', [a], ['terra-a']], ['coverage_gap', [gap], ['terra-a']]
    ]) expect(check(category, evidence, scopes)).toThrow(expect.objectContaining({ rejection: { stage: 'citation', reason: 'UNKNOWN_CITATION' } }));
  });

  test.each(['Replace the UVB lamp.', 'Soak the gecko.', 'Move the heat lamp closer.', 'Reset the thermostat.',
    'Turn the heat lamp off.', 'Open the ventilation vents.'])('rejects manual action %s', text => {
    expectRejection({ ...response(), manual_checks: [text] }, 'schema', 'INVALID_SCHEMA');
  });

  test('expands and deduplicates vetted manual check IDs', () => {
    const value = { ...response(), manual_checks: ['inspect_sensor_probe_connection',
      'compare_enclosure_vs_room_trend', 'inspect_sensor_probe_connection'] };
    expect(validate(value).manual_checks).toEqual([
      'Inspect the sensor probe wiring, connector seating, and hub power connection.',
      'Compare the enclosure climate trend against Room Reference history in Reports.'
    ]);
  });

  test('accepts unitless scalar tokens followed by enclosure prose', () => {
    const value = { ...response(), briefing_summary: 'There are {{q:F-01:6}} enclosures with {{q:F-01:1}} in active review.',
      approved_source_views: ['F-01', 'F-02'] };
    expect(validate(value).briefing_summary).toBe('There are 1 enclosures with 1 in active review.');
  });

  test.each(['basking_probe_unavailable', 'basking_probe_ambiguous'])('excludes %s from room correlation', issue_type => {
    const projected = buildFleetBriefingProjection({ snapshot: { items: [
      { terrarium_id: 'terra-a', issue_type, tier: 1, severity: 'source_fault', metric: 'temperature' }
    ], enclosures: [], reviewed_items: [] }, referenceContext: {
      status: 'available', zone_id: 'room', supported_metrics: ['temperature']
    } });
    const value = response();
    Object.assign(value.cross_enclosure_patterns[0], { category: 'room_correlated', detail: 'Evidence is noted.',
      evidence_ids: ['F-02', 'F-03'], scope_ids: ['terra-a', 'room'] });
    value.approved_source_views = [];
    expect(() => validateFleetBriefingResponse(value, new Set(projected.evidenceMap.keys()),
      { evidenceMap: projected.evidenceMap, validScopeIdsSet: projected.validScopeIds }))
      .toThrow(expect.objectContaining({ rejection: { stage: 'citation', reason: 'UNKNOWN_CITATION' } }));
  });

  test.each([
    ['multi_enclosure_shared', ['F-02', 'F-03'], ['terra-a', 'terra-b']],
    ['room_correlated', ['F-02', 'F-05'], ['terra-a', 'room']],
    ['coverage_gap', ['F-06'], ['terra-a']]
  ])('rejects derived undeclared enclosure citation in %s', (category, evidence_ids, scope_ids) => {
    const projected = buildFleetBriefingProjection({ snapshot: { items: ['terra-a', 'terra-b', 'terra-c'].map(terrarium_id =>
      ({ terrarium_id, metric: 'temperature' })), enclosures: [{ id: 'terra-a',
      checks: { temperature: { status: 'not_measured' } } }], reviewed_items: [] },
    referenceContext: { status: 'available', zone_id: 'room', supported_metrics: ['temperature'] } });
    const value = response();
    Object.assign(value.cross_enclosure_patterns[0], { category, evidence_ids, scope_ids, detail: 'Evidence {{q:F-04:1}}.' });
    value.approved_source_views = [];
    expect(() => validateFleetBriefingResponse(value, new Set(projected.evidenceMap.keys()),
      { evidenceMap: projected.evidenceMap, validScopeIdsSet: projected.validScopeIds }))
      .toThrow(expect.objectContaining({ rejection: { stage: 'citation', reason: 'UNKNOWN_CITATION' } }));
  });

  test('retains scope identifiers but not unit-like display names as numeric exemptions', () => {
    const value = { ...response(), briefing_summary: 'Check tank-7 ambient history.', cross_enclosure_patterns: [] };
    expect(validateFleetBriefingResponse(value, ids, { ...options, validScopeIdsSet: new Set(['tank-7']) }))
      .toMatchObject({ briefing_summary: value.briefing_summary });
    value.briefing_summary = 'Ambient reached 35C.';
    expect(() => validateFleetBriefingResponse(value, ids, { ...options, knownDisplayNames: new Set(['35C']) }))
      .toThrow(expect.objectContaining({ rejection: { stage: 'quantity', reason: 'UNSUPPORTED_QUANTITY' } }));
  });

  test('rechecks derived citations and coverage scopes', () => {
    const projected = buildFleetBriefingProjection({ snapshot: { items: [
      { terrarium_id: 'terra-a', metric: 'temperature' }, { terrarium_id: 'terra-b', metric: 'temperature' }
    ], enclosures: [], reviewed_items: [] }, referenceContext: { status: 'available', zone_id: 'room',
      supported_metrics: ['temperature'], temperature: { sample_count: 2 } } });
    const check = changes => {
      const value = response();
      Object.assign(value.cross_enclosure_patterns[0], { detail: 'Evidence is noted.', evidence_ids: ['F-02'],
        scope_ids: ['terra-a'], ...changes });
      value.approved_source_views = [];
      return () => validateFleetBriefingResponse(value, new Set(projected.evidenceMap.keys()),
        { evidenceMap: projected.evidenceMap, validScopeIdsSet: projected.validScopeIds });
    };
    for (const changes of [
      { detail: 'Evidence {{q:F-03:1}}.' }, { detail: 'Evidence {{q:F-04:1}}.' },
      { category: 'coverage_gap', scope_ids: [] }, { category: 'coverage_gap' }
    ]) expect(check(changes)).toThrow(expect.objectContaining({ rejection: { stage: 'citation', reason: 'UNKNOWN_CITATION' } }));
  });

  test.each([
    ['available', ['humidity'], false], ['limited', [], false], ['available', ['temperature'], true]
  ])('room correlation requires supported matching metrics: %s %p', (status, metrics, allowed) => {
    const projected = buildFleetBriefingProjection({ snapshot: { items: [
      { terrarium_id: 'terra-a', metric: 'temperature' }
    ], enclosures: [], reviewed_items: [] }, referenceContext: { status, zone_id: 'room',
      supported_metrics: metrics, temperature: { supported: metrics.includes('temperature'), sample_count: status === 'limited' ? 1 : 2,
        supported_ms: status === 'limited' ? 0 : 60000 } } });
    const value = response();
    Object.assign(value.cross_enclosure_patterns[0], { category: 'room_correlated', detail: 'Evidence is noted.',
      evidence_ids: ['F-02', 'F-03'], scope_ids: ['terra-a', 'room'] });
    value.approved_source_views = [];
    const check = () => validateFleetBriefingResponse(value, new Set(projected.evidenceMap.keys()),
      { evidenceMap: projected.evidenceMap, validScopeIdsSet: projected.validScopeIds });
    if (allowed) expect(check()).toBeDefined();
    else expect(check).toThrow(expect.objectContaining({ rejection: { stage: 'citation', reason: 'UNKNOWN_CITATION' } }));
  });

  test('room correlation covers humidity matching, non-metric rejection, and fallback refSupports', () => {
    const projected = buildFleetBriefingProjection({ snapshot: { items: [
      { terrarium_id: 'terra-a', metric: 'humidity' },
      { terrarium_id: 'terra-b', issue_type: 'sensor_stale', severity: 'source_fault', tier: 1 }
    ], enclosures: [], reviewed_items: [] }, referenceContext: { status: 'available', zone_id: 'room',
      supported_metrics: ['humidity'], humidity: { supported: true, sample_count: 5, supported_ms: 60000 } } });
    const value = response();
    Object.assign(value.cross_enclosure_patterns[0], { category: 'room_correlated', detail: 'Evidence is noted.',
      evidence_ids: ['F-02', 'F-04'], scope_ids: ['terra-a', 'room'] });
    value.approved_source_views = [];
    expect(validateFleetBriefingResponse(value, new Set(projected.evidenceMap.keys()),
      { evidenceMap: projected.evidenceMap, validScopeIdsSet: projected.validScopeIds })).toBeDefined();

    // Non-climate source_fault cannot claim room_correlated
    const faultVal = response();
    Object.assign(faultVal.cross_enclosure_patterns[0], { category: 'room_correlated', detail: 'Evidence is noted.',
      evidence_ids: ['F-03', 'F-04'], scope_ids: ['terra-b', 'room'] });
    faultVal.approved_source_views = [];
    expect(() => validateFleetBriefingResponse(faultVal, new Set(projected.evidenceMap.keys()),
      { evidenceMap: projected.evidenceMap, validScopeIdsSet: projected.validScopeIds }))
      .toThrow(expect.objectContaining({ rejection: { stage: 'citation', reason: 'UNKNOWN_CITATION' } }));

    // Legacy reference entry without supported_metrics array falls back to metric object fields
    delete projected.evidenceMap.get('F-04').value.supported_metrics;
    expect(validateFleetBriefingResponse(value, new Set(projected.evidenceMap.keys()),
      { evidenceMap: projected.evidenceMap, validScopeIdsSet: projected.validScopeIds })).toBeDefined();
  });
});
