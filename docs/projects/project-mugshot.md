---
project: "Mugshot"
description: "Uploaded terrarium icon images and branding."
status: complete
availability: "retired"
availability_note: "Owner withdrew uploaded terrarium icon branding before implementation; existing emoji and theme identity remain."
current: "Uploaded terrarium icon branding proposal retired on 2026-12-11."
next: "None; proposal retired while existing emoji and theme identity remain."
updated: "2026-12-11"
---

# Project Mugshot - Implementation Plan

## Retirement notice (2026-12-11)

The Owner withdrew uploaded terrarium icon branding before implementation. Existing emoji and theme
identity remain.

> **Historical source-map references — 2026-10-27.** This unimplemented proposal references a
> former frontend module map. Links to retired observation/upload cards and the former report
> module are preserved as planning history and may no longer resolve; they are not current source
> locations or evidence that the proposed image-branding workflow exists.

## Current execution brief (2026-10-10)

**Status:** proposed, non-blocking optional lane. **Authorized scope:** none started — no Mugshot
code, route, schema, or dependency spike. **Holds:** do not add `sharp`, routes, schema, or UI until
MG-00's Linux amd64/arm64, non-root container, license, security, pixel-bound, and image-size
evidence is reviewed. **Next allowed action:** run the MG-00 image-dependency spike when prioritized
and authorized, starting only MG-00 in a clean worktree.

- Actual decisions: precedence is uploaded image → emoji → theme fallback, with no change to existing
  emoji/theme behavior; the server (not crop metadata) authoritatively decodes, auto-orients from
  EXIF, strips EXIF/ICC/XMP, bounds decoded pixels, and re-encodes one canonical fixed-size WebP;
  the original upload is discarded on success; branding is core portable identity in Blue Whale,
  including when camera capability is disabled; demo uses the session-scoped Arcadia quota.
- Contracts: [Blue Whale](project-blue-whale.md) BW-03 for backup classification, and Amora 2.0's
  HTML-partial foundation. Accepted formats are JPEG/PNG/WebP; HEIC is an explicit follow-up.
- Focused tests: none yet — no implementation. `getTerrariumEmoji()` fallback behavior lives in
  `public/app/features/terrarium-manager/index.js`.

## Current status and clean handoff

- No Mugshot code or dependency spike has started.
- Amora 2.0's HTML partial foundation (A2-02) is merged, so MG-04 no longer waits on that
  structural prerequisite.
- Blue Whale's core-media/manifest-v2 classification (BW-03) has not started. It still blocks
  MG-03 backup/restore integration, but it does not block MG-00 through MG-02.
- Mugshot remains an optional, non-blocking enhancement off the critical path, held under
  current portfolio priorities (historical Wave 2 consolidation completed July 2026).
- When work resumes, start only MG-00 in a clean worktree. Do not add `sharp`, routes, schema, or
  UI until its Linux amd64/arm64, non-root container, license, security, pixel-bound, and image-size
  evidence is reviewed.

## Problem and proposed approach

Every terrarium's icon is currently a plain emoji string. `getTerrariumEmoji()` in
[`public/app/features/terrarium-manager/index.js`](../../public/app/features/terrarium-manager/index.js)
returns `t.icon` when the keeper typed one into Settings, otherwise it falls back to
`TERRARIUM_THEME_EMOJIS[t.theme]`, otherwise a generic `🏡`. That emoji renders in the header logo,
the terrarium switcher picker, the Settings icon placeholder, sighting labels, the report title, and
upload/observation "resident sighted" checkboxes. It is a reasonable lightweight default, but keepers
who manage several real enclosures cannot tell them apart at a glance the way a small photo of the
actual tank would let them.

Project Mugshot adds an optional uploaded icon image per terrarium — a small, keeper-cropped photo
that becomes the enclosure's visual identity across the app. It does not replace the emoji/theme
fallback; it sits in front of it. The browser lets the keeper pick an image and adjust a square crop;
the server is the sole authority for what gets written to disk. It decodes the upload, auto-orients
it from EXIF, strips all metadata, bounds the decoded pixel dimensions, and re-encodes one
fixed-size WebP asset. Nothing about the original upload is retained after normalization succeeds.

