'use strict';

const { canonicalJson } = require('./db-projection');
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { readPinnedComponentComparisonProof } = require('./pilot-component-comparison-proof');
const comparisonBinding = require('./pilot-control-comparison-binding');
const comparisonRecordFiles = require('./pilot-control-comparison-record');

function sourceSnapshot(config) {
  return ['N', 'T', 'R', 'pilot-journal'].map(name => directorySnapshot(path.join(config.filesRoot, name)));
}

function directorySnapshot(root) {
  const entries = [], visit = directory => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name), stat = fs.lstatSync(file, { bigint: true });
      entries.push({ relative: path.relative(root, file), dev: String(stat.dev), ino: String(stat.ino),
        mode: String(stat.mode), size: String(stat.size), mtimeNs: entry.isFile() ? String(stat.mtimeNs) : null,
        type: entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'other',
        bytes: entry.isFile() ? fs.readFileSync(file) : null });
      if (entry.isDirectory()) visit(file);
    }
  };
  visit(root);
  return entries.sort((a, b) => a.relative.localeCompare(b.relative));
}

function authorityHistorySnapshot(config) {
  return ['care-history', 'care-preference-history', 'care-preference-checkpoints', 'allocations', 'retained']
    .map(name => {
      const root = path.join(config.authorityRoot, name);
      return fs.existsSync(root) ? directorySnapshot(root) : null;
    });
}

function sourceWithoutMutationLocks(snapshot) {
  return snapshot.map(entries => entries.filter(entry =>
    !entry.relative.split(path.sep).some(segment => segment.endsWith('.mutation-lock'))));
}

function privateOwnerSnapshot(lockDir) {
  if (!fs.existsSync(lockDir)) return null;
  const owner = path.join(lockDir, 'owner.json');
  let stat;
  try { stat = fs.lstatSync(owner, { bigint: true }); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { directoryInode: String(fs.lstatSync(lockDir, { bigint: true }).ino), owner: null };
  }
  return { dev: String(stat.dev), ino: String(stat.ino), bytes: fs.readFileSync(owner) };
}

function intentSnapshot(config) {
  const directory = path.join(config.filesRoot, 'pilot-journal', 'intents');
  return fs.readdirSync(directory).sort().map(name => [name, fs.readFileSync(path.join(directory, name))]);
}

function authorityHeadSnapshot(authorityRoot, terrariumId) {
  const db = new Database(path.join(authorityRoot, 'authority.db'), { readonly: true, fileMustExist: true });
  try { return {
    head: db.prepare('SELECT signed_head_json,head_sha256,cut_sha256,ordinal FROM authority_head WHERE id=1').get(),
    enrollment: terrariumId
      ? db.prepare('SELECT allocation_record_json,roots_json,db_path,db_dev,db_ino,journal_root FROM authority_enrollments WHERE terrarium_id=?')
        .get(terrariumId)
      : db.prepare('SELECT allocation_record_json,roots_json,db_path,db_dev,db_ino,journal_root FROM authority_enrollments ORDER BY terrarium_id').all(),
    protectedMeta: db.prepare('SELECT key,value FROM authority_meta ORDER BY key').all(),
    cuts: db.prepare('SELECT * FROM authority_cuts ORDER BY ordinal').all(),
    retained: db.prepare('SELECT * FROM authority_objects ORDER BY sha256').all()
  }; } finally { db.close(); }
}

