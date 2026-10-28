---
project: "Agent Enablement"
description: "Reliable agent worktrees, validation concurrency, continuation, and repository guidance."
status: paused
availability: "not-applicable"
availability_note: "Agent worktree and validation-process engineering history, not an application capability."
current: "AE-00 plan frozen; AE-01 external-worktree and Jest discovery hygiene delivered; later milestones deferred."
next: "Paused until the Owner authorizes AE-02 validation admission; keep heavy validation serialized meanwhile."
updated: "2026-10-27"
---

# Project Agent Enablement — Execution Tracker

## Outcome

Make Gaia Terrarium Tracker reliable for parallel agent sessions without weakening validation or
imposing agent-specific workflow requirements on external contributors. The approved destination
combines supported external worktrees, bounded validation admission, automatic continuation,
truthful developer commands, and concise authoritative guidance.

This delivery implements only **AE-01**. The remaining roadmap is durable but deferred; this
tracker does not authorize AE-02 or later work.

## Current execution brief (2026-10-12)

**Status:** AE-00 decisions are frozen and AE-01 is implemented in the intended destination state,
subject to focused checks, exact integrated full-gate acceptance, independent review, PR merge,
merged-tree verification, and safe cleanup. The project is paused after that delivery. No
application deployment or release is required because AE-01 changes repository tooling, tests,
documentation, and private user-level OMOS workflow only.

**Observable AE-01 outcome:** future agent lanes use a configured private, disk-backed external
worktree root. The parent checkout no longer crawls nested `.slim` package metadata, and a checkout
whose ancestor path contains `.slim/worktrees/` is not self-excluded by Jest. Existing nested lanes
remain with their owners and are not migrated automatically.

**Ownership:** one integration owner controls shared contracts, tracker/index updates, validation,
review, PR delivery, and cleanup. The repository candidate owns only the root-relative Jest defense,
focused regression, and routed documentation. Private host configuration owns the future external
worktree root. OpenCode and OpenChamber remain official and unmodified; no OMOS source fork is made.

## Approved decisions

- Project name: **Agent Enablement**.
- First-release coordination boundary: linked worktrees sharing one Git common directory.
- Required concurrency destination: two active heavy validations with a third queued.
- Repository default capacity: one; private host capacity two only after qualification.
- Strict FIFO; ordinary queue deadline two hours; five-minute waiting heartbeat.
- Attached commands wait for terminal results and wake their originating OpenChamber session.
- First admitted operations: full gate (including pre-push), standalone full Node coverage, and
  toolset preparation/retirement.
- Qualified platform: Linux x86_64. Capacity three, independent clones, unrelated host jobs, and
  arbitrary command scheduling are excluded from the first release.
- Running work is never paused. New admission waits for sixty seconds of acceptable measured
  pressure. Existing gate commands, workers, thresholds, timeouts, and visuals remain unchanged.
- One evidence-preserving retry is allowed only for objectively measured, allowlisted contention;
  it returns to the back of FIFO with a new two-hour deadline. Assertions, coverage shortfalls,
  visual diffs, candidate changes, and policy failures are never retried. Retried runs do not count
  toward capacity qualification.
- Capacity two requires three clean first-attempt paired full-gate trials and at least 15% lower
  paired makespan than matched sequential execution.
- Agent guidance has one authority with thin Copilot/OpenCode projections. Agent-only guidance
  checks are invoked by our flow, not imposed as blocking contributor CI.
- Public pull-request CI remains at the status quo; its decision belongs to public-release work.
  Privacy/license/history audits may proceed in parallel, but public cutover waits for AE stability.
- Incidental personal paths are prohibited; explicitly documented deployment defaults may remain
  until a separate migration parameterizes them.

## Milestone ledger

