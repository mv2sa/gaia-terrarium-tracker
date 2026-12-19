'use strict';

const express = require('express');
const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const path = require('path');
const request = require('supertest');
const { createRegistryService } = require('../lib/services/registry');
const { createBaselineService } = require('../lib/services/baseline');
const { createObservationsService } = require('../lib/services/observations');
const { createTerrariumsRouter } = require('../routes/terrariums');
const {
  cameraOwnersFromRegistry,
  cameraFrameOwnershipValidation
} = require('../lib/camera-filename');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'services-registry-obs-'));

function resetRoot() {
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
}

function quietLogger() {
  return { log: jest.fn(), error: jest.fn() };
}

function pathInsideDir(candidatePath, dir) {
  const resolved = path.resolve(candidatePath);
  const resolvedDir = path.resolve(dir);
  return resolved === resolvedDir || resolved.startsWith(resolvedDir + path.sep);
}

function writeJsonl(filePath, rows, suffix = '\n') {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, rows.map(row => typeof row === 'string' ? row : JSON.stringify(row)).join('\n') + suffix, 'utf8');
}

function observationDeps(overrides = {}) {
  const notesDir = path.join(root, 'notes');
  const timelapseDir = path.join(root, 'timelapse');
  const tPaths = {
    terrariumId: 'primary',
    terrarium: { id: 'primary', has_camera: true, camera_prefix: 'camera-a' },
    notesDir: path.join(notesDir, 'primary'),
    analyzerStateDir: path.join(notesDir, 'cache', 'vision'),
    photosDir: path.join(notesDir, 'primary', 'photos'),
    observationsDir: path.join(notesDir, 'primary', 'observations'),
    baselineJsonFile: path.join(notesDir, 'primary', 'enclosure_baseline.json')
  };
  fs.mkdirSync(tPaths.photosDir, { recursive: true });
  fs.mkdirSync(tPaths.observationsDir, { recursive: true });
  fs.mkdirSync(timelapseDir, { recursive: true });
  const logger = quietLogger();
  return {
    deps: {
      fs,
      path,
      notesDir,
      timelapseDir,
      getLocalDateStr: jest.fn(() => '2026-06-19'),
      normalizeTimelapseImagePath: image => image,
      cameraFramesForDate: jest.fn(() => []),
      pendingCameraFrameObservation: frame => ({ image: frame.path, pending_analysis: true }),
      normalizeBaselineResidents: data => ({ ...data, residents: Array.isArray(data.residents) ? data.residents : [] }),
      removeLegacyFeedbackTypes: entry => { entry.feedback = (entry.feedback || []).filter(f => f.type !== 'false_positive'); },
      removeResidentFeedbackTypes: entry => { entry.feedback = entry.feedback || []; },
      upsertResidentSighting: (entry, residentId, patch) => { entry.resident_sightings = [{ resident_id: residentId, ...patch }]; },
      clearPrimaryResidentSighting: (entry, residentId, evidence) => { entry.resident_sightings = residentId ? [{ resident_id: residentId, sighted: false, evidence }] : []; },
      residentConfirmed: entry => entry.resident_confirmed === true,
      mergeReviewedResidentSightings: jest.fn(),
      pathInsideDir,
      loadConfig: jest.fn(() => ({ analysisMode: 'cv' })),
      analyzeImageWithAgy: jest.fn(),
      runCvAnalyzer: jest.fn(async imagePath => ({ image: imagePath, observation: { summary: 'cv' } })),
      normalizeAnalysisResultForImage: (result, imagePath) => ({ ...result, image: result.image || imagePath }),
      reanalyzeStoredObservationWithLlm: jest.fn(async () => ({
        observation: { timestamp: '12:00', datetime: '2026-06-19T12:00:00.000Z', narrative: 'fresh', positives: [], observations: [], concerns: [], summary: 'fresh summary' },
        resident_sighted: true, resident_notes: '', resident_sightings: [], wetness: {}, insect_activity: {}, generation_source: 'llm', llm_status: 'ok', oracle_fuel_policy: 'manual_vision'
      })),
      visionTaskAvailability: jest.fn(() => ({ available: true, role: 'vision', reason: 'ok', retryable: false })),
      runDailyReport: jest.fn(async () => ({})),
      aiToolMissingResponse: () => ({ status: 503, body: { error: 'missing' } }),
      hourlyTrendsForEntries: jest.fn(entries => entries.map(entry => entry.image || entry.date)),
      loadRegistry: jest.fn(() => ({
        terrariums: [{ id: 'primary', has_camera: true, camera_prefix: 'camera-a' }]
      })),
      cameraOwnersFromRegistry,
      cameraFrameOwnershipValidation,
      writeFileAtomic: jest.fn((file, content) => fs.writeFileSync(file, content, 'utf8')),
      logger,
      ...overrides
    },
    tPaths,
    notesDir,
    timelapseDir,
    logger
  };
}

function registryDeps(overrides = {}) {
  const notesDir = path.join(root, 'notes');
  const publicDir = path.join(root, 'public');
  fs.mkdirSync(notesDir, { recursive: true });
  return {
    fs,
    path,
    notesDir,
    publicDir,
    registryFile: path.join(notesDir, 'terrariums.json'),
    terrariumIdPattern: /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/,
    reservedTerrariumIds: new Set(['ambient']),
    referenceRole: 'reference',
    referenceZoneId: 'ambient',
    referenceZoneName: 'Room Reference',
    localAuthApiPaths: new Set(['/api/auth/status']),
    terrariumScopeExemptApiPaths: ['/api/sensors/map'],
    writeFileAtomic: jest.fn((file, content) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content, 'utf8'); }),
    logger: quietLogger(),
    ...overrides
  };
}

