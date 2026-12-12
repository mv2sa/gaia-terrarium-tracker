# Delivery diagnostics and exact source handoff

This complements [delivery](../operations/delivery.md) and [snapshot failures](deployment-failure-diagnostics.md).
Diagnostics are not gate acceptance, independent review, deployment approval or permission to repair an installation.

## Review assertion continuity

The supported caller assertion is exactly `DESIGN_REVIEWED=1`. It normalizes to the closed internal
record `{designReviewed:true}` and survives the CLI, worker, candidate observation and Git-hook
boundaries. Other environment values confer no assertion; malformed typed records refuse before
execution. No arbitrary Node, Git, npm, loader or proxy overrides are inherited.

The assertion means the design guide was reviewed, not that design violations may pass. It never
substitutes for independent review or complete gate acceptance. Changing it changes candidate
environment identity: a receipt accepted with the assertion cannot silently be reused without it.

## Source authorization and hook participation

Normal mutations obtain admission evidence, bind the exact operation, then perform a complete final
authorization fence before durable intent. Pin, receipt and retained-review helpers consume explicit
candidate observations rather than silently recapturing the toolset. Mutable remote policy, reviews,
checks and source bindings remain fresh; observations are not shared across commands.

Supersession retains three independent full authorizations: before the guard, under the guard and
before intent. An existing PR or matching pushed ref cannot silently ignore an explicit successor
request. Observed no-ops are not attributed remote effects or evidence of hook participation.

Source push requires enabled, correctly installed repository hooks. A command-scoped private launcher
constrains the actual Git hook to the expected operation, destination, outgoing objects and acceptance
identity. The hook checks Git's actual ref-update stdin once, verifies exact coordinator acceptance,
and persists its completion witness before returning success. A descriptor or checksum is not a
cryptographic reviewer identity or a gate bypass. Cleanup supervision remains separate from acceptance.

Missing, disabled, changed or unsafe hooks refuse; the CLI never silently repairs them. A successful
Git exit without the expected witness cannot establish a verified source operation. Cancellation does
not roll back remote writes, and uncertain effects require observational reconciliation, not replay.

## Sanitized source failure retention

Source-command failures carry a closed, in-process diagnostic projection, never arbitrary caught-error
properties. The first stopping trigger wins: `none`, `abort`, `timeout`, `stdout-limit`,
`stderr-limit`, `spawn-error`, `stdout-error`, `stderr-error`, `input-error`, `input-incomplete`
or `unknown`. `commandClose` is `seen`, `unconfirmed` or `not-started`. An observed integer exit
code from 0 through 255 and an explicitly recognized signal may also be retained. Late exit zero
does not erase a prior stop; command-local close does not prove descendant-group cleanup.

After validating its descriptor, the private hook may exclusively publish a separate `failure.json`
beside its existing witness. This is not the successful authorization witness. The document is at
most 2 KiB, canonical JSON in a private owner-held regular single-link `0600` file, bound to the
exact operation and request. Its stage comes only from local control flow: `outgoing-context`,
`supervision`, `pre-push`, `result`, `acceptance`, `witness` or `close`.
Reading is bounded and nonblocking, rejects unsafe or unstable files, and adds no evidence on refusal.
Diagnostic publication is best-effort; it cannot mask the original failure, including a falsy rejection.

Before existing hook cleanup, the parent collects only a validated, operation-bound hook stage.
A missing document means unattributed failure, not a network diagnosis or proof the hook never ran.
The owned lifecycle records its current boundary explicitly as `effect`, `response`, `postcheck` or
`unknown`; it does not infer that boundary afterward from missing journal phases.

Optional flat terminal-phase metadata contains `diagnosticVersion:1`, `failureBoundary`, the validated
command facts and optional `hookStage`. New fields are refused on nonterminal phases. These fields
contain no raw stderr, exception message, stack, source path, arguments, environment or credentials.
Getter, proxy and serialization hooks supply no diagnostic values. Successful outputs and the bounded
public error schema remain unchanged; terminal journal data is the durable evidence destination.
If the existing owned handle is poisoned or persistence fails, no alternate writer or invented terminal
record is used. Old records remain unchanged; older tools must fail closed on unsupported new metadata.

Failure evidence supplies no acceptance, effect attribution, release or recovery authority. It cannot
reconstruct discarded historical causes, turn an unknown operation into no effect, or permit replay.
Focused local tests use synthetic acceptance with real child/file/journal boundaries, not a real
publication attempt or full-candidate qualification.

## Receipt verification versus execution

Receipt reuse retains the exact candidate, command-policy, comparison-base, machine/boot and 24-hour
bounds. The coordinator owns initial/final observations; pre-push supplies an internal outgoing
validation callback after initial capture, before policy inspection or execution.

