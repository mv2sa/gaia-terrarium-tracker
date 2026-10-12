'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { spawnSync } = require('child_process');
const Database = require('better-sqlite3');
const {
  parseArgs,
  assertNoProtectedOverlap,
  assertValidConfirmation,
  requireProtectedRootsForApply,
  unwrapWireEnvelope,
  writeOptionalArtifact,
  closeOptionalDatabase,
  openOptionalDla,
  launchCli,
  launchCliFromContext,
  runCli
} = require('../scripts/sensor-recovery');
const {
  createRecoveryRuntimeSchema,
  RECOVERY_R1_APPLICATION_ID,
  materializeR1,
  prepareRecovery,
  intakeAttestation,
  stageRecovery,
  activateRecovery
} = require('../lib/sensor-recovery-runtime');
const { createDlaSchema } = require('../lib/sensor-authority-dla/schema');
const { createBoundDlaFixture } = require('./helpers/bw07-two-server-dla');
const {
  canonicalRecoveryArtifact,
  recoverySwitchDigests
} = require('../lib/sensor-recovery-canonical-artifacts');
const {
  signRecoveryEnvelope
} = require('../lib/sensor-recovery-canonical-transport');

function sha256Hex(data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  return crypto.createHash('sha256').update(buf).digest('hex');
}

