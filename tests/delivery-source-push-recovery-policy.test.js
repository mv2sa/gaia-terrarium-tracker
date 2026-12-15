'use strict';

const crypto = require('crypto');
const path = require('path');
const policy = require('../scripts/delivery/source-push-recovery-policy');

const { MAX_PLAN_BYTES, MAX_APPROVAL_BYTES, MAX_BOUND_FILE_BYTES } = policy;
const planDomain = 'source-push-recovery-plan-v1';
const snapshotDomain = 'source-push-recovery-snapshot-v1';
const proofDomain = 'source-push-recovery-proof-v1';
const implementationDomain = 'source-push-recovery-implementation-v1';
const id = 'a'.repeat(32);
const hash = character => character.repeat(64);
const oid = character => character.repeat(40);
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const omit = (value, key) => Object.fromEntries(Object.entries(value).filter(([name]) => name !== key));

let inode;
function directory(filePath) {
  return { path: filePath, device: '1', inode: String(++inode), uid: 1000, mode: 0o700 };
}
function file(filePath, sha256 = hash('f')) {
  return { path: filePath, device: '1', inode: String(++inode), uid: 1000, mode: 0o600,
    nlink: 1, size: 10, mtimeNs: '100', ctimeNs: '200', sha256 };
}
function sealSnapshot(directories, files) {
  directories.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const value = { directories, files };
  return { ...value, sha256: policy.domainHash(snapshotDomain, value) };
}
function makePlan() {
  inode = 0;
  const commonPath = '/synthetic/work/.git';
  const registryPath = path.join(commonPath, 'delivery-source-v1');
  const storePath = path.join(registryPath, 'operations');
  const repo = 'example/terrarium';
  const base = 'main';
  const scopeId = digest(Buffer.from(JSON.stringify([repo, base])));
  const operationId = 'b'.repeat(32);
  const raw = sealSnapshot([
    directory(storePath), directory(path.join(registryPath, `${operationId}.locator`))
  ], [
    file(path.join(storePath, `${operationId}.json`)),
    file(path.join(registryPath, `${operationId}.locator`, 'binding.json'))
  ]);
  const predecessorOwner = { pid: 200, boot: 'boot-1', ticks: '777', token: 'c'.repeat(32) };
  const requestId = 'd'.repeat(32);
  const nativeRoot = path.join(commonPath, 'delivery-supervision-v1', requestId);
  const manifest = sealSnapshot([directory(nativeRoot)], [
    file(path.join(nativeRoot, '1.json')),
    file(path.join(nativeRoot, 'binding.json')),
    file(path.join(nativeRoot, 'head.json')),
    file(path.join(nativeRoot, 'registry.json')),
    file(path.join(nativeRoot, 'seal.json'))
  ]);
  const nativeProof = {
    policy: 'absent-same-boot-v1', bootId: 'boot-1', requestId, registryId: 'e'.repeat(32),
    registryDigest: hash('1'),
    supervisor: { pid: 201, pgid: 201, bootId: 'boot-1', start: '778' },
    owner: { pid: predecessorOwner.pid, pgid: predecessorOwner.pid, bootId: predecessorOwner.boot, start: predecessorOwner.ticks },
    groups: [], coordinators: [], manifest, sha256: ''
  };
  nativeProof.sha256 = policy.domainHash(proofDomain, omit(nativeProof, 'sha256'));
  const pin = { repo, head: oid('1'), tree: oid('2'), branch: 'recovery/successor', base,
    baseOid: oid('3') };
  const descriptor = { artifactPath: '/private/review/review.json', artifactSha256: hash('4'),
    reviewerIdentity: 'independent-reviewer', reviewerSession: 'review-session',
    operatorSession: 'owner-session', authorSession: 'author-session' };
  const review = { descriptor, operatorIdentity: 'repository-owner', authorIdentity: 'source-author',
    file: file(descriptor.artifactPath, descriptor.artifactSha256) };
  const implementation = { checkout: directory('/synthetic/work'), gitDir: directory(commonPath),
    head: pin.head, tree: pin.tree, sourceDigest: hash('5'), policyDigest: hash('6'), sha256: '' };
  implementation.sha256 = policy.domainHash(implementationDomain, {
    head: implementation.head, tree: implementation.tree, sourceDigest: implementation.sourceDigest,
    policyDigest: implementation.policyDigest
  });
  const value = {
    version: 1, kind: 'source-push-recovery-plan', scope: 'terminated-ambiguous-push-successor-v1', planId: '',
    intentId: '7'.repeat(32), createdAt: 100000, expiresAt: 100000 + 900000, bootId: 'boot-1',
    journal: { common: directory(commonPath), registry: directory(registryPath), store: directory(storePath), scopeId },
    predecessor: { operationId, generation: 4, bindingDigest: hash('8'), kind: 'push', outcome: 'unknown',
      hasIntent: true, owner: predecessorOwner, raw,
      reservation: file(path.join(registryPath, `${scopeId}.lock`, 'owner.json')) },
    nativeProof,
    successor: { kind: 'push', pin, destinationRef: `refs/heads/${pin.branch}`, expectedRemoteOid: '0'.repeat(40),
      acceptance: { runId: 'candidate-run-1', fingerprint: hash('9'), candidateTree: pin.tree, comparisonBase: pin.baseOid },
      review },
    implementation,
    bootstrap: { unmerged: true, publicationHead: pin.head },
    releasePolicy: 'verified-successor-only'
  };
  value.planId = policy.domainHash(planDomain, omit(value, 'planId'));
  return value;
}

