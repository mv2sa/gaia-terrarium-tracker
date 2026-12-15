'use strict';

const fs = require('fs');
const path = require('path');
const input = require('./cli-inputs');

const ACTIONS = Object.freeze({
  doctor: { optional: ['scratch-parent'] },
  preflight: { optional: ['scratch-parent'] },
  'delivery ready': { optional: ['scratch-parent', 'cohort'] },
  setup: { required: ['node-distribution'], optional: ['shellcheck', 'hadolint'] },
  validate: { optional: ['force', 'scratch-parent'] },
  'gate status': {},
  'deploy readiness': { required: ['request'] },
  'change impact': { required: ['base', 'commit'] },
  'artifact scaffold': { required: ['workspace'], optional: ['request', 'plan'] },
  'artifact review-package': { required: ['workspace', 'message', 'pin', 'identities'], optional: ['admin-evidence'] },
  'checkout prepare': {},
  'source inspect': { optional: ['admin-evidence', 'base', 'repo', 'output'] },
  'source recovery-plan': { required: ['operation-id', 'pin', 'output'], optional: ['local-review', 'admin-evidence'] },
  'source recover-push': { optional: ['pin', 'operation-id', 'local-review', 'admin-evidence', 'plan', 'owner-approval'] },
  'source status': { optional: ['state-dir', 'resume-file'] },
  'source reconcile': { required: ['operation-id'], optional: ['state-dir'] },
  'source push': { required: ['pin'], optional: ['admin-evidence', 'state-dir', 'after-operation', 'resume-file'] },
  'source pr': { required: ['pin', 'title-file', 'body-file'], optional: ['admin-evidence', 'issue-disposition', 'state-dir', 'after-operation'] },
  'source merge': { required: ['pin', 'number'], optional: ['admin-evidence', 'owner-ack', 'review-policy', 'local-review', 'state-dir', 'after-operation'] },
  'admin anchor-export': { required: ['operation-id', 'local-review'], optional: ['output'] },
  'admin anchor-import': { required: ['input'] },
  'admin validate': { required: ['class'], optional: ['anchor', 'application-anchor', 'predecessor-operation', 'scratch-parent'] },
  'release plan': { required: ['request'] },
  'release preview': { required: ['request'] },
  'deploy plan': { required: ['request'] },
  'deploy approve': { required: ['plan', 'owner-ack'] },
  'deploy apply': { required: ['plan', 'approval'] },
  'deploy verify': { required: ['plan'] },
  'deploy recover': { required: ['plan', 'mode'], optional: ['approval'] }
});
const HELP = `Repository-owned delivery (JSON stdout; nonzero on refusal).
Usage: node scripts/delivery.js COMMAND [FLAGS]
  doctor [--scratch-parent DIR]                 read-only readiness inspection
  preflight [--scratch-parent DIR]              diagnostic; never grants acceptance
  delivery ready [--cohort native|browser] [--scratch-parent DIR]
                                                 bounded changed-profile diagnostics; never grants acceptance
  setup --node-distribution FILE [--shellcheck FILE] [--hadolint FILE]
                                                explicit isolated setup/downloads
  validate [--force] [--scratch-parent DIR]      await exact full-gate acceptance
  gate status                                   read-only gate execution and receipt status
  deploy readiness --request FILE               passive deployment prerequisite inspection
  change impact --base REF --commit REF         repository contract and care change impact
  artifact scaffold --workspace DIR [--request FILE] [--plan FILE]
                                                 scaffold inert deployment artifacts
  artifact review-package --workspace DIR --message FILE --pin FILE --identities FILE
                 [--admin-evidence SHA256]
  checkout prepare                              explicitly install/verify checkout hooks
  source inspect [--base REF] [--repo OWNER/REPO] [--output FILE] [--admin-evidence SHA256]
  source recovery-plan --operation-id ID --pin FILE [--local-review FILE] --output FILE [--admin-evidence SHA256]
  source recover-push --pin FILE [--operation-id ID] [--local-review FILE] [--admin-evidence SHA256]
  source recover-push --plan FILE [--owner-approval FILE]
   source status [--state-dir DIR] [--resume-file FILE]  read-only retained operation status
  source reconcile --operation-id ID [--state-dir DIR]  read-only remote observation
   source push --pin FILE [--admin-evidence SHA256] [--resume-file FILE] [--state-dir DIR] [--after-operation ID]
  source pr --pin FILE --title-file FILE --body-file FILE
            [--issue-disposition FILE] [--admin-evidence SHA256] [--state-dir DIR] [--after-operation ID]
  source merge --pin FILE --number N [--owner-ack FILE]
                [--review-policy local-independent-v1 --local-review FILE]
                 [--admin-evidence SHA256] [--state-dir DIR] [--after-operation ID]
  admin anchor-export --operation-id ID --local-review FILE [--output FILE]
  admin anchor-import --input FILE
  admin validate --class CLASS [--anchor SHA256] [--predecessor-operation ID] [--scratch-parent DIR]
                  V1 classes require --anchor; project-closeout-v2 uses registered checker proof; release-reservation-v2 requires --application-anchor SHA256.
  release plan --request FILE                  read-only published identity only
  release preview --request FILE               read-only bounded release evidence preview
  deploy plan --request FILE
  deploy approve --plan FILE --owner-ack FILE
  deploy apply --plan FILE --approval FILE
  deploy verify --plan FILE
  deploy recover --plan FILE --mode verify|reconcile|rollback|resume-target|resume-source
                 [--approval FILE]
All commands accept --cwd DIR. All file/directory paths must be absolute/canonical.
Use --help alone or after a command; no operation executes for help.
Source push/pr/merge and deploy actions other than verify (and recover verify) have effects.
Source status/reconcile never write, replay, unlock or grant acceptance/authorization.
Source IDs are exactly 32 lowercase hexadecimal characters. --after-operation requires
fresh authorization and exact historical merge-only proof; it never replays or unlocks.
--state-dir requires an existing canonical caller-owned mode-0700 directory;
the journal independently validates storage safety. No directory is created by parsing.
Rich JSON inputs and title/body text require caller-owned regular private files in
caller-owned mode-0700 directories. Output must be a new file in such a directory.
source inspect --output saves only the exact pin, never acceptance authority.
Deploy --plan schema: {stateDir,planHash}; --approval: {approvalId}.
Deploy --request: {installation,stateDir,context,projectName,composeFiles,healthUrl,
target:{ref,platform,version,revision,dataFormat}}. Existing image policy still applies.
Deploy approve combines --plan {stateDir,planHash} with --owner-ack:
{scope,owner:{name,sessionId,attested:true},reviewer:{name,sessionId,attested:true},
review:{path:absolutePrivateCanonicalFile,sha256}}. Names and sessions must differ.
Retained report exact fields: schemaVersion:1,kind:deployment-review,status:completed,
verdict:approve,provenance:operator-attested-independent-session,planHash,
implementationHash,scope,operator:{name,sessionId,attested?:true},
reviewer:{name,sessionId,attested?:true},report,findings:[],completedAt.
Report binds the exact stored plan/implementation; at least 20 nonblank report characters.
This is operator-attested provenance, NOT cryptographic reviewer authentication.
Scopes: image-only-app for apply; image-rollback-app for recover rollback;
image-resume-target for recover resume-target; image-resume-source for recover resume-source.
Mutating runtime recovery requires --approval. verify is read-only; reconcile only
updates state after verification. Approval tokens must match the retained authorization scope.
Source --owner-ack: {repo,head,tree,base,baseOid,owner,acknowledged:true,requiredChecks}.
Optional source acknowledgment fields: session/authorSession (paired),
remotePolicyAssurance/policyObservedAt (paired; assurance must be
no-required-github-approvals-or-codeowners, timestamp is epoch milliseconds).
Remote GitHub review remains the default. Local review requires a retained private terminal
review artifact and either an owner acknowledgment or an applicable standing policy on the base.
--local-review schema: {artifactPath,artifactSha256,reviewerIdentity,reviewerSession,
operatorSession,authorSession}. Artifact fields: version:1,policy:local-independent-v1,
status:terminal,disposition:approve,report,repo,head,tree,baseOid,fingerprint,runId,
reviewerIdentity,reviewerSession,operatorIdentity,operatorSession,authorIdentity,authorSession.
No arbitrary JSON keys, shell commands, implicit provisioning or policy bypasses.
Release --request: {version,expectedDigest,revision,platform}; verifies published
identity only, with publicationAuthorization:false and deploymentAuthorization:false.
Existing reservation/publication remain explicit separately authorized tooling.
Setup uses umask 077 only in its isolated child; it never changes global configuration.`;

