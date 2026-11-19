---
project: "Source Push Recovery"
description: "Fail-closed, Owner-approved handoff after a terminated ambiguous source push."
status: complete
availability: "current"
availability_note: "Exact Owner-approved terminated-push recovery is implemented, live-verified and published; prior outcome and unrelated holds remain preserved."
current: "Legacy recovery is verified; the durability milestone adds reconnect status and a same-class successor for independently checked project closeouts."
next: "Use the documented v2 procedure only with registered checker qualification and separate exact Owner consent; retain all unrelated holds."
updated: "2026-11-18"
---

# Source Push Recovery

## Objective and authority

Add the smallest native recovery capability that permits a freshly accepted source successor after
an explicitly approved, provably terminated ambiguous push, without replaying that push or rewriting
its immutable operation history. This unblocks the accepted UI Feedback Fixes closeout, whose
application deployment is already complete and is not part of this tooling change.

The Owner authorizes separate private-worktree design, implementation, focused and exact validation,
and independent review. **Execution against the exact stranded operation requires separate Owner
approval after the implementation and its evidence are reviewed.** This project is not that approval.
No lock deletion, alternate-journal bypass, implicit replay, deployment, data operation, or unrelated
operational hold lift is authorized. Preserve other worktrees and the primary checkout's unrelated edit.

## Steps

- [x] Reconcile the current journal, native termination evidence, approval boundary and baseline.
- [x] Freeze a short independently reviewed recovery design and adversarial acceptance contract.
- [x] Implement the bounded capability and causal crash/concurrency/refusal tests.
- [x] Independently review and exact-gate the integrated tooling candidate.
- [x] Obtain exact-operation approval, verify supported recovery and source delivery, then resume UI closeout and safe cleanup.

### First integrated gate failure and bounded fixture corrections

The complete 43-command gate fails without publishing an acceptance receipt. The Node corpus reports
19,527 passes and 15 failures across two suites. The frozen candidate tree is
`18a216867535722331ae0ee96b34933aa1608007`; the original full-gate log remains retained.

Fourteen new public/native cases fail under the gate's long inherited temporary-directory path.
The specialist reproduces a Unix-socket path collision before correction. Fixture data and checkout
remain in the inherited temporary directory; only barrier sockets move to an owned, unique private
short directory, with explicit path bounds, awaited startup/close and identity-bound cleanup. Parent
verification under a 137-byte gate-shaped `TMPDIR` passes all 22 public/native and companion cases,
without changing deadlines, workers, coverage or production behavior. A mechanical extraction of
socket support removes the newly introduced helper-size warning before candidate freeze.

The unchanged Overview resource test also fails its absolute endpoint memory-delta assertion. A
fresh covered run passes; a small predecessor corpus reproduces sensitivity, and a natural-GC probe
demonstrates that a large memory decrease is falsely counted as growth by `Math.abs`. Independent
review approves replacing only the two absolute-value expressions with positive signed growth.
Every positive increase retains exactly the strict 120 MiB bound, and the 10-second limit, workload,
functional assertions, coverage and workers remain unchanged. Parent boundary checks and 140 focused
cases pass. The original full-gate delta's sign is unavailable, so no claim is made that this exact
failure was negative or that production peak memory is established. Independent final repair review
and the unchanged full gate must pass on the fresh candidate; no failed command is waived.

The short-socket support is extracted into a focused helper; the main fixture is below the 800-line
soft cap without removing coverage. Parent repeats the exact public/native plus companion command
under a private 137-byte gate-shaped temporary path: **22 cases in two suites pass**, with hygiene,
lint and whitespace checks clean. Data/checkouts still use the inherited directory. Final bounded
read-only review covers the socket-specific changes and the independently approved two-line memory
measurement correction before the refreshed full-gate run.

Final bounded review approves the repairs except one socket-parent length arithmetic edge. The
parent replaces the estimate with the complete longest generated path comparison and checks real
private temporary parents at 64, 65, 66 and 67 bytes: the 64-byte parent yields a valid 100-byte socket,
and 65–67 correctly select the private short fallback. Hygiene, lint and whitespace checks pass.
This one-line correction changes neither deadlines nor qualification assertions. The refreshed
candidate can now enter the unchanged complete gate; no earlier failed gate is treated as acceptance.

### Tracked-only fixture installation correction

