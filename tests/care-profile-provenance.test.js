'use strict';

const {
  canonicalCareSheet, fingerprintCareSheet, normalizeResearchProvenance,
  provenanceForCurrentSheet, researchProvenanceFromResult
} = require('../lib/care-profile-provenance');

function metadata(sheet = 'Care α') {
  return {
    version: 1, species: 'Gecko', provider: 'google', model: 'model-x', model_version: null,
    generated_at: '2026-01-02T03:04:05.000Z', contract_version: 'keeper-ai-care-v2',
    source_policy_version: 'keeper-care-sources-v1', text_basis: 'care-sheet-v1',
    content_sha256: fingerprintCareSheet(sheet),
    sources: [{ id: 's1', title: 'Care resource', url: 'https://example.org/care' }],
    citations: [{ start_byte: 0, end_byte: Buffer.byteLength(sheet), source_ids: ['s1'] }]
  };
}

test('canonical hash and citations use trimmed UTF-8 bytes', () => {
  const raw = '  Care α  ';
  expect(canonicalCareSheet(raw)).toBe('Care α');
  const value = metadata('Care α');
  const normalized = normalizeResearchProvenance(value, { sheet: raw, species: 'Gecko' });
  expect(normalized.citations).toEqual([{ start_byte: 0, end_byte: 7, source_ids: ['s1'] }]);
  expect(normalized.content_sha256).toBe(fingerprintCareSheet('Care α'));
  expect(normalizeResearchProvenance(normalized, { sheet: raw, species: 'Gecko' })).toEqual(normalized);
});

test('rejects malformed bounds, duplicate ids, unknown properties, and unsafe URLs', () => {
  const invalid = [
    value => { value.citations[0].end_byte = 999; },
    value => { value.sources.push({ ...value.sources[0] }); },
    value => { value.extra = 'raw'; },
    value => { value.sources[0].url = 'https://localhost/private'; },
    value => { value.sources[0].url = 'https://example.org/?token=secret'; },
    value => { value.sources[0].url = 'http://example.org'; },
    value => { value.citations[0].start_byte = 5; value.citations[0].end_byte = 6; }
  ];
  for (const mutate of invalid) {
    const value = metadata();
    mutate(value);
    expect(normalizeResearchProvenance(value, { sheet: 'Care α', species: 'Gecko' })).toBeNull();
  }
});

test('content/species edits detach spans without changing origin hash and never infer qualification', () => {
  const source = normalizeResearchProvenance(metadata(), { sheet: 'Care α', species: 'Gecko' });
  const edited = provenanceForCurrentSheet(source, 'Edited', 'Gecko');
  expect(edited.content_sha256).toBe(source.content_sha256);
  expect(edited.citations).toEqual([]);
  expect(provenanceForCurrentSheet(source, 'Care α', 'Other').citations).toEqual([]);
  expect(source).not.toHaveProperty('qualified');
});

test('native result becomes bounded typed metadata', () => {
  const result = {
    content: 'Care α', species: 'Gecko',
    sources: [{ id: 's1', title: 'Care resource', uri: 'https://example.org/care' }],
    supports: [{ start_byte: 0, end_byte: 7, source_ids: ['s1'] }],
    provenance: { provider: 'Google', model: 'model-x', model_version: null, generated_at: '2026-01-02T03:04:05Z', contract_version: 'keeper-ai-care-v2' }
  };
  expect(researchProvenanceFromResult(result)).toMatchObject({ content_sha256: fingerprintCareSheet('Care α'), citations: result.supports });
  expect(researchProvenanceFromResult({ ...result, sources: [] })).toBeNull();
});

test('canonical provenance stays bound when surrounding whitespace is normalized by ordinary Save', () => {
  const value = metadata('Care α');
  expect(normalizeResearchProvenance(value, { sheet: '  Care α  ', species: 'Gecko' }))
    .toEqual(value);
});

test('native result offsets are remapped exactly once before canonical persistence', () => {
  const result = {
    content: '\n Care α \n', species: 'Gecko',
    sources: [{ id: 's1', title: 'Care resource', uri: 'https://example.org/?keywords=gecko&author=keeper' }],
    supports: [{ start_byte: 2, end_byte: 9, source_ids: ['s1'] }],
    provenance: { provider: 'Google', model: 'model-x', model_version: null,
      generated_at: '2026-01-02T03:04:05Z', contract_version: 'keeper-ai-care-v2' }
  };
  const value = researchProvenanceFromResult(result);
  expect(value.citations).toEqual([{ start_byte: 0, end_byte: 7, source_ids: ['s1'] }]);
  expect(normalizeResearchProvenance(value, { sheet: result.content, species: result.species })).toEqual(value);
  expect(researchProvenanceFromResult({ ...result,
    provenance: { ...result.provenance, contract_version: 'keeper-ai-care-v1' } })).toBeNull();
});

test.each(['https://localhost./', 'https://router.local./', 'https://x.home.arpa/', 'https://[::ffff:127.0.0.1]/',
  'https://example.org/#access_token=private', 'https://example.org/?X-Amz-Signature=private'])('withholds unsafe saved source %s', url => {
  const value = metadata();
  value.sources[0].url = url;
  expect(normalizeResearchProvenance(value, { sheet: 'Care α', species: 'Gecko' })).toBeNull();
});

test('citation inventory converts the full sheet only once, not once per citation', () => {
  const value = metadata();
  value.citations = Array.from({ length: 501 }, () => ({ start_byte: 0, end_byte: 7, source_ids: ['s1'] }));
  const spy = jest.spyOn(Buffer, 'from');
  try {
    expect(normalizeResearchProvenance(value, { sheet: 'Care α', species: 'Gecko' }).citations).toHaveLength(501);
    expect(spy.mock.calls.filter(args => args[0] === 'Care α')).toHaveLength(1);
  } finally { spy.mockRestore(); }
});
