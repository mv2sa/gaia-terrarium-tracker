'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const {
  DRY_RUN_PARAMETERS,
  REQUIRED_PATTERNS,
  FORBIDDEN_PATTERNS,
  checkFile,
  checkContent,
  checkParameterPresence,
  checkWorkflowPermissions,
  runParityCheck,
  WORKFLOW_PATH,
  LOCAL_SCRIPT_PATH
} = require('../scripts/release-ci/dry-run-parity');
const { BUILD_PARAMETERS } = require('../scripts/release-ci/command-manifest');
const {
  OLD_IMAGE_REPOSITORY,
  GAIA_IMAGE_REPOSITORY,
  DEFAULT_IMAGE_REPOSITORY_SELECTOR,
  GAIA_IMAGE_REPOSITORY_SELECTOR
} = require('../lib/image-repository-policy');

// ── Fixture paths ───────────────────────────────────────────────────────────

const FIXTURES_DIR = path.join(__dirname, 'fixtures/release-ci');
const VALID_WORKFLOW = path.join(FIXTURES_DIR, 'valid-dry-run-workflow.yml');
const VALID_LOCAL_SCRIPT = path.join(FIXTURES_DIR, 'valid-dry-run-local.sh');
const DRIFT_WORKFLOW_NO_OCI = path.join(FIXTURES_DIR, 'drift-dry-run-workflow-no-oci.yml');
const DRIFT_WORKFLOW_HAS_PUSH = path.join(FIXTURES_DIR, 'drift-dry-run-workflow-has-push.yml');
const DRIFT_LOCAL_NO_CLEANUP = path.join(FIXTURES_DIR, 'drift-dry-run-local-no-cleanup.sh');
const DRIFT_LOCAL_HAS_LOAD = path.join(FIXTURES_DIR, 'drift-dry-run-local-has-load.sh');
const DRIFT_WORKFLOW_NO_LEDGER = path.join(FIXTURES_DIR, 'drift-dry-run-workflow-no-ledger.yml');
const DRIFT_LOCAL_NO_TARGET = path.join(FIXTURES_DIR, 'drift-dry-run-local-no-target.sh');
const DRIFT_WORKFLOW_BAD_PERMS = path.join(FIXTURES_DIR, 'drift-dry-run-workflow-bad-perms.yml');