The second full gate still refuses all fourteen public/native execution cases before claim or native
proof, while the corrected Overview case passes. Bounded diagnosis confirms an additional fixture
dependency on ignored developer Husky shims: tracked-only gate snapshots intentionally lack generated
`.husky/_` files. Planning succeeds, but the real installed-hook admission correctly refuses execution.
The fixture now copies only tracked hook bodies, provisions fresh owned shims from pinned Husky
9.1.7 dependency bytes, and invokes the real verifier during setup. Production hook checks remain
unchanged; no hooks are installed into the caller, gate snapshot root or toolset.

Independent review approves that causal repair. Parent uses the actual candidate snapshot API and
captured private toolset Node executable, asserts generated caller hooks are absent, and runs the exact
public/native plus companion selection with private HOME and a 125-byte temporary path: **22 cases in
two suites pass**, with confirmed successful child termination and snapshot cleanup. This closes the
environment gap left by earlier system-Node overlay qualification. Complete evidence is retained in
`/tmp/opencode/stranded-push-parent-tracked-snapshot.log`. Scoped hygiene/lint and staged whitespace
checks pass. Neither failed full gate produced acceptance; the unchanged complete gate is required
again on the refreshed candidate, and exact live-use authority remains absent.

### Accepted candidate, environment drift and pre-landing audit

The third unchanged full gate passes all **43 commands**, including **1,066 Node suites and 19,542
passing cases with 36 skips**, and every required frontend, Python, browser and visual stage. Parent
verifies the actual reusable receipt and commits the exact accepted tree as `31daeefd`. Independent
receipt-bound review approves that commit without findings; the actual completed terminal text is
retained and packaged unchanged. These remain historical evidence for that accepted identity.

Inert planning later refuses before any Owner request. Read-only diagnosis isolates receipt admission
as the refusal boundary and candidate comparison reports toolchain-only identity drift; source,
policy, dependencies, environment and comparison base still match. An empty generated Python
probe directory appeared after acceptance, consistent with an interrupted planning attempt, but exact
creator attribution cannot be established. No directory is deleted merely to reproduce the accepted
hash. Supported retirement retains the complete old toolset and probe, archives the original receipt
and readiness bytes, and invalidates current acceptance before normal re-preparation. Parent verifies
the replacement through the canonical resolver, unchanged dependency identity, absence of the old
current receipt, intact retired probe and clean source. One complete capture takes **27,476 ms**.

The Owner requests a bounded parallel pipeline investigation before paying for fresh acceptance.
Independent Opus review identifies a blocking timing contradiction: recovery executes six
authorization prechecks, each performing eight full candidate captures. At the measured capture
cost, those 48 captures alone take about **1,319 seconds**, exceeding the fixed **900-second** plan
and approval lifetime even before remote observations or Owner response time. Instant fixture
captures do not reveal this failure, which can occur after irreversible approval consumption.

Parent independently reproduces the intended failure on unchanged production code through the real
lifecycle and journal. The zero-cost control reaches durable intent after six prechecks and **48
captures**; a plan approved after ten minutes with a simulated thirty-second cost per capture expires
after ten captures, before any claim, native binding or push effect. The focused run reports **16
passes and one intended regression failure**. A prior parent harness attempt failed secure temporary
ancestry before reaching recovery and is retained as failed diagnostic evidence, not proof of this
timing defect. The causal rerun uses private cache ancestry and explicit normal gate permissions.

The bounded repair must retain every local fence after asynchronous observations while performing
one complete candidate capture and receipt verification at the end of each authorization precheck.
It must recheck secure input/native manifests, hook readiness, checkout and Git-directory identity,
HEAD/tree/branch/local base, bound review and clock after that expensive capture. Independent
contract review confirms that secure-reader manifests and complete candidate acceptance are distinct
requirements; the feature contract now makes that distinction explicit. No lifetime, phase, schema,
journal, lifecycle or gate change is authorized. A causal simulated-clock regression through the real
lifecycle and journal, plus post-capture refusal evidence, is required before fresh exact acceptance
and a new receipt-bound review. The previous receipt and review must not be edited or rebound.

Read-only production source status succeeds across all 35 registered operations; the original
predecessor outcome remains unknown. Capture interruption resilience, planner-only optimization,
ordinary-push fast-forward admission and consumed-before-transfer foreclosure are retained as
follow-ups, not additions to this patch. No inert plan, exact-use approval, transfer, publication or
new application deployment is claimed.

### Bounded timing repair qualified and independently approved

Recovery now performs exactly one complete candidate capture and receipt check at the end of each of
its six authorization prechecks, while retaining every asynchronous local fence and every phase.
After the capture it repeats cancellation, implementation identity, secure input/native bindings,
hook, local pin/base, bound review and final clock checks. Plan lifetime remains exactly 900,000 ms;
planning, journal, lifecycle, CLI, schemas, capture mode and remote-observation order are unchanged.

