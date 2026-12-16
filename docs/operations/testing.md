# Local testing and owner validation

This is the invocation guide for [Project Gandalf](../projects/project-gandalf.md). The project
tracker records delivery status: a command described as pending there is not a completed capability.
The executable local command manifest remains the source of truth for blocking checks.

## Choose the smallest meaningful check

| Goal | Invocation | Evidence and limits |
| --- | --- | --- |
| Discover commands | `npm run ci:all -- --help` | Read-only help; no provisioning or test acceptance |
| Focused Node behavior | `npm test -- tests/<file>.test.js` | Diagnostic pass/fail; no coverage threshold or full receipt; preserves earlier full reports |
| One gate stage | `npm run ci:<stage>` | Exact stage commands; diagnostic only, prerequisites and omitted stages disclosed |
| Bounded flake search | `npm run test:flake-hunt -- --runs=3 --seed=42 <test-files>` | Repeats selected files; any failure stays nonzero; never creates a full receipt |
| Inspect flake argv | `node scripts/detect-flaky-tests.js --dry-run <test-files>` | No runner spawned; explicit files, limits, config and seed shown |
| Inspect test hazards | `npm run check:test-hygiene -- <test-files>` | Full strict AST check of explicit files; no automatic code or test deletion |
| Controlled native cohort | `npm run delivery -- delivery ready --cohort native --scratch-parent /absolute/private/ssd-scratch` | Existing four-file native profile, exact public positive, Babel instrumentation and four-worker policy; diagnostic only |
| Controlled browser cohort | `npm run delivery -- delivery ready --cohort browser --scratch-parent /absolute/private/ssd-scratch` | Six first-paint/idle cases, frontend prerequisites and all four canonical visual commands; not the complete smoke corpus or a receipt |
| Complete local acceptance | `npm run ci:all` | Exact snapshot, all blocking commands including browser/visual, final integrity checks and reusable private receipt |
| Publish full CI | `node scripts/local-ci.js publish-status --pr NUMBER` | Verify a native receipt and publish `gaia/full-ci` on the pushed SHA |
| Force fresh complete run | `npm run ci:all -- --force` | Invalidates reuse, never bypasses a gate |
| Schema policy | `npm run check:schema-versions` | Static registry/window check; not live data migration or proof of complete retirement |
| Data version inventory | `npm run report:data-versions -- --help` | Discover read-only metadata options; never writes or emits care records |
| Portable receipt | `npm run export:portable-receipt -- --help` | Export options; requires exact reusable full-gate evidence, not a diagnostic pass |

Stages are `structure`, `lint`, `node`, `frontend`, `python`, `browser` and `visual`. The full
pipeline runs the structure/lint barrier before heavy workers. A failing barrier prevents starting
Node/frontend/Python workers; an already running command is allowed to settle and clean up normally.
Within-stage summaries still run each configured check. Full Jest runs use up to six workers and
schedule long process suites first, then order by decreasing file size and path. Focused and
instrumented diagnostics retain four workers. Reports liveness runs after Jest and both sibling
lanes settle, before browser work, so receipt gaps are measured in isolation.

The full browser stage runs smoke first (up to six isolated workers), then overlaps Arcadia,
Evergreen and Evergreen Owner with one worker each. Each journey has a separate `TMPDIR`, server,
fixture tree and `test-results/<command-id>` directory. A failure still finishes the browser
summary and prevents visual startup. The four visual commands then overlap with one worker each,
separate servers, fixture roots, `TMPDIR`, `test-results/<command-id>` outputs and independent
evidence capture.

Shared heavy-run admission belongs to the full, diagnostic and partial-stage coordinators, not the
selected Node executor. Use `npm run ci:node` or `npm run ci:all` for coordinated Node execution.
Bare full `npm test` remains an uncoordinated diagnostic execution and does not reserve shared disk
or establish a full-gate receipt. Snapshot construction alone neither acquires execution ownership
nor authorizes tests. Unknown cleanup retains coordination ownership; no automatic lease reclamation
or permission to remove another run's state is provided.

