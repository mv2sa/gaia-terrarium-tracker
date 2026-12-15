'use strict';

const crypto = require('crypto');
const path = require('path');
const { oid, slug, ref } = require('./source-state');
const { canonicalBytes, domainHash } = require('./source-push-recovery-codec');

const MAX_PLAN_BYTES = 262144;
const MAX_APPROVAL_BYTES = 16384;
const MAX_BOUND_FILE_BYTES = 131072;
// Matches MAX_PROJECT_CLOSEOUT_LIFETIME_MS in project-closeout-acceptance.js (1 hour).
const MAX_CLOSEOUT_EVIDENCE_LIFETIME_MS = 3600000;
const PLAN_KIND = 'source-push-recovery-plan';
const APPROVAL_KIND = 'source-push-recovery-approval';
const SCOPE = 'terminated-ambiguous-push-successor-v1';
const V2_SCOPE = 'terminated-ambiguous-push-closeout-v2';
const CLOSEOUT_POLICY = 'project-closeout-v2';
const ID = /^[a-f0-9]{32}$/;
const HASH = /^[a-f0-9]{64}$/;
const DECIMAL = /^(?:0|[1-9][0-9]{0,31})$/;
const TEXT = /^[A-Za-z0-9_.:/@+-]{1,256}$/;
const DOMAINS = Object.freeze({ plan: 'source-push-recovery-plan-v1', snapshot: 'source-push-recovery-snapshot-v1',
  proof: 'source-push-recovery-proof-v1', implementation: 'source-push-recovery-implementation-v1',
  intent: 'source-push-recovery-intent-v1', review: 'source-push-recovery-review-v1',
  closeoutPlan: 'source-push-recovery-plan-v2', closeoutIntent: 'source-push-recovery-intent-v2' });

function invalid() { throw new Error('Invalid source push recovery document.'); }

function exactKeys(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype ||
      Object.keys(value).length !== keys.length || Object.keys(value).some(key => !keys.includes(key))) invalid();
}

function safeInteger(value, min = 0, max = Number.MAX_SAFE_INTEGER) {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

function text(value) { return typeof value === 'string' && value.length <= 256 && TEXT.test(value); }
function absolutePath(value) {
  return typeof value === 'string' && value.length <= 4096 && !value.includes('\0') &&
    path.isAbsolute(value) && path.normalize(value) === value;
}
function hash(value) { return typeof value === 'string' && HASH.test(value); }
function id(value) { return typeof value === 'string' && ID.test(value); }
function decimal(value, positive = false) { return typeof value === 'string' && DECIMAL.test(value) && (!positive || value !== '0'); }
function validOid(value) { return oid(value); }
function validRef(value) {
  if (typeof value !== 'string' || value.length > 201 || value.startsWith('refs/') || value.includes('//')) return false;
  try { ref(value); return /^[A-Za-z0-9][A-Za-z0-9._/-]{0,200}$/.test(value); }
  catch (_) { return false; }
}

function canonicalInput(input, maximum) {
  try {
    let bytes;
    if (Buffer.isBuffer(input) || input instanceof Uint8Array) bytes = Buffer.from(input);
    else if (typeof input === 'string') bytes = Buffer.from(input, 'utf8');
    else bytes = canonicalBytes(input);
    if (!bytes.length || bytes.length > maximum) invalid();
    const raw = bytes.toString('utf8');
    if (!Buffer.from(raw, 'utf8').equals(bytes)) invalid();
    const value = JSON.parse(raw);
    if (!canonicalBytes(value).equals(bytes)) invalid();
    return value;
  } catch (_) { invalid(); }
}

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    if (!Object.isFrozen(value)) Object.freeze(value);
  }
  return value;
}

function without(value, key) {
  return Object.fromEntries(Object.entries(value).filter(([name]) => name !== key));
}

function sourceScopeId(pin) {
  return crypto.createHash('sha256').update(JSON.stringify([pin.repo.toLowerCase(), pin.base]), 'utf8').digest('hex');
}

function pinSchema(value) {
  exactKeys(value, ['repo', 'head', 'tree', 'branch', 'base', 'baseOid']);
  if (!slug(value.repo) || !validOid(value.head) || !validOid(value.tree) || !validOid(value.baseOid) ||
      !validRef(value.branch) || !validRef(value.base)) invalid();
}