Mugshot is deliberately scoped small and explicitly **non-blocking** for Amora 2.0 release closure
(see [Project Amora 2.0](project-amora-2.md)). It depends on Blue Whale's core-media backup
classification landing first so the new `branding/icon.webp` asset has a home in the archive
contract, and it shares the Project Amora 2.0 HTML-partial foundation for any new Settings markup.
Everything else — the image-processing spike, the domain/storage service, the upload/serve API, and
the crop UI — can proceed independently of the rest of the Amora 2.0 program.

## Confirmed decisions

| Decision | Approved direction |
| --- | --- |
| Precedence | Uploaded icon image beats emoji, which beats theme fallback; nothing about the existing emoji/theme behavior changes when no image is uploaded |
| Crop | Browser produces a keyboard- and touch-adjusted square candidate image; the server independently decodes, validates, and re-encodes those bytes rather than trusting client metadata, type, or dimensions |
| Server authority | The server authoritatively decodes, auto-orients from EXIF, strips EXIF/ICC/XMP, bounds decoded pixel dimensions, and re-encodes one canonical fixed-size WebP |
| Accepted formats | JPEG, PNG, and WebP; HEIC returns a clear unsupported-format message and is an explicit follow-up, not silent rejection |
| Original retention | The original upload is discarded once normalization succeeds; only the normalized WebP is ever persisted |
| Storage location | One `branding/icon.webp` file under the terrarium root, with relative metadata/fingerprint recorded on the terrarium registry/manifest entry |
| Backup classification | Branding is core portable terrarium identity in Blue Whale, including when camera capability is disabled for that terrarium |
| Demo behavior | Demo uploads are allowed inside the session-scoped Arcadia workspace under the existing demo quota; reset restores the original Arcadia branding asset |
| Serving | Served icons are path-contained, symlink-safe, cache-busted on change, and rendered `alt=""` wherever the adjacent enclosure name already supplies the accessible name |
| Dependency evidence first | `sharp` is evaluated for Linux amd64/arm64 multi-stage/non-root builds, license/security posture, and image-size delta before any route/schema work lands |
| Release posture | Mugshot is linked to Amora 2.0 but does not block its release closure; it may ship, remain paused, or close independently |

The initial "replace the emoji with an uploaded image" request is therefore refined to an optional
image tier: normalized image -> existing emoji -> theme fallback. The server, not crop UI
metadata, owns decode/orientation/metadata stripping/pixel bounds/re-encoding. Only one canonical
WebP persists; the original is discarded. Branding is core terrarium identity for Blue Whale and
counts against the existing Demo workspace quota.

## Current-state findings

### Existing emoji/theme flow and consumers

- `getTerrariumEmoji(t)` in
  [`public/app/features/terrarium-manager/index.js`](../../public/app/features/terrarium-manager/index.js)
  is the single source of truth: `t.icon` (a free-text emoji string edited in Settings) wins, then
  `TERRARIUM_THEME_EMOJIS[t.theme]` (`tropical`/`savannah`/`treebark`/`wetlands`), then a generic
  `🏡`. Mugshot must add exactly one more precedence tier in front of this function's existing
  return value, not a parallel lookup.
- Direct consumers of `getTerrariumEmoji()`/the same fallback chain: the header
  `.logo-emoji` span (`applyTerrariumSettings()`), the terrarium picker option icon
  (`.terrarium-picker-option-icon`), `getSightingLabel()` (Last Sighting header and upload/
  observation "resident sighted" checkbox labels in
  [`public/app/features/observations/cards.js`](../../public/app/features/observations/cards.js)
  and [`public/app/features/uploads/cards.js`](../../public/app/features/uploads/cards.js)), the
  report title in [`public/app/features/report/index.js`](../../public/app/features/report/index.js),
  and the Settings icon-field placeholder in
  [`public/app/features/settings/system.js`](../../public/app/features/settings/system.js).
- The `icon` field is a plain string on the terrarium registry entry
  (`lib/services/registry.js`, `lib/services/terrariums.js`); there is no existing image field or
  upload path for it today.

### Reusable upload/serve/quota/backup patterns to follow, not reinvent

