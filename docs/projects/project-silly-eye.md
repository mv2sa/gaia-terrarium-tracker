---
project: "Silly Eye"
description: "Guided, verified camera ingestion and health."
status: paused
availability: "unimplemented"
availability_note: "Guided camera transport, normalizer and sidecar are not implemented; existing watched-folder ingestion remains supported."
current: "Paused; SE-00 research complete; sidecar selection awaits real Reolink hardware bench testing."
next: "Awaiting owner-controlled Reolink FTPS/FTP hardware bench before sidecar selection."
updated: "2026-10-27"
---

# Project Silly Eye — Guided, Verified Camera Ingestion and Health

> **Availability reconciliation — 2026-10-27.** Guided ingestion remains unimplemented; the
> existing file-based ingestion and camera-status route remain. Current hardware/install guides
> now distinguish Reolink FTP/explicit FTPS from unsupported SFTP claims. References below to
> correcting those guides record the original research backlog; physical model/firmware transport
> qualification and sidecar selection remain pending, not established by this documentation edit.

## Current execution brief (2026-10-10)

**Status:** paused. **Authorized scope:** SE-00 desk research only, which confirmed supported Reolink
cameras/NVRs offer FTP and explicit FTPS but not SFTP. No product code, Compose profile, normalizer,
setup UI, or health API exists. **Holds:** sidecar selection and any Compose work until an
owner-controlled bench tests a real Reolink camera/NVR for explicit FTPS and LAN-only FTP plus
license, isolation, multi-architecture, passive-port, and credential-rotation evidence. **Next
allowed action:** await the owner-controlled Reolink hardware bench before selecting a sidecar.

- Actual decisions: ship one guided, verified Reolink path rather than a generic promise; prefer
  explicit FTPS with isolated LAN-only FTP as fallback and never claim Reolink SFTP; the sidecar
  writes only isolated per-source inboxes and a repository-owned normalizer is the sole writer to the
  canonical `TIMELAPSE_DIR/YYYY/MM/DD/` tree, reusing `lib/camera-filename.js`; the watched-folder/NAS
  path stays supported and Silly Eye is strictly additive.
- Contracts: [`docs/hardware/camera.md`](../hardware/camera.md) (its Reolink overstatement must be
  corrected in the eventual SE-00 milestone PR) and
  [`docs/troubleshooting/camera-uploads.md`](../troubleshooting/camera-uploads.md).
- Focused tests: none yet — no implementation. Do not select a sidecar from desk evidence alone.

Silly Eye is a subordinate project of [Project Amora 2.0](project-amora-2.md). It replaces the
"operator supplies and maintains FTP/SFTP infrastructure externally" contract with one polished,
verified Reolink ingestion path, while leaving every existing watched-folder/NAS installation
unchanged and supported.

## Current status and clean handoff

- **Research:** SE-00 desk research is complete. It confirmed that supported Reolink cameras/NVRs
  officially offer FTP and explicit FTPS, not SFTP.
- **Implementation:** No Silly Eye product code, Compose profile, normalizer, setup UI, or health
  API has been implemented.
- **Documentation:** The existing `docs/hardware/camera.md` overstatement remains to be corrected
  in the eventual SE-00 milestone PR; it must not be treated as current evidence.
- **Blocker:** Final SFTPGo-versus-vsftpd selection requires owner-controlled tests against a real
  supported Reolink camera/NVR for both explicit FTPS and LAN-only FTP, plus license, isolation,
  multi-architecture, passive-port, and credential-rotation evidence.
- **Resume rule:** Do not select a sidecar from desk evidence alone and do not create a Compose
  profile before the bench. The watched-folder/NAS path remains the supported fallback.

### Requirement changes from the original roadmap

