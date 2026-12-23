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

  function capture(plan, epochs) {
    const repairs = [];
    for (const id of plan?.repairIds || []) {
      if (typeof epochs?.[id] !== 'string' || plan.target[id].role === 'reference') continue;
      const p = paths(id);
      const r = intent(p);
      if (!r || r.target_authority.epoch !== epochs[id] || !isDeepStrictEqual(decode(r.expected_registry), plan.expected[id]) ||
          !isDeepStrictEqual(decode(r.target_registry), plan.target[id]) ||
          !isDeepStrictEqual(decode(r.expected_registry_default), descriptor(plan.topLevel.default_terrarium)) ||
          !isDeepStrictEqual(decode(r.target_registry_default), descriptor(plan.topLevel.target.default_terrarium)) ||
          hash(read(p.baselineJsonFile)) !== r.target_authority.hash) throw refuse();
      repairs.push({ terrariumId: id, intentSha256: registryRepairIntentSha256(r) });
    }
    return repairs;
  }

  function reconcile(lifecycle, receipt) {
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
      }, { fsImpl: fs, token, startupRecovery: true, isOwnerAlive: owner => {
        try {
          const stat = fs.readFileSync(`/proc/${owner.pid}/stat`, 'utf8');
          const ticks = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/)[19];
          return !/^\d+$/.test(ticks || '') || ticks === owner.start_ticks || stat.trim().split(' ')[21] === owner.start_ticks;
        } catch (error) {
          if (error.code !== 'ENOENT' || owner.pid <= 0) return true;
          try { process.kill(owner.pid, 0); } catch (probe) { return probe.code !== 'ESRCH'; }
          return true;
        }
      } });
    }
  }
  function finished(receipt) {
    registryRepairSetSha256(receipt.repairs);
    return receipt.repairs.every(item => !intent(paths(item.terrariumId)));
  }
  return { capture, reconcile, finished };
}

module.exports = { createOrdinaryCameraRepair };
