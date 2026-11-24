'use strict';

const path = require('path');
const crypto = require('crypto');
const { verifyOwnedCommon } = require('./source-history-isolation');
const { trustedDirectory, readPrivateRegularFile } = require('./admin-store-private');
const { LIVE, ARCHIVE, CAPACITY, ID, JSON_LIMIT, absent, readNames } = require('./source-supervision-retirement-view');
const ADMISSION = 'delivery-supervision-admission-v1';
const fail = () => { throw new Error('Source history adoption unavailable.'); };
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const identity = stat => [stat.dev, stat.ino, stat.mode, stat.uid];

function assertIdleAdmission(common) {
  const root = path.join(common, ADMISSION);
  if (absent(root)) return;
  trustedDirectory(root, { privateMode: true });
  const names = readNames(root, 1);
  if (names.length === 0) return;
  if (names[0] !== 'writers') fail();
  const writers = path.join(root, 'writers');
  trustedDirectory(writers, { privateMode: true });
  if (readNames(writers, 1).length !== 0) fail();
}

function snapshotNativeRecord(root, requestId, inodes) {
  const directory = path.join(root, requestId);
  const options = { privateMode: true, inodeMap: inodes };
  const stat = trustedDirectory(directory, options);
  const names = readNames(directory, 132);
  // An empty directory provides count-only fixture pressure, not evidence.
  if (!names.length) return { requestId, identity: identity(stat), files: [], unbound: false };
  const read = name => {
    const { bytes, text, stat: leaf } = readPrivateRegularFile(path.join(directory, name), { maxBytes: JSON_LIMIT, inodeMap: inodes });
    const value = JSON.parse(text);
    if (text !== JSON.stringify(value) || leaf.dev !== stat.dev) fail();
    return { value, pin: [name, ...identity(leaf), leaf.ctimeMs, leaf.mtimeMs, crypto.createHash('sha256').update(bytes).digest('hex')] };
  };
  const { value: head, pin: headPin } = read('head.json');
  if (head?.version !== 1 || !Number.isSafeInteger(head.sequence) || head.sequence < 1 || head.sequence > 128) fail();
  const bound = names.includes('binding.json') || names.includes('seal.json');
  const expected = ['registry.json', 'head.json', ...Array.from({ length: head.sequence }, (_, i) => `${i + 1}.json`),
    ...(bound ? ['binding.json', 'seal.json'] : [])].sort();
  if (!equal(names, expected)) fail();
  const files = names.map(name => name === 'head.json' ? headPin : read(name).pin);
  if (!equal(readNames(directory, 132), names)) fail();
  trustedDirectory(directory, options);
  return { requestId, identity: identity(stat), files, unbound: !bound };
}

function canonicalNative(common, cwd, selected = []) {
  const root = path.join(common, LIVE), inodes = new Map();
  const options = { privateMode: true, inodeMap: inodes };
  const stat = trustedDirectory(root, options), names = readNames(root, CAPACITY);
  if (!names.length || names.some(name => !ID.test(name))) fail();
  const members = names.map(name => snapshotNativeRecord(root, name, inodes));
  const { inspectUnboundTerminalEvidence } = require('./source-supervision-evidence');
  // Other records are pinned, not declared eligible by this observation.
  const proofs = selected.length ? selected.map(requestId => {
    const member = members.find(item => item.requestId === requestId);
    if (!member?.unbound) fail();
    return inspectUnboundTerminalEvidence(cwd, requestId);
  }) : null;
  const eligible = selected.length ? members.find(member => member.unbound) : members.find(member => {
    if (!member.unbound) return false;
    try { inspectUnboundTerminalEvidence(cwd, member.requestId); return true; } catch (_) { return false; }
  });
  if (!eligible || !equal(readNames(root, CAPACITY), names)) fail();
  const after = trustedDirectory(root, options);
  if (stat.ctimeMs !== after.ctimeMs || stat.mtimeMs !== after.mtimeMs) fail();
  return { identity: identity(stat), members, observedTerminal: eligible.requestId, ...(proofs ? { proofs } : {}) };
}

function references(view) {
  // Include standalone IDs in every validated journal record and path, including
  // references in committed recovery plans that need not have a live ledger row.
  const encoded = JSON.stringify([view.names, view.operations, view.observations, view.recoveries]);
  return [...new Set(encoded.match(/(?<![a-f0-9])[a-f0-9]{32}(?![a-f0-9])/g) || [])].sort();
}

function journalPin(common, view) {
  const operations = trustedDirectory(path.join(common, 'delivery-source-v1', 'operations'), { privateMode: true });
  return [view.registry.dev, view.registry.ino, identity(operations), view.fingerprint];
}