| Initial framing | Current binding requirement |
| --- | --- |
| Make camera FTP setup generic and plug-and-play | Ship one guided, verified Reolink path rather than a generic promise covering untested brands/protocols. |
| Existing FTP/SFTP wording | Explicit FTPS is preferred where firmware supports it; isolated LAN-only FTP is the fallback; Reolink SFTP is never claimed. |
| Replace the local setup | Keep watched-folder/NAS ingestion unchanged and fully supported. Silly Eye is additive and opt-in. |
| Let the transport write final media | The sidecar writes only isolated per-source inboxes. A repository-owned normalizer is the sole writer to the canonical timelapse tree. |
| Consider camera storage together | Blue Whale owns raw-media backup/retention. Silly Eye contributes optional provenance and consumes storage/media status without blocking Blue Whale. |

## Problem and approach

Camera ingestion today is a **watched-folder contract only**:
[`docs/hardware/camera.md`](../hardware/camera.md) and
[`docs/troubleshooting/camera-uploads.md`](../troubleshooting/camera-uploads.md) require the
operator to independently stand up and maintain an FTP/SFTP/local-copy service that writes
`.jpg` frames into `TIMELAPSE_DIR/YYYY/MM/DD/`. There is no in-app setup flow, no verified
transport, no per-source health signal, and the hardware doc currently claims Reolink SFTP
support that Reolink does not officially provide.

This blocks the Amora 2.0 self-service LAN beta (Stage 4): a less-technical hobbyist cannot be
expected to hand-configure `vsftpd`, debug `CAMERA_PREFIX_REQUIRED`, or diagnose silent timestamp
drift from a shell prompt. Silly Eye's approach is to add **one owned, opt-in transport path**
with guided setup and explicit health, without weakening or replacing the existing contract:

1. Correct the official Reolink capability claim and evidence it against real supported models.
2. Select and isolate a minimal transport sidecar behind a license/security/multi-arch bench spike.
3. Add a repository-owned normalization worker that is the sole promoter of inbox files into the
   existing canonical `TIMELAPSE_DIR/YYYY/MM/DD/` tree, reusing `lib/camera-filename.js`
   classification rather than duplicating it.
4. Add guided setup and health UX so pairing, verification, and ongoing status are visible without
   a shell.
5. Integrate optional provenance with Blue Whale storage/media-backup status, without making Silly
   Eye a dependency of Blue Whale's migrator scope.

**Existing watched-folder/NAS installations remain unchanged and fully supported.** Silly Eye is
strictly additive and opt-in; disabling it returns an installation to today's contract with no
data loss.

## Official Reolink constraint

Reolink officially documents **FTP** and **explicit FTPS** on supported camera/NVR models. Reolink
does **not** officially document SFTP. Silly Eye's tracked scope is therefore:

- **Preferred:** explicit FTPS on models that support it, using the certificate/negotiation mode
  the camera firmware documents (not implicit FTPS, not a self-invented SFTP claim).
- **Fallback:** LAN-only, unencrypted FTP, scoped to the isolated transport sidecar and its narrow
  passive-port range, never exposed through Tailscale, WAN, or a public interface.
- **Not claimed:** Reolink SFTP. SFTP remains, at most, a possible future/admin protocol for a
  different actor (for example, a NAS or a keeper-run SFTP relay), never presented as the Reolink
  camera path.

This corrects the current [`docs/hardware/camera.md`](../hardware/camera.md) "Tested path" text,
which names FTP/SFTP together for Reolink; SE-00 must land the corrected, evidence-backed language
before any guided-setup copy ships.

## Current barriers and evidence

| Barrier | Evidence |
| --- | --- |
| Hardware doc overstates Reolink transport support | [`docs/hardware/camera.md`](../hardware/camera.md) "Tested path" names FTP/SFTP for Reolink; Reolink's own documented capability is FTP/explicit FTPS only |
| No in-app setup for camera transport | [`docs/install.md`](../install.md) "Optional capabilities / Camera" defers all setup to an externally run FTP/SFTP job |
| No per-source health signal | [`docs/troubleshooting/camera-uploads.md`](../troubleshooting/camera-uploads.md) troubleshooting is entirely manual: `systemctl status vsftpd`, log grepping, and manual catch-up triggers |
| Ambiguous multi-camera ownership is already a real failure mode | `CAMERA_PREFIX_REQUIRED` in [`docs/hardware/camera.md`](../hardware/camera.md) and `lib/camera-filename.js` fails closed today; a guided flow must not regress this |
| No timestamp/timezone verification step | Filename timestamp trust is unconditional today; clock-skew and timezone mismatches are diagnosed only by reading raw FTP logs |
| Raw camera media is unbounded growth outside backup scope | Referenced in the Amora 2.0 program plan; Blue Whale, not Silly Eye, owns raw-media backup and retention |

