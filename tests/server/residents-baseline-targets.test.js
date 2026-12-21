const {
  path,
  fs,
  os,
  http,
  createZipBuffer,
  readZipEntryBuffer,
  listZipEntries,
  sha256Hex,
  createBackupArchive,
  checklistFilePath,
  saveChecklistState,
  testTempDir,
  primaryNotesDir,
  defaultRegistry,
  writeRegistry,
  writeTinyJpeg,
  binaryParser,
  waitForRenderToFinish,
  waitForBackupJob,
  app,
  request,
  childProcess,
  installServerTestHooks
} = require('./helpers');
const { baselineRevision } = require('../helpers/baseline-revision');
const { createOccupancyAuthority, contextEpoch } = require('../../lib/occupancy-authority');

describe('Gaia Terrarium Tracker Test Suite', () => {
  const primaryDir = path.join(process.env.NOTES_DIR, 'primary');
  const secondaryDir = path.join(process.env.NOTES_DIR, 'secondary');
  const photosDir = path.join(primaryDir, 'photos');
  const secondaryPhotosDir = path.join(secondaryDir, 'photos');
  const obsDir = path.join(primaryDir, 'observations');
  const secondaryObsDir = path.join(secondaryDir, 'observations');
  const stagingDir = path.join(process.env.NOTES_DIR, 'staging_photos');

  installServerTestHooks({ primaryDir, photosDir, secondaryPhotosDir, obsDir, secondaryObsDir, stagingDir });

  describe('Multi-Terrarium Support', () => {
    const url = '/api/baseline?terrarium=primary';
    const baselineFile = path.join(primaryDir, 'enclosure_baseline.json');
    const originalBaseline = fs.readFileSync(baselineFile);
    beforeEach(() => fs.writeFileSync(baselineFile, originalBaseline));
    const save = async data => request(app).post(url).set('X-Baseline-Revision', await baselineRevision(request(app), url)).send(data);
    const renderCases = ['legacy', 'canonical'].flatMap(mode => ['alias only', 'partial', 'clears', 'origin only', 'text diet'].map(shape => [mode, shape]));
    it.each(renderCases)('renders matching primary details without rewriting %s records (%s)', async (mode, shape) => {
      const first = { id: 'fern', active: true, species: 'Synthetic', name: 'Fern', care_profile_id: '' };
      const second = { id: 'moss', active: true, species: 'Other', name: 'Moss', care_profile_id: '' };
      const alias = { id: first.id, diet: ['Alias diet'], care_overrides: { diet: ['Alias supplement'], health_notes: 'Alias health',
        handling_notes: 'Alias handling', temperament_notes: 'Alias temperament' } };
      if (shape === 'partial') first.care_overrides = { health_notes: 'Roster health' };
      if (shape === 'clears') Object.assign(first, { diet: [], care_overrides: { diet: [], handling_notes: '', health_notes: 'Roster health' } });
      if (shape === 'origin only') alias.origin = 'Origin from alias';
      if (shape === 'text diet') {
        alias.diet = 'Alias diet\nSecond item';
        alias.care_overrides.diet = 'Alias supplement\nExtra';
      }
      let initial = { residents: [second, first], primary_resident_id: first.id, resident: alias };
      if (mode === 'canonical') {
        initial.periods = initial.residents.map(row => ({ resident_id: row.id, primary: row === first,
          start_at: '2026-01-01T00:00:00.000Z', end_at: null }));
        initial = createOccupancyAuthority({ baseline: initial, installationTimezone: 'UTC' });
        initial.resident = alias;
        initial.context_epoch = contextEpoch(initial);
      }
      fs.writeFileSync(baselineFile, JSON.stringify(initial));
      for (const patch of [{ enclosure: { dimensions: '40x40x90' } }, { bioactive: true }]) {
        expect((await save(patch)).status).toBe(200);
        const disk = JSON.parse(fs.readFileSync(baselineFile));
        expect(disk.resident).toEqual(alias);
        expect(disk.residents).toEqual(initial.residents);
        const [primary, additional] = fs.readFileSync(path.join(primaryDir, 'enclosure_baseline.txt'), 'utf8').split('##Additional residents##');
        expect(primary.includes('Origin from alias')).toBe(shape === 'origin only');
        for (const text of ['Alias diet', 'Diet overrides: Alias supplement', 'Handling notes: Alias handling']) {
          expect(primary.includes(text)).toBe(shape !== 'clears');
        }
        expect(primary).toContain('Temperament notes: Alias temperament');
        expect(primary).toContain(first.care_overrides?.health_notes || 'Alias health');
        expect(primary.includes('Alias health')).toBe(!first.care_overrides);
        expect(primary.includes('*   Second item')).toBe(shape === 'text diet');
        expect(primary.includes('Alias supplement; Extra')).toBe(shape === 'text diet');
        expect(additional).not.toContain('Alias');
        const read = await request(app).get(url).expect(200);
        expect(read.body.resident.care_overrides.handling_notes).toBe(shape === 'clears' ? '' : 'Alias handling');
        expect(read.body.residents[1].diet).toEqual(shape === 'clears' ? [] : shape === 'text diet' ? ['Alias diet', 'Second item'] : ['Alias diet']);
      }
    });
    function historicRoster(id = 'Old_ID', active = false) {
      const primary = { id: 'current', name: 'Current', active: true, species: 'Synthetic', care_profile_id: '' };
      const historical = { id, name: 'Fern', active, species: 'Previous species', care_profile_id: '',
        identity_notes: '  Keep both lines\nintact.  ', diet: 'Original', care_overrides: { handling_notes: 'Gentle' },
        reference_photo_scores: { head: { overall: 83, recognition_namespace: 'historical' } }, other: { original: [1, 2] } };
      return { residents: [historical, primary], primary_resident_id: primary.id, resident: primary };
    }

    it.each(['sparse', 'full echo', 'reordered', 'primary alias', 'active', 'long ID', 'opaque valid ID', 'opaque echo'])(
      'preserves every historical field through a primary rename (%s)', async mode => {
        const id = mode === 'long ID' ? 'past-'.repeat(10) : mode.startsWith('opaque') ? 'fern--id-' : 'Old_ID';
        const data = historicRoster(id, mode === 'active');
        const [original, primary] = data.residents;
        fs.writeFileSync(baselineFile, JSON.stringify(data));
        const read = await request(app).get(url).expect(200);
        const [shown] = read.body.residents;
        expect(shown.id).toBe(mode.startsWith('opaque') ? id : 'fern');
        const echo = mode.endsWith('echo') ? shown : { id: shown.id, active: original.active };
        const update = { id: primary.id, active: true, name: 'Renamed' };
        const residents = mode === 'reordered' ? [update, echo] : [echo, update];
        const result = await save(mode === 'primary alias' ? { resident: update } : { residents });
        expect(result.status).toBe(200);
        const disk = JSON.parse(fs.readFileSync(baselineFile));
        expect(disk.residents.find(row => row.id === original.id)).toEqual(original);
        expect(disk.residents).toHaveLength(2);
        expect(disk.resident).toEqual({ ...primary, name: update.name });
        for (const doc of [result.body.baseline, (await request(app).get(url).expect(200)).body]) {
          expect(doc.residents.find(row => row.id === shown.id)).toEqual(shown);
          expect(doc.resident.name).toBe(update.name);
        }
      });

    it.each(['omitted', 'duplicate', 'renamed projection', 'reactivated', 'claimed primary', 'colliding slug', 'new duplicate',
      'missing saved archive', 'ambiguous echo', 'new invalid ID', 'reordered twins', 'missing saved active'])(
      'refuses an unprovable legacy roster before writing (%s)', async mode => {
        const data = historicRoster(mode.startsWith('missing saved') ? 'actual' : 'Old_ID', mode === 'missing saved active');
        if (mode === 'colliding slug') data.residents.push({ id: 'fern', name: 'Other', species: 'Other species', active: false });
        if (mode === 'reordered twins') data.residents.push({ ...data.residents[0], id: 'Second_ID', identity_notes: 'Other notes' });
        const bytes = JSON.stringify(data);
        fs.writeFileSync(baselineFile, bytes);
        const markdown = path.join(primaryDir, 'enclosure_baseline.txt');
        fs.writeFileSync(markdown, 'Saved Markdown');
        const read = await request(app).get(url).expect(200);
        const residents = read.body.residents.map(({ id, active }) => ({ id, active }));
        const submitted = { residents, general_instructions: 'Must not commit' };
        if (mode === 'omitted' || mode.startsWith('missing saved')) residents.shift();
        if (mode === 'ambiguous echo') residents.push({ id: 'Old_ID', active: false });
        if (mode === 'new invalid ID') residents.unshift({ id: 'Bad_ID', active: false, name: 'Current' });
        if (mode === 'reordered twins') residents.reverse();
        if (mode === 'duplicate') residents.push(residents[0]);
        if (mode === 'new duplicate') residents.push({ id: 'current', active: false });
        if (mode === 'renamed projection') residents[0].name = 'Another resident';
        if (mode === 'reactivated') residents[0].active = true;
        if (mode === 'claimed primary') submitted.primary_resident_id = residents[0].id;
        const result = await save(submitted);
        expect(result.status).toBe(409);
        expect(result.body.code).toBe('BASELINE_TOPOLOGY_CONFLICT');
        expect(fs.readFileSync(baselineFile, 'utf8')).toBe(bytes);
        expect(fs.readFileSync(markdown, 'utf8')).toBe('Saved Markdown');
      });

    it.each(['singleton', 'roster'])('a generated primary ID is not authority to rename an existing %s', async shape => {
      const row = { id: 'Old_ID', name: 'Fern', species: 'Synthetic', active: true, identity_notes: 'Original' };
      const data = shape === 'singleton' ? { resident: row } : { residents: [row], primary_resident_id: row.id };
      const bytes = JSON.stringify(data);
      fs.writeFileSync(baselineFile, bytes);
      const edit = { id: 'fern', name: 'New name', species: row.species, active: true };
      const result = await save({ residents: [edit] });
      expect(result.status).toBe(409);
      expect(fs.readFileSync(baselineFile, 'utf8')).toBe(bytes);
      expect((await save({ enclosure: { door: 'Hinged' } })).status).toBe(200);
      expect(JSON.parse(fs.readFileSync(baselineFile))).toMatchObject(data);
    });

    it.each(['explicit', 'implicit', 'reordered'])('sparse edits preserve the %s primary alias independently of its roster row', async shape => {
      const primary = { id: 'fern', name: 'Fern', species: 'Synthetic', active: true, care_profile_id: '' };
      const other = { id: 'fern-2', name: 'Other', species: 'Different', active: true, care_profile_id: '' };
      const alias = { ...primary, identity_notes: '  Original notes  ', extra: { keep: [1, 2] },
        care_overrides: { diet: ['Supplement'], health_notes: 'Before', handling_notes: 'Gentle', extra: { saved: true } } };
      const rows = shape === 'explicit' ? [primary, other] : [other, primary];
      const initial = { resident: alias, residents: rows };
      if (shape !== 'implicit') initial.primary_resident_id = primary.id;
      fs.writeFileSync(baselineFile, JSON.stringify(initial));
      const edit = rows.map(({ id }) => id === other.id ? { id, name: 'Changed' } : { id, active: true });
      if (shape === 'reordered') edit.reverse();
      const first = await save({ residents: edit });
      expect(first.status).toBe(200);
      const stored = JSON.parse(fs.readFileSync(baselineFile));
      expect(stored.resident).toEqual(alias);
      expect(stored.residents.find(row => row.id === primary.id)).toEqual(primary);
      expect(stored.residents.find(row => row.id === other.id)).toEqual({ ...other, name: 'Changed' });
      const change = { name: 'New name', care_overrides: { health_notes: 'After' } };
      const second = await save({ residents: edit.map(row => row.id === primary.id ? { ...row, ...change } : row) });
      expect(second.status).toBe(200);
      const updated = JSON.parse(fs.readFileSync(baselineFile));
      expect(updated.resident).toEqual({ ...alias, name: change.name, care_overrides: { ...alias.care_overrides, health_notes: 'After' } });
      expect(updated.residents.find(row => row.id === primary.id)).toEqual({ ...primary, ...change });
      expect((await save({ resident: { id: primary.id, care_overrides: { handling_notes: '' } } })).status).toBe(200);
      expect(JSON.parse(fs.readFileSync(baselineFile)).resident.care_overrides).toEqual({ ...alias.care_overrides, health_notes: 'After', handling_notes: '' });
    });

    it.each(['profile', 'head'])('a legacy alias keeps other details but cannot revive a removed %s assessment', async slot => {
      const primary = { id: 'fern', active: true, species: 'Synthetic', photo: 'residents/fern/profile.jpg',
        reference_photos: { head: 'residents/fern/head.jpg' } };
      const alias = { id: primary.id, extra: { keep: true }, care_overrides: { diet: ['Keep'] },
        reference_photo_scores: { profile: { overall: 85 }, head: { overall: 60 } },
        reference_photo_quality: { profile: 'excellent', head: 'usable' } };
      fs.writeFileSync(baselineFile, JSON.stringify({ resident: alias, residents: [primary], primary_resident_id: primary.id }));
      const change = slot === 'profile' ? { photo: '' } : { reference_photos: {} };
      expect((await save({ residents: [{ id: primary.id, ...change }] })).status).toBe(200);
      const stored = JSON.parse(fs.readFileSync(baselineFile));
      expect(stored.resident).toMatchObject({ ...change, extra: alias.extra, care_overrides: alias.care_overrides });
      for (const key of ['reference_photo_scores', 'reference_photo_quality']) {
        const kept = { ...alias[key] };
        delete kept[slot];
        expect(stored.resident[key]).toEqual(kept);
        expect(stored.residents[0]).not.toHaveProperty(key);
      }
    });

    it('an older full roster echo cannot turn display defaults into clears of the primary alias', async () => {
      const first = { id: 'a', active: true, species: 'Synthetic', name: 'First', care_profile_id: '' };
      const other = { id: 'b', active: true, species: 'Other', name: 'Second', care_profile_id: '' };
      const alias = { ...first, identity_notes: 'Only on alias', care_overrides: { handling_notes: 'Gentle', extra: { keep: true } },
        photo: 'residents/a/profile.jpg', reference_photo_quality: { profile: 'excellent' },
        reference_photo_scores: { profile: { overall: 80, recognition_namespace: 'original', extra: 1 } } };
      fs.writeFileSync(baselineFile, JSON.stringify({ residents: [first, other], resident: alias, primary_resident_id: first.id }));
      const { body } = await request(app).get(url).expect(200);
      body.residents[1].name = 'Edited';
      expect((await save(body)).status).toBe(200);
      const disk = JSON.parse(fs.readFileSync(baselineFile));
      expect(disk.resident).toEqual(alias);
      expect(disk.residents[1].name).toBe('Edited');
      expect(disk.residents[0]).not.toHaveProperty('care_overrides');
      expect(fs.readFileSync(path.join(primaryDir, 'enclosure_baseline.txt'), 'utf8')).toContain('Handling notes: Gentle');
    });

    it('a primary handoff keeps the outgoing alias-only details with their owner', async () => {
      const first = { id: 'a', active: true, species: 'Synthetic', care_profile_id: '', care_overrides: { diet: ['Keep'] } };
      const other = { id: 'b', active: true, species: 'Other', care_profile_id: '' };
      const alias = { id: first.id, extra: { keeper: true }, care_overrides: { health_notes: 'Only for first' } };
      fs.writeFileSync(baselineFile, JSON.stringify({ residents: [first, other], resident: alias, primary_resident_id: first.id }));
      const result = await save({ primary_resident_id: 'b', residents: [{ id: 'b' }, { id: 'a' }] });
      expect(result.status).toBe(200);
      const stored = JSON.parse(fs.readFileSync(baselineFile));
      expect(stored.resident).toEqual(other);
      expect(stored.residents[1]).toEqual({ ...first, extra: alias.extra, care_overrides: { ...first.care_overrides, ...alias.care_overrides } });
      expect(result.body.baseline.resident).not.toHaveProperty('extra');
      expect(result.body.baseline.resident.care_overrides.health_notes).toBe('');
    });

    it.each(['nested', 'scalar', 'assignment', 'photo'])('a handoff cannot silently resolve conflicting %s alias data', async kind => {
      const first = { id: 'a', active: true, species: 'Synthetic', care_profile_id: '', identity_notes: 'Roster note',
        care_overrides: { health_notes: 'Roster override' } };
      const other = { id: 'b', active: true, species: 'Other', care_profile_id: '' };
      const extra = { nested: { care_overrides: { health_notes: 'Alias override' } }, scalar: { identity_notes: 'Alias note' },
        assignment: { care_profile_id: 'missing' }, photo: { photo: 'residents/a/profile.jpg' } }[kind];
      const bytes = JSON.stringify({ residents: [first, other], resident: { id: first.id, ...extra }, primary_resident_id: first.id });
      fs.writeFileSync(baselineFile, bytes);
      const result = await save({ primary_resident_id: 'b', residents: [{ id: 'a' }, { id: 'b' }] });
      expect(result.status).toBe(409);
      expect(result.body.reason).toBe('primary_alias_conflict');
      expect(fs.readFileSync(baselineFile, 'utf8')).toBe(bytes);
    });

    const slotCases = ['profile', 'head', 'body', 'side'].flatMap(slot =>
      ['singleton', 'alias', 'roster', 'secondary', 'canonical', 'canonical alias'].map(shape => [shape, slot]));
    it.each(slotCases)('a sparse %s removal cannot transfer an assessment to a replacement %s photo', async (shape, slot) => {
      const file = path.join(primaryDir, 'enclosure_baseline.json');
      const resident = id => {
        const photo = key => `residents/${id}/${key}.jpg`;
        const slots = ['profile', 'head', 'body', 'side'];
        return { id, name: id, species: 'Synthetic', active: true, photo: photo('profile'), care_profile_id: '',
          reference_photos: Object.fromEntries(slots.slice(1).map(key => [key, photo(key)])),
          reference_photo_quality: Object.fromEntries(slots.map(key => [key, 'excellent'])),
          reference_photo_scores: Object.fromEntries(slots.map(key => [key, { overall: 85, notes: `${id} ${key}`, generation_source: 'demo_simulator', demo: true,
            scored_at: '2026-01-01T00:00:00.000Z', recognition_namespace: `saved-${id}`, extension: { keep: key } }])) };
      };
      const first = resident('first');
      const other = resident('second');
      const target = shape === 'secondary' ? other : first;
      let initial = { resident: first, residents: [first, other], primary_resident_id: first.id };
      if (shape === 'singleton') initial = { resident: first };
      if (shape.startsWith('canonical')) {
        initial.periods = initial.residents.map(row => ({ resident_id: row.id, primary: row === first,
          start_at: '2026-01-01T00:00:00.000Z', end_at: null }));
        initial = createOccupancyAuthority({ baseline: initial, installationTimezone: 'UTC' });
      }
      fs.writeFileSync(file, JSON.stringify(initial));
      const submit = attached => {
        const references = { ...target.reference_photos };
        if (!attached) delete references[slot];
        const change = slot === 'profile' ? { photo: attached ? target.photo : '' } : { reference_photos: references };
        if (['singleton', 'alias', 'canonical alias'].includes(shape)) return save({ resident: { id: target.id, ...change } });
        return save({ residents: initial.residents.map(row => ({ id: row.id, active: true, ...(row.id === target.id ? change : {}) })) });
      };
      for (const attached of [false, true]) {
        const result = await submit(attached);
        expect(result.status).toBe(200);
        const disk = JSON.parse(fs.readFileSync(file));
        for (const data of [disk, result.body.baseline, (await request(app).get(url).expect(200)).body]) {
          const row = data.residents?.find(item => item.id === target.id) || data.resident;
          const photo = slot === 'profile' ? row.photo : row.reference_photos[slot];
          expect(photo || '').toBe(attached ? `residents/${target.id}/${slot}.jpg` : '');
          expect(row.reference_photo_quality[slot]).toBeUndefined();
          expect(row.reference_photo_scores[slot]).toBeUndefined();
          const primary = data.resident ?? data.residents.find(item => item.id === first.id);
          expect(primary.reference_photo_quality[slot]).toBe(target === first ? undefined : 'excellent');
          expect(primary.reference_photo_scores[slot]?.notes).toBe(target === first ? undefined : `first ${slot}`);
        }
        const row = disk.residents?.find(item => item.id === target.id) || disk.resident;
        for (const key of ['reference_photo_quality', 'reference_photo_scores']) {
          const expected = { ...target[key] };
          delete expected[slot];
          expect(row[key]).toEqual(expected);
          const siblings = doc => doc.residents?.filter(item => item.id !== target.id).map(item => item[key]);
          expect(siblings(disk)).toEqual(siblings(initial));
        }
      }
    });

    it.each(['profile', 'head'])('attaching a %s image cannot reactivate a previously orphaned legacy assessment', async slot => {
      const file = path.join(primaryDir, 'enclosure_baseline.json');
      const row = { id: 'fern', active: true, species: 'Synthetic', reference_photo_scores: { [slot]: { overall: 85 } },
        reference_photo_quality: { [slot]: 'usable' } };
      fs.writeFileSync(file, JSON.stringify({ residents: [row], primary_resident_id: row.id }));
      const change = slot === 'profile' ? { photo: 'residents/fern/profile.jpg' } : { reference_photos: { head: 'residents/fern/head.jpg' } };
      const result = await save({ resident: { ...change, id: row.id } });
      expect(result.status).toBe(200);
      for (const data of [JSON.parse(fs.readFileSync(file)), result.body.baseline, (await request(app).get(url)).body]) {
        expect(data.resident).toMatchObject(change);
        expect(data.resident.reference_photo_quality[slot]).toBeUndefined();
        expect(data.residents[0].reference_photo_scores[slot]).toBeUndefined();
      }
    });

    it('keeps a profile assessment until the last reference to that slot is cleared', async () => {
      const file = path.join(primaryDir, 'enclosure_baseline.json');
      const photo = 'residents/fern/profile.jpg';
      const row = { id: 'fern', active: true, species: 'Synthetic', photo, reference_photos: { profile: photo },
        reference_photo_scores: { profile: { overall: 85, recognition_namespace: 'retained' } }, reference_photo_quality: { profile: 'excellent' } };
      fs.writeFileSync(file, JSON.stringify({ residents: [row], primary_resident_id: row.id }));
      expect((await save({ resident: { id: row.id, photo: '' } })).status).toBe(200);
      expect(JSON.parse(fs.readFileSync(file)).residents[0]).toMatchObject({ photo: '', reference_photos: row.reference_photos,
        reference_photo_scores: row.reference_photo_scores, reference_photo_quality: row.reference_photo_quality });
      expect((await save({ resident: { id: row.id, reference_photos: {} } })).status).toBe(200);
      const stored = JSON.parse(fs.readFileSync(file));
      expect(stored.residents[0].reference_photo_quality).toEqual({});
      expect(stored.resident.reference_photo_scores).toEqual({});
    });

    it('should save up to five active residents while preserving the primary resident alias', async () => {
      const longIdentityNotes = `Bright dorsal markings ${'x'.repeat(1200)}`;
      const saveResponse = await save({
          residents: [
            {
              id: 'picasso',
              name: 'Picasso',
              species: 'Correlophus ciliatus',
              gender: 'female',
              gender_confirmed: true,
              diet: ['Pangea'],
              identity_notes: longIdentityNotes,
              false_positive_notes: 'Leaf shadows near cork',
              active: true,
              photo: 'residents/picasso/profile.jpg',
              reference_photo_quality: { profile: 'excellent', head: 'usable' }
            },
            { id: 'mango', name: 'Mango', species: 'Correlophus ciliatus', gender: 'male', active: true },
            { id: 'fig', name: 'Fig', species: 'Correlophus ciliatus', gender: 'unknown_unsexed', active: true },
            { id: 'olive', name: 'Olive', species: 'Correlophus ciliatus', gender: 'female', active: true },
            { id: 'juniper', name: 'Juniper', species: 'Correlophus ciliatus', gender: 'male', active: true }
          ],
          primary_resident_id: 'mango',
          schedules: { ventilation: { timer: [] }, fogger: [], mist_king: [] }
        });

      expect(saveResponse.status).toBe(200);
      const loadResponse = await request(app).get('/api/baseline?terrarium=primary');
      expect(loadResponse.status).toBe(200);
      expect(loadResponse.body.primary_resident_id).toBe('mango');
      expect(loadResponse.body.resident).toMatchObject({ id: 'mango', name: 'Mango', active: true });
      expect(loadResponse.body.residents.filter(r => r.active !== false)).toHaveLength(5);
      expect(loadResponse.body.residents.find(r => r.id === 'picasso')).toMatchObject({
        identity_notes: longIdentityNotes,
        false_positive_notes: 'Leaf shadows near cork',
        reference_photo_quality: { profile: 'excellent' }
      });
      expect(loadResponse.body.residents.find(r => r.id === 'picasso').reference_photo_quality.head).toBeUndefined();

      const markdown = fs.readFileSync(path.join(process.env.NOTES_DIR, 'primary', 'enclosure_baseline.txt'), 'utf8');
      expect(markdown).toContain('##Primary resident - Correlophus ciliatus##');
      expect(markdown).toContain('Name: Mango');
      expect(markdown).toContain('##Additional residents##');
      expect(markdown).toContain('###Picasso###');
      expect(markdown).toContain('###Fig###');
      expect(markdown).toContain('###Olive###');
      expect(markdown).toContain('###Juniper###');

      const registry = JSON.parse(fs.readFileSync(path.join(process.env.NOTES_DIR, 'terrariums.json'), 'utf8'));
      expect(registry.terrariums.find(t => t.id === 'primary')).toMatchObject({
        resident: 'Mango',
        species: 'Correlophus ciliatus'
      });
    });

    it('should reject more than five active residents', async () => {
      const saveResponse = await save({
          residents: [
            { id: 'one', species: 'Species', active: true },
            { id: 'two', species: 'Species', active: true },
            { id: 'three', species: 'Species', active: true },
            { id: 'four', species: 'Species', active: true },
            { id: 'five', species: 'Species', active: true },
            { id: 'six', species: 'Species', active: true }
          ],
          primary_resident_id: 'one'
        });

      expect(saveResponse.status).toBe(400);
      expect(saveResponse.body.error).toMatch(/at most 5 active residents/i);
    });

    it('should clear stale legacy registry resident name when the primary resident name is blank', async () => {
      fs.writeFileSync(path.join(primaryDir, 'enclosure_baseline.json'), JSON.stringify({ resident: { id: 'primary-resident', name: 'Old', species: 'Example species' } }));
      const saveResponse = await save({
          resident: { id: 'primary-resident', name: '', species: 'Example species', active: true },
          schedules: { ventilation: { timer: [] }, fogger: [], mist_king: [] }
        });

      expect(saveResponse.status).toBe(200);
      const registry = JSON.parse(fs.readFileSync(path.join(process.env.NOTES_DIR, 'terrariums.json'), 'utf8'));
      const primary = registry.terrariums.find(t => t.id === 'primary');
      expect(primary).not.toHaveProperty('resident');
      expect(primary.species).toBe('Example species');
    });

    it('should reject cross-origin baseline roster mutations', async () => {
      const baselinePath = path.join(process.env.NOTES_DIR, 'primary', 'enclosure_baseline.json');
      fs.writeFileSync(baselinePath, JSON.stringify({
        resident: { id: 'safe', name: 'Safe', species: 'Example species', active: true },
        residents: [{ id: 'safe', name: 'Safe', species: 'Example species', active: true }],
        primary_resident_id: 'safe'
      }, null, 2), 'utf8');

      const response = await request(app)
        .post('/api/baseline?terrarium=primary')
        .set('Origin', 'https://evil.example')
        .send({
          resident: { id: 'evil', name: 'Evil', species: 'Injected species', active: true },
          residents: [{ id: 'evil', name: 'Evil', species: 'Injected species', active: true }],
          primary_resident_id: 'evil'
        });

      expect(response.status).toBe(403);
      const saved = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
      expect(saved.primary_resident_id).toBe('safe');
      expect(saved.resident.name).toBe('Safe');
    });

    it.each(['legacy', 'canonical'].flatMap(format => ['day', 'night'].map(period => [format, period])))(
      'a cleared %s %s humidity band stays empty across reads and sibling edits', async (format, period) => {
        const key = `humidity_${period}`;
        const other = period === 'day' ? 'humidity_night' : 'humidity_day';
        const humidity = { min_pct: 65, max_pct: 90 };
        const changed = { min_pct: 0, max_pct: 75 };
        const initial = { resident: null, residents: [], primary_resident_id: null, environment_targets: { humidity, [key]: null } };
        const data = format === 'legacy' ? initial : createOccupancyAuthority({ baseline: initial, installationTimezone: 'UTC' });
        fs.writeFileSync(baselineFile, JSON.stringify(data));
        const before = await request(app).get(url).expect(200);
        const empty = format === 'legacy' ? { min_pct: null, max_pct: null } : null;
        expect(before.body.environment_targets[key]).toEqual(empty);
        const result = await save({ environment_targets: { [other]: changed } });
        expect(result.status).toBe(200);
        const fresh = await request(app).get(url).expect(200);
        const stored = JSON.parse(fs.readFileSync(baselineFile)).environment_targets;
        expect(stored).toEqual({ [key]: null, [other]: changed, humidity: changed });
        for (const doc of [result.body.baseline, fresh.body]) {
          expect(doc.environment_targets[key]).toEqual(empty);
          expect(doc.environment_targets[other]).toEqual(changed);
        }
      });

    it.each(['legacy', 'canonical'])('keeps a partial %s humidity value when splitting a single band', async format => {
      const humidity = { min_pct: 61.875, source: 'original', detail: { keep: true } };
      const initial = { resident: null, residents: [], primary_resident_id: null, environment_targets: { humidity } };
      const data = format === 'legacy' ? initial : createOccupancyAuthority({ baseline: initial, installationTimezone: 'UTC' });
      fs.writeFileSync(baselineFile, JSON.stringify(data));
      const humidity_night = { min_pct: 65, max_pct: 85 };
      expect((await save({ environment_targets: { humidity_night } })).status).toBe(200);
      const stored = JSON.parse(fs.readFileSync(baselineFile)).environment_targets;
      expect(stored.humidity_day).toEqual({ min_pct: humidity.min_pct, max_pct: null });
      expect(stored.humidity_night).toEqual(humidity_night);
      expect(stored.humidity).toEqual({ ...humidity, ...humidity_night });
    });

    const targetGroups = ['temperature_day', 'temperature_night', 'temperature_basking', 'humidity_day', 'humidity_night', 'humidity'];
    it.each(['legacy', 'canonical'].flatMap(format => targetGroups.map(group => [format, group])))(
      '%s range edits retain submitted metadata on %s only', async (format, group) => {
        const humidity = { min_pct: 63, max_pct: 80 };
        const temperature = { min_c: 17, max_c: 24 };
        const targets = Object.fromEntries(targetGroups.map(key => [key, { ...(key.startsWith('humidity') ? humidity : temperature),
          source: key, keep: { key }, revision: 1 }]));
        const baseline = { residents: [], primary_resident_id: null, resident: null, environment_targets: targets };
        const data = format === 'legacy' ? baseline : createOccupancyAuthority({ baseline, installationTimezone: 'UTC' });
        fs.writeFileSync(baselineFile, JSON.stringify(data));
        const values = group.startsWith('humidity') ? { min_pct: '0', max_pct: '86.125' } : { min_c: '19.387', max_c: '29.534' };
        const pair = group.startsWith('humidity') ? { min_pct: 0, max_pct: 86.125 } : { min_c: 19.39, max_c: 29.53 };
        const fields = { source: 'edited', revision: 2, new_details: { keeper: ['verified'] } };
        const patch = { [group]: { ...values, ...fields } };
        const expected = { ...targets, [group]: { ...targets[group], ...pair, ...fields } };
        if (group === 'humidity_day') expected.humidity = { ...targets.humidity, ...pair };
        if (group === 'humidity') {
          expected.humidity_day = { ...targets.humidity_day, ...pair };
          expected.humidity_night = { ...targets.humidity_night, ...pair };
        }
        const result = await save({ environment_targets: patch });
        expect(result.status).toBe(200);
        expect(JSON.parse(fs.readFileSync(baselineFile)).environment_targets).toEqual(expected);
        const fresh = await request(app).get(url).expect(200);
        for (const doc of [result.body.baseline, fresh.body]) expect(doc.environment_targets).toMatchObject(expected);
      });

    const humidityCases = ['legacy', 'canonical'].flatMap(format =>
      ['night only', 'clear day', 'missing day', 'missing night', 'incomplete day', 'legacy only', 'both'].map(edit => [format, edit]));
    it.each(humidityCases)('%s humidity metadata stays with its own group (%s)', async (format, edit) => {
      const day = { min_pct: 60, max_pct: 80 };
      const night = { min_pct: 72.625, max_pct: 90 };
      const updated = { min_pct: 0, max_pct: 85 };
      const cleared = { min_pct: null, max_pct: null };
      const targets = {
        humidity: { ...day, source: 'legacy', detail: { legacy: true }, alias_only: 1 },
        humidity_day: { ...day, source: 'day', detail: { day: true }, day_only: 2 },
        humidity_night: { ...night, source: 'night', detail: { night: true }, night_only: 3 },
        temperature_day: { min_c: 18.376, max_c: 23.497, source: 'temperature' }, source: 'keeper'
      };
      if (edit === 'missing day') delete targets.humidity_day;
      if (edit === 'missing night') delete targets.humidity_night;
      if (edit === 'incomplete day') delete targets.humidity_day.max_pct;
      const patch = {
        'night only': { humidity_night: updated }, 'clear day': { humidity_day: null },
        'missing day': { humidity_night: updated }, 'missing night': { humidity_day: updated },
        'incomplete day': { humidity_night: updated }, 'legacy only': { humidity: updated },
        both: { humidity_day: updated, humidity_night: null }
      }[edit];
      const expectedDay = { 'clear day': cleared, 'missing night': updated, 'legacy only': updated, both: updated }[edit] || day;
      const expectedNight = { 'clear day': night, 'missing night': day, both: cleared }[edit] || updated;
      const alias = ['clear day', 'incomplete day'].includes(edit) ? expectedNight : expectedDay;
      const expected = { ...targets, humidity: { ...targets.humidity, ...alias },
        humidity_day: edit === 'incomplete day' ? targets.humidity_day : { ...targets.humidity_day, ...expectedDay },
        humidity_night: { ...targets.humidity_night, ...expectedNight } };
      const baseline = { resident: null, residents: [], primary_resident_id: null, environment_targets: targets };
      const initial = format === 'legacy' ? baseline : createOccupancyAuthority({ baseline, installationTimezone: 'UTC' });
      fs.writeFileSync(baselineFile, JSON.stringify(initial));
      const result = await save({ environment_targets: patch });
      expect(result.status).toBe(200);
      expect(JSON.parse(fs.readFileSync(baselineFile)).environment_targets).toEqual(expected);
      const fresh = await request(app).get(url).expect(200);
      for (const data of [result.body.baseline, fresh.body]) {
        expect(data.environment_targets.humidity).toEqual(expected.humidity);
        expect(data.environment_targets.humidity_night).toEqual(expected.humidity_night);
      }
      expect((await save({ enclosure: { door: 'Sliding' } })).status).toBe(200);
      expect(JSON.parse(fs.readFileSync(baselineFile)).environment_targets).toEqual(expected);
    });

    it('should save distinct humidity_day/humidity_night ranges and derive the legacy humidity field for Markdown/back-compat', async () => {
      const baselinePayload = {
        resident: { name: 'Picasso', species: 'Correlophus ciliatus', gender: 'unknown_unsexed', gender_confirmed: false, diet: [] },
        environment_targets: {
          temperature_day: { min_c: 22, max_c: 26 },
          temperature_night: { min_c: 18, max_c: 22 },
          humidity_day: { min_pct: 55, max_pct: 70 },
          humidity_night: { min_pct: 75, max_pct: 90 },
          source: 'manual'
        }
      };

      const saveResponse = await save(baselinePayload);

      expect(saveResponse.status).toBe(200);

      const baselineTextPath = path.join(process.env.NOTES_DIR, 'primary', 'enclosure_baseline.txt');
      const markdown = fs.readFileSync(baselineTextPath, 'utf8');
      expect(markdown).toContain('Day humidity target: 55–70% RH');
      expect(markdown).toContain('Night humidity target: 75–90% RH');

      const loadResponse = await request(app).get('/api/baseline?terrarium=primary');
      expect(loadResponse.status).toBe(200);
      expect(loadResponse.body.environment_targets.humidity_day).toEqual({ min_pct: 55, max_pct: 70 });
      expect(loadResponse.body.environment_targets.humidity_night).toEqual({ min_pct: 75, max_pct: 90 });
      // Legacy `humidity` field derives from the day band so older clients/UI keep working.
      expect(loadResponse.body.environment_targets.humidity).toEqual({ min_pct: 55, max_pct: 70 });
    });

    it('should persist camera placement as first-class baseline context', async () => {
      const saveResponse = await save({
          resident: { name: 'Picasso', species: 'Correlophus ciliatus', gender: 'unknown_unsexed', gender_confirmed: false, diet: [] },
          enclosure: {
            dimensions: '30x30x38 PVC',
            door: 'Sliding glass',
            camera: 'Reolink Lumus Pro',
            camera_location: 'inside'
          }
        });

      expect(saveResponse.status).toBe(200);
      expect(saveResponse.body.baseline.enclosure.camera_location).toBe('inside_enclosure');
      const markdown = fs.readFileSync(path.join(process.env.NOTES_DIR, 'primary', 'enclosure_baseline.txt'), 'utf8');
      expect(markdown).toContain('Camera placement: Inside enclosure');
    });

    it('should reject an out-of-bounds humidity_night range while keeping humidity_day intact', async () => {
      const baselinePath = path.join(primaryDir, 'enclosure_baseline.json');
      const day = { min_pct: 60, max_pct: 80 };
      const night = { min_pct: 70, max_pct: 85 };
      fs.writeFileSync(baselinePath, JSON.stringify({ resident: null, residents: [], primary_resident_id: null,
        environment_targets: { humidity_day: day, humidity_night: night } }));
      const prior = fs.readFileSync(baselinePath);
      const saveResponse = await save({
          environment_targets: {
            humidity_day: { min_pct: 55, max_pct: 75 },
            humidity_night: { min_pct: 60, max_pct: 130 }
          }
        });

      expect(saveResponse.status).toBe(400);
      expect(saveResponse.body).toMatchObject({ code: 'BASELINE_TARGET_INVALID', field: 'environment_targets.humidity_night.max_pct' });
      expect(fs.readFileSync(baselinePath)).toEqual(prior);

      const loadResponse = await request(app).get('/api/baseline?terrarium=primary');
      expect(loadResponse.status).toBe(200);
      expect(loadResponse.body.environment_targets.humidity_day).toEqual(day);
      expect(loadResponse.body.environment_targets.humidity_night).toEqual(night);
      expect(loadResponse.body.environment_targets.humidity).toEqual(day);
    });


  });
});
