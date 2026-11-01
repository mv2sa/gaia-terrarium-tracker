'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const {
  verifyInstalledRepositoryHook,
  preparePrivateHook,
  writeHookWitness,
  verifyHookWitness
} = require('../scripts/delivery/source-hook');
const { runDeliveryHookEntry } = require('../scripts/delivery/delivery-hook-entry');
const { receiptStore, reusableReceipt, bootId } = require('../scripts/local-ci/gate-receipt');
const { ALL_STAGE_COMMANDS, commandIdentity } = require('../scripts/local-ci/command-manifest');

const IDENTITIES = [
  'fingerprint',
  'candidateTree',
  'sourceDigest',
  'policyDigest',
  'dependencyDigest',
  'toolchainDigest',
  'environmentDigest',
  'comparisonBase'
];

const identity = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Marcos Santanna',
  GIT_COMMITTER_NAME: 'Marcos Santanna',
  GIT_AUTHOR_EMAIL: '2573094+mv2sa@users.noreply.github.com',
  GIT_COMMITTER_EMAIL: '2573094+mv2sa@users.noreply.github.com',
  LC_ALL: 'C'
};

const head = 'a'.repeat(40), tree = 'b'.repeat(40), base = 'c'.repeat(40), other = 'e'.repeat(40), fp = 'f'.repeat(64);
const pin = { repo: 'owner/repo', head, tree, branch: 'topic', base: 'master', baseOid: base };
const accepted = { runId: 'run-1', fingerprint: fp, candidateTree: tree, comparisonBase: base };