function preferenceFiles(directory) {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory).sort().map(name => {
    const file = path.join(directory, name), stat = fs.lstatSync(file, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Unexpected preference residue: ${file}`);
    return { name, bytes: fs.readFileSync(file), dev: String(stat.dev), ino: String(stat.ino),
      nlink: String(stat.nlink), mode: String(stat.mode & 0o777n) };
  });
}

function preferenceStateSnapshot(config) {
  const db = new Database(path.join(config.authorityRoot, 'authority.db'), { readonly: true, fileMustExist: true });
  let scope, authority;
  try {
    const allocation = JSON.parse(db.prepare('SELECT allocation_record_json FROM authority_enrollments WHERE terrarium_id=?')
      .get(config.terrariumId).allocation_record_json);
    scope = allocation.preferenceGenesis.scopeKey;
    const currentKey = `care-preference-current-v1:${scope}`, prefix = `care-preference-version-v1:${scope}:`;
    const rows = db.prepare('SELECT key,value FROM authority_meta').all();
    authority = {
      current: rows.find(row => row.key === currentKey)?.value || null,
      catalogue: rows.filter(row => row.key.startsWith(prefix))
        .sort((a, b) => BigInt(a.key.slice(prefix.length)) < BigInt(b.key.slice(prefix.length)) ? -1 : 1)
        .map(row => ({ key: row.key, value: row.value })),
      pending: rows.find(row => row.key === 'care-custody-pending-v1')?.value || null,
      head: db.prepare('SELECT head_sha256,ordinal,cut_sha256 FROM authority_head WHERE id=1').get() || null
    };
  } finally { db.close(); }
  const relative = `${config.terrariumId}/care/resident-length-preferences.json`;
  const preferencePath = path.join(config.filesRoot, 'N', relative), preferenceStat = fs.lstatSync(preferencePath, { bigint: true });
  const publicationRoot = path.join(config.filesRoot, 'pilot-journal', 'publications');
  const tempRoot = path.dirname(preferencePath);
  const temps = fs.readdirSync(tempRoot).filter(name =>
    /^resident-length-preferences\.json\.\d+\.\d+\.[0-9a-f]{16}\.tmp$/.test(name)).sort().map(name => {
      const file = path.join(tempRoot, name), stat = fs.lstatSync(file, { bigint: true });
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Unexpected preference temp: ${file}`);
      return { name, bytes: fs.readFileSync(file), dev: String(stat.dev), ino: String(stat.ino),
        nlink: String(stat.nlink), mode: String(stat.mode & 0o777n) };
    });
  return {
    scope, authority,
    preference: { bytes: fs.readFileSync(preferencePath), dev: String(preferenceStat.dev), ino: String(preferenceStat.ino),
      nlink: String(preferenceStat.nlink), mode: String(preferenceStat.mode & 0o777n) },
    history: preferenceFiles(path.join(config.authorityRoot, 'care-preference-history', scope, 'versions')),
    anchors: preferenceFiles(path.join(config.authorityRoot, 'allocations', 'length-preference', scope)),
    checkpoints: preferenceFiles(path.join(config.authorityRoot, 'care-preference-checkpoints', scope)),
    intents: preferenceFiles(path.join(config.filesRoot, 'pilot-journal', 'intents')), temps,
    publications: fs.readFileSync(path.join(publicationRoot, 'publications.jsonl')),
    weight: fs.readFileSync(path.join(config.filesRoot, 'N', config.terrariumId, 'care', 'resident-weights.jsonl')),
    length: fs.readFileSync(path.join(config.filesRoot, 'N', config.terrariumId, 'care', 'resident-lengths.jsonl'))
  };
}

