'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');

const {
  MAX_IPC_PAYLOAD_BYTES,
  sanitizeErrorCode,
  sanitizeErrorMessage,
  validateIpcEnvelope,
  serializeIpcMessage,
  parseIpcMessage
} = require('../lib/report-executor/ipc');

const {
  createJobSpool,
  createExclusiveSpoolFile,
  writeSpoolFileWithHash,
  cleanupJobSpool
} = require('../lib/report-executor/spool');

const { openPreparedWire: defaultOpenPreparedWire } = require('../lib/report-artifact-io');
const { createExecutorTempDir, cleanupExecutorTempDir } = require('./helpers/report-executor-fixture');

describe('report-executor-unit', () => {
  let tempDir;

  beforeEach(() => {
    tempDir = createExecutorTempDir('rep-unit-');
  });

  afterEach(() => {
    cleanupExecutorTempDir(tempDir);
  });

  describe('ipc.js', () => {
    test('sanitizes error codes and messages', () => {
      expect(sanitizeErrorCode('REPORT_GENERATION_FAILED')).toBe('REPORT_GENERATION_FAILED');
      expect(sanitizeErrorCode('REPORT_GENERATION_BUSY')).toBe('REPORT_GENERATION_BUSY');
      expect(sanitizeErrorCode('UNKNOWN_CODE')).toBe('REPORT_GENERATION_FAILED');
      expect(sanitizeErrorCode(null)).toBe('REPORT_GENERATION_FAILED');

      expect(sanitizeErrorMessage('Safe message', 'REPORT_GENERATION_FAILED')).toBe('Report operation failed: REPORT_GENERATION_FAILED');
      expect(sanitizeErrorMessage('/path/traversal', 'REPORT_GENERATION_FAILED')).toContain('REPORT_GENERATION_FAILED');
      expect(sanitizeErrorMessage('a'.repeat(300), 'REPORT_GENERATION_FAILED')).toContain('REPORT_GENERATION_FAILED');
    });

    test('validates IPC envelope and serialization limits', () => {
      expect(() => validateIpcEnvelope(null)).toThrow(/object/);
      expect(() => validateIpcEnvelope({ seq: 0 })).toThrow(/positive integer/);
      expect(() => validateIpcEnvelope({ seq: 1, type: 'invalid' })).toThrow(/type/);
      expect(() => validateIpcEnvelope({ seq: 1, type: 'job', jobId: '***' })).toThrow(/jobId/);

      const validMsg = { seq: 1, type: 'job', jobId: 'job-1', command: 'generate' };
      const serialized = serializeIpcMessage(validMsg);
      expect(serialized).toEqual(validMsg);

      const parsed = parseIpcMessage(JSON.stringify(validMsg));
      expect(parsed).toEqual(validMsg);

      const hugePayload = 'a'.repeat(MAX_IPC_PAYLOAD_BYTES + 10);
      expect(() => serializeIpcMessage({ ...validMsg, payload: hugePayload })).toThrow(/maximum byte budget/);
      expect(() => parseIpcMessage(JSON.stringify({ ...validMsg, payload: hugePayload }))).toThrow(/maximum byte budget/);
      expect(() => parseIpcMessage('{ malformed')).toThrow(/Failed to parse/);
    });
  });

  describe('spool.js', () => {
    test('validates jobId, fileName, and creates exclusive spool files', () => {
      expect(() => createJobSpool({ spoolRoot: tempDir, jobId: 'bad id with spaces', fs, path })).toThrow(/jobId/);
      expect(() => createJobSpool({ spoolRoot: '', jobId: 'job-1', fs, path })).toThrow(/spoolRoot/);

      const spoolInfo = createJobSpool({ spoolRoot: tempDir, jobId: 'job-1', fs, path });
      expect(fs.existsSync(spoolInfo.jobDir)).toBe(true);

      expect(() => createExclusiveSpoolFile({ jobDir: spoolInfo.jobDir, fileName: 'unsafe.exe', fs, path })).toThrow(/fileName/);

      expect(() => writeSpoolFileWithHash({ jobDir: spoolInfo.jobDir, fileName: 'artifact.bin', buffer: 'not-a-buffer', fs, path })).toThrow(/Buffer required/);

      const buffer = Buffer.from('test artifact content');
      const written = writeSpoolFileWithHash({
        jobDir: spoolInfo.jobDir,
        fileName: 'artifact.bin',
        buffer,
        fs,
        path
      });

      expect(written.size).toBe(buffer.length);
      expect(written.sha256).toBe(crypto.createHash('sha256').update(buffer).digest('hex'));

      // Clean up with matching dev/ino
      cleanupJobSpool({
        jobDir: spoolInfo.jobDir,
        expectedDev: spoolInfo.dev,
        expectedIno: spoolInfo.ino,
        fs,
        path
      });
      expect(fs.existsSync(spoolInfo.jobDir)).toBe(false);
    });

    test('cleanupJobSpool respects inode mismatch and does not delete unrelated directories', () => {
      const spoolInfo = createJobSpool({ spoolRoot: tempDir, jobId: 'job-mismatch', fs, path });
      cleanupJobSpool({
        jobDir: spoolInfo.jobDir,
        expectedDev: spoolInfo.dev,
        expectedIno: spoolInfo.ino + 999,
        fs,
        path
      });
      expect(fs.existsSync(spoolInfo.jobDir)).toBe(true);
    });

    test('writeSpoolFileWithHash throws if writeSync returns zero bytes', () => {
      const spoolInfo = createJobSpool({ spoolRoot: tempDir, jobId: 'job-write-fail', fs, path });
      const mockFs = {
        ...fs,
        writeSync: () => 0
      };
      expect(() => writeSpoolFileWithHash({
        jobDir: spoolInfo.jobDir,
        fileName: 'artifact.bin',
        buffer: Buffer.from('test'),
        fs: mockFs,
        path
      })).toThrow(/Failed writing buffer/);
    });
  });

  describe('verified wire boundary', () => {
    test('validates scope and reportId expectations and pipes response', async () => {
      const wirePath = path.join(tempDir, 'wire.json');
      fs.chmodSync(tempDir, 0o700);
      fs.writeFileSync(wirePath, '{"ok":true}', { mode: 0o600 });

      const manifest = {
        scopeId: 'enc-1',
        reportId: 'rep-1',
        wire: { name: 'wire.json', size: 11, sha256: crypto.createHash('sha256').update('{"ok":true}').digest('hex') }
      };

      await expect(
        defaultOpenPreparedWire({
          spoolDir: tempDir,
          manifest,
          expect: { scopeId: 'enc-wrong' },
          fs,
          path
        })
      ).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });

      await expect(
        defaultOpenPreparedWire({
          spoolDir: tempDir,
          manifest,
          expect: { reportId: 'rep-wrong' },
          fs,
          path
        })
      ).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });

      let closed = false;
      const wireHandle = await defaultOpenPreparedWire({
        spoolDir: tempDir,
        manifest,
        expect: { scopeId: 'enc-1', reportId: 'rep-1' },
        onClose: async () => { closed = true; },
        fs,
        path
      });

      expect(wireHandle.size).toBe(fs.statSync(wirePath).size);

      const mockRes = new EventEmitter();
      mockRes.headersSent = false;
      mockRes.setHeader = jest.fn();
      mockRes.status = jest.fn();
      mockRes.write = jest.fn(() => true);
      mockRes.end = jest.fn(() => {
        mockRes.emit('finish');
      });

      const pipePromise = wireHandle.pipeResponse(mockRes, 200);
      await pipePromise;
      expect(closed).toBe(true);
    });

    test('verified wire rejects unrecognized spool filenames before opening a stream', async () => {
      const wirePath = path.join(tempDir, 'wire-err.json');
      fs.writeFileSync(wirePath, '{"err":true}');

      const manifest = {
        scopeId: 'enc-1',
        reportId: 'rep-1',
        wire: { name: 'wire-err.json', sha256: '0'.repeat(64) }
      };

      const mockFs = {
        ...fs,
        createReadStream: () => {
          const s = new EventEmitter();
          s.pipe = () => {};
          setImmediate(() => s.emit('error', new Error('stream fail')));
          return s;
        }
      };

      await expect(defaultOpenPreparedWire({
        spoolDir: tempDir,
        manifest,
        expect: { scopeId: 'enc-1', reportId: 'rep-1' },
        fs: mockFs,
        path
      })).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });
      expect(fs.readFileSync(wirePath, 'utf8')).toBe('{"err":true}');
    });
  });
});
