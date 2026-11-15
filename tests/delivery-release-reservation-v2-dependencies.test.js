'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { makeFixture } = require('./helpers/release-reservation-v2-fixture');
const { PRODUCTION_ROOTS, FIXED_CHILD_ROOTS, PROFILE_TOKENS, deriveReservationCheckerClosure,
  sameReservationCheckerClosure, createReservationCheckerReadScope, canonicalJsonString } = require('../scripts/delivery/release-reservation-v2-dependencies');
const { RELEASE_TEST_FILES } = require('../scripts/local-ci/admin-profile');
const { CHECKER_ROOTS, createCheckerDependencyReader, parseScriptDependencies } = require('../scripts/delivery/project-closeout-dependencies');
const acorn = require('acorn');
const { makeGit } = require('../scripts/delivery/admin-acceptance-private');

const blobOid = bytes => crypto.createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
const PREFETCH_TREE = 'e'.repeat(40);

function treeMetadata(entries) {
  return entries.map(entry => {
    const size = entry.type === 'blob' ? String(entry.size).padStart(7, ' ') : '-';
    return `${entry.mode} ${entry.type} ${entry.oid} ${size}\t${entry.path}\0`;
  }).join('');
}

function hint(pathname, bytes, mode = '100644') {
  return { path: pathname, mode, type: 'blob', oid: blobOid(bytes) };
}

function metadata(hintEntry, bytes, changes = {}) {
  return { ...hintEntry, size: bytes.length, ...changes };
}

function prefetchGit({ metadataEntries, payloads, showOutput, showError, limits = {} }) {
  const contents = new Map(payloads.map(([oid, bytes]) => [oid, Buffer.from(bytes)]));
  const rawGit = {
    buffer: jest.fn(args => {
      if (args[0] === 'show') {
        if (showError) throw showError;
        return Buffer.from(showOutput);
      }
      if (args[0] === 'cat-file' && args[1] === 'blob' && contents.has(args[2])) {
        return Buffer.from(contents.get(args[2]));
      }
      throw new Error('Unexpected raw blob request.');
    }),
    text: jest.fn(() => ''),
    nulText: jest.fn(() => treeMetadata(metadataEntries))
  };
  return { rawGit, scope: createReservationCheckerReadScope(rawGit, { limits }) };
}

function prefetch(harness, entries) {
  return harness.scope.prefetchBlobs({ entries, tree: PREFETCH_TREE });
}

function countedRawGit(cwd) {
  const raw = makeGit(cwd), commands = [];
  return { commands, git: {
    text(args) { commands.push(args); return raw.text(args); },
    nulText(args) { commands.push(args); return raw.nulText(args); },
    buffer(args, bufferImpl) { commands.push(args); return raw.buffer(args, bufferImpl); }
  } };
}

test('official source analysis parses once and reuses only detached products for the same content and path', () => {
  const source = "module.exports = require('./leaf');\n";
  const expected = [{ specifier: './leaf', kind: 'require' }];
  const parse = jest.spyOn(acorn, 'parse');
  try {
    expect(parseScriptDependencies(source, 'scripts/a.js')).toEqual(expected);
    expect(parse).toHaveBeenCalledTimes(1);
    parse.mockClear();
    const reader = createCheckerDependencyReader();
    expect(Object.isFrozen(reader)).toBe(true);
    const first = reader.parseScriptDependencies(source, 'scripts/a.js');
    first[0].specifier = './poison';
    expect(reader.parseScriptDependencies(source, 'scripts/a.js')).toEqual(expected);
    expect(parse).toHaveBeenCalledTimes(1);
    expect(reader.parseScriptDependencies(source, 'scripts/b.js')).toEqual(expected);
    expect(parse).toHaveBeenCalledTimes(2);
    expect(reader.parseScriptDependencies("module.exports = require('./other');\n", 'scripts/a.js'))
      .toEqual([{ specifier: './other', kind: 'require' }]);
    expect(parse).toHaveBeenCalledTimes(3);
    expect(createCheckerDependencyReader().parseScriptDependencies(source, 'scripts/a.js')).toEqual(expected);
    expect(parse).toHaveBeenCalledTimes(4);
  } finally { parse.mockRestore(); }
});

test.each([{ entries: 0 }, { bytes: 0 }])('analysis budget %j preserves exact uncached results', limits => {
  const parse = jest.spyOn(acorn, 'parse');
  try {
    const reader = createCheckerDependencyReader(limits);
    const source = "require('./leaf');\n";
    expect(reader.parseScriptDependencies(source, 'scripts/a.js')).toEqual([{ specifier: './leaf', kind: 'require' }]);
    expect(reader.parseScriptDependencies(source, 'scripts/a.js')).toEqual([{ specifier: './leaf', kind: 'require' }]);
    expect(parse).toHaveBeenCalledTimes(2);
  } finally { parse.mockRestore(); }
});

