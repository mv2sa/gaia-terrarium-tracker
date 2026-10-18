# Blue Whale — bounded-session execution plan

## Steps

- [x] Reconcile completed work, the approved dependency graph and reusable verification seams.
- [x] Review this execution breakdown and select one bounded card for implementation.
- [ ] Deliver the selected card or its explicitly scoped, reviewed integration checkpoint.
- [ ] Qualify and deliver each independently useful integrated candidate through the exact repository gates.
- [ ] Continue remaining cards only when selected and their existing prerequisites/authorizations are satisfied.
- [ ] Complete the original Cxx acceptance outcomes and final project recovery drills; record project closeout only when every required parent is delivered.

## Purpose and planning boundary

Replace long, open-ended implementation sessions with one-outcome task cards. This is an execution
proposal, not authorization to implement the entire project, activate backups, inspect live data,
deploy, migrate, change retention, adopt an engine/format or provision trust. Adopting or committing
this plan does not change the canonical roadmap or any dependency edge in the canonical
[Project Blue Whale tracker](project-blue-whale.md). The completed 7/7 manual Strategy B plan stays
complete and unchanged. Existing project todos retain their order and status.

Baseline: merged PR #954, commit `5735d1f2c94ea9d77b0b839da09e36ee516928e1`.
Manual capture, native verified points, preview/confirmed restore, strict completion/bootstrap,
historical Gaia, fresh authentication, HTTP/restart and cancellation/resume are already delivered.
Do not rebuild them or repeat C01. Full F/I and production acceptance are not inferred from that proof.

## What makes a session bounded

1. **One selected card, one observable result.** No session receives "finish Blue Whale" or all
   remaining packages as its implementation objective. A finished card does not dispatch the next one.
2. **Planning target: 60–120 minutes of active investigation, implementation and focused verification.**
   This is a sizing target, not a delivery promise or permission to abandon unsafe work at a timer.
   If kickoff reveals a materially larger problem, return the precise finding and a smaller safe cut
   before expanding implementation. Do not open an unbounded architecture/research lane.
3. **Agree the terminal result at kickoff:** either a verified, independently useful candidate, or
   a reviewed integration checkpoint on the same owned branch with exact unfinished acceptance recorded.
   A checkpoint is not a shipped feature or a completed parent package.
4. **Separate expensive delivery from construction when useful.** A dedicated validation/delivery
   session can consume the frozen candidate, run the full gate, publish/merge and verify the merged SHA.
   The previous complete gate took about 34 minutes; budget for it rather than hiding that time inside
   a coding estimate. Gate failures remain failures and require correction, not waivers.
5. **No silent scope expansion.** Adjacent findings become must-fix within the card or separately
   recorded follow-ups. No new source framework, permanent enrollment, universal writer witnesses,
   delta ledger, lifecycle-cost ledger, engine matrix or fourth recovery harness.

## Slice and PR rules

- A slice must produce a usable result or reduce a concrete safety/data-integrity risk. Avoid
  generic "database layer / API layer / UI layer" sessions with no observable completion.
- Keep one integration owner and one owner for shared contracts/composition roots. Parallel writers
  need disjoint owned paths; the operator CLI, restore jobs and startup wiring are not shared-write lanes.
- Independently useful/safe outcomes may have separate PRs. Coupled foundation cards normally stay
  as internal commits/checkpoints in one integrated vertical-slice PR. **35 cards does not mean 35 PRs.**
- Focused tests during construction; the exact full local gate for the frozen integrated candidate,
  all three blocking visuals, applicable review and actual merged-SHA evidence remain required before
  calling delivery complete. Preserve valid evidence when bytes and context still match.
- Security, cancellation, secret exclusion, bounded resources and safe failure apply in every slice.
  A later qualification card extends the failure matrix; it never postpones basic safety.
- Reuse one proof/receipt across C18, C19 and C20:I where it genuinely satisfies the same requirement.
  Do not duplicate drills simply because the requirements appear in multiple parent packages.