## Transport spike: SFTPGo versus minimal vsftpd

SE-00 must select one candidate and one fallback before any Compose profile is written. Compare:

| Dimension | SFTPGo Community | Minimal repository-owned/pinned vsftpd |
| --- | --- | --- |
| License | AGPL-3.0; require review of deployment, distribution, and any modification obligations without assuming unmodified use eliminates them | GPL-2.0; require review of image distribution and any repository-owned modifications |
| Protocol scope needed | Only FTP/FTPS for the Reolink path is in scope; SFTPGo's broader protocol surface (SFTP, WebDAV, S3 backends) is unused attack surface if adopted | Matches the narrow FTP/FTPS scope directly |
| Maintained multi-arch images | Verify current upstream amd64/arm64 image freshness and maintenance cadence as part of the spike | Verify a maintained, pinned, reproducible amd64/arm64 base as part of the spike |
| Non-root operation | Verify whether the image runs non-root or needs a tightly bounded root bootstrap step | Verify the same; vsftpd traditionally needs a narrow root step for port binding |
| Per-user/per-inbox confinement | Built-in virtual users; verify one-user-per-camera-inbox confinement is enforceable | Verify chroot-per-user confinement achieves the same isolation |
| Explicit FTPS + narrow passive range | Verify configuration surface supports this cleanly | Verify configuration surface supports this cleanly |
| No anonymous/open relay | Verify default configuration cannot be left open | Verify default configuration cannot be left open |
| Health/log interface | Verify a usable health/log surface for SE-04 integration | Verify a usable health/log surface for SE-04 integration |
| Credential rotation | Verify rotation does not require a full container rebuild | Verify rotation does not require a full container rebuild |
| Digest pinning and vulnerability review | Required for whichever candidate is selected | Required for whichever candidate is selected |
| Real supported-Reolink bench evidence | Required before selection is final | Required before selection is final |

SE-00's exit gate is a recorded decision with license, security, and real bench evidence — not a
default choice. SFTP support in either candidate is not evaluated as a Reolink-facing feature; it
remains, at most, a documented non-goal for this project.

## Architecture and ownership boundaries

```text
Reolink camera/NVR
  -> explicit FTPS (preferred) or LAN-only FTP (fallback)
  -> isolated transport sidecar: one user/inbox per camera source
  -> repository-owned normalization worker (sole promoter)
  -> canonical TIMELAPSE_DIR/YYYY/MM/DD/sourceId_timestamp.jpg
  -> existing ownership, catch-up, CV, reporting, and timelapse paths (unchanged)
```

- **Transport sidecar** owns only: receiving authenticated FTP/FTPS uploads into one inbox per
  camera source, and exposing a health/log interface. It never mounts `NOTES_DIR`, auth state,
  backup keys, or the final canonical media tree. It knows nothing about terrariums.
- **Normalization worker** (repository-owned, `lib/services/*` pattern, see
  [`docs/backend-architecture.md`](../backend-architecture.md)) owns: watching each inbox, validating
  and classifying files, resolving the timestamp/timezone/provenance contract below, deduplicating,
  quarantining conflicts, and atomically promoting accepted frames into the canonical tree using the
  existing `lib/camera-filename.js` classification. It is the **only** component that writes into
  `TIMELAPSE_DIR`.
- **Existing watched-folder/NAS path** is untouched. A camera or NAS job that already writes
  directly into `TIMELAPSE_DIR/YYYY/MM/DD/` continues to work exactly as documented in
  [`docs/hardware/camera.md`](../hardware/camera.md) whether or not Silly Eye is enabled.

## Source, ingestion, and data-integrity contracts

- Add optional logical camera-source metadata as portable, non-secret core metadata (alongside
  existing terrarium/registry data) without changing existing `camera_prefix` behavior or its
  `CAMERA_PREFIX_REQUIRED` fail-closed rule.
