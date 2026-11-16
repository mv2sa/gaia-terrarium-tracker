'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  STATE_FILE_NAME,
  STATE_MALFORMED,
  STATE_UNREADABLE,
  STATE_WRITE_FAILED,
  INPUT_INVALID,
  stateFilePath,
  isExactState,
  readExperimentalFeatures,
  writeExperimentalFeatures,
  createExperimentalFeaturesService
} = require('../lib/services/experimental-features');

describe('experimental-features service', () => {
  let root;
  let notesDir;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'experimental-features-service-'));
    notesDir = path.join(root, 'notes');
    fs.mkdirSync(notesDir, { recursive: true, mode: 0o700 });
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('resolves the protected auth state path and validates the state shape', () => {
    expect(stateFilePath({ notesDir, path })).toBe(path.join(notesDir, 'auth', STATE_FILE_NAME));
    expect(isExactState({ enabled: true })).toBe(true);
    expect(isExactState({ enabled: false })).toBe(true);
    expect(isExactState(null)).toBe(false);
    expect(isExactState([])).toBe(false);
    expect(isExactState({})).toBe(false);
    expect(isExactState({ enabled: 'true' })).toBe(false);
    expect(isExactState({ enabled: true, extra: false })).toBe(false);
    expect(isExactState('state')).toBe(false);
  });

  test('rejects invalid storage configuration without exposing a path', () => {
    expect(() => stateFilePath({ notesDir: '', path })).toThrow(
      expect.objectContaining({ code: STATE_UNREADABLE })
    );
    expect(() => stateFilePath({ notesDir, path: null })).toThrow(
      expect.objectContaining({ code: STATE_UNREADABLE })
    );
    expect(() => stateFilePath({ notesDir, path: { join: null, dirname: path.dirname } })).toThrow(
      expect.objectContaining({ code: STATE_UNREADABLE })
    );
    expect(() => stateFilePath({ notesDir, path: { join: path.join, dirname: null } })).toThrow(
      expect.objectContaining({ code: STATE_UNREADABLE })
    );
    expect(() => readExperimentalFeatures()).toThrow(
      expect.objectContaining({ code: STATE_UNREADABLE })
    );
  });

  test('returns disabled when state is missing, and reads both boolean values', () => {
    expect(readExperimentalFeatures({ fs, path, notesDir })).toEqual({ enabled: false });

    const stateFile = stateFilePath({ fs, path, notesDir });
    fs.mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(stateFile, JSON.stringify({ enabled: true }), 'utf8');
    expect(readExperimentalFeatures({ fs, path, notesDir })).toEqual({ enabled: true });

    fs.writeFileSync(stateFile, JSON.stringify({ enabled: false }), 'utf8');
    expect(readExperimentalFeatures({ fs, path, notesDir })).toEqual({ enabled: false });
  });

  test('fails closed with distinct errors for unreadable and malformed state', () => {
    const unreadableFs = {
      readFileSync: () => { throw new Error('/private/path/state'); }
    };
    expect(() => readExperimentalFeatures({ fs: unreadableFs, path, notesDir })).toThrow(
      expect.objectContaining({ code: STATE_UNREADABLE })
    );

    const stateFile = stateFilePath({ fs, path, notesDir });
    fs.mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 });
    for (const content of ['{not-json', '[]', 'null', '{}', '{"enabled":"true"}', '{"enabled":true,"extra":1}']) {
      fs.writeFileSync(stateFile, content, 'utf8');
      expect(() => readExperimentalFeatures({ fs, path, notesDir })).toThrow(
        expect.objectContaining({ code: STATE_MALFORMED })
      );
    }
  });

  test('writes exact state atomically with a private file and creates auth directory', () => {
    expect(writeExperimentalFeatures({ fs, path, notesDir }, { enabled: true })).toEqual({ enabled: true });

    const stateFile = stateFilePath({ fs, path, notesDir });
    expect(fs.lstatSync(stateFile).isFile()).toBe(true);
    expect(fs.lstatSync(stateFile).mode & 0o777).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(stateFile, 'utf8'))).toEqual({ enabled: true });
    expect(readExperimentalFeatures({ fs, path, notesDir })).toEqual({ enabled: true });

    expect(writeExperimentalFeatures({ fs, path, notesDir }, { enabled: false })).toEqual({ enabled: false });
    expect(readExperimentalFeatures({ fs, path, notesDir })).toEqual({ enabled: false });
  });

  test('validates writes strictly and wraps atomic write failures', () => {
    for (const input of [undefined, null, [], {}, { enabled: 'true' }, { enabled: true, extra: 1 }]) {
      expect(() => writeExperimentalFeatures({ fs, path, notesDir }, input)).toThrow(
        expect.objectContaining({ code: INPUT_INVALID })
      );
    }
    expect(() => writeExperimentalFeatures(undefined, { enabled: true })).toThrow(
      expect.objectContaining({ code: STATE_UNREADABLE })
    );

    const writes = [];
    const result = writeExperimentalFeatures({
      fs,
      path,
      notesDir,
      writeFileAtomic: (file, content, options) => writes.push({ file, content, options })
    }, { enabled: true });
    expect(result).toEqual({ enabled: true });
    expect(writes).toEqual([{
      file: stateFilePath({ fs, path, notesDir }),
      content: '{"enabled":true}\n',
      options: { encoding: 'utf8', mode: 0o600 }
    }]);

    expect(() => writeExperimentalFeatures({
      fs,
      path,
      notesDir,
      writeFileAtomic: () => { throw new Error('/private/path/write'); }
    }, { enabled: true })).toThrow(expect.objectContaining({ code: STATE_WRITE_FAILED }));

    expect(() => writeExperimentalFeatures({
      fs: { mkdirSync: () => { throw new Error('mkdir failed'); } },
      path,
      notesDir
    }, { enabled: true })).toThrow(expect.objectContaining({ code: STATE_WRITE_FAILED }));
  });

  test('factory exposes one shared reader and writer over injected dependencies', () => {
    const service = createExperimentalFeaturesService({ fs, path, notesDir });
    expect(service.readExperimentalFeatures()).toEqual({ enabled: false });
    expect(service.writeExperimentalFeatures({ enabled: true })).toEqual({ enabled: true });
    expect(service.readExperimentalFeatures()).toEqual({ enabled: true });
  });
});
