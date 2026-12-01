'use strict';

const { installBabylonPredecessorView } = require('./helpers/blue-whale-c20-babylon-predecessor-view');

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const childProcess = require('child_process');
const { sourceContractInventory, computeSourceContractBindings, assertSourceContractBindings } =
  require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-contract');
const expected = require('./fixtures/bw-c20-care-executable-suffix-expected.json');
const frozenE590 = require('./fixtures/bw-c20-source-contract-e590.json');
const currentExpected = require('./fixtures/bw-c20-care-executable-suffix-current.json');
const { assertEagerClosure, auditEagerClosure } = require('./helpers/bw-c20-care-eager-closure');
const { checkRelativeRequiresForProof, semanticDigest, QUALIFIED_GRAPH } = require('./helpers/bw-c20-pilot-import-inventory');

const durable = path.resolve(__dirname, '../tools/blue-whale/bw-c20-durable-admission');
const sha = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const options = {
  v7: { careEnabled: true },
  v8: { careEnabled: true, lengthEnabled: true },
  v9: { careEnabled: true, lengthEnabled: true, lengthPreferenceEnabled: true },
  v10: { careEnabled: true, lengthEnabled: true, lengthPreferenceEnabled: true,
    continuityEnabled: true, careContinuityEnabled: true },
  v11: { careEnabled: true, weightPreferenceEnabled: true }
};
const selected = flags => Object.values(sourceContractInventory(flags)).flat().map(file => path.resolve(durable, file));
const suffix = require('../tools/blue-whale/bw-c20-durable-admission/pilot-care-executable-source-suffix');