Initial receipt verification does not require the OS temporary device to qualify as SSD storage;
it still checks capacity, inodes and exclusive admission. An exact receipt must pass every freshness
and identity fence. A cache miss or forced execution requires strict qualified-SSD readiness before
evidence, full snapshot creation or stages. This preserves normal hook reuse without an environment
bypass, a new receipt field or permission to run heavy tests on tmpfs or unqualified storage.

An interrupted verification grants no acceptance but preserves the previous receipt bytes. The next
caller must perform full fresh verification. On receipt drift, revocation occurs when a new execution
is prepared, after admission and scratch readiness succeed and before snapshot creation or stage
execution. Refusal before that transition preserves the prior receipt bytes, which match only their
own exact candidate identity. Drift during a run, `--force`, and `CANDIDATE_SOURCE_DRIFT` still
revoke immediately. Failure or interruption cannot restore an old receipt after revocation.

Versioned lock role, phase, owner identity and admitted consumer evidence distinguish verification
from execution. Known verification-only owners may be reclaimed only after confirmed termination.
Lifecycle owners, legacy/malformed metadata and unknown or surviving consumers block unsafe recovery.
No caller may delete locks or edit receipts to make verification pass.

## Read-only gate status

```sh
npm run delivery -- gate status --cwd /absolute/checkout
```

Status reads bounded private records without creating storage or control sockets. It reports the last
recorded run/phase, observed owner liveness, terminal evidence and cleanup uncertainty. It never
reclaims locks, deletes scratch, invalidates receipts or fabricates acceptance/termination causes.
Historical receipts are evidence of a past run, not a fresh validity decision. A dead coordinator does
not prove descendants stopped. Missing/malformed evidence remains explicit unknown or refused state.

Optional timing history reads only the retained last-success/last-failure summaries. Bounded command
rankings and paired observations preserve statuses, signals, null durations and candidate identity.
Elapsed run time is separate from summed known command durations, which may overlap. Different or
incomplete identities never produce a performance delta. Invalid/private-storage evidence becomes
unknown without changing current liveness or receipt semantics; no timing collector is introduced.

This command makes interrupted execution queryable; it does not promise notifications after every
supervisor disappears. It does not modify the external agent/session runtime or its safety pauses.

## Diagnostic execution and failure evidence

The fixed `preflight` and task-aware `delivery ready` commands share the existing snapshot runner and
the worktree's non-reclaiming gate exclusion. They do not read, replace, revoke or publish a full-gate
receipt, rewrite the last full-run observation, or take ownership of conventional coverage output.
Admitted consumers must terminate before snapshot traversal or deletion and exclusion release.
Unknown termination preserves ownership and reports uncertainty rather than guessing from silence.

Candidate Git subprocesses use the fixed positional `umask 022; exec "$@"` child trampoline.
Materialized code and Git metadata must not become group-writable when the caller uses mask `0002`;
the caller's mask and existing source/dependency permissions remain unchanged. No argument is
interpolated as shell source, and no existing ancestor or live data root is chmodded.

Readiness derives its profile from the pinned candidate/base. Its full cheap barrier precedes selected
heavy lanes; worker profile metadata and exact outcomes must agree with the parent selection. Unknown
impact cannot become green through omitted metadata. Late cancellation, including during final
recapture, never returns success. Every result retains `authority:false`, `fullRun:false`,
`receiptPublished:false` and `fullGateRequired:true`, with selected and omitted work disclosed.

Failures retain fixed bounded private evidence slots under the worktree Git directory. Summaries
derive command IDs and reproduction arguments from trusted policy, distinguish failed/not-started/
infrastructure-unknown work, and bind to the run and candidate. Native test details contain approved
relative file identities and pseudonymous case IDs only, never raw titles, exceptions, fixtures or
environment values. Bounded case/file projections disclose omitted counts instead of discarding a
large legitimate failure report. Failed export preserves prior evidence and discloses uncertainty.

Named `native` and `browser` cohorts extend this same readiness coordinator, not a second runner or
receipt path. The native selection uses its existing source-declared four-file profile and exact
public-CLI positive. The browser selection uses the existing first-paint/idle six-case boundary
cohort, frontend prerequisites and four canonical visual commands; it does not claim complete smoke
execution. Browser native JSON discovery is matched to source declarations before executed outcomes
are accepted. Existing visual reporters retain the `visual-full` role and their registered inventories.
No product latency/expiry, browser retry, screenshot tolerance or native operational limit changes.

