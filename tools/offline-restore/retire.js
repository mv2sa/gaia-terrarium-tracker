'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { check, same, stat, identity, directory, names, read, parse, fingerprint, inventory, fileAt, MiB } = require('./files');
const { prepare } = require('./plan');

const indexName = 'operation.json';
const limit = 48 * MiB;

function sync(file, dir = true) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW |
    fs.constants.O_NONBLOCK | (dir ? fs.constants.O_DIRECTORY : 0));
  try { fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
}

function locate(boundary) {
  const { evidence } = boundary;
  let ready;
  const attempts = new Set();
  const entries = names(evidence, 100);
  for (const name of entries) {
    const dir = path.join(evidence, name);
    const anchor = directory(dir);
    const building = /^building-([0-9a-f]{64})-[0-9a-f-]{36}$/.exec(name);
    if (building) {
      for (const leaf of names(dir)) {
        check(leaf === indexName || /^backup-\d+$/.test(leaf));
        const info = identity(stat(path.join(dir, leaf)));
        check(info.mode === 0o600 && info.size !== undefined);
      }
      attempts.add(building[1]);
      continue;
    }
    const found = /^(pending|retired)-([0-9a-f]{64})$/.exec(name);
    check(found && !ready);
    const { bytes, info } = read(path.join(dir, indexName), limit);
    check(info.mode === 0o600 && fingerprint([anchor, info]) === found[2]);
    const saved = parse(bytes);
    same(saved.plan.seal, boundary.seal);
    check(saved.plan.operation === boundary.config.operation && saved.plan.version === 1);
    ready = { ...saved, dir, terminal: found[1] === 'retired', seal: found[2] };
  }
  check(ready || entries.length < 100);
  return { attempts, ready };
}

function assertScope(boundary, plan) {
  const { config } = boundary;
  same(plan.seal, boundary.seal);
  check(plan.operation === config.operation && plan.kind === config.origin.kind && plan.version === 1);
  same(plan.reviewRows.map(row => row.id), config.enclosures);
  const files = new Map(plan.files);
  const moves = [];
  for (const registered of [false, true]) {
    for (const row of plan.reviewRows) {
      check(row.repair === Object.hasOwn(config.repairs, row.id));
      if (row.registered === registered && row.repair) {
        const key = `notes/${row.id}/enclosure_baseline.json.restore-repair-journals/${row.id}.json`;
        check(files.get(key).sha256 === config.repairs[row.id]);
        moves.push(key);
      }
    }
  }
  if (plan.kind === 'staged') {
    const job = plan.moves.at(-3);
    check(/^stage\/restore-job-[a-f0-9-]{36}\.json$/.test(job) &&
      job === `stage/restore-job-${config.origin.jobId}.json` && files.get(job).sha256 === config.origin.job);
    const upload = job.slice(0, -5) + '.upload';
    check(files.get(upload).sha256 === config.origin.archive && files.get('stage/restore.lock').sha256 === config.origin.lock);
    moves.push(job, upload, 'stage/restore.lock');
  }
  same(plan.moves, moves);
}

function guard(boundary, plan, approved) {
  boundary.verify();
  same(boundary.approval(), approved);
  same(plan.seal, boundary.seal);
}

function rename(source, target) {
  // Both parents are private, pinned, on the same unaliased filesystem.
  // Only this foreground process may write between the check and rename.
  check(!stat(target));
  fs.renameSync(source, target);
  sync(path.dirname(target));
  if (path.dirname(target) !== path.dirname(source)) sync(path.dirname(source));
}

function save(boundary, plan, approved) {
  const { roots, evidence } = boundary;
  const input = new Map(plan.files);
  const dir = path.join(evidence, `building-${approved.plan}-${randomUUID()}`);
  const checkBoundary = () => guard(boundary, plan, approved);
  checkBoundary();
  fs.mkdirSync(dir, { mode: 0o700 });
  const anchor = directory(dir);
  const backups = [];
  for (const [i, key] of plan.moves.entries()) {
    const file = fileAt(roots, key);
    const expected = input.get(key);
    const copy = path.join(dir, `backup-${i}`);
    checkBoundary();
    same(directory(dir), anchor);
    same(read(file, expected.size, false).info, expected);
    check(expected.mode === 0o600);
    fs.copyFileSync(file, copy, fs.constants.COPYFILE_EXCL);
    sync(copy, false);
    const { info } = read(copy, expected.size, false);
    check(info.mode === 0o600 && info.sha256 === expected.sha256);
    backups.push(info);
  }
  const bytes = Buffer.from(JSON.stringify({ plan, approved, backups }));
  check(bytes.length <= limit);
  // An oversized or otherwise unreplayable index must never be published.
  same(parse(bytes), { plan, approved, backups });
  const file = path.join(dir, indexName);
  checkBoundary();
  fs.writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
  sync(file, false);
  const stamp = fingerprint([anchor, read(file, limit, false).info]);
  sync(dir);
  sync(evidence);
  checkBoundary();
  same(inventory(roots), input);
  rename(dir, path.join(evidence, `pending-${stamp}`));
}

