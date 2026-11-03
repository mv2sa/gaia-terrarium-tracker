'use strict';

const express = require('express');
const request = require('supertest');
const { createDiagnosticRouter } = require('../routes/diagnostic');
const { publicationFailureOutcome } = require('../lib/report-progress');

describe('off-process report compatibility errors', () => {
  test.each([
    ['DATA_REPORT_RANGE_INVALID', 400],
    ['REPORT_GENERATION_BUSY', 503],
    ['REPORT_RESTORE_BLOCKED', 503],
    ['RESIDENT_CONTEXT_UNAVAILABLE', 503],
    ['RESIDENT_CONTEXT_AMBIGUOUS', 503],
    ['UNEXPECTED_PRIVATE_ERROR', 500]
  ])('context and structured GET preserve classified status for %s', async (code, status) => {
    const app = express();
    app.use((req, res, next) => { req.tPaths = { terrarium: { id: 'scope-a' } }; next(); });
    const fail = async () => { throw Object.assign(new Error('private-path-and-token-sentinel'), { code }); };
    app.use(createDiagnosticRouter({ routes: ['context'], service: { contextDump: fail, buildReport: fail } }));
    const context = await request(app).get('/api/context-dump').query({ terrarium: 'scope-a' });
    const structured = await request(app).get('/api/reports').query({ terrarium: 'scope-a' });
    expect(context.status).toBe(status);
    expect(structured.status).toBe(status);
    expect(context.body.code).toBe(status === 500 ? 'REPORT_GENERATION_FAILED' : code);
    expect(structured.body.code).toBe(context.body.code);
    expect(JSON.stringify([context.body, structured.body])).not.toContain('private-path-and-token-sentinel');
  });

  test('an opaque thrown value remains a generic failure', async () => {
    const app = express();
    app.use(createDiagnosticRouter({ routes: ['context-dump'], service: { contextDump: async () => { throw null; } } }));
    const response = await request(app).get('/api/context-dump');
    expect(response.status).toBe(500);
    expect(response.body).toEqual({ code: 'REPORT_GENERATION_FAILED', error: 'Failed to compile Data Report.' });
  });

  test('a failed response after headers cannot send another JSON document', async () => {
    const handlers = new Map();
    const router = { get: (url, handler) => { handlers.set(url, handler); } };
    createDiagnosticRouter({ routes: ['context-dump'], createRouter: () => router,
      service: { contextDump: async () => { throw new Error('stream failed'); } } });
    const res = { headersSent: true, destroy: jest.fn(), status: jest.fn(), json: jest.fn() };
    await handlers.get('/api/context-dump')({}, res);
    expect(res.destroy).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
    expect(res.json).not.toHaveBeenCalled();
  });

  test.each([undefined, null, {}, { code: 'REPORT_SAVE_UNCERTAIN' }, { code: 'UNEXPECTED_PUBLICATION_FAULT' }])(
    'publication without a definite pre-commit failure remains uncertain: %p', error => {
      expect(publicationFailureOutcome(error)).toEqual({ status: 'uncertain' });
    });

  test.each(['REPORT_SAVE_FAILED', 'REPORT_SAVE_TOO_LARGE', 'REPORT_RESTORE_BLOCKED'])(
    'a classified definite publication failure preserves %s', code => {
      expect(publicationFailureOutcome({ code })).toEqual({ status: 'failed', code });
    });
});
