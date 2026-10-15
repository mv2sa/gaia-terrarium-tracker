'use strict';

// Private metadata mechanics shared by the native weight and length append paths.
// A single pending key deliberately blocks the whole cohort; CURRENT remains
// ledger-qualified so each native history has an independent predecessor.

const WEIGHT_CURRENT_KEY = 'care-custody-current-v1';
const LENGTH_CURRENT_KEY = 'care-custody-current-length-v1';
const PENDING_KEY = 'care-custody-pending-v1';
const { createCareHistoryStore } = require('./pilot-care-history');

function currentKeyFor(family) {
  if (family === 'weight') return WEIGHT_CURRENT_KEY;
  if (family === 'length') return LENGTH_CURRENT_KEY;
  throw new TypeError('Native care ledger family is required');
}

function publicationKindFor(family) {
  if (family === 'weight') return 'care_append';
  if (family === 'length') return 'care_length_append';
  throw new TypeError('Native care ledger family is required');
}

function sanitize(record) {
  if (!record) return null;
  return Object.freeze({
    phase: record.phase,
    operationId: record.operationId,
    bytesWritten: Number.isSafeInteger(record.committedBytes) ? record.committedBytes : 0
  });
}

function readCustodyView(readMeta, inst, lengthEnabled) {
  const pending = sanitize(readMeta(inst, PENDING_KEY));
  if (!lengthEnabled) return Object.freeze({ current: sanitize(readMeta(inst, WEIGHT_CURRENT_KEY)), pending });
  return Object.freeze({
    current: Object.freeze({
      weight: sanitize(readMeta(inst, WEIGHT_CURRENT_KEY)),
      length: sanitize(readMeta(inst, LENGTH_CURRENT_KEY))
    }),
    pending
  });
}

function assertAllocationPairs(binding, refusal) {
  const owner = binding.cadenceOwner || binding;
  if (!owner.sourceAllocationRecord) throw refusal('BIND_ALLOCATION_MISSING');
  for (const family of Object.keys(owner.ledgers)) {
    const costs = owner.costs.ledgers?.[family];
    if (costs) costs.allocationPairValidations = (costs.allocationPairValidations || 0) + 1;
  }
  try {
    const allocations = require('./pilot-source-allocation');
    if (owner.sourceAllocationRecord.version === 2 || owner.sourceAllocationRecord.version === 3) {
      allocations.validateOrdinarySourceAllocationMembers({ allocationRecord: owner.sourceAllocationRecord });
    } else allocations.validateSourceAllocationRecord({ allocationRecord: owner.sourceAllocationRecord });
  } catch (error) {
    const detail = String(error.message || '');
    const family = Object.entries(owner.ledgers).find(([, ledger]) =>
      detail.includes(ledger.allocation.sourcePath) || detail.includes(ledger.allocation.linkPath))?.[0] || null;
    if (error.code === 'ENOENT' && family && detail.includes(owner.ledgers[family].allocation.sourcePath)) {
      throw refusal('SOURCE_MISSING', error.message);
    }
    const allocationReason = error.code === 'ENOENT' ? 'ALLOCATION_PAIR_MISSING'
      : error.code === 'NLINK_MISMATCH' ? 'ALLOCATION_NLINK_MISMATCH'
        : error.code === 'ALLOCATION_VALIDATION_FAILED' ? `ALLOCATION_${error.reason || 'VALIDATION_FAILED'}`
          : 'ALLOCATION_PAIR_UNSAFE';
    const refused = refusal('SOURCE_PAIR_UNSAFE', `${allocationReason}: ${error.message}`);
    refused.allocationReason = allocationReason;
    throw refused;
  }
  return true;
}

function createAuthorityState({ path, refusal, sha256Hex, custodyCosts } = {}) {
  const stores = new WeakMap();
  function readMeta(inst, key) {
    const row = inst.db.prepare('SELECT value FROM authority_meta WHERE key = ?').get(key);
    const costs = custodyCosts.get(inst);
    if (costs) {
      costs.currentReads.count += 1;
      if (row) costs.currentReads.bytes += Buffer.byteLength(row.value);
      const family = key === LENGTH_CURRENT_KEY ? 'length' : key === WEIGHT_CURRENT_KEY ? 'weight' : null;
      if (family && costs.ledgers?.[family]) {
        costs.ledgers[family].currentReads ||= { count: 0, bytes: 0 };
        costs.ledgers[family].currentReads.count += 1;
        if (row) costs.ledgers[family].currentReads.bytes += Buffer.byteLength(row.value);
      }
    }
    if (!row) return null;
    try { return JSON.parse(row.value); } catch (_) { throw refusal('CUSTODY_META_CORRUPT', key); }
  }
  function writeMeta(inst, key, value) {
    inst.db.prepare('INSERT OR REPLACE INTO authority_meta (key, value) VALUES (?, ?)').run(key, JSON.stringify(value));
    if (JSON.stringify(readMeta(inst, key)) !== JSON.stringify(value)) throw refusal('CUSTODY_META_READBACK', key);
    return value;
  }
  function historyFor(inst) {
    let store = stores.get(inst);
    if (!store) {
      store = createCareHistoryStore({ root: path.join(inst.authorityRoot, 'care-history') });
      stores.set(inst, store);
    }
    return store;
  }
  const scopeKeyFor = (terrariumId, ledgerPath) => `${terrariumId}__${sha256Hex(Buffer.from(ledgerPath, 'utf8'))}`;
  return Object.freeze({ readMeta, writeMeta, historyFor, scopeKeyFor });
}