function assertV10PreferenceResidue(before, after, point, operationId) {
  const nextVersion = String(BigInt(JSON.parse(before.authority.current).preferenceVersion) + 1n);
  const expectedPhase = {
    after_reservation: 'RESERVED', before_intent: 'RESERVED', after_intent: 'INTENT',
    after_temp_created: 'TEMP_CREATED', after_prepared: 'PREPARED', short_write: 'PREPARED',
    before_temp_sync: 'PREPARED', after_temp_sync: 'PREPARED', before_temp_close: 'TEMP_SYNCED',
    after_temp_close: 'TEMP_SYNCED', before_rename: 'TEMP_SYNCED', after_rename: 'TEMP_SYNCED',
    before_parent_sync: 'RENAMED', after_parent_sync: 'RENAMED', after_retained_anchor: 'NATIVE_DURABLE',
    after_h_object: 'NATIVE_DURABLE', after_h_manifest: 'NATIVE_DURABLE', after_catalogue: 'CATALOGUED',
    after_publication: 'CATALOGUED', after_checkpoint: 'CATALOGUED', after_current: 'PUBLISHED',
    after_intent_cleanup: 'CURRENT_COMMITTED'
  };
  const pending = after.authority.pending ? JSON.parse(after.authority.pending) : null;
  const prepared = pending?.prepared?.bytesBase64 ? Buffer.from(pending.prepared.bytesBase64, 'base64') : null;
  if (point === 'before_reservation' || point === 'complete_preseal') assert.equal(pending, null);
  else assert.equal(pending.phase, expectedPhase[point]);
  if (['after_current', 'after_intent_cleanup'].includes(point)) {
    assert.equal(JSON.parse(after.authority.current).preferenceVersion, nextVersion);
  } else if (point === 'complete_preseal') assert.equal(JSON.parse(after.authority.current).preferenceVersion, '4');
  else assert.equal(after.authority.current, before.authority.current);
  const replaced = ['after_rename', 'before_parent_sync', 'after_parent_sync', 'after_retained_anchor',
    'after_h_object', 'after_h_manifest', 'after_catalogue', 'after_publication', 'after_checkpoint',
    'after_current', 'after_intent_cleanup', 'complete_preseal'].includes(point);
  assert.equal(after.preference.bytes.equals(before.preference.bytes), !replaced);
  if (replaced) assert.ok(Object.values(JSON.parse(after.preference.bytes).residents).some(row => row.unit === 'mm'));
  const hasTemp = ['after_temp_created', 'after_prepared', 'short_write', 'before_temp_sync', 'after_temp_sync',
    'before_temp_close', 'after_temp_close', 'before_rename'].includes(point);
  assert.equal(after.temps.length, hasTemp ? 1 : 0);
  if (['after_temp_created', 'after_prepared'].includes(point)) assert.equal(after.temps[0].bytes.length, 0);
  if (point === 'short_write') {
    assert.ok(prepared && after.temps[0].bytes.length > 0 && after.temps[0].bytes.length < prepared.length);
    assert.deepEqual(after.temps[0].bytes, prepared.subarray(0, after.temps[0].bytes.length));
  }
  if (['before_temp_sync', 'after_temp_sync', 'before_temp_close', 'after_temp_close', 'before_rename'].includes(point)) {
    assert.ok(prepared); assert.deepEqual(after.temps[0].bytes, prepared);
  }
  const intent = after.intents.find(file => file.name === `${operationId}.json`);
  if (['before_reservation', 'after_reservation', 'before_intent', 'after_intent_cleanup', 'complete_preseal'].includes(point)) assert.equal(intent, undefined);
  else assert.ok(intent);
  for (const previous of before.history) {
    const current = after.history.find(item => item.name === previous.name);
    assert.ok(current); assert.deepEqual(current.bytes, previous.bytes);
    for (const field of ['dev', 'ino', 'nlink', 'mode']) assert.equal(current[field], previous[field]);
  }
  const previousVersion = JSON.parse(before.authority.current).preferenceVersion;
  for (const previous of before.anchors) {
    const current = after.anchors.find(item => item.name === previous.name);
    assert.ok(current); assert.deepEqual(current.bytes, previous.bytes);
    for (const field of ['dev', 'ino', 'mode']) assert.equal(current[field], previous[field]);
    if (!replaced || previous.name !== `${previousVersion}.allocation`) assert.equal(current.nlink, previous.nlink);
  }
  for (const previous of before.checkpoints) assert.deepEqual(after.checkpoints.find(item => item.name === previous.name), previous);
  for (const previous of before.authority.catalogue) assert.ok(after.authority.catalogue.some(row => canonicalJson(row) === canonicalJson(previous)));
  assert.deepEqual(after.authority.head, before.authority.head);
  assert.deepEqual(after.publications.subarray(0, before.publications.length), before.publications);
  assert.deepEqual(after.weight.subarray(0, before.weight.length), before.weight);
  if (point === 'complete_preseal') assert.deepEqual(after.length.subarray(0, before.length.length), before.length);
  else assert.deepEqual(after.length, before.length);
}

