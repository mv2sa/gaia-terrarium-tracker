'use strict';

const { createSensorAssignmentBrowserService } = require('../lib/services/sensor-assignment-browser');
const { createSensorAssignmentBrowserRouter } = require('../routes/sensor-assignment-browser');
const express = require('express');
const request = require('supertest');

test('a move checks the removed scope at admission even if registry membership changed after preflight', async () => {
  const probe = { channel: 0, terrarium: 'room-east', label: 'East' };
  const body = { operation_id: '01234567-89ab-4cde-8123-456789abcdef', node_id: 'north', base_version: 'a'.repeat(64),
    probes: [], intent: 'save', history_policy: 'preserve', reset_scopes: [], confirm_remove_all: true };
  const south = { node_id: 'south', node_version: 'b'.repeat(64), probes: [] };
  const series = { series_id: 'series-east', terrarium_id: 'room-east', recorded_label: 'East', status: 'active' };
  const domain = { listNodeMaps: () => [{ node_id: 'north', probes: [probe] }, south], listLogicalSeries: () => ({ series: [series] }),
    request: jest.fn(() => ({ result: 'transition' })) };
  const registry = new Set(['room-east']);
  const service = createSensorAssignmentBrowserService({ withAssignmentRequest: fn => fn(domain), controlsEnabled: true,
    referenceZoneId: 'ambient', validateTerrarium: id => registry.has(id) });
  const app = express();
  app.use(express.json());
  app.use(createSensorAssignmentBrowserRouter({ service, runtimeSchema: 'v10', assignmentControlsEnabled: true }));
  const move = source => request(app).put('/api/sensors/map').set('X-Sensor-Move-Source', source).set('X-Sensor-Move-Series', 'series-east').send(body);
  registry.delete(probe.terrarium);
  expect((await move('room-east')).body.code).toBe('SENSOR_TERRARIUM_UNKNOWN');
  expect((await move('ambient')).body.code).toBe('SENSOR_ASSIGNMENT_CANARY_INVALID');
  expect(domain.request).not.toHaveBeenCalled();
  registry.add(probe.terrarium);
  south.probes = Array.from({ length: 8 }, (_, channel) => ({ channel, terrarium: 'room-east', label: `busy-${channel}` }));
  expect((await move('room-east')).status).toBe(409);
  south.probes = [{ channel: 4, terrarium: 'removed', label: 'West' }];
  expect((await move('room-east')).status).toBe(409);
  south.probes = [probe];
  expect((await move('room-east')).status).toBe(409);
  south.probes = [{ ...probe, channel: 8, label: 'Outside mux' }];
  expect((await move('room-east')).status).toBe(409);
  south.probes = [];
  south.unresolved_operation = { operation_id: 'other' };
  expect((await move('room-east')).body.code).toBe('SENSOR_ASSIGNMENT_OPERATION_CONFLICT');
  south.unresolved_operation = null;
  expect(domain.request).not.toHaveBeenCalled();
  series.series_id = 'replaced';
  expect((await move('room-east')).status).toBe(409);
  expect(domain.request).not.toHaveBeenCalled();
  series.series_id = 'series-east';
  expect((await move('room-east')).status).toBe(201);
  expect(domain.request).toHaveBeenCalledWith(body);
  registry.delete(probe.terrarium);
  expect((await request(app).put('/api/sensors/map').send(body)).status).toBe(201);
});

test('the map status lookup reports only the original operation ID, node and durable phase', async () => {
  const operation_id = '01234567-89ab-4cde-8123-456789abcdef';
  const domain = { getOperation: jest.fn(() => ({ operation_id, node_id: 'north', phase: 'committed', desired_blob: 'private' })) };
  const service = createSensorAssignmentBrowserService({ withAssignmentRequest: fn => fn(domain), controlsEnabled: true });
  const app = express(); app.use(createSensorAssignmentBrowserRouter({ service, runtimeSchema: 'v10', assignmentControlsEnabled: true }));
  const url = `/api/sensors/map?operation_id=${operation_id}`;
  const result = await request(app).get(url);
  expect(result.status).toBe(200); expect(result.headers['cache-control']).toBe('no-store');
  expect(result.body).toEqual({ operation_id, node_id: 'north', phase: 'committed' });
  domain.getOperation.mockReturnValueOnce({ node_id: 'north', phase: 'requested', blocked_code: 'RECOVERY_REQUIRED', desired_blob: 'private' });
  expect((await request(app).get(url)).body).toEqual({ operation_id, node_id: 'north', phase: 'requested', blocked_code: 'RECOVERY_REQUIRED' });
  domain.getOperation.mockReturnValueOnce(null);
  expect((await request(app).get(url)).body).toEqual({ operation_id, phase: 'unknown' });
  expect((await request(app).get('/api/sensors/map?operation_id=bad')).status).toBe(400);
});