Complete named inventories never rely on the passive flake ledger's 200-row projection or the broad
legacy failure summary's disclosed truncation. Duplicate occurrence IDs must not fabricate comparable
flake identities. Source drift, missing/extra/skipped/unknown cases, omitted positive controls and
malformed reporter evidence remain failures. Reports retain bounded pseudonymous identities,
relative source locations, timing/policy observations and original report hashes, not raw test output
or payloads. Raw browser/Jest reports remain owned temporary inputs and are removed after projection;
cleanup uncertainty never grants acceptance. The public reproduction command requires replacement
of its private-scratch placeholder and remains a diagnostic command.

The named browser cohort's Node prerequisite uses an internal registered mode bound to the exact
sorted preflight-file selection. Native Jest declaration locations and selected-source hashes bind
report-local occurrence identities, including repeated parameterized names at one declaration.
Those identities do not establish independent parameter-table cardinality or make legacy duplicate
flake identities comparable across runs. Native totals, selected files, source stability, locations
and statuses must agree; complete inventories retain every valid duration. Default preflight and
unnamed readiness do not implicitly opt into the registered mode.

This mode admits at most 900 retained cases and a 128-KiB report; the ceiling is a safety bound, not
an expected case count. Consumers enforce the same bound. Honest overflow is nonpassing, explicitly
incomplete and marked `report-budget`, with omissions disclosed. Other failures retain an allowlisted
category rather than raw messages, stacks or payloads. Full private summaries may use 144 KiB only
after validation as registered browser-Node or source-bound selected-Node evidence; other records
retain their 128-KiB limit.
The existing aggregate evidence and ready IPC limits remain unchanged. Timing-bearing maximum-size
report, private Node-failure and complete canonical browser/visual envelopes have separate tests.

### Default inventory and selected-source guardrails

Ordinary preflight and unnamed readiness use a separate source/location-bound selected-Node
inventory, not the named browser cohort's exact-selection authorization. The expected files and
trusted reproduction must match the complete selected report. Passing process exits alone, absent
reports or an internally consistent strict subset do not establish selected success. Repeated names
at the same declaration receive distinct run-local occurrences; cross-run duplicate flake identities
remain incomparable. Valid durations, native totals, statuses and source-stability checks remain
required. Unsupported or oversized inventories refuse specifically instead of silently truncating
into a passing result.

Unnamed readiness retains the fixed preflight baseline and surviving changed Node tests, then adds
unchanged owners and contract canaries from small reviewed source/helper families. Selection uses
the pinned status-aware Git delta: both rename paths inform impact, while only surviving candidate
tests execute. Mandatory baseline deletion refuses; unsupported relevant ownership remains explicitly
unassessed. Selection is bounded and deterministic, not a general dependency engine or public test
selector. Default UI/Python additions and the fixed named cohorts retain their separate fences.

A dedicated scoped Node/Jest source check runs before selected instrumented Node execution. It
requires effective `no-undef` error rules and appropriate globals for every selected test and its
supported repository-owned JavaScript helper closure. Ambient test ignores, unmatched configuration
or inline source directives cannot turn an undefined-name control into success. Unsafe, missing,
escaping or unsupported inputs refuse; this does not claim lint coverage for unsupported test
flavors or enable a repository-wide legacy-test ruleset. Dependencies and execution paths remain
the existing pinned, controlled ones.

Static relative `require.resolve` worker/helper edges enter that closure. A closed set of reviewed
fixture-copy importer, syntax and target combinations also includes their candidate test-helper
counterparts. That policy declares those fixture relationships; it is not proof that arbitrary
runtime values point outside the repository. New targets, unresolved bindings and unsupported
dynamic forms refuse instead of silently omitting helper lint.

The qualification-source mirror has a cheap independent completeness canary against the existing
static checker-dependency closure. Required content and modes must be represented while intentional
extra fixture files and framing remain. Presence on the default branch, a synthetic mirror or this
canary alone never establishes native checker qualification.

Execution coordinators hold shared heavy-run exclusion before capture through confirmed consumer
and coordinator cleanup. Selected Node execution does not reacquire it. Snapshot construction alone
checks capacity, storage and integrity without reserving execution; an explicit opaque in-process
admission is validated when supplied. No ancestry-based ownership, automatic stale reclamation,
resource queue or host daemon is introduced. Doctor remains inspection-only and reports unknown quota
or incomplete resource observations honestly; resource refusal also prevents explicit bootstrap.
Early resource refusal retains the safe observed readiness and a bounded prerequisite category/action
without capture, lease or snapshot side effects. Missing local immutable anchor objects expose a
specific prerequisite rather than raw Git errors. Neither refusal fetches objects, moves refs,
repairs locks, reclaims owners or extends evidence; missing local prerequisites remain the caller's
separate preparation responsibility.

