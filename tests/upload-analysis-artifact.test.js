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

test('artifact cleanup tolerates unlink and timestamp failures without mutating the source', () => {
  const logger = { error: jest.fn() };
  const filesystem = { existsSync: jest.fn(() => true), mkdirSync: jest.fn(), copyFileSync: jest.fn(),
    unlinkSync: jest.fn(() => { throw new Error('cleanup'); }),
    utimesSync: jest.fn(() => { throw new Error('timestamp'); }) };
  const create = createResidentUploadArtifact({ fs: filesystem, path, getLocalDateStr: () => 'today',
    moveUploadWithoutOverwrite: () => ({ path: '/photos/copied.jpg', filename: 'copied.jpg' }), logger });
  const result = create({ tPaths: { photosDir: '/photos', terrariumId: 'arbitrary' }, residentPhotoPath: '/resident/original.jpg' });
  expect(result.date).toBe('today');
  expect(filesystem.mkdirSync).not.toHaveBeenCalled();
  expect(filesystem.copyFileSync).toHaveBeenCalledWith('/resident/original.jpg', expect.stringContaining('/photos/.resident-upload-'));
  expect(logger.error).toHaveBeenCalledWith('[resident upload artifact] Failed to set utimes on file:', expect.any(Error));
});

test('failed artifact publication removes only its temporary copy and propagates the failure', () => {
  const filesystem = { existsSync: () => true, copyFileSync: jest.fn(), unlinkSync: jest.fn() };
  const create = createResidentUploadArtifact({ fs: filesystem, path, getLocalDateStr: jest.fn(),
    moveUploadWithoutOverwrite: () => { throw new Error('no destination'); } });
  expect(() => create({ tPaths: { photosDir: '/photos' }, residentPhotoPath: '/original.jpg' })).toThrow('no destination');
  expect(filesystem.unlinkSync).toHaveBeenCalledWith(expect.stringContaining('/photos/.resident-upload-'));
});
