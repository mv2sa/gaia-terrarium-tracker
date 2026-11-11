'use strict';

const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { privateDirectory, createMinimalCaptureFixture } = require('./helpers/backup-recovery-minimal-fixture');
const { createOperationContext, normalizeRecoveryLimits } = require('../lib/backup-recovery/resources');
const { runPreviewValidation, materializeRestoration } = require('../lib/backup-recovery/materialize');
const { createApplyContextFactory } = require('../scripts/blue-whale-apply-context');
const { readCompletedRestoreJob } = require('../lib/backup-recovery/completed-job');
const { assertExactFiles, readRegularFiles, verifyContinuityAuthority,
  verifyLogicalNoteDocuments } = require('./helpers/blue-whale-c20-fb-fixture');

const tempRoots = [];
const LIMITS = Object.freeze({ maxEntries: 5000, maxFileBytes: 50 * 1024 * 1024,
  maxTotalBytes: 512 * 1024 * 1024, maxPrivateSnapshotBytes: 512 * 1024 * 1024,
  maxScratchBytes: 2 * 1024 * 1024 * 1024, maxDurationMs: 120000 });

jest.setTimeout(60000);

function makeTempRoot() {
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'c20-fb-real-materialize-'));
  fs.chmodSync(root, 0o700);
  tempRoots.push(root);
  return root;
}

function operation(base, name, limits) {
  const scratchParent = privateDirectory(path.join(base, `${name}-scratch`));
  return createOperationContext({ scratchParent, prefix: name, limits });
}

function protectedPaths(base, scratchDir, jobRoot) {
  return { repositories: [path.join(base, 'app-repository'), path.join(base, 'media-repository')],
    scratch: [scratchDir, jobRoot], caches: [path.join(base, 'repository-cache')],
    credentials: [path.join(base, 'repository-password')] };
}

function stagedOrdinaryNotes(appStagingDir) {
  const notes = new Map();
  for (const [relative, bytes] of readRegularFiles(appStagingDir)) {
    if (!relative.startsWith('notes/')) continue;
    const outputPath = relative.slice('notes/'.length);
    if (outputPath !== 'keeper-continuity/events.json' && outputPath !== 'terrariums.json' &&
        !outputPath.endsWith('/enclosure_baseline.json')) notes.set(outputPath, bytes);
  }
  return notes;
}

async function materializeGeneratedPoint(base) {
  const fixture = await createMinimalCaptureFixture(base, LIMITS);
  const sourceContinuity = JSON.parse(fs.readFileSync(path.join(fixture.installation.roots.N,
    'keeper-continuity', 'events.json'), 'utf8'));
  const expectedEvents = sourceContinuity.events;
  const expectedLogicalDocuments = new Map([['terrariums.json', JSON.parse(fs.readFileSync(
    path.join(fixture.installation.roots.N, 'terrariums.json'), 'utf8'))]]);
  expectedLogicalDocuments.set('terra-1/enclosure_baseline.json', JSON.parse(fs.readFileSync(
    path.join(fixture.installation.roots.N, 'terra-1', 'enclosure_baseline.json'), 'utf8')));
  const destinationRoot = privateDirectory(path.join(base, 'restored-output'));
  const restoreStagingDir = path.join(base, 'restore-jobs');
  const limits = normalizeRecoveryLimits(LIMITS);
  const previewOperation = operation(base, 'preview', limits);
  let preview;
  try {
    preview = await runPreviewValidation({ point: fixture.point, extractedAppDir: fixture.appStagingDir,
      extractedMediaDir: fixture.mediaStagingDir, destinationRoot, limits,
      protectedPaths: protectedPaths(base, previewOperation.dir, restoreStagingDir),
      operationContext: previewOperation, appInspection: fixture.appInspection,
      mediaInspection: fixture.mediaInspection, fsImpl: fs, Database,
      check: previewOperation.check });
  } finally { previewOperation.cleanup(); }
  const applyOperation = operation(base, 'apply', limits);
  let result;
  try {
    result = await materializeRestoration({ point: fixture.point, confirmationHash: preview.confirmationHash,
      extractedAppDir: fixture.appStagingDir, extractedMediaDir: fixture.mediaStagingDir,
      destinationRoot, limits, protectedPaths: protectedPaths(base, applyOperation.dir, restoreStagingDir),
      operationContext: applyOperation, restoreStagingDir,
      createApplyContext: createApplyContextFactory({ fsImpl: fs, DatabaseImpl: Database }),
      appInspection: fixture.appInspection, mediaInspection: fixture.mediaInspection, fsImpl: fs, Database,
      check: applyOperation.check });
  } finally { applyOperation.cleanup(); }
  return { fixture, result, expectedEvents, expectedLogicalDocuments,
    expectedNotes: stagedOrdinaryNotes(fixture.appStagingDir) };
}

afterEach(() => tempRoots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true })));

test('real materialization preserves strict ordinary-file closure and independently validates continuity authority', async () => {
  const base = makeTempRoot();
  const { fixture, result, expectedEvents, expectedLogicalDocuments, expectedNotes } = await materializeGeneratedPoint(base);
  expect(result.job.status).toBe('applied');
  expect(readCompletedRestoreJob({ jobPath: result.jobPath, configuredPaths: result.paths, fs, Database }).status).toBe('applied');
  const separateNotesPaths = [...expectedLogicalDocuments.keys(), 'keeper-continuity/events.json'];
  const ordinary = assertExactFiles(result.paths.notesDir, expectedNotes, separateNotesPaths);
  expect(ordinary.files).toBe(expectedNotes.size + separateNotesPaths.length);
  expect(verifyLogicalNoteDocuments(result.paths.notesDir, expectedLogicalDocuments).authorityFieldsMatched).toBe(true);
  await expect(verifyContinuityAuthority(result.paths.notesDir, expectedEvents)).resolves.toMatchObject({
    authorityDocumentValid: true, stableReaderMatched: true, events: expectedEvents.length
  });

  const unexpected = path.join(result.paths.notesDir, 'unexpected-ordinary-file.txt');
  fs.writeFileSync(unexpected, 'generated negative control\n', { mode: 0o600 });
  expect(() => assertExactFiles(result.paths.notesDir, expectedNotes, separateNotesPaths))
    .toThrow(expect.objectContaining({ code: 'C20_FB_RECONSTRUCTION_MISMATCH' }));
  fs.unlinkSync(unexpected);

  const continuityPath = path.join(result.paths.notesDir, 'keeper-continuity', 'events.json');
  const document = JSON.parse(fs.readFileSync(continuityPath, 'utf8'));
  fs.writeFileSync(continuityPath, `${JSON.stringify({ ...document, events: [] })}\n`, { mode: 0o600 });
  await expect(verifyContinuityAuthority(result.paths.notesDir, expectedEvents))
    .rejects.toMatchObject({ code: 'C20_FB_RECONSTRUCTION_MISMATCH' });
  fs.unlinkSync(continuityPath);
  await expect(verifyContinuityAuthority(result.paths.notesDir, expectedEvents))
    .rejects.toMatchObject({ code: 'C20_FB_RECONSTRUCTION_MISMATCH' });
  expect(fixture.point.manifestSha256).toMatch(/^[0-9a-f]{64}$/);
});