- **Staged-then-committed upload.** `lib/upload-delete-manager.js`'s `createUploadMiddleware()`
  (used as `uploadSinglePhoto` by both `routes/residents.js` and `routes/uploads.js`) stages a
  multipart file to a demo-aware staging directory (`req.tPaths.demo` routes into
  `UPLOAD_DIR/demo/<workspaceKey>`), enforces a byte-size `multer` limit, and rejects a wrong
  `mimetype` via `fileFilter`. Mugshot's route should stage the same way and let the dependency-spike
  decoder (not the client-declared `mimetype`) make the real accept/reject decision.
  `routes/residents.js`'s photo route is the closest existing template for path-safe, atomic,
  symlink-checked final writes (`ensureSafeResidentPhotoDir`, `pathInsideDir`, an `O_CREAT |
  O_EXCL | O_WRONLY | O_NOFOLLOW` temp file, then rename) and for wrapping the commit through
  `commitWorkspaceUpload` so demo quota enforcement is automatic.
- **Demo workspace quota.** `lib/workspace-upload-quota.js`'s `createWorkspaceUploadQuota().commit()`
  is a no-op for real (non-demo) terrariums; for a demo terrarium it serializes writes per
  workspace root, measures the staged file plus current workspace directory size against
  `maxBytes` before *and* after the commit, and rolls back and throws `DEMO_WORKSPACE_OVERSIZED`
  on breach. Mugshot's commit path must go through this same helper rather than adding a second
  quota check, so the icon counts against the same Arcadia workspace cap as every other demo
  upload. Reset rebuilds the committed branding state, whether that state uses emoji/theme fallback
  or a reviewed normalized icon.
- **Path-safe, symlink-safe, cache-friendly serving.** `routes/images.js` is the template: resolve
  under a fixed root with `pathInsideDir`, reject `\0` and traversal, walk resolved segments and
  reject any symbolic link, `fs.realpathSync` both the root and the candidate before serving, and
  fail closed with a structured error code rather than a generic 500. The existing
  `/api/images/uploaded/:filename` and resident-photo routes already prove this pattern for
  per-terrarium and per-resident media.
- **Arbitrary terrarium support.** `lib/services/registry.js` treats terrariums as an open,
  keeper-managed set (`getRegistryTerrariums`, `getAnimalTerrariums`,
  `terrariumIdIsRegistered`) with no closed enclosure list anywhere in the resolution path.
  Mugshot's storage, API, and UI must key everything off the resolved terrarium id the same way;
  it must never special-case a fixed set of terrarium names.
- **Backup classification gap.** There is currently no category/terrarium-selective manifest in
  `lib/services/backup.js` — Blue Whale's `BW-03` selective manifest v2 milestone is what will
  introduce core-media versus CV/AI classification. Mugshot's `branding/icon.webp` needs that
  classification seam to exist (or at minimum a frozen "core identity" category contract from
  Blue Whale) before MG-03 can land its backup/restore behavior; see
  [Project Blue Whale](project-blue-whale.md).
- **Demo reset already re-provisions the whole workspace.** `lib/services/demo.js`'s `resetDemo()`
  delegates straight to `provisionSessionWorkspace()`/`provisionDemo()`, i.e. reset rebuilds the
  session workspace from the committed Arcadia seed rather than patching files in place. As long as
  the seed declares Arcadia's original branding state, reset removes or restores the session icon
  and returns to that state. The original may be emoji/theme fallback or a reviewed normalized
  asset; Mugshot does not require a new binary seed asset or a second reset path.

### Structural risk this project must not add to

- [`public/app/features/terrarium-manager/index.js`](../../public/app/features/terrarium-manager/index.js)
  is 719 lines against the repository's 800-line soft cap (see
  [`AGENTS.md`](../../AGENTS.md) and [`docs/backend-architecture.md`](../backend-architecture.md)/
  [`docs/frontend-architecture.md`](../frontend-architecture.md) for the shared size discipline).
  It already owns the icon/emoji/theme view-model and render logic Mugshot must extend. Growing it
  further with crop/upload orchestration would push it over the cap.
- No image-decoding dependency (`sharp` or otherwise) exists in `package.json` today, so the
  dependency spike is a hard prerequisite, not a formality — Docker multi-arch behavior and license
  posture are currently unverified.

