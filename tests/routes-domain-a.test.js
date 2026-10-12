'use strict';

const express = require('express');
const request = require('supertest');
const { createSetupChecksRouter } = require('../routes/setup-checks');
const { createOnboardingRouter } = require('../routes/onboarding');
const { createConfigRouter } = require('../routes/config');

function mounted(router, { tPaths } = {}) {
  const app = express();
  app.use(express.json());
  if (tPaths) {
    app.use((req, res, next) => {
      req.tPaths = typeof tPaths === 'function' ? tPaths(req) : tPaths;
      next();
    });
  }
  app.use(router);
  return request(app);
}

function logger() {
  return { error: jest.fn() };
}

describe('domain A route factories', () => {
  describe('setup checks router', () => {
    function setupDeps(overrides = {}) {
      return {
        currentSetupValidationSnapshot: jest.fn(async () => ({ source: 'passive_setup_validation' })),
        setupRetestAllowed: jest.fn(() => ({ allowed: true, retryAfterMs: 0 })),
        runSetupRetest: jest.fn(async () => ({ id: 'storage-notes', status: 'ok' })),
        logger: logger(),
        ...overrides
      };
    }

    test('returns setup snapshots and maps snapshot failures', async () => {
      const deps = setupDeps();
      const ok = await mounted(createSetupChecksRouter(deps)).get('/api/setup-checks');
      expect(ok.status).toBe(200);
      expect(ok.body).toEqual({ source: 'passive_setup_validation' });
      expect(deps.currentSetupValidationSnapshot).toHaveBeenCalledTimes(1);

      const failedDeps = setupDeps({
        currentSetupValidationSnapshot: jest.fn(async () => { throw new Error('disk unavailable'); })
      });
      const failed = await mounted(createSetupChecksRouter(failedDeps)).get('/api/setup-checks');
      expect(failed.status).toBe(500);
      expect(failed.body).toEqual({ error: 'Failed to load setup validation.', code: 'SETUP_CHECKS_FAILED' });
      expect(failedDeps.logger.error).toHaveBeenCalledWith(
        '[setup-checks] Failed to build setup validation snapshot:',
        'disk unavailable'
      );
    });

    test('rate limits retests before side effects and falls back to the global bucket', async () => {
      const deps = setupDeps({
        setupRetestAllowed: jest.fn(() => ({ allowed: false, retryAfterMs: 1234 }))
      });
      const response = await mounted(createSetupChecksRouter(deps), { tPaths: {} })
        .post('/api/setup-checks/retest');

      expect(response.status).toBe(429);
      expect(response.body).toEqual({
        error: 'Setup validation retest was requested too recently. Try again shortly.',
        code: 'SETUP_RETEST_RATE_LIMITED',
        retry_after_ms: 1234
      });
      expect(deps.setupRetestAllowed).toHaveBeenCalledWith('', 'global');
      expect(deps.runSetupRetest).not.toHaveBeenCalled();
    });

    test('runs retests with trimmed check ids and request-scoped terrarium paths', async () => {
      const tPaths = { terrariumId: 'primary', terrarium: { id: 'primary' } };
      const deps = setupDeps();
      const response = await mounted(createSetupChecksRouter(deps), { tPaths })
        .post('/api/setup-checks/retest')
        .send({ checkId: ' camera ' });

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ id: 'storage-notes', status: 'ok' });
      expect(deps.setupRetestAllowed).toHaveBeenCalledWith('camera', 'primary');
      expect(deps.runSetupRetest).toHaveBeenCalledWith('camera', tPaths);
    });

    test('preserves setup retest validation and generic error mappings', async () => {
      const validationError = new Error('Unknown setup validation check id.');
      validationError.status = 400;
      validationError.code = 'UNKNOWN_SETUP_CHECK';
      const validationDeps = setupDeps({ runSetupRetest: jest.fn(async () => { throw validationError; }) });
      const badRequest = await mounted(createSetupChecksRouter(validationDeps), { tPaths: { terrariumId: 'primary' } })
        .post('/api/setup-checks/retest')
        .send({ checkId: 'missing' });
      expect(badRequest.status).toBe(400);
      expect(badRequest.body).toEqual({ error: 'Unknown setup validation check id.', code: 'UNKNOWN_SETUP_CHECK' });

      const genericDeps = setupDeps({ runSetupRetest: jest.fn(async () => { throw new Error('secret stack'); }) });
      const failed = await mounted(createSetupChecksRouter(genericDeps), { tPaths: { terrariumId: 'primary' } })
        .post('/api/setup-checks/retest')
        .send({ checkId: 'storage-notes' });
      expect(failed.status).toBe(500);
      expect(failed.body).toEqual({ error: 'Setup validation retest failed.', code: 'SETUP_RETEST_FAILED' });
    });
  });

  describe('onboarding router', () => {
    function onboardingDeps(overrides = {}) {
      return {
        notesDir: '/notes',
        currentSetupValidationSnapshot: jest.fn(async () => ({ setup: true })),
        checklistFilePath: jest.fn(() => '/notes/onboarding-checklist.json'),
        loadChecklistState: jest.fn(() => ({ acknowledged: [] })),
        saveChecklistState: jest.fn(),
        buildOnboardingChecklist: jest.fn(() => ({ items: [] })),
        dismissChecklistItem: jest.fn((state, itemId) => ({ acknowledged: [], dismissed: [itemId] })),
        logger: logger(),
        ...overrides
      };
    }

    test('returns onboarding checklists and maps build failures', async () => {
      const deps = onboardingDeps({ buildOnboardingChecklist: jest.fn(() => ({ summary: { total: 1 }, items: [] })) });
      const ok = await mounted(createOnboardingRouter(deps)).get('/api/onboarding-checklist');
      expect(ok.status).toBe(200);
      expect(ok.body).toEqual({ summary: { total: 1 }, items: [] });
      expect(deps.checklistFilePath).toHaveBeenCalledWith('/notes');
      expect(deps.buildOnboardingChecklist).toHaveBeenCalledWith(
        { setup: true },
        { acknowledged: [] }
      );

      const failedDeps = onboardingDeps({
        currentSetupValidationSnapshot: jest.fn(async () => { throw new Error('setup failed'); })
      });
      const failed = await mounted(createOnboardingRouter(failedDeps)).get('/api/onboarding-checklist');
      expect(failed.status).toBe(500);
      expect(failed.body).toEqual({ error: 'Failed to build onboarding checklist.', code: 'ONBOARDING_CHECKLIST_FAILED' });
      expect(failedDeps.logger.error).toHaveBeenCalledWith('[onboarding-checklist] Failed to build checklist:', 'setup failed');
    });

    test('returns a read-only checklist for a demo-scoped session', async () => {
      const deps = onboardingDeps({
        demoSetupValidationSnapshot: jest.fn(() => ({ demo: true })),
        buildOnboardingChecklist: jest.fn(() => ({ items: [] }))
      });
      const tPaths = { demo: true, notesDir: '/demo/session-key/notes' };
      const response = await mounted(createOnboardingRouter(deps), { tPaths }).get('/api/onboarding-checklist');
      expect(response.status).toBe(200);
      expect(deps.buildOnboardingChecklist).toHaveBeenCalledWith(
        { demo: true },
        { acknowledged: [] }
      );
      // A read-only GET must never write the checklist state.
      expect(deps.saveChecklistState).not.toHaveBeenCalled();
    });

    test('uses the demo setup snapshot only when tPaths is demo-scoped and the dep is provided', async () => {
      const demoSetupValidationSnapshot = jest.fn(() => ({ demo: true }));
      const deps = onboardingDeps({ demoSetupValidationSnapshot, buildOnboardingChecklist: jest.fn(() => ({ items: [] })) });

      const demoScoped = await mounted(createOnboardingRouter(deps), { tPaths: { demo: true, notesDir: '/demo' } })
        .get('/api/onboarding-checklist');
      expect(demoScoped.status).toBe(200);
      expect(demoSetupValidationSnapshot).toHaveBeenCalledWith({ demo: true, notesDir: '/demo' });
      expect(deps.currentSetupValidationSnapshot).not.toHaveBeenCalled();

      const notDemoScoped = await mounted(createOnboardingRouter(deps), { tPaths: { demo: false } })
        .get('/api/onboarding-checklist');
      expect(notDemoScoped.status).toBe(200);
      expect(deps.currentSetupValidationSnapshot).toHaveBeenCalledTimes(1);

      const depsWithoutDemoSnapshot = onboardingDeps({ demoSetupValidationSnapshot: undefined, buildOnboardingChecklist: jest.fn(() => ({ items: [] })) });
      const missingDep = await mounted(createOnboardingRouter(depsWithoutDemoSnapshot), { tPaths: { demo: true } })
        .get('/api/onboarding-checklist');
      expect(missingDep.status).toBe(200);
      expect(depsWithoutDemoSnapshot.currentSetupValidationSnapshot).toHaveBeenCalledTimes(1);
    });


    test('rejects missing and non-dismissible checklist dismissals', async () => {
      const missingId = await mounted(createOnboardingRouter(onboardingDeps()))
        .post('/api/onboarding-checklist/dismiss');
      expect(missingId.status).toBe(400);
      expect(missingId.body.code).toBe('CHECKLIST_ITEM_REQUIRED');

      const itemMissing = onboardingDeps({ buildOnboardingChecklist: jest.fn(() => ({ items: [] })) });
      const notFound = await mounted(createOnboardingRouter(itemMissing))
        .post('/api/onboarding-checklist/dismiss')
        .send({ itemId: 'missing' });
      expect(notFound.status).toBe(400);
      expect(notFound.body.code).toBe('CHECKLIST_ITEM_NOT_DISMISSIBLE');

      const wrongSource = onboardingDeps({
        buildOnboardingChecklist: jest.fn(() => ({ items: [{ id: 'safety-language-reviewed', source: 'manual_ack', status: 'needs_ack' }] }))
      });
      const sourceResponse = await mounted(createOnboardingRouter(wrongSource))
        .post('/api/onboarding-checklist/dismiss')
        .send({ itemId: 'safety-language-reviewed' });
      expect(sourceResponse.status).toBe(400);
      expect(sourceResponse.body.code).toBe('CHECKLIST_ITEM_NOT_DISMISSIBLE');

      const wrongStatus = onboardingDeps({
        buildOnboardingChecklist: jest.fn(() => ({ items: [{ id: 'storage-ready', source: 'setup_validation', status: 'needs_review' }] }))
      });
      const statusResponse = await mounted(createOnboardingRouter(wrongStatus))
        .post('/api/onboarding-checklist/dismiss')
        .send({ itemId: 'storage-ready' });
      expect(statusResponse.status).toBe(400);
      expect(statusResponse.body.code).toBe('CHECKLIST_ITEM_NOT_DISMISSIBLE');

      const wrongComplete = onboardingDeps({
        buildOnboardingChecklist: jest.fn(() => ({ items: [{ id: 'recovery-path', source: 'setup_validation', status: 'optional', complete: true }] }))
      });
      const completeResponse = await mounted(createOnboardingRouter(wrongComplete))
        .post('/api/onboarding-checklist/dismiss')
        .send({ itemId: 'recovery-path' });
      expect(completeResponse.status).toBe(400);
      expect(completeResponse.body.code).toBe('CHECKLIST_ITEM_NOT_DISMISSIBLE');
    });

    test('dismisses optional checklist items successfully', async () => {
      const deps = onboardingDeps({
        buildOnboardingChecklist: jest.fn()
          .mockReturnValueOnce({ items: [{ id: 'recovery-path', source: 'setup_validation', status: 'optional', complete: false }] })
          .mockReturnValueOnce({ items: [] })
      });
      const response = await mounted(createOnboardingRouter(deps))
        .post('/api/onboarding-checklist/dismiss')
        .send({ itemId: 'recovery-path' });

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ items: [] });
      expect(deps.dismissChecklistItem).toHaveBeenCalledWith({ acknowledged: [] }, 'recovery-path');
      expect(deps.saveChecklistState).toHaveBeenCalledWith('/notes/onboarding-checklist.json', { acknowledged: [], dismissed: ['recovery-path'] });
    });

    test('dismisses optional checklist items against the demo-scoped notes dir for a demo session', async () => {
      const deps = onboardingDeps({
        buildOnboardingChecklist: jest.fn()
          .mockReturnValueOnce({ items: [{ id: 'recovery-path', source: 'setup_validation', status: 'optional', complete: false }] })
          .mockReturnValueOnce({ items: [] })
      });
      const tPaths = { demo: true, terrariumId: 'demo-arcadia', notesDir: '/demo/session-key/notes' };
      const response = await mounted(createOnboardingRouter(deps), { tPaths })
        .post('/api/onboarding-checklist/dismiss')
        .send({ itemId: 'recovery-path' });

      expect(response.status).toBe(200);
      expect(deps.checklistFilePath).toHaveBeenCalledWith('/demo/session-key/notes');
    });

    test('maps dismissal failures to the existing 500 response', async () => {
      const deps = onboardingDeps({
        currentSetupValidationSnapshot: jest.fn(async () => { throw new Error('setup unavailable'); })
      });
      const response = await mounted(createOnboardingRouter(deps))
        .post('/api/onboarding-checklist/dismiss')
        .send({ itemId: 'recovery-path' });

      expect(response.status).toBe(500);
      expect(response.body).toEqual({ error: 'Failed to update onboarding checklist.', code: 'ONBOARDING_CHECKLIST_DISMISS_FAILED' });
      expect(deps.logger.error).toHaveBeenCalledWith('[onboarding-checklist] Failed to dismiss item:', 'setup unavailable');
    });
  });

  describe('config router', () => {
    function configDeps(overrides = {}) {
      return {
        loadConfig: jest.fn(() => ({ analysisMode: 'llm', uploadInstructions: 'old' })),
        saveConfig: jest.fn(),
        ...overrides
      };
    }

    test('loads config for the request-scoped terrarium', async () => {
      const deps = configDeps();
      const response = await mounted(createConfigRouter(deps), { tPaths: { terrariumId: 'primary' } })
        .get('/api/config');

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ analysisMode: 'llm', uploadInstructions: 'old' });
      expect(deps.loadConfig).toHaveBeenCalledWith({ terrariumId: 'primary' }, { strict: true });
    });

    test('saves config updates while stripping terrarium scoping fields', async () => {
      const deps = configDeps();
      const response = await mounted(createConfigRouter(deps), { tPaths: { terrariumId: 'primary' } })
        .post('/api/config')
        .send({
          terrarium: 'secondary',
          terrariumId: 'secondary',
          tPaths: { configFile: 'wrong' },
          uploadInstructions: 'new',
          temperatureUnit: 'f'
        });

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ analysisMode: 'llm', uploadInstructions: 'new', temperatureUnit: 'f' });
      expect(deps.saveConfig).toHaveBeenCalledWith({ analysisMode: 'llm', uploadInstructions: 'new', temperatureUnit: 'f' }, { terrariumId: 'primary' });
    });

    test('treats empty config POST bodies as no-op updates', async () => {
      const deps = configDeps();
      const response = await mounted(createConfigRouter(deps), { tPaths: { terrariumId: 'primary' } })
        .post('/api/config');

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ analysisMode: 'llm', uploadInstructions: 'old' });
      expect(deps.saveConfig).toHaveBeenCalledWith({ analysisMode: 'llm', uploadInstructions: 'old' }, { terrariumId: 'primary' });
    });
  });
});