function expectedCuts(lifecycle) {
  return [{ ordinal: '1', cutSha256: lifecycle.first.c1CutSha256, headSha256: lifecycle.first.c1HeadSha256 },
    { ordinal: '2', cutSha256: lifecycle.second.c2CutSha256, headSha256: lifecycle.second.c2HeadSha256 }];
}

function expectedDirectories(config) {
  return { controlRoot: path.resolve(config.controlRoot), stagingRoot: path.resolve(config.stagingRoot),
    sourceCacheRoot: path.resolve(config.sourceCacheRoot), sourceCacheSentinel: path.resolve(config.sourceCacheSentinel) };
}

function copyAuthorityWithoutSigner(sourceRoot, destinationRoot) {
  fs.cpSync(sourceRoot, destinationRoot, { recursive: true, filter: source => path.basename(source) !== 'private_key.pem' });
  fs.chmodSync(destinationRoot, 0o700);
  assert.equal(fs.existsSync(path.join(destinationRoot, 'private_key.pem')), false);
  const db = new Database(path.join(destinationRoot, 'authority.db'));
  try {
    for (const object of db.prepare('SELECT sha256,rel_path FROM authority_objects').all()) {
      db.prepare('UPDATE authority_objects SET stored_path=? WHERE sha256=?')
        .run(path.join(destinationRoot, 'retained', 'objects', object.rel_path), object.sha256);
    }
  } finally { db.close(); }
  return destinationRoot;
}

function assertPublicProofRefuses(options) { assert.throws(() => readPinnedComponentComparisonProof(options)); }

