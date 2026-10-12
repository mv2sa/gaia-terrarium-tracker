'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { CHECKLIST_FILE, checklistFilePath, loadChecklistState, saveChecklistState,
  checklistItem, buildChecklistItems, checklistActionForCapability, applyAcknowledgements,
  checklistSummary, buildOnboardingChecklist, dismissChecklistItem } = require('../lib/onboarding-checklist');

test('checklist persistence preserves old acknowledgement IDs without reinstating retired consent items', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onboarding-'));
  try {
    const file = checklistFilePath(root);
    expect(path.basename(file)).toBe(CHECKLIST_FILE);
    expect(loadChecklistState(file)).toEqual({ acknowledged: [], dismissed: [] });
    saveChecklistState(file, { acknowledged: ['old-consent', 'old-consent'], dismissed: ['b', 'a', 'b'] });
    expect(loadChecklistState(file)).toEqual({ acknowledged: ['old-consent'], dismissed: ['a', 'b'] });
    const before = fs.readFileSync(file, 'utf8');
    expect(buildOnboardingChecklist({}, loadChecklistState(file)).items.map(item => item.id))
      .toEqual(['storage-ready', 'recovery-path']);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    saveChecklistState(file, {});
    expect(loadChecklistState(file)).toEqual({ acknowledged: [], dismissed: [] });
    fs.writeFileSync(file, '{"acknowledged":"bad"}');
    expect(loadChecklistState(file)).toEqual({ acknowledged: [], dismissed: [] });
    fs.writeFileSync(file, '{bad');
    expect(() => loadChecklistState(file)).toThrow();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('only storage, recovery and factual camera/sensor capabilities produce checklist items', () => {
  expect(checklistItem('id', 'Label', 'ok', 'Act')).toEqual({ id: 'id', label: 'Label', status: 'ok', action: 'Act', source: 'setup_validation' });
  expect(checklistActionForCapability()).toBe('');
  for (const summary of ['Press Retest to contact the Pi sensor API.', 'Retest can still check Pi sensor connectivity.',
    'Retest runs connectivity checks when needed.']) {
    expect(checklistActionForCapability({ summary })).toBe('Open Settings > Setup Validation for live checks.');
  }
  expect(buildChecklistItems().map(item => item.id)).toEqual(['storage-ready', 'recovery-path']);
  for (const status of ['ok', 'warning', 'error', 'info']) {
    const items = buildChecklistItems({ global_checks: [
      { id: 'storage-notes', status, summary: 'Storage' }, { id: 'smtp-email-recovery', status, summary: 'Recovery' }
    ], terrariums: [{ terrarium_id: 'arbitrary', name: 'Habitat', capability_checks: [
      { capability: 'camera', label: 'Camera', status, summary: 'Camera facts' }
    ] }, { terrarium_id: 'empty' }] });
    expect(items).toHaveLength(3);
    expect(items[1].status).toBe(status === 'ok' ? 'complete' : status === 'info' ? 'optional' : 'needs_review');
    expect(items[2].source).toBe('capability_intent');
  }
  expect(buildChecklistItems({ terrariums: [{ terrarium_id: 'unnamed', capability_checks: [{ capability: 'sensors' }] }] })[2].label)
    .toBe('unnamed: undefined');
});

test('acknowledgements never hide regressed capability checks; optional dismissals remain reversible', () => {
  expect(applyAcknowledgements([{ id: 'x', status: 'needs_review' }], { acknowledged: ['x'] })[0].complete).toBe(false);
  expect(applyAcknowledgements([{ id: 'x', status: 'complete' }], { acknowledged: ['x'] })[0].complete).toBe(true);
  expect(applyAcknowledgements([{ id: 'x', status: 'needs_review' }])[0]).toMatchObject({ acknowledged: false, complete: false });
  expect(checklistSummary()).toMatchObject({ status: 'complete', total: 0 });
  expect(checklistSummary([{ complete: false, status: 'needs_review' }]).status).toBe('needs_review');
  expect(checklistSummary([{ complete: false, status: 'optional' }]).status).toBe('in_progress');
  expect(checklistSummary([{ complete: true }]).status).toBe('complete');
  const state = dismissChecklistItem({ acknowledged: ['old'] }, 'recovery-path');
  expect(buildOnboardingChecklist({}, state).items).toHaveLength(1);
  expect(buildOnboardingChecklist({ global_checks: [{ id: 'smtp-email-recovery', status: 'warning' }] }, state).items).toHaveLength(2);
  expect(dismissChecklistItem(null, '')).toEqual({ acknowledged: [], dismissed: [] });
});