## Declared and executed visual comparisons

The visual registry declares stable case, owning spec and command identities. Source graph inspection
follows bounded local helpers and rejects raw comparison bypasses without counting implementation
tokens. Runtime wrappers preserve the actual hard/soft Playwright matcher arguments and record only
completed comparisons. Native reporter records are validated against the owning test and project.

Each canonical visual command requires its complete declared inventory; canonical browser selections
require zero comparisons. Explicit focused selections are diagnostic and report incomplete inventory.
Default all-tests grep is not a focused selection. Private command reports belong to the executing
checkout, so nested proofs cannot overwrite a parent's report. Missing, duplicate, malformed or failed
comparison evidence and report-retention failure cannot turn a passing command into acceptance.

## Passive installation readiness

```sh
npm run delivery -- deploy readiness --request /absolute/private/request.json
```

The request uses the existing deployment-request schema. Independent passive checks aggregate
protected-file permissions, private-state separation, declared mutable bind roots, available selected
tooling/runtime observations and marker-state blockers. Supported Compose bindings determine the
installation-state host root; delivery-private state is not the app's format-marker directory.

The report distinguishes blockers, unknown/dependency-blocked checks and unassessed capabilities.
The bounded collector statically inspects Compose/Buildx candidates and queries only qualified Docker
core version/context/container-ID/TZ templates. Plugin metadata remains unassessed: `docker info` and
`docker compose version` are excluded because they execute plugins. Current native qualification is
Docker major 29; other versions remain unassessed, not pinned or modified. No caller environment
override selects a different daemon or configuration directory, and invalid contexts never fall back
to a real default installation.
Readiness does not start or enter containers, pull images, probe startup compatibility, create plans
or locks, change permissions, select a timezone or archive history. It must not call the mutating
deployment planner merely to discover blockers. Passive observations never authorize remediation.

Shared/foreign-owned data roots retain the landed mutable-mount contract; lack of ACL or actual
container-root measurement is not verified absence. Startup compatibility and actual retained mount
identity remain unassessed in the passive tier. A bounded static Compose subset is not a replacement
for Docker's rendered configuration authority; unsupported syntax is reported unassessed.

## Private artifact scaffolding

```sh
npm run delivery -- artifact scaffold --workspace /absolute/private/new-workspace
```

Optional `--request` and `--plan` accept existing validated deployment request/binding files.
Scaffolding validates supplied records before writing, creates only the explicit private workspace,
and uses exclusive private files. Existing safe files are preserved; unsafe files, symlinks and
noncanonical ancestry refuse. Existing ancestors are never chmodded. Interrupted partial output is
not approval or permission to overwrite user edits.

Templates are inert placeholders deliberately rejected by operational validators until completed.
The builder cannot mint approval IDs, claim Owner/reviewer attestation, invent a terminal review or
grant recovery authority. Private artifacts may contain explicitly supplied schema paths; public
results expose only fixed artifact summaries, never their private contents or raw paths.

## Change-impact reporting

```sh
npm run delivery -- change impact --base origin/master --commit HEAD
```

The reader pins both refs to exact commits before diff/preimage reads, uses controlled Git plumbing,
and never executes historical repository code. Actual command, execution, resident and care source
inventories identify affected checks/selections. Historical retained-link classification remains a
distinct documentation boundary.

File SHA-256 preimage diagnostics are labeled as file digests, not accepted care-contract literals.
Missing proof remains unavailable. Reporting never refreshes bindings, updates enrollments, prunes
history or waives the full gate. Unknown impact means not assessed, not independent/unchanged behavior.
Any required binding refresh still needs authoritative preimages, narrow independent review and
positive/negative stale-enrollment canaries.

## Earlier feedback and evidence limits

Input/scratch ancestry and explicit prerequisite safety checks run before expensive work where their
inputs are available; late checks remain to detect drift. Refusals contain fixed component/action
categories rather than raw paths, modes, credentials, errors or environment values. Setup reports
preparation separately from hooks/doctor readiness: performed-but-failed checks are blocked, while
unperformed checks are not checked. Preparation never implicitly grants installation compatibility.

Normalized deployment identity output comes from the existing verifier's index, selected platform
manifest and config chain. Consumers must not assume `container.Image` always equals a config digest.

Deterministic tests, real temporary Git hooks/processes and instrumentation establish mechanical
contracts. Test-only care retry barriers preserve production policy and do not establish the historical
timeout cause. The exact integrated `npm run ci:all` receipt remains authoritative; focused diagnostics
do not certify live installation state, physical browser acceptance or unsupported platform behavior.
