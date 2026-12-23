'use strict';

const { createHash, randomBytes } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { withFileMutationLockSync, ownerInfo } = require('../fs-mutation-lock');
const { registryRepairIntentSha256, registryRepairSetSha256 } = require('./registry-publication-proof');

const hash = bytes => bytes === null ? null : createHash('sha256').update(bytes).digest('hex');
const refuse = () => Object.assign(new Error('Restore lifecycle publication requires verification.'), { code: 'LIFECYCLE_REPAIR_PENDING' });
const decode = part => part.bytes === null ? null : JSON.parse(Buffer.from(part.bytes, 'base64'));
const descriptor = part => part.exists ? { exists: true, value: part.value } : { exists: false };

// Capture only matching ordinary repair intents while the restore holds the
// baseline locks. A receipt cannot be used to mark a later unrelated repair.
function createOrdinaryCameraRepair({ fs, path, notesDir, registryFile, read, pattern }) {
  function paths(id) {
    if (typeof id !== 'string' || !pattern.test(id)) throw refuse();
    const root = path.join(notesDir, id);
    const baselineJsonFile = path.join(root, 'enclosure_baseline.json');
    const dir = `${baselineJsonFile}.restore-repair-journals`;
    return { terrariumId: id, baselineJsonFile, baselineFile: path.join(root, 'enclosure_baseline.txt'),
      root, dir, journal: path.join(dir, `${id}.json`) };
  }

  function intent(p) {
    for (const directory of [p.root, p.dir]) {
      try { if (!fs.lstatSync(directory).isDirectory()) throw refuse(); }
      catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    }
    const bytes = read(p.journal);
    if (!bytes) return null;
    const record = JSON.parse(bytes);
    if (record.version !== 2 || record.terrarium_id !== p.terrariumId) throw refuse();
    return record;
  }

  function assertPlan(r, id, plan, epochs) {
    if (!r || r.target_authority.epoch !== epochs[id] || !isDeepStrictEqual(decode(r.expected_registry), plan.expected[id]) ||
        !isDeepStrictEqual(decode(r.target_registry), plan.target[id]) ||
        !isDeepStrictEqual(decode(r.expected_registry_default), descriptor(plan.topLevel.default_terrarium)) ||
        !isDeepStrictEqual(decode(r.target_registry_default), descriptor(plan.topLevel.target.default_terrarium))) throw refuse();
  }

  function capture(plan, epochs) {
    const repairs = [];
    for (const id of plan?.repairIds || []) {
      if (typeof epochs?.[id] !== 'string' || plan.target[id].role === 'reference') continue;
      const p = paths(id);
      const r = intent(p);
      assertPlan(r, id, plan, epochs);
      if (hash(read(p.baselineJsonFile)) !== r.target_authority.hash) throw refuse();
      repairs.push({ terrariumId: id, intentSha256: registryRepairIntentSha256(r) });
    }
    return repairs;
  }

  function reconcile(lifecycle, receipt, isOwnerAlive) {
    if (!lifecycle || !receipt?.repairs?.length || hash(read(registryFile)) !== receipt.target) return;
    registryRepairSetSha256(receipt.repairs);
    for (const { terrariumId, intentSha256 } of receipt.repairs) {
      const p = paths(terrariumId);
      if (!intent(p)) continue;
      const lock = `${p.baselineJsonFile}.mutation-lock`;
      const token = randomBytes(24).toString('hex');
      const check = () => {
        const owner = ownerInfo(lock, fs);
        if (owner?.token !== token || !(Date.parse(owner.leaseUntil) > Date.now()) || hash(read(registryFile)) !== receipt.target) throw refuse();
      };
      withFileMutationLockSync(lock, () => {
        check();
        const record = intent(p);
        // A completed restore can crash just before retiring its marker.
        // An untouched later preimage belongs to normal lifecycle recovery.
        const current = hash(read(p.baselineJsonFile));
        if (record && registryRepairIntentSha256(record) !== intentSha256 && record.expected_authority.exists &&
            current === record.expected_authority.hash && current !== record.target_authority.hash) return;
        if (!record || registryRepairIntentSha256(record) !== intentSha256 ||
            current !== record.target_authority.hash) throw refuse();
        lifecycle.markRestorePublicationCompletedLocked(p, check);
        lifecycle.finalizeRestoreRepairLocked(p, { epoch: record.target_authority.epoch, assertBaselineLocksOwned: check });
      }, { fsImpl: fs, token, startupRecovery: true, isOwnerAlive });
    }
  }
  function finished(receipt) {
    registryRepairSetSha256(receipt.repairs);
    return receipt.repairs.every(item => !intent(paths(item.terrariumId)));
  }

  function pendingIntent(id, allowPreimage = false) {
    const p = paths(id);
    const record = intent(p);
    if (!record || record.publication_completed) return null;
    const current = hash(read(p.baselineJsonFile));
    if (current !== record.target_authority.hash && !(allowPreimage && current === record.expected_authority.hash)) return null;
    // Never skip a separate lifecycle operation or ambiguous repair set.
    if (fs.readdirSync(p.dir).filter(name => name.endsWith('.json')).length !== 1) throw refuse();
    try {
      if (fs.readdirSync(`${p.baselineJsonFile}.lifecycle-journals`).some(name => name.endsWith('.json'))) throw refuse();
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    return record;
  }
  function matchesPending(id, plan, epochs, allowPreimage) {
    if (!plan.repairIds.includes(id) || typeof epochs?.[id] !== 'string' || plan.target[id]?.role === 'reference') return false;
    const record = pendingIntent(id, allowPreimage);
    if (!record) return false;
    assertPlan(record, id, plan, epochs);
    return true;
  }
  function pendingAddition(id) {
    const record = pendingIntent(id);
    if (!record || record.expected_registry.exists || !record.target_registry.exists) return null;
    const row = decode(record.target_registry);
    return row?.id === id ? { row, defaultEntry: decode(record.target_registry_default) } : null;
  }
  function identity(id) {
    const p = paths(id);
    if (!intent(p)) return null;
    const stat = fs.lstatSync(p.journal, { bigint: true });
    return [stat.dev, stat.ino, stat.ctimeNs].join(':');
  }
  return { capture, reconcile, finished, matchesPending, pendingAddition, identity };
}

module.exports = { createOrdinaryCameraRepair };