function directorySchema(value) {
  exactKeys(value, ['path', 'device', 'inode', 'uid', 'mode']);
  if (!absolutePath(value.path) || !decimal(value.device) || !decimal(value.inode, true) ||
      !safeInteger(value.uid) || !safeInteger(value.mode, 0, 0o7777) ||
      (value.mode & 0o022) && !(value.uid === 0 && ['/tmp', '/var/tmp'].includes(value.path) && (value.mode & 0o1000))) invalid();
}

function fileSchema(value) {
  exactKeys(value, ['path', 'device', 'inode', 'uid', 'mode', 'nlink', 'size', 'mtimeNs', 'ctimeNs', 'sha256']);
  if (!absolutePath(value.path) || !decimal(value.device) || !decimal(value.inode, true) ||
      !safeInteger(value.uid) || !safeInteger(value.mode, 0, 0o7777) || (value.mode & 0o077) !== 0 || value.nlink !== 1 ||
      !safeInteger(value.size, 1, MAX_BOUND_FILE_BYTES) || !decimal(value.mtimeNs) || !decimal(value.ctimeNs) ||
      !hash(value.sha256)) invalid();
}

function snapshotSchema(value, { minFiles, maxFiles, exactFiles }) {
  exactKeys(value, ['directories', 'files', 'sha256']);
  if (!Array.isArray(value.directories) || value.directories.length < 1 || value.directories.length > 64 ||
      !Array.isArray(value.files) || value.files.length < minFiles || value.files.length > maxFiles ||
      (exactFiles !== undefined && value.files.length !== exactFiles) || !hash(value.sha256)) invalid();
  for (const directory of value.directories) directorySchema(directory);
  for (const file of value.files) fileSchema(file);
  const sortedUnique = entries => entries.every((entry, index) => index === 0 || entries[index - 1].path < entry.path);
  if (!sortedUnique(value.directories) || !sortedUnique(value.files)) invalid();
  const directoryPaths = new Set(value.directories.map(entry => entry.path));
  if (value.files.some(file => directoryPaths.has(file.path))) invalid();
  const { sha256: ignored, ...payload } = value;
  if (domainHash(DOMAINS.snapshot, payload) !== value.sha256) invalid();
}

function nativeIdSchema(value, bootId) {
  exactKeys(value, ['pid', 'pgid', 'bootId', 'start']);
  if (!safeInteger(value.pid, 2) || !safeInteger(value.pgid, 2) || !text(value.bootId) ||
      value.bootId !== bootId || !decimal(value.start, true)) invalid();
}

function ownerSchema(value) {
  exactKeys(value, ['pid', 'boot', 'ticks', 'token']);
  if (!safeInteger(value.pid, 2) || !text(value.boot) || !decimal(value.ticks, true) || !id(value.token)) invalid();
}

function reviewSchema(value) {
  exactKeys(value, ['descriptor', 'operatorIdentity', 'authorIdentity', 'file']);
  const descriptor = value.descriptor;
  exactKeys(descriptor, ['artifactPath', 'artifactSha256', 'reviewerIdentity', 'reviewerSession',
    'operatorSession', 'authorSession']);
  if (!absolutePath(descriptor.artifactPath) || !hash(descriptor.artifactSha256) ||
      ![descriptor.reviewerIdentity, descriptor.reviewerSession, descriptor.operatorSession, descriptor.authorSession,
        value.operatorIdentity, value.authorIdentity].every(text) ||
      descriptor.reviewerIdentity.toLowerCase() === value.operatorIdentity.toLowerCase() ||
      descriptor.reviewerIdentity.toLowerCase() === value.authorIdentity.toLowerCase() ||
      descriptor.reviewerSession.toLowerCase() === descriptor.operatorSession.toLowerCase() ||
      descriptor.reviewerSession.toLowerCase() === descriptor.authorSession.toLowerCase()) invalid();
  fileSchema(value.file);
  if (value.file.path !== descriptor.artifactPath || value.file.sha256 !== descriptor.artifactSha256) invalid();
}

function assertCloseoutAcceptance(value) {
  exactKeys(value, ['runId', 'fingerprint', 'candidateTree', 'comparisonBase', 'policy', 'receiptId']);
  if (!text(value.runId) || !hash(value.fingerprint) || !validOid(value.candidateTree) ||
      !validOid(value.comparisonBase) || value.policy !== CLOSEOUT_POLICY || !hash(value.receiptId)) invalid();
  return value;
}

