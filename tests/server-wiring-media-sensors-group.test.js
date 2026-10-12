'use strict';

jest.mock('../lib/services/uploads', () => ({ createUploadsService: jest.fn(() => ({ isLikelyJpeg: jest.fn() })) }));
jest.mock('../lib/services/observations', () => ({ createObservationsService: jest.fn(() => ({ observationJsonlPath: jest.fn() })) }));
jest.mock('../lib/services/sensors', () => ({ createSensorsService: jest.fn(() => ({})) }));
jest.mock('../lib/arcadia/demo-camera-history', () => ({ createDemoCameraHistory: jest.fn(() => ({ demoCameraFramesForDate: jest.fn() })) }));
const { createMediaSensorsGroup } = require('../lib/server-wiring/media-sensors-group');
const { createObservationsService } = require('../lib/services/observations');
const { createSensorsService } = require('../lib/services/sensors');
const { createDemoCameraHistory } = require('../lib/arcadia/demo-camera-history');

test('raw media and sensors receive canonical injected helpers without analysis construction', () => {
  const deps = { cameraFramesForDate: jest.fn(), timelapseImageUrl: jest.fn(),
    sensorAuthority: {}, logicalSeriesResolver: {}, sensorHistorySource: 'server', trendWindowResolver: {} };
  const group = createMediaSensorsGroup(deps);
  expect(group.observationJsonlPath).toBe(group.observationsService.observationJsonlPath);
  expect(group.isLikelyJpeg).toBe(group.uploadsService.isLikelyJpeg);
  expect(createObservationsService).toHaveBeenCalledWith(expect.objectContaining({
    cameraFramesForDate: deps.cameraFramesForDate, timelapseImageUrl: deps.timelapseImageUrl
  }));
  expect(createObservationsService.mock.calls[0][0]).not.toHaveProperty('pendingCameraFrameObservation');
  expect(createObservationsService.mock.calls[0][0].demoCameraFramesForDate)
    .toBe(createDemoCameraHistory.mock.results[0].value.demoCameraFramesForDate);
  expect(createSensorsService).toHaveBeenCalledWith(expect.objectContaining({ selectedSource: 'server',
    canonicalPageReader: deps.sensorAuthority, logicalSeriesResolver: deps.logicalSeriesResolver,
    trendWindowResolver: deps.trendWindowResolver }));
});