The real lifecycle/journal timing regression now reaches durable intent with approval issued ten
minutes after plan creation and exactly six simulated thirty-second captures. Post-capture expiry,
input metadata, hook, native proof, receipt and toolchain drift refuse at the claim, transfer and
intent boundaries; a bound-input change during the first Owner GET stops before the next GET. The
native fixture explicitly verifies its bare master and matching local tracking ref rather than
weakening the production local-base guard.

Parent runs the five focused suites through the actual tracked-only candidate snapshot and captured
toolset executable, with private HOME, a 125-byte temporary path and no generated caller hooks:
**95 cases in five suites pass**. Snapshot source/tree/base/dependency verification and cleanup pass.
This establishes focused composition evidence, not full acceptance; capture/clock/native/GET seams in
the component adapter remain explicit, and the public/native suite retains its real filesystem,
process, hook, witness, local-bare push and guarded-transition checks.

Independent Opus repair review approves with no must-fix findings and explicitly confirms the feature
contract's manifest/acceptance distinction. Parent reconciles that approval against the actual green
snapshot run. The finalized candidate still requires every unchanged full-gate command and a new
receipt-bound review; no prior acceptance is rebound and separate exact live-use approval is absent.

### Live recovery and normal publication verified — 2026-11-05

This append supersedes earlier pending-state descriptions without rewriting their historical evidence.
The timing repair's finalized source commit `24ea4768655e88577ff04626a7156c4c6a4b153d` passes every
unchanged full-gate command: **1,066 Node suites and 19,563 cases pass, with 36 skips**, together with
all required frontend, Python, browser and visual stages. Independent receipt-bound Opus review
approves the exact source and current acceptance; the actual completed terminal text is retained and
packaged unchanged.

A later root-owned daily package update changes declared host runtime inputs, including the PCRE
library and system loader cache. Private toolset payloads, dependency identity and source remain
unchanged. A bounded passthrough observation reproduces the new stable identity; a fresh normal
43-command run validates that current host without a source patch, input exclusion or re-preparation.
The recorded loader-cache and PCRE bytes remain unchanged across that run. This establishes current
acceptance, not an invented accepted-time per-file baseline for the earlier host. A new independent
receipt-bound review is obtained rather than rebinding the prior report.

Two inert plans expire while their confirmation calls remain pending. Preflight guards stop before
creating approval files or executing recovery, and neither consent is carried forward. After a fresh
live handoff, the Owner separately approves the exact new plan and its disclosed unknown predecessor
outcome, irreversible claim policy, unmerged bootstrap and older-tool compatibility boundary.

The supported `source recover-push` completes once in **251,232 ms**: the exact successor is verified,
coordination is released and cleanup is certain. Parent independently confirms the remote head equals
the accepted commit, retained plan/claim/history bindings agree, and no allocation guard or current
reservation remains. Both predecessor raw files retain their original bytes, device/inode identity,
permissions, ownership, size and timestamps. Its former outcome remains unknown; this successor's
success does not prove attribution or manufacture a no-effect conclusion for the predecessor.

Normal source publication then creates **PR #1039** through the repository CLI. Because both policy
APIs return 403, the Owner provides the separately required fresh policy assurance; returned server
rules, reviews and checks remain binding. The normal guarded squash merge is verified as
`c782db4b5b738d40bae6653fcf04d119ca92c95f`, with exact accepted tree
`d18972e7b10a10519be08f05d6e561a898b1de8d` and single parent
`6a181a178cc0fcb4dda4c0ddcee51a4ed59c4fcd`. Journal cleanup is released and the release handoff is
unblocked. No second recovery push, old-command replay, journal edit or manual lock deletion occurs.

The accepted UI closeout is preserved and resumed on a new branch from that published base. Its
historical receipt and review do not authorize the changed base/policy. Fresh integrated acceptance,
normal closeout publication and conservative owned-lane retirement remain execution work. Live
tool-service consumers keep the old recovery checkout intact until scoped shutdown is established;
no unknown process is killed and no other worktree is pruned. All private evidence and deferred audit
findings remain retained. No additional application deployment, migration, namespace cutover,
hardware/AI activation, backup-policy change or resident-fix integration is included.

### Owned recovery lane retired with evidence preserved

The Owner separately authorizes a source-directory-only cached-service disposal and conditional safe
checkout cleanup. The documented scoped operation completes without global reload, restart,
configuration change or manual process killing; a fresh complete scoped process scan confirms that
no consumer remains. No old agent is resumed and no inference safeguard is reset.

