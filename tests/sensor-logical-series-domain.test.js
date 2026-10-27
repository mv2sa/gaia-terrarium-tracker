'use strict';

const Database = require('better-sqlite3');
const { v7Database } = require('./helpers/sensor-authority-v8-fixture');
const { migrateV7ToV8 } = require('../lib/sensor-authority-schema-v8');
const { migrateV8ToV9, validateV9 } = require('../lib/sensor-authority-schema-v9');
const logicalCanonical = require('../lib/sensor-logical-series-canonical');
const { createSensorLogicalSeriesOfflineDomain: createSensorLogicalSeriesDomain } = require('../scripts/sensor-logical-series-offline-domain');

function v9Database() {
  const db = v7Database();
  migrateV7ToV8(db);
  migrateV8ToV9(db);
  return db;
}

function buildArchive({ series = [], name_events = [], rename_requests = [], name_reservations = [], memberships = [] } = {}) {
  const eventsBySeries = new Map();
  for (const event of name_events) {
    if (!eventsBySeries.has(event.series_id)) eventsBySeries.set(event.series_id, []);
    eventsBySeries.get(event.series_id).push(event);
  }
  const closedReservations = [...name_reservations];
  for (const item of series) {
    const required = new Set(); const events = eventsBySeries.get(item.series_id) || [];
    if (events.length) { required.add(events[0].prior_name); for (const event of events) required.add(event.new_name); }
    else required.add(item.name);
    for (const name of required) if (!closedReservations.some(res => res.terrarium_id === item.terrarium_id && res.name === name && res.series_id === item.series_id)) closedReservations.push({ terrarium_id: item.terrarium_id, name, series_id: item.series_id, reserved_at_ms: item.created_at_ms });
  }
  closedReservations.sort((a, b) => a.terrarium_id.localeCompare(b.terrarium_id) || a.name.localeCompare(b.name));
  const preparedSeries = series.map(s => {
    const p = { ...s };
    delete p.entry_sha256;
    return { ...p, entry_sha256: logicalCanonical.sha256(logicalCanonical.canonicalBytes(p)) };
  });
  const preparedEvents = name_events.map(e => {
    const p = { ...e };
    delete p.entry_sha256;
    return { ...p, entry_sha256: logicalCanonical.sha256(logicalCanonical.canonicalBytes(p)) };
  });
  const requestInputs = [...rename_requests];
  for (const event of name_events) if (!requestInputs.some(request => request.operation_id === event.operation_id)) requestInputs.push({
    operation_id: event.operation_id, series_id: event.series_id, request_sha256: event.request_sha256,
    result: 'renamed', name: event.new_name, name_version: event.new_version, created_at_ms: event.created_at_ms
  });
  const preparedRenameRequests = requestInputs.map(request => {
    const payload = { ...request }; delete payload.entry_sha256;
    return { ...payload, entry_sha256: logicalCanonical.sha256(logicalCanonical.canonicalBytes(payload)) };
  }).sort((a, b) => a.operation_id.localeCompare(b.operation_id));
  const preparedRes = closedReservations.map(r => {
    const p = { ...r };
    delete p.entry_sha256;
    return { ...p, entry_sha256: logicalCanonical.sha256(logicalCanonical.canonicalBytes(p)) };
  });
  const preparedMem = memberships.map(m => {
    const p = { ...m };
    delete p.entry_sha256;
    return { ...p, entry_sha256: logicalCanonical.sha256(logicalCanonical.canonicalBytes(p)) };
  });
  const docPayload = {
    format: 'gaia-sensor-logical-series',
    version: 1,
    generated_at: new Date(100).toISOString(),
    source_schema: 9,
    series: preparedSeries,
    name_events: preparedEvents,
    rename_requests: preparedRenameRequests,
    name_reservations: preparedRes,
    memberships: preparedMem
  };
  const docSha = logicalCanonical.sha256(logicalCanonical.canonicalBytes(docPayload));
  return { ...docPayload, document_sha256: docSha };
}