function predecessorSchema(value, journal, bootId) {
  const v2 = value && Object.hasOwn(value, 'acceptanceIdentity');
  exactKeys(value, ['operationId', 'generation', 'bindingDigest', 'kind', 'outcome', 'hasIntent', 'owner', 'raw', 'reservation',
    ...(v2 ? ['acceptanceIdentity'] : [])]);
  if (!id(value.operationId) || !safeInteger(value.generation, 1) || !hash(value.bindingDigest) || value.kind !== 'push' ||
      ![null, 'unknown'].includes(value.outcome) || value.hasIntent !== true) invalid();
  ownerSchema(value.owner);
  if (value.owner.boot !== bootId) invalid();
  snapshotSchema(value.raw, { exactFiles: 2 });
  fileSchema(value.reservation);
  const operationPath = path.join(journal.store.path, `${value.operationId}.json`);
  const bindingPath = path.join(journal.registry.path, `${value.operationId}.locator`, 'binding.json');
  const expectedFiles = [operationPath, bindingPath].sort();
  if (value.raw.files.some((file, index) => file.path !== expectedFiles[index]) ||
      value.reservation.path !== path.join(journal.registry.path, `${journal.scopeId}.lock`, 'owner.json') ||
      value.raw.files.some(file => file.path === value.reservation.path)) invalid();
  if (v2) assertCloseoutAcceptance(value.acceptanceIdentity);
  const parents = new Set(value.raw.directories.map(directory => directory.path));
  if (value.raw.files.some(file => !parents.has(path.dirname(file.path)))) invalid();
}

function nativeProofSchema(value, journal, predecessor, bootId) {
  exactKeys(value, ['policy', 'bootId', 'requestId', 'registryId', 'registryDigest', 'supervisor', 'owner',
    'groups', 'coordinators', 'manifest', 'sha256']);
  if (value.policy !== 'absent-same-boot-v1' || value.bootId !== bootId || !id(value.requestId) ||
      !id(value.registryId) || !hash(value.registryDigest) || !hash(value.sha256) ||
      !Array.isArray(value.groups) || value.groups.length > 32 || !Array.isArray(value.coordinators) || value.coordinators.length > 64) invalid();
  nativeIdSchema(value.supervisor, bootId);
  nativeIdSchema(value.owner, bootId);
  for (const item of value.groups) nativeIdSchema(item, bootId);
  for (const item of value.coordinators) nativeIdSchema(item, bootId);
  if (value.owner.pid !== predecessor.owner.pid || value.owner.start !== predecessor.owner.ticks ||
      value.owner.bootId !== predecessor.owner.boot || value.owner.pgid !== value.owner.pid ||
      value.supervisor.pid === value.owner.pid && value.supervisor.start === value.owner.start) invalid();
  snapshotSchema(value.manifest, { minFiles: 5, maxFiles: 132 });
  const root = path.join(journal.common.path, 'delivery-supervision-v1', value.requestId);
  const expectedFiles = ['registry.json', 'binding.json', 'head.json', 'seal.json',
    ...Array.from({ length: value.manifest.files.length - 4 }, (_, index) => `${index + 1}.json`)]
    .map(name => path.join(root, name)).sort();
  if (value.manifest.files.some((file, index) => file.path !== expectedFiles[index]) ||
      !value.manifest.directories.some(directory => directory.path === root) ||
      value.manifest.files.some(file => path.dirname(file.path) !== root) ||
      value.manifest.files.some(file => !value.manifest.directories.some(directory => directory.path === path.dirname(file.path)))) invalid();
  const { sha256: ignored, ...payload } = value;
  if (domainHash(DOMAINS.proof, payload) !== value.sha256) invalid();
}

