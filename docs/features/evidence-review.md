# Evidence review (Mind Eye)

> **Retired — documentation reconciled 2026-10-27.** The automated scene-change review panel,
> baselines, replay controls and vision-analysis APIs described below were removed in Ecdysis
> EX-01. The original contract is preserved below as history, not current UI or setup guidance.
> Local [media quality and default-on stabilization](timelapse-media-quality.md) and camera-status
> checks remain; they do not restore resident recognition or change review. Current Reports use
> [deterministic evidence](reports-workspace.md) and separate [optional AI review](keeper-ai-review.md).

Feature-specific design/UI contract for Project Mind Eye's deterministic vision change review
panel at the top of Reports. This extends the shared system in [`DESIGN.md`](../../DESIGN.md) —
read that first for tokens, accent semantics, components, and accessibility rules that apply
everywhere, including this surface.

## Deterministic vision change review

Project Mind Eye review lives at the top of Reports as a fleet-level, keeper-visible summary.
Persistent frames sharing an anomaly or scene-change id render as one evidence card, ordered by
review priority; established enclosures without unresolved changes stay quiet. Each card uses
`--accent-warning`, names the enclosure, shows observed measurements against the learned range,
states evidence confidence and frame count, discloses quality/context caveats, and labels the
baseline as Learning, Established, Stale, Suspended, or Measurements only (IR). The IR state
explains that IR-like presentation is excluded from relative color baselines and color review
prompts while measurements, image-quality notices, and global-change evidence continue; it must
not imply safety, no concern, or a resolved keeper task.

Cards must say that measured changes and possible explanations are not diagnoses, safety
assessments, health conclusions, or emergency alerts. **Expected change / start new baseline**
always opens the shared confirmation dialog and explains that prior epochs remain available and
learning restarts from future qualified frames. **Incorrect detection** and **Review later**
remain secondary actions with inline status plus toast feedback. Review later remains unresolved;
only a matching incorrect-detection or expected-change/re-baseline decision removes the card.
A successful terminal decision restores focus to the review heading after the card leaves the
unresolved list.

Unresolved cards come from the bounded, durable backend summary rather than a browser scan of
recent observations. The three-day installation-local observation window supplies only current
learning, stale, suspended, and quality status. Durable change identity and terminal keeper
decisions therefore survive restarts and remain visible beyond that status window.

Learning, stale, and suspended baselines render explanatory status cards with progress or
comparability caveats and a Timeline route, so suppression never becomes a dead end. When there
are no unresolved changes, baseline notices, or actionable learning state, Reports collapses to a
compact single-line quiet card rather than a large empty panel. Loading, partial-error,
total-error, and demo-isolation states remain explicit. The fleet loader uses bounded batches and
explicitly scoped per-terrarium APIs; Demo Mode never reads or writes live keeper vision events.

