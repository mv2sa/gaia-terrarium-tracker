'use strict';

process.env.EVERGREEN_CUTOVER = '1';
const { path, fs, app, request, installServerTestHooks } = require('./helpers');
const { contextEpoch } = require('../../lib/occupancy-authority');
const { transition } = require('../../lib/resident-lifecycle');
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

  function seedUnlinked(link) {
    seed();
    const data = JSON.parse(fs.readFileSync(file));
    delete data.care_profiles;
    if (link === undefined) delete data.residents[0].care_profile_id;
    else data.residents[0].care_profile_id = link;
    data.care_sheet = 'Original instructions';
    data.context_epoch = contextEpoch(data);
    fs.writeFileSync(file, JSON.stringify(data));
    return data;
  }

  const card = { id: 'keeper-42', species: 'Gecko', source: 'keeper', care_sheet: 'New instructions' };
  const destination = { id: 'other', species: 'Different', care_sheet: 'Other instructions' };

  test.each(['resident', 'former', 'absent'])('Markdown uses only a matching canonical primary alias (%s)', async id => {
    seed();
    const initial = JSON.parse(fs.readFileSync(file));
    initial.residents[0].care_overrides = { health_notes: 'Current health' };
    initial.resident = { ...(id === 'absent' ? {} : { id }), origin: 'Alias origin', diet: ['Alias diet'],
      care_overrides: { handling_notes: 'Alias handling', health_notes: 'Stale health' }, care_profile_id: 'other' };
    initial.care_profiles.push(destination);
    initial.context_epoch = contextEpoch(initial);
    fs.writeFileSync(file, JSON.stringify(initial));
    expect((await save({ bioactive: true })).status).toBe(200);
    const md = fs.readFileSync(path.join(primaryDir, 'enclosure_baseline.txt'), 'utf8');
    for (const text of ['Alias origin', 'Alias diet', 'Handling notes: Alias handling']) expect(md.includes(text)).toBe(id === 'resident');
    expect(md).toContain('Health notes: Current health');
    expect(md).toContain(sheet);
    expect(md).not.toMatch(/Stale health|Other instructions/);
    const { data } = (await load()).body;
    expect(data.resident.care_profile_id).toBe('profile');
    expect(data.resident.care_overrides.handling_notes).toBe(id === 'resident' ? 'Alias handling' : undefined);
    expect(data.residents[0]).toEqual(data.resident);
    expect(JSON.parse(fs.readFileSync(file)).residents).toEqual(initial.residents);
  });

  test('after canonical reassignment the roster permits detach even if the old display alias remains', async () => {
    seed();
    const data = JSON.parse(fs.readFileSync(file));
    data.resident = { ...data.residents[0] };
    data.care_profiles.push(destination);
    data.context_epoch = contextEpoch(data);
    fs.writeFileSync(file, JSON.stringify(data));
    expect((await save({ resident: { id: 'resident', care_profile_id: 'other' } })).status).toBe(200);
    const read = (await load().expect(200)).body.data;
    expect(read.resident.care_profile_id).toBe('other');
    const action = await request(app).delete('/api/residents/resident/care-profile?terrarium=primary')
      .send({ confirmed: true, profile_id: 'other', context_epoch: read.context_epoch });
    expect(action.status).toBe(200);
    expect((await load()).body.data.resident.care_profile_id).toBe('');
    expect(JSON.parse(fs.readFileSync(file)).care_profiles).toEqual(data.care_profiles);
  });

  test.each(['alias', 'roster', 'already stale', 'unrelated alias', 'alias without ID'])(
    'canonical deletion checks the authoritative roster after reassignment (%s)', async mode => {
      seed();
      const data = JSON.parse(fs.readFileSync(file));
      data.resident = { ...data.residents[0], extra: { keep: true } };
      if (mode === 'unrelated alias') data.resident.id = 'former';
      if (mode === 'alias without ID') delete data.resident.id;
      data.care_profiles.push(destination);
      const changed = { ...data.residents[0], care_profile_id: destination.id };
      if (mode !== 'alias' && mode !== 'roster') {
        data.residents[0] = changed;
        data.care_sheet = destination.care_sheet;
      }
      data.context_epoch = contextEpoch(data);
      fs.writeFileSync(file, JSON.stringify(data));
      const result = await save(mode === 'alias' ? { resident: changed } : mode === 'roster' ? { residents: [changed] } : { bioactive: true });
      expect(result.status).toBe(200);
      const assigned = (await load().expect(200)).body.data;
      expect(assigned.resident.care_profile_id).toBe(destination.id);
      const remove = (id, context_epoch) => request(app).delete(`/api/care-profiles/${id}?terrarium=primary`).send({ confirmed: true, context_epoch });
      const before = fs.readFileSync(file);
      expect((await remove(destination.id, assigned.context_epoch)).body.code).toBe('CARE_PROFILE_IN_USE');
      expect((await remove('profile', data.context_epoch)).body.code).toBe('CARE_PROFILE_EPOCH_CONFLICT');
      expect(fs.readFileSync(file)).toEqual(before);
      const deletion = await remove('profile', assigned.context_epoch);
      expect(deletion.status).toBe(200);
      const disk = JSON.parse(fs.readFileSync(file));
      const fresh = (await load().expect(200)).body.data;
      for (const doc of [disk, fresh]) {
        expect(doc.residents).toEqual([changed]);
        expect(doc.periods).toEqual(data.periods);
        expect(doc.care_profiles).toEqual([destination]);
        expect(doc.care_sheet).toBe(destination.care_sheet);
        expect(doc.context_epoch).toBe(deletion.body.context_epoch);
      }
      expect(fresh.resident.care_profile_id).toBe(destination.id);
      expect(disk.resident.extra).toEqual({ keep: true });
      const text = fs.readFileSync(path.join(primaryDir, 'enclosure_baseline.txt'), 'utf8');
      expect(text).toContain(destination.care_sheet);
      expect(text).not.toContain(sheet);
    });

  test.each([true, false])('a real canonical sharer still blocks deletion despite a stale alias (active=%s)', async active => {
    seed();
    const data = JSON.parse(fs.readFileSync(file));
    data.resident = { ...data.residents[0] };
    data.residents[0].care_profile_id = destination.id;
    data.residents.push({ ...data.resident, id: 'sharer', active });
    data.periods[0].primary = true;
    data.periods.push({ resident_id: 'sharer', start_at: '2026-01-01T00:00:00Z', end_at: active ? null : '2026-01-02T00:00:00Z' });
    data.care_profiles.push(destination);
    data.context_epoch = contextEpoch(data);
    fs.writeFileSync(file, JSON.stringify(data));
    const result = await request(app).delete('/api/care-profiles/profile?terrarium=primary')
      .send({ confirmed: true, context_epoch: (await load().expect(200)).body.data.context_epoch });
    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ code: 'CARE_PROFILE_IN_USE', resident_ids: ['sharer'], reference_count: 1 });
    expect(JSON.parse(fs.readFileSync(file))).toEqual(data);
  });

  test('score edits can retain only the saved attribution for the same photo', async () => {
    seed();
    const initial = JSON.parse(fs.readFileSync(file));
    const [row] = initial.residents;
    row.reference_photos = { body: 'residents/resident/body.jpg', head: 'residents/resident/head.jpg' };
    row.reference_photo_scores = { body: { overall: 85, generation_source: 'llm', oracle_provider: { id: 'saved' }, recognition_namespace: 'body' } };
    initial.context_epoch = contextEpoch(initial);
    fs.writeFileSync(file, JSON.stringify(initial));
    const score = { overall: 70, generation_source: 'llm', oracle_provider: { id: 'unverified' }, recognition_namespace: 'other' };
    const result = await save({ resident: { id: row.id, reference_photo_scores: { body: score, head: score } } });
    expect(result.status).toBe(200);
    for (const data of [JSON.parse(fs.readFileSync(file)), (await load()).body.data]) {
      expect(data.residents[0].reference_photo_scores).toEqual({ body: { ...row.reference_photo_scores.body, overall: 70 }, head: { overall: 70 } });
    }
  });

  test.each(['omit', 'echo', 'orphan'])('a cleared or replaced canonical photo cannot retain an old assessment (%s)', async mode => {
    seed();
    const original = JSON.parse(fs.readFileSync(file));
    const score = { overall: 84, recognition_namespace: 'prior' };
    const pathName = 'residents/resident/head.jpg';
    const assessments = { reference_photo_scores: { head: score }, reference_photo_quality: { head: 'usable' } };
    Object.assign(original.residents[0], assessments, { reference_photos: mode === 'orphan' ? {} : { head: pathName } });
    original.context_epoch = contextEpoch(original);
    fs.writeFileSync(file, JSON.stringify(original));
    if (mode !== 'orphan') {
      const removal = await save({ resident: { id: 'resident', reference_photos: {}, ...(mode === 'echo' ? assessments : {}) } });
      expect(removal.status).toBe(200);
      expect(JSON.parse(fs.readFileSync(file)).residents[0].reference_photo_scores.head).toBeUndefined();
      expect(removal.body.data.resident.reference_photo_quality.head).toBeUndefined();
    } else expect((await load()).body.data.resident.reference_photos).toEqual({});
    const result = await save({ residents: [{ id: 'resident', active: true, reference_photos: { head: pathName } }] });
    expect(result.status).toBe(200);
    for (const data of [JSON.parse(fs.readFileSync(file)), result.body.data, (await load()).body.data]) {
      expect(data.residents[0].reference_photos.head).toBe(pathName);
      expect(data.residents[0].reference_photo_quality.head).toBeUndefined();
      expect(data.residents[0].reference_photo_scores.head).toBeUndefined();
      expect(data.context_epoch).not.toBe(original.context_epoch);
    }
  });

  test('a canonical file retaining a primary alias cannot keep a second copy of a removed assessment', async () => {
    seed();
    const initial = JSON.parse(fs.readFileSync(file));
    const [row] = initial.residents;
    row.photo = 'residents/resident/profile.jpg';
    row.reference_photos = { side: 'residents/resident/side.jpg' };
    row.reference_photo_scores = { profile: { overall: 90 }, side: { overall: 70 } };
    row.reference_photo_quality = { profile: 'excellent', side: 'usable' };
    initial.resident = { ...row, alias_extension: 'keep' };
    initial.context_epoch = contextEpoch(initial);
    fs.writeFileSync(file, JSON.stringify(initial));
    const result = await save({ residents: [{ id: row.id, active: true, photo: '' }] });
    expect(result.status).toBe(200);
    const stored = JSON.parse(fs.readFileSync(file));
    expect(stored.resident.alias_extension).toBe('keep');
    for (const copy of [stored.resident, stored.residents[0], result.body.data.resident]) {
      expect(copy.photo).toBe('');
      expect(copy.reference_photo_scores).toEqual({ side: { overall: 70 } });
      expect(copy.reference_photo_quality).toEqual({ side: 'usable' });
    }
    expect(stored.context_epoch).toBe(contextEpoch(stored));
  });
  function seedReservedProfile(active, species, id, collection) {
    const initial = seedUnlinked();
    const other = { id: 'other', active, species, care_profile_id: id };
    initial.residents.unshift(other);
    initial.periods[0].primary = true;
    initial.periods.push({ resident_id: other.id, start_at: '2025-01-01T00:00:00Z', end_at: active ? null : '2025-12-01T00:00:00Z' });
    if (collection) initial.care_profiles = collection;
    initial.context_epoch = contextEpoch(initial);
    fs.writeFileSync(file, JSON.stringify(initial));
    return initial;
  }

  test.each([true, false].flatMap(active => ['card only', 'bind primary', 'echo both', 'same species', 'empty', 'partial']
    .map(shape => [active, shape])))('a new card cannot take another resident’s historical ID (active=%s, %s)', async (active, shape) => {
    const id = shape === 'partial' ? 'care-profile-2' : 'primary-care';
    const initial = seedReservedProfile(active, shape === 'same species' ? card.species : 'Other', id,
      shape === 'partial' ? [destination] : shape === 'empty' ? [] : undefined);
    const markdown = path.join(primaryDir, 'enclosure_baseline.txt');
    fs.writeFileSync(markdown, 'Before');
    const patch = { care_profiles: [{ ...card, id }], general_instructions: 'Another edit' };
    if (shape !== 'card only') patch.residents = initial.residents.map(row => ({ id: row.id, active: row.active,
      ...(row.id === 'resident' || shape === 'echo both' ? { care_profile_id: id } : {}) }));
    const refused = await save(patch);
    expect(refused.status).toBe(409);
    expect(refused.body.reason).toBe('care_sheet_owner');
    expect(fs.readFileSync(file, 'utf8')).toBe(JSON.stringify(initial));
    expect(fs.readFileSync(markdown, 'utf8')).toBe('Before');
    const fresh = (await load().expect(200)).body.data;
    expect(fresh.residents).toEqual(initial.residents);
    expect(fresh.care_sheet).toBe(initial.care_sheet);
  });

  test.each([true, false])('retaining the old sheet on None cannot fill a historical link (active=%s)', async active => {
    const initial = seedReservedProfile(active, card.species, 'gecko');
    const result = await save({ resident: { id: 'resident', care_profile_id: '' } });
    expect(result.status).toBe(200);
    for (const data of [result.body.data, JSON.parse(fs.readFileSync(file)), (await load()).body.data]) {
      expect(data.residents[0]).toEqual(initial.residents[0]);
      expect(data.resident?.care_profile_id ?? data.residents[1].care_profile_id).toBe('');
      expect(data.care_profiles).toHaveLength(1);
      expect(data.care_profiles[0].id).not.toBe('gecko');
      expect(data.care_profiles[0].care_sheet).toBe(initial.care_sheet);
      expect(data.care_sheet).toBe('');
    }
    expect(fs.readFileSync(path.join(primaryDir, 'enclosure_baseline.txt'), 'utf8')).not.toContain(initial.care_sheet);
  });

  test.each([undefined, null].flatMap(link => ['resident', 'residents', 'with cards', 'saved cards', 'empty collection']
    .map(shape => [link, shape])))('species edits cannot detach implicit primary guidance (%p, %s)', async (link, shape) => {
    const initial = seedUnlinked(link);
    if (shape === 'saved cards') initial.care_profiles = [destination];
    if (shape === 'empty collection') initial.care_profiles = [];
    initial.context_epoch = contextEpoch(initial);
    const bytes = JSON.stringify(initial);
    fs.writeFileSync(file, bytes);
    const markdown = path.join(primaryDir, 'enclosure_baseline.txt');
    fs.writeFileSync(markdown, initial.care_sheet);
    const edit = { id: 'resident', active: true, species: destination.species };
    const patch = shape === 'resident' ? { resident: edit } : { residents: [edit] };
    if (shape === 'with cards') patch.care_profiles = [{ ...card, care_sheet: initial.care_sheet }, destination];
    const refused = await save(patch);
    expect(refused.status).toBe(409);
    expect(refused.body.reason).toBe('care_profile_reassignment');
    expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
    expect(fs.readFileSync(markdown, 'utf8')).toBe(initial.care_sheet);
    expect((await load()).body.data.care_sheet).toBe(initial.care_sheet);

    edit.care_profile_id = shape.endsWith('cards') ? destination.id : '';
    const accepted = await save(patch);
    expect(accepted.status).toBe(200);
    for (const doc of [JSON.parse(fs.readFileSync(file)), accepted.body.data, (await load()).body.data]) {
      expect(doc.residents[0]).toMatchObject(edit);
      expect(doc.care_sheet).toBe(edit.care_profile_id ? destination.care_sheet : '');
      expect(doc.care_profiles.filter(row => row.care_sheet === initial.care_sheet)).toHaveLength(1);
    }
    expect(fs.readFileSync(markdown, 'utf8')).not.toContain(initial.care_sheet);
  });

  test.each([undefined, null])('first card-only edit binds its submitted ID to an implicit primary link %p', async link => {
    seedUnlinked(link);
    const result = await save({ care_profiles: [destination, card] });
    expect(result.status).toBe(200);
    const fresh = await load().expect(200);
    for (const doc of [result.body.data, JSON.parse(fs.readFileSync(file)), fresh.body.data]) {
      expect(doc.residents[0].care_profile_id).toBe(card.id);
      expect(doc.care_sheet).toBe(card.care_sheet);
      expect(doc.care_profiles).toEqual([destination, card]);
    }
    const again = await save({ care_profiles: [{ id: card.id, care_sheet: 'Second edit' }] });
    expect(again.status).toBe(200);
    expect((await load()).body.data.care_sheet).toBe('Second edit');
    expect(fs.readFileSync(path.join(primaryDir, 'enclosure_baseline.txt'), 'utf8')).toContain('Second edit');
  });

  test.each(['', destination.id].flatMap(link => [card.care_sheet, ''].flatMap(text => [true, false].map(alias => [link, text, alias]))))(
    'first edit plus assignment to %p retains %p on exactly one former profile (alias=%s)', async (link, text, alias) => {
      seedUnlinked();
      const owner = { ...card, care_sheet: text };
      const result = await save({ residents: [{ id: 'resident', active: true, care_profile_id: link }],
        care_profiles: [destination, owner], ...(alias ? { care_sheet: link ? destination.care_sheet : '' } : {}) });
      expect(result.status).toBe(200);
      const fresh = await load().expect(200);
      for (const doc of [result.body.data, JSON.parse(fs.readFileSync(file)), fresh.body.data]) {
        expect(doc.residents[0].care_profile_id).toBe(link);
        expect(doc.care_sheet).toBe(link ? destination.care_sheet : '');
        expect(doc.care_profiles).toEqual([destination, owner]);
      }
      const markdown = fs.readFileSync(path.join(primaryDir, 'enclosure_baseline.txt'), 'utf8');
      expect(markdown).not.toMatch(/Original instructions|New instructions/);
      expect(markdown.includes(destination.care_sheet)).toBe(!!link);
    });

  test.each([{ profiles: [card, { ...card, id: 'another' }] }, { profiles: [{ ...destination, id: 'gecko' }] }])(
    'ambiguous or mismatched first cards cannot claim guidance by order or generated ID %#', async ({ profiles }) => {
      const initial = seedUnlinked();
      const markdown = path.join(primaryDir, 'enclosure_baseline.txt');
      fs.writeFileSync(markdown, 'Original instructions');
      const refused = await save({ care_profiles: profiles });
      expect(refused.status).toBe(409);
      expect(refused.body.reason).toBe('care_sheet_owner');
      expect(JSON.parse(fs.readFileSync(file))).toEqual(initial);
      expect(fs.readFileSync(markdown, 'utf8')).toBe(initial.care_sheet);
    });

  test('first metadata-only edit keeps the exact alias, and conflicting explicit sheets leave both files alone', async () => {
    const initial = seedUnlinked();
    const markdown = path.join(primaryDir, 'enclosure_baseline.txt');
    fs.writeFileSync(markdown, initial.care_sheet);
    const conflict = await save({ care_profiles: [card], care_sheet: 'Conflicting instructions' });
    expect(conflict.status).toBe(409);
    expect(conflict.body.reason).toBe('care_sheet_divergence');
    expect(JSON.parse(fs.readFileSync(file))).toEqual(initial);
    expect(fs.readFileSync(markdown, 'utf8')).toBe(initial.care_sheet);
    const metadataOnly = { id: card.id, species: 'gecko', common_name: 'A keeper label' };
    expect((await save({ care_profiles: [metadataOnly] })).status).toBe(200);
    const fresh = (await load()).body.data;
    expect(fresh.resident.care_profile_id).toBe(metadataOnly.id);
    expect(fresh.care_profiles).toEqual([{ ...metadataOnly, source: 'keeper', care_sheet: initial.care_sheet }]);
    expect(fresh.care_sheet).toBe(initial.care_sheet);
    expect(fs.readFileSync(markdown, 'utf8')).toContain(initial.care_sheet);
  });

  test('explicit None is not an inferred link and unrelated saves do not materialize a card', async () => {
    seedUnlinked();
    expect((await save({ bioactive: true })).status).toBe(200);
    const untouched = JSON.parse(fs.readFileSync(file));
    expect(untouched).not.toHaveProperty('care_profiles');
    expect(untouched.residents[0]).not.toHaveProperty('care_profile_id');
    seedUnlinked('');
    expect((await save({ care_profiles: [card] })).status).toBe(200);
    const detached = (await load()).body.data;
    expect(detached.residents[0].care_profile_id).toBe('');
    expect(detached.care_sheet).not.toBe(card.care_sheet);
  });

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

  function archivePrimary() {
    const data = seedLinkedSheet();
    data.residents.push({ id: 'next', name: 'Next', active: true, species: 'Other', care_profile_id: 'sibling' });
    data.periods.push({ resident_id: 'next', start_at: '2026-02-01T00:00:00Z', end_at: null });
    data.context_epoch = contextEpoch(data);
    const archived = transition(data, 'archive', { operation_id: '123e4567-e89b-42d3-a456-426614174000',
      resident_id: 'resident', reason: 'rehomed', replacement_primary_id: 'next' }, new Date('2026-06-05T00:00:00Z'));
    fs.writeFileSync(file, JSON.stringify(archived));
    return archived;
  }

  test('a replacement primary can save a reflected sheet with an unrelated edit and then update its own guidance', async () => {
    const archived = archivePrimary();
    const before = (await load().expect(200)).body.data;
    expect(before.resident.id).toBe('next');
    expect(JSON.parse(fs.readFileSync(file))).toEqual(archived);
    const result = await save({ enclosure: { door: 'New' }, care_sheet: before.care_profiles[1].care_sheet });
    expect(result.status).toBe(200);
    expect(before.care_sheet).toBe('Other guidance');
    expect((await save({ care_profiles: [{ id: 'sibling', care_sheet: 'Updated for Next' }] })).status).toBe(200);
    const fresh = (await load()).body.data;
    expect(fresh.care_sheet).toBe('Updated for Next');
    expect(fresh.care_profiles[0]).toEqual(archived.care_profiles[0]);
    expect(fresh.periods).toEqual(archived.periods);
    expect(fs.readFileSync(path.join(primaryDir, 'enclosure_baseline.txt'), 'utf8')).not.toContain(sheet);
  });

  test('a replacement sheet can be detached but distinct unowned guidance still blocks mutation', async () => {
    const archived = archivePrimary();
    const detach = context_epoch => request(app).delete('/api/residents/next/care-profile?terrarium=primary')
      .send({ confirmed: true, profile_id: 'sibling', context_epoch });
    const divergent = { ...archived, care_sheet: 'A separate keeper note' };
    divergent.context_epoch = contextEpoch(divergent);
    fs.writeFileSync(file, JSON.stringify(divergent));
    expect((await detach(divergent.context_epoch)).status).toBe(409);
    expect(JSON.parse(fs.readFileSync(file))).toEqual(divergent);
    fs.writeFileSync(file, JSON.stringify(archived));
    expect((await detach(archived.context_epoch)).status).toBe(200);
    expect(JSON.parse(fs.readFileSync(file))).toMatchObject({ care_sheet: '', care_profiles: archived.care_profiles });
  });

  test('a stale alias echoed from the archive result cannot overwrite the replacement profile', async () => {
    const archived = archivePrimary();
    const result = await save({ enclosure: { dimensions: '60x45x90' }, care_sheet: archived.care_sheet });
    expect(result.status).toBe(200);
    const after = JSON.parse(fs.readFileSync(file));
    expect(after.care_profiles).toEqual(archived.care_profiles);
    expect(after.care_sheet).toBe('Other guidance');
    expect(after.context_epoch).toBe(contextEpoch(after));
    expect((await load()).body.data.care_sheet).toBe('Other guidance');
  });

  test('a blank replacement profile cannot inherit an archived primary’s instructions', async () => {
    const archived = archivePrimary();
    archived.care_profiles[1].care_sheet = '';
    archived.context_epoch = contextEpoch(archived);
    fs.writeFileSync(file, JSON.stringify(archived));
    expect((await load()).body.data.care_sheet).toBe('');
    expect((await save({ bioactive: true })).status).toBe(200);
    expect(JSON.parse(fs.readFileSync(file))).toMatchObject({ care_sheet: '', care_profiles: archived.care_profiles });
    expect(fs.readFileSync(path.join(primaryDir, 'enclosure_baseline.txt'), 'utf8')).not.toContain(sheet);
  });

  test('matching old text without a contiguous handoff cannot resolve conflicting sheets', async () => {
    const archived = archivePrimary();
    const open = archived.periods.find(period => period.primary && period.end_at === null);
    open.start_at = '2026-06-06T00:00:00.000Z';
    archived.context_epoch = contextEpoch(archived);
    fs.writeFileSync(file, JSON.stringify(archived));
    const result = await save({ care_profiles: [{ id: 'sibling', care_sheet: 'Updated' }] });
    expect(result.status).toBe(409);
    expect(result.body.reason).toBe('care_sheet_divergence');
    expect(JSON.parse(fs.readFileSync(file))).toEqual(archived);
  });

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
