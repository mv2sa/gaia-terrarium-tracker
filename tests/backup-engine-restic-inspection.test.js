'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { createResticRepository, RESTIC_PINNED_SHA256 } = require('../lib/backup-engine-restic');
const {
  MAX_DESCRIPTOR_BYTES,
  MAX_INSPECT_FILE_SIZE,
  MAX_INSPECT_TOTAL_BYTES,
  MAX_INSPECT_FILE_COUNT
} = require('../lib/backup-engine-restic-inspection');

const FAKE_BIN_CONTENT = '#!/bin/sh\nexit 0\n';

function createMockChild({
  exitCode = 0,
  termSignal = null,
  stdoutData = '',
  stderrData = '',
  delayMs = 0
} = {}) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.pid = 12345;
  child.killed = false;

  child.kill = (sig) => {
    child.killed = true;
    setImmediate(() => {
      child.emit('close', null, sig);
    });
  };

  setImmediate(() => {
    if (stdoutData) {
      if (Buffer.isBuffer(stdoutData)) {
        child.stdout.write(stdoutData);
      } else {
        child.stdout.write(Buffer.from(stdoutData));
      }
    }
    child.stdout.end();
    if (stderrData) {
      child.stderr.write(Buffer.from(stderrData));
    }
    child.stderr.end();

    if (delayMs > 0) {
      const timer = setTimeout(() => {
        if (!child.killed) {
          child.emit('close', exitCode, termSignal);
        }
      }, delayMs);
      if (timer.unref) timer.unref();
    } else {
      setImmediate(() => {
        if (!child.killed) {
          child.emit('close', exitCode, termSignal);
        }
      });
    }
  });

  return child;
}

