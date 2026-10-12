'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { verifyBinary, EngineContext } = require('../tools/blue-whale/bw-c20-synthetic-evaluation/engines');

// Vendor CLI integration is mandatory in the explicit evaluation command, not a host-dependent Jest corpus.
describe('BW-C20 portable engine adapter acceptance', () => {
  let root;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-engines-unit-')); });
  afterEach(() => { fs.rmSync(root, { recursive: true }); });

  function binary(name = 'fixture-tool', mode = 0o700) {
    const file = path.join(root, name);
    const bytes = '#!/bin/sh\nprintf "fixture-tool version 1.2.3\\n"\n';
    fs.writeFileSync(file, bytes, { mode });
    return { file, sha: crypto.createHash('sha256').update(bytes).digest('hex') };
  }

  test('preflight verifies an owned fixture executable without installed vendor tools', () => {
    const b = binary();
    expect(verifyBinary(b.file, b.sha).verified).toBe(true);
  });
  test('preflight rejects a mismatched digest', () => {
    const b = binary();
    expect(() => verifyBinary(b.file, '0'.repeat(64))).toThrow(/CHECKSUM_MISMATCH/);
  });
  test('preflight rejects a symlink', () => {
    const b = binary();
    const link = path.join(root, 'link');
    fs.symlinkSync(b.file, link);
    expect(() => verifyBinary(link, b.sha)).toThrow(/SYMLINK/);
  });
  test('preflight rejects missing and non-executable inputs', () => {
    expect(() => verifyBinary(path.join(root, 'absent'), '0'.repeat(64))).toThrow(/NOT_FOUND/);
    const b = binary('non-executable', 0o600);
    expect(() => verifyBinary(b.file, b.sha)).toThrow(/NOT_EXECUTABLE/);
  });
  test('preflight rejects group-writable executables', () => {
    const b = binary();
    fs.chmodSync(b.file, 0o720);
    expect(() => verifyBinary(b.file, b.sha)).toThrow(/INSECURE/);
  });

  test('Borg initialization uses separate keys and exports each modality key', async () => {
    const commands = [];
    const ctx = new EngineContext({ engineName: 'borg', toolsDir: root, scratchDir: root,
      commandRunner: async input => { commands.push(input); return { code: 0, signal: null, stdout: '', stderr: '', truncated: false }; }
    });
    await ctx.initRepos();
    expect(commands.filter(c => c.args.includes('init'))).toHaveLength(2);
    expect(commands.filter(c => c.args.includes('export'))).toHaveLength(2);
    expect(ctx.appPassphrase).not.toBe(ctx.mediaPassphrase);
    expect(ctx.getEnv('app').BORG_KEYS_DIR).not.toBe(ctx.getEnv('media').BORG_KEYS_DIR);
    expect(fs.statSync(ctx.appKeyHolder).mode & 0o777).toBe(0o600);
    expect(fs.statSync(ctx.mediaKeyHolder).mode & 0o777).toBe(0o600);
  });

  test('wrong-key evidence distinguishes authentication rejection from executable failure', async () => {
    const auth = new EngineContext({ engineName: 'borg', toolsDir: root, scratchDir: root,
      commandRunner: async input => input.env.BORG_PASSPHRASE === 'wrong-synthetic-password'
        ? ({ code: 2, signal: null, stdout: '', stderr: 'Passphrase supplied in BORG_PASSPHRASE is incorrect.', truncated: false })
        : ({ code: 0, signal: null, stdout: '', stderr: '', truncated: false })
    });
    expect((await auth.runFaultDrills(root)).wrongPassphrase.passed).toBe(true);
    const missing = new EngineContext({ engineName: 'borg', toolsDir: root, scratchDir: root,
      commandRunner: async () => ({ code: 127, signal: null, stdout: '', stderr: 'ENOENT command not found', truncated: false })
    });
    expect((await missing.runFaultDrills(root)).wrongPassphrase.passed).toBe(false);
  });

  test('an absent corruption target is not passing fault evidence', async () => {
    const ctx = new EngineContext({ engineName: 'restic', toolsDir: root, scratchDir: root,
      commandRunner: async () => ({ code: 0, signal: null, stdout: '', stderr: '', truncated: false })
    });
    const result = await ctx.runFaultDrills(root);
    expect(result.corruptedBase.passed).toBe(false);
    expect(result.corruptedBase.status).toBe('NOT_EVALUATED');
  });
});
