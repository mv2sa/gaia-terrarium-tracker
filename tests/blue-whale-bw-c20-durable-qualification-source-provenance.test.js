'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const {
  PROVENANCE_ALGORITHM,
  DEFAULT_BOUNDED_ROOTS,
  captureSourceProvenance,
  computeSourceDigest,
  computeLegacyHarnessDigest,
  computeHarnessDigest,
  writeSourceManifest
} = require('../tools/blue-whale/bw-c20-durable-admission/qualification-source-provenance');

describe('BW-C20 Qualification Source Provenance', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-source-prov-test-'));
    fs.chmodSync(tmpRoot, 0o700);
  });

  afterEach(() => {
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('Workspace live repo: captureSourceProvenance produces valid deterministic public-safe provenance', () => {
    const prov1 = captureSourceProvenance();
    expect(prov1.algorithm).toBe(PROVENANCE_ALGORITHM);
    expect(prov1.algorithm).toBe('sha256-root-relative-v2+scope');
    expect(prov1.scope).toEqual(DEFAULT_BOUNDED_ROOTS);
    expect(typeof prov1.sourceDigest).toBe('string');
    expect(/^[0-9a-f]{64}$/.test(prov1.sourceDigest)).toBe(true);
    expect(prov1.fileCount).toBeGreaterThan(50);

    const prov2 = captureSourceProvenance();
    expect(prov2.sourceDigest).toBe(prov1.sourceDigest);
    expect(prov2.fileCount).toBe(prov1.fileCount);

    // Verify publicsafe noabspath
    const manifest = prov1.manifest;
    expect(manifest.format).toBe('bw-c20-source-manifest');
    expect(manifest.version).toBe(1);
    expect(manifest.algorithm).toBe(PROVENANCE_ALGORITHM);
    expect(manifest.sourceDigest).toBe(prov1.sourceDigest);
    expect(manifest.fileCount).toBe(prov1.fileCount);
    expect(manifest.totalBytes).toBeGreaterThan(0);
    expect(Array.isArray(manifest.files)).toBe(true);

    for (const f of manifest.files) {
      expect(typeof f.path).toBe('string');
      expect(f.path.startsWith('/')).toBe(false);
      expect(f.path.startsWith('\\')).toBe(false);
      expect(/^[a-zA-Z]:/.test(f.path)).toBe(false);
      expect(f.path.includes('..')).toBe(false);
      expect(typeof f.size).toBe('number');
      expect(typeof f.mode).toBe('string');
      expect(/^[0-7]{4}$/.test(f.mode)).toBe(true);
      expect(typeof f.sha256).toBe('string');
      expect(/^[0-9a-f]{64}$/.test(f.sha256)).toBe(true);
      // NEVER protected SVG
      expect(f.path.endsWith('.svg')).toBe(false);
    }
  });

  function setupTinyFixtureRepo(repoDir) {
    const dirs = [
      'lib',
      'tests/helpers',
      'tools/blue-whale/bw-c20-durable-admission',
      'tools/blue-whale/bw-c20-source-proof',
      'tools/blue-whale/bw-c20-synthetic-evaluation'
    ];
    for (const d of dirs) {
      fs.mkdirSync(path.join(repoDir, d), { recursive: true, mode: 0o755 });
    }
    fs.writeFileSync(path.join(repoDir, 'lib/core.js'), 'module.exports = { core: 1 };\n', { mode: 0o644 });
    fs.writeFileSync(path.join(repoDir, 'tests/helpers/dla-fixture.js'), 'module.exports = { fixture: true };\n', { mode: 0o644 });
    fs.writeFileSync(path.join(repoDir, 'tools/blue-whale/bw-c20-durable-admission/entry.js'), 'module.exports = {};\n', { mode: 0o644 });
    fs.writeFileSync(path.join(repoDir, 'tools/blue-whale/bw-c20-source-proof/proof.js'), 'module.exports = {};\n', { mode: 0o644 });
    fs.writeFileSync(path.join(repoDir, 'tools/blue-whale/bw-c20-synthetic-evaluation/eval.js'), 'module.exports = {};\n', { mode: 0o644 });
    fs.writeFileSync(path.join(repoDir, 'package.json'), '{"name":"test-repo","version":"1.0.0"}\n', { mode: 0o644 });
    fs.writeFileSync(path.join(repoDir, 'package-lock.json'), '{"name":"test-repo","lockfileVersion":3}\n', { mode: 0o644 });
  }

  test('Fixture tree: captures deterministic provenance across bounded roots', () => {
    const fixtureDir = path.join(tmpRoot, 'fixture-repo');
    fs.mkdirSync(fixtureDir, { mode: 0o700 });
    setupTinyFixtureRepo(fixtureDir);

    const capA = captureSourceProvenance({ repoRoot: fixtureDir });
    const capB = captureSourceProvenance({ repoRoot: fixtureDir });

    expect(capA.fileCount).toBe(7);
    expect(capA.sourceDigest).toBe(capB.sourceDigest);
    expect(computeSourceDigest({ repoRoot: fixtureDir })).toBe(capA.sourceDigest);
  });

  test('Fixture tree: modifying dirty tests/helpers/dla-fixture.js changes sourceDigest', () => {
    const fixtureDir = path.join(tmpRoot, 'fixture-repo-dla');
    fs.mkdirSync(fixtureDir, { mode: 0o700 });
    setupTinyFixtureRepo(fixtureDir);

    const initialDigest = captureSourceProvenance({ repoRoot: fixtureDir }).sourceDigest;

    // Mutate tests/helpers/dla-fixture.js
    fs.writeFileSync(
      path.join(fixtureDir, 'tests/helpers/dla-fixture.js'),
      'module.exports = { fixture: true, mutated: true };\n'
    );

    const modifiedDigest = captureSourceProvenance({ repoRoot: fixtureDir }).sourceDigest;
    expect(modifiedDigest).not.toBe(initialDigest);
  });

  test('Fixture tree: modifying lib/** changes sourceDigest', () => {
    const fixtureDir = path.join(tmpRoot, 'fixture-repo-lib');
    fs.mkdirSync(fixtureDir, { mode: 0o700 });
    setupTinyFixtureRepo(fixtureDir);

    const initialDigest = captureSourceProvenance({ repoRoot: fixtureDir }).sourceDigest;

    // Mutate lib/core.js
    fs.writeFileSync(
      path.join(fixtureDir, 'lib/core.js'),
      'module.exports = { core: 2 };\n'
    );

    const modifiedDigest = captureSourceProvenance({ repoRoot: fixtureDir }).sourceDigest;
    expect(modifiedDigest).not.toBe(initialDigest);
  });

  test('Fixture tree: modifying package.json or package-lock.json changes sourceDigest', () => {
    const fixtureDir = path.join(tmpRoot, 'fixture-repo-pkg');
    fs.mkdirSync(fixtureDir, { mode: 0o700 });
    setupTinyFixtureRepo(fixtureDir);

    const initialDigest = captureSourceProvenance({ repoRoot: fixtureDir }).sourceDigest;

    fs.writeFileSync(
      path.join(fixtureDir, 'package.json'),
      '{"name":"test-repo","version":"1.0.1"}\n'
    );

    const modifiedDigest = captureSourceProvenance({ repoRoot: fixtureDir }).sourceDigest;
    expect(modifiedDigest).not.toBe(initialDigest);
  });

  test('Fixture tree: changing file mode changes sourceDigest', () => {
    const fixtureDir = path.join(tmpRoot, 'fixture-repo-mode');
    fs.mkdirSync(fixtureDir, { mode: 0o700 });
    setupTinyFixtureRepo(fixtureDir);

    const initialDigest = captureSourceProvenance({ repoRoot: fixtureDir }).sourceDigest;

    // Change permissions on lib/core.js to executable 0755
    fs.chmodSync(path.join(fixtureDir, 'lib/core.js'), 0o755);

    const modifiedDigest = captureSourceProvenance({ repoRoot: fixtureDir }).sourceDigest;
    expect(modifiedDigest).not.toBe(initialDigest);
  });

  test('Fixture tree: ignores SVG files and never includes protectedSVG', () => {
    const fixtureDir = path.join(tmpRoot, 'fixture-repo-svg');
    fs.mkdirSync(fixtureDir, { mode: 0o700 });
    setupTinyFixtureRepo(fixtureDir);

    const initialCapture = captureSourceProvenance({ repoRoot: fixtureDir });

    // Add .svg files to lib and tools
    fs.writeFileSync(path.join(fixtureDir, 'lib/asset.svg'), '<svg><circle/></svg>\n');
    fs.writeFileSync(path.join(fixtureDir, 'tools/blue-whale/bw-c20-durable-admission/protected.svg'), '<svg><rect/></svg>\n');

    const nextCapture = captureSourceProvenance({ repoRoot: fixtureDir });
    expect(nextCapture.sourceDigest).toBe(initialCapture.sourceDigest);
    expect(nextCapture.fileCount).toBe(initialCapture.fileCount);
    expect(nextCapture.manifest.files.some(f => f.path.endsWith('.svg'))).toBe(false);
  });

  test('Fixture tree: ignores node_modules, vendor, generated, rawdata, evidence, and dotfiles', () => {
    const fixtureDir = path.join(tmpRoot, 'fixture-repo-ignored');
    fs.mkdirSync(fixtureDir, { mode: 0o700 });
    setupTinyFixtureRepo(fixtureDir);

    const initialCapture = captureSourceProvenance({ repoRoot: fixtureDir });

    // Create ignored directories with .js files inside lib
    for (const ign of ['node_modules', 'vendor', 'generated', 'rawdata', 'evidence', '.git']) {
      const ignDir = path.join(fixtureDir, 'lib', ign);
      fs.mkdirSync(ignDir, { recursive: true });
      fs.writeFileSync(path.join(ignDir, 'ignored.js'), 'console.log("ignored");\n');
    }
    fs.writeFileSync(path.join(fixtureDir, 'lib', '.DS_Store'), 'ignored\n');

    const nextCapture = captureSourceProvenance({ repoRoot: fixtureDir });
    expect(nextCapture.sourceDigest).toBe(initialCapture.sourceDigest);
    expect(nextCapture.fileCount).toBe(initialCapture.fileCount);
  });

  test('Security fail-closed: rejects symbolic links in provenance scope', () => {
    const fixtureDir = path.join(tmpRoot, 'fixture-repo-symlink');
    fs.mkdirSync(fixtureDir, { mode: 0o700 });
    setupTinyFixtureRepo(fixtureDir);

    // Create symlink
    fs.symlinkSync(
      path.join(fixtureDir, 'lib/core.js'),
      path.join(fixtureDir, 'lib/link-core.js')
    );

    expect(() => captureSourceProvenance({ repoRoot: fixtureDir }))
      .toThrow(/Symbolic link rejected/);
  });

  test('Security fail-closed: rejects mid-ancestor scope symlinks without reading outside file bytes', () => {
    const fixtureDir = path.join(tmpRoot, 'fixture-repo-midancestor');
    fs.mkdirSync(fixtureDir, { mode: 0o700 });
    setupTinyFixtureRepo(fixtureDir);

    // Remove tools directory and replace with a symlink to an outside directory containing sensitive bytes
    const outsideDir = path.join(tmpRoot, 'outside-sensitive-dir');
    const outsideNested = path.join(outsideDir, 'blue-whale/bw-c20-durable-admission');
    fs.mkdirSync(outsideNested, { recursive: true, mode: 0o700 });
    const outsideSecretFile = path.join(outsideNested, 'sensitive-outside.js');
    fs.writeFileSync(outsideSecretFile, 'SENTINEL_SECRET_OUTSIDE_BYTES_DO_NOT_READ\n', { mode: 0o600 });

    fs.rmSync(path.join(fixtureDir, 'tools'), { recursive: true, force: true });
    fs.symlinkSync(outsideDir, path.join(fixtureDir, 'tools'));

    const readSpy = jest.spyOn(fs, 'readFileSync');
    try {
      expect(() => captureSourceProvenance({ repoRoot: fixtureDir }))
        .toThrow(/Symbolic link rejected in path component: tools/);

      // Verify no outside file was read
      const calls = readSpy.mock.calls.map(c => String(c[0]));
      const outsideRead = calls.some(c => c.includes('outside-sensitive-dir') || c.includes('sensitive-outside.js'));
      expect(outsideRead).toBe(false);
    } finally {
      readSpy.mockRestore();
    }
  });

  test('Security fail-closed: rejects repository root containing symbolic link components', () => {
    const fixtureDir = path.join(tmpRoot, 'real-fixture-repo');
    fs.mkdirSync(fixtureDir, { mode: 0o700 });
    setupTinyFixtureRepo(fixtureDir);

    const symlinkRepoRoot = path.join(tmpRoot, 'symlink-repo-root');
    fs.symlinkSync(fixtureDir, symlinkRepoRoot);

    expect(() => captureSourceProvenance({ repoRoot: symlinkRepoRoot }))
      .toThrow(/Repository root contains symbolic link components/);
  });

  test('Security fail-closed: rejects path traversal and root escape', () => {
    const fixtureDir = path.join(tmpRoot, 'fixture-repo-escape');
    fs.mkdirSync(fixtureDir, { mode: 0o700 });
    setupTinyFixtureRepo(fixtureDir);

    expect(() => captureSourceProvenance({
      repoRoot: fixtureDir,
      scope: ['../outside.js']
    })).toThrow(/Parent directory traversal rejected|Root escape detected/);

    expect(() => captureSourceProvenance({
      repoRoot: fixtureDir,
      scope: ['/etc/passwd']
    })).toThrow(/Absolute path rejected/);
  });

  test('Security fail-closed: rejects missing required roots unless allowMissing is set', () => {
    const fixtureDir = path.join(tmpRoot, 'fixture-repo-missing');
    fs.mkdirSync(fixtureDir, { mode: 0o700 });
    // Empty directory, missing required roots
    expect(() => captureSourceProvenance({ repoRoot: fixtureDir }))
      .toThrow(/Missing required provenance root/);

    const allowed = captureSourceProvenance({ repoRoot: fixtureDir, allowMissing: true });
    expect(allowed.fileCount).toBe(0);
  });

  test('Security fail-closed: enforces maxFileSize, maxTotalBytes, and maxFiles budgets', () => {
    const fixtureDir = path.join(tmpRoot, 'fixture-repo-budget');
    fs.mkdirSync(fixtureDir, { mode: 0o700 });
    setupTinyFixtureRepo(fixtureDir);

    // Exceed maxFileSize
    expect(() => captureSourceProvenance({
      repoRoot: fixtureDir,
      maxFileSize: 5 // 5 bytes
    })).toThrow(/File size budget exceeded/);

    // Exceed maxTotalBytes
    expect(() => captureSourceProvenance({
      repoRoot: fixtureDir,
      maxTotalBytes: 20 // 20 bytes total
    })).toThrow(/Total content size budget exceeded/);

    // Exceed maxFiles
    expect(() => captureSourceProvenance({
      repoRoot: fixtureDir,
      maxFiles: 3 // only 3 files allowed
    })).toThrow(/File count budget exceeded/);
  });

  test('writeSourceManifest: writes mode 0600 file with wx flag and rejects overwrite', () => {
    const fixtureDir = path.join(tmpRoot, 'fixture-repo-manifest');
    fs.mkdirSync(fixtureDir, { mode: 0o700 });
    setupTinyFixtureRepo(fixtureDir);

    const capture = captureSourceProvenance({ repoRoot: fixtureDir });
    const manifestPath = path.join(tmpRoot, 'source-manifest.json');

    writeSourceManifest(manifestPath, capture.manifest);
    expect(fs.existsSync(manifestPath)).toBe(true);
    expect(fs.statSync(manifestPath).mode & 0o777).toBe(0o600);

    const readBack = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    expect(readBack.sourceDigest).toBe(capture.sourceDigest);
    expect(readBack.fileCount).toBe(capture.fileCount);

    // Re-writing fails because of wx flag
    expect(() => writeSourceManifest(manifestPath, capture.manifest))
      .toThrow();
  });

  test('computeHarnessDigest: default returns wide digest; optional harnessDir returns legacy digest', () => {
    const wide = computeHarnessDigest();
    expect(typeof wide).toBe('string');
    expect(/^[0-9a-f]{64}$/.test(wide)).toBe(true);

    const harnessDir = path.resolve(__dirname, '../tools/blue-whale/bw-c20-durable-admission');
    const legacy = computeLegacyHarnessDigest(harnessDir);
    const legacyViaParam = computeHarnessDigest(harnessDir);
    expect(legacyViaParam).toBe(legacy);

    // Wide digest encompasses all bounded roots, so it differs from top-level-only legacy digest
    expect(wide).not.toBe(legacy);
  });
});