Before retirement, the accepted source commit is retained in a verified Git bundle. Source-specific
gate histories, diagnostics, private runtime/probe evidence, toolsets and workflow state are archived
outside the checkout. The previously unexplained empty probe retains its original inode and empty
contents; it is not deleted to reproduce a fingerprint. Protected predecessor/native evidence paths
do not overlap the removal target, and shared source journals and all other worktrees are untouched.

The clean, unlocked checkout is removed with plain Git worktree removal after fresh merged-PR/head
and quiescence checks. The exact merged remote source ref is deleted. Ordinary local branch deletion
refuses the squash-nonancestor ref, so that ref is retained without force or history rewriting.
Parent verifies the checkout and its worktree-private metadata are absent, all 38 shared journal
operations remain readable, the recovery history stays verified with no current reservation, and no
allocation guard remains. The preserved UI closeout continues independently on its new branch;
its remaining acceptance/publication and physical Owner checks are not claimed complete here.

## Fixed safety constraints

- The existing 43-command policy, coverage, workers, timeouts and independent-review requirements stay.
- Process absence alone is not proof of terminated ownership. Bind authoritative native supervision,
  original owner and descendant identities, immutable operation bytes and the current reservation.
- Preserve the old ambiguous outcome honestly. A matching remote ref is not proof of attribution;
  Owner approval does not manufacture evidence that an earlier push succeeded or had no effect.
- Do not replay old commands, rewrite their records, force-clear a lock, or silently change journals.
  Any reservation transfer must be explicit, durable, concurrency-safe and interruption-safe.
- Bind fresh successor acceptance, exact pins, current remote base, applicable review/policy and a
  narrowly scoped, fresh approval. Reject stale, forged, mismatched and uncertain inputs before effects.
- Keep read-only status/reconciliation non-authorizing. Missing terminal/cleanup evidence remains unknown.
- Keep private records, identifiers, supervision details and approvals outside Git as appropriate;
  never print secrets, environment arrays, arbitrary process arguments or raw care data.
- Actual recovery remains held until separate exact-operation approval. Unknown push/PR state must
  not gain a general-purpose bypass, and the merge-only contract must not be weakened implicitly.

## Evidence path and ownership

The parent owns shared contracts, composition, documentation, integration and final validation.
Read-only recon and independent safety review precede writer dispatch. Writers will receive bounded,
non-overlapping files and exact focused commands after the design contract is settled.

Evidence must cover the real public entrypoint, journal and native-supervision boundaries, including
live/reused identities, incomplete or forged termination, stale approval, changed old/successor pins,
remote-base movement, competing recovery attempts, persistence interruption and no-replay canaries.
The prior record and evidence bytes must survive both successful and refused transitions. Focused
diagnostics do not grant full acceptance or exact-operation authorization.

## Baseline and current status

The recovery branch starts from the verified reservation merge `6a181a178cc0fcb4dda4c0ddcee51a4ed59c4fcd`.
The existing documented handoff supports interrupted merges only; read-only reconciliation cannot
release the unrelated stranded push. The UI closeout's accepted commit, receipt, packaged review and
clean worktree are preserved separately. If recovery integration changes its source base or policy,
the closeout must be integrated and revalidated legitimately rather than silently rebinding evidence.

No recovery implementation, baseline test pass, full acceptance, source publication, reservation
transfer or operation against the retained source journal is claimed at kickoff.

### Read-only contract and safety reconciliation

Recon confirms that the reusable admission path is the existing source lifecycle, native supervision
verifier and journal generation transfer, not a second coordinator. The current merge handoff must
retain its positive historical proof and separate schema. The stronger native termination verifier,
not an absent owner PID, supplies the operation-bound sealed registry, complete observation chain,
storage identity and current process/group checks.

Independent safety review requires distinct push authority, explicit acceptance of an unknown old
remote outcome, raw-byte binding where claimed, one-use approval, and no unreserved coordination
gap. The design must settle post-transfer/pre-intent rejection, supervisor/zombie/boot policy,
freshness revalidation and crash boundaries before implementation. Same-UID operator/root trust
remains the existing model; no signing service or privileged daemon is introduced. These review
constraints do not authorize actual recovery.

The dedicated security-reviewer account pool is unavailable; an independent read-only Oracle safety
review supplies the constraints without model/account configuration changes. A separate Oracle
design review consumes those constraints and the recon map. Parent checks confirm source/test
bytes are untouched and project/index and documentation budgets pass.

