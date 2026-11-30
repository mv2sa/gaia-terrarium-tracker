---
project: "Turnkey Delivery"
description: "Reliable, efficient repository-owned validation, source delivery and image-only rollout tooling."
status: complete
availability: "current"
availability_note: "Repository-owned setup, receipt-aware source delivery, release identity planning and image-only deployment commands are implemented."
current: "The fresh Ubuntu 26.04 delivery runbook covers system tools, private setup, safe hooks and daemon-free Compose."
next: "Use the runbook for new delivery hosts. Track Owner Timelapse checks and release holds in their existing records."
updated: "2026-11-29"
---

# Turnkey Delivery

## Objective and authority

The Owner approved implementing the audited pipeline improvements and the isolated Git lifecycle:
worktree/branch, commits, push, reviewed and fully gated PR/merge, and clean merged-lane removal.
The observable outcome is one repository-owned path from prerequisite diagnosis through exact local
acceptance, source handoff and an explicitly approved immutable image-only rollout. Operators and
agents must not reconstruct private, host-pinned deployment tooling for each release.

Implementation authority does not authorize a live deployment, signing, external distribution,
participant installation, migration, care-data rewrite, hardware/sensor/provider changes, global
configuration, model routing, hosted-CI policy changes, repository visibility, billing or protection
changes. Those boundaries remain explicit. No previously paused Agent Enablement milestone is
silently resumed. Local acceptance remains authoritative; hosted receipt consistency is not hosted
test execution or protected enforcement.

## Evidence and fixed acceptance

- A prepared validation environment must be stable before readiness is advertised. In the preceding
  delivery, first-run Python startup generated a fingerprinted venv bytecode file after all stages,
  rejecting acceptance. Preserve strict fingerprinting; correct preparation instead of hiding drift.
- Exact-tree acceptance and receipt reuse must survive the unchanged commit/push/PR handoff without
  unnecessary full reruns. Report which bound input changed when acceptance cannot be reused.
- Diagnose prerequisites, hooks, supported platform, private scratch and toolset readiness with
  actionable, secret-free output. Provisioning remains explicit and pinned, not a silent gate side effect.
- Process launch or a delegated session's completion is not gate success. Commands return terminal
  status and only advance on a verified coordinator receipt for the actual candidate.
- Source handoff verifies current refs, review/check status, actual remote capabilities and merged
  identity. Required checks are not bypassed. Current private GitHub plan reports branch-protection
  unavailable; no unsupported guarantee is claimed and no visibility/billing change is implied.
- Pin repository, head and base identities and independent review evidence; use expected-head merge
  matching. A moved base or a resulting tree outside exact acceptance blocks release handoff until
  reviewed/gated. Unknown remote check capabilities are not successful protected enforcement.
- Compose preview binds candidate bytes to both interpolation and service environment inputs and
  equals the actual post-replacement render. Preserve canonical relative paths and exact profiles.
- Runtime identity distinguishes image index, selected platform manifest and config digest; support
  both classic and containerd image-store representations, failing closed on unknown/wrong identity.
- Image-only apply preserves every unrelated environment byte, exact mounts/ports/user/network
  envelope and MTU <=1280, uses immutable approved identity and no build, and never rewrites care data.
- Require positive source/target compatibility evidence before activation; refuse unknown,
  incompatible or migration-required state, pending transactions and unsafe marker/baseline/database
  state. Same image data-format labels alone are insufficient. Any recovery that starts an old
  image must prove backward compatibility after candidate execution; no implicit rollback permission.
- Bind approval to target, baseline, tool/policy and render. One-use apply is distinct from repeatable
  read-only verification. Preserve interrupted/failed journals and provide explicit state-aware
  recovery; never silently repeat apply or label config restoration a runtime rollback.

## Reuse and ownership

The integration owner owns shared composition, package scripts, docs, final acceptance and delivery.
Parallel lanes may own disjoint setup, source-handoff and deployment modules/tests after a short
independent security design review establishes their contracts. Reuse the existing local coordinator,
release verifiers, Compose policy and durable atomic-write primitives. Migration-specific Evergreen
journal requirements and format-1 rollback rules are not bypassed to manufacture an image-only mode.
If lower lifecycle primitives are factored, preserve the migration flow and its regressions.

