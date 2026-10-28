---
project: "Iris"
description: "Live camera view on the Overview with honest snapshot fallback."
status: complete
availability: "optional"
availability_note: "Configurable Reolink live view with saved-snapshot fallback exists; physical model/firmware qualification is not established here."
current: "Delivered live camera view (IR-00–IR-03, IR-05–08); owner closed #748 2026-09-29; closure accepted 2026-10-02 without hardware test; IR-04 not performed."
next: "Project complete and closed; monitor production camera performance under routine operations."
updated: "2026-10-27"
---

# Project Iris — Execution Tracker

Project Iris adds a keeper-facing **live camera view** to the Overview, directly against a Reolink
camera, with a clean fallback to the last verified FTP snapshot. It is the bounded, verified first
path for issue #748.

Iris is deliberately **view-only**: it does not change FTP ingestion, timelapse generation, the
timeline, or the append-only media contracts. Reolink is the only verified target; other brands are
out of scope until this path is proven on the pilot camera.

Read [`docs/agent/review-planning-guide.md`](../agent/review-planning-guide.md) before each
milestone review. Camera behavior is governed by [`docs/hardware/camera.md`](../hardware/camera.md)
(file-based ingestion) and the live contract in [`docs/features/live-camera.md`](../features/live-camera.md).
Backend work follows [`docs/backend-architecture.md`](../backend-architecture.md); frontend work
follows [`docs/frontend-architecture.md`](../frontend-architecture.md) and [`DESIGN.md`](../../DESIGN.md).
Backup/auth exclusions are governed by [`docs/backup-restore-semantics.md`](../backup-restore-semantics.md)
and `lib/auth-data-protection.js`.

## Problem and outcome

Today every camera surface shows the most recent saved FTP snapshot. A keeper checking an enclosure
cannot see it **live**. Iris adds a live view that uses whatever path the configured camera exposes,
degrades to the saved snapshot when the live path is unavailable, and never presents a stale frame
as live.

**Outcome:** a keeper toggles live view on the Overview camera section, sees an unmistakable `LIVE`
indicator with the frame receipt time, and — if the camera is unreachable or credentials fail — sees an
honest fallback to the last saved snapshot. Camera credentials never reach the browser, are never
logged, and are excluded from backup/export.

## Pilot and bench evidence (IR-00)

Pilot: the owner's Reolink camera on the private LAN. Bench observations (recorded without the
camera IP, hostname, or credentials — see the redaction legend in
[`docs/troubleshooting/README.md`](../troubleshooting/README.md)):

- **HTTPS (443) serves a self-signed certificate with no SAN** and a generic subject. A standard
  Node TLS client rejects it (`DEPTH_ZERO_SELF_SIGNED_CERT`), so verification-by-CA is not possible;
  the host must be **certificate-pinned** (SHA-256) instead.
- **The snapshot API requires a session token.** An unauthenticated `cmd=Snap` request returns
  **HTTP 200 with `text/html`** (the login page), not an error. The proxy must therefore validate
  `image/jpeg` **and JPEG magic bytes** before returning bytes.
- **The camera enforces a login lockout.** A failed `cmd=Login` reports a remaining-attempts
  counter. The client must log in once, cache the token, reuse it, and never blind-retry a rejected
  credential.
- RTSP (554) advertises `OPTIONS/DESCRIBE/SETUP/PLAY`; RTMP (1935) and a plain-HTTP duplicate (80)
  are also available but unnecessary for the snapshot-first scope.
- The app host reaches the camera on the private LAN; the app itself runs over HTTP.

## Locked decisions

1. **Server-side proxy only.** The browser never contacts the camera directly. This is required
   because the app runs over HTTP (a direct browser→camera stream would be mixed-content-blocked)
   and because it keeps credentials off the client.
2. **`app → camera` over HTTPS with SHA-256 certificate pinning**, scoped to the configured host,
   failing closed when the fingerprint changes. No global `rejectUnauthorized: false`.
3. **Snapshot polling is the v1 transport.** RTSP/sub-stream (HLS/WebRTC) is deferred until bench
   evidence shows the snapshot path is insufficient.
4. **Credentials are host-side secrets** stored under the protected auth directory
   (`auth/camera-credentials/`), following `lib/sensor-authority-credentials.js` (0700 dir, 0600
   files, `O_NOFOLLOW`, no symlinks, validated on read). They inherit the backup/export exclusion in
   `lib/auth-data-protection.js`.
5. **The whole live-camera configuration is Owner-only.** Host, port, transport, channel, pinned
   fingerprint, and the password are all Owner-controlled and are never writable through the
   Keeper-managed terrarium record. This is a security requirement, not a preference: if a Keeper
   could set the host or the pinned fingerprint while the Owner stores the password, they could
   redirect the stored credential to an attacker-controlled host. Keeping the destination and the
   secret under the same authority removes that path.
