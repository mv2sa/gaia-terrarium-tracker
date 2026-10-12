'use strict';

const fs = require('fs');
const path = require('path');
const { canonicalJson } = require('./db-projection');
const { sha256Hex } = require('./pilot-component-cut');
const { readPrivateFile, assertStrictAncestors } = require('./pilot-file-security');
const { parseStrict } = require('./core-artifacts');
const { parsePilotPublicationsLogStrict } = require('./pilot-file-journal');
const { validateSourceAllocationRecord } = require('./pilot-source-allocation');

function pinnedBytes(file, links = null) {
  assertStrictAncestors(file);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const before = fs.fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.uid !== BigInt(process.getuid()) || (before.mode & 0o777n) !== 0o600n ||
        (links !== null && before.nlink !== BigInt(links)) || before.size > 50n * 1024n * 1024n) throw new Error('Unsafe recovery source allocation');
    const bytes = fs.readFileSync(fd);
    const after = fs.fstatSync(fd, { bigint: true });
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
        before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs || bytes.length !== Number(before.size)) throw new Error('Recovery source changed during pinned read');
    return { bytes, dev: String(before.dev), ino: String(before.ino), size: bytes.length, nlink: Number(before.nlink), sha256: sha256Hex(bytes) };
  } finally { fs.closeSync(fd); }
}

function sidecarState(roots) { return require('./pilot-file-continuity-reserved').readSidecar(roots); }

function assertOriginalAllocation(witness, target, plannedBytes) {
  if (!witness || witness.targetPath !== path.resolve(target) || typeof witness.linkPath !== 'string') {
    throw new Error('Native events written without verified original allocation witness');
  }
  try {
    const retained = pinnedBytes(witness.linkPath, 2);
    if (retained.dev !== witness.dev || retained.ino !== witness.ino || retained.sha256 !== witness.sha256) throw new Error('Original witness allocation mismatch');
  } catch (error) {
    throw new Error(`Native events written without verified original allocation witness: ${error.message}`);
  }
  const current = pinnedBytes(target, 2), retained = pinnedBytes(witness.linkPath, 2);
  if (current.dev !== witness.dev || current.ino !== witness.ino || retained.dev !== current.dev || retained.ino !== current.ino ||
      current.sha256 !== witness.sha256 || !current.bytes.equals(plannedBytes) || !current.bytes.equals(retained.bytes)) {
    throw new Error('Source integrity: original allocation or witness hash mismatch');
  }
  return { sourcePath: target, linkPath: witness.linkPath, dev: current.dev, ino: current.ino, size: current.size, sha256: current.sha256 };
}

function assertSidecarAllocation(roots, plan, bytes, { cleared = false } = {}) {
  const witness = cleared ? plan.sidecarWitness : plan.reservedSidecarWitness || plan.sidecarWitness;
  const version = plan.plannedVersion || String(BigInt(plan.predecessorCustody.version) + 1n);
  if (!witness || witness.transactionId !== plan.transactionId || witness.role !== 'reservations' || witness.version !== version) {
    throw new Error('Original native sidecar allocation witness is missing or belongs to another operation');
  }
  return assertOriginalAllocation(witness, require('./pilot-file-continuity').reservationsPath(roots), Buffer.from(bytes, 'base64'));
}

function expectedReservedIntent(plan) {
  return { transactionId: plan.transactionId, kind: 'continuity_reserved_publish', root: 'N',
    path: 'keeper-continuity/events.json', state: 'PREPARED', requestDigest: plan.requestDigest };
}

function assertReservedIntents(journalRoot, plan) {
  const entries = require('./pilot-file-journal').listPreparedIntents(path.join(journalRoot, 'intents'));
  const expected = expectedReservedIntent(plan);
  for (const entry of entries) {
    if (!plan.plannedEvents || entry.file !== `${plan.transactionId}.json` || !entry.intent ||
        canonicalJson(entry.intent) !== canonicalJson(expected)) {
      throw new Error('Unrelated pending intent requires explicit recovery: exact owned intent mismatch');
    }
  }
  return entries.length;
}

function journalPrefix(journalRoot, cursor) {
  const file = path.join(journalRoot, 'publications/publications.jsonl');
  const raw = readPrivateFile(file);
  const parsed = parsePilotPublicationsLogStrict(file);
  if (parsed.lastSequence !== cursor.sequence || parsed.lastDigest !== cursor.digest) throw new Error('Source file cursor differs from sealed predecessor');
  return { size: raw.length, sha256: sha256Hex(raw), sequence: cursor.sequence, digest: cursor.digest };
}

function assertJournalFloor(journalRoot, floor, publication = null) {
  if (!floor) throw new Error('Protected file-publication floor is missing');
  const file = path.join(journalRoot, 'publications/publications.jsonl');
  const raw = readPrivateFile(file);
  if (raw.length < floor.size || sha256Hex(raw.subarray(0, floor.size)) !== floor.sha256) throw new Error('Source journal prefix differs from protected floor');
  const parsed = parsePilotPublicationsLogStrict(file);
  if (raw.length === floor.size) {
    if (parsed.lastSequence !== floor.sequence || parsed.lastDigest !== floor.digest) throw new Error('Source journal floor mismatch');
    return false;
  }
  const owned = publication && parsed.publicationsMap.get(publication.sequence);
  if (!owned || canonicalJson(owned) !== canonicalJson(publication) ||
      parsed.lastSequence !== publication.sequence || parsed.lastDigest !== publication.digest ||
      publication.sequence !== String(BigInt(floor.sequence) + 1n) || publication.parentDigest !== floor.digest) {
    throw new Error('Source journal contains an unauthorized extra tail');
  }
  return true;
}

