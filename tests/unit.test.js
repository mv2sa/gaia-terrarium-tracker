const path = require('path');
const fs = require('fs');
const os = require('os');
const { EventEmitter } = require('events');
const { Readable, PassThrough } = require('stream');

// Set up mock directory
const testTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'unit-test-'));
const mockNotesDir = path.join(testTempDir, 'notes');
const mockPhotosDir = path.join(mockNotesDir, 'photos');
const mockObsDir = path.join(mockNotesDir, 'observations');

fs.mkdirSync(mockPhotosDir, { recursive: true });
fs.mkdirSync(mockObsDir, { recursive: true });
afterAll(() => fs.rmSync(testTempDir, { recursive: true, force: true }));

// Mock multer
const mockSingle = jest.fn();
let mockUploadOptions;
const mockMulter = options => {
  mockUploadOptions = options;
  return {
  single: () => mockSingle
  };
};

jest.mock('multer', () => {
  return mockMulter;
});

const { getLocalDateStr, createUploadMiddleware } = require('../lib/upload-delete-manager');
const {
  normalizeResidentReferenceScore,
  normalizeResidentReferenceScores,
  statusForScore
} = require('../lib/resident-reference-score');

describe('Upload Delete Manager Unit Tests', () => {
  beforeEach(() => {
    mockSingle.mockClear();
    jest.restoreAllMocks();
    if (fs.existsSync(mockPhotosDir)) {
      fs.rmSync(mockPhotosDir, { recursive: true, force: true });
    }
    fs.mkdirSync(mockPhotosDir, { recursive: true });
  });

  afterAll(() => {
    if (fs.existsSync(testTempDir)) {
      fs.rmSync(testTempDir, { recursive: true, force: true });
    }
  });

  describe('getLocalDateStr', () => {
    it('should format date to YYYY-MM-DD local string', () => {
      const date = new Date(2026, 5, 18); // June 18
      expect(getLocalDateStr(date)).toBe('2026-06-18');
    });

    describe('historical resident reference score readers', () => {
      it('normalizes resident reference photo scores and derives guidance status', () => {
        const score = normalizeResidentReferenceScore({
          reference_photo_score: {
            overall: 82.4,
            animal_visibility: 120,
            slot_fit: 78.2,
            recognition_helpfulness: -5,
            notes: '  Clear animal with strong markings.  ',
            suggestions: ['Crop closer', '', 'Use sharper light']
          }
        }, { scoredAt: '2026-07-05T20:00:00.000Z' });

        expect(score).toMatchObject({
          version: 1,
          scored_at: '2026-07-05T20:00:00.000Z',
          overall: 82,
          status: 'green',
          animal_visibility: 100,
          slot_fit: 78,
          recognition_helpfulness: 0,
          notes: 'Clear animal with strong markings.',
          suggestions: ['Crop closer', 'Use sharper light']
        });
        expect(statusForScore(49)).toBe('red');
        expect(statusForScore(50)).toBe('yellow');
        expect(statusForScore(75)).toBe('green');
      });

      it('filters resident reference scores to slots with saved photos', () => {
        const scores = normalizeResidentReferenceScores({
          profile: { overall: 90, animal_visibility: 90, slot_fit: 90, recognition_helpfulness: 90 },
          side: { overall: 40, animal_visibility: 40, slot_fit: 40, recognition_helpfulness: 40 }
        }, { profile: 'residents/picasso/profile.jpg' });

        expect(scores).toEqual({
          profile: expect.objectContaining({ overall: 90, status: 'green' })
        });
      });

      it('handles malformed resident reference scores and computes missing overall values', () => {
        expect(normalizeResidentReferenceScore(null)).toBeNull();
        expect(normalizeResidentReferenceScore('bad')).toBeNull();
        expect(normalizeResidentReferenceScores('bad', 'bad')).toEqual({});

        const score = normalizeResidentReferenceScore({
          animal_visibility: 30,
          slot_fit: 60,
          recognition_helpfulness: 90,
          status: 'yellow',
          source: '',
          scored_at: '',
          rationale: 'Fallback rationale',
          suggestions: ['one', 'two', 'three', 'four', 'five']
        }, { source: '', scoredAt: '2026-07-05T21:00:00.000Z' });

        expect(score).toMatchObject({
          scored_at: '2026-07-05T21:00:00.000Z',
          source: 'llm',
          overall: 60,
          status: 'yellow',
          notes: 'Fallback rationale',
          suggestions: ['one', 'two', 'three', 'four']
        });
        expect(statusForScore('not-a-number')).toBe('red');
        expect(normalizeResidentReferenceScore({
          overall: 'bad',
          animal_visibility: 'bad',
          slot_fit: 'bad',
          recognition_helpfulness: 'bad',
          source: '\u0000'
        })).toMatchObject({
          source: 'llm',
          overall: 0,
          animal_visibility: 0,
          slot_fit: 0,
          recognition_helpfulness: 0,
          status: 'red'
        });
        expect(normalizeResidentReferenceScores()).toEqual({});
        expect(normalizeResidentReferenceScores({ profile: null }, { profile: 'residents/picasso/profile.jpg' })).toEqual({});
      });

      it('preserves sanitized normalized Oracle provenance and rejects malformed provenance', () => {
        // Valid provenance
        const scoreWithProvenance = normalizeResidentReferenceScore({
          overall: 82,
          generation_source: 'llm',
          oracle_provider: { id: 'gemini', label: 'Gemini', model: 'gemini-2.0-flash', task: 'vision', generated_at: '2026-01-15T12:00:00.000Z' },
          safety_outcome: 'partial_safety_fallback',
          cached: true
        });
        expect(scoreWithProvenance.generation_source).toBe('llm');
        expect(scoreWithProvenance.oracle_provider).toEqual({
          id: 'gemini',
          label: 'Google Gemini',
          model: 'gemini-2.0-flash',
          task: 'vision',
          generated_at: '2026-01-15T12:00:00.000Z'
        });
        expect(scoreWithProvenance.safety_outcome).toBe('partial_safety_fallback');
        expect(scoreWithProvenance.cached).toBeUndefined();

        // Legacy score without provenance stays untagged
        const legacyScore = normalizeResidentReferenceScore({ overall: 50 });
        expect(legacyScore).not.toHaveProperty('generation_source');
        expect(legacyScore).not.toHaveProperty('oracle_provider');
        expect(legacyScore).not.toHaveProperty('safety_outcome');
        expect(legacyScore).not.toHaveProperty('cached');

        // Malformed provenance is rejected
        const scoreWithMalformedProvenance = normalizeResidentReferenceScore({
          overall: 82,
          generation_source: 'llm',
          oracle_provider: { id: 'unknown-provider', model: 'x', task: 'vision' }
        });
        expect(scoreWithMalformedProvenance).not.toHaveProperty('generation_source');
        expect(scoreWithMalformedProvenance).not.toHaveProperty('oracle_provider');
      });

    });
  });

  describe('createUploadMiddleware', () => {
    it('waits for an aborted file descriptor to close before parser error cleanup', async () => {
      const middleware = createUploadMiddleware(mockPhotosDir);
      const { storage } = mockUploadOptions;
      const source = new PassThrough(), req = {}, res = new EventEmitter(), next = jest.fn();
      const realCreate = fs.createWriteStream;
      let releaseClose, opened;
      const opening = new Promise(resolve => { opened = resolve; });
      jest.spyOn(fs, 'createWriteStream').mockImplementation(file => {
        const output = realCreate(file);
        const destroy = output._destroy.bind(output);
        output._destroy = (error, callback) => { releaseClose = () => destroy(error, callback); };
        output.once('open', () => opened(output));
        return output;
      });
      mockSingle.mockImplementation((input, response, callback) => {
        storage._handleFile(input, { stream: source }, callback);
      });
      const settled = jest.fn(), work = middleware(req, res, next).then(settled);
      const output = await opening;
      source.write(Buffer.from([255, 216, 255, 0]));
      const error = new Error('aborted upload'); source.destroy(error);
      await new Promise(resolve => setImmediate(resolve));
      res.emit('close');
      expect(output.closed).toBe(false);
      expect(fs.existsSync(req.tempUploadPath)).toBe(true);
      expect(next).not.toHaveBeenCalled(); expect(settled).not.toHaveBeenCalled();
      releaseClose(); await work;
      expect(output.closed).toBe(true);
      expect(next).toHaveBeenCalledWith(error);
      expect(fs.existsSync(req.tempUploadPath)).toBe(false);
    });

    it('retains custom storage unlink failures for shutdown retry without touching other files', async () => {
      const { createRuntimeLifecycle } = require('../lib/runtime-lifecycle');
      const runtimeLifecycle = createRuntimeLifecycle();
      createUploadMiddleware(mockPhotosDir, { runtimeLifecycle });
      const target = path.join(mockPhotosDir, 'owned.jpg'), unrelated = path.join(mockPhotosDir, 'other.jpg');
      fs.writeFileSync(target, 'staged'); fs.writeFileSync(unrelated, 'unrelated');
      const error = Object.assign(new Error('busy'), { code: 'EACCES' });
      const unlink = jest.spyOn(fs, 'unlinkSync').mockImplementationOnce(() => { throw error; });
      const callback = jest.fn();
      mockUploadOptions.storage._removeFile({}, { path: target }, callback);
      expect(callback).toHaveBeenCalledWith(error); expect(fs.existsSync(target)).toBe(true);
      expect((await runtimeLifecycle.shutdown('test')).status).toBe('drained');
      expect(unlink).toHaveBeenCalledTimes(2); expect(fs.existsSync(target)).toBe(false);
      expect(fs.readFileSync(unrelated, 'utf8')).toBe('unrelated');
    });

    it('defaults the local date clock', () => {
      expect(getLocalDateStr()).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });
    it('legacy parser completes with the size error response', async () => {
      const middleware = createUploadMiddleware(mockPhotosDir);
      const res = { on: jest.fn(), status: jest.fn(() => res), json: jest.fn() };
      mockSingle.mockImplementation((req, response, callback) => callback({ code: 'LIMIT_FILE_SIZE' }));
      await middleware({}, res, jest.fn());
      expect(res.status).toHaveBeenCalledWith(413);
    });
    it.each([null, 'LIMIT_FILE_SIZE', 'PARSER_ERROR'])('retains lifecycle ownership until the actual parser callback: %s', async code => {
      const { EventEmitter } = require('events');
      const { createRuntimeLifecycle } = require('../lib/runtime-lifecycle');
      const runtimeLifecycle = createRuntimeLifecycle();
      const middleware = createUploadMiddleware(mockPhotosDir, { runtimeLifecycle });
      const req = new EventEmitter(), res = new EventEmitter(), next = jest.fn();
      req.pipe = jest.fn(); req.unpipe = jest.fn();
      res.status = jest.fn(() => res); res.json = jest.fn();
      let callback;
      mockSingle.mockImplementation((request, response, cb) => { callback = cb; });
      const work = middleware(req, res, next);
      const done = jest.fn(), stop = runtimeLifecycle.shutdown('test').then(done);
      res.emit('close'); await new Promise(resolve => setImmediate(resolve));
      expect(done).not.toHaveBeenCalled();
      callback(code ? Object.assign(new Error('parser'), { code }) : null);
      await work; await stop;
      if (code === 'LIMIT_FILE_SIZE') expect(res.status).toHaveBeenCalledWith(413);
      else expect(next).toHaveBeenCalledTimes(1);
    });
    it('should register close listener on res and proceed to next after multer completes', async () => {
      const middleware = createUploadMiddleware(mockPhotosDir);
      
      const req = {
        tempUploadPath: path.join(mockPhotosDir, 'test.jpg')
      };
      const res = {
        on: jest.fn(),
        writableEnded: false
      };
      const next = jest.fn();

      mockSingle.mockImplementation((req, res, cb) => cb(null));

      await middleware(req, res, next);

      expect(res.on).toHaveBeenCalledWith('close', expect.any(Function));
      expect(mockSingle).toHaveBeenCalled();
      expect(next).toHaveBeenCalled();
    });

    it('should delete file and pass error to next if multer fails', async () => {
      const middleware = createUploadMiddleware(mockPhotosDir);
      
      const tempFile = path.join(mockPhotosDir, 'failed_file.jpg');
      fs.writeFileSync(tempFile, 'partial content');

      const req = {
        tempUploadPath: tempFile
      };
      const res = {
        on: jest.fn(),
        writableEnded: false
      };
      const next = jest.fn();
      const mockErr = new Error('Multer failure');

      mockSingle.mockImplementation((req, res, cb) => cb(mockErr));

      expect(fs.existsSync(tempFile)).toBe(true);

      await middleware(req, res, next);

      expect(next).toHaveBeenCalledWith(mockErr);
      expect(fs.existsSync(tempFile)).toBe(false);
    });

    it('should retain failed unlink cleanup for an explicit retry when multer fails', async () => {
      const middleware = createUploadMiddleware(mockPhotosDir);
      
      const tempFile = path.join(mockPhotosDir, 'failed_file_err.jpg');
      fs.writeFileSync(tempFile, 'partial content');

      const req = {
        tempUploadPath: tempFile
      };
      const res = {
        on: jest.fn(),
        writableEnded: false
      };
      const next = jest.fn();
      const mockErr = new Error('Multer failure');

      mockSingle.mockImplementation((req, res, cb) => cb(mockErr));

      const spy = jest.spyOn(fs, 'unlinkSync').mockImplementationOnce(() => {
        throw new Error('Filesystem error');
      });

      await middleware(req, res, next);

      expect(next).toHaveBeenCalledWith(mockErr);
      expect(spy).toHaveBeenCalled();
      expect(fs.existsSync(tempFile)).toBe(true);
      spy.mockRestore();
      req.cleanupTempUpload();
      expect(fs.existsSync(tempFile)).toBe(false);
    });

    it('should handle fs unlink errors gracefully when connection close cleanup fails', async () => {
      const middleware = createUploadMiddleware(mockPhotosDir);
      
      const tempFile = path.join(mockPhotosDir, 'close_failed_file.jpg');
      fs.writeFileSync(tempFile, 'partial content');

      const req = {
        tempUploadPath: tempFile
      };
      
      let closeCallback;
      const res = {
        on: jest.fn((event, cb) => {
          if (event === 'close') closeCallback = cb;
        }),
        writableEnded: false
      };
      const next = jest.fn();

      mockSingle.mockImplementation((req, res, cb) => cb());
      await middleware(req, res, next);
      const spy = jest.spyOn(fs, 'unlinkSync').mockImplementationOnce(() => {
        throw new Error('Filesystem error');
      });
      expect(() => closeCallback()).not.toThrow();
      expect(spy).toHaveBeenCalledWith(tempFile);
      expect(fs.existsSync(tempFile)).toBe(true);
      spy.mockRestore();
      closeCallback();
      expect(fs.existsSync(tempFile)).toBe(false);
    });

    it('should clean up files on connection close when writableEnded is false after parser completion', async () => {
      const middleware = createUploadMiddleware(mockPhotosDir);
      
      const tempFile = path.join(mockPhotosDir, 'close_success_file.jpg');
      fs.writeFileSync(tempFile, 'partial content');

      const req = {
        tempUploadPath: tempFile
      };
      
      let closeCallback;
      const res = {
        on: jest.fn((event, cb) => {
          if (event === 'close') closeCallback = cb;
        }),
        writableEnded: false
      };
      const next = jest.fn();
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

      mockSingle.mockImplementation((req, res, cb) => cb());
      await middleware(req, res, next);
      expect(fs.existsSync(tempFile)).toBe(true);
      closeCallback();
      expect(fs.existsSync(tempFile)).toBe(false);
      logSpy.mockRestore();
    });

    it('should pass error to next if multer fails and temp file does not exist', async () => {
      const middleware = createUploadMiddleware(mockPhotosDir);
      
      const tempFile = path.join(mockPhotosDir, 'nonexistent_failed_file.jpg');

      const req = {
        tempUploadPath: tempFile
      };
      const res = {
        on: jest.fn(),
        writableEnded: false
      };
      const next = jest.fn();
      const mockErr = new Error('Multer failure');

      mockSingle.mockImplementation((req, res, cb) => cb(mockErr));

      expect(fs.existsSync(tempFile)).toBe(false);

      await middleware(req, res, next);

      expect(next).toHaveBeenCalledWith(mockErr);
      expect(fs.existsSync(tempFile)).toBe(false);
    });

    it('configures JPEG-only bounded custom storage with unique scope-specific filenames and removal', async () => {
      createUploadMiddleware(mockPhotosDir);
      const { storage, fileFilter, limits } = mockUploadOptions;
      expect(limits).toEqual({ fileSize: 25 * 1024 * 1024, files: 1 });
      const filter = jest.fn(), rejected = {};
      fileFilter(rejected, { mimetype: 'image/png' }, filter);
      expect(filter).toHaveBeenLastCalledWith(null, false);
      expect(rejected.uploadValidationError).toBe('Only JPEG photo uploads are supported.');
      fileFilter({}, { mimetype: 'image/jpeg' }, filter);
      expect(filter).toHaveBeenLastCalledWith(null, true);
      const bytes = Buffer.from([255, 216, 255, 0]);
      const requests = [{}, {}, { tPaths: { demo: true, workspaceKey: 'session-a' } }];
      const files = [];
      for (const req of requests) {
        const info = await new Promise((resolve, reject) => storage._handleFile(req,
          { stream: Readable.from([bytes]) }, (error, result) => error ? reject(error) : resolve(result)));
        const destination = req.tPaths ? path.join(mockPhotosDir, 'demo', 'session-a') : mockPhotosDir;
        expect(req.uploadStagingDir).toBe(destination);
        expect(info.destination).toBe(destination);
        expect(info.filename).toMatch(/^uploaded_.*\.jpg$/);
        expect(info.path).toBe(path.join(destination, info.filename));
        expect(req.tempUploadPath).toBe(info.path);
        expect(info.size).toBe(bytes.length);
        expect(fs.readFileSync(info.path)).toEqual(bytes);
        files.push(info);
      }
      expect(new Set(files.map(file => file.filename)).size).toBe(3);
      for (const file of files) {
        await new Promise((resolve, reject) => storage._removeFile({}, file, error => error ? reject(error) : resolve()));
        expect(fs.existsSync(file.path)).toBe(false);
      }
      const mkdir = jest.spyOn(fs, 'mkdirSync').mockImplementationOnce(() => {
        throw new Error('mkdir failed');
      });
      const callback = jest.fn();
      const req = {};
      storage._handleFile(req, { stream: Readable.from([bytes]) }, callback);
      expect(callback).toHaveBeenCalledWith(expect.objectContaining({ message: 'mkdir failed' }));
      expect(req.tempUploadPath).toBeUndefined();
      mkdir.mockRestore();
    });

    it('should clean up an unconsumed staging file even after the response has ended', async () => {
      const middleware = createUploadMiddleware(mockPhotosDir);
      
      const tempFile = path.join(mockPhotosDir, 'close_ended_file.jpg');
      fs.writeFileSync(tempFile, 'partial content');

      const req = {
        tempUploadPath: tempFile
      };
      
      let closeCallback;
      const res = {
        on: jest.fn((event, cb) => {
          if (event === 'close') closeCallback = cb;
        }),
        writableEnded: true
      };
      const next = jest.fn();

      mockSingle.mockImplementation((req, res, cb) => cb());
      await middleware(req, res, next);
      expect(fs.existsSync(tempFile)).toBe(true);
      closeCallback();
      expect(fs.existsSync(tempFile)).toBe(false);
    });

  });
});