- One logical source id maps to one terrarium. Arbitrary numbers of terrariums and sources remain
  supported; Silly Eye never hard-codes a closed camera or terrarium list (see
  [`AGENTS.md`](../../AGENTS.md) non-negotiable contracts).
- Sidecar credentials and any certificates live in a **separate, mode-restricted operational
  secret root**, distinct from the portable source metadata above. That secret root is explicitly
  excluded from Blue Whale backup scope and from diagnostics bundles, mirroring how
  `NOTES_DIR/auth/` is already excluded per `lib/auth-data-protection.js`.
- Camera uploads land in a per-source inbox owned by the transport sidecar. The normalization
  worker only reads from inboxes it owns.
- The worker waits for stable/complete file writes, validates JPEG magic bytes and decodability,
  enforces size/dimension limits, and never promotes a partial or unreadable file.
- **Timestamp precedence**, in order: (1) a valid, plausible camera-filename timestamp; (2) the
  transport receipt timestamp when filename evidence is unavailable or implausible; (3) otherwise
  quarantine the file for keeper review rather than guessing.
- Pairing includes an explicit **timezone/clock-skew check** between the camera/app timezone and
  the received frame's evidence, surfaced in guided setup and ongoing health rather than silently
  trusted.
- Canonical output name is `sourceId_` plus a 14-digit `YYYYMMDDHHMMSS` timestamp plus `.jpg`,
  matching the existing filename-timestamp contract documented in
  [`docs/hardware/camera.md`](../hardware/camera.md).
- Every ingested file — original filename, receipt timestamp, transport, checksum, timestamp
  source, and outcome — is recorded in an **append-only daily ingestion ledger**, backed up
  alongside raw media. The ledger is additive metadata; it never rewrites or reinterprets existing
  `*-observations.jsonl` content (see the append-only contract in
  [`AGENTS.md`](../../AGENTS.md)).
- **Deduplication:** same source id, same timestamp, same checksum skips silently. Same source id
  and timestamp with a **different** checksum is a conflict: it is quarantined and surfaced, never
  silently overwritten.
- **Promotion** is temp-file-write plus atomic rename into the canonical tree, preserving intended
  mtime semantics, matching the atomic-write convention used elsewhere in the backend (registry,
  manifest, auth-bootstrap files).
- The worker reuses `lib/camera-filename.js` classification (`parseCameraFrameFilename`,
  `classifyCameraFrame`, ownership resolution) in the live inbox path, the catch-up path, and any
  backfill path — one implementation, per the single-source-of-truth rule in
  [`AGENTS.md`](../../AGENTS.md) and [`docs/backend-architecture.md`](../backend-architecture.md).

## Guided setup and health UX

Guided flow:

1. Choose the Reolink model/hardware version; the flow states whether that model supports explicit
   FTPS per the official capability matrix from SE-00.
2. Select explicit FTPS when supported, or explicitly acknowledge the LAN-only FTP fallback and its
   scope (no WAN exposure, no SFTP claim).
3. Create a logical camera source and generate its sidecar credentials; the flow never re-displays
   a previously generated secret in plaintext.
4. Show exactly the fields the keeper must enter on the camera (host, port, protocol, username,
   inbox path) without exposing unrelated secrets or other sources' credentials.
5. Wait for a real test upload from the camera; do not let the keeper "complete" setup on a
   simulated or skipped step.
6. Validate the test frame's timestamp source, timezone/clock-skew, JPEG integrity, source
   ownership, and duplicate policy, and show the specific failure category if any check fails.
7. Show the received preview image and let the keeper bind the source to a terrarium.
8. Confirm active health and the expected upload schedule before declaring setup complete.

Health is broken into distinct, separately surfaced categories so a single generic "camera error"
never hides the real cause:

- transport reachability;
- authentication failure;
- inbox receipt (files arriving);
- normalization outcome (files promoted, quarantined, or rejected);
- source-to-terrarium ownership;
- schedule-aware freshness (frames expected versus received);
- clock/timezone skew;
- storage pressure on the inbox/canonical volume.

