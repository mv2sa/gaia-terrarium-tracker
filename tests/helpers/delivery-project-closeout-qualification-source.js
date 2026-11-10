'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const GIT_ENV = Object.freeze({ PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Marcos Santanna',
  GIT_AUTHOR_EMAIL: '2573094+mv2sa@users.noreply.github.com', GIT_COMMITTER_NAME: 'Marcos Santanna',
  GIT_COMMITTER_EMAIL: '2573094+mv2sa@users.noreply.github.com' });
const ROOT_FILES = new Set([
  '.gitignore', 'package.json', 'package-lock.json', 'server.js', '.docs-size-baseline.json',
  '.filesize-baseline.json', '.knip-baseline.json', '.complexity-baseline.json', '.markdownlint-cli2.jsonc',
  'docker-compose.yml', 'docker-compose.internal.yml', 'docker-compose.sensor-recovery.yml',
  'playwright.smoke.config.js'
]);

function git(cwd, args, encoding = 'utf8') {
  return execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, env: GIT_ENV,
    encoding, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 });
}

function selectedSourceFiles(sourceRoot) {
  return git(sourceRoot, ['ls-files', '-co', '--exclude-standard', '-z']).split('\0').filter(file =>
    file && (file.startsWith('scripts/') || file.startsWith('lib/') || file.startsWith('.husky/') ||
      file.startsWith('tools/blue-whale/bw-c20-durable-admission/') || ROOT_FILES.has(file)))
    .sort();
}

function copySourceFiles(sourceRoot, targetRoot) {
  for (const relative of selectedSourceFiles(sourceRoot)) {
    if (relative.split('/').includes('.git')) throw new Error('Checker source mirror contains a Git metadata path.');
    const source = path.join(sourceRoot, relative), target = path.join(targetRoot, relative);
    const stat = fs.lstatSync(source);
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    if (stat.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(source), target);
    else if (stat.isFile()) {
      fs.copyFileSync(source, target);
      fs.chmodSync(target, stat.mode & 0o777);
    } else throw new Error('Checker source mirror contains an unsupported file type.');
  }
}

function createQualificationSourceRoot({ sourceRoot = path.resolve(__dirname, '../..'), npmrc = 'strict-peer-deps=true\n' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'closeout-qualification-source-'));
  fs.chmodSync(root, 0o700);
  try {
    copySourceFiles(sourceRoot, root);
    const projectDirectory = path.join(root, 'docs/projects');
    fs.mkdirSync(projectDirectory, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(projectDirectory, 'README.md'),
      '# Projects\n\n<!-- project-index:start -->\n<!-- project-index:end -->\n\nFixed fixture framing.\n');
    if (npmrc !== null) fs.writeFileSync(path.join(root, '.npmrc'), npmrc, { mode: 0o644 });
    git(root, ['init', '-q', '-b', 'master']);
    git(root, ['add', '--all']);
    git(root, ['commit', '-qm', 'checker qualification source mirror']);
    return { root, cleanup() { fs.rmSync(root, { recursive: true, force: true }); } };
  } catch (error) {
    fs.rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

module.exports = { createQualificationSourceRoot };
