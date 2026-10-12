'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { createDlaSchema } = require('../lib/sensor-authority-dla/schema');
const { runCli, assertValidConfirmation, writeOptionalArtifact } = require('../scripts/sensor-recovery');
const { createBoundDlaFixture } = require('./helpers/bw07-two-server-dla');

describe('sensor recovery CLI file and confirmation safety', () => {
  let root;
  let dlaPath;
  let r1Path;
  let protectedRoots;
  let identity;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'sensor-recovery-cli-security-'));
    fs.chmodSync(root, 0o700);
    const dla = new Database(':memory:');
    createDlaSchema(dla);
    const bound = createBoundDlaFixture(dla, root);
    identity = bound.sourceIdentity;
    dlaPath = bound.dlaPath;
    bound.close();
    dla.close();
    const targetDir = path.dirname(dlaPath);
    r1Path = path.join(targetDir, 'r1.sqlite');
    protectedRoots = {};
    for (const name of ['live', 'notes', 'auth']) {
      const dir = path.join(root, `protected-${name}`);
      fs.mkdirSync(dir, { mode: 0o700 });
      protectedRoots[name === 'live' ? 'authorityDir' : `${name}Dir`] = dir;
    }
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  function materializeArgs({ binding = identity, apply = false, confirm } = {}) {
    const args = [
      'materialize', `--dla-db=${dlaPath}`, `--r1-db=${r1Path}`,
      `--recovery-id=${binding.recoveryId}`, `--archive-sha256=${binding.archiveSha256}`,
      `--dla-root-sha256=${binding.dlaRootSha256}`,
      `--protected-roots=${JSON.stringify(protectedRoots)}`
    ];
    if (apply) args.push('--apply');
    if (confirm !== undefined) args.push(`--confirm=${confirm}`);
    return args;
  }

  test('rejects absent, null, and self-file-forged confirmations before creating R1', async () => {
    const beforeDla = fs.readFileSync(dlaPath);
    await expect(runCli(materializeArgs({ apply: true }))).rejects.toThrow(/complete verified recovery ID/);
    expect(() => assertValidConfirmation(true, 'null:null:null', {
      recoveryId: null,
      dlaRootSha256: null,
      archiveSha256: null
    })).toThrow(/complete verified recovery ID/);
    expect(fs.existsSync(r1Path)).toBe(false);

    const forged = {
      recoveryId: 'd'.repeat(32),
      archiveSha256: 'e'.repeat(64),
      dlaRootSha256: 'f'.repeat(64)
    };
    const selfConfirmation = `${forged.recoveryId}:${forged.dlaRootSha256}:${forged.archiveSha256}`;
    await expect(runCli(materializeArgs({ binding: forged, apply: true, confirm: selfConfirmation })))
       .rejects.toThrow(/Supplied DLA identity differs from verified private DLA provenance/);
    expect(fs.readFileSync(dlaPath)).toEqual(beforeDla);
    expect(fs.existsSync(r1Path)).toBe(false);
  });

  test('dry-run leaves DLA bytes and R1 path untouched; verified restore binding permits apply', async () => {
    const beforeDla = fs.readFileSync(dlaPath);
    const dry = await runCli(materializeArgs());
    expect(dry.dryRun).toBe(true);
    expect(dry.expectedBinding).toEqual({
      recoveryId: identity.recoveryId,
      dlaRootSha256: identity.dlaRootSha256,
      archiveSha256: identity.archiveSha256
    });
    expect(fs.existsSync(r1Path)).toBe(false);
    expect(fs.readFileSync(dlaPath)).toEqual(beforeDla);

    let stdout = '';
    const applied = await runCli(materializeArgs({
      apply: true,
      confirm: `${identity.recoveryId}:${identity.dlaRootSha256}:${identity.archiveSha256}`
    }), { stdout: { write: text => { stdout += text; } } });
    expect(applied.dryRun).toBe(false);
    expect(fs.statSync(r1Path).mode & 0o777).toBe(0o600);
    expect(JSON.parse(stdout).subcommand).toBe('materialize');
    expect(applied).not.toHaveProperty('secretKey');
    expect(fs.readFileSync(dlaPath)).toEqual(beforeDla);
  });

  test('artifact output refuses overwrite, symlinks, insecure parents, and keeps private mode', () => {
    const outDir = path.join(root, 'private-output');
    fs.mkdirSync(outDir, { mode: 0o700 });
    const out = path.join(outDir, 'pair.json');
    expect(writeOptionalArtifact(fs, out, { artifact: 'offline' })).toBe(true);
    expect(fs.statSync(out).mode & 0o777).toBe(0o600);
    const original = fs.readFileSync(out);
    expect(() => writeOptionalArtifact(fs, out, { artifact: 'changed' })).toThrow();
    expect(fs.readFileSync(out)).toEqual(original);

    const link = path.join(outDir, 'link.json');
    fs.symlinkSync(out, link);
    expect(() => writeOptionalArtifact(fs, link, { artifact: 'secret' })).toThrow();
    const publicDir = path.join(root, 'public-output');
    fs.mkdirSync(publicDir, { mode: 0o755 });
    expect(() => writeOptionalArtifact(fs, path.join(publicDir, 'pair.json'), { artifact: 'x' })).toThrow(/private mode 0700/);
    expect(fs.readdirSync(publicDir)).toEqual([]);
  });

  test('restore confirmation identity is derived from the complete private artifact bytes', async () => {
    const archiveDir = path.join(root, 'offline-archive');
    const sensorDir = path.join(archiveDir, 'sensor-authority');
    fs.mkdirSync(archiveDir, { mode: 0o700 });
    fs.mkdirSync(sensorDir, { mode: 0o700 });
    const archiveManifest = { sensor_authority: { dla_root: '9'.repeat(64) } };
    fs.writeFileSync(path.join(archiveDir, 'archive-manifest.json'), JSON.stringify(archiveManifest), { mode: 0o600, flag: 'wx' });
    fs.writeFileSync(path.join(sensorDir, 'manifest.json'), 'validated DLA manifest bytes', { mode: 0o600, flag: 'wx' });
    fs.writeFileSync(path.join(sensorDir, 'chunk.ndjson'), 'projection rows', { mode: 0o600, flag: 'wx' });
    const recoveryRoot = path.join(root, 'recovery-storage');
    const restoreArgs = [
      'restore-dla', `--archive-dir=${archiveDir}`, `--recovery-root=${recoveryRoot}`,
      `--protected-roots=${JSON.stringify(protectedRoots)}`
    ];
    let observed;
    const restoreDla = async options => {
      observed = options;
      expect(await options.readChunk('sensor-authority/chunk.ndjson')).toEqual(Buffer.from('projection rows'));
      return { recoveryId: options.recoveryId, replayed: false };
    };

    const dry = await runCli(restoreArgs, { restoreDla });
    expect(dry.dryRun).toBe(true);
    expect(dry.expectedBinding.recoveryId).toMatch(/^[0-9a-f]{32}$/);
    expect(dry.expectedBinding.archiveSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(dry.expectedBinding.dlaRootSha256).toBe('9'.repeat(64));

    await expect(runCli([...restoreArgs, '--apply', `--confirm=${'a'.repeat(32)}:${'9'.repeat(64)}:${'b'.repeat(64)}`], { restoreDla }))
      .rejects.toThrow(/complete verified recovery ID/);
    const forgedArgs = [...restoreArgs, `--recovery-id=${'a'.repeat(32)}`];
    await expect(runCli(forgedArgs, { restoreDla })).rejects.toThrow(/verified archive bytes/);
    expect(fs.existsSync(recoveryRoot)).toBe(false);

    const confirm = `${dry.expectedBinding.recoveryId}:${dry.expectedBinding.dlaRootSha256}:${dry.expectedBinding.archiveSha256}`;
    const applied = await runCli([...restoreArgs, '--apply', `--confirm=${confirm}`], { restoreDla });
    expect(applied.dryRun).toBe(false);
    expect(observed.recoveryId).toBe(dry.expectedBinding.recoveryId);
    expect(observed.jobId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(observed.archiveSha256).toBe(dry.expectedBinding.archiveSha256);
    expect(fs.existsSync(recoveryRoot)).toBe(false);

    await expect(runCli([...restoreArgs, '--apply', `--confirm=${confirm}`], {
      restoreDla: async options => {
        fs.writeFileSync(path.join(sensorDir, 'chunk.ndjson'), 'swapped after identity check');
        return options.readChunk('sensor-authority/chunk.ndjson');
      }
    })).rejects.toThrow(/identity changed|bytes changed/);
    expect(fs.existsSync(recoveryRoot)).toBe(false);
  });
});