Per the safety-language rules in [`docs/agent/review-planning-guide.md`](../agent/review-planning-guide.md)
and [`DESIGN.md`](../../DESIGN.md), health copy says camera instrumentation is
**available/unavailable**; it never implies animal safety, a diagnosis, or a "healthy" state. The
guided setup UI follows existing Settings/onboarding conventions: `.setup-check-row` /
`.setup-check-badge` status chips, tokenized spacing (`--space-*`), `renderEmptyState()` /
`renderErrorState()` for empty/error surfaces, and a single `.primary` CTA per step, per
[`DESIGN.md`](../../DESIGN.md).

## Milestone ledger

Each milestone is one small, independently reviewable PR.

| ID | Status | Milestone | Main surfaces | Depends on | Acceptance |
| --- | --- | --- | --- | --- | --- |
| SE-00 | Paused at bench gate | Reolink and sidecar spike | Tracker, corrected official support matrix, SFTPGo/vsftpd prototypes | None | One transport candidate and fallback selected, with recorded license, security, multi-arch, and real supported-Reolink bench evidence; [`docs/hardware/camera.md`](../hardware/camera.md) SFTP claim corrected |
| SE-01 | Planned | Extension and ownership characterization | `lib/camera-filename.js` and catch-up/backfill tests | SE-00 | `.jpg`/`.jpeg`/case behavior is characterized and consistent without changing existing frame-ownership results |
| SE-02 | Planned | Source schema and normalization worker | Camera-source service, inbox worker, provenance ledger, ownership classification reuse | SE-01 | Partial-write, duplicate, conflict, and timestamp-precedence cases fail safely and idempotently; existing watched-folder frames are unaffected |
| SE-03 | Planned | Isolated FTPS/FTP Compose profile | Sidecar image/config, secrets, networks, healthcheck | SE-00, SE-02 | No mount/path to auth, notes, or backup keys; Docker network MTU stays <=1280; passive FTP port range is narrow and documented |
| SE-04 | Planned | Active health and setup APIs | Setup service/routes/health checks, schedule/timezone integration | SE-02, SE-03 | Every health category above is independently reported; a test-frame lifecycle (pending/received/validated/promoted/quarantined) is covered by tests |
| SE-05 | Planned | Guided setup UI | Onboarding/setup feature modules, HTML partials, CSS, `/style-guide`, `DESIGN.md` | SE-04 | Guided flow works at phone/tablet/desktop without overflow; design gate and focused Vitest/smoke pass |
| SE-06 | Planned | Diagnostics and Blue Whale integration | Redaction rules, storage status, media-backup status, docs | SE-04, Blue Whale storage/media milestones | Sidecar credentials are absent from diagnostics bundles and Blue Whale backups; storage/media-backup states are linked and visible in health |
| SE-07 | Planned | Real Reolink acceptance and close | Private bench runbook/evidence, public sanitized compatibility table | SE-03, SE-04, SE-05, SE-06 | Supported-model explicit-FTPS and LAN-only-FTP paths both pass real bench evidence; watched-folder rollback remains fully intact |

## Dependency graph

| Milestone | Direct dependencies | External dependency |
| --- | --- | --- |
| SE-00 | None | None |
| SE-01 | SE-00 | None |
| SE-02 | SE-01 | None |
| SE-03 | SE-00, SE-02 | Amora 2.0 backend-composition and local-CI headroom land first, per [Project Amora 2.0](project-amora-2.md) |
| SE-04 | SE-02, SE-03 | None |
| SE-05 | SE-04 | Amora 2.0 HTML partial-assembly foundation, per [Project Amora 2.0](project-amora-2.md) |
| SE-06 | SE-04 | Blue Whale storage-dashboard and media-backup milestones, per [Project Blue Whale](project-blue-whale.md) |
| SE-07 | SE-03, SE-04, SE-05, SE-06 | Owner-controlled Reolink bench access (hard pause; no credentials or media committed) |

