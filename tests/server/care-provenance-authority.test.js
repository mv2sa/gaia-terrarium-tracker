'use strict';

process.env.EVERGREEN_CUTOVER = '1';
const { path, fs, app, request, installServerTestHooks } = require('./helpers');
const { contextEpoch } = require('../../lib/occupancy-authority');
const { fingerprintCareSheet } = require('../../lib/care-profile-provenance');

describe('production authority care provenance', () => {
  const root = process.env.NOTES_DIR;
  const primaryDir = path.join(root, 'primary');
  const secondaryDir = path.join(root, 'secondary');
  installServerTestHooks({ primaryDir, photosDir: path.join(primaryDir, 'photos'),
    secondaryPhotosDir: path.join(secondaryDir, 'photos'), obsDir: path.join(primaryDir, 'observations'),
    secondaryObsDir: path.join(secondaryDir, 'observations'), stagingDir: path.join(root, 'staging_photos') });
  const file = path.join(primaryDir, 'enclosure_baseline.json');
  const sheet = 'Care α';
  const metadata = () => ({
    version: 1, species: 'Gecko', provider: 'openai', model: 'gpt-5.4-mini', model_version: null,
    generated_at: '2026-01-02T03:04:05.000Z', contract_version: 'keeper-ai-care-v2',
    source_policy_version: 'keeper-care-sources-v1', text_basis: 'care-sheet-v1',
    content_sha256: fingerprintCareSheet(sheet),
    sources: [{ id: 'O1', title: 'Resource', url: 'https://example.org/?keywords=gecko&author=keeper' }],
    citations: [{ start_byte: 0, end_byte: Buffer.byteLength(sheet), source_ids: ['O1'] }]
  });
  function seed(provenance = metadata()) {
    const authority = { schema_version: 1, installation_timezone: 'UTC',
      residents: [{ id: 'resident', species: 'Gecko', active: true, care_profile_id: 'profile' }],
      primary_resident_id: 'resident', periods: [{ resident_id: 'resident', start_at: '2026-01-01T00:00:00Z', end_at: null }],
      provenance: { source: 'test' },
      care_profiles: [{ id: 'profile', species: 'Gecko', care_sheet: sheet, research_provenance: provenance }] };
    authority.context_epoch = contextEpoch(authority);
    fs.writeFileSync(file, JSON.stringify(authority));
  }
  const load = () => request(app).get('/api/baseline?terrarium=primary');
  const save = async body => request(app).post('/api/baseline?terrarium=primary')
    .set('X-Baseline-Revision', (await load()).headers['x-baseline-revision']).send(body);

  function seedLinkedSheet() {
    seed();
    const data = JSON.parse(fs.readFileSync(file));
    data.care_sheet = sheet;
    data.care_profiles[0].extension = { original: true };
    data.care_profiles.push({ id: 'sibling', species: 'Other', care_sheet: 'Other guidance' });
    data.context_epoch = contextEpoch(data);
    fs.writeFileSync(file, JSON.stringify(data));
    return data;
  }

  test.each(['Updated keeper guidance', ''])('a sheet-only edit %j keeps the alias, profile, read and later detach consistent', async text => {
    const original = seedLinkedSheet();
    const result = await save({ care_sheet: text });
    expect(result.status).toBe(200);
    const fresh = await load().expect(200);
    for (const doc of [result.body.data, JSON.parse(fs.readFileSync(file)), fresh.body.data]) {
      expect(doc.care_sheet).toBe(text);
      expect(doc.care_profiles[0]).toMatchObject({ id: 'profile', care_sheet: text, extension: { original: true } });
      expect(doc.care_profiles[0].research_provenance?.citations || []).toEqual([]);
      expect(doc.care_profiles[1]).toEqual(original.care_profiles[1]);
    }
    const detached = await request(app).delete('/api/residents/resident/care-profile?terrarium=primary')
      .send({ confirmed: true, profile_id: 'profile', context_epoch: fresh.body.data.context_epoch });
    expect(detached.status).toBe(200);
    const persisted = JSON.parse(fs.readFileSync(file));
    expect(persisted.care_sheet).toBe('');
    expect(persisted.care_profiles[0].care_sheet).toBe(text);
    expect(persisted.residents[0].care_profile_id).toBe('');
  });

  test('conflicting explicit copies are refused; an unrelated profile edit does not suppress the primary alias edit', async () => {
    const original = seedLinkedSheet();
    const conflict = await save({ care_sheet: 'Alias edit', care_profiles: [{ id: 'profile', care_sheet: 'Profile edit' }] });
    expect(conflict.status).toBe(409);
    expect(conflict.body.reason).toBe('care_sheet_divergence');
    expect(JSON.parse(fs.readFileSync(file))).toEqual(original);
    const saved = await save({ care_sheet: 'Alias edit', care_profiles: [{ id: 'sibling', common_name: 'Another' }] });
    expect(saved.status).toBe(200);
    expect((await load()).body.data.care_profiles).toMatchObject([
      { id: 'profile', care_sheet: 'Alias edit' }, { ...original.care_profiles[1], common_name: 'Another' }
    ]);
  });

  test.each([true, false])('authority Save detaches edits with metadata supplied=%s', async supplied => {
    seed();
    const profile = { id: 'profile', species: 'Gecko', care_sheet: 'Updated keeper guidance',
      ...(supplied ? { research_provenance: metadata() } : {}) };
    expect((await save({ care_profiles: [profile] })).status).toBe(200);
    const stored = JSON.parse(fs.readFileSync(file)).care_profiles[0].research_provenance;
    expect(stored.content_sha256).toBe(fingerprintCareSheet(sheet));
    expect(stored.citations).toEqual([]);
    expect((await load()).body.data.care_profiles[0].research_provenance).toEqual(stored);
  });

  test('authority Save preserves canonical spans and removes explicit null', async () => {
    seed();
    expect((await save({ care_profiles: [{ id: 'profile', care_sheet: '  Care α  ' }] })).status).toBe(200);
    const stored = JSON.parse(fs.readFileSync(file));
    expect(stored.care_profiles[0].care_sheet).toBe(sheet);
    expect(stored.care_profiles[0].research_provenance).toEqual(metadata());
    expect((await save({ care_profiles: [{ id: 'profile', research_provenance: null }] })).status).toBe(200);
    expect(JSON.parse(fs.readFileSync(file)).care_profiles[0]).not.toHaveProperty('research_provenance');
  });

  test('authority reads withhold invalid restored metadata without rewriting the source', async () => {
    seed({ ...metadata(), raw_response: 'not provenance' });
    const before = fs.readFileSync(file);
    const loaded = await load();
    expect(loaded.status).toBe(200);
    expect(loaded.body.data.care_profiles[0].care_sheet).toBe(sheet);
    expect(loaded.body.data.care_profiles[0]).not.toHaveProperty('research_provenance');
    expect(fs.readFileSync(file)).toEqual(before);
  });

  test('origin and malformed-body refusals precede parsing or persistent mutation', async () => {
    seed();
    const before = fs.readFileSync(file);
    const crossOrigin = await request(app).post('/api/baseline?terrarium=primary')
      .set('Origin', 'https://different.invalid').set('Content-Type', 'application/json').send('invalid JSON');
    expect(crossOrigin.status).toBe(403);
    const malformed = await request(app).post('/api/baseline?terrarium=primary')
      .set('Content-Type', 'application/json').send('private-sentinel invalid JSON');
    expect(malformed.status).toBe(400);
    expect(malformed.body).toEqual({ code: 'BASELINE_BODY_INVALID' });
    expect(malformed.text).not.toContain('private-sentinel');
    expect(fs.readFileSync(file)).toEqual(before);
  });
});