function validatePlanValue(plan) {
  const v2 = plan?.version === 2;
  exactKeys(plan, ['version', 'kind', 'scope', 'planId', 'intentId', 'createdAt', 'expiresAt', 'bootId', 'journal',
    'predecessor', 'nativeProof', 'successor', 'implementation', 'bootstrap', 'releasePolicy']);
  if ((!v2 && plan.version !== 1) || plan.kind !== PLAN_KIND || plan.scope !== (v2 ? V2_SCOPE : SCOPE) ||
      !hash(plan.planId) || !id(plan.intentId) || !safeInteger(plan.createdAt) ||
      (v2 ? !safeInteger(plan.expiresAt) || plan.expiresAt <= plan.createdAt ||
        plan.expiresAt - plan.createdAt > MAX_CLOSEOUT_EVIDENCE_LIFETIME_MS
        : plan.expiresAt !== null && (!safeInteger(plan.expiresAt) || plan.expiresAt <= plan.createdAt)) ||
      !text(plan.bootId) || plan.releasePolicy !== 'verified-successor-only') invalid();
  exactKeys(plan.journal, ['common', 'registry', 'store', 'scopeId']);
  directorySchema(plan.journal.common); directorySchema(plan.journal.registry); directorySchema(plan.journal.store);
  if (!hash(plan.journal.scopeId) || plan.journal.registry.path !== path.join(plan.journal.common.path, 'delivery-source-v1') ||
      plan.journal.store.path !== path.join(plan.journal.registry.path, 'operations')) invalid();
  exactKeys(plan.successor, ['kind', 'pin', 'destinationRef', 'expectedRemoteOid', 'acceptance', 'review']);
  if (plan.successor.kind !== 'push') invalid();
  pinSchema(plan.successor.pin);
  const pin = plan.successor.pin;
  if (new Set([pin.head.length, pin.tree.length, pin.baseOid.length]).size !== 1 ||
      pin.branch === pin.base || plan.journal.scopeId !== sourceScopeId(pin) ||
      plan.successor.destinationRef !== `refs/heads/${pin.branch}` || typeof plan.successor.expectedRemoteOid !== 'string' ||
      plan.successor.expectedRemoteOid.length !== pin.head.length ||
       !(new RegExp(`^0{${pin.head.length}}$`).test(plan.successor.expectedRemoteOid) ||
         (!v2 && validOid(plan.successor.expectedRemoteOid)))) invalid();
  exactKeys(plan.successor.acceptance, v2 ? ['runId', 'fingerprint', 'candidateTree', 'comparisonBase', 'policy', 'receiptId'] :
    ['runId', 'fingerprint', 'candidateTree', 'comparisonBase']);
  const acceptance = plan.successor.acceptance;
  if (!text(acceptance.runId) || !hash(acceptance.fingerprint) || !validOid(acceptance.candidateTree) ||
       !validOid(acceptance.comparisonBase) || acceptance.candidateTree !== pin.tree || acceptance.comparisonBase !== pin.baseOid ||
       (v2 && (acceptance.policy !== CLOSEOUT_POLICY || !hash(acceptance.receiptId)))) invalid();
  if (plan.successor.review !== null) reviewSchema(plan.successor.review);
  predecessorSchema(plan.predecessor, plan.journal, plan.bootId);
  if (v2 !== Object.hasOwn(plan.predecessor, 'acceptanceIdentity')) invalid();
  nativeProofSchema(plan.nativeProof, plan.journal, plan.predecessor, plan.bootId);
  exactKeys(plan.implementation, ['checkout', 'gitDir', 'head', 'tree', 'sourceDigest', 'policyDigest', 'sha256']);
  directorySchema(plan.implementation.checkout); directorySchema(plan.implementation.gitDir);
  if (plan.implementation.checkout.path === plan.implementation.gitDir.path || !validOid(plan.implementation.head) ||
      !validOid(plan.implementation.tree) || !hash(plan.implementation.sourceDigest) ||
      !hash(plan.implementation.policyDigest) || !hash(plan.implementation.sha256) ||
      plan.implementation.head !== pin.head || plan.implementation.tree !== pin.tree) invalid();
  const impl = plan.implementation;
  if (domainHash(DOMAINS.implementation, { head: impl.head, tree: impl.tree,
    sourceDigest: impl.sourceDigest, policyDigest: impl.policyDigest }) !== impl.sha256) invalid();
  exactKeys(plan.bootstrap, ['unmerged', 'publicationHead']);
  if (typeof plan.bootstrap.unmerged !== 'boolean' || !validOid(plan.bootstrap.publicationHead) ||
      plan.bootstrap.publicationHead !== pin.head) invalid();
  if (domainHash(v2 ? DOMAINS.closeoutPlan : DOMAINS.plan,
      without(plan, 'planId')) !== plan.planId) invalid();
}

