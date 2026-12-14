'use strict';

const { createAdminStore } = require('./admin-store');
const { createSourceJournal } = require('./source-journal');
const { makeGit } = require('./admin-acceptance-private');
const { createReleaseReservationV2Store, ACCEPTANCE_CLASS: V2_CLASS } = require('./release-reservation-v2-store');
const { readHistoricalReservationRoot, canonicalRepository, refuse, deepFreeze, OID_40, HASH_64 } = require('./release-reservation-v2-provenance');

const V1_RESERVATION_CLASS = 'release-reservation-v1';
const V1_CLOSEOUT_CLASS = 'project-closeout-v1';
const RELEVANT_CLASSES = Object.freeze([V1_RESERVATION_CLASS, V1_CLOSEOUT_CLASS, V2_CLASS]);

function fail(category, message) {
  refuse(category, message || 'Reservation lineage cannot be established from native records.');
}

function joinOperationToEvidence(operation, evidence, root) {
  const accepted = operation.acceptanceIdentity;
  const pin = operation.pin;
  if (!accepted || accepted.receiptId !== evidence.evidenceId ||
      accepted.policy !== evidence.acceptanceClass ||
      accepted.runId !== evidence.validationRunId || accepted.fingerprint !== evidence.fingerprint ||
      accepted.candidateTree !== evidence.tree || accepted.comparisonBase !== evidence.comparisonBase ||
      canonicalRepository(pin.repo) !== root.repository || pin.head !== evidence.head ||
      pin.tree !== evidence.tree || pin.base !== root.proof.base || pin.baseOid !== evidence.comparisonBase ||
      evidence.sourceCommit !== undefined && evidence.sourceCommit !== root.sourceCommit || evidence.sourceAnchorId !== undefined &&
        evidence.sourceAnchorId !== root.anchorId || evidence.anchorId !== undefined && evidence.anchorId !== root.anchorId) {
    fail('lineage-unavailable', 'Source journal acceptance does not join exact native reservation evidence and root.');
  }
  if (evidence.acceptanceClass === V1_RESERVATION_CLASS) {
    if (evidence.comparisonBase !== root.sourceCommit || evidence.availability?.releaseRevision !== root.sourceCommit ||
        evidence.classification?.baseTree !== root.sourceTree) {
      fail('lineage-unavailable', 'V1 reservation does not bind to its registered F root.');
    }
  }
  if (evidence.acceptanceClass === V2_CLASS &&
      (evidence.comparisonBase !== root.sourceCommit || evidence.baseTree !== root.sourceTree ||
       evidence.checkerClosureDigest !== evidence.componentDigests?.checkerDigest)) {
    fail('lineage-unavailable', 'V2 reservation does not bind to its registered F root and checker qualification.');
  }
  if (evidence.acceptanceClass === V1_CLOSEOUT_CLASS &&
      evidence.classification?.baseTree === undefined) {
    fail('lineage-unavailable', 'V1 terminal closeout classification is missing.');
  }
  if (operation.kind === 'merge' &&
      !['local-independent-v1', 'github-independent'].includes(operation.reviewIdentity?.policy)) {
    fail('lineage-unavailable', 'Verified reservation merge lacks a native independent-review identity.');
  }
  if (operation.kind === 'merge' && operation.reviewIdentity?.policy === 'local-independent-v1' &&
      !HASH_64.test(operation.reviewIdentity?.artifactDigest || '')) {
    fail('lineage-unavailable', 'Verified local-review merge lacks its native artifact digest.');
  }
}

function localSquash(git, operation, evidence) {
  const terminal = operation.phases?.at(-1)?.data;
  const mergedCommit = terminal?.mergedCommit;
  if (!OID_40.test(mergedCommit || '') ||
      terminal?.mergedTree !== undefined && terminal.mergedTree !== evidence.tree ||
      terminal?.parent !== undefined && terminal.parent !== evidence.comparisonBase) {
    fail('lineage-unavailable', 'Verified source merge does not bind to the exact evidence tree and base.');
  }
  let parents, tree;
  try {
    parents = git.text(['rev-list', '--parents', '-n', '1', mergedCommit]).split(/\s+/).filter(Boolean);
    tree = git.text(['rev-parse', `${mergedCommit}^{tree}`]);
  } catch (_) {
    fail('lineage-unavailable', 'Verified source squash objects are unavailable locally.');
  }
  if (parents.length !== 2 || parents[0] !== mergedCommit || parents[1] !== evidence.comparisonBase ||
      tree !== evidence.tree) {
    fail('lineage-unavailable', 'Local Git objects contradict the verified one-parent source squash.');
  }
  return mergedCommit;
}

function ancestry(git, ancestor, descendant) {
  if (ancestor === descendant) return true;
  try { git.text(['merge-base', '--is-ancestor', ancestor, descendant]); return true; }
  catch (error) { return error?.status === 1 ? false : null; }
}

function journalUncertain(operation) {
  return operation.outcome === null || operation.outcome === 'unknown' ||
    operation.cleanupUncertain === true || operation.cleanupState === 'started' ||
    ['current', 'uncertain'].includes(operation.coordinationState) || operation.ownerLiveness === 'unknown';
}

