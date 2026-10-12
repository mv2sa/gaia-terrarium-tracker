'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const {
  checkContent,
  checkFile,
  checkWorkflowPermissions,
  runParityCheck,
  WORKFLOW_PATH,
  LOCAL_SCRIPT_PATH
} = require('../scripts/release-ci/dry-run-parity');

const FIXTURES_DIR = path.join(__dirname, 'fixtures/release-ci');
const VALID_WORKFLOW = path.join(FIXTURES_DIR, 'valid-dry-run-workflow.yml');
const DRIFT_WORKFLOW_BAD_PERMS = path.join(FIXTURES_DIR, 'drift-dry-run-workflow-bad-perms.yml');

describe('release-ci/dry-run-parity regressions', () => {
  describe('Oracle review regressions — publication prevention and build invocation allowlisting (EV-04A)', () => {
    const validScriptTemplate = (buildFlags) => `
#!/usr/bin/env bash
set -euo pipefail
BUILD_TARGET="runtime"
PLATFORMS="linux/amd64,linux/arm64"
IMAGE_REPOSITORY="ghcr.io/example/dry-run"
RELEASE_VERSION="1.0.0"
IMAGE_REF="\${IMAGE_REPOSITORY}:\${RELEASE_VERSION}"
node -e "const { isVersionReserved } = require('./lib/services/release-ledger'); isVersionReserved();"
DRY_RUN_OUTPUT="$(mktemp -d)"
trap 'rm -rf "\${DRY_RUN_OUTPUT}"' EXIT
docker buildx build \\
  ${buildFlags}
`;

    const standardFlags = [
      '--target "${BUILD_TARGET}"',
      '--platform "${PLATFORMS}"',
      '--output "type=oci,dest=${DRY_RUN_OUTPUT}/image.tar"',
      '--tag "${IMAGE_REF}"',
      '--build-arg "IMAGE_REVISION=${IMAGE_REVISION}"',
      '--build-arg "IMAGE_VERSION=${RELEASE_VERSION}"',
      '--build-arg "APP_DATA_FORMAT_VERSION=2"',
      '--attest type=sbom',
      '--attest type=provenance,mode=max',
      '.'
    ].join(' \\\n  ');

    it('rejects --output type=registry', () => {
      const flags = standardFlags.replace('--output "type=oci,dest=${DRY_RUN_OUTPUT}/image.tar"', '--output type=registry');
      const errors = checkContent(validScriptTemplate(flags), 'local-script');
      expect(errors.some(e => e.includes('type=registry'))).toBe(true);
    });

    it('rejects --output type=registry with name destination', () => {
      const flags = standardFlags.replace('--output "type=oci,dest=${DRY_RUN_OUTPUT}/image.tar"', '--output "type=registry,name=ghcr.io/sample/test:1.0.0"');
      const errors = checkContent(validScriptTemplate(flags), 'local-script');
      expect(errors.some(e => e.includes('type=registry'))).toBe(true);
    });

    it('rejects --output type=image,push=true', () => {
      const flags = standardFlags.replace('--output "type=oci,dest=${DRY_RUN_OUTPUT}/image.tar"', '--output "type=image,push=true"');
      const errors = checkContent(validScriptTemplate(flags), 'local-script');
      expect(errors.some(e => e.includes('type=image') || e.includes('push'))).toBe(true);
    });

    it('rejects --output type=image,push=1', () => {
      const flags = standardFlags.replace('--output "type=oci,dest=${DRY_RUN_OUTPUT}/image.tar"', '--output "type=image,push=1"');
      const errors = checkContent(validScriptTemplate(flags), 'local-script');
      expect(errors.some(e => e.includes('type=image') || e.includes('push'))).toBe(true);
    });

    it('rejects non-OCI outputs (type=docker, type=tar, type=local)', () => {
      for (const badOut of ['--output type=docker', '--output type=tar,dest=/tmp/x.tar', '--output type=local,dest=/tmp/out']) {
        const flags = standardFlags.replace('--output "type=oci,dest=${DRY_RUN_OUTPUT}/image.tar"', badOut);
        const errors = checkContent(validScriptTemplate(flags), 'local-script');
        expect(errors.some(e => e.includes('oci-output'))).toBe(true);
      }
    });

    it('rejects multiple --output destinations', () => {
      const flags = standardFlags + ' \\\n  --output "type=oci,dest=/tmp/other.tar"';
      const errors = checkContent(validScriptTemplate(flags), 'local-script');
      expect(errors.some(e => e.includes('multiple output destinations'))).toBe(true);
    });

    it('rejects line-split docker push evasion', () => {
      const script = `
#!/usr/bin/env bash
set -euo pipefail
node -e "isVersionReserved();"
trap 'rm -rf /tmp/out' EXIT
docker \\
  push ghcr.io/sample/test:1.0.0
docker buildx build ${standardFlags}
`;
      const errors = checkContent(script, 'local-script');
      expect(errors.some(e => e.includes('docker-push'))).toBe(true);
    });

    it('rejects line-split docker tag evasion', () => {
      const script = `
#!/usr/bin/env bash
set -euo pipefail
node -e "isVersionReserved();"
trap 'rm -rf /tmp/out' EXIT
docker \\
  tag \\
  local:tag remote:tag
docker buildx build ${standardFlags}
`;
      const errors = checkContent(script, 'local-script');
      expect(errors.some(e => e.includes('docker-tag'))).toBe(true);
    });

    it('rejects single-line and line-split podman push', () => {
      const scriptSingle = `
#!/usr/bin/env bash
node -e "isVersionReserved();"
trap 'rm -rf /tmp/out' EXIT
podman push ghcr.io/sample/test:1.0.0
docker buildx build ${standardFlags}
`;
      const scriptSplit = `
#!/usr/bin/env bash
node -e "isVersionReserved();"
trap 'rm -rf /tmp/out' EXIT
podman \\
  push ghcr.io/sample/test:1.0.0
docker buildx build ${standardFlags}
`;
      expect(checkContent(scriptSingle, 'local-script').some(e => e.includes('podman-push'))).toBe(true);
      expect(checkContent(scriptSplit, 'local-script').some(e => e.includes('podman-push'))).toBe(true);
    });

    it('rejects single-line and line-split crane copy and crane push', () => {
      const scriptCopy = `
#!/usr/bin/env bash
node -e "isVersionReserved();"
trap 'rm -rf /tmp/out' EXIT
crane \\
  copy src:tag dst:tag
docker buildx build ${standardFlags}
`;
      const scriptPush = `
#!/usr/bin/env bash
node -e "isVersionReserved();"
trap 'rm -rf /tmp/out' EXIT
crane push tarball.tar dst:tag
docker buildx build ${standardFlags}
`;
      expect(checkContent(scriptCopy, 'local-script').some(e => e.includes('crane-copy'))).toBe(true);
      expect(checkContent(scriptPush, 'local-script').some(e => e.includes('crane-copy'))).toBe(true);
    });

    it('rejects single-line and line-split regctl image copy', () => {
      const script = `
#!/usr/bin/env bash
node -e "isVersionReserved();"
trap 'rm -rf /tmp/out' EXIT
regctl \\
  image \\
  copy src:tag dst:tag
docker buildx build ${standardFlags}
`;
      expect(checkContent(script, 'local-script').some(e => e.includes('regctl-copy'))).toBe(true);
    });

    it('rejects single-line and line-split skopeo sync and skopeo copy', () => {
      const scriptSync = `
#!/usr/bin/env bash
node -e "isVersionReserved();"
trap 'rm -rf /tmp/out' EXIT
skopeo \\
  sync --src docker://src --dest docker://dst
docker buildx build ${standardFlags}
`;
      const scriptCopy = `
#!/usr/bin/env bash
node -e "isVersionReserved();"
trap 'rm -rf /tmp/out' EXIT
skopeo copy docker://src docker://dst
docker buildx build ${standardFlags}
`;
      expect(checkContent(scriptSync, 'local-script').some(e => e.includes('skopeo-sync'))).toBe(true);
      expect(checkContent(scriptCopy, 'local-script').some(e => e.includes('skopeo-copy'))).toBe(true);
    });

    it('rejects comments pretending to contain required patterns when executable code is missing them', () => {
      const noLedger = `
#!/usr/bin/env bash
# isVersionReserved();
DRY_RUN_OUTPUT="$(mktemp -d)"
trap 'rm -rf "\${DRY_RUN_OUTPUT}"' EXIT
docker buildx build ${standardFlags}
`;
      expect(checkContent(noLedger, 'local-script').some(e => e.includes('ledger-validation'))).toBe(true);

      const noCleanup = `
#!/usr/bin/env bash
node -e "isVersionReserved();"
# trap 'rm -rf /tmp/out' EXIT
docker buildx build ${standardFlags}
`;
      expect(checkContent(noCleanup, 'local-script').some(e => e.includes('cleanup'))).toBe(true);

      const noOci = `
#!/usr/bin/env bash
node -e "isVersionReserved();"
trap 'rm -rf /tmp/out' EXIT
# --output type=oci,dest=/tmp/image.tar
docker buildx build \\
  --target "runtime" \\
  --platform "linux/amd64,linux/arm64" \\
  --tag "ghcr.io/sample/test:1.0.0" \\
  --build-arg "IMAGE_REVISION=123" \\
  --build-arg "IMAGE_VERSION=1.0.0" \\
  --build-arg "APP_DATA_FORMAT_VERSION=2" \\
  --attest type=sbom \\
  --attest type=provenance,mode=max \\
  .
`;
      expect(checkContent(noOci, 'local-script').some(e => e.includes('oci-output'))).toBe(true);
    });

    it('does not trigger false positives on safety comments describing prohibited behavior', () => {
      const scriptWithSafetyComments = `${validScriptTemplate(standardFlags)}
# Safety guarantees:
# Never pushes, tags, signs, or mutates the release ledger.
# No GHCR login, no id-token, no attestations, no packages scope.
# docker push and podman push are forbidden.
# push: true must never appear.
`;
      expect(checkContent(scriptWithSafetyComments, 'local-script')).toEqual([]);
    });

    it('rejects unknown or unapproved flags in docker buildx build', () => {
      const unknownFlag = standardFlags + ' \\\n  --no-cache';
      const errors = checkContent(validScriptTemplate(unknownFlag), 'local-script');
      expect(errors.some(e => e.includes('unknown or unapproved flag'))).toBe(true);
    });

    it('rejects multiple tags in docker buildx build', () => {
      const multiTag = standardFlags + ' \\\n  --tag "ghcr.io/sample/extra:2.0.0"';
      const errors = checkContent(validScriptTemplate(multiTag), 'local-script');
      expect(errors.some(e => e.includes('multiple tags found'))).toBe(true);
    });

    it.each([
      'FOO=bar docker push ghcr.io/sample/test:1',
      'env FOO=bar docker push ghcr.io/sample/test:1',
      'command docker push ghcr.io/sample/test:1',
      'sudo docker push ghcr.io/sample/test:1',
      'f(){ docker push ghcr.io/sample/test:1; }; f',
      '(docker push ghcr.io/sample/test:1)',
      "bash -c 'docker push ghcr.io/sample/test:1'"
    ])('rejects publication hidden by wrappers or grouping: %s', hiddenCommand => {
      const script = `${validScriptTemplate(standardFlags)}\n${hiddenCommand}\n`;
      expect(checkContent(script, 'local-script'))
        .toEqual(expect.arrayContaining([expect.stringMatching(/docker push|docker-push/)]));
    });

    it('rejects escaped command names hidden behind wrappers', () => {
      const script = `${validScriptTemplate(standardFlags)}\ncommand docker p\\ush ghcr.io/sample/test:1\n`;
      expect(checkContent(script, 'local-script'))
        .toEqual(expect.arrayContaining([expect.stringMatching(/docker push|docker-push/)]));
    });

    it('rejects quoted command names hidden behind wrappers', () => {
      const script = `${validScriptTemplate(standardFlags)}\ncommand "docker" "push" ghcr.io/sample/test:1\n`;
      expect(checkContent(script, 'local-script'))
        .toEqual(expect.arrayContaining([expect.stringMatching(/docker push|docker-push/)]));
    });

    it('rejects duplicate or conflicting build arguments', () => {
      for (const extra of [
        '--build-arg "IMAGE_REVISION=other"',
        '--build-arg "IMAGE_VERSION=other"',
        '--build-arg "OTHER=value"'
      ]) {
        const errors = checkContent(validScriptTemplate(`${standardFlags} \\\n  ${extra}`), 'local-script');
        expect(errors.some(e => e.includes('build arguments must be exactly'))).toBe(true);
      }
    });

    it('rejects duplicate, disabled, or unknown attestations', () => {
      for (const mutated of [
        `${standardFlags} \\\n  --attest type=sbom`,
        standardFlags.replace('--attest type=sbom', '--sbom=false'),
        standardFlags.replace('--attest type=provenance,mode=max', '--provenance=false'),
        standardFlags.replace('--attest type=sbom', '--attest type=unknown')
      ]) {
        const errors = checkContent(validScriptTemplate(mutated), 'local-script');
        expect(errors.some(e => e.includes('attestations must be exactly'))).toBe(true);
      }
    });

    it('rejects arbitrary tag and build argument values', () => {
      const badTag = standardFlags.replace('--tag "${IMAGE_REF}"', '--tag "ghcr.io/other/repo:latest"');
      expect(checkContent(validScriptTemplate(badTag), 'local-script'))
        .toEqual(expect.arrayContaining([expect.stringMatching(/tag must be exactly/)]));
      const badRevision = standardFlags.replace('IMAGE_REVISION=${IMAGE_REVISION}', 'IMAGE_REVISION=abc');
      expect(checkContent(validScriptTemplate(badRevision), 'local-script'))
        .toEqual(expect.arrayContaining([expect.stringMatching(/build arguments must be exactly/)]));
    });

    it('rejects untrusted local target, platform, or image-ref assignments', () => {
      const valid = validScriptTemplate(standardFlags);
      expect(checkContent(valid, 'local-script')).toEqual([]);
      for (const [from, to] of [
        ['BUILD_TARGET="runtime"', 'BUILD_TARGET="attacker"'],
        ['PLATFORMS="linux/amd64,linux/arm64"', 'PLATFORMS="linux/amd64"'],
        ['IMAGE_REF="${IMAGE_REPOSITORY}:${RELEASE_VERSION}"', 'IMAGE_REF="attacker:latest"']
      ]) {
        expect(checkContent(valid.replace(from, to), 'local-script').length).toBeGreaterThan(0);
      }
    });

    it('rejects a later conflicting assignment that would override an approved value', () => {
      for (const conflict of [
        'BUILD_TARGET="attacker"',
        'PLATFORMS="linux/amd64"',
        'IMAGE_REF="attacker:latest"'
      ]) {
        const errors = checkContent(`${validScriptTemplate(standardFlags)}\n${conflict}\n`, 'local-script');
        expect(errors.some(error => error.includes('assigned exactly once'))).toBe(true);
      }
    });

    it('rejects assignment-looking arguments that do not modify shell state', () => {
      for (const fake of [
        ': BUILD_TARGET=runtime',
        'printf %s PLATFORMS=linux/amd64,linux/arm64',
        'env IMAGE_REF=${IMAGE_REPOSITORY}:${RELEASE_VERSION} true'
      ]) {
        const script = validScriptTemplate(standardFlags)
          .replace(/^BUILD_TARGET=.*$/m, '')
          .replace(/^PLATFORMS=.*$/m, '')
          .replace(/^IMAGE_REF=.*$/m, '');
        const errors = checkContent(`${script}\n${fake}\n`, 'local-script');
        expect(errors.some(error => error.includes('assigned exactly once'))).toBe(true);
      }
    });
  });

  describe('Oracle review regressions — workflow triggers and permissions exactness (EV-04A)', () => {
    const validWorkflowYaml = `
name: Dry Run
on:
  workflow_dispatch:
    inputs:
      version:
        required: true
        type: string
permissions:
  contents: read
jobs:
  dry-run:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Validate ledger
        run: |
          node -e "const { isVersionReserved } = require('./lib/services/release-ledger'); isVersionReserved();"
      - name: Build
        run: |
          DRY_RUN_OUTPUT="$(mktemp -d)"
          trap 'rm -rf "\${DRY_RUN_OUTPUT}"' EXIT
          docker buildx build \\
            --target "runtime" \\
            --platform "linux/amd64,linux/arm64" \\
            --output "type=oci,dest=\${DRY_RUN_OUTPUT}/image.tar" \\
            --tag "\${IMAGE_REPOSITORY}:\${RELEASE_VERSION}" \\
            --build-arg "IMAGE_REVISION=\${IMAGE_REVISION}" \\
            --build-arg "IMAGE_VERSION=\${RELEASE_VERSION}" \\
            --build-arg "APP_DATA_FORMAT_VERSION=2" \\
            --attest type=sbom \\
            --attest type=provenance,mode=max \\
            .
`;

    it('passes for valid dispatch-only workflow with contents: read permissions', () => {
      expect(checkContent(validWorkflowYaml, 'workflow', { isWorkflow: true })).toEqual([]);
    });

    it('rejects workflow with workflow_dispatch + push trigger', () => {
      const yaml = validWorkflowYaml.replace(
        'on:\n  workflow_dispatch:',
        'on:\n  workflow_dispatch:\n  push:\n    branches: [master]'
      );
      const errors = checkContent(yaml, 'workflow', { isWorkflow: true });
      expect(errors.some(e => e.includes('workflow_dispatch only'))).toBe(true);
      expect(errors.some(e => e.includes('must not trigger on push'))).toBe(true);
    });

    it('rejects workflow with workflow_dispatch + pull_request trigger', () => {
      const yaml = validWorkflowYaml.replace(
        'on:\n  workflow_dispatch:',
        'on:\n  workflow_dispatch:\n  pull_request:'
      );
      const errors = checkContent(yaml, 'workflow', { isWorkflow: true });
      expect(errors.some(e => e.includes('workflow_dispatch only'))).toBe(true);
      expect(errors.some(e => e.includes('must not trigger on pull_request'))).toBe(true);
    });

    it('rejects workflow with schedule, repository_dispatch, or workflow_call triggers', () => {
      for (const trigger of ['schedule:\n    - cron: "0 0 * * *"', 'repository_dispatch:', 'workflow_call:']) {
        const yaml = validWorkflowYaml.replace('on:\n  workflow_dispatch:', `on:\n  ${trigger}`);
        const errors = checkContent(yaml, 'workflow', { isWorkflow: true });
        expect(errors.some(e => e.includes('workflow_dispatch only'))).toBe(true);
      }
    });

    it('rejects workflow with permissions: write-all', () => {
      const yaml = validWorkflowYaml.replace('permissions:\n  contents: read', 'permissions: write-all');
      const errors = checkContent(yaml, 'workflow', { isWorkflow: true });
      expect(errors.some(e => e.includes('write-all'))).toBe(true);
    });

    it('rejects workflow with permissions: read-all', () => {
      const yaml = validWorkflowYaml.replace('permissions:\n  contents: read', 'permissions: read-all');
      const errors = checkContent(yaml, 'workflow', { isWorkflow: true });
      expect(errors.some(e => e.includes('read-all'))).toBe(true);
    });

    it('rejects workflow with permissions: contents: write', () => {
      const yaml = validWorkflowYaml.replace('contents: read', 'contents: write');
      const errors = checkContent(yaml, 'workflow', { isWorkflow: true });
      expect(errors.some(e => e.includes('contents: write') || e.includes('contents: read'))).toBe(true);
    });

    it('rejects workflow with actions: write permission', () => {
      const yaml = validWorkflowYaml.replace('permissions:\n  contents: read', 'permissions:\n  contents: read\n  actions: write');
      const errors = checkContent(yaml, 'workflow', { isWorkflow: true });
      expect(errors.some(e => e.includes('actions: write') || e.includes('actions-write'))).toBe(true);
    });

    it('rejects workflow with extra permission keys (packages: read, id-token: write)', () => {
      const yamlPackages = validWorkflowYaml.replace('permissions:\n  contents: read', 'permissions:\n  contents: read\n  packages: read');
      const errorsPackages = checkContent(yamlPackages, 'workflow', { isWorkflow: true });
      expect(errorsPackages.some(e => e.includes('extra keys'))).toBe(true);

      const yamlIdToken = validWorkflowYaml.replace('permissions:\n  contents: read', 'permissions:\n  contents: read\n  id-token: write');
      const errorsIdToken = checkContent(yamlIdToken, 'workflow', { isWorkflow: true });
      expect(errorsIdToken.some(e => e.includes('extra keys') || e.includes('id-token'))).toBe(true);
    });

    it('rejects workflow where permissions is empty or missing contents: read', () => {
      const yamlNoPerms = validWorkflowYaml.replace('permissions:\n  contents: read', '# no perms');
      const errors = checkContent(yamlNoPerms, 'workflow', { isWorkflow: true });
      expect(errors.some(e => e.includes('contents: read'))).toBe(true);
    });

    it('rejects normal dash-prefixed unapproved or login actions', () => {
      const login = validWorkflowYaml.replace(
        '- uses: actions/checkout@v4',
        '- uses: docker/login-action@v3'
      );
      expect(checkContent(login, 'workflow', { isWorkflow: true }))
        .toEqual(expect.arrayContaining([expect.stringMatching(/allowlist|login/)]));
      const unknown = validWorkflowYaml.replace(
        '- uses: actions/checkout@v4',
        '- uses: owner/unreviewed-action@v1'
      );
      expect(checkContent(unknown, 'workflow', { isWorkflow: true }))
        .toEqual(expect.arrayContaining([expect.stringMatching(/closed dry-run allowlist/)]));
    });

    it('rejects job-level permissions even when top-level contents read is present', () => {
      const yaml = validWorkflowYaml.replace(
        'runs-on: ubuntu-latest',
        'runs-on: ubuntu-latest\n    permissions:\n      packages: write'
      );
      expect(checkContent(yaml, 'workflow', { isWorkflow: true }))
        .toEqual(expect.arrayContaining([expect.stringMatching(/job-level|duplicate permissions/)]));
    });

    it.each([
      ['run folded scalar', 'run: |', 'run: >'],
      ['spaced run key', 'run: |', 'run : |'],
      ['spaced uses key', '- uses: actions/checkout@v4', '- uses : docker/login-action@v3'],
      ['spaced permissions key', 'permissions:', 'permissions : write-all'],
      ['flow action mapping', '- uses: actions/checkout@v4', '- { uses: docker/login-action@v3 }']
    ])('fails closed for alternate YAML syntax: %s', (_name, from, to) => {
      const yaml = validWorkflowYaml.replace(from, to);
      expect(checkContent(yaml, 'workflow', { isWorkflow: true }).length).toBeGreaterThan(0);
    });

    it.each([
      ['quoted uses key', '- uses: actions/checkout@v4', '- "uses": docker/login-action@v3'],
      ['quoted job permissions key', 'runs-on: ubuntu-latest', 'runs-on: ubuntu-latest\n    "permissions": write-all'],
      ['indented literal run scalar', 'run: |', 'run: |2']
    ])('fails closed for canonical-parser bypass: %s', (_name, from, to) => {
      const yaml = validWorkflowYaml.replace(from, to);
      expect(checkContent(yaml, 'workflow', { isWorkflow: true }).length).toBeGreaterThan(0);
    });

    it.each(['evil', 'evil.foo', 'evil/path']) (
      'rejects anchored quoted-use flow mappings and aliases with name %s',
      anchorName => {
        const yaml = validWorkflowYaml.replace(
          '- uses: actions/checkout@v4',
          `- &${anchorName} { "uses": docker/login-action@v3 }\n      - *${anchorName}`
        );
        expect(checkContent(yaml, 'workflow', { isWorkflow: true }))
          .toEqual(expect.arrayContaining([expect.stringMatching(/anchors|aliases/)]));
      }
    );
  });

  describe('CLI execution (require.main === module)', () => {
    it('exits zero when run directly as a script', () => {
      const { execFileSync } = require('child_process');
      const scriptPath = path.join(__dirname, '..', 'scripts', 'release-ci', 'dry-run-parity.js');
      const result = execFileSync('node', [scriptPath], { encoding: 'utf8' });
      expect(result).toMatch(/passed/);
    });
  });
});
