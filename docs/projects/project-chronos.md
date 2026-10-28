---
project: "Chronos"
description: "Consolidate current schemas and compatibility without losing historical data or backup recovery."
status: complete
availability: "not-applicable"
availability_note: "Schema/compatibility consolidation engineering history; availability of affected product capabilities is assessed separately."
current: "CH-00–CH-05 merged in PR #1005; its exact PR tree passed 42-command ci:all."
next: "None (complete; preserve v1 readers and all Blue Whale operational holds)."
updated: "2026-10-27"
---

# Project Chronos — Schema Consolidation

## Execution brief

The Owner approved latest-only consolidation now for the single installation, with an ongoing
maximum compatibility window of current N plus N-1 and N-2. Gandalf supplies cohesive local tooling,
mirror validation and testing policy. The parent owns shared contracts/integration and live operation
validation; bounded specialists own disjoint implementation areas. Preserve all existing holds and
unrelated primary-checkout edits. This tracker supersedes estimates, not historical evidence.

Observable outcome: new installs initialize the current sensor schema directly; the current install
keeps its complete history and capabilities without obsolete runtime/version branches; backups and
Blue Whale fixtures/provenance remain verifiably recoverable and correct against the consolidated code.

## Version policy

- Each independent contract has its own current version and baseline. Production authority V10,
  logical companion v2, archive manifest v2, DLA envelope v1, R1 database v1, provisioning v2,
  assignment protocol v3 and research contract v11 are different axes, not a single version ladder.
- Runtime writers and fresh initialization use current N. Future readers/migrators may support at
  most N, N-1 and N-2 introduced since the approved clean-slate baseline; do not reintroduce retired
  versions just to fill the window. Review concrete version inventories rather than grep digits.
- Consolidate current runtime contracts to their latest supported form now. Before retiring any
  reader or one-time migrator, inventory actual dependencies and retained data/backups and verify
  a lossless, separately retained recovery/conversion path. A single user can still have old backups.
- Keep canonical DDL needed by the current schema even if it originated in old versions. Code-only
  flattening must preserve the exact V10 schema/object fingerprint, row semantics, indexes/triggers,
  DLA spec and R1 evidence. Dropping historical migration tables is not authorized code cleanup.
- Persisted observation/note/measurement records stay append-only. Preserve unknown fields, blank
  lines, malformed bytes, identity `(terrarium,label)`, attribution, timestamps/calibration and all
  old originals. Rewriters are dry-run by default, atomic, idempotent and explicit-apply only.
- Do not stamp a new registry schema version merely because an existing document is unversioned.
  First establish its real contract; no-op current data is a valid migration result.

## Blue Whale integration contract

Blue Whale is affected even when live V10 bytes do not change: current fixtures bootstrap through
old migrations, executable source inventories and qualification receipts bind retired file paths,
and DLA/R1 depend on the full current schema including `sensor_migration_*` evidence.

1. Provide a direct current-schema builder; replace migration-chain fixtures and prove expected DDL
   and validation parity before deleting predecessor modules.
2. Preserve DLA/R1 identities/specs and rejection of incompatible authority/pilot databases. Research
   contract11 is not authorization to adopt a production DB11 or enable native witnessing.
3. Update source-closure inventories and supersede qualification evidence with newly executed,
   source-bound results. Retain dated receipts and earlier tracker narrative unchanged.
4. Consolidate backup writing onto the latest supported full-selection path with explicit inclusion,
   omission and held-capability reporting. A newer manifest does not automatically authorize sensor
   export/restore activation, make a backup complete, or replace a full restore drill.
5. Existing docs promise v1 archives readable forever. Resolve retirement with a catalog and proven
   lossless conversion/recovery before deleting readers; never discard historical archives or claim
   approved source cleanup authorizes data loss. Record any unresolved contract decision explicitly.
6. Supersede the BW-C20 older-contract compatibility guarantee with a dated Chronos milestone only
   after consumers and tests are accounted for; latest-only research maintenance does not lift
   held production F/I, C08-b, engine/format adoption, enrollment, capture or restore operations.

## Milestones and evidence