test('move admission checks retained destination rows again after the browser preflight', () => {
  const map = { node_id: 'north', probes: [{ terrarium: 'gone', channel: 1, label: 'A' }] };
  const domain = { listNodeMaps: () => [map], moveDestination: jest.fn() };
  const service = createSensorAssignmentBrowserService({ withAssignmentRequest: fn => fn(domain), controlsEnabled: true,
    validateTerrarium: id => id === 'valid' });
  expect(() => service.moveDestination({ node_id: 'north', terrarium: 'valid', channel: 3 })).toThrow('SENSOR_TERRARIUM_UNKNOWN');
  map.probes[0].terrarium = 'valid';
  expect(() => service.moveDestination({ node_id: 'north', terrarium: 'valid', channel: 1 })).toThrow('SENSOR_ASSIGNMENT_CHANNEL_CONFLICT');
  expect(domain.moveDestination).not.toHaveBeenCalled();
});

describe.each(['assign', 'reassign', 'moveDestination'])('%s fleet admission', method => {
  const body = { operation_id: 'op-1', node_id: 'north', terrarium: 'ambient', destination: { terrarium: 'ambient' } };
  const north = { node_id: 'north', probes: [] };
  const pending = { unresolved_operation: { operation_id: body.operation_id } };

  function fixture(maps) {
    const domain = { listNodeMaps: () => maps, [method]: jest.fn(() => ({ result: 'transition' })) };
    const ensureReferenceZone = jest.fn();
    const service = createSensorAssignmentBrowserService({
      controlsEnabled: true, referenceZoneId: 'ambient', ensureReferenceZone,
      withAssignmentRequest: fn => fn(domain)
    });
    return { domain, ensureReferenceZone, submit: () => service[method](body) };
  }

  test.each([
    [[north, { node_id: 'south', ...pending }], 'SENSOR_ASSIGNMENT_OPERATION_CONFLICT'],
    [[{ ...north, unresolved_operation: { operation_id: 'op-2' } }], 'SENSOR_ASSIGNMENT_OPERATION_CONFLICT'],
    [null, 'SENSOR_ASSIGNMENT_V8_UNAVAILABLE'],
    [[], 'SENSOR_ASSIGNMENT_V8_UNAVAILABLE']
  ])('blocks unavailable maps and competing requests before side effects: %j', (maps, code) => {
    const { submit, domain, ensureReferenceZone } = fixture(maps);
    expect(submit).toThrow(expect.objectContaining({ code }));
    expect(domain[method]).not.toHaveBeenCalled();
    expect(ensureReferenceZone).not.toHaveBeenCalled();
  });

  test('allows only the same node and operation through to domain replay validation', () => {
    const { submit, domain, ensureReferenceZone } = fixture([{ ...north, ...pending }]);
    expect(submit()).toEqual({ result: 'transition' });
    expect(domain[method]).toHaveBeenCalledWith(body);
    expect(ensureReferenceZone).toHaveBeenCalledTimes(1);
  });

  test('exact retries reach domain validation ahead of newer fleet work and provisioning', () => {
    const { submit, domain, ensureReferenceZone } = fixture([north, { node_id: 'south', unresolved_operation: { operation_id: 'other' } }]);
    domain.getOperation = () => ({ node_id: 'north', phase: 'committed' });
    domain[method].mockReturnValueOnce({ replay: true }).mockImplementationOnce(() => { throw new Error('SENSOR_ASSIGNMENT_OPERATION_CONFLICT'); });
    expect(submit()).toEqual({ replay: true }); expect(domain[method]).toHaveBeenCalledWith(body);
    expect(submit).toThrow('SENSOR_ASSIGNMENT_OPERATION_CONFLICT'); expect(ensureReferenceZone).not.toHaveBeenCalled();
  });
});