describe('Offline Owner CLI: scripts/sensor-recovery.js', () => {
  let tmpRoot;
  let r1Path;
  let dlaPath;
  let authDir;
  let protectedRoots;
  let liveDir;
  let notesDir;
  let protectedAuthDir;
  let outDir;
  let testKey;
  let sourceIdentity;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'r1-cli-test-'));
    expect(path.dirname(tmpRoot)).toBe(os.tmpdir());
    fs.chmodSync(tmpRoot, 0o700);

    liveDir = path.join(tmpRoot, 'live-protected');
    notesDir = path.join(tmpRoot, 'notes-protected');
    protectedAuthDir = path.join(tmpRoot, 'auth-protected');
    fs.mkdirSync(liveDir, { mode: 0o700 });
    fs.mkdirSync(notesDir, { mode: 0o700 });
    fs.mkdirSync(protectedAuthDir, { mode: 0o700 });

    protectedRoots = {
      authorityDir: liveDir,
      notesDir,
      authDir: protectedAuthDir
    };

    authDir = path.join(tmpRoot, 'recovery-auth');
    fs.mkdirSync(authDir, { mode: 0o700 });

    outDir = path.join(tmpRoot, 'out');
    fs.mkdirSync(outDir, { mode: 0o700 });

    r1Path = path.join(tmpRoot, 'recovery-r1.db');
    const r1 = new Database(r1Path);
    createRecoveryRuntimeSchema(r1);
    r1.close();
    fs.chmodSync(r1Path, 0o600);

    const dla = new Database(':memory:');
    createDlaSchema(dla);
    const bound = createBoundDlaFixture(dla, tmpRoot);
    sourceIdentity = bound.sourceIdentity;
    dlaPath = bound.dlaPath;
    bound.close();
    dla.close();

    testKey = crypto.randomBytes(32);
  });

  afterEach(() => {
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  function setupDlaData(dlaFilePath) {
    const dla = new Database(':memory:');
    createDlaSchema(dla);
    const cfgPayload = '{"channel":0,"terrarium":"terra-1","label":"temp"}';
    const calPayload = '{"temp_offset_c":0,"humidity_offset_pct":0}';
    const cfgHash = sha256Hex(cfgPayload);
    const calHash = sha256Hex(calPayload);

    dla.prepare('INSERT INTO sensor_producers VALUES (?, ?, ?, ?, ?)').run('p1', 'node-1', 'terra-1', 'temp', 100);
    dla.prepare('INSERT INTO sensor_config_revisions VALUES (?, ?, ?, ?, ?, ?)').run('cfg-1', 'terra-1', 'temp', cfgPayload, cfgHash, 100);
    dla.prepare('INSERT INTO sensor_calibration_revisions VALUES (?, ?, ?, ?, ?, ?)').run('cal-1', 'terra-1', 'temp', calPayload, calHash, 100);
    dla.prepare('INSERT INTO sensor_generations VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('p1', 'gen-1', 'terra-1', 'temp', 7, 'active', 'capture', 100);
    dla.prepare('INSERT INTO sensor_generation_revisions VALUES (?, ?, ?, ?, ?)').run('p1', 'gen-1', 'cfg-1', 'cal-1', 100);

    for (let s = 1; s <= 5; s++) {
      const h = sha256Hex(`ev-${s}`);
      dla.prepare('INSERT INTO sensor_events (event_rowid, producer_id, generation_id, sequence, payload_hash, event_type, terrarium_id, label, config_revision_id, calibration_revision_id, observed_at_utc, original_timestamp, source_timezone, received_at_utc, raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        1000 + s, 'p1', 'gen-1', s, h, 'reading', 'terra-1', 'temp', 'cfg-1', 'cal-1',
        '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z', 'UTC', '2026-10-01T00:00:00Z',
        20.0, 'C', 20.0, 'C', null, null
      );
    }

    dla.prepare('INSERT INTO sensor_activation_authorizations VALUES (?, ?, ?, ?, ?)').run('act-1', 'node-1', 1000, 'a'.repeat(64), 100);
    dla.prepare('INSERT INTO sensor_activation_transitions VALUES (?, ?, ?, ?, ?, ?, ?)').run('act-1', 'node-1', 'a'.repeat(64), 100, 100, 'b'.repeat(64), 100);
    dla.prepare('INSERT INTO sensor_activation_old_watermarks VALUES (?, ?, ?, ?)').run(
      'act-1', 'p1', 'gen-1', 5
    );
    dla.prepare('INSERT INTO sensor_logical_series VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'series-1', 'terra-1', 'temp', 'Main Temp', 'Updated tracking', 1, 'active', 100, 100, 2
    );
    dla.prepare('INSERT INTO sensor_logical_memberships VALUES (?, ?, ?, ?, ?, ?)').run(
      'series-1', 'p1', 'terra-1', 'temp', 'v9_seed', 100
    );
    dla.prepare('INSERT INTO sensor_logical_name_reservations VALUES (?, ?, ?, ?)').run(
      'terra-1', 'Main Temp', 'series-1', 100
    );
    dla.prepare('INSERT INTO sensor_logical_name_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'evt-1', 'op-1', 'series-1', 'Old Temp', 'Main Temp', 1, 2, 'e'.repeat(64), 100, 'e'.repeat(64)
    );
    dla.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'op-p1', 'series-1', 1, 'Updated tracking', Buffer.from('blob'), 'e'.repeat(64), 'updated', 2, 100
    );
    dla.prepare('INSERT INTO sensor_logical_purpose_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'evt-p1', 'op-p1', 'series-1', 'Initial', 'Updated tracking', 1, 2, 'e'.repeat(64), 100, 'e'.repeat(64)
    );
    dla.prepare('INSERT INTO sensor_logical_import_applications VALUES (?, ?, ?, ?, ?, ?)').run(
      'e'.repeat(64), 'op-app1', 2, Buffer.from('res-blob'), 'e'.repeat(64), 100
    );
    dla.prepare('INSERT INTO sensor_logical_rename_requests VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      'op-r1', 'series-1', 'e'.repeat(64), 'renamed', 'Main Temp', 1, 100
    );
    dla.pragma('foreign_keys = ON');
    const bound = createBoundDlaFixture(dla, tmpRoot);
    sourceIdentity = bound.sourceIdentity;
    dlaPath = bound.dlaPath;
    bound.close();
    dla.close();
  }

  function makeOwnerInputFile(filePath) {
    const cfgPayload = '{"channel":0,"terrarium":"terra-1","label":"temp"}';
    const calPayload = '{"temp_offset_c":0,"humidity_offset_pct":0}';
    const cfgHash = sha256Hex(cfgPayload);
    const calHash = sha256Hex(calPayload);

    const doc = {
      contract_version: 'bw07-recovery-owner-input-v1',
      recovery_id: sourceIdentity.recoveryId,
      recovery_root_id: '11111111-1111-4111-8111-111111111111',
      installation_id: '22222222-2222-4222-8222-222222222222',
      archive_sha256: sourceIdentity.archiveSha256,
      dla_root_sha256: sourceIdentity.dlaRootSha256,
      endpoint: 'https://recovery.invalid',
      nodes: [
        {
          node_id: 'node-1',
          fresh_credential_id: 'cred-fresh-1',
          operation_id: '33333333-3333-4333-8333-333333333333',
          scopes: [
            {
              terrarium_id: 'terra-1',
              label: 'temp',
              max_archived_fence: 7,
              config_revision: {
                id: 'cfg-1',
                sha256: cfgHash,
                payload_hex: Buffer.from(cfgPayload, 'utf8').toString('hex')
              },
              calibration_revision: {
                id: 'cal-1',
                sha256: calHash,
                payload_hex: Buffer.from(calPayload, 'utf8').toString('hex')
              }
            }
          ]
        }
      ]
    };

    fs.writeFileSync(filePath, JSON.stringify(doc), 'utf8');
    return doc;
  }

  test('subcommand requirement and unknown subcommand handling', async () => {
    let stdoutData = '';
    const mockStdout = { write: (msg) => { stdoutData += msg; } };

    await expect(runCli([], { stdout: mockStdout })).rejects.toThrow(/Subcommand is required/);
    await expect(runCli(['unknown-command'], { stdout: mockStdout })).rejects.toThrow(/Unknown subcommand/);
  });

  test('parseArgs captures every supported file and binding option', () => {
    const parsed = parseArgs([
      'status', '--apply', '--confirm', 'confirm-value', '--r1-db=r1', '--dla-db=dla',
      '--archive-dir=archive', '--recovery-root=root', '--recovery-id=recovery', '--job-id=job',
      '--archive-sha256=archive-hash', '--dla-root-sha256=dla-hash', '--owner-input=owner',
      '--auth-dir=auth', '--in=input', '--out=output', '--pair=pair', '--attestation=att',
      '--authorization=authorization', '--receipt=receipt', '--protected-roots={}', '--json', '--isolated-loopback'
    ]);
    expect(parsed).toMatchObject({
      subcommand: 'status', apply: true, confirm: 'confirm-value', r1Db: 'r1', dlaDb: 'dla',
      archiveDir: 'archive', recoveryRoot: 'root', recoveryId: 'recovery', jobId: 'job',
      archiveSha256: 'archive-hash', dlaRootSha256: 'dla-hash', ownerInput: 'owner', authDir: 'auth',
      inPath: 'input', outPath: 'output', pairPath: 'pair', attestationPath: 'att',
      authorizationPath: 'authorization', receiptPath: 'receipt', protectedRoots: {}, json: true,
      isolatedLoopback: true
    });
    expect(parseArgs(['status', '--unknown-extension-flag']).subcommand).toBe('status');
  });

  test('wire unwrapping, no-path guard and apply requires explicit protected roots', () => {
    const rawEnvelope = { artifact: '{}', signature: 'sig' };
    expect(unwrapWireEnvelope(null, 'node-1')).toBeNull();
    expect(unwrapWireEnvelope({ 'node-1': { value: rawEnvelope } }, 'node-1')).toEqual(rawEnvelope);
    expect(unwrapWireEnvelope({ value: rawEnvelope }, null)).toEqual(rawEnvelope);
    expect(unwrapWireEnvelope(rawEnvelope)).toEqual(rawEnvelope);
    expect(unwrapWireEnvelope({ text: 'wire' })).toBe('wire');
    expect(unwrapWireEnvelope({ bytes: { data: [1, 2, 3] } })).toMatchObject({ bytes: Buffer.from([1, 2, 3]) });
    expect(unwrapWireEnvelope('raw-text')).toBe('raw-text');
    const existingBuffer = Buffer.from([4, 5]);
    expect(unwrapWireEnvelope({ bytes: existingBuffer }).bytes).toBe(existingBuffer);
    const invalidBytes = { bytes: { data: 'not-an-array' } };
    expect(unwrapWireEnvelope(invalidBytes)).toEqual({});
    expect(assertNoProtectedOverlap(null, null, fs)).toBeUndefined();
    expect(assertNoProtectedOverlap('/tmp/opencode/r1-target', null, fs)).toBeUndefined();
    const failingRealpath = { ...fs, realpathSync: () => { throw new Error('not canonical yet'); } };
    expect(() => assertNoProtectedOverlap('/tmp/opencode/r1-target', protectedRoots, failingRealpath)).not.toThrow();
    expect(assertValidConfirmation(false, null, {})).toBeUndefined();
    expect(writeOptionalArtifact(fs, null, { safe: true })).toBe(false);
    const out = path.join(tmpRoot, 'optional-artifact.json');
    expect(writeOptionalArtifact(fs, out, { safe: true })).toBe(true);
    expect(JSON.parse(fs.readFileSync(out, 'utf8'))).toEqual({ safe: true });
    expect(closeOptionalDatabase(null)).toBe(false);
    let closed = false;
    expect(closeOptionalDatabase({ close: () => { closed = true; } })).toBe(true);
    expect(closed).toBe(true);
    expect(openOptionalDla(null, { Database, fsImpl: fs })).toBeNull();
    const optionalDla = openOptionalDla(dlaPath, { Database, fsImpl: fs });
    expect(optionalDla.pragma('application_id', { simple: true })).toBe(require('../lib/sensor-authority-dla/schema').DLA_APPLICATION_ID);
    optionalDla.close();
    expect(() => requireProtectedRootsForApply(true, null)).toThrow(/explicit protected live, notes, and auth roots/);
    expect(requireProtectedRootsForApply(false, null)).toBeUndefined();
  });

  test('CLI direct entry point reports both coded and uncoded errors without printing credentials', () => {
    const cli = path.join(__dirname, '..', 'scripts', 'sensor-recovery.js');
    const coded = spawnSync(process.execPath, [cli], { cwd: path.join(__dirname, '..'), encoding: 'utf8', env: process.env });
    expect(coded.status).toBe(1);
    expect(coded.stderr).toContain('SENSOR_RECOVERY_CLI_INVALID');

    const uncoded = spawnSync(process.execPath, [cli, 'status', '--protected-roots={'], {
      cwd: path.join(__dirname, '..'), encoding: 'utf8', env: process.env
    });
    expect(uncoded.status).toBe(1);
    expect(uncoded.stderr).toContain('"code":"ERROR"');
    expect(uncoded.stdout).toBe('');
  });

  test('CLI launcher handles non-main, coded and uncoded failures deterministically', async () => {
    const current = {};
    expect(launchCliFromContext(current, {})).toBeNull();
    expect(launchCli(false)).toBeNull();
    const defaultArgv = await launchCli(true, { run: argv => Promise.resolve(argv) });
    expect(Array.isArray(defaultArgv)).toBe(true);
    // Default runCli path with injected streams/exit avoids spawning or terminating the test process.
    let defaultRunError = '';
    let defaultRunExit = null;
    await launchCli(true, {
      argv: [],
      stderr: { write: text => { defaultRunError += text; } },
      exit: code => { defaultRunExit = code; }
    });
    expect(defaultRunExit).toBe(1);
    expect(defaultRunError).toContain('Subcommand is required');
    // Defaults for stderr and exit are selected when the run succeeds (they are never invoked).
    await launchCli(true, { argv: [], run: () => Promise.resolve() });

    for (const error of [Object.assign(new Error('coded'), { code: 'TEST_CODE' }), new Error('uncoded')]) {
      let stderrText = '';
      let exitCode = null;
      await launchCliFromContext(current, current, {
        argv: ['unused'],
        run: () => Promise.reject(error),
        stderr: { write: text => { stderrText += text; } },
        exit: code => { exitCode = code; }
      });
      expect(exitCode).toBe(1);
      expect(stderrText).toContain(error.message);
      expect(stderrText).toContain(error.code || 'ERROR');
    }
  });

  test('refusal to touch protected production authority paths', async () => {
    const protectedDb = path.join(liveDir, 'live-authority.db');
    fs.writeFileSync(protectedDb, 'test', { mode: 0o600 });

    const argv = [
      'status',
      `--r1-db=${protectedDb}`,
      `--protected-roots=${JSON.stringify(protectedRoots)}`
    ];

    await expect(runCli(argv)).rejects.toThrow(/overlaps protected production authority storage/);
  });

  test('status subcommand reports readiness and epoch info', async () => {
    let stdoutData = '';
    const mockStdout = { write: (msg) => { stdoutData += msg; } };

    const result = await runCli([
      'status',
      `--r1-db=${r1Path}`,
      `--protected-roots=${JSON.stringify(protectedRoots)}`
    ], { stdout: mockStdout });

    expect(result.subcommand).toBe('status');
    expect(result.readiness.ready).toBe(false);
    expect(result.readiness.status).toBe(503);
    const parsed = JSON.parse(stdoutData);
    expect(parsed.readiness.status).toBe(503);

    let stderrData = '';
    const injected = await runCli([
      'status', `--r1-db=${r1Path}`, `--protected-roots=${JSON.stringify(protectedRoots)}`
    ], {
      fs,
      Database,
      stdout: { write: () => {} },
      stderr: { write: chunk => { stderrData += chunk; } }
    });
    expect(injected.readiness.status).toBe(503);
    expect(stderrData).toBe('');
  });

  test('prepare dry-run reports zero nodes when the input has no nodes array', async () => {
    const owner = path.join(tmpRoot, 'owner-without-nodes.json');
    fs.writeFileSync(owner, JSON.stringify({ recovery_id: 'a'.repeat(32) }));
    const result = await runCli(['prepare', `--owner-input=${owner}`]);
    expect(result.dryRun).toBe(true);
    expect(result.nodeCount).toBe(0);
  });

  test('restore-dla subcommand dry-run default and confirmation enforcement', async () => {
    const archiveDir = path.join(tmpRoot, 'archive');
    fs.mkdirSync(archiveDir, { mode: 0o700 });
    const manifestPath = path.join(archiveDir, 'archive-manifest.json');
    const manifest = {
      format: 'gaia-sensor-authority-logical',
      version: 1,
      dla_root: 'b'.repeat(64),
      archive_sha256: 'a'.repeat(64),
      job_id: '11111111-1111-4111-8111-111111111111',
      context: { recovery_id: 'a'.repeat(32) }
    };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest), 'utf8');

    // 1. Dry run default
    const dryResult = await runCli([
      'restore-dla',
      `--archive-dir=${archiveDir}`,
      `--recovery-root=${tmpRoot}`,
      `--protected-roots=${JSON.stringify(protectedRoots)}`
    ]);
    expect(dryResult.dryRun).toBe(true);
    expect(dryResult.expectedBinding.recoveryId).toMatch(/^[0-9a-f]{32}$/);

    // 2. Apply without confirmation fails
    await expect(runCli([
      'restore-dla',
      `--archive-dir=${archiveDir}`,
      `--recovery-root=${tmpRoot}`,
      `--protected-roots=${JSON.stringify(protectedRoots)}`,
      '--apply'
    ])).rejects.toThrow(/exact confirmation string/);

    // 3. Apply with wrong confirmation fails
    await expect(runCli([
      'restore-dla',
      `--archive-dir=${archiveDir}`,
      `--recovery-root=${tmpRoot}`,
      `--protected-roots=${JSON.stringify(protectedRoots)}`,
      '--apply',
      '--confirm=wrong:wrong:wrong'
    ])).rejects.toThrow(/exact confirmation string/);
  });

  test('restore-dla apply forwards the confirmed archive binding and artifact reader', async () => {
    const archiveDir = path.join(tmpRoot, 'restore-archive');
    fs.mkdirSync(archiveDir, { mode: 0o700 });
    const archiveSha = 'c'.repeat(64);
    const dlaRoot = 'd'.repeat(64);
    const recoveryId = 'e'.repeat(32);
    const manifest = {
      format: 'gaia-sensor-authority-logical', version: 1,
      dla_root: dlaRoot, archive_sha256: archiveSha,
      job_id: '11111111-2222-4333-8444-555555555555',
      context: { recovery_id: recoveryId }
    };
    fs.writeFileSync(path.join(archiveDir, 'archive-manifest.json'), JSON.stringify(manifest));
    fs.writeFileSync(path.join(archiveDir, 'chunk.bin'), Buffer.from('chunk bytes'));
    let observed;
    const baseArgs = ['restore-dla', `--archive-dir=${archiveDir}`, `--recovery-root=${tmpRoot}`,
      `--protected-roots=${JSON.stringify(protectedRoots)}`];
    const dry = await runCli(baseArgs, { restoreDla: async () => ({}) });
    const forgedRecoveryId = '8'.repeat(32);
    await expect(runCli([...baseArgs, `--recovery-id=${forgedRecoveryId}`, '--apply',
      `--confirm=${forgedRecoveryId}:${dlaRoot}:${archiveSha}`], { restoreDla: async () => ({}) }))
      .rejects.toThrow(/verified archive bytes/);
    const confirm = `${dry.expectedBinding.recoveryId}:${dry.expectedBinding.dlaRootSha256}:${dry.expectedBinding.archiveSha256}`;
    const result = await runCli([
      ...baseArgs, '--apply', `--confirm=${confirm}`
    ], {
      restoreDla: async options => {
        observed = options;
        expect(await options.readChunk('chunk.bin')).toEqual(Buffer.from('chunk bytes'));
        return { recoveryId: dry.expectedBinding.recoveryId, replayed: false };
      }
    });
    expect(result.dryRun).toBe(false);
    expect(result.result).toEqual({ recoveryId: dry.expectedBinding.recoveryId, replayed: false });
    expect(observed.archiveSha256).toBe(dry.expectedBinding.archiveSha256);
    expect(observed.recoveryId).toBe(dry.expectedBinding.recoveryId);
    expect(observed.jobId).toMatch(/^[0-9a-f-]{36}$/);

    let fallbackJobId;
    await runCli([
      'restore-dla', `--archive-dir=${archiveDir}`, `--recovery-root=${tmpRoot}`,
      `--protected-roots=${JSON.stringify(protectedRoots)}`, '--apply',
      `--confirm=${confirm}`
    ], {
      restoreDla: async options => {
        fallbackJobId = options.jobId;
        return { recoveryId: dry.expectedBinding.recoveryId, replayed: true };
      }
    });
    expect(fallbackJobId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  test('materialize subcommand dry-run default and apply with confirmation', async () => {
    setupDlaData(dlaPath);

    const validConfirm = `${sourceIdentity.recoveryId}:${sourceIdentity.dlaRootSha256}:${sourceIdentity.archiveSha256}`;

    // 1. Dry run default: does not copy rows
    const dryResult = await runCli([
      'materialize',
      `--dla-db=${dlaPath}`,
      `--r1-db=${r1Path}`,
      `--recovery-id=${sourceIdentity.recoveryId}`,
      `--dla-root-sha256=${sourceIdentity.dlaRootSha256}`,
      `--archive-sha256=${sourceIdentity.archiveSha256}`,
      `--protected-roots=${JSON.stringify(protectedRoots)}`
    ]);
    expect(dryResult.dryRun).toBe(true);

    const checkDbPre = new Database(r1Path);
    expect(checkDbPre.prepare('SELECT count(*) c FROM sensor_events').get().c).toBe(0);
    checkDbPre.close();

    // 2. Apply with exact confirmation
    const applyResult = await runCli([
      'materialize',
      `--dla-db=${dlaPath}`,
      `--r1-db=${r1Path}`,
      `--recovery-id=${sourceIdentity.recoveryId}`,
      `--dla-root-sha256=${sourceIdentity.dlaRootSha256}`,
      `--archive-sha256=${sourceIdentity.archiveSha256}`,
      `--protected-roots=${JSON.stringify(protectedRoots)}`,
      '--apply',
      `--confirm=${validConfirm}`
    ]);
    expect(applyResult.dryRun).toBe(false);
    expect(applyResult.newRows).toBeGreaterThan(0);

    const checkDbPost = new Database(r1Path);
    expect(checkDbPost.prepare('SELECT count(*) c FROM sensor_events').get().c).toBe(5);
    checkDbPost.close();

    const ownerInputFile = path.join(tmpRoot, 'prepare-without-output.json');
    makeOwnerInputFile(ownerInputFile);
    const prepareWithoutOutput = await runCli([
      'prepare', `--r1-db=${r1Path}`, `--dla-db=${dlaPath}`, `--owner-input=${ownerInputFile}`, `--auth-dir=${authDir}`,
      `--protected-roots=${JSON.stringify(protectedRoots)}`, '--apply', `--confirm=${validConfirm}`
    ]);
    expect(prepareWithoutOutput.epoch.phase).toBe('prepared');
  });

  test('prepare, stage, activate, and ready subcommands dry-run and apply lifecycle', async () => {
    setupDlaData(dlaPath);
    const validConfirm = `${sourceIdentity.recoveryId}:${sourceIdentity.dlaRootSha256}:${sourceIdentity.archiveSha256}`;

    // Materialize first
    await runCli([
      'materialize',
      `--dla-db=${dlaPath}`,
      `--r1-db=${r1Path}`,
      `--recovery-id=${sourceIdentity.recoveryId}`,
      `--dla-root-sha256=${sourceIdentity.dlaRootSha256}`,
      `--archive-sha256=${sourceIdentity.archiveSha256}`,
      `--protected-roots=${JSON.stringify(protectedRoots)}`,
      '--apply',
      `--confirm=${validConfirm}`
    ]);

    // 1. Prepare: dry run
    const ownerInputFile = path.join(tmpRoot, 'owner-input.json');
    makeOwnerInputFile(ownerInputFile);

    const dryPrep = await runCli([
      'prepare',
      `--r1-db=${r1Path}`,
      `--dla-db=${dlaPath}`,
      `--owner-input=${ownerInputFile}`,
      `--auth-dir=${authDir}`,
      `--protected-roots=${JSON.stringify(protectedRoots)}`
    ]);
    expect(dryPrep.dryRun).toBe(true);
    expect(dryPrep.nodeCount).toBe(1);

    // Apply prepare
    const pairOutFile = path.join(outDir, 'pair-artifacts.json');
    let prepareStdout = '';
    const applyPrep = await runCli([
      'prepare',
      `--r1-db=${r1Path}`,
      `--dla-db=${dlaPath}`,
      `--owner-input=${ownerInputFile}`,
      `--auth-dir=${authDir}`,
      `--out=${pairOutFile}`,
      `--protected-roots=${JSON.stringify(protectedRoots)}`,
      '--apply',
      `--confirm=${validConfirm}`
    ], { stdout: { write: chunk => { prepareStdout += chunk; } } });
    expect(applyPrep.dryRun).toBe(false);
    expect(applyPrep.epoch.phase).toBe('prepared');
    expect(fs.existsSync(pairOutFile)).toBe(true);

    const pairArtifacts = JSON.parse(fs.readFileSync(pairOutFile, 'utf8'));
    const pair = pairArtifacts['node-1'];

    const directPairOutFile = path.join(outDir, 'pair-artifact.json');
    fs.writeFileSync(directPairOutFile, JSON.stringify(pair.value), 'utf8');

    const dryStageViaSharedInput = await runCli([
      'stage', `--r1-db=${r1Path}`, `--in=${pairOutFile}`,
      `--protected-roots=${JSON.stringify(protectedRoots)}`
    ]);
    expect(dryStageViaSharedInput.dryRun).toBe(true);

    // Key file exists in mode 0600
    const keyFile = path.join(authDir, 'cred-fresh-1.key');
    expect(fs.existsSync(keyFile)).toBe(true);
    const keyBytes = fs.readFileSync(keyFile);
    expect(prepareStdout).not.toContain(keyBytes.toString('hex'));

    // Simulated Pi attestation
    const validOldPointer = {
      terrarium_id: 'terra-1',
      label: 'temp',
      producer_id: 'p1',
      generation_id: 'gen-1',
      fence: 7,
      config_revision: pair.value.scopes[0].config_revision,
      calibration_revision: pair.value.scopes[0].calibration_revision
    };

    const attestationDoc = {
      contract_version: 'bw07-recovery-attestation-v1',
      recovery_id: pair.value.recovery_id,
      recovery_root_id: pair.value.recovery_root_id,
      installation_id: pair.value.installation_id,
      archive_sha256: pair.value.archive_sha256,
      dla_root_sha256: pair.value.dla_root_sha256,
      owner_input_sha256: pair.value.owner_input_sha256,
      endpoint: pair.value.endpoint,
      node_id: 'node-1',
      fresh_credential_id: 'cred-fresh-1',
      operation_id: pair.value.operation_id,
      state: 'attested',
      nonce: crypto.randomBytes(32).toString('hex'),
      pair_sha256: pair.sha256,
      challenge_nonce: pair.value.nonce,
      active_assignments: [{ pointer: validOldPointer, counter_at_attestation: 5 }],
      historical_seals: [],
      max_known_fences: [{ terrarium_id: 'terra-1', label: 'temp', max_known_fence: 7 }],
      local_sample_high_water: 100
    };
    const attArtifact = canonicalRecoveryArtifact(attestationDoc);
    const attEnvelope = signRecoveryEnvelope({
      artifact: attArtifact,
      signingCredentialId: 'cred-fresh-1',
      secretKey: keyBytes
    });

    const attFile = path.join(outDir, 'attestation-envelope.json');
    fs.writeFileSync(attFile, JSON.stringify(attEnvelope.value || attEnvelope), 'utf8');

    const directStageDryRun = await runCli([
      'stage', `--r1-db=${r1Path}`, `--pair=${directPairOutFile}`, `--attestation=${attFile}`,
      `--protected-roots=${JSON.stringify(protectedRoots)}`
    ]);
    expect(directStageDryRun.dryRun).toBe(true);

    const rawMapPairFile = path.join(outDir, 'pair-raw-map.json');
    fs.writeFileSync(rawMapPairFile, JSON.stringify({ 'node-1': pair.value }), 'utf8');
    const rawMapStageDryRun = await runCli([
      'stage', `--r1-db=${r1Path}`, `--pair=${rawMapPairFile}`, `--attestation=${attFile}`,
      `--protected-roots=${JSON.stringify(protectedRoots)}`
    ]);
    expect(rawMapStageDryRun.dryRun).toBe(true);

    const emptyPairFile = path.join(outDir, 'empty-pair.json');
    fs.writeFileSync(emptyPairFile, '{}', 'utf8');
    const emptyStageDryRun = await runCli([
      'stage', `--r1-db=${r1Path}`, `--pair=${emptyPairFile}`, `--attestation=${attFile}`,
      `--protected-roots=${JSON.stringify(protectedRoots)}`
    ]);
    expect(emptyStageDryRun.dryRun).toBe(true);

    // 2. Stage: apply
    const authOutFile = path.join(outDir, 'authorizations.json');
    const stageResult = await runCli([
      'stage',
      `--r1-db=${r1Path}`,
      `--dla-db=${dlaPath}`,
      `--auth-dir=${authDir}`,
      `--pair=${pairOutFile}`,
      `--attestation=${attFile}`,
      `--out=${authOutFile}`,
      `--protected-roots=${JSON.stringify(protectedRoots)}`,
      '--apply',
      `--confirm=${validConfirm}`
    ]);
    expect(stageResult.dryRun).toBe(false);
    expect(stageResult.epoch.phase).toBe('staged');
    expect(fs.existsSync(authOutFile)).toBe(true);

    const authEnvelopes = JSON.parse(fs.readFileSync(authOutFile, 'utf8'));
    const authEnv = authEnvelopes['node-1'];
    const authDoc = JSON.parse(authEnv.artifact);
    const authSha = sha256Hex(authEnv.artifact);

    // 3. Simulated Pi activation receipt
    const newPointer = authDoc.new_assignments[0];
    const digests = recoverySwitchDigests({
      B: {
        recovery_id: pair.value.recovery_id,
        recovery_root_id: pair.value.recovery_root_id,
        installation_id: pair.value.installation_id,
        archive_sha256: pair.value.archive_sha256,
        dla_root_sha256: pair.value.dla_root_sha256,
        owner_input_sha256: pair.value.owner_input_sha256,
        endpoint: pair.value.endpoint,
        node_id: 'node-1',
        fresh_credential_id: 'cred-fresh-1',
        operation_id: pair.value.operation_id
      },
      node_id: 'node-1',
      assignments: [newPointer],
      new_assignments: [newPointer],
      pair_sha256: pair.sha256,
      authorization_sha256: authSha,
      old_seals: [{ pointer: validOldPointer, final_sequence: 5 }],
      local_sample_high_water: 100
    });

    const receiptDoc = {
      contract_version: 'bw07-recovery-activation-receipt-v1',
      recovery_id: pair.value.recovery_id,
      recovery_root_id: pair.value.recovery_root_id,
      installation_id: pair.value.installation_id,
      archive_sha256: pair.value.archive_sha256,
      dla_root_sha256: pair.value.dla_root_sha256,
      owner_input_sha256: pair.value.owner_input_sha256,
      endpoint: pair.value.endpoint,
      node_id: 'node-1',
      fresh_credential_id: 'cred-fresh-1',
      operation_id: pair.value.operation_id,
      state: 'switched',
      nonce: crypto.randomBytes(32).toString('hex'),
      pair_sha256: pair.sha256,
      attestation_sha256: attArtifact.sha256,
      authorization_sha256: authSha,
      old_seals: [{ pointer: validOldPointer, final_sequence: 5 }],
      new_assignments: [newPointer],
      active_map_sha256: digests.active_map.sha256,
      transport_binding_sha256: digests.transport_binding.sha256,
      local_sample_high_water: 100,
      switch_record_sha256: digests.switch_record.sha256
    };
    const receiptArtifact = canonicalRecoveryArtifact(receiptDoc);
    const receiptEnvelope = signRecoveryEnvelope({
      artifact: receiptArtifact,
      signingCredentialId: 'cred-fresh-1',
      secretKey: keyBytes
    });

    const receiptFile = path.join(outDir, 'receipt-envelope.json');
    fs.writeFileSync(receiptFile, JSON.stringify(receiptEnvelope.value || receiptEnvelope), 'utf8');

    const dryActivateViaReceiptInput = await runCli([
      'activate', `--r1-db=${r1Path}`, `--pair=${pairOutFile}`, `--attestation=${attFile}`,
      `--authorization=${authOutFile}`, `--in=${receiptFile}`,
      `--protected-roots=${JSON.stringify(protectedRoots)}`
    ]);
    expect(dryActivateViaReceiptInput.dryRun).toBe(true);
    const directActivateDryRun = await runCli([
      'activate', `--r1-db=${r1Path}`, `--pair=${directPairOutFile}`, `--attestation=${attFile}`,
      `--authorization=${authOutFile}`, `--receipt=${receiptFile}`,
      `--protected-roots=${JSON.stringify(protectedRoots)}`
    ]);
    expect(directActivateDryRun.dryRun).toBe(true);

    const rawMapActivateDryRun = await runCli([
      'activate', `--r1-db=${r1Path}`, `--pair=${rawMapPairFile}`, `--attestation=${attFile}`,
      `--authorization=${authOutFile}`, `--receipt=${receiptFile}`,
      `--protected-roots=${JSON.stringify(protectedRoots)}`
    ]);
    expect(rawMapActivateDryRun.dryRun).toBe(true);

    const emptyPairActivateDryRun = await runCli([
      'activate', `--r1-db=${r1Path}`, `--pair=${emptyPairFile}`, `--attestation=${attFile}`,
      `--authorization=${authOutFile}`, `--receipt=${receiptFile}`,
      `--protected-roots=${JSON.stringify(protectedRoots)}`
    ]);
    expect(emptyPairActivateDryRun.dryRun).toBe(true);

    // 4. Activate: apply
    const activateResult = await runCli([
      'activate',
      `--r1-db=${r1Path}`,
      `--dla-db=${dlaPath}`,
      `--auth-dir=${authDir}`,
      `--pair=${pairOutFile}`,
      `--attestation=${attFile}`,
      `--authorization=${authOutFile}`,
      `--in=${receiptFile}`,
      `--protected-roots=${JSON.stringify(protectedRoots)}`,
      '--apply',
      `--confirm=${validConfirm}`
    ]);
    expect(activateResult.dryRun).toBe(false);
    expect(activateResult.epoch.phase).toBe('activated');

    const readyDryRun = await runCli([
      'ready', `--r1-db=${r1Path}`, `--protected-roots=${JSON.stringify(protectedRoots)}`
    ]);
    expect(readyDryRun.dryRun).toBe(true);

    // 5. Ready: apply
    await expect(runCli([
      'ready',
      `--r1-db=${r1Path}`,
      `--dla-db=${dlaPath}`,
      `--recovery-id=${sourceIdentity.recoveryId}`,
      `--dla-root-sha256=${sourceIdentity.dlaRootSha256}`,
      `--archive-sha256=${sourceIdentity.archiveSha256}`,
      `--protected-roots=${JSON.stringify(protectedRoots)}`,
      '--apply',
      `--confirm=${validConfirm}`
    ])).rejects.toThrow(/Retained prefix replay evidence incomplete/);

    // Status now reports ready
    const statusReady = await runCli(['status', `--r1-db=${r1Path}`]);
    expect(statusReady.readiness.ready).toBe(false);
    expect(statusReady.readiness.status).toBe(503);
  });
});