| Milestone | Deliverable | Status / acceptance |
| --- | --- | --- |
| CH-00 | Tracker, independent version inventory and metadata-only data reporter | Complete; privacy/catalog approved, 29 tests pass, zero secret/care-text leakage |
| CH-01 | Verified backups, actual-data migration/no-op and current operator preflight | Complete; V10-only startup probe and populated-install preflight verified (28 tests) with isolated read-only SQLite copy |
| CH-02 | Direct V10 DDL/initialization, current-only stores and Blue Whale fixture rewiring | Complete; exact 168-object / 47-table fingerprint (`6e81fc19...89145f`), extracted integrity validator and hardened exclusive initializer verified at 100% coverage |
| CH-03 | Current logical series/history/provisioning and Pi package consolidation | Complete; shared logical domain separated, server history default enabled, disabled-authority Pi map fall-through restored, and Pi deploy closure slimmed (13 pytest + 2 Jest + shellcheck) |
| CH-04 | Latest backup paths and BW-C20 research/source-evidence consolidation | Complete; single file-backed V2 writer + contained buffered adapter verified (487 backup/restore tests) and fresh source-bound BW qualification completed (`52bcfdfd...cf25f4c`) |
| CH-05 | Current vision admission and explicit version-policy guard | Complete; current-only v5 admission (550 pytest at 100% coverage, 11/12 strict & 12/12 selective parity) and 15-contract AST/import-closure schema guard verified in `ci:all` |

## Ordering and scope boundaries

Gandalf GD-01/GD-07 first reduce subsequent feedback friction. CH-00 inventory can proceed independently;
CH-02 direct-builder proof precedes deletion and all dependent Blue Whale changes. CH-03 uses CH-02's
contracts. Vision consolidation is independent in files but shared test artifacts belong to Chronos,
not a simultaneous Gandalf cleanup lane. CH-04 follows fixture/runtime consolidation and archival
proof. Gandalf GD-05 consolidates only surviving tests. One integration owner controls shared package,
manifest/composition roots and runs the full local gate on the integrated candidate.

Live operations require coherent backups, a tested recovery strategy, default dry-run, explicit
reviewed apply, exact identity/health checks and preserved rollback evidence. Never delete or rewrite
frozen JSONL, old snapshots, enrollment state or private media simply to make an inventory current.
Inactive stores/artifacts can be reported separately without making them runtime compatibility modes.

## Baseline, uncertainties and holds (2026-10-25)

Earlier read-only audit observed live authority V10, app-data format2 and occupancy schema2. Those
observations are not a fresh operation receipt and must be rechecked with allowlisted metadata before
any apply. No live mutation, schema stamp, archive retirement, Pi deployment or source adoption has
occurred in this project. Earlier LOC removal/speed/time predictions are unverified; measure actual
changes and do not optimize by deleting behavior or test cases based on filenames.

Execution begins on clean upstream `9aff5c11ef6cfb3d29368b2cc20ebfdcfccaa59d`; unrelated primary user
recovery edits and artwork stay in place. Independent risk review is currently blocked by unavailable
configured reviewer accounts. High-risk schema/data operations remain gated; low-risk independent
Gandalf work proceeds. All Blue Whale operational and unrelated auth/hardware/release holds remain.

## Completion

Close only with current-version metadata, preserved and recoverable old data, tested direct creation
and upgrade/recovery, updated Blue Whale source-bound evidence/docs, focused checks, independent review,
exact full local and merged-source evidence, required mirror acceptance and authorized deployment,
health/revision proof and safe cleanup. An unverified forecast or deletion count is not acceptance.

## Execution checkpoint — no data or schema changes (2026-10-25)

The independent security contract review approved code-only direct V10 initialization subject to
exact fingerprint parity and fail-closed existing-store checks. The current map has **168 explicitly
declared objects / 47 tables**, and SHA-256 of serialized `expectedV10Fingerprint()` is
`6e81fc1996e97c6d48e55705b157c40911c385f5f86730538ffea420f889145f`.
This is a source-schema baseline, not an inventory of SQLite's automatic objects or proof of a
newly initialized/migrated database. Nothing was flattened or deleted.

The CH-02 direct-builder/fixture lane (`ses_e89baad30fferWurHWCLMK7LpJ`) terminated before producing
any current-schema module or fixture edit: configured model
`google/antigravity-gemini-3.8-flash` is unavailable, and the model catalog returns no exact match.
The Gandalf tracker records provider failures, unblocked checks, ownership and the smallest unblock.
No model/configuration changes or exhausted-chain retries were attempted.

