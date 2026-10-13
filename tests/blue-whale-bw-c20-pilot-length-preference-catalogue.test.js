'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { canonicalJson } = require('../tools/blue-whale/bw-c20-durable-admission/db-projection');
const { createCarePreferenceHistoryStore } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-care-preference-history');
const { scopeKey } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-care-preference-records');
const { computeSourceContractBindings } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-contract');
const { createEnrolledCareFixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-care-fixtures');
const { openAuthorityDatabase } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-store');
const {
  createV9PreferenceFixture, withAuthorityDb
} = require('./helpers/bw-c20-preference-custody-fixtures');

const main = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
const authorityCrypto = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-crypto');

function snapshotPrivateTree(root) {
  if (!fs.existsSync(root)) return null;
  const snapshot = [];
  const pending = [{ absolute: root, relative: '' }];
  while (pending.length) {
    const directory = pending.pop();
    for (const entry of fs.readdirSync(directory.absolute, { withFileTypes: true })) {
      const absolute = path.join(directory.absolute, entry.name);
      const relative = path.join(directory.relative, entry.name);
      const stat = fs.lstatSync(absolute, { bigint: true });
      if (stat.isDirectory()) {
        snapshot.push({ path: relative, type: 'directory', mode: String(stat.mode & 0o7777n) });
        pending.push({ absolute, relative });
      } else if (stat.isFile()) {
        snapshot.push({ path: relative, type: 'file', mode: String(stat.mode & 0o7777n),
          dev: String(stat.dev), ino: String(stat.ino), nlink: String(stat.nlink),
          bytes: fs.readFileSync(absolute).toString('base64') });
      } else snapshot.push({ path: relative, type: 'other' });
    }
  }
  return snapshot.sort((a, b) => a.path.localeCompare(b.path));
}

describe('BW-C20 v9 length-preference genesis catalogue', () => {
  let scratch;
  let fixture;

  beforeEach(async () => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-pref-catalogue-'));
    fs.chmodSync(scratch, 0o700);
    fixture = await createV9PreferenceFixture({ scratchRoot: path.join(scratch, 'fixture'), terrariumId: 'arbitrary-7' });
  });

  afterEach(() => fixture?.cleanup());

  function currentMeta(db, key) {
    const row = db.prepare('SELECT value FROM authority_meta WHERE key=?').get(key);
    return row ? JSON.parse(row.value) : null;
}

  test('enrolls actual native-generated present bytes as signed allocation v2 and ordinal-one H genesis', () => {
    const allocationRow = withAuthorityDb(fixture, db => db.prepare(
      'SELECT allocation_record_json,signed_enrollment_json,enrollment_sha256 FROM authority_enrollments WHERE terrarium_id=?'
    ).get(fixture.terrariumId));
    const allocation = JSON.parse(allocationRow.allocation_record_json);
    const enrollment = JSON.parse(allocationRow.signed_enrollment_json).payload;
    expect(enrollment.contractVersion).toBe(9);
    expect(enrollment.writerEnvelope).toBe('native-research-component-observation-profile-care-weight-length-preference-v9');
    expect(enrollment.enabledCohorts).toEqual([
      'observation_append', 'profile_put', 'profile_delete', 'care_append', 'care_length_append', 'care_preference_replace'
    ]);
    expect(allocation).toMatchObject({
      format: 'bw-c20-source-allocation-record', version: 2, lengthEnabled: true,
      lengthPreferenceEnabled: true, preferenceGenesis: {
        root: 'N', path: `${fixture.terrariumId}/care/resident-length-preferences.json`,
        preferenceVersion: '1', nativeDocumentVersion: 1
      }
    });
    expect(Object.keys(allocation).sort()).toEqual([
      'care', 'db', 'enrolledAtMs', 'epoch', 'format', 'journal', 'lengthEnabled',
      'lengthPreferenceEnabled', 'observations', 'preferenceGenesis', 'roots', 'terrariumId', 'version'
    ]);

    const genesis = allocation.preferenceGenesis;
    const scope = scopeKey({ authorityId: fixture.authority.authorityId, terrariumId: fixture.terrariumId });
    expect(genesis.scopeKey).toBe(scope);
    expect(genesis.nativeContextEpoch).toBe(fixture.fileContext.registry.contexts[fixture.terrariumId]);
    expect(genesis.seedCommitment).toMatchObject({
      seedSha256: fixture.seedRef.sha256,
      byteLength: fs.readFileSync(fixture.preferencePath).length,
      objectHash: genesis.history.manifest.objectHash
    });
    const sourceBytes = fs.readFileSync(fixture.preferencePath);
    expect(fs.readFileSync(genesis.allocation.retainedPath).equals(sourceBytes)).toBe(true);
    expect(JSON.parse(sourceBytes.toString('utf8')).residents[fixture.residentActive].unit).toBe('mm');
    for (const name of ['sourcePath', 'retainedPath']) {
      const file = name === 'sourcePath' ? fixture.preferencePath : genesis.allocation.retainedPath;
      const stat = fs.lstatSync(file, { bigint: true });
      expect(stat.isFile()).toBe(true);
      expect(stat.mode & 0o777n).toBe(0o600n);
      expect(stat.nlink).toBe(2n);
    }

    const history = createCarePreferenceHistoryStore({ root: path.join(fixture.authorityRoot, 'care-preference-history') });
    const chain = history.verifyChain({ scopeKey: scope, expectedTipVersion: '1', expectedTipDigest: genesis.history.manifestDigest });
    expect(chain.versions).toHaveLength(1);
    expect(chain.versions[0].bytes.equals(sourceBytes)).toBe(true);
    expect(fixture.fileFixture.costs.careCustody.preference.historyObjectWrites.count).toBeGreaterThan(0);
    expect(genesis.history.manifest).toMatchObject({ ordinal: '1', predecessorDigest: null,
      byteLength: sourceBytes.length, objectHash: genesis.seedCommitment.objectHash });

    const keys = withAuthorityDb(fixture, db => ({
      catalogue: currentMeta(db, `care-preference-version-v1:${scope}:1`),
      current: currentMeta(db, `care-preference-current-v1:${scope}`),
      pending: currentMeta(db, 'care-custody-pending-v1')
    }));
    expect(keys.pending).toBeNull();
    expect(keys.current).toEqual({
      format: 'bw-c20-length-preference-current', version: 1, scopeKey: scope,
      preferenceVersion: '1', recordDigest: expect.any(String),
      manifestDigest: genesis.history.manifestDigest, publication: null
    });
    expect(keys.catalogue).toMatchObject({
      payload: { format: 'bw-c20-length-preference-version', version: 1,
        preferenceVersion: '1', predecessorRecordDigest: null, request: null, requestDigest: null },
      signature: expect.stringMatching(/^[a-f0-9]{128}$/)
    });
    expect(authorityCrypto.verifyFramedAttestation({
      publicKey: authorityCrypto.loadPublicKey(fixture.trustedPin.publicKeyPem),
      domain: authorityCrypto.DOMAIN_LENGTH_PREFERENCE_VERSION,
      payload: keys.catalogue.payload, signatureHex: keys.catalogue.signature
    })).toBe(true);
    expect(authorityCrypto.computeAttestationSha256(authorityCrypto.DOMAIN_LENGTH_PREFERENCE_VERSION,
      keys.catalogue.payload)).toBe(keys.current.recordDigest);
    expect(canonicalJson(keys.catalogue.payload.allocation)).toBe(canonicalJson(genesis.allocation));
  });

  test('refuses an unallocated hardlinked ordinary profile before signed v9 enrollment capture', async () => {
    const candidateRoot = path.join(scratch, 'unallocated-profile-hardlink');
    const terrariumId = 'unallocated-profile-7';
    const aliasPath = path.join(candidateRoot, 'extra-profile-hardlink.json');
    let profilePath;
    let profileBytes;
    let fileCohort;
    let candidateFixture;
    let refusal;
    try {
      candidateFixture = await createEnrolledCareFixture({
        scratchRoot: candidateRoot, terrariumId, historyRows: 0,
        lengthEnabled: true, lengthPreferenceEnabled: true,
        beforeEnroll: async ({ source }) => {
          fileCohort = source.fileCohort;
          const profileDirectory = path.join(candidateRoot, 'files', 'R', terrariumId);
          const names = fs.readdirSync(profileDirectory).filter(name => name.endsWith('.json')).sort();
          expect(names.length).toBeGreaterThan(0);
          profilePath = path.join(profileDirectory, names[0]);
          profileBytes = fs.readFileSync(profilePath);
          fs.linkSync(profilePath, aliasPath);
        }
      });
    } catch (error) { refusal = error; }

    try {
      if (candidateFixture) {
        throw new Error('Unallocated hardlink was accepted into v9 enrollment');
      }
      expect(refusal).toMatchObject({ code: 'UNENROLLED_ALLOCATION_FILE' });
      expect(profilePath).toBeDefined();
      expect(fs.readFileSync(profilePath)).toEqual(profileBytes);
      expect(fs.readFileSync(aliasPath)).toEqual(profileBytes);
      expect(fs.lstatSync(profilePath).nlink).toBe(2);

      const authorityRoot = path.join(candidateRoot, 'authority');
      const historyRoot = path.join(authorityRoot, 'care-preference-history');
      const residueAfterRefusal = snapshotPrivateTree(historyRoot);
      const { db } = openAuthorityDatabase(authorityRoot);
      try {
        const enrollment = db.prepare('SELECT signed_enrollment_json,allocation_record_json FROM authority_enrollments WHERE terrarium_id=?')
          .get(terrariumId);
        expect(enrollment).toBeUndefined();
        const preferenceAuthorityRows = db.prepare(
          "SELECT key FROM authority_meta WHERE key LIKE 'care-preference-current-v1:%' OR key LIKE 'care-preference-version-v1:%'"
        ).all();
        expect(preferenceAuthorityRows).toEqual([]);
      } finally { db.close(); }
      // Capture the actual failed-preparation residue; the test makes no claim that
      // no filesystem preparation occurred before the allocation-file refusal.
      expect(snapshotPrivateTree(historyRoot)).toEqual(residueAfterRefusal);
    } finally {
      if (candidateFixture) candidateFixture.cleanup();
      else if (typeof fileCohort?.close === 'function') fileCohort.close();
      fs.rmSync(candidateRoot, { recursive: true, force: true });
    }
  });

  test('the private authority source resolver admits current genesis and the raw v2 filename validator does not', () => {
    const binding = main.validateSourceAllocations({ authority: fixture.authority, enrollmentOrState: fixture.enrollment });
    expect(binding).toMatchObject({ format: 'bw-c20-source-allocation-binding', version: 1,
      terrariumId: fixture.terrariumId });
    expect(main.assertAuthenticatedAllocationFile({
      authority: fixture.authority, enrollmentOrState: fixture.enrollment, filePath: fixture.preferencePath
    })).toMatchObject({ authenticated: true, role: 'care_preference_current', version: '1' });
    const record = JSON.parse(withAuthorityDb(fixture, db => db.prepare(
      'SELECT allocation_record_json FROM authority_enrollments WHERE terrarium_id=?'
    ).get(fixture.terrariumId).allocation_record_json));
    const preferenceScope = scopeKey({ authorityId: fixture.authority.authorityId, terrariumId: fixture.terrariumId });
    const rawAllocation = require('../tools/blue-whale/bw-c20-durable-admission/pilot-source-allocation');
    expect(() => rawAllocation.validateSourceAllocationRecord({ allocationRecord: record }))
      .toThrow(expect.objectContaining({ code: 'INVALID_ALLOCATION_RECORD', reason: 'RAW_VERSION_UNSUPPORTED' }));
    expect(() => rawAllocation.assertAuthenticatedAllocationFile({ allocationRecord: record, filePath: record.db.sourcePath }))
      .toThrow(expect.objectContaining({ code: 'INVALID_ALLOCATION_RECORD', reason: 'RAW_VERSION_UNSUPPORTED' }));
    expect(() => rawAllocation.assertAuthenticatedAllocationFile({ allocationRecord: record, filePath: fixture.preferencePath }))
      .toThrow(expect.objectContaining({ code: 'INVALID_ALLOCATION_RECORD', reason: 'RAW_VERSION_UNSUPPORTED' }));

    const objectPath = path.join(fixture.authorityRoot, 'care-preference-history', preferenceScope, 'versions', '1.bin');
    const heldObject = path.join(scratch, 'held-history-object.bin');
    fs.renameSync(objectPath, heldObject);
    try {
      expect(() => rawAllocation.validateSourceAllocationRecord({ allocationRecord: record }))
        .toThrow(expect.objectContaining({ code: 'INVALID_ALLOCATION_RECORD', reason: 'RAW_VERSION_UNSUPPORTED' }));
      expect(() => rawAllocation.assertAuthenticatedAllocationFile({ allocationRecord: record,
        filePath: fixture.preferencePath }))
        .toThrow(expect.objectContaining({ code: 'INVALID_ALLOCATION_RECORD', reason: 'RAW_VERSION_UNSUPPORTED' }));
      expect(() => main.assertAuthenticatedAllocationFile({ authority: fixture.authority,
        enrollmentOrState: fixture.enrollment, filePath: fixture.preferencePath }))
        .toThrow(expect.objectContaining({ code: 'CARE_PREFERENCE_HISTORY_REFUSED', reason: 'VERSION_OBJECT_SET_MISMATCH' }));
    } finally { fs.renameSync(heldObject, objectPath); }

    const heldSource = `${fixture.preferencePath}.held`;
    fs.renameSync(fixture.preferencePath, heldSource);
    try {
      expect(() => rawAllocation.assertAuthenticatedAllocationFile({ allocationRecord: record,
        filePath: fixture.preferencePath }))
        .toThrow(expect.objectContaining({ code: 'INVALID_ALLOCATION_RECORD', reason: 'RAW_VERSION_UNSUPPORTED' }));
    } finally { fs.renameSync(heldSource, fixture.preferencePath); }
  });

  test.each([
    [{ lengthPreferenceEnabled: true }],
    [{ careEnabled: true, lengthPreferenceEnabled: true }],
    [{ careEnabled: true, lengthEnabled: true, lengthPreferenceEnabled: true, continuityEnabled: true }],
    [{ careEnabled: true, lengthEnabled: true, lengthPreferenceEnabled: true, birthEnabled: true }],
    [{ careEnabled: true, lengthEnabled: true, lengthPreferenceEnabled: true, reservedPublication: true }],
    [{ careEnabled: true, lengthEnabled: true, lengthPreferenceEnabled: true, recoveryEnabled: true }],
    [{ careEnabled: true, lengthEnabled: true, lengthPreferenceEnabled: true, authOutboxEnabled: true }]
  ])('rejects unsupported v9 preference option combinations %j', options => {
    expect(() => computeSourceContractBindings(options)).toThrow(expect.objectContaining({ code: 'SOURCE_CONTRACT_MISMATCH' }));
  });
});
