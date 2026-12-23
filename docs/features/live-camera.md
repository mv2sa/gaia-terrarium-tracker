# Live camera view and contextual camera help

Feature-specific UI, security, and interaction contract for the Overview live camera view
(issue #748, Project Iris). This extends
[`DESIGN.md`](../../DESIGN.md) and the camera ingestion contract in
[`docs/hardware/camera.md`](../hardware/camera.md). Read those first.

The file-based FTP/FTPS path remains the source of camera history. Live view is an **addition** for
checking an enclosure in the moment; it never replaces, delays, or mutates ingestion, timelapse, or
timeline records.

## 1. Transport and states

| State | Meaning | Keeper-facing copy |
| --- | --- | --- |
| `not_configured` | No live feed is configured for this enclosure. | No live affordance; the saved snapshot renders as today. |
| `available` | A fresh live frame was returned within the freshness window. | Unambiguous **LIVE** badge plus the frame receipt time. |
| `stale` | The last live frame is older than the freshness window. | Live frame shown with a time, never labelled live-now. |
| `unavailable` | The camera service is disabled, unreachable, or credentials failed. | `Live feed unavailable · Showing last saved snapshot`. |
| `certificate_changed` | The pinned TLS fingerprint no longer matches. | `Camera certificate changed — review before enabling live view`. Live stays off until re-approved. |
| `demo` | Demo/Arcadia scope. | Live view is never offered. |

**Never present a stale snapshot as live.** If the live path fails, the view falls back to the last
verified saved snapshot with explicit, honest status.

### v1 transport

Snapshot polling over **HTTPS** is the v1 path: the server logs in once, caches the session token,
and fetches a snapshot on a bounded interval while live view is open. RTSP/sub-stream
(HLS/WebRTC/proxy) is deferred; it must not be added without its own MTU, buffering, teardown, and
hardware evidence.

## 2. Security contract

- **Server-side proxy only.** The browser never contacts the camera. The client only ever loads a
  same-origin `/api/...` URL, so a self-signed camera certificate never reaches a browser and the
  app's own HTTP origin cannot create a mixed-content problem.
- **Certificate pinning.** The app→camera connection pins the camera's SHA-256 certificate
  fingerprint, scoped to the configured host, and fails closed on change. Global
  `rejectUnauthorized: false` is forbidden.
- **Owner-only configuration.** Host, port, transport, channel, pinned fingerprint, and the password
  are all Owner-controlled through a dedicated endpoint, never through the Keeper-managed terrarium
  record. This binds the credential to its destination: a Keeper cannot repoint the host or replace
  the pin and thereby redirect the stored password. The response never echoes the secret; the UI
  shows only a saved/masked state.
- **Route registration.** Every new API route, including this one, must be registered in the
  centralized authorization policy table (`lib/authorization.js`); an unregistered route fails the
  authorization inventory check.
- **Request bounds and SSRF guard.** The proxy enforces a timeout, a maximum response size, and
  `image/jpeg` **plus JPEG magic-byte** validation (an unauthenticated camera request returns
  `200 text/html`). Redirects are not followed. The host must **resolve and connect** only to
  private-LAN addresses: loopback, link-local, cloud-metadata, multicast, and unspecified addresses
  are rejected after resolution, and the connected socket's address is checked against the validated
  set before any request is sent.
- **Lockout-safe auth.** A rejected login stops retries and surfaces honestly; the client must not
  loop on a wrong credential.

## 3. Configuration contract (Settings)

Live-feed configuration is optional, per-terrarium, independent of FTP `has_camera`, and **Owner-only**. The editor presents it in
the terrarium workspace (Settings → Setup & Dashboard) beside the existing `camera_prefix` and
"Has camera" controls, but the live fields are persisted through an Owner-only endpoint and are
never part of the Keeper-managed terrarium save. Presence of a stored configuration (`configured: true` returned by `GET /api/cameras/:terrariumId/config`) enables the live feed; clearing it via `DELETE /api/cameras/:terrariumId/config` disables it (de-facto enable/disable).

| Field | Notes |
| --- | --- |
| Configuration status | Reflected by `configured` (`true` when host, username, and password exist; absent or cleared via `DELETE` is `not_configured`). |
| Host / address | Private LAN address; validated. Never rendered back as a filesystem path. |
| Port | Defaults to `443`. |
| Channel | Fixed at `0` for a standalone camera (the CGI snapshot API is 0-based). It is not a form field; the app always sends `0`. |
| Transport | Fixed to HTTPS snapshot polling in v1. Any sub-stream transport is deferred and must not be offered. |
| Credentials | Username and password are one credential. Non-secret username plus write-only password; while a password is stored the card shows the username as locked text beside a masked **Password saved** state with **Change credentials** / **Clear**. |
| Pinned fingerprint | Discovered during **Test connection** and pinned automatically in the background (trust on first use); non-secret; stored with the config. Dropped to empty string if host or port changes. A later mismatch fails closed and requires an explicit re-approval. |
| Snapshot resolution | Owner-chosen `snapshotQuality`: **`720p` (default)**, `1080p`, or `4k`. The camera's default/main stream is the larger, laggy one, so a lower resolution is the lag fix (measured ~637 KB/frame at default vs ~68 KB at 720p/1080p). The helper copy states that lower resolution uses far less bandwidth and reduces lag. An absent or unreadable value falls back to `720p`. |

Only the Owner can view, edit, **Test connection**, or save these fields; non-Owners see them hidden
or read-only/disabled. An empty configuration is `not_configured`.

### Settings UI states

The card renders one clear state at a time, reusing the shared Settings form, button, help, and
field-error patterns. Its security rationale is available through the shared `button.help-trigger`
tooltip beside the card description (server-side sign-in with a pinned certificate; credentials
never reach the browser; view-only, never changes saved files, timelapse, or timeline history).

- **Empty / not configured** — the port defaults to `443` (there is no Channel field; a standalone
  camera is always channel `0`); **Resolution** defaults to `720p`; **Save camera** and **Test
  connection** are available; **Remove** stays hidden until something is stored.
- **Saved credentials** — once a password exists the input is never rendered back. The card shows
  the username as locked text beside a masked **Password saved** state with a **Change credentials**
  action and a **Clear** affordance. **Change credentials** reveals the username and password
  together for editing; **Clear** abandons an in-progress edit and never deletes the stored secret
  (deletion stays the confirmed **Remove**). The input is cleared after every successful save and
  the secret never reaches the DOM, `localStorage`, or a log line.
- **Certificate trust-on-first-use** — **Test connection** with no pinned fingerprint performs a
  TLS-only probe (no credential bytes), persists the discovered fingerprint in the background,
  continues straight to verification, and reports a plain success state
  (**Connected. Camera certificate pinned.**). There is no manual approval panel. A config saved
  without a pinned fingerprint is never presented as ready: the card prompts **Test connection**
  instead of claiming live view works.
- **Certificate changed** — a non-matching fingerprint fails closed and offers **Re-approve
  certificate**, which clears the stale pin and re-runs discovery (pinning the new certificate)
  rather than silently trusting it.
- **Error** — failures show the honest server message inline and as a toast; a load failure keeps a
  Retry action.

Changing the camera host or port drops the stored fingerprint, because the pin is scoped to the
destination it was captured from, so **Test connection** runs discovery again. The card is
Owner-only: a Keeper/Demo session never renders it and it is never fetched for them, and an Owner
in Demo Mode sees an explanatory state instead of live controls.

### Removing an enclosure

The removal confirmation covers the live camera even when the keeper preserves notes, photos,
reports, settings and generated videos. Successful removal disconnects the feed and clears the
stored credentials. Reusing an enclosure ID requires configuring the camera again. This does
not change the camera itself or its original recordings.

A camera write in progress blocks removal. During registry publication, Gaia moves the
credential file out of the active location in its private directory. This requires hard links
within that directory. A refusal before publication restores the original file only when the
registry is unchanged, no publication is pending and the original location is free. Old editors
and delayed snapshots cannot cross a committed removal. Both live reads and Owner tests share
the registration's cancellation signal. Once retired, the client stops before another camera
request, including any login retry or deferred write to a newly connected socket.

Camera staging precedes weekly consent revocation. A rejected staging step or refused journal
write preserves the previous consent and binding. Once the removal journal is durable, replay
must finish the removal. Gaia revokes consent before publishing the new list. A retry recognizes
an interrupted hard link only when the two expected names account for both links to the same
private file. An unrelated extra link blocks removal. A fresh Owner save can clear a validated
inactive leftover without restoring it.

Creating an enclosure cannot adopt or erase an old camera. If either an active or an inactive
configuration remains for an absent ID, creation stops for Owner review. A confirmed backup
restore has a narrower cleanup rule for proven new registrations: [registry recovery](../backup-restore-semantics.md#live-camera-ownership-during-registry-recovery).

If publication is uncertain, recover the registry first. The inactive file never reconnects
automatically, including after restore. A successful receipt with `cameraCleanupPending: true`
means removal committed and the camera is disconnected, but private storage needs attention.
Before registry publication, Gaia records the exact detached file identity. The local
`terrariums.json.camera-disposals` record survives removal of the publication journal. On
restart Gaia removes only a matching inactive file for an absent enclosure, then syncs the
directory before clearing the obligation. A replacement or failed sync leaves the affected ID
blocked and a warning in the server log. Check storage and permissions before reusing the ID.
Never rename an inactive credential file onto a new enclosure or include it in a backup.

**Allow offline recovery.** If older records cannot establish camera ownership, Settings and
live requests for the affected ID stay unavailable, even if that enclosure may be unchanged.
Other independently verified feeds remain available. The operator can stop Gaia and verify
ownership locally with the Owner. A `terrariums.json.camera-review`
file lists held IDs only. Keep the original credentials private and unchanged until the Owner
confirms their origin. Preserve any unrelated files. For a reused ID, move only the reviewed
ID's old configuration and inactive artifact out of the active store to restricted storage for
Owner disposition. For an unchanged registration, verify the original association independently.
With Gaia stopped, remove only the independently verified ID from the review list. Preserve
every other entry and the private file permissions. If uncertain, leave that feed offline.
Keep the list even when empty (`[]`). Never edit the adjacent `.camera-review.bindings` file.
For a pending ordinary repair, Gaia records which registration and active file were held.
Removing the ID releases that feed across restarts only while those identities still match.
Replacing the registry outside Gaia, replacing or changing the configuration, or losing the
matching record requires another review. Ordinary edits to unrelated registrations preserve
the association when the binding can be refreshed. A pending baseline repair blocks conflicting
registration and default changes with HTTP 409. A refused edit leaves a verified feed available.
An accepted change to the reviewed registration stops the active feed immediately and restores
the hold if a configuration remains. If binding storage fails, Gaia keeps the
affected camera offline and can finish unrelated edits once its hold is durable. Camera
verification cannot complete a restore, unlock a job or authorize
credential deletion. See [pending baseline repairs](../backup-restore-semantics.md#live-camera-ownership-during-registry-recovery).

An active replacement beside a distinct detached original after failed rollback blocks reads,
edits, removal and rollback preflight even if no hold could be saved. The verified two-link
intermediate still has its original recovery path. Restart and configure a reused ID afresh. Do not share credential
contents, edit an in-progress restore plan or remove a publication journal to bypass recovery.

If deletion was selected, Gaia checks the saved data and generated video directories separately
after publishing removal. `dataCleanupPending` or `videoCleanupPending` indicates that the
corresponding deletion did not finish. The switcher still reflects the committed removal. Check
the affected storage before reusing the ID. Gaia does not schedule a later deletion against an
ID that may have been reused.

### Owner endpoints

Ordinary configuration GETs share the enclosure's `X-Camera-Revision`. Opening a second editor
does not invalidate a draft. PUT and DELETE must echo that header, including certificate updates.
Only one competing mutation can enter persistence. Admission consumes its revision even if a
later step fails after replacing or removing the file. Success returns a new revision; a storage
failure returns 502 and requires recovery. Older writes and reads overtaken by a mutation
return `409 CAMERA_CONFIG_CONFLICT`.

Before a write, Settings remembers just its revision in tab session storage (memory if blocked).
After an uncertain outcome, reopening Settings keeps the editor locked. Only **Retry** with
verified account access sends a GET with `X-Camera-Recover` set to that revision.
This retires the matching revision before reading, fencing late requests without invalidating
a newer commit. A commit in progress returns 409; editing resumes only with a fresh snapshot
and a different revision. Recovery never replays the mutation. Revisions belong to the single
server process; restart or eviction requires a fresh GET.

- `GET /api/cameras/:terrariumId/config` (Owner-only): Returns `{ configured, host, port, channel, pinnedFingerprint, username, hasPassword, snapshotQuality }`. Never returns the password.
- `PUT /api/cameras/:terrariumId/config` (Owner-only): Body `{ host, port, channel, username, password?, pinnedFingerprint?, snapshotQuality? }`. Preserves existing stored password if omitted and preserves the stored `snapshotQuality` when omitted; validates host, port, channel, username, 64-hex pinned fingerprint, and `snapshotQuality` against the allowed set.
- `DELETE /api/cameras/:terrariumId/config` (Owner-only): Clears the configuration record idempotently.
- `POST /api/cameras/:terrariumId/test` (Owner-only): Trust-on-first-use (TOFU) discovery and verification.
  - When no candidate pin is provided (neither in body nor stored), performs a TLS-only probe with **zero credential bytes sent**, returning `{ requiresPinApproval: true, fingerprint }`. The Settings card persists that fingerprint in the background and then verifies, so the Owner sees a plain success state rather than a manual approval step.
  - When a candidate pin is provided or stored, verifies the certificate fingerprint then tests connection and snapshot fetching with at most one credential check and no retry loop on rejected credentials, returning `{ ok: true, fingerprint }` or an honest error code (such as `CAMERA_CERTIFICATE_CHANGED` or `CAMERA_LOCKED`, never retrying a locked camera). A changed fingerprint still fails closed and requires an explicit **Re-approve certificate**.

The live configuration (host, port, transport, channel, pinned fingerprint, and credentials) is Owner-controlled and
stored in `<authDir>/camera-credentials/<terrariumId>.json` separately from the Keeper-managed terrarium record;
the Keeper-managed `PATCH /api/terrariums/:id` whitelists its fields and ignores any live-camera parameters.

## 4. Overview interaction contract

- Camera requests use the enclosure named in the URL path. The active picker cannot add another
  enclosure to a card's request. A real registered ID may start with `demo-`; live controls depend
  on the workspace and role. Demo sessions never start a live feed.
- The monitor count includes only tiles showing a decoded live frame. An undecodable image uses
  the same bounded retry and saved preview as an invalid response. Leaving the tab or losing focus
  stops the feeds. Returning waits for the account check and reads monitor mode again before any
  automatic start. A confirmed camera correction allows a fresh attempt on return to Overview.
- A pending or failed account check blocks new camera and monitor changes. Verification never
  resubmits a draft or resumes certificate approval. If the old certificate pin was already
  cleared, live view stays off. After verification, choose **Test connection** to finish.
  A recovery read that retires a revision also
  waits for verification and a separate retry. **Recheck account** on Overview checks access again.
  Manual playback still needs **Play**. A different account, sign-out or workspace
  change closes both editors and clears the previous values. Clearing an unsaved credential edit
  returns keyboard focus to **Change credentials**.
- **Off by default, never autoplay.** Each camera-enclosure card opens on its existing saved
  snapshot and makes **zero** requests to the live endpoint until the keeper activates that card's
  real **Play** button centered over the idle preview. Tests assert zero requests before activation; no
  automatic start from URL state, date change, or a page reload.
- **Offered only where a live camera is configured.** The control appears on enclosures whose
  Overview payload reports `has_live_camera: true` (a stored live-camera configuration), independent
  of the FTP `has_camera` flag. An enclosure without a stored live config is not offered the control.
- **Per-enclosure independence.** The control and its state belong to one enclosure's card;
  activating one card never starts, stops, or mirrors another. IR-03 deliberately stays manual and
  does not auto-start a multi-enclosure grid — that install-wide "live monitor mode" is IR-06.
- **Live monitor mode (IR-06).** An install-wide boolean setting (`live_monitor_mode`, default **false**),
  managed via `GET /api/live-monitor-mode` (Keeper read) and `PUT /api/live-monitor-mode` (Owner-only boolean
  update), stored in `<notesDir>/live-monitor-mode.json`. The Owner controls it from Settings → Setup &
  Hardware → Dashboard Configuration with the shared switch; a non-Owner or Demo session never sees or saves
  it. When disabled (default) live view stays strictly manual per enclosure and the no-autoplay guarantee
  above still holds exactly. When enabled by the Owner, the Overview auto-starts live view for **every
  eligible camera card** (`liveCameraEnabled`: `has_live_camera` true and non-demo) without a click, and each
  tile keeps its own `LIVE` indicator, frame time, and text-only `Stop` control in the Camera heading.
  - **Bounded ramp.** Starts are queued, capped at **3 simultaneous first-frame requests**, and staggered by
    **400 ms**, so ten-plus cameras never all sign in at once. The cap is a ramp, not a ceiling: as each first
    frame settles the next tile starts, until the whole wall is live.
  - **Indicator and pause.** The compact Overview bar appears only while the persisted setting is on (never for
    an unsaved Settings toggle) and states `Live monitor mode · N live` (or `paused`) with a **Pause** /
    **Resume** control and no competing banner. The bar is revealed only once the Overview has finished loading,
    so it never sits above the loading placeholder while the persisted setting is still settling. When the setting
    is on but no rendered enclosure has a live camera, the bar says so plainly (`… no enclosure has a live camera
    set up yet`) and hides the Pause control instead of implying a live wall exists. Pausing stops the auto-started
    tiles and suppresses restarts; a tile the keeper stops by hand stays stopped until monitor mode is toggled or
    resumed.
  - **Auto-start owns the tile.** While the setting is on, a tile never offers a **Play** button (the wall
    starts it), so there is no manual/monitor start conflict: a live tile keeps its **Stop** control, and a tile
    that is not live (queued, hand-stopped, paused, or failed) shows only its saved snapshot and any honest
    fallback. Turning the setting off returns manual behavior (saved snapshot + **Play**).
  - **Honest per-tile fallback.** An unconfigured or unreachable camera falls back to its saved snapshot with
    the same honest copy as manual view while the rest of the wall keeps running, and is not retried on a
    re-render. Demo scope never auto-starts, and Keeper users honor whatever the Owner configured.
  - **Teardown unchanged.** Tab hidden/blur/leave, tab or enclosure switch, and disabling the setting tear the
    wall down exactly as IR-03; closing a modal resumes it.
- **Activation.** `Play` requests `GET /api/cameras/:terrariumId/live` with a per-frame
  cache-busting query parameter and `no-store` caching, then polls one frame at a time on a bounded
  cadence (a frame is only requested after the previous one settled). The preview transitions from
  the saved snapshot to the live frame in the same fixed-geometry slot.
- **Live state.** A visible **LIVE** badge (neon token, word not colour alone) is shown with the
  active frame time while live. Bold red text-only `Stop` in the Camera heading returns to the saved snapshot; no
  playback control covers active footage. The idle Play overlay is separate from the photo button.
- **Honest fallback.** A failed live path keeps the saved snapshot fully visible and shows an
  explicit message **below the preview** — never an overlay on the preview: `Live feed unavailable
  · Showing last saved snapshot`, or a specific state for `CAMERA_NOT_CONFIGURED`,
  `CAMERA_CREDENTIAL_MISSING`, `CAMERA_PIN_NOT_CONFIGURED`, `CAMERA_CONFIG_UNAVAILABLE`,
  `CAMERA_CERTIFICATE_CHANGED`, `CAMERA_LOCKED`, `CAMERA_AUTH_REJECTED`, and `CAMERA_HOST_INVALID`.
  Credential/certificate/not-configured states name the next step and, for an Owner, offer a
  direct **Camera settings** action styled on the shared button system. A stale frame is never kept
  on screen under the `LIVE` badge.
- **Bounded retries.** Transient camera faults (`CAMERA_TIMEOUT`, `CAMERA_UNREACHABLE`,
  `CAMERA_RESPONSE_INVALID`) retry a small, fixed number of times before the feed stops;
  configuration, credential, lockout, and certificate faults stop immediately. The keeper can
  always re-activate.
- v1 is snapshot-based, so there is **no audio**: audio and continuous video belong to the deferred
  sub-stream slice and must not be promised by the v1 UI.
- Higher-resolution viewing reuses the existing focus-trapped lightbox; there is no competing CTA.
  Opening it is a modal switch and tears the live feed down.
- **No zombie streams.** Every live view tears down on tab blur/hidden/leave (`visibilitychange`,
  `blur`, `pagehide`), tab or enclosure switch, modal switch, Overview re-render, and after an idle
  timeout. Bounded one-frame-at-a-time polling means a phone on cellular cannot hammer the camera.
- Keyboard, touch, and screen-reader operation match the rest of the Overview: persistent labels,
  visible focus, no hover-only path to live view or its status, and a polite live region for status
  changes.

## 5. Accessibility and mobile

- The `LIVE` badge and status copy are text, not colour alone; contrast holds against the Overview
  surface.
- The live toggle is a real control with an accessible name; status changes are announced through a
  polite live region.
- Verified at 320px and 390px widths with no layout break. The live frame and the saved snapshot
  fill one fixed **16:10** media slot, so the preview never changes height between idle, live, and
  fallback. Controls share the existing Camera heading rather than add a separate row; source time truncates rather than
  wrapping, and the Owner's **Camera settings** action only appears once the badge/time are cleared,
  so revealing it causes no reflow. Only the honest fallback callout adds height, and it does so
  below the preview instead of covering it.
- Play uses a recognizable triangle; bold red text-only Stop shares the Camera heading with live status. Real buttons retain
  enclosure-specific accessible names, visible focus, 44px targets and focus continuity when changing state.
- Overview omits the Photo details disclosure; saved source-time provenance remains in the existing
  accessible photo/lightbox caption. Keep visible stale, missing and failed-source states.

## 6. Non-goals

- No other camera brands; no cloud-only cameras.
- No PTZ, recording toggle, or any camera control — observation only.
- No change to FTP ingestion, timelapse generation, timeline history, or append-only media records.
- No public or unauthenticated stream endpoint.
- No passkey/Auth v2 work (see Project Iris IR-05 for HTTPS origin, which is separate).

## 7. Evidence commands

- Backend (mock HTTP camera; no hardware needed): `npm test` with focused tests for token caching,
  lockout stop, TLS pin mismatch fail-closed, JPEG validation, credential-file hardening, and
  route authorization/bounds.
- Frontend: focused Vitest, `npm run test:smoke`, `npm run test:visual` (baselines),
  `npm run check:bundle`, `npm run check:design`, and mobile viewports 320/390.
- Documentation: `npm run check:docs-size`, `npm run lint:md`.
- Pre-merge: `npm run ci:all`.
