'use strict';

function mockRouter(name) {
  const exportName = `create${name.split('-').map(part => part[0].toUpperCase() + part.slice(1)).join('')}Router`;
  jest.doMock(`../routes/${name}`, () => ({ [exportName]: jest.fn(() => ({})) }));
}

test('retained media and observation groups register only raw/manual surfaces', () => {
  jest.resetModules();
  for (const name of ['baseline', 'environment-events', 'timelapse', 'images', 'observations', 'caretaker-note', 'vision-camera-status']) mockRouter(name);
  const { mountMediaCareRoutes, createImagesRouterMount } = require('../lib/route-wiring/media-care-routes');
  const { mountObservationIntakeRoutes } = require('../lib/route-wiring/observation-intake-routes');
  const registrations = [];
  const deps = { core: { fs: {}, path: require('path'), spawn: jest.fn() }, paths: {}, constants: {},
    registry: { loadRegistry: jest.fn() }, uploads: {}, timelapse: { selectRenderFrames: jest.fn() }, helpers: { trendWindowResolver: {}, getLocalDateStr: jest.fn() },
    observations: {}, services: { observationsService: {} }, careAndBaseline: {}, residents: {} };
  mountMediaCareRoutes(deps, callback => registrations.push(callback));
  mountObservationIntakeRoutes(deps, callback => registrations.push(callback), { arcadiaRouteDeps: {} });
  const app = { use: jest.fn() };
  registrations.forEach(callback => callback(app));
  createImagesRouterMount(deps);
  expect(app.use).toHaveBeenCalledTimes(6);
  const { createBaselineRouter } = require('../routes/baseline');
  const { createTimelapseRouter } = require('../routes/timelapse');
  const { createCaretakerNoteRouter } = require('../routes/caretaker-note');
  expect(createBaselineRouter.mock.calls[0][0].checkedAt()).toEqual(expect.any(String));
  expect(createCaretakerNoteRouter.mock.calls[0][0].dateFactory()).toBeInstanceOf(Date);
  expect(createTimelapseRouter.mock.calls[0][0].selectRenderFrames).toBe(deps.timelapse.selectRenderFrames);
  expect(createTimelapseRouter.mock.calls[0][0].loadRegistry).toBe(deps.registry.loadRegistry);
  expect(createTimelapseRouter.mock.calls[0][0]).not.toHaveProperty('getTimelapseCandidates');
  const { createEnvironmentEventsRouter } = require('../routes/environment-events');
  expect(createEnvironmentEventsRouter).toHaveBeenCalledWith({ fs: deps.core.fs,
    getLocalDateStr: deps.helpers.getLocalDateStr, trendWindowResolver: deps.helpers.trendWindowResolver });
});
