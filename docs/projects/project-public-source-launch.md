---
project: "Public Source Launch"
description: "Least-intrusive public repository preparation while private development continues."
status: complete
availability: "not-applicable"
availability_note: "Public source repository mv2sa/gaia-terrarium-tracker is live and original private repo is archived; not an app feature."
current: "Public launch complete on mv2sa/gaia-terrarium-tracker (1b5f91e9); original private repo archived and CI queue cut over."
next: "None — project closed. Post-public contributor governance (private tracker item 1181) runs on mv2sa/gaia-terrarium-tracker."
updated: "2026-12-09"
---

# Project Public Source Launch — Execution Tracker

## Current execution brief

PUB-00 through PUB-02 are complete with open dispositions. The [PUB-03 closeout](#pub-03-offline-rehearsal-closeout--2026-11-19)
records the completed offline rehearsal. The [PUB-04 handoff](#pub-04-verification-and-private-handoff--2026-11-21)
records verified local work and authorization for private delivery after full CI and review. The
[PUB-04 offline scan/E0](#pub-04-consolidated-offline-scan-and-sanitized-export-e0--2026-12-06),
[PUB-05 offline 43/43 qualification](#pub-05-offline-migration-overlay-and-4343-full-gate--2026-12-07),
[PUB-06 dormant readiness](#pub-06-dormant-readiness-and-portable-test-hygiene--2026-12-07),
[PUB-07 empty-target preparation](#pub-07-empty-private-target-sensor-pins-and-pub-08-staging-spec--2026-12-07),
[pre-PUB-08 cleanup](#pub-08-pre-launch-pillow-1300-and-portability-cleanup--2026-12-08),
[PUB-08 private staging](#pub-08-final-candidate-4444-gate-and-private-staging--2026-12-09),
[PUB-09 public cutover](#pub-09-public-visibility-cutover-and-verification--2026-12-09), and
[post-public governance activation](#post-public-governance-activation--2026-12-09)
checkpoints record verified offline qualification, `Pillow==13.0.0`, full-graph Bubblewrap scans,
exact 44/44 local acceptance on `E_final`, the single staging upload, public visibility cutover of
`mv2sa/gaia-terrarium-tracker`, Private Vulnerability Reporting and Secret Scanning enablement,
anonymous clone verification, Owner-approved private read-only archival of the original repository,
local and Dagu CI queue cutover, and post-public repository governance activation. Live operations
and private GHCR packages remain unchanged.

### Historical execution brief — after PUB-02

**Status:** PUB-00 coordination, PUB-01 inventory and the bounded PUB-02 read-only audit are complete.
PUB-02 records findings and unresolved risks at the pinned private source, not clearance of those
findings. Repaired calibration passed and all planned scanner batches returned records. An exact
upstream match accounts for the one skipped font without converting its batch to a scanner pass.
The dated checkpoints below preserve earlier qualification, resource holds and dependency findings.
Publication is intentionally unscheduled. This tracker is the canonical source for the plan,
decisions, dependencies, acceptance criteria and delivery evidence.

**Authority:** the Owner approved the pinned read-only audit and private integration of its sanitized
record, without deployment. PUB-03 through PUB-09 remain unstarted. That exception does not authorize
source remediation, dependency upgrades, history rewriting/export, public-target changes, source
upload, visibility changes or production operations. Inventory or audit completion is not
publication clearance for a later candidate.

**Operating model:** keep the existing private repository as the sole active development home through
PUB-07. Build the future public candidate reproducibly from pinned private source rather than
maintaining a second trunk. Only PUB-08 introduces a bounded handoff barrier for old-home merges,
source delivery and release reservations. Coding may continue on preserved branches, and an urgent
fix can release the barrier instead of prolonging a freeze.

**Outcome:** establish `mv2sa/gaia-terrarium-tracker` as the eventual public source home; only after
the replacement is verified and active work reconciled, retain the original repository as a
**private read-only archive**. Do not delete it or change its visibility.

## Observable acceptance criteria

All criteria bind one identified final candidate and the actual publication surfaces:

1. The public graph starts at a sanitized snapshot of GPL adoption commit
   `16d3f560f2b582374d5e9d6f1ee8878d1928fafc` (2026-10-11). An independently checked mapping accounts
   for every promised subsequent individual commit, including side branches and commits made empty
   by sanitation. No excluded original ancestry is reachable.
2. Included historical content, metadata, assets and hosted surfaces have recorded privacy, secret
   and licensing dispositions. No real credentials, private photos, raw animal-care records or
   identifying private infrastructure details are published. Automated scans do not replace scoped
   human review.
3. Independent tree/file inventories explain every difference from pinned private source. Required
   behavior, welfare/confidence copy, accessibility, compatibility identifiers, tests and quality
   thresholds are preserved.
4. An independent exported checkout, without original ancestor objects, passes focused checks,
   real Git-graph maintenance regressions and the exact full gate. One qualified comparison-base
   mechanism covers the full gate itself and first push; missing, skipped or self-comparison
   evidence cannot stand in for checking the migration changes.
5. A clean newcomer install works from the public-safe instructions using fresh/synthetic data, with
   hardware, email and AI integrations disabled. Basic source use and PR checks need no private
   package or installation credential.
6. Existing release-ledger bytes, version uniqueness, quarantines and historical source/image
   provenance remain intact. Fresh-home source delivery and reservation work in fresh-state fixtures
   without real reservations. The latest pre-cutover release retains non-mutating identity-plan,
   preview and rollback-evidence verification in a documented private old-lineage checkout.
   Planning/preview does not prove executable rollback, registry availability or deployment authority.
7. Permissions and contribution guidance enforce Owner-controlled integration. Approved public PR
   checks run on disposable GitHub-hosted runners with minimal read-only permissions and no access
   to private deployment systems or packages.
8. Anonymous cloning, public documentation, effective protections and a controlled real fork-PR check
   pass before the old home is archived. Existing installations and image access are unchanged.
9. Private development continued normally until the separately approved handoff barrier. No unrelated
   branch, worktree, environment, running service, raw record or gate evidence was discarded to prepare
   the launch.

## Fixed decisions

- **New home, not a visibility conversion or in-place rename.** Use the established Gaia repository
  name. A new repository does not inherit old redirects, issue numbers, discussions or workflow history.
- **GPL-baseline root.** Use the GPL-adoption snapshot, not the earlier license-bearing snapshot.
  This makes no assertion about earlier public distribution or retroactive relicensing.
- **Individual later commits.** Preserve approved changes, attribution, messages, dates and graph
  relationships subject to explicit privacy redactions and boundary normalization. OIDs change;
  original cryptographic signatures cannot be represented as still valid after rewriting.
- **Narrow historical identity exception — Owner approved.** For the historical export only, retain
  reviewed author and GitHub web-flow committer metadata, but map the Owner's personal email to the
  established `2573094+mv2sa@users.noreply.github.com` identity. Record each identity/commit disposition
  privately before export; never print the original personal address. Do not let a global identity
  normalizer erase this approved attribution.
- **New commits retain the existing identity rule.** New Owner-created commits use the established
  command-scoped author and committer identity. Future adapted contributions use Owner-created
  integration commits with approved `Co-authored-by` or equivalent explicit credit. The historical
  exception does not silently authorize a broader future identity exception or changes to global
  Git/agent configuration.
- **Owner-controlled integration.** People may submit issues and PR proposals, but receive no direct
  write access, automatic merge, guaranteed review or promise of acceptance. Preserve honest credit;
  do not impersonate contributors.
- **Private archive, not deletion.** The original repository becomes historical/recovery evidence
  only after the new home and continuity paths are verified.
- **Stage once after the final snapshot — Owner selected.** Source rehearsals remain local through
  PUB-07. An approved empty private target may be prepared, but source upload waits for the fixed,
  locally accepted PUB-08 candidate. Rebuilding the mechanical export after upload stops for a new
  Owner decision; routine non-fast-forward replacement is not authorized.
- **Public PR checks are a deliberate policy amendment.** The selected scope includes preparation of
  fork-safe hosted PR checks for the new public home. This amends the earlier manual-only public-CI
  proposal; it is not an existing capability or authority to change current private CI. Exact workflow
  activation remains separately approved. Dropping this scope later requires an explicit reviewed
  plan revision, not a silent fallback.
- **Source and contributor readiness only.** No broader product launch is implied.

### Alternatives not selected

An in-place visibility conversion risks old metadata/log exposure. A permanent mirror creates
unnecessary synchronization. A current-tip-only root discards desired later commits. Completing all
deferred Agent Enablement milestones would couple preparation to unrelated implementation.
Self-hosted execution of untrusted public PRs risks private hosts. A new delivery platform or broad
dependency cleanup would be disproportionate.

## Scope, ownership and exclusions

### Preparation and write ownership

One integration owner controls shared contracts, manifests, composition points, this tracker/index,
acceptance and handoff. Assign bounded lanes and validation owners before work begins. Parallel
writers must have disjoint paths. Every implementation handoff must name observable behavior,
owned files and exact focused acceptance commands; the integration owner verifies the artifacts.

Private evidence may include audit reports, original-to-export maps, source manifests, recipes and
bounded scratch repositories in an approved disk-backed location outside publishable source. Do not
commit or upload raw reports, credentials, private transcripts or host paths. Keep only cleared
execution summaries and evidence identities in this tracker.

Ordinary private PRs may own:

- Newcomer/install documentation, `SECURITY.md`, `CONTRIBUTING.md`, privacy-safe issue templates,
  this tracker and its generated index entry.
- Narrow audit-driven remediations with owning tests, including behavior-neutral graph tests and
  shared comparison-base/lineage mechanics that preserve the existing private contract.
- Approved new dependencies or persistent tooling only after their introduction is authorized.

Keep the recurring public-only migration patch small:

- Public workflows, the deliberate closed-schema policy amendment and its regressions.
- Live public entry-point/source-label changes and required occurrence-inventory updates.
- Reviewed new-root/anchor IDs, fixed migration configuration and genuinely public-specific behavior.
- Sanitized historical documentation, repaired navigation and accurate public execution status.

Prefer one shared implementation landed through normal private PRs over repeatedly replaying
behavioral changes in every export. Inventory affected origin, slug, ancestry and delivery-state
consumers without treating every grep match as a mandate to rewrite it.

### Explicit exclusions and holds

- No public image distribution, package visibility/access change, image deletion, real release
  reservation, signing-key generation, hosted demo, participant installer, public signup or internet
  exposure of the running app.
- No production deployment/restart, Pi change, backup/key activation, storage migration, data
  adoption/backfill/rewrite, retention deletion or live credential change under preparation authority.
- No rewriting, force-updating, renaming or changing visibility of the original private repository.
  No automatic worktree migration, stash, rebase or cleanup of another owner's work.
- No implicit completion or activation of unrelated project milestones.
- No weakened coverage, visual assertions, accessibility, safety copy, resource safeguards or gates.
- No indiscriminate removal of history because harmless digests or technical detail appear in it.
  Classify actual exposure, preserve private originals and retain safe durable decisions publicly.

## Related contracts and unresolved dependency gates

Read these references rather than treating this plan as a replacement for their active safeguards:

- [Evergreen](project-evergreen.md): the selected new-home strategy supersedes its older in-place
  rename procedure for this project. Preserve historical text and reuse the occurrence inventory;
  do not globally replace frozen names or lift its unrelated acceptance/operation holds.
- [Agent Enablement](project-agent-enablement.md): privacy/license/history audits may proceed, but
  contributor/cutover work has an existing stability hold. Resolve it explicitly before activation
  against a stable qualified contributor path and serialized heavy validation. Do not silently waive
  it or authorize deferred AE-02 through AE-07. It does not block read-only preparation.
- [Gandalf](project-gandalf.md), [gate ladder](../agent/gate-ladder.md) and
  [validation evidence](../agent/validation-evidence.md): private hosted CI remains closed,
  manual and receipt-only. Public automation requires deliberate code/test/documentation changes.
  Local full acceptance remains mandatory unless an equivalent policy is separately reviewed and
  explicitly adopted. Current controlled-toolset qualification is Linux x86_64/glibc, not a promise
  for macOS, Windows, ARM or a new hosted runner.
- [Licensing tracker](project-documentation-licensing.md) and
  [third-party notices](../../THIRD_PARTY_NOTICES.md): current GPL statements are not complete asset
  or dependency clearance and do not establish prior public distribution.
- [Release distribution](../release-distribution.md) and
  [GHCR cutover](../features/evergreen-ghcr-cutover.md): source identity, registry visibility,
  inherited package access and deployment credentials are separate controls. Reconfirm platform
  behavior before acting; never grant public workflows private package access to make checks pass.

### Confirmed technical seams to qualify

- The **full gate itself**, not merely pre-push, resolves `origin/master` in
  `scripts/local-ci/candidate-inputs.js`. `scripts/local-ci/pre-push.js` also requires a unique
  outgoing comparison base. An independent export cannot claim acceptance before both use the same
  qualified comparison contract.
- `scripts/release-ci/release-source.js` requires an original ancestry anchor excluded by the
  rewrite. Its existing successful-path test intercepts the ancestry command; it does not prove
  real new-lineage behavior.
- `lib/services/release-ledger.js` defines append-only, write-once version authority.
  `scripts/delivery/release-plan.js` requires an old reservation's exact revision to exist and be
  ancestral to local `origin/master`. Historical release plans therefore cannot simply run from
  rewritten history. A fresh clone's empty coordination registry is safe for new operations; old
  pins, receipts, admin evidence and recovery state must not become new-home authority.
- The clean-install rehearsal must establish documented prerequisites. In particular, instructions
  invoking `npm run deploy:app` must document Node/npm accurately or qualify an equivalent Docker-only
  path; a workstation with preinstalled tools is not clean-install evidence.

## Parallel development and evidence model

### Two lanes, one active source

**Development lane:** private master, ordinary feature/fix PRs and separately authorized releases
continue through PUB-07. During PUB-08, only old-home merges, source delivery and release allocation
need coordinated ownership; developers may keep coding on preserved branches.

**Preparation lane:** reads pinned snapshots, keeps evidence private and never writes shared source
refs. Use isolated worktrees for ordinary PRs, but independent clones with no alternates/shared object
stores for history-rewrite experiments. Read access is not ownership of another checkout's state.

Production safety and authorized development/release work have priority. Cheap inventory may run
concurrently; heavy scans, full gates, builds and toolset lifecycle obey current serialized admission.
Declare disk, memory/time and scratch-retention bounds before a job; defer rather than compete with
an existing gate or pretend the deferred scheduler is implemented. Unknown ownership blocks cleanup.

### Evidence identities and refresh cost

For each meaningful iteration, record privately:

- Source repository, pinned commit `S`, source tree, licensing baseline `L` and included refs.
- Reachable commit/parent inventory, sanitation recipe, tools/configuration and audit-policy identities.
- Human-reviewed ranges, paths and identities; findings and their dispositions.
- Original-to-export maps, independently expected files/trees, synthetic root, mechanical tip `E0`,
  migration commits `M` and final candidate `E`.
- Exact commands, exit statuses, applicable gate receipts and scoped review/Owner approvals.

Use explicit states: not assessed, finding open, cleared at an identity, invalidated, or blocked.
A clean worktree is not an audit. Export success is not privacy clearance. A portable receipt checks
consistency, not independent test execution. Public artifacts contain only cleared summaries.

Keep bookkeeping small: rerun complete automated scans over the included exported graph at meaningful
checkpoints, rather than building a scan cache. Track human review by original ranges, affected
paths/identities and policy version. Reuse it only where context is unchanged; changed policy,
licensing context, metadata or ref reachability invalidates the affected review even if bytes match.
If future measured scale warrants caching, propose it separately.

Do not run a publication gate on every private feature commit. Normal source PRs retain their existing
mandatory gates; inventories and private reports alone do not trigger application acceptance. Reuse
full-gate receipts only within actual source, comparison-base, toolchain, machine and freshness rules.
Never transplant a private-source receipt across the rewrite.

### Candidate layering and initial comparison

Define:

- `S`: pinned private source snapshot.
- `E0`: the complete mechanically sanitized graph and its tip, rebuilt from `S`.
- `M`: minimal reviewed public-only migration commits at the tip.
- `E = E0 + M`: the candidate.

Regeneration rebuilds `E0` and reapplies `M`; it never merges a second trunk. Offline candidates are
disposable. Hosted source upload happens once, after PUB-08 fixes `S_final`.

If `S`, the mechanical recipe or identity/graph disposition changes after upload, stop for a new
Owner decision. Do not implicitly force-push, replay private development on the old migration tip,
or call a stale staged candidate current. Pure migration-tip corrections may use ordinary
fast-forward commits only with the same `E0`/source identity, cleared retained objects and renewed
applicable review/gates. Unsafe historical bytes trigger quarantine regardless of ref strategy.
After publication, ordinary protected delivery applies without rewritten history.

Before claiming any independent-export full gate or first push, qualify **one narrow comparison-base
mechanism** covering candidate capture, all base-dependent checks and pre-push. Bind the independent
baseline to verified `E0` and gate the distinct `E`. Independently match mechanical source to the private
input manifest, including unchanged ratchets/policy outside approved edits. Initial migration proof
must reject a missing baseline, self-equal candidate head, unexpected baseline change or skipped/vacuous
comparison substituted for checking `M`. Verify the same root/source identities before and after the
gate and push. No fabricated tracking ref, generic override, private ancestry or hook bypass.

Prefer a qualified first push of the final candidate after local full acceptance. A manifest-only
remote seed of `E0` is **not** exempt from the source gate; an alternate seeding design must first be
reviewed, meet applicable exact-source acceptance and receive approval. Once the candidate genuinely
exists on the remote, subsequent pushes use its real tracking history. This does not globally redefine
normal private/post-launch gate semantics.

## Steps and initial milestone ledger (historical)

The state column records the original PUB-02 checkpoint. Use the current execution brief and dated
checkpoints for later progress and authority. The dependencies and exit criteria below still apply.

PUB-00, PUB-01 and the bounded PUB-02 audit are complete. Open dispositions remain publication gates.
PUB-03 through PUB-09 remain **not started**; documentation does not complete their technical acceptance.

| Milestone | State | Intrusion and dependency | Required exit |
| --- | --- | --- | --- |
| PUB-00 Contract and ownership | Complete — 2026-11-16 | Private coordination only | Accountable roles, private evidence/resource contract and holds recorded; no freeze |
| PUB-01 Publication inventory | Complete — 2026-11-16 | Read-only after PUB-00 | Source-bound graph/files/refs/surfaces and dependency map verified; audit unknowns retained |
| PUB-02 Audit lanes | Complete with open findings — 2026-11-17 | Read-only parallel lanes after PUB-01 | Pinned scan inputs and limitations accounted for; findings and before-upload holds retained |
| PUB-03 Rewrite and gate rehearsal | Not started | Independent local repositories after inventory/draft policy | Reproducible export, graph verifier and qualified comparison/bootstrap mechanics |
| PUB-04 Portable readiness PRs | Not started | Normal private PRs from concrete findings | Useful reviewed improvements; private behavior unchanged |
| PUB-05 Public-only migration | Not started | Isolated export after applicable PUB-03/PUB-04 work | Minimal migration patch, continuity/CI evidence and independent review |
| PUB-06 Rolling readiness | Not started | Dormant checkpoint-based refresh | Can remain here indefinitely during private development |
| PUB-07 Empty-target preparation | Not started | Optional approved external configuration | Staging specification and possibly an empty private target; no source upload |
| PUB-08 Final handoff and stage once | Not started | Bounded barrier and approved source writes | Exact locally accepted candidate, one hosted staging and go/no-go packet |
| PUB-09 Publish and archive | Not started | Separately approved irreversible disclosure/handoff | Verified public home and privately archived original with continuity intact |

PUB-01 unblocks the independent PUB-02 audit lanes. Synthetic PUB-03 work can proceed from inventory
and a draft policy while unaffected auditing continues. PUB-04 can address concrete findings without
waiting for every audit lane; ownership and actual dependencies still govern writes. PUB-05 integrates
applicable completed work. PUB-06 is not a scheduled job. PUB-07 through PUB-09 are increasingly
intrusive, explicitly approved stages, not consequences of an early green rehearsal.

### PUB-00 — Contract and accountability

- Designate one integration owner and bounded audit/validation owners. Carry the fixed decisions,
  including the narrow identity exception, into implementation handoffs without re-asking them.
- Preserve unrelated holds. Authorize the next execution slice explicitly; this tracker grants no
  blanket implementation or operational authority.
- Select private evidence/scratch locations and resource bounds when needed. Do not create a daemon,
  watcher, new CI service or scheduled export loop.
- Record the unresolved Agent Enablement activation dependency. It does not block read-only work.

**Exit:** named owners, boundaries and dependencies; no feature freeze or external change.

#### PUB-00 completion record — 2026-11-16

The Owner selected **PUB-00 setup only**, followed by a local commit of this tracker and its generated
index. PUB-01 inventory was explicitly left unstarted. The documentation commit uses an approved
isolated branch/worktree; the primary checkout remains on its unchanged `master`. No push or merge
is authorized by this milestone.

Accountability is assigned as follows; reserved audit lanes have not been dispatched:

| Responsibility | Accountable owner | Boundary |
| --- | --- | --- |
| Scope and irreversible approvals | Repository Owner | Authorizes each later slice and resolves activation holds |
| Integration, source contracts and document writes | Current parent orchestrator | One integration owner; concrete session binding retained privately |
| Privacy inventory | Reserved read-only explorer lane | Git-object/surface findings only after separate authorization |
| Licensing/assets/dependencies inventory | Separate reserved read-only explorer lane | Findings only; no rights clearance, installs or automatic fixes asserted |
| Documentation and source/CI continuity | Parent integration owner | May admit bounded read-only helpers; no overlapping writers |
| Acceptance execution and evidence reconciliation | Parent integration owner | Runs applicable checks and inspects actual artifacts |
| Independent content/security review | Reviewer separate from the writer | Existing plan reviewer for this closeout; future lane reviewers assigned at admission |

Private evidence resolves under `<git-common-dir>/public-source-launch/`; the namespace is caller-owned
mode `0700` and `pub00.json` is a regular mode-`0600` record. Its SHA-256 is
`277cb1d6d88a8eac0f6c85d1a9d2079ed348bb361e3fa80fbdf7e15a68353ea3`.
It records concrete ownership, resolved locations, the filesystem preflight and the limited admission
contract—not an inventory result, test receipt or authority for later operations. No private session
identifier or host path is published here.

Future text-inventory scratch is reserved by name under
`<configured-worktree-root>/<repository-key>/public-source-launch-scratch`; it has **not** been created.
Both selected parents were verified canonical, caller-owned, mode `0700` and disk-backed. Resolve and
revalidate their private absolute locations before use; existing or unexpectedly owned paths refuse
reuse rather than being overwritten or broadly repaired.

The initial PUB-01 admission envelope, applicable only after separate authorization, is:

- One read-only inventory command at a time; each bounded batch has a 120-second deadline.
- At most 32 MiB retained text evidence and 256 MiB scratch; no silent truncation to fit a cap.
- Keep at least 12 GiB free after the maximum scratch allowance; recheck current free space and other
  owners before starting. The setup preflight met this bound but reserves no capacity for a later run.
- Heavy validation remains serialized and may not overlap existing heavy work. PUB-01 itself admits
  no downloads, installs, security scans, exports, clones, image builds or toolset preparation.
- An exceeded bound or uncertain ownership stops the affected batch for a narrower plan, not an
  automatic budget increase, cleanup, scheduler, daemon or retry loop.

The Agent Enablement contributor/cutover stability hold remains unresolved and does not block future
authorized read-only inventory. Private CI, current release/data/key/hardware holds, and all PUB-07
through PUB-09 activation approvals remain unchanged. No feature freeze or production operation
occurred. Any change of integration owner must explicitly transfer this contract before later work.

### PUB-01 — Read-only inventory

- Pin committed source, leaving staged, unstaged and untracked work untouched. Record active branches,
  worktrees and in-flight release/reservation operations without migrating them.
- Inventory the complete reachable graph and all parents, refs, tags, notes, replace/graft/shallow
  state, submodules, LFS objects and assets. Recheck old observations; fixed historical counts are not
  acceptance criteria.
- Inventory every potentially included historical path/version, including deleted material, binaries,
  EXIF/embedded metadata, generated files, operational prose and source/lockfile URLs. Do not open live
  environment files, private data directories or real media merely to establish their exclusion.
- Classify surfaces as preserve, sanitize, replace with public/synthetic material, exclude, or hold
  for review. Include commit/tag identities and text, hosted logs/artifacts/releases/wiki/Pages,
  integrations and any issue/PR content proposed for migration.
- Trace every actual consumer of origin URLs, repository slugs, `refs/remotes/origin/master`, ancestry
  queries and Git-common-dir coordination state. Cover the Owner's actual source delivery,
  reservation, release-plan/preview and rollback-evidence paths. Separate confirmed blockers, safe
  fresh state and unproven hypotheses; preserve frozen identifiers.
- Seed privacy review with tracked deploy scripts, internal/recovery Compose files, agent files,
  camera/client fixtures, private-address/Tailscale references and media. These are review targets,
  not established leaks. Build inventories/exports from Git objects, never a working-directory copy
  that could include ignored live environment files or backups.
- Include historical issue-number autolinks, private-staging logs and current secret-scanning,
  push-protection and partner-notification behavior. A missed credential could be disclosed or revoked.

**Exit:** source-bound inventory, independently expected graph/files, an explicit ref proposal
(eventual `master` only by default) and concrete unknowns. No external publication or source changes.

#### PUB-01 completion record — 2026-11-16

The Owner subsequently authorized PUB-01 only. Its source pin is the committed private comparison
snapshot `b455b2adeb52d40c19c7d5516b193e2144fd1775`, tree
`6ecc46b477516e5f98f45bd77380c18c0fba5f88`. The hosted default-branch observation matched this pin.
The local plan/PUB-00 documentation commit is a separate overlay, not silently included in that
source snapshot. Neither later private development nor the eventual publication candidate is cleared
by this point-in-time inventory.

The admitted lanes ran serially: Git metadata, source/documentation dependencies, then hosted
metadata. No security scanner, dependency audit, export, clone, install, image operation or production
access ran. Scratch remained uncreated. Accepted and rejected private evidence together remained
below 20 MiB, within the 32 MiB retained-text limit; disk reserve and ownership/mode checks passed.

| Inventory | Source-bound observation |
| --- | --- |
| Original graph | 2,064 ancestor commits |
| Included history proposal | GPL-baseline root plus 304 subsequent commits: 305 original nodes to account for |
| Current source tree | 4,123 file/blob entries and 164 directories; 4,287 entries total |
| Historical path/version catalogue | 8,876 distinct path/mode/type/object combinations across all included trees |
| Historical coverage | 1,067,575 tree entries observed; 12 historical paths absent from the source tip |
| Raster/video file extensions | 334 entries: 14 JPEG, 316 PNG, 3 WebP and 1 MP4; provenance/content unassessed |
| Commit metadata | 151 signature headers present, not cryptographically verified; one nonstandard committer identity requires the approved private disposition |
| Cutoff edges | One post-baseline edge into excluded ancestry; the previously identified boundary normalization remains necessary |
| Local ref/worktree observation | 71 refs, 63 local branches and 32 worktrees; 50 ref tips have commits outside the pin, and one ref is based before the GPL baseline |

The ref proposal remains **`refs/heads/master` only**. All other refs/worktree work stay private by
default; nothing was deleted, migrated, merged or rewritten. Ref/worktree counts are mutable local
observations, not publication eligibility or future fixed acceptance counts. Per-commit trees,
parents, identities, message hashes, signature-header flags and path/version records remain private.
The included-tree catalogue found no attribute, submodule or LFS configuration files; LFS pointer
payloads, media dimensions/EXIF and provenance remain unassessed rather than declared absent/clear.

Every current source file received an initial disposition. Runtime/contracts, vendored code and
brand/demo material remain pending relevant audits; agent personalization and potentially real media
require Owner review; operational examples/history are targeted sanitation candidates; fixture records
need synthetic-provenance review. These are review queues, not findings that the files are safe or
contain secrets. Live environment/data/dependency/cache files and Git coordination/evidence stores
are excluded by contract, not copied from the working directory.

The source dependency map independently checked 46 reported paths and byte-matched the advisory
worktree reads to the pin. Filename-only reference inventories cover repository/registry URLs,
comparison bases, ancestry, Git-private state, and private-network/host-path candidates in selected
textual tip source. Historical versions are catalogued but their content has not been audited.
All 971 lockfile `resolved` entries identify the public npm registry; this is neither dependency
security nor license clearance. Python requirement metadata was inventoried without an audit.

Confirmed migration seams remain:

- Full-gate capture and ordinary first-push/source inspection need a qualified comparison/remote-base
  path before an independent empty target can work; missing/skipped/self-comparison proof is invalid.
- Source preparation still requires the excluded original ancestry anchor; the reviewed new-root
  contract and real-graph tests are future work.
- Old ledger revisions cannot satisfy new-lineage historical release planning. Preserve ledger bytes
  and the private old-lineage verification context; qualify actual fresh-home paths in PUB-05.
- New source operations appear compatible with fresh coordination state once remote master exists;
  admin/closeout flows require newly qualified anchors. These are source-inspection conclusions, not
  fixture passes. Reservation-v2 activation and real deployment/rollback paths remain held.
- Newcomer prerequisites omit Node/npm while the documented startup invokes them. Contribution and
  private vulnerability-reporting entrances are absent at the pin; author them only in approved work.

Hosted observations are metadata-only GETs, with no logs, issue/PR bodies, environment values,
credentials or package contents copied:

- The original repository remains private, unarchived, with three remote branches, no tags, no open
  PRs and eight open issue records. Existing issue/release/automation history stays private by default.
- One active repository-owned manual workflow and two active GitHub-managed dynamic Copilot workflow
  records were observed. The closed tracked-YAML guard does not describe all platform-managed
  automation; PUB-07/PUB-08 target approval must explicitly cover both. No current policy was changed.
- Existing Actions metadata reports 1,256 runs and one artifact; only count/latest metadata was read.
  One environment and no self-hosted runners, hooks or deploy keys were returned by the scoped reads.
  No wholesale transfer of those hosted surfaces is proposed.
- Both existing container-package visibility reads returned private. Package linkage/access inheritance
  was not established and must not be inferred from that result.
- Protection/ruleset reads returned HTTP 403. The proposed public-home and Pages lookups returned
  HTTP 404; the original repository's Pages/wiki flags were false. Do not infer target name
  availability, resource absence or effective protection from inaccessible endpoints. Secret-analysis
  configuration was not returned; current defaults/partner notification remain a later verification.

The supported source-status path was inspected as non-creating and exercised read-only. It reported
203 historical operations: 198 verified outcomes, four unknown and one rejected; owner liveness was
unknown for all. No recovery, reconciliation, cleanup or absence-of-active-work claim followed.
The historical unknowns must remain explicit before handoff. Toolset location resolves worktree-private;
this does not claim a prepared toolset or full acceptance.

Private canonical evidence is sealed by `inventory-manifest.json` under the private PUB-01 run within
`<git-common-dir>/public-source-launch/`. Its SHA-256 is
`e200ac0d72a2820dbe96784c07a53eebb444f0dc0601d9dcaa3e85523ad9577f`.
It binds 11 canonical artifacts and the pinned inputs; raw filenames, metadata, source maps and host
paths remain private. Two rejected tool attempts remain separately retained. Parent checks caught
incorrect tip projection, ref direction and signature metadata; only corrected canonical data passed
the independent graph/projection/reference checks. A failed retained-child admission was cancelled
after native-idle confirmation before another context continued; no inventory lanes overlapped.

**Remaining unknowns:** content/privacy/secret/vulnerability/license clearance; historical content
patterns; media and LFS payloads; inaccessible hosted protections/target/configuration; package
inheritance; historical operation outcomes; and real new-home/old-lineage fixture acceptance.
PUB-01 closes the bounded inventory requirement by recording them, not resolving them through
unauthorized audits or operations. PUB-02 and all later activation holds remain unchanged.

### PUB-02 — Read-only audit lanes

**Lane A — Privacy/secrets:** use a pinned local scanner and scoped content/path/metadata review across
the baseline and every included later version. Cover deleted material, identities, media and indirect
disclosures. Qualify scanning with synthetic positive/negative and introduced-then-deleted sentinels.
Record skips and limits; no blanket baseline of real leaks. Keep raw findings private/redacted.
A discovered live secret triggers separate incident/rotation escalation, not silent credential changes.

**Lane B — Licensing/dependencies:** establish publication authority for included first-party work;
inventory vendored code, fonts, icons, images, notices and locked dependencies. Obtain current npm and
approved Python findings; do not reuse old counts or run automatic audit fixes. Separate exploitable
publication blockers, required licensing repairs and reviewed follow-ups. Container/base-image
redistribution clearance is a later image-publication concern unless material is actually bundled here.

**Lane C — Documentation/contributor safety:** retain safe contracts, welfare caveats and durable
decisions while classifying private operational material. Define Owner-controlled integration,
attribution, support limits and a private vulnerability channel. Templates must warn against posting
raw care records, private photos, setup tokens, environment files or unredacted diagnostics. Review
existing synthetic screenshots for content/provenance; do not start a redesign or screenshot campaign.

**Lane D — Continuity/automation:** classify prior rename and CI-policy dependencies; trace the full
gate, bootstrap and source-lineage seams. Design the smallest public check contract and resource bounds
without changing workflows or executing untrusted code.

**Exit:** reviewed sanitation/identity rules, source-bound findings, rights/asset dispositions and
bounded implementation proposals. Blockers prevent hosted upload, not unrelated private development.

#### PUB-02 partial audit checkpoint — 2026-11-16

This checkpoint is bound to the same committed source and tree as PUB-01. It records completed
read-only work and actionable findings, **not** a passed secret scan, blanket rights/privacy clearance
or completion of PUB-02. No source remediation, dependency upgrade, history rewrite, hosted write or
production operation has been performed.

The audit admission allows two lightweight reviewers, one audit process at a time for heavier work,
120-second command batches, 32 MiB retained private evidence, 256 MiB private scratch and a 12 GiB
free-space reserve. This is a bounded local work profile, not a new scheduler or global configuration.
No controlled toolset was provisioned, lock reclaimed or application validation run.

| Work performed | Evidence and limits |
| --- | --- |
| All-version byte-pattern support | All 7,161 unique included blobs, 233,478,777 bytes; 3,613 candidate markers and 18 in-memory calibration cases. This helper is not the mature secret scanner required by Lane A. |
| Contextual triage | Parent reviewed 306 redacted context groups representing 724 targeted marker occurrences; strict email-domain classification checked all 810 email-shape markers. Credential field names alone are not secrets or clearance. |
| Commit metadata | All 305 included commits: full-message pattern pass, 305 redacted subjects read and 610 author/committer identity fields classified. Matches were 176 issue-autolink occurrences on 174 lines, not secret clearance or human review of every message-body line. |
| npm advisory query | Existing npm queried the pinned manifests with scripts disabled and isolated configuration/cache. It reports 47 vulnerability entries: 2 critical, 14 high, 22 moderate and 9 low. These are provider aggregates, not 47 independent CVEs or confirmed live exploits. |
| npm license declarations | All 971 locked nodes matched: 872 installed manifests and 99 exact-version registry records with matching integrity. No source-only metadata objection was identified; this is not blanket redistribution/legal clearance. |
| Python metadata | Three exact vision pins queried. Pillow returns 58 advisory records, not 58 independent issues/severity ratings; representative preconditions were checked, not all applicability. Sensor/test requirements remain unpinned and unresolved. |
| Historical media headers | All 730 unique media blobs, 62,723,395 bytes: 40 metadata-present candidates, 686 plain-empty observations under supported inspection, and 4 unsupported inputs (3 ICO and 1 video container). No pixel decoding or EXIF-value extraction by this helper. |
| Visual inspection | 50 specific current/historical image inputs viewed, including deleted baselines and a binary email-pattern candidate. No clearly readable credential or actual photography was identified in that subset; historical provenance, fine text and rights are not thereby cleared. |
| Continuity/public-check design | A bounded initial-publication/comparison contract and fixture matrix were reviewed. No resolver, journal operation, workflow, target setting or runtime fixture was implemented or qualified. |

Reviewed sanitation and retention findings:

- **Identifying paths and operational literals:** Owner-home candidates occur in 53 historical blob
  versions, 29 present at the pinned tip. Replace actual personal prefixes in every included version;
  use neutral documentation/test paths or reviewed parameterization for code/defaults. Do not move
  live data, rename existing installations or weaken privacy tests. Historical operational endpoint
  and SSH-target literals need neutral examples while preserving procedures, outcomes and digests.
- **Network/email false positives:** preserve generic bridge examples, camera private-network CIDR
  policy, mock/rebinding/rate-limit vectors, public attribution and reserved example addresses.
  Internal synthetic account identifiers must not be rewritten as personal contacts. Heuristic
  classifications are not authority: SSH targets misclassified as maintainer email need operational
  handling. Do not regex-edit compressed images or treat every private-range literal as a secret.
- **Historical licensing wording:** two retained versions of `THIRD_PARTY_NOTICES.md` contain an
  unsupported prior-project MIT-distribution claim that the current notice omits. Remove only that
  claim everywhere retained; preserve the settled GPL baseline, third-party scope and valid notices.
- **Fixture markers:** the four private-key markers are confined to three test/fixture sources.
  The camera fixture has a self-issued reserved-test certificate, test-only observed references and
  loopback HTTPS use; other markers are selective-exclusion/pilot canaries. No private credential
  was tested. Any eventual scanner exception must bind accepted provenance and the exact
  object/rule/fingerprint, never ignore a test directory wholesale. External reuse is not established.
  Preserve synthetic EXIF/comment/XMP/ICC canaries and their removal/rejection assertions. The two
  identifying-metadata byte markers are file content in `tests/media-thumbnail-worker.test.js`, not
  Git commit-metadata findings; all 3,613 original markers came from blobs.
- **Historical identities and messages:** 304 author fields use the approved noreply identity; one
  uses the known private Owner alias. Committers comprise 153 approved noreply fields, 151 GitHub
  fields and that same one private alias. Apply the approved mapping to **both author and committer**
  fields of the affected commit while retaining reviewed historical names and attribution. Handle
  issue autolinks under the existing reviewed reference policy. No tag payload is in the approved
  included-ref scope; adding one requires its own metadata/content review.
- **Media metadata:** generic SVG title/description or editor metadata and identical JPEG comments
  are not automatically leaks. Preserve accessibility and required rights/attribution. Hold unsupported,
  unverified or genuinely identifying payloads for provenance review or quality-preserving synthetic
  replacement; do not blanket-delete assets or alter vector geometry.
- **Newcomer/contribution guidance:** the Node/npm prerequisite gap and missing contribution,
  vulnerability-reporting and safe-template entrances require PUB-04 work. Do not bypass Compose
  checks, invent a private contact or claim GitHub private reporting is enabled. Keep private-network,
  optional-AI, backup and non-veterinary safety language intact.

Dependency dispositions are source-conditional, not claims about the live installation:

- Qualify patched proxy-address/parser behavior before relevant hosted app activation. The critical
  proxy advisory needs a malformed IPv4-mapped IPv6 trust subnet, not every proxy configuration;
  JSON parsing before authentication makes anonymous malformed/compressed-input regressions important.
- Better Auth's audited generic OAuth/device/Drizzle endpoints are not evidenced through the
  passkey-only, non-mounted integration. Keep existing auth/passkey activation holds and qualify the
  dependency/API surface before activation; default-off is not a universal vulnerability exemption.
- SMTP parser/delivery findings remain a gate for SMTP-enabled operation; no actual mail settings
  were read. Public fork-input parsers need qualification before hosted checks/builds are activated.
- Pillow requires patched compatible wheel/platform qualification or a hold on affected image paths
  until applicability is established. Three sampled specialized advisory paths were not evidenced;
  the remaining records are not cleared. Empty NumPy/OpenCV advisory responses are not assurances.
  No sensor/hardware environment or Python transitive resolution was installed or audited.
- Preserve MPL-2.0, CC-BY-4.0 and dual-license obligations by distribution scope. The lock references
  packages; it does not bundle all 971 of them. Existing vendored MIT notices are useful but partial;
  specific artwork/contribution authority remains a before-upload disposition, not a new license grant.

The parser/proxy findings also warrant normal private-security triage now, separately from publication
timing. A matching repository head does not establish the running image or its configuration exposure.
No live checks, dependency remediation, credential action or service operation is authorized here.

The continuity proposal reuses the already base-generic gate snapshot rather than editing every
checker. An initial-only binding must safely verify actual manifest bytes, complete E0 graph/tree
expectations, recipe, fresh target/Owner acknowledgment and independent exact-candidate review—not
trust arbitrary IDs. A binding digest distinguishes initial receipts; normal source/policy changes
still invalidate existing receipts. Initial portable receipts must not imply hosted qualification.
An explicit closed journal/delivery operation is needed for an empty target; desired remote state is
not attributed effect or recovery authority. Git's target-ref compare-and-swap and the hook's advertised
zero bind creation of master, **not** atomic absence of every other ref. Require an exclusive approved
target window and exact all-refs/private/default-branch postconditions; uncertainty blocks publication,
never triggers automatic replay, deletion or reclaim. Actual implementation, allocation-guard behavior,
new-home anchors and hosted command prerequisites remain future qualification work. Platform-managed
Copilot automation stays outside the tracked-YAML guard and needs explicit target approval.

Private partial evidence is now bound by `partial-evidence-manifest-v2.json` under the private PUB-02 run in
`<git-common-dir>/public-source-launch/`; SHA-256
`2dc2c055fb1692e8b1e0368dead50e3ccb0c8f3d684347c8793e16e1a92c8452`.
Its 31 artifacts include the original 25, the unchanged original seal, three commit-metadata reports,
independent metadata checks and the revised partial checkpoint. The original seal remains
`4c89c88d311d7b04dd9bc9d850752ee3785d1fe8c9bcf87018a40611938d7a52`.
Neither seal grants publication/release authority. Incomplete helper attempts and earlier partial
reviews remain private; the revised checkpoint reconciles later coverage and limits.

**Residual dispositions, not cleared by the scanner:**

- The mature scan of included file content **and separately supplied retained commit messages and
  identity metadata**, calibration, private triage and independent review remain required for PUB-02
  completion. Ordinary Gitleaks Git diff scanning does not cover commit-message text automatically.
- The private vulnerability-reporting channel remains an Owner choice for PUB-04 guidance and before
  hosted publication; no channel is claimed enabled and no contact address is invented.
- Three ICO inputs and one video container remain unassessed. Remaining historical pixels/fine text,
  asset provenance/rights and specific contribution authority require disposition before upload;
  retain the hold until inspection/provenance or a reviewed quality-preserving replacement resolves it.
- Seven unpinned sensor/test requirement lines and platform/transitive Python profiles remain unresolved.
  PUB-04 must qualify them before the relevant hardware/image/build or untrusted-input activation;
  the sampled Pillow review is not clearance of its remaining advisory records.
- Recorded identifying-literal, historical-notice and continuity findings still require their later
  remediation/qualification gates. Finishing an audit does not implement those changes or start PUB-03.

**Current blocker:** no mature secret scanner is installed. Approval was requested for a private
Gitleaks 8.30.1 binary, archive SHA-256
`551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb`.
It has **not** been downloaded, run or calibrated. Do not substitute the limited pattern helper for a
passed secret scan. Once approved, recheck admission/integrity, calibrate positive/negative and
introduced-then-deleted cases, scan the exact included content and retained commit metadata, triage
redacted findings and complete independent review before recording PUB-02 complete. Preserve the
residual dispositions above. Source remediation and PUB-03 onward remain held.

#### PUB-02 scanner qualification checkpoint — 2026-11-16

The Owner approved private Gitleaks 8.30.1 provisioning and execution. The downloaded archive matched
the previously proposed SHA-256, and the extracted binary reported the exact version. No project
dependency, global tool/configuration, application code, hosted setting or running installation was changed.

The private plan covers 7,207 distinct blob/path inputs for the 7,161 included blobs, plus 915 separate
author-line, committer-line and message records for 305 commits: 29 file batches and 4 metadata batches.
Fresh Git content hashes and the exact input inventory were independently checked. The audit-only
configuration retains all 222 pinned rules, removes default allowlists and four content-rule path
gates, and preserves the filename-only rule. These are preparation proofs, not secret-scan results.

One real 11-case synthetic calibration completed and failed closed. All owned processes settled,
the synthetic inputs were cleaned and no raw canary escaped into retained output. The failure and
its exact wrapper were preserved rather than overwritten. Runtime checks exposed automatic loading
of target-root ignore files, silent ZIP skipping with archive traversal disabled, and a Git diagnostic
about finding hyperlinks rather than skipped content. Batch-layout isolation and explicit limit
accounting were corrected without relaxing archive/decode limits. A partial control result is not a
clean scan.

Pinned-source inspection accounts for all 14 registered archive/compression format files. Gitleaks
passes no content stream to archive identification, so that path is filename-only; the complete
case-insensitive basename/extension predicates match none of the 7,207 source inputs. Content MIME
skips use a separate observable branch. The repaired controls require individual accounting for a
neutral-name LZIP input and a name-only Brotli input as well as the original PDF/ZIP controls. The
private wrapper and this bounded correction have independent approval, conditional on fresh exact
calibration passing its current binding. The repaired calibration has not yet run.

No real source or retained-metadata scan batch has run. A separate active full gate currently blocks
the next heavy qualification attempt; no foreign lock was changed or reclaimed. Resume only after
fresh resource admission, exact passing calibration and independent verification of material changes.
One stock native five-minute recheck also found a matching live gate owner; no recurring polling or
automatic retries remain scheduled. The scanner approval is settled, not a permission blocker. The
existing gate must release its reservation naturally; neither unrelated private work nor its cleanup
may be interrupted to make this audit proceed.
The original partial seals remain unchanged; later qualification evidence does not grant completion,
source-remediation, publication or operational authority.

This qualification checkpoint is sealed privately by `partial-evidence-manifest-v3.json`, SHA-256
`a6f198e18562c5ad935c8d28a926d799e3883f38c968e2b1bf511821aa345616`, covering 63 artifacts plus
hash-bound external tool files. It retains the earlier seals and failed calibration, marks PUB-02
incomplete, and confirms that no passing calibration or real batch result exists. Synthetic test
inputs are cleaned; the verified private tool remains available for authorized resumption.

#### PUB-02 residual dependency triage checkpoint — 2026-11-16

This independent light lane advanced while the mature scanner was resource-blocked. It did not
install or update a package, run application tests, inspect live configuration/data, or lift any
activation, public-fork, publication or operational hold.

All 58 retained Pillow records are accounted for as **42 alias-connected advisory groups**, not 58
independent bugs: 39 primary GHSA records and 19 PYSEC records, including 16 mirrored pairs and
three PYSEC-only primary records linked to GHSA identifiers. Official metadata matched all 42 groups:
5 critical, 24 high and 13 medium; the affected ranges include declared Pillow 12.3.0 and each lists
13.0.0 as first patched. That version remains a qualification candidate, not an authorized upgrade
or evidence of the version actually installed in any running worker.

Reviewed source-level distinctions and priorities:

- **Two EXIF entry points:** generic uploads and resident-photo uploads both reach the shared
  `Image.open`/`_getexif` subprocess after only a three-byte JPEG magic check. Client MIME and the
  25 MiB request cap are not full decoder validation; wall/output caps are not explicit child memory
  or CPU limits. Keeper authorization is conditional on Local Auth being enabled; live settings were
  not read. Demo uploads skip EXIF. The subprocess supplies no explicit isolated-interpreter or
  minimal-environment options; the normal spawn chain inherits its environment, with optional source
  lease metadata added rather than general environment sanitization.
- **Thumbnail processing:** CPU/address-space/file limits precede Pillow import, and the worker uses
  isolated-interpreter flags and a minimal environment. It nevertheless performs full JPEG pixel
  decoding, which is an evidenced operation for the critical JPEG decoder advisory—not proof of a
  working exploit or live exposure. Those limits do not establish filesystem/network containment.
  Fresh RGB output avoids forwarding source ICC/comment metadata. JPEG factory selection can yield
  MPO; the traced path processes the initial frame without a later-frame seek.
- **Stabilization:** Pillow identifies headers/dimensions before the application pixel ceiling;
  OpenCV separately decodes pixels before the mismatch check. GIF/XBM open-time parsing and TIFF
  first-IFD parsing are evidenced operations for matching frame bytes. Camera-prefix/`.jpg` selection
  and hash checks do not prove content trust; actual frame-writer authority and trigger inputs remain
  unverified. OpenCV's codecs and any bundled OpenJPEG need separate qualification, not an assumption
  that a Pillow patch clears them.
- **Other advisory groups:** operation-specific PDF, EPS/Ghostscript, TIFF encoder, later-frame and
  named native-API conditions were mapped as not evidenced or explicitly unresolved in the reviewed
  paths. Header inspection is not interchangeable with pixel decode. These are bounded dispositions,
  not package-wide negative proofs. The JPEG and open-time parser priorities warrant separately
  authorized private-security triage now, not only at public-launch time.
- **nanoid:** the traced build/tooling caller resolves the CommonJS non-secure export and supplies
  the positive constant `6`; the reported negative/zero-size preconditions are not evidenced there.
- **brace-expansion:** corrected nested and root minimatch paths were traced through Archiver,
  Archiver-utils and zip-stream. The reviewed append/file/symlink calls do not supply caller-controlled
  glob patterns. The archive helper still returns the raw finalized Archiver object; safety is not
  structural API hiding. These findings do not clear unreviewed callers or lift parser/fork holds.

All 42 group dispositions and both npm-family conclusions have independent source review, with the
specified open-time path corrections confirmed against tagged upstream code. Runtime interpreter,
wheel, codec and configuration verification, exploit-specific inputs and remediation remain separate
PUB-04/private-security work. The exact mature secret scans and final PUB-02 completion review are
still unperformed and resource-blocked.

Private partial evidence is sealed by `partial-evidence-manifest-v4.json`, SHA-256
`03414a1f0f58066767e46949bc0456de831322cd01b78f7bcf6950718fc57aca`, covering 75 artifacts while
preserving all earlier seals. It explicitly retains incomplete status and grants no clearance.

#### PUB-02 read-only audit closeout — 2026-11-17

The audit stayed on source `b455b2adeb52d40c19c7d5516b193e2144fd1775`, tree
`6ecc46b477516e5f98f45bd77380c18c0fba5f88`. After serialized heavy-work admission became available,
Gitleaks 8.30.1 passed all 11 repaired calibration cases. No prior failed calibration or partial
checkpoint was overwritten. All 33 planned batches returned redacted records for 8,122 inputs:
7,207 blob/path inputs and 915 separate message, author and committer records. All four metadata
batches had no scanner matches; among file batches, 28 recorded findings and one remained partial.
No timeout, overflow, parse error, scanner warning/error or unmapped skip was observed. That does
not make either the collection or the retained history clean.

- **Coverage exception:** the only mapped nonempty MIME skip was the bundled Phosphor WOFF2 font.
  The pinned blob matches the official Phosphor web v2.1.2 regular artifact by exact Git blob ID
  and length; its local SHA-256 and WOFF2 header were also verified. This accounts for the skipped
  object, not its decoded contents, general binary coverage, or asset rights. The original partial
  batch remains unchanged, and the scanner wrapper still refuses final acceptance.
- **Finding dispositions:** all 3,742 reported rows were bound back to their rule, source object and
  location. Exact match context identified 1,002 JavaScript identifiers/member references and three
  markup control attributes, not credential literals at those locations. The remaining 2,737 rows
  stay on hold: 2,390 exact generic candidates without a non-secret proof, 340 generic rows without
  an exact raw-coordinate match, and seven specific-rule candidates. Test or fixture use is not an
  exemption; no credential was tested or rotated and no determination of live exposure was made.
  These are scanner rows, not a count of distinct credentials or confirmed incidents.
- **Before upload:** disposition held findings against the future exact candidate and requalify its
  coverage; resolve the recorded identifying literals, historical notice claim, unassessed media,
  asset/contribution rights and vulnerability-reporting channel. The sensor/test dependency profiles
  and any affected activation checks remain open. The parser/proxy and Pillow findings warrant
  separate private-security follow-up; this audit did not determine deployed exposure.

The private closeout evidence seal covers 116 artifacts, carries forward the earlier seals and binds
the calibration, all batch reports and finding dispositions. SHA-256:
`e72ce1c9c9ad6e7d263adbc23ca1a2b813f1e341330226369bbcf8701c976435`.
No detailed findings or material identifiers from the private triage are included here. The bounded
audit can close with open findings; remediation, rehearsal, disclosure and deployment are not
approved by this result.

### PUB-03 — Independent graph and export rehearsal

Requires inventory, a draft reviewed sanitation/identity policy and safe private storage. Final human
clearance of original bytes removed by sanitation is not a prerequisite to a private offline rehearsal;
final clearance covers every exported reachable object and publication surface before upload.

- Use a repository-specific graph verifier with a small negative-fixture set, not a generic rewrite
  platform. Reject unapproved outside parents, omitted/extra nodes, wrong trees/refs and self-consistent
  wrong manifests using independently known expectations.
- Planning inspection identified a boundary merge, `ace555f1`, whose excluded first parent is
  `d0497809` and whose tree equals the GPL snapshot. Resolve and verify full OIDs at the pinned source;
  map approved excluded edges to the root, deduplicate identical parents and retain the normalized
  merge as an empty single-parent node. Disable automatic empty/degenerate pruning. A newly merged
  pre-baseline branch changes the boundary contract and stops export pending explicit review.
- Use GPL commit `L` as the sanitized synthetic root. Compute promised later nodes from the whole
  graph, never first-parent history or dates alone. Classify every crossing so excluded ancestry or
  pre-GPL license-bearing snapshots cannot return through side parents.
- Retain every promised later node, including tree-identical/empty commits. Document normalization;
  dropping a promised node requires a new decision, not a tool default.
- Apply approved sanitation to all included snapshots and metadata, not only the tip. Preserve other
  source/patch content exactly. Do not silently change historical license/ownership assertions.
- Produce deterministic metadata, private maps and independent expected manifests. Repeated identical
  inputs/tools/recipe must reproduce the graph/trees or expose explained nondeterminism before reliance.
- Assemble a clean independent object store with only allowed reachable objects. Do not reuse the
  original Git configuration, credentials, alternate stores, replacement refs, grafts, reflogs or
  private refs. Verify a fresh independent clone/bundle, not only the rewriter's workspace.
- Qualify the shared full-gate/pre-push comparison mechanism before claiming any exported full gate.
  Exercise distinct `E0`/`E` with meaningful negative comparisons, including a migration ratchet/debt
  regression. Rehearse first push to an empty local bare target and a normal follow-up push; confirm
  comparison-sensitive commands actually checked the intended delta. No hook/ref/ancestry bypass.

**Exit:** reproducible offline export, independent graph/file accounting, small red/green fixture set
and qualified gate/bootstrap mechanics. This is diagnostic evidence, not hosted-upload authority or a
current final-candidate full-gate receipt.

### PUB-04 — Portable readiness PRs

- Use ordinary private PRs for cohesive improvements useful even without publication. Prefer shared
  behavior-neutral graph tests and comparison/lineage mechanics under the unchanged private contract,
  keeping one implementation and a small `M`. Do not activate public semantics on private master.
- Preserve tracker histories and record superseding decisions explicitly. Keep this tracker/index
  current; do not copy private evidence or expand always-loaded guidance with execution narration.
- Rehearse installation in a fresh isolated environment without workstation conveniences, real
  records, private mounts, sensors, SMTP or providers. A disposable local image build is not image
  publication or permission to restart a shared runtime; preflight resources first.
- Scope real security repairs separately, add owning tests, run cheap/focused checks first, then the
  existing mandatory private acceptance and independent review. No broad cleanup or weaker gates.
- Do not prematurely change private CI, source origin, live source labels/settings, the authoritative
  ledger or the original ancestry guard merely to make a rehearsal pass.

**Exit:** approved portable changes, or an explicit deferral into the isolated candidate. New merged
content becomes the next audit delta; private development remains active.

### PUB-05 — Public-only migration candidate

#### Source and documentation identity

Use `scripts/release-ci/evergreen-rename-manifest.js` to classify occurrences. Change live public entry
points and source labels deliberately; retain cleared historical/private URLs as historical evidence
where harmless, valid old registry references and frozen identifiers. Avoid a broad URL-rewrite/count
maintenance project. Repair necessary navigation, project metadata and contractual links after
redaction; do not delete requirements to fit a budget.

Handle historical issue-number autolinks in both commit messages and docs through the reviewed metadata
policy; they must not falsely identify unrelated future issues. Keep private originals in the map.
Create no target issues/PRs before initial history upload, but do not mistake that temporary mitigation
for a permanent autolink fix.

#### Release and maintenance continuity

Use the new synthetic root as the fixed reviewed anchor after independently expected content proves the
required implementation. Record its ID in `M` to avoid a self-referential root hash. No arbitrary-root
allowance or caller override. Keep old ledger bytes/revisions unchanged; no reset, SHA rebinding or new
ledger authority. Future authorized reservations may name new-lineage commits.

Maintain two bounded contexts:

1. **New home:** rewritten refs and fresh coordination state for new maintenance operations.
2. **Private historical context:** original objects, tracking refs, ledger and relevant historical
   records for old-release identity-plan, preview and rollback evidence.

Document which commands use which context. Do not import old ancestry or common-dir authority into
public source/CI. Real-graph tests must prove approved preparation succeeds without the original anchor;
wrong/missing anchors, unrelated roots, rejected revisions, dirty sources and quarantined versions fail;
exact worktree identity, immutable old ledger bytes and duplicate-version refusal remain enforced.

Qualify actual source inspect/push/PR/merge and reservation paths from fresh-state fixtures with synthetic
reservations only. Do not copy old pins, receipts, admin grants or recovery registries. Trace admin,
reservation-v2, closeout and recovery consumers to identify only actually used paths needing a fix,
explicit hold or historical context—not a rewrite of every matching module.

The latest pre-cutover release must retain non-mutating plan/preview/rollback-evidence checks in the old
context. Missing proof blocks archival, not authorizes weaker checks or a real rollback. If publishing
unchanged ledger metadata is itself a privacy blocker, hold that portion for a reviewed continuity
design preserving private authority and version uniqueness; do not silently redact or reset it.

#### Public CI policy

Implement workflows, the deliberate closed-schema amendment, owning regressions and documentation
together. Reuse the canonical command manifest rather than duplicating test inventory. Declare whether
each hosted check is feedback or complete acceptance; a cheap subset never replaces `npm run ci:all`.
Current full local acceptance remains mandatory unless equivalent policy is explicitly reviewed/adopted.
A hosted full gate first needs real native/toolchain qualification with unchanged thresholds.

Use ephemeral GitHub-hosted runners, minimal read-only tokens, no persisted checkout credentials,
reviewed action SHAs, bounded timeouts, superseded-PR cancellation and controlled artifact retention.
No private packages, deploy keys, tailnet, production mounts or self-hosted untrusted execution. No
privileged `pull_request_target`/`workflow_run` bridge for untrusted code/artifacts. Prefer no cache until
trust separation is qualified. Approval settings alone are not a sandbox.

Test benign/failing proposals, workflow modification, permissions, artifacts and logs. **Adversarial or
malicious PR tests run only in fixtures or a separately approved disposable repository, never the
eventual public target.** Treat target branches, PRs, check runs and logs as potentially durable future
public records; PRs generally cannot be deleted by repository owners, and current platform rules must
be rechecked. Only intended, cleared, benign records belong on the target, including the PUB-09 fork
test. Do not rely on later deletion to erase them.

Private CI/access stays unchanged. Exact external activation requires target-bound approval.

**Exit:** minimal public migration patch, current reference/project/CI inventories, focused evidence and
independent security/architecture review. No publication, real reservation, package access change or
production operation.

### PUB-06 — Dormant rolling readiness

- Refresh only when requested, after an agreed meaningful development batch or before a real handoff
  candidate—not on every private commit or a new schedule. Pin fresh source and enumerate graph,
  metadata, content, policy and consumer deltas.
- Rerun complete automated candidate scans; reuse only valid contextual human review. Rebuild `E0`
  and reapply minimal `M` locally. No merges onto a prior public-migration tip and no hosted refresh.
- Keep a concise readiness summary: cleared source identity, outstanding deltas, blockers, qualified
  components, resource needs and approvals. No fake percentage or permanent green-rehearsal claim.
- If work pauses, retain safe evidence. No watcher, automatic public push or launch obligation.

**Exit:** may remain here indefinitely while private features/releases continue. Leaving requires
explicit interest in a real staging/publication candidate.

### PUB-07 — Empty-target preparation; no hosted source

- Prefer delaying target creation until near handoff. Recheck desired name, Owner identity and actual
  visibility/ruleset/package semantics. A 404/authentication failure does not prove name availability.
  Do not silently select a different name or repurpose the old repository.
- If separately authorized, prepare the new private target empty: no source push, issues/PRs, copied
  secrets, keys, private runners, webhooks, environments, Pages, wiki, releases or other write
  automation. Actions stays disabled until the exact policy is admitted. No public placeholder/fork.
- Rehearse first/follow-up delivery on local disposable remotes with the qualified comparison
  contract. Prepare exact hosted checks/settings and cost limits for PUB-08; no repeated private
  workflow runs or hosted snapshots during development.
- Record the stage-once rule and surface inventory. A later mechanical rebuild requires a new
  staging decision; non-fast-forward replacement or cleanup is not implicitly authorized.

**Exit:** approved staging specification and optionally a correctly configured empty private target.
No source upload, merge/reservation freeze or requirement to proceed.

### PUB-08 — Final handoff, local acceptance and stage once

- Agree on a bounded handoff window and one integration owner for old-home merges, source delivery
  and reservations. Do not stop production, sensors or backups. Coding continues on preserved branches.
- Reconcile pending work, versions, deliveries and integrations; settle or explicitly defer each
  in-flight operation. Do not cancel others or carry their changes implicitly. Retain the old-lineage
  verification context before switching the source home.
- Pin `S_final`, refs, sanitation/identity/recipe/tool/patch identities. Rebuild `E0_final`, apply
  `M_final`, independently verify `E_final`, rerun complete exported-content/metadata scans and clear
  affected human-review deltas. Keep active non-allowlisted branch work private.
- Run cheap/focused checks and exact local full acceptance with qualified `E0_final` versus distinct
  `E_final`. Verify every comparison-sensitive check ran. No missing, skipped or self-equal migration
  proof, private receipt transplant or fabricated tracking history.
- Independently review exact privacy/security and graph/tooling artifacts **before** hosted source
  upload. Review/gate success alone is not target-write authority.
- **Stage once after local acceptance.** Push only cleared allowlisted source through the approved,
  qualified path. Staging is not a gate exemption; every permitted push needs outgoing-context checks
  and applicable exact acceptance/receipt validity. No manifest-only baseline-seeding bypass. Never
  upload raw audit reports, private maps or credentials.
- Qualify a fresh hosted clone, real tracking refs, protected follow-up delivery and approved checks
  with explicit private Actions cost/time limits. A private run does not prove public-fork behavior.
  Check which staging logs become public and current scanner/partner-notification behavior.
- Migration-tip corrections may be ordinary fast-forwards only with unchanged mechanical identity,
  cleared retained objects and renewed applicable review/gates. If source, `E0`, mechanical recipe or
  graph/identity policy must change, **stop for a new decision** rather than regenerate/force-push the
  staged history. Unsafe uploads quarantine the private target; ref deletion is not erasure proof.
- Release the barrier for an urgent private fix and refresh later instead of sustaining an indefinite
  freeze. Purge, deletion or repository recreation always needs explicit approval.

**Exit:** verified private staging and an exact go/no-go packet identifying all source/export layers,
refs, comparison evidence, settings, reviews, scan coverage, historical rollback-evidence path,
fresh-home maintenance qualification and incident/archive prerequisites. Public visibility still
requires fresh approval.

### PUB-09 — Publish, verify, then archive privately

- Publish only the approved target/candidate. Do not change original visibility, package access,
  live deployment source/configuration or runtime.
- Independently verify anonymous fresh cloning, refs/graph, license/notices/docs/assets, fresh install,
  contributor guidance and effective protections. Recheck settings after the visibility switch.
- Run the intended cleared, benign real fork-PR case; verify checks, failures/cancellation and absence
  of private/privileged access. Archive only after it passes, or after an explicit reviewed CI-scope
  revision—not a silent omission.
- Move only reviewed actionable issues with sanitized content and private cross-references; never
  bulk-publish discussions, screenshots, attachments or logs. Historical numbers/URLs do not transfer.
- Deliberately switch active source/delivery and required maintainer integrations. Keep existing
  images/digests, pull permissions and historical source/recovery access working. A new image or
  production migration remains separate authority, not a hidden archive prerequisite.
- From that switch, the old home performs **no merges, reservations or new source delivery**, even
  before archival. Only non-mutating historical checks remain. One new-home authority allocates source
  and release identities. Returning to old writes requires an explicit rollback decision that first
  prevents dual writers.
- Require both archive proofs: actual new-home source/reservation fixtures pass with fresh state and
  no real reservation; latest pre-cutover release identity/preview/rollback evidence remains available
  in the documented old-lineage private context. State registry/health availability separately;
  preview is not rollback authorization. Reconcile active work and obtain separate archive approval.
- Add a cleared successor notice; disable only obsolete write automation; preserve required read/pull
  access. Verify the original remains PRIVATE and is now archived.
- Reconnect continuing lanes with their owners using reviewed mappings/patches. Never force-rebase
  dirty worktrees, drop unmapped commits or delete preserved branches. Clean up only proven merged,
  clean, owned lanes under normal policy.

**Exit:** one active public source home and a private historical/recovery archive, not two active
trunks. Source publication does not assert an application deployment occurred.

## Verification commands and interpretation

The following are **future execution acceptance**, not checks claimed by recording this plan.
Define/review narrow export and comparison/bootstrap verifiers in PUB-03; their requirement does not
mean they already exist. Reconfirm owning commands against the implementation at execution.

### Graph, refs and publication coverage

```sh
git fsck --full --strict
git for-each-ref --format='%(refname) %(objectname)'
git rev-list --max-parents=0 --all
git rev-list --all --parents
git ls-files --stage
```

Compare with independent allowed-root/ref/commit/parent/file manifests. Exactly one intended root is
necessary, not proof of completeness/privacy. Check absent alternates, replacement/graft/shallow
mechanisms in an independent clone, and all intended reachable objects/metadata. Inspect LFS/submodule
content if present. No scanner exit code alone clears assets, licensing or private prose/media.

Select a pinned scanner/configuration and keep redacted output private. One possible invocation, to
verify against the chosen release before use, is:

```sh
gitleaks git --log-opts="--all --full-history --root" --redact
```

This scans patches, not all metadata/media disclosures. Record exclusions, skips, file-size/binary/
archive limits and reviewed false positives; never baseline away real secrets. Obtain current
`npm audit --json` and approved pinned Python findings where applicable, with lock/tool/advisory
identities and explicit dispositions. No automatic dependency fixes.

### Focused checks before integrated acceptance

```sh
npx jest --coverage=false --runInBand \
  tests/check-local-ci-parity.test.js \
  tests/local-ci-pre-push.test.js \
  tests/local-ci-commit-checks.test.js \
  tests/release-source.test.js \
  tests/release-ledger.test.js \
  tests/project-license.test.js \
  tests/evergreen-ev04-rename.test.js \
  tests/evergreen-ev04-rename-checks.test.js
npm run check:project-docs
npm run check:docs-size
npm run check:local-ci-parity
npm run check:evergreen-rename
npm run check:release-dry-run-parity
git diff --check
```

Add owning tests for actual export/bootstrap/lineage and affected delivery changes. Exercise real Git
objects and public entrypoints, not mocks that return success for ancestry. Compose checks belong in
an isolated fresh synthetic configuration; never copy live environment files. Use current package
scripts rather than frozen historical command counts.

### Full acceptance and newcomer proof

```sh
npm run ci:all
```

Prepare the documented controlled toolset and qualify comparison semantics **before** claiming this
command works in the independent export. Current unmodified capture requires `origin/master`. Use
the reviewed independent baseline mechanism, not skipped checks or a fake ref. Respect supported
private disk-backed scratch, validation settings, admission and receipt identity/freshness rules.
No implicit installs, borrowed dependencies promoted to full evidence, dropped visual commands or
weakened thresholds. Separately prove the documented prerequisites, first-admin/terrarium onboarding
and manual use with synthetic data and optional integrations off, never the live installation.

### Minimum negative evidence

- Omitted later node, leaked old parent, extra ref, wrong expected blob and self-consistent wrong
  manifest fail independent graph verification.
- Introduced-then-deleted secrets, sensitive metadata and disallowed paths/media are found by their
  scanner/review layer.
- Wrong/missing anchor, unrelated root, forged identity, duplicate version, dirty source and
  quarantined release fail closed.
- Exported full capture and empty-target push reject absent, changed, self-equal or skipped initial
  comparison evidence; a deliberate migration ratchet regression is caught. Follow-up delivery uses
  real tracking history.
- A regenerated mechanical candidate after upload stops for a staging decision rather than becoming
  an implicit non-fast-forward replacement or second trunk.
- Fresh-home fixtures use fresh state. Old-OID release plans use the old-lineage context; preview
  `unknown` is not counted as successful rollback readiness.
- Adversarial fixtures cannot obtain private secrets, package access, mounts, persisted runner state
  or privileged downstream execution. Failing checks remain failures.
- Drift after review invalidates relevant evidence/approvals and prevents publishing another candidate.

## Approvals and stopping boundaries

1. Recording the plan, PUB-00 setup, PUB-01 inventory, subsequent PUB-02 read-only audits and sanitized
   local documentation commits are authorized. PUB-03 through PUB-09 remain unstarted and separately
   held; new audit dependencies still require explicit approval.
2. Implementation, dependencies/persistent tooling and source PR delivery follow separately authorized
   scope and the existing repository workflow. Do not silently expand a documentation request.
3. Resolve the Agent Enablement dependency and approve the exact public CI policy before activation;
   do not require unrelated deferred projects or waive their holds.
4. Empty-target configuration in PUB-07 and source upload/workflow activation/spend in PUB-08 need
   target-bound approval. The stage-once decision does not authorize replacement, purge or recreation.
5. Agree on the final merge/reservation barrier; never impose an indefinite freeze.
6. Public visibility needs fresh exact-candidate approval after the go/no-go packet.
7. Source-home/integration switching and private archival need explicit handoff/archive approval after
   new-home verification.
8. Images, runtime restarts/deployments, keys, data/hardware operations and package access remain held
   separately even if all source-publication criteria pass.
9. The narrow historical identity exception is already approved. Carry its exact scope into execution;
   do not re-ask it, normalize away approved history or modify global configuration.

PUB-00 ownership and PUB-01 inventory are recorded above; finish the now-authorized PUB-02 bounded
audits and sanitized findings before escalating to PUB-03 or remediation. Carry the inventory's
unknowns and pinned scope into the audits; refresh identities/resources when applicable. An audit-tool
approval wait does not stop independent authorized read-only lanes. This is not blanket authority to
execute publication autonomously.

## Risks, rollback and incident handling

- **Moving source:** explicit layering, dormant refresh and stage-once timing prevent stale claims and
  a hidden second trunk. Rebuilt mechanical history after upload requires a new decision.
- **Contention:** bound resources, serialize heavy work and preserve unknown/active scratch ownership.
- **Privacy/staging:** clear all included versions and surfaces, retain raw evidence privately, and
  quarantine tainted targets. Ref deletion or force-push is not proof hosted objects/logs were erased.
- **Rights/attribution:** preserve third-party terms and approved identities; do not claim original
  signatures survived or invent earlier distribution statements. Escalate unclear rights.
- **Maintenance breakage:** qualify real graph/comparison paths and fresh coordination fixtures; retain
  old-lineage historical checks. Never reset ledger versions, import old authority or allow arbitrary
  roots to obtain green results.
- **Links/hosted records:** minimize changes while making live public instructions usable; do not
  conflate new issue numbers with old ones or generate malicious records on the eventual public target.
- **Registry/deployment coupling:** preserve existing digests/access; source migration is not package
  exposure or a runtime rollout.
- **CI abuse/cost:** ephemeral hosted execution, no private access, explicit permissions/pins,
  bounded jobs, controlled artifacts and trust-separated caches. Recheck pricing/platform behavior;
  public allowances do not imply free private staging.
- **Scope growth:** classify publication blockers versus follow-ups. No incidental redesign, delivery
  platform, installer or unrelated roadmap completion.
- **Before visibility:** retain the old active home, pause safely and remove only verified-owned
  disposable artifacts. External cleanup/deletion still needs approval.
- **After visibility:** disclosure is not reversible. Private visibility or deletion cannot retrieve
  clones/forks. Stop publication, notify the Owner and follow approved credential-rotation/removal
  procedures. Consider scanner/partner-triggered credential revocation and newly visible staging logs;
  confirm current behavior before staging. Never overwrite continuing public work with an old graph.
- **After archive:** historical source/discussions/recovery evidence remain private/readable. Unarchive
  only by deliberate decision that prevents two active writing authorities.

## Planning review and evidence limits

This section records the initial planning baseline. Later authorized PUB-00, PUB-01 and partial
PUB-02 execution evidence is recorded in their dated checkpoint sections above.

The November strategy and November 16 Owner decisions were consolidated and independently reviewed
with Copilot Claude Opus 5.5 High. Four material findings were incorporated and confirmed closed:
candidate/staging advancement, the full gate's comparison-base requirement, actual maintenance and
historical rollback continuity, and the historical identity-rule conflict. The final target-PR safety
condition and no-old-home-writes-after-switch clarification are incorporated above.

This is approval of the **plan and approach**, not implementation or operational acceptance. Private
review transcripts, host-specific paths, scratch artifacts, raw audit findings and commit maps are not
part of this tracker. Prior source/graph observations must be revalidated against pinned execution
inputs; no fixed commit/image counts are publication criteria.

No publication audit, export, bootstrap implementation, application full gate, hosted workflow,
repository visibility change, image operation or deployment is claimed by this documentation work.
Future milestone evidence must distinguish focused qualification, full acceptance, hosted verification,
Owner approval and actual production operations.

## PUB-03 offline rehearsal closeout — 2026-11-19

PUB-03 is complete within its offline rehearsal scope. This milestone supersedes earlier
unstarted PUB-03 entries; PUB-04 through PUB-09 remain unstarted and separately held.

Two independent rebuilds of the audited source reproduced the same 305-node graph; an independent
fresh clone passed strict Git verification. All promised nodes were retained, including empty and
side-branch commits. The exact approved recipe accounts for 22 replaced blob versions and 162
historical reference edits. The replaced originals are absent even from unreachable storage. The
independent file projection verified 1,356 changed historical path uses. Only the approved identity
pair was changed, and invalidated signatures were removed. Focused documentation checks passed.

The rehearsal used that verified graph as `E0` and built a distinct migration tip. Its
allocation-status test improvement passed 66 focused cases. The shared comparison path checked
baseline, incremental hygiene and migration whitespace in native disposable snapshots and the real
local pre-push path. It rejected a ratchet increase and a fixed wait, delivered the migration tip to
an empty local bare target, and refused initial-mode reuse once the target was nonempty. Genuine
tracking history then exposed a follow-up that restored the old test hazards and accepted a distinct
valid follow-up. Neither the final full gate nor the default production CLI was qualified; no
ordinary acceptance receipt or hosted update was created.

Exact test and runtime path contexts, ambiguous references, endpoint candidates, scanner findings,
and media and rights holds remain recorded for before-upload review. The private evidence seal is
`4fd55e865bb83e4d647876d921627bdb0b954c475d2628310c9c5910cdb46b9c`. Disposable stores were removed.
This checkpoint grants no authority for public staging, integration or activation.

## PUB-04 local contributor-readiness checkpoint — 2026-11-19

The Owner authorized local PUB-04 preparation, superseding the earlier unstarted PUB-04 status.
The [source install guide](../install.md) now distinguishes host Node.js and npm for the startup
helper from dependencies installed inside the image. It documents fresh project-local bind roots,
the cache ownership check, and private container staging for the chosen UID on a disposable host.
[Contributor guidance](../../CONTRIBUTING.md), private [security guidance](../../SECURITY.md), and
issue forms describe maintainer-controlled integration and safe synthetic submissions. A private
reporting channel still needs an Owner decision and verification; none is claimed enabled.

The pinned Compose guard and a separate real Compose render passed on a new example-derived
configuration with eight distinct local binds, explicit export and restore staging paths, and no
configured sensors, mail, or provider credentials. Missing `.env` and missing cache-directory
controls refused for the expected reasons. The real staging helpers created distinct private
UID-owned directories in a native fixture. The tests used no Docker daemon and ran no image build
or app. These checks do not prove a newcomer can start the app and complete onboarding.

The sealed residual audit was reconciled against its older source pin, not cleared on the newer
source. Scanner candidates and limits, exact test/runtime path contexts, historical references,
network candidates, media and rights remain held for candidate-bound review. No dependency upgrades,
live exposure checks or credential actions were performed. Full merge CI and hosted actions remain
on hold; no external contribution or workload was started.

## PUB-04 verification and private handoff — 2026-11-21

The fresh-install rehearsal supersedes the config-only limitation above. A disposable Docker host
built and started the pinned source with the reviewed install guidance and eight fresh binds.
The browser exercised initial Owner setup, synthetic terrarium onboarding, and saving a caretaker
note. The note survived reload and matched a single persisted entry. No live services or animal
records were used.

The consolidated offline export rehearsal reproduced the 315 selected commits and approved
parent relationships in two independent builds. A fresh clone passed strict Git verification.
The resolved test fixture was absent from the disposable object store, including unreachable
objects, and the separate readiness overlay matched its pinned tree. The private repository and
its original signatures were untouched. The tracked test now uses an explicitly synthetic value;
this tip change does not remove its historical counterpart from the private repository.

The offline audit refresh grouped repeated findings and narrowed the remaining scanner and
privacy reviews. An older test-fixture candidate remains a separate disposition. The Owner
confirmed bounded use of the scoped brand assets, synthetic product screenshots, and the Arcadia
demo clip. Preserve existing terms; these confirmations do not establish blanket rights, change
the clip's recorded generation method, or clear other historical artwork and contributions.

The Owner authorized rebasing, CI and delivery of this candidate to the existing private repository.
This is not an upload to the proposed public home. Before any public upload, verify the private
reporting channel, resolve remaining source and rights findings, and qualify the exact final export.
Neither the offline rehearsal nor the install proof is a full CI receipt.

## PUB-04 private source preparation — 2026-11-24

The repository-owned delivery guidance for #1067 passed independent review. The synthetic,
configuration-only check for #1123 exited 0 before and after restoring the private cache directory;
wrong cache mode and missing cache each exited 1. No dedicated Docker daemon
was available, and no build was approved in this slice. Resident-note persistence and report download
have not been independently rehearsed on an isolated clean host; #1123 remains open for that browser
proof. The earlier scoped install and offline export are historical evidence, not proof of these
stronger criteria or the current candidate.

Issue #1122 remains held for retained-history, privacy, media and rights dispositions and private reporting
verification. No new export or target write occurred; this preparation does not clear a final public
candidate, establish reporting availability, or authorize publication or deployment.

## PUB-04 clean source-install and restart proof — 2026-11-26

The first occupied enclosure now writes an authority it can read back, and the fresh source guide
initializes the format-2 marker before the first start. The initializer refuses nonempty roots or
an existing marker; it does not repair established installations or change migration and restore rules.

The exact app and install-guide tree `dc7e770cef30d54b85884aec4a05dfc1e2398bfc` was built in an
isolated Ubuntu 24.04 x86-64 VM with Docker 29.1.3, Compose 2.40.3, Node 22.23.5 and npm 10.9.9.
Browser proof used Chromium via Playwright 1.61.1. The real preflight and marker creation passed
with eight empty private binds. The browser created the first Owner and occupied synthetic
enclosure, saved and reloaded a resident note and a general note, then generated one deterministic
report. After one restart the same image, container and mounts returned healthy. Both notes and the
marker were unchanged on disk. A fresh sign-in reopened both notes and downloaded the identical
1,647-byte Markdown with zero generation requests; SHA-256 was
`54b1d20838b9bf31f857d9e8c676c0bb4a522108c18165ace2e6dc9ec62cfab4`.

The successful run followed a refused restart on the earlier epoch-only candidate and a replay
setup error that masked source permissions before the app could start. The corrected replay kept
source extraction at `022` and private configuration/data at `077`. The disposable guest and its
credentials were removed. The proof used no live data, hardware, mail, AI, or private images, and
does not lift the #1122, public export, activation or production holds.

## PUB-04 offline audit pilot checkpoint — 2026-11-27

The #1122 pilot staged 256 file and path inputs in batch 0 from a pinned private snapshot. The
scanner exited 2 with a generic refusal; no inputs were accepted as scanned. Both phases settled,
and removal of the raw scratch was verified. No retry or later batch ran.

Independent review and a mock-only CLI test verified a fixed reason code for unmatched diagnostics
without exposing raw diagnostic text, paths, or test data. No scanner executable ran in that test.
It does not identify the original refusal cause. A new real pilot requires separate review and an
explicit resource grant.

Issue #1122 remains open. Retained-history privacy, media and artwork rights, and a verified private
reporting route are still outstanding. The final public export is not qualified; target staging,
upload, publication, activation, and production work remain held.

## PUB-04 tracked Gaia mark rights inventory — 2026-11-27

This private source-only checkpoint covers 13 tracked paths at
`ee84102b679502a9a645d32b393d63f80fa7361d` (tree `739938558a355af4be652fb67a0bb8813f1a4e0e`).
It covers the active mark, favicons, and embedded copies, not every artwork or version in the
repository. Paths sharing a blob are still listed because an eventual replacement must account for
every copy. For an embedded mark, the blob ID identifies the containing file.

| Source or derivative | Tracked paths sharing this identity | Git blob |
| --- | --- | --- |
| Full source and byte-identical app copy | `brand/gaia/full.svg`, `public/assets/brand/gaia-full.svg` | `6285310ca302a69875652d2db929dce956fc971e` |
| Compact source and byte-identical app copy | `brand/gaia/compact.svg`, `public/assets/brand/gaia-compact.svg` | `99d65d9d666242eabf68264e78d10cac3b8962dc` |
| Micro source, byte-identical app copy and SVG favicon | `brand/gaia/micro.svg`, `public/assets/brand/gaia-micro.svg`, `public/favicon.svg` | `40f9c0860d05e573f3d726afe619b4fac013ea6e` |
| 16 px favicon rendered from micro | `public/favicon-16x16.png` | `7b7cf3bba8b60c69d7e64f73d45d82ea8cb3591c` |
| 32 px favicon rendered from compact | `public/favicon-32x32.png` | `b49a72787365e4715aeacd5bc4f255018b7df45b` |
| ICO containing both rendered sizes | `public/favicon.ico` | `abe0922b469381d7d899541c694b6000fecd1626` |
| Compact mark embedded for the auth screen | `lib/generated/gaia-inline-mark.js` | `f4de604824f2ec9fabdfd889b867d913ebb292ab` |
| Compact mark embedded in the splash fragment | `public/html/02-body-loading-splash.html` | `665c584ad44185bd5d6bdfe8ba2a4ce30322210e` |
| Splash fragment copied into assembled HTML | `public/index.html` | `a8a62b0b6ab6e72b85dfd19100c8c99501bf4a40` |

**Evidence and limits.** The pinned tree and [brand builder](../../scripts/build-brand-assets.js)
establish which bytes are canonical here and how their derivatives are made. The
[HTML builder](../../scripts/build-html.js) explains the assembled copy. Neither establishes
original authorship or redistribution permission. The [November 21 checkpoint](#pub-04-verification-and-private-handoff--2026-11-21)
records bounded Owner confirmation for scoped brand assets, but does not identify these exact blobs
or document the grant for public redistribution, downstream reuse, or derivative copies. Required
credit and notice terms are therefore unverified. Preserve existing attribution; do not infer a
grant or the absence of a notice obligation from [the project notices](../../THIRD_PARTY_NOTICES.md).
Keep original permission evidence private; record only the verified scope and a safe pointer here.

**Disposition for all 13 paths: exclude the existing artwork from a proposed public candidate
pending confirmation.** Recommend inclusion only after the Owner can tie permission and any required
credit or notice to these exact sources, their derivatives, and the proposed distribution. If that
cannot be established and branding is needed, propose a separately reviewed replacement for the
family, including the README reference, generated copies, and embedded surfaces. Do not remove or
replace anything in this private source checkpoint.

Brand drafts and shape-review artwork, product screenshots, demo media, fonts, and test fixtures
are outside this slice. No retained history, raw evidence, scanner inputs, or private reporting
route was reviewed. #1122 stays open; neither the inventory nor a private source gate clears an
export or lifts a publication or operational hold.

## PUB-04 rights, exclusion, and reporting decisions — 2026-12-05

At source pin `c604770816c825434b4adfaf121bce0a02be471b` (tree
`eadf0f7fffd399228d35fa4575796d6169bfa80d`), offline scanner qualification and single-file
transport checks passed in isolated sandboxes with verified cleanup:

- **Synthetic calibration (V5):** 8 synthetic controls across text, unsupported PDF/ZIP/LZIP, and
  before-scan oversize refusal passed with 2 expected detections (sanitized result SHA-256
  `3a92232caf4087b4998c8e8745e512a251316885e8120363de10a7771a72c5b3`).
- **One-file `LICENSE` pilot:** pinned `100644 blob f288702d2fa16d3cdf0035b15a9fcbc552cd88e7`
  (35,149 bytes) passed 1/1 accepted with 0 findings (sanitized result SHA-256
  `55f361110f1b426adb1dea1b4d507af31e5b430ce897c439fed58d0988f585d9`). This proves current-tip
  plain-text file transport only; prior batch 0 remains 0/256 accepted and no retained history is
  cleared.

A read-only inventory at `c604770816c825434b4adfaf121bce0a02be471b` catalogued 405 tracked media,
artwork, and font files (30,070,628 bytes), verified 18 vendored files under `public/vendor/` and
`public/assets/fonts/Phosphor.woff2` against [the third-party notices](../../THIRD_PARTY_NOTICES.md)
(with `Inter` and `Outfit` loaded via Google Fonts rather than vendored locally), and counted 353
commits since the GPL adoption baseline (49 since the PUB-02 pin). Based on that inventory, the
Owner recorded the following dispositions for Issue #1166 (which supersedes #1122):

1. **Active Gaia mark (13 paths):** Owner confirmed first-party `GPL-3.0-or-later` rights and
   notices for the 13 inventoried paths, including `public/index.html`
   (`2585b9f3319ed87497fc84d3659e481ebcce9f28`), whose extracted inline compact SVG span between
   `<!-- gaia-compact-inline:start -->` and `<!-- gaia-compact-inline:end -->` (50,222 bytes,
   SHA-256 `bcb5bae2fe48f74f8da23b1c39c2e2459e10b7b6f682a52831191554835461b5`) was verified
   byte-identical to the corresponding marker-delimited inline SVG span in
   `public/html/02-body-loading-splash.html` (`665c584ad44185bd5d6bdfe8ba2a4ce30322210e`) and in
   the prior `public/index.html` (`a8a62b0b6ab6e72b85dfd19100c8c99501bf4a40`).
   Preserve existing notices; this Owner-attested confirmation applies only to these 13 paths and
   does not clear other historical or third-party artwork.
2. **Arcadia demo media (29 files under `public/demo/arcadia/`):** Owner confirmed first-party
   `GPL-3.0-or-later` redistribution rights and removed the conflicting project-only restriction
   from [`lib/arcadia/asset-manifest.js`](../../lib/arcadia/asset-manifest.js), preserving the
   synthetic/non-photograph disclaimers and deterministic provenance.
3. **Unwired drafts and review screenshots (32 files):** Owner elected to exclude
   `brand/snapshots/` (12 SVGs), `tools/gaia-shape-review/versions/` (10 SVGs),
   `docs/projects/assets/evergreen-logo/` (3 SVGs), and `docs/projects/assets/buzz/` (7 PNGs) from
   the future public export, keeping them in the private archive only. They remain untouched on
   private `master`.
4. **Product screenshots and test/vision fixtures (333 files):** Owner deferred
   `docs/assets/product/` (3 WebPs), `tests/` (301), and `vision/` (29) for provenance and rights
   confirmation until final export qualification; they remain unassessed and held.
5. **Private vulnerability-reporting route:** Owner selected **GitHub Private Vulnerability
   Reporting** for the future public repository. [`SECURITY.md`](../../SECURITY.md) stays
   conditional until the target repository exists, the feature is enabled, and one separately
   authorized synthetic report verifies receipt and restricted visibility.
6. **Next execution sequence:** Land these rights, manifest, and tracker updates on private
   `master` first, then run one consolidated offline retained-history scan and sanitation
   qualification on the resulting post-merge pin.

Issue #1166 stays open. Retained-history privacy, historical third-party notice sanitation, 7
unpinned lines in `sensors/requirements*.txt`, deferred fixture rights, private reporting
verification, and final export qualification remain outstanding. Target creation, upload,
publication, activation, and deployment remain held.

## PUB-04 consolidated offline scan and sanitized export E0 — 2026-12-06

PR #1178 landed the rights, manifest, and tracker decisions on private `master` at
`8c4ed9aac7ba4043942aef78ef137b9f5ba84d79` (tree `c4c924b85453a2ae468f9d10cae769180c3e3982`).
The Owner confirmed first-party `GPL-3.0-or-later` rights for the 333 previously deferred product
screenshots and test/vision fixtures (`docs/assets/product/`, `tests/`, and `vision/`) and authorized
the offline retained-history scan and local sanitized export `E0`, stopping strictly before creating
any new GitHub repository or pushing externally.

Under a serialized host quiet window, the independently reviewed v5.1 offline packet passed and
settled cleanly (`RUN-EVIDENCE.SHA256SUMS` SHA-256
`a498903ac968d55875897c819c80c6354aef64b70641514120736b08db926be0`):

- **Phase 0 (`synth-v6`):** 10 synthetic controls passed with 3 expected detections, proving
  low-entropy and rule-precedence diagnostic handling on pinned Gitleaks `v8.30.1`.
- **Pass 1 (149/149 isolated Bubblewrap batches):** 9,529 planned inputs (8,458 non-excluded blobs
  and 1,071 commit metadata records) -> 9,528 evaluated plus 1 exact dual-bound skip
  (`public/assets/fonts/Phosphor.woff2`, blob `76ff203b…`), 0 commit-metadata findings, and 4,427
  redacted blob rows triaged with 0 real credentials (fail-closed build gate `admitted`).
- **Dual deterministic `E0` build & content audit:** reproduced identical bare HEAD
  `7457b8f892723710c2bf6e53147b2a0ed12e0102` (tree `e255959c83291e014c2c5ab986b284f03ce7985a`,
  synthetic GPL root `2e1281517bd2a91a64d6c1cc04b54d9657b9098a`, 357 commits, 4,416 tip files,
  0 remotes, 2,276 excluded objects verified absent even from unreachable storage). Full-byte
  content audit scanned 8,418 unique reachable blobs (277.5 MB, 0 unexamined), verified all 393
  included asset OIDs and absence of all 56 excluded draft/review paths, and found 0 personal paths,
  0 personal emails, 0 private IPs, 0 tailnet hostnames, 0 historical MIT claims, and 0 `gpgsig`
  headers.
- **Pass 2 delta scan (7/7 batches):** 113/113 synthesized replacement inputs evaluated with 0 new
  findings introduced by sanitation.

## PUB-05 offline migration overlay and 43/43 full gate — 2026-12-07

On an isolated disposable offline clone of `E0` (`7457b8f8…`, 0 remotes, leaving `E0` and private
`master` untouched), the minimal public-only migration overlay `M` (`M1..M7`) produced candidate
`E v4` (`HEAD` `c2e1468789317a37a0f5214030cb47c4dc61f034`, tree
`2da86cdddc8498b80bf4c9469ead25d573dbdff2`, sole root `2e128151…`, `release-ledger.jsonl` SHA-256
unchanged `919b8956dbc1847167bf14a6983788f68ca3b2cc8c249710d7abf9d5ef7ac74d`):

- Reconciled the 4 excluded-draft Jest suites (`evergreen-ev04-logo-concepts`, `build-brand-assets`,
  `gaia-shape-review`, `gaia-shape-review-ui`), 5 private-archive doc notes, BW-C20 sanitized
  `scripts/migrate-environment-events.js` SHA-256 pins (`4b2151dd…`), and 9 historical-OID test
  files.
- Bound the fixed synthetic GPL root `2e128151…` in `scripts/release-ci/release-source.js` with real
  Git-graph tests (no mocked `merge-base`), migrated live public entrypoints to
  `mv2sa/gaia-terrarium-tracker`, reconciled `scripts/release-ci/evergreen-rename-manifest.js`
  (0 `blocked_external` remaining; dual GHCR and frozen wire identifiers intact), and documented
  new-home versus private-archive continuity.
- Authored advisory fork-safe `.github/workflows/public-pr.yml` (25 canonical pure-Node checks,
  `pull_request` on `master`, `contents: read`, `ubuntu-24.04`, 40-char pinned action SHAs, no
  cache/secrets/artifacts/private packages), pinned `actions/checkout` SHA in `ci.yml`, and hardened
  the closed-schema workflow guard (`YAML 1.2`, directive/alias/merge/duplicate-key rejection).
- Implemented the dual-bound `initial-public-migration-v1` comparison-base mechanism (exact non-DWIM
  `show-ref --verify` tracking lookup, `refs/replace/*` refusal, self-comparison and stale-tracking
  empty-master refusals, receipt fingerprint binding) and fresh-state source/reservation CLI tests.
- Passed independent architecture and security exact-head reviews on `c2e14687` (0 must-fix), then
  passed stock full `npm run ci:all` **43/43** on `c2e14687` under a serialized quiet window (run
  `0d812116-e1eb-4a62-9bd9-1228a26dc42a`, 75.1 min: 19/19 structure, 8/8 lint, 1,361/1,361 Node Jest
  suites / 25,342 tests, 3/3 liveness, frontend, Python/vision 100% vision branch, browser, and 4/4
  complete visual suites; `current.json` SHA-256 `8edd485f…`, `run.json` `5d9c6ef8…`). Real-receipt
  first-push rehearsal to a disposable local bare target passed and confirmed post-fetch tracking
  deactivates initial mode and rejects initial-mode receipt reuse (`SHA256SUMS.pub05-final`
  `8491fdaa8cd06236a5a93414f6fd3b52be4071746e18e49c1d9d36bcf657f996`).

## PUB-06 dormant readiness and portable test hygiene — 2026-12-07

The project now rests cleanly at **PUB-06 (dormant rolling readiness)** while private development
continues normally. Eight behavior-neutral test/helper improvements discovered during PUB-05
(switching 7 historical-blob test reads from commit-scoped `git show` to immutable `git cat-file
blob` OIDs plus switching `tests/delivery-supervision.test.js` to push a topic branch instead of
`master` to its empty test remote) are upstreamed to private `master` alongside this tracker update
so private behavior stays identical while future `M_final` shrinks further.

**Remaining pre-upload gates (all held pending separate Owner sign-off):**

- Pin or disposition the 7 unpinned lines in `sensors/requirements*.txt` in a dedicated sensor PR.
- Refresh `S_final` (covering private commits landed after `8c4ed9aa`), rerun full offline
  retained-history scans, rebuild `E0_final`, replay `M_final`, and pass exact review and 43/43
  `ci:all` in PUB-08.
- Obtain separate Owner approval for PUB-07 empty private target creation, PUB-08 stage-once upload
  and synthetic GitHub Private Vulnerability Reporting verification, and PUB-09 public visibility
  cutover and private archival. Issue #1166 stays open and the source repository remains private.

## PUB-07 empty private target, sensor pins, and PUB-08 staging spec — 2026-12-07

Following Owner authorization for sensor requirement pinning and PUB-07 empty-target preparation:

### Sensor and test requirement pins

All 7 previously unpinned direct requirements in `sensors/requirements.txt` and
`sensors/requirements-test.txt` are now pinned to the exact versions already exercised in the
qualified CPython 3.14 EX-02 toolset (`pytest-cov==7.1.0` matches
`scripts/local-ci/python-startup-policy.js`), enforced by `tests/python-requirements-pinning.test.js`
across all three tracked Python requirement files:

- `sensors/requirements.txt`: `adafruit-circuitpython-sht31d==2.3.31`,
  `adafruit-circuitpython-tca9548a==0.8.6`, `fastapi==0.165.2`, `uvicorn==0.55.0`.
- `sensors/requirements-test.txt`: `pytest==9.2.0`, `pytest-cov==7.1.0`, `httpx==0.29.0`.
- Read-only OSV PyPI advisory batch query on 2026-12-07 returned **0 advisories** across all 7
  exact pins. Both `fastapi==0.165.2` and `uvicorn==0.55.0` require **Python 3.11 or newer**, now
  documented in [`docs/hardware/pi-install.md`](../hardware/pi-install.md#fresh-installation).
  Disposable `pip install --dry-run --only-binary=:all:` resolved all 33 packages for Python 3.11 on
  64-bit `aarch64` (`manylinux_2_17_aarch64`/`manylinux2014_aarch64`), and a disposable CPython
  `3.11.15` venv installed both files, imported all pinned sensor/API/test modules, and passed
  `sensors/test_sensors.py` (49/49). Transitive sensor packages and physical Raspberry Pi hardware
  deployment remain separate from synthetic CI fixtures; `vision/requirements.txt` (including Pillow)
  is unchanged here.

### Empty private target surface inventory (`mv2sa/gaia-terrarium-tracker`)

Created empty **PRIVATE** repository `mv2sa/gaia-terrarium-tracker` under Owner account `mv2sa`
with zero source initialization and GitHub Actions explicitly disabled. Independent read-only GitHub
API checks verified:

- **Visibility and content:** `private: true`, `visibility: "private"`, `archived: false`,
  `size: 0`, `branches: 0`, `tags: 0`, `issues: 0`, `pulls: 0`, `releases: 0`.
- **Disabled surfaces:** `actions_enabled: false`, `workflows: 0`, `secrets: 0`, `keys: 0`,
  `hooks: 0`, `environments: 0`, `has_wiki: false`, `has_projects: false`, `has_discussions: false`,
  `has_pages: false`, `allow_auto_merge: false`, `allow_merge_commit: false`,
  `allow_rebase_merge: false`, `allow_squash_merge: true`, `delete_branch_on_merge: true`.
- **Platform observations for PUB-08/PUB-09:** empty creation sets placeholder
  `default_branch: "main"` (PUB-08 single push of `refs/heads/master` must verify
  `default_branch === "master"` afterward); `security_and_analysis` returned `null` and
  `private-vulnerability-reporting` returned HTTP 404 while private (confirming GitHub Private
  Vulnerability Reporting must be enabled and synthetically verified immediately upon PUB-09 public
  visibility, keeping `SECURITY.md` conditional until then).
- **Preserved original surfaces:** original private repository remains `private: true`,
  `archived: false`, Issue #1166 stays `open`, and both existing GHCR container packages retain
  `visibility: "private"`.

### PUB-08 staging specification (held pending separate Owner sign-off)

- **Stage-once rule:** zero source upload occurs in PUB-07. Upload happens once in PUB-08 after
  agreeing on a bounded handoff barrier, pinning `S_final`, rebuilding `E0_final`, replaying
  `M_final` (`E_final = E0_final + M_final`), independently verifying `E_final`, running a
  **complete exported-content and metadata scan bound to exact `E_final`** alongside clearing
  affected retained-history human-review deltas (`8c4ed9aa..S_final` — a delta scan alone cannot
  clear bytes introduced by the rebuild or overlay), passing independent architecture/security
  review, and passing exact full 43/43 `npm run ci:all` against `E0_final`. Any mechanical rebuild
  after upload stops for a new Owner decision rather than force-pushing.
- **Target configuration on staging:** keep target PRIVATE during PUB-08; push allowlisted
  `refs/heads/master` only; confirm `default_branch === "master"`; confirm zero copied secrets,
  keys, runners, or private package grants; verify whether any GitHub-managed dynamic Copilot
  workflows are active outside the tracked-YAML guard and require explicit Owner disposition before
  enabling Actions.
- **Hosted Actions admission & cost bounds:** Actions remains disabled until PUB-08 explicitly
  enables read-only execution for `.github/workflows/public-pr.yml` (25 pure-Node checks,
  `timeout-minutes: 15`, `concurrency.cancel-in-progress: true`, pinned 40-char SHAs, no cache or
  artifacts) and manual `.github/workflows/ci.yml` (`timeout-minutes: 5`), bounded to one benign
  private staging verification run on `mv2sa/gaia-terrarium-tracker` (recognizing private Actions
  billing minutes differ from public allowances).
- **PUB-09 go/no-go prerequisites:** verified fresh hosted clone, tracking refs, protected follow-up
  delivery, documented old-lineage pre-cutover verification context, explicit Owner approval for
  public visibility, immediate post-visibility GitHub Private Vulnerability Reporting enablement +
  synthetic report verification before updating `SECURITY.md`, one cleared benign real fork-PR check,
  and separate Owner approval to archive the original private repository read-only.

Issue #1166 remains open and the original source repository remains private. PUB-08 and PUB-09 remain
held.

## PUB-08 pre-launch Pillow 13.0.0 and portability cleanup — 2026-12-08

Following Owner approval of the end-to-end PUB-08/PUB-09 launch plan (keeping Issue #1181
contributor governance deferred post-public) and completion of pre-cutover release `3.20.0` on
private `master` (`657e9dc1`):

- **Vision Pillow security upgrade:** Updated `vision/requirements.txt` from `Pillow==12.3.0` to
  `Pillow==13.0.0` (and updated the active thumbnail decoder profile note in
  [`docs/features/overview-timeline.md`](../features/overview-timeline.md)). Read-only OSV PyPI
  batch verification on 2026-12-08 returned **0 advisories** across `Pillow==13.0.0`, `numpy==2.2.6`,
  and `opencv-python-headless==4.12.0.88` (clearing all 62 OSV records reported for `12.3.0`).
  Verified prebuilt `manylinux_2_28` wheels for CPython 3.11 (`x86_64` and `aarch64`) and CPython
  3.14 (`x86_64`), passed all 554 tests in `vision/tests` inside a disposable CPython `3.11.15` venv
  with `Pillow==13.0.0`, and verified `scripts/media-thumbnail.py` resizing/EXIF stripping plus
  `PIL.Image._getexif()` on both CPython `3.11.15` and `3.14.4`.
- **Delta privacy & portability hygiene (`8c4ed9aa..657e9dc1`):** Replaced literal personal-home and
  non-example Tailscale hostname strings in `tests/sentry-bootstrap.test.js` and
  `tests/frontend/sentry-browser.vitest.js` with neutral `/home/user/a` and `*.example.ts.net`
  fixtures; neutralized private host names in `docs/projects/project-agent-enablement.md`; and
  switched `tests/blue-whale-bw-c20-manifest-care-source-descendant.test.js` from commit-scoped
  `git rev-parse` to immutable blob-OID verification (`cat-file -t`) so rewritten commits preserve
  the exact blob contract without changing `package.json` or `careContractDigest`. Historical
  pre-cleanup blobs from commits in `8c4ed9aa..657e9dc1` remain scheduled for full sanitation in the
  PUB-08 `E0_final` recipe alongside the complete Bubblewrap Gitleaks `v8.30.1` scan.
- **Full-gate count update:** After PR #1200 added `check:vendor-sentry`, the canonical full local
  gate is **44/44** commands and the PUB-08 `M_final` advisory workflow (`.github/workflows/public-pr.yml`)
  will cover **26** pure-Node checks.

Issue #1166 stays open; target source upload, workflow activation, public visibility cutover, and
private archival remain held pending exact-candidate PUB-08/PUB-09 approvals.

## PUB-08 final candidate, 44/44 gate, and private staging — 2026-12-09

After release `3.20.0` (`657e9dc1`) and the pre-PUB-08 cleanup (`ccfa4d78`, `Pillow==13.0.0` plus
privacy/portability hygiene) merged cleanly onto the private repository's `master` branch, the
PUB-08 handoff barrier pinned `S_final = ccfa4d78e744dc05fdf893f1a05e119a6ec2d6fe` (tree
`e7e0739ccab2f10bb7e747a87e9c38296ebf8906`). The Owner confirmed first-party `GPL-3.0-or-later`
rights for the two updated synthetic Buzz Playwright baseline PNGs (`19fd10e4…`, `7c8a6a07…`).

- **Consolidated offline scan & deterministic `E0_final`:** `synth-v6` calibration passed 10/10
  controls (`fa512e49…`). Pass 1 evaluated 9,991 inputs + 1 dual-bound `Phosphor.woff2` skip across
  157/157 Bubblewrap batches (`4,740` redacted rows triaged, 0 real credentials, fail-closed build
  gate `admitted`). Dual deterministic builds reproduced identical bare `E0_final`
  `49588fe05da1dac1b371d9f53aaa3a7bdd178341` (tree `32221735fbcb7f10994c8656480d3c75d2a3124f`, sole
  synthetic GPL root `2e1281517bd2a91a64d6c1cc04b54d9657b9098a`, 380 commits, 2,309/2,309 forbidden
  original OIDs (original commits, trees, and 176 distinct replaced/excluded blobs) absent even from
  unreachable storage, `release-ledger.jsonl` byte-identical `ba5f07df…` including `3.20.0`). Pass 2 evaluated 123/123 synthesized replacement payloads/metadata
  across 9/9 batches with 0 new findings introduced by sanitation.
- **Minimal `M_final` overlay & exact `E_final`:** Replayed four public-only migration commits
  producing `E_final` `1f729afbd4bb694bc69bc42943de1b8887fda021` (tree
  `f3ba2b7e0ba3f19eff704d00dafe416916e25620`, 384 commits, sole root `2e128151…`, advisory 26-check
  `.github/workflows/public-pr.yml` including `check:vendor-sentry`, pinned `ci.yml`, closed YAML
  1.2 workflow guard, fixed GPL root anchor in `release-source.js`, and dual-bound
  `initial-public-migration-v1` comparison base). Pass 3 scanned all 55 `M_final` blobs/metadata
  inputs (0 new findings), and full-byte content verification across all 8,853 reachable blobs
  (296.1 MB, 0 unexamined) and all 384 commit messages confirmed 0 owner home paths, 0 owner emails,
  0 private IPs, 0 private hostnames, 0 non-example `.ts.net` hosts, 0 historical MIT claims,
  0 `gpgsig` headers, and 394/394 included + 56/56 excluded asset manifest entries.
- **Independent review & 44/44 stock gate:** Independent architecture and security reviews both
  **APPROVED** exact `1f729afb` / `f3ba2b7e` with 0 must-fix findings (low-risk historical
  first-name note acknowledged by Owner). Stock `npm run ci:all` passed **44/44** (`runId`
  `21b3cb12-7b8b-4d39-9ba7-16ff8f67b2b8`, 72.8 min, `Pillow 13.0.0`, `cleanupState: clean`,
  `PUB08-CLOSEOUT.SHA256SUMS` `61cd8cd3…`), followed by a passing disposable bare-target `.husky/pre-push`
  rehearsal.
- **Single private staging push (Owner authorized):** Pushed `refs/heads/master` once through real
  `.husky/pre-push` to private `mv2sa/gaia-terrarium-tracker`, updated `default_branch` from `main`
  to `master`, confirmed 1 branch / 0 tags / 0 secrets / 0 keys / 0 hooks / 0 environments,
  verified a fresh hosted clone (`git fsck --full --strict`, sole root `2e128151…`), and enabled
  read-only Actions (`sha_pinning_required: true`, `default_workflow_permissions: read`) for bounded
  staging verification of `.github/workflows/public-pr.yml`.

Repository visibility remains **PRIVATE** and the original repository remains **PRIVATE** and
unarchived pending explicit PUB-09 go/no-go approval.

## PUB-09 public visibility cutover and verification — 2026-12-09

Following Owner go/no-go approval of the exact PUB-08 packet (`1f729afb`, tree `f3ba2b7e`) and
passing hosted verification of `.github/workflows/public-pr.yml` on PR #1 (run `48259823011`,
26/26 pure-Node checks on GitHub-hosted `ubuntu-24.04`, 0 artifacts, 0 unexpected dynamic
workflows):

- **Public visibility & security lockdown:** Switched `mv2sa/gaia-terrarium-tracker` to `public`
  (`default_branch: master`, `has_wiki/projects/discussions/pages: false`, 0 secrets/keys/hooks/envs,
  Actions `sha_pinning_required: true`, `default_workflow_permissions: read`,
  `can_approve_pull_request_reviews: false`). Immediately enabled GitHub **Private Vulnerability
  Reporting** (`{"enabled": true}`), **Dependabot vulnerability alerts** (0 alerts), and **Secret
  Scanning + Push Protection**. Resolved the two Secret Scanning alerts on synthetic redaction
  unit-test Google API key canaries (`tests/keeper-ai-*.test.js`) as `used_in_tests` (0 open
  alerts).
- **Private Vulnerability Reporting verification & `SECURITY.md`:** Confirmed the public
  unauthenticated Security tab exposes the **Report a vulnerability** intake
  (`/mv2sa/gaia-terrarium-tracker/security/advisories/new`) while unauthenticated
  `/security-advisories` returns `[]` (0 public advisories). GitHub's `/security-advisories/reports`
  endpoint enforces HTTP 403 for owner self-reporting; enablement and public intake availability
  were verified directly before updating [`SECURITY.md`](../../SECURITY.md).
- **Anonymous clone & graph integrity:** Fresh credential-free anonymous clone of
  `https://github.com/mv2sa/gaia-terrarium-tracker.git` passed `git fsck --full --strict` at exact
  HEAD `1f729afbd4bb694bc69bc42943de1b8887fda021` (tree `f3ba2b7e0ba3f19eff704d00dafe416916e25620`,
  sole synthetic GPL root `2e1281517bd2a91a64d6c1cc04b54d9657b9098a`, 384 commits), with `LICENSE`,
  `THIRD_PARTY_NOTICES.md`, `CONTRIBUTING.md`, `SECURITY.md`, and `README.md` verified present.
- **Single-account CI disposition (Owner approved):** Because GitHub does not permit the sole
  `mv2sa` account to fork its own repository into the same account, the Owner explicitly recorded a
  single-account disposition accepting PR #1's verified ephemeral `ubuntu-24.04` `public-pr.yml` run
  (`48259823011`, `contents: read`, 0 secrets, `sha_pinning_required: true`) plus the closed-schema
  workflow guard tests in lieu of an external second-account fork PR.
- **Continuity & final archival (Owner approved):** Private old-lineage `delivery release plan`
  (`verified: true`, index `sha256:91c45b5c…`, amd64 manifest `sha256:cfd63518…`) and
  `delivery release preview` (`containsRevision: true`, `ledger: reserved-matching`) both passed for
  pre-cutover release `3.20.0`. PR #1 (`SECURITY.md` + PUB-08/PUB-09 checkpoints) passed stock
  44/44 `delivery validate` (`runId` `a4f529ad-7696-406d-9f08-37d13d069246`), 26/26 hosted
  `public-pr.yml` (`48350492120`), and independent `@oracle` exact-receipt review (`6d49760e…`), and
  merged cleanly onto `mv2sa/gaia-terrarium-tracker` `master` (`1b5f91e9`, `anchorHandoff`
  registered). Following explicit Owner cutover approval, the original private repository was
  archived read-only (`private: true`, `archived: true`, Actions disabled, sanitized successor
  notice added, private launch issue closed `completed`), the local primary checkout and persistent
  capacity-1 Dagu CI queue were cut over to `mv2sa/gaia-terrarium-tracker`, and both existing GHCR
  container packages (legacy and Gaia namespaces) remain **PRIVATE** with live `3.20.0` production
  and Pi sensors untouched.

## Post-public governance activation — 2026-12-09

Following public launch completion, live GitHub repository governance was activated on
`mv2sa/gaia-terrarium-tracker` (active `"Protect master"` branch Ruleset `29123009` enforcing
no deletion, no force-push, squash-only PRs with `required_approving_review_count: 0`, required
`Public PR feedback (advisory)` check, and automatic Copilot code review; scoped Actions Policy
`28185` permitting `pull_request_target` strictly for `.github/workflows/pr-intake.yml`; Dependabot
automated security fixes, `allow_update_branch: true`, and repository topics enabled; inherited
`CODE_OF_CONDUCT.md` from `mv2sa/.github` verified at 100% community health). Repository templates
(`.github/ISSUE_TEMPLATE/{config.yml,feature_request.yml}`, `.github/PULL_REQUEST_TEMPLATE.md`),
`.github/dependabot.yml`, and SHA-pinned reusable callers `.github/workflows/pr-intake.yml` and
`.github/workflows/issue-triage.yml` (pinned to `mv2sa/.github@19e34595`) align with the `@mv2sa`
public baseline while preserving Gaia's stricter synthetic-data and privacy warnings and closed-schema
workflow validation in `scripts/check-local-ci-parity.js`. `.github/local-merge-policy.json` remains
tracked as the Dagu queue's canonical repository identifier and is automatically inactive as a merge
fallback on public repositories.
