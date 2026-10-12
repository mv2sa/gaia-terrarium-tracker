'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  createBareCostFixture,
  createCoupledCostFixture,
  computePublicSeedDigest,
  canonicalJsonClassA,
  assertMatchedSeeds,
  assertFreshPrivateRoot
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-cost-fixtures');
const { runPilotCostWorker } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-cost-worker');
const { spawnChildWorker } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-costs');
const {
  buildWarmConfig,
  assertWarmStreamsMatch,
  witnessPhase,
  extractWarmEvidence
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-cost-warm');

jest.setTimeout(180000);

const TERRARIUM = 'forest-1';
const SCALE = 8;

function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(dir, 0o700);
  return dir;
}

function fixtureFactory(variant) {
  return variant === 'bare' ? createBareCostFixture : createCoupledCostFixture;
}

function seedFixture(variant, root, terrariumId = TERRARIUM) {
  const fixture = fixtureFactory(variant)({ scratchRoot: root, scale: SCALE, terrariumId });
  const digest = fixture.publicSeedDigest;
  fixture.close();
  return digest;
}

async function spawnStream({ variant, fixtureRoot, condition, cellRoot, terrariumId = TERRARIUM }) {
  if (condition === 'fresh') {
    const warmupOut = path.join(cellRoot, 'fresh-warmup');
    const deltaOut = path.join(cellRoot, 'fresh-delta');
    const idleOut = path.join(cellRoot, 'fresh-idle');
    const warmup = await spawnChildWorker({
      config: buildWarmConfig({ variant, scale: SCALE, condition, window: 'warmup', warmup: false, outDir: warmupOut, fixtureRoot, terrariumId }),
      outputRoot: warmupOut
    });
    const delta = await spawnChildWorker({
      config: buildWarmConfig({ variant, scale: SCALE, condition, window: 'delta', warmup: false, outDir: deltaOut, fixtureRoot, terrariumId }),
      outputRoot: deltaOut
    });
    const idle = await spawnChildWorker({
      config: buildWarmConfig({ variant, scale: SCALE, condition, window: 'idle', warmup: false, outDir: idleOut, fixtureRoot, terrariumId }),
      outputRoot: idleOut
    });
    return { warmup, delta, idle };
  }

  const reusedOut = path.join(cellRoot, 'reused');
  const reused = await spawnChildWorker({
    config: buildWarmConfig({ variant, scale: SCALE, condition, window: 'both', warmup: true, outDir: reusedOut, fixtureRoot, terrariumId }),
    outputRoot: reusedOut
  });
  return { warmup: reused, delta: reused, idle: reused };
}