function createLedgerCustody({ fs, refusal, custodyRefusal, sha256Hex, readMeta, pendingKey, verifyPublication } = {}) {
  function readSourceBytes(binding) {
    let before;
    try { before = fs.lstatSync(binding.ledgerPath, { bigint: true }); }
    catch (error) {
      if (error?.code === 'ENOENT') throw refusal('SOURCE_MISSING', binding.ledgerPath);
      throw error;
    }
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 2n || (before.mode & 0o777n) !== 0o600n ||
        String(before.dev) !== binding.allocation.dev || String(before.ino) !== binding.allocation.ino) {
      throw refusal('SOURCE_PAIR_UNSAFE');
    }
    const fd = fs.openSync(binding.ledgerPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const stat = fs.fstatSync(fd, { bigint: true });
      if (stat.dev !== before.dev || stat.ino !== before.ino) throw refusal('SOURCE_CHANGED_DURING_READ');
      const bytes = Buffer.from(fs.readFileSync(fd));
      addLedgerBytes(binding, 'sourceReads', bytes.length);
      return bytes;
    } finally { fs.closeSync(fd); }
  }

  function addLedgerBytes(binding, key, bytes) {
    binding.costs[key].count += 1;
    binding.costs[key].bytes += bytes;
    const costs = binding.costs.ledgers?.[binding.family];
    if (costs) {
      costs[key] ||= { count: 0, bytes: 0 };
      costs[key].count += 1;
      costs[key].bytes += bytes;
    }
  }

  function assertSourceEqualsChain(binding, chain) {
    const source = readSourceBytes(binding);
    if (source.length !== chain.totalSize) throw refusal('HISTORY_SOURCE_SIZE_MISMATCH', `${source.length}/${chain.totalSize}`);
    addLedgerBytes(binding, 'hashes', source.length);
    if (sha256Hex(source) !== chain.fullHash) throw refusal('HISTORY_SOURCE_HASH_MISMATCH');
    return true;
  }

  function assertLedgerHistoryMatchesCurrent(binding, owningPreferenceOperationId = null) {
    const current = readMeta(binding.inst, binding.currentKey);
    const pending = readMeta(binding.inst, pendingKey);
    if (pending && pending.operationId !== owningPreferenceOperationId) {
      throw custodyRefusal('PENDING_UNCERTAIN_APPEND', pending.operationId);
    }
    if (pending && (!['length_preference', 'weight_unit_preference'].includes(pending.workflow) ||
        !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(owningPreferenceOperationId || ''))) {
      throw custodyRefusal('PENDING_UNCERTAIN_APPEND', pending.operationId);
    }
    const chain = binding.store.verifyChain({ scopeKey: binding.scopeKey });
    const costs = binding.costs.ledgers?.[binding.family];
    if (costs) costs.chainVerifications = (costs.chainVerifications || 0) + 1;
    if (!chain) throw refusal('HISTORY_MISSING');
    const expected = current ? current.suffixIndex + 1 : 0;
    if (chain.suffixCount < expected) throw refusal('HISTORY_MISSING_SUFFIX', `${chain.suffixCount}/${expected}`);
    if (chain.suffixCount > expected) throw refusal('HISTORY_ORPHAN_SUFFIX', `${chain.suffixCount}/${expected}`);
    if (current && chain.tipChainHash !== current.tipHash) throw refusal('HISTORY_TIP_MISMATCH');
    const source = readSourceBytes(binding);
    if (source.length !== chain.totalSize) throw refusal('HISTORY_SOURCE_SIZE_MISMATCH', `${source.length}/${chain.totalSize}`);
    addLedgerBytes(binding, 'hashes', source.length);
    if (sha256Hex(source) !== chain.fullHash) throw refusal('HISTORY_SOURCE_HASH_MISMATCH');
    if (current?.publicationSequence) {
      verifyPublication(binding, { sequence: current.publicationSequence, digest: current.publicationDigest });
    }
    return { chain, current };
  }

  return Object.freeze({ readSourceBytes, assertSourceEqualsChain, assertLedgerHistoryMatchesCurrent });
}

module.exports = {
  WEIGHT_CURRENT_KEY, LENGTH_CURRENT_KEY, PENDING_KEY, currentKeyFor,
  publicationKindFor, sanitize, readCustodyView, assertAllocationPairs,
  createAuthorityState, createLedgerCustody
};
