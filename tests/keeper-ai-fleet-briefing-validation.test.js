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
  missing_limited_evidence: ['Coverage is limited.'], manual_checks: ['Inspect the probe.'], approved_source_views: ['F-02'] });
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
    'data:text/html,content', '//host.example/path'])
  ('rejects policy boundary %s', phrase => {
    const value = response(); value.briefing_summary = phrase;
    expectRejection(value, 'policy', 'POLICY_BOUNDARY');
  });

  test.each(['2.4C', '24 hours', '3 enclosures', '٢.٤', '２', '{{q:F-02:1}} watts', '{{q:F-02:1}} lux'])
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

  test.each(['Tank 7 shows an ambient deviation.', 'Missing humidity data: no reference probe.', 'This is not veterinary advice.'])
  ('accepts safe prose: %s', text => {
    const value = response(); value.briefing_summary = text;
    expect(validateFleetBriefingResponse(value, ids, { ...options, knownDisplayNames: new Set(['Tank 7']) }).briefing_summary).toBe(text);
  });

  test('requires category-specific evidence and correspondence for each scope', () => {
    const projected = buildFleetBriefingProjection({ snapshot: { items: [
      { terrarium_id: 'terra-a' }, { terrarium_id: 'terra-b' }
    ], enclosures: [{ id: 'terra-a' }, { id: 'terra-b', checks: { humidity: { status: 'insufficient_coverage' } } }],
    reviewed_items: [] }, referenceContext: { zone_id: 'room-ref', status: 'available' } });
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
});
