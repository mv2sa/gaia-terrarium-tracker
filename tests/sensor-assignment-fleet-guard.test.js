'use strict';

const { createSensorAssignmentBrowserService } = require('../lib/services/sensor-assignment-browser');
const { createSensorAssignmentBrowserRouter } = require('../routes/sensor-assignment-browser');
const express = require('express');
const request = require('supertest');

test('a move checks the removed scope at admission even if registry membership changed after preflight', async () => {
  const probe = { channel: 0, terrarium: 'room-east', label: 'East' };
  const body = { operation_id: '01234567-89ab-4cde-8123-456789abcdef', node_id: 'north', base_version: 'a'.repeat(64),
    probes: [], intent: 'save', history_policy: 'preserve', reset_scopes: [], confirm_remove_all: true };
  const domain = { listNodeMaps: () => [{ node_id: 'north', probes: [probe] }], request: jest.fn(() => ({ result: 'transition' })) };
  const registry = new Set(['room-east']);
  const service = createSensorAssignmentBrowserService({ withAssignmentRequest: fn => fn(domain), controlsEnabled: true,
    referenceZoneId: 'ambient', validateTerrarium: id => registry.has(id) });
  const app = express();
  app.use(express.json());
  app.use(createSensorAssignmentBrowserRouter({ service, runtimeSchema: 'v10', assignmentControlsEnabled: true }));
  const move = source => request(app).put('/api/sensors/map').set('X-Sensor-Move-Source', source).send(body);
  registry.delete(probe.terrarium);
  expect((await move('room-east')).body.code).toBe('SENSOR_TERRARIUM_UNKNOWN');
  expect((await move('ambient')).body.code).toBe('SENSOR_ASSIGNMENT_CANARY_INVALID');
  expect(domain.request).not.toHaveBeenCalled();
  registry.add(probe.terrarium);
  expect((await move('room-east')).status).toBe(201);
  expect(domain.request).toHaveBeenCalledWith(body);
  registry.delete(probe.terrarium);
  expect((await request(app).put('/api/sensors/map').send(body)).status).toBe(201);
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
});