beforeEach(resetRoot);
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe('observations service JSONL integrity helpers', () => {
  test('historical readers preserve raw records and malformed source bytes', () => {
    const { deps, tPaths } = observationDeps();
    const service = createObservationsService(deps);
    const older = path.join(tPaths.observationsDir, '2026-06-18-observations.jsonl');
    const newer = path.join(tPaths.observationsDir, '2026-06-19-observations.jsonl');
    writeJsonl(older, [{ image: '/old/path/match.jpg' }]);
    writeJsonl(newer, ['{bad', { observation: { summary: 'no image' } }]);

    writeJsonl(path.join(tPaths.observationsDir, '2026-06-17-observations.jsonl'), [{ observation: { summary: 'no image' } }]);
    expect(service.observationJsonlPath(tPaths.observationsDir)).toBeNull();
    writeJsonl(path.join(tPaths.observationsDir, '2026-06-16-observations.jsonl'), ['{bad', { image: 'good.jpg' }]);
    expect(service.readObservationEntries(path.join(tPaths.observationsDir, '2026-06-16-observations.jsonl'))).toEqual([{ image: 'good.jpg' }]);
    expect(fs.readFileSync(newer, 'utf8')).toContain('{bad');

    expect(service.readObservationsRange(tPaths.observationsDir, '2026-06-18', '2026-06-19').map(row => row.date)).toEqual(expect.arrayContaining(['2026-06-18', '2026-06-19']));
    const rangeLoggerFs = { ...fs, readFileSync: jest.fn(file => { if (String(file).includes('2026-06-18')) throw new Error('range read failed'); return fs.readFileSync(file, 'utf8'); }) };
    const rangeService = createObservationsService({ ...deps, fs: rangeLoggerFs });
    expect(rangeService.readObservationsRange(tPaths.observationsDir, '2026-06-18', '2026-06-18')).toEqual([]);
    expect(rangeService.readObservationsRange('', '2026-06-18', '2026-06-18')).toEqual([]);
    const readdirFailService = createObservationsService({ ...deps, fs: { ...fs, existsSync: jest.fn(() => true), readdirSync: jest.fn(() => { throw new Error('readdir failed'); }) } });
    expect(readdirFailService.readObservationsRange(tPaths.observationsDir, '2026-06-18', '2026-06-18')).toEqual([]);
  });

  test('readObservationRecordsForDates parses jsonl records with provenance dates and handles edge bounds', () => {
    const { deps } = observationDeps();
    const service = createObservationsService(deps);
    const obsDir = path.join(root, 'obs-records-test');
    fs.mkdirSync(obsDir, { recursive: true });
    fs.writeFileSync(path.join(obsDir, '2026-06-18-observations.jsonl'), [
      JSON.stringify({ image: '/timelapse/a.jpg', color: { green_pct: 30 } }),
      '',
      '{bad json}',
      JSON.stringify({ image: '/timelapse/b.jpg', color: { green_pct: 40 } })
    ].join('\n'), 'utf8');
    fs.writeFileSync(path.join(obsDir, 'ignored-file.txt'), 'not-jsonl', 'utf8');

    const records = service.readObservationRecordsForDates(obsDir, ['2026-06-18', '2026-06-19']);
    expect(records).toHaveLength(2);
    expect(records[0]).toEqual({
      entry: { image: '/timelapse/a.jpg', color: { green_pct: 30 } },
      source_civil_date: '2026-06-18'
    });

    expect(service.readObservationRecordsForDates(null, ['2026-06-18'])).toEqual([]);
    expect(service.readObservationRecordsForDates(obsDir, null)).toEqual([]);
    expect(service.readObservationRecordsForDates(obsDir)).toEqual([]);
    expect(service.readObservationRecordsForDates('/nonexistent/obs/dir', ['2026-06-18'])).toEqual([]);

    expect(service.readObservationsRange(obsDir, '2026-06-01', '2026-06-30')).toHaveLength(2);
  });
});