function exportedSample() {
  const payload = {
    format: 'gaia-sensor-logical-series',
    version: 1,
    generated_at: new Date(100).toISOString(),
    source_schema: 9,
    series: [],
    name_events: [],
    rename_requests: [],
    name_reservations: [],
    memberships: []
  };
  const docSha = logicalCanonical.sha256(logicalCanonical.canonicalBytes(payload));
  return { ...payload, document_sha256: docSha };
}

describe('Logical series domain operations', () => {
  test('list and get logical series', () => {
    const db = v9Database();
    let clock = 100;
    const domain = createSensorLogicalSeriesDomain({ database: db, now: () => ++clock });

    const list = domain.listLogicalSeries();
    expect(list.contract_version).toBe('sensor-logical-series-browser-v1');
    expect(list.series.length).toBe(1);
    expect(list.series[0]).toMatchObject({
      terrarium_id: 'terra',
      recorded_label: 'temp',
      name: 'temp',
      purpose: 'temp',
      name_version: 1,
      status: 'active'
    });

    const seriesId = list.series[0].series_id;
    const item = domain.getLogicalSeries(seriesId);
    expect(item).toMatchObject({
      series_id: seriesId,
      name: 'temp'
    });

    db.close();
  });

  test('rename series updates name, reserves new name, appends name event, and supports replay', () => {
    const db = v9Database();
    let clock = 100;
    let uuidCount = 0;
    const domain = createSensorLogicalSeriesDomain({
      database: db,
      now: () => ++clock,
      randomUUID: () => `evt-id-${++uuidCount}`
    });

    const seriesId = domain.listLogicalSeries().series[0].series_id;
    const opId = '11111111-1111-4111-8111-111111111111';

    // Rename
    const res = domain.renameLogicalSeries({
      operation_id: opId,
      series_id: seriesId,
      base_name_version: 1,
      name: 'Basking Spot'
    });

    expect(res).toEqual({
      operation_id: opId,
      series_id: seriesId,
      name: 'Basking Spot',
      purpose: 'temp',
      name_version: 2,
      result: 'renamed'
    });

    // Verify DB state
    const series = domain.getLogicalSeries(seriesId);
    expect(series.name).toBe('Basking Spot');
    expect(series.name_version).toBe(2);

    // Prior name and new name are both reserved
    const resPrior = db.prepare('SELECT * FROM sensor_logical_name_reservations WHERE terrarium_id=? AND name=?').get('terra', 'temp');
    const resNew = db.prepare('SELECT * FROM sensor_logical_name_reservations WHERE terrarium_id=? AND name=?').get('terra', 'Basking Spot');
    expect(resPrior).toBeDefined();
    expect(resNew).toBeDefined();

    // Exact replay returns stored result
    const replay = domain.renameLogicalSeries({
      operation_id: opId,
      series_id: seriesId,
      base_name_version: 1,
      name: 'Basking Spot'
    });
    expect(replay).toEqual({
      operation_id: opId,
      series_id: seriesId,
      name: 'Basking Spot',
      purpose: 'temp',
      name_version: 2,
      result: 'replay'
    });

    // Stale version rejected
    expect(() => domain.renameLogicalSeries({
      operation_id: '22222222-2222-4222-8222-222222222222',
      series_id: seriesId,
      base_name_version: 1,
      name: 'New Spot'
    })).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_STALE_VERSION' }));

    // Conflicting reuse of opId with different name throws 409
    expect(() => domain.renameLogicalSeries({
      operation_id: opId,
      series_id: seriesId,
      base_name_version: 2,
      name: 'Different Spot'
    })).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_RENAME_CONFLICT' }));

    // No-change rename binds operation UUID and request hash
    const noChangeOpId = '44444444-4444-4444-8444-444444444444';
    const noChangeRes = domain.renameLogicalSeries({
      operation_id: noChangeOpId,
      series_id: seriesId,
      base_name_version: 2,
      name: 'Basking Spot'
    });
    expect(noChangeRes).toEqual({
      operation_id: noChangeOpId,
      series_id: seriesId,
      name: 'Basking Spot',
      purpose: 'temp',
      name_version: 2,
      result: 'no_change'
    });

    // Replaying exact no-change request returns no_change
    const noChangeReplay = domain.renameLogicalSeries({
      operation_id: noChangeOpId,
      series_id: seriesId,
      base_name_version: 2,
      name: 'Basking Spot'
    });
    expect(noChangeReplay.result).toBe('no_change');

    // Conflicting reuse of no-change operation_id throws 409
    expect(() => domain.renameLogicalSeries({
      operation_id: noChangeOpId,
      series_id: seriesId,
      base_name_version: 2,
      name: 'Another Name'
    })).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_RENAME_CONFLICT' }));

    // Reverting to previous display name (A -> B -> A) is permitted for the same series
    const revertRes = domain.renameLogicalSeries({
      operation_id: '33333333-3333-4333-8333-333333333333',
      series_id: seriesId,
      base_name_version: 2,
      name: 'temp'
    });
    expect(revertRes).toEqual({
      operation_id: '33333333-3333-4333-8333-333333333333',
      series_id: seriesId,
      name: 'temp',
      purpose: 'temp',
      name_version: 3,
      result: 'renamed'
    });

    const seriesAfterRevert = domain.getLogicalSeries(seriesId);
    expect(seriesAfterRevert.name).toBe('temp');
    expect(seriesAfterRevert.name_version).toBe(3);

    // Second series in same terrarium: cannot take active name or prior alias of seriesId
    const secondSeriesId = 'series-99999999-9999-4999-8999-999999999999';
    db.prepare('INSERT INTO sensor_logical_series VALUES (?,?,?,?,?,?,?,?,?)').run(
      secondSeriesId, 'terra', 'label-2', 'Humidity', 'humidity', 1, 'active', 100, 100
    );
    db.prepare('INSERT INTO sensor_logical_name_reservations VALUES (?,?,?,?)').run(
      'terra', 'Humidity', secondSeriesId, 100
    );

    // Second series cannot take active name of seriesId ('temp')
    expect(() => domain.renameLogicalSeries({
      operation_id: '55555555-5555-4555-8555-555555555555',
      series_id: secondSeriesId,
      base_name_version: 1,
      name: 'temp'
    })).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_NAME_RESERVED' }));

    // Second series cannot take prior alias of seriesId ('Basking Spot')
    expect(() => domain.renameLogicalSeries({
      operation_id: '66666666-6666-4666-8666-666666666666',
      series_id: secondSeriesId,
      base_name_version: 1,
      name: 'Basking Spot'
    })).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_NAME_RESERVED' }));

    // Series in another terrarium can use 'temp' (enclosure scoping)
    const otherTerraSeriesId = 'series-88888888-8888-4888-8888-888888888888';
    db.prepare('INSERT INTO sensor_logical_series VALUES (?,?,?,?,?,?,?,?,?)').run(
      otherTerraSeriesId, 'ambient', 'label-room', 'Room Sensor', 'room', 1, 'active', 100, 100
    );
    db.prepare('INSERT INTO sensor_logical_name_reservations VALUES (?,?,?,?)').run(
      'ambient', 'Room Sensor', otherTerraSeriesId, 100
    );
    const otherTerraRes = domain.renameLogicalSeries({
      operation_id: '77777777-7777-4777-8777-777777777777',
      series_id: otherTerraSeriesId,
      base_name_version: 1,
      name: 'temp'
    });
    expect(otherTerraRes.result).toBe('renamed');
    expect(otherTerraRes.name).toBe('temp');

    db.close();
  });

  test('companion export, preview, and apply roundtrip', () => {
    const db = v9Database();
    let clock = 100;
    const domain = createSensorLogicalSeriesDomain({ database: db, now: () => ++clock });

    const seriesId = domain.listLogicalSeries().series[0].series_id;
    domain.renameLogicalSeries({
      operation_id: '11111111-1111-4111-8111-111111111111',
      series_id: seriesId,
      base_name_version: 1,
      name: 'Basking Spot'
    });

    const exported = domain.exportLogicalSeriesMetadata();
    expect(exported.format).toBe('gaia-sensor-logical-series');
    expect(exported.version).toBe(1);
    expect(exported.source_schema).toBe(9);
    expect(exported.series.length).toBe(1);
    expect(exported.memberships.length).toBe(1);
    expect(exported.name_events.length).toBe(1);
    expect(exported.name_reservations.length).toBe(2);
    expect(exported.document_sha256).toMatch(/^[0-9a-f]{64}$/);

    // Preview on fresh DB
    const db2 = v7Database({ node: 'node-b', producer: 'producer-b' });
    migrateV7ToV8(db2);
    migrateV8ToV9(db2);
    const domain2 = createSensorLogicalSeriesDomain({ database: db2, now: () => ++clock });

    const validateTerrarium = id => ['terra', 'ambient'].includes(id);
    const preview = domain2.previewLogicalSeriesMetadata(exported, validateTerrarium);

    expect(preview.document_sha256).toBe(exported.document_sha256);
    expect(preview.confirmation_code).toBe(logicalCanonical.importConfirmationCode(exported.document_sha256));
    expect(preview.events_add).toBe(1);
    expect(preview.reservations_add).toBe(1);

    // Apply
    const applyRes = domain2.applyLogicalSeriesMetadata({
      document: exported,
      document_sha256: exported.document_sha256,
      confirmation_code: preview.confirmation_code
    }, validateTerrarium);

    expect(applyRes.result).toBe('applied');
    expect(applyRes.events_added).toBe(1);
    expect(applyRes.reservations_added).toBe(1);

    // Idempotent second apply
    const applyRes2 = domain2.applyLogicalSeriesMetadata({
      document: exported,
      document_sha256: exported.document_sha256,
      confirmation_code: preview.confirmation_code
    }, validateTerrarium);
    expect(applyRes2.result).toBe('no_change');

    db.close();
    db2.close();
  });

  test('canonical validation rejects invalid assignments, reassignments, and move destinations', () => {
    const opId = '11111111-1111-4111-8111-111111111111';
    const hash = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

    // 1. Assignment
    expect(() => logicalCanonical.canonicalLogicalAssignment(null)).toThrow(/Invalid assignment input/);
    expect(() => logicalCanonical.canonicalLogicalAssignment({
      operation_id: opId, node_id: 'node', base_version: hash, destination: { channel: 9, terrarium: 't', name: 'n', purpose: 'p' }
    })).toThrow(/channel/);
    expect(() => logicalCanonical.canonicalLogicalAssignment({
      contract_version: 'bad-version', operation_id: opId, node_id: 'node', base_version: hash, destination: { channel: 0, terrarium: 't', name: 'n', purpose: 'p' }, series_id: `series-${opId}`, recorded_label: `series-${opId}`
    })).toThrow(/contract version/);
    expect(() => logicalCanonical.canonicalLogicalAssignment({
      contract_version: 'sensor-logical-assignment-v1', operation_id: opId, node_id: 'node', base_version: hash, destination: { channel: 0, terrarium: 't', name: 'n', purpose: 'p' }, series_id: 'wrong-series', recorded_label: `series-${opId}`
    })).toThrow(/series_id mismatch/);
    expect(() => logicalCanonical.canonicalLogicalAssignment({
      contract_version: 'sensor-logical-assignment-v1', operation_id: opId, node_id: 'node', base_version: hash, destination: { channel: 0, terrarium: 't', name: 'n', purpose: 'p' }, series_id: `series-${opId}`, recorded_label: 'wrong-label'
    })).toThrow(/recorded_label mismatch/);
    for (const field of ['name', 'purpose']) {
      expect(() => logicalCanonical.canonicalLogicalAssignment({
        operation_id: opId,
        node_id: 'node',
        base_version: hash,
        destination: { channel: 0, terrarium: 't', name: 'name', purpose: 'purpose', [field]: '\u00A0' }
      })).toThrow(/non-whitespace/);
    }

    // 2. Reassignment
    expect(() => logicalCanonical.canonicalLogicalReassignment(null)).toThrow(/Invalid reassignment input/);
    expect(() => logicalCanonical.canonicalLogicalReassignment({
      operation_id: opId, node_id: 'node', base_version: hash, source: { terrarium: 't', label: 'heater' }, destination: { channel: 0, terrarium: 't', name: 'n', purpose: 'p' }, confirm_remove_all: false
    })).toThrow(/Heater scope cannot be reassigned/);
    expect(() => logicalCanonical.canonicalLogicalReassignment({
      operation_id: opId, node_id: 'node', base_version: hash, source: { terrarium: 't', label: 'l' }, destination: { channel: 9, terrarium: 't', name: 'n', purpose: 'p' }, confirm_remove_all: false
    })).toThrow(/channel/);
    expect(() => logicalCanonical.canonicalLogicalReassignment({
      operation_id: opId, node_id: 'node', base_version: hash, source: { terrarium: 't', label: 'l' }, destination: { channel: 0, terrarium: 't', name: 'n', purpose: 'p' }, confirm_remove_all: 'not-bool'
    })).toThrow(/confirm_remove_all/);
    expect(() => logicalCanonical.canonicalLogicalReassignment({
      contract_version: 'bad', operation_id: opId, node_id: 'node', base_version: hash, source: { terrarium: 't', label: 'l' }, destination: { channel: 0, terrarium: 't', name: 'n', purpose: 'p' }, confirm_remove_all: false, series_id: `series-${opId}`, recorded_label: `series-${opId}`
    })).toThrow(/contract version/);
    expect(() => logicalCanonical.canonicalLogicalReassignment({
      contract_version: 'sensor-logical-reassignment-v1', operation_id: opId, node_id: 'node', base_version: hash, source: { terrarium: 't', label: 'l' }, destination: { channel: 0, terrarium: 't', name: 'n', purpose: 'p' }, confirm_remove_all: false, series_id: 'wrong', recorded_label: `series-${opId}`
    })).toThrow(/series_id mismatch/);
    expect(() => logicalCanonical.canonicalLogicalReassignment({
      contract_version: 'sensor-logical-reassignment-v1', operation_id: opId, node_id: 'node', base_version: hash, source: { terrarium: 't', label: 'l' }, destination: { channel: 0, terrarium: 't', name: 'n', purpose: 'p' }, confirm_remove_all: false, series_id: `series-${opId}`, recorded_label: 'wrong'
    })).toThrow(/recorded_label mismatch/);
    expect(() => logicalCanonical.canonicalLogicalReassignment({
      operation_id: opId,
      node_id: 'node',
      base_version: hash,
      source: { terrarium: 't', label: 'l' },
      destination: { channel: 0, terrarium: 't', name: 'n', purpose: '\u3000' },
      confirm_remove_all: false
    })).toThrow(/non-whitespace/);

    // 3. Move destination
    expect(() => logicalCanonical.canonicalLogicalMoveDestination(null)).toThrow(/Invalid move destination input/);
    expect(() => logicalCanonical.canonicalLogicalMoveDestination({
      operation_id: opId, node_id: 'node', base_version: hash, series_id: `series-${opId}`, terrarium: 'terra', channel: 9
    })).toThrow(/channel/);
    expect(() => logicalCanonical.canonicalLogicalMoveDestination({
      contract_version: 'bad', operation_id: opId, node_id: 'node', base_version: hash, series_id: `series-${opId}`, terrarium: 'terra', channel: 0
    })).toThrow(/contract version/);

    // 4. Companion archive validation errors
    expect(() => logicalCanonical.canonicalCompanionArchive({ ...exportedSample(), format: 'bad' })).toThrow(/format/);
    expect(() => logicalCanonical.canonicalCompanionArchive({ ...exportedSample(), version: 2 })).toThrow(/version/);
    expect(() => logicalCanonical.canonicalCompanionArchive({ ...exportedSample(), generated_at: 'bad-date' })).toThrow(/generated_at/);
    expect(() => logicalCanonical.canonicalCompanionArchive({ ...exportedSample(), source_schema: 8 })).toThrow(/source_schema/);
    expect(() => logicalCanonical.canonicalCompanionArchive({ ...exportedSample(), series: 'not-array' })).toThrow(/series array/);
    expect(() => logicalCanonical.canonicalCompanionArchive({ ...exportedSample(), document_sha256: 'bad-hash' })).toThrow(/document_sha256 mismatch/);

    // Sorting errors in companion archive
    const s1 = { series_id: 'b'.repeat(64), terrarium_id: 'terra', recorded_label: 'temp', name: 'temp', purpose: 'temp', name_version: 1, status: 'active', created_at_ms: 100 };
    const s2 = { series_id: 'a'.repeat(64), terrarium_id: 'terra', recorded_label: 'temp2', name: 'temp2', purpose: 'temp', name_version: 1, status: 'active', created_at_ms: 100 };
    expect(() => logicalCanonical.canonicalCompanionArchive(buildArchive({ series: [s1, s2] }))).toThrow(/series must be sorted strictly/);

    // Exact key & type validation errors
    expect(() => logicalCanonical.canonicalRenameRequest({ operation_id: opId, series_id: `series-${opId}`, base_name_version: 1, name: 'n', extra: true })).toThrow(/unexpected keys/);
    expect(() => logicalCanonical.canonicalRenameRequest({ operation_id: opId, series_id: 'invalid-series-id', base_name_version: 1, name: 'n' })).toThrow(/series_id/);
    expect(() => logicalCanonical.canonicalRenameRequest({ operation_id: opId, series_id: `series-${opId}`, base_name_version: 0, name: 'n' })).toThrow(/base_name_version/);
    expect(() => logicalCanonical.canonicalRenameRequest({ operation_id: opId, series_id: `series-${opId}`, base_name_version: 1, name: '\uFEFF' })).toThrow(/non-whitespace/);
    expect(() => logicalCanonical.importConfirmationCode('bad')).toThrow(/lowercase SHA-256/);
    expect(() => logicalCanonical.canonicalBytes({ bad: undefined })).toThrow();
  });

  test('applyLogicalSeriesMetadata imports new series, reservations, events, and memberships onto clean DB', () => {
    const db = v7Database({ node: 'node-x', producer: 'producer-x' });
    migrateV7ToV8(db);
    migrateV8ToV9(db);
    let clock = 100;
    const domain = createSensorLogicalSeriesDomain({ database: db, now: () => ++clock });

    const newSeriesId = 'series-88888888-8888-4888-8888-888888888888';
    const archive = buildArchive({
      series: [{
        series_id: newSeriesId,
        terrarium_id: 'ambient',
        recorded_label: 'room-temp',
        name: 'Room Temp',
        purpose: 'Ambient monitoring',
        name_version: 1,
        status: 'detached',
        created_at_ms: 100
      }],
      name_reservations: [{
        terrarium_id: 'ambient',
        name: 'Room Temp',
        series_id: newSeriesId,
        reserved_at_ms: 100
      }],
      memberships: [{
        series_id: newSeriesId,
        producer_id: 'producer-detached',
        terrarium_id: 'ambient',
        recorded_label: 'room-temp',
        reason: 'restore',
        linked_at_ms: 100
      }]
    });

    const preview = domain.previewLogicalSeriesMetadata(archive, id => ['terra', 'ambient'].includes(id));
    expect(preview.series_add).toBe(1);
    expect(preview.reservations_add).toBe(1);
    expect(preview.memberships_add).toBe(1);
    expect(preview.detached_memberships).toBe(1);

    const apply = domain.applyLogicalSeriesMetadata({
      document: archive,
      document_sha256: preview.document_sha256,
      confirmation_code: preview.confirmation_code
    }, id => ['terra', 'ambient'].includes(id));

    expect(apply.result).toBe('applied');
    expect(apply.series_added).toBe(1);
    expect(apply.reservations_added).toBe(1);
    expect(apply.memberships_added).toBe(1);
    expect(apply.detached_memberships).toBe(1);

    db.close();
  });

  test('companion export excludes staged series and uncommitted assignment memberships', () => {
    const db = v9Database();
    const assignment = require('../lib/sensor-assignment-domain').createSensorAssignmentDomain({
      database: db, now: () => 100, randomUUID: (() => { let n = 0; return () => `generated-${++n}`; })()
    });
    const map = assignment.getNodeMap('node-a');
    assignment.assign({
      operation_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', node_id: 'node-a', base_version: map.node_version,
      destination: { channel: 1, terrarium: 'terra', name: 'Pending sensor', purpose: 'Pending purpose' }
    });
    const archive = createSensorLogicalSeriesDomain({ database: db, now: () => 100 }).exportLogicalSeriesMetadata();
    expect(archive.series.some(item => item.name === 'Pending sensor')).toBe(false);
    expect(archive.memberships.some(item => item.producer_id.startsWith('generated-'))).toBe(false);
    expect(() => logicalCanonical.parseBoundedCompanionDocument(logicalCanonical.canonicalBytes(archive))).not.toThrow();
    db.close();
  });

  test('EX-07: series display name can be renamed A -> B -> C -> B -> A preserving history and companion closure', () => {
    const db = v9Database();
    let clock = 100;
    let uuidCount = 0;
    const domain = createSensorLogicalSeriesDomain({
      database: db,
      now: () => ++clock,
      randomUUID: () => `00000000-0000-4000-8000-${String(++uuidCount).padStart(12, '0')}`
    });

    const seriesId = domain.listLogicalSeries().series[0].series_id;
    const initialSeries = domain.getLogicalSeries(seriesId);
    expect(initialSeries.name).toBe('temp');
    expect(initialSeries.name_version).toBe(1);

    // 1. Rename A (temp) -> B (Warm Zone)
    const resB = domain.renameLogicalSeries({
      operation_id: '10000000-0000-4000-8000-000000000001',
      series_id: seriesId,
      base_name_version: 1,
      name: 'Warm Zone'
    });
    expect(resB.result).toBe('renamed');
    expect(resB.name_version).toBe(2);
    expect(resB.name).toBe('Warm Zone');

    // 2. Rename B (Warm Zone) -> C (Basking Ledge)
    const resC = domain.renameLogicalSeries({
      operation_id: '10000000-0000-4000-8000-000000000002',
      series_id: seriesId,
      base_name_version: 2,
      name: 'Basking Ledge'
    });
    expect(resC.result).toBe('renamed');
    expect(resC.name_version).toBe(3);
    expect(resC.name).toBe('Basking Ledge');

    // 3. Revert C (Basking Ledge) -> B (Warm Zone)
    const revertB = domain.renameLogicalSeries({
      operation_id: '10000000-0000-4000-8000-000000000003',
      series_id: seriesId,
      base_name_version: 3,
      name: 'Warm Zone'
    });
    expect(revertB.result).toBe('renamed');
    expect(revertB.name_version).toBe(4);
    expect(revertB.name).toBe('Warm Zone');

    // 4. Revert B (Warm Zone) -> A (temp)
    const revertA = domain.renameLogicalSeries({
      operation_id: '10000000-0000-4000-8000-000000000004',
      series_id: seriesId,
      base_name_version: 4,
      name: 'temp'
    });
    expect(revertA.result).toBe('renamed');
    expect(revertA.name_version).toBe(5);
    expect(revertA.name).toBe('temp');

    // Verify final series state: purpose, recorded_label, terrarium_id are unchanged
    const finalSeries = domain.getLogicalSeries(seriesId);
    expect(finalSeries.name).toBe('temp');
    expect(finalSeries.name_version).toBe(5);
    expect(finalSeries.purpose).toBe(initialSeries.purpose);
    expect(finalSeries.recorded_label).toBe(initialSeries.recorded_label);
    expect(finalSeries.terrarium_id).toBe(initialSeries.terrarium_id);

    // Verify reservations: all 3 unique historical names are reserved for this series
    const reservations = db.prepare('SELECT name, series_id FROM sensor_logical_name_reservations WHERE terrarium_id=? ORDER BY name').all('terra');
    expect(reservations).toEqual([
      { name: 'Basking Ledge', series_id: seriesId },
      { name: 'Warm Zone', series_id: seriesId },
      { name: 'temp', series_id: seriesId }
    ]);

    // Second series in same terrarium cannot claim any of these names
    const s2Id = 'series-22222222-2222-4222-8222-222222222222';
    db.prepare('INSERT INTO sensor_logical_series VALUES (?,?,?,?,?,?,?,?,?)').run(
      s2Id, 'terra', 'label-other', 'Humidity', 'humidity', 1, 'active', 100, 100
    );
    db.prepare('INSERT INTO sensor_logical_name_reservations VALUES (?,?,?,?)').run(
      'terra', 'Humidity', s2Id, 100
    );
    db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run(
      'prod-2', 'node-a', 'terra', 'label-other', 100
    );
    db.prepare('INSERT INTO sensor_logical_memberships VALUES (?,?,?,?,?,?)').run(
      s2Id, 'prod-2', 'terra', 'label-other', 'v9_seed', 100
    );
    db.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)').run(
      'prod-2', 'gen-2', 'terra', 'label-other', 2, 'active', 'capture', 100
    );

    for (const blockedName of ['temp', 'Warm Zone', 'Basking Ledge']) {
      expect(() => domain.renameLogicalSeries({
        operation_id: `20000000-0000-4000-8000-${String(++uuidCount).padStart(12, '0')}`,
        series_id: s2Id,
        base_name_version: 1,
        name: blockedName
      })).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_NAME_RESERVED' }));
    }

    // validateV9 passes
    validateV9(db);

    // Companion archive v1 export and canonical closure validation
    const exportedV1 = domain.exportLogicalSeriesMetadata();
    const validatedV1 = logicalCanonical.canonicalCompanionArchive(exportedV1);
    expect(validatedV1.value.name_events.length).toBe(4);
    expect(validatedV1.value.name_reservations.filter(r => r.series_id === seriesId).length).toBe(3);

    // Migrate to V10 and verify V10 validation + companion archive v2
    const { migrateV9ToV10 } = require('../scripts/sensor-authority-v10-offline-migration');
    const { validateV10 } = require('../lib/sensor-authority-schema-v10');
    migrateV9ToV10(db);
    validateV10(db);

    const { createSensorLogicalSeriesV2Domain } = require('../lib/sensor-logical-series-v2-domain');
    const { canonicalCompanionArchiveV2 } = require('../lib/sensor-logical-series-v2-canonical');
    const v2Domain = createSensorLogicalSeriesV2Domain({ database: db, now: () => ++clock });
    const exportedV2 = v2Domain.exportLogicalSeriesMetadataV2();
    const validatedV2 = canonicalCompanionArchiveV2(exportedV2);
    expect(validatedV2.value.name_events.length).toBe(4);
    expect(validatedV2.value.name_reservations.filter(r => r.series_id === seriesId).length).toBe(3);

    db.close();
  });
});