function assertPublicProofTampering(root, lifecycle) {
  const expected = expectedCuts(lifecycle), base = { trustedPin: lifecycle.first.trustedPin,
    expectedTerrariumId: lifecycle.config.terrariumId, expectedHeadSha256: expected[1].headSha256, expectedCuts: expected };
  assertPublicProofRefuses({ ...base, authorityRoot: lifecycle.config.authorityRoot,
    trustedPin: { ...base.trustedPin, keyId: '0'.repeat(64) } });
  assertPublicProofRefuses({ ...base, authorityRoot: lifecycle.config.authorityRoot,
    trustedPin: { ...base.trustedPin, authorityId: '0'.repeat(64) } });
  assertPublicProofRefuses({ ...base, authorityRoot: lifecycle.config.authorityRoot,
    expectedCuts: [{ ...expected[0], cutSha256: 'f'.repeat(64) }, expected[1]] });
  assertPublicProofRefuses({ ...base, authorityRoot: lifecycle.config.authorityRoot,
    expectedCuts: [expected[0], { ...expected[1], headSha256: 'f'.repeat(64) }] });
  const tamper = (name, alter) => {
    const destination = path.join(root, `public-proof-${name}`);
    copyAuthorityWithoutSigner(lifecycle.config.authorityRoot, destination);
    alter(destination);
    assertPublicProofRefuses({ ...base, authorityRoot: destination,
      trustedPin: { ...base.trustedPin, authorityRoot: destination } });
  };
  tamper('signature', directory => {
    const db = new Database(path.join(directory, 'authority.db'));
    try {
      const envelope = JSON.parse(db.prepare('SELECT signed_head_json FROM authority_head WHERE id=1').get().signed_head_json);
      envelope.signature = `${envelope.signature[0] === '0' ? '1' : '0'}${envelope.signature.slice(1)}`;
      db.prepare('UPDATE authority_head SET signed_head_json=? WHERE id=1').run(JSON.stringify(envelope));
    } finally { db.close(); }
  });
  tamper('ancestry', directory => {
    const candidatePath = path.join(directory, 'retained', 'candidates', `cut-2-${expected[1].cutSha256}.json`);
    const candidate = JSON.parse(fs.readFileSync(candidatePath, 'utf8'));
    candidate.basis_sha256 = 'f'.repeat(64);
    fs.writeFileSync(candidatePath, JSON.stringify(candidate), { mode: 0o600 });
  });
  tamper('allocation', directory => {
    const db = new Database(path.join(directory, 'authority.db'));
    try { db.prepare('UPDATE authority_enrollments SET allocation_record_json=? WHERE terrarium_id=?')
      .run('{}', lifecycle.config.terrariumId); }
    finally { db.close(); }
  });
  tamper('object-bytes', directory => {
    const candidatePath = path.join(directory, 'retained', 'candidates', `cut-2-${expected[1].cutSha256}.json`);
    const candidate = JSON.parse(fs.readFileSync(candidatePath, 'utf8'));
    const descriptor = candidate.new_objects.find(item => item.role === 'descriptor');
    const objectPath = path.join(directory, 'retained', 'objects', descriptor.rel_path);
    const bytes = fs.readFileSync(objectPath); bytes[0] ^= 1;
    fs.writeFileSync(objectPath, bytes, { mode: 0o600 });
  });
  const artifactRoot = path.join(root, 'bad-artifact-ref');
  const ref = comparisonRecordFiles.writeControlArtifactRef(artifactRoot, 'expected.bin', Buffer.from('expected bytes'));
  assert.throws(() => comparisonRecordFiles.readControlArtifactRef({ ...ref, size: ref.size + 1 }));
  assert.throws(() => comparisonRecordFiles.readControlArtifactRef({ ...ref, sha256: '0'.repeat(64) }));
  assert.throws(() => comparisonRecordFiles.validateRecord({ format: 'bw-c20-v10-offline-comparison-preparation',
    version: 1, simulated: false, view: { genuine: true }, componentCapsGenuine: true }));
}