function validateApprovalValue(approval) {
  exactKeys(approval, ['version', 'kind', 'scope', 'planId', 'planFileSha256', 'intentId', 'owner', 'createdAt', 'expiresAt', 'acknowledgments']);
  const v2 = approval.version === 2;
  if ((!v2 && approval.version !== 1) || approval.kind !== APPROVAL_KIND ||
      approval.scope !== (v2 ? V2_SCOPE : SCOPE) || !hash(approval.planId) ||
      !hash(approval.planFileSha256) || !id(approval.intentId) || !safeInteger(approval.createdAt) ||
      (v2 ? !safeInteger(approval.expiresAt) || approval.expiresAt <= approval.createdAt ||
        approval.expiresAt - approval.createdAt > MAX_CLOSEOUT_EVIDENCE_LIFETIME_MS
        : approval.expiresAt !== null && (!safeInteger(approval.expiresAt) || approval.expiresAt <= approval.createdAt))) invalid();
  exactKeys(approval.owner, ['identity', 'sessionId', 'attested']);
  if (!text(approval.owner.identity) || !text(approval.owner.sessionId) || approval.owner.attested !== true) invalid();
  exactKeys(approval.acknowledgments, ['predecessorOutcome', 'predecessorAttribution', 'predecessorNoEffectProven',
    'noPredecessorReplay', 'noPredecessorRefWrites', 'oneUse', 'postTransferFailure', 'unmergedBootstrap']);
  const ack = approval.acknowledgments;
  if (ack.predecessorOutcome !== 'unknown' || ack.predecessorAttribution !== 'unproven' || ack.predecessorNoEffectProven !== false ||
      ack.noPredecessorReplay !== true || ack.noPredecessorRefWrites !== true || ack.oneUse !== true ||
      ack.postTransferFailure !== 'retain-successor-reservation' || typeof ack.unmergedBootstrap !== 'boolean') invalid();
}

function parsePlan(input) {
  const plan = canonicalInput(input, MAX_PLAN_BYTES);
  validatePlanValue(plan);
  return deepFreeze(plan);
}

function parseApproval(input) {
  const approval = canonicalInput(input, MAX_APPROVAL_BYTES);
  validateApprovalValue(approval);
  return deepFreeze(approval);
}

function validatePlanTiming(plan, { planFileSha256, now, bootId } = {}) {
  validatePlanValue(plan);
  if (!hash(planFileSha256) || bootId !== plan.bootId || !safeInteger(now) || now < plan.createdAt ||
      (plan.expiresAt !== null && now >= plan.expiresAt)) invalid();
  return deepFreeze(plan);
}

function validateApproval(approval, { plan, planFileSha256, now, bootId } = {}) {
  validatePlanTiming(plan, { planFileSha256, now, bootId });
  validateApprovalValue(approval);
  if (plan.successor.review === null || approval.version !== plan.version || approval.scope !== plan.scope ||
      approval.planId !== plan.planId || approval.planFileSha256 !== planFileSha256 ||
      approval.intentId !== plan.intentId || approval.createdAt < plan.createdAt ||
      approval.createdAt > now ||
      (plan.expiresAt !== null && (approval.createdAt >= plan.expiresAt ||
        approval.expiresAt === null || approval.expiresAt > plan.expiresAt)) ||
      (approval.expiresAt !== null && now >= approval.expiresAt) ||
      approval.owner.identity !== plan.successor.review.operatorIdentity ||
      approval.owner.sessionId !== plan.successor.review.descriptor.operatorSession ||
      approval.acknowledgments.unmergedBootstrap !== plan.bootstrap.unmerged) invalid();
  return deepFreeze(approval);
}

function semanticIntent(plan) {
  validatePlanValue(plan);
  // Bind every semantic and issuance field while avoiding the self-referential planId.
  return domainHash(isCloseoutRecoveryPlan(plan) ? DOMAINS.closeoutIntent : DOMAINS.intent, without(plan, 'planId'));
}

function isCloseoutRecoveryPlan(plan) { return !!plan && plan.version === 2 && plan.scope === V2_SCOPE; }

function reviewIdentity(review) {
  if (review === null) return deepFreeze({});
  reviewSchema(review);
  // The complete bound Review, including descriptor, identities and file metadata, is the v1 payload.
  return deepFreeze({ policy: 'local-independent-v1', artifactDigest: review.descriptor.artifactSha256,
    reviewId: domainHash(DOMAINS.review, review) });
}

module.exports = { MAX_PLAN_BYTES, MAX_APPROVAL_BYTES, MAX_BOUND_FILE_BYTES, MAX_CLOSEOUT_EVIDENCE_LIFETIME_MS,
  canonicalBytes, domainHash, parsePlan, parseApproval, validatePlanTiming, validateApproval, semanticIntent,
  reviewIdentity, isCloseoutRecoveryPlan, assertCloseoutAcceptance, CLOSEOUT_RECOVERY_SCOPE: V2_SCOPE };
