'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createUploadsService } = require('../lib/services/uploads');
const { createResidentsService } = require('../lib/services/residents');
const { createObservationLogStore } = require('../lib/observation-log-store');
const { trackTempDir, cleanupTempDirs } = require('./temp-dir-cleanup')(fs);

afterAll(cleanupTempDirs);

function fixture() {
  const root = trackTempDir(path.join(os.tmpdir(), 'retained-upload-history-'));
  const scopes = ['arbitrary-a', 'arbitrary-b'].map(terrariumId => {
    const notesDir = path.join(root, terrariumId);
    const photosDir = path.join(notesDir, 'photos');
    const observationsDir = path.join(notesDir, 'observations');
    fs.mkdirSync(photosDir, { recursive: true });
    fs.mkdirSync(observationsDir, { recursive: true });
    return { terrariumId, notesDir, photosDir, observationsDir, baselineJsonFile: path.join(notesDir, 'baseline.json') };
  });
  return { root, scopes };
}

test('raw upload history stays enclosure-scoped across resident replacement and preserves legacy JSONL verbatim', () => {
  const { root, scopes: [a, b] } = fixture();
  const filename = 'uploaded_2026-07-10T12-00-00-000Z.jpg';
  const historical = '{unparseable keeper row\n{"existing":true,"blank":""}\n\n' +
    JSON.stringify({ image: filename, resident_id: 'predecessor', resident_sighted: true,
      observation: { narrative: 'historic inference' } }) + '\n';
  const log = path.join(a.observationsDir, '2026-07-10-observations.jsonl');
  fs.writeFileSync(log, historical);
  const firstBytes = Buffer.from([255, 216, 255, 1]);
  const otherBytes = Buffer.from([255, 216, 255, 2]);
  fs.writeFileSync(path.join(a.photosDir, filename), firstBytes);
  fs.writeFileSync(path.join(b.photosDir, filename), otherBytes);
  const capture = new Date('2026-07-10T12:00:00Z');
  for (const scope of [a, b]) fs.utimesSync(path.join(scope.photosDir, filename), capture, capture);
  fs.writeFileSync(a.baselineJsonFile, JSON.stringify({ residents: [{ id: 'predecessor', active: false }, { id: 'successor', active: true }] }));
  const uploads = createUploadsService({ fs, path });
  const before = uploads.listUploads(a);
  expect(before).toEqual([{ filename, url: `/api/images/uploaded/${filename}?terrarium=arbitrary-a`,
    taken_at: capture.toISOString(), uploaded_at: expect.any(String) }]);
  expect(uploads.listUploads(b)[0].url).toContain('terrarium=arbitrary-b');
  fs.writeFileSync(a.baselineJsonFile, JSON.stringify({ residents: [], primary_resident_id: null }));
  expect(uploads.listUploads(a)).toEqual(before);
  expect(fs.readFileSync(log, 'utf8')).toBe(historical);
  expect(fs.readFileSync(path.join(a.photosDir, filename))).toEqual(firstBytes);
  expect(fs.readFileSync(path.join(b.photosDir, filename))).toEqual(otherBytes);

  // A further raw upload must not overwrite a prior original or create analysis records.
  const staged = path.join(root, 'staged.jpg'); fs.writeFileSync(staged, otherBytes);
  const stored = uploads.moveUploadWithoutOverwrite(staged, a.photosDir, filename);
  expect(stored.filename).toBe('uploaded_2026-07-10T12-00-00-000Z-1.jpg');
  expect(fs.readFileSync(path.join(a.photosDir, filename))).toEqual(firstBytes);
  expect(fs.readFileSync(log, 'utf8')).toBe(historical);
  expect(uploads.analyzeImageWithAgy).toBeUndefined();
});

test('reference media for an archived resident remains readable only inside its original enclosure', () => {
  const { scopes: [a, b] } = fixture();
  const residentDir = path.join(a.notesDir, 'residents', 'predecessor');
  fs.mkdirSync(residentDir, { recursive: true });
  const photo = path.join(residentDir, 'profile.jpg');
  const bytes = Buffer.from([255, 216, 255, 42]); fs.writeFileSync(photo, bytes);
  const baseline = { residents: [{ id: 'predecessor', active: false, photo: 'residents/predecessor/profile.jpg' }, { id: 'successor', active: true }] };
  fs.writeFileSync(a.baselineJsonFile, JSON.stringify(baseline));
  const before = fs.readFileSync(a.baselineJsonFile);
  const uploads = createUploadsService({ fs, path });
  const references = createResidentsService({ fs, path, isLikelyJpeg: uploads.isLikelyJpeg,
    pathInsideDir: (file, dir) => file === dir || file.startsWith(dir + path.sep) });
  expect(references.safeResidentReferencePhotoPath(photo, a.notesDir)).toBe(fs.realpathSync(photo));
  expect(references.safeResidentReferencePhotoPath(photo, b.notesDir)).toBeNull();
  expect(fs.readFileSync(photo)).toEqual(bytes);
  expect(fs.readFileSync(a.baselineJsonFile)).toEqual(before);
});

test('retained manual append preserves historical malformed, blank and unrelated observation bytes', async () => {
  const { scopes: [a, b] } = fixture();
  const filename = '2026-07-10-observations.jsonl';
  const prefix = '{unparseable keeper row\n{"existing":true,"blank":""}\n\n';
  fs.writeFileSync(path.join(a.observationsDir, filename), prefix);
  fs.writeFileSync(path.join(b.observationsDir, filename), 'other enclosure\n');
  await createObservationLogStore({ fs }).appendObservationEntry(a.observationsDir, filename, {
    type: 'caretaker_note', timestamp: '2026-07-10T12:00:00Z', note: 'Manual record'
  });
  const after = fs.readFileSync(path.join(a.observationsDir, filename), 'utf8');
  expect(after.startsWith(prefix)).toBe(true);
  expect(after.slice(prefix.length)).toContain('Manual record');
  expect(fs.readFileSync(path.join(b.observationsDir, filename), 'utf8')).toBe('other enclosure\n');
});
