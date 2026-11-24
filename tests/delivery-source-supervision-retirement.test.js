'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { planSourceSupervisionRetirement, retireSourceSupervision } = require('../scripts/delivery/source-supervision-retirement');
const { readSourceSupervisionRetirementView } = require('../scripts/delivery/source-supervision-retirement-view');
const { acquireSourceSupervisionAdmission, assertSourceSupervisionCapacity, nativePublicationRunway } =
  require('../scripts/delivery/source-supervision-admission');
const { operation } = require('../scripts/delivery/cli-process');
const { observePushLocator } = require('../scripts/delivery/source-push-locator');
const { inspectUnboundTerminalEvidence } = require('../scripts/delivery/source-supervision-evidence');
const { createSourceJournal } = require('../scripts/delivery/source-journal');
const { recordedUnbound, forkFixtureDelivery } = require('./helpers/source-supervision-retirement-fixture');
const { createSourceRetentionTestRepository } = require('./helpers/source-retention-test-repository');
const { legacyArchiveFixtureWriter } = require('./helpers/source-supervision-legacy-retirement-fixture');
const { NATIVE_LIMIT } = require('./helpers/source-history-capacity-pressure');

const selected = ['a'.repeat(32), 'b'.repeat(32)];
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
let root, locatorRoot, repository;
beforeEach(() => {
  repository = createSourceRetentionTestRepository();
  root = repository.cwd;
});
afterEach(() => {
  repository.cleanup();
  if (locatorRoot) fs.rmSync(locatorRoot, { recursive: true, force: true });
  locatorRoot = undefined;
});

function inventory(dir) {
  const result = [];
  const walk = (target, relative = '') => {
    for (const name of fs.readdirSync(target).sort()) {
      const file = path.join(target, name), rel = path.join(relative, name), stat = fs.lstatSync(file);
      result.push({ path: rel, inode: stat.ino, mode: stat.mode & 0o777,
        bytes: stat.isFile() ? fs.readFileSync(file) : null });
      if (stat.isDirectory()) walk(file, rel);
    }
  };
  walk(dir);
  return result;
}

async function fullFixture(fullSize = NATIVE_LIMIT) {
  const common = path.join(root, '.git');
  const registry = path.join(common, 'delivery-supervision-v1');
  for (const id of selected) await recordedUnbound(root, id);
  const ids = Array.from({ length: fullSize - selected.length }, (_, index) => index.toString(16).padStart(32, '0'));
  for (const id of ids) {
    const dir = path.join(registry, id);
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.writeFileSync(path.join(dir, 'fixture-sentinel'), `inert fixture ${id}`, { mode: 0o600 });
  }
  const archive = path.join(common, 'delivery-supervision-retired-v1');
  return { common, registry, ids, archive };
}

function retainedLocator(common, requestId) {
  locatorRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'retirement-external-locator-'));
  const { dev, ino } = fs.statSync(common);
  const file = path.join(locatorRoot, 'locator.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, kind: 'push', requestId,
    requestIdentity: digest('synthetic request'), evidenceId: digest('synthetic evidence'),
    scope: digest(JSON.stringify({ common, dev, ino })) }), { mode: 0o600 });
  return file;
}

test('full store refuses a worker before locator persistence and does not permit retirement without a cutoff adapter', async () => {
  const { common, registry } = await fullFixture();
  const before = inventory(registry);
  expect(fs.readdirSync(registry)).toHaveLength(NATIVE_LIMIT);
  await expect(recordedUnbound(root, 'c'.repeat(32))).rejects.toThrow('Fixture native recorder did not close normally.');
  const fork = jest.fn(), locator = path.join(root, 'must-not-write.json');
  expect(await operation('source', { cwd: root, resumeFile: locator }, 'push', { fork })).toEqual({ ok: false,
    cleanup: 'unstarted', error: { category: 'local-state', code: 'SUPERVISION_CAPACITY_FULL' } });
  expect(fork).not.toHaveBeenCalled();
  expect(fs.existsSync(locator)).toBe(false);
  expect(() => planSourceSupervisionRetirement({
    cwd: root, requestIds: selected
  })).toThrow('Source supervision retirement unavailable.');
  expect(() => retireSourceSupervision({ cwd: root })).toThrow('Source supervision retirement unavailable.');
  expect(inventory(registry)).toEqual(before);
  expect(fs.existsSync(path.join(common, 'delivery-supervision-retired-v1'))).toBe(false);
}, 25000);