| Milestone | State | Deliverable and acceptance |
| --- | --- | --- |
| AE-00 Contract and evidence plan | Complete | Interview decisions, evidence path, exclusions, ownership, and estimates frozen in this tracker. |
| AE-01 External worktree and discovery hygiene | Complete in this delivery milestone; PR acceptance required | Private external root for future lanes; root-relative Jest test/module exclusions; real parent/lane discovery regression; corrected validation guidance. |
| AE-02 Admission core | Deferred; not authorized | Private Git-common FIFO state, capacity one, two-hour waits, cancellation, bounded history, CLI/JSON status, and fixed probe. |
| AE-03 Runner and candidate integration | Deferred; not authorized | Full gate/pre-push, Node coverage, and exclusive toolset lifecycle use one admission boundary without self-deadlock or candidate drift. |
| AE-04 Continuation and recovery | Deferred; not authorized | OpenChamber wake, process-tree cancellation, conservative crash reconciliation, and one bounded contention retry. |
| AE-05 Capacity-two qualification | Deferred; not authorized | Slot-specific scratch/ports, pressure guard, optional cgroups, three clean paired trials, and throughput evidence. |
| AE-06 Guidance and command ergonomics | Deferred; not authorized | Agent-invoked guidance check, verified source navigation, truthful aggregate lint, read-only doctor, and clarified path policy. |
| AE-07 Integrated closeout | Deferred; not authorized | Independent security/architecture review, exact gate, continuation trial, capacity-one rollback, public-project handoff, and cleanup. |

## AE-01 implementation contract

### Supported layout

- Future agent worktrees live under a private configured disk-backed root outside the repository.
- The root is canonical, caller-owned, mode `0700`, and has task-appropriate free space.
- Host paths and capacity settings remain private configuration, never committed examples.
- `/tmp/opencode` is usable only when verified disk-backed with sufficient capacity; a tmpfs is not
  authoritative validation storage.
- Existing `.slim` worktrees and stale local manifests remain user/session-owned.

### Jest discovery defense

- `testPathIgnorePatterns` excludes only `<rootDir>/.slim/`.
- `modulePathIgnorePatterns` excludes only `<rootDir>/.slim/` from module/package discovery.
- Parent discovery cannot index nested lane tests or duplicate package metadata.
- A checkout whose path contains `.slim/worktrees/` can still discover and run its own tests.
- The frozen package identity is read from `package.json` and remains unchanged.

### Focused evidence

```sh
npx jest --coverage=false --runInBand \
  tests/jest-worktree-discovery.test.js \
  tests/node-tests-wrapper.test.js \
  tests/check-project-docs.test.js \
  tests/check-docs-size.test.js
npm run check:docs-size
npm run check:project-docs
git diff --check
```

Focused evidence is diagnostic only. The exact integrated candidate still requires
`npm run ci:all`, independent review, delivery PR acceptance, and merged-tree verification.

## Deferred architecture

The deferred scheduler is an on-demand, file-backed coordinator under the canonical Git common
directory. It retains existing per-worktree receipts and locks beneath admission. Requests progress
through queued, pressure-waiting, candidate-checking, running, and explicit terminal states. Status
is human-readable plus stable JSON, redacts absolute paths by default, and retains bounded metadata
for seven days. The requester owns its worker process group; requester loss cancels the operation
and cannot publish success. A private capability lets full-gate child Node coverage consume the
parent lease without a generic environment bypass.

Candidate identity is captured lightly at submission and authoritatively at admission. A changed
candidate is rejected and deliberately resubmitted; duplicates queue normally and may reuse the
existing exact receipt when admitted. Toolset lifecycle consumes all capacity. External pressure
can delay admission but cannot stop backups or production services.

## Parallel work and public dependency

AE milestone PRs keep one integration owner for shared contracts, package scripts, tracker/index,
and final validation. Disjoint lanes may own tests, status rendering, pressure probes, or docs only
after interfaces freeze. Public privacy, history, asset, and licensing audits may run independently;
public contributor workflows and visibility cutover remain blocked until AE commands and guidance
stabilize.

## Exclusions and holds

- AE-02 through AE-07 are deferred and require new Owner authorization.
- Do not coordinate independent clones, unrelated repositories, backups, or arbitrary commands.
- Do not migrate current nested worktrees automatically.
- Do not modify OpenCode or OpenChamber, fork OMOS, change models, or pin host updates.
- Do not change application runtime, data, schema, UI, visual baselines, test thresholds, workers,
  or timeouts.
- Do not create an application release or deployment for AE-01.
- Public repository conversion, hosted PR CI, community policy, and capacity three are separate.

## Estimate retained for deferred work

The complete AE roadmap is estimated at 48–74 active agent hours plus 8–18 machine hours, with
7–12 days expected elapsed delivery under one integration owner. AE-01 is the only authorized
slice in this delivery; the estimate does not authorize the deferred milestones.