describe('source delivery hook verification and descriptor contracts', () => {
  let tmpDir;
  beforeEach(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'source-hook-test-')));
    fs.chmodSync(tmpDir, 0o700);
  });
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('verifyInstalledRepositoryHook accepts enabled hook and checker', () => {
    fs.mkdirSync(path.join(tmpDir, '.husky/_'), { recursive: true });
    fs.chmodSync(path.join(tmpDir, '.husky'), 0o700);
    fs.chmodSync(path.join(tmpDir, '.husky/_'), 0o700);
    fs.writeFileSync(path.join(tmpDir, '.husky/_/h'), '#!/bin/sh\n', { mode: 0o755 });
    fs.chmodSync(path.join(tmpDir, '.husky/_/h'), 0o755);
    fs.writeFileSync(path.join(tmpDir, '.husky/_/pre-push'), '#!/bin/sh\n. "$(dirname "$0")/h"\n', { mode: 0o755 });
    fs.chmodSync(path.join(tmpDir, '.husky/_/pre-push'), 0o755);
    fs.mkdirSync(path.join(tmpDir, 'scripts/local-ci'), { recursive: true });
    fs.chmodSync(path.join(tmpDir, 'scripts'), 0o700);
    fs.chmodSync(path.join(tmpDir, 'scripts/local-ci'), 0o700);
    fs.writeFileSync(path.join(tmpDir, '.husky/pre-push'), '#!/bin/sh\nnode scripts/local-ci/pre-push.js "$@"\n', { mode: 0o755 });
    fs.chmodSync(path.join(tmpDir, '.husky/pre-push'), 0o755);
    fs.writeFileSync(path.join(tmpDir, 'scripts/local-ci/pre-push.js'), 'function runPrePush() {}\nmodule.exports = { runPrePush };\n', { mode: 0o644 });
    fs.chmodSync(path.join(tmpDir, 'scripts/local-ci/pre-push.js'), 0o644);

    const execImpl = (cmd, args) => {
      if (args.includes('core.hooksPath')) return '.husky/_\n';
      return '';
    };

    const result = verifyInstalledRepositoryHook({ cwd: tmpDir, execFileSyncImpl: execImpl });
    expect(result.verified).toBe(true);
  });

  test('normalizeReviewAssertions enforces strict typed schema', () => {
    const { normalizeReviewAssertions } = require('../scripts/delivery/review-assertions');
    expect(normalizeReviewAssertions({ designReviewed: true })).toEqual({ designReviewed: true });
    expect(normalizeReviewAssertions({ designReviewed: false })).toBeUndefined();
    expect(normalizeReviewAssertions(undefined, { DESIGN_REVIEWED: '1' })).toEqual({ designReviewed: true });
    expect(normalizeReviewAssertions(undefined, { DESIGN_REVIEWED: '0' })).toBeUndefined();
    expect(() => normalizeReviewAssertions({ designReviewed: '1' })).toThrow();
    expect(() => normalizeReviewAssertions({ unknownKey: true })).toThrow();
    expect(() => normalizeReviewAssertions('design-reviewed')).toThrow();
    expect(() => normalizeReviewAssertions(['design-reviewed'])).toThrow();
  });

  test.each([
    'symlink',
    'group-writable',
    'config-dev-null',
    'config-missing',
    'config-wrong',
    'missing-checker'
  ])(
    'verifyInstalledRepositoryHook refuses unsafe hook configuration %s',
    kind => {
      fs.mkdirSync(path.join(tmpDir, '.husky/_'), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, '.husky/_/h'), '#!/bin/sh\n', { mode: 0o755 });
      fs.writeFileSync(path.join(tmpDir, '.husky/_/pre-push'), '#!/bin/sh\n. "$(dirname "$0")/h"\n', { mode: 0o755 });
      fs.mkdirSync(path.join(tmpDir, 'scripts/local-ci'), { recursive: true });
      const hookFile = path.join(tmpDir, '.husky/pre-push');
      fs.writeFileSync(hookFile, '#!/bin/sh\nnode scripts/local-ci/pre-push.js "$@"\n', { mode: 0o755 });
      const checkerFile = path.join(tmpDir, 'scripts/local-ci/pre-push.js');
      fs.writeFileSync(checkerFile, 'module.exports = {};\n', { mode: 0o644 });

      let execImpl = (cmd, args) => {
        if (args.includes('core.hooksPath')) return '.husky/_\n';
        return '';
      };

      if (kind === 'symlink') {
        const realTarget = path.join(tmpDir, 'real-hook');
        fs.writeFileSync(realTarget, '#!/bin/sh\nnode scripts/local-ci/pre-push.js\n', { mode: 0o755 });
        fs.unlinkSync(hookFile);
        fs.symlinkSync(realTarget, hookFile);
      } else if (kind === 'group-writable') {
        fs.chmodSync(hookFile, 0o775);
      } else if (kind === 'config-dev-null') {
        execImpl = (cmd, args) => {
          if (args.includes('core.hooksPath')) return '/dev/null\n';
          return '';
        };
      } else if (kind === 'config-missing') {
        execImpl = () => '';
      } else if (kind === 'config-wrong') {
        execImpl = (cmd, args) => {
          if (args.includes('core.hooksPath')) return '.git/hooks\n';
          return '';
        };
      } else if (kind === 'missing-checker') {
        fs.unlinkSync(checkerFile);
      }
      expect(() => verifyInstalledRepositoryHook({ cwd: tmpDir, execFileSyncImpl: execImpl })).toThrow();
    }
  );

  test.each([
    'shim-exists-tracked-missing',
    'shim-exists-tracked-stub-exit-zero',
    'shim-exists-tracked-empty',
    'shim-missing-h',
    'shim-missing-pre-push',
    'skip-bypass',
    'husky-zero',
    'world-writable'
  ])(
    'verifyInstalledRepositoryHook refuses %s hook',
    kind => {
      fs.mkdirSync(path.join(tmpDir, '.husky/_'), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, 'scripts/local-ci'), { recursive: true });
      const checkerFile = path.join(tmpDir, 'scripts/local-ci/pre-push.js');
      fs.writeFileSync(checkerFile, 'module.exports = {};\n', { mode: 0o644 });

      if (kind !== 'shim-missing-h') {
        fs.writeFileSync(path.join(tmpDir, '.husky/_/h'), '#!/bin/sh\n', { mode: 0o755 });
      }
      if (kind !== 'shim-missing-pre-push') {
        fs.writeFileSync(path.join(tmpDir, '.husky/_/pre-push'), '#!/bin/sh\n. "$(dirname "$0")/h"\n', { mode: 0o755 });
      }

      const hookFile = path.join(tmpDir, '.husky/pre-push');
      if (kind === 'shim-exists-tracked-missing') {
        // tracked hook file intentionally omitted
      } else if (kind === 'shim-exists-tracked-stub-exit-zero') {
        fs.writeFileSync(hookFile, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      } else if (kind === 'shim-exists-tracked-empty') {
        fs.writeFileSync(hookFile, '   \n', { mode: 0o755 });
      } else if (kind === 'skip-bypass') {
        fs.writeFileSync(hookFile, '#!/bin/sh\n[ "$SKIP" = 1 ] && exit 0\nnode scripts/local-ci/pre-push.js\n', { mode: 0o755 });
      } else if (kind === 'husky-zero') {
        fs.writeFileSync(hookFile, '#!/bin/sh\nHUSKY=0 node scripts/local-ci/pre-push.js\n', { mode: 0o755 });
      } else if (kind === 'world-writable') {
        fs.writeFileSync(hookFile, '#!/bin/sh\nnode scripts/local-ci/pre-push.js\n');
        fs.chmodSync(hookFile, 0o777);
      }

      const execImpl = (cmd, args) => {
        if (args.includes('core.hooksPath')) return '.husky/_\n';
        return '';
      };

      expect(() => verifyInstalledRepositoryHook({ cwd: tmpDir, execFileSyncImpl: execImpl })).toThrow();
    }
  );

  test('preparePrivateHook generates pinned launcher with mode 0o700 and descriptor mode 0o600', () => {
    const setup = preparePrivateHook({
      cwd: tmpDir,
      stateDir: tmpDir,
      pin,
      acceptanceIdentity: accepted,
      operationId: '1'.repeat(32),
      requestIdentity: '2'.repeat(64),
      expectedRemoteOid: base,
      designReviewed: '1'
    });
    try {
      expect(fs.existsSync(setup.hooksPath)).toBe(true);
      const dirStat = fs.statSync(setup.hooksPath);
      expect(dirStat.mode & 0o777).toBe(0o700);

      const descStat = fs.statSync(setup.descriptorPath);
      expect(descStat.mode & 0o777).toBe(0o600);

      const launcherStat = fs.statSync(path.join(setup.hooksPath, 'pre-push'));
      expect(launcherStat.mode & 0o777).toBe(0o700);

      const launcherContent = fs.readFileSync(path.join(setup.hooksPath, 'pre-push'), 'utf8');
      expect(launcherContent).toContain('set -e');
      expect(launcherContent).toContain('unset NODE_OPTIONS NODE_PATH');
      expect(launcherContent).toContain('delivery-hook-entry.js');
      expect(launcherContent).toContain('--descriptor');

      expect(setup.descriptor).toMatchObject({
        operationId: '1'.repeat(32),
        requestIdentity: '2'.repeat(64),
        destination: 'owner/repo:refs/heads/topic',
        head,
        tree,
        base: 'master',
        baseOid: base,
        runId: 'run-1',
        fingerprint: fp,
        expectedRemoteOid: base,
        designReviewed: true
      });
    } finally {
      setup.cleanup();
    }
    expect(fs.existsSync(setup.hooksPath)).toBe(false);
  });

  test('preparePrivateHook refuses symlink or public stateDir and leaks no stdout debug', () => {
    const realDir = path.join(tmpDir, 'real-state');
    fs.mkdirSync(realDir, { mode: 0o700 });
    const symlinkDir = path.join(tmpDir, 'symlink-state');
    fs.symlinkSync(realDir, symlinkDir);
    expect(() => preparePrivateHook({
      cwd: tmpDir,
      stateDir: symlinkDir,
      pin,
      acceptanceIdentity: accepted,
      operationId: '1'.repeat(32),
      requestIdentity: '2'.repeat(64),
      expectedRemoteOid: base
    })).toThrow(/Noncanonical hook path|Unsafe hook path permissions|Unsafe state directory/);

    const publicDir = path.join(tmpDir, 'public-state');
    fs.mkdirSync(publicDir, { mode: 0o775 });
    expect(() => preparePrivateHook({
      cwd: tmpDir,
      stateDir: publicDir,
      pin,
      acceptanceIdentity: accepted,
      operationId: '1'.repeat(32),
      requestIdentity: '2'.repeat(64),
      expectedRemoteOid: base
    })).toThrow(/Noncanonical hook path|Unsafe hook path permissions|Unsafe state directory/);

    const logSpy = jest.spyOn(console, 'log');
    try {
      expect(() => verifyHookWitness({
        witnessPath: path.join(tmpDir, 'non-existent-witness.json'),
        operationId: '1'.repeat(32),
        requestIdentity: '2'.repeat(64),
        pin,
        acceptanceIdentity: accepted
      })).toThrow();
      expect(logSpy.mock.calls.some(([msg]) => typeof msg === 'string' && msg.includes('DEBUG'))).toBe(false);
    } finally {
      logSpy.mockRestore();
    }
  });

  test('writeHookWitness and verifyHookWitness enforce atomic mode 0o600 and digest matching', () => {
    const witnessPath = path.join(tmpDir, 'witness.json');
    const data = {
      operationId: '1'.repeat(32),
      requestIdentity: '2'.repeat(64),
      destination: 'owner/repo:refs/heads/topic',
      head,
      tree,
      baseOid: base,
      runId: 'run-1',
      fingerprint: accepted.fingerprint,
      witnessedAt: 1000
    };
    writeHookWitness(witnessPath, data);

    const stat = fs.statSync(witnessPath);
    expect(stat.mode & 0o077).toBe(0);

    expect(verifyHookWitness({
      witnessPath,
      operationId: data.operationId,
      requestIdentity: data.requestIdentity,
      pin,
      acceptanceIdentity: accepted
    })).toBe(true);

    const parsed = JSON.parse(fs.readFileSync(witnessPath, 'utf8'));
    parsed.checksum = '0'.repeat(64);
    delete parsed.digest;
    fs.writeFileSync(witnessPath, JSON.stringify(parsed), { mode: 0o600 });
    expect(() => verifyHookWitness({
      witnessPath,
      operationId: data.operationId,
      requestIdentity: data.requestIdentity,
      pin,
      acceptanceIdentity: accepted
    })).toThrow();
  });
});