## Milestone ledger

| Milestone | State | Evidence / next action |
| --- | --- | --- |
| TD-01 Baseline and contracts | Complete | Seven focused baseline suites/223 tests passed; private toolset prepared and independently resolved; security design constraints reconciled. |
| TD-02 Integrated implementation | Complete | One CLI composes setup/doctor, source handoff, immutable release identity and deployment/recovery; final core schemas mapped and smoke-tested. |
| TD-03 End-to-end verification | Complete, exact-gate condition below | Parent verified 625 focused tests, stable prepared-runtime startup and four actual engine cases; final independent integration review approved. |
| TD-04 Delivery and handoff | Final gated candidate | Operator runbook and index synchronized; exact-tree receipt and merged identity are retained in PR/execution evidence, not inferred from this tracker. |
| Fresh-host provisioning (#1151) | Implemented | [Ubuntu runbook](../operations/delivery-fresh-host.md) and cold-start doctor regressions. The PR records the disposable-host qualification and exact full-gate result. |

## Verification strategy

Use focused existing Node/Jest suites per lane, with injectable filesystem/process/clock/remote
boundaries and no real credentials or care data. Prove first/second preparation capture stability,
missing-hook diagnosis, stale receipt/source/base refusal, wrong release/platform rejection,
complete writes, fsync/crash/concurrency behavior, spent approval handling and secret-free failures.
Exercise real Compose rendering and a disposable real-engine lifecycle only within an explicitly
isolated test envelope; ordinary CI performs no registry publication or live installation operation.
Run the exact full local gate once on the final integrated candidate, with the existing thresholds,
visual checks and supported toolset policy intact. Independently review safety-critical boundaries
and verify the final merged identity. No reduction of required coverage or weakened gate evidence
is authorized merely to improve throughput.

## Execution checkpoint

The initial baseline attempt using external Jest lacked checkout-local dependencies; after explicit
`npm ci` with unchanged manifests, all seven focused suites/223 tests passed. The worktree-private
toolset prepared successfully and independent resolution passed. This establishes the starting
evidence, not acceptance of any new implementation.

All configured specialist lanes subsequently ended on provider quota or all-cooling refusals; no
model selection, cooldown, user configuration or safety budget was bypassed. The source lane left
three untracked `scripts/delivery/source-*.js` files: syntax checks pass, but no lane tests, integrated
CLI or acceptance exist. Setup and deployment lanes produced no implementation artifacts. Preserve
this partial work for reconciliation and continuation; do not commit it as a working delivery tool.
No live installation operation occurred. The primary checkout's unrelated splash-test edit remains
untouched. Resume implementation before any final gate, PR or merge of this feature.

The Owner subsequently selected OpenAI Sol explicitly. The three retained specialist lanes resumed
using that per-task model override, preserving file ownership and partial source work. No permanent
provider order, cooldown or model configuration was changed. Completion remains subject to actual
artifacts, focused acceptance, integration and independent review—not the override or session status.

### Reconciled implementation evidence

The parent independently verified setup readiness, local-review source handoff and read-only release
planning with focused tests and inspected artifacts. Independent security review approved source and
release boundaries after correcting remote-base receipt binding and retention of partial remote
policy requirements. The explicitly selected local-review mode binds the retained actual independent
terminal report and its hash to the exact repository/source/base/receipt and reviewer sessions;
it never grants authenticated GitHub approval or erases actual remote requirements.

Fresh private toolset preparation succeeded with compile-only Python readiness; actual normal,
`-O` and `-OO` isolated interpreter startup preserved the full toolchain/dependency fingerprint.
The CLI doctor reported qualified inputs ready. A later real source-inspection smoke exposed a
host-specific GitHub CLI path assumption; trusted executable discovery is an integration correction,
not permission to install or alter host tools.

Deployment failure-injection checks cover completed-write interruption at environment activation and
rollback, fresh observation-bound recovery authorization, spent original apply authority, unknown
journal refusal and retained independent review evidence. Recovery observation distinguishes exact
runtime identity from service health, so a known unhealthy candidate can be recovered under fresh
authorization while ordinary verification and post-start checks still require health/API identity.
Independent security review approved that correction after a parent-added regression failed first
and then passed; the final focused deployment/migration command passed 92 tests.

The parent executed all **four** opt-in real-engine cases successfully on the corrected deployment
core (80.1 seconds on the final run). They used containerd, two already cached application images,
synthetic bind roots, loopback ports, isolated labeled containers/networks and local OCI metadata
transport. No registry pulls/publication or real installation changes were authorized. Post-run
label queries confirmed no rehearsal containers or networks remained. This is disposable-engine
evidence, not physical device acceptance or proof against a hostile privileged host account.
Final CLI/core integration passed the parent-owned focused command: **625 tests across 18 suites**.
The four engine cases are opt-in and skipped by that ordinary command; they were separately run
and passed as recorded above. The real source-inspection and release-plan smoke checks succeeded,
and final independent integration review approved without material findings. Size, complexity,
dead-code, architecture, lint and test-hygiene checks passed without weakening existing policy.

This final candidate records implementation completion, not a preissued full-gate receipt. It may
be committed/merged only after the unchanged staged tree passes the authoritative exact full gate;
the actual receipt/run/tree and merged-SHA comparison belong to retained gate and PR evidence.
No source changes, status claim or delegated completion replaces that acceptance condition.

### Exact-gate integration corrections

The first exact candidate stopped on a redundant legacy-name literal in the disposable rehearsal
helper; removing the redundant inequality preserved the exact generated container-name and label
guards. The corrected candidate reached **17,558 passing Node tests**, but failed **13 tests in
five suites** and produced no acceptance receipt. This is failed validation, not partial acceptance.

The doctor unit fixture inherited checkout-local `TMPDIR`, so actual npm/writable ancestry correctly
failed the production scratch policy. Its isolated filesystem fixture now models safe external
ancestry and explicitly tests unsafe dependency/writable ancestors; all six controlled-TMPDIR
fixture cases pass without changing the production guard.

The new subprocess adapters require exact source-ownership catalog entries and scanner coverage.
The care audit additionally byte-binds `package.json` and `lib/source-ownership.js`; legitimate
delivery changes to those inputs invalidate its five reviewed care bindings even without changes
to care logic. The binding delta requires independent review before any exact hash refresh; no
scanner, canary, source-closure rule or reviewed biological evidence may be bypassed to pass a gate.

Independent security review approved the exact catalog delta and narrow binding refresh. The parent
recomputed through the unchanged binding authority, restored the two HEAD preimages through its
test-only byte reader, and verified all old tuples were restored while every non-care digest
remained unchanged. Only the following `careContractDigest` literals and their five static canary
expectations were refreshed; source membership, versions, flags, reviewed evidence and rejection
assertions are unchanged.

| Selection | Prior reviewed binding | Refreshed reviewed binding |
| --- | --- | --- |
| v7 | `6e012b591d1134a475e947adb825dcfed5fa8fcc7da1073b8f0ad38c0e51021e` | `7a1bb7883c2ff5cb08b981949d1876c84d5e114e4e18ac3a22707a28c579fc39` |
| v8 | `5f6227b23395796a523138ddefaecf747c0ec2e4a53a365a09d81a319418db77` | `7e33df9b488aa10f6f0ae50674d445c9f8d63a7888f71d0d03ace82814373075` |
| v9 | `bf797c0e17fff2cb58fd932dbaf765d0f44d9f885252f4bda0aa6f684473cfd4` | `07071765366b7f37203d2d0bdb0d5ff0d3d05f32a8566e5ff5c28c4288a7715b` |
| v10 | `07616f3d0d3af57f5caff148bf4221fa48aef3f131be45cbb2ae3ead32415af6` | `96ab6ae5ae0a8b797218b055e3a0f45cb95b9dc64527be0dc673b729a0b9656d` |
| v11_weight_preference | `f1b73a7151ab5893aa36c1b80c47847c3a0b4376b8411bbe23c618398df34cf2` | `e92fb909c6cc371b1b2dca8d1cfe46bdc9230e6cc3eeb98979b30539be1e0395` |

The reviewed cause bytes are `package.json` SHA-256
`f8e0341e1259ccf3ccb3656426e65767bb3c197efbf2ad4d47f61f587af5f7c8` and
`lib/source-ownership.js` SHA-256
`d16749343db042ca1f61c21c6d6d94e20662f9bd0c9f00eed1a7036facf9a5f5`.
Parent-owned controlled-TMPDIR acceptance then passed **132 tests in seven suites**, including
positive selections, negative source-drift canaries, care executable closure and exact process
inventory. Exact full-gate acceptance is still required for the final integrated candidate.
The unchanged enrollment verifier also accepted all five refreshed tuples and rejected each prior
care digest with `SOURCE_CONTRACT_MISMATCH`; the refresh does not grandfather stale enrollments.

The next exact gate cleared the earlier failures and reached **17,588 passing Node tests**, but
one native-publisher evidence case failed with exit code zero and absent completion evidence.
Standalone reproduction passed all eight evidence tests. Investigation established a genuine
terminal-ordering defect: the parent assessed completion on `exit`, before buffered IPC/stderr
necessarily drained. The original gate did not record IPC timing, so its exact event order is
not retrospectively asserted.

The evidence helper now finalizes on `close`; required ready/committed flags, its bounded deadline,
cleanup and reopened-database identity proof remain unchanged. Deterministic tests against the
actual module reproduced two failures before that correction and pass afterward, including
buffered commit, missing flags, late diagnostics, signal/error/deadline rejection and missing
database proof. The parent independently passed **27 tests in three suites**, including real native
qualification and evidence integration. No sensor/care behavior, child publisher, reviewed evidence
or source-binding constants changed in this correction. A new exact full-gate run remains required.

The resulting 42-command full gate passed on tree
`3a654c202f420969d260999ca5db224c18629c2b`, run
`769627ef-f585-43dc-bb98-39619433103d`; the public validation CLI reused that exact receipt.
The approved commit retained the same tree and prescribed author/committer identity. However,
the subsequent real source push was refused before mutation: source acceptance compared short
command IDs against the coordinator's full serialized executable-policy tokens. Thus successful
validation alone did not yet establish the complete source handoff.

The command manifest now owns the existing serializer, shared by snapshot execution and source
acceptance. Its output was checked byte-for-byte against all 42 previously executed tokens; no
receipt is edited, reinterpreted or weakened. Public source-operation tests now consume the actual
snapshot-inspection token schema through the real receipt verifier, accepting exact receipts and
rejecting short IDs, missing/reordered commands, changed argv/flags/status, source drift and base
drift before outgoing effects. The CLI worker likewise waits for drained `close` rather than
`exit`, preserving result/status consistency and duplicate/missing-result refusal. These
regressions failed in five cases before the corrections; the affected source/CLI/coordinator/
pre-push command then passed **379 tests in ten suites**. The mini-stage fixture emits the shared
serializer's actual source rather than maintaining a separate serializer implementation.

Both delegated correction attempts stopped at usage limits without edits. The integration owner
completed these bounded context-held corrections directly, without changing model configuration
or launching another retry chain. Final review, exact updated-tree acceptance, the real source
handoff and merged-tree verification remain required.

The updated-tree gate exposed an instrumentation-only fixture defect: serializing a runtime
function with `toString()` also serialized coverage counters whose closures do not exist in the
fresh child. Fourteen mini-stage assertions failed; the prior non-instrumented focused run had
not exercised that condition. A targeted coverage-enabled reproduction confirmed the failure.
The fixture now copies pristine repository manifest source and overrides only its exported tiny
command set, preserving the canonical serializer without transformed-function serialization.
Tests that extend that command set explicitly extend the exported fixture array. No production
code or acceptance threshold changed in this correction. The parent passed **173 tests in three
coverage-enabled suites**, with **100% statements, branches, functions and lines** for the shared
manifest module. This focused result still does not replace updated-tree full-gate acceptance.

The following gate cleared those fixture assertions and reached **17,610 passing Node tests**,
then failed one timelapse wiring test against actual host storage. A focused reproduction confirmed
44.5 GiB available against the production reserve of 45.6 GiB: the staging refusal was correct,
but the integration fixture had accidentally depended on ambient capacity. That fixture now
injects deterministic ample capacity while retaining real filesystem operations and adds an
explicit insufficient-capacity rejection case. Production disk accounting and its 10% reserve
are unchanged. The parent passed **123 tests in four staging/integration suites**, including
isolation and low-space guards. This is another failed gate, not acceptance of the updated tree.

## Snapshot revalidation diagnostic refinement (2026-11-15)

The Owner authorizes a narrow diagnostic-only refinement after the separately qualified combined
application release reaches source delivery and immutable image publication, but its guarded
deployment planning refuses twice at SQLite final revalidation. Runs
`21ef4d42-b2fc-4c3a-aae1-61b8dc51ad26` and `1a548418-4307-430b-a0ae-81c13e23e653` remain
failed planning evidence. No plan, approval, activation journal or application restart follows from
either run. The exact failed predicate and source/target probe leg are not available in the existing
sanitized diagnostic; neither corruption, WAL activity nor incompatibility is inferred.

The approved observable outcome is a bounded public failure diagnostic that identifies the
source/target probe leg and a fixed, privacy-safe revalidation reason while the same invalid state
still refuses. The [snapshot diagnostic contract](../features/deployment-failure-diagnostics.md)
defines the closed detail group and its privacy and compatibility boundaries. Keep every input,
sidecar, parent, elapsed-time, ownership and compatibility check,
their ordering and limits, and the original primary error/refusal behavior. Exclude paths, metadata
values, database contents, arbitrary errors/stacks and environment values from diagnostics. Earlier
diagnostic records and unrelated domains retain their existing fail-closed boundaries.

Use the existing verifier and fault-injection seams, not a parallel acceptance path. Focused causal,
transport, public-projection and privacy regressions precede independent review and the normal
complete exact gate for the final integrated diagnostic candidate. Changed checker provenance must
be qualified through actual source delivery before later documentation acceptance reuses it.

| Refinement milestone | State | Evidence / next action |
| --- | --- | --- |
| TD-DIAG-01 contract and baseline | Complete | Producer/consumer and fault seams mapped; parent independently passes 139 baseline tests in four suites, zero skips, before runtime edits. |
| TD-DIAG-02 bounded implementation and review | Complete | Parent passes 185 owning tests plus 103 public-CLI cases; independent source/privacy review approves the corrected fixed-detail boundary. |
| TD-DIAG-03 qualification and delivery | In progress | Complete exact acceptance, retained independent review and normal source delivery before a new causal live planning observation. |

The published application target remains **3.16.25**, revision
`7699060a1a250b9b70656f820386719122e75996`; this host delivery-verifier refinement does not imply
another application release or deployment. Database/WAL edits, writer pauses, app restarts,
verification bypasses and host/client/configuration changes are outside this approval. A later
application cutover still requires fresh Owner approval after a valid independently reviewed plan.

### Focused diagnostic verification and privacy correction

The new detail tests first fail on unchanged runtime code for the intended missing projection,
legacy normalization, reason/role tags, proxy rejection and primary-detail protection. Parent
verification then passes the five owning suites and the scoped test-source linter; ambient ESLint
ignores these test files and is not represented as test lint coverage.

Independent review identifies one material non-execution gap: converting a genuine typed view's
backing ArrayBuffer with `Buffer.from` can read that object's own `byteLength` getter. Parent
reproduces it through the public probe with synthetic data, then adds Uint8Array and unpooled Buffer
regressions. Both fail for the intended zero-versus-one getter count before the bounded correction.
The decoder now copies into a fresh bounded buffer through the captured intrinsic typed-array
operation; it never consults that backing object's JavaScript property. Primary error/stdout identity,
fixed diagnostic detail and the existing cap remain checked.

Parent final focused verification passes **288 tests across seven suites, zero skips**: 185 owning
snapshot/probe/diagnostic/deployment cases plus 103 existing public-CLI cases. Both new accessor
controls pass, all selected tests and their supported helper closure pass explicit source lint, and
the affected static, hygiene, complexity and size checks pass. Independent bounded re-review
resolves the privacy finding and reuses the unchanged guard/transport review. This is source and
focused evidence only; final complete exact acceptance, source delivery and any live causal
observation remain unclaimed at this checkpoint.

### First diagnostic full gate and integration repairs

Exact run `67632f82-5c41-4568-8dcf-3b2da7bda613` on candidate
`17350c8dbed88cd6449c3dad490b9e0fe1cb28ae`, tree `0ca26d0e7f885f619bf7c6cc302498733c0469da`,
remains **failed**: 22,365 Node cases pass, 91 fail and 36 existing skips remain across 14 failing
suites; nine suites remain skipped and all eight browser/visual commands are unstarted. Actual bounded
failure artifacts are copied and hash-verified before any later full run. This grants no receipt.

The common static-checker failure is two stale exact generated-import catalogs: the fixed child and
helper now require `node:util`, but the checker still declares the earlier inventories. A focused RED
reproduces that precise inventory refusal. The correction adds only this required builtin to the two
catalogs; exact equality, helper inventory, dynamic-loader restrictions and all limits remain. Two
additional negative controls reject an unexpected generated builtin and an extra helper import.
No missing qualification-mirror copy or permission to admit arbitrary builtins is inferred.

A separate synthetic common-cut adapter had treated the new trailing probe-leg argument as encoded
configuration. It now guards the inline entry position and forwards the complete actual argument
tail unchanged. All 11 owning cases pass without changing assertions, timeouts or production behavior.
Independent review approves both bounded integration corrections.

The repaired checker family has focused positive evidence for 128 unique cases. Its ordinary focused
source/index precondition is satisfied rather than bypassed. Native composition additionally requires
real selected-project Jest dependencies, not the borrowed origin symlink; the supported controlled
snapshot provides that layout without changing the resolver or the origin's qualified dependency link.
All 35 registered native-cohort cases, its critical positive and all 29 selected commands pass with
complete inventory and stable source. The whole readiness command still returns
`DIAGNOSTIC_IMPACT_UNASSESSED`, `ready:false` and no receipt or authority; selected success is not
represented as whole-candidate readiness or complete acceptance.

The unchanged dense Reports envelope also records a 503.815 ms yield span against its existing
250 ms bound. Its cause is **unproven**. An isolated control passes all three owning cases with the
same Babel provider, expanded 791-source coverage inventory, seed 42 and four-worker cap; actual
worker concurrency is not measured. That control does not explain full-suite contention or waive
the failed observation. Reports source, workload and the timing assertion remain unchanged.
The materially corrected final candidate still requires its complete exact gate, including every
browser/visual command, before normal source delivery.

### TD-DIAG-03 verified source and held rollout (2026-11-15)

The repaired diagnostic candidate `5e5300b79dd131aaa2c52d2ff82b92a1f95eb0cd`, tree
`8a92e17f4fd2ecaf2778999e9e0142e079dfeae4`, passes all **43 commands** in exact run
`dcb94210-f49b-442f-b780-78f5027628c2`, fingerprint
`6505d90e1bc409d590d53a6e1bc4be9f475e774b84a3680d21fff1abdbbe15a5`.
That includes all browser/visual commands and the unchanged Reports timing assertion; 22,456 Node
cases pass, with 36 existing test skips and nine skipped suites disclosed. The earlier failed gate
and unexplained Reports spike remain historical failures, not relabeled or waived observations.

Actual receipt-bound independent review approves without findings. Native source delivery merges
PR #1094 as `4702f3ea6090e2e2b9e9b00a802b4d8bdd617e48`, with the accepted tree and sole parent
`042b294ed2ad27a0a29df63a5b3776b087740d31`. The new complete native root anchor is exported and
independently verified before advancing the originating comparison ref. This qualifies the changed
checker/diagnostic source; it does not replace the published application's revision or deploy it.

One newly qualified read-only plan succeeds for source **3.16.24** and the already published
**3.16.25**, application revision `7699060a1a250b9b70656f820386719122e75996`, format 2. Both positive
v2 compatibility proofs bind their respective image configurations and match semantics. The exact
retained plan receives independent review and fresh Owner app-only authorization.

The first native apply nevertheless refuses **before authority consumption or mutation**. Run
`2696826f-89c6-47b4-b352-8d4fe86fd01d` reports target-leg final verification,
`metadata-mtime-mismatch`, role `authority-wal`. This identifies the failed existing predicate,
not the writer or a corruption/incompatibility cause. Parent verifies unused approval, no journal
or environment preimage, unchanged environment bytes and the original healthy **3.16.24** runtime.
The separately permitted additional attempt is conditional on the existing approval remaining valid;
it expires before admission, so no second native apply runs. Expired state is preserved without
extension, deletion or a substituted authorization.

| Delivery milestone | Current evidence |
| --- | --- |
| Diagnostic qualification and source delivery | Complete: exact full gate, actual independent review, attributable merge and registered checker provenance. |
| Qualified causal planning | Positive source/target evidence for one observation; earlier refusal causes remain unproven. |
| 3.16.25 application rollout | Blocked: first apply refused before mutation; conditional additional attempt was not admitted after expiry. |
| Operational handoff | Existing images, reviews, failures and state retained; fresh Owner-approved planning/authorization remains required. |

No writer pause, database/WAL repair, guard relaxation, new image/version, automatic Timelapse render
or source-media deletion is performed. Backup/key/adoption, C08-b, scheduling, retention and other
operational holds remain unchanged. Source-only tracker delivery is not deployment or keeper acceptance.

### TD-04 complete: fresh guarded 3.16.25 rollout (2026-11-15)

The Owner authorizes one separate fresh plan/review cycle while preserving the expired earlier state.
New plan `b0043a7d163745ca9320ef4964ab490c1aebf78267fa93a635ee9341b8bcc4dc` retains the unchanged
qualified implementation and every original daemon/tooling, profile, mount/ACL, environment/render,
image, semantic-compatibility and health boundary; only its private state directory differs.
Actual new independent review approves the exact retained plan without rebinding the earlier report.

Fresh just-in-time app-only consent explicitly bounds normal attempts before issuing a new approval.
Native approval, the **first apply**, and a **separate verify** all exit 0. No second attempt runs.
Parent inspects the consumed approval, verified journal, exact plan/implementation/image identities,
private environment preimage and current runtime rather than relying on a process summary.

The application is healthy on **3.16.25**, revision
`7699060a1a250b9b70656f820386719122e75996`, data format **2**. Runtime user remains `10001:10001`;
all nine bind mappings, host port 3003 and MTU 1280 remain unchanged. Native verification enforces
actual mounted-root and envelope checks. The environment replacement changes only the immutable
image reference; every other byte is preserved. The actual **3.16.24** source image/config and private
preimage remain rollback evidence, not a new-image namespace alias or automatic rollback permission.

| Final delivery boundary | State |
| --- | --- |
| TD-04 repository-owned source/release/application handoff | Complete: reviewed/gated source, verified immutable artifact, explicit fresh authorization, native apply and separate verification. |
| Snapshot diagnostic refinement | Complete: qualified/source-delivered and exercised at the real target-WAL refusal boundary without changing the guard. |
| Earlier refused/expired cycle | Preserved byte-for-byte; it remains failed/unadmitted, not rewritten as successful or refunded authority. |
| Physical feature acceptance | Separate Owner work in Timelapse Storage; healthy deployment does not close #1087. |

The earlier WAL-mtime refusal and Reports timing spike remain historical observations, not invented
writer/corruption diagnoses. No guard, workload, timing requirement, writer schedule, live key/data,
destination/adoption, C08-b or retention hold is changed to obtain success. The primary peer checkout
is explicitly preserved. This delivery project is complete; feature acceptance and unrelated held
operations retain their own authority boundaries.