test('full analysis retention falls back and failures cannot warm the memo or bypass generated rules', () => {
  const parse = jest.spyOn(acorn, 'parse');
  try {
    const reader = createCheckerDependencyReader({ entries: 1 });
    expect(reader.parseScriptDependencies("require('./a');", 'scripts/a.js')).toEqual([{ specifier: './a', kind: 'require' }]);
    expect(reader.parseScriptDependencies("require('./b');", 'scripts/b.js')).toEqual([{ specifier: './b', kind: 'require' }]);
    expect(reader.parseScriptDependencies("require('./b');", 'scripts/b.js')).toEqual([{ specifier: './b', kind: 'require' }]);
    expect(parse).toHaveBeenCalledTimes(3);
    parse.mockClear();
    const failures = createCheckerDependencyReader();
    expect(() => failures.parseScriptDependencies('require(unboundDependency);', 'scripts/bad.js')).toThrow('dynamic module dependency');
    expect(() => failures.parseScriptDependencies('require(unboundDependency);', 'scripts/bad.js')).toThrow('dynamic module dependency');
    expect(parse).toHaveBeenCalledTimes(2);
    expect(failures.parseScriptDependencies('module.exports = {};', 'scripts/ordinary.js')).toEqual([]);
    expect(() => failures.parseScriptDependencies('module.exports = {};', 'scripts/delivery/deploy-probe.js'))
      .toThrow(/generated|inventory|SQLite/i);
    expect(() => failures.parseScriptDependencies(Buffer.from([0xff]), 'scripts/bad-utf8.js')).toThrow('valid UTF-8');
    expect(() => createCheckerDependencyReader({ entries: null })).toThrow('budget');
    expect(() => createCheckerDependencyReader({ parser: () => [] })).toThrow('budget');
  } finally { parse.mockRestore(); }
});

test('operation-scoped immutable reads verify identities and return detached bytes without caching mutable queries', () => {
  const bytes = Buffer.from('immutable source');
  const oid = blobOid(bytes);
  const raw = { buffer: jest.fn(() => bytes), text: jest.fn(() => 'fresh'), nulText: jest.fn(() => 'fresh\0') };
  const scope = createReservationCheckerReadScope(raw, { policyDigest: 'a'.repeat(64) });
  const first = scope.git.buffer(['cat-file', 'blob', oid]);
  first.fill(0);
  expect(scope.git.buffer(['cat-file', 'blob', oid])).toEqual(bytes);
  expect(raw.buffer).toHaveBeenCalledTimes(1);
  scope.git.text(['rev-parse', 'HEAD']); scope.git.text(['rev-parse', 'HEAD']);
  scope.git.nulText(['status', '--porcelain', '-z']); scope.git.nulText(['status', '--porcelain', '-z']);
  expect(raw.text).toHaveBeenCalledTimes(2);
  expect(raw.nulText).toHaveBeenCalledTimes(2);
  createReservationCheckerReadScope(raw).git.buffer(['cat-file', 'blob', oid]);
  expect(raw.buffer).toHaveBeenCalledTimes(2);
  expect(() => createReservationCheckerReadScope(scope.git, { policyDigest: 'b'.repeat(64) })).toThrow('Read scope policy changed');
});

test('wrong object bytes never poison a scope and cache bounds preserve verified uncached reads', () => {
  const good = Buffer.from('good source'), second = Buffer.from('another source');
  const oid = blobOid(good), secondOid = blobOid(second);
  const read = jest.fn().mockReturnValueOnce(Buffer.from('wrong')).mockImplementation(args => args[2] === oid ? good : second);
  const raw = { buffer: read, text: () => '', nulText: () => '' };
  const scope = createReservationCheckerReadScope(raw, { limits: { blobs: 1 } });
  expect(() => scope.git.buffer(['cat-file', 'blob', oid])).toThrow('Immutable blob identity mismatch');
  expect(scope.git.buffer(['cat-file', 'blob', oid])).toEqual(good);
  expect(scope.git.buffer(['cat-file', 'blob', secondOid])).toEqual(second);
  expect(scope.git.buffer(['cat-file', 'blob', secondOid])).toEqual(second);
  expect(read).toHaveBeenCalledTimes(4);
  const oversized = createReservationCheckerReadScope({ ...raw, buffer: () => Buffer.alloc(16 * 1024 * 1024 + 1) });
  expect(() => oversized.git.buffer(['cat-file', 'blob', oid])).toThrow('Immutable blob read exceeded its bound');
});

