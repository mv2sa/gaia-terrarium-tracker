# Overview and timeline — EX-03 contract

**Implementation complete; final integrated acceptance and PR review pending, not delivered.** This records the
API and interaction contract, not evidence that every behavior is implemented. The
[Ecdysis tracker](../projects/project-ecdysis.md#ex-03-overview-and-timeline--phases-23-integration-acceptance) owns progress,
review, release and deployment evidence. Named probes remain individually available; an explicitly
chosen comparable cohort may also show a mean with visible extremes, counts and partialness.
Monitoring supports keeper review, not health or welfare claims.

## Fleet overview

`GET /api/overview?limit=24&cursor=<opaque>` is a fleet endpoint and rejects a `terrarium`
selector. Real-installation requests enumerate all non-reference registry enclosures, including
arbitrary valid identifiers. Demo requests enumerate **only** the trusted active demo workspace
fleet; neither a query identifier nor a name prefix establishes demo authority. No demo failure
falls back to real sensors, targets, photos or records. Cursors preserve fleet/workspace scope.

The service injects `sensors.fetchLatest` v2 for Pi latest-source readings, canonical saved
baseline targets, and shared camera enumeration. It does not call route HTTP endpoints or create
a second camera scanner. Bound enclosure reads to **four concurrent operations**. Keep named
probe identity and values; expansion exposes the individual probes as selected by the user.

Sensor, target, camera and thumbnail states are independent. Missing targets do not hide sensor
readings; a camera or derivative failure does not erase other evidence. Latest-source failure
must not silently substitute historical measurements. Use target-range language, not a computed
animal-health or enclosure-safety verdict.

Expose honest timestamp provenance: `source_payload` timestamps describe the source report,
filesystem mtime describes filesystem modification, and a parsed filename capture clock is a
distinct basis. **Camera filesystem mtime is not capture time.** Preserve absent/invalid timestamp
states rather than fabricating freshness or claiming the resident was sighted.

### Live probe readings and freshness contract

The Pi sensor cache payload exposes `mode: 'live' | 'cycling'` alongside `timestamp`, `heater_active`,
`probes`, and `computed`. `timestamp` marks the instant of the last real hardware read. A missing
`mode` field is treated as not-live for backwards compatibility. In these legacy samples, a
probe may override the shared acquisition time. An explicit blank or invalid time never falls
back to the shared time. A missing reading has no capture time. When a live or cycling feed uses
individual timestamps (on readings or the descriptor's `timestamp` or `observed_at`), a probe
without its own time stays offline. Overview, diagnostic reports,
Setup and Fleet Review use the same rule. A failed read with neither temperature nor humidity has
no capture time, even if the feed has one. A finite zero or either metric alone is a measurement.

- **Caching and coalescing:** `services.sensors.fetchLatest` wraps latest-reading fetches in an
  in-memory TTL cache (~30s default) keyed by `(terrariumParam, format)` so concurrent requests coalesce.
  Only successful results are cached; errors fail closed and are never cached.
- **Live basis resolution:** Evaluate `live_basis` for the channel and separately for each probe.
  A sibling's recent reading cannot make a stale or undated probe current. Check the timestamp
  before classifying the sensor mode:
  - `'offline'` for stale (>30m), unknown or invalid timestamps, including in cycling mode.
  - else `'cycling'` when `mode === 'cycling'`.
  - else `'live'` when fresh within ~2 minutes (120,000 ms) and `mode === 'live'`.
  - else `'logged'` within the 30-minute `maxAge` (1,800,000 ms).
- **Status copy:** The Overview UI renders status copy per probe and selected reading:
  - Live probe: `Live probe · <time>`
  - Cycling probe: `Sensor cycling · last reading <time>`
  - Logged probe: `Last probe reading · <time>`
  - Offline sensors: `Sensors offline · last reading <time>`
- **Cycling readings stay mean-eligible:** during the dry-down window the marker preserves the last
  valid pre-heater readings; they are shown per probe and remain eligible for the selected-probe mean while fresh
  (they are not treated as heater-contaminated), while the status copy still reads `Sensor cycling`.
  `heater_active` only excludes readings actually captured while the heater was energized.
- **Active tab polling:** While `tab-overview` is active, a 60-second background refresh polls
  `loadOverview`. Polling stops when switching away from the Overview tab, pauses when the page is
  hidden (`document.visibilityState !== 'visible'`) and resumes on foreground return, and does not
  poll while the user is idle per `idle-return.js`. Responses reuse the generation guard to reject
  stale renders. Updates are announced via `aria-live="polite"` only when status or values change,
  without stealing focus. A refresh reads as many pages as the keeper has loaded, following fresh
  cursors from the first page. Hidden pages cancel both active and queued historical summary reads,
  including reads started after the grid appeared. The new cards replace the old set together.
  Each page beyond the first adds five seconds to the 30-second refresh budget, up to two minutes.
  A failed refresh retains the last complete grid, shows a warning and offers **Retry**. Retained
  live and cycling readings show the last probe time instead of claiming current status. An active
  camera can still display independently verified frames. Matching controls retain keyboard focus
  across reading changes. Historical results and expanded probe details stay with their selection.
  A Demo workspace requires every page to identify itself as Demo. Demo data never contacts
  the real Pi and is never labeled as live.

## Explicitly scoped timeline

`GET /api/timeline` requires an explicit terrarium and accepts:

| Parameter | Contract |
| --- | --- |
| `start`, `end` | Installation-local calendar dates; default today; at most 31 inclusive dates. Calendar/DST semantics are not a fixed multiple of 24 hours. |
| `limit` | Default 50, maximum 100. |
| `types` | Independent camera, upload and note filters; all on by default. |
| `cursor` | Opaque immutable-snapshot keyset cursor, bound to scope, workspace generation and the normalized query. |

An unknown explicit enclosure never falls back to default data. Stable event IDs and stable
date/time/type/ID ordering support deterministic paging, including tied timestamps. Known-owned
uploads without a reliable historical timestamp remain visible in an **undated uploads** group;
they are not silently hidden by date filtering. Upload dates retain historical timestamp,
filename or fallback provenance. Filesystem birthtime after restore is not proof of original upload
time. Source absence, malformed evidence and unsupported dates must not become invented events.

Keep **all valid caretaker revisions** in the historical timeline, labeling earlier revisions.
Do not collapse the history to the latest edit. Existing editor behavior still selects the latest
revision; timeline history does not change saved-note or append-only storage semantics.

The `note` source additionally yields resident notes with `kind: 'resident'`, resident identity,
effective leaf text, and quarantine handling matching the [resident notes contract](resident-notes.md#timeline-items-lb-04).

## Bounded disposable metadata snapshots

Reuse the existing SQLite dependency for a disposable metadata snapshot, outside backup and
original-media/data roots. Building is asynchronous and bounded: while preparing, return **202**
with a preparing state and `Retry-After`. Publish an immutable snapshot before serving pages.
Snapshot preparation is bounded to **15 minutes** from creation, and published cursors expire
after **15 minutes** from publication, at exclusive deadlines. Expiry returns **409**, requiring a fresh query. A reset or
workspace-generation change cannot reuse an older cursor, including an A→B→A scope transition.

Use keyset paging rather than rescanning each page. No full archive array, JSONL rewrite or
per-page whole-history scan is permitted. Bound entries, total bytes, individual line size and
concurrency; hitting a limit produces an explicit error, never silent truncation. Index defaults
are 100,000 yielded records, 1 MiB per item, 256 MiB conservative aggregate disk reservation,
16 retained snapshots (including pending/failed builds), and two concurrent builds. Source readers
bound scans to 100,000 entries/records, 1 MiB lines, 256 MiB log bytes, 100,000 map entries/64 MiB
map bytes and 30 seconds, yielding in batches of 128. Overrides may tighten, not loosen, limits.
Cache failure cannot alter, remove or reclassify originals.

## Shared media and thumbnail boundary

Use a neutral media reference containing `scopeKey`, terrarium, kind, `relativePath` and file
identity. Trusted resolution must bind scope and ownership before issuing original/thumbnail
URLs; client references and paths are not authority. Never expose host filesystem paths. Establish
a safe descriptor-based original opener with camera/upload symlink and ownership guards **before**
expanding media consumers. Reject traversal, stale identity and cross-scope references.

Every media-reference issuance gets a fresh opaque ID with a **nonrenewable 30-minute lease**:
the maximum 15-minute preparation plus 15-minute published cursor lifetime. Issuing the same
identity again does not renew or replace an earlier lease. Generation revocation, process restart
or bounded-capacity eviction may invalidate a reference sooner; original-file access rechecks
current scope and identity. This media lease is distinct from the 15-minute index cursor lifetime.

Camera and upload thumbnails share one foundation under the bounded coordination with #242.
Thumbnail failure retains an explicit original-file action; never automatically load the
full-resolution original as a thumbnail fallback. Originals stay byte-identical through indexing,
decoding failures and derivative creation. The accepted decoder profile uses existing **Pillow
13.0.0** in a bounded JPEG-to-JPEG subprocess, not a new sharp dependency: maximum 512-pixel
output dimensions, JPEG quality 82, 40 million input pixels and 12,000-pixel input dimensions.
Input caps are 25 MiB for uploads and 50 MiB for camera frames; output is capped at 2 MiB and
stderr at 4 KiB. CPU soft/hard limits are 6/8 seconds, wall timeout 10 seconds, and address space
512 MiB. One active worker and eight queued references bound admission. Derivative storage is
private temporary storage, with 256 MiB/4,096-entry limits and 24-hour expiry, including staging
accounting; no new mount or original-file mutation is required. These resource constraints are
not a sandbox claim, and this contract does not assert completed composition acceptance.

## Navigation and interaction contract

The four destinations are **Overview, Timeline, Trends and Settings**. Root navigation opens
Overview; explicit deep links retain their intent. Legacy observations links alias Timeline,
uploads links alias its upload filter, and reports links alias Overview. Independent source
filters must not overwrite one another. Generation guards reject stale responses after scope,
filter or workspace changes, including A→B→A races. Keep the setup checklist reachable from both
Overview and Settings. Visual implementation belongs to the design lane, not this API contract.

Issue #589 shared Help integration is optional and bounded; this milestone does not absorb the whole
Help project or add a new tooltip system. Broader care-history, report and later EX work is outside
this milestone.

## Acceptance matrix and commands

Use the focused backend, composed-runtime, frontend and synthetic browser suites during development:

```sh
npx --no-install jest --coverage=false --runInBand --runTestsByPath tests/services-overview.test.js tests/routes-overview.test.js tests/services-timeline.test.js tests/routes-timeline.test.js tests/timeline-index.test.js tests/timeline-sources.test.js
npx --no-install jest --coverage=false --runInBand --runTestsByPath tests/media-references.test.js tests/media-thumbnails.test.js tests/media-thumbnail-worker.test.js tests/routes-media-thumbnails.test.js
npx --no-install jest --coverage=false --runInBand --runTestsByPath tests/overview-timeline-integration.test.js tests/overview-timeline-scope.test.js tests/overview-timeline-composition.test.js tests/overview-timeline-cameras.test.js tests/overview-timeline-demo.test.js tests/overview-timeline-remediation.test.js
npm run test:coverage:frontend -- tests/frontend/overview-feature.vitest.js tests/frontend/timeline-feature.vitest.js tests/frontend/event-timeline-domain.vitest.js
npm run test:smoke -- tests/smoke/ex03-overview-timeline.spec.js tests/smoke/ex03-composed.spec.js --workers=1
npm run test:visual -- tests/visual/ex03-evidence.spec.js --workers=1
npm run test:smoke -- --workers=1
npm run test:evergreen:browser -- --workers=1
npm run test:evergreen-owner:browser -- --workers=1
npm run test:arcadia:browser -- --workers=1
```

Focused commands do not replace full frontend coverage or the integrated gate. Mocked-response
journeys and helpers-only real-API fixtures prove different boundaries; neither is production
startup or deployed-image proof. The synthetic matrix must prove:

- arbitrary/non-reference fleets, trusted demo isolation, explicit unknown-scope refusal and
  four-read concurrency, with independent sensor/target/camera/thumbnail partial failures;
- named probes, missing latest source without historical fallback, and honest timestamp bases;
- stable tied-time IDs/order, bounded page/build/line budgets, preparing/retry, expiry, query and
  workspace-generation cursor binding, local-date/DST filters and undated owned uploads;
- complete valid caretaker revision history while latest-editor semantics remain unchanged;
- original hashes unchanged, corrupt/large images bounded, symlink/traversal/identity rejection,
  cross-scope refusal and derivative failure preserving the original action;
- root/deep-link aliases, independent filters, stale-response/ABA guards and checklist access in
  frontend and real synthetic browser journeys, plus required accessibility and visual checks.

Only the integrated exact candidate runs final `npm run ci:all`, retaining strict backend coverage
and every required stage. Focused reports do not confer delivery acceptance. Independent review,
release verification and deployment/tests are authorized subsequent phases, not completed actions;
release reservation and operational evidence must be recorded before claiming them.

## UI design and interaction

This feature contract owns the four destinations, themed fleet cards, named probes, independent
sources, bounded history, timestamp provenance and responsive evidence baselines routed from
`DESIGN.md`. Evidence recovery keeps unavailable originals explicit and source-scoped; refreshed
references never reuse a prior workspace. Checklist retirement and 44px source controls remain
part of that same interaction boundary, as detailed below.

The four visible destinations use `tab-overview`, `tab-timeline`, `tab-trends` and
`tab-settings`. Root opens Overview even for a single enclosure. Legacy `tab-report` links
resolve to Overview, `tab-observations` to Timeline, and `tab-uploads` to Timeline with only
Uploads selected. The `types` URL parameter retains independent source choices (including an
empty selection) for refresh and browser history. Trends and timelapse controls do not use it.

Overview uses the all-enclosure endpoint, never a loop that changes the active enclosure.
Each forest-glass card owns its registered theme, with the saved named probe or an explicitly
chosen mean cohort, plus a native disclosure for all named probes. Saved day/night and optional
basking ranges are subordinate disclosure content, explicitly keeper context rather than a
welfare assessment. Sensor source time, sensor check time, camera source time and camera check
time remain separate. A filesystem modification clock is never labeled capture time. Sensor,
target, camera and thumbnail failures retain the other evidence and never create a healthy badge.
The header date control is hidden on Overview; each card offers explicit scoped Timeline and
Trends links. The header enclosure remains the context for Timeline and Settings, not a fleet
filter. The setup checklist is installation-first-run only under the
[UI feedback refinements](ui-feedback-refinements.md#idle-return-and-first-run-eligibility); ongoing
checks remain in Setup Validation and source cards. There is no bottom Settings
link competing with each card's Timeline and Trends links.

Foreground first-page Overview loads show the generated full Gaia SVG at 128px alongside the
existing spinner and status; success/error removes it immediately. No artificial dwell is added:
fast results may settle behind the shell's existing 1.5s splash. Background refresh and pagination
retain cards rather than show a branding screen. Browser regression evidence checks the asset's
successful request, decoded natural dimensions, 128px rendered bounds and unobstructed paint while
the foreground request remains pending at desktop, 390px and 320px.

The header's independent **Gaia — Overview** anchor (72–88px; 44px minimum when cramped) preserves selected date and active
enclosure, removes Settings/Timeline-only URL parameters, and shares sidebar report-generation and
dirty-Settings confirmation. Cancellation changes neither URL nor draft/state. Modified/new-tab
activation remains native; successful same-tab navigation focuses the Overview heading. An open
enclosure picker closes without restoring trigger focus. Current Overview activation makes no
request or history entry. Back/Forward and enclosure/date changes keep the native href current.

Idle return protects open report dialogs and active report generation independently. Closing the
Overview Data Report dialog, including after a successful download, releases only its disposable
option-field drafts; unrelated drafts and the active `data-report` operation remain protected.
An older report completion cannot dismiss or release a newly opened report dialog.
Live monitor mode stays read-only until its authoritative initial load establishes its Settings
dirty owner, not a second generic field draft: unsaved or failed saves remain protected, while
a successful save releases the dirty state. Snapshot invalidation disables editing until an
authoritative reload; confirmed discard never marks the edited controls as saved. Clean Overview
returns after more than twelve idle hours reload once, preserving every URL component except `date`.

Timeline exposes a single `.upload-dropzone` upload affordance (tap/click opens the picker; drag on desktop; keyboard Enter/Space), with progress announced via a live region — no separate Upload Photo button — alongside the existing Caretaker Log modal. Camera,
Uploads and Notes are native independently labeled toggle buttons with `aria-pressed`, initially on. No selected source
produces a choose-source explanation, not a false empty-history claim. Pages load on demand with
an opaque cursor; prior DOM entries and the Load more button’s focus survive appends. Preparing
responses retry at most fifteen times within thirty seconds after the initial request, with a bounded 1–10 second delay;
the sequence deadline independently bounds stalled fetches, response bodies and poll waits. Deadline
expiry aborts and fences late work; context changes and unmounting clear pending deadline/poll timers.
preparation uses the existing chart spinner without technical controls. Exhausted preparation,
expired cursors and failed sources expose Retry; successful views have no routine Retry, Refresh
or Pause actions, counts, source-availability rows or snapshot metadata. Successful
upload/note saves use the service’s one-shot `refresh=true`; preparation polls omit that flag so
they cannot restart the build. Partial source
availability is visible alongside the records that did arrive. Source-labeled note cards preserve
all valid revision text, labeling earlier revisions; the editor continues to load the latest note
independently and preserves enclosure/date-scoped drafts.

Only thumbnail URLs appear as image sources in either new view. Missing or failed derivatives
show an explicit preview-unavailable state. The image itself is a keyboard-accessible button that
opens the original, with no separate CTA; a missing preview uses the same accessible image area.
This uses the existing focus-trapped lightbox and Escape/browser-back behavior. The evidence
photo caption accepts an explicit source-time basis without turning upload, source-report or
filesystem clocks into capture time. Missing capture clocks retain Needs timestamp review;
undated uploads stay visibly labeled instead of disappearing under the selected day.

Navigation preserves one row of 48px tabs with single-line, whole-word labels at 320–600px; at 320px with 200% text it reflows into two readable rows without horizontal overflow or targets below 44px. A word breaks only if it exceeds a full-width tab.

The layouts use the existing Outfit display typography, body face, tokens, native focus rings,
and forest/glass components. Narrow cards stack camera before sensors in DOM and visual order; long record text wraps
without truncation, and touch controls keep 44px targets. Single-enclosure cards place camera left and probes right from tablet width;
short landscape viewports use a scrolling header rather than a sticky header obscuring the page.
A short entrance reveal is disabled under
reduced motion. While an enclosure resolves, the Overview loading state shows the large Gaia full
mark (decorative, `aria-hidden`) above the existing spinner and status copy; the mark is static
under reduced motion and the status text remains the sole announced loading copy. `/style-guide`
includes themed probes, target disclosure, thumbnail failure,
independent source filters, preparation spinners and earlier-note examples. Real browser and
visual acceptance remains an integrated-candidate responsibility; these examples are not evidence
of completed visual verification.

Focused component baselines live in `tests/visual/ex03-evidence.spec.js-snapshots/` and cover
mobile, tablet and desktop source/error/revision states in `/style-guide`. The synthetic browser
journey captures 320px, 390px, tablet and short landscape views, including 200% text enlargement.
Those mocked-response journeys verify UI behavior, not backend composition or real API integration.
The separate `ex03-composed.spec.js` journeys use real application APIs with synthetic private data
and helpers-only startup. Their results belong in the tracker and do not imply release acceptance.

Scope changes immediately retire checklist controls. Mutations use the context and generation
that rendered each control, never the enclosure active at click time. Registry publication is
fenced by request sequence and workspace transition identity; demo publication requires an
explicit trusted `scope: "demo"` registry response, never a mixed real/demo overlay or ID prefix.
Expired originals show an announced failure inside the existing lightbox. Recovery refreshes the
captured source view for new references rather than retrying the old URL; workspace changes
retire open media and remove that retry action. Close, Escape and browser history remain available.
Opening the viewer clears any previously rendered original and shows a neutral, unannounced loading
state until the new original loads, so a stale photo can never paint into a new open.
Timeline source toggles, Retry and source recovery controls retain a 44px minimum hit area.
Overview has no Photo details disclosure; source-time provenance remains in the photo's accessible
name and lightbox caption. Timeline retains its metadata disclosure. Stale/missing/failed sources stay visible. The selected
enclosure themes the shell/header; fleet cards independently retain their own themes.

The user-reviewed polish keeps metadata concise: date in the card header, actual local clock or
instant in its caption, and one human-readable source line. Filename-local clocks remain visible
even with `at: null`, labeled Camera local time; Time details discloses recorded timezone and
unresolved UTC offset without fabricating an instant. Source toggles never reload the note editor.
Upload time never substitutes for capture time. Timeline captions do not surface filenames at
all — neither as visible rows nor in accessible labels — because no served timeline item carries
one, and adding a stored filename to a caption is a product and privacy decision, not a rendering
one.
If a `filename` is ever added to a served timeline item, it must first be confirmed constrained to
server-generated `uploaded_*.jpg` names (the allowlist in `lib/upload-capture-time.js`), and
`tests/frontend/photo-caption.vitest.js`, `tests/frontend/review-polish.vitest.js`, and
`tests/smoke/ex03-overview-timeline.spec.js` must be revisited.
Routine success announcements are screen-reader-only; actual partial
failures remain visible. Setup Validation uses the sensor card's spacing and grouped actions.
Each Settings category opens its first card by default; an explicit section deep link takes priority.
When a focused Retry control disappears for recovery, focus moves to its stable view heading before
the control is hidden or replaced. Automatic requests and source toggles do not move focus.

Retained camera traversal prunes unrelated canonical date branches before charging the selected
entry budget. Caller filename and ownership eligibility runs before stat, so irrelevant or
other-enclosure entries cannot fault the requested media path. Selected overflow remains an
explicit failure, never truncation or mutation of originals/previous videos. Stable timeline
identities combine type, source hash and scope identity for deterministic ties; generation remains
an authorization fence, not an excuse to reuse expired or cross-workspace references.

## Shared Overview reading display

Dashboard Configuration contains the independently saved, dirty-protected **Overview sensors** form.
Opening the visible form automatically discovers scoped latest probe choices; focus or editing
also starts discovery after a config-only load. Hidden unrelated Settings do not trigger discovery,
and sensor-disabled enclosures skip it. Failures show a visible retry without dropping selections.
There is no Load probe choices action. Adjacent forms share the same token-based section spacing.
Named mode shows the actual first probe name from shared latest-series order, not a generic default. Loading is clean; Save concretizes its recorded pair. Missing/ambiguous first identities never silently select a later probe; missing saved pairs stay unavailable.
`overviewSensor` uses `mode: named|mean`, `selectedProbe: null|{terrarium,label}` and explicit
`meanProbes: [{terrarium,label}]`. Pairs use stable recorded labels, never display names, series IDs
or mux channels. Choose mean probes uses native checkboxes for 1–64 distinct same-enclosure probes;
keepers select comparable measurement contexts, never inferred from free-text Purpose. Newly
discovered probes start unchecked. Missing saved pairs stay visible and selected until explicitly
changed. Scoped/epoch/generation guards fence delayed reads; errors and retries preserve drafts.
Readiness is bound to request epoch and Settings generation; scope invalidation fences A→B→A returns.
Same-context drafts survive but require fresh config authority before saving. Reading saves
resume invalidated normal config/baseline reads only when missing and not dirty; they do not
reset unrelated forms or drafts. Exclusion reasons use keeper-facing explanations, not raw codes.

Overview consumes server-projected [trailing-24-hour means](ui-feedback-refinements.md#overview-trailing-24-hour-selected-probe-means), never calculates them from chart buckets. Named
selection failures never fall back to the first probe. Each historical mean retains its own value,
contributor/expected count, probe-mean range, coverage, partial/unavailable label and exclusions.
All named probes remain accessible. Temperature means and both extremes use the same display-unit
conversion; humidity/missing readings remain independent. No reference mixing or welfare verdict.

Checklist `check_state/review_state: unavailable` renders neutral Check unavailable, not amber
Needs review or Complete. Fleet and Setup Validation summaries count unavailable checks separately
from completion; sensor transport failure cannot imply healthy sensors or completed setup.
Retest toasts also honor `check_state: unavailable`; warnings say Needs review, never OK. The
following Refresh reloads the snapshot using the same backend evidence checks. A successful HTTP
request alone does not establish fresh or complete readings, nor prove the cause of a past warning.

The feedback CSS measures 156,358 bytes (cohort controls/extreme rows and wrapping summaries add 735 bytes over the
155,623-byte core). Native disclosures and shared form tokens avoid a second widget system;
the reviewed CSS-only ceiling is 172,032 bytes, the next KiB above 10% headroom. No JS ceiling,
visual tolerance or quality requirement is relaxed.

That earlier core measurement is historical. The current integrated UI feedback measurement and
measured budget rationale are retained in `.bundle-budget.json` and the
[UI Feedback Fixes tracker](../projects/project-ui-feedback-fixes.md#frontend-footprint-audit).
