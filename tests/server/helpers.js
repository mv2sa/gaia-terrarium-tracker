'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const { createZipBuffer, readZipEntryBuffer, listZipEntries, sha256Hex } = require('../../lib/archive-helper');
const { createBackupArchive } = require('../../lib/backup-export');
const { checklistFilePath, saveChecklistState } = require('../../lib/onboarding-checklist');

// Every server suite owns a distinct synthetic data tree; never use live notes/media paths.
const testFileName = path.basename((expect.getState && expect.getState().testPath) || 'server', '.test.js').replace(/[^a-zA-Z0-9_-]/g, '_');
const testTempDir = fs.mkdtempSync(path.join(os.tmpdir(), `server-${testFileName}-`));
process.env.NOTES_DIR = path.join(testTempDir, 'notes');
process.env.TIMELAPSE_DIR = path.join(testTempDir, 'timelapse');
process.env.TIMELAPSE_HOST_DIR = path.join(testTempDir, 'camera-upload-root');
process.env.PUBLIC_DIR = path.join(testTempDir, 'public');
const primaryNotesDir = path.join(process.env.NOTES_DIR, 'primary');
for (const dir of [primaryNotesDir, process.env.TIMELAPSE_DIR, process.env.PUBLIC_DIR]) fs.mkdirSync(dir, { recursive: true });

const defaultRegistry = {
  default_terrarium: 'primary',
  terrariums: [
    { id: 'primary', name: "Primary's Primary Habitat", resident: 'Primary', species: 'Example species', theme: 'tropical', has_sensors: true, has_camera: true },
    { id: 'secondary', name: "Secondary's Secondary Habitat", resident: 'Secondary', species: 'Example skink', theme: 'savannah', has_sensors: false, has_camera: false }
  ]
};
function writeRegistry(registry = defaultRegistry) {
  fs.writeFileSync(path.join(process.env.NOTES_DIR, 'terrariums.json'), JSON.stringify(registry, null, 2), 'utf8');
}
function writeTinyJpeg(filePath) {
  fs.writeFileSync(filePath, Buffer.from([255, 216, 255, 224, 0, 16, 74, 70, 73, 70, 0, 255, 217]));
}
function binaryParser(res, callback) {
  const chunks = [];
  res.on('data', chunk => chunks.push(chunk));
  res.on('end', () => callback(null, Buffer.concat(chunks)));
}
async function waitForRenderToFinish(app, attempts = 100, terrarium = null) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const url = terrarium ? `/api/timelapse/render-status?terrarium=${encodeURIComponent(terrarium)}` : '/api/timelapse/render-status';
    const response = await request(app).get(url);
    if (response.body.status !== 'rendering') return response.body;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('Timed out waiting for timelapse render to finish');
}
async function waitForBackupJob(app, jobId, attempts = 100) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const response = await request(app).get(`/api/backup/export/jobs/${jobId}`);
    if (response.body.phase === 'ready' || response.body.phase === 'failed') return response;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('Timed out waiting for backup export job to finish');
}
writeRegistry();
fs.writeFileSync(path.join(primaryNotesDir, 'config.json'), JSON.stringify({ temperatureUnit: 'c' }));
fs.writeFileSync(path.join(primaryNotesDir, 'enclosure_baseline.txt'), 'Mock baseline');
fs.writeFileSync(path.join(primaryNotesDir, 'enclosure_baseline.json'), JSON.stringify({ schedules: { ventilation: { timer: [] }, fogger: [], mist_king: [] } }));