function assertEngineFreeControlBinding(lifecycle) {
  const proof = lifecycle.proofAfterP3, expected = expectedCuts(lifecycle);
  const receipt = lifecycle.second.comparisonResult.controlBindingReceipt;
  assert.equal(receipt.status, 'GENUINE_SOURCE_BOUND_CONTROL_BINDING_ONLY');
  assert.match(receipt.sha256, /^[a-f0-9]{64}$/);
  for (let index = 0; index < 2; index += 1) {
    comparisonBinding.validateControlCutBinding({ record: receipt.cuts[index],
      candidate: proof.candidateChain[index], enrollment: proof.enrollment, expected: expected[index] });
    const tamper = operation => {
      const record = JSON.parse(JSON.stringify(receipt.cuts[index]));
      operation(record);
      assert.throws(() => comparisonBinding.validateControlCutBinding({ record,
        candidate: proof.candidateChain[index], enrollment: proof.enrollment, expected: expected[index] }));
    };
    tamper(record => { record.seal.root_incarnations.A = 'forged-epoch'; });
    tamper(record => { record.seal.root_incarnations.N = 'forged-root'; });
    tamper(record => { record.sourceAuthorityCursor.schemaDigest = '0'.repeat(64); });
    tamper(record => { record.sourceAuthorityCursor.specDigest = '0'.repeat(64); });
    tamper(record => { record.cutSha256 = '0'.repeat(64); });
    tamper(record => { record.seal.sha256 = '0'.repeat(64); });
    tamper(record => { record.publication.sha256 = '0'.repeat(64); });
  }
  const directories = expectedDirectories(lifecycle.config);
  const required = comparisonBinding.deriveRequiredSourcePaths({ enrollment: proof.enrollment,
    trustedPin: lifecycle.first.trustedPin, expectedDirectories: directories });
  assert.equal(comparisonBinding.assertMandatoryPathsDenied(required,
    comparisonBinding.requiredSourcePathList(required)).length, 10);
  for (const requiredPath of comparisonBinding.requiredSourcePathList(required)) {
    assert.throws(() => comparisonBinding.assertMandatoryPathsDenied(required,
      comparisonBinding.requiredSourcePathList(required).filter(item => item !== requiredPath)));
  }
  const badSourceCache = { ...directories, sourceCacheRoot: path.join(path.dirname(directories.sourceCacheRoot), 'missing-cache') };
  assert.throws(() => comparisonBinding.deriveRequiredSourcePaths({ enrollment: proof.enrollment,
    trustedPin: lifecycle.first.trustedPin, expectedDirectories: badSourceCache }));
  const overlapping = { ...directories, sourceCacheRoot: proof.enrollment.roots.N,
    sourceCacheSentinel: path.join(proof.enrollment.roots.N, lifecycle.config.terrariumId, 'enclosure_baseline.json') };
  assert.throws(() => comparisonBinding.deriveRequiredSourcePaths({ enrollment: proof.enrollment,
    trustedPin: lifecycle.first.trustedPin, expectedDirectories: overlapping }));
  assert.throws(() => comparisonBinding.validateRequiredSourcePaths({ recorded: required,
    expected: { ...required, roots: { ...required.roots, N: required.roots.T } },
    commitment: comparisonBinding.requiredSourcePathsDigest(required) }));
  const incomplete = { ...required }; delete incomplete.sourceCacheSentinel;
  assert.throws(() => comparisonBinding.validateRequiredSourcePaths({ recorded: incomplete,
    expected: required, commitment: comparisonBinding.requiredSourcePathsDigest(required) }));
  assert.throws(() => comparisonBinding.validateRequiredSourcePaths({ recorded: required,
    expected: required, commitment: '0'.repeat(64) }));
  const cacheScopeRoot = path.join(lifecycle.config.comparisonRoot, 'cache-scope');
  const expectedCaches = comparisonBinding.expectedEngineCachePaths(cacheScopeRoot);
  assert.deepEqual(comparisonBinding.assertEngineCachePaths({ repoRoot: cacheScopeRoot,
    cachePaths: expectedCaches, requiredSourcePaths: required }), expectedCaches);
  comparisonBinding.assertStorageDisjoint(Object.values(expectedCaches), comparisonBinding.requiredSourcePathList(required));
  assert.throws(() => comparisonBinding.assertStorageDisjoint([path.join(directories.controlRoot, 'ciphertext')],
    comparisonBinding.requiredSourcePathList(required)));
  assert.throws(() => comparisonBinding.assertEngineCachePaths({ repoRoot: cacheScopeRoot,
    cachePaths: { restic: expectedCaches.restic }, requiredSourcePaths: required }));
  assert.throws(() => comparisonBinding.assertEngineCachePaths({ repoRoot: cacheScopeRoot,
    cachePaths: { ...expectedCaches, borg: required.roots.N }, requiredSourcePaths: required }));

  const fixtureRoot = path.join(lifecycle.config.controlRoot, 'binding-path-preflight');
  for (const relative of ['offline-expectations', 'p2-preparation', 'transport/readback', 'transport/caches',
    'transport/caches/restic', 'transport/caches/borg',
    'transport/readback/restic/app/cut-1-pilot', 'transport/readback/restic/media/cut-1-pilot',
    'transport/readback/restic/app/cut-2-pilot', 'transport/readback/restic/media/cut-2-pilot',
    'transport/readback/borg/app/cut-1-pilot', 'transport/readback/borg/media/cut-1-pilot',
    'transport/readback/borg/app/cut-2-pilot', 'transport/readback/borg/media/cut-2-pilot']) {
    fs.mkdirSync(path.join(fixtureRoot, relative), { mode: 0o700, recursive: true });
  }
  const preparationPaths = comparisonBinding.requiredPreparationPlaintextPaths(fixtureRoot);
  assert.equal(comparisonBinding.assertPreparationPathsDenied(fixtureRoot, preparationPaths).length, preparationPaths.length);
  for (const relative of ['offline-expectations', 'p2-preparation', 'transport/readback', 'transport/caches']) {
    const missing = path.join(fixtureRoot, relative);
    assert.throws(() => comparisonBinding.assertPreparationPathsDenied(fixtureRoot,
      preparationPaths.filter(item => item !== missing)));
  }
  const recordPath = path.join(fixtureRoot, 'p2-preparation', 'record.json');
  const expectationPath = path.join(fixtureRoot, 'offline-expectations', 'table.jsonl');
  fs.writeFileSync(recordPath, '{}', { mode: 0o600 }); fs.writeFileSync(expectationPath, '{}\n', { mode: 0o600 });
  assert.equal(comparisonBinding.assertPlaintextReferencesDenied({ recordPath, expectationRefs: [expectationPath],
    denyPaths: [path.dirname(recordPath), path.dirname(expectationPath)] }), true);
  assert.throws(() => comparisonBinding.assertPlaintextReferencesDenied({ recordPath,
    expectationRefs: [expectationPath], denyPaths: [path.dirname(recordPath)] }));

  const participants = [
    { role: 'P1', identity: lifecycle.first.phase1ProcessIdentity, exitCode: 0 },
    { role: 'P2', identity: lifecycle.second.phase2ProcessIdentity, exitCode: 0 },
    { role: 'P3', identity: lifecycle.third.phase3ProcessIdentity, exitCode: 0,
      idleReceipt: lifecycle.third.phase3IdleReceipt }
  ];
  const expectedParticipants = [
    { role: 'P1', identity: lifecycle.first.phase1ProcessIdentity },
    { role: 'P2', identity: lifecycle.second.phase2ProcessIdentity },
    { role: 'P3', identity: lifecycle.third.phase3ProcessIdentity }
  ];
  const valid = comparisonBinding.verifyParticipantExits({ participants,
    expectedParticipants, p1Identity: lifecycle.first.phase1ProcessIdentity,
    p2Identity: lifecycle.second.phase2ProcessIdentity, expectedCuts: expected });
  assert.equal(comparisonBinding.verifyP3IdleReceiptAgainstProof(valid, proof), true);
  const participantOptions = { p1Identity: lifecycle.first.phase1ProcessIdentity,
    p2Identity: lifecycle.second.phase2ProcessIdentity, expectedCuts: expected, expectedParticipants };
  assert.throws(() => comparisonBinding.verifyParticipantExits({ ...participantOptions, participants: participants.slice(1) }));
  assert.throws(() => comparisonBinding.verifyParticipantExits({ ...participantOptions, participants: [...participants].reverse() }));
  const duplicate = participants.map(item => ({ ...item })); duplicate[1].identity = duplicate[0].identity;
  assert.throws(() => comparisonBinding.verifyParticipantExits({ ...participantOptions, participants: duplicate }));
  const live = participants.map(item => ({ ...item }));
  const currentIdentity = require('./pilot-component-authority-process').currentProcessIdentity();
  live[0].identity = currentIdentity;
  assert.throws(() => comparisonBinding.verifyParticipantExits({ ...participantOptions,
    participants: live, p1Identity: currentIdentity }));
  const invalid = participants.map(item => ({ ...item }));
  invalid[0].identity = { pid: 100, bootId: 'invalid', startTicks: 'bad' };
  assert.throws(() => comparisonBinding.verifyParticipantExits({ ...participantOptions,
    participants: invalid, p1Identity: invalid[0].identity }));
  const falseP3 = participants.map(item => ({ ...item }));
  falseP3[2].idleReceipt = { ...falseP3[2].idleReceipt, c2HeadSha256: '0'.repeat(64) };
  assert.throws(() => comparisonBinding.verifyParticipantExits({ ...participantOptions, participants: falseP3 }));
}