## Scope and contracts

- The existing `icon` emoji field and its Settings input are unchanged and remain fully functional
  with no uploaded image present.
- New precedence: **uploaded icon image → emoji → theme fallback**. `getTerrariumEmoji()`'s
  existing return value becomes the emoji tier of that chain; nothing downstream of it needs to
  change once a shared icon view-model wraps it.
- The browser provides a keyboard- and touch-operable square crop over the selected image before
  upload. The crop is a framing aid for the keeper, not a security or normalization boundary.
- The server is the sole authority for the persisted asset: it decodes the upload, auto-orients from
  EXIF orientation, strips EXIF/ICC/XMP metadata, bounds decoded pixel dimensions (defends against
  decompression-bomb-style inputs), and re-encodes to one canonical fixed-size WebP. No
  keeper-supplied crop math, dimensions, or metadata are trusted past that boundary.
- Accepted input formats are JPEG, PNG, and WebP, verified by real decode, not by client-declared
  `mimetype` or file extension. HEIC input returns a clear, specific "unsupported format" error and
  is explicitly deferred (see Follow-ups) rather than silently rejected as a generic upload failure.
- The original upload is never retained once normalization succeeds; only the normalized WebP is
  written to disk. If normalization fails, no partial or original file is left behind.
- The normalized asset is stored as `branding/icon.webp` under the terrarium root, alongside a
  relative metadata/fingerprint record (content hash and update timestamp) on the terrarium
  registry/manifest entry so consumers can cache-bust without re-reading file bytes.
- Branding is core portable terrarium identity for Blue Whale backup/restore, independent of
  whether that terrarium has camera capability enabled — an icon is identity, not camera media.
- Demo uploads are permitted inside the session-scoped Arcadia workspace and count against the
  existing demo workspace quota (see Current-state findings); reset restores the seeded Arcadia
  branding asset through the existing whole-workspace reset mechanism.
- Served icons are path-contained under the terrarium root, symlink-safe, cache-busted whenever the
  underlying fingerprint changes, and rendered with `alt=""` wherever the adjacent enclosure name
  already supplies the accessible name (see Accessibility, design, and viewport checks).
- Terrarium support remains arbitrary: no part of Mugshot may hard-code a closed enclosure list or
  let an unrecognized explicit terrarium id fall back to another terrarium's branding.

## Dependency spike (MG-00 detail)

Evaluate `sharp` first, since it is the ecosystem-standard Node image library and the repository's
"do not hand-roll image decoding" convention favors reusing a maintained decoder:

- Linux amd64/arm64 multi-stage, non-root Docker image build (the app's existing Docker posture) —
  confirm native-binding install size and startup behavior on both architectures used by the
  project's release artifacts.
- License and maintenance-health review (upstream `libvips` licensing, release cadence, known CVEs).
- Container image-size delta versus the current baseline.
- JPEG/PNG/WebP decode correctness and deterministic WebP re-encode output (same input reliably
  produces byte-identical or near-identical output for test fixtures).
- EXIF orientation handling and metadata (EXIF/GPS/ICC/XMP) stripping on the re-encoded output.
- Decoded-pixel, memory, and processing-time bounds — confirm `sharp`'s own limits (or an explicit
  wrapper limit) reject pathological inputs (e.g. a small file that decompresses to an enormous
  bitmap) before they can exhaust memory or CPU.
- Clean, explicit rejection of HEIC input without adding HEIC/`libheif` runtime support — the spike
  must prove the "unsupported format" path is deliberate and testable, not an unhandled exception.

Only after this evidence is in the tracker may a fallback decoder be considered, and only with the
same evidence gathered against it; the repository does not hand-roll image decoding as a substitute
for evaluating a maintained library first.

## Architecture and contracts

### Scoped API

- `POST` a multipart icon upload scoped to the resolved terrarium, reusing the existing staged-
  upload middleware shape (`lib/upload-delete-manager.js`) rather than a bespoke `multer` config.
  The route re-resolves terrarium scope after `multer` parses the body, exactly like
  `routes/residents.js` and `routes/uploads.js` already do, and rejects unresolved/invalid/demo-
  mismatched scope before touching the filesystem.