describe('Restic Inspection and Descriptor Engine Suite', () => {
  let tempRoot;
  let validBinary;
  let validPassword;
  let validScratch;
  let validRepo;
  let defaultRepo;
  let hashSpy;
  const validId = 'a'.repeat(64);

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'restic-inspect-unit-'));
    fs.chmodSync(tempRoot, 0o700);

    const binDir = path.join(tempRoot, 'bin');
    fs.mkdirSync(binDir, { mode: 0o700 });
    validBinary = path.join(binDir, 'restic');
    fs.writeFileSync(validBinary, FAKE_BIN_CONTENT, { mode: 0o700 });

    validPassword = path.join(tempRoot, 'pw.txt');
    fs.writeFileSync(validPassword, 'master-password\n', { mode: 0o600 });

    validScratch = path.join(tempRoot, 'scratch');
    fs.mkdirSync(validScratch, { mode: 0o700 });

    validRepo = path.join(tempRoot, 'repo');

    const originalCreateHash = crypto.createHash;
    hashSpy = jest.spyOn(crypto, 'createHash').mockImplementation((algorithm, options) => {
      const hash = originalCreateHash.call(crypto, algorithm, options);
      return {
        update: (data) => {
          hash.update(data);
          return {
            digest: (enc) => {
              if (
                algorithm === 'sha256' &&
                Buffer.isBuffer(data) &&
                data.includes(Buffer.from(FAKE_BIN_CONTENT))
              ) {
                return RESTIC_PINNED_SHA256;
              }
              return hash.digest(enc);
            }
          };
        }
      };
    });

    defaultRepo = createResticRepository({
      binaryPath: validBinary,
      passwordFile: validPassword,
      scratchDir: validScratch,
      repositoryDir: validRepo
    });
  });

  afterEach(() => {
    if (hashSpy) hashSpy.mockRestore();
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch (_) {}
  });

  function makeHeader(id = validId, overrides = {}) {
    return JSON.stringify({
      message_type: 'snapshot',
      struct_type: 'snapshot',
      id,
      time: '2026-10-16T12:00:00Z',
      paths: ['/staging/input'],
      hostname: 'secret-host',
      username: 'secret-user',
      tags: [],
      ...overrides
    });
  }

  function makeNode(overrides = {}) {
    return JSON.stringify({
      message_type: 'node',
      struct_type: 'node',
      name: 'file.txt',
      type: 'file',
      path: '/file.txt',
      size: 100,
      uid: 1000,
      gid: 1000,
      mode: 0o600,
      mtime: '2026-10-16T12:00:00Z',
      inode: 12345,
      ...overrides
    });
  }

  describe('inspectSnapshot parameter and framing validation', () => {
    test('rejects missing or invalid options object and default parameter', async () => {
      await expect(defaultRepo.inspectSnapshot()).rejects.toThrow(/Invalid native ID/);
      await expect(defaultRepo.inspectSnapshot(null)).rejects.toThrow(/Inspect options must be a non-null object/);
      await expect(defaultRepo.inspectSnapshot([])).rejects.toThrow(/Inspect options must be a non-null object/);
      await expect(defaultRepo.inspectSnapshot('invalid')).rejects.toThrow(/Inspect options must be a non-null object/);
    });

    test('rejects invalid native ID', async () => {
      await expect(defaultRepo.inspectSnapshot({ nativeId: 'latest' })).rejects.toThrow(/Invalid native ID/);
      await expect(defaultRepo.inspectSnapshot({ nativeId: '123' })).rejects.toThrow(/Invalid native ID/);
      await expect(defaultRepo.inspectSnapshot({ nativeId: 'Z'.repeat(64) })).rejects.toThrow(/Invalid native ID/);
    });

    test('rejects restic ls output with malformed JSON or empty output', async () => {
      const repo = createResticRepository({
        binaryPath: validBinary,
        passwordFile: validPassword,
        scratchDir: validScratch,
        repositoryDir: validRepo,
        spawn: () => createMockChild({ stdoutData: '' })
      });
      await expect(repo.inspectSnapshot({ nativeId: validId }))
        .rejects.toMatchObject({ code: 'ERR_RESTIC_METADATA_INVALID' });

      const repoMalformed = createResticRepository({
        binaryPath: validBinary,
        passwordFile: validPassword,
        scratchDir: validScratch,
        repositoryDir: validRepo,
        spawn: () => createMockChild({ stdoutData: 'not-json\n' })
      });
      await expect(repoMalformed.inspectSnapshot({ nativeId: validId }))
        .rejects.toMatchObject({ code: 'ERR_RESTIC_MALFORMED_JSON' });

      const repoNonObj = createResticRepository({
        binaryPath: validBinary,
        passwordFile: validPassword,
        scratchDir: validScratch,
        repositoryDir: validRepo,
        spawn: () => createMockChild({ stdoutData: '12345\n' })
      });
      await expect(repoNonObj.inspectSnapshot({ nativeId: validId }))
        .rejects.toMatchObject({ code: 'ERR_RESTIC_MALFORMED_JSON' });
    });

    test('validates snapshot header: first record must be snapshot and ID must match', async () => {
      const repoNotHeader = createResticRepository({
        binaryPath: validBinary,
        passwordFile: validPassword,
        scratchDir: validScratch,
        repositoryDir: validRepo,
        spawn: () => createMockChild({ stdoutData: `${makeNode()}\n` })
      });
      await expect(repoNotHeader.inspectSnapshot({ nativeId: validId }))
        .rejects.toMatchObject({ code: 'ERR_RESTIC_METADATA_INVALID' });

      const mismatchedHeader = makeHeader('b'.repeat(64));
      const repoIdMismatch = createResticRepository({
        binaryPath: validBinary,
        passwordFile: validPassword,
        scratchDir: validScratch,
        repositoryDir: validRepo,
        spawn: () => createMockChild({ stdoutData: `${mismatchedHeader}\n` })
      });
      await expect(repoIdMismatch.inspectSnapshot({ nativeId: validId }))
        .rejects.toMatchObject({ code: 'ERR_RESTIC_METADATA_INVALID' });
    });

    test('validates snapshot header tags: missing/null, non-array, non-string, duplicate, malformed gaia-b, valid gaia-b', async () => {
      function inspectWithMock(stdoutData) {
        const repo = createResticRepository({
          binaryPath: validBinary,
          passwordFile: validPassword,
          scratchDir: validScratch,
          repositoryDir: validRepo,
          spawn: () => createMockChild({ stdoutData })
        });
        return repo.inspectSnapshot({ nativeId: validId });
      }

      // 1. Missing / null tags -> returns tags: []
      let header = makeHeader(validId, { tags: null });
      let res = await inspectWithMock(`${header}\n`);
      expect(res.tags).toEqual([]);

      // 2. Non-array tags -> rejects ERR_RESTIC_METADATA_INVALID
      header = makeHeader(validId, { tags: 'not-an-array' });
      await expect(inspectWithMock(`${header}\n`))
        .rejects.toMatchObject({ code: 'ERR_RESTIC_METADATA_INVALID' });

      // 3. Non-string or empty tag in array -> rejects ERR_RESTIC_METADATA_INVALID
      header = makeHeader(validId, { tags: [123] });
      await expect(inspectWithMock(`${header}\n`))
        .rejects.toMatchObject({ code: 'ERR_RESTIC_METADATA_INVALID' });

      header = makeHeader(validId, { tags: ['  '] });
      await expect(inspectWithMock(`${header}\n`))
        .rejects.toMatchObject({ code: 'ERR_RESTIC_METADATA_INVALID' });

      // 4. Duplicate tags -> rejects ERR_RESTIC_METADATA_INVALID
      header = makeHeader(validId, { tags: ['tag1', 'tag1'] });
      await expect(inspectWithMock(`${header}\n`))
        .rejects.toMatchObject({ code: 'ERR_RESTIC_METADATA_INVALID' });

      // 5. Generic non-gaia-b tags -> quiet filtered, returns tags: []
      header = makeHeader(validId, { tags: ['c1-tag', 'unrelated'] });
      res = await inspectWithMock(`${header}\n`);
      expect(res.tags).toEqual([]);

      // 6. Malformed gaia-b tag -> rejects ERR_RESTIC_METADATA_INVALID
      header = makeHeader(validId, { tags: ['gaia-b-not-a-uuid-1729112400000'] });
      await expect(inspectWithMock(`${header}\n`))
        .rejects.toMatchObject({ code: 'ERR_RESTIC_METADATA_INVALID' });

      // 7. gaia-b tag with invalid epoch -> rejects ERR_RESTIC_METADATA_INVALID
      header = makeHeader(validId, { tags: ['gaia-b-a1b2c3d4-e5f6-4a1b-8c2d-3e4f5a6b7c8d-0123'] });
      await expect(inspectWithMock(`${header}\n`))
        .rejects.toMatchObject({ code: 'ERR_RESTIC_METADATA_INVALID' });

      // 8. Valid gaia-b tag -> matched and returned
      const validPointTag = 'gaia-b-a1b2c3d4-e5f6-4a1b-8c2d-3e4f5a6b7c8d-1729112400000';
      header = makeHeader(validId, { tags: ['generic-tag', validPointTag] });
      res = await inspectWithMock(`${header}\n`);
      expect(res.tags).toEqual([validPointTag]);
    });

    test('rejects snapshot header with contradictory struct_type and message_type', async () => {
      const badHeader1 = JSON.stringify({ struct_type: 'snapshot', message_type: 'node', id: validId });
      let repo = createResticRepository({
        binaryPath: validBinary,
        passwordFile: validPassword,
        scratchDir: validScratch,
        repositoryDir: validRepo,
        spawn: () => createMockChild({ stdoutData: `${badHeader1}\n` })
      });
      await expect(repo.inspectSnapshot({ nativeId: validId }))
        .rejects.toMatchObject({ code: 'ERR_RESTIC_METADATA_INVALID' });

      const badHeader2 = JSON.stringify({ struct_type: 'other', message_type: 'snapshot', id: validId });
      repo = createResticRepository({
        binaryPath: validBinary,
        passwordFile: validPassword,
        scratchDir: validScratch,
        repositoryDir: validRepo,
        spawn: () => createMockChild({ stdoutData: `${badHeader2}\n` })
      });
      await expect(repo.inspectSnapshot({ nativeId: validId }))
        .rejects.toMatchObject({ code: 'ERR_RESTIC_METADATA_INVALID' });
    });

    test('rejects repeated snapshot header in restic ls output', async () => {
      const repo = createResticRepository({
        binaryPath: validBinary,
        passwordFile: validPassword,
        scratchDir: validScratch,
        repositoryDir: validRepo,
        spawn: () => createMockChild({ stdoutData: `${makeHeader()}\n${makeHeader()}\n` })
      });
      await expect(repo.inspectSnapshot({ nativeId: validId }))
        .rejects.toMatchObject({ code: 'ERR_RESTIC_METADATA_INVALID' });
    });

    test('rejects unexpected non-node record framing after header', async () => {
      const nonNode = JSON.stringify({ message_type: 'status', percent_done: 0.5 });
      let repo = createResticRepository({
        binaryPath: validBinary,
        passwordFile: validPassword,
        scratchDir: validScratch,
        repositoryDir: validRepo,
        spawn: () => createMockChild({ stdoutData: `${makeHeader()}\n${nonNode}\n` })
      });
      await expect(repo.inspectSnapshot({ nativeId: validId }))
        .rejects.toMatchObject({ code: 'ERR_RESTIC_METADATA_INVALID' });

      const badNode = makeNode({ struct_type: 'node', message_type: 'other' });
      repo = createResticRepository({
        binaryPath: validBinary,
        passwordFile: validPassword,
        scratchDir: validScratch,
        repositoryDir: validRepo,
        spawn: () => createMockChild({ stdoutData: `${makeHeader()}\n${badNode}\n` })
      });
      await expect(repo.inspectSnapshot({ nativeId: validId }))
        .rejects.toMatchObject({ code: 'ERR_RESTIC_METADATA_INVALID' });
    });

    test('rejects duplicate root keys in JSON records (duplicate inode or type)', async () => {
      const dupInode = `{"message_type":"node","struct_type":"node","name":"f.txt","type":"file","path":"/f.txt","size":10,"mtime":"2026-10-16T12:00:00Z","inode":100,"inode":200}`;
      let repo = createResticRepository({
        binaryPath: validBinary,
        passwordFile: validPassword,
        scratchDir: validScratch,
        repositoryDir: validRepo,
        spawn: () => createMockChild({ stdoutData: `${makeHeader()}\n${dupInode}\n` })
      });
      await expect(repo.inspectSnapshot({ nativeId: validId }))
        .rejects.toMatchObject({ code: 'ERR_RESTIC_MALFORMED_JSON' });

      const dupType = `{"message_type":"node","struct_type":"node","name":"f.txt","type":"file","type":"dir","path":"/f.txt","size":10,"mtime":"2026-10-16T12:00:00Z","inode":100}`;
      repo = createResticRepository({
        binaryPath: validBinary,
        passwordFile: validPassword,
        scratchDir: validScratch,
        repositoryDir: validRepo,
        spawn: () => createMockChild({ stdoutData: `${makeHeader()}\n${dupType}\n` })
      });
      await expect(repo.inspectSnapshot({ nativeId: validId }))
        .rejects.toMatchObject({ code: 'ERR_RESTIC_MALFORMED_JSON' });
    });
  });

  describe('Node Record Validation and Inode AST Precision', () => {
    test('preserves 64-bit raw integer inode literal string without IEEE-754 precision loss', async () => {
      const largeInodeLiteral = '12345678901234567890';
      const nodeLine = `{"message_type":"node","struct_type":"node","name":"big.bin","type":"file","path":"/big.bin","size":50,"mtime":"2026-10-16T12:00:00Z","inode":${largeInodeLiteral}}`;

      const repo = createResticRepository({
        binaryPath: validBinary,
        passwordFile: validPassword,
        scratchDir: validScratch,
        repositoryDir: validRepo,
        spawn: () => createMockChild({ stdoutData: `${makeHeader()}\n${nodeLine}\n` })
      });

      const res = await repo.inspectSnapshot({ nativeId: validId });
      expect(res.nodes).toHaveLength(1);
      expect(res.nodes[0].inode).toBe(largeInodeLiteral);
      expect(typeof res.nodes[0].inode).toBe('string');
    });

    test('preserves legal uint64 max inode and rejects values exceeding unsigned 64-bit integer limit', async () => {
      const maxUint64 = '18446744073709551615';
      const maxNode = `{"message_type":"node","struct_type":"node","name":"max.bin","type":"file","path":"/max.bin","size":50,"mtime":"2026-10-16T12:00:00Z","inode":${maxUint64}}`;
      let repo = createResticRepository({
        binaryPath: validBinary,
        passwordFile: validPassword,
        scratchDir: validScratch,
        repositoryDir: validRepo,
        spawn: () => createMockChild({ stdoutData: `${makeHeader()}\n${maxNode}\n` })
      });
      const res = await repo.inspectSnapshot({ nativeId: validId });
      expect(res.nodes[0].inode).toBe(maxUint64);

      const overflowUint64 = '18446744073709551616';
      const overflowNode = `{"message_type":"node","struct_type":"node","name":"over.bin","type":"file","path":"/over.bin","size":50,"mtime":"2026-10-16T12:00:00Z","inode":${overflowUint64}}`;
      repo = createResticRepository({
        binaryPath: validBinary,
        passwordFile: validPassword,
        scratchDir: validScratch,
        repositoryDir: validRepo,
        spawn: () => createMockChild({ stdoutData: `${makeHeader()}\n${overflowNode}\n` })
      });
      await expect(repo.inspectSnapshot({ nativeId: validId }))
        .rejects.toMatchObject({ code: 'ERR_RESTIC_METADATA_INVALID' });
    });

    test('rejects node records with missing or invalid inode property', async () => {
      const noInode = JSON.stringify({
        message_type: 'node',
        struct_type: 'node',
        name: 'f.txt',
        type: 'file',
        path: '/f.txt',
        size: 10,
        mtime: '2026-10-16T12:00:00Z'
      });
      let repo = createResticRepository({
        binaryPath: validBinary,
        passwordFile: validPassword,
        scratchDir: validScratch,
        repositoryDir: validRepo,
        spawn: () => createMockChild({ stdoutData: `${makeHeader()}\n${noInode}\n` })
      });
      await expect(repo.inspectSnapshot({ nativeId: validId }))
        .rejects.toMatchObject({ code: 'ERR_RESTIC_METADATA_INVALID' });

      const stringInode = JSON.stringify({
        message_type: 'node',
        struct_type: 'node',
        name: 'f.txt',
        type: 'file',
        path: '/f.txt',
        size: 10,
        mtime: '2026-10-16T12:00:00Z',
        inode: 'not-number'
      });
      repo = createResticRepository({
        binaryPath: validBinary,
        passwordFile: validPassword,
        scratchDir: validScratch,
        repositoryDir: validRepo,
        spawn: () => createMockChild({ stdoutData: `${makeHeader()}\n${stringInode}\n` })
      });
      await expect(repo.inspectSnapshot({ nativeId: validId }))
        .rejects.toMatchObject({ code: 'ERR_RESTIC_METADATA_INVALID' });

      // Inode with non-digit literal (e.g. float or negative)
      const floatInode = '{"message_type":"node","struct_type":"node","name":"f.txt","type":"file","path":"/f.txt","size":10,"mtime":"2026-10-16T12:00:00Z","inode":12.34}';
      repo = createResticRepository({
        binaryPath: validBinary,
        passwordFile: validPassword,
        scratchDir: validScratch,
        repositoryDir: validRepo,
        spawn: () => createMockChild({ stdoutData: `${makeHeader()}\n${floatInode}\n` })
      });
      await expect(repo.inspectSnapshot({ nativeId: validId }))
        .rejects.toMatchObject({ code: 'ERR_RESTIC_METADATA_INVALID' });
    });

    test('rejects duplicate file inodes (hardlinks) on distinct file paths', async () => {
      const node1 = makeNode({ name: 'file1.txt', path: '/file1.txt', inode: 9999 });
      const node2 = makeNode({ name: 'file2.txt', path: '/file2.txt', inode: 9999 });

      const repo = createResticRepository({
        binaryPath: validBinary,
        passwordFile: validPassword,
        scratchDir: validScratch,
        repositoryDir: validRepo,
        spawn: () => createMockChild({ stdoutData: `${makeHeader()}\n${node1}\n${node2}\n` })
      });

      await expect(repo.inspectSnapshot({ nativeId: validId }))
        .rejects.toMatchObject({ code: 'ERR_RESTIC_HARDLINK_FORBIDDEN' });
    });

    test('allows directory nodes to share inode numbers with directories or files', async () => {
      const dirNode = makeNode({ name: 'dir', path: '/dir', type: 'dir', inode: 5555, size: undefined });
      const fileNode = makeNode({ name: 'file.txt', path: '/dir/file.txt', type: 'file', inode: 5555 });

      const repo = createResticRepository({
        binaryPath: validBinary,
        passwordFile: validPassword,
        scratchDir: validScratch,
        repositoryDir: validRepo,
        spawn: () => createMockChild({ stdoutData: `${makeHeader()}\n${dirNode}\n${fileNode}\n` })
      });

      const res = await repo.inspectSnapshot({ nativeId: validId });
      expect(res.nodes).toHaveLength(2);
      expect(res.fileCount).toBe(1);
    });

    test('rejects symlinks and unsupported special node types', async () => {
      const symlinkNode = makeNode({ type: 'symlink', path: '/link' });
      let repo = createResticRepository({
        binaryPath: validBinary,
        passwordFile: validPassword,
        scratchDir: validScratch,
        repositoryDir: validRepo,
        spawn: () => createMockChild({ stdoutData: `${makeHeader()}\n${symlinkNode}\n` })
      });
      await expect(repo.inspectSnapshot({ nativeId: validId }))
        .rejects.toMatchObject({ code: 'ERR_RESTIC_UNSUPPORTED_TYPE' });

      const devNode = makeNode({ type: 'device', path: '/dev/null' });
      repo = createResticRepository({
        binaryPath: validBinary,
        passwordFile: validPassword,
        scratchDir: validScratch,
        repositoryDir: validRepo,
        spawn: () => createMockChild({ stdoutData: `${makeHeader()}\n${devNode}\n` })
      });
      await expect(repo.inspectSnapshot({ nativeId: validId }))
        .rejects.toMatchObject({ code: 'ERR_RESTIC_UNSUPPORTED_TYPE' });
    });

    test('rejects unsafe relative paths: no leading slash, double leading slash, trailing slash, control chars, backslash, dot segments', async () => {
      const testCases = [
        { path: 'no-leading/slash.txt' },
        { path: '//double-leading.txt' },
        { path: '/trailing/slash/' },
        { path: '/trailing.txt/' },
        { path: '/' },
        { path: '/with\0null.txt' },
        { path: '/with\x1fcontrol.txt' },
        { path: '/with\\backslash.txt' },
        { path: '/with/./dot.txt' },
        { path: '/with/../dotdot.txt' },
        { path: '/with//double-slash.txt' }
      ];

      for (const tc of testCases) {
        const badNode = makeNode(tc);
        const repo = createResticRepository({
          binaryPath: validBinary,
          passwordFile: validPassword,
          scratchDir: validScratch,
          repositoryDir: validRepo,
          spawn: () => createMockChild({ stdoutData: `${makeHeader()}\n${badNode}\n` })
        });
        await expect(repo.inspectSnapshot({ nativeId: validId }))
          .rejects.toMatchObject({ code: 'ERR_RESTIC_UNSAFE_PATH' });
      }
    });

    test('rejects duplicate paths in snapshot nodes', async () => {
      const node1 = makeNode({ path: '/duplicate.txt', inode: 111 });
      const node2 = makeNode({ path: '/duplicate.txt', inode: 222 });

      const repo = createResticRepository({
        binaryPath: validBinary,
        passwordFile: validPassword,
        scratchDir: validScratch,
        repositoryDir: validRepo,
        spawn: () => createMockChild({ stdoutData: `${makeHeader()}\n${node1}\n${node2}\n` })
      });

      await expect(repo.inspectSnapshot({ nativeId: validId }))
        .rejects.toMatchObject({ code: 'ERR_RESTIC_DUPLICATE_PATH' });
    });

    test('rejects invalid mtime timestamp in node record', async () => {
      const badMtime = makeNode({ mtime: 'invalid-time' });
      const repo = createResticRepository({
        binaryPath: validBinary,
        passwordFile: validPassword,
        scratchDir: validScratch,
        repositoryDir: validRepo,
        spawn: () => createMockChild({ stdoutData: `${makeHeader()}\n${badMtime}\n` })
      });

      await expect(repo.inspectSnapshot({ nativeId: validId }))
        .rejects.toMatchObject({ code: 'ERR_RESTIC_METADATA_INVALID' });
    });

    test('rejects invalid or out-of-bounds file sizes', async () => {
      // Non-integer size
      const floatSize = makeNode({ size: 10.5 });
      let repo = createResticRepository({
        binaryPath: validBinary,
        passwordFile: validPassword,
        scratchDir: validScratch,
        repositoryDir: validRepo,
        spawn: () => createMockChild({ stdoutData: `${makeHeader()}\n${floatSize}\n` })
      });
      await expect(repo.inspectSnapshot({ nativeId: validId }))
        .rejects.toMatchObject({ code: 'ERR_RESTIC_METADATA_INVALID' });

      // Negative size
      const negSize = makeNode({ size: -1 });
      repo = createResticRepository({
        binaryPath: validBinary,
        passwordFile: validPassword,
        scratchDir: validScratch,
        repositoryDir: validRepo,
        spawn: () => createMockChild({ stdoutData: `${makeHeader()}\n${negSize}\n` })
      });
      await expect(repo.inspectSnapshot({ nativeId: validId }))
        .rejects.toMatchObject({ code: 'ERR_RESTIC_METADATA_INVALID' });

      // Size exceeds 50 MiB
      const giantSize = makeNode({ size: MAX_INSPECT_FILE_SIZE + 1 });
      repo = createResticRepository({
        binaryPath: validBinary,
        passwordFile: validPassword,
        scratchDir: validScratch,
        repositoryDir: validRepo,
        spawn: () => createMockChild({ stdoutData: `${makeHeader()}\n${giantSize}\n` })
      });
      await expect(repo.inspectSnapshot({ nativeId: validId }))
        .rejects.toMatchObject({ code: 'ERR_RESTIC_SIZE_EXCEEDED' });
    });

    test('rejects total bytes exceeding 512 MiB limit', async () => {
      const nodes = [];
      for (let i = 1; i <= 11; i++) {
        nodes.push(makeNode({ path: `/f${i}.bin`, size: 48 * 1024 * 1024, inode: 1000 + i }));
      }

      const repo = createResticRepository({
        binaryPath: validBinary,
        passwordFile: validPassword,
        scratchDir: validScratch,
        repositoryDir: validRepo,
        spawn: () => createMockChild({ stdoutData: `${makeHeader()}\n${nodes.join('\n')}\n` })
      });

      await expect(repo.inspectSnapshot({ nativeId: validId }))
        .rejects.toMatchObject({ code: 'ERR_RESTIC_SIZE_EXCEEDED' });
    });

    test('enforces 5000 payload quota: 5000 ordinary + 1 known control accepted, 5001 ordinary rejected', async () => {
      // 5001 ordinary files -> rejected
      const nodes5001 = [];
      for (let i = 1; i <= 5001; i++) {
        nodes5001.push(makeNode({ path: `/f${i}.txt`, inode: i, size: 1 }));
      }
      let repo = createResticRepository({
        binaryPath: validBinary,
        passwordFile: validPassword,
        scratchDir: validScratch,
        repositoryDir: validRepo,
        spawn: () => createMockChild({ stdoutData: `${makeHeader()}\n${nodes5001.join('\n')}\n` })
      });
      await expect(repo.inspectSnapshot({ nativeId: validId }))
        .rejects.toMatchObject({ code: 'ERR_RESTIC_COUNT_EXCEEDED' });

      // 5000 ordinary + 1 known control (backup-manifest.json) -> accepted!
      const nodes5001Accepted = [];
      for (let i = 1; i <= 5000; i++) {
        nodes5001Accepted.push(makeNode({ path: `/f${i}.txt`, inode: i, size: 1 }));
      }
      nodes5001Accepted.push(makeNode({ path: '/backup-manifest.json', inode: 90001, size: 50 }));

      repo = createResticRepository({
        binaryPath: validBinary,
        passwordFile: validPassword,
        scratchDir: validScratch,
        repositoryDir: validRepo,
        spawn: () => createMockChild({ stdoutData: `${makeHeader()}\n${nodes5001Accepted.join('\n')}\n` })
      });
      const res = await repo.inspectSnapshot({ nativeId: validId });
      expect(res.fileCount).toBe(5001);

      // 5002 files total -> rejected
      nodes5001Accepted.push(makeNode({ path: '/extra.txt', inode: 90002, size: 50 }));
      repo = createResticRepository({
        binaryPath: validBinary,
        passwordFile: validPassword,
        scratchDir: validScratch,
        repositoryDir: validRepo,
        spawn: () => createMockChild({ stdoutData: `${makeHeader()}\n${nodes5001Accepted.join('\n')}\n` })
      });
      await expect(repo.inspectSnapshot({ nativeId: validId }))
        .rejects.toMatchObject({ code: 'ERR_RESTIC_COUNT_EXCEEDED' });
    });

    test('normalizes output to allowlisted fields without exposing private fields', async () => {
      const dirNode = makeNode({
        path: '/nested dir',
        type: 'dir',
        name: 'nested dir',
        inode: 888,
        uid: 9999,
        gid: 9999,
        mode: 0o755
      });
      const fileNode = makeNode({
        path: '/nested dir/app.json',
        type: 'file',
        name: 'app.json',
        size: 512,
        inode: 999,
        uid: 9999,
        gid: 9999,
        mode: 0o644,
        atime: '2026-10-16T10:00:00Z',
        ctime: '2026-10-16T10:00:00Z'
      });

      const repo = createResticRepository({
        binaryPath: validBinary,
        passwordFile: validPassword,
        scratchDir: validScratch,
        repositoryDir: validRepo,
        spawn: () => createMockChild({ stdoutData: `${makeHeader()}\n${dirNode}\n${fileNode}\n` })
      });

      const res = await repo.inspectSnapshot({ nativeId: validId });
      expect(res.nativeId).toBe(validId);
      expect(res.fileCount).toBe(1);
      expect(res.totalBytes).toBe(512);
      expect(res.nodes).toHaveLength(2);

      const [n0, n1] = res.nodes;
      expect(n0).toEqual({
        relativePath: 'nested dir',
        type: 'dir',
        size: 0,
        mtime: '2026-10-16T12:00:00Z',
        inode: '888'
      });
      expect(n0.uid).toBeUndefined();
      expect(n0.mode).toBeUndefined();

      expect(n1).toEqual({
        relativePath: 'nested dir/app.json',
        type: 'file',
        size: 512,
        mtime: '2026-10-16T12:00:00Z',
        inode: '999'
      });
      expect(n1.atime).toBeUndefined();
      expect(n1.ctime).toBeUndefined();
    });
  });
});