describe('registry service extraction helpers', () => {
  test('explicit restore snapshot reads exact bytes without replaying a typed journal', () => {
    const deps = registryDeps();
    const service = createRegistryService(deps);
    expect(service.readRestoreRegistrySnapshot()).toEqual({ registry: { default_terrarium: null, terrariums: [] }, sha256: null });
    const bytes = Buffer.from('{ "terrariums": [{"id":"a","has_camera":false}] }\n');
    fs.writeFileSync(deps.registryFile, bytes);
    const journal = `${deps.registryFile}.publication-journal`;
    const journalBytes = '{"version":2}';
    fs.writeFileSync(journal, journalBytes);
    expect(service.readRestoreRegistrySnapshot()).toEqual({
      registry: JSON.parse(bytes), sha256: crypto.createHash('sha256').update(bytes).digest('hex')
    });
    expect(() => service.loadRegistry({ strict: true })).toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING' }));
    expect(fs.readFileSync(journal, 'utf8')).toBe(journalBytes);
    expect(fs.readFileSync(deps.registryFile)).toEqual(bytes);
    fs.writeFileSync(deps.registryFile, '{"terrariums":[],"number":9007199254740993}');
    expect(() => service.readRestoreRegistrySnapshot()).toThrow(expect.objectContaining({ code: 'REGISTRY_NUMBER_NOT_REPRESENTABLE' }));
    fs.unlinkSync(deps.registryFile);
    fs.symlinkSync(path.join(root, 'missing'), deps.registryFile);
    expect(() => service.readRestoreRegistrySnapshot()).toThrow();
  });

  test('restore fence blocks ordinary writes and recovery until settlement, including after an await', async () => {
    const deps = registryDeps();
    const initial = '{"terrariums":[{"id":"a"}]}';
    fs.writeFileSync(deps.registryFile, initial);
    const service = createRegistryService(deps);
    let active = false;
    service.setRestoreRegistryMutationFence(() => { if (active) throw new Error('typed restore active'); });
    let enter, release;
    const entered = new Promise(resolve => { enter = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const pending = service.mutateRegistryDurably(async registry => { enter(); await gate; return registry; });
    await entered;
    active = true;
    release();
    await expect(pending).rejects.toThrow('typed restore active');
    expect(() => service.mutateRegistryDurablySync(registry => registry)).toThrow('typed restore active');
    await expect(service.mutateRegistryDurably(async registry => registry)).rejects.toThrow('typed restore active');
    expect(() => service.saveRegistry({ terrariums: [] }, { expectedBytes: initial })).toThrow('typed restore active');
    expect(() => service.recoverPendingPublication()).toThrow('typed restore active');
    expect(() => service.recoverPendingPublicationAtStartup()).toThrow('typed restore active');
    expect(() => service.writeTerrariumManifest({ id: 'a' })).toThrow('typed restore active');
    expect(fs.readFileSync(deps.registryFile, 'utf8')).toBe(initial);
    active = false;
    service.mutateRegistryDurablySync(registry => ({ ...registry, terrariums: [...registry.terrariums, { id: 'b' }] }));
    expect(service.loadRegistry({ strict: true }).terrariums).toHaveLength(2);
  });

  test('restore mutation hashes exact preimage and target and commits through typed publication', async () => {
    const deps = registryDeps();
    const initial = '{ "terrariums": [] }\n';
    fs.writeFileSync(deps.registryFile, initial);
    const service = createRegistryService(deps);
    const hash = value => crypto.createHash('sha256').update(value).digest('hex');
    const target = { terrariums: [{ id: 'habitat-42' }] };
    const sealReceipt = jest.fn();
    const buildParticipant = jest.fn(hashes => ({
      jobId: '12345678-1234-4123-8123-123456789abc', archiveSha256: 'a'.repeat(64),
      mode: 'additive', lockToken: 'b'.repeat(48), planSha256: 'c'.repeat(64),
      repairSha256: 'd'.repeat(64), ...hashes
    }));
    const options = { buildParticipant, verifyAuthority: () => true, assertBeforeCommit: () => {}, sealReceipt };
    expect(service.readPendingRestorePublication()).toBeNull();
    await expect(service.mutateRestoreRegistryDurably(async () => target, options)).resolves.toEqual(target);
    expect(buildParticipant).toHaveBeenCalledWith({ preimageSha256: hash(initial), targetSha256: hash(JSON.stringify(target, null, 2)) });
    expect(fs.readFileSync(deps.registryFile, 'utf8')).toBe(JSON.stringify(target, null, 2));
    expect(sealReceipt).toHaveBeenCalledTimes(1);
    expect(service.readPendingRestorePublication()).toBeNull();
  });

  test.each(['generic', 'restore'])('%s awaited mutation is fenced before publishing', async kind => {
    const deps = registryDeps();
    const initial = '{"terrariums":[]}';
    fs.writeFileSync(deps.registryFile, initial);
    const service = createRegistryService(deps);
    let release;
    let entered;
    const waiting = new Promise(resolve => { entered = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    let authorized = true;
    const assertBeforeCommit = () => { if (!authorized) throw new Error('lease lost'); };
    const mutator = async () => { entered(); await gate; return { terrariums: [{ id: 'new' }] }; };
    const buildParticipant = jest.fn();
    const operation = kind === 'generic'
      ? service.mutateRegistryDurably(mutator, { assertBeforeCommit })
      : service.mutateRestoreRegistryDurably(mutator, { buildParticipant, verifyAuthority: () => true, assertBeforeCommit, sealReceipt: () => {} });
    await waiting;
    authorized = false;
    release();
    await expect(operation).rejects.toThrow('lease lost');
    expect(buildParticipant).not.toHaveBeenCalled();
    expect(fs.readFileSync(deps.registryFile, 'utf8')).toBe(initial);
    expect(fs.existsSync(`${deps.registryFile}.publication-journal`)).toBe(false);
  });

  test('restore mutation refuses manifest destinations and asynchronous guards', async () => {
    const deps = registryDeps();
    const initial = '{"terrariums":[]}';
    fs.writeFileSync(deps.registryFile, initial);
    const service = createRegistryService(deps);
    const options = { buildParticipant: jest.fn(), verifyAuthority: () => true, assertBeforeCommit: () => {}, sealReceipt: () => {} };
    await expect(service.mutateRestoreRegistryDurably(async registry => ({ registry, publish: () => {} }), options)).rejects.toThrow('cannot publish manifests');
    await expect(service.mutateRestoreRegistryDurably(async registry => registry, { ...options, assertBeforeCommit: async () => {} })).rejects.toThrow('synchronous');
    expect(options.buildParticipant).not.toHaveBeenCalled();
    expect(fs.readFileSync(deps.registryFile, 'utf8')).toBe(initial);
  });

  test('pending typed publication cannot be overwritten or generically replayed and resumes explicitly', async () => {
    const deps = registryDeps();
    const initial = '{"terrariums":[]}';
    const target = JSON.stringify({ terrariums: [{ id: 'new' }] }, null, 2);
    const hash = value => crypto.createHash('sha256').update(value).digest('hex');
    const participant = {
      jobId: '12345678-1234-4123-8123-123456789abc', archiveSha256: 'a'.repeat(64),
      mode: 'additive', lockToken: 'b'.repeat(48), planSha256: 'c'.repeat(64),
      repairSha256: 'd'.repeat(64), preimageSha256: hash(initial), targetSha256: hash(target)
    };
    fs.writeFileSync(deps.registryFile, initial);
    const journal = `${deps.registryFile}.publication-journal`;
    const journalBytes = JSON.stringify({ version: 2, registry: Buffer.from(target).toString('base64'), restoreParticipant: participant });
    fs.writeFileSync(journal, journalBytes);
    const service = createRegistryService(deps);
    expect(service.readPendingRestorePublication()).toEqual(participant);
    expect(service.readRestoreRegistrySnapshot()).toEqual({ registry: JSON.parse(initial), sha256: hash(initial) });
    expect(() => service.loadRegistry({ strict: true })).toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING' }));
    expect(fs.readFileSync(journal, 'utf8')).toBe(journalBytes);
    expect(() => service.recoverPendingPublication()).toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING' }));
    expect(() => service.saveRegistry({ terrariums: 'invalid' })).toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING' }));
    expect(() => service.mutateRegistryDurablySync(registry => registry)).toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING' }));
    await expect(service.mutateRegistryDurably(async registry => registry)).rejects.toMatchObject({ code: 'REGISTRY_PUBLICATION_PENDING' });
    expect(fs.readFileSync(journal, 'utf8')).toBe(journalBytes);
    const sealReceipt = jest.fn();
    await service.resumeRestoreRegistryPublication(participant, { verifyAuthority: () => true, assertBeforeCommit: () => {}, sealReceipt, allowRegistryWrite: true });
    expect(fs.readFileSync(deps.registryFile, 'utf8')).toBe(target);
    expect(sealReceipt).toHaveBeenCalledWith(participant);
    expect(service.readPendingRestorePublication()).toBeNull();
  });

  test.each(['preimage', 'target'])('typed %s WAL reclaims only a proven dead owner after exact authorization', async phase => {
    const deps = registryDeps();
    const initial = '{"terrariums":[]}';
    const target = JSON.stringify({ terrariums: [{ id: 'new' }] }, null, 2);
    const hash = value => crypto.createHash('sha256').update(value).digest('hex');
    const participant = {
      jobId: '12345678-1234-4123-8123-123456789abc', archiveSha256: 'a'.repeat(64),
      mode: 'additive', lockToken: 'b'.repeat(48), planSha256: 'c'.repeat(64),
      repairSha256: 'd'.repeat(64), preimageSha256: hash(initial), targetSha256: hash(target)
    };
    fs.writeFileSync(deps.registryFile, phase === 'target' ? target : initial);
    const journal = `${deps.registryFile}.publication-journal`;
    fs.writeFileSync(journal, JSON.stringify({ version: 2, registry: Buffer.from(target).toString('base64'), restoreParticipant: participant }));
    const lock = `${deps.registryFile}.mutation-lock`;
    fs.mkdirSync(lock);
    const stat = fs.readFileSync(`/proc/${process.pid}/stat`, 'utf8');
    const ticks = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/)[19];
    const owner = { pid: process.pid, start_ticks: ticks, token: 'inner-token', leaseUntil: '2000-01-01T00:00:00.000Z' };
    const writeOwner = () => fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify(owner));
    writeOwner();
    const service = createRegistryService(deps);
    const options = { verifyAuthority: () => true, assertBeforeCommit: () => {}, sealReceipt: jest.fn(), allowRegistryWrite: true };
    expect(service.readRegistryPublicationState()).toEqual({ kind: 'restore', participant });
    await expect(service.resumeRestoreRegistryPublication(participant, options)).rejects.toMatchObject({ code: 'FILE_LOCK_BUSY' });
    expect(fs.existsSync(lock)).toBe(true);
    owner.start_ticks = 'bad'; writeOwner();
    await expect(service.resumeRestoreRegistryPublication(participant, options)).rejects.toMatchObject({ code: 'FILE_LOCK_BUSY' });
    owner.start_ticks = ticks === '1' ? '2' : '1';
    if (phase === 'preimage') owner.pid = 2147483647;
    writeOwner();
    await expect(service.resumeRestoreRegistryPublication(participant, { ...options, verifyAuthority: () => false }))
      .rejects.toMatchObject({ code: 'REGISTRY_PUBLICATION_PENDING' });
    expect(fs.existsSync(lock)).toBe(true);
    await service.resumeRestoreRegistryPublication(participant, options);
    expect(fs.readFileSync(deps.registryFile, 'utf8')).toBe(target);
    expect(options.sealReceipt).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(journal)).toBe(false);
  });

  test('pre-WAL retry reclaims a dead inner owner only with fresh admission', async () => {
    const deps = registryDeps();
    fs.writeFileSync(deps.registryFile, '{"terrariums":[]}');
    const lock = `${deps.registryFile}.mutation-lock`;
    fs.mkdirSync(lock);
    const stat = fs.readFileSync(`/proc/${process.pid}/stat`, 'utf8');
    const ticks = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/)[19];
    fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({
      pid: process.pid, start_ticks: ticks === '1' ? '2' : '1', token: 'dead-owner', leaseUntil: '2099-01-01T00:00:00.000Z'
    }));
    const service = createRegistryService(deps);
    const mutator = jest.fn(() => { throw new Error('under mutex'); });
    const options = { buildParticipant: () => {}, verifyAuthority: () => true, assertBeforeCommit: () => {}, sealReceipt: () => {} };
    await expect(service.mutateRestoreRegistryDurably(mutator, options)).rejects.toMatchObject({ code: 'FILE_LOCK_BUSY' });
    expect(mutator).not.toHaveBeenCalled();
    const admission = jest.fn(() => true);
    await expect(service.mutateRestoreRegistryDurably(mutator, { ...options, verifyRecoveryAdmission: admission })).rejects.toThrow('under mutex');
    expect(admission).toHaveBeenCalledTimes(2);
    expect(fs.existsSync(lock)).toBe(false);
  });

  test('typed mutation refuses generic WAL before reclaim or mutator; receipt-only verification never writes', async () => {
    const deps = registryDeps({ writeFileAtomicDurable: jest.fn(() => { throw new Error('unexpected durable write'); }) });
    const service = createRegistryService(deps);
    const initial = '{"terrariums":[]}';
    const target = '{"terrariums":[{"id":"a"}]}';
    const hash = value => crypto.createHash('sha256').update(value).digest('hex');
    const participant = {
      jobId: '12345678-1234-4123-8123-123456789abc', archiveSha256: 'a'.repeat(64),
      mode: 'additive', lockToken: 'b'.repeat(48), planSha256: 'c'.repeat(64),
      repairSha256: 'd'.repeat(64), preimageSha256: hash(initial), targetSha256: hash(target)
    };
    fs.writeFileSync(deps.registryFile, initial);
    const journal = `${deps.registryFile}.publication-journal`;
    const journalBytes = JSON.stringify({ version: 1, registry: Buffer.from(target).toString('base64'), manifests: [] });
    fs.writeFileSync(journal, journalBytes);
    const mutator = jest.fn();
    const admission = jest.fn(() => true);
    const options = { buildParticipant: jest.fn(), verifyAuthority: () => true, assertBeforeCommit: () => {}, sealReceipt: jest.fn(), verifyRecoveryAdmission: admission };
    expect(service.readRegistryPublicationState()).toEqual({ kind: 'generic' });
    await expect(service.mutateRestoreRegistryDurably(mutator, options)).rejects.toMatchObject({ code: 'REGISTRY_PUBLICATION_PENDING' });
    expect(admission).not.toHaveBeenCalled();
    expect(mutator).not.toHaveBeenCalled();
    expect(fs.readFileSync(journal, 'utf8')).toBe(journalBytes);
    expect(fs.readFileSync(deps.registryFile, 'utf8')).toBe(initial);
    fs.unlinkSync(journal);
    fs.writeFileSync(deps.registryFile, target);
    const lock = `${deps.registryFile}.mutation-lock`;
    fs.mkdirSync(lock);
    const stat = fs.readFileSync(`/proc/${process.pid}/stat`, 'utf8');
    const ticks = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/)[19];
    fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({
      pid: process.pid, start_ticks: ticks === '1' ? '2' : '1', token: 'receipt-owner', leaseUntil: '2099-01-01T00:00:00.000Z'
    }));
    await expect(service.verifyCompletedRestoreRegistryPublication(participant, { ...options, verifyAuthority: () => false }))
      .rejects.toMatchObject({ code: 'REGISTRY_PUBLICATION_PENDING' });
    expect(fs.existsSync(lock)).toBe(true);
    await service.verifyCompletedRestoreRegistryPublication(participant, options);
    expect(deps.writeFileAtomicDurable).not.toHaveBeenCalled();
    expect(options.sealReceipt).not.toHaveBeenCalled();
    expect(fs.readFileSync(deps.registryFile, 'utf8')).toBe(target);
    expect(service.readRegistryPublicationState()).toBeNull();
  });

  test('projects pending lifecycle residents out of load, aliases, and arbitrary-id resolution', () => {
    const deps = registryDeps({ isRepairPending: id => id === 'habitat-42' });
    fs.writeFileSync(deps.registryFile, JSON.stringify({ default_terrarium: 'habitat-42', terrariums: [
      { id: 'habitat-42', aliases: ['old-name'], resident: 'Private name', species: 'Private species' },
      { id: 'other-id', aliases: ['other-alias'], resident: 'Other', species: 'Other species' }
    ] }));
    const service = createRegistryService(deps);
    const loaded = service.loadRegistry({ strict: true });
    expect(loaded.terrariums[0]).toEqual({ id: 'habitat-42', aliases: ['old-name'] });
    expect(service.resolveTerrarium('old-name')).toMatchObject({ id: 'habitat-42', aliases: ['old-name'] });
    expect(service.resolveTerrarium('other-alias')).toMatchObject({ id: 'other-id', resident: 'Other' });
    expect(service.resolveTerrarium('arbitrary-unregistered-id').id).toBe('habitat-42');
  });

  test('strict pending projection fails closed when lifecycle probe is corrupt', () => {
    const deps = registryDeps({ isRepairPending: () => { throw Object.assign(new Error('corrupt'), { code: 'LIFECYCLE_DURABLE_STATE_CORRUPT' }); } });
    fs.writeFileSync(deps.registryFile, JSON.stringify({ terrariums: [{ id: 'habitat-42', resident: 'Private' }] }));
    expect(() => createRegistryService(deps).loadRegistry({ strict: true })).toThrow(expect.objectContaining({ code: 'LIFECYCLE_DURABLE_STATE_CORRUPT' }));
  });

  test('baseline repair fence is replaceable and remains async', async () => {
    const first = jest.fn(async () => { throw new Error('pending'); });
    const service = createBaselineService({
      fs, getTerrariumPaths: jest.fn(), defaultGeneralInstructions: '', normalizeBaselineResidents: value => value,
      normalizeBaselineEnclosure: value => value, normalizeCareProfile: value => value, careProfileForSpecies: () => null,
      slugifyResidentId: value => value, sanitizeEnvironmentTargets: value => value,
      normalizeCareReconciliationAcceptances: value => value || [], pruneCareReconciliationAcceptances: value => value,
      buildCareReconciliation: () => ({ status: 'unknown', results: [] }), formatDisplayRangeForParameter: () => '',
      formatScheduleEntry: value => value, cameraLocationLabel: value => value, persistBaseline: jest.fn(),
      assertRepairClear: first
    });
    const paths = { terrariumId: 'habitat-42' };
    await expect(service.assertRepairClear(paths)).rejects.toThrow('pending');
    const second = jest.fn(async () => 'clear');
    service.setRepairFence(second);
    await expect(service.assertRepairClear(paths)).resolves.toBeUndefined();
    expect(second).toHaveBeenCalledWith(paths);
  });
  test('strict loading reports a pending journal and stat failures directly', () => {
    const deps = registryDeps();
    fs.writeFileSync(`${deps.registryFile}.publication-journal`, '{}');
    expect(() => createRegistryService(deps).loadRegistry({ strict: true }))
      .toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING', retryable: true }));
    const statFailure = createRegistryService({
      ...deps,
      fs: { ...deps.fs, statSync: () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); } }
    });
    expect(() => statFailure.loadRegistry({ strict: true })).toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING' }));
  });

  test('save registry rejects stale compare-and-swap bytes and invalid durable mutation results', () => {
    const deps = registryDeps();
    fs.writeFileSync(deps.registryFile, JSON.stringify({ terrariums: [] }));
    const service = createRegistryService(deps);
    expect(() => service.saveRegistry({ terrariums: [] }, { expectedBytes: 'stale' }))
      .toThrow(expect.objectContaining({ code: 'REGISTRY_CAS_MISMATCH', retryable: true }));
    expect(() => service.mutateRegistryDurablySync(() => ({ nope: true })))
      .toThrow('Invalid registry mutation result');
  });

  test('recognizes the reserved reference identifier before registry lookup', () => {
    const service = createRegistryService(registryDeps({
      reservedTerrariumIds: new Set(['ambient']),
      getRegistryTerrariums: jest.fn(() => [])
    }));
    expect(service.isReferenceZone('ambient')).toBe(true);
  });

  test('covers malformed registry, disk errors, preserved scans, and upload cleanup failures', () => {
    const deps = registryDeps();
    fs.writeFileSync(deps.registryFile, '{bad', 'utf8');
    const service = createRegistryService(deps);
    expect(service.loadRegistry()).toEqual({ default_terrarium: null, terrariums: [] });
    expect(deps.logger.error).toHaveBeenCalledWith('Error reading registry:', expect.any(Error));
    // Strict callers must see the corruption. Degrading to an empty registry is indistinguishable
    // from "nothing configured", which would let a status surface render a confident all-clear.
    expect(() => service.loadRegistry({ strict: true })).toThrow();

    // Not gated on existsSync: it answers false for EACCES/ENOTDIR as well as genuine absence, so
    // an unreadable registry would otherwise still degrade to empty and read as "nothing
    // configured". Only a genuine ENOENT is absence.
    const unreadable = createRegistryService({
      ...deps,
      fs: { ...deps.fs, existsSync: () => false, readFileSync: () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); } }
    });
    expect(() => unreadable.loadRegistry({ strict: true })).toThrow(expect.objectContaining({ code: 'EACCES' }));
    expect(unreadable.loadRegistry()).toEqual({ default_terrarium: null, terrariums: [] });

    // Valid JSON is not enough: null, an array, or a non-array `terrariums` all parse cleanly and
    // then yield zero enclosures, which a status surface cannot tell apart from "nothing
    // configured".
    for (const body of [
      'null', '[]', '{"terrariums":"bad"}', '"a string"',
      // Entry-level corruption matters more than it looks: these are all silently DROPPED
      // downstream, so they would surface as an empty or PARTIAL fleet, and a vanished enclosure is
      // indistinguishable from one that was checked and found fine.
      '{"terrariums":[null]}',
      '{"terrariums":["not-an-object"]}',
      '{"terrariums":[{"name":"no id"}]}',
      '{"terrariums":[{"id":"has space"}]}',
      '{"terrariums":[{"id":"valid-one"},{"id":123}]}',
      // Duplicate ids hide rather than announce themselves: consumers key by id, so the second
      // enclosure collapses into the first and then looks checked-and-fine when it was never
      // checked at all.
      '{"terrariums":[{"id":"same","camera_prefix":"a"},{"id":"same","camera_prefix":"b"}]}',
      // Camera fields are coerced rather than rejected downstream: "false" is a truthy string so it
      // reads as camera-capable, and a non-string prefix degrades to "no prefix", which can turn a
      // multi-camera install into a legacy single-camera one and attribute another enclosure's
      // frames as this one's.
      '{"terrariums":[{"id":"a","camera_prefix":123}]}',
      '{"terrariums":[{"id":"a","has_camera":"false"}]}'
    ]) {
      const structurallyBad = createRegistryService({
        ...deps,
        fs: { ...deps.fs, existsSync: () => true, readFileSync: () => body }
      });
      expect(() => structurallyBad.loadRegistry({ strict: true }))
        .toThrow(expect.objectContaining({ code: 'REGISTRY_INVALID' }));
    }
    // A valid multi-entry registry must still load: the guard rejects corruption, not plurality.
    const validFleet = createRegistryService({
      ...deps,
      fs: { ...deps.fs, existsSync: () => true, readFileSync: () => '{"default_terrarium":"a","terrariums":[{"id":"a"},{"id":"b-2"}]}' }
    });
    expect(validFleet.loadRegistry({ strict: true }).terrariums).toHaveLength(2);

    // Absent or null camera fields stay legal - that is the legitimate legacy shape.
    const legacyShape = createRegistryService({
      ...deps,
      fs: { ...deps.fs, existsSync: () => true, readFileSync: () => '{"terrariums":[{"id":"a"},{"id":"b","camera_prefix":null,"has_camera":null}]}' }
    });
    expect(legacyShape.loadRegistry({ strict: true }).terrariums).toHaveLength(2);

    const wellFormed = createRegistryService({
      ...deps,
      fs: { ...deps.fs, existsSync: () => true, readFileSync: () => '{"default_terrarium":null,"terrariums":[]}' }
    });
    expect(wellFormed.loadRegistry({ strict: true })).toEqual({ default_terrarium: null, terrariums: [] });

    const absent = createRegistryService({
      ...deps,
      fs: { ...deps.fs, existsSync: () => false, readFileSync: () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); } }
    });
    expect(absent.loadRegistry({ strict: true })).toEqual({ default_terrarium: null, terrariums: [] });

    // A path explicitly listed in localAuthApiPaths (e.g. /api/auth/status) is exempt from
    // terrarium scoping even though it starts with /api/ and isn't otherwise special-cased.
    expect(service.isTerrariumScopedRequestPath('/api/auth/status')).toBe(false);
    expect(service.isTerrariumScopedRequestPath('/API/AUTH/STATUS')).toBe(false);

    const fakeFs = {
      ...fs,
      existsSync: jest.fn(file => String(file).endsWith('staged.jpg') || String(file).includes('notes')),
      readdirSync: jest.fn(() => { throw new Error('disk failed'); }),
      unlinkSync: jest.fn(() => { throw new Error('cleanup failed'); })
    };
    const fakeDeps = registryDeps({ fs: fakeFs, logger: quietLogger() });
    const fakeService = createRegistryService(fakeDeps);
    expect(fakeService.terrariumDataExistsOnDisk('primary')).toBe(false);
    expect(fakeService.findPreservedTerrariumByName('Primary', [])).toBeNull();

    const req = { query: { terrarium: 'missing' }, body: {}, path: '/api/config', file: { path: path.join(root, 'staged.jpg') } };
    const res = { status: jest.fn(() => res), json: jest.fn() };
    expect(fakeService.rejectUnresolvedTerrariumUpload(req, res)).toBe(true);
    expect(fakeDeps.logger.error).toHaveBeenCalledWith('[upload] Failed to clean up staged upload for unresolved terrarium:', expect.any(Error));
  });
});

