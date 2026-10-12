'use strict';

const fs = require('fs');
const path = require('path');

const CHECKLIST_FILE = 'onboarding-checklist.json';

function checklistFilePath(notesDir) {
  return path.join(notesDir, CHECKLIST_FILE);
}

function loadChecklistState(filePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return {
      acknowledged: Array.isArray(parsed.acknowledged) ? parsed.acknowledged : [],
      dismissed: Array.isArray(parsed.dismissed) ? parsed.dismissed : []
    };
  } catch (err) {
    if (err && err.code === 'ENOENT') return { acknowledged: [], dismissed: [] };
    throw err;
  }
}

function saveChecklistState(filePath, state) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({
    acknowledged: [...new Set(Array.isArray(state.acknowledged) ? state.acknowledged : [])].sort(),
    dismissed: [...new Set(Array.isArray(state.dismissed) ? state.dismissed : [])].sort()
  }, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function checklistItem(id, label, status, action, source = 'setup_validation') {
  return { id, label, status, action, source };
}

function checklistActionForCapability(check = {}) {
  const summary = String(check.summary || '');
  return summary
    .replace(/\bPress Retest to contact the Pi sensor API\.?/gi, 'Open Settings > Setup Validation for live checks.')
    .replace(/\bRetest can still check Pi sensor connectivity\.?/gi, 'Open Settings > Setup Validation for live checks.')
    .replace(/\bRetest runs connectivity checks when needed\.?/gi, 'Open Settings > Setup Validation for live checks.')
    .trim();
}

function setupCheckById(setupSnapshot, id) {
  return (Array.isArray(setupSnapshot?.global_checks) ? setupSnapshot.global_checks : []).find(check => check.id === id) || null;
}

function buildChecklistItems(setupSnapshot = {}) {
  const items = [];
  const storage = setupCheckById(setupSnapshot, 'storage-notes');
  items.push(checklistItem(
    'storage-ready',
    'Confirm storage is writable',
    storage?.status === 'ok' ? 'complete' : 'needs_review',
    storage?.summary || 'Review Notes storage in Setup Validation.'
  ));
  const smtp = setupCheckById(setupSnapshot, 'smtp-email-recovery');
  items.push(checklistItem(
    'recovery-path',
    'Review recovery path',
    smtp?.status === 'ok' ? 'complete' : (smtp?.status === 'warning' || smtp?.status === 'error' ? 'needs_review' : 'optional'),
    smtp?.summary || 'Setup-token recovery remains available until email recovery is configured.'
  ));
  const terrariums = Array.isArray(setupSnapshot.terrariums) ? setupSnapshot.terrariums : [];
  terrariums.forEach(terrarium => {
    (Array.isArray(terrarium.capability_checks) ? terrarium.capability_checks : []).forEach(check => {
      const item = checklistItem(
        `${terrarium.terrarium_id}:${check.capability}`,
        `${terrarium.name || terrarium.terrarium_id}: ${check.label}`,
        check.status === 'ok' ? 'complete' : (check.status === 'warning' || check.status === 'error' ? 'needs_review' : 'optional'),
        checklistActionForCapability(check),
        'capability_intent'
      );
      if (check.check_state) {
        item.check_state = check.check_state;
        item.code = check.code;
        item.review_state = check.check_state === 'unavailable' ? 'unavailable' : item.status;
        item.review_label = check.check_state === 'unavailable' ? 'Check unavailable' :
          item.status === 'complete' ? 'Complete' : item.status === 'optional' ? 'Optional' : 'Needs review';
      }
      items.push(item);
    });
  });
  return items;
}

function applyAcknowledgements(items, state = {}) {
  const acknowledged = new Set(Array.isArray(state.acknowledged) ? state.acknowledged : []);
  return items.map(item => {
    const isAcknowledged = acknowledged.has(item.id);
    return {
      ...item,
      acknowledged: isAcknowledged,
      complete: item.status === 'complete'
    };
  });
}

function checklistSummary(items = []) {
  const total = items.length;
  const complete = items.filter(item => item.complete).length;
  const needsReview = items.filter(item => !item.complete && item.status === 'needs_review').length;
  return {
    total,
    complete,
    needs_review: needsReview,
    status: needsReview > 0 ? 'needs_review' : (complete >= total ? 'complete' : 'in_progress')
  };
}

function buildOnboardingChecklist(setupSnapshot, state = {}) {
  const items = applyAcknowledgements(buildChecklistItems(setupSnapshot), state);
  const dismissed = new Set(Array.isArray(state.dismissed) ? state.dismissed : []);
  // A dismissal is durable only while the item remains optional. If a later live setup snapshot
  // turns it into a needs-review condition, surface it again rather than letting an old dismissal
  // conceal a new operational problem.
  const filteredItems = items.filter(item => !dismissed.has(item.id) || item.status !== 'optional');
  return {
    source: 'onboarding_checklist',
    scope: 'fleet',
    generated_at: new Date().toISOString(),
    summary: checklistSummary(filteredItems),
    items: filteredItems
  };
}

function dismissChecklistItem(state, itemId) {
  return {
    acknowledged: Array.isArray(state?.acknowledged) ? state.acknowledged : [],
    dismissed: [...new Set([...(Array.isArray(state?.dismissed) ? state.dismissed : []), itemId])].filter(Boolean).sort()
  };
}

module.exports = {
  CHECKLIST_FILE,
  checklistFilePath,
  loadChecklistState,
  saveChecklistState,
  checklistItem,
  checklistActionForCapability,
  buildChecklistItems,
  applyAcknowledgements,
  checklistSummary,
  buildOnboardingChecklist,
  dismissChecklistItem
};