Silly Eye is a **Stage 4 (self-service LAN beta)** entry dependency for Amora 2.0, alongside Blue
Whale, Stargate, and Picasso Yoga. Raw-media backup and recovery for the canonical
`TIMELAPSE_DIR/YYYY/MM/DD/` tree is owned by Project Blue Whale and does not require Silly Eye;
when Silly Eye is present, its ingestion provenance ledger is included in Blue Whale's media
backup only as optional metadata. Silly Eye consumes Blue Whale's storage/media status (SE-06)
without blocking Blue Whale's migrator-stage scope.

## Persona review

Applying every lens from
[`docs/agent/review-planning-guide.md`](../agent/review-planning-guide.md):

- **🛠 Engineer** — the sidecar/worker split bounds blast radius: a compromised or misbehaving
  transport container cannot reach auth, notes, or backup keys. Idempotent, checksum-based
  deduplication and atomic promotion prevent partial or duplicate writes from corrupting the
  canonical media tree as ingestion volume grows across many camera sources.
- **🧭 UX designer** — guided setup replaces a shell-only troubleshooting runbook with a linear,
  verified flow (real test upload required, not skippable) and separates failure categories so a
  hobbyist is pointed at the actual problem (auth versus network versus clock skew) instead of a
  generic "camera offline" dead end.
- **🎨 Designer** — setup and health surfaces reuse existing `.setup-check-row`/badge, empty/error
  state, and single-primary-CTA conventions from `DESIGN.md` rather than inventing new patterns;
  no inline styles, no new ad hoc color use outside the existing accent semantics.
- **📊 Data scientist** — the append-only ingestion ledger and conflict-quarantine rule protect
  data integrity by construction: a checksum mismatch at the same timestamp is surfaced, never
  silently overwritten, and the ledger gives a durable audit trail as ingestion scales to many
  cameras and years of frames.
- **🦎 Biologist** — health and setup copy explicitly avoids implying animal-welfare status;
  camera instrumentation is described as available/unavailable, never as evidence the animal is
  safe, consistent with the existing safety-language rules.
- **🧑‍🔬 Zoologist** — supports both the multi-enclosure professional (arbitrary source-to-terrarium
  mapping, no hard-coded camera list) and the single-camera hobbyist (a guided flow that does not
  require reading FTP logs), directly reducing the setup workload this project targets.
- **📋 Product manager** — Silly Eye's value is specifically unblocking Stage 4 self-service
  installs; scope is deliberately narrowed to one polished Reolink path plus the existing
  watched-folder fallback rather than chasing broad camera-brand support before that value is
  proven (see follow-ups below).

## Security, privacy, and data-integrity summary

- **Security:** isolated sidecar network/mount boundary; non-root or tightly bounded bootstrap;
  per-source credential confinement; digest-pinned, vulnerability-reviewed base image; narrow
  passive FTP port range; explicit FTPS preferred over unencrypted FTP; credential rotation without
  full rebuild; no anonymous/open relay access.
- **Privacy:** sidecar credentials and certificates live in a mode-restricted operational secret
  root excluded from diagnostics bundles and Blue Whale backups; the public compatibility table in
  SE-07 is sanitized (no LAN IPs, hostnames, or credentials), matching the redaction rules already
  used in [`docs/troubleshooting/camera-uploads.md`](../troubleshooting/camera-uploads.md).
- **Data integrity:** single normalization-worker promoter, atomic temp-file-plus-rename writes,
  checksum-based dedup, fail-closed conflict quarantine, append-only ingestion ledger, and reuse of
  the existing `lib/camera-filename.js` ownership classification so live, catch-up, and backfill
  paths never diverge.
- **Animal welfare / language:** health and setup copy never claims animal safety, diagnosis, or a
  "healthy" state; it reports transport/ingestion instrumentation status only, per
  [`docs/agent/review-planning-guide.md`](../agent/review-planning-guide.md) and
  [`DESIGN.md`](../../DESIGN.md).

## Compose, mount, and network rules

- The transport sidecar is an **opt-in** Compose profile; a default install has it disabled and
  behaves exactly as documented today.
