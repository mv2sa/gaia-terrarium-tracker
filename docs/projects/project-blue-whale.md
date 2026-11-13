---
project: "Blue Whale"
description: "Scalable backup, storage, and disaster recovery."
status: active
availability: "partial"
availability_note: "Backup/recovery and shared capacity admission are implemented; destination writing, adoption and later recovery milestones remain held."
current: "C07 Owner recovery-key workflow is merged into master with full-gate and exact-head review evidence; operational activation remains held."
next: "Owner acceptance and separately authorized C08, destination and operational work remain; no deployment or live-key use is implied."
updated: "2026-11-13"
---

# Project Blue Whale — Execution Tracker

## C07 source-delivery authority supersedes the earlier CI pause (2026-11-12)

The Owner first explicitly approves the separate bounded validator correction, with focused
positive/negative tests and independent review. The Owner then requests a rebase onto master and
expressly authorizes **full CI, commit, merge and safe cleanup after rebasing**. This supersedes the
earlier C07 pre-full-CI pause for this source delivery only; historical checkpoint/hold records below
remain historical, not current prohibitions. Deployment/image release, live restart, real keys/data,
production configuration, scheduling, C08 adoption and C20 F/I remain separately held.

Parent fetches current master `7756342242bee546e1c54ca5d291f0019b8f142a`, six commits beyond the old
construction baseline. The complete reviewed 103-path uncommitted checkpoint remains private and
recoverable. The feature branch rebases successfully without a source commit; restoring its retained
stash yields only two conflicts: generated CSS and the independent browser-inventory count.
One bounded mechanical lane owns those two resolutions, preserving upstream and C07 cases.

The approved validator repair is isolated in its own external worktree on the same pinned master.
Its source-bound reviewed patch will be integrated deliberately after focused positive/negative
acceptance and independent review. Parent remains the single integration owner. Related lanes will
share **one integrated full-CI candidate**, not duplicate full runs per lane. No full CI has started.
The updated upstream package manifest requires a fresh controlled toolset for exact acceptance;
preparation proceeds separately in a clean external validation worktree while source writers remain
disjoint. Existing tools, interrupted locks, checkpoints, stash and uncertain evidence are preserved.

Rebase restoration then completes. Parent independently rebuilds generated CSS, verifies its hash is
stable, and passes **49 inventory/reporter/CSS-drift tests**. The fixed smoke inventory expectation is
45 spec files: the old 42, two upstream additions and one C07 addition. A source-manifest comparison
proves that every C07 core/service/route/controller and C07 HTML/CSS source byte is unchanged; the
other differences are incoming-master changes or execution documentation.

The isolated validator repair passes parent acceptance: **90 tests**, the original **58 selected
test files / 86-file helper closure**, and **zero dead-code findings / zero baseline entries**.
Parent first catches and rejects an implicit CommonJS browser-global leak, then catches an undeclared
transitive dependency through the real dead-code gate. The final implementation uses an explicit
browser-script engine and ESLint's already declared public AST/scope API; Node/CommonJS behavior,
original-source closure, path/symlink restrictions and limits stay intact. No package, dependency,
lint-ignore or gate-baseline changes are made for this repair.

Independent source-read review approves the final correction with no must-fix findings, while
explicitly disclosing that the reviewer did not execute or rehash it. Parent independently verifies
the four source hashes and executes the acceptance commands. The narrow reviewed helper-port scope
and nonblocking diagnostic-location/member-mutation limitations are documented in the
[execution-realm contract](../features/selected-test-source-lint-realms.md); this is not a general
JavaScript type proof or a grant of browser globals throughout Node modules.

The reviewed patch is preserved as a separate source-bound artifact and deliberately integrated into
the prepared delivery checkout. Parent moves this same session and the intended symbolic feature
branch into that checkout, retaining the original dirty checkpoint and stash. Fresh controlled tools
and canonical hooks are verified there. Newly created caller-owned hook paths needed their inherited
group-write bits removed; hashes and executable bits were preserved, with no shared/user Git config,
unknown lock or tool payload changed. This records preparation, **not full-CI acceptance**. The exact
integrated gate, committed-head review and remote source delivery remain owed before completion.

## Canonical Node acceptance and remaining browser repairs (2026-11-12)

Run `72226047-9a9a-41d4-b704-0e261f5d7d1a`, frozen tree
`3b624d697e0877f809587fe0ca14543bfedcbcd1`, passes **21,992 Node tests**, with 36 skips and zero
failures. The retained authoritative full-run Node policy passes: 571 backend sources and reviewed
glue are raw 100% S/B/F/L; 779 expanded sources reach 94.87% statements, 92.77% branches, 97.45%
functions and 96.51% lines. Structure, lint, frontend, Python and liveness checks pass. This run still
fails overall: smoke and Evergreen browser commands fail; Arcadia and Evergreen Owner browser
commands pass; all four visual commands do not start. No successful full-gate receipt is claimed.

Parent copies and verifies the retained failure artifacts before further gates. Twenty-four smoke
failures and both Evergreen failures share an inappropriate privileged key-status request. The old
display-role fallback is not authenticated Owner evidence; the backend's 403 is correct. The bounded
frontend repair now requires affirmative native auth metadata, waits for Data & Support activation,
and subscribes to immutable public auth-state publication. Role loss, identical Owner refresh and
disposal clear pending secrets and fence stale responses/focus. Legacy Owner/admin aliases remain
supported, corrupt authenticated roles deny, and no server authorization check is weakened.

Parent independently passes **220 frontend tests across 13 files**, including auth/navigation and
shared seam contracts. Designer passes the original two Evergreen spec files, **11 native cases**,
with unchanged console-error assertions; allowlisted trace metadata records no key-status requests
and no HTTP 403 responses. Independent source/diff/hash review approves the frontend repair with no
material findings and confirms no HTML/CSS change. Client auth publication is not immediate server
revocation notification; server revalidation remains authoritative.

The new enabled Owner smoke also exposed a fixture boundary mismatch under CI's in-source `TMPDIR`.
Both source notes/auth/lifecycle and delivery/custody must be external. A test-only exclusive private
allocator and boolean child-owned source-root option preserve that requirement without accepting a
caller path over IPC or changing production exclusion guards. Parent independently passes **11 root /
retention tests**, including all nine lifecycle/ACK controls; independent review approves the change.
Default allocation and 8/10/20/45-second budgets remain unchanged. Failed roots remain retained.

Focused parent replay identifies two stale selective-restore message assertions; they now require the
reviewed pending-completion message and explicit recorded-completion message, retaining all Finish
restore behavior assertions. The same replay reproduces the separate EX03 45-second response-body
stall, which remains under investigation rather than being dismissed as a post-close error.

The working checkout itself cannot establish enabled-root browser acceptance: read-only inspection
proves its mode-0775 `public` directory triggers the existing root guard. Parent does not chmod that
source directory or relax the guard. A separate byte-verified physical diagnostic copy uses fresh safe
permissions and physical dependencies, with `TMPDIR` still inside that copied source. Its focused
native results then pass the complete generated Owner workflow in 16.3 seconds and all 11 original
Evergreen cases. Parent verifies successful source/custody roots are absent only after actual drain;
earlier failed roots remain retained. The mechanically adapted keyboard probe passes **255 checks**
across phone/tablet/desktop, with zero browser errors, unchanged scoped source hashes and drained
fixture removal. Four affected backup visual cases pass **28 existing-baseline comparisons**, with
no baseline updates; this is a subset, not the four-command release gate.

The three completion cases additionally reveal an old expectation of three previews. The documented
Finish-restore contract explicitly forbids another upload or preview during completion retries; the
runtime correctly issues one initial preview and three same-job completion apply requests. The smoke
test is tightened around those phase boundaries, not relaxed to accept an arbitrary count. All three
viewport cases pass after that correction. The complete smoke diagnostic then reports **368 passed,
one skipped and one failed**: only the EX03 response-body stall remains. Full Evergreen independently
passes all **15 cases**. Parent verifies 1,091 production paths still match both the original physical
copy and current source, and verifies successful Owner source/custody roots are removed after drain.
Static checks also pass: dead code, hygiene, size, complexity and the 65-test / 96-file selected-source
closure. The EX03 response-body stall and final canonical full gate remain owed. The physical diagnostic copy
is not a full-gate snapshot or receipt. Source delivery, deployment and operational holds retain their
separate authority boundaries.

A private passive probe then localizes EX03: the single browser POST's server response finishes and
closes with 135 bytes; Chromium reports receiving all 135 bytes but never emits loading completion,
so Playwright's body read waits until the unchanged 45-second deadline. A private-only experiment
consuming that same successful response makes the original test pass, including its response-entry,
timestamp, exact refresh, ordering, date and source assertions. Server/CDP observations agree and
all scoped source hashes remain unchanged; no second POST is issued. These diagnostic probes do not
publish gate acceptance or patch application source.

Independent technical review recommends the bounded production correction: start one non-blocking,
best-effort drain of the original successful response after the existing auth/error branches. Do not
clone, parse a new payload contract, retry the append or make an acknowledged write depend on body-read
success. Preserve current-view and binding-abort fences before any success UI work. A rejecting drain
must not produce a false unsaved/error outcome. The implemented correction passes parent acceptance:
**108 frontend tests**, including real pending/rejecting streams, one drain/one POST, opaque success,
and date/terrarium/epoch/generation/authority/abort transitions. Independent source/diff/hash review
approves the controller and both test files with no material findings, and also approves the final
completion-persistence smoke assertions. The original, uninstrumented EX03 case passes in **5.8
seconds**, with its full response-entry, timestamp, refresh, ordering, date and source assertions and
the unchanged 45-second deadline. No private wrapper/preload/init script is active in that acceptance.
Existing caretaker success stubs become native Responses without losing prior assertions; no backend,
EX03 spec or frozen C20 source input is changed. Final build/bundle validation passes at 710,824 app-JS
bytes after this 42-byte correction, still inside the measured 782,336 ceiling and its ~10% headroom.
The exact integrated full gate remains owed; no earlier failed run is relabelled accepted.

The next canonical attempt, `27c3b281-7f5e-4771-9f18-0416244f28e5` on tree
`2989acf70efa688689a5b3496902f63d89d530e6`, stops in the structure barrier after 72 seconds: three
new references to the already frozen app-shell readiness event need explicit rename-inventory
classification. No lint or heavy stage starts, and cleanup is certain. The failed summary is retained.
Parent adds only two exact inventory entries covering one runtime subscription and two compatibility
test occurrences, retaining the existing internal wire name and all prior entries. The checker,
frozen producer, UI code and matching rules are unchanged. The rename check, its **97 focused tests**
and the **entire structure stage** then pass; this is still not full-gate acceptance.

Run `6d268e8d-8d90-4039-a5b5-52705c61f1e6` on the next frozen tree
`cc5eb24a8dfc088c6fdd78d2766617950e740350` reaches every command. Structure, lint, build/bundle,
frontend, Python, all **21,994 Node tests** (36 skips), liveness, every browser command and three
visual commands pass. Only the Evergreen visual command fails: desktop protected-restore preview
and interrupted-recovery screenshots differ from existing baselines. No command remains unstarted;
cleanup is certain and source hashes remain frozen. This is a **failed full gate**, not an accepted
receipt. Parent copies and hash-verifies all 36 retained artifacts before further attempts.

Independent image comparison finds unchanged visible text, wrapping, dimensions, controls and layout
in both pairs; differences follow text/control edges rather than displaced content. Expected and
actual crops contain no C07 key-management rows, so this is not evidence that new controls belong in
the legacy protected-restore panel. A bounded designer lane is investigating capture geometry and
rendering with the existing thresholds and baselines intact. No automatic baseline replacement or
product-layout workaround is authorized from a pixel mismatch alone. The read-only explorer lane is
refused by its configured cooldown policy; parent takes over the bounded source inspection without
changing model configuration or retry budgets.

Designer measurements localize both mismatches to a one-row crop-origin translation: the panels have
fractional document coordinates while locator screenshots round outward. The spec-local correction
preserves the original full crop, aligns paint to a device pixel and restores temporary positioning
in `finally`; product layout, four existing baseline PNGs, comparison IDs and the 0.02 threshold stay
unchanged. Parent independently passes the complete Evergreen visual command: **13 tests, 6/6
registered IDs, 12 comparisons, complete:true**. Focused inventory tests and scoped lint also pass;
code and rendered-image reviews are being finalized before the next exact full gate.

Independent code review approves the capture math, complete-panel guards, installed Playwright clip
handling and restoration. Independent rendered review approves both desktop states. Supplemental
mobile evidence then closes the summary-accessibility question: the existing 278px-high scroll window
has 519px of content; actual wheel input and native Tab/End reach the chronology and safety text,
with actions visible, no header overlap, unchanged page/focus and zero restore requests during input.
Parent independently reproduces both states in a separate private output directory and verifies source
and baseline hashes remain unchanged. The intentionally interrupted setup's synthetic HTTP 500 is
retained separately from the zero-error interaction phase, not filtered away. The observer approves
the top/bottom and keyboard evidence. Mobile captures are within the existing tolerance, not claimed
pixel-identical to older partly obscured headings. This is pinned Chromium evidence at 390×844, not
physical Android/touch, Firefox or screen-reader acceptance. No new product change is needed.

All bounded repair reviews are closed. The next checkpoint is one exact accepted source candidate
delivered through remote master; unaffected verification is reused rather than rerunning completed
qualification lanes. The required complete exact gate and committed-head/source-delivery checks
remain mandatory. All failed runs, original frozen proof and operational holds remain preserved.

Final bundle measurement is 710,782 app-JS bytes, compared with 664,755 at pinned master rebuilt using
the same qualified tools/dependencies: +46,027 bytes (6.9239%). The old ceiling is exceeded by 126
bytes. An isolated artifact audit finds three additional transformed modules, unchanged asset count,
no new dependency/provider SDK/inlined image/duplicate Chart.js, and unchanged source hashes during
the audit. Under the repository's measured feature-headroom policy, only the app-JS ceiling becomes
782,336 bytes—the next KiB above measured output plus 10%. Prior rationale is retained verbatim;
CSS/Chart.js ceilings remain unchanged. Parent verifies all six baseline/current artifact hashes and
247 frozen input hashes, passes the bundle check and 11 focused budget tests. No UI, accessibility,
safety behavior, tests or blocking gate code is removed to meet the budget.

## First exact full gate fails; bounded source repairs remain authorized (2026-11-12)

The authorized integrated gate runs on tree `706817747d6014fb796fc1d89104f7501dcf3bfd`, pinned to
master `7756342242bee546e1c54ca5d291f0019b8f142a`. Run
`0cf78ff8-d708-4952-9db8-0dcdf0cea0a5` ends **failed**, not accepted. The Node test command fails;
the other 34 executed structure, lint, frontend/build/coverage, Python and liveness commands pass.
Eight browser/visual commands do not start. Terminal observation confirms no live owner and certain
cleanup; original source bytes and the complete index remain unchanged.

Parent copies and verifies the retained failure artifacts before a future run can rotate them.
Post-failure evaluation of the raw coverage map passes its actual policy: 571 backend sources and
the reviewed glue reach **100% S/B/F/L**; all 779 expanded sources reach 94.87% statements, 92.77%
branches, 97.46% functions and 96.51% lines. This is coverage from a **failed test run**, not test or
full-gate acceptance. The incoming master aggregate minimums remain authoritative and are not changed.

The public source-delivery wrapper retains bounded outcomes rather than raw Jest errors. Its passive
tail projection contains no failed-case identity from this run, and the original per-test failure
inventory cannot be recovered. Parent does not invent its test counts or attribute later failures to
it. A private one-off sanitizer intercepts the existing Node wrapper before normal raw-report deletion;
controls prove secret canaries and raw values are excluded. This does not change repository code,
workers, seed, thresholds or test deadlines, and it produces no acceptance receipt.

That instrumented Node-only diagnostic reports 21,905 passing, 55 failing and 36 pending tests while
preserving all frozen source hashes. Its working-checkout context is **not the canonical physical
snapshot**: symlinked dependencies and missing Python snapshot binding trigger expected admission
refusals. Those are not automatically C07 regressions. A focused mirror replay is likewise inadmissible:
the real ancestry guard rejects the working checkout's dependency symlink before application launch.
No mirror or native/Python guard is weakened. Those paths must run in the real full-gate context.

Three actionable source groups are independently established instead:

1. A second Gandalf smoke inventory still expected 44. Parent retains the 44 upstream specs, accounts
   for the additional C07 Owner workflow, requires its explicit membership, and passes **66 focused
   inventory/reporter tests** with the correct independent expectation of 45.
2. The new key-service constructor required unused providers even when capability was inactive.
   Parent reproduces the legacy composition failure; the bounded repair conditions only Database /
   crypto validation on validated enabled configuration. Common dependency/auth checks, enabled
   refusal, zero inactive provider effects and legacy passphrase compatibility remain intact.
   Parent passes **81 tests and raw service 100% S/B/F/L**, plus zero dead-code findings. Independent
   source/hash review approves the correction; the intentional null-SQLite category-unavailable and
   no-recovery-write control is preserved, not replaced with a startup exception.
3. C20 static audits correctly reject a shared authorization-source digest change. Parent reproduces
   all three audit-suite failures and confirms the only intersecting source input is the exact C07
   four-endpoint Owner entry. The Owner expressly authorizes a **source-only reviewed descendant**,
   retaining original frozen evidence and all C20 operational/numerical/resource/live holds.

Independent review verifies byte-identical pre-existing authorization source outside that 252-byte
entry and unchanged existing permissions. All 15 selections span 334 source inputs, with only seven
auth/care digest fields affected. The implementation preserves the original tuple map and both frozen
fixtures, adds seven full reviewed tuples, recomputes current source before exact complete matching,
and identifies the matched review basis. Parent retains the original historical stream-delta assertion
in addition to the new authorization-delta assertion. **156 focused tests** and all **15 static public
audit selections** pass: seven descendant cases and eight retained-baseline cases. Independent matcher
review subsequently approves the exact five artifacts, recomputes all 15 static cases, verifies both
Git blobs and recursive immutability, and rejects an unreviewed authorization byte in all seven
affected selections. These results neither admit a native actor nor mint enrollment/adoption.
The bounded [source-proof contract](../features/blue-whale-bw-c20-c07-auth-source-descendant.md)
records the authority and non-authority boundary.

Final selected-source checks also retain literal module-loader arguments and read the unchanged
frozen JSON fixtures as data, without expanding the checker's supported loader policy. The complete
64-file selected set and its 94-file JavaScript helper closure pass. Parent repeats the 156-test
descendant/auth acceptance after those mechanically equivalent test-load adjustments. The next
authoritative retry uses canonical `ci:all`, retaining only privacy-safe failure metadata from its
stream; the same full-gate coordinator, physical snapshot, Python binding, concurrent lanes and
receipt rules remain in force. A passive observer is not acceptance, and the source-delivery validator
must still verify the exact successful receipt before publication.

The original failed gate and diagnostic evidence remain failed records. The repaired exact candidate
still requires the complete canonical gate, exact committed-head review and normal source-delivery
commands. No commit, PR/merge, deployment, live-key/data operation or C20 operational qualification
is claimed from the focused repairs.

## Full C07 Owner workflow construction authorized and isolated (2026-11-11)

The Owner explicitly selected **Implement, pause before final CI** in the fresh-session handoff.
This authorizes the coherent C07 Owner lifecycle, recovery-file delivery, managed C06 export and
original-keystore-independent restore, rotation/loss Settings workflow, generated focused/native
qualification and independent reviews. Stop before the final commit and `npm run ci:all`.
No push, PR/merge, deployment/image release, live/keeper keys, real care data, production root/config
change or operational activation is authorized. Later delivery text in the plan is not current
authority. C20:F numeric acceptance/full I, C09, scheduling, retention and unrelated holds remain.

The full canonical OpenChamber plan `237283b5-ab4c-4ed3-8744-e71ba3188795` was read, together with its
authorization and independent-review notes. Its actor/IP confirmation-attempt limiting amendment
was already independently confirmed closed at plan level; that is not runtime acceptance.
The [implementation contract](../features/blue-whale-bw-c07-owner-workflow.md) fixes concrete
configuration, DTOs, service ports, finite confirmation budgets and bounded delivery-file lifetime.
A short independent review approves those concrete boundaries without implementation acceptance.
In particular, final key accounting after successful durable apply is a separate warning/fence,
not a failed restore or rollback; original callback failures retain their classification.

Current upstream/default branch was rechecked: `origin/master` remains
`a2cd4c1c06f9625cdef555e3085e29d65c1c5e27`. Construction uses the privately owned external worktree on
`feat/blue-whale-c07-owner-workflow`, with this integration session moved into it before delegation.
Configured worktree-root ownership/mode, ext4 disk backing, path/branch conflicts and 23.72 GiB
available space were verified first. The primary checkout remains on its active UI/Trends branch;
its staged changes were not carried, stashed, unstaged, switched, reset, rebased or committed.

One parent integration owner owns production auth/composition, route policy, final acceptance,
tracker/index and checkpoint. Disjoint specialists own lifecycle/step-up/material production
boundaries, export/restore job composition and generated workflow proof, and Settings UI/browser
proof. Independent security/correctness and rendered accessibility reviews remain required.
Existing C05/C06 codecs and accepted resource evidence are reused within their original limits;
fixture constructors are audited at the production boundary, not renamed into operational authority.
No implementation completion, source delivery, real-key custody or full C07 acceptance is claimed.

Parent verification of the unchanged master source snapshot passes **280/280 C07 tests across all
15 planned baseline suites**, zero skips, with pinned Node 22.22.1 and the explicitly identified
borrowed dependency tree. An initial invocation from the wrong working directory found no tests;
its nonzero diagnostic is retained, not counted as a baseline failure or pass. Re-running from the
owned immutable baseline snapshot executes the real tests. The new native-auth port also passes
**9/9 tests with raw 100% statements, branches, functions and lines**; its generated persisted-account
case exercises real password verification, session lookup and logout revocation. Five exact-policy
cases and one frontend actual URL/scoping case pass. These are bounded focused diagnostics, not
integrated construction acceptance or a full-gate receipt. Shared production/job/UI integration and
the required independent artifact/native/browser reviews remain outstanding.

### Interrupted construction recovery; no completed implementation claim

A tool-host restart stranded all three writer executions before their terminal reports. The local
task-status adapter lacks native session-status support on this host; its unconfirmed running labels
were incorrectly presented as confirmed running work. This monitoring failure was discovered after
the Owner asked about review. Native inspection verified the actual tool-host PID separately from
the CLI's default shared daemon and found pre-restart unfinished child steps. OpenChamber's
compatibility view also omitted the native assistant messages and therefore was not completion proof.

Parent preserved all **20 changed/untracked source paths** in a private tar, binary tracked patch and
SHA-256 manifest, then used supported terminal cancellation to settle stale execution ownership.
The same retained child sessions were continued through native delegation, preserving their partials,
original scopes, configured models and safety budgets. No replacement writer, forced claim, model
policy edit or fabricated continuation was used. Event/status coverage remains degraded; no periodic
monitoring capability is promised.

Actual recovery acceptance finds the three lifecycle suites and three new job/workflow suites
absent, and the UI has no applied changes/tests yet. The three existing adjacent encrypted suites
pass **67/67 tests**, but the aggregate command exits nonzero for the missing new suites. The UI
focused invocation likewise exits nonzero with no test files. All failed diagnostics are retained;
this partial is neither implemented nor reviewed as a complete feature. An independent read-only
review of the preserved backend snapshot is dispatched to catch material partial-code issues during
recovery; final integrated security/correctness and rendered UI/accessibility review remain owed.

The immutable partial review terminates with **five actionable findings**. Parent independently
verifies all 20 manifest-bound archive members and reproduces all five using Node 22.22.1, the
immutable review source, generated private files and explicit cleanup (probe command exits zero):

- **R1 / P1:** native `process.env` is not a plain record, so direct configuration parsing rejects
  valid production settings. Parent-owned composition now copies only the six declared C07 property
  descriptors into a plain record without invoking getters or forwarding unrelated environment
  fields; a real-parser/native-environment wiring regression is added, with execution still pending.
- **R2 / P1:** root inspection leaks every configured data-root descriptor tree. Parent's actual
  filesystem probe retains 16, 32 and 48 descriptors over three inspections; it closes all generated
  descriptors after observation. Lifecycle-lane correction and regression remain queued.
- **R3 / P1:** the in-memory uncertain-export retention flag does not survive startup orphan sweeping.
  Parent confirms startup deletes all three generated ZIP/tmp/scratch artifact forms. Restart-safe
  preservation before orphan sweeping and fresh-process proof remain queued to the job lane.
- **R4 / P2:** status accepts absent dormant roots, but material access requires those same roots to
  exist. Parent reproduces initialized status followed by `C07B_UNSAFE_PATH`, without creating the
  unrelated dormant root. Consistent per-access alias checks and absence semantics remain queued.
- **R5 / P2:** the uploaded-source decoder accepts a canonical artifact with another purpose while
  the binding decoder refuses it. Parent reproduces both outcomes with generated material and wipes
  its owned buffers. Matching `portable-backup` purpose enforcement and regression remain queued.

These are confirmed defects of the preserved partial, not claims about the still-writing candidate.
The correction list is retained for the writers' next terminal handoffs rather than overlapping
their ownership or sending progress prompts. No final security, workflow, runtime or UI approval is
claimed. The private parent probe report binds snapshot manifest SHA-256
`9c669a986b3e727d08e953979dfb8a389fdf85b2a4aff47a6b7f32614b25580f`.

### UI safety pause; independent backend lanes continue

The retained UI writer terminates with native `OMOS_INFERENCE_SAFETY_PAUSE`. Parent inspects the
seven partial UI paths and their actual diff, preserves a private tar/patch/SHA-256 manifest, and
reruns the declared focused acceptance. The expected frontend workflow test is still absent, so
the command exits nonzero; source CSS, generated-build, browser and rendered-review completion are
not claimed. The UI scope stays reserved to that retained session. No model switch, safety-budget
reset, replacement writer or self-authorized continuation is used to bypass the pause. A genuine
fresh normal Owner continuation must be admitted by the native guard before further UI writing.
The lifecycle and job lanes remain independent and continue.

The job lane also identifies an apparent public-service replay mismatch: `operate` checks the
current model revision before the coordinator can replay the exact historical terminal request.
This is not an accepted route limitation. Its real authenticated, restart-spanning P5 assertion
must remain; status-only/no-repeat evidence does not substitute. Correction is queued to the
lifecycle writer's next terminal handoff without overlapping its active scope.

The interrupted worktree toolset has no remaining preparation process but retains its original
preparation/lifecycle lock evidence. Supported retirement refuses the lifecycle exclusion; parent
does not delete locks or weaken tooling. A separate owned detached qualification worktree from the
same baseline is preparing pinned tools independently. The integration session stays in its original
C07 worktree; final source is copied into qualification only after writers settle. This adds no full
CI, commit, delivery, deployment or activation authority.

Parent's current auth/policy/composition replay passes **17/17 tests across three suites**. This
includes the real configuration parser invoked through production composition with native
`process.env` and only generated C07 settings: configuration is enabled/not-initialized rather than
incorrectly not-configured, while unrelated environment fields are not forwarded. This verifies
the bounded R1 composition correction; the independent final artifact review and all other partial
findings remain open. No whole-feature acceptance follows from this focused result.

Separate qualification tool preparation completes, and parent runs `resolveGateToolset` against
the actual installation. It verifies **55,726 files / 2,293,824,329 bytes**, including 22,043 dependency
files / 276,414,924 bytes. Toolchain digest is
`e6cb48bbe8f2900284ba506ba4d4de0157437a589c8013e91f49c0bb19e41f01`; dependency digest is
`46ea8e28dd85979fe2b4d22f9856dd9be8a4cbc1fcdb604143d145d66620b6e4`. This is tooling input
qualification, not execution of the held full CI gate or feature acceptance.

Doctor initially refuses qualification hooks because this new owned worktree inherited group-write
permissions on hook-entry paths and its private Git metadata. Parent enumerates and verifies only
those 12 owned paths, removes group/world write without changing source bytes/executable bits, then
uses supported `checkout prepare`. Generated hooks and local dependency wiring verify; pre-existing
shared `core.hooksPath` is checked unchanged, and no user initializer or shared Git config is altered.
The next doctor reports tools, hooks and prerequisites ready but remains nonzero/conditional because
quota visibility is unknown. SSD class, free space and inodes are sufficient observations, not a
strict capacity guarantee; that limitation is retained rather than relabeled as an unconditional pass.

### Lifecycle safety pause and independently measured coverage gap

The retained lifecycle writer also terminates with native `OMOS_INFERENCE_SAFETY_PAUSE`. Parent
inspects the actual new service/router/eight owner-boundary helpers, preserves all 18 owned changed
and untracked lifecycle paths in a private tar/patch/manifest, and independently runs the declared
focused suites plus all 15 C07 baseline suites. **313 tests pass across 18 suites**, but the command
exits nonzero on strict scoped coverage. The separately added helper suite passes 8/8; an expanded
19-suite command including it passes **321/321 tests**, zero skips, while still failing required
100% thresholds: **92.17% statements, 91.31% branches, 99.25% functions, 95.41% lines**. The production
service itself remains 80.77/79.39/98.21/87.75 across those respective metrics. Passing test bodies do
not close that failing acceptance condition or the confirmed review defects.

Parent's explicit new-file size check passes the settled lifecycle/UI/parent source set. Ordinary
repository ESLint reports no source errors but ignores nine test/helper paths; that result is not
represented as test-source coverage. The maintained `lintSelectedTestSources` checker then directly
verifies all seven settled Node test entries and their fixture helper with effective Node/Jest
`no-undef`, returning zero diagnostics. This is focused structural evidence only, not a full gate.

Lifecycle and UI scopes remain reserved; no replacement writer, model change or budget reset follows
either safety pause. The job lane continues its independent work. The designated security reviewer
cannot execute because its configured provider account pool is unavailable and supplies no review;
its terminal failure is retained, not counted as approval. The existing independent oracle is reused
for the expanded read-only lifecycle security/correctness audit on its configured chain, without
changing any model configuration or restarting the exhausted provider. Final integrated/visual
approval and all review corrections remain owed.

### Expanded lifecycle security audit: three additional blockers reproduced

The retained independent oracle completes its stable-source lifecycle audit without approving C07.
Parent verifies the unchanged service, confirmation, authority and qualified Node hashes, retrieves
only the selected generated probe commands (not a raw private transcript), then independently
reruns binding/denial controls, held-download/replay controls and its own public-factory capacity/
consumer/verifier probes. All three commands exit zero, confirming the defective observations:

- **R6 / P1 — exact terminal replay:** the service rejects the historical request revision before
  invoking coordinator execute (zero calls), while the real coordinator returns the same existing
  durable DONE receipt without provider work. This independently confirms the job lane's P5 finding.
- **R7 / P1 — close is not quiescence:** passphrase and independent-recovery consumers retain
  nonzero borrowed buffers after service close reports success. A held download likewise outlives
  actual coordinator/store close. A held verifier subsequently issues a grant after reported close.
  Releasing consumers still wipes buffers correctly; corrections must not introduce early wiping or
  lose original callback errors. Service-wide work accounting and truthful closure remain required.
- **R8 / P2 — abandoned grant capacity never expires:** 256 admitted unconsumed confirmations
  exhaust the grant map permanently despite advancing beyond every expiry. The next confirmation
  still calls the verifier (257 total calls) then returns `BACKUP_KEY_CONFIRM_CAPACITY`; grant purge
  uses bucket `startedAt` even though grant records contain `expiresAt`. Bucket and grant expiry
  need their distinct validated semantics.

Positive controls pass actor-limit denial before verifier/mint, revocation during verification,
actor/session/authority-revision/model/key/revision binding, grant single use and forged/altered
derived-context refusal. These limited probes use the real service/codec/authority; download/replay
isolate synthetic store/material providers with the real coordinator. They make no native database,
whole-route/browser or final persistence-acceptance claim. Service filesystem/database effect
counters stay zero, and secret buffers are not printed. R2/R4/R5 remain present; R3 belongs to the
still-writing job lane; only R1 has its bounded parent correction verified.

Audit source bindings: service
`9dc024a5c707f7f263956e5d553237269be3b338bd87ac34038357b0dc271b0f`, confirmation
`3738f578332b750643d5185125b22ab161b96d68bdc043523eb527a082d51441`, authority
`d4981d2808107f664d59745fb6a1dda8bf68e6652c972df330c1060806c7f25c`, qualified Node
`243fd8938011479f41b3de101842150fa990f33fbbb3f7aabd330857f2d79e1d`. The lifecycle/UI writer scopes
remain safety-paused and reserved. No review finding authorizes bypassing those native guards.

### Job handoff reconciled; restart/authentication evidence corrections remain unblocked

The job writer reaches a real terminal handoff. Parent inspects the actual route/helper/restore
diffs, new tests/profile/harness and the retained native report, then independently runs its exact
six-suite focused command: **116 tests pass, one fails; five suites pass, one fails**, exit nonzero.
The failing assertion still requires P1–P6, including exact same-opId terminal replay; it is not
removed or replaced by status-only evidence. The report's passing K1/K2 export/recovery/loss cases
remain partial component observations, not completed C07 acceptance.

Artifact inspection confirms two additional job-owned corrections are still required. R3's
in-memory retention flag still loses uncertain managed files to ordinary startup sweeping. Also,
the named production workflow harness actually uses a custom header, Map sessions and plaintext
password equality; it exercises real key/SQLite/codec/routes but does not prove native authentication.
Its 17-file manual source list omits relevant new helpers/auth inputs. The former profile also
deletes the original generated case before recovery even after recording a P5 failure; its reports
are retained, but this cannot be described as preservation of that failed original state.

A bounded independent implementation-boundary review fixes the correction direction without a new
Owner policy decision. Managed output gets the separate `managed-export-<UUID>` namespace (all
leaves within 64 characters) and a bounded immutable completion receipt published only after settled
producer/cleanup/key accounting, before readiness. Namespace-only blanket retention was rejected
because it would fence normal settled restarts within the existing TTL. Matching settled pairs may
receive ordinary safe orphan cleanup; unknown/unsafe/mismatched evidence remains retained/fenced.
The positive witness must restart immediately before download/TTL without clock advancement or
pre-cleaning, then rotate/export successfully. The [feature contract](../features/blue-whale-bw-c07-owner-workflow.md#managed-staging-restart-boundary)
records exact receipt, cleanup and uncertainty semantics.

The same retained job writer is resumed for those disjoint corrections, actual native public-login/
cookie/password/session/logout proof using generated accounts and production auth ports, failed-case
preservation, and stronger bounded source/tool binding. It must not edit paused A/UI files, weaken
P5, reset safety budgets, run full CI or commit. Lifecycle replay, closure, grant expiry, filesystem
findings, strict coverage and the A-owned publication complexity finding (125 own lines, cap 120)
remain queued to the safety-paused lifecycle scope. Independent unblocked work continues.

### Latest job partial reconciled; fresh continuation and cleanup audit

The job correction subsequently hits the native safety pause after changing eight declared profile
sources and adding the managed-staging helper. Parent inspects the actual new receipt/native-auth
code and independently reruns its exact six-suite command: **136 tests pass and four fail**, exit
nonzero, with two failing/four passing suites. Three failures are explicit receipt/archive cleanup
race controls; the complete workflow assertion also remains failing. The previous 116/117 result
does not validate these changed bytes. The parent’s explicit full changed-file size scan finds
new soft-cap warnings at 993 lines for the managed-export test and 903 for its worker; the A-owned
publication function remains 125 own lines against the 120 cap. No ratchet or assertion is weakened.

Independent review of that frozen job partial terminates without approval. Parent verifies all
eight report-bound source hashes and reruns the saved native filesystem/HTTP probes (exit zero),
reproducing these additional concrete must-fixes:

- Manager TTL cleanup bypasses the route's `downloadStream` guard and deletes the archive pathname
  and receipt while its actual file descriptor remains open.
- Added legacy ZIP-first-header classification treats eight unauthenticated bytes as deletion
  authority, changes ordinary orphan cleanup, and does not fence retained encrypted/unknown legacy
  entries. This unsupported branch must be removed, not expanded into another archive engine.
- The new opener accepts a same-UID non-sticky 0777 ancestor.
- Closed descriptors remain in error-cleanup ownership lists; a close-after-release fault plus FD
  reuse causes cleanup to close an unrelated descriptor.
- Native public login/cookies/password and production key-route ports now work, but the harness
  lacks surrounding production session/authorization middleware: anonymous ordinary export queues
  202. This is a proof-harness gap, not evidence that deployed production permits anonymous export.
- Unexpected fresh-restore failure deletes the generated native-auth destination in a `finally`
  cleanup. Original-source withholding is improved, but failed destinations must also be retained.

The same-clock settled-manager restart control passes without download, clock advance or pre-clean;
public final leaf lengths are 55/59/53/64. The existing publication primitive's internal temporary
leaf is 102; that does not change its 64-character final-leaf API limit. These are bounded generated
controls, not C07 completion or browser acceptance. Parent also requires an explicit compatibility
control for the composed default-disabled C07 service with legacy raw-passphrase restore: C07
authorization must not silently replace the existing C06 path's auth-disabled behavior.

The Owner sends a fresh normal continuation after the interruption. Retained lifecycle and UI
continuations are dispatched through native admission, without budget/model/config changes. After
the job review and parent replay finish, that same retained job lane is continued for the concrete
cleanup, native policy, failure-retention and compatibility corrections. Source ownership stays
disjoint; final integrated/native/browser reviews remain owed. The publication primitive is kept
stable through the job audit; its bounded complexity correction remains an A-owned follow-up.

### Lifecycle correction replay: 340 passing bodies, strict coverage still failing

The lifecycle continuation reports corrections for R2/R4/R5/R6/R7/R8, then terminates on the native
safety guard again. Parent preserves the 17 changed lifecycle paths and independently reruns all
20 owning suites, now including the previously omitted existing recovery-artifact suite:
**340/340 tests pass**, zero skips. Strict scoped coverage still exits nonzero at **94.83%
statements, 94.42% branches, 99.63% functions and 97.32% lines**. The production service remains
85.63/85.92/100/91.6 respectively. Its source is now
`2b2be012a6f18887f2eca47a1c26d6ef186eaa2f32be873d2f586e915c2aa0c6`; uncovered statement/branch
locations and source hashes are saved privately for focused continuation rather than blind reruns.

The publication primitive is independently byte-compared with the baseline and now matches exactly
(`b1b23c2ba078e7cae8dc6e2c130602cbfbdde7e9e3ebe25cac046d54db342629`), so the prior introduced
125-line growth is gone without raising a cap. A scoped independent correction re-review is
dispatched for the six reported behavioral repairs; those findings are not closed by the writer's
summary or passing bodies alone. The lifecycle scope remains paused/reserved while job and UI work
continue under the existing continuation. No safety counter, model policy or quality gate changes.

### Lifecycle review closed; integrated construction remains incomplete (2026-11-12)

Independent correction review and parent replay close **R2/R4/R5/R6/R7/R8** against lifecycle service
`2b2be012a6f18887f2eca47a1c26d6ef186eaa2f32be873d2f586e915c2aa0c6`. Parent verifies all 21 source
bindings and reruns the saved native probe command successfully: descriptors remain stable, absent
dormant roots retain alias refusal, foreign-model canonical recovery preserves purpose validation,
four fresh SQLite historical terminal replays are exact and effect-free, held consumers/verifier/
download prevent premature close, and 256 expired grants no longer exhaust future capacity.
The immutable publication primitive matches the baseline; no complexity allowance was raised.
These are six bounded finding closures, not full feature acceptance. The retained lifecycle writer
continues strict coverage through native admission without budget or model-policy changes. A new
parent-owned public-boundary test also passes **10/10**, with production code unchanged by that test.

Parent inspects the UI terminal artifacts and independently runs the exact nine-file Vitest command:
**135/135 pass**, zero failed files. The writer's real Local Auth browser journey passes on generated
data, but remains development evidence until job and lifecycle sources settle. Inspection finds a
material coexistence defect: the key-accounting warning path clears a simultaneous completion-
persistence fence. Correction, apply/refresh/reload controls and exact recovery-file encoding tests
are assigned back to the same designer. Independent rendered review covers phone, tablet and desktop
states before any Owner preview is presented; keyboard/accessibility evidence remains separate.

Official visual startup was blocked by four owned checkout directories inheriting group-write
permissions. Parent verifies those exact directories and changes only their modes from 0775 to 0755.
The same generated staging probe changes from `BACKUP_EXPORT_STAGING_UNSAFE` to success without
source, guard, storage-root or configuration changes. The composition regression passes **7/7**.
The official affected visual command subsequently reaches 12/17 tests before the outer tool timeout;
its passed Backup/Data Protection cases are partial evidence, not a completed visual command. Its
continuation receives adequate outer execution time without altering individual test deadlines.

The latest job acceptance passes **158/159 across seven suites**; the native workflow still fails
before recording cases. A direct generated worker diagnostic establishes a missing `safeFailureCode`
definition at module export (`ReferenceError`, zero stdout bytes). The failed reports and generated
roots remain intact. The retained job writer continues through native admission for that narrow
repair, two conditional-assertion hygiene findings and the previously recorded cleanup/native-policy
corrections. The independent primitive suite passes **7/7**; job correction re-review remains owed.

All changes remain isolated and uncommitted. Upstream advances independently; no rebase or integration
is performed beneath active writers. No full CI, commit, source delivery, deployment, live-key use,
production-root/configuration change or operational acceptance is inferred from these observations.

The lifecycle strict-coverage handoff is subsequently independently reproduced by the parent:
**364/364 tests across 22 suites, raw 100% statements, branches, functions and lines for all 13
collected production sources**. The private invocation records the complete original Jest policy,
explicit unchanged 100% thresholds, selected tests and source hashes; all source bytes remain unchanged
through the run. Current service SHA-256 is
`ccc82152b6689789b5a77b42f5a882c441d7feaf50374bdee22d9fc1699e2b91`. Coverage-driven production
simplifications are separately frozen and sent to the retained independent reviewer; passing coverage
alone does not approve deleted guards. Managed restore dataset-closure fencing receives a separate
test-only causal lane; a synthetic late-accounting exception does not substitute for that witness.

Parent auth/policy/composition acceptance passes **23/23 across six suites**. Independent static review
approves that bounded integration, inspecting the parent's execution evidence rather than claiming its
own execution. Six additional real-parser accessor-environment controls pass; the expanded wiring file
passes **9/9**, confirming getters are never invoked and configuration refuses safely. Review limitations
and real-primitive negative-test coverage remain explicit; this is not whole-feature review approval.

The independent rendered reviewer reaches the native permit-cap safety pause before approval. The
Owner explicitly chooses continuation, but native admission refuses the same retained resume because
the question-tool response is not a fresh external parent turn. No budget/model-policy reset,
replacement reviewer or repeated resume bypass is attempted. That runtime limitation remains a review
blocker while all independent authorized lanes continue; no unapproved Owner preview is presented.

### Rendered approval and two causal correction boundaries (2026-11-12)

A subsequent normal Owner **Continue** is accepted by native admission. The retained independent
observer reviews and approves all **19 static rendered baselines**, including narrow phone, tablet
and desktop states. Parent verifies 19 valid PNG artifacts and saves their hashes and dimensions;
this approves those renders, not keyboard operation, assistive-technology behavior or physical devices.
An independent interaction reviewer now owns only a private native-login keyboard/accessibility probe.

The warning-coexistence UI correction is parent-verified: **141/141 across nine files**. Apply, refresh,
reload, malformed completion markers and keyless completion replay preserve the applied result,
original archive identity/mode, both warnings and the completion pointer; the care refresh waits for
clean completion. Recovery-file BOM bytes hash exactly and invalid UTF-8 refuses before confirmation.
The writer completes the official affected two-file visual command: **17/17**, unchanged baselines,
with a passing retained last-run record. Its inventory reporter remains explicitly subset-only
(`12/29; complete:false`), not full visual-suite acceptance. JS measures **708,178/710,656 bytes** and
CSS **182,792/190,464 bytes**, with no budget changes. Final integrated browser proof remains owed.

Parent independently reproduces a new real closure defect with native authentication, the actual
C07 service/SQLite leases and an original branded C06 encrypted dataset. One healthy control passes;
two descriptor-close fault cases fail. Actual dataset/attempt closure reports `quiescent:false` and
the restore cleanup fence persists, but the managed decrypt lease records DONE rather than HOLD and
returns ready after restart. Before apply, preview wrongly returns success without accounting
uncertainty. After apply, the actual restored bytes and success remain correct, but the separate
key-accounting warning is absent from response/replay/status. Failed generated roots/reports are
preserved and the known held descriptor is released only after evidence capture. This causal native
witness is not replaced by a synthetic late-accounting exception. Correction is queued to the active
job owner's terminal handoff, with a narrow source-grounded integration advisory in parallel.

The lifecycle coverage-delta review finds one separate **P2** correction: removing the descriptor-v1
guard at the exported Owner material port allows a private recovery-file read before rejecting an
exact v2 binding. Parent reruns the immutable paired-source probe: previous code refuses before zero
material opens; current code refuses after one open; callbacks remain zero. The HTTP parser still
refuses v2 before verification/provider access, so this is not an HTTP authority bypass. The retained
lifecycle writer restores that per-effect preflight and adds a genuine public-port negative test.
Other reviewed simplifications and the six previously closed lifecycle findings remain accepted.

An orphaned generated visual server from the earlier timed-out run is positively identified by
same-UID ownership, this checkout, exact generated notes root and style-guide configuration, and
adoption by the user service manager. Parent sends graceful SIGTERM through its pinned process handle,
observes exit and verifies port 3303 is free. No forced signal, fixture deletion or production process
operation occurs. Repeated historical task notices are not treated as fresh work or budget resets.

The independent native keyboard probe then finds **F1 / P2**: cancelling fresh Owner confirmation
for either managed-key or recovery-file preview loses logical focus at 390, 768 and 1280 pixels.
Parent runs the exact private probe independently: **249/255 checks pass**, with exactly those six
failures, stable source hashes, zero browser errors and successful owned teardown. The trigger remains
disabled until asynchronous restore cleanup finishes, so immediate focus restoration is ignored and
focus falls to the page body. The same UI writer receives the bounded repair and public-controller
regression task; no warning, custody, acknowledgement or safety behavior is relaxed. Native setup,
password/ACK keyboard paths, accessible names/live roles and 13 actual storage-value canary scans pass.
The original browser smoke's storage check is separately strengthened to enumerate keys and `getItem`
values instead of coercing the Storage objects to strings; syntax passes, and final smoke remains owed.

The v1 preflight correction is independently verified against the exact previously reviewed material
source (`7466737be65fe858dc13e5b5fd52534767db983812189827229c9c7860348cac`). Parent's expanded
strict replay passes **365/365 across 22 suites, 100% in all four metrics**, with unchanged sources
during execution and the public v2 negative witness proving zero private opens/reads/callbacks.
This closes that narrow effect-order regression; subsequent closure-port changes need fresh evidence.
The internal settlement contract is now fixed: an optional server-created reader, privately bound to
the managed-decrypt context, supplies actual awaited closure facts to the trusted generic material
boundary. Its existing branded unsafe outcome reuses coordinator HOLD; original consumer error
identity and the separate fixed accounting-warning notification remain distinct. The lifecycle owner
implements that bounded port independently; job composition will connect it after its active lane's
terminal handoff. No browser authority, new config or lifecycle transaction model is introduced.

The focus repair reaches a real terminal handoff. Parent verifies its runtime/test hashes and reruns
the exact nine-file Vitest selection: **146/146 pass**. Parent also reruns the independent, unchanged
native keyboard probe: **exit 0, completed and passed, no failed checks**, with retained private report.
Restore confirmation no longer attempts focus while the initiating control is disabled; the staged
controller restores logical focus after settlement with generation, job, scope and disposal guards.
The independent reviewer receives the actual repair and parent evidence for F1 closure. Static
appearance/baselines remain unchanged; automated keyboard evidence still does not claim manual
screen-reader speech or physical-device acceptance. JS is **709,011/710,656 bytes**, budgets unchanged.

F1 subsequently receives independent bounded closure after actual source/test and unchanged-probe
evidence reconciliation: all 16 recorded identities match the stable green report. Native Preview
material cancellation is proved at all three widths; related Apply cancellation is source/controller
evidence, not a separately claimed native-browser path. Construction plan service and Settings
implementation steps are checked; integrated job qualification, final review and checkpoint remain.

The settlement-port implementation reaches terminal handoff and parent independently verifies
**372/372 tests across 23 suites, raw 100% in all four metrics across all 13 lifecycle sources**, with
unchanged bytes throughout execution. Parent also reruns the terminal job lane's exact nine-suite
selection: **184/184 pass**, including the native twelve-case workflow with P1–P6 and R3 true.
These are component handoffs, not a passing integrated closure-fence claim: the new server-only
settlement reader and warning notification still need connecting to actual restore attempts.
The job writer's broader seven-source strict-coverage claim is recorded separately from parent proof;
its exact selection and final integrated coverage remain owed. The parent closure test is not waived.

That narrow job-hook continuation encounters provider HTTP 499. Parent inspects the actual retained
source baseline, terminal diagnostic and correct-host native idle/error state, finding no active
generation or later fallback steps. The same retained session is continued through native admission;
its prior healthy work and evidence remain intact. No replacement writer, model-chain edit, budget
or cooldown reset is used. Independent review proceeds against a privately frozen pre-hook source
view, while the supported continuation owns only the restore integration and its focused tests.

Independent review of the frozen settlement capability and pre-hook job corrections completes.
Parent runs both saved probes with exact source bindings and reproduces the verdict: the new A
settlement boundary preserves DONE/HOLD/CLEAN_FAILURE, original consumer errors and warning ordering;
the six earlier B cleanup/authentication/failure-retention findings close. Immediate settled restart,
unknown-artifact retention, live-FD TTL protection, no unsafe ZIP classification, safe ancestry/FD
ownership, real surrounding native auth gates and failed destination preservation all pass. Baseline
and candidate retain identical auth-disabled plaintext/Arcadia scope outcomes, and real legacy C06
raw-passphrase preview makes zero C07 port calls. This review intentionally excludes the unwired hook.

Two bounded **P2** findings remain and are parent-reproduced. Managed staging applies its v4 job-ID
regex to public model/key identities, rejecting valid canonical v7 values admitted by the frozen
service contract. Job filename validation and canonical identity validation must remain separate,
with non-v4 receipt/restart controls. Separately, the generated profile's basename exclusions skip
misplaced known canaries under ordinary-job `backup-keys` and `recovery.json` lookalikes. This is a
verification gap, not an observed production leak; exact authorized secret-path exclusions and
lookalike-path negative controls are required. Both corrections are queued for the active job lane's
next terminal handoff rather than overlapping its restore-hook writer or weakening final evidence.

The settlement hook subsequently reaches terminal handoff. Parent inspects the actual restore
operation/test diff and independently reruns the eleven-suite integrated selection: **236/236 pass**,
including the untouched three-case native closure oracle. Before-apply close uncertainty retains the
managed HOLD across restart and returns fixed accounting uncertainty plus cleanup warning without
changing target bytes. After apply, HTTP 200, applied bytes, both warnings, keyless replay and GET
survive restart with the HOLD intact. A real encrypted consumer error plus descriptor-close fault
preserves its original HTTP classification alongside the separate cleanup/accounting warnings.
Current restore-operation SHA-256 is
`e3f3c9164c063f4c828a3e7e2b1a89afd80289d2205eb7cecc4aeca36019812d`.

Independent review receives that frozen final hook delta. The same job writer now owns only the two
remaining UUID/scanner corrections and their tests, without touching the reviewed hook, lifecycle
service or UI. Its broader seven-source coverage claim remains distinct from parent-run evidence
until the final literal selection is independently executed. The complete candidate's final native
profile/browser/controlled qualification and recoverable uncommitted checkpoint remain owed.

The final restore-hook delta then receives independent bounded approval against the exact operation,
operation-test and untouched closure-test hashes. Parent reconciles both native reports ending in
`1993970.json`: empty violations, actual HOLD after restart, expected target/applied bytes and both
warnings where required, with held descriptors released only after evidence capture. No redundant
native replay is required for unchanged evidence. The two UUID/scanner findings remain separate and
unapproved until their own correction handoff and review; no whole-C07 acceptance follows yet.

Final owner-test mapping exposes another old composition fixture without the newly mandatory explicit
Database/crypto ports. Parent reproduces `BACKUP_KEY_INVALID_CONFIGURATION`, supplies only the fixture's
declared ports and an explicit disabled environment, and asserts no storage or RNG work. The focused
composition set passes **16/16 across three suites**; production behavior is untouched. The final
strict inventory includes all **24** lifecycle, job, auth and composition sources. The profile CLI
remains a native entry executed by its real owning test, never a fabricated Jest test path.

The final UUID/scanner correction reaches terminal handoff with no hook, lifecycle or UI edits.
Parent verifies the exact source/test hashes and independently runs the twelve-suite integrated
selection: **248/248 pass**, including canonical UUID versions 1–8 receipt/restart controls, exact-path
scanner negatives and the unchanged real closure oracle. The writer finally supplies the literal
99-file scoped invocation and source/exit metadata; its seven-source 100% claim is not substituted
for parent verification. Independent re-review receives a frozen four-file correction view.

All writers are settled before parent verifies the prepared qualification worktree is clean and on
the same baseline, then copies the 94 changed/untracked source/test/docs/image files with exact
before/after hashes. Only its three enumerated owned source directories lose inherited group-write
permission; no application storage is adopted or guard changed. The qualification worktree now runs
the explicitly enumerated A/B/parent test union against all **24 strict production sources**, using
its own qualified toolset and unchanged 100% thresholds. This is focused construction qualification,
not the held full CI gate. Native browser/smoke, controlled readiness and checkpoint work remain.

The final independent UUID/scanner re-review closes both findings without reopening prior accepted
boundaries. Parent reruns its current-byte probe successfully: model/key versions 1–8 survive exact
receipt publication and same-clock restart, twelve malformed identities and v7 job IDs refuse;
nine misplaced-canary cases are caught while exact authorized private files pass. Unsafe modes,
hardlinks/symlinks and unsafe directories refuse; 513 entries and more than 64 MiB refuse, with the
oversized sparse file rejected before reading. The source-bound closure ledger records every reviewer
finding closed with exact 13-A/seven-B identities and provenance for reused proof. This closes review
findings, never persistent storage HOLDs, full CI, operational authority or whole-feature acceptance.

### Final qualification, explicit policy decision and remaining refresh (2026-11-12)

The first qualified combined Node run executes all selected cases successfully but fails one branch
counter: **2,263 passing tests, three existing conditional native-engine tests skipped**, and 99.97%
branches across 24 sources. The only missing arm is an old diagnostic crypto fallback that cannot be
reached after the newly mandatory injected crypto validation. Parent removes that implicit fallback,
asserts forwarding of the exact injected provider, and obtains independent approval of the ordering
and closed public composition. The next qualified run passes **131 suites, 2,263 tests, all 24 sources
at raw 100% statements, branches, functions and lines**; source/test bytes remain unchanged during it.
The three skips require `BW_C20_TEST_ENGINE_DIR`, are disclosed rather than passed, and do not replace
the new authenticated C07 native recovery proof.

Qualified build/bundle, one real Owner browser workflow and all **17 affected official visual tests**
also pass; generated/runtime bytes are unchanged. The visual inventory remains an explicitly partial
command report (12/29 cases), not the full visual release gate. Effective lint catches no undefined
identifiers across 22 selected Node tests/30 helper files, and the same explicit engine separately
checks the visual inventory and its unchanged reporter. That reporter's JSON fixture import remains
unsupported by the diagnostic helper-graph resolver; no pipeline policy is broadened to hide it.
Neutral explicit `.js` imports/data-fixture reads are separately regression-tested.

The untracked owner-workflow test had grown past the soft-size cap. It is split into focused entries
and shared per-window fixtures without removing cases or assertions: test titles and 394 AST assertion
calls are preserved. Parent's qualified focused selection, including the changed draft-policy and
live-restore-draft tests, passes. All 71 changed code files subsequently have zero size warnings,
complexity or architecture violations; hygiene, baseline freeze and coverage-ignore checks pass.

Broader frontend qualification then exposes one obsolete global zero-password-control assertion:
3,682 tests pass and one fails. Account dialogs must retain their template-only credential policy,
while the explicitly authorized C07 Owner/archive fields require an exact purpose-bound allowlist.
The designer makes that scoped correction and resolves a generic-container ARIA-label error. The
remaining HTML rule rejects the archive passphrase's truthful non-credential `autocomplete="off"`.
The Owner explicitly chooses **Allow one-element exception**: preserve password masking/off only
for that archive field, document the reason and test that credential-field validation remains intact.
No misleading current/new-password token, global rule suppression or operational authority is granted.
The designer is implementing that narrow policy and regression before fresh HTML/frontend checks.

The actual dead-code gate also identifies unused re-exports and the dynamically spawned worker's
missing entry declaration. Cleanup removes only unconsumed export metadata/imports, preserves internal
TTL/selection logic and all service ports, and declares exactly that real CLI worker. Parent verifies
**zero findings with zero baseline entries**, plus **44/44 focused behavior tests**. Independent review
confirms mechanical equivalence, no removed repository consumers and unchanged worker/recovery code.
No baseline, broad ignore or wildcard-entry waiver is introduced. Exact final evidence will be
refreshed after all remaining static/markup changes settle.

The first controlled-ready diagnostic refused during source capture because the copied candidate
was not staged, as the supported capture contract requires. Only the isolated qualification copy is
then fully staged under the plan's explicit uncommitted/staged boundary; the original checkout and
its index remain untouched, and no commit or full CI is run. Readiness must be retried on the final
staged copy, with actual impact/selection and any diagnostic limitations disclosed.

The authorized archive-field exception reaches terminal handoff and independent bounded approval.
Parent verifies the exact markup/test identities, **14 focused frontend files / 212 passing tests**,
and actual HTML CLI exit 0. The regression counts every rule-specific disable comment, requires the
sole authorized next element, validates served HTML with the real config, removes the exception to
recover its exact finding, and injects another invalid credential field to prove the rule still fires.
All three account dialogs and password-template lifecycle policies remain enforced. No global/file-wide
validator override, runtime controller or CSS change is introduced.

Final static commands pass for HTML, CSS, dead code, hygiene, baseline freeze, coverage ignores,
architecture, complexity, documentation, design and generated-HTML drift. Effective lint covers all
changed runtime sources and relevant Node/browser test sources; the existing helper-graph JSON limit
is separately disclosed, not hidden. One existing account-test soft-size warning remains at 1,186
lines versus 1,184 at HEAD, below the unchanged 1,200 hard cap; no new soft-cap crossing or baseline
entry is introduced. Test splitting closes the new owner-workflow size warning without losing cases.

All writers are now terminal. Parent synchronizes and stages the complete 99-file qualification copy,
leaving the original index unstaged. The frozen candidate tree is
`dba1fac811dff24560fa4d0fc3246396d03e6331`. A serial focused qualification refresh records literal
commands, all tracked source hashes, strict 24-source Node coverage, full frontend coverage at its
unchanged thresholds, build/bundle, native Owner smoke, the affected official visual command, native
keyboard checks and the unchanged controlled-ready diagnostic. This remains construction evidence,
never the held full CI gate, a commit, source publication, real-key custody or activation approval.

The frozen serial refresh completes with every tracked source unchanged. Latest exact-source evidence
passes **2,263 Node tests / 24 strict sources at raw 100%**, with the three disclosed existing engine
conditionals skipped; **3,684 frontend tests across 204 files**, including unchanged full coverage
thresholds, pass with zero skips. Build/bundle, all **17 affected official visuals** and the path-rebound
qualified **255-check native keyboard probe** pass. Rebinding changes only private probe repository /
scratch constants, not assertions or deadlines; original proof remains intact.

Two boundaries are not passed. The Owner smoke leaves the K2 publish confirmation busy after its
default five-second visibility expectation. Sanitized trace inspection shows fresh confirmation 200,
create-rotation revision 6/status ready, then a pending operations request aborted by failed-test
teardown; no error/custody/success is invented. The retained UI specialist investigates actual async
completion versus provider/IO delay or cancellation, preserving deadlines and failed evidence instead
of blindly retrying. Previous passing smoke evidence remains historical, not a latest-source pass.

Controlled-ready refuses **before capture** because the global heavy-run lease is actively held by a
live Node process in another worktree. Parent verifies its PID/start identity and owned lease metadata
without publishing the ownership token, changing the lock or interrupting that process. This partial
external block does not halt the independent smoke investigation. Readiness can be retried only after
authoritative admission is clear; no cohort override, reclamation, forced green or full-CI authority
is inferred from the other successful focused checks.

### Test-only smoke sequencing and complete failure retention (2026-11-12)

The focused diagnosis distinguishes test ordering from a service-wide latency guarantee. Publication
now waits for its exact `EXPORT_RECOVERY` response, verifies action/revision metadata and HTTP success,
then keeps the existing confirmation-hidden assertion. After login, the test waits for the existing
app-shell splash readiness state before changing pages. The 45-second test deadline, browser-error
assertion and storage canaries are unchanged; no production runtime is changed. Historical pending
publication and aborted-registry-fetch failures remain failed evidence, not retroactive passes.

Complete failure retention requires both the delivery/custody fixture and the separate source
keystore/lifecycle fixture. The shared helper now reuses the actual application lifecycle shutdown,
retains on failed/unknown settlement, and permits ordinary source removal only after confirmed drain
and parent finalization. C07 cleanup uses final Playwright status in `afterEach`. Parent corrects an
ACK-order race by registering the finalization waiter before announcing cleanup readiness. Existing
8/10/20-second fixture budgets and the 45-second smoke deadline remain unchanged.

Parent runs the staged 102-path qualification candidate
`25816a46a92d16f47ae08359833b688a7978bab9`: **4/4 real-child retention controls**, **1/1 native Owner
smoke in 20.3 seconds**, and **255/255 keyboard checks** pass, with all 4,007 tracked source hashes
unchanged. Actual success cleanup removes both roots only after drain; the source protected-key and
lifecycle roots are present beforehand. Injected failed/unknown outcomes retain private source roots.
Parent also verifies the earlier real post-workflow assertion-failure source/custody roots are still
private and intact. Earlier failed/interim-timeout roots erased by the old cleanup cannot be restored;
their retained logs/traces are not represented as preserved source fixtures.

Independent review is not yet closed: it identifies a late `afterEach` timeout between the cached
retention decision and the parent's finalization ACK. A final current-status check is still required
before authorizing source removal; the four passing controls do not prove that ordering. Separately,
a fresh read-only controlled-tool capture reports digests different from the earlier qualification
manifest. Counts alone do not prove identity, so provenance is being reconciled before checkpoint
claims. No tools, environment policy, dependencies, budgets or gate configuration are changed.

Readiness briefly becomes authoritatively clear after the other live owner ends. The unchanged
supported retry then refuses before capture with **heavy-run-ownership-unknown**: its recorded new
owner process is absent. A checkpoint-time read-only check confirms the same unknown lease. It is
neither removed nor reclaimed. This remains an external prerequisite, not a feature pass or permission
to run full CI. Private commands, hashes, dispositions and failed evidence remain available for the
eventual explicitly provisional checkpoint; full CI, commit and all source/operational delivery stay held.

Tool-digest diagnosis then closes without altering the installed tree. Read-only inspection identifies
two newly added empty dependency-cache directories. Parent repeats the complete tool/native/dependency
fingerprint with an in-memory filesystem view differing only by omission of that empty cache subtree;
**both original digests match exactly**. This binds the difference to empty directory structure rather
than executable/package bytes or modes. The real current digests remain different and are recorded as
such. The projection is diagnostic only: no on-disk deletion/chmod, gate exclusion, preparation,
readiness run or receipt uses it. Reused focused behavioral evidence is not promoted to an exact
full-gate receipt; any subsequently authorized full gate must fingerprint the actual current tree.

### Reviewed provisional construction checkpoint; readiness blocked (2026-11-12)

The final test-only correction evaluates an operation-local preservation predicate synchronously
immediately before the parent's finalization ACK. C07 reads current test status at that boundary.
Only explicit `false` permits deletion; unknown/nonboolean/throwing decisions retain, and explicit
retention remains sticky. The existing actual lifecycle shutdown, ACK registration order and all
deadlines are unchanged. Independent rereview **closes P2 with no material residual** against the
exact final four-path identities. Prior production/security/UI review closures remain in force.

Parent separately replays the final nine real-child controls, then executes the qualified candidate
`7f2e0ac84fa3ea8b75fab85911646a549c370400`: **9/9 retention tests**, **1/1 Owner workflow smoke in
17.4 seconds**, and **255/255 keyboard checks** pass. All 4,007 tracked source hashes are unchanged
during this run. Actual late-status and uncertain-predicate roots remain private; explicit-false
success and the drained C07 source/custody roots are removed as authorized. The smoke confirms both
source key/lifecycle roots existed before cleanup. This is a deterministic status-before-ACK witness,
not an invented physical device, real custody or service-wide latency test.

Focused syntax, effective Node/browser lint, size, complexity and architecture pass for all four
test-infrastructure paths. The actual smoke/spec hygiene checks pass. An extra all-helper diagnostic
still reports the same two pre-existing fixed-timeout wrappers; the expressions and 20/10-second
budgets remain unchanged, with no exemptions added. The official selected-source helper graph's JSON
limitation remains separately disclosed. These pipeline findings are follow-ups, not a feature-scope
tooling rewrite or a waiver of future full-gate checks.

Hash comparison verifies that only those four test paths and project evidence documents differ from
the frozen strict/frontend/build/visual candidate. Production source bytes are unchanged, so its
2,263-test strict/backend, 3,684-test frontend, build and affected-visual evidence is reused within
its original focused scope. An unmodified read-only full tool capture after the final tests confirms
the actual current dependency/tool digests are stable. The empty-cache directory delta remains
explicit; no diagnostic projection is used as gate evidence.

The original checkout remains uncommitted with its index unstaged. The isolated qualification copy
is staged only. Private preservation contains the complete 102-path binary patch and source archive,
source/mode/tool/evidence manifests, canonical plan and execution handoff. Patch replay through an
alternate index must reproduce the exact final staged tree, and every archive member is hash-checked.
Documentation-only closeout follows the validated code tree above; the private manifest records the
final complete tree rather than claiming the earlier tree includes later evidence text.

Construction remains **provisional, not controlled-ready or whole-C07 acceptance**. The final
checkpoint observation still reports the unknown heavy-run owner after its recorded process exited.
The supported readiness retry already refused before capture; no rerun is attempted while admission
is unknown, and the lease remains untouched. Plan step 5 therefore stays incomplete; step 6 records
the reproducible reviewed provisional checkpoint. The smallest remaining external action is an
ownership-proven recovery/release of that validation lease, followed by the unchanged readiness
diagnostic. No token, lock, budget or reservation is reset here.

Both dirty/unmerged worktrees, the required qualified toolset and failed/uncertain evidence remain;
none is eligible for merged-worktree cleanup. This session never changes the primary checkout. A
later read-only observation finds it clean on master following concurrent work, not the kickoff's
unrelated staged UI/Trends state; C07 neither imports nor recreates that other lane. No final commit,
full CI, push/PR/merge, source delivery, deployment/image release, live key/data operation, production
configuration or activation occurred. Broader Blue Whale and operational holds remain unchanged.

### Read-only readiness follow-up: live external CI owner (2026-11-12)

After the provisional checkpoint, an independent read-only investigation finds that the shared lease
now belongs to a live full-CI invocation in another lane, rather than the earlier absent owner.
Parent repeats the native admission query: **active**. Source inspection confirms there is no
supported cross-process stale-lease recovery CLI: the release capability is private to the acquiring
invocation and its normal cleanup. No deletion, token use, termination or policy change is attempted.

A single bounded Linux process-exit event wait observes that exact live owner without polling or
signalling it. The 600-second wait ends at **2026-11-12 19:30:11 UTC** with admission still **active**.
The wait is complete, not an ongoing monitor; no repeated watcher or recurring model turn is started.
Controlled readiness has not been retried under active admission, and this lane has not started full
CI. The smallest next action is the other owning run's normal cleanup, followed by one fresh admission
query and the unchanged readiness diagnostic if clear. If cleanup leaves unknown ownership again,
that requires a separately explicit ownership-proven recovery decision. The reviewed source and all
focused test evidence are unchanged; the checkpoint is refreshed only for this truthful blocker record.

### Controlled diagnostic exercised; baseline validator boundary requires Owner scope decision (2026-11-12)

A fresh native query eventually reports clear admission with no lease. Parent runs the unchanged
dynamic-selection `delivery ready` diagnostic on staged tree
`9d633b62777e92810e31459b43ce36d4259d7a04`, without a fixed cohort or a full-CI invocation. It exits
**1 / DIAGNOSTIC_CHECKS_FAILED** after capture, execution, verification, recapture and cleanup.
The recorded result has one failed selected-test source-lint check and **12 commands not started**.
The selected Node/HTTP/child tests and subsequent browser commands therefore did not execute in
this diagnostic. Earlier focused C07 runtime evidence remains separate, not substituted for it.

Actual selection is mixed delivery/docs/UI, **58 Node test files**, `impactAssessed:false`, with
Python omitted and `fullRun:false`, `authority:false`, `fullGateRequired:true`. Parent corrects an
earlier overstatement: public `readyResult` always projects **`ready:false`**; obtaining `ready:true`
is not an acceptance criterion in the plan or this API. This command supplies selected diagnostic
evidence, not full-gate authority. Even passing lint would not make this unassessed-impact profile
an assessed success. Neither that classification nor the recorded failure is changed here.

Exact source-lint replay first rejects the visual reporter's legitimate JSON registry import.
Parent changes only that module-level import to read and parse the same fixed JSON as data, still
once per reporter-module evaluation. Inventory and runtime reporter regressions pass **2 suites /
40 tests**. Independent review approves the one-line correction at
`f2a9736da18ddc1b445a3a52073b8649fa53b208d841efc7a909f2442562bfdd`, finding no changed predicates,
inventory requirements or observed reliance on shared JSON-module object identity. It is not a
general checker repair, and no older controlled-run fingerprint is claimed to cover the new helper.

The corrected helper graph then reaches **85 sources** and reports **26 `no-undef` diagnostics**
for browser globals inside unchanged Playwright browser callbacks in the Trends loading helper.
Independent review verifies the helper and all three relevant checker modules are byte-identical
at the construction baseline, candidate and current upstream reference. The helper is included by
a genuine static import, not a fictitious copy edge. Node/Jest-only lint globals misclassify
`window`, `document` and `getComputedStyle` inside browser-executed callbacks. Fetching or rebasing
does not provide an existing fix for these bytes.

The compatibility-patch chain stops here. No browser code is rewritten to appease the checker; no
global allowance, ignore, helper omission, fixed cohort, impact reclassification or lint weakening
is introduced. Both failed diagnostic and corrected replay remain retained. Repairing the validator
is a separate Owner scope decision and, if authorized, requires focused positive/negative controls
that preserve `no-undef`, Node scope, helper closure and dynamic selection. Until then C07 remains
at its reviewed uncommitted checkpoint with this tooling blocker documented. The Owner expressly
reaffirms the pause **before full CI**; no authorization to run it is inferred from readiness questions.

## C20-Fa first complete gate failed; focused corrections isolated (2026-11-10)

The exact full gate on head `89fc03421af0c7aac66799ce3e0ec46802246310`, tree
`887f0a4ef30c428cb0a13a393fe9425c95c8735c`, terminates **failed** as run
`82a844a1-6437-4d32-a72a-b0d4e23b42e6`. Its Node corpus reports **21,417 passing, two failing and 36
skipped tests**; this is not full acceptance or a coverage receipt. The eight canonical browser/visual
commands did not start. Authoritative terminal status reports no live owner and certain cleanup.
All failed evidence is retained; no source operation, PR/merge or deployment was attempted.

The Fa named-writer control observed actual child `CLOSE` with `SIGTERM` rather than the required
graceful exit. Its bootstrap currently publishes `READY` before registering termination handlers;
the bounded test-only lane owns readiness-order correction and a deterministic real-child witness,
not relaxed close assertions, sleeps, retries or operational deadlines. Core source-session launch
spawns Node directly, so this is not an unexamined flock-parent signal assumption.

The unchanged auth-audit invitation-history integration exceeded its implicit five-second Jest
framework default. Its real in-process server/Supertest/auth/persistence sequence includes multiple
invitation operations; retained request timings include 1,419 ms and 2,684 ms issue calls. Read-only
classification maps that declaration to the existing **15-second integration** budget, not the
30-second spawned cold-server class. Parent adds only that explicit per-test argument, preserving
every body, setup, response/audit assertion and production latency/expiry/operation limit; no global
timeout, policy allowlist or baseline exemption is introduced. Focused acceptance and independent
review must close both corrections before another complete run.

The Owner suggested refreshing upstream again. Parent fetched immediately while preserving the live
writer's paths; remote and local `origin/master` still equal `d467b62bad661e0962cd23f14693c35fb6aa0d38`.
No nonexistent newer improvement was claimed and no rebase was performed beneath active edits.
Source delivery remains authorized after genuine passing qualification; no deployment/activation,
numeric-envelope acceptance or broader Blue Whale milestone authority is inferred from this failure.

Parent's auth-only replay passes **10/10 tests**, strict hygiene is clean and independent review
approves the exact one-line 15-second framework argument, with the original body byte-for-byte
preserved. The Fa correction registers both termination handlers and holds a referenced keepalive
before publishing a bounded structured readiness witness. The real-child control checks those
states, child liveness and busy source admission, then requires actual `CLOSE` with **code 0 / no
signal** before reacquisition. No close assertion, operation budget or writer deadline is relaxed.

Explicit helper hygiene also surfaced two event/deadline Promise patterns outside the default
test-file selection. Native event/abort-signal waits replace them with one total readiness deadline,
bounded buffering and listener disposal. A pinned-Node API probe caught an invalid zero low-water
mark before native qualification; parent uses the accepted value one and adds a direct fragmented
READY-reader/disposal control. The corrected composed replay passes **38 tests across four suites,
zero skips**, and the real graceful-close/source-reacquisition case passes **three bounded selected
repetitions**. Filtered cases in those repetitions are disclosed rather than counted as corpus passes.
Effective Fa lint, strict worker/profile/auth hygiene and explicit size/complexity checks pass.
Independent Fa lifecycle review, refreshed source-bound native proof and controlled integration remain
required before the next complete gate. The original failed run is retained without retroactive
acceptance, and no broad CI reporting change is bundled into these bounded corrections.

Independent Fa review approves the settled readiness/lifecycle delta for renewed proof. Parent's
fresh actual profile exits zero with report SHA-256
`a72769212b57ae1fe826154399272e6317a67983e6733ec76292620afec86ff6` and verified 415-entry source graph
`083ba2363a9b051d51e85225c4d2e48e5ebe2c0f96a781be81aaa434036a0796`. Its readiness witness reports exactly
one handler per termination signal, a referenced keepalive and held shared lease. Both workload
captures and all storage/source/sentinel/point-preservation cases pass; normal worker close,
quiescent group and certain successful cleanup verify. Observed worker duration is 38,276.860 ms.
This is refreshed generated-native component proof, not a retroactive full-gate receipt.

A brief location reload interrupted only the parent's inspection command; the source worktree and
successful native result were preserved and reconciled without rerunning that completed profile.
Upstream subsequently advanced to `1be1c79a` (PR #1059), a documentation-only CI delivery closeout.
Parent preserves the corrected source checkpoint before rebasing that latest metadata; no gate,
application, dependency or measured Fa source changed upstream. Full gate two will consume the
integrated exact candidate. Deployment, activation and the broader operational holds remain excluded.

The subsequent controlled cohort found a **different** inherited Auth declaration: its first
unauthenticated-route case observed 16,041 ms whole-case duration, including cold in-process
`require('../server')`; the already-repaired invitation-history case passed. Independent review
matched the actual `server-invitations` precedent, which also bootstraps in process, and approves
**30 seconds only for that first cold-server declaration**. Invitation history remains 15 seconds;
all other declarations, bodies, mocks, assertions and product/operation deadlines remain unchanged.
No spawn-only heuristic, global timeout, classifier edit or exemption is used to justify it.

After the single-declaration correction, the controlled Jest child completes with exit zero and no
reported failed cases. The diagnostic remains explicitly nonpassing at its generic inventory/impact
boundary (850 observations, 500 retained; `native-inventory-invalid`, helper impact unassessed).
Its source failure is not hidden or promoted to complete readiness. Parent freezes this repaired
candidate for a fresh complete gate covering the full corpus, coverage and every canonical late
browser/visual command. Full gate one remains failed, not partly reused as an acceptance receipt.

## C20-Fa latest-CI integration and source delivery authorized (2026-11-10)

The Owner subsequently instructed integration with the latest CI improvements and source merge,
explicitly with **no deployment**. This supersedes the earlier stop-before-full-gate and local-only
publication boundary for this C20-Fa source slice. It authorizes the required current exact-candidate
full local gate, exact-head independent review, supported push/PR/merge, merged-source verification,
tracker closeout and safe owned cleanup. It does not activate archives, deploy an image, grant
private/live-data access, accept numeric operating limits, complete C20:F or dispatch C20-Fb.

Parent fetched and cleanly rebased the unpublished local checkpoint onto
`d467b62b` (PR #1058), incorporating the reviewed CI timing, resource admission and supported cohort
diagnostics. The rebased source checkpoint is `7a7be792`; no feature implementation conflict or
unrelated user edit was discarded. All **159 repository paths** in the retained generated-native
execution graph still match their recorded hashes, so that bounded proof is preserved within its
original measurement scope rather than rerun merely for commit-ID changes. The new timeout-hygiene
checker independently accepts all three Fa test files. Those are integration preflights, not a
full-gate receipt or source publication.

Read-only doctor found the expected missing worktree-private toolset, unprepared generated hooks and
system-discovery refusal of user-local optional lint binaries. Resource observations identify SSD
storage and sufficient blocks/inodes, while quota visibility remains unknown rather than unlimited.
Parent supplies exclusively owned copies of the retained pinned Node archive and optional verified
lint executables to supported worktree-private preparation; no borrowed dependencies are promoted to
full proof, no original permissions/configuration are altered, and no lock or resource guard is
bypassed. Ordinary validation retains the documented mask and shared heavy-run admission.

Private toolset preparation completed successfully. Supported hook preparation initially refused
group-writable paths inherited when this owned checkout was created/rebased. Parent removed write
bits only from enumerated owned hook-entry paths and worktree-private Git metadata, then supported
preparation verified the generated hooks. Shared repository configuration, user initializers, other
worktrees and tracked file bytes were not changed. Doctor now reports every prerequisite/hook/toolset
ready, with an explicit conditional resource observation for unknown quota rather than a strict
capacity guarantee.

The first readiness invocation could not load `acorn` in the allowlisted origin worker before
snapshot creation. Parent reproduced that module-load failure and used an ignored link to this
worktree's own qualified dependency tree; controlled snapshots still copy and independently verify
that private tree, not borrowed checkout dependencies. This origin-dependency compatibility gap is
retained as a pipeline follow-up, not hidden by a loader override or a weakened qualification.

The controlled readiness replay then caught three new legacy-name literals in the Fa fixtures at
`check-evergreen-rename`; no Node diagnostic or full gate acceptance followed. Real backup and
continuity wire values now reference the existing schema constant, and the synthetic report uses a
neutral fixture label. No rename inventory/baseline exception or protocol value change was introduced.
Parent's corrected rename check and **27/27 focused tests** pass. Because fixture source/content
changed, a fresh actual generated profile was run with the independently prepared private inputs,
rather than rebinding the old receipt. It exits zero with report SHA-256
`30253804958d0f5cc6778cd2c09150b023137547c5a4a5f7b1d89fa9daf67c37` and verified 415-entry source graph
`04930b840d27219133cf05b90b87278c5cf0563ec6081a80a5791a0678d0d5b2`. Both 32/4,096-reading captures,
the intended real storage refusal, prior-point preservation, source/sentinel integrity and certain
group/resource settlement verify. The worker window is 37,441.162 ms; positive captures are
11,631.295/12,696.147 ms and coherent-cut ports 360.798/1,331.616 ms. These remain bounded generated
observations, not accepted production operating limits.

Task-aware readiness classifies generic test-helper/profile paths as unassessed. Parent does not
override that safeguard or represent a partial selection as complete readiness: selected controlled
checks remain diagnostic and the complete exact-candidate full gate is still required for delivery.

Controlled Babel readiness exposed one Fa report-serialization fixture assertion that assumed the
SQLite identity always had a package-qualified label. Isolated snapshots copy dependencies inside
the repository, where the collector intentionally emits repository-relative identities instead.
Parent now checks the actual canonical binding and its bytes, not one legal spelling. The original
graph collection and strict collector predicates remain unchanged. An earlier bounded-graph fixture
hypothesis did not resolve the case and was reverted; a standalone focused-wrapper pass was not
misrepresented as controlled instrumentation proof.

After that correction, the controlled Jest child exits zero and the Fa failure disappears. The
diagnostic still refuses complete readiness: its generic native inventory is invalid/incomplete
(839 observations, 500 retained in the broad projection), and helper/profile impact remains
unassessed. Parent retains that nonpassing result and does not waive it or call it full acceptance.
The authoritative full Node corpus/coverage and all other required commands must instead succeed
through the current complete gate; passive/bounded diagnostic projections do not replace them.

Because the declared source set changed, parent refreshed actual native proof again with the final
test assertions and private qualified inputs. It exits zero with report SHA-256
`65b509efa164530d2258095c9487972643d3ec12a642f2aec6703f0004464ed4` and verified 415-entry graph
`1c90f3a7a31f56074c6723cfcd2ce3aad05d22d10eeb1b827f36f91092457ad6`. Both workload captures and every
failure/source/sentinel/point-preservation assertion pass; the worker closes normally, the owned
group is quiescent and successful resource/root cleanup settles. Its observed window is 38,748.786 ms
and reported worker RSS 243,347,456 bytes, with the original measurement limitations unchanged.
No complete full-gate receipt, exact-head delivery approval or remote effect is inferred from this
preflight record. The complete candidate, including lifecycle documentation, is frozen for full
qualification and subsequent attributable source delivery; deployment remains explicitly excluded.

The cumulative source diff remains the eighteen owned test/profile/documentation paths. No application
release reservation, image build/publication, deployment, operational export/restore, key/trust work,
scheduling, retention/GC, C09 destination qualification or public cutover is part of this source delivery.
The primary checkout's loading-splash edit and every unrelated worktree remain preserved. Actual gate,
review, PR/merge and cleanup identities will be recorded only after they exist.

## C20-Fa generated native qualification passes; full gate held (2026-11-10)

After the reviewed fault-only correction, parent independently passes **27/27 focused tests across
three suites with zero skips**, effective Node/Jest lint, strict hygiene, explicit new-file
size/complexity and zero-finding Knip. The storage helper targets the owned `snapshots` publication
directory and refuses unsettled or replaced-directory restoration. Parent removed a duplicated helper
input-list entry; the preloaded native-binding implementation and all other settled worker behavior
remain intact. Independent review approves the narrow correction for a fresh generated attempt.

The second actual CLI profile exits **0** with report SHA-256
`84e7baf238cc7b7b4bfae8621d7a57967c505bce912d55d7b1398ee90ab761de`. Its verified **415-entry** bounded
source graph has SHA-256 `5fed824664ba91a02894d86941b986ce001463cd7e4f926acd8354a45284442e`.
Parent independently compares every declared candidate-code hash and resolved Node/Restic hash,
checks mode-0600 report ownership and scans for credential/private-path canaries. Before/after source
binding, actual typed fixture content, runtime/engine identities and the SQLite binding verify.
Qualified Node remains 22.22.1 and the existing Restic 0.19.1 pin remains unchanged.

Both baseline and larger captures return verified points for **two terrariums, two sensor identities,
four revisions, 34 application files and two media files**, preserving respectively 32 and 4,096
physical sensor readings and the independent byte-sensitive source expectations. Writer-busy,
new-launch fencing, cancellation and low-scratch cases reach their intended refusal boundaries.
The real storage fault now returns `ERR_RESTIC_EXIT_NONZERO` and **no complete point**: app snapshot
delta is one, media delta zero, and the previous point's two native snapshots and manifest remain
readable. Permissions restore after settlement. No automatic GC command is issued, and the complete
six-case GC observation totals zero. Every case preserves source evidence and the foreign sentinel.

### Observed local generated profile

| Observation | Baseline: 32 readings | Larger: 4,096 readings |
| --- | ---: | ---: |
| Complete positive capture, ms | 11,975.217 | 13,760.351 |
| Coherent source-cut port including acquisition/release, ms | 488.749 | 2,056.016 |
| Exclusive callback including test-only verifier, ms | 475.672 | 2,044.562 |
| Actual application dataset staging, ms | 468.602 | 1,956.208 |
| Test-only verifier under the cut, ms | 6.268 | 88.154 |
| Sampled scratch file-length high-water, bytes | 889,474 | 12,572,932 |
| Logical owned-allocation peak, bytes | 1,074,462,720 | 1,076,322,304 |
| Two private SQLite copy sizes combined, bytes | 1,441,792 | 5,160,960 |
| Restic logical data added, bytes | 219,647 | 6,303,770 |
| Restic packed data added, bytes | 35,313 | 357,663 |

The complete worker window is **40,053.774 ms**, including setup, faults and verification. Its reported
kernel high-water at the final pre-serialization observation is **238,039,040 RSS bytes**; the
independent supervisor observes **238,419,968 bytes** across 998 samples, including later output work.
Neither is whole-server/process-tree memory, and sampled observation is not an exact final lifetime
peak; Restic-descendant RSS remains unmeasured. Controlled synthetic writer settlement takes **5.243 ms**,
not an operational host shutdown qualification. Scratch observations are sampled regular-file lengths,
not exact peaks, allocated blocks or physical I/O. Logical source reads/writes and both private-copy
roles remain separately recorded in the private report; no native SQLite or Restic-child physical-I/O
claim is inferred. The source cut includes the explicitly measured test verifier overhead.

The owned worker closes normally, the independently observed process group is quiescent with zero
survivors, resource closure settles and the successful owned run root is removed. Parent verifies
the supplied fixture root is empty. Attempt one's failed root/report remain unchanged; its failure
is not retroactively promoted to a pass. These are local Linux x64/ext4 SSD generated-data results,
not target Pi/NAS, private production history, universal scaling, C20-Fb or full F/I qualification.

### Proposed follow-on repeat-qualification limits, not enabled policy

For exactly this pinned local workload family, propose **30 seconds per positive capture**, **5
seconds for the coherent-cut port including verifier overhead**, and **384 MiB for worker-lifetime
RSS** as initial repeat-qualification investigation thresholds. A **32 MiB sampled-scratch** trigger
is observational only, never a proof/admission bound on a true peak. These proposals leave the
existing 120-second operation, 2 GiB logical temporary-allocation and payload/private-snapshot caps
unchanged. They are not installed/enforced, not Owner-accepted, not physical storage reservations and
not production safety limits. One successful local run at two sizes cannot establish repeatability,
growth bounds, whole-host headroom or an acceptable acquisition interruption. Production envelope
acceptance requires target-specific evidence and explicit Owner agreement; no such permission is
inferred from this card.

Independent final read-only review approves the bounded local checkpoint with **no material must-fix
or evidence overclaim** after inspecting the actual report, all fifteen candidate-code identities,
focused results, failure/settlement evidence and this measurement/limits interpretation. Parent
finalizes only lifecycle documentation/index after that approval; measured code and tool inputs are
unchanged. Git history identifies the resulting requested local commit. This remains local
construction only; no
full-gate receipt, source publication/merge, application release, deployment, archive activation,
private-data operation or completed C20:F is claimed. Stop before the full release gate as instructed;
all unrelated operational, C20-Fb, numeric-acceptance and downstream dependencies remain held.

## C20-Fa first native attempt failed truthfully; storage-fault target correction (2026-11-10)

The actual generated CLI profile exited **1**, reporting `C20_FA_STORAGE_FAULT_UNOBSERVED`. Its
private report SHA-256 is `08627c24ab0100afd50b1ea01db7c87fda42a10b74fdb58c87a86196470a43e6`.
Parent inspected the report: the 414-entry source closure verifies, actual engine/Node inputs bind,
the worker closes normally, the owned process group is quiescent with no survivors, and owned handle
cleanup settles. The failed run root and report remain retained. This is a failure, not native Fa
acceptance or an excuse to weaken its assertions.

Live-writer refusal, the baseline 32-reading capture, cancellation and low-scratch refusal reached
their intended boundaries with unchanged source evidence. The storage-failure case incorrectly
returned a complete point: chmod on the repository's top directory does not deny writes through its
already-existing writable subdirectories. The profile correctly rejected that observation, leaving
the overall corpus incomplete and its total GC observation null rather than claiming success.

The same terminal source specialist now owns only a bounded capture-helper correction and a new
storage-fault test: deny publication at the verified owned repository write leaf after source-cut
release, restore only that same owned identity after settlement, and retain prior-point/no-false-point
assertions. No exporter, runtime engine, quota, timeout, production configuration or gate change is
admitted. Parent will independently run the corrected focused control and a fresh complete generated
profile; old failed evidence is not overwritten or retried in place.

## C20-Fa integrated focused candidate reviewed; native qualification started (2026-11-10)

The source writer reached a real terminal completion. Parent inspected its policy/worker/new capture
helper rather than treating progress notices as terminal acceptance. The controls writer's expanded
tests and typed report allowance were preserved after its separate pause. Authoritative child state
was idle before parent reconciled the small remaining integration mismatch in that one test file;
no paused-child inference permit was granted, accounting reset or replacement writer launched.

The first composed replay reports **23 passes / two failures**: its signal assertion observed the
wrong injected seam, and numeric GC expectations no longer matched the intentionally structured
null/observed/complete result. Parent fixed those expectations without weakening TERM/KILL, close,
unref, retention or completeness assertions; unused bindings were removed. The corrected composed
run passes **25/25 tests across two suites**, zero skips, with effective lint and strict hygiene clean.

Dead-code checking then found one undeclared direct transitive `bindings` import. Parent instead
selects the actually loaded native module from the Node/Jest module caches, canonicalizes and
deduplicates candidates inside the resolved SQLite package, and retains exact hashing/refusal. The
first local-cache-only approach failed one report control and remains a failed diagnostic. Using the
actual Node module cache and explicitly preloading the report test's native binding, as the worker
does, passes the final **25/25** cases. The complete six-case zero-GC counterpart is asserted in
addition to incomplete/null observations; unavailable evidence was not relabeled zero.

Final effective Node/Jest lint, strict two-file hygiene, explicit size/complexity checks on all thirteen
new code files and zero-finding Knip pass. No new size/complexity finding, baseline, ignored dependency,
deadline increase, full gate or policy exemption was introduced. Independent read-only review approves
the fixed closure/extraction, lifecycle/measurement boundaries and narrow native-binding/test delta
for a bounded native attempt after those focused checks. That approval is not native acceptance.

Parent has started the actual CLI profile with the existing pinned Restic engine and qualified Node
in a fresh private generated fixture root. Original operation limits and conservative group/failure
retention remain. Only the terminal result, inspected report and verified source/tool/fixture identities
can establish the generated measurement outcome. No successful native profile, local commit, full-gate
receipt, publication, deployment or completed C20:F is pre-asserted here.

## C20-Fa fixed-closure simplification and bounded control lanes admitted (2026-11-10)

The Owner supplied another genuine normal **Continue** after the explicit fixed-preloaded-closure
recommendation. Parent reverified all preserved hashes and the retained child's idle state; native
same-child admission accepted a narrower source-only correction. The retained writer now owns only
the policy/worker and a coherent capture-instrumentation extraction. The existing fixture specialist
owns report privacy and the still-missing regression controls in disjoint files. The approved fixture
is not reimplemented. This is a bounded work split after verified terminal ownership, not overlapping
replacement writers, a safety-budget reset or a new roadmap/framework.

Parent handles the small repeatedly under-delivered supervisor boundary directly: sort the declared
graph keys mechanically, permit only the known boolean fixture attestation, reject contradictory
success/failure/cleanup frames and detach an unresolved child's event-loop reference only after the
bounded uncertain stop path. Monitoring disposal never means death or cleanup permission is proven.
The independent tests must exercise these boundaries before native qualification; source edits and
admission alone are not acceptance. Frozen generated sources replace the unnecessary loader
interceptor without widening production scope or reducing source-bound evidence requirements.

The disjoint controls writer subsequently stopped with `OMOS_INFERENCE_SAFETY_PAUSE`. Parent
preserved its expanded meta-tests and narrow boolean report allowance; syntax and strict hygiene
pass, while effective lint identifies three unfinished unused bindings. Its write scope remains
reserved. The source correction writer remains active independently; behavioral acceptance that
imports those changing dependencies is deferred until that lane settles, not falsely reported as a
current pass. No replacement writer, safety reset, model reordering or premature native run follows
from this partial blocker.

Parent continues through actual focused/native proof, integrated independent review and the requested
local commit, stopping **before the full release gate**. No publication/merge, deployment, live-data
operation, activation, completed C20:F or Owner numeric-envelope acceptance follows from this resumption.

## C20-Fa second pause reconciled; corrected partial remains unaccepted (2026-11-10)

The resumed retained writer changed seven test/profile artifacts before another
`OMOS_INFERENCE_SAFETY_PAUSE`. Parent preserved those changes rather than assuming the continuation
did no work. Native task state is stopped and the child session is idle; its implementation paths
remain reserved, with no overlapping replacement or safeguard reset. Parent's actual combined replay
now reports **13 passing tests and one failing graph-schema control**, zero skips. The earlier
10-case pass does not qualify this changed candidate. No native profile, commit or full gate ran.

Bounded read-only runtime triage binds this exact child to authorization at **15:12:14 UTC** and a
**15:32:37 UTC** `permit-cap` pause with count **8**. The first run similarly stopped at count eight.
This establishes the observed OMOS model-request guard cause, not provider-chain exhaustion, paid
transport count, token-budget exhaustion or proof of a runaway loop. Source changes demonstrate real
progress; whether the guard recognized all legitimate progress is not established by these logs.
No budget/permit reset, model reordering, host/client patch or production action was attempted.

The current failure is concrete producer/consumer key-order disagreement. Parent no-write predicates
also reproduce rejection of the approved fixture's boolean `secretCanariesExcluded` by the worker
frame privacy validator. Independent partial re-review is checking the remaining lifecycle, source
binding and serialization controls before another retained-child correction instruction is frozen.

Effective scoped ESLint currently fails on 15 unfinished-control imports/helpers, and strict hygiene
fails on two Promise-wrapped timer waits. Explicit checks of all twelve new code files find the worker
at **931 lines**, beyond the 800-line soft target; it needs a coherent split, not cramming or a budget
exemption. Complexity passes. Ordinary tracked-file size/complexity scans alone did not enumerate
these untracked additions and are not represented as new-file acceptance. Preserve the accepted
fixture and completed corrections; do not repeat them or run unsafe native qualification merely to
produce another known failure. Full release gates remain the explicit stopping boundary, with the
requested local commit still outstanding and publication/deployment excluded.

Independent re-review still **holds native execution** and preserves the completed meter, keepalive,
timing, Restic-summary and truthful-evidence corrections. The narrowed remaining work is:

- Compare the graph's declared key set using an actually sorted array. The current manually sorted
  sequence reverses `lazyInputSha256` and `lazyInputs`, unconditionally rejecting its producer.
- Permit the specifically typed boolean attestations `secretCanariesExcluded` and
  `ownerApprovedDeploymentEnvelope` without weakening general credential/environment protections.
  Current broad key-name regular expressions reject these legitimate success/preflight reports.
- Dispose the unresolved child process's event-loop reference after bounded uncertain stop, retain
  its resources and never claim confirmed death. Contradictory `ok`/failure/cleanup frames must fail.
- Make partial failure accumulation null-safe so a missing larger-workload result cannot replace the
  original classified baseline failure with an incidental TypeError.
- Complete real positive and negative controls for termination, writer lifetime, changed source
  inputs, missing decisive observations, full report shapes and retained partial failures. Finish the
  intended controls rather than deleting their currently unused imports or hiding timer hazards.

The reviewer recommends simplifying source binding within the approved finite profile: preload the
known lazy dependencies and actual SQLite binding outside measured capture, freeze their bounded
closure, then reject changed inputs or unexpected newly loaded modules. This avoids growing a runtime
`Module._load` interceptor/lazy-load protocol for a fixed test case. The current purported hashing
overhead also includes module execution and nested load windows. Split capture instrumentation out
of the oversized worker while keeping resource-wrapper installation before recovery-service loading;
no new framework, production surface, budget exemption or full-gate expansion is justified.

Parent's post-review replay retains the same **13 passes / one graph-schema failure**, zero skips.
All usable source is privately checkpointed and the remaining work stays on the retained child.
Another supported same-child continuation needs a fresh normal parent message; repeated internal
completion notices are not authority to clear the pause. The profile remains unaccepted and no local
commit, native success, full release gate, publication or deployment is claimed.

## C20-Fa retained correction continuation admitted (2026-11-10)

The Owner supplied a fresh normal **Continue, stop at full gate** message. Parent verified the
branch/base and all 15 preserved source-checkpoint hashes without drift, then native same-child
admission accepted continuation of the retained profile writer's bounded six-point correction list.
The restarted host no longer had a local background-board record; authoritative status identified
the retained child, and supported native continuation—not a replacement, budget reset or fabricated
parent message—was used. Admission is not evidence that corrections or native qualification passed.

The independently reviewed fixture and existing baseline evidence are reused. Parent owns corrected
focused/native verification, integrated independent review, documentation and the requested local
identity-scoped commit. Stop **before the full release gate**; source publication/merge, deployment,
live/private data, activation, numeric envelope acceptance and every unrelated operational hold remain
unchanged. No full-gate receipt, native profile success, completed C20:F or local commit is claimed at
this continuation checkpoint.

## C20-Fa isolated characterization construction admitted (2026-11-10)

The Owner selected the existing isolated staging topology, then authorized execution and a local
commit with **no deployment**. This admits the bounded C20-Fa generated Strategy B characterization,
focused verification, independent review and local commit; it does not authorize full release gates,
source publication/merge, real/private-data access, activation or operational use. The
[feature contract](../features/blue-whale-bw-c20-fa-capture-envelope.md) fixes the measurement and
failure-evidence boundaries. C20:F still requires only G; production adoption is not a prerequisite
to this offline card, while numeric envelope acceptance remains an Owner decision after measurement.

The isolated `feat/blue-whale-c20-fa` worktree starts at
`c30a735f6b74bd0cf835893f88ba5178aeb99510`. Parent owns integration, acceptance, documentation and
commit. Two disjoint test-only lanes own the new deterministic fixture/content expectations and the
qualification runner/measurement controls. No production module, existing source-proof receipt or
gate policy is in write scope. The unrelated primary-checkout loading-splash edit and all other
worktrees remain untouched. Baseline, construction, profile and review outcomes will be recorded
only after they exist; this admission record claims none of them passed.

Parent baseline on the unchanged construction base passed **138 tests across nine suites**. Its one
conditional native case was not exercised without an engine setting; a separate parent replay with
the pinned Restic engine passed **39/39 capture cases with zero skips**, including that native canary.
The engine's resolved SHA-256 matches the existing qualification pin
`20d4142678d0d95ec11a4759def1b73fd9190abc9ca19e4b62d067c0b387e639` (Restic 0.19.1, Linux amd64).
These are focused baseline results with borrowed qualified Node/dependencies, not a new source-bound
C20-Fa profile result or exact-candidate full-gate receipt. The first fixture-only parent replay
passes its three generated-stager tests; required fixture portability/cutoff/cleanup corrections are
still under construction, so that replay is not final fixture or integrated acceptance.

After those corrections, parent acceptance passes **4/4 real-stager fixture tests**, including the
non-default source-cutoff binding and wrong-cutoff refusal. Strict new-file hygiene is clean.
Independent read-only review approves all four settled fixture artifacts without findings; parent
verified their exact hashes and repeated the same four-case acceptance after review. The designated
reviewer had stopped with an account-pool quota error and supplied no review; the retained independent
oracle provided the actual scoped approval after supported session-location reconciliation. No model
policy or gate was changed. This closes fixture/content expectation review only, not the still-active
profile lane, native resource qualification, complete C20-Fa acceptance or source delivery.

### Profile partial preserved; inference-safety boundary

The retained profile writer stopped with **`OMOS_INFERENCE_SAFETY_PAUSE`**; native status reports
`stopped`. Its eight new profile/worker/measurement/meta-test files are preserved and remain reserved
to that lane. No replacement writer, safety/accounting reset, model-policy change or native profile
execution was used to bypass the pause. A genuine fresh parent continuation is needed before native
same-child admission can resume its remaining bounded work.

Parent independently passes the current **6 profile meta-tests** and combined **10 fixture/profile
tests**, with zero skips, but this is not native qualification. Source inspection already identifies
two unconditional qualification blockers: the meter checks an unregistered `statSync` patch and marks
coverage incomplete; source-graph comparison requires a `complete` field the collector never supplies.
Read-only independent partial review is checking the remaining measurement/lifecycle boundaries.
These guards and meaningful regression controls must be corrected before any passing profile claim.

Parent size, complexity, architecture, observation-write, strict new-file hygiene and whitespace checks
pass. Explicit scoped ESLint with effective Node/Jest globals and `no-undef` first caught an unused
fixture import; parent removed it and its now-unused authority-helper export without changing fixture
behavior. Earlier scope-only ESLint claims are not effective-rule evidence. Explicit lint now passes;
dead-code checking passes with zero findings using a temporary borrowed dependency link, removed after
the check. The initial unlinked dependency-discovery failure remains a failed diagnostic, not a gate
waiver. No baseline, threshold, timeout or dependency bytes were changed.

Native measurements, corrected runner acceptance, integrated independent review and the requested
local commit remain outstanding. Full release gates, publication/merge, deployment, live/private-data
access, activation, C20:F acceptance and every unrelated operational hold remain unperformed/held.

Independent partial review does **not approve** the profile. It confirms the two unconditional
blockers and identifies the bounded remaining correction set:

1. Make measurement API coverage and source-graph completeness contracts internally consistent,
   including the supervisor's exact worker-frame schema; do not fix one producer while breaking its
   consumer.
2. Bound timeout/protocol-failure settlement independently of the child `close` event. Unconfirmed
   termination or inherited open pipes must return a bounded failure and preserve scratch, not hang.
3. Keep the synthetic named writer genuinely alive after `READY` until controlled release. An
   unresolved Promise and signal listeners alone do not retain Node's event loop; independent review
   reproduced the early clean exit with the qualified runtime.
4. Bind the actual bounded worker/native dependency closure before measurement and compare it after,
   with explicit lazy-input handling rather than end-only hashing or a universal source ledger.
5. Require decisive timing observations, preserve actual execution/supervisor/tool evidence on
   post-execution failures, and make execution flags truthful for preflight refusals. Measure writer
   settlement and repository growth/reuse or explicitly leave them unavailable.
6. Add meaningful happy/negative controls for exact counters, missing measurements, graph drift/frame
   schema, writer liveness, timeout without close, inherited pipes, uncertain groups, malformed output
   and safe failure-report serialization. The current six tests do not establish these behaviors.

Parent's post-review combined fixture/meta replay passes **10/10 tests with zero skips**; that result
does not cover the enumerated defects and is not promoted to native qualification. Existing fixture
fidelity, dynamic-cutoff integration and conservative parent cleanup directions remain preserved.
After genuine external continuation, resume the same retained profile writer with this correction
list, not a new writer or repeated fixture implementation. Then perform corrected focused/native
qualification, exact integrated independent review and the authorized local commit. No commit was
made for the known-defective partial, and no deployment/publication/full-gate authority is inferred.

Use current manual capture/source-session ports rather than the historical Strategy A witness
harness. Qualify one generated workload family and a bounded refusal/cancellation matrix, preserving
all existing quotas and deadlines. Report worker RSS, cut duration, full capture duration, observed
scratch, logical reservations and cumulative processing distinctly; unavailable measurements remain
unavailable. No false complete point, unsafe cleanup or full-history-cost omission is acceptable.

C02-a's verified source delivery and C08-b's deployed 3.16.21 outcome stay closed. This card does not
complete C20:F, dispatch C20-Fb or unlock C03. C03's private-data permission, C09, full F/I, deployment,
engine/format adoption, live export/restore, key custody/activation, scheduling, retention/GC,
hardware/trust rollout and public cutover remain separately held. Preserve the stopped synthetic
rehearsal container and existing backward-proof/physical Owner-verification limits.

## C02-a full-gate and source delivery authorized (2026-11-10)

The Owner explicitly authorized proceeding through the exact integrated full local gate, source
commit/push/PR/merge, merged-source verification, tracker handoff and safe cleanup. This supersedes
only the full-gate and source-publication hold in the construction record below. Deployment, real
source access, operational export/restore, archive activation and every unrelated operational/card
hold remain unchanged. No application release reservation or deployment is manufactured for this
checker/test/documentation-only source slice.

The reviewed checker and generated qualification sources are unchanged from the final focused
372-test/strict-coverage candidate. The integration owner is preparing a worktree-private qualified
toolset and SSD-backed isolated full-gate scratch, preserving the existing primary-checkout edit and
all other worktrees. A first setup-input preflight refused unsafe input ancestry before creating a
toolset; the retry supplies private owned copies without changing original files or safety checks.
Only actual terminal acceptance, review/PR/merge identities and cleanup results will be recorded as
delivery evidence. Preparation and prior focused results do not substitute for the complete gate.

The first exact full gate, run `315e9f3a-2ff7-4ad1-a133-a701aa96a2cd` on tree
`1c4425cd3a5e9704ac9d8895167159cac24aa8d8`, **failed** at `check-evergreen-rename`: the generated
helper introduced two literal legacy image-repository occurrences. Twenty-four later commands were
not started, and native cleanup was certain. The bounded repair references the existing
`OLD_IMAGE_REPOSITORY` policy constant instead; generated image values and application behavior are
unchanged. No rename inventory/baseline, assertion, deadline or gate is relaxed. A fresh exact full
gate is required for the repaired candidate; the failed run is retained as a failure.

The second exact gate, run `84bc9f47-5677-41d8-87c1-c20347deb0c2` on repaired tree
`35d05a9a87e0dc7eb98849b0d1f3f22044c14615`, **failed** after 38 commands passed. The smoke command
failed at the unchanged Trends stale-response case's initial 15-second loading-settlement assertion;
its stale/newer-range assertions were not reached. All other browser commands passed; four visual
commands were not started. Native cleanup was certain and no receipt was accepted. Retained trace
triage and a bounded focused browser diagnostic are investigating the startup failure before another
complete run; no product assertion, timeout, frontend behavior or operational hold is changed.

Independent read-only trace analysis, reproduced by the parent, found **18** same-origin JavaScript
requests failing with `ERR_NETWORK_CHANGED`, including the Trends view model. The failing case then
passed **3/3** bounded controlled repetitions. A whole-spec diagnostic subsequently passed **10/11**
cases but failed a different unchanged after-render case; its trace showed **38** module requests
with the same network-change error during initial startup. This is repeated transport-failure
evidence, not a proven Trends regression or an established host-network root cause. The original
failed gate artifacts and both diagnostic results are retained privately. No timeout increase,
automatic test retry, browser-network bypass, production/frontend edit or new full-gate attempt is
used to conceal the failures. Bounded external-facts and independent strategy review are evaluating
safe containment before another full run; publication still requires a genuine passing receipt.

The final bounded observed whole-spec diagnostic passed **11/11** cases with unchanged assertions
and no network-change errors. All **11** observed Chromium launches shared the passive NETLINK
observer's network namespace; the window contained **56** network-notification lines. This clean
diagnostic does not establish a causal trigger, containment or full-gate acceptance. Independent
strategy and upstream-source review found no justified test/timeout change or supported Chromium
flag workaround; private network namespaces would add unqualified runner variables. No host service,
interface, route or container was changed. A stable runner window, or separately authorized host-
network investigation, is the remaining decision boundary before another complete gate attempt.

The reviewed construction and truthful failure record are preserved in local source checkpoint
`b17aac76e0ca27e52900715e15fd606373878e9f` (tree `7c39a5be19cae4c643d319d1ca3c8661ab417f47`). Native
source inspection pins the unchanged remote base `d60facfe413e849beead56062dd5632e4d6eece4` but reports
`acceptance.reusable:false`. Private PR title/body drafts are prepared; nothing is pushed, published
or merged, and no deployment/live-data/activation authority is inferred from this local checkpoint.

The Owner subsequently authorized bounded read-only host/process/network investigation. Allowlisted
metadata identified container `1b883de52422`, a `delivery-engine` synthetic application rehearsal
created on 2026-11-01, restart-looping with more than 3,875 restarts. Its rehearsal and network labels
match its generated project, all nine bind sources belong to that matching generated rehearsal root,
and published ports are loopback-only. No container environment or mount contents were read. Both
browser failure windows overlap virtual-interface journal events; one nearby Docker journal record
explicitly identifies this container. This is a strong trigger candidate, not yet causal containment
proof. No container, service, network or restart policy was changed. Pausing this exact synthetic
container requires separate Owner approval; all production workloads and held resources stay intact.

The Owner explicitly approved stopping **only** that exact verified synthetic container and leaving
it stopped through validation. Fresh revalidation confirmed the complete container/project/network
identity, matching rehearsal labels, all nine mount records and loopback port bindings. An initial
comparison refused Docker's reordered mount array before any mutation; comparing the complete
records by unique destination confirmed unchanged bindings, not a bypass for real drift. The exact
container stopped cleanly at restart count **3,886**. Its container, mounts, network, images and
`unless-stopped` restart policy remain preserved. No other mutating Docker command or host service,
interface, route, production workload or activation setting was changed. A bounded unchanged Trends
spec repetition with passive event capture is testing containment before a renewed full gate.

That post-stop diagnostic passed **33/33** unchanged Trends cases across three repeated full specs.
During the 47.9-second test run the observer recorded **zero** link/address/route notification lines
and no observer errors; no network-change failure occurred. The exact rehearsal container remained
exited with restart count **3,886**, and its retained restart policy/resources were not changed.
This establishes the bounded containment check, not full acceptance or a universal causality claim.
A fresh complete exact-candidate gate is now authorized to proceed without browser/test changes.

## C02-a locally qualified and reviewed; release and operational use held (2026-11-10)

The bounded C02-a construction outcome is complete on the retained
`feat/blue-whale-c02a-backup-profile` worktree branch from
`d60facfe413e849beead56062dd5632e4d6eece4`. This is an **uncommitted, locally qualified candidate**,
not source delivery, deployment, full C02 completion or permission to operate the profile on real data.
The final result supersedes the pending construction wording in the dated admission record below.

The checker now accepts an explicitly named BACKUP posture only for the existing exact internal
three-file profile and reviewed configured/baseline/rendered safety settings. Dormant remains the
default and refuses archive enablement; the overlay, application runtime and activation defaults are
unchanged. The generated qualification validates that posture before composing the real source and
exporting, downloads through the public endpoint, reconstructs only from downloaded bytes and proves
the physical/canonical-history distinction, exact revisions/lineage, source preservation, G2 retry and
release behavior, selected failure cases and owned cleanup. The
[feature contract](../features/blue-whale-bw-c02a-backup-profile.md) defines the limits without claiming
uninterrupted ingestion, physical hardware qualification or a whole-operation timeout.

### Final focused acceptance and independent review

Parent final acceptance passed **372 tests across eleven suites with zero skips**, including all ten
new generated-profile cases, and **100% statements, branches, functions and lines** for both changed
production scripts. This run used the already prepared common-directory qualified Node/dependencies
as borrowed focused inputs; it is not a full-gate receipt or independent preparation of this worktree.
The checker production hashes recorded in the admission review remain unchanged. Final test hashes:

- `tests/blue-whale-c02a-backup-profile.test.js`:
  `b83b3e77a559d085941bb9356f0338332436dcca3324d28c32d46173d4c995d7`.
- `tests/helpers/blue-whale-c02a-fixture.js`:
  `f8bc2ae893a1635075780ed83843b5c4e0187f1a571964e850251e2575ec4c64`.

The privately retained final focused log has SHA-256
`dd6df0adc5eb58cefe3245f63658c4424820598177c99fe2123b3073d9f1f24f`; its coverage-summary JSON has
SHA-256 `0dd2f998b91c2c385a9d24caa2f0e534afb12b7d538e36f07145991731c35396`.
Independent security review approves the checker boundary with no findings. Independent correctness
review approves the complete checker/test/feature-contract candidate with no must-fix or follow-up
findings. Tracker finalization is parent-owned and does not change those reviewed behavior contracts.

The exact final focused command, with `E` an exclusively created private evidence directory and
`E/scratch` and `E/coverage` pre-created privately, was:

```sh
T="$(git rev-parse --path-format=absolute --git-common-dir)/ex02-toolset"
NODE_PATH="$T/dependencies/node_modules" TMPDIR="$E/scratch" \
  PATH="$T/node/bin:$T/dependencies/node_modules/.bin:$PATH" \
  "$T/node/bin/node" "$T/dependencies/node_modules/jest/bin/jest.js" \
  --runInBand --no-cache --coverage \
  --coverageReporters=text --coverageReporters=json-summary \
  --coverageDirectory="$E/coverage" \
  --collectCoverageFrom=scripts/check-compose-env.js \
  --collectCoverageFrom=scripts/compose-sensor-recovery-profile.js \
  --coverageThreshold='{"global":{"branches":100,"functions":100,"lines":100,"statements":100}}' \
  --json --outputFile="$E/jest-results.json" --runTestsByPath \
  tests/check-compose-env.test.js tests/check-compose-sensor-recovery.test.js \
  tests/blue-whale-c02a-backup-profile.test.js \
  tests/backup-sensor-authority-composition.test.js tests/backup-sensor-authority-export.test.js \
  tests/sensor-logical-authority-export-maintenance.test.js \
  tests/sensor-logical-authority-export-recovery.test.js \
  tests/sensor-authority-dla-export.test.js tests/sensor-authority-dla-evidence.test.js \
  tests/sensor-backup-history.test.js tests/sensor-backup-history-queries.test.js
```

Parent production-script lint, size/complexity, architecture, incremental and explicit new-file test
hygiene, coverage-ignore, observation-write, zero-finding Knip, documentation budget/index, scoped
Markdown and whitespace checks pass. Both new test files are below 800 lines. Existing Compose-test
soft-size warnings and 218 unchanged legacy hygiene findings are disclosed, not new exemptions.
An initial direct Knip invocation lacked its executable search path; adding the existing qualified
dependency bin directory resolved it without configuration or pipeline changes. Historical failed
fixture and intermediate cleanup/import diagnostics below remain failures, not retroactive passes.

### Retained handoff and holds

Full-suite/release gates, commit/publication/merge, deployment, live source access, operational export
or restore, archival activation, C03, C09 destination/NAS work, full C20 F/I, engine/format adoption,
scheduling, retention/GC, key custody/activation, trust/hardware rollout and public cutover remain
separately held. C02-a adds no new roadmap dependency, launches no next card and leaves C08-b closed.
Current-data backward proof and physical Owner checks remain separate. The primary checkout remains
on `master` with its unrelated edit preserved. The dirty unmerged C02-a worktree must be retained;
its files are not safe branch/worktree cleanup candidates. A future explicitly authorized delivery
session must qualify the exact integrated candidate through the repository's full local gate before
publication, and obtain separate operational/deployment authorization rather than inferring it here.
Parent-owned settled test scratch and caches were removed after inspection; only the private final
focused log, Jest results and coverage summary are retained. No uncertain or foreign resource was removed.

## C02-a local construction admitted; generated qualification pending (2026-11-10)

The Owner selected the bounded C02-a plan and authorized implementation. The scope is an explicit
BACKUP validation posture in the existing Compose checker plus generated public export/download,
downloaded-DLA materialization and historical readback proof. The Owner accepted retaining the
existing shared export/dormant-restore capability; BACKUP is not an export-only authorization mode.
No application-runtime exporter, engine, archive format or capability split is planned. The
[C02-a feature contract](../features/blue-whale-bw-c02a-backup-profile.md) records the configuration,
coverage and evidence boundaries.

One parent integration owner coordinates two disjoint construction lanes: the existing compose
checker/profile helper and their focused tests; and the new generated qualification test with its
test-only fixture support. The integration owner owns documentation and independently reruns focused
acceptance, strict changed-checker coverage, and scoped structural checks before independent review.
No writers overlap. Source construction starts from `d60facfe413e849beead56062dd5632e4d6eece4` on
`feat/blue-whale-c02a-backup-profile`; the unrelated primary-checkout loading-splash edit is preserved.
The baseline passed **337 tests across ten focused suites** before implementation. This is borrowed-
qualified-toolset component evidence, not an exact-candidate full-gate receipt.

The checker lane is now reconciled against its four owned files. Parent verification independently
passed **209 tests across the two Compose suites**, with **100% statements, branches, functions and
lines** for both changed scripts. Production-script lint and the complexity check pass. Generated
export/download/readback qualification and independent reviews remain pending; these checker results
alone do not establish C02-a acceptance or operational safety on real sources.

Independent read-only security review approves the settled four-file checker diff with no material
findings or follow-ups. Parent whitespace verification passed. Reviewed production SHA-256 values
are `68ddfd8d3023c2bea87b001a0bd4b51fe95ef061bb3199c9587500bbd61622c6` for
`scripts/check-compose-env.js` and
`281dae91b4d2a860a1e36ed7af95c05a20b6dabda9a7fe43b0817c7cea080c9d` for
`scripts/compose-sensor-recovery-profile.js`. The generated integration lane was intentionally
excluded while actively authored and still requires parent acceptance and independent review.

The first parent run of the new generated qualification suite **failed**: six independent cases
passed, while all four checker-matrix cases supplied an asynchronous render stub to the synchronous
checker (`JSON.parse` received a Promise). Inspection also found an invalid generated internal-image
posture, a relative recovery-host root, and a disconnected checker/export fixture boundary. The same
test-only lane owns bounded corrections, including verified cleanup settlement and coherent fixture
extraction without weaker assertions, quotas or deadlines. No application-runtime or checker change
is assigned for these test-fixture defects. The original failed diagnostic is not qualification.

After those corrections, parent integrated acceptance passed **372 tests across eleven suites**,
including all ten new generated-profile cases, with zero skips. Scoped structural checking then
identified unused helper exports and a dynamic helper import that Knip could not attribute. Parent
removed the unused exports and made the live helper dependency a named import. An intermediate
over-removal failed one generated test and was corrected rather than waived; the final ten-case
suite, explicit two-file hygiene scan and zero-finding Knip check pass. Production checker hashes
and their security/100%-coverage evidence are unchanged. Final integrated review remains pending.

C02 still depends only on delivered C01 and gate G. C09 and completed C20:F are not added as C02
prerequisites. C03 retains its original dependencies and separate private-production-data permission.
C08-b remains deployed and closed in 3.16.21 as recorded in the final delivery entry below; unchanged
C07/C08, historical browser/CI investigations and old checkpoints are not reopened.

Application configuration, activation defaults and live data remain untouched. Full-suite/release
gates, publication/merge, deployment, operational archive use/restore, C09 destinations/NAS, full C20
F/I, engine/format adoption, scheduling, retention/GC, key custody/activation, trust/hardware rollout
and public cutover remain separately held. Reviewed source construction does not grant these powers.
The existing current-data backward-proof and physical Owner-verification limits remain unresolved,
not prerequisites invented for this offline construction card. Final focused results, independent
review and the exact outstanding handoff will be recorded after they exist.

## C08-b locally qualified; full-gate delivery remains held (2026-11-08)

The reusable `assessFutureAllocations` port is implemented in the existing shared capacity helper,
and existing manual restore admission consumes it without adopting a destination writer, engine or
new quota framework. Every participating filesystem observation is sampled and reverified; pools
retain exact decimal metrics, justified future phase peaks and truthful uncertainty. Restore-specific
errors, allocation-role priority, lock/checkpoint ownership and runtime `ENOSPC` safeguards remain.
The detailed API and evidence boundaries are in the
[C08 capacity contract](../features/blue-whale-bw-c08-capacity-preflight.md).

Parent corrected-candidate acceptance passed **175 tests across nine capacity suites**, with strict
**100% statements, branches, functions and lines** for both changed backend modules. The previously
passing seven-suite resource/export/materializer group contains **119 tests**; the eight affected
materializer/manual tests were independently rerun after the source corrections and pass. These
focused runs publish no full-gate receipt and do not replace required release acceptance.

Independent settled-source re-review **approves** the code, tests and feature contract, closing all
three initially reproduced findings. Parent independently reproduced the corrected fault boundaries,
lower-bound preservation and upload/scratch refusal priority. Reviewed production SHA-256 values are
`0d2aa3e80080f3222982afda3e9c9c18c1b99ca2467b2d05ffb8becf0353c576` for the shared helper and
`708f3b006d945a172cfb6016d1aacbe9d9e00b1798f16251154b8a0dc26e6df3` for restore capacity.
The helper is 788 lines and the new pool suite 758; no budget, baseline or test deadline was raised.

The reviewer also identified a nonblocking premise improvement: the destination member/pool tie test
used 50 available bytes, so only the pooled minimum was insufficient. Parent strengthened both
readings to 20 bytes, making member and pool simultaneously insufficient, and the focused test still
reports the pooled 61-byte requirement. This changes only test input; reviewed production and feature
contract hashes are unchanged. Earlier failed iterations and review evidence remain retained rather
than retroactively promoted to passes.

This is an independently reviewed, locally qualified source checkpoint under the Owner's local
commit authorization, not a shipped C08-b capability or complete Blue Whale acceptance. Tracker/index
reconciliation includes the retained #1048 merge below rather than reopening C07-c or running a
paperwork-only release loop. Full gates, source publication/merge and deployment are not authorized
by this checkpoint. C09 destination/fault-domain qualification, C20 F/I, live data, engine/format
adoption, custody/activation, scheduling, retention/GC, hardware/trust and public cutover stay separate.

## C08-b local implementation admitted; #1048 delivery reconciled (2026-11-08)

The Owner selected the bounded reusable destination/shared-filesystem capacity card and authorized
implementation, rebase against `origin/master`, independent review and local commit. The isolated
`feat/blue-whale-c08b-capacity` branch starts at fetched `origin/master`
`753b60a23963fa27296fa0f64acb781af98b12fb`; its initial rebase is already current. The unrelated
primary-checkout loading-splash edit and the separately blocked older C08 worktree remain untouched.

PR [#1048](https://github.com/mv2sa/terrarium-tracker/pull/1048) is merged at that exact commit.
Parent Git inspection confirms committed tree `5221047a7d48a3f862e496e301596582c0330e50`, matching the
independently reviewed passing tree in the retained handoff. The authoritative baseline full gate
passed all 43 exact commands, including 20,814 Node tests, the original native closeout scenarios,
coverage policy and all four blocking visual inventories (280 comparisons). This reconciles delivery
wording; it does not rerun qualification, relabel earlier failures or reopen C07-c.

C08-a remains the delivered manual restore-admission card recorded below. C08-b now owns the shared
non-throwing assessment and reuse of that assessment by existing restore admission; its implementation
and focused acceptance are not yet claimed complete at this admission checkpoint. Resource/quota
owners, preview/apply phases, durable checkpoints, lock ownership and runtime disk-full handling stay.

Parent independently ran the initial candidate's nine-suite capacity group: **170 tests passed**,
with strict **100% statements, branches, functions and lines** for both changed modules. Seven
resource/quota/materializer suites passed **119 tests**. Production lint, zero-finding dead-code,
size, complexity, architecture, test hygiene, coverage-ignore, observation-write and whitespace
checks also passed. These are focused diagnostics, not an exact full-gate receipt.

Independent source review nevertheless requested three bounded corrections, all reproduced by the
parent with injected in-memory observations: an unexpected later-member sampling fault discarded
earlier valid insufficiency, an exceptional optional estimate discarded its valid lower bound, and
alphabetical pool IDs changed restore failure-phase priority. The source lane owns local fault
containment, proof-preservation tests and restoration of `destination -> upload -> scratch` refusal
priority. The initial passes do not cover those failures; corrected acceptance and settled-source
re-review remain required before local commit. No legacy export contract or operational hold changes.

C09 still consumes completed C08 and owns actual local/NAS destination writing and fault-domain
qualification. Capture/repository operating-envelope work, C20 F/I, engine/format adoption, live-data
access/restore, key custody/activation, scheduling, retention/GC, hardware/trust rollout, deployment
and public cutover remain separate. Full release gates and source publication are not admitted by
this local implementation/review/commit instruction; retained operational holds are unchanged.

## Static import edges repaired without a baseline exemption (2026-11-08)

The first final-candidate full gate stopped in the structural stage after 77.9 seconds: Knip
reported 69 isolation-helper exports against a zero-entry baseline. The Node/native and visual
stages did not establish acceptance, and no full-gate receipt or publication followed that failure.

Parent reproduced the findings and traced a CommonJS namespace member-edge analysis blind spot.
Consumers now use explicit named bindings; only unconsumed implementation exports were removed,
with their internal call paths retained. No Knip configuration, ignore, baseline or gate was changed.
Direct private-config/binding contract assertions bring the focused corpus to **26/26 tests** across
three suites. Parent dead-code, lint, hygiene, size, complexity, architecture and whitespace checks
all pass, including **zero Knip findings and zero baseline entries**.

Parent compared the coverage validator, exact implicit-location predicates and merge function ASTs
with the preceding reviewed candidate: their bodies are unchanged by the mechanical import repair.
The existing instrumented in-place merge proof remains applicable to that behavior; the complete
exact-candidate gate is still required for original-scenario and final aggregate acceptance. Earlier
failed evidence, qualified source/tool inputs and all operational holds remain preserved.

## Instrumented coverage merge proved; final gate remains required (2026-11-08)

Parent verified **25/25 focused harness controls** and scoped lint, test hygiene, size, complexity
and whitespace checks. Independent read-only review closes the final isolation helper/meta-test
delta without findings. The existing native assertions, four outer workers, 300,000-ms outer
envelope, 280,000-ms owned-work budget and 299,000-ms settlement envelope remain unchanged.

The actual instrumented parent/child parity probe isolated a valid Istanbul producer shape:
implicit branch locations retain own `line`/`column` properties with undefined values in memory,
while JSON transport leaves empty point objects. The merge validator now recognizes only these two
exact representations. Mixed, partial, accessor, hidden, extra-key and invalid-coordinate forms
remain refused; source SHA, configured map/hash agreement, cardinality and numeric bounds remain
mandatory. Live maps and statement/function/branch counter references are not replaced.

The corrected instrumented probe proves a real in-place merge, matching original parent/configured/
child hashes and verified counter additions. Its immutable diagnostic report has SHA-256
`15c8e5af235adca4252f89cdfb2b5f3c37651fdd27f9839cff62c179269953c0`; the safe parity report has
SHA-256 `1f1b72fa66950aabb57eda2dcb2bf5d2f0a6b6d54d8081cbca2abb31d5bf4387`.
Source/runtime bindings, process settlement and the outside survival canary pass. Both newly owned
child and outer scratch are cleaned, with outer absence independently verified. Earlier failed
evidence and recovery data remain preserved; only the separately authorized generated-cache
archival was performed on historical failed fixtures.

Earlier original owned-snapshot and public-workflow bodies completed within their unchanged budgets,
but their failed handoffs are **not retroactively promoted to passes**. The parity probe is a cheap
instrumentation-boundary proof, not a native workflow or full-gate receipt. The final integrated
`npm run ci:all` must exercise the original scenarios and all blocking corpus, coverage and visual
commands before identical-tree commit and reviewed remote-master merge. This ledger does not
pre-assert that gate result.

Remote freshness was checked again: `origin/master` remains
`f31fa03b8a2f62ec4a36f42c5627e8e2615d2372`, already normally integrated. All 17 declared C07-c profile
source hashes and all nine C20 receipt source hashes remain exact; the existing 16-case/13-barrier
profile and 15 complete C20 selections are reused without requalification or repinning. Prepared
toolchain/dependency identities are unchanged. Deployment, live keys, custody/activation, scheduling,
production recovery-format adoption, C20 F/I, C08 recovery and public cutover remain excluded.

## Remote-master delivery clarified; loaded coverage controls pass (2026-11-07)

The Owner clarified that completion means the work is committed and merged into remote `master`,
not stopped at a local preservation checkpoint. Git branch publication and reviewed merge are now
authorized after the required exact-candidate gate and applicable checks. Deployment, live keys,
scheduling, C20 F/I, C08 adoption and broader pipeline policy/live-capture holds remain unchanged.

After an interrupted specialist compaction, parent completed the bounded configuration/export and
manifest-reader fixes directly. All **19/19 isolation meta-tests** pass, including the pinned Jest
loaded/unloaded-source transfer and exact producer-to-reader scenario refusal. Scoped lint, hygiene,
file/function limits, architecture and whitespace pass. The private child configuration is built
from initial options, then normalized from its actual file; its configured processor is checked in
Jest's normalized global configuration. No maps, source fences, counters, deadlines or thresholds
were weakened to make the checks pass.

Exact owned-snapshot and public-workflow probes remain runtime acceptance boundaries. Their external
wrappers have passed parent syntax, hash and bounded stub-contract checks, but have not run against
the new candidate. Existing incoming freshness and C07/C20 qualification remain preserved. Full SSD
gate, identical-tree commit, reviewed remote merge, merged-SHA verification and safe cleanup are
still required; no successful native or full-gate result is pre-asserted here.

## Second remote integration preserved source qualification (2026-11-07)

Parent preserved the 34-path candidate in local checkpoint
`634b47a331d844fc3d2c82f76cf599d56b77ff10`, fetched successfully and normally merged the current
remote head `f31fa03b8a2f62ec4a36f42c5627e8e2615d2372` in
`6f89ea912f56b601584716e7a360f1e40aae079e`. The generated index auto-merged and remains current.
Author and committer identities match the required noreply identity; no reset, stash, rebase or
discarded edits were used. These are preservation/integration commits, not final-gate acceptance.

The 30 inbound report-durability paths change no prepared-toolset input, C07 profile/core path or
C20 admission source. Parent verified every declared source hash in the existing C07-c profile and
all nine source hashes in the finite C20 receipt; all 15 current C20 tuples still match. The existing
16-case/13-barrier fixture qualification and historical canaries are reused, not re-executed or
repinned. The bounded diagnostic meta-suite passes 16 tests with corrected close-error precedence.

Targeted incoming report/Gandalf/source-push tests and verified-origin native/coverage checks remain
required on the merged candidate. The diagnostic driver now matches the normal runner's verified
Python/source binding contract. Prior native aborts remain failures until corrected execution proves
otherwise. Full SSD gate and the identical-tree final local commit remain outstanding; no push,
upstream merge, deployment, live-key action or runtime authority change.

## Native diagnostic controls verified; preservation before remote integration (2026-11-07)

Parent replay passes **16/16 meta-tests** after the final close-error correction. A successful body
now propagates control-channel close failure; a failed body or run preserves its exact original
rejection, including `undefined`, even when close also fails. Admission state clears in all tested
paths. Scoped lint, hygiene and whitespace pass. The prior protocol/privacy review remains valid
outside that precisely corrected edge, with no raw error or fixture-data retention.

The external diagnostic driver now verifies the existing private Python/source binding before
injecting it. A local preservation checkpoint precedes the normal remote integration so valuable
work and prior receipts are not reset or stashed. Neither an intermediate checkpoint nor the merge
claims full-gate acceptance. Verified-origin native execution and its abort classification, targeted
incoming report checks, the authoritative SSD gate and the identical-tree final local commit remain
required. No push, upstream merge, deployment or runtime authority change.

## Controlled native failure classified; diagnostic origin route correction active (2026-11-07)

The instrumented eight-file SSD cohort completed on unchanged tree
`584338a55ad9baad682057dec660b7b54c639946`: **98 cases pass and the two native scenarios fail**.
Both owned Jest children close with `SIGABRT`, without either watchdog expiring. Source/dependency
verification, outer process-group settlement and parent-canary survival pass; the disposable outer
snapshot is cleaned, while each failed native root and bounded phase/mask witness is retained.
No full-gate or real native-handoff acceptance follows from this run.

Independent causal review proves the diagnostic driver called `snapshotEnvironment()` without
verifying and injecting the existing Python/source binding. The normal runner adds that binding
only after validation. Without it, native profile-root resolution falls back to the unprepared
snapshot toolset, consistent with the early masked failure boundaries. Parent is correcting only
the external diagnostic driver to verify private binding identity, candidate/root/origin and source
before injecting the path. Production routing, toolset readiness and assertion gates remain unchanged.

The subsequent process abort is not yet attributed to heap exhaustion or a native defect. A small
helper lane adds finite body-failure and fatal-token observations, rethrowing the same error and
retaining no raw messages, stack, environment or fixture payload. No heap increase, coverage change,
timeout relaxation or case exclusion is authorized. Earlier meta/source review and C07/C20 receipts
remain valid within their original evidence boundaries.

The cached remote advanced through three report-durability commits to `f31fa03b8a2f62ec4a36f42c5627e8e2615d2372`.
Parent verified 30 inbound paths and only the generated project index overlaps the local candidate;
no package, toolchain, C07 profile/core or C20 admission path changed. A preservation checkpoint and
normal local merge remain owed after the active helper writer settles, followed by affected report
and native checks. Existing preparation is reused; no unrelated cleanup, push or deployment occurred.

## Native harness source review and meta acceptance closed (2026-11-07)

The retained writer completed the bounded corrections. Parent verified all seven final hashes and
preserved the candidate files, then replayed the acceptance: **12/12 meta-tests pass**, with lint,
hygiene, size, complexity, architecture and whitespace checks passing. Independent review closes
all remaining source-level findings without new scope or redesign. The original real scenario
assertions, child-local mask expectations, five-minute test envelope and four outer workers remain
unchanged; only pre-await phase annotations moved within the original native bodies.

Real native execution is now the remaining qualification boundary. Parent will exercise the original
six-command/Husky/transport and owned-snapshot scenarios using captured Node, prepared dependencies,
the existing SSD scratch and instrumented pooled consumers. Native phase timing, actual child map
handoff, detached-group settlement, retained failure evidence and parent-canary survival must be
observed rather than inferred from meta-tests. No successful native or full-gate result is asserted
here. Earlier preparation and C07/C20/consumer evidence remain preserved; no push or deployment.

## Bounded remaining correction continuation admitted (2026-11-07)

The Owner supplied a fresh normal **Continue** message. Parent verified the owning host, retained
child's idle/inbox state and unchanged seven-file partial, then supported same-child admission
accepted only the remaining syntax, deadline/phase and executable meta-test corrections. The
reviewed split, source binding and failure retention are retained rather than redesigned. Admission
is not completion or native acceptance. Earlier preparation, qualification, receipts and passing
consumer checks are preserved; no safeguard reset, replacement writer, repeated preparation, push
or deployment occurred. Parent still owns real native/coverage validation, final review, the
authoritative SSD gate and the identical-tree local commit.

## Revised review reconciled; bounded correction checkpoint retained (2026-11-07)

Independent review closes the coherent split, always-bound source admission and failed-root retention
statically. Parsing still fails before any meta-tests execute. Remaining fixes are the duplicate
declaration and misleading context-validator alias, deadline handling that must reserve post-CLOSE
settlement and always clear both timers, the pre-await public-validation witness, and meaningful
admission, termination, late-ownership, nested-registration, coverage and happy-path meta-tests.

Parent exercised the actual pinned Jest/Babel JSON reporter on disposable synthetic source with the
same fixed instrumentation arguments. One selected case passes with exit 0. The reported hash and
all three maps match configured static expectations after exactly the harness's JSON serialization
normalization; the raw missing-else placeholder's undefined fields serialize to empty points. No
map IDs, locations or counters were waived, and failed diagnostic records remain preserved. This
establishes the supported report shape for that fixture, not real native child handoff or acceptance
of every transform. Child configuration/package binding and the full native transfer remain required.

The retained writer remains safety-paused; no active writer or review lane is awaiting reconciliation.
All unblocked review and diagnostic work is recorded. Supported same-child continuation needs a fresh
normal parent message; its next scope is the remaining corrections, not repeated qualification or a
new redesign. No reset, replacement, production change, gate waiver, push or deployment was performed.
Native qualification, final review, authoritative SSD gate and the identical-tree local commit remain
outstanding.

## Revised native partial preserved; syntax and contract verification pending (2026-11-07)

The retained writer stopped again with `OMOS_INFERENCE_SAFETY_PAUSE` after revising the parent
orchestration and coverage modules and creating separate admission and child-execution modules.
Parent preserved seven current files, verified the original native assertions and fixture seam remain
unchanged, and independently ran the declared focused checks. File/function limits, architecture,
test hygiene and whitespace pass. The meta-suite and lint fail on a duplicate `launchAndObserve`
declaration; no meta-tests execute in this revised partial. Required new meta-tests have not yet been
added, so previous seven-test evidence does not qualify the revised implementation.

Independent review is checking the changed deadline, retention, admission and configured-map
contracts before further native execution. Installed Jest argument/configuration APIs and static map
extraction were checked without executing production source; preserved instrumented reports confirm
the JSON reporter's map/hash shape. These checks are not a real child coverage-handoff result.

No safeguard reset, replacement writer, rollback, source qualification rerun or full-gate retry was
performed. Existing preparation, receipts and six passing independent consumer checks remain valid.
The revised partial is not accepted, and native runtime validation, final review, authoritative SSD
gate and the identical-tree local commit remain outstanding. No push or deployment.

## Retained native correction lane admitted after restart (2026-11-07)

The Owner supplied **Continue** as a fresh normal parent message after OpenChamber restarted the
tool host. Parent verified the owning server, retained child identity, empty child inbox and unchanged
five-file partial against its frozen evidence. Supported same-child admission accepted the six
reviewed corrections; this records admission only, not execution, review closure or gate acceptance.

The lane remains test-harness-only. Parent owns integration and independent validation; the retained
writer owns coherent admission, child execution, coverage-map proof, bounded lifecycle and meta-test
corrections. Original native assertions, the five-minute envelope, four outer workers, failed-evidence
retention and in-place coverage merging remain fixed acceptance requirements. All earlier preparation,
fixture qualification, inventory proofs, receipts and six passing consumer checks are reused rather
than repeated. No replacement writer, safeguard reset, configuration change, push or deployment was
performed. Real native execution, final review, authoritative SSD gate and the identical-tree local
commit remain outstanding.

## Native isolation partial review complete; fresh parent continuation required (2026-11-07)

The native isolation writer stopped with `OMOS_INFERENCE_SAFETY_PAUSE`. Parent preserved its five
partial files and replayed the scoped checks: seven meta-tests, syntax, lint, hygiene and whitespace
pass. Real native scenarios and instrumented-child coverage handoff have not run. The main helper
is 1,003 lines and its orchestration function exceeds 120 own lines; neither is accepted for landing.

The separate six-file fixture/profile consumer run passes in the controlled SSD snapshot. It confirms
the exact permission preconditions, copied streaming-write dependency, package-relative artifact
path and direct profile behavior without executing the paused native scenarios. Source/dependency
verification, owned process-group settlement, snapshot cleanup and artifact-canary survival pass.
Those independent checks are complete and must not be restarted solely because the writer paused.

Independent partial review requires six bounded corrections: prove configured instrumentation maps
before adopting child-only coverage; start the owned deadline before preparation and bound every
startup/termination/CLOSE stage; retain failed roots and witnesses even after confirmed settlement;
split admission, child execution and parent orchestration into coherent budgeted modules; accept the
exact phase enum including `Husky` and announce public validation before awaiting it; and bind complete
source admission independently of whether coverage is collected. Meaningful negative and happy-path
meta-tests must exercise these behaviors, not only predicate functions or always-closing fakes.

Parent verified the installed Jest/Babel transform API with a private owned-cache smoke: normalized
Jest configuration and `createScriptTransformer().transform()` produce instrumented code, and
`readInitialCoverage()` extracts its static maps without executing the source. This provides the
expected-map proof for child-only entries; missing or unsupported transforms must refuse. Existing
parent counter references still require in-place merging. No dependency clone, installation,
prepared-toolset mutation, production code execution, timeout relaxation or coverage exclusion was used.

All unblocked consumer validation, partial review and API research are complete. The project is
paused at native same-child admission, which requires a genuine fresh parent chat turn. Existing
implementation scope remains authorized; no new scope approval or hidden-child operation is needed.
No reset, replacement writer, model-policy change or synthetic human signal is allowed. Corrected
meta-tests, real native/coverage validation, final review, authoritative SSD gate and identical-tree
local commit remain owed. No push, deployment, new runtime authority, live keys, scheduling or C08 action.

## SSD full-gate attempt failed; independent fixture isolation work active (2026-11-07)

The authoritative SSD attempt ran on unchanged staged tree
`cc0c77b9969db53ed049fc355dbd2937e1fc8930` and exited 1 after about 2,826.6 seconds. Its Node summary
reports eight failed tests across seven suites, with 20,670 tests passing. The earlier C07-c and finite
C20 fixes pass; frontend, sensor and vision runs report passing tests. No full-gate acceptance or final
gated commit is claimed, and no push or deployment followed.

The new failures expose distinct fixture problems rather than renewed C20 scope. One publisher
artifact test mistakenly rejects a legitimate `.cache` ancestor in the verified SSD scratch path;
parent constrains the path relative to the installed package while retaining exact version, artifact
hash and loader identity. That file's focused run and lint/hygiene checks pass.

Independent review identifies two other issues: a finite copied snapshot fixture omits the already
reviewed eager streaming-write sibling, and two native closeout scenarios hold a process-global umask
across asynchronous operations. The first native case's five-minute timeout is not bound to operation
settlement, so late mask restoration can interfere with following cases. The precise same-worker
write chronology still needs a witness; unrelated exposure/fingerprint failures alone do not prove it.

A bounded test-only lane adds the missing copied file and makes three owned permission fixtures'
requested modes explicit before their existing refusal/digest assertions. A separate read-only lane
specifies owned-child isolation and bounded settlement for the native mask scenarios while preserving
their real assertions, five-minute envelope and four-worker gate policy. No global mask reset, timeout
increase, security-check weakening, runtime/source-binding expansion or unrelated cleanup is authorized.
The next full run requires those focused checks and review to close first; prior evidence remains intact.

## Finite source-binding reconciliation qualified; exact local-gate boundary (2026-11-07)

The approved transition is complete within its metadata/test scope. Parent replay passes the four
source-binding suites (**109 tests**), and the prepared-native import, allocation and care-composition
group passes in the controlled SSD snapshot with the captured Node and dependencies. Both controlled
groups preserve original instrumentation, worker policy and test deadlines; source/dependency
verification, owned process-group settlement, snapshot cleanup and parent-canary survival pass.

One additional existing composition canary compared current inventories to historical hashes. Parent
verified all 14 immutable hashes against the frozen historical graph, preserved those constants and
constrained the approved current descendant separately. Independent review closes this metadata-only
correction and the earlier three findings, with no remaining must-fix. Real native SQLite, ticket,
selector-origin, gateway, CLI and byte-tampering assertions remain unchanged or stronger; no baseline
waiver, production rewrite, old-source execution, inventory-injection API or automatic closure
adoption was introduced.

All 15 current selections match their complete expected tuples. The 20 explained digest changes are
confined to continuity (nine), reserved (six) and care (five); class/flag/citation evidence is retained.
The 335 historical Git input/source records, global 104-entry fixture and per-selection historical
102/104 projections retain their old SHA, size, order and meaning. Current 103/105 projections bind
only the explicitly reviewed streaming-write descendant. The final source-bound finite qualification
receipt is `c667abda9dab61769b867367c3f1eec3bdc966fc5678eeee4281f60da69a9317`.

Global dead-code, size, complexity, architecture, coverage-ignore, test-hygiene, rename-inventory,
documentation-budget and project-index checks pass. These are focused/source qualification records,
not the authoritative full gate. The complete staged candidate must pass `npm run ci:all` on the
verified existing private SSD scratch and be committed locally as the identical tree with the
required identity. Its private exact-candidate receipt and verified local commit—not this tracker
status—carry the final gate outcome. No successful full run is pre-asserted here.

The earlier failed media-scratch runs and partial diagnostics remain preserved as failures. Prepared
EX02 inputs and earlier C05/C06 resource receipts were not rebuilt or regraded. C07-c remains a
disposable-fixture result, not full BW-C07, real custody, runtime authority or physical power-loss
qualification. C20 F/I, key activation, scheduling, C08 and public-cutover holds remain, and this
local-only closeout performs no push, PR, upstream merge or deployment.

## Three inventory corrections replayed; controlled native validation pending (2026-11-07)

The retained writer completed the three reviewed corrections without expanding runtime scope.
Parent inspected the final eight changed implementation/test/data-fixture files, preserved their
hashes and replayed the exact four-suite acceptance: **109/109 tests pass across four suites**.
Scoped lint, hygiene and whitespace pass. Historical per-selection projections retain their 102/104
meanings; the old global 104-entry fixture is unchanged. The import-proof helper changes only the
one reviewed contract semantic identity; the other 18 graph identities and all checking logic remain
unchanged. Every affected stream-byte mutation now exercises actual binding-API refusal.

The additional three-suite checkout diagnostic reports 55 passing cases and nine setup failures
before their SQLite assertions because the borrowed checkout dependency tree lacks its default
native binding. No rebuild, installation, API workaround or assertion change was attempted. The
already prepared EX02 dependency tree has the required binding; parent will run these suites with
that exact tree and captured Node in the controlled SSD snapshot. This is an available validation
path, not an external credential or provisioning blocker.

Independent final review and controlled instrumented validation remain required before complete
candidate `ci:all` and the identical-tree local commit. Existing fixture/resource evidence, historical
canaries, source bytes outside the authorized inventory scope and every runtime hold remain preserved.
No push, PR, deployment, live-key action, scheduling, C20 F/I or C08 recovery is performed.

## Retained correction admitted; SSD strict-gate path verified (2026-11-07)

The Owner sent **Continue** as a genuine new parent chat turn. Native same-child admission accepted
the retained writer for only the three reviewed corrections below; no guard reset, replacement
writer, model-policy change or renewed scope approval was used. Admission is not completion or
acceptance, and parent still owns exact replay, independent review and final gated closeout.

Strict validation will use the existing SSD-backed gate scratch, while private retained archives
and report spools remain on the approved media disk. Parent verified the SSD scratch is canonical,
caller-owned mode 0700, with trusted ancestry and a non-rotational block device; preflight reports
about 4.55 GB available. The completed worktree-private EX02 readiness still matches the frozen
manifest digest. No toolset preparation, unrelated cleanup, new disk request or deadline relaxation
was performed. Gate headroom and exact candidate inputs must be rechecked at invocation.

The already authorized inventory scope, historical canaries and all runtime, authority, key,
scheduling, C08 and public-cutover holds remain unchanged. No push or deployment is included.

## Partial inventory transition verified; retained writer safety-paused (2026-11-07)

The bounded writer stopped with `OMOS_INFERENCE_SAFETY_PAUSE`. Parent preserved all eight partial
artifacts and replayed the exact four-suite acceptance: **104 tests pass and five tests fail**;
three suites pass and the care executable-closure suite remains red. Scoped lint, hygiene and
whitespace pass. The historical 104-entry fixture remains byte-identical, and production libraries,
routes, dependencies and the existing import-checking helper are unchanged.

Independent review and parent recomputation verify all 15 current selections and their 72 digest
fields, with 20 reviewed changes confined to continuity, reserved and care digests. Parent verifies
all **335** distinct historical input/source SHA-and-size records directly against `e590b9e4` Git
blobs without executing old source. Historical flags, tuples, UI overlays and prior constants remain
preserved. These are partial static proofs, not completed transition or full-gate acceptance.

Three precise corrections remain:

- Project the historical appended care suffix per selection. v8/v9/v10 deduplicate two entries already
  in their prefix, so their historical/current appended counts are 102/103; the global metadata
  counts remain 104/105. Preserve every historical length, order and hash rather than changing the
  old fixture.
- Update exactly one reviewed semantic identity in the test import-proof helper: the modified
  contract metadata. The other 18 graph identities, proof sites, origin/CLI checks and rejection
  logic must remain unchanged. Parent explicitly adds only that helper metadata constant to the
  retained writer's allowed correction scope under the existing Owner authorization.
- Assert actual `SOURCE_CONTRACT_MISMATCH` refusal through the unchanged public binding API for
  every selected category affected by stream-byte tampering, not merely differing computed digests.

The project is paused only at the native continuation boundary after unblocked replay and review.
The inventory scope is already authorized and must not be asked again. A genuine new parent chat
turn is required before supported same-child admission; no guard reset, replacement writer, model
change, hidden-child handoff or synthetic human signal is permitted. The final focused checks,
independent closure review, authoritative full gate and gated local commit remain owed. No push,
deployment, new runtime authority, C20 F/I implementation, live keys, scheduling or C08 recovery occurs.

## Owner authorizes the bounded executable-inventory transition (2026-11-07)

The Owner selected **Authorize bounded reconciliation** on the explicit scope page, with no added
conditions. This permits only the existing selected C20 inventories, the newly eager streaming-write
descendant, reviewed current source pins and affected digest tuples, corresponding tests/fixtures
and the durable tracker. It does not authorize a production logic rewrite or reopened C20 F/I,
runtime authority, live keys, scheduling, C08 recovery, public cutover, push or deployment.

Preserve the 21-class table, selection flags, structural writer and citation evidence, historical
inventory/byte canaries and prior receipts. Review and bind finite eager descendants explicitly;
unknown closure must still refuse. Add omission/tampering controls and independently verify the
resulting current tuple changes. Historical values must not be relabelled as newly qualified.

Before implementation, parent preserved all nine existing implementation/test/fixture files plus
the complete current inventories, bindings and reviewed expected tuples for all 15 selections.
That baseline confirms 20 initial tuple mismatches in only the continuity, reserved and care
digest fields. A read-only final recipe resolves historical-graph preservation before the bounded
writer starts; the independent focused checks already completed are not being restarted.

## Unblocked focused checks green; finite inventory scope decision pending (2026-11-07)

Parent completed the bounded failure-metadata probe on the unchanged staged candidate. Both
previously variable files pass individually, and the same six-file cohort passes with **307 observed
cases, zero failures and zero omitted cases**. The original test deadlines, four-worker setting,
Babel coverage and source/dependency identities remain in force. The two previously failing cases
complete in approximately 1.9/1.1 seconds individually and 4.4/2.7 seconds in the cohort. These are
observed timing differences, not proof that every earlier failure was caused by load. No further test
reshaping or deadline increase followed.

The probe reads raw Jest output only in private memory before the existing harness removes it and
retains only hashed identities, status, finite timing and fixed failure categories. Parent verified
the probe reports, source/dependency stability, child/process-group settlement, owned snapshot
cleanup and survival of its separate artifact canary. This focused success does not relabel the
failed authoritative gate or establish full-gate acceptance.

The final source-bound C07-c profile also passes **16/16 cases with 13 crash barriers** in about
38.2 seconds. Its current declared source hashes match; all fixture roots are cleaned. The report
digest is `97a4a21a4bf91b5a40e45ee818e9646949609f57cb0190084b8fb60074d3f571`.
Unchanged C05/C06 resource qualification and earlier immutable receipts were not regraded.

The remaining identified integration issue is the existing C20 executable-inventory/source-binding
transition described below. It requires explicit finite descendant binding and reviewed current
pins/tuples while preserving historical inventories, bytes and negative canaries. Merely refreshing
hashes would conceal the missing eager dependency. No inventory writer has started; the Owner's
scope decision is required for this bounded cross-card transition, not renewed C20 runtime work.

The project is paused at that scope boundary after the unblocked checks above. The authoritative
full gate and final gated local commit are still owed. No push, PR, upstream merge, deployment,
live-key activation, scheduling, authority migration or C08 recovery is implied or performed.

## Full-gate failures classified; controlled focused repairs verified (2026-11-07)

The second exact `ci:all` attempt exited 1 after approximately 5,791.7 seconds on unchanged staged
tree `612340f4ea54d5b22bdeb40b543ce502037bbb11`. Its authoritative Node summary reports 26 failed
suites and 97 failed tests, alongside 1,099 passing suites and 20,570 passing tests. This is a failed
gate, not partial acceptance. No final gated commit, push or deployment followed.

Independent diagnosis traced the delivery hook failures to the captured Node executable's ancestry,
not the approved media-scratch ancestry. Parent verified that only this worktree's own Git-metadata
directory had an unwanted group-write bit, then removed that bit (0775 to 0755), preserving its inode,
ownership and all other permissions. No shared ancestor, source file, trust rule, tool binary or
configuration was changed. The complete executable ancestry is now admitted; the prepared toolset
was not rebuilt.

Parent composed the existing candidate capture, controlled snapshot, environment and instrumented
diagnostic APIs for focused runs. The hook/public-pipeline and encrypted-restore comparator checks
pass with captured Node, prepared dependencies, four workers, Babel coverage and original deadlines.
The combined C07 integration case failed when instrumented but passed as a deliberately labelled
uninstrumented control on identical source, Node and dependency identities. That control is diagnosis,
not a gate waiver or authoritative acceptance.

The long integration case is now five explicit sequential phases with the same real SQLite, model,
material and C06 workflow. All original assertions remain, and phase-completion guards prevent later
effects after an earlier failure. Unknown closure or a failed phase retains the case; cleanup requires
all five phases and every owned close to succeed. No test timeout, coverage requirement, worker count,
production library or provider behavior was changed. Parent replay passes all five tests, and the
controlled instrumented replay also passes. The separate long materialization comparator passes with
its original deadlines. Both focused groups confirm process-group settlement, unchanged snapshot
source/dependencies, successful owned cleanup and survival of a parent artifact canary.

A separate finite C20 source-inventory transition remains identified, not applied. Thirty-one of 32
reviewed file pins match; the exporter pin's actual source is `a870e09e`, whereas the older declared
review base has different bytes. Twenty tuple fields across 13 static selections changed through
already committed atomic-write, backup-job and dependency additions. The new eager streaming-write
descendant also requires explicit binding in the existing selected inventories. Repair must preserve
the 21 classes, flags, structural writer/citation evidence and historical inventory/byte canaries,
and add omission/tampering controls rather than merely refreshing hashes. This does not reopen C20
runtime/authority work or lift C08, key, scheduling or public-cutover holds. The bounded transition
requires its own scope decision before an inventory writer is started.

## Structure-stage repairs independently verified (2026-11-07)

Parent inspected the two test-only repairs and replayed all declared focused acceptance:
**101 tests across two suites pass**, scoped lint and whitespace pass, and the full test-hygiene
scan checks 1,402 files with zero new violations. The 219 unchanged comparison-base findings remain
unchanged; no baseline or exemption was written. Worker responses use bounded event waits while
retaining early-exit/error refusal, the eight-second response deadline, actual settlement and the
single-winner/key-integrity assertions. Held, missing and done claim outcomes are independent
parameterized cases with unconditional exact phase-array expectations; the missing case still
requires an empty operation list, not merely a missing first phase.

Together with the precise seven-occurrence fixture inventory entry, both observed structure-stage
failures are repaired and their focused checks pass. Production and profile source bindings, the
prepared toolset and prior immutable evidence are unchanged. The integrated authoritative gate is
required again for the new complete staged tree; the earlier failed run is retained as a failure,
not relabelled as acceptance. No push or deployment is included.

## First exact full-gate attempt stopped at structure checks (2026-11-07)

The first authoritative `ci:all` attempt ran against staged tree
`351b3db5ce6e6bbaa85085018141bd13efa0df28` and exited 1 after approximately 75.9 seconds. The
candidate tree remained unchanged. This failed run creates no full-gate acceptance; later test,
browser and visual commands are not qualified by it.

The structure stage identified seven unclassified occurrences of the frozen backup wire identifier
in the existing encrypted-restore edge fixtures, plus four test-hygiene findings in two key-lifecycle
fault suites. Parent added one precise `test_fixture` inventory entry with expected count seven and
a compatibility rationale. The rename checker and scoped lint then pass; no wire bytes, rename
checker or allowed classification rules were changed. This is required fixture inventory, not a
dead-code, coverage or complexity baseline waiver.

A bounded test-only follow-up addresses the worker-response deadline's manual promise wrapper and
three conditional assertions in the held/missing/done persistence cases. It must preserve the real
worker race, explicit deadlines, settlement and every mode-specific expectation. No production,
profile, package, configuration or gate-checker changes are authorized by those repairs. Their
focused acceptance and the new complete-candidate full run must pass before local gated closeout.
The prior fixture profile and prepared toolset remain preserved; no push or deployment occurred.

## C07-c fixture qualification complete; local-only exact-gate boundary (2026-11-07)

Parent inspected and froze the six completed integration/profile files, then independently replayed
their declared acceptance: **10 tests across two suites pass**, scoped lint and whitespace pass, and
the standalone profile completes **16/16 cases with 13 crash barriers** in approximately 43.9 seconds.
All case roots are cleaned after confirmed child settlement; no retained case IDs or fixture roots
remain. Source hashes are unchanged across the replay. Independent read-only review closes all four
harness findings and reports no remaining must-fix within that six-file scope.

The profile proves fresh-process create/export/ACK commit boundaries, terminal replay without
provider/consumer repetition, persistent lease and crashed-rotation fences across fresh processes,
permitted explicit historical decryption, two-process single-claimant execution, and the controlled
real-journal/rebase regression. Both race participants read before claiming, only one enters the
provider, the loser refuses, and the winner succeeds. The journal case reads while a real private
mode-0600 SQLite journal exists, observes deletion after commit and finishes the disjoint lease
without repeating provider work. Payload checks bind independently expected plaintext and hashes,
public canaries and actual protected-key/recovery/SQLite exclusion, not only reported success flags.

The prior combined C07-a/b/c corpus retains **274 passing tests across 15 suites** and raw 100% on
all **11** unchanged production modules. The changed integration/profile delta is replayed separately
above; do not describe the two runs as a single larger test run. Global Knip, file-size, complexity,
architecture and coverage-ignore checks now pass without new baselines or exclusions. Parent also
checks the untracked files directly: each is below 800 lines and each function is at most 120 lines.
No production library or accepted C06 resource qualification was changed or regraded.

The source-bound focused qualification receipt is
`3e1455b2c3c423b167e4815a59f2d8b4c6456d33fc8710d48c408df8bc66df25`.
It explicitly distinguishes focused acceptance from the authoritative full gate. The checkout's
borrowed dependency tree lacks its default SQLite binding; its no-override diagnostic therefore
fails honestly and is not promoted to acceptance. The separately prepared EX02 dependency opens
real SQLite 3.53.2 with default native resolution. The final exact-candidate gate must use that
prepared dependency tree and exercise the new tests without a host-specific binding override.

The required local closeout is the complete staged candidate passing
`npm run ci:all -- --scratch-parent <approved-private-media-scratch>`, followed by a local commit of
that identical tree with the required author/committer identity. The private exact-candidate receipt
and verified commit are the authority for that gate outcome; this source entry does not pre-assert a
successful full run. Identical-tree receipt verification must not be confused with another fresh run.
The already verified toolset is retained, not rebuilt. No push, PR, upstream merge or deployment is
part of this closeout, and none is implied by fixture qualification.

C07-c's disposable-fixture proof is not full BW-C07 completion, real key custody, Owner restoration
acceptance or live runtime authority. Physical power loss, malicious same-UID/root mutation,
hardware/other platforms, live keys/providers/schedules and comprehensive memory zeroization remain
unqualified. Live-key custody/activation, scheduling, production recovery-format adoption, C08 recovery
and public cutover retain their existing holds.

## Fresh parent continuation admitted; qualification resumed (2026-11-06)

The Owner sent **Continue** as a normal new message in the parent chat. The subsequent native
same-child continuation was accepted as a background task for the retained profile session. No
counter reset, replacement writer, model change or configuration edit was used. This confirms
admission, not implementation completion or C07-c acceptance; parent will reconcile the terminal
result and independently replay its exact acceptance commands.

The task retains its original new integration/profile-only file ownership, including the missing
standalone driver and meta-test, and must close the four independently reviewed harness findings
below. Production remains frozen. The completed EX02 preparation, combined 274-test strict proof
and settled store-harness checks remain preserved; no copying, preparation or unchanged resource
qualification is restarted. The final authoritative local gate and gated commit remain outstanding.
No push, PR, upstream merge, deployment, live-key activation or scheduling is authorized by this turn.

## Integrated focused proof complete; native profile continuation blocked (2026-11-06)

The fresh worktree-private EX02 preparation completed successfully in 319 seconds. Parent independently
resolved the toolset read-only, verified unchanged readiness and bound its source digest to the current
six manifest inputs. The source digest is
`2911a2ac15a4b71fb86b7e44e0bc97f0c04b50d5d29ffde4f28643d347d5c571`; toolchain and dependency
digests are recorded in the private preparation evidence. Preparation is complete and must not be
repeated merely because a specialist paused. Existing toolsets and recovery snapshots remain intact.

The retained profile execution stopped with `OMOS_INFERENCE_SAFETY_PAUSE`. Parent preserved its four
partial files and independently replayed the real integration test: **one test passes**, as does scoped
lint. The driver `tests/profiles/blue-whale-c07c.profile.js` and meta-test
`tests/blue-whale-c07c-profile.test.js` remain absent. This partial integration exercises a fresh
coordinator, not a fresh Node process, and does not establish process-crash safety.

Parent then ran the combined C07-a/b/c diagnostic corpus: **274 tests across 15 suites pass**, with
raw 100% statements, branches, functions and lines on all **11** key-lifecycle/material/publication
modules. Source hashes were stable throughout; all raw coverage counters were independently checked.
Scoped lint, file size, complexity and architecture checks pass. These are integrated focused proofs,
not an authoritative full-gate receipt or completed C07-c qualification.

Independent read-only review found four must-fix issues in the unfinished process harness:

- The supervisor awaits its barrier callback without a deadline, allowing an owned child to remain
  blocked beyond both declared time limits.
- After a terminal result, malformed, extra or over-limit stdout and inconsistent exit/signal status
  can escape the completion checks.
- The post-commit ACK audit changes the original request's expected revision, proving conflict instead
  of exact terminal replay.
- The supervisor's metadata allowlist rejects the lease audit's fixed `lossCode` and `activationCode`.

These are test-harness findings, not new production defects. Preserve the paused writer's scope and
finish its missing driver/meta-tests plus these corrections only after supported admission. Parent
made one separate, bounded correction to the already settled store-concurrency test: use
`require.resolve` for its actual subprocess worker rather than a dynamically joined filename. The
same **10** focused harness tests and lint pass afterward. No Knip baseline was added. The supported
global dead-code check now reports only the two unfinished profile helper entrypoints, which still
need their real driver linkage; the check remains failing, not waived.

Read-only recovery inspection and parent source verification establish that a safety-paused child
requires a genuine fresh external parent turn followed by verified parent-authorized native resume.
An internal completion notice, synthetic prompt, counter reset, replacement writer or model change
must not substitute. The parent owns recovery; the Owner must not be sent to a hidden child session.
No re-arm, configuration change or coordinated-update activation was attempted. The next required
external input is a continuation here; normal native admission must still verify eligibility.

The project is paused at that boundary after the unblocked verification above. The authoritative
`ci:all` command and final gated local commit remain outstanding because the candidate is incomplete
and the dead-code check is not green. The existing commits are local preservation/integration
checkpoints only. No push, PR, upstream merge, deployment, live-key activation or scheduling occurred.

The Owner subsequently selected **Continue** on the parent question card. Parent attempted exactly
one same-child native resume, but admission still refused with the loop-safety `permit-cap` category:
that card response did not establish the external parent admission required by the host. No writer
was started and no retry, reset or replacement followed. Recovery now requires a normal new message
in the parent chat rather than another card response; the next native attempt remains subject to
host verification. All prepared toolset and focused-test evidence above stays preserved.

## Local checkpoint and latest-remote merge complete; gate pending (2026-11-06)

Parent committed the preserved 144-file source tree as local checkpoint
`82d4bbab4c50ab8c0b759d71f7c3935682dfe911`, then normally merged fetched `origin/master`
`e590b9e4b061ef378355cd64ed11f216f401648f` without conflicts. The local merge commit is
`5c8cd936098b0cf0eebdb851194952533de50d49`. Both commits use the required command-scoped Marcos
Santanna author/committer identity; no reset, stash, rebase or discarded work was used. The generated
index is current across 47 trackers. Incoming resident collection changes are non-visual and retain
the existing design intent. No code was pushed, published or deployed.

These are preservation/integration commits, **not an authoritative gate receipt or C07-c acceptance**.
The interrupted profile's existing fixture helper is preserved in the checkpoint; its remaining
worker, test entries and driver are being completed in the retained, normally admitted specialist
session on the merged base. Production C07-c bytes remain frozen with the prior strict unit and
independent-review proofs. A separate read-only lane is locating verified preparation artifacts and
tool prerequisites; the actual fresh controlled-toolset preparation and full gate remain parent-owned.

The final local candidate must finish the outstanding qualification, pass the repository's exact
full local gate and be committed without any deployment or upstream publication. Older delivery
authorization below is historical and does not override this explicit no-deploy boundary.

## Latest remote, local commit and gate authorized — no deployment (2026-11-06)

The Owner superseded the earlier delivery boundary: **"Let's now bring in the latest from remote and
go for a commit and gate, no deploy"**. Fetching the latest remote is now authorized immediately;
the requested result is a preserved local checkpoint, normal remote integration, completion of the
remaining qualification and an authoritative full local gate on the integrated candidate. Do not
deploy, publish, push, open a PR or merge to the upstream branch as part of this local-only closeout.
Live keys, scheduling, production recovery-format adoption, C08 recovery and public cutover remain held.

Parent fetched `origin/master` at `e590b9e4b061ef378355cd64ed11f216f401648f`, six commits ahead of
the frozen branch base. The 103-path incoming delta overlaps the dirty tree only in the generated
project index; it does not overlap C07-c implementation paths. Fetch changed no worktree files or
index entries. Latest gate and delivery policies were inspected from the fetched Git objects.

The old test-only dispatches retained unconfirmed running labels after the tool-host restart. Parent
verified the correct tool-host process (distinct from the CLI shared service), its start after both
last child updates, empty current admission queues and no listed target foreground execution, then
used supported cancellation to settle both abandoned handles. Their retained sessions and all files
were preserved. This does not mark qualification complete or clear any guard manually.

Before integration, parent preserved all **144** selected public source/test/documentation files:
118 unchanged files reuse the already verified baseline copies and only 26 new/changed files were
copied. The interrupted harness passes its focused **10 tests** and scoped lint. The real-process
profile is unfinished: its fixture helper exists, but worker, driver and integration test entries
still need completion. A local preservation commit is therefore a checkpoint, not C07-c acceptance;
remaining work and full-gate blockers must be completed before the final gated commit is reported.

The worktree-private controlled toolset is absent. New ZIP package inputs and the incoming gate-policy
changes require explicit fresh preparation; borrowed focused-test dependencies are not full-gate
evidence. Preserve existing toolsets, receipts, backups and other worktrees. No reset, stash, rebase,
discarded edits or automatic deployment is authorized.

## C07-c core units verified; production review closed (2026-11-06)

Both core implementation lanes are now independently parent-replayed and frozen:

- **Store:** 61 tests across four suites; raw 100% statements, branches, functions and lines on each
  of its three modules; scoped lint and source-stability checks pass.
- **Coordinator:** its Owner CLI execution ended successfully; parent inspected that terminal and
  replayed 65 tests across two suites, with raw 100% on each of its three modules and passing lint.
- The already verified 20-test shared contract and all pre-existing source bindings remain preserved.
  These are separate focused proofs, not a new combined-corpus/full-gate receipt.

Independent review **closes C07C-R1 and C07C-R2** and approves the frozen production simplifications
within canonical admission, phase and lifetime invariants. Parent rechecked both source snapshots and
all six live production hashes without repeating still-valid tests. This is narrow source-delta
closure, not complete C07-c acceptance or deployed/runtime evidence.

Two non-overlapping test-only lanes continue while production stays frozen. The retained store fixer
is adding bounded JSON/barrier waits, owned child close/termination settlement and explicit child
environments to the concurrency harness. The retained coordinator fixer owns only new real
SQLite/model/material integration and fresh-process crash/race/profile files. It must exercise real
recovery export/ACK/rotation, old-archive decryption, persistent holds and exact replay; no production
workaround or duplicated coordinator is authorized. Parent owns final integrated replay, static and
dead-code checks, evidence qualification and the local checkpoint before remote reconciliation.

No C07-c milestone, full BW-C07 completion, full CI, merge, deployment, live-key activation, scheduling
or C08 recovery is claimed. OMOS remains the separately completed planning-only handoff for the
coordinated update.

## Owner terminal revivals running; OMOS remains planning-only (2026-11-06)

The Owner sent the supplied continuation prompts directly to both retained writer sessions, then
instructed **Continue** in the parent. Native V2 `session.active` confirms both are running; the
OpenChamber status adapter reported idle and must not be used as settlement evidence for these
CLI-driven executions. Parent will not prompt another writer, inspect changing source for acceptance
or reuse the earlier frozen source as qualification of new edits. Bounded native idle-completion
subscriptions are established separately for each run, without model prompts or polling loops.

The returned OMOS session result was reconciled against the Owner's explicit instruction there:
**"So this in planning for now we have a coordinated update going"**. Its accepted source lane remains
clean at `47c97721`; it did not implement, qualify or activate a new fix. A read-only follow-up requests
the actual sixteen-case comparison and regression handoff for that coordinated update, not another
implementation lane. The BW objective, local-checkpoint-before-remote sequence and unrelated holds
remain unchanged. Each writer's final artifacts, reviewed findings and exact acceptance must still be
independently reconciled after native completion.

The requested OMOS planning comparison is now complete and parent-reconciled. All **sixteen**
historical patch records retain one update operation, one modified file, nonzero changes and complete
diff hunks whose parsed counts match native metadata. Parent independently rechecked the immutable
record hashes, the four cited `47c97721` source files and all seven proposed regression-test paths.
No additional classifier implementation gap is demonstrated by these shapes; no duplicate fix lane
is warranted. This is static matching, **not execution of the sixteen cases through a native bridge**.
The complete after-hook structured carrier and resolved targets were not retained, and the coordinated
update candidate identity is not supplied. Candidate-specific bridge/regression qualification remains
owed by that update; the result cannot be labelled activation-only. No tests, plugin imports, source
changes, activation or pause recovery were performed for this planning handoff.

Both CLI idle-wait requests later exited 1 after about 360 seconds, before the parent-imposed
1200-second bound. Their raw error text was not retained, so timing alone does not establish a
specific timeout cause. One authoritative native active-session query after both failures still
reported both writers running. The failed waits are not writer completion/failure evidence, and no
new source acceptance, duplicate prompt or automatic retry was started. A bounded read-only source
investigation now checks a supported completion-observation route; writer ownership stays reserved.

That investigation did not establish a version-matched SDK observer: its suggested paths differed
from the running server's advertised API. Parent rejected those routes and ran one bounded, filtered
probe of the actual global event endpoint. The CLI produced no incremental output during 20 seconds;
no raw/unrelated events were retained and no reliable push observer is claimed. The authoritative
post-probe query found the store execution ended and the coordinator still running.

Parent reconciled the store's failed CLI terminal record, froze its eight files and ran acceptance:
**48 tests pass and one guard fixture fails**; lint/whitespace pass, and the filesystem module has raw
100% coverage, but overall strict coverage remains below 100%. The failing test incorrectly rejected
a legitimate store-revision-one/model-revision-zero CREATE INTENT. Parent made only bounded test-helper
corrections: admit that crash state, reject a genuinely missing claim revision, build INTENT with null
outcome, and align an early-receipt fixture's operation ID so its intended revision guard is reached.
The exact previously failing case now passes; no production validation was weakened.

The same retained store fixer was then normally admitted for remaining strict coverage and full
C07C-R1 closure, including journal disappearance races and a separate-process regression. This is a
tracked continuation, not a replacement writer or guard reset. The coordinator's running lane remains
reserved and untouched. Current edits remain unqualified; no full 49-test success, integrated
acceptance, native completion coverage, OMOS activation or remote delivery is inferred.

## C07-c guard false positives verified; normal continuation admitted (2026-11-06)

The requested forensic audit establishes **false-positive progress accounting in both writer
sessions**, not a broken cap. In each final eight-response window, every response was followed by a
successful distinct native patch: store **+69/−38 lines**, coordinator **+200/−18 lines**. All sixteen
acknowledgments repeated an earlier success message even though the mutation inputs and payloads
differed. The installed guard deduplicated textual output, so none earned mutation credit. No rejected
patch, no-op or test command occurs in either window; the configured cap of eight then latched normally.

Parent independently verified **32 actual read-only database records**, **16 source bindings**, both
unchanged paused guard records during extraction and **16/16 extracted installed-predicate replays**
with exit zero. The eleven partial BW source files still matched the parent-frozen files and hashes.
The sanitized private evidence manifest SHA-256 is
`2c806431f32fba3191418917886a5d26ad2855e327645f5854c225c0e22c3221`; canonical evidence SHA-256 is
`cec255a534350f4421596ae8d3d5134c87c15307cf2a22b2fcbbc049324ee196`. This establishes the observed
classification defect, not full native-bridge fix qualification or installed-plugin activation.

The Owner-requested new **Fix inference progress** session received the evidence and exact bounded
OMOS handoff. Ordinary session creation failed because agent configuration was unavailable; a
supported fork of the completed user-owned OMOS session succeeded, preserving its established
context/model. It owns OMOS source/regression/review/local qualification, not BW files or runtime
guard manipulation. It must first test whether the existing qualified local fix already covers these
real cases and avoid duplicate implementation. Earlier keep-local/no-activation/publication holds stay.

Following the genuine external Owner instruction to investigate and then continue BW, both retained
writer continuations were **admitted through the existing guarded parent-resume path**. These are
launch/admission results, not completed repairs or passing tests. No manual counter reset, replacement
BW writer, forged child user message, model switch or installed-plugin change was used. A missing
parent-recovery bridge is therefore not established by the earlier refused question-answer attempt.

The subsequent coordinator repair execution also stopped at `permit-cap`. Parent confirmed it
stopped, preserved its six-file candidate and delta, and independently replayed acceptance:
**32 tests pass**, lint/whitespace and scoped size/complexity/architecture pass without warnings,
but strict coverage still exits 1 at **82.54% statements, 83.82% branches, 100% functions and 85.48%
lines**. Inspected causal cases now cover disjoint decryption plus candidate mutation, preservation
of intervening model state and historical decryption during INTENT/EXPORT_BOUND/HOLD. Those are
real C07-a transitions with an injected store, not SQLite or fresh-process crash qualification.
The later pause has a separate read-only guard checkpoint; the original forensic receipt is not
rewritten as evidence for another execution. Store and OMOS work continue independently; no new
automatic resume, guard reset or overlapping coordinator writer was started.

The store repair subsequently reached another guard pause too. Parent confirmed stopped/idle state,
froze the six-file delta and replayed the actual SQLite-backed unit with an explicit private fixture
root: **43 tests pass**, lint and whitespace pass, and the undefined helper plus three host-private
test-path literals are corrected. Strict coverage still exits 1 at **89.64% statements, 87.5% branches,
100% functions and 93.78% lines**. The fault test is **859 lines**, requiring a clean split; the size
warning is not waived. Neither implementation is accepted or automatically re-armed.

With both BW writers stopped, parent froze a combined **23-file public-source/test/contract
snapshot**, independently checked every hash and launched an independent read-only security review
of persistent-state, authority, uncertainty, lease/CAS and source-delta risks. The separate OMOS fix
session continues independently. These unblocked reviews do not resume a paused writer or substitute
for strict coverage, real-process crash/race qualification, final acceptance or delivery.

Independent review identifies two medium-priority **must-fix** availability defects. Parent rechecked
the frozen hashes and **causally reproduced both** against unchanged source with exit zero:

- **C07C-R1:** a real separate writer held a valid current-UID, mode-0600, single-link SQLite rollback
  journal during its authorized claim transaction. Another public store read returned
  `C07C_UNSAFE_PATH` before SQLite locking could establish a view. Releasing the writer let its
  transaction commit, after which a fresh read passed. Concurrent-boundary journal admission must
  preserve safety checks without treating legitimate journal activity as permanent corruption.
- **C07C-R2:** with real SQLite and the accepted lifecycle model, an injected uncertain old-key
  decryption created a persistent per-key HOLD. A fresh store/coordinator then refused authorized
  decryption of a different active key before any provider call, leaving the original HOLD unchanged.
  The coordinator must retain the held key's reservation without globally fencing unrelated recovery.

The reviewer performed static inspection only; parent owns actual execution and hash verification.
Its source-delta review found no additional material weakening in the examined store-files guard
removals under the existing factory invariants. Direct utility tests do not establish factory-path
reachability. Both findings remain **unfixed**, alongside strict coverage, test splitting and full
fresh-process qualification. The review does not accept C07-c or authorize bypassing the writers'
runtime pauses; the separate OMOS session remains the active correction lane for the guard issue.

C07-c remains unaccepted: the recorded functional, strict-coverage, portability and per-key defects
must be corrected and parent-verified, followed by real fresh-process crash/race qualification,
independent review and a local source-bound checkpoint. Only then refresh remote and carry the
authorized integrated delivery cycle through completion. Historical receipts and unrelated holds
remain unchanged.

## C07-c authorized, followed by one integrated delivery cycle (2026-11-06)

After the proposed restart-safe coordination slice, the Owner instructed: **"Let's do it, once this
step lands, then pull the latest from remote and do the full deployment cycle autonomously"**.
This authorizes local implementation, focused qualification, independent review and a preserved C07-c
checkpoint first; only then refresh and reconcile remote changes and complete the integrated exact
candidate gates, publication, merge, deployment, verification and safe cleanup. The earlier CI and
delivery holds are superseded for that integrated cycle, not retroactively for historical receipts.

The observable C07-c outcome is: after interruption at any key/export/acknowledgment boundary, a fresh
process resumes the same operation where completion is provable or exposes a **persistent
recovery-required hold**. It must not silently replace a key, forget uncertainty, adopt an ambiguous
file or fall back to another key. Reuse the accepted C07-a model and C07-b adapter, prefer new modules,
and persist only public lifecycle, revision and pending-operation metadata. Material, transient manual
passphrases, authorization context and raw errors must not enter the store or evidence.

### Execution sequence and fixed boundaries

- [x] Fix the persistence/coordinator contract, owned paths and focused crash/concurrency evidence.
- [ ] Implement and independently qualify the complete disposable-fixture C07-c vertical slice.
- [ ] Preserve the accepted local checkpoint, then refresh and reconcile the latest remote changes.
- [ ] Review and gate one integrated candidate, merge, deploy dormant code and verify the live result.
- [ ] Reconcile the tracker and delivery evidence; remove only provably merged, clean owned artifacts.

Automatic recovery needs positive completion/ownership proof. Key publication and lifecycle commits
are separate transactions; uncertain publication or closure must remain held across fresh processes.
Rotation is future-encryption-only, with historical decryption keys retained and no fallback claim.
Read-only architecture review selected the existing SQLite dependency, short immediate CAS
transactions, durable intent and conservative persistent holds. The
[C07-c feature contract](../features/blue-whale-bw-c07c-restart-coordination.md) fixes the shared API,
schema, phase ordering, ownership and generated crash/concurrency evidence path.

The first pure shared-contract unit is parent-verified: **20 tests pass**, raw statements, branches,
functions and lines are **100%**, and scoped lint/whitespace checks pass. The parent inspected both
new files, replayed the exact command and checked every raw counter. Its source SHA-256 is
`a4e2ef960a2356b397a33341fea9c58323e41c632d4516daeaa8eb9667c97ad6`. This is a bounded dependency
checkpoint, not C07-c acceptance. Disjoint store and coordinator implementation lanes now consume
that frozen contract; real process-crash qualification, independent review and the local receipt
remain owed. Parent also verified a compatible existing private SQLite binding through a closed
in-memory probe; no installation, rebuild or qualified-toolset mutation was needed.

Fixtures continue to use the previously approved private media scratch. Existing uncommitted
C05/C06/C07 work, accepted source bindings, immutable qualification receipts, recovery snapshots and
other sessions' dirty work must be preserved. No reset, stash, rebase or discarded edits are allowed.
Only changed inputs require targeted requalification; do not repeat accepted historical resource runs
or claim those receipts qualify changed bytes. The local preflight preserved all 120 dirty source,
test and documentation files and verified 42 accepted C07-a/b, validation, tool and receipt bindings.

The later deployment includes dormant code only. Live-key activation, scheduling, production
recovery-format adoption, separate C08 recovery and public-repository cutover remain outside this
authorization. Full BW-C07 and Blue Whale are not complete. Earlier sections below retain their
historical scope and holds; this section is the current authorization record.

## C07-c both writers runtime-paused; verified resume checkpoint (2026-11-06)

The independent store lane also stopped with **`OMOS_INFERENCE_SAFETY_PAUSE`**; native inspection
confirms both executions stopped and both sessions are idle. Parent preserved and inspected its six
new files and independently replayed its declared commands using the verified native SQLite binding.
The store has **23 passing tests and one failing test** across two suites. The failure is an undefined
`assertMetadataSame` helper in the cancellation/loss path, also caught by scoped lint. Strict coverage
fails at **80.67% statements, 77.26% branches, 98.6% functions and 87.22% lines**. This is not accepted.

The scoped size, complexity and architecture checks pass for all eleven partial store/coordinator
files, without warnings or baseline entries. Store tests also contain three host-private scratch-path
literals; these must become explicit disposable fixture inputs before publication or full acceptance.
Neither passing static checks nor partial functional coverage substitutes for the missing correctness,
strict coverage, portable fixtures, real-process integration and independent review.

Both interrupted source sets, command exits, raw coverage and known correction lists are retained in
separate private reports. The shared-contract unit remains verified and unchanged. No pending runtime
pause was cleared by another model, a replacement session, config changes or artificial progress.
Further writer work is blocked on legitimate runtime clearance; the already authorized objective is
unchanged. After clearance, resume the retained sessions from these files rather than repeating the
completed contract, copying or historical qualification. No remote refresh, publication, deployment,
live-key/schedule activation or C08 recovery occurred.

The Owner selected **Continue retained sessions** in the parent. Both supported native continuation
attempts were refused at admission with `permit-cap`: the host requires a distinct external user
message **inside each paused specialist session**. Parent-session authorization does not satisfy that
runtime boundary. Neither refused prompt reached a writer; no replacement session or alternative
message transport was used to impersonate external user input. A private retained-session handoff
contains the exact owned-path correction lists and acceptance commands for direct Owner continuation.

The Owner subsequently confirmed that the client **cannot access those child sessions**, so direct
child-session interaction is not a workable handoff. A separate read-only lane is checking installed
host/plugin recovery interfaces and the existing local-only patch for a supported parent-authorized
route or a precise missing capability. No paused writer is restarted, no tool-created message is
presented as external human input, and the earlier keep-local/no-activation plugin decision remains.

The Owner then instructed: **"Investigate if it was legit, if not collect evidence and send that to a
new session to investigate and fix the issue in OMOS. Then continue BW"**. A separate read-only
forensic lane now compares the actual two executions' model/tool events and guard progress credits;
productive partial files alone do not prove a false pause. If a false positive is established, the
parent will dispatch the source-bound evidence and bounded correction to a new user-owned OMOS
session, then continue BW through supported runtime admission. No installed-plugin activation or
safety-policy relaxation is inferred from this diagnostic handoff.

Parent has reconciled the recovery-interface report against installed code and artifact hashes.
The installed implementation already contains a parent-authorized resume path, conditional on exact
ownership, hydrated/authorized episodes and parent recovery freshness. The observed refusal proves
eligibility was false at that attempt, **not yet why**; a missing bridge must not be assumed without
event/state evidence. The earlier local mutation-progress patch affects future credits and explicitly
cannot clear an already latched pause. Both BW source sets remain preserved and unaccepted.

## C07-c coordinator interrupted; partial candidate not accepted (2026-11-06)

The coordinator lane stopped with **`OMOS_INFERENCE_SAFETY_PAUSE`**. Native inspection confirms the
execution stopped and its session is idle. Parent preserved and inspected its five new files, then
independently ran the declared commands: **24 tests across two suites pass**, but strict acceptance
**exits 1** at **81.02% statements, 80.63% branches, 95% functions and 85.19% lines**. Scoped lint
also exits 1 for an unused import; whitespace passes. No threshold or safeguard is waived.

Parent metadata-only probes also confirm two availability gaps in the partial coordinator: it refuses
historical decryption during a different crashed-candidate INTENT, and it blocks an unrelated
candidate creation during an old-key decryption lease. These need causal corrections against the
fixed per-key reservation contract, not relaxed safety or fabricated completion. Interrupted source,
raw coverage, command exits and probe evidence are retained separately from accepted receipts.

The independent store lane remains active with its own non-overlapping ownership. Coordinator
correction, strict coverage, integrated fresh-process crash/race qualification, independent review and
the C07-c receipt remain owed. No replacement writer, model switch, retry-chain restart or runtime
pause bypass was used. Remote refresh and delivery still follow the accepted local checkpoint.

## C07-b locally qualified — fixture adapters only (2026-11-06)

The authorized local slice is complete: **126 focused tests across seven suites pass**, with raw
**100% statements, branches, functions and lines on each of the three new backend modules**.
Independent security review closes all six findings and approves the narrow source-cleanup delta;
the final independent evidence audit approves bounded local C07-b acceptance with no artifact mismatch.
Parent freshly reconciled every source/tool/evidence hash after the audit. Reviewers performed static
read-only analysis; command execution, raw-counter verification and hashing remain explicitly parent-owned.

The final same-source candidate also passes scoped source/test lint, size with no warnings or waivers,
complexity, architecture, whitespace and documentation checks. The **global Knip gate passes with zero
findings and zero baseline entries**. The fault entry is 632 lines and every new test/helper remains
below 800. Corrected causal cases cover real fake-Buffer admission, branded-dependency owned cleanup,
nested-root rejection, uncertainty/close fencing, alias/placement/nonblocking boundaries and actual
two-worker no-replace publication. Integration verifies the actual passphrase bytes are absent from
every decompressed legacy/plain and selective payload and completes a tiny recovered-key C06 round-trip.

Frozen `c07b-candidate-20261106-r2` evidence binds **15 new source/test/helper/feature files**, six accepted
C07-a integration bindings, twelve validation sources and six resolved tool/library identities. Earlier
failed candidates remain historical evidence, not rewritten successes. Final `receipt.json` SHA-256:
`935485c7ba105656712518a90bd9e3cabb14b522862c32d7707a004710010d25`.
Source-manifest SHA-256:
`935624dbcde97ae7fa0101aa25abf0d38afd675cf83e88d7d2b2d1d825f93de8`.
Raw coverage SHA-256:
`37bea50c542f97929a459d9ef939f7557ac1e4859f46b68595ab9e84fe7b6bd6`.

Other 145 R9 sources/four tools, the two separately authorized export-after hashes, accepted C07-a
bindings and all three historical receipts remain preserved. The inherited-export follow-up stays
closed through its own exact export-only/focused requalification evidence. No new native/resource
profile or retroactive R9/global-gate regrading is claimed for the changed export bytes.

Acceptance is **dormant generated-fixture adapters and local candidate recovery records only**, not a
live keystore, production recovery-format adoption, authentic lifecycle authority/CAS, custody proof,
schedule activation or comprehensive memory zeroization. Full C07 and Blue Whale are not complete.
All work remains local and uncommitted; full CI/full-suite/release gates, commit/publication/deployment,
operational key use/activation/scheduling and C08 recovery remain held. The project is paused pending
explicit next-slice authorization. The separate OMOS fix session does not expand these boundaries.

## C07-b strict scoped coverage achieved; final evidence stabilization (2026-11-06)

Parent independently passes **126 tests across seven suites** with raw **100% statements, branches,
functions and lines on all three new modules**. The previously masked byte negatives now supply
trusted placement assertions; genuine fake-Buffer, branded-dependency cleanup and nested-root cases
exercise the retained guards. Independent review approves the four narrow source simplifications and
keeps all six security findings closed. A bounded parent addition verifies generated passphrase bytes
are absent from every decompressed legacy/plain and selective payload, alongside inventory controls.

The first final static sweep found two test registration exports that Knip did not recognize through
inline CommonJS member calls, plus a stale generated project index. The registrations now use ordinary
named imports without changing their cases, exports, baseline or behavior; index regeneration and
final same-source replay follow. This intermediate evidence is retained, not rewritten as a pass.
Final static/source reconciliation, independent evidence audit and a scoped local receipt remain owed;
no full-CI/release, publication/deployment, live keys/activation/scheduling or C08 recovery is implied.

## C07-b clean test split verified; final causal/delta follow-up active (2026-11-06)

Parent independently confirms **124 passing focused tests**, unchanged production during the test-only
unit and a real clean split: the fault entry is 632 lines and all scoped test/helper files are below
800. Strict coverage still failed. Parent probes showed that two supposedly unreachable paths were
real malformed-Buffer and branded-dependency cases; those guards are retained and causal tests are
being corrected rather than weakened. Ordinary nested invalid-root cases cover another path check.

Only narrow, proven redundant/default fallback code was subsequently simplified by the integration
owner, with source frozen for independent delta review. Test-only causal completion and that bounded
review now run independently. The six earlier frozen-source findings remain closed subject to delta
reconciliation; exact strict coverage, final static checks and source-bound evidence audit/receipt are
still required. No milestone acceptance, waiver or operational/CI/publication/C08 authorization changed.

## C07-b six frozen-source security findings closed; acceptance pending (2026-11-06)

Independent review explicitly closes **R1–R6 in the frozen implementation**, with no new must-fix
security issue. Parent verified the frozen source/contract bindings and recorded the reviewer’s
static-only role separately from parent hashing/execution. This is not acceptance: malformed-byte
negative tests must supply the required placement assertion to reach their intended guards; strict
100% coverage and a clean fault-suite split remain required. The reviewer also identified only narrow,
provably redundant guards eligible for simplification, without weakening canonicality or input checks.
Any such production delta requires bounded independent follow-up before final evidence qualification.
The test-only writer remains active; production is unchanged and all operational/CI/C08 holds stay.

## C07-b filesystem unit parent-verified; final review/test completion active (2026-11-06)

Parent inspected the namespace/ancestry/alias/nonblocking implementation and independently replayed
the focused unit: **82 tests across four suites and scoped lint pass**. The integrated seven-suite
run passes **111 tests**, but strict coverage still **exits 1** at **97.85% statements, 96.4% branches,
100% functions and 98.96% lines**. The 857-line fault-test entry also still needs a clean split; a
small aggregation wrapper alone did not resolve that soft-size finding. Neither requirement is waived.

The fourteen-file public-source snapshot and parent evidence are frozen in
`c07b-filesystem-20261106-r1`. Independent final review is checking all six security findings against
that snapshot while a separate **test-only** lane completes meaningful coverage and clean test sizing.
Production edits are prohibited during this parallel review; any required correction must be separately
reconciled and re-reviewed. Scoped production size/complexity/architecture pass; final global static
and evidence qualification remain owed. C07-b is not yet accepted. Historical receipts/bindings and
all operational, CI/full-suite/release, publication/deployment and C08 holds remain unchanged.

## C07-b publication/Buffer unit parent-verified (2026-11-06)

Parent inspected actual changes and independently replayed the bounded R1/R2 command: **65 tests
across three suites pass**, scoped lint passes, and the retained R3 recovery-result cleanup case also
passes. The new helper covers combined unknown publication plus directory-close uncertainty, preserved
fenced outcomes, hostile Buffer properties/species and invalid-container admission. This is focused
unit verification, **not final security closure or C07-b acceptance**. Source-stable local evidence is
retained in `c07b-r1-r2-20261106-r1`; no strict-coverage/global gate claim is attached to this unit.

The retained writer now implements the settled detected-alias, trusted-ancestry/placement-barrier and
nonblocking-read corrections, with causal tests and clean fault-suite splitting. Final integrated
strict coverage, independent security closure and source-bound evidence qualification remain owed.
The separate OMOS fix session remains outside BW ownership; all earlier operational/CI/C08 holds stay.

## C07-b filesystem security repair contract settled (2026-11-06)

Independent static clarification fixed the remaining detected-alias comparisons, exact trusted
ancestor ownership/write/sticky policy, namespace revalidation barriers and nonblocking type-admission
criteria. The feature contract records these fixed acceptance rules. Parent verified the frozen
review bindings, a six-case pure ancestry predicate matrix and safe permissions along the approved
fixture-media ancestry; no host permission change or live-writer read was needed. This is design
clarification, not code verification or independent security closure. Its implementation follows the
currently active bounded publication/Buffer unit; no overlapping writer was started.

## C07-b explicitly resumed; OMOS fix delegated separately (2026-11-06)

The Owner requested that the progress-credit defect be handed to a **new dedicated session with all
evidence/findings**, then instructed **resume BW work**. The complete handoff and immutable diagnostic
artifacts are available to the separate user-owned **Fix progress credit** session. Ordinary session
creation failed on host agent-configuration selection; a supported fork preserving the established
agent/model succeeded without a configuration or safeguard override. That session owns plugin source
correction, regression coverage and independent local review—not BW files or live runtime activation.

Parent verified the paused C07-b source bindings unchanged and resumed the retained fixer for a
bounded publication-outcome/Buffer-admission security unit. A separate read-only security lane is
settling the remaining alias, trusted-ancestry/placement and nonblocking-read repair contract against
frozen source, not live writer files. Causal regressions and parent command replay are required after
each writer terminal result; integrated strict coverage, final independent review and source-bound
evidence qualification remain owed. C07-b remains unqualified, not accepted or operationally active.

All existing generated-fixture, private-root, no-live-key/activation/scheduling, CI/full-suite/release,
commit/publication/deployment and C08 recovery holds remain unchanged. The separate plugin fix is
handed off, not claimed implemented or activated; no artificial progress or cap-reset loop is used.

## C07-b second safety pause; partial repairs preserved (2026-11-05)

The retained fixer's native continuation again stopped with **`OMOS_INFERENCE_SAFETY_PAUSE`**.
Parent reconciled the actual partial source/test changes and independently replayed focused checks:
**91 tests across seven suites pass**, scoped lint and global Knip pass, but the strict coverage
command still **exits 1** at **98.53% statements, 97.13% branches, 100% functions and 99.68% lines**.
No threshold, baseline or ignore was weakened. Size hard gate, complexity, architecture and whitespace
pass; the expanded fault suite now has a 912-line soft-size warning to address cleanly during repairs.

Acquired-result disposal now covers root-close failure, with passing causal tests for protected and
recovery reads. Codec copying also improved. Those are partial repairs, **not independent security
closure**: publisher hostile-length admission still fails, unknown publication can still be downgraded
to false, and the reviewed alias/placement/nonblocking-read logic remains unchanged. All six findings
remain subject to final independent closure on the corrected candidate.

Current source stayed stable throughout parent checks. Source hashes, exact commands/exits, partial
patch, logs/raw coverage, static/security reconciliation and preservation evidence are retained in
`c07b-interrupted-20261105-r2`, not an acceptance receipt. Original R9/C07-a/export-follow-up receipts
and their preserved source/tool bindings remain unchanged; generated material fixtures were not copied
into evidence. C07-b remains incomplete and its todo open. No restart, model override or replacement
writer bypassed the safety pause. Remaining repairs/review await legitimate runtime clearance; all
operational, CI/full-suite/release, commit/publication/deployment and C08 holds remain unchanged.

## C07-b independent snapshot review — six must-fix findings (2026-11-05)

The independent read-only security review completed against the frozen pre-repair source, not the
live writer's files. It found one high-priority publication-truth defect and five material/filesystem
boundary defects: closure evidence can downgrade unknown publication to false; hostile Buffer
properties/species can execute callbacks and leave mutable copies; root-closure failure can orphan
acquired material; known protected/recovery aliases are not fully compared; anchored placement is not
revalidated before success; and a nonregular requested leaf can block at open before type validation.

Parent verified all frozen source bindings and reproduced the outcome-merge and hostile-Buffer issues
with source-level probes using public dummy bytes, without reading the active writer's files. Full
composite filesystem regressions and reconciliation against the writer's eventual changes remain
required. Corrections are queued for the retained fixer after its active pass terminates; no live
instruction, overlapping writer, weakened gate or acceptance claim was introduced. Independent final
security closure remains owed even if the coverage/lint pass completes successfully.

## C07-b explicit continuation; repairs and independent review resumed (2026-11-05)

The Owner instructed **Continue** after the preserved safety-pause checkpoint. Parent verified all
eleven interrupted source/contract bindings unchanged, inspected current worktree status/diff and
used the supported native continuation of the retained fixer. The tool admitted background execution;
no model override, safety reset, replacement writer or operational authorization expansion was used.

The writer is scoped to the same new C07-b modules/tests/helpers: complete strict coverage and lint,
and investigate owned-material cleanup at failure boundaries. In parallel, a separate read-only
security reviewer examines a frozen, hash-bound copy of the pre-repair source and tests, not the live
writer-owned files. Final changed files must be reconciled and reviewed before any acceptance claim.
The candidate remains unqualified; the prior failed gate and interruption evidence are retained.

Parent command replay, independent security closure and final same-source evidence audit/receipt
remain required. Existing no-live-key, no-activation/scheduling, no-CI/full-suite/release, no-commit/
publication/deployment and separate C08 recovery holds remain unchanged.

## C07-b interrupted; candidate preserved and unqualified (2026-11-05)

The implementation lane stopped with **`OMOS_INFERENCE_SAFETY_PAUSE`**, after creating the three new
modules, five suites and two fixture/race helpers. No model override, retry-chain restart or replacement
writer was used to bypass the pause. Partial edits and all earlier valuable work remain preserved.
This is a runtime-blocked local candidate, **not an accepted milestone**.

Parent independently inspected the artifacts and replayed the exact focused acceptance command:
**72 tests across seven suites pass**, including the retained C07-a suites, actual worker-thread
no-replace race and recovered-key C06/archive-exclusion integration. However, that command **exits 1**:
aggregate coverage is **95.69% statements, 93.89% branches, 100% functions and 96.99% lines**, below the
unchanged strict 100% requirement. Scoped lint also **exits 1** for two publication-module findings:
unused `ROOTS` and a `let` that should be `const`. No finding is waived or grandfathered.

Global Knip remains clean with zero findings/zero baseline entries. Scoped size, complexity,
architecture and whitespace checks pass. Parent verified source stability during these checks and
preservation of the two authorized export-after hashes, other 145 R9 sources/four tools, accepted
C07-a source/contract/validation/tool bindings and all three historical receipts. Private interruption
evidence is retained in `c07b-interrupted-20261105-r1`, separate from accepted historical receipts.
Generated material fixtures were not copied into evidence; only Node/Jest caches remain in that
run's fixture parent, with no remaining material key/temp files.

After the runtime safety pause legitimately clears, scoped repair/coverage completion, independent
security review and final source-bound evidence audit/acceptance remain owed. C07-b's todo stays open.
No live keystore, operational activation, scheduling, CI/full-suite/release gates, commit/publication,
deployment or C08 recovery occurred or became authorized. The inherited-export follow-up remains
completed; its accepted receipt is unchanged.

## C07-b contract fixed; fixture-only implementation active (2026-11-05)

The [fixed C07-b feature/security contract](../features/blue-whale-bw-c07b-key-material.md) defines
the five adapter methods, generated C06-compatible passphrase bytes and fingerprint, deterministic
local candidate records, protected-root placement, recovery-root separation and archive exclusion.
One bounded implementation lane owns only the three new modules and their new fixture/fault/
integration tests. No existing C07-a model, archive codec, auth-protection or runtime source is in
that lane's write scope. The inherited-export follow-up remains separately completed and evidenced.

Publication must be create-only, using owned temporaries and atomic no-replace linking rather than
replacement rename. Trusted failure evidence distinguishes verified publication, verified absence
and an unknown outcome. Unknown closure/publication, incomplete owned cleanup or published-but-
uncertified durability fences that adapter instance; later refusals preserve the unresolved outcome.
Published final files are never deleted as rollback. Disposable fixture key/recovery files intentionally
contain plaintext material; filesystem protection and best-effort buffer wiping are not a claim of
comprehensive zeroization, authentic lifecycle state, custody proof or durable CAS.

Implementation is **not yet locally qualified**. Parent replay of the exact focused acceptance command,
strict 100% coverage on all three new modules, actual concurrent no-replace publication, real-close-
then-throw fault evidence, legacy/plain and selective archive exclusion, a tiny recovered-key C06
round-trip and independent security review remain owed. No new Owner decision blocks this candidate-
only slice. Operational key custody/adoption, production recovery-format adoption, runtime activation,
CI/full-suite/release gates, commit/publication/deployment and C08 recovery remain held.

## C07-b continuation authorized; inherited export follow-up addressed (2026-11-05)

The Owner instructed **"Let's pick up the next milestone and address the follow up"**. This authorizes
the bounded inherited-export cleanup and continued local C07 construction. The next slice is being
scoped as protected key-material/recovery adapters exercised only with generated disposable fixtures
and private ephemeral directories—not a live keystore, runtime integration or operational activation.
Its security/API contract is being fixed before implementation. Existing no-CI/no-deployment and
separate C08 recovery holds remain unchanged; no production key material or live credentials are used.

The two inherited Knip findings are now resolved by removing only the unused module-export entries:
`cancelPreparedReadable` and `META_LIMIT`. Their private function/constant and all executable bodies
remain unchanged. Exact comparison against private kickoff copies proves those two transformations;
other 145 R9 sources/four tools and all accepted C07-a model/contract/validation/tool sources remain
byte-identical. The original R9 and C07-a receipts/manifests remain immutable historical records.
Their earlier global-gate failure is not retroactively rewritten as a pass.

Parent-focused requalification passes **165 tests across seven suites**, raw **100% prepared-stream
coverage**, scoped lint and the global dead-code gate with **zero findings and zero baseline entries**.
No baseline exception, configuration suppression or dummy test consumer was added. Follow-up receipt
`c07b-export-cleanup-20261105-r1/receipt.json` SHA-256:
`e4bebf191301067157c5c19bbf625327674e92f468bc89abe8afe3d6d6019842`.
This is export-only equivalence/focused behavioral evidence, not a claim that the changed source
bytes reran the old native/resource profile. That resource evidence remains bound to its original
R9 version. The publication-blocking follow-up is closed; full release/delivery authorization is not
granted by a clean standalone static check.

## C07-a locally qualified — dormant model only (2026-11-05)

The dormant public-metadata model passes **21 focused tests across two suites**, exit 0, with raw
**100% statements, branches, functions and lines on both new backend modules**. Independent review
closed the revoked-proxy defect after the validator checks proxies before `Array.isArray`. Parent
direct probes cover both collections with revoked array and non-array proxies: fixed frozen refusal,
no replacement state, no throw and no change to the original branded state. The tests now directly
mutate every ACK binding field, restore/resume pending state through a fresh factory, and preserve
old decrypt-only metadata without fallback when a rotated active key is reported lost.

The frozen candidate binds six model/test/contract sources, twelve validation/config sources and four
resolved tools. Manifest SHA-256: `06da617a0c8ed014aa6c4e6f604f5821ccf89d93cb590895d18bc78228093095`.
Raw coverage SHA-256: `5d439523d10dbcebc162504a29f22c713e09775d644766e8ccbfccd76d6a0f87`.
Size, complexity, lint and architecture checks pass; **no new C07-a dead-code finding** is present.

**The global repository dead-code gate remains failed, not waived.** It reports the unchanged R9
exports `lib/restore-prepared-stream.js::cancelPreparedReadable` and
`tests/helpers/blue-whale-c05a-native.js::META_LIMIT`. A private pre-C07 comparison view—tracked HEAD
plus all 153 verified kickoff source/documentation copies, without the new C07 implementation—produces
the exact same two findings and exit 1. Baseline/current logs and the comparison record are retained;
no baseline exception, configuration suppression or R9 source edit was made. A separate backlog item
requires these inherited exports to be resolved before publication with appropriate source-change
authorization and requalification. This is scoped model validation, not a global static/release pass.

All 147 R9 sources, four tools, accepted R9 receipt, and fifteen C06-a source bindings remain unchanged.
The private `c07a-candidate-20261105-r1` directory holds exact commands, transcripts, coverage, static
results, the independent public probe and preserved candidate receipt. Final independent evidence
audit approved **dormant-model local C07-a acceptance only**, with no material artifact/status mismatch.
After the review, the parent freshly reverified the six model/test/contract sources, twelve validation
sources, four resolved tools, every linked evidence hash and all preserved R9/C06-a bindings. Hashing
and execution remain explicitly parent-owned, not claimed as independently performed by the reviewer.

Final C07-a `receipt.json` SHA-256:
`8ce2944e73767c88fc0a2b8b9214fab5e576dbb845e1f7bdaa077b775dd56692`.
It records scoped `acceptanceComplete: true`, while retaining
`globalRepositoryDeadcodeGatePassed: false`, both inherited findings and their open publication
follow-up. No global static acceptance, release pass or baseline exception is implied. The authorized
offline-model milestone is complete; full C07 and the broader Blue Whale project are not complete.

The model still implements no operational material handling, keystore, actual recovery-file format,
live Owner authority, custody proof, durable CAS/anti-rollback, schedule or runtime activation. CI,
full-suite/release gates, commit/publication/deployment and C08 recovery remain held.

## C07-a bounded offline milestone authorized (2026-11-05)

After the stocktake proposed a read-only compatibility audit followed by C07-a's threat model and
executable key-lifecycle/recovery-acknowledgement state machine, the Owner instructed **"Let's proceed
with the next milestone"**. This authorizes that bounded local slice, generated/ephemeral fixtures,
focused tests and independent review—not full C07 activation or production keystore implementation.

The compatibility audit compares checkout `6a181a178cc0fcb4dda4c0ddcee51a4ed59c4fcd` with observed
current main `c782db4b5b738d40bae6653fcf04d119ca92c95f`. The parent's complete 37-path upstream diff
has zero intersection with R9's 147 source paths or the affected backup/restore/auth-protection seams.
All 147 sources and four resolved tools still match the accepted R9 manifest. The dirty candidate,
accepted receipt and original C05/C06 evidence remain preserved; no checkout, rebase or recovery ran.
New dormant pure model/tests/docs can proceed without rewriting C06 or installing dependencies.

The slice will define public-metadata-only transitions, correctly bound acknowledgements, negative
rotation/loss/replay behavior and secret-free projections/errors. Actual custody/provider choices,
operational key persistence, runtime/router/job wiring, key activation and live-data operations remain
separate decisions. A model acknowledgement must not silently claim verified physical custody or
successful disaster recovery. The settled
[C07-a feature/threat contract](../features/blue-whale-bw-c07a-key-lifecycle.md) fixes a dormant pure
model, exact acknowledgement bindings, immutable public projections and relative revision checks.
Protected storage/exclusion and future-only rotation policies remain frozen; their operational
adapters are not implemented here. Factory branding and caller-supplied snapshot anchors do not prove
durable freshness, custody or resistance to a self-consistent historical-state rewrite.

The initial dormant implementation and generated-fixture tests pass 18 focused tests with strict
100% coverage on the two new modules, plus scoped lint. Parent adversarial probing nevertheless found
a revoked-array-proxy snapshot can throw instead of returning the fixed refusal code; it remains a
must-fix, not waived by coverage. Independent security/correctness review is active before a bounded
correction pass. A provider quota failure prevented the dedicated reviewer from running; review was
rerouted to a fresh available oracle without changing model configuration or retrying the exhausted
provider. No local acceptance or production-security claim is made at this intermediate stage.

CI/full-suite/release gates, commit/publication/deployment and the separate C08 source-journal
recovery pause remain held. C07-a does not close full C07 or the wider Blue Whale project.

## C06-b R9 — locally qualified under the approved envelope (2026-11-05)

The current local C06-b implementation and independent code reviews are complete. **All eight required
resource checks pass**, and final same-source targeted acceptance passes **1,698 tests across 84 explicit
suites**, exit 0, with raw-counter **100% statements, branches, functions and lines on all 30 backend
modules**. Scoped size/complexity/lint checks pass with zero warnings or violations. All 147 bound
source/test/helper/package identities and four resolved tools remain unchanged; C06-a's frozen receipt
and all fifteen source bindings are preserved.

R9 source-manifest SHA-256: `cee5a72d1ce0c4b3dcf04294feccba9c15452e59d2ca0114c997f9f090184e86`.
Raw coverage JSON SHA-256: `4b3e9dced59ec118d0156cf39bd04cb9b453f870c1fe8efdf076a86abd5f73b5`.
Complete resource report `c06b-ff58223cda80333f.json` SHA-256:
`184a712d7bb17f064c37098e6743db9dfd0bb26f7107f26a7a09f14f7c6ed911`.

Exact-5,000 completed authenticated preview, confirmed apply, all 4,999 payload fidelity checks and
keyless terminal replay. Peak Node-worker RSS was **252,174,336 bytes (240.5 MiB)**, below the unchanged
256-MiB cap; sampled FD peak was 28. Confirmed apply took **651,355.59 ms** under the approved
900,000-ms allowance; whole supervised execution took **884,239.67 ms** under 1,200,000 ms. Preview
took 101,646.04 ms under its unchanged 120,000-ms limit. All 5,000 entries authenticated afresh on
both preview and apply, source inventories remained unchanged, and destination fidelity matched the
independent source inventory. No GC, peak reset, process split or workload reduction was used.

Exact-512-MiB interrupted apply/restart passed missing/wrong-key refusal, preserved partial contents,
two distinct prepared stores at mutation admission, full resumed fidelity and keyless replay. The
50/512-MiB RSS peaks were 181,092,352 / 203,837,440 bytes, with 22,745,088-byte growth below 64 MiB.
Native cancellation, held-stream pressure, independent 7-Zip input, late authentication refusal and
intentional failure cleanup passed. Every executed child group and FD set settled; cleanup completed.

This qualifies only the explicitly approved Ubuntu x64/Node22 **amended timing envelope**. It does not
pass the original 120-second apply/600-second case envelope or regrade earlier failures. The 180-second
fixture allowance, 900-second confirmed-apply allowance and 1,200-second case allowance are limited
to exact-5,000; all other real operations/cases retain 120/600 seconds. Memory, data, durability and
checkpoint limits remain unchanged. Continuous measurement includes app composition, complete fixture
generation/export and restore. The immutable source manifest remains the prevalidation freeze; the
final receipt binds the completed gates and independent evidence audit without rewriting that snapshot.

The private `c06b-current-candidate-20261105-r9` directory retains exact commands, transcripts, reports,
source/tool/policy identities and the candidate receipt. Historical roadmap rows below remain original
planning records; this entry supersedes their **local C06-b construction status only**, not broader
workpackage completion, dependencies, release authorization or the operational holds. Physical power
loss/disk-full behavior, whole-server/native-child RSS, live Owner authentication, SQLite/authority
activation, other platforms and protected/continuity encrypted scopes remain explicitly unqualified.
No CI pipeline, full release gate, commit, publication, deployment, C07 or C08 recovery was performed.

**Final independent evidence audit approved local C06-b qualification**, with no artifact-content or
status mismatch. After that review, the parent freshly reverified all 147 source and four tool
identities, every linked evidence hash and the fifteen preserved C06-a source bindings. Hashing is
explicitly parent-owned, not claimed as independently executed by the reviewer. Final R9 `receipt.json`
SHA-256: `d068e5925fec13b7aef6d13a940d4922900a13c628fd7854ee34482044a11c52`.
It records `acceptanceComplete: true` and `fullEightCheckPassed: true` **for this local scope only**.
The candidate receipt, R7/R8 incomplete receipts and all earlier refusals remain preserved. C06-b's
authorized implementation/review/local-qualification objective is complete; subsequent held work is
not authorized by this receipt, and the broader Blue Whale project is not declared complete.

## C06-b R8 amended-policy attempt — memory refusal retained (2026-11-05)

Real baseline verification passed with the declared policy and new supervisor provenance. The complete
profile then passed baseline, 1 MiB, 50 MiB and exact-512-MiB cases, but exact-5,000 authenticated preview
peaked at **274,214,912 bytes**, above the unchanged 268,435,456-byte RSS ceiling. Preview completed in
101,415.71 ms after all 5,000 entries authenticated and flushed. The later three checks were blocked,
not executed failures. Report `c06b-31a9a98b67016386.json` has SHA-256
`06ccd7ef456c6d088b73fcebc43d2d2cbf34481939997506ec6640bc2096f08d`; group quiescence, cleanup and all
145 source/four tool identities were verified. The new apply/case timing allowance was not exercised
to completion because memory refusal occurred before apply. Full qualification remains incomplete.

A bounded read-only assessment approved composing the ordinary isolated HTTP environment before
fixture generation, matching production startup order while retaining every measured operation.
Implementation and causal ordering/teardown tests pass, and independent code review approved the
bounded correction. R9 freezes 147 sources and four tools for real baseline verification followed by
one complete eight-check run; no memory saving or qualification success is assumed before its result.
The RSS cap, workload, continuous startup-to-exit measurement
and no-GC/no-reset/no-process-splitting conditions remain fixed; this is not permission for another
journal redesign, a speculative retry or a silent memory-budget increase.

## C06-b exact-5,000 apply/case timing amendment authorized (2026-11-05)

For the established media-disk scratch path, the Owner explicitly selected **Approve the exact-5,000
timing amendment**. This authorizes a declared qualification allowance of **900 seconds solely for
`entries-5000` / `fresh-key-confirmed-apply`**, and **1,200 seconds for that case's complete supervised
execution**. The previously approved 180-second exact-5,000 fixture-generation allowance remains.
Every other real operation retains 120 seconds and every other case retains 600 seconds.

This changes test qualification timing, not production/API timeouts. RSS, heap, FD, growth and data
ceilings, complete authentication, fixture workload, per-file durability and checkpoint recovery all
remain unchanged. Earlier refusals remain failed history under their original envelopes.

The exact-case supervision allowance requires its own narrowly scoped, reviewed C06-b boundary;
the frozen C05 supervisor source, tool identities and prior evidence must not be rewritten. Other
cases continue through the unchanged C05 boundary. New reports must identify the revised policy and
the actual supervisor used. No clock scaling, measurement reset, process splitting or workload
reduction may manufacture acceptance. Qualify supervision fault handling before rerunning exact-5,000,
then complete the same-source eight-check profile, strict targeted acceptance and final receipt.
CI, full-release, publication, deployment, C07 and C08 recovery holds remain unchanged.

The scoped adapter is implemented and independently code-approved. Parent verification passes
60 focused tests, including the frozen C05 tests, exact-case 620-second eligibility versus default
refusal, UTF-8 IPC-byte limits and timeout/group-settlement faults. R8 freezes 145 sources and four
resolved tools. A real baseline/delegation check precedes the complete eight-check run on those bytes;
exact-5,000 is measured within that integrated run rather than duplicated in another long standalone
attempt. No amended-policy resource success is claimed before terminal evidence is reconciled.

## C06-b confirmed reuse of the established media path (2026-11-05)

The Owner clarified **"You did this before, use the same path"**. The intended location is the
already-approved private scratch directory on the media filesystem, not a request for a newly mounted
disk. Its private ownership, 0700 permissions, real path and unchanged free-space preflight pass;
approximately 3.7 TiB remains available. No further filesystem path or SSD cleanup action is required.

The remaining issue is the previously measured exact-5,000 apply timing on that filesystem, not
capacity. Reusing the path does not itself enlarge the 120-second real-operation or 600-second case
limits. A separately reviewed, explicitly scoped timing-policy amendment is being proposed; it is
not applied or accepted by this path decision. All reviewed R7 evidence and original failures remain
preserved, and no identical failed profile has been blindly rerun.

## C06-b alternate-disk request — no other suitable mount (2026-11-05)

The Owner clarified that no manual space cleanup had occurred, then requested another disk. The
assistant has freed or deleted nothing. Fresh mount/device inspection found only the original ext4
SSD below 4 GiB free, the ext4 media HDD already outside the timing envelope, and a FAT32 USB drive
with 27.49 GiB free. A newly generated empty USB directory remained mode 0755 after requesting and
applying 0700, so that mount cannot enforce the qualification's required private permissions. The
owned probe was removed; no existing USB data, filesystem, partition or mount settings were changed.

No other suitable disk is currently mounted. Continue when a different persistent, permission-capable
filesystem is mounted and its absolute path is supplied; qualify the whole isolated workspace there.
Do not silently reformat the USB, weaken private permissions or rerun the known slow-HDD failure as
if it were a new environment. The audited R7 candidate and all prior evidence remain preserved.

## C06-b original-SSD selection — capacity preflight still blocked (2026-11-05)

The Owner selected **Original SSD ready**, retaining the current timing and resource policy and
choosing the entire isolated qualification workspace on that filesystem. Actual preflight found
3,996,868,608 available bytes, below the unchanged 4,294,967,296-byte minimum; the frozen supervisor
also refused with `C05_PROFILE_BLOCKED`. No resource case was admitted and no evidence was deleted.

Restore at least 4 GiB available, preferably with additional headroom, without deleting preserved
Blue Whale evidence or care data. Recheck after the external capacity action, verify the original
pinned inputs and current R7 identities, then run exact-5,000 and the complete eight-check profile.
The audited R7 receipt remains unchanged and incomplete; the storage selection does not authorize
new timing, memory, durability or delivery-policy changes.

## C06-b R7 checkpoint — measured timing boundary, qualification incomplete (2026-11-05)

The final current-source targeted run passes **1,681 tests across 82 explicit suites**, exit 0,
with raw-counter **100% statements, branches, functions and lines on all 30 backend modules**.
Parent verification binds 143 source/test/helper/package identities and four resolved tools. Scoped
size, complexity and lint checks pass with zero warnings or violations. The R7 source-manifest SHA-256
is `ea8ed262bb5e346e31f227dd72d60f9a6e0f3fd25cbe59577ed2ed39df1b02af`; raw coverage JSON is
`79b688f611beb756c5b691e6a72f749d55119b3935fda6327d58f797c1b6cdca`. All changes remain uncommitted,
unpublished and undeployed; no CI pipeline or full release gate ran.

**Seven independent resource checks pass on the same frozen R7 bytes:** baseline, 1 MiB, 50 MiB,
exact-512-MiB interrupted resume, native cancellation/held-stream/late-authentication safety,
50-to-512 growth, and intentional post-cancellation failure cleanup. Report
`c06b-9ffcb47c8427d888.json` has SHA-256
`f9bf61a75e79936b81c7f7fd18c210cddf8845fc3332f0517de16ab006dc8de8`. The 50/512-MiB RSS peaks are
187,580,416 and 203,624,448 bytes, with 16,044,032-byte growth. FD peaks are 28/29, all executed child
groups and FD sets settled, cleanup completed, and named real operations met 120 seconds.
The seven-row report is explicitly incomplete: exact-5,000 remains required, not waived.

The exact-5,000 attribution run hit the unchanged **600,133.79-ms supervised case timeout**.
Report `c06b-1daf7d688a9c5ca4.json` has SHA-256
`fecaa28d77f4ddd92b8ef7937e822501bb09de422a59156bb6b3b293453fc120`; its owned group and cleanup
settled. Baseline first proved that the diagnostic wrappers captured actual journal and atomic calls.
The final advisory progress record shows 2,432 completed streamed publications consuming 101,508 ms
and 2,435 journal publications consuming 163,532 ms, after approximately 100,613 ms reopening and
authenticating the archive for apply. These are wrapper wall times, not physical-I/O measurements.
The operation was still in progress; final fidelity, complete apply and whole-case RSS are **unproven**.
Recent sub-256-MiB snapshots do not convert this refusal into a memory qualification pass.

Independent assessment recommends no further speculative performance patching or journal redesign.
Per-file publications and checkpoints record different completed work; batching or dropping syncs
would change approved recovery semantics. Existing synchronous work can delay JavaScript timeout or
abort callbacks. The elapsed-time checks and independent supervisor still reject overruns; timer
starvation is not passing evidence or a newly established cancellation regression.

The remaining Owner decision is either **faster persistent qualification storage** with at least
4 GiB free, covering generated inputs, quarantine, journals and the isolated target—not quarantine
alone—or a separately authorized review of the **actual-operation and whole-case timing policy**,
including explicit scope and values. The existing instruction increased only fixture setup to
180 seconds; it does not authorize either new timing increase. Memory, data, durability and recovery
limits remain fixed. The original faster filesystem remains just below its unchanged 4-GiB preflight;
free-space availability is volatile and must be rechecked, without deleting preserved evidence.

The private `c06b-current-candidate-20261105-r7` directory preserves the exact commands, strict/static
reports, seven-check transcript, source/tool identities and an explicitly incomplete receipt. C06-a's
frozen receipt and all fifteen source bindings remain unchanged. Exact-5,000 and the complete eight-check
profile, final identity checks and accepted receipt remain owed after the decision. No C07, C08 recovery,
live-storage adoption, publication or deployment authority follows from this checkpoint.

Final evidence-only independent audit found no artifact-content mismatch and approved this as a
**safe audited incomplete R7 checkpoint**. Hashing remained parent-owned: all 143 source and four tool
identities, linked evidence and fifteen preserved C06-a source bindings were freshly reverified after
the audit. R7 `receipt-pending.json` SHA-256 is
`53b2a8632ba187b535e6180d08ee3803ba8a8dfc33604648d057fcbf2621f87f`; it explicitly retains
`acceptanceComplete: false` and `fullEightCheckPassed: false`.

## C06-b metadata-lifetime correction and apply attribution (2026-11-05)

A first-flush numeric checkpoint confirmed that the large-inventory RSS peak already occurred during
decoding/SDK closure, before the deferred flush pass. Compact quarantine stat snapshots alone did not
qualify the case: report `c06b-b06133b354cf1dfe.json` records 288,210,944 bytes peak RSS and remains a
failure. The snapshots retain all eight identity/size/owner/mode/timestamp fields without retaining the
original `fs.Stats` objects; every existing fresh-stat, hash, flush and close check remains intact.

The pinned SDK overlap index also retains public entries whose extraction callbacks close over internal
reader metadata. After successful authentication, capture and owned-FD closure, the reader now releases
only the consumed entry's `getData` and `arrayBuffer` callbacks. All metadata and overlap ranges remain.
Real pinned-SDK tests prove pending callbacks stay usable, failed-entry callbacks remain, late
authentication still refuses, and later overlapping ranges still reject against an earlier consumed
entry. Independent review approved these semantics; the parent verified 96 focused tests across four
suites at strict 100% reader/I/O coverage. This is not a resource qualification claim.

The combined candidate subsequently reached `fresh-key-confirmed-apply`, but the unchanged 600-second
supervisor cap stopped it. Report `c06b-73661ccc3a8c988b.json` has SHA-256
`466df5787fb43900e564e3dfb2925872bdac0d5963da41dd81292bff9357c833`; the owned group and cleanup settled.
No worker result survived, so exact prior-phase RSS/timing and final fidelity are not inferred from the
progress marker. The case and complete eight-check qualification remain unaccepted.

Bounded, advisory phase snapshots now preserve numeric last-settled/current-phase information across
supervisor termination. A test-only counter measures the unchanged journal-record and atomic-output
publication calls separately, with low-frequency progress updates and no raw paths, payloads, keys or
errors. Twenty-seven harness tests pass. A fresh source-bound baseline must prove actual call capture
before the exact-5,000 attribution run proceeds. No fsync, per-file checkpoint, real-operation deadline,
case cap, RSS ceiling, fixture work or data-integrity condition has been removed or enlarged.

## C06-b revised-policy memory checkpoint (2026-11-05)

The setup-only amendment is implemented and tested. A later harness-only cleanup projects ordinary
fixture archives to immutable path/size/hash descriptors, retaining the final manifest hash and length;
raw manifest bytes remain only for the independent native-lifecycle check. Complete generated inputs,
per-entry goldens, export work and continuous startup-to-exit maxRSS measurement remain unchanged.
Fifteen focused harness/I/O tests pass. No production source changed during these two harness updates.

The latest exact-5,000 attempt authenticated and flushed all 5,000 entries. Opening completed in
100,602.12 ms and authenticated preview in 101,750.34 ms, below the unchanged 120-second real-operation
deadline. Peak RSS was **274,001,920 bytes**, exceeding the unchanged 268,435,456-byte ceiling by
5,566,464 bytes. FD peak was 28; the owned group and cleanup settled. Report
`c06b-9e275ca62c71c454.json` has SHA-256
`05c121a3ac6aec116c6b26c2a541291b29c78121551e8785b8cce7480b9d6414`.

This remains a failed resource qualification. Exact-5,000 apply and full eight-check acceptance have
not been established. Numeric checkpoints place the peak before manifest parsing/public preview
serialization; an independent read-only investigation is examining large-inventory metadata and
SDK lifetimes before another correction. Sources and profile inputs are frozen for that investigation.
No memory-budget increase, forced GC, maxRSS reset, smaller workload or split measurement is authorized.
Earlier failed reports and the explicitly incomplete R6 receipt remain preserved as historical evidence.

## C06-b fixture-setup deadline amendment (2026-11-05)

At the qualification checkpoint, the Owner instructed **"increase the limit"**. The bounded
interpretation is to increase only the currently failing exact-5,000 **independent fixture-generation**
deadline from 120 to 180 seconds. This is a declared qualification-policy revision, not a passing
result under the original 120-second criterion and not a production/API timeout change.

Real export, upload, authenticated preview, apply/resume and cleanup operation deadlines remain
120 seconds. The whole-case 600-second cap, 256-MiB RSS ceiling, 64-MiB growth bound, heap/FD
limits, 4-GiB scratch preflight, data quotas, authentication and durability barriers are unchanged.
The exception applies only to `entries-5000` / `generate-independent-source-files`; every other
case/phase retains its original limit. Reports must expose the per-phase limit and this setup-only
override. All earlier refusals remain failed history; fresh qualification will bind the revised policy.

This resumes local verification on the already-approved alternate persistent filesystem. It does not
authorize CI, publication, deployment, key lifecycle or C08 recovery, nor enlargement of a later
failing real-operation or memory budget without another explicit decision.

## C06-b R6 checkpoint — current source verified, exact-5,000 still unqualified (2026-11-05)

The current reviewed source passes **1,663 targeted tests across 78 selected suites**, exit 0, with
raw-counter **100% statements, branches, functions and lines on all 30 backend modules**. All
136 bound source/test/helper/package identities and four resolved tools were independently rehashed
by the parent before and after acceptance. Scoped size/complexity checks have zero warnings or
violations; ESLint, project metadata and documentation checks pass. No CI pipeline or full release
gate ran, and all changes remain local, uncommitted and unpublished.

The current R6 source-manifest file SHA-256 is
`b17c0fca152e9e84c60d3d0b59a65e4b4c8064ca561bc8defd93963243cd94c0`; raw coverage JSON is
`9bd384f574ddac1afbe8ade3c692b1cbc41992f29336cf5c5bba60059f2d4a18`.
The private `c06b-current-candidate-20261105-r6` directory preserves the exact command, transcripts,
reports, source/tool manifest, static evidence and explicitly incomplete receipt.

Final evidence-only independent review approved this as a **safe audited incomplete candidate**,
with no artifact-content mismatch. The reviewer did not execute hashing; the parent freshly
reverified all 136 source and four tool identities, linked evidence hashes and fifteen preserved
C06-a source bindings afterward. Audited R6 `receipt-pending.json` SHA-256:
`ea1f553ddb597b2ccc2ea994e0d8c383eb112aea3b0d1c14277aaac548bac266`.
It retains `acceptanceComplete: false` and `fullEightCheckPassed: false`.

**Seven independent resource checks pass on the same R6 source bytes:** baseline, 1 MiB, 50 MiB,
exact-512-MiB interrupted resume, native cancellation/held-stream/late-authentication safety,
50-to-512 growth, and intentional post-cancellation failure cleanup. Their seven-row report
`c06b-f0ac5a46ee1c566f.json` has SHA-256
`e7c6056c7c78fa0e7acae0243d84fdff700d453b7e578b6fef15192ce5cabc0c`. The 50/512 RSS peaks are
183,517,184 and 204,021,760 bytes; measured growth is 20,504,576 bytes. Every executed child group
and FD set settled, cleanup completed, and named operations stayed within the unchanged limits.

**This is not full eight-check acceptance.** The exact-5,000 case remains required and was explicitly
excluded from this partial run, not waived. Its last R6 attempt exceeded 120 seconds generating the
independent fixture before restore opened; earlier preview RSS/time refusals remain failed history,
not evidence that the final large-entry path passes. The alternate disk has ample capacity but has
not met this metadata-I/O envelope. The original faster filesystem still lacks the required 4 GiB.

The remaining prerequisite is suitably fast persistent scratch with at least 4 GiB free, or restoration
of that capacity on the original faster filesystem. Then run exact-5,000 and the complete unchanged
eight-check profile on frozen R6 bytes, reverify identities and reconcile the final acceptance receipt.
Do not lower quotas/deadlines/RSS, remove sync barriers, substitute a smaller fixture or silently move
to RAM-backed storage. No C07, C08 recovery, live-data, publication or deployment authority follows.

## C06-b alternate-disk qualification authorization (2026-11-05)

The Owner explicitly selected another persistent ext4 disk for isolated qualification scratch after
the original filesystem could not satisfy the unchanged 4-GiB free-space requirement. This authorizes
generated test work only—not a C09 backup destination, live-data capture, adoption, deployment or CI.

Before proceeding, the parent reverified all 132 frozen R5 sources, four original resolved tools and
the exact Ubuntu x64/Node 22.22.1 runtime. The new private directory is mode 0700, owned by the current
user and has approximately 3.7 TiB available. Generated-file checks passed exclusive 0600 creation,
same-directory atomic rename, file/directory fsync, independent hash readback and no-follow symlink
refusal; the tiny probe was then removed. Existing media, checkout and original evidence were untouched.

Only the pinned 7-Zip binary and frozen C05b supervisor source manifest were copied. Both copies
match their original SHA-256 identities, with private modes and no symlinks/hardlinks. The alternate
qualification manifest binds the new tool location and filesystem provenance while retaining identical
source bytes and all resource limits. Its SHA-256 is
`f459d897ce86994e97795c1fa134c94a1d1c51eb75af964dd6ce861f74a1fc53`.

The first complete attempt passed baseline, 1-MiB, 50-MiB and exact-512-MiB actual-job cases, including
interrupted/restarted resume. The 50/512 peaks were 173,703,168 and 202,719,232 bytes RSS. The
5,000-entry case then emitted stderr, which the unchanged supervisor rejected; its owned group and
workspace cleanup were confirmed quiescent. Remaining checks were blocked, not executed failures.
Report `c06b-8522a39bb9ffc48d.json` remains incomplete, with SHA-256
`dfc201b8d0b1f8842b090c2f1164bb85e179816715e1d651239b773a2b03a1b0`.

A selected rerun retains the same 5,000-entry workload and adds bounded, allowlisted output-class
diagnostics without suppressing stderr or changing the supervisor. No raw messages or passphrases
are persisted. Production source bytes and budgets remain unchanged. No qualification is claimed
until all eight checks, settlement and final source/tool identities pass. The original capacity-blocked
attempt remains preserved as failed admission.

### Large-entry diagnosis and current qualification boundary

The deadline diagnostic exposed a harness defect: returning the SuperTest request from an abort
listener made Node EventTarget adopt its thenable and call `.then()` after `.end()`. The listener
now returns nothing, with a causal regression; diagnostics never suppress worker output. Diagnostic
write/randomness failures are non-throwing and bounded, so the unchanged supervisor still receives
and rejects the original chunk even when recording the diagnostic fails.

Measured input opening spent 107,663 ms of 119,905 ms in 4,576 serialized quarantine flushes before
cancellation. A reviewed correction now flushes one owned file at a time after all entries authenticate
and SDK/source descriptors settle, but before any verified handle returns. It retains file-data fsync,
hash/identity verification, late ENOSPC/EIO refusal, cancellation yields and uncertainty fencing. An
indexed ancestor check also removes quadratic inventory scans without changing path-collision rules.
The parent verified 92 reader/flush tests at strict 100%, plus focused job/digest/instrumentation checks.

The next unchanged 5,000-entry run exceeded the 120-second named-operation limit while generating
the independent source fixture—before encrypted restore opened. The immutable C05b generator flushes
each source file; its requirements were not changed. Report `c06b-0bd846babf253680.json` records
120,787.97 ms, 95,121,408 bytes peak RSS, zero dataset-opening calls and confirmed group/cleanup
settlement. This is a genuine fixture/I/O envelope refusal, not passing proof for the restore path.

Current-source combined strict acceptance and the seven independent profile checks are proceeding;
the 5,000-entry case remains explicitly unqualified. The original faster filesystem still fails the
unchanged 4-GiB free-space requirement. No fixture, time/RSS budget, sync barrier or existing failed
result will be weakened to manufacture completion on the alternate disk.

## C06-b strict local candidate — resource admission blocked (2026-11-04)

Implementation and material correctness repairs are locally reviewed. The frozen R5 candidate passes
**1,640 tests across 76 explicitly selected suites**, exit 0, with raw-counter **100% statements,
branches, functions and lines across all 30 collected backend modules**. The parent independently
checked the terminal report, every raw coverage counter, all 132 bound runtime/test/helper/package
sources and four resolved-tool hashes. Scoped size, complexity and ESLint checks pass with zero
new size warnings or complexity violations; project metadata and documentation budgets pass.
No coverage ignore, threshold, baseline, resource limit or workload was weakened.

R5 source-manifest file SHA-256:
`bec3119a1ff3f81805f6f979bb110773b5943200e6c4477b9efce1bf01a611ec`.
Coverage JSON SHA-256:
`c7b04aae5b548c30c3646cb83cbc64db54398eef6eaa80a03e6232802dd14356`.
The private `c06b-final-candidate-20261104-r5` directory preserves the exact command, source/tool
manifest, terminal transcript, Jest/coverage reports, static results and explicitly pending receipt.
The C06-a R3 receipt and all fifteen original source identities remain unchanged.

Final evidence-only independent review approved this as a **safe audited checkpoint**, including
the mechanical atomic-helper extraction and private invariant cleanup. It found no material source
delta or artifact-content mismatch. The reviewer did not execute hashing; the parent independently
recomputed every bound source, tool and evidence hash afterward. Audited `receipt-pending.json`
SHA-256: `f5b4bd09931c736bce947f80293d5ee570547c4c3c68c411e4cff44d1ea1e35a`.
It explicitly records `acceptanceComplete: false` and resource qualification `passed: false`.

**C06-b is not yet qualified or complete.** The complete eight-check profile was attempted, but its
unchanged **4-GiB free-space preflight refused admission before any case executed**. The latest
filesystem check observed 2,774,151,168 free bytes against the required 4,294,967,296 bytes.
Report `c06b-b280cb9d5a629ec2.json` remains an incomplete, admission-blocked result. The prior
selected 50/512-MiB successes below predate final safety repairs and are not substituted for a full
final-source profile. A RAM-backed workspace, lowered preflight or deletion of preserved evidence is
not an accepted workaround.

The remaining path is external free-space restoration, then the unchanged eight-check profile on
the frozen candidate, source/tool identity verification, independent evidence reconciliation and
the final acceptance receipt. Preserve existing ciphertext, recovery records, failed-probe evidence
and all uncommitted C05/C06 work. No CI pipeline/full-suite/release gate, commit, publication,
deployment, C07 or separate C08 delivery/source-recovery operation ran or was authorized.

## C06-b execution authorization (2026-11-04)

The Owner authorized the next milestone, independent review and targeted regression tests across
the entire session, explicitly excluding the CI pipeline. C06-b must establish encrypted
selective-V2 preview, explicit confirmation, apply and interrupted resume through the existing
Owner-only restore-job engine. A reader-only or preview-only checkpoint is not completion.

The selected policy requires a fresh transient passphrase for each nonterminal preview, apply or
resume. Decrypted payload staging is operation-local and removed only after owned readers and
writers settle. Immutable ciphertext and existing private plaintext preview/manifest, registry and
recovery metadata remain durable. Completed, durably applied result replay needs no passphrase.
Missing or wrong material on an interrupted job must retain its lock, original authorization and
checkpoints. Abort does not undo already-restored files.

One verified-dataset reader must authenticate every entry, including unselected and authority
payloads, and validate actual lengths/hashes and the complete normalized inventory before live
mutation. File-backed prepared inputs must remove aggregate-buffer retention without replacing
the existing planner/applier. Existing limits remain 5,000 total entries including manifest,
50 MiB per entry, 512 MiB aggregate including manifest/authority, and a separate 512-MiB ciphertext
cap. No plaintext-ZIP repacking bridge, custom cryptography, persisted-key service, new UI or
authority activation is authorized.

The dirty C05/C06-a sources were copied to a private kickoff snapshot before construction. The
fifteen C06-a R3 source identities and receipt
`1c446da1c6006ef6062e0cda7e67d5eadf5df57a8134abbfbdb74060cf39a643`
were independently rechecked. Existing frozen evidence is historical evidence for those exact
sources, not proof of the new encrypted restore path.

Execution remains local and unpublished: no CI/full-suite/release gates, commit, push, merge,
deployment, C07 or separate C08 delivery/source-recovery operations. Qualification remains pinned
Ubuntu x64/Node22 with generated fixtures and isolated destinations; other platforms, live care data
and real authority/database activation remain unqualified. Final C06-b evidence and review are pending.

### C06-b local construction checkpoint — qualification still open

The actual encrypted job API now passes focused upload, authenticated preview, explicit apply,
interrupted restart/resume and keyless terminal replay tests. Independent reviews closed the identified
ownership, late-authentication, fallible-prepared-read, original-authorization, abort/TTL and cancellation
findings. Read-only preview exclusion is separate from the application mutation fence, so preview does
not newly block care recording or the Overview. No delivery or full-gate acceptance follows.

Whole-session diagnostic R2 selected 63 suites and 25 backend modules: 1,428 tests passed and four
protected-route fault fixtures stopped at the new parser admission because they used literal non-ZIP
placeholders. Those fixtures now use valid ZIP bytes and matching identities, retain their original
assertions and add causal lock/preflight checks; all 44 protected-restore tests pass. Subsequent scoped
closure passes 523 tests across 26 suites at strict 100% on the eight remaining legacy modules, and
90 tests at strict 100% on the operation coordinator. Combined final-source acceptance remains pending.

The native cancellation/pressure case passes against generated 50-MiB data and the pinned external
7-Zip source: actual HTTP disconnect and server abort, partial plaintext progress, held-consumer
plateau/resumption, late-authentication refusal with the damaged upload's own hash, no target mutation,
and confirmed process/descriptor/payload cleanup. It is one selected case, not full C06-b qualification.

The unchanged 256-MiB RSS gate caught excessive full-entry checksum reads. Streaming private-entry
checksums preserve byte/hash verification and brought the selected 50-MiB preview/apply case within
the bound at 251,158,528 bytes. Exact-512-MiB interrupted resume still failed the same resource gate at
321,810,432 bytes. Its operating envelope is **not accepted**; bounded-memory investigation continues,
without a budget increase, smaller workload, forced GC, heap-flag change or a replacement restore engine.
The final receipt must bind all runtime, test/helper, package and resolved-tool identities to fresh
strict-coverage and resource results after that correction.

### C06-b streamed publication — selected memory proof (2026-11-04)

The measured excess was narrowed to repeated full-entry Buffer allocation, first in preparation and
then in publication. Streamed opaque preparation, atomic output transport and checkpoint comparison
now reuse the existing planner/applier while retaining Buffer validation for registry, baselines, care,
observation CAS and actual JSON/JSONL rewrites. No resource budget or workload was relaxed.

The parent ran and audited two actual HTTP-job cases: 50-MiB apply peaked at **173,559,808 bytes**
RSS and exact-512-MiB interrupted/restarted resume at **203,530,240 bytes**. Growth was
**29,970,432 bytes**, below the unchanged 64-MiB growth ceiling. Both completed with verified fixture
fidelity, source preservation, FD baseline and owned-group quiescence. The exact-512 case observed
separate write/comparison prepared roots at mutation admission, retained original recovery evidence
on wrong/missing keys, and recovered with fresh material. Full-entry payload allocations disappeared
from the bounded numeric observations; no heap dump or transient key material was recorded.

Selected report `c06b-f4aa49fe75c108f6.json`, SHA-256
`6cf1a16b6dd8539d92d6b1ea73cf32620fbc82d3122723f5446185c3ed0f97b6`, is **two-case diagnostic
evidence only**, not the complete eight-check qualification or a final-source acceptance receipt.
Earlier failed RSS reports remain failed evidence. Final publication/cleanup review, all changed-module
strict coverage and the frozen-source full profile remain owed. CI, delivery, C07 and C08 holds stay intact.

## C06-a final-source API candidate — focused handoff (2026-11-04)

The opt-in, file-backed AES-256 export candidate is implemented locally. Production corrections,
independent fixture expectations, bounded output-queue logic and the actual final R3 evidence are
independently approved, with no remaining material must-fix. The parent independently verified
acceptance, source identities and cleanup. This is **API-only construction**, not a released capability.

### Final R3 evidence

Fifteen dependency/backend/test/profile sources were hashed before execution and rechecked unchanged
afterward. Source-manifest SHA-256:
`6125ad122c7b58de85a521c4133eae13525a88068798fb7562ac876654daea17`.
Private `c06a-candidate-20261104-r3` preserves the manifest, exact logs and coverage data:

- **447/447** selected tests across **23 suites**, exit 0, with **100% statements, branches,
  functions and lines on all seven changed backend files**. The parent checked the actual coverage
  counters, not just rounded table output; no threshold, baseline or ignore was weakened.
- **9/9** explicit actual-Gaia native/resource checks, exit 0, in **154.785 seconds**.
- Final report `c06a-4c2b75b7e009483a.json`, SHA-256
  `2232cddbfc945bd998431f19f92762b3f7190efca41e2f33dd8b6ed6ca9c5cd2`: nine unique accepted
  rows, zero failures, `cleanupComplete: true`, no retained workspace and `local-probe-passed`.
  Every positive data row binds to independent fixtures; all owned process groups are quiescent.
- The twelve C05 reviewed source hashes remain unchanged. No C06-a probe workspace remains.

Final evidence-only independent review inspected the actual fifteen-source manifest, strict-coverage
transcript, terminal native transcript and complete R3 report, explicitly without substituting R2's
earlier queue implementation. The parent then rechecked current-source/C05/report hashes and reran
all 36 codec regressions. Private `receipt.json` freezes the source/report/transcript identities,
unchanged 100% coverage thresholds, independent dispositions and explicit false gate/activation/
delivery flags. Receipt SHA-256:
`1c446da1c6006ef6062e0cda7e67d5eadf5df57a8134abbfbdb74060cf39a643`.

### Observed integrated outcome

Actual `createBackupArchiveToFile()` V2 exports passed complete independent 7-Zip AES-256 listing
and length-framed per-entry hashes against the original fixtures for:

- A prepared-authority case: seven encrypted entries, including the outer manifest and two authority
  entries. No SQLite database was opened or authority flag enabled in the application.
- The exact **50-MiB maximum source file**.
- Exactly **536,870,912 uncompressed bytes including the manifest**, across fifteen encrypted entries;
  this positive workload is explicitly patterned/compressible.
- Exactly **5,000 total entries including the manifest**, with distinct nonempty generated payloads.
- A **511-MiB incompressible source workload plus manifest/core bytes**, below both independent caps.

The calibrated incompressible aggregate case refused ciphertext/container overhead beyond the
unchanged ZIP cap without a verified result. Actual Gaia mid-encryption cancellation after 65,717
staged-source bytes also left no verified result, temporary archive or active reader. Known registry,
config, retained observation and photo sources were checked before/after application I/O; no survivor
or manifest-derived self-consistency check substitutes for the original fixture inventory.

The held-consumer component witness is separate and explicit: an **8,388,608-byte incompressible
source** plateaued at **1,769,472 bytes read**, before EOF, then resumed through the entire source and
closed its descriptor when the consumer was released. The observed bridge buffers were 262,213
readable and 262,144 writable bytes. These measurements establish tested backpressure, not a 64-KiB
bound on the entire pipeline. That component's ciphertext is unpublished; actual API cancellation is
proved separately in the same profile case.

### Unchanged experimental budgets and restrictions

- Peak fresh-worker Node RSS: **237,887,488 bytes (about 226.9 MiB)**, below **256 MiB**.
- Measured patterned 50-to-512-MiB RSS difference: **19,005,440 bytes (about 18.1 MiB)**, below
  **64 MiB**; this is a measured two-point ceiling, not asymptotic proof or every possible shape.
- Worker FD samples peaked at **25**, with the actual inherited hard limit **64**; every worker returned
  to baseline. Encrypted source-reader ownership peaked at one, with maximum requests **65,536 bytes**.
- Longest named phase: **32.982 seconds**; longest supervised case: **52.644 seconds**, below the
  unchanged **120/600-second** limits. Slower source-generation time is retained honestly.
- Conservative logical scratch-layout bound: at most **1,627,695,725 bytes**, below the preflighted
  **4-GiB** allowance. It is not physical allocation/page-cache high-water measurement.
- No observed SDK worker construction, fetch or WASM activity during installed-artifact loading and
  actual creation. No early immutable-dataset cleanup or live owned group survived acceptance.
- Scoped ESLint, size and complexity checks passed for the seven production files, without changing
  configuration or allowances. Major gates were not run.

The [feature contract](../features/blue-whale-bw-c06a-encrypted-export.md) is authoritative for caller
options, transient-secret handling, exclusive publication and observable uncertain/late cleanup.
Jobs/routes/UI stay plain and unchanged; the buffered API rejects explicit encryption. Gaia encrypted
restore remains unavailable until C06-b, and persistent keys/rotation remain C07 work. ZIP names and
central metadata remain visible; private plaintext staging is not encrypted at rest.

All changes remain **uncommitted and unpublished**. Other platforms, full-server/native-process peak
RSS, page cache/physical scratch high-water, physical ENOSPC/power-loss and live-source/authority
qualification remain outside this result. No major CI/full-suite/release, commit/push/PR/merge,
deployment, source-journal recovery or separate C08 operation is authorized by these focused passes.
**Paused at the requested hold:** local C06-a implementation, repairs, focused qualification and
independent review are complete. No held gate or next card starts automatically; the next action
requires the Owner's explicit scoped dispatch/green light.

## C06-a local construction authorization (2026-11-04)

After the proposed C06-a next card and its dependency/hold boundaries, the Owner instructed:
“Let's go ahead and implement the next step here.” This accepts the restricted C05 recommendation
for local C06-a construction with exact `@zip.js/zip.js@2.23.0`, not production activation or release.
Major CI/full-suite/release gates, commit/publication/merge/deployment, source-journal recovery,
C06-b encrypted restore, C07 key lifecycle and all separate C08 delivery/recovery holds remain intact.

The bounded outcome is usable opt-in AES-256 export through the real file-backed
`createBackupArchiveToFile()` API, reusing current V2 immutable staging and terminal publication.
Jobs/routes/UI stay unchanged: the current deferred job path has no approved transient-secret or
cancellation contract. The buffered compatibility API must reject encrypted mode rather than expose
whole-archive buffering. Existing plain exports, manifest semantics, selection/exclusions, historical
readers and all production quotas remain unchanged. Every encrypted entry includes the manifest.

All twelve reviewed C05 source hashes still match the frozen receipt. The initial focused baseline
passed 99 tests across file-backed export, stream writer, V2 staging safety and default-V2 controls.
Only the exact approved package was installed, with lifecycle scripts/audit/funding disabled: one
dependency/lock entry changed, no other locked package changed, and no system/native setup ran.
The package's public CommonJS entry differs from C05's privately qualified Node-native entry. Actual
probes observed WASM initialization on that default entry despite native-compression options; it was
not silently substituted. Independent architecture review approved a narrow loader selecting the
exact installed publisher-declared conditional native artifact through the public package metadata,
with exact name/version/target checks and no fallback/global configuration changes. Its SHA-256
`e095f12eb34a4c72887aee1b7fe0bf057dc36bdac96d0749470a7d9d3b229382` matches C05's qualified
artifact. A generated 64-KiB probe verified independent 7-Zip fidelity with zero observed worker,
fetch or WASM activity. This is not a public Node-native subpath API.

The [C06-a API/lifecycle contract](../features/blue-whale-bw-c06a-encrypted-export.md) describes the
implemented opt-in path and its restrictions. The first actual Gaia V2 generated export passed
independent AES-256 listing/readback for every entry including the manifest. Plaintext regression
controls remained green. Initial code review found lifecycle metadata, synchronous publication,
late cleanup observability and complete authority-inventory gaps; causal repairs now cover each.
Prepared authority fixtures exercise the real API without opening SQLite or activating authority.
The latest correction review closed three findings and identified one remaining scratch-annotation
propagation subcase, now repaired with an actual combined ENOSPC/read-close failure regression.

A focused strict run passed **440 tests across 23 selected suites with 100% statements, branches,
functions and lines on all seven changed backend files**, before the latest small preservation/chunk
fixes. Those fixes add a reader-range override after the actual 1-MiB integration smoke revealed the
SDK's larger default source request, without weakening the 64-KiB bound or changing SDK globals.
The latest three new suites pass **89 tests**. The baseline and actual 1-MiB native smoke pass, with
prepared authority entries and complete independent hashes; their selected report is correctly
incomplete. No full C06 resource acceptance or final review approval is claimed yet.

The production/test candidate is now frozen for a new strict focused coverage run, the complete
actual-Gaia native/resource profile and independent correction/profile review. C05's twelve reviewed
source hashes remain unchanged; its existing supervisor is reused through a fixed test-owned C06
worker binding rather than creating another supervision harness. All major gates and delivery holds
remain unchanged.

### C06-a independent-evidence and held-consumer corrections

The first full integrated run passed 443 selected cases at strict 100% coverage and all nine profile
checks, but independent review correctly found its native payload expectations were derived from the
exporter's own file records. Such a check could accept a consistently truncated staged copy. The
test-owned binding now requires the exact original generated and known-base fixture inventory before
native readback, includes prepared authority descriptors, and derives only the outer manifest entry
from returned metadata. Wrong/self-consistent content, omissions, duplicate/extra entries and collisions
have causal regressions. Independent review approved the correction.

The corrected r2 run passed **445 selected tests with strict 100% coverage on all seven backend
files** and **nine integrated checks in 104.534 seconds**. Its frozen source/report and actual receipts
were independently reconciled. These remain descriptive evidence after a subsequent slow-consumer
probe uncovered another basic boundary not established by fast-disk measurements: a held output
consumer allowed the original Web adapter to read an entire 8-MiB source.

The root cause is the Web adapter's count-based queue inheriting a numeric byte high-water value.
The production producer now wraps that adapter with an explicit one-chunk Web sink, with normal
close forwarding and safe projection before abort diagnostics. No source/cipher quota, workload,
resource ceiling or global SDK/runtime option was relaxed. A repeat held probe plateaued at 1,769,472
source bytes before EOF; release resumes complete source consumption and descriptor closure.
The new unit and selected native-lifecycle regressions pass: **93 new tests** and the partial lifecycle
profile are green. That profile also retains actual Gaia API mid-encryption cancellation.

The candidate is frozen again for strict focused coverage and the complete nine-check r3 profile,
including the held-consumer witness, alongside targeted independent output-queue review. Earlier r2
approval is not represented as final r3 acceptance. All major gates and delivery remain held.

## C05-b final-source qualification and decision report (2026-11-04)

**Technical recommendation: proceed with restrictions to the Owner's C05 decision, not to production
adoption or automatic C06 implementation.** Final supervisor code and the actual final report,
manifest and transcripts are independently approved; the parent independently verified acceptance,
current-source equality and cleanup. No material must-fix remains within this bounded experiment.

### Frozen candidate and final focused evidence

The twelve owned test/pin paths were hashed before execution and rechecked unchanged after the
complete run. Source-manifest SHA-256:
`f6db9555f887ffa15da49386b9b473b9a9208c8dc8e6787a523c6b7b543f6ba0`.
Private evidence directory `c05b-reviewed-candidate-20261104-r3` preserves that manifest and the
actual command transcripts, not reconstructed summaries:

- `selected-tests.log`: **193/193** across six selected A/B unit/plain-control suites, exit 0.
- `native-a.log`: **18/18** C05-a native safety/interoperability cases, exit 0.
- `resource-b.log`: **12/12** C05-b checks in **298.62 seconds**, exit 0; this is the explicitly invoked
  resource profile, not full Node/application CI or a release gate.
- Final report `c05b-e653a9ee69401875.json`, SHA-256
  `aa82b4e495430367d4b4fb9eb7d5a516503669fcfe38b47c3b6ffed77fae2b5c`: twelve unique accepted
  rows, zero failures, `cleanupComplete: true`, `local-probe-passed`. Every ordinary worker records
  owned-group quiescence. No C05-b probe workspace remains.

Final evidence-only independent review reconciled those actual files and confirmed the restricted
proceed recommendation without contradiction. The parent then rechecked all source/report hashes,
workspace absence and all 19 C05-b unit regressions. The final private `receipt.json` freezes
source/report/transcript identities, independent dispositions and explicit false gate/adoption/delivery
flags. Receipt SHA-256:
`2575c5b50331894b08e764f6749c0731cf87368be1ef4b418d9804723b842586`.

### Qualification result against unchanged budgets

- Largest Node kernel peak RSS: **230,461,440 bytes (about 219.8 MiB)**, below **256 MiB**, observed in
  the 5,000-entry case. Descriptor samples peaked at **25**, all workers returned to baseline, the
  actual inherited hard limit was **64**, and source-reader accounting peaked at **one**.
- Measured patterned aggregate-size RSS difference, 512 MiB versus 50 MiB: **35,958,784 bytes (about
  34.3 MiB)**, below **64 MiB**. This is a two-point measured-range ceiling, not asymptotic proof or
  a guarantee for every valid archive shape.
- Longest named operation: **49.719 seconds**, below **120**; longest supervised case: **163.308
  seconds**, below **600**. Wall-time variability across runs is retained, not hidden by reporting only
  the faster earlier measurements. Both success and expected-refusal phase durations/outcomes are
  recorded. No ceiling was raised to accommodate the slower final run.
- Largest conservative logical scratch-layout bound: **2,160,414,500 bytes**, below the preflighted
  **4-GiB** allowance; this is not physical allocation/page-cache high-water measurement.
- Exact 50-MiB single-entry, 5,000 distinct nonempty entries, 512-MiB patterned payload and 511-MiB
  incompressible payload passed complete native listing, length-framed per-entry hashes and reverse
  candidate authentication. The 512-MiB positive is explicitly compressible. The incompressible
  511-MiB candidate ZIP was **535,987,918 bytes**, below the separate **536,870,912-byte ZIP cap**.
- A legal 512-MiB incompressible payload was refused when ZIP encryption/container overhead crossed
  that independent cap, leaving no accepted/partial archive. Metadata-only 50 MiB + 1 byte,
  512 MiB + 1 byte and 5,001-entry attempts were independently refused before output creation.
- Real native waiting-input cancel/timeout and mid-extraction cancel passed; the latter observed
  65,536 plaintext bytes before refusal without verified success. The intentionally killed-worker
  fault terminated its stopped native orphan and positively established group quiescence in
  **405.674 ms** before cleanup. Injected no-close/unconfirmed-group and over-budget expected-refusal
  regressions prove those paths retain incomplete evidence rather than qualifying falsely.

### Decision restrictions and remaining authorization

The pinned zip.js/7-Zip candidate is technically feasible within the tested **Ubuntu x64 legal shapes**
and the declared experimental envelope. Retain all quota, authentication, metadata/path, transient
password, bounded resource, owned cleanup and supervisor boundaries if the Owner later selects it.
Do not treat this evidence as a production codec or a key lifecycle.

Windows/WinZip, macOS/Keka, arm64, universal/target-hardware deployment budgets, complete native-process
RSS, page cache/physical storage high-water, physical ENOSPC/power-loss durability and concurrent live
source mutation remain unqualified. The inherited FD limit is child-only; no host configuration,
system package, production dependency/code or live care data changed.

All changes remain **local, uncommitted and unpublished**. C08 source/evidence and its separate
delivery/recovery pause remain untouched. Major CI/full suites/release, publication, merge, deployment,
source-journal recovery, library adoption, C06 and C07 remain held. Focused success and this technical
recommendation are not authority to start any of them.
**Paused at the requested hold:** local implementation, focused qualification, repairs and review are
complete. The next step requires an explicit Owner decision/green light; no major gate or delivery
operation runs automatically from this report.

## C05-b Ubuntu resource qualification authorization (2026-11-04)

Following the proposed next card, the Owner instructed: “Same as before, let's implement and ensure
the quality but not go through gates.” This authorizes C05-b's test-only implementation, focused
qualification, independent review and repairs, not major CI/full-suite/release gates or publication,
merge or deployment. C08 and all runtime/library-adoption/C06/C07 holds remain unchanged.

The [C05-b qualification contract](../features/blue-whale-bw-c05-ubuntu-qualification.md) freezes
the local experimental budgets and legal workload shapes before measurement. Node RSS is capped at
256 MiB, aggregate-size growth at 64 MiB, FDs at 128 with a child-only hard limit of 64, named operations
at 120 seconds, complete cases at 600 seconds and working scratch at 4 GiB. These are experimental
acceptance criteria, not approved universal deployment budgets. Budget exceedance is a legitimate stop
finding, not a reason to raise ceilings after the fact.

All eight C05-a source identities were checked against its frozen receipt and preserved privately
before shared helper edits. The parent baseline repeated 174 selected unit/control tests and all
18 C05-a native cases successfully. The bounded scale changes retain metadata preflight before output,
open source readers sequentially and add explicit native-profile budgets without changing A's defaults.
The initial 47 selected A/B unit tests pass; the baseline-only B selection intentionally records an
**incomplete** report (one case passed, ten selected-out checks), with initialized/peak Node RSS
104,275,968 bytes and 23 sampled FDs. It is not full C05-b acceptance.

### First explicit resource run — parent verified

The focused C05-b profile passed **11/11 checks in 203.85 seconds**, including all ten isolated worker
cases and the aggregate-memory comparison. Sanitized report `c05b-c4e97e402735f71b.json` has SHA-256
`2bf61ccadc5847153c05a9375ef4e3ef02bc6fcca2e0aa8538997393b76652a2`; it records eleven unique
accepted rows, no failures, `cleanupComplete: true` and `local-probe-passed`. No C05-b probe workspace
survived. The twelve owned test/pin paths have source-manifest SHA-256
`3baa7a7425140609638a91036147f5be969ed8a1077d5542f58828dc6c4cc518` (compact JSON of sorted
`{path, sha256}` records), preserved privately before review reconciliation.

| Workload | Payload bytes / entries | Node peak RSS bytes | Complete case seconds | Independent result |
| --- | --- | --- | --- | --- |
| Fresh initialized baseline | 0 / 0 | 104,337,408 | 0.001 | Initialized only; not a payload proof |
| Patterned 1 MiB | 1,048,576 / 1 | 107,081,728 | 0.139 | Native per-entry hash and reverse authenticated fidelity |
| Patterned 50 MiB | 52,428,800 / 1 | 145,113,088 | 2.588 | Exact maximum single entry, both directions |
| Patterned 128 MiB | 134,217,728 / 3 | 158,986,240 | 8.365 | Both directions |
| Patterned 512 MiB | 536,870,912 / 11 | 175,054,848 | 27.364 | Exact aggregate cap, both directions; compressible |
| Distinct nonempty entry-count boundary | 5,120,000 / 5,000 | 224,788,480 | 64.297 | Every listed entry/hash and all 5,000 reverse authentications |
| Incompressible near-cap | 535,822,336 / 11 | 172,589,056 | 73.011 | Both directions; candidate ZIP 535,987,918 bytes |

The largest observed Node peak was **224,788,480 bytes (about 214.4 MiB)**, below the frozen 256-MiB
ceiling. RSS growth between the 50-MiB and 512-MiB patterned cases was **29,941,760 bytes (about
28.6 MiB)**, below 64 MiB. Sampled worker FDs peaked at **25**; every worker returned to its baseline,
and the OS-reported inherited soft/hard limit was 64. The adapter's actual reader accounting peaked
at one. The longest named operation was 18.743 seconds (5,000-entry candidate read), below 120;
the longest complete case was 73.011 seconds, below 600. The largest conservative logical scratch
layout bound was 2,160,414,500 bytes, below the declared 4-GiB allowance. These are tested-shape
observations on this host, not arbitrary archive-shape, native-RSS or universal hardware guarantees.

The legal 512-MiB incompressible payload was separately refused when encryption/container overhead
crossed the unchanged ZIP cap, with no remaining candidate output. Sparse metadata-only refusals
independently covered 50 MiB + 1 byte, 512 MiB + 1 byte and 5,001 entries before output creation.
Actual native waiting-input cancel/timeout and mid-extraction cancel all settled owned process close;
the latter observed 65,536 plaintext bytes before cancellation, with no verified result. Archive/source
preservation, case/root cleanup and FD return assertions passed.

After the resource run, the parent reran **185/185** cases across the six selected A/B unit/plain-control
suites, plus **18/18 C05-a native cases**, without changing that first resource candidate code.

### Independent review repairs — final qualification pending

Independent review found two material gaps despite those passing measurements: worker leader close
did not establish descendant-group termination before cleanup, and an expected refusal could bypass
the 120-second high-resolution elapsed-time check if its event-loop timer had not run. The first
resource run remains descriptive evidence, not final reviewed qualification.

The parent implemented always-on owned-group quiescence settlement for normal and abnormal leader
exits, bounded confirmation, and fail-closed retention/blocking when termination is unconfirmed.
Expected refusals now record/evaluate elapsed time on both success and error paths; budget violations
outrank expected quota/cancel outcomes and are retained in sanitized failure evidence. Metadata-refusal
work and native-lifecycle preparation/probes now use the same accounting.

Causal unit regressions cover delayed/unconfirmed group termination, no premature settlement,
same-group-only signals, retained roots without passed evidence, and simulated over-budget quota
refusal before timer delivery. A new real fault case stops only the owned 7-Zip child and kills only
its worker; the parent must terminate the surviving group and confirm quiescence before cleanup.
That selected real scenario passed, with its partial report correctly incomplete. All **52 selected
A/B unit tests** and **18 C05-a native cases** pass after the repairs. The unchanged budgets/workloads
are now being rerun as a **12-check explicit resource profile**, alongside independent re-review.
Final review approval and the proceed/stop recommendation are not yet claimed.

A second full explicit run passed **12/12 in 195.067 seconds**, report
`c05b-12f2c54a09cb2b2a.json`. The parent inspected its actual phase receipts, including timed quota
refusals and lifecycle operations, positive owned-group quiescence and the real orphan-consumer case.
Re-review then identified two remaining supervisor edges: watchdog rejection still depended on a
leader `close` event, and supervised elapsed-time failure did not outrank an already expected worker
rejection. That run remains pre-final descriptive evidence, not final reviewed qualification.

Both edges are repaired in the same bounded supervisor: watchdog expiry initiates once-only bounded
settlement without waiting for leader closure; unconfirmed termination reaches retained-root blocking
before the outer Jest timeout. A monotonic elapsed overrun always disqualifies the case, preserving
the underlying rejection separately. Injected no-close/live-or-inaccessible-group and 600,001-ms
orphan-recovery regressions pass. All **55 selected A/B unit cases** and the selected real orphan
scenario pass. The candidate is frozen for the final full focused run and independent correction
review; no resource ceiling or workload was reduced or inflated.

Final targeted independent correction review **approved the bounded test-only C05-b supervisor**,
closed both remaining findings and found no remaining material must-fix. It inspected the final
control flow, causal regressions, profile retention/admission and actual selected-orphan report.
The parent re-inspected artifacts and reran all 55 selected A/B unit cases successfully. Final-source
resource acceptance still awaits the already running frozen-candidate evidence job; this approval
does not substitute for that result or authorize library adoption, major gates or delivery.

No production dependency/code, system installation, global resource limits, source delivery journal,
live records or C08 evidence were changed. C05-a remains an unpublished local checkpoint, not a
delivered feature or previously adopted library.

## C05-a Ubuntu candidate checkpoint — focused evidence (2026-11-04)

The isolated implementation is present locally and remains **uncommitted and unpublished**. It owns
only `tests/helpers/blue-whale-c05a*.js`, its selected unit/native-profile files, public artifact pins
and this documentation. Production dependencies, archive readers/writers, routes and key services
are unchanged. This is candidate feasibility evidence, not a production library selection or C05-b,
C06 or C07 completion. All major CI/full-suite/release gates and delivery operations remain held.

### Candidate and native boundary

- Ubuntu 26.04.1 LTS x64, Node `v22.22.1`; private `@zip.js/zip.js@2.23.0` through the pinned,
  self-contained `index-native.cjs`, with web workers disabled; official Linux 7-Zip `26.05`.
- The [public artifact pins](../../tests/fixtures/blue-whale-c05a-artifacts.json) record official
  URLs, npm integrity, tarball SHA-256, globally sorted candidate-tree digest, exact entry digest and
  native executable digest. The opt-in profile verifies them before loading/running either artifact.
  Missing, unverified or non-private artifacts fail `C05_PROFILE_BLOCKED`; no installation or skip.
- Actual native password transport was proved before the matrix: creation uses bare `-p`, whereas
  extraction/test omit `-p`. Disposable in-memory passwords travel through stdin only. Arguments,
  allowlisted environment and bounded captured output are checked for password disclosure. No PTY,
  plaintext password file, system package installation or production dependency change is involved.
- ZIP names and central-directory metadata remain visible. Reports do not claim metadata secrecy or
  an independently observed AES vendor/version; AES-256 is checked per payload by 7-Zip's listing.

### Parent-verified focused results

- **36 deterministic tests passed**, including existing quota derivation, lowered private limits,
  unsafe/duplicate/symlink metadata, sanitized errors, owned-child cancellation/deadline/close,
  artifact refusal, every-payload listing admission, descriptor closure after injected `fstat` failure,
  unrelated-error/authentication distinction and case/root cleanup faults that cannot publish a pass.
- **18 explicit native cases passed**: both independent interoperability directions, correct-key
  controls before wrong-key/ciphertext/authentication-tag/truncation negatives, five hostile-metadata
  variants, ZipCrypto refusal, real mixed-AES/plain and unexpected-entry refusal, lowered quotas and
  foreign ownership, streaming, cancellation, source growth and preservation of primary cleanup errors.
- The four selected plain-archive controls still pass **138 tests**; running them with the new unit
  suite produced **174/174**. These controls are not independently counted as AES interoperability.
- Forward acceptance compares the complete normalized payload set, exact sizes, AES-256 on every
  payload and independently extracted SHA-256. Reverse acceptance authenticates each entry before
  exact size/hash agreement. Generated fixtures include empty/binary/Unicode content and byte-exact
  malformed, CRLF and non-UTF-8 JSONL. The duplicate case witnesses two entries encountered and one
  authenticated before refusing the second normalized alias.
- The 1-MiB input produced 21 file-backed output chunks, maximum source request/output chunk
  **65,536 bytes**; reverse archive reads peaked at **65,557 bytes**. Output preceded source EOF and
  a held sink blocked completion. These are small capability observations, not peak-memory,
  full-limit, performance, hardware, arm64 or 512-MiB envelope qualification.
- Case evidence is accepted only after case cleanup; root cleanup precedes passing-report
  publication. Injected cleanup faults throw and persist incomplete, never passing, evidence.
  The verified run left no probe workspaces. Private report `c05a-37aae621938f9021.json` has SHA-256
  `654b1d228eb22d1299c07fa5ab3830f9cb058fa5e4df0da10ccb74e48e4345b4` and records 18 unique cases,
  `local-probe-passed`, `cleanupComplete: true`, and explicit false full-gate/adoption/integration flags.
  Its test-source manifest digest is
  `1c9fd8e0c1fff1380a89e8b15ed191342161f9d3bc808440197f57c3700cd3a5` (SHA-256 of compact JSON
  records `{path, sha256}`, sorted by the eight owned test/pin paths).

### Independent review and authorization boundary

Independent read-only review required five repairs: cleanup-aware report publication, a causal
normalized-duplicate fixture, successful same-archive controls for authentication negatives, complete
per-entry native listing checks without an unsupported AE-2 claim, and descriptor cleanup on reader
setup failure. The parent implemented focused regressions and independently reran the commands above.
Independent re-review **approved the bounded C05-a test-only slice**, closed all five findings and
found no remaining material must-fix. It directly inspected the corrected code, causal tests and
the 18-case sanitized report; the parent independently ran the focused commands. The review does
not approve production adoption, a full C05 decision, major CI or delivery.

After approval, the parent confirmed that the eight test/pin source hashes still match the reviewed
manifest and repeated the final selected **174/174** and native **18/18** commands with exit status
zero. The private `reviewed-checkpoint-20261104` evidence directory freezes the source manifest,
focused-run transcripts and receipt. Receipt SHA-256:
`48ff219c6d7db3cbad3fad27f790219c39171154e0ca9fb5e08433e171c364dd`.
Its post-review native report `c05a-32a94a3d17b4d0f0.json` has SHA-256
`0418fb2ff9f1a797e9726f9de8eb2717c683fef6801eab1e313797a3544cebdb`, 18 unique accepted cases,
successful cleanup and no surviving probe workspaces. This is a focused experiment receipt, not a
source-delivery/full-CI receipt.

Windows/WinZip, macOS/Keka, arm64 and full operating-envelope qualification remain explicitly
unqualified. Real interrupted native-child behavior, physical disk-full/power-loss durability and
arbitrarily mutable live source trees are also not qualified by the injected faults/generated fixtures.
C08 source/evidence and its separate delivery/recovery pause are untouched. No full CI,
commit, push, PR, merge, deployment, source-journal recovery or C06/C07 dispatch occurred.
**Paused at the requested major-CI hold**: the next action requires the Owner's explicit green light,
not an inference from this review or the focused passes. Publication and delivery remain separately held.

## C05-a Ubuntu-only implementation authorization (2026-11-04)

The Owner authorized an isolated C05-a candidate/evidence implementation, independent review,
repairs and focused tests while the delivery pipeline improves separately. Major CI/full-suite/release
gates remain held until a later explicit green light; there is no publication, merge or deployment
dispatch. The Owner separately approved a new private worktree/branch and pinned test-only candidate
downloads, without system installation or production dependency changes.

The blocking verification scope is amended to Ubuntu: retain the original cross-platform scope only
if the assistant can self-validate it without requiring a physical Mac; otherwise use Ubuntu-only
qualification. No macOS execution environment is available here, so WinZip/Windows and Keka/macOS are
deferred/unqualified, not falsely reported as passed. The pre-existing four-tool matrix below is
retained as historical scope. Encryption/library adoption and C06/C07 integration still require their
existing decisions; no schedule, key service or archive format is selected.

The [C05-a probe contract](../features/blue-whale-bw-c05-ubuntu-spike.md) defines generated-data
bidirectional candidate/7-Zip fidelity, safe transient-password transport, streaming capability and
negative/ownership/cancellation proof. Use a thin test helper and explicit profile, not another archive
framework or recovery harness. Small-probe evidence is not full 512-MiB operating-envelope or C05-b
qualification. Candidate APIs and password transport are being researched before the native matrix;
no encrypted-interoperability pass or library selection is claimed by this kickoff.

The new branch `spike/blue-whale-c05-ubuntu` starts from local master
`6a181a178cc0fcb4dda4c0ddcee51a4ed59c4fcd`, independent of the unmerged C08 implementation. Shared
remote-tracking refs were not advanced during the other delivery/CI work. The accepted C08 source
`1e88aaaa97b492904c41c71dd5115348a5ee915d`, its separate checkpoint and worktree/evidence remain
frozen, with its source recovery/publication/deployment pause unchanged.

Parent baseline verification passed 138 cases across the existing archive-helper, streaming staging,
file-backed export and current-default-V2 suites. These are plain-archive controls, not AES or major-CI
acceptance. The configured implementation pool's recorded cooldown is not reset or bypassed; the
parent owns bounded implementation and integration, with independent read-only safety/review lanes.

## BW-C20 care source-binding refresh supporting #983 (2026-10-24)

The #983 thumbnail worker adds Python `-B` to its isolated invocation. Because the BW-C20 care
executable closure includes `lib/source-ownership.js`, the source-bound care digests for v7–v11 and
their five matching Keeper canary baselines were recomputed from the reviewed bytes. Only those five
`careContractDigest` values and five corresponding `baselineCareDigest` literals changed; contract
versions, other digest fields, inventory membership, review rules and negative tamper assertions are
unchanged. The focused disposition, weight-preference, Keeper-binding and care-closure suites pass
**93/93** under `umask 002` with the prepared toolset. An authority enrolled against the prior source
bytes fails closed rather than silently reusing stale review. This is source-binding maintenance only:
no Blue Whale runtime behavior, data, migration, re-enrollment, backup or recovery operation changed
or was authorized. The exact #983 integrated gate remains pending; all existing Blue Whale operational
holds remain.

## C08-a delivered in 3.15.0; operational holds retained (2026-10-18)

The third exact integrated local gate **passed all 39 commands**, including all three blocking visual
suites, in run `ba19adc9-751d-4b0e-926e-2b36613c448d` (2,710.616 seconds). Its candidate tree
`d47ab0436abf997993352d73def3a8e2da1d0914` exactly matches the actual merged tree of
[PR #957](https://github.com/mv2sa/terrarium-tracker/pull/957), merge commit
`222a6daa20ca1e3dce79255836c5f37c6971012d`. Normal hooks and identity-scoped outgoing commits
were used; no protected check was bypassed. Earlier failed runs below remain failures.

The acceptance receipt SHA-256 is
`5bfce6960a86b430dea28b3c4b076921ab24de2213af5b4a94587fb1c0d1c98b`; complete gate log SHA-256 is
`7022c2b56d32eebbebeb0375299466afa925fda388f7f9373515b908b4b0e44e`. Parent native qualification
remains 314 tests across 27 suites with zero skips and strict 100% coverage of all five changed
backend modules. Independent correctness/security source and test-only correction reviews approved
the checked bytes, without weakening assertions, deadlines, skip policy, quotas or durability.

The actual merged-source check and primary fast-forward preserved all nine staged recovery files,
the untracked artwork, their modes/ownership and the exact staged patch. The merged feature branch
was deleted locally and remotely only after ancestry proof; the owned worktree is retained for the
release and documentation closeout. Other sessions' worktrees remain untouched.

[Hosted CI run 39098139584](https://github.com/mv2sa/terrarium-tracker/actions/runs/39098139584)
failed all four jobs before executing any steps. Each annotation identifies an account payment or
spending-limit block, not an observed code failure. It is not a hosted pass; no billing, workflow or
validation policy changed. The existing Owner local-validation/no-Actions-prerequisite direction
remains in effect, and credible code regressions are not ignored.

The official non-publishing amd64/arm64 OCI rehearsal passed with embedded metadata verification.
Release **3.15.0**, format **2**, was then published once to both GHCR namespaces for immutable
source `0a30bf52280e522eab575d8ac717849a73eed567`. Independent registry readback and published
metadata verification established:

- Common index: `sha256:d5e742f023e546bb8edc4fd68aa03727f93a0856bc25e76cc064241689f2610a`.
- `linux/amd64`: `sha256:25e6b92859fa05ac2f0e66f96dac3098607678fc503ae105cb3f156f7f04d11c`.
- `linux/arm64`: `sha256:a4ec0e5f1910e2ea71ee650be8a47b3c5a9147df7efa9cc9c5022eba180c11b3`.
- Publication log SHA-256: `8810f7df41135d6ba7516391cd8f90abd81e4c4fec82926477b5799caa3f32ba`.

**The authorized image-only rollout completed.** Private copies of the previously reviewed helper
and envelope were derived only by exact release/baseline/path substitutions; parent verification
proved byte-for-byte mechanical derivation, and unrelated toolchain/source/Compose/outer-lock pins
remain unchanged. Parent synthetic acceptance passed **171/171**, zero failures/skips, and independent
rollout review approved the checked helper/envelope/pins and evidence-bound identity. The default
dry-run passed before explicit apply; apply reported healthy, evidence retained and locks released.

The helper SHA-256 is `1719d82b9bbddd736fafa7dd884ef2dbcabd3945e1945e3bedb0d297c38fe2f8`;
envelope SHA-256 is `a319484898d13fde6bec67a4478da1a9821588f81a3e81b3eb879f6031f29d4e`;
identity SHA-256 is `ff3ce97b9f52e806215b320a574712d92873d1b7f0580145c6e235709601e9c4`.
The actual deployment record SHA-256 is
`b81d4621dd0992b3445d15cd821733f9a0b07ddcce7eca0f08be19df937a3827`.

Parent live verification confirms **3.15.0**, exact source `0a30bf52`, format **2**, healthy with
zero restarts and non-root user `10001:10001`. All nine mounts, two-file Compose provenance, port
publication and restart policy are preserved; complete protected Config/HostConfig and network
fingerprints match, with MTU **1280**. The on-disk change was limited to the image-reference
assignment; the 3.14.1 rollback preimage is retained privately with mode 0600 and verified checksum.
All ten user-work files and the exact staged patch remain preserved after apply.

Independent direct readback compared **36 changed production files** against reserved Git source,
with zero mismatches. The deployed operator's `--help` succeeds without constructing a recovery
service; no live capture, preview or restore was executed.

Two initial host `/api/version` verification requests timed out at 10 and 15 seconds after apply.
Read-only health metadata subsequently showed three failed probes followed by successful probes;
inside-container and clean host requests then returned the exact 3.15.0 identity, with the later host
request taking 0.001012 seconds and no container restart. **The latency cause is not established.**
This observation is retained rather than attributed to a proxy or silently waived. Independent
post-deploy review approved closing the bounded image-only checkpoint: its separate clean host GET
returned HTTP 200 in 0.131324 seconds at the exact identity, with failing streak zero and all five
retained health probes successful. No current must-fix, rollback need or additional Owner decision
was established. This does not resolve the cause or establish sustained-performance qualification.

The project backlog retains **Unexplained post-restart availability stalls and health-status
freshness** with both failed requests and failed probes. Do not label the episode normal warm-up,
proxy failure, a C08 regression or root-cause resolution without evidence. A repeated timeout,
health failure, restart, identity/configuration drift or integrity concern reopens assessment before
any mutating remedy; live-data and hardware investigation permissions remain separate.

This is C08-a delivery evidence, not full C08 completion, Owner acceptance, production backup
activation, live restore, engine/format adoption, trust/schema changes, retention, full F/I, C03 or
authorization to dispatch C08-b. Remaining operational holds are unchanged.

### Documentation receipt validation

The first exact receipt-candidate gate, run `27824688-6f34-4bd0-8629-2bfeaedf113a` on tree
`e5104e63564fce5b477f59766d51e7cc409fdb86`, **failed** after 1,969.428 seconds: 31 commands
passed, while three unchanged generated migration-CLI tests exceeded their default 5,000 ms deadline.
Browser/visual stages were not reached. The failed log is privately retained with SHA-256
`cd5097fcf23ff18c839bfbdf562519ba6946a10dd5d379ef5535f54f5d88c64d`.
This does not relabel the earlier successful source/release gate or establish a production migration
failure. The receipt changes exactly one generated-fixture line in
`tests/sensor-authority-migration-v9-cli.test.js`: initial `V7_SCHEMA` construction now runs inside one
transaction. Oracle comparison established identical V7/V8 logical schemas, all typed rows, pragmas,
integrity/FK checks and complete V8 preflight reports/tokens. All seven seed inserts and the real
V7-to-V8 migration remain outside that wrapper; production migration, backup/fsync operations,
dependent recovery assertions, default 5,000 ms deadline and full-gate policy are unchanged.

Parent focused acceptance on the gate's ext4 filesystem passed all 14 CLI cases in 4.218 seconds for
the whole file. Independent focused ext4 repetitions also passed 14/14 under the original deadline.
These are logical/functional and matched-filesystem focused checks, not proof of full-gate timing
resilience or resolution of the separate live availability episode. The final exact full gate still
decides receipt acceptance. Publication/merge and final owned cleanup require that actual success;
no failing result is waived.

### Owner verification and remaining roadmap

- Read-only installation check: `curl -fsS http://127.0.0.1:3003/api/version` should report 3.15.0,
  source `0a30bf52280e522eab575d8ac717849a73eed567` and format 2.
- Read-only deployed operator check:
  `docker exec terrarium-monitor node scripts/blue-whale-backup.js --help` should show capture,
  preview, apply and explicit same-job resume flags. It does not construct a recovery service.
- Functional restoration remains an isolated generated-data workflow under the existing
  [manual staging contract](../features/blue-whale-manual-staging.md); do not run production capture,
  preview/apply, activate backups or use private datasets merely to verify this deployment.
- C08-a is the delivered selected card. C08-b and every later card require their existing scoped
  selection/prerequisites; full C08 and Blue Whale project completion are not claimed.
- The delivery-receipt PR and retained evidence carry their actual final gate, merge and cleanup
  identities only after verification. No prospective identity or future acceptance is asserted here.

## C08-a bounded manual restore capacity admission (2026-10-17)

### Qualified source; release acceptance pending (2026-10-18)

The second exact gate, run `77b1fec1-6795-4bcc-8f01-4d4b1954c0bc` on tree
`3bc361097a47b55b829b30c5f2e6112e11916754`, also **failed**: 31 commands passed before
the Node command reported two unchanged 5,000 ms deadline failures in the compound continuity/media
capture-negative tests. All permission-fixture failures were repaired. Browser/visual stages again
were not reached. The 2,120.354-second failed run is privately retained with log SHA-256
`05bed3a0a98d00dd42b64e086b1bed9ff8c88ca3b7334061bb96cc895d9c82fb`.
Those last two three-scenario batches are being isolated into six independent cases without changing
their fault premises, expected codes, default deadline, skip policy or production source.

The resulting capture file passed all 38 stock cases (one existing native opt-in case skipped).
Three bounded parallel repetitions each passed all six isolated continuity/media negatives, retaining
the default per-test deadline; their 6.420–6.556-second whole-process durations include test setup
and do not claim production performance or full-gate success. Re-review and renewed exact integrated
acceptance remain pending.

The final capture-only re-review approved the six isolated continuity/media tests, verified an
identical original assertion list and equivalent fresh-fixture premises, and confirmed no timeout,
umask, source or skip changes. Its artifact hash matches the parent-tested file. The next exact
gate must establish the complete integrated result; both prior failures remain preserved.

The first exact integrated gate, run `0fdae0de-6149-4ef2-ab4f-ad6cba4173f7` on tree
`3ce7913ee0c31918065810c484e3f78066f0a2e1`, **failed** after 1,853.868 seconds: 31 commands
passed and the Node command failed with eight assertions across three suites. Browser/visual stages
were not reached. Failure evidence and its log SHA-256
`ffda36284b6f35c03ed0c3486787b531b45b0770ca4f678f6b4485f4e55b81a1` are retained privately.

Parent reproduction confirmed that insecure permission fixtures created without explicit `chmod`
become safe-looking under umask 022; an unawaited rejection also races fixture cleanup. A separate
six-scenario capture-negative test exceeded its unchanged 5,000 ms cumulative deadline under full
load. Bounded corrections own only those three test files: establish actual insecure inode modes,
await existing rejection assertions and separate independent negative scenarios without weakening
assertions, deadlines, durability or production checks. All five reviewed production modules remain
byte-identical to reserved source `0a30bf52`; the native/source proof below remains valid within its
scope, but does not substitute for renewed exact integrated release acceptance.

Parent verification of those test-only corrections passed 34 capture cases (one existing native-port
opt-in case skipped in this stock diagnostic) and all 60 permission/operation cases separately under
umasks **022, 002 and 077**. Insecure fixture bits are explicitly established and asserted, and the
previously unawaited rejection checks are now awaited. The capture negatives are six independently
initialized cases under the unchanged default deadline. Independent review and a fresh full gate
remain required; the failed first run is not relabelled as a pass.

Independent test-only re-review subsequently approved all three corrections: the original assertion
multiset is preserved, seven fixture-bit assertions strengthen the negative premises, all asynchronous
rejection checks are awaited, and no timeout or skip was added. Parent artifact hashes match that
approval. A fresh documentation-inclusive exact gate must qualify the corrected candidate before
push/merge or publication; the immutable source reservation remains unchanged.

The final parent-controlled generated-data/native run passed **314 tests across 27 suites**, with
zero skips and strict **100% statements, branches, functions and lines** for all five changed
backend modules. It includes actual capture, original-point restoration, application startup and
HTTP/restart proof, same-job recovery and the focused capacity failure matrix. This is isolated
staging evidence, not physical storage, NAS, live-data, target-hardware or full F/I qualification.

Independent security re-review approved token-bound lock/error behavior. Final independent correctness
review approved the source and phase-peak accounting: shared pools gate the maximum justified
concurrent phase total, not a false sum of continuity scratch with later media. The extracted context
validator, canonical serialization and history-root helper were AST-equivalent to baseline; moving
them and the existing error helpers preserved readable source without increasing budgets.

The inherited cumulative edge test was split into 16 independent scenarios under the unchanged
60,000 ms deadline. Parent AST comparison preserved all 93 original scenario statements exactly;
the complete edge file passed all 20 tests, and the native coverage run includes them. Historical
timeouts and the earlier insufficient-coverage run remain failed diagnostics, not retroactive passes.
The five-suite capacity group separately passed 58 tests with full capacity-module coverage; the
three source-binding suites passed 83 tests without digest or capability changes.

The exact documentation-inclusive release gate, immutable release reservation, PR/merge, image
publication, deployed revision/health/preservation checks and safe owned cleanup remain pending.
Actual delivery identities belong in the milestone PR and retained receipts only after they exist.

The normal identity-scoped source commit is `0a30bf52280e522eab575d8ac717849a73eed567`.
The official release CLI first checked both GHCR namespaces and Git tags without mutation, then
reserved **3.15.0** for that exact source in the append-only ledger. Format remains **2**. The
reservation and this evidence update belong to the same vertical-slice delivery branch; reservation
is not publication, merge, deployment or operational backup adoption. The exact integrated gate
must include these ledger/documentation bytes.

The Owner selected and authorized the planned C08-a manual Strategy B restore slice through
implementation, independent verification/review, normal PR delivery and safe cleanup. The existing
export advisory policy is explicitly extended to this restore card: unknown, provisional,
root/unverified or estimated capacity is advisory; only demonstrable insufficiency blocks. No
reserve floor, bypass flag, quota increase or complete-operation sufficiency guarantee is introduced.

The single integration owner coordinates one implementation lane over the existing manual recovery
service/materializer and focused tests. Admission belongs before engine payload extraction and
before destination roots, recovery evidence or restored payloads are written. Scratch, staged upload
and destination allocations must account for shared filesystems without counting already-allocated
bytes twice. Existing durable checkpoints, job identity, cancellation, owned cleanup and fail-closed
resume remain binding. No sensor-recovery-internal edits or unrelated staged work are included.

Baseline at `b79c3f5b26fad14c646e9f0189a6867ff4a2f0e7` passed 77 tests across the three capacity
suites, materializer and manual-workflow suite using borrowed dependencies (focused diagnostic,
not full-gate proof). Independent review, strict changed-module coverage, the exact integrated
local gate with all three visuals, delivery and merged-source verification remain pending.

The first parent native generated-data run passed 272 tests across 22 suites with zero skips,
including application startup and same-job resume, but its selected corpus did not reach strict
changed-module coverage (95.11% statements, 92.71% branches). That command remains failed;
the initial component-only coverage claim is not release acceptance. The integration owner is
reconciling the independent correctness/security reviews before candidate freeze and complete
focused coverage; one unused import also remains to be corrected.

Both independent reviews requested changes on the initial candidate. Required corrections cover
process-owned, lock-store-scoped retry authority (a same-PID foreign lock was independently
reproduced), preservation of notes/DLA disk-full classification, byte rather than file-count preview
metrics, advisory treatment of transformed source sizes, fresh post-upload admission, future
continuity scratch/bootstrap allocations, and verified resume accounting without recounting existing
output. Passing native happy paths do not waive these negative cases. The original implementation
lane owns the bounded correction; no release candidate or deployment is accepted at this checkpoint.

After the second implementation under-delivered, the parent took over the remaining bounded repairs.
Parent acceptance now passes all 56 C08-a regressions across five suites, including actual notes
atomic-write disk exhaustion, completed-category/absent-marker retry, retained-token replacement,
independent continuity scratch, scratch/staging pooling and partial allocation accounting. Independent
security re-review approves the exact checked source; correctness re-review, investigation of an
existing combined materializer-edge timeout, strict changed-module coverage and release acceptance
remain open. No deadline, assertion or gate failure is waived. The retained deployment helper/envelope
hashes match the prior independently reviewed rollout, and its 171 synthetic tests pass; release-specific
binding and deployment are still pending.

App-image deployment is authorized only after review, required gates and merge at this observable
checkpoint, preserving the running nine-mount, two-Compose-file topology, non-root identity,
format 2, MTU 1280 and current backup configuration. The running 3.14.1 image remains the rollback
baseline until an actual qualified release is published. This is not permission for backup activation,
live-data restore/rehearsal, engine adoption, trust activation, schema migration, retention changes,
full F/I, C03 or cleanup of uncertain resources. C08-b and every later card remain unselected.

## Bounded-session planning and dependency ordering (2026-10-17)

The remaining Blue Whale implementation roadmap is organized into a [bounded-session execution plan](blue-whale-bounded-session-plan.md) covering 35 task cards across the 19 open parent packages. Baseline manual Strategy B implementation, native verified restore proof, and local release gates were delivered in merged PR #954 (commit `5735d1f2c94ea9d77b0b839da09e36ee516928e1`, gate 39 passed).

Current status in this section supersedes earlier narrative claims regarding C20 ("F continuation active / bootstrap first") and C08 status without rewriting the historical table: the export preflight delivered in PR #884 and the manual staging delivered in PR #954 do not complete C08, whose remaining restore-admission (C08-a) and destination/shared-filesystem capacity contracts (C08-b) remain open. The parent integration owner will define the exact scoped restore seam for C08-a at kickoff rather than expanding scope now. External camera FTP writers in C13 remain explicitly uncovered and require an explicit supported writer qualification decision rather than an assumed checkbox.

This planning breakdown establishes single-outcome execution bounds, a topologically sound priority queue, and explicit handoff contracts; it is a planning artifact only and confers no authorization for prospective backup activation, live-data access, engine adoption, live schema migration, or retention policy changes.

## Manual B implementation, review and release-evidence boundary (2026-10-17)

The minimal application-integrated staging implementation uses temporary controlled-source sessions,
the maintained pre-ZIP selective exporter and G2/DLA projection, mature candidate storage, and existing
durable restore jobs. Normal Gaia startup consumes verified completed-job evidence and opens historical
data separately from its disabled prospective live authority. No permanent source enrollment,
comprehensive receipt authority, parallel publication framework or extra restored-server launcher is
introduced. Capture requires the owning live controller; standalone preview/apply use the small paired
native-ID index, and explicit job-ID resume reuses verified existing checkpoints.

Independent review found and verified repairs for the uncoordinated service fallback, failed-apply
lock retention and missing operator resume path. A subsequent narrow review found no must-fix in the
final safety refinements. Parent verification passed 146 explicitly native tests across ten suites,
including actual C1/C2 capture, original-C1 restoration, cold source/cache recovery, wrong-key refusal,
the real operator and standalone CLI, candidate exclusions, normal fresh Owner authentication,
authenticated care/profile/media/catalog/history/trend HTTP reads, restart and CLI resume after a
cancelled apply. The observation fixtures explicitly distinguish confirmed records from pending
candidates and assert byte preservation of blank, malformed and invalid-UTF-8 lines.

The integrated restore/marker evidence checks passed 97 tests with full changed-library coverage;
new dead-code findings were removed without a baseline exception. The five shared care bindings were
refreshed only for the reviewed source-ownership inventory change, retaining the negative canaries and
unchanged inventory/suffix policy. Component and native counts do not substitute for release acceptance:
the milestone PR carries the exact local gate receipt, all-three-visual result and actual merged-SHA
verification. The completed plan and receipts distinguish source implementation, staging qualification
and delivery from operational adoption.

Production/live-data use, deployment, engine/format adoption, trust activation, live-schema migration,
full F/I, C03, retention changes and uncertain-resource cleanup remain held. Existing archive readers,
AES-ZIP/key interoperability, credential exclusions, history coverage, daily cadence and quotas remain
binding. Foreign or uncertain lock tombstones and held dirty worktrees are preserved for ownership
diagnosis rather than force-cleaned.

## Manual B application proof recorded; final qualification pending (2026-10-17)

The parent independently executed `tests/restored-installation-e2e.test.js` with the explicitly
configured qualified restic candidate. The actual controlled-source operator captured C1 and C2;
standalone preview and confirmed apply restored original C1 by its exact native IDs. Original source,
capture scratch and repositories were unavailable to the restored runtime. Actual `server.js` then
passed fresh normal Owner setup/login, authenticated care/weights/profile/raw-image/logical-series/
history/trend HTTP reads, loopback verification and restart with preserved authentication. Repeat
Owner setup was refused, live machine/control paths stayed unavailable and the outbound test trap
received no request. This is isolated generated-data staging proof, not production or F/I acceptance.

The final composition preserves genuine empty prospective live authority and pre-auth storage;
managed dormant history and its ledger live separately under `sensor-history`. Existing recovery
guards are unchanged. Completion is bound to the existing restore job, category checkpoints, actual
DLA bytes and legitimate restore bootstrap, not a separate receipt/publication framework.

Additional parent checks passed: 57 source-session/runtime/ownership tests; 65 operator/point/CLI
tests with full changed-library coverage (native-only tests explicitly skipped in that hermetic run);
33 restore-evidence/file-safety tests with full coverage for those two modules; and the actual native
credential-canary recovery check. These counts are scoped evidence, not a substitute for the release
gate. The remaining plan step is still open: finish restore failure-path coverage, reconcile independent
integrated review, refresh only explained source bindings/canaries, run the exact local gate and all
three visual suites, then deliver and verify the actual merged candidate. No new milestone PR or
production activation is claimed by this checkpoint.

## Revised minimal scope approved; autonomous completion resumed (2026-10-17)

After reviewing the narrowed existing plan and confirming it did not reverse Strategy B, the Owner
directed completion without routine guidance, stopping only for an absolutely critical Owner decision.
This supersedes the scope-review pause below, not the operational holds. Execute the minimum usable
manual staging workflow through independent review, exact local gates, normal delivery and actual
merged-SHA verification; component coverage or fixture-only evidence does not establish completion.

Reuse existing export, G2/DLA, restore jobs/apply/checkpoints, continuity/profile/media handling and
normal Gaia startup. The approved additions are a temporary mechanically enforced named-writer
handover for populated isolated staging, historical-only composition with legitimate fresh bootstrap,
missing installation/category completion checkpoints inside existing jobs, and only a minimal paired
native-ID index if existing metadata needs one. Review exact interfaces within that boundary without
turning ordinary implementation decisions into new Owner approval gates.

Do not retain permanent source enrollment, comprehensive custom receipt/descriptor authority, a
parallel transaction/publication/resume framework, mandatory installation-child layout or a separate
launcher protocol merely because the preserved WIP contains them. Production/live-data operations,
deployment, engine/format adoption, trust, live-schema migration, full F/I and C03 remain held;
coverage/history, cadence, key separation, portable compatibility, fidelity and quotas remain fixed.

## Authorization boundary checkpoint (2026-10-17)

Implementation is paused for an Owner scope decision, not marked complete. The authorized outcome
remains a usable application-integrated manual staging backup/restore workflow under Strategy B.
The work expanded into new managed-source eligibility/enrollment, persistent point/receipt schemas,
restore publication and resume state, fresh marker provenance and authority, and launcher/runtime
configuration behavior. Those specific design choices must not be self-authorized by an agent plan
or review. Existing work is preserved for scope reconciliation; no production, live-data, deployment,
engine/format-adoption, trust, migration, full F/I or C03 hold is lifted.

PR #950's fixture evidence remains valid only within its original scope. Focused component checks
have passed, but the integrated manual workflow has not passed final independent acceptance or the
exact release gate. A generated credential-path canary exposed an unsafe staging implementation;
that finding and subsequent repair evidence are retained. Cancelled writer generations left partial
changes that still require reconciliation, review and validation if the corresponding scope resumes.
No new commit, push, deployment or operational activation was performed for this integration WIP.

## Scope reconciliation: finish the application-integrated B deliverable (2026-10-16)

The Owner clarified that adapting and validating B was expected to include a usable manual application
workflow, then explicitly requested completion. PR #950 delivered qualified fixture tooling, not that
entire outcome; its accepted evidence remains valid within that scope. The overall B deliverable is
therefore **partially delivered**, not complete and not replaced by a newly proposed milestone.

Remaining acceptance is real application-path capture with a genuine declared-writer boundary,
preview/confirmed restoration into separate fresh roots, legitimate format bootstrap and fresh
authentication, followed by actual Gaia startup and HTTP reads of restored care, profiles, media and
historical sensor data with source/capture roots unavailable. A read-only namespace alone does not
freeze external writers. Validated DLA may serve historical queries directly without pretending to
be live V10 or activating R1 trust. Live ingestion, hardware readiness and scheduling must remain
explicitly unavailable in this restored mode. No live datasets, production activation/deployment,
engine/format adoption, trust provisioning, live-schema migration, full F/I or C03 authority follows.
Airflow and the two-year scenario remain hypothetical; current coverage and retention are unchanged.

## Capture Strategy B redirection and bounded adaptation authorization (2026-10-16)

Following simplification review of backup and recovery complexity, the Owner explicitly authorized
redirecting the incremental capture path to snapshot-first **Capture Strategy B** ("log the decision,
amend plans then adapt current implementation and validate").

- **Bounded Scope & Status:** Execution is active strictly within the bounded scope of adapting and
  validating existing generated fixtures under Strategy B. Broad Foundation and Integrated Proof (F/I)
  remains paused and held. No production deployment, archive activation, live database migration,
  `BW-C03` production-dataset rehearsal, or operational cleanup is authorized. Strategy B is not
  claimed qualified until empirical proof is established. At authorization no Strategy B unit tests,
  native runs, or full gates had been executed.
- **Strategy B vs. Option B Roadmap DAG:** "Capture Strategy B" denotes the architectural capture
  strategy (snapshot-first staging via full SQLite backup and DLA projection, offloading deduplication to
  mature engines), contrasting with Strategy A stream-witness capture. It is **NOT** the Option B
  roadmap DAG. All 20-package dependency graph edges are preserved until specific future amendment;
  this redirection simplifies implementation boundaries within `BW-C20` without a 21st workpackage and
  without bypassing `BW-C20:F -> BW-C03`, `BW-C20:I -> BW-C10`, or `BW-C20:I -> BW-C17`.
- **Contract Amendment & Historical Reference:** The active `BW-C20:F` acceptance references are
  redefined: prior requirements mandating routine-history-read avoidance, universal per-writer durable
  witnesses, and failing routine full SQLite page copies are marked historical for the Strategy B scope.
  Strategy B explicitly permits measured full SQLite Backup API stepping and DLA projection. All
  non-negotiable invariants remain: complete inclusion of all supported writes, source immutability,
  byte-preserving JSONL handling, strict credential exclusion (raw SQLite is NEVER engine payload),
  defensive secret exclusion, and separately recoverable keys.
- **Architectural Corrections & Policies:** Routine backup publication requires complete-success graph
  closure and independent readback verification of newly written objects within declared scope; clean-host
  full scratch restore is an initial/integrated qualification and drill proof, NOT a daily full-restore
  requirement. All-category daily cadence, full historical ledger coverage, and separate raw-media
  pipelines (`BW-C12`–`BW-C14`) are preserved; hypothetical mentions of Airflow or 2-year retention are
  non-binding context only. Overbudget or incomplete runs publish no recovery point and record increasing
  age. Quotas (5,000 entries, 50 MiB chunk, 512 MiB uncompressed payload/ZIP cap), writer quiescence without
  heating interference, and held engine/format selection gates remain binding.
- **Ledger Parking & Preserved Holds:** The unfinished worker lifecycle cost ledger WIP belongs to parent
  ownership and is parked without requirement to complete it; previously delivered trace occurrence and
  worker close integrity repairs are retained. All operational holds, old worktrees, OWN runtime, stash
  `81f7e5653435d0054ea622356db06aa5c8c0b50f`, parked P1 roots, paused predecessors, and cancelled
  writers remain untouched. The local-validation/no-Actions policy remains strictly in force.

The bounded adaptation now uses the existing CLI with a single synthetic candidate and scale, genuine
Backup API/DLA export, independent frozen file and 41-table expectations, and source-denied reconstruction.
Parent-focused acceptance passed 127 tests across seven suites before composition onto current
`c7d7430b90ec0f0f81d98d92c38fccc09bee851a`; the fifteen non-index owned files were preserved byte-for-byte.
The composed candidate then passed **210 tests across ten focused/binding suites**, with all fifteen
complete tuples and thirty-two reviewed file hashes independently verified. Exactly five care digests
and two reviewed static hashes changed for the explained executable closure; ten non-care tuples,
thirty other static hashes, selection flags and v6 authentication pins remain unchanged.

Independent re-review approves **generated-fixture qualification only**. The parent-declared native B
suite passed **15/15** without skips. One frozen Restic/scale-128 CLI proof independently reconstructed
C1, C2, original-ID C1 after C2, and idle: four native readbacks, each comparing all 41 typed tables
and exact expected file content, with authority, notes, profiles and raw-media sources inaccessible.
Idle durable payload remained unchanged while export metadata changes were disclosed. This is not
a performance, hardware or complete production recovery qualification.

The proof is bound to source digest
`75ed6e8cf7f43868b31668cb889dc794a222be238366aa195e4e649bee993ca8` (778 bounded files), on the
composed base above. Public receipt SHA-256 is
`79e620a000a35e2ba6f4344f47b84bfab6b9bc5d47c8e1bea4f8c52e4fab9722`; private completion SHA-256 is
`0e81b3491ea1cde6eaea9981d1eb81dd2f09594bd7ab6eaaca02221c7a1b2708`.
The native candidate tree was `9dddcee8ae458708c9b74faf85deee80208d80b8`; subsequent documentation-only
evidence updates require their own exact integrated candidate gate. Actual final gate/tree, delivery
and any merged identities belong in retained acceptance evidence only after they exist, not predicted
here. The exact local39/all3visuals acceptance remains mandatory, with no Actions prerequisite or claim.

The first exact integrated attempt failed five assertions in the executable-closure suite because its
independently frozen suffix fixture still described the pre-B dependency list. That run remains failed;
no visual-stage success or coverage acceptance is inferred from it. The fixture was updated only for
the fifteen reviewed dependency additions, with all pre-suffix prefixes, category hashes and assertions
preserved. Parent-focused closure/binding acceptance then passed **102 tests across four suites**.
Runtime source bytes remained identical to the native proof; this test-fixture/evidence update requires
fresh exact integrated acceptance rather than reuse of the failed run.

Broader Foundation/Integrated Proof remains paused; fixture coordination and sampled logical metrics
do not establish a production writer barrier, full-workflow resource costs, target-device performance,
archive-format adoption or C03 readiness.

## Bounded worker lifecycle-cost ledger authorization and in-progress execution (2026-10-16)

**Owner pause:** After the initial implementation and independent review, the Owner selected
"Pause and reassess" to reconsider backup/recovery complexity and off-the-shelf alternatives.
The nine focused suites passed 116 tests before review corrections; the current partial correction
is not accepted. Review found incomplete-ledger byte leakage, insufficient public allowlisting and
invented unavailable metrics. Partial tracked edits and an untracked projection helper are retained;
no controlled comparison, full release gate, commit, PR, merge or deployment occurred.
Separately authorized stock toolset preparation was stopped on the pause: the retired generation
is retained, the replacement is incomplete and its lock is preserved, with no readiness claim.
Only bounded read-only simplification planning may continue; implementation and qualification need
renewed Owner authorization. All prior operational and cleanup holds remain unchanged.

The Owner authorized implementation, focused testing, independent review, and normal Git delivery
for the bounded `BW-C20:F` deferred worker lifecycle-cost ledger under plan
`1792139043384-bw-c20f-deferred-worker-lifecycle-cost-ledger.md`. Prior PR #946 completed per project
note `ee029686-b59e-4d05-a178-3e25a26f0f7c` on `master` at actual merge commit
`b4d5a9e340b6d0e2bf3faae0497b75fc93e6d7ca`, with prior plan `bc856364-bd3b-4b5a-bdf5-8b0e3f80ecd3`
closed 4/4; historical receipts retain their original source, byte, and scope identities and cannot
qualify this new ledger. No production deployment, schema migration, C03 readiness, or operational
activation is authorized.

- **Bounded Scope & Status:** Before the Owner pause, execution was active strictly within the bounded
  worker lifecycle-cost ledger scope. Broad Foundation and Integrated Proof (F/I) remains paused and held. No 21st
  workpackage, adapter version (no v12), fourth harness, generic framework, or new package command is
  introduced; authoring is partitioned between parent integration, fix-1 runtime tools/tests, and
  documentation writer.
- **Read-Only Baseline & Toolset Resolver Diagnosis:** Baseline verification passed all 83
  tests across the three binding suites (`pilot-writer-dispositions`,
  `keeper-source-bindings`, `pilot-allocation-inventory`) with `coverage=false` diagnostic only.
  However, the stock prepared toolset resolver currently fails with a manifest mismatch
  (`resolveGateToolset` error); parent and exp-1 are diagnosing this read-only without installing
  dependencies, modifying toolset configuration, or mutating manifests. No full gate (`npm run ci:all`)
  or controlled run success has occurred yet.
- **Execution Invariants & Contract:** Controlled evaluation uses the existing component runner with
  intended 128 and 2048 paired cost workers, but control reconstruction exercises `scales[0]` (128 only,
  restoring 41 typed tables each and denying six source readbacks across both engines); reconstruction
  at 2048 is not promised or claimed. The ledger contract enforces `root = sum(disjoint phase occurrences) + unassigned`
  per available I/O role and other bytes; exact phase identity `(occurrenceIndex, phase)` is retained;
  fresh envelopes remain separate while reused process references resolve once. No subtraction-derived
  residual CPU, summed RSS, absent-as-zero representations, or forged authority are permitted. Public
  CLI projection is allowlisted, diagnostic profile remains reported, and `wholeWorkflow: INCOMPLETE`
  is retained.
- **Delivery Boundary & Preserved Holds:** Tracked source freeze, one controlled run, and exact local
  release acceptance remain pending. The local-validation/no-Actions policy remains strictly in force
  (no GitHub Actions prerequisite or hosted CI claim). All operational holds, old worktrees, OWN
  runtime, stash `81f7e5653435d0054ea622356db06aa5c8c0b50f`, parked P1 roots, paused predecessors,
  and cancelled writers remain preserved and untouched.

## Foundation integrity repair qualification and delivery boundary (2026-10-15)

The narrowed trace/worker-completion repair is qualified on candidate source based on
`875d8490c6a31d9875b31d3873f2d3057d635e83`. The approved source/test tree before this documentation
update is `cd48a7f3c253ca2e74b1dbb207fe029f92504b43`; the final release receipt identifies the complete
documentation-inclusive candidate. Actual commit, PR, merge and release-run identities are recorded
in the milestone PR and retained delivery evidence only after they exist, not predicted here.

- Independent provisioned-snapshot acceptance passed **114/114 across nine suites**, with zero failures,
  skips or todos. The original dependency-less diagnostic failure remains a failed diagnostic, not a
  runtime regression or retroactive pass. Size, architecture, complexity, documentation, rename and
  project-index checks passed; normal npm dead-code validation found zero findings and zero baseline
  entries, and changed-source ESLint passed. A direct diagnostic invocation that could not resolve
  the Knip executable remains separately retained rather than being relabelled as a static pass.
- Source review initially required changes for silently dropped malformed phase declarations and
  swallowed database-close failures. The parent reproduced both; corrected tests exercise genuine
  bare/coupled database handles and effect ordering. Five additional falsey thrown-close cases failed
  before the final correction and pass afterward. The targeted source recheck approves the narrowed
  delta, not release execution or full Foundation acceptance.
- The real, source-bound existing component CLI passed at **scale 128 in 82.153 seconds**, with two
  fresh/reused controlled cost cells and eight actual worker outputs. Every worker records exactly one
  final close phase and successful database closure before output. Both engines independently read
  C1, C2 and original-ID C1-after-C2: six denied-source readbacks, each matching 41 included tables.
  Raw comparison SHA-256 is `1b621a021eb18df5fee6cba5bb789580a2ced16dbeaf30987d845b8aa92b8a35`;
  cost receipt SHA-256 is `c199cecabc8038bed2f1292882e18156a168354376160a4a415a40d6409fe120`.

### Release integration source-binding refresh

The first canonical release attempt failed ten cases in two source-disposition suites; 31 of the
32 recorded commands passed, with no visual stage executed. The repaired trace source legitimately
changed five care-contract digests. Exactly those five expected digest literals were refreshed:
all 32 reviewed source/test hashes still match, ten non-care tuples are unchanged, and all 15
selection shapes remain closed. No audit rule, test assertion, capability or golden fixture changed.
Independent acceptance then passed **174/174 across eight binding/affected suites**, without failures,
skips or todos. The earlier 114-test and CLI receipts retain their original source identities;
renewed compatibility and final release receipts identify the amended candidate. The failed run is
checksum-retained and is not relabelled as release acceptance or a waiver.

### Owner-approved test-fixture-only release correction

The amended C20 comparison passed again in 141.553 seconds, preserving eight closed workers,
two controlled cost cells and six real 41-table readbacks. A subsequent canonical release attempt
fixed every disposition failure but exceeded the unchanged 5,000 ms deadline in one unrelated
Evergreen authority-snapshot test. Three unchanged standalone repetitions passed in 4.051 seconds,
timed out at 6.502 seconds, and passed in 4.163 seconds; neither failure is waived.

Generated-fixture phase comparisons isolated avoidable schema-creation work: unbatched DDL took
2.8–3.1 seconds versus 55–78 ms in a transaction, with matching V8 schema definitions and empty
table contents. The real snapshot took 114–153 ms in those diagnostic samples. These observations
are not a latency guarantee or a substitute for release validation.

The Owner explicitly approved replacing only the generated fixture's schema-creation expression
in `tests/evergreen-populated-install-preflight.test.js` with a transaction. Production schema,
migration, backup, fsync, every assertion and the 5,000 ms deadline remain unchanged. Repeated
whole-file acceptance and the exact final local gate must establish the final candidate; their
actual identities are retained in the milestone PR. No broader Evergreen or operational scope follows.

### Current-base composition before final acceptance

Latest-base validation detected the already-merged Keeper Reports delivery at
`6117424aa504df3efce349d4fe6a3d3fbbb246bf`. The parent checksum-preserved all nine owned WIP files
and index/patch state before fast-forwarding and reapplying that work; the recoverable owned backup
remains retained. The seven non-overlapping algorithm, test, fixture and contract/tracker files were
preserved byte-exact during composition.

The composed metadata retains the upstream v6 authentication digests and collector handling of
non-required deleted observer files. Exactly five care-digest values and the five corresponding
Keeper canary baseline literals were refreshed for the combined source, without changing canary
assertions, audit rules, option selections or the 32 reviewed source/test hashes. Independent
current-base acceptance passed **104/104 across five integration suites**, with zero failures,
skips or todos; all 15 complete digest tuples match. The generated project index preserves both
the Blue Whale milestone and Keeper's verified delivery state.

Earlier native and release-attempt evidence retains its evaluated source identities. Fresh composed-
candidate fixture, native and exact local release receipts must establish final acceptance; current
source, merge and retained-evidence identities belong in the milestone PR after actual verification.

Broader lifecycle-ledger reporting remains deferred; whole-workflow accounting is still incomplete,
native admission stays blocked and `fullPointAdmission` remains false. The parent continues the
authorized exact local release gate, normal Git delivery, actual merged-SHA checks and qualified
cleanup. Broader F then remains paused; no further adapter, F/I completion, C03 readiness, production
operation, engine/format adoption, deployment or unknown-consumer cleanup authority follows.
The existing local-sufficiency/no-Actions direction remains in force.

## Foundation trace and worker-completion integrity repair (2026-10-15)

After reflection, the Owner requested the next bounded milestone, then explicitly selected the
integrity-only scope for execution: reject duplicate or malformed trace occurrences and prevent
successful worker output before fixture close succeeds. Broader lifecycle-ledger reporting is
deferred. This continuation uses one integration owner with direct specialists, not another milestone
orchestrator, adapter version, research harness or workpackage.

At source `875d8490c6a31d9875b31d3873f2d3057d635e83`, the parent reproduced two complete marker pairs
reusing one expected occurrence key incorrectly reporting `COMPLETE` and combining 7-byte and
11-byte reads. Worker source inspection separately found output publication preceding fixture close;
new failure regressions and exact-candidate verification remain required. An initial focused diagnostic
passed 39 cases but failed one sanitized-child dependency-resolution case in the dependency-less
checkout; that failed diagnostic is not accepted as a runtime regression or a passing baseline.

Acceptance requires focused positive/negative tests in a correctly provisioned isolated snapshot,
one source-bound controlled CLI compatibility run, changed-risk review, exact local release acceptance,
and normal delivery with actual merged-SHA evidence. Historical qualification receipts remain unchanged.
No whole-workflow accounting, full F/I, C03 readiness, engine/format adoption, production operation,
deployment, or unknown-consumer cleanup authority follows. The existing local-validation/no-Actions
direction remains binding; no billing resolution is required for this milestone.

## BW-v11 signed weight-preference replacement delivery and dual-engine process proof (2026-10-15)

### BW-v11 technical milestone ledger and process proof (2026-10-15)

Bounded tools-only milestone **`BW-v11`** (*Signed Native Weight-Unit Preference Replacement Witness & Dual-Engine Verification*) establishes cryptographic witness evidence and offline dual-engine verification for native weight-unit preference replacement in Option B's existing third qualification harness. It implements the contract specified in [BW-C20 weight preference adapter](../features/blue-whale-bw-c20-weight-preference-adapter.md). Technical delivery ledger:

- **Milestone & Scope:** `BW-v11` under Option B Foundation phase (existing third qualification harness). Default-off `careEnabled: true` + `weightPreferenceEnabled: true`; contract 11, allocation schema v3, cohorts `observation_append`, `profile_put`, `profile_delete`, `care_append`, `care_weight_unit_preference_replace`, and workflows `weight_record`, `weight_unit_preference`. All other flags (`lengthEnabled`, `lengthPreferenceEnabled`, `continuityEnabled`, `careContinuityEnabled`, `birthEnabled`, `reservedPublication`, `recoveryEnabled`, `authOutboxEnabled`) absent or false. Next bounded F obligation is NOT a new workpackage.
- **Delivery Status & Identities:** Bounded candidate tools-only qualification verified and independent native proof approved; delivery closeout remains pending under the programme parent. Actual source commit, merge commit, PR number, release gate run UUID, and delivery archive manifest hash will be recorded in the milestone PR and retained immutable receipts when verified upon actual acceptance, not predicted in this commit. Nonmutating remote observation confirmed `origin/master` point-in-time HEAD at `ab377aac0113027bf81729bc785445aa8dc597d5` (not perpetual sync).
- **Owner Native Verification (Freeze v3):** Unfiltered 3-suite execution passed all 150/150 tests across `weight-preference-process` (59), `length-preference-process` (27), and `care-continuity-process` (64) with 0 failures, 0 skips, and 0 todos in 1103.108s on freeze v3 (SHA-256 `0155e0295b6f9c0373d032263d33ff0f0e3f9c49e8ab4210a9f03011dd9c7363`). Empirical packet SHA-256 `8504082c77932ff69be7c740bf0f4bb7eed68e51d1593a0f2cbe90eb852594c8` contains 338 verified source entries.
- **Freeze v4 & Parent Independent Verification:** Freeze v4 (SHA-256 `46691b3810fb55330e0ebd69a23f244bb6a72fa98a151ed89c757ed9558cd802`) differs from freeze v3 only in a static import-inventory test helper for dead-code gate compliance, with zero native implementation change. The programme parent independently executed freeze v4: PASS 3/150, zero failed, skipped, or todo in 1104.955s wall (packet SHA-256 `5c3c91714b35da23e0fd1f234bcce7b60407fc816271d1ba87f08fe436a575e8`, log SHA-256 `61a8e55214bde2025cfce4c04e3757a16416464701760c0241acdd5517b1e374`). That proof constitutes v4 evidence; the candidate test-registration and documentation delta is separately qualified by milestone-owned focused stock, binding, and documentation checks without implying fresh whole-native proof, while the parent's current candidate final native verification, full release gate, PR publication, merge, and evidence retention remain pending.
- **Empirical Evidence Matrix:** Complete empirical packet verifies 24 immediate crash 42 rows with host-observed identities, close codes, and identical before/after durable tree comparisons across repeated cold retries; 22 companion pending throw rows (220 total probes across 2 full cycles of 5 named consumers: writer, sealed read, bound bridge, cold bootstrap, handoff) with exact `PENDING_UNCERTAIN_APPEND` codes and identical durable trees; 3 distinct host-observed PID/boot/start tuples with exit 0, close 0, and verified `ESRCH` death before extraction; idle uncommitted C3 with setter calls 0 and current C2 unchanged (`committedC3: false`); 6 real Bubblewrap readbacks across Restic 0.19.1 and Borg 1.4.5 (C1, C2, C1_after_C2), restoring 41 included tables each and preserving original C1 native IDs; 137 denied paths positively existing; exact replay setter delta 0 with identical full-state hashes; new-ID same-unit setter delta 1 with version advance; pre-key negative reads 0, engine gates 0, and output directory absent.
- **Stock-Mode Registration Delta:** Only 2 genuine engine-dependent weight process tests use exact registration condition `declaredEngineDir === undefined ? test.skip : test`. The remaining 57 process cases execute without engine opt-in, recording a partial collector packet (not native proof). Any declared empty, fake, missing, noncanonical, or mismatched engine directory remains active and fails (no skip, return-as-success, or simulation). Required collector enforcement is unchanged. Valid opt-in retains all 150 selected cases; zero skipped, failed, or todo cases remain mandatory for final integrated native acceptance. This registration delta preserves the genuine case bodies; subsequent shared-source release repairs are recorded separately and require source-bound acceptance.
- **First Release Gate and Bounded Repair:** The first canonical attempt on tree `c6860d52ccf336fe27a0651bc8b6f54e0cd01ccf` failed before visual execution: an undefined recovery parser flag affected legacy cases, a manual forged-protocol fixture omitted its rejecting ticket validator, the test observer depended on dirty source state, and the two new historical links required exact rename-inventory maintenance. The repair uses the existing validated constructor-private flag, preserves observation/profile recovery and weight-intent refusal, binds finite observer inputs even in clean/staged checkouts, and records the exact URL count without changing rename classification. Owner-focused acceptance passed 116 primary and 165 binding/affected cases, with no failures, skips or todos. Gate3 final recheck 3/3 approved the bounded repair on source freeze `d9d5602dc95255d4bd0c6e36368df16e9ea194260fdb7694d0e2bc3a7e9f220a`; earlier native proofs do not qualify these changed bytes. Fresh parent native/release acceptance and actual delivery identities belong in the milestone PR and retained receipts. No positive preference recovery, adoption, re-enrollment or operational authority is added.
- **Settled Contract on Targets:** Native weight target API exists in `lib/services/resident-weights.js:98–124` (`target()`); signed target admission is unqualified. Existing targets and unrelated native-permitted fields are preserved semantically through JSON parse/spread/validate update. Historical full preference versions and measurement/history JSONL lines remain byte-exact. Preference setting changes selected resident unit metadata only, and never converts, recomputes, or rewrites measurement or history records.
- **Atomic Spine & Private Raw Evidence:** One private shared family and atomic spine, genuine FIFO serializer, issued tickets, pending-first blocker, exact source pair, SQL idle checks before reservation, and actual baseline owner pin govern all writers. Private raw descriptor observation under current genuine signed-bound read admission in `oracle.js` and `pilot-control-oracle.js` verifies pre-filter descriptor buffers, enforcing strict device, inode, and size identity checks on the v11 branch; completed C1 raw evidence remains portable after ticket expiry, whereas delayed post-expiry materialization is refused. No public registration authority or arbitrary path rereads exist.
- **Independent Reviews:** Gate 3 Oracle attempt 1 requested changes, attempt 2 approved technical source and proof artifacts without running engines (`APPROVE`). Independent security review requested changes, recheck approved bounded source fix (`APPROVE_SOURCE`). Supplemental structure scan cleared actual extractions and verified absence of CommonJS cycles (`CLEAR`). Neither review constitutes a canonical release receipt. Scoped tools ESLint (74 tools files) and Knip (0 findings / 0 baseline entries) were diagnostic only; tests are ESLint-ignored; canonical 39-command CI, blocking visuals, and normal hooks remain owed by the parent. No care migration or operational authority is conferred.
- **Code-Binding Compatibility Notice:** Suffix binding re-pins care contract digests; historical authorities enrolled from earlier bytes fail closed and refuse. No qualified or authorized manual or automatic migration, re-enrollment, adoption, or repair procedure is implied. Code binding remains strictly distinct from capability admission.
- **Operational Holds & Mandatory Roadmap Pause:** All operational holds remain strictly in effect: Option B 20 workpackages and existing third qualification harness remain unchanged. No authority for production adoption, archive activation, live database migration, deployment, Slice I integrated proof, C03 historical recovery, login, promotion, positive uncertainty recovery, or reserved birth media is conferred. Roadmap status is paused: no further F implementation occurs without Owner reflection, while the programme parent finishes authorized v11 delivery closeout.

## Closed F-G01 source-disposition audit delivery record (PR #941, 2026-10-14)

Following verified delivery of corrective #939, bounded milestone `BW-C20:F` lane **`F-G01`** (*Bounded Non-Authority Source-Disposition Audit*) was completed, independently verified, and merged in [PR #941](https://github.com/mv2sa/terrarium-tracker/pull/941). Actual closed delivery ledger:

- **Source Commit:** `2744fc8ee9cce5ab75128ef10650722896631db5`
- **Merge Commit:** `ab377aac0113027bf81729bc785445aa8dc597d5`
- **Accepted Tree:** `ac708b31b34586c0421fdab71c39a147d23226ae`
- **Comparison Base:** `ad82abc6ef09cb565034bebcee1e7a29ef12ef5c` (composed comparison base incorporating Reports delivery receipt #940; `d51541525ffacb99e16b13dbe84ae42ea1b38dac` is audited source basis)
- **Delivery Archive Manifest:** Retained predecessor 91-file archive manifest SHA-256 `b870e7a04f71d8457472b857781323570d2002139b135d3ef257dc37636508b3` (retained predecessor evidence; no new archive verification claimed; do not associate with #939 corrective-retention pointer).
- **Validation:** Previous 100/100 focused checks passed across the 4 disposition suites; exact 39-command local release gate (including all 3 visual stages) and actual merged 100 checks historical only.
- **Hosted CI Status:** [Hosted CI run 38640320405](https://github.com/mv2sa/terrarium-tracker/actions/runs/38640320405) failed across all 4 jobs with 0 steps executed due to an upstream billing / spending limit annotation (external block, NOT a pass or waiver).
- **Historical Evidence Continuity:** The existing initiation section below is retained verbatim as historical record. No authority for production adoption, archive activation, live database migration, deployment, Slice I integrated proof, C03 historical recovery, login, promotion, positive uncertainty recovery, or reserved birth media was conferred; all operational holds remained in force.

## Corrective PR #939 delivery and F-G01 source-disposition continuation (2026-10-14)

### Corrective PR #939 closed delivery record (2026-10-14)

The bounded corrective increment following PR #935 was completed, independently verified, and merged in
[PR #939](https://github.com/mv2sa/terrarium-tracker/pull/939). Actual corrective delivery ledger:

- **Source Commit:** `f0a289159fa61ae247947c3570618586fe513428`
- **Merge Commit:** `d51541525ffacb99e16b13dbe84ae42ea1b38dac`
- **Accepted Tree:** `fc8f5e2cc3a08861425579c392b999f3e9bb6f16`
- **Comparison Base:** `f3121502` (incorporating Reports diligence #938, preserved)
- **Local Release Gate Run:** `e4cdc94c-74e1-4fdc-9f01-a19a27d9592e` (exact 39/39 commands including all 3 blocking visual stages passed)
- **Native & Process Proof:** Unfiltered native execution passed 91/91 across two suites with zero skips under parent control; actual merged-source verification passed all 202/202 focused tests across 11 suites with zero skipped, failed, or todo cases.
- **Review Progression:** Correctness review attempts 1 and 2 requested changes on parent-reproduced
  counterexamples; final attempt 3 approved candidate freeze
  `f0b8a577523e7fc3cd7a40ec2f648d4bf17556a93d1e52a8b9a2f280a1b44c41`.
  Security review approved the production tools delta, which remained unchanged throughout the
  test/helper takeovers. The earlier requested changes are not approvals; the later F-G01 architecture
  advice is separate from corrective #939 review.
- **Delivery Artifacts & Cleanup:** Normal local hooks and pre-push validation passed; feature branches were deleted only after verifying ancestry in `origin/master`. Delivery archive manifest comprises 94 files, 53,860,890 bytes with SHA-256 `5b44c9d17689c6ba87b205ce50782d79165725dec31c48d411ab3dc5bee93acb` (delivery archive manifest record, NOT an operational seal).
- **Worktree Re-use & Cleanup Holds:** The existing external P3 worktree is explicitly reused for subsequent continuation rather than claiming consumer-free worktree deletion; the primary repository clone (not live application) sits clean at `master` at the merge commit (`d51541525ffacb99e16b13dbe84ae42ea1b38dac`). Retained P1 tool-consumer cleanup holds remain in force.
- **Hosted CI Status:** [Hosted CI run 38611903635](https://github.com/mv2sa/terrarium-tracker/actions/runs/38611903635) completed with FAILURE across all 4 jobs with 0 steps executed due to an upstream billing / spending limit annotation. No pass, waiver, financial, or workflow modification occurred; this remains an external block separate from tools-only source-disposition continuation.

### F-G01 bounded source-disposition audit initiation (2026-10-14)

Following verified delivery of corrective #939, the programme continues already-approved milestone `BW-C20:F` under
advisory nomenclature **`F-G01`** (*Bounded Non-Authority Source-Disposition Audit*).

- **Advisory Nomenclature:** `F-G01` is an internal advisory lane designation within the approved `BW-C20:F` foundation
  scope under Option B's existing third harness. It is **NOT** a new 21st workpackage, separate project, or new capability issuer.
- **Bounded Implementation:** Authoring is partitioned between two independent lanes: a tools/test writer owning
  the new static audit implementation (`pilot-writer-dispositions.js` and `pilot-writer-dispositions.test.js`), and a documentation
  writer owning writer coverage contracts and tracker reconciliation.
- **Audit Objective:** Computes finite, falsifiable source-grounded dispositions across the 21 reviewed N/R writer classes
  in `docs/features/blue-whale-bw-c20-writer-coverage.md` using AST structural origin proofs rather than runtime execution.
- **Implementation Review:** Initial 81/81 green focused checks did not establish acceptance; general and safety
  reviews requested changes. The delegated repair's 78/78 result still left repeated claim and source-pin defects.
  Parent in-memory counterexamples established those gaps, then the parent completed the bounded three-file
  tool/test repair with a private frozen metadata helper. General and security recheck 2/3 approve that
  scope, and parent acceptance passes 100/100 across the exact four focused suites with zero skips,
  failures or todos. Scoped lint, size, architecture, complexity, dead-code and documentation gates pass.
  The integrated release gate and publication remain pending; no native execution or full-F completion
  follows from a static-source audit or its referenced historical cases.
- **Composed Comparison Base:** Reports delivery receipt #940 was composed at `ad82abc6` before the
  release gate. The three audited code/test hashes, every referenced native source/test pin, and all
  six toolset manifest inputs remain unchanged from the approved `d5154152` source basis. The shared
  index was regenerated from both canonical trackers without rewriting Reports delivery evidence.
- **Operational Holds Retained:** No authority for production adoption, archive activation, live database migration,
  deployment, Slice I integrated proof, C03 historical recovery, login, promotion, general positive recovery, or reserved
  birth media is conferred. All operational holds remain strictly in effect.

## Corrective legacy compatibility and import-proof qualification (2026-10-14)

### Corrective scope and diligence reconciliation (2026-10-14)

Following the delivery of PR #935 (merge `0ec216d2`), the corrective branch composed base `356312f3`,
preserving Reports #936/#937. Parent and child diligence
(including fresh independent Claude Opus 5.5 audits and merged-SHA verification) discovered two material
defects:

1. Legacy compatibility regression: unbound v7, v8, and v9 cohorts executing care-enabled observation,
   profile put, or profile delete were refused with `COHORT_NOT_BOUND` instead of being permitted before
   enrollment.
2. Weak import-proof negative discrimination: the standalone import guard accepted a forged request
   selector (`request.careContinuityEnabled === true`), and condition negative tests on `dummy.js` passed
   solely due to unpinned-graph mismatch rather than origin or call-site proof.
Prior closeout scope, seal, and local configuration errors were also identified; the Owner explicitly
authorized bounded corrective work and ratified `KEEP CLONE NOREPLY`, with no global or host configuration
written.

Historical PR #935 native 91/91 evidence, the earlier 39-command local release gate, and prior rejects are
preserved unchanged as dated evidence for their respective source baselines, not current source proof.
The corrective source actual scope (`correctiveSourceActualScope`) comprises seven paths across tools and tests:

- `tools/blue-whale/bw-c20-durable-admission/pilot-care-operation-ids.js`
- `tools/blue-whale/bw-c20-durable-admission/pilot-component-authority.js`
- `tests/helpers/bw-c20-pilot-import-inventory.js`
- `tests/helpers/bw-c20-pilot-import-call-sites.js`
- `tests/blue-whale-bw-c20-pilot-allocation-inventory.test.js`
- `tests/blue-whale-bw-c20-pilot-care-unbound-writers.test.js`
- `tests/blue-whale-bw-c20-pilot-import-proof.test.js`

Initial corrective passes (175/175 and 187/187 green) did not constitute review closure. Security review
approved the frozen production tools delta; correctness review attempts 1 and 2 requested changes when
parent-reproduced graph-valid counterexamples were admitted (forged if-guard, nested shadow origin, removed
getter guard, unconditional seam gateway, and forged worker argument). The programme parent directly took
over the three test helper and test proof paths, establishing strict semantic guard-to-classifier matching
(`semanticAst(E') === semanticAst(E)`), lexical block-scope declaration resolution, mutable parameter checks,
and exact AST caller scanning. Final correctness recheck 3/3 approved the candidate freeze
(SHA `f0b8a577523e7fc3cd7a40ec2f648d4bf17556a93d1e52a8b9a2f280a1b44c41`), passing all 202/202 focused tests
across 11 suites with zero skipped, failed, or todo cases.

The fresh source-rebinding record (`.local-ci-tmp/bw-corrective-parent-source-rebinding-20261014.json`)
confirms versions 7–10 current digests accept and prior codeBinding rejects. Fresh unfiltered engine/process
proof under parent control (`BW_C20_TEST_ENGINE_DIR="$QUALIFIED_ENGINE_DIR"`) passes 91/91 across the
care-continuity (64) and length-preference (27) suites, with zero skips, failures or todos. All seven
reviewed source/test hashes match before and after execution. The result and receipt are retained as
`.local-ci-tmp/bw-corrective-parent-native-unskipped[-receipt]-20261014.json`.
The current delivery train owes the exact composed-candidate 39-command local release gate under umask
022 and `$APPROVED_DISK_TMPDIR`, one corrective PR, immediate linking, merge, merged-source verification, and safe
cleanup.

Before the release gate, the candidate also composed Reports diligence #938 at `f3121502` by
fast-forwarding the base and regenerating the shared project index from both canonical trackers.
All seven reviewed Blue Whale source/test hashes and the six toolset manifest inputs are unchanged;
Keeper AI metadata is preserved. The pending full gate must bind this latest comparison base, not
reuse acceptance for `356312f3`.

Following verified merge of this corrective increment, the programme will resume already-approved milestone
`BW-C20:F` lane F-G01 (bounded N/R source-disposition evidence in the existing third harness) according to canonical
continuation. No authority for image, media, native-positive recovery, login, birth, reserved-point, or production
operations is conferred; all operational holds remain in force.

## Latest v9 delivery and v10 core checkpoint (2026-10-13)

### I2 existing-worker preparation — parent decision required

The programme parent has since resolved the four decisions below within existing tools-only
authority. I2 implementation uses exact joint-lock oracle admission, v10-only executed-helper
pinning, mandatory participant PID death before final extraction/comparison, and read-only native
lock/tombstone preflight before publisher ownership effects. No Owner hold was lifted.

The initial parent-independent default acceptance passed 83 cases with two archive-positive skips.
All three initial I2 reviews requested a consolidated correction for the offline binding/proof/
denial/participant checks, oracle version gating, native phase facts and terminal cleanup, plus
private Borg key capture and legacy digest-cost behavior. The corrected default matrix independently
passes 88 cases across two process suites with two explicit engine-positive skips in 518.463 seconds;
no engine, simulation or isolation fallback ran. Affected CORE/legacy acceptance passes 152/152,
no skips, in 65.48 seconds. All actual tools
pass scoped lint and global architecture/complexity/dead-code checks in the qualified OWN runtime;
initial environment-resolution failures remain retained, not relabelled as passes. The exact OWN
temporary dependency link was removed after checks. Source/test limits and whitespace pass.
Independent I2 material architecture/security/general rechecks are next, and parent-owned long
unskipped two-suite native proof and final integrated39 remain owed. The earlier preparation and
decision escalation are retained below as dated evidence, not current blockers or qualification.

Architecture recheck two confirms the structural corrections but rejects an archive-positive
test converting invalid tooling into success. The isolated test correction now fails every
declared empty/missing engine directory instead of returning a negative assertion as a positive
pass; separate invalid-opt-in negatives remain. Selected empty/missing declarations were each
observed to fail without running engines. The default receipt remains explicitly engine-absent;
no executed native archive proof or I2 review approval is inferred from it.

General recheck two confirms the prior batch but finds baseline-lock refusal accidentally widened
by legacy installation filtering. The isolated correction restores the original exact baseline
error; a real filesystem capture test preserves owner bytes/inodes without effects, while the
legacy installation case remains supported. A stale expected-false assertion and a missing test
snapshot helper were corrected against the existing snapshot utility; failed logs remain failed.
The reusable writer transport rejected the resumption before sending a prompt or creating a
worker. No duplicate was launched; the child handled this small deterministic guard/regression
locally using the available file tools, not a replacement multi-file implementation lane.
Final independent default acceptance passes 89 cases with two archive-positive skips in 626.361
seconds, and affected CORE9 passes 152/152, no skips, in 112.508 seconds. Final independent
architecture recheck three, security recheck three and general recheck three all approve the
same 45-artifact freeze with zero remaining material blockers. No runtime deadline, quality gate
or production hold was weakened.

### V10 integration-finding repair and final-source native proof (2026-10-14)

The first integrated gate exposed an unpinned legacy import. The initial repair's parent-focused
run passed 17 cases and failed one because its test fixture mistakenly expected
`.payload` on an opaque enrollment capability. Independent oracle review `ses_eca277bd7ffe69xpmWxWGIG4yf`
(attempt 1/3 REQUEST_CHANGES) identified six must-fix integration findings across lexical version-blind
scanning, unpinned callee calls in legacy constructors, generic ticket forwarding, and missing isolated
v9 tripwire execution. A consolidated correction addressed several items; recheck 2/3 requested
four further corrections. The programme parent then took over the normalizer call, checker,
asynchronous isolated journey and evidence wording; constructor-owned ticket forwarding was already closed.

Independent oracle recheck 3/3 APPROVED the final 47-source freeze (`c9fe7e57...b1782f` / base `ffef585d`):
finite AST graph checking with actual origins, true `jest.isolateModulesAsync` with demonstrated fail-on-load
tripwires on all v10 care-continuity modules, exact replay and NOOP snapshots, cold bound-read admission,
and the relocated pure pending-normalizer in `pilot-care-worker.js`. The scope comprises 11 repair paths
and 4 parent-owned deltas across the 47-file freeze; `tests/helpers/bw-c20-pilot-import-inventory.js` is an
ordinary test helper, not a new harness, package, or capability issuer.

The programme parent independently executed the fresh unfiltered native LONG2 command on the final reviewed
47-file source with pinned Restic 0.19.1, Borg 1.4.5 and bubblewrap (`BW_C20_TEST_ENGINE_DIR="$QUALIFIED_ENGINE_DIR"`):
both suites passed with all 91/91 tests (64 new process cases, 27 legacy preference process cases), zero
skipped, failed, or todo cases. Parent shell execution exited 0; immutable receipt recorded in
`.local-ci-tmp/bw-p3-ir-parent-native-final-unskipped-receipt-20261014.json` with companion Jest JSON and log.
All 47 artifact hashes matched before and after the run. All six native archive assertions (Restic and Borg
C1, C2, and original-ID C1-after-C2) passed against independent raw expectations with positively existing denied
live paths, real participant deaths, and P3 idle verification. This final-source native proof is distinct from
the earlier 45-source native run; both retain their explicit evidence limits.

The first full 39-command local gate run (`f4017910-4e40-4bbc-b01b-3b82dc7d6471`) failed under an outer umask of
077, which masked insecure-mode fixtures; it also exposed the genuine inventory defect. No successful
release receipt is claimed from that failed run. Under
standard 022, representative checks pass 79 cases across 4 suites plus 6 unchanged auth cases in separate focused
runs (earlier 84/85 failed runs are retained as failed evidence). Standalone diagnostic startup takes approximately
0.36 seconds in the bounded diagnostic, with no auth code or timeout waiver. Current delivery train still owes
the exact 39-command local release gate under umask 022, commit, PR publication, merge, merged-source verification,
and clean worktree cleanup. Actual release and merge evidence will travel in the linked milestone PR when the
parent opens it; no PR or full-gate pass is preclaimed. Native proof does not constitute whole Foundation,
integrated Slice I, C03 readiness, complete native-point admission, engine adoption, archive activation, or
deployment; all operational holds remain in force, and the parked P1 cleanup hold does not halt P3.

### I2 parent unskipped native proof accepted (2026-10-14)

The programme parent independently executed and accepted the unskipped two-suite native engine proof
on the unchanged 45-artifact candidate, using pinned Restic 0.19.1, Borg 1.4.5 and bubblewrap with
`BW_C20_TEST_ENGINE_DIR="$QUALIFIED_ENGINE_DIR"`. Both suites passed:
all 91/91 tests (64 new process cases, 27 existing preference process cases) with zero skipped, failed
or todo cases. Parent shell execution exited 0 with relative valid receipt refs. Verified receipts are
recorded in `.local-ci-tmp/bw-p3-i2-parent-native-unskipped-receipt-20261014.json`, companion Jest JSON
`.local-ci-tmp/bw-p3-i2-parent-native-unskipped-20261014.json`, and log `.local-ci-tmp/bw-p3-i2-parent-native-unskipped-20261014.log`.
All 45 artifact hashes matched before and after the run.

All six native archive assertions (Restic and Borg C1, C2, and original-ID C1-after-C2) executed and
passed against the independent raw expectations with live source, cache, and plaintext control paths
positively existing and denied. Native engine proof is bounded evidence within the existing third
harness; it does not constitute whole Foundation, integrated Slice I, C03 readiness, complete native-point
admission, engine adoption, archive activation, or deployment. The parent now owns independent CORE9
and static verification on the unchanged candidate, followed by the exact integrated 39-command local
release gate before publication. No commit, PR, or merge has occurred.

Parent-independent acceptance of the final I2 code also passes all nine affected CORE/legacy suites:
152/152 cases, no skips, in 144.695 seconds. Scoped source lint, architecture, complexity and
readability checks pass. The parent's initial dead-code invocation omitted the OWN `.bin` path;
the corrected invocation passes with zero findings and zero baseline entries, without a source
change or repeated regression run. All 42 reviewed code/test hashes remain unchanged. Final
documentation gates pass; the exact integrated release gate and publication remain owed.

The programme parent independently corroborates the frozen CORE candidate with 152/152 focused
cases, no skips, and unchanged final-manifest hashes. The existing-worker I2 continuation has
authored the exact worker opt-in/mode guard, P1 fixture forwarding and scalar process-identity
receipt, plus a generated process test for pre-effect rejection and one genuine signed C1 with
all named care/preference/unreserved-continuity families. This partial authoring is syntax-checked
only; no new process, engine, archive or full-release acceptance is claimed.

Source reconciliation finds two required paths outside that phase's worker write set: `oracle.js`
must narrowly admit only the genuinely held v10 installation lock under authenticated joint read
cadence; `pilot-component-authority-contract.js` must bind any new worker/fault helper in the
v10-only closure. Both changes await programme-parent scope confirmation, with no silent legacy
inventory expansion, new issuer or raw-oracle substitution. Comparison after participant handle
revocation versus after actual P2 process death, and publisher ownership effects in lock-only
pre-intent refusal, are also escalated for precise parent interpretation. Native abandoned locks
remain non-reclaimed; no positive recovery or production permission is requested.

All partial edits and prior frozen/failed evidence are preserved, and no I2 writer is active.
The child routes this decision through the programme parent, not a direct Owner prompt. The
accepted CORE evidence below retains its candidate scope; it is not relabelled as I2 qualification.

The programme owner verifies v9 delivery through PR #934, merge/source
`ffef585d765b980dad48b2ec08585c0ab2a9afde`. The exact latest-host 39-command local gate, including
all blocking visuals, and final-source native58 proof pass; merged-identical source verification
passes 41 cases. These are the parent's retained receipts, not new runs by the v10 core lane.
The earlier v9 checkpoint below remains dated evidence and is superseded only as current delivery
status. Failed, historical and old-base receipts retain their original dispositions.

Delivered remote heads were removed and the private 165-file delivery evidence archive was
independently verified by the programme owner. Retained delivery roots/toolsets remain parked:
unreadable OS-service process references prevent proving they are unused. No forced removal,
toolset move or cleanup bypass occurred. This partial cleanup hold does not block an independent,
officially prepared worktree-owned v10 runtime. No production deployment accompanied PR #934.

The separately approved tools-only coordination continuation now implements the explicit
default-off [care/unreserved-continuity v10 core](../features/blue-whale-bw-c20-care-continuity-adapter.md).
Existing weight/length native records and corrections, atomic length preference and genuine
unreserved continuity merge contribute to one signed component cut. Existing v1–v9 matrices and
definitions are not silently widened; auth, reserved/recovery, birth, registry/config/media and
production/library/schema/package/config scope stay excluded.

Before source changes, the new positive test reproduced the exact existing care/preference plus
continuity guard refusal. The initial candidate passed 124 focused cases. Architecture review
requested corrections for owning-family replay, cadence/callback borrowing, cold source-ahead
preflight and non-boolean tuple coercion; the bounded correction is implemented and awaits recheck.
Independent corrected core acceptance passes 127 cases across seven suites with no skipped cases,
including same-process cold C1/C2/idle. All actual changed/new tools
files pass scoped lint; global architecture/complexity and the <=800 readable-line contract pass.
Existing test lint exclusions are not represented as a test-lint pass. Independent frozen-source
architecture/security/general review remains pending; focused evidence does not qualify actual
all-process termination, source-denied dual-engine reconstruction, exact release or delivery.

The second architecture recheck closed replay and boolean coercion but found remaining public
active-ticket borrowing and legacy continuity entry points reaching v10 locks. A bounded correction
has been authored. It also changed two existing private ticket-plumbing files outside the frozen
core write set: `pilot-care-authority-preference-operations.js` and
`pilot-component-care-authority-entries.js`. The Owner authorized these two necessary paths after
inspection confirmed five private explicit-ticket forwarding substitutions; no additional feature
or production hold is lifted. The latest candidate independently passes 127 cases across the same
seven suites with no skips. Earlier runs retain their candidate bindings; final architecture and
independent security/general review remain pending, with all writers stopped.

Architecture recheck three approves the frozen coupled core under the declared trusted-constructor
and cooperative-tools model. Independent security review subsequently identified a legitimate
protected continuity NOOP retry rejected after cold reopening. The narrow lookup-order correction
restores the protected receipt path without admitting a source receipt alone. Parent-independent
acceptance of the latest source passes 152 cases across nine suites: the required core127 plus
25 affected legacy interruption/custody cases, with no skips. The earlier architecture result is
carried only for unchanged composition; security recheck and general review of this source/test
delta remain pending. No worker/archive/native-engine or full-release qualification follows.

Security recheck closes the protected NOOP finding. General review then finds public cohort
metadata exposing the FIFO serializer, including issuing callbacks. A bounded privacy correction
moves that reference to a constructor-private WeakMap and exports validation only. The existing
member-access helper is the necessary private ownership boundary; its care-journal read-and-clear
function is coherently colocated without duplicating its channel or exceeding the line contract.
This necessary ticket-plumbing path is included under the Owner's necessary-work allowance,
with no feature expansion or hold lifted. Actual v9/v10 metadata omit the serializer, and genuine
stale/foreign test tickets now come from constructor fault instrumentation, not the leaked API.
The latest independent nine-suite run passes the same core127 plus legacy25 with no skips in
64.829 seconds. Final general recheck two and security recheck three approve the same 31-artifact
freeze. All 26 actual tools pass scoped lint; global architecture, complexity, dead-code,
<=800 readable source/test lines, whitespace, project index/documentation and size gates pass.
The existing test-lint exclusion is not relabelled as a lint pass or a newly required gate.
Architecture closure remains scoped to the coupled pipeline before the explicitly reviewed
NOOP/privacy deltas; no false final-hash attribution or missing-review waiver follows.
All writers are stopped. Core focused acceptance is ready for programme-owner corroboration,
not publication, process/engine qualification, full F/I/native-point or C03 acceptance.

Non-blocking review follow-ups remain separate from this core acceptance: reciprocal live
continuity-pending mechanism assertions in the later fault harness, measured history-traversal
cost/index opportunities, unused optional private plumbing and narrower legacy helper pinning.
No literal constant-work claim, legacy inventory widening or new mandatory feature follows.

One core writer owns the coupled tools/test paths; the programme owner retains final composition,
long worker/native/engine proof, exact gate and publication. No new public PR, fourth harness,
twenty-first package or production permission follows. Full F/I/native-point and C03 readiness
remain unaccepted; C04/C17 ownership, raw-media dependencies and all operational holds remain.

## Current v9 delivery checkpoint (2026-10-13)

P1 is an internal delivery lane, not a twenty-first workpackage or completion of Foundation.
PR #932 is open at feature source
`ff4f2a3b0e70cc311e3e7d83ed7aa805e4c62d86`. The local composition is
`aad0e39d226493e82a020237285c2fc99695f268`, tree
`8c3a8c75daa7ea767889e030f6b84a7a512445a6`, incorporating master
`063515b80e0a3811b8444facb7e10c86115b451b`. This checkpoint's documentation changes produce a
new final candidate; neither the old feature receipt nor the clean starting tree qualifies it.

The retained historical full-gate run `2c9397dd-96e8-4fc2-8bcf-cef4527dd684` belongs to tree
`b95e75ad7032dd8b03aeda1239ed692dd1a29ae1` on base
`433b6fdde897e74032ed7416fe69960c9cf1ca93`. Actual receipt/summary reconciliation confirms all
39 unique blocking commands passed, including all three visuals; all 23 retained artifacts match
their recorded sizes and SHA-256 hashes. At the initial audit, the private receipt was byte-identical
to the archive; official toolset retirement subsequently invalidated that non-current receipt.
Independent read-only review found no required source correction. All owned tools source remains
byte-identical to the accepted feature commit after current-master composition. Of the 64-file
layering review manifest, 62 hashes still match; the two late lines restore the exact legacy seed
refusal text and remove an unused fixture export. Parent inspection reconciles that lower-risk
delta; it is not a claim that the original I1/I2 reviewers re-approved it. Their bounded approvals
carry forward with this explicit limit. Focused evidence and reviews are not an exact current receipt.

The historical 95/129 focused groups and full 58-case process proof predate the final layering
correction, and the process test version was not hashed at that run. They remain historical evidence,
not proof of all 58 cases on final source. Post-layering evidence is the separate 39-case focused
run and one declared archive-positive case (26 filtered), not a substitute for the full 58. The old
stock gate covers the ordinary corpus but skips opt-in native cases.

The programme parent independently closes the final-source native gap with the exact declared-engine
four-suite command: 58/58 cases across 4/4 suites in 649.859 seconds, with no skipped, todo or failed
cases. Its immutable log SHA-256 is
`de8358ee3dc23441a42e5e622e222d54b1ba33c6bbaf1e7981d9e60594e994f2`; the 365-file source
manifest SHA-256 is `04f91ff0bacb8ceab00e2ed8d98e0710b88854e762b33c190517d14c629332f2`.
All 365 source hashes remain unchanged after latest-master composition. That upstream delta changes
Jest collection exclusions, not dependency declarations or owned native source. Official local
re-preparation and readiness succeeded; full Node/dependency byte, mode and symlink inventories
show only the copied package metadata change and removal of two empty cache directories. Native
runtime bytes remain identical, so no duplicate native58 rerun is required for this composition.
Native58 evidence binds that reconciled source and execution context, not arbitrary replacement tools.
The failed first run remains failed evidence and must never be spliced into a passing receipt.

The programme resource owner has explicitly released exclusive P1 heavy validation after AE-01.
The required stock 39-command `npm run ci:all` gate with the approved private scratch parent remains
owed for the composed final candidate, after official worktree-local toolset readiness. Only the
documented preparation necessary for this candidate is authorized; no host/production provisioning
or environment/policy override follows. No GitHub Actions query, trigger or wait is authorized.
Normal local hooks are required; push and updated #932 publication await the parent's acceptance.
Merge, merged-source verification and safe cleanup belong to the programme integration owner,
and the delivery worktree remains retained. No gate pass or merge is predicted by this checkpoint.

The Owner now uses existing programme parent `ses_ecbf7a314ffefzgvT3EUFc9CLs` to continue
approved F; do not create the new Plan parent described in older historical handoffs or resume
stopped parent `ses_ed633df02ffeTLZaNv7gpX8IEe`. This continuation supersedes only that handoff
mechanism, not historical decisions or evidence. P1 does not implement remaining Foundation.
Option B, twenty workpackages and the existing third harness remain fixed. Production, library,
schema, package/config, adoption/activation, media and deployment holds remain; no engine selection
or positive uncertainty recovery, truncation or reseed is permitted. Live data, credentials,
protected artwork, the primary app checkout and dirty original care checkout remain excluded.

The dated execution briefs below are retained historical records, not current writer, receipt,
scope or session-launch authority.

## Current execution brief (2026-10-12)

The bounded tools-only v8 mixed weight/length increment is delivered in PR #924; exact final
39-command receipt and merged-tree/source evidence are recorded in the milestone ledger below.
Foundation is still incomplete. The approved clean prepared validation checkout is on the separate
length-preference branch; app/collaborator checkouts and the dirty original remain excluded.

V9 wire, operation-local atomic adapter, private cadence/allocation extraction and immutable
full-version history have bounded independent approvals. Parent focused evidence includes 267 wire,
135 adapter, 124 legacy-extraction, 96 inventory and 94 history/care cases; the subsequent test-only
portability change passes 54 history cases on unchanged approved store source. These are separate
bounded runs, not one release receipt or native/cold Foundation qualification.

The complete signed catalogue/resolver contract is frozen and source-correlated. One integration
writer now implements genuine native preference replacement, immutable signed successor custody,
uniform consumer admission and exact-current tools NOOP, inside the existing third harness. Exact
PREPARED bytes persist before first write; v9 filesystem preparation precedes SQL; actual historical
checkpoint readback is retained rather than confused with a later joint-family checkpoint.

Parent acceptance, architecture/general/integrity review, process/cold/dual-engine vertical evidence,
final integrated 39-command local release gate, immediately linked delivery, merged-source checks and
safe cleanup remain owed. Then continue remaining unblocked N/R witness/coordination/lineage/
uncertainty work. Option B and twenty workpackages remain fixed; production/auth/restore ownership,
provisioning, migration/adoption, archive activation, deployment, media and Slice I holds remain.

## Current execution brief (2026-10-11)

**Status:** the bounded tools-only, default-off native WEIGHT care increment merged in PR #918; this
does not complete all of BW-C20:F or authorize production adoption. **Evidence:** source
`683b6fadc61064105651a1b4f37e50fdbec26ea1`, merge `b5d51a39e09b6b3a0c2984dc63c1894526497714`,
and accepted/merged tree `4605ef51632ded2de6a6efcce56625f0255ec98d`; exact run
`6e3d1674-e1a7-4578-8bae-9dd7e78323e0` passed all 39 commands, with merged-source verification
passing 33/33. This is the completed tools-only increment, not whole-F completion, production
authorization, or a new grant from the historical F proposal or holds.

Tracker metadata and the index predate the #918 merge; their closeout belongs to the care owner.
The care owner's publication handoff verifies retained evidence and merged-source checks, with the
clean worktree temporarily retained for attached-tool handoff and the dirty original preserved.

The Owner's Server as Sole Source of Truth (Server SoT) and **20-workpackage Option B roadmap** remain
in force: **BW-C20** is the shared app/sensor incremental capture, repository, and reconstruction
coordinator (Slice F foundation, then Slice I integrated proof). **Holds:** production auth/signer
participation and process-local restore ownership; provisioning; migration/schema and production
engine adoption; archive format selection or activation; production F/I implementation/adoption,
restore, deployment, media, or live Pi operations; credential operations; deletion/retention/GC;
positive native-point admission; and Slice I. Archive authority remains unset/default-off. **Next
allowed action:** the care owner retains any remaining evidence/cleanup closeout and authorized
lengths/preferences, N/R witness coordination, and uncertainty follow-ons; this brief neither narrows
their order nor reopens any hold.

- Actual decisions and contracts remain: event key `(producer, generation, sequence)` plus payload
  hash; one active producer per scoped `(terrarium, label, generation)`; unknown explicit terrariums
  fail closed; append-only history is preserved; BW-C08 exports the shipped capacity utility against
  generated fixtures only.
- Contracts: [F authorization proposal](../features/blue-whale-bw-c20-foundation-native-witness.md),
  [BW-07 authority](../features/blue-whale-bw07-authority.md),
  [backup-restore semantics](../backup-restore-semantics.md), and the
  [BW-C08 capacity preflight](../features/blue-whale-bw-c08-capacity-preflight.md).
- Focused tests: `npm run test:backup-restore`; `npx jest tests/blue-whale-bw-c20-*.test.js
  tests/backup-export*.test.js --coverage=false --runInBand`.

## 3.12.0 app-only delivery complete (2026-10-09)

PR #884 delivered the documentation-only native-witness authorization proposal and the independent,
partial BW-C08 selective-export capacity slice at application source
`8651781dc893a796cf41378769710ed5fdd061ac`. Its exact accepted tree
`9094f934b196fd84a15f0be773e5ff540303480d` passed all 39 local commands (run
`10cdd977-48d5-49a2-8973-58d2b9c98061`), including 659 Node suites / 11,781 passing tests
(one existing skipped test), strict/expanded coverage and all blocking browser/visual stages.
Hosted run `37869563689` passed all four jobs on the exact merged application source. Independent
architecture, general and security reviews approved their respective bounded scopes.

PR #885 appended the immutable 3.12.0 reservation and preparation evidence at
`4c6ae29c884c33be0b63350aa03ee1eef61604ca`. The prior ledger bytes were preserved. Its accepted
tree `6b4f935e362ba792f498e11a9ca44bed8bc2ef78` passed all 39 local commands (run
`db7e1d86-e21e-4003-855b-c831a5704d16`), and hosted run `37871969061` passed all four jobs on
the exact merge. Both feature branches were removed only after ancestry verification; both
checkouts remain on current clean master.

The non-publishing multi-architecture rehearsal passed. The published dual-GHCR image index is
`sha256:487cd1ec04466ad5455b056c4014ff3549a3bfe08264d5c30bf99f31c7b8ec9e`, with amd64 child
`sha256:58afa0d19df8bef9a935eb82b99e6cc9d82bcc8dfc8dd369183e3d29a781ed3a` and arm64 child
`sha256:32247b5ae0da402b0b1219f6b1a9e24597db21210e804e4b5fa8abbdd2a65a1c`. Repository and
published-metadata verification bound both namespaces to source `8651781d`, version 3.12.0 and
app-data format 2. Later documentation commits do not rebuild or retarget that immutable payload.

The authorized app-only rollout completed using the canonical three-file Compose invocation,
`--no-build --no-deps --pull never --wait --wait-timeout 180 app`. The live container is healthy,
reports 3.12.0 / full source `8651781d` / format 2, and retains all ten exact mounts, `10001:10001`,
`unless-stopped` and actual network MTU 1280. Only the `TERRARIUM_IMAGE_REF` value changed in the
host environment file; every other byte, UID/GID and mode was independently verified preserved.
The actual render matched the approved prospective configuration after normalizing only the image
and its environment mirror. Archive authority remains unset/default-off.

A rejected broad rollout controller was never executed against the live app. The integration owner
used the repository's reviewed preflight commands and a narrowly bounded env-only transaction;
independent security review approved that boundary, with ten generated-fixture transaction tests
passing. A durable mode-0600 original configuration backup and append-only private transaction
evidence remain retained; the verified owner lock was released. Rollback remains pinned to the
prior healthy 3.11.1 image index
`sha256:bae752d2024de90a582002dbfe42ee19fdbb7d620722558cea3262b1c50c24b0`, not a mutable tag.

Post-deployment generated-fake checks executed the shipped capacity utility without reading any
live care data or filesystem payload. The shipped module SHA-256
`3e8a25f40edcc12cb534920f053ff982efd0f36a70fc4ecb8c78c6fb9439df74` matches the immutable source.
Exact large-byte arithmetic, non-root zero-space rejection and root advisory treatment passed.
Manual read-only inspection and fixture test instructions are in the
[C08 feature contract](../features/blue-whale-bw-c08-capacity-preflight.md).

This closes only the requested bounded delivery: the
[F authorization proposal](../features/blue-whale-bw-c20-foundation-native-witness.md) remains an
Owner decision deliverable, not permission for production F/I, schema migration, engine/format
selection or native positive admission. BW-C08 restore/legacy/protected-export/destination rollout
and full package completion remain pending. No Pi/hardware, credential, production restore,
data/schema rewrite, scheduling, retention or GC operation occurred. C04/C17 bootstrap ownership,
the 20-package Option B graph, all earlier research evidence and D1/R1 history remain unchanged.
This documentation closeout requires its own exact local/hosted publication acceptance, recorded
with the closeout PR; it does not redeploy the application or complete the Blue Whale project.

## 3.11.0 app-only delivery complete (2026-10-06)

[PR #863](https://github.com/mv2sa/terrarium-tracker/pull/863) delivered the reviewed application
source `60807391fc53c9a281e409c1e4e7cf258c2f45a8`. [PR #864](https://github.com/mv2sa/terrarium-tracker/pull/864)
merged the immutable release reservation and test-portability correction; [hosted CI run 37386797749](https://github.com/mv2sa/terrarium-tracker/actions/runs/37386797749)
passed all four jobs. [PR #865](https://github.com/mv2sa/terrarium-tracker/pull/865) merged the host
preflight extension at `e63db0c927bccb0a55ba43ebbf76be82b2edc608`; [hosted CI run
37402869261](https://github.com/mv2sa/terrarium-tracker/actions/runs/37402869261) passed all four
jobs. The exact local integrated gate passed 601 suites / 11,122 Node tests with 100% backend
coverage and expanded-policy acceptance, 1,063 Python tests (93.84%), 2,361 frontend tests, smoke (177), Arcadia (2),
Evergreen (12), Owner (7), and blocking visual stages (60/2/13).

The already-published Gaia 3.11.0 artifact is `ghcr.io/mv2sa/gaia-terrarium-tracker@sha256:2b6726c7406d83d78d6c6d37ed5ea0fb1876829a47e6ff69395a946d3fd5ed59`,
reserved to application source `60807391fc53c9a281e409c1e4e7cf258c2f45a8` (app-data format 2).
The immutable artifact was not rebuilt or retargeted by the host-preflight follow-up. The host used
the exact three-file preflight and its actual merged-render binding was
`b4078d23c0c43d3689cd7b87aa14a3df363ad292fea92098a4a8a644125b5cc8`. The app-only,
`--no-build --no-deps` deployment preserved all nine existing mounts and added only the approved
writable bind at `/data/sensor-recovery`; MTU remained 1280. The app reports 3.11.0 / source `60807391`
/ data format 2, is healthy with zero restarts, and runs as `10001:10001`.

The approved checkout-local host root is exactly `<checkout>/data/sensor-recovery`; it was created
exclusively empty, canonical, mode `0700`, and owned by `10001:10001`. Deployment verification found
zero entries. Routine preflight remains metadata-only and must not enumerate retained contents. `.env`
changed only the three approved image/recovery values; all other bytes were preserved and its mode
remains `0600`. Existing sensor authority, history source, purpose/edit/controls/publication values
were preserved. `SENSOR_AUTHORITY_ARCHIVE_ENABLED` remains unset/default-off: the mounted recovery
root is dormant storage, not archive enablement or restore authorization.

This delivery performed no production restore/apply/resume, authority activation, credential
operation, Pi rollout or actuation, deletion, retention, or GC. Such actions remain unauthorized.
Synthetic two-server/daemon tests
do not establish physical Pi qualification. The broader Blue Whale project remains active; any
future recovery or physical qualification phase requires separate owner authorization. This
documentation receipt records the verified deployment; its publication acceptance is recorded by
the normal PR and hosted-CI records. It does not alter the deployed application.

For a bounded manual live check, request only the read-only version route and confirm the UI's
backup/data-protection settings still render **Canonical sensor history** with a disabled checkbox
and an **Unavailable** tag under the default-off archive configuration; unrelated existing
backup/control settings should remain available. Do not click Apply/Resume or enable recovery. Offline
synthetic verification instructions are in the [deployment runbook](../features/blue-whale-bw07-deployment-runbook.md);
never point those tests at live databases or credentials.

## Historical pre-deployment PR #863 / 3.11.0 preparation checkpoint (2026-10-05; superseded)

The following records the genuine pre-deployment sequence and failure states. Its open-gate and
host-blocked descriptions are historical; the completed app-only receipt above is current.

> **Historical checkpoint.** The release-pending and hosted-CI-failure state below was accurate
> before PR #864. Current publication, hosted acceptance, and completed host preflight/deployment are
> recorded above; retain this section as the sequence of evidence, not as current deployment status.

PR #863 ([review](https://github.com/mv2sa/terrarium-tracker/pull/863)) merged at
`60807391fc53c9a281e409c1e4e7cf258c2f45a8`. Its approved source commit is
`528b141690b1f9ffa76e68c5c03fd23744be1640`, based on `master` `7ff85502`; the merge application
source is unchanged from that reviewed head. Independent review approved the source; the subsequent
receipt/index and exact-count inventory follow-up passed the complete gate on head `6d7da151`.
All 600 suites and 11,041 Node tests pass with 100% backend coverage and expanded coverage-policy
acceptance; 1,063 Python tests (93.84%); 2,361 frontend tests; smoke (177),
Arcadia (2), Evergreen (12), Owner (7), and blocking visual stages (60/2/13). Hosted CI run
37378093269 failed: two R1 fixture suites assumed the local `/tmp/opencode` directory exists on
GitHub runners, producing 48 setup failures rather than runtime failures. The follow-up replaces
that host-specific root with `os.tmpdir()`, preserves mode `0700`, and initializes cleanup state
before fallible setup. All 48 existing cases and two new portability assertions pass in private
scratch. Hosted success is still required before publication/deployment.

The merged feature worktree and local/remote branch are removed. Private rehearsal records,
gate receipts, execution notes, generated verifier fixtures and the original controlled toolset
are retained in a private evidence archive with an explicit relocation map; nothing was purged.

The append-only release ledger now reserves `3.11.0` to merged application revision
`60807391fc53c9a281e409c1e4e7cf258c2f45a8` (`reserved_by: mv2sa`). It follows released `3.10.0`
and is a reservation only: this release-preparation candidate still needs exact-tree acceptance,
review, and merge before any build or publication. No release artifact has been built or published;
publication remains pending under the authorized app-only deployment workflow. The owner authorized
deployment of the application service only after hosted CI succeeds; no deployment has occurred.
Restore/activation, live Pi rollout,
credential operations, deletion, retention, and GC remain unauthorized.

The retained private-copy evidence remains bounded to `materialized`: DLA root
`7ecf639cab23f418eab747f7f43a237ee3f5391b13d7e92895218d659fafffa9`, 146,811 physical events,
146,315 canonical events, and 496 exact premap exclusions. The source hash is unchanged.
`materialized` is not `READY`; synthetic two-server/daemon tests are not physical Pi qualification
and do not establish live activation.

## Historical intermediate PR6a/Gate6b checkpoint (2026-10-05; before PR #863 merge)

The dated test, review, and failure observations below are retained as history. Statements about an
open PR, outstanding review, or unpassed integrated gate describe that earlier checkpoint only and
are superseded by the merged-source status above.

- DLA export: 24 tests at strict full coverage, including a real held G2 snapshot fixture.
- Dormant restore/open: 64 tests at strict full coverage; the broader DLA regression set passed
  302 tests when reconciled.
- Upload-once Apply/Resume: 78 focused tests, with strict full helper coverage and real archive
  ordering/revalidation evidence. UI: 105 tests, official frontend build and design check passed.
- Shared v1 transport: 187 Node and 124 Python tests at strict full new-helper coverage.
  Review findings were corrected without changing the nine-key ACK wire contract.
- Pi recovery: combined 145 tests at strict full coverage across eight modules after signed-control,
  exclusive credential publication, Owner-pinned binding, real-schema history/crash, reserved-row,
  overlapping-coverage and tail-gap fixes. This is
  approved for the **bounded Pi foundation only** by the final planned security review, which
  reproduced reserved-row, orphan-history and tail-gap cases against the real schema. This does not
  approve R1 readiness, two-server recovery, real hardware or live daemon rollout. A test SQLite
  resource warning remains to investigate.
- R1 acceptance passes 248 tests across twenty-five suites at strict full runtime/CLI coverage.
  The final planned independent R1 review approved the bounded foundation after reproducing
  cross-node active/historical pointer rejection and honest two-node activation. Subsequent
  behavior-preserving import/export cleanup passed the complete 590-test DLA/protocol/R1 matrix
  and the zero-baseline Knip gate; final integrated review remains owed.
- The real two-server lifecycle reaches READY through actual Python Pi control artifacts and
  shared v1 HTTP replay. The fixture preserves three archived physical identities (one premap
  exclusion), adds five tail identities, and finishes with eight physical/seven canonical rows.
  Prefix replay adds no rows, the exclusion remains, a missing sequence 7 blocks readiness,
  and a dropped response followed by server restart/Pi reopen resumes idempotently. This uses
  synthetic hardware, not physical Pi qualification. A separate test now drives the real daemon
  acquisition/dry-down-heater loop through signed recovery apply, outage and delayed replay: samples
  progress from 1 to 5 while the heater turns on/off at its scheduled boundaries and no value reads
  occur while energized. The owner-scoped fixture has no heater assignment, so its heater marker is
  local history/cache evidence, not a canonical heater-marker outbox claim.
- Server composition now explicitly supplies its existing SQLite constructor. The default-off
  recovery config and actual server composition passed 43 tests with strict full config coverage.
  The real-server proof covers export/download, upload-once preview, restart-persisted jobs,
  SHA-confirmed dormant apply before notes writes, and disabled-source rejection. The optional mount
  overlay requires an explicitly configured existing private host directory and does not create it.

The authorized read-only Backup API capture succeeded with 146,811 physical events, 496 premap
exclusions, 23 config and 23 calibration revisions, and zero coordinator rows. Its private
0700/0600 retained copy transferred with an identical SHA-256. Scratch-only export/restore/R1
materialization rehearsal passed; parent independently reran the Python verifier against the retained
artifacts. No live domain writes, maintenance hold, or Pi contact occurred.

- Private-copy DLA root: `7ecf639cab23f418eab747f7f43a237ee3f5391b13d7e92895218d659fafffa9`.
- Staged-inventory SHA-256: `7009ceea653a5fcfd4cb852980e6fb19a65af26bd5344e3619a9715ab6d19864`.
- Both DLA and materialized R1 pass integrity/FK checks. R1 retains 146,811 physical events and
  146,315 canonical events, with the same 496 archived exclusion identities and exact revision parity.
- Independent verification checks 42 Class A roots and 146,877 Class B hashes; 299,539 Class C
  references remain explicitly opaque, with no historical-signer authenticity claim.
- This private-copy proof stops at `materialized`. Synthetic two-server tests establish fresh-trust
  activation/replay/READY separately; neither proves real Pi hardware or authorizes live rollout.

Still owed: integrated release
gates/security review, PR approval and merge, hosted merged-SHA checks, app-only deployment/test
instructions, and merged-branch/worktree cleanup. This checkpoint does not close the broader Blue
Whale portfolio. Production restore/activation, live Pi rollout, credential changes, hardware
actuation, deletion/retention/GC and a broad PR7 remain unauthorized.

Final integrated review required and subsequent focused corrections established: the routine Pi
deploy copy list includes the shared v1 transport dependency (no rollout performed); completed
selective restores recover their own retained lock on restart, including dormant DLA jobs; reviewed
rehearsal-tool commands replace the old non-operational runbook draft. The local-CI scratch utility
now creates private `0700` directories even under a group-writable umask, with a subprocess
regression test; recovery/snapshot ancestry guards remain unchanged. The Owner additionally
authorized a standalone default-off, literal-loopback replay launcher; parent acceptance passes
12 tests with strict full launcher coverage. It opens only an existing verified R1, defaults to
read-only dry-run, requires exact persisted confirmation to listen, and never activates authority.

The integrated disk-backed gate exposed a file-incarnation issue: on ext4, an immediately replaced
file reused its numerical inode in 30/30 synthetic measurements; retaining the original descriptor
prevented reuse in 30/30 controls. Operation-scoped data/sidecar descriptor pins and finite inspection
seals now pass 113 tests at strict full path-module coverage, including post-validator leased-data
fsync and descriptor closure on uncertain outcomes. These do not establish durable incarnation
ownership after process death or comprehensive same-UID adversarial isolation. The Owner explicitly
authorized a versioned stronger restart contract; anchor-backed v2 is now implemented. Its final
changed-risk review left one precise warm-handle reconciliation condition, reproduced and closed by
the parent with a two-handle/descriptor-closure regression, without another unchanged review loop.
The combined disk-backed paths/DLA acceptance passes 361 tests at strict full coverage. Partial v1
and unknown-version residues require manual resolution, while completed target-binding v1 files
remain compatible. No archive format, DLA schema, application ID, quota or projection changes occur.
The full release gate remains unpassed and no feature PR has been opened. Its latest run exposed
two test-isolation defects: synthetic daemon hardware adapters depended on sensor-suite import
order, and an inherited concurrent-note test disabled the production mutation lock protecting
history reads. Both fixtures are corrected without changing production behavior or weakening
their assertions; parent reruns pass all 1,063 sensor tests and all 39 resident-note cases.
The next full run confirmed sensor/frontend success but exceeded the real notes lock's bounded
wait under host load. The concurrent-note fixture now injects a deterministic keyed queue instead
of bypassing serialization or relying on wall-clock lock acquisition. All 53 focused notes and
filesystem-lock cases pass; production locking remains unchanged.
Subsequent runs exposed only real disk-backed backup tests exceeding their default five-second
Jest deadline under full-gate host contention. Four cases now have explicit bounded 30-second
I/O allowances, without altered assertions or global timeouts. The latest integrated run passes
all 11,019 Node, 1,063 sensor and 2,361 frontend tests, but exposes small backend coverage gaps.
Focused closure adds genuine lease/constructor/storage and composition/terminal-persistence
regressions; parent matrices pass 151 and 873 tests respectively at full coverage. Unreachable
private helper defaults and a duplicate post-enum comparison are removed with public API defaults
unchanged. Both DLA openers retain pre/post-construction opaque lease assertions.
The subsequent exact run passes all 11,041 Node tests and backend coverage, all 1,063 sensor tests,
all 2,361 frontend tests and Markdown/static checks. Browser smoke exposes an inherited readiness
race: the Measurements replacement test clicks while a unit-preference write is pending, when
replacement is deliberately blocked. Its fixture now waits for visible saved/enabled/dirty states
before the same two synchronous clicks, preserving cancel/discard assertions and strengthening
single-dialog checks. Three parent browser repeats pass; production UI remains unchanged. Full
acceptance still requires the smoke and three blocking visual stages in one exact gate receipt.
The combined v2 matrix also passes 362 cases at full coverage on private tmpfs after the restore
test split. A new integrated gate run is required. The private-copy v2
rerun passed after a longer bounded allowance; the parent independently rechecked the retained
source hash. It confirms the same DLA root, 146,811 physical/146,315 canonical rows and 496 exact
exclusions, zero FK violations and clean integrity through `materialized`. The original source
remains read-only and all private artifacts are retained rather than pruned. No activation or Pi
contact was part of this private-copy rerun.

> **Historical execution state (2026-10-05):** This records the intermediate, pre-merge checkpoint
> above and is superseded by the PR #863 merge and release-preparation state at the top of this
> tracker. Hosted CI, release-reservation candidate acceptance, and deployment remain pending.

Blue Whale is the subordinate project under [Amora 2.0](project-amora-2.md) that owns portable
backup, large-archive generation/consumption, backup encryption, destinations and scheduling,
storage visibility and retention policy, authoritative sensor-history backup/restore, raw
fixed-camera-media incremental backup, first-run restore, and disaster-recovery evidence. This
tracker is the canonical, durable record for that scope; the Amora 2.0 session plan that produced
it is not durable and is superseded by this document once merged.

Read [`docs/agent/review-planning-guide.md`](../agent/review-planning-guide.md) and
[`docs/projects/README.md`](README.md) before executing any milestone below. Read
[`docs/backend-architecture.md`](../backend-architecture.md),
[`docs/frontend-architecture.md`](../frontend-architecture.md), and
[`DESIGN.md`](../../DESIGN.md) before touching their respective layers. Backup/restore
implementation must also treat [`docs/backup-restore-semantics.md`](../backup-restore-semantics.md)
as binding unless a milestone below explicitly supersedes one of its rules (it does not — Blue
Whale extends that document with v2 manifest, category selection, and streaming behavior; it does
not relax the auth-exclusion, Room Reference merge, sensor-buffering, legacy-path, or
timelapse-freeze rules already frozen there).

## Remaining milestone assessment (2026-10-04)

> **Historical assessment (2026-10-04; superseded).** The assessment baseline and next-step
> options below reflect the pre-3.11.0 deployment state and are superseded by the 3.11.0 delivery
> receipt above and the [2026-10-06 Owner plan amendment and 19 workpackages](#owner-plan-amendment-server-only-completion-roadmap-and-19-workpackages-2026-10-06)
> below. Retained for historical continuity.

Assessment baseline: merged application/documentation source `31e5fa5a`; deployed release
is Gaia 3.10.0 from functional source `e63c84cb` (`e63c84cb7188e17b1c27c47ef7c68ff93cba2fd5`).

BW-00, BW-01, BW-02, and BW-03 are complete and deployed. BW-07 read, logical-configuration, and
Purpose authority are operational on schema V10 since 2.1.29. Everything below is unstarted and
requires explicit owner authorization. The milestone ledger's dependency order remains the planned
delivery order; where a foundation could technically be split out, it is labelled a proposal, not an
approved policy change.

| Milestone | Implemented foundation today | Remaining outcome | Technical prerequisite vs planned delivery dependency | Runnable future acceptance evidence | Owner gate |
| --- | --- | --- | --- | --- | --- |
| BW-04 | None: no AES or ZIP encryption code, dependency, or key service exists in the tree. | AES-256 encrypted portable archives with protected key management and recovery-key UX. | The AES library/interoperability spike is open; no ZipCrypto path and no manual-passphrase persistence is implemented. Planned dependency BW-03 is complete. | AES round-trips across 7-Zip, WinZip, Keka, and this app; ZipCrypto rejected in code and docs; explicit irreversible lost-key UX. | AES library selection is an explicit hard-pause; requires owner authorization before implementation. |
| BW-05 | None: no destinations, scheduler, or local backup-policy state exists. No schedule is enabled by default and restore never activates destination or schedule state. | Filesystem/NAS destinations, scheduling, integrity results, and local policy state. | Planned dependency BW-04. Unencrypted destination foundations could technically be built separately, but that is a proposal, not an approved policy change; the BW-04 encrypted-schedule recovery-key acknowledgment policy remains. | Disabled by default; configured runs and retention are explicit and atomic; restoring an archive never activates destination or schedule state. | Owner authorization; decoupling from BW-04 would be a separate approved policy decision. |
| BW-06 | Existing `ENOSPC` classification in `lib/backup-export-jobs.js` and `lib/restore-jobs.js` is the foundation. The `statfs` use in `lib/timelapse-frame-staging.js` is unrelated to backup. No dashboard, preflight, or retention preview exists. | Storage dashboard, per-category usage, free-space warnings, disk-full preflight, and retention previews. | Free-space observability and preflight are technically independent of BW-05; policy/retention integration comes later. Planned dependency BW-05. | Free-space and usage visible per category; no automatic deletion; disk-full preflight blocks an export or apply before it can corrupt partial state. | Owner authorization. |
| BW-07 | Live read, logical-configuration, and Purpose authority on schema V10. Companion logical-series v2 export/import (`lib/sensor-logical-series-v2-export.js`, `lib/sensor-logical-series-import-recovery.js`) carries **metadata only**, not canonical event lineage; a physical Backup API snapshot is **not** a logical recovery proof. | PR6a logical history export/restore, then Gate6b independent scratch recovery proof, then PR6c retention/GC, in that order. Owner resumed PR6a/Gate6b isolated recovery; Gate 0 approved; implementation active. | BW-03 is required only for PR6a. No live Pi rollout, production activation, deletion, or GC is authorized. | Canonical server sensor history restores with exact event identity/hash and replays idempotently; independent scratch recovery proof passes. | Owner resumed PR6a/Gate6b isolated recovery; PR6c retention/GC and live activation remain unauthorized. |
| BW-08 | No restic implementation or runtime integration; references in this tracker describe planned work. | Restic-based incremental raw-media backup with a scratch-merge restore. | Planned dependency BW-05 destination and secret-storage contract; raw frames restore to a separate scratch path, never a direct overwrite. | Independent scratch recovery and checksum evidence passes; the restic credential is separate from the portable-backup key and its rotation is proven recoverable. | Owner authorization after the restic viability spike. |
| BW-09 | Upload-once restore already exists for v1/v2 with preview, one confirmation, **Finish restore**, and **Resume restore** (`public/app/features/backup-restore/staged-restore.js`). First-run onboarding restore is absent (`public/app/features/core/onboarding.js`). | First-run and unified restore UX. | A foundational first-run using the completed BW-02 plus BW-03 is technically satisfied; broader encrypted, sensor, and raw-media modality integration depends on BW-04, BW-07 Gate6b, and BW-08. | Keeper can start from a backup during first run; one primary CTA per view; accessible preview/confirm/error states. | Owner authorization. |
| BW-10 | Some checksum, restart, and disk-full primitives exist, but there is no complete drill evidence. | Disaster-recovery drills and project close. | Depends on actual BW-04, BW-07 Gate6b, and BW-08 capabilities for a whole-project exit. A legacy notes-v1 snapshot or a synthetic packaged check is not sufficient evidence. | Amora 2.0 Stage 3 exit gate: v1 and logical v2 archives restore through the same safe reader; encrypted and unencrypted recovery drills pass; authoritative sensor history restores idempotently; raw media restores to scratch and verifies checksums; interrupted, disk-full, restart, conflict, and wrong-key scenarios fail visibly and safely. | Owner authorization to run the drills and close. |

**Recommended next options (historical note; superseded):** The 2026-10-04 options below are
superseded by the 2026-10-06 Owner Plan Amendment. The Owner decision established Server as Sole
Source of Truth (Server SoT), removed physical Raspberry Pi backup / hardware qualification from
the required completion criteria, and decomposed remaining work into 19 granular workpackages
(BW-C01 through BW-C19). The next authorized step is BW-C01 only.

## Current status and clean handoff

*(Historical snapshot pointer: The narrative subsections below record progressive handoff states
from early PR0/PR1b through Phase E. BW-07 read, configuration, and Purpose authority are operational
on schema V10 since release 2.1.29 with evidence through 2.1.36. Gaia 3.11.0 app-only deployment is
complete and verified healthy from reserved source `60807391` with empty private mount
`./data/sensor-recovery` mode `0700` (PR #863/#864/#865, final receipt PR #867 / commit `008c6ccb`).
Dormant recovery archive remains default-off (`SENSOR_AUTHORITY_ARCHIVE_ENABLED` unset). On 2026-10-06,
the Owner established Server as Sole Source of Truth (Server SoT), removed physical Raspberry Pi
backup/qualification milestones, and approved a 19-workpackage completion roadmap (BW-C01 through BW-C19)
detailed below. See
[Owner plan amendment: Server-only completion roadmap and 19 workpackages (2026-10-06)](#owner-plan-amendment-server-only-completion-roadmap-and-19-workpackages-2026-10-06)
and [BW-C01 milestone delivery receipt: Coverage and disaster recovery contract (2026-10-06)](#bw-c01-milestone-delivery-receipt-coverage-and-disaster-recovery-contract-2026-10-06)
below for current authorized direction).*

### BW-07 PR0 reviewed authority contract

PR0 supersedes the old Pi-authoritative snapshot/import plan. The reviewed future train is
documented in [`docs/features/blue-whale-bw07-authority.md`](../features/blue-whale-bw07-authority.md):
PR0; PR1 dormant target (immutable revisions/fencing, isolated machine-auth planes, shared writer
coordinator); PR1c generation/revision provisioning acknowledged by the Pi; PR2a transactional
outbox; PR2b delivery/ACK; PR3-0 contract amendment; PR3-1 Pi atomic identity map/epoch
prerequisite; PR3a immutable snapshot/dry-run; PR3b dormant import/apply (never live apply before
Gate3c); PR3c independent verifier; Gate3c parity and live apply; PR4 read cutover; PR5a logical
configuration authority cutover; PR5b UI/API cutover with generation reset and no assignment-time
purge; PR6a logical backup/restore; Gate6b recovery proof; PR6c proof-bound retention/deletion;
PR7 operations/close. This is documentation only: current Pi authority remains until PR4, v1 JSONL
archives remain readable forever, and hardware/heater control remains Pi-local.

Approved decisions freeze event key `(producer, generation, sequence)` plus payload hash, UTC and
original timestamps with IANA timezone/DST migration policy, typed heater/gap events, raw and
calibrated values/revisions, one active producer per scoped `(terrarium, label, generation)` /
node assignment, dedicated node-ingest/app-control/Owner-
enrollment auth planes, exact authenticated ACKs, bounded DoS limits, credential exclusion, shared
maintenance-writer coordination, v1 compatibility, deterministic legacy ids/high-water, a
configurable 30-day acknowledged Pi cache, hard-cap unacknowledged gaps, no Pi pruning before
Gate6b, and no automatic deletion of server canonical history. Unknown explicit terrariums fail
closed.

**PR0 done definition:** the ordered train and these decisions are frozen; later gates must prove
server-only canonical history after PR4, fencing, replay-safe delivery, migration/parity/recovery,
lineage, fail-closed terrarium handling, bounded limits, and explicit audited retention.

### BW-07 landed so far (2026-08-01)

| Unit | PR | Merge |
| --- | --- | --- |
| PR0 authority contract | #396 | `58f7a59` |
| PR1a dormant storage/domain layer | #400 | `315b244` |
| Accepted-write drain counter (PR1b prerequisite) | #401 | `580c606` |
| Signed request v1 verification | #402 | `642f756` |
| Machine-auth route, credential, nonce, and zero-commit batch boundary (PR1b) | #405 | `de9fda6` |
| Composition-root classification fix | #406 | `5d43bb6` |
| Cross-language canonical payload v1 | #407 | `439f129` |
| Train amendment: PR1c before PR2a; provisioning route frozen | #408 | `cdd2168` |
| PR1c provisioning storage | #409 | `320a9ee` |
| PR1c provisioning route | #410 | `1522ca3` |
| `PROVISIONING_LIMIT` fix restoring master | #411 | `970ea46` |
| PR1c Pi provisioning client | #412 | `79166f8` |
| PR2a slice 1 dormant Pi outbox store | #413 | `b1c65d7` |
| PR2a slice 2 outbox quota, gap coalescing, hard-cap fault | #414 | `61047ee` |
| Owner enrollment and issuance API | #417 | `b653351` |
| PR2a slice 3 daemon outbox wiring | #416 | `fecdd41` |
| PR2b Pi outbox sender worker | #418 | `c499dff` |
| PR2b whole-batch ingest and signed ACK | #419 | `e96bae7` |
| Authority persistence and delivery observability | #421 | `6f66328` |
| Pi provisioning and sender controls | #422 | `564d938` |
| Deployment runbook | this PR | Landed; production bind-mount ownership and mixed host-path failures documented |
| PR3-0 contract amendment | bw07-pr3-contract | Projection multiplicity, versioned deterministic identity, predecessor mapping proof, premap retirement, future local map, unknown provenance, approved PR3 train (PR3-0 → PR3-1 → PR3a → PR3b → PR3c → Gate3c → PR4) frozen in feature contract |
| PR3-1a authority schema v2 and runtime compatibility | #429 | `263875b`; exact v1/version-0 → v2/version-2 migration; active boolean mapped to explicit active/retired states; one-active and one-staged uniqueness pinned; Provisioning v1 behavior unchanged |
| PR3-1b atomic Owner generation staging | #430 | `b95e381`; one transaction binds staged generation identity, higher fence, exact immutable config/calibration bytes and hashes, and generation-revision relation; active generation remains unchanged |
| PR3-1c Provisioning v2 and durable activation authorization | #431 | `6521050`; exact v2 staged fetch/ack bytes and signatures; isolated Pi staged state; complete-scope immutable authorization retained durably; v1 active capture/sender unchanged |
| PR3-1d Pi mapping boundary and dormant fence | #432 | `f3a7866`; atomic local sample-event identity map, SQLite capture/sender assignment authority, sealed generation ranges, staged-pointer loading, and crash-recoverable dormant fence receipt; deployed without invoking the fence |
| PR3-1e dormant server receipt and epoch transition | #433 | Exact schema v4 receipt/transition storage and strict transaction-composable epoch primitive; merged `d4a60fa` |
| PR3a immutable snapshot and dry-run | #434–#437 | Online SQLite backup, pre-map evidence v2, clean verifier-approved rehearsal, and artifact/performance hardening |
| PR3b schema-v5 capture-purpose firewall | landed | Exact v4→v5 migration and capture-only runtime generation paths; zero legacy rows created |
| PR3b-1 schema-v6 foundation | landed | Exact additive migration tables, append-only triggers, canonical anti-join view, and physical/canonical/excluded observability |
| PR3b-2 dormant import/apply | landed | Strict opaque-artifact verification, independent source enumeration, exact phase transactions, fixed-500 resume, and offline-only CLI |
| PR3c independent Gate3c verifier | implemented | Independent post-fence verifier compares exact expected/actual roots and aggregates, validates drain/checkpoint evidence, and records `gate3c-verified` plus eight watermark children only under the exact held importer coordinator and explicit offline confirmation; status/verify/record CLI is inert until live Gate3c |
| Gate3c maintenance release | implemented - pending review | `release-maintenance --authority-db <absolute-v6-file> --operation-id <id> --apply --offline-confirmation=app-gracefully-stopped` releases only from the exact completed five-checkpoint Gate3c state; it does not rerun verification; live Gate3c has not started |
| Gate3c authorization-expiry recovery | approved - pending merge | Durable signed `bw07-fence-grant-v1` is committed with `premap-retired`; receipt v2 binds the exact grant; authorization expiry is checked at grant commit, transition reconstructs from durable state, and cancellation is allowed only for an exact zero-mutation graph. Oracle approved the final diff. Final evidence: exact 100% Node coverage with 306 suites / 5,239 tests, secondary Node coverage pass, Python 549 tests at 90.13%, frontend pass, browser 9 tests, and visual 16 tests. Live staging/fence remains blocked until merge and deployment. |
| Gate3c live fault-accounting recovery | ready to land | Live operation `bw07-gate3c-20260805` is safely held at `premap-retired` with 496 exclusions and a durable grant; Pi remains `gen-1` with zero epochs/seals. Recovery adds a Pi-owned append-only 14-fault/22-projection manifest, atomic accounting+resolution+fence, final metadata-v3/dry-run-v4, and independent importer/Gate3c lineage proof without changing authority schema v6 or the five-phase graph. Final evidence: Oracle approved the three independent bound-row rehash implementations and coverage simplification; Jest passed 306 suites / 5,338 tests at exact 100% backend coverage; Python passed 586 tests at 90.16% and vision passed 447 tests at 100%; frontend passed 90 files / 984 tests; structure, lint, browser, visual, and Arcadia visual gates passed. |
| Gate3c later-fault subset hotfix | ready to land | Held maintenance continued to produce unrelated heater faults 15–20 after the reviewed manifest froze faults 1–14. Oracle approved subset validation: every reviewed fault must remain unresolved and pass all exact source/hash/map/boundary checks, while later faults remain byte-for-byte unchanged, unresolved, and absent from recovery bindings. Evidence: full sensors suite 591 tests at 90.20%; Ruff passed. |
| Gate3c mapped-tail schema v7 | ready to land | Final artifacts contain 5,744 mapped projections; 2,128 old-generation projections at sequences 515–780 were frozen on the Pi but absent from the server because maintenance blocked ingest. Schema v7 adds append-only, pre-apply-artifact-bound `compare_existing`/`insert_missing` baseline evidence and permits chunk insertion counts from legacy count through total entries. Evidence: Oracle approval; 78 focused schema/store tests; architecture, complexity, size, dead-code, and ESLint pass; migration of a private live v6 DB backup preserved all 24 pre-existing tables byte-for-byte with zero FK violations and integrity OK. |
| Gate3c live completion | complete | Production imported 56,315 lineage rows in 113 chunks with 52,699 event inserts; baseline evidence records 3,616 compare-existing and 2,128 insert-missing mapped entries. Independent Gate3c recorded durable root `336185d622c9db68d516adf967791dd43ae57de91950cbf893d5a627406df28c`, eight receipt-watermark children, exact physical/canonical counts 56,811/56,315, and drains through sequence 780 for all eight old generations. Zero-drift import and record retries passed; maintenance released; app and Pi services are healthy. |
| Post-transition acknowledgment repair | complete | PR #454 added forward atomic staged-ack promotion and an explicit offline repair bound to the complete Gate3c graph, canonical receipt-v2, reconstructed fence grant, immutable authorization/expiry, and exact generation/revision/staged evidence. Production previewed 8, applied 8, reran with 0, preserved staged evidence/timestamps, and restored signed gen-2 replay across all eight scopes. Old gen-1 rows 515–780 remain unacknowledged durable evidence; no synthetic ACK or GC occurred. |
| PR4 server-history read cutover | complete | PR #455 merged as `d929863`. The Pi normalization-preview endpoint was deployed byte-for-byte with the merged source while acquisition remained active with zero restarts. The app was rebuilt from the clean merged tree and recreated with `SENSOR_HISTORY_SOURCE=server`; startup readiness passed against the live schema-v7 authority DB and Docker MTU remained 1280. Authenticated production checks returned server-sourced Gaia history (97 grouped rows) with timestamps exactly matching a direct authority query, canonical all-time history presence, and HTTP 200 trends. Logs showed no Pi-history fallback. Rollback is the timestamped pre-cutover `.env` backup or setting `SENSOR_HISTORY_SOURCE=pi` and recreating the app; neither changes ingest, ACK state, or either history store. |
| PR5a logical configuration authority cutover | complete | PR #457 merged as `00cd5d7`; Oracle approved the final runtime contract and implementation. Live preflight rehashed all eight active gen-2/fence-2 config/calibration payloads, reconstructed the current map exactly, and confirmed retained offsets equal the empty Pi calibration defaults. Dormant Pi-mode deployment preserved both local JSON files byte-for-byte. Two server-mode activation attempts then failed closed at legacy outbox boundaries: first the immutable assignment wrapper, then storage-only assignment fields. Each attempt retained all readings locally, wrote no wrong-generation canonical event, preserved gen-2/fence-2, and was rolled back immediately; Pi-mode ACK progression resumed. Hotfix PRs #458 (`9c64201`) and #459 (`fd3a67a`) added exact runtime-shape regressions. Final activation succeeded with both services healthy and zero restarts, server source selected, local files unchanged, zero new capture faults, map PUT rejected with 409, gen-2 canonical events advancing through sequence 104 (832 total), and Pi acknowledged rows advancing from 4,928 to 4,944. Rollback remains `SENSOR_CONFIG_SOURCE=pi` plus restart of both services; no generation, fence, ACK, outbox, history, assignment, or calibration rewrite is involved. |
| PR5b Phase A contract amendment | Complete | Oracle-approved durable contract freeze: node-scoped CAS, operation state/idempotency/no-change records, global reservations, exact browser/v3 machine boundaries, reset semantics, closing watermarks, fair drain, Pi crash ledger, offline scan merge, audit/privacy/default-off rollback, deployment order, first Owner checkpoint, and full evidence matrix. |
| PR5b Phase B schema addendum | contract addendum | Frozen V8 schema/domain boundary: producer uniqueness rebuild with exact V7 row preservation, blocked-phase overlays and same-transaction state events, operation-lifetime singleton artifacts, UUID/channel/map bounds, universal credential-pin ordering, canonical BLOB/hash storage, separate V8/schema/canonical/domain modules, one FULL V7→V8 migration, exact crash states, immutable V7 inspectors, and the expanded evidence matrix. No runtime/schema implementation or live transition is authorized by this addendum. |
| PR5b migration-only compatibility amendment | Owner-approved; documentation-only | Oracle `ora-80` freezes the inseparable `pr5a-active-config-v1` + `pr5a-active-calibration-v1` pair: exact acknowledged active V7 lineage/hashes/scope/channel/count, exact config and finite-number calibration bytes/id/hash preservation, stored-pointer use for V7→V8 seed/inspection/retained/start-fresh, mixed-pair and normal authoring rejection, canonical bytes for add/relabel/channel change, and PR6a byte preservation with forward-only recovery. |
| PR5b Phase B merge | Merged PR #463 (`e5f7214`) | V8 schema/domain foundation merged; runtime remains V7 and no sidecar, copy, or shadow database is permitted. |
| PR5b Phase C contract correction | Complete; merged through PR #466 | Oracle `ora-92` froze V7-until-reviewed-migration behavior, secure request scope, exact browser projections/routes, credential pin errors, composition owner, Lane A→B split, rollout/recovery, cumulative provisioning plus fetch limits, exact redacted audit events, no-store, V7/no-creation evidence, request closure, v1/v2 golden parity, V8 runtime parity, full CI, and sensor pytest. |
| PR5b Phase C Lane A1 | Merged via PR #466 | Oracle-approved request-scoped V8 opener, active-to-overlap pin rotation, public-neutral map projection, publication/ACK/receipt lifecycle, receipt-derived commit watermarks, active/closed ingest authorization, and V7-compatible service injection. Core domain/schema/store suites passed 137 tests at 100% coverage; 94 service/integration tests passed. |
| PR5b Phase C Lane A2 + B | Merged via PR #466 | Oracle-approved exact v3 provisioning modes and signed artifacts, cumulative/fetch limits, legacy-pointer recovery, rotated receipt signer replay, request-scoped V8 auth/nonce/assignment, explicit V7/V8 runtime selection, eager V8 validation, Owner browser GET/PUT/cancel, redacted lifecycle audits, and universal no-store. |
| PR5b Phase C merge | Merged PR #466 (`4cae66b`) | Phase C Node APIs and machine contract landed; unreachable legacy PUT was removed while preserving default-off V7/V8 assignment ownership. Runtime remains default-off and no Pi transition has run. |
| PR5b Phase D Pi transition | Complete; merged through PR #471 | Independent default-off D1 canonical/client → D2 transition store → D3 sender → D4 worker. SQLite sole authority; immutable transition operations/events/artifacts/receipts/proofs/sealed assignments plus mutable cursor. Exact ACK/receipt subsets, u64 inner signatures, receipt-first reconciliation, one FULL immediate transaction, fair sealed drain, crash matrix, and pytest gates are frozen. |
| PR5b Phase D D1 | Merged PR #468 (`7fa62cd`) | Oracle-approved byte-exact Python v3 canonical model and provisioning-v1 client transport for fetch/ACK/receipt. Includes strict and approved legacy pointer profiles, exact operation/set/artifact/receipt binding, signer keyring/rotation, caps, and cross-language Node vectors. Sixty-nine tests passed; the new canonical module had 100% statement/branch coverage and all D1 client branches were covered. |
| PR5b Phase D D2 | Merged PR #470 (`08b4354`) | Oracle-approved SQLite transition store with transactional/idempotent stage/ACK/switch/commit, immutable evidence and generation seals, and zero-active-map authority support. SQLite remains the unresolved/sealed authority. Focused Phase D validation passes 215 tests; Ruff, `py_compile`, and diff-check pass. |
| PR5b Phase D D3 | Merged PR #469 | Oracle-approved sealed-envelope sender and durable fair scheduler. Frozen V1 batch shape is preserved; malformed/mismatched/above-bound rows remain unsent with immutable typed faults; cursor advances before each attempt; at most eight sealed scopes run before every active scope. |
| PR5b Phase D D4 | Merged PR #471 (`6cb1111`) | Platform implementation is merged; production V7→V8 migration is complete, app V8 is healthy, controls/publication remain off, and acquisition is healthy. |
| PR5b integrated canary implementation | Merged PR #474 (`938f4e4`) | Offline V7→V8 dry-run/apply operator and minimal Owner canary UI/server enforcement merged. Hosted master CI was terminal green. Private production-shaped rehearsal exposed retained WAL header mode `2/2`; production migration later completed after PR #475. |
| PR5b WAL-header rehearsal hotfix | Merged PR #475 (`93b5cb1`) | Accepts only SQLite header modes `1/1` or `2/2`, normalizes only a private in-memory `2/2` copy, and rejects mixed modes. Production migration is forward-only and remains untouched during ACK recovery. |
| PR5b transition-fetch pacing hotfix | Merged PR #476 (`a1733ef`) | Adds the required one-second separation between reconciliation and publication fetches while preserving receipt-first recovery and Pi-local acquisition/heater behavior. |
| PR5b publication canonical-order hotfix | Merged PR #477 (`d1a8728`) | Reorders the durable publication projection to the exact V3 canonical operation key order; the production operation then advanced from requested through published to acknowledged. |
| PR5b ACK response bound hotfix | Merged PR #478 (`30d6eba`) | Raises the accepted ACK response ceiling to 64 KiB while retaining the 64 KiB boundary and rejecting larger responses. |
| Phase E routine assignment parity | Merged PR #480 (`e8bddc3`); deployed dormant | Batched add/remove/relabel/channel move, separate start-fresh, explicit two-step cross-node moves, semantic dirty-state and stale-CAS recovery, strict registry validation, and durable exact retry are deployed. Oracle approved the final backend and UI corrections. Full `npm run ci:all` passed: 5,822 Jest tests at exact backend coverage, 1,143 frontend tests, 800 sensor tests at 91.72%, 447 vision tests at 100%, and all smoke/Arcadia/visual gates. Production file hashes matched merged source; app health was green with zero restarts and MTU 1280; Pi map returned eight probes. Controls/publication remained `0`, enabled sync remained unset/off, and assignment state stayed exactly one operation, five state events, 15 producers, 32 generations, and zero unresolved before and after deployment. No transition, reset, generation, or pointer mutation occurred. |
| Phase E activation fetch-limiter hotfix | Merged PR #482 (`a1327fe`); deployed and activated | Enabling Pi sync exposed `SENSOR_NODE_RATE_LIMITED`: each mandatory V3 reconciliation/publication fetch pair consumed both the dedicated one-per-second fetch limiter and the legacy 10-per-15-minute provisioning quota. The failed attempt was restored to all flags off with no mutation. The Oracle-approved hotfix keeps signed V3 fetches on the dedicated per-node limiter only; legacy provisioning and V3 ACK/receipt retain the general quota. Full `npm run ci:all` passed, including 5,824 Jest tests at exact backend coverage; focused machine-route coverage passed 99 tests at 100%. Production source hash matched the merged file. Sync, publication, then controls were enabled in order; app/Pi services remained healthy with zero restarts, MTU 1280, eight live probes, no post-activation sync errors, and unchanged assignment state: one operation, five state events, 15 producers, 32 generations, and zero unresolved. No assignment change was submitted. |
| Schema V9 Foundation | Merged PR #538 | V9 logical sensor identity schema foundation, deterministic series ID, name reservations, memberships, intents, and canonical logical series model merged. |
| V8 dashboard compatibility hotfix | Merged PR #545 (`150bb44`) | Restored V8 Dashboard/Trends/Sensor Settings compatibility after V9-aware code was rolled back before any database migration. |
| V9 Phase 1 UI Readiness | Merged PR #564 | Phase 1 V8/V9 Sensor Assignment UI readiness, persistent semantic labels, Redline validation, unique repeated actions, preserved review edits, and projection contract. |
| V9 Phase 2 Migration Operator | Merged PR #565 (`4dc5b6b`) | Reviewed dry-run/apply/forward-verification operator, coherent V8/V9 operational audit, immutable-image runbook, and bounded typed migration evidence merged after complete local gates, final security approval, and an Owner-authorized exceptional final Oracle review. No live migration occurred. |
| V8/V9 audit snapshot hotfix | Merged PR #566 (`07f60ef`) | Bounded all-pages snapshot transfer on production-sized authorities; completes in ~1s and unblocks production-scale rehearsal. |
| V9 Phase 3 protected rehearsal | Complete | Protected production-shaped rehearsal executed under immutable rehearsal image digest `sha256:089010f53a5152065a43fc6a0832f231cbaa26385166e6580dbee2d6ebe6b170` at revision `07f60ef` (`07f60eff09cf29a8b4e03a555df4db3e7f0f8987`) as UID/GID 10001. Dry-run, apply, and post-startup forward-verification succeeded against private production-shaped V8 authority with V8 token `58a236f46e8c2e016ae9360adf78d0e8e20aa57d18022cf7d571a9e6498b64df` and retained backup digest `4ddd4d3012c9e533f565140db0046be157be235d1b1d050a7de33177bfe1e2d5`. V9 integrity, foreign-key checks, logical invariants, and controls-off operational audit passed (12 series, 12 reservations, 12 memberships). Isolated V9 app ran with zero restarts and proved Map (one node/eight probes), Logical Series (12 total: eight active/four retired), and Latest/History/Trends V2 (four Gaia logical series; history 50 rows; trends 24 buckets/zero diagnostics). Mutation denied with HTTP 503 `SENSOR_ASSIGNMENT_V8_UNAVAILABLE`. Private evidence files mode `0600`. The rehearsal digest is evidence, not the eventual registry index digest. Production live environment remained untouched and unchanged on 2.1.22 revision `0d1ac48977adc7107a3564b5fe6520ed5e426139` schema V8 healthy, zero restarts, quick_check ok, zero FK, zero unresolved. Gate 3 approves publishing/deploying a verified multi-arch release (2.1.23 reserved) built from exact source revision `07f60eff09cf29a8b4e03a555df4db3e7f0f8987` while production remains schema V8 and preserves already-enabled V8 Phase E publication/controls. Production V8→V9 migration remains NO-GO pending explicit Owner authorization; before V9 restart, publication/controls must be set to 0; V9 reactivation is separately Owner-gated. |
| Release 2.1.23 multi-arch deployment | Complete | Release 2.1.23 published to both GHCR namespaces at verified multi-arch index digest `sha256:a7d73ba85f27e4715fa04663472848ab04064a87051b0f831f750cbe7ec57ed8`, amd64 child `sha256:9e915ec3cbb4b1846cce83b16ce67589a5decfdf2248907dd308629067a5471f`, arm64 child `sha256:6bd50074bb42238637e48057523e79632e3d4972d285cfed24e056b7207b6c94`, source revision `07f60eff09cf29a8b4e03a555df4db3e7f0f8987`, metadata/app-data-format verified. Deployed app-only via digest with schema V8, existing V8 Phase E publication/controls and sender/sync preserved. Live: image 2.1.23/07f60ef, UID/GID 10001, ten mounts, restart policy on-failure (existing user-local compose change; record observed state, do not edit compose), MTU 1280, healthy, zero restarts. Full operational audit expected-schema v8/expect-phase-e exited 0 with no findings, exact eight-scope Pi/server parity and fresh telemetry. Authority remained V8 with quick_check ok, zero FK, 1 request/1 committed operation/5 state events/15 producers/32 generations/8 active captures/max fence 3/zero unresolved/zero staged/zero V9 logical tables; events count stayed 93,579 across deployment snapshot. Strict Compose render passed, hash `1a9a212fe213cbb04abd7dc8cd14e91cb5f250b425ef383308931ed311115603`. Retained rollback: 2.1.22 digest `sha256:f15b9847526e46d8345f67bc4a29224d12bad15c473c2ee07051bd751e0849f4` and private mode-0600 env backup hash `a9d02c6d80e82a3a1a00c44b2a545f2989872c55ceabd4ca500ba46d66fe0e4d`. Production correctly returned 401 to unauthenticated reads. A credential-free isolated browser run used the exact deployed digest with Local Auth disabled only in the disposable container and a private V8 backup: the dashboard shell, Reports, Trends, and Settings rendered; all eight Sensor Assignment rows retained visible Channel/Terrarium/Label labels; the clean action area remained hidden; zero mutation requests, browser errors, or horizontal overflow occurred. The isolated container was removed. Production V8→V9 migration remains NO-GO pending explicit Owner authorization; V9 controls activation remains separately gated. |
| Production V8→V9 migration | Complete | Authorized live migration executed under release 2.1.23 (`07f60ef`) image digest `sha256:a7d73ba85f27e4715fa04663472848ab04064a87051b0f831f750cbe7ec57ed8`. Pi sender disabled via protected `/etc/terrarium-sensors/sensor-authority.env`; daemon/API healthy zero restarts (local acquisition 46,698→46,706 samples, unacknowledged outbox 2,128→2,144). App stopped and sender-off observed. Production dry-run token `4b170e3d6aa71c93ab6d01ad4642d61067fce9156243f9646ed7415e5c2db4ed`, V8 fingerprint `e25300ae631bc6f289af36f24fa1ec2bb5238d0ff3cb83352d99a7f633f69e05`, preflight 93,659 sensor events, zero unresolved/staged, clean integrity/FKs. Apply and independent forward verification succeeded; retained mode-0600 V8 backup digest `e91c3a28dae3814c35eff82449cf4a79b9612a546b3c1751661a71466ba8876a`. Mode-0600 evidence hashes: dry-run `fb37085d2c58afea860e8d53dbcbf1f26681aa68823bd15cdbe4050ea33b7a63`, apply `0dc7a06261da53e8c6b6a4d5d88d67f6f077b502808861e4e272c394385d5f41`, forward `06dfd32c35fe2545ea8c7459c1699b55feca4f9a0aadc0982eeb61e5911e79a8`. Production started V9 with `SENSOR_ASSIGNMENT_PUBLISH_ENABLED=0` and `SENSOR_ASSIGNMENT_CONTROLS_ENABLED=0`; live controls-off audit exited 0 with no findings, clean fingerprint/integrity/FKs, 12 series/reservations/memberships (8 active/4 retired), exact eight-scope parity, fresh Pi acquisition, sender off. Exact-image isolated V9 browser proof: Reports/Trends/Settings visible; controls-off message; eight logical names; refresh visible; zero mutation controls/requests, zero browser errors/overflow; fixture removed. Sender restored to 1 (both Pi services healthy zero restarts); fresh samples reached 46,714, canonical V9 events advanced 93,659→93,691, unacknowledged outbox drained 2,144→2,128 known historical floor, zero terminal faults. Final live V9 audit exited 0: sender on, app healthy zero restarts, schema V9, controls/publication off, exact parity, fresh telemetry, zero unresolved/staged, clean integrity/FKs. Private root `/tmp/opencode/v9-production-20260831` and backups/evidence are mode 0700; artifacts and env backups mode 0600 (pre-V9 app env backup hash `c4d49016f4c5e8160f1da7ec49b643dd2405339ebc15f897529a1082e8e4c7c8`, Pi env backup hash `7bf46d393ba7119f050f6c26d9ab8840126d4fef83f7621cdba31099023bfd6f`, current `.env` hash `3cee460620f577f2a68d075f99b37630d32c6a95a5b20907b3ed6b34698d1653`). Production is live V9 controls-off with sender on and healthy; V9 publication and assignment controls remain separately Owner-gated. |
| V9 assignment controls activation | Complete | Owner-authorized V9 publication and controls activated after production migration. Pre-activation baseline had requests 1, operations 1, state events 5, publications 1, receipts 1, zero unresolved/staged with sender and config sync on across eight scopes. Enabled `SENSOR_ASSIGNMENT_PUBLISH_ENABLED=1` first (`SENSOR_ASSIGNMENT_CONTROLS_ENABLED=0`); atomic env hash `8e21aa11f13b35a9f5927ffb235c29acb35742dc6a33c49195d460397fd61ac2`, strict Compose render hash `9126301c0ce4b1dab9c9472490079a383d80b9a852ce3e6125e6787a9d12d8f7`; app restarted healthy with zero restarts; V9 operational audit passed with exact parity, fresh telemetry, clean fingerprint/integrity/FKs, and all assignment ledger counts unchanged. Then enabled `SENSOR_ASSIGNMENT_CONTROLS_ENABLED=1`; current env hash `fb064e7210fd5a878e96953535591c3a126912bdda86267f6367df3a1499da12`, strict Compose render hash `5f7f25fac412f2137ac21fb037974e30e7b4e5bdf07d1477e05e41f853dc72c6`; app restarted healthy with zero restarts. Final `--expected-schema v9 --expect-phase-e` audit exited 0 with no findings, exact eight-scope parity, fresh telemetry, sender/config sync/publication/controls on, clean V9 fingerprint/integrity/FKs, 12 logical series/reservations/memberships, zero unresolved/staged. Assignment ledger remained exactly 1 request, 1 committed operation, 5 state events, 1 publication, 1 receipt (activation itself submitted no assignment). Exact-image isolated controls-on browser proof showed headers logical=available/controls=enabled, four active Gaia names, and eight visible controls for each of Rename, Reassign, Change connection, Move, Remove across the installation; zero mutation requests, browser errors, or horizontal overflow; fixture removed. Production currently runs 2.1.23 revision `07f60ef` digest `sha256:a7d73ba85f27e4715fa04663472848ab04064a87051b0f831f750cbe7ec57ed8` on V9, healthy with zero restarts. Future actual assignment changes require explicit Owner operation; no assignment change was submitted. |
| V9 UI and chart tick corrections | Complete - Merged PR #574 (`ff3b45f`) and deployed in 2.1.24 | Release 2.1.24 published to both GHCR namespaces at multi-arch index digest `sha256:67c365775bf83a6c60d94d68f6033b748dc144b91e89d238a96c1905a5ffd78c` (amd64 child `sha256:a3e7ae7743e767c3c1a127a2b1d7c2099fbd83562906b68ff9f0926283d0856f`, arm64 child `sha256:3eb2fb5e9fb1c439d362848af230d4a6e38c858cff56befdd59ebd938dc87f9b`, revision `ff3b45f2ce7b3023dd3fd9341cf7447f00ccd849`); metadata and non-publishing rehearsal verified. Deployed app-only while preserving V9 and sender/sync/publication/controls on. Current env hash `f3d656f731f16b582ab5b5ab613878222ad286460b8200d4e960b7d2b78392fd`; Compose render hash `6af77a3c438ac849775472505e8f1fd5d622161416f725d4ab69a55145905faa`. Retained mode-0600 2.1.23 pre-update env backup hash `fb064e7210fd5a878e96953535591c3a126912bdda86267f6367df3a1499da12`. Live 2.1.24 healthy zero restarts, schema V9, exact eight-scope parity, sender/sync/publication/controls enabled, clean integrity/FKs, 12 series/reservations/memberships, zero unresolved/staged; assignment ledger unchanged at 1 request/1 committed operation/5 state events/1 publication/1 receipt; no assignment submitted. Exact-image isolated browser proof on 2.1.24: eight visible Purpose rows (e.g. `Purpose: Terrarium room`, `Purpose: Gaia Forest Floor`, `Purpose: Gaia Bask`), final data label and rendered tick both `23:00`, final bucket mean 23.06°C (8 samples), zero mutation requests and browser errors; fixture removed. |
| Draft DOM identity loss hotfix | Complete - Merged PR #577 (`6e7c9c7`) and deployed in 2.1.25 | Live 2.1.24 regression: navigating to Rename/Reassign or connection review then clicking Back serialized rows via `readDraftRowsFromDom` but dropped `seriesId`/`name`/`purpose`/`nameVersion`, causing false 'Logical identity unavailable' and disappearing actions (confirmed client-only; page refresh restored server state). Hotfix preserves all metadata attributes on roundtrip and does not invent IDs for genuinely identity-less rows. Oracle review attempts 1–2 additionally identified focus and stale-lifecycle risks; remediation focuses review confirmation, invalidates map/legacy-scan completions after reinitialization, resets cross-node state, and prevents an in-flight clearance response from mutating a fresh lifecycle. Final evidence: 50 focused lifecycle/assignment tests, 205 sensor frontend tests, eight desktop/mobile browser tests including Rename→Back zero mutation, bundle 549,885/549,888 bytes, full `npm run ci:all`, and Oracle Gate 1 approval. Merged as PR #577 (`6e7c9c7`; merge `b9c556e`). Release 2.1.25 was rehearsed, published, deployed, and verified at exact revision `b9c556e12a10f60f42e6601cd058e8eb4d2abf9f`; details are in the milestone ledger below. Production is healthy on 2.1.25 with schema V9 and controls enabled. |
| Daily report legacy string compatibility | Complete - Merged PR #580 (`9dde6ba`) and deployed in 2.1.26 | Post-2.1.25 logs exposed an inherited compiler incompatibility: legacy rows store `observation` and `insect_activity` as strings, while the report compiler expected dictionaries. Seven of eight initially observed string-valued `observation` rows predated 2.1.25, and no report/compiler source changed in the sensor hotfix. The bounded read-time correction treats active-context legacy observation strings as generic prose only after existing safety validation with explicit empty evidence, treats non-dictionary insect activity as no structured CUC evidence, and removes string observation prose from non-active historical row contexts so it cannot be attributed to a current resident. It never rewrites JSONL; malformed JSON remains fail-closed and structured rows retain existing behavior. Focused unit plus real Node→staging→Python process evidence passes 24 tests. A refreshed private production-shaped copy of all 12 affected-day rows compiled successfully in `--dry-run` mode; the copied and live JSONL SHA-256 remained identical, no report artifact was written, and the private proof copy was removed. Full `npm run ci:all` passed and independent security re-review approved the corrected row-context boundary. PR #580 merged as `9dde6ba` (merge `67e919b`). Release 2.1.26 was rehearsed, published, deployed, and verified at exact revision `67e919b5217c5f3de08662238bfa40cf64911778`; details are in the milestone ledger below. Production is healthy on 2.1.26. |
| Release 2.1.27 app-only V10 deployment | Complete | Merged PR #583 (`2303046`) / PR #584 (`2f190cb`), deployed release 2.1.27 at multi-arch index digest `sha256:667cac12626736f9d2bddc3d1559d5c6371c895a6bb51fef3872a0acd1956ec0` on V9 with dormant V10 backend and Manage UI. |
| Release 2.1.28 visual alignment | Complete | Merged PR #586 (`d2e5fac`) / PR #587 (`c63e0e4`), deployed release 2.1.28 at multi-arch index digest `sha256:19071b63ffb23578e6570a4132a9448e0d12b585bc7f0c040ef5537d7b977cad` on V9 with Picasso Manage design-system alignment. |
| Release 2.1.29 controls polish | Complete | Merged PR #590 (`2f7f4b4`) / PR #591 (`57c1eba`), deployed release 2.1.29 at multi-arch index digest `sha256:c08742e6ea5b6dce1d4812aac72e7141bfe4a293b47c99e2d85823fd10a48c3f` on V9 with chevron controls and quality governance. |
| Durable V9→V10 production procedure | Complete - procedure documented, audit gate verified, and Owner-authorized | Durable production runbook section 12 freezes the exact 2.1.29 digest `sha256:c08742e6ea5b6dce1d4812aac72e7141bfe4a293b47c99e2d85823fd10a48c3f` (`2f7f4b4`), UID/GID 10001:10001, `--network none --read-only`, private evidence, SQLite Backup API rehearsal, sender-off/app-stop quiescence, unique timestamped backup apply, forward verification, Purpose-off startup, serial capability restoration, and forward-only recovery. The executable `--expect-v10-controls-off` audit requires healthy zero-restart V10, Purpose/publication/controls off, server history, sender-off Pi continuity, exact parity/timestamp ordering, clean schema/integrity/FKs, zero unresolved/staged/Purpose ledgers, and every series at `purpose_version=1`; 18 focused tests and the full `npm run ci:all` gate passed. Owner authorization for migration and subsequent Purpose activation after verified V10 was recorded, and Oracle approved the corrected live plan with no blockers. |
| Production-shaped V9→V10 rehearsal | Complete - independently approved | Exact release 2.1.29 image and a coherent SQLite Backup API snapshot of production V9 produced token `2638cfe782d832332283ae86c0c711b3cc994422026a4ac6ed7fffa025a55930` and backup hash `7701f9aae61d7983416b6dd35585e836423159e80c5219537a1db74ffadcd7fd`. Dry-run, private apply, and forward verification passed with V9 roots/counts preserved, V10 integrity/FKs clean, 12 series (8 active/4 retired), 12 memberships/reservations, every Purpose version 1, and empty Purpose/import ledgers. The isolated exact-image V10-off app ran as 10001:10001 on MTU 1280, healthy with zero restarts; map was 1 node/8 probes, V1/V2 had 12-series prefix parity, and the disabled Purpose header was exact. Settings rendered eight active read-only rows with visible Purpose values, no Manage/Edit Purpose controls, no alerts or browser errors, and no mutation ledger changes. The live Pi sender intentionally remained on during this non-mutating rehearsal, so the strict controls-off audit failed only with `V10_CONTROLS_OFF_NOT_READY`; app/authority/Pi/parity/timestamps/MTU/Purpose evidence was otherwise clean. Disposable runtime resources were removed; private mode-0600 evidence and databases are retained. Oracle subsequently approved the production migration plan with no blockers. |
| Production V9→V10 migration and Purpose activation | Complete | Release 2.1.29 migrated production under the approved offline sequence. Live V9 audit hash `9d975dd20460069aacf5f5fc61225d211c2cffa3611d65ade8f1246eba7b7326` passed. Pi sender-off continuity proved samples `48,632→48,640`, unacknowledged outbox `2,128→2,144`, advancing timestamps/config sync, healthy heaters, and zero terminal or hard-cap faults. App stop and quiescence proved no read-write authority mount or process and zero coordinator/unresolved/staged state. The final live token was `67d72b3c1ac57d50d0dc403cb6a6a7642c5c3d7c83f1a84a2baf72cc626a5e28` over 97,515 events; dry-run/apply/forward report hashes were `67311242e4984ae845981c9824cdcdae21ff8c33efa830fb0e6b32589d8bf1a2`, `2ca4d5d3b2b244622c2030084941ce850f60b2c663d83ec0565da55456b6e41a`, and `517af4a2dce0f401a83fe56ffe4969bb7af99e52002b42d537f434a3cb74d8f4`. Retained mode-0600 V9 backup hash is `a16332156185511d88f17f6811984e1e3b26954415ad95970ae950a775cf24a2`. V10 started with all mutations off; strict audit hash `f47e2e3dc10b114bcd97dc220fb3d2d07d3d22a3271d2db7368a2c424691d651` passed. Sender restoration drained `2,144→2,128`, acknowledgments advanced `44,816→44,848`, samples reached 48,648, and V10 events advanced `97,515→97,547` with zero faults. Publication and controls were restored serially; audit hashes `322a807acaee386b14a9c36791bf43322df0af62e3b5fae3f9eddce051949218` and `11b6e6d23dc0674276b1125ee164d98547af74895db65d5d7732bb438ee22387` passed. After the verified V10-off checkpoint, the separately authorized Purpose flag was enabled. Final audit hash `4ba5d34ec388a061c1981c0b141f07baf318e8ec5d74363fcddc6ac6b62aefd0` passed with schema V10, sender/sync/publication/controls/Purpose on, exact eight-scope parity, 12 series/reservations/memberships, every Purpose version 1, empty Purpose/import ledgers, and unchanged assignment ledger (1 request, 1 committed operation, 5 state events, 1 publication, 1 receipt). Exact-image non-mutating proof showed `X-Sensor-Purpose-Edit: enabled`, eight active rows, visible Edit purpose, and zero mutation requests/browser errors. Final environment hash is `6485bd74d877978f12fa04d5f4c1795f2aabc0627c1171a55f1415bbfb3a65da`; Compose render hash is `b54cafa560cf1bd9027a7bfeb990282d99a21b36c2bc256a7c74cd51a4bea2fb`. App and Pi services are healthy with zero restarts; recovery is forward-only. |

### Current canary handoff (2026-08-08; historical and superseded)

The PR5b one-scope production canary is complete. Production V7→V8 migration completed forward-only
with final preflight hash `cc4a3ed...` and postflight hash `60107bbb...`; the retained V7 backup
remained mode `0600`. The operation is recorded only as `e30e...`, scoped to ambient/Terrarium room,
and advanced `requested → published → acknowledged → switched → committed`. The old gen-2/fence-2
identity was retired; the new generation UUID is intentionally omitted and fence 3 is active.

Closing evidence recorded `server_max=final=416`. The pre-migration 384 identities/hash root
`eb1bb...` was preserved exactly with zero mismatches; the 32-event closing tail was sequences
385–416 and the final old count/root was `416`/`544dc...`. At least twelve new reading events
(sequences 1–12)
were acknowledged. Server, Pi integrity, and foreign-key checks were clean. No new faults occurred
(the 22 observed faults predate restoration); hostile-ACK, hard-cap, and capture faults were absent.
App/Pi services, acquisition, local history, and heaters were healthy.

The canary handoff is complete and superseded by activated Phase E. Receipt/commit recovery
completed, then one disabled reconciliation replay returned idle. Remediation is merged through PR #478: #475 WAL header
(`93b5cb1`), #476 pacing (`a1733ef`), #477 canonical order (`d1a8728`), and #478 64 KiB ACK limit
(`30d6eba`). The Owner chose to finish the canary safely before activating Phase E routine
assignment parity. Assignment changes still require explicit Owner confirmation. BW-03, PR6a,
Gate6b, retention, and GC remain unauthorized.

### BW-07 deployment hardening: preserve Pi-local history

The daemon now keeps writing Pi-local sensor samples and heater markers when provisioning,
revision validation, or outbox capacity blocks canonical capture. Durable capture-fault and
local-storage gap records make omitted lineage explicit; ordinary outbox failures retain
reservations while the local write is retried independently. This preserves PR2a/PR1c rollback
postures and heater safety.

PR1b constructs exactly one `createSensorAuthorityService` in
`lib/server-wiring/sensor-authority-group.js` and injects that instance into the machine-auth
routes. Exactly two POST routes are mounted at `/api/node/v1/sensor-batches` and
`/api/node/v1/credentials/proof`, before CORS and every browser middleware. They accept only
authenticated signed requests, with durable credential-scoped nonce replay state.

The credential lifecycle supports one active and one pending credential per node: the pending
credential is proof-gated before activation, and Owner control can revoke or abort it. *(PR1b
historical note: at merge the batch route committed zero telemetry pending PR2b's signed ACK.
PR2b is now merged as PR #419; authenticated ingest and signed ACK are active in dual-running.
The Pi remains read-authoritative until PR4.)*

### BW-07 remaining work and handoff (historical PR1b snapshot)

*(Historical note: This section records the early PR1b/PR2b handoff state. BW-07 read,
logical-configuration, and Purpose authority have since become operational on schema V10
(migrated in 2.1.29; evidence through 2.1.36); PR6a, Gate6b, and PR6c remain paused — see the
milestone ledger and the Portfolio reconciliation section).*

PR1b is implemented. Its two exact POST routes are isolated from browser authority: they emit no
CORS headers and never accept a session or cookie as authority. Disabled or dormant routes, and
maintenance, return retryable `503`. The proof route implements the credential lifecycle, while
the batch route authenticates and fully validates. *(At PR1b merge: committed no telemetry
pending PR2b's signed ACK. PR2b is now merged; ingest commits telemetry.)*

Binding constraints carried from review into that work:

- Routes must release ingest admission in a `finally` across every exit path — success, rejection,
  timeout, and client disconnect — or a leaked admission wedges maintenance until restart.
- Composition must construct exactly **one** sensor-authority service and inject it everywhere; a
  second instance would keep its own drain counter and silently defeat the drain guarantee.
- The route adapter, not the signed-request module, must enforce POST-only; the module pins only
  the signed `method` field.
- `req.headers` must be passed through as Node normalizes them (lowercased); a reconstructed
  arbitrary-case object would bypass the exact `X-TT-*` allowlist.
- The owner-approved PR1b route contract mounts/authenticates the batch route *(committed zero
  telemetry until PR2b's signed ACK; PR2b is now merged and ingest is active)*; disabled or
  dormant exact node routes return retryable `503` without CORS, and maintenance blocks every
  node route with retryable `503`.
- The owner-approved PR1b limits are a 30-second body timeout, 60 ingest requests per minute per
  credential and node, 10 proof requests per 15 minutes per credential and node, and a 30-second
  proof challenge TTL. Each node has one active and one pending credential; only active initiates
  proof, authenticated semantic failures consume the nonce, and machine identifiers are URL-safe
  ASCII `[A-Za-z0-9_-]` with a maximum length of 64.

Execution guidance that materially affected this session: land BW-07 in **small independently
reviewable units**. Every attempt that spanned the whole auth contract in one change produced an
untested sketch; every bounded unit passed review and merged. Verify delegated work against
contract behavior rather than coverage percentage — several rejected attempts reported 100%
coverage while accepting contract-invalid telemetry.

**Current merged summary (contrast with the historical PR1b narrative above):**

- **Merged state:** BW-00, BW-01, BW-02, and BW-03 are complete. BW-00 is PR #208, BW-01 is
  PR #215, and BW-02 is PR #220 on `master`; BW-03 selective manifest v2 merged as PR #859
  (`e63c84cb`) and is deployed in Gaia 3.10.0.
- **BW-00:** Merged after rebasing its v1 export/restore characterization and future v2 fidelity
  requirements onto the Amora handoff. It changes no production behavior.
- **BW-01:** Merged after rebasing onto the current Amora foundation. It adds bounded-memory,
  file-backed export jobs using private immutable staging; staging-writer failures explicitly
  destroy the source readable so source descriptors cannot leak across failed jobs.
- **BW-02:** Merged as PR #220 after a serial rebase onto BW-01. It adds upload-once restore
  jobs, immutable hash binding, mandatory preview, one explicit confirmation, durable private
  staging, a lock/journal, restart recovery, and TTL cleanup.
- **BW-03:** Delivered selective category/terrarium export (manifest v2) with an exact JSONL
  transformer, explicit exclusion reasons, keeper-uploaded photo selection, and a safe v1/v2
  reader; the archive is not encrypted. Deployed app-only in Gaia 3.10.0.
- **Later scope:** BW-04 through BW-10 runtime work has not started except BW-07. Encryption,
  schedules, destinations, storage UI, raw-media restic recovery, and first-run restore do not
  exist yet. BW-07 server authority is operational on schema V10 for read, logical configuration,
  and Purpose authority (migration in 2.1.29; evidence through 2.1.36). Following BW-03 delivery,
  the Owner explicitly resumed BW-07 PR6a logical backup/restore and Gate6b independent scratch
  recovery proof as a default-off isolated capability, with private read-only Backup API rehearsal
  and dedicated `./data/sensor-recovery` mount. Gate 0 technical direction is approved;
   the candidate implements and tests the isolated scope described in the current checkpoint.
   Integrated release gates and final approval are still required before merge or deployment.
   PR6c retention/GC and live Pi activation
  remain deferred, and future scope (BW-04 through BW-06, BW-08 through BW-10) is paused pending
  owner direction.

PRs #208 -> #215 -> #220 merged serially with final-SHA local CI and automatic post-merge
`master` CI between milestones. BW-03 was subsequently authorized and delivered as PR #859
(`e63c84cb`) in Gaia 3.10.0. On 2026-10-03, the Owner resumed BW-07 PR6a/Gate6b isolated recovery;
all other remaining future expansion milestones remain paused pending further authorization.

## Problem and proposed approach

*(Original historical baseline — pre-BW-01/BW-02/BW-03. This problem statement was written during
initial Amora 2.0 planning. Its whole-archive-in-memory buffering, independently re-uploaded
dry-run and apply, and all-or-nothing no-selection claims describe the original v1 implementation,
not current state. BW-01/BW-02 landed file-backed streaming and upload-once restore jobs, and BW-03
landed selective manifest v2; see the
[Remaining milestone assessment](#remaining-milestone-assessment-2026-10-04) for current truth.)*

The current backup/restore implementation (`lib/backup-export.js`, `lib/restore-preview.js`,
`routes/backup.js`, `lib/services/backup.js`, `lib/archive-helper.js`) proved the safe archive
primitives — atomic registry/manifest writes, auth-path exclusion, symlink/zip-slip/size/count
limits, checksum verification, additive-by-default restore, and explicit overwrite with
role-conflict blocking. It does not yet scale to real installation sizes or disaster-recovery
needs:

- Export and restore buffer the **whole archive in memory**; restore additionally caps uploads at
  512 MB and requires dry-run and apply to each re-upload the archive independently.
- There is **no category or terrarium selection** — an export is all-or-nothing, and CV/AI
  observation content is interleaved with the rest of the append-only JSONL rather than
  separable.
- **Raw fixed-camera frames** under `TIMELAPSE_DIR/YYYY/MM/DD/` are explicitly out of portable
  backup scope (`docs/backup-restore-semantics.md`) and can grow by tens or hundreds of GB per
  camera-year; a monolithic ZIP cannot carry that data.
- **Historical current-state fact:** the sensor hub (`sensors/sensor_api.py`,
  `sensors/sensor_daemon.py`, `sensors/sensor_config.py`) has no snapshot/import API and its current
  Pi-authoritative SQLite history has no retention policy. This is not an active API requirement;
  PR0 supersedes it with server-authority migration while retaining `(terrarium, label)` identity.
- Backups have **no encryption**, no configurable destination beyond browser download, no
  schedule, and no storage/retention visibility.

Blue Whale's approach is incremental and format-versioned rather than a rewrite: freeze current
behavior in fixtures first (BW-00), then land file-backed streaming primitives (BW-01/BW-02)
before any selective-category, encryption, destination, or UI work depends on them. Raw-media
backup is deliberately a **separate incremental repository** (restic-first), not an extension of
the portable ZIP, because its growth and recovery semantics differ fundamentally from
identity/config/observation data. The superseded Pi snapshot/import proposal is historical only;
the active BW-07 contract is the server-authority train in the feature contract, with Python and
Node ownership boundaries preserved.

## Confirmed product decisions

These decisions were approved during Amora 2.0 planning and are binding on every Blue Whale
milestone. A milestone that needs to deviate from one of these must record the deviation and
rationale in the [decision log](#decision-log) before proceeding, not silently drift.

| Area | Decision |
| --- | --- |
| Program relationship | Blue Whale is a subordinate project under Amora 2.0; Amora 2.0 tracks the shared Stage 3 (migrator beta) gate and links here for scope, decisions, milestones, and evidence. |
| Default schedule | No backup schedule is enabled by default. Onboarding asks the keeper to choose a schedule or explicitly defer — there is no silent default cadence. |
| Automatic deletion | Never automatic. Any retention/deletion policy is explicit opt-in, dry-run/previewed, category-scoped, and logged. This applies to portable-backup retention, raw-media restic `forget`/`prune`, and sensor-history retention alike. |
| Generated media | Generated timelapse video is excluded from both the portable archive and the raw-media repository; it is always regenerated locally after restore, per the existing timelapse-rewrite freeze. |
| Raw media separation | Raw fixed-camera source frames are never included in the portable ZIP. They are backed up through a dedicated incremental repository (restic-first) and restored to a scratch path for keeper-controlled merge, never a direct overwrite of live camera storage. |
| Branding identity | Mugshot (uploaded terrarium icon images) is core terrarium identity, not an optional add-on. Blue Whale's core-media classification work in the data taxonomy must leave room for Mugshot's icon category and never file it under "generated" or "disposable" media. |
| Object storage | Deferred. Only browser download and a configured local/NAS filesystem mount ship initially; S3-compatible storage is a recorded [follow-up](#high-need-deferred-follow-ups) behind a destination interface, not a BW-05 requirement. |
| Terrarium remapping | Deferred. Restore always preserves the archived terrarium id; remapping one terrarium's data onto a different id during restore is a recorded follow-up, not in scope for BW-00 through BW-10. |
| CV/AI schema split | Deferred to a joint Blue Whale/Mind Eye follow-up. Observation JSONL categories in the v2 manifest are additive filters over the existing schema, not a new persisted schema. |
| Sensor channel identity | Sensor history, calibration, and reference metadata are always keyed by `(terrarium, label)`. Restored or imported channel-map metadata is reference-only and is never automatically applied to new hardware. |
| Encryption scope | AES (not ZipCrypto) is the only supported encrypted-ZIP mode. ZipCrypto is explicitly rejected regardless of convenience, because it is not a real confidentiality guarantee. |

## Requirement refinements from implementation

| Original need | Binding interpretation after BW-00 through BW-03 |
| --- | --- |
| Support large backup files | Exports and restore uploads stream to private disk staging; they are not retained as whole-archive memory buffers. Existing archive safety limits remain until a separately reviewed format change. |
| Dry-run before restore | Preview is mandatory and server-derived from the staged archive. Apply re-runs preview rather than trusting client preview data. |
| One restore confirmation | The archive uploads once. Apply requires one explicit confirmation bound to the staged file's immutable SHA-256, so confirmation cannot authorize different bytes. |
| Preserve current users | V1's blank-line removal and final-newline addition are frozen as compatibility evidence, not silently changed. Manifest v2 preserves retained blank/malformed/untouched lines and final-newline state exactly; this is implemented and deployed in BW-03 (Gaia 3.10.0). |
| Select backup contents | Delivered by BW-03: category and terrarium selection with exact scope, explicit exclusion reasons, and a safe v1/v2 reader; deployed in Gaia 3.10.0. |
| Back up photos and large camera history | Keeper-uploaded photos are now a delivered selectable portable category in BW-03. Raw fixed-camera frames remain outside the portable ZIP and use the separate BW-08 incremental-media path, which is not implemented. |
| Start from backup during setup | Still absent and owned by BW-09. BW-02/BW-03 supply the upload/preview/apply and selective-v2 contract but there is no first-run onboarding restore UI (`public/app/features/core/onboarding.js`). |
| Safe interrupted restore | Each durable record is private and atomic; the restore-wide lock and per-file journal survive restart. A resumed apply uses the same id/hash/mode and immutable staged bytes. |

## Current-state evidence

*(Original historical baseline — pre-BW-01/BW-02/BW-03. These findings anchored the original
milestone ledger. The whole-memory export/restore buffering, independently re-uploaded dry-run and
apply, and no category or terrarium selection described below were the pre-BW-01/BW-02/BW-03 state;
BW-01/BW-02/BW-03 superseded them. Line counts are point-in-time evidence for sequencing and should
be re-checked, not treated as a frozen contract. See the
[Remaining milestone assessment](#remaining-milestone-assessment-2026-10-04) for current state.)*

Findings below anchor the milestone ledger in what exists today, not assumption. Line counts are
point-in-time evidence for sequencing and should be re-checked, not treated as a frozen contract.

1. `lib/backup-export.js` (288 lines) builds the export manifest, reads each selected source file
   into a `Buffer`, then calls `createZipBuffer()` in `lib/archive-helper.js` (492 lines). The
   archive helper already implements the shared `archiver`/`yauzl` symlink, zip-slip, and
   size/count-limit primitives referenced in [`project-amora.md`](project-amora.md), but the
   current caller retains every file plus the assembled archive in memory instead of using the
   available streaming/file-path seams.
1. `routes/backup.js` (519 lines) hosts `GET /api/backup/export`,
   `POST /api/backup/restore/dry-run`, and `POST /api/backup/restore/apply`. Dry-run and apply
   each independently accept a multipart archive upload (`parseRestoreArchiveUpload`) with a
   512 MB limit; there is no shared "upload once, preview, then apply against the same immutable
   staged file" contract yet.
1. `lib/restore-preview.js` (203 lines) implements `buildRestorePreview()`, manifest/version
   validation, checksum verification, Room Reference change detection, and
   `assertRestoreManifestPathAllowed()` reserved-root rejection. This is the safe-reader contract
   BW-01/BW-02 must extend, not replace.
1. `lib/auth-data-protection.js` (66 lines) is the single source of truth for auth/secret-path
   exclusion (`setup-token.txt`, `safety-acceptance.json`, `onboarding-checklist.json`, everything
   under `NOTES_DIR/auth/`, future `auth.db`, interim `local-auth.json`). Blue Whale must continue
   to route every export/restore/backup-key path through this module rather than duplicating an
   exclusion list.
1. `lib/source-ownership.js` (285 lines) maintains `APPROVED_PLATFORM_EXECUTABLES` and per-target
   `classification` metadata for every live child-process target. A restic subprocess wrapper
   (BW-08) must be added to this classification, not invoked as an unclassified process call, per
   [`docs/operations/source-ownership.md`](../operations/source-ownership.md).
1. `docs/backup-restore-semantics.md` freezes auth exclusion, Room Reference merge behavior,
   sensor-hub write buffering during restore, legacy-path correction limited to known JSON string
   value fields, the timelapse no-rewrite rule, and the pending-candidate JSONL drop rule for
   export. Every rule there remains binding; Blue Whale's v2 manifest and streaming work extend it
   with category/terrarium selection and file-backed jobs.
1. `backupContentForFile()` in `lib/backup-export.js` currently removes blank lines while dropping
   candidate-tier sighting rows. BW-00 must characterize this discrepancy explicitly; manifest v2
   filtering preserves every retained blank/malformed/untouched line and the source file remains
   byte-for-byte unchanged.
1. No `restic` reference exists anywhere in the repository today (`lib/`, `scripts/`, `Dockerfile`,
   `docker-compose.yml`). BW-08 is a genuine new-dependency spike, not an integration of existing
   tooling.
1. `sensors/sensor_api.py` (273 lines), `sensors/sensor_daemon.py` (378 lines), and
   `sensors/sensor_config.py` (67 lines) expose the current FastAPI sensor hub and daemon. The
   older snapshot/export or dry-run import proposal is not implemented and is superseded by the
   BW-07 server-authority API contract.
1. The frontend sensor-assignment module already encodes the `(terrarium, label)` identity
   contract (`docs/frontend-architecture.md` → "Sensor history identity"): history-reuse warnings
   compare normalized `(terrarium, label)` pairs, and purge targets come only from confirmed
   hub-reported conflicts. BW-07 preserves this identity model end-to-end; assignment-time purge
   and hub-authoritative import are not active requirements.
1. `TIMELAPSE_DIR` (`server.js`) resolves the canonical `TIMELAPSE_DIR/YYYY/MM/DD/` raw-frame tree
   that BW-08 targets; it is independent of Project Silly Eye's camera-ingestion work, so raw-media
   backup does not block on Silly Eye landing first.

## Data taxonomy

This table is the authoritative classification for what belongs in the portable ZIP, in the
incremental raw-media repository, or in neither. It resolves the [high-need
deferred](#high-need-deferred-follow-ups) CV/AI schema split by treating "observations &
analysis" as one indivisible optional category for now — splitting it further is out of scope
until Mind Eye's protocol stabilizes and a real user need is shown.

| Category | Portable ZIP | Incremental media repository | Restore behavior |
| --- | --- | --- | --- |
| Selected terrarium identity/config/baseline/care/branding (including resident reference/profile media and Mugshot icon media) | Always for selected terrarium | No | Additive or explicit overwrite |
| Observations & analysis | Optional indivisible category | No | Preserve untouched/blank/unparseable lines exactly; omit only policy-defined candidate rows (see [`docs/backup-restore-semantics.md`](../backup-restore-semantics.md) pending-candidate drop rule) |
| Reports | Optional | No | Restore files and lineage; no regeneration during restore |
| Keeper observation/photo uploads | Optional portable media category | No | Restore scoped files and references |
| Sensor history/calibration/reference metadata | Optional | No | Restore logical server history via BW-07 PR6a; channel metadata remains reference-only |
| Raw fixed-camera frames and ingestion provenance | No | Yes, restic-first | Restore to scratch, verify, then keeper-controlled merge |
| Generated timelapse video | No | No | Regenerate after restore |
| Auth, setup tokens, backup keys, SMTP/provider credentials | Never | Never | Refuse inclusion and overwrite (`lib/auth-data-protection.js`) |
| Demo workspaces and live service state | Never | Never | Recreate locally; never import |

## Portable archive/restore architecture

- Introduce a backup manifest **v2** while retaining read support for **v1** in the same safe
  reader (`lib/restore-preview.js`'s successor). A v1 archive must still restore correctly; v2 is
  additive, not a breaking migration.
- Use a dedicated bind-mounted staging directory outside `NOTES_DIR` for export/restore work
  files, so staging churn never lives inside the directory that backup itself protects.
- Hash unchanged files with streams. For candidate-filtered JSONL, create a staging transform
  while hashing so source files are **never rewritten or fully buffered** — this is required to
  keep the append-only JSONL contract in [`AGENTS.md`](../../AGENTS.md) intact under selective
  export.
- Candidate filtering must preserve original line endings, blank lines, malformed lines, unrelated
  fields, and final-newline state for **every retained line**, matching the existing legacy-path
  correction discipline in `docs/backup-restore-semantics.md`.
- Export jobs write an atomic temporary file, then rename to ready. Job state stores
  path/hash/size, **never a whole archive buffer** — this replaces the current
  `backupExportJobs`-adjacent in-memory approach with a bounded-memory contract. Any change here
  must keep threading the existing `backupExportJobs` Map singleton described in
  [`docs/backend-architecture.md`](../backend-architecture.md) ("Stateful singletons") rather than
  forking a second job-state store.
- Downloads use file streams and bounded TTL cleanup.
- Restore upload occurs **once** into a mode-restricted staged file — this replaces today's
  independent dry-run and apply uploads.
- Durable restore-job metadata records id, hash, size, owner, created/expiry time, preview state,
  mode, and a transaction journal.
- Preview verifies format, checksums, categories, paths, symlinks, encryption, entry/total limits,
  conflicts, disk requirements, sensor actions, and exclusions.
- Apply requires the preview id and hash, re-runs server-side preview against the same immutable
  staged file, then requires exactly one user confirmation — this closes the current gap where
  dry-run and apply can silently diverge because they parse independently uploaded archives.
- Additive remains the default. Overwrite is explicit. Identity/role conflicts hard-block.
  Terrarium remapping is deferred (see [decisions](#confirmed-product-decisions)).
- Lock writes for affected terrariums and the registry during apply.
- Stage each replacement before atomic rename, write the registry last, and keep a durable journal
  so an interrupted apply resumes or reports a partial state without corrupting a file.
- Handle `ENOSPC`, wrong password/key, checksum mismatch, stale job, process restart, symlink,
  traversal, zip bomb, and weak encryption as distinct, visible failures — not a generic 500.

## Encryption and key management

- Spike `@zip.js/zip.js` as the primary symmetric streaming AES-256 reader/writer candidate.
- Compare against `archiver-zip-encrypted` for writing plus `zip.js` for reading as a fallback
  combination.
- Use independent 7-Zip create/read interoperability fixtures — do not trust only the chosen
  library's own round trip.
- Reject any candidate that uses ZipCrypto, buffers the full archive, exposes passwords through
  process arguments, cannot preserve reviewed archive validation (symlink/zip-slip/size/count
  checks), or lacks arm64 support (arm64 is required for the installer's supported architectures
  per the Amora 2.0 release contract).
- Required interoperability: Terrarium Tracker, 7-Zip, WinZip, and Keka. Document clearly that
  stock Windows Explorer and common `unzip` versions may not support AES ZIP, so keepers are not
  surprised when a double-click extraction fails.
- Disclose in the UI/docs that encrypted ZIP still leaks filenames and central-directory metadata
  — encryption protects content, not the archive's file listing.
- Manual encrypted backup accepts a transient passphrase and **never stores it**.
- Scheduled encrypted backup uses a generated high-entropy key stored in a mode-`0600` protected
  host file that is itself excluded from every archive (never self-referential).
- Enabling scheduled encryption is **blocked** until the keeper exports and acknowledges a
  recovery-key file — an unrecoverable scheduled backup is worse than no backup.
- Key rotation affects only future backups; old recovery keys remain necessary to open old
  archives, and this must be stated plainly wherever rotation is offered.

## Destinations, scheduling, retention, and storage dashboard

- Initial destinations: browser download and a configured local/NAS filesystem mount.
- S3-compatible object storage is a recorded [follow-up](#high-need-deferred-follow-ups) behind a
  destination interface so it can be added later without a rewrite.
- No schedule is enabled by default (see [decisions](#confirmed-product-decisions)). Onboarding
  asks the keeper to choose a schedule preset or explicitly defer.
- Provide schedule presets, but persist the explicit selected policy rather than an implicit
  default.
- Backup destination/schedule/retention settings are installation-local operational state and are
  **not** activated by restore — restoring an archive must never silently start scheduling backups
  on the restored install.
- Show last success, last integrity check, next run, archive size, encryption/key state, and
  failure in the storage dashboard.
- Calculate free space and per-category usage for notes, uploads, sensor cache, raw camera media,
  backup staging, and backup destinations.
- Warn early on low free space. **Never auto-delete by default.**
- Any retention/deletion policy is explicit opt-in, dry-run/previewed, category-scoped, and logged
  — this applies uniformly to portable-backup retention and restic `forget`/`prune`.
- Restore drills use scratch paths and never target current data by default.

## BW-07 server-authority protocol

The old Pi-authoritative snapshot/import design is superseded. The implementation-ready authority,
auth, signed-delivery/ACK, event, outbox, limits, migration, parity, configuration-generation,
logical-recovery, retention, dependency, rollback, and done contracts live in
[`docs/features/blue-whale-bw07-authority.md`](../features/blue-whale-bw07-authority.md). BW-03 is
required only for BW-07 PR6a logical backup/restore; it does not block PR1 through PR5. Current
runtime behavior remains unchanged and Pi-authoritative until PR4.

## Raw-media backup (restic path)

- Evaluate `restic` first, using official multi-architecture binaries or a pinned package —
  no `restic` reference exists in the repository today (see [current-state
  evidence](#current-state-evidence)), so this is a genuine new-dependency spike, not an
  integration.
- Invoke it through an injected subprocess wrapper and `RESTIC_PASSWORD_FILE`, **never** through
  argv, and register the wrapper in `lib/source-ownership.js`'s executable classification per
  [`docs/operations/source-ownership.md`](../operations/source-ownership.md) so the contract test
  does not reject it as an unclassified process call.
- Use a local/NAS restic repository that is separate from the portable ZIPs — raw media is never
  folded into the portable archive format.
- Generate a dedicated restic credential, store it in a mode-`0600` protected host secret, and
  require a separate recovery export before enabling scheduled raw-media backups (mirroring the
  portable-backup recovery-key gate, but as an independent secret).
- Never derive the restic password from the rotatable portable-backup key. Restic credential
  rotation must use `restic key add`/`restic key remove` semantics and must prove the existing
  repository remains recoverable before retiring an old key.
- Prove backup, interrupted-resume, `forget`, `prune`, `check`, and scratch restore on a
  JPEG-heavy, append-mostly fixture that approximates the real `TIMELAPSE_DIR/YYYY/MM/DD/` shape.
- Benchmark memory/CPU on supported small-host hardware (the same class of host the installer
  targets).
- If packaging, resource, or recovery evidence fails, record an rsync/snapshot fallback decision
  in the [decision log](#decision-log) — do not implement custom deduplication as a substitute.
- Raw-media backup targets the existing canonical `TIMELAPSE_DIR/YYYY/MM/DD/` tree and is
  independent of Project Silly Eye. When Silly Eye lands, its ingestion-provenance ledger is
  included as optional metadata, but Blue Whale does not block on it.

## Milestone ledger

Every milestone below records a stable ID, scope, main surfaces, explicit dependency, and a
concrete, testable acceptance statement. No milestone carries a time estimate; sequencing is
dependency- and evidence-driven, matching the Amora 2.0 program tracker convention.

| ID | Status | Milestone | Main surfaces | Depends on | Acceptance |
| --- | --- | --- | --- | --- | --- |
| BW-00 | Merged - PR #208 | Characterization and format freeze | This tracker, v1 backup/restore behavior fixtures, real-shaped JSONL fidelity fixtures | Amora 2.0 planning tracker merged | Current v1 export/restore behavior is captured in fixtures before any refactor; v2 data taxonomy and archive limits are approved and recorded above |
| BW-01 | Complete - PR #215 | File-backed export jobs | `lib/backup-export.js`, new archive/staging helpers, `routes/backup.js` | BW-00; Amora 2.0 backend composition headroom (A2-01) | Large export has bounded memory, immutable staged hashes, atomic ready files, descriptor-bound source containment and cleanup on staging failure, and TTL cleanup; existing `backupExportJobs` singleton is threaded, not forked |
| BW-02 | Complete - PR #220 | Upload-once restore jobs | disk-backed upload service, durable job index, preview/apply routes, restore lock/journal | BW-01 | The same immutable upload hash moves preview -> one confirmation -> apply; process-restart resume is tested |
| BW-03 | Complete — deployed in 3.10.0 | Selective manifest v2 contract freeze and format implementation | category/terrarium filters, exact JSONL transformer, v1/v2 reader | BW-02 | Selected scope is exact; excluded reasons are explicit in the preview; source JSONL files are provably untouched byte-for-byte outside the selected transform; v1/v2 reader preserves byte fidelity |
| BW-04 | Planned | AES ZIP and key management | spike-approved archive adapter, protected key service, recovery-key UI | BW-03; encryption spike decision recorded in the [decision log](#decision-log) | AES round-trips across all required tools (7-Zip, WinZip, Keka, this app); ZipCrypto is rejected in code and docs; lost-key UX is explicit and never silently drops data |
| BW-05 | Planned | Filesystem/NAS destinations and scheduling | destination adapter, scheduler, local policy state, integrity results | BW-04 | Disabled by default; configured runs/retention are explicit and atomic; restoring an archive never activates destination/schedule state |
| BW-06 | Planned | Storage dashboard and retention previews | storage service/routes/UI, `statfs`, category sizing | BW-05 | Free-space/usage is visible per category; no automatic deletion; disk-full preflight blocks an export/apply before it can corrupt partial state |
| BW-07 | Dormant foundation deployed in 3.11.0; production recovery handover open; archive off; PR6c deferred; 19 workpackages planned | Server-authority sensor history and configuration train | Feature contract, tracker, Pi/FastAPI/app surfaces, DLA and R1 recovery surfaces | Routine production operations; assignment changes require Owner confirmation | Server canonical history and logical configuration authority remain fenced and auditable on V10. The 2026-10-06 delivery receipt verified Gaia 3.11.0 from source `60807391` (PR #863), release reservation `983200f5` (PR #864), and host preflight `e63db0c9` (PR #865); PR #867 / `008c6ccb` records the closeout, not the reservation. Mount root `./data/sensor-recovery` was empty with mode `0700`. Recovery archive remains default-off. Fresh-install production handover is future BW-C04; retention/deletion and live activation remain unauthorized. The 19 server-only completion workpackages remain the approved roadmap. |
| BW-07-ops-audit | Complete - PR #485 (`ba95efd`) and UTC hotfix PR #486 (`1f571a5`) | Shared read-only sensor operational audit integration | `audit:sensor-operations`, Pi operational endpoint, source ownership, BW-07 and Pi operational docs | Phase E operational deployment | Oracle approved the Node and Pi boundaries; exact focused coverage and a real V8 DB/WAL/SHM immutability proof passed; full `npm run ci:all` passed. Production audit exited `0` with no findings: exact eight-scope Pi/server parity, fresh readings, zero unresolved operations, Phase E enabled, healthy services, and MTU 1280. |
| BW-07-cleanup | Complete | Retire obsolete Node migration/operator code and instructions | Node migration/import/verifier modules and tests; BW-07 docs | Completed canary and Phase E activation | Removed 4,000+ lines of obsolete Node V7/import/verifier code and tests; runtime checkpoint enforcement and durable evidence remain; Python fault/fence pipeline remains supported. Oracle approved the boundary and full `npm run ci:all` passed with 5,104 Jest tests at exact coverage. |
| BW-07-v9-phase1 | Merged - PR #564 | V8/V9 Sensor Assignment UI readiness and projection contract | Sensor Assignment UI, domain, tests, docs | BW-07 Phase E operational baseline; PR #538, PR #545 | V8/V9-ready Settings requires persistent semantic labels, Redline validation, unique repeated actions, preserved review edits, exact fail-closed capability metadata, runtime desktop/mobile evidence, and truthful V9 projection-only controls-off state. Gate 1 approved and merged via PR #564. |
| BW-07-v9-phase2 | Merged - PR #565 (`4dc5b6b`) | Production-safe V8→V9 sensor authority migration operator | `scripts/sensor-authority-migration-v9-lib.js`, `scripts/migrate-sensor-authority-v9.js`, V8/V9 audit, tests, runbook | Phase 1 (PR #564), schema V9 (PR #538), V8 compatibility hotfix (PR #545) | Merged after complete gates, final security approval, and the Owner-authorized exceptional Oracle finalization review. The operator is dry-run by default, backup/token bound, bounded, forward-verifiable, and immutable-image operated. Phase 3 rehearsal and live migration remain separately gated. |
| BW-07-v9-audit-snapshot | Merged - PR #566 (`07f60ef`) | Make coherent V8/V9 audit snapshots bounded on production-sized authorities | V8/V9 snapshot openers and active-WAL tests | Phase 2 merged (PR #565); protected production-shaped rehearsal | Default incremental Backup API stepping looped on the 30,754-page private V9 copy. The approved hotfix requests all pages after the initial progress callback, preserves injected concurrency tests, completes the same coherent snapshot in about 1 second, passes 134 focused tests, five race burn-in runs, full `ci:all`, and independent correctness review, and does not touch live authority data. Merged as PR #566 (`07f60ef`). |
| BW-07-v9-phase3 | Complete | Protected production-shaped V9 rehearsal and Gate 3 evidence | Protected rehearsal environment, migration operator, V9 authority runtime, operational audit | Phase 2 (PR #565), audit snapshot hotfix (PR #566) | Protected production-shaped rehearsal executed under immutable rehearsal image digest `sha256:089010f53a5152065a43fc6a0832f231cbaa26385166e6580dbee2d6ebe6b170` at revision `07f60ef` (`07f60eff09cf29a8b4e03a555df4db3e7f0f8987`) as UID/GID 10001. Migration apply and post-startup forward verification succeeded (V8 token `58a236f46e8c2e016ae9360adf78d0e8e20aa57d18022cf7d571a9e6498b64df`, retained backup digest `4ddd4d3012c9e533f565140db0046be157be235d1b1d050a7de33177bfe1e2d5`). V9 integrity/FK checks, logical invariants, and controls-off operational audit passed (12 series, 12 reservations, 12 memberships). Isolated V9 app ran with zero restarts and proved Map (one node/eight probes), Logical Series (12 total: eight active/four retired), Latest/History/Trends V2 (four Gaia logical series; history 50 rows; trends 24 buckets/zero diagnostics), and mutation rejection HTTP 503 `SENSOR_ASSIGNMENT_V8_UNAVAILABLE`. Private evidence files mode `0600`. The rehearsal digest is evidence, not the eventual registry index digest. Live environment remained untouched on 2.1.22 revision `0d1ac48977adc7107a3564b5fe6520ed5e426139` schema V8 healthy with zero restarts, quick_check ok, zero FK, zero unresolved. Gate 3 approves publishing/deploying a verified multi-arch release (2.1.23 reserved) built from exact source revision `07f60eff09cf29a8b4e03a555df4db3e7f0f8987` while production remains schema V8 and preserves already-enabled V8 Phase E publication/controls. Production V8→V9 migration remains NO-GO pending explicit Owner authorization; before V9 restart, publication/controls must be set to 0; V9 reactivation is separately Owner-gated. |
| BW-07-v9-deploy-2.1.23 | Complete | Multi-arch release 2.1.23 publication and V8 app deployment | GHCR release image, Compose, V8 authority DB, operational audit | Gate 3 approval (BW-07-v9-phase3) | Release 2.1.23 published to both GHCR namespaces at verified multi-arch index digest `sha256:a7d73ba85f27e4715fa04663472848ab04064a87051b0f831f750cbe7ec57ed8`, amd64 child `sha256:9e915ec3cbb4b1846cce83b16ce67589a5decfdf2248907dd308629067a5471f`, arm64 child `sha256:6bd50074bb42238637e48057523e79632e3d4972d285cfed24e056b7207b6c94`, source revision `07f60eff09cf29a8b4e03a555df4db3e7f0f8987`, metadata/app-data-format verified. Deployed app-only via digest with schema V8, existing V8 Phase E publication/controls and sender/sync preserved. Live: image 2.1.23/07f60ef, UID/GID 10001, ten mounts, restart policy on-failure (existing user-local compose change; record observed state, do not edit compose), MTU 1280, healthy, zero restarts. Full operational audit expected-schema v8/expect-phase-e exited 0 with no findings, exact eight-scope Pi/server parity and fresh telemetry. Authority remained V8 with quick_check ok, zero FK, 1 request/1 committed operation/5 state events/15 producers/32 generations/8 active captures/max fence 3/zero unresolved/zero staged/zero V9 logical tables; events count stayed 93,579 across deployment snapshot. Strict Compose render passed, hash `1a9a212fe213cbb04abd7dc8cd14e91cb5f250b425ef383308931ed311115603`. Retained rollback: 2.1.22 digest `sha256:f15b9847526e46d8345f67bc4a29224d12bad15c473c2ee07051bd751e0849f4` and private mode-0600 env backup hash `a9d02c6d80e82a3a1a00c44b2a545f2989872c55ceabd4ca500ba46d66fe0e4d`. Production correctly returned 401 to unauthenticated reads. A credential-free isolated browser run used the exact deployed digest with Local Auth disabled only in the disposable container and a private V8 backup: the dashboard shell, Reports, Trends, and Settings rendered; all eight Sensor Assignment rows retained visible Channel/Terrarium/Label labels; the clean action area remained hidden; zero mutation requests, browser errors, or horizontal overflow occurred. The isolated container was removed. Production V8→V9 migration remains NO-GO pending explicit Owner authorization; V9 controls activation remains separately gated. |
| BW-07-v9-migration | Complete | Production V8→V9 sensor authority migration | Authority DB, migration operator, Pi sender, operational audit | Release 2.1.23 deployed (BW-07-v9-deploy-2.1.23); Owner authorization | Authorized live migration executed under release 2.1.23 (`07f60ef`) image digest `sha256:a7d73ba85f27e4715fa04663472848ab04064a87051b0f831f750cbe7ec57ed8`. Pi sender disabled via protected `/etc/terrarium-sensors/sensor-authority.env`; daemon/API healthy zero restarts (local acquisition 46,698→46,706 samples, unacknowledged outbox 2,128→2,144). App stopped and sender-off observed. Production dry-run token `4b170e3d6aa71c93ab6d01ad4642d61067fce9156243f9646ed7415e5c2db4ed`, V8 fingerprint `e25300ae631bc6f289af36f24fa1ec2bb5238d0ff3cb83352d99a7f633f69e05`, preflight 93,659 sensor events, zero unresolved/staged, clean integrity/FKs. Apply and independent forward verification succeeded; retained mode-0600 V8 backup digest `e91c3a28dae3814c35eff82449cf4a79b9612a546b3c1751661a71466ba8876a`. Mode-0600 evidence hashes: dry-run `fb37085d2c58afea860e8d53dbcbf1f26681aa68823bd15cdbe4050ea33b7a63`, apply `0dc7a06261da53e8c6b6a4d5d88d67f6f077b502808861e4e272c394385d5f41`, forward `06dfd32c35fe2545ea8c7459c1699b55feca4f9a0aadc0982eeb61e5911e79a8`. Production started V9 with `SENSOR_ASSIGNMENT_PUBLISH_ENABLED=0` and `SENSOR_ASSIGNMENT_CONTROLS_ENABLED=0`; live controls-off audit exited 0 with no findings, clean fingerprint/integrity/FKs, 12 series/reservations/memberships (8 active/4 retired), exact eight-scope parity, fresh Pi acquisition, sender off. Exact-image isolated V9 browser proof: Reports/Trends/Settings visible; controls-off message; eight logical names; refresh visible; zero mutation controls/requests, zero browser errors/overflow; fixture removed. Sender restored to 1 (both Pi services healthy zero restarts); fresh samples reached 46,714, canonical V9 events advanced 93,659→93,691, unacknowledged outbox drained 2,144→2,128 known historical floor, zero terminal faults. Final live V9 audit exited 0: sender on, app healthy zero restarts, schema V9, controls/publication off, exact parity, fresh telemetry, zero unresolved/staged, clean integrity/FKs. Private root `/tmp/opencode/v9-production-20260831` and backups/evidence are mode 0700; artifacts and env backups mode 0600 (pre-V9 app env backup hash `c4d49016f4c5e8160f1da7ec49b643dd2405339ebc15f897529a1082e8e4c7c8`, Pi env backup hash `7bf46d393ba7119f050f6c26d9ab8840126d4fef83f7621cdba31099023bfd6f`, current `.env` hash `3cee460620f577f2a68d075f99b37630d32c6a95a5b20907b3ed6b34698d1653`). Production is live V9 controls-off with sender on and healthy; V9 publication and assignment controls remain separately Owner-gated. |
| BW-07-v9-activation | Complete | Owner-authorized V9 publication and assignment controls activation | App environment, Compose, V9 authority DB, operational audit, browser proof | Production migration (BW-07-v9-migration); Owner authorization | Pre-activation baseline had requests 1, operations 1, state events 5, publications 1, receipts 1, zero unresolved/staged with sender and config sync on across eight scopes. Enabled `SENSOR_ASSIGNMENT_PUBLISH_ENABLED=1` first (`SENSOR_ASSIGNMENT_CONTROLS_ENABLED=0`); atomic env hash `8e21aa11f13b35a9f5927ffb235c29acb35742dc6a33c49195d460397fd61ac2`, strict Compose render hash `9126301c0ce4b1dab9c9472490079a383d80b9a852ce3e6125e6787a9d12d8f7`; app restarted healthy with zero restarts; V9 operational audit passed with exact parity, fresh telemetry, clean fingerprint/integrity/FKs, and all assignment ledger counts unchanged. Then enabled `SENSOR_ASSIGNMENT_CONTROLS_ENABLED=1`; current env hash `fb064e7210fd5a878e96953535591c3a126912bdda86267f6367df3a1499da12`, strict Compose render hash `5f7f25fac412f2137ac21fb037974e30e7b4e5bdf07d1477e05e41f853dc72c6`; app restarted healthy with zero restarts. Final `--expected-schema v9 --expect-phase-e` audit exited 0 with no findings, exact eight-scope parity, fresh telemetry, sender/config sync/publication/controls on, clean V9 fingerprint/integrity/FKs, 12 logical series/reservations/memberships, zero unresolved/staged. Assignment ledger remained exactly 1 request, 1 committed operation, 5 state events, 1 publication, 1 receipt (activation itself submitted no assignment). Exact-image isolated controls-on browser proof showed headers logical=available/controls=enabled, four active Gaia names, and eight visible controls for each of Rename, Reassign, Change connection, Move, Remove across the installation; zero mutation requests, browser errors, or horizontal overflow; fixture removed. Production currently runs 2.1.23 revision `07f60ef` digest `sha256:a7d73ba85f27e4715fa04663472848ab04064a87051b0f831f750cbe7ec57ed8` on V9, healthy with zero restarts. Future actual assignment changes require explicit Owner operation; no assignment change was submitted. |
| BW-07-v9-ui-corrections | Complete - PR #574 (`ff3b45f`); deployed in 2.1.24 | Post-activation logical series purpose and chart tick corrections | `public/app/domain/sensor-assignment.js`, `public/app/domain/chart-options.js`, CSS, tests, docs | V9 activation (BW-07-v9-activation) | Merged via PR #574 (`ff3b45f`) and deployed in release 2.1.24 at multi-arch index digest `sha256:67c365775bf83a6c60d94d68f6033b748dc144b91e89d238a96c1905a5ffd78c` (amd64 child `sha256:a3e7ae7743e767c3c1a127a2b1d7c2099fbd83562906b68ff9f0926283d0856f`, arm64 child `sha256:3eb2fb5e9fb1c439d362848af230d4a6e38c858cff56befdd59ebd938dc87f9b`, revision `ff3b45f2ce7b3023dd3fd9341cf7447f00ccd849`); metadata and non-publishing rehearsal verified. Deployed app-only while preserving V9 and sender/sync/publication/controls on. Current env hash `f3d656f731f16b582ab5b5ab613878222ad286460b8200d4e960b7d2b78392fd`; Compose render hash `6af77a3c438ac849775472505e8f1fd5d622161416f725d4ab69a55145905faa`; retained mode-0600 2.1.23 pre-update env backup hash `fb064e7210fd5a878e96953535591c3a126912bdda86267f6367df3a1499da12`. Live 2.1.24 healthy zero restarts, schema V9, exact eight-scope parity, sender/sync/publication/controls enabled, clean integrity/FKs, 12 series/reservations/memberships, zero unresolved/staged; assignment ledger unchanged at 1 request/1 committed operation/5 state events/1 publication/1 receipt; no assignment submitted. Exact-image isolated browser proof on 2.1.24 verified eight visible Purpose rows (e.g. `Purpose: Terrarium room`, `Purpose: Gaia Forest Floor`, `Purpose: Gaia Bask`), final data label and rendered tick both `23:00`, final bucket mean 23.06°C (8 samples), zero mutation requests and browser errors; fixture removed. |
| BW-07-v9-identity-hotfix | Complete - PR #577 (`6e7c9c7`); deployed in 2.1.25 | Draft DOM roundtrip metadata preservation and lifecycle isolation hotfix | `public/app/features/settings/sensors.js`, `public/app/features/settings/sensors-cross-node.js`, focused Vitest and Playwright tests, immutable release and production audit | Release 2.1.24 deployment (BW-07-v9-ui-corrections) | Fixes client-side DOM draft serialization in `readDraftRowsFromDom` to preserve `seriesId`, `name`, `purpose`, and `nameVersion` on Back navigation without inventing IDs for identity-less rows. Gate 1 remediation restores logical review focus, invalidates stale map, logical annotation, and legacy scan completions, resets cross-node polling during module initialization, and prevents an in-flight clearance response from mutating a fresh lifecycle. Final implementation evidence passed 50 focused lifecycle/assignment tests, all 205 sensor frontend tests, eight desktop/mobile runtime/spacing tests with a zero-mutation Rename→Back journey, bundle 549885/549888, full `npm run ci:all`, and Oracle Gate 1 approval. PR #577 merged as `6e7c9c7` (merge `b9c556e`). Release 2.1.25 was reserved at exact revision `b9c556e12a10f60f42e6601cd058e8eb4d2abf9f` and passed a non-publishing amd64/arm64 OCI rehearsal plus metadata/parity verification. It was published to both GHCR namespaces at index digest `sha256:e81703b5036abeed1948eb0f8955a7894d8c871dfe2bf22e87cecb48e55452a2` (amd64 child `sha256:d253d5f3d1f59b76e5619907d28e08899aee97df589cec8fd6ee59236c99a85f`, arm64 child `sha256:641f72653d79b0403f4331d6788c3c6122d86c7769fe76f970a81e973c6b76fa`); dual-image and embedded version/revision/format metadata verification passed. App-only deployment changed only `TERRARIUM_IMAGE_REF`; retained mode-0600 2.1.24 environment backup hash is `f3d656f731f16b582ab5b5ab613878222ad286460b8200d4e960b7d2b78392fd`, current environment hash is `0e79a67122116ba69f56189daa0a38d14df78c06599384efcc4941321b94dd3b`, and strict Compose render hash is `ea385e61ae1429f6094e3d16ce38d630ad04e0e0583295d66b1bdedfba3f0e35`. Live `/api/version` reports 2.1.25, exact revision `b9c556e`, and app-data format 2; the app is healthy with zero restarts, V9 sender/config sync/publication/controls remain enabled, and MTU remains 1280. A post-deployment coherent SQLite Backup API snapshot audit passed with clean V9 fingerprint/integrity/FKs, 12 logical series/reservations/memberships (8 active/4 retired), exact eight-scope Pi parity, fresh telemetry, zero unresolved/staged operations, and unchanged assignment ledger: 1 request, 1 committed operation, 5 state events, 1 publication, and 1 receipt. Exact-image desktop/mobile browser proof against the published digest showed eight Purpose rows and eight visible controls for each action, preserved all four logical identity fields through Rename → Back, rendered no false unavailable state, and sent zero mutation requests with zero browser errors. Desktop had no overflow. Mobile retained the exact pre-existing 2.1.24 geometry (document 484/390 and Sensor section 468/358), traced to the unchanged raw 64-character node-version line; this was not caused by the hotfix and remains explicit V10 progressive-disclosure redesign work rather than being misreported as fixed. Both isolated pre/post proof ledgers remained unchanged and all disposable artifacts were removed. Two post-deployment report-compiler errors were separately classified: no report/compiler file changed from 2.1.24, disk and staging permissions were healthy, and a sanitized read-only scan found eight string-valued `observation` fields while the compiler expects an object; seven predate deployment and one came from unchanged behavior. This inherited report compatibility defect does not invalidate the sensor hotfix evidence, but remains owed and must not be mistaken for full report-system health. |
| BW-07-report-string-compat | Complete - PR #580 (`9dde6ba`); deployed in 2.1.26 | Read-time compatibility for legacy report string fields | `scripts/daily_report_pkg/daily.py`, `scripts/daily_report_pkg/data.py`, focused compiler and real staged-process tests, immutable release and scheduled production proof | 2.1.25 production log classification | Active-context legacy string `observation` values compile as generic safety-filtered prose with explicit empty evidence; string `insect_activity` never creates structured CUC evidence. Non-active historical row contexts remove string observation prose before compilation, preventing current-resident misattribution. Structured dictionary behavior remains unchanged, unsupported field values add no prose, malformed JSON remains fail-closed, and source JSONL is never rewritten. Twenty-four focused tests pass, including active-current/non-active-row attribution and the real Node→staging→Python manifest process. A refreshed private copy of the 12-row affected production day completed dry-run compilation with copied/live source hashes unchanged and no report write. Full `npm run ci:all` passed and independent security re-review approved the corrected boundary with no remaining material findings. PR #580 merged as `9dde6ba` (merge `67e919b`). Release 2.1.26 passed non-publishing amd64/arm64 OCI rehearsal and was published to both GHCR namespaces at index digest `sha256:2d93143e999108fa35abda26790c1e9740ce3a06a654935a5a629f848cbe16db` (amd64 child `sha256:045942fb4be38b75a5675e997869104f1a0a57fda437b9573d5da8cd6f9cf7db`, arm64 child `sha256:f6e8935f619c19f89c1787921fc19ac46254c8181f2d4eaab138b36cb023fb10`); dual-image and embedded version/revision/format verification passed. A network-isolated exact-image dry run compiled all 16 then-current affected-day rows with copied/live JSONL hashes unchanged and no report write. App-only deployment changed only `TERRARIUM_IMAGE_REF`; retained mode-0600 2.1.25 environment backup hash is `0e79a67122116ba69f56189daa0a38d14df78c06599384efcc4941321b94dd3b`, current environment hash is `cd8bd11a55cb70862929edb0c0728159e5221099defb87b5af465725b767c0db`, and strict Compose render hash is `3f7cb0fb30676830751a378080cac13cd6283c49af545c9f0062a15ae301a409`. Live `/api/version` reports 2.1.26, exact revision `67e919b`, and app-data format 2; the app is healthy with zero restarts. Post-deployment V9 operational audit passed with clean fingerprint/integrity/FKs, exact eight-scope Pi parity, fresh telemetry, zero unresolved/staged operations, and unchanged assignment ledger. The first scheduled `*/15` automation cycle compiled Gaia and Bicho reports successfully and completed two image tasks with zero failures. Gaia's pre-deployment 184,885-byte observation file remains an exact SHA-256-matching prefix after one append; regenerated Gaia/Bicho reports are structurally valid and omit the tested instruction-injection and forbidden-certainty strings. No post-deployment report compiler failure occurred. |
| BW-07-v10-stage-a | Complete - Oracle-approved dormant foundation | V10 Purpose schema, secure store openers, and production-safe V9→V10 migration/recovery operator | Parallel V10 schema/store/operator modules and focused adversarial, preservation, and process-kill tests | V9 production baseline and frozen V10 Purpose contract | Oracle approved Stage A after remediation. V10 adds strict Purpose request/event ledgers, canonical redacted import-application recovery proofs, exact request/event chronology, fail-closed read-only openers, dry-run/token/offline-confirmed migration, coherent private backup, exact V9 typed-root preservation, and pre/post-commit crash recovery. The final candidate passes 92 focused tests at exact coverage and 240 V8–V10 regressions; all new files satisfy the 1,200-line hard cap, and the full `npm run ci:all` release gate passes every structure, lint, Node, frontend, Python, browser, and visual stage. V10 remains unwired and dormant: production stays healthy on schema V9 release 2.1.26, and this milestone authorizes neither production migration, Purpose activation, runtime wiring, nor UI implementation. |
| BW-07-v10-backend | Complete - Oracle Gate 2 approved | Purpose CAS/replay, projection v2, companion archive v2, runtime/capability/routes, startup recovery, audit, and operational evidence | Focused V10 domain/canonical/recovery modules; composition, browser routes, authorization, audit, and operational audit | Oracle-approved Stage A and frozen companion v2 contract | Stage B/C implementation preserves default V9 behavior and adds explicit V10 runtime selection with independently default-off Purpose editing. The initial Gate 2 review found three bounded integration defects; corrections bind both draining cleanup states to exact recovery metadata, keep the browser Purpose body to its frozen three fields with server-owned protocol selection, and attach the contemporaneous Purpose capability header to logical-series reads. Evidence passes 382 focused tests at exact coverage plus 329 integration regressions, including two-connection CAS, root invariance, V1/V2 prefix/conflict matrices, transaction-local proof counts, real pre/post-commit process kills, exact coordinator recovery, Owner-only no-store routes, Assign/Reassign on the ten-column schema, redacted audit, and aggregate-only V10 operational audit. The corrected integrated `npm run ci:all` passes every structure, lint, Node, frontend, Python, browser, and visual stage. Oracle re-review approved Gate 2 with no remaining blockers and permits the accepted Manage UI implementation; production V9→V10 migration and Purpose activation remain unauthorized. |
| BW-07-v10-manage-ui | Complete - integrated candidate independently approved | Compact progressive-disclosure Sensor Manage rows, independent Purpose capability, Purpose CAS review flow, technical details, responsive and keyboard behavior | V10 capability/request model, summary/Purpose controllers, sensor Settings integration, sensor CSS/style guide, focused Vitest and Playwright evidence | BW-07-v10-backend Gate 2 approval | Normal V9/V10 rows now show Name, Purpose, connection/detection, and one Manage trigger; Assign/Refresh remain card-level, heaters remain read-only, and exact technical identity stays in a closed disclosure while normal row DOM carries only an opaque lookup key. Purpose Edit → Review → Confirm sends only the frozen three-field body at final confirmation, remains independently available when assignment controls are off, and fails closed unless exact browser-v2, integer `purpose_version`, and matching capability headers agree. Generation plus exact-state guards prevent post-reset refetches, stale-conflict reloads, manual/concurrent retries, late request rejection, and pending lazy imports from mutating a new lifecycle. Final evidence passes 91 focused lifecycle/sensor tests, 1,798 frontend tests with thresholds at 94.01% statements, 85.78% branches, 95.70% functions, and 97.49% lines, 11 focused desktop/mobile/320px browser journeys, bundle limits at 549,116/549,888 JS and 151,524/151,552 CSS, and the complete `npm run ci:all` structure, lint, Node, frontend, Python, browser, and visual gate. Oracle approved the corrected integrated candidate with no blockers. Production remains healthy on release 2.1.26/schema V9; V10 migration and Purpose activation remain unauthorized. |
| BW-07-v10-release-2.1.27 | Complete - published and deployed app-only on V9 | App-only release of the approved V10 backend and Manage UI with dormant V10 runtime | Release ledger, multi-arch image, dual-namespace verification, V9 deployment and operational evidence | PR #583 merged as `2303046`; integrated Oracle approval and full local release gate | Release 2.1.27 was reserved for exact source revision `23030468cadbc915c2238591dce7227d9bb0d358` at `2026-09-02T01:25:24.946Z` and merged through PR #584 (`2f190cb`). The non-publishing amd64/arm64 OCI rehearsal and embedded metadata verification passed. Both GHCR namespaces were published at index digest `sha256:667cac12626736f9d2bddc3d1559d5c6371c895a6bb51fef3872a0acd1956ec0`, with amd64 child `sha256:47a769217eb2cc9606c26ce4473a3843f347f14e184325b82559bd1af8a03cbe` and arm64 child `sha256:b77f56db5e5e2c58e676f3266cc9ec58f12f10a78e1af9727909a680bc05953a`; dual-image and published-metadata verification passed. App-only deployment atomically changed only `TERRARIUM_IMAGE_REF`; the retained mode-0600 rollback environment has hash `cd8bd11a55cb70862929edb0c0728159e5221099defb87b5af465725b767c0db`, the current environment hash is `018c7e0d76bf997187113cf75a31f3230d9069fdf7d3d8d5ccf400ab6e129e30`, and the strict Compose render binding is `a75fcc2230509a313b5f66faf0ed7a8aa2fc4ba1746d65cdeead4786fc05b4f6`. Live `/api/version` reports 2.1.27, exact revision `2303046`, and app-data format 2; the app is healthy with zero restarts and MTU 1280. Two complete post-cutover read-only audits exited 0 with no findings: schema V9 fingerprint/integrity/FKs clean, Purpose editing false, sender/config sync/publication/controls enabled, exact eight-scope Pi/server parity, fresh telemetry, 12 logical series/reservations/memberships, zero unresolved/staged operations, and unchanged assignment ledger at 1 request, 1 committed operation, 5 state events, 1 publication, and 1 receipt. Protected sensor routes still return 401 without authentication. No assignment, migration, Purpose edit, or authority rewrite was submitted. V9→V10 migration and Purpose activation remain unauthorized. |
| BW-07-v10-manage-picasso | Implemented - independent visual approval complete | Restore the Sensor Manage surface to the Picasso design-system standard after live mobile review | Sensor summary markup, dedicated sensor CSS, style guide, bundle budget rationale, geometry/browser evidence | Release 2.1.27 live review | Live screenshots showed a release-quality visual defect: labels and values visually concatenated, Manage actions read as plain text, sensors lacked boundaries, expanded actions blended into the next sensor, section rhythm collapsed, and Technical details became an undifferentiated metadata wall. The correction restores compact glass sensor sub-cards, deliberate key/value spacing, unmistakable 44px action controls, nested Identity/Connection/Assignment groups, separated card-level actions, and a full-width Technical details disclosure with distinct capability, node, and series cards. Generated CSS measures 161,895 bytes; its budget is intentionally reset to 180,224 bytes (11.3% headroom) rather than sacrificing required Picasso states. Focused evidence passes 38 frontend tests, 12 desktop/mobile/320px browser tests, and 14 visual tests. Geometry asserts sensor surfaces, 4px+ key/value gaps, 12px+ card spacing, 8px+ action spacing, 44px+ targets, tray-before-next-card containment, nested technical borders, hash containment, and zero overflow. Independent visual observers approved desktop, 390px mobile, and 320px narrow captures with no blockers. No backend, lifecycle, assignment, migration, or Purpose capability behavior changed. |
| BW-07-v10-picasso-release-2.1.28 | Complete - published and deployed app-only on V9 | App-only release of the approved Sensor Manage visual correction | Release ledger, multi-arch image verification, V9 app deployment, visual and operational evidence | Picasso correction merged through PR #586 as `d2e5fac` | Release 2.1.28 was reserved for exact source revision `d2e5fac72b9c7206fea3123f05292f31195ffc31` at `2026-09-02T06:45:51.315Z` and merged through PR #587 (`c63e0e4`). The non-publishing amd64/arm64 OCI rehearsal and embedded metadata verification passed. Both GHCR namespaces were published at index digest `sha256:19071b63ffb23578e6570a4132a9448e0d12b585bc7f0c040ef5537d7b977cad`, with amd64 child `sha256:bcbd45d15e3288032aca62f7f37b12df3c9bdb9c3356da8bb9588e5155973945` and arm64 child `sha256:0310aa573333e817403fd58e24682dea5aaadd8e8a07e331ed142e3b5191f397`; dual-image and published-metadata verification passed. App-only deployment atomically changed only `TERRARIUM_IMAGE_REF`; the retained mode-0600 2.1.27 rollback environment has hash `018c7e0d76bf997187113cf75a31f3230d9069fdf7d3d8d5ccf400ab6e129e30`, the current environment hash is `a5676769b740117bbbeb07058cf19501a863d721b749946f74da7aacd08618f2`, and the strict Compose render binding is `a11718ae9bd1ddaa1cf791bf97d55bc8600d252df9df41671303918fba6ae676`. Live `/api/version` reports 2.1.28, exact revision `d2e5fac`, and app-data format 2; the app is healthy with zero restarts and MTU 1280. Post-cutover read-only audit exited 0 with no findings: schema V9 fingerprint/integrity/FKs clean, Purpose editing false, sender/config sync/publication/controls enabled, exact eight-scope Pi/server parity, fresh telemetry, 12 logical series/reservations/memberships, zero unresolved/staged operations, and unchanged assignment ledger at 1 request, 1 committed operation, 5 state events, 1 publication, and 1 receipt. The corrected desktop, 390px mobile, and 320px captures received independent visual approval with no blockers before release. No assignment, migration, Purpose edit, or authority rewrite was submitted. V9→V10 migration and Purpose activation remain unauthorized. |
| BW-07-v10-manage-controls-polish | Implemented - independent mobile/narrow visual approval complete | Refine Manage disclosure geometry, make card-level mobile actions consume the intended width, and prevent budget pressure from degrading required quality | Sensor summary SVG markup, Sensor Assignment CSS, geometry tests, quality-first agent/gate instructions, bundle-check messaging, tooltip follow-up issue | Release 2.1.28 live review | Live screenshots exposed two smaller defects: the Manage state used optically misaligned ASCII-style arrows, and the mobile Assign/Refresh row left a dead zone instead of filling the card width. The correction uses one centered 16×16 inline SVG chevron with `aria-expanded`-driven rotation and expanded-state styling; at 390px the secondary actions form equal full-width columns above the full-width primary CTA, while at 320px every action stacks full width. Focused evidence passes 38 Sensor frontend tests, five spacing/geometry browser tests, 14 visual tests, and independent 390px/320px visual review with no blockers. Repository and frontend instructions plus the executable bundle-gate message now make product, UX, accessibility, safety, data integrity, and test quality fixed acceptance criteria: optimize accidental waste first, then update measured budgets with precise rationale and about 10% headroom rather than shipping inferior behavior or design. Eleven focused bundle-gate tests pass. Unified accessible contextual help is tracked in issue #589; critical, destructive, validation, consent, and welfare information must remain persistent rather than tooltip-only. |
| BW-07-v10-controls-release-2.1.29 | Complete - published and deployed app-only on V9 | App-only release of the approved Sensor control polish and quality-first budget governance | Release ledger, multi-arch image verification, V9 app deployment, visual and operational evidence | Control/policy correction merged through PR #590 as `2f7f4b4` | Release 2.1.29 was reserved for exact source revision `2f7f4b4161c913f1337c47c4ee473109da683ede` at `2026-09-02T08:28:16.318Z` and merged through PR #591 (`57c1eba`). The non-publishing amd64/arm64 OCI rehearsal and embedded metadata verification passed. Both GHCR namespaces were published at index digest `sha256:c08742e6ea5b6dce1d4812aac72e7141bfe4a293b47c99e2d85823fd10a48c3f`, with amd64 child `sha256:4cbb722117b9651180768d0c93910240747d41de431f40fc2cce999966a6a05a` and arm64 child `sha256:86cb34b226d15ca12bf16ab0249469c66ea152811e7a336098b7672b7f92c1a8`; dual-image and published-metadata verification passed. App-only deployment atomically changed only `TERRARIUM_IMAGE_REF`; the retained mode-0600 2.1.28 rollback environment has hash `a5676769b740117bbbeb07058cf19501a863d721b749946f74da7aacd08618f2`, the current environment hash is `a0284b95416ee863ff0370754896fb9f5aa56254a8ad45bdeb403e97f4d454de`, and the strict Compose render binding is `a17c366602d45ded54e1c660fccf1da132676137060274a624d2def139df34dc`. Live `/api/version` reports 2.1.29, exact revision `2f7f4b4`, and app-data format 2; the app is healthy with zero restarts and MTU 1280. Post-cutover read-only audit exited 0 with no findings: schema V9 fingerprint/integrity/FKs clean, Purpose editing false, sender/config sync/publication/controls enabled, exact eight-scope Pi/server parity, 12 logical series/reservations/memberships, zero unresolved/staged operations, and unchanged assignment ledger at 1 request, 1 committed operation, 5 state events, 1 publication, and 1 receipt. The polished 390px and 320px control captures received independent visual approval with no blockers before release. No assignment, migration, Purpose edit, or authority rewrite was submitted. V9→V10 migration and Purpose activation remain unauthorized. |
| BW-07-v10-procedure | Complete - procedure and audit gate verified, Owner-authorized | Durable V9→V10 sensor authority migration procedure and executable startup assertion | `docs/features/blue-whale-bw07-deployment-runbook.md`, `scripts/sensor-operational-audit-lib.js`, `tests/sensor-operational-audit.test.js`, `docs/projects/project-blue-whale.md` | Release 2.1.29 deployed (BW-07-v10-controls-release-2.1.29); Owner authorization | Section 12 contains the exact-image production procedure and protected rehearsal. `--expect-v10-controls-off` fails closed unless the app is healthy with zero restarts; runtime is V10 with Purpose/publication/controls off and server history; the Pi is fresh, sender-off, server-configured and synchronized; Pi/server maps and timestamp ordering are exact; V10 integrity/FKs/fingerprint and idle-state invariants are clean; Purpose/import ledgers are empty; and every series is at Purpose version 1. Evidence: 18 focused audit tests, complexity/lint/docs checks, full `npm run ci:all`, and Oracle approval with no blockers. |
| BW-07-v10-rehearsal | Complete - independently approved | Protected exact-image production-shaped V9→V10 rehearsal | Private Backup API snapshot, migration reports, forward verification, isolated V10-off app, V1/V2 and Settings evidence | BW-07-v10-procedure | Release 2.1.29 migrated only a coherent private V9 snapshot under UID/GID 10001. Token `2638cfe...`, backup `7701f9a...`; dry-run/apply/forward all passed. V10 retained exact V9 roots/counts, 12 series/reservations/memberships, all Purpose versions 1, empty Purpose/import ledgers, and clean integrity/FKs. Isolated app was healthy at zero restarts with exact map/V1/V2/disabled-header evidence and eight active read-only Settings rows. The strict audit intentionally observed the untouched live sender as on and failed only its sender-off assertion; all other components were clean. Disposable container/network removed, private evidence retained, production V9 unchanged. Oracle approved the live plan with no blockers. |
| BW-07-v10-production | Complete - migrated and activated | Production V9→V10 migration, sender/capability restoration, and Purpose activation | Live V9/V10 audits, final token and backup, migration reports, Compose hashes, Pi continuity, isolated Purpose-on proof | BW-07-v10-rehearsal; Oracle approval; Owner authorization | Final live token `67d72b3c...` bound apply and forward verification; retained V9 backup hash `a1633215...`. V10-off audit passed before any delivery/capability restoration. Pi samples advanced `48,632→48,648`, outbox buffered `2,128→2,144` sender-off then drained to `2,128`, ACK rows advanced `44,816→44,848`, V10 events advanced `97,515→97,547`, and zero terminal/hard-cap/heater faults appeared. Publication and controls were restored serially with clean audits. Purpose was enabled only after the verified V10-off Phase-E checkpoint. Final live state: release 2.1.29, V10, Purpose/publication/controls/sender/config sync on, server history, UID/GID 10001, MTU 1280, healthy app/Pi services with zero restarts, exact parity, clean integrity/FKs, zero unresolved/staged state, all Purpose versions 1, empty Purpose/import ledgers, and unchanged assignment ledger. Non-mutating exact-image UI proof showed enabled Purpose header and Edit purpose with zero requests. Recovery is forward-only. |
| BW-07-v10-lan-request-id | Implemented - release pending | Restore Sensor mutation compatibility on plain-HTTP trusted-LAN/Tailscale origins | Shared Sensor operation-id helper and focused frontend tests | BW-07-v10-production live feedback | Live Purpose confirmation failed closed before sending because `crypto.randomUUID()` is secure-context-only and therefore absent on ordinary HTTP LAN origins. The shared Sensor operation-id helper now prefers native `randomUUID`, securely falls back to one 16-byte `crypto.getRandomValues` call with RFC UUID-v4 version/variant bits, and still refuses to use `Math.random` or send when neither secure source exists. The fix covers Purpose, rename, reassign, assignment, map save, and cross-node move callers. Evidence: 98 focused helper tests, 92 affected Purpose/assignment integration tests, build/bundle/complexity checks, and full `npm run ci:all` pass. The failed live Purpose attempt sent no request and changed no ledger state. |
| BW-07-v10-lan-request-id-release-2.1.30 | Complete - published and deployed app-only | App-only release of the secure LAN Sensor request-ID compatibility fix | Release ledger, multi-arch image verification, V10 app deployment, browser and operational evidence | BW-07-v10-lan-request-id merged through PR #602 as `e274ef3` | Release 2.1.30 was reserved for exact source revision `e274ef34f1755b1323083ff71b293231f1d79f07` at `2026-09-02T17:16:34.126Z` and merged through PR #603. The non-publishing amd64/arm64 OCI rehearsal and embedded metadata verification passed. Both GHCR namespaces were published at index digest `sha256:760185fd11639e9355bcd65724e6a6f46b61ba7c6fd1beeb427a1597a4f8ccb6`, with amd64 child `sha256:be05d16b451016c0f843cff38e14e619481421b71cdaa3cb95b5ead63b2bd4ee` and arm64 child `sha256:edf87c8649b1b572d8ab3ba320525b2585b6df9210196c2429713fdf1e97c914`; dual-image and published-metadata verification passed. App-only deployment atomically changed only `TERRARIUM_IMAGE_REF`; retained mode-0600 2.1.29 environment hash `6485bd74d877978f12fa04d5f4c1795f2aabc0627c1171a55f1415bbfb3a65da`, current environment hash `6a4684dad62feecd07d2e01db59b707ef0bf7cc79838d918dea68b6ce3555fe5`, and Compose render hash `3ebf7a4fb10eda9c6530251fbf393c8763f2906302bb79978d27dc6910b6809b`. Pre/post-deploy V10 audit hashes `e3d9e9f73dcf906d070e489e1e325d6ab4aeefb574f2f3b9161ebd36a0e691d5` and `ba281b21ba48c99d39536022d1de13836e4b0cf9ea4f5b52df6f0933fbbeb6ae` passed with exact parity, clean integrity/FKs, zero unresolved/staged state, empty production Purpose/import ledgers, and unchanged assignment ledger. Live 2.1.30 reports exact revision `e274ef3`, V10, Purpose/publication/controls/sender/config sync on, server history, UID/GID 10001, MTU 1280, and zero restarts. From actual plain HTTP `http://192.0.2.181:33005`, `isSecureContext` was false, `crypto.randomUUID` was absent, `crypto.getRandomValues` was available, and the shipped helper generated 20 unique valid UUID-v4 values (evidence hash `21b7c5cd47d692a5f3ec6653b6e9ea4b96bba566879c15532db5c72a71ff7233`). The complete private Purpose confirmation path then committed one successful update with a valid UUID-v4 operation id and clean V10 integrity/FKs; the disposable container/network were removed. Production Purpose request/event/import counts remained `0/0/0`, proving no live test mutation. |
| BW-07-v10-rename-spacing | Implemented - release pending | Match Rename Edit/Review rhythm to the established Purpose flow | Sensor Assignment CSS, generated CSS, and focused geometry/runtime browser evidence | Live 2.1.30 mobile feedback | The global reset removes default element margins, while only `.sensor-purpose-flow` restored vertical rhythm; `.sensor-logical-flow` therefore collapsed its kicker, heading, impact callout, field/review, and actions. Rename and all logical action flows now share Purpose's grid and exact `var(--space-3)` 12px direct-child gap, with the Rename label's legacy margin removed to avoid an 18px double gap. Geometry evidence at 1440px, 390px, and 320px proves every visible adjacent Edit/Review child gap is 12px, no page/flow overflow, and mobile actions remain full-width with 44px minimum touch targets. Six spacing tests, eight runtime tests, build/design/bundle checks pass. Copy, action order, focus, and mutation behavior are unchanged. |
| BW-07-v10-rename-spacing-release-2.1.31 | Complete - published and deployed app-only | App-only release of the approved Rename-flow spacing correction | Release ledger, multi-arch image verification, V10 deployment, visual and operational evidence | BW-07-v10-rename-spacing merged through PR #605 as `8a17882` | Release 2.1.31 was reserved for exact source revision `8a178824aa22c7cc668d38e1a5af8c5e44931d1d` at `2026-09-02T19:21:51.744Z` and merged through PR #606. The non-publishing amd64/arm64 OCI rehearsal and embedded metadata verification passed. Both GHCR namespaces were published at index digest `sha256:618d3cdc3c62638041ec5c50512873a35ba4b204446bd3fe997ce7c68d361259`, with amd64 child `sha256:76a9cb3f5036e9b282cbd4508c9e7eb659575f170c6ed383cd0113e602f343a1` and arm64 child `sha256:309081105e23bcf836aae533ae74c667af051a2f9fdecb23912446468a86332c`; dual-image and published-metadata verification passed. App-only deployment atomically changed only `TERRARIUM_IMAGE_REF`; retained mode-0600 2.1.30 environment hash `6a4684dad62feecd07d2e01db59b707ef0bf7cc79838d918dea68b6ce3555fe5`, current environment hash `f9231dd59fecd2650faa6721622fcb4dc1501a44d4cdd55892d677941a27348d`, and Compose render hash `b88bfe7ee466e993fb956c8c0f68c6a76e511ed3666267ba35d53a5ea31e9c87`. Post-deploy V10 audit hash `978d9c1ee6358be6474512705fb3d1422e76737ab3f07ca1a6830c0cacfbe104` passed with exact parity, clean integrity/FKs, zero unresolved/staged state, and unchanged assignment ledger; Purpose ledger advancement was correctly attributed to concurrent Owner testing rather than deployment. Live 2.1.31 reports exact revision `8a17882`, V10, Purpose/publication/controls/sender/config sync on, server history, UID/GID 10001, MTU 1280, and zero restarts. Exact shipped-image 390px geometry proved five 12px gaps, no page/flow overflow, and two 308×44px full-width actions; JSON evidence hash `e15311dc9c067dd7320634eb1db835fc53ee73d5aa82ffdf0f05610a98c4c592`, screenshot hash `ba9245437fe2974316f057ab3e382d3dc0e71d3778c1345c0a860b19c95f20ae`. Independent visual review approved the shipped screenshot with no blockers. The disposable proof container/network were removed. |
| issue-397-release-2.1.32 | Complete - published and deployed app-only | App-only release of explicit NOTES_DIR validation and standalone catch-up root isolation | Release ledger, dual-namespace image, V10 deployment and operational evidence | Issue #397 merged through PR #608 as `63acecc`; reservation PR #610 merged as `0c06071` | Release 2.1.32 was reserved for exact payload revision `63aceccc17860321ff02c43d01613155ec93d638`; the committed reservation is at `0c0607134ac6d65b625d1f0087c57d70cde4cff3`. After fresh local and hosted full-CI passes plus a non-publishing amd64/arm64 rehearsal, both GHCR namespaces were published and independently verified at index digest `sha256:2afd677bc1bdc237815e878c844a3aff3a89437c4c876d0ed74c52fa5f62ca81`, with amd64 child `sha256:f194090a5fefd94bfd58e641030eee487fb65bef2bfd7b5e14aebcc460e60e62` and arm64 child `sha256:27426e107df29379b5b8025ed72cc3a3447c7f16819b92f900076f60cfc71aec`; embedded metadata is exactly 2.1.32, `63acecc`, and app-data format 2. Networkless, volume-free exact-image checks proved both server and standalone catch-up reject missing `NOTES_DIR`, with catch-up returning nonzero actionable stderr. Coherent pre/post authority snapshots used SQLite Backup API and private 0700/0600 evidence; audit hashes `180292df4cb51930d2d6e12b25f413e9dd55d256e3d2157c5cccf45023f6a20c` and `80301158467c5d1d1b7e2f43b55a2cdf741c822a1381b867dd6fe210b7167c4e` both passed with no findings. The mode-0600 rollback environment hash is `f9231dd59fecd2650faa6721622fcb4dc1501a44d4cdd55892d677941a27348d`; the mode-0600 current environment hash is `08d2d75afde5b84ef29625508f8d03f8322acdef2dfd9827d907715c85aab458`. Byte and sanitized-render proofs showed only `TERRARIUM_IMAGE_REF` / `services.app.image` changed; strict Compose render binding `7e0f9564dd61b6226945378d1a00b2a06cd6a312e5efe559c6afec8928305f28` passed. App-only recreate used no dependencies, build, Compose down, volume operation, Pi restart, migration, schema/data rewrite, or sensor mutation. Live 2.1.32 reports exact `63acecc`, format 2, V10 with Purpose/publication/controls/sender/config sync enabled and server history, healthy with zero restarts, UID/GID 10001, ten mounts, port 3003, and MTU 1280. Assignment ledger, Purpose authority (7 requests, 7 events, 0 imports, 6 advanced series), logical-series inventory, authority inventory, and Pi transition were identical before and after. The installation's inherited runtime restart policy remains `on-failure` although repository Compose renders `unless-stopped`; the prior runtime policy was restored after recreate, and reconciliation remains separate follow-up work. Oracle Gate 3 accepted the deployment with no blockers. |
| issue-601-whitespace-normalization | Complete - merged PR #613 (`e05ac2c`) | Normalize accidental ASCII edge whitespace in ordinary app-shell text fields without changing sensitive or significant-whitespace values | Shared form policy, Sensor Purpose and logical-series review flows, observation/upload edits, significant-whitespace exclusions, compatibility-safe server boundaries, focused and full-gate evidence | Release 2.1.32 live; issue #601 | Ordinary text controls normalize leading/trailing ASCII space, tab, CR, and LF on blur and submit/review boundaries while preserving internal and non-ASCII whitespace. Purpose, Rename, Assign, and Reassign review values match submitted bytes; ASCII- and Unicode-whitespace-only required names and Purposes fail. Passwords, passphrases, one-time codes, provider keys/tokens, file/hidden/readonly/disabled controls, and Markdown/prompt editors remain byte-exact under policies tested against static and generated app markup. New Assign/Reassign/Rename/Purpose writes reject invisible values, while explicit compatibility paths preserve historically accepted immutable V9/V10 intents, Purpose requests/events, and v2 archive restore bytes and hashes; archive apply remains one immediate transaction. Observation/upload updates normalize only edited fields and do not bulk rewrite JSONL. Focused evidence includes 156 final frontend corrections, 125 canonical/archive regressions, and 74 final compatibility tests; frontend bundle is 551,152/607,232 bytes with measured ~10% headroom. The complete local, pre-commit, pre-push, manual hosted branch CI, and automatic merged-master CI gates passed. Independent correctness and security reviews approved the final compatibility reconstruction. PR #613 merged as `e05ac2c19d278e618b6f8d2b689b0312bd6e437f`; issue #601 closed. |
| issue-601-release-2.1.33 | Complete - published and deployed app-only | App-only release of ordinary-text whitespace normalization | Release ledger, dual-namespace image, V10 deployment and operational evidence | Issue #601 merged through PR #613 as `e05ac2c`; reservation PR #614 merged as `e136620`; CI stabilization PR #615 merged as `0ca30fe` | Release 2.1.33 was reserved at `2026-09-03T18:00:31.351Z` for exact payload revision `e05ac2c19d278e618b6f8d2b689b0312bd6e437f`. The non-publishing amd64/arm64 OCI rehearsal passed. Both GHCR namespaces were published and independently verified at index digest `sha256:20a4cab2f82a377215d86819f174312e547c5819e2847117bbfe81e1b5c757a4`, with amd64 child `sha256:0091b4f748936a33d3e9af801bbc5f1ce027f129b4e5fb7505d5f97508455fde` and arm64 child `sha256:5e2432086cb6a90eda226f76092b4194dcc023429b50e37dc9a0f07b3f49fd93`; embedded metadata is exactly 2.1.33, payload revision `e05ac2c`, and app-data format 2. Before deployment, a read-only production scan found zero whitespace-only current, prior, or new Purpose values. Pre/post read-only V10 Phase E audit hashes `90feea38ef0fb6018cc16b229fed8b57bdea540b3b2d82c3cb1e68d624b754f9` and `5fa8bd40ec2a36ef3b8a393e587f9f9bd61dbdf56c7c2f1aea0ccda520fdc8d1` passed with no findings, exact eight-scope Pi/server parity, fresh telemetry, Purpose/publication/controls/sender/config sync enabled, server history, and MTU 1280. The mode-0600 rollback environment hash is `08d2d75afde5b84ef29625508f8d03f8322acdef2dfd9827d907715c85aab458`; the mode-0600 current environment hash is `60250695f3c6ce7f941310ab736ffdb56e6626c41ed5a14a4e5fbb963423a350`. Byte and sanitized-render checks proved only `TERRARIUM_IMAGE_REF` / `services.app.image` changed; strict Compose render binding `c8adfd7b9820033e353cdaa729cd2c0eafcb79318e1c8a353e2efa7e8d494d09` passed. App-only recreation used no dependencies, build, Compose down, volume operation, Pi restart, migration, schema/data rewrite, or sensor mutation. The inherited `on-failure` restart policy was restored without restarting the container. Every assignment, operation, state event, publication, artifact, receipt, watermark, scope reservation, logical intent, name/Purpose event and request, import application, logical series, membership, and name-reservation row was byte-identical across private SQLite Backup API snapshots. Live 2.1.33 is healthy with zero restarts, ten mounts, MTU 1280, and exact container/source `app.js` and `index.html` hashes; Local Auth redirects unauthenticated root access and protected sensor routes return 401. PR #615 separately stabilized hosted Chromium sub-pixel geometry and full-coverage performance timing without changing the reserved payload or production image; exact branch and merged-master hosted CI passed all jobs. |
| issue-596-release-2.1.34 | Complete - published and deployed app-only | App-only release of immediate accessible Trends loading and truthful terminal chart states | Release ledger, dual-namespace image, V10 deployment and operational evidence | Issue #596 merged through PR #617 as `ebbe86e`; reservation PR #618 merged as `0d23a59` | Release 2.1.34 was reserved for exact payload revision `ebbe86e0c3295557b0d746b447335a0f0d99e2a0` merged through PR #617; reservation PR #618 merged as `0d23a59ff4fce251a8b23594f03130d7025681b3`. Feature master CI 33893833405 passed. Reservation master CI 33901188037 attempt 2 passed after attempt 1 had one inherited V10 fault-injection test exceed generic 5s timeout; rerun full Node job passed. Non-publishing amd64/arm64 OCI rehearsal passed. Owner explicitly authorized dual-GHCR publication and shared app restart. Both GHCR namespaces were published and verified at index digest `sha256:317ff93cf51bc702932060355c0333928f384ae1831e443e078953da8532717d`, with amd64 child `sha256:06fd02314f19d38d089d031fee577249030f0d832a4f9d55290546fbeb4f06fa` and arm64 child `sha256:592e8366a699256cb4b0039fb8e63cd859cac59e70ec9cfd751f3e336453dc42`; embedded metadata is exactly 2.1.34, payload revision `ebbe86e`, and app-data format 2. Private coherent pre/post SQLite Backup API snapshots were taken in mode 0600; pre-audit hash `06d5808d725c9041c0a332af61f1c75838f38b8628840fd4b5a90d0b6188db98` and post-audit hash `94b8df2abf8262015c65432e27981116d18f9e22e6aad9b3da35ad90f87d2412`. Both read-only V10 Phase E audits passed with zero findings, exact eight-scope Pi/server parity, fresh telemetry, Purpose/publication/controls/sender/config sync enabled, server history, and MTU 1280. Pre/post assignment ledger, inventory, node maps, logical series, and Purpose ledgers were exactly unchanged across snapshots (sensor event bytes naturally advance). Rollback environment hash is `60250695f3c6ce7f941310ab736ffdb56e6626c41ed5a14a4e5fbb963423a350`; current environment hash is `d5d103a8385cf43b1c6acbd316f16ef71a17195adf149b9b03557bfe0424f147`; both mode 0600. Byte proof confirmed only `TERRARIUM_IMAGE_REF` changed; rendered Compose confirmed only `services.app.image`; target preflight render hash `6da5a29d8f5ada94a0f4959ca9539961a3d65e5627e108a5948d392559727e8d`; final strict current Compose render hash `a815a900b51aa0982a1cf52c4c1d5ba373d9edaf48fe91b61f42f979dd7f026c`. App-only recreate used `--no-deps --force-recreate app`; no build, Compose down, volume operation, Pi restart, migration, schema/data rewrite, or sensor mutation occurred. Existing local restart policy `on-failure` was restored via `docker update` without restarting the container after Compose reapplied repository `unless-stopped`. Live container runs exact digest, version 2.1.34, revision `ebbe86e`, app-data format 2, UID/GID 10001:10001, 10 mounts, health healthy, zero restarts, restart policy `on-failure`; `/api/version` returns HTTP 200 and protected operational endpoints return HTTP 401. The browser panel was unavailable in the headless deployment lane, but exact feature browser and visual suites were already passed before merge; no live authenticated browser inspection is claimed. Git tags and GitHub releases remain intentionally absent; ledger is authority. |
| issue-609-release-2.1.35 | Complete - published and deployed app-only | App-only release of corrected rolling-24-hour lights-on/off extrema classification | Release ledger, dual-namespace image, V10 deployment and operational evidence | Issue #609 section 3 merged through PR #620 as `d8de1e5`; reservation PR #621 merged as `bc38b47` | Release 2.1.35 was reserved for exact payload `d8de1e53184f88131b0aea00d65bdc744b11c89e`; local and merged-master gates, independent reviews, and the non-publishing amd64/arm64 rehearsal passed. Both GHCR namespaces verified index `sha256:734aec5b7f0005eeaedb61ac6774dc3ae76345b444e6dd12f493b08938f6f565`, amd64 child `sha256:a5e23e5e30e1d45e85aee41d53b80582a7a04be9ebdc33523d70df04a443ded0`, arm64 child `sha256:8c0d1d058a6817751f029db5f59119951117af85933ed4cac6e55837601e5e5a`, and embedded version/revision/format metadata. App-only recreation changed only `TERRARIUM_IMAGE_REF`; rollback/current environment hashes are `d5d103a8385cf43b1c6acbd316f16ef71a17195adf149b9b03557bfe0424f147` and `e52bfe5865bd1806fb9973cab267386eaa4772da53f625f2259a8f0c75088353`; strict Compose render hash is `124a01249e1a73f8926abae8bfa0d6954b137c6c68d631192bc8c863dd2614c8`. No migration, schema or data rewrite, volume operation, Pi restart, assignment mutation, or sensor configuration mutation occurred. Private coherent pre/post authority snapshots and audits are mode 0600; audit hashes `8b7a2fe84541e6b74686ab6a8039c9bf580f547be035e830e1bc0bb3c5b982b5` and `5331df33840cb50011b8b8a7fb62175478793b1e11a43b3ab74edb30a0cae34b` passed with clean V10 integrity/FKs, exact eight-scope parity, fresh telemetry, Purpose editing, assignment publication and controls, sender, configuration sync, and server history enabled, zero unresolved/staged state, and unchanged control-state aggregates. Live is healthy on exact 2.1.35 / `d8de1e5`, app-data format 2, UID/GID 10001, ten mounts, zero restarts, `on-failure`, and MTU 1280. Aggregate live report verification covered four Gaia temperature series and proved exclusive phase assignment, extrema/duration consistency, and unchanged clipped schedule serialization. Issue #609 remains open for exclusion explanations and event-response analysis. |
| issue-609-release-2.1.36 | Complete - published and deployed app-only | App-only release of sensor-exclusion provenance and schedule-aligned environmental event-response evidence | Release ledger, dual-namespace image, V10 deployment and operational evidence | Issue #609 phases merged through PRs #623, #636, and #637; reservation PR #638 merged as `9abbea2` | Release 2.1.36 was built from exact payload `1dbbf61137dae873a2ed113e2c5335cd78ede590` after merged-master CI and a non-publishing amd64/arm64 rehearsal passed. Both GHCR namespaces verified index `sha256:ad171b0d16b1d416a7e4c51740af405d4bbadb6b7455a005ccb55924179b72d3`, amd64 child `sha256:83ef29a299ac32ba67a77ec233f1eaf02ef033974f0833c02e0d210b1b7c9595`, arm64 child `sha256:19275a2cdb8a2215b60be4230a69365f53f12a1965ed2b8a535a115c179ffd48`, and embedded version/revision/format metadata. App-only recreation changed only `TERRARIUM_IMAGE_REF` and rendered `services.app.image`; rollback/current environment hashes are `e52bfe5865bd1806fb9973cab267386eaa4772da53f625f2259a8f0c75088353` and `fa4c26872c30d32026a85a518cc047d61b55dd80a663d554b7a79f00d57afc4c`, with Compose hashes `600d30901e7a7e6f4a4b4d9d018b64924d8cd944452e475823e24c65af47efc7` and `f365c48c43f21e66af53484d464fc92351f0eb6f7af435e2fbca58a71d49fae6`. Pre/post read-only V10 Phase E audit hashes `c8f701e2110eb549e9c4130c0228feeb754dd7215cdeed97badb3b14b13bb6f0` and `7028af9416e93f62f2161374f29a566f104ad48c292b0e42f230f5f4e9de2126` passed with zero findings, clean integrity/FKs, exact eight-scope parity, fresh telemetry, all controls enabled, and unchanged aggregate control state. Live is healthy on exact 2.1.36 / `1dbbf61`, app-data format 2, UID/GID 10001, ten mounts, zero restarts, `on-failure`, and MTU 1280. A private exact-image report proof hash `b940a2a8f986c52984531e07b634e1ab7c336bf52e42420eb134750dccec3f53` verified one event section, 120 signature rows, 72 compound/confounded markers, 24 report-truncated markers, all required disclosures, and no missing contract markers. Disposable resources were removed. No migration, schema/data rewrite, volume operation, Pi restart, assignment mutation, or sensor configuration mutation occurred. |
| BW-08 | Planned | Raw-media restic integration | restic dependency spike, subprocess wrapper, job/status UI, docs, `lib/source-ownership.js` classification entry | BW-05 filesystem/NAS destination and secret-storage contract; independent of BW-07 | Independent scratch recovery and checksum evidence passes; restic credential is separate from the portable-backup key and its own rotation is proven recoverable |
| BW-09 | Planned | First-run and unified restore UX | onboarding and data-protection feature modules, `/style-guide`, `DESIGN.md` | BW-02 through BW-08 | Keeper can start from a backup during first run; one primary CTA per view; accessible preview/confirm/error states per [UX/accessibility](#ux-and-accessibility) |
| BW-10 | Planned | Disaster-recovery drills and close | recovery runbook, real-shaped sanitized fixtures, tracker evidence | BW-09 | Amora 2.0 Stage 3 (migrator beta) exit gate passes; high-need deferrals are recorded and linked from this tracker |

### Dependencies and cross-project notes

- Requires Amora 2.0's structural/local-CI foundations (backend composition headroom below the
  800-line soft target, and the complete local-CI orchestrator) before BW-01 lands, so new
  archive/staging modules do not immediately breach the file-size ceiling documented in
  [`docs/backend-architecture.md`](../backend-architecture.md).
- Auth v2 paths (once Amora 2.0 lands them) must remain protected by
  `lib/auth-data-protection.js` before any category expansion widens what a backup can touch.
- Raw-media backup targets the existing canonical camera tree and is independent of Project Silly
  Eye. Silly Eye consumes Blue Whale storage/media status (BW-06, BW-08) without blocking the
  migrator stage.
- Mugshot branding lives in core terrarium identity; Mugshot's implementation depends on Blue
  Whale's core-media classification (part of BW-03's category work), not the reverse.
- Object storage, terrarium remapping, CV/AI schema split, generated-video backup, and automatic
  deletion remain explicit [follow-ups](#high-need-deferred-follow-ups), not silent scope creep
  into BW-03 through BW-10.

## UX and accessibility

Applying the 🧭 UX designer and 🎨 Designer personas from
[`docs/agent/review-planning-guide.md`](../agent/review-planning-guide.md):

- Backup/restore/storage surfaces must reuse `renderEmptyState()`/`renderErrorState()` and existing
  modal/overlay primitives (`hidden` attribute, not `style.display`) rather than hand-rolled markup,
  per `DESIGN.md` → "Modals, overlays, and components" and "Empty and error states".
- Every backup/restore view keeps exactly **one** `.primary` CTA — for example "Start restore from
  backup" during first run, not a competing pair of green primary buttons.
- Encrypted-backup and recovery-key flows must never rely on `outline: none` without a
  `:focus-visible` override; keyboard focus must stay visible through every preview/confirm step,
  since these are consequential, hard-to-undo actions.
- Storage-dashboard numbers (free space, per-category usage, archive size) use existing chart/data
  tokens and must not introduce magic font sizes, spacing, or colors outside `--text-*`,
  `--space-*`, `--radius-*`, and `--z-*` tokens.
- Disk-full, wrong-key, checksum-mismatch, and interrupted-apply states must be visually distinct
  from a generic error and must give the keeper an actionable next step (retry, re-enter key,
  contact support) rather than a bare failure message.
- New components appear at `/style-guide` before shipping, and `DESIGN.md` is updated in the same
  PR as any new UI pattern (recovery-key export dialog, storage dashboard cards, restore
  preview/confirm flow).
- Restore progress and job state must be legible without polling faster than necessary; long-running
  export/restore/restic operations need a visible, accessible progress affordance rather than a
  silent spinner with no state.

## Security, data-integrity, crash, and disk-full contracts

Applying the 🛠 Engineer and 📊 Data scientist personas:

- **Append-only JSONL is inviolable.** Selective export's candidate-filtering transform must never
  rewrite, truncate, or reorder a source JSONL file; it reads and hashes via streams and writes
  only to a staging copy. This directly extends the repository-wide contract in
  [`AGENTS.md`](../../AGENTS.md) and the existing "preserve unrelated fields and untouched, blank,
  or unparseable lines verbatim" rule.
- **Crash safety.** Every write that changes durable state (export ready-file, restore-job journal,
  registry update, key-file rotation) uses temp-file-plus-atomic-rename. A process crash between
  steps must leave the system in a well-defined, resumable, or safely-reportable state — never a
  half-written file that looks valid.
- **Disk-full (`ENOSPC`) handling.** Export, restore apply, and restic operations must detect
  `ENOSPC` distinctly from other I/O errors and fail visibly before partially writing durable
  state. BW-06's storage dashboard must let a keeper avoid `ENOSPC` proactively via free-space
  warnings, but the write path must not assume the warning was seen.
- **Lost or wrong encryption key.** There is no backdoor recovery for a lost passphrase or lost
  recovery key — this is an inherent property of real encryption, not an implementation gap or a
  data corruption; BW-04's UX must make the lost-key state explicit and irreversible rather than
  implying support can recover it.
- **Checksum mismatch and stale job.** A restore job's staged file hash is re-verified at apply
  time against the same immutable upload used at preview time; a mismatch (stale job, tampered
  file, or re-upload under the same id) is rejected, not silently re-previewed.
- **Zip bomb, symlink, and traversal protection.** BW-01 through BW-04 must retain and test the
  existing `lib/archive-helper.js` symlink/zip-slip/size/count-limit primitives; a new archive
  adapter (AES ZIP spike) must be validated against the same fixtures before replacing or wrapping
  the existing reader.
- **Restic credential isolation.** The restic repository password must never be derivable from, or
  interchangeable with, the portable-backup recovery key; a compromise or loss of one must not
  compromise or strand the other.
- **No silent data loss on conflict.** Identity/role conflicts during restore apply hard-block
  rather than silently picking a side; Room Reference conflicts require explicit keeper
  confirmation per the existing frozen semantics.

Applying the 🦎 Biologist and 🧑‍🔬 Zoologist personas: a keeper managing multiple enclosures must be
able to trust that a backup taken today can be restored months later without silently losing a
sighting, a care note, or sensor history for any one terrarium — partial or ambiguous restores are
an animal-welfare risk, not just a data-integrity nuisance, because they can hide a real husbandry
signal (a missed feeding note, a mis-restored humidity target) behind an apparently successful
restore.

## Validation

Applying the 🛠 Engineer persona's testing bar and the repository's existing gates:

### Every Blue Whale PR

- `npm test`
- `npm run test:backup-restore`
- focused Jest tests for the changed module(s)
- `npm run test:coverage:js` (100% branch/function/line/statement threshold on `lib/**` +
  `routes/**`)
- structure, lint, architecture, size, dead-code, complexity, and coverage-ignore gates from the
  complete local-CI orchestrator once it lands (Amora 2.0 A2-03)
- module-load contract tests (`tests/server-wiring-contract.test.js`) when a route or composition
  file changes

### Milestones touching archive/encryption/restore logic (BW-01 through BW-04, BW-09, BW-10)

- file-path and encrypted-archive security fixtures (symlink, zip-slip, traversal, zip-bomb,
  weak-encryption rejection)
- large real-shaped synthetic archive benchmark, run with a writable staging path
- interrupted/restart/disk-full/wrong-key drills
- independent 7-Zip/WinZip/Keka interoperability fixtures for BW-04

### Milestones touching BW-07 server-authority migration

- signed-header, credential-overlap, ACK-body, and constant-time comparison tests
- whole-batch duplicate/conflict and gap-marker contiguous-ACK tests
- immutable snapshot/hash, migration fence/watermark, projection identity, unmapped/mapped boundary,
  premap retirement, tail/resume, and exact projection/hash parity tests (PR3a through Gate3c)
- independent source-verifier and server-verifier implementation confirmed non-shared

### Milestones touching raw-media backup (BW-08)

- restic scratch backup/`check`/restore evidence against a JPEG-heavy append-mostly fixture
- interrupted-resume, `forget`, and `prune` evidence
- credential-rotation recoverability proof before retiring an old restic key

### Milestones touching UI (BW-06, BW-09)

- focused Vitest
- `npm run build:frontend`
- `npm run test:coverage:frontend`
- `npm run check:design`
- `npm run check:bundle`
- `npm run test:smoke`
- minimal canonical viewport checks and relevant standard/Arcadia visual tests

### BW-10 close

- Amora 2.0 Stage 3 exit gate: v1 and logical v2 archives restore through the same safe reader; a
  selected-terrarium migration preserves append-only observations and unrelated content; encrypted
  and unencrypted recovery drills pass independently of the source installation; authoritative
  server-authoritative sensor history restores with event identity/hash and replays idempotently;
  raw media
  restores to a scratch destination and verifies checksums before keeper-controlled merge;
  interrupted, disk-full, restart, conflict, and wrong-key scenarios fail visibly and safely.

## Execution, review, and worktree protocol

Blue Whale follows the shared Amora 2.0 implementation protocol; this section restates the parts
that apply directly to Blue Whale milestones so this tracker is self-sufficient during execution.

1. Fetch `origin` and confirm the latest `master` before starting any milestone.
2. Create each PR from a new worktree outside the active checkout, for example
   `git worktree add <worktree-path> -b blue-whale/<milestone> origin/master`. Never modify or
   clean a different, currently active checkout.
3. The Blue Whale core worker is the sole owner of the archive manifest, staging, restore-job, and
   key/destination contracts (BW-00 through BW-06, BW-09, BW-10). The Blue Whale sensor worker owns
   `sensors/**` for BW-07 and does not touch the archive format; app-side restore integration for
   BW-07 waits for the core contract to freeze. The Blue Whale media worker owns the restic
   benchmark/wrapper for BW-08 and never edits the archive format.
4. A milestone that touches a shared surface (`server.js`, `lib/server-route-wiring.js`,
   `package.json`/lockfiles, `Dockerfile`, Compose files, `DESIGN.md`, or the project index) is
   coordinated through the Amora 2.0 integration owner, rebased, and re-validated before merge —
   Blue Whale does not edit those files unilaterally.
5. Implement one milestone at a time. Run focused tests while iterating, then the full
   [validation](#validation) set for that milestone's category before opening a PR.
6. Update this tracker's milestone ledger and, when the change affects Amora 2.0's Stage 3 gate or
   dependency graph, update the Amora 2.0 tracker in the same PR.
7. Inspect the complete diff and self-review through all seven personas in
   [`docs/agent/review-planning-guide.md`](../agent/review-planning-guide.md) before requesting
   review.
8. Run a read-only code-review agent for every PR; run the security-review specialist for BW-01
   through BW-04, BW-07, and BW-08 (archive format, encryption/key handling, sensor-authority
   migration and machine-auth boundaries, and restic credential handling are security-sensitive).
9. Resolve findings and rerun affected gates before opening the PR as ready for review, with local
   evidence, rollback notes, this tracker's link, and any known deferrals stated explicitly.
10. After merge, refresh dependent worktrees from `master` and wait for the automatic `master` CI
    result before starting the next shared-contract-touching milestone.
11. Never use destructive git commands, modify live data, restart the shared server, or exercise
    real credentials without the matching Amora 2.0 hard-pause approval (this applies directly to
    the AES ZIP dependency selection, the recovery-key/restic-key export UX approval, and any
    coordinated shared-runtime restart needed for a disaster-recovery drill).

## Risk register and rollback

| Risk | Mitigation | Rollback posture |
| --- | --- | --- |
| Archive refactor (BW-01–BW-03) weakens existing security checks | Characterization fixtures (BW-00) captured before refactor; retain and re-test path/symlink/size/checksum checks at every step; security review required | Feature-flag or revert the file-backed job path; the existing whole-buffer export/restore remains the fallback until the new path's fixtures pass |
| Encrypted backups become unrecoverable | Recovery-key export blocks scheduling; required external-tool compatibility fixtures; documented key rotation | Do not enable scheduled encryption until BW-04's recovery-key acknowledgment flow is proven; manual encrypted backup remains passphrase-only and never persisted |
| Restore partially applies mid-crash | Immutable staged upload, write lock, atomic per-file writes, registry written last, durable journal/resume | A partial apply must resume or report a clearly bounded partial state; never silently continue as if complete |
| BW-07 migration duplicates or miskeys history | Immutable snapshot/hash, migration fence and frozen watermarks, projection-level deterministic legacy identities, map-verified outbox identity reuse, premap retirement evidence manifest, independent Gate3c verifier, and exact projection/hash parity | Keep Pi reads/authority; preserve target DB and checkpoints; disable cutover and GC until the mismatch is resolved |
| BW-07 authority schema v2 rollout fails after upgrade | Exact fingerprinted v1→v2 transaction with `synchronous=FULL`, real rollback/crash/lock tests, and all runtime state-query conversions in the same release | Old binaries intentionally reject v2. Disable authority ingest and the Pi sender, preserve the v2 DB and Pi outbox, and fix forward. Never restore a pre-upgrade DB after new telemetry has entered v2, because that would discard acknowledged canonical history. |
| Raw media backup fills disk | Blue Whale usage/free-space warnings (BW-06) and explicit, opt-in retention; no silent deletion | If restic is not viable after the BW-08 spike, record the rsync/snapshot fallback decision in the decision log rather than shipping unproven custom deduplication |
| Restic credential compromise or loss | Dedicated credential separate from the portable-backup key; mode-`0600` storage; required recovery export before scheduling; rotation proven recoverable before retiring an old key | Restic repository remains independently recoverable from its own credential; portable-backup recovery is unaffected by a restic credential incident, and vice versa |
| Structural files breach the 800/1200-line size ceiling | New Blue Whale modules land only after Amora 2.0's backend composition headroom (A2-01); size-gate checks run on every PR | A milestone that cannot fit stops and splits/extracts before merging rather than requesting a grandfathered size exception |
| Blue Whale milestone drifts ahead of Amora 2.0 structural/CI foundations | BW-01 explicitly depends on A2-01/A2-03 in the milestone ledger; BW-00 (fixtures/characterization) may start earlier as read-only evidence work | If a dependency is not yet merged, the milestone remains in fixture/spike form until it lands, rather than merging against an unready foundation |

## Decision log

Record every approved deviation, spike outcome, or hard-pause resolution here as it happens, so
this tracker stays the single durable record instead of scattering decisions across PR
descriptions.

- Plan approved: Blue Whale scope, data taxonomy, archive/restore architecture, encryption/key
  management approach, destination/scheduling/storage-dashboard design, server-authority sensor
  history, raw-media restic path, and the BW-00 through BW-10 milestone ledger are frozen as
  described in this tracker. BW-00/BW-01/BW-02 are merged; later milestones have not started.
- AES ZIP dependency selection (`@zip.js/zip.js` versus `archiver-zip-encrypted` + `zip.js` read
  fallback) is an explicit hard-pause point and remains **open** pending BW-04's compatibility and
  security evidence.
- restic viability (packaging, resource, and recovery evidence) is an explicit spike outcome and
  remains **open** pending BW-08; if it fails, the fallback decision is rsync/snapshot-based, not
  custom deduplication.
- BW-00 freezes exact v1 candidate filtering, root exclusions, archive limits, restore actions,
  blank-line loss, and final-newline behavior. V2 must not inherit the two line-fidelity defects.
- BW-01 stages each source once into mode-0600 immutable scratch, hashes and archives those exact
  bytes, validates the opened Linux descriptor against the canonical `NOTES_DIR` root after
  `O_NOFOLLOW`/regular-file checks, streams downloads, distinguishes disk-full, and retries failed
  artifact cleanup without touching source data. A staging-writer failure destroys the source
  readable before cleanup, preventing descriptors from accumulating across disk-full or other
  destination-write failures.
- BW-02 preserves the original synchronous endpoints while adding the preferred upload-once job
  path. Its integration and security reviews are complete, including immutable hash binding,
  mandatory preview, one confirmation, durable lock/journal recovery, disk-full behavior, and
  Demo isolation.
- BW-07 train amended: identity provisioning is pulled ahead of the Pi outbox as a new **PR1c**,
  leaving the configuration *authority cutover* in PR5a after PR4. Every buffered event must carry
  the generation and revision ids in effect when it was captured; stamping them at send time would
  relabel outage-buffered events into whatever generation is current then, which PR5b forbids. PR2a
  now depends on PR1c rather than on PR1 alone.
- BW-07 canonical payload v1 amended before any telemetry exists: it hashes exact code points,
  never calls host Unicode normalization, and rejects lone surrogates plus a frozen set of combining
  ranges. Node and Python disagreed three separate ways — `json.dumps` versus `JSON.stringify`
  number formatting, lone-surrogate escaping, and NFC itself, which depends on each runtime's
  Unicode version (Python 3.14 ships Unicode 16, Node 24 ships Unicode 17). Substituting `\p{M}`
  for NFC did not help because that is also a host lookup. Normalization now happens once at the
  authoring boundary and travels to the Pi in the config revision.
- BW-07 PR3-0 contract amendment approved (Oracle plan review, 2026-08-02; final must-fix
  resolutions applied 2026-08-02): frozen migration contract resolves all prerequisite ambiguities
  before implementation. Key decisions: (1) source row ≠ canonical identity — emission rules and
  all 11 frozen projection names frozen in feature contract. (2) Legacy identity: lowercase 64-char
  SHA-256 hex; preimage 6 length-prefixed u64-BE components: domain `bw07-legacy-event-v2`,
  namespace, table, pk-kind, pk bytes, projection name. (3) All 7 `sensor_readings` rows in scope;
  per-table coverage summary (no raw values) at PR3a. (4) PR3-1 introduces `staged`/`retired`
  generation states (current `registerProducer()` immediately deactivates old generation; current
  provisioning only works on active generations — PR3-1 must add staged lifecycle and extend the
  provisioning protocol); PR3-1 installs mapping, staged provisioning, activation authorization
  artifact, Pi fence command with crash-recoverable receipt, and server epoch-transition commit —
  all tested but no live transition during deployment. Epoch transition is a single event during
  Gate3c live-apply: freeze old generation → verify/retire 496 pre-map canonical events → Pi fence command+receipt →
  server epoch-transition commit → apply/resume through receipt watermarks. (5) Canonical event_id:
  lowercase 64-char SHA-256 hex over 4 length-prefixed u64-BE components: domain
  `bw07-canonical-event-id-v1`, producer_id UTF-8, generation_id UTF-8, sequence minimal decimal
  ASCII; lineage and mapping manifest carry same triple; verifier blocks any mismatch. (6) Premap
  retirement: exact 496-identity evidence manifest; no premap→sample pairing; all pre-map rows use
  legacy identity. (7) Mapping manifest canonical UTF-8 JSON with trailing LF, array sorted by
  legacy_id, exact key order including event_id, enumerating canonical triple + sentinel revision
  IDs and hashes; SHA-256 over exact artifact bytes. Expected ledger canonical JSONL sorted by
  legacy_id, keys `legacy_id`/`event_id`/`payload_hash`, SHA-256 over exact bytes. (8) Lineage
  table: full legacy identity ↔ canonical triple + projection + snapshot/dry-run binding + payload
  hash + raw/revision statuses. Checkpoint table: operation id, snapshot SHA-256, dry-run id,
  policy, manifest SHA-256, all watermarks, activation id (where applicable), required phase
  identifier. Phases: `pre-apply`, `premap-retired`, `epoch-transitioned`, `import-complete`,
  `gate3c-verified`. Sentinel revisions scoped per `(terrarium,label)`. (9) Source verifier and
  importer share no code; dry-run id: lowercase SHA-256 hex over 8 length-prefixed u64-BE
  components in fixed order: contract version `bw07-pr3-dry-run-v3`, snapshot SHA-256 hex,
  timezone, DST policy, allocation-policy SHA-256, pre-map-evidence SHA-256,
  mapping-manifest SHA-256, expected-ledger-root SHA-256. (10) PR3b:
  disabled apply only; no live apply before Gate3c. (11) Train: PR3-0 → PR3-1 → PR3a → PR3b →
  PR3c → Gate3c/live apply → PR4 only on exact pass. Evidence:
  `docs/features/blue-whale-bw07-authority.md` §"Legacy migration and Gate3c" and §"Ordered train".
- BW-07 PR5b Phase A amendment approved by Oracle (`ora-62 / ses_023e312eaffeG4Je71jKEKqj0z`):
  freezes the complete node-scoped operation, exact v3 boundary, map/reset rules, closing replay,
  bounded fairness, Pi recovery, offline scan merge, Room Reference staging, privacy-safe audit,
  default-off forward-only rollout, deployment order, first Owner checkpoint, and evidence matrix.
  This milestone changes documentation only; no schema/runtime implementation or live transition is
  authorized. PR4 and PR5a production evidence above remains unchanged.
- BW-07 Phase E routine assignment parity is Owner-authorized for implementation and dormant
  deployment after the completed one-scope canary. The approved scope is batched save,
  add/remove/relabel/channel move, separate start-fresh, and explicit two-step non-atomic cross-node
  moves. Heater rows remain immutable, unknown terrariums fail closed, and deployment must leave
  controls, publication, and enabled sync off. This authorization does not permit another live
  assignment transition. Browser retries of an already accepted exact operation must reach its
  durable replay before mutable registry/history/reference dependencies are consulted; genuinely
  new or conflicting requests still pass every current fail-closed validation.
- BW-07 V3 ACK forward-recovery amendment: operation `e30e...` is acknowledged/unblocked with durable
  artifacts; the Pi remains staged with no switch or receipt. Cancellation is forbidden. Node and Pi share
  a 65536-byte ACK response cap; a reachable near-cap eight-scope start-fresh shape produces a
  32528-byte ACK while every persisted/publication/artifact intermediate remains within 16384 bytes.
  Request, fetch, and receipt limits remain unchanged.
- BW-07 V10 Purpose Authority & Progressive Disclosure implementation is complete and independently
  approved. Purpose correction is backed by V10 versioning and immutable request/event ledgers;
  true repurposing remains Reassign/new series. The accepted Manage redesign replaces stacked row
  actions with one progressive-disclosure trigger, keeps exact authority in JavaScript state, and
  binds every Purpose request/refetch/import continuation to its exact lifecycle. Production V9→V10
  migration and Purpose activation remain separately unauthorized.

### PR5b Phase A evidence matrix

| Evidence area | Required proof | Owner |
| --- | --- | --- |
| Contract/domain | V7→V8 preservation; no-op and durable operation-id replay with no transition/pending slot/version advance; add/remove/relabel; channel replacement; calibration inheritance/defaulting; start-fresh; stale CAS; idempotency/conflict; cancel boundary; invalid reset subset; `preserve` policy; remove-all; re-add retired scope creates fresh producer/generation/fence 1 and never reactivates old identity; cross-node move is committed old-node removal then new-node add with no cross-node atomicity; global same-scope reservation race; independent-node concurrency | Node |
| Exact protocol | Cross-language v3 exact shapes; maximum escaped 64-code-point label proves config <=512 bytes; encoded fetch/ACK/receipt caps; complete nullable map/set hashes; authorization/grant/receipt vectors; credential rotation and signer binding | Node + Pi |
| Crash/recovery | Publication crash before local persistence with disabled reconciliation; byte staging; ACK and authorization loss/refetch; receipt-first restart/disable; switch/receipt; receipt storage/commit; exact lost-response replay | Pi + Node |
| Closing/fairness | Server maximum includes gap `range_end`; exact/missing retries through watermark; terminal above-bound; sealed old backlog globally bounded round-robin fairness | Node + Pi |
| UX/privacy | Offline scan merge/removal; Room Reference failure retention; no browser IDs/hashes/purge; audit identifier/hash-only; default-off controls; disable/rollback at every phase | Frontend |
| Rollout | Dormant parity; ordered deployment; first explicit Owner transition checkpoint; forward-only old binary/DB/fence/JSON boundaries; post-commit compensating generation; preserve PR4/PR5a evidence | Operations |

### PR5b Phase B evidence matrix

| Evidence area | Required proof | Owner |
| --- | --- | --- |
| V7 preservation and migration | Private production V7 backup table roots; exact row preservation; producer uniqueness rebuild; canonical node-version seeding; integrity/FK checks; one FULL `BEGIN IMMEDIATE` migration; SIGKILL before/after producer rebuild and migration commit; lock contention; exact pre/post crash states | Node + Operations |
| Inspector compatibility | V7 inspectors remain unchanged, preserve historical behavior, and reject V8; separate V8/current inspectors accept V8; old-binary rejection after migration | Node |
| Producer and operation domain | Fresh re-add never rebinds a retired producer; active-generation ownership plus pending reservations; complete 0–8 desired map, channel 0–7, UUID v4/variant, start-fresh exact revision-byte reuse; blocked overlay resumes unchanged phase and every phase/block/clear has a same-transaction state event | Node |
| Artifacts and credentials | Exact `9007199254740991` operation-lifetime validity; immutable singleton authorization/grant pair; unresolved published credential pins block revoke/finalize/delete; DB revoke/prove-unpinned → idempotent file delete → durable finalize; crash ordering never deletes a pinned secret | Node + Operations |
| Storage boundary | Canonical BLOB plus verified hash; table-category separation; schema-v8/canonical/domain module separation; no reconstruction of stored artifact bytes; prior Phase A and production evidence retained without private-value disclosure | Node + Operations |
| Migration-only compatibility | Oracle `ora-78` approval; `pr5a-active-config-v1` accepted only by V7→V8 migration with exact active capture acknowledgment and complete lineage/channel/scope/count validation; exact legacy revision id/payload bytes/hash carried into the seeded pointer; retained/start-fresh reuse; canonical bytes for add/relabel/channel change; normal V8/browser/machine/domain rejection; PR6a byte-preservation and post-V8 forward-only recovery | Node + Operations |

Phase B implementation evidence: B1 canonical boundary approved by Oracle `ora-76`; B2 V8 schema,
migration, inspectors, and secure dormant store approved by `ora-88`; B3 assignment storage and
credential lifecycle approved by `ora-90`. Owner approved strict paired revision conversion for a
channel change originating from a migrated legacy pair: both revision ids are new and calibration
numeric values are preserved under strict compact encoding. The five new Phase B modules pass 190
focused tests at 100% statement, branch, function, and line coverage; the combined authority suites
pass 261 tests. Dead-code, lint, size, architecture, complexity, project/docs, and diff gates pass. The
full repository suite passes all 5,575 tests and the separate broad coverage gate passes; the inherited
`npm test` global 100% threshold also fails unchanged on exact base `4884be1` because unrelated
pre-existing files remain below 100%. A private production
V7 copy migrated to V8 with all 25 V7 table roots and active pointer identities preserved, integrity
`ok`, and zero FK violations. Normal runtime remains V7; no live migration or transition is enabled.

## High-need deferred follow-ups

These are intentionally out of initial Blue Whale scope. Each must remain visible here — not
silently dropped — until its trigger condition is met.

| Follow-up | Trigger to revisit |
| --- | --- |
| S3-compatible backup destination | Filesystem/NAS adapter (BW-05) is stable |
| Terrarium id remapping during restore | Migrator-stage conflict evidence shows real keeper need |
| CV versus AI observation schema split | Mind Eye's protocol stabilizes and a real user need exists (joint Blue Whale/Mind Eye follow-up) |
| Automatic deletion defaults | Remains prohibited unless a later explicit product decision changes it |
| Generated-video backup | Remains excluded by design (regenerate after restore); revisit only if regeneration cost becomes a proven keeper burden |
| Split server backup/restore integration suite | Before BW-02 or BW-03 grows the existing near-soft-cap server suite |

## Related trackers

- [Amora 2.0](project-amora-2.md) — program tracker owning shared release-stage gates, structural
  foundations, and cross-project sequencing.
- [Project Amora](project-amora.md) — completed predecessor; established the current backup/restore
  primitives Blue Whale extends.
- [Project Mind Eye](project-mind-eye.md) — joint owner of the deferred CV/AI observation schema
  split follow-up.

## Portfolio reconciliation (2026-10-02)

> **Historical — superseded.** This 2026-10-02 reconciliation records the paused state before the
> BW-03 delivery. BW-03 selective manifest v2 is now complete and deployed in Gaia 3.10.0, and the
> owner's latest direction is BW-03-only with BW-07 deferred. See the
> [BW-03 integrated candidate review](#bw-03-integrated-candidate-review-2026-10-03) and the
> [Remaining milestone assessment](#remaining-milestone-assessment-2026-10-04) for current state.

- **Status:** Paused.
- **Delivered scope:** BW-00 (characterization), BW-01 (file-backed export jobs), BW-02 (upload-once restore jobs); BW-07 read, logical configuration, and Purpose authority are operational on schema V10 since release 2.1.29 with sync, publication, controls, and Purpose enabled (evidence through 2.1.36).
- **Deferred / paused scope:** Remaining BW-07 milestones (PR6a logical backup/restore, Gate6b recovery proof, PR6c retention/GC) remain unauthorized and paused; future backup expansion scope (BW-03 selective manifest v2, BW-04 AES ZIP encryption, BW-05 destinations and scheduling, BW-06 storage dashboard, BW-08 raw-media restic, BW-09 first-run restore, BW-10 disaster recovery drills) is paused pending owner direction.
- **Next trigger:** Explicit owner direction authorizing remaining BW-07 backup/recovery milestones or future backup expansion work.

## Execution reactivation and scope authorization (2026-10-03)

> **Historical — superseded.** This 2026-10-03 authorization event remains a durable record that
> BW-03 and BW-07 recovery were authorized. The BW-07 recovery part was subsequently deferred by the
> owner; the latest direction is BW-03-only. See the
> [BW-03 integrated candidate review](#bw-03-integrated-candidate-review-2026-10-03) and the
> [Remaining milestone assessment](#remaining-milestone-assessment-2026-10-04) for current state.

- **Status:** Active (Contract freeze and initial implementation phase).
- **Authorized scope:** Explicit owner direction authorized execution of selected backup, recovery,
  and operational scope:
  1. `BW-03`: Selective manifest v2 export and restore (category/terrarium filtering, line-exact JSONL
     preservation, safe v1/v2 reader).
  2. `BW-07` recovery and operations: PR6a logical backup/restore tooling and Gate6b independent scratch
     recovery proof.
- **Deferred scope decision:** PR6c retention policy, automated deletion, and Pi-side garbage
  collection are explicitly **deferred** and prohibited in this phase. The retention question is
  formally decided as deferred rather than an open blocker.
- **Paused scope:** All other future expansion milestones remain paused pending subsequent authorization:
  BW-04 (AES-256 ZIP encryption and key management), BW-05 (destinations and scheduling), BW-06 (storage
  dashboard and retention previews), BW-08 (raw-media restic incremental backup), BW-09 (first-run restore
  UX), and BW-10 (disaster recovery drills and exit gate).
- **Adjacent project status:** Project Babylon remains active under its own hardware provisioning phase
  without live actuation; Blue Whale reactivation operates independently and does not mutate Babylon.

### Architectural contracts and portable scope bounds

- **Archive safety limits:** The existing archive safety quotas remain strictly enforced: maximum 5,000
  files, 50 MB per-entry uncompressed limit, 512 MB total uncompressed extraction limit, and 512 MB
  multipart upload ceiling.
- **Streaming and upload-once foundation:** Disk-backed streaming export jobs (BW-01) and upload-once
  restore jobs with immutable SHA-256 hash binding and journaled staging (BW-02) are already implemented
  on `master`; they will not be re-implemented or replaced.
- **Reader compatibility:** The safe reader retains backward compatibility with v1 archives; v1 bytes
  and checksum verification remain operational. Protected resident profiles (v2) and keeper
  continuity (v2) retain their distinct formats and schemas outside the general archive manifest.
- **Portable data taxonomy:**
  - *Current care records:* Resident weights, length measurements, logbook notes, lifecycle protected
    profiles, and manual keeper photo uploads.
  - *Historical artifacts:* Original AI evaluations and historical report JSON/HTML artifacts are
    restored as original records; they are never re-generated during restore.
  - *Sensor telemetry:* Logical server history restored through a strict positive allowlist only. No
    live SQLite database files, WAL/SHM temporary files, machine authentication credentials, replay nonces,
    active lease tokens, writer coordinator states, or runtime process imports are permitted.
- **Scope claims constraint:** This phase does not claim activated storage scheduling, automated calendars,
  archive encryption, or restic raw-media backups.
- **Observable recovery outcome:** Execution targets a proven end-to-end flow from selective archive
  generation to dormant authority scratch recovery, verified by exact SHA-256 payload hashes, lineage
  records, and idempotent replay checks. No live database restoration, node generation activation, or
  data pruning may execute without separate explicit operator confirmation.
- **Deployment and migration boundaries:** Future deployment remains app-only following completed reviews
  and gates under user authorization. No code regime migration claim is made.

### Operational evidence and planning governance

- **Repository baseline:** Initial branch `feat/blue-whale-bw03` branched from `master` (`eb28f655`) with
  staged documentation updates from the preceding Babylon research pass.
- **Focused test evidence:** The parent test suite `npm run test:backup-restore` passed with 18 suites
  and 459 tests, plus a secondary filtered run passing 24 tests across 2 suites (with 47 tests and 1 suite
  skipped by explicit pattern), confirming 483 passing tests across the active backup/restore domain.
  Full 39-suite primary baseline validation remains qualified and running in the background.
- **Oracle planning guidance:** Initial review recommends two functional PRs (PR1: BW-03 selective
  manifest v2 and safe reader; PR2: BW-07 PR6a tooling and Gate6b scratch recovery proof) rolling into
  one combined release candidate. Active contract follow-up must avoid prematurely freezing internal field
  names before review.
- **Required validation gates:**
  - *Gate 1:* Archive format v2, v1/v2 safe reader, JSONL untouched line/whitespace byte fidelity,
    restore journal, and UI preview contract.
  - *Gate 2:* Sensor writer coordinator, coherent point-in-time export, credential exclusion, dormant
    authority target isolation, higher-fence enforcement, and replay risk verification.
- **Outstanding architectural determinations:** The exact physical mount path for the dormant scratch
  authority and the choice between real hardware vs simulated environment for Gate6b proof remain
  recorded as open architectural items to be validated during execution.
- **Specification placement:** The detailed technical feature contract for selective v2 archives will be
  authored separately in `docs/features/blue-whale-selective-backup.md`; it is not created in this project
  tracker update.

## BW-03 integrated candidate review (2026-10-03)

### Merge and release delivery

- PR #859 merged as `e63c84cb7188e17b1c27c47ef7c68ff93cba2fd5`, source tree
  `e781759e338f7d33c6547916b2d1a48ade5995f6`. Independent review approved the final completion-recovery
  delta; its exact full-gate condition passed all 39 commands and was independently reused
  (run `19fea524-9fc8-48ea-80d8-052f1ca92632`).
- Full smoke passed 177 tests; main visual passed 60 tests, with other blocking browser and visual
  suites passing. Runtime staging survives synthetic workspace resets; no gate was waived.
- The original Babylon provisioning documentation landed in the same functional PR. Its status
  remains hardware provisioning; this change does not purchase or actuate hardware.
- Release reservation PR #860 merged as `b5094a500cc6046036b823e511e3afc462c9ad04`; its exact-tree
  full gate passed all 39 commands (run `67eac893-c483-4c23-8a94-d192a64d57cc`). The append-only
  ledger binds 3.10.0 to the functional source above, not the later documentation commit.
- The BW-03 implementation branch and clean worktree were removed after exact merged-ancestor proof.
  The reservation branch/worktree were likewise removed. Hosted CI `37172050257` on the functional
  merge and `37174429104` on the reservation merge both passed all four jobs. Documentation
  closeout PR #861 merged as `31e5fa5ac709032c5c2060cd151d18450800f0bd`; its hosted CI
  `37179647224` also passed all four jobs. BW-07 remains deferred.

### Production delivery evidence (2026-10-04 UTC)

- Official non-publishing OCI rehearsal passed for `linux/amd64` and `linux/arm64`, including
  source/version/data-format metadata verification. Its disposable source and output were cleaned.
- Both legacy and Gaia (`mv2sa/gaia-terrarium-tracker`) GHCR namespaces published
  3.10.0 at index digest `sha256:4ae17a8c442d64300e947415f33ac0d965859f4dee617cd96e8237bb7c66b20c`.
  Independent dual-image and published-metadata checks passed. Platform children are amd64
  `sha256:82c734a3c4ca6bd4a5ce9b938d08889ca42cac1dc9660bc9d67341ceace3155a` and arm64
  `sha256:dd540b1900db53ada77ee38c8572a3f1da4fceb723efb97eae93a2619c7db196`.
- An isolated, network-disabled run of the exact published image proved selective archive v2,
  byte-exact malformed/invalid-UTF8 retained observation rows, unchanged source bytes, exclusion
  of an unselected enclosure, retained uploads despite disabled camera capability, checksum-verified
  selective restore planning, and packaged **Finish restore** recovery controls. All data was synthetic;
  this was not a live restore or a canonical sensor-recovery drill.
- Private pre-deployment notes ZIP and coherent SQLite Backup API authority snapshots were checksum
  verified and retained with restrictive permissions, alongside the unchanged private configuration
  backup. The notes ZIP is legacy v1, not a lossless BW-07 logical recovery proof.
- Fresh pre/post operational audits passed with schema V10, integrity OK, no FK violations,
  exact Pi/server parity, fresh telemetry and zero unresolved operations. The initial audit of an older
  backup failed its freshness check; a newly captured snapshot passed without relaxing the threshold.
- Deployed only Compose service `app` through the existing base/internal pair using the Gaia namespace
  digest above. Graceful stop exited 0 without OOM. Only `TERRARIUM_IMAGE_REF` changed; unrelated
  configuration, credentials, sensor authority and Pi runtime were preserved. Compose preflight passed
  with render binding `9313e244a79a1f1ef362558144be05570901f1559913893f1c87f3c55a559b11`.
- Live app reports 3.10.0 / `e63c84cb7188e17b1c27c47ef7c68ff93cba2fd5` / data format 2, healthy,
  zero restarts, UID/GID 10001:10001. No restore jobs or restore lock were present. Unauthenticated
  backup options and resident measurements returned 401; `/` redirected to authentication and
  `/api/version` returned 200. These checks do not claim an authenticated live keeper journey.
- Rollback target remains the prior 3.9.2 Gaia digest
  `sha256:f302fc40d2bd4da7b728c30d16e2f4c69ebaad9540cb727cbb657e7c21c25bf9`, using the retained
  private pre-update configuration and app-only recreation. Do not restore old data as part of image rollback.

### Keeper acceptance steps (download-only on live Gaia)

1. Sign in as Owner, refresh Gaia and confirm version **3.10.0**. Open Settings → Data & Support →
   Backup & Restore outside Demo Mode. Selection is global, not limited to the header enclosure.
2. Select one enclosure and leave mandatory Enclosure records enabled. For a small first download,
   deselect optional categories. Create/download the ZIP and check its completed coverage summary.
3. Create a second backup with Observations and, if wanted, Uploaded photos/Historical reports.
   Verify the summary reflects the chosen scope and omissions. Deselecting Observations excludes
   daily caretaker/resident notes; uploads can be included even when camera capability is disabled.
4. Keep the ZIP private: it is **not encrypted**. Sensor cache is not canonical server sensor history;
   raw camera media, timelapses, credentials and account state are outside this portable backup.
5. Do not upload/apply a restore on live Gaia for this acceptance check. Restore testing belongs in
   a disposable installation with synthetic data or an explicitly authorized private copy. There,
   preview the staged archive, check selection/checksums, then explicitly confirm the chosen mode.
   If completion persistence is pending, use **Finish restore** for the same job; do not re-upload.

Keeper execution of these steps is optional and not claimed as completed evidence. BW-03 delivery
is complete; the wider Blue Whale project is paused pending owner direction.

**Latest scope decision:** The owner deferred BW-07 until later. This delivery now ends with
BW-03 review, merge, release, deployment and keeper instructions. No logical sensor recovery,
Gate6b drill, authority activation or retention implementation is part of this wave. Earlier
combined-release planning below is historical and superseded by this decision.

### Historical pre-merge review checkpoint (superseded by delivery above)

The selective archive, upload-once restore adapter and keeper controls are implemented locally;
none is merged or deployed yet. The original Babylon hardware-provisioning documentation remains
part of the first functional change, without purchases or actuation.

- The baseline full gate passed all 39 commands and its exact-tree receipt was independently reused.
  The first attempt's prepared-toolset fingerprint race was resolved by serializing profile consumers;
  no integrity guard or repository policy was weakened.
- Independent focused evidence establishes v1 compatibility, exact retained observation bytes,
  registry-subset privacy, source descriptor containment, core care snapshots and staged restore.
  Keeper Vitest: 66 passed; focused visual: 3 passed across 12 normal/error/empty/limit baselines;
  isolated real export/preview/confirmed restore: 3 passed at desktop, 390px and 320px.
  These checks are not the final candidate's full-gate evidence.
- Oracle Gate 1 round 1 returned **Changes required**. Corrections in progress cover terminal applied
  state persistence, real quota-error details, uploadable and restorable archive closure, unchanged
  v1 preview/apply timing, qualified registry preservation and a verified observation-writer inventory.
- Daily caretaker/resident observation logs belong to the optional Observations category. The core
  description was corrected accordingly; no source records or selection policy were changed.
- Numeric precision is guarded at the archive boundary rather than introducing a registry-wide
  lexeme-preserving publisher. Unsupported archived values must fail visibly rather than round.
- Gate 1 approval, final exact-tree full gate, PR approval/merge and deployment remain owed.
  Canonical sensor history remains unavailable in this BW-03-only candidate.

### Gate 1 non-blocking follow-ups

These findings are recorded, not absorbed into the current milestone:

1. Reduce repeated full manifest/preview serialization in restore job checkpoints
   (`lib/restore-job-routes.js`, `lib/restore-job/apply-pipeline.js`): roughly quadratic record writes
   can amplify storage wear for thousands of files. Keep hash-bound reconstruction and durable resume.
2. Refresh cached selective previews when the keeper explicitly previews again; apply must continue
   to revalidate conflicts (`lib/restore-job-routes.js`).
3. Map excessive JSON nesting failures to a structured conflict without losing fail-closed behavior
   (`lib/json-number-exactness.js`, `lib/backup-registry-subset.js`).
4. Report odd Linux filenames and non-regular sources as explicit exclusions instead of failing the
   whole export (`lib/backup-v2-categories.js`, `lib/backup-selective-export.js`).
5. Aggregate deselected-file omissions by category/enclosure to bound manifest growth.
6. Avoid buffering an entire large download in the browser (`selective-export.js`); the existing
   Blob-based download pattern remains unchanged in this milestone.
7. Record the frozen v1 compressed-size/upload-cap mismatch separately; do not silently alter its
   established semantics while correcting v2 restorability.

## Resumption of BW-07 PR6a and Gate6b isolated recovery (2026-10-04)

> **Historical implementation checkpoint.** The authorization and default-off scope below remain
> durable decisions; the then-pending merge, deployment, and gate statements are superseded by the
> current delivery section at the top of this tracker.

The Owner has explicitly resumed full PR6a (logical backup and restore) and Gate6b (independent
scratch recovery proof). This latest Owner direction supersedes the earlier temporary BW-07 deferral
recorded during BW-03 delivery, while preserving all historical decisions and context.

### Approved scope and capability boundaries

1. **Default-off isolated capability:** Recovery operates strictly default-off on the dedicated
    private host mount `./data/sensor-recovery` (mapped to `/data/sensor-recovery` by the opt-in app
    overlay).
2. **Private read-only Backup API rehearsal:** Production-shaped rehearsals use coherent read-only
   Backup API snapshots into private scratch paths; while the Backup API may take read locks, it takes
   no agent domain writes and live production authority databases are never held for application maintenance.
3. **No live Pi rollout or activation:** No code is deployed to the Raspberry Pi, no live capture
   generation is switched, no production authority is activated, and no live credentials are created
   or mutated.
4. **No deletion or garbage collection:** PR6c retention policy, automated pruning, and Pi-side
   outbox garbage collection remain explicitly deferred and prohibited.
5. **No broad expansion:** BW-04 (AES-256 ZIP encryption), BW-05 (destinations and scheduling),
   BW-06 (storage dashboard), BW-08 (raw-media restic), BW-09 (first-run restore UX), BW-10 (disaster
   recovery drills), and broad PR7 remain paused.
6. **Implementation claim constraint:** The isolated candidate is implemented and has focused software
   and private-copy evidence; it is not yet merged, deployed, or closed. Gate 0 approved direction,
   not production activation. Final integrated approval and the full release gate remain required.

### Technical contract highlights

- **DLA positive projection:** Exhaustive classification of all 47 source V10 tables/columns into
  include (with codec), opaque_digest, or drop via `source-spec.js` and `spec.json`. Exact source tables
  include `sensor_events`, `sensor_gap_markers`, `sensor_migration_premap_exclusions`, `sensor_producers`,
  `sensor_generations`, `sensor_config_revisions`, `sensor_calibration_revisions`, `sensor_generation_revisions`,
  `sensor_staged_acknowledgments`, `sensor_migration_checkpoints`, `sensor_migration_checkpoint_watermarks`,
  `sensor_migration_premap_exclusions`, `sensor_migration_allocations`, `sensor_migration_lineage`,
  `sensor_migration_chunk_checkpoints`, and `sensor_migration_mapped_baseline`. Zero credentials, nonces,
  proofs, or signatures are exported.
- **Typed format representations:** Null `["N"]`, signed int64 INTEGER `["I", minimal_decimal]`,
  finite IEEE 754 REAL `["R", exact_16_lower_hex_binary64_bits]`, fatal UTF-8 TEXT `["T", canonical_base64]`,
  and BLOB `["B", base64]`. Framed domain-separated SHA-256 roots (not Merkle trees).
- **Three digest classes:** Recomputable projection roots, recomputable event/revision content hashes,
  and opaque source-artifact hashes (without authenticity claims).
- **Snapshot stability:** Exports require stable snapshots with zero unresolved assignment operations
  and zero staged capture generations or logical series.
- **Shared coordinator lock:** Maintenance export uses type `import`, owner `v10-logical-authority-export`,
  scope `all`, binds canonical metadata atomically before `held`, drains boundedly, captures snapshots through
  the SQLite Backup API with the exact coordinator row retained in the snapshot, and releases the live lock
  before encoding. Startup dispatcher positively releases only exact export states matching started identity.
- **Recovery Runtime (R1):** Dedicated scratch runtime (`application_id`/`user_version`) that rejects
  V10 and is rejected by V10 openers. Re-pairs existing nodes via fresh trust, Pi-attested atomic
  tail seals, and strictly higher fences. No invented `sensor_recovery_credentials` table (uses existing
  `sensor_node_credentials` and `sensor_recovery_nodes`).
- **Premap exclusion binding invariant:** The materializer copies ALL physical events into R1. Table
  `sensor_recovery_event_exclusions` (5-field FK, reading/1–62 CHECKs) is populated strictly during the
  materialized phase, and R1's canonical view anti-joins it as the sole deliberate V10 view difference.
  Retained prefix replay must add zero physical and zero canonical rows.
- **Historical seals and revisions:** Historical seals resolve from Gate 3 old watermarks
  (`sensor_activation_old_watermarks`) or V8 closing watermarks (`sensor_assignment_closing_watermarks`);
  both must agree when present, and absence of both blocks recovery.
  Historical revisions are stored and transferred strictly as read-only bytes/hash, not parsed as current
  profiles.
- **Fail-closed missing tails (D1):** Missing sequence intervals fail closed and block readiness
  without inventing gaps or fake ACKs. Uses real identity row counts and separate complete interval coverage.
- **Independent verification:** Python stdlib verifier (`tools/gate6b/verify_dla.py`) and real loopback
  harness are implemented; focused results and private-copy parity are recorded in the current checkpoint.
- **Feature specifications:** The full technical contract is in
  [`docs/features/blue-whale-bw07-recovery.md`](../features/blue-whale-bw07-recovery.md) and the security wire
  protocol is frozen in [`docs/features/blue-whale-bw07-recovery-protocol.md`](../features/blue-whale-bw07-recovery-protocol.md).

### Recovery execution block and handoff (2026-10-04)

- The roadmap refresh is already merged as PR #862 at `7ff85502`. Its local full gate and hosted
  CI run `37181861650` passed; the primary checkout remains clean on that `master` baseline.
- Gate 0 architecture and the G5 protocol contract are approved, not implementation acceptance.
  G2 snapshot/coordinator work passed 156 focused tests with strict full coverage, including the
  required compatibility corrections. G1 still requires constraint-audit and closure-validation fixes.
- Writer tasks repeatedly returned `No Antigravity account available (all rate-limited or disabled)`.
  Audit, closure and Python acceptance each exhausted three bounded attempts. Owned-artifact checks
  at 15 and 45 seconds confirmed no delayed edits; no further identical retries were launched.
  Stale final attempts were cancelled without deleting files or waiving required validation.
- Direct bounded fixes preserve unrelated partial files, remove a signature-only verification bypass,
  prevent internal channel metadata entering wire scopes, and enforce canonical envelope bytes for
  Buffer input. The latest Node/path focused run passed 82 tests; incomplete coverage and remaining
  security findings mean this is **not** a release candidate.
- Recovery publication still needs verified allocation/binding identity, positive DLA validation and
  complete durability checks. Node context and replay helpers need full digest/map/seal/pending-attempt
  binding. Python acceptance has four failing tests and an unverified new context module. These
  findings remain must-fix; no logical archive, dormant restore, R1 cutover or Gate6b proof is claimed.
- All new work remains uncommitted in the isolated integration worktree. No new feature PR, merge,
  release, deployment, production snapshot, recovery mount provisioning, live Pi change, production
  activation, credential mutation or deletion occurred during this execution.
- Resume after writer-provider access is restored: reconcile preserved artifacts, complete the
  outstanding foundation/security fixes, obtain final G1 and implementation approvals, then build
  streaming archive/job integration and isolated R1/Pi proof. Independent verification, qualified
  private-copy rehearsal, final exact-candidate gates, PR/merge, app-only deployment and test
  instructions remain owed in that dependency order. Authorization boundaries are unchanged.

### Recovery execution resumed after provider recovery (2026-10-04)

The Owner reported provider readiness and requested continuation after Build mode was restored.
The preserved integration worktree was rechecked without discarding changes or repeating unchanged
approvals. Fresh bounded writers own disjoint DLA constraint auditing, closure validation,
Node/Python conformance, and private target publication security. Failed or cancelled sessions are
not reused. The original evidence requirements and remaining review budgets are unchanged.

The provider pause is no longer the current execution state. Material G1 and recovery-security
findings still require implementation and independent verification before dependent archive/restore
and R1/Pi proof work. The shared coordinator remains verified; no production restore, Pi rollout,
live activation, credential change, deletion, feature merge or deployment is implied by resumption.

### Retired pre-implementation rehearsal draft

The following section is retained solely as the historical draft, superseded by runbook section 13.
**Do not execute these old commands:** they contain placeholders, unsupported verifier arguments,
and incomplete ownership/capture checks. They confer no runtime authorization.

#### Historical draft: dormant recovery rehearsal

This section provides operational procedures for non-destructive rehearsal of the Dormant Logical
Authority (DLA) export and isolated recovery verification. This procedure is strictly non-destructive:
it creates no live Pi generation, deploys no code to the Pi, activates no production authority,
modifies no live credentials, and executes no data deletion or garbage collection.

### Rehearsal safety boundaries

1. **Mount isolation**: The recovery target is mounted exclusively at the dedicated host directory
   `./data/sensor-recovery` (mapped to `/data/sensor-recovery` inside maintenance containers). It must
   be owned by UID/GID `10001:10001` with mode `0700`. It must be distinct from `./data/sensor-authority`,
   `./data/notes`, and all other production mount roots.
2. **Read-only live authority**: When testing export against a production-shaped dataset, the live
   authority database must be opened read-only through the SQLite Backup API (`db.backup()`) into a
   disposable private rehearsal directory. The live database is never held or mutated directly.
3. **No production activation**: DLA artifacts are inert evidence. The isolated Recovery Runtime (R1)
   must use disposable scratch files on `/data/sensor-recovery` and must never point to the active
   `sensor-authority.db`.
4. **No live credentials**: All rehearsal workflows use mock or freshly generated disposable test
   credentials. Live node credentials are never exported, staged, or passed to rehearsal containers.

### Step 1: Pre-flight the recovery mount

Verify the dedicated recovery directory exists with correct mode and ownership on the host:

```bash
umask 077
recovery_host="./data/sensor-recovery"
mkdir -p "$recovery_host"
chmod 0700 "$recovery_host"
# Confirm ownership matches the application container UID/GID (10001:10001 in production).
stat -c '%a %u %g %n' "$recovery_host"
```

### Step 2: Coherent read-only snapshot for rehearsal

To rehearse export against current authority data without interrupting writers or stopping services,
capture a coherent read-only snapshot into a private rehearsal workspace using the SQLite Backup API.
While the read-only Backup API may take SQLite read locks during page copying, it executes no agent
domain writes or live application maintenance:

```bash
image_ref="ghcr.io/mv2sa/gaia-terrarium-tracker@sha256:<reviewed-digest>"
authority_host="<absolute-production-sensor-authority-directory>"
rehearsal_host="<absolute-private-rehearsal-directory>"

docker run --rm --network none --read-only --user 10001:10001 \
  --mount type=bind,src="$authority_host",dst=/source/sensor-authority,readonly \
  --mount type=bind,src="$rehearsal_host",dst=/rehearsal/sensor-recovery \
  --tmpfs /tmp:rw,noexec,nosuid,nodev,uid=10001,gid=10001,mode=0700 \
  "$image_ref" node - /source/sensor-authority/sensor-authority.db \
    /rehearsal/sensor-recovery/snapshot.db <<'NODE'
'use strict';
const Database = require('better-sqlite3');
const source = process.argv[2];
const dest = process.argv[3];
const db = new Database(source, { readonly: true, fileMustExist: true });
try {
  db.backup(dest);
} finally {
  db.close();
}
NODE
```

### Step 3: Execute non-destructive DLA export drill

Run the export operator against the coherent rehearsal snapshot. The coordinator lock is acquired
under coordinator type `import`, owner `v10-logical-authority-export`, and scope `all`, binding
canonical metadata atomically before draining. The held snapshot retains the exact coordinator row,
which is omitted only during subsequent DLA logical projection:

```bash
docker run --rm --network none --read-only --user 10001:10001 \
  --mount type=bind,src="$rehearsal_host",dst=/data/sensor-recovery \
  --tmpfs /tmp:rw,noexec,nosuid,nodev,uid=10001,gid=10001,mode=0700 \
  "$image_ref" node - <<'NODE'
'use strict';
// Export drill invokes exportDla against the rehearsal snapshot.
// Validates positive projection, NDJSON serialization, and manifest checksums.
// Emits sanitized summary omitting private host paths.
NODE
```

### Step 4: Run independent verifier drill

Run the independent Python verifier against the generated rehearsal archive (planned Gate 6
acceptance requirement; does not claim pre-existing verifier implementation):

```bash
python3 tools/gate6b/verify_dla.py \
  --archive "<path-to-rehearsal-archive.zip>" \
  --spec lib/sensor-authority-dla/spec.json \
  --expect-dormant
```

Confirm that all projection roots match, zero credential artifacts are present, and opaque artifact
hashes are recorded as unverified references.

## Owner plan amendment: Server-only completion roadmap and 19 workpackages (2026-10-06)

On 2026-10-06, the Owner established a binding plan amendment restructuring the completion roadmap
for Project Blue Whale. This decision establishes the server as the definitive source of truth for
canonical sensor history and durable application state, removes physical Raspberry Pi qualification
and rollout from the completion requirements of Blue Whale, and decomposes the remaining macro
milestones (`BW-04` through `BW-10`) into 19 granular, dependency-aware workpackages (`BW-C01`
through `BW-C19`).

### Owner decision: Server as Sole Source of Truth (Server SoT)

The amendment below defines required completion/security boundaries, not a claim that every current
export already achieves them. BW-C01's source characterization and open gaps are recorded in the
[coverage contract](../features/blue-whale-bw-c01-coverage-recovery-contract.md), including the current
nested-secret exclusion gap in Section 4.6. Remediation ownership is open; no live leakage was inspected
or established.

1. **Server-only completion boundary:** The server is the sole Source of Truth (Server SoT) for
   canonical sensor history and durable application data (care records, observations, notes, resident
   profiles, core branding, and uploaded media). Raw camera photos and image provenance stored on
   canonical `TIMELAPSE_DIR` roots (including external or dedicated mounts) remain part of the complete
   data inventory and are backed up separately through the raw-media pipeline. The Raspberry Pi local
   outbox is a delivery buffer, not a source of truth; Pi outbox preservation is an optional stronger
   RPO guarantee. No Raspberry Pi operating-system backup, hardware qualification, physical sensor
   node rollout, or hardware re-enrolment milestone/dependency is required for Blue Whale disaster
   recovery completion.
2. **Physical operations decoupled:** Raspberry Pi reinstallation, hardware provisioning, and active
   sensor trust re-enrolment are separate, optional, owner-gated operational procedures outside the
   19 Blue Whale disaster recovery workpackages. No Pi milestone sneaks back into the completion scope.
3. **Backup completion guarantee:** Disaster recovery backup completion requires that all intended
   durable server and application data, canonical sensor history, and managed media are fully recoverable
   **as of the backup snapshot timestamp**, without requiring the original physical Raspberry Pi or any
   retained Pi-side cache. Achieving complete backup status guarantees historical data restorability;
   it does not claim live hardware or physical production sensors are already reconnected and active.
4. **Post-snapshot telemetry disclosures:** If the Raspberry Pi survives an incident and its local
   outbox contains unacknowledged telemetry recorded after the backup snapshot, that post-snapshot tail
   may optionally be replayed to recover additional readings (an optional stronger guarantee). However,
   any telemetry gap or data loss occurring after the backup snapshot timestamp must be explicitly
   disclosed. The system must never invent missing data, synthesize dummy gap markers, or emit synthetic
   ACKs, and must never present a false `READY` state.
   **BW-C01 clarification:** The optional retained tail may also contain readings previously acknowledged
   by the lost server. The reference to unacknowledged telemetry above is not an exhaustive replay scope;
   neither kind of retained cache becomes a completion prerequisite.
5. **Current R1 strict full-tail D1 runtime remains untouched:** The deployed 3.11.0 Recovery Runtime
   (R1) and its strict full-tail fail-closed contract (contract Section 6.6) remain valid and completely
   untouched in production. The current runtime does not permit missing tails; any sequence gap between
   archive and replay strictly blocks readiness. A proposed "backup-point historical/read readiness" mode
   (separating historical query readiness from live ingest readiness) is a future reviewed implementation
   (`BW-C04`); the current runtime must not be described as already supporting this mode.
6. **Open Milestone BW-07 production recovery handover:** Gaia 3.11.0 delivers an isolated, dormant DLA
   and R1 recovery foundation. The host profile currently enforces this off state; enabling export is not
   a simple flag flip. Restored Dormant Logical Authority (DLA) databases cannot simply be renamed to
   `sensor-authority.db` or mounted as active V10 databases. Production recovery handover to an active,
   queryable state on a newly installed server is planned, reviewed work (`BW-C02` and `BW-C04`), leaving
   live production data unaffected.
7. **Unchanged security and credential boundaries:** Restoring a backup never activates authority,
   never imports live credentials, and never replays heater or environmental control commands. Fresh
   authentication credentials, secrets, and pairing tokens require separate, manual reprovisioning and
   remain strictly excluded by the frozen archive contract. Existing strict live recovery guards and
   historical decisions are preserved without weakening.

### Architecture invariants and non-negotiables

- **Implementation baseline:** No BW-04 encryption, restic integration, or automated backup runtime
  is currently implemented in the codebase. All remaining outcomes require deliberate, reviewed delivery.
- **Append-only JSONL:** Persisted `*-observations.jsonl` data remains strictly append-only. Export
  and restore operations must never rewrite, reorder, or truncate source records.
- **Media separation:** Raw original camera media is backed up incrementally and stored separately from
  the portable ZIP archive; generated timelapse videos are never backed up because they can be
  regenerated deterministically from raw frames.
- **Data inclusion boundaries:** Core branding, resident profiles, and uploaded media are included
  according to the registry; observations and analysis remain an indivisible format.
- **Security exclusion boundaries:** Passwords, passkeys, `.env` files, server session secrets, machine
  keys, and provider SMTP/API credentials are never portable and never included in backups. Restoring
  an archive must never silently activate schedules, destinations, or automated deletion.
  This is a required invariant. Current path-based exclusions do not detect every misplaced secret in
  a registered terrarium; the coverage contract's Section 4.6 records that gap with remediation owner
  open and no evidence of live leakage. It does not weaken the invariant or authorize a wildcard policy.
- **Domain extensibility:** Arbitrary terrariums and generic resident fields (`resident_sighted`,
  `resident_notes`) remain non-negotiable repository contracts.
- **Deferred items preserved:** Object storage (S3), terrarium remapping, and computer-vision schema
  splits remain deferred follow-ups; they are not required for Blue Whale completion.
- **Fault domain realism:** A NAS or secondary destination mounted on the same physical disk or failure
  domain does not constitute disaster protection; operational instructions must acknowledge the need
  for an independent copy.
- **Archive size quotas:** Current limits (maximum 5,000 entries, 50 MiB chunk size, 512 MiB total upload
  payload) remain binding. Future adjustments for growing datasets require measured, reviewed rationale
  and must not remove safety protections.

### 19 Workpackages (BW-C01 through BW-C19)

> **Historical 19-workpackage baseline (2026-10-06; superseded by 20-package amendment below):** The original 19-workpackage table below is preserved verbatim as dated planning history. The Owner has since approved dedicated package `BW-C20`, selected Option B roadmap dependencies, resolved format marker bootstrap responsibility to `BW-C04` (consumed by `BW-C17`), and authorized a bounded synthetic feasibility spike; see the [Owner decision: BW-C20 shared package approval, Option B roadmap amendment, and synthetic evaluation spike (2026-10-06)](#owner-decision-bw-c20-shared-package-approval-option-b-roadmap-amendment-and-synthetic-evaluation-spike-2026-10-06) and the [Current 20-workpackage dependency table (Option B)](#4-current-20-workpackage-dependency-table-option-b) below.

Each workpackage below represents an AI orchestration planning unit targeted at **4–6 hours** per block
(this is an orchestration planning unit, not a guaranteed deadline; work may finish sooner or carry
review/risk findings further; baseline 76–114 hours + 2–4 contingency blocks of 4–6 hours; approval,
library spikes, or human availability can extend).

Approved macro milestone IDs (`BW-04` through `BW-10`) are preserved; the 19 packages map directly into
those legacy containers without deleting or renaming them.

| ID | Macro ID | Workpackage Name | Scope summary | Dependencies | Concrete observable done condition |
| --- | --- | --- | --- | --- | --- |
| BW-C01 | BW-03, BW-10 | Coverage + snapshot RPO/DR contract inventory | Inventory all server data roots/sources (observations, care records, notes, photos, sensor authority DB, config/calibration revisions, migrations, exclusions); define inclusions/exclusions, size budgets, support matrix, formal RPO/RTO targets, fault matrix (server crash, host loss, disk failure, Pi offline, network partition), and baseline data scale. | None (foundation) | Comprehensive data inventory table; formal RPO/RTO specification; disaster fault matrix; documented read-only proof methodology requiring zero current production inspection. |
| BW-C02 | BW-07 | Operational canonical history BACKUP profile | Review and implement safe runtime export profile for canonical sensor history from live V10 schema without active authority or hardware activation; archive currently OFF and host profile enforces OFF (not a simple flag flip). | BW-C01 | Safe, reviewed configuration profile allowing server canonical history export; export operates with `SENSOR_AUTHORITY_ARCHIVE_ENABLED=1` in non-destructive, read-only mode; live authority and acquisition unaffected; host profile validation ensures no active authority/hardware activation; unit/integration tests prove export succeeds without Pi interaction. |
| BW-C03 | BW-07 | Historical + repeat recovery coverage privately | Rehearse repeatable export and DLA materialization against actual production-scale historical dataset in private scratch without hardware deployment; assert 100% preservation of physical events, canonical views, revisions, and exclusion identities matching the snapshot (the 146,811 events and 496 exclusions from Gate 6b remain historical receipt metadata, not a universal requirement for arbitrary datasets). | BW-C01, BW-C02 | Repeatable export and DLA materialization on private production-shaped dataset; exact event count, revision hashes, and exclusion identities matching selected snapshot verified; zero data loss; zero hardware deployment or live Pi interaction. |
| BW-C04 | BW-07, BW-09, BW-10 | Backup-point authority restore / readiness and new install handover | Implement backup-point authority restore and read-only query readiness on a fresh installation without original Pi dependency; decouple historical query readiness from live ingest readiness; no UI "Activate" by default; active sensor trust beyond backup completion is separate ops. | BW-C01, BW-C03 | Restored database serves historical queries, charts, trends, and reports up to the backup timestamp; readiness API exposes backup-point read readiness; live sensor ingest remains disabled/pending fresh sensor re-enrolment; no UI "Activate" button by default; no original Pi or Pi cache needed. |
| BW-C05 | BW-04 | AES interoperability spike | Evaluate AES-256 ZIP libraries/adapters against external tools (Gaia app, 7-Zip, WinZip, Keka; investigate and document stock Linux unzip / Windows Explorer compatibility where unsupported, which is not mandatory success per original contract); identify streaming and bounded-memory capabilities; decision hard pause before implementation. | BW-C01 | Spike report with empirical tool-compatibility matrix; ZipCrypto explicitly rejected in code and documentation; stock unzip limitations documented; bounded-memory proof; formal decision-gate document awaiting Owner authorization. |
| BW-C06 | BW-04 | Encrypted safe bounded-memory export / restore codec | Implement streaming AES-256 ZIP export and restore codec adhering to bounded-memory rules (streaming/chunking, no full archive in memory, <=50 MiB chunks, <=512 MiB total size). | BW-C05 (Owner authorization) | Streaming encryption/decryption round-trip tests pass; memory usage remains bounded during 512 MiB archive creation/extraction; corrupt or invalid ciphertexts fail cleanly without partial corruption. |
| BW-C07 | BW-04 | Protected keys, recovery-export ack, rotation | Implement key management for encrypted archives: generate protected keys, require explicit operator acknowledgment of recovery keys on export, handle key rotation, enforce transient-only manual passphrase handling (never persisted to disk or logs). | BW-C06 | Recovery key generation and export acknowledgment UX verified; manual passphrase never stored in plaintext, DB, or logs; lost-key flow is explicit and irreversible; rotation tests pass. |
| BW-C08 | BW-06 | Capacity / free-space preflight + growing size quotas | Implement non-destructive free-space preflight (`statfs`) and capacity validation before export or restore; handle growing size quotas without silent omissions or truncation (technically parallel with BW-C05; macro dependency BW-06). | BW-C01 | `statfs` preflight verifies adequate destination/staging space before initiating export/restore; `ENOSPC` detected and handled gracefully; zero partial file residue on abort; existing quotas (5k entries, 50 MiB chunk, 512 MiB upload) enforced and audited. |
| BW-C09 | BW-05 | Local / NAS atomic verified destinations / separate fault domain | Support secondary backup destinations (local directories, mounted NAS) in separate fault domains; enforce atomic writes (temp file + rename), post-write checksum verification, and fault domain acknowledgment (warning when destination is on same physical disk). | BW-C07, BW-C08 | Configured destination receives atomic backup copies; SHA-256 checksum verified after copy; destination failures report clearly; UI/CLI acknowledges whether destination is in a separate fault domain. |
| BW-C10 | BW-05 | Explicit opt-in restart-safe scheduling / missed run / idempotency | Implement scheduled automated backups: disabled by default, explicit opt-in only, restart-safe job tracking, missed-run handling, idempotent execution; restore does NOT activate scheduling or destinations. | BW-C09 | Scheduler disabled by default; survives application restarts without duplicate runs; missed runs caught up safely; restoring an archive leaves schedules and destinations disabled. |
| BW-C11 | BW-06 | Backup health / storage UX | Backup health and storage dashboard: display last success timestamp, integrity check results, next scheduled run, key failure alerts, per-category storage usage breakdown (care notes, media, sensor history, database). | BW-C08, BW-C10 | Storage UX renders category breakdown, free disk space, backup health status, and key/schedule alerts using Picasso design tokens; accessible empty/error states; no unreviewed styling. |
| BW-C12 | BW-08 | Restic viability JPEG heavy benchmark | Benchmark restic viability on JPEG-heavy camera media directories; evaluate deduplication ratio, snapshot performance, repository initialization, and memory bounds on target hardware; fallback decision gate. | BW-C01, BW-C09 | Benchmark report with empirical timings and storage metrics on raw camera photos; decision gate document recommending proceed with restic or fallback to standard rsync / snapshot-based copy (no custom deduplication or proprietary archiver). |
| BW-C13 | BW-08 | Incremental raw camera / provenance backup | Implement incremental raw camera media backup using isolated repository secrets (never derived from portable backup encryption keys); separate original raw media from ZIP; preserve image provenance and metadata; exclude generated timelapses (regenerated on demand). | BW-C12 (Owner authorization) | Incremental camera backups capture raw frames and provenance without re-uploading existing files; timelapse videos excluded; restic password stored in isolated protected secret; password rotation verified. |
| BW-C14 | BW-08 | Checksummed raw media SCRATCH restore explicit merge | Raw media restore into dedicated scratch directory; verify checksums of restored frames; explicit confirmation before merging into live media directories; never directly overwrite live files without validation. | BW-C13 | Restored media staged to isolated scratch directory; SHA-256 integrity verified; dry-run merge preview shows added/conflicting files; explicit merge copies files non-destructively; no silent overwrites. |
| BW-C15 | BW-05, BW-06, BW-08 | Opt-in portable / media retention preview + audit | Retention policy engine for portable backup archives and raw media snapshots: opt-in only, no automatic deletion by default; provide dry-run retention preview and explicit audit trail before any prune. | BW-C10, BW-C11, BW-C14 | Default policy is NO automatic deletion; configured retention rules display exact candidates in preview; pruning requires explicit confirmation and logs an audited event; pinned/latest backups protected from deletion. |
| BW-C16 | BW-07 PR6c | Proof-bound SENSOR retention / GC | Server-side sensor authority event retention and pruning: preserve all unacknowledged tails, preserve needed historical migration evidence (Gate3c lineage, exclusions); require independent proof before pruning canonical events; no automated deletion. | BW-C04, BW-C15 | Retention operator requires validated backup proof before candidate pruning; unacknowledged sequences, active generations, and historical exclusion rows protected; dry-run preview shows exact row counts; audit log recorded. |
| BW-C17 | BW-09 | First-run / unified restore UX | First-run onboarding restore and unified restore interface: support restoring portable archives (v1, v2, encrypted), handle conflicts, unsupported versions, corrupted archives, and resumable uploads gracefully (technically can run parallel to retention once BW-C04, BW-C07, and BW-C14 are satisfied). | BW-C04, BW-C07, BW-C14 | Keeper can restore from backup during initial onboarding; unified restore handles v1/v2 plain and encrypted archives; accessible error handling for bad passphrases, conflicting terrarium IDs, and corrupted files; single primary CTA per view. |
| BW-C18 | BW-10 | Fresh-install disaster drill | End-to-end disaster recovery drill on a fresh server instance without access to old server or original Raspberry Pi: restore both encrypted and unencrypted backups; recover all intended care records, observations, photos, and sensor history as of snapshot; verify application operates normally with freshly created credentials. | BW-C17 | Documented drill receipt proving 100% recovery of intended application data on a clean host; zero dependence on old server files or Pi; historical sensor data queryable; new credentials provisioned manually. |
| BW-C19 | BW-10 | Failure / restart / disk full / corrupt / wrong key / missing destination drill evidence | Comprehensive negative-scenario disaster recovery drills: process crash/restart during export and restore, simulated disk-full (`ENOSPC`), corrupted archive payloads, incorrect encryption keys, missing destination paths, and terrarium ID conflicts; final project closure verification. | BW-C18 | Drills prove system fails safely and cleanly in all negative scenarios without data corruption or hung locks; actionable error messages in UI/logs; final Blue Whale project closure sign-off evidence compiled. |

### Delivery sequencing and recommended tranches

1. **Tranche 1 (Operational Encrypted Scheduled Off-Host Server/Application Backup Foundation):**
   - Blocks: `BW-C01`, `BW-C02`, `BW-C05`, `BW-C06`, `BW-C07`, `BW-C08`, `BW-C09`, `BW-C10` (8 planning blocks).
   - Rationale: Establishes a solid server and application backup foundation: comprehensive inventory,
     safe canonical history export profile, AES-256 encryption, capacity preflight, off-host NAS
     destinations, and opt-in automated scheduling. This is a functional server/application backup
     foundation, not complete production-grade disaster recovery (which requires subsequent media pipelines,
     retention, and end-to-end drills).
   - Note on `BW-C08`: Capacity preflight is technically independent of the AES spike and could proceed
     in parallel; however, macro dependency `BW-06` remains the documented approved sequence.
2. **Tranche 2 (Historical/Repeated Recovery, Backup-Point Readiness, Storage Health, and Raw Media):**
   - Blocks: `BW-C03`, `BW-C04`, `BW-C11`, `BW-C12`, `BW-C13`, `BW-C14` (6 planning blocks).
   - Rationale: Proves repeated historical dataset preservation, implements backup-point authority
     restoration and read-only readiness, adds storage dashboard visibility, benchmarks and implements
     the incremental raw camera media backup pipeline, and delivers scratch-merge restoration for photos.
3. **Tranche 3 (Retention Governance, Unified Restore UX, Disaster Drills, and Project Close):**
   - Blocks: `BW-C15`, `BW-C16`, `BW-C17`, `BW-C18`, `BW-C19` (5 planning blocks).
   - Rationale: Introduces audited, opt-in retention governance for archives (`BW-C15`) and proof-bound
     sensor retention (`BW-C16`, executed after `BW-C04` and `BW-C15`), integrates first-run onboarding
     restore (`BW-C17`, which can technically proceed in parallel once `BW-C04`, `BW-C07`, and `BW-C14`
     are satisfied), and executes full positive and negative disaster drills on clean hardware (`BW-C18`,
     `BW-C19`) to achieve final Project Blue Whale sign-off.
4. **Execution rule:** The next session starts on **`BW-C01` ONLY**. Starting `BW-C01` does not authorize
   archive enablement, writing encryption code, or beginning `BW-C02`.

> **Historical execution brief retained:** The original Owner-approved BW-C01 handoff below is
> preserved as planning evidence. Its next-session instruction is superseded by the dated BW-C01
> milestone receipt that follows; it does not authorize a second execution or any later package.

## Clean handoff to next session: BW-C01 execution brief

This section provides the ready-to-execute brief for the next agent session.

- **Next workpackage:** `BW-C01` — Coverage + snapshot RPO/DR contract inventory.
- **Planning unit:** 1 block targeted at 4–6 hours (planning unit, not a guaranteed deadline; work may
  finish sooner or carry review/risk findings further).
- **Scope:**
  1. Complete inventory of all server-side data roots, databases, files, and stateful directories
     derived strictly from code and configuration contracts (configurable `NOTES_DIR`, sensor authority
     database, registered terrarium photos, project branding, uploaded media, and external canonical
     `TIMELAPSE_DIR` roots).
  2. Explicit inclusion vs. exclusion classification (documenting why auth, session tokens, machine
     credentials, and `.env` files are excluded).
  3. Propose owner-chosen Recovery Point Objective (RPO) and Recovery Time Objective (RTO) targets for
     each data category. The snapshot recovery point guarantee is already approved; backup frequency
     and RTO options require an explicit Owner decision rather than silent assumptions.
  4. Comprehensive disaster fault matrix covering: total host loss, server crash mid-export, disk
     corruption, missing Raspberry Pi, network partition, and storage exhaustion.
  5. Baseline data scale metrics (row counts, file sizes, chunk quotas, memory limits) derived from
     existing code, fixtures, and sanitized receipts, without opening live production databases.
- **Inputs:**
  - Concrete codebase contracts: `lib/services/backup.js`, `lib/backup-v2-categories.js`,
    `lib/source-ownership.js`, `lib/sensor-authority-dla/source-spec.js`, `lib/backup-registry-subset.js`,
    current archive category classifications, and `docs/backup-restore-semantics.md`.
  - Existing database schemas (V10 sensor authority, notes JSONL format).
- **Outputs:**
  - Formal inventory specification.
  - Concrete support matrix and sizing budgets.
  - Proposed RPO/RTO decision options for owner selection.
- **Acceptance criteria:**
  - Inventory accounts for all known data roots without omission.
  - Proposed RPO/RTO targets clearly defined per category for owner decision.
  - Fault matrix covers all identified failure modes.
  - Read-only proof methodology documented; strictly **no current production inspection** or live
    environment mutations.
- **Owner gates:**
  - Documentation-only planning analysis; NO production code changes, NO archive flag activation,
    NO credentials operations, and NO Raspberry Pi rollout authorized.

## BW-C01 milestone delivery receipt: Coverage and disaster recovery contract (2026-10-06)

> **Historical delivery receipt (PR #869 merged):** The milestone receipt below records the initial
> completion of workpackage BW-C01 merged in PR #869 (`60f940afcc8a2c1045eb03eab1be0dc50feecb6c`;
> hosted CI run [37479478559](../features/blue-whale-bw-c01-coverage-recovery-contract.md#12-delivered-bw-c01-inventory-evidence)).
> At delivery time, the RPO/RTO target options and schedule policies were recorded as unselected
> pending Owner choice. The subsequent Owner decision approving ONE daily 24-hour backup start cadence
> with all-category routine incremental capture and RTO undecided is recorded in the follow-up section
> below; retain this receipt as original milestone evidence, not active policy.

Workpackage `BW-C01` delivers the foundational server-side data inventory, inclusion/exclusion matrix,
and disaster recovery specification conforming to the 2026-10-06 Owner Plan Amendment. The formal
contract specification is published in
[`docs/features/blue-whale-bw-c01-coverage-recovery-contract.md`](../features/blue-whale-bw-c01-coverage-recovery-contract.md).

- **Deliverable:** Documentation-only contract covering all server data roots (`N`, `T`, `R`, `A`, `P`,
  `S_rec`, `E_state`, staging/demo roots), 47 V10 sensor authority tables (41 included, 6 dropped), exact
  system quotas (5,000 entries, 50 MiB per-entry/chunk/row, 512 MiB total/upload), and a 14-scenario
  disaster fault matrix.
- **Architectural Findings & Open Roadmap Gaps:**
  - Standard v1/v2 archives omit Keeper Continuity (`N/keeper-continuity/events.json`) and Resident
    Profile Authority (`R/<tid>/<resident>.json`); integration owner assignment remains **OPEN** within
    the approved roadmap (no new package, no automatic C02 assignment).
  - Walk-and-classify filters do not inspect nested terrarium paths for misplaced secrets (`.env`, `.key`);
    recorded as an architectural contract gap for future export hardening review.
  - Snapshot contract gap: sequential staging and descriptor-only locking vs. multi-root referential skew
    identified; "complete as of snapshot" requirement retained; resolution owner assignment remains **OPEN**.
  - Populated server startup requires Evergreen format 2 marker (`app-data-format.json`); fresh destination
    recovery handling must be reviewed.
- **RPO/RTO Decision Options:** Three concrete target choices (Option 1 Economy, Option 2 Balanced, Option 3
  Stronger) defined with explicit Class P and Class M metrics; all unproven and **unselected** pending
  Owner decision. No backup schedule or destination activated.
- **Scope & Boundaries Unchanged:** Strictly no production code changes, no archive flag activation
  (`SENSOR_AUTHORITY_ARCHIVE_ENABLED` remains unset), no credentials operations, no live Pi rollout, and
  no start of `BW-C02`.
- **Focused acceptance:** Parent verified all 47 DLA appendix rows against source table actions, targets,
  dropped columns and digest classes; project-index, context-budget, whitespace and Markdown checks pass.
  The five focused synthetic suites pass **71 tests**. The first run had eight DLA setup failures because
  an existing scratch directory was mode `0775`; changing only that isolated directory to `0700` allowed
  the 10-test DLA suite and then the full five-suite command to pass without source/test changes. Private
  scratch/ancestry requirements are documented in contract Section 10.3.
- **Publication acceptance:** This is a documentation-only candidate, not a completed disaster-recovery
  capability. Independent review, exact-tree `npm run ci:all` and hosted merged-SHA acceptance are required
  through the normal PR/gate records before landing. This receipt records scope and focused evidence;
  it neither claims an unexecuted full gate nor requires selecting a target to describe the options.
  Owner RPO/RTO choices and coverage-gap assignments remain open; later execution requires explicit
  authorization. No application redeploy is needed for this documentation-only change.

## Owner follow-up decisions: Daily incremental backup policy and next milestone planning (2026-10-06)

On 2026-10-06, following the merge of workpackage `BW-C01` in [PR #869](../features/blue-whale-bw-c01-coverage-recovery-contract.md#12-delivered-bw-c01-inventory-evidence)
(commit `60f940afcc8a2c1045eb03eab1be0dc50feecb6c`, accepted tree `631c9c4d4f13f8219ab90b41dda09ffed619899c`,
[hosted CI run 37479478559](../features/blue-whale-bw-c01-coverage-recovery-contract.md#12-delivered-bw-c01-inventory-evidence)), the Owner
established binding policy decisions resolving the backup schedule cadence, capture mode, resource optimization
targets, and subsequent planning steps.

This section records that follow-up decision ledger and establishes next-milestone planning proposals.
**This amendment is documentation only:** it implements no runtime code, enables no archive flags, activates
no schedules, and changes no production configuration. It does not repeat BW-C01 delivery or re-use the
retained planning stash (`6979b9cde862b255ef2b8565d4d1761c2d0f7efe`).

### Approved Observable Policy (Owner Decisions)

1. **One Backup Cadence for Everything (Daily 24-Hour Start):**
   - The Owner approved exactly **one daily, 24-hour backup start cadence** covering every intended durable category:
     application configuration and active baselines (`N`), care logs and observations (`N`), reports and diagnostic records (`N`),
     resident reference photos, custom icons, and branding assets (`N`), keeper observation photos and manual media uploads (`N`),
     versioned resident profile authority (`R`) and keeper continuity authority (`N/keeper-continuity/events.json`),
     server-canonical sensor history, revision evidence, and logical series metadata (`A`), and canonical raw camera originals
     and ingestion provenance on `TIMELAPSE_DIR` roots (`T`), including dedicated or externally mounted host filesystems.
   - Earlier proposed splits (e.g. hourly application backups vs. daily media backups) and separate periodic-full backup schedules
     are explicitly rejected. There is no split category policy.
2. **Incremental Routine Capture for Every Category:**
   - Routine scheduled runs must be **incremental across every data category**, reusing verified unchanged content and capturing
     new, appended, or modified data.
   - This applies uniformly across notes JSONL, resident profiles, media files, sensor history tables, and raw camera frames.
3. **True Resource and I/O Optimization:**
   - The Owner's core concern is bounding and minimizing actual host resource consumption: source reads, hashing/encoding overhead,
     staging and validation disk writes, process memory, and recurring processing.
   - **Deduplicating a newly rebuilt full ZIP at the destination does NOT satisfy this policy** if the routine capture pipeline
     still reads, hashes, or buffers the full historical dataset every day.
4. **Restoration Time (RTO) Explicitly Undecided:**
   - When explicitly asked whether 24 hours also applied to restoration, the Owner selected **“Backup timing only.”**
   - RTO remains open and undecided. No 24-hour restoration deadline is adopted, and earlier 2/4/8-hour or 12/24/48-hour proposals
     are neither selected nor silently inherited.
5. **Infrastructure Placement Deferred:**
   - Local filesystem, networked NAS, and cloud placement choices, as well as hardware procurement, are deferred.
   - Existing destination boundaries remain in effect (browser download and configured local/NAS filesystem mounts). No cloud provider
     is selected or authorized for implementation by this policy.
6. **Schedule Default-Off:**
   - Scheduled backup automation remains strictly **default-off** until separate implementation and activation authorization.
7. **Honest Timing Semantics, Freshness, and Lag Accounting:**
   - Daily start cadence does not prove a hard $\le$24h recovery point age.
   - The exact age of the newest verified independent complete recovery point is formally:
     $$\text{Exact Recovery Point Age} = t_{\text{current}} - t_{\text{cutoff}}$$
     where $t_{\text{current}}$ is current wall-clock time and $t_{\text{cutoff}}$ is the proven coherent cutoff timestamp
     of the latest successfully verified, independent complete recovery point.
   - Phase durations (cadence interval, source capture duration, transfer/copy lag, verification duration, retries, and
     missed-run delays) explain why the cutoff lags behind real time and form a conditional operational planning envelope
     ($\text{Planning Envelope} \approx \text{Schedule Interval} + \text{Capture Duration} + \text{Transfer Lag} + \text{Verification Lag} + \text{Retry/Outage Delay}$),
     not an exact mathematical equality (due to potential run overlaps, early execution triggers, retry backoffs, or missed runs).
   - A hard maximum recovery-point age remains explicitly **UNDECIDED** by the Owner (the Owner approved backup start timing only).
     Daily starts do not guarantee an upper bound on age, and no additional or more frequent schedule may be silently inferred.
   - Coverage cutoffs, completion lag, retries, and missed runs must be reported honestly without inventing timestamps, hiding lag,
     or claiming strict bounds without empirical evidence.
   - Failed or missed runs increase effective recovery-point age; if no verified complete point exists, the state is
     **unprotected / unknown**.
8. **All-Category Success and Coherent Point Closure:**
   - Complete-cycle success is published **only after ALL intended categories have been successfully captured, independently
     copied off-host, and verified as ONE COHERENT COMPLETE recovery point**.
   - Separate physical pipelines are permissible (e.g. portable application/sensor archives alongside an incremental raw media repository),
     but they must share a common daily cadence and a unified closure boundary.
   - Partial progress across categories is retained for retry and disclosed in operational status, but does not constitute complete success.
   - The old verified point remains current (and its age increases) until all categories succeed together.
   - `min(category_time)` does NOT prove common point-in-time closure across disparate data roots.
9. **Incremental Integrity, Lineage, and Verification Rules:**
   - Initial seed: existing historical data is captured once.
   - Metadata full-capture exceptions require an explicit necessity and reason (bounded mutable authority replacement, such as
     `terrariums.json` registry or active baseline JSON), a named measured byte and I/O envelope, and reviewed acceptance—not merely
     being labelled "small".
   - Standalone portable full exports on-demand do not make routine snapshots full.
   - Triggered resynchronizations, checkpoints, or deeper integrity reads must have justified triggers (e.g. detected destination
     corruption or an authorized major format upgrade), measured source/staging I/O budgets, and prior review; no periodic full-revalidation
     cadence may be silently introduced or assumed.
   - Change detection, graph verification, and verification limits:
     - The routine no-change path must prove safe unchanged identity, incarnation, and change-detection rather than blindly trusting
       `mtime`/size alone or existing destination hashes.
     - Bounded metadata enumeration is permitted and measured separately; the incremental contract bans redundant full content re-reading
       and rebuilding, not every filesystem directory stat.
     - Every recovery point requires fail-closed graph verification across all required bases, chunks, and manifests, failing closed on
       any missing or corrupt component.
     - Newly written objects require independent readback verification.
     - Reusing previously verified chunk hashes during routine runs requires documented evidence and explicit limitations: hash reuse does
       **not** detect arbitrary silent bitrot on destination storage without a readback scrub. Arbitrary bitrot detection cannot be
       promised without an explicit readback scrub.
   - Exact hashes, event identities, revision fidelity, and credential-free positive projections are preserved.
   - Sensor deltas cannot use observation timestamps alone; capture logic must handle delayed commits, multiple producers and
     generations, revisions, logical metadata, exclusions, and gap evidence while preserving exact event identity and historical interpretation.
   - Lineage, destination contents, and key recovery:
     - The protected backup destination holds complete content, required bases, chunks, and recovery-point manifests.
     - Decryption keys and secrets must be separately recoverable without relying on the original server, physical Raspberry Pi,
       or Pi cache, using separately Owner-held recovery material or protected escrow consistent with `BW-C07` and `BW-C13`.
     - Decryption keys must never be stored in plaintext alongside encrypted data or within the same trust domain. Key-wrapping
       headers or encrypted metadata envelopes on destination artifacts are permitted only when cryptographically useless without
       the separately held secret. No new escrow provider is selected by this policy.
     - Machine and authentication credentials (`.env`, session secrets, machine keys, node credentials, database connection strings,
       pairing tokens) remain strictly nonportable; separately held backup key recovery does **not** authorize or imply embedding
       machine credentials into backups.
     - Logical replacement or removal of files must be captured without enabling automated deletion or garbage collection. A retained
       recovery point must **never lose referenced content** because a shared base or chunk was pruned.
     - All required bases, chunks, and manifests in the destination must remain fully recoverable without relying on the original server,
       physical Raspberry Pi, or Pi cache.
   - Baseline SQLite and DLA costs acknowledged: SQLite Backup API copies the full database before DLA encoding, and DLA iterates and
     hashes full history. These are current operational costs, not an incremental capability; the proven safe path is retained until
     a future reviewed design demonstrates efficient incremental sensor capture and recovery.
   - Quotas remain strictly unchanged: 5,000 entries, 50 MiB per entry/chunk/row, 512 MiB aggregate uncompressed payload, and 512 MiB
     uploaded/archive cap; no silent truncation or omission.
10. **Open Coverage Gaps Carried Forward:**
    - Standard archives omit keeper continuity (`N/keeper-continuity/events.json`) and resident profiles (`R/<tid>/<resident>.json`).
      Explicit source profile and keeper continuity capture integration remains pending under open roadmap assignment.
      Capture must protect source intended durable records, not ephemeral auth/role state. Late auth-side continuity publication
      must be explicitly disclosed; implementations must **never** include the `NOTES_DIR/auth/` directory or in-flight reservation outbox
      (`N/keeper-continuity/reservations.json`) as a shortcut around clean data capture or exclusion contracts.
    - Walk-and-classify does not inspect nested terrarium directories for misplaced secrets (Section 4.6).
    - Multi-root referential skew / closure gap remains open.
    - Populated startup requires Evergreen format 2 marker (`app-data-format.json`); fresh destination recovery handling requires review.
    - Integration ownership for these items remains **OPEN** requiring Owner review, never automatically assigned to `BW-C02`.

### Next Milestone Planning Proposal: Incremental Contract Gate and Architecture Options

Following the Owner's approval of the daily incremental direction, the user selected two coordinated planning tracks:
an **incremental contract gate** and a **dedicated package proposal**. This section documents a bounded, next-step
proposal for Owner review and authorization.

> **Historical planning proposal (2026-10-06; superseded by Owner authorization):** The initial planning proposal below
> is superseded by the formal [Owner decision: Incremental contract gate authorization and shared package proposal (2026-10-06)](#owner-decision-incremental-contract-gate-authorization-and-shared-package-proposal-2026-10-06)
> and the feature contract [`docs/features/blue-whale-incremental-contract-gate.md`](../features/blue-whale-incremental-contract-gate.md).
> Retained as historical proposal context; see below for current authorization status.
>
> **Status of this proposal (historical):** This is an unnumbered, tentative proposal originally drafted for Owner review.
> It does **NOT** add an approved 20th package to the 19-package roadmap, does **NOT** alter the approved dependency
> graph in the workpackage table, and does **NOT** authorize starting gate implementation or package execution.
> The next milestone yields specification contract acceptance, an evidence plan, and Owner-reviewed proposed assignments;
> empirical benchmarking evidence is executed later during separately authorized implementation.
> Existing AES codec responsibilities (`BW-C05`, `BW-C06`, `BW-C07`) remain preserved; this proposal coordinates the capture/codec
> seam without choosing or implementing an AES library or provider. The user only chose a dedicated package proposal; there is
> no approval of scope extension, 20th package addition, or `BW-C02` execution.

#### 1. Recommended Shared Incremental Capture and Repository Contract

Rather than coupling incremental backup to a specific vendor library (e.g. restic) or splitting application logic from
sensor logic, the recommended next step is establishing **one shared application and sensor incremental capture,
repository, and lineage contract** before making library or provider selections:

- **Technology-Neutral Full-Point Manifest:** Every incremental backup must yield a verifiable, complete recovery-point
  manifest referencing all required content chunks, bases, and metadata records across all intended categories.
- **Independent Reconstruction & Efficiency Requirements:** The contract must specify the requirements and verification
  methodology proving that any recovery point can be reconstructed independently in empty scratch without the original
  server, physical Pi, or source cache, and define the benchmark criteria for demonstrating genuine I/O reduction during
  routine capture.
- **Coordinated Modality Architecture:**
  - *Modality 1 (Application & Sensor History):* A neutral shared adapter and full-point lineage contract preserving append-only
    JSONL records, metadata mutations, and sensor event lineage without full-history re-reading or redundant full SQLite copying.
    The underlying application and sensor storage engine remains an OPEN Owner decision; no custom deduplication or proprietary
    archiver is authorized. Existing restic-first raw media spike and fallback gate (`BW-C12`/`BW-C13`/`BW-C14`) and AES codec
    (`BW-C05`–`BW-C07`) boundaries remain unchanged unless explicitly amended by the Owner. The proposal may evaluate mature,
    proven tools without prematurely selecting any.
  - *Modality 2 (Raw Camera Media):* File-level or chunk-level deduplicated blob store (evaluated via the approved restic spike or
    reviewed fallback) capturing raw frames and camera provenance into dedicated scratch-merge targets.
  - *Unification:* A shared orchestration and manifest layer that binds both modalities into one coherent daily recovery point.

#### 2. Proposed Ownership Mapping Across Workpackages

To address the incremental requirements cleanly across the roadmap without creating cyclic dependencies, ownership is
proposed as follows:

| Layer / Responsibility | Proposed Owning Workpackage | Role in Incremental Architecture |
| --- | --- | --- |
| **Shared Capture / Repo Layer** | Unnumbered dedicated package proposal (linked to shared contract gate) | Specifies technology-neutral requirements for change detection, base lineage, full-point manifest, and verification; the storage/deduplication engine remains an OPEN Owner decision, with no custom deduplication or proprietary archiver authorized. |
| **Safe Sensor Source Adapter** | `BW-C02` | Provides snapshot-consistent, credential-free positive extraction of canonical sensor events and revisions using a safe, reviewed source boundary; NO raw live DB, WAL, or page-copy backup shortcut. Existing SQLite Backup API + DLA path remains the safe baseline until an efficient alternate is reviewed and approved. |
| **Verified Destinations** | `BW-C09` | Manages off-host storage targets (local/NAS), atomic transfers, post-write checksum verification, and fault domain checks. |
| **Historical & Repeat Proofs** | `BW-C03` | Private production-scale rehearsal proving 100% preservation of physical events, canonical views, and exclusion identities. |
| **Backup-Point Readiness** | `BW-C04` | Restores historical database and enables read-only historical queries without original Pi or live sensor re-enrolment; historical readiness != activation; live sensor ingest remains disabled, and no UI "Activate" button by default. |
| **Raw Media Adapter** | `BW-C13` | Incremental raw camera frame capture preserving timestamps, directory hierarchy, and provenance. |
| **Raw Media Scratch Restore** | `BW-C14` | Checksummed scratch-merge restoration for raw camera media without direct live overwrites. |
| **All-Category Daily Cadence & Catch-Up** | `BW-C10` | Implements the single 24-hour scheduler, replaces missed daily cycles idempotently, and enforces all-category completion gating; no added more frequent cadence or silently assumed periodic full policy; exact behavior on overlaps or multiple missed runs is deferred to reviewed scheduler design. |
| **Honest Health & Visibility** | `BW-C11` | Storage dashboard reporting last complete verified point age, lag, category breakdowns, and key alerts. |
| **Clean-Host & Fault Drills** | `BW-C18`, `BW-C19` | End-to-end positive disaster recovery and negative failure drills proving full reconstruction on clean hardware. |

#### 3. Proposed Roadmap Dependency Adjustments (Separate from Approved Table)

The approved 19-package dependency table above remains unmodified. If the Owner authorizes the dedicated shared incremental
contract, the following dependency adjustments are proposed:

- **`BW-C02` (Sensor Backup Profile):** Should depend on the reviewed shared incremental capture contract, ensuring its export
  adapter matches the reviewed shared incremental capture and lineage contract.
- **`BW-C09` (Verified Destinations):** Should build upon the shared repository foundation to handle atomic transfers of chunked
  and manifest-based recovery points.
- **`BW-C03` (Repeat Recovery Coverage):** Should depend on the shared repository contract + `BW-C02` + `BW-C09` to rehearse
  end-to-end incremental export, transfer, and materialization.
- **`BW-C10` (Opt-in Scheduler):** Must depend on `BW-C02`, `BW-C09`, and `BW-C13`, enforcing the prerequisite that all intended
  categories (application, sensor, and raw media) have verified capture adapters before automated scheduling can be activated.
- **`BW-C11` (Storage Health UX):** Aligned with `BW-C10` to report all-category unified recovery point freshness and health.
- **`BW-C04` (Readiness Handover):** Incorporates base lineage and chunk reassembly into fresh-install restoration.
- **`BW-C18` / `BW-C19` (Disaster Drills):** Exercises recovery against missing, corrupted, or delayed incremental bases.

*Sequencing and tranche impacts:* The proposal acknowledges that requiring `BW-C10` to depend on `BW-C13` shifts all-category
success beyond the original Tranche 1 (the original Tranche 1 remains a foundation-only milestone providing server and application
category coverage, not full all-category policy completion). Furthermore, having `BW-C03` depend on `BW-C09` places independent
copied recovery proof behind the hard-paused `BW-C05`/`BW-C06`/`BW-C07` AES chain. Owner review must explicitly resolve this
sequencing and scope versus synthetic foundation evidence. This proposal does not bypass current dependencies, imply Owner
approval, or claim the proposed graph is already optimal. Shared specification gate deliverables are distinct from implementation
foundations, and unresolved shared-package dependencies remain held until explicit Owner assignment.

#### 4. Planned Synthetic Test Matrix for Incremental Proof

Future implementation of the incremental contract must be evaluated against a comprehensive synthetic matrix before any
claim of resource savings is accepted:

1. **Initial Seed Run:** Capture baseline installation from empty destination; measure baseline bytes, elapsed time, and I/O.
2. **Zero-Mutation Run:** Re-run incremental capture with zero source mutations; assert near-zero transfer bytes, zero new chunk
   writes (excluding bounded point manifest and justified mutable metadata writes), bounded source read I/O, and verify that the
   no-change path proves safe unchanged identity, incarnation, and change-detection rather than blindly trusting `mtime`/size or destination hash.
3. **Small Append Observation Run:** Append a small batch of care records and observation JSONL rows; allow bounded mutable tail,
   chunk boundary, and line filter state handling (CRLF, blank, malformed, invalid UTF-8, unterminated lines), preserve approved v1/v2
   positive projection, and preserve captured prefix. Unexpected truncation or file replacement must fail closed, with reseeding under review.
4. **Delayed Sensor Row Ingestion:** Simulate sensor readings with timestamps predating the last run but committed after the cutoff;
   assert delta capture correctly identifies and preserves the delayed rows.
5. **Metadata & Profile Revision:** Mutate an enclosure baseline JSON and resident profile authority file; assert exact version
   tracking and selective revision capture.
6. **Media Rename, Replacement, and Same-Metadata Mutation:** Add new photos, test filename rename/replacement, and same-metadata
   content mutation; assert addition and replacement update references correctly, and logical removal does not prune historical recovery points.
7. **External Timelapse Roots:** Incrementally append raw frames across date-structured directories on external mounts; verify
   capture without full-content re-reading (directory enumeration for date paths is permitted and measured separately).
8. **Crash & Mid-Operation Interruption:** Terminate worker during staging and transfer; assert resumption cleans only owned partial
   recovery artifacts, preserves unknown residues, atomically publishes the recovery point upon completion, and leaves prior recovery
   points unchanged (no automatic broad deletion or cleanup).
9. **Missing or Corrupt Base Detection:** Invalidate a prior chunk or base in destination; assert incremental verifier detects the fault
   and fails closed with no source mutation, no automatic repair, reseed, or deletion, preserving prior recovery points and forensic
   evidence; triggered resynchronization requires a separate reviewed exception. Unknown roots or failure defaults must likewise fail closed.
10. **Cross-Root Referential Verification:** Assert that multi-root references (notes referencing photos and sensor series) resolve
    consistently within the generated recovery-point manifest.
11. **Clean Scratch Reconstruction:** Reconstruct complete installation from scratch using ONLY protected repository content PLUS
    separately held recovery keys, a fresh compatible application/tooling installation, and fresh credentials, without access to the
    original server or source cache (does not imply tool binaries or operating system are contained in the backup); verify 100% data fidelity and integrity.
12. **Defensive Exclusions, Explicit Terrariums, and Boundary Fixtures:** Include synthetic placeholder fixtures verifying:
    - Exclusion of misplaced credentials and secrets (`.env`, `.key`, `.pem`, `support.log`) within terrarium paths.
    - Fail-closed behavior on unknown explicit terrarium identifiers (rejecting queries and backups with zero fallback to default real data).
    - Distinction between a missing authoritative root (which must fail closed) versus a legitimate empty root or category-disabled enclosure.
    - Preservation of approved v1/v2 positive projection across candidate-filtering, retained blank lines, CRLF line endings, invalid UTF-8,
      and malformed or unterminated byte boundaries.

*Measurement requirement:* Evaluations must measure deterministic byte, read, hash, and staging counters, distinguishing physical
filesystem and SQLite Backup API read/write I/O operations from logical rows, and directory enumeration overhead separately.
Planned proofs must be distinguished from existing historical receipts; no arbitrary numerical savings, process RSS, or RTO claims
may be asserted without runnable benchmark measurements. No code, tests, or scripts are created in this documentation amendment;
all verification is documentation-only, with strictly no physical or private data reads.

## Owner decision: Incremental contract gate authorization and shared package proposal (2026-10-06)

On 2026-10-06, the Owner established binding decisions authorizing a bounded incremental backup contract gate and
approving in principle a single dedicated shared application/sensor package:

1. **Authorization of Bounded Incremental Contract Gate:**
   - The Owner explicitly authorized delivery of a documentation-only contract gate specifying reviewed engineering
     requirements, a synthetic evidence plan, and a concrete roadmap proposal.
   - The complete technical contract specification is published in
     [`docs/features/blue-whale-incremental-contract-gate.md`](../features/blue-whale-incremental-contract-gate.md).
   - This milestone is documentation-only: strictly no runtime implementation, no archive flag activation
     (`SENSOR_AUTHORITY_ARCHIVE_ENABLED` remains unset/off), no automated schedule activation, and no execution of `BW-C02`.
2. **Approval of Shared Package in Principle Only:**
   - The Owner approved in principle a **single dedicated shared application and sensor package** to own incremental
     capture, repository management, projection lineage, and reconstruction coordination.
   - **Final scope, stable package ID, and formal dependencies remain held for Owner review.**
   - The approved 19-workpackage table (`BW-C01` through `BW-C19`) remains unmodified; no 20th package is added to the
     approved table at this time.
   - Internal acceptance slices are structured as **Slice F (Foundation)** and **Slice I (Integrated Proof)** rather than
     creating extra numbered workpackages.
3. **Concrete Gap Ownership Proposals:**
   - *Keeper Continuity (`N/keeper-continuity/events.json`) & Resident Profiles (`R`):* Proposed for explicit capture integration
     under Slice F; ephemeral auth/role state and in-flight reservations remain excluded. Reconciling or boundedly disclosing
     pending continuity must not weaken proven complete recovery points; no portable pending auth outbox or `NOTES_DIR/auth/` backup.
   - *Misplaced Secrets in Terrarium Paths:* Proposed for negative path-filtering and admission checks under Slice F.
   - *Evergreen Format Marker (`app-data-format.json`):* Proposed bootstrap owner `BW-C04`, consumed by `BW-C17`, subject to final
     Owner scope approval; no history fabrication or replayed old journal markers.
   - *Multi-Root Referential Skew / Closure:* Proposed for coherent cut coordination under Slice F via two unselected options:
     a short coordinated writer barrier across all relevant writers (registry, care baselines, resident profiles, keeper continuity,
     uploaded photos, raw ingestion, and sensor maintenance) with lock-bounded failure and zero Pi/sensor control interference;
     OR versioned publication journals.
4. **Comparison of Sequencing Alternatives (Option A vs. Option B):**
   - *Slice I Proof Scope:* Headless clean reconstruction from protected repository data with separately held keys and fresh tooling,
     supported source and post-cut gaps disclosed, requiring `BW-C04` backup-point historical read readiness (not current live ingest
     activation; no false R1 `READY`).
   - *Option A (Sequential Foundation):* Adds `G -> F`, `F -> BW-C02, BW-C09, BW-C03`, `BW-C09 -> BW-C03`, `BW-C02, BW-C13, I -> BW-C10`,
     `I -> BW-C17`. While sound, requiring `BW-C09 -> BW-C03` serializes private historical rehearsal behind the `BW-C05`–`BW-C07`
     AES hard-pause chain. `F` must NOT carry a `BW-C09 -> F` dependency (avoiding an `F <-> BW-C09` cycle).
   - *Option B (Recommended for Review — Decoupled Rehearsal):* Adds `G -> F, BW-C02, BW-C09`, `F -> BW-C03` (with NO `BW-C09 -> BW-C03`
     edge), `BW-C02, BW-C13, I -> BW-C10`, `I -> BW-C17`. Unblocks private production-scale rehearsal (`BW-C03`) without claiming
     premature off-host proof, while preserving strict prerequisites for scheduled automation (`BW-C10`) and drills (`BW-C17`).
   - *Scheduling Invariant across Both Options:* Both options enforce that `BW-C10` waits for `BW-C02`, `BW-C13`, and `I`; NO
     partial-category daily schedule is authorized. Original Tranche 1 is foundation-only, not complete all-category policy execution.
   - Option B is an engineering proposal recommendation, not an Owner selection. Final DAG selection remains held for Owner review.
5. **Discrete Downstream Owner Approval Gates:**
   - Subsequent implementation choices require evidence-backed approval gates:
     - Final package scope, ID, and dependency bindings.
     - Storage engine selection (mature proven tools only; no custom deduplication or proprietary archivers).
     - AES encryption library selection (hard pause following `BW-C05` spike).
     - Key management and recovery UX approval (`BW-C07`).
     - Raw-media backup tooling selection (following `BW-C12` restic spike).
   - RTO, hard maximum recovery-point age, and cloud/hardware infrastructure choices remain deferred. Daily 24-hour cadence and
     all-category incremental capture remain frozen approved policy.
   - Internal SQL indexing, cursor buffering, and lock primitives are engineering implementation details owned under reviewed scope.

## Owner decision: BW-C20 shared package approval, Option B roadmap amendment, and synthetic evaluation spike (2026-10-06)

On 2026-10-06, following the delivery of the incremental backup contract gate (PR #871, commit `525ed396`, hosted CI run `37535002325`), the Owner established binding decisions approving all five core responsibilities for the shared package, assigning stable identifier `BW-C20`, selecting roadmap delivery **Option B (Decoupled Rehearsal)**, resolving format-marker bootstrap ownership, and authorizing a bounded synthetic feasibility and evidence spike.

> **Governance boundary:** This decision records approved policy, roadmap DAG dependencies, and authorization for a bounded synthetic evaluation spike (`tools/blue-whale/bw-c20-synthetic-evaluation`). It does **NOT** select a final storage engine, archive format, AES encryption library, or raw-media tool. It authorizes **NO** production code changes, **NO** archive flag activation (`SENSOR_AUTHORITY_ARCHIVE_ENABLED` remains default-off), **NO** production service restart or deployment, and **NO** execution of `BW-C02` operational export profiles. RTO, hard maximum recovery-point age, and cloud/hardware infrastructure choices remain deferred.

### 1. Approved Responsibilities and Stable Package ID (BW-C20)

The Owner approved all five proposed core responsibilities under stable package identifier **`BW-C20`** (*Shared application and sensor incremental capture, repository, and reconstruction coordinator*):

1. **Incremental capture, source witness, and projection:** Tracks proven file incarnations and completed line boundaries for JSONL care records and observation logs without blind suffix concatenation, preserving candidate-filtering projections. For sensor authority, integrates change detection across all 47 V10 tables without relying on full-history copying or naive timestamp queries.
2. **Recovery-point integrity, lineage validation, and reconstruction:** Assembles immutable content chunks, base references, and point-in-time manifests into a verifiable DAG. Enforces fail-closed graph integrity within declared verification scopes, ensures independent readback of newly written objects, and coordinates headless clean-host scratch reconstruction.
3. **Cross-root coordination:** Orchestrates referentially coherent cuts across disparate roots (`N`, `T`, `R`, `A`) under declared writer models, ensuring multi-root consistency without silent skew.
4. **Resident profile and keeper continuity authority integration:** Explicitly captures versioned resident profiles (`R/<tid>/<resident>.json`) and durable keeper continuity events (`N/keeper-continuity/events.json`) as intended durable records, while strictly excluding ephemeral authentication/role state, session secrets, and in-flight reservation outboxes (`N/keeper-continuity/reservations.json`).
5. **Secret exclusion matching restore admission:** Hardens negative path-filtering and admission checks to ensure misplaced secrets (`.env`, `.key`, `.pem`, `support.log`) within terrarium paths are strictly excluded from capture, matching restore admission rejection.

**Macro Container Alignment:** `BW-C20` cross-cuts existing approved macro containers: portable backup (`BW-03`), destination/repository (`BW-05`), sensor authority (`BW-07`), and disaster recovery proof (`BW-10`). No new macro milestone ID is created, and completed delivery claims for `BW-00`–`BW-03` are not reopened.

**Internal Acceptance Slices (Phase-Aware Dependencies):**

- **`BW-C20:F` (Foundation Slice):** Implements source witness contracts, change-aware positive capture, projection lineage, incremental validation, profile/continuity adapters, misplaced secret exclusion, and cross-root coordination. Prerequisite: delivered contract gate `G` (PR #871) plus separately held engine/format approval before production Slice F implementation (this authorization permits synthetic evaluation only, not production code).
- **`BW-C20:I` (Integrated Proof Slice):** Executes end-to-end multi-category integration, clean-host scratch reconstruction proof, cross-root closure verification, and failure drills. Prerequisites: `BW-C20:F`, `BW-C02`, `BW-C03`, `BW-C04`, `BW-C09`, `BW-C13`, and `BW-C14`.
- Full completion of `BW-C20` requires Slice I. Consumers requiring foundational capture contracts (such as `BW-C03`) depend strictly on `BW-C20:F`, avoiding false cyclic dependencies. `BW-C20` is **NOT** marked complete upon completion of the feasibility spike; implementation remains pending downstream engine/format approval and bounded implementation authorization.

### 2. Format Marker Bootstrap Ownership Resolved

The Owner resolved open gap ownership for the fresh-install format marker (`app-data-format.json`):

- **Owner:** `BW-C04` owns the reviewed fresh format marker bootstrap procedure during fresh-install authority restoration and readiness setup.
- **Consumer:** `BW-C17` consumes this bootstrap procedure during unified first-run onboarding restore.
- **Invariant:** Bootstrap responsibility governs clean initialization only; the system must **never** fabricate format markers from unrelated operations or replay old journal markers.

### 3. Approved Roadmap Sequencing: Option B (Decoupled Rehearsal)

The Owner evaluated the two proposed DAG structures and formally selected **Option B (Decoupled Rehearsal)**. Old Option A is retained in contract documentation as unselected planning history.

**Exact Additive Edges of Option B (Over Original 19-Package Graph):**

- Prerequisite gate `G` (delivered incremental contract gate, PR #871) is satisfied.
- `G -> BW-C20:F` (Slice F depends on delivered gate G, plus separately held engine/format approval before production code).
- `G -> BW-C02` (adds reviewed contract prerequisite).
- `G -> BW-C09` (adds reviewed contract prerequisite).
- `BW-C20:F -> BW-C03` (unblocks private historical rehearsal in scratch; original `BW-C01` and `BW-C02` prerequisites kept; **NO** `BW-C09 -> BW-C03` edge added).
- `BW-C20:F, BW-C02, BW-C03, BW-C04, BW-C09, BW-C13, BW-C14 -> BW-C20:I` (Slice I prerequisite set).
- `BW-C02, BW-C13, BW-C20:I -> BW-C10` (adds all-category capture prerequisites to scheduler; original `BW-C09` kept).
- `BW-C20:I -> BW-C17` (adds integrated proof prerequisite to unified restore; original `BW-C04`, `BW-C07`, `BW-C14` kept).
- All other original edges are retained verbatim.
- `BW-C11` follows `BW-C08` and `BW-C10` normally; retention milestones `BW-C15` and `BW-C16` retain original edges.
- No cyclic dependencies: `BW-C20:F` does not depend on `BW-C09` or `BW-C03`, and `BW-C20:I` is downstream of both.

**Tranche and Cadence Invariants:**

- Original Tranche 1 remains a server/application foundation-only milestone; `BW-C10` scheduling requires `BW-C02`, `BW-C13`, and `BW-C20:I`. **No partial-category daily backup schedule is enabled.**
- The hard-pause chain `BW-C05` -> `BW-C06` -> `BW-C07` and prerequisites `BW-C07`/`BW-C08` for `BW-C09` remain binding.
- Raw-media progression `BW-C12` -> `BW-C13` -> `BW-C14` remains intact; synthetic small-media tests in the feasibility spike do **NOT** satisfy the `BW-C12` hardware/JPEG-year benchmark requirement.

### 4. Current 20-Workpackage Dependency Table (Option B)

The table below reflects the active 20-workpackage roadmap under approved Option B dependencies. Original scope descriptions and macro container identities are preserved from the [original 19-workpackage table](#19-workpackages-bw-c01-through-bw-c19).

| ID | Macro ID | Workpackage Name | Option B Dependencies (Current) | Phase / Gate Status |
| --- | --- | --- | --- | --- |
| **BW-C01** | BW-03, BW-10 | Coverage + snapshot RPO/DR contract inventory | None (foundation) | Complete (delivered in PR #869 / commit `60f940af`) |
| **BW-C02** | BW-07 | Operational canonical history BACKUP profile | BW-C01, G | Pending Owner operational authorization; archive remains default-off |
| **BW-C03** | BW-07 | Historical + repeat recovery coverage privately | BW-C01, BW-C02, BW-C20:F | Requires delivered BW-C01, safe operational profile BW-C02, Slice F foundation (BW-C20:F), and separate Owner approval before private production-dataset rehearsal; NO operational C02 permission conferred by synthetic prototype. |
| **BW-C04** | BW-07, BW-09, BW-10 | Backup-point authority restore / readiness and new install handover | BW-C01, BW-C03 | Planned; owns fresh format marker bootstrap procedure |
| **BW-C05** | BW-04 | AES interoperability spike | BW-C01 | Explicit hard-pause point; requires Owner authorization before implementation |
| **BW-C06** | BW-04 | Encrypted safe bounded-memory export / restore codec | BW-C05 (Owner authorization) | Planned; bounded-memory streaming codec |
| **BW-C07** | BW-04 | Protected keys, recovery-export ack, rotation | BW-C06 | Planned; recovery-key acknowledgment and rotation |
| **BW-C08** | BW-06 | Capacity / free-space preflight + growing size quotas | BW-C01 | Selective-export slice delivered in PR #884 and deployed on 3.12.0 with exact acceptance. Restore/destination integration and full package completion remain pending |
| **BW-C09** | BW-05 | Local / NAS atomic verified destinations / separate fault domain | BW-C07, BW-C08, G | Planned; secondary fault domain verification |
| **BW-C10** | BW-05 | Explicit opt-in restart-safe scheduling / missed run / idempotency | BW-C02, BW-C09, BW-C13, BW-C20:I | Planned; single daily 24h schedule across ALL categories; default-off |
| **BW-C11** | BW-06 | Backup health / storage UX | BW-C08, BW-C10 | Planned; unified freshness, category breakdown, storage alerts |
| **BW-C12** | BW-08 | Restic viability JPEG heavy benchmark | BW-C01, BW-C09 | Planned; empirical hardware benchmark and fallback gate |
| **BW-C13** | BW-08 | Incremental raw camera / provenance backup | BW-C12 (Owner authorization) | Planned; separate media repository with isolated credentials |
| **BW-C14** | BW-08 | Checksummed raw media SCRATCH restore explicit merge | BW-C13 | Planned; scratch restore and verified non-destructive merge |
| **BW-C15** | BW-05, BW-06, BW-08 | Opt-in portable / media retention preview + audit | BW-C10, BW-C11, BW-C14 | Planned; opt-in retention governance; no auto-delete |
| **BW-C16** | BW-07 PR6c | Proof-bound SENSOR retention / GC | BW-C04, BW-C15 | Planned; independent proof-bound event pruning |
| **BW-C17** | BW-09 | First-run / unified restore UX | BW-C04, BW-C07, BW-C14, BW-C20:I | Planned; onboarding restore; consumes BW-C04 format bootstrap |
| **BW-C18** | BW-10 | Fresh-install disaster drill | BW-C17 | Planned; positive clean-host recovery drill |
| **BW-C19** | BW-10 | Failure / restart / disk full / corrupt / wrong key / missing destination drill evidence | BW-C18 | Planned; comprehensive negative failure drills and project closeout |
| **BW-C20** | BW-03, BW-05, BW-07, BW-10 | Shared app/sensor incremental capture, repository, and reconstruction coordinator | **Slice F:** G<br>**Slice I:** BW-C20:F, BW-C02, BW-C03, BW-C04, BW-C09, BW-C13, BW-C14 | **F continuation active:** trusted cold-restart component bootstrap is the first bounded implementation slice. Prior research evidence retained; complete F/I, production adoption/migration/activation and native admission remain unaccepted/held. Engine/format comparison occurs inside F before adoption approval. |

*Note on Gate G:* Gate `G` represents the incremental backup contract gate delivered in PR #871 (commit `525ed396`, CI run `37535002325`); it is a satisfied specification milestone, not a numbered runtime workpackage.

### 5. Delivery and Recording of Bounded Synthetic Feasibility Evidence (2026-10-07)

Following authorization of the synthetic evaluation spike, the parent integration lane executed independent measurements across three dataset scales (128, 512, and 2,048 events) comparing Restic 0.19.1 and BorgBackup 1.4.5 against existing SQLite Backup API + DLA and projected ZIP controls:

- **Measurement Timeline & Provenance:** Executed on 2026-10-07 (`2026-10-07T02:26:21.241Z` to `02:28:49.154Z`). Raw report SHA-256 is `be7a4eda8fa196694a57fcb6d844c93281c4db7a793bcf9cfe8b14e0dd56018b`, and harness aggregate SHA-256 is `eb1b6b72936f0e64ff2173c579b81ac1f716bd4669f3b12b41e548e9d2016a1a`. Original Owner decision dates of 2026-10-06 are preserved as historical; tracker `updated` date is set to 2026-10-07 for measurement evidence.
- **Procedural Status:** **`PASS`**. Across all three scales and both candidate engines, all 18 targeted fault injection outcomes passed (corrupted bases, invalid passphrases on application-repository list/snapshots—restore and media not tested—and active-process `SIGKILL` with observed lock handling). Application/authority files were verified by size and SHA-256; media files additionally by modification time within 2,000 ms.
- **Policy Conformance:** **`NOT DEMONSTRATED`**. The current whole workflow does **NOT** satisfy the Owner's incremental I/O policy. For a constant 32-row committed sensor delta, source read bytes grew with history: 886,173 bytes at scale 128, 1,331,381 bytes at scale 512, and 3,114,165 bytes at scale 2048. Root cause: full V10 source validation (`PRAGMA integrity_check`, foreign key checks), growing metadata table rewrites, observation re-filtering, and Class A count prefix hash replaying.
- **Reports and Disclosures:** The full evaluation report with all four mandatory disclosures is published in [`docs/features/blue-whale-bw-c20-synthetic-evaluation.md`](../features/blue-whale-bw-c20-synthetic-evaluation.md), and curated numeric metadata is recorded in companion receipt [`docs/features/blue-whale-bw-c20-synthetic-evaluation-receipt.json`](../features/blue-whale-bw-c20-synthetic-evaluation-receipt.json).
- **Holdings Preserved:** Neither Restic nor BorgBackup is selected for production; no archive format is adopted; and all Slice F (Foundation) and Slice I (Integrated Proof) actual implementation remains strictly **HELD** pending Owner evidence-based review of source witness, validation, and commitment strategies.
- **PR #872 Integration and Closeout:** [PR #872](https://github.com/mv2sa/terrarium-tracker/pull/872) merged the evaluated feasibility spike at `932e26dc3c57a65697f3c2782bc76fbcd45a78e9`. The original measured harness SHA-256 `eb1b6b72936f0e64ff2173c579b81ac1f716bd4669f3b12b41e548e9d2016a1a` and raw SHA-256 `be7a4eda8fa196694a57fcb6d844c93281c4db7a793bcf9cfe8b14e0dd56018b` are preserved. General and security reviews approved the research diff. The local 39-command full gate passed (609 Node suites, 11,271 tests); exact hosted CI run [37565133118 attempt 1](https://github.com/mv2sa/terrarium-tracker/actions/runs/37565133118) passed all four jobs. The merged tree was identically accepted locally as `619dd44080c08997520ac1843ad2219252953dc8`. Feature branches and scratch worktrees were cleaned up with master current; no application deployment occurred.

## Owner decision: Source-side scaling design and proof authorization, candidate retention, and research harness extension (2026-10-07)

Following the closeout of PR #872, the Owner reviewed the empirical findings of the first feasibility evaluation and established binding decisions authorizing a second conditional source-side design and proof, retaining both engine candidates for continued research, and commissioning a separate evaluation harness:

1. **Design and Proof of Source-Side Scaling:** Authorized a dedicated research spike to design and prove a source-side delta capture mechanism that decouples routine capture from historical data volume. New research code is placed in `tools/blue-whale/bw-c20-source-proof/`, leaving the completed first evaluation harness untouched.
2. **Retain Both Engine Candidates:** Retained both Restic 0.19.1 and BorgBackup 1.4.5 as active research candidates for downstream repository storage during the source proof.
3. **Governance and Production Holdings:** Research executes strictly against generated synthetic fixtures and disposable keys. Strictly **no production engine adoption**, no archive format selection, and no production `BW-C20:F` or `BW-C20:I` implementation is authorized. No new manual gate is required for already-authorized research, but production adoption requires subsequent explicit Owner decisions.
4. **Preservation of Roadmap Graph:** The 20-workpackage dependency graph (Option B) and original milestone descriptions remain unchanged; no 21st package is created, and `BW-C20` is not marked complete.

### Research design hypothesis (not production adoption)

The architecture lane proposed, and the parent integration lane selected for bounded evaluation, a research design hypothesis defining the smallest conditional claim (Owner authorized "Design + proof" and retaining both candidate engines, not production protocol or per-routine validation policy adoption):

> *Under a fully validated seed and a controlled fixture writer, a fixed committed delta can avoid rebuilding historical payloads while reconstruction matches an independently observed source cut.*

The specification establishes strict preconditions:

- **Trusted Seed:** Full current V10 integrity, foreign key validation, and DLA closure verified once at seed time; routine cycles avoid full scans.
- **Controlled Publisher:** A single coordinated fixture writer issues write transactions.
- **Stable Invariants:** Authority schema (V10), file incarnations, and capture admission filters remain unchanged between seed and delta.
- **Complete Key Observer Evidence:** Ephemeral SQLite temporary triggers (`TEMP`) monitor primary keys during write transactions and rollback automatically if the write transaction aborts; fixture coordinator derives witnesses from TEMP observer log; admission does not authenticate witness provenance.
- **Absence of Unobserved External Writes:** The supported cut assumes no unobserved external writes; incomplete publisher cuts must be rejected, while crash and drift conditions remain testable fail-closed negative drills. Unread-history corruption detection requires a separately metered full reconstruction/scrub experiment; routine path does not guarantee it.
- **Seven Exercised Included Tables:** Exactly `sensor_events`, `sensor_logical_series`, `sensor_logical_purpose_requests`, `sensor_logical_purpose_events`, `sensor_logical_rename_requests`, `sensor_logical_name_events`, and `sensor_logical_name_reservations`. All 41 included and 6 dropped tables are accounted for in seed/proof, but writer discovery across all 47 authority tables remains unproven.
- **Workload Profile:** Purpose, name, observation, and care histories grow across scales 128, 512, and 2,048 events; current series and resident profile counts remain fixed. The delta applies 32 committed sensor rows (exactly 16 late rows with older observed timestamps and int64 rowids below earlier maximums, and 16 later rows with higher rowids; all rowids exceed $2^{53}$), real Purpose and rename API changes, valid resident profile API updates, keeper continuity schema events, appended care log bytes, observation tail increments, and new generated media (actual-row prototype fixture, not universal client timestamp cursor proof).

### Architectural Alternatives

The alternatives below represent comparative research proposals, not binding decisions:

| Architecture Alternative | Capture Mechanism | Validation Cost | Scalability & Limitations | Policy Alignment |
| :--- | :--- | :--- | :--- | :--- |
| **1. Controlled TEMP Observers + Trusted Seed + Fragments (Proposed)** | Transactional TEMP triggers log primary keys; indexed reads emit 64 KiB typed fragments | Full seed once; routine cycles verify changed Class B hashes | Scales with delta size; relies on controlled writer and trusted seed baseline | Recommended research path; production writer coverage unproven |
| **2. Supplied Witness Segmentation Only** | External caller supplies list of modified tables/ranges; no triggers | Validates only supplied ranges; skips untracked tables | Vulnerable to unmonitored writes, transaction aborts, and schema drift | Weaker discovery; production use not approved |
| **3. Retain Full Validation & Class A Re-Hashing (Counterexample)** | Full table scans, `PRAGMA integrity_check`, and sequential prefix re-hashing | Full database scan and total hash rebuild every run | Source work scales with total history; identical to first spike | Counterexample; fails Owner incremental I/O policy |

*Note on Periodic Full Validation:* No production periodic full validation policy has been selected.

### Next Steps

If the conditional proof succeeds, next investigation focuses on durable writer coverage and cross-root admission within BW-C20; BW-C04 bootstrap/readiness remains a future downstream dependency, NOT premature storage engine selection.

### Owner decision: Controlled classic-I/O measurement environment (2026-10-07)

The real Node trace established successful `io_uring` setup even with `UV_USE_IO_URING=0`; syscall read attribution therefore remains incomplete in the default runtime. The Owner explicitly authorized the **controlled classic-I/O** alternative for this generated-fixture experiment:

- Fault only research-child `io_uring_setup` calls with `ENOSYS` through `strace`; do not change kernel controls, global environment, user configuration or production behavior.
- Keep the unknown-I/O guard fail-closed: any successful ring or other unobservable source I/O makes attribution incomplete and prevents a verified receipt.
- Require a fresh, complete 42-byte calibration under the explicit mode and label every resulting measurement as controlled fallback behavior, **not default Node/runtime performance**.
- Default-runtime source-I/O attribution remains `NOT_MEASURED`. This decision does not adopt an engine, format, production validation policy or `BW-C20:F`/`BW-C20:I` implementation.

### Delivery and Recording of Source-Side Conditional Proof Evidence (2026-10-07)

Following authorization of the second conditional source-side design and proof, the parent integration lane executed independent measurements across scales 128, 512, and 2,048 events comparing Restic 0.19.1 and BorgBackup 1.4.5 across two shared 32-event delta cuts per scale, each consumed by both engines:

- **Measurement Timeline & Provenance:** Executed on 2026-10-07 (`2026-10-07T10:11:37.974Z` to `10:16:27.684Z`). Raw report SHA-256 is `f92dd045fa9d1611cfbea2d77bc646a914ddae81d3466302b8ed284efc6fad8e`, and harness aggregate SHA-256 is `5c6acba0166d55079574e059d3c3d8441fb875a268577405c2804a33ee98c017`. Calibrated strace probe returned exactly 42 probe bytes under `--trace-mode classic` (`CONTROLLED_CLASSIC_IO: io_uring_setup faulted ENOSYS per child; not default Node/runtime performance`). Default-runtime source-I/O attribution remains incomplete/`NOT_MEASURED`.
- **Procedural Status:** **`PASS`**. Across all three scales and both candidate engines, all 76 measured execution phases per scale completed. All 18 targeted fault injection outcomes passed: corrupted bases (pack/segment header detection only; source files not rehashed during fault drills), wrong passphrases on application-repository list/snapshots only (restore/media/memory-wipe not evaluated), and active-process `SIGKILL` under observed lock with explicit disposable-copy unlock (not automated recovery). Same-host clean-environment reconstruction (clean HOME, cache, and keys; not a fresh server or BW-C18 drill) restored 0 source read bytes under measured classic I/O (`sourceRead0: COMPLETE`), source database files remained immutable across capture (`source_immutability: true`), and reconstructed files matched independent SQL typed oracle expectations (49–56 files).
- **Policy Conformance:** **`NOT DEMONSTRATED`**. The conditional hypothesis is supported in this fixture: routine delta capture avoids rebuilding historical payloads (~205 KB to ~218 KB source read bytes across a 16x history increase in sensor events; Purpose/name history capped at 16 steps; series/profiles fixed; staging writes ~61.9–62.7 KB; 38 database rows selected each cut, with profile/continuity file replacements separately measured by the same worker). However, whole-workflow logical work, startup overhead, and flat admission index structures continue to scale with accumulated history (sum of 76 complete phases source reads: 21.46 MB → 40.06 MB → 114.04 MB; pipeline totals logical read: 651.7 MB → 686.4 MB → 824.0 MB; logical write: 980.8 MB → 996.2 MB → 1,056.8 MB). This is not literal $O(1)$ scaling and does not satisfy production incremental policy.
- **Reports and Disclosures:** The full evaluation report with all mandatory disclosures is published in [`docs/features/blue-whale-bw-c20-source-proof.md`](../features/blue-whale-bw-c20-source-proof.md), and curated numeric metadata is recorded in companion receipt [`docs/features/blue-whale-bw-c20-source-proof-receipt.json`](../features/blue-whale-bw-c20-source-proof-receipt.json).
- **Holdings Preserved:** Neither candidate storage engine is adopted for production; no wire format or commitment is approved; writer coverage across all 47 live authority tables remains unproven (7 exercised); and all Slice F (Foundation) and Slice I (Integrated Proof) actual implementation remains strictly **HELD**. `BW-C20` is **NOT** marked complete.
- **Release and CI Evidence:** At research capture time, the full integrated gate (`npm run ci:all`) and hosted GitHub CI run remain owed following documentation integration. New PR logging and hosted SHA verification will be performed by the parent integration owner. No production code changes or application deployments occurred.

### PR #874 integration and closeout (2026-10-07)

PR #874 merged the second conditional source-side scaling proof report and receipt into `master` at commit `e26a6b6830a5fe5c22d406262ff23dccc4f6736c`.
The accepted tree matched `de256c478a32ff6569bb9bc1361bbf0a8d38482b` exactly.
The full local 39-command release gate passed across all 618 Node suites and 11,400 tests, alongside blocking browser and visual stages (receipt `271fdcf8-5a66-4e02-9171-5eeaedff7730`).
Hosted GitHub CI run `37615776946` (attempt 1) passed all four jobs on the exact merged commit.
The feature branch and integration worktree were cleaned up with `master` current.
No application deployment occurred.
Evidence was supplied via Owner handoff and parent-verified base SHA; no fresh live production inspection was conducted.

## Owner authorization: Durable writer coverage, cross-root admission research, and generated proof lane (2026-10-07)

Following the closeout of PR #874, the Owner reviewed the empirical findings of the source-side proof and established binding decisions authorizing a third research increment:

1. **Scope and Research Boundary:** Authorized investigation of durable writer coverage across all 47 authority tables, cross-root change admission across application roots (`N`, `T`, `R`), and generated adversarial proof harnesses. All work is accepted strictly as **research design and evaluation**; no new package is created, and the approved 20-workpackage roadmap (Option B) remains unchanged.
2. **Production Implementation Holdings Retained:** Production Slice F (Foundation) and Slice I (Integrated Proof) actual implementation, storage engine selection (Restic vs. Borg), wire format commitment, and external tool interoperability remain strictly **HELD**. No production code modifications, no archive flag activation (`SENSOR_AUTHORITY_ARCHIVE_ENABLED` remains default-off), and no application deployment are authorized.
3. **Mapped Design vs. Exercised Reality:** The complete 47-row SQLite authority mapping and non-authority root classification establish the static structural design and boundary requirements for change tracking. Guard coverage does not claim that all production workflows are exercised.
4. **Current Status (IN PROGRESS):** Research implementation is currently **IN PROGRESS**, not complete:
   - *Database Lane:* Implemented persistent transaction-coupled recorder (`db-recorder.js`), V10 test fixture (`db-fixtures.js`), runner (`db-run.js`), and test suites retaining all 98 native schema triggers while installing 270 experimental guards, blocking all 7 historical migration tables, recording payload-free touches for 6 dropped tables, and enforcing safe int64 rowids above $2^{53}$.
   - *Files Lane:* Implemented isolated publication journal and admission coordinator (`file-store.js`, `file-admission.js`, `file-jsonl.js`, `file-fixtures.js`, `file-run.js`) across application roots (`N`, `T`, `R`), supporting immutable publication, bounded carry, and fail-closed secret exclusion.
   - *Focused Validation Passed:* Focused parent suites pass 10 test suites and 86 tests covering database and file lanes across scales 16, 128, 512, and 2048.
   - *Deliverables Still Owed:* Planned shared cross-root integration barrier, native-engine two-cut reconstruction proof, full release gate (`npm run ci:all`), peer review, and publication documentation remain **OWED**. No optimistic completion is asserted.
5. **Next Step:** Owner review of durable writer and admission findings, shared integration proof, and held engine/format decision F; canonical next step remains an Owner decision, not automatic authorization.

### Durable writer/admission functional research delivery (2026-10-07)

The third BW-C20 research increment adds the [complete writer map](../features/blue-whale-bw-c20-writer-coverage.md),
[durable admission contract](../features/blue-whale-bw-c20-durable-admission-design.md) and
[functional proof / Owner decision record](../features/blue-whale-bw-c20-durable-admission-proof.md).
The separate harness is `tools/blue-whale/bw-c20-durable-admission/`; both earlier
harnesses, reports and receipts remain unchanged, including their capture-time limitations.

All 47 V10 tables have explicit dispositions: 34 active included witness tables, seven
historical tables blocked and six payload-free dropped-table touches. The 98 native
triggers remain alongside 270 experimental guards. Structural coverage does not mean
every production workflow has been exercised or instrumented. Production adapters
for uncoordinated/non-durable writers remain held obligations.

Focused acceptance covers 22 suites / 163 tests, including durable rollback/replay,
source/version drift, JSONL EOF privacy/preservation, dependency owner/version hybrids,
missing authorities, actual SIGKILL publication windows and independent-review
regressions for competing lock recovery and empty-file reconciliation. General review
approved the repaired research code; security review closed the integrity race and
conditionally approved after its qualification-field correction, which is tested.

Native three-scale evidence and the [curated final receipt](../features/blue-whale-bw-c20-durable-admission-receipt.json)
record the 256,014 ms full-scope prepared-runtime run: nine publications, both engines, two cuts after
each trusted seed and Cut 1 checked after Cut 2. Class A means actual table-root equality, not container interoperability;
Class B means source equality/preservation, not universal hash recomputation or signer
authentication. Whole-workflow accounting is incomplete: logical output/metadata,
writer/full-oracle and native traced phases are distinguished; routine capture syscall,
physical source I/O and default runtime I/O are not claimed measured.

**Owner gate remains HELD:** research acceptance does not authorize BW-C20:F/I,
engine/format adoption, interoperability, activation, deployment, retention or GC.
BW-C04 owns fresh format-marker/bootstrap readiness; BW-C17 consumes it. No new
workpackage is created. At capture time final local full-gate and exact merged-SHA
hosted closeout remain owed and will be appended, not substituted for historical evidence.

### PR #875 local acceptance and hosted portability correction (2026-10-07)

PR #875 merged the generated-only milestone at `6b436e1a030058d22f8d1e09f33e56dbbc5c8cd9`.
The merged tree exactly matches accepted tree `ea9ee92999e28befe5b6a4d7a9ca2cf7c85f71d0`.
All 39 local commands passed, including 640 Node suites / 11,563 tests and the blocking
browser/visual stages; receipt `800f9a37-33e4-4460-93b0-adb53c02825b` is retained privately.
General, security and final document reviews approved the bounded research handoff.

Hosted run `37688246058` attempt 1 on that exact merged SHA passed lint/docs, Python and
visuals, but Node tests failed: one native integration case lacked its vendor-availability
guard, and an unchanged DOM test exceeded its five-second timeout. The test-only follow-up
uses the same explicit prerequisite guard for both vendor-dependent cases. It preserves
all assertions, ordinary library/source tests, actual process-crash suites and strict
native CLI qualification; missing vendor binaries never silently select simulation.
`BW_C20_TEST_ENGINE_DIR` allows explicit fixture selection and absent-vendor regression checks.
The final follow-up exact-tree/hosted acceptance is recorded with its delivery closeout.
No production behavior, previous research evidence or protected assets changed.

## Owner authorization: Writer-boundary and routine-cost qualification in progress (2026-10-07)

Following the closeout of PR #875, the Owner authorized a fourth research phase: bounded generated
writer-boundary and routine-cost qualification across three coordinated tracks. The following scope
records that authorization; measured evidence is recorded in the delivery section below. Production
F/I authorization remains held, and release acceptance is separate from measurement qualification.

### Approved Qualification Tracks and Scope Boundaries

1. **Track 1 — Native Boundary Enforcement & Functional Invariants:**
   - Enforces a four-dimensional accounting model: structural accounting across all 47 tables, functional
     methods exercised in isolation, supported research recorded cohorts only, and native incremental admission
     strictly blocked.
   - Evaluates independent pristine native SQLite V10 database opened via unchanged
     `openSensorAuthorityRequestV10` with strict operational constraints (directory mode `0700`,
     database file mode `0600`, strict WAL/FULL pragmas, and schema fingerprint matching
     `expectedV10Fingerprint()`). Installing permanent recorder tables (`_bw_meta`, `_bw_journal`, `_bw_tx_touches`)
     or triggers mutates `sqlite_master`, causing `openSensorAuthorityRequestV10` to fail closed with
     `'Sensor authority V10 fingerprint is invalid.'`. In-memory `TEMP` triggers are connection-local, while
     proxies and attached journals fail to provide durable cross-process transaction coupling.
   - Structural table accounting maps all 47 tables defined in `source-spec.js` and canonical writer inventory
     ([`docs/features/blue-whale-bw-c20-writer-coverage.md`](../features/blue-whale-bw-c20-writer-coverage.md)):
     34 active authority tables, 7 blocked migration tables (`sensor_migration_allocations`,
     `sensor_migration_checkpoint_watermarks`, `sensor_migration_checkpoints`, `sensor_migration_chunk_checkpoints`,
     `sensor_migration_lineage`, `sensor_migration_mapped_baseline`, `sensor_migration_premap_exclusions`), and
     6 dropped touch markers (`sensor_assignment_credential_finalizations`, `sensor_credential_nonces`,
     `sensor_credential_proofs`, `sensor_credential_terrariums`, `sensor_node_credentials`, `sensor_writer_coordinator`).
     Structural classifications represent accounting categories within the research model, not 47 functional positive admissions.
   - Genuine functional runtime methods are exercised in isolation: `admitIngest -> ingest` valid batches and gap
     markers, exact idempotent replay, conflicting payload rejection, draining and hold maintenance,
     separate-process concurrency (2 separate Node processes committing distinct events), and process
     interruption (committed data survives `SIGKILL` and reopening; native admission remains blocked).
     This is process-interruption evidence, not physical power-loss or storage-controller qualification.
   - Assignment transitions exercise `domain.assign` with logical series staging, cancellation verifying
     non-zero pre-state and absent post-state, `machine.fetch`, premature commit rejection, cancel after
     publish rejection, `machine.acknowledge` and `machine.receipt` using canonical HMAC signatures (`v3.hmac`),
     staged cleanup before ingest, insufficient watermark rejection, and trigger-created state events verified across close and reopen.
   - File cohorts exercise genuine service entrypoints: weights record/preferences/targets, lengths record/preferences
     (target explicitly blocked), profile put/delete with epoch and revision validation, keeper continuity
     reserve/publish/cancel, registry `saveRegistry` CAS and baseline persistence CAS, and observation
     controlled replacement + append with exact byte preservation across preceding, unrelated, blank,
     malformed, and invalid UTF-8 bytes.
   - **Incremental Native Admission Blocked:** Functional runtime methods are exercised in isolation,
     but incremental admission for native database (Root `A`) and native file roots (`N`, `T`, `R`) is
     strictly **BLOCKED**. Coordinator seam (`assertSourceContextEligible`) evaluates nonforgeable
     `sourceContext` registered via `WeakMap` bound to `db.name`, canonical `realpath`, and root identity,
     refusing uncoupled native cuts before cursor, barrier, seal, oracle snapshot, transport, or publication.
     Native positive admitted cut remains **`UNMET/HELD`**. Borrowing another cohort's recorder or incarnation
     is rejected with `BORROWED_RECORDER_BINDING_MISMATCH`. Arbitrary terrariums (`forest-1`) are
     dependency-injected with zero fallback to default `'terra'`.
   - Missing contracts explicitly documented as blocked: `care-partial-append-uncertainty`,
     `pending-continuity-reservations`, `baseline-regeneration-marker`, `lengths-target`, and
     `unsupported-categories-nonfsync`. Actual coordinator negative cut refusal counts for Roots `A`, `N`, `T`,
     and `R` are recorded directly from the qualified run (9 refusals per scale; positive native admission remains `UNMET/HELD`).
2. **Track 2 — Measured Routine-Cost Qualification Matrix:**
   - Evaluates scaling, CPU, RSS, and attributed syscall I/O across scales 128, 512, and 2,048 events.
   - Evaluates two workload profiles: fixed-change (identical 4 care + 4 obs cohort + committed 32-row database
     delta across 2 successive cuts + Cut 1 after Cut 2 for both Restic and BorgBackup) versus idle run
     (replaces final changed cut with a zero-change cut; does not claim two changes in idle case).
   - Evaluates fresh-process versus reused-process conditions across 2 repeats. No kernel cache coldness,
     hardware operations, or privileged commands are assumed.
   - Measurement instrumentation: outer strace `-f -b execve` traces root and non-exec threads; native backup
     and readback have independent traces and GNU time; disjoint role buckets (`source`, `fileWitness`,
     `sharedAuthorityDb` + WAL, `staging`, `metadata`); coordination SHM extent mapped as coordination metadata
     extent (not payload bytes); fresh observed 42-byte calibration probe (`CALIBRATION_PROBE_EXACT_42`);
     source syscall bytes separated from logical bytes; writer-with-witness physically coupled added overhead
     is `NOT_SEPARATELY_MEASURED`; bare actual native writer baseline reported separately.
   - Reused-process group envelopes: startup and unassigned I/O belong to the overall group envelope and are
     explicitly **NON-ADDITIVE** with trial marker windows.
   - Disclosures: Child namespace CPU/RSS, physical source I/O, and defaultRuntime are `NOT_MEASURED`; whole
     workflow is `INCOMPLETE`, not an efficiency `PASS`. Dataset context is disclosed as tiny generated event
     databases and fixture files. Numerical quotas (1 MiB registry/baseline/prefs, 256 KiB profile/config,
     5,000 entries / 50 MiB per-entry / 512 MiB aggregate) are preserved without inventing universal ceilings.
     Full run measurements are recorded below in the delivery section; no placeholder numbers are inserted.
3. **Track 3 — Origin Hardening & Verification:**
   - Enforces bubblewrap (`bwrap`) child namespace isolation, source path denial, and anti-tamper checks across
     all 41 included authority tables and application roots within the cooperative same-UID model. Source/signer
     authenticity and container interoperability remain strictly `NOT_CLAIMED`.
   - Targeted security review approved after denial alias fix; final whole-code/docs reviews and hosted merge
remain owed.

### Governance Holdings and Roadmap Invariants

- **Production implementation HELD:** Actual implementation of production `BW-C20:F` (Foundation) and
  `BW-C20:I` (Integrated Proof), storage engine selection (Restic vs. BorgBackup), wire format commitment,
  production activation, scheduling automation, retention policy, and automated deletion/GC remain strictly
  **HELD** pending Owner decision.
- **Roadmap graph preserved:** No fourth harness or 21st numbered workpackage is created. The 20-workpackage
  Option B dependency graph is preserved verbatim (`BW-C04` owns format marker bootstrap, `BW-C17` consumes it),
  governed by a single daily 24-hour start cadence across all intended categories.
- **Current status (QUALIFIED EVIDENCE RECORDED):** All 24 legacy generated cases executed, but their source fingerprints
  omitted imported code outside the durable harness, including a modified fixture helper. Those historical captures
  remain preliminary (`PRELIMINARY_UNQUALIFIED`), distinct from the final source-qualified dataset; no retroactive hash credit
  is assigned. Versioned source provenance (`sha256-root-relative-v2+scope`) covering `lib`, `tests/helpers`,
  and all three harnesses, artifact-bound analysis caching, and fail-closed receipt validation are implemented and verified.
  Whole-code general and security reviews approved capture. The fresh frozen-source qualification matrix completed all 24
  trials and three measured native writer cohorts under identical recorded full source (`05301271...`) and HEAD (`c9398c2b...`).
  The original background driver stopped after 22 cases completed; its completed outputs were preserved, and the missing
  reused 2048 idle pair was completed under the same source manifest and HEAD. The GNU-time log-mode compatibility fix
  (`allowPrivateTimingLog0644`) was implemented and approved by security review, preserving raw mode `0644` artifacts in `0700`
  directories without native reruns. Measured numbers and receipt
  ([`docs/features/blue-whale-bw-c20-qualification-receipt.json`](../features/blue-whale-bw-c20-qualification-receipt.json),
  empirical receipt pending final review) are recorded below. Earlier generated captures and analyses remain preserved.
- **Documentation & tooling only:** Governs offline evaluation tooling and documentation only; no runtime
  application deployment or live production mutation is warranted. Full technical feature contract is published in
  [`docs/features/blue-whale-bw-c20-qualification.md`](../features/blue-whale-bw-c20-qualification.md).

## Delivery and recording of writer-boundary and routine-cost qualification evidence (2026-10-08)

Measured evidence recorded; release verification in progress for the fourth research phase (writer-boundary and
routine-cost qualification). All 24 matrix cases (12 fresh trials, 12 reused trials across 6 groups) and three bare native
writer cohorts achieved `measurementStatus: 'COMPLETE'`. The complete empirical dataset is curated in companion receipt
[`docs/features/blue-whale-bw-c20-qualification-receipt.json`](../features/blue-whale-bw-c20-qualification-receipt.json)
(empirical receipt pending final review).

### 1. Empirical Execution & Provenance Attribution

- **Source Provenance Invariants:** Provenance capture uses algorithm `sha256-root-relative-v2+scope`, hashing all
  `.js`, `.json`, and `.sql` source files across bounded roots: `lib`, `tests/helpers`, `tools/blue-whale/bw-c20-durable-admission`,
  `tools/blue-whale/bw-c20-source-proof`, `tools/blue-whale/bw-c20-synthetic-evaluation`, `package.json`, and `package-lock.json`
  (519 files). Measurement source digest is `05301271c7d55d193d4617cbe019ecfe073bf409d4ed3bfe30f7ecec9e91f6f5`, bound to
  base commit `c9398c2bb28aaaf4276db23378e2ad41062f74ff`.
- **Two Source-Qualified Runs Combined:** The final 24-case dataset combines two runs sharing the identical recorded
  source digest `05301271...`: the primary run (22 cases: 12 fresh trials and 5 reused groups [10 cases], plus 3 separate
  native writer cohorts) whose driver dropped before the missing reused 2048 idle group, and a separate completion run
  (2 cases: reused 2048 idle pair). Both runs are fully validated via `readEvidenceContext` and
  `determineEvidenceQualification(context, context)` (`status: 'QUALIFIED'`).
- **Honest Dropped-Driver Reconciliation:** The original parent driver dropped silently; `parentEnvelope` is recorded as
  `null` (`NOT_MEASURED`). No whole-workflow completion time or artificial phase grand total is fabricated.
- **Postprocessing Analyzer Difference Disclosed:** Postprocessing analysis was performed by analyzer harness digest D
  (`0e7497fb80b56579d6aacc83287887a8fc3516350ad65abe001faf0b116c469b`). The difference from capture digest `05301271...` is
  safely disclosed as a timing-log mode compatibility fix in the postprocessing recovery helper (`{ allowPrivateTimingLog0644: true }`),
  preserving raw timing log files with mode `0644` in `0700` directories without altering original measurements or requiring
  native reruns.
- **Legacy Runs Preserved:** Earlier runs A and C (outside-source not recorded) remain `PRELIMINARY_UNQUALIFIED`; no current hash
  is retroactively credited to historical runs.

### 2. Measured Findings & Numeric Summaries

#### Fresh-Process Trials (12 Trials Across Scales 128, 512, 2048)

| Scale | Workload | Repeat Range | Elapsed (s) | User CPU (s) | Sys CPU (s) | Max RSS (KB) | Source R/W (bytes) | Shared DB R/W (bytes) | Witness R/W (bytes) | Staging R/W (bytes) | Meta R/W (bytes) |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 128 | fixed-change | 1–2 | 90.06–90.12 | 45.12–45.22 | 10.69–10.71 | 210,280–213,816 | 878,456 / 165,070 | 3,487,056 / 1,608,352 | 1,218,674 / 1,426,548 | 4,384,861 / 1,120,589 | 32,342 / 270,418 |
| 128 | idle | 1–2 | 90.07–91.00 | 44.81–45.07 | 10.83–10.89 | 237,416–242,968 | 744,430 / 135,516 | 3,426,070 / 1,435,600 | 1,065,354–1,065,357 / 1,235,918–1,235,922 | 4,339,509–4,339,533 / 1,098,319–1,098,326 | 32,342 / 270,357–270,360 |
| 512 | fixed-change | 1–2 | 107.59–108.13 | 50.00–50.13 | 14.05–14.23 | 341,464–379,376 | 3,307,640 / 602,446 | 4,035,920 / 1,833,752 | 4,398,657 / 5,153,006 | 14,231,354 / 3,539,876 | 32,342 / 913,237 |
| 512 | idle | 1–2 | 108.06–108.65 | 50.27–50.28 | 14.13–14.22 | 308,636–314,400 | 2,826,478 / 498,780 | 3,962,646 / 1,636,352 | 3,874,770 / 4,498,492 | 14,185,996 / 3,517,603 | 32,342 / 913,176 |
| 2048 | fixed-change | 1–2 | 176.80–177.13 | 70.72–70.83 | 27.51–27.64 | 604,424–646,104 | 13,087,256 / 2,362,432 | 6,182,224 / 2,591,512 | 17,178,326 / 20,125,939 | 53,744,747 / 13,243,660 | 32,417 / 3,484,519 |
| 2048 | idle | 1–2 | 304.54–433.00 | 74.02–77.90 | 30.15–32.30 | 620,844–639,364 | 11,211,262 / 1,961,272 | 6,108,950 / 2,394,112 | 15,166,939 / 17,609,599 | 53,699,266 / 13,221,328 | 32,417 / 3,484,458 |

*Idle Final Cut:* Across all idle trials, the final cut generated exactly zero delta payload bytes. The standalone trial
GNU time duration (44.81–77.90 s user CPU) spans the entire trial lifecycle (seed setup, Cut 0, Cut 1, readback, and audit),
not the isolated idle Cut 2 alone. The isolated idle Cut 2 `staging-io` window (detailed in
[`docs/features/blue-whale-bw-c20-qualification.md`](../features/blue-whale-bw-c20-qualification.md#35-measured-empirical-qualification-findings)),
measured 5.50–60.14 ms root CPU with zero delta payload bytes and nonzero metadata writes. This range
excludes the other Cut 2 phases: seal pinning, oracle materialization, transport readback, namespace
setup, and oracle comparison. It is not the whole idle-cut CPU cost; no zero-CPU claim is made.

#### Reused-Process Shared Group Envelopes (6 Groups — Non-Additive)

| Group ID | Scale | Workload | Process Scope | Elapsed (s) | User CPU (s) | Sys CPU (s) | Max RSS (KB) | Source R/W (bytes) | Shared DB R/W (bytes) | Witness R/W (bytes) | Staging R/W (bytes) | Meta R/W (bytes) |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `group-128-fixed-change` | 128 | fixed-change | Whole group | 215.99 | 95.61 | 24.80 | 227,636 | 1,756,912 / 330,212 | 6,974,112 / 3,216,704 | 2,437,678 / 2,853,212 | 8,769,770 / 2,241,192 | 64,684 / 540,842 |
| `group-128-idle` | 128 | idle | Whole group | 188.78 | 93.16 | 23.30 | 246,548 | 1,488,860 / 271,072 | 6,852,140 / 2,871,200 | 2,130,894 / 2,471,904 | 8,679,066 / 2,196,652 | 64,684 / 540,720 |
| `group-512-fixed-change` | 512 | fixed-change | Whole group | 217.71 | 100.28 | 28.98 | 343,808 | 6,615,280 / 1,204,964 | 8,071,840 / 3,667,504 | 8,797,638 / 10,306,120 | 28,462,708 / 7,079,752 | 64,684 / 1,826,474 |
| `group-512-idle` | 512 | idle | Whole group | 217.75 | 100.06 | 28.79 | 339,804 | 5,652,956 / 997,600 | 7,925,292 / 3,272,704 | 7,749,720 / 8,997,044 | 28,371,992 / 7,035,206 | 64,684 / 1,826,352 |
| `group-2048-fixed-change` | 2048 | fixed-change | Whole group | 353.32 | 140.61 | 55.44 | 599,248 | 26,174,512 / 4,724,940 | 12,364,448 / 5,183,024 | 34,356,994 / 40,251,992 | 107,489,494 / 26,487,320 | 64,834 / 6,969,038 |
| `group-2048-idle` | 2048 | idle | Whole group | 353.01 | 141.76 | 54.75 | 653,388 | 22,422,492 / 3,922,588 | 12,217,900 / 4,788,224 | 30,334,146 / 35,219,286 | 107,398,532 / 26,442,656 | 64,826 / 6,968,908 |

#### Bare Native Writer Baselines

| Scale | Status | Source R/W (bytes) | Shared DB R/W (bytes) | Witness R/W (bytes) | Staging R/W (bytes) | Metadata R/W (bytes) | Other R/W (bytes) |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 128 | COMPLETE | 102,043 / 41,465 | 7,136,592 / 1,806,288 | 0 / 656 | 0 / 0 | 0 / 0 | 4,036,337 / 2,199,412 |
| 512 | COMPLETE | 254,107 / 117,497 | 8,635,728 / 2,027,544 | 0 / 656 | 0 / 0 | 0 / 0 | 4,036,042 / 2,199,150 |
| 2048 | COMPLETE | 868,651 / 424,769 | 14,685,520 / 2,760,656 | 0 / 659 | 0 / 0 | 0 / 0 | 4,036,051 / 2,199,200 |

*Physically coupled witness overhead:* Added overhead of writer-with-witness coupling is `NOT_SEPARATELY_MEASURED`.

### 3. Native Boundary Enforcement & Dual-Engine Verification

- **Native Coordinator Refusals (9 per scale):** In every scale, 9 actual coordinator actions were refused before cursor, drain,
  or seal creation (`actual-prepare-pristine-refused`, `actual-prepare-recorded-cohort-refused`,
  `actual-seal-before-drain-cursor-oracle-refused`, `actual-prepare-N-refused`, `actual-seal-N-refused`, `actual-prepare-T-refused`,
  `actual-seal-T-refused`, `actual-prepare-R-refused`, `actual-seal-R-refused`). Downstream calls = 0, seals created = false,
  publications created = false, and positive native admission remains strictly `UNMET/HELD`.
- **Supported Model Matrix (47 Tables):** 34 active authority tables, 7 blocked migration tables, and 6 dropped touch markers
  account for the full schema defined in `source-spec.js`. Structural coverage establishes accounting bounds, not positive admission.
- **File Roots Blocked:** Roots `N`, `T`, and `R` have admission strictly `BLOCKED` with 5 missing contracts noted.
- **Dual-Engine Retention:** 24 trials, 72 logical recovery points (72 per engine / 144 engine points); all 41 included tables verified equal
  to SQL oracle expectations; Cut 1 verified after Cut 2 commit without corruption.

### 4. Explicit Evidence Ledger & Governance Holdings

| Category / Invariant | Status | Finding / Evidence Scope |
| :--- | :--- | :--- |
| Functional Service & Domain Methods | PASS | Exercised in isolation: ingest, assignments, concurrency, SIGKILL survival, file cohort APIs. |
| Generated Routine-Cost Matrix | PASS | 24 trials completed (12 fresh + 12 reused across 6 groups); `measurementStatus: 'COMPLETE'`. |
| Root Trace Calibration Probe | PASS | Classic strace probe measured exactly 42 bytes (`CALIBRATION_PROBE_EXACT_42`). |
| Native Archive Binding & Dual-Engine Readback | PASS | Restic and Borg snapshots verified across Cuts 0–2; Cut 1 verified after Cut 2; 41 tables equal. |
| Negative Cuts & Coordinator Seam Refusal | PASS | 9 coordinator refusals per scale; 0 downstream calls; 0 seals; 0 publications. |
| Source Code Provenance | QUALIFIED | Algorithm `sha256-root-relative-v2+scope`, base `c9398c2b`, 519 files; measurement digest `05301271...`. |
| Default Runtime & io_uring Attribution | NOT_MEASURED | No qualifying default-runtime evidence; controlled classic fallback evaluated. |
| Physical Source & Storage I/O | NOT_MEASURED | Hardware page cache, storage controller buffers outside cooperative model. |
| Namespace Child Process CPU & RSS | NOT_MEASURED | Child process cgroups and namespace-internal resource overhead not isolated. |
| Parent Driver Execution Envelope | NOT_MEASURED | Original parent driver dropped silently; envelope is `null` (reconciled honestly). |
| Coupled Witness Overhead | NOT_SEPARATELY_MEASURED | Bare native baselines reported separately; witness coupling delta not isolated. |
| Positive Native Incremental Admission (A, N, T, R) | BLOCKED / UNMET/HELD | Incremental native admission blocked; schema fingerprint immutable; positive admission UNMET. |
| Production Implementation (BW-C20:F / BW-C20:I) | HELD | Production engine, wire format, automated scheduling, and retention/GC remain strictly HELD. |

- **Work Scaling Caveat:** Source reads and staging work grow with accumulated history across the three evaluated scales
  (fresh fixed-change source reads: 878 KB -> 3.31 MB -> 13.09 MB; staging reads: 4.38 MB -> 14.23 MB -> 53.74 MB). The isolated
  Cut 2 windows also show growing writer reads, staged metadata, and logical hash work. These three tiny scales do not establish
  an asymptotic bound; literal $O(1)$ scaling is **NOT CLAIMED**, no engine ranking is asserted, and no production adoption
  recommendation is made.
- **Validation Status:** 37 integration test suites (304 tests) passed prior to the timing repair; 26 focused repair tests passed
  and received security approval; structural gates pass. Release acceptance requires exact candidate full-CI,
  PR approval, and merged-SHA verification; the delivery PR and its checks record the actual results.
  Receipt publication does not confer release-gate acceptance.
- **Owner F Recommendation:** Production implementation of `BW-C20:F` and `BW-C20:I` remains strictly **HELD**; positive native
  admission is **UNMET/HELD** without silent approval.
- **Roadmap Invariant:** The 20-workpackage Option B dependency graph is preserved verbatim. No fourth harness or 21st workpackage
  is created. Full technical feature contract is published in [`docs/features/blue-whale-bw-c20-qualification.md`](../features/blue-whale-bw-c20-qualification.md).

### 5. Hosted Validation Follow-Up (2026-10-08)

PR #882 merged after all 39 local gate commands
passed. Hosted CI run 37820670427 then found one incorrect assertion in the verification-origin test
when bubblewrap was unavailable. The implementation correctly failed closed with
`IntegrationContractError.code === 'BWRAP_UNAVAILABLE'`; the test matched that code against the
human-readable message instead. The locally available bubblewrap capability left that branch untested.

The test-only follow-up asserts the typed error and deterministically exercises unavailable isolation,
allowing only the capability probe and rejecting extraction or an unisolated fallback. Native runtime
source, captured measurements, receipts and engine pins are unchanged; `BW-C20:F/I` remain HELD.
The follow-up requires full local acceptance and exact merged-SHA hosted validation, with results
recorded in its delivery PR. The other original hosted jobs (lint, Python and visual) passed.

## Owner handoff: F readiness proposal and independent C08 capacity slice (2026-10-08)

The Owner authorized parallel advancement of two bounded deliverables: a documentation-only
native-witness readiness/authorization proposal within BW-C20, and the smallest coherent,
non-destructive, engine-neutral BW-C08 capacity/free-space and growing-quota slice. The delivered
BW-C01 prerequisite permits C08 to proceed independently of held production F and engine/format
choices. No fourth research harness, 21st package, or new Option B dependency is introduced.

The Owner selected explicit advisory treatment of unavailable capacity and unknown demand estimates
for this first C08 slice. Only demonstrable insufficient space may block a phase; a metadata estimate
is not proof of complete-operation sufficiency. No fixed/relative reserve, bypass flag, or quota
increase is adopted. Existing runtime disk-full handling and archive admission limits remain binding.

The F proposal must retain native A/N/T/R admission as BLOCKED and positive native admission as
UNMET/HELD, with schema/migration compatibility, witness strategy, writer envelope, routine commitment
compatibility and engine/format interoperability presented for explicit Owner approval. Publication
of the proposal does not grant production F/I implementation authority. BW-C04 retains fresh format
marker bootstrap ownership; BW-C17 consumes it.

Current delivery scope is selective-export capacity assessment/preflight plus existing growing-quota
regression coverage, not a claim that all C08 export/restore/destination integration is complete.
Legacy/protected export, restore phases and future destination integration remain explicit follow-up
scope. Storage health/dashboard UX belongs to BW-C11; scheduling, retention/GC, live restore,
credential/hardware operations and production data/schema rewriting remain outside this handoff.

Implementation, independent review and frozen exact-candidate local/hosted acceptance are in progress.
The Owner subsequently authorized deployment after reviewed PR integration and acceptance; any
app-only release must preserve current data format, mounts, non-root identity, archive default-off
configuration and Docker/Tailscale MTU at 1280 or lower. No deployment is claimed at this checkpoint.

The [native witness proposal](../features/blue-whale-bw-c20-foundation-native-witness.md) compares
same-database positive ledger and transaction-coupled identity/exact-cut staging strategies, and
explicit new schema versus versioned witness-opener compatibility options. Independent architecture
review approved the documentation-only proposal after reconciliation against published evidence and
native source contracts. This is proposal review, not Owner implementation/migration/engine approval.
Publication acceptance remains part of the integrated delivery gate.

### Integrated candidate review and focused evidence (2026-10-09)

The [C08 selective-export contract](../features/blue-whale-bw-c08-capacity-preflight.md) adds
configured-staging `statfs` metadata to existing Owner-only export options and phase assessments to
job status. BigInt byte counts remain exact decimal strings; unavailable or estimated demand remains
advisory. The initial rejection envelope is deliberately narrow: nonempty upcoming output with zero
reported available bytes, a verified non-root process, valid nonzero filesystem accounting, and an
established destination. Root/reserved-block uncertainty, unverified identity and provisional ancestor
measurements cannot establish rejection. Neither metadata estimates nor a passed check guarantee
complete-operation space, mount stability, write permission, physical I/O or a storage reservation.

Independent general and security reviews approved the repaired integrated candidate. Parent-run
focused acceptance passed seven suites / 117 tests; capacity utility and selective exporter coverage
is 100% in the broader focused backup corpus. The growth regressions append only after planning,
at the source's staging boundary, and verify per-chunk rejection before a trailing retained row is
fully staged. Existing manifest, per-entry, aggregate and compressed-upload limits are retained.
The tested successful cleanup path preserves source bytes and foreign scratch residues; cascading
cleanup faults retain the existing retry contract, not a universal zero-residue claim.

An earlier diagnostic Node run was intentionally terminated when review required candidate repairs;
it establishes no acceptance. Final frozen full local acceptance, PR integration, exact merged-SHA
hosted success and subsequent app-only release/deployment remain owed at this publication checkpoint.
No full BW-C08, BW-C20:F/I, secondary destination, scheduling or broader Blue Whale completion is claimed.

The first frozen full-gate attempt failed the staged new-file complexity check: the original capacity
probe exceeded the 120-line own-function cap. Its 659 Node suites / 11,781 passing tests satisfied
the unchanged strict/expanded coverage contracts, but only 23 commands executed before the failed
early lane prevented the remaining release stages; this is not full acceptance. The integration
owner split probing into cohesive typed-path, ancestor, metric and result helpers without changing
the public contract. Focused tests and 100% utility coverage remain green; the staged complexity
check now passes. The failed run is retained as history, and a fresh exact-candidate full gate is owed.

### PR #884 integration and 3.12.0 release preparation (2026-10-09)

PR #884 merged the bounded C08 implementation and F decision proposal at
`8651781dc893a796cf41378769710ed5fdd061ac`, exactly matching locally accepted tree
`9094f934b196fd84a15f0be773e5ff540303480d`. The repaired full-gate run
`10cdd977-48d5-49a2-8973-58d2b9c98061` passed all 39 commands: 659 Node suites / 11,781
passing tests (one existing skipped test), unchanged strict/expanded coverage, sensor/Python and
frontend checks, browser journeys and all three blocking visual suites. Architecture, general and
security review approved their respective bounded scopes. The feature branch was removed after
ancestry verification, and both checkouts were synchronized to clean master.

Exact merged-source hosted CI run `37869563689` remains in progress at this checkpoint. The Owner's
subsequent deployment request authorizes preparation of additive-feature release **3.12.0** against
that immutable source revision. Dry-run checks found no existing reservation, origin release tag or
tag in either registry namespace; the release ledger candidate appends one reservation without
altering prior entries. This does not claim publication, deployment or hosted success.

Publication remains gated on accepted release-reservation integration and exact-source hosted
success. The app-only rollout must retain format 2, the current ten mounts, user `10001:10001`,
restart policy, archive default-off state and MTU 1280. It must not run Pi rollout, production restore,
schema migration, credential changes, scheduling or retention/GC. Generated-fixture and manual
read-only capacity inspection instructions are retained in the C08 feature contract.

## Owner decision: bounded fixture-only native-ledger pilot (2026-10-09)

After review of the F proposal, the Owner selected all six recommended research directions through
explicit multiple-choice decisions and instructed the integration owner to continue:

| Decision | Authorized research direction | Boundary retained |
| --- | --- | --- |
| Schema compatibility | Investigate an explicitly new runtime-schema-version design with an exact research fingerprint. | No production schema version is adopted, no live migration occurs, and pristine V10 openers/validation remain unchanged. |
| Durable database witness | Evaluate a same-database credential-free positive ledger containing transaction-final postimages and tombstones, including trigger side-effects. | No claim that TEMP observers, proxies or attached journals solve native durable coupling; no production writer instrumentation is authorized. |
| First proof scope | A narrowly bounded generated-fixture research pilot using the existing third durable-admission harness. | No fourth harness, 21st workpackage, production-module change, complete F/I point, C03 unblocking, private production-data rehearsal or native A/N/T/R admission upgrade. |
| Routine verification | Compare incremental/composable verification candidates against independent reconstruction/oracles while preserving legacy DLA/selective-reader semantics. | No commitment scheme or archive format is adopted; count-prefixed Class A compatibility and historical hash costs remain explicit. |
| Support/cost limits | Measure paired bare/coupled writers and fixed-delta/idle fresh/reused paths before proposing numerical limits. | Writer, capture, hashing, metadata, startup and oracle costs stay separately accounted; tiny fixtures do not establish universal ceilings or asymptotic guarantees. |
| Repository candidates | Retain both Restic and Borg as research candidates. | No production engine selection, ranking, format adoption or bypass of the raw-media benchmark gate. |

The authorized write envelope is research tooling within
`tools/blue-whale/bw-c20-durable-admission/`, focused generated-fixture tests and feature-specific
research documentation. Application composition roots, runtime modules, production openers,
persisted data, credentials and deployment configuration are outside that envelope. The parent
alone owns shared research-contract integration, canonical tracker/index changes and release
acceptance. Native-writer compatibility and existing dependency-injection seams were assessed
before bounded implementation lanes are assigned.

The canonical 47-row inventory remains authoritative: 34 active included tables, seven historical
migration tables with explicit blocked mutation dispositions, and six dropped payload-free table
touches; 41 tables are projected. Structural accounting, exercised workflows, supported research
cohorts and current native BLOCKED dispositions remain distinct. A generated candidate-schema
proof must not be relabeled as positive admission under unchanged pristine V10 production openers.

Use published reports and sanitized receipts only. Preserve prior harnesses/reports/receipts and their
source-bound historical qualification; do not rerun the old 24-case / 936-phase matrix merely to
establish this new bounded proof. Default-runtime/physical I/O, power-loss durability, namespace
resource attribution and source/signer authenticity remain unclaimed unless independently qualified.
Unknown measurements remain unavailable/null, never zero or a passing efficiency claim.

Production F/I, live schema migration, archive activation, operational C02 exports, production
restore, key/credential operations, hardware/deployment, scheduling and retention/GC remain held.
C04 retains fresh format-marker bootstrap ownership and C17 consumes it; the approved 20-package
Option B graph and daily cadence/deferred RTO/infrastructure decisions are unchanged. The previously
delivered partial C08 slice is not expanded by this research authorization.

### Pilot implementation checkpoint: qualification not yet established

The [pilot contract](../features/blue-whale-bw-c20-native-ledger-pilot.md) and the F proposal's
authorization ledger now distinguish the six research decisions from the continuing production holds.
The clean coding clone was fast-forwarded to baseline `7581fca0173aae8ece57fd7b2848841fc9905818`
before creating `bw-c20-native-ledger-pilot`; the unrelated primary-checkout changes were not used.

Focused checks are iterative evidence, not a frozen qualification receipt:

- The research schema/transaction-ledger lane passed 55 new focused tests plus its existing
  recorder/refusal regressions at its pre-integration checkpoint. Exact production V10 rejection
  remains binding; instance-provenance additions still need final integrated verification.
- Parent corrections passed 22 file tests, including genuine native-lock append/profile execution,
  filtered candidate publication after process interruption, explicit EOF supersession, durable
  replay after reopen, and rejection of a changed profile that retains its old revision. Full raw-prefix
  recovery scans are separately metered; routine controlled append checks do not claim unread bitrot
  detection or universal coverage of unmanaged file writers.
- The initial component tests passed, but independent review and a parent-generated reproduction
  showed that empty base metadata could become a verified capability. Typed seed coverage, source
  instance binding, semantic fragment validation, parent continuity and independent object readback
  require correction. Component qualification remains rejected despite those passing tests.
- The initial cost tests passed, but artifact review found labelled rather than actual process reuse,
  estimated logical bytes, missing-metric zero substitution and unmatched generated-SQL workloads.
  Real matched native-method/process measurements and fail-closed validity checks are being corrected;
  no performance or efficiency result is qualified or published.

Component trust-boundary corrections and cost corrections have disjoint writer ownership. Final
integration must independently verify both terminal artifacts, reconstruct two changed cuts through
both retained engines against independent 41-table/file expectations, and recheck the earlier cut
after the later cut. Only then may a fresh source-frozen capture, sanitized evidence, independent
review, exact-candidate full local gate and exact merged-source hosted gate qualify this pilot.
No research deployment, production migration, native admission upgrade or F/I completion follows.

### Pilot implementation checkpoint — not qualification evidence

Subsequent parent corrections passed 28 focused component/seed tests: actual zero-tip-only capture,
all 41 typed tables within a read snapshot, retained initial observation/profile/static file bytes,
pure public validation and source-bound staging provenance. Tests also reject a self-shaped receipt
file as a verified base. Positive fresh-process base hydration is not qualified; genuine existing
capability reuse and native writer process-continuity measurements are separate outcomes.

The integration branch contains fixture-only schema/ledger tooling and real native database and
observation/profile method exercises. Before subsequent component integration edits, the parent
independently verified 55 schema/ledger/native-database tests and the preserved database refusal
regressions. The parent then corrected the file lane's routine full-prefix read, raw recovery
publication, lost replay identity and revision-only unchanged-preimage inference. Its three focused
file suites passed 22 tests, including real subprocess interruption, candidate-filtered recovery,
explicit projected EOF supersession, persistent replay and separately metered full-prefix recovery.
These are iterative local checks, not a frozen source-qualified receipt or production admission.

Component and cost qualification remain **unaccepted**. Independent review found that empty saved
component metadata could mint a verified capability; a parent-generated `{}` metadata reproduction
confirmed that false positive despite passing component tests. The correction lane must establish
exact recoverable 41-table seed evidence, source-instance/context provenance, strict fragment and
parent validation, immutable capabilities, protected independent readback and verified persisted
lineage before any positive component result is accepted. No complete recovery point is claimed.

The initial cost implementation also passed focused tests but did not establish the declared process
lifecycle or workload comparison: fresh/reused were labels, direct generated SQL was described as
native ingest, and missing/estimated metrics could produce optimistic totals. The correction must
execute matched real native calls, prove actual process/handle conditions and identical public seed
and poststate, measure the declared windows and preserve unavailable metrics. Neither test count
nor a self-shaped `QUALIFYING` result substitutes for this evidence.

Owed integration remains: independently reconcile both corrections; compare two changed cuts and
the earlier cut after later changes through both pinned engines against full independent 41-table
and file oracles; freeze and qualify bounded paired measurements; complete general/security review,
exact-candidate local release acceptance, linked PR integration and exact merged-source hosted
success. No research deployment, live database migration or production engine adoption is authorized.

### Pilot review checkpoint — source-frozen capture remains blocked

Later independent security review accepted the bounded file-history remedies: a missing or shortened
publication log is checked against its durable tip and private observation state, and loss of the
entire journal cannot silently reseed source roots that retain their incarnation markers. Recovery
repairs a lagging tip under serialization. This does not qualify rollback of all metadata/markers,
power loss, source authentication or native root admission.

Iterative engine/procedure checks passed before the latest corrections, but general review still
rejected source-T fixture fabrication, insufficient seed/cut bindings, misleading injected-run
receipts, unsafe control-directory reuse and phase labels that did not enclose the actual work.
The correction keeps any empty-media transport artifact in the control namespace only; actual T
remains outside the positive observation/profile cohort. Test counts do not close these findings.

Independent cost reviews likewise rejected self-labelled/stale calibration, mutable or borrowed
worker branding, discarded raw measurement bindings, incomplete-trace numeric deltas, lost fresh
idle metrics, insufficient public-request/state comparison and misleading HEAD/process labels.
The acceptance contract now requires separately charged real warm-up followed by the same second
delta in fresh and reused conditions, with complete supported-file state and actual process evidence.
Native ACK scans remain part of ingest unless genuinely instrumented otherwise; no separated-cost
claim follows merely from a metadata label.

Correction artifacts and focused failures are still being reconciled. No frozen six-cell capture,
source-qualified pilot receipt, exact integrated full-gate acceptance, new pilot PR or production
deployment has been accepted. Existing historical reports and receipts remain unchanged.

### Historical initial pilot capture (pre-normalization baseline 7581fca; 2026-10-09)

The frozen non-injected parent candidate run executed the default durable-admission comparison CLI
with exit code 0 (`node tools/blue-whale/bw-c20-durable-admission/run.js --component-comparison --execute --scratch-root <freshprivate> --tools-dir <verified> --scales 128,512,2048 --cuts 2 --engines restic,borg --trace-mode classic`).
Its authoritative code-tree digest was `dc4508c697201ac9e403e023542e6c6267489f374dc7613e736374b50d98fd57`
over 559 files under algorithm `sha256-root-relative-v2+scope`, based descriptively on Git base
HEAD `7581fca0173aae8ece57fd7b2848841fc9905818` (`dirty: true`; descriptive only — the code-tree digest
is the sole authoritative identity and is not commit-qualified). Code was unchanged and pre-run and
post-run source closures and manifests were identical.

Independent security reviews (two reviews) and oracle reviews approved their respective bounded scopes:
the corrected component trust boundaries, child bubblewrap (`bwrap`) source-denied namespace isolation,
exact-cut recovery, and paired writer measurement methodology under classic I/O tracing. This approves
bounded mechanisms only, NOT a dataset-wide full gate. Full local release gates and hosted CI are not
yet run; this checkpoint does not claim that the PR is merged, CI is accepted, or the full 936-phase
legacy matrix is qualified.

Curated numeric metadata from this initial capture is preserved in companion receipt
[`docs/features/blue-whale-bw-c20-native-ledger-pilot-capture-7581fca-receipt.json`](../features/blue-whale-bw-c20-native-ledger-pilot-capture-7581fca-receipt.json).
Exact raw artifact SHA-256 hashes were independently verified:

- Raw comparison report: `b06134a1ffc383f3636973fcfa01b64bde5af473fafc7c187220c99eaba877cf`
- Pre-run source manifest: `ef533d8206755e90b5f4a587db8add25c7d82c93cf24d27ca3333f3a5671cc9a`
- Paired cost receipt: `6e89c0e02293de25c069141cf5f8fb34a369367adefb04f96effe32185fc9d71`
- Pre-run and post-run provenance manifests: both `83a81a0a34846a3013099e6fdde0d6d09b0acbf171adcefbac6d895ccb862af7`

The factual scope accounting preserved all structural boundaries:

- **Structural coverage:** Canonical 47 tables (34 active included, 7 historical migration tables with
  blocked mutation dispositions, 6 dropped table touches contributing names only without payload).
  All 41 projected typed tables and 98 original V10 triggers were preserved verbatim.
- **Candidate schema:** Experimental schema V11 was a tools research variant only; the unchanged production
  opener rejects research schema V11. No production schema migration or adoption was authorized.
- **Named DI cohorts:** Structural 47 tables; runner exercised ingest batches, Purpose updates,
  observation appends, and resident-profile put/delete; focused test suites qualified rename, assignment,
  ingest gaps, and accepted-receipt versus blocked-commit transaction boundaries.
- **Dual-engine reconstruction:** Retained candidate engines Restic 0.19.1 (`20d41426...`) and BorgBackup
  1.4.5 (`1410e286...`), ranking `NOT_RANKED`. Reconstructed Cut 1 (41 tables, 7 files) and Cut 2 (41
  tables, 6 files due to profile delete) under bubblewrap source-denied namespace isolation (`allDeniedInChild: true`),
  matching legacy Class A and Class B roots for both engines. Re-extracted Cut 1 after Cut 2 matched all
  41 tables and 7 files, with archive IDs matching original C1 IDs exactly for both engines (Restic: app
  `8ff0a2d4`, media `3af976e7`; Borg: app `b1e8acb6`, media `9f3754af`). Verification checked against source
  oracle `oracle-81f0d336952be41ee4d451ea374361edbb16df7c20eda9b801ef5e476323eb7f`, independently pinned
  before Cut 2 was materialized in the repository from held handles.
- **Entity boundaries:** The neutral control-media artifact was not a source T entity.
  Source private `.bw-research-incarnation` was excluded from portable
  content and separate from the control-media-only sentinel. Idle cut C3 produced unchanged cursors
  (`authority seq 4`, `files seq 5`) and null fragments; carried metadata only. Fresh positive component
  base hydration remained UNQUALIFIED pending trusted handoff; separate from fresh native writer continuity.
- **Paired writer costs (six cells):** Evaluated across scales 128, 512, 2,048 in fresh (three distinct
  worker processes) and reused (single process) conditions (12 matched variant streams). Step 1 warm-up
  was charged separately; Step 2 measured delta evaluated a fixed 32-event ingest batch, Purpose update,
  observation append, and profile put; profile delete was exercised separately in control C2.
  Ingest included its ACK-history scan explicitly. PublicIntentBytes
  measured request input size (16,587 B for 128/512; 16,619 B for 2048), not physical writes. Every window
  verified against a 42-byte calibration probe. In all six cells, signed source reads were exactly 827 B,
  signed DB/WAL reads were 7,738 B, and signed DB/WAL writes were 70,040 B. Original receipt summary
  (`qualifyingCells: 0`, `qualificationScope: "Local matched write-window observations only; syscall I/O is not qualified by this receipt"`)
  was preserved without alteration. Physical source I/O, default runtime I/O, namespace child CPU-RSS
  remained NOT_MEASURED; parent setup syscalls UNKNOWN; whole workflow INCOMPLETE.
- **Production holdings:** Native admission remained BLOCKED (`fullPointAdmission: false`). Production `BW-C20:F`
  (Foundation) and `BW-C20:I` (Integrated Proof) implementation, live database schema migration, archive
  activation, production restore, engine/format selection, power-loss durability guarantees, machine
  authentication, RTO commitments, Pi/hardware operations, automated backup scheduling, and retention/GC
  remained strictly HELD.

### Integrated pilot evidence captured — release acceptance and PR integration pending (2026-10-09)

Following fast-forward of `master` to revision `df65aca72a7022a15d8bc867dfd8664151309145` (incorporating
seven frontend commits outside bounded research inputs) and git stash restoration that normalized 42
source file modes to `0644` with all 559 file content hashes identical, the parent re-ran the exact
default non-injected durable-admission CLI (`node tools/blue-whale/bw-c20-durable-admission/run.js --component-comparison --execute --scratch-root <freshprivate> --tools-dir <verified> --scales 128,512,2048 --cuts 2 --engines restic,borg --trace-mode classic`).
Execution completed with exit code 0.

The new authoritative code-tree digest is `9dfc89ef3271551d898e00931642468d167c7ddcbe1cbd07d2211b7aea9da7b1`
over 559 files under algorithm `sha256-root-relative-v2+scope`, based descriptively on integrated Git
HEAD `df65aca72a7022a15d8bc867dfd8664151309145` (`dirty: true`; descriptive only — the code-tree digest
is the sole authoritative identity and is not commit-qualified). Code is unchanged and pre-run and
post-run source closures and manifests are identical. Declared report, source manifests, and measurement
references were checked; credentials and live keys were never inspected.

Curated numeric metadata for this integrated candidate is recorded in current receipt
[`docs/features/blue-whale-bw-c20-native-ledger-pilot-receipt.json`](../features/blue-whale-bw-c20-native-ledger-pilot-receipt.json)
and detailed evaluation in [`docs/features/blue-whale-bw-c20-native-ledger-pilot-evidence.md`](../features/blue-whale-bw-c20-native-ledger-pilot-evidence.md),
governed by the [pilot contract](../features/blue-whale-bw-c20-native-ledger-pilot.md).
Exact raw artifact SHA-256 hashes from the integrated run were independently verified:

- Raw comparison report: `b504b273a2ea3fc7b438ce6808607b96bbd51375d9e384ae022a29aa075fa26e`
- Pre-run source manifest: `ffd8fae81054d3750b11815ae02d92f951bfdb33a6d637b628e0f553e7bb5164`
- Paired cost receipt: `41ff25d46ccd291918f79f2dc92a2af6c43881ce300aee6fc2ed0bb878391d42`
- Pre-run and post-run provenance manifests: both `4f56b1d6e4319ee3299e8ca5686a63f53ad355727cc8999a53c12a39ffbffcdd`

The integrated capture establishes the following bounded research evidence:

- **Structural coverage:** Canonical 47 tables (34 active included, 7 historical migration tables with
  blocked mutation dispositions, 6 dropped table touches contributing names only without payload).
  All 41 projected typed tables and 98 original V10 triggers remain preserved verbatim.
- **Candidate schema:** Experimental schema V11 is a tools research variant only; the unchanged production
  opener rejects research schema V11. No production schema migration or adoption is authorized.
- **Named DI cohorts:** Structural 47 tables; runner exercises ingest batches, Purpose updates,
  observation appends, and resident-profile put (profile delete is exercised in control cut C2); focused
  test suites qualify rename, assignment, ingest gaps, and accepted-receipt versus blocked-commit
  boundaries.
- **Dual-engine reconstruction:** Retains candidate engines Restic 0.19.1 (`20d41426...`) and BorgBackup
  1.4.5 (`1410e286...`), ranking `NOT_RANKED`. Reconstructs Cut 1 (41 tables, 7 files) and Cut 2 (41
  tables, 6 files due to profile delete) under bubblewrap source-denied namespace isolation (`allDeniedInChild: true`),
  matching legacy Class A and Class B roots for both engines. Re-extracted Cut 1 after Cut 2 matches all
  41 tables and 7 files, with archive IDs matching original C1 IDs exactly for both engines:
  - Restic C1: application `87cd58a27896f07e99227c6843103aada92d0310e93456c0ba33ce3f190765d8`, media `b46e9dc308d4ee722f7201842af18412a589bbc19df9de141c10609a9abc71c8`
  - Borg C1: application `501f2ef343b7bec611c58de4ceb054d2f0d7de2407251313f6fa1d63fdcfeaf6`, media `1e62d8aa16024aee27cc7cc8a80bf8a9b19e1029b36d863a144f5e6492489222`
  - Restic C2: application `638e54e9f9d55035f209e4b57e04f938d74b1b0d746e703a9831bc8c65f27dd5`, media `5999c18845751bf0f413bb47367e69ccad7f7b7846ef92b176325b534f6f7070`
  - Borg C2: application `1ce8fb4c95f2a5167d2b1e5aa066c06c56ad4df570e8e804736f0423841c5461`, media `1f916b61ecdfbb62702b29327b2c044ef011282808ba86063f4eef6c4efb9f58`
  Verification checked against source oracle `oracle-bb96580562230881a00500c6df73cbc3bf2857d7b888cff2310602a53eab4fa4`,
  pinned at C2's source state. C1's separate oracle was pinned before C2 mutations; both were
  materialized later from their held SQL and file handles.
- **Entity boundaries:** Source private `.bw-research-incarnation` is excluded from portable content, and
  the separate neutral control-media artifact manifest carries no source T entity, publication, or
  cursor; the private source incarnation marker and control-media artifact are not conflated. Idle cut C3
  produces unchanged cursors (`authority seq 4`, `files seq 5`) and null fragments; carries metadata only.
  Fresh positive component base hydration remains UNQUALIFIED pending trusted handoff; separate from fresh
  native writer continuity.
- **Paired writer costs (six cells):** Evaluated across scales 128, 512, 2,048 in fresh (three distinct
  worker processes) and reused (single process) conditions (12 matched variant streams). Step 1 warm-up
  is charged separately; Step 2 measured delta evaluates a fixed 32-event ingest batch, Purpose update,
  observation append, and profile PUT only (profile delete is exercised in control cut C2). Ingest includes
  its ACK-history scan explicitly. PublicIntentBytes measures request input size (16,587 B for 128/512;
  16,619 B for 2048), not physical writes. Every window verified against a 42-byte calibration probe.
  In all six cells, signed source reads are exactly 827 B (coupled 2,530 B minus bare 1,703 B), signed
  DB/WAL reads are 7,738 B, and signed DB/WAL writes are 70,040 B. An exhaustive audit verified 180 total
  window artifact references (36 windows × 5 artifact refs: config, output, trace, time, calibration)
  and 102 unique physical artifact hashes (96 worker files: 24 workers × 4, plus 6 calibration probe traces)
  under known cell roots. Original receipt summary (`qualifyingCells: 0`, `qualificationScope: "Local matched write-window observations only; syscall I/O is not qualified by this receipt"`)
  is preserved without alteration; curation records controlled local observations (`CLASSIC_TRACED_COMPLETE`),
  not whole-workflow qualification. Physical source I/O, default runtime I/O, namespace child CPU-RSS
  remain NOT_MEASURED; parent setup syscalls UNKNOWN; whole workflow INCOMPLETE.
- **Production holdings:** Native admission is BLOCKED (`fullPointAdmission: false`). Production `BW-C20:F`
  (Foundation) and `BW-C20:I` (Integrated Proof) implementation, live database schema migration, archive
  activation, production restore, engine/format selection, power-loss durability guarantees, machine
  authentication, RTO commitments, Pi/hardware operations, automated backup scheduling, and retention/GC
  remain strictly HELD.

## Bounded research delivery complete: PR #895 merged; hosted CI blocked on account billing (2026-10-09)

PR #895 ([delivery](https://github.com/mv2sa/terrarium-tracker/pull/895)) merged into `master` at
`1bfb4000f6ce6b0560221bfccb7cd2cbbe769963` at 2026-10-09T17:17:22Z from reviewed head
`0253a75d64c8787c733e72f51d4cc84c82ecde55`.

Pre-merge local gate validation executed the exact canonical command:

```sh
npm run ci:all -- --scratch-parent <approveddiskbacked>
```

The run passed all 39 blocking gate commands and all three visual test suites with exit code 0.
Intermediate iteration failures (expected rename
wire registration, new CLI TMPDIR requirements, scoped migration timeouts, and Markdown formatting)
were corrected cleanly before final local acceptance without altering the frozen research implementation.

The merged source-tree fingerprint was independently re-verified against the post-merge tree:
`9dfc89ef3271551d898e00931642468d167c7ddcbe1cbd07d2211b7aea9da7b1` over 559 files under algorithm
`sha256-root-relative-v2+scope`, matching the captured code tree exactly. Raw integrated research hashes
and receipts remain untouched (`component-comparison.raw.json` hash `b504b273...`, `source-manifest.pre.json`
hash `ffd8fae8...`, `costs/paired-cost-receipt.json` hash `41ff25d4...`, provenance hash `4f56b1d6...`).
The original source HEAD `df65...` (`dirty: true`) capture record is preserved as descriptive history;
merged head content matches the captured scope, distinguishing source-tree verification from capture
identity.

Post-merge focused verification on exact merged HEAD `1bfb4000f6ce6b0560221bfccb7cd2cbbe769963`
was executed by the parent with the real pinned engines environment configured: 22/22 tests passed
across four focused suites (`comparison-native`, `control-native`, `bridge-security`, and
`cost-evidence-security`) with zero source changes. This establishes positive merged-source execution
evidence, distinct from the pre-merge full gate and the externally blocked hosted CI run.

**Hosted CI Real Block:** [Hosted CI run 37965207634](https://github.com/mv2sa/terrarium-tracker/actions/runs/37965207634)
on exact merge commit `1bfb4000f6ce6b0560221bfccb7cd2cbbe769963` failed all four workflow jobs before
runner initialization (`steps: []`, `runner_name: ""` empty) with the exact annotation:

> "The job was not started because recent account payments have failed or your spending limit needs to be increased. Please check the 'Billing & plans' section in your settings."

No application or test suite ran, so this provides no hosted pass or failure evidence for the code. This is an external
GitHub account billing limit that only the repository Owner can resolve. At that checkpoint no hosted
CI waiver had been given, and no
production deployment, release publication, or archive activation is claimed or authorized. Merged-source
hosted qualification remains **BLOCKED** pending Owner billing/spending-limit resolution and an exact-SHA
hosted re-run.

Branch cleanup completed: the owned feature branch `bw-c20-native-ledger-pilot` was deleted locally and
remotely after verifying that its head commit `0253a75d` is an ancestor of `origin/master`. The current
checkout is a standalone validation clone with independent Git metadata (not a git worktree of the
primary checkout); prepared toolsets, ignored dependency links, and private raw research captures are
retained. The primary repository checkout has unrelated staged R1 changes and project documentation and
remains untouched. No personal host paths are committed. No separate owned worktree remains.

All production holdings remain strictly **HELD**: native A/N/T/R admission is BLOCKED (`fullPointAdmission: false`),
fresh positive component base hydration is UNQUALIFIED, and production `BW-C20:F` (Foundation) and
`BW-C20:I` (Integrated Proof) implementation, live database schema migration, archive activation,
production restore, engine/format selection, power-loss durability guarantees, machine authentication,
RTO commitments, Pi/hardware operations, automated backup scheduling, and retention/GC remain held.
Research remains strictly within the existing third harness; no fourth harness or 21st workpackage is
introduced.

## Owner acceptance: local validation is sufficient (2026-10-09)

The Owner instructed this session not to use GitHub Actions and accepted the local pass as sufficient.
This supersedes the hosted-CI delivery requirement above: no Actions rerun or billing resolution is
required to accept this bounded research delivery. Historical failed-to-start runs remain recorded;
they are not relabelled as hosted passes.

The pilot and delivery record are merged through #895 and #896, with final delivery merge
`7b77eb605bff180ed1dfe3fbf0c756563e57ee45`. Both exact local full gates passed all 39 blocking commands
and all three visual suites. The 559-file research fingerprint remains
`9dfc89ef3271551d898e00931642468d167c7ddcbe1cbd07d2211b7aea9da7b1`; captured receipts, raw artifact
bindings, six-cell observations, and independent reconstruction evidence remain unchanged.

The bounded research delivery is accepted and complete. Local acceptance does not authorize
production F/I, native A/N/T/R admission, a positive fresh component bootstrap, live migration,
archive activation, engine/format adoption, or deployment. Those existing holds remain unchanged.

## Owner continuation: BW-C20:F and trusted cold restart (2026-10-09)

Following locally accepted pilot delivery through PRs #895–#897, the Owner directed continuation
into the existing **BW-C20:F Foundation** work set. This is not another pre-project, research harness,
milestone, or workpackage. Historical authorization records above remain unchanged; this continuation
supersedes the prior instruction to await authorization for the bounded first Foundation slice.

The first implementation slice must establish trusted component bootstrap after **all participating
processes terminate**, not only worker restart under a surviving coordinator. Receipt-shaped JSON,
source-owned incarnation markers, self-hashes, and inode/mtime alone cannot establish authority.
The contract binds genuine source allocations, explicit arbitrary terrarium, canonical source paths
and roots, epoch, schema/spec/projection contracts, exact seed bytes, cut lineage, cursors, and required
history. Replay, cloned/replaced sources, stale epochs, changed seed bytes, relabelled roots, missing
history, and forged/replaced capabilities must fail closed before capture/publication effects.
The [component bootstrap contract](../features/blue-whale-bw-c20-component-bootstrap.md) records the
bounded behavior and evidence path; delivery acceptance is still pending.

The bounded implementation uses generated fixtures and independently provisioned durable trust
state outside source/cache rollback. Qualification must state that protection assumption explicitly:
separate directories and private modes do not establish comprehensive same-UID/admin isolation, and
signatures alone cannot detect rollback of the trusted authority itself. Production trust provisioning
and protection remain an explicit Owner gate, not permission to install a privileged service.

Execution inside F proceeds from cold bootstrap to shared source/capture/lineage, profile/continuity
and exclusion adapters, and cross-root coordination. Engine/format comparison belongs **inside F**
when the intended production workflow and target constraints make the comparison meaningful;
comparison does not authorize adoption. Restic 0.19.1 and BorgBackup 1.4.5 remain unranked candidates.
The approved Option B edges and C04 format-marker bootstrap ownership, consumed by C17, are unchanged.

Focused tests and exact full local validation using the prepared Node 22.22.1 toolset and approved
disk-backed scratch are required. **Do not query, trigger, wait for, or require GitHub Actions.**
Application/repository public assets are outside Blue Whale backup payloads; ordinary canonical
repository validation may fingerprint/snapshot them. No logo modification is part of Foundation.

No positive cold-bootstrap acceptance is claimed yet. The first slice does not complete F, unblock
C03, or admit a complete native A/N/T/R recovery point. Production instrumentation/migration,
archive activation, engine/format adoption, complete positive recovery, and deployment remain held
at their explicit acceptance/authorization boundaries. Existing captured evidence is retained verbatim;
new implementation requires its own exact-candidate evidence. Work stays in the isolated validation
checkout; the primary checkout's unrelated staged work and live data/configuration remain untouched.

### Foundation work in progress and acceptance boundaries

- Trusted cold bootstrap: independent architecture, general, and security reviews approve the
  bounded first component slice after trust/custody/source-validation findings were corrected.
  Parent focused and real three-process dual-engine execution passes, including earlier-cut
  preservation; final exact-candidate full local acceptance remains pending. This does not complete F.
- [Selective v2 misplaced-secret exclusion](../features/blue-whale-bw-c20-selective-secret-exclusion.md):
  the bounded safety implementation uses one shared filename policy for selective capture and
  restore admission. Independent policy/security review approved that exact scope with no must-fix
  findings; parent verification passed 70 cases in the four reviewed suites (73 in the five-suite
  focused matrix). Integrated local acceptance remains pending. Legacy v1 behavior and specialized
  positive formats remain frozen; older selective archives with newly prohibited paths reject whole.
- Remaining Foundation work includes source-writer coverage, profile/continuity integration,
  lineage/validation, cross-root coordination, and workflow/target-based engine comparison.
  Source T is not assumed empty in production; the fixture-only empty-T/control-sentinel proof
  does not satisfy raw-media integration. C02/C09 remain independent G branches, while C03 waits
  for accepted F and its existing prerequisites. No new dependency edge is introduced.

## Foundation first-slice delivery and local validation follow-up (2026-10-10)

PR #901 merged the independently reviewed cold component bootstrap and selective v2 safety slice
at `a4ca9a9e118a287971729f826e074bd37e017c9a`, from head
`516e0b5f35d61cf710ccab4b8e094511d806d2d8`. Its exact accepted pre-merge tree is
`78783d6ed0876a5a33590e0dcce0547af21eb3e1`. Local run
`d5b5a1e0-d860-4791-acf1-a421e57f17aa` passed all 39 commands in 1,485.390 seconds:
690 Node suites / 12,202 passing tests with strict backend and expanded coverage, 1,063 sensor
Python tests, 33 vision tests, 2,392 frontend tests, browser journeys 188/2/12/7 and blocking
visual suites 60/2/13. Three environment-conditioned native suites/eight tests were skipped in
that full run; separately declared real-engine acceptance passed seven tests in three suites,
including both-engine C1/C2 and original-ID C1 preservation. Parent also reproduced private
capability, source/epoch, raw checkpoint, and native-lock/in-flight refusal evidence.

Architecture, general and security reviews approved only that bounded first Foundation slice.
No full F/I, native A/N/T/R point, production trust provisioning, migration, archive activation,
engine/format adoption, scheduling/retention or deployment authorization follows. Existing research
receipts, the captured 559-file fingerprint, 47=34+7+6 accounting, 41 projected tables and all
98 original triggers remain unchanged. The primary checkout and live records were not touched.

Master gained unrelated idle-refresh/release changes while the PR was in flight, so merged tree
`c0e25df1752cf085b281560702b5ccfe8bf81fd5` differs from the accepted pre-merge tree. Its full
local attempts failed only inherited disk-backed deadlines: the Evergreen snapshot case (5 s),
the V10 snapshot-parent matrix (5 s), and one real backup-composition case (30 s). Focused unchanged
cases passed. A quiet full attempt, with no additional session verification running, still exceeded
the V10 matrix's five-second deadline. These are failed receipts, not exact merged acceptance.

The validation follow-up changes only that test's explicit bounded allowance to 30 seconds, matching
adjacent real snapshot cases. Its entire path-safety assertion matrix, native backup, query-only
snapshot, fingerprint and parent-permission assertions remain unchanged. No runtime deadline,
opener, coverage threshold, test selection, worker count or gate policy is weakened. The new exact
candidate still requires its own passing full local gate and review before delivery.

Native installation-scoped continuity work continues in an independent validation worktree inside
F, using the existing native service and lock. Its ordinary merge, reserved-publication ownership,
daily-file allocation, broader writer coverage and workflow-based comparison remain distinct
remaining obligations; first-slice delivery is not Foundation completion. Both storage candidates
remain unranked/unadopted. C04 format-marker ownership, consumed by C17, and Option B edges are
unchanged. GitHub Actions is not queried, triggered, awaited or required.

PR #902 completed the bounded validation follow-up at
`0f09db7db42e9de56076c9bbe71a75013a6b5de3`. Its merged tree
`66688af44bfc0e33b4429f71a6fd1a644c493922` exactly matches the candidate accepted by all
39 local commands in run `ad9198b9-c9e0-4147-9320-c9c419d1c317` (1,811.456 seconds).
Parent merged-source verification passed all 19 affected V10 tests and project-document checks.
A later receipt-reuse attempt unexpectedly started a fresh run after the comparison base changed
and was interrupted; that attempt is not a pass or reusable receipt. The historical exact-tree
full pass remains retained. New outgoing candidates require their own fresh acceptance.

The next unblocked F unit is installation-scoped native continuity. Ordinary unreserved merge is
the first named operation; owned reservation publication requires its separate explicit ownership
protocol and is not inferred from ordinary merge. Reservations/auth-side outboxes remain nonportable,
and unresolved state blocks point admission. One source per authority, initial observation
allocations and one successor per fresh session remain the first-slice envelope; new-day allocation
and broader writer/cross-root qualification are still owed within F. No production adoption or
deployment permission follows from either receipt.
The [native continuity adapter contract](../features/blue-whale-bw-c20-continuity-adapter.md) records
its exact installation/lock/custody envelope, pending recovery limits and required acceptance.

### Native continuity Foundation slice: qualification in progress

The tools-only continuity-enabled cohort now invokes the existing native unreserved merge under
its actual installation lock. Source capture, handoff, cold bootstrap and independent oracle pinning
use the same coherent lock cadence. Signed opt-in contracts and private current-version allocation
anchors bind source identity; protected pending state blocks uncertain operation recovery. Historical
anchors remain retained, reservations never enter portable payload, and source-owned NOOP JSON
cannot independently establish prior completion.

Parent focused qualification passed 285 cases across 19 suites, plus the later 76-case custody,
interruption, context and reopen matrix covering canonical/path-alias ownership refusal. Ten focused
interruption cases prove authority-bound pending refusal, initial absence/present-empty distinction,
cross-process NOOP replay/conflicts, old signed contract refusal and missing/forged/stale cadence
rejection. Separately declared real Restic/Borg three-process C1/C2/idle proof and original-C1
preservation passed; final reviewed-candidate full local acceptance remains pending.

General and security findings about immutable request input, operation-ID namespace, genesis
fencing, policy closure, original installation allocations and unverified source NOOP receipts were
corrected with focused regressions. Final architecture and security reviews approved the canonical
installation/path-alias correction, with parent verification passing all 76 custody/interruption/
context/reopen cases. The final declared real-engine proof passed after that correction. Exact
integrated full local acceptance remains pending; earlier runs do not qualify this new candidate.

This unit qualifies completed unreserved continuity operations only. Reserved publication/auth-side
outbox integration, positive recovery of unresolved protected pending operations, new daily-file
allocation and complete production writer/cross-root coverage remain owed within F. Both engines
remain unranked candidates; no format marker, production migration/activation, engine adoption,
complete native recovery point or deployment follows from this in-progress qualification.

## Native continuity delivery and next Foundation allocation slice (2026-10-10)

PR #903 merged the bounded native unreserved continuity adapter at
`66fc3784bf8d0655541f39f9639199f8b352413c`, from head
`0db311d54af5ddea957a1b23bba5a1cca186287b`. Its merged tree exactly matches accepted
candidate `4928bf1640782c051eb41cbf347729d72cf4df90`. Full local run
`41ea7b54-e7b4-413a-b30a-d7bf56edf4c1` passed all 39 commands in 1,351.867 seconds:
695 Node suites / 12,253 passing tests with backend and expanded coverage, all Python/frontend
checks, browser journeys 188/2/12/7 and blocking visuals 60/2/13. Four environment-conditioned
suites/nine tests were skipped in the full corpus; the separately declared native continuity
three-process proof passed through both pinned engines after the final converter change (66.375 s).
Parent merged-source verification passed 48 focused cases and project-document checks.

Independent architecture, security and general reviews approved the bounded adapter after
installation ownership/path-alias, genesis allocation, source NOOP completion, mutable request
input and shared operation-ID findings were corrected. The first full attempt's legacy array-seed
compatibility regression was fixed with strict explicit legacy validation while preserving native
authority-document checks; its narrow correction review and 57 focused cases passed. Other deadline
failures passed all 66 unchanged cases in isolation. The corrected exact full run above is the
accepted evidence; failed attempts remain retained as failures.

Owned merged branches were removed locally/remotely after ancestry verification. Validation master
is on the latest merged source. Private logs/toolset/evidence are retained before plain removal of
session-owned merged worktrees; the primary checkout and live records remain untouched.

The next unblocked F unit is protected native observation-file birth for arbitrary valid UTC days,
inside the same third harness. It must retain the original new-file allocation independently,
record pending state before creation, bind the first append/publication and signed birth inventory,
and validate cold C2 with the new day without reseeding C1. Unknown present files, missing/replaced
prior allocations and uncertain residues must refuse before adoption or mutation. Present-empty
enrolled files remain ordinary appends, not births. This is an explicit tools v3 opt-in, not a
source schema migration or permission for old capability JSON to adopt a broader writer.

Reserved publication/auth-side outboxes, positive unresolved-operation recovery, broader writer
and cross-root qualification and production-workflow/target-based engine comparison remain owed
within F. Full F/I, native A/N/T/R point admission, production provisioning/migration/activation,
engine or format adoption and deployment remain held at their explicit Owner gates. No fourth
harness, extra workpackage, format marker or hosted-CI requirement is introduced.

### Daily-file birth validation in progress

Initial implementation passed the seven-suite focused matrix and a real-engine three-process
execution path, but **daily-birth qualification is not accepted**. Independent security and
boundary evidence found unbound new-day regressions, replay side effects before refusal, unchecked
birth mutation/owner exports, missing effective observation-lock inventory, invalid time-of-day
acceptance and shallow request freezing. The separate boundary suite preserves those findings
as six failing acceptance cases; production correction is active. Existing nonempty-file and
success-only tests are not proof of present-empty or interrupted-allocation behavior. No passing
receipt from an earlier slice or engine reconstruction substitutes for closing these boundaries.

Subsequent reconciliation rejected the first corrective delivery despite 189 selected passing cases:
a test-stack-sensitive getter hid the bridge during an absence assertion, raw operation issuance
remained public, and completion/lock proof ordering was incomplete. The integration owner removed
that surface and completed the capability boundary directly. Genuine native-lock operations now
drive private birth phases; mandatory durable publication/tip/checkpoint/intent/raw-prefix evidence
precedes pending clearance. The protected first publication must match inventory identity and extent.
Privately retained immutable lock-acquisition records prevent empty-cadence mutation and refuse
foreign filesystem/lock-path overrides. No test-sensitive implementation is accepted as evidence.

Concurrency and serialization regressions were also corrected: allocation is rechecked under the
real lock so two first-day requests yield one birth and ordinary successor append; JSON snapshotting
preserves own `__proto__` fields, Date serialization and unrelated nested data. The security reviewer
approved those corrections, and parent verification passed all 57 related regression cases.
The latest declared real Restic/Borg three-process proof passed after completion corrections
(64.218 seconds). Final architecture/general review and a fresh exact full local gate remain owed.
Interruption tests are being strengthened to verify actual persistence boundaries and retained
uncertainty rather than merely asserting that a named fault threw. Daily allocation is not yet accepted.

The corrected protocol matrix now passes all 72 cases across three suites, including genuine
post-C1 faults: PENDING blocks capture, staging, handoff and cold bootstrap, the signed C1 head is
unchanged, and checkpoint/intent/anchor/inventory states match each persistence boundary. Completion
refuses a surviving matching intent or false raw-prefix verification. Immutable cadence records and
exact protected first-publication correspondence are enforced. The last architecture finding—caller
append lock overrides—was closed by rejecting filesystem, alternate-path, clock and lease overrides
before any source effects; its independent security review approved the narrow correction.
The final declared native three-process proof passed on that code (64.721 seconds). General review
of the protocol evidence and a fresh exact full local candidate gate remain pending; no earlier
selected test or happy-path pass is promoted to final daily-allocation acceptance.

## Protected daily birth delivery and owned publication continuation (2026-10-10)

PR #905 merged the completed native daily-file birth slice at
`5d79b53f993e5bc232fa9c3d814dec944b2cdb42`, from head
`07736e8ba64c13cb5d42644e7c8460580b693ba7`. Its exact accepted candidate tree is
`51559c48bd50b3791caf8ca7d3fa24163685e52f`: run
`eaf3bfa4-7e22-4cc0-bdee-b56798bc19e2` passed all 39 local commands in 1,329.557 seconds,
including 699 Node suites / 12,330 tests, strict backend/expanded coverage, all Python/frontend
checks, browser journeys 188/2/12/7 and visuals 60/2/13. Five conditional suites/ten cases were
skipped in that corpus; separately declared real Restic/Borg new-day cold proof passed after the
final lock guard (64.721 seconds). Parent protocol verification passed all 72 cases with exact
retained-state and all-consumer refusal assertions.

All enumerated architecture findings were corrected. The last canonical mutation-lock override
finding received independent security approval; general review approved the corrected protocol
evidence and bounded completed-birth slice. Initial selected-test claims, test-sensitive getter,
missing lock/operation/completion proof and misleading fault evidence were rejected rather than
grandfathered. An earlier full attempt passed commands but correctly failed toolchain integrity
when Python/Pillow generated 27 cache files inside the private prepared toolset. After independently
verified warm-up stability, the fresh exact run above passed without exclusions or policy waiver.

The merged tree is `8bd79fa1d2e325caac78755d6d4ba6dc34c9b3d8`, different because unrelated
TS-00 qualification changes landed on master concurrently. Exact merged-SHA validation passed
all 39 commands at `5d79b53f993e5bc232fa9c3d814dec944b2cdb42`, run
`dcf24974-f754-441c-9da3-cf305167a092` (1,318.508 seconds), including 700 Node suites /
12,338 tests with strict/expanded coverage and all browser/visual stages. The candidate receipt
and this merged-source receipt remain distinct evidence. Owned merged branches were removed
after ancestry proof; validation master is on merged source, with private evidence retained before
plain worktree removal. The primary checkout, live records and protected logo remained untouched.

The next unblocked F unit is completed **owned continuity reserve → publish** inside the existing
third harness. Native `reserveEvent()` and `publishReservedEvent()` remain distinct phases; events
are written before removal of only the matching reservation. Opaque protected tickets bind genuine
installation/cohort/source/session and exact event/request ownership. Unrelated reservations block
publication/capture and remain nonportable. An unfinished or uncertain ticket blocks ordinary
admission even after source/cache rollback; no blind cancellation or source-JSON ownership adoption
is allowed. The [continuity contract](../features/blue-whale-bw-c20-continuity-adapter.md) carries this
new in-progress v4 envelope. Positive interrupted publication recovery, auth-side role outboxes,
full writer/cross-root qualification and workflow-based comparison remain owed within F.

Completed reserve/publication is tools-only qualification, not production setup or full F/I.
Production trust provisioning, schema migration, archive activation, engine/format adoption,
complete native A/N/T/R point admission and deployment remain held at their explicit gates.

### Owned reserve/publication qualification in progress

The initial reserved-publication implementation passed its selected tests and two real-engine
paths, but independent review rejected raw phase/ticket issuance, unknown reservation adoption,
changed-content replay and weaker owner fencing. The integration owner replaced that surface with
private native-lock operation provenance, exact sidecar/event poststate readback, protected completion
records, signed reservation-state commitments and all-consumer pending readiness. Source-owned JSON
cannot mint ownership or clear uncertainty. An unrelated prepared file intent blocks both reserve
and publication; its source bytes, cursor, sidecar and protected state remain unchanged on refusal.

Parent verification passed 277 focused cases across 20 suites, including the corrected reserved
protocol, security, recovery-barrier, existing continuity/birth and authority regressions. Separately
declared real Restic/Borg paths passed with completed P1 replay verified after its process exits.
General review found a predictable capacity refusal occurring after protected preparation; the
native 10,000-event limit is now checked before PENDING. Capacity and exact interruption-state
evidence, final architecture/general approval, a fresh native rerun and the exact full local gate
remain pending. This record does not qualify the current reserved-publication candidate or full F.

Final architecture and general reviews approve the bounded completed reserve/publication protocol
after current-source root/request/checkpoint/replay-verifier findings were corrected. The capacity
guard now rejects before protected preparation inside the native lock, with a genuine 10,000-event
enrollment test proving unchanged source/sidecar bytes, cursor, ticket and pending state, and intact
readiness/staging. The interruption matrix requires exact named faults and checks their respective
protected phase, events/sidecar, intent, cursor and checkpoint state. Parent verification passed all
67 reserved cases across seven suites. Security approved the restored unrelated-intent recovery
barrier, while the final declared native run and fresh exact full local gate remain release evidence
still owed. No complete Foundation or production authorization follows from review approval.

### Completed owned publication and next restricted recovery (2026-10-10)

PR #906 merged at `531ae3a689b01a624595c7875efe25e8cc5c28ff`, exact head
`4735128fbe88eb6a5ac580dac9d8e517f138d085`, matching accepted tree
`880509308de5b8fe40d785589ae0aaf186fbc920`. Full local run
`3dcb32cd-36c3-4413-b572-28c05b1b9ebd` passed all 39 commands in 1,323.803 seconds:
707 Node suites / 12,405 passing tests, backend/expanded coverage and all browser/visual stages.
Five conditional suites/eleven cases were skipped in the corpus; the separately declared native
matrix passed both real Restic/Borg paths after final corrections (131.688 seconds), including
completed P1 replay after process exit, fresh C2 publication, original-ID C1 repeat and cold idle.
Independent architecture, security and general reviews approved the bounded completed-publication
scope. Identical merged tree and 47 merged-source cases were verified without relabelling evidence.
Owned local/remote branches were removed after ancestry proof; validation master is current, with
worktree artifacts retained for archive/plain removal. The primary checkout and live records were
untouched. No hosted Actions, production deployment or activation was performed.

The next integrated F slice is [restricted v5 owned continuity recovery](../features/blue-whale-bw-c20-owned-recovery.md):
one sealed predecessor, one protected operation, genuine process termination, restricted phase
resume and exact one-tail successor sealing. V4 pending records lack the necessary owner, cursor,
pre-effect publication and original-allocation evidence; they remain blocked rather than being
retroactively adopted. V5 must retain native-created temporary allocation provenance before rename,
and recovery cannot manufacture trust from matching source bytes or receipt-shaped JSON. Ordinary
bootstrap remains strict, and reserve recovery alone never authorizes publication.

Remaining native DB lifecycle evidence is being reconciled against actual public service/domain
APIs. Whole-47-table recorder coverage and payload-free dropped-table touches already exist; new
qualification must exercise genuinely missing native paths rather than duplicate those witnesses.
The generated credential/coordinator lane now exercises primary enrollment, scoped nonce claims,
active/pending proof and credential transitions, finalization/abort and held/stale coordinator CAS
through real public factories under the existing ledger. Its six dropped-table touch witnesses remain
payload-free. Parent focused verification passes 54 cases, including native-write rollback, independently
recomputed journal digests, nonce/challenge/secret exclusion and caller-owned secret preservation.
Independent review and integrated recovery/full-gate acceptance remain pending; this is not live
credential provisioning, complete native-writer coverage or a production schema qualification.
The focused independent lifecycle review subsequently approved these two files, and parent rerun
again passed all 54 cases. The proof is limited to the exercised success/rejection paths and generated
memory-store fixtures; it is not a claim that every credential/coordinator failure mode is qualified.
Integrated recovery and exact full candidate acceptance remain outstanding.
The first v5 recovery implementation passed 38 selected cases, but artifact reconciliation rejected
its trust claims pending correction: public capability issuers and caller-shaped tail/admission
inputs, insufficient mutation ownership and a duplicated recovery writer remain unresolved. Tests
that rewrite protected owner/fence or witness records cannot establish genuine process-death
recovery. The unchanged native engine tests remain v4 regression evidence only, not v5 acceptance.
Independent architecture/security review and separately owned genuine-process refusal tests are
underway. No recovery PR, full-gate qualification or production activation follows from this attempt.
Both independent gate-1 reviews rejected that implementation, including a parent-reproduced main
registry capability forgery. One integration specialist is replacing the recovery fork with the
reviewed private basis, shared native phase executor, exact pre-effect allocation witnesses and
apply/seal ownership scope. The independent test lane retains separate files and genuine process
death/no-write refusal criteria. Legacy v4 uncertainty remains blocked; no positive provenance may
be manufactured by changing trusted owner/fence or witness records.
The separately owned refusal suite now uses explicit v5/v4 policy, a child exiting at the exact
native fault while retaining its locks, and genuine C2 handoff. Parent reruns preserve the failing
criteria; these are not release evidence against a moving implementation. A prior apparent missing-
witness pass was rejected because it was only a lock-busy error and had removed no original witness.
The corrected case deletes the recorded original allocation and requires a specific integrity
refusal with unchanged residue. Recovery requalification remains dependent on the integration
rewrite, independent re-review and real process/native-engine acceptance.
The first remediation now passes 47 focused cases and a parent-declared three-case Restic/Borg
matrix (190.435 seconds), including the new real-process v5 worker path. It remains unaccepted:
current-source inspection still questions the recovery basis authentication, exact source floors,
shared executor and witness provenance. Independent architecture/security/general re-review and
broader regression verification are underway; no selected or happy-path pass substitutes for those
boundaries or the later exact full local gate.
Gate-2 reviews reject the first remediation despite those passes. Generated-source reproductions
showed altered witnessed events, unrelated reservations and unrecorded DB drift reaching protected
completion; replacement raw authority APIs, normal v5 publication failure and lock/source-guard
regressions also remain material. The path-sensitive fixture policy was removed and default-off
restored, with 46 genuine legacy regression cases passing separately. One integration correction
and separately owned adversarial invariant tests are active. Existing happy-path/native passes
remain limited evidence, not v5 recovery acceptance or permission to relax retained holds.
After repeated specialist under-delivery of the same recovery invariants, the integration owner
took over the private protocol boundaries directly. The revised basis authenticates the signed
enrollment/head/C1 closure, retains exact pre-effect plans and whole-table source-state commitments,
shares one publication executor, and verifies original temporary allocations and durable completion
before clearing uncertainty. Parent focused verification passes 70 cases, including real original-
owner and recoverer interruption, source-integrity refusal, retained legacy birth behavior and the
separately approved lifecycle evidence. Earlier direct native failures remain failed evidence; a
stable-source native rerun and independent nonempty-C1/optional-birth/fresh-C2 envelope tests are
underway. Final independent review and exact integrated local acceptance are still required.
The subsequent stable-source native rerun passed all three declared Restic/Borg cases in 190.895
seconds, including v5 original-process interruption, recovery/sealing and ordinary cold idle.
Current direct-source security and regression reviews are underway on frozen production, while a
separate test-only lane checks nonempty C1, optional-birth policy and fresh C2 cleanup. The final
architecture gate and exact full local candidate gate remain owed; these passes do not complete F.
The current direct-source security review approved the bounded one-operation/C1 envelope after
re-running all seven prior attacks and additional source/capability cases. Parent verified all
33 corresponding process/security/invariant cases. Independent envelope evidence then exposed an
optional-birth cadence omission; it was corrected without relaxing policy. All five envelope cases
now pass, including nonempty C1 original-anchor preservation, signed birth policy, fresh C2 cleanup
after a real recoverer exits post-seal, and refusal of a legitimate extra observation tail. General
review identified a public guard-removal API; its export was removed in favor of a one-shot owned
admission cleanup closure, with the handoff-race regression retained. Parent verified 45 cases after
these corrections. Final architecture/general correction reviews and a fresh declared native run
are underway on frozen production; full exact local candidate acceptance remains outstanding.
The final declared native rerun passed all three cases in 193.888 seconds after the optional-birth
and private guard-cleanup corrections. The source-guard correction is independently approved,
with a parent rerun of 26 handoff-race/bootstrap-security cases. Final architecture review and the
integrated focused corpus remain pending before exact full local candidate acceptance; no recovery
PR or complete Foundation claim has been made.
The final integrated focused corpus subsequently passed 404 cases, and test-helper dead-code
cleanup passed with zero findings and no baseline waiver. Final architecture review confirmed the
broader rewrite but rejected three narrower residue/ownership classifiers: matching sidecar bytes
without original native allocation proof, conflicting same-ID intent cleanup, and publisher-owner
reclamation lacking boot identity. Those were corrected directly, with 47 existing cases passing.
Independent classifier negatives, focused security re-review and a fresh declared native run are
underway on frozen production. The exhausted architecture review budget is not represented as an
approval; exact full local acceptance and PR publication remain outstanding.
Focused independent security review subsequently approved all three classifier corrections after
reproducing native-sidecar allocation refusal, conflicting same-ID intent preservation and strict
publisher boot/PID/start ownership checks. Parent rerun passed 30 security/process/envelope cases,
and the fresh declared native matrix passed all three cases in 193.97 seconds. Production remains
unchanged while the separately owned classifier regression suite finishes. The prior architecture
rejection is retained as history, not relabelled as an approval; exact full local acceptance and PR
publication remain owed.
The independent classifier suite's initial six cases pass in the parent rerun with zero dead-code
findings. Its boot-identity case targeted the installation lock, not the publisher owner named by
the final finding; exact missing/malformed publisher boot identity and cleared-sidecar clone cases
are being added without changing production. The independently reviewed production is frozen;
the exact full local gate will run only after this final evidence is reconciled.
The completed nine-case classifier suite was reconciled against its artifacts and rerun by the
parent: all nine pass, including the exact missing/malformed publisher boot identity cases and
cleared-sidecar allocation clone refusal. Dead-code findings remain zero. All writer lanes are
terminal, production is frozen, and the final declared native run passed three cases (193.97
seconds). The integrated candidate is ready for its exact full local gate; no full F/I or production
authorization is implied, and no recovery PR has been opened before that gate's acceptance.
Non-authority writer boundaries, auth-side outboxes, other uncertainty/recovery and workflow-based
engine/format comparison remain owed. Full F/I and every retained production gate remain unqualified.

### Restricted recovery delivery and native workflow continuation (2026-10-10)

PR #907 merged at `2a1d03cdb4a822a20f39c317fd5cbb02a0358b39`, exact head
`b46587144abc2ecd6a8aa72ed9cb3b621344134c`, both matching accepted tree
`c40ca9f3f2d841ff1d7ec96e699bcb39a01bf0d6`. The exact full local gate
`2af8670e-67c2-474c-b7e3-7c349ddea6b0` passed all 39 commands in 1,501.457 seconds,
including 713 Node suites / 12,460 passing tests, backend/expanded coverage and every browser and
blocking visual stage. Five conditional suites/twelve cases were skipped in that corpus; separately
declared native acceptance passed all three real Restic/Borg cases after final production corrections
(193.97 seconds). Parent merged-source verification passed 38 cases and confirmed the identical
accepted tree; no duplicate merged-SHA full run is claimed or required for unchanged tree evidence.

Independent security review approved the direct rewrite and the three final classifier corrections;
general review approved private source-guard cleanup. The final architecture rejection is retained:
its broader findings were closed, while three residue/ownership defects were subsequently corrected
directly, independently security-reviewed and covered by nine exact classifier regressions. It is not
relabelled as an architecture approval. Parent confirmed zero dead-code findings without baseline
waivers, genuine process-death/temporary-allocation provenance, nonempty C1, optional birth policy,
fresh owned C2 cleanup and refusal of extra legitimate source tails. Initial selected passes and
fabricated owner/witness evidence remain rejected, distinctly recorded in the delivery history.

The bounded delivery qualifies one v5 owned operation after a sealed predecessor, not genesis,
legacy v4 pending, general observation/profile/database/unreserved recovery or full Foundation.
The separate native credential/coordinator lane exercises real public factories under ledger
transactions with all six payload-free dropped-table touches; it is fixture evidence, not live
credential provisioning. Owned local/remote branches were deleted after ancestry proof; validation
master is current. Private evidence and the clean merged worktree await archiving/plain removal
after readers finish. The primary checkout, live records and protected logo were untouched.

The next unblocked native evidence lane exercises actual machine-receipt transport, logical
reassignment/move, block/unblock and companion metadata preview/apply. Existing direct domain
`acceptReceipt`/`commitAcceptedReceipt` calls are native evidence—not DML bypasses—but do not
establish the additional public machine transport boundary. Whole-47-table recorder coverage and
payload-free dropped-table witnesses already exist; no duplicate recorder or automatic migration
is introduced. Auth-side continuity outbox coupling is being planned separately against actual
native APIs. These complementary lanes remain in the existing third harness/20-workpackage
roadmap. No Actions was queried, triggered, awaited or required, and no production provisioning,
schema migration, archive activation, engine/format adoption or deployment is authorized here.

The [native auth-outbox contract](../features/blue-whale-bw-c20-auth-outbox.md) defines the next
tools-only v6 demotion/remove-access envelope. Read-only planning established sufficient injected
native seams, and parent baseline verification passed 90 retained auth tests. The first envelope
uses real Local Auth v3 repository writes, the Owner Authority coordinator and reauthentication
grants, with auth storage disjoint from portable roots. Promotion and unwitnessed native-write
recovery remain named limitations rather than implicit admissions. Auth and native assignment
implementation lanes have non-overlapping ownership; neither is accepted before artifact review.

The new worktree's first private toolset preparation failed while NumPy compilation exhausted
system temporary storage. Its incomplete installation was explicitly retired and retained. A
preparation-only wrapper now uses the existing programmatic seam to add private disk-backed
scratch to controlled subprocesses, without changing requirements or validation policy. Preparation
is not test acceptance; the final integrated candidate still needs its own exact local gate.

Parent reconciliation of the native assignment evidence passed 73 cases across six suites. The
new lane exercises machine receipt with authenticated nonce/credential transport, native logical
reassign/move and block/unblock, and rollback after a real transition. Independent review is pending.
Its companion metadata apply case reached the legacy V9 gate and refused without journal advance;
that is not positive current-import qualification. The current V10 companion-import path is being
investigated without changing production guards or narrowing existing import safety. Auth-outbox
implementation continues independently; these partial results do not complete the workflow slice or F.

Current import API inspection confirms that the V10 companion-v2 operator requires pristine V10
and rejects recorder-added research schemas. Parent baseline verification passed 22 native-apply
and assignment cases. No production validator or schema version is being relaxed. A separately
owned test lane now pairs an explicit pristine-V10 native rehearsal with exact current-API refusal
under the pilot recorder, preserving them as distinct claims rather than manufacturing a positive
witness-coupled import. Native assignment review and auth-outbox implementation continue on
non-overlapping scopes; all remaining Foundation and production holds remain explicit.
Independent assignment review rejected three overstated evidence claims despite passing selected
tests: calibration carry was not distinguished from default values, typed journal states were
checked only by table names, and nonce replay lacked unchanged-state assertions. A bounded
two-file correction now verifies exact ledger ranges and typed old/new generation states, replay
rollback, credential-bound fixture signing and owned secret cleanup. Calibration carry remains
unqualified until non-default native fixture evidence exists; current-import application under the
recorder remains a separate explicit boundary, not permission to relax production guards. Auth
outbox, current-import boundary and assignment correction lanes have non-overlapping ownership.

The paired current-import test lane is reconciled: the parent rerun passes the two new cases plus
13 retained V10 apply cases. Both evidence paths use the identical canonical companion document.
Pristine V10 performs native preview/application, canonical proof verification and idempotent
replay; the recorder schema rejects that same input through the current V10 API without advancing
rows, journal, cursor, touches or schema. No source/schema-version spoofing or production validator
change is involved. This is a pristine-native rehearsal plus a recorder refusal boundary, not a
positive witness-coupled import or completion of F. Auth-outbox and assignment corrections remain
active, with integrated candidate validation still owed.

Parent reconciliation of the assignment evidence correction passes 77 cases across six suites.
The exact machine-receipt ledger range verifies digests and typed old/new generation states;
nonce replay preserves cursor, journal and rows. Fixture signing is bound to the native active
credential identity, and owned-secret disposal preserves unrelated caller entries. Parent corrected
the reader's ownership filter and ensured fault-fixture cleanup runs in `finally`; focused tests
and scoped lint still pass. Bounded independent re-review is underway. Calibration carry remains
unqualified beyond the observed fresh-config path, and paired current-import evidence is still a
pristine native rehearsal plus recorder refusal. Auth-outbox implementation continues separately;
integrated validation, remaining Foundation obligations and production holds are unchanged.
The bounded assignment correction review subsequently approved both files. Parent rerun again
passed all 77 cases, confirming exact typed receipt witnesses, nonce replay rollback, credential-
bound fixture signing and owned-secret cleanup. Non-default calibration carry and positive
recorder-coupled current import remain unqualified, not silently completed by this approval.
Auth-outbox implementation is still active; its artifacts and the integrated release gate remain owed.

The initial auth-outbox delivery was reconciled against its actual artifacts and the parent reran
the planned seven suites: 125 tests pass. It remains unaccepted: signed auth source binding,
private authority composition, exact write/witness checks, native recovery acknowledgment and the
full genuine interruption envelope are not yet established. Architecture and security reviews are
underway before bounded correction; the declared native matrix is execution evidence, not a waiver
of these trust requirements. No workflow PR or full local candidate gate has begun.

The separate non-authority boundary test lane is verified by 51 passing cases. It exercises the
operative component inventory/native seed refusals for generated unsupported care/config/baseline,
upload/reference, safe-unclassified and raw-T files, preserving source bytes and cursors. Native care
functional execution is explicitly separated from blocked admission. These are refusal boundaries,
not positive writer admission or full Foundation acceptance. Non-default calibration carry evidence
continues independently, without modifying production calibration or installed source history.

The non-default calibration evidence lane is now reconciled: parent verification passes 45 cases
and scoped lint. Its generated calibration is seeded before native node-map derivation, followed by
the genuine migration chain and recorder installation. The public reassignment/receipt/move paths
carry two non-default offset sets into fresh revisions, checked against native operation sets,
physical rows and decoded typed ledger changes while preserving historical calibration and events.
This establishes fixture-native carry beyond the earlier default-only test; production calibration
adoption and full F remain unqualified. Independent review of this evidence and the refusal-only
non-authority boundaries is underway alongside the auth custody reviews.

Independent review approved the nondefault calibration and refusal-only non-authority evidence;
the parent integrated rerun passes 96 cases. Their bounded claims remain distinct from production
admission or complete Foundation. Initial auth security review rejected the delivery after real
child-process probes reproduced publication before role commitment, publication while auth stayed
pending, and manual completion with unacknowledged audit events. Writable private authority
exposure and missing signed source/write custody remain must-fix. Independent auth invariant tests
are being added before correction; selected passing auth/native paths cannot waive those findings.
The parent declared native matrix passed all four current Restic/Borg cases in 256.724 seconds.
That is limited execution evidence, not auth-custody acceptance: the independently reproduced
precommit/pending false-publication and manual-acknowledgment failures remain unresolved. The
architecture review and independent invariant test lane precede bounded remediation; no full
local candidate gate or workflow PR is justified by the native happy-path pass alone.

Initial architecture review also rejected the auth delivery, identifying private issuer exposure,
missing signed source custody, unsafe admission/fencing, premature write certification, non-native
recovery acknowledgment and incomplete shared-executor/fault evidence. These findings are retained
as acceptance blockers despite passing selected tests. A bounded correction now implements the
existing native coordinator and private main-registry composition; independently owned invariants
verify actual apply effects and unchanged refusal residue and cannot be weakened by that writer.

The [workflow comparison evidence path](../features/blue-whale-bw-c20-engine-comparison.md) reuses
the existing component/control/paired-cost harness. Parent comparison baseline verification passes
33 cases. A separate pure report lane projects existing measurements without ranking an engine or
promoting receipt-shaped input into trust. The new assignment/auth workflows and target-device CPU
are not measured by the existing cost grid; engine/cut metrics cannot be replicated as per-scale
measurements without actual execution. Native benchmarks wait for settled reviewed tools, and engine/
format adoption remains held. Auth correction, independent invariant tests and report construction
have disjoint ownership; no full candidate gate or workflow PR has started.

Expanded independent auth invariants now exercise actual apply effects and preserved semantic
residue, not preview alone. Parent reconciliation initially reproduced 15 failures among 16 cases;
test-only corrections removed a spurious private-capability error-code failure and fixed pending JSON
reading and opener capture. The corrected result is 14 failing cases and two passing baselines,
with lint passing. The failures still demonstrate early false publication, incomplete native audit
ACK, replay rewrites, weak source custody and privacy checks. They are mandatory correction evidence,
not accepted or weakened to match the delivery. Auth remediation and comparison report construction
continue on disjoint scopes; full local acceptance and PR publication remain pending.

The initial pure comparison report passed 49 focused cases but remains unaccepted after producer
inspection: mocked aggregate fields did not match actual cost output, negative signed differences
were lost, incomplete objects could imply full namespace coverage, unknown engine labels could leak
raw keys and a valid lower MTU was rejected. A bounded correction now grounds projection in actual
producer shapes with per-field completeness and strict privacy. These report changes remain
diagnostic, unranked and separate from auth remediation; no benchmark or full Foundation claim is
made from the initial unit passes.
The corrected report passes 45 focused cases and scoped lint in parent verification. It preserves
negative signed differences, uses actual producer-shaped diagnostic fixtures, accepts MTU values
at or below 1280 and keeps unknown labels/private fields out of the profile. Independent review
now checks metric fidelity and completeness against the retained producer. Engine/target/auth and
assignment cost gaps remain labelled unmeasured; actual comparative execution and the integrated
release gate remain pending alongside auth-custody remediation.
Independent report review found three remaining projection defects: idle duration was read from
the wrong field, rejected cells were still included in startup output and incomplete I/O was
labelled measured. The integration owner corrected those bounded requirements directly after
repeated under-delivery, adding producer-shaped regressions and explicit missing-memory/reported-
metadata labels. Parent verification passes 46 cases with lint; narrow independent re-review is
underway. No measured comparative benchmark, full Foundation acceptance or engine adoption is
inferred from this diagnostic projection work.
The narrow report re-review subsequently approved the corrections; parent verification again
passes all 46 cases. The report is accepted only as a pure diagnostic projection with honest
measurement granularity and missing fields. It is not engine-cost, target-device or full-Foundation
qualification. Auth-custody remediation remains active; real comparative execution and integrated
release validation await verified auth artifacts and required reviews.

The first auth correction is reconciled on the current worktree: the parent exact ten-suite
acceptance passes 168 cases, including all 16 independently owned invariants. The earlier failure
logs remain historical evidence, not a claim that current code was tested through stale resolution.
Further inspection still identifies unclosed acceptance boundaries, including public recovery-token
minting, optional signed source checks, unfenced recovery writes and incomplete ordinary/late-phase
custody validation. Architecture gate two and corrective security review are underway on frozen
code, alongside the declared native rerun and additional independent admission canaries. This is
not full auth-custody acceptance or permission to start the integrated release gate.
Corrective security review remains a rejection. It confirms improved official phase refusal and
native audit ACK, but reproduces public-token bypass with false publication and ordinary cold-open
acceptance of replaced same-revision auth state. Mandatory auth ownership and retained v6 late-phase
plans are still incomplete. Parent selected auth reruns pass 25 cases but do not cover those defects.
Architecture review and the separate admission canaries remain in progress before final correction;
no full local release gate or workflow PR is justified by these partial passes.

Gate-two architecture review also rejected the surviving auth boundaries. After two deliveries
missed the same required custody/ownership contracts, the integration owner took over the protocol
correction directly rather than issuing another overlapping writer. Registry-local authorization,
mandatory signed initial/current allocation custody, native coordinator ordering and scoped auth
ownership are now implemented; parent focused verification passes 43 cases with structural guards.
The original test fixtures, independent admission attacks and genuine late-fault/recoverer-death
matrix are being reconciled separately. This is not final auth acceptance. The un-injected native
Local Auth login write path is explicitly refused in this tools-only envelope; seeded-session use
does not qualify login/startup writing, and that remaining requirement stays visible.
The new independent admission canaries pass all six cases in parent verification, covering public
authorization bypass, foreign enrollment, cloned files/replaced directories, forged outboxes and
ordinary cold pending refusal. Combined admission/invariant verification passes 22 cases after
direct audit/current-custody checks. Unknown private auth entries, activation/recovery markers and
unowned audit changes are refused. This remains partial evidence: original fixture alignment and
genuine late-fault/recoverer-death checks are active, and final risk reviews, native comparison and
exact integrated release acceptance are still required.
The original auth test alignment is verified by 29 passing parent cases. Generated native auth
state precedes signed enrollment, all four role transitions execute through real password/session/
grant checks, and the save-before-witness negative uses an actual child fault rather than editing
protected records. Declared staged bytes are scanned for private canaries. Focused request-lifecycle
and genuine late-fault/recoverer-death test lanes remain active; the integration owner retains
production ownership and will not use partial passes as final auth acceptance.
Final security review approved the bounded late-auth coupling/refusal envelope after re-running the
previous public token, early false-publication, live-owner and cold-source attacks. Parent verification
passes 30 independent auth/request cases. Mechanical helper cleanup passes 43 cases with zero
dead-code findings and no baseline waiver. The fresh declared native Restic/Borg matrix passes all
four cases in 325.19 seconds on frozen direct production. Final architecture review still awaits
claimant-cleanup evidence; general integration review and the integrated focused corpus are underway.
Private historical auth custody is non-portable fixture evidence and needs retention/cleanup policy
before production use. No full F/I, production adoption, schema migration or archive activation follows.
General integration review approved the bounded runtime and baseline guard preservation. Its own
temporary-filesystem run failed with I/O errors, so parent verification reran the five relevant
guard suites on approved disk-backed scratch with headroom: 67 cases pass. Those infrastructure
failures are not relabelled as production failures or passes. Final architecture review still waits
on genuine claimant-cleanup evidence, and exact integrated release acceptance remains outstanding.
The parent integrated focused corpus passes 329 cases across 25 suites on frozen direct production,
covering the new workflow evidence and retained source/runtime guards. The active test-only
claimant-cleanup extension was intentionally excluded until terminal reconciliation. Final
architecture approval, comparative execution and the exact full local candidate gate remain owed;
this integrated pass is not complete Foundation or production qualification.
Final claimant-cleanup evidence passes 20 cases in the parent rerun, including genuine recoverer
death after native completion before sealing and after C2 commitment before cleanup. The exact
owned successor and semantic state remain unchanged; only owned stale claims are cleaned, and
ordinary cold idle succeeds. Original C1 allocation bytes and event serializations and strict
publication ancestry are checked. All writer lanes are terminal; final architecture review runs on
the frozen integrated candidate. The existing dual-engine comparison is declared with a 128/2048
paired-cost grid, while reconstruction uses its first source scale and auth/assignment/target-device
costs remain unmeasured. Release acceptance and PR publication remain pending final reconciliation.
The declared comparison retry completed and was reconciled: both native engines matched 41 typed
tables/class-A roots, repeated original C1 after C2 and denied isolated-child source access. Four
128/2048 fresh/reused paired-cost cells completed with classic-traced qualification. The routed
comparison contract records the numerical observations, stable dirty-candidate source digest and
private raw-report hash; no monotonic scaling, device-performance or engine ranking claim follows.
Auth/assignment and engine-specific cost gaps remain unmeasured. Final architecture approval and
the exact integrated full local gate are still required before publishing the workflow PR.

### Reviewed integrated workflow candidate (2026-10-10)

Final architecture, security and general integration reviews approve the bounded v6 late-auth
coupling/refusal envelope on the direct corrected source. Parent final architecture reconciliation
passes 26 admission/claimant cases; the 20-case phase matrix includes genuine original and recoverer
death through publication, audit/ACK, complete-but-unsealed and post-C2 cleanup. Earlier review
rejections, failed selected runs and the syntax-failed pre-execution comparison are retained, not
relabelled as approvals or passing evidence. The final 26-file architecture readback confirmed the
intended restored parser line without a reviewed protocol change.

The candidate also includes independently approved assignment/fixture-native nondefault calibration,
pristine-V10 import rehearsal plus exact recorder refusal, non-authority refusal boundaries and the
diagnostic comparative profile. Parent integrated focused verification passes 329 cases across
25 suites, supplemented by the final 20-case phase matrix, 67 baseline guards on disk-backed scratch
and the four-case declared native Restic/Borg proof (325.19 seconds). Knip has zero findings, all
changed JavaScript passes explicit lint, and structural/documentation gates pass without waivers.

The candidate is now frozen for its exact 39-command local gate. Neither reviewed source nor focused/
native tests substitute for that receipt; no workflow PR has been opened before full local acceptance.
This is not complete Foundation: direct login/startup writing, promotion's embedded outbox, early
auth recovery, other uncertainty/native-writer boundaries and production topology remain explicit
limits or remaining obligations. No C03/I prerequisite, full-point admission, production provisioning,
schema migration, archive activation, engine/format adoption or deployment is implied.

### Workflow delivery and care-foundation continuation (2026-10-10)

PR #910 merged at `20749d55376025b265ebe1fe4886bb4b9b0a6b55`, from exact head
`6fa215d11b4c083c02d4c1062ddac82da12d9f1c`; both match accepted tree
`de085232855bc0cba6f3ca83caa1097f095dc28c`. Exact local run
`2893de1d-ce5d-4203-81fb-60e910a76bdd` passed all 39 commands in 2,114.520 seconds:
724 Node suites / 12,569 tests, strict backend/expanded coverage, browser journeys and every
blocking visual stage. Five conditional suites/thirteen cases were skipped; the separately
declared four-case native Restic/Borg proof passed in 325.19 seconds. The first full-gate attempt
failed on six deadlines in five unchanged suites. Focused reproduction passed all 73 cases, then
the unchanged exact candidate passed the canonical retry without modified deadlines, concurrency,
baselines or quality criteria. Failed logs remain failed evidence.

Parent merged-source verification passes 96 cases: 46 assignment/calibration/import/refusal/report
cases and 50 auth-admission/invariant/phase/request cases. An earlier combined command exceeded its
execution limit and produced no result; it was confirmed stopped and the bounded reruns are the
verified evidence. The merged tree is identical to the accepted tree, not a claim of another full
merged-SHA run. Local/remote branches were deleted after ancestry proof and validation master is
current. Fifty-one delivery evidence files and the private comparison raw report were archived and
byte-verified; the clean prior worktree remains only until reader/toolset handoff finishes. The
primary checkout, live data and protected logo remain untouched.

The standing 47-table responsibility is change detection with explicit included/dropped/retired
behavior, not reintroduction of seven retired writers or export of six secret tables. Complete
pristine-native point admission and integrated I stay held. Raw T is not assumed empty: its positive
tooling remains on C12/C13/C14's authorized path, and unqualified media is refused by Foundation.
The documented hardware constraints and existing unranked comparative measurements are retained;
unmeasured target CPU is not relabelled as device performance. Native login/promotion lack a top-level
witnessed repository seam; library changes are not authorized implicitly, and that blocked lane
does not halt unblocked tools-only Foundation work.

The next [care adapter](../features/blue-whale-bw-c20-care-adapter.md) is explicit weight-append-first:
real native records/corrections, exact byte/EOF projection, private original-allocation and immutable
history custody, shared baseline-lock capture and cold C1/C2/idle evidence. Architecture/native API
planning is reconciled against the original Foundation contract and 80 passing parent baseline
cases. The implementation owns only tools, required third-harness composition and generated tests;
parent documentation/integration/acceptance ownership is separate. Native lengths/preferences,
remaining N/R witness coordination and uncertainty follow-ons remain owed. This increment alone
does not complete F, unblock C03 or authorize production libraries, schema migration, archive
activation, engine/format adoption or deployment. No fourth harness or additional workpackage exists.

The first broad care dispatch returned reconnaissance without implementation; that was a scope-
routing failure, not a technical or external blocker. The same care slice is now dependency-split
into pure raw-byte projection, a per-instance native anchored-I/O adapter and subsequent single-owner
authority/cold-cut integration. Parent verification passes 40 independent projection cases on the
care worktree's own prepared Node 22.22.1 toolset, with explicit lint clean. The unit preserves exact
raw bytes, completed LF boundaries and superseded EOF once; it creates no source authority and does
not qualify native custody or engine reconstruction by itself. The native-I/O adapter and stable
integration mapping remain active, followed by the original focused/native/review acceptance path.
Independent unit review approved the byte projection but rejected the filesystem adapter after
reproducing destructive-open, retained-alias write, failed-prepare retry and incomplete-suffix
certification bypasses with real files. Parent verification still passes 119 existing unit/native
anchor cases, demonstrating why selected green tests do not close these missing safeguards. A
bounded adapter-only correction is underway alongside disjoint v7 policy/wire support. Authority,
shared care cadence, cold-cut integration and release acceptance remain pending; no positive care
admission or production writer change is claimed.

Recovery-delivery cleanup is complete: 43 log/deepwork evidence files were copied and byte-verified
with the exact acceptance receipt, and the historical toolset was retained as archival evidence,
not asserted as a relocated valid runtime. After checking merged ancestry and clean status, the
merged recovery worktree was removed without force. Its local and remote branches were already
deleted. The workflow lane retains its own verified toolset; validation master remains current and
the primary checkout and live records are untouched.

### Care unit reconciliation and current-base integration (2026-10-11)

The weight-append increment remains tools-only and incomplete. Independent adapter review
reproduced destructive sibling-file deletion, prepared/written-byte divergence, incomplete poisoning,
duplicate certification and insufficient allocation normalization despite the earlier passing tests.
The integration owner added 18 real-filesystem regressions: 17 failed before remediation. The
corrected adapter then passed 151 cases across five focused projection/native-anchor suites, with
explicit lint clean, and independent re-review approved the compatibility unit only. Native writes
use the privately copied planned buffer; all unlink operations are refused; append/sync failures
poison the operation; parent certification is delivered once. Immutable history and main-registry
authority are not established by these callbacks.

The strict default-off v7 policy/wire unit has 55 cases and passed the integration owner's exact
132-case, four-suite focused command with explicit lint. It names only native weight recording,
refuses unsupported optional-feature combinations, preserves legacy v1–v6 contracts, and exercises
raw-byte seed/append folding and EOF supersession without changing observation filtering. Legacy
length-ledger reconstruction remains compatibility behavior, not admitted v7 length recording.
Independent Gate 1 rejected four additional wire-validation gaps despite those passing tests:
completed predecessor bytes were not compared with their raw prefix; supplied seed size/hash/offset
metadata could produce inconsistent output; alternate base64 encodings passed as canonical; and
native care append could carry contradictory seed metadata. Bounded remediation must demonstrate
unchanged state on refusal and preserve legacy observation/length readability before Gate 1
re-review. The earlier 132-case result remains unit evidence for that rejected candidate, not approval.

Integration is based on current master `f5883741768518029bed4005ae6d83459a59a83d`. Explicitly owned
care artifacts were copied and byte-verified into a fresh validation worktree; the stale generated
index was not copied. The shared documentation owner agreed to care-first tracker/index publication
on the current base, preserving its separately held execution-brief insertion. A five-minute read-only
watchdog reports authoritative session status and pending-input checks; a server restart reactivated
obsolete writer sessions, which were interrupted without discarding partial files.

Private custody, actual baseline-lock cadence, immutable prefix/suffix history, cold C1/C2/idle,
both pinned engines, original-C1 reconstruction after C2, independent integration reviews and the
exact integrated 39-command gate remain owed. No care PR, merge, full Foundation completion,
production-library change, deployment or adoption is claimed by this checkpoint.

The current-base worktree's own private Node 22.22.1 toolset completed ordinary preparation and
independent runtime/dependency resolution. Its initial four-unit command passed 147 cases; this
does not supersede Gate 1's adversarial findings or establish exact integrated release acceptance.
No previously prepared or relocated toolset receipt was reused as current-base full-gate evidence.

Gate 1 remediation added 16 wire-regression cases; 14 failed against the pristine rejected source
while two existing compatibility guards already passed. Parent acceptance of the corrected
current-base files passed 205 cases in eight focused suites in 142.625 seconds, with explicit lint
and whitespace checks clean. The first 120-second command was interrupted without a result and
was confirmed stopped; the unchanged background command provided the verified result. Independent
Gate 1 re-review remains pending. This focused evidence does not establish care custody or cold
continuation, and no release/merge/deployment acceptance is claimed.

The second Gate 1 review closed three finding groups but reproduced an explicit-null EOF hash
being silently replaced for a nonempty tail. Three additional projection/state/seed-hash regressions
failed before the integration owner's one-line correction; 74 wire cases then passed in two suites
with scope lint clean. The final bounded Gate 1 re-review is pending. This preserves omitted legacy
hashes and genuine empty-tail null hashes without accepting contradictory declared boundaries.

Final Gate 1 re-review approved the bounded byte/policy/wire units, with 74 independent review
cases and explicit-null/legacy compatibility probes passing on matching artifacts. No unresolved
material unit finding remains. One implementation owner now begins the real native weight
record/correction/replay custody path, immutable-history retention and baseline-lock admission.
Cold C1/C2/idle, dual-engine reconstruction, integrated independent review and release acceptance
remain later obligations; Gate 1 approval is not a Foundation or native-care qualification.

The first live-care implementation passes the parent's 320-case, 11-suite focused command
(27.226 seconds), scope lint and architecture/complexity/size checks. It drives native weight
record/correction/replay and retains initial/suffix bytes outside the mutable source. Inspection
nevertheless found unclosed private-authority boundaries: public protocol/registry access, lock
cadence authenticated by a path rather than pinned real ownership, missing current/history/fence
admission checks, and completion not yet tied to the cohort publication cursor. Independent
security review precedes corrective work and cold integration; passing tests do not qualify those
missing safeguards. Full care custody, C1/C2/idle, both engines and integrated release acceptance
remain pending, with no care PR opened.

Independent security review rejected that first live-care implementation and reproduced each bypass
with generated fixtures: the public module surface exposed the authority signing key, database and
custody issuers; a caller could forge a COMPLETE custody record and protected-history suffix while
the source never changed; protected history was not chained to the source or current custody
(source-ahead, deleted-suffix and orphan-suffix states were accepted); initial history was captured
from the live source rather than the signed seed; and completion was a metadata digest, not a
durable cohort publication. The 320-case focused evidence is retained as a valid baseline but does
not qualify those safeguards. A bounded correction keeps the authority protocol and operation
issuer private, binds custody to the real lock and chained history, and withholds completion until a
durable publication exists; cold C1/C2/idle, both engines and integrated release acceptance remain
later obligations.

The corrected Phase 2A authority now passes the integration owner's exact 12-suite focused command
(328 cases, 30.257 seconds) with scope lint and architecture/complexity/size checks clean. The live
protocol and operation registry are closure-held behind three narrow entry points; immutable history
is a cumulative chain tied to current custody and the live source; initial history comes from the
signed seed under the real baseline lock; the final private phase is honestly `NATIVE_COMMITTED`
with no durable-publication claim. Independent security re-review of the corrected artifacts is
pending. Cohort publication/cursor consumption, cold C1/C2/idle, real process/PID fault evidence,
metering, both pinned engines and live-source denial remain 2B obligations; no production
qualification, PR or deployment is claimed.

Independent security re-review approved the bounded Phase 2A corrections: every reproduced bypass
now refuses with unchanged source and protected history, the approved unit hashes are unchanged,
and the final private state is honestly `NATIVE_COMMITTED`. One must-fix remains for the cold
phase — the handoff check and rebind must not skip care custody — alongside disclosed follow-ups
(pre-write lock-pin check, custody-view label, reverse operation-id direction, real lifecycle
repair fence). The single integration owner now runs Phase 2B: care cohort publication, cursor and
checkpoint consumption in capture/stage/handoff/bootstrap, cold C1/C2/idle worker runs, real
process/PID fault evidence, metering, and both pinned engines with original-C1 readback and denied
live sources. Independent security review of the cold vertical and the exact integrated local gate
remain owed; no PR or production qualification is claimed.

Phase 2B then closed the fails-open handoff/rebind gap, wired the real cohort `care_append`
publication, cursor and checkpoint through the approved care projection and wire, threaded care
custody through cold reopen/bootstrap/verify/fold/handoff, added care and process-fault modes to the
existing worker, and extended the existing dual-engine test with a care case. The integration
owner's exact 14-suite focused command passed 338 cases in 356 seconds with the declared engine
directory, plus scope lint and architecture/complexity/size checks. Real process faults exit 42 with
the child PID dead, preserve the exact byte prefix, and leave a pending intent that blocks cold
bootstrap; both pinned engines reconstruct C1/C2 and the original C1 after C2 with live source and
cache denied. Disclosed gaps remain: only three of the process-fault boundaries are separately
injectable without touching the approved adapter; care metering is per-operation rather than a
standalone cost report; the pilot lifecycle/repair/restore fence and actor identity stay
unqualified; and stage/capture rely on the fold, handoff and cold gates rather than a dedicated
consumer refusal. Independent cold-vertical security review is pending, and the exact integrated
local release gate, PR, merge and cleanup remain owed. No production qualification, migration,
engine adoption or deployment is claimed.

### Integrated care qualification candidate (2026-10-11)

Independent review rejected the initial cold-publication path because a caller could supply a
journal response that was not a durable publication. The corrected path uses a one-shot cohort
channel, re-reads the publication/checkpoint before updating protected custody, and derives rebind
scope from signed state. Parent acceptance passes 345 cases across 14 suites (365.533 seconds),
including the declared engine case; bounded independent review approves those corrections.

Native scope now uses the genuine resident-lifecycle loader and checks real repair journals,
regeneration markers and the durable restore lock before invoking repair-clear logic. Generated
records identify a local generated-pilot actor, not an authenticated keeper. Operation-local host
IO measures actual full-ledger reads/hashes separately from append, journal and post-native work;
real process tests cover short writes, file/parent sync boundaries and pre-seal failure. Parent
acceptance passes 252 cases in ten suites (360.252 seconds), with scope/static checks clean.

The coherent consumer candidate adds FIFO read reservations before awaiting locks, named care
wrappers, baseline/observation cadence and guarded synchronous cores, plus materialized C1 source
expectations. Parent focused evidence passes 81 cases across seven suites (34.628 seconds) and
17 process/declared-engine cases across two suites (350.074 seconds). Independent tools-only
data-integrity review finds no reproduced authority/history/publication bypass, but identifies
four corrections before release validation: await lifecycle checks in read consumers; remove
caller-controlled cold-core inputs; meter/disclose repeated custody/history verification; and
use the real baseline lock for the pre-enrollment generator. Architecture and general reviews
remain active. This is an implemented qualification candidate, not merged or release-accepted.

The integration owner missed an earlier terminal-result reconciliation and allowed the scheduled
watchdog to create excessive monitoring sessions. The recovered result was independently checked;
monitoring now reuses one session and reports only new material events. No session count or
passing unit count is substituted for delivery evidence. Exact integrated local validation,
linked PR/merge, merged-source verification and safe cleanup remain owed. Production process-local
restore ownership, LocalAuth/signer adoption, native-point admission and deployment stay held;
length/preferences and other unblocked Foundation follow-ons remain explicit.

The independent process/declared-engine cadence rerun passes 17 cases across two suites
(350.074 seconds), preserving the unchanged candidate hashes. General review subsequently
reproduced two release-blocking consumer failures: an async lifecycle assertion was not awaited,
allowing staging before its rejection; and failed cold bootstrap transferred resource ownership
too early, leaving the reopened publisher lock held. The candidate remains unmerged. These
findings join the pending lifecycle-await, private cold-core, custody-cost and genesis-lock
corrections in one integration-owned corrective pass after architecture review completes.
Existing passing checks are retained as evidence for the reviewed candidate, not a substitute
for the failed boundaries. No release gate or care PR is claimed.

Gate 2 architecture review also rejected the integrated candidate: lower-level care inventory
and public rebind needed mandatory read admission; actual care enablement needed comparison with
signed enrollment; stage/enrollment lacked the required synchronous source SQL snapshot and
pre-wait active-transaction checks; and the original genesis owner was not invalidated after C1
sealed. It confirmed that pre-enrollment native generation already holds the actual baseline
lock, so that earlier proposed correction is unnecessary. One integration-owned corrective pass
addresses all material architecture/general findings and custody cost accounting, followed by
independent focused/native acceptance and re-review. The original passing candidate remains
unapproved at those failed boundaries; no production operation or scope waiver is implied.

The corrective candidate passes the integration owner's seven-suite focused command: 88 cases
in 43.338 seconds, with scope lint and architecture/complexity/size checks clean. General re-review
approves the awaited lifecycle checks and post-ticket cold-resource cleanup, including a successful
same-process retry after refusal. Data-integrity re-review approves the corrected admission/source
pairing, transaction prechecks, publication checks and actual additive custody cost accounting.
Both approvals match the tested candidate hashes. Gate 2 architecture re-review and the final
process/declared-engine rerun remain pending; no full release gate, care PR or merge is claimed.

The same corrected candidate also passes the integration owner's final process/declared-engine
command: 17 cases across two suites in 352.308 seconds, including existing legacy modes. Source
hashes remain identical to the general and data-integrity review artifacts. Gate 2 architecture
re-review is the only outstanding review; the exact 39-command local gate has not run for this
candidate. No care commit, PR, merge or production outcome is claimed by these focused checks.

Gate 2's second review closed the asynchronous lifecycle, cold cleanup, admission/source-pair and
stale-genesis findings, but reproduced a transaction opening after reservation and before the next
filesystem acquisition. It also found missing-checkpoint metering masking the care-specific refusal,
and an enablement test reaching the wrong guard through an undefined payload. The integration owner
completed these narrow corrections directly: transaction assertions precede each baseline and
observation acquisition attempt; absent checkpoints are classified before accounting; and the test
uses a genuine signed enrollment with matching reopened scope. Four new acquisition-boundary
regressions plus the coherence suite pass 14 cases with scope lint clean. Final Gate 2 review and
broader focused/native acceptance are pending. No acceptance criterion or production hold changed.

The final ordinary Gate 2 review found a local wrapper dropping the private retry assertion on
fresh/cold paths. Its two-line forwarding correction and new fresh seed/enrollment and cold-path
regressions pass the integration owner's 95 cases across eight suites (57.289 seconds). After the
Owner authorized one exceptional confirmation limited to that correction, the same architecture
reviewer independently reproduced zero acquisition attempts during genuine fresh-source SQL
transactions and verified cold forwarding/owner cleanup. Gate 2 approves the bounded tools-only
architecture; general and data-integrity approvals remain valid for their unchanged scopes. Final
candidate process/declared-engine acceptance and the exact 39-command local release gate remain
pending. No care commit, PR, merge, production participation or whole-Foundation completion is
claimed; the existing roadmap and all production authorization holds are unchanged.

The integration owner's final reviewed candidate passes 17 process/declared-engine cases across
two suites in 356.503 seconds, including the legacy modes and weight-care cold continuation and
reconstruction. Consumer and acquisition-regression hashes match the final architecture approval;
the eight-suite 95-case focused receipt remains valid. All required bounded reviews are reconciled.
The exact isolated 39-command local release gate is now the next acceptance boundary; its success
is not inferred from these focused checks. Normal linked-PR delivery, merged-source verification,
evidence retention and safe cleanup remain owed, followed by lengths/preferences and N/R work.

The first exact local release attempt failed the dead-code gate on an unused test-helper export;
it is retained as failed evidence, not partial release acceptance. All 13,101 executed Node tests
passed with both coverage policies, as did frontend and sensor coverage, but 16 later commands
were not executed after structural failure. Removing the unused helper import/re-export changes
no native implementation or approval artifact and does not waive the zero-finding dead-code
criterion. Focused verification and the exact integrated release command are rerun before delivery;
the final release receipt and PR record carry the terminal result for this candidate.

### BW-C20:F weight-care delivery and length continuation (2026-10-11)

The bounded weight-care milestone landed in [PR #918](https://github.com/mv2sa/terrarium-tracker/pull/918),
source `683b6fadc61064105651a1b4f37e50fdbec26ea1`, merge
`b5d51a39e09b6b3a0c2984dc63c1894526497714`. Exact local receipt
`6e3d1674-e1a7-4578-8bae-9dd7e78323e0` passes all 39 commands, including the three blocking
visual commands. Accepted and merged trees both equal `4605ef51632ded2de6a6efcce56625f0255ec98d`;
the integration owner separately verified 33 acquisition/coherence/integrity cases on the merged
SHA. The first failed dead-code attempt remains failed evidence. Evidence was copied and verified
outside source worktrees; local and remote merged branches were deleted after ancestry proof.
The dirty original care handoff remains preserved. The Owner authorized reusing the clean merged
validation checkout and its prepared tools for the next length branch rather than removing resources
still used by attached tooling. Care tracker/index publication landed before the separate repository
context collaborator's publication, and that collaborator's checkout and staging were untouched.

The next observable milestone is explicit default-off tools v8: base observation/profile plus
weight and length append. It calls the existing native length `record()` for creation, correction,
replay and conflict; it does not change native event schemas or silently extend v7. Distinct signed
ledger identities require per-ledger current/history/allocation, one shared blocking pending record
and one cohort publication sequence. The same actual baseline/lifecycle/cadence, source cut and cold
ownership rules apply. Pre-enrollment length history is generated natively; post-enrollment absence,
replacement and unsupported feature combinations refuse rather than creating or adopting a ledger.
Parent native length service/ledger/value baseline passes 100 cases across three suites.

Length policy/wire is an independently owned pure unit; shared authority/native/cold integration
waits verified unit handoff. Both ledgers must survive C1, cold C2, ordinary cold idle and repeated
original-C1 reconstruction in the existing worker/dual-engine harness. Atomic length preferences
follow as a separate explicitly signed milestone because native replacement has different temporary,
rename, allocation, version-history and uncertainty semantics from append. No native length target
API exists, so targets are excluded rather than invented. Remaining N/R witness/coordination and
uncertainty work is still owed. These milestones remain within Option B and the existing twenty
workpackages; no fourth harness, production auth/restore participation, provisioning, schema/engine
adoption, archive activation, deployment, media or Slice I permission is implied. Foundation remains
incomplete.

The [native length adapter](../features/blue-whale-bw-c20-length-adapter.md) pure policy/wire unit
implements a separately typed length publication and shared raw-byte predecessor conversion while
retaining the strict weight facade. Parent acceptance passes 157 cases across four length/care
wire/projection suites, with scoped lint, architecture and complexity checks clean. Independent
Gate 1 review is in progress. No native length, signed v8 enrollment, mixed-ledger custody, cold
reconstruction or release acceptance is inferred from this pure-unit result; shared integration
waits the verified review handoff.

Gate 1's first length-wire review rejected three pure-unit gaps: independent converter identity
could relabel a valid publication, common digest fields accepted coerced arrays, and the proposed
portable category did not match the existing raw-care fold. The existing weight extraction showed
no material regression in independent base-versus-extracted probes. Corrections are confined to
the new length policy/facade/test: exact path/key/predecessor identity, primitive hash-field types
and actual existing-fold byte reconstruction. Native integration remains gated on parent focused
acceptance and independent re-review; passing tests alone do not qualify this unit.

The bounded length-wire corrections pass the integration owner's 164 cases across four suites.
Conversion now binds the publication, normalized path, file key and predecessor to one exact ledger;
hash fields require primitive strings; and the separately typed length publication converts into
the existing raw-care category. Regression evidence includes unchanged state on relabelling/coercion
refusal and actual seed-plus-append consumption by the established raw-care fold. Independent Gate 1
re-review is underway; native length integration remains pending rather than inferred.

Gate 1 approves the corrected length-wire unit and neutral weight extraction on matching artifacts;
the 164-case parent acceptance remains valid. A single integration writer now owns explicit v8
mixed-ledger source binding, private custody/history and native length execution, with parent
documentation and acceptance ownership separate. Native stage/cold evidence precedes the existing
worker/process/dual-engine extension; neither unit approval nor implementation dispatch establishes
those outcomes. Preferences stay outside this append milestone.

The first shared-integration dispatch returned the earlier pure-wire summary without native
integration artifacts. Parent checks confirmed the required new suites were absent; that dispatch
does not count as delivery. The same implementation lane is narrowed to genuine native length
service composition and pre-enrollment history generation under the real baseline/lifecycle scope.
Mixed-ledger protected custody and signed v8 cold integration remain owed after that bounded native
fixture's verified handoff. The earlier pure-unit approval remains valid but does not cover this work.

The bounded native length fixture now uses the genuine resident-length service, existing lifecycle
scope and actual baseline mutation lock to generate pre-enrollment history. Parent acceptance
passes 106 cases across the new six-case fixture suite and three native service/ledger/value suites.
The fixture establishes native behavior only, not protected custody or v8 admission. Its independent
review runs read-only while the single integration writer implements signed mixed-ledger authority
in separate files; the native helper and its tests remain frozen during that review.

Independent review approves the native fixture scope. Generated pending-lifecycle and unknown-
terrarium probes preserve raw bytes and refuse without auto-repair or fallback. A domain-label
follow-up remains for integration: the reused care scope emits weight-prefixed repair reasons, so
length admission must use domain-correct reasons without altering existing v7 weight behavior.
Focused negative coverage for pending repair, regeneration and unknown terrariums belongs in the
new integration suite. This fixture approval is not source admission, custody or v8 qualification.

The mixed-ledger integration candidate now implements explicit signed v8 enablement and genuine
native length execution using the existing append adapter. Shared authority composition separates
weight/length current records and immutable history scopes while retaining one pending blocker and
publication cursor. Generated integration tests exercise mixed native appends, corrections/replay,
cross-family UUID conflicts, shared pending refusal, source/checkpoint integrity and genuine pinned
C1-to-cold-C2/idle continuation. Length repair/regeneration refusals are domain-correct while v7
weight codes remain unchanged. Parent architecture, complexity and size checks pass; the exact
focused integration rerun is underway. Same-process fixture continuation is not process-death,
dual-engine or release proof. Those outcomes and independent final reviews remain owed before
delivery; no production participation or complete Foundation claim follows.

Parent mixed-ledger focused acceptance passes 256 cases across 13 suites in 77.15 seconds, with
scope lint, architecture, complexity and size checks clean. The next implementation lane extends
only the existing three-phase worker and declared dual-engine case, plus generated length process
fault tests; shared authority source is frozen. Real child death, uncertainty residue, isolated
original-C1 reconstruction after C2 and ordinary cold idle must pass before independent final
reviews and the exact release gate. No process or engine result is claimed by this dispatch.

The worker extension now implements explicit mixed-length mode inside the existing three phases,
with independently materialized C1 ledger bytes before C2 and actual native length process-fault
tests. Existing weight mode remains v7. Parent acceptance runs the new length and existing weight
process suites together with the full declared-engine suite, including legacy cases. Architecture,
general and data-integrity reviewers independently inspect the frozen integrated candidate; no
source writer is active. The implementation lane's process/engine pass reports are not release
acceptance until parent artifacts and results are reconciled. Exact local release validation and
normal linked-PR delivery remain downstream obligations.

General integrated review rejected a seeded operation-ID gap: journal collision tracking excludes
IDs already present in pre-enrollment native history, so each family could reuse the other's
initial ID. The parent reproduced both unintended committed writes in generated scratch. The
required correction checks verified other-family history under baseline cadence before operation
admission, refuses duplicate IDs at initial enrollment, meters the additional work and tests cold
rebind behavior. A separate test-only regression lane runs while the remaining reviews finish;
source remains frozen. This finding is not waived by the 256-case focused result or process reports.

Data-integrity review independently confirms the seeded-ID gap, including reassignment of an
initial weight ID to length causing a later genuine weight replay to conflict. Parent probes
confirmed both the initial successful native replay and its rejection after unintended cross-family
reuse. The corrective scope also protects observation/profile transaction IDs against initial care
IDs and preserves same-ledger replay after cold rebind. These are one consolidated admission fix,
not separate protocol copies. Source remains frozen for the outstanding architecture/process
evidence; test-only regression work does not constitute that correction or qualification.

Architecture Gate 2's first integrated review rejected four boundaries. Alongside seeded UUID
ownership, native append lacked the transaction-idle checks already enforced by read consumers;
the extracted raw append-wire core was absent from signed code inventory; and non-selected ledger
checks authenticated source link count without its exact original retained anchor. Parent probes
confirmed committed native writes during an active source transaction, unchanged contract digest
when only unbound core bytes changed, and a weight write after length's retained anchor was replaced
by an untrusted alias at the same source link count. A single corrective pass must close all four
with precise unchanged-residue regressions, followed by parent acceptance and same-reviewer rechecks.
No production authority or release qualification follows from the earlier passing subsets.

The parent independently verified 31 process/declared-engine cases across three suites in 615.313
seconds on the same reviewed source hashes, including legacy modes and the new mixed-length
vertical. This establishes that candidate's bounded process and engine evidence, not approval of
the four rejected admission/inventory/allocation boundaries. Regression baseline and one source
correction precede same-reviewer rechecks, final changed-candidate native acceptance and the exact
local release gate. Failed or rejected evidence is retained with its original disposition.

The parent regression baseline now independently reproduces eleven seeded-ID collisions across
care and N/R writers or enrollment, while genuine same-ledger initial replay passes for both
families before and after cold rebind. Those failures reach unintended committed writes rather
than invalid-input setup guards. One implementation owner is closing all four review findings
with a new acquisition/inventory/allocation boundary suite; approved raw projection, append adapter,
typed wire and native fixture files stay unchanged. Parent corrected-candidate acceptance and
same-reviewer rechecks precede final native/process and exact release validation.

The corrective source candidate now checks native source/authority transaction idleness at queue,
lock retry and native effect boundaries; derives uncached operation ownership through native
readers of verified histories; rejects conflicting seed IDs before enrollment effects; and protects
N/R writers while retaining genuine same-family replay. Signed inventory now includes the actual
shared wire core and operation-ownership helper. All-ledger admission validates both canonical
source/retained allocation names rather than accepting any second link. Parent scope lint,
architecture, complexity and explicit changed/new-file line counts pass (no file exceeds 800
lines). The exact corrected-candidate focused rerun is underway; independent approvals, final
changed-candidate process/engine proof and release acceptance remain pending.

The corrected candidate passes the integration owner's exact 279 cases across 15 suites in 95.19
seconds, including seeded UUID/N-R collision and acquisition/inventory/allocation regressions.
Artifact hashes remain stable and no production-library, schema, configuration or package change
was introduced. The same architecture, general and data-integrity reviewers recheck the corrected
boundaries while parent final process/declared-engine acceptance runs on frozen source. Earlier
31-case process evidence belongs to the pre-correction candidate and is not relabelled as final
acceptance. The exact integrated release gate still waits those actual terminal results.

The general corrective review approves on matching artifacts. Independent generated probes close
seed-ID ownership across care/N-R, preserve genuine native replay, and reject duplicate initial
ownership without allocations, history or enrollment rows. The parent 279-case receipt remains
valid on unchanged source. Full history verification and native ID parsing on N/R admission grow
with retained history and are metered explicitly; this is accepted tools-only behavior, not an
indexed production or constant-time claim. Architecture/data-integrity rechecks and final corrected
native acceptance remain pending before the exact release gate.

The data-integrity corrective review also approves the bounded tools-only candidate on matching
hashes. Independent probes confirm fresh v8 and v7 N/R seeded-ID protection, genuine native
same-family replay, zero-effect duplicate enrollment and non-selected retained-anchor refusal
despite a forged alias preserving source link count. Adding actual dependencies intentionally
changes the code-pinned v7 digest without widening its writer policy or affecting live enrollment.
General and integrity approvals do not replace the outstanding architecture recheck, corrected
native acceptance or exact local release gate, and do not complete Foundation.

Architecture Gate 2 now approves the corrected bounded v8 tools architecture on matching artifacts.
Independent reruns close native transaction admission, seeded UUID ownership, signed core/helper
coverage and exact all-ledger retained allocation proofs. All three required review scopes approve;
the corrected 279-case parent acceptance remains valid. Final corrected process/declared-engine
acceptance is still awaited. Subsequent local release validation will integrate the latest merged
repository-context/licensing work, preserving its current brief, trackers and generated index;
the licensed package metadata change requires honest validation-toolset re-preparation rather than
rewriting fingerprints or reverting upstream metadata. No production adoption or whole-F completion
is implied by review approval.

Final corrected-source parent acceptance passes 31 process/declared-engine cases across three
suites in 482.599 seconds, including legacy modes and the mixed-weight/length vertical. Source
hashes match all three independent approvals; the 279-case focused receipt and isolated zero-
finding dead-code precheck remain valid for that candidate. The exact integrated release gate
has not yet run. Delivery will preserve the latest merged documentation/licensing changes and
refresh the controlled toolset for the changed package metadata before release validation; no
runtime deployment, archive activation or adoption is authorized.

After integrating the latest merged licensing/documentation base, stock toolset preparation hit
the host user's `/tmp` quota; the namespace alternative failed closed because root-owned system
tools became unmapped UID 65534. Neither failure weakened ownership checks or prompted unrelated
cleanup. The Owner explicitly authorized one reviewed, nonprivileged provisioning-only disk-temp
adaptation. It delegates every installation command to the real stock provisioner and changes only
child temporary-file location; default archive verification, native capture, source-stability and
readiness publication remain intact. That single attempt completed successfully with no tracked
source or gate-policy change. Default outside-toolset verification and exact release acceptance
remain distinct pending evidence, not inferred from successful installation.

Default toolset verification outside the preparation adaptation passes with stock capture and no
runtime `TMPDIR` addition. The Node executable is byte-identical to the previously qualified one,
and the dependency digest remains unchanged. The refreshed toolchain accounts for the actual
compiled/runtime inputs rather than adopting old installation artifacts. Parent latest-base smoke
passes 40 license, scoped-document-budget, admission-boundary and seeded-ID cases across four
suites. Reviewed native source hashes remain unchanged after the approved rebase. The exact
39-command integrated release gate is the remaining pre-delivery acceptance boundary; its actual
receipt belongs to the delivery record, not a claim inferred from preparation or smoke checks.

The first integrated release attempt is retained as failed evidence. Its only failure mechanism
was exact rename-inventory count drift from the added historical care PR link: the standalone
checker and its live-repository test both rejected the same mismatch. The curated count is updated
from ten to eleven with classification, rationale and all strict checker logic unchanged; no
identifier migration, inventory suppression or gate-policy waiver is introduced. Parent focused
verification passes the checker and all 44 related tests. The 13,212 other Node tests passed, but
that is not full release acceptance; the remaining integrated gate must pass on the corrected tree.

Latest-master composition retained the independently delivered timelapse UI, while reviewed care
source remained byte-identical. The latest composed gate still encountered moving five-second
integration-test deadlines; its failed results remain failed evidence and cannot be replaced by
the earlier exact old-base pass. Read-only diagnosis identified four concurrently scheduled early
lanes and four Jest workers, with no supported stock CLI option to reduce that contention. It also
identified a concrete fixture-budget coupling: a full native enrollment plus a 3.5-second lock wait
inside one five-second test, and a real-server auth lifecycle inside another five-second body.

The Owner authorized maintenance limited to those two test blocks: fresh setup and validated
teardown in scoped hooks, preserving all real operations, native waits, assertions and existing
five-second per-test/hook defaults. This deliberately changes the aggregate timing contract into
separate lifecycle phases; it is not described as an unchanged total deadline. No production source,
global timeout, worker count or gate scheduling changes are authorized. Parent focused acceptance
passes 37 cases across the observation/auth/migration suites; independent review is checking
assertion preservation and partial-failure cleanup before exact composed-tree release validation.

Independent test-lifecycle review found and closed a new late-startup ownership race: if setup
outlives its hook budget, teardown now marks that invocation cancelled and a late successful
startup kills its own child, removes its own scratch root and never publishes stale shared handles.
The same reviewer approves the corrected hooks and preserved business/shutdown/persistence checks;
parent three-suite acceptance passes all 37 cases. This approval covers the explicitly authorized
separate lifecycle timing phases, not an unchanged aggregate timing contract or a release receipt.
Latest-master composition and the genuine 39-command gate remain required before delivery.

### BW-C20:F v8 delivery and atomic preference continuation (2026-10-12)

The mixed weight/length milestone landed in [PR #924](https://github.com/mv2sa/terrarium-tracker/pull/924),
source `155d16bed9c9b35114233aedc3a247459904f080`, merge
`621de457e9933544b9140d21b864d506697e5419`. Final exact run
`be471864-cfce-44c6-9843-c4f9efc502f3` passes all 39 commands, including all three blocking
visual commands. Accepted and merged trees both equal `c8ca9cba0fb9ea80e2aca7b638f7c7b246aed311`.
Parent separately verifies 59 admission/seed-ID/integrity/auth/observation cases on the merged SHA;
this is not falsely described as a new full merged-SHA run. Upstream timelapse work and baselines
are retained. All failed/rejected/old-base results keep their dispositions in private retained
evidence; local and remote merged branches were deleted after ancestry proof. The prepared clean
checkout is reused with Owner approval for the preference branch; dirty original and app checkout
remain untouched.

The [atomic length-preference adapter](../features/blue-whale-bw-c20-length-preference-adapter.md)
continues separately as explicit default-off tools v9. Literal native API and atomic writer seams
are reconciled, with parent native service/anchor baseline 78/78. The replacement proof requires
private temp ownership, native-emitted full postimages, signed version-qualified successor
allocations, immutable full versions and honest tools-only NOOP semantics; append custody is not
silently reused for a new inode. New wire and atomic-adapter units have disjoint ownership and
shared authority integration waits their verified handoff and unit review. No production seam,
missing-file birth, weight-preference/target expansion, archive/engine adoption or activation is
authorized by this plan. Existing Option B and twenty workpackages remain; preferences and
remaining N/R coordination/witness/uncertainty are still owed, and whole Foundation is incomplete.

The v9 pure wire unit is implemented with exact native-body separation, whole-request commitment,
typed full-version replacement and immutable predecessor validation. Parent focused acceptance
passes 250 cases across five new/existing wire and projection suites; scope lint and whitespace
checks pass. Independent Gate 1 review is in progress while the separate atomic adapter lane
continues. The portable preference category still requires its integration-owned full-postimage
fold branch; pure conversion is not native admission, version custody, fold or cold proof.

The first preference-wire Gate 1 review rejected an outer-publication accessor gap. Parent pure
probes confirmed that getters could alter an already-validated successor ordinal, payload sequence
or root before conversion output, despite passing existing cases. The correction is confined to
the new wire unit: refuse non-plain/accessor/proxy/symbol/inherited publication fields before reads,
copy/freeze validated values and construct output from that snapshot. Negative getter-execution,
state-preservation and caller-mutation regressions precede parent acceptance and same-reviewer
recheck. No old append policy is widened and no v9 authority or fold qualification is claimed.

The bounded wire correction passes the integration owner's 267 cases across five suites, with
scope lint clean. Outer publication values are plain-data checked before reads, copied into frozen
snapshots and no longer reread from caller-owned values during output construction. Regressions
cover zero getter/trap execution, unchanged state on refusal and caller-mutation independence.
Independent Gate 1 recheck remains pending; no mutable alias is accepted as source authority.

Gate 1 now approves the corrected pure preference wire on matching artifacts. Independent probes
confirm zero accessor/proxy execution, immutable detached metadata and independent payload/state
buffers; the actual native publication builder's common envelope is compatible. The 267-case
parent acceptance remains valid on unchanged source. This is portability-only approval: atomic
adapter acceptance and unit review still gate signed version custody, native admission and the
distinct full-postimage fold/cold integration.

The separate operation-local atomic adapter and delegated-IO observer are implemented. Parent
acceptance passes 127 cases across the new adapter and existing append/anchor suites; scope lint,
architecture, complexity and explicit line counts pass. Unit fixtures drive the actual native
preference writer, preserving retained bytes and observing new-inode replacement, hook ordering,
unsafe names/descriptors, foreign cleanup refusal and failure poisoning. Their retained hardlinks
are clearly unit safety fixtures, not forged enrollment authority. Independent atomic Gate 1 review
is in progress; shared signed version-allocation integration remains gated rather than inferred.

Atomic Gate 1 review rejected four unit safety gaps under injected filesystem attacks: descriptor
reuse after PREPARED could redirect a write to the original pair; close trusted a reused number;
readback-close errors could be swallowed as completion; and an unlatched validation error could
lose first-failure identity during native unwinding. These probes are explicitly in-memory unit
diagnostics, not real-filesystem authority qualification. One bounded adapter correction rechecks
post-hook pins immediately before effects, authenticates current descriptor identity on close,
propagates readback close failure before completion and latches runtime validation errors. A
cohesive helper extraction preserves readability/headroom; approved wire and existing append
adapter stay unchanged. New focused negatives and parent acceptance precede same-reviewer recheck.

The atomic correction passes the parent's 134 cases across five suites, retaining the previous
127 cases and adding seven real-scratch-filesystem regressions with controlled descriptor reuse
and fault-injected close/stat errors. Scope lint, architecture, complexity and explicit line limits
pass after cohesive pinning extraction. These remain unit diagnostics rather than live-crash or
version-authority proof. The same Gate 1 reviewer rechecks the four corrected boundaries on frozen
source; approved wire and native append implementation stay unchanged.

Atomic re-review closed the four original gaps but found an introduced cleanup restriction:
release-only close still treated mutable mode/owner admission metadata as a prerequisite for
releasing its already-owned inode. The parent real-scratch regression first reproduced the leaked
descriptor after mode drift, then verified closure after removing only that release restriction.
Current inode/type authentication still refuses foreign reused descriptors, and every admission
and effect check remains strict. Parent acceptance now passes 135 cases across five suites; final
ordinary atomic Gate 1 recheck is pending, with no integration or authority approval inferred.

Final ordinary atomic Gate 1 review approves the release-only correction on matching artifacts;
the 135-case parent result remains valid. Wire and atomic filesystem units both have their bounded
approvals, but neither grants signed version custody or cold admission. One integration writer now
extracts existing private cadence and allocation dispatch into cohesive modules to preserve v1–v8
behavior and create readable headroom before v9 extension. Legacy-focused parent acceptance and
neutral-extraction review precede the new preference authority; no standalone foundation PR or
implicit writer-policy upgrade is introduced.

The neutral private extraction is implemented: allocation validation/dispatch remains injected
into the sole authority owner, and baseline/pending/session/read cadence remains injected into
the private care protocol. Public capability shapes and dedicated custody dispatch order are
unchanged; actual extracted files are bound in the signed code inventory. Main/protocol headroom
is improved without cramming. Parent static checks pass and legacy-focused acceptance is running;
v9 enablement, successor catalogue, resolver routing and preference writes are not implemented by
this neutral step and require the next verified integration handoff.

Parent neutral-extraction acceptance passes 124 cases across ten legacy-focused suites in 103.85
seconds on unchanged extraction artifacts, with scope lint and architecture/complexity checks
clean. Independent read-only review checks private capability identity, custody-dispatch ordering,
real cadence retry guards and pin cleanup before the v9 version catalogue/resolver writer begins.
The extracted foundations remain inside one eventual preference vertical, not an independently
qualified preference publication or a new delivery/workpackage.

Neutral-extraction review found one transitive code-inventory regression: allocation behavior
formerly covered by the main authority's birth/reserved inventories moved into a helper pinned
only for care. The correction adds that actual helper to both existing inventories, covering
their v3–v6 selection paths while preserving writer policy and dispatch behavior. A focused
helper-byte variation regression must change the relevant digests and refuse prior bindings;
source files are not mutated by that diagnostic. Runtime neutrality alone is not enough to waive
code-identity coverage, and v9 integration still waits the corrected independent handoff.

The parent inventory correction acceptance passes 96 cases across four suites, including six
helper-byte variation cases for v3 birth, v4 reserved, v5 recovery, v6 auth and v7/v8 care.
Each selected digest changes and rejects the prior binding, while runtime extraction artifacts
remain unchanged. Scope lint passes. The same neutral-extraction reviewer rechecks only this
corrected transitive pinning boundary before feature integration; no legacy writer shape or
optional-combination policy is widened.

The corrected neutral extraction is independently approved, including transitive helper coverage
for v3–v8. The next pure immutable preference-history unit is implemented: distinct opaque full-byte
versions, canonical contiguous manifest-digest lineage, pinned private objects and strict durability
checks. Parent acceptance passes 90 cases across four history/care suites, with scope lint and
architecture/complexity checks clean. Independent storage-safety review and the concrete signed
catalogue/resolver contract are in progress. Unsigned history facts alone confer no source, native,
CURRENT, cold-reconstruction or recovery authority; preference integration remains separately owed.

Immutable-history review found that dev/inode-only identity can accept same-byte replacement after
inode recycling; the parent reproduced this in generated scratch on the first unlink/recreate.
The undelivered tools-only history allocation adds post-write `ctimeNs` stability evidence, committed
by the future signed manifest/catalogue rather than trusted as a cryptographic incarnation. The
correction also strengthens the decoy-directory regression and stable directory read-window checks.
Existing focused results are not treated as review approval; corrected parent acceptance and the
same independent review remain required. Total loss or reissued unsigned history must not be adopted
after enrollment, and production schemas and append custody remain untouched.

Corrected immutable-history acceptance passes the parent's 94 cases across four suites. Generation
facts now bind dev/inode/post-write ctime, the distinct-decoy test verifies no foreign-directory
effects, and a stable listing/read window rejects directory mutation while preserving residue.
Scope lint and architecture/complexity checks pass on matching artifacts. The same independent
reviewer rechecks this unsigned storage unit; the signed catalogue contract is still being frozen,
so neither successful storage tests nor a history manifest authorize native preference admission.

Independent review now approves bounded unsigned history on matching corrected artifacts, closing
generation, decoy and directory-window findings. A test-only portability correction remains: tests
must not require physical inode recycling on every filesystem; deterministic delegated identity
fixtures will prove the generation mismatch without skipping safety assertions. The attempted tmpfs
diagnostic encountered host write errors before the relevant mechanism and is retained as unaccepted
evidence, not a store defect or qualification result. Signed custody integration remains separately
required to prevent reseeding after total loss or accepting a whole-root rollback.

The history test-only portability correction passes the parent's 54 focused cases with scoped lint
clean; the independently approved store source is unchanged. Every physical recreation attempt
asserts exact bytes and refusal or changed manifest identity regardless of whether inode reuse is
observed. Separate coherent delegated-stat cases isolate ctime generation checks without mocking
storage or hashes. These are bounded unit evidence, not cross-filesystem qualification. The concrete
signed catalogue/resolver contract still gates the sole shared integration writer.

The first shared v9 integration candidate is incomplete. Parent inspection confirms substantial
tools-private custody/native/journal/bootstrap changes but no production/schema/package changes.
Exact new-group acceptance reproduces an owning preference operation blocked by the shared pending
history check, and the required resolver suite is absent; three integration modules also exceed
the line contract. The independent legacy group passes 121 cases across ten suites, which does
not qualify v9. One correction writer finishes opaque owner-only pending admission, operation
lifetime, genuine negative resolver coverage and cohesive extraction without relaxing other
consumers, inherited writer shapes or code pinning. No release or native/cold approval is inferred.

The corrected I1 candidate passes both exact parent groups: 86 v9/catalogue/resolver/native/history
cases across four suites in 25.867 seconds, and 121 legacy cases across ten suites in 75.067 seconds.
Parent independently checks all 52 changed/new JavaScript files with explicit lint, architecture,
complexity, line limits and whitespace checks. Approved wire/atomic/history source hashes remain
unchanged; main/protocol/cohort are now 786/750/793 lines through private cohesive extraction.
Genuine native tests verify signed versions 1→2→3, exact-current tools replay without setter calls
and a real replacement for a new same-unit ID, along with custody/pending/SQL/head/checkpoint refusals.
Independent architecture, general/test-strength and data-integrity reviews now inspect the frozen
candidate. These separate focused runs are not a final release receipt, process-death proof or
dual-engine qualification; the existing-harness worker/fault/cold/archive extension remains next.

First integrated general and integrity reviews request changes. Parent corroborates missing policy/
wire code pins with a non-writing digest probe, plus pre-reservation capability cleanup and signed
native-epoch consistency gaps. Duplicate/unused private helpers and weak refusal-mechanism assertions
also require correction. All 52 reviewed source/test hashes remain unchanged, so the 86/121 runs
remain valid evidence but not review approval. The architecture review is still reading this frozen
candidate; its findings will join one scoped correction rather than interleaved source edits. No
release, process-death, dual-engine or production qualification follows from the focused green runs.

The complete architecture report also identifies standalone raw-v2 acceptance, superseded genesis
read admission and legitimate post-preference sibling writes routed against old sealed state.
Architecture classifies continuous cadence, exact-owned intent cleanup before pending clear and
the enforced read-only NOOP facade as frozen-contract must-fixes. The parent applies the isolated
raw admission guard directly, verifying two v2 refusal probes and 11 existing allocation cases;
one integration writer now routes the private v2 paths and closes the combined review batch.
Expected live-session progress must work without granting stale genesis or cold unsealed admission.
No old green receipt is reused as acceptance for this changed candidate; exact focused groups and
the same three independent rechecks precede the worker/process/archive proof.

The consolidated correction candidate passes fresh independent parent commands: 87 v9/history
cases across four suites in 30.019 seconds and 129 legacy/inventory cases across ten suites in
78.985 seconds. All 56 changed/new JavaScript files pass explicit lint, global architecture and
complexity checks, line limits and whitespace checks. Approved wire/atomic/history sources remain
unchanged. Parent source inspection confirms the new lifetime, epoch, continuous-cadence and
pending-last settlement structure; independent architecture/general/integrity rechecks now audit
the full corrected candidate and exact mechanism assertions. These are separately retained focused
runs, not final release, actual process-death or dual-engine qualification. No production adoption,
schema/config changes or new harness is authorized by the candidate.

Second review closes the earlier contract gaps but finds three residuals: ongoing ordinary-source
proof, specific hardlinked-file membership during enrollment capture and session source/version
classification. The parent reproduces bad ordinary source settlement as `NATIVE_COMMITTED`, then
adds physical checks at retries/effects and private-cap-authenticated ordinary history checks without
misusing settled preference resolution during a single-link successor. A disjoint specialist closes
the local membership/classification/dead-code fixes; parent catalogue/resolver acceptance is 25/25.
New boundary negatives cover five cloned ordinary-source families, same-inode ledger corruption and
mandatory journal-ID checks, preserving pending/old history and refusing successor publication.

The final ordinary I1 candidate passes expanded independent parent acceptance: 95 cases across five
new/related suites in 40.824 seconds and 129 cases across ten legacy suites in 78.356 seconds. All57
changed/new JavaScript files pass lint, global architecture/complexity, line and whitespace checks;
approved atomic/wire/history sources remain unchanged. The same three final ordinary I1 reviewers
inspect frozen artifacts. These checks still do not establish actual process death, cold dual-engine
restoration or the final release gate; those remain the next unblocked integrated obligations.

Final ordinary I1 general and data-integrity reviews approve the unchanged corrected candidate,
closing membership, classifier and ongoing boundary findings on the parent 95/129 evidence. The
architecture review returned a provider quota error without a usable final result; its idle retained
session is restarted read-only under the existing provider order. This is review recovery, not a
quality waiver or new scope. Required architecture closure still gates worker/process implementation;
actual process death, dual-engine reconstruction, exact release acceptance and remaining F stay owed.

The retained architecture generation also terminates with the same confirmed monthly quota and no
usable result. A fresh independent reviewer now handles only the outstanding architecture closure
on frozen I1 artifacts, without provider/model reordering. General and integrity approvals remain
valid; no review is declared complete merely from the quota error. The final process/fault/cold/
dual-engine extension and release/delivery work remain owed once that closure is established.

The independent replacement reviewer approves the remaining architecture closure on unchanged
I1 artifacts; this is its own result, not a falsely attributed oracle approval. General/integrity
approvals and parent 95/129 acceptance remain valid. One writer now extends the existing worker
for actual native C1, dead owners, cold C1 and independent raw expectations before C2, native C2/
tools NOOP/new same-unit UUID, dead owners and cold idle. Pinned Restic/Borg must reconstruct C1,
C2 and original C1 after C2 with live source/cache/authority denied. Atomic temporary/rename/full-
history/catalogue/publication/CURRENT/pre-seal faults require real exit/PID and exact residue evidence.
Uncertain state remains refusal-only; no recovery/adoption or fourth harness is authorized. Parent
process acceptance, dependent-delta review, full release and linked delivery remain owed.

The Owner sets the current session's stopping boundary after the v9 PR merge, merged-source
verification and safe cleanup, before remaining Foundation implementation. At that verified point,
automatically hand off to a new user-owned GitHub Copilot GPT-6.1 Sol session in Plan mode with the
complete evidence, roadmap, remaining work and holds. Current v9 execution continues; no new session
is started prematurely and no production/config/adoption permission follows from the handoff.

Parent process qualification passes the exact four-suite command: all 58 cases, including the entire
continuity-native suite, on prepared Node and explicitly pinned Restic/Borg with bubblewrap. The
stock no-engine test-collection defect is corrected test-only: all 26 default/fault cases pass while
only archive-positive proof stays opt-in; declared tooling remains fail-closed and its positive case
is rerun. Current core/legacy groups also pass 95/129 after the worker seams. These focused runs are
not a full release receipt.

Architecture and integrity approve the I2 delta. General review requests one native/harness layering
correction: relocate the unchanged NOOP helper from the worker into its native service seam. The
mechanical correction and focused same-reviewer closure are underway. Upstream master has advanced
with Reports and owner artwork work; preserve it through latest-master composition without touching
the protected artwork, then run the exact full gate before linked delivery and the authorized handoff.

The final general reviewer approves the unchanged NOOP helper in its native seam; parent focus is
39/39 and the declared archive-positive C1/C2/NOOP/idle case passes again. Earlier full four-suite
58/58 remains the unfiltered process/engine proof. Architecture/integrity closures are retained for
unchanged behavior; all final review findings are closed.

The reviewed work is safely composed on `433b6fdde897e74032ed7416fe69960c9cf1ca93`. An owned stash
retains the pre-composition source; only the generated project index conflicted, and regeneration
preserves all current upstream trackers, including Reports and Evergreen. All 64 reviewed JavaScript
hashes are unchanged after composition. No protected artwork was inspected or edited, and upstream
content stays intact. The genuine integrated 39-command gate is next; no old-base receipt is reused
as latest-master acceptance. Merge/source verification/cleanup and automatic Plan handoff remain owed.

## C08-b combined source and app-only delivery (2026-11-10)

The Owner subsequently authorized the combined, already reviewed candidate through source delivery,
image publication and deployment. This milestone concerns **C08-b shared capacity assessment and
existing manual restore admission** only. It does not complete Blue Whale or release C09, C20 F/I,
adoption, keys, scheduling, destination writing or the other operational holds recorded above.
Earlier project and handoff narratives remain historical; no new user-owned session is created by
this C08-b delivery record.

The shared non-throwing assessment and restore integration retain their lower-bound/uncertainty,
pooling, lock/checkpoint ownership and runtime disk-full contracts. The reviewed **175-case** scoped
capacity evidence and strict two-module 100% coverage remain component proof. The combined exact
application run `cb55e5d1-e1f7-4088-af82-cd977d952f3c` later passed all **43 commands**, including
21,237 Node tests, the complete smoke corpus and all 49 visual cases / 280 comparisons. Full source
acceptance and its limits are recorded in the
[integrated delivery milestone](project-pipeline-strengthening.md#verified-integrated-source-and-deployment-2026-11-10).
No deadline, coverage threshold, allocation premise or required assertion was relaxed.

PR #1051 produced application squash `4ff210e3e4717a615f501ab44f5a981f7b07bd1c`, with exact accepted
tree `b08d423bfd85f92bc6b9fff31a3922cb44fb2a42` and sole reviewed parent. Separate ledger PR #1052
reserved **3.16.21** for that application revision through the active v1 administrative class;
the build stays bound to the application revision, not the ledger-only commit. Native anchor/review/merge
provenance and the original source lanes remain retained. Reservation-v2 stays inactive.

The exact application image was rehearsed and published for amd64/arm64 under both existing
namespaces, with independently verified index
`sha256:e7d52cf577347a1ceb985e20bf836c90b7dc29962f179efa6d646981b24ecc4d`, metadata, attestations and
license labels. The existing production namespace remains selected. Native reviewed/Owner-approved
image-only apply succeeded **2026-11-10 02:35 UTC**; independent `deploy verify` and API/runtime
inspection confirm **3.16.21 / 4ff210e3 / format 2**, healthy with zero restarts. UID/GID
`10001:10001`, all nine mount identities/ACLs, port 3003 and MTU 1280 are preserved. Only the image
reference assignment changed in the environment. No live export, restore preview/apply, migration,
backfill, key activation, sensor-service pause or new quota framework was performed for this delivery.

Two missing backup-staging host roots were separately repaired under exact Owner authority before
rollout, by private new-root creation and a restricted ownership helper followed by the unchanged
3.16.20 app rebind. Other seven roots, their ACLs and all environment bytes were independently
preserved. Their earlier disappearance cause and old staging-content recovery are not claimed.

Fresh read-only reverse-plan attempts against retained 3.16.20 remain refused by common-cut final
revalidation. This does not establish incompatibility, identify the past failing predicate, or
authorize rollback. Keep the prior immutable image and protected preimage, but require a positive
fresh backward proof and separate approval before rollback. No ingestion pause, sidecar deletion,
held export/import path or generated C20 barrier was used to force acceptance. Owner capacity/UX
observation and physical hardware acceptance remain separate; this record makes no new job or
device-qualification claim.

## C02-a source delivery verified; operational use held (2026-11-10)

The Owner-authorized C02-a source outcome is delivered in **PR #1056**, merged as
`7ee92bca2b207e2d97f01fd9f0db9916a649e1ff`. Independent GitHub and local-object inspection verified
its sole parent `d60facfe413e849beead56062dd5632e4d6eece4` and exact tree
`f2d235da72e2ff7db47836fb58b59d884d21dd3e`, identical to accepted source head
`7f379ab16a5df9fdbb08215fca150d651d0e04a3`. This entry supersedes the earlier pending gate/delivery
metadata without rewriting the retained failure, authorization and construction records above.

The fresh exact full local gate **`23f23b9f-a3e7-48d9-b5a7-f419eba32089` passed all 43 commands**,
including the complete smoke corpus and all four blocking visual commands. The accepted fingerprint
is `d9fb588c96c7502c470307a4d88e2d97c29be27097bfb89ec43caa88cb6edf3f`; native retention and cleanup
completed with no receipt drift. Earlier focused 372-case/strict checker coverage remains supporting
component evidence, not the authority substituted for this complete run.

Independent security and correctness construction reviews approved the work. A separate exact-head
read-only review verified the full cumulative diff, current identities and actual native receipt,
approved with no findings, and was exported with its real terminal session/message provenance.
The native review package binds artifact SHA-256
`c2e44e4181a2bdc2b6daef2b33f8b6f2d2b526602a33df78c0af15df3f5a8eae` to the accepted source.
The first final-review preset was refused on model cooldown; the retained independent oracle supplied
the actual approval instead. No exhausted reviewer result was treated as approval and no model
configuration, fallback order, cooldown or safety budget was changed.

Native source push, PR creation and merge completed as verified attributable operations
`eecbdea3d4c0b65d4f311d263b60a1ec`, `99601ca7f2f64988eec49867a05fb496` and
`be4401c812f42ed9dda379cfe372b856`. Merge used explicit `local-independent-v1` review and Owner
assurance because GitHub protection/rules APIs returned 403; this is operator enforcement, not a
server-enforced protection or fabricated GitHub approval. No returned hosted check was ignored.
The resulting merged SHA/tree/parent were independently corroborated; release handoff was not blocked.

The native administrative anchor
`bc5450b8eba90e9c656acc2c46a65da43581a2b54667104b91a601946c20e1d2` was registered and exported
before advancing the originating comparison ref. Initial export correctly refused a missing local
squash object; fetching only the exact independently verified commit supplied that prerequisite while
preserving the old comparison ref. This closeout changes only allowed lifecycle metadata, appends
this milestone, and regenerates the index under `project-closeout-v1`; it is not another application
gate or a broad documentation bypass. Its fresh checks/review/source-operation evidence remains
separate from the 43-command application's receipt.

### Runner containment and follow-up

The two earlier failed full-gate attempts remain failures. The generated-image literal issue was
fixed through the existing image-policy constant, without a rename exemption. Repeated Chromium
startup `ERR_NETWORK_CHANGED` failures were investigated without changing assertions, timeouts,
browser flags or application/frontend code. Read-only host investigation identified an old isolated
synthetic delivery-engine rehearsal restart loop; its bindings and labels were verified before the
Owner explicitly approved stopping only that exact container. Post-stop unchanged Trends repetition
passed 33/33 with zero observed network notifications, followed by the genuine complete gate pass.

That synthetic rehearsal remains **stopped**, with its container, nine generated-root mounts,
network, images and restart policy preserved. No production service, sensor acquisition, Tailscale,
host networking or unrelated container was stopped or reconfigured. A separate backlog item records
review of retained rehearsal lifecycle/ownership and validation isolation; original retention intent
and initial crash cause remain unproven. Do not automatically delete, repair or restart held resources.

### Delivery boundary

This delivers the reviewed BACKUP checker posture and generated public-download/DLA/history proof,
not complete operational C02 or production history protection. The shared export/dormant-restore
capability remains accurately disclosed. Archive and other activation defaults stay **OFF**. C02's
prerequisites remain delivered C01 and G; C03 retains C20:F and separate private-data permission.
C09, full C20 F/I, engine/format adoption, live export/restore, scheduling, retention/GC, key
custody/activation, hardware/trust rollout and public cutover remain separately held. No follow-on
card was dispatched.

No application image, release reservation, deployment, live-data operation or new production health
claim was required or performed for this checker/test/documentation-only source slice. The previously
deployed 3.16.21 C08-b outcome remains closed; current-data backward proof and physical Owner checks
stay separate. Cleanup is limited to this session's provably merged branches, clean worktree and
settled owned scratch; the unrelated primary-checkout edit and every other worktree are preserved.

## C20-Fa exact-gated source delivery (2026-11-10)

The Owner-authorized source slice is merged through PR #1060 as
`75a5240abf57039a9d119bb282e2360bbf20ce20`, with tree
`4c4cc9028e4439fbc0f32e95263b2e8a07b3c388` and sole parent
`1be1c79a26d4d51d2a318bc3b06c461e414f861e`. The squash tree exactly matches accepted source head
`998c9c3e203e811b9e6aa70ebbf5a912ea45314b`. Latest CI improvements and their documentation closeout
were integrated through PRs #1058/#1059 before freezing that candidate. The cumulative source delta
is 19 test/profile/documentation paths; no production application or CI gate-policy change is included.

### Acceptance and independent review

Full gate two passed **all 43 canonical commands**, including **21,420 passing Node tests**, 36 retained
conditional skips, complete blocking browser checks and four complete visual inventories totaling
**49 cases / 280 comparisons**. Its native receipt is run
`35943b3f-82af-4269-8453-fecaa33d5078`, fingerprint
`abae6ff2d5b03adb6abbcab828be57f62dcd668ae8eb7bdf0d0dbc237747914a`, bound to the exact source tree and
comparison base above. Parent and independent reviewer each matched all canonical command identities
in order and every successful outcome; terminal cleanup is clean. Full gate one remains failed, with
its two failures and original evidence retained rather than retroactively accepted.

The readiness-order correction establishes signal handlers, referenced keepalive and the shared lease
before publishing READY. Real-child controls require source-busy refusal, actual graceful close with
code zero/no signal, and successful source reacquisition. The two Auth changes are declaration-only
framework budgets: 30 seconds for the first cold in-process server bootstrap and 15 seconds for
invitation-history integration. Bodies, mocks, assertions and product/operation deadlines are unchanged.
Parent's composed focused replay passed 38 tests across four suites; the real graceful-close control
also passed three bounded selected repetitions, without counting filtered cases as corpus acceptance.

Fresh generated-native report SHA-256
`a72769212b57ae1fe826154399272e6317a67983e6733ec76292620afec86ff6` verifies its 415-entry execution
graph, both 32/4,096-reading captures, typed readiness witness, source/sentinel preservation, actual
storage refusal without a complete point, app/media snapshot deltas 1/0, prior-point preservation and
certain child/group/resource settlement. This characterizes the existing isolated generated-data
topology, not an operational host with external writers or accepted numeric production limits.

Independent exact-head receipt-bound review approved with no findings. The actual terminal report was
exported unchanged and packaged with verified GitHub author/operator identity; its retained artifact
SHA-256 is `3409cad6688276c09ef3572ae19557ab497aaf465efa84b7e5bf72943fafaba9`.

### Attributable delivery and administrative boundary

Supported source push, PR creation and merge completed as verified operations
`506dedb17ba53a4672bb77045d80ef94`, `5bca5eecd438c7d683493d07f2416d8a` and
`0c9add07530a5e305e7c6cfde3db6af2`. Merge used explicit `local-independent-v1` review and fresh
Owner assurance because protection/rules inspection returned HTTP 403. This is operator-only
enforcement, not certified server protection or fabricated GitHub approval; no returned check was
ignored. Native merge proof and local immutable objects corroborate the exact merged SHA/tree/parent.

Administrative anchor
`1cfa42a692101947ebe1935cd5d4539e3e7d2e4afd8657ca3db1952fb68e819b` was registered before advancing
the originating comparison ref. Initial export refused the absent local squash object; fetching only
that verified immutable commit supplied the prerequisite without moving the comparison ref, after
which native export passed. This append-only lifecycle closeout and exact generated index use fresh
`project-closeout-v2` documentation acceptance and independent review, not another application receipt.

### Remaining limits and follow-up

Optional task-aware readiness remains nonpassing at its generic helper-impact/case-inventory boundary;
its successful Jest child is not called full readiness. The complete gate above is authoritative.
Separate CI follow-up retains qualified-parser resolution before snapshot creation, concrete helper
impact/inventory mapping (850 observations/500 retained), and quota-unknown advisory presentation.
Those compatibility/reporting improvements are not silently added to this source slice or used to
weaken admission. Failed diagnostic attempts remain evidence, not acceptance receipts.

No image release, deployment, activation, live/private-data operation or new production health claim
was performed. Numeric envelope acceptance, C20-Fb and complete C20 F/I remain separate; existing
operational holds are unchanged and no follow-on card is dispatched. Safe closeout cleanup is limited
to provably merged branches and the clean owned worktree after documentation delivery. Stable private
gate/review/native/source-operation evidence is retained outside worktree-private metadata; the
primary checkout's unrelated loading-splash edit and all other worktrees remain preserved.

## C20-Fb construction authorized; stop before final commit/full CI (2026-11-11)

After selecting the next bounded milestone, the Owner approved execution of the C20-Fb plan with
the explicit instruction **“Execute and pause before final commit CI gate.”** Construction includes
generated-data implementation, focused and native verification, independent review and reconciliation
of evidence. Parent will pause before the final commit and complete CI gate; no commit, push, PR,
merge, image release, deployment, activation or live/private-data operation is inferred. Existing
numeric-envelope acceptance and full C20 F/I holds remain unchanged.

The planned observable result is A capture, deliberate controlled source mutation, B capture, then
independent preview/apply reconstruction of both retained descriptors into distinct fresh generated
destinations. A must recover its earlier content after B exists, while B contains the deliberate
changes. Missing/cross-paired/corrupt point evidence must refuse completion and preserve recoverable A.
The implementation reuses current source coordination, repository ports, materialization and native
supervision; it does not introduce another recovery framework or silently expand Fa report semantics.
The feature contract is [generated retained reconstruction](../features/blue-whale-bw-c20-fb-retained-reconstruction.md).

Kickoff verifies local/remote master `ce115728`, including unrelated later feedback delivery, while
retaining Fa source PR #1060 and documentation closeout #1061 as historical evidence. Parent creates
an isolated Fb branch/worktree and leaves the primary checkout's loading-splash edit untouched.
Existing materialization tests already exercise real file/SQLite/DLA/continuity restoration; Fb's
additional claim is native retained A/B reconstruction through fresh service/adapter instances, not
another count of those existing unit/integration cases. Private tooling preparation and the focused
service baseline precede implementation acceptance. No test/native/full-gate pass is claimed here.

Parent subsequently prepares this worktree's own qualified Node/dependency/tool inputs and verifies
the unchanged three-suite service/staging/materialization baseline: **63 tests pass, one retained
skip, zero failures**. Production service and baseline-suite bytes still match kickoff. This is
focused baseline evidence only, not Fb native qualification or full-CI acceptance. The Fb integration
writer owns the new scenario/profile/tests and only necessary shared test-helper seams; parent owns
the feature contract and tracker/index. Final commit, full CI and all delivery operations stay paused.

The first writer handoff passes parent replay of **32 focused tests across four suites**, with
effective lint, explicit helper hygiene, syntax, namespace, architecture and size/function checks
clean. An initial Fa metadata case refused the new toolset's group-writable Git-private ancestor;
parent removed only that owned directory's group-write bit, preserving dependency/source bytes and
all shared ancestors, and the same composed focused command passed. This is not native Fb proof.

The first actual Fb native attempt terminates **failed before fixture/capture**, with classified
`C20_FB_WORKER_FAILED`, actual child close code 1/no signal, quiescent owned process group and
settled consumers. Its report and failed root are retained. A fresh-process probe establishes the
missing lazy SQLite binding preload: the cold collector refuses; after a benign in-memory database
open/close the same preload yields a 430-entry graph. No capture success is inferred from this probe.

Independent review refuses construction acceptance pending six concrete corrections: native binding
preload ordering; actual restored notes/continuity authority representation; independently predeclared
B mutation expectations; enforced source-payload denial during reconstruction; exact successful case
inventory validation; and single-fault/classified-error controls. Parent independently confirms that
the initial report builder can label an empty case list complete when its claimed count is 15.
That defect is not accepted or hidden by the passing plumbing tests. The same integration writer
owns the bounded corrections and regression tests; actual native proof and independent re-review
remain required before the requested pre-commit/full-CI pause.

### C20-Fb verified focused/native proof; construction closeout pending

The correction pass adds independent predeclared mutation expectations, source-access guard canaries,
real materialization/continuity authority checks and fixed-case evidence validation. Its first native
attempt completes both captures and applies A, but terminates failed on restored registry ordering;
that failed report/root remain preserved. The verifier now normalizes only registry terrarium-list
ordering while deep-comparing fields and baseline contents; it does not weaken ordinary file/media
byte checks or accept exporter-derived expected payloads. Parent's fresh complete native replay then
passes the entire matrix, rather than relabeling the earlier partial attempt.

Independent re-review closes the substantive fidelity findings but detects a remaining terminal
decision defect: an incomplete `ok:true` worker can produce a failed report yet still return zero and
request cleanup. Parent takes over that bounded correction, first reproducing the runner regression
as **one failure / eight passes**, then requiring the outer evidence verdict before cleanup and
honoring report failure/outcome in the CLI exit. The complete-case positive remains green. Parent's
final composed focused command passes **46 tests across six suites, zero skips**, including both
runner decisions. Earlier focused/native failures remain failed and retained.

Fresh native proof for the corrected execution closure exits zero with report SHA-256
`4e7bedaaeaf9d1ef8e933bf78fb89ac8b83d7445cddbee18d1d43a661c8949e6`: **433 verified graph entries**,
with all **177 represented local source files** matching current bytes. It verifies all **15 fixed
cases**: two complete publications, three completed-job reconstructions (A after B, B, A after faults),
eight preview refusals and the two incomplete failure outcomes. Independent A/B expectations and
original descriptors remain distinct/bound. The **16 guarded reconstruction-port operations** record
zero source-access attempts; this is injected filesystem/database-port evidence, not OS-level
isolation. Source/sentinel/exclusion checks pass. Actual child close is code zero/no signal, with no
owned-group survivors, settled consumers and successful owned-run cleanup. The observed worker
window is 105,168.490 ms, not an accepted production operating limit.

Shared Fa policy/report/supervision bytes also receive fresh actual proof, report SHA-256
`a093237f704059fc4925e49b7ccc1f6f6d6a4c2343c396c592c3540337d64eb5`: **415 verified entries**, both
32/4,096-reading captures, the intended actual storage refusal, prior-point preservation and certain
readiness/group/resource settlement. Parent verifies its represented inputs remain unchanged after
the final Fb-only CLI correction, so that valid refreshed proof is reused. Historical Fa delivery
receipts are not rebound to these new helper bytes.

Explicit effective Node/Jest lint, helper hygiene, syntax, namespace, architecture and new-file
size/function checks pass. Controlled-snapshot readiness attempts so far stop before tests: the origin
facade's eager parser resolution requires an ignored link to this worktree's own qualified dependencies,
and canonical hooks require removing group-write bits from enumerated owned hook-entry/metadata paths.
Parent restores an unnecessary installer-mode change to its original prepared-manifest identity;
qualified tool resolution and supported hook preparation then pass without rewriting records or
changing dependency permissions. A subsequent diagnostic still refuses before execution; its exact
preflight cause is under separate read-only inspection. No controlled test pass or full CI result is
claimed. Independent final construction review and that diagnostic reconciliation remain pending.

There is **no final commit**, full CI gate, source publication, deployment or live-data operation.
The worktree and private evidence remain available for the Owner's explicit pre-commit/full-CI pause;
this section records actual construction proof, not source-delivered Fb or completed C20:F/I.

### C20-Fb reviewed construction checkpoint; requested pause

Final independent review approves the generated-data construction checkpoint with **no remaining
material findings**. The reviewer directly inspects the final CLI rejection/positive controls,
46-test result, 433-entry Fb proof with 177 current local source hashes, and the unchanged refreshed
Fa evidence with 159 current local source hashes. This is construction review, not exact-head
source-delivery approval or permission for a final commit/full gate.

Parent reconciles the controlled diagnostic refusal against the actual private SSD scratch target:
blocks/inodes are sufficient and storage is solid-state; quota visibility remains unknown, while
shared heavy-run admission is **active**. Admission refuses before snapshot/test execution, mapped
to generic `DIAGNOSTIC_FAILED` with empty timings. No controlled test failure or pass is inferred.
The other lane's admission/lease is neither bypassed nor cleared. Controlled-snapshot verification
remains an explicit pending item once that owner settles; no new model polling loop or full CI run
is started to work around it.

Parent therefore pauses as instructed **before the final commit and full CI gate**, retaining the
staged/uncommitted construction candidate, independent review and source-bound native evidence in
the isolated Fb worktree. The primary loading-splash edit and unrelated worktrees are preserved.
No source publication or broader milestone completion is claimed. Resume first with the pending
controlled diagnostic; final commit/full CI and subsequent source delivery still need the Owner's
separate authorization. No deployment, private-data, numeric-envelope or operational hold is lifted.

### C20-Fb latest-master commit and source-branch push authorized (2026-11-11)

The Owner subsequently instructs **“Rebase with master, commit and push. No deploy.”** This supersedes
the prior construction pause for preserving the reviewed checkpoint, integrating latest master,
running the validation required by normal commit/push safeguards, committing and verifying the
published feature branch. It does **not** authorize PR creation/merge, deployment, image release,
activation, live/private-data operations, numeric-envelope acceptance or completion of all C20:F/I.

Parent fetches current master `6a85ee2b`, incorporating the diagnostic/selected-test guardrails in
PR #1069 and documentation closeout #1070. The dependency manifests, production recovery service and
Fa/Fb implementation paths are unchanged upstream. Existing native evidence is reused only after
its represented source inputs are compared against the rebased bytes; any affected proof must be
refreshed rather than rebound. Updated controlled diagnostics and the complete exact-candidate gate
remain required for source push. Earlier blocked diagnostic attempts retain their original status.

The reviewed construction checkpoint is committed locally and rebased cleanly onto that base. Parent
matches all 177 Fb and 159 Fa represented local input hashes after rebase; no changed upstream
delivery/local-CI source is in either native execution graph, so those bounded native proofs are
preserved without a redundant native campaign. Shared heavy-run admission is now clear, while quota
visibility remains unknown rather than asserted unlimited.

The first updated controlled diagnostic passes its structure/general-lint barrier but refuses the
selected-test source-lint step before Node execution. The new checker rejects the CLI regression's
bare `require.resolve` alias. Parent replaces it with an explicit literal dependency resolver, retaining
the original incomplete-evidence rejection and complete-case positive controls; no checker exception
or policy change is introduced. Actual selected-source lint then passes all **49 selected test/helper
files**, and all **nine** affected evidence/CLI regression cases pass. Both native source graphs still
match. This is a bounded test-source integration correction, not retroactive acceptance of the failed
diagnostic or a substitute for the pending exact full gate.

The corrected controlled diagnostic now passes every selected structure/lint/Node command and
**859/859 instrumented Jest cases**, with a complete inventory, zero omitted or unassigned cases,
and matching 763-source coverage inventory. Its outcome is `DIAGNOSTIC_IMPACT_UNASSESSED`, not
passing readiness: generic Fa/Fb helper/profile paths still lack a registered impact family. Parent
does not manufacture coverage mapping or use the fixed native cohort to hide that classification.
The authorized complete canonical gate will consume the exact integrated candidate; selected success
and unchanged native evidence do not replace full acceptance.

## C20-Fb verified source merge and retained-point proof delivery (2026-11-11)

The Owner subsequently directs **“Get it merged.”** This extends the earlier source-branch push
authorization to the reviewed source PR/merge, attributable merged-source verification,
administrative tracker/index closeout and safe owned cleanup. The earlier **no deployment** direction
remains explicit; no image release, restart, activation or live/private-data operation follows.

Source **PR #1071** is merged as `20daf7a8aa59b343a1cb545dc51fbda264eafcf0`, with tree
`94fede73d1a90f4bf66249d5d70625ebf11081f5` and sole parent
`6a85ee2b5c596cb5b4a0188ffa4929169c8a1f83`. The squash tree exactly matches accepted feature head
`c45ee2f688888e3957d6c2477df667899f11d5db`. The cumulative 18-path test/helper/documentation slice
contains no production application, dependency-manifest or CI gate-policy change.

### Complete acceptance and independent merge review

The integrated full gate passes **all 43 canonical commands**, including **21,615 passing Node
tests**, 36 retained skips, all blocking browser checks and four complete visual inventories totaling
**49 cases / 280 comparisons**. The native acceptance is run
`5a448845-37ba-466d-9e59-13464e3da95f`, fingerprint
`e86ad4cfdc538f7d6e4ca90a2d7d136e098b141ed585e3e8de72371682803f4c`, bound to the exact tree/base
above. Parent and independent reviewer each match all canonical command identities in order and every
passing outcome; the accepted execution and subsequent reuse observations retain clean cleanup.

The generated Fb proof report remains SHA-256
`4e7bedaaeaf9d1ef8e933bf78fb89ac8b83d7445cddbee18d1d43a661c8949e6`: all 15 fixed cases, three
completed-job reconstructions, 16 guarded reconstruction-port operations with zero source-access
attempts, and certain child/group/resource settlement. Its verified 433-entry closure and all 177
represented local source inputs match the integrated bytes. The affected Fa refresh remains SHA-256
`a093237f704059fc4925e49b7ccc1f6f6d6a4c2343c396c592c3540337d64eb5`, with 415 verified entries and
159 matching local inputs. Neither upstream diagnostic changes nor the literal test-resolver repair
alter those represented execution inputs; valid component evidence is reused, not relabeled.

A **fresh merge-scoped exact-head independent review** approves with no findings, rather than
relabeling the earlier push-only approval. The actual terminal text is exported unchanged and
packaged through the native interface; the used review artifact SHA-256 is
`447605a67e96d1b6601e291c2fd0c3316ef5f60f9f2dfd3d617ffe2f34af679e`.

Supported source push, PR creation and merge are verified operations
`30910cb3de3625aaffb77e706e6e941f`, `6647210023ddf998705671ea0aafa4b4` and
`aa06929aaf56b40f317cc4a48a14e1a7`. Merge uses explicit `local-independent-v1` review and fresh
Owner assurance because protection/rules inspection returns HTTP 403. This is operator-only
enforcement, not certified server protection or fabricated GitHub approval. Returned requirements
are not discarded. Remote PR proof and local immutable objects corroborate the exact merged
SHA/tree/parent, without base movement or a blocked release handoff.

Administrative anchor
`315443449ad82a469e4d2b8bbec8666fc4d83b1deec6544189687b4e59724096` is registered before advancing
the originating comparison ref. Parent first fetches only the independently verified immutable
squash object, preserving the accepted comparison base, then exports the native anchor. This
append-only tracker lifecycle update and exact generated index use separate `project-closeout-v2`
documentation acceptance and independent review, not another application receipt.

### Preserved limits and cleanup boundary

The updated controlled diagnostic's 859 selected cases and 49-file selected-source lint pass with a
complete inventory. Helper/profile impact remains explicitly unassessed; it is not fabricated green
readiness. The complete canonical gate above is authoritative. Prior failed native, expectation,
CLI-decision and diagnostic attempts remain failures with retained evidence, not retroactive passes.

This delivers the bounded **generated C20-Fb source proof**, not numeric-envelope acceptance or
complete C20:F/I. Production-host/external-writer qualification, C03 private rehearsal, C09 destination
qualification, scheduling, retention/GC, key/trust activation and unrelated downstream gates remain
separate. No deployment, image release, activation, live-data operation or new production health
claim is made. Cleanup is limited to provably merged owned branches and the clean owned worktree;
stable private evidence and unrelated parallel primary-checkout/worktree edits must be preserved.

## C07 Owner workflow — verified source delivery (2026-11-13)

The complete Owner recovery-key workflow lands through PR #1079.
Reviewed source head `4dbf039c53d51f17a1a939d2dd752b0ce97fe631` is squashed into remote master as
`5ffd79a83d3d55319df083929b454abd1233358a`, with one parent
`7756342242bee546e1c54ca5d291f0019b8f142a`. Both source and squash have exact tree
`59d4cd5f3394b8604566ee5ad811126598c9815b`; remote PR/commit records and local immutable objects
corroborate that binding.

Canonical full gate `929366e1-9fac-498b-bf1a-712da4136cfb` passes **all 43 commands**, including
21,994 Node tests (36 skips), frontend/Python coverage, all four browser commands and all four visual
commands. Fingerprint `cf81562b7ad394e50d3455246e2d30ecce0701940af523ce20cb150d9bdff311`
and all 4,034 source hashes remain unchanged through supported receipt reuse and the exact-tree
commit. Prior failed runs retain their original outcomes and evidence.

Independent exact-head review is retained and packaged through the repository CLI; review artifact
SHA-256 is `1206340e37ffe9d5bb19f9d183ce749ddd4b117b6d956167bb5556a112f1b988`.
Verified source push, PR and merge operations are `966144e195471f50f109a0a58f2dc939`,
`0e132f478af00f8e36617965f83d54f3` and `baace7cc3920a6d902bbb4b5349ffc28`.
Merge uses explicit `local-independent-v1` review and the established Owner assurance because remote
protection inspection returns HTTP 403. This is operator-only enforcement, not a fabricated GitHub
approval or a claim of server-enforced branch protection. The PR reports no hosted checks; the complete
local gate remains authoritative and no returned mandatory requirement is discarded.

Before advancing the originating comparison ref, parent obtains the independently verified immutable
squash object and exports administrative anchor
`114c2378a4220bbb2f5228f1084a4b31f707493045bb6dc7512a7cdac54e86a3`.
This append-only tracker lifecycle update and its exact generated index use the separately selected
`project-closeout-v1` class and fresh independent review, not another application receipt. No accepted
application byte changes in this closeout.

This completes **C07 source delivery**, not production activation or Owner acceptance. Deployment,
image release, live restart, real keys/care data, production configuration, C08 adoption, scheduling,
C20 F/I operational or numerical qualification and unrelated holds remain separate. Generated browser
and Chromium accessibility evidence does not establish physical-device, Firefox, screen-reader or
off-host recovery-file custody acceptance. Cleanup is limited to provably merged owned branches and
clean worktrees; original dirty checkpoints, required dependency consumers and failed/uncertain private
evidence remain preserved. No key destruction, archive rewriting or forced cleanup is authorized.
