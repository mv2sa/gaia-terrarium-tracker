'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const authorityApi = require('../lib/occupancy-authority');
const lifecycle = require('../lib/resident-lifecycle');
const { createBaselineService } = require('../lib/services/baseline');

const OP = '123e4567-e89b-42d3-a456-426614174000';
const NOW = '2026-08-10T12:00:00Z';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ev-01b-review-'));
const tPaths = { terrariumId: 'review', observationsDir: path.join(root, 'observations'), baselineJsonFile: path.join(root, 'baseline.json') };

function authority() {
  const value = authorityApi.createOccupancyAuthority({ installationTimezone: 'Etc/UTC', baseline: {
    residents: [{ id: 'gaia', name: 'Gaia', species: 'Gecko', active: true }], primary_resident_id: 'gaia',
    periods: [{ resident_id: 'gaia', start_at: '2026-01-01T00:00:00Z', end_at: null, primary: true }]
  }});
  value.context_epoch = authorityApi.contextEpoch(value); return value;
}

function baselineDeps(overrides = {}) {
  return {
    fs, getTerrariumPaths: id => ({ terrariumId: id, terrarium: {}, baselineJsonFile: tPaths.baselineJsonFile, baselineFile: path.join(root, 'baseline.md') }),
    defaultGeneralInstructions: '', normalizeBaselineResidents: x => x, normalizeBaselineEnclosure: x => x || {},
    normalizeCareProfile: x => ({ id: x.id || 'p', ...x }), normalizeCareReconciliationAcceptances: x => x || [],
    pruneCareReconciliationAcceptances: x => x, buildCareReconciliation: () => null, careProfileForSpecies: () => null,
    slugifyResidentId: x => x, sanitizeEnvironmentTargets: x => x, formatDisplayRangeForParameter: () => '',
    formatScheduleEntry: () => '', cameraLocationLabel: x => x, persistBaseline: jest.fn(), ...overrides
  };
}

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

test('historical compatibility attribution preserves evidence-time resident identity', () => {
  const value = authority();
  expect(authorityApi.compatibilityResidentAttribution(value, { resident_sighted: true, image_time: NOW }).resident_attribution.resident_id).toBe('gaia');
  expect(authorityApi.compatibilityResidentAttribution(value, { resident_confirmed: true, image_time: NOW, resident: { name: 'Ignored' } })).toEqual(expect.any(Object));
});

test('lifecycle rejects backdated segments and invalid derived authority', () => {
  const created = lifecycle.transition(authority(), 'create', { operation_id: OP, primary: true, resident: { id: 'fern', name: 'Fern', species: 'Skink' } }, NOW);
  expect(() => lifecycle.transition(created, 'create', { operation_id: OP, primary: true, resident: { id: 'moss', name: 'Moss', species: 'Skink' }, arrival_date: '2026-01-01' }, NOW)).toThrow('segment must open after');
});

test('baseline merge preserves trusted recognition namespaces over forged objects and scalars', () => {
  const current = authority();
  current.residents[0].reference_photo_scores = { head: { overall: 80, recognition_namespace: 'trusted' } };
  current.context_epoch = authorityApi.contextEpoch(current);
  fs.mkdirSync(root, { recursive: true }); fs.writeFileSync(tPaths.baselineJsonFile, JSON.stringify(current));
  const service = createBaselineService(baselineDeps());
  const object = service.mergeAuthority(tPaths, fs, { residents: [{ id: 'gaia', active: true, reference_photo_scores: { head: { overall: 1, recognition_namespace: 'forged' } } }] }).authority;
  expect(object.residents[0].reference_photo_scores.head.recognition_namespace).toBe('trusted');
  const scalar = service.mergeAuthority(tPaths, fs, { residents: [{ id: 'gaia', active: true, reference_photo_scores: { head: 3 } }] }).authority;
  expect(scalar.residents[0].reference_photo_scores.head).toEqual({ recognition_namespace: 'trusted' });
  delete current.residents[0].reference_photo_scores.head.recognition_namespace;
  current.context_epoch = authorityApi.contextEpoch(current);
  fs.writeFileSync(tPaths.baselineJsonFile, JSON.stringify(current));
  const unscoped = service.mergeAuthority(tPaths, fs, { residents: [{ id: 'gaia', active: true, reference_photo_scores: { head: { overall: 2, recognition_namespace: 'forged' } } }] }).authority;
  expect(unscoped.residents[0].reference_photo_scores.head.recognition_namespace).toBeUndefined();

  current.residents[0].reference_photo_scores = { head: { overall: 80, recognition_namespace: 'trusted' }, body: { overall: 70 } };
  current.context_epoch = authorityApi.contextEpoch(current);
  fs.writeFileSync(tPaths.baselineJsonFile, JSON.stringify(current));
  const singular = service.mergeAuthority(tPaths, fs, { resident: { id: 'gaia', active: true, reference_photo_scores: {
    head: { overall: 1, recognition_namespace: 'forged' }, body: { overall: 2, recognition_namespace: 'forged' }
  } } }).authority;
  expect(singular.residents[0].reference_photo_scores.head.recognition_namespace).toBe('trusted');
  expect(singular.residents[0].reference_photo_scores.body.recognition_namespace).toBeUndefined();
  const scalarSingular = service.mergeAuthority(tPaths, fs, { resident: { id: 'gaia', active: true, reference_photo_scores: { head: 7 } } }).authority;
  expect(scalarSingular.residents[0].reference_photo_scores.head).toEqual({ recognition_namespace: 'trusted' });
});

test('derived lifecycle final validation rejects an injected invalid postcondition without resetting modules', () => {
  const validate = jest.fn().mockReturnValueOnce({ valid: true, errors: [] }).mockReturnValueOnce({ valid: false, errors: ['derived'] });
  expect(() => lifecycle.transition(authority(), 'archive', { operation_id: OP, resident_id: 'gaia', reason: 'other' }, NOW, validate))
    .toThrow('Derived lifecycle authority is invalid');
});