The optional [AE-02 developer queue](../features/agent-validation-admission.md) is probe-only;
it does not replace this native admission or require Dagu for contributors.

Named cohorts disclose source identity, complete selected case inventories, native report references,
policy settings and measured durations. Browser discovery and execution must agree; missing, extra,
skipped, malformed, retried or unknown selected cases refuse success. The configured worker maximum
is not an observed concurrency count: unknown observations remain explicit. Native cohorts require
their declared public positive to execute. The public reproduction command contains a scratch-parent
placeholder that must be replaced with a verified private SSD directory; an inner Node command is
not a standalone reproduction of the controlled snapshot boundary.

Resource inspection reports available blocks, inodes, nonrotational device observations, quota
visibility and competing-run uncertainty. Device metadata is not an I/O-throughput or future-latency
guarantee. Unknown quota is not unlimited quota, and inode estimates excluding Git metadata remain
lower bounds. Doctor never writes a calibration, lock, temporary directory or configuration. Explicit
bootstrap cannot run after a resource-admission refusal. A hard-killed owner may leave shared admission
unknown; no automatic recovery or permission to remove its state is implied.

## Prerequisites and scratch

Start with the [fresh Ubuntu delivery host runbook](delivery-fresh-host.md) or use a clean external
checkout with the [controlled toolset](../agent/validation-evidence.md#controlled-toolset-explicit-preparation-bounded-platform).
Preparation can download/install tools; checking never silently installs missing dependencies.
Ordinary checkout `node_modules` supports focused diagnosis, not full acceptance. Changing package,
lock or requirement inputs requires explicit toolset retirement/preparation; do not edit readiness
records or substitute borrowed dependencies. Use command-local `umask 0077` during explicit
preparation; group-writable npm payloads created under a permissive umask are rejected by the native
ownership checks. Retire incomplete preparation before retrying; never weaken those checks.

For checkout diagnostics, use `(umask 022; npm run ci:node)`. The Node stage checks the
permission mask and refuses group- or other-writable Husky bridge and delivery hook entry files
before starting tests. If the bridge was installed with wider permissions, reinstall checkout dependencies with
`(umask 022; npm ci)` first. This is separate from preparing the private toolset above.

Full acceptance requires the complete staged candidate and refuses unrelated untracked or unstaged
inputs. Preserve user work in its original checkout instead of stashing/resetting it to pass a gate.
Use `--scratch-parent /absolute/private/disk-backed-directory` when OS temp is too small. Never erase
another run's scratch/locks. Focused test output belongs to a unique run directory; retained old
coverage reports do not claim to cover subsequent edits. Only exact coordinator acceptance does.

## Flake evidence, not retry camouflage

Select explicit test files from one runner/config family. Jest uses literal paths and seeded
randomization; Vitest uses native shuffle; Playwright uses its corresponding suite config and native
repeats. No full-suite repeat is inferred from an empty selector. Use the printed seed to reproduce
a run; CLI help gives bounds. Native JSON reports identify cases separately so a failing neighbor
does not falsely mark all selected files flaky.

A pass/fail flip is only suspected nondeterminism, not proof of a product defect or permission to
ignore it. Compare source bytes, runner/config identity, environment and seed. Missing reports,
signals, infrastructure failures, skipped/interrupted cases and incomplete identities do not count
as comparable test failures. Python repeats without a case reporter are process-level diagnosis
only; they do not fabricate per-case flake evidence. Any failed attempt keeps the command nonzero.
Private ledgers must be bounded, owner-only and race-safe; unsafe persistence is an error, not a
silently discarded warning. No result grants gate reuse or automatic quarantine.

### Recurring full-gate failures

This is a coordinator practice, not an automated merge gate. On the first failure, preserve the run
and candidate identities and the failing case or command; classify it as a case failure or
infrastructure/unknown. Fix a confirmed product or safety regression on its first occurrence.
Scoped reproductions are diagnostic and do not erase a previous full-gate red result.

On the second distinct executed full-gate run with the same stable case, or a clearly related
command/infrastructure incident, among the last 30 executed full gates in this local shared Git
repository, the coordinator expects one deduplicated tracking item before requeueing affected work.
Use a private item if external posting is not authorized. Name an owner, record the previous
mitigation and evidence, and specify a differentiated hypothesis and action. Unaffected lanes may
continue. Another retry, similar timeout increase or snapshot refresh is not the default response.
For example, replace a timing-dependent wait with synchronization on the actual event and verify
it; merely increasing the timeout again is not a differentiated fix. If the failing case is unknown,
fix reporting or capture enough scoped command/infrastructure evidence rather than inventing a case.

Cross-commit recurrence alone proves neither flakiness nor a shared cause. Suspected nondeterminism
requires case-level pass/fail evidence with comparable matching candidate, toolset, configuration,
environment and seed. Count independent full-gate run IDs once: receipt reuse and targeted repeats
do not add runs. Missing, skipped, truncated or incompatible evidence is never green. If recurrence
follows a fix, reopen the same item and choose a new approach. Close manually only after a
demonstrable fix under relevant conditions and five normal comparable post-fix case passes; missing
or no-longer-retained evidence leaves the fix unproven. Command-only incidents require scoped
infrastructure proof, not fabricated test-case passes.

Use `npm run delivery -- gate status` and inspect `recurrence`. It reads the last 30 **retained
observations** from this host and Git repository, shared across linked worktrees. Older versions,
abruptly killed processes, and unavailable storage can leave gaps. `no-history` and `unavailable`
are not evidence of consistency. Jest case records use a repository-relative test file and a hashed
identity; confirm the case with scoped diagnostics before acting. Vitest, Playwright and pytest have
command-level history only. A missing case or evidence that aged out of the window cannot count
toward closure. The advisory never changes gate acceptance or automatically closes an item.
See the [recurrence project](../projects/project-ci-failure-recurrence.md) for verification evidence.

For a combined advisory, run `node scripts/inspect-flake-queue.js --checkout /absolute/root
--checkout /absolute/other-root` (up to 16 explicit checkout roots). Linked worktrees sharing
one Git common directory appear once with their requested aliases; independent histories stay
separate. Missing, inaccessible or corrupt scopes are unavailable, and no-history is not passing. The existing projection limits
each scope to 30 retained runs and 20 case and 20 repeated-command rows, with omissions disclosed;
command rows require repeated observations. Case flips use the existing same-binding classification.
This reads bounded local history only, does not scan for checkouts or change gate decisions, and
cannot recover missing, unrecorded or aged-out evidence.

`recurrence.nativeStartup` groups positively closed observations for the two reviewed native
closeout parent cases, independently of Jest case and command history. A repeated row requires two
different failed full-gate runs at the same observed startup boundary. The optional record is
cooperative same-user evidence, not proof of writer identity, common cause, a flake, or safe
re-entry. Missing reports, drift, witness saturation and unknown nested settlement cannot count.
`observedRuns` and `unavailableRuns` partition the entire retained full-gate window (`window.runCount`).
`unavailableRuns` is a coverage gap, not a failure count: it includes passing and aborted runs and
runs where Node never ran. Old v1 rows remain readable; recurrence code predating native rows
refuses a shared history containing them and does not overwrite it.

Only the separately admitted, opt-in `diagnostic-native-closeout-v2` failure qualifies: normal
exits (Jest 1, private wrapper 86, runner 1), not self-SIGKILL. Require a canonical typed failure
paired with a cooperative empty-child seal and actual runner registration and releases. Verify
held admission and exact snapshot source and dependencies before reading the bounded, same-owner
enum-only `nativeStartup` summary and retiring the snapshot. Do not read or retain raw output. Unknown
settlement, timeout, abort, drift, force or missing proof refuses readout. `observed` lists up to
two boundaries; `not-observed` requires both pinned cases to pass in a verified failed run.
Missing, unavailable and clean results are inconclusive. The advisory changes no verdict or
full-gate acceptance, grants no release or re-entry authority, and writes no history or receipt.

The default hygiene gate compares AST-token finding identities and occurrence counts with raw Git
blobs at `LOCAL_CI_COMPARISON_BASE` (or `origin/master` outside the coordinator). Unchanged legacy
findings are disclosed, not copied into a new baseline file; new duplicates or changed hazardous
conditions/bodies fail. A missing comparison base fails closed. Explicit files and `--all` receive
strict full checks, including conditional assertions inside loops. Default diagnostic-ledger storage
failure emits a sanitized warning and does not change the test verdict; an explicitly requested
unsafe ledger directory remains an error.

## Advisory browser impact and retained timings

```sh
node scripts/delivery.js change impact --base BASE_COMMIT --commit CANDIDATE_COMMIT
node scripts/delivery.js gate status
```

The impact report's optional `frontendAdvisory` maps a small reviewed set of frontend and test-contract
paths to existing smoke/visual journeys and focused commands. It uses the pinned commit diff, not
unstaged edits or a complete dependency graph. Shared CSS matches are deliberately broad; unmatched
paths and budget-limited output remain incomplete. Suggestions never execute commands, change gate
selection or waive the final gate. Smoke and visual suggestions retain their separate suite configs
and worker policies.

When retained evidence exists, gate status exposes historical `timings` from the last success and
failure slots, including five slowest command observations and paired command durations. Each slot's
`runWallDurationMs` is elapsed run time; `knownCommandDurationSumMs` adds known command observations
which can overlap in parallel. It is neither elapsed time nor CPU time. Missing durations stay null;
signals and skipped statuses stay visible. Deltas require complete matching candidate identities;
different/unknown candidates are not performance-regression evidence. Unsafe or inconsistent history
is unknown, not passing. This reads existing summaries only and changes no receipt, lock or run state.

## Bounded visual-failure diagnosis

Before changing a screenshot baseline, distinguish a real content/layout change from raster-origin
noise. Keep the failed artifact and replay the exact failing spec and viewport with the same prepared
browser, fonts, fixture data and font/animation settling procedure. For example:

```sh
npx --no-install playwright test --config=playwright.config.js \
  tests/visual/style-guide.spec.js --grep 'Reports' --workers=1
```

1. Replay the baseline revision's HTML/CSS in a separate disposable checkout or isolated fixture;
   never overwrite active source, point a preview at live data or infer old output from the new DOM.
   Record both revisions and the exact browser/configuration so environmental differences stay visible.
2. Compare the screenshot subject's content, computed styles, dimensions and relative descendant
   geometry. Also measure its absolute document origin (`getBoundingClientRect().y + scrollY`),
   including the fractional pixel component. Preceding examples can shift that origin without
   changing the subject; a differing origin alone is not proof that the screenshot failure is noise.
3. Only after reproducing the old baseline and establishing subject equivalence, consider the
   existing test-only [capture-origin helper](../../tests/helpers/style-guide-capture-origin.js).
   Supply the **measured old-source phase**, not a searched-for phase that happens to pass. Its
   style-guide-only, subpixel adjustment checks unchanged HTML, computed styles, dimensions and
   relative geometry. Restore it in `finally`; retain its before/after evidence. The existing
   [Reports capture](../../tests/visual/style-guide.spec.js) demonstrates this bounded procedure.
4. Rerun the affected captures and their behavioral assertions. A real product/layout change needs
   design review and an intentional baseline decision, not normalization. Do not add automatic
   alignment, mask/crop required content, relax tolerances, retry blindly or refresh unrelated goldens.

This procedure does not waive any canonical visual command or replace the final complete gate.

## Owner mirror and delivery

Gandalf's mirror milestone must establish a private, coherent, disposable snapshot before exposing
user-facing changes for acceptance. Production data/credentials must never be writable or active in
that process. Read-only media means filesystem-enforced read-only access, not a symlink. External AI,
mail, sensor writes and hardware controls remain disabled; authentication must still protect private
records. A preview must identify its exact source and snapshot and explain that edits are disposable.

`npm run preview:mirror -- --help` exposes the implemented lifecycle CLI, but source-isolation tests
alone do not establish operational approval: independent safety review and a real disposable preview
remain required. Do not improvise one by pointing a second server at live roots. Owner acceptance on the mirror is
required before production deployment of a user-facing slice. Exact local gates, independent review,
merge and existing operational holds still apply. Deploy once the acceptance chain is satisfied,
verify revision/health and retain rollback evidence. A healthy deployment is not owner acceptance.

## Publish full CI

1. Iterate with `git push` on feature branches. Structure and lint require checkout dependencies
   (`npm ci`) plus Ruff, yamllint, ShellCheck and Hadolint on PATH or in the prepared toolset.
   `--force-with-lease` still checks the actual remote old commit. Set `GAIA_PRE_PUSH_STRICT=1`
   to request full acceptance instead. Deletion-only pushes have no outgoing product tree.
2. Resolve review feedback, update the branch with current `origin/master` and push. Check queue
   status before fetching shared refs. Run `npm run ci:all` or submit through the installed queue
   and wait for clean completion. A passing queue result alone cannot authorize publication.
3. On the same host, boot and clean checkout, with the same design assertion, run
   `node scripts/local-ci.js publish-status --pr NUMBER` immediately before merge. It verifies the
   native ordered 44-command receipt, toolset, local and live base, ancestry, open upstream PR
   and pushed head before posting success. It never runs CI. On missing or expired proof, rerun
   full CI. On uncertain publication, inspect the SHA's statuses before retrying.
4. Require all three checks and an up-to-date branch. A different SHA needs a separate status
   even if its tree can reuse a receipt. If `master` advances, update, validate and publish again.
   GitHub can retain success for an old SHA beyond the local 24-hour lifetime. Reverify after delays.

Use trusted maintainer code and the system `gh` identity with upstream status-write access. Any
authorized status writer can assert this unbound context. Never expose credentials to fork code.
Review and isolate external contributions, then integrate approved changes on an upstream branch
and validate its new PR head. Direct fork publication is refused. Neither worker credentials nor
portable reports are publication authority.

For rollout, seed a verified optional success on the implementation PR before merging. Hold further
merges while the owner syncs the idle queue's `serviceCheckout` and verifies coordinator parity.
Then require `gaia/full-ci` with strict freshness in `Protect master` alongside the existing checks.
Verify effective rules and a blocked unvalidated PR. Preserve the previous ruleset for rollback;
restore strict local pushes before ever removing the required status.

## Hosted evidence

`public-pr.yml` runs advisory canonical pure-Node structure/lint/frontend checks on ephemeral
GitHub-hosted runners with read-only permissions, pinned SHAs, no secrets and no private packages.
`npm run ci:all` remains the sole complete pre-merge gate; `ci.yml` manually verifies receipts. An unsigned
owner-submitted report proves consistency only, not independent execution or signer authenticity.
Manual receipt verification in `ci.yml` must use a trusted verifier and treat candidate source as
data, never executable code. Private local boot/toolset-bound receipts remain distinct from portable reports. Never commit
private evidence, credentials, raw care records or a receipt that circularly changes its own tree.

Three SHA-pinned reusable community workflows from `mv2sa/.github` also operate under closed schemas
in `scripts/check-local-ci-parity.js`: `pr-intake.yml` runs metadata-only `pull_request_target`
(and `workflow_dispatch`) intake and is the sole serialized publisher of the fail-closed
`mv2sa/review-gate` commit status with zero secrets (permitted strictly by repository Actions policy
`28185`), while `issue-triage.yml` (`/triage`) and `pr-review.yml` (`/review`) run
maintainer-triggered read-only checks on `issue_comment` with explicit allowlisted AI-provider
secrets only (`OPENCODE_API_KEY`, `AZURE_API_KEY`, `AZURE_RESOURCE_NAME`, `OPENAI_API_KEY`) and
optional `vars.ISSUE_TRIAGE_MODELS` / `vars.PR_REVIEW_MODELS`. See
[label system and PR review workflow](../agent/label-workflow.md).