describe('runDeliveryHookEntry stdin tuples and scope validation', () => {
  let tmpDir, descriptorPath, descriptor, fullCandidate, fullReceipt, store;
  beforeEach(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'source-hook-tuples-')));
    fs.chmodSync(tmpDir, 0o700);
    descriptor = {
      version: 1,
      operationId: 'a'.repeat(32),
      requestIdentity: 'b'.repeat(64),
      destination: 'owner/repo:refs/heads/topic',
      branch: 'topic',
      head,
      tree,
      base: 'master',
      baseOid: base,
      runId: 'run-1',
      fingerprint: fp,
      expectedRemoteOid: base,
      designReviewed: true,
      witnessPath: path.join(tmpDir, 'witness.json')
    };
    descriptorPath = path.join(tmpDir, 'descriptor.json');
    fs.writeFileSync(descriptorPath, JSON.stringify(descriptor), { mode: 0o600 });

    fullCandidate = {
      fingerprint: fp,
      candidateTree: tree,
      sourceDigest: 'source',
      policyDigest: 'policy',
      dependencyDigest: 'deps',
      toolchainDigest: 'tools',
      environmentDigest: 'env',
      comparisonBase: base
    };

    const commands = ALL_STAGE_COMMANDS.map(commandIdentity);
    const now = Date.now();
    fullReceipt = {
      ...fullCandidate,
      version: 1,
      status: 'passed',
      runId: 'run-1',
      bootId: bootId(),
      startedAt: now - 1000,
      endedAt: now - 500,
      commands: commands.map(id => ({ id, status: 'pass' }))
    };

    store = () => ({
      read: () => fullReceipt
    });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('accepts standard ref push tuple and writes witness before success', async () => {
    const input = `refs/heads/topic ${head} refs/heads/topic ${base}\n`;
    let seenDesignReviewed;
    const runPrePushImpl = jest.fn(async () => {
      seenDesignReviewed = process.env.DESIGN_REVIEWED;
      return {
        ok: true,
        tree,
        gate: { success: true, candidateTree: tree, runId: 'run-1', fingerprint: fp, verifiedCandidate: fullCandidate }
      };
    });
    const originalDesignReviewed = process.env.DESIGN_REVIEWED;
    const result = await runDeliveryHookEntry({
      cwd: tmpDir,
      descriptorPath,
      input,
      argv: ['origin', 'https://github.com/owner/repo.git'],
      runPrePushImpl,
      receiptStoreImpl: store,
      reusableReceiptImpl: reusableReceipt
    });
    expect(result.ok).toBe(true);
    expect(fs.existsSync(descriptor.witnessPath)).toBe(true);
    expect(runPrePushImpl).toHaveBeenCalledTimes(1);
    expect(seenDesignReviewed).toBe('1');
    expect(process.env.DESIGN_REVIEWED).toBe(originalDesignReviewed);
  });

  test('accepts OID source push tuple with matching destination ref and writes witness', async () => {
    const input = `${head} ${head} refs/heads/topic ${base}\n`;
    const runPrePushImpl = jest.fn(async () => ({
      ok: true,
      tree,
      gate: { success: true, candidateTree: tree, runId: 'run-1', fingerprint: fp, verifiedCandidate: fullCandidate }
    }));
    const result = await runDeliveryHookEntry({
      cwd: tmpDir,
      descriptorPath,
      input,
      argv: ['origin', 'https://github.com/owner/repo.git'],
      runPrePushImpl,
      receiptStoreImpl: store,
      reusableReceiptImpl: reusableReceipt
    });
    expect(result.ok).toBe(true);
    expect(fs.existsSync(descriptor.witnessPath)).toBe(true);
  });

  test('accepts HEAD source push tuple with matching destination ref and writes witness', async () => {
    const input = `HEAD ${head} refs/heads/topic ${base}\n`;
    const runPrePushImpl = jest.fn(async () => ({
      ok: true,
      tree,
      gate: { success: true, candidateTree: tree, runId: 'run-1', fingerprint: fp, verifiedCandidate: fullCandidate }
    }));
    const result = await runDeliveryHookEntry({
      cwd: tmpDir,
      descriptorPath,
      input,
      argv: ['origin', 'https://github.com/owner/repo.git'],
      runPrePushImpl,
      receiptStoreImpl: store,
      reusableReceiptImpl: reusableReceipt
    });
    expect(result.ok).toBe(true);
    expect(fs.existsSync(descriptor.witnessPath)).toBe(true);
  });

  test('refuses invalid localRef that is neither headOID, branchRef nor HEAD', async () => {
    const input = `refs/heads/other ${head} refs/heads/topic ${base}\n`;
    const runPrePushImpl = jest.fn(async () => ({
      ok: true,
      tree,
      gate: { success: true, candidateTree: tree, runId: 'run-1', fingerprint: fp, verifiedCandidate: fullCandidate }
    }));
    await expect(runDeliveryHookEntry({
      cwd: tmpDir,
      descriptorPath,
      input,
      argv: ['origin', 'https://github.com/owner/repo.git'],
      runPrePushImpl,
      receiptStoreImpl: store
    })).rejects.toThrow(/Scope mismatch/);
    expect(fs.existsSync(descriptor.witnessPath)).toBe(false);
    expect(runPrePushImpl).not.toHaveBeenCalled();
  });

  test('refuses scope mismatch (different remote branch)', async () => {
    const input = `refs/heads/other ${head} refs/heads/other ${base}\n`;
    const runPrePushImpl = jest.fn(async () => ({ ok: true, tree }));
    await expect(runDeliveryHookEntry({
      cwd: tmpDir,
      descriptorPath,
      input,
      argv: ['origin', 'https://github.com/owner/repo.git'],
      runPrePushImpl,
      receiptStoreImpl: store
    })).rejects.toThrow(/Scope mismatch/);
    expect(fs.existsSync(descriptor.witnessPath)).toBe(false);
    expect(runPrePushImpl).not.toHaveBeenCalled();
  });

  test('refuses head mismatch (wrong outgoing commit)', async () => {
    const input = `refs/heads/topic ${other} refs/heads/topic ${base}\n`;
    const runPrePushImpl = jest.fn(async () => ({ ok: true, tree }));
    await expect(runDeliveryHookEntry({
      cwd: tmpDir,
      descriptorPath,
      input,
      argv: ['origin', 'https://github.com/owner/repo.git'],
      runPrePushImpl,
      receiptStoreImpl: store
    })).rejects.toThrow(/Outgoing head mismatch/);
    expect(fs.existsSync(descriptor.witnessPath)).toBe(false);
    expect(runPrePushImpl).not.toHaveBeenCalled();
  });

  test('refuses remote old mismatch (wrong expected remote old oid)', async () => {
    const input = `refs/heads/topic ${head} refs/heads/topic ${other}\n`;
    const runPrePushImpl = jest.fn(async () => ({ ok: true, tree }));
    await expect(runDeliveryHookEntry({
      cwd: tmpDir,
      descriptorPath,
      input,
      argv: ['origin', 'https://github.com/owner/repo.git'],
      runPrePushImpl,
      receiptStoreImpl: store
    })).rejects.toThrow(/Remote old OID mismatch/);
    expect(fs.existsSync(descriptor.witnessPath)).toBe(false);
    expect(runPrePushImpl).not.toHaveBeenCalled();
  });

  test('accepts exact zero remote old OID when zero is expected', async () => {
    const zeroDesc = {
      ...descriptor,
      expectedRemoteOid: '0'.repeat(40),
      witnessPath: path.join(tmpDir, 'witness.json')
    };
    const zeroDescPath = path.join(tmpDir, 'zero-desc.json');
    fs.writeFileSync(zeroDescPath, JSON.stringify(zeroDesc), { mode: 0o600 });
    const input = `refs/heads/topic ${head} refs/heads/topic ${'0'.repeat(40)}\n`;
    const runPrePushImpl = jest.fn(async () => ({
      ok: true,
      tree,
      gate: { success: true, candidateTree: tree, runId: 'run-1', fingerprint: fp, verifiedCandidate: fullCandidate }
    }));
    const result = await runDeliveryHookEntry({
      cwd: tmpDir,
      descriptorPath: zeroDescPath,
      input,
      argv: ['origin', 'https://github.com/owner/repo.git'],
      runPrePushImpl,
      receiptStoreImpl: store,
      reusableReceiptImpl: reusableReceipt
    });
    expect(result.ok).toBe(true);
    expect(fs.existsSync(zeroDesc.witnessPath)).toBe(true);
  });

  test.each(['runId', 'fingerprint', 'tree', 'baseOid'])(
    'receipt %s mismatch prevents witness writing and throws before exit',
    async field => {
      const badReceipt = { ...fullReceipt };
      if (field === 'runId') badReceipt.runId = 'wrong-run';
      if (field === 'fingerprint') badReceipt.fingerprint = 'wrong-fp';
      if (field === 'tree') badReceipt.candidateTree = other;
      if (field === 'baseOid') badReceipt.comparisonBase = other;

      const input = `refs/heads/topic ${head} refs/heads/topic ${base}\n`;
      const runPrePushImpl = jest.fn(async () => ({
        ok: true,
        tree,
        gate: { success: true, candidateTree: tree, runId: 'run-1', fingerprint: fp, verifiedCandidate: fullCandidate }
      }));
      await expect(runDeliveryHookEntry({
        cwd: tmpDir,
        descriptorPath,
        input,
        argv: ['origin', 'https://github.com/owner/repo.git'],
        runPrePushImpl,
        receiptStoreImpl: () => ({ read: () => badReceipt })
      })).rejects.toThrow(/Gate receipt.*not reusable|mismatch/);
      expect(fs.existsSync(descriptor.witnessPath)).toBe(false);
    }
  );

  test('refuses descriptor with extra unknown keys or version mismatch', async () => {
    const input = `refs/heads/topic ${head} refs/heads/topic ${base}\n`;
    const badDescriptor = { ...descriptor, extraKey: 'forbidden' };
    const badPath = path.join(tmpDir, 'bad-descriptor.json');
    fs.writeFileSync(badPath, JSON.stringify(badDescriptor), { mode: 0o600 });
    await expect(runDeliveryHookEntry({
      cwd: tmpDir,
      descriptorPath: badPath,
      input,
      argv: ['origin', 'https://github.com/owner/repo.git'],
      receiptStoreImpl: store
    })).rejects.toThrow(/Descriptor key schema or identity mismatch/);

    const badVersion = { ...descriptor, version: 2 };
    fs.writeFileSync(badPath, JSON.stringify(badVersion), { mode: 0o600 });
    await expect(runDeliveryHookEntry({
      cwd: tmpDir,
      descriptorPath: badPath,
      input,
      argv: ['origin', 'https://github.com/owner/repo.git'],
      receiptStoreImpl: store
    })).rejects.toThrow(/Descriptor key schema or identity mismatch/);
  });

  test('refuses when argv is empty or URL mismatches even if repository git config has matching origin', async () => {
    execFileSync('/usr/bin/git', ['init', '-q'], { cwd: tmpDir, env: identity });
    execFileSync('/usr/bin/git', ['remote', 'add', 'origin', 'https://github.com/owner/repo.git'], { cwd: tmpDir, env: identity });

    const input = `refs/heads/topic ${head} refs/heads/topic ${base}\n`;
    const runPrePushImpl = jest.fn(async () => ({
      ok: true,
      tree,
      gate: { success: true, candidateTree: tree, runId: 'run-1', fingerprint: fp, verifiedCandidate: fullCandidate }
    }));

    await expect(runDeliveryHookEntry({
      cwd: tmpDir,
      descriptorPath,
      input,
      argv: [],
      runPrePushImpl,
      receiptStoreImpl: store
    })).rejects.toThrow(/Git remote arguments missing or invalid/);
    expect(runPrePushImpl).not.toHaveBeenCalled();

    await expect(runDeliveryHookEntry({
      cwd: tmpDir,
      descriptorPath,
      input,
      argv: ['origin', 'https://github.com/mismatch/wrong-repo.git'],
      runPrePushImpl,
      receiptStoreImpl: store
    })).rejects.toThrow(/Git remote URL mismatch/);
    expect(runPrePushImpl).not.toHaveBeenCalled();

    await expect(runDeliveryHookEntry({
      cwd: tmpDir,
      descriptorPath,
      input,
      argv: ['upstream', 'https://github.com/owner/repo.git'],
      runPrePushImpl,
      receiptStoreImpl: store
    })).rejects.toThrow(/Git remote arguments missing or invalid/);
    expect(runPrePushImpl).not.toHaveBeenCalled();
  });

  test('refuses when gate result is missing or gate check failed', async () => {
    const input = `refs/heads/topic ${head} refs/heads/topic ${base}\n`;

    await expect(runDeliveryHookEntry({
      cwd: tmpDir,
      descriptorPath,
      input,
      argv: ['origin', 'https://github.com/owner/repo.git'],
      runPrePushImpl: async () => ({ ok: true, tree }),
      receiptStoreImpl: store
    })).rejects.toThrow(/Pre-push gate result verification failed/);

    await expect(runDeliveryHookEntry({
      cwd: tmpDir,
      descriptorPath,
      input,
      argv: ['origin', 'https://github.com/owner/repo.git'],
      runPrePushImpl: async () => ({
        ok: true,
        tree,
        gate: { success: false, candidateTree: tree, runId: 'run-1', fingerprint: fp, verifiedCandidate: fullCandidate }
      }),
      receiptStoreImpl: store
    })).rejects.toThrow(/Pre-push gate result verification failed/);

    await expect(runDeliveryHookEntry({
      cwd: tmpDir,
      descriptorPath,
      input,
      argv: ['origin', 'https://github.com/owner/repo.git'],
      runPrePushImpl: async () => ({
        ok: true,
        tree,
        gate: { success: true, candidateTree: other, runId: 'run-1', fingerprint: fp, verifiedCandidate: fullCandidate }
      }),
      receiptStoreImpl: store
    })).rejects.toThrow(/Pre-push gate result verification failed/);

    await expect(runDeliveryHookEntry({
      cwd: tmpDir,
      descriptorPath,
      input,
      argv: ['origin', 'https://github.com/owner/repo.git'],
      runPrePushImpl: async () => ({
        ok: true,
        tree,
        gate: { success: true, candidateTree: tree, runId: 'wrong-run', fingerprint: fp, verifiedCandidate: fullCandidate }
      }),
      receiptStoreImpl: store
    })).rejects.toThrow(/Pre-push gate result verification failed/);

    await expect(runDeliveryHookEntry({
      cwd: tmpDir,
      descriptorPath,
      input,
      argv: ['origin', 'https://github.com/owner/repo.git'],
      runPrePushImpl: async () => ({
        ok: true,
        tree,
        gate: { success: true, candidateTree: tree, runId: 'run-1', fingerprint: '0'.repeat(64), verifiedCandidate: fullCandidate }
      }),
      receiptStoreImpl: store
    })).rejects.toThrow(/Pre-push gate result verification failed/);

    await expect(runDeliveryHookEntry({
      cwd: tmpDir,
      descriptorPath,
      input,
      argv: ['origin', 'https://github.com/owner/repo.git'],
      runPrePushImpl: async () => ({
        ok: true,
        tree,
        gate: { success: true, candidateTree: tree, runId: 'run-1', fingerprint: fp }
      }),
      receiptStoreImpl: store
    })).rejects.toThrow(/Pre-push gate result verification failed/);
  });

  test.each(IDENTITIES)(
    'verifiedCandidate missing %s identity field must fail',
    async field => {
      const input = `refs/heads/topic ${head} refs/heads/topic ${base}\n`;
      const brokenCandidate = { ...fullCandidate };
      delete brokenCandidate[field];

      await expect(runDeliveryHookEntry({
        cwd: tmpDir,
        descriptorPath,
        input,
        argv: ['origin', 'https://github.com/owner/repo.git'],
        runPrePushImpl: async () => ({
          ok: true,
          tree,
          gate: { success: true, candidateTree: tree, runId: 'run-1', fingerprint: fp, verifiedCandidate: brokenCandidate }
        }),
        receiptStoreImpl: store,
        reusableReceiptImpl: reusableReceipt
      })).rejects.toThrow();
      expect(fs.existsSync(descriptor.witnessPath)).toBe(false);
    }
  );

  test('refuses multiple ref updates (exact one required)', async () => {
    const input = `refs/heads/topic ${head} refs/heads/topic ${base}\nrefs/heads/topic2 ${head} refs/heads/topic2 ${base}\n`;
    await expect(runDeliveryHookEntry({
      cwd: tmpDir,
      descriptorPath,
      input,
      argv: ['origin', 'https://github.com/owner/repo.git'],
      receiptStoreImpl: store
    })).rejects.toThrow(/Expected exactly one Git pre-push ref update/);
  });

  test('refuses zero ref updates', async () => {
    await expect(runDeliveryHookEntry({
      cwd: tmpDir,
      descriptorPath,
      input: '',
      argv: ['origin', 'https://github.com/owner/repo.git'],
      receiptStoreImpl: store
    })).rejects.toThrow();
  });

  test('refuses zero remote old update when non-zero old is expected', async () => {
    const input = `refs/heads/topic ${head} refs/heads/topic ${'0'.repeat(40)}\n`;
    await expect(runDeliveryHookEntry({
      cwd: tmpDir,
      descriptorPath,
      input,
      argv: ['origin', 'https://github.com/owner/repo.git'],
      receiptStoreImpl: store
    })).rejects.toThrow(/Remote old OID mismatch/);
  });
});