The first explicit toolset preparation stops for a missing controlled-path ShellCheck prerequisite.
The new incomplete toolset is retired through its supported command; accepted UI receipt and shared
Git-config bytes remain unchanged. Supported explicit tool inputs and a private copy of the pinned
Node archive are used for re-preparation. This is provisioning, not a baseline or acceptance pass.

### Frozen recovery contract and baseline preparation

The Oracle design and concrete interface addendum are reconciled into the routed
[terminated push recovery contract](../features/source-push-recovery.md). It fixes an inert plan and
distinct recovery-push command, exact 15-minute plan/approval bindings, irreversible consumption,
strict native absence and raw-byte snapshots, one durable reservation replacement and verified-only
successor release. Post-transfer rejection intentionally remains blocked. Only later exact Owner
approval can permit use of the reviewed unmerged tooling for its own publication.

Historical reads verify consumption-time validity and preserved structure without demanding a still
current successor reservation; live admission/intent checks enforce current ownership separately.
The capability is narrowed to the default store and a different-branch successor. These integration
clarifications preserve the independent safety invariants and must be covered by tests and review.

The native worktree's permissive new hook/metadata modes are hardened only within that newly owned
checkout, preserving tracked executable bits and file contents. The installer mode change invalidates
the second prepared fingerprint, so the supported retirement/preparation path is used rather than
editing readiness records. Unused newly retired dependency payloads are removed after native
retirement; preparation logs and the original UI/tooling context remain preserved. Final preparation,
explicit hook setup and read-only doctor succeed with every check ready. Original UI receipt and
shared Git-config byte hashes remain unchanged.

For focused baseline diagnostics, the new checkout copies its own verified private dependency payload;
this does not grant acceptance or replace the fixed private toolset used by the full gate. All eight
existing source/journal/native-supervision regression files pass through the unchanged test wrapper:
**434 cases**, exit 0. No source implementation changed during that baseline; accepted UI receipt,
shared Git-config bytes and retained stranded-operation phase state remain unchanged.

Two disjoint implementation lanes now own the pure policy/schema tests and the private journal
facade/store foundation. The parent supplies only a small shared deterministic codec, tested further
by the policy lane; it grants no authority or state effects. Native-proof and transition leaves follow
stable interfaces, then one integration owner wires the real public entrypoint. No live recovery is run.
The first fresh writer account is unavailable; native idle/no-artifact checks precede continuation of
retained writer contexts using their existing bindings. No model priority, account or user configuration
is changed, and no overlapping writer is admitted.

The pure policy/codec leaf passes the parent's unchanged diagnostic wrapper: **163 tests**, with
scoped hygiene, lint and whitespace checks clean. Plan/approval schemas, canonical hashes, freshness
and immutable identity bindings perform no filesystem, network or authorization effects. Serialized
metadata modes use the agreed permission/special-bit representation; actual type and link verification
remain in secure I/O. Intent and review identity payloads are frozen in the feature contract. This
component evidence is not integrated acceptance or permission to operate on the retained reservation.

The private facade/store correction is reconciled with the pure policy: serialized mode fields now
agree, external input files have read-only byte/metadata rechecks, and historical reads retain nullable
current ownership without granting live authority. The parent passes **369 cases** across five policy,
store and unchanged journal/merge suites; scoped hygiene, lint and whitespace checks pass. Existing
merge-only admission remains unchanged. This is component evidence, not a completed recovery path.

Read-only hook recon and parent code inspection confirm that the ordinary push already binds one
exact destination update and its advertised old OID through the private pre-push descriptor. Its
non-force/no-mirror/no-follow-tags/no-submodule flags remain. Recovery will feed the approved
preimage into that existing fence, not invent another hook schema or force/lease mode. The hook
witness proves the guarded hook ran; it is not an independent transcript of the old OID.

Two disjoint leaves now implement the guarded journal transition and strict native proof. Journal
component tests may inject proof/acceptance callbacks only as disclosed unit seams; decisive public
entrypoint evidence must later exercise the real native verifier, journal, processes and filesystem.
No live recovery or publication occurs in these leaves.

The transition inference lane subsequently hits the runtime safety pause. Native stopped/idle state
is confirmed; partial source/tests are preserved without automatic retry, replacement or model/budget
change. Parent syntax checks pass, but paused-artifact verification reports 28 passing tests and three
reporting-state expectation failures. That work is not accepted. The independent proof lane may
continue; resuming the paused lane requires a fresh explicit user/native authorization. This pause
does not authorize live journal recovery and makes the earlier overall closeout estimate uncertain.