- `DELETE` clears an uploaded icon for a terrarium and falls back to the emoji/theme chain; it does
  not require a JPEG-only check since normalization happens before persistence, not on delete.
- Both routes honor real/demo isolation identically to `routes/residents.js`: demo requests only
  ever read or write inside the caller's session workspace, and a demo workspace can never write to
  or delete a real terrarium's `branding/icon.webp`.

### Storage

- `branding/icon.webp` lives under each terrarium's root directory, parallel to `photos/`,
  `observations/`, and `sensors/` (see the directory layout in
  [`docs/backend-architecture.md`](../backend-architecture.md)). The path is always derived from the
  resolved terrarium root — never a keeper-supplied path — so an arbitrary or newly created
  terrarium gets the same storage contract with no special-casing.
- Writes are atomic: normalize to a temp file inside the same `branding/` directory using the same
  `O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW`-then-rename discipline as
  `routes/residents.js`, then rename into place. A failed normalization or a failed atomic write
  never leaves a partial or symlinked `icon.webp` behind.
- Registry/manifest metadata (fingerprint, updated timestamp) follows an explicit recoverable
  ordered write: atomically publish the normalized file, atomically update metadata, and remove or
  reconcile the published file if metadata persistence fails. Filesystem and registry writes are
  not described as one cross-file transaction.

### Serving and cache

- Serving reuses the `routes/images.js` path-containment/symlink-check/`realpathSync` pattern scoped
  to each terrarium's `branding/` directory, and fails closed with a structured error code (not a
  generic 500) on any resolution failure.
- Responses are cache-busted with the stored fingerprint (as a query parameter or an `ETag`/
  `Cache-Control` pair keyed to the fingerprint) so a keeper who re-uploads a new icon sees it
  immediately across every consumer without a hard refresh, matching the "immediate cache-busted
  render" acceptance criterion in MG-04.

### Arbitrary terrarium and demo parity

- Every route, storage path, and UI surface resolves the terrarium id the same way the rest of the
  app does (`req.tPaths`/`getActiveTerrarium()`); there is no enumerated list of enclosures anywhere
  in Mugshot's implementation.
- Demo workspace parity: demo icon uploads commit through `commitWorkspaceUpload`
  (`lib/workspace-upload-quota.js`) exactly like resident photos and observation uploads, so the
  icon counts against the same 100 MB Arcadia workspace cap documented in
  [Project Arcadia](project-arcadia.md) rather than a separate limit. Demo reset restores the seeded
  Arcadia branding asset as a byproduct of the existing whole-workspace atomic reset, with no
  Mugshot-specific reset code path.

### Blue Whale backup contract

- `branding/icon.webp` is classified as core portable terrarium identity, included in a Blue Whale
  backup/restore archive regardless of that terrarium's camera-capability setting (see
  [`docs/backup-restore-semantics.md`](../backup-restore-semantics.md) for the existing exclusion/
  inclusion rules Mugshot must extend, not bypass).
- MG-03 depends on Blue Whale's core-media classification existing (at minimum a frozen category
  contract) so the icon asset has a defined place in the manifest rather than an ad hoc exception;
  see the `mugshot` execution-todo dependency on the Blue Whale category contract in
  [Project Amora 2.0](project-amora-2.md).
- Restore fixtures must prove the icon round-trips as identity data: exported, then restored, with
  the same fingerprint and no dependency on live camera/sensor capability.

## Structural requirement

[`public/app/features/terrarium-manager/index.js`](../../public/app/features/terrarium-manager/index.js)
is 719 lines, near the repository's 800-line soft cap. Before or together with MG-04, extract the
icon/emoji/theme view-model and render helpers (the `getTerrariumEmoji`/`applyTerrariumSettings`
logo/picker-icon update logic and the new image-aware wrapper around it) into their own module
rather than growing `terrarium-manager/index.js` further. New Settings/crop markup should build on
the Amora 2.0 HTML-partial foundation (see [Project Amora 2.0](project-amora-2.md)) instead of hand-
appending to `public/index.html`.

## Milestones