describe('release-ci/dry-run-parity', () => {
  describe('DRY_RUN_PARAMETERS', () => {
    it('excludes the push parameter from the command manifest', () => {
      const ids = DRY_RUN_PARAMETERS.map(p => p.id);
      expect(ids).not.toContain('push');
    });

    it('includes all other command-manifest parameters', () => {
      const expected = BUILD_PARAMETERS.filter(p => p.id !== 'push').map(p => p.id);
      const actual = DRY_RUN_PARAMETERS.map(p => p.id);
      expect(actual).toEqual(expected);
    });

    it('preserves original parameter metadata', () => {
      for (const param of DRY_RUN_PARAMETERS) {
        expect(typeof param.id).toBe('string');
        expect(typeof param.description).toBe('string');
        expect(typeof param.workflowLine).toBe('string');
        expect(typeof param.localLine).toBe('string');
      }
    });
  });

  describe('REQUIRED_PATTERNS', () => {
    it('requires OCI output, ledger validation, and cleanup', () => {
      const ids = REQUIRED_PATTERNS.map(p => p.id);
      expect(ids).toContain('oci-output');
      expect(ids).toContain('ledger-validation');
      expect(ids).toContain('cleanup');
    });

    it('each pattern has id, pattern (RegExp), and description', () => {
      for (const req of REQUIRED_PATTERNS) {
        expect(typeof req.id).toBe('string');
        expect(req.pattern).toBeInstanceOf(RegExp);
        expect(typeof req.description).toBe('string');
      }
    });
  });

  describe('FORBIDDEN_PATTERNS', () => {
    it('forbids GHCR login, push, attestation, and mutation patterns', () => {
      const ids = FORBIDDEN_PATTERNS.map(p => p.id);
      expect(ids).toContain('ghcr-login');
      expect(ids).toContain('push-flag');
      expect(ids).toContain('push-true');
      expect(ids).toContain('docker-pull');
      expect(ids).toContain('docker-push');
      expect(ids).toContain('docker-tag');
      expect(ids).toContain('docker-manifest-create');
      expect(ids).toContain('docker-manifest-push');
      expect(ids).toContain('docker-buildx-imagetools');
      expect(ids).toContain('oras-push');
      expect(ids).toContain('oras-copy');
      expect(ids).toContain('skopeo-copy');
      expect(ids).toContain('attest-provenance');
      expect(ids).toContain('attestation-verify');
      expect(ids).toContain('cosign');
      expect(ids).toContain('contents-write');
      expect(ids).toContain('id-token-write');
      expect(ids).toContain('attestations-write');
      expect(ids).toContain('packages-write');
      expect(ids).toContain('load-flag');
      expect(ids).toContain('ledger-mutation');
    });

    it('forbids git tag write', () => {
      const ids = FORBIDDEN_PATTERNS.map(p => p.id);
      expect(ids).toContain('git-tag-write');
    });

    it('forbids workflow dispatch calls', () => {
      const ids = FORBIDDEN_PATTERNS.map(p => p.id);
      expect(ids).toContain('workflow-dispatch-call');
    });

    it('each pattern has id, pattern (RegExp), and description', () => {
      for (const forbidden of FORBIDDEN_PATTERNS) {
        expect(typeof forbidden.id).toBe('string');
        expect(forbidden.pattern).toBeInstanceOf(RegExp);
        expect(typeof forbidden.description).toBe('string');
      }
    });

    it('matches forbidden signing and write-permission drift', () => {
      const cosign = FORBIDDEN_PATTERNS.find(p => p.id === 'cosign');
      const contentsWrite = FORBIDDEN_PATTERNS.find(p => p.id === 'contents-write');
      expect(cosign.pattern.test('cosign sign-blob')).toBe(true);
      expect(contentsWrite.pattern.test('contents: write')).toBe(true);
    });

    it('matches forbidden docker pull, push, and tag commands without false positives', () => {
      const dockerPull = FORBIDDEN_PATTERNS.find(p => p.id === 'docker-pull');
      const dockerPush = FORBIDDEN_PATTERNS.find(p => p.id === 'docker-push');
      const dockerTag = FORBIDDEN_PATTERNS.find(p => p.id === 'docker-tag');

      expect(dockerPull.pattern.test('docker pull ghcr.io/mv2sa/sample:1.0.0')).toBe(true);
      expect(dockerPush.pattern.test('docker push ghcr.io/mv2sa/sample:1.0.0')).toBe(true);
      expect(dockerTag.pattern.test('docker tag local:tag remote:tag')).toBe(true);

      // Must not match allowed buildx build commands or --tag flag
      expect(dockerPull.pattern.test('docker buildx build .')).toBe(false);
      expect(dockerPush.pattern.test('docker buildx build .')).toBe(false);
      expect(dockerTag.pattern.test('--tag "${IMAGE_REF}"')).toBe(false);
      expect(dockerTag.pattern.test('--tag "${IMAGE_REPOSITORY}:${RELEASE_VERSION}"')).toBe(false);
      expect(dockerPush.pattern.test('# Never pushes, tags, signs, or mutates the release ledger.')).toBe(false);
      expect(dockerTag.pattern.test('# Never pushes, tags, signs, or mutates the release ledger.')).toBe(false);
    });

    it('matches forbidden docker manifest and buildx imagetools commands without false positives', () => {
      const manifestCreate = FORBIDDEN_PATTERNS.find(p => p.id === 'docker-manifest-create');
      const manifestPush = FORBIDDEN_PATTERNS.find(p => p.id === 'docker-manifest-push');
      const imagetools = FORBIDDEN_PATTERNS.find(p => p.id === 'docker-buildx-imagetools');

      expect(manifestCreate.pattern.test('docker manifest create target:1.0 img1 img2')).toBe(true);
      expect(manifestPush.pattern.test('docker manifest push target:1.0')).toBe(true);
      expect(imagetools.pattern.test('docker buildx imagetools create -t target:1.0 img1')).toBe(true);

      // Must not match command manifest imports or normal docker buildx build
      expect(manifestCreate.pattern.test("require('./command-manifest')")).toBe(false);
      expect(manifestPush.pattern.test('# dormant command-manifest push contract')).toBe(false);
      expect(imagetools.pattern.test('docker buildx build --target "runtime" .')).toBe(false);
    });

    it('matches forbidden login commands and actions without false positives', () => {
      const login = FORBIDDEN_PATTERNS.find(p => p.id === 'ghcr-login');
      expect(login.pattern.test('docker login ghcr.io')).toBe(true);
      expect(login.pattern.test('podman login ghcr.io')).toBe(true);
      expect(login.pattern.test('gh auth login')).toBe(true);
      expect(login.pattern.test('uses: docker/login-action@v3')).toBe(true);

      // Must not match comments indicating no login
      expect(login.pattern.test('# No GHCR login, no id-token, no attestations, no packages scope.')).toBe(false);
    });

    it('matches forbidden oras and skopeo push/copy commands', () => {
      const orasPush = FORBIDDEN_PATTERNS.find(p => p.id === 'oras-push');
      const orasCopy = FORBIDDEN_PATTERNS.find(p => p.id === 'oras-copy');
      const skopeo = FORBIDDEN_PATTERNS.find(p => p.id === 'skopeo-copy');

      expect(orasPush.pattern.test('oras push ghcr.io/sample:1.0.0 artifact')).toBe(true);
      expect(orasCopy.pattern.test('oras copy src:1.0 dst:1.0')).toBe(true);
      expect(skopeo.pattern.test('skopeo copy docker://src docker://dst')).toBe(true);
    });
  });

  describe('checkParameterPresence', () => {
    it('detects context parameter in workflow syntax', () => {
      expect(checkParameterPresence('context: .', { id: 'context' })).toBe(true);
    });

    it('detects context parameter in shell syntax (trailing dot)', () => {
      expect(checkParameterPresence('  .\n', { id: 'context' })).toBe(true);
    });

    it('detects target parameter', () => {
      expect(checkParameterPresence('--target "runtime"', { id: 'target' })).toBe(true);
      expect(checkParameterPresence('target: runtime', { id: 'target' })).toBe(true);
    });

    it('detects platforms parameter', () => {
      expect(checkParameterPresence('linux/amd64,linux/arm64', { id: 'platforms' })).toBe(true);
    });

    it('detects tag parameter', () => {
      expect(checkParameterPresence('--tag "${IMAGE_REF}"', { id: 'tag' })).toBe(true);
      expect(checkParameterPresence('tags: ghcr.io/mv2sa/terrarium-tracker:${{ env.V }}', { id: 'tag' })).toBe(true);
    });

    it('detects build-arg-revision parameter', () => {
      expect(checkParameterPresence('IMAGE_REVISION=${{ github.sha }}', { id: 'build-arg-revision' })).toBe(true);
    });

    it('detects build-arg-version parameter', () => {
      expect(checkParameterPresence('IMAGE_VERSION=${RELEASE_VERSION}', { id: 'build-arg-version' })).toBe(true);
    });

    it('detects sbom parameter', () => {
      expect(checkParameterPresence('--attest type=sbom', { id: 'sbom' })).toBe(true);
      expect(checkParameterPresence('sbom: true', { id: 'sbom' })).toBe(true);
    });

    it('detects provenance parameter', () => {
      expect(checkParameterPresence('--attest type=provenance,mode=max', { id: 'provenance' })).toBe(true);
      expect(checkParameterPresence('provenance: mode=max', { id: 'provenance' })).toBe(true);
    });

    it('returns false for missing parameters', () => {
      expect(checkParameterPresence('nothing here', { id: 'target' })).toBe(false);
      expect(checkParameterPresence('nothing here', { id: 'platforms' })).toBe(false);
      expect(checkParameterPresence('nothing here', { id: 'sbom' })).toBe(false);
    });

    it('returns false for unknown parameter id', () => {
      expect(checkParameterPresence('anything', { id: 'unknown-param' })).toBe(false);
    });
  });

  describe('checkFile (real files)', () => {
    it('passes for the real workflow file', () => {
      const errors = checkFile(WORKFLOW_PATH, 'workflow');
      expect(errors).toEqual([]);
    });

    it('passes for the real local script file', () => {
      const errors = checkFile(LOCAL_SCRIPT_PATH, 'local-script');
      expect(errors).toEqual([]);
    });

    it('returns error for missing file', () => {
      const errors = checkFile('/nonexistent/file.yml', 'test');
      expect(errors.length).toBe(1);
      expect(errors[0]).toMatch(/file not found/);
    });
  });

  describe('checkFile (drift fixtures)', () => {
    it('detects missing OCI output in workflow', () => {
      const errors = checkFile(DRIFT_WORKFLOW_NO_OCI, 'workflow');
      expect(errors.some(e => e.includes('oci-output'))).toBe(true);
    });

    it('detects forbidden push in workflow', () => {
      const errors = checkFile(DRIFT_WORKFLOW_HAS_PUSH, 'workflow');
      expect(errors.some(e => e.includes('push'))).toBe(true);
    });

    it('detects missing cleanup in local script', () => {
      const errors = checkFile(DRIFT_LOCAL_NO_CLEANUP, 'local-script');
      expect(errors.some(e => e.includes('cleanup'))).toBe(true);
    });

    it('detects forbidden --load in local script', () => {
      const errors = checkFile(DRIFT_LOCAL_HAS_LOAD, 'local-script');
      expect(errors.some(e => e.includes('load-flag'))).toBe(true);
    });

    it('detects missing ledger validation in workflow', () => {
      const errors = checkFile(DRIFT_WORKFLOW_NO_LEDGER, 'workflow');
      expect(errors.some(e => e.includes('ledger-validation'))).toBe(true);
    });

    it('detects missing manifest parameter (target)', () => {
      const errors = checkFile(DRIFT_LOCAL_NO_TARGET, 'local-script');
      expect(errors.some(e => e.includes("missing manifest parameter 'target'"))).toBe(true);
    });
  });

  describe('checkWorkflowPermissions', () => {
    it('passes for the real workflow file', () => {
      const errors = checkWorkflowPermissions();
      expect(errors).toEqual([]);
    });

    it('detects missing workflow_dispatch trigger', () => {
      const errors = checkWorkflowPermissions(DRIFT_WORKFLOW_BAD_PERMS);
      expect(errors.some(e => e.includes('workflow_dispatch'))).toBe(true);
    });

    it('detects missing contents: read permission', () => {
      const errors = checkWorkflowPermissions(DRIFT_WORKFLOW_BAD_PERMS);
      expect(errors.some(e => e.includes('contents: read'))).toBe(true);
    });
  });

  describe('release-version and repository input handling (EV-04A)', () => {
    it('passes the dispatch inputs through the job environment only', () => {
      const workflow = fs.readFileSync(WORKFLOW_PATH, 'utf8');
      expect(workflow.match(/\$\{\{\s*inputs\.version\s*\}\}/g)).toHaveLength(1);
      expect(workflow.match(/\$\{\{\s*inputs\.repository\s*\}\}/g)).toHaveLength(1);
      expect(workflow).toContain('RELEASE_VERSION: ${{ inputs.version }}');
      expect(workflow).toContain('REPOSITORY_SELECTOR: ${{ inputs.repository }}');
      expect(workflow).toContain('${RELEASE_VERSION}');
      expect(workflow).toContain('process.env.REPOSITORY_SELECTOR');
      expect(workflow).toContain('node -e');
    });

    it('declares closed repository choice input with exact options old and gaia (default old)', () => {
      const workflow = fs.readFileSync(WORKFLOW_PATH, 'utf8');
      expect(workflow).toMatch(/repository:\s*\n\s*description:[^\n]+\n\s*required:\s*true\n\s*type:\s*choice\n\s*options:\s*\n\s*-\s*old\n\s*-\s*gaia\n\s*default:\s*old/m);
    });

    it('resolves IMAGE_REPOSITORY via shared policy in workflow and tags disposable OCI output only', () => {
      const workflow = fs.readFileSync(WORKFLOW_PATH, 'utf8');
      expect(workflow).toContain('resolveImageRepository(process.env.REPOSITORY_SELECTOR)');
      expect(workflow).toContain('--tag "${IMAGE_REPOSITORY}:${RELEASE_VERSION}"');
      expect(workflow).toContain('--output "type=oci,dest=${DRY_RUN_OUTPUT}/image.tar"');
      expect(workflow).toContain("trap 'rm -rf \"${DRY_RUN_OUTPUT}\"");
    });

    it('does not interpolate the local arguments into Node source', () => {
      const script = fs.readFileSync(LOCAL_SCRIPT_PATH, 'utf8');
      expect(script).toContain('--prepare "${RELEASE_VERSION}"');
      expect(script).toContain('process.env.REPOSITORY_SELECTOR');
      expect(script).not.toContain('isVersionReserved');
      expect(script).toContain('release-source-cli.js');
      expect(script).not.toContain("resolveImageRepository('${REPOSITORY_SELECTOR}')");
      expect(script).toContain('node -e "');
    });

    it('local script handles optional repository selector defaulting to old and tags via IMAGE_REF', () => {
      const script = fs.readFileSync(LOCAL_SCRIPT_PATH, 'utf8');
      expect(script).toContain('REPOSITORY_SELECTOR="${2:-old}"');
      expect(script).toContain('resolveImageRepository(process.env.REPOSITORY_SELECTOR)');
      expect(script).toContain('IMAGE_REF="${IMAGE_REPOSITORY}:${RELEASE_VERSION}"');
      expect(script).toContain('--tag "${IMAGE_REF}"');
    });
  });

  describe('local script argument validation and dual repository execution (EV-04A)', () => {
    it('rejects missing arguments with usage error', () => {
      expect(() => {
        execFileSync('bash', [LOCAL_SCRIPT_PATH], { encoding: 'utf8', stdio: 'pipe' });
      }).toThrow();
    });

    it('rejects excess arguments with usage error', () => {
      expect(() => {
        execFileSync('bash', [LOCAL_SCRIPT_PATH, '1.0.0', 'old', 'extra'], { encoding: 'utf8', stdio: 'pipe' });
      }).toThrow();
    });

    it('rejects invalid selectors before ledger check or Docker execution', () => {
      const invalidSelectors = [
        'invalid',
        ' gaia',
        'gaia ',
        'OLD',
        'Gaia',
        'GAIA',
        'docker.io/mv2sa/custom',
        'old; rm -rf /',
        '$(echo gaia)'
      ];

      for (const sel of invalidSelectors) {
        try {
          execFileSync('bash', [LOCAL_SCRIPT_PATH, '1.0.0', sel], {
            encoding: 'utf8',
            stdio: 'pipe',
            cwd: path.resolve(__dirname, '..')
          });
          throw new Error(`Expected script to fail for selector: ${sel}`);
        } catch (err) {
          const output = (err.stderr || '') + (err.stdout || '');
          expect(output).toMatch(/Invalid image repository selector/);
        }
      }
    });

    it('fails ledger validation for unreserved version after selector resolution before Docker', () => {
      try {
        execFileSync('bash', [LOCAL_SCRIPT_PATH, '999.999.999', 'gaia'], {
          encoding: 'utf8',
          stdio: 'pipe',
          cwd: path.resolve(__dirname, '..')
        });
        throw new Error('Expected script to fail for unreserved version');
      } catch (err) {
        const output = (err.stderr || '') + (err.stdout || '');
        expect(output).toMatch(/Release source verification failed/);
      }
    });

    it('executes disposable multi-arch build with correct resolved tag for default, old, and gaia via safe fake docker', () => {
      const repoRoot = path.resolve(__dirname, '..');
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-dry-run-test-'));

      try {
        const logFile = path.join(tmpDir, 'docker-args.log');
        const fakeDockerPath = path.join(tmpDir, 'docker');
        const fakeNodePath = path.join(tmpDir, 'node');
        fs.writeFileSync(
          fakeDockerPath,
          `#!/usr/bin/env bash\necho "$@" >> "${logFile}"\nexit 0\n`,
          { mode: 0o755 }
        );

        // Symlink scripts and lib to isolated tmpDir so local-dry-run.sh can resolve relative requires
        fs.symlinkSync(path.join(repoRoot, 'scripts'), path.join(tmpDir, 'scripts'), 'junction');
        fs.symlinkSync(path.join(repoRoot, 'lib'), path.join(tmpDir, 'lib'), 'junction');

        // Create git repo in tmpDir so `git rev-parse HEAD` returns a valid 40-char SHA
        execFileSync('git', ['init', '-q'], { cwd: tmpDir });
        execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpDir });
        execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpDir });
        execFileSync('git', ['commit', '--allow-empty', '-q', '-m', 'initial commit'], { cwd: tmpDir });

        const headRev = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tmpDir, encoding: 'utf8' }).trim();
        fs.writeFileSync(fakeNodePath, `#!/usr/bin/env bash
if [[ "$1" == "scripts/release-ci/release-source-cli.js" && "$2" == "--prepare" ]]; then
  printf '{"worktree":"${tmpDir}","revision":"${headRev}"}\\n'
  exit 0
fi
if [[ "$1" == "scripts/release-ci/release-source-cli.js" && "$2" == "--cleanup" ]]; then exit 0; fi
if [[ "$1" == "scripts/release-ci/verify-oci-archive-metadata.js" ]]; then exit 0; fi
exec "${process.execPath}" "$@"
`, { mode: 0o755 });

        // Write a valid reservation entry in tmpDir's release-ledger.jsonl
        const reservedVersion = '1.0.0';
        const ledgerEntry = {
          version: reservedVersion,
          revision: headRev,
          reserved_at: new Date().toISOString(),
          reserved_by: 'automated-test'
        };
        fs.writeFileSync(path.join(tmpDir, 'release-ledger.jsonl'), JSON.stringify(ledgerEntry) + '\n');

        const runLocalDryRun = (selector) => {
          fs.writeFileSync(logFile, '');
          const args = [LOCAL_SCRIPT_PATH, reservedVersion];
          if (selector !== undefined) {
            args.push(selector);
          }
          const output = execFileSync('bash', args, {
            encoding: 'utf8',
            cwd: tmpDir,
            env: {
              ...process.env,
              PATH: `${tmpDir}:${process.env.PATH}`
            }
          });
          expect(output).toContain('OK: release source matches the committed 1.0.0 reservation.');
          expect(output).toContain('Dry-run build succeeded; disposable output cleaned on exit.');
          return fs.readFileSync(logFile, 'utf8').trim();
        };

        // 1. Default (omitted selector -> old)
        const defaultArgs = runLocalDryRun();
        expect(defaultArgs).toContain(`--tag ${OLD_IMAGE_REPOSITORY}:${reservedVersion}`);
        expect(defaultArgs).toContain('type=oci');
        expect(defaultArgs).toContain('--platform linux/amd64,linux/arm64');
        expect(defaultArgs).toContain('--target runtime');
        expect(defaultArgs).toContain('--attest type=sbom');
        expect(defaultArgs).toContain('--attest type=provenance,mode=max');

        // 2. Explicit 'old' selector
        const oldArgs = runLocalDryRun(DEFAULT_IMAGE_REPOSITORY_SELECTOR);
        expect(oldArgs).toContain(`--tag ${OLD_IMAGE_REPOSITORY}:${reservedVersion}`);

        // 3. Explicit 'gaia' selector
        const gaiaArgs = runLocalDryRun(GAIA_IMAGE_REPOSITORY_SELECTOR);
        expect(gaiaArgs).toContain(`--tag ${GAIA_IMAGE_REPOSITORY}:${reservedVersion}`);
        expect(gaiaArgs).toContain('type=oci');
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe('runParityCheck (integration)', () => {
    it('passes when both real files are valid', () => {
      const result = runParityCheck({ logger: { log: jest.fn(), error: jest.fn() } });
      expect(result.passed).toBe(true);
      expect(result.errors).toEqual([]);
    });

    it('fails and logs errors when files have issues', () => {
      const logger = { log: jest.fn(), error: jest.fn() };
      const originalExitCode = process.exitCode;
      const result = runParityCheck({
        workflowPath: DRIFT_WORKFLOW_NO_LEDGER,
        localScriptPath: LOCAL_SCRIPT_PATH,
        logger
      });
      expect(result.passed).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('FAILED'));
      expect(logger.error).toHaveBeenCalledWith(expect.stringMatching(/✗/));
      process.exitCode = originalExitCode;
    });

    it('fails when local script path is invalid', () => {
      const logger = { log: jest.fn(), error: jest.fn() };
      const originalExitCode = process.exitCode;
      const result = runParityCheck({
        localScriptPath: '/nonexistent/path.sh',
        logger
      });
      expect(result.passed).toBe(false);
      expect(result.errors.some(e => e.includes('file not found'))).toBe(true);
      process.exitCode = originalExitCode;
    });
  });

  describe('contract alignment with command-manifest', () => {
    it('dry-run parameters cover every non-push manifest entry', () => {
      const manifestNonPush = BUILD_PARAMETERS.filter(p => p.id !== 'push');
      expect(DRY_RUN_PARAMETERS.length).toBe(manifestNonPush.length);
      for (const param of manifestNonPush) {
        expect(DRY_RUN_PARAMETERS.find(p => p.id === param.id)).toBeDefined();
      }
    });

    it('does not duplicate or redefine the command-manifest parameter contract', () => {
      // DRY_RUN_PARAMETERS references the SAME objects from BUILD_PARAMETERS
      for (const param of DRY_RUN_PARAMETERS) {
        const original = BUILD_PARAMETERS.find(p => p.id === param.id);
        expect(param).toBe(original);
      }
    });
  });

  describe('real file content safety', () => {
    it('workflow does not contain attestation actions', () => {
      const content = fs.readFileSync(WORKFLOW_PATH, 'utf8');
      expect(content).not.toMatch(/attest-build-provenance/);
      expect(content).not.toMatch(/gh attestation/);
    });

    it('workflow does not contain write permissions', () => {
      const content = fs.readFileSync(WORKFLOW_PATH, 'utf8');
      expect(content).not.toMatch(/id-token:\s*write/);
      expect(content).not.toMatch(/attestations:\s*write/);
      expect(content).not.toMatch(/packages:\s*write/);
      expect(content).not.toMatch(/contents:\s*write/);
    });

    it('workflow is workflow_dispatch only', () => {
      const content = fs.readFileSync(WORKFLOW_PATH, 'utf8');
      expect(content).toMatch(/on:\s*\n\s*workflow_dispatch:/m);
      // Should not have push or pull_request triggers
      expect(content).not.toMatch(/\n\s+push:/);
      expect(content).not.toMatch(/pull_request:/);
    });

    it('local script uses set -euo pipefail', () => {
      const content = fs.readFileSync(LOCAL_SCRIPT_PATH, 'utf8');
      expect(content).toMatch(/set -euo pipefail/);
    });

    it('local script uses trap for cleanup', () => {
      const content = fs.readFileSync(LOCAL_SCRIPT_PATH, 'utf8');
      expect(content).toMatch(/trap.*rm -rf/);
    });

    it('neither file contains --load', () => {
      const workflow = fs.readFileSync(WORKFLOW_PATH, 'utf8');
      const local = fs.readFileSync(LOCAL_SCRIPT_PATH, 'utf8');
      expect(workflow).not.toMatch(/--load/);
      expect(local).not.toMatch(/--load/);
    });

    it('both files use OCI output type', () => {
      const workflow = fs.readFileSync(WORKFLOW_PATH, 'utf8');
      const local = fs.readFileSync(LOCAL_SCRIPT_PATH, 'utf8');
      expect(workflow).toMatch(/type=oci/);
      expect(local).toMatch(/type=oci/);
    });

    it('both files validate ledger reservation before build', () => {
      const workflow = fs.readFileSync(WORKFLOW_PATH, 'utf8');
      const local = fs.readFileSync(LOCAL_SCRIPT_PATH, 'utf8');
      expect(workflow).toMatch(/release-source-cli\.js.*--prepare/);
      expect(local).toMatch(/release-source-cli\.js.*--prepare/);
    });

    it('neither file mutates the ledger', () => {
      const workflow = fs.readFileSync(WORKFLOW_PATH, 'utf8');
      const local = fs.readFileSync(LOCAL_SCRIPT_PATH, 'utf8');
      expect(workflow).not.toMatch(/atomicAppend/);
      expect(local).not.toMatch(/atomicAppend/);
      expect(workflow).not.toMatch(/apply:\s*true/);
      expect(local).not.toMatch(/apply:\s*true/);
    });
  });

});
