'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSensorsService } = require('../lib/services/sensors');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'services-sensors-trends-'));

function resetRoot() {
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
}

function localDate(date = new Date('2026-07-10T12:00:00')) {
  const pad = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function sensorDeps(overrides = {}) {
  return {
    fs,
    path,
    notesDir: path.join(root, 'notes'),
    terrariumIdPattern: /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/,
    piClient: { getJson: jest.fn(async () => []), postJson: jest.fn(async () => ({ probes: [] })) },
    piOfflinePayload: jest.fn(message => ({ message })),
    getSensorTerrariumParam: jest.fn(terrarium => terrarium.sensor_id || terrarium.id),
    sensorMapTargetsReference: jest.fn(() => true),
    ensureReferenceZone: jest.fn(() => 'ensured'),
    writeSensorLogAtomic: jest.fn(() => 'written'),
    getLocalDateStr: jest.fn(localDate),
    ...overrides
  };
}

beforeEach(resetRoot);
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe('sensors service', () => {
  test('rejects invalid ranges, unsupported events, and invalid pagination defaults', async () => {
    const service = createSensorsService(sensorDeps({
      selectedSource: 'server',
      canonicalPageReader: jest.fn()
    }));
    await expect(service.fetchHistory('primary', 'bad', '2026-07-01T00:00:00Z'))
      .rejects.toMatchObject({ code: 'SENSOR_QUERY_RANGE_INVALID' });
    expect(() => service.projectCanonicalRows([{
      event_type: 'unknown',
      observed_at_utc: '2026-07-01T00:00:00Z'
    }])).toThrow(expect.objectContaining({ code: 'SENSOR_HISTORY_INVALID_ROW' }));
    await expect(service.fetchCanonicalHistory('primary', '2026-07-01T00:00:00Z', '2026-07-01T01:00:00Z', { limit: 0 }))
      .rejects.toMatchObject({ code: 'SENSOR_QUERY_PAGE_INVALID' });
    await expect(service.fetchCanonicalHistory('primary', '2026-07-01T00:00:00Z', '2026-07-01T01:00:00Z', { limit: 1001 }))
      .rejects.toMatchObject({ code: 'SENSOR_QUERY_PAGE_INVALID' });
  });

  test('adds the default error code when Pi history presence fails without one', async () => {
    const transport = new Error('Pi unavailable');
    const service = createSensorsService(sensorDeps({
      piClient: { postJson: jest.fn().mockRejectedValue(transport) }
    }));
    await expect(service.checkHistoryPresence({ probes: [] }))
      .rejects.toMatchObject({ code: 'SENSOR_HISTORY_PRESENCE_UNAVAILABLE' });
    expect(transport.code).toBe('SENSOR_HISTORY_PRESENCE_UNAVAILABLE');
  });

  test('checkHistoryPresence delegates exact V8 identities directly to authority without Pi normalization', async () => {
    const authority = { historyPresence: jest.fn().mockReturnValue({ probes: [{ channel: 0, terrarium: 'primary', label: 'Upper', has_history: true, last: '2025-01-01T00:00:00.000Z' }] }), listEvents: jest.fn(), fetchCanonicalHistory: jest.fn() };
    const piClient = { postJson: jest.fn().mockResolvedValue({ probes: [{ channel: 0, terrarium: 'primary', label: 'Upper' }] }), getJson: jest.fn() };
    const service = createSensorsService(sensorDeps({ selectedSource: 'server', piClient, sensorAuthority: authority }));
    await expect(service.checkHistoryPresence({ probes: [{ channel: 0, terrarium: 'primary', label: 'Upper' }] })).resolves.toEqual(expect.objectContaining({ probes: [expect.objectContaining({ has_history: true })] }));
    expect(piClient.postJson).not.toHaveBeenCalled();
    expect(authority.historyPresence).toHaveBeenCalledTimes(1);
    expect(authority.historyPresence).toHaveBeenCalledWith({ probes: [{ channel: 0, terrarium: 'primary', label: 'Upper' }] });
    expect(authority.listEvents).not.toHaveBeenCalled();
    expect(authority.fetchCanonicalHistory).not.toHaveBeenCalled();
  });

  test('checkHistoryPresence normalizes Pi counts and preserves one history-exists delegation', async () => {
    const piClient = { postJson: jest.fn().mockResolvedValue({ probes: [
      { channel: 0, terrarium: 'primary', label: 'Upper', count: 3, last: '2025-01-01T00:00:00.000Z' },
      { channel: 1, terrarium: 'primary', label: 'Lower', count: 0, last: null }
    ] }) };
    const service = createSensorsService(sensorDeps({ selectedSource: 'pi', piClient }));
    await expect(service.checkHistoryPresence({ probes: [] })).resolves.toEqual({ probes: [
      { channel: 0, terrarium: 'primary', label: 'Upper', has_history: true, last: '2025-01-01T00:00:00.000Z' },
      { channel: 1, terrarium: 'primary', label: 'Lower', has_history: false, last: null }
    ] });
    expect(piClient.postJson).toHaveBeenCalledWith('/api/sensors/history/exists', { probes: [] });
    expect(piClient.postJson).toHaveBeenCalledTimes(1);
  });

  test('adds the default error code when Pi presence transport fails', async () => {
    const transport = new Error('Pi unavailable');
    const service = createSensorsService(sensorDeps({ selectedSource: 'pi', piClient: { postJson: jest.fn().mockRejectedValue(transport) } }));
    await expect(service.checkHistoryPresence({})).rejects.toMatchObject({ code: 'SENSOR_HISTORY_PRESENCE_UNAVAILABLE' });
  });

  test('checkHistoryPresence fails closed when server authority is unavailable and ignores Pi normalization transport', async () => {
    const piClient = { postJson: jest.fn().mockRejectedValue(new Error('Pi unavailable')) };
    const unavailable = createSensorsService(sensorDeps({ selectedSource: 'server', piClient }));
    await expect(unavailable.checkHistoryPresence({})).rejects.toMatchObject({ code: 'SENSOR_HISTORY_UNAVAILABLE' });
    expect(piClient.postJson).not.toHaveBeenCalled();
    const malformedPi = createSensorsService(sensorDeps({ selectedSource: 'pi', piClient: { postJson: jest.fn().mockResolvedValue({ probes: [{ channel: 0, count: '1' }] }) } }));
    await expect(malformedPi.checkHistoryPresence({})).rejects.toMatchObject({ code: 'SENSOR_HISTORY_PRESENCE_MALFORMED' });
    const malformedShape = createSensorsService(sensorDeps({ selectedSource: 'pi', piClient: { postJson: jest.fn().mockResolvedValue({ exists: true }) } }));
    await expect(malformedShape.checkHistoryPresence({})).rejects.toMatchObject({ code: 'SENSOR_HISTORY_PRESENCE_MALFORMED' });
  });
  test('selects server history exclusively and projects canonical rows with bounded cursors', async()=>{const piClient={getJson:jest.fn()},pageReader=jest.fn().mockResolvedValueOnce({rows:[{rowid:1,event_type:'reading',observed_at_utc:'2026-07-01T00:00:00.000Z',label:'Upper',calibrated_value:24,calibrated_unit:'C'},{rowid:2,event_type:'reading',observed_at_utc:'2026-07-01T00:00:00.000Z',label:'Upper',calibrated_value:60,calibrated_unit:'%'},{rowid:3,event_type:'heater_marker',observed_at_utc:'2026-07-01T00:15:00.000Z',heater_state:'on'},{rowid:4,event_type:'gap_marker',observed_at_utc:'2026-07-01T00:30:00.000Z',gap_range_end:9,gap_reason:'local_storage'}],nextCursor:{observedAtUtc:'2026-07-01T00:30:00.000Z',rowid:4}}).mockResolvedValueOnce({rows:[],nextCursor:null});const service=createSensorsService(sensorDeps({selectedSource:'server',canonicalPageReader:pageReader,piClient}));const result=await service.fetchHistory('primary','2026-07-01T00:00:00.000Z','2026-07-02T00:00:00.000Z');expect(result.source).toBe('server');expect(result.rows).toHaveLength(3);expect(result.rows[0].probes).toEqual({Upper:{temp_c:24,humidity_pct:60}});expect(result.rows[1]).toMatchObject({heater_active:true,probes:{}});expect(result.nextCursor).toBeNull();expect(piClient.getJson).not.toHaveBeenCalled();});

  test('walks all canonical pages and fails closed on source, unit, duplicate, and cursor errors',async()=>{const pageReader=jest.fn().mockResolvedValueOnce({rows:[{rowid:1,event_type:'reading',observed_at_utc:'2026-01-01T00:00:00.000Z',label:'A',calibrated_value:1,calibrated_unit:'C'}],nextCursor:{observedAtUtc:'2026-01-01T00:00:00.000Z',rowid:1}}).mockResolvedValueOnce({rows:[{rowid:2,event_type:'reading',observed_at_utc:'2026-01-02T00:00:00.000Z',label:'A',calibrated_value:2,calibrated_unit:'C'}],nextCursor:{observedAtUtc:'2026-01-02T00:00:00.000Z',rowid:2}}).mockResolvedValueOnce({rows:[{rowid:3,event_type:'reading',observed_at_utc:'2026-01-02T00:00:00.000Z',label:'A',calibrated_value:2,calibrated_unit:'C'}],nextCursor:null});const service=createSensorsService(sensorDeps({selectedSource:'server',canonicalPageReader:pageReader}));await expect(service.fetchAllCanonicalHistory('primary','2026-01-01T00:00:00.000Z','2026-01-03T00:00:00.000Z')).resolves.toHaveLength(2);expect(()=>service.projectCanonicalRows([{event_type:'reading',observed_at_utc:'2026-01-01T00:00:00.000Z',label:'A',calibrated_value:1,calibrated_unit:'F'}])).toThrow(expect.objectContaining({code:'SENSOR_HISTORY_UNSUPPORTED_UNIT'}));expect(()=>service.projectCanonicalRows([{event_type:'reading',observed_at_utc:'2026-01-01T00:00:00.000Z',label:'A',calibrated_value:1,calibrated_unit:'C'},{event_type:'reading',observed_at_utc:'2026-01-01T00:00:00.000Z',label:'A',calibrated_value:2,calibrated_unit:'C'}])).toThrow(expect.objectContaining({code:'SENSOR_HISTORY_DUPLICATE'}));expect(()=>service.decodeHistoryCursor('bad')).toThrow(expect.objectContaining({code:'SENSOR_QUERY_PAGE_INVALID'}));await expect(createSensorsService(sensorDeps({selectedSource:'wrong'})).fetchHistory('x','2026-01-01','2026-01-02')).rejects.toMatchObject({code:'SENSOR_HISTORY_SOURCE_INVALID'});});

  test('preserves complete groups, stitches a split trailing group, and resumes lookahead once', async () => {
    const pages = [
      { rows: [{ rowid: 1, event_type: 'reading', observed_at_utc: '2026-07-01T00:00:00.000Z', label: 'A', calibrated_value: 20, calibrated_unit: 'C' }, { rowid: 2, event_type: 'reading', observed_at_utc: '2026-07-01T00:00:00.000Z', label: 'A', calibrated_value: 50, calibrated_unit: '%' }, { rowid: 3, event_type: 'reading', observed_at_utc: '2026-07-01T00:15:00.000Z', label: 'B', calibrated_value: 21, calibrated_unit: 'C' }], nextCursor: { observedAtUtc: '2026-07-01T00:15:00.000Z', rowid: 3 } },
      { rows: [{ rowid: 4, event_type: 'reading', observed_at_utc: '2026-07-01T00:15:00.000Z', label: 'B', calibrated_value: 55, calibrated_unit: '%' }, { rowid: 5, event_type: 'reading', observed_at_utc: '2026-07-01T00:30:00.000Z', label: 'C', calibrated_value: 22, calibrated_unit: 'C' }], nextCursor: null }
    ];
    const reader = jest.fn(async () => pages.shift()); const service = createSensorsService(sensorDeps({ selectedSource: 'server', canonicalPageReader: reader }));
    const first = await service.fetchCanonicalHistory('primary', '2026-07-01T00:00:00.000Z', '2026-07-02T00:00:00.000Z', { limit: 3 });
    expect(first.rows.map(row => row.timestamp)).toEqual(['2026-07-01T00:00:00.000Z', '2026-07-01T00:15:00.000Z']);
    expect(service.decodeHistoryCursor(first.nextCursor)).toEqual({ observedAtUtc: '2026-07-01T00:15:00.000Z', rowid: 4 });
  });

  test('rejects a timestamp group larger than 1000 raw events', async () => {
    const timestamp = '2026-07-01T00:00:00.000Z';
    const reader = jest.fn(async () => ({ rows: Array.from({ length: 1001 }, (_, index) => ({ rowid: index + 1, event_type: 'reading', observed_at_utc: timestamp, label: `probe-${index}`, calibrated_value: index, calibrated_unit: 'C' })), nextCursor: null }));
    const service = createSensorsService(sensorDeps({ selectedSource: 'server', canonicalPageReader: reader }));
    await expect(service.fetchCanonicalHistory('primary', timestamp, '2026-07-02T00:00:00.000Z')).rejects.toMatchObject({ code: 'SENSOR_HISTORY_TIMESTAMP_GROUP_TOO_LARGE' });
  });

  test('rejects more than 400000 raw events across pages without returning partial results', async () => {
    const timestamp = '2026-07-01T00:00:00.000Z';
    const reader = jest.fn(async ({ cursor }) => {
      const start = cursor ? cursor.rowid : 0;
      const rows = Array.from({ length: 1000 }, (_, index) => ({ rowid: start + index + 1, event_type: 'reading', observed_at_utc: new Date(Date.parse(timestamp) + (start + index) * 1000).toISOString(), label: 'probe', calibrated_value: start + index, calibrated_unit: 'C' }));
      return { rows, nextCursor: start + 1000 < 401000 ? { observedAtUtc: rows[rows.length - 1].observed_at_utc, rowid: start + 1000 } : null };
    });
    const service = createSensorsService(sensorDeps({ selectedSource: 'server', canonicalPageReader: reader }));
    await expect(service.fetchAllCanonicalHistory('primary', timestamp, '2026-07-02T00:00:00.000Z')).rejects.toMatchObject({ code: 'SENSOR_HISTORY_RESULT_TOO_LARGE' });
  });

  test('heater marker owns a shared timestamp and excludes its probes', () => {
    const timestamp = '2026-07-01T00:00:00.000Z';
    const service = createSensorsService(sensorDeps());
    expect(service.projectCanonicalRows([
      { rowid: 1, event_type: 'reading', observed_at_utc: timestamp, label: 'probe', calibrated_value: 22, calibrated_unit: 'C' },
      { rowid: 2, event_type: 'heater_marker', observed_at_utc: timestamp, heater_state: 'on' }
    ])).toEqual([{ timestamp, heater_active: true, probes: {} }]);
  });

  test('rejects a non-progressing pagination cursor', async () => {
    const timestamp = '2026-07-01T00:00:00.000Z';
    const cursor = { observedAtUtc: timestamp, rowid: 1 };
    const reader = jest.fn().mockResolvedValueOnce({ rows: [{ rowid: 1, event_type: 'reading', observed_at_utc: timestamp, label: 'probe', calibrated_value: 22, calibrated_unit: 'C' }], nextCursor: cursor }).mockResolvedValueOnce({ rows: [{ rowid: 1, event_type: 'reading', observed_at_utc: timestamp, label: 'probe', calibrated_value: 22, calibrated_unit: 'C' }], nextCursor: cursor });
    const service = createSensorsService(sensorDeps({ selectedSource: 'server', canonicalPageReader: reader }));
    await expect(service.fetchCanonicalHistory('primary', timestamp, '2026-07-02T00:00:00.000Z')).rejects.toMatchObject({ code: 'SENSOR_QUERY_PAGE_INVALID' });
  });

  test('breaks an exhausted trailing-group loop without a continuation cursor', async () => {
    const timestamp = '2026-07-01T00:00:00Z';
    const cursor1 = { observedAtUtc: timestamp, rowid: 1 };
    const cursor2 = { observedAtUtc: timestamp, rowid: 2 };
    const cursor3 = { observedAtUtc: timestamp, rowid: 3 };
    const exhaustedPage = {
      rows: [{ rowid: 3, event_type: 'reading', observed_at_utc: timestamp, label: 'probe', calibrated_value: 22, calibrated_unit: 'C' }],
      get nextCursor() {
        // Validation, the loop's cursor read, and the boundary check must all
        // see a valid advancing cursor.  The next loop read then sees the
        // exhausted authority and takes line 151's break.
        this.reads = (this.reads || 0) + 1;
        return this.reads < 4 ? cursor3 : null;
      }
    };
    const reader = jest.fn()
      .mockResolvedValueOnce({
        rows: [{ rowid: 1, event_type: 'reading', observed_at_utc: timestamp, label: 'probe', calibrated_value: 22, calibrated_unit: 'C' }],
        nextCursor: cursor1
      })
      .mockResolvedValueOnce({
        rows: [{ rowid: 2, event_type: 'reading', observed_at_utc: timestamp, label: 'probe', calibrated_value: 22, calibrated_unit: 'C' }],
        nextCursor: cursor2
      })
      .mockResolvedValueOnce(exhaustedPage);
    const service = createSensorsService(sensorDeps({ selectedSource: 'server', canonicalPageReader: reader }));
    await expect(service.fetchCanonicalHistory('primary', timestamp, '2026-07-02')).resolves.toMatchObject({ nextCursor: null });
    expect(reader).toHaveBeenCalledTimes(3);
    expect(reader.mock.calls.map(([input]) => input.cursor)).toEqual([null, cursor1, cursor2]);
  });

  test('rejects an empty initial page with a continuation cursor', async () => {
    const cursor = { observedAtUtc: '2026-07-01T00:00:00Z', rowid: 1 };
    const reader = jest.fn().mockResolvedValue({ rows: [], nextCursor: cursor });
    const service = createSensorsService(sensorDeps({ selectedSource: 'server', canonicalPageReader: reader }));
    await expect(service.fetchCanonicalHistory('primary', '2026-07-01', '2026-07-02')).rejects.toMatchObject({ code: 'SENSOR_HISTORY_INVALID_PAGE' });
    expect(reader).toHaveBeenCalledWith(expect.objectContaining({ cursor: null }));
  });

  test('passes default bodies to both presence transports', async () => {
    const piPost = jest.fn().mockResolvedValue({ probes: [] });
    await expect(createSensorsService(sensorDeps({ selectedSource: 'pi', piClient: { postJson: piPost } })).checkHistoryPresence())
      .resolves.toEqual({ probes: [] });
    expect(piPost).toHaveBeenCalledWith('/api/sensors/history/exists', {});

    const authority = { historyPresence: jest.fn().mockReturnValue({ probes: [] }) };
    await expect(createSensorsService(sensorDeps({ selectedSource: 'server', sensorAuthority: authority })).checkHistoryPresence())
      .resolves.toEqual({ probes: [] });
    expect(authority.historyPresence).toHaveBeenCalledWith({});
  });

  test('preserves existing presence transport error codes for Pi and server authority', async () => {
    const piError = Object.assign(new Error('Pi unavailable'), { code: 'PI_TIMEOUT' });
    const pi = createSensorsService(sensorDeps({ selectedSource: 'pi', piClient: { postJson: jest.fn().mockRejectedValue(piError) } }));
    await expect(pi.checkHistoryPresence({})).rejects.toMatchObject({ code: 'PI_TIMEOUT' });
    const authorityError = Object.assign(new Error('Authority unavailable'), { code: 'AUTHORITY_TIMEOUT' });
    const server = createSensorsService(sensorDeps({ selectedSource: 'server', sensorAuthority: { historyPresence: jest.fn(() => { throw authorityError; }) } }));
    await expect(server.checkHistoryPresence({})).rejects.toMatchObject({ code: 'AUTHORITY_TIMEOUT' });
  });

  test('rejects rows that move backwards in a canonical page', async () => {
    const reader = jest.fn().mockResolvedValue({ rows: [
      { rowid: 2, event_type: 'reading', observed_at_utc: '2026-07-01T00:01:00Z', label: 'probe', calibrated_value: 22, calibrated_unit: 'C' },
      { rowid: 1, event_type: 'reading', observed_at_utc: '2026-07-01T00:00:00Z', label: 'probe', calibrated_value: 21, calibrated_unit: 'C' }
    ], nextCursor: null });
    const service = createSensorsService(sensorDeps({ selectedSource: 'server', canonicalPageReader: reader }));
    await expect(service.fetchCanonicalHistory('primary', '2026-07-01', '2026-07-02'))
      .rejects.toMatchObject({ code: 'SENSOR_HISTORY_INVALID_PAGE' });
  });

  test('rejects an empty continuation page and accepts an empty full-history result', async () => {
    const timestamp = '2026-07-01T00:00:00Z';
    const reader = jest.fn()
      .mockResolvedValueOnce({ rows: [{ rowid: 1, event_type: 'reading', observed_at_utc: timestamp, label: 'probe', calibrated_value: 22, calibrated_unit: 'C' }], nextCursor: { observedAtUtc: timestamp, rowid: 1 } })
      .mockResolvedValueOnce({ rows: [], nextCursor: { observedAtUtc: timestamp, rowid: 2 } });
    const service = createSensorsService(sensorDeps({ selectedSource: 'server', canonicalPageReader: reader }));
    await expect(service.fetchCanonicalHistory('primary', timestamp, '2026-07-02')).rejects.toMatchObject({ code: 'SENSOR_HISTORY_INVALID_PAGE' });

    const empty = createSensorsService(sensorDeps({ selectedSource: 'server', canonicalPageReader: jest.fn().mockResolvedValue({ rows: [], nextCursor: null }) }));
    await expect(empty.fetchAllCanonicalHistory('primary', timestamp, '2026-07-02')).resolves.toEqual([]);
  });

  test('stops cleanly when the trailing page completes without a continuation cursor', async () => {
    const timestamp = '2026-07-01T00:00:00.000Z';
    const reader = jest.fn()
      .mockResolvedValueOnce({
        rows: [{ rowid: 1, event_type: 'reading', observed_at_utc: timestamp, label: 'probe', calibrated_value: 22, calibrated_unit: 'C' }],
        nextCursor: { observedAtUtc: timestamp, rowid: 1 }
      })
      .mockResolvedValueOnce({
        rows: [{ rowid: 2, event_type: 'reading', observed_at_utc: timestamp, label: 'probe', calibrated_value: 22, calibrated_unit: 'C' }],
        nextCursor: null
      });
    const service = createSensorsService(sensorDeps({ selectedSource: 'server', canonicalPageReader: reader }));
    const result = await service.fetchCanonicalHistory('primary', timestamp, '2026-07-02T00:00:00.000Z');
    expect(result.nextCursor).toBeNull();
    expect(result.rows).toEqual([{ timestamp, heater_active: false, probes: { probe: { temp_c: 22 } } }]);
    expect(reader).toHaveBeenCalledTimes(2);
  });

  test('stops at an exhausted trailing group when the authority supplies no next cursor', async () => {
    const timestamp = '2026-07-01T00:00:00.000Z';
    const reader = jest.fn().mockResolvedValue({
      rows: [{ rowid: 1, event_type: 'reading', observed_at_utc: timestamp, label: 'probe', calibrated_value: 22, calibrated_unit: 'C' }],
      nextCursor: null
    });
    const service = createSensorsService(sensorDeps({ selectedSource: 'server', canonicalPageReader: reader }));
    await expect(service.fetchCanonicalHistory('primary', timestamp, '2026-07-02T00:00:00.000Z', { cursor: null }))
      .resolves.toMatchObject({ nextCursor: null, rows: [{ probes: { probe: { temp_c: 22 } } }] });
    expect(reader).toHaveBeenCalledTimes(1);
  });

  test.each([
    [null, 'SENSOR_QUERY_PAGE_INVALID'],
    [{ observedAtUtc: 'bad', rowid: 1 }, 'SENSOR_QUERY_PAGE_INVALID'],
    [{ observedAtUtc: '2026-07-01T00:00:00.000Z', rowid: -1 }, 'SENSOR_QUERY_PAGE_INVALID']
  ])('rejects invalid public cursor input %#', (cursor, code) => {
    const service = createSensorsService(sensorDeps());
    expect(() => service.encodeHistoryCursor(cursor)).toThrow(expect.objectContaining({ code }));
  });

  test.each([123, Buffer.from(JSON.stringify({ nope: true })).toString('base64url'), '%%%'])('rejects malformed public cursor token %#', token => {
    const service = createSensorsService(sensorDeps());
    expect(() => service.decodeHistoryCursor(token)).toThrow(expect.objectContaining({ code: 'SENSOR_QUERY_PAGE_INVALID' }));
  });

  test('covers canonical projection validation and metric fallbacks', () => {
    const service = createSensorsService(sensorDeps());
    const invalidRows = [
      [{ observed_at_utc: 'bad' }, 'SENSOR_HISTORY_INVALID_ROW'],
      [{ observed_at_utc: '2026-07-01T00:00:00Z', event_type: 'reading', calibrated_value: Infinity, raw_value: 1, label: 'A', raw_unit: 'C' }, null],
      [{ observed_at_utc: '2026-07-01T00:00:00Z', event_type: 'reading', calibrated_value: 1, calibrated_unit: 'C' }, 'SENSOR_HISTORY_INVALID_ROW']
    ];
    for (const [row, code] of invalidRows) {
      if (code) expect(() => service.projectCanonicalRows([row])).toThrow(expect.objectContaining({ code }));
      else expect(service.projectCanonicalRows([row])).toEqual([]);
    }
    expect(service.projectCanonicalRows([{
      observed_at_utc: '2026-07-01T00:00:00Z', event_type: 'reading',
      calibrated_value: null, calibrated_unit: null, raw_value: 42, raw_unit: 'C', label: 'A'
    }])).toEqual([{ timestamp: '2026-07-01T00:00:00Z', heater_active: false, probes: { A: { temp_c: 42 } } }]);
    expect(() => service.projectCanonicalRows([
      { observed_at_utc: '2026-07-01T00:00:00Z', event_type: 'heater_marker', heater_state: 'on' },
      { observed_at_utc: '2026-07-01T00:00:00Z', event_type: 'heater_marker', heater_state: 'off' }
    ])).toThrow(expect.objectContaining({ code: 'SENSOR_HISTORY_DUPLICATE' }));
  });

  test.each([
    [{ rows: null, nextCursor: null }, 'SENSOR_HISTORY_INVALID_PAGE'],
    [{ rows: [], nextCursor: { observedAtUtc: '2026-07-01T00:00:00Z', rowid: 1 } }, 'SENSOR_HISTORY_INVALID_PAGE']
  ])('rejects malformed canonical pages %#', async (page, code) => {
    const service = createSensorsService(sensorDeps({ selectedSource: 'server', canonicalPageReader: jest.fn().mockResolvedValue(page) }));
    await expect(service.fetchCanonicalHistory('primary', '2026-07-01', '2026-07-02')).rejects.toMatchObject({ code });
  });

  test('uses an object listEvents reader and rejects unavailable canonical history', async () => {
    const reader = jest.fn().mockResolvedValue({ rows: [], nextCursor: null });
    const objectReader = createSensorsService(sensorDeps({ selectedSource: 'server', canonicalPageReader: { listEvents: reader } }));
    await expect(objectReader.fetchCanonicalHistory('primary', '2026-07-01', '2026-07-02')).resolves.toMatchObject({ rows: [] });
    const unavailable = createSensorsService(sensorDeps({ selectedSource: 'server', canonicalPageReader: null }));
    await expect(unavailable.fetchCanonicalHistory('primary', '2026-07-01', '2026-07-02')).rejects.toMatchObject({ code: 'SENSOR_HISTORY_UNAVAILABLE' });
  });

  test.each([
    [{ rowid: 1, event_type: 'reading', observed_at_utc: 'bad' }, 'SENSOR_HISTORY_INVALID_ROW'],
    [{ rowid: 'not-a-rowid', event_type: 'reading', observed_at_utc: '2026-07-02T00:00:00Z', label: 'A', calibrated_value: 1, calibrated_unit: 'C' }, 'SENSOR_HISTORY_INVALID_PAGE'],
    [{ rowid: -1, event_type: 'reading', observed_at_utc: '2026-07-01T00:00:00Z', label: 'A', calibrated_value: 1, calibrated_unit: 'C' }, 'SENSOR_HISTORY_INVALID_PAGE']
  ])('rejects invalid canonical rows while appending %#', async (row, code) => {
    const reader = jest.fn().mockResolvedValue({ rows: [
      { rowid: 1, event_type: 'reading', observed_at_utc: '2026-07-01T00:00:00Z', label: 'A', calibrated_value: 1, calibrated_unit: 'C' }, row
    ], nextCursor: null });
    const service = createSensorsService(sensorDeps({ selectedSource: 'server', canonicalPageReader: reader }));
    await expect(service.fetchCanonicalHistory('primary', '2026-07-01', '2026-07-03')).rejects.toMatchObject({ code });
  });

  test('rejects missing authority and invalid history source through presence API', async () => {
    const invalid = createSensorsService(sensorDeps({ selectedSource: 'wrong' }));
    await expect(invalid.checkHistoryPresence({})).rejects.toMatchObject({ code: 'SENSOR_HISTORY_SOURCE_INVALID' });
    const unavailable = createSensorsService(sensorDeps({ selectedSource: 'server', sensorAuthority: {} }));
    await expect(unavailable.checkHistoryPresence({})).rejects.toMatchObject({ code: 'SENSOR_HISTORY_UNAVAILABLE' });
  });

  test('pi source never calls authority history',async()=>{const canonicalPageReader=jest.fn(),piClient={getJson:jest.fn().mockResolvedValue([])},service=createSensorsService(sensorDeps({selectedSource:'pi',canonicalPageReader,piClient}));await service.fetchHistory('primary','start','end');expect(piClient.getJson).toHaveBeenCalled();expect(canonicalPageReader).not.toHaveBeenCalled();});
  test('passes through injected sensor helpers and fetches encoded Pi history ranges', async () => {
    const deps = sensorDeps({
      piClient: { getJson: jest.fn()
        .mockResolvedValueOnce([{ timestamp: '2026-07-01T00:00:00' }])
        .mockResolvedValueOnce({ not: 'an array' }) }
    });
    const service = createSensorsService(deps);

    expect(service.piOfflinePayload('offline')).toEqual({ message: 'offline' });
    expect(service.getSensorTerrariumParam({ id: 'primary', sensor_id: 'pi primary' })).toBe('pi primary');
    expect(service.sensorMapTargetsReference({ probes: [] })).toBe(true);
    expect(service.ensureReferenceZone()).toBe('ensured');
    expect(service.writeSensorLogAtomic('file', [])).toBe('written');

    await expect(service.fetchPiHistoryRange('pi primary', '2026-07-01T00:00:00', '2026-07-01T23:59:59')).resolves.toEqual([{ timestamp: '2026-07-01T00:00:00' }]);
    await expect(service.fetchPiHistoryRange('pi primary', 'start value', 'end value')).resolves.toEqual([]);
    expect(deps.piClient.getJson).toHaveBeenNthCalledWith(1, '/api/sensors/history?start=2026-07-01T00%3A00%3A00&end=2026-07-01T23%3A59%3A59&terrarium=pi%20primary');
    expect(deps.piClient.getJson).toHaveBeenNthCalledWith(2, '/api/sensors/history?start=start%20value&end=end%20value&terrarium=pi%20primary');
  });

  test('resolves sensor cache directories, date labels, and unavailable cache ranges', () => {
    const deps = sensorDeps();
    const service = createSensorsService(deps);
    const start = new Date('2026-07-01T00:00:00');
    const end = new Date('2026-07-02T23:59:59');

    expect(service.sensorCacheDirForTerrariumId('')).toBeNull();
    expect(service.sensorCacheDirForTerrariumId('../bad')).toBeNull();
    expect(service.sensorCacheDirForTerrariumId('primary')).toBe(path.join(deps.notesDir, 'primary', 'sensors'));
    expect(service.dateLabelsBetween(start, end)).toEqual(['2026-07-01', '2026-07-02']);
    expect(service.readSensorCacheRangeForTerrariumId('', start, end)).toEqual({ rows: [], expectedDays: 2, daysWithRows: 0, available: false });
    expect(service.readSensorCacheRangeForTerrariumId('primary', start, end)).toEqual({ rows: [], expectedDays: 2, daysWithRows: 0, available: false });
  });

  test('reads local sensor cache ranges while skipping missing, invalid, and out-of-window rows', () => {
    const deps = sensorDeps();
    const service = createSensorsService(deps);
    const sensorsDir = service.sensorCacheDirForTerrariumId('primary');
    fs.mkdirSync(sensorsDir, { recursive: true });
    fs.writeFileSync(path.join(sensorsDir, '2026-07-01-sensors.jsonl'), [
      JSON.stringify({ timestamp: '2026-07-01T07:00:00', label: 'kept timestamp' }),
      JSON.stringify({ ts: '2026-07-01T05:59:59', label: 'too early' }),
      JSON.stringify({ timestamp: 'not a date', label: 'invalid date' }),
      JSON.stringify({ label: 'missing timestamp' }),
      '{bad json}',
      ''
    ].join('\n'), 'utf8');
    fs.writeFileSync(path.join(sensorsDir, '2026-07-02-sensors.jsonl'), [
      JSON.stringify({ ts: '2026-07-02T12:00:00', label: 'kept ts' }),
      JSON.stringify({ timestamp: '2026-07-03T01:00:00', label: 'too late' })
    ].join('\n'), 'utf8');

    const result = service.readSensorCacheRangeForTerrariumId(
      'primary',
      new Date('2026-07-01T06:00:00'),
      new Date('2026-07-03T00:00:00')
    );

    expect(result).toEqual({
      rows: [
        { timestamp: '2026-07-01T07:00:00', label: 'kept timestamp' },
        { ts: '2026-07-02T12:00:00', label: 'kept ts' }
      ],
      expectedDays: 3,
      daysWithRows: 2,
      available: true
    });
  });

  test('adds cache metadata for restored and default sensor trend payloads', () => {
    const service = createSensorsService(sensorDeps());

    const sensorsDir = service.sensorCacheDirForTerrariumId('primary');
    fs.mkdirSync(sensorsDir, { recursive: true });
    fs.writeFileSync(path.join(sensorsDir, '2026-07-01-sensors.jsonl'), [
      JSON.stringify({ timestamp: '2026-07-01T08:00:00Z', temp_c: 25 }),
      '{bad json}'
    ].join('\n'), 'utf8');

    expect(service.readSensorCacheForTerrariumDates('primary', ['2026-07-01'])).toEqual({
      rows: [{ timestamp: '2026-07-01T08:00:00Z', temp_c: 25 }],
      expectedDays: 1,
      daysWithRows: 1,
      available: true
    });

    expect(() => createSensorsService({ ...sensorDeps(), trendWindowResolver: null }).resolveSensorTrendWindow({
      as_of: '2026-06-19T12:00:00.000Z'
    })).toThrow('Trend window authority is unavailable.');

    expect(service.addSensorCacheMetadata(
      { source: 'custom', metadata: { existing: true } },
      { expectedDays: 3, daysWithRows: 1, available: true },
      { available: true },
      { sourcePolicy: 'restored_sensor_cache', sourceDetail: 'restored_detail', livePiAvailable: true, livePiUnavailable: true, livePiError: 'offline' }
    )).toEqual({
      source: 'custom',
      metadata: {
        existing: true,
        source_policy: 'restored_sensor_cache',
        source_detail: 'restored_detail',
        cache_available: true,
        cache_days: 1,
        cache_expected_days: 3,
        cache_partial: true,
        live_pi_available: true,
        live_pi_unavailable: true,
        live_pi_error: 'offline',
        ambient_available: true,
        ambient_source: 'local_sensor_cache'
      }
    });

    expect(service.addSensorCacheMetadata({ buckets: [] }, null, null)).toEqual({
      buckets: [],
      source: 'sensor_telemetry',
      metadata: {
        source_policy: 'local_sensor_cache',
        source_detail: 'restored_local_cache',
        cache_available: false,
        cache_days: 0,
        cache_expected_days: 0,
        cache_partial: false,
        live_pi_available: false,
        live_pi_unavailable: false,
        live_pi_error: null,
        ambient_available: false,
        ambient_source: 'unavailable'
      }
    });
  });

  test('fetchAllCanonicalHistory and fetchHistory support format v2 and pi source', async () => {
    const pageReader = jest.fn()
      .mockResolvedValueOnce({
        contract_version: 'sensor-canonical-v1',
        probe_series: [{ series_id: 'p1', recorded_label: 'Top', name: 'Top Basking' }],
        rows: [{ rowid: 1, event_type: 'reading', observed_at_utc: '2026-01-01T00:00:00.000Z', producer_id: 'probe-p1', label: 'Top', calibrated_value: 24, calibrated_unit: 'C' }],
        next_cursor: null
      });
    const resolver = { resolveDescriptor: () => ({ series_id: 'p1', recorded_label: 'Top', name: 'Top Basking' }) };
    const serverService = createSensorsService(sensorDeps({
      selectedSource: 'server',
      canonicalPageReader: pageReader,
      logicalSeriesResolver: resolver
    }));
    const v2History = await serverService.fetchAllCanonicalHistory('primary', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z', { format: 'v2', logicalSeriesResolver: resolver });
    expect(v2History.contract_version).toBe('sensor-telemetry-v2');
    expect(v2History.probe_series).toHaveLength(1);

    const piClient = { getJson: jest.fn().mockResolvedValue([{ timestamp: '2026-01-01T00:00:00.000Z', probes: { Top: { temp_c: 24 } } }]) };
    const piService = createSensorsService(sensorDeps({
      selectedSource: 'pi',
      piClient
    }));
    const piV2 = await piService.fetchHistory('primary', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z', { format: 'v2' });
    expect(piV2.source).toBe('pi');
    expect(piV2.probe_series).toBeDefined();
  });

  test('compileSensorTrendWindow covers all source policies, comparisons, and fallback branches', async () => {
    const resolver = {
      resolve: jest.fn(({ comparison }) => ({
        id: 'w1', mode: 'rolling_24h', range: '1d', range_days: 1, is_rolling: true,
        start_at: '2026-06-18T12:00:00.000Z', end_at: '2026-06-19T12:00:00.000Z',
        start_ms: Date.parse('2026-06-18T12:00:00.000Z'), end_ms: Date.parse('2026-06-19T12:00:00.000Z'),
        timezone: 'Etc/UTC', selected_date: '2026-06-19', civil_start_date: '2026-06-18', civil_end_date: '2026-06-19',
        intersecting_dates: ['2026-06-18', '2026-06-19'],
        ...(comparison ? {
          comparison: {
            id: 'c1', key: 'previous_day', label: 'Previous day', offset: '-1d', unit: 'day', amount: 1,
            mode: 'rolling_24h', range: '1d', range_days: 1, is_rolling: true,
            start_at: '2026-06-17T12:00:00.000Z', end_at: '2026-06-18T12:00:00.000Z',
            start_ms: Date.parse('2026-06-17T12:00:00.000Z'), end_ms: Date.parse('2026-06-18T12:00:00.000Z'),
            timezone: 'Etc/UTC', selected_date: '2026-06-18', civil_start_date: '2026-06-17', civil_end_date: '2026-06-18',
            intersecting_dates: ['2026-06-17', '2026-06-18']
          }
        } : {})
      })),
      civilDate: () => '2026-06-19'
    };

    const baseDeps = sensorDeps({ trendWindowResolver: resolver });
    const service = createSensorsService(baseDeps);

    // 1. Missing terrarium or reference zone
    const emptyNoTerr = await service.compileSensorTrendWindow({
      query: { as_of: '2026-06-19T12:00:00.000Z' },
      tPaths: {},
      referenceZoneId: 'ref',
      isReferenceZone: () => false
    });
    expect(emptyNoTerr.metadata.reason).toBe('no_sensors');

    const emptyRef = await service.compileSensorTrendWindow({
      query: { as_of: '2026-06-19T12:00:00.000Z', comparison: 'previous_day' },
      tPaths: { terrarium: { id: 'ref' } },
      referenceZoneId: 'ref',
      isReferenceZone: () => true
    });
    expect(emptyRef.metadata.reason).toBe('reference_zone');
    expect(emptyRef.comparison).toBeDefined();

    // 2. has_sensors: false without cache
    const noSensorTerr = await service.compileSensorTrendWindow({
      query: { as_of: '2026-06-19T12:00:00.000Z' },
      tPaths: { terrarium: { id: 'primary', has_sensors: false } },
      referenceZoneId: 'ref',
      isReferenceZone: () => false
    });
    expect(noSensorTerr.metadata.reason).toBe('no_sensors');

    // 3. has_sensors: false with cache available and comparison
    const sensorsDir = service.sensorCacheDirForTerrariumId('primary');
    fs.mkdirSync(sensorsDir, { recursive: true });
    fs.writeFileSync(path.join(sensorsDir, '2026-06-18-sensors.jsonl'), JSON.stringify({ timestamp: '2026-06-18T12:30:00.000Z', probes: { Top: { temp_c: 24 } } }) + '\n');
    fs.writeFileSync(path.join(sensorsDir, '2026-06-17-sensors.jsonl'), JSON.stringify({ timestamp: '2026-06-17T12:30:00.000Z', probes: { Top: { temp_c: 23 } } }) + '\n');

    const cachedNoSensor = await service.compileSensorTrendWindow({
      query: { as_of: '2026-06-19T12:00:00.000Z', comparison: 'previous_day' },
      tPaths: { terrarium: { id: 'primary', has_sensors: false } },
      referenceZoneId: 'ref',
      isReferenceZone: () => false
    });
    expect(cachedNoSensor.metadata.source_policy).toBe('restored_sensor_cache');
    expect(cachedNoSensor.comparison).toBeDefined();

    // 4. Server source success with comparison and ambient data (using canonicalPageReader without trendFetchAllCanonicalHistory)
    const pageReader = jest.fn()
      .mockResolvedValueOnce({
        contract_version: 'sensor-canonical-v1',
        probe_series: [{ series_id: 's1', name: 'Primary' }],
        rows: [{ rowid: 1, event_type: 'reading', observed_at_utc: '2026-06-18T12:30:00Z', producer_id: 's1', label: 'Primary', calibrated_value: 24, calibrated_unit: 'C' }],
        next_cursor: null
      })
      .mockResolvedValueOnce({
        contract_version: 'sensor-canonical-v1',
        probe_series: [{ series_id: 'a1', name: 'Ambient' }],
        rows: [{ rowid: 2, event_type: 'reading', observed_at_utc: '2026-06-18T12:30:00Z', producer_id: 'a1', label: 'Ambient', calibrated_value: 20, calibrated_unit: 'C' }],
        next_cursor: null
      })
      .mockResolvedValue({
        contract_version: 'sensor-canonical-v1', probe_series: [], rows: [], next_cursor: null
      });

    const canonicalServerService = createSensorsService({
      ...baseDeps,
      selectedSource: 'server',
      canonicalPageReader: pageReader,
      logicalSeriesResolver: { resolveDescriptor: () => ({ series_id: 's1', name: 'Primary' }) }
    });
    const canonicalServerPayload = await canonicalServerService.compileSensorTrendWindow({
      query: { as_of: '2026-06-19T12:00:00.000Z', comparison: 'previous_day' },
      tPaths: { terrarium: { id: 'primary', has_sensors: true } },
      referenceZoneId: 'ref',
      isReferenceZone: () => false
    });
    expect(canonicalServerPayload.metadata.source_policy).toBe('server_sensor_authority');
    expect(canonicalServerPayload.metadata.ambient_available).toBe(true);
    expect(canonicalServerPayload.comparison).toBeDefined();

    // Demo compileSensorTrendWindow with comparison
    const demoDir = path.join(root, 'demo-sensors');
    expect(service.readSensorCacheForDates(demoDir)).toEqual({ rows: [], expectedDays: 0, daysWithRows: 0, available: false });
    expect(service.readSensorCacheForDates(demoDir, null)).toEqual({ rows: [], expectedDays: 0, daysWithRows: 0, available: false });

    fs.mkdirSync(demoDir, { recursive: true });
    fs.writeFileSync(path.join(demoDir, '2026-06-18-sensors.jsonl'), JSON.stringify({ timestamp: '2026-06-18T12:30:00.000Z', probes: { Top: { temp_c: 24 } } }) + '\n' + JSON.stringify({ timestamp: null }) + '\n');
    fs.writeFileSync(path.join(demoDir, '2026-06-17-sensors.jsonl'), JSON.stringify({ timestamp: '2026-06-17T12:30:00.000Z', probes: { Top: { temp_c: 23 } } }) + '\n');

    const demoPayload = await service.compileSensorTrendWindow({
      query: { as_of: '2026-06-19T12:00:00.000Z', comparison: 'previous_day' },
      tPaths: { demo: true, sensorsDir: demoDir, terrarium: { id: 'demo-arcadia' } },
      referenceZoneId: 'ref',
      isReferenceZone: () => false
    });
    expect(demoPayload.metadata.source_policy).toBe('demo_session_cache');
    expect(demoPayload.comparison).toBeDefined();

    // fetchLatest with timeoutMs
    const piClientWithTimeout = { getJson: jest.fn().mockResolvedValue([]) };
    const latestService = createSensorsService(sensorDeps({ piClient: piClientWithTimeout }));
    await latestService.fetchLatest('primary', { timeoutMs: 5000 });
    expect(piClientWithTimeout.getJson).toHaveBeenCalledWith(expect.any(String), { timeoutMs: 5000 });

    // resolveSensorTrendWindow error forwarding
    const throwingResolverService = createSensorsService(sensorDeps({
      trendWindowResolver: { resolve: () => { throw new Error('range invalid'); } }
    }));
    expect(() => throwingResolverService.resolveSensorTrendWindow({ as_of: '2026-06-19T12:00:00.000Z' }))
      .toThrow('range invalid');

    // 5. Server source failure -> 503
    const failingServerService = createSensorsService({
      ...baseDeps,
      selectedSource: 'server',
      trendFetchAllCanonicalHistory: jest.fn().mockRejectedValue(new Error('server unreachable'))
    });
    await expect(failingServerService.compileSensorTrendWindow({
      query: { as_of: '2026-06-19T12:00:00.000Z' },
      tPaths: { terrarium: { id: 'primary', has_sensors: true } },
      referenceZoneId: 'ref',
      isReferenceZone: () => false
    })).rejects.toMatchObject({ status: 503, code: 'SENSOR_HISTORY_UNAVAILABLE' });

    // 6. Pi source success with comparison
    const piService = createSensorsService({
      ...baseDeps,
      selectedSource: 'pi',
      trendFetchPiHistoryRange: jest.fn().mockResolvedValue([
        { timestamp: '2026-06-18T12:30:00.000Z', probes: { Top: { temp_c: 24 } } }
      ])
    });
    const piPayload = await piService.compileSensorTrendWindow({
      query: { as_of: '2026-06-19T12:00:00.000Z', comparison: 'previous_day' },
      tPaths: { terrarium: { id: 'primary', has_sensors: true } },
      referenceZoneId: 'ref',
      isReferenceZone: () => false
    });
    expect(piPayload.metadata.source_policy).toBe('pi_sensor_history');
    expect(piPayload.comparison).toBeDefined();

    // 7. Pi source failure with cache available (with comparison) -> fallback to restored cache
    const piFailingWithCache = createSensorsService({
      ...baseDeps,
      selectedSource: 'pi',
      trendFetchPiHistoryRange: jest.fn().mockRejectedValue(new Error('pi offline'))
    });
    const fallbackPayload = await piFailingWithCache.compileSensorTrendWindow({
      query: { as_of: '2026-06-19T12:00:00.000Z', comparison: 'previous_day' },
      tPaths: { terrarium: { id: 'primary', has_sensors: true } },
      referenceZoneId: 'ref',
      isReferenceZone: () => false
    });
    expect(fallbackPayload.metadata.source_policy).toBe('restored_sensor_cache');
    expect(fallbackPayload.comparison).toBeDefined();

    // 8. Pi source failure without cache -> 503
    fs.rmSync(path.join(sensorsDir, '2026-06-18-sensors.jsonl'), { force: true });
    fs.rmSync(path.join(sensorsDir, '2026-06-17-sensors.jsonl'), { force: true });
    await expect(piFailingWithCache.compileSensorTrendWindow({
      query: { as_of: '2026-06-19T12:00:00.000Z' },
      tPaths: { terrarium: { id: 'primary', has_sensors: true } },
      referenceZoneId: 'ref',
      isReferenceZone: () => false
    })).rejects.toMatchObject({ status: 503, code: 'SENSOR_HISTORY_UNAVAILABLE' });
  });

  test('summary history preserves supplied heater, fault, unit, reference, and calibration evidence without changing legacy defaults', async () => {
    const instantWindow = { id: 'overview-24h', mode: 'rolling_24h', range: '1d', range_days: 1, is_rolling: false,
      start_at: '2026-07-01T00:00:00.000Z', end_at: '2026-07-02T00:00:00.000Z',
      start_ms: Date.parse('2026-07-01T00:00:00.000Z'), end_ms: Date.parse('2026-07-02T00:00:00.000Z'),
      civil_start_date: '2026-07-01', civil_end_date: '2026-07-01', intersecting_dates: ['2026-07-01'] };
    const raw = [{ timestamp: '2026-07-01T00:15:00.000Z', heater_active: false, probes: {
      Heater: { temp_c: 25, humidity_pct: 60, heater_active: true },
      Fault: { temp_c: 26, humidity_pct: 61, fault_code: 'reported', units: { temp_c: 'C', humidity_pct: '%' } },
      Reference: { temp_c: 27, humidity_pct: 62, role: 'reference' },
      Calibrated: { temp_c: 28, humidity_pct: 63, calibration_available: false }
    } }, { timestamp: '2026-07-02T00:00:00.000Z', probes: { Calibrated: { temp_c: 28, humidity_pct: 63 } } }];
    const readPi = jest.fn(async () => raw);
    const service = createSensorsService(sensorDeps({ selectedSource: 'pi', trendFetchPiHistoryRange: readPi,
      trendWindowResolver: { civilDate: () => '2026-07-02' } }));
    const signal = new AbortController().signal;
    readPi.mockImplementationOnce(async (_id, _from, to, options) => {
      expect(to).toBe('2026-07-02T00:00:01'); expect(options.signal).toBe(signal); return raw;
    });
    const result = await service.loadSensorHistoryWindow({ window: instantWindow,
      tPaths: { terrarium: { id: 'primary', has_sensors: true } }, includeReference: false, includeEndBoundary: true, signal, preserveEvidence: true });
    expect(result.terrariumHistory.rows.map(row => row.timestamp)).toEqual([
      '2026-07-01T00:15:00.000Z', '2026-07-02T00:00:00.000Z'
    ]);
    const readings = result.terrariumHistory.rows[0].readings;
    const descriptors = result.terrariumHistory.probe_series;
    const byLabel = label => readings[descriptors.find(item => item.recorded_label === label).series_id];
    expect(byLabel('Heater').heater_active).toBe(true);
    expect(byLabel('Fault')).toMatchObject({ fault_code: 'reported', units: { temp_c: 'C', humidity_pct: '%' } });
    expect(byLabel('Reference').role).toBe('reference');
    expect(byLabel('Calibrated').calibration_available).toBe(false);
    const legacy = await service.loadSensorHistoryWindow({ window: instantWindow,
      tPaths: { terrarium: { id: 'primary', has_sensors: true } }, includeReference: false });
    expect(legacy.terrariumHistory.rows[0].readings[legacy.terrariumHistory.probe_series[0].series_id]).not.toHaveProperty('fault_code');
  });

  test('allows demo-session history cache under the server history policy but never uses a real cache fallback', async () => {
    const explicit = { id: 'overview-24h', mode: 'rolling_24h', range: '1d', range_days: 1, is_rolling: false,
      start_at: '2026-07-01T00:00:00.000Z', end_at: '2026-07-02T00:00:00.000Z',
      start_ms: Date.parse('2026-07-01T00:00:00.000Z'), end_ms: Date.parse('2026-07-02T00:00:00.000Z'),
      civil_start_date: '2026-07-01', civil_end_date: '2026-07-01', intersecting_dates: ['2026-07-01'] };
    const demoDir = path.join(root, 'demo-summary-sensors'); fs.mkdirSync(demoDir, { recursive: true });
    fs.writeFileSync(path.join(demoDir, '2026-07-01-sensors.jsonl'), JSON.stringify({ timestamp: '2026-07-01T00:15:00.000Z', probes: { Upper: { temp_c: 24 } } }) + '\n');
    const piClient = { getJson: jest.fn() };
    const server = createSensorsService(sensorDeps({ selectedSource: 'server', canonicalPageReader: jest.fn(async () => ({ rows: [], nextCursor: null })),
      trendWindowResolver: { civilDate: () => '2026-07-01' }, piClient }));
    const demo = await server.loadSensorHistoryWindow({ window: explicit,
      tPaths: { demo: true, sensorsDir: demoDir, terrarium: { id: 'demo-arcadia', has_sensors: true } }, includeReference: false,
      yieldEventLoop: async () => {} });
    expect(demo.source).toBe('demo_session_cache');
    expect(demo.terrariumHistory.rows).toHaveLength(1);
    expect(piClient.getJson).not.toHaveBeenCalled();
    const realDir = path.join(root, 'primary', 'sensors'); fs.mkdirSync(realDir, { recursive: true });
    fs.writeFileSync(path.join(realDir, '2026-07-01-sensors.jsonl'), JSON.stringify({ timestamp: '2026-07-01T00:15:00.000Z', probes: { Upper: { temp_c: 24 } } }) + '\n');
    const noFallback = await server.loadSensorHistoryWindow({ window: explicit,
      tPaths: { terrarium: { id: 'primary', has_sensors: true } }, includeReference: false });
    expect(noFallback.terrariumHistory.rows).toHaveLength(0);
    expect(noFallback.source).toBe('server_sensor_authority');
  });

  describe('Sensors service canonical history lineage and latest cache semantics', () => {
    function makeSensorsService(overrides = {}) {
      return createSensorsService(sensorDeps({
        clock: () => 1000,
        ...overrides
      }));
    }

    test('marks canonical row lineage conflict on differing calibration_revision_id or producer_id', async () => {
      const canonicalPageReader = jest.fn(async () => ({
        rows: [
          {
            rowid: 1, event_type: 'reading', observed_at_utc: '2026-10-10T12:00:00.000Z',
            terrarium_id: 't1', label: 'temp', raw_value: 24.0, raw_unit: 'C',
            producer_id: 'sensor-node-1', calibration_revision_id: 'calib-rev-A'
          },
          {
            rowid: 2, event_type: 'reading', observed_at_utc: '2026-10-10T12:00:00.000Z',
            terrarium_id: 't1', label: 'temp', raw_value: 24.0, raw_unit: 'C',
            producer_id: 'sensor-node-1', calibration_revision_id: 'calib-rev-B'
          }
        ],
        nextCursor: null
      }));

      const resolver = {
        resolveDescriptor: ({ recordedLabel, label }) => ({
          series_id: 'series-temp', name: 'Temp Probe', recorded_label: recordedLabel || label
        })
      };

      const service = makeSensorsService({
        selectedSource: 'server',
        logicalSeriesResolver: resolver,
        canonicalPageReader
      });

      const result = await service.fetchCanonicalHistory('t1', '2026-10-01T00:00:00.000Z', '2026-10-15T00:00:00.000Z', {
        format: 'v2'
      });

      expect(result.rows.length).toBe(1);
      const lineage = result.rows[0].readings['series-temp']._lineage.temp_c;
      expect(lineage.conflict).toBe(true);
      expect(lineage.available).toBe(false);
    });

    test('deduplicates in-flight fetchLatest requests and serves cache hits within TTL', async () => {
      let resolvePi;
      const piPromise = new Promise(resolve => { resolvePi = resolve; });
      const piClient = { getJson: jest.fn(async () => piPromise) };

      let time = 1000;
      const service = makeSensorsService({
        piClient,
        clock: () => time,
        latestCacheTtlMs: 30000
      });

      const call1 = service.fetchLatest('t1');
      const call2 = service.fetchLatest('t1');
      expect(piClient.getJson).toHaveBeenCalledTimes(1);

      resolvePi({ timestamp: '2026-10-15T12:00:00Z', probes: { temp: { temp_c: 25 } } });
      const [res1, res2] = await Promise.all([call1, call2]);
      expect(res1).toEqual(res2);

      time = 5000;
      const call3 = await service.fetchLatest('t1');
      expect(call3).toEqual(res1);
      expect(piClient.getJson).toHaveBeenCalledTimes(1);
    });

    test('attributes a shared Pi feed to each registered scope when caching latest series', async () => {
      const piClient = { getJson: jest.fn().mockResolvedValue({ probes: { Upper: { temp_c: 22 } } }) };
      const service = makeSensorsService({ piClient });
      const ids = ['fern', 'moss', 'fern'];
      const latest = await Promise.all(ids.map(id => service.fetchLatest({ id, sensor_id: 'pi-east' }, { format: 'v2' })));
      const series = latest.map(item => item.probe_series[0].series_id);
      expect(series[0]).toBe(series[2]);
      expect(series[0]).not.toBe(series[1]);
      expect(piClient.getJson.mock.calls.map(([url]) => url)).toEqual(Array(2).fill('/api/sensors/latest?terrarium=pi-east'));
    });

    test('immediately deletes cache when latestCacheTtlMs is zero', async () => {
      const piClient = {
        getJson: jest.fn(async () => ({ timestamp: '2026-10-15T12:00:00Z' }))
      };
      const service = makeSensorsService({ piClient, latestCacheTtlMs: 0 });

      await service.fetchLatest('t1');
      await service.fetchLatest('t1');
      expect(piClient.getJson).toHaveBeenCalledTimes(2);
    });

    test('evicts cache and rethrows when fetchLatest fails to allow retries', async () => {
      const piClient = {
        getJson: jest.fn(async () => { throw new Error('Network timeout'); })
      };
      const service = makeSensorsService({ piClient });

      await expect(service.fetchLatest('t1')).rejects.toThrow('Network timeout');
      await expect(service.fetchLatest('t1')).rejects.toThrow('Network timeout');
      expect(piClient.getJson).toHaveBeenCalledTimes(2);
    });

    test('rejects rows lacking producer_id in V2 with SENSOR_LOGICAL_SERIES_UNRESOLVED', async () => {
      const canonicalPageReader = jest.fn(async () => ({
        rows: [
          {
            rowid: 1, event_type: 'reading', observed_at_utc: '2026-10-10T12:00:00.000Z',
            terrarium_id: 't1', label: 'temp', raw_value: 24.0, raw_unit: 'C', producer_id: ''
          }
        ],
        nextCursor: null
      }));

      const service = makeSensorsService({ selectedSource: 'server', canonicalPageReader });

      await expect(
        service.fetchCanonicalHistory('t1', '2026-10-01T00:00:00Z', '2026-10-15T00:00:00Z', { format: 'v2' })
      ).rejects.toMatchObject({ code: 'SENSOR_LOGICAL_SERIES_UNRESOLVED' });
    });

    test('rejects contradictory duplicate metrics in the same series with SENSOR_HISTORY_DUPLICATE', async () => {
      const canonicalPageReader = jest.fn(async () => ({
        rows: [
          {
            rowid: 1, event_type: 'reading', observed_at_utc: '2026-10-10T12:00:00.000Z',
            terrarium_id: 't1', label: 'temp', raw_value: 24.0, raw_unit: 'C', producer_id: 'sensor-node-1'
          },
          {
            rowid: 2, event_type: 'reading', observed_at_utc: '2026-10-10T12:00:00.000Z',
            terrarium_id: 't1', label: 'temp', raw_value: 26.0, raw_unit: 'C', producer_id: 'sensor-node-1'
          }
        ],
        nextCursor: null
      }));

      const resolver = {
        resolveDescriptor: ({ recordedLabel, label }) => ({
          series_id: 'series-temp', name: 'Temp Probe', recorded_label: recordedLabel || label
        })
      };

      const service = makeSensorsService({
        selectedSource: 'server',
        logicalSeriesResolver: resolver,
        canonicalPageReader
      });

      await expect(
        service.fetchCanonicalHistory('t1', '2026-10-01T00:00:00Z', '2026-10-15T00:00:00Z', { format: 'v2' })
      ).rejects.toMatchObject({ code: 'SENSOR_HISTORY_DUPLICATE' });
    });

    test('marks lineage conflict when differing producer_id is encountered for existing entry', async () => {
      const canonicalPageReader = jest.fn(async () => ({
        rows: [
          {
            rowid: 1, event_type: 'reading', observed_at_utc: '2026-10-10T12:00:00.000Z',
            terrarium_id: 't1', label: 'temp', raw_value: 24.0, raw_unit: 'C',
            producer_id: 'sensor-node-A', calibration_revision_id: 'cal-1'
          },
          {
            rowid: 2, event_type: 'reading', observed_at_utc: '2026-10-10T12:00:00.000Z',
            terrarium_id: 't1', label: 'temp', raw_value: 24.0, raw_unit: 'C',
            producer_id: 'sensor-node-B', calibration_revision_id: 'cal-1'
          }
        ],
        nextCursor: null
      }));

      const resolver = {
        resolveDescriptor: ({ recordedLabel, label }) => ({
          series_id: 'series-temp', name: 'Temp Probe', recorded_label: recordedLabel || label
        })
      };

      const service = makeSensorsService({
        selectedSource: 'server',
        logicalSeriesResolver: resolver,
        canonicalPageReader
      });

      const result = await service.fetchCanonicalHistory('t1', '2026-10-01T00:00:00Z', '2026-10-15T00:00:00Z', {
        format: 'v2'
      });

      expect(result.rows[0].readings['series-temp']._lineage.temp_c.conflict).toBe(true);
      expect(result.rows[0].readings['series-temp']._lineage.temp_c.available).toBe(false);
    });

    test('resets probes and readings across legacy and v2 formats when heater_active is true', async () => {
      const canonicalPageReader = jest.fn(async () => ({
        rows: [
          {
            rowid: 1, event_type: 'heater_marker', observed_at_utc: '2026-10-10T12:00:00.000Z',
            terrarium_id: 't1', heater_state: 'on'
          },
          {
            rowid: 2, event_type: 'reading', observed_at_utc: '2026-10-10T12:00:00.000Z',
            terrarium_id: 't1', label: 'temp', raw_value: 24.0, raw_unit: 'C', producer_id: 'sensor-node-1'
          }
        ],
        nextCursor: null
      }));

      const resolver = {
        resolveDescriptor: ({ recordedLabel, label }) => ({
          series_id: 'series-temp', name: 'Temp Probe', recorded_label: recordedLabel || label
        })
      };

      const service = makeSensorsService({
        selectedSource: 'server',
        logicalSeriesResolver: resolver,
        canonicalPageReader
      });

      const result = await service.fetchCanonicalHistory('t1', '2026-10-01T00:00:00Z', '2026-10-15T00:00:00Z', {
        format: 'legacy'
      });
      expect(result.rows[0].heater_active).toBe(true);
      expect(result.rows[0].probes).toEqual({});

      const resultV2 = await service.fetchCanonicalHistory('t1', '2026-10-01T00:00:00Z', '2026-10-15T00:00:00Z', {
        format: 'v2'
      });
      expect(resultV2.rows[0].heater_active).toBe(true);
      expect(resultV2.rows[0].readings).toEqual({});
    });

    test('preserves valid lineage without conflict when producer and calibration revision match', async () => {
      const canonicalPageReader = jest.fn(async () => ({
        rows: [
          {
            rowid: 1, event_type: 'reading', observed_at_utc: '2026-10-10T12:00:00.000Z',
            terrarium_id: 't1', label: 'temp', raw_value: 24.0, raw_unit: 'C',
            producer_id: 'sensor-node-A', calibration_revision_id: 'cal-1'
          },
          {
            rowid: 2, event_type: 'reading', observed_at_utc: '2026-10-10T12:00:00.000Z',
            terrarium_id: 't1', label: 'temp', raw_value: 24.0, raw_unit: 'C',
            producer_id: 'sensor-node-A', calibration_revision_id: 'cal-1'
          }
        ],
        nextCursor: null
      }));

      const resolver = {
        resolveDescriptor: ({ recordedLabel, label }) => ({
          series_id: 'series-temp', name: 'Temp Probe', recorded_label: recordedLabel || label
        })
      };

      const service = makeSensorsService({
        selectedSource: 'server',
        logicalSeriesResolver: resolver,
        canonicalPageReader
      });

      const result = await service.fetchCanonicalHistory('t1', '2026-10-01T00:00:00Z', '2026-10-15T00:00:00Z', {
        format: 'v2'
      });

      expect(result.rows[0].readings['series-temp']._lineage.temp_c.conflict).toBe(false);
      expect(result.rows[0].readings['series-temp']._lineage.temp_c.available).toBe(true);
    });
  });
});