// Keep media process fakes, but unexpected provider/analyzer execution is a failure, never fake success.
jest.mock('child_process', () => {
  const original = jest.requireActual('child_process');
  const mockFs = require('fs');
  const { EventEmitter } = require('events');
  const { PassThrough } = require('stream');
  return {
    ...original,
    spawn: jest.fn((command, args, options) => {
      if (command === '/usr/bin/flock' && Array.isArray(args) &&
          (args[0] === '--shared' || args[0] === '--exclusive') &&
          args[1] === '--nonblock' && args[2] === '--conflict-exit-code' && args[3] === '75' && args[4] === '3') {
        return original.spawn(command, args, options);
      }
      if (command !== 'ffmpeg' && !(command === 'python3' && args[0] === '-c' && args[1].includes('from PIL import Image'))) {
        throw new Error('Unexpected external process in retained server test');
      }
      const child = new EventEmitter();
      child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = jest.fn();
      if (command === 'ffmpeg') {
        global.__lastFfmpegArgs = args;
        const index = args.indexOf('-i');
        const listPath = index >= 0 ? args[index + 1] : null;
        global.__lastFfmpegListPath = listPath;
        global.__lastFfmpegListContent = listPath && mockFs.existsSync(listPath) ? mockFs.readFileSync(listPath, 'utf8') : null;
        const outputPath = args[args.length - 1];
        mockFs.mkdirSync(require('path').dirname(outputPath), { recursive: true });
        mockFs.writeFileSync(outputPath, 'mock mp4');
      }
      setImmediate(() => { child.stdout.end(); child.stderr.end(); child.emit('close', 0); child.emit('exit', 0); });
      return child;
    }),
    exec: jest.fn(() => { throw new Error('Unexpected shell execution in retained server test'); }),
    execFile: jest.fn(() => { throw new Error('Unexpected executable in retained server test'); })
  };
});
const app = require('../../server');
const request = require('supertest');
const childProcess = require('child_process');

let fixtureTeardownPromise;
function teardownServerTestFixture() {
  if (!fixtureTeardownPromise) {
    fixtureTeardownPromise = (async () => {
      const lifecycle = app.__runtimeContext?.lifecycle;
      if (!lifecycle || typeof lifecycle.shutdown !== 'function') {
        throw new Error('Cannot remove server test fixture without its runtime lifecycle.');
      }
      const result = await lifecycle.shutdown('server-test-fixture-teardown');
      if (result?.status !== 'drained') {
        const pending = Array.isArray(result?.pending) ? result.pending.join(', ') : 'unknown';
        const failures = Array.isArray(result?.failures) ? result.failures.join(', ') : 'unknown';
        throw new Error(`Cannot remove server test fixture after runtime shutdown ${result?.status || 'unknown'}; pending: ${pending}; failures: ${failures}.`);
      }
      fs.rmSync(testTempDir, { recursive: true, force: true });
      return result;
    })();
  }
  return fixtureTeardownPromise;
}
afterAll(teardownServerTestFixture);

function installServerTestHooks({ primaryDir, photosDir, secondaryPhotosDir, obsDir, secondaryObsDir, stagingDir }) {
  beforeEach(() => {
    if (fs.existsSync(process.env.NOTES_DIR)) {
      for (const entry of fs.readdirSync(process.env.NOTES_DIR)) {
        if (entry !== 'primary' && entry !== 'secondary') fs.rmSync(path.join(process.env.NOTES_DIR, entry), { recursive: true, force: true });
      }
    }
    writeRegistry();
    childProcess.spawn.mockClear(); childProcess.exec.mockClear(); childProcess.execFile.mockClear();
    global.__lastFfmpegListPath = null; global.__lastFfmpegListContent = null;
    global.fetch = jest.fn(async url => {
      const text = String(url);
      if (text.includes('/api/sensors/latest')) return { ok: true, json: async () => ({ timestamp: '2026-06-18T20:00:00.000Z',
        probes: { 'Warm perch': { temp_c: 24.2, humidity_pct: 78 } }, computed: { vertical_temp_gradient_c: 1.2, humidity_spread_pct: 5 } }) };
      if (text.includes('/api/sensors/history')) return { ok: true, json: async () => [] };
      return { ok: true, json: async () => ({}) };
    });
    for (const dir of [photosDir, secondaryPhotosDir, secondaryObsDir, obsDir, stagingDir, process.env.TIMELAPSE_DIR, process.env.PUBLIC_DIR]) {
      fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(path.join(primaryDir, 'config.json'), JSON.stringify({ temperatureUnit: 'c' }));
  });
}

module.exports = { path, fs, os, http, createZipBuffer, readZipEntryBuffer, listZipEntries, sha256Hex,
  createBackupArchive, checklistFilePath, saveChecklistState, testTempDir, primaryNotesDir, defaultRegistry,
  writeRegistry, writeTinyJpeg, binaryParser, waitForRenderToFinish, waitForBackupJob, app, request, childProcess, installServerTestHooks };
