---
project: "Resident Measurements"
description: "Manual, explicitly attributed resident length measurements with series-aware history and export."
status: complete
availability: "current"
availability_note: "Manual resident length measurements, attributed history and export remain implemented."
current: "3.12.2 deployed from 1cc612bd; history placeholder removed, packaged UI verified; format 2, healthy container, zero restarts."
next: "Maintain explicit history and entry classification contracts; execute the 3.12.2 keeper checks below after refreshing the app."
updated: "2026-10-27"
---

# Project Resident Measurements

Issue: #842. Feature PR #848 merged (`f349ba8b1f4e3743989a2a177112d7eafaad75f8`); production outcome
delivered in 3.9.0. Release evidence and issue closure are recorded by the closeout PR.
Portfolio reconciliation PR #847 (`c4982634`) preceded implementation; the owner authorized the
implementation, independent reviews, merges, internal release publication, and app-only deployment.

Contracts: [`docs/features/resident-lengths.md`](../features/resident-lengths.md), crosslinked from
[`resident-weights.md`](../features/resident-weights.md); data rules follow
[`docs/backup-restore-semantics.md`](../backup-restore-semantics.md); copy follows
[`docs/safety-confidence.md`](../safety-confidence.md).

## Outcome

Keepers record manual, explicitly attributed resident length measurements across distinct series
(Snout-Vent Length, Total Length, and keeper-defined custom measurements) through a unified
"Measurements" card action on the resident card. Measurements are tracked in append-only storage,
support exact-precision units (mm, cm, in), allow date-preserving and series-moving corrections,
provide metadata-honest series history and complete exports, and integrate seamlessly with generic
care backup/restore without health scoring, targets, or species inferences.

## Locked decisions

1. **Storage parity and isolation:** Lengths use separate care files alongside weights:
   `care/resident-lengths.jsonl` (v1 `type: "resident_length"`) and
   `care/resident-length-preferences.json` (v1 `{"version":1,"residents":{"<id>":{"unit":"mm"}}}`).
   Lengths have no target, scoring, body condition index, norms, or health verdict.
2. **Strict API and scope contracts:** Every endpoint requires explicit `terrarium` and `resident_id`
   parameters. No default enclosure or alias fallback. Occupancy requires the measurement's civil date
   in the installation timezone to intersect the resident's occupancy interval (start inclusive, end
   exclusive).
3. **Exact decimal arithmetic:** `source_value` preserves entered precision (at most 12 integral and
   6 fractional digits). Canonical `millimetres` is computed using BigInt integer arithmetic, never
   JavaScript floating point (`Number`).
4. **Series identity and label normalization:** Measurements require `measurement_type` (`svl`,
   `total`, `other`). Standard types enforce `measurement_label: null`. Custom types require a 1–40
   character NFC-normalized label with single ASCII spaces. Reserved terms (`svl`, `total`,
   `total length`, `snout-vent length`) and colliding lowercase labels on active leaves return 400/409.
   Series identity is `svl`, `total`, or `other:<label>` (case-preserving). Read validation is
   strictly structural (1–40 characters, no C0/C1 controls) to prevent Unicode engine drift.
5. **Metadata-only default history:** Querying `/api/resident-lengths` without `series` returns metadata
   and the complete available series list without auto-selecting `svl` or the first series (`items: []`,
   `total: 0`, `bounds: null`). Pagination (`offset`) and date lookups require an explicit `series`.
6. **Complete export:** Export includes all series and records for the resident. CSV output escapes
   formula prefixes (`=`, `+`, `-`, `@`, tab, CR) across all textual columns, including labels and notes.
7. **Generic care backup adapter:** A single adapter handles all four care files under the terrarium
   baseline mutation lock. Runtime parsers and projections are shared with restore preview and apply.
   Orphan residents fail closed with 409 `RESTORE_LENGTH_INVALID`.
8. **Durable snapshot fences:** Preserves `retained_weight_snapshot`, adds `retained_length_snapshot`,
   and enforces path-keyed immutable `careFileSnapshots` in upload-once jobs. Length files are exempt
   from legacy path corrections. Old restore jobs without length preimages fail closed if length files
   are present.
9. **Rollback compatibility:** Gaia 3.8.1 archives length files as generic bytes. Downgrade restores
   lack new fences, requiring pending restore jobs to be aborted before downgrading and restores avoided
   until rolling forward.
10. **Data Report and Demo parity:** Data Report includes a resident lengths checkbox and section with
    exact entered and canonical values and amendment status. Arcadia demo includes deterministic
    synthetic fixtures.
11. **Unified Measurements dialog:** Resident card provides a unified "Measurements" action with
    Weight (default) and Length (manual) tabs. Series selection avoids mixing distinct custom labels on
    the same chart. The length type selector is initially blank without species inference.

## Milestone ledger