function refuse(reason) {
  throw Object.assign(new Error(`v10 process evidence refused: ${reason}`), {
    code: 'CARE_CONTINUITY_PROCESS_EVIDENCE_REFUSED', reason
  });
}

function freezeTree(value) {
  if (!value || typeof value !== 'object' || Buffer.isBuffer(value)) return value;
  for (const child of Object.values(value)) freezeTree(child);
  return Object.freeze(value);
}

function createP3IdleReceipt({ processIdentity, c2CutSha256, c2HeadSha256, candidate,
  currentHead, authorityCursor, fileCursor, signedHead, setterCalls } = {}) {
  if (!processIdentity || !Number.isSafeInteger(processIdentity.pid) ||
      !/^[0-9a-f-]{36}$/.test(processIdentity.bootId || '') || !/^\d+$/.test(processIdentity.startTicks || '') ||
      !/^[0-9a-f]{64}$/.test(c2CutSha256 || '') || !/^[0-9a-f]{64}$/.test(c2HeadSha256 || '') ||
      candidate?.ordinal !== '3' || !/^[0-9a-f]{64}$/.test(candidate.sha256 || '') ||
      candidate.parent?.cut_sha256 !== c2CutSha256 || candidate.authority?.fragment !== null ||
      candidate.files?.fragment !== null || currentHead?.ordinal !== '2' ||
      currentHead.cutSha256 !== c2CutSha256 || currentHead.headSha256 !== c2HeadSha256 ||
      setterCalls !== 0 || !signedHead || signedHead.ordinal !== '2' ||
      signedHead.cutSha256 !== c2CutSha256 || canonicalJson(authorityCursor) !== canonicalJson(signedHead.authorityThrough) ||
      canonicalJson(fileCursor) !== canonicalJson(signedHead.filesThrough)) {
    refuse('P3_NOT_IDLE_ON_EXPECTED_C2');
  }
  return freezeTree({ format: 'bw-c20-v10-p3-idle-receipt', isIdle: true, committedC3: false,
    processIdentity: { ...processIdentity }, c2CutSha256, c2HeadSha256,
    candidateOrdinal: candidate.ordinal, candidateCutSha256: candidate.sha256,
    currentHeadSha256: currentHead.headSha256, currentHeadCutSha256: currentHead.cutSha256,
    authorityCursor, fileCursor, setterCalls, preferenceTip: signedHead.lengthPreferenceTip,
    continuityCustodyDigest: signedHead.continuityCustodyDigest });
}