function resealPlan(value) {
  const resealSnapshot = snapshot => {
    if (Array.isArray(snapshot.directories) && Array.isArray(snapshot.files)) {
      snapshot.sha256 = policy.domainHash(snapshotDomain, { directories: snapshot.directories, files: snapshot.files });
    }
  };
  if (value.predecessor?.raw) resealSnapshot(value.predecessor.raw);
  if (value.nativeProof?.manifest) {
    resealSnapshot(value.nativeProof.manifest);
    if (value.nativeProof.bootId && value.nativeProof.requestId && value.nativeProof.registryId &&
        value.nativeProof.registryDigest && value.nativeProof.supervisor && value.nativeProof.owner &&
        Array.isArray(value.nativeProof.groups) && Array.isArray(value.nativeProof.coordinators) && value.nativeProof.manifest.sha256) {
      value.nativeProof.sha256 = policy.domainHash(proofDomain, omit(value.nativeProof, 'sha256'));
    }
  }
  if (value.implementation?.head && value.implementation.tree && value.implementation.sourceDigest && value.implementation.policyDigest) {
    value.implementation.sha256 = policy.domainHash(implementationDomain, {
      head: value.implementation.head, tree: value.implementation.tree,
      sourceDigest: value.implementation.sourceDigest, policyDigest: value.implementation.policyDigest
    });
  }
  try { value.planId = policy.domainHash(planDomain, omit(value, 'planId')); } catch (_) { /* malformed input remains malformed */ }
  return value;
}

function approvalFor(plan) {
  const bytes = policy.canonicalBytes(plan);
  return {
    version: 1, kind: 'source-push-recovery-approval', scope: plan.scope, planId: plan.planId,
    planFileSha256: digest(bytes), intentId: plan.intentId,
    owner: { identity: plan.successor.review.operatorIdentity,
      sessionId: plan.successor.review.descriptor.operatorSession, attested: true },
    createdAt: plan.createdAt + 100, expiresAt: plan.expiresAt - 100,
    acknowledgments: { predecessorOutcome: 'unknown', predecessorAttribution: 'unproven',
      predecessorNoEffectProven: false, noPredecessorReplay: true, noPredecessorRefWrites: true, oneUse: true,
      postTransferFailure: 'retain-successor-reservation', unmergedBootstrap: plan.bootstrap.unmerged }
  };
}

function atPath(value, keys) { return keys.reduce((current, key) => current[key], value); }
function makeMalformedPlan(change) {
  const value = makePlan();
  change(value);
  return resealPlan(value);
}