| Milestone | Scope | Depends on | Status |
| --- | --- | --- | --- |
| RM-00 | Contract & architecture documentation: feature contract, tracker, crosslink. Docs only. | — | Done (#842) |
| RM-01 | Integrated implementation (one vertical PR): backend API, series projection, BigInt mm conversion, generic care backup adapter, snapshot fences, Data Report section, synthetic demo fixtures, tabbed Measurements UI. | RM-00 | Merged (#848) |
| RM-02 | Review, verification & quality gates: backend, restore, security, and UI reviews; full test suite, regression ratchets, documentation and bundle checks. | RM-01 | Done (reviews approved, full 39-command gate passed, prepush receipt accepted) |
| RM-03 | Merge, release, deployment & closure: PR merge to master, branch cleanup, deploy, live verification, close #842. | RM-02 | Delivered — 3.9.0 deployed and verified; closeout PR records release evidence and closes #842 |
| RM-04 | Keeper-requested chart connections: straight chronological segments for both dimensions; isolated Length series, exact tooltips and unchanged data; reviewed patch release and deployment. | RM-03 | Delivered — #851 merged, 3.9.1 published and deployed; image-rendering and live read-only checks pass |
| RM-05 | Issue #853 Total history default: query with explicit `series=total` on selection, honest empty state when no measurements exist, no SVL fallback, Weight tab default, blank entry type selector, backend omitted-series metadata contract unchanged. | RM-04 | Delivered — #855 merged (`32c82017`), 3.9.2 published and deployed; Total Length positive asset proof and live read-only checks pass |
| RM-06 | Issue #858 followup history placeholder removal: no blank history option, default Total with honest empty state (no fallback), entry type blank, backend metadata preserved. | RM-05 | Delivered — PR #891 merged (`1cc612bd`), 3.12.2 published and deployed; published asset proof and live read-only checks pass |

## Acceptance checks (from #842)

1. **API Parity & Exact Precision:** `/api/resident-lengths` records, replays, corrects, and exports
   measurements in mm, cm, and in with exact BigInt millimetres conversion; duplicate UUID replay succeeds
   with 200, while payload or stale epoch mutations return 409.
2. **Series Isolation & Conflict Safety:** SVL, Total, and custom Other measurements project into distinct
   series. Standard labels remain null; custom labels enforce NFC normalization and single ASCII spaces;
   reserved and colliding lowercase labels fail closed.
3. **Metadata-Honest History:** History queries without `series` return empty items and bounds while
   enumerating all available series; queries with `series` paginate within that series and return full
   amendment chains for page leaves.
4. **Care Backup & Restore Integrity:** Generic care adapter backs up and restores both care kinds under
   the baseline lock; orphan residents, missing preimages, and post-preview append races fail closed;
   length files are exempt from legacy path rewriting.
5. **Report & Demo Fixtures:** Data Report includes the lengths section by default with exact values and
   chain status; Arcadia demo seeds realistic multi-series length data.
6. **Unified UI & Zero Inference:** Measurements dialog opens Weight by default with Length on an explicit
   tab; length series are isolated on graphs; type selection starts blank with no species inference.

## Evidence commands

- Docs & Index: `node scripts/check-project-docs.js --write`, `node scripts/check-project-docs.js`, `node scripts/check-docs-size.js`, `npx markdownlint-cli2 docs/projects/project-resident-measurements.md docs/features/resident-lengths.md docs/features/resident-weights.md`.
- Backend & Restore: `npm test` with focused unit, projection, backup/restore, and concurrency tests.
- UI & Integration: `npm run test:smoke`, `npm run test:visual`, `npm run check:bundle`, `npm run check:design`.
- CI Suite: `npm run ci:all`.

## Delivery evidence

The checkpoints below retain chronological preparation evidence. Earlier pending statements describe
their checkpoint, not the final state; the completed release and live checks are recorded below.

- **Contract phase (RM-00):** Issue #842 opened. Contract frozen and documented in
  [`docs/features/resident-lengths.md`](../features/resident-lengths.md) and crosslinked from
  [`resident-weights.md`](../features/resident-weights.md). Tracker registered in `docs/projects/README.md`.
   Implementation planned as a single integrated vertical PR (RM-01).

- **Focused implementation evidence (not release acceptance):** the integration owner reran 323 core
  tests with 100% coverage on the 13 owned modules, 150 care/restore/report/demo tests with 100%
  coverage on the three new adapters, 200 frontend tests, 32 composed browser journeys, and 16
  visual tests. Build, design, bundle, lint, architecture and complexity checks passed. Independent
  review, the old-image public restore rehearsal, and the complete integrated gate remain pending.
- **Required gate repair:** inherited hosted CI failed two unchanged five-second demo-provisioning
  budgets. A bounded timezone-parts cache preserves workspace bytes and DST semantics without
  changing budgets, fixture density or worker policy. Production code is independently reviewed;
  stronger absolute-DST and conversion-call regression tests are being added before final acceptance.

- **Review and compatibility checks:** independent visual and interaction reviews approved the
  familiar layout and the cancelled-date preservation fix. The revised performance tests and
  timezone cache also received approval. An actual 3.8.1-produced synthetic archive passed both
  new synchronous and upload-once public restore flows: all four care files were byte-identical,
  cross-series amendments and exports reconstructed, and a scratch append preserved earlier bytes.
  Source-digest checks bind that rehearsal; it will be repeated after filesystem hardening.
- **Security and integration reviews approved:** descriptor-anchored care I/O, fresh registry scope
  after recovery, and literal report rendering passed independent re-review. The integration owner
  reran 345 care/security tests with 100% coverage on anchor/storage/backup, 250 stable boundary
  regressions, and 194 domain/restore regressions. Last-check limits are explicit in the feature
  contract. The final full gate, merged-SHA CI and deployment are not claimed complete.
- **Static checks:** all new files are staged; JS and Markdown lint, size, dead code (zero findings),
  architecture, complexity, server wiring, project index, docs-size and whitespace checks pass.
  The report parser regression uses the declared Markdown lint CLI and token probes with negative
  controls; no dependency, threshold, worker policy or baseline was weakened.
- **Measured artifacts:** main entry 464,169 bytes, shared lazy controller 43,824 bytes, and CSS
  141,674 bytes. Reviewed KiB ceilings of 510,976 JS and 156,672 CSS restore at least 10%
  measured-relative headroom; no dependency, required state, test or accessibility check was removed.
- **Full 39-command STRICT gate verification (RM-02 complete):** The complete 39-command strict gate passed
  across all commands and stages, and the pre-push receipt was accepted. Independent security, architecture,
  visual, and interaction reviews approved the changes. An actual 3.8.1-produced archive passed the new
  synchronous and upload-once public restore flows with four care files byte-identical; cross-series
  amendments/exports and scratch append-prefix preservation were verified. Final gate proof:
  - 498 backend suites (9,509 tests passed; backend 100% and the separate expanded coverage policy passed),
  - 157 frontend test files (2,133 tests passed),
  - 825 sensor tests and 33 vision Python tests passed,
  - Browser journeys: 164 standard smoke, 2 Arcadia, 12 Evergreen, 7 Owner passed,
  - Visual regression suites: 57 standard, 2 Arcadia, 13 Evergreen passed.
- **Historical failed passes retained (not waivers):**
  - Unlisted transitive parser resolution replaced with declared markdownlint CLI AST negative controls;
  - Local DOM action helper renamed to avoid fake context registrations;
  - Native filesystem fixture constants and leaf EOF stat tests corrected without weaker assertions;
  - Workspace-bound demo length IDs normalized;
  - 8 unchanged style guide captures normalized subpixel normal flow with geometry guard (<1px), with
    original baseline PNGs, tolerances, and actual UI unchanged.
- **Feature PR #848 merge (RM-03 in progress):**
  Feature PR #848 was merged on 2026-10-02 into master as `f349ba8b1f4e3743989a2a177112d7eafaad75f8` from
  source gated candidate `2d3a1f91c2510468d049465b001b2d6453f75167` (tree `895bebef13aa7ac9a64d0b88e10a8985cd837226`).
  The parent integration owner verified the merged tree is identical. The old feature checkout was removed
  after merge.
- **Hosted CI verification on merged master:**
  Hosted CI workflow run [37026646017](https://github.com/mv2sa/terrarium-tracker/actions/runs/37026646017)
  on the merged commit `f349ba8b1f4e3743989a2a177112d7eafaad75f8` completed with full success on attempt 2.
  Attempt 1 passed Node, docs, Python, and standard visual suites; a single transient network failure
  (Arcadia desktop synthetic media GET read `ECONNRESET`) was verified locally with
  `CI=1 npm run test:arcadia:visual -- --workers=1` (2/2 passed in 12.4 seconds),
  after which an unchanged rerun of only the failed visual job passed all 3 visual targets cleanly. No source
  code changes or waivers were introduced, and the inherited demo-provisioning budget failures remained resolved.
- **Local release reservation (version 3.9.0):**
  The parent integration owner ran the release CLI dry run, proving that version 3.9.0 tags were missing from
  both GitHub Container Registry namespaces (`ghcr.io/mv2sa/gaia-terrarium-tracker` and `ghcr.io/mv2sa/terrarium-tracker`), confirming registry
  readiness without credential failure. Applying `--apply` appended exactly one valid reservation record to
  `release-ledger.jsonl` (`version: "3.9.0"`, `revision: "f349ba8b1f4e3743989a2a177112d7eafaad75f8"`,
  `reserved_at: "2026-10-02T16:00:30.391Z"`, `reserved_by: "mv2sa"`), preserving all prior bytes verbatim.
  Control-plane separation is enforced: the multi-arch container image build pinned the immutable source
  revision `f349ba8b` using clean committed reservation HEAD `a3a90d31`, ensuring subsequent documentation closeouts
  never rebuild the image. No additional approval gate is required; multi-arch publication and app-only container
  deployment are already owner-authorized following mandatory dry-run and verification checks.
- **Pre-deployment snapshot (superseded by the 3.9.0 delivery below):**
  At this checkpoint production deployment had not yet executed. Live production remained on Gaia 3.8.1
  (`sha256:a13afd6dd1480fb75f1943aa351cc85bb00a0aeda8e8a3f190c51a01553b2ee1`, revision `9cf4c28e81d1052a1208262a776b63dffe095625`,
  format 2, healthy, 0 restarts, uid 10001). Read-only preflight verified 0 active or pending restore jobs
  (no mutation lock). No fabricated 3.9.0 published image digests, health status, or deployment timestamps are
  recorded at that checkpoint. Project status remained `active` until multi-arch image publication and app-only
  container deployment completed and live health was verified.
- **Rollback and downgrade operational guidance:**
  Gaia 3.8.1 treats length files as opaque raw bytes. Because 3.8.1 lacks length snapshot fences and
  generic care restore adapters, any pending restore jobs must be aborted before downgrading, and
  restore operations while running 3.8.1 with length files must be avoided until rolling forward.
  Importing a 3.8.1-produced archive on the new reader is separately verified. This warning must be
  carried forward into release publication notes and the closeout PR.

## 3.9.0 release and production delivery

- The non-publishing OCI build passed for `linux/amd64` and `linux/arm64`, including image version,
  source revision, format-2 metadata, retained image-tool imports, SBOM and provenance. The source
  checkout was detached at `f349ba8b`; disposable output and worktree were cleaned up.
- Published and independently verified in both `ghcr.io/mv2sa/terrarium-tracker` and
  `ghcr.io/mv2sa/gaia-terrarium-tracker`:
  - Index: `sha256:d64c671cfe063e6adcda487a191ebdd0f08513934215d7425a767685b4b8c670`.
  - amd64: `sha256:e3c073114e4f1274d0910bce7d472e58a5bc5125ffe6b71c15cad0eb834d5207`.
  - arm64: `sha256:798cd30e86e184276494de1737072cd010ee20dde268868028f05ba5395d7444`.
  The native pulled image reports 3.9.0, revision `f349ba8b`, user `10001:10001` and format 2.
- The integration owner inspected and repeated the actual packaged-image smoke in a network-none,
  read-only, UID/GID-10001 container with private tmpfs and no host-data mounts. Actual lifecycle,
  router and storage modules passed metadata-only history, exact inch-to-mm conversion, independent
  same-day series, replay/conflict, cross-series amendments, complete exports, literal report text,
  preferences/Weight byte isolation, opaque prefix preservation and all four care files in both
  backup implementations. This proves the trusted local-mode packaged boundary, not production
  account authentication or hardware operation.
- Deployed app-only on 2026-10-02; container started at `2026-10-02T16:26:10.302107927Z`. Only
  `TERRARIUM_IMAGE_REF` changed in the mode-0600 configuration; all other bytes were verified
  unchanged. The explicit base/internal Compose pair and `--no-build app` were used. No Pi/hardware
  restart, data migration, signing-key operation, or paused-feature activation was performed.
- Live read-only checks pass: healthy container, zero restarts, UID `10001:10001`, `/api/version`
  200 with 3.9.0/source `f349ba8b`/format 2, unauthenticated Weight and Length routes 401, and the
  protected root redirects to login. Both packaged report controls are present. No live keeper
  session or real care-record mutation was used; authenticated keeper UI behavior is supported by
  composed synthetic browser tests and remains available for the keeper's own test.
- Restore staging had zero jobs and no lock before and after deployment. Software rollback is the
  independently verified 3.8.1 index
  `sha256:a13afd6dd1480fb75f1943aa351cc85bb00a0aeda8e8a3f190c51a01553b2ee1` in both namespaces.
  This is distinct from the dual-name verifier's same-version namespace fallback. Apply the
  downgrade restore warning above before any rollback.

### Keeper test steps

1. In Demo, open a resident's **Measurements**; Weight should open first and behave as before.
2. Switch to **Length**, choose the measurement type explicitly, and record a synthetic value in
   `mm`, `cm`, or `in`. Other labels keep separate history; reopening starts on Weight again.
3. Edit a recorded length, make a correction, and inspect original entry/amendments. Change its
   draft date, try another recorded date, and choose **Keep editing** to verify the draft date stays.
4. Change the display unit, export JSON/CSV, and include Resident lengths in Data Report. Source
   values stay exact, corrections remain auditable, and no length health assessment is shown.

## Keeper-requested chart correction (RM-04)

The keeper reported that measurement graphs show markers without a connecting line and approved
straight segments for both Weight and Length. This supersedes the earlier point-only presentation
decision, not any storage, API, correction, target or series-isolation contract. No new visible
disclaimer, help paragraph or warning is part of the change.

The chart-only projection will order effective observations chronologically, preserve marker and
tooltip identity, and connect only the selected Length series. Empty charts, single-point charts,
unit precision, optional Weight targets, accessible values, edit history and persisted data remain
unchanged. Irregular dates do not imply missing manual measurements; no dates or points are invented.
Known gaps are not spanned, and no smoothing or extrapolation is introduced.

The pre-change baseline on `a6de92ca` passes the three affected presentation suites (13 tests).
Final branch/merged CI for the earlier provisioning repair passed in run 37057518870 (attempt 2);
the exact five-second budget and worker policy remain unchanged. The live pre-change image is still
3.9.0/source `f349ba8b`, format 2, healthy with zero restarts.

Implementation and visual reviews approved the change. The integration owner independently repeated
160 frontend tests, 25 composed browser cases and 12 visual cases. Real Chart.js stroke-pixel
differences verify visible segments separately from grid/target pixels, including corrected and
converted values. Date sorting and tooltips use one copied projection; source arrays, lists and
record history remain untouched. Six single-point captures establish dot-only behavior.
The integration owner verified 31 changed existing baselines and 31 byte-identical existing baselines,
all with unchanged dimensions, plus six new single-point PNGs in the two owned snapshot directories.

Build output measures 464,169 bytes for the main JS entry, 43,941 bytes for the shared Measurements
controller and 141,786 bytes for CSS; existing budgets pass without modification. Size, dead code
(zero findings), complexity, architecture, design, HTML/CSS/Markdown lint, rename inventory and
project-doc checks pass. The isolated old-image negative control shows no connection strokes in
3.9.0 at all three viewports; the corresponding published-patch positive control was still owed
at this preparation checkpoint and is recorded in the final delivery evidence below.
The exact full 39-command gate passed on candidate `b5d0551a835930f1cd67fa9244cb284b480c7847`,
tree `725429bad282d99b3e01e9a5f22dd3f64138f2f0`; pre-push accepted the receipt. Browser/visual
acceptance includes 167 standard smoke cases, 2 Arcadia, 12 Evergreen, 7 Owner, and 57/2/13 visual
cases respectively. PR #851 merged as `09255a9de4a1a46139a0d8f5c705693f2123000d` with that same tree.
Merged CI run 37088683297 passed all four jobs on attempt 1 at that source revision. A release-CLI
dry run confirmed both 3.9.1 tags were available; applying the reservation appended exactly one row
at `2026-10-03T02:35:40.522Z`, by `mv2sa`, preserving every prior ledger byte. The reserved revision
is `09255a9de4a1a46139a0d8f5c705693f2123000d`; builds must use that source, not later metadata commits.
At the reservation checkpoint publication, deployment and the published-image positive proof were
not yet complete. Feature branch/worktree cleanup was complete; live 3.9.0 was still unchanged.

### 3.9.1 publication and deployment

- Source-bound reservation commit `de993d9e` prepared a clean detached build at `09255a9d`.
  Non-publishing OCI verification passed for amd64 and arm64, including version/revision/format-2
  metadata, retained image-tool imports, SBOM and provenance. Disposable output was cleaned up.
- Both GHCR names listed above were published and independently verified with the same index:
  - Index: `sha256:c92edca6c144ee11248717718b56633e55abc2397ff381d104f1ad5fe5f9057b`.
  - amd64: `sha256:808f20d152df657b6d69886b41a1e5f7fdee858bd79ebe31335a8e64ea36f885`.
  - arm64: `sha256:e173f75dff1d0813cbe7f15317a1c326d3479816534e2030689d697b9795b10d`.
- The integration owner independently executed the positive rendering proof against browser assets
  extracted from that actual image, not the checkout. The real local Chart.js runtime passed
  straight connection strokes, exact chronological coordinates and tooltip identity, retained
  markers, source-array immutability, selected-series isolation and dot-only single-point behavior
  at 1280px, 390px and 320px. Nine captures were retained. No line-related disclaimer was added.
  These are isolated synthetic browser DTOs, not production authentication or live care writes;
  the composed real-API journeys provide the separate API-boundary evidence.
- App-only deployment started the container at `2026-10-03T02:40:06.368083577Z`, using the explicit
  base/internal Compose pair and `--no-build app`. Only `TERRARIUM_IMAGE_REF` changed; all other
  configuration bytes and mode 0600 were verified unchanged. No hardware restart, data migration,
  signing-key operation or paused-project activation occurred.
- Live checks pass: healthy container, zero restarts, UID/GID `10001:10001`, `/api/version` 200
  with 3.9.1/source `09255a9d`/format 2, protected root redirects to login, Weight and Length reject
  anonymous requests with 401. The deployed renderer's SHA-256 matches the gated source exactly.
  No authenticated live keeper session or real care-record mutation was used for verification.
- Restore staging has zero jobs and no lock before and after deployment. Software rollback is
  verified 3.9.0 index `sha256:d64c671cfe063e6adcda487a191ebdd0f08513934215d7425a767685b4b8c670`
  in both namespaces; this is distinct from the same-version namespace fallback. App-data format
  remains 2, and no measurement ledger or API format changed.

### Chart keeper checks

Refresh the app; use Demo for synthetic test entries. Open Measurements and check two or more
Weight readings connect chronologically through visible markers. Switch to Length and select a
type: its readings connect, while different types/Other labels stay separate. A one-reading series
remains a dot. Change display units and hover/tap points to verify matching dates/values; correct an
entry to verify the line follows the effective value while the original remains in history. Check
desktop/mobile layout and existing Weight targets; there is no new disclaimer to dismiss.

## Bounded follow-up items

### Post-closeout CI headroom repair

At that checkpoint the deployed 3.9.0 image remained source `f349ba8b`, unchanged. Final metadata merge CI
repeated the existing five-second Arcadia provisioning failure (5,473 and 5,689 ms) while the
other 9,508 backend tests and the docs/Python/visual jobs passed. No further blind retries or
budget, worker-policy, fixture-density, coverage or timing-test changes were used.

Profiling identified redundant timezone conversion of generated sensor rows and repeated hot
built-in lookups in Jest's sandbox. The bounded repair privately memoizes a verified offset in a
row-keyed WeakMap, reused only with exact timestamp and timezone identity after normal validation.
Cloned or edited scenarios take the existing conversion path. Pure conversion functions are
bound once; Date construction and fake-clock instances stay global. No serialized row fields,
resident data, care storage, or service contracts change.

Independent architecture review approved the repair; the integration owner verified 389 focused
tests with 100% coverage on all three changed modules, including stale-memo, DST-gap/overlap,
structured-clone, additive-field and post-import fake-timer cases. Fresh-process original/patch
comparison matched all 422 fixture files and photo mtimes across UTC, Tokyo and genuinely unset
TZ for three DST anchors and a rolling scenario. Only the randomly generated lifecycle metadata
file was excluded; sensor-row counts match exactly, including documented nonexistent-time omissions.
Four cold instrumented processes restricted to two CPUs measured 1,798–1,841 ms before and
1,075–1,392 ms after, timing the whole build/provision path. This is local proxy evidence, not
proof of GitHub runner timing. Full local acceptance, branch CI 37053996752 and merged-master
CI 37057518870 passed; the latter passed on attempt 2 after one unchanged Weight smoke retry.
The byte-identical performance repair was held for the next normal release without republishing or
restarting 3.9.0. It is included in the verified 3.9.1 delivery recorded above.

The following durable follow-up items are recorded for post-release tracking (no implementation in RM-03):

1. **Inherited Weight Data Report superseded-original status flaw:** In `residentWeightsMarkdown`, original records in an
   amendment chain can display an inaccurate status label when superseded. Tracked for a targeted report
   refinement without touching the current measurement release.
2. **Generic restore OUTPUT path FD anchoring boundary:** While runtime file descriptor anchoring was verified
   and independently reviewed for care files under the terrarium mutation lock, the generic restore output path operates at a
   separate architectural boundary not covered by the runtime FD review. Tracked for future restore hardening.
3. **Other label display prefix clarity:** In custom length series (`other:<label>`), evaluate prefix display
   formatting across series selectors and chart legends to improve keeper clarity (nonblocking UX polish).
4. **Isolated Python thumbnail worker environment isolation:** The thumbnail worker runs with `python3 -I`
   (isolated mode), which ignores `PYTHONDONTWRITEBYTECODE` and similar environment flags while using a fresh
   private toolset. The PIL prewarm procedural mitigation is verified for isolated local gate toolsets, not production, and is not a guard
   waiver; bytecode generation isolation under `-I` should be reviewed in a future toolset pass.

## Total Length history default (RM-05, Issue #853)

Issue: #853. Feature PR #855 merged (`32c82017e0b736c5bcd05347d1fa8fff5e7cf576`) from source candidate
`43102ac9da473e481538fd205677c5ff80ecacf2` (tree `d8ee45c674c8a722a615f30fb3522fffcaa4c4a5`); issue #853
was automatically closed upon merge.

### Scope and locked decisions

1. **Explicit Total Length history query:** Length tab selection queries `/api/resident-lengths` with
   explicit `series=total` rather than omitting `series` or defaulting to `svl`.
2. **Honest empty state:** If no Total Length measurements exist for the resident, display an honest
   empty state (`items: []`). No silent fallback or auto-switching to Snout-Vent Length (`svl`).
3. **Weight default preserved:** Opening the unified Measurements dialog continues to default to the
   Weight tab; Length remains an explicit tab switch.
4. **Blank entry type preserved:** In the measurement entry form, the measurement type selector starts
   blank without species-based auto-selection or inference.
5. **Backend contract unchanged:** The backend `/api/resident-lengths` contract remains metadata-only
   when `series` is omitted; backend series isolation and validation rules are untouched.
6. **Release reservation (3.9.2):** Version 3.9.2 was reserved using the official release CLI at
   `2026-10-03T06:52:02.238Z` from source revision `32c82017e0b736c5bcd05347d1fa8fff5e7cf576` by `mv2sa`
   following collision checks across both GHCR and origin git tags. Production builds must pin source `32c82017`.

### Verification and delivery evidence

- Gate 2 Oracle and observer reviews approved the candidate implementation.
- Parent executed 53 focused frontend unit tests, 10 actual-API browser journeys, and 3 Length visual
  cases without update mode. Three initial-empty baselines changed intentionally and three populated
  Total Length baselines were added; all 30 other Length baselines remained byte-identical.
- Full frontend coverage passed across 164 files and 2,269 tests: 94.87% statements, 87.29% branches,
  96.53% functions, and 98.09% lines. Existing thresholds, visual tolerances, and baselines remained intact.
- Full 39-command strict gate accepted: receipt run `2ca589e4-c4fa-415c-8dfd-4f057be3d8b8` passed 39/39
  commands (wall time 774.399s). All browser journeys (171 standard smoke, 2 Arcadia, 12 Evergreen, 7 Owner)
  and visual cases (57 standard, 2 Arcadia, 13 Evergreen) passed. An initial gate failure on an unclassified
  new CI URL was resolved by recording the precise expected count in `evergreen-rename-manifest.js` without
  loosening rules.
- Parent receipt was reused for normal pre-push; source branch and worktree were cleaned up with ancestor proof;
  primary checkout is clean on master `32c82017`.
- Hosted CI workflow run [37104130698](https://github.com/mv2sa/terrarium-tracker/actions/runs/37104130698)
  passed all four jobs on attempt 1 at merged source `32c82017` (verified by parent via GitHub API).
- Version 3.9.2 reservation PR #856 (`3dc7fe91c30f237870a5409a6a26cc46caf6cecd`) merged as
  `71e38896f8ecfa88a61e9bdb032a1a2d1dddae66` (tree `b1465dfdab4d0954cc180e072ff0b65b1c70c79e`). Gate 39 run
  `d57eaf67-dd4d-4e4b-bf53-f30912a048eb` passed 39/39 in 776.596s, receipt reused; raw 14,418 ledger bytes
  preserved with exactly one source `32c82017` row appended. Reservation metadata CI 37106151455 remains under
  parent bounded watch (published code source `32c82017` CI passed).

### 3.9.2 publication and deployment

- Local OCI runtime rehearsal passed for `linux/amd64` and `linux/arm64`: embedded source `32c82017`,
  format-2 metadata, SBOM, provenance, successful codec imports, and non-publishing disposal.
- Dual-namespace OCI publication verified in both `ghcr.io/mv2sa/terrarium-tracker` and
  `ghcr.io/mv2sa/gaia-terrarium-tracker`:
  - Index: `sha256:f302fc40d2bd4da7b728c30d16e2f4c69ebaad9540cb727cbb657e7c21c25bf9`
  - amd64: `sha256:3b92673042e1da24b764f169dc206df9153c09b97b97eeebaa66c1144a429329`
  - arm64: `sha256:77bc477ec057d3fee8ad5c89d0c608e2b4b1d797b1acdd698d4d66107fcdc366`
  Native pulled image reports version 3.9.2, revision `32c82017`, user `10001:10001`, and format 2.
- Same-version namespace fallback target is `sha256:f302fc40d2bd4da7b728c30d16e2f4c69ebaad9540cb727cbb657e7c21c25bf9`
  in both namespaces (distinct from software rollback). Software rollback remains verified 3.9.1 index
  `sha256:c92edca6c144ee11248717718b56633e55abc2397ff381d104f1ad5fe5f9057b` in both namespaces (source `09255a9d`).
- Actual published asset proof: parent executed positive new Total Length proof at 1280px, 390px, and 320px
  in 4,843ms: Weight opens first; Length requests and selects Total; entry type stays blank; Total,
  SVL and named Other histories each display only their own canonical record. Missing Total stays
  empty without falling back, and no mutation is requested. The old 3.9.1 image left history unselected;
  expecting Total against it correctly failed. These checks use synthetic DTOs and actual packaged
  frontend assets, not authenticated production data or a production backend journey.
- Pre-deploy backup on 3.9.1: standard v1 export before deploy: 578 files, 255,515,865 bytes, SHA
  `19320cc7700268f0102cd3a1f12dd9b69fd0887868da3e5cc382a52d771db57e`, per-entry manifest checksums verified,
  protected auth state excluded (v1 candidate + blank lossy semantics kept qualified, not full host restore proof).
- Backup database authority before V10 online: 155,496,448 bytes, SHA `fcd11837718ecd8a18551e88aad5ef2f927a58cc8371f7ff52b9fc5c6b1ec7f4`,
  integrity ok FK 0; post online: same bytes, SHA `124ce1457dabe454d609e38c9d4f26ad7eb8bb6ad821c957ae1dda0181b1688a`
  (ongoing live ingest so SHA difference expected, no equal-byte claim). Private backup receipts mode 0600/0700
  retained without host paths or raw secrets in Git.
- Restore staging had zero jobs and no lock before and after deployment. Pre Phase E read-only audit:
  schema V10, integrity ok, healthy, 0 restarts, parity true, 0 unresolved, MTU <= 1280.
- Measured clean stop Exit 0, OOM false, runtime shutdown drained at `2026-10-03T07:33:04.484Z`, no forced shutdown.
- Parent environment preparation: initially missing dotenv failed before configuration write but shell stop
  remained clean; immediate correction using builtin Node parseEnv with only REF diff, atomic regular mode 0600
  fsynced rollback config; no dependency change or unrelated env toggle. Compose binding updated from
  `c0c71fb694ec005ce7fc5b8f6fb1640d36e5da0e763643ae004b37542513e96d` to
  `1dea910b9cf89b58f4f18732e5ac092e652e888725b4d02c1f00db668252af4f` using explicit base/internal pair.
- App-only `up -d --no-build --wait --wait-timeout 120 app`: healthy, UID `10001:10001`, 0 restarts,
  version 3.9.2, source `32c82017`, format 2.
- Post-deployment read-only audit (Phase E): OK, parity true, 0 unresolved, V10 integrity ok FK 0, MTU <= 1280.
  No Pi software update or restart, schema migration, paused-feature activation, auth or sensor assignment
  change. Restore jobs 0, no lock.
  Post-probes: unauthenticated root redirects 302 to login, `/api/weight` returns 401, `/api/length` returns 401,
  `/api/version` returns 200 with 3.9.2/source `32c82017`/format 2.
- Parent deployment receipt timestamp: `2026-10-03T07:34:09.003Z`, exact new digest `f302fc40d2bd4da7b728c30d16e2f4c69ebaad9540cb727cbb657e7c21c25bf9`,
  all unrelated flags and configuration preserved.

### 3.9.2 keeper test steps

After refreshing the app (hard refresh if a browser has cached modules):

1. Open a resident's **Measurements**. It should still start on **Weight**.
2. Activate **Length**. **Total Length** should already be selected in history.
3. If no Total Length measurements exist, expect **No Total Length measurements recorded yet.**
   SVL or Other measurements must not appear in that Total Length history.
4. Select SVL, then an Other label if available. Each history should remain separate.
5. The entry's measurement type should remain blank until you choose it. Opening history must not
   classify or save any new record. Do not create a test animal-care record just to check this.
6. If convenient, inspect Settings navigation, terrarium switching, caretaker modal focus and
   timelapse filter controls without submitting changes; their behavior should be unchanged.

## History placeholder removal (RM-06, Issue #858)

Issue: #858. Followup maintenance addressing keeper feedback on history series selection. The user
authorized PR review, approval, merge, release publication, and app-only container deployment.

### RM-06 scope and locked decisions

1. **No blank history option:** Remove the placeholder option (`value=""`, "Choose a measurement type")
   from the history measurement type dropdown (`#length-series`) in both initial markup and runtime
   synchronization. History options are strictly Snout-Vent Length (`svl`), Total Length (`total`),
   and any named Other custom series.
2. **Total Length default with honest empty state:** Opening or switching to the Length tab queries
   and displays Total Length (`series=total`). When no Total Length measurements exist for a resident,
   an honest empty state is displayed (`No Total Length measurements recorded yet.`, `items: []`)
   with no silent fallback or auto-switching to Snout-Vent Length.
3. **Blank entry type preserved:** In the measurement entry form, the entry measurement type selector
   (`#length-type`) starts blank with "Choose a measurement type", requiring an explicit keeper
   selection without species inference or auto-selection.
4. **Backend metadata contract preserved:** The backend `/api/resident-lengths` contract remains unchanged;
   omitting `series` continues to return metadata-only (`items: []`, `total: 0`, `bounds: null`) and
   the complete available series list. API validation and series isolation rules are untouched.
5. **Defensive series selection:** If an invalid change event fires with an empty series value, the
   previous series selection is restored immediately without requesting metadata or another series,
   preserving any active draft.

### RM-06 verification and evidence

- Parent orchestrator executed focused frontend testing: 38/38 focused tests passed across the
  presentation, Total Length default, and Length UI suites.
- Parent also executed 35/35 route and service tests, preserving the metadata-only API boundary.
- Frontend build and bundle checks passed.
- Parent independently ran the exact Length smoke suite (10/10) and Length visual suite (3/3),
  covering desktop, 390px and 320px with unchanged baselines. Independent review approved the
  production/tests/feature-contract candidate without must-fix findings. Focused checks used
  borrowed dependencies; the controlled full gate remains separately required.
- Preparation checkpoint owed steps (historical preparation record; verified delivery recorded below):
  - Full current quality gate execution and pre-push receipt verification.
  - Pull request review, approval, and merge to master.
  - Source-bound version reservation via release CLI.
  - Multi-architecture OCI image build rehearsal and dual-namespace publication.
  - App-only container deployment and live post-deployment read-only verification.

### 3.12.2 publication and deployment

- PR #891 merged to master as `1cc612bd04e5ea7c2f30ab0a0cdf9b4ee793e797` from tree
  `a6998572a366bd692bda745ad23cc685c774c9f9` (identical to gated source); issue #858 closed.
- Independent review approved source and test candidate at digest `5fc21d7083661304e59af071efcd4c79aad7da73c0081427878198d0bd1069e8`.
- Full 39-command quality gate passed with receipt `6b4b1c55-0013-43bd-ad44-539504ca52c3`: 177 smoke,
  60 standard visual, 2 Arcadia, 12 Evergreen, 7 Owner browser journeys, and 2 Arcadia + 13 Evergreen
  visual tests passed. Hosted source CI workflow run 37902973552 passed all 4 jobs on `1cc612bd`.
- Version 3.12.2 reserved via release CLI at `2026-10-09T08:07:29.249Z` by `mv2sa`, appending exactly
  one source-bound row at commit `6771704426953d706315823ced69fc261a61b5ae` (`1cc612bd`), preserving
  all 15,250 prefix bytes verbatim. Release ledger independent review approved; 51 tests passed.
- Local non-publishing OCI build rehearsal passed for `linux/amd64` and `linux/arm64` (metadata, imports,
  SBOM, provenance).
- Dual-namespace OCI publication verified in both GHCR names listed in the earlier delivery evidence:
  - Index: `sha256:3a24d3e1e3fc7b8e294ae92838db51ca727d752cf9a9d236add6f780ecf36d0f`
  - amd64: `sha256:0ee36767eadce98911f28a5ff211960f256cdc4ffa7a1fc9ec9752f14e918698`
  - arm64: `sha256:8bd8ad1f7ca1b558fbad0d2e86dda797b1ee8d2ef203f27762b2847be2483a78`
- Actual published asset browser harness passed at 1280px, 390px, and 320px: Total Length loading and
  ready states contain no blank history option, entry type starts blank and required, honest empty state
  rendered when no measurements exist, series isolation verified across Total, SVL, and Other, draft cancel
  preserves exact selection, 0 writes/external requests/errors. Both changed production modules and
  all 24 served assets match the gated source. The 3.12.1 old-image negative control correctly failed
  (received 1 blank history option).
  These checks use synthetic browser DTOs, not production authentication or real animal-care writes.
- App-only deployment executed with exact existing 3-file Compose profile using `--no-build --no-deps --pull never`.
  Only `TERRARIUM_IMAGE_REF` changed atomically in mode-0600 `.env`; all other bytes preserved with backup kept
  private. Clean shutdown (Exit 0, OOM false); container started at `2026-10-09T08:47:18.628535569Z`.
- Live read-only checks pass: healthy container, 0 restarts, UID `10001:10001`, version 3.12.2, source
  `1cc612bd`, format 2. Docker network MTU <= 1280 preserved; mounts unchanged; restore staging 0 jobs
  before and after; archive default-off. No Pi restart, data migration, schema change, restore operation,
  auth change, or configuration flag toggle.
- Read-only probes: unauthenticated root redirects 302 to login, `/api/resident-weights` and
  `/api/resident-lengths` return 401,
  `/api/version` returns 200 with 3.12.2/source `1cc612bd`/format 2.
- Verified software rollback is 3.12.1 index `sha256:1b00456a278a2444201d013027722c392928a0f18418edd9ea2a214c4a7cb544`
  (source `8fa42973404cc2e7eba97f190f791f5de91939c6`).
- Exact release-record review, gate and merge evidence is recorded with its PR; the deployed image
  remains pinned to the feature merge, not later ledger or documentation commits.

### RM-06 keeper test steps

After refreshing the app:

1. Open a resident's **Measurements** dialog; verify it opens on **Weight** by default.
2. Switch to **Length**; verify **Total Length** is selected and that the **History measurement type**
   dropdown contains no blank "Choose a measurement type" option (only Snout-Vent Length, Total
   Length, and named Other series).
3. If no Total Length measurements exist, verify an honest empty state ("No Total Length measurements
   recorded yet.") without falling back to SVL.
4. In the entry form below, verify the **Measurement type** selector still starts blank ("Choose a
   measurement type") without species auto-selection.
5. Select different history series (SVL, Total, Other) to verify isolated history and amendment chains.

### RM-06 reviewed follow-up

The independent review approved the bounded fix and identified a separate cross-tab lifecycle edge
in `public/app/features/weights/lengths/selection.js`: if another tab corrects the selected Other
series' last record into a different series, Retry loading can leave the selector visually unselected
because metadata no longer lists that series. The history remains honestly empty, and explicit
series selection still works. Follow up with a retained selected-series option and a composed
cross-tab regression; no automatic fallback or series mixing is acceptable.