6. **Honest states.** A disabled or unreachable service is `unavailable`, never "camera offline"; a
   failed live path falls back to the last saved snapshot with explicit copy; demo scope never
   offers live view.
7. **Per-terrarium, arbitrary enclosures.** Live config is optional per terrarium and preserves the
   existing `camera_prefix` ownership/ambiguity rules; it never falls back to a default enclosure.
8. **HTTPS origin is a separate concern.** Serving Gaia itself over HTTPS is tracked as IR-05 and is
   **independent** of live view. Passkeys/Auth v2 remain out of scope.

## Milestone ledger

| Milestone | Scope | Status |
| --- | --- | --- |
| IR-00 | Design spike: pilot bench, transport decision, credential/TLS/route contracts, project tracker, feature contract. | Delivered — this tracker, `docs/features/live-camera.md`, and the bench evidence above. No product code. |
| IR-01 | Host-side Reolink client (login/token cache, lockout-safe, TLS pin, JPEG validation) + protected credential store + narrow authorized snapshot proxy route. Mocked-HTTP tests and a real self-signed TLS pin harness; no client exposure. | Delivered — `lib/reolink-client.js`, `lib/camera-credentials.js`, `routes/camera-live.js`, wiring + KEEPER authorization; security review approved, code review corrections applied. |
| IR-02 | Settings: Owner-only live-camera configuration endpoint (host, port, channel, transport, pinned fingerprint, write-only password) surfaced in the terrarium editor for the Owner, with **Test connection** and backup exclusion. The live fields are stored separately from, and are never written through, the Keeper-managed terrarium record. | Delivered — backend (`GET/PUT/DELETE /api/cameras/:terrariumId/config`, `POST /api/cameras/:terrariumId/test`, protected store `camera-credentials/<terrariumId>.json`, Keeper PATCH whitelist) and Owner-only Settings card in `public/app/features/settings/camera-live.js`. |
| IR-03 | Overview UX: live toggle, `LIVE` badge + frame receipt time, focus-trapped lightbox reuse, honest fallback, lifecycle teardown (tab blur/leave, enclosure switch, idle), demo disabled. Snapshot-only: no audio in v1. | Delivered — `public/app/features/overview/live-camera.js` plus wiring: opt-in `Go live`/`Stop live` per camera card with **zero** live requests before activation, per-frame cache-busting, bounded one-frame polling, `LIVE` badge + frame receipt time, callout fallback copy below the controls (with Owner Settings shortcut for fixable states), lightbox reuse, and teardown on hidden/blur/leave, tab/enclosure/modal switch, re-render, and idle. Focused Vitest (`tests/frontend/overview-live-camera.vitest.js`) and smoke (`tests/smoke/overview-live-camera.spec.js`) cover no-autoplay, activate/stop, fallback, teardown, and 320/390 layout. |
| IR-04 | Hardware verification on the pilot: authenticated snapshot confirmed against the real camera, latency/size recorded, integrated gates green, issue #748 closed. | Closed — owner accepted project closure on 2026-10-02 (#748 closed 2026-09-29); retained IR-04 hardware verification not performed and no new evidence supplied (closure accepted without claiming passed). |
| IR-05 | Serve Gaia over Tailscale HTTPS (install guide, `.env` guidance, `TRUST_PROXY`, secure cookies). Independent of live view. | Delivered — documentation in `docs/install.md` and `.env.example` guidance (`tailscale serve`, bridge gateway `TRUST_PROXY`, `LOCAL_AUTH_COOKIE_SECURE=0/1`); activation left to the operator. |
| IR-06 | **Live monitor mode:** an install-wide setting, **default OFF**. When ON, the dashboard auto-starts live view for all configured cameras as a grid for keepers monitoring many enclosures, with bounded/staggered concurrency, one login per camera (no lockout), a sensible refresh cadence, graceful per-tile fallback to saved snapshots, and teardown on hidden/leave. Deferred to after the IR-03 deploy. | Delivered — backend (`GET/PUT /api/live-monitor-mode`, store `live-monitor-mode.json`, unscoped fetch) and frontend: Owner-only Settings switch (`public/app/features/settings/live-monitor-mode.js`), Overview autostart wall with bounded/staggered ramp and Pause/Resume indicator (`public/app/features/overview/live-camera.js`), per-tile honest fallback, and IR-03 teardown. Focused Vitest + smoke + retained UI-review wall captures. |
| IR-07 | **#748 real-user feedback fixes:** gate the Overview **Go live** control on the keeper-safe `has_live_camera` payload flag (independent of FTP `has_camera`); show the monitor banner only for the persisted setting with accurate copy when no live camera exists; and refine the Settings live-camera card — hide the fixed Channel field, treat username + password as one credential (locked saved username, **Change credentials**, non-destructive **Clear**), pin the certificate in the background during **Test connection** with fail-closed re-approval, tidy the action row, and add the shared help tooltip. | Delivered — backend `has_live_camera` in the Overview payload (`lib/services/overview.js`, `lib/route-wiring/overview-timeline-routes.js`); frontend `public/app/features/overview/live-camera.js` and `public/app/features/settings/camera-live.js`; focused Vitest and retained UI-review captures. |
| IR-08 | **#748 live resolution + monitor-mode polish:** add an Owner **Resolution** control (`snapshotQuality`: `720p` default / `1080p` / `4k`) to the live-camera Settings card, saved through the Owner config endpoint — the camera's default/main stream is ~9× the bytes of 720p and was the lag cause. In the Overview, when live monitor mode is on the per-tile **Go live** control is not shown (the wall auto-starts; a live tile keeps **Stop**), and the monitor banner is revealed only after the Overview has finished loading. Replace the long monitor-mode helper paragraph with concise copy. | Delivered — backend config `snapshotQuality` (`lib/camera-credentials.js`, `lib/reolink-client.js`, `routes/camera-live.js`); frontend `public/app/features/settings/camera-live.js`, `public/app/features/overview/live-camera.js`, `public/app/features/overview/index.js`, and the Settings markup; focused Vitest and retained UI-review captures (desktop + mobile). |