- The sidecar mounts only its own per-source inbox volume(s) and its operational secret root. It
  never mounts `NOTES_DIR`, `TIMELAPSE_DIR` directly, auth state, or backup keys.
  The normalization worker mounts the inboxes read-side and `TIMELAPSE_DIR` write-side; it is the
  only component with write access to the canonical media tree.
- The sidecar's transport and management endpoints are isolated from the app's browser-facing
  network. Frame handoff uses the scoped inbox volume; the normalization worker does not need to
  bridge the transport network into the app network.
- The Docker network MTU stays at **1280 or lower** everywhere Silly Eye traffic crosses, matching
  the existing `docker-compose.yml` `com.docker.network.driver.mtu` setting and the Tailscale
  constraint in [`AGENTS.md`](../../AGENTS.md); large frame transfers must not stall.
- Passive FTP port ranges are explicitly bounded and documented in the Compose profile; no wide
  open port range ships by default.
- Compose, `Dockerfile`, and package-manifest edits for Silly Eye are serialized through the Amora
  2.0 integration owner, per the shared-file ownership rules in the Amora 2.0 program tracker.

## Validation

- `npm test` plus focused Jest for camera-filename/ownership/catch-up and the new inbox-worker
  partial/duplicate/conflict/timestamp-precedence cases.
- `npm run test:coverage:js` for the new `lib/services/*` normalization/source modules (100%
  branch/function/line/statement threshold, per
  [`docs/backend-architecture.md`](../backend-architecture.md)).
- Compose configuration validation and mount/network isolation tests (no path from the sidecar to
  auth/notes/backup-key mounts; MTU asserted ≤1280).
- Frontend: focused Vitest, `npm run build:frontend`, `npm run check:design`, `npm run test:smoke`,
  and minimal canonical viewport checks for the guided setup UI, per
  [`docs/frontend-architecture.md`](../frontend-architecture.md).
- **Real supported-Reolink bench evidence** (SE-00 and SE-07) is run against owner-controlled
  hardware. No camera credentials, certificates, LAN identifiers, or captured media are committed
  to the repository or pasted into this tracker; bench evidence is recorded as sanitized pass/fail
  outcomes plus model/firmware identifiers only.
- Every milestone PR updates this tracker's milestone ledger and, when Stage 4 dependency status
  changes, the [Amora 2.0](project-amora-2.md) tracker.

## Rollback

The sidecar/profile is opt-in; disabling it leaves the established watched-folder contract fully
intact with no data loss. The normalization worker never rewrites existing media — it only adds
new files to the canonical tree. If a logical camera source's configuration is restored from
backup, it returns to a `needs re-pairing` state and must generate new local credentials before
resuming ingestion; it never restores a working secret from backup. Any milestone can be reverted
independently because SE-00 through SE-07 do not modify the existing watched-folder/NAS behavior.

## Risks

| Risk | Mitigation |
| --- | --- |
| Camera sidecar exposes credentials or becomes a network pivot | Isolated mount/network boundary, digest pinning, non-root operation, narrow passive port range, explicit-FTPS preference, credential redaction from backups/diagnostics |
| SFTPGo AGPL terms create unexpected repository-wide obligations | License review is a required SE-00 exit gate before any code depends on the candidate |
| Guided setup implies certification of camera or animal safety | Reuse existing safety-language rules; health copy is instrumentation-only, reviewed against `DESIGN.md` forbidden-phrase list |
| Timestamp/timezone trust regresses existing filename-contract behavior | SE-01 characterizes current behavior before SE-02 changes ownership/normalization logic; existing classification is reused, not reimplemented |
| Raw media growth from a new ingestion path fills disk | Storage-pressure health category (SE-04) and Blue Whale storage/media integration (SE-06); no silent deletion |
| Real Reolink hardware behaves differently from bench assumptions | SE-00 and SE-07 both require real supported-model bench evidence, not simulated FTP/FTPS traffic alone |
| Multi-camera ownership ambiguity regresses | Reuse of `lib/camera-filename.js` `CAMERA_PREFIX_REQUIRED` fail-closed behavior is a named SE-01/SE-02 acceptance criterion |

## High-need deferred follow-ups

