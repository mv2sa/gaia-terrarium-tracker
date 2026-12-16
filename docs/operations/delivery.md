# Repository-owned delivery

Use `npm run delivery -- --help` for the executable command and input schemas. Commands emit one JSON
result; nonzero exit is refusal, not success with a warning. This interface composes the existing
local coordinator and release/Compose policies; it does not introduce hosted test execution.

## Boundaries

- `doctor` inspects without installing or repairing. `setup` is explicit, pinned, worktree-private
  provisioning, not a host installer. No `sudo`, global configuration or dependency upgrades.
- Validation uses the existing exact full gate and receipt authority. Focused tests remain diagnostic.
- Source operations are explicit: inspect, validate, push, PR and merge are separate actions. An
  inspection pin is identity data, not permission or evidence that tests/review passed.
- Internal deployment updates an already available immutable image only. Publication, signing,
  external distribution, migrations, data repair and hardware/provider activation remain separately
  authorized. A successful merge does not authorize deployment or establish Owner acceptance.
- This private repository currently lacks available server-side branch protection on its GitHub
  plan. Operator assurance must be identified honestly; the tool does not modify billing/visibility,
  protection or required checks. Unknown/inaccessible checks are not passing checks.

## Setup once; diagnose before expensive work

Follow the [fresh Ubuntu delivery host runbook](delivery-fresh-host.md) for the host packages,
checkout, read-only preflight, private toolset, and hook setup in dependency order. On an existing
host, use `node scripts/delivery.js doctor --scratch-parent /absolute/private/scratch` to see what
needs attention. See the [toolset reference](../agent/validation-evidence.md#controlled-toolset-explicit-preparation-bounded-platform)
for supported inputs and optional private tools.
Setup uses `077` only in its child; ordinary tests retain their documented mask. Existing/incomplete
toolsets refuse implicit replacement: use the documented explicit retirement path and preserve its
evidence. Do not delete locks or change dependency permissions to make readiness pass.

`checkout prepare` uses the already qualified private Husky package, not checkout-local
`node_modules`. It validates prerequisites before writes, installs or repairs only canonical
generated hooks, and preserves tracked hook bytes and executable identity. Custom effective hook
configuration, unsafe metadata, links and uninspected initializers refuse. A post-write failure
reports `preparationState:partial-or-uncertain`; inspect rather than assuming rollback. Hook readiness
and checkout-local focused-test dependencies are separate results.

Preparation compiles installed Python source without importing arbitrary package hooks and captures
identical qualified inputs before publishing readiness. All optimization variants remain
fingerprinted. Doctor's toolset resolution is read-only; direct browser probes must not contaminate
the qualified HOME. Use existing isolated test/preview commands, not the qualified HOME as a shell.
Doctor also checks Git author and committer identity, the hook tree and prepared Node path, a
root-owned regular Docker executable at `/usr/bin/docker`, and a system-wide Compose CLI plugin.
The Compose check renders a synthetic model with an isolated home. It requires neither a Docker
daemon nor access to a registry. The full gate checks the Docker prerequisites and the prepared
Node path before launching the test suites.
GitHub CLI discovery checks trusted fixed system locations, including the root-owned snap alias;
it does not execute an inherited PATH shim. Doctor reports absence or unsafe provenance before
source delivery, and the selected executable is rechecked before launch.

## Final candidate and reusable acceptance

The [diagnostic and source-handoff contract](../features/delivery-diagnostics.md) specifies admitted
review assertions, verification-only interruption, read-only gate/readiness/impact reports and private
artifact scaffolding. These tools never grant repair, recovery or deployment authority.

For production-shaped diagnostics before the final gate, use:

```sh
npm run delivery -- preflight --scratch-parent /absolute/private/scratch
npm run delivery -- delivery ready --scratch-parent /absolute/private/scratch
```

Preflight runs a fixed selected-test profile in a controlled candidate snapshot with expanded Babel
instrumentation. It neither provisions tools nor publishes acceptance. Existing full-gate receipts,
coverage reports and coverage locks are preserved on success, failure and cancellation. A successful
diagnostic does not establish full-suite coverage or replace `validate`.

Task-aware readiness selects from the pinned candidate's changed paths. The complete structure/lint
barrier precedes selected instrumented Node diagnostics and any affected frontend/Python/browser/
visual lanes. UI impact includes all canonical browser and visual commands; unknown production impact
is unassessed rather than green. Results identify selected tests, omitted stages and fixed non-authority
flags. Failures retain bounded private summaries with exact command identities, pseudonymous test IDs,
opaque evidence digests and cleanup certainty, never raw test errors or credentials. Read-only
`gate status` exposes a failure summary only when it matches the selected terminal run. Its optional
timing comparison reads retained historical success/failure summaries; it does not establish fresh
acceptance or attribute command-duration sums to elapsed wall time. The impact report's frontend
journey suggestions are likewise advisory; see [testing diagnostics](testing.md#advisory-browser-impact-and-retained-timings).

Finish implementation, required tests, tracker/index metadata and generated artifacts before the
full gate. Stage the complete intended candidate. Review the cumulative diff, then:

```sh
npm run delivery -- validate --scratch-parent /absolute/private/scratch
```

The command waits for terminal completion. Starting a process or receiving a specialist completion
message is not acceptance. Only the coordinator's successful receipt for the exact candidate counts.
Unchanged candidate commits and push can reuse that receipt within its machine/boot/time bounds;
changes to source, dependencies, policy, toolchain, environment or comparison base invalidate it.
Component drift diagnostics identify the changed class without exposing raw environment values.
Never fix a mismatch by editing a receipt, skipping a check or pretending focused coverage is full.

Before protected source handoff, check the stock CLI, worker and protected hook module loads in
their actual scrubbed environments and with locked dependencies from their real importers; loading
a module is not executing the hook. Check that trusted read-only `gh` pagination works for the
needed endpoints: validate command results, response shape, completeness and duplicates; array pages
may already be combined. Prepare draft PR/issue inputs off-slot before freezing the candidate.
These readiness checks do not replace the exact fresh receipt, accepted independent review or
applicable protection checks below.

Within the same checkout and evidence scope, serialize gate execution, receipt verification,
inspection, review packaging and source mutations: even an inspection can acquire admission locks.
Independent read-only review can proceed in parallel if it neither invokes those operations nor changes
the candidate. Keep one handoff owner and wait for each native completion before starting the next
dependent action. Check both the exit status and terminal result of every command, including each
command in a chain; a later success cannot erase an earlier refusal.

Allow the native operation's own time budget to finish rather than imposing a short shell-wrapper
timeout; use a completion event where the execution environment supports one. Preserve native
deadlines, cancellation and safety stops. A wrapper timeout is not proof of native termination or
absence of a remote effect. Stop dependent work and use the observational paths below rather than
replaying. Capture any necessary diagnostics privately and retain only sanitized evidence.
A generic receipt refusal does not establish expiry, drift or contention. Preserve the refusal and
check the candidate and evidence identities, lifetime and operation ownership before attributing a
cause. A later pass alone does not explain the earlier failure.

## Source handoff

Create a caller-owned mode-0700 artifact directory. Rich inputs are bounded, caller-owned,
mode-0600 regular non-symlink files with canonical absolute paths. Keep review and approval evidence
private unless explicitly sanitized for publication.

```sh
npm run delivery -- source inspect --output /absolute/private/pin.json
npm run delivery -- source push --pin /absolute/private/pin.json
npm run delivery -- source pr --pin /absolute/private/pin.json \
  --title-file /absolute/private/title.txt --body-file /absolute/private/body.md
npm run delivery -- source merge --pin /absolute/private/pin.json --number 123
```

Inspection pins repository, head/tree, branch and remote base. Push/PR/merge revalidate acceptance
against that exact remote base, not only a stale local comparison ref. Only the coordinator's
supported `master` comparison base is accepted. Refresh the local comparison ref, review and gate
again when base movement changes acceptance; do not overwrite an old pin to force reuse.

Merge requires independent exact-head review and current checks. Where server enforcement is
unavailable, the explicit Owner acknowledgment declares the exact assurance boundary and required
contexts; it is not independent review. Locally attested independent review is a separately selected
policy, not a fabricated GitHub approval, and never displaces actual mandatory GitHub approvals,
CODEOWNERS or checks. Consult command help for the supported evidence input rather than supplying
`reviewed:true` or attributing an Owner assertion to another reviewer.

Select the approved local policy explicitly with `--review-policy local-independent-v1
--local-review /absolute/private/local-review.json`, together with `--owner-ack`. The descriptor
binds a retained terminal reviewer report's exact hash, identity and session to the repository,
head/tree/base and receipt fingerprint/run. The reviewer must differ from the author and operator.
This is Owner-attested provenance, not cryptographic reviewer authentication. An unknown-policy
assurance is short-lived and never discards returned requirements from classic protection or rulesets.

For ordinary local-review merges on this private repository’s `master`, the repository owner
has recorded a [standing acknowledgment](../../.github/local-merge-policy.json) of zero required
GitHub checks, approvals, and CODEOWNERS reviews. Omit `--owner-ack` to use it when GitHub's
protection API returns HTTP 403. The gate reads the policy from the pinned remote base commit,
checks that the caller is the authenticated repository owner with admin access, and enforces
any requirements GitHub returns. It still verifies the exact-head receipt and independent review.
Administrative and recovery merges still require explicit acknowledgment. The standing policy
takes effect after it lands on `master`. Going public disables the fallback
automatically. While the repo is private, remove the file on `master` before changing branch
requirements that GitHub's API cannot report.

Package an actual exported terminal independent-review message with:

```sh
npm run delivery -- artifact review-package --workspace /absolute/private/review-package \
  --message /absolute/private/terminal-message.json --pin /absolute/private/pin.json \
  --identities /absolute/private/review-identities.json
```

The closed terminal export binds its real session/message IDs and exact structured report text to
the final head/tree/base and freshly verified acceptance. Packaging preserves that text, hashes it,
and exclusively writes the artifact, descriptor and capture provenance. It cannot generate approval
or Owner acknowledgment, or rebind an old review to a new head. Unsafe or substituted outputs are never
deleted during rollback; uncertain cleanup is reported. See executable help for input fields.

Request review only after the final pin and acceptance identity are known. Retrieve the actual
completed review message through the review system's supported interface, verifying its completion,
real session/message IDs and exact bindings; a partial response or earlier review is not terminal
approval. Export only the review text and required identifiers, not reasoning, tool payloads or
unrelated conversation. Verify complete output before packaging and keep any transient capture private.

The terminal export has exactly `version`, `kind`, `sessionId`, `messageId`, `role`, `state` and
`text`: use version `1`, kind `terminal-review-message`, role `assistant` and state `completed`.
The text is the reviewer's original structured JSON report, not a rewritten summary; its exact fields
are `verdict`, `head`, `tree`, `baseOid`, `fingerprint`, `runId`, `findings` and `report`. Packaging
requires `approve`, an empty findings array and a nonempty report. Resolve the operator from the authenticated
source account and the author from the PR's actual author login, rather than display names. The
reviewer identity and session must each differ from both operator and author counterparts; the
reviewer session must match the exported message. Do not print credentials while establishing identity.
These caller-provided identities remain attested provenance, not cryptographic authentication.

PR titles accept no line ending or one terminal LF/CRLF. Body bytes are preserved. Closing directives
need an explicit private `--issue-disposition` record: `{close:[references],keepOpen:[references]}`.
Unqualified references bind to the current repository. `Do not close #983` still contains a closing
directive; use ordinary wording such as `Keep #983 open` when no closure is authorized.

Merge uses expected-head matching and verifies the resulting commit/tree/base. Without server-side
enforcement, concurrent base movement remains an operator boundary. If output includes
`merged:true` and `releaseHandoffBlocked:true`, merge occurred but release handoff is refused. Do not
retry merge; inspect the resulting commit and establish exact reviewed acceptance for that result.

## Interrupted source operations

Source mutations retain durable intent before a remote write. The private default store is under
the repository's Git common directory, so records survive feature-worktree deletion. An explicit
`--state-dir /absolute/private/state` selects external storage; common-directory coordination still
prevents another worktree, operation ID or storage directory from bypassing unfinished intent.
Retain external storage with the repository. Do not edit records, remove reservations or delete
unknown operations to make a command proceed.

```sh
npm run delivery -- source status --cwd /absolute/path/main-checkout
npm run delivery -- source reconcile --operation-id OPERATION_ID \
  --cwd /absolute/path/main-checkout
```

Both commands are read-only: no journal initialization, observation persistence, lock repair,
remote writes or receipt publication. They do not require the old feature checkout, pin file or
unexpired receipt. Reconciliation distinguishes historical merge proof from matching desired state;
a matching pushed ref or PR does not attribute that effect to an interrupted request. Missing refs,
HTTP errors and lost responses are inconclusive, not proof that nothing happened. Historical records
never grant fresh acceptance, mutation, release or deployment authority.

An optional wrapper projection can report `ownerLiveness: unknown` when its PID is missing; that
alone does not contradict independently verified native termination and release. Check the exact
owner and remote ref read-only, while distinguishing matching state from attributable effect. If
settlement or effect remains ambiguous, retain the hold; never blindly replay or force lock cleanup.
Source effect remains held until the native checked operation establishes it.

Native supervision has a separate record limit from the source journal. If the registry is full,
do not remove entries, start from an alternate store, or repeat a refused write to test it. See
[supervision capacity and retention](../features/source-supervision-retention.md) for what
qualified retention can prove and why an already-full store needs a separately reviewed cutover.
Use the read-only `source status` capacity snapshot before starting delivery. Budget the remaining
steps plus the protected two-slot margin in both stores; a snapshot does not reserve those slots.
At low capacity, do not start competing delivery sequences. Coordinate one owner for the selected
sequence without interrupting active writers; recheck at each boundary because the snapshot does
not reserve capacity.

Commands remain foreground and cancellable. Supervision covers admitted detached snapshot groups,
including those launched through Git's pre-push hook. Cancellation stops owned local execution; it
does not roll back a remote request. Missing termination evidence remains uncertain. Simultaneously
killing every supervising process is not an orphan-free containment guarantee.
Tiny ephemeral control sockets use a fresh private directory under validated root-owned `/tmp`
because Unix socket names cannot accommodate arbitrarily long checkout-local paths. Snapshot data,
test scratch and coverage remain in the controlled scratch directories; read-only commands create
no control directory or socket.

After an interrupted merge, a **new** authorized mutating command may explicitly name
`--after-operation OPERATION_ID`. Admission requires fresh successor acceptance and applicable
review/policy checks, fresh exact historical merge proof, and confirmed termination of the prior
owner and its registered groups. An immutable handoff and atomic reservation transfer preserve the
old unknown record unchanged. This is not retrying the old operation or unlocking from a saved
reconciliation report. Ambiguous push/PR outcomes, stale authorization and unknown cleanup remain
blocked for that handoff. A provably terminated ambiguous push instead has an autonomous, one-use
[successor recovery path](../features/source-push-recovery.md) (invoked directly via
`source recover-push --pin FILE` or seamlessly through `source push --pin FILE` on a new branch).
Neither path force-clears or implicitly replays an operation.

## Explicit administrative acceptance

The two [v1 administrative classes](../features/delivery-admin-acceptance.md) admit only one canonical
release-ledger append, or one existing project closeout and its correctly generated index. Mixed or
unknown changes require the normal full gate. Each administrative head still needs fresh independent
review; administrative evidence is distinct from full-run acceptance and grants no deployment rights.

Eligible tool-mediated full-gated source merges with independent local review finalize a private
anchor as part of the [native qualification handoff](../features/delivery-qualification-handoff.md).
Confirm `anchorHandoff.status` is `registered` before retiring its source context. An incomplete handoff
does not undo or permit replay of a verified merge. Manual export remains the recovery path:

```sh
npm run delivery -- admin anchor-export --operation-id MERGE_OPERATION_ID \
  --local-review /absolute/private/review-descriptor.json --output /absolute/private/anchor.json
npm run delivery -- admin validate --class project-closeout-v1 --anchor ANCHOR_SHA256 \
  --scratch-parent /absolute/private/scratch
npm run delivery -- source inspect --admin-evidence EVIDENCE_SHA256 --output /absolute/private/admin-pin.json
```

Worktrees share `origin/master`; a fetch elsewhere is not an originating-checkout-local operation.
Export derives its accepted base from genuine native records and exact merge proof, not a public
override. Forward tracking-ref movement may remain eligible, but a changed candidate/toolset/branch,
reboot, receipt replacement or expiry still refuses. Preserve the original evidence through handoff.
Verify the attributable merge result, tree and sole parent/base, not merely the successful request.
The [handoff contract](../features/delivery-qualification-handoff.md#immutable-merge-objects)
requires local corroboration of the exact immutable squash object; missing objects are not permission
to omit that check. Complete the native handoff or supported manual export before retiring the
qualified context, and preserve unresolved outcomes for reconciliation rather than retrying merge.

If `delivery-admin-v1/publisher.lock` remains after refusal, stop publishers across the shared
checkout and preserve the lock, records, completion markers and original handoff evidence.
There is no automatic unlock. Establish publisher termination independently and verify a private
offline copy against the [registered-history policy](../features/delivery-qualification-handoff.md#registered-history-across-command-changes)
before seeking explicit owner authorization for recovery. Unknown ownership or incomplete records
remain blocking. Manual export still requires the original qualified checkout and unexpired receipt.

The source merge operation ID is 32 hexadecimal characters; anchor and evidence IDs are 64.
V1 evidence cannot authorize a push because its originating receipt must remain byte-identical.
Use ordinary full-gated delivery in a separate checkout or eligible V2 delivery. For V2 run full
CI on the administrative candidate before typed validation, then pass the evidence ID explicitly
to `source push/pr/merge` and `artifact review-package`. Push and recovery require both proofs
before intent and in the private hook. [Publish full CI](testing.md#publish-full-ci) separately. A
closeout following a merged reservation also names `--predecessor-operation` with that exact source
merge operation, not an evidence ID. A validation attempt is not a consumed merged transition.

Keep the originating receipt and qualified checkout/toolset context available. Import recognizes
only an already locally registered anchor in the same repository scope; it cannot restore revoked
acceptance or migrate active eligibility. Expiry never extends beyond the root receipt's 24-hour
bound or the administrative anchor's one-hour window. Historical `run.json` observations do not
replace or revoke receipt authority. Unknown ownership, changed context or incomplete evidence refuses.

### Independent project closeout v2

For an existing tracker lifecycle/append-only update and its exact generated index, explicitly select
the [independent documentation contract](../features/project-closeout-v2.md):

```sh
npm run delivery -- admin validate --class project-closeout-v2 --scratch-parent /absolute/private/scratch
npm run delivery -- source inspect --admin-evidence EVIDENCE_SHA256 --output /absolute/private/docs-pin.json
```

V2 derives checker qualification from registered native historical full-gate, review and attributable
merge proof; merely having checker code on `master` is insufficient. Establish that real provenance
through normal source delivery and anchor export first. Synthetic test records are never operational
qualification. Do not pass a v1 `--anchor` or `--predecessor-operation` to v2 validation.

Fresh documentation evidence binds the current candidate/base, qualified checker, dependencies,
toolset, boot and six successful checks for at most one hour. Historical application receipt expiry
or retirement of its original checkout/toolset does not by itself expire unchanged checker provenance.
Checker-policy drift, including project `.npmrc` changes, requires fresh checker qualification.
Base advancement or documentation-evidence expiry requires a newly checked candidate, not rebinding.

Use the returned evidence ID on each source and review-package command, as above. Exact-head
independent content review and all ordinary publication safeguards still apply. V2 is not application
acceptance, release-reservation authority, permission to deploy, an old-guard reclaim mechanism, or a
general documentation exemption. Unselected source delivery remains full-gated.

For reconnectable documentation pushes, keep the exact pin, evidence ID and packaged independent
review in a private workspace outside the checkout. Use a new locator in that same workspace:

```sh
npm run delivery -- source push --pin /absolute/private/docs-pin.json \
  --admin-evidence EVIDENCE_SHA256 --resume-file /absolute/private/push-request.json
npm run delivery -- source status --resume-file /absolute/private/push-request.json
```

The locator is written before launch and grants no authority. The new client can use any checkout
sharing that Git common directory. Read `resume.state` for `running`, `confirmed` or `unknown`, and
the operation ID, intent and cleanup separately. A verified result can coexist with uncertain
cleanup; a missing record or matching remote ref is not proof of no effect or permission to replay.
Do not pass the same locator back to a push or use another path to try again when state is uncertain.

Once strict same-boot termination is proved for a current unknown push with durable intent,
prepare a new branch and run `source push --pin FILE --admin-evidence EVIDENCE_SHA256` or
`source recover-push --pin FILE --admin-evidence EVIDENCE_SHA256` (no manual Owner approval file or
15-minute plan timer is required; `source recovery-plan` remains available for read-only inspection).
Reuse valid exact documentation evidence and review within the evidence's own lifetime; if expired or
changed, rerun only the applicable documentation checks and bind the new run to independent review.
This does not deploy.

## Internal image-only update

Use the existing [reservation and publication tooling](../release-distribution.md#4-internal-and-offline-delivery-lanes)
to establish a fresh immutable release identity. These commands do not grant publication authority,
silently pull unavailable images or build an application from a dirty checkout.

Read-only published-identity planning is available through:

```sh
npm run delivery -- release plan --request /absolute/private/release-request.json
```

The request is `{version,expectedDigest,revision,platform}`. It verifies the checked-out reservation,
locally known merged-source ancestry, both registry namespaces and immutable platform metadata using
the existing verifiers. This does not fetch a newer remote-tracking ref, establish source review or
gate acceptance, reserve/publish an image, or grant deployment authority. The result explicitly
returns `publicationAuthorization:false` and `deploymentAuthorization:false`.

Before reservation work, `release preview --request /absolute/private/preview-request.json` accepts
`{version,revision,healthUrl?}`. It observes fresh remote source, local tracking freshness, optional
bounded `/api/version` identity, locally provable ancestry and source-journal activity. A live revision
already containing the requested commit yields `verify-existing`, not another release. Registry,
remote-tag and comprehensive activity checks remain explicitly unassessed; they never become a claim
that a version is globally available. Missing objects, cancellation and unsafe or oversized ledger/
response data remain unknown. Preview performs no fetch, reservation, publication or deployment.

```sh
npm run delivery -- deploy plan --request /absolute/private/request.json
npm run delivery -- deploy approve --plan /absolute/private/binding.json \
  --owner-ack /absolute/private/approval-request.json
npm run delivery -- deploy apply --plan /absolute/private/binding.json \
  --approval /absolute/private/approval.json
npm run delivery -- deploy verify --plan /absolute/private/binding.json
```

The binding contains `stateDir` and the returned `planHash`; retain it with the plan, exact review,
approval and operation evidence. The request explicitly identifies canonical installation, external
private state directory, Docker context/project, closed ordered Compose profile, version endpoint
and target index/platform/version/revision/format. Keep state outside all real bind-mounted data.
See executable help for exact JSON schemas; unknown keys/flags fail before execution.

Planning binds the daemon, profile and implementation, source/candidate environment and renders,
platform index/manifest/config identities, runtime envelope and positive source/target compatibility.
Unknown, migration-required, incompatible or pending installation state refuses an image-only
operation. Compatibility probes mount keeper data read-only with no network, no capabilities and
no writable root filesystem. Matching data-format labels alone is not proof of compatibility.

### Mutable data mounts and protected paths

Shared app/media data may use group/world-write modes or POSIX ACLs for real writers. This does not
weaken installation, code/config, private-state, review or rollback guards, and never authorizes
chmod/chown of live data. The typed boundary derives only from the validated closed Compose bind
set and existing optional recovery policy. It binds canonical roots and every ancestor, lossless
decimal device/inode identity, UID/GID, mode/special bits, and separate access/default ACL state.
Only verified `ENODATA` is absence; unsupported/denied or incomplete capture fails closed. Child
contents, names, sizes and volatile timestamps are not evidence inputs.

A fixed, isolated stdlib Python collector uses no-follow directory FDs and its own pinned proc-fd
alias. Running-container root objects must agree with host evidence; path strings alone are
insufficient. Helper execution clears inherited loader/configuration environment without altering
the app's declared environment. Data cannot contain or physically alias protected paths; private
state stays outside data in both directions. Legitimate data subdirectories under installation are
not broadly rejected.

The original expected boundary is checked at plan retention, approval, after long compatibility
work before consuming authority, immediately before environment replacement/start, and before
terminal journal success. Verification and authorized rollback/resume never rebaseline changed
ACLs or directories. Metadata/separation errors are non-retryable. Known-stopped recovery observes
identity without claiming mounted-root verification; an authorized restart must measure roots
before success. Legacy plans acquire no permissive defaults; failed journals/spent approvals remain.

Snapshots stay private; CLI summaries expose finite roles/count/hash. ACL hashes are drift evidence,
not anonymization. Checks assume a trusted host account, root, engine and writers; they do not make
Docker pathname resolution atomic or defeat ABA/inode reuse/privileged interference. Disposable
engine acceptance uses synthetic resources only, never production data.

Candidate bytes feed both Compose interpolation and service `env_file`; the actual activated render
must match before start. Apply changes only the image reference, preserves all other environment
bytes and executes only the selected app with `--no-build --no-deps`. A consumed approval and durable
intent precede mutation; missing health/version/identity/envelope evidence is not success.

Deployment approval requires Owner and independent reviewer names/session IDs plus a retained
private review file and its SHA-256. The completed report binds scope, plan and implementation
identity and includes the actual terminal approval narrative. Caller assertions are recorded as
operator-attested provenance, not cryptographic reviewer authentication. Use executable help for
the exact report schema; two different names and `attested:true` alone are insufficient.

Execution uses fixed system Docker/curl paths and binds the selected plugin/config bytes. This
still trusts the operator's account, Docker daemon and admitted host configuration; it is not a
sandbox against the same privileged account. Tool/plugin/config drift requires a new reviewed plan,
not manual editing of an old plan or approval.

Verification never starts or restarts anything. It distinguishes index, selected platform manifest
and config digest across Docker image stores, checking health, API identity, non-root user, mounts,
ports and network MTU. Health waiting derives from the configured healthcheck rather than an
optimistic fixed short timeout.

## Interruption and recovery

Retain failed journals and backups. Never automatically repeat apply, steal an unknown crash lock,
rewrite failure as success or claim that restoring `.env` rolled back a running image.

`deploy recover --mode verify` is read-only; `--mode reconcile` records fresh verification without
restarting. Rollback requires separately scoped authorization plus a fresh proof that the prior
image remains compatible after candidate execution. Unknown compatibility refuses rollback. Resolve
an abandoned lock only after independently proving its owner terminated; preserve evidence and
follow the operation's safe recovery boundary rather than deleting files until a command runs.

For an interrupted environment replacement or rollback, use a fresh observation-bound approval
with scope `image-resume-target` or `image-resume-source`, then `deploy recover --mode resume-target`
or `--mode resume-source` with its approval descriptor. The tool checks the exact environment,
runtime, journal and compatibility observations before changing anything; stale observations refuse
recovery. Original apply authorization remains spent. `runtimeStarted` reports whether recovery had
to start the desired image. Unknown journal schemas/phases are unresolved, not verified success.

## Evidence limits and acceptance

Ordinary tests use synthetic filesystem/process/remote inputs and real Compose rendering, not live
registry writes or installation actions. An opt-in disposable-engine rehearsal is separate evidence,
uses only labeled synthetic resources, and must not be mistaken for qualification of real keeper
data. Physical browser/Owner acceptance remains separate from deployment verification.
