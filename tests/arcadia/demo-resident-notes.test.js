'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { buildDemoFixtures } = require('../../lib/demo-fixtures');
const { demoWorkspacePaths } = require('../../lib/demo-workspace');
const { materializeArcadiaScenario, occupiedAuthorityForScenario } = require('../../lib/arcadia/materialize-workspace');
const { scanObservations } = require('../../lib/resident-note-scan');
const { projectLedger, projectResidentView, projectDateView } = require('../../lib/resident-note-ledger');
const { createResidentNotesService } = require('../../lib/services/resident-notes');
const { createTimelineSources } = require('../../lib/timeline-sources');
const {
  CANONICAL_RESIDENT_NOTE_BEATS,
  buildResidentNotes,
  foldResidentNotesIntoObservations
} = require('../../lib/arcadia/scenario-resident-notes');
const {
  deterministicUuid,
  residentNoteId,
  residentNoteRevisionId
} = require('../../lib/arcadia/scenario-ids');
const { rebaseResident, rebasePeriods, buildBaseline } = require('../../lib/arcadia/scenario-baseline');
const { RESIDENT_PROFILE, ARCHIVED_RESIDENT_PROFILE } = require('../../lib/arcadia/content-baseline');
const { buildObservations } = require('../../lib/arcadia/scenario-observations');
const { buildProvenance } = require('../../lib/arcadia/scenario-provenance');

