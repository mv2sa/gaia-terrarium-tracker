'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createResidentUploadArtifact } = require('../lib/upload-analysis');

test('manual resident artifact preserves original bytes and exposes no analysis scheduler', () => {
  expect(Object.keys(require('../lib/upload-analysis'))).toEqual(['createResidentUploadArtifact']);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'raw-artifact-'));
  try {
    const source = path.join(root, 'profile.jpg');
    fs.writeFileSync(source, 'synthetic original bytes');
    const photosDir = path.join(root, 'photos');
    const copy = createResidentUploadArtifact({ fs, path,
      getLocalDateStr: date => date.toISOString().slice(0, 10),
      moveUploadWithoutOverwrite: (file, dir, name) => {
        const target = path.join(dir, name);
        fs.copyFileSync(file, target, fs.constants.COPYFILE_EXCL);
        fs.unlinkSync(file);
        return { path: target, filename: name };
      }
    });
    const result = copy({ tPaths: { photosDir, terrariumId: 'arbitrary-habitat' }, residentPhotoPath: source,
      takenDate: new Date('2026-06-18T12:00:00Z') });
    expect(fs.readFileSync(result.path)).toEqual(fs.readFileSync(source));
    expect(result.image_url).toContain('terrarium=arbitrary-habitat');
    expect(fs.readdirSync(photosDir)).toEqual([result.filename]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

describe('resident artifact failures', () => {
  let root, tPaths, source;
  const bytes = Buffer.from('synthetic original bytes');
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-artifact-'));
    tPaths = { photosDir: path.join(root, 'arbitrary', 'photos'), terrariumId: 'arbitrary' };
    fs.mkdirSync(tPaths.photosDir, { recursive: true });
    source = path.join(root, 'arbitrary', 'original.jpg');
    fs.writeFileSync(source, bytes);
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test('artifact cleanup tolerates unlink and timestamp failures without mutating the source', () => {
    const logger = { error: jest.fn() };
    const filesystem = { ...fs, mkdirSync: jest.fn(fs.mkdirSync), copyFileSync: jest.fn(fs.copyFileSync),
      unlinkSync: jest.fn(() => { throw new Error('cleanup'); }),
      utimesSync: jest.fn(() => { throw new Error('timestamp'); }) };
    const create = createResidentUploadArtifact({ fs: filesystem, path, notesDir: root, getLocalDateStr: () => 'today',
      moveUploadWithoutOverwrite: (file, dir) => {
        const target = path.join(dir, 'copied.jpg');
        fs.linkSync(file, target);
        return { path: target, filename: 'copied.jpg' };
      }, logger });
    const result = create({ tPaths, residentPhotoPath: source });
    expect(result.date).toBe('today');
    expect(filesystem.mkdirSync).not.toHaveBeenCalled();
    expect(filesystem.copyFileSync).toHaveBeenCalledWith(source, expect.stringContaining('/photos/.resident-upload-'));
    expect(filesystem.unlinkSync).toHaveBeenCalledWith(filesystem.copyFileSync.mock.calls[0][1]);
    expect(logger.error).toHaveBeenCalledWith('[resident upload artifact] Failed to set utimes on file:', expect.any(Error));
    expect(fs.readFileSync(result.path)).toEqual(bytes);
    expect(fs.readFileSync(source)).toEqual(bytes);
  });

  test('failed artifact publication removes only its temporary copy and propagates the failure', () => {
    const filesystem = { ...fs, unlinkSync: jest.fn(fs.unlinkSync) };
    const existing = path.join(tPaths.photosDir, 'existing.jpg');
    fs.writeFileSync(existing, 'unrelated');
    const publish = jest.fn(() => { throw new Error('no destination'); });
    const create = createResidentUploadArtifact({ fs: filesystem, path, notesDir: root,
      getLocalDateStr: jest.fn(), moveUploadWithoutOverwrite: publish });
    expect(() => create({ tPaths, residentPhotoPath: source })).toThrow('no destination');
    expect(filesystem.unlinkSync).toHaveBeenCalledTimes(1);
    expect(filesystem.unlinkSync).toHaveBeenCalledWith(publish.mock.calls[0][0]);
    expect(fs.readdirSync(tPaths.photosDir)).toEqual(['existing.jpg']);
    expect(fs.readFileSync(existing, 'utf8')).toBe('unrelated');
    expect(fs.readFileSync(source)).toEqual(bytes);
  });
});
