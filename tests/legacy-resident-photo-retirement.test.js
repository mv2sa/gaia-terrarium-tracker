'use strict';

const express = require('express');
const request = require('supertest');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { createImagesRouter } = require('../routes/images');
const { createResidentsRouter } = require('../routes/residents');
const { createResidentsService } = require('../lib/services/residents');
const { ROUTE_POLICY_TABLE, buildPolicyEntries, classifyRoute, CLASSIFICATIONS } = require('../lib/authorization');

describe('legacy resident-photo route retirement (#242)', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'retirement-test-'));
  });

  afterEach(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('images router does not handle GET /api/images/residents/:residentId/:slot.jpg', async () => {
    const timelapseDir = path.join(tmpDir, 'timelapse');
    fs.mkdirSync(timelapseDir, { recursive: true });

    const router = createImagesRouter({
      fs,
      path,
      timelapseDir,
      safeUploadedFilename: fn => fn,
      pathInsideDir: () => true,
      loadRegistry: () => ({ terrariums: [] }),
      cameraOwnersFromRegistry: () => ({}),
      cameraFrameOwnershipValidation: () => null
    });

    const app = express();
    app.use(router);

    const res = await request(app).get('/api/images/residents/picasso/profile.jpg');
    expect(res.status).toBe(404);
  });

  test('authorization route policy does not contain GET /api/images/residents/:residentId/:slot.jpg', () => {
    const allRoutes = ROUTE_POLICY_TABLE.flatMap(group => group.routes);
    expect(allRoutes).not.toContain('GET /api/images/residents/:residentId/:slot.jpg');

    const policyEntries = buildPolicyEntries(ROUTE_POLICY_TABLE);
    const classification = classifyRoute(policyEntries, 'GET', '/api/images/residents/picasso/profile.jpg');
    expect(classification).toBe(CLASSIFICATIONS.UNKNOWN);
  });

  test('residents service does not export residentPhotoUrl', () => {
    const service = createResidentsService({
      fs,
      path,
      crypto: require('crypto'),
      residentIdPattern: /^[a-z0-9-]+$/,
      residentPhotoSlots: new Set(['profile', 'head', 'body', 'side']),
      pathInsideDir: () => true,
      normalizeBaselineResidents: d => d,
      writeBaselineFiles: jest.fn()
    });

    expect(service.residentPhotoUrl).toBeUndefined();
    expect(typeof service.residentPhotoRelativePath).toBe('function');
    expect(typeof service.safeResidentReferencePhotoPath).toBe('function');
    expect(typeof service.normalizeResidentPhotoSlot).toBe('function');
    expect(typeof service.safeResidentId).toBe('function');
  });

  test('POST /api/residents/:residentId/photo response does not include url property', async () => {
    const notesDir = path.join(tmpDir, 'notes');
    const photosDir = path.join(tmpDir, 'photos');
    fs.mkdirSync(path.join(notesDir, 'residents', 'picasso'), { recursive: true });
    fs.mkdirSync(photosDir, { recursive: true });

    const staged = path.join(tmpDir, 'staged.jpg');
    fs.writeFileSync(staged, 'dummy-jpeg-data');

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.tPaths = {
        terrariumId: 'primary',
        notesDir,
        photosDir,
        baselineJsonFile: path.join(notesDir, 'baseline.json')
      };
      next();
    });

    const router = createResidentsRouter({
      fs,
      path,
      crypto: require('crypto'),
      uploadSinglePhoto: (req, _res, next) => {
        req.file = { path: staged, filename: 'staged.jpg' };
        next();
      },
      rejectUnresolvedTerrariumUpload: () => false,
      explicitTerrariumId: () => 'primary',
      safeResidentId: id => id,
      isLikelyJpeg: () => true,
      requestedResidentPhotoSlot: () => 'profile',
      pathInsideDir: () => true,
      ensureSafeResidentPhotoDir: () => path.join(notesDir, 'residents', 'picasso'),
      clearBaselineResidentPhotoQuality: async () => {},
      residentPhotoRelativePath: (id, slot) => `residents/${id}/${slot}.jpg`,
      residentPhotoFingerprint: () => 'fp-12345',
      resolveUploadTakenDate: async () => new Date(),
      createResidentUploadArtifact: () => null
    });
    app.use(router);

    const res = await request(app).post('/api/residents/picasso/photo').send({});
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.url).toBeUndefined();
    expect(res.body.photo).toBe('residents/picasso/profile.jpg');
    expect(res.body.reference_photo).toBe('residents/picasso/profile.jpg');
    expect(res.body.photo_fingerprint).toBe('fp-12345');
  });
});
