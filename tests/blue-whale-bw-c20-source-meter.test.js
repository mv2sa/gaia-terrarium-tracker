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
  runInstrumentedProcess,
  NodeExecutionMeter,
  ALL_FILTERED_SYSCALLS
} = require('../tools/blue-whale/bw-c20-source-proof/meter');

describe('BW-C20 Source Proof - Meter Module Tests', () => {
  let scratchDir;

  beforeEach(() => {
    scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-meter-test-'));
  });

  afterEach(() => {
    if (scratchDir && fs.existsSync(scratchDir)) {
      fs.rmSync(scratchDir, { recursive: true, force: true });
    }
  });

  describe('isWithinBoundary', () => {
    test('matches exact root path and nested child files', () => {
      expect(isWithinBoundary('/tmp/source', '/tmp/source')).toBe(true);
      expect(isWithinBoundary('/tmp/source/data.bin', '/tmp/source')).toBe(true);
      expect(isWithinBoundary('/tmp/source/nested/sub/file.json', '/tmp/source')).toBe(true);
    });

    test('rejects prefix-sibling false positives', () => {
      expect(isWithinBoundary('/tmp/source2/data.bin', '/tmp/source')).toBe(false);
      expect(isWithinBoundary('/tmp/source-other/data.bin', '/tmp/source')).toBe(false);
      expect(isWithinBoundary('/tmp/source_backup/data.bin', '/tmp/source')).toBe(false);
    });

    test('supports boundary array correctly', () => {
      const boundaries = ['/tmp/source-app', '/tmp/source-media'];
      expect(isWithinBoundary('/tmp/source-app/file.json', boundaries)).toBe(true);
      expect(isWithinBoundary('/tmp/source-media/img.jpg', boundaries)).toBe(true);
      expect(isWithinBoundary('/tmp/source-other/doc.txt', boundaries)).toBe(false);
      expect(isWithinBoundary('/tmp/source-app2/file.json', boundaries)).toBe(false);
    });

    test('handles empty, null, or undefined boundaries safely', () => {
      expect(isWithinBoundary(null, '/tmp/source')).toBe(false);
      expect(isWithinBoundary('/tmp/source/file', null)).toBe(false);
      expect(isWithinBoundary(undefined, undefined)).toBe(false);
      expect(isWithinBoundary('', '')).toBe(false);
    });
  });

  describe('parseStraceOutput: syscall parsing & directionality', () => {
    const sourceDir = '/tmp/source-test';
    const stagingDir = '/tmp/staging-test';

    test('explicit readv on source boundary increases source_reads_bytes and source_reads_count', () => {
      const trace = `[pid 100] readv(3<${sourceDir}/data.bin>, [{"\\0", 64}], 1) = 64\n`;
      const parsed = parseStraceOutput(trace, { sourceBoundary: sourceDir });
      expect(parsed.status).toBe('COMPLETE');
      expect(parsed.source_reads_bytes).toBe(64);
      expect(parsed.source_reads_count).toBe(1);
    });

    test('sendfile direction: uses 2nd FD as source (inFD) and 1st FD as destination (outFD)', () => {
      const trace = [
        `[pid 100] sendfile(4<${stagingDir}/out.bin>, 3<${sourceDir}/in.bin>, [0], 1024) = 1024`,
        `[pid 100] sendfile64(4<${stagingDir}/out.bin>, 3<${sourceDir}/in.bin>, [1024], 512) = 512`
      ].join('\n');

      const parsed = parseStraceOutput(trace, {
        sourceBoundary: sourceDir,
        stagingBoundary: stagingDir
      });

      expect(parsed.status).toBe('COMPLETE');
      expect(parsed.source_reads_bytes).toBe(1536);
      expect(parsed.source_reads_count).toBe(2);
      expect(parsed.staging_writes_bytes).toBe(1536);
      expect(parsed.staging_writes_count).toBe(2);
    });

    test('copyFDroles: copy_file_range and splice use 1st FD as source (inFD) and 2nd FD as staging (outFD)', () => {
      const trace = [
        `[pid 100] copy_file_range(3<${sourceDir}/in.bin>, NULL, 4<${stagingDir}/out.bin>, NULL, 512, 0) = 512`,
        `[pid 100] splice(3<${sourceDir}/in.bin>, NULL, 4<${stagingDir}/out.bin>, NULL, 256, 0) = 256`
      ].join('\n');

      const parsed = parseStraceOutput(trace, {
        sourceBoundary: sourceDir,
        stagingBoundary: stagingDir
      });

      expect(parsed.status).toBe('COMPLETE');
      expect(parsed.source_reads_bytes).toBe(768);
      expect(parsed.source_reads_count).toBe(2);
      expect(parsed.staging_writes_bytes).toBe(768);
      expect(parsed.staging_writes_count).toBe(2);
    });

    test('mmapSourceINCOMPLETE: source-file mmap and mmap2 mark status INCOMPLETE and source_reads_bytes null', () => {
      const traceMmap = [
        `[pid 100] pread64(3<${sourceDir}/in.bin>, ""..., 100, 0) = 100`,
        `[pid 100] mmap(NULL, 4096, PROT_READ, MAP_SHARED, 3<${sourceDir}/in.bin>, 0) = 0x7f1000`
      ].join('\n');

      const parsedMmap = parseStraceOutput(traceMmap, { sourceBoundary: sourceDir });
      expect(parsedMmap.mmap_source_detected).toBe(true);
      expect(parsedMmap.status).toBe('INCOMPLETE');
      expect(parsedMmap.source_reads_bytes).toBeNull();

      const traceMmap2 = `[pid 100] mmap2(NULL, 4096, PROT_READ, MAP_SHARED, 3<${sourceDir}/in.bin>, 0) = 0x7f1000\n`;
      const parsedMmap2 = parseStraceOutput(traceMmap2, { sourceBoundary: sourceDir });
      expect(parsedMmap2.mmap_source_detected).toBe(true);
      expect(parsedMmap2.status).toBe('INCOMPLETE');
      expect(parsedMmap2.source_reads_bytes).toBeNull();
    });

    test('mmapunrelatedsafe: anonymous or non-source library mmap does not set INCOMPLETE', () => {
      const trace = [
        `[pid 100] read(3<${sourceDir}/data.bin>, ""..., 50) = 50`,
        `[pid 100] mmap(NULL, 8192, PROT_READ|PROT_EXEC, MAP_PRIVATE|MAP_DENYWRITE, 4</usr/lib/libc.so.6>, 0) = 0x7f2000`,
        `[pid 100] mmap(NULL, 4096, PROT_READ|PROT_WRITE, MAP_PRIVATE|MAP_ANONYMOUS, -1, 0) = 0x7f3000`
      ].join('\n');

      const parsed = parseStraceOutput(trace, { sourceBoundary: sourceDir });
      expect(parsed.mmap_source_detected).toBe(false);
      expect(parsed.status).toBe('COMPLETE');
      expect(parsed.source_reads_bytes).toBe(50);
    });

    test('injectparse failedENOSYS classic COMPLETEknown42: failed io_uring_setup (-1 ENOSYS) records failed attempt and maintains COMPLETE status with known reads', () => {
      const trace = [
        `[pid 100] io_uring_setup(256, {flags=IORING_SETUP_NO_SQARRAY}) = -1 ENOSYS (Function not implemented) (INJECTED)`,
        `[pid 100] pread64(3<${sourceDir}/data.bin>, ""..., 8, 0) = 8`,
        `[pid 100] read(3<${sourceDir}/data.bin>, ""..., 34) = 34`
      ].join('\n');

      const parsed = parseStraceOutput(trace, { sourceBoundary: sourceDir });
      expect(parsed.status).toBe('COMPLETE');
      expect(parsed.source_reads_bytes).toBe(42);
      expect(parsed.io_uring_detected).toBe(false);
      expect(parsed.io_uring_attempts).toBe(1);
      expect(parsed.io_uring_failed_attempts).toBe(1);
    });

    test('defaultsuccessfulring INCOMPLETE: successful io_uring_setup marks status INCOMPLETE and source_reads_bytes null', () => {
      const trace = [
        `[pid 100] io_uring_setup(256, {flags=0}) = 4<anon_inode:[io_uring]>`,
        `[pid 100] pread64(3<${sourceDir}/data.bin>, ""..., 8, 0) = 8`
      ].join('\n');

      const parsed = parseStraceOutput(trace, { sourceBoundary: sourceDir });
      expect(parsed.io_uring_detected).toBe(true);
      expect(parsed.status).toBe('INCOMPLETE');
      expect(parsed.source_reads_bytes).toBeNull();
      expect(parsed.io_uring_attempts).toBe(1);
      expect(parsed.io_uring_failed_attempts).toBe(0);
    });

    test('classic unexpectedsuccessfulring INCOMPLETE: any successful ring in classic mode remains INCOMPLETE', () => {
      const trace = [
        `[pid 100] io_uring_setup(256, {flags=0}) = 4<anon_inode:[io_uring]>`,
        `[pid 100] read(3<${sourceDir}/data.bin>, ""..., 34) = 34`
      ].join('\n');

      const parsed = parseStraceOutput(trace, { sourceBoundary: sourceDir });
      expect(parsed.io_uring_detected).toBe(true);
      expect(parsed.status).toBe('INCOMPLETE');
      expect(parsed.source_reads_bytes).toBeNull();
    });

    test('io_uringguard: successful enter or register marks status INCOMPLETE and source_reads_bytes null', () => {
      const enterTrace = `[pid 100] io_uring_enter(3, 1, 1, 0, NULL, 0) = 1\n`;
      const p2 = parseStraceOutput(enterTrace, { sourceBoundary: sourceDir });
      expect(p2.io_uring_detected).toBe(true);
      expect(p2.status).toBe('INCOMPLETE');
      expect(p2.source_reads_bytes).toBeNull();

      const regTrace = `[pid 100] io_uring_register(3, 0, NULL, 0) = 0\n`;
      const p3 = parseStraceOutput(regTrace, { sourceBoundary: sourceDir });
      expect(p3.io_uring_detected).toBe(true);
      expect(p3.status).toBe('INCOMPLETE');
      expect(p3.source_reads_bytes).toBeNull();
    });
  });

  describe('parseStraceOutput: robustness, pairing, and failure cases', () => {
    const sourceDir = '/tmp/source-test';
    const stagingDir = '/tmp/staging-test';

    test('pairs unfinished and resumed calls across PIDs', () => {
      const trace = [
        `[pid 1001] preadv(30<${sourceDir}/data.bin>, <unfinished ...>`,
        `[pid 1002] write(31<${stagingDir}/out.bin>, ""..., 40) = 40`,
        `[pid 1001] <... preadv resumed> [{"\\0", 80}], 1, 0) = 80`
      ].join('\n');

      const parsed = parseStraceOutput(trace, {
        sourceBoundary: sourceDir,
        stagingBoundary: stagingDir
      });

      expect(parsed.status).toBe('COMPLETE');
      expect(parsed.source_reads_bytes).toBe(80);
      expect(parsed.staging_writes_bytes).toBe(40);
      expect(parsed.unfinished_remaining).toBe(0);
      expect(parsed.unresolved_resumed).toBe(0);
    });

    test('marks status INCOMPLETE when unfinished calls remain unresumed', () => {
      const trace = `[pid 1001] preadv(30<${sourceDir}/data.bin>, <unfinished ...>\n`;
      const parsed = parseStraceOutput(trace, { sourceBoundary: sourceDir });
      expect(parsed.status).toBe('INCOMPLETE');
      expect(parsed.source_reads_bytes).toBeNull();
      expect(parsed.unfinished_remaining).toBe(1);
    });

    test('marks status INCOMPLETE when resumed call has no prior pending call', () => {
      const trace = `[pid 1001] <... preadv resumed> [{"\\0", 80}], 1, 0) = 80\n`;
      const parsed = parseStraceOutput(trace, { sourceBoundary: sourceDir });
      expect(parsed.status).toBe('INCOMPLETE');
      expect(parsed.source_reads_bytes).toBeNull();
      expect(parsed.unresolved_resumed).toBe(1);
    });

    test('marks status INCOMPLETE when unparsed or errored call occurs on source', () => {
      const trace = [
        `[pid 1001] pread64(30<${sourceDir}/data.bin>, <unfinished ...>`,
        `[pid 1001] <... pread64 resumed> ) = ?`
      ].join('\n');

      const parsed = parseStraceOutput(trace, { sourceBoundary: sourceDir });
      expect(parsed.status).toBe('INCOMPLETE');
      expect(parsed.source_reads_bytes).toBeNull();
      expect(parsed.unparsed_source_calls).toBe(1);
    });

    test('marks status INCOMPLETE on unknown potential source FD (bare FD)', () => {
      const trace = `[pid 1001] read(5, ""..., 128) = 128\n`;
      const parsed = parseStraceOutput(trace, { sourceBoundary: sourceDir });
      expect(parsed.status).toBe('INCOMPLETE');
      expect(parsed.source_reads_bytes).toBeNull();
      expect(parsed.unknown_source_fds).toBe(1);
    });

    test('marks status UNAVAILABLE on empty, null, or whitespace-only trace', () => {
      expect(parseStraceOutput('').status).toBe('UNAVAILABLE');
      expect(parseStraceOutput(null).status).toBe('UNAVAILABLE');
      expect(parseStraceOutput('   \n  \t  \n').status).toBe('UNAVAILABLE');
      expect(parseStraceOutput('').source_reads_bytes).toBeNull();
    });

    test('categorizes metadata syscalls correctly', () => {
      const trace = [
        `openat(AT_FDCWD, "${sourceDir}/data.json", O_RDONLY) = 3`,
        `newfstatat(AT_FDCWD, "${stagingDir}/chunk.bin", {st_mode=S_IFREG|0600}, 0) = 0`,
        `statx(AT_FDCWD, "/usr/lib/libc.so", AT_STATX_SYNC_AS_STAT, STATX_ALL, {...}) = 0`
      ].join('\n');

      const parsed = parseStraceOutput(trace, {
        sourceBoundary: sourceDir,
        stagingBoundary: stagingDir
      });

      expect(parsed.status).toBe('COMPLETE');
      expect(parsed.source_metadata_calls).toBe(1);
      expect(parsed.staging_metadata_calls).toBe(1);
      expect(parsed.startup_metadata_calls).toBe(1);
    });
  });

  describe('calibrateStraceProbe', () => {
    test('succeeds when probe returns exactly 8 (pread64) + 34 (read) = 42 bytes read with status COMPLETE', async () => {
      const res = await calibrateStraceProbe(scratchDir, {
        available: true,
        run: (_cmd, args) => {
          const outIdx = args.indexOf('-o');
          const outputFile = args[outIdx + 1];
          const probeFile = args[args.length - 1];
          const mockTrace = [
            `1 pread64(3<${probeFile}>, ""..., 8, 0) = 8`,
            `1 read(3<${probeFile}>, ""..., 34) = 34`
          ].join('\n');
          fs.writeFileSync(outputFile, mockTrace);
          return { status: 0, stderr: '' };
        }
      });

      expect(res.ok).toBe(true);
      expect(res.measuredReads).toBe(42);
      expect(res.status).toBe('COMPLETE');
    });

    test('fails when read byte count does not equal 42', async () => {
      const res = await calibrateStraceProbe(scratchDir, {
        available: true,
        run: (_cmd, args) => {
          const outIdx = args.indexOf('-o');
          const outputFile = args[outIdx + 1];
          const probeFile = args[args.length - 1];
          const mockTrace = `1 pread64(3<${probeFile}>, ""..., 8, 0) = 8\n`;
          fs.writeFileSync(outputFile, mockTrace);
          return { status: 0, stderr: '' };
        }
      });

      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/expected 42 read bytes/);
    });

    test('fails when strace is unavailable', async () => {
      const res = await calibrateStraceProbe(scratchDir, { available: false });
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/Strace binary not found/);
    });

    test('rejects unsupported traceMode with error', async () => {
      const res = await calibrateStraceProbe(scratchDir, { traceMode: 'unsupported' });
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/Unsupported traceMode/);
    });
  });

  describe('runInstrumentedProcess', () => {
    function simulatedRun(stdout = 'hello', code = 0) {
      return async invocation => {
        for (let i = 0; i < invocation.args.length - 1; i++) {
          if (invocation.args[i] !== '-o') continue;
          const file = invocation.args[i + 1];
          fs.writeFileSync(file, path.basename(file).startsWith('trace-')
            ? `1 read(3<${scratchDir}/owned.txt>, ""..., 1) = 1\n`
            : '0.01,0.01,0.00,1024\n');
        }
        return { code, signal: null, truncated: false, stdout, stderr: '' };
      };
    }
    test('returns expected structure with execResult, straceMetrics, timeMetrics, durationMs, and instrumentation', async () => {
      const dummyCmd = process.execPath;
      const res = await runInstrumentedProcess({
        command: dummyCmd,
        args: ['-e', 'process.stdout.write("hello")'],
        cwd: scratchDir,
        scratchDir,
        sourceBoundary: scratchDir,
        available: { strace: true, time: true },
        run: simulatedRun(),
        timeoutMs: 10000
      });

      expect(res.execResult).toBeDefined();
      expect(res.execResult.code).toBe(0);
      expect(res.execResult.stdout).toBe('hello');
      expect(res.durationMs).toBeGreaterThanOrEqual(0);
      expect(res.instrumentation).toBeDefined();
      expect(typeof res.instrumentation.strace).toBe('boolean');
      expect(typeof res.instrumentation.gnuTime).toBe('boolean');
    });

    test('injects io_uring_setup ENOSYS only in classic mode and includes representativeness in instrumentation', async () => {
      const resClassic = await runInstrumentedProcess({
        command: process.execPath,
        args: ['-e', 'process.stdout.write("classic")'],
        cwd: scratchDir,
        scratchDir,
        traceMode: 'classic',
        sourceBoundary: scratchDir,
        available: { strace: true, time: true },
        run: simulatedRun('classic'),
        timeoutMs: 10000
      });
      expect(resClassic.instrumentation.traceMode).toBe('classic');
      expect(resClassic.instrumentation.io_uring_injected).toBe(true);
      expect(resClassic.instrumentation.representativeness).toBe('CONTROLLED_CLASSIC_IO: not default Node/runtime performance');

      const resDefault = await runInstrumentedProcess({
        command: process.execPath,
        args: ['-e', 'process.stdout.write("default")'],
        cwd: scratchDir,
        scratchDir,
        traceMode: 'default',
        sourceBoundary: scratchDir,
        available: { strace: true, time: true },
        run: simulatedRun('default'),
        timeoutMs: 10000
      });
      expect(resDefault.instrumentation.traceMode).toBe('default');
      expect(resDefault.instrumentation.io_uring_injected).toBe(false);
      expect(resDefault.instrumentation.representativeness).toBe('DEFAULT_RUNTIME_IO');
    });

    test('rejects unsupported traceMode with INVALID_TRACE_MODE', async () => {
      await expect(runInstrumentedProcess({
        command: process.execPath,
        args: ['-v'],
        cwd: scratchDir,
        scratchDir,
        traceMode: 'invalid_mode',
        timeoutMs: 10000
      })).rejects.toThrow(/INVALID_TRACE_MODE/);
    });

    test('marks straceMetrics status INCOMPLETE on command error or truncation', async () => {
      const res = await runInstrumentedProcess({
        command: process.execPath,
        args: ['-e', 'process.exit(1)'],
        cwd: scratchDir,
        scratchDir,
        sourceBoundary: scratchDir,
        available: { strace: true, time: true },
        run: simulatedRun('', 1),
        timeoutMs: 10000
      });

      expect(res.execResult.code).toBe(1);
      if (res.straceMetrics) {
        expect(res.straceMetrics.status).toBe('INCOMPLETE');
        expect(res.straceMetrics.source_reads_bytes).toBeNull();
      }
    });

    test('missing source boundaries fail before executing any process', async () => {
      const run = jest.fn();
      await expect(runInstrumentedProcess({ command: process.execPath, scratchDir, run,
        available: { strace: false, time: false } })).rejects.toThrow(/SOURCE_BOUNDARY_REQUIRED/);
      expect(run).not.toHaveBeenCalled();
    });
  });

  describe('parseGnuTimeOutput & readProcIo', () => {
    test('parses valid comma-separated GNU time output', () => {
      const res = parseGnuTimeOutput('0.75,0.50,0.25,32768\n');
      expect(res.elapsed_s).toBe(0.75);
      expect(res.user_cpu_s).toBe(0.50);
      expect(res.sys_cpu_s).toBe(0.25);
      expect(res.max_rss_kb).toBe(32768);
    });

    test('returns null fields for invalid, negative, or malformed time input', () => {
      expect(parseGnuTimeOutput(null).elapsed_s).toBeNull();
      expect(parseGnuTimeOutput('not,enough').elapsed_s).toBeNull();
      expect(parseGnuTimeOutput('-1.0,0.5,0.2,100').elapsed_s).toBeNull();
      expect(parseGnuTimeOutput('NaN,0.5,0.2,100').elapsed_s).toBeNull();
    });

    test('readProcIo returns null or object with process-wide scope', () => {
      const io = readProcIo('self');
      if (io) {
        expect(io.scope).toBe('process-wide-not-source-filtered');
      } else {
        expect(io).toBeNull();
      }
    });
  });

  test('unfinished/resumed mmap of a source file is incomplete, not a complete zero', () => {
    const trace = '11 mmap(NULL, 4096, PROT_READ, MAP_PRIVATE, 3</tmp/source/data>, 0 <unfinished ...>\n' +
      '11 <... mmap resumed>) = 0x7f123400\n';
    const result = parseStraceOutput(trace, { sourceBoundary: '/tmp/source' });
    expect(result.mmap_source_detected).toBe(true);
    expect(result.status).toBe('INCOMPLETE');
    expect(result.source_reads_bytes).toBeNull();
  });

  test('unfinished/resumed anonymous mmap cannot be mistaken for source payload I/O', () => {
    const trace = '11 mmap(0x7f123400, 4096, PROT_READ|PROT_WRITE, MAP_PRIVATE|MAP_ANONYMOUS, -1, 0 <unfinished ...>\n' +
      '11 <... mmap resumed>) = 0x7f123400\n';
    const result = parseStraceOutput(trace, { sourceBoundary: '/tmp/source' });
    expect(result.status).toBe('COMPLETE');
    expect(result.mmap_source_detected).toBe(false);
  });

  describe('NodeExecutionMeter', () => {
    test('records hashed bytes during active window and stops cleanly', () => {
      const meter = new NodeExecutionMeter();
      meter.start();

      const hash = crypto.createHash('sha256');
      hash.update('hello world', 'utf8');
      hash.digest('hex');

      meter.stop();

      const metrics = meter.getMetrics();
      expect(metrics.hashed_bytes).toBe(11);
    });
  });
});
