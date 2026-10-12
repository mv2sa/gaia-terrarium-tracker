'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { scanLimits, scanObservations, DEFAULT_LIMITS } = require('../lib/resident-note-scan');

const roots = [];
afterEach(() => {
  jest.restoreAllMocks();
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-scan-'));
  roots.push(dir);
  return dir;
}

const id = n => `123e4567-e89b-42d3-a456-${String(n).padStart(12, '0')}`;

describe('resident-note-scan', () => {
  describe('scanLimits', () => {
    test('returns default limits when no custom limits passed', () => {
      const limits = scanLimits();
      expect(limits).toEqual(DEFAULT_LIMITS);
    });

    test('accepts valid custom limits', () => {
      const limits = scanLimits({ maxEntries: 50, maxLineBytes: 2048 });
      expect(limits.maxEntries).toBe(50);
      expect(limits.maxLineBytes).toBe(2048);
    });

    test('rejects non-integer or < 1 limits', () => {
      expect(() => scanLimits({ maxEntries: 0 })).toThrow('NOTE_SCAN_LIMIT');
      expect(() => scanLimits({ maxLineBytes: -1 })).toThrow('NOTE_SCAN_LIMIT');
      expect(() => scanLimits({ maxScanMs: '500' })).toThrow('NOTE_SCAN_LIMIT');
    });
  });

  describe('scanObservations', () => {
    test('returns empty if observationsDir is falsy or not a string', async () => {
      const emptyResult = { rows: [], skippedLines: 0, skippedLinesByDate: new Map(), fileIdentities: new Map(), generalNotesByDate: new Map() };
      expect(await scanObservations({ fs, observationsDir: null })).toEqual(emptyResult);
      expect(await scanObservations({ fs, observationsDir: '' })).toEqual(emptyResult);
      expect(await scanObservations({ fs, observationsDir: 123 })).toEqual(emptyResult);
    });

    test('returns empty when observations directory does not exist (ENOENT)', async () => {
      const dir = path.join(tempDir(), 'nonexistent');
      const res = await scanObservations({ fs, observationsDir: dir });
      expect(res).toEqual({ rows: [], skippedLines: 0, skippedLinesByDate: new Map(), fileIdentities: new Map(), generalNotesByDate: new Map() });
    });

    test('throws NOTE_HISTORY_UNAVAILABLE on non-ENOENT opendir error', async () => {
      const mockFs = {
        promises: {
          opendir: jest.fn().mockRejectedValue(Object.assign(new Error('EACCES'), { code: 'EACCES' }))
        }
      };
      await expect(scanObservations({ fs: mockFs, observationsDir: '/some/dir' }))
        .rejects.toThrow('NOTE_HISTORY_UNAVAILABLE');
    });

    test('throws NOTE_HISTORY_UNAVAILABLE if dir.read throws', async () => {
      const dir = tempDir();
      const mockFs = {
        promises: {
          opendir: jest.fn().mockResolvedValue({
            read: jest.fn().mockRejectedValue(new Error('EIO')),
            close: jest.fn().mockResolvedValue()
          })
        }
      };
      await expect(scanObservations({ fs: mockFs, observationsDir: dir }))
        .rejects.toThrow('NOTE_HISTORY_UNAVAILABLE');
    });

    test('scans day files in chronological order and ignores non-matching or directory entries', async () => {
      const dir = tempDir();
      fs.mkdirSync(path.join(dir, 'subfolder'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'ignored.txt'), 'hello\n');
      fs.writeFileSync(path.join(dir, '2026-08-02-observations.jsonl'), JSON.stringify({
        type: 'resident_note', version: 1, note_id: id(2), revision_id: id(2), note: 'Second'
      }) + '\n');
      fs.writeFileSync(path.join(dir, '2026-08-01-observations.jsonl'), JSON.stringify({
        type: 'resident_note', version: 1, note_id: id(1), revision_id: id(1), note: 'First'
      }) + '\n');

      const logger = { debug: jest.fn() };
      const res = await scanObservations({ fs, observationsDir: dir, logger });
      expect(res.skippedLines).toBe(0);
      expect(res.rows).toHaveLength(2);
      expect(res.rows[0].note_id).toBe(id(1));
      expect(res.rows[0]._fileDate).toBe('2026-08-01');
      expect(res.rows[1].note_id).toBe(id(2));
      expect(res.rows[1]._fileDate).toBe('2026-08-02');
      expect(logger.debug).toHaveBeenCalledWith(
        'Resident note scan completed',
        expect.objectContaining({ rowCount: 2 })
      );
    });

    test('supports string-based opendir entries', async () => {
      const dir = tempDir();
      fs.writeFileSync(path.join(dir, '2026-08-01-observations.jsonl'), JSON.stringify({
        type: 'resident_note', version: 1, note_id: id(1), revision_id: id(1), note: 'First'
      }) + '\n');
      let done = false;
      const mockFs = {
        promises: {
          opendir: jest.fn().mockResolvedValue({
            read: jest.fn().mockImplementation(async () => {
              if (done) return null;
              done = true;
              return '2026-08-01-observations.jsonl';
            }),
            close: jest.fn().mockResolvedValue()
          }),
          open: fs.promises.open.bind(fs.promises)
        }
      };
      const res = await scanObservations({ fs: mockFs, observationsDir: dir });
      expect(res.rows).toHaveLength(1);
    });

    test('handles lines with and without trailing newline and parses candidate lines correctly', async () => {
      const dir = tempDir();
      const content = [
        'unrelated row without keywords',
        JSON.stringify({ type: 'caretaker_note', note: 'general note' }),
        JSON.stringify({ type: 'resident_note', version: 1, note_id: id(1), note: 'Line 1' }),
        'resident_note bad json line',
        JSON.stringify({ type: 'resident_note', version: 1, note: 'unassignable' })
      ].join('\n') + '\n' + JSON.stringify({ type: 'resident_note', version: 1, note_id: id(2), note: 'Trailing line without LF' });

      fs.writeFileSync(path.join(dir, '2026-08-01-observations.jsonl'), content);

      const res = await scanObservations({ fs, observationsDir: dir });
      expect(res.rows).toHaveLength(2);
      expect(res.rows[0].note).toBe('Line 1');
      expect(res.rows[1].note).toBe('Trailing line without LF');
      // 1 parse error + 1 unassignable row = 2 skippedLines
      expect(res.skippedLines).toBe(2);
    });

    test('enforces maxEntries limit during directory enumeration', async () => {
      const dir = tempDir();
      for (let i = 1; i <= 5; i++) {
        fs.writeFileSync(path.join(dir, `2026-08-0${i}-observations.jsonl`), '');
      }
      await expect(scanObservations({ fs, observationsDir: dir, limits: { maxEntries: 3 } }))
        .rejects.toThrow('NOTE_SCAN_LIMIT');
    });

    test('enforces maxScanMs timeout during directory enumeration and chunk reads', async () => {
      const dir = tempDir();
      fs.writeFileSync(path.join(dir, '2026-08-01-observations.jsonl'), 'line\n');

      let time = 1000;
      const now = () => {
        time += 500;
        return time;
      };
      await expect(scanObservations({ fs, observationsDir: dir, limits: { maxScanMs: 100 }, now }))
        .rejects.toThrow('NOTE_SCAN_LIMIT');
    });

    test('throws NOTE_HISTORY_UNAVAILABLE if an enumerated file disappears mid-scan', async () => {
      const dir = tempDir();
      fs.writeFileSync(path.join(dir, '2026-08-01-observations.jsonl'), 'note\n');
      const realOpen = fs.promises.open.bind(fs.promises);
      const mockFs = {
        promises: {
          opendir: fs.promises.opendir.bind(fs.promises),
          open: jest.fn().mockImplementation(async (filePath, flag) => {
            if (filePath.includes('2026-08-01')) {
              throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
            }
            return realOpen(filePath, flag);
          })
        }
      };
      await expect(scanObservations({ fs: mockFs, observationsDir: dir }))
        .rejects.toThrow('NOTE_HISTORY_UNAVAILABLE');
    });

    test('throws NOTE_HISTORY_UNAVAILABLE if fs.promises.open is not available', async () => {
      const dir = tempDir();
      fs.writeFileSync(path.join(dir, '2026-08-01-observations.jsonl'), 'note\n');
      const mockFs = {
        promises: {
          opendir: fs.promises.opendir.bind(fs.promises)
        }
      };
      await expect(scanObservations({ fs: mockFs, observationsDir: dir }))
        .rejects.toThrow('NOTE_HISTORY_UNAVAILABLE');
    });

    test('throws NOTE_HISTORY_UNAVAILABLE if file read throws mid-stream', async () => {
      const dir = tempDir();
      fs.writeFileSync(path.join(dir, '2026-08-01-observations.jsonl'), 'line\n');
      const mockFs = {
        promises: {
          opendir: fs.promises.opendir.bind(fs.promises),
          open: async () => ({
            stat: async () => ({ isFile: () => true, nlink: 1, size: 5 }),
            read: jest.fn().mockRejectedValue(new Error('EIO')),
            close: jest.fn().mockResolvedValue()
          })
        }
      };
      await expect(scanObservations({ fs: mockFs, observationsDir: dir }))
        .rejects.toThrow('NOTE_HISTORY_UNAVAILABLE');
    });

    test('throws NOTE_HISTORY_UNAVAILABLE if handle.stat throws', async () => {
      const dir = tempDir();
      fs.writeFileSync(path.join(dir, '2026-08-01-observations.jsonl'), 'line\n');
      const realOpen = fs.promises.open.bind(fs.promises);
      const mockFs = {
        ...fs,
        promises: {
          ...fs.promises,
          open: async (p, flags) => {
            const handle = await realOpen(p, flags);
            return {
              stat: jest.fn().mockRejectedValue(new Error('EIO')),
              close: handle.close.bind(handle),
              read: handle.read.bind(handle)
            };
          }
        }
      };
      await expect(scanObservations({ fs: mockFs, observationsDir: dir }))
        .rejects.toThrow('NOTE_HISTORY_UNAVAILABLE');
    });

    test('throws NOTE_HISTORY_UNAVAILABLE if EOF probe read throws', async () => {
      const dir = tempDir();
      fs.writeFileSync(path.join(dir, '2026-08-01-observations.jsonl'), 'content\n');
      const realOpen = fs.promises.open.bind(fs.promises);
      let call = 0;
      const mockFs = {
        ...fs,
        promises: {
          ...fs.promises,
          open: async (p, flags) => {
            const handle = await realOpen(p, flags);
            return {
              stat: handle.stat.bind(handle),
              close: handle.close.bind(handle),
              read: async (buf, offset, length, pos) => {
                call++;
                if (call > 1) throw new Error('EIO on probe');
                return handle.read(buf, offset, length, pos);
              }
            };
          }
        }
      };
      await expect(scanObservations({ fs: mockFs, observationsDir: dir }))
        .rejects.toThrow('NOTE_HISTORY_UNAVAILABLE');
    });

    test('enforces maxLogBytes limit', async () => {
      const dir = tempDir();
      fs.writeFileSync(path.join(dir, '2026-08-01-observations.jsonl'), 'a'.repeat(200) + '\n');
      await expect(scanObservations({ fs, observationsDir: dir, limits: { maxLogBytes: 50 } }))
        .rejects.toThrow('NOTE_SCAN_LIMIT');
    });

    test('enforces maxLineBytes limit on newline-terminated and trailing lines', async () => {
      const dir = tempDir();
      fs.writeFileSync(path.join(dir, '2026-08-01-observations.jsonl'), 'a'.repeat(100) + '\n');
      await expect(scanObservations({ fs, observationsDir: dir, limits: { maxLineBytes: 50 } }))
        .rejects.toThrow('NOTE_SCAN_LIMIT');

      const dir2 = tempDir();
      fs.writeFileSync(path.join(dir2, '2026-08-01-observations.jsonl'), 'a'.repeat(100)); // No trailing LF
      await expect(scanObservations({ fs, observationsDir: dir2, limits: { maxLineBytes: 50 } }))
        .rejects.toThrow('NOTE_SCAN_LIMIT');
    });

    test('enforces maxScannedLines limit', async () => {
      const dir = tempDir();
      fs.writeFileSync(path.join(dir, '2026-08-01-observations.jsonl'), 'line1\nline2\nline3\n');
      await expect(scanObservations({ fs, observationsDir: dir, limits: { maxScannedLines: 2 } }))
        .rejects.toThrow('NOTE_SCAN_LIMIT');

      const dir2 = tempDir();
      fs.writeFileSync(path.join(dir2, '2026-08-01-observations.jsonl'), 'line1\nline2'); // second line trailing
      await expect(scanObservations({ fs, observationsDir: dir2, limits: { maxScannedLines: 1 } }))
        .rejects.toThrow('NOTE_SCAN_LIMIT');
    });

    test('yields in batches of batchSize', async () => {
      const dir = tempDir();
      const lines = Array.from({ length: 10 }, (_, i) => `line ${i}`).join('\n') + '\n';
      fs.writeFileSync(path.join(dir, '2026-08-01-observations.jsonl'), lines);

      const res = await scanObservations({ fs, observationsDir: dir, limits: { batchSize: 3 } });
      expect(res.rows).toEqual([]);
    });

    test('handles candidate line with error in carry buffer without trailing newline', async () => {
      const dir = tempDir();
      fs.writeFileSync(path.join(dir, '2026-08-01-observations.jsonl'), 'resident_note invalid json');
      const res = await scanObservations({ fs, observationsDir: dir });
      expect(res.skippedLines).toBe(1);
    });

    test('handles non-candidate trailing line in carry buffer', async () => {
      const dir = tempDir();
      fs.writeFileSync(path.join(dir, '2026-08-01-observations.jsonl'), 'plain trailing text');
      const res = await scanObservations({ fs, observationsDir: dir });
      expect(res.rows).toEqual([]);
      expect(res.skippedLines).toBe(0);
    });

    test('handles valid resident note trailing line in carry buffer', async () => {
      const dir = tempDir();
      const validRow = JSON.stringify({ type: 'resident_note', version: 1, note_id: id(1), note: 'Valid trailing note' });
      fs.writeFileSync(path.join(dir, '2026-08-01-observations.jsonl'), validRow); // No trailing newline
      const res = await scanObservations({ fs, observationsDir: dir });
      expect(res.rows).toHaveLength(1);
      expect(res.rows[0].note_id).toBe(id(1));
    });

    test('handles multi-chunk buffer concatenation across large reads', async () => {
      const dir = tempDir();
      // Write content larger than 64 KiB
      const targetNote = JSON.stringify({ type: 'resident_note', version: 1, note_id: id(1), note: 'Multi-chunk test' });
      const padding = 'x'.repeat(70000) + '\n';
      fs.writeFileSync(path.join(dir, '2026-08-01-observations.jsonl'), padding + targetNote + '\n');

      const res = await scanObservations({ fs, observationsDir: dir });
      expect(res.rows).toHaveLength(1);
      expect(res.rows[0].note_id).toBe(id(1));
    });

    test('enforces maxScanMs timeout inside chunk read loop', async () => {
      const dir = tempDir();
      fs.writeFileSync(path.join(dir, '2026-08-01-observations.jsonl'), 'line1\nline2\n');
      let calls = 0;
      let time = 1000;
      const now = () => {
        calls++;
        if (calls > 4) time += 50000;
        return time;
      };
      await expect(scanObservations({ fs, observationsDir: dir, limits: { maxScanMs: 1000 }, now }))
        .rejects.toThrow('NOTE_SCAN_LIMIT');
    });

    test('enforces maxScanMs timeout and maxScannedLines on trailing line in carry', async () => {
      const dir = tempDir();
      fs.writeFileSync(path.join(dir, '2026-08-01-observations.jsonl'), 'trailing');

      // maxScannedLines on trailing line
      await expect(scanObservations({ fs, observationsDir: dir, limits: { maxScannedLines: 0 } }))
        .rejects.toThrow('NOTE_SCAN_LIMIT');

      // timeout on trailing line
      let time = 1000;
      let callCount = 0;
      const now = () => {
        callCount++;
        if (callCount > 3) time += 100000;
        return time;
      };
      await expect(scanObservations({ fs, observationsDir: dir, limits: { maxScanMs: 1000 }, now }))
        .rejects.toThrow('NOTE_SCAN_LIMIT');
    });

    test('ignores non-file dirents and handles fd.close error gracefully', async () => {
      const dir = tempDir();
      fs.writeFileSync(path.join(dir, '2026-08-01-observations.jsonl'), 'line\n');
      const realOpen = fs.promises.open.bind(fs.promises);
      const entries = [
        { name: '2026-08-01-observations.jsonl', isFile: () => true },
        { name: '2026-08-02-observations.jsonl', isFile: () => false }
      ];
      let idx = 0;
      const mockFs = {
        promises: {
          opendir: async () => ({
            read: async () => (idx < entries.length ? entries[idx++] : null),
            close: async () => {}
          }),
          open: async (filePath, flags) => {
            const handle = await realOpen(filePath, flags);
            return {
              stat: handle.stat.bind(handle),
              read: handle.read.bind(handle),
              close: async () => {
                await handle.close();
                throw new Error('close error');
              }
            };
          }
        }
      };

      const res = await scanObservations({ fs: mockFs, observationsDir: dir });
      expect(res.rows).toEqual([]);
    });

    test('safe-open consistency: throws NOTE_HISTORY_UNAVAILABLE if file is replaced between open and lstat', async () => {
      const dir = tempDir();
      const filePath = path.join(dir, '2026-08-01-observations.jsonl');
      fs.writeFileSync(filePath, 'line\n');

      const realLstat = fs.promises.lstat.bind(fs.promises);
      const mockFs = {
        ...fs,
        promises: {
          ...fs.promises,
          lstat: async p => {
            const stat = await realLstat(p);
            return { ...stat, ino: stat.ino + 999999, isSymbolicLink: () => false };
          }
        }
      };

      await expect(scanObservations({ fs: mockFs, observationsDir: dir }))
        .rejects.toThrow('NOTE_HISTORY_UNAVAILABLE');
    });

    test('safe-open consistency: throws NOTE_HISTORY_UNAVAILABLE if file is truncated while reading', async () => {
      const dir = tempDir();
      const filePath = path.join(dir, '2026-08-01-observations.jsonl');
      fs.writeFileSync(filePath, 'some longer text here\n');

      const realOpen = fs.promises.open.bind(fs.promises);
      const mockFs = {
        ...fs,
        promises: {
          ...fs.promises,
          open: async (p, flags) => {
            const handle = await realOpen(p, flags);
            return {
              stat: handle.stat.bind(handle),
              close: handle.close.bind(handle),
              read: async (buf, offset, length, pos) => {
                // simulate truncated file by returning 0 bytes before initialSize is met
                return { bytesRead: 0, buffer: buf };
              }
            };
          }
        }
      };

      await expect(scanObservations({ fs: mockFs, observationsDir: dir }))
        .rejects.toThrow('NOTE_HISTORY_UNAVAILABLE');
    });

    test('safe-open consistency: throws NOTE_HISTORY_UNAVAILABLE if file grows after open (EOF probe or postStat)', async () => {
      const dir = tempDir();
      const filePath = path.join(dir, '2026-08-01-observations.jsonl');
      fs.writeFileSync(filePath, 'content\n');

      const realOpen = fs.promises.open.bind(fs.promises);
      let readCount = 0;
      const mockFs = {
        ...fs,
        promises: {
          ...fs.promises,
          open: async (p, flags) => {
            const handle = await realOpen(p, flags);
            return {
              stat: handle.stat.bind(handle),
              close: handle.close.bind(handle),
              read: async (buf, offset, length, pos) => {
                readCount++;
                if (readCount === 1) {
                  // normal read of initialSize
                  return handle.read(buf, offset, length, pos);
                }
                // EOF probe read returns 1 byte (grown file)
                buf[0] = 0x20;
                return { bytesRead: 1, buffer: buf };
              }
            };
          }
        }
      };

      await expect(scanObservations({ fs: mockFs, observationsDir: dir }))
        .rejects.toThrow('NOTE_HISTORY_UNAVAILABLE');

      // Test postStat size mismatch
      const mockFs2 = {
        ...fs,
        promises: {
          ...fs.promises,
          open: async (p, flags) => {
            const handle = await realOpen(p, flags);
            let statCalls = 0;
            return {
              stat: async () => {
                statCalls++;
                const s = await handle.stat();
                return { ...s, size: statCalls > 1 ? s.size + 10 : s.size, isFile: () => true };
              },
              close: handle.close.bind(handle),
              read: handle.read.bind(handle)
            };
          }
        }
      };

      await expect(scanObservations({ fs: mockFs2, observationsDir: dir }))
        .rejects.toThrow('NOTE_HISTORY_UNAVAILABLE');

      // Test postStat identity mismatch (mtimeMs, dev, ino, ctimeMs)
      const mockFsPostStat = {
        ...fs,
        promises: {
          ...fs.promises,
          open: async (p, flags) => {
            const handle = await realOpen(p, flags);
            let statCalls = 0;
            return {
              stat: async () => {
                statCalls++;
                const s = await handle.stat();
                return { ...s, mtimeMs: statCalls > 1 ? s.mtimeMs + 1000 : s.mtimeMs, isFile: () => true };
              },
              close: handle.close.bind(handle),
              read: handle.read.bind(handle)
            };
          }
        }
      };
      await expect(scanObservations({ fs: mockFsPostStat, observationsDir: dir }))
        .rejects.toThrow('NOTE_HISTORY_UNAVAILABLE');

      // Test growth between post-read fstat and path lstat
      const realLstat = fs.promises.lstat.bind(fs.promises);
      const mockFsGrownLstat = {
        ...fs,
        promises: {
          ...fs.promises,
          lstat: async p => {
            const s = await realLstat(p);
            return { ...s, size: s.size + 20, isSymbolicLink: () => false };
          }
        }
      };
      await expect(scanObservations({ fs: mockFsGrownLstat, observationsDir: dir }))
        .rejects.toThrow('NOTE_HISTORY_UNAVAILABLE');

      // Test same-size overwrite (mtimeMs or ctimeMs change) on path lstat
      const mockFsMtimeLstat = {
        ...fs,
        promises: {
          ...fs.promises,
          lstat: async p => {
            const s = await realLstat(p);
            return { ...s, mtimeMs: s.mtimeMs + 5000, isSymbolicLink: () => false };
          }
        }
      };
      await expect(scanObservations({ fs: mockFsMtimeLstat, observationsDir: dir }))
        .rejects.toThrow('NOTE_HISTORY_UNAVAILABLE');

      const mockFsCtimeLstat = {
        ...fs,
        promises: {
          ...fs.promises,
          lstat: async p => {
            const s = await realLstat(p);
            return { ...s, ctimeMs: s.ctimeMs + 5000, isSymbolicLink: () => false };
          }
        }
      };
      await expect(scanObservations({ fs: mockFsCtimeLstat, observationsDir: dir }))
        .rejects.toThrow('NOTE_HISTORY_UNAVAILABLE');
    });

    test('safe-open consistency: throws NOTE_HISTORY_UNAVAILABLE if file is unlinked after open or has nlink !== 1', async () => {
      const dir = tempDir();
      const filePath = path.join(dir, '2026-08-01-observations.jsonl');
      fs.writeFileSync(filePath, 'text\n');

      // 1. nlink !== 1 at fstat
      const realOpen = fs.promises.open.bind(fs.promises);
      const mockFs = {
        ...fs,
        promises: {
          ...fs.promises,
          open: async (p, flags) => {
            const handle = await realOpen(p, flags);
            return {
              stat: async () => {
                const s = await handle.stat();
                return { ...s, nlink: 0, isFile: () => true };
              },
              close: handle.close.bind(handle),
              read: handle.read.bind(handle)
            };
          }
        }
      };
      await expect(scanObservations({ fs: mockFs, observationsDir: dir }))
        .rejects.toThrow('NOTE_HISTORY_UNAVAILABLE');

      // 2. unlinked after open: lstat throws ENOENT
      const mockFs2 = {
        ...fs,
        promises: {
          ...fs.promises,
          lstat: async () => {
            throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
          }
        }
      };
      await expect(scanObservations({ fs: mockFs2, observationsDir: dir }))
        .rejects.toThrow('NOTE_HISTORY_UNAVAILABLE');
    });

    test('safe-open consistency: throws NOTE_HISTORY_UNAVAILABLE for symlinked day file', async () => {
      const dir = tempDir();
      const targetPath = path.join(dir, 'target.jsonl');
      fs.writeFileSync(targetPath, 'target content\n');
      const linkPath = path.join(dir, '2026-08-01-observations.jsonl');
      fs.symlinkSync(targetPath, linkPath);

      // A symlinked day file opened with O_NOFOLLOW fails open, or lstat detects isSymbolicLink
      await expect(scanObservations({ fs, observationsDir: dir }))
        .rejects.toThrow('NOTE_HISTORY_UNAVAILABLE');
    });

    test('bounded enumeration: proves yielding during directory enumeration and line scanning with injected yieldTick hook', async () => {
      const dir = tempDir();
      // Create 5 day files
      for (let i = 1; i <= 5; i++) {
        const lines = Array.from({ length: 6 }, (_, j) => `line ${j}`).join('\n') + '\n';
        fs.writeFileSync(path.join(dir, `2026-08-0${i}-observations.jsonl`), lines);
      }

      let yieldCalls = 0;
      const yieldTick = jest.fn(async () => {
        yieldCalls++;
      });

      // With batchSize = 2:
      // 5 directory entries: yields at 2, 4 -> 2 yields during enumeration
      // 5 files * 6 lines = 30 lines: yields every 2 lines -> 15 yields during line scanning
      const res = await scanObservations({
        fs,
        observationsDir: dir,
        limits: { batchSize: 2 },
        yieldTick
      });

      expect(res.rows).toEqual([]);
      expect(yieldTick).toHaveBeenCalled();
      expect(yieldCalls).toBe(17); // 2 from entries + 15 from lines
    });

    test('bounded enumeration: deadline is checked after every await including the last', async () => {
      const dir = tempDir();
      fs.writeFileSync(path.join(dir, '2026-08-01-observations.jsonl'), 'line\n');

      let time = 1000;
      let tickCount = 0;
      const now = () => {
        tickCount++;
        // Exceed maxScanMs after a later await
        if (tickCount >= 6) time += 50000;
        return time;
      };

      await expect(scanObservations({ fs, observationsDir: dir, limits: { maxScanMs: 100 }, now }))
        .rejects.toThrow('NOTE_SCAN_LIMIT');
    });
  });
});
