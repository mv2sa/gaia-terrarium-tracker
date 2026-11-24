'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeBackupKeyOwnerFixture } = require('./helpers/backup-key-owner-fixtures');
const { createPrivateFixtureRoot } = require('./helpers/backup-destination-fixtures');
const { createPrivateFixtureScratch, createExternalFixtureScratch, isFixtureScratchParent } = require('./helpers/private-fixture-scratch');
const { validateAdmission } = require('./profiles/blue-whale-c07-owner-workflow.profile');

test('the actual Owner fixture allocates only under the selected temporary parent', async () => {
  const parent = createPrivateFixtureScratch('ci-owned-parent-');
  const tmp = jest.spyOn(os, 'tmpdir').mockReturnValue(parent);
  const mkdtemp = fs.mkdtempSync;
  const allocation = jest.spyOn(fs, 'mkdtempSync').mockImplementation(prefix => {
    if (path.dirname(prefix) !== parent) throw new Error('FIXTURE_ALLOCATED_OUTSIDE_TMPDIR');
    return mkdtemp(prefix);
  });
  let fixture;
  try {
    fixture = makeBackupKeyOwnerFixture();
    expect(path.dirname(fixture.root)).toBe(parent);
    expect(fs.realpathSync(fixture.root)).toBe(fixture.root);
    const stat = fs.lstatSync(fixture.root);
    expect(stat.isDirectory()).toBe(true);
    expect(stat.uid).toBe(process.getuid());
    expect(stat.mode & 0o7777).toBe(0o700);
  } finally {
    allocation.mockRestore();
    tmp.mockRestore();
    await fixture?.close();
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('nonprivate and symlinked scratch parents fail before creating a child', () => {
  const parent = createPrivateFixtureScratch('ci-parent-controls-');
  const directory = path.join(parent, 'private');
  const alias = path.join(parent, 'alias');
  try {
    fs.mkdirSync(directory, { mode: 0o700 });
    fs.mkdirSync(path.join(directory, 'nested'), { mode: 0o700 });
    fs.symlinkSync(directory, alias);
    for (const invalid of [alias, path.join(alias, 'nested')]) {
      expect(() => createPrivateFixtureScratch('control-', invalid)).toThrow('FIXTURE_SCRATCH_PARENT_UNSAFE');
    }
    fs.chmodSync(directory, 0o755);
    expect(() => createPrivateFixtureScratch('control-', directory)).toThrow('FIXTURE_SCRATCH_PARENT_UNSAFE');
    expect(fs.lstatSync(directory).mode & 0o7777).toBe(0o755);
    expect(fs.readdirSync(directory)).toEqual(['nested']);
    expect(fs.readdirSync(path.join(directory, 'nested'))).toEqual([]);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('C09 rejects a foreign explicit parent rather than allocating elsewhere', () => {
  const parent = createExternalFixtureScratch('ci-foreign-control-', process.env.EXTERNAL_SCRATCH_PARENT);
  const prior = process.env.C09_TEST_ROOT;
  const lstat = fs.lstatSync;
  let allocation;
  let metadata;
  try {
    process.env.C09_TEST_ROOT = parent;
    const child = createPrivateFixtureRoot();
    try {
      expect(path.dirname(child)).toBe(parent);
      expect(fs.realpathSync(child)).toBe(child);
      expect(lstat(child).uid).toBe(process.getuid());
      expect(lstat(child).mode & 0o7777).toBe(0o700);
    } finally { fs.rmdirSync(child); }
    allocation = jest.spyOn(fs, 'mkdtempSync').mockImplementation(() => { throw new Error('UNEXPECTED_ALLOCATION'); });
    metadata = jest.spyOn(fs, 'lstatSync').mockImplementation((file, ...args) => {
      const stat = lstat(file, ...args);
      if (file === parent) stat.uid = process.getuid() + 1; // Same parent; only the observed UID changes.
      return stat;
    });
    expect(() => createPrivateFixtureRoot()).toThrow('external private fixture parent');
    expect(allocation).not.toHaveBeenCalled();
  } finally {
    if (prior === undefined) delete process.env.C09_TEST_ROOT;
    else process.env.C09_TEST_ROOT = prior;
    metadata?.mockRestore();
    allocation?.mockRestore();
    fs.rmdirSync(parent);
  }
});

test('removing the entire disposable snapshot loses ordinary scratch, not retained reports or cases', () => {
  const control = createExternalFixtureScratch('ci-survival-control-', process.env.EXTERNAL_SCRATCH_PARENT);
  const tmp = jest.spyOn(os, 'tmpdir').mockReturnValue(control);
  try {
    const snapshot = createPrivateFixtureScratch('candidate-');
    const checkout = path.join(snapshot, 'checkout');
    const lane = path.join(checkout, '.local-ci-tmp/tmp/node');
    const helpers = path.join(checkout, 'tests/helpers');
    fs.mkdirSync(lane, { recursive: true, mode: 0o700 });
    fs.mkdirSync(helpers, { recursive: true, mode: 0o700 });
    // Load the actual allocator at its gate location; no mocked source/cleanup boundary.
    const file = path.join(helpers, 'private-fixture-scratch.js');
    fs.copyFileSync(require.resolve('./helpers/private-fixture-scratch'), file, fs.constants.COPYFILE_EXCL);
    const gate = require(file);
    const closure = gate.createExternalFixtureScratch('closure-proof-'); // Private, external TMPDIR.
    expect(path.dirname(closure)).toBe(control);
    tmp.mockReturnValue(lane);
    const ordinary = gate.createPrivateFixtureScratch('ordinary-');
    expect(path.dirname(ordinary)).toBe(lane);
    const sibling = createPrivateFixtureScratch('also-disposable-', snapshot);
    expect(() => gate.createExternalFixtureScratch('unsafe-', sibling)).toThrow('external private fixture parent');
    const allocation = jest.spyOn(fs, 'mkdtempSync').mockImplementation(() => { throw new Error('INTERCEPTED_NEW_CHILD'); });
    try {
      expect(() => gate.createExternalFixtureScratch('fallback-')).toThrow('INTERCEPTED_NEW_CHILD');
      const external = ['/var/tmp', '/tmp'].find(isFixtureScratchParent);
      expect(allocation).toHaveBeenCalledWith(path.join(external, 'fallback-'));
    } finally { allocation.mockRestore(); }
    const retained = gate.createExternalFixtureScratch('owner-proof-', control);
    const fixtureRoot = gate.createPrivateFixtureScratch('workflow-', retained);
    const { reportPath, reportRoot } = validateAdmission({ fixtureRoot });
    expect(reportRoot).toBe(retained);
    const crash = gate.createPrivateFixtureScratch('case-r3-crash-', fixtureRoot);
    const files = [reportPath, path.join(crash, 'marker'), path.join(closure, 'report.json')];
    for (const f of files) fs.writeFileSync(f, 'synthetic marker', { flag: 'wx', mode: 0o600 });
    fs.rmSync(snapshot, { recursive: true });
    expect(fs.existsSync(ordinary)).toBe(false);
    for (const dir of [retained, fixtureRoot, crash, closure]) {
      expect(fs.lstatSync(dir).mode & 0o7777).toBe(0o700);
      expect(fs.lstatSync(dir).uid).toBe(process.getuid());
    }
    for (const f of files) {
      expect(fs.readFileSync(f, 'utf8')).toBe('synthetic marker');
      expect(fs.lstatSync(f).mode & 0o7777).toBe(0o600);
    }
  } finally {
    tmp.mockRestore();
    fs.rmSync(control, { recursive: true }); // Only this test's stand-ins, never actual retained evidence.
  }
});