Each milestone is independently useful or reduces an irreversible safety risk. IR-01 is foundation
for IR-02/IR-03, so those three land as one reviewed sequence with one integration owner.

## Security, privacy, and safety contract

- Camera credentials never leave the host: never returned by any API, never logged, never in
  diagnostics, never in backup/export bundles, never committed.
- The proxy route is authorized, host-scoped, and bounded (timeout, max byte size, content-type and
  magic-byte validation), and refuses redirects. The configured host must be a **private-LAN**
  address; loopback, link-local, cloud-metadata, multicast, and unspecified addresses are rejected,
  so the client cannot be turned into a server-side request forgery primitive against the app host
  or its peers. Because the host and the pinned fingerprint are Owner-controlled (decision 5), a
  Keeper cannot redirect the stored credential.
- The login lockout is respected: a rejected credential stops retries and surfaces honestly.
- Live view is observational only. It performs no automation and states no welfare conclusion.
- No real camera IP, hostname, MAC, or credential is committed; durable docs use placeholders.

## Evidence commands

Focused first, integrated gate at candidate boundaries:

- `node scripts/check-project-docs.js` and `npm run update:project-index` for tracker metadata.
- `npm run check:docs-size`, `npm run lint:md` for documentation.
- IR-01+ backend: `npm test` (100% coverage on `lib/**` + `routes/**`) with injected fakes;
  behavior-focused tests for login caching, lockout stop, TLS pin mismatch fail-closed, JPEG
  validation, credential-file hardening, and route authorization/bounds.
- IR-03 frontend: focused Vitest, `test:smoke`, `test:visual` (baselines), `check:bundle`,
  `check:design`, and mobile viewports at 320/390.
- Pre-merge: `npm run ci:all`.

## Non-goals

- No other camera brands; no cloud-only cameras.
- No change to FTP ingestion, timelapse generation, timeline history, or append-only media records.
- No diagnosis, automation, or control of the camera (no PTZ, no recording toggles).
- No public exposure of the camera or its credentials; no unauthenticated stream endpoint.
- No passkey/Auth v2 work.

## Related documents

- [`docs/features/live-camera.md`](../features/live-camera.md) — live view UI and security contract.
- [`docs/hardware/camera.md`](../hardware/camera.md) — file-based camera ingestion contract.
- [`docs/features/settings-and-demo.md`](../features/settings-and-demo.md) — Settings IA and capability gating.
- [`docs/projects/project-silly-eye.md`](project-silly-eye.md) — camera ingestion (FTP/SFTP), related but distinct.
- [`docs/projects/README.md`](README.md) — project index.

## Portfolio reconciliation (2026-10-02)

- **Status:** Complete.
- **Delivered scope:** Live camera view proxy with TLS certificate pinning, credential protection, Owner configuration, resolution selection (720p default), live monitor mode, and honest snapshot fallback (IR-00 through IR-03, IR-05 through IR-08).
- **Residual / closure scope:** Owner accepted project closure on 2026-10-02 following GitHub issue #748 closure on 2026-09-29; retained IR-04 pilot hardware verification was not performed and no new evidence was supplied (closure accepted without claiming test pass).
- **Next trigger:** Routine operational camera monitoring or user-initiated camera configuration changes.