function parseDeliveryArgs(args) {
  if (args.length === 1 && args[0] === '--help') return { help: true };
  const tokens = [...args];
  const first = tokens.shift();
  const action = ['source', 'release', 'deploy', 'gate', 'change', 'artifact', 'checkout', 'admin', 'delivery'].includes(first) ? `${first} ${tokens.shift()}` : first;
  const spec = ACTIONS[action];
  if (!spec) input.refuse('action');
  if (tokens.length === 1 && tokens[0] === '--help') return { help: true };
  const flags = {};
  const allowed = [...(spec.required || []), ...(spec.optional || []), 'cwd'];
  while (tokens.length) {
    const name = tokens.shift();
    if (!name?.startsWith('--') || !allowed.includes(name.slice(2)) || Object.hasOwn(flags, name.slice(2))) input.refuse('flag');
    const key = name.slice(2);
    if (key === 'force') flags[key] = true;
    else { const value = tokens.shift(); if (!value || value.startsWith('--') || value.includes('\0')) input.refuse('argument'); flags[key] = value; }
  }
  if ((spec.required || []).some(key => !Object.hasOwn(flags, key))) input.refuse('flag');
  if (action === 'admin validate') {
    const acceptanceClass = input.adminClass(flags.class);
    const { PROJECT_CLOSEOUT_V2_CLASS, RELEASE_RESERVATION_V2_CLASS } = require('./admin-change-policy');
    const closeoutV2 = acceptanceClass === PROJECT_CLOSEOUT_V2_CLASS;
    const reservationV2 = acceptanceClass === RELEASE_RESERVATION_V2_CLASS;
    if (reservationV2 ? Object.hasOwn(flags, 'anchor') || Object.hasOwn(flags, 'predecessor-operation') ||
      !/^[a-f0-9]{64}$/.test(flags['application-anchor'] || '') :
      Object.hasOwn(flags, 'application-anchor') || (closeoutV2 ? Object.hasOwn(flags, 'anchor') || Object.hasOwn(flags, 'predecessor-operation')
        : !Object.hasOwn(flags, 'anchor'))) input.refuse('flag');
  }
  if (action === 'source merge') {
    if (Object.hasOwn(flags, 'review-policy') !== Object.hasOwn(flags, 'local-review') ||
        (flags['review-policy'] && (flags['review-policy'] !== 'local-independent-v1' ||
          ((flags['admin-evidence'] || flags['after-operation']) && !flags['owner-ack'])))) input.refuse('flag');
  }
  if (action === 'source recover-push') {
    const hasPlan = Object.hasOwn(flags, 'plan');
    const hasPin = Object.hasOwn(flags, 'pin');
    if (hasPlan === hasPin) input.refuse('flag');
    if (hasPlan && ['operation-id', 'local-review', 'admin-evidence'].some(key => Object.hasOwn(flags, key))) input.refuse('flag');
    if (hasPin && Object.hasOwn(flags, 'owner-approval')) input.refuse('flag');
  }
  if (Object.hasOwn(flags, 'admin-evidence') && !['source inspect', 'source push', 'source pr', 'source merge', 'source recovery-plan', 'source recover-push', 'artifact review-package'].includes(action)) input.refuse('flag');
  if (Object.hasOwn(flags, 'resume-file') && !['source push', 'source status'].includes(action)) input.refuse('flag');
  if (Object.hasOwn(flags, 'resume-file') && Object.hasOwn(flags, 'state-dir')) input.refuse('flag');
  if (action === 'checkout prepare' && Object.keys(flags).some(key => key !== 'cwd')) input.refuse('flag');
  if (action === 'deploy recover' && (!['verify', 'reconcile', 'rollback', 'resume-target', 'resume-source'].includes(flags.mode) ||
      ['rollback', 'resume-target', 'resume-source'].includes(flags.mode) !== Object.hasOwn(flags, 'approval'))) input.refuse('argument');
  if (Object.hasOwn(flags, 'cohort') && !['delivery ready'].includes(action)) input.refuse('flag');
  if (flags.cohort && !['native', 'browser'].includes(flags.cohort)) input.refuse('argument');
  if (flags.number && (!/^[1-9]\d*$/.test(flags.number) || !Number.isSafeInteger(Number(flags.number)))) input.refuse('argument');
  for (const key of ['operation-id', 'after-operation']) if (flags[key]) input.operationId(flags[key]);
  if (flags.base) input.ref(flags.base);
  if (flags.commit) input.ref(flags.commit);
  if (flags['admin-evidence']) input.evidenceId(flags['admin-evidence']);
  if (flags.anchor) input.evidenceId(flags.anchor);
  if (flags['application-anchor']) input.evidenceId(flags['application-anchor']);
  if (flags['predecessor-operation']) input.operationId(flags['predecessor-operation']);
  if (flags.repo && !/^[\w.-]+\/[\w.-]+$/.test(flags.repo)) input.refuse('argument');
  return { action, flags };
}