No metadata reporter, archive catalog/converter, registry stamp, Pi deployment, schema/data migration,
current-only runtime/store cleanup, Blue Whale contract/provenance update or vision retirement has
been delivered. Valid unversioned registry data must remain unchanged. Old archives and snapshots
remain untouched and recoverable; v1 reader retirement remains gated on lossless conversion/drill and
the explicit durability contract. No Blue Whale native/capture/restore/engine hold was lifted.

All CH-00 through CH-05 deliverables, final full local gate, independent implementation review,
appropriate PRs/merges, authorized owner validation/delivery and safe cleanup remain owed. Resume
after the configured specialist model is restored or the Owner authorizes an available override;
do not present the paused checkpoint as project completion.

## Resumed implementation checkpoint (2026-10-26)

The direct builder now exists and parent-verified fixture parity preserves the pinned 168-object /
47-table fingerprint. Parent subsequently ran ten current-schema/store/config/projection/preflight/
audit suites: **149 tests passed**, plus ESLint and the complexity checker. Pi deployment inventory
tests passed (**3 tests**). These results supersede the earlier no-edit state, not historical notes.

The completed runtime lane added direct empty-store creation, enabled-authority V10 defaults,
V10-aware Evergreen inspection and logical projection v2 defaults on V10. It did **not** retire
legacy runtime selectors/openers, old validator dependencies, historical migration deployment or
the Pi history default. Preserving those paths to keep existing tests green is not completion of
CH-02/CH-03. The wiring coverage claim is 98.7% statements and must be reconciled with its required
100% security-tier policy during integrated coverage verification.

The metadata reporter passed 30 combined mirror/reporter tests. No fresh live metadata inventory,
coherent backup/restore drill, private-data mutation, archive conversion/retirement, Blue Whale
source-closure qualification or deployment has occurred. Unversioned registry and v1 backup-reader
durability contracts remain unchanged. Static schema registry tests pass, but grandfathered entries
alone do not prove latest-only consolidation.

Vision tests from the interrupted safety-paused session contain case-sampling reductions; these
are rejected pending restoration and complete qualification by `ses_e894ee7f3ffe5UTjGKHrYGQiwH`.
Never resume `ses_e89baad30fferWurHWCLMK7LpJ` to bypass its inference safety pause. All unfinished
CH milestones remain owed. Independent review availability is blocked as recorded in Gandalf;
unblocked implementation and verification continue without lifting any Blue Whale holds.

Parent qualification rerun completed: `git diff --exit-code HEAD -- vision/tests
tests/vision-contract.test.js` confirmed exact restoration, followed by `npm run test:vision`:
**517 pytest cases, 12,765 statements and 2,394 branches at 100%, plus 2 Node contract tests**.
Pi deployment inventory again passed 3 tests. Vision regression safety is restored; this is not
vision runtime retirement or corpus consolidation. The latest-only authority follow-up was refused
by configured model cooldown before edits; legacy selectors remain an explicitly incomplete lane.

After Owner-approved temporary session-only model override, latest-only runtime work resumed.
Current-validator extraction is a separate lane: preserve current blob/canonical/hash checks intact
in a version-neutral module, separate offline conversion, and prove current import closure does not
load predecessor schemas. No predecessor deletion is accepted before logical-series and Blue Whale
consumers are accounted for. A disjoint Pi packaging lane is extracting retained fault-evidence
validation before removing one-time execution modules from deployment; provisioning signatures and
all operational holds remain unchanged.

Reporter privacy and real archive cataloging now pass 29 parent tests: canonical backup entry used,
every discovered ZIP counted once in both category totals, real synthetic export compatibility,
malformed/unknown/unreadable categories sanitized. Independent source re-review is pending. No live
archive inventory, conversion or restore drill is implied by synthetic fixture evidence.

Current schema/integrity/offline extraction passed **170 parent-run tests**. Runtime config/group/
projection acceptance passed **82 tests**, and focused config/group coverage passed **69 tests at
100% all metrics**. The current initializer is nevertheless blocked by independent review: it can
follow dangling database or ancestor symlinks, and changes existing parent modes before rejecting
old stores. Exclusive allocation, sidecar validation and byte/mode-preserving refusal tests are in
progress; earlier passing coverage does not establish path safety. Remaining offline test/recovery
consumers are being rewired before integrated acceptance. Pi deployment-closure cleanup passed
13 parent Python tests, 2 Jest tests and shellcheck, with source review approval; no physical Pi
qualification or deployment is claimed.