test('one-shot prefetch verifies ordered native blob concatenation, including zero-length payloads', () => {
  const first = Buffer.from([0, 7, 255]), empty = Buffer.alloc(0);
  const firstHint = hint('scripts/a.js', first), emptyHint = hint('scripts/b.js', empty);
  const harness = prefetchGit({
    metadataEntries: [metadata(firstHint, first), metadata(emptyHint, empty)],
    payloads: [[firstHint.oid, first], [emptyHint.oid, empty]],
    showOutput: Buffer.concat([first, empty])
  });

  expect(prefetch(harness, [firstHint, emptyHint])).toBe(2);
  expect(harness.rawGit.nulText).toHaveBeenCalledWith(['ls-tree', '-r', '-l', '-z', PREFETCH_TREE]);
  expect(harness.rawGit.buffer).toHaveBeenCalledTimes(1);
  expect(harness.rawGit.buffer).toHaveBeenCalledWith([
    'show', '--no-ext-diff', '--no-textconv', '--no-notes', '--format=', firstHint.oid, emptyHint.oid
  ]);
  const detached = harness.scope.git.buffer(['cat-file', 'blob', firstHint.oid]);
  detached.fill(0);
  expect(harness.scope.git.buffer(['cat-file', 'blob', firstHint.oid])).toEqual(first);
  expect(harness.scope.git.buffer(['cat-file', 'blob', emptyHint.oid])).toEqual(empty);
  expect(harness.rawGit.buffer).toHaveBeenCalledTimes(1);
});

test.each([
  ['wrong mode', (entry) => ({ ...entry, mode: '100755' }), false],
  ['wrong object type', (entry) => ({ ...entry, type: 'commit' }), false],
  ['wrong object id', (entry, other) => ({ ...entry, oid: other }), false],
  ['wrong size', (entry, other, bytes) => ({ ...entry, size: bytes.length + 1 }), true],
  ['missing path', () => null, false]
])('prefetch refuses %s metadata', (_label, mutate, readsPayload) => {
  const bytes = Buffer.from('metadata source');
  const item = hint('scripts/check.js', bytes);
  const changed = mutate(metadata(item, bytes), blobOid(Buffer.from('other')), bytes);
  const harness = prefetchGit({ metadataEntries: changed ? [changed] : [],
    payloads: [[item.oid, bytes]], showOutput: bytes });

  expect(() => prefetch(harness, [item])).toThrow('Immutable checker blob prefetch was refused');
  expect(harness.rawGit.buffer).toHaveBeenCalledTimes(readsPayload ? 1 : 0);
});

test('prefetch rejects malformed, reordered, duplicate-path, and oversized hints before Git reads', () => {
  const first = Buffer.from('one'), second = Buffer.from('two');
  const firstHint = hint('scripts/a.js', first), secondHint = hint('scripts/b.js', second);
  const harness = prefetchGit({ metadataEntries: [metadata(firstHint, first), metadata(secondHint, second)],
    payloads: [[firstHint.oid, first], [secondHint.oid, second]], showOutput: Buffer.concat([first, second]) });
  const malformed = [
    [{ ...firstHint, type: 'commit' }],
    [{ ...firstHint, path: '../scripts/a.js' }],
    [{ ...firstHint, extra: true }],
    [secondHint, firstHint],
    [firstHint, firstHint],
    Array.from({ length: 1025 }, (_, index) => ({ ...firstHint, path: `scripts/${String(index).padStart(4, '0')}.js` }))
  ];
  for (const entries of malformed) {
    expect(() => prefetch(harness, entries)).toThrow('Immutable checker blob prefetch was refused');
  }
  expect(harness.rawGit.nulText).not.toHaveBeenCalled();
  expect(harness.rawGit.buffer).not.toHaveBeenCalled();
  expect(() => harness.scope.prefetchBlobs({ entries: [firstHint], tree: 'E'.repeat(40) }))
    .toThrow('Immutable checker blob prefetch was refused');
});

test('prefetch deduplicates repeated object ids while checking metadata sizes consistently', () => {
  const bytes = Buffer.from('one shared blob');
  const first = hint('scripts/a.js', bytes), second = hint('scripts/b.js', bytes);
  const harness = prefetchGit({ metadataEntries: [metadata(first, bytes), metadata(second, bytes)],
    payloads: [[first.oid, bytes]], showOutput: bytes });

  expect(prefetch(harness, [first, second])).toBe(1);
  expect(harness.rawGit.buffer).toHaveBeenCalledTimes(1);
  expect(harness.rawGit.buffer).toHaveBeenCalledWith([
    'show', '--no-ext-diff', '--no-textconv', '--no-notes', '--format=', first.oid
  ]);
});

test('prefetch validates duplicate object sizes and rejects malformed blob sizes', () => {
  const bytes = Buffer.from('same blob');
  const first = hint('scripts/a.js', bytes), second = hint('scripts/b.js', bytes);
  for (const metadataEntries of [
    [metadata(first, bytes), metadata(second, bytes, { size: bytes.length + 1 })],
    [metadata(first, bytes, { size: '-' })]
  ]) {
    const harness = prefetchGit({ metadataEntries, payloads: [[first.oid, bytes]], showOutput: bytes });
    expect(() => prefetch(harness, metadataEntries.length === 2 ? [first, second] : [first]))
      .toThrow('Immutable checker blob prefetch was refused');
    expect(harness.rawGit.buffer).not.toHaveBeenCalled();
  }
});