describe('terrariums router service injection', () => {
  test('uses an injected service instance', async () => {
    const service = {
      registryPayload: jest.fn(() => ({ body: { terrariums: [{ id: 'primary' }] } })),
      createTerrarium: jest.fn(),
      updateTerrarium: jest.fn(),
      deleteTerrarium: jest.fn()
    };
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.auth = { session: { id: 'session-a' } };
      next();
    });
    app.use(createTerrariumsRouter({ service }));

    const response = await request(app).get('/api/terrariums');

    expect(response.status).toBe(200);
    expect(response.body.terrariums).toEqual([{ id: 'primary' }]);
    expect(service.registryPayload).toHaveBeenCalledWith('session-a');

    const fallbackApp = express();
    fs.writeFileSync(path.join(root, 'terrariums.json'), JSON.stringify({ terrariums: [{ id: 'primary' }] }), 'utf8');
    fallbackApp.use(createTerrariumsRouter({
      fs,
      path,
      registryFile: path.join(root, 'terrariums.json'),
      loadRegistry: () => ({ default_terrarium: 'primary', terrariums: [{ id: 'primary' }] }),
      getRegistryTerrariums: registry => registry.terrariums,
      isReferenceZone: () => false,
      logger: quietLogger()
    }));
    const fallback = await request(fallbackApp).get('/api/terrariums');
    expect(fallback.body.needs_setup).toBe(false);
  });
});