function captureP3IdleReceipt({ bootstrap, candidate, preferenceProcessCounters } = {}) {
  const proof = require('./pilot-component-authority').readAuthenticatedProof({
    authority: bootstrap.authority, expectedTerrariumId: bootstrap.state.terrariumId
  });
  const phase3ProcessIdentity = require('./pilot-component-authority-process').currentProcessIdentity();
  const phase3IdleReceipt = createP3IdleReceipt({
    processIdentity: phase3ProcessIdentity, c2CutSha256: bootstrap.base.sha256,
    c2HeadSha256: bootstrap.state.headSha256, candidate,
    currentHead: bootstrap.authority.readHead(), authorityCursor: bootstrap.source.dbLedger.cursor(),
    fileCursor: bootstrap.source.fileCohort.cursor(), signedHead: proof.signedHead.payload,
    setterCalls: preferenceProcessCounters?.setterCalls ?? 0
  });
  return Object.freeze({ phase3ProcessIdentity, phase3IdleReceipt });
}

module.exports = { sourceSnapshot, authorityHistorySnapshot, privateOwnerSnapshot, intentSnapshot,
  authorityHeadSnapshot, preferenceStateSnapshot, assertV10PreferenceResidue, sourceWithoutMutationLocks,
  expectedCuts, expectedDirectories, assertPublicProofTampering, assertEngineFreeControlBinding,
  createP3IdleReceipt, captureP3IdleReceipt };