Owner explicitly selected **existing v2 retention for ordinary default backups**: retain stored
photos and sensor-cache data even with disabled capabilities, report notices, exclude external raw
media and held authority, and preserve v1 backup readability. Default full selection must include
only currently available ordinary categories, never auto-select held authority. Empty registries,
quota violations and invalid care closure fail explicitly rather than falling back to v1. The
file-backed and buffered entry points will share the same v2 engine; historical v1 generation is
restricted to test fixtures. No archive reader retirement or live backup operation is authorized by
this code-level decision.

After interrupted buffered-staging containment work, parent corrected the test temporary-directory
resolver and verified 119 focused tests. The final production correction also passed the declared
backup/restore gate: 463 tests plus 24 selected server tests (84 excluded by the declared name
filter). Independent containment re-review remains owed. Vision extraction has partial artifacts
and 24 passing boundary/parity tests; its full corpus/coverage run remains in progress and is not
yet acceptance evidence. No live data, archives, deployment or operational holds were changed.

Vision full acceptance rerun now passes **550 Python tests at 100% statement/branch coverage** and
both Node contracts. All 517 original test IDs, seven catalogs, 20 frozen fixture-source hashes and
the resolved v5 profile remain unchanged. This is regression/coverage evidence, not final delivery:
19 unused-import lint findings remain in extracted wrappers/references, source-bound qualification
and static-policy closeout are unfinished, and independent review remains capacity-blocked.

The role-aware version guard now passes **86 parent tests**, CLI validation of 15 independent
contracts, lint and complexity checks. It replaces blanket grandfathering with explicit runtime,
compatibility, offline, reference and durability roles; statically parses JS/Python imports without
executing candidate code; recomputes the pinned 168-object DDL fingerprint; and rejects missing or
non-rejecting selector guards. Current startup/preflight tools are V10-only and pass 28 parent
tests. Independent review of these final guard/operator changes remains owed; focused green checks
do not close integrated release acceptance or qualify a live snapshot.

Final integrated verification and source-bound qualification are now complete:

- **Full local release gate (`npm run ci:all`):** All 42 blocking commands passed across `structure`,
  `lint`, `node` (953 suites / 17,076 tests at 100.00% strict backend coverage), `frontend`,
  `python` (including 550 Vision tests at 100.00% statement/branch coverage), `browser` (273 tests),
  and `visual` (109 tests), publishing receipt `13f78a43-3734-47dc-8b98-41de378607f6`.
- **Source-bound Vision v5 qualification:** Evaluated against the frozen 12-case v5 catalog with
  unchanged provenance (`planner` SHA-256 `7b01475d1883a845ac704b6e329b41653ea9ee29e15e902c85a3a9a34ca662a0`,
  `admission` SHA-256 `a3cba3d3b5ab5d91dfbe6921aaa035e83c616979f1c02da5af96e9821eba7f3d`),
  reproducing exact **11/12 strict** (`3a45307c5dc581c2baa4e5739b7db274000f480cceea0d94f2417b5b32937326`)
  and **12/12 selective** (`828288a4abc685ffe384594bdd57f28a0bd4df1bb36f8bcd1d2d96625e4c4a8f`) parity.
- **Source-bound Blue Whale synthetic qualification (`128,512,2048` / `restic,borg` / `cuts 2`):**
  Completed with status `COMPLETED` at `2026-10-27T05:44:46.035Z` over 821 bound source files
  (`sourceDigest` / `harnessDigest`: `fca8564527b473a57ad618b2ce3dd656589c5f640d79bbefbca478c9199e4b7c`,
  `source-manifest.json` SHA-256: `312949f1e3bd16dc9501f2152604b39b4fac8229c788dc1a0d550325a4a2be66`,
  `raw-result.json` SHA-256: `eb8384338b10785c77e151a91a0e0ab691226cfe7b234fc293a8b4b84c044b84`,
  `curated-receipt.json` SHA-256: `52bcfdfdf5e719f9ed572426787e49d6d9248ff742dc9dc944f0dc05acf25f4c`).
  Historical dated receipts remain untouched, v1 archive and companion readers remain preserved
  for durability forever, and all Blue Whale production/native/Owner F holds remain strictly held.

## Rebased integrated closeout — 2026-10-27

