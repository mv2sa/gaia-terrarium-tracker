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

  test('retired timelapse_buffer leaf is ignored untouched on disk and rejected on write', () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const legacy = '{"enabled":true}\n';
    fs.writeFileSync(file, legacy);
    const leaf = path.join(path.dirname(file), 'experimental-timelapse-buffer.json');
    const service = createExperimentalFeaturesService({ fs, path, notesDir });
    for (const bytes of ['{"enabled":true}\n', '{"enabled":false}\n', '{bad']) {
      fs.writeFileSync(leaf, bytes);
      expect(service.readExperimentalFeatures()).toEqual({ features: { keeper_ai: true, blue_whale: true } });
      expect(() => service.writeExperimentalFeatures({ feature: 'timelapse_buffer', enabled: true }))
        .toThrow(expect.objectContaining({ code: INPUT_INVALID }));
      expect(() => service.writeExperimentalFeatures({ feature: 'timelapse_buffer', enabled: false }))
        .toThrow(expect.objectContaining({ code: INPUT_INVALID }));
      expect(fs.readFileSync(leaf, 'utf8')).toBe(bytes);
    }
    const wrappedFs = { ...fs, readFileSync: (target, ...args) => {
      if (target === leaf) throw Object.assign(new Error('private'), { code: 'EACCES' });
      return fs.readFileSync(target, ...args);
    } };
    const wrappedService = createExperimentalFeaturesService({ fs: wrappedFs, path, notesDir });
    expect(wrappedService.readExperimentalFeatures()).toEqual({ features: { keeper_ai: true, blue_whale: true } });
    expect(wrappedService.writeExperimentalFeatures({ feature: 'blue_whale', enabled: false })).toEqual({
      features: { keeper_ai: true, blue_whale: false }
    });
    expect(fs.readFileSync(leaf, 'utf8')).toBe('{bad');
  });

  test('monitoring has its own protected switch and a malformed decision stays closed', () => {
    const service = createExperimentalFeaturesService({ fs, path, notesDir });
    const save = (feature, enabled) => service.writeExperimentalFeatures({ feature, enabled }).features;
    expect(save('keeper_ai', true).monitoring_incidents).toBeUndefined();
    expect(save('monitoring_incidents', true)).toMatchObject({ keeper_ai: true, monitoring_incidents: true });
    const leaf = path.join(path.dirname(file), 'experimental-monitoring-incidents.json');
    expect(fs.statSync(leaf).mode & 0o777).toBe(0o600);
    expect(save('monitoring_incidents', false)).not.toHaveProperty('monitoring_incidents');
    fs.writeFileSync(leaf, '{');
    expect(save('blue_whale', true).monitoring_incidents).toBeNull();
    expect(() => save('monitoring_incidents', true)).toThrow(expect.objectContaining({ code: STATE_MALFORMED }));
    expect(fs.readFileSync(leaf, 'utf8')).toBe('{');
  });

  test('Smart Plug Sync is never inherited and its separate leaf cannot change other switches', () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"enabled":true}\n');
    const leaf = path.join(path.dirname(file), 'experimental-smart-plug-sync.json');
    const service = createExperimentalFeaturesService({ fs, path, notesDir });
    const write = (feature, enabled) => service.writeExperimentalFeatures({ feature, enabled });
    expect(service.readExperimentalFeatures()).toEqual({ features: { keeper_ai: true, blue_whale: true } });
    expect(write('monitoring_incidents', true).features.smart_plug_sync).toBeUndefined();
    expect(write('smart_plug_sync', true)).toEqual({
      features: { keeper_ai: true, blue_whale: true, monitoring_incidents: true, smart_plug_sync: true }
    });
    expect(fs.readFileSync(file, 'utf8')).toBe('{"enabled":true}\n');
    expect(fs.statSync(leaf).mode & 0o777).toBe(0o600);
    expect(write('smart_plug_sync', false).features.smart_plug_sync).toBeUndefined();
    fs.writeFileSync(leaf, '{"enabled":"yes"}\n');
    expect(write('blue_whale', false).features).toEqual({
      keeper_ai: true, blue_whale: false, monitoring_incidents: true, smart_plug_sync: null
    });
    expect(() => write('smart_plug_sync', true)).toThrow(expect.objectContaining({ code: STATE_MALFORMED }));
    expect(fs.readFileSync(leaf, 'utf8')).toBe('{"enabled":"yes"}\n');
  });

  test.each(['{bad', '{}', '{"enabled":true,"extra":1}', '{"enabled":"true"}', 'null'])
  ('malformed optional leaf %s is isolated and cannot be overwritten', bytes => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const leaf = path.join(path.dirname(file), 'experimental-monitoring-incidents.json');
    fs.writeFileSync(leaf, bytes);
    const service = createExperimentalFeaturesService({ fs, path, notesDir });
    expect(service.readExperimentalFeatures()).toEqual({
      features: { keeper_ai: false, blue_whale: false, monitoring_incidents: null }
    });
    expect(() => service.writeExperimentalFeatures({ feature: 'monitoring_incidents', enabled: true }))
      .toThrow(expect.objectContaining({ code: STATE_MALFORMED }));
    expect(service.writeExperimentalFeatures({ feature: 'keeper_ai', enabled: true })).toEqual({
      features: { keeper_ai: true, blue_whale: false, monitoring_incidents: null }
    });
    expect(fs.readFileSync(leaf, 'utf8')).toBe(bytes);
  });

  test('unreadable optional leaf is isolated and old corrupt state is never overwritten', () => {
    const leaf = path.join(path.dirname(file), 'experimental-monitoring-incidents.json');
    const wrappedFs = { ...fs, readFileSync: (target, ...args) => {
      if (target === leaf) throw Object.assign(new Error('private'), { code: 'EACCES' });
      return fs.readFileSync(target, ...args);
    } };
    const service = createExperimentalFeaturesService({ fs: wrappedFs, path, notesDir });
    expect(service.readExperimentalFeatures().features.monitoring_incidents).toBeNull();
    expect(() => service.writeExperimentalFeatures({ feature: 'monitoring_incidents', enabled: true }))
      .toThrow(expect.objectContaining({ code: STATE_UNREADABLE }));
    expect(service.writeExperimentalFeatures({ feature: 'blue_whale', enabled: true }).features)
      .toEqual({ keeper_ai: false, blue_whale: true, monitoring_incidents: null });
    fs.writeFileSync(file, '{bad');
    expect(() => service.writeExperimentalFeatures({ feature: 'monitoring_incidents', enabled: true }))
      .toThrow(expect.objectContaining({ code: STATE_MALFORMED }));
    expect(fs.readFileSync(file, 'utf8')).toBe('{bad');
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
