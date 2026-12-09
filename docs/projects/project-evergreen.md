---
project: "Evergreen"
description: "Resident lifecycle, keeper continuity, and a compatibility-safe Gaia rename."
status: paused
availability: "partial"
availability_note: "Resident lifecycle and keeper-continuity features exist; the repository/product rename and remaining acceptance work stay held."
current: "3.16.0/0e8cab93 deployed healthy; new_v2 canonical family (151 paths) and new-v1 snapshot verified; EV-05 owner acceptance/rename remain held."
next: "Owner read-only header/splash/icon checks, separate EV-05 acceptance/rename decision, and primary staged-overlap reconciliation; unrelated holds stay."
updated: "2026-10-27"
---

# Project Evergreen — Execution Tracker

## 3.16.0 `new_v2.svg` brand, iconography, and typography delivery complete (2026-10-19)

Promoted the owner's hand-edited `new_v2.svg` artwork (151 paths, eight-color palette, `0 0 1024 1024`
viewBox) across the canonical source trio (`brand/gaia/{full,compact,micro}.svg`) and all nine
generated derivatives (`public/assets/brand/gaia-{full,compact,micro}.svg`,
`lib/generated/gaia-inline-mark.js`, `public/html/02-body-loading-splash.html`, `public/favicon.svg`,
`public/favicon-16x16.png`, `public/favicon-32x32.png`, `public/favicon.ico`, plus generated
`public/index.html`) in PR #963 (merge `0e8cab93291f4b3f8d415bf28dbf3ebb6a458a78`). The prior 152-path
`new.svg` canonical family is preserved byte-exact in the private archive at `brand/snapshots/new-v1/`
with its restoration pins documented in `brand/snapshots/new-v1/README.md` and historically verified
by `tests/build-brand-assets.test.js`.

Release **3.16.0** was reserved dry-run-first in PR #964 (merge `e2393b800fab48b5f29bb0cec3896068a6560d6b`)
for source revision `0e8cab93291f4b3f8d415bf28dbf3ebb6a458a78` after both PR #963 and PR #964 passed
all 39 local gate commands and independent review. Multi-arch non-publishing OCI rehearsal passed, and
dual-GHCR publication succeeded at multi-arch index digest
`sha256:f325cab767dd19abea5f0a02c247e93175f8affef6b1b1e827f503e477fae419` (`linux/amd64`
`sha256:c128051411e9b42ebffe67ad63e9d859ef68063b65ce13200ab6cdd1aba83af6`, `linux/arm64`
`sha256:f4b4e02a00434a8da898e8304e5678cc61d3586e123efb2fe19fe1d7b326a355`).

App-only `--no-build --no-deps` rollout completed and verified healthy (`version: 3.16.0`,
`revision: 0e8cab93291f4b3f8d415bf28dbf3ebb6a458a78`, `appDataFormatVersion: 2`, user `10001:10001`,
zero restarts, all nine mounts preserved before and after rollout with sorted `{Source,Destination,Mode,RW}`
JSON SHA-256 `ee55831ae6db03cb92e9e530005aa5555dfc9507e35dfa1338b87da4b5baac96`, and 15/15 container
brand/font/shell files byte-identical to source). Mode `0600` rollback backup of the prior `.env`
(`16c650cc5f4526c078d1b946813c545f6806af9dec1e91ebb678eea1aeb679ab`, pointing to 3.15.2
`sha256:f804c09f77aebe8629102bc3d6ad605e500e9d127a5dbef0f8a36c58bde0ac34`) is retained at
`/tmp/opencode/env-rollback-3-15-2-before-3-16-0.bak`. Deployment is not final Owner acceptance;
unrelated EV-05 rename, signing, quarantine, Pi, migration, data, and credential holds remain unchanged.

## Corrected artwork qualification (2026-10-12)

Immutable source checkpoint `8c4a6fe71fb3ee71e1400bfcdbef814e977a0f26` contains the corrected
canonical family, generated assets, restoration snapshot, contracts and twelve intentional visual
baseline updates. Version **3.13.2** was reserved dry-run-first after confirming absence from Git,
the ledger and both image namespaces; prior ledger lines remain unchanged. Publication is pending.
The parent independently passed 58 brand tests, all 78 visual tests (63 standard, 2 Arcadia,
13 Evergreen), and all 18 owner-input RGBA comparisons. All 205 baseline hashes were checked:
193 remain byte-identical, twelve change only artwork, and all image dimensions are unchanged.
Independent source and visual reviews approved; the private app-only rollout helper also passed
29 synthetic safety tests and independent security re-review after correcting failed-health-wait
rollback and disabled-archive flag handling. No production operation has run for this correction.
The exact integrated full gate, PR/merge, immutable publication, app-only deployment and deployed
revision/health/brand verification remain owed. Owner acceptance and unrelated holds remain separate.

## Current execution brief (2026-10-12)