function snapshotFiles(payload, expected, { pending = false } = {}) {
  const selected = [];
  const expectedByKey = new Map(expected.map(file => [`${file.root}:${file.path}`, file]));
  function walk(root, directory, relative = '') {
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700) throw new Error('Unsafe recovery source directory');
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const rel = relative ? `${relative}/${entry.name}` : entry.name;
      if (!relative && entry.name === '.bw-research-incarnation') {
        if (pinnedBytes(path.join(directory, entry.name)).bytes.toString('utf8') !== payload.rootIncarnations[root]) throw new Error('Source incarnation differs');
        continue;
      }
      if (root === 'N' && rel === 'keeper-continuity/reservations.json') continue;
      if (root === 'N' && rel === 'keeper-continuity/events.json.mutation-lock') continue;
      if (root === 'N' && rel === `${payload.terrariumId}/observations/.locks`) continue;
      if (entry.isDirectory()) { walk(root, path.join(directory, entry.name), rel); continue; }
      const key = `${root}:${rel}`, baseline = expectedByKey.get(key);
      if (root === 'N' && rel === 'keeper-continuity/events.json' && pending) continue;
      if (!baseline || !entry.isFile()) throw new Error('Unrelated source entry appeared during recovery');
      const actual = pinnedBytes(path.join(directory, entry.name));
      const checkpoint = path.join(payload.journalRoot, 'state', `${root}_${Buffer.from(rel).toString('hex')}.json`);
      const checkpointSha256 = baseline.checkpointSha256 !== null ? sha256Hex(readPrivateFile(checkpoint)) : null;
      if (actual.size !== baseline.rawSize || actual.sha256 !== baseline.rawSha256 || checkpointSha256 !== baseline.checkpointSha256) throw new Error('Unrelated source file or checkpoint mismatch');
      selected.push(key); expectedByKey.delete(key);
    }
  }
  for (const root of ['N', 'T', 'R']) walk(root, payload.roots[root]);
  if (pending) expectedByKey.delete('N:keeper-continuity/events.json');
  if (expectedByKey.size) throw new Error('Unrelated source file disappeared during recovery');
  return selected;
}

function assertDatabaseFloor(db, basis) {
  const { createPilotLedger } = require('./pilot-ledger');
  const { foldAndCompareBootstrapTables } = require('./pilot-component-bootstrap-fold');
  const seed = parseStrict(readPrivateFile(path.join(basis.resolved, 'retained/objects/seed/seed-descriptor.json')));
  db.pragma('synchronous = FULL');
  const ledger = createPilotLedger({ db, epoch: basis.enrollment.epoch, writers: basis.enrollment.allowedWriters });
  db.exec('BEGIN');
  try {
    if (canonicalJson(ledger.cursor()) !== canonicalJson(basis.c1Head.authorityThrough)) throw new Error('Source database cursor has drifted from C1 baseline');
    const transactions = ledger.readRange({ after: seed.dbCursor, through: basis.c1Head.authorityThrough });
    foldAndCompareBootstrapTables({ db, seedData: seed, allTransactions: transactions });
    if (basis.plan.databaseStateHash !== databaseStateHash(db)) throw new Error('Protected whole-table source state differs');
  } catch (error) {
    throw new Error(`Source database table hash mismatch (tampered): ${error.message}`);
  } finally { db.exec('ROLLBACK'); }
}

function databaseStateHash(db) {
  const { SPEC } = require('../../../lib/sensor-authority-dla/source-spec');
  const hashes = Object.keys(SPEC.tables).sort().map(table => {
    const descriptor = SPEC.tables[table];
    const rows = db.prepare(`SELECT ${descriptor.source_rowid_column ? 'rowid AS __physical_rowid,' : ''}* FROM ${table} ORDER BY ${descriptor.orderBy}`).safeIntegers(true).all();
    const encoded = rows.map(row => Object.fromEntries(Object.entries(row).map(([key, value]) => [key,
      Buffer.isBuffer(value) ? ['blob', value.toString('base64')] : typeof value === 'bigint' ? ['integer', value.toString()] :
        typeof value === 'number' ? ['real', Object.is(value, -0) ? '-0' : String(value)] : [value === null ? 'null' : 'text', value]])));
    return [table, sha256Hex(canonicalJson(encoded))];
  });
  return sha256Hex(canonicalJson(hashes));
}

function validateRecoverySource(basis, plan) {
  validateSourceAllocationRecord({ allocationRecord: basis.allocationRecord });
  if (!plan?.fileFloor || canonicalJson(plan.dbFloor) !== canonicalJson(basis.c1Head.authorityThrough)) throw new Error('Protected recovery cursor floors are missing or inconsistent');
  snapshotFiles(basis.enrollment, basis.c1Head.sealedFileState, { pending: true });
  assertJournalFloor(basis.enrollment.journalRoot, plan.fileFloor, plan.immutablePublication);
}

module.exports = { pinnedBytes, sidecarState, assertOriginalAllocation, journalPrefix,
  assertJournalFloor, snapshotFiles, assertDatabaseFloor, databaseStateHash, validateRecoverySource,
  assertSidecarAllocation, expectedReservedIntent, assertReservedIntents };