The Owner subsequently gives a fresh explicit instruction to resume transition coding through native
continuation, without changing budgets, models or recovery authority. The bounded correction covers
the three reporting-state expectations and a typed-history interface mismatch found during parent
reconciliation; no live use is included. Internal notices are not used to clear the pause.

The strict proof leaf independently passes the parent's **59 cases** across its new proof tests and
unchanged supervision regressions, with scoped hygiene, lint and whitespace checks clean. Its current
path uses actual child-supervision evidence. Transferred-view component tests stub only typed history;
journal state, native chain/process checks and successor binding remain real. Integration with the
actual transition leaf and public CLI/crash path remains required. Existing merge verifier behavior
is retained; these focused checks do not establish full acceptance or exact-operation permission.

### Transition correction accepted; public integration in progress

After the host-admission clarification, the retained transition lane completes its bounded correction.
Parent inspection confirms that internal history exposes exactly the deeply frozen, canonicalizable
`plan`, `approval`, `claim`, `handoff`, `successor` and `reservation` values, without private buffers
or a summary replacing the typed contract. Refusal metadata distinguishes unverified ownership,
verified predecessor ownership and consumed-before-transfer state. The original safety assertions
now execute past the three corrected reporting expectations.

The parent independently passes **31 cases** across transition and crash suites, with scoped hygiene,
lint, syntax and whitespace checks clean. The component crash suite uses actual competing processes,
SIGKILL and journal/store persistence, while its proof and authorization callbacks remain synthetic.
This is not yet native or public-command qualification. No live recovery, staging or commit occurs.

Two non-overlapping lanes follow: new test-only real proof/history composition evidence, and one
public integration owner for parsing, inert planning, normal-push reuse, native worker/lifecycle
binding and safe result projections. Production leaves are frozen during those lanes. Public
CLI/native crash qualification, integrated independent review and the normal exact gate remain owed;
exact-operation approval is still absent.

The public integration lane subsequently stops at `OMOS_INFERENCE_SAFETY_PAUSE`; native stopped/idle
state is confirmed. Its eight modified production files are preserved without automatic continuation,
replacement, model changes or budget resets. Parent syntax and whitespace checks pass, and **301
existing regression cases** pass across source, lifecycle, CLI and CLI-process suites. The two required
new public-recovery test files do not yet exist, so the exact lane command exits 1 with no tests found;
scoped lint also exits 1 with twelve errors, including unresolved native-verifier lookup and a
policy-module/helper name collision. These partial changes are not accepted. The independent
test-only native-composition lane continues; resuming public coding requires fresh human/native
authorization and does not authorize actual recovery.

### Real native composition and bounded repair

The new test-only composition lane uses the actual C transition/history APIs and actual predecessor
and successor native supervision. Parent reproduction confirms **50 passes and one failure**: the
transferred verifier compares equivalent predecessor-owner objects using insertion-order-sensitive
JSON rather than the shared canonical encoding. The parent replaces that single comparison with the
already-used canonical comparator in the new transferred verifier; existing merge behavior is untouched.

After that bounded repair, the parent independently passes **96 cases in six suites**, covering real
native composition, the proof component, transition/crash components and unchanged supervision
regressions. Scoped hygiene, lint and whitespace checks pass. The positive path now persists intent,
verifies the transferred proof and releases only after verified completion; historical reading after
expiry, release and implementation-checkout removal stays non-authorizing. Original operation,
locator, supervision and old-ref canaries survive. Receipt/review/authorization inputs remain disclosed
component seams, and the fixture does not perform a remote push. Actual public CLI/crash evidence
and integrated acceptance remain outstanding.

The Owner separately gives a fresh **Resume CLI coding** instruction. That authorizes native coding
continuation only, not live recovery or safety resets. Before continuing the retained public writer,
a bounded read-only Oracle clarification checks how existing review trust handles an intentionally
unpushed bootstrap author and whether merge-only protection policy belongs at a recovery-PUSH fence.
No new schema, policy assurance, Owner acknowledgment or publication authority is inferred.

The Oracle clarification is parent-reconciled against the existing review-package and local-review
source. An unpublished candidate's author identity is the bound terminal artifact's operator-attested
identity, not a remote commit lookup. Merge-only protection substitution remains in the later normal
merge path. Recovery authorization must forward the fixed before-guard, under-guard and before-intent
phases so predecessor-current proof is used before transfer and exact transferred/current-successor
proof afterward. These implement the existing contract without new CLI/approval authority.