function verifyCopy(dir, i, expected) {
  const copy = path.join(dir, `backup-${i}`);
  same(read(copy, expected.size, false).info, expected);
}

function verifyOriginal(target, expected) {
  const actual = read(target, expected.size, false).info;
  // rename changes inode ctime. All other identity, content and permission
  // fields must still describe the exact original, including birth time.
  same(actual, { ...expected, changed: actual.changed });
}

// Each rename is its own durable progress record. A retry accepts only a
// contiguous prefix, with exactly one original at either location per step.
function reconcile(boundary, ready) {
  const { dir, plan, backups, terminal } = ready;
  const expected = new Map(plan.files);
  const leaves = [indexName];
  let progress = 0;
  check(backups.length === plan.moves.length);
  for (const [i, key] of plan.moves.entries()) {
    leaves.push(`backup-${i}`);
    const original = expected.get(key);
    check(original.mode === 0o600 && backups[i].mode === 0o600 &&
      original.sha256 === backups[i].sha256 && original.size === backups[i].size);
    verifyCopy(dir, i, backups[i]);
    const moved = path.join(dir, `original-${i}`);
    if (stat(moved)) {
      check(i === progress++);
      verifyOriginal(moved, original);
      leaves.push(`original-${i}`);
      expected.delete(key);
    }
  }
  same(names(dir), leaves.sort());
  same(inventory(boundary.roots), expected);
  check(!terminal || progress === plan.moves.length);
  return progress;
}

function ownerDecision(plan, hash) {
  return {
    operation: plan.operation, plan: hash, decision: 'retire-unfinished-restore',
    validated: plan.reviewRows.map(({ id, registration, baseline, files }) => ({ id, registration, baseline, files }))
  };
}

async function inspect(boundary) {
  const { ready, attempts } = locate(boundary);
  const plan = ready ? ready.plan : await prepare(boundary);
  assertScope(boundary, plan);
  const hash = fingerprint(plan);
  check(!attempts.size || (attempts.size === 1 && attempts.has(hash)));
  if (ready) {
    const approved = ownerDecision(plan, hash);
    same(ready.approved, approved);
    guard(boundary, plan, approved);
    reconcile(boundary, ready);
  }
  return { plan, hash, terminal: Boolean(ready?.terminal), prepared: Boolean(ready) };
}

function retire(boundary, candidate) {
  const { roots, evidence } = boundary;
  const { plan, hash } = candidate;
  const approved = ownerDecision(plan, hash);
  const checkBoundary = () => guard(boundary, plan, approved);
  checkBoundary();
  if (!candidate.prepared) save(boundary, plan, approved);
  const ready = locate(boundary).ready;
  const assertEvidence = () => {
    checkBoundary();
    const actual = locate(boundary).ready;
    check(actual.seal === ready.seal && actual.dir === ready.dir);
    same(actual.approved, approved);
    same(actual.plan, plan);
  };
  assertEvidence();
  const start = reconcile(boundary, ready);
  // A failed directory sync can leave the preceding rename visible. Establish
  // durability again before using that prefix, even for a terminal retry.
  sync(evidence);
  sync(ready.dir);
  const files = new Map(plan.files);
  for (let i = 0; i < start; i++) sync(path.dirname(fileAt(roots, plan.moves[i])));
  if (ready.terminal) return;
  for (let i = start; i < plan.moves.length; i++) {
    const key = plan.moves[i];
    if (plan.kind === 'staged') same(read(fileAt(roots, 'stage/restore.lock'), 4096).info, files.get('stage/restore.lock'));
    if (key === 'stage/restore.lock') check(reconcile(boundary, ready) === i);
    const original = fileAt(roots, key);
    const expected = files.get(key);
    verifyCopy(ready.dir, i, ready.backups[i]);
    assertEvidence();
    same(identity(stat(path.dirname(original))), files.get(path.dirname(key)));
    same(read(original, expected.size, false).info, expected);
    const target = path.join(ready.dir, `original-${i}`);
    rename(original, target);
    verifyOriginal(target, expected);
  }
  check(reconcile(boundary, ready) === plan.moves.length);
  assertEvidence();
  rename(ready.dir, path.join(evidence, `retired-${ready.seal}`));
  const final = locate(boundary).ready;
  check(final.terminal && final.seal === ready.seal);
  reconcile(boundary, final);
  checkBoundary();
}

module.exports = { inspect, retire };
