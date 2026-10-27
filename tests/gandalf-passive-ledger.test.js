'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const {
  FlakeLedger,
  normalizeOutcome,
  findSuspectedFlakes,
  isComparableOutcome
} = require('../scripts/local-ci/flake-ledger');
const { gateEvidence } = require('../scripts/local-ci/gate-evidence');
const { detectFlakyTests, resolveDefaultLedgerDir } = require('../scripts/detect-flaky-tests');

describe('Gandalf GD-03 Passive Ledger Integration', () => {
  let root;
  let snapshot;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'gandalf-passive-ledger-'));
    execFileSync('git', ['init', '-q'], { cwd: root });
    snapshot = path.join(root, 'snapshot');
    fs.mkdirSync(snapshot, { recursive: true, mode: 0o700 });
  });

  afterEach(() => {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch (_) {}
  });

  const baseCandidate = {
    fingerprint: 'cand-fp-1234',
    sourceDigest: 'src-digest-5678',
    toolchainDigest: 'tool-digest-9012',
    environmentDigest: 'env-digest-3456',
    candidateTree: 'tree-7890'
  };

  const createDetails = (overrides = {}) => ({
    snapshot,
    runId: '11111111-2222-3333-4444-555555555555',
    candidate: baseCandidate,
    status: 'failed',
    startedAt: 1000,
    endedAt: 2000,
    results: [{ id: 'lint-js', status: 'fail', durationMs: 42 }],
    ...overrides
  });

  describe('1. Synthetic same-identity flip', () => {
    it('detects per-test same-identity flip as suspectedFlake: true', () => {
      const records = [
        normalizeOutcome({
          testId: 'tests/unit.test.js::testA',
          candidate: 'cand-hash-1',
          toolset: 'tool-hash-1',
          environment: 'env-hash-1',
          seed: '42',
          status: 'passed',
          attempt: 1
        }),
        normalizeOutcome({
          testId: 'tests/unit.test.js::testA',
          candidate: 'cand-hash-1',
          toolset: 'tool-hash-1',
          environment: 'env-hash-1',
          seed: '42',
          status: 'failed',
          attempt: 2
        })
      ];

      const flakes = findSuspectedFlakes(records);
      expect(flakes).toHaveLength(1);
      expect(flakes[0]).toMatchObject({
        testId: 'tests/unit.test.js::testA',
        candidate: 'cand-hash-1',
        toolset: 'tool-hash-1',
        environment: 'env-hash-1',
        seed: '42',
        passes: 1,
        failures: 1,
        totalAttempts: 2,
        suspectedFlake: true,
        commandInstabilitySuspicion: false,
        classification: 'suspected_flake'
      });
    });

    it('labels command-level flip as command instability suspicion, never per-test proof', () => {
      const records = [
        normalizeOutcome({
          commandId: 'check-design',
          candidate: 'cand-hash-1',
          toolset: 'tool-hash-1',
          environment: 'env-hash-1',
          status: 'passed',
          attempt: 1
        }),
        normalizeOutcome({
          commandId: 'check-design',
          candidate: 'cand-hash-1',
          toolset: 'tool-hash-1',
          environment: 'env-hash-1',
          status: 'failed',
          attempt: 2
        })
      ];

      const flakes = findSuspectedFlakes(records);
      expect(flakes).toHaveLength(1);
      expect(flakes[0]).toMatchObject({
        testId: 'check-design',
        commandId: 'check-design',
        candidate: 'cand-hash-1',
        toolset: 'tool-hash-1',
        environment: 'env-hash-1',
        passes: 1,
        failures: 1,
        totalAttempts: 2,
        suspectedFlake: false,
        commandInstabilitySuspicion: true,
        classification: 'command_instability_suspicion'
      });
    });
  });

  describe('2. Differing toolset/env no flip', () => {
    it('does not flag a flip when toolsets differ', () => {
      const records = [
        normalizeOutcome({
          testId: 'tests/unit.test.js::case1',
          candidate: 'cand-1',
          toolset: 'toolset-node-20',
          environment: 'env-1',
          seed: '100',
          status: 'passed'
        }),
        normalizeOutcome({
          testId: 'tests/unit.test.js::case1',
          candidate: 'cand-1',
          toolset: 'toolset-node-22',
          environment: 'env-1',
          seed: '100',
          status: 'failed'
        })
      ];
      expect(findSuspectedFlakes(records)).toEqual([]);
    });

    it('does not flag a flip when environments differ', () => {
      const records = [
        normalizeOutcome({
          testId: 'tests/unit.test.js::case1',
          candidate: 'cand-1',
          toolset: 'tool-1',
          environment: 'linux-x64-ci',
          seed: '100',
          status: 'passed'
        }),
        normalizeOutcome({
          testId: 'tests/unit.test.js::case1',
          candidate: 'cand-1',
          toolset: 'tool-1',
          environment: 'linux-arm64-dev',
          seed: '100',
          status: 'failed'
        })
      ];
      expect(findSuspectedFlakes(records)).toEqual([]);
    });

    it('does not flag a flip when candidate code digests differ', () => {
      const records = [
        normalizeOutcome({
          testId: 'tests/unit.test.js::case1',
          candidate: 'cand-before-commit',
          toolset: 'tool-1',
          environment: 'env-1',
          seed: '100',
          status: 'passed'
        }),
        normalizeOutcome({
          testId: 'tests/unit.test.js::case1',
          candidate: 'cand-after-commit',
          toolset: 'tool-1',
          environment: 'env-1',
          seed: '100',
          status: 'failed'
        })
      ];
      expect(findSuspectedFlakes(records)).toEqual([]);
    });

    it('does not flag a flip when seeds differ for tests', () => {
      const records = [
        normalizeOutcome({
          testId: 'tests/unit.test.js::case1',
          candidate: 'cand-1',
          toolset: 'tool-1',
          environment: 'env-1',
          seed: '100',
          status: 'passed'
        }),
        normalizeOutcome({
          testId: 'tests/unit.test.js::case1',
          candidate: 'cand-1',
          toolset: 'tool-1',
          environment: 'env-1',
          seed: '200',
          status: 'failed'
        })
      ];
      expect(findSuspectedFlakes(records)).toEqual([]);
    });
  });

  describe('3. Infrastructure no flip', () => {
    it('excludes infrastructure failures from flake suspicion for tests', () => {
      const records = [
        normalizeOutcome({
          testId: 'tests/integration.test.js::run',
          candidate: 'c1',
          toolset: 't1',
          environment: 'e1',
          seed: '42',
          status: 'passed'
        }),
        normalizeOutcome({
          testId: 'tests/integration.test.js::run',
          candidate: 'c1',
          toolset: 't1',
          environment: 'e1',
          seed: '42',
          status: 'infra_failure'
        })
      ];

      expect(isComparableOutcome(records[1])).toBe(false);
      expect(findSuspectedFlakes(records)).toEqual([]);
    });

    it('excludes signal-killed command failures from command instability suspicion', () => {
      const store = gateEvidence(root);
      // Run 1: command passed
      store.preserve(createDetails({
        runId: '22222222-2222-2222-2222-222222222222',
        status: 'passed',
        results: [{ id: 'test-smoke', status: 'pass' }]
      }));
      // Run 2: command was killed by SIGKILL (infra failure)
      store.preserve(createDetails({
        runId: '33333333-3333-3333-3333-333333333333',
        status: 'failed',
        results: [{ id: 'test-smoke', status: 'fail', signal: 'SIGKILL' }]
      }));

      const ledger = store.getLedger();
      const suspected = ledger.getSuspectedFlakes();
      expect(suspected).toEqual([]);
    });

    it('lane-runner spawn failure {id, status: "error", signal: null, error: ...} is treated as infra_failure and does not flag suspicion when followed by pass', () => {
      const store = gateEvidence(root);
      const laneRunnerErrorResult = {
        id: 'lint-sh',
        status: 'error',
        signal: null,
        error: new Error('spawn failed: ENOENT')
      };

      // Run 1: spawn error
      store.preserve(createDetails({
        runId: '55555555-5555-5555-5555-555555555555',
        status: 'failed',
        results: [laneRunnerErrorResult]
      }));

      // Run 2: pass on same identity
      store.preserve(createDetails({
        runId: '66666666-6666-6666-6666-666666666666',
        status: 'passed',
        results: [{ id: 'lint-sh', status: 'pass', signal: null }]
      }));

      const ledger = store.getLedger();
      const entries = ledger.getEntries();
      expect(entries).toHaveLength(2);
      expect(entries[0].status).toBe('infra_failure');
      expect(entries[1].status).toBe('passed');
      expect(ledger.getSuspectedFlakes()).toEqual([]);
    });

    it('skipped-by-fail-fast is incomparable and does not flag suspicion when followed by pass', () => {
      const store = gateEvidence(root);
      store.preserve(createDetails({
        runId: '77777777-7777-7777-7777-777777777777',
        status: 'failed',
        results: [{ id: 'test-smoke', status: 'skipped-by-fail-fast', signal: null }]
      }));
      store.preserve(createDetails({
        runId: '88888888-8888-8888-8888-888888888888',
        status: 'passed',
        results: [{ id: 'test-smoke', status: 'pass', signal: null }]
      }));
      const ledger = store.getLedger();
      expect(ledger.getSuspectedFlakes()).toEqual([]);
    });
  });

  describe('4. Bounded persisted data', () => {
    it('uses 64KB cap and bounded entries by default in FlakeLedger', () => {
      const ledger = new FlakeLedger();
      expect(ledger.maxBytes).toBe(64 * 1024);
      expect(ledger.maxEntries).toBe(200);
    });

    it('persists flake ledger in worktree private git directory and prunes to bounds', () => {
      const ledgerDir = resolveDefaultLedgerDir(root);
      expect(ledgerDir).toBe(path.join(root, '.git', 'flake-ledger'));

      const ledger = new FlakeLedger({ directory: ledgerDir, maxEntries: 3, maxBytes: 500 });
      for (let i = 1; i <= 6; i++) {
        ledger.recordOutcome({
          testId: `test-${i}`,
          candidate: 'cand',
          toolset: 'tool',
          environment: 'env',
          seed: '42',
          status: 'passed'
        });
      }
      ledger.save();

      const diskLedger = new FlakeLedger({ directory: ledgerDir });
      diskLedger.load();
      const entries = diskLedger.getEntries();
      expect(entries.length).toBeLessThanOrEqual(3);
      expect(entries[entries.length - 1].testId).toBe('test-6');

      const filePath = path.join(ledgerDir, 'flake-ledger.json');
      const stat = fs.statSync(filePath);
      expect(stat.mode & 0o777).toBe(0o600);
      expect(fs.statSync(ledgerDir).mode & 0o777).toBe(0o700);

      // Verify no tracked data: git status remains untracked-free
      const gitStatus = execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }).trim();
      expect(gitStatus).toBe('');
    });
  });

  describe('5. Write-failure resilience (gate result unaltered and no data leaks)', () => {
    it('passive gate evidence preservation discloses failure via sanitized warning and status without throwing', () => {
      const gitDir = path.join(root, '.git');
      const ledgerDir = path.join(gitDir, 'flake-ledger');
      // Create unwritable file in place of the ledger directory to simulate failure
      fs.writeFileSync(ledgerDir, 'not a directory', { mode: 0o400 });

      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const store = gateEvidence(root);
      const details = createDetails();
      let slot;
      expect(() => {
        slot = store.preserve(details);
      }).not.toThrow();

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('[gate-evidence] Warning: passive flake ledger persistence skipped (storage unavailable or unwritable).')
      );
      expect(store.getLastLedgerStatus()).toEqual({
        status: 'failed',
        warning: 'storage unavailable or unwritable'
      });
      warnSpy.mockRestore();

      expect(slot).toBe(path.join(gitDir, 'ex02-gate-evidence', 'last-failure'));
      expect(fs.existsSync(path.join(slot, 'summary.json'))).toBe(true);
      const summary = JSON.parse(fs.readFileSync(path.join(slot, 'summary.json'), 'utf8'));
      expect(summary.status).toBe('failed');
      expect(summary.runId).toBe(details.runId);
    });

    const commitSynthetic = (message) => {
      const env = {
        ...process.env,
        GIT_AUTHOR_NAME: 'Marcos Santanna',
        GIT_AUTHOR_EMAIL: '2573094+mv2sa@users.noreply.github.com',
        GIT_COMMITTER_NAME: 'Marcos Santanna',
        GIT_COMMITTER_EMAIL: '2573094+mv2sa@users.noreply.github.com'
      };
      for (const key of Object.keys(env)) {
        if (key.startsWith('GIT_CONFIG_')) delete env[key];
      }
      execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', 'commit', '-m', message], {
        cwd: root,
        env
      });
    };

    it('detectFlakyTests with default ledger discloses failure via sanitized warning without altering test verdict', () => {
      const testFile = path.join(root, 'dummy.test.js');
      fs.writeFileSync(testFile, 'test');
      execFileSync('git', ['add', 'dummy.test.js'], { cwd: root });
      commitSynthetic('add dummy test');

      const fakeReport = {
        numTotalTests: 1,
        testResults: [
          {
            name: 'dummy.test.js',
            assertionResults: [
              { fullName: 'suite test A passing', status: 'passed', duration: 10 }
            ]
          }
        ]
      };

      const fakeSpawn = (cmd, args) => {
        const outArg = args.find(a => a.startsWith('--outputFile='));
        if (outArg) {
          const outPath = outArg.slice('--outputFile='.length);
          fs.mkdirSync(path.dirname(outPath), { recursive: true, mode: 0o700 });
          fs.writeFileSync(outPath, JSON.stringify(fakeReport));
        }
        return { status: 0, signal: null };
      };

      // Corrupt default ledger directory by placing an un-traversable file
      const gitDir = path.join(root, '.git');
      const ledgerDir = path.join(gitDir, 'flake-ledger');
      fs.writeFileSync(ledgerDir, 'corrupt', { mode: 0o400 });

      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const result = detectFlakyTests({
        root,
        files: ['dummy.test.js'],
        runs: 1,
        seed: 42,
        silent: true,
        spawnImpl: fakeSpawn
      });

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('[detect-flaky-tests] Warning: default flake ledger persistence skipped (storage unavailable or unwritable).')
      );
      warnSpy.mockRestore();

      expect(result.finalExitCode).toBe(0);
      expect(result.verdict).toBe('ALL_PASSED_DIAGNOSTIC_ONLY');
      expect(result.ledgerStatus).toBe('failed');
      expect(result.ledgerWarning).toBe('storage unavailable or unwritable');
    });

    it('explicit unsafe CLI path remains a hard fail and throws', () => {
      const testFile = path.join(root, 'dummy-hardfail.test.js');
      fs.writeFileSync(testFile, 'test');
      execFileSync('git', ['add', 'dummy-hardfail.test.js'], { cwd: root });
      commitSynthetic('add hardfail test');

      const unsafeLedger = path.join(root, 'unsafe-ledger');
      fs.mkdirSync(unsafeLedger, { mode: 0o777 });

      expect(() => detectFlakyTests({
        root,
        files: ['dummy-hardfail.test.js'],
        runs: 1,
        seed: 42,
        ledgerDir: unsafeLedger,
        silent: true,
        spawnImpl: () => ({ status: 0, signal: null })
      })).toThrow('UNSAFE_LEDGER_DIRECTORY');
    });
  });

  describe('6. Passive stage/gate outcome recording via existing evidence boundary', () => {
    it('forwards incompleteIdentity and rejects spoofed outcome identity vs authoritative candidate', () => {
      const store = gateEvidence(root);

      // Attempt to spoof candidate/toolset to manufacture comparability
      store.preserve(createDetails({
        runId: '99999999-9999-9999-9999-999999999999',
        status: 'passed',
        testOutcomes: [
          {
            testId: 'auth::spoof',
            status: 'passed',
            seed: '42',
            candidate: 'spoofed-fake-candidate',
            toolset: 'spoofed-toolset'
          }
        ]
      }));

      const ledger = store.getLedger();
      const entry = ledger.getEntries().find(e => e.testId === 'auth::spoof');
      expect(entry).toBeDefined();
      expect(entry.incompleteIdentity).toBe(true);
      expect(entry.candidate).toBe(baseCandidate.sourceDigest);
      expect(isComparableOutcome(entry)).toBe(false);
    });

    it('forwards t.incompleteIdentity: true when supplied', () => {
      const store = gateEvidence(root);
      store.preserve(createDetails({
        runId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
        status: 'passed',
        testOutcomes: [
          {
            testId: 'unit::incomplete',
            status: 'passed',
            seed: '42',
            incompleteIdentity: true
          }
        ]
      }));
      const ledger = store.getLedger();
      const entry = ledger.getEntries().find(e => e.testId === 'unit::incomplete');
      expect(entry.incompleteIdentity).toBe(true);
      expect(isComparableOutcome(entry)).toBe(false);
    });
    it('passively accumulates command outcomes and flags instability suspicion on flip', () => {
      const store = gateEvidence(root);

      // Attempt 1: check-design passes
      store.preserve(createDetails({
        runId: '11111111-1111-1111-1111-111111111111',
        status: 'passed',
        results: [{ id: 'check-design', status: 'pass', durationMs: 10 }]
      }));

      let ledger = store.getLedger();
      expect(ledger.getEntries()).toHaveLength(1);
      expect(ledger.getSuspectedFlakes()).toEqual([]);

      // Attempt 2: check-design fails on same candidate
      store.preserve(createDetails({
        runId: '22222222-2222-2222-2222-222222222222',
        status: 'failed',
        results: [{ id: 'check-design', status: 'fail', durationMs: 12 }]
      }));

      ledger = store.getLedger();
      expect(ledger.getEntries()).toHaveLength(2);
      const flakes = ledger.getSuspectedFlakes();
      expect(flakes).toHaveLength(1);
      expect(flakes[0]).toMatchObject({
        testId: 'check-design',
        commandId: 'check-design',
        suspectedFlake: false,
        commandInstabilitySuspicion: true,
        passes: 1,
        failures: 1
      });
    });

    it('records testOutcomes when passed explicitly to preserve()', () => {
      const store = gateEvidence(root);

      store.preserve(createDetails({
        runId: '33333333-3333-3333-3333-333333333333',
        status: 'passed',
        results: [{ id: 'test', status: 'pass' }],
        testOutcomes: [
          { testId: 'auth::login', status: 'passed', seed: '42' }
        ]
      }));

      store.preserve(createDetails({
        runId: '44444444-4444-4444-4444-444444444444',
        status: 'failed',
        results: [{ id: 'test', status: 'fail' }],
        testOutcomes: [
          { testId: 'auth::login', status: 'failed', seed: '42' }
        ]
      }));

      const ledger = store.getLedger();
      const suspected = ledger.getSuspectedFlakes();
      const testFlake = suspected.find(f => f.testId === 'auth::login');
      expect(testFlake).toBeDefined();
      expect(testFlake.suspectedFlake).toBe(true);
      expect(testFlake.commandInstabilitySuspicion).toBe(false);
    });
  });
});
