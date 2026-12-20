import { captureRecordActor } from '../evidence/record-actor.js';

// The shared baseline can also be refreshed by Trends. A Settings action must
// still belong to the roster that the keeper saw, not just the latest read.
const settingsRosters = new WeakMap();

export function bindSettingsRoster(state, revision) {
  settingsRosters.set(state, revision ? {
    terrarium: state.baselineFormTerrarium, revision, evidenceEpoch: state.evidenceEpoch,
    contextEpoch: state.currentBaseline?.context_epoch
  } : null);
}

export function captureRosterScope(state, resident, archived = false) {
  const { activeTerrarium: terrarium, baselineFormTerrarium: owner, currentBaseline: baseline,
    settingsFormGeneration, evidenceEpoch } = state;
  const rendered = settingsRosters.get(state);
  const contextEpoch = baseline?.context_epoch;
  const primary = baseline?.primary_resident_id;
  const matches = row => row?.id === resident && (row.active === false) === archived;
  const hasResident = () => !resident || (Array.isArray(baseline?.residents)
    ? baseline.residents.some(matches) : matches(baseline?.resident));
  // Standalone roster renderers have no Settings form. Once the editor owns
  // this state, a loading or failed read (null binding) admits no actions.
  const ready = rendered === undefined
    ? owner == null || owner === terrarium
    : rendered && rendered.terrarium === terrarium && owner === terrarium &&
      rendered.evidenceEpoch === evidenceEpoch && rendered.contextEpoch === contextEpoch &&
      (!contextEpoch || rendered.revision === contextEpoch);
  const current = () => Boolean(ready && terrarium && !state.pendingSettingsWrites?.get(terrarium) &&
    state.activeTerrarium === terrarium && state.baselineFormTerrarium === owner &&
    state.evidenceEpoch === evidenceEpoch && state.settingsFormGeneration === settingsFormGeneration &&
    state.currentBaseline === baseline && baseline?.context_epoch === contextEpoch && baseline?.primary_resident_id === primary &&
    settingsRosters.get(state) === rendered && hasResident());
  return { terrarium, resident, revision: rendered?.revision ?? contextEpoch, current };
}

// Capture before lazy imports or discard prompts, including the exact button
// instance: a re-render may re-use both the resident ID and the revision.
export function captureHistoryAction(state, trigger, key) {
  const { activeTerrarium: terrarium, evidenceEpoch } = state;
  const sameActor = captureRecordActor({ state });
  const resident = trigger.dataset[key];
  const archived = trigger.dataset.archived === 'true';
  const roster = trigger.closest('#resident-roster, #resident-roster-archived');
  const card = trigger.closest('[data-resident-id]');
  // Timeline note links carry their own revision, independent of Settings.
  const scope = roster ? captureRosterScope(state, resident, archived) : null;
  const timelineRevision = roster ? undefined : trigger.dataset.rosterRevision;
  const rosterCurrent = () => Boolean(sameActor() && resident && trigger.isConnected && trigger.dataset[key] === resident &&
    (trigger.dataset.archived === 'true') === archived && (!card || card.dataset.residentId === resident) &&
    (roster ? roster.contains(trigger) && (roster.id === 'resident-roster-archived') === archived && scope.current()
      : terrarium && state.activeTerrarium === terrarium && state.evidenceEpoch === evidenceEpoch &&
        trigger.dataset.rosterRevision === timelineRevision));
  return { terrarium, resident, archived, trigger, name: trigger.dataset.residentName || 'Resident',
    rosterRevision: scope?.revision ?? timelineRevision, timelineRevision, rosterCurrent };
}

// A replaced roster in the same enclosure does not change the evidence epoch. Keep draft
// fields and Close available, but do not accept a different history or send the old draft.
export function assertHistoryRoster(scope, history) {
  if (scope.rosterCurrent?.() === false ||
      (history !== undefined && scope.rosterRevision && history?.context_epoch !== scope.rosterRevision)) {
    throw Object.assign(new Error('The residents or enclosure settings changed. Copy any edits, then close, refresh Settings and reopen this resident’s history.'),
      { code: 'RESIDENT_ROSTER_CHANGED' });
  }
}