test('qualified full-store fixture preserves two real terminal chains but two reclaimed slots cannot spend the protected tail', async () => {
  const { common, registry, ids, archive } = await fullFixture();
  const old = selected.map(id => inventory(path.join(registry, id)));
  const memberInodes = selected.map(id => fs.statSync(path.join(registry, id)).ino);
  const protectedBefore = inventory(registry).filter(item => ids.includes(item.path.split('/')[0]));
  const locator = retainedLocator(common, selected[0]), originalLocator = fs.readFileSync(locator);
  const writer = legacyArchiveFixtureWriter(repository), planned = writer.plan(selected);
  const lease = acquireSourceSupervisionAdmission(root, 'maintenance');
  try { expect(writer.apply(lease, planned).retiredIds).toEqual(selected); }
  finally { lease.release(); }
  expect(fs.readdirSync(registry)).toHaveLength(270);
  selected.forEach((id, i) => {
    expect(inventory(path.join(archive, id))).toEqual(old[i]);
    expect(fs.statSync(path.join(archive, id)).ino).toBe(memberInodes[i]);
  });
  expect(inventory(registry)).toEqual(protectedBefore);
  expect(readSourceSupervisionRetirementView(common).retiredIds).toEqual(selected);
  expect(() => assertSourceSupervisionCapacity(root, selected[0])).toThrow('Source supervision admission unavailable.');
  expect(observePushLocator({ cwd: root, file: locator })).toMatchObject({ authority: false, readOnly: true,
    releaseHandoffBlocked: true, resume: { state: 'unknown', operationId: null } });
  expect(fs.readFileSync(locator)).toEqual(originalLocator);
  const fork = jest.fn();
  expect(await operation('source', { cwd: root }, 'pr', { fork })).toMatchObject({ ok: false,
    cleanup: 'unstarted', error: { code: 'SOURCE_RUNWAY_INSUFFICIENT' } });
  expect(fork).not.toHaveBeenCalled();
  expect(fs.readdirSync(registry)).toHaveLength(270);
  expect(inventory(registry).filter(item => ids.includes(item.path.split('/')[0]))).toEqual(protectedBefore);
  expect(readSourceSupervisionRetirementView(common).retiredIds).toEqual(selected);
  expect(() => writer.plan(selected)).toThrow();
  fs.appendFileSync(path.join(archive, selected[0], 'head.json'), ' ');
  expect(() => readSourceSupervisionRetirementView(common)).toThrow('Source supervision retirement evidence unavailable.');
}, 25000);

test('historically retired IDs stay excluded from pre-write runway even without a writer marker', async () => {
  const fullSize = 256;
  const { common, registry, archive } = await fullFixture(fullSize);
  expect(fs.readdirSync(registry)).toHaveLength(fullSize);
  const writer = legacyArchiveFixtureWriter(repository, { fullSize }), plan = writer.plan(selected);
  const maintenance = acquireSourceSupervisionAdmission(root, 'maintenance', 'e'.repeat(32));
  try { writer.apply(maintenance, plan); } finally { maintenance.release(); }

  const view = readSourceSupervisionRetirementView(common);
  expect(view.retiredIds).toEqual(selected);
  expect(fs.readdirSync(registry)).toHaveLength(254);
  const liveBefore = inventory(registry), archiveBefore = inventory(archive);
  const availableId = 'c'.repeat(32), otherId = 'd'.repeat(32);
  for (const retiredId of view.retiredIds) {
    const check = nativePublicationRunway(common, retiredId);
    expect(check).toThrow('Source supervision admission unavailable.');
  }
  expect(nativePublicationRunway(common, availableId)()).toBe(18);
  const other = acquireSourceSupervisionAdmission(root, 'source', otherId);
  try {
    const reserved = nativePublicationRunway(common, otherId);
    expect(reserved).toThrow('Source supervision admission unavailable.');
    expect(nativePublicationRunway(common, availableId)()).toBe(17);
    expect(fs.existsSync(path.join(registry, otherId))).toBe(false);
  } finally { other.release(); }
  expect(nativePublicationRunway(common, availableId)()).toBe(18);
  expect(fs.existsSync(path.join(registry, availableId))).toBe(false);
  expect(inventory(registry)).toEqual(liveBefore);
  expect(inventory(archive)).toEqual(archiveBefore);
  expect(readSourceSupervisionRetirementView(common)).toEqual(view);
}, 25000);

test('four native slots admit a real fixture PR and merge in both stores and preserve the tail', async () => {
  const common = path.join(root, '.git'), registry = path.join(common, 'delivery-supervision-v1');
  fs.mkdirSync(registry, { mode: 0o700 });
  const sentinels = Array.from({ length: NATIVE_LIMIT - 4 }, (_, i) => i.toString(16).padStart(32, '0'));
  for (const id of sentinels) {
    const dir = path.join(registry, id);
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.writeFileSync(path.join(dir, 'fixture-sentinel'), id, { mode: 0o600 });
  }
  const preserved = inventory(registry);
  expect(await operation('source', { cwd: root }, 'pr', { fork: forkFixtureDelivery })).toMatchObject({ ok: true, created: true });
  expect(await operation('source', { cwd: root }, 'merge', { fork: forkFixtureDelivery })).toMatchObject({ ok: true, merged: true });
  expect(fs.readdirSync(registry)).toHaveLength(270);
  expect(inventory(registry).filter(item => sentinels.includes(item.path.split('/')[0]))).toEqual(preserved);
  const journal = createSourceJournal({ cwd: root });
  expect(journal.status().map(row => [row.kind, row.outcome, row.cleanupState]).sort()).toEqual([
    ['merge', 'verified', 'released'], ['pr', 'verified', 'released']
  ]);
  expect(journal.capacitySnapshot()).toMatchObject({ operations: 2, limit: 256, pending: 0 });
  const fork = jest.fn();
  expect(await operation('source', { cwd: root }, 'merge', { fork })).toMatchObject({ ok: false,
    cleanup: 'unstarted', error: { code: 'SOURCE_RUNWAY_INSUFFICIENT' } });
  expect(fork).not.toHaveBeenCalled();
  expect(fs.readdirSync(registry)).toHaveLength(270);
}, 25000);

