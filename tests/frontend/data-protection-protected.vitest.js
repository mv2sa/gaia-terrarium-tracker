import { describe, expect, it } from 'vitest';
import {
  PROTECTED_EXPORT_EXCLUSIONS,
  formatProtectedExportJobSummary,
  formatProtectedOmissions,
  formatProtectedRestorePreviewSummary,
  mediaSlotLabel,
  protectedExportAcknowledgeLabel,
  protectedExportDisclosureMessage,
  protectedExportDisclosureSections,
  protectedRestoreActionLabel,
  protectedRestoreCheckpointPhaseLabel,
  protectedRestoreMediaActionLabel,
  protectedRestoreProfileActionLabel
} from '../../public/app/features/data-protection.js';

describe('features/data-protection: Evergreen EV-02 protected export/restore copy', () => {
  it('exposes the exact fixed exclusion list', () => {
    expect(PROTECTED_EXPORT_EXCLUSIONS).toEqual([
      'auth', 'account-attribution', 'care-profiles', 'pending-candidates', 'observations', 'external-camera-frames'
    ]);
  });

  it('labels every reference slot', () => {
    expect(mediaSlotLabel('profile')).toBe('Profile');
    expect(mediaSlotLabel('head')).toBe('Head');
    expect(mediaSlotLabel('body')).toBe('Body');
    expect(mediaSlotLabel('side')).toBe('Side');
    expect(mediaSlotLabel('unknown')).toBe('Reference');
  });

  it('provides a disclosure message, structured sections, and an acknowledgement label with every required point', () => {
    expect(protectedExportDisclosureMessage()).toMatch(/Review what this protected export/i);
    const sections = protectedExportDisclosureSections();
    const headings = sections.map(section => section.heading);
    expect(headings).toEqual([
      'What this archive contains',
      'This archive is not encrypted',
      'What stays excluded',
      'Story and highlights are keeper-entered',
      'Your normal backup is unaffected'
    ]);
    expect(sections.find(s => s.heading === 'This archive is not encrypted').body).toMatch(/does not encrypt/i);
    expect(sections.find(s => s.heading === 'What stays excluded').body).toContain('auth');
    expect(protectedExportAcknowledgeLabel()).toMatch(/private.*not be encrypted.*anyone with the file/i);
  });

  it('formats missing/complete omissions', () => {
    expect(formatProtectedOmissions([])).toMatch(/None/);
    expect(formatProtectedOmissions([{ media_id: 'resident-reference:head', reason: 'selected-media-missing' }])).toContain('Head');
  });

  it('formats a protected export job summary, appending the selected-media line only once ready', () => {
    const running = { status: 'running', phase: 'archiving', counts: { files_processed: 1, files_total: 2 }, bytes: { processed: 1, total: 2, archive: 0 } };
    expect(formatProtectedExportJobSummary(running)).not.toContain('Selected media:');
    const ready = { ...running, status: 'ready', omissions: [{ media_id: 'resident-reference:body', reason: 'selected-media-missing' }] };
    expect(formatProtectedExportJobSummary(ready)).toContain('Selected media: Body (selected photo was missing, so it was skipped)');
  });

  it('labels protected restore actions', () => {
    expect(protectedRestoreActionLabel('add_archived_resident')).toMatch(/Add this archived resident/);
    expect(protectedRestoreActionLabel('profile_media_only')).toMatch(/matching archived resident already here/);
    expect(protectedRestoreActionLabel('anything_else')).toBe('No change');
    expect(protectedRestoreProfileActionLabel('write')).toMatch(/Add the legacy profile/);
    expect(protectedRestoreProfileActionLabel('no_change')).toMatch(/already matches/);
    expect(protectedRestoreMediaActionLabel('write')).toBe('Add this photo');
    expect(protectedRestoreMediaActionLabel('no_change')).toMatch(/already present/);
  });

  it('formats a full protected restore preview summary without leaking any hash except the confirmation code', () => {
    const summary = formatProtectedRestorePreviewSummary({
      subject: { terrarium_id: 'gaia', resident_id: 'fern' },
      action: 'add_archived_resident',
      profile_action: 'write',
      media_actions: [{ slot: 'profile', action: 'write' }, { slot: 'head', action: 'no_change' }],
      omissions: [],
      exclusions: PROTECTED_EXPORT_EXCLUSIONS,
      derived_index_verified: true,
      confirmation_hash: 'a'.repeat(64)
    });
    expect(summary).toContain('Terrarium: gaia');
    expect(summary).toContain('Archived resident: fern');
    expect(summary).toContain('Add this archived resident');
    expect(summary).toContain('Add the legacy profile');
    expect(summary).toContain('Profile');
    expect(summary).toContain('Head');
    expect(summary).toContain('the readable chronology matches its source data');
    expect(summary).toContain(`Archive confirmation code: ${'a'.repeat(64)}`);
    expect(summary).toMatch(/terrarium that already exists with an exact ID match/i);
    expect(summary).toMatch(/never touches auth, accounts, or consent/i);
    expect(summary).toMatch(/never changes the current active resident or enclosure targets/i);
    expect(summary).toMatch(/Care profiles stay excluded.*remain historical/i);
    expect(summary).not.toMatch(/plan_hash|preimage/i);
    expect(formatProtectedRestorePreviewSummary(null)).toMatch(/No protected restore preview/);
  });

  it('translates checkpoint phases into stable keeper wording, never a raw phase token', () => {
    expect(protectedRestoreCheckpointPhaseLabel(null)).toMatch(/Starting/);
    expect(protectedRestoreCheckpointPhaseLabel('media:profile:started')).toMatch(/Restoring the profile photo/);
    expect(protectedRestoreCheckpointPhaseLabel('media:head')).toMatch(/Head photo restored/);
    expect(protectedRestoreCheckpointPhaseLabel('profile:started')).toMatch(/Restoring the legacy profile/);
    expect(protectedRestoreCheckpointPhaseLabel('profile')).toMatch(/Legacy profile restored/);
    expect(protectedRestoreCheckpointPhaseLabel('baseline:marker')).toMatch(/Preparing/);
    expect(protectedRestoreCheckpointPhaseLabel('baseline:json')).toMatch(/Restoring the enclosure baseline/);
    expect(protectedRestoreCheckpointPhaseLabel('baseline:markdown')).toMatch(/summary/);
    expect(protectedRestoreCheckpointPhaseLabel('baseline')).toMatch(/restored/);
    expect(protectedRestoreCheckpointPhaseLabel('publication')).toMatch(/Finishing/);
    expect(protectedRestoreCheckpointPhaseLabel('rollback:baseline')).toMatch(/rolled back/);
    expect(protectedRestoreCheckpointPhaseLabel('rollback:baseline:json')).toMatch(/Rolling back the enclosure baseline/);
    expect(protectedRestoreCheckpointPhaseLabel('rollback:profile')).toMatch(/Rolling back the legacy profile/);
    expect(protectedRestoreCheckpointPhaseLabel('rollback:media:side')).toMatch(/Rolling back the side photo/);
    expect(protectedRestoreCheckpointPhaseLabel('something-unrecognized')).toMatch(/Working/);
  });
});