| ID | Milestone | Main surfaces | Acceptance |
| --- | --- | --- | --- |
| MG-00 | Image dependency spike | `sharp` adapter, isolated decode/re-encode/strip fixtures, multi-arch Docker build | Multi-arch build and normalization/security gates pass; HEIC rejection is explicit and tested; no HEIC runtime support added |
| MG-01 | Icon domain/storage service | Shared normalization seam (`lib/services/*` factory per the backend service-factory pattern), `branding/icon.webp` path helpers, registry/manifest metadata update | Atomic normalized write/delete round-trips; emoji/theme fallback behavior is unchanged when no image exists; 100% branch coverage on the new service per the repository coverage rule |
| MG-02 | Upload/serve/delete API | Scoped multipart upload route (reusing `lib/upload-delete-manager.js`-shaped staging), demo quota integration (`lib/workspace-upload-quota.js`), safe serving route (`routes/images.js`-shaped) | Real/demo isolation tests pass; type/size/pixel-bound/symlink/path-traversal/error-path tests pass; demo uploads enforce the existing Arcadia workspace cap |
| MG-03 | Blue Whale and Arcadia contract | Backup category classification consumption, restore fixture, Arcadia route policy and reset behavior | Icon round-trips through backup/restore as core identity regardless of camera capability; Arcadia demo reset restores seeded branding with no Mugshot-specific reset code |
| MG-04 | Crop and branding UI | Extracted icon view model/render module, keyboard/touch square-crop component, Settings icon upload/remove controls, every existing icon consumer (header, picker, sighting labels, report title) | Keyboard- and touch-operable crop; immediate cache-busted render across every consumer on upload/remove; emoji/theme fallback renders correctly whenever no image is uploaded |
| MG-05 | Design/docs/close | `/style-guide` entry, `DESIGN.md` update, visual/smoke test coverage, this tracker | Minimal canonical-viewport and accessibility checks pass (see below); HEIC follow-up recorded in the index/tracker; tracker status updated to reflect landed or paused state |

## Testing and validation plan

Run the smallest targeted checks while iterating, then the relevant full gates before handoff, per
[`docs/agent/review-planning-guide.md`](../agent/review-planning-guide.md) and
[`docs/backend-architecture.md`](../backend-architecture.md)'s gate list:

- New backend service/route logic: focused Jest tests through the public service API with injected
  fakes (never a real subprocess or network call), driven to 100% branch/function/line/statement
  coverage on the new `lib/services/*`/`routes/*` files, per the repository's blocking coverage
  threshold.
- Image-normalization fixtures: valid JPEG/PNG/WebP inputs (including EXIF-rotated and metadata-
  bearing samples), an oversized/decompression-bomb-shaped input, a corrupt/truncated input, and a
  HEIC input, all asserting the exact accept/reject/strip/bound behavior from Scope and contracts.
- Path-safety fixtures: symlinked target path, traversal attempt, and missing/unregistered
  terrarium id, asserting fail-closed structured errors like `routes/images.js`'s existing tests.
- Demo isolation fixtures: demo workspace quota breach, demo-to-real and real-to-demo cross-scope
  attempts, and reset restoring the seeded branding asset, extending
  [Project Arcadia](project-arcadia.md)'s existing isolation test patterns.
- Backup/restore fixtures: icon included in an export regardless of camera capability, and restored
  with a matching fingerprint, extending `npm run test:backup-restore` per
  [`docs/backup-restore-semantics.md`](../backup-restore-semantics.md).
- Frontend Vitest: the extracted icon view-model/render module, the crop component's keyboard/touch
  interaction, and every consumer surface rendering the image tier, emoji tier, and theme-fallback
  tier correctly.
- `npm run build:frontend`, `npm run test:coverage:frontend`, `npm run test:smoke`, and
  `npm run test:visual` (plus `npm run test:arcadia:browser`/`npm run test:arcadia:visual` once
  MG-03/MG-04 touch Arcadia-visible surfaces).
- `npm test`, `npm run check:design`, `npm run check:size`, `npm run check:deadcode`,
  `npm run check:architecture`, `npm run check:complexity`, and `npm run check:bundle`.
- `npm run lint:js`, `npm run lint:css`, `npm run lint:html`, and `npm run lint:md` for any touched
  surface.
- Sensor `pytest` only if a change touches `sensors/**`, which Mugshot is not expected to.