The supported retained-child continuation is then refused by the host: the child remains paused for
loop safety (`permit-cap`) and requires a distinct external user message **in that child session**.
The fresh parent-session coding approval did not admit it. No alternate writer, model change, budget
reset, configuration change or further child retry is attempted. Public edits remain preserved and
unaccepted; actual recovery remains held. Independent native composition and documentation checks
are complete, while all remaining implementation/public qualification/publication work depends on
this human/runtime admission boundary.

After the Owner's fresh go-ahead, one supported retained-child continuation is accepted as a background
dispatch. No safety state, budget, model or configuration is manually reset, and no replacement writer
is started. Submission alone is not proof of actual coding admission or completion; the existing public
scope remains reserved until native terminal evidence arrives. Partial public work is still unaccepted,
and the distinct exact-operation/live-use hold remains unchanged.

A user-requested OpenChamber dispatch is subsequently accepted for that same retained session, with
explicit parent-conveyed provenance rather than a claim of manual human input in the child. Result
delivery is pending and read-only tracking reports recent activity, while authoritative native status
is unavailable. Dispatch/activity is not acceptance: preserve ownership, await terminal evidence,
and reconcile actual artifacts and focused tests before accepting work. No alternate session,
model/configuration change, manual safety reset or live recovery is introduced.

### Public integration component evidence

The retained writer's OpenChamber terminal result supplies the missing public implementation after
the tracked delegation returns no public text. Both deliveries are reconciled as one lane, not treated
as permission to start another writer. Parent inspection confirms strict parsing/private-file identity,
direct unsupervised planning, supervised recovery IPC, fixed-phase reauthorization, shared PUSH
hook/effect reuse and allowlisted lifecycle outputs. Recovery-specific orchestration is in a separate
module rather than expanding the ordinary source-operation module with all planning logic.

The parent independently passes **320 cases in six suites**: 19 new CLI/orchestration component cases
and 301 unchanged source/lifecycle/CLI/process regressions. Scoped hygiene, ESLint and whitespace
checks pass. The new component fixtures use synthetic receipt, network/authorization and native-proof
seams; the real temporary-journal transfer test stops before intent/effect. This establishes component
behavior only, not the real public native path, crash qualification, exact acceptance or live authority.

A test-only specialist now owns new public/native qualification files; a separate read-only Oracle
reviews integrated production safety. Production is frozen while those lanes run. Their terminal
evidence and any repairs precede the exact normal gate and final receipt-bound review. The separate
Owner-approved exact live-use boundary remains unchanged.

### Independent implementation review: repairs required

The independent integrated review is complete and does not approve acceptance. Parent source
inspection confirms five bounded must-fix paths: verified-only close loses release uncertainty;
recovery omits ordinary installed-hook admission; missing receipt storage can be initialized during
refused inert planning; output protection excludes only toolset fragments; recovery preparation
omits operation-capacity and successor-ID admission guards. The reviewer reproduces release-state
misreporting with a simulated post-removal fsync failure; the remaining findings have causal source
paths but require focused dynamic regressions. These are repairs to the frozen contract, not new
recovery scope or authority.

The retained public writer owns those production repairs and new fault/admission regression tests.
The public/native writer retains disjoint test-only ownership; any snapshot evidence affected by
production repairs must be refreshed before acceptance. Existing passing component counts remain
historical evidence, not proof that these new failures are covered. Independent re-review, actual
public/native qualification, exact gates and final receipt-bound review remain required.

### Five-finding repair verification

Parent inspection and **156 passing cases in seven suites** verify the bounded corrections: uncertain
verified-only close throws and stays uncertain through lifecycle/public projection; installed-hook
checks occur before recovery consumption; recovery receipt reads do not initialize storage; complete
toolset-root output is excluded; and capacity/ID collisions refuse under the allocation guard before
claim allocation. Focused fault tests check actual journal residue at unlink, rmdir, registry fsync and
release-receipt faults. Scoped hygiene, lint and whitespace checks pass.

The first parent run inherits a restrictive `077` umask, causing an unchanged ordinary-journal test's
explicit `0755` negative fixture to be created as `0700`; it reports 155 passes and one failure.
The normal `022` environment rerun passes all 156 without changing source, assertions or gates. Both
logs are retained; this is diagnosed fixture-environment evidence, not an ignored failing requirement.
Independent re-review is active. Public/native qualification must exercise the repaired source before
its evidence is accepted; no full gate, commit, publication or actual recovery has occurred.

Independent bounded re-review closes all five findings with no material introduced regression found
in the inspected repair scope. Parent retains the already-run 156-case evidence; the reviewer does
not claim to rerun it. Parent status/diff checks remain clean, and the focused source-inventory test
passes. This advisory closure does not replace public/native qualification, full exact acceptance or
the final receipt-bound review; the test-only public/native lane is still active.