test.each(['collision', 'after-rename', 'between-records'])('uncertain %s preserves intent and blocks fresh admission', async interruption => {
  const { common, registry, archive } = await fullFixture();
  const first = path.join(archive, selected[0]), marker = path.join(first, 'collision');
  const fault = () => {
    if (fs.existsSync(path.join(archive, 'intent.json')) && interruption === 'collision' && !fs.existsSync(first)) {
      fs.mkdirSync(first, { mode: 0o700 });
      fs.writeFileSync(marker, 'unrelated', { mode: 0o600 });
    }
    if (interruption === 'between-records' && fs.existsSync(`${first}.moved.json`)) {
      throw new Error('Fixture stops after the first durable move.');
    }
  };
  const writer = legacyArchiveFixtureWriter(repository), plan = writer.plan(selected);
  const lease = acquireSourceSupervisionAdmission(root, 'maintenance');
  const lateId = 'c'.repeat(32);
  let latePublication;
  const fsync = fs.fsyncSync;
  const cut = interruption === 'after-rename' ? jest.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
    if (fs.existsSync(first) && fs.readlinkSync(`/proc/self/fd/${fd}`) === registry) {
      throw new Error('Fixture stops after the kernel rename but before the parent fsync.');
    }
    return fsync(fd);
  }) : null;
  try {
    expect(() => writer.apply(lease, plan, fault)).toThrow();
    if (interruption === 'between-records') {
      // A partial move is not usable runway: even a direct recorder must leave the vacancy alone.
      latePublication = await recordedUnbound(root, lateId).then(() => 'published', error => error.message);
    }
  } finally { cut?.mockRestore(); lease.release(); }
  expect(latePublication).toBe(interruption === 'between-records' ? 'Fixture native recorder did not close normally.' : undefined);
  expect(fs.existsSync(path.join(registry, lateId))).toBe(false);
  expect(fs.readdirSync(registry)).toHaveLength(interruption === 'collision' ? NATIVE_LIMIT : NATIVE_LIMIT - 1);
  expect(fs.existsSync(path.join(archive, 'intent.json'))).toBe(true);
  expect(fs.existsSync(path.join(archive, 'complete.json'))).toBe(false);
  expect(fs.existsSync(path.join(registry, selected[1]))).toBe(true);
  if (interruption === 'collision') {
    expect(fs.readFileSync(marker, 'utf8')).toBe('unrelated');
    expect(fs.existsSync(path.join(registry, selected[0]))).toBe(true);
  } else {
    expect(fs.existsSync(path.join(registry, selected[0]))).toBe(false);
    expect(fs.existsSync(path.join(first, 'registry.json'))).toBe(true);
    expect(fs.existsSync(`${first}.moved.json`)).toBe(interruption === 'between-records');
  }
  expect(() => readSourceSupervisionRetirementView(common)).toThrow();
  const fork = jest.fn();
  expect(await operation('source', { cwd: root }, 'pr', { fork })).toMatchObject({ ok: false });
  expect(fork).not.toHaveBeenCalled();
}, 25000);

test('bound or changed chains cannot become retirement candidates', async () => {
  const { registry } = await fullFixture();
  const first = path.join(registry, selected[0]), second = path.join(registry, selected[1]);
  expect(inspectUnboundTerminalEvidence(root, selected[0]).owner.pid).toBeGreaterThan(1);
  fs.writeFileSync(path.join(first, 'binding.json'), '{}', { mode: 0o600 });
  fs.appendFileSync(path.join(second, '1.json'), ' ');
  for (const id of selected) expect(() => inspectUnboundTerminalEvidence(root, id)).toThrow();
}, 25000);

test('absent archive view is read-only and empty', () => {
  const common = path.join(root, '.git');
  const before = fs.readdirSync(common).sort();
  expect(readSourceSupervisionRetirementView(common)).toEqual({ token: null, retiredIds: [] });
  expect(fs.readdirSync(common).sort()).toEqual(before);
});

test('a similarly shaped handle cannot grant access to the v1 archive fixture producer', () => {
  const common = path.join(root, '.git');
  const before = fs.readdirSync(common);
  expect(() => legacyArchiveFixtureWriter({ cwd: root, common, verify: () => common })).toThrow('Unowned');
  expect(fs.readdirSync(common)).toEqual(before);
});

test('an incomplete archive is fail-closed', () => {
  const archive = path.join(root, '.git/delivery-supervision-retired-v1');
  fs.mkdirSync(archive, { mode: 0o700 });
  expect(() => readSourceSupervisionRetirementView(path.join(root, '.git'))).toThrow();
});