describe('Arcadia demo resident notes', () => {
  const FIXED_ANCHOR_DATE = '2026-07-17';
  const SEED = 'arcadia-test-seed';
  let tempRoot;
  let paths;
  let scenario;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'arcadia-res-notes-'));
    paths = demoWorkspacePaths(tempRoot);
    scenario = buildDemoFixtures({ anchorDate: FIXED_ANCHOR_DATE, seed: SEED });
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  test('materializes workspace and validates all resident notes via scanObservations and projectLedger', async () => {
    materializeArcadiaScenario(paths, scenario);

    const { rows, skippedLines } = await scanObservations({
      fs,
      observationsDir: paths.observationsDir
    });

    const residentNoteRows = rows.filter(r => r.type === 'resident_note');
    // 4 notes: 3 roots + 1 root with 1 edit = 5 rows total
    expect(residentNoteRows.length).toBe(5);
    expect(skippedLines).toBe(0);

    const ledger = projectLedger(rows, { terrariumId: 'demo-arcadia', skippedLines });
    expect(ledger.quarantinedNoteIds.size).toBe(0);
    expect(ledger.validItemsById.size).toBe(4);
    expect(ledger.skippedLines).toBe(0);

    // Godofredo resident view: 3 notes, 0 unavailable, 0 skipped
    const godofredoView = projectResidentView(rows, { terrariumId: 'demo-arcadia', residentId: 'godofredo' });
    expect(godofredoView.skipped_lines).toBe(0);
    expect(godofredoView.unavailable).toEqual([]);
    expect(godofredoView.items.length).toBe(3);

    // The edited note has 2 revisions, oldest first
    const editedItem = godofredoView.items.find(item => item.revisions && item.revisions.length > 1);
    expect(editedItem).toBeDefined();
    expect(editedItem.revisions).toHaveLength(2);
    expect(editedItem.revisions[0].note).toBe('Active near the feeding ledge; prepared diet refreshed.');
    expect(editedItem.revisions[1].note).toBe('Active near the upper cork branch; prepared diet refreshed and feeding ledge wiped down.');
    expect(editedItem.note).toBe(editedItem.revisions[1].note);
    expect(editedItem.revisions[0].revision_id).toBe(editedItem.note_id);
    expect(editedItem.revision_id).toBe(editedItem.revisions[1].revision_id);

    // Aurora resident view: 1 note, 0 unavailable
    const auroraView = projectResidentView(rows, { terrariumId: 'demo-arcadia', residentId: 'aurora' });
    expect(auroraView.skipped_lines).toBe(0);
    expect(auroraView.unavailable).toEqual([]);
    expect(auroraView.items.length).toBe(1);
    expect(auroraView.items[0].note).toContain('Resting in the mid-level foliage hide');

    // Date view for edited note date
    const dateView = projectDateView(rows, { terrariumId: 'demo-arcadia', date: '2026-07-14' });
    expect(dateView.skipped_lines).toBe(0);
    expect(dateView.unavailable).toEqual([]);
    expect(dateView.items.length).toBe(1);
    expect(dateView.items[0].resident_id).toBe('godofredo');
  });

  test('resident notes service list resolves demo resident notes for active and archived residents', async () => {
    materializeArcadiaScenario(paths, scenario);
    const authority = occupiedAuthorityForScenario(scenario);

    const service = createResidentNotesService({
      fs,
      path,
      crypto,
      now: () => new Date(`${FIXED_ANCHOR_DATE}T12:00:00.000Z`),
      loadAuthority: () => authority,
      resolveScope: () => ({ ...paths, terrariumId: 'demo-arcadia' }),
      authorize: () => ({ kind: 'demo', label: 'Demo keeper' }),
      restoreBlocked: () => false,
      installationTimezone: 'America/Los_Angeles'
    });

    const godofredoList = await service.list({
      query: { terrarium: 'demo-arcadia', resident_id: 'godofredo' }
    });
    expect(godofredoList.unavailable).toEqual([]);
    expect(godofredoList.skipped_lines).toBe(0);
    expect(godofredoList.items).toHaveLength(3);

    const auroraList = await service.list({
      query: { terrarium: 'demo-arcadia', resident_id: 'aurora' }
    });
    expect(auroraList.unavailable).toEqual([]);
    expect(auroraList.skipped_lines).toBe(0);
    expect(auroraList.items).toHaveLength(1);
    expect(auroraList.items[0].note).toContain('Resting in the mid-level foliage hide');

    const dateList = await service.list({
      query: { terrarium: 'demo-arcadia', date: '2026-07-14' }
    });
    expect(dateList.items).toHaveLength(1);
    expect(dateList.items[0].resident_id).toBe('godofredo');
  });

  test('asserts Aurora periods in materialized authority, revises seeded note, creates inside period, rejects outside', async () => {
    materializeArcadiaScenario(paths, scenario);
    const authority = occupiedAuthorityForScenario(scenario);

    // 1. Assert her periods in the materialized authority
    expect(authority.periods).toEqual([
      expect.objectContaining({
        resident_id: 'godofredo',
        start_at: expect.any(String),
        end_at: null,
        primary: true
      }),
      expect.objectContaining({
        resident_id: 'aurora',
        start_at: expect.any(String),
        end_at: expect.any(String),
        arrival_date: '2025-07-17',
        departure_date: '2026-07-14',
        archive_reason: 'rehomed'
      })
    ]);

    const auroraResident = authority.residents.find(r => r.id === 'aurora');
    expect(auroraResident).toMatchObject({
      id: 'aurora',
      active: false,
      archive_reason: 'rehomed',
      arrival_date: '2025-07-17',
      departure_date: '2026-07-14'
    });

    const service = createResidentNotesService({
      fs,
      path,
      crypto,
      now: () => new Date(`${FIXED_ANCHOR_DATE}T12:00:00.000Z`),
      loadAuthority: () => JSON.parse(fs.readFileSync(paths.baselineJsonFile, 'utf8')),
      assertRepairClearLocked: async () => {},
      resolveScope: () => ({ ...paths, terrariumId: 'demo-arcadia', demo: true }),
      authorize: () => ({ kind: 'demo', label: 'Demo keeper' }),
      restoreBlocked: () => false,
      installationTimezone: 'America/Los_Angeles',
      withDemoFence: (_p, work) => work()
    });

    // 2. Fetch the seeded Aurora note (at anchorDate - 4, 2026-07-13)
    const auroraList = await service.list({
      query: { terrarium: 'demo-arcadia', resident_id: 'aurora' }
    });
    expect(auroraList.items).toHaveLength(1);
    const seededNote = auroraList.items[0];
    expect(seededNote.date).toBe('2026-07-13');

    // 3. Successfully revise the seeded Aurora note through real notes service
    const revised = await service.revise({
      query: { terrarium: 'demo-arcadia', resident_id: 'aurora' },
      recordId: seededNote.note_id,
      body: {
        operation_id: crypto.randomUUID(),
        context_epoch: authority.context_epoch,
        revises: seededNote.revision_id,
        note: 'Resting in the mid-level foliage hide; revised keeper observation.'
      }
    });
    expect(revised.replayed).toBe(false);
    expect(revised.item.note).toBe('Resting in the mid-level foliage hide; revised keeper observation.');
    expect(revised.item.revisions).toHaveLength(2);

    // 4. Create a new Aurora note on a date inside her period (2026-07-14, anchorDate - 3)
    const insideDate = '2026-07-14';
    const createdInside = await service.create({
      query: { terrarium: 'demo-arcadia', resident_id: 'aurora' },
      body: {
        operation_id: crypto.randomUUID(),
        context_epoch: JSON.parse(fs.readFileSync(paths.baselineJsonFile, 'utf8')).context_epoch,
        date: insideDate,
        note: 'Active on lower branch before rehoming.'
      }
    });
    expect(createdInside.replayed).toBe(false);
    expect(createdInside.item.date).toBe(insideDate);
    expect(createdInside.item.note).toBe('Active on lower branch before rehoming.');

    // 5. Attempt to create a note on anchorDate (after her period end) -> 409 NOTE_OUTSIDE_RESIDENCY
    await expect(service.create({
      query: { terrarium: 'demo-arcadia', resident_id: 'aurora' },
      body: {
        operation_id: crypto.randomUUID(),
        context_epoch: JSON.parse(fs.readFileSync(paths.baselineJsonFile, 'utf8')).context_epoch,
        date: FIXED_ANCHOR_DATE,
        note: 'Note attempted after residency period end.'
      }
    })).rejects.toMatchObject({
      code: 'NOTE_OUTSIDE_RESIDENCY',
      status: 409
    });
  });

  test('Timeline note source yields resident notes as kind: resident items with names', async () => {
    materializeArcadiaScenario(paths, scenario);
    const authority = occupiedAuthorityForScenario(scenario);

    const map = new Map(authority.residents.map(r => [r.id, { id: r.id, name: r.name, archived: r.active === false }]));
    const lookup = () => id => map.get(id) || { id, name: null, archived: false };

    const sources = createTimelineSources({
      fs,
      path,
      timezone: 'America/Los_Angeles',
      resolveResidents: lookup
    });

    const scope = {
      key: 'demo-scope',
      generation: 1,
      terrariumId: 'demo-arcadia',
      tPaths: {
        terrarium: { id: 'demo-arcadia' },
        photosDir: paths.photosDir,
        observationsDir: paths.observationsDir
      }
    };

    const timelineItems = [];
    for await (const item of sources.note(scope, { start: '2026-07-01', end: FIXED_ANCHOR_DATE })) {
      timelineItems.push(item);
    }

    const residentItems = timelineItems.filter(item => item.kind === 'resident');
    expect(residentItems.length).toBe(4);

    const names = residentItems.map(item => item.resident.name);
    expect(names).toContain('Godofredo');
    expect(names).toContain('Aurora');

    const auroraItem = residentItems.find(item => item.resident.id === 'aurora');
    expect(auroraItem).toBeDefined();
    expect(auroraItem.resident.name).toBe('Aurora');
    expect(auroraItem.resident.archived).toBe(true);
    expect(auroraItem.edited).toBe(false);
    expect(auroraItem.unavailable).toBe(false);

    const editedTimelineItem = residentItems.find(item => item.edited);
    expect(editedTimelineItem).toBeDefined();
    expect(editedTimelineItem.resident.name).toBe('Godofredo');
    expect(editedTimelineItem.resident.archived).toBe(false);
    expect(editedTimelineItem.note).toBe('Active near the upper cork branch; prepared diet refreshed and feeding ledge wiped down.');
  });

  test('scenario-ids deterministicUuid, residentNoteId and residentNoteRevisionId behave deterministically', () => {
    const uuid1 = residentNoteId('test-seed', '2026-07-17', 0);
    const uuid1Repeat = residentNoteId('test-seed', '2026-07-17', 0);
    expect(uuid1).toBe(uuid1Repeat);
    expect(uuid1).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

    const rootRev = residentNoteRevisionId('test-seed', '2026-07-17', 0, 0);
    expect(rootRev).toBe(uuid1);

    const editRev = residentNoteRevisionId('test-seed', '2026-07-17', 0, 1);
    expect(editRev).not.toBe(uuid1);
    expect(editRev).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

    const generalUuid = deterministicUuid('test-seed', 'custom-ns', 'custom-key');
    expect(generalUuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  test('scenario-resident-notes covers edge cases for rollingDays cutoff and empty map folding', () => {
    // When rollingDays is short, beats before the window floor are excluded
    const notesShort = buildResidentNotes(FIXED_ANCHOR_DATE, 'seed', { rollingDays: 4 });
    // Beats at offset 0 and -3 are within 4 days (floor = -3). Beats at -4 and -7 are excluded.
    const dates = [...notesShort.keys()];
    expect(dates.length).toBe(2);

    // Default options branch
    const notesDefault = buildResidentNotes(FIXED_ANCHOR_DATE, 'seed');
    expect(notesDefault.size).toBe(CANONICAL_RESIDENT_NOTE_BEATS.length);

    // foldResidentNotesIntoObservations when date is not yet in map
    const emptyMap = new Map();
    foldResidentNotesIntoObservations(emptyMap, notesDefault);
    expect(emptyMap.size).toBe(notesDefault.size);
  });

  test('rebaseResident defaults to RESIDENT_PROFILE when source profile is omitted', () => {
    const defaultRebased = rebaseResident(FIXED_ANCHOR_DATE);
    expect(defaultRebased.id).toBe(RESIDENT_PROFILE.id);
    expect(defaultRebased.name).toBe(RESIDENT_PROFILE.name);

    const archivedRebased = rebaseResident(FIXED_ANCHOR_DATE, ARCHIVED_RESIDENT_PROFILE);
    expect(archivedRebased.id).toBe('aurora');
    expect(archivedRebased.name).toBe('Aurora');
    expect(archivedRebased.active).toBe(false);

    const baseline = buildBaseline(FIXED_ANCHOR_DATE);
    expect(baseline.residents).toHaveLength(2);
    expect(baseline.primary_resident_id).toBe('godofredo');
    expect(baseline.periods).toHaveLength(2);

    const periods = rebasePeriods(FIXED_ANCHOR_DATE);
    expect(periods).toEqual([
      {
        resident_id: 'godofredo',
        start_date: '2025-07-17',
        end_date: null,
        primary: true
      },
      {
        resident_id: 'aurora',
        start_date: '2025-07-17',
        end_date: '2026-07-15'
      }
    ]);
  });

  test('scenario-ids default revision index', () => {
    const defaultRev = residentNoteRevisionId('test-seed', '2026-07-17', 0);
    expect(defaultRev).toBe(residentNoteId('test-seed', '2026-07-17', 0));
  });

  test('scenario-provenance and observations branches coverage', () => {
    const provOffline = buildProvenance(FIXED_ANCHOR_DATE, { offlineIntegrations: true });
    expect(provOffline.integrations.pi).toBe('explicitly_unavailable_offline_profile');
    expect(provOffline.resident_names).toEqual(['Godofredo', 'Aurora']);

    const obsWithForced = buildObservations(FIXED_ANCHOR_DATE, 'seed', {
      rollingDays: 14,
      highResolutionDays: 14,
      forceShowcaseState: 'camera_frame'
    });
    expect(obsWithForced.observationsByDate.get(FIXED_ANCHOR_DATE)).toBeDefined();

    const obsShort = buildObservations(FIXED_ANCHOR_DATE, 'seed', {
      rollingDays: 5,
      highResolutionDays: 5
    });
    expect(obsShort.historyGap).toBeNull();

    const authWithoutAurora = occupiedAuthorityForScenario({
      meta: { anchorDate: FIXED_ANCHOR_DATE },
      baseline: {
        residents: [{ id: 'godofredo', active: true }],
        primary_resident_id: 'godofredo'
      }
    });
    expect(authWithoutAurora.residents).toHaveLength(1);
    expect(authWithoutAurora.periods).toHaveLength(1);
  });
});
