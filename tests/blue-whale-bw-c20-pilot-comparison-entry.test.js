'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const RUN_CLI_PATH = path.resolve(__dirname, '../tools/blue-whale/bw-c20-durable-admission/run.js');
const {
  normalizeDbCursor,
  bridgeSeedToControl,
  bridgeCutDeltaToControl
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-comparison-bridge');
const {
  runPilotComponentComparison
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-comparison-runner');
const { createCoupledCostFixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-cost-fixtures');
const { mintPilotDbContext, mintPilotFileContext } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-context');
const { captureTrustedSeed } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-seed');
const { sha256Hex, ZERO_DIGEST } = require('../tools/blue-whale/bw-c20-durable-admission/contracts');

// Build genuine C1/C2/C3 verified component cuts (real staged deltas) with their
// bridge-bound control views and frozen source oracles, for the control-view TOCTOU
// regressions. Generated fixtures only.
async function buildGenuineControlCuts(tmpRoot, label) {
  const { runComponentCutsLifecycle } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-comparison-runner');
  const { mintPilotDbContext, mintPilotFileContext } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-context');
  const { captureTrustedSeed } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-seed');
  const { bridgeSeedToControl } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-comparison-bridge');
  const workScratch = path.join(tmpRoot, `${label}-work`);
  fs.mkdirSync(workScratch, { mode: 0o700 });
  const fixture = createCoupledCostFixture({ scratchRoot: path.join(tmpRoot, `${label}-fixture`), scale: 8, terrariumId: 'forest-1' });
  const epoch = fixture.db.prepare("SELECT value FROM _bw_meta WHERE key='epoch'").get()?.value;
  const dbContext = mintPilotDbContext({ ledger: fixture.ledger, dbPath: fixture.dbPath, epoch, registry: fixture.cohort.registry });
  const fileContext = mintPilotFileContext({
    cohort: fixture.cohort, roots: fixture.roots, registry: fixture.cohort.registry,
    journalRoot: fixture.journalRoot, incarnations: fixture.cohort.cursor().rootIncarnations
  });
  const { seedRef, seedData } = captureTrustedSeed({
    db: fixture.db, dbContext, fileContext,
    source: { dbLedger: fixture.ledger, fileCohort: fixture.cohort },
    stagingRoot: path.join(workScratch, 'seed')
  });
  const { seedTables, seedFiles } = bridgeSeedToControl({ seedData, seedRef });
  const cuts = await runComponentCutsLifecycle({
    fixture, dbContext, fileContext, seedRef,
    componentStaging: path.join(workScratch, 'staging'),
    controlRoot: path.join(workScratch, 'control'),
    seedTables, seedFiles, terrariumId: 'forest-1'
  });
  const { inspectComponentCapabilities } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-control-runner');
  const pair = inspectComponentCapabilities({ cut1: cuts.c1View, cut2: cuts.c2View, simulated: true });
  if (!pair.componentCapsGenuine || !pair.sourceBoundVerified) {
    throw new Error('buildGenuineControlCuts did not produce a genuine source-bound C1/C2 pair');
  }
  return { fixture, cuts, workScratch };
}

// Run a control comparison with an injected diagnostic (simulated) transport that
// pauses after the `pauseIndex`-th cut transport, letting the test swap a live view
// field while the run is awaiting; the run must then refuse before effects.
async function runComparisonWithPauseAt({ cuts, workScratch, label, pauseIndex, swap, denyPaths }) {
  const { createTransportManager } = require('../tools/blue-whale/bw-c20-durable-admission/transport');
  const { runPilotControlComparison } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-control-runner');
  const real = await createTransportManager({
    toolsDir: null, scratchDir: path.join(workScratch, `${label}-transport`),
    engines: ['restic', 'borg'], traceMode: 'classic', simulated: true
  });
  let release;
  const gate = new Promise(r => { release = r; });
  let reached;
  const reachedP = new Promise(r => { reached = r; });
  let n = 0;
  const transport = {
    engineContexts: real.engineContexts,
    async transportAndVerifyCut(args) {
      const res = await real.transportAndVerifyCut(args);
      n += 1;
      if (n === pauseIndex) { reached(); await gate; }
      return res;
    }
  };
  const runP = runPilotControlComparison({ cuts, outputRoot: path.join(workScratch, label), denyPaths, simulated: true, transport })
    .then(v => ({ ok: true, v }), e => ({ ok: false, e }));
  const settled = await Promise.race([runP, reachedP.then(() => null)]);
  if (settled !== null) return { ...settled, paused: false };
  swap();
  release();
  const outcome = await runP;
  return { ...outcome, paused: true };
}

function ensurePrivateTmpDir() {
  const tmp = os.tmpdir();
  if (!fs.existsSync(tmp)) {
    fs.mkdirSync(tmp, { recursive: true, mode: 0o700 });
  }
}

function isAllowedParent(dirPath, cwd) {
  try {
    if (!fs.existsSync(dirPath)) return false;
    const resolved = path.resolve(dirPath);
    if (resolved === cwd || resolved.startsWith(cwd + path.sep)) return false;
    let curr = resolved;
    while (curr !== path.dirname(curr)) {
      if (fs.existsSync(curr)) {
        const st = fs.lstatSync(curr);
        if (st.isSymbolicLink()) return false;
        if (process.getuid && st.uid !== 0 && st.uid !== process.getuid()) return false;
      }
      curr = path.dirname(curr);
    }
    return true;
  } catch {
    return false;
  }
}

// A fallback parent must be canonical (no symlinked ancestors), owned by the
// current user, outside the checkout, and free of group/world-writable
// ancestors (except a sticky bit) and injected node_modules, so a full-CI
// TMPDIR inside the checkout never degrades to an exhausted or shared root.
function isSafeExternalAncestry(candidate) {
  try {
    let current = candidate;
    while (true) {
      const stat = fs.lstatSync(current);
      if (!stat.isDirectory() || fs.realpathSync(current) !== current ||
          ((stat.mode & 0o022) && !(stat.mode & 0o1000))) return false;
      try { fs.lstatSync(path.join(current, 'node_modules')); return false; }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      const next = path.dirname(current);
      if (next === current) return true;
      current = next;
    }
  } catch (_) {
    return false;
  }
}

function resolveExternalScratchParent(osTmpdir = os.tmpdir()) {
  const cwd = path.resolve(process.cwd());
  // Prefer the caller's TMPDIR only when it is a safe external parent. The
  // disk-backed /var/tmp is the fallback for full CI, where TMPDIR lives inside
  // the checkout; /tmp is a last resort.
  const candidates = [path.resolve(osTmpdir), '/var/tmp', '/tmp'];
  for (const candidate of candidates) {
    if (isAllowedParent(candidate, cwd) && isSafeExternalAncestry(candidate)) {
      return candidate;
    }
  }
  throw new Error('Unable to find an allowed external scratch parent outside checkout');
}

function createExternalCliScratch(prefix, osTmpdir) {
  const parent = resolveExternalScratchParent(osTmpdir);
  const dir = fs.mkdtempSync(path.join(parent, prefix));
  fs.chmodSync(dir, 0o700);
  return dir;
}

describe('BW-C20 Pilot Comparison Entry: CLI, dry-run, and bridge artifacts', () => {
  let tmpRoot;
  let extScratchDir;

  beforeEach(() => {
    ensurePrivateTmpDir();
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-comp-entry-'));
    fs.chmodSync(tmpRoot, 0o700);
  });

  afterEach(() => {
    if (extScratchDir && fs.existsSync(extScratchDir)) {
      fs.rmSync(extScratchDir, { recursive: true, force: true });
      extScratchDir = null;
    }
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
      tmpRoot = null;
    }
  });

  test('CLI: --component-comparison default dry-run emits honest plan without creating directories', () => {
    const res = spawnSync(process.execPath, [RUN_CLI_PATH, '--component-comparison'], { encoding: 'utf8', cwd: tmpRoot });
    expect(res.status).toBe(0);
    const parsed = JSON.parse(res.stdout);
    expect(parsed.mode).toBe('dry-run');
    expect(parsed.status).toBe('PLAN_VERIFIED');
    expect(parsed.componentComparison).toBe(true);
    expect(parsed.strategy).toBe('B');
    expect(parsed.scope).toBe('BW-C20-SNAPSHOT-FIRST-B-COMPARISON');
    expect(parsed.plan.cuts).toBe(2);
    expect(parsed.plan.idleCut).toBe(true);
    expect(parsed.plan.scales).toEqual([128]);
    expect(parsed.plan.engines).toEqual(['restic']);
    expect(parsed.nativeBlocked).toBe(true);
    expect(parsed.fullPointAdmission).toBe(false);
    expect(parsed.metrics.defaultRuntimeIo).toBe('NOT_MEASURED');
    expect(parsed.metrics.physicalSourceIo).toBe('EXCLUDED');
    expect(parsed.metrics.namespaceChildCPURSS).toBe('NOT_MEASURED');
    expect(parsed.metrics.wholeWorkflow).toBe('INCOMPLETE');
    // No side effects on the filesystem for dry-run
    expect(fs.readdirSync(tmpRoot)).toEqual([]);
  });

  test('CLI: rejects conflicting --qualification and --simulated with --component-comparison', () => {
    const q = spawnSync(process.execPath, [RUN_CLI_PATH, '--component-comparison', '--qualification'], { encoding: 'utf8' });
    expect(q.status).toBe(1);
    expect(q.stderr).toContain('Cannot combine --component-comparison');

    const s = spawnSync(process.execPath, [RUN_CLI_PATH, '--component-comparison', '--simulated'], { encoding: 'utf8' });
    expect(s.status).toBe(1);
    expect(s.stderr).toContain('Cannot combine --component-comparison');
  });

  test('CLI: rejects invalid cuts or unsupported engine for --component-comparison', () => {
    const c = spawnSync(process.execPath, [RUN_CLI_PATH, '--component-comparison', '--cuts', '1'], { encoding: 'utf8' });
    expect(c.status).toBe(1);
    expect(c.stderr).toContain('--cuts must be 2');

    const e = spawnSync(process.execPath, [RUN_CLI_PATH, '--component-comparison', '--engines', 'invalid-engine'], { encoding: 'utf8' });
    expect(e.status).toBe(1);
    expect(e.stderr).toContain('Unsupported engine rejected');
  });

  test('CLI: --execute requires fresh scratch root and verified tools dir (no simulation fallback)', () => {
    const noScratch = spawnSync(process.execPath, [RUN_CLI_PATH, '--component-comparison', '--execute'], { encoding: 'utf8' });
    expect(noScratch.status).toBe(1);
    expect(noScratch.stderr).toContain('--scratch-root <fresh-owned-private-root> is required');

    extScratchDir = createExternalCliScratch('bw-c20-comp-entry-ext-');
    const scratch = path.join(extScratchDir, 'exec-scratch');
    const noTools = spawnSync(process.execPath, [RUN_CLI_PATH, '--component-comparison', '--execute', '--scratch-root', scratch], { encoding: 'utf8' });
    expect(noTools.status).toBe(1);
    expect(noTools.stderr).toContain('--tools-dir <path> is required for component comparison');

    const missingTools = spawnSync(process.execPath, [
      RUN_CLI_PATH, '--component-comparison', '--execute', '--scratch-root', scratch, '--tools-dir', path.join(extScratchDir, 'nope')
    ], { encoding: 'utf8' });
    expect(missingTools.status).toBe(1);
    expect(missingTools.stderr).toContain('does not exist');
  });

  test('CLI: rejects explicit scratch-root inside current working directory and performs no source writes', () => {
    const insideScratch = path.join(process.cwd(), '.scratch-inside-cwd-entry-rejection');
    const res = spawnSync(process.execPath, [
      RUN_CLI_PATH,
      '--component-comparison',
      '--execute',
      '--scratch-root', insideScratch
    ], { encoding: 'utf8' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('--scratch-root must be outside current working directory');
    expect(fs.existsSync(insideScratch)).toBe(false);

    const cwdRes = spawnSync(process.execPath, [
      RUN_CLI_PATH,
      '--component-comparison',
      '--execute',
      '--scratch-root', process.cwd()
    ], { encoding: 'utf8' });
    expect(cwdRes.status).toBe(1);
    expect(cwdRes.stderr).toContain('--scratch-root must be outside current working directory');
  });

  test('Scratch allocation stays outside the checkout and avoids /tmp under the full-CI gate shape', () => {
    const cwd = path.resolve(process.cwd());
    const gateTmp = path.join(cwd, '.local-ci-tmp', 'tmp', 'node');

    const parent = resolveExternalScratchParent(gateTmp);
    expect(parent).not.toBe(cwd);
    expect(parent.startsWith(cwd + path.sep)).toBe(false);
    expect(parent === '/tmp' || parent.startsWith('/tmp' + path.sep)).toBe(false);
    expect(parent === '/var/tmp' || parent.startsWith('/var/tmp' + path.sep)).toBe(true);

    extScratchDir = createExternalCliScratch('bw-c20-comp-entry-gate-shape-', gateTmp);
    expect(extScratchDir.startsWith(cwd + path.sep)).toBe(false);
    expect(extScratchDir === '/tmp' || extScratchDir.startsWith('/tmp' + path.sep)).toBe(false);
    expect(fs.statSync(extScratchDir).mode & 0o777).toBe(0o700);
  });

  test('Bridge: normalizeDbCursor strips alias epoch/seq fields to the exact control shape', () => {
    const normalized = normalizeDbCursor({
      sequence: '7', seq: '7', digest: 'a'.repeat(64), incarnation: 'inc-1', epoch: 'inc-1',
      schemaDigest: 's'.repeat(64), schema_digest: 's'.repeat(64), specDigest: 'p'.repeat(64), spec_digest: 'p'.repeat(64)
    });
    expect(Object.keys(normalized).sort()).toEqual(['digest', 'incarnation', 'schemaDigest', 'sequence', 'specDigest']);
    expect(normalized.sequence).toBe('7');
    expect(normalized.incarnation).toBe('inc-1');
  });

  test('Bridge: real trusted seed maps to 41 typed table objects and exact retained file projections', () => {
    const fixture = createCoupledCostFixture({ scratchRoot: path.join(tmpRoot, 'fx'), scale: 8, terrariumId: 'forest-1' });
    try {
      const epoch = fixture.db.prepare("SELECT value FROM _bw_meta WHERE key='epoch'").get()?.value;
      const dbContext = mintPilotDbContext({ ledger: fixture.ledger, dbPath: fixture.dbPath, epoch, registry: fixture.cohort.registry });
      const fileContext = mintPilotFileContext({
        cohort: fixture.cohort,
        roots: fixture.roots,
        registry: fixture.cohort.registry,
        journalRoot: fixture.journalRoot,
        incarnations: fixture.cohort.cursor().rootIncarnations
      });
      const { seedData, seedRef } = captureTrustedSeed({
        db: fixture.db,
        dbContext,
        fileContext,
        source: { dbLedger: fixture.ledger, fileCohort: fixture.cohort },
        stagingRoot: path.join(tmpRoot, 'seed')
      });

      const { seedTables, seedFiles, seedAuthorityCursor } = bridgeSeedToControl({ seedData, seedRef });
      expect(seedTables.length).toBe(41);
      for (const t of seedTables) {
        expect(Buffer.isBuffer(t.bytes)).toBe(true);
        expect(t.size).toBe(t.bytes.length);
        expect(t.sha256).toBe(sha256Hex(t.bytes));
      }
      // Observations projection preserves exact previous EOF identity semantics
      const obs = seedFiles.find(f => f.category === 'observations');
      expect(obs).toBeDefined();
      expect(obs.supersedesEof).toBeNull();
      expect(Number(obs.rawSize)).toBeGreaterThan(0);
      expect(seedAuthorityCursor.sequence).toBe('0');
      expect(seedAuthorityCursor.digest).toBe(ZERO_DIGEST);
    } finally {
      fixture.close();
    }
  });

  test('Bridge: forged (unverified) cut capability cannot yield component qualification', () => {
    const { isVerifiedCut } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-verify');
    const { bridgeVerifiedCutToComponentBinding } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-comparison-bridge');

    const forgedCut = Object.freeze({ sha256: 'f'.repeat(64), authority: { through: {} }, files: { through: {} } });
    const clonedCut = JSON.parse(JSON.stringify(forgedCut));

    expect(isVerifiedCut(forgedCut)).toBe(false);
    expect(isVerifiedCut(clonedCut)).toBe(false);
    expect(isVerifiedCut(null)).toBe(false);
    expect(() => bridgeVerifiedCutToComponentBinding(forgedCut, 'fix', 'e'.repeat(64))).toThrow(/verified cut capability/);
  });

  test('Runner: rejects reduced engine scope and non-exact cut count', async () => {
    await expect(runPilotComponentComparison({
      scratchRoot: path.join(tmpRoot, 'r1'),
      toolsDir: '/tmp/nonexistent-tools',
      scales: [8],
      engines: ['restic']
    })).rejects.toThrow(/both engines/);

    await expect(runPilotComponentComparison({
      scratchRoot: path.join(tmpRoot, 'r2'),
      toolsDir: '/tmp/nonexistent-tools',
      scales: [8],
      cuts: 3,
      engines: ['restic', 'borg']
    })).rejects.toThrow(/exactly 2 cuts/);
  });

  test('Runner: dirty scope derives from the bounded provenance scope so package-manifest-only dirt is detected', () => {
    const { captureSourceClosure } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-comparison-runner');
    const { DEFAULT_BOUNDED_ROOTS } = require('../tools/blue-whale/bw-c20-durable-admission/qualification-source-provenance');

    // Fake git output only; the real repository is never touched. The dirty path
    // list must be the SAME bounded scope the code-tree digest hashes, so a
    // package.json/package-lock.json change cannot be excluded from the dirty flag.
    const calls = [];
    const gitRunner = (args, opts) => {
      calls.push({ args, opts });
      if (args[0] === 'rev-parse') return `${'a'.repeat(40)}\n`;
      return ' M package.json\n';
    };
    const provenanceFn = () => ({
      sourceDigest: 'd'.repeat(64),
      fileCount: DEFAULT_BOUNDED_ROOTS.length,
      algorithm: 'sha256-root-relative-v2+scope',
      scope: DEFAULT_BOUNDED_ROOTS,
      manifest: { format: 'bw-c20-source-manifest', version: 1 }
    });

    const closure = captureSourceClosure({ captureProvenance: provenanceFn, gitRunner });
    expect(closure.dirty).toBe(true);
    expect(closure.injected).toBe(false);
    expect(closure.headCommit).toBe('a'.repeat(40));

    const statusCall = calls.find(c => c.args[0] === 'status');
    expect(statusCall).toBeDefined();
    expect(statusCall.args).toContain('--');
    expect(statusCall.args).toContain('package.json');
    expect(statusCall.args).toContain('package-lock.json');
    expect(statusCall.opts.cwd).toBe(path.resolve(__dirname, '..'));

    // Injected head keeps the closure injected and never shells out to git.
    const injectedCalls = [];
    const injectedClosure = captureSourceClosure({
      captureProvenance: provenanceFn,
      mockHead: 'frozen-head',
      gitRunner: (args) => { injectedCalls.push(args); return ''; }
    });
    expect(injectedClosure.injected).toBe(true);
    expect(injectedClosure.headCommit).toBe('frozen-head');
    expect(injectedClosure.dirty).toBe(false);
    expect(injectedCalls).toEqual([]);
  });

  test('Control TOCTOU: C2 oracle swapped across the C1 await is refused before C2 effects', async () => {
    const { freezePilotControlSourceOracle } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-control-oracle');
    const { fixture, cuts, workScratch } = await buildGenuineControlCuts(tmpRoot, 'toctou-c2');
    try {
      const denyPaths = [fixture.dbPath, fixture.roots.N, fixture.roots.T, fixture.roots.R, fixture.journalRoot];
      // A genuine oracle from another source (same DB meta/seal, different journal).
      const otherOracle = freezePilotControlSourceOracle({
        db: fixture.db, dbPath: fixture.dbPath, roots: fixture.roots,
        registry: fixture.cohort.registry, journalRoot: path.join(tmpRoot, 'alt-journal'), seal: cuts.c2View.seal
      });
      const outcome = await runComparisonWithPauseAt({
        cuts: [cuts.c1View, cuts.c2View], workScratch, label: 'swap-c2', pauseIndex: 1, denyPaths,
        swap: () => { cuts.c2View.oracleSnapshot = otherOracle; }
      });
      expect(outcome.paused).toBe(true);
      expect(outcome.ok).toBe(false);
      expect(String(outcome.e.message)).toMatch(/ORACLE_BINDING_REPLACED/);
    } finally {
      fixture.close();
    }
  }, 60000);

  test('Control TOCTOU: C2 seal mutated across the C1 await is refused before C2 effects', async () => {
    const { fixture, cuts, workScratch } = await buildGenuineControlCuts(tmpRoot, 'toctou-seal');
    try {
      const denyPaths = [fixture.dbPath, fixture.roots.N, fixture.roots.T, fixture.roots.R, fixture.journalRoot];
      const outcome = await runComparisonWithPauseAt({
        cuts: [cuts.c1View, cuts.c2View], workScratch, label: 'swap-seal', pauseIndex: 1, denyPaths,
        swap: () => { cuts.c2View.seal = { ...cuts.c2View.seal, cutoff_utc: '2099-01-01T00:00:00.000Z' }; }
      });
      expect(outcome.paused).toBe(true);
      expect(outcome.ok).toBe(false);
      expect(String(outcome.e.message)).toMatch(/CONTROL_VIEW_ORIGIN_TAMPERED/);
    } finally {
      fixture.close();
    }
  }, 60000);

  test('Control TOCTOU: C1 oracle swapped across the C2 await is refused before the C1-again repeat', async () => {
    const { fixture, cuts, workScratch } = await buildGenuineControlCuts(tmpRoot, 'toctou-c1');
    try {
      const denyPaths = [fixture.dbPath, fixture.roots.N, fixture.roots.T, fixture.roots.R, fixture.journalRoot];
      const outcome = await runComparisonWithPauseAt({
        cuts: [cuts.c1View, cuts.c2View], workScratch, label: 'swap-c1', pauseIndex: 2, denyPaths,
        swap: () => { cuts.c1View.oracleSnapshot = { snapshotId: 'swapped-c1' }; }
      });
      expect(outcome.paused).toBe(true);
      expect(outcome.ok).toBe(false);
      expect(String(outcome.e.message)).toMatch(/ORACLE_BINDING_REPLACED/);
    } finally {
      fixture.close();
    }
  }, 60000);
});