describe('source push recovery pure policy', () => {
  test('parses canonical plan, binds all subordinate hashes, and freezes the parsed JSON tree', () => {
    const raw = policy.canonicalBytes(makePlan());
    const parsed = policy.parsePlan(raw);
    expect(parsed.planId).toBe(makePlan().planId);
    expect(policy.parsePlan(raw.toString('utf8'))).toEqual(parsed);
    expect(policy.parsePlan(new Uint8Array(raw))).toEqual(parsed);
    expect(policy.parsePlan(makePlan())).toEqual(parsed);
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(Object.isFrozen(parsed.journal.common)).toBe(true);
    expect(Object.isFrozen(parsed.predecessor.raw.files)).toBe(true);
    expect(Object.isFrozen(parsed.nativeProof.manifest.files[0])).toBe(true);
    expect(Object.isFrozen(parsed.successor.review.descriptor)).toBe(true);
  });

  test('accepts a verified nonzero destination OID, a null predecessor outcome, and a sticky system directory descriptor', () => {
    const value = makePlan();
    value.successor.expectedRemoteOid = oid('a');
    value.predecessor.outcome = null;
    value.implementation.checkout = { ...value.implementation.checkout, path: '/tmp', uid: 0, mode: 0o1777 };
    resealPlan(value);
    const parsed = policy.parsePlan(policy.canonicalBytes(value));
    expect(parsed.successor.expectedRemoteOid).toBe(oid('a'));
    expect(parsed.journal.common.mode).toBe(0o700);
    expect(parsed.predecessor.raw.files[0].mode).toBe(0o600);
    expect(parsed.predecessor.outcome).toBeNull();
  });

  test('matches the source journal scope digest using a lowercase repository identity and the pinned base', () => {
    const value = makePlan();
    value.successor.pin.repo = 'Example/Terrarium';
    resealPlan(value);
    expect(policy.parsePlan(policy.canonicalBytes(value)).journal.scopeId)
      .toBe(digest(Buffer.from(JSON.stringify(['example/terrarium', 'main']))));
  });

  test('accepts bounded same-boot native group and coordinator identities', () => {
    const value = makePlan();
    value.nativeProof.groups = [{ pid: 202, pgid: 202, bootId: value.bootId, start: '779' }];
    value.nativeProof.coordinators = [{ pid: 203, pgid: 203, bootId: value.bootId, start: '780' }];
    resealPlan(value);
    expect(policy.parsePlan(policy.canonicalBytes(value)).nativeProof.groups).toHaveLength(1);
  });

  test('accepts bound approval and returns the same immutable approval with its exact plan and intent bindings', () => {
    const plan = policy.parsePlan(policy.canonicalBytes(makePlan()));
    const rawApproval = policy.canonicalBytes(approvalFor(plan));
    const approval = policy.parseApproval(rawApproval);
    expect(policy.parseApproval(rawApproval.toString('utf8'))).toEqual(approval);
    expect(policy.parseApproval(new Uint8Array(rawApproval))).toEqual(approval);
    expect(policy.parseApproval(approvalFor(plan))).toEqual(approval);
    const checked = policy.validateApproval(approval, { plan, planFileSha256: digest(policy.canonicalBytes(plan)),
      now: plan.createdAt + 200, bootId: plan.bootId });
    expect(checked).toBe(approval);
    expect(Object.isFrozen(checked.owner)).toBe(true);
    expect(Object.isFrozen(checked.acknowledgments)).toBe(true);
  });

  test('uses the fixed intent domain and derives the existing source-journal review identity shape', () => {
    const plan = policy.parsePlan(policy.canonicalBytes(makePlan()));
    const intent = policy.semanticIntent(plan);
    const identity = policy.reviewIdentity(plan.successor.review);
    expect(plan.planId).toBe('01a2ac2b727a3747736e7b3cac16b6cb7aab08b09c7d3951050741b7b6a5428c');
    expect(intent).toBe('3b06ee1436dab0dccc78c7a9097ba886d00db90d4aeb354ef7669db9a6d18cc6');
    expect(intent).toMatch(/^[a-f0-9]{64}$/);
    expect(identity).toEqual({ policy: 'local-independent-v1', artifactDigest: plan.successor.review.descriptor.artifactSha256,
      reviewId: 'cc6abba1332e589e8e65a5878e2be9a96ca4504e7fd56e7f2f1c83b0b173e5a9' });
    expect(policy.semanticIntent(makeMalformedPlan(value => { value.bootstrap.unmerged = false; }))).not.toBe(intent);
    expect(policy.reviewIdentity({ ...plan.successor.review, authorIdentity: 'different-author' }).reviewId).not.toBe(identity.reviewId);
  });

  const planObjects = [
    [], ['journal'], ['journal', 'common'], ['journal', 'registry'], ['journal', 'store'],
    ['predecessor'], ['predecessor', 'owner'], ['predecessor', 'raw'], ['predecessor', 'raw', 'directories', 0],
    ['predecessor', 'raw', 'files', 0], ['predecessor', 'reservation'], ['nativeProof'], ['nativeProof', 'supervisor'],
    ['nativeProof', 'owner'], ['nativeProof', 'manifest'], ['nativeProof', 'manifest', 'directories', 0],
    ['nativeProof', 'manifest', 'files', 0], ['successor'], ['successor', 'pin'], ['successor', 'acceptance'],
    ['successor', 'review'], ['successor', 'review', 'descriptor'], ['successor', 'review', 'file'],
    ['implementation'], ['implementation', 'checkout'], ['implementation', 'gitDir'], ['bootstrap']
  ];
  test.each(planObjects.map(keys => [keys.length ? keys.join('.') : 'plan', keys]))
    ('rejects unknown keys at every plan object level (%s)', (_label, keys) => {
      const value = makePlan();
      atPath(value, keys).unexpected = true;
      resealPlan(value);
      expect(() => policy.parsePlan(policy.canonicalBytes(value))).toThrow();
    });
  test.each(planObjects.map(keys => [keys.length ? keys.join('.') : 'plan', keys]))
    ('rejects missing required keys at every plan object level (%s)', (_label, keys) => {
      const value = makePlan(), target = atPath(value, keys), first = Object.keys(target)[0];
      delete target[first]; resealPlan(value);
      expect(() => policy.parsePlan(policy.canonicalBytes(value))).toThrow();
    });

  test.each([
    ['journal', value => { value.journal.scopeId = hash('a'); }],
    ['default journal store path', value => { value.journal.store.path = path.join(value.journal.registry.path, 'alternate'); }],
    ['successor default branch', value => { value.successor.pin.branch = value.successor.pin.base; }],
    ['successor kind', value => { value.successor.kind = 'merge'; }],
    ['fully-qualified source ref', value => { value.successor.pin.branch = 'refs/heads/not-short'; }],
    ['double-slash source ref', value => { value.successor.pin.branch = 'branch//name'; }],
    ['invalid ref rejected by the source ref validator', value => { value.successor.pin.branch = '-invalid'; }],
    ['destination ref', value => { value.successor.destinationRef = 'refs/heads/elsewhere'; }],
    ['remote oid length', value => { value.successor.expectedRemoteOid = '0'.repeat(64); }],
    ['remote oid syntax', value => { value.successor.expectedRemoteOid = 'z'.repeat(40); }],
    ['acceptance tree', value => { value.successor.acceptance.candidateTree = oid('a'); }],
    ['acceptance base', value => { value.successor.acceptance.comparisonBase = oid('a'); }],
    ['raw predecessor file path', value => { value.predecessor.raw.files[0].path = '/arbitrary/target'; }],
    ['reservation path', value => { value.predecessor.reservation.path = '/arbitrary/lock'; }],
    ['native owner binding', value => { value.nativeProof.owner.pid += 1; }],
    ['native supervisor aliases predecessor owner', value => {
      value.nativeProof.supervisor.pid = value.nativeProof.owner.pid;
      value.nativeProof.supervisor.start = value.nativeProof.owner.start;
    }],
    ['native request file set', value => { value.nativeProof.manifest.files.pop(); }],
    ['review path binding', value => { value.successor.review.file.path = '/private/another.json'; }],
    ['review digest binding', value => { value.successor.review.file.sha256 = hash('a'); }],
    ['implementation head', value => { value.implementation.head = oid('a'); }],
    ['implementation tree', value => { value.implementation.tree = oid('a'); }],
    ['bootstrap publication head', value => { value.bootstrap.publicationHead = oid('a'); }]
  ])('rejects invalid plan semantic binding: %s', (_label, change) => {
    const value = makeMalformedPlan(change);
    expect(() => policy.parsePlan(policy.canonicalBytes(value))).toThrow();
  });

  test.each([
    ['non-positive expiry interval', value => { value.expiresAt = value.createdAt; }],
    ['invalid expiry type', value => { value.expiresAt = 'never'; }],
    ['unknown nested key', value => { value.nativeProof.groups.push({ pid: 2 }); }],
    ['invalid predecessor outcome', value => { value.predecessor.outcome = 'verified'; }],
    ['predecessor boot mismatch', value => { value.predecessor.owner.boot = 'other-boot'; }],
    ['invalid native group count', value => { value.nativeProof.groups = Array.from({ length: 33 }, () => ({ pid: 202, pgid: 202, bootId: value.bootId, start: '800' })); }],
    ['invalid coordinator count', value => { value.nativeProof.coordinators = Array.from({ length: 65 }, () => ({ pid: 203, pgid: 203, bootId: value.bootId, start: '801' })); }],
    ['invalid native file maximum', value => { value.nativeProof.manifest.files.push(...Array.from({ length: 128 }, (_, index) => file(`/extra/${index}`))); }],
    ['invalid raw file count', value => { value.predecessor.raw.files.push(file('/extra')); }],
    ['invalid raw directory maximum', value => { value.predecessor.raw.directories.push(...Array.from({ length: 63 }, (_, index) => directory(`/extra/${index}`))); }],
    ['invalid path length', value => { value.journal.common.path = '/' + 'x'.repeat(4096); }],
    ['writable non-sticky directory mode', value => { value.journal.common.mode = 0o777; }],
    ['full stat directory mode is not a permission mode', value => { value.journal.store.mode = 0o40700; }],
    ['invalid identity length', value => { value.successor.review.operatorIdentity = 'x'.repeat(257); }],
    ['invalid decimal length', value => { value.predecessor.raw.files[0].device = '1'.repeat(33); }],
    ['invalid file link count', value => { value.successor.review.file.nlink = 2; }],
    ['nonprivate file mode', value => { value.successor.review.file.mode = 0o644; }],
    ['full stat file mode is not a permission mode', value => { value.successor.review.file.mode = 0o100600; }],
    ['invalid file size limit', value => { value.successor.review.file.size = MAX_BOUND_FILE_BYTES + 1; }],
    ['unsorted raw paths', value => { value.predecessor.raw.files.reverse(); }],
    ['duplicate raw paths', value => { value.predecessor.raw.files[1].path = value.predecessor.raw.files[0].path; }],
    ['unsorted raw directory paths', value => { value.predecessor.raw.directories.reverse(); }],
    ['duplicate raw directory paths', value => { value.predecessor.raw.directories[1].path = value.predecessor.raw.directories[0].path; }],
    ['file outside a recorded directory', value => { value.predecessor.raw.directories.pop(); }],
    ['file path duplicates a directory path', value => { value.predecessor.raw.files[0].path = value.predecessor.raw.directories[0].path; }],
    ['wrong native manifest root', value => { value.nativeProof.manifest.directories[0].path += '/elsewhere'; }],
    ['wrong native manifest file', value => { value.nativeProof.manifest.files[0].path += '.elsewhere'; }],
    ['mixed object id lengths', value => {
      value.successor.pin.tree = 'a'.repeat(64);
      value.successor.acceptance.candidateTree = value.successor.pin.tree;
      value.implementation.tree = value.successor.pin.tree;
    }],
    ['native identity boot mismatch', value => { value.nativeProof.groups = [{ pid: 202, pgid: 202, bootId: 'other-boot', start: '779' }]; }],
    ['invalid predecessor owner token', value => { value.predecessor.owner.token = 'not-an-id'; }],
    ['successor equals default branch', value => { value.successor.pin.branch = value.successor.pin.base; }]
  ])('rejects malformed or out-of-bound plan fields: %s', (_label, change) => {
    const value = makeMalformedPlan(change);
    expect(() => policy.parsePlan(policy.canonicalBytes(value))).toThrow();
  });

  test.each([
    ['plan id', value => { value.planId = hash('a'); }],
    ['predecessor snapshot', value => { value.predecessor.raw.sha256 = hash('a'); }],
    ['native proof', value => { value.nativeProof.sha256 = hash('a'); }],
    ['implementation', value => { value.implementation.sha256 = hash('a'); }]
  ])('rejects a changed %s hash', (_label, change) => {
    const value = makePlan();
    change(value);
    expect(() => policy.parsePlan(policy.canonicalBytes(value))).toThrow();
  });

  test('rejects noncanonical raw bytes, duplicate JSON keys, oversized plans, and oversized approvals', () => {
    const raw = policy.canonicalBytes(makePlan());
    const duplicate = raw.toString('utf8').replace('"kind":"source-push-recovery-plan",',
      '"kind":"source-push-recovery-plan","kind":"source-push-recovery-plan",');
    const fractional = raw.toString('utf8').replace('"mode":384', '"mode":384.5');
    expect(duplicate).not.toBe(raw.toString('utf8'));
    expect(() => policy.parsePlan(Buffer.from(duplicate))).toThrow();
    expect(() => policy.parsePlan(Buffer.from([0xff]))).toThrow();
    expect(() => policy.parsePlan(fractional)).toThrow();
    expect(() => policy.parsePlan(Buffer.concat([raw, Buffer.from(' ', 'utf8')]))).toThrow();
    expect(() => policy.parsePlan(Buffer.alloc(MAX_PLAN_BYTES + 1, 0x20))).toThrow();
    expect(() => policy.parseApproval(Buffer.alloc(MAX_APPROVAL_BYTES + 1, 0x20))).toThrow();
  });

  const approvalObjects = [[], ['owner'], ['acknowledgments']];
  test.each(approvalObjects.map(keys => [keys.length ? keys.join('.') : 'approval', keys]))
    ('rejects unknown approval keys at every object level (%s)', (_label, keys) => {
      const value = approvalFor(makePlan());
      atPath(value, keys).unexpected = true;
      expect(() => policy.parseApproval(policy.canonicalBytes(value))).toThrow();
    });
  test.each(approvalObjects.map(keys => [keys.length ? keys.join('.') : 'approval', keys]))
    ('rejects missing approval keys at every object level (%s)', (_label, keys) => {
      const value = approvalFor(makePlan()), target = atPath(value, keys), first = Object.keys(target)[0];
      delete target[first];
      expect(() => policy.parseApproval(policy.canonicalBytes(value))).toThrow();
    });

  test.each([
    ['unattested owner', approval => { approval.owner.attested = false; }],
    ['wrong predecessor outcome', approval => { approval.acknowledgments.predecessorOutcome = 'verified'; }],
    ['false no-effect acknowledgment', approval => { approval.acknowledgments.predecessorNoEffectProven = true; }],
    ['replay acknowledgment', approval => { approval.acknowledgments.noPredecessorReplay = false; }],
    ['old ref write acknowledgment', approval => { approval.acknowledgments.noPredecessorRefWrites = false; }],
    ['multiple-use acknowledgment', approval => { approval.acknowledgments.oneUse = false; }],
    ['post-transfer policy', approval => { approval.acknowledgments.postTransferFailure = 'retry'; }],
    ['bootstrap acknowledgment type', approval => { approval.acknowledgments.unmergedBootstrap = 1; }],
    ['empty approval interval', approval => { approval.expiresAt = approval.createdAt; }],
    ['approval expiry before creation', approval => { approval.expiresAt = approval.createdAt - 1; }]
  ])('rejects malformed approval fields: %s', (_label, change) => {
    const value = approvalFor(makePlan());
    change(value);
    expect(() => policy.parseApproval(policy.canonicalBytes(value))).toThrow();
  });

  test.each([
    ['approval plan identity', values => { values.approval.planId = hash('a'); }],
    ['approval raw plan hash', values => { values.approval.planFileSha256 = hash('a'); }],
    ['approval intent identity', values => { values.approval.intentId = 'a'.repeat(32); }],
    ['wrong plan', values => { values.plan.planId = hash('a'); }],
    ['wrong actual plan bytes', values => { values.planFileSha256 = hash('a'); }],
    ['wrong boot', values => { values.bootId = 'another-boot'; }],
    ['clock before plan issuance', values => { values.now = values.plan.createdAt - 1; }],
    ['clock at plan expiry', values => { values.now = values.plan.expiresAt; }],
    ['invalid clock type', values => { values.now = new Date(values.now); }],
    ['clock before approval issuance', values => { values.now = values.approval.createdAt - 1; }],
    ['clock at approval expiry', values => { values.now = values.approval.expiresAt; }],
    ['approval after plan expiry', values => { values.approval.expiresAt = values.plan.expiresAt + 1; }],
    ['owner identity', values => { values.approval.owner.identity = 'other-owner'; }],
    ['owner session', values => { values.approval.owner.sessionId = 'other-session'; }],
    ['bootstrap binding', values => { values.approval.acknowledgments.unmergedBootstrap = false; }]
  ])('refuses stale or mismatched approval: %s', (_label, change) => {
    const plan = makePlan(), approval = approvalFor(plan);
    const values = { plan, approval, planFileSha256: digest(policy.canonicalBytes(plan)),
      now: plan.createdAt + 200, bootId: plan.bootId };
    change(values);
    expect(() => policy.validateApproval(values.approval, values)).toThrow();
  });

  test('requires explicit plan, time, boot and file-hash bindings for approval validation', () => {
    const plan = policy.parsePlan(policy.canonicalBytes(makePlan()));
    const approval = policy.parseApproval(policy.canonicalBytes(approvalFor(plan)));
    expect(() => policy.validateApproval(approval)).toThrow();
  });

  test('parses exact closeout-v2 plan and approval while preserving v1 digest domains', () => {
    const legacy = makePlan();
    expect(policy.parsePlan(policy.canonicalBytes(legacy)).planId).toBe(legacy.planId);
    const plan = makePlan();
    plan.version = 2;
    plan.scope = 'terminated-ambiguous-push-closeout-v2';
    plan.createdAt = 100000;
    plan.expiresAt = plan.createdAt + 600000;
    plan.predecessor.acceptanceIdentity = {
      runId: 'old-run', fingerprint: hash('a'), candidateTree: plan.predecessor.raw.files[0].sha256.slice(0, 40),
      comparisonBase: plan.predecessor.raw.files[1].sha256.slice(0, 40), policy: 'project-closeout-v2', receiptId: hash('b')
    };
    plan.successor.acceptance = { runId: 'new-run', fingerprint: hash('c'), candidateTree: plan.successor.pin.tree,
      comparisonBase: plan.successor.pin.baseOid, policy: 'project-closeout-v2', receiptId: hash('d') };
    plan.planId = policy.domainHash('source-push-recovery-plan-v2', omit(plan, 'planId'));
    const parsed = policy.parsePlan(policy.canonicalBytes(plan));
    expect(policy.isCloseoutRecoveryPlan(parsed)).toBe(true);
    expect(policy.semanticIntent(parsed)).toBe(policy.domainHash('source-push-recovery-intent-v2', omit(parsed, 'planId')));
    const approval = { ...approvalFor(parsed), version: 2 };
    const bytes = policy.canonicalBytes(parsed);
    approval.planFileSha256 = digest(bytes);
    expect(policy.validateApproval(policy.parseApproval(policy.canonicalBytes(approval)), { plan: parsed,
      planFileSha256: digest(bytes), now: parsed.createdAt + 200, bootId: parsed.bootId }).version).toBe(2);
    const wrong = { ...plan, successor: { ...plan.successor,
      acceptance: { ...plan.successor.acceptance, policy: 'admin-v1' } } };
    wrong.planId = policy.domainHash('source-push-recovery-plan-v2', omit(wrong, 'planId'));
    expect(() => policy.parsePlan(policy.canonicalBytes(wrong))).toThrow();
  });

  test('supports autonomous v1 plans with no expiry timer or local review and validates timing without a 15-minute cap', () => {
    const value = makePlan();
    value.expiresAt = null;
    value.successor.review = null;
    resealPlan(value);
    const bytes = policy.canonicalBytes(value);
    const parsed = policy.parsePlan(bytes);
    expect(parsed.expiresAt).toBeNull();
    expect(parsed.successor.review).toBeNull();
    expect(policy.reviewIdentity(null)).toEqual({});
    expect(Object.isFrozen(policy.reviewIdentity(null))).toBe(true);
    // Hours after plan creation still validate cleanly with no artificial 15-minute TTL.
    const checked = policy.validatePlanTiming(parsed, {
      planFileSha256: digest(bytes),
      now: parsed.createdAt + 24 * 60 * 60 * 1000,
      bootId: parsed.bootId
    });
    expect(checked).toBe(parsed);
    // Clock rollback and boot drift remain fail-closed.
    expect(() => policy.validatePlanTiming(parsed, {
      planFileSha256: digest(bytes), now: parsed.createdAt - 1, bootId: parsed.bootId
    })).toThrow();
    expect(() => policy.validatePlanTiming(parsed, {
      planFileSha256: digest(bytes), now: parsed.createdAt + 100, bootId: 'other-boot'
    })).toThrow();
    // Legacy owner approval cannot validate against a reviewless autonomous plan.
    const approval = approvalFor(makePlan());
    approval.planId = parsed.planId;
    approval.planFileSha256 = digest(bytes);
    expect(() => policy.validateApproval(approval, {
      plan: parsed, planFileSha256: digest(bytes), now: parsed.createdAt + 100, bootId: parsed.bootId
    })).toThrow();
  });

  test('bounds closeout-v2 plans by mathematical closeout evidence lifetime (up to 1 hour) instead of 15 minutes', () => {
    const plan = makePlan();
    plan.version = 2;
    plan.scope = 'terminated-ambiguous-push-closeout-v2';
    plan.createdAt = 100000;
    plan.expiresAt = plan.createdAt + 2700000; // 45 minutes (> old 15-minute PLAN_TTL_MS)
    plan.successor.review = null;
    plan.predecessor.acceptanceIdentity = {
      runId: 'old-run', fingerprint: hash('a'), candidateTree: plan.predecessor.raw.files[0].sha256.slice(0, 40),
      comparisonBase: plan.predecessor.raw.files[1].sha256.slice(0, 40), policy: 'project-closeout-v2', receiptId: hash('b')
    };
    plan.successor.acceptance = { runId: 'new-run', fingerprint: hash('c'), candidateTree: plan.successor.pin.tree,
      comparisonBase: plan.successor.pin.baseOid, policy: 'project-closeout-v2', receiptId: hash('d') };
    plan.planId = policy.domainHash('source-push-recovery-plan-v2', omit(plan, 'planId'));
    const bytes = policy.canonicalBytes(plan);
    const parsed = policy.parsePlan(bytes);
    expect(policy.validatePlanTiming(parsed, {
      planFileSha256: digest(bytes), now: parsed.createdAt + 1800000, bootId: parsed.bootId
    })).toBe(parsed);
    expect(() => policy.validatePlanTiming(parsed, {
      planFileSha256: digest(bytes), now: parsed.expiresAt, bootId: parsed.bootId
    })).toThrow();
    const tooLong = { ...plan, expiresAt: plan.createdAt + policy.MAX_CLOSEOUT_EVIDENCE_LIFETIME_MS + 1 };
    tooLong.planId = policy.domainHash('source-push-recovery-plan-v2', omit(tooLong, 'planId'));
    expect(() => policy.parsePlan(policy.canonicalBytes(tooLong))).toThrow();
    const nullExpiry = { ...plan, expiresAt: null };
    nullExpiry.planId = policy.domainHash('source-push-recovery-plan-v2', omit(nullExpiry, 'planId'));
    expect(() => policy.parsePlan(policy.canonicalBytes(nullExpiry))).toThrow();
  });
});
