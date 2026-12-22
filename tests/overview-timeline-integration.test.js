'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');

describe('composed Overview/Timeline routes', () => {
  let app, root, notes, previous;
  beforeEach(() => {
    jest.resetModules();
    previous = { ...process.env };
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'overview-integration-'));
    notes = path.join(root, 'notes');
    for (const dir of ['notes/fleet-z/observations', 'notes/fleet-z/photos', 'demo', 'camera', 'public']) fs.mkdirSync(path.join(root, dir), { recursive: true });
    fs.writeFileSync(path.join(notes, 'terrariums.json'), JSON.stringify({ default_terrarium: 'fleet-z', terrariums: [
      { id: 'fleet-z', name: 'Named enclosure', has_camera: false, has_sensors: false, icon: '🦎', theme: 'tropical' }
    ] }));
    Object.assign(process.env, { NOTES_DIR: notes, DEMO_NOTES_DIR: path.join(root, 'demo'), TIMELAPSE_DIR: path.join(root, 'camera'),
      PUBLIC_DIR: path.join(root, 'public'), LOCAL_AUTH_ENABLED: '1', TERRARIUM_HELPERS_ONLY: '1', PI_API_URL: 'http://127.0.0.1:1' });
    app = require('../server');
  });
  afterEach(async () => {
    const cache = app?.locals.overviewTimeline?.cacheRoot;
    await app?.locals.overviewTimeline?.close();
    if (cache) fs.rmSync(cache, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true }); process.env = previous;
  });
  async function login() {
    await request(app).get('/api/auth/status');
    const setupToken = fs.readFileSync(path.join(notes, 'setup-token.txt'), 'utf8').trim();
    const result = await request(app).post('/api/auth/setup').send({ setupToken, username: 'Owner', email: 'owner@example.com', password: 'long-enough-password', confirmPassword: 'long-enough-password' });
    expect(result.status).toBe(200); return result.headers['set-cookie'][0];
  }
  async function timeline(cookie, query) {
    for (let attempt = 0; attempt < 30; attempt++) {
      const response = await request(app).get('/api/timeline').query(query).set('Cookie', cookie);
      if (response.status !== 202) return response;
      expect(response.headers['retry-after']).toBe('1');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    throw new Error('Timeline did not finish');
  }
  test('real server mounts authorization, overview, asynchronous timeline, and scoped originals', async () => {
    expect((await request(app).get('/api/overview')).status).toBe(401);
    const cookie = await login();
    const overview = await request(app).get('/api/overview').set('Cookie', cookie);
    expect(overview.status).toBe(200); expect(overview.body.items[0].terrarium.id).toBe('fleet-z');
    expect(overview.body.items[0].terrarium.has_live_camera).toBe(false);

    const { writeCameraLiveConfig } = require('../lib/camera-credentials');
    writeCameraLiveConfig({
      authDir: path.join(notes, 'auth'),
      terrariumId: 'fleet-z',
      host: '192.168.1.150',
      port: 443,
      username: 'admin',
      password: 'some-password'
    });
    const overviewLive = await request(app).get('/api/overview').set('Cookie', cookie);
    expect(overviewLive.status).toBe(200);
    expect(overviewLive.body.items[0].terrarium.has_live_camera).toBe(true);
    expect(JSON.stringify(overviewLive.body)).not.toContain('192.168.1.150');
    expect(JSON.stringify(overviewLive.body)).not.toContain('some-password');
    expect(Object.keys(overviewLive.body.items[0].terrarium).sort()).toEqual(['has_live_camera', 'icon', 'id', 'name', 'theme']);
    expect((await request(app).get('/api/overview?terrarium=other').set('Cookie', cookie)).status).toBe(400);
    expect((await request(app).get('/api/timeline?terrarium=unknown').set('Cookie', cookie)).status).toBe(404);
    const log = path.join(notes, 'fleet-z/observations/2026-09-07-observations.jsonl');
    fs.writeFileSync(log, [1, 2, 3].map(n => JSON.stringify({ type: 'caretaker_note', timestamp: `2026-09-07T1${n}:00:00Z`, note: `revision-${n}` })).join('\n'));
    const bytes = Buffer.from([255, 216, 255, 217]); fs.writeFileSync(path.join(notes, 'fleet-z/photos/undated.jpg'), bytes);
    const query = { terrarium: 'fleet-z', start: '2026-09-07', end: '2026-09-07', limit: '2' };
    const first = await timeline(cookie, query); expect(first.status).toBe(200);
    expect(first.body.items).toHaveLength(2); expect(first.body.next_cursor).toBeTruthy();
    const second = await timeline(cookie, { ...query, cursor: first.body.next_cursor });
    const upload = second.body.items.find(item => item.type === 'upload'); expect(upload).toBeDefined();
    const original = await request(app).get(upload.media.original_url).set('Cookie', cookie);
    expect(original.status).toBe(200); expect(original.body).toEqual(bytes);
    expect((await request(app).get(upload.media.original_url.replace('fleet-z', 'unknown')).set('Cookie', cookie)).status).toBe(404);
    expect(fs.readFileSync(path.join(notes, 'fleet-z/photos/undated.jpg'))).toEqual(bytes);
    expect(app.locals.overviewTimeline.cacheRoot.startsWith(notes + path.sep)).toBe(false);
    const changed = JSON.parse(fs.readFileSync(path.join(notes, 'terrariums.json'))); changed.terrariums[0].name = 'Renamed';
    fs.writeFileSync(path.join(notes, 'terrariums.json'), JSON.stringify(changed));
    expect((await timeline(cookie, { ...query, cursor: first.body.next_cursor })).status).toBe(409);
    expect((await request(app).get(upload.media.original_url).set('Cookie', cookie)).status).toBe(404);
  }, 20000);
  test('active demo fleet never includes real registry or reaches real Pi', async () => {
    const cookie = await login();
    const provision = await request(app).post('/api/demo/provision').set('Cookie', cookie).send({ anchorDate: '2026-09-07' });
    expect(provision.status).toBe(201);
    const originalFetch = global.fetch; global.fetch = jest.fn(() => { throw new Error('No real Pi'); });
    try {
      const response = await request(app).get('/api/overview').set('Cookie', cookie);
      expect(response.status).toBe(200); expect(response.body.scope).toBe('demo');
      expect(response.body.items.map(item => item.terrarium.id)).toEqual(['demo-arcadia']);
      expect(global.fetch).not.toHaveBeenCalled(); expect(JSON.stringify(response.body)).not.toContain('Named enclosure');
    } finally { global.fetch = originalFetch; }
  }, 20000);
  test('Keeper can use mounted read models; successful notes soft-refresh but failed writes preserve cursors', async () => {
    await login();
    const { createUser, loadState, saveState } = require('../lib/local-auth');
    const stateFile = path.join(notes, 'auth/local-auth.json');
    const created = createUser(loadState(stateFile), { username: 'keeper', email: 'keeper@example.com', password: 'long-enough-password' });
    created.state.users.find(user => user.username === 'keeper').role = 'keeper'; saveState(stateFile, created.state);
    const authenticated = await request(app).post('/api/auth/login').send({ email: 'keeper@example.com', password: 'long-enough-password' });
    const cookie = authenticated.headers['set-cookie'][0];
    expect((await request(app).get('/api/overview').set('Cookie', cookie)).status).toBe(200);
    const log = path.join(notes, 'fleet-z/observations/2026-09-07-observations.jsonl');
    fs.writeFileSync(log, [1, 2, 3].map(n => JSON.stringify({ type: 'caretaker_note', timestamp: '2026-09-07T12:00:00Z', note: `old-${n}` })).join('\n') + '\n');
    const query = { terrarium: 'fleet-z', start: '2026-09-07', limit: '1', types: 'note' };
    const first = await timeline(cookie, query);
    const failed = await request(app).post('/api/caretaker-note?terrarium=fleet-z').set('Cookie', cookie).send({ date: 'invalid', note: 'bad' });
    expect(failed.status).toBe(400);
    expect((await timeline(cookie, { ...query, cursor: first.body.next_cursor })).status).toBe(200);
    const saved = await request(app).post('/api/caretaker-note?terrarium=fleet-z').set('Cookie', cookie).send({ date: '2026-09-07', note: 'new revision' });
    expect(saved.status).toBe(200);
    expect((await timeline(cookie, { ...query, cursor: first.body.next_cursor })).status).toBe(200);
    const refreshed = await timeline(cookie, { ...query, limit: '100' });
    expect(refreshed.body.items.some(item => item.note === 'new revision')).toBe(true);
  }, 20000);
  test('resident notes appear in Timeline; refresh shows appended and edited notes, and authority load failure fails note source', async () => {
    const cookie = await login();
    const { contextEpoch } = require('../lib/occupancy-authority');
    const authority = {
      schema_version: 1,
      installation_timezone: 'UTC',
      residents: [{ id: 'res-1', name: 'Gecko Resident', active: true }],
      primary_resident_id: 'res-1',
      periods: [{ resident_id: 'res-1', start_at: '2026-01-01T00:00:00Z', end_at: null }],
      provenance: { source: 'test' }
    };
    authority.context_epoch = contextEpoch(authority);
    const baselineFile = path.join(notes, 'fleet-z/enclosure_baseline.json');
    fs.writeFileSync(baselineFile, JSON.stringify(authority));

    const date = '2026-09-07';
    const query = { terrarium: 'fleet-z', start: date, end: date, types: 'note' };
    const initialTimeline = await timeline(cookie, query);
    expect(initialTimeline.status).toBe(200);
    expect(initialTimeline.body.items).toHaveLength(0);

    // 1. Create a resident note via POST /api/resident-notes
    const opId1 = '123e4567-e89b-42d3-a456-000000000001';
    const createRes = await request(app)
      .post('/api/resident-notes')
      .query({ terrarium: 'fleet-z', resident_id: 'res-1' })
      .set('Cookie', cookie)
      .send({ operation_id: opId1, context_epoch: authority.context_epoch, date, note: 'Initial gecko observation' });
    expect(createRes.status).toBe(201);

    // Helper to send one-shot refresh then poll without refresh flag
    async function refreshTimeline(q) {
      const res = await request(app).get('/api/timeline').query({ ...q, refresh: 'true' }).set('Cookie', cookie);
      if (res.status !== 202) return res;
      return timeline(cookie, q);
    }

    // 2. Refresh timeline (with refresh=true) -> see the newly appended resident note
    const afterCreate = await refreshTimeline(query);
    expect(afterCreate.status).toBe(200);
    const residentItem = afterCreate.body.items.find(item => item.kind === 'resident');
    expect(residentItem).toBeDefined();
    expect(residentItem).toMatchObject({
      type: 'note',
      kind: 'resident',
      date,
      note_id: opId1,
      resident: { id: 'res-1', name: 'Gecko Resident', archived: false, context_epoch: authority.context_epoch },
      note: 'Initial gecko observation',
      edited: false,
      unavailable: false
    });

    // 3. Edit the resident note via POST /api/resident-notes/:noteId/revisions
    const opId2 = '123e4567-e89b-42d3-a456-000000000002';
    const editRes = await request(app)
      .post(`/api/resident-notes/${opId1}/revisions`)
      .query({ terrarium: 'fleet-z', resident_id: 'res-1' })
      .set('Cookie', cookie)
      .send({ operation_id: opId2, context_epoch: authority.context_epoch, revises: opId1, note: 'Updated gecko observation' });
    expect(editRes.status).toBe(201);

    // 4. Refresh timeline -> see the edited note (same id, edited: true, effective text)
    const afterEdit = await refreshTimeline(query);
    expect(afterEdit.status).toBe(200);
    const updatedItem = afterEdit.body.items.find(item => item.kind === 'resident');
    expect(updatedItem).toBeDefined();
    expect(updatedItem.id).toBe(residentItem.id); // Same stable id!
    expect(updatedItem).toMatchObject({
      type: 'note',
      kind: 'resident',
      note: 'Updated gecko observation',
      edited: true,
      unavailable: false
    });

    // 5. Authority load failure -> note source fails (status: 'unavailable')
    fs.writeFileSync(baselineFile, 'corrupt-not-json');
    const afterCorrupt = await refreshTimeline(query);
    if (afterCorrupt.status === 200) {
      expect(afterCorrupt.body.sources?.note?.status).toBe('unavailable');
    } else {
      expect(afterCorrupt.status).toBe(503);
    }
  }, 20000);
  test('demo scope uses demo workspace resident authority', async () => {
    const cookie = await login();
    const provision = await request(app).post('/api/demo/provision').set('Cookie', cookie).send({ anchorDate: '2026-09-07' });
    expect(provision.status).toBe(201);

    const demoNotesDir = path.join(root, 'demo');
    const workspaces = fs.readdirSync(demoNotesDir).filter(name => fs.statSync(path.join(demoNotesDir, name)).isDirectory());
    expect(workspaces.length).toBeGreaterThan(0);
    const demoWorkspaceDir = path.join(demoNotesDir, workspaces[0], 'demo-arcadia');
    const demoObsDir = path.join(demoWorkspaceDir, 'observations');

    const demoNote = {
      type: 'resident_note',
      version: 1,
      note_id: '123e4567-e89b-42d3-a456-000000000088',
      revision_id: '123e4567-e89b-42d3-a456-000000000088',
      revises: null,
      terrarium_id: 'demo-arcadia',
      resident_id: 'godofredo',
      date: '2026-09-07',
      note: 'Demo observation of godofredo',
      source: null,
      context_epoch: 'epoch-1',
      entered_at: '2026-09-07T12:00:00.000Z',
      actor: { kind: 'demo', label: 'Demo keeper' },
      request_hash: 'a'.repeat(64)
    };
    fs.appendFileSync(path.join(demoObsDir, '2026-09-07-observations.jsonl'), JSON.stringify(demoNote) + '\n');

    const query = { terrarium: 'demo-arcadia', start: '2026-09-07', end: '2026-09-07', types: 'note' };
    const res = await request(app).get('/api/timeline').query({ ...query, refresh: 'true' }).set('Cookie', cookie);
    const timelineRes = res.status === 202 ? await timeline(cookie, query) : res;
    expect(timelineRes.status).toBe(200);
    const item = timelineRes.body.items.find(it => it.note_id === '123e4567-e89b-42d3-a456-000000000088');
    expect(item).toBeDefined();
    expect(item.resident.id).toBe('godofredo');
    expect(item.resident.name).toBe('Godofredo');
    expect(item.resident.archived).toBe(false);
  }, 20000);
  test('real camera ownership and latest Pi named probes compose without target coupling', async () => {
    const cookie = await login();
    fs.writeFileSync(path.join(notes, 'terrariums.json'), JSON.stringify({ default_terrarium: 'fleet-z', terrariums: [
      { id: 'fleet-z', name: 'Named', camera_prefix: 'scope-z', has_camera: true, has_sensors: true }
    ] }));
    const date = '2026-09-07', directory = path.join(root, 'camera/2026/09/07'); fs.mkdirSync(directory, { recursive: true });
    const bytes = Buffer.from([255, 216, 255, 217]); fs.writeFileSync(path.join(directory, 'scope-z_20260907120000.jpg'), bytes);
    fs.writeFileSync(path.join(notes, 'fleet-z/enclosure_baseline.json'), 'invalid-json');
    const service = app.__runtimeContext.services.sensors;
    const fetch = jest.spyOn(service, 'fetchLatest').mockResolvedValue({ contract_version: 'sensor-telemetry-v2', timestamp: new Date().toISOString(),
      probe_series: [{ series_id: 'logical', name: 'Canopy' }], readings: { logical: { temp_c: 0, humidity_pct: 42 } } });
    const overview = await request(app).get('/api/overview').set('Cookie', cookie);
    expect(overview.status).toBe(200); expect(overview.body.items[0].targets.status).toBe('unavailable');
    expect(overview.body.items[0].sensors.probes[0]).toMatchObject({ label: 'Canopy', temperature_c: 0 });
    expect(fetch).toHaveBeenCalledWith(expect.objectContaining({ id: 'fleet-z' }), { format: 'v2', timeoutMs: 4000 });
    const result = await timeline(cookie, { terrarium: 'fleet-z', start: date, types: 'camera' });
    expect(result.body.items).toHaveLength(1);
    expect((await request(app).get(result.body.items[0].media.original_url).set('Cookie', cookie)).body).toEqual(bytes);
    fetch.mockRestore();
  }, 20000);
  test('demo reset fences prior timeline cursors and media references', async () => {
    const cookie = await login();
    const demo = await request(app).post('/api/demo/provision').set('Cookie', cookie).send({ anchorDate: '2026-09-07' });
    expect(demo.status).toBe(201);
    const query = { terrarium: 'demo-arcadia', start: '2026-09-07', types: 'camera', limit: '1' };
    const first = await timeline(cookie, query);
    expect(first.status).toBe(200); expect(first.body.items[0].media.original_url).toBeTruthy();
    const url = first.body.items[0].media.original_url;
    expect((await request(app).get(url).set('Cookie', cookie)).status).toBe(200);
    const thumbnail = await request(app).get(first.body.items[0].media.thumbnail_url).set('Cookie', cookie);
    expect(thumbnail.status).toBe(200); expect(thumbnail.headers['content-type']).toMatch(/image\/jpeg/);
    expect((await request(app).post('/api/demo/reset').set('Cookie', cookie)
      .set('X-Gaia-Demo-Generation', demo.body.generation).send({ anchorDate: '2026-09-07' })).status).toBe(200);
    expect((await timeline(cookie, { ...query, cursor: first.body.next_cursor })).status).toBe(409);
    expect((await request(app).get(url).set('Cookie', cookie)).status).toBe(404);
    expect((await request(app).post('/api/auth/logout').set('Cookie', cookie)).status).toBe(200);
    expect((await request(app).get('/api/overview').set('Cookie', cookie)).status).toBe(401);
  }, 20000);
});
