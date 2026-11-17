'use strict';

const { BASELINE_SAVE_BODY_LIMIT, isBaselineSave } = require('../lib/create-app');
const { fingerprintCareSheet, normalizeResearchProvenance } = require('../lib/care-profile-provenance');

test('body envelope is bounded and parser selection is only ordinary baseline POST', () => {
  expect(BASELINE_SAVE_BODY_LIMIT).toBe('16mb');
  expect(isBaselineSave({ method: 'POST', path: '/api/baseline' })).toBe(true);
  expect(isBaselineSave({ method: 'POST', path: '/api/baseline/' })).toBe(true);
  for (const request of [
    { method: 'GET', path: '/api/baseline' },
    { method: 'PUT', path: '/api/baseline' },
    { method: 'POST', path: '/api/reports' },
    { method: 'POST', path: '/api/baseline/other' }
  ]) expect(isBaselineSave(request)).toBe(false);
});

test('supported complete baseline with 2MiB native care and escaping fits the finite envelope', () => {
  // Deliberately conservative decoded content: even control-character JSON escaping
  // remains bounded, rather than measuring only two-byte characters.
  const sheet = `Guidance ${'\u0001'.repeat(2 * 1024 * 1024 - 9)}`;
  const provenance = {
    version: 1, species: 'Generic species', provider: 'google', model: 'synthetic-model', model_version: null,
    generated_at: '2026-01-02T03:04:05.000Z', contract_version: 'keeper-ai-care-v2',
    source_policy_version: 'keeper-care-sources-v1', text_basis: 'care-sheet-v1',
    content_sha256: fingerprintCareSheet(sheet),
    sources: [{ id: 'source', title: 'Resource', url: 'https://example.org' }],
    citations: [{ start_byte: 0, end_byte: 8, source_ids: ['source'] }]
  };
  expect(normalizeResearchProvenance(provenance, { sheet, species: 'Generic species' })).toEqual(provenance);
  const baseline = {
    residents: [{ id: 'resident', species: 'Generic species', active: true }],
    care_profiles: [{ id: 'profile', species: 'Generic species', care_sheet: sheet,
      research_provenance: provenance }],
    schedules: { main_lights: [], uvb_lights: { timer: [] }, fogger: [], mist_king: [], ventilation: { timer: [] } },
    environment_targets: {}, enclosure: {}, soil: {}, plants: {}, cleanup_crew: {}
  };
  const bytes = Buffer.byteLength(JSON.stringify(baseline));
  expect(Buffer.byteLength(baseline.care_profiles[0].care_sheet)).toBe(2 * 1024 * 1024);
  expect(bytes).toBeLessThan(16 * 1024 * 1024);
});