function prepareInputs(parsed, deps = {}) {
  if (parsed.help) return parsed;
  const { action, flags } = parsed;
  if (['source push', 'source recover-push'].includes(action) && (deps.env || process.env).HUSKY === '0') input.refuse('hooks');
  const cwd = input.root(flags.cwd || fs.realpathSync(process.cwd()));
  if (['source recovery-plan', 'source recover-push'].includes(action) &&
      (cwd !== fs.realpathSync(process.cwd()) || path.resolve(process.cwd()) !== cwd)) input.refuse('path');
  const options = { cwd };
  if (action === 'delivery ready' && (deps.env || process.env).HUSKY === '0') options.hookDisabled = true;
  if (flags.cohort) options.cohort = flags.cohort;
  if (flags['scratch-parent']) options.scratchParent = input.root(flags['scratch-parent']);
  if (flags['state-dir']) options.stateDir = input.privateStateDir(flags['state-dir']);
  if (flags['resume-file']) options.resumeFile = action === 'source status'
    ? input.privateFile(flags['resume-file']) : input.outputPath(flags['resume-file']);
  if (flags['operation-id']) options.operationId = input.operationId(flags['operation-id']);
  if (flags['after-operation']) options.afterOperationId = input.operationId(flags['after-operation']);
  if (flags.force) options.force = true;
  if (flags.output) options.output = input.outputPath(flags.output);
  if (flags.workspace) options.workspace = input.workspacePath(flags.workspace);
  if (flags['admin-evidence']) options.adminEvidence = flags['admin-evidence'];
  if (action === 'source push' && flags['resume-file'] &&
      (!flags['admin-evidence'] || !/^project-closeout-v2$/.test(flags['admin-evidence-class'] || ''))) {
    // Evidence class is verified by the source implementation; locator use is opt-in only
    // when an explicit evidence identifier is supplied.
    if (!flags['admin-evidence']) input.refuse('flag');
  }
  if (flags.commit) options.commit = flags.commit;
  if (flags.class) options.acceptanceClass = input.adminClass(flags.class);
  if (flags.anchor) options.anchorId = flags.anchor;
  if (flags['predecessor-operation']) options.predecessorOperationId = flags['predecessor-operation'];
  if (flags['application-anchor']) options.applicationAnchorId = flags['application-anchor'];
  for (const key of ['base', 'repo', 'mode']) if (flags[key]) options[key] = flags[key];
  if (flags.number) options.number = Number(flags.number);
  const schemas = { pin: input.pin, plan: input.binding, approval: input.approval,
    request: action === 'release plan' ? input.releaseRequest : action === 'release preview' ? input.releasePreviewRequest : input.request,
    'owner-ack': action.startsWith('source ') ? input.sourceAck : input.deployAck, 'local-review': input.localReview };
  for (const [key, schema] of Object.entries(schemas)) if (flags[key] &&
      !(['source recover-push', 'source recovery-plan'].includes(action) && ['plan', 'pin', 'local-review'].includes(key))) {
    options[key] = schema(input.readPrivate(flags[key]));
  }
  if (action === 'source recovery-plan') {
    input.pin(input.readPrivate(flags.pin));
    options.pinPath = input.privateFile(flags.pin);
    options.pinInput = input.privateFileIdentity(flags.pin, 65536);
    if (flags['local-review']) {
      input.localReview(input.readPrivate(flags['local-review']));
      options.localReviewPath = input.privateFile(flags['local-review']);
      options.localReviewInput = input.privateFileIdentity(flags['local-review'], 65536);
    }
    options.output = input.outputPath(flags.output);
  }
  if (action === 'source recover-push') {
    if (flags.plan) {
      options.planPath = input.privateFile(flags.plan);
      options.planInput = input.privateFileIdentity(flags.plan, 262144);
      if (flags['owner-approval']) {
        options.approvalPath = input.privateFile(flags['owner-approval']);
        options.approvalInput = input.privateFileIdentity(flags['owner-approval'], 16384);
      }
    } else {
      input.pin(input.readPrivate(flags.pin));
      options.pinPath = input.privateFile(flags.pin);
      options.pinInput = input.privateFileIdentity(flags.pin, 65536);
      if (flags['local-review']) {
        input.localReview(input.readPrivate(flags['local-review']));
        options.localReviewPath = input.privateFile(flags['local-review']);
        options.localReviewInput = input.privateFileIdentity(flags['local-review'], 65536);
      }
    }
  }
  if (action === 'artifact review-package') {
    options.terminalMessageFile = input.privateFile(flags.message);
    options.identities = input.reviewIdentities(input.readPrivate(flags.identities));
    options.pin = input.pin(input.readPrivate(flags.pin));
  }
  if (action === 'admin anchor-export') options.localReview = options['local-review'];
  if (action === 'admin anchor-import') options.input = input.privateFile(flags.input);
  if (action === 'deploy approve') input.bindDeploymentReview(options['owner-ack'], options.plan);
  if (action === 'deploy apply' || (action === 'deploy recover' && options.approval)) {
    const scope = action === 'deploy apply' ? 'image-only-app' : options.mode === 'rollback' ? 'image-rollback-app' : `image-${options.mode}`;
    input.bindDeploymentAuthorization(options.approval, options.plan, scope);
  }
  if (flags['review-policy']) {
    if (options['owner-ack']) input.bindLocalReview(options['local-review'], options['owner-ack'], options.pin);
    options.reviewPolicy = flags['review-policy'];
  }
  for (const [flag, key] of [['title-file', 'title'], ['body-file', 'body']]) if (flags[flag]) options[key] = input.readPrivate(flags[flag], false);
  if (action === 'source pr') {
    const { normalizePrTitle, validatePrIssueDisposition } = require('./pr-input-policy');
    try { options.title = normalizePrTitle(options.title); } catch (_) { input.refuse('argument'); }
    if (flags['title-file'] && !options.title) input.refuse('argument');
    if (flags['issue-disposition']) options.issueDisposition = input.issueDisposition(input.readPrivate(flags['issue-disposition']));
    const valid = validatePrIssueDisposition({ body: options.body, disposition: options.issueDisposition, repository: options.pin.repo });
    if (!valid.ok) input.refuse('schema');
  }
  for (const flag of ['node-distribution', 'shellcheck', 'hadolint']) {
    if (!flags[flag]) continue;
    const file = flags[flag];
    if (!path.isAbsolute(file) || fs.realpathSync(file) !== file) input.refuse('path');
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || (stat.mode & 0o002) !== 0) input.refuse('file');
    let cur = path.dirname(file);
    while (true) {
      const aStat = fs.lstatSync(cur);
      if (aStat.isSymbolicLink() || !aStat.isDirectory()) input.refuse('path');
      if (aStat.uid !== 0 && aStat.uid !== process.getuid()) input.refuse('file');
      if ((aStat.mode & 0o022) && !(aStat.mode & 0o1000)) input.refuse('file');
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    options[flag] = file;
  }
  const { normalizeReviewAssertions } = require('./review-assertions');
  const reviewAssertions = normalizeReviewAssertions(deps?.reviewAssertions, deps?.env || process.env);
  if (reviewAssertions) options.reviewAssertions = reviewAssertions;
  return { action, options };
}

module.exports = { ACTIONS, HELP, parseDeliveryArgs, prepareInputs };
