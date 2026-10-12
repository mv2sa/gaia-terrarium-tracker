'use strict';

const express = require('express');
const request = require('supertest');
const {
  DEFAULT_IMAGE_VERSION,
  DEFAULT_IMAGE_REVISION,
  DEFAULT_APP_DATA_FORMAT_VERSION,
  normalizeText,
  normalizeDataFormatVersion,
  createVersionService
} = require('../lib/services/version');
const { createVersionRouter } = require('../routes/version');

describe('version service', () => {
  test('normalizes build metadata and data-format versions fail closed', () => {
    expect(normalizeText('  2.1.0  ', 'fallback')).toBe('2.1.0');
    expect(normalizeText('', 'fallback')).toBe('fallback');
    expect(normalizeText(null, 'fallback')).toBe('fallback');
    expect(normalizeDataFormatVersion('2')).toBe(2);
    expect(normalizeDataFormatVersion(0)).toBe(DEFAULT_APP_DATA_FORMAT_VERSION);
    expect(normalizeDataFormatVersion(1.5)).toBe(DEFAULT_APP_DATA_FORMAT_VERSION);
    expect(normalizeDataFormatVersion('invalid')).toBe(DEFAULT_APP_DATA_FORMAT_VERSION);
  });

  test('returns baked metadata and clamps uptime to a non-negative whole second', () => {
    const service = createVersionService({
      env: {
        IMAGE_VERSION: '2.1.0',
        IMAGE_REVISION: 'abc123',
        APP_DATA_FORMAT_VERSION: '3'
      },
      uptime: () => 42.9
    });
    expect(service.versionPayload()).toEqual({
      version: '2.1.0',
      revision: 'abc123',
      appDataFormatVersion: 3,
      uptimeSeconds: 42
    });

    const negative = createVersionService({ uptime: () => -10 }).versionPayload();
    expect(negative.uptimeSeconds).toBe(0);
    expect(createVersionService({ uptime: () => Number.NaN }).versionPayload().uptimeSeconds).toBe(0);
  });

  test('uses explicit non-secret source defaults when build metadata is absent', () => {
    const payload = createVersionService().versionPayload();
    expect(payload).toMatchObject({
      version: DEFAULT_IMAGE_VERSION,
      revision: DEFAULT_IMAGE_REVISION,
      appDataFormatVersion: DEFAULT_APP_DATA_FORMAT_VERSION
    });
    expect(payload.uptimeSeconds).toEqual(expect.any(Number));
  });
});

describe('version router', () => {
  test('returns injected metadata with no-store caching', async () => {
    const app = express();
    app.use(createVersionRouter({
      service: {
        versionPayload: () => ({
          version: '2.1.0',
          revision: 'abc123',
          appDataFormatVersion: 1,
          uptimeSeconds: 9
        })
      }
    }));

    const response = await request(app).get('/api/version');
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store, max-age=0');
    expect(response.body).toEqual({
      version: '2.1.0',
      revision: 'abc123',
      appDataFormatVersion: 1,
      uptimeSeconds: 9
    });
  });

  test('can build its default service for isolated source use', async () => {
    const app = express();
    app.use(createVersionRouter());

    const response = await request(app).get('/api/version');
    expect(response.status).toBe(200);
    expect(response.body.version).toBe(DEFAULT_IMAGE_VERSION);
  });
});
