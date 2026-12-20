'use strict';

const path = require('path');
const express = require('express');
const request = require('supertest');
const { createBaselineRouter } = require('../../routes/baseline');
const { createConfigRouter } = require('../../routes/config');
const { createConfigService } = require('../../lib/services/config');
const { createCareService } = require('../../lib/services/care');
const { createBaselineService } = require('../../lib/services/baseline');
const { createBaselineResidentHelpers } = require('../../lib/baseline-residents');
const { createAtomicBaselinePersistence } = require('../../lib/occupancy-persistence');
const { canonicalizeBaselineSchedules, formatScheduleEntry } = require('../../lib/environment-events');

// Use the same real projection, revision checks and persistence for route and editor tests.
function settingsApi({ paths, fs, current, mock }) {
  const care = createCareService();
  const residents = createBaselineResidentHelpers({ ...care, path, residentIdPattern: /^[a-z0-9-]+$/,
    residentPhotoSlots: [], residentPhotoQuality: new Set(), maxActiveResidents: 5,
    cameraLocationValues: new Set(['unknown']), cameraLocationLabels: { unknown: 'Unknown' },
    normalizeResidentReferenceScores: () => ({}), emptyBaseline: () => service.emptyBaseline(),
    normalizeBaselineCareProfiles: data => service.normalizeBaselineCareProfiles(data) });
  const service = createBaselineService({ ...care, ...residents, fs, formatScheduleEntry,
    persistBaseline: createAtomicBaselinePersistence({ fs }) });
  const alias = mock();
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.tPaths = paths; next(); });
  app.use(createBaselineRouter({ ...care, ...residents, ...service, fs, baselineService: service,
    capabilities: { nullable_wire_contract: current }, canonicalizeBaselineSchedules,
    syncRegistryPrimaryResident: alias, logger: { log: mock(), error: mock() } }));
  app.use(createConfigRouter(createConfigService({ fs, withConfigDefaults: care.withConfigDefaults })));
  return { http: request(app), alias };
}

module.exports = { settingsApi };
