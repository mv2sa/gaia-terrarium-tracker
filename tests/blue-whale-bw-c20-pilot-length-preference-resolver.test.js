'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { withFileMutationLock } = require('../lib/fs-mutation-lock');
const { canonicalJson } = require('../tools/blue-whale/bw-c20-durable-admission/db-projection');
const policy = require('../tools/blue-whale/bw-c20-durable-admission/pilot-length-preference-policy');
const { scopeKey } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-care-preference-records');
const { openAuthorityDatabase } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-store');
const { createReadOnlyPreferenceSourceFs } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-length-preference');
const { createCareOperationRegistry } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-care-operation');
const { createCarePreferenceOperationOps } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-care-authority-preference-operations');
const main = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
const crypto = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-crypto');
const { createV9PreferenceFixture, preferenceRequest, withAuthorityDb, sealV9Fixture } = require('./helpers/bw-c20-preference-custody-fixtures');
const { careBody } = require('./helpers/bw-c20-care-fixtures');

describe('BW-C20 private v9 preference resolver', () => {
  let scratch;
  let fixture;

  beforeEach(async () => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-pref-resolver-'));
    fs.chmodSync(scratch, 0o700);
    fixture = await createV9PreferenceFixture({ scratchRoot: path.join(scratch, 'fixture'), terrariumId: 'resolver-arbitrary-9' });
  });
  afterEach(() => fixture?.cleanup());

  const scope = () => scopeKey({ authorityId: fixture.authority.authorityId, terrariumId: fixture.terrariumId });
  const keys = () => ({
    current: `care-preference-current-v1:${scope()}`,
    version: ordinal => `care-preference-version-v1:${scope()}:${ordinal}`
  });
  const route = () => main.assertAuthenticatedAllocationFile({
    authority: fixture.authority, enrollmentOrState: fixture.enrollment, filePath: fixture.preferencePath
  });

  function updateMeta(key, value) {
    const { db } = openAuthorityDatabase(fixture.authorityRoot);
    try {
      db.prepare('UPDATE authority_meta SET value=? WHERE key=?').run(canonicalJson(value), key);
      const readback = db.prepare('SELECT value FROM authority_meta WHERE key=?').get(key);
      expect(readback?.value).toBe(canonicalJson(value));
    } finally { db.close(); }
  }

  function readMeta(key) {
    return withAuthorityDb(fixture, db => {
      const row = db.prepare('SELECT value FROM authority_meta WHERE key=?').get(key);
      return row ? JSON.parse(row.value) : null;
    });
  }

  function captureRefusal(work) {
    try { work(); }
    catch (error) { return error; }
    throw new Error('Expected a source-authority refusal');
  }

  async function replace(id = 201) {
    return fixture.fileFixture.cohort.replaceLengthPreference(preferenceRequest(fixture, id, 'cm'));
  }

  test('resolves genuine genesis, current successor, and historical retained roles; signature is pinned and domain-separated', async () => {
    expect(route()).toMatchObject({ authenticated: true, role: 'care_preference_current', version: '1' });
    const allocation = JSON.parse(withAuthorityDb(fixture, db => db.prepare(
      'SELECT allocation_record_json FROM authority_enrollments WHERE terrarium_id=?'
    ).get(fixture.terrariumId).allocation_record_json));
    const genesisPath = allocation.preferenceGenesis.allocation.retainedPath;
    expect(main.assertAuthenticatedAllocationFile({ authority: fixture.authority,
      enrollmentOrState: fixture.enrollment, filePath: genesisPath }))
      .toMatchObject({ authenticated: true, role: 'care_preference_current', version: '1' });

    const envelope = readMeta(keys().version('1'));
    expect(crypto.verifyFramedAttestation({ publicKey: fixture.trustedPin.publicKeyPem,
      domain: crypto.DOMAIN_LENGTH_PREFERENCE_VERSION, payload: envelope.payload,
      signatureHex: envelope.signature })).toBe(true);
    expect(crypto.verifyFramedAttestation({ publicKey: fixture.trustedPin.publicKeyPem,
      domain: crypto.DOMAIN_STATE, payload: envelope.payload, signatureHex: envelope.signature })).toBe(false);

    await replace(202);
    expect(route()).toMatchObject({ authenticated: true, role: 'care_preference_current', version: '2' });
    expect(main.assertAuthenticatedAllocationFile({ authority: fixture.authority,
      enrollmentOrState: fixture.enrollment, filePath: genesisPath }))
      .toMatchObject({ authenticated: true, role: 'care_preference_history', version: '1' });
  });

  test('main public authority API exposes no preference signer, cap issuer, adoption, reset, or owner bypass', () => {
    for (const name of [
      'createEnrollmentCap', 'createAuthenticatedStateCap', 'createSourceAllocationRecord',
      'signFramedAttestation', 'adoptPreferenceGenesis', 'resetPreferenceHistory',
      'issuePreferenceOperation', 'assertOwnerPhase', 'registerPreferenceOwner'
    ]) expect(main[name]).toBeUndefined();
    expect(Object.keys(main).some(name => /ownerUuid|ownerUUID|allowUnsealed|allowPending/i.test(name))).toBe(false);
  });

  test('rejects mutations to every catalogue field and nested custody primitive with unchanged source evidence', () => {
    const sourceBytes = fs.readFileSync(fixture.preferencePath);
    const currentBefore = readMeta(keys().current);
    const pubsPath = path.join(fixture.fileFixture.journalRoot, 'publications', 'publications.jsonl');
    const pubsBefore = fs.readFileSync(pubsPath);
    const original = readMeta(keys().version('1'));
    const mutations = [
      ['signature', envelope => { envelope.signature = `${envelope.signature[0] === '0' ? '1' : '0'}${envelope.signature.slice(1)}`; }, 'CATALOGUE_SIGNATURE'],
      ['format', envelope => { envelope.payload.format = 'unreviewed-format'; }, 'CATALOGUE_PAYLOAD'],
      ['version', envelope => { envelope.payload.version = 2; }, 'CATALOGUE_PAYLOAD'],
      ['authorityId', envelope => { envelope.payload.authorityId = 'other-authority'; }, 'CATALOGUE_PAYLOAD'],
      ['keyId', envelope => { envelope.payload.keyId = 'f'.repeat(64); }, 'CATALOGUE_SIGNATURE'],
      ['terrariumId', envelope => { envelope.payload.terrariumId = 'other-terrarium'; }, 'CATALOGUE_PAYLOAD'],
      ['epoch', envelope => { envelope.payload.epoch = 'other-epoch'; }, 'CATALOGUE_SIGNATURE'],
      ['enrollmentSha256', envelope => { envelope.payload.enrollmentSha256 = 'a'.repeat(64); }, 'CATALOGUE_SIGNATURE'],
      ['allocationCommitmentSha256', envelope => { envelope.payload.allocationCommitmentSha256 = 'a'.repeat(64); }, 'CATALOGUE_SIGNATURE'],
      ['scopeKey', envelope => { envelope.payload.scopeKey = `other__${'a'.repeat(64)}`; }, 'HISTORY_COMMITMENT'],
      ['root', envelope => { envelope.payload.root = 'R'; }, 'CATALOGUE_PAYLOAD'],
      ['path', envelope => { envelope.payload.path = `${fixture.terrariumId}/care/other.json`; }, 'CATALOGUE_PAYLOAD'],
      ['preferenceVersion', envelope => { envelope.payload.preferenceVersion = '01'; }, 'CATALOGUE_PAYLOAD'],
      ['predecessorRecordDigest', envelope => { envelope.payload.predecessorRecordDigest = 'a'.repeat(64); }, 'CATALOGUE_PAYLOAD'],
      ['nativeDocumentVersion', envelope => { envelope.payload.nativeDocumentVersion = 2; }, 'CATALOGUE_PAYLOAD'],
      ['nativeContextEpoch', envelope => { envelope.payload.nativeContextEpoch = 'a'.repeat(64); }, 'CATALOGUE_SIGNATURE'],
      ['scopeActor.kind', envelope => { envelope.payload.scopeActor.kind = 'keeper'; }, 'CATALOGUE_PAYLOAD'],
      ['scopeActor.label', envelope => { envelope.payload.scopeActor.label = 'other'; }, 'CATALOGUE_PAYLOAD'],
      ['request', envelope => { envelope.payload.request = preferenceRequest(fixture, 702, 'cm'); }, 'CATALOGUE_PAYLOAD'],
      ['requestDigest', envelope => { envelope.payload.requestDigest = 'a'.repeat(64); }, 'CATALOGUE_PAYLOAD'],
      ['allocation.sourcePath', envelope => { envelope.payload.allocation.sourcePath += '.other'; }, 'CATALOGUE_SIGNATURE'],
      ['allocation.retainedPath', envelope => { envelope.payload.allocation.retainedPath += '.other'; }, 'CATALOGUE_SIGNATURE'],
      ['allocation.dev', envelope => { envelope.payload.allocation.dev = '0'; }, 'CATALOGUE_SIGNATURE'],
      ['allocation.ino', envelope => { envelope.payload.allocation.ino = '0'; }, 'CATALOGUE_SIGNATURE'],
      ['parentAllocation.dev', envelope => { envelope.payload.parentAllocation.dev = '0'; }, 'CATALOGUE_SIGNATURE'],
      ['parentAllocation.ino', envelope => { envelope.payload.parentAllocation.ino = '0'; }, 'CATALOGUE_SIGNATURE'],
      ['retainedParentAllocation.dev', envelope => { envelope.payload.retainedParentAllocation.dev = '0'; }, 'CATALOGUE_SIGNATURE'],
      ['retainedParentAllocation.ino', envelope => { envelope.payload.retainedParentAllocation.ino = '0'; }, 'CATALOGUE_SIGNATURE'],
      ['history.manifest.format', envelope => { envelope.payload.history.manifest.format = 'other'; }, 'HISTORY_COMMITMENT'],
      ['history.manifest.version', envelope => { envelope.payload.history.manifest.version = 2; }, 'HISTORY_COMMITMENT'],
      ['history.manifest.scopeKey', envelope => { envelope.payload.history.manifest.scopeKey = `other__${'a'.repeat(64)}`; }, 'HISTORY_COMMITMENT'],
      ['history.manifest.ordinal', envelope => { envelope.payload.history.manifest.ordinal = '2'; }, 'HISTORY_COMMITMENT'],
      ['history.manifest.predecessorDigest', envelope => { envelope.payload.history.manifest.predecessorDigest = 'a'.repeat(64); }, 'HISTORY_COMMITMENT'],
      ['history.manifest.byteLength', envelope => { envelope.payload.history.manifest.byteLength += 1; }, 'HISTORY_COMMITMENT'],
      ['history.manifest.objectHash', envelope => { envelope.payload.history.manifest.objectHash = 'a'.repeat(64); }, 'HISTORY_COMMITMENT'],
      ['history.manifest.objectAllocation.dev', envelope => { envelope.payload.history.manifest.objectAllocation.dev = '0'; }, 'HISTORY_COMMITMENT'],
      ['history.manifest.objectAllocation.ino', envelope => { envelope.payload.history.manifest.objectAllocation.ino = '0'; }, 'HISTORY_COMMITMENT'],
      ['history.manifest.objectAllocation.ctimeNs', envelope => { envelope.payload.history.manifest.objectAllocation.ctimeNs = '0'; }, 'HISTORY_COMMITMENT'],
      ['history.manifestDigest', envelope => { envelope.payload.history.manifestDigest = 'a'.repeat(64); }, 'HISTORY_COMMITMENT'],
      ['unknown field', envelope => { envelope.payload.unreviewed = true; }, 'RECORD_FIELDS']
    ];
    for (const [field, mutate, reason] of mutations) {
      const altered = JSON.parse(JSON.stringify(original));
      mutate(altered);
      updateMeta(keys().version('1'), altered);
      const error = captureRefusal(route);
      if (error.code !== 'CARE_PREFERENCE_RECORD_REFUSED' || error.reason !== reason) {
        throw new Error(`Signed field ${field} refused as ${error.code}/${error.reason}; expected CARE_PREFERENCE_RECORD_REFUSED/${reason}`);
      }
      expect(fs.readFileSync(fixture.preferencePath)).toEqual(sourceBytes);
      expect(readMeta(keys().current)).toEqual(currentBefore);
      expect(fs.readFileSync(pubsPath)).toEqual(pubsBefore);
      expect(fixture.fileFixture.costs.careCustody.preference.setterCalls).toBe(0);
      updateMeta(keys().version('1'), original);
      expect(readMeta(keys().version('1'))).toEqual(original);
    }
    expect(fixture.fileFixture.costs.careCustody.preference.setterCalls).toBe(0);
  });

  test('rejects noncanonical envelope bytes, ordinal gaps, and extraneous catalogue rows', () => {
    const key = keys().version('1');
    const { db } = openAuthorityDatabase(fixture.authorityRoot);
    try {
      const row = db.prepare('SELECT value FROM authority_meta WHERE key=?').get(key);
      db.prepare('UPDATE authority_meta SET value=? WHERE key=?').run(`${row.value} `, key);
    } finally { db.close(); }
    expect(captureRefusal(route)).toMatchObject({ code: 'CARE_PREFERENCE_RECORD_REFUSED', reason: 'CATALOGUE_NOT_CANONICAL' });

    fixture.cleanup();
    fixture = null;
    return createV9PreferenceFixture({ scratchRoot: path.join(scratch, 'gap'), terrariumId: 'resolver-gap' }).then(next => {
      fixture = next;
      const currentKey = keys().current;
      const current = readMeta(currentKey);
      updateMeta(currentKey, { ...current, preferenceVersion: '2' });
      expect(captureRefusal(route)).toMatchObject({ code: 'CARE_PREFERENCE_RECORD_REFUSED', reason: 'CATALOGUE_ORDINAL_SET' });
    }).then(() => {
      fixture.cleanup();
      fixture = null;
      return createV9PreferenceFixture({ scratchRoot: path.join(scratch, 'extra'), terrariumId: 'resolver-extra' });
    }).then(next => {
      fixture = next;
      const envelope = readMeta(keys().version('1'));
      const { db } = openAuthorityDatabase(fixture.authorityRoot);
      try { db.prepare('INSERT INTO authority_meta(key,value) VALUES (?,?)').run(keys().version('2'), canonicalJson(envelope)); }
      finally { db.close(); }
      expect(captureRefusal(route)).toMatchObject({ code: 'CARE_PREFERENCE_RECORD_REFUSED', reason: 'CATALOGUE_ORDINAL_SET' });
    });
  });

  test('rejects source/retained aliasing, same-byte source replacement, and extra hardlinks', () => {
    const genesis = JSON.parse(withAuthorityDb(fixture, db => db.prepare(
      'SELECT allocation_record_json FROM authority_enrollments WHERE terrarium_id=?'
    ).get(fixture.terrariumId).allocation_record_json)).preferenceGenesis;
    const alias = path.join(scratch, 'extra-link');
    fs.linkSync(fixture.preferencePath, alias);
    expect(captureRefusal(route)).toMatchObject({ code: 'CARE_PREFERENCE_CUSTODY_REFUSED', reason: 'FILE_UNSAFE' });
    fs.unlinkSync(alias);

    const original = fs.readFileSync(fixture.preferencePath);
    const replacement = `${fixture.preferencePath}.replacement`;
    fs.writeFileSync(replacement, original, { mode: 0o600, flag: 'wx' });
    fs.renameSync(replacement, fixture.preferencePath);
    expect(fs.readFileSync(genesis.allocation.retainedPath)).toEqual(original);
    expect(fs.readFileSync(fixture.preferencePath)).toEqual(original);
    expect(captureRefusal(route)).toMatchObject({ code: 'CARE_PREFERENCE_CUSTODY_REFUSED', reason: 'FILE_UNSAFE' });
  });

  test('retained preference checkpoint remains valid after a later unrelated R-root publication', async () => {
    await replace(204);
    const current = readMeta(keys().current);
    const checkpointPath = path.join(fixture.authorityRoot, 'care-preference-checkpoints', scope(), '2.json');
    const checkpointBytes = fs.readFileSync(checkpointPath);
    const profilePath = path.join(fixture.fileFixture.roots.R, fixture.terrariumId,
      `${fixture.residentArchived}.json`);
    const before = JSON.parse(fs.readFileSync(profilePath, 'utf8'));
    await fixture.fileFixture.cohort.putProfile({
      transactionId: 'preference-following-profile-update', terrariumId: fixture.terrariumId,
      residentId: fixture.residentArchived, contextEpoch: fixture.fileContext.registry.contexts[fixture.terrariumId],
      expectedRevision: before.revision, profile: { story: 'Generated unrelated profile update', highlights: [] }
    });
    expect(readMeta(keys().current)).toEqual(current);
    expect(fs.readFileSync(checkpointPath)).toEqual(checkpointBytes);
    expect(route()).toMatchObject({ authenticated: true, role: 'care_preference_current', version: '2' });
  });

  test('rejects a substituted source parent even when the original directory remains reachable', () => {
    const parent = path.dirname(fixture.preferencePath);
    const moved = `${parent}.moved`;
    fs.renameSync(parent, moved);
    fs.symlinkSync(moved, parent, 'dir');
    expect(captureRefusal(route)).toMatchObject({ code: 'CARE_PREFERENCE_CUSTODY_REFUSED', reason: 'PARENT_UNSAFE' });
  });

  test('read-only NOOP facade rejects write flags/methods and accepts only pinned proc-fd source use', () => {
    const allocation = JSON.parse(withAuthorityDb(fixture, db => db.prepare(
      'SELECT allocation_record_json FROM authority_enrollments WHERE terrarium_id=?'
    ).get(fixture.terrariumId).allocation_record_json));
    const nativeLength = allocation.care.find(pair => pair.relPath === `${fixture.terrariumId}/care/resident-lengths.jsonl`);
    const pref = allocation.preferenceGenesis.allocation;
    const sources = [
      { sourcePath: pref.sourcePath, dev: pref.dev, ino: pref.ino, nlink: 2n },
      { sourcePath: nativeLength.sourcePath, dev: nativeLength.dev, ino: nativeLength.ino, nlink: 2n }
    ];
    let hostOpenCalls = 0;
    let hostWriteCalls = 0;
    const hostFs = Object.assign({}, fs, { constants: fs.constants,
      openSync: (...args) => { hostOpenCalls += 1; return fs.openSync(...args); },
      writeFileSync: (...args) => { hostWriteCalls += 1; return fs.writeFileSync(...args); },
      renameSync: (...args) => { hostWriteCalls += 1; return fs.renameSync(...args); },
      unlinkSync: (...args) => { hostWriteCalls += 1; return fs.unlinkSync(...args); }
    });
    const facade = createReadOnlyPreferenceSourceFs({ fsImpl: hostFs,
      rootPath: path.join(fixture.fileFixture.roots.N, fixture.terrariumId), sourceAllocations: sources });
    const original = fs.readFileSync(fixture.preferencePath);
    const C = fs.constants;
    const dirs = C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW;
    const reads = C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK;
    const rootFd = facade.openSync(path.join(fixture.fileFixture.roots.N, fixture.terrariumId), dirs);
    const careFd = facade.openSync(`/proc/self/fd/${rootFd}/care`, dirs);
    try {
      const prefProcPath = `/proc/self/fd/${careFd}/resident-length-preferences.json`;
      const forbidden = [reads | C.O_TRUNC, reads | C.O_CREAT, reads | C.O_APPEND,
        C.O_WRONLY | C.O_NOFOLLOW, C.O_RDWR | C.O_NOFOLLOW, C.O_RDONLY, 'r+', 'w'];
      const opensBeforeRefusal = hostOpenCalls;
      for (const flags of forbidden) {
        expect(() => facade.openSync(prefProcPath, flags))
          .toThrow(expect.objectContaining({ code: 'LENGTH_PREFERENCE_READONLY_FS', reason: 'OPEN_PATH_OR_FLAGS' }));
      }
      expect(() => facade.writeFileSync(fixture.preferencePath, Buffer.from('bad')))
        .toThrow(expect.objectContaining({ code: 'LENGTH_PREFERENCE_READONLY_FS', reason: 'METHOD_NOT_ALLOWLISTED' }));
      expect(() => facade.writeSync(rootFd, Buffer.from('bad')))
        .toThrow(expect.objectContaining({ reason: 'METHOD_NOT_ALLOWLISTED' }));
      expect(() => facade.renameSync(fixture.preferencePath, `${fixture.preferencePath}.renamed`))
        .toThrow(expect.objectContaining({ reason: 'METHOD_NOT_ALLOWLISTED' }));
      expect(() => facade.unlinkSync(fixture.preferencePath))
        .toThrow(expect.objectContaining({ reason: 'METHOD_NOT_ALLOWLISTED' }));
      expect(() => facade.promises)
        .toThrow(expect.objectContaining({ reason: 'METHOD_NOT_ALLOWLISTED' }));
      expect(hostOpenCalls).toBe(opensBeforeRefusal);
      expect(hostWriteCalls).toBe(0);
      const foreignDir = fs.openSync(path.dirname(fixture.preferencePath), dirs);
      try {
        expect(() => facade.openSync(`/proc/self/fd/${foreignDir}/resident-length-preferences.json`, reads))
          .toThrow(expect.objectContaining({ reason: 'UNAUTHENTICATED_PROC_PARENT' }));
      } finally { fs.closeSync(foreignDir); }
      expect(fs.readFileSync(fixture.preferencePath)).toEqual(original);

      for (const source of sources) {
        const fd = facade.openSync(`/proc/self/fd/${careFd}/${path.basename(source.sourcePath)}`, reads);
        try {
          const stat = facade.fstatSync(fd);
          expect(stat.nlink).toBe(1);
          const bytes = Buffer.alloc(stat.size);
          expect(facade.readSync(fd, bytes, 0, bytes.length, 0)).toBe(bytes.length);
          expect(facade.readlinkSync(`/proc/self/fd/${fd}`)).toBe(source.sourcePath);
        } finally { facade.closeSync(fd); }
      }
      expect(() => facade.fstatSync(rootFd + 100000)).toThrow(
        expect.objectContaining({ reason: 'UNOWNED_DESCRIPTOR' })
      );
    } finally {
      facade.closeSync(careFd);
      facade.closeSync(rootFd);
    }
    expect(() => facade.openSync(`/proc/self/fd/${rootFd}/care`, dirs))
      .toThrow(expect.objectContaining({ reason: 'UNAUTHENTICATED_PROC_PARENT' }));
      expect(facade.assertSourcesVisited()).toMatchObject({ count: 2, bytes: expect.any(Number) });
    expect(fs.readFileSync(fixture.preferencePath)).toEqual(original);
  });

  test('rejects H ctime triple mutation and partial or total immutable-history loss without repair', () => {
    const g = readMeta(keys().version('1')).payload.history;
    const base = path.join(fixture.authorityRoot, 'care-preference-history', scope(), 'versions');
    const manifestPath = path.join(base, '1.manifest.json');
    const manifestBytes = fs.readFileSync(manifestPath);
    const changed = JSON.parse(manifestBytes.toString('utf8'));
    changed.objectAllocation.ctimeNs = String(BigInt(changed.objectAllocation.ctimeNs) + 1n);
    fs.writeFileSync(manifestPath, `${canonicalJson(changed)}\n`, { mode: 0o600 });
    expect(captureRefusal(route)).toMatchObject({ code: 'CARE_PREFERENCE_HISTORY_REFUSED', reason: 'VERSION_OBJECT_MISMATCH' });

    fs.writeFileSync(manifestPath, manifestBytes, { mode: 0o600 });
    fs.unlinkSync(path.join(base, '1.bin'));
    expect(captureRefusal(route)).toMatchObject({ code: 'CARE_PREFERENCE_HISTORY_REFUSED', reason: 'VERSION_OBJECT_SET_MISMATCH' });
    expect(fs.existsSync(path.join(base, '1.bin'))).toBe(false);

    fixture.cleanup();
    fixture = null;
    return createV9PreferenceFixture({ scratchRoot: path.join(scratch, 'total-loss'), terrariumId: 'resolver-loss' }).then(next => {
      fixture = next;
      const root = path.join(fixture.authorityRoot, 'care-preference-history', scope());
      fs.rmSync(root, { recursive: true });
      expect(captureRefusal(route)).toMatchObject({ code: 'CARE_PREFERENCE_HISTORY_REFUSED', reason: 'DIRECTORY_MISSING' });
      expect(fs.existsSync(root)).toBe(false);
    });
  });

  test('CURRENT rollback and cross-version request predecessor mutation are refused', async () => {
    await replace(203);
    const currentKey = keys().current;
    const current = readMeta(currentKey);
    updateMeta(currentKey, { ...current, publication: { ...current.publication, checkpointSha256: 'f'.repeat(64) } });
    expect(captureRefusal(route)).toMatchObject({ code: 'CARE_PREFERENCE_RECORD_REFUSED', reason: 'CURRENT_PUBLICATION_TIP' });
    updateMeta(currentKey, { ...current, preferenceVersion: '1' });
    expect(captureRefusal(route)).toMatchObject({ code: 'CARE_PREFERENCE_RECORD_REFUSED', reason: 'CATALOGUE_ORDINAL_SET' });
    updateMeta(currentKey, current);

    const other = JSON.parse(JSON.stringify(readMeta(keys().version('2'))));
    other.payload.predecessorRecordDigest = '0'.repeat(64);
    updateMeta(keys().version('2'), other);
    expect(captureRefusal(route)).toMatchObject({ code: 'CARE_PREFERENCE_RECORD_REFUSED', reason: 'CATALOGUE_SIGNATURE' });
  });

  test('shared protected pending blocks allocation, read, source, seed, and preference consumers', async () => {
    const request = preferenceRequest(fixture, 299, 'cm');
    const current = readMeta(keys().current);
    const sourceBefore = fs.readFileSync(fixture.preferencePath);
    const weightBefore = fs.readFileSync(fixture.ledgerPath);
    const lengthBefore = fs.readFileSync(fixture.lengthLedgerPath);
    const profilePath = path.join(fixture.fileFixture.roots.R, fixture.terrariumId,
      `${fixture.residentArchived}.json`);
    const profileBefore = fs.readFileSync(profilePath);
    const catalogueBefore = readMeta(keys().version('1'));
    const publicationPath = path.join(fixture.fileFixture.journalRoot, 'publications', 'publications.jsonl');
    const publicationsBefore = fs.readFileSync(publicationPath);
    const baselineAcquisitions = fixture.fileFixture.costs.careCustody.lockEvents.baselineAcquisitions;
    const pending = {
      format: 'bw-c20-length-preference-pending', version: 1, workflow: 'length_preference',
      scopeKey: scope(), operationId: request.operationId, request,
      requestDigest: policy.canonicalLengthPreferenceRequestDigest(request), expectedCurrent: current,
      toVersion: '2', phase: 'RESERVED', prepared: null, recordDigest: null, publication: null
    };
    const { db } = openAuthorityDatabase(fixture.authorityRoot);
    try { db.prepare('INSERT INTO authority_meta(key,value) VALUES (?,?)').run('care-custody-pending-v1', canonicalJson(pending)); }
    finally { db.close(); }

    const pendingRefusal = expect.objectContaining({ code: 'CARE_AUTHORITY_REFUSED', reason: 'PENDING_UNCERTAIN_APPEND' });
    expect(captureRefusal(() => main.validateSourceAllocations({ authority: fixture.authority,
      enrollmentOrState: fixture.enrollment }))).toMatchObject(pendingRefusal);
    expect(captureRefusal(route)).toMatchObject(pendingRefusal);
    expect(() => main.readLengthPreferenceSource({ authority: fixture.authority,
      enrollmentOrState: fixture.enrollment, filePath: fixture.preferencePath })).toThrow(pendingRefusal);
    expect(() => main.bootstrapCareComponent({ authorityRoot: fixture.authorityRoot,
      trustedPin: fixture.trustedPin, expectedTerrariumId: fixture.terrariumId }))
      .toThrow(expect.objectContaining({ code: 'CARE_CUSTODY_REFUSED', reason: 'PENDING_UNCERTAIN_APPEND' }));
    await expect(fixture.fileFixture.cohort.replaceLengthPreference(preferenceRequest(fixture, 300, 'cm')))
      .rejects.toMatchObject({ code: 'CARE_CUSTODY_REFUSED', reason: 'PENDING_UNCERTAIN_APPEND' });
    await expect(fixture.fileFixture.cohort.appendCare({
      workflow: 'weight_record', terrariumId: fixture.terrariumId, residentId: fixture.residentActive,
      recordId: null, body: careBody({ operationId: '123e4567-e89b-42d3-a456-000000000300',
        contextEpoch: fixture.fileContext.registry.contexts[fixture.terrariumId] })
    })).rejects.toMatchObject({ code: 'CARE_CUSTODY_REFUSED', reason: 'PENDING_UNCERTAIN_APPEND' });
    const profileDoc = JSON.parse(profileBefore.toString('utf8'));
    await expect(fixture.fileFixture.cohort.putProfile({
      transactionId: 'preference-pending-profile-test', terrariumId: fixture.terrariumId,
      residentId: fixture.residentArchived, contextEpoch: fixture.fileContext.registry.contexts[fixture.terrariumId],
      expectedRevision: profileDoc.revision, profile: { story: 'blocked by preference pending', highlights: [] }
    })).rejects.toMatchObject({ code: 'CARE_CUSTODY_REFUSED', reason: 'PENDING_UNCERTAIN_APPEND' });
    const stagePath = path.join(scratch, 'blocked-stage');
    await expect(fixture.fileFixture.cohort.stageCareDelta({
      dbContext: fixture.dbContext, fileContext: fixture.fileContext, source: fixture.source,
      parentVerifiedCut: null, ownedStagingRoot: stagePath, verifiedSeed: fixture.seedRef,
      authority: fixture.authority
    })).rejects.toMatchObject({ code: 'CARE_CUSTODY_REFUSED', reason: 'PENDING_UNCERTAIN_APPEND' });
    expect(fs.existsSync(stagePath)).toBe(false);
    await expect(fixture.fileFixture.cohort.captureCareSeed({
      db: fixture.dbFixture.db, dbContext: fixture.dbContext, fileContext: fixture.fileContext,
      source: fixture.source, stagingRoot: path.join(scratch, 'blocked-seed')
    })).rejects.toMatchObject({ code: 'CARE_CUSTODY_REFUSED', reason: 'PENDING_UNCERTAIN_APPEND' });
    expect(fs.readFileSync(fixture.preferencePath)).toEqual(sourceBefore);
    expect(fs.readFileSync(fixture.ledgerPath)).toEqual(weightBefore);
    expect(fs.readFileSync(fixture.lengthLedgerPath)).toEqual(lengthBefore);
    expect(fs.readFileSync(profilePath)).toEqual(profileBefore);
    expect(readMeta(keys().current)).toEqual(current);
    expect(readMeta(keys().version('1'))).toEqual(catalogueBefore);
    expect(fs.readFileSync(publicationPath)).toEqual(publicationsBefore);
    expect(fixture.fileFixture.costs.careCustody.preference.setterCalls).toBe(0);
    expect(fixture.fileFixture.costs.careCustody.lockEvents.baselineAcquisitions).toBe(baselineAcquisitions);
  });

  test('v9 enrollment and native preflight refuse active source SQL before lock or pending effects', async () => {
    const before = fixture.fileFixture.costs.careCustody.lockEvents.baselineAcquisitions;
    fixture.dbFixture.db.exec('BEGIN IMMEDIATE');
    try {
      await expect(fixture.fileFixture.cohort.replaceLengthPreference(preferenceRequest(fixture, 301, 'cm')))
        .rejects.toMatchObject({ code: 'SOURCE_TRANSACTION_ACTIVE' });
      expect(fixture.fileFixture.costs.careCustody.lockEvents.baselineAcquisitions).toBe(before);
      expect(readMeta('care-custody-pending-v1')).toBeNull();
    } finally { fixture.dbFixture.db.exec('ROLLBACK'); }
    await expect(fixture.fileFixture.cohort.replaceLengthPreference(preferenceRequest(fixture, 303, 'cm')))
      .resolves.toMatchObject({ status: 'NATIVE_COMMITTED', preferenceVersion: '2' });
  });

  test('SQL that becomes active during a genuine baseline-lock retry leaves a blocker before native effects', async () => {
    const lockPath = path.join(fixture.fileFixture.roots.N, fixture.terrariumId,
      'enclosure_baseline.json.mutation-lock');
    let unlock;
    let signalAcquired;
    const acquired = new Promise(resolve => { signalAcquired = resolve; });
    const blocked = new Promise(resolve => { unlock = resolve; });
    const holder = withFileMutationLock(lockPath, async () => {
      signalAcquired();
      await blocked;
    }, { fsImpl: fs });
    await acquired;
    const writing = fixture.fileFixture.cohort.replaceLengthPreference(preferenceRequest(fixture, 302, 'cm'));
    try {
      const until = Date.now() + 3000;
      while (!readMeta('care-custody-pending-v1') && Date.now() < until) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(readMeta('care-custody-pending-v1')).toMatchObject({
        operationId: preferenceRequest(fixture, 302, 'cm').operationId, phase: 'RESERVED'
      });
      fixture.dbFixture.db.exec('BEGIN IMMEDIATE');
      unlock();
      await expect(writing).rejects.toMatchObject({ code: 'SOURCE_TRANSACTION_ACTIVE' });
      expect(fixture.fileFixture.costs.careCustody.preference.setterCalls).toBe(0);
      expect(fs.readdirSync(path.join(fixture.fileFixture.journalRoot, 'intents'))).toEqual([]);
      expect(readMeta('care-custody-pending-v1')).toMatchObject({ phase: 'RESERVED' });
    } finally {
      if (fixture.dbFixture.db.inTransaction) fixture.dbFixture.db.exec('ROLLBACK');
      unlock();
      await holder;
    }
  });

  test('sealed resolver accepts a signed v9 preference tip from the handoff head', async () => {
    fixture.cleanup();
    fixture = await createV9PreferenceFixture({ scratchRoot: path.join(scratch, 'sealed-live-fixture'),
      terrariumId: 'resolver-arbitrary-9', historyRows: 1 });
    await replace(401);
    const tip = readMeta(keys().current);
    expect(tip.preferenceVersion).toBe('2');
    await sealV9Fixture(fixture, path.join(scratch, 'sealed-genesis'));
    const state = main.readAuthenticatedComponentState({ authority: fixture.authority, expectedTerrariumId: fixture.terrariumId });
    expect(main.assertAuthenticatedAllocationFile({ authority: fixture.authority,
      enrollmentOrState: state, filePath: fixture.preferencePath }))
      .toMatchObject({ authenticated: true, role: 'care_preference_current', version: '2' });
    const staleGenesisRefusal = expect.objectContaining({ code: 'STALE_SESSION_FENCE', reason: 'GENESIS_OWNER_STALE' });
    expect(() => main.validateSourceAllocations({ authority: fixture.authority,
      enrollmentOrState: fixture.enrollment })).toThrow(staleGenesisRefusal);
    expect(() => main.assertAuthenticatedAllocationFile({ authority: fixture.authority,
      enrollmentOrState: fixture.enrollment, filePath: fixture.preferencePath })).toThrow(staleGenesisRefusal);
    expect(() => main.readLengthPreferenceSource({ authority: fixture.authority,
      enrollmentOrState: fixture.enrollment, filePath: fixture.preferencePath })).toThrow(staleGenesisRefusal);
    const checkpointPath = path.join(fixture.authorityRoot, 'care-preference-checkpoints', scope(), '2.json');
    const checkpointBytes = fs.readFileSync(checkpointPath);
    expect(require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-cut').sha256Hex(checkpointBytes))
      .toBe(tip.publication.checkpointSha256);
    expect(JSON.parse(checkpointBytes.toString('utf8'))).toMatchObject({
      category: 'care_preference', preferenceVersion: '2', publicationSequence: '1',
      publicationDigest: tip.publication.digest
    });

    fixture.fileFixture.cohort.close();
    const cold = await main.bootstrapCareComponent({ authorityRoot: fixture.authorityRoot,
      trustedPin: fixture.trustedPin, expectedTerrariumId: fixture.terrariumId });
    try {
      expect(cold.source.fileCohort.replaceLengthPreference).toBeDefined();
      expect(cold.careCustodyCosts.preference.historyManifestReads.count).toBeGreaterThan(0);
      expect(cold.careCustodyCosts.preference.historyObjectReads.count).toBeGreaterThan(0);
      expect(cold.careCustodyCosts.preference.hashes.count).toBeGreaterThan(0);
      expect(main.assertAuthenticatedAllocationFile({ authority: cold.authority,
        enrollmentOrState: cold.enrollment, filePath: fixture.preferencePath }))
        .toMatchObject({ authenticated: true, role: 'care_preference_current', version: '2' });
      await cold.source.fileCohort.replaceLengthPreference(preferenceRequest(fixture, 402, 'mm'));
      expect(main.assertAuthenticatedAllocationFile({ authority: cold.authority,
        enrollmentOrState: cold.enrollment, filePath: fixture.preferencePath }))
        .toMatchObject({ authenticated: true, role: 'care_preference_current', version: '3' });
      const currentAnchor = readMeta(keys().version('3')).payload.allocation;
      const genesisAnchor = readMeta(keys().version('1')).payload.allocation;
      expect(currentAnchor.sourcePath).toBe(fixture.preferencePath);
      expect(main.assertAuthenticatedSessionAllocationFile({ authority: cold.authority,
        session: cold.session, filePath: currentAnchor.sourcePath })).toMatchObject({
        authenticated: true, role: 'care_preference_current', version: '3',
        filePath: currentAnchor.sourcePath, linkPath: currentAnchor.retainedPath
      });
      expect(main.assertAuthenticatedSessionAllocationFile({ authority: cold.authority,
        session: cold.session, filePath: genesisAnchor.retainedPath })).toMatchObject({
        authenticated: true, role: 'care_preference_history', version: '1',
        filePath: genesisAnchor.retainedPath, linkPath: genesisAnchor.retainedPath
      });
      expect(main.readLengthPreferenceSource({ authority: cold.authority,
        enrollmentOrState: cold.enrollment, filePath: fixture.preferencePath })).toEqual(
        fs.readFileSync(fixture.preferencePath)
      );
      expect(() => main.validateSourceAllocations({ authority: fixture.authority,
        enrollmentOrState: fixture.enrollment })).toThrow(staleGenesisRefusal);
      expect(() => main.assertAuthenticatedAllocationFile({ authority: fixture.authority,
        enrollmentOrState: fixture.enrollment, filePath: fixture.preferencePath })).toThrow(staleGenesisRefusal);
      expect(() => main.readLengthPreferenceSource({ authority: fixture.authority,
        enrollmentOrState: fixture.enrollment, filePath: fixture.preferencePath })).toThrow(staleGenesisRefusal);
      expect(() => main.readAuthenticatedComponentState({ authority: cold.authority,
        expectedTerrariumId: fixture.terrariumId })).toThrow(expect.objectContaining({
        code: 'CARE_PREFERENCE_RECORD_REFUSED', reason: 'PUBLICATION_TIP_AHEAD_OF_SEALED_CUT'
      }));

      const contextEpoch = cold.fileContext.registry.contexts[fixture.terrariumId];
      const observationPath = path.join(cold.fileContext.roots.N, fixture.terrariumId,
        'observations', '2026-10-01-observations.jsonl');
      expect(require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap')
        .getAuthenticatedBindingForCohort(cold.source.fileCohort).session).toBe(cold.session);
      const historyCountsBefore = {
        chains: cold.careCustodyCosts.preference.chainVerifications.count,
        manifests: cold.careCustodyCosts.preference.historyManifestReads.count,
        objects: cold.careCustodyCosts.preference.historyObjectReads.count
      };
      expect(main.assertAuthenticatedSessionAllocationFile({ authority: cold.authority,
        session: cold.session, filePath: observationPath })).toMatchObject({ authenticated: true, role: 'observation' });
      expect(cold.careCustodyCosts.preference.chainVerifications.count - historyCountsBefore.chains).toBe(2);
      expect(cold.careCustodyCosts.preference.historyManifestReads.count - historyCountsBefore.manifests).toBeGreaterThan(0);
      expect(cold.careCustodyCosts.preference.historyObjectReads.count - historyCountsBefore.objects).toBeGreaterThan(0);
      expect(main.isAllocatedObservationFile(cold.source.fileCohort, observationPath)).toBe(true);
      await cold.source.fileCohort.appendObservation({
        transactionId: 'live-owner-observation-after-preference', terrariumId: fixture.terrariumId,
        record: { timestamp: '2026-10-01T12:00:00.000Z', resident_sighted: true,
          resident_notes: 'Generated live-owner observation after preference update' }
      });
      const profilePath = path.join(cold.fileContext.roots.R, fixture.terrariumId,
        `${fixture.residentArchived}.json`);
      const profileBefore = JSON.parse(fs.readFileSync(profilePath, 'utf8'));
      await cold.source.fileCohort.putProfile({
        transactionId: 'live-owner-profile-after-preference', terrariumId: fixture.terrariumId,
        residentId: fixture.residentArchived, contextEpoch,
        expectedRevision: profileBefore.revision,
        profile: { story: 'Generated live-owner profile update', highlights: [] }
      });
      await cold.source.fileCohort.appendCare({
        workflow: 'weight_record', terrariumId: fixture.terrariumId, residentId: fixture.residentActive,
        recordId: null, body: { operation_id: '123e4567-e89b-42d3-a456-000000000701',
          context_epoch: contextEpoch, source_value: '521', source_unit: 'g', measured_date: '2026-10-02' }
      });
      await cold.source.fileCohort.appendCare({
        workflow: 'length_record', terrariumId: fixture.terrariumId, residentId: fixture.residentActive,
        recordId: null, body: { operation_id: '123e4567-e89b-42d3-a456-000000000702',
          context_epoch: contextEpoch, measurement_type: 'svl', measurement_label: null,
          source_value: '121', source_unit: 'mm', measured_date: '2026-10-02' }
      });

      const stagingRoot = path.join(scratch, 'live-owner-seal');
      const candidate = await cold.source.fileCohort.stageCareDelta({
        dbContext: cold.dbContext, fileContext: cold.fileContext, source: cold.source,
        parentVerifiedCut: cold.base, ownedStagingRoot: stagingRoot, verifiedSeed: cold.seedRef,
        authority: cold.authority
      });
      const verifiedCut = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-verify')
        .verifyComponentDelta({ candidate, parentVerifiedCut: cold.base, stagingRoot });
      await cold.source.fileCohort.commitCareHandoff({
        authority: cold.authority, enrollment: cold.enrollment, source: cold.source,
        session: cold.session, verifiedCut, stagingRoot, expectedHead: cold.authority.readHead()
      });
      const sealed = main.readAuthenticatedComponentState({ authority: cold.authority,
        expectedTerrariumId: fixture.terrariumId });
      expect(main.assertAuthenticatedAllocationFile({ authority: cold.authority,
        enrollmentOrState: sealed, filePath: fixture.preferencePath }))
        .toMatchObject({ authenticated: true, role: 'care_preference_current', version: '3' });
    } finally { cold.close(); }
  });

  test('pending authorization requires the live private cap, exact pending tuple, and unreleased owner', () => {
    const operations = createCareOperationRegistry();
    const lifecycle = new WeakMap();
    const activeByCohort = new WeakMap();
    const cohort = Object.freeze({});
    const binding = { cohort, lengthEnabled: true, lengthPreferenceEnabled: true, inst: {}, source: {}, authority: {}, costs: {} };
    let pending = null;
    let ownerSeenByHistory = null;
    const current = {
      format: 'bw-c20-length-preference-current', version: 1, scopeKey: 'scope',
      preferenceVersion: '1', recordDigest: 'a'.repeat(64), manifestDigest: 'b'.repeat(64), publication: null
    };
    const request = { workflow: 'length_preference', operationId: '123e4567-e89b-42d3-a456-000000000801',
      terrariumId: 'resolver-arbitrary-9', residentId: 'resident-1', body: { context_epoch: 'c'.repeat(64), unit: 'cm' } };
    const digest = 'd'.repeat(64);
    const ops = createCarePreferenceOperationOps({
      operations, lifecycle, activeByCohort,
      getBinding: value => value === cohort ? binding : null,
      assertSourcePair: () => true, assertPendingBeforeBaseline: () => true,
      assertHistoryMatchesCurrent: (_binding, owner) => { ownerSeenByHistory = owner; return { weight: true, length: true }; },
      assertCadencePin: () => true, withCareCadence: async (_cohort, work) => work(() => true),
      readMeta: (_inst, key) => key === 'care-custody-pending-v1' ? pending : null,
      pendingKey: 'care-custody-pending-v1', custodyRefusal: (reason, detail) => Object.assign(
        new Error(`${reason}:${detail}`), { code: 'CARE_CUSTODY_REFUSED', reason }
      ), refusal: (reason, detail) => Object.assign(new Error(`${reason}:${detail}`), { code: 'CARE_AUTHORITY_REFUSED', reason }),
      canonicalJson, assertVerifiedHistoriesOperationAvailable: () => true
    });
    const cap = ops.issuePreferenceOperation(cohort, request, digest, current, '2');
    pending = { workflow: 'length_preference', operationId: request.operationId, requestDigest: digest,
      request, expectedCurrent: current, toVersion: '2' };
    expect(ops.assertPreferenceOperationBoundary(cap, 'test-owner')).toBe(true);
    expect(ops.assertPreferenceHistories(cohort, cap)).toEqual({ weight: true, length: true });
    expect(ownerSeenByHistory).toBe(cap);
    expect(ops.assertSessionPendingAllowed(cohort)).toBe(cap);

    const forged = { ...cap };
    expect(() => ops.assertPreferenceOperationBoundary(forged, 'forged'))
      .toThrow(expect.objectContaining({ code: 'FORGED_CARE_OPERATION_CAPABILITY' }));
    const foreignPending = { ...pending, operationId: '123e4567-e89b-42d3-a456-000000000802' };
    pending = foreignPending;
    expect(() => ops.assertPreferenceOperationBoundary(cap, 'foreign'))
      .toThrow(expect.objectContaining({ reason: 'PREFERENCE_PENDING_OWNER_MISMATCH' }));
    pending = { ...foreignPending, operationId: request.operationId, expectedCurrent: { ...current, preferenceVersion: '4' } };
    expect(() => ops.assertSessionPendingAllowed(cohort)).toThrow(
      expect.objectContaining({ reason: 'PENDING_UNCERTAIN_APPEND' })
    );
    pending = { ...foreignPending, operationId: request.operationId, request: { ...request, body: { ...request.body, unit: 'mm' } } };
    expect(() => ops.assertPreferenceHistories(cohort, cap))
      .toThrow(expect.objectContaining({ reason: 'PREFERENCE_PENDING_OWNER_MISMATCH' }));

    pending = { ...foreignPending, operationId: request.operationId, request, expectedCurrent: current, toVersion: '2' };
    ops.releasePreferenceOperation(cap);
    expect(activeByCohort.has(cohort)).toBe(false);
    expect(() => ops.assertPreferenceOperationBoundary(cap, 'released'))
      .toThrow(expect.objectContaining({ reason: 'PREFERENCE_OPERATION_INVALID' }));
    expect(() => ops.issuePreferenceOperation(cohort,
      { ...request, operationId: '123e4567-e89b-42d3-a456-000000000803' }, 'e'.repeat(64), current, '2'))
      .toThrow(expect.objectContaining({ reason: 'PENDING_UNCERTAIN_APPEND' }));
  });
});
