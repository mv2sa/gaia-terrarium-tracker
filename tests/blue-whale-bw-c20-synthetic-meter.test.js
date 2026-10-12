'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const {
  isWithinBoundary,
  parseStraceOutput,
  parseGnuTimeOutput,
  calibrateStraceProbe,
  readProcIo,
  NodeExecutionMeter
} = require('../tools/blue-whale/bw-c20-synthetic-evaluation/meter');

describe('BW-C20 Synthetic Evaluation - Meter Module', () => {
  let testScratchDir;
  const baseTmp = os.tmpdir();

  beforeEach(() => {
    testScratchDir = fs.mkdtempSync(path.join(baseTmp, 'bw-c20-meter-'));
    expect(path.dirname(testScratchDir)).toBe(path.resolve(os.tmpdir()));
  });

  afterEach(() => {
    if (testScratchDir && fs.existsSync(testScratchDir)) {
      fs.rmSync(testScratchDir, { recursive: true, force: true });
    }
  });

  describe('isWithinBoundary', () => {
    test('matches exact root path', () => {
      expect(isWithinBoundary('/tmp/opencode/scratch', '/tmp/opencode/scratch')).toBe(true);
    });

    test('matches nested child files and subdirectories', () => {
      expect(isWithinBoundary('/tmp/opencode/scratch/app/data.json', '/tmp/opencode/scratch')).toBe(true);
      expect(isWithinBoundary('/tmp/opencode/scratch/sub/dir/nested.bin', '/tmp/opencode/scratch/sub')).toBe(true);
    });

    test('rejects neighbor prefixes (e.g. /tmp/root2 must not match /tmp/root)', () => {
      expect(isWithinBoundary('/tmp/opencode/scratch2/file.txt', '/tmp/opencode/scratch')).toBe(false);
      expect(isWithinBoundary('/tmp/scratch-other/file.txt', '/tmp/scratch')).toBe(false);
    });

    test('returns false for null, undefined or empty boundaries', () => {
      expect(isWithinBoundary(null, '/tmp/root')).toBe(false);
      expect(isWithinBoundary('/tmp/file', null)).toBe(false);
      expect(isWithinBoundary('', '')).toBe(false);
    });
  });

  describe('parseStraceOutput status and parsing robustness', () => {
    test('parses pread64 with ellipsis and offset correctly with COMPLETE status', () => {
      const trace = '2212087 pread64(20</tmp/source/input.bin>, ""..., 8, 0) = 8\n';
      const parsed = parseStraceOutput(trace, { sourceBoundary: '/tmp/source' });
      expect(parsed.status).toBe('COMPLETE');
      expect(parsed.source_reads_bytes).toBe(8);
      expect(parsed.source_reads_count).toBe(1);
    });

    test('parses standard sequential read with PID', () => {
      const trace = '2212087 read(20</tmp/source/input.bin>, ""..., 34) = 34\n';
      const parsed = parseStraceOutput(trace, { sourceBoundary: '/tmp/source' });
      expect(parsed.status).toBe('COMPLETE');
      expect(parsed.source_reads_bytes).toBe(34);
      expect(parsed.source_reads_count).toBe(1);
    });

    test('strips (deleted) suffix from file descriptor paths', () => {
      const trace = 'read(15</tmp/staging/tempfile.db (deleted)>, ""..., 1024) = 1024\n';
      const parsed = parseStraceOutput(trace, { stagingBoundary: '/tmp/staging' });
      expect(parsed.status).toBe('COMPLETE');
      expect(parsed.staging_reads_bytes).toBe(1024);
      expect(parsed.staging_reads_count).toBe(1);
    });

    test('handles write and pwrite64 to staging boundary', () => {
      const trace = [
        'write(22</tmp/staging/chunk.bin>, ""..., 512) = 512',
        'pwrite64(22</tmp/staging/chunk.bin>, ""..., 256, 512) = 256'
      ].join('\n');
      const parsed = parseStraceOutput(trace, { stagingBoundary: '/tmp/staging' });
      expect(parsed.status).toBe('COMPLETE');
      expect(parsed.staging_writes_bytes).toBe(768);
      expect(parsed.staging_writes_count).toBe(2);
    });

    test('reconstructs unfinished calls followed by resumed calls across threads/PIDs', () => {
      const trace = [
        '1001 pread64(30</tmp/source/doc.json>, <unfinished ...>',
        '1002 write(31</tmp/staging/out.txt>, ""..., 100) = 100',
        '1001 <... pread64 resumed> ""..., 128, 0) = 128'
      ].join('\n');
      const parsed = parseStraceOutput(trace, {
        sourceBoundary: '/tmp/source',
        stagingBoundary: '/tmp/staging'
      });
      expect(parsed.status).toBe('COMPLETE');
      expect(parsed.source_reads_bytes).toBe(128);
      expect(parsed.staging_writes_bytes).toBe(100);
      expect(parsed.unresolved_resumed).toBe(0);
      expect(parsed.unfinished_remaining).toBe(0);
    });

    test('marks status INCOMPLETE when unfinished calls remain unresumed at EOF', () => {
      const trace = [
        '1001 pread64(30</tmp/source/doc.json>, <unfinished ...>',
        '1002 write(31</tmp/staging/out.txt>, ""..., 100) = 100'
      ].join('\n');
      const parsed = parseStraceOutput(trace, { sourceBoundary: '/tmp/source' });
      expect(parsed.status).toBe('INCOMPLETE');
      expect(parsed.unfinished_remaining).toBe(1);
    });

    test('marks status INCOMPLETE when resumed call has no prior pending call', () => {
      const trace = '1001 <... pread64 resumed> ""..., 128, 0) = 128\n';
      const parsed = parseStraceOutput(trace, { sourceBoundary: '/tmp/source' });
      expect(parsed.status).toBe('INCOMPLETE');
      expect(parsed.unresolved_resumed).toBe(1);
    });

    test('marks status UNAVAILABLE on empty trace', () => {
      expect(parseStraceOutput('').status).toBe('UNAVAILABLE');
      expect(parseStraceOutput(null).status).toBe('UNAVAILABLE');
    });

    test('separates source, staging, and startup metadata calls', () => {
      const trace = [
        'openat(AT_FDCWD, "/tmp/source/data.json", O_RDONLY) = 3',
        'newfstatat(AT_FDCWD, "/tmp/staging/chunk.bin", {st_mode=S_IFREG|0600}, 0) = 0',
        'statx(AT_FDCWD, "/usr/lib/libc.so", AT_STATX_SYNC_AS_STAT, STATX_ALL, {...}) = 0'
      ].join('\n');
      const parsed = parseStraceOutput(trace, {
        sourceBoundary: '/tmp/source',
        stagingBoundary: '/tmp/staging'
      });
      expect(parsed.status).toBe('COMPLETE');
      expect(parsed.source_metadata_calls).toBe(1);
      expect(parsed.staging_metadata_calls).toBe(1);
      expect(parsed.startup_metadata_calls).toBe(1);
    });
  });

  describe('calibrateStraceProbe', () => {
    test('calibrates known-owned probe and verifies exactly 42 returned read bytes with COMPLETE status', async () => {
      const res = await calibrateStraceProbe(testScratchDir, { available: true,
        run: (_command, args) => {
          const output = args[args.indexOf('-o') + 1];
          const source = args[args.length - 1];
          fs.writeFileSync(output, `1 pread64(3<${source}>, ""..., 8, 0) = 8\n1 read(3<${source}>, ""..., 34) = 34\n`);
          return { status: 0, stderr: '' };
        }
      });
      expect(res.ok).toBe(true);
      expect(res.measuredReads).toBe(42);
      expect(res.status).toBe('COMPLETE');
    });
  });

  describe('parseGnuTimeOutput', () => {
    test('parses comma-separated elapsed, user, sys, and maxRSS', () => {
      const text = '1.25,0.85,0.40,45120\n';
      const parsed = parseGnuTimeOutput(text);
      expect(parsed.elapsed_s).toBe(1.25);
      expect(parsed.user_cpu_s).toBe(0.85);
      expect(parsed.sys_cpu_s).toBe(0.40);
      expect(parsed.max_rss_kb).toBe(45120);
    });

    test('rejects negative, non-finite, and malformed time values, returning null not fake zero', () => {
      expect(parseGnuTimeOutput('-1.0,0.5,0.2,1000').elapsed_s).toBeNull();
      expect(parseGnuTimeOutput('NaN,0.5,0.2,1000').elapsed_s).toBeNull();
      expect(parseGnuTimeOutput('Infinity,0.5,0.2,1000').elapsed_s).toBeNull();
      expect(parseGnuTimeOutput('invalid').elapsed_s).toBeNull();
      expect(parseGnuTimeOutput(null).elapsed_s).toBeNull();
    });
  });

  describe('readProcIo', () => {
    test('reads /proc/self/io if available or returns null without fake zeros', () => {
      const io = readProcIo('self');
      if (io) {
        expect(io.scope).toBe('process-wide-not-source-filtered');
        expect(io.cache_note).toBeDefined();
        if (io.rchar !== null) expect(io.rchar).toBeGreaterThanOrEqual(0);
      } else {
        expect(io).toBeNull();
      }
    });
  });

  describe('NodeExecutionMeter', () => {
    test('accurately tracks bytes passed to crypto.Hash.update', () => {
      const meter = new NodeExecutionMeter();
      meter.start();

      const hash1 = crypto.createHash('sha256');
      hash1.update(Buffer.alloc(100, 0x01));
      hash1.digest('hex');

      const hash2 = crypto.createHash('sha256');
      hash2.update('hello world', 'utf8'); // 11 bytes
      hash2.digest('hex');

      meter.stop();

      const metrics = meter.getMetrics();
      expect(metrics.hashed_bytes).toBe(111);
    });
  });
});