## Accessibility, design, and viewport checks

Per [`DESIGN.md`](../../DESIGN.md) and the Designer/UX designer personas in
[`docs/agent/review-planning-guide.md`](../agent/review-planning-guide.md):

- The crop control is fully keyboard-operable (move/resize the crop region without a mouse) and
  touch-operable (drag/pinch), with visible focus and no `outline: none` without a `:focus-visible`
  override.
- New Settings controls use existing button/token conventions (a CSS class per button, no inline
  style overrides, tokens for spacing/radius/typography), and the new component appears at
  `/style-guide` before shipping, per the existing "reusable components first" rule.
- Rendered icons use `alt=""` wherever the adjacent enclosure name already supplies the accessible
  name (header, picker, sighting labels); any standalone icon usage without adjacent text gets a
  meaningful `alt`.
- Empty/loading/error states for the upload flow use `renderEmptyState()`/`renderErrorState()`, not
  hand-rolled markup, matching the rest of the app.
- Minimal canonical-viewport pass before Picasso Yoga's full audit: 320px no-overflow, 360x800
  phone, and 1440x900 desktop for the Settings upload/crop control and every icon consumer surface,
  per the new-UI contract in [Project Picasso Yoga](project-picasso-yoga.md). Mugshot's landed UI is
  only in scope for Picasso Yoga's full matrix (`PY-04`) if it has landed by then; if it has not, it
  remains a tracked absent-optional-project follow-up rather than blocking that project's close.

## Risk register

| Risk | Mitigation |
| --- | --- |
| Uploaded image leaks EXIF/GPS or hides malicious metadata | Server always re-encodes rather than passing bytes through; EXIF/ICC/XMP stripped unconditionally as part of normalization, not as an optional step |
| Malformed/oversized input causes a decode bomb (memory/CPU exhaustion) | Decoded-pixel and byte-size caps enforced before and during decode, proven in the MG-00 spike fixtures before any route lands |
| Original upload retained accidentally, defeating the metadata-stripping guarantee | No code path persists the original; staging files are cleaned up on every response-finish/close, matching the existing `req.cleanupTempUpload` pattern |
| Path traversal or symlink swap targets another terrarium's branding file | Reuse `routes/images.js`'s path-containment/symlink-check/`realpathSync` pattern verbatim, scoped per terrarium root |
| Demo icon uploads bypass the Arcadia workspace quota | Commit exclusively through `lib/workspace-upload-quota.js`'s existing `commit()` wrapper; no parallel quota check |
| Icon asset is silently dropped or duplicated during Blue Whale backup/restore | MG-03 does not land until Blue Whale's core-media classification contract is frozen; restore fixture asserts fingerprint parity |
| `sharp` multi-arch/security posture is worse than assumed | MG-00 spike gathers evidence before any dependency, schema, or route change is merged; a fallback decoder requires the same evidence |
| Frontend module (`terrarium-manager/index.js`) breaches the size cap | Extract the icon view-model/render helpers before or with MG-04 rather than growing the existing file |
| HEIC upload produces a confusing generic failure | Explicit, tested "unsupported format" response distinct from a generic decode error |
| New UI ships with a responsive/accessibility gap that Picasso Yoga has to unwind later | MG-05 runs the minimal canonical-viewport/keyboard/`alt` checks above before close, independent of Picasso Yoga's later full audit |

## Decision log

