'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const cliInputs = require('../scripts/delivery/cli-inputs');
const {
  initArtifactWorkspace,
  writeArtifactFile,
  buildDeployRequest,
  buildDeployBinding,
  INERT_TEMPLATES,
  scaffoldWorkspaceArtifacts
} = require('../scripts/delivery/artifact-scaffold');

const cleanupDirs = [];
afterEach(() => {
  while (cleanupDirs.length) {
    const dir = cleanupDirs.pop();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (_) {}
  }
});

function createTempDir(prefix = 'artifact-scaffold-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupDirs.push(dir);
  fs.chmodSync(dir, 0o700);
  return fs.realpathSync(dir);
}

describe('delivery-artifact-scaffold lane contracts', () => {
  test('workspace init enforces canonical 0700 mode and preserves existing ancestor permissions', () => {
    const base = createTempDir('artifact-ancestors-');
    const parent = path.join(base, 'level1');
    fs.mkdirSync(parent, { mode: 0o755 });
    const beforeParentMode = fs.lstatSync(parent).mode & 0o7777;

    const targetDir = path.join(parent, 'workspace');
    const res = initArtifactWorkspace({ dir: targetDir });

    expect(res.created).toBe(true);
    expect(res.existing).toBe(false);
    expect(res.dir).toBe(targetDir);

    const targetStat = fs.lstatSync(targetDir);
    expect(targetStat.mode & 0o777).toBe(0o700);
    expect(targetStat.uid).toBe(process.getuid());

    // Existing ancestor permissions must NOT be modified
    const afterParentMode = fs.lstatSync(parent).mode & 0o7777;
    expect(afterParentMode).toBe(beforeParentMode);

    // Repeated call is safe, idempotent, and preserves existing directory
    const repeated = initArtifactWorkspace({ dir: targetDir });
    expect(repeated.created).toBe(false);
    expect(repeated.existing).toBe(true);
  });

  test('workspace init rejects symlinked parent or non-canonical paths', () => {
    const base = createTempDir('artifact-symlink-parent-');
    const realTarget = path.join(base, 'real-parent');
    fs.mkdirSync(realTarget, { mode: 0o700 });
    const linkParent = path.join(base, 'link-parent');
    fs.symlinkSync(realTarget, linkParent);

    // Target inside symlinked parent must be rejected
    const targetDir = path.join(linkParent, 'ws');
    expect(() => {
      initArtifactWorkspace({ dir: targetDir });
    }).toThrow();
  });

  test('file writing enforces mode 0600 and exclusive no-overwrite preserving user bytes', () => {
    const base = createTempDir('artifact-file-write-');
    const targetFile = path.join(base, 'custom.json');

    // First write: succeeds
    const userContent = JSON.stringify({ custom: 'user-bytes-1' });
    const firstRes = writeArtifactFile({ filePath: targetFile, content: userContent });
    expect(firstRes.written).toBe(true);
    expect(firstRes.preserved).toBe(false);

    const fileStat = fs.lstatSync(targetFile);
    expect(fileStat.mode & 0o777).toBe(0o600);

    // Second write with different content: does NOT overwrite, preserves user bytes
    const secondContent = JSON.stringify({ custom: 'new-bytes' });
    const secondRes = writeArtifactFile({ filePath: targetFile, content: secondContent });
    expect(secondRes.written).toBe(false);
    expect(secondRes.preserved).toBe(true);

    const finalContent = fs.readFileSync(targetFile, 'utf8');
    expect(finalContent.trim()).toBe(userContent.trim());
  });

  test('writeArtifactFile refuses existing symlink and unsafe files rather than returning preserved', () => {
    const base = createTempDir('artifact-symlink-file-');
    const outsideFile = path.join(base, 'outside.txt');
    fs.writeFileSync(outsideFile, 'outside-payload', { mode: 0o600 });

    const linkFile = path.join(base, 'target-link.json');
    fs.symlinkSync(outsideFile, linkFile);

    // Existing symlink MUST be refused, NEVER reported as preserved:true
    expect(() => {
      writeArtifactFile({ filePath: linkFile, content: 'attempted-write' });
    }).toThrow();
  });

  test('writeArtifactFile refuses non-private file modes and non-canonical paths', () => {
    const base = createTempDir('artifact-insecure-mode-');
    const targetFile = path.join(base, 'world-readable.json');
    fs.writeFileSync(targetFile, 'data', { mode: 0o666 });

    expect(() => {
      writeArtifactFile({ filePath: targetFile, content: 'new-data' });
    }).toThrow();
  });

  test('scaffoldWorkspaceArtifacts validates requests and bindings before any writes', () => {
    const base = createTempDir('artifact-preval-');
    const targetWorkspace = path.join(base, 'ws-invalid');

    const invalidRequest = {
      installation: '/tmp',
      stateDir: '/tmp',
      context: 'default',
      projectName: 'test',
      composeFiles: ['docker-compose.yml', 'docker-compose.internal.yml'],
      healthUrl: 'invalid://url',
      target: {
        ref: 'repo@sha256:' + 'a'.repeat(64),
        platform: 'linux/amd64',
        version: '1.0.0',
        revision: 'b'.repeat(40),
        dataFormat: 2
      }
    };

    expect(() => {
      scaffoldWorkspaceArtifacts({
        workspaceDir: targetWorkspace,
        deployRequest: invalidRequest
      });
    }).toThrow();

    expect(fs.existsSync(targetWorkspace)).toBe(false);
  });

  test('inert templates contain marked placeholders rejected by all real validators', () => {
    expect(() => {
      cliInputs.request(INERT_TEMPLATES.deployRequest);
    }).toThrow();

    expect(() => {
      cliInputs.binding(INERT_TEMPLATES.deployBinding);
    }).toThrow();

    expect(() => {
      cliInputs.deployAck(INERT_TEMPLATES.deployAck);
    }).toThrow();

    expect(() => {
      cliInputs.localReview(INERT_TEMPLATES.localReview);
    }).toThrow();
  });

  test('scaffoldWorkspaceArtifacts creates workspace with templates and requested artifacts', () => {
    const base = createTempDir('artifact-full-ws-');
    const installationDir = path.join(base, 'inst');
    const stateDir = path.join(base, 'state');
    const wsDir = path.join(base, 'workspace');

    fs.mkdirSync(installationDir, { mode: 0o700 });
    fs.mkdirSync(stateDir, { mode: 0o700 });

    const validRequest = {
      installation: fs.realpathSync(installationDir),
      stateDir: fs.realpathSync(stateDir),
      context: 'default',
      projectName: 'artifact-fixture',
      composeFiles: ['docker-compose.yml', 'docker-compose.internal.yml'],
      healthUrl: 'http://127.0.0.1:3197/api/version',
      target: {
        ref: 'ghcr.io/mv2sa/gaia-terrarium-tracker@sha256:' + '1'.repeat(64),
        platform: 'linux/amd64',
        version: '1.0.0',
        revision: '1'.repeat(40),
        dataFormat: 2
      }
    };

    const validBinding = {
      stateDir: fs.realpathSync(stateDir),
      planHash: '2'.repeat(64)
    };

    const res = scaffoldWorkspaceArtifacts({
      workspaceDir: wsDir,
      deployRequest: validRequest,
      deployBinding: validBinding,
      includeTemplates: true
    });

    expect(res.authority).toBe(false);
    expect(res.readOnly).toBe(false);
    expect(res.files.length).toBe(6);
    expect(res.preserved.length).toBe(0);

    expect(fs.existsSync(path.join(wsDir, 'deploy-request.json'))).toBe(true);
    expect(fs.existsSync(path.join(wsDir, 'deploy-binding.json'))).toBe(true);

    // Repeated call preserves all existing user bytes
    const repeated = scaffoldWorkspaceArtifacts({
      workspaceDir: wsDir,
      deployRequest: validRequest,
      deployBinding: validBinding,
      includeTemplates: true
    });

    expect(repeated.files.length).toBe(0);
    expect(repeated.preserved.length).toBe(6);
  });

  test('no live deployment modules imported into artifact-scaffold', () => {
    const scaffoldSource = fs.readFileSync(path.join(__dirname, '../scripts/delivery/artifact-scaffold.js'), 'utf8');
    expect(scaffoldSource).not.toContain('deploy-runtime');
    expect(scaffoldSource).not.toContain('deploy-plan');
    expect(scaffoldSource).not.toContain('deploy-storage');
    expect(scaffoldSource).not.toContain('deploy-compose');
  });
});
