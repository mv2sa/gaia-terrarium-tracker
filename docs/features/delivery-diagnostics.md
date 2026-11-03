# Delivery diagnostics and exact source handoff

This contract complements [repository-owned delivery](../operations/delivery.md). Diagnostics are
not gate acceptance, independent review, deployment approval or permission to repair an installation.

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

## Receipt verification versus execution

Receipt reuse retains the exact candidate, command-policy, comparison-base, machine/boot and 24-hour
bounds. The coordinator owns initial/final observations; pre-push supplies an internal outgoing
validation callback after initial capture, before policy inspection or execution.

An interrupted verification grants no acceptance but preserves the previous receipt bytes. The next
caller must perform full fresh verification. Detected drift revokes acceptance. Forced replacement or
a reuse miss durably enters revocation before deleting acceptance or preparing a new execution;
failure/interruption cannot restore an old receipt after that transition.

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