describe('care executable binding, separate from loader authorization', () => {
  let restorePredecessorView;
  beforeEach(() => { restorePredecessorView = installBabylonPredecessorView(); });
  afterEach(() => { restorePredecessorView(); });
  test('Chronos current-only executable delta retains broad provenance and shared writers', () => {
    // Two current eager descendants replace four predecessor-only descendants: net -2.
    for (const name of ['sensor-authority-integrity.js', 'sensor-authority-current-schema.js']) {
      expect(suffix).toContain(`../../../lib/${name}`);
    }
    for (const relative of ['../../../lib/sensor-authority-schema-v8.js', '../../../lib/sensor-authority-schema-v9.js',
      '../../../lib/sensor-authority-schema.js', '../../../tests/helpers/sensor-authority-v8-fixture.js']) {
      expect(suffix).not.toContain(relative);
    }
    expect(suffix).toContain('../../../lib/sensor-logical-series-v2-domain.js');
    expect(suffix).toContain('../../../lib/sensor-logical-series-canonical.js');
    expect(suffix).toHaveLength(currentExpected.currentCareSuffix.count);
  });

  test('current suffix preserves the historical 104-entry prefix and appends exactly the reviewed stream descendant', () => {
    const historicalSuffix = currentExpected.historicalSuffix;
    const expectedFixturePath = path.resolve(__dirname, 'fixtures/bw-c20-care-executable-suffix-expected.json');
    const expectedFixtureBytes = fs.readFileSync(expectedFixturePath);
    expect(crypto.createHash('sha256').update(expectedFixtureBytes).digest('hex'))
      .toBe(frozenE590.sourceFiles['tests/fixtures/bw-c20-care-executable-suffix-expected.json'].sha256);
    expect(historicalSuffix.entries).toEqual(frozenE590.historicalCareSuffix.entries);
    expect(historicalSuffix.moduleSha256).toBe(frozenE590.historicalCareSuffix.moduleSha256);
    expect(suffix.slice(0, historicalSuffix.entries.length)).toEqual(historicalSuffix.entries);
    expect(sha(suffix.slice(0, historicalSuffix.entries.length))).toBe(expected.expectedMetadataListSha256);
    expect(sha(suffix.slice(0, historicalSuffix.entries.length))).toBe(historicalSuffix.entriesSha256);
    expect(suffix.slice(historicalSuffix.entries.length)).toEqual([currentExpected.approvedDescendant.relativePath]);
    expect(suffix).toEqual(currentExpected.currentCareSuffix.entries);
    expect(sha(suffix)).toBe(currentExpected.currentCareSuffix.sha256);
  });

  test.each(Object.keys(options))('%s appends only its independently frozen current suffix, preserving categories/order', version => {
    const inventory = sourceContractInventory(options[version]);
    const baseline = expected.selections[version];
    const selectionKey = version === 'v11' ? 'v11_weight_preference' : version;
    const frozenSelection = frozenE590.selections[selectionKey];
    expect(sha(frozenSelection.inventory.projection)).toBe(expected.sharedCategoryHashes.projection);
    expect(sha(frozenSelection.inventory.ledger)).toBe(expected.sharedCategoryHashes.ledger);
    expect(sha(frozenSelection.inventory.writers)).toBe(expected.sharedCategoryHashes.writers);
    expect(sha(inventory.care.slice(0, baseline.priorCareCount))).toBe(baseline.priorCareSha256);
    const historicalProjection = frozenSelection.inventory.care.slice(baseline.priorCareCount);
    expect(historicalProjection).toHaveLength(baseline.newSuffixCount);
    expect(sha(historicalProjection)).toBe(baseline.newSuffixSha256);
    const appended = inventory.care.slice(baseline.priorCareCount);
    const currentProjection = [...historicalProjection, currentExpected.approvedDescendant.relativePath];
    expect(appended).toEqual(currentProjection);
    expect(sha(appended)).toBe(sha(currentProjection));
    expect(new Set(inventory.care).size).toBe(inventory.care.length);
    for (const [category, digest] of Object.entries(expected.sharedCategoryHashes)) expect(sha(inventory[category])).toBe(digest);
    for (const [category, transition] of Object.entries(currentExpected.selectionCategories[selectionKey])) {
      expect(inventory[category]).toHaveLength(transition.currentCount);
      expect(sha(inventory[category])).toBe(transition.currentSha256);
    }
    if (version === 'v10') expect(sha(frozenSelection.inventory.continuity)).toBe(baseline.priorContinuitySha256);
  });

  test.each(Object.keys(options))('%s has no unbound recursively eager repository module', version => {
    const report = assertEagerClosure(selected(options[version]));
    const conditional = report.edges.filter(edge => edge.conditional && !selected(options[version]).includes(edge.target));
    for (const edge of conditional) {
      expect(path.basename(edge.source)).toBe('pilot-component-bootstrap-worker.js');
      expect(['pilot-auth-orchestration.js', 'pilot-length-preference-worker.js', 'pilot-weight-preference-worker.js'])
        .toContain(path.basename(edge.target));
    }
  });

  test.each([
    ['../../../lib/auth-bootstrap.js', 'auth-data-protection.js'],
    ['../../../lib/sensor-authority-dla/index.js', 'baselines.js'],
    ['../../../lib/sensor-authority-dla/restore.js', 'index.js'],
    ['../../../lib/sensor-authority-integrity.js', 'sensor-authority-schema-v10.js'],
    ['../../../lib/sensor-authority-current-schema.js', 'sensor-authority-schema-v10.js'],
    ['../../../lib/sensor-authority-history-reader.js', 'sensor-authority.js'],
    ['../../../lib/atomic-write-stream.js', 'atomic-write.js']
  ])('removing %s fails its real eager chain through %s', (removed, witness) => {
    const paths = selected(options.v11).filter(file => file !== path.resolve(durable, removed));
    const report = auditEagerClosure(paths);
    expect(report.missing).toContain(path.resolve(durable, removed));
    expect(report.edges.some(edge => edge.target === path.resolve(durable, removed) &&
      path.basename(edge.source) === witness && !edge.conditional)).toBe(true);
    expect(() => assertEagerClosure(paths)).toThrow('Unbound eager source');
  });

  test('stream descendant is required by the reviewed atomic-write edge and has no local eager dependencies', () => {
    const stream = path.resolve(durable, currentExpected.approvedDescendant.relativePath);
    const importer = path.resolve(durable, currentExpected.approvedDescendant.importer);
    const importerEdges = auditEagerClosure([importer]).edges.filter(edge => edge.target === stream && !edge.conditional);
    expect(importerEdges).toHaveLength(1);
    expect(importerEdges[0].source).toBe(importer);
    expect(importerEdges[0].target).toBe(stream);
    expect(auditEagerClosure([stream]).edges.filter(edge => !edge.conditional)).toEqual([]);
  });

  test('an added eager import is rejected instead of automatically extending bindings', () => {
    const oracle = path.join(durable, 'oracle.js');
    const override = { [oracle]: fs.readFileSync(oracle, 'utf8') + "\nrequire('./pilot-auth-orchestration');\n" };
    expect(() => assertEagerClosure(selected(options.v11), override)).toThrow('pilot-auth-orchestration.js');
  });

  test('required executed v11 helpers cannot be omitted as merely lazy imports', () => {
    const required = ['pilot-weight-preference-worker.js', 'pilot-weight-preference-process-evidence.js',
      'pilot-control-offline-comparison.js', 'pilot-component-comparison-proof.js', 'reconstruct-v11.js',
      'pilot-care-executable-source-suffix.js'];
    const assertExecuted = paths => {
      for (const relative of required) {
        if (!paths.includes(path.join(durable, relative))) throw new Error(`Unbound executed v11 helper ${relative}`);
      }
    };
    const paths = selected(options.v11);
    expect(() => assertExecuted(paths)).not.toThrow();
    expect(() => assertExecuted(paths.filter(file => !file.endsWith('/pilot-weight-preference-worker.js'))))
      .toThrow('Unbound executed v11 helper pilot-weight-preference-worker.js');
  });

  function checkBoundSource(relative, source, overrides = {}) {
    const graph = { ...QUALIFIED_GRAPH, [relative]: semanticDigest(source) };
    for (const [file, text] of Object.entries(overrides)) if (Object.hasOwn(graph, file)) graph[file] = semanticDigest(text);
    return checkRelativeRequiresForProof(relative, source, path.join(durable, relative),
      new Set(selected(options.v11)), new Set(selected(options.v10)), durable,
      { qualifiedGraph: graph, sourceOverrides: overrides });
  }

  test('byte-bound gateway still rejects graph-valid forged seam authorization', () => {
    const relative = 'pilot-component-authority.js';
    const source = fs.readFileSync(path.join(durable, relative), 'utf8');
    expect(selected(options.v11)).toContain(path.join(durable, 'pilot-care-continuity-authority.js'));
    expect(() => checkBoundSource(relative, source)).not.toThrow();
    const seamName = 'pilot-file-care-execution-seam.js';
    const seam = fs.readFileSync(path.join(durable, seamName), 'utf8');
    const from = 'return await (combined\n        ? authority.executeCareAppendWithTicket(cohort, request, ticket)\n        : authority.executeCareAppend(cohort, request));';
    expect(seam).toContain(from);
    const forged = seam.replace(from, 'return await authority.executeCareAppendWithTicket(cohort, request, ticket);');
    expect(() => checkBoundSource(relative, source, { [seamName]: forged })).toThrow(/call-site proof failed.*seam caller guard/i);
  });

  test('byte-bound weight worker retains real selector module origin and CLI forwarding proof', () => {
    const comparison = 'pilot-component-bootstrap-worker-comparison.js';
    const source = fs.readFileSync(path.join(durable, comparison), 'utf8');
    const forged = source.replace("const careWorker = require('./pilot-care-worker');", 'const careWorker = request;');
    expect(forged).not.toBe(source);
    expect(() => checkBoundSource(comparison, source)).not.toThrow();
    expect(() => checkBoundSource(comparison, forged)).toThrow(/worker origin/i);
    const worker = 'pilot-component-bootstrap-worker.js';
    const cli = fs.readFileSync(path.join(durable, worker), 'utf8');
    expect(() => checkBoundSource(worker, cli)).not.toThrow();
    const wrongArgument = cli.replace("require('./pilot-weight-preference-worker').runPreferenceFault(config)",
      "require('./pilot-weight-preference-worker').runPreferenceFault({})");
    expect(wrongArgument).not.toBe(cli);
    expect(() => checkBoundSource(worker, wrongArgument)).toThrow(/CLI phase\/member\/forwarding origin/);
  });

  test('every new care byte binding invalidates the prior binding without changing nonselecting fields', () => {
    const baseline = computeSourceContractBindings(options.v11);
    expect(() => assertSourceContractBindings(baseline)).not.toThrow();
    for (const relative of suffix) {
      const io = { readSourceBytes(name, file) {
        const bytes = fs.readFileSync(file);
        return name === relative ? Buffer.concat([bytes, Buffer.from('\n// controlled byte-only probe\n')]) : bytes;
      } };
      const changed = computeSourceContractBindings(options.v11, io);
      expect(changed.careContractDigest).not.toBe(baseline.careContractDigest);
      expect(changed.projectionContractDigest).toBe(baseline.projectionContractDigest);
      expect(changed.ledgerContractDigest).toBe(baseline.ledgerContractDigest);
      expect(() => assertSourceContractBindings(baseline, io)).toThrow('Source contract mismatch: careContractDigest');
    }
  });

  test('non-care selections neither load nor select the suffix metadata', () => {
    expect(sourceContractInventory().care).toBeUndefined();
    const script = `const c=require(${JSON.stringify(path.join(durable, 'pilot-component-authority-contract'))});
      c.sourceContractInventory();
      if(Object.keys(require.cache).some(p=>p.endsWith('pilot-care-executable-source-suffix.js')))process.exit(1);`;
    expect(() => childProcess.execFileSync(process.execPath, ['-e', script], { env: {
      PATH: process.env.PATH, NODE_PATH: process.env.NODE_PATH, NODE_ENV: 'test'
    } })).not.toThrow();
  });
});
