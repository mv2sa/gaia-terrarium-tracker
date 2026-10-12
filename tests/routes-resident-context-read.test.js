'use strict';
const express = require('express');
const request = require('supertest');
const { createResidentsRouter } = require('../routes/residents');

test('resident photo deletion rejects an invalid resident before touching storage', async () => {
  const fs = { existsSync: jest.fn(() => { throw new Error('unexpected read'); }) };
  const app = express();
  app.use(createResidentsRouter({ fs, uploadSinglePhoto: (_req, _res, next) => next(), safeResidentId: () => '', requestedResidentPhotoSlot: () => 'profile' }));
  expect((await request(app).delete('/api/residents/invalid/photo')).status).toBe(400);
  expect(fs.existsSync).not.toHaveBeenCalled();
  expect((await request(app).post('/api/residents/r/photo/score')).status).toBe(404);
});
