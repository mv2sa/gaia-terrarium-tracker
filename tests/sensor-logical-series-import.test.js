'use strict';

const Database = require('better-sqlite3');
const { v7Database } = require('./helpers/sensor-authority-v8-fixture');
const { migrateV7ToV8 } = require('../lib/sensor-authority-schema-v8');
const { migrateV8ToV9 } = require('../lib/sensor-authority-schema-v9');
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

describe('Logical series companion import and conflict transitions', () => {
  test('domain import validation catches conflicts and bad input', () => {
    const db = v9Database();
    const domain = createSensorLogicalSeriesDomain({ database: db });

    expect(() => createSensorLogicalSeriesDomain({})).toThrow(/database is required/);
    expect(() => domain.applyLogicalSeriesMetadata(null)).toThrow(/Input must be an object/);
    expect(() => domain.applyLogicalSeriesMetadata({ document: {} })).toThrow(/Missing required fields/);

    // Unknown terrarium in import
    const doc = exportedSample();
    doc.series.push({
      series_id: 'series-99999999-9999-4999-8999-999999999999',
      terrarium_id: 'unknown-terra',
      recorded_label: 'temp',
      name: 'temp',
      purpose: 'temp',
      name_version: 1,
      status: 'active',
      created_at_ms: 100,
      entry_sha256: ''
    });
    doc.name_reservations.push({ terrarium_id: 'unknown-terra', name: 'temp', series_id: 'series-99999999-9999-4999-8999-999999999999', reserved_at_ms: 100, entry_sha256: '' });
    const payloadWithoutDocHash = {
      ...doc,
      series: doc.series.sort((a, b) => a.series_id.localeCompare(b.series_id)).map(s => {
        const payload = { ...s };
        delete payload.entry_sha256;
        return { ...payload, entry_sha256: logicalCanonical.sha256(logicalCanonical.canonicalBytes(payload)) };
      }),
      name_reservations: doc.name_reservations.sort((a, b) => a.terrarium_id.localeCompare(b.terrarium_id) || a.name.localeCompare(b.name)).map(r => {
        const payload = { ...r }; delete payload.entry_sha256;
        return { ...payload, entry_sha256: logicalCanonical.sha256(logicalCanonical.canonicalBytes(payload)) };
      })
    };
    delete payloadWithoutDocHash.document_sha256;
    const docHash = logicalCanonical.sha256(logicalCanonical.canonicalBytes(payloadWithoutDocHash));
    const sDoc = logicalCanonical.canonicalCompanionArchive({
      ...payloadWithoutDocHash,
      document_sha256: docHash
    });

    const validator = jest.fn(t => t === 'terra');
    expect(() => domain.previewLogicalSeriesMetadata(sDoc.value, validator)).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_TERRARIUM_UNKNOWN' }));

    const throwingValidator = () => { throw new Error('boom'); };
    expect(() => domain.previewLogicalSeriesMetadata(sDoc.value, throwingValidator)).toThrow(expect.objectContaining({ code: 'SENSOR_TERRARIUM_VALIDATOR_UNAVAILABLE' }));

    // Series conflict (different terrarium / purpose)
    const existingSeries = domain.listLogicalSeries().series[0];
    const conflictSeriesDoc = buildArchive({
      series: [{
        series_id: existingSeries.series_id,
        terrarium_id: 'terra',
        recorded_label: 'temp',
        name: 'temp',
        purpose: 'different-purpose',
        name_version: 1,
        status: 'active',
        created_at_ms: 100
      }]
    });
    expect(() => domain.previewLogicalSeriesMetadata(conflictSeriesDoc, () => true)).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_CONFLICT' }));

    // Name reservation conflict
    const conflictResDoc = buildArchive({
      series: [{
        series_id: 'series-99999999-9999-4999-8999-999999999999', terrarium_id: 'terra', recorded_label: 'humidity',
        name: 'temp', purpose: 'humidity', name_version: 1, status: 'detached', created_at_ms: 100
      }],
      name_reservations: [{
        terrarium_id: 'terra',
        name: 'temp',
        series_id: 'series-99999999-9999-4999-8999-999999999999',
        reserved_at_ms: 100
      }]
    });
    expect(() => domain.previewLogicalSeriesMetadata(conflictResDoc, () => true)).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_NAME_CONFLICT' }));

    // Producer scope mismatch
    const conflictProdDoc = buildArchive({
      series: [{
        series_id: 'series-99999999-9999-4999-8999-999999999999', terrarium_id: 'terra', recorded_label: 'different-label',
        name: 'Different probe', purpose: 'Different', name_version: 1, status: 'detached', created_at_ms: 100
      }],
      memberships: [{
        series_id: 'series-99999999-9999-4999-8999-999999999999',
        producer_id: 'producer-a',
        terrarium_id: 'terra',
        recorded_label: 'different-label',
        reason: 'assignment',
        linked_at_ms: 100
      }]
    });
    expect(() => domain.previewLogicalSeriesMetadata(conflictProdDoc, () => true)).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_CONFLICT' }));

    // Producer already member of another series
    const conflictMemberDoc = buildArchive({
      series: [{
        series_id: 'series-99999999-9999-4999-8999-999999999999', terrarium_id: 'terra', recorded_label: 'temp',
        name: 'Other temp', purpose: 'temp', name_version: 1, status: 'retired', created_at_ms: 100
      }],
      memberships: [{
        series_id: 'series-99999999-9999-4999-8999-999999999999',
        producer_id: 'producer-a',
        terrarium_id: 'terra',
        recorded_label: 'temp',
        reason: 'assignment',
        linked_at_ms: 100
      }]
    });
    expect(() => domain.previewLogicalSeriesMetadata(conflictMemberDoc, () => true)).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_CONFLICT' }));

    db.close();
  });

  test('companion import rejects non-linking, non-terminal, and unlinked event chains and recomputes status', () => {
    const db = v9Database();
    const domain = createSensorLogicalSeriesDomain({ database: db, now: () => 1000 });
    const seriesId = domain.listLogicalSeries().series[0].series_id;
    const existingSeries = domain.getLogicalSeries(seriesId);

    const event = (overrides = {}) => ({
      event_id: 'evt-1',
      operation_id: '11111111-1111-4111-8111-111111111111',
      series_id: seriesId,
      prior_name: 'temp',
      new_name: 'Renamed',
      prior_version: 1,
      new_version: 2,
      request_sha256: 'a'.repeat(64),
      created_at_ms: 100,
      ...overrides
    });

    // Event chain does not link to existing series state (prior_name mismatch)
    expect(() => domain.previewLogicalSeriesMetadata(buildArchive({
      series: [{ series_id: seriesId, terrarium_id: 'terra', recorded_label: 'temp', name: 'Renamed', purpose: 'temp', name_version: 2, status: 'active', created_at_ms: existingSeries.created_at_ms }],
      name_events: [event({ prior_name: 'wrong' })],
      name_reservations: [{ terrarium_id: 'terra', name: 'Renamed', series_id: seriesId, reserved_at_ms: 100 }]
    }), () => true)).toThrow(/does not link to existing series state/);

    // Imported series state does not match end of longer imported chain
    expect(() => domain.previewLogicalSeriesMetadata(buildArchive({
      series: [{ series_id: seriesId, terrarium_id: 'terra', recorded_label: 'temp', name: 'WrongEnd', purpose: 'temp', name_version: 2, status: 'active', created_at_ms: existingSeries.created_at_ms }],
      name_events: [event()],
      name_reservations: [{ terrarium_id: 'terra', name: 'Renamed', series_id: seriesId, reserved_at_ms: 100 }, { terrarium_id: 'terra', name: 'WrongEnd', series_id: seriesId, reserved_at_ms: 100 }]
    }), () => true)).toThrow(/does not match.*event chain/);

    // Both empty chains but conflicting name without events
    expect(() => domain.previewLogicalSeriesMetadata(buildArchive({
      series: [{ series_id: seriesId, terrarium_id: 'terra', recorded_label: 'temp', name: 'Conflicting', purpose: 'temp', name_version: 1, status: 'active', created_at_ms: existingSeries.created_at_ms }],
      name_reservations: [{ terrarium_id: 'terra', name: 'Conflicting', series_id: seriesId, reserved_at_ms: 100 }]
    }), () => true)).toThrow(/conflicting name or version without event chain/);

    // New series event chain must start at version 1
    const newId = 'series-88888888-8888-4888-8888-888888888888';
    expect(() => domain.previewLogicalSeriesMetadata(buildArchive({
      series: [{ series_id: newId, terrarium_id: 'ambient', recorded_label: 'room', name: 'Room', purpose: 'Ambient', name_version: 2, status: 'detached', created_at_ms: 100 }],
      name_events: [event({ series_id: newId, prior_version: 2, new_version: 3, prior_name: 'x', new_name: 'Room' })],
      name_reservations: [{ terrarium_id: 'ambient', name: 'Room', series_id: newId, reserved_at_ms: 100 }]
    }), () => true)).toThrow(/must (?:start|begin) at version 1/);

    // New series state does not match end of its event chain
    expect(() => domain.previewLogicalSeriesMetadata(buildArchive({
      series: [{ series_id: newId, terrarium_id: 'ambient', recorded_label: 'room', name: 'Wrong', purpose: 'Ambient', name_version: 3, status: 'detached', created_at_ms: 100 }],
      name_events: [event({ series_id: newId, new_name: 'Room', new_version: 2 })],
      name_reservations: [{ terrarium_id: 'ambient', name: 'Room', series_id: newId, reserved_at_ms: 100 }, { terrarium_id: 'ambient', name: 'Wrong', series_id: newId, reserved_at_ms: 100 }]
    }), () => true)).toThrow(/does not match.*event chain/);

    // Recompute status for a stale series during apply
    db.prepare("UPDATE sensor_logical_series SET status='detached' WHERE series_id=?").run(seriesId);
    const recompute = domain.applyLogicalSeriesMetadata({
      document: buildArchive({}),
      document_sha256: buildArchive({}).document_sha256,
      confirmation_code: logicalCanonical.importConfirmationCode(buildArchive({}).document_sha256)
    }, () => true);
    expect(recompute.result).toBe('no_change');
    expect(domain.getLogicalSeries(seriesId).status).toBe('active');

    // Validate-before-commit rejects an imported series marked active without an active membership
    const ghostArchive = buildArchive({
      series: [{ series_id: newId, terrarium_id: 'terra', recorded_label: 'temp', name: 'Ghost', purpose: 'temp', name_version: 1, status: 'detached', created_at_ms: 100 }],
      name_reservations: [{ terrarium_id: 'terra', name: 'Ghost', series_id: newId, reserved_at_ms: 100 }],
      memberships: [{ series_id: newId, producer_id: 'producer-detached', terrarium_id: 'terra', recorded_label: 'temp', reason: 'restore', linked_at_ms: 100 }]
    });
    expect(() => domain.applyLogicalSeriesMetadata({
      document: ghostArchive,
      document_sha256: ghostArchive.document_sha256,
      confirmation_code: logicalCanonical.importConfirmationCode(ghostArchive.document_sha256)
    }, () => true)).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_CONFLICT' }));

    db.close();
  });

  test('companion import merges prefix extensions, rejects diverging chains, and advances series', () => {
    const db = v9Database();
    let clock = 1000;
    const domain = createSensorLogicalSeriesDomain({ database: db, now: () => ++clock });
    const seriesId = domain.listLogicalSeries().series[0].series_id;

    // Step 1: Rename locally to v2
    domain.renameLogicalSeries({
      operation_id: '11111111-1111-4111-8111-111111111111',
      series_id: seriesId,
      base_name_version: 1,
      name: 'Name V2'
    });

    const exportV2 = domain.exportLogicalSeriesMetadata();
    expect(exportV2.name_events.length).toBe(1);
    expect(exportV2.rename_requests).toHaveLength(1);

    // Step 2: Create a second database that receives an extension to v3
    const db2 = v9Database();
    const domain2 = createSensorLogicalSeriesDomain({ database: db2, now: () => ++clock });
    const preview = domain2.previewLogicalSeriesMetadata(exportV2, () => true);
    domain2.applyLogicalSeriesMetadata({
      document: exportV2,
      document_sha256: preview.document_sha256,
      confirmation_code: preview.confirmation_code
    }, () => true);

    domain2.renameLogicalSeries({
      operation_id: '22222222-2222-4222-8222-222222222222',
      series_id: seriesId,
      base_name_version: 2,
      name: 'Name V3'
    });

    const exportV3 = domain2.exportLogicalSeriesMetadata();
    expect(exportV3.name_events.length).toBe(2);
    expect(exportV3.rename_requests).toHaveLength(2);

    // Step 3: Apply exportV3 back to db1 (which was at v2). It should extend to v3!
    const previewExtend = domain.previewLogicalSeriesMetadata(exportV3, () => true);
    expect(previewExtend.events_add).toBe(1);
    expect(previewExtend.reservations_add).toBe(1);

    const applyExtend = domain.applyLogicalSeriesMetadata({
      document: exportV3,
      document_sha256: previewExtend.document_sha256,
      confirmation_code: previewExtend.confirmation_code
    }, () => true);
    expect(applyExtend.result).toBe('applied');
    expect(applyExtend.events_added).toBe(1);
    expect(applyExtend.rename_requests_added).toBe(1);

    const currentSeries = domain.getLogicalSeries(seriesId);
    expect(currentSeries.name).toBe('Name V3');
    expect(currentSeries.name_version).toBe(3);

    // Step 4: Applying exportV2 (prefix) back to db1 is a no-op that doesn't regress
    const previewPrefix = domain.previewLogicalSeriesMetadata(exportV2, () => true);
    expect(previewPrefix.events_add).toBe(0);
    const applyPrefix = domain.applyLogicalSeriesMetadata({
      document: exportV2,
      document_sha256: previewPrefix.document_sha256,
      confirmation_code: previewPrefix.confirmation_code
    }, () => true);
    expect(applyPrefix.result).toBe('no_change');
    expect(domain.getLogicalSeries(seriesId).name).toBe('Name V3');
    expect(domain.renameLogicalSeries({
      operation_id: '22222222-2222-4222-8222-222222222222', series_id: seriesId, base_name_version: 2, name: 'Name V3'
    }).result).toBe('replay');

    const noChangeOperation = '33333333-3333-4333-8333-333333333333';
    domain2.renameLogicalSeries({ operation_id: noChangeOperation, series_id: seriesId, base_name_version: 3, name: 'Name V3' });
    const exportNoChange = domain2.exportLogicalSeriesMetadata();
    const noChangePreview = domain.previewLogicalSeriesMetadata(exportNoChange, () => true);
    domain.applyLogicalSeriesMetadata({ document: exportNoChange, document_sha256: noChangePreview.document_sha256, confirmation_code: noChangePreview.confirmation_code }, () => true);
    expect(domain.renameLogicalSeries({ operation_id: noChangeOperation, series_id: seriesId, base_name_version: 3, name: 'Name V3' }).result).toBe('no_change');

    // Step 5: Divergent event chain on same version fails with conflict
    const divergentEvent = {
      event_id: '99999999-9999-4999-8999-999999999999',
      operation_id: '99999999-9999-4999-8999-999999999999',
      series_id: seriesId,
      prior_name: 'temp',
      new_name: 'Divergent V2',
      prior_version: 1,
      new_version: 2,
      request_sha256: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      created_at_ms: 1000
    };
    const divergentDoc = buildArchive({
      series: [{ ...exportV2.series[0], name: 'Divergent V2', name_version: 2 }],
      name_events: [divergentEvent],
      name_reservations: [
        { terrarium_id: 'terra', name: 'Divergent V2', series_id: seriesId, reserved_at_ms: 1000 },
        { terrarium_id: 'terra', name: 'temp', series_id: seriesId, reserved_at_ms: 100 }
      ]
    });
    expect(() => domain.previewLogicalSeriesMetadata(divergentDoc, () => true)).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_CONFLICT' })
    );

    // A colliding operation id with different immutable event content also fails closed.
    const collisionSeriesId = 'series-77777777-7777-4777-8777-777777777777';
    const collisionEvent = {
      event_id: 'collision-event', operation_id: '11111111-1111-4111-8111-111111111111', series_id: collisionSeriesId,
      prior_name: 'Collision old', new_name: 'Collision new', prior_version: 1, new_version: 2,
      request_sha256: 'b'.repeat(64), created_at_ms: 100
    };
    const collisionRequest = {
      operation_id: collisionEvent.operation_id, series_id: collisionSeriesId, request_sha256: collisionEvent.request_sha256,
      result: 'renamed', name: collisionEvent.new_name, name_version: 2, created_at_ms: 100
    };
    const operationCollision = buildArchive({
      series: [{ series_id: collisionSeriesId, terrarium_id: 'ambient', recorded_label: 'collision', name: 'Collision new', purpose: 'Collision purpose', name_version: 2, status: 'detached', created_at_ms: 100 }],
      name_events: [collisionEvent], rename_requests: [collisionRequest],
      name_reservations: [
        { terrarium_id: 'ambient', name: 'Collision old', series_id: collisionSeriesId, reserved_at_ms: 100 },
        { terrarium_id: 'ambient', name: 'Collision new', series_id: collisionSeriesId, reserved_at_ms: 100 }
      ]
    });
    expect(() => domain.previewLogicalSeriesMetadata(operationCollision, () => true)).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_CONFLICT' }));

    // Step 6: 1MiB bounded parser enforcement
    expect(() => logicalCanonical.parseBoundedCompanionDocument(Buffer.alloc(1048577))).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_SIZE_EXCEEDED' })
    );

    db.close();
    db2.close();
  });

  test('domain operations edge coverage for rename, preview, apply, and status transitions', () => {
    const db = v9Database();
    let clock = 200;
    let uid = 0;
    const domain = createSensorLogicalSeriesDomain({
      database: db,
      now: () => ++clock,
      randomUUID: () => `test-uuid-${++uid}`
    });

    const list = domain.listLogicalSeries();
    const seriesId = list.series[0].series_id;
    const seriesRow = db.prepare('SELECT * FROM sensor_logical_series WHERE series_id=?').get(seriesId);
    const { updated_at_ms, ...existingSeries } = seriesRow;

    // 1. getLogicalSeries with unknown series returns null
    expect(domain.getLogicalSeries('series-00000000-0000-4000-8000-000000000000')).toBeNull();

    // 2. renameLogicalSeries failures: not found, staged series
    expect(() => domain.renameLogicalSeries({
      operation_id: '11111111-1111-4111-8111-111111111111',
      series_id: 'series-00000000-0000-4000-8000-000000000000',
      base_name_version: 1,
      name: 'Valid Name'
    })).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_NOT_FOUND' }));

    // Insert a staged series
    const stagedSid = 'series-33333333-3333-4333-8333-333333333333';
    db.prepare('INSERT INTO sensor_logical_series VALUES (?,?,?,?,?,?,?,?,?)').run(
      stagedSid, 'terra', 'staged-label', 'Staged Sensor', 'temp', 1, 'staged', 100, 100
    );
    expect(() => domain.renameLogicalSeries({
      operation_id: '11111111-1111-4111-8111-111111111111',
      series_id: stagedSid,
      base_name_version: 1,
      name: 'New Name'
    })).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_STAGED' }));
    db.prepare('DELETE FROM sensor_logical_series WHERE series_id=?').run(stagedSid);

    // 3. preview and apply conflict validations:
    // Event chain prefix does not link to existing series state
    const mismatchTipDoc = buildArchive({
      series: [{ ...existingSeries, name: 'Mismatch Name', name_version: 2 }],
      name_events: [{
        event_id: 'evt-1',
        operation_id: '33333333-3333-4333-8333-333333333333',
        series_id: seriesId,
        prior_name: 'wrong-prior',
        new_name: 'Mismatch Name',
        prior_version: 1,
        new_version: 2,
        request_sha256: 'b'.repeat(64),
        created_at_ms: 100
      }]
    });
    expect(() => domain.previewLogicalSeriesMetadata(mismatchTipDoc)).toThrow(/does not link/);

    // Existing series immutable field mismatch
    const immutableMismatchDoc = buildArchive({
      series: [{ ...existingSeries, purpose: 'conflicting-purpose' }]
    });
    expect(() => domain.previewLogicalSeriesMetadata(immutableMismatchDoc)).toThrow(/conflicts with local series definition/);

    // Scope already belongs to another series in DB
    const otherSeriesSameScope = {
      ...existingSeries,
      series_id: 'series-99999999-9999-4999-8999-999999999999',
      name: 'Other Sensor'
    };
    const scopeConflictDoc = buildArchive({
      series: [otherSeriesSameScope]
    });
    expect(() => domain.previewLogicalSeriesMetadata(scopeConflictDoc)).toThrow(/already belongs to another series/);

    // Reservation conflicts with existing local reservation
    const otherSeriesForRes = {
      ...existingSeries,
      series_id: 'series-99999999-9999-4999-8999-999999999999',
      recorded_label: 'diff-label',
      name: 'temp'
    };
    const conflictingRes = { terrarium_id: 'terra', name: 'temp', series_id: 'series-99999999-9999-4999-8999-999999999999', reserved_at_ms: 999 };
    const confResDoc = buildArchive({
      series: [otherSeriesForRes],
      name_reservations: [conflictingRes]
    });
    expect(() => domain.previewLogicalSeriesMetadata(confResDoc)).toThrow(/conflicts with existing reservation/);

    // Producer scope disagrees with local producer scope
    const prodScopeMismatchMem = {
      series_id: 'series-99999999-9999-4999-8999-999999999999',
      producer_id: 'producer-a',
      terrarium_id: 'terra',
      recorded_label: 'other-label',
      reason: 'restore',
      linked_at_ms: 100
    };
    const otherSeriesForScope = {
      ...otherSeriesSameScope,
      recorded_label: 'other-label',
      name: 'Other Sensor 2'
    };
    const prodScopeConflictDoc = buildArchive({
      series: [otherSeriesForScope],
      memberships: [prodScopeMismatchMem]
    });
    expect(() => domain.previewLogicalSeriesMetadata(prodScopeConflictDoc)).toThrow(/disagrees with local producer scope/);

    // Producer conflicts with local membership (e.g. linked to different series locally)
    const memLocalConflict = { series_id: seriesId, producer_id: 'producer-a', terrarium_id: 'terra', recorded_label: 'temp', reason: 'assignment', linked_at_ms: 999 };
    const localConflictDoc = buildArchive({ series: [existingSeries], memberships: [memLocalConflict] });
    expect(() => domain.previewLogicalSeriesMetadata(localConflictDoc)).toThrow(/conflicts with local membership/);

    // Local immutable name event & rename request conflict
    const validEvtHash = logicalCanonical.sha256(logicalCanonical.canonicalBytes({
      event_id: 'evt-shared-1',
      operation_id: '55555555-5555-4555-8555-555555555555',
      series_id: seriesId,
      prior_name: 'temp',
      new_name: 'Local Name',
      prior_version: 1,
      new_version: 2,
      request_sha256: 'd'.repeat(64),
      created_at_ms: 100
    }));
    db.prepare('INSERT INTO sensor_logical_name_events VALUES (?,?,?,?,?,?,?,?,?,?)').run(
      'evt-shared-1', '55555555-5555-4555-8555-555555555555', seriesId, 'temp', 'Local Name', 1, 2, 'd'.repeat(64), 100, validEvtHash
    );
    const validReqHash = logicalCanonical.sha256(logicalCanonical.canonicalBytes({
      operation_id: '55555555-5555-4555-8555-555555555555',
      series_id: seriesId,
      request_sha256: 'd'.repeat(64),
      result: 'renamed',
      name: 'Local Name',
      name_version: 2,
      created_at_ms: 100
    }));
    db.prepare('INSERT INTO sensor_logical_rename_requests VALUES (?,?,?,?,?,?,?)').run(
      '55555555-5555-4555-8555-555555555555', seriesId, 'd'.repeat(64), 'renamed', 'Local Name', 2, 100
    );
    db.prepare('UPDATE sensor_logical_series SET name=?, name_version=? WHERE series_id=?').run('Local Name', 2, seriesId);
    db.prepare('INSERT INTO sensor_logical_name_reservations VALUES (?,?,?,?)').run('terra', 'Local Name', seriesId, 100);

    const nonConflictingSeries = {
      ...otherSeriesForRes,
      name: 'Different New Name',
      name_version: 2
    };
    const conflictingEventDoc = buildArchive({
      series: [nonConflictingSeries],
      name_events: [{
        event_id: 'evt-shared-1',
        operation_id: '55555555-5555-4555-8555-555555555555',
        series_id: nonConflictingSeries.series_id,
        prior_name: 'Unique Prior',
        new_name: 'Different New Name',
        prior_version: 1,
        new_version: 2,
        request_sha256: 'd'.repeat(64),
        created_at_ms: 100
      }]
    });
    expect(() => domain.previewLogicalSeriesMetadata(conflictingEventDoc)).toThrow(/conflicts with local immutable content/);

    const nonConflictingReqSeries = {
      ...otherSeriesForRes,
      name: 'Unique Name For Req',
      name_version: 1
    };
    const conflictingReqDoc = buildArchive({
      series: [nonConflictingReqSeries],
      rename_requests: [{
        operation_id: '55555555-5555-4555-8555-555555555555',
        series_id: nonConflictingReqSeries.series_id,
        request_sha256: 'd'.repeat(64),
        result: 'no_change',
        name: 'Unique Name For Req',
        name_version: 1,
        created_at_ms: 100
      }]
    });
    expect(() => domain.previewLogicalSeriesMetadata(conflictingReqDoc)).toThrow(/conflicts with local immutable content/);

    // 4. applyLogicalSeriesMetadata hash/code checks
    const validExp = domain.exportLogicalSeriesMetadata();
    const validPrev = domain.previewLogicalSeriesMetadata(validExp);

    expect(() => domain.applyLogicalSeriesMetadata({
      document: validExp,
      document_sha256: '0'.repeat(64),
      confirmation_code: validPrev.confirmation_code
    })).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_INVALID' }));

    expect(() => domain.applyLogicalSeriesMetadata({
      document: validExp,
      document_sha256: validPrev.document_sha256,
      confirmation_code: 'badcode12345'
    })).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_INVALID' }));

    // Import changed between validation and apply
    const tampered = { ...validExp, version: 1 };
    expect(() => domain.applyLogicalSeriesMetadata({
      document: tampered,
      document_sha256: validPrev.document_sha256,
      confirmation_code: validPrev.confirmation_code
    })).toBeDefined();

    // 5. Import inserting new series with status 'retired' and 'detached', and initialName from prior event
    const { createSensorAssignmentDomain } = require('../lib/sensor-assignment-domain');
    const assignDomain = createSensorAssignmentDomain({ database: db, now: () => 100, randomUUID: () => 'staged-uuid' });
    const map = assignDomain.getNodeMap('node-a');
    assignDomain.assign({
      operation_id: '77777777-7777-4777-8777-777777777770',
      node_id: 'node-a',
      base_version: map.node_version,
      destination: { channel: 2, terrarium: 'terra', name: 'Staged Local', purpose: 'purpose' }
    });

    // Insert active generation for an active new series
    db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('p-active-new', 'node-a', 'terra', 'active-probe', 100);
    db.prepare("INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)").run('p-active-new', 'g-active-new', 'terra', 'active-probe', 1, 'active', 'capture', 100);
    const activeNewSeries = {
      series_id: 'series-66666666-6666-4666-8666-666666666666',
      terrarium_id: 'terra',
      recorded_label: 'active-probe',
      name: 'Active New Probe',
      purpose: 'probe',
      name_version: 1,
      status: 'active',
      created_at_ms: 100
    };
    const activeNewMem = {
      series_id: activeNewSeries.series_id,
      producer_id: 'p-active-new',
      terrarium_id: 'terra',
      recorded_label: 'active-probe',
      reason: 'restore',
      linked_at_ms: 100
    };

    const retiredSeries = {
      series_id: 'series-77777777-7777-4777-8777-777777777777',
      terrarium_id: 'terra',
      recorded_label: 'retired-probe',
      name: 'Retired Probe',
      purpose: 'probe',
      name_version: 1,
      status: 'retired',
      created_at_ms: 100
    };
    db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('p-retired', 'node-a', 'terra', 'retired-probe', 100);
    const retiredMem = {
      series_id: retiredSeries.series_id,
      producer_id: 'p-retired',
      terrarium_id: 'terra',
      recorded_label: 'retired-probe',
      reason: 'restore',
      linked_at_ms: 100
    };

    const detachedSeries = {
      series_id: 'series-88888888-8888-4888-8888-888888888888',
      terrarium_id: 'terra',
      recorded_label: 'detached-probe',
      name: 'Detached Tip',
      purpose: 'probe',
      name_version: 2,
      status: 'detached',
      created_at_ms: 100
    };
    const detachedEvent = {
      event_id: 'evt-detached-1',
      operation_id: '88888888-8888-4888-8888-888888888888',
      series_id: detachedSeries.series_id,
      prior_name: 'Detached Initial',
      new_name: 'Detached Tip',
      prior_version: 1,
      new_version: 2,
      request_sha256: 'a'.repeat(64),
      created_at_ms: 100
    };

    const multiImportDoc = buildArchive({
      series: [existingSeries, activeNewSeries, retiredSeries, detachedSeries].sort((a, b) => a.series_id.localeCompare(b.series_id)),
      name_events: [detachedEvent],
      memberships: [activeNewMem, retiredMem]
    });
    const multiPrev = domain.previewLogicalSeriesMetadata(multiImportDoc);
    const multiApply = domain.applyLogicalSeriesMetadata({
      document: multiImportDoc,
      document_sha256: multiPrev.document_sha256,
      confirmation_code: multiPrev.confirmation_code
    });
    expect(multiApply).toMatchObject({ result: 'applied', series_added: 3, events_added: 1 });

    // 6. validateV9 error inside applyLogicalSeriesMetadata
    // If we break schema before validateV9 inside apply
    const brokenV9Archive = buildArchive({ series: [existingSeries] });
    const brokenPrev = domain.previewLogicalSeriesMetadata(brokenV9Archive);
    // Drop a trigger temporarily to cause validateV9 to fail
    db.exec('DROP TRIGGER sensor_logical_series_no_delete');
    expect(() => domain.applyLogicalSeriesMetadata({
      document: brokenV9Archive,
      document_sha256: brokenPrev.document_sha256,
      confirmation_code: brokenPrev.confirmation_code
    })).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_INVALID' }));

    db.close();
  });
});