test.each([
  ['truncated', blobs => blobs.subarray(0, blobs.length - 1)],
  ['trailing', blobs => Buffer.concat([blobs, Buffer.from([0])])],
  ['equal-sized wrong bytes', blobs => Buffer.concat([blobs.subarray(0, 3), Buffer.from('bad')])],
  ['reordered payloads', blobs => Buffer.concat([blobs.subarray(3), blobs.subarray(0, 3)])]
])('prefetch refuses %s output without partially caching earlier valid blobs', (_label, transform) => {
  const first = Buffer.from('one'), second = Buffer.from('two');
  const firstHint = hint('scripts/a.js', first), secondHint = hint('scripts/b.js', second);
  const harness = prefetchGit({
    metadataEntries: [metadata(firstHint, first), metadata(secondHint, second)],
    payloads: [[firstHint.oid, first], [secondHint.oid, second]],
    showOutput: transform(Buffer.concat([first, second]))
  });

  expect(() => prefetch(harness, [firstHint, secondHint])).toThrow('Immutable checker blob prefetch was refused');
  const readsBeforeLazy = harness.rawGit.buffer.mock.calls.length;
  expect(harness.scope.git.buffer(['cat-file', 'blob', firstHint.oid])).toEqual(first);
  expect(harness.rawGit.buffer.mock.calls.length).toBe(readsBeforeLazy + 1);
});

test('prefetch converts a nonzero raw show into a fixed refusal and leaves no cache entries', () => {
  const bytes = Buffer.from('source');
  const item = hint('scripts/a.js', bytes);
  const harness = prefetchGit({ metadataEntries: [metadata(item, bytes)], payloads: [[item.oid, bytes]],
    showOutput: bytes, showError: new Error('private command detail') });
  let observed;
  try { prefetch(harness, [item]); } catch (error) { observed = error; }
  expect(observed.message).toBe('Immutable checker blob prefetch was refused.');
  expect(observed.message).not.toContain('private command detail');
  expect(harness.scope.git.buffer(['cat-file', 'blob', item.oid])).toEqual(bytes);
  expect(harness.rawGit.buffer).toHaveBeenCalledTimes(2);
});

test('zero/full cache capacity skips prefetch, lazy reads remain verified, and requests do not share cache', () => {
  const bytes = Buffer.from('source'), filler = Buffer.from('x');
  const item = hint('scripts/a.js', bytes), fillerOid = blobOid(filler);
  const metadataEntries = [metadata(item, bytes)];
  const zero = prefetchGit({ metadataEntries, payloads: [[item.oid, bytes]], showOutput: bytes,
    limits: { blobs: 0 } });
  expect(prefetch(zero, [item])).toBe(0);
  expect(zero.rawGit.buffer).not.toHaveBeenCalled();
  expect(zero.scope.git.buffer(['cat-file', 'blob', item.oid])).toEqual(bytes);

  const full = prefetchGit({ metadataEntries, payloads: [[item.oid, bytes], [fillerOid, filler]],
    showOutput: bytes, limits: { blobs: 1 } });
  expect(full.scope.git.buffer(['cat-file', 'blob', fillerOid])).toEqual(filler);
  expect(prefetch(full, [item])).toBe(0);
  expect(full.rawGit.buffer).toHaveBeenCalledTimes(1);
  expect(full.scope.git.buffer(['cat-file', 'blob', item.oid])).toEqual(bytes);

  const byteFull = prefetchGit({ metadataEntries, payloads: [[item.oid, bytes], [fillerOid, filler]],
    showOutput: bytes, limits: { blobBytes: filler.length } });
  expect(byteFull.scope.git.buffer(['cat-file', 'blob', fillerOid])).toEqual(filler);
  expect(prefetch(byteFull, [item])).toBe(0);
  expect(byteFull.rawGit.buffer).toHaveBeenCalledTimes(1);
  expect(byteFull.scope.git.buffer(['cat-file', 'blob', item.oid])).toEqual(bytes);

  const cached = prefetchGit({ metadataEntries, payloads: [[item.oid, bytes]], showOutput: bytes });
  prefetch(cached, [item]);
  const calls = cached.rawGit.buffer.mock.calls.length;
  const nextRequest = createReservationCheckerReadScope(cached.rawGit);
  expect(nextRequest.git.buffer(['cat-file', 'blob', item.oid])).toEqual(bytes);
  expect(cached.rawGit.buffer.mock.calls.length).toBe(calls + 1);
});