| ID | Status | Decision | Rationale |
| --- | --- | --- | --- |
| MUG-001 | Accepted | Precedence is uploaded icon image, then emoji, then theme fallback. | Preserves every existing consumer's behavior when no image is uploaded and avoids a parallel lookup path. |
| MUG-002 | Accepted | The server, not the browser, is the sole authority for the persisted asset's bytes, dimensions, and metadata. | A client-adjustable crop is a UX aid; only server-side re-decode/re-encode can guarantee metadata stripping and bounded resource use. |
| MUG-003 | Accepted | Accept JPEG/PNG/WebP by real decode; defer HEIC with an explicit error rather than silent rejection. | Matches current mainstream keeper camera/phone output without committing to `libheif`'s multi-arch/licensing burden before evidence exists. |
| MUG-004 | Accepted | Discard the original upload once normalization succeeds; persist only the normalized WebP. | Removes any path by which stripped metadata or an oversized original could linger on disk. |
| MUG-005 | Accepted | Store one `branding/icon.webp` per terrarium root with fingerprint metadata on the registry/manifest entry. | Matches the existing per-terrarium directory layout and gives consumers a cheap cache-busting key without re-reading file bytes. |
| MUG-006 | Accepted | Branding is core portable identity in Blue Whale, independent of camera capability. | An icon identifies the enclosure itself, not its camera; excluding it for camera-disabled terrariums would be an arbitrary gap. |
| MUG-007 | Accepted | Demo icon uploads count against the existing Arcadia workspace quota; reset relies on the existing whole-workspace reset mechanism. | Avoids a second quota system and a second reset code path for one additional asset type. |
| MUG-008 | Accepted | Evaluate `sharp` first and only consider a fallback decoder with equivalent gathered evidence. | The repository does not hand-roll image decoding; `sharp` is the ecosystem-standard choice pending multi-arch/security proof. |
| MUG-009 | Accepted | Extract the icon view-model/render helpers from `terrarium-manager/index.js` before or with the crop UI milestone. | The file is already near the 800-line soft cap; growing it further with upload/crop orchestration would breach the repository's size discipline. |
| MUG-010 | Accepted | Mugshot is linked to Amora 2.0 but does not block its release closure. | Matches the program-level decision that Mugshot is an optional, independently completable lane. |

## Rollback

Mugshot is additive at every milestone. Hiding or removing the upload/serve routes leaves the
existing emoji/theme behavior fully intact, because the image tier is strictly a new first check in
front of `getTerrariumEmoji()`'s existing chain, not a replacement of it. Existing normalized
`branding/icon.webp` assets may be left inert or deleted explicitly by a keeper; no observation
record, sensor history, or other durable data depends on their presence. No migration of
`*-observations.jsonl` or registry data is required to roll back any Mugshot milestone.

## Dependencies and sequencing

- Depends on the Amora 2.0 HTML-partial foundation for new Settings/crop markup landing before a
  UI/schema merge (non-blocking spike/domain work may proceed without it).
- MG-03 depends on Blue Whale's core-media classification contract; see
  [Project Blue Whale](project-blue-whale.md).
- Does not block any Amora 2.0 release-stage gate; see the `mugshot` execution-todo entry and the
  "Mugshot" row of the release-posture table in [Project Amora 2.0](project-amora-2.md).
- Picasso Yoga's full-site responsive/accessibility pass (`PY-04`) includes Mugshot's UI only if it
  has already landed; otherwise it remains a tracked absent-optional-project follow-up. See
  [Project Picasso Yoga](project-picasso-yoga.md).

## Follow-ups

| Follow-up | Trigger to revisit |
| --- | --- |
| HEIC icon input support | `sharp`/`libheif` multi-arch Docker evidence passes and demand is confirmed |
| Non-square/aspect-ratio-preserving icon crop | A keeper workflow need is confirmed beyond the fixed square identity asset |
| Per-slot branding assets (e.g. distinct light/dark variants) | A concrete theming need emerges beyond the current single fixed-size WebP |

## Notes

- No repository files outside this tracker are changed by its creation.
- 2026-07-15 handoff: planning remains approved and requirements are unchanged; execution is held
  deliberately until the Amora 2.0 Wave 2 merge train contracts.
- Implementation must use sanitized fixtures for every test; never commit a real enclosure photo,
  private path, or credential as part of Mugshot's fixtures or spike evidence.
- No time estimates are included; sequencing is dependency- and evidence-driven, matching the
  program-wide planning convention in [Project Amora 2.0](project-amora-2.md).

## Portfolio reconciliation (2026-10-02)

- **Status:** Proposed.
- **Delivered scope:** Architectural design, image security contracts, storage layout, and milestone specifications (MG-00 through MG-05) complete; existing emoji and theme fallbacks remain active production identity.
- **Deferred scope:** Image dependency spike (`sharp` evaluation) and implementation held under current portfolio priorities; optional, non-blocking lane for product release.
- **Next trigger:** Explicit prioritization and owner authorization to begin MG-00 image dependency spike.