## Proposed task cards — all 19 open parent packages

Sizes are remaining-work targets: **S** = contained change/check; **M** = bounded multi-part outcome.
They exclude waiting for access, Owner decisions and the separate release-gate session. Re-size a card
from concrete kickoff findings rather than pretending an unexpectedly large change is still medium.

The 20 rows below are arranged in topological reading order across the 19 open parent packages (C20
is split into C20:F and C20:I):

| Parent | Bounded cards and observable completion | Target |
| --- | --- | --- |
| C08 | **C08-a:** restore-capacity admission before mutation, preserving safe adequate-space behavior. **C08-b:** finish the reusable destination/shared-filesystem capacity contract using isolated ports/tests and existing quotas. It does not depend on C09; C09 consumes completed C08 and owns actual local/NAS qualification. The shipped export preflight is not reimplemented. | S/M + M |
| C20:F | **C20-Fa:** qualify the supported operating envelope and writer coordination, producing measured evidence and proposed deployment-specific resource/interruption limits; envelope acceptance and F completion remain open until the Owner agrees the numeric limits. **C20-Fb:** qualify complete point publication, independent readback and retained-point reconstruction with existing ports. | M + M |
| C02 | **C02-a:** reviewed operational history-export profile and isolated proof that it does not disturb acquisition or enable authority/control. Actual operational activation remains separately held. | M |
| C03 | **C03-a:** after permission and prerequisites, repeat private real-dataset export/recovery and reconcile exact event/revision/exclusion evidence. Existing generated proof is reused, not substituted for real-data permission. | M |
| C04 | **C04-a:** finish supported fresh-install handover/readiness acceptance using the delivered historical reader and legitimate bootstrap; historical usability is distinct from unavailable ingest. No Pi/trust activation prerequisite. | M |
| C05 | **C05-a:** freeze the existing required-tool matrix and collect candidate adapter/streaming capability evidence. **C05-b:** execute that bounded interoperability/resource proof and produce the proceed/stop decision report. Missing Windows/macOS tool access is an explicit external constraint, not a fabricated pass. | S/M + M |
| C06 | **C06-a:** usable bounded-memory encrypted portable export readable by approved tools. **C06-b:** safe encrypted preview/confirmed restore through existing jobs, including resource, wrong-key, corruption and interruption proof. No custom cryptography. | M + M |
| C07 | **C07-a:** complete the protected recovery-key lifecycle: key acknowledgment, lost-key guidance and recoverable rotation, with transient-only manual passphrases and separate repository credentials. Dispatch one named lifecycle scenario at a time; keep one end-to-end integration card, not disconnected backend/UI cards. | M |
| C09 | **C09-a:** one verified atomic local/NAS destination adapter and delivery outcome, including failure handling and truthful independent-fault-domain warnings. Do not create separate engines for local directories and mounted NAS. | M |
| C12 | **C12-a:** one approved target-hardware JPEG-heavy benchmark and decision report, measuring time, memory and storage reuse. Reuse the candidate adapter; no extra benchmark framework or new engine matrix. | M |
| C13 | **C13-a:** qualify one initial/subsequent raw-media/provenance point pair and original-point readback through existing capture/storage within the C12-approved envelope and supported writer coordination. **C13-b:** independent media credential recovery/rotation proof. Generated timelapses stay excluded. | M + M |
| C14 | **C14-a:** verified media scratch restore with an exact added/conflicting-file preview. **C14-b:** explicit non-destructive merge and interruption/conflict proof. Fresh-destination staging already exists; do not rebuild it. | M + M |
| C20:I | **C20-Ia:** once original I prerequisites are delivered, prove the integrated all-category outcome using existing clean-host/failure evidence. Production adoption remains a separate decision, not an implied result. | M |
| C10 | **C10-a:** an opt-in durable daily all-category cycle with complete-success publication. **C10-b:** restart/missed-run/idempotency and failure-accounting proof; prior recovery points survive and increasing age remains visible. Remains default-off until its existing gates permit use. | M + M |
| C11 | **C11-a:** usable accessible backup-health/storage view with real freshness, category usage, free space, integrity and failure states. Reuse existing service data; do not split arbitrary transport and rendering layers. | M |
| C17 | **C17-a:** usable plain v1/v2 first-run recovery with fresh authentication. **C17-b:** encrypted recovery in the same journey with actionable key errors. **C17-c:** coherent media/conflict/resume user journeys using existing jobs and C14 merge behavior; dispatch one named journey at a time. If this third card spans independent implementation paths at kickoff, split it rather than adding more new backend machinery. | M + M + M |
| C15 | **C15-a:** read-only archive/media retention preview protecting pinned/latest points. **C15-b:** explicitly authorized confirmed pruning with exact audit and failure preservation. No automatic deletion default or new fixed retention duration. | M + M |
| C16 | **C16-a:** proof-bound read-only sensor prune candidates and protected-tail/lineage checks. **C16-b:** authorized bounded apply with exact audit. **C16-c:** interruption/retry proof that deletion cannot widen or bypass the original backup proof. | M + M + M |
| C18 | **C18-a:** complete plain-backup recovery on a clean host with all required categories and no original host/Pi dependency. **C18-b:** repeat with independently retained encrypted recovery material and fresh credentials. Both are whole-application drills. | M + M |
| C19 | **C19-a:** integrated capture crash/disk-full/missing-destination failures cannot publish false success. **C19-b:** interrupted/restarted/disk-full restore is safe or explicitly blocked. **C19-c:** invalid input/key/ID-conflict proof plus reconciliation of the complete project closeout matrix. C19-c completes C19 only. Project closeout is recorded only when every required parent, including C11, C15 and C16, is delivered; this adds no new runtime dependency edge. | M + M + M |