**Status:** paused. The corrected artwork slice is now published and deployed as Gaia 3.13.2 /
source `8c4a6fe71fb3ee71e1400bfcdbef814e977a0f26` (format 2), healthy with zero restarts as
`10001:10001`; see the [3.13.2 corrected-artwork delivery receipt](#3132-corrected-artwork-delivery-complete-2026-10-12).
The explicit 2026-10-12 authorization covered implementation, review, necessary PRs/merges, immutable
publication, and app-only milestone deployment after gates, review, and merge. Source PR #927 and its
delivery are complete. Read-only public Auth/favicon browser verification passed; authenticated
header/splash handoff and owner read-only checks remain unverified. **Holds:** repository rename,
release artifact signing (owned separately by Amora 2.0), quarantine, Pi/sensor activation, migration,
data, and credential operations. EV-05 remains paused; delivery is not final owner acceptance or
repository rename. **Next:** owner read-only verification remains separate from this recorded
app-only delivery; the unrelated holds and primary staged-overlap caution below remain in force.

- Actual decisions: the corrected full, compact, and micro sources share the owner's corrected
  viewBox/path geometry, each with 152 paths and the approved eight-color palette; this does not claim
  curve-for-curve parity with the deployed human v9 artwork. The supplied `new.svg` is provenance input,
  not a fourth canonical source or a required tracked candidate file. The dated Evergreen receipts' 108px
  splash and 64px discrepancy are historical; current splash sizing is 160px in `DESIGN.md` and
  the identity contract, with current navigation delivery owned by Gaia Logo Navigation. The recorded
  app-only deployment changes only
  `TERRARIUM_IMAGE_REF`, with all ten mounts, non-root identity, restart policy, MTU 1280, and the
  default-off recovery archive preserved.
- Contracts: [Evergreen identity](../features/evergreen-identity.md),
  [GHCR cutover](../features/evergreen-ghcr-cutover.md), and the
  [3.13.2 corrected-artwork delivery receipt](#3132-corrected-artwork-delivery-complete-2026-10-12).
- Focused tests: `npm run test:evergreen:browser` and `npm run test:evergreen-owner:browser`;
  `npx jest tests/evergreen-rollback-restore.test.js --coverage=false --runInBand`.

## Current runtime after Blue Whale app-only delivery (2026-10-09)

Blue Whale's bounded C08/F-proposal delivery advanced the live app to 3.12.0 / source `8651781d`,
format 2, with the existing human v9 branding unchanged. Its exact local/hosted acceptance, immutable
image identity and verified app-only rollout are recorded in the
[Blue Whale delivery receipt](project-blue-whale.md#3120-app-only-delivery-complete-2026-10-09).
All ten mounts, non-root identity, restart policy, archive default-off and MTU 1280 remain intact.
This factual runtime update does not reopen EV-05, authorize repository rename/signing, change
branding, or release any quarantine hold. The 3.11.1 evidence below remains historical and retained.

## 3.11.1 app-only delivery complete (2026-10-08)

PR #878 committed the immutable release reservation
for Gaia 3.11.1 (merge `c9398c2bb28aaaf4276db23378e2ad41062f74ff`) to application source revision
`e4fbd6b0200713a60c280c878427312d3d04d0fe` (PR #876 merge, containing human v9 from PR #868 /
source commit `d5bcaa30`).
PR #879 merged the CI runner timeout stabilization
(merge `0bad78eaea19606aebd11e642b918c619333bc96`); an independent reviewer approved both PRs.

The exact local reservation tree `13ad8581` passed all 39 gate commands (run `a90f36b5-7f31-4f49-8a6c-19b9161def50`,
with an initial cold-toolset pyc mutation rejected before a complete clean rerun). On hosted CI run 37737562680,
attempts 1 and 2 encountered transient 5s timeouts on asynchronous fixtures under runner contention; the
correction tree `3cdce0ad36084bd7a608b5e137b6e828e70b84a7` passed all 39 gate commands locally (run
`722e1fd1-5f34-4107-bb87-41c1d5873289`), and hosted CI run 37742756117 passed all four jobs on exact
commit `0bad78ea`. The immutable 3.11.1 source payload remains `e4fbd6b0200713a60c280c878427312d3d04d0fe`
(which passed hosted CI run 37692732633), untouched by test or documentation stabilization.

Multi-arch non-publishing OCI rehearsal passed cleanly. The dual-GHCR release image was published and
verified at multi-arch index digest `sha256:bae752d2024de90a582002dbfe42ee19fdbb7d620722558cea3262b1c50c24b0`,
with amd64 child `sha256:104094d0a54c4e03eafe3bbd62c384c3bebdaf69611c48997f453468a609b598` and arm64 child
`sha256:b99295060a983193021f6d0680868d49728fd5900f93c087a506a1cea0049f5f`.

The live app-only, `--no-build --no-deps` deployment completed on 2026-10-08. Only the `.env`
`TERRARIUM_IMAGE_REF` value changed; all other configuration bytes were strictly preserved. Compose mirrors
this reference across `services.app.image` and `services.app.environment.TERRARIUM_IMAGE_REF`. An initial
comparison caught the mirror mismatch and restored the previous environment before container restart; the
corrected comparison and host preflight then passed with Compose binding
`fe923d95fb38e561b2ed77c660ac2f42fc5ceac7ccdd6723f3fe2b2fd9424988`. Post-update `.env` SHA-256 is
`fc3793e75cb715798e387f029777b4bb2da9ecea71591e9c2a91b99fc63e915b`. A private mode `0600` rollback backup
of the prior `.env` is retained (SHA-256 `d9748eb762c7a2245ceb967a2b24e6e168efb1d818decd7a7404bc6c37441a65`),
pointing to prior release 3.11.0 digest `sha256:2b6726c7406d83d78d6c6d37ed5ea0fb1876829a47e6ff69395a946d3fd5ed59`.

The deployed container runs healthy with zero restarts as non-root user `10001:10001`, reporting version
`3.11.1`, revision `e4fbd6b0200713a60c280c878427312d3d04d0fe`, and app-data format version `2`. All ten
persistent mounts, restart policy, and MTU 1280 remain unchanged. The deployment touched no Pi daemons,
sensor authorities, database schemas, auth credentials, or migrations, and recovery archive remains default-off.

Twelve immutable container brand, shell, and Auth files were verified byte-identical to source `e4fbd6b0`:

- `public/assets/brand/gaia-full.svg`: `741651d79c99038d63a24fff8edb05a543d0b044b74c0c7be9619c8d147a70e7`
- `public/assets/brand/gaia-compact.svg`: `4903be85ec985149e013ee789819c1b50b3b5e2ed6220d94d03314945a800ac1`
- `public/assets/brand/gaia-micro.svg`: `c2bcd6341d673a391dcd13d5f6afafe932a11840e1efeaaf1a808b804847387e`
- `lib/generated/gaia-inline-mark.js`: `4ff45143d2a70140737b69da8b0ead83defeeed409f003012d9a21a274932387`
- `public/html/02-body-loading-splash.html`: `578d053b45dfd43ea0063c29d78fbc44bf7e5ce01ff49ee67e6e89edd6600f19`
- `public/favicon.svg`: `c2bcd6341d673a391dcd13d5f6afafe932a11840e1efeaaf1a808b804847387e`
- `public/favicon-16x16.png`: `4b857570eeab2047093901be628255792bbd60fcb869e298d58c55252cbaf0cb`
- `public/favicon-32x32.png`: `0085dd0bf35a01753887568d9a1ce95f077fe6bbb084bcea249fbf76bc0c13c7`
- `public/favicon.ico`: `740295de9227baf03a71149d3e3793524463f4cbaf77f26d2a0029ba1091da28`
- `public/index.html`: `43aebf9d062020758404203ef5175148085f63672bfbf04af735dbf053d80366`
- `public/style-guide.html`: `35a84ac99f4ac363088c55a3d9efda8c15e636586b048deb9c7f6424ed03901b`
- `lib/services/auth.js`: `dd8566aceac33df4925ba8ca4b0ffbe798977c95ab26f1b9ede89d8789f08f8b`

Live Playwright browser verification on the deployed app across desktop (1280x900), mobile (390x844), and
narrow (320x740) viewports confirmed version identity, exact 152-path geometry matching canonical v9 sources,
full SVG attribute parity, favicon byte matches, zero page errors, and no layout overflow. An expected 401
response from unauthenticated `/api/auth-v2/passkey/capability` was logged (Auth client treats non-2xx as
passkeys unavailable). Auth mark size is 40px in `lib/services/auth.js` (`--auth-mark-size: 40px`); the 64px
value in `DESIGN.md` and `docs/features/evergreen-identity.md` is an inherited documentation discrepancy
retained as a follow-up, not a V9 branding failure. Auth visual capture artifacts remain private and temporary.

Live browser verification was bounded to unauthenticated public surfaces (Auth, favicons,
`/api/version`). Independent visual review evaluated public Auth captures at 1280x900, 390x844, and 320x740
viewports and recorded verdict APPROVE (`/tmp/opencode/gaia-logo-v9-visual/final-visual.json`): the v9 mark
renders centered and uncropped at the source-defined 40px size, text and labels remain fully legible without
clipping, outside margins and card bounds show zero unintended layout shift against baseline, and the parent's
`--verify-v9` live verification passed cleanly. The authenticated dashboard header (48px compact mark) and
loading splash (108px compact mark) were not directly browser-verified against live production (requiring real
keeper login), but their underlying shipped source assets and gate test suites passed complete parity checks.

Besides human v9 assets and the deterministic brand generator, the release source includes already-merged
three-file host-preflight support, the YAML development dependency, documentation, tests, and dev-only
research/review tooling. Runtime product behavior is unchanged apart from V9 brand assets and inline markup.
The later timeout stabilization is not part of the immutable application payload.

### Manual read-only verification instructions

To inspect and verify the deployed release:

1. **Hard reload the app**: Open `<existing app URL>` in your browser and perform a hard reload (`Ctrl+F5` or
   `Cmd+Shift+R`), or reopen the tab if the previous favicon was cached.
2. **Inspect the brand mark**:
   - On the loading splash, observe the 108px compact mark.
   - In the application header, observe the 48px compact mark positioned decoratively beside the enclosure
     switcher. Verify that the enclosure emoji remains visible and distinct.
3. **Inspect the Auth page**: Open `<existing app URL>` in a private/incognito window to
   verify the compact mark rendered on the login panel.
4. **Inspect the style guide**: If authorized, navigate to `<existing app URL>/style-guide` to verify full
   (96px+), compact (48px, 64px, 108px), and micro (16px) marks rendered with approved color palettes.
5. **Verify runtime version**: Fetch `GET <existing app URL>/api/version` (or open it in a browser) to confirm:
   - `version`: `"3.11.1"`
   - `revision`: `"e4fbd6b0200713a60c280c878427312d3d04d0fe"`
   - `appDataFormatVersion`: `2`
6. **No mutating actions**: Do not trigger settings changes, enclosure edits, sensor reassignments,
   migrations, or backup restores during verification.

Evergreen makes Terrarium Tracker safe for changing occupancy: an enclosure may have no active
resident, residents may be archived and later succeeded, and keeper ownership may continue across
people. It also prepares the human-facing product rename to **Gaia Terrarium Tracker** without
breaking compatibility-sensitive internals. This tracker is the canonical source for scope,
decisions, dependencies, milestone evidence, and rollback notes.

Read [`docs/agent/review-planning-guide.md`](../agent/review-planning-guide.md) before each
milestone review. Backend work follows [`docs/backend-architecture.md`](../backend-architecture.md);
frontend work follows [`docs/frontend-architecture.md`](../frontend-architecture.md) and
[`DESIGN.md`](../../DESIGN.md). Settings and resident UI must also follow
[`docs/features/settings-and-demo.md`](../features/settings-and-demo.md). Backup/auth behavior
remains governed by the existing backup and auth contracts, including the exclusions in
`lib/auth-data-protection.js`.

## Problem and outcome

The current model treats a resident as the center of every enclosure. That blocks plant-only or
between-resident operation, makes departure history unsafe to represent, and couples future
recognition to the wrong identity. Keeper attribution also needs continuity without exporting
credentials or account internals. The outcome is a calm, explicit **No active residents** state
with uninterrupted enclosure telemetry and care configuration; durable resident histories and
succession periods; safe ownership transfer; and a deliberately selected Gaia identity.

Lifecycle and resident-less support **must land before Gaia is archived**. Gaia is not considered
complete merely because branding strings or a repository name change have shipped.

## Non-goals

- No implementation, schema rewrite, or repository/GitHub rename occurs in this planning milestone.
- No species-specific resident behavior becomes universal; resident fields stay generic.
- No automatic veterinary, welfare, absence, or identity conclusion is inferred from an empty
  roster, a camera frame, or a missed sighting.
- No forced migration of compatibility-sensitive internal identifiers, API/event names, persisted
  formats, storage paths, package name (`terrarium-monitor`), or local folder.
- No private photos, raw animal-care records, credentials, sessions, passkeys, provider secrets,
  or email addresses enter a logo workflow. Private resident photos and care records may enter
  only an explicitly requested protected backup, subject to the scoped archive contract below.

## Current-state findings (repository evidence)

- `lib/baseline-residents.js` preserves legacy `active: false` by normalizing it as inactive, but
  currently selects a fallback active resident and emits `primary_resident_id` plus `resident`;
  its roster normalization therefore needs an explicit nullable-primary/zero-active contract.
- `routes/baseline.js` preserves resident photo provenance by stable resident ID and resolves a
  primary resident, while rejecting too many active residents. This is a compatibility seam to
  extend, not replace.
- `public/app/features/core/onboarding.js` and `public/app/features/onboarding/index.js` require
  resident species during onboarding (`Resident species is required`); create/setup must allow a
  valid resident-less terrarium.
- `public/app/features/report/index.js` titles reports with a resident name, and
  `lib/diagnostic.js` builds prompts from resident species/name. These are representative
  resident-assuming report/prompt paths requiring explicit no-active-resident branches.
- `public/app/features/trends/observation-charts.js` and `lib/observation-trends.js` expose
  resident activity. `routes/unconfirmed-sightings.js`, `routes/last-sighting.js`, and the
  resident observation helpers expose sighting queues/last-sighting behavior that must stop when
  no active resident exists, without deleting historical rows.
- `lib/auth-data-protection.js`, consumed by `lib/backup-export.js` and
  `lib/restore-preview.js`, is the current auth exclusion contract. Evergreen must add portable
  display attribution only outside excluded email/credential/account/session/passkey/provider
  data; it must not weaken this contract. The current routes that expose resident behavior are
  `routes/unconfirmed-sightings.js` and `routes/last-sighting.js`; no route-level claim is made
  here about other resident APIs.

## Locked decisions

### Product identity and rename

The public product name is **Gaia Terrarium Tracker**. The eventual GitHub repository is
`mv2sa/gaia-terrarium-tracker`; the old GitHub repository name must not be reused after rename.
Initially this is human-facing only. Preserve `terrarium-monitor`, API/event names, persisted
formats, storage paths, and the local folder unless a separately reviewed compatibility migration
changes them. Update explicit repository and GHCR references deliberately, with an inventory and
post-rename verification.

Create **three distinct symbolic Abronia graminea SVG logo concepts** for human selection; there is
no default winner. Each mark combines triangular plated-head, arboreal, and prehensile-tail
silhouette cues with cloud-forest foliage, remains legible at favicon size, and uses no private
photos. Present the three concepts equally, alongside **none/revise**, with no default winner.
The owner approved the Option C compact-run cleanup variant of the revised Concept A direction on
2026-08-18 after iterative comparison; it is not the historical plated-chevron Concept C. Its three canonical editable
sources are `brand/gaia/full.svg`, `brand/gaia/compact.svg`, and `brand/gaia/micro.svg`, with the
exact palette, geometry, hashes, and role contract recorded in
[`docs/features/evergreen-identity.md`](../features/evergreen-identity.md). Generated public copies,
inline markup, and favicons are generator-owned; splash is mixed ownership only within markers and
`public/index.html` is generated by `build-html`. Option C supersedes prior production assets.

### Resident lifecycle and empty occupancy

Residents have `active` or `archived` lifecycle state. Archive reasons are `deceased`, `rehomed`,
or `other`; departure date is optional but, when supplied, is an exact date. Archived residents
appear in an archived section, retain stable IDs, photos, care, and history, and can never be
primary. Existing `active: false` data is migrated/normalized safely and compatibly. If there are
zero active residents, primary is nullable rather than fabricated.

Resident-less terrariums are valid at creation and in normal operation, including plant-only and
non-residential enclosures. Environment targets, sensors, schedules, plants, cleanup crew,
photos/uploads, camera habitat observations, and habitat reports continue. Recognition, sighting
queues, resident activity, and resident prompts require current active occupancy and return
`not_applicable` when the enclosure is currently empty. Catch-up, backfill, and reanalysis remain
habitat-only while currently empty unless a separately reviewed archived-period workflow is added;
all historical rows remain preserved. Historical timelines and reports may still resolve identity
from evidence-time occupancy under the conservative rules below. The UI says **No active
residents**, never “incomplete setup.” Archived care guidance remains available but is detached
from active enclosure targets.

### Succession and identity safety

Arrival date is optional and exact. Historical records preserve resident identity. Reactivation is
explicit and creates a new occupancy period. Recognition/calibration context is fresh: no inherited
sightings, photos, or false-positive learning. Habitat telemetry is continuous and enclosure-owned.
Legacy generic `resident_sighted` records are handled conservatively and are never relabeled to a
future resident.

### Legacy profiles and keeper continuity

Any archived resident may have an optional story, dates, selected photos, and factual history
highlights. Copy adapts to deceased, rehomed, or other. Archive UX explains that care guidance is
retained for historical reference but detached from active enclosure targets; a pinned remembrance
card is optional and must not compete with care alerts. A protected, explicitly requested backup
may include resident photos/care records. Lifecycle/profile data is restorable subject to
documented v1 exclusions, with a derived relative-path chronology/media index; it is not an
unqualified fully restorable archive.

There may be multiple Owners. Owner removal/demotion is a durable fail-closed saga: require recent
password/passkey re-authentication; transactionally check the final active Owner inside the
authority store; mark `revocation_pending` so every auth/session path denies; revoke local
sessions/reset tokens and Better Auth passkeys; finalize removal/demotion; and retain a durable
restart-retry journal. Pending/disabled accounts do not count as active Owners. Define self-removal
behavior, recovery, audit events, and re-auth lifetime as implementation choices in the milestone
design, without weakening these invariants. Pending denial covers password login, existing
sessions, passkey sign-in, password reset, and invitation/activation paths. Add a co-owner before
removing the old Owner; never
remove or demote the final active Owner. Portable attribution is only a keeper-entered display-label
snapshot—not username, email, or account ID—and restore never creates auth. The current backup
exclusion contract remains unchanged.

## Data model, version compatibility, and append-only safety

Freeze an additive, versioned **baseline authority**. `residents` may contain archived-only entries;
canonical zero-active output is exactly `primary_resident_id: null` and `resident: null`.
Occupancy periods are versioned baseline state authority, not a second append-only event authority.
Canonical lifecycle and occupancy fields always win. Legacy singular `resident`, legacy
`active:false`, and related aliases are input compatibility aliases only, used when the canonical
version is absent; they can never fabricate canonical output. Baseline writes are atomic.

Validate before write: primary is null or one active resident; archived residents cannot be
primary; periods for one resident cannot overlap; and conflicting primaries are rejected. Dates
are exact `YYYY-MM-DD` when present, otherwise `null` for unknown. Transition boundaries, when
represented, use start-inclusive/end-exclusive semantics; the user-facing exact departure date is
preserved separately. EV-01A must freeze open-ended/unknown occupancy resolution and convert
date-only lifecycle boundaries in the installation timezone. Registry resident/species aliases
clear explicitly when no primary exists.

Do not rewrite existing `*-observations.jsonl`: preserve unrelated fields, blank lines, malformed
lines, line endings, and untouched records verbatim. Migration tools are dry-run by default,
atomic, idempotent, and require an explicit apply flag. Ordinary v1 terrarium-file round-trip
preserves frozen filtering; manifest/category changes require v2. Protected resident profile data
is included only when explicitly requested; pending candidates, external camera frames, and auth
remain excluded. Lifecycle/profile data round-trips subject to documented v1 exclusions, either as
ordinary v1 terrarium files or through a separately reviewed v2 manifest change. Its human-readable
chronology/media index is derived, non-authoritative, uses relative
paths, and includes occupancy plus keeper-selected factual highlights.

### Shared evidence-time context

Implement exactly one injected `resolveResidentContextAt(timestamp)` shared by live, scheduled,
catch-up, standalone `catch_up.js`, backfill, reanalysis, reports, diagnostics, queues, feedback,
observations, and trends. Current recognition, learning, and confirmation queues first require
current active occupancy; when currently empty they return `not_applicable`, and catch-up, backfill,
and reanalysis stay habitat-only. No applicable occupancy means identity prompts and new resident
fields are omitted or explicit `not_applicable`, never `false` or an absence claim. Historical
timeline/report rendering resolves evidence-time occupancy without reactivating current queues.

Legacy generic `resident_sighted` rows are never mutated and never receive a synthesized ID. Derived
attribution is allowed only when the timestamp lies in exactly one unambiguous occupancy containing
exactly one active resident; label it `compatibility-inferred`, never confirmed identity. Unknown
timestamps, boundary ambiguity, overlaps, and multi-resident periods remain enclosure-level or
unassigned. Require a Gaia-to-successor regression fixture.

## UX, copy, and accessibility

Use one clear active roster and a visually separated archived section. Make archive, reactivation,
ownership removal, and any destructive media action explicit, confirmable, keyboard reachable, and
screen-reader announced. Archive copy must explain the lifecycle reason, exact departure date when
known, preserved history/media, and that care guidance is historical rather than an active target.
Use existing Settings forms, dialogs, focus restoration, visible focus, error linkage, and
one-primary-CTA rules. Empty states say **No active residents**, explain continuing environment,
sensors, schedules, plants, cleanup crew, photos/uploads, camera habitat observations, and habitat
reports, and expose only relevant continuing actions; identity actions are absent or
`not_applicable`. Do not imply absence or setup failure. Keep remembrance secondary to care alerts,
and distinguish habitat evidence, resident identity evidence, candidates, and uncertainty using
the existing safety/confidence language. Logo concepts need alt text, contrast, favicon-size
checks, and a no-private-photo asset review.

## Milestone ledger

Milestones are proposed reviewed PR slices. Each slice is cohesive and evidence-bound; do not
create arbitrary foundation-only PR sprawl. Prefer one integrated vertical slice where data
normalization, API behavior, UI empty states, and focused tests are inseparable.

| ID | Status | Proposed PR slice | Depends on | Acceptance evidence |
| --- | --- | --- | --- | --- |
| EV-00 | Merged — PR #488 | Canonical Evergreen tracker and generated project index. | None | `npm run update:project-index`; `npm run check:project-docs`; independent specialist review approved with no remaining must-fix findings. |
| EV-01A | Complete — merged through PR #492 | Umbrella outcome: nullable occupancy, habitat-only runtime, resident-less creation, and complete empty-state UI. | EV-00 | A0-A2 integrated evidence below; final cumulative release gate and Oracle approval landed in PR #492. |
| EV-01A0 | Merged — PR #491 | Dormant minimum occupancy authority, resolver, atomic baseline persistence, unified default-off cutover, migration building blocks, and epoch-CAS primitives. | EV-00 | 5,177 Jest tests at 100% coverage; full `ci:all`; independent Oracle approval; merged as `8520829`. |
| EV-01A1 | Complete — merged through PR #492 | Integrate every backend/runtime/report consumer behind the default-off cutover. | EV-01A0 | All 36 A1 boundaries integrated; 5,509 Jest tests passed at exact 100% statement/branch/function/line coverage; full `ci:all` and independent Oracle approval. |
| EV-01A2 | Complete — merged through PR #492 (`1248833`) | Activate migration/null contract with resident-less creation and the complete empty/error-state UI. | EV-01A1 | 5,687 Jest tests at exact 100% statement/branch/function/line coverage; Backup/Restore 381 primary + 25 secondary tests; occupied, resident-less, unavailable, and ambiguous Evergreen browser journeys 4/4; Evergreen visuals 4/4; Arcadia browser/visual parity; full `npm run ci:all`; independent Oracle approval. |
| EV-01B | Merged — PR #492 (`f0f1785`) | Archive/reactivate/succession UX, archive reasons/profiles, compatibility inference, and fresh recognition namespace. | EV-01A | Schema-v2 lifecycle authority; archive/reactivate/create/succession APIs and roster UX; fresh per-occupancy recognition namespaces across evidence, feedback, scoring, queues, identity shadow, and trends; uncertain read-time compatibility attribution without observation rewrites; durable journal/replay/startup repair; immutable restore plans with live preimage CAS, publication proof, exact recovery/finalization, and rollback preflight. Final evidence: 351 Jest suites / 5,998 tests at exact 100% statement/branch/function/line coverage; Backup/Restore 405 primary + 25 secondary tests; occupied/empty/error/ambiguous Evergreen journeys and visual baselines; Arcadia parity; full `npm run ci:all`; independent Oracle approval. |
| EV-02 | Merged — PR #495 (`639dea2`) | Legacy profiles plus scoped protected backup/readable export with derived relative-path chronology/media index and documented v1 exclusions. | EV-01B; backup/restore contract | Separate versioned profile authority; selected reference-media catalogue and explicit sensitive-archive acknowledgement; exact manifest-v2 closure with factual chronology; immutable additive restore preview/apply/resume/abort; frozen v1 behavior and auth/care/candidate/observation/external-frame exclusions. Final evidence: 356 Jest suites / 6,142 tests at exact 100% statement/branch/function/line coverage; Backup/Restore 495 primary + 25 secondary; 1,388 frontend tests; smoke, Arcadia, Evergreen browser and visual parity; structure, lint, and Python gates; independent review. |
| EV-03A | Merged — PR #498 (`46bf248`) | Explicit labels, five-minute single-use password/passkey re-auth, and serialized Keeper promotion; no removal endpoint. | EV-01B, EV-02; auth contract approval | Direct serialized promotion preserves existing Keeper sessions/reset tokens/passkeys and creates no pending saga. Evidence: 360 Jest suites / 6,215 tests at exact 100% coverage; 111 frontend suites / 1,479 tests; isolated Local-Auth Owner browser journey 1/1 plus Evergreen 7/7; fixed-clip style-guide visual harness and intentional baselines; bundle 545,715/549,888; concurrent promotion, grant binding/replay/expiry, passkey transient-session cleanup, strict v2/legacy migration, Demo/direct-Owner-invite denial, atomic audit/continuity outboxes, ambiguous response reconciliation, and focus restoration coverage. |
| EV-03B | Merged — PR #499 (`90167bd`) | Local Auth v3 migration, strict durable demote/remove saga, pending denial and recovery, exact action bindings, Better Auth cleanup, self-removal, continuity snapshots, audit lifecycle, and Owner-management UI. | EV-03A; one-Node writer and Better Auth 1.6.23 adapter | Evidence: backend 365 suites / 6,414 tests at exact 100% coverage; frontend 116 suites / 1,637 tests; Owner browser 7/7; bundle 545,838/549,888; full `ci:all` and structure gates green; cumulative Oracle approval `ora-27`. |
| EV-03C | Merged — PR #500 (`6fb663f`) | Strict continuity-event authority plus `keeper_continuity` manifest-v2 export/restore. | EV-03B; backup/restore contract | Evidence: backend 371 suites / 6,673 tests at exact 100% coverage; focused continuity 222 tests; Backup/Restore 522 primary + 25 secondary; full `ci:all`; architecture, server wiring, dead-code, complexity, size, project-doc, and docs-size gates green; cumulative Oracle approval `ora-32`. Immutable bounded snapshots preserve both EV-03B self-transition values without translation; strict archive closure and full preflight; durable capacity reservations prevent committed-but-unpublishable auth transitions; request-wide no-partial-write behavior; atomic under-lock restore boundary; additive idempotent replay including crash after authority write and restart; Local-Auth-disabled restore creates no auth; v1/EV-02 unchanged. |
| EV-04 | Merged — PR #503 (`3083b62`); superseded assets | Human-facing Gaia identity plus old-default dual-compatibility GHCR policy/verifier and cutover preparation. | EV-01B; PR #501 preparation; PR #502 dual-ready | PR #501 merged at `37cda38`; PR #502 merged EV-04A at `d105191`; PR #503 merged EV-04B at `3083b62`. The earlier 14-color full and six-color doodle compact were merged and released before owner approval; their implementation and release evidence remains historical. Option C now supersedes them. |
| EV-05 | Paused — current runtime healthy on 3.11.1/e4fbd6b0 format 2 with deployed human v9 branding; awaiting repository rename | Gaia closeout and operational handoff. | EV-01A, EV-01B, EV-02, EV-03, EV-04 | Current operational runtime is [3.11.1 app-only delivery](#3111-app-only-delivery-complete-2026-10-08). Human v9 branding deployed app-only via verified multi-arch image (3.11.1/e4fbd6b0). Shared quarantine blocks 2.1.0–2.1.11. Repository rename and final owner acceptance remain the sole EV-05 triggers (signing is owned by Amora A2-12.5–8). |

### EV-03 execution contract

`local-auth.json` remains the sole role authority under the supported one-Node-writer model. One
install-scoped serialized mutation primitive owns promotion, demotion, remove-access, disable,
re-enable, and pending transitions. Promotion is a direct serialized authority transition: inside
one fresh read and atomic replacement it consumes the bound grant, validates an active enabled
Keeper target, changes the role to Owner, and emits audit/continuity outbox entries. Promotion does
not set `revocation_pending` and preserves that Keeper's existing sessions, reset tokens, and
passkeys. Demotion, remove-access, disable, and re-enable use the revocation saga where applicable.
Their initial atomic replacement consumes the grant, validates actor/target, counts active Owners,
rejects final-Owner loss, marks the target `revocation_pending`, revokes Local Auth sessions/reset
tokens, and embeds the operation plus outboxes. Active Owner means canonical Owner role, enabled,
not removed, and not pending; corrupt non-empty roles fail closed. After a pending commit the
operation is roll-forward only.

The embedded operation carries an idempotency/operation ID, actor and target IDs, exact requested
final state, prior authority state, phase/checkpoints, timestamps, and outbox records. One
coordinator owns JSON-to-SQLite progress and startup replay before authenticated traffic. Its pinned
Better Auth 1.6.23 adapter transaction deletes and verifies zero sessions/passkeys for
`localauth:<targetId>` while retaining Better Auth user/account rows. Invalid journal/pending
combinations keep Owner mutation closed; valid operations retry by operation ID without the consumed
grant. Cleanup failure is a truthful `202 pending`, and only another active Owner may inspect/retry.

Re-auth is a five-minute, single-use, memory-only capability bound to actor user ID, current Local
Auth session ID, target ID, exact action/final role, and authority revision. Password re-auth verifies
the Local Auth password. Passkey re-auth uses a dedicated authenticated assertion without minting a
Local Auth login session and revokes its transient Better Auth session before granting capability.
Restart, logout, revocation, authority change, or consumption invalidates the grant.

Existing invitation flow creates a Keeper; promotion creates a co-Owner only after fresh re-auth.
Demo cannot be promoted. Demotion retains an active Keeper; Remove access creates a disabled Keeper
tombstone. Neither deletes user/password rows, and revoked credentials never return. Self-removal
requires another active Owner, clears the current session cookie after the pending commit (including
`202`), and cannot be undone by Demo cleanup failure. Audit outbox events use stable IDs and the
existing 90-day/10-MiB retention. The nonportable audit may include opaque Local Auth actor/target
IDs, but excludes email, username, display labels, portable account identifiers, ceremony data,
tokens, and credential IDs.

Pending denial covers password login, session resolution/session creation, reset request/completion,
setup-token recovery, passkey sign-in/registration, invitation accept/activation/reconciliation,
pending-target promotion, and re-enable. Sensors, schedules, camera/report processing, and machine auth remain
available. Continuity labels are explicit keeper input and immutable event snapshots only; they are
never inferred identity or current authorization.

### EV-02 execution handoff

**Observable outcome.** A keeper can add an optional factual legacy profile to an archived
resident, explicitly request a protected export containing that profile and keeper-selected
resident media, inspect a human-readable chronology/media index, and restore the portable profile
without importing authentication or changing active enclosure targets.

**Locked boundaries.** EV-02 owns resident story, exact/unknown lifecycle dates already authorized
by schema v2, keeper-selected factual highlights, selected resident media, the protected-export
consent/warning flow, and a derived non-authoritative chronology/media index. It does not own
multi-Owner transfer (EV-03), logo/repository rename (EV-04), automatic memorial narratives,
identity conclusions, veterinary claims, pending candidates, external camera frames, or auth data.
The normal v1 archive remains byte/filter compatible; no existing category is silently broadened.
Any manifest-v2/category change requires a separately frozen reader/writer contract that keeps v1
archives readable forever and preserves the source JSONL byte semantics in
[`docs/backup-restore-semantics.md`](../backup-restore-semantics.md).

**First implementation slice.** Start with a contract/repository inventory, not UI: identify the
schema-v2 profile extension point, current protected backup consent and auth-exclusion seams,
portable media path validation, restore preview/apply composition, and existing factual-history
renderers. Then freeze one integrated profile/export/restore shape before dispatching backend and
designer lanes. Prefer one vertical PR for authority, protected export, readable index, restore,
and profile UI because none is independently useful without the shared portable contract.

**Acceptance evidence.** Cover archived profiles with deceased/rehomed/other/reason-not-recorded
history; exact and unknown dates; zero-active and successor terrariums; selected and missing media;
relative contained regular paths; explicit sensitive-backup disclosure; v1 archive compatibility;
round-trip profile/media restore; derived index regeneration; auth/pending-candidate/external-frame
exclusion; arbitrary terrarium IDs; observation-byte preservation; interruption/restart recovery;
keyboard/screen-reader/profile empty-error states; browser/visual evidence; Backup/Restore, exact
coverage, full `ci:all`, independent review, and tracker/index updates.

## Per-milestone review and evidence contract

Every implementation PR must identify changed paths and preserve module boundaries: service factories
and injected paths on the backend; `ctx`/domain/features seams on the frontend. Evidence must cover
active, archived, zero-active, plant-only, succession, malformed/legacy data, camera-without-active,
and restore/auth-exclusion cases. Review must consider engineer, UX, designer, data scientist,
biologist, zoologist/keeper, and product-manager lenses. No milestone may claim review until a
reviewer has completed it. EV-00 received independent specialist approval after two correction
passes; later milestones require their own review.

## Risks and rollback

- **Wrong identity attribution:** fail closed to generic historical records; never relabel legacy
  `resident_sighted`; disable recognition for zero active residents and roll back only the new
  feature flag/API surface, not historical telemetry.
- **Data loss or JSONL rewrite:** dry-run, byte/hash fixtures, atomic apply, backups, and restore
  rehearsal are release gates. Abort on any unexpected line or media change; restore the prior
  version without rewriting source observations. EV-01A2 freezes the rollback floor at the first
  versioned authority migration: `1248833` is the minimum compatible authority-aware build.
  `EVERGREEN_CUTOVER=0`
  must never authorize a legacy writer against migrated data, and a successful pre-cutover v1
  Backup/Restore archive plus dry-run is required.
- **Care-target drift:** archived profiles are detached; reject writes that derive active targets
  from archived residents; preserve the last keeper-reviewed enclosure targets.
- **Auth lockout/privacy leak:** require recent re-auth, retain final Owner, revoke on removal,
  and reuse `lib/auth-data-protection.js`. Roll back owner-management routes/UI without importing
  or exposing auth data.
- **Rename breakage:** ship human-facing strings separately from internal identifiers; retain old
  compatibility paths; roll back public labels/repository configuration while leaving persisted
  data and storage paths unchanged.

### EV-01A2 rollback/restore evidence

`tests/evergreen-rollback-restore.test.js` and the shared restore suites use the existing v1
Backup/Restore machinery with sanitized fixtures for pre-migration legacy occupied,
post-migration versioned active, and post-migration versioned empty baselines. They verify actual
authority-aware apply and resume behavior, canonical baseline JSON/Markdown, versioned-authority
validation, exact null empty output, registry aliases, observation-byte preservation, and the
pre-cutover backup requirement. The immutable rollback floor is implementation commit `1248833`.

### EV-01B delivery and recovery evidence

EV-01B introduces schema-v2 lifecycle authority. Merge commit `f0f1785` is the immutable
schema-v2 operational floor. Before starting an older binary, operators must run
the read-only `npm run preflight:evergreen-rollback -- --max-schema 1`; a v1 archive/dry-run remains
required. Restore jobs freeze complete affected registry entries and the planned default before
any file write, validate the live raw preimage immediately before journaling, publish through
entry/default CAS while preserving unrelated live registry data, and durably mark publication in
both job and lifecycle repair state before exact finalization may delete evidence. Interrupted
records with write evidence but no immutable plan fail closed.

The principal recovery learning is that target-equal state is not proof of ownership: a concurrent
writer may coincidentally create the intended bytes. Safe resume therefore requires an independent
durable publication checkpoint, while first publication accepts only the frozen preimage. Registry
composition patches owned entries and planned top-level fields over the live registry rather than
replacing a frozen array. Synchronous and job restore share this CAS implementation, covered by
crash/restart, absent-ID, null-primary, metadata-drift, default-selection, and exact-journal-
retention regressions.

### EV-02 delivery and recovery evidence

EV-02 keeps protected profile authority outside ordinary notes traversal and links it only to an
existing archived resident under the baseline mutation/lifecycle fence. Protected export is a
separately requested manifest-v2 archive: it freezes factual lifecycle/profile state, stages only
explicitly selected canonical identity-reference JPEGs from no-follow descriptors, reports missing
selections as omissions, and derives a relative-path chronology. Ordinary manifest-v1 export and
restore behavior remains unchanged, while authentication, account attribution, care profiles,
pending candidates, observations, and external camera frames remain excluded.

Protected restore is upload-once, exact-terrarium, additive-only, and job-only. Preview verifies
manifest/ZIP closure, hashes, profile/history subjects, chronology regeneration, target paths, and
active/care/registry invariants before persisting an immutable private sidecar. Apply publishes
media, profile, and baseline through descriptor-relative CAS with durable intent/completion
checkpoints and an owner-token restore lock. Resume accepts only exact adjacent preimage/output
states; abort restores exact preimages in reverse order and rejects external mutations. Restart
rehydration retains interrupted jobs and sidecars until explicit resume or abort, never mutates the
registry, and never exposes host paths or private preimages in public status.

Final focused evidence is 356 Jest suites and 6,142 tests at exact 100% statement, branch, function,
and line coverage; Backup/Restore passes 495 primary plus 25 secondary tests; frontend passes 1,388
tests with the main bundle at 549,879/549,888 bytes. Browser evidence passes smoke 8/8, Arcadia 1/1,
and Evergreen 7/7; visual evidence passes standard 14/14, Arcadia 2/2, and Evergreen 13/13.
Structure, lint, Python/vision, and independent review evidence complete the milestone gate.

## Repository/GitHub rename operational checklist

1. Inventory explicit repository, Docker, GHCR, CI, documentation, badge, package, and deployment
   references, including hardcoded release validators; classify human-facing versus
   compatibility-sensitive.
2. Confirm `mv2sa/gaia-terrarium-tracker` availability and owner authorization; commit to leaving
   the old GitHub name unclaimed so redirects remain available, without creating a placeholder.
3. Integrate the owner-approved Option C sources; record source hashes, role usage, alt text,
   favicon rendering, and private-photo exclusion.
4. Publish and verify the new GHCR package, immutable digest, and permissions while the old GHCR
   path remains valid; migrate deployments and hardcoded validators, retaining the old path until
   every installation is confirmed migrated. Record the exact digest rollback map.
5. Rename GitHub repository only after deployment/validator migration; then update remotes, docs,
   Actions, GHCR references, and redirects, while leaving the old repo name unclaimed. Verify from
   a clean checkout; do not rename `terrarium-monitor`, API/event names, persisted formats, storage
   paths, or local folder.
6. Record rollback mapping and exact compatibility exceptions; never delete or overwrite the old
   persisted data layout as part of branding.

## Remaining external decisions (not implementation questions)

- Oracle approval is required before EV-03A implementation begins.
- Option C was explicitly approved by the owner on 2026-08-18; corrected-release publication and
  deployment remain separate owner-gated decisions.
- The owner/operator must authorize new GHCR publication and the eventual GitHub repository rename
  after dual-compatibility migration evidence is complete.

## Decision and review log

- 2026-08-09: Evergreen tracker created with the locked decisions supplied by the project owner.
- 2026-08-09: Independent Oracle correction pass 1 amended canonical baseline authority,
  evidence-time resolution, conservative legacy attribution, scoped backup semantics, fail-closed
  Owner saga, milestone slices, and rename cutover; no implementation milestone is claimed complete.
- 2026-08-09: Two bounded re-review passes resolved current-empty/evidence-time behavior, the frozen
  null-output contract, EV-01A metadata, timezone/open-period handling, revocation coverage,
  sensitive-backup disclosure, and materially distinct logo review requirements.
- 2026-08-09: Independent specialist review found no remaining must-fix items and approved EV-00 as
  merge-ready subject to project-doc, docs-size, and Markdown gates.
- 2026-08-09: EV-00 merged in PR #488 as `6f7ce58`; EV-01A is the next implementation slice.
- 2026-08-10: EV-01A0 merged in PR #491 as `8520829` after the full release gate and independent approval; nullable product behavior remains disabled.
- 2026-08-11: EV-01A1 reached an integrated candidate with all 36 A1 consumer boundaries marked complete. Node-owned staged report publication now keeps private manifests outside persisted roots, gives Python only timestamp-resolved context, and epoch/CAS-validates final publication. Focused report, runtime, recovery, backup, browser, visual, and Python evidence passes; final JavaScript coverage closure and independent review remain before merge.
- 2026-08-11: Independent A1 review found material gaps in mixed-context Oracle batches, post-hoc upload-award publication, historical diagnostics, and staged report compatibility/cleanup. The inventory was returned to pending for affected boundaries. Batch habitat projection and per-evidence diagnostic attribution are corrected with dedicated regressions; upload-award and report corrections remain under verification.
- 2026-08-11: All final-review findings were corrected and focused evidence reconciled: mixed batch habitat groups omit identity fields; upload awards resolve evidence time, bypass unresolved caches, and atomically finalize cache plus JSONL; diagnostics resolve every historical row; report enrichment/media remain inside Node-owned epoch/CAS publication while disabled behavior stays compatible. Final JavaScript coverage and independent re-review remain.
- 2026-08-11: A1 reached exact backend coverage with 324 suites and 5,507 tests passing at 100% statements, branches, functions, and lines. Oracle batch and per-frame publication accounting now treat only committed observations as complete; rejected epochs remain retryable. Complexity, dead-code, architecture, observation-write, resident-consumer, project-doc, and related structure checks pass. The first integrated `ci:all` attempt stopped only on two over-limit test files; their A1 tests are being split without changing behavior before the final release-gate rerun.
- 2026-08-11: The two oversized test files were split without behavior loss. Final evidence is 326 Jest suites and 5,509 tests at exact 100% backend coverage, full `npm run ci:all` across structure, lint, Node, frontend, Python, browser, and visual stages, and independent Oracle approval with no remaining findings. EV-01A1 is merge-ready; the unified cutover remains default-off and A2 remains dormant.
- 2026-08-13: EV-01B completed as one integrated vertical milestone. Schema-v2 lifecycle history,
  fresh recognition namespaces, compatibility-inferred historical attribution, roster UX, durable
  operation recovery, restore fencing/publication proof, and external rollback preflight are
  integrated. Final Node evidence is 351 suites / 5,998 tests at exact 100% coverage;
  Backup/Restore passes 405 primary plus 25 secondary tests; browser, visual, Arcadia, structure,
  lint, frontend, Python, and independent review evidence are recorded above. EV-02 is next after
  EV-01B lands and its immutable implementation commit is recorded as the rollback floor.
- 2026-08-14: PR #492 merged EV-01A1, EV-01A2, and EV-01B as `f0f1785`. This merge SHA is
  the immutable schema-v2 rollback floor. The implementation branch was deleted locally and
  remotely after merge verification; EV-02 protected legacy profiles/readable export is next.
- 2026-08-14: EV-02 completed as one integrated vertical milestone. Separate protected profile
  authority, selected-only manifest-v2 export, derived chronology, and immutable additive
  restore/recovery are integrated without widening v1 or importing auth/care/candidate/external
  media. Exact backend coverage, focused Backup/Restore, frontend, browser, visual, structure,
  lint, Python, and independent review evidence are recorded above; EV-03 is next.
- 2026-08-15: PR #495 merged EV-02 as `639dea2`. The feature branch was deleted locally and
  remotely after ancestry and merge-SHA verification; EV-03 multi-Owner authority is next.
- 2026-08-15: EV-03A reached an integrated candidate after Oracle plan approval and backend
  correction passes. Local Auth state/outboxes fail closed, password/passkey grants are operation-
  bound and single-use, promotion is serialized and credential-preserving, and the Owner UI uses
  explicit continuity labels. Exact backend, frontend, browser, bundle, structural, and repeated
  stable visual evidence pass; final cumulative review and `ci:all` remain before merge.
- 2026-08-15: EV-03A merged in PR #498 as `46bf248`. EV-03B reached an integrated approved
  candidate with Local Auth v3 migration, one-authority-queue durable demote/remove saga, exact
  five-minute action bindings, pending denial/retry and restart recovery, Better Auth cleanup,
  self-removal, continuity snapshots, durable audit lifecycle, and Owner-management flows. Evidence:
  365 backend suites / 6,414 tests at exact 100% coverage, 116 frontend suites / 1,637 tests, Owner
  browser 7/7, bundle 545,838/549,888, green structure gates, and cumulative Oracle approval
  `ora-27`. Full `ci:all` passes; merge remains. EV-03C follows after merge.
- 2026-08-16: EV-03B merged in PR #499 as `90167bd`. EV-03C reached an integrated release
  candidate with a strict non-auth continuity authority, crash-safe Local Auth outbox publication,
  explicit Owner-selected manifest-v2 export, and upload-once additive restore under the shared
  restore lock. Crash after authority publication resumes idempotently from the immutable staged
  archive; Local-Auth-disabled restore leaves `auth/` absent. Post-review hardening adds durable capacity
  reservations, atomic under-lock restore boundary persistence, parent-path symlink rejection, strict
  immutable label validation, and corrected terminal-operation pruning. Evidence: 371 backend suites /
  6,673 tests at exact 100% coverage, 222 focused continuity tests, Backup/Restore 522 primary + 25
  secondary tests, green architecture, server-wiring, dead-code, complexity, size, and docs gates,
  cumulative Oracle approval `ora-32`, and a passing full `ci:all`. PR #500 merged it as `6fb663f`;
  the remote feature branch was deleted and stale tracking refs were pruned.
- 2026-08-16: EV-04 preparation reached an integrated candidate. Three equally presented original
  symbolic Abronia SVG concepts plus none/revise remain deliberately unselected; 46 focused tests and
  independent visual review cover equal presentation, parse/source safety, favicon legibility, and
  corrected contrast. After independent review corrections, the portable rename manifest has 211
  entries classifying 343 non-overlapping physical occurrences across 175 candidate-source files:
  125 migrate, 16 dual compatibility, 175 retained internal, 26 test fixtures, and 1 blocked external.
  It inventories both current human-facing identities without matching the Gaia target; line-scoped
  selectors distinguish mixed release validators from frozen local/offline identifiers; package,
  container, app-event, wire, path, and storage identifiers remain protected; tracked Husky hooks are
  scanned; every physical span must have exactly one classification; semantic seams bind exact
  path/literal/line selectors. Its read-only checker rejects unknown,
  missing, count-drifted, overlapping, unsafe, ignored/local, or non-source entries; protects frozen
  wire identifiers; and requires the release/deployment semantic seams. The check is now blocking in
  local CI and GitHub CI. Focused evidence is 90 rename tests plus green design, project-doc, docs-size,
  size, complexity, lint, parity, and diff checks. Clean-clone proof, final `ci:all`, independent review,
  and PR remain. The earlier full gate passed before these review corrections and is therefore not
  final evidence; a post-review rerun is required. No logo winner, registry write, homelab restart,
  deployment migration, or repository rename has been authorized or performed. Independent review
  required two correction rounds for complete current-identity coverage, exact frozen identifiers,
  tracked-hook scanning, exact-one span ownership, and selector-bound semantic seams; the final
  re-review approved the corrected candidate with no remaining findings.
- 2026-08-16: Final post-review evidence is complete. The reviewed candidate passes clean-clone
  preparation checks and the full local release gate across structure, lint, Node, frontend, Python,
  browser, and visual stages. A repeated external-font request in the unchanged style-guide harness
  failed before screenshot comparison; the harness now waits for every font request to settle and
  still awaits the complete font set. It passes the standard visual suite twice consecutively and in
  the final integrated gate, 14/14 each time, without product or baseline changes. PR #501 merged EV-04
  preparation at `37cda38` (implementation `e975b80`).
- 2026-08-16: Logo selection was reviewed across the three Abronia SVG concepts and recorded truthfully
  as `Concept A — revise`; identity wiring remains blocked until an accepted revised asset is provided.
  EV-04A dual-ready candidate is implemented: closed image repository policy in `lib/image-repository-policy.js`
  (`old` -> `ghcr.io/mv2sa/terrarium-tracker`, `gaia` -> `ghcr.io/mv2sa/gaia-terrarium-tracker`, default `old`),
  Compose internal digest allowlist in `scripts/check-compose-env.js`, command manifest and non-publishing
  workflow/local dry-run parity (`scripts/release-ci/dry-run-parity.js`), dual-namespace reservation checks
  in `scripts/release-ci/reserve-release-id.js` and `lib/services/release-ledger.js`, and read-only dual
  image index verifier in `scripts/release-ci/verify-dual-image.js` with exact CLI, four raw inspect refs,
  platform descriptor parity, recognized BuildKit attestations, and sanitized rollback JSON without live
  registry calls. The homelab server is the sole known old-path live deployment and the current workstation
  is the intended eventual publisher (planning input only; no publication, credential, workflow dispatch,
  restart, migration, or rename authorization; all hard pauses in `docs/release-distribution.md` §9 preserved).
  Final focused evidence passes 588 tests across 10 suites, including compose policy, command
  manifest, dry-run parity, workflow extraction, release ledger/reservation, dual-image verifier,
  rename inventory, and logo concept coverage. Structural, parity, documentation, and lint gates also
  pass. Clean-clone proof and the final full `ci:all` pass every stage; cumulative Oracle review is
  approved after adversarial corrections to workflow parsing and verifier validation. EV-04A is
  merge-ready. The feature contract is documented at
  `docs/features/evergreen-ghcr-cutover.md`.
- 2026-08-17: PR #502 merged EV-04A at `d105191`. The earlier revised Concept A direction followed
  deterministic vectorization, palette cleanup, and constrained Bézier optimization.
  Corrected metrics selected a conservative 14-color full mark (2,726 anchors / 3,007 commands) only
  after real geometry gates passed; a separate six-color compact mark carries the identity at small
  sizes. Those prior 14-color full and six-color doodle compact assets were merged in PR #503 and
  published in immutable release 2.1.0 before owner approval. Independent specialist visual review
  was not owner approval. EV-04B wired that historical family through one deterministic generator across first-paint
  splash, strict-CSP Local Auth, style guide, and SVG/PNG/ICO favicons. Product display copy is Gaia;
  frozen internals and historical records remain intact. Focused implementation and post-cutover rename
  evidence are green. The Dockerfile display-title update was propagated through the canonical
  isolated-runtime, frozen-benchmark, and conditional-integration evidence generators; focused
  evidence passes 33 Python tests plus five Jest tests and is byte-stable. The final
  `DESIGN_REVIEWED=1 npm run ci:all` passes every stage, including exact 100% Python coverage,
  8/8 smoke, 1/1 Arcadia browser, 7/7 Evergreen browser, 7/7 Owner browser, 14/14 standard visual,
  2/2 Arcadia visual, and 13/13 Evergreen visual tests. Independent Oracle review approved the
  EV-04B implementation and technical evidence, not the artwork; owner artwork approval remained
  separate and was given for Option C on 2026-08-18. It is release-ready for PR with all external publication, deployment, restart, and rename actions
  still paused.
- 2026-08-17: PR #503 merged EV-04B at `3083b62`; the feature branch was deleted locally and
  remotely, `master` matches `origin/master`, and the merge tree matches the reviewed candidate.
  Merged-tree checks confirm all eight generated Gaia assets are current and the rename inventory
  still has zero live migration entries with 253 compatibility/history occurrences classified.
  EV-05 local restore/rollback evidence passes 14 focused preflight/restore tests, 522 primary
  Backup/Restore tests plus 25 secondary tests, and a read-only synthetic preflight over occupied
  and resident-less schema-v1 authorities. No additional Evergreen feature-code implementation is
  currently identified; operational execution still requires explicit owner authorization for
  credential configuration, real GHCR publication, live dual-digest verification, homelab
  migration/restart, repository rename, and final acceptance. Signing is not an EV-05 completion
  claim: the separate A2-12.5–A2-12.8 verifier, pinned-Cosign, key-procedure, and bundle work remains
  unimplemented outside Evergreen and subject to its own hard pauses.
- 2026-08-17: The owner authorized GHCR publication only; signing, homelab migration/restart, and
  repository rename remained prohibited. PR #505 merged a fail-closed parser for the exact
  authenticated Buildx missing-tag response. PR #506 then committed the append-only reservation for
  `2.1.0` at reviewed source SHA `aa47ec3516c4abae2cc1d4cfd4a8abd29ed48b25`. A clean
  detached checkout of that exact source was built once for `linux/amd64` and `linux/arm64`, with
  both private GHCR tags. Both tag refs and both digest refs resolve
  to index `sha256:d0d21114f08aa3f662de85694b59174231b45a8f13cc20076117b8125a653886`;
  runnable children are amd64
  `sha256:0f80dbf1ffc3fe615fb92b5be3548dbb984ee187fc715311671bf35c10bc0b63` and arm64
  `sha256:8064e0288fe81b89323ed00cd968bde6fb4278eb8baf7cde96bcba7ffdd2576f`.
  `verify-dual-image.js` passed all four raw inspections, exact root digest checks, recognized
  BuildKit attestation descriptor/reference validation, and child parity. Authenticated pulls succeeded for both architectures through both
  repository namespaces. Image metadata on both paths records version `2.1.0`, revision
  `aa47ec3516c4abae2cc1d4cfd4a8abd29ed48b25`,
  non-root user `10001:10001`, data format `1`, and title `Gaia Terrarium Tracker`. No container was
  started and no homelab migration, deployment restart, signing, or repository rename occurred.
- 2026-08-18: The owner explicitly approved Option C after iterative comparison. The exact
  eight-color, shared-geometry full/compact/micro sources and hashes are recorded in the identity
  contract. Option C supersedes the prior production assets; release 2.1.0 is quarantined,
  undeployable, and must never be retagged, republished, or deployed. Corrected-release publication,
  signing, homelab operations, and repository rename remain separately authorized decisions.
- 2026-08-18: Option C reached an integrated release candidate. Three byte-frozen canonical sources
  generate nine checked derivatives; pinned `@resvg/resvg-js` produces deterministic 16/32px PNGs
  and their byte-bound ICO, while splash and all Local Auth documents contain exactly one approved
  compact inline mark under the unchanged strict CSP. `/style-guide` records full 96px+, compact
  64/32px, and micro 16px use with updated stable baselines. Compose preflight rejects the immutable
  2.1.0 index plus both child digests through either GHCR namespace. Focused tests pass 147 Jest and
  10 Vitest cases; 3 first-paint and 10 targeted visual checks pass; structure, lint, bundle, docs,
  and the full `DESIGN_REVIEWED=1 npm run ci:all` pass every stage. No image publication, deployment,
  restart, signing, or repository rename occurred.
- 2026-08-18: Corrected-release and populated-install cutover safety reached an implementation
  candidate after three provider-dropped delegated attempts were confirmed to have produced no
  artifacts and completed directly. The candidate binds every dry-run and actual dual-publish build
  to the committed release-ledger revision through a clean detached worktree descended from the
  approved Option C merge; verifies exact version/revision/data-format metadata on both runnable
  child platforms in both namespaces; and preserves later reservation-commit provenance. The live
  lane uses one exact internal Compose set with UID 10001, MTU 1280, reviewed persistent mounts,
  personal CLI providers disabled, and image-owned version fields protected from `.env` overrides.
  Existing-data safety is now one operation-long private lock/journal: shared read-only startup
  compatibility probe, quiesced bounded-memory notes archive and restore preview, exact V8
  SQLite-native authority snapshot with aggregate equivalence, atomic complete evidence publication,
  separately authorized format marker bootstrap, closed six-root exact-mode ownership inventory with
  durable per-object recovery, target/rollback mount probes, atomic environment activation,
  `--no-build` app-only start, health/Pi continuity evidence, and incompatible-write-aware rollback.
  Current evidence: 526 integrated focused tests pass across 14 suites; exact backend coverage passes
  379 suites / 7,080 tests at 100% statements, branches, functions, and lines. The preserved local
  rollback image also passes its self-contained format/registry/baseline compatibility probe as UID
  10001 against synthetic mounts. Dead-code, architecture, size, complexity, release parity, Compose
  development compatibility, ESLint, YAML, ShellCheck, and diff checks pass. The final
  repeated final `DESIGN_REVIEWED=1 npm run ci:all` passes structure, lint, Node, frontend, Python, browser, and
  visual stages, including 7,080 exact-coverage Jest tests, 447 vision tests, 8 smoke, 1 Arcadia,
  7 Evergreen, 7 Owner, 14 standard visual, 2 Arcadia visual, and 13 Evergreen visual journeys.
  No release reservation/publication, marker/ownership apply, environment change,
  container restart, signing, or repository rename has occurred.
- 2026-08-19: Safety implementation PR #509 merged at `a2f079e`; reservation PR #510 bound
  release `2.1.1` to that exact implementation revision. One multi-arch build published both private
  namespaces at index `sha256:1f0547937bf33a607b214b3835289002fc2c70f2369d761737f89fb5c1a95e6b`,
  with amd64 child `sha256:2436d1fc8fcd5d432b5efa8f6552e079e51a2e836559238e713f34004c81f4d3`
  and arm64 child `sha256:dfed7baaefa07a927e9a3e6b3d9cb5b4d841675f376c4dea05fbb294e727f98c`.
  Four-reference index verification and all child version/revision/data-format metadata checks pass.
  The authorized live preflight then stopped before backup or mutation because both populated
  enclosure baselines are legacy documents without `schema_version`; target startup would perform a
  schema-v2 forward migration, so automatic old-image rollback cannot be claimed. The prepared
  operation had no completed steps and was closed without product-data mutation. The original app
  was restarted healthy immediately; the same Pi daemon continued acquisition, its SQLite
  `quick_check` remained `ok`, all producer/generation sequences and acknowledgements stayed
  monotonic, and backlog remained healthy. Release `2.1.1` is therefore quarantined and must never
  be retagged, republished, or deployed. A new SemVer must contain the supervised backup-first,
  no-auto-rollback migration/recovery correction before the authorized cutover resumes.
- 2026-08-19: PR #511 merged shared quarantine authority that blocks deployment and publication of
  `2.1.0` and `2.1.1` while retaining read-only historical verification. The format-2 correction is
  now implemented for review: release images and `/api/version` report app-data format 2; deterministic
  migration plans distinguish supported legacy, valid schema-v1, valid schema-v2, malformed, and
  unsupported baselines; normal server/catch-up startup refuses implicit migration; a dedicated
  checkpointed CLI reuses the existing locked baseline/registry publication path; preflight captures
  backup plus exact migration-owned preimages before mutation; the operation journal durably marks
  `in_progress` and incompatible writes before the first migration command; marker creation/CAS to
  format 2 occurs only after verified output; post-boundary rollback is forbidden; exact targeted
  recovery restores only registry/baseline/Markdown/terrarium-manifest/marker preimages and leaves
  observations/auth/sensor authority untouched; private ownership plus shared UID-10001 ACL migration
  and extended mount probes are fail-closed and recoverable. After successive Oracle corrections,
  recovery is descriptor-relative and whole-set prevalidated, marker advancement is exact-preimage
  CAS, ACL plans are hash-frozen and exactly revalidated, image/OCI child identities are bound, and
  verified migration checkpoints require every planned output byte. ACL and recovery sequencing now
  persist their plans/phases before mutation, resume exact interrupted postconditions, and never let
  a dry-run advance the journal. Oracle approved the corrected candidate after six blocker reviews.
  Current evidence: 25 focused crash/recovery tests pass; exact backend coverage passes 384 suites /
  7,131 tests at 100% statements, branches, functions, and lines; Backup/Restore passes
  522 primary plus 25 secondary tests; release parity, architecture, size, complexity, lint, YAML,
  ShellCheck, and docs gates pass. The final `DESIGN_REVIEWED=1 npm run ci:all` passes structure,
  lint, Node, frontend, Python, browser, and visual stages, including 7,131 exact-coverage Jest
  tests, 447 vision tests at 100% coverage, 8 smoke, 1 Arcadia, 7 Evergreen, 7 Owner, 14 standard
  visual, 2 Arcadia visual, and 13 Evergreen visual journeys. No live mutation resumed.
- 2026-08-19: PR #512 merged the supervised format-2 implementation at `c50d726`; PR #513
  reserved `2.1.2` at that exact revision. One multi-arch build published both namespaces at index
  `sha256:5abfbf11a315ca54c1804ba9a199aaaa90735adb7d8dc913383c7f2eedcadb10`, with amd64 child
  `sha256:b7301d307f70e72bba299048a71b75702de037ebe41fca7a0d2fe9c9cc021c7f` and arm64 child
  `sha256:34b1f1050ff83b28ffca1bed45799424f6f87468d5957e759645831f617bbc88`.
  Independent four-reference and metadata verification passed. The first target-image live probe
  then failed safely before journal creation, backup, downtime, permission changes, or data mutation:
  `scripts/evergreen-startup-probe-cli.js` imported `server.js` solely for canonical Markdown,
  and application initialization attempted to `chmod` read-only staging mounts. The original app
  remained healthy on its local image and Pi PID `93170`/start ticks stayed unchanged. Release
  `2.1.2` is immutable and quarantined; it must never be retagged, republished, or deployed. The
  `2.1.3` correction instantiates the existing canonical baseline renderer through a pure adapter,
  removes all server/runtime initialization from the probe, and tests that any `chmod` or `mkdir`
  attempt fails the regression.
- 2026-08-19: PR #514 merged the pure read-only probe and shared quarantine enforcement; PR #515
  reserved `2.1.3` at `f8622bf`. One build published index
  `sha256:5e7f3638b47932c262df83649f31437e57b4fbbbb9a85491b608b286203ca5c3`,
  amd64 child `sha256:a8306e9cd3dc20ba61dd94447f827298fb3287ffe60b911d22ed9bea3cbf1c71`,
  and arm64 child `sha256:ea5e734175e0e74d6577d9cdfa0a72cb12a7c0a725fcd42d957e3f4738614065`.
  The corrected target probe succeeded read-only and reported the exact two-baseline migration plan.
  The next pre-journal permission plan then failed safely because `/home/keeper/terrarium-notes/auth`
  is a strict private descendant of the shared notes root, which the shipped planner rejected rather
  than pruning. No journal, backup, downtime, ACL/ownership change, or data mutation occurred; the
  app remained healthy and Pi PID/start identity remained unchanged. Release `2.1.3` is immutable
  and quarantined. The `2.1.4` correction requires all six private roots to pre-exist before the
  journal; carries their path/device/inode identities in the hashed ACL plan; binds every absolute
  root ancestor and object through held `O_NOFOLLOW` descriptors; never traverses or applies ACLs
  below private identities; validates plans/exclusions on resume; and freezes private/shared plans
  before mutation. Mount verification uses canonical `--mount` binds and anonymous `O_TMPFILE`
  descriptors, so it creates no directory entry and works in both target and rollback images.
  Oracle approved the final descriptor-first model. Focused safety passes 94 tests; exact backend
  coverage passes 386 suites / 7,158 tests; Backup/Restore passes 522 primary plus 25 secondary.
  The final `DESIGN_REVIEWED=1 npm run ci:all` passes every structure, lint, Node, frontend, Python,
  browser, and visual stage on the exact landing bytes.
- 2026-08-20: PR #516 merged the descriptor-first ownership/mount correction and PR #517 reserved
  `2.1.4` at `9fd008b`. One build published index
  `sha256:96ae2565e539af814a8ac8e996a6527aea9083dd7413d1031330205fe436e7f8`,
  amd64 child `sha256:5291be6b38b7382af4bb5bf3778c02b2d4791f05a06d54c52c78109a7149565a`,
  and arm64 child `sha256:a867ada0000ef24149364592e5fb3f679dbff8238bf78f2fc5b3f3b49050c727`.
  Independent verification passed. The fresh pre-journal live planner then failed safely on a shared
  timelapse file owned by the NAS UID because ACL apply opened shared files `O_RDWR`; no journal,
  backup, downtime, ownership/ACL change, or data mutation occurred. The app and Pi remained healthy.
  Release `2.1.4` is immutable and quarantined. The `2.1.5` correction keeps private ownership files
  `O_RDWR` but opens shared ACL file leaves with Linux `O_PATH|O_NOFOLLOW`, retaining descriptor,
  ancestor, inode, and ACL guarantees without requiring payload read/write permission.
  Oracle approved the `O_PATH` split. The complete live permission dry-run succeeds across 728
  private and 3,357 shared objects with zero private ACL leakage. Exact backend coverage passes 386
  suites / 7,165 tests; Backup/Restore passes 522 primary plus 25 secondary; the final
  `DESIGN_REVIEWED=1 npm run ci:all` passes every stage.
- 2026-08-20: PR #524 merged split persistent marker state and PR #525 reserved `2.1.8` at
  `698a717`. One build published index
  `sha256:5613c70f3ed36cde8a41da995506c56ed8bec66f9e217a1177232ee4784330c3`,
  amd64 child `sha256:1d6fa3e64dfeb83f1e3dbcc3c086274667f650f36b71c0f18718d50153fa45dc`,
  and arm64 child `sha256:88c36dee0346a8f4a9cf1b186cc5528e8586f772749668b6b5decec08fd787aa`.
  Fresh request preflight then caught that `runMigrationAction` required the format marker in its
  post-migration verification even though marker creation is the next journal phase. No journal,
  backup, downtime, ownership/ACL change, or data mutation occurred. Release `2.1.8` is immutable
  and quarantined. The `2.1.9` correction verifies migration output with `requireMarker:false`, then
  advances to the separately authorized marker action; marker-required verification remains after
  marker creation and before environment activation.
  Oracle approved the corrected phase ordering. Focused sequencing passes 118 tests; exact backend
  coverage passes 386 suites / 7,197 tests; Backup/Restore passes 522 primary plus 25 secondary; the
  final `DESIGN_REVIEWED=1 npm run ci:all` passes every stage.
- 2026-08-20: PR #526 merged post-migration verification ordering and PR #527 reserved `2.1.9`
  at `1ba3d0e`. One build published index
  `sha256:a76d9b53f117d2d81de1b8cb5a81ab90457d9ad81c2b2664ff4daff59705b815`,
  amd64 child `sha256:de0b3edff48fd2f180638663a211a4c404380595bc800415e6bdbfadbd9db159`,
  and arm64 child `sha256:84efe139b46794212997a45f07a9e355a61ed149e6d0bd13018a864fa5b9a076`.
  Backup, ownership, migration, and marker succeeded. Environment activation stopped before target
  start because the operation's target hash/Compose render included marker/staging host bindings not
  managed by `activateEnvironment`. Verified recovery restored all preimages; recovery then exposed
  that atomic replacement drops effective shared ACL masks, which were safely replayed before the
  preserved app restarted healthy. Pi continuity passed and the journal resolved recovered. Release
  `2.1.9` is immutable and quarantined. The `2.1.10` correction manages all request-bound environment
  keys through an explicit host-path whitelist and applies a recovery-specific descriptor-safe ACL
  plan before restarting the old app. Oracle approved the activation whitelist after its earlier
  override finding was fixed. Focused activation/recovery tests pass 42 cases; exact backend coverage
  passes 386 suites / 7,205 tests; Backup/Restore passes 522 primary plus 25 secondary; the final
  `DESIGN_REVIEWED=1 npm run ci:all` passes every stage.
- 2026-08-20: PR #520 merged external post-backup recovery confirmation and PR #521 reserved
  `2.1.6` at `9c719ad`. One build published index
  `sha256:b1b251855eba91ab64a3267ef59389f5d322c9c83abca08f2283285bcdd5e786`,
  amd64 child `sha256:23864683699aa9c95df848e0bfc9e7388cd93dba11b6940021da347a0b110ef1`,
  and arm64 child `sha256:b8587c3e067b7b444f984291459ea64ea58de891ecbd2243237407eb1b92cbbc`.
  Target/rollback probes and backup completed, but journal acceptance failed before ownership or data
  mutation because host preflight used the startup probe's placeholder Markdown renderer while the
  target image used the canonical renderer, producing different migration plans. The original app
  restarted healthy and Pi continuity passed. Release `2.1.6` is immutable and quarantined. The
  `2.1.7` correction injects the same pure canonical baseline renderer into host preflight, so target,
  backup evidence, and migration execution share one plan implementation.
  Oracle approved the shared renderer. Focused parity passes 105 tests; exact backend coverage
  passes 386 suites / 7,181 tests; Backup/Restore passes 522 primary plus 25 secondary; the final
  `DESIGN_REVIEWED=1 npm run ci:all` passes every stage.
- 2026-08-20: PR #522 merged canonical host/target migration planning and PR #523 reserved
  `2.1.7` at `e732804`. One build published index
  `sha256:c4884369fc005b2b73a0d4d4e0607a0e319a639b2c789c7c9f9eb5d60ce6cc34`,
  amd64 child `sha256:0bae87e3473a05497c763a28b8ad6180edaed894f4f0e6e5f873b36c080eba40`,
  and arm64 child `sha256:d77fef868d2740a061e5696158c16690f2ecc39be5ae08009a328346d7f47855`.
  Backup, ownership, target/rollback mounts, and migration completed; before marker creation/target
  start, the post-migration probe exposed that Compose did not mount the operation's persistent
  app-data-format marker state into the app. Exact backup preimages were restored, the preserved app
  restarted healthy, Pi continuity passed, and the journal resolved recovered. Release `2.1.7` is
  immutable and quarantined. The `2.1.8` correction adds an explicit persistent marker-state
  environment/host mount and makes it mandatory in internal-mode Compose validation.
  The final design separates private journal state from the runtime marker root, binds the rendered
  Compose source to the request, includes `app-data-format` in descriptor-safe ownership, writes the
  marker as UID/GID 10001 mode 0600, and restores it through the same split root. Oracle approved the
  complete marker/recovery contract. Focused tests pass 123 cases; exact backend coverage passes 386
  suites / 7,189 tests; Backup/Restore passes 522 primary plus 25 secondary; the final
  `DESIGN_REVIEWED=1 npm run ci:all` passes every stage.
- 2026-08-20: PR #518 merged the shared-file `O_PATH` correction and PR #519 reserved `2.1.5`
  at `e84c0d3`. One build published index
  `sha256:6ba9b74313954bf99f0bf17152066e9cc02e740438ec5e7ed44700a2ee040ab7`,
  amd64 child `sha256:c468a8ac9a461c7d5fcfb1fcfce27d6e41daab9c74df825ce7282e4412d6529e`,
  and arm64 child `sha256:a50ddd292a8dd51ae56813154efe96cb57561161ba6df77fd9b22892dcd0fc8a`.
  All target and permission pre-journal checks passed. Request construction then exposed a recovery
  authorization cycle: the immutable request required the evidence hash, while the generated
  evidence itself binds the immutable request hash. No journal, backup, downtime, ACL/ownership
  change, or data mutation occurred; the app and Pi remained healthy. Release `2.1.5` is immutable
  and quarantined. The `2.1.6` correction authorizes recovery with the already-known operation ID and
  immutable operation-config SHA-256; the generated evidence remains independently journal-bound.
  The final design instead supplies operation ID and the journaled evidence-manifest SHA-256 as
  explicit post-backup recovery CLI arguments, outside the immutable request, eliminating every
  self-hash cycle while preserving exact evidence binding. Oracle approved it. Exact backend
  coverage passes 386 suites / 7,173 tests; Backup/Restore passes 522 primary plus 25 secondary;
  `DESIGN_REVIEWED=1 npm run ci:all` passes every stage.
- 2026-08-20: PR #528 merged the activation whitelist and recovery ACL plan correction, and PR #529 reserved `2.1.10` at `9045c7a`. One build published index `sha256:d9481831f5e50e7d6c092eb8f0592cfe18259e9f077582077a35414afb3fdb9e`, amd64 child `sha256:21aec895617d4824141a3b1fdb602c904eb6f0844a0af05cd489b9b4c5de5312`, and arm64 child `sha256:50f96e2cb993a1ad4315b596669ead631d8f68c9fd0818bbceed6a0e4f253807`. The first request canonical Compose binding mismatch recovered exactly before target start. A retry exposed a reproducible shared ACL mask execute regression where shared ACL replay can expose execute mask bits on regular data files. Backups and preimages were restored, marker remained absent, the original development app remained healthy on format 1, and Pi PID/ticks continuity remained healthy. Release `2.1.10` is immutable and quarantined. The `2.1.11` candidate uses effective-permission-preserving explicit ACL masks and schema v2; it also binds numeric UID/GID and ACL identities, rejects hard-link aliases, and validates every planned object before the first mutation. Focused cutover, ACL, and recovery tests pass 50 cases; exact backend coverage passes 386 suites / 7,225 tests; cumulative Oracle review approved the correction; and the final `DESIGN_REVIEWED=1 npm run ci:all` passes every stage.
- 2026-08-20: PR #530 merged the effective ACL permission preservation correction, and PR #531 reserved `2.1.11` at revision `65adfec5429b14c19f0d0772f83ed55534cb2f74`. One build published index `sha256:7ecb2adf47ad98b651a938b8637a647573b4f779d8415c5e93fc9993741f9153`, amd64 child `sha256:33c249562a5e8b79dbd82cdd0497dadbf3f9557100b572e144b24bb0f8f57858`, and arm64 child `sha256:1525c81297b2ec7553a1f4c71532f85bd7e856164af357e4f2280813d458f50f`. Live cutover execution verified backup, ownership, schema-v2 ACL, migration, marker, environment, and start sequencing succeeded. Target never served due to `EACCES` registry reads (post-migration atomic replacements lose UID10001 ACL access) and `RESIDENT_PROFILE_AUTHORITY_ROOT_UNSAFE` (mixed resident-profile host paths lack required base binding). Target was stopped. Request marker hash mismatch initially blocked normal recovery (marker recovery expectation is not journal-derived); exact preimages were restored with the journal marker hash, then normal schema-v2 ACL and restart recovery completed. Marker is absent, original development format 1 app is healthy, and Pi PID/ticks/integrity/sequence/ACK/backlog remain healthy; journal resolved and was released. Release `2.1.11` is immutable and quarantined. The `2.1.12` correction binds a fresh replacement-inode ACL plan before mutation, applies it before target probe, journals exact marker bytes before publication, derives marker recovery only from journal authority, and binds the canonical resident-profile host base plus exact activated Compose hash. Focused cutover, marker, ACL, recovery, and Compose tests pass 171 cases; exact backend coverage passes 387 suites / 7,254 tests; cumulative Oracle review approved the correction; and the final `DESIGN_REVIEWED=1 npm run ci:all` passes every stage.
- 2026-08-20: PR #532 merged the post-migration safety correction and PR #533 reserved `2.1.12` at `ac244819667d992e0222b325e1992f1cd77c3ec7`. One build published index `sha256:3d3f1c8f072e589383fb6e2e7d320bf9a68b1f3885d84d24d909f83f1e883aa2`, amd64 child `sha256:98d672ef061b0e992bc7fac5a17343e970bf8d5f15d55eb3e199eafa5ac5421d`, and arm64 child `sha256:7b7d22964c3b135374445627815b60e1dd9118372a908bceafcf1a09d7453950`. Operation `4364b3f8-7fc6-4be8-aa45-25353a9dbd37` completed the backup-first format-2 cutover and resolved normally. The live app runs the immutable index as UID/GID 10001 with version `2.1.12`, revision `ac244819667d992e0222b325e1992f1cd77c3ec7`, app-data format 2, zero container restarts, all ten expected persistent mounts, and marker hash `b1835663f25b0bddcb4c034d5d3f9cd64bc577b2f360be50b28b7ed6419347cf`. Both occupied baselines are schema version 2 and a fresh marker-required target probe reports no migration required. Repeated Pi checks preserve PID/start ticks, database integrity, monotonic sequences and acknowledgements, and healthy backlog. The verified backup, authority snapshot, rollback image, operation journal, and private manifests remain retained outside live roots.
- 2026-10-06: Canonical **source** brand mark promoted to the owner human v9 node/loop cleanup lineage (152 paths, 8 approved colors, 1024 viewBox/path geometry parity across `full.svg`, `compact.svg`, and `micro.svg`). Reviewed and compared in `tools/gaia-shape-review` (v8 calico tweaks → v9-human manual cleanup); sanitized with pixel-identical topology repair into normalized canonical assets (`full.svg` 58,028 bytes / `741651d79c99038d63a24fff8edb05a543d0b044b74c0c7be9619c8d147a70e7`, `compact.svg` 58,036 bytes / `4903be85ec985149e013ee789819c1b50b3b5e2ed6220d94d03314945a800ac1`, `micro.svg` 58,034 bytes / `c2bcd6341d673a391dcd13d5f6afafe932a11840e1efeaaf1a808b804847387e`), superseding prior calico source geometry. Prior calico geometry is preserved at `brand/snapshots/calico/`; historical v6 snapshot remains preserved at `brand/snapshots/v6/`. Technical evidence includes deterministic brand asset generation, exact 152-path count, approved 8-color palette, strict-CSP inline module and generated derivatives, visual and parity verification. The deployed 3.11.0 / `60807391` artifact predates this mark and remains the current healthy format-2 runtime; no GHCR image publication, release tagging, container deployment, live restart, data migration, signing, or repository rename is authorized. EV-05 remains paused awaiting explicit repository rename and final owner acceptance.
- 2026-10-08: **Historical reservation checkpoint.** Immutable release reservation committed for Gaia `3.11.1` to exact master revision
  `e4fbd6b0200713a60c280c878427312d3d04d0fe` (PR #876 merge, containing human v9 from PR #868 /
  source commit `d5bcaa30`). Nine generated brand assets and HTML parity passed, alongside 56
  focused Jest tests and 13 Vitest tests; hosted CI run 37692732633 passed all four jobs for the
  exact release source. The append-only reservation passed git-tag and dual-GHCR absence checks.
  The Owner authorizes reviewed PRs, merge, dual-GHCR publication, and app-only deployment for
  live v9 visibility, excluding repository rename, Pi operations, migrations, recovery archive
  enablement, and data mutations. At this checkpoint publication and deployment remained **pending**;
  the live runtime remained healthy on 3.11.0 / `60807391`, format 2. EV-05 repository rename remains paused.

  PR #878 merged the reservation as `c9398c2b`. Local acceptance proved all 39 commands and 640 suites
  passing at reservation tree `13ad8581`. Hosted CI run 37737562680 encountered generic 5,000 ms
  timeouts without assertion failures: attempt 1 failed only `tests/gate6b/private-copy-rehearsal.test.js`
  line 124 (`fails closed on malformed command options and refuses to replace an existing report`);
  attempt 2 passed that suite but timed out only in `tests/gaia-shape-review-ui.test.js` line 437
  (`invalid import rejects the whole batch; a valid current export still round-trips`, suite duration
  83.236 s with real V8/V9 SVG and JSDOM parsing). PR #879 merged as `0bad78ea`, adding bounded
  30,000 ms per-test timeouts to the fixture-heavy DOM cases and second private-copy fixture test;
  the first 120,000 ms timeout remained unchanged. Assertions, scenarios, test corpus, and production
  deadlines stayed unchanged, with no new retries, skips, or coverage changes. Correction tree
  `3cdce0ad` passed all 39 local commands, and hosted run 37742756117 passed all four jobs on exact
  `0bad78ea`. The immutable 3.11.1 source payload remained `e4fbd6b0`.
- 2026-10-08: Release 3.11.1 app-only deployment completed to live production on image index digest `sha256:bae752d2024de90a582002dbfe42ee19fdbb7d620722558cea3262b1c50c24b0` (exact source `e4fbd6b0200713a60c280c878427312d3d04d0fe`). Live container runs healthy with zero restarts on app-data format 2 as user 10001:10001 with all ten mounts, restart policy, and MTU 1280 preserved. Twelve brand/Auth files match source hashes; Playwright live Auth tests passed across desktop, mobile, and narrow viewports with 152-path v9 geometry and favicon parity. Independent visual review approved public Auth captures (verdict APPROVE; no layout shift, clipping, or overflow; parent `--verify-v9` live verification passed). Rollback `.env` backup retained. EV-05 closeout remains paused awaiting explicit repository rename and final owner acceptance.

- 2026-10-12: Promoted sanitized canonical sources from the owner's hand-edited `new.svg` artwork
  input; the raw input remains provenance evidence, not a fourth live source or a required tracked
  candidate file. The corrected full, compact, and micro marks share the owner's corrected `0 0 1024
  1024` viewBox/path geometry, with 152 paths and eight palette colors; this is not curve-for-curve
  parity with the former human v9 mark. The parent independently confirmed pixel-identical rendering
  against the supplied artwork input at 16, 32, 48, 128, 512, and 1024px. Current source pins are `full.svg`
  51,964 bytes / `ff8ebb9123b2c60851a6b6bfe16a43a86d4bc3bd17fbf950cb07f537fbf4c666`, `compact.svg`
  51,972 bytes / `95ffebcc23be5f928396fdea69d6da1d3e3ebc5e29f3c8a81e1f80655606031b`, and `micro.svg`
  51,970 bytes / `f0e1c8e66c03e2d6721795752d3faeacddd979665b30a4e66a2380d35e9ddf48`. The generated
  compact inline mark is 50,778 bytes; deterministic favicon pins are 16px
  `573cf08829a1798af9f0a74fd77aedfe1634295037f37d7c732732d627d8af9c`, 32px
  `b56671a461c6fa4c5ac311afac878b926c9a20373e91e32295ef9b30ebc18254`, and ICO
  `7e93a09b7edbb3c9fcf8bfeca895a01b3a1a528493c44c38877c0fe51f8249ad`. The previous human v9
  source family remains byte-exact in `brand/snapshots/human-v9/` in the private archive.
  Brand generation, HTML generation, `npm run build:frontend`, and 58 focused tests across three
  suites passed locally; docs-size and project-doc checks also pass. On this date the owner explicitly
  authorized full implementation, review, necessary PRs/merges, immutable publication, and app-only
  milestone deployment for this slice. Integrated `npm run ci:all`, independent review, and PR/merge
  must pass before the authorized publication/deployment; all remain pending execution. The current
  3.12.7 runtime still carries human v9. This scoped authorization does not reopen EV-05 or release
  repository rename, signing, quarantine, Pi, migration, data, or credential holds.

## 3.13.2 corrected-artwork delivery complete (2026-10-12)

This receipt supersedes the pending execution status in the preceding corrected-artwork qualification
checkpoint. That earlier source, review, and gate history is retained verbatim as the record of its
then-current state.

### Source merge and acceptance

The source and immutable-release-reservation change merged in PR #927
as `062e1bc406b4993289dab8bbbcec040ed5b2ddb5`. The source is
`8c4a6fe71fb3ee71e1400bfcdbef814e977a0f26`; the accepted tree is
`67f2f7f9e077e1cb5deb40ec7127c35e51eaae97`, and the integrated head is
`c4346238ceb93f76c5c5566d645b46c21e5c1d45`. The parent independently verified the exact merged
tree and source ancestry. The required push hook passed.

The final unchanged `npm run ci:all` completed all 39 commands in run
`6b23945f-393a-40c2-8857-9973026d6c47`, comparison base
`10a8fe27b97aa19ecc850cb8ed7379d0faace736`, in 2,031.889 seconds. Two earlier attempts remain
part of the evidence: one reported command success but was invalidated by subsequent PIL toolset
Python byte-cache drift; another hit an inherited Auth 5,000 ms fixture timeout, after which the
entire affected file passed all six tests in 2.848 seconds. The final unchanged gate passed without
changing deadlines, workers, assertions, thresholds, or gate composition.

Independent source and integrated review approved, as did a separate designer review of the actual
eight PNGs. Focused evidence includes 58 brand tests, 78 visual tests (63 standard, 2 Arcadia, 13
Evergreen), and 18 exact original-pixel/RGBA comparisons. All 205 baseline hashes were checked:
12 intentional artwork-only baselines changed, 193 stayed byte-identical, and dimensions were
preserved. The private deployment helper passed 29 synthetic safety fixtures and an independent
security re-review. Multi-architecture non-publishing OCI rehearsal metadata passed.

The exact master workflow run `38322486492` never started because the service annotated an account
billing/spending limit. It is not a hosted CI pass. Master had no required branch protection checks
to bypass, and none were bypassed; the owner designated exact local validation as authoritative.

### Immutable publication and app-only deployment

The immutable 3.13.2 dual-architecture image was published and independently verified:

- Source version/revision: **3.13.2** / `8c4a6fe71fb3ee71e1400bfcdbef814e977a0f26`.
- Shared dual-namespace index: `sha256:18339860463c7d3bd0afc7a8411a75b1a2ca909145ff1c88a96a1952ff5acb7f`.
- amd64: `sha256:01581c3c683c64303ff869d25953c7dcbc47cf66e7d33c85b7fdf81d31f79a68`.
- arm64: `sha256:0f528f9c9e5aed20fd4ce890185b6e5c66dec9e2fbefc26c4f90342aa5fb1ea7`.

Before this authorized app-only rollout, production was healthy after separately advancing to 3.13.1/source
`4cef1409b72a7bd7ebc1bfdcf4b311d70dc62dbf`, index
`sha256:d0295e776f299ec34f19e2e69587887fe367b1a02d288b0cbd1679a53b5027c3`. A read-only dry-run
using stale expected version 3.12.7 correctly refused without changing the environment. The parent
verified that 3.13.1 source is an ancestor of the approved 3.13.2 source, rebaselined the preflight,
then passed both the read-only dry-run and approved apply.

Only the immutable image-reference line changed; the mode-0600 pre-change environment backup and
private operation journal were retained. The app-only deployment used the exact three-file base /
internal / dormant-recovery profile with `--no-build --no-deps --pull never --force-recreate --wait`.
No Pi or sensor authority was activated; no migration, keeper-data, credential, or held-operation
change was made.

The live version response reports 3.13.2, the full approved revision above, and format 2. Parent
verified healthy state, zero restarts, UID/GID `10001:10001`, all ten mounts, restart policy, MTU
1280, and retained held flags. All 14 deployed canonical, build, inline, public, favicon, and shell
files match the immutable source hashes. No app rollback was performed. The retained rollback target
is the healthy pre-change 3.13.1 image above—not 3.12.7—plus the private mode-0600 environment backup.
Restore only that image reference through the same three-file app-only profile, then verify its
version, revision, health and protected boundaries. The rollback logic is fixture-tested; an actual
production rollback was neither performed nor claimed for this slice.

All nine unrelated primary-checkout files and their staged patch remain byte-identical to the
pre-delivery baseline; the owner's original artwork input remains untouched. The primary checkout's
safe fast-forward is blocked by a staged `tests/sensor-authority-store-v10.test.js` overlap. Do not
reset, stash, force or rewrite that work to satisfy housekeeping; its owner must reconcile it.

The prior source feature branch was deleted locally and remotely after ancestry verification. This
delivery is not EV-05 owner acceptance: repository rename, signing, quarantine, Pi/sensor activation,
migration, data, and credential holds remain in force.

### Public Auth/favicon verification (passed; bounded)

The parent's read-only public browser verification confirmed the deployed **3.13.2** revision
`8c4a6fe71fb3ee71e1400bfcdbef814e977a0f26`, format 2. The browser-normalized Auth SVG DOM matched
the approved source DOM SHA-256 `64af87e77c07c385d6c15c910d4fc8f7b9a1ef04c56f76fef5d206b27eaabcfe`,
with 152 paths and a 40px mark at 1280x900, 390x844, 320x740, and 844x390; none had horizontal
overflow. The SVG favicon returned HTTP 200 with source SHA-256
`f0e1c8e66c03e2d6721795752d3faeacddd979665b30a4e66a2380d35e9ddf48`, and the ICO returned HTTP 200
with exact-source SHA-256 `7e93a09b7edbb3c9fcf8bfeca895a01b3a1a528493c44c38877c0fe51f8249ad`.

There were zero page errors and zero unexpected console/HTTP errors. One expected 401 from
`/api/auth-v2/passkey/capability` was observed and handled: the passkey button stayed hidden and no
Auth error appeared. It was classified specifically, not blanket-ignored. An independent designer
reviewed the four actual public Auth PNG captures and approved with no material visual defects. In the
844x390 static capture, lower controls were below the fold and were not scroll-tested. This does not
verify the authenticated live header or splash handoff; those remain unclaimed. The local 78-case
visual suite and 14-file immutable-source parity are separate evidence, not a substitute for those
live surfaces.

### Owner read-only checks (still pending)

The owner may still perform these read-only checks; no result is claimed:

1. Hard-refresh the app and inspect the 160px splash mark and 48px header mark.
2. In a private window, inspect the public Auth mark at 40px.
3. Confirm the refreshed tab favicon shows the corrected family.
4. Check the version response for **3.13.2** and revision
   `8c4a6fe71fb3ee71e1400bfcdbef814e977a0f26`.

Do not make data, settings, sensor, account, or credential changes during these checks. Public
Auth/favicon verification above passed, but the owner checks and authenticated header/splash handoff
remain unverified. This delivery is not EV-05 owner acceptance.

## Portfolio reconciliation (2026-10-08)

- **Status:** Paused.
- **Delivered scope:** EV-00 through EV-04 (nullable occupancy, resident lifecycle, legacy profiles, multi-Owner continuity, human-facing Gaia identity, app-data format 2 cutover completed in release 2.1.12 on 2026-08-20). The current runtime is independently verified healthy on version 3.11.1, revision `e4fbd6b0`, format 2 with deployed human v9 branding by the [3.11.1 delivery record](#3111-app-only-delivery-complete-2026-10-08); releases 2.1.0–2.1.11 remain quarantined.
- **Deferred / paused scope:** EV-05 closeout paused awaiting explicit repository rename (`mv2sa/gaia-terrarium-tracker`) and final owner acceptance. Note: Release artifact signing is not an EV-05 completion claim; signing is owned separately by Amora 2.0 (A2-12.5–8).
- **Next trigger:** Explicit owner authorization to perform the GitHub repository rename and final project acceptance.