describe('inactive release-reservation-v2 dependency qualification closure', () => {
  let fixture;
  afterEach(() => { if (fixture) fs.rmSync(fixture.root, { recursive: true, force: true }); });

  test('pins the broad checker closure, seven new implementation leaves, fixed children, six release tests and profile tokens', () => {
    fixture = makeFixture();
    const derived = deriveReservationCheckerClosure({ git: fixture.makeGit(), tree: fixture.sourceTree });
    const paths = derived.closure.entries.map(entry => entry.path);
    expect(paths).toEqual([...paths].sort());
    for (const file of [...PRODUCTION_ROOTS, ...FIXED_CHILD_ROOTS, ...RELEASE_TEST_FILES]) {
      expect(paths).toContain(file);
    }
    expect(RELEASE_TEST_FILES).toHaveLength(6);
    expect(PROFILE_TOKENS).toHaveLength(8);
    expect(derived.closure.executionProfileTokens).toEqual(PROFILE_TOKENS);
    expect(paths).toContain('scripts/delivery/admin-acceptance-private.js');
    expect(paths).toContain('scripts/local-ci/snapshot-process.js');
    expect(paths).toContain('package-lock.json');
    expect(derived.closure.optionalConfig.path).toBe('.npmrc');
  });

  test('pure closure reuse detaches entries and manifest maps and is isolated to a single scope', () => {
    fixture = makeFixture();
    const raw = fixture.makeGit();
    const buffer = jest.fn(raw.buffer);
    const scope = createReservationCheckerReadScope({ ...raw, buffer }, { policyDigest: 'c'.repeat(64) });
    const first = scope.readClosure(fixture.sourceTree);
    const calls = buffer.mock.calls.length;
    first.closure.entries[0].oid = '0'.repeat(40);
    first.manifest.delete('package.json');
    const second = deriveReservationCheckerClosure({ git: scope.git, tree: fixture.sourceTree });
    expect(second.closure.entries[0].oid).not.toBe('0'.repeat(40));
    expect(second.manifest.has('package.json')).toBe(true);
    expect(buffer).toHaveBeenCalledTimes(calls);
    const uncached = createReservationCheckerReadScope({ ...raw, buffer }, { limits: { closures: 0, blobs: 0 } });
    uncached.readClosure(fixture.sourceTree);
    const after = buffer.mock.calls.length;
    uncached.readClosure(fixture.sourceTree);
    expect(buffer.mock.calls.length).toBeGreaterThan(after);
  });

  test('fixture index reads allocate the observed size plus one growth sentinel and preserve source bytes', () => {
    const index = require('child_process').execFileSync('/usr/bin/git',
      ['rev-parse', '--path-format=absolute', '--git-path', 'index'],
      { cwd: process.cwd(), encoding: 'utf8' }).trim();
    const before = fs.readFileSync(index);
    const size = fs.lstatSync(index).size;
    const allocate = Buffer.alloc;
    const allocations = [];
    const spy = jest.spyOn(Buffer, 'alloc').mockImplementation((...args) => {
      allocations.push(args[0]);
      return allocate(...args);
    });
    try { fixture = makeFixture(); }
    finally { spy.mockRestore(); }
    expect(allocations.filter(length => length === size + 1)).toHaveLength(2);
    expect(allocations).not.toContain(64 * 1024 * 1024 + 1);
    expect(fs.readFileSync(index)).toEqual(before);
  });

  test('cold fixture construction reads only the required verified source graph and manifests', () => {
    const cp = require('child_process');
    const execute = cp.execFileSync;
    const payloads = new Set();
    const sourceRoot = path.resolve(__dirname, '..');
    const spy = jest.spyOn(cp, 'execFileSync').mockImplementation((command, args, options) => {
      if (options?.cwd === sourceRoot && args.includes('show')) {
        for (const arg of args) if (/^[a-f0-9]{40}$/.test(arg)) payloads.add(arg);
      }
      const cat = args.indexOf('cat-file');
      if (options?.cwd === sourceRoot && cat >= 0 && args[cat + 1] === 'blob') payloads.add(args[cat + 2]);
      if (options?.cwd === sourceRoot && args.includes('--batch')) {
        for (const oid of String(options.input).trim().split('\n')) payloads.add(oid);
      }
      return execute(command, args, options);
    });
    try {
      let cold;
      jest.isolateModules(() => { cold = require('./helpers/release-reservation-v2-fixture').makeFixture; });
      fixture = cold();
    } finally { spy.mockRestore(); }
    const required = new Set(fixture.closure.entries.map(entry => entry.oid));
    const { MANIFESTS } = require('../scripts/local-ci/toolset-profile');
    for (const name of [...MANIFESTS, ...(fixture.closure.optionalConfig.present ? ['.npmrc'] : [])]) {
      required.add(execute('/usr/bin/git', ['rev-parse', `:${name}`],
        { cwd: sourceRoot, encoding: 'utf8' }).trim());
    }
    expect(payloads.size).toBeGreaterThan(0);
    expect([...payloads].filter(oid => !required.has(oid))).toEqual([]);
    expect(payloads.size).toBeLessThanOrEqual(required.size);
  });

  test('fixed-root frontier prefetch preserves full closure/manifest while reducing cold blob commands', () => {
    fixture = makeFixture();
    const optimizedGit = countedRawGit(fixture.cwd);
    const optimizedScope = createReservationCheckerReadScope(optimizedGit.git, { policyDigest: 'a'.repeat(64) });
    const optimized = optimizedScope.readClosure(fixture.sourceTree);
    const optimizedBlobCommands = optimizedGit.commands.filter(args => ['cat-file', 'show'].includes(args[0]));

    const lazyGit = countedRawGit(fixture.cwd);
    const lazyScope = createReservationCheckerReadScope(lazyGit.git, { policyDigest: 'a'.repeat(64),
      limits: { blobs: 0 } });
    const lazy = lazyScope.readClosure(fixture.sourceTree);
    const lazyBlobCommands = lazyGit.commands.filter(args => ['cat-file', 'show'].includes(args[0]));

    expect(sameReservationCheckerClosure(optimized.closure, lazy.closure)).toBe(true);
    expect(canonicalJsonString([...optimized.manifest.entries()]))
      .toBe(canonicalJsonString([...lazy.manifest.entries()]));
    expect(optimizedBlobCommands.some(args => args[0] === 'show')).toBe(true);
    expect(optimizedBlobCommands.length).toBeLessThan(lazyBlobCommands.length);
    expect(optimizedGit.commands.length).toBeLessThan(lazyGit.commands.length);
  });

  test('one request reuses frontier and F/H syntax analysis while a fresh request parses again', () => {
    fixture = makeFixture();
    const source = fs.readFileSync(path.join(fixture.cwd, 'scripts/delivery/project-closeout-dependencies.js'), 'utf8');
    const parse = jest.spyOn(acorn, 'parse');
    try {
      const scope = createReservationCheckerReadScope(fixture.makeGit());
      const first = scope.readClosure(fixture.sourceTree);
      expect(parse.mock.calls.filter(args => args[0] === source)).toHaveLength(1);
      fixture.commitReservation();
      const second = scope.readClosure(fixture.candidate.tree);
      expect(sameReservationCheckerClosure(first.closure, second.closure)).toBe(true);
      expect(parse.mock.calls.filter(args => args[0] === source)).toHaveLength(1);
      createReservationCheckerReadScope(fixture.makeGit()).readClosure(fixture.sourceTree);
      expect(parse.mock.calls.filter(args => args[0] === source)).toHaveLength(2);
    } finally { parse.mockRestore(); }
  });

  test('frontier payload batches never include an unrelated large source blob', () => {
    fixture = makeFixture();
    const unrelatedPath = 'tests/fixtures/unrelated-large-source.bin';
    const unrelatedBytes = Buffer.alloc(2 * 1024 * 1024, 0x5a);
    fs.mkdirSync(path.dirname(path.join(fixture.cwd, unrelatedPath)), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(fixture.cwd, unrelatedPath), unrelatedBytes, { mode: 0o644 });
    fixture.git(['add', unrelatedPath]);
    const tree = fixture.git(['write-tree']);
    const rawGit = countedRawGit(fixture.cwd);
    const scope = createReservationCheckerReadScope(rawGit.git);
    const derived = scope.readClosure(tree);
    const unrelatedOid = blobOid(unrelatedBytes);
    const showCommands = rawGit.commands.filter(args => args[0] === 'show');

    expect(derived.manifest.has(unrelatedPath)).toBe(true);
    expect(derived.closure.entries.some(entry => entry.path === unrelatedPath)).toBe(false);
    expect(showCommands.length).toBeGreaterThan(0);
    expect(showCommands.some(args => args.includes(unrelatedOid))).toBe(false);
    expect(rawGit.commands.some(args => args[0] === 'cat-file' && args[2] === unrelatedOid)).toBe(false);
  });

  test('frontier limitations defer to the full walker for transitive, generated, package-pin, mode and config attacks', () => {
    fixture = makeFixture();
    const roots = new Set([...CHECKER_ROOTS, ...PRODUCTION_ROOTS, ...FIXED_CHILD_ROOTS, ...RELEASE_TEST_FILES]);
    const transitive = fixture.closure.entries.find(entry => /\.(?:js|cjs|mjs)$/.test(entry.path) &&
      !roots.has(entry.path) && entry.path !== 'scripts/delivery/deploy-probe.js');
    expect(transitive).toBeDefined();
    const refusal = tree => {
      let error;
      try { createReservationCheckerReadScope(fixture.makeGit()).readClosure(tree); }
      catch (caught) { error = caught; }
      expect(error).toBeInstanceOf(Error);
      expect(error.category).toBe('checker-closure-unavailable');
    };
    const writeTree = () => fixture.git(['write-tree']);
    const restoreBase = () => fixture.git(['reset', '--hard', 'HEAD']);

    fs.appendFileSync(path.join(fixture.cwd, transitive.path), '\nrequire(unboundFrontierDependency);\n');
    fixture.git(['add', transitive.path]);
    refusal(writeTree());
    restoreBase();

    fs.appendFileSync(path.join(fixture.cwd, 'scripts/delivery/deploy-probe.js'),
      `\nconst generatedFrontierEdge = 'require("not-pinned-frontier-edge")';\n`);
    fixture.git(['add', 'scripts/delivery/deploy-probe.js']);
    refusal(writeTree());
    restoreBase();

    fs.appendFileSync(path.join(fixture.cwd, 'scripts/delivery/deploy-probe.js'),
      `\nconst unexpectedGeneratedBuiltin = 'require("node:child_process")';\n`);
    fixture.git(['add', 'scripts/delivery/deploy-probe.js']);
    refusal(writeTree());
    restoreBase();

    const probePath = path.join(fixture.cwd, 'scripts/delivery/deploy-probe.js');
    const probeSource = fs.readFileSync(probePath, 'utf8');
    const extraHelperImport = probeSource.replace(/(const HELPER_IMPORTS = \[[^\n]*)(\];)/,
      "$1, 'node:child_process'$2");
    expect(extraHelperImport).not.toBe(probeSource);
    fs.writeFileSync(probePath, extraHelperImport);
    fixture.git(['add', 'scripts/delivery/deploy-probe.js']);
    refusal(writeTree());
    restoreBase();

    const packagePath = path.join(fixture.cwd, 'package.json');
    const packageJson = JSON.parse(fs.readFileSync(packagePath, 'utf8'));
    packageJson.devDependencies.acorn = '0.0.0';
    fs.writeFileSync(packagePath, JSON.stringify(packageJson));
    fixture.git(['add', 'package.json']);
    refusal(writeTree());
    restoreBase();

    const productionEntry = fixture.closure.entries.find(entry => entry.path === PRODUCTION_ROOTS[0]);
    fixture.git(['update-index', '--cacheinfo', `120000,${productionEntry.oid},${productionEntry.path}`]);
    refusal(writeTree());
    restoreBase();

    const hadOptionalConfig = fixture.closure.optionalConfig.present;
    fs.writeFileSync(path.join(fixture.cwd, '.npmrc'), 'fund=false\n');
    fixture.git(['add', '-f', '.npmrc']);
    const configOid = fixture.git(['rev-parse', ':.npmrc']);
    fixture.git(['update-index', '--cacheinfo', `120000,${configOid},.npmrc`]);
    refusal(writeTree());
    restoreBase();
    if (!hadOptionalConfig && fs.existsSync(path.join(fixture.cwd, '.npmrc'))) fs.rmSync(path.join(fixture.cwd, '.npmrc'));
  });

  test('prefetched bytes remain hints and cannot hide a later policy-tree change', () => {
    fixture = makeFixture();
    const raw = fixture.makeGit(), buffer = jest.fn(raw.buffer);
    const scope = createReservationCheckerReadScope({ ...raw, buffer }, { policyDigest: 'd'.repeat(64) });
    expect(scope.prefetchBlobs({ entries: fixture.closure.entries, tree: fixture.sourceTree })).toBeGreaterThan(0);

    const policyFile = 'scripts/delivery/release-reservation-v2-dependencies.js';
    fs.appendFileSync(path.join(fixture.cwd, policyFile), '\n// changed after prefetch\n');
    fixture.git(['add', policyFile]);
    const changedTree = fixture.git(['write-tree']);
    const changed = deriveReservationCheckerClosure({ git: scope.git, tree: changedTree }).closure;
    expect(changed.digest).not.toBe(fixture.closure.digest);
  });

  test('frontier limitations defer to the full walker for transitive, generated, package-pin, mode and config attacks', () => {
    fixture = makeFixture();
    const roots = new Set([...CHECKER_ROOTS, ...PRODUCTION_ROOTS, ...FIXED_CHILD_ROOTS, ...RELEASE_TEST_FILES]);
    const transitive = fixture.closure.entries.find(entry => /\.(?:js|cjs|mjs)$/.test(entry.path) &&
      !roots.has(entry.path) && entry.path !== 'scripts/delivery/deploy-probe.js');
    expect(transitive).toBeDefined();
    const deriveFrontier = tree => createReservationCheckerReadScope(fixture.makeGit()).readClosure(tree).closure;
    const expectRefusal = tree => {
      let error;
      try { deriveFrontier(tree); } catch (caught) { error = caught; }
      expect(error).toBeInstanceOf(Error);
      expect(error.category).toBe('checker-closure-unavailable');
    };
    const treeFromIndex = () => fixture.git(['write-tree']);
    const restoreBase = () => fixture.git(['reset', '--hard', 'HEAD']);

    fs.appendFileSync(path.join(fixture.cwd, transitive.path), '\nrequire(unboundFrontierDependency);\n');
    fixture.git(['add', transitive.path]);
    expectRefusal(treeFromIndex());
    restoreBase();

    const generated = path.join(fixture.cwd, 'scripts/delivery/deploy-probe.js');
    fs.appendFileSync(generated, `\nconst generatedFrontierEdge = 'require("not-pinned-frontier-edge")';\n`);
    fixture.git(['add', 'scripts/delivery/deploy-probe.js']);
    expectRefusal(treeFromIndex());
    restoreBase();

    const packagePath = path.join(fixture.cwd, 'package.json');
    const packageJson = JSON.parse(fs.readFileSync(packagePath, 'utf8'));
    packageJson.devDependencies.acorn = '0.0.0';
    fs.writeFileSync(packagePath, JSON.stringify(packageJson));
    fixture.git(['add', 'package.json']);
    expectRefusal(treeFromIndex());
    restoreBase();

    const productionEntry = fixture.closure.entries.find(entry => entry.path === PRODUCTION_ROOTS[0]);
    fixture.git(['update-index', '--cacheinfo', `120000,${productionEntry.oid},${productionEntry.path}`]);
    expectRefusal(treeFromIndex());
    restoreBase();

    const hadOptionalConfig = fixture.closure.optionalConfig.present;
    fs.writeFileSync(path.join(fixture.cwd, '.npmrc'), 'fund=false\n');
    fixture.git(['add', '-f', '.npmrc']);
    const configOid = fixture.git(['rev-parse', ':.npmrc']);
    fixture.git(['update-index', '--cacheinfo', `120000,${configOid},.npmrc`]);
    expectRefusal(treeFromIndex());
    restoreBase();
    if (!hadOptionalConfig && fs.existsSync(path.join(fixture.cwd, '.npmrc'))) fs.rmSync(path.join(fixture.cwd, '.npmrc'));
  });

  test('binds .npmrc presence and content without treating it as an untracked or implicit configuration', () => {
    fixture = makeFixture();
    const before = deriveReservationCheckerClosure({ git: fixture.makeGit(), tree: fixture.sourceTree }).closure;
    fs.writeFileSync(path.join(fixture.cwd, '.npmrc'), 'fund=false\n# pinned fixture config\n', { mode: 0o644 });
    fs.chmodSync(path.join(fixture.cwd, '.npmrc'), 0o644);
    fixture.git(['add', '-f', '.npmrc']);
    fixture.git(['commit', '-m', 'pin optional npm configuration']);
    const presentTree = fixture.git(['rev-parse', 'HEAD^{tree}']);
    const present = deriveReservationCheckerClosure({ git: fixture.makeGit(), tree: presentTree }).closure;
    expect(present.optionalConfig).toMatchObject({ path: '.npmrc', present: true, mode: '100644', type: 'blob' });
    expect(present.optionalConfig.oid).toMatch(/^[a-f0-9]{40}$/);
    expect(present.digest).not.toBe(before.digest);
    expect(sameReservationCheckerClosure(before, present)).toBe(false);

    fixture.git(['rm', '.npmrc']);
    fixture.git(['commit', '-m', 'remove optional npm configuration']);
    const absentTree = fixture.git(['rev-parse', 'HEAD^{tree}']);
    const absent = deriveReservationCheckerClosure({ git: fixture.makeGit(), tree: absentTree }).closure;
    expect(absent.optionalConfig).toEqual({ path: '.npmrc', present: false });
    expect(absent.digest).not.toBe(present.digest);
  });

  test('refuses open dynamic dependency loading in a newly added reservation implementation leaf', () => {
    fixture = makeFixture();
    const file = path.join(fixture.cwd, PRODUCTION_ROOTS[5]);
    fs.appendFileSync(file, '\nconst dynamicReservationDependency = require(unboundReservationDependency);\n');
    fixture.git(['add', PRODUCTION_ROOTS[5]]);
    fixture.git(['commit', '-m', 'introduce unbounded dynamic loader']);
    const tree = fixture.git(['rev-parse', 'HEAD^{tree}']);
    let error;
    try { deriveReservationCheckerClosure({ git: fixture.makeGit(), tree }); }
    catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(Error);
    expect(error.category).toBe('checker-closure-unavailable');
  });

  test('detects an exact implementation leaf mode and object-type substitution', () => {
    fixture = makeFixture();
    const file = path.join(fixture.cwd, PRODUCTION_ROOTS[0]);
    fs.chmodSync(file, 0o755);
    fixture.git(['add', PRODUCTION_ROOTS[0]]);
    fixture.git(['commit', '-m', 'change checker leaf mode']);
    const tree = fixture.git(['rev-parse', 'HEAD^{tree}']);
    const closure = deriveReservationCheckerClosure({ git: fixture.makeGit(), tree }).closure;
    expect(closure.entries.find(entry => entry.path === PRODUCTION_ROOTS[0]).mode).toBe('100755');
    expect(closure.digest).not.toBe(fixture.closure.digest);
  });
});