This is **35 proposed execution cards**, not a promise that every card is exactly one session.
Do not split the other medium cards further unless a concrete risk or an oversized acceptance path
appears. Conversely, do not hide several unrelated outcomes inside one "medium" label.

## Recommended execution order and parallel lanes

The sequence above is a recommended reading order and priority queue, not an artificial serialization
or a set of new approval barriers. When an individual package or card is paused, awaiting external bench
access, or held for production authorizations (such as C03 real-data access or live deployment),
independent eligible cards remain dispatchable:

1. **Initial capacity contract (`C08`):** Start bounded execution with `C08-a` (only after an explicit
   implementation dispatch) to admit restore capacity before mutation. `C08-b` follows on the same
   shared capacity contract using isolated ports and tests, without waiting on downstream storage.
2. **Independent foundational tracks:**
   - **History track:** `C20:F` (offline operating envelope and full-history reconstruction limits
     under gate G) and `C02` (operational history-export profile) feed `C03` (private production verification,
     held for permission) and `C04` (fresh-install reader bootstrap).
   - **Cryptographic/key track:** `C05` (candidate tool matrix and streaming capability proof) feeds
     `C06` (encrypted portable export/restore) and `C07` (protected recovery-key lifecycle).
   These two tracks do not wait on each other or on `C08` unless an explicit DAG edge connects them.
3. **Storage and raw media:** `C09` (atomic local/NAS destination adapter) consumes completed keys (`C07`),
   capacity (`C08`) and gate G, then unlocks `C12` (hardware benchmark), `C13` (media point capture/readback
   and credential recovery), and `C14` (media scratch restore and non-destructive merge).
4. **Integrated authority closure (`C20:I`):** `C20-Ia` joins its documented prerequisites (`C20:F`, `C02`,
   `C03`, `C04`, `C09`, `C13`, `C14`) to prove full-authority all-category integration without conflating
   qualification with live production adoption.
5. **Automation, health, and restore journeys:** `C10` (opt-in scheduled cycles) -> `C11` (health/storage view)
   and `C17` (first-run, encrypted, and media conflict/resume recovery journeys) can proceed in parallel
   lanes provided writer paths remain disjoint under single integration ownership; there is no artificial
   dependency of `C10` on `C17`.
