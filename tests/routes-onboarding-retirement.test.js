'use strict';

const express = require('express');
const request = require('supertest');
const { createOnboardingRouter } = require('../routes/onboarding');

function setup(overrides = {}, tPaths) {
  const state = { dismissed: [] };
  const deps = {
    notesDir: '/fixture/notes', currentSetupValidationSnapshot: jest.fn(async () => ({ source: 'real' })),
    demoSetupValidationSnapshot: jest.fn(() => ({ source: 'demo' })),
    checklistFilePath: dir => `${dir}/checklist.json`, loadChecklistState: jest.fn(() => state),
    saveChecklistState: jest.fn(), dismissChecklistItem: (current, id) => ({ ...current, dismissed: [id] }),
    buildOnboardingChecklist: jest.fn((snapshot, current) => ({ source: snapshot.source, items: current.dismissed.length ? [] : [
      { id: 'optional', status: 'optional', complete: false, source: 'capability_intent' },
      { id: 'complete', status: 'optional', complete: true },
      { id: 'review', status: 'needs_review', complete: false },
      { id: 'manual', status: 'optional', source: 'manual_ack' }
    ] })), logger: { error: jest.fn() }, ...overrides
  };
  const app = express(); app.use(express.json());
  app.use((req, res, next) => { req.tPaths = tPaths; next(); });
  app.use(createOnboardingRouter(deps));
  return { client: request(app), deps };
}

test('checklist reads and dismissals require no consent helpers, and ack is retired', async () => {
  const { client, deps } = setup();
  expect((await client.get('/api/onboarding-checklist')).status).toBe(200);
  expect(deps.buildOnboardingChecklist).toHaveBeenCalledWith({ source: 'real' }, { dismissed: [] });
  expect(deps.loadChecklistState).toHaveBeenCalledWith('/fixture/notes/checklist.json');
  const dismissed = await client.post('/api/onboarding-checklist/dismiss').send({ itemId: 'optional' });
  expect(dismissed.status).toBe(200); expect(dismissed.body.items).toEqual([]);
  expect(deps.saveChecklistState).toHaveBeenCalledWith('/fixture/notes/checklist.json', { dismissed: ['optional'] });
  expect((await client.post('/api/onboarding-checklist/ack').send({ itemId: 'safety-language-reviewed' })).status).toBe(404);
});

test('demo scopes use only their workspace snapshot and checklist file', async () => {
  const tPaths = { demo: true, notesDir: '/fixture/demo' };
  const { client, deps } = setup({}, tPaths);
  expect((await client.get('/api/onboarding-checklist')).body.source).toBe('demo');
  expect((await client.post('/api/onboarding-checklist/dismiss').send({ itemId: 'optional' })).status).toBe(200);
  expect(deps.currentSetupValidationSnapshot).not.toHaveBeenCalled();
  expect(deps.demoSetupValidationSnapshot).toHaveBeenCalledWith(tPaths);
  expect(deps.saveChecklistState).toHaveBeenCalledWith('/fixture/demo/checklist.json', { dismissed: ['optional'] });
});

test('rejects invalid dismissals and reports read/write failures rather than fake success', async () => {
  const { client, deps } = setup();
  expect((await client.post('/api/onboarding-checklist/dismiss').send({})).body.code).toBe('CHECKLIST_ITEM_REQUIRED');
  for (const itemId of ['missing', 'complete', 'review', 'manual']) {
    const result = await client.post('/api/onboarding-checklist/dismiss').send({ itemId });
    expect(result.status).toBe(400); expect(result.body.code).toBe('CHECKLIST_ITEM_NOT_DISMISSIBLE');
  }
  expect(deps.saveChecklistState).not.toHaveBeenCalled();
  const failed = setup({ loadChecklistState: () => { throw new Error('disk'); } });
  expect((await failed.client.get('/api/onboarding-checklist')).body.code).toBe('ONBOARDING_CHECKLIST_FAILED');
  expect((await failed.client.post('/api/onboarding-checklist/dismiss').send({ itemId: 'optional' })).body.code).toBe('ONBOARDING_CHECKLIST_DISMISS_FAILED');
  const real = setup({ demoSetupValidationSnapshot: undefined }, { demo: false });
  expect((await real.client.get('/api/onboarding-checklist')).status).toBe(200);
});