Quiet must never read as a safety verdict (issue #359). The panel fetches the install-wide
`GET /api/vision/status` exactly once per load — never per enclosure, since that call reports a
single installation-wide `configured_rollout_mode`, not a per-terrarium value — and combines it
with the mode the loaded 3-day evidence window was actually analyzed under (`vision_rollout_mode`,
recorded on every analyzer result a healthy installation writes, derived from evidence already
in hand with no extra network call) into one of four honest states, reusing the existing `.vision-baseline-card` notice
vocabulary rather than a new component:

- **Review off installation-wide** (`measurements_only` is configured): states plainly that change
  review is off for all enclosures and that nothing is comparing new photos against each
  enclosure's learned normal, so the panel cannot determine whether anything changed. The next
  owner action is to run the change-review validation replay, review it, then decide whether to
  enable change review across all enclosures. This notice carries exactly one Owner-only
  navigation shortcut into the canonical Settings control (Settings → Setup & Hardware → Setup
  Validation → "Change review validation" — see
  [Change review validation (Settings)](#change-review-validation-settings) below); every other
  role sees a plain handoff sentence ("An owner can run change-review validation in Settings.")
  instead of a control they cannot use. The shortcut only navigates there — it never starts or
  duplicates job state, so there is exactly one place that owns polling/lifecycle. Copy must not
  claim that images are still arriving — the camera-storage notices below own that signal and can
  contradict it. Measurements, image-quality notices, and
  global-change evidence continue to be recorded and Timeline evidence stays reviewable. This
  notice ranks above every per-terrarium baseline notice, because a global "off" makes
  per-enclosure learning progress moot, and it suppresses the compact quiet-card collapse so the
  explanation is never hidden. It does not imply that change review should be enabled, and it
  carries no control to enable it: that is an install-wide owner decision taken after the replay.
- **Genuinely quiet** (`anomaly_detection` is configured and the loaded evidence agrees, or there
  is no loaded evidence to disagree with yet): the ordinary empty/quiet state applies. Its copy
  states that no persistent, qualified scene change was found in the reviewed evidence rather than
  implying enclosures are verified safe.
- **Evidence predates the current setting** (the loaded window's observations were analyzed under
  `measurements_only`, or disagree with each other after a mid-window restart): states that review
  coverage begins from when the setting changed, not before, so flipping the flag on cannot make
  stale evidence look like a clean, reviewed window. Reached from the evidence alone, so when the
  configured mode could not be read its copy reports only what the evidence shows rather than
  asserting a setting.
- **Coverage cannot be confirmed** (any vision-shaped loaded record carries a missing,
  malformed, or unrecognized `vision_rollout_mode`): states that coverage for that evidence cannot be established
  either way, and that the quiet result is unverified rather than clear. Deliberately distinct from
  the state above, because unreadable metadata proves only that coverage is unconfirmable, never
  that review was off, so it must not inherit copy asserting the stronger claim. The check is deliberately not keyed on `vision_schema_version`: legacy
  evidence inside the loaded window is unconfirmable too, and keying on the version would let a
  future schema or a malformed version contribute nothing and hide behind a healthy neighbour.

State selection is **evidence-first**. Only the "review off" state depends on the configured mode,
because it is the strongest true statement available and holds regardless of the evidence. Every
other caveat is decided by the loaded evidence alone, and an unrecognized `configured_rollout_mode`
is normalized to unknown rather than trusted. This matters because `/api/vision/status` can be
unreachable or malformed, and neither may be allowed to launder a demonstrated coverage gap into a
clean result; copy in those states therefore never asserts a configuration that was not
successfully read. Coverage is also assessed across every vision-shaped loaded record rather than only those admitted
as review cards, so a quiet record with unreadable metadata cannot slip through unexamined. It is
restricted to vision-shaped records because the observations feed also carries caretaker notes and
synthetic not-yet-analyzed frames, which legitimately have no analysis mode; counting those would
pin a healthy installation to "coverage unconfirmed" permanently, which is only a different way of
being uninformative.

Because any of these caveat states suppresses the compact quiet collapse, and because a partially
loaded fleet scopes its headline to the enclosures that actually loaded, the panel never states an
all-clear broader than the evidence it actually reviewed.

A failed status fetch fails soft into the genuinely-quiet rendering path rather than a distinct
error state or a blank panel — an install-wide status outage must not read as a scarier signal than
the review data itself, and must never blank an otherwise-loadable panel.

The four states above assume frames are actually reaching the pipeline; they do not cover the case
where no recent frame is present in camera storage at all, which renders identically to a genuinely calm
enclosure otherwise. The panel closes that gap with a fifth, per-enclosure signal fetched once per
load from the install-wide `GET /api/vision/camera-status` (never per enclosure, for the same
reason as `/api/vision/status`): any camera reporting `stale` (a matching file exists but was last
modified outside the freshness window), `missing` (no matching file is currently stored), or
`unavailable` (frames cannot be attributed to that enclosure yet, the per-enclosure check failed,
or the camera storage location could not be read) renders a `.vision-baseline-card` notice with a
`camera-stale`/`camera-missing`/`camera-unavailable` modifier on the existing warning-tinted state
family, alongside the per-terrarium baseline notices. `unavailable` must never be filtered out on
the way to the UI: dropping it would let a real infrastructure or configuration fault render as a
quiet panel, which is the failure this whole surface exists to remove. For the same reason the
fetch itself does not fail soft to "nothing to report" — a network error, a non-OK response, or a
malformed payload renders one install-wide "camera storage could not be checked" notice instead,
preserving the rest of the review content while stating that coverage is unchecked rather than
clear.

Membership comes from the canonical `cameraOwnersFromRegistry`/`cameraOwnershipConfiguration`
helpers rather than a local filter, so every supported shape is covered — including an enclosure
with `has_camera` false but an explicit prefix, and the single-camera install with no prefix at all.
A local filter previously excluded both, leaving real cameras silently unmonitored. Enclosures with
no camera capability, reference zones, and demo zones are excluded by those same helpers. Because
the underlying lookup walks the media archive, the result is cached for a short window; frame
freshness is a 24-hour signal, so seconds of staleness cannot change the answer. Freshness is
`mtime`-based, so the copy states only what current storage shows — "no recent camera frames" /
"no matching frames in storage for this enclosure" — and says plainly that reading stored files is not
a health check and does not establish whether the camera is working. It also avoids claiming frames were never
received: mtime is a file's modification time in current storage, not a recorded capture or receipt
time, and a missing file may have been moved, removed, or had its prefix changed. Absence of a
current file is not proof of absence of history. Elapsed age is rendered from an
`age_ms` computed by the SERVER, never by differencing a timestamp against the browser clock, so
client skew cannot label a host-classified stale frame "less than an hour" inside the very notice
that calls it stale. It deliberately does not raise
welfare risk even to disclaim it, since naming a risk in order to deny it still plants it. It points
a keeper toward the camera's upload folder and capture schedule the way Setup Validation does,
without repeating that surface's full diagnostic
text. It ranks below the install-wide rollout notice (a global "review is off" still dominates
everything) but above the per-enclosure Learning/comparison section, because learning progress is
meaningless for an enclosure with no recent stored frames at all. Like the rollout and
coverage notices, it suppresses the compact quiet-card collapse. A failed, malformed, or INCOMPLETE
camera-status response — one whose entries carry an unrecognized status, or which omits an
enclosure the registry says has a camera — renders the install-wide unchecked notice rather than no
notice: this is a supplementary signal layered on the durable review data and must never blank or
replace it, but "the check did not run" must never be presented as "nothing to report".

Keeper-reviewed learning labels appear only for an adopted-model queue or a meaningful availability
problem. No adopted model is a normal dormant state: omit it from the routine keeper view rather
than exposing backend codes or implying a missing/corrupt runtime. If it is ever surfaced in an
explicit capability context, say that semantic label export is off because no model is adopted and
no action is needed. Ready status may state the reviewed queue count and the export contract:
accepted labels retain opaque consent, license, provenance, and event references while private
paths, names, and timestamps are excluded.

## Change review validation (Settings)

Issue #388 replaced the retired operator shell-script offline replay with an
Owner-only, on-demand in-app action. The canonical control lives inside the existing Setup
Validation card — Settings → Setup & Hardware → Setup Validation → "Change review validation" —
after the passive setup checks and before "Refresh Setup Summary", implemented in
`public/app/features/settings/vision-replay.js`. It calls the durable, install-wide, Owner-only
`GET`/`POST /api/vision/replay` and `POST /api/vision/replay/cancel` routes; it never accepts a
filesystem path, frame limit, timezone, or mode from the client. It is Owner-only and hidden
entirely for Keeper and Demo sessions, which also never fetch its status — the backend
authorization group is the real gate, this is convenience hiding, mirroring the same
"nav already hides the subpage" defense-in-depth pattern used by the Data & Support account
management card.

States reuse the `.vision-baseline-card`/`.vision-baseline-status` notice vocabulary from the
Reports panel above with new `replay-*` modifiers, so both surfaces share one visual language:
**idle** (no durable job yet — explains what the replay does and that it changes nothing live),
**running** (a coarse phase label plus a note that it keeps running in the background if the
keeper leaves the page), **cancelling** (a client-local sub-state shown immediately on Cancel,
before the server confirms), and **terminal** — `completed` with each of the four results
(`supported`, `rejected`, `inconclusive`, `blocked`, using the exact keeper-facing copy in the
issue's result table), plus `cancelled`, `failed`, and `interrupted`. Every terminal state renders
one shared, unparaphrased disclaimer: it changes no live mode, records, baselines, or care
controls, and it is not a health, welfare, safety, or veterinary conclusion. A `supported` result
never uses "safe", "healthy", "approved", "all clear", or "ready to enable", and never renders an
enablement control beside it — enabling change review stays a separate, deliberate install-wide
owner action outside this card. A completed job's collapsed, closed-by-default technical
disclosure (`<details>`) lists algorithm/profile versions, frames/contexts reviewed, camera-owner
coverage, and whether source photos stayed unchanged during the run. A corrupt or unavailable
durable record renders as `failed` with a sanitized error code (never raw exception text) rather
than ever presenting as a successful validation.

One stable Run/Cancel button element has its label and action swapped in place rather than being
torn down and rebuilt, so a keeper's keyboard focus is never dropped mid-interaction. Starting
needs no confirmation, because a bounded replay is ordinary background work on this deployment's
verified hardware and is trivially reversible by cancelling. Cancelling requires
`showConfirmDialog()` (confirm label "Cancel validation", dismiss label "Keep running"), because it
discards in-progress work that may be minutes along. A `409` on start resyncs to the running state
instead of showing an error — another session already started one. A failed `GET` renders the
shared `renderErrorState()` with a retry action rather than a blank or stale card.

Durable polling (~3 seconds, one replaceable timeout, never `setInterval`) runs only while the
Settings tab, the Setup & Hardware subpage, and the browser tab itself are all simultaneously
visible; it stops immediately on navigation away or when the browser tab is backgrounded, and
resumes with an immediate fresh `GET` — not a stale render — when the keeper returns. A reload
recovers state the same way, since the durable job record is the source of truth. A monotonic
request id discards any slower, superseded response so it can never overwrite newer content.
Keyboard focus moves to the card's static heading only when a terminal state follows a Run/Cancel
the keeper performed this session — never when a passive background poll reaches a terminal result
the keeper never explicitly waited on.

The Reports dormant "review off" notice (above) carries the only cross-surface link to this
control: an Owner-only navigation shortcut (`Run validation in Settings`) that opens Settings,
activates the Setup & Hardware subpage, and focuses the Setup Validation section — it does not
start a replay or track job state itself, keeping exactly one place that owns polling and
lifecycle. Every non-Owner role sees the plain sentence "An owner can run change-review validation
in Settings." with no control element at all, so a Keeper is never shown a button they cannot use.

## Sighting confirmation

Sighting confirmation has a third, neutral outcome — Dismiss — alongside Confirm and Reject. It
means "not confirmed or rejected either way," so it uses `--accent-info` rather than the
confirm/reject colors, and its icon-only queue button and Timeline label stay neutral ("➖
Dismiss"), matching the close/cancel button convention above. Dismiss is available per item in
both the Reports "Confirm Sightings" queue and the Timeline sighting prompt, plus a bounded
"Dismiss all shown" queue action that walks only the sightings currently rendered (never the full
sighting history) and reports one combined toast. A batch action that partially fails must keep
only the still-failed images for a retry and must never resubmit — and thereby duplicate — an
image that already succeeded. The Settings "Require Sighting Confirmation for Reports" toggle, when
turned off, hides the queue and every Timeline prompt immediately upon that setting loading or
saving, before any slower, unrelated Settings work (such as an Oracle routing save) finishes; the
toggle's help text states this plainly.