6. **Retention and independent clean-host drills:** `C15` -> `C16` (archive and sensor retention/pruning
   previews and bounded apply) proceeds after its documented dependencies; clean-host disaster recovery
   drills (`C18-a`, `C18-b`) require `C17` recovery journeys but do not require retention runtime prerequisites.
7. **Negative campaign and project closeout:** `C19` (failure matrix, crash/disk-full/conflict resilience)
   executes after `C18`. `C19-c` completes `C19` only. Final project closeout is recorded only when
   every required parent package, including `C11`, `C15` and `C16`, is delivered; this adds no new
   runtime dependency edge from `C16` to `C19`, and does not bypass operational holds.

Additional invariants:

- A paused or held card does not halt an independent eligible card.
- 35 cards does not imply 35 pull requests or 35 full-gate runs; related foundation commits group into
  coherent vertical integration PRs.
- 60–120 minutes of active work is a scoping target, not a guarantee; full release gates (~34 minutes)
  remain budgeted separately.
- Basic safety (bounded memory, quota checks, secret exclusion, cancellation) is built into every card,
  never deferred.
- Capacity implementations consume the real exports from `lib/backup-capacity-preflight.js` (`probePathCapacity`,
  `evaluateCapacityStatus`, `checkPhaseCapacity`) and respect its internal import from `lib/backup-export-jobs.js`.

## Dependencies and holds — unchanged

The canonical 20-package Option B table remains authoritative:

- C02 ← C01, G; C03 ← C01, C02, C20:F; C04 ← C01, C03.
- C05 ← C01; C06 ← approved C05; C07 ← C06; C08 ← C01.
- C09 ← C07, C08, G; C12 ← C01, C09; C13 ← approved C12; C14 ← C13.
- C20:F ← **G only**. Do not invent C03, destination, adoption or migration prerequisites for F.
- C20:I ← C20:F, C02, C03, C04, C09, C13, C14.
- C10 ← C02, C09, C13, C20:I; C11 ← C08, C10.
- C15 ← C10, C11, C14; C16 ← C04, C15.
- C17 ← C04, C07, C14, C20:I; C18 ← C17; C19 ← C18.

Offline design/code/qualification must be distinguished from permission to use live sources or
activate the delivered capability. Existing C05/C12 decision gates, C03 private-production-data
permission, destructive retention authorization and operational adoption/deployment holds remain.
C20:F envelope acceptance requires Owner agreement on proposed deployment-specific resource and
interruption limits (the existing budget acceptance gate), while offline measurement and characterization
remain possible without production adoption or live-data permission. This naming of the existing budget
acceptance gate adds no new runtime dependency edge or approval round for routine technical choices inside
an authorized card.

Pi OS backup, physical sensor rollout, trust re-enrolment, S3, terrarium-ID remapping, CV/AI schema
splits, generated-video backup, Airflow and hypothetical two-year retention are not silently added.
Recorded nonblocking hardening remains a separate backlog, not prerequisites for every card.

## Recommended first implementation session: C08-a

**Outcome:** an isolated restore with insufficient admissible capacity is rejected before payload
mutation; adequate-space behavior and existing quota/cleanup/cancellation guarantees remain intact.

**Proposed owned surfaces:** the existing capacity helper and the smallest restore admission seam,
plus their focused tests. Read actual callers before fixing the file ownership list at kickoff.
Do not start C08-b, encryption, scheduling or a live rehearsal in this card.

**Reuse:** `lib/backup-capacity-preflight.js` exports `probePathCapacity`, `evaluateCapacityStatus`
and `checkPhaseCapacity`; `lib/backup-recovery/resources.js` already owns operation scratch budgets.
The capacity helper imports `backup-export-jobs`, so inspect dependency direction before reuse.
Extract only an existing shared primitive if genuinely needed; no new capacity engine.

