'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, fork, spawnSync } = require('child_process');
const { createSourceRetentionTestRepository } = require('../scripts/delivery/source-history-isolation');
const { waitForChildClose } = require('./helpers/delivery-waits');
const historyControl = require('../scripts/delivery/source-history-control');
const { inspectUnboundTerminalEvidence } = require('../scripts/delivery/source-supervision-evidence');
const { recordedHistoryUnbound, recordedHistoryOperation, recordedLegacyHistoryOperation } =
  require('./helpers/source-history-native-fixture');

describe('native source-history fixture lane', () => {
  let repository;
  beforeEach(() => {
    repository = createSourceRetentionTestRepository();
    historyControl.initializeSourceHistoryControl(repository);
  });
  afterEach(() => repository.cleanup());

  test('publishes a genuine unbound native terminal record', async () => {
    const seeded = await recordedHistoryUnbound(repository);
    expect(seeded).toMatchObject({ operationId: null, result: { ok: true, cleanup: 'confirmed' } });
    expect(inspectUnboundTerminalEvidence(repository.cwd, seeded.requestId).requestId).toBe(seeded.requestId);
    expect(() => inspectUnboundTerminalEvidence(repository.cwd, 'f'.repeat(32))).toThrow();
  });

  test('rejects forged or mismatched fixture brands before allocating', async () => {
    expect(() => recordedHistoryUnbound({ ...repository })).toThrow();
    expect(() => recordedHistoryUnbound(repository, '/tmp')).toThrow();
  });

  test('records a real isolated PR operation through the public CLI path', async () => {
    const result = await recordedHistoryOperation(repository, 'pr');
    expect(result).toMatchObject({ result: { ok: true, number: 41, created: true } });
  });

  test('bare and unticketed IPC legacy launches cannot write an unbranded repository', async () => {
    const cwd = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'unbranded-native-fixture-'));
    try {
      execFileSync('/usr/bin/git', ['init', '-q', '--template='], { cwd, env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' } });
      const common = path.join(cwd, '.git');
      fs.chmodSync(common, 0o700);
      const snapshot = () => {
        const entries = [];
        const visit = directory => {
          for (const name of fs.readdirSync(directory).sort()) {
            const file = path.join(directory, name), stat = fs.lstatSync(file);
            entries.push([path.relative(cwd, file), stat.dev, stat.ino, stat.mode, stat.size,
              stat.isFile() ? fs.readFileSync(file).toString('base64') : null]);
            if (stat.isDirectory()) visit(file);
          }
        };
        visit(cwd);
        return entries;
      };
      const before = snapshot();
      for (const mode of ['legacy-operation', 'legacy-worker-operation']) {
        const args = [path.resolve(__dirname, 'helpers/source-history-native-fixture.js'), mode, cwd, common, 'pr'];
        const env = { PATH: '/usr/bin:/bin', LC_ALL: 'C', LANG: 'C', TMPDIR: os.tmpdir() };
        const bare = spawnSync(process.execPath, args,
          { cwd, env,
            encoding: 'utf8', timeout: 15000 });
        expect(bare.status).not.toBe(0);
        expect(bare.signal).toBeNull();
        const child = fork(args[0], args.slice(1), { cwd, env, execArgv: [],
          stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
        const closed = waitForChildClose(child, { timeoutMs: 15000 });
        const end = closed;
        child.send({ kind: 'native-fixture-ticket-v1', role: mode,
          name: `.native-fixture-launch-${'a'.repeat(64)}.json` }, error => {
          if (error && child.exitCode === null) child.kill('SIGTERM');
        });
        const status = await end;
        expect(status.code).not.toBe(0);
        expect(status.signal).toBeNull();
        expect(snapshot()).toEqual(before);
      }
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('branded legacy controller and nested worker record a verified PR without v2 adoption', async () => {
    const legacy = createSourceRetentionTestRepository();
    try {
      const result = await recordedLegacyHistoryOperation(legacy, 'pr');
      expect(result).toMatchObject({ result: { ok: true, number: 41, created: true } });
      expect(fs.existsSync(path.join(legacy.common, 'delivery-source-history-v2'))).toBe(false);
    } finally { legacy.cleanup(); }
  });
});