function exactEvidenceIdentity(evidence, operation) {
  const accepted = operation.acceptanceIdentity;
  return HASH_64.test(evidence.evidenceId || '') && accepted?.receiptId === evidence.evidenceId &&
    accepted.policy === evidence.acceptanceClass && accepted.runId === evidence.validationRunId &&
    accepted.fingerprint === evidence.fingerprint && accepted.candidateTree === evidence.tree &&
    accepted.comparisonBase === evidence.comparisonBase;
}

function assertInFlightOperation(operation, evidence, evidenceId) {
  const livePhase = ['authorized', 'intent'].includes(operation.phases?.at(-1)?.phase);
  if (operation.outcome !== null || operation.coordinationState !== 'current' ||
      operation.ownerLiveness !== 'alive' || operation.cleanupUncertain ||
      operation.cleanupState === 'started' || operation.acceptanceIdentity?.policy !== V2_CLASS ||
      operation.acceptanceIdentity?.receiptId !== evidenceId ||
      operation.pin?.head !== evidence.head || !livePhase) {
    fail('lineage-unavailable', 'Matching in-flight source operation is not the exact live v2 operation.');
  }
}

function inspectReservationLineage({ cwd, anchorId, fsImpl, gitImpl, inFlight } = {}) {
  if (inFlight !== undefined && (!inFlight || typeof inFlight !== 'object' ||
      Array.isArray(inFlight) || Object.keys(inFlight).sort().join('\0') !== 'evidenceId\0operationId' ||
      !/^[a-f0-9]{32}$/.test(inFlight.operationId || '') || !/^[a-f0-9]{64}$/.test(inFlight.evidenceId || ''))) {
    fail('invalid-input', 'In-flight lineage identity must name one native operation and evidence record.');
  }
  if (typeof cwd !== 'string' || typeof anchorId !== 'string') {
    fail('invalid-input', 'A repository checkout and registered source anchor are required for lineage inspection.');
  }
  const native = readHistoricalReservationRoot({ cwd, anchorId, fsImpl, gitImpl });
  const { root, commonDir } = native;
  const git = makeGit(native.cwd, gitImpl);
  let v1Store, v2Store, journal;
  try {
    v1Store = createAdminStore({ cwd: native.cwd, commonDir, fsImpl });
    v2Store = createReleaseReservationV2Store({ commonDir, fsImpl });
    journal = createSourceJournal({ cwd: native.cwd, commonDir, fsImpl });
  } catch (_) {
    fail('lineage-unavailable', 'Native source and evidence registries are unavailable.');
  }

  const byEvidenceId = new Map();
  const rootsByAnchor = new Map([[root.anchorId, native]]);
  const targetKey = `${root.repository}\0${root.sourceCommit}`;

  function addV1Evidence(evidenceId) {
    let evidence, anchor;
    try { evidence = v1Store.readEvidence(evidenceId); anchor = v1Store.readHistoricalAnchor(evidence.anchorId); }
    catch (_) { fail('lineage-unavailable', 'A native v1 evidence or anchor record is missing or contradictory.'); }
    if (!RELEVANT_CLASSES.includes(evidence.acceptanceClass)) return;
    const key = `${canonicalRepository(anchor.repo)}\0${anchor.sourceCommit}`;
    if (key !== targetKey) return;
    let registered = rootsByAnchor.get(anchor.anchorId);
    if (!registered) {
      registered = readHistoricalReservationRoot({ cwd: native.cwd, anchorId: anchor.anchorId, fsImpl, gitImpl });
      rootsByAnchor.set(anchor.anchorId, registered);
    }
    if (evidence.anchorId !== registered.root.anchorId || evidence.sourceCommit !== undefined &&
        evidence.sourceCommit !== registered.root.sourceCommit) {
      fail('lineage-unavailable', 'Native v1 evidence has a contradictory historical root join.');
    }
    byEvidenceId.set(evidenceId, { evidence, root: registered.root, source: 'v1' });
  }

  function addV2Evidence(evidenceId) {
    let evidence;
    try { evidence = v2Store.readEvidence(evidenceId); }
    catch (_) { fail('lineage-unavailable', 'A native v2 evidence record is missing or contradictory.'); }
    if (canonicalRepository(evidence.repository) !== root.repository || evidence.sourceCommit !== root.sourceCommit) return;
    let registered = rootsByAnchor.get(evidence.sourceAnchorId);
    if (!registered) {
      registered = readHistoricalReservationRoot({ cwd: native.cwd, anchorId: evidence.sourceAnchorId, fsImpl, gitImpl });
      rootsByAnchor.set(evidence.sourceAnchorId, registered);
    }
    if (evidence.sourceOperationId !== registered.root.sourceOperationId ||
        evidence.sourceTree !== registered.root.sourceTree || evidence.baseOid !== registered.root.baseOid ||
        evidence.sourceRunId !== registered.root.sourceRunId ||
        evidence.sourceFingerprint !== registered.root.sourceFingerprint) {
      fail('lineage-unavailable', 'V2 evidence contradicts its exact native application root identity.');
    }
    byEvidenceId.set(evidenceId, { evidence, root: registered.root, source: 'v2' });
  }

  try {
    for (const id of v1Store.listEvidence()) addV1Evidence(id);
    for (const id of v2Store.listEvidence()) addV2Evidence(id);
  } catch (error) {
    if (error?.code === 'RELEASE_RESERVATION_V2_REFUSED') throw error;
    fail('lineage-unavailable', 'Native reservation evidence inventory is unresolved.');
  }

  const operations = journal.status();
  const reservationMerges = [];
  const closeoutMerges = [];
  const completed = [];
  let foundInFlight = false;
  for (const operation of operations) {
    const self = inFlight && operation.operationId === inFlight.operationId;
    const accepted = operation.acceptanceIdentity || {};
    const policy = accepted.policy;
    const receiptId = accepted.receiptId;
    const registered = byEvidenceId.get(receiptId);
    let potentiallyRelevant = false;
    if (registered) {
      potentiallyRelevant = registered.root.repository === root.repository &&
        registered.root.sourceCommit === root.sourceCommit;
    } else if (RELEVANT_CLASSES.includes(policy) && canonicalRepository(operation.pin?.repo) === root.repository) {
      if (policy === V1_CLOSEOUT_CLASS) {
        const relation = ancestry(git, root.sourceCommit, operation.pin?.baseOid);
        potentiallyRelevant = relation !== false;
      } else {
        potentiallyRelevant = operation.pin?.baseOid === root.sourceCommit;
      }
    }
    if (!potentiallyRelevant) {
      if (self) fail('lineage-unavailable', 'Requested in-flight operation is unrelated to this reservation lineage.');
      continue;
    }
    if (self) foundInFlight = true;
    if (!registered) fail('lineage-unavailable', 'A relevant source-journal operation lacks registered evidence.');
    const { evidence, root: evidenceRoot } = registered;
    if (evidenceRoot.repository !== root.repository || evidenceRoot.sourceCommit !== root.sourceCommit ||
        !exactEvidenceIdentity(evidence, operation)) {
      fail('lineage-unavailable', 'Relevant source-journal operation contradicts its evidence or historical root.');
    }
    joinOperationToEvidence(operation, evidence, evidenceRoot);
    if (self) {
      if (!registered || registered.evidence.evidenceId !== inFlight.evidenceId) {
        fail('lineage-unavailable', 'Matching in-flight operation does not join its exact registered evidence.');
      }
      assertInFlightOperation(operation, evidence, inFlight.evidenceId);
      continue;
    }
    if (journalUncertain(operation)) {
      fail('lineage-unavailable', 'A relevant source effect is pending, unknown or not durably settled.');
    }
    if (operation.outcome === 'rejected') continue;
    if (operation.outcome !== 'verified') {
      fail('lineage-unavailable', 'A relevant source operation has an unsupported terminal outcome.');
    }
    if (operation.kind !== 'merge') {
      completed.push({ operationId: operation.operationId, kind: operation.kind, outcome: operation.outcome });
      continue;
    }
    const mergedCommit = localSquash(git, operation, evidence);
    const entry = {
      operationId: operation.operationId,
      evidenceId: evidence.evidenceId,
      acceptanceClass: evidence.acceptanceClass,
      anchorId: evidenceRoot.anchorId,
      mergedCommit
    };
    if (evidence.acceptanceClass === V1_CLOSEOUT_CLASS) closeoutMerges.push(entry);
    else reservationMerges.push(entry);
  }
  if (inFlight && !foundInFlight) {
    fail('lineage-unavailable', 'Requested in-flight source operation is not present in the native journal.');
  }

  if (reservationMerges.length > 1 || closeoutMerges.length > 1) {
    fail('lineage-unavailable', 'Native source records contain repeated or contradictory verified lineage.');
  }
  return deepFreeze({
    version: 2,
    kind: 'release-reservation-v2-lineage-observation',
    repository: root.repository,
    sourceCommit: root.sourceCommit,
    exhausted: reservationMerges.length > 0 || closeoutMerges.length > 0,
    reservationMerges,
    terminalCloseoutMerges: closeoutMerges,
    completedUnmergedOperations: completed
  });
}

function assertReservationLineageAvailable(options = {}) {
  const observation = inspectReservationLineage(options);
  if (observation.exhausted) {
    fail('lineage-exhausted', 'A verified v1 or v2 reservation merge or terminal v1 closeout already exhausts this F transition.');
  }
  return observation;
}

const inspectReservationLineageAvailable = inspectReservationLineage;

module.exports = {
  V1_RESERVATION_CLASS,
  V1_CLOSEOUT_CLASS,
  RELEVANT_CLASSES,
  joinOperationToEvidence,
  exactEvidenceIdentity,
  inspectReservationLineage,
  inspectReservationLineageAvailable,
  assertReservationLineageAvailable
};
