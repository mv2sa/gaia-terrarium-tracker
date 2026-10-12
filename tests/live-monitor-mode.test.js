'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  liveMonitorModeFile,
  readLiveMonitorMode,
  writeLiveMonitorMode,
  liveMonitorModeError
} = require('../lib/live-monitor-mode');
const createTempDirCleanup = require('./temp-dir-cleanup');

const { trackTempDir, cleanupTempDirs } = createTempDirCleanup(fs, { restoreWritable: true });

afterAll(cleanupTempDirs);

describe('lib/live-monitor-mode', () => {
  let notesDir;

  beforeEach(() => {
    const root = trackTempDir(path.join(os.tmpdir(), 'live-monitor-mode-test-'));
    notesDir = path.join(root, 'notes');
    fs.mkdirSync(notesDir, { recursive: true, mode: 0o700 });
  });

  describe('liveMonitorModeFile and path validation', () => {
    test('returns expected file path for valid notesDir', () => {
      expect(liveMonitorModeFile(notesDir)).toBe(path.join(notesDir, 'live-monitor-mode.json'));
    });

    test('rejects missing or empty notesDir', () => {
      expect(() => liveMonitorModeFile('')).toThrow(expect.objectContaining({ code: 'LIVE_MONITOR_MODE_INVALID' }));
      expect(() => liveMonitorModeFile(null)).toThrow(expect.objectContaining({ code: 'LIVE_MONITOR_MODE_INVALID' }));
      expect(() => liveMonitorModeFile('   ')).toThrow(expect.objectContaining({ code: 'LIVE_MONITOR_MODE_INVALID' }));
    });

    test('liveMonitorModeError attaches code and message', () => {
      const err = liveMonitorModeError('CODE_X', 'Message X');
      expect(err.code).toBe('CODE_X');
      expect(err.message).toBe('Message X');
    });
  });

  describe('readLiveMonitorMode', () => {
    test('returns { enabled: false } when file is absent', () => {
      expect(readLiveMonitorMode({ notesDir })).toEqual({ enabled: false });
      expect(readLiveMonitorMode({ notesDir, fs, path })).toEqual({ enabled: false });
      expect(readLiveMonitorMode()).toEqual({ enabled: false });
    });

    test('returns { enabled: false } when notesDir is invalid or missing', () => {
      expect(readLiveMonitorMode({})).toEqual({ enabled: false });
      expect(readLiveMonitorMode({ notesDir: '' })).toEqual({ enabled: false });
    });

    test('returns stored boolean value when file is valid', () => {
      const target = path.join(notesDir, 'live-monitor-mode.json');
      fs.writeFileSync(target, JSON.stringify({ enabled: true }), 'utf8');
      expect(readLiveMonitorMode({ notesDir })).toEqual({ enabled: true });

      fs.writeFileSync(target, JSON.stringify({ enabled: false }), 'utf8');
      expect(readLiveMonitorMode({ notesDir })).toEqual({ enabled: false });
    });

    test('fails safely to default { enabled: false } on malformed JSON or invalid schema', () => {
      const target = path.join(notesDir, 'live-monitor-mode.json');

      fs.writeFileSync(target, '{ not json', 'utf8');
      expect(readLiveMonitorMode({ notesDir })).toEqual({ enabled: false });

      fs.writeFileSync(target, JSON.stringify(['array']), 'utf8');
      expect(readLiveMonitorMode({ notesDir })).toEqual({ enabled: false });

      fs.writeFileSync(target, JSON.stringify(null), 'utf8');
      expect(readLiveMonitorMode({ notesDir })).toEqual({ enabled: false });

      fs.writeFileSync(target, JSON.stringify({ enabled: 'true' }), 'utf8');
      expect(readLiveMonitorMode({ notesDir })).toEqual({ enabled: false });

      fs.writeFileSync(target, JSON.stringify({ enabled: 1 }), 'utf8');
      expect(readLiveMonitorMode({ notesDir })).toEqual({ enabled: false });

      fs.writeFileSync(target, JSON.stringify({}), 'utf8');
      expect(readLiveMonitorMode({ notesDir })).toEqual({ enabled: false });
    });
  });

  describe('writeLiveMonitorMode', () => {
    test('writes boolean enabled atomically with mode 0600', () => {
      const result = writeLiveMonitorMode({ notesDir, enabled: true });
      expect(result).toEqual({ enabled: true });

      const target = path.join(notesDir, 'live-monitor-mode.json');
      const stat = fs.lstatSync(target);
      expect(stat.isFile()).toBe(true);
      expect(stat.mode & 0o777).toBe(0o600);

      const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
      expect(parsed).toEqual({ enabled: true });
      expect(readLiveMonitorMode({ notesDir })).toEqual({ enabled: true });

      // Round-trip to false
      const resultFalse = writeLiveMonitorMode({ notesDir, enabled: false });
      expect(resultFalse).toEqual({ enabled: false });
      expect(readLiveMonitorMode({ notesDir })).toEqual({ enabled: false });
    });

    test('creates parent directory if missing', () => {
      const subNotesDir = path.join(notesDir, 'nested', 'deep');
      const result = writeLiveMonitorMode({ notesDir: subNotesDir, enabled: true });
      expect(result).toEqual({ enabled: true });
      expect(readLiveMonitorMode({ notesDir: subNotesDir })).toEqual({ enabled: true });
    });

    test('rejects non-boolean enabled with LIVE_MONITOR_MODE_INVALID', () => {
      expect(() => writeLiveMonitorMode()).toThrow(
        expect.objectContaining({ code: 'LIVE_MONITOR_MODE_INVALID' })
      );
      expect(() => writeLiveMonitorMode({ notesDir, enabled: 'true' })).toThrow(
        expect.objectContaining({ code: 'LIVE_MONITOR_MODE_INVALID' })
      );
      expect(() => writeLiveMonitorMode({ notesDir, enabled: 1 })).toThrow(
        expect.objectContaining({ code: 'LIVE_MONITOR_MODE_INVALID' })
      );
      expect(() => writeLiveMonitorMode({ notesDir, enabled: null })).toThrow(
        expect.objectContaining({ code: 'LIVE_MONITOR_MODE_INVALID' })
      );
      expect(() => writeLiveMonitorMode({ notesDir, enabled: undefined })).toThrow(
        expect.objectContaining({ code: 'LIVE_MONITOR_MODE_INVALID' })
      );
    });

    test('writes with custom fs and path implementations', () => {
      const customPathResult = writeLiveMonitorMode({ notesDir, enabled: true, fs, path });
      expect(customPathResult).toEqual({ enabled: true });
    });

    test('cleans up temp file if rename fails', () => {
      let tempCreated = null;
      const failingFs = {
        ...fs,
        writeFileSync: (f, ...args) => {
          if (String(f).includes('.tmp')) tempCreated = f;
          return fs.writeFileSync(f, ...args);
        },
        renameSync: () => {
          const err = new Error('EIO rename');
          err.code = 'EIO';
          throw err;
        }
      };

      expect(() => writeLiveMonitorMode({
        notesDir,
        enabled: true,
        fs: failingFs
      })).toThrow(expect.objectContaining({ code: 'LIVE_MONITOR_MODE_WRITE_FAILED' }));

      if (tempCreated) {
        expect(fs.existsSync(tempCreated)).toBe(false);
      }
    });
  });
});