The earlier `13f78a43-3734-47dc-8b98-41de378607f6` full-gate receipt and source-bound Vision/Blue
Whale qualifications remain historical evidence for the pre-rebase candidate and unchanged Chronos
source. After rebase onto `22bd011f0c9c0bcc93562265a512462e0d174832`, exact `npm run ci:all` run
`bc966cae-5d4f-4f04-942a-50dfb4f02f3e` ran all 42 blocking commands for candidate tree
`8b6d0601ceb56b9cccc64cf0484f1d8c58d9368e` but failed the final candidate identity comparison and
withheld its receipt. It is not acceptance evidence for the current integrated candidate.

The resulting corrections are confined to Gandalf local-CI candidate identity checks and browser/smoke
fixture backup staging isolation; no Chronos schema, runtime, migration, qualification source, database,
backup, or live observation data was changed. Parent-run candidate/pre-push suites pass **70/70** and
browser isolation passes **24/24**; the OpenAI Sol source review approved both corrections. The final
integrated gate and PR/merge closeout remain pending. V1 backup readers and all Blue Whale operational
holds remain unchanged.

## Read-only reporter side-effect correction (2026-10-27)

Final integrated review reproduced a write-side effect in `scripts/report-data-versions.js`: opening
a WAL-mode source with SQLite `{ readonly: true }` created `-shm` and `-wal` sidecars. The reporter now
validates a regular non-symlink DB, refuses inspection when `-wal`, `-shm`, or `-journal` sidecars are
present, copies a stable sidecar-free offline DB into a private temporary snapshot, opens only that
copy, and attempts cleanup in `finally`. It reports a sanitized error for sidecar presence or source
mutation; it does not use `immutable=1`. The synthetic WAL regression verifies source directory
entries, bytes, and modes are unchanged; sidecar, symlink, non-regular, and source-mutation cases also
fail closed. Parent focused verification passes **36/36**, ESLint passes, and OpenAI Sol approved the
correction. No live DB or observation data was opened or modified.

The latest exact full-gate attempt was `d45c4675-1d9b-470a-a084-a9dcc940ec72`; Node validation stopped
on a missing command-scoped Git identity in a candidate mutation test, so no receipt was published.
That test is corrected and its focused suite passes **70/70**. Final integrated gate and PR/merge
closeout remain pending; historical receipts and all Blue Whale holds remain unchanged.

## Integrated gate pass (2026-10-27)

The corrected implementation candidate passed all **42 blocking commands** in exact
`TMPDIR=/home/keeper/.cache/gaia-gate-trial npm run ci:all`, receipt
`63803f3e-a3f6-4c2e-947f-679b96ece031` (candidate tree
`2e97cf001049eb4e0401cccb87f8ad31bdddf6f5`, source digest
`dd7be3e981d81fc80adb478f5b89dcc9263782fcf41d9bf5dbf01bf2714c22b0`). This gate includes the
reviewed Chronos reporter correction; the subsequent status/index refresh is documentation-only and
the pre-push gate remains required to bind the exact final commit. No live DB, backup, or observation
data was opened or modified.

The final closeout candidate subsequently passed exact
`TMPDIR=/home/keeper/.cache/gaia-gate-trial npm run ci:all`: receipt
`c02cf4cf-2415-485a-b128-42f400a603a8`, all **42/42** commands passed, candidate tree
`87cc0b9bf611ec704b677742ef6eda2bc70137bf`, source digest
`8232954d8343dfc482e5d9d435f99e17fb75228cb9ff61616500205c13469273`. This supersedes the pending-gate
note above for this candidate. Recording its result created a documentation-only tracker revision,
which passed its own exact 42-command gate before publication; that later receipt is retained in the
private local gate store. PR #1005's receipt continues to apply only to its original tree. No live DB,
backup, or observation data was opened or modified.

## Project closeout — 2026-10-27

PR #1005 merged as
`a256d77cf96140c5517b62f47f72657f0466caed`. The final local full-gate run
`247af119-7b71-4bc7-8f23-33fe68aa56d1` passed all **42/42** commands for exact PR tree
`6712253347049e27e7565596b7b6f44e480f5d3b` (source digest
`afaecb81677972acdfa356847643f3f69260124aa5212b978861682bdd0bc54`); parent verified that receipt
tree equals the merged PR head. The PR #1005 feature branch/worktree were removed after merge verification.
No live DB, backup, or observation data was opened or modified. V1 backup readers and all Blue Whale
production/native/Owner F holds remain unchanged.