describe('BW-C20 pilot warm-up comparative measurement and source integrity', () => {
  let root;
  beforeEach(() => { root = tempDir('bw-c20-pilot-warm-'); });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  describe('1. Fixture integrity: 41 typed tables plus generated N/R file inventory', () => {
    test('bare and coupled seeds match and include active+archived profile, baseline, config and registry', () => {
      const bare = createBareCostFixture({ scratchRoot: path.join(root, 'seed-bare'), scale: SCALE, terrariumId: TERRARIUM });
      const coupled = createCoupledCostFixture({ scratchRoot: path.join(root, 'seed-coupled'), scale: SCALE, terrariumId: TERRARIUM });
      try {
        expect(() => assertMatchedSeeds(bare, coupled)).not.toThrow();
        expect(bare.publicSeedDigest).toBe(coupled.publicSeedDigest);

        const expectedFiles = [
          path.join(bare.roots.N, 'terrariums.json'),
          path.join(bare.roots.N, TERRARIUM, 'enclosure_baseline.json'),
          path.join(bare.roots.N, TERRARIUM, 'enclosure_baseline.txt'),
          path.join(bare.roots.N, TERRARIUM, 'terrarium.json'),
          path.join(bare.roots.N, TERRARIUM, 'observations', '2026-10-01-observations.jsonl'),
          path.join(bare.roots.R, TERRARIUM, `resident-${TERRARIUM}-active.json`),
          path.join(bare.roots.R, TERRARIUM, `resident-${TERRARIUM}-archived.json`)
        ];
        for (const file of expectedFiles) expect(fs.existsSync(file)).toBe(true);
      } finally {
        bare.close();
        coupled.close();
      }
    });

    test('active profile tamper changes the digest and restoring it restores the digest', () => {
      const fixture = createBareCostFixture({ scratchRoot: path.join(root, 'tamper'), scale: SCALE, terrariumId: TERRARIUM });
      try {
        const baselineDigest = fixture.publicSeedDigest;
        const activeProfile = path.join(fixture.roots.R, TERRARIUM, `resident-${TERRARIUM}-active.json`);
        const original = fs.readFileSync(activeProfile, 'utf8');

        fs.writeFileSync(activeProfile, original.replace('Initial active story', 'Tampered active story'));
        expect(computePublicSeedDigest(fixture)).not.toBe(baselineDigest);

        fs.writeFileSync(activeProfile, original);
        expect(computePublicSeedDigest(fixture)).toBe(baselineDigest);
      } finally {
        fixture.close();
      }
    });

    test('semantic canonical JSON is equivalent; unexpected durable T content refuses; int64 preserved', () => {
      const fixture = createBareCostFixture({ scratchRoot: path.join(root, 'semantic'), scale: SCALE, terrariumId: TERRARIUM });
      try {
        const baselineDigest = fixture.publicSeedDigest;
        const registryFile = path.join(fixture.roots.N, 'terrariums.json');
        const registry = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
        fs.writeFileSync(registryFile, JSON.stringify(registry)); // compact, semantically identical
        expect(computePublicSeedDigest(fixture)).toBe(baselineDigest);
        fs.writeFileSync(registryFile, JSON.stringify(registry, null, 2) + '\n');

        // Canonical encoder must preserve exact int64 digits rather than rounding via Number.
        expect(canonicalJsonClassA({ n: 9007199254740993n })).toBe('{"n":"9007199254740993"}');
      } finally {
        fixture.close();
      }
    });

    test('T root admits only a strictly private incarnation marker; every other durable object refuses', () => {
      const fixture = createBareCostFixture({ scratchRoot: path.join(root, 't-root'), scale: SCALE, terrariumId: TERRARIUM });
      try {
        const baseline = fixture.publicSeedDigest;
        const hiddenFile = path.join(fixture.roots.T, '.hidden-media');
        fs.writeFileSync(hiddenFile, 'x', { mode: 0o600 });
        expect(() => computePublicSeedDigest(fixture)).toThrow(/UNSUPPORTED_T_CONTENT/);
        fs.rmSync(hiddenFile);

        const dsStore = path.join(fixture.roots.T, '.DS_Store');
        fs.writeFileSync(dsStore, 'x', { mode: 0o600 });
        expect(() => computePublicSeedDigest(fixture)).toThrow(/UNSUPPORTED_T_CONTENT/);
        fs.rmSync(dsStore);

        const unexpectedDir = path.join(fixture.roots.T, 'unexpected-dir');
        fs.mkdirSync(unexpectedDir, { mode: 0o700 });
        fs.writeFileSync(path.join(unexpectedDir, 'nested.bin'), 'x', { mode: 0o600 });
        expect(() => computePublicSeedDigest(fixture)).toThrow(/UNSUPPORTED_T_CONTENT/);
        fs.rmSync(unexpectedDir, { recursive: true });

        const marker = path.join(fixture.roots.T, '.bw-research-incarnation');
        fs.writeFileSync(marker, 'inc-t-pilot-1', { mode: 0o600 });
        expect(computePublicSeedDigest(fixture)).toBe(baseline);

        // A marker with unsafe mode/ownership is not a private marker: refuse, do not repair.
        fs.chmodSync(marker, 0o644);
        expect(() => computePublicSeedDigest(fixture)).toThrow(/private, owned and regular/);
        fs.chmodSync(marker, 0o600);
        fs.rmSync(marker);
      } finally {
        fixture.close();
      }
    });
  });

  describe('1b. Shared workload preparation and native execution', () => {
    test('bare and coupled prepare the same public intent and native profile lookup for step1 and step2', async () => {
      const bare = createBareCostFixture({ scratchRoot: path.join(root, 'prep-bare'), scale: SCALE, terrariumId: TERRARIUM });
      const coupled = createCoupledCostFixture({ scratchRoot: path.join(root, 'prep-coupled'), scale: SCALE, terrariumId: TERRARIUM });
      try {
        expect(bare.publicSeedDigest).toBe(coupled.publicSeedDigest);
        for (const step of [1, 2]) {
          const barePrepared = await bare.prepareWorkload(step);
          const coupledPrepared = await coupled.prepareWorkload(step);
          // Immutable public-request descriptor with identical intent on both variants.
          expect(Object.isFrozen(barePrepared)).toBe(true);
          expect(Object.isFrozen(barePrepared.publicIntent)).toBe(true);
          expect(barePrepared.publicIntentDigest).toBe(coupledPrepared.publicIntentDigest);
          expect(barePrepared.publicIntentBytes).toBe(coupledPrepared.publicIntentBytes);
          expect(barePrepared.purposeRequest).toEqual(coupledPrepared.purposeRequest);
          expect(barePrepared.profileRequest).toEqual(coupledPrepared.profileRequest);
          expect(barePrepared.profileRequest.expected_revision).toBe(coupledPrepared.profileRequest.expected_revision);

          const bareRes = await bare.executePreparedWorkload(barePrepared);
          const coupledRes = await coupled.executePreparedWorkload(coupledPrepared);
          expect(bareRes.publicIntentDigest).toBe(coupledRes.publicIntentDigest);
          expect(bareRes.dbEventsAdded).toBe(32);
          expect(coupledRes.dbEventsAdded).toBe(32);
          expect(bareRes.purposeUpdated).toBe(1);
          expect(coupledRes.purposeUpdated).toBe(1);
          expect(computePublicSeedDigest(bare)).toBe(computePublicSeedDigest(coupled));
        }
        // applyWorkload remains a working compatibility wrapper.
        const compat = await bare.applyWorkload(3);
        expect(compat.dbEventsAdded).toBe(32);
        expect(compat.publicIntentDigest).toMatch(/^[0-9a-f]{64}$/);
      } finally {
        bare.close();
        coupled.close();
      }
    });
  });

  describe('2. Fresh roots and unexpected sidecars fail closed without mutating foreign paths', () => {
    test('a non-empty fresh root is rejected and the foreign file is preserved', () => {
      const nonEmpty = path.join(root, 'non-empty');
      fs.mkdirSync(nonEmpty, { mode: 0o700 });
      const foreign = path.join(nonEmpty, 'foreign.txt');
      fs.writeFileSync(foreign, 'do not touch', { mode: 0o600 });

      expect(() => createBareCostFixture({ scratchRoot: nonEmpty, scale: SCALE, terrariumId: TERRARIUM }))
        .toThrow(/NONQUALIFIABLE_ROOT_NOT_EMPTY/);
      expect(fs.readFileSync(foreign, 'utf8')).toBe('do not touch');
    });

    test('a non-private root is rejected', () => {
      const unsafe = path.join(root, 'unsafe-mode');
      fs.mkdirSync(unsafe, { mode: 0o700 });
      fs.chmodSync(unsafe, 0o755);
      expect(() => assertFreshPrivateRoot(unsafe)).toThrow(/0700/);
    });

    test('an unexpected WAL or journal sidecar on reopen is rejected and left intact', () => {
      for (const suffix of ['-wal', '-shm', '-journal']) {
        const fixtureRoot = path.join(root, `sidecar${suffix.replace('-', '')}`);
        const fixture = createBareCostFixture({ scratchRoot: fixtureRoot, scale: SCALE, terrariumId: TERRARIUM });
        fixture.close();
        const sidecar = `${fixture.dbPath}${suffix}`;
        fs.writeFileSync(sidecar, 'foreign sidecar', { mode: 0o600 });

        expect(() => createBareCostFixture({ scratchRoot: fixtureRoot, scale: SCALE, terrariumId: TERRARIUM, openExisting: true }))
          .toThrow(/UNEXPECTED_SQLITE_SIDECAR/);
        expect(fs.readFileSync(sidecar, 'utf8')).toBe('foreign sidecar');
        fs.rmSync(sidecar);
      }
    });
  });

  describe('3. Worker output safety', () => {
    test('stale worker output is rejected before any source write and the source is unchanged', async () => {
      const fixtureRoot = path.join(root, 'stale-source');
      const fixture = createBareCostFixture({ scratchRoot: fixtureRoot, scale: SCALE, terrariumId: TERRARIUM });
      try {
        const outDir = path.join(root, 'stale-out');
        fs.mkdirSync(outDir, { mode: 0o700 });
        fs.writeFileSync(path.join(outDir, 'worker-output.json'), '{"stale":true}', { mode: 0o600 });

        const before = computePublicSeedDigest(fixture);
        await expect(runPilotCostWorker({
          config: buildWarmConfig({ variant: 'bare', scale: SCALE, condition: 'fresh', window: 'delta', warmup: false, outDir, fixtureRoot, terrariumId: TERRARIUM }),
          outputRoot: outDir,
          dependencies: { fixture, keepOpen: true }
        })).rejects.toThrow(/STALE_OUTPUT_REJECTED/);
        expect(computePublicSeedDigest(fixture)).toBe(before);
      } finally {
        fixture.close();
      }
    });

    test('an unsafe output directory mode is rejected before source mutation', async () => {
      const fixtureRoot = path.join(root, 'unsafe-out-source');
      const fixture = createBareCostFixture({ scratchRoot: fixtureRoot, scale: SCALE, terrariumId: TERRARIUM });
      try {
        const outDir = path.join(root, 'unsafe-out');
        fs.mkdirSync(outDir, { mode: 0o700 });
        fs.chmodSync(outDir, 0o755);

        const before = computePublicSeedDigest(fixture);
        await expect(runPilotCostWorker({
          config: buildWarmConfig({ variant: 'bare', scale: SCALE, condition: 'fresh', window: 'delta', warmup: false, outDir, fixtureRoot, terrariumId: TERRARIUM }),
          outputRoot: outDir,
          dependencies: { fixture, keepOpen: true }
        })).rejects.toThrow(/UNSAFE_OUTPUT_DIRECTORY/);
        expect(computePublicSeedDigest(fixture)).toBe(before);
      } finally {
        fixture.close();
      }
    });
  });

  describe.each(['bare', 'coupled'])('4. Comparative warm-up measurement (%s)', variant => {
    test('fresh warm-up then reopened step2 matches reused samePID warm-up+step2 over the full source', async () => {
      const freshRoot = path.join(root, `${variant}-fresh`);
      const reusedRoot = path.join(root, `${variant}-reused`);
      const seedA = seedFixture(variant, freshRoot);
      const seedB = seedFixture(variant, reusedRoot);
      expect(seedA).toBe(seedB);

      const preCountProbe = fixtureFactory(variant)({ scratchRoot: freshRoot, scale: SCALE, terrariumId: TERRARIUM, openExisting: true });
      const preCount = preCountProbe.db.prepare('SELECT count(*) AS c FROM sensor_events').get().c;
      preCountProbe.close();

      const fresh = await spawnStream({ variant, fixtureRoot: freshRoot, condition: 'fresh', cellRoot: path.join(root, `${variant}-fresh-cell`) });
      const reused = await spawnStream({ variant, fixtureRoot: reusedRoot, condition: 'reused', cellRoot: path.join(root, `${variant}-reused-cell`) });

      const comparison = assertWarmStreamsMatch({
        freshWarmup: fresh.warmup,
        freshDelta: fresh.delta,
        freshIdle: fresh.idle,
        reused: reused.warmup
      });
      expect(comparison.ok).toBe(true);

      // Persisted source after the fresh stream equals the reused full post-state.
      const reopenedFresh = fixtureFactory(variant)({ scratchRoot: freshRoot, scale: SCALE, terrariumId: TERRARIUM, openExisting: true });
      const reopenedReused = fixtureFactory(variant)({ scratchRoot: reusedRoot, scale: SCALE, terrariumId: TERRARIUM, openExisting: true });
      try {
        expect(reopenedFresh.publicSeedDigest).toBe(fresh.delta.stateEvidence.poststate);
        expect(reopenedReused.publicSeedDigest).toBe(reused.warmup.stateEvidence.poststate);
        // 32 warm-up events plus 32 measured events survive identically in both conditions.
        const freshCount = reopenedFresh.db.prepare('SELECT count(*) AS c FROM sensor_events').get().c;
        const reusedCount = reopenedReused.db.prepare('SELECT count(*) AS c FROM sensor_events').get().c;
        expect(freshCount).toBe(preCount + 64);
        expect(reusedCount).toBe(freshCount);
      } finally {
        reopenedFresh.close();
        reopenedReused.close();
      }

      if (variant === 'coupled') {
        const warmupWitness = witnessPhase(reused.warmup, 'warmup-witness-read');
        const measuredWitness = witnessPhase(reused.warmup, 'witness-read');
        // The measured witness read covers only the step2 range (2 db + 2 file publications).
        expect(measuredWitness.metadata.dbRecordsCount).toBe(2);
        expect(measuredWitness.metadata.fileRecordsCount).toBe(2);
        expect(warmupWitness.metadata.dbRecordsCount).toBe(2);
        expect(warmupWitness.metadata.fileRecordsCount).toBe(2);
      }
    });
  });

  test('5. bare and coupled warm-up streams converge on the same measured post-state', async () => {
    seedFixture('bare', path.join(root, 'converge-bare'));
    seedFixture('coupled', path.join(root, 'converge-coupled'));
    const bare = await spawnStream({ variant: 'bare', fixtureRoot: path.join(root, 'converge-bare'), condition: 'reused', cellRoot: path.join(root, 'converge-bare-cell') });
    const coupled = await spawnStream({ variant: 'coupled', fixtureRoot: path.join(root, 'converge-coupled'), condition: 'reused', cellRoot: path.join(root, 'converge-coupled-cell') });
    const bareEvidence = extractWarmEvidence(bare.warmup);
    const coupledEvidence = extractWarmEvidence(coupled.warmup);
    expect(bareEvidence.postWarmup).toBe(coupledEvidence.postWarmup);
    expect(bareEvidence.poststate).toBe(coupledEvidence.poststate);
    expect(bareEvidence.workloadDigest).toBe(coupledEvidence.workloadDigest);
  });
});
