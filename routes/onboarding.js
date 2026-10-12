'use strict';

const express = require('express');

function createOnboardingRouter(deps) {
  const {
    notesDir,
    currentSetupValidationSnapshot,
    demoSetupValidationSnapshot,
    checklistFilePath,
    loadChecklistState,
    saveChecklistState,
    buildOnboardingChecklist,
    dismissChecklistItem,
    logger
  } = deps;
  const router = (deps.createRouter || express.Router)();

  // A demo session's terrarium-scoped setup validation reflects its materialized workspace on
  // disk without ever performing a live Pi/camera/SMTP check (see
  // `lib/demo-fixtures.js`'s `demoSetupValidationSnapshot()`); every other request keeps using
  // the real, live setup snapshot exactly as before.
  function setupSnapshotFor(req) {
    if (req.tPaths && req.tPaths.demo && demoSetupValidationSnapshot) {
      return demoSetupValidationSnapshot(req.tPaths);
    }
    return currentSetupValidationSnapshot();
  }

  router.get('/api/onboarding-checklist', async (req, res) => {
    try {
      const scopedNotesDir = req.tPaths && req.tPaths.demo === true ? req.tPaths.notesDir : notesDir;
      const stateFile = checklistFilePath(scopedNotesDir);
      res.json(buildOnboardingChecklist(await setupSnapshotFor(req), loadChecklistState(stateFile)));
    } catch (err) {
      logger.error('[onboarding-checklist] Failed to build checklist:', err.message);
      res.status(500).json({ error: 'Failed to build onboarding checklist.', code: 'ONBOARDING_CHECKLIST_FAILED' });
    }
  });

  router.post('/api/onboarding-checklist/dismiss', async (req, res) => {
    try {
      const itemId = String((req.body && req.body.itemId) || '').trim();
      if (!itemId) return res.status(400).json({ error: 'Checklist item id is required.', code: 'CHECKLIST_ITEM_REQUIRED' });
      const scopedNotesDir = req.tPaths && req.tPaths.demo === true ? req.tPaths.notesDir : notesDir;
      const stateFile = checklistFilePath(scopedNotesDir);
      const setupSnapshot = await setupSnapshotFor(req);
      const currentChecklist = buildOnboardingChecklist(setupSnapshot, loadChecklistState(stateFile));
      const item = currentChecklist.items.find(candidate => candidate.id === itemId);
      if (!item || item.status !== 'optional' || item.complete || item.source === 'manual_ack') {
        return res.status(400).json({ error: 'Checklist item cannot be dismissed.', code: 'CHECKLIST_ITEM_NOT_DISMISSIBLE' });
      }
      const state = dismissChecklistItem(loadChecklistState(stateFile), itemId);
      saveChecklistState(stateFile, state);
      res.json(buildOnboardingChecklist(setupSnapshot, state));
    } catch (err) {
      logger.error('[onboarding-checklist] Failed to dismiss item:', err.message);
      res.status(500).json({ error: 'Failed to update onboarding checklist.', code: 'ONBOARDING_CHECKLIST_DISMISS_FAILED' });
    }
  });

  return router;
}

module.exports = { createOnboardingRouter };