describe('registry service branch matrix', () => {
  test('exercises registry path, scope, reference, and manifest branches', () => {
    const deps = registryDeps({
      reservedTerrariumIds: undefined,
      referenceRole: undefined,
      referenceZoneId: undefined,
      referenceZoneName: undefined,
      localAuthApiPaths: undefined,
      terrariumScopeExemptApiPaths: undefined,
      logger: undefined
    });
    const service = createRegistryService(deps);
    expect(service.referenceZoneDefinition()).toMatchObject({ id: 'ambient', name: 'Room Reference', role: 'reference' });

    const logFile = path.join(root, 'sensors.jsonl');
    service.writeSensorLogAtomic(logFile, [{ value: 1 }]);
    expect(fs.readFileSync(logFile, 'utf8')).toBe('{"value":1}\n');
    expect(service.getRegistryTerrariums({ terrariums: 'bad' })).toEqual([]);
    expect(service.fallbackTerrarium()).toMatchObject({ id: 'unconfigured' });
    expect(service.getRegistryTerrariums({ terrariums: [{ id: 'ok' }, { id: '../bad' }, null, { id: 7 }] })).toEqual([{ id: 'ok' }]);
    expect(service.slugifyTerrariumId(42)).toBe('');
    expect(service.slugifyTerrariumId('Á Tank!!!')).toBe('a-tank');
    expect(service.isReferenceZone()).toBe(false);
    expect(service.isReferenceZone('ambient')).toBe(false);

    service.writeTerrariumManifest(null);
    service.writeTerrariumManifest({});
    const throwingManifest = createRegistryService(registryDeps({ writeFileAtomic: jest.fn(() => { throw new Error('manifest failed'); }) }));
    throwingManifest.writeTerrariumManifest({ id: 'primary', name: 'Primary' });
    expect(throwingManifest.readTerrariumManifest('missing')).toBeNull();

    const registry = {
      default_terrarium: 'primary',
      terrariums: [
        { id: 'primary', name: 'Primary', resident: 'Old', species: 'Gecko', aliases: ['main'] },
        { id: 'ambient', name: 'Room', role: 'reference' }
      ]
    };
    service.saveRegistry(registry, { expectedBytes: null });
    expect(service.loadRegistry()).toMatchObject({ default_terrarium: 'primary' });
    expect(service.isReferenceZone('ambient')).toBe(true);
    expect(service.isReferenceZone({ id: 'ambient' })).toBe(false);
    expect(createRegistryService(registryDeps()).isReferenceZone({ id: 'ambient' })).toBe(true);
    expect(service.isReferenceZone({ id: 'x', role: 'reference' })).toBe(true);
    expect(service.getAnimalTerrariums().map(t => t.id)).toEqual(['primary']);
    expect(service.resolveTerrarium('main').id).toBe('primary');
    expect(service.resolveTerrarium({}).id).toBe('primary');
    expect(service.terrariumIdIsRegistered('main')).toBe(true);
    expect(service.terrariumIdIsRegistered('')).toBe(false);
    expect(service.terrariumIdIsRegistered(7)).toBe(false);

    service.syncRegistryPrimaryResident('primary');
    service.saveRegistry({ default_terrarium: 'primary', terrariums: 'bad' });
    expect(() => service.syncRegistryPrimaryResident('primary')).toThrow(expect.objectContaining({ code: 'REGISTRY_INVALID' }));
    service.saveRegistry(registry, { expectedBytes: fs.readFileSync(deps.registryFile, 'utf8') });
    service.syncRegistryPrimaryResident('primary', { name: 'New', species: 'Skink' });
    expect(service.loadRegistry().terrariums.find(t => t.id === 'primary')).toMatchObject({ resident: 'New', species: 'Skink' });
    service.syncRegistryPrimaryResident('primary', { name: '', species: '' });
    const primary = service.loadRegistry().terrariums.find(t => t.id === 'primary');
    expect(primary.resident).toBeUndefined();
    expect(primary.species).toBeUndefined();
    service.saveRegistry(registry, { expectedBytes: fs.readFileSync(deps.registryFile, 'utf8') });
    service.syncRegistryPrimaryResident({ terrariumId: 'primary' }, null);
    const cleared = service.loadRegistry().terrariums.find(t => t.id === 'primary');
    expect(cleared).toEqual({ id: 'primary', name: 'Primary', aliases: ['main'] });
    expect(JSON.parse(fs.readFileSync(path.join(deps.notesDir, 'primary', 'terrarium.json'), 'utf8'))).toEqual(cleared);
    service.syncRegistryPrimaryResident('missing', { name: 'Nobody' });

    service.saveRegistry({ default_terrarium: null, terrariums: 'bad' });
    expect(() => service.ensureReferenceZone()).toThrow(expect.objectContaining({ code: 'REGISTRY_INVALID' }));
    service.saveRegistry({ default_terrarium: null, terrariums: [] }, { expectedBytes: fs.readFileSync(deps.registryFile, 'utf8') });
    expect(service.ensureReferenceZone()).toBe(true);
    expect(service.ensureReferenceZone()).toBe(false);
    service.saveRegistry({ default_terrarium: null, terrariums: [] }, { expectedBytes: fs.readFileSync(deps.registryFile, 'utf8') });
    expect(service.ensureReferenceZone()).toBe(true);
    expect(service.sensorMapTargetsReference()).toBe(false);
    expect(service.sensorMapTargetsReference([{ terrarium: 'ambient' }])).toBe(true);
    expect(service.sensorMapTargetsReference({ probes: [{ terrarium: { id: 'ambient' } }, null] })).toBe(false);

    const manifestDir = path.join(deps.notesDir, 'restored');
    fs.mkdirSync(manifestDir, { recursive: true });
    fs.writeFileSync(path.join(manifestDir, 'terrarium.json'), JSON.stringify({ id: 'restored', name: 'Restored' }), 'utf8');
    fs.mkdirSync(path.join(deps.notesDir, 'registered'), { recursive: true });
    fs.writeFileSync(path.join(deps.notesDir, 'registered', 'terrarium.json'), JSON.stringify({ id: 'registered', name: 'Restored' }), 'utf8');
    fs.writeFileSync(path.join(deps.notesDir, 'file-not-dir'), 'x', 'utf8');
    expect(service.findPreservedTerrariumByName('', [])).toBeNull();
    expect(service.findPreservedTerrariumByName('Restored', 'bad')).toEqual(expect.objectContaining({ id: expect.any(String) }));
    expect(service.findPreservedTerrariumByName('Restored', [{ id: 'registered' }])).toMatchObject({ id: 'restored' });
    fs.writeFileSync(path.join(manifestDir, 'terrarium.json'), JSON.stringify({ id: '../bad', name: 'Bad' }), 'utf8');
    expect(service.readTerrariumManifest('restored')).toBeNull();
    fs.writeFileSync(path.join(manifestDir, 'terrarium.json'), '{bad', 'utf8');
    expect(service.readTerrariumManifest('restored')).toBeNull();

    service.saveRegistry({ default_terrarium: null, terrariums: [{ id: 'primary', name: 'Primary' }] }, { expectedBytes: fs.readFileSync(deps.registryFile, 'utf8') });
    fs.rmSync(path.join(deps.notesDir, 'primary', 'terrarium.json'), { force: true });
    service.ensureTerrariumManifests();
    expect(fs.existsSync(path.join(deps.notesDir, 'primary', 'terrarium.json'))).toBe(true);
    deps.writeFileAtomic.mockClear();
    service.ensureTerrariumManifests();
    expect(deps.writeFileAtomic).not.toHaveBeenCalled();

    expect(service.isTerrariumScopedRequestPath('/timelapse.mp4')).toBe(true);
    expect(service.isTerrariumScopedRequestPath('/TIMELAPSE.MP4')).toBe(true);
    expect(service.isTerrariumScopedRequestPath('/')).toBe(false);
    expect(service.isTerrariumScopedRequestPath(null)).toBe(false);
    expect(service.isTerrariumScopedRequestPath('/api/auth/status')).toBe(true);
    expect(service.isTerrariumScopedRequestPath('/api/demo/x')).toBe(false);
    expect(service.isTerrariumScopedRequestPath('/API/DEMO/X')).toBe(false);
    expect(service.isTerrariumScopedRequestPath('/api/backup/export')).toBe(false);
    expect(service.isTerrariumScopedRequestPath('/API/BACKUP/EXPORT')).toBe(false);
    expect(service.isTerrariumScopedRequestPath('/api/terrariums/primary')).toBe(false);
    expect(service.isTerrariumScopedRequestPath('/API/TERRARIUMS/PRIMARY')).toBe(false);

    const okReq = { query: { terrarium: 'primary' }, body: {}, path: '/api/config' };
    const blankBodyReq = { query: { terrarium: '' }, body: { terrarium: 'primary' }, path: '/api/config' };
    const invalidReq = { query: { terrarium: ['primary', 'secondary'] }, body: {}, path: '/api/config' };
    const noneReq = { query: {}, body: {}, path: '/api/config' };
    const res = { status: jest.fn(() => res), json: jest.fn(), setHeader: jest.fn() };
    expect(service.explicitTerrariumId(blankBodyReq)).toBe('primary');
    expect(service.explicitTerrariumId({ query: {}, body: { terrarium: null } })).toBeNull();
    expect(service.explicitTerrariumId({ query: { terrarium: '   ' }, body: {} })).toBeNull();
    expect(service.explicitTerrariumId({ query: { terrarium: '../x' }, body: {} })).toBe(service.invalidTerrariumId);
    expect(service.rejectUnresolvedTerrariumScope(okReq, res)).toBe(false);
    expect(service.rejectUnresolvedTerrariumScope(noneReq, res)).toBe(false);
    expect(service.rejectUnresolvedTerrariumScope(invalidReq, res)).toBe(true);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      code: 'TERRARIUM_INVALID',
      error: 'A valid terrarium identifier is required.',
      retryable: false
    });
    expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');

    expect(service.getTerrariumTimelapseOutputDir()).toBe(path.join(deps.publicDir, 'timelapse', 'primary'));
    expect(service.getTerrariumTimelapseOutputDir('primary')).toBe(path.join(deps.publicDir, 'timelapse', 'primary'));
    expect(service.getTerrariumTimelapseOutputDir('../bad')).toBe(path.join(deps.publicDir, 'timelapse', 'primary'));
    expect(service.getTerrariumTimelapseVideoPath('primary', 'custom.mp4')).toBe(path.join(deps.publicDir, 'timelapse', 'primary', 'custom.mp4'));
    expect(service.getTerrariumTimelapseVideoUrl()).toBe('/timelapse/primary/timelapse.mp4');
    expect(service.getTerrariumTimelapseVideoUrl('primary')).toBe('/timelapse/primary/timelapse.mp4');
    expect(service.getTerrariumTimelapseVideoUrl('../bad', 'custom name.mp4')).toBe('/timelapse/primary/custom%20name.mp4');
    expect(service.getTerrariumPaths('primary')).toMatchObject({
      terrariumId: 'primary',
      terrarium: expect.objectContaining({ id: 'primary' }),
      analyzerStateDir: path.join(deps.notesDir, 'cache', 'vision')
    });
    expect(service.rejectUnresolvedTerrariumUpload({ query: {}, body: {}, path: '/api/config' }, res)).toBe(false);
    expect(service.rejectUnresolvedTerrariumUpload({ query: { terrarium: 'missing' }, body: {}, path: '/api/config', file: {} }, res)).toBe(true);
    expect(service.rejectUnresolvedTerrariumUpload({ query: { terrarium: ['primary'] }, body: {}, path: '/api/config', file: {} }, res)).toBe(true);
    expect(service.getSensorTerrariumParam({ id: 'primary', sensor_id: 'probe' })).toBe('probe');
    expect(service.getSensorTerrariumParam({ id: 'primary' })).toBe('primary');
  });

  test('covers the locked recovery export and remaining registry helper branches', () => {
    const deps = registryDeps({
      terrariumScopeExemptApiPaths: ['/api/sensors/map'],
      withFileMutationLockSync: (_lock, fn) => fn()
    });
    fs.writeFileSync(deps.registryFile, JSON.stringify({ default_terrarium: 'primary', terrariums: [{ id: 'primary' }] }));
    const service = createRegistryService(deps);
    expect(service.recoverPendingPublication()).toBe(false);
    expect(service.isTerrariumScopedRequestPath('/api/sensors/map')).toBe(false);
    expect(service.slugifyTerrariumId('---')).toBe('');
    expect(service.getTerrariumTimelapseVideoPath('primary')).toBe(path.join(deps.publicDir, 'timelapse', 'primary', 'timelapse.mp4'));
    expect(service.syncRegistryPrimaryResident({ demo: true }, { name: 'Ignored' })).toBeUndefined();
    service.syncRegistryPrimaryResident('primary', null);
    expect(service.ensureReferenceZone()).toBe(true);
    expect(service.findPreservedTerrariumByName('Nobody', [])).toBeNull();
    expect(service.sensorMapTargetsReference({ probes: [{ terrarium: 'ambient' }] })).toBe(true);

    const noPatternDeps = registryDeps();
    delete noPatternDeps.terrariumIdPattern;
    const defaultPatternService = createRegistryService(noPatternDeps);
    expect(defaultPatternService.explicitTerrariumId({ query: { terrarium: 'primary' }, body: {} })).toBe('primary');
    expect(defaultPatternService.explicitTerrariumId({ query: { terrarium: 'UPPER' }, body: {} })).toBe('UPPER');
    expect(defaultPatternService.explicitTerrariumId({ query: { terrarium: '../x' }, body: {} })).toBe(defaultPatternService.invalidTerrariumId);
  });

  test('startup recovery treats an unreadable process identity as unknown, not confirmed dead', () => {
    const deps = registryDeps({ withFileMutationLockSync: undefined });
    fs.mkdirSync(path.dirname(deps.registryFile), { recursive: true });
    fs.writeFileSync(deps.registryFile, JSON.stringify({ terrariums: [] }));
    fs.writeFileSync(`${deps.registryFile}.publication-journal`, '{}');
    const lockDir = `${deps.registryFile}.mutation-lock`;
    fs.mkdirSync(lockDir);
    fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({
      pid: 424242, start_ticks: 'known-owner', token: 'live',
      leaseUntil: new Date(Date.now() + 60_000).toISOString()
    }));
    const guardedFs = { ...fs, readFileSync(file, ...args) {
      if (String(file) === '/proc/424242/stat') throw Object.assign(new Error('proc unavailable'), { code: 'EACCES' });
      return fs.readFileSync(file, ...args);
    } };
    const service = createRegistryService({ ...deps, fs: guardedFs });
    expect(() => service.recoverPendingPublicationAtStartup()).toThrow(expect.objectContaining({ code: 'FILE_LOCK_BUSY' }));
    expect(fs.existsSync(lockDir)).toBe(true);
    expect(fs.existsSync(`${deps.registryFile}.publication-journal`)).toBe(true);
  });

  test('recovers a pending publication through startup lock recovery', () => {
    const deps = registryDeps({
      withFileMutationLockSync: jest.fn((_lockPath, fn, options) => { expect(options.startupRecovery).toBe(true); return fn(); })
    });
    expect(createRegistryService(deps).recoverPendingPublicationAtStartup()).toBe(false);
  });

  test('startup recovery liveness callback evaluates pid/start ticks equality branches', () => {
    const original = fs.readFileSync;
    const proc = jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...args) => {
      if (String(file) === '/proc/77/stat') return '77 (node) S 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1';
      if (String(file) === '/proc/78/stat') return `78 (node server) S ${Array(18).fill(5).join(' ')} 921 19`;
      return original.call(fs, file, ...args);
    });
    const seen = [];
    const service = createRegistryService(registryDeps({ withFileMutationLockSync: jest.fn((_p, fn, options) => {
      seen.push(options.isOwnerAlive({ pid: 77, start_ticks: '1' }));
      seen.push(options.isOwnerAlive({ pid: 77, start_ticks: '2' }));
      seen.push(options.isOwnerAlive({ pid: '77', start_ticks: '1' }));
      seen.push(options.isOwnerAlive({ pid: 78, start_ticks: '5' }));
      seen.push(options.isOwnerAlive({ pid: 78, start_ticks: '921' }));
      return fn();
    }) }));
    expect(service.recoverPendingPublicationAtStartup()).toBe(false);
    // Ambiguous identity keeps the lock, even when its lease has expired.
    expect(seen).toEqual([true, false, true, true, true]);
    proc.mockRestore();
  });
});
