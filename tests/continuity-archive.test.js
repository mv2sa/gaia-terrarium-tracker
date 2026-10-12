'use strict';

const { createZipBuffer, listZipEntries, readZipEntryBuffer } = require('../lib/archive-helper');
const { createKeeperContinuityService } = require('../lib/services/keeper-continuity');
const {
  buildKeeperContinuityArchiveForEvents,
  classifyKeeperContinuityArchive,
  previewKeeperContinuityArchive,
  applyKeeperContinuityArchive,
} = require('../lib/continuity-archive');

const EVENT = {
  event_id: '550e8400-e29b-41d4-a716-446655440000',
  timestamp: '2026-08-14T11:59:00.000Z',
  transition: 'owner_demoted',
  actor_label: 'Primary keeper',
  subject_label: 'Second keeper',
};
const EVENT2 = { ...EVENT, event_id: '550e8400-e29b-41d4-a716-446655440001', timestamp: '2026-08-14T12:00:00.000Z' };

function manifest(events = [EVENT], extra = {}) {
  return JSON.stringify({ format: 'terrarium-tracker-backup', version: 2, archive_scope: 'keeper_continuity', generated_at: '2026-08-14T12:00:00.000Z', events, ...extra });
}
async function zip(content, entries = []) {
  return (await createZipBuffer([{ name: 'backup-manifest.json', ...(Buffer.isBuffer(content) ? { buffer: content } : { content }), }, ...entries])).buffer;
}
function service() {
  return createKeeperContinuityService({ notesDir: require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'kc-')) });
}

describe('keeper continuity archive helper', () => {
  test('exports exactly backup-manifest.json with explicit unique IDs and sorted events', async () => {
    const svc = service();
    await svc.applyMerge([EVENT, EVENT2]);
    const archive = await buildKeeperContinuityArchiveForEvents({ continuityService: svc, eventIds: [EVENT2.event_id, EVENT.event_id] });
    const entries = await listZipEntries(archive.buffer);
    expect(entries.map(entry => entry.name)).toEqual(['backup-manifest.json']);
    const wire = JSON.parse((await readZipEntryBuffer(archive.buffer, 'backup-manifest.json')).toString());
    expect(wire.events.map(event => event.event_id)).toEqual([EVENT.event_id, EVENT2.event_id]);
    await expect(buildKeeperContinuityArchiveForEvents({ continuityService: svc, eventIds: [EVENT.event_id, EVENT.event_id] })).rejects.toMatchObject({ code: 'KEEPER_CONTINUITY_EXPORT_IDS_INVALID' });
    await expect(buildKeeperContinuityArchiveForEvents({ continuityService: svc, eventIds: ['550e8400-e29b-41d4-a716-446655440002'] })).rejects.toMatchObject({ code: 'KEEPER_CONTINUITY_EXPORT_EVENT_NOT_FOUND' });
    await expect(buildKeeperContinuityArchiveForEvents({ eventIds: [] })).rejects.toThrow('continuityService');
    await expect(buildKeeperContinuityArchiveForEvents({ continuityService: svc, eventIds: 'all' }))
      .rejects.toMatchObject({ code: 'KEEPER_CONTINUITY_EXPORT_IDS_INVALID' });
    const tied = { ...EVENT2, timestamp: EVENT.timestamp };
    const tiedService = service(); await tiedService.applyMerge([tied, EVENT]);
    const tiedArchive = await buildKeeperContinuityArchiveForEvents({ continuityService: tiedService,
      eventIds: [tied.event_id, EVENT.event_id], generatedAt: '2026-08-14T12:00:00.000Z' });
    const tiedWire = JSON.parse((await readZipEntryBuffer(tiedArchive.buffer, 'backup-manifest.json')).toString());
    expect(tiedWire.events.map(event => event.event_id)).toEqual([EVENT.event_id, tied.event_id]);
  });

  test('distinguishes non-archives, non-continuity archives, and bounded archive failures', async () => {
    await expect(classifyKeeperContinuityArchive(Buffer.from('not a zip'))).resolves.toEqual({ kind: 'not_archive' });
    const other = await createZipBuffer([{ name: 'other.txt', content: 'x' }]);
    await expect(classifyKeeperContinuityArchive(other.buffer)).resolves.toEqual({ kind: 'not_continuity' });
    await expect(classifyKeeperContinuityArchive(await zip(manifest()), { limits: { maxEntries: 0,
      maxEntryBytes: 1, maxTotalBytes: 1 } })).rejects.toBeTruthy();
  });

  test.each([
    ['duplicate JSON keys', '{"format":"terrarium-tracker-backup","format":"x"}'],
    ['invalid UTF-8', Buffer.from([0x7b, 0x22, 0xff, 0x7d])],
    ['unknown field', manifest([EVENT], { extra: true })],
    ['bad date', manifest([{ ...EVENT, timestamp: '2026-02-30T00:00:00.000Z' }])],
    ['bad UUID', manifest([{ ...EVENT, event_id: 'not-a-uuid' }])],
    ['bad label', manifest([{ ...EVENT, actor_label: ' ' }]),],
    ['bad transition', manifest([{ ...EVENT, transition: 'other' }]),],
  ])('rejects %s', async (_name, content) => {
    const result = await classifyKeeperContinuityArchive(await zip(content));
    expect(result).toMatchObject({ kind: 'invalid', code: 'KEEPER_CONTINUITY_MANIFEST_INVALID' });
  });

  test('rejects every extra closure entry including directory and symlink', async () => {
    for (const entry of [
      { name: 'notes.txt', content: 'x' },
      { name: 'extra/', isDirectory: true },
      { name: 'extra-link', symlinkTarget: 'backup-manifest.json' },
    ]) {
      const result = await classifyKeeperContinuityArchive(await zip(manifest(), [entry]));
      expect(['not_continuity', 'invalid']).toContain(result.kind);
    }
  });

  test('preview exposes counts and apply is additive/idempotent/conflict-safe', async () => {
    const svc = service();
    await svc.applyMerge([EVENT]);
    const archive = await zip(manifest([EVENT, EVENT2]));
    const preview = await previewKeeperContinuityArchive(archive, svc);
    expect(preview).toEqual(expect.objectContaining({ eventCount: 2, resultCount: 2 }));
    expect(preview.added).toHaveLength(1); expect(preview.noOps).toHaveLength(1);
    expect(await applyKeeperContinuityArchive(archive, svc)).toEqual({ added: 1, noOps: 1 });
    expect(await applyKeeperContinuityArchive(archive, svc)).toEqual({ added: 0, noOps: 2 });
    const conflict = await zip(manifest([{ ...EVENT, actor_label: 'Changed' }]));
    await expect(applyKeeperContinuityArchive(conflict, svc)).rejects.toMatchObject({ code: 'KEEPER_CONTINUITY_CONFLICT' });
    const invalid = await zip('{}');
    await expect(previewKeeperContinuityArchive(invalid, svc)).rejects.toMatchObject({ code: 'KEEPER_CONTINUITY_ARCHIVE_INVALID' });
    await expect(applyKeeperContinuityArchive(invalid, svc)).rejects.toMatchObject({ code: 'KEEPER_CONTINUITY_ARCHIVE_INVALID' });
    const capService = { previewMerge: async () => ({ added: [], noOps: [], conflicts: [], wouldExceedCap: true }) };
    await expect(applyKeeperContinuityArchive(archive, capService)).rejects.toMatchObject({ code: 'KEEPER_CONTINUITY_CAP_EXCEEDED' });
  });
});