The public/native lane subsequently returns its integration artifacts. Parent inspection confirms
real copied-checkout CLI/worker, native proof, journal, hook/witness and local-bare push composition;
receipt/capture and GitHub GET seams remain explicit. Scoped hygiene and lint pass. The parent runner
reports exit 0, but its log lacks a complete Jest summary, so final totals remain unconfirmed.
Inspection also finds three inaccurately placed crash markers: after the durable writer instead of
before fsync, before actual push instead of after effect/pre-response, and before verification instead
of after durable verification/pre-release. A bounded test-only correction is active for those exact
boundaries. The positive path is supporting evidence, not accepted complete crash qualification.

The public/native lane subsequently reports a passing ten-case suite. Parent inspection confirms
the real copied CLI/worker/native journal/proof/private-hook/local-bare-PUSH composition, but does
not accept all claimed crash evidence: the rename/fsync marker occurs after durable write returns,
the effect marker precedes the Git push, and the verification marker precedes durable verification.
The shared negative case also retains destination drift before testing missing native binding, and
the contention case starts the contender after the winner already reaches intent. Those distinctions
must remain explicit rather than overstating the observed boundary.

The retained test-only writer receives bounded correction of actual rename-before-fsync,
effect-before-response and verification-before-release cuts, isolated refusal causality, contention
and owned-process teardown. Parent public/native command reports exit 0, but its retained log has
progress lines without a completed Jest summary, so final counts are not accepted from that artifact.
Architecture, local-CI parity and documentation budgets pass independently. Production repairs stay
frozen, and no live recovery or publication occurs.

### Corrected public/native qualification

The parent inspects corrected instrumentation and independently passes **22 cases in two suites**
through the unchanged focused wrapper. Complete evidence is retained in
`/tmp/opencode/stranded-push-parent-public-native-final.log`. The corrected lane covers actual
rename-before-directory-fsync, native binding, persisted intent, actual local Git effect before
response, witness before postcondition and persisted verification before terminal release. Isolated
native-binding refusal and a two-worker same-predecessor barrier distinguish causal refusal and CAS
contention from simple rejection after another worker already transferred ownership. Recorded native
PID/start/group identities are checked before termination and cleanup. Earlier incomplete/mislabeled
evidence is superseded, not counted twice.

Scoped hygiene/lint and repository size/complexity checks pass. Synthetic acceptance/capture/GitHub
GET providers and local origin mapping remain explicit; the native journal/proof/binding, hook entry,
witness and actual local-bare non-force push are real. The production five-finding re-review remains
closed. A final read-only qualification review precedes complete exact-gate acceptance; no test run
supplies live-use authority, source publication permission or application deployment scope.

## Independent closeout recovery durability — 2026-11-18

The original six documentation checks passed in 2.3 minutes. A 240-second client timeout during
source push left the effect unknown; an unrelated 73.3-minute full gate was then needed solely to
qualify a replacement branch. This was not a failed test or a deployment failure. Prior release and
source evidence stays historical and is not modified or replayed by this milestone.

The [source recovery contract](../features/source-push-recovery.md) now distinguishes read-only
reconnect from authorization for a new effect. A durable request locator correlates the supervised
push to its common-directory journal. An explicitly selected v2 successor carries registered
documentation acceptance and exact independent review through the existing one-use claim,
reservation transfer and pre-push hook. The old branch and unknown outcome are not written by the
successor. Evidence may still be current when permission expires. An expired or revoked binding
does not silently select a full gate, repair ownership, or authorize a retry.

Qualification uses disposable tracker/index, native supervisor, journal and bare-Git fixtures. The
implementation itself requires the normal exact full gate, independent review and a registered source
anchor. This source milestone authorizes no live recovery, application deployment or change to
historical release records, pending operations or other holds.

## Clean-checkout pre-push bootstrap

The original PUB-02 push stopped in pre-push even though its full-gate receipt remained valid. A
source-only rehearsal with the prepared Node binary reproduced the eager Acorn import failure;
the same rehearsal with the prepared dependencies present reused the receipt. The approved
successor push and verified private merge are recorded in PR #1114.

Load Acorn only when diagnostic inventory source actually needs parsing. The regression runs native
Node in a source-only fixture outside checkout dependency ancestry. The unpatched source fails and
the fix passes even with a checkout-local `TMPDIR` in the test runner. No gate, receipt, supervision,
reservation or approval behavior changes.
