'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  STATE_FILE_NAME, STATE_MALFORMED, STATE_UNREADABLE, STATE_WRITE_FAILED, INPUT_INVALID,
  stateFilePath, readExperimentalFeatures, writeExperimentalFeatures, createExperimentalFeaturesService
} = require('../lib/services/experimental-features');

describe('experimental-features service', () => {
  let root;
  let notesDir;
  let file;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'experimental-features-service-'));
    notesDir = path.join(root, 'notes');
    file = path.join(notesDir, 'auth', STATE_FILE_NAME);
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test('uses protected path and missing state defaults off', () => {
    expect(stateFilePath({ notesDir, path })).toBe(file);
    expect(readExperimentalFeatures({ fs, path, notesDir })).toEqual({
      features: { keeper_ai: false, blue_whale: false }
    });
  });

  test('rejects unavailable path dependencies and normalizes path failures', () => {
    for (const dependencies of [
      undefined, { notesDir, path: null }, { notesDir: ' ', path },
      { notesDir, path: { join: null, dirname: path.dirname } },
      { notesDir, path: { join: path.join, dirname: null } },
      { notesDir, path: { join: () => { throw new Error('private'); }, dirname: path.dirname } }
    ]) {
      expect(() => readExperimentalFeatures(dependencies))
        .toThrow(expect.objectContaining({ code: STATE_UNREADABLE }));
    }
    expect(() => writeExperimentalFeatures(undefined, { feature: 'keeper_ai', enabled: true }))
      .toThrow(expect.objectContaining({ code: STATE_UNREADABLE }));
  });

  test.each([true, false])('reads exact legacy enabled=%s without rewriting bytes', enabled => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const bytes = `{"enabled":${enabled}}\n`;
    fs.writeFileSync(file, bytes);
    expect(readExperimentalFeatures({ fs, path, notesDir })).toEqual({
      features: { keeper_ai: enabled, blue_whale: enabled }
    });
    expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
  });

  test('first write migrates legacy state and updates only requested feature', () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"enabled":true}');
    expect(writeExperimentalFeatures({ fs, path, notesDir }, { feature: 'blue_whale', enabled: false }))
      .toEqual({ features: { keeper_ai: true, blue_whale: false } });
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({
      features: { keeper_ai: true, blue_whale: false }
    });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  test('uses durable atomic writer with exact protected payload and options', () => {
    const atomicWrite = jest.fn();
    const result = writeExperimentalFeatures({ fs, path, notesDir, writeFileAtomic: atomicWrite },
      { feature: 'keeper_ai', enabled: true });
    expect(result).toEqual({ features: { keeper_ai: true, blue_whale: false } });
    expect(atomicWrite).toHaveBeenCalledWith(file,
      '{"features":{"keeper_ai":true,"blue_whale":false}}\n',
      { encoding: 'utf8', mode: 0o600 });
  });

  test('writes successive independent values against current canonical snapshot', () => {
    const service = createExperimentalFeaturesService({ fs, path, notesDir });
    service.writeExperimentalFeatures({ feature: 'keeper_ai', enabled: true });
    service.writeExperimentalFeatures({ feature: 'blue_whale', enabled: true });
    expect(service.readExperimentalFeatures()).toEqual({
      features: { keeper_ai: true, blue_whale: true }
    });
  });

  test('rejects malformed canonical and legacy storage without modifying bytes', () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    for (const value of [
      '{bad', '{}', '{"enabled":true,"extra":0}', '{"enabled":"true"}',
      '{"features":{"keeper_ai":true}}',
      '{"features":{"keeper_ai":true,"blue_whale":false,"future":true}}',
      '{"features":{"keeper_ai":1,"blue_whale":false}}'
    ]) {
      fs.writeFileSync(file, value);
      expect(() => writeExperimentalFeatures({ fs, path, notesDir },
        { feature: 'keeper_ai', enabled: true })).toThrow(expect.objectContaining({ code: STATE_MALFORMED }));
      expect(fs.readFileSync(file, 'utf8')).toBe(value);
    }
  });

  test('unreadable storage fails closed, and invalid inputs are rejected', () => {
    const unreadableFs = {
      readFileSync: () => { const error = new Error('denied'); error.code = 'EACCES'; throw error; }
    };
    expect(() => writeExperimentalFeatures({ fs: unreadableFs, path, notesDir },
      { feature: 'keeper_ai', enabled: true })).toThrow(expect.objectContaining({ code: STATE_UNREADABLE }));
    for (const input of [
      undefined, {}, { enabled: true }, { feature: 'unknown', enabled: true },
      { feature: 'keeper_ai', enabled: true, extra: 1 },
      { feature: 'keeper_ai', enabled: 'true' },
      Object.assign(Object.create({ inherited: true }), { feature: 'keeper_ai', enabled: true })
    ]) {
      expect(() => writeExperimentalFeatures({ fs, path, notesDir }, input))
        .toThrow(expect.objectContaining({ code: INPUT_INVALID }));
    }
    expect(() => writeExperimentalFeatures({
      fs: { readFileSync: fs.readFileSync.bind(fs), mkdirSync: fs.mkdirSync.bind(fs) },
      path, notesDir, writeFileAtomic: () => { throw new Error('disk full'); }
    }, { feature: 'keeper_ai', enabled: true })).toThrow(expect.objectContaining({ code: STATE_WRITE_FAILED }));
  });

  test('factory defaults and write failure do not clobber existing data', () => {
    const service = createExperimentalFeaturesService({ fs, path, notesDir });
    expect(service.readExperimentalFeatures()).toEqual({
      features: { keeper_ai: false, blue_whale: false }
    });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const original = '{"features":{"keeper_ai":true,"blue_whale":false}}';
    fs.writeFileSync(file, original);
    expect(() => writeExperimentalFeatures({
      fs, path, notesDir,
      writeFileAtomic: () => { throw new Error('private write failure'); }
    }, { feature: 'blue_whale', enabled: true }))
      .toThrow(expect.objectContaining({ code: STATE_WRITE_FAILED }));
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
  });
});
