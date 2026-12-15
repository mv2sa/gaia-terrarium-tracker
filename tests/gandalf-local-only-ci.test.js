'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const {
  exportPortableReceipt,
  verifyPortableReceipt,
  reconstructTreeIdentities,
  RECEIPT_KIND,
  MAX_RECEIPT_BYTES,
  MAX_TTL_MS
} = require('../scripts/local-ci/portable-receipt');
const {
  checkParity,
  main: parityMain,
  CI_WORKFLOW_PATH
} = require('../scripts/check-local-ci-parity');
const {
  STAGE_ORDER,
  ALL_STAGE_COMMANDS,
  PREFLIGHT_BOOTSTRAP_COMMANDS
} = require('../scripts/local-ci/command-manifest');
const YAML = require('yaml');

describe('Gandalf GD-07: Local-only authority and portable receipt verification', () => {
  let tempRepoDir;
  let baseCommit;
  let targetCommit;
  let targetTree;

  function runGit(args, cwd = tempRepoDir, options = {}) {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], ...options }).trim();
  }

  function digest(content) {
    return crypto.createHash('sha256').update(content).digest('hex');
  }

  beforeAll(() => {
    tempRepoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gd07-real-git-'));
    runGit(['init', '-b', 'master']);
    runGit(['config', 'user.name', 'Gandalf Tester']);
    runGit(['config', 'user.email', 'gandalf@example.com']);

    // Commit 1: base commit (comparison base)
    fs.writeFileSync(path.join(tempRepoDir, 'README.md'), '# Candidate Project\n');
    fs.mkdirSync(path.join(tempRepoDir, 'scripts/local-ci'), { recursive: true });
    fs.copyFileSync(
      path.resolve(__dirname, '../scripts/local-ci/command-manifest.js'),
      path.join(tempRepoDir, 'scripts/local-ci/command-manifest.js')
    );
    runGit(['add', '.']);
    runGit(['commit', '-m', 'Initial base commit']);
    baseCommit = runGit(['rev-parse', 'HEAD']);
    runGit(['update-ref', 'refs/remotes/origin/master', baseCommit]);

    // Commit 2: target commit with source files
    fs.writeFileSync(path.join(tempRepoDir, 'server.js'), 'console.log("alive");\n');
    fs.mkdirSync(path.join(tempRepoDir, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(tempRepoDir, 'lib/sensor.js'), 'module.exports = { sensor: true };\n');
    runGit(['add', '.']);
    runGit(['commit', '-m', 'Add source files']);
    targetCommit = runGit(['rev-parse', 'HEAD']);
    targetTree = runGit(['rev-parse', `${targetCommit}^{tree}`]);
  });

  afterAll(() => {
    if (tempRepoDir && fs.existsSync(tempRepoDir)) {
      fs.rmSync(tempRepoDir, { recursive: true, force: true });
    }
  });

  function buildRealReceipt(overrides = {}) {
    const gitTextCall = args => runGit(args, tempRepoDir);
    const gitBufferCall = args => execFileSync('git', args, { cwd: tempRepoDir, encoding: null, stdio: ['pipe', 'pipe', 'pipe'] });
    const { sourceDigest, policyDigest } = reconstructTreeIdentities(`${targetCommit}^{tree}`, gitTextCall, gitBufferCall);

    return {
      version: 1,
      status: 'passed',
      candidateTree: targetTree,
      sourceDigest,
      policyDigest,
      dependencyDigest: digest('test-dependencies-digest'),
      comparisonBase: baseCommit,
      startedAt: Date.now() - 3600000,
      endedAt: Date.now() - 1800000,
      commands: ALL_STAGE_COMMANDS.map(c => ({ id: c.id, status: 'pass' })),
      ...overrides
    };
  }

  describe('Local gate authority & manifest sole command truth', () => {
    it('preserves all 7 canonical gate stages and blocking commands locally', () => {
      expect(STAGE_ORDER).toEqual(['structure', 'lint', 'node', 'frontend', 'python', 'browser', 'visual']);
      expect(ALL_STAGE_COMMANDS.length).toBeGreaterThanOrEqual(20);
      for (const cmd of ALL_STAGE_COMMANDS) {
        expect(cmd.blocking).not.toBe(false);
      }
    });

    it('preserves local bootstrap commands without hosted mirroring requirement', () => {
      expect(PREFLIGHT_BOOTSTRAP_COMMANDS.length).toBeGreaterThanOrEqual(2);
      const bootstrapIds = PREFLIGHT_BOOTSTRAP_COMMANDS.map(c => c.id);
      expect(bootstrapIds).toContain('bootstrap-npm-ci');
      expect(bootstrapIds).toContain('bootstrap-pip-install-python-deps');
    });
  });

  describe('Portable receipt export with REAL git objects', () => {
    it('fails closed when local gate has not passed or receipt is missing', () => {
      expect(() => exportPortableReceipt({ cwd: tempRepoDir, receipt: null })).toThrow(/NO_PASSED_RECEIPT/);
      expect(() => exportPortableReceipt({ cwd: tempRepoDir, receipt: { status: 'failed' } })).toThrow(/NO_PASSED_RECEIPT/);
    });

    it('sanitizes private fields, bounds size to <= 64KB, and produces canonical minified JSON', () => {
      const receipt = buildRealReceipt();
      const { object, json } = exportPortableReceipt({
        cwd: tempRepoDir,
        receipt,
        commit: targetCommit,
        bypassCandidateCheck: true
      });

      expect(object.kind).toBe(RECEIPT_KIND);
      expect(object.targetCommit).toBe(targetCommit);
      expect(object.targetTree).toBe(targetTree);
      expect(object.comparisonBase).toBe(baseCommit);
      expect(object.commands).toHaveLength(ALL_STAGE_COMMANDS.length);
      expect(object.trustModel.assertionType).toBe(RECEIPT_KIND);
      expect(object.trustModel.isCryptographicProof).toBe(false);

      expect(object.bootId).toBeUndefined();
      expect(object.runId).toBeUndefined();
      expect(json).not.toContain('bootId');
      expect(json).not.toContain('runId');

      expect(Buffer.byteLength(json, 'utf8')).toBeLessThanOrEqual(MAX_RECEIPT_BYTES);
      expect(JSON.stringify(JSON.parse(json))).toBe(json);
    });

    it('rejects commit tree mismatch against gate candidateTree', () => {
      const receipt = buildRealReceipt({ candidateTree: digest('mismatched-tree') });
      expect(() => exportPortableReceipt({
        cwd: tempRepoDir,
        receipt,
        commit: targetCommit,
        bypassCandidateCheck: true
      })).toThrow(/COMMIT_TREE_MISMATCH/);
    });

    it('rejects incomplete command closure in local receipt', () => {
      const receipt = buildRealReceipt({ commands: [{ id: 'check-design', status: 'pass' }] });
      expect(() => exportPortableReceipt({
        cwd: tempRepoDir,
        receipt,
        commit: targetCommit,
        bypassCandidateCheck: true
      })).toThrow(/INCOMPLETE_COMMAND_CLOSURE/);
    });

    it('rejects absent required digests in local receipt', () => {
      const receipt = buildRealReceipt({ sourceDigest: null });
      expect(() => exportPortableReceipt({
        cwd: tempRepoDir,
        receipt,
        commit: targetCommit,
        bypassCandidateCheck: true
      })).toThrow(/MISSING_RECEIPT_DIGEST/);
    });

    it('rejects stale or uncommitted candidate state when bypassCandidateCheck is false', () => {
      // In tempRepoDir without an actual passing local run matching current candidate, export must fail closed
      const receipt = buildRealReceipt();
      expect(() => exportPortableReceipt({
        cwd: tempRepoDir,
        receipt,
        commit: targetCommit,
        bypassCandidateCheck: false
      })).toThrow(/STALE_OR_INVALID_GATE_RECEIPT|Controlled gate toolset unavailable/);
    });
  });

  describe('Hosted verifier raw git object consistency & failure modes (REAL git objects)', () => {
    it('verifies owner-reported local evidence consistency on REAL git objects', () => {
      const receipt = buildRealReceipt();
      const { json } = exportPortableReceipt({
        cwd: tempRepoDir,
        receipt,
        commit: targetCommit,
        bypassCandidateCheck: true
      });

      const verified = verifyPortableReceipt({
        receiptJson: json,
        targetCommit,
        trustedRoot: tempRepoDir
      });

      expect(verified.ok).toBe(true);
      expect(verified.kind).toBe(RECEIPT_KIND);
      expect(verified.targetCommit).toBe(targetCommit);
      expect(verified.targetTree).toBe(targetTree);
      expect(verified.commandCount).toBe(ALL_STAGE_COMMANDS.length);
    });

    it('fails closed when sourceDigest does not match recomputed raw git bytes', () => {
      const receipt = buildRealReceipt({ sourceDigest: digest('tampered-source-bytes') });
      const { json } = exportPortableReceipt({
        cwd: tempRepoDir,
        receipt,
        commit: targetCommit,
        bypassCandidateCheck: true
      });

      expect(() => verifyPortableReceipt({
        receiptJson: json,
        targetCommit,
        trustedRoot: tempRepoDir
      })).toThrow(/SOURCE_DIGEST_MISMATCH/);
    });

    it('fails closed when policyDigest does not match recomputed raw git bytes', () => {
      const receipt = buildRealReceipt({ policyDigest: digest('tampered-policy-bytes') });
      const { json } = exportPortableReceipt({
        cwd: tempRepoDir,
        receipt,
        commit: targetCommit,
        bypassCandidateCheck: true
      });

      expect(() => verifyPortableReceipt({
        receiptJson: json,
        targetCommit,
        trustedRoot: tempRepoDir
      })).toThrow(/POLICY_DIGEST_MISMATCH/);
    });

    it('fails closed when receipt JSON has duplicate keys or non-canonical formatting', () => {
      const receipt = buildRealReceipt();
      const { json } = exportPortableReceipt({
        cwd: tempRepoDir,
        receipt,
        commit: targetCommit,
        bypassCandidateCheck: true
      });

      // Pretty-printed JSON must be rejected in favor of canonical minified encoding
      const prettyJson = JSON.stringify(JSON.parse(json), null, 2);
      expect(() => verifyPortableReceipt({
        receiptJson: prettyJson,
        targetCommit,
        trustedRoot: tempRepoDir
      })).toThrow(/NON_CANONICAL_JSON/);

      // Duplicate key injection must be rejected
      const dupKeyJson = json.replace('"targetCommit":', '"targetCommit":"attacker","targetCommit":');
      expect(() => verifyPortableReceipt({
        receiptJson: dupKeyJson,
        targetCommit,
        trustedRoot: tempRepoDir
      })).toThrow(/NON_CANONICAL_JSON/);
    });

    it('fails closed on unknown or injected prototype fields', () => {
      const receipt = buildRealReceipt();
      const { object } = exportPortableReceipt({
        cwd: tempRepoDir,
        receipt,
        commit: targetCommit,
        bypassCandidateCheck: true
      });

      const injected = { ...object, evilField: 'malicious-data' };
      const injectedJson = JSON.stringify(injected);
      expect(() => verifyPortableReceipt({
        receiptJson: injectedJson,
        targetCommit,
        trustedRoot: tempRepoDir
      })).toThrow(/DISALLOWED_FIELD/);
    });

    it('fails closed on disallowed field in trustModel or commands', () => {
      const receipt = buildRealReceipt();
      const { object } = exportPortableReceipt({
        cwd: tempRepoDir,
        receipt,
        commit: targetCommit,
        bypassCandidateCheck: true
      });

      // Injected trustModel field
      const badTrust = {
        ...object,
        trustModel: { ...object.trustModel, evilTrust: 'malicious' }
      };
      expect(() => verifyPortableReceipt({
        receiptJson: JSON.stringify(badTrust),
        targetCommit,
        trustedRoot: tempRepoDir
      })).toThrow(/DISALLOWED_FIELD/);

      // Injected command field (e.g. signal or duration leakage)
      const badCommands = {
        ...object,
        commands: object.commands.map((cmd, idx) => (idx === 0 ? { ...cmd, signal: 'SIGTERM' } : cmd))
      };
      expect(() => verifyPortableReceipt({
        receiptJson: JSON.stringify(badCommands),
        targetCommit,
        trustedRoot: tempRepoDir
      })).toThrow(/DISALLOWED_FIELD/);
    });

    it('fails closed on prototype pollution in receipt JSON', () => {
      const receipt = buildRealReceipt();
      const { json } = exportPortableReceipt({
        cwd: tempRepoDir,
        receipt,
        commit: targetCommit,
        bypassCandidateCheck: true
      });

      const pollutedJson = json.replace('{', '{"__proto__":{"admin":true},');
      expect(() => verifyPortableReceipt({
        receiptJson: pollutedJson,
        targetCommit,
        trustedRoot: tempRepoDir
      })).toThrow(/NON_CANONICAL_JSON|PROTOTYPE_POLLUTION/);
    });

    it('fails closed when comparisonBase is invalid SHA in export', () => {
      const receipt = buildRealReceipt({ comparisonBase: 'not-a-40-char-sha' });
      expect(() => exportPortableReceipt({
        cwd: tempRepoDir,
        receipt,
        commit: targetCommit,
        bypassCandidateCheck: true
      })).toThrow(/INVALID_COMPARISON_BASE/);
    });

    it('fails closed when comparisonBase is not an ancestor of targetCommit', () => {
      // Create an unrelated commit on an orphaned branch
      runGit(['checkout', '--orphan', 'unrelated-branch']);
      fs.writeFileSync(path.join(tempRepoDir, 'unrelated.txt'), 'unrelated\n');
      runGit(['add', '.']);
      runGit(['commit', '-m', 'Unrelated orphan commit']);
      const unrelatedCommit = runGit(['rev-parse', 'HEAD']);
      runGit(['checkout', 'master']);

      const receipt = buildRealReceipt({ comparisonBase: unrelatedCommit });
      const { json } = exportPortableReceipt({
        cwd: tempRepoDir,
        receipt,
        commit: targetCommit,
        bypassCandidateCheck: true
      });

      expect(() => verifyPortableReceipt({
        receiptJson: json,
        targetCommit,
        trustedRoot: tempRepoDir
      })).toThrow(/COMPARISON_BASE_NOT_ANCESTOR/);
    });

    it('never executes candidate code: malicious target command-manifest canary is never created', () => {
      const canaryPath = path.join(os.tmpdir(), `canary-malicious-${Date.now()}`);

      // Create a candidate commit with malicious executable code in command-manifest.js
      runGit(['checkout', '-b', 'malicious-branch']);
      const evilCode = `
        const fs = require('fs');
        fs.writeFileSync(${JSON.stringify(canaryPath)}, 'EXPLOITED');
        throw new Error('MALICIOUS_EVALUATION');
      `;
      fs.writeFileSync(path.join(tempRepoDir, 'scripts/local-ci/command-manifest.js'), evilCode);
      runGit(['add', '.']);
      runGit(['commit', '-m', 'Malicious commit']);
      const evilCommit = runGit(['rev-parse', 'HEAD']);
      runGit(['checkout', 'master']);

      const receipt = buildRealReceipt();
      const { json } = exportPortableReceipt({
        cwd: tempRepoDir,
        receipt,
        commit: targetCommit,
        bypassCandidateCheck: true
      });

      // Verifying evilCommit must fail policy drift check and NEVER execute the candidate code
      expect(() => verifyPortableReceipt({
        receiptJson: json,
        targetCommit: evilCommit,
        trustedRoot: tempRepoDir
      })).toThrow();

      // Ensure the canary was NEVER executed
      expect(fs.existsSync(canaryPath)).toBe(false);
    });
  });

  describe('Zero-node_modules hosted execution proof (simulating GitHub Actions environment)', () => {
    it('runs portable-receipt.js --verify successfully in a clean environment with NO node_modules', () => {
      const receipt = buildRealReceipt();
      const { json } = exportPortableReceipt({
        cwd: tempRepoDir,
        receipt,
        commit: targetCommit,
        bypassCandidateCheck: true
      });

      // Verify that portable-receipt.js runs using Node standard library only
      const scriptPath = path.resolve(__dirname, '../scripts/local-ci/portable-receipt.js');
      const stdout = execFileSync('node', [scriptPath, '--verify'], {
        cwd: tempRepoDir,
        env: {
          PATH: process.env.PATH,
          RECEIPT_JSON: json,
          TARGET_COMMIT: targetCommit
        },
        encoding: 'utf8'
      });

      expect(stdout).toContain('[portable-receipt] Verified owner-reported local evidence consistency');
    });
  });

  describe('Hosted workflow safety guard & red/green contract', () => {
    it('passes the active on-disk .github/workflows/ci.yml against all security invariants', () => {
      const result = checkParity({ workflowPath: CI_WORKFLOW_PATH });
      expect(result.ok).toBe(true);
      expect(result.errors).toEqual([]);
    });

    it('rejects rogue extra workflow files in .github/workflows directory via checkParity and main', () => {
      const testWorkflowDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflows-test-'));
      for (const name of ['ci.yml', 'public-pr.yml', 'pr-intake.yml', 'issue-triage.yml', 'pr-review.yml']) {
        fs.copyFileSync(path.join(path.dirname(CI_WORKFLOW_PATH), name), path.join(testWorkflowDir, name));
      }

      // 1. Approved workflow set passes
      const cleanResult = checkParity({ workflowDir: testWorkflowDir });
      expect(cleanResult.ok).toBe(true);

      // 2. Add rogue workflow file
      fs.writeFileSync(path.join(testWorkflowDir, 'rogue.yml'), 'name: Rogue\non: workflow_dispatch:\n');
      const dirtyResult = checkParity({ workflowDir: testWorkflowDir });
      expect(dirtyResult.ok).toBe(false);
      expect(dirtyResult.errors.some(e => e.includes("Unexpected hosted workflow 'rogue.yml'"))).toBe(true);

      // 3. Calling main({ workflowDir }) directly fails closed with exit code 1
      const logger = { log: jest.fn(), error: jest.fn() };
      const exit = jest.fn();
      parityMain({ logger, exit, workflowDir: testWorkflowDir });
      expect(exit).toHaveBeenCalledWith(1);
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('safety guard FAILED'));

      fs.rmSync(testWorkflowDir, { recursive: true, force: true });
    });
  });
});