**Proof:** independently controlled insufficient/sufficient/unknown capacity, shared-volume accounting,
unchanged source/sentinels on refusal, and preservation of owned partial cleanup. Do not assume
that all existing helper behaviors are generic or that quotas alone establish actual free space.
Freeze the unknown-capacity policy against existing contracts before editing; do not invent a permissive fallback.
Shared-volume proof here concerns restore working/output roots. C08-b uses isolated destination
ports/tests, not a dependency on C09; actual local/NAS behavior is qualified by C09 after C08.

Baseline command (existing tests, not acceptance of the future feature):

```sh
.git/ex02-toolset/node/bin/node node_modules/jest/bin/jest.js --runInBand --no-cache --coverage=false --runTestsByPath tests/backup-capacity-preflight.test.js tests/backup-capacity-preflight-identity.test.js tests/routes-backup-capacity-preflight.test.js
```

At kickoff, add the exact restore-focused regression file(s) to the acceptance command, state the
observable before-mutation assertion, and collect every changed/new backend module at strict 100%.
The executor must run those commands; the integration owner reruns them independently.

## Reusable evidence anchors

These are existing baseline groups, not claims that the future features are already tested:

| Area | Existing tests to reuse | Limits of evidence |
| --- | --- | --- |
| Capacity | `backup-capacity-preflight`, `backup-capacity-preflight-identity`, `routes-backup-capacity-preflight` | Export/capacity baseline; add actual restore/destination behavior tests. |
| Portable archives | `backup-export-jobs-streams`, `backup-export-jobs-staging`, `backup-export-file-backed` | Plain/file-backed behavior; AES/key interoperability still needs approved empirical proof. |
| Candidate storage/media | `backup-engine-restic`, `backup-engine-restic-lifecycle`, `backup-engine-restic-inspection` | Candidate safety only, not production adoption or target-device performance. |
| Historical data | `sensor-backup-history`, `sensor-backup-history-queries`, `backup-sensor-authority-export` | Query/export preservation, not permission or proof for destructive GC. |
| Startup and completion | `restored-installation-runtime`, `restored-installation-guards`, `backup-recovery-completed-job` | Historical isolated startup; no live trust/ingest activation. |
| Real end-to-end | `restored-installation-e2e`, `backup-recovery-resume-e2e`, `backup-recovery-manual` | Real generated-data engine/application proof; not C03 or full operational acceptance. |

Test names above resolve under `tests/` with `.test.js`. Use the qualified Node/Jest invocation shown
above with `--runTestsByPath` and the selected concrete paths. Native tests require the explicitly
configured qualified candidate through `BW_C20_TEST_ENGINE_DIR`; configured-but-missing engines must
fail rather than silently skip. Never import test fixture constructors into operational code.

## Required handoff for a checkpoint or a separate delivery session

- Card ID, one-sentence outcome, acceptance status: **checkpoint / qualified candidate / delivered**.
- Exact branch/worktree and commit/tree identity; owned paths; whether the worktree is dirty.
- Actual focused commands and outcomes, including failures, uncovered paths and limitations.
- Independent review findings and which are must-fix versus follow-up.
- Exact remaining acceptance/delivery commands; no "all gates pass" without the receipt.
- Shared contracts and reservations, paused writers and retained partial outputs; no overlapping writer.
- Blocked versus unblocked work and the real permission/access boundary. Do not print secrets or raw keeper data.
- Next session's explicit bounded objective. Never reconstruct the project history to rediscover the task.

The delivery session rechecks the integrated baseline and current candidate, uses the normal
`npm run ci:all -- --force --scratch-parent <verified-private-parent>` gate when fresh proof is required,
then follows normal identity-scoped commit/push, linked PR, permitted merge, actual merged-SHA
verification and safe owned cleanup. No GitHub Actions/billing prerequisite, gate bypass, broad
baseline exemption, force cleanup or operational authority follows from this plan.

## Next action

Review this execution plan alongside the canonical [Project Blue Whale tracker](project-blue-whale.md).
If accepted, dispatch **C08-a only** as the first bounded implementation session under an explicit
scoped dispatch. This planning document records structure and ordering only; it does not start
implementation or bypass any operational hold.