function assertCohortDisjoint(view, proofs) {
  for (const { requestId, owner } of proofs || []) {
    const matches = other => other?.pid === owner.pid && other.boot === owner.bootId && other.ticks === owner.start;
    if (view.operations.some(({ operation }) => matches(operation.owner)) ||
        view.observations.some(({ value }) => matches(value.owner)) ||
        view.recoveries.some(({ value }) => value.claim.requestId === requestId ||
          value.plan.nativeProof.requestId === requestId || matches(value.claim.owner))) fail();
  }
}

function openNativeHistoryInspection(handle) {
  const plans = new WeakMap();
  const verify = () => {
    let common;
    try { common = handle?.common; verifyOwnedCommon(handle, common); } catch (_) { fail(); }
    return common;
  };
  const journalFor = common => require('./source-journal').createSourceJournal({ cwd: handle.cwd, commonDir: common });
  function plan(options) {
    let selected = [];
    if (options !== undefined) {
      if (!options || Object.getPrototypeOf(options) !== Object.prototype ||
          !equal(Object.keys(options), ['legacyRequestIds']) || !Array.isArray(options.legacyRequestIds) ||
          options.legacyRequestIds.length !== 4 ||
          options.legacyRequestIds.some(id => typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id)) ||
          new Set(options.legacyRequestIds).size !== 4) fail();
      selected = [...options.legacyRequestIds].sort();
    }
    const common = verify();
    if (['delivery-source-history-v2', 'delivery-source-history-v2-adoption.json', ARCHIVE]
      .some(name => !absent(path.join(common, name)))) fail();
    assertIdleAdmission(common);
    const state = journalFor(common).inspectNativeOnlyHistoryCandidates(view => {
      const native = canonicalNative(common, handle.cwd, selected);
      assertCohortDisjoint(view, native.proofs);
      return { common, native, journal: journalPin(common, view) };
    });
    assertIdleAdmission(common);
    const token = Object.freeze({});
    plans.set(token, state);
    return token;
  }
  function inspect(token, view) {
    const saved = plans.get(token);
    if (!saved || verify() !== saved.common) fail();
    if (!view || !Array.isArray(view.operations) || !Array.isArray(view.observations) ||
        !Array.isArray(view.recoveries)) fail();
    const current = canonicalNative(saved.common, handle.cwd,
      saved.native.proofs?.map(proof => proof.requestId) || []);
    if (!equal(current, saved.native) || !equal(journalPin(saved.common, view), saved.journal)) fail();
    assertCohortDisjoint(view, current.proofs);
    const occupied = new Set([...references(view), ...current.members.map(member => member.requestId)]
      .map(id => id.slice(0, 16)));
    return Object.freeze({ common: saved.common, native: current, journal: saved.journal, occupied });
  }
  function prefixes(inventory) {
    for (let attempt = 0; attempt < 32; attempt++) {
      const seed = crypto.randomBytes(7).toString('hex');
      const value = Object.freeze({ request: `01${seed}`, operation: `02${seed}` });
      if (!inventory.occupied.has(value.request) && !inventory.occupied.has(value.operation)) return value;
    }
    fail();
  }
  function assertUnpublished(common, lease) {
    if (verify() !== common || ['delivery-source-history-v2', 'delivery-source-history-v2-adoption.json',
      'delivery-supervision-retired-v1'].some(name => !absent(path.join(common, name)))) fail();
    if (!lease) { assertIdleAdmission(common); return; }
    require('./source-supervision-admission').assertSourceSupervisionAdmission(lease, handle.cwd, 'maintenance');
    const root = path.join(common, ADMISSION);
    if (absent(root)) return;
    trustedDirectory(root, { privateMode: true });
    const names = readNames(root, 2);
    if (names.some(name => !['maintenance', 'writers'].includes(name))) fail();
    if (names.includes('writers')) {
      const writers = path.join(root, 'writers');
      trustedDirectory(writers, { privateMode: true });
      if (readNames(writers, 1).length) fail();
    }
  }
  function verifyNative(common, expected) {
    if (verify() !== common || !expected || !Array.isArray(expected.proofs)) fail();
    const root = path.join(common, LIVE), inodes = new Map(), options = { privateMode: true, inodeMap: inodes };
    const stat = trustedDirectory(root, options), names = readNames(root, CAPACITY);
    if (!equal(identity(stat), expected.identity)) fail();
    const requestIds = expected.proofs.map(proof => proof.requestId);
    if (requestIds.some(requestId => !names.includes(requestId))) fail();
    const members = requestIds.map(requestId => snapshotNativeRecord(root, requestId, inodes));
    const { inspectUnboundTerminalEvidence } = require('./source-supervision-evidence');
    const proofs = requestIds.map(requestId => inspectUnboundTerminalEvidence(handle.cwd, requestId));
    if (!equal(members, expected.members.filter(member => requestIds.includes(member.requestId))) ||
        !equal(proofs, expected.proofs) || !equal(readNames(root, CAPACITY), names)) fail();
    trustedDirectory(root, options);
    return true;
  }
  return Object.freeze({ plan, inspect, prefixes, assertUnpublished, verifyNative });
}
module.exports = { openNativeHistoryInspection };