| Follow-up | Trigger to revisit |
| --- | --- |
| Additional camera brands/protocols beyond Reolink FTP/FTPS | Reolink path is stable through SE-07 and real beta demand for other brands is measured |
| Reolink SFTP or other non-FTP/FTPS transports | Reolink publishes official SFTP support, or a different actor (NAS/keeper-run relay) needs it explicitly — never presented as a Reolink camera requirement |
| Cloud-only or proprietary-container-only camera support | Remains explicitly out of scope per the unsupported/risky list in [`docs/hardware/camera.md`](../hardware/camera.md) |

## Decision log

| ID | Status | Decision | Rationale |
| --- | --- | --- | --- |
| SE-D001 | Accepted | Support exactly one polished Reolink path: explicit FTPS where supported, LAN-only FTP fallback. | Matches Reolink's actual documented capability; avoids an unsupportable SFTP promise. |
| SE-D002 | Accepted | Never claim Reolink SFTP support. | Reolink does not officially document it; the existing hardware doc's claim must be corrected. |
| SE-D003 | Accepted | Keep the existing watched-folder/NAS contract fully supported and unchanged. | Protects current installations; Silly Eye is additive and opt-in, not a replacement. |
| SE-D004 | Accepted | Select the transport sidecar only after a license/security/multi-arch/bench spike (SE-00), comparing SFTPGo Community against a minimal repository-owned/pinned vsftpd image. | AGPL and broader protocol surface risk in SFTPGo must be weighed against vsftpd's narrower scope before either is adopted. |
| SE-D005 | Accepted | The transport sidecar never mounts `NOTES_DIR`, auth state, backup keys, or the final canonical media tree; only the normalization worker writes into `TIMELAPSE_DIR`. | Bounds blast radius of a compromised or misbehaving transport container. |
| SE-D006 | Accepted | Reuse `lib/camera-filename.js` classification in live, catch-up, and backfill paths rather than adding a second implementation. | Matches the single-source-of-truth rule and avoids behavior drift between ingestion paths. |
| SE-D007 | Accepted | Timestamp precedence is filename evidence, then transport receipt time, then quarantine — never a guess. | Protects data integrity for real animal/plant observation timing without silently fabricating provenance. |
| SE-D008 | Accepted | Deduplicate by source/timestamp/checksum; a same-timestamp checksum mismatch is a surfaced conflict, never a silent overwrite. | Prevents silent data loss or corruption when a camera or transport retries or double-delivers a frame. |
| SE-D009 | Accepted | Raw-media backup/recovery remains owned by Project Blue Whale; Silly Eye integrates only optional provenance metadata. | Keeps one owner for backup/retention while letting Silly Eye ship independently of Blue Whale's migrator stage. |
| SE-D010 | Accepted | Health status copy is instrumentation-only and never implies animal safety or a diagnosis. | Matches the repository's existing safety-language and animal-welfare-first rules. |
| SE-D011 | Pending owner evidence | Do not choose SFTPGo or vsftpd until a real supported Reolink bench proves explicit FTPS and LAN-only FTP behavior. | Simulation cannot establish firmware compatibility, certificate behavior, passive-port handling, or the actual setup burden for a hobbyist. |

## Session log

- Created this tracker from the approved Amora 2.0 planning session, capturing the Silly Eye
  scope, transport spike design, ingestion/data-integrity contracts, guided setup/health UX,
  SE-00–SE-07 milestone ledger, dependencies, and risk/decision/follow-up records.
- 2026-07-15: completed desk research and paused SE-00 at the explicit owner-controlled Reolink
  bench gate. No sidecar selection or implementation was made.

## Portfolio reconciliation (2026-10-02)

- **Status:** Paused.
- **Delivered scope:** SE-00 desk research completed (confirmed Reolink officially documents FTP and explicit FTPS, not SFTP; contracts and sidecar criteria defined). Watched-folder ingestion remains the active, fully supported production path.
- **Deferred / paused scope:** SE-00 sidecar selection and SE-01 through SE-07 implementation remain paused awaiting physical bench testing against supported Reolink hardware.
- **Next trigger:** Owner-conducted physical camera hardware bench testing for FTPS/FTP behavior.
