'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const { DEFAULT_OUTPUT } = require('../scripts/build-html');
const { driftScratchDir, checkHtmlDrift, main } = require('../scripts/check-html-drift');

const repoRoot = path.resolve(__dirname, '..');
const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'check-html-drift-fixture-'));

function writeFixturePartials(files) {
  const htmlDir = path.join(fixtureRoot, 'public/html');
  fs.mkdirSync(htmlDir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(htmlDir, name), content);
  }
}

function writeFixtureCommitted(content) {
  fs.mkdirSync(path.join(fixtureRoot, 'public'), { recursive: true });
  fs.writeFileSync(path.join(fixtureRoot, 'public/index.html'), content);
}

describe('check-html-drift', () => {
  beforeEach(() => {
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
    fs.mkdirSync(fixtureRoot, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  });

  it('passes against the real repository state without mutating public/index.html', () => {
    const before = fs.readFileSync(path.join(repoRoot, DEFAULT_OUTPUT));

    const result = checkHtmlDrift({ rootDir: repoRoot });

    const after = fs.readFileSync(path.join(repoRoot, DEFAULT_OUTPUT));
    expect(result.ok).toBe(true);
    expect(result.partials.length).toBeGreaterThan(0);
    expect(after).toEqual(before);
  });

  function trackedMkdtemp() {
    const created = [];
    return { created, mkdtempImpl: prefix => { const dir = fs.mkdtempSync(prefix); created.push(dir); return dir; } };
  }

  it('never leaves a scratch artifact behind after a passing run', () => {
    const { created, mkdtempImpl } = trackedMkdtemp();
    checkHtmlDrift({ rootDir: repoRoot, mkdtempImpl });

    expect(created).toHaveLength(1);
    expect(fs.existsSync(created[0])).toBe(false);
  });

  it('detects drift when the committed file no longer matches a fresh rebuild, without touching it', () => {
    writeFixturePartials({ '01-a.html': '<head></head>\n', '02-b.html': '<body></body>\n' });
    writeFixtureCommitted('<head></head><body>STALE</body>\n');

    const result = checkHtmlDrift({ rootDir: fixtureRoot });

    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/is stale/);
    expect(result.reason).toContain(DEFAULT_OUTPUT);
    expect(fs.readFileSync(path.join(fixtureRoot, 'public/index.html'), 'utf8')).toBe('<head></head><body>STALE</body>\n');
  });

  it('passes for a fixture whose committed file already matches a fresh rebuild', () => {
    writeFixturePartials({ '01-a.html': '<head></head>\n', '02-b.html': '<body></body>\n' });
    writeFixtureCommitted('<head></head>\n<body></body>\n');

    const result = checkHtmlDrift({ rootDir: fixtureRoot });

    expect(result.ok).toBe(true);
    expect(result.partials).toEqual(['01-a.html', '02-b.html']);
  });

  it('reports a clear, actionable error, and still cleans up, when the committed file does not exist yet', () => {
    writeFixturePartials({ '01-a.html': '<head></head>\n' });

    const result = checkHtmlDrift({ rootDir: fixtureRoot });

    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/does not exist/);
    expect(result.reason).toMatch(/build:frontend/);
    expect(fs.existsSync(driftScratchDir({ root: fixtureRoot }))).toBe(false);
  });

  it('propagates a partial-sequence validation error (non-contiguous prefixes) without ever writing the committed file', () => {
    writeFixturePartials({ '01-a.html': '<head></head>\n', '03-c.html': '<body></body>\n' });

    const result = checkHtmlDrift({ rootDir: fixtureRoot });

    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/non-contiguous partial prefixes/);
    expect(fs.existsSync(path.join(fixtureRoot, 'public/index.html'))).toBe(false);
  });

  it('propagates a missing-numeric-prefix validation error', () => {
    writeFixturePartials({ '01-a.html': '<head></head>\n', 'unprefixed.html': '<body></body>\n' });

    const result = checkHtmlDrift({ rootDir: fixtureRoot });

    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/numeric prefix/);
  });

  it('cleans up its scratch directory even when the check fails', () => {
    writeFixturePartials({ '01-a.html': '<head></head>\n', '03-c.html': '<body></body>\n' });

    const { created, mkdtempImpl } = trackedMkdtemp();
    checkHtmlDrift({ rootDir: fixtureRoot, mkdtempImpl });

    expect(created).toHaveLength(1);
    expect(fs.existsSync(created[0])).toBe(false);
  });

  it('two concurrent child process invocations use disjoint scratch and one cleanup cannot remove the other', async () => {
    const { spawn } = require('child_process');
    const syncDir = path.join(repoRoot, 'tests/.tmp', `drift-concurrent-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    fs.mkdirSync(syncDir, { recursive: true });

    try {
      // Child A script: creates scratch, writes canary, waits for Child B to finish and clean up,
      // verifies its own scratch is intact, then completes its check and cleanup.
      const childAScript = `
        const fs = require('fs');
        const path = require('path');
        const { checkHtmlDrift } = require('./scripts/check-html-drift');

        let childAScratch = null;
        const originalMkdtemp = fs.mkdtempSync;
        const customMkdtemp = (prefix) => {
          childAScratch = originalMkdtemp(prefix);
          fs.writeFileSync('${syncDir}/child-a-scratch.txt', childAScratch);
          fs.writeFileSync(path.join(childAScratch, 'canary.txt'), 'canary-a');
          return childAScratch;
        };

        const originalReadFileSync = fs.readFileSync;
        const customReadFileSync = (filePath, opts) => {
          if (filePath.includes('child-html-drift') || filePath.endsWith('index.html')) {
            // Signal A is waiting
            fs.writeFileSync('${syncDir}/child-a-waiting.txt', 'waiting');
            // Wait for Child B to complete cleanup
            while (!fs.existsSync('${syncDir}/child-b-done.txt')) {
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
            }
            // Read Child B's scratch
            const childBScratch = fs.readFileSync('${syncDir}/child-b-scratch.txt', 'utf8');
            // Verify disjoint scratch
            if (childAScratch === childBScratch) {
              process.exit(2);
            }
            // Verify Child B scratch was removed by Child B's cleanup
            if (fs.existsSync(childBScratch)) {
              process.exit(3);
            }
            // Verify Child A scratch and canary STILL EXIST (not removed by Child B cleanup)
            if (!fs.existsSync(childAScratch) || !fs.existsSync(path.join(childAScratch, 'canary.txt'))) {
              process.exit(4);
            }
          }
          return originalReadFileSync(filePath, opts);
        };

        const result = checkHtmlDrift({
          rootDir: '${repoRoot}',
          mkdtempImpl: customMkdtemp,
          readFileSyncImpl: customReadFileSync
        });

        if (!result.ok) process.exit(5);
        process.exit(0);
      `;

      // Child B script: waits for Child A to reach scratch creation, runs full check and cleanup,
      // writes child-b-done.txt and exits.
      const childBScript = `
        const fs = require('fs');
        const { checkHtmlDrift } = require('./scripts/check-html-drift');

        // Wait for Child A to be waiting
        while (!fs.existsSync('${syncDir}/child-a-waiting.txt')) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
        }

        let childBScratch = null;
        const originalMkdtemp = fs.mkdtempSync;
        const customMkdtemp = (prefix) => {
          childBScratch = originalMkdtemp(prefix);
          fs.writeFileSync('${syncDir}/child-b-scratch.txt', childBScratch);
          return childBScratch;
        };

        const result = checkHtmlDrift({
          rootDir: '${repoRoot}',
          mkdtempImpl: customMkdtemp
        });

        if (!result.ok) process.exit(6);
        fs.writeFileSync('${syncDir}/child-b-done.txt', 'done');
        process.exit(0);
      `;

      // Spawn both concurrently
      const childA = spawn(process.execPath, ['-e', childAScript], { cwd: repoRoot, stdio: 'inherit' });
      const childB = spawn(process.execPath, ['-e', childBScript], { cwd: repoRoot, stdio: 'inherit' });

      const [codeA, codeB] = await Promise.all([
        new Promise(resolve => childA.on('close', resolve)),
        new Promise(resolve => childB.on('close', resolve))
      ]);

      expect(codeA).toBe(0);
      expect(codeB).toBe(0);

      const scratchA = fs.readFileSync(path.join(syncDir, 'child-a-scratch.txt'), 'utf8');
      const scratchB = fs.readFileSync(path.join(syncDir, 'child-b-scratch.txt'), 'utf8');
      expect(scratchA).not.toBe(scratchB);
      expect(fs.existsSync(scratchA)).toBe(false);
      expect(fs.existsSync(scratchB)).toBe(false);
    } finally {
      fs.rmSync(syncDir, { recursive: true, force: true });
    }
  });

  describe('main', () => {
    it('exits 0 and logs a pass message when there is no drift', () => {
      const logger = { log: jest.fn(), error: jest.fn() };
      const exit = jest.fn();

      main({ rootDir: repoRoot, logger, exit });

      expect(exit).toHaveBeenCalledWith(0);
      expect(logger.error).not.toHaveBeenCalled();
      expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('byte-identical'));
    });

    it('exits 1 and logs an actionable error when drift is detected', () => {
      writeFixturePartials({ '01-a.html': '<head></head>\n' });
      writeFixtureCommitted('STALE');
      const logger = { log: jest.fn(), error: jest.fn() };
      const exit = jest.fn();

      main({ rootDir: fixtureRoot, logger, exit });

      expect(exit).toHaveBeenCalledWith(1);
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('is stale'));
    });
  });
});
