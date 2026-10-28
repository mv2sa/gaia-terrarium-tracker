---
project: "Amora 2.0"
description: "Staged closed-beta readiness for less-technical hobbyists."
status: paused
availability: "partial"
availability_note: "Auth/passkey staging and internal release tooling exist; participant installer/distribution and later beta stages remain planned."
current: "A2-00–A2-11 merged; internal dual-GHCR releases active; passkey/auth staging merged; participant distribution and release stages paused."
next: "Paused awaiting owner authorization for passkey activation, hosted demo deployment (Stage 1), or signed participant release distribution."
updated: "2026-10-27"
---

# Project Amora 2.0 - Execution Tracker

## Current execution brief (2026-10-10)

**Status:** paused. **Authorized scope:** A2-00 through A2-11 merged; internal dual-GHCR image
publication and homelab deployment owner-approved and active since 2026-08-17 for recurring
application releases; passkey/auth staging merged. **Holds:** participant and signed release
distribution (A2-12.5–8 Cosign keys/signing/verifier, A2-13 installer, participant bundle sharing,
hosted demo Stage 1, external invites) and passkey activation. **Next allowed action:** await owner
authorization for passkey activation, hosted demo deployment (Stage 1), or signed participant
release distribution.

- Actual decisions: the release sequence is fixed — invite-gated hosted Arcadia demo, supervised
  fresh-install LAN beta, existing-data migrator beta, then self-service LAN beta. Feature detail
  stays in each subordinate tracker; this tracker owns only cross-project gates and evidence.
- Contracts: [Blue Whale](project-blue-whale.md), [Stargate](project-stargate.md),
  [Silly Eye](project-silly-eye.md), [Mugshot](project-mugshot.md),
  [Picasso Yoga](project-picasso-yoga.md).
- Focused tests: `npm run ci:all` for any release candidate; auth/passkey behavior by
  `npx jest tests/auth-v2-*.test.js tests/routes-passkey*.test.js --coverage=false --runInBand`.

Amora 2.0 is the integration program for moving Terrarium Tracker from a technically supervised
homelab product toward a staged closed beta for less-technical hobbyists. It does not replace the
completed [Project Amora](project-amora.md). The original project established Local Auth, setup
validation, backup/restore, diagnostics, onboarding, and Demo Mode. Amora 2.0 starts from that
foundation and coordinates the remaining trust, installation, recovery, camera, and responsive-UX
work.

The release sequence is fixed:

1. invite-gated hosted Arcadia demo;
2. supervised fresh-install LAN beta;
3. existing-data migrator beta;
4. self-service LAN beta.

This tracker is the program source of truth for critical dependencies, stage gates, cross-project
decisions, integration evidence, and close-out. Feature implementation details belong in the
canonical subordinate trackers.

## Current status

*(Historical snapshot: The text below records the 2026-07-16 Wave 2 handoff state. Internal
dual-GHCR image publication and homelab deployment have been owner-approved and active since
2026-08-17 for recurring application releases. Participant and signed release distribution —
including A2-12.5–8 Cosign keys/signing/verifier, A2-13 installer, participant bundle sharing,
hosted demo deployment Stage 1, and external invites — remain paused awaiting explicit authorization.
See [Portfolio reconciliation](#portfolio-reconciliation-2026-10-02) below for current state).*

- **Phase:** Wave 2 merge train contracted after Blue Whale BW-00/BW-01/BW-02, release
  preparation, diagnostics ring/bundle, beta privacy-consent foundation, and its shared execution
  gate/UI.
- **Merged foundation:** A2-00 through A2-04, Blue Whale BW-00/BW-01/BW-02, release design, A2-11.1,
  A2-11.2, A2-11.3, and A2-11.4 are merged through PRs #207 through #219. The repository has
  canonical project trackers, backend composition headroom, generated HTML partials, complete
  local-CI/budget-mode workflow, a frozen v1 backup contract, bounded redacted diagnostics capture
  and downloads, versioned consent protected from export/restore, one foreground/scheduled/
  catch-up AI execution gate with a viewport-safe review dialog, and immutable file-backed export
  staging that validates opened source descriptors remain under `NOTES_DIR` and closes streams on
  failed writes. Blue Whale now also has disk-backed upload-once restore jobs that bind preview
  and one explicit confirmation to immutable staged bytes, with durable lock/journal recovery and
  TTL cleanup. A2-04 also provides power-loss-durable marker-first setup-token recovery, session
  revocation, token rotation, fail-closed replay, and truthful cleanup-pending handling.
- **Release preparation:** #216 merged as `9881cf7` after its final exact-SHA local CI and
  no-cache native ARM64 runtime/isolated offline Compose proof at `2f950fd`. It provides the
  pre-auth privacy-safe version route, configured-port health check, fail-closed Compose policy
  tuples, and private non-root backup staging directories; the bound Mind Eye evidence chain is
  refreshed. The unsafe private-attestation design in #217 is closed as superseded. Its
  replacement merged serially: A2-12.3a (#223, `cb9c980`) provides a git-tracked release
  reservation ledger and fail-closed identity guard; A2-12.3b (#224, `545c2a7`) provides pure
  parity primitives; and A2-12.3c (#225, `3cf6c83`) provides a manual non-publishing
  multi-architecture OCI dry run. Registry tags remain convenience checks; BuildKit
  SBOM/provenance is evidence only.
- **Release design:** The merged design defines a safe target architecture only. Release implementation,
  signing-key creation/storage, actual image publication, bundle sharing, deployment, and
  coordinated runtime restart remain paused.
- **Immediate next decision:** Release preparation is complete and the merge train is contracted.
  Select one separately authorized project lane. BW-03 selective manifest v2 is eligible to
  start but remains unapproved; actual publication, signing, participant delivery, deployment,
  and runtime restart remain paused.
- **Current release posture:** The repository supports a supervised homelab installation and a
  complete deterministic Arcadia demo, but no Amora 2.0 release stage has exited and no external
  cohort has started.

## Fresh-context handoff snapshot (2026-07-16)

This section is deliberately operational. A new agent must be able to resume from repository and
GitHub state without the planning session, session memory, or an ephemeral `plan.md`.

### State authority

1. `master` through PR #226 is the only merged product state. #226 records this durable
   release-preparation handoff.
2. #217 is closed as superseded; its unsupported private-attestation design must not be rebased,
   retargeted, or merged.
3. A2-11.4 and BW-02 have merged as #219 and #220 after their serial parent rebases. Preserve
   their historical worktrees until unrelated work is coordinated; do not reset or delete them as
   merge cleanup.
4. This tracker and the subordinate trackers are the durable plan. Branch-local supporting
   documents remain owned by their feature PRs until those PRs merge.

### Release preparation dependency graph

The root merge train is contracted: all approved release-preparation slices are merged and no
Amora 2.0 release PR remains open. Pull-request Actions remain disabled in budget mode, so any
future owner-authorized work requires complete local CI on its final SHA before merge.

| Stack | PR | Tip | Base | State |
| --- | --- | --- | --- | --- |
| Blue Whale root | #208 BW-00 | `3585248` | `master` | Merged |
| Blue Whale child | #215 BW-01 | this merged PR | `master` | Merged |
| Blue Whale child | #220 BW-02 | this merged PR | `master` | Merged |
| Release root | #209 A2-12/A2-13 design | this merged PR | `master` | Merged |
| Release child 1 | #213 A2-12.1 | this merged PR | `master` | Merged |
| Release child 2 | #216 A2-12.2 | `9881cf7` | `master` | Merged |
| Release child 3 (legacy) | #217 A2-12.3 | `08b78e5` | merged #216 | Closed as superseded: unavailable private-attestation assumptions |
| Release replacement 1 | #223 A2-12.3a | `cb9c980` | `master` | Merged |
| Release replacement 2 | #224 A2-12.3b | `545c2a7` | `master` | Merged |
| Release replacement 3 | #225 A2-12.3c | `3cf6c83` | `master` | Merged |
| Diagnostics root | #210 A2-11.1 | this merged PR | `master` | Merged |
| Diagnostics child 1 | #212 A2-11.2 | `f6e2600` | `master` | Merged |
| Diagnostics child 2 | #214 A2-11.3 | this merged PR | `master` | Merged |
| Diagnostics child 3 | #219 A2-11.4 | this merged PR | `master` | Merged |
| Recovery root | #211 A2-04 | this merged PR | `master` | Merged |

### Published dependent milestones

| PR | What exists | Remaining gate |
| --- | --- | --- |
| #219 A2-11.4 | Shared AI execution policy, versioned consent routes, Settings/onboarding UI, Demo isolation, structured bounded dialog, and mobile-landscape evidence | Merged after final-SHA local CI and specialist review |
| #220 BW-02 | Disk-backed upload-once restore jobs, immutable upload hash, mandatory preview, one confirmation, private staging, durable checkpoints, locks, restart recovery, and cleanup ownership | Merged after final-SHA local CI and integration/security review |
| #211 A2-04 | Power-loss-durable marker-first setup-token recovery, session revocation, token rotation, fail-closed replay, and truthful cleanup-pending handling | Merged after final-SHA local CI and authentication/security review |
| #223 A2-12.3a | Git-tracked append-only release identity ledger and fail-closed reservation guard | Merged after final-SHA local CI and security review |
| #224 A2-12.3b | Shared release workflow/local parsing and command parity primitives | Merged after final-SHA local CI and correctness review |
| #225 A2-12.3c | Manual read-only non-publishing multi-architecture OCI dry run and blocking parity guard | Merged after final-SHA local CI and correctness/security review |

### Branch-local supporting documents

| Document | Current owner | Handoff rule |
| --- | --- | --- |
| `docs/release-distribution.md` | `master` | Retain the no-publication, no-signing, and no-delivery hard pauses until separately authorized |
| `docs/beta-privacy-notice.md` | PR #214 | Keep runtime copy/version synchronized when A2-11.4 changes notice behavior |
| `docs/backup-restore-semantics.md` | `master`, #215, and #220 | Preserve the merged v1 contract and BW-02 semantics while rebasing |
| `DESIGN.md` consent UI changes | #219 | Preserve the completed viewport evidence while rebasing |

### Required continuation order

1. Keep actual registry publication, tag creation, signing-key selection/generation, signing,
   participant bundle delivery, deployment, and coordinated runtime restart paused until
   separately owner-authorized.
2. Do not reopen, rebase, retarget, or merge the old #217 branch; it is permanently superseded by
   #223, #224, and #225.
3. The release-preparation merge train is contracted. Select one next feature lane only through
   its canonical tracker and a separately authorized scope decision. BW-03 is eligible, but its
   selective-manifest scope has not been authorized.

No real GHCR push, signing-key generation, participant bundle sharing, managed deployment,
external invite, Reolink bench, or coordinated product-server restart has occurred.

## Canonical subordinate projects

| Project | Ownership | Program role | Amora 2.0 blocking posture |
| --- | --- | --- | --- |
| [Silly Eye](project-silly-eye.md) | Verified Reolink ingestion, pairing, normalization, and health | Removes the largest supported-camera onboarding barrier | Blocks self-service camera readiness |
| [Blue Whale](project-blue-whale.md) | Backup, storage lifecycle, and data/disaster recovery | Makes large, selective, recoverable migration credible | Blocks migrator readiness |
| [Stargate](project-stargate.md) | SMTP delivery, verification, invitation messages, and account recovery | Supplies account email on top of Amora-owned Auth v2 invitation objects | Blocks hosted invites and self-service recovery |
| [Mugshot](project-mugshot.md) | Uploaded terrarium icon images | Personalization and polish | Linked but non-blocking |
| [Picasso Yoga](project-picasso-yoga.md) | Site-wide fluid layout, accessibility, and viewport regression | Final responsive/a11y readiness audit after release-blocking UI lands | Blocks self-service readiness |

Project Arcadia remains the hosted-demo product scenario and deterministic full-stack/browser test:
[Project Arcadia](project-arcadia.md).

## Program ownership

Amora 2.0 owns the cross-project contracts that cannot safely be distributed:

- release-stage definitions and exit evidence;
- backend composition and HTML source headroom;
- complete local CI and temporary Actions-budget workflow posture;
- interim setup-token recovery;
- Auth v2 storage, migration, roles, authorization, passkeys, invitation objects/lifecycle, and
  audit;
- diagnostics log capture and beta privacy/consent;
- signed private release artifacts;
- non-root install, update, rollback, health, and versioning;
- hosted-demo platform selection and integration;
- shared composition roots, dependency manifests, Compose, and project index;
- final integration, participant evidence, and close-out.

Blue Whale owns data/disaster recovery and storage. Stargate owns account email transport and
recovery delivery after the Auth v2 boundary exists.

## Non-negotiable program decisions

### Product posture

| Decision | Direction |
| --- | --- |
| Installed product network | LAN-only; no direct public-exposure promise |
| Hosted product | Invite-gated Arcadia deployment for easy sharing |
| Anonymous hosted demo | Deferred until abuse, isolation, reset, cost, privacy, and legal gates pass |
| Sensors | Advanced/optional; clear setup tiers instead of a plug-and-play requirement |
| Notifications | Dashboard-only monitoring during beta; no outbound welfare-alert promise |
| Analytics | No silent analytics; explicit diagnostics/feedback and structured interviews |
| External beta notice | Plain-language privacy/data-flow notice and versioned consent |
| Formal review | Legal/veterinary review required before public expansion, not before the small invite-only cohort |

### Authentication

| Decision | Direction |
| --- | --- |
| Interim recovery | Implement real setup-token password reset before Auth v2 |
| Auth v2 | Better Auth remains the leading dependency behind an ESM boundary |
| Passwords | Remain supported |
| Passkeys | Optional on HTTPS or localhost; plain-HTTP LAN remains password-first |
| Roles | Owner, Keeper, and constrained Demo |
| Hosted/additional users | Invitation and email verification required |
| First LAN Owner | May remain usable without SMTP and visibly unverified |
| Break-glass recovery | Setup-token recovery remains available locally after Auth v2 |
| Audit | Sanitized, bounded by 90 days or 10 MB, Owner-exportable |

### Distribution and operations

| Decision | Direction |
| --- | --- |
| Supported hosts | Linux x86_64 and arm64 with Docker/Compose |
| Runtime image | Non-root by default |
| Internal image store | Private GHCR with immutable digest references and write-once version policy |
| Beta delivery | RAR-authenticated signed per-architecture Docker bundles |
| Bundle contents | Image archive, static verifier, installer, Compose/config, manifest, signatures, and instructions |
| Installer | Verified local installer after two-channel first-use enrollment; no blind `curl \| sh` |
| Docker Desktop | Compatible-with-caveats follow-up, not first-class beta scope |
| Development installs | Source builds remain supported for development |
| Runtime restart | `docker compose down --remove-orphans`, rebuild/load/pull, fresh start; never delete data |

### Delivery workflow

- Every PR uses a fresh clean worktree from current `master`.
- Stacked branches are reserved for explicit dependencies.
- One integration owner controls shared contracts and composition roots.
- Full validation runs locally before review.
- Pull-request Actions become manual during budget mode; complete CI remains automatic on
  `master`.
- Every PR receives a seven-persona self-review before external review.
- Security-sensitive changes receive a specialist security review.
- Autopilot may open PRs but does not auto-merge them.
- Each milestone updates the owning tracker; stage/dependency changes also update this tracker.

## Requirements refined during Wave 2

These are binding refinements of the original roadmap, not optional implementation details.

| Area | Refined requirement |
| --- | --- |
| Recovery | A2-04 uses a validated marker-first transaction. Malformed markers and missing users fail closed. A committed reset with marker-cleanup failure reports success with cleanup pending instead of a false reset failure. |
| Diagnostics | One 500-event/512-KiB in-memory ring redacts before retention. Demo or unknown request scope never enters the process-global ring. Bundles are explicit authenticated downloads, defense-in-depth redacted, single-flight, and no-egress. |
| Privacy consent | Consent is separate from safety acceptance, versioned, withdrawable, re-consentable, history-bounded, and excluded from restore. A2-11.4 must gate foreground and automated AI through one shared policy seam. |
| Distribution | Internal delivery is digest-addressed private GHCR; participant delivery is a RAR-authenticated signed per-architecture Docker archive, not a claimed OCI-registry digest. Offline signing stays local on the current private-repository plan. |
| Runtime modes | Compose has three fail-closed policy tuples: root-compatible source development, digest-pulled internal runtime, and signed local-tag offline runtime with pulling disabled. |
| Backup/restore | Large-file work is split into immutable file-backed export staging (BW-01) and upload-once restore staging (BW-02). Selective manifest v2, encryption, schedules, storage UI, BW-07 server-authority migration/recovery, and raw-media recovery remain later milestones. |
| Camera | The supported Reolink path is explicit FTPS where available, with LAN-only FTP fallback. Reolink SFTP is not claimed. Sidecar selection requires real owner-controlled bench evidence. |
| Email | Stargate is provider-neutral Nodemailer/SMTP first. A packaged MTA is optional, disabled by default, and may be rejected; it is not a mandatory always-on mail server. |
| Responsive UI | Every feature UI must prove no clipped actions or unreachable content before merge. Long informed-consent dialogs require a bounded scrolling pattern and structured headings; Picasso Yoga cannot be used to defer a current blocker. |
| Validation | PR Actions remain manual during budget mode. Final-SHA local CI, self-review, specialist review where applicable, and automatic post-merge `master` CI are the evidence chain. |

## Current-state findings

### Structural constraints

- `server.js` and `lib/server-route-wiring.js` are both effectively at the repository's 1,200-line
  hard cap. New route/composition work requires extraction first.
- `public/index.html` is grandfathered at 1,514 lines. Feature UI requires a generated,
  source-partial HTML workflow rather than further growth.
- `public/app/features/terrarium-manager/index.js` is close to the 800-line soft cap and must not
  absorb Mugshot rendering logic.

### Product gaps

- Local Auth has no supported recovery once an account exists, although current setup copy says
  setup-token recovery remains available.
- Auth v2, roles, invitations, passkeys, and email recovery are documented but not implemented.
- SMTP validation exists, but there is no mail transport.
- Arcadia is repository-complete but has not been deployed to a managed host.
- The default install still assumes a checkout, environment editing, source build, and container
  token retrieval.
- Existing local hooks do not reproduce every blocking workflow command in one invocation.
- Backup/restore is memory-buffered, capped around 512 MB, and lacks terrarium/category selection.
- Sensor history remains Pi-authoritative; the reviewed BW-07 server-authority migration/recovery
  train is not implemented.
- Camera ingestion depends on an externally maintained watched-folder upload service.
- Official Reolink support is FTP or explicit FTPS on supported models, not SFTP.
- Responsive breakpoints and visual viewport coverage are not yet a coherent site-wide contract.

## Critical dependency graph

```text
A2-00 planning trackers
  |
  +--> A2-01 backend headroom
  +--> A2-02 HTML partial assembly
  +--> A2-03 complete local CI / Actions budget mode
          |
          +--> A2-04 interim setup-token recovery
          |       |
          |       +--> A2-05 Auth v2 ESM/Docker
          |               |
          |               +--> A2-06 storage/migration
          |                       |
          |                       +--> A2-07 authorization
          |                               |
          |                               +--> A2-08 invitation objects
          |                               +--> A2-10 bounded audit
          |                       |
          |                       +--> A2-09 secure-context passkeys
          |
          +--> A2-11 diagnostics/privacy/consent
          +--> A2-12 signed release pipeline
                  |
                  +--> A2-13 installer/update/rollback

Auth v2 + Stargate + A2-11 + A2-14 host selection
  --> A2-15 invite-gated hosted Arcadia
  --> Stage 1

A2-13 + recovery + diagnostics
  --> A2-16 supervised LAN checkpoint
  --> Stage 2

Blue Whale
  --> A2-17 migrator checkpoint
  --> Stage 3

Silly Eye + Blue Whale + Stargate/Auth v2 + installer + Picasso Yoga
  --> A2-18 self-service checkpoint
  --> Stage 4 / Amora 2.0 close
```

Mugshot does not appear on the critical path. Blue Whale raw-media recovery targets the existing
canonical camera tree and does not wait for Silly Eye.

## Release-stage gates

### Stage 0 - Program foundation

**Entry:** Planning approval.

**Exit criteria:**

- all six trackers and generated project index are merged;
- backend composition roots are below the 800-line soft target;
- HTML source partials and generated-shell drift gate are active;
- one complete local-CI command matches the repository workflow;
- Actions budget mode and automatic-PR-CI restoration are documented;
- setup-token recovery is real, rate-limited, session-revoking, token-rotating, and audited.

### Stage 1 - Invite-gated hosted Arcadia demo

**Entry criteria:**

- Auth v2 storage/migration and Owner/Keeper/Demo authorization are active;
- invite objects exist;
- Stargate verification/invitation/recovery delivery is active;
- passkeys are available on hosted HTTPS but remain optional;
- privacy/data-flow consent and bounded redacted diagnostics are active;
- one managed host has been selected through evidence.

**Exit criteria:**

- HTTPS and secure cookies are active;
- there is no public signup;
- invite and auth paths are rate-limited;
- Arcadia workspaces are per-session, bounded, resettable, and cleaned on logout/expiry;
- synthetic demo data/analysis makes no live Pi, camera, or LLM calls;
- SMTP is the only permitted isolated auth-system egress;
- no real records, photos, provider keys, homelab paths, or credentials are deployed;
- host-side budget alerts and bounded operating cost are proven.

### Stage 2 - Supervised fresh-install LAN beta

**Entry criteria:**

- signed private x86_64 and arm64 bundles exist;
- the installer prepares non-root bind-mount ownership;
- recovery and diagnostics are usable;
- sensors and dashboard-only monitoring limitations are explicit.

**Exit criteria:**

- both supported architectures complete supervised clean installs;
- first login, first terrarium, Demo Mode, backup choice, clean restart, update, and rollback pass;
- bind-mounted data is unchanged across update/rollback;
- support evidence is captured only through explicit diagnostics and interviews.

### Stage 3 - Existing-data migrator beta

**Entry criteria:**

- Blue Whale portable backup, encrypted ZIP, file-backed restore jobs, local/NAS scheduling,
  storage status, BW-07 server-authority migration through Gate3c and recovery through Gate6b,
  raw-media recovery, and first-run restore are complete. Current behavior remains Pi-authoritative
  until PR4; Stage 3 cannot claim authority migration or pruning before those gates.

**Exit criteria:**

- v1 and v2 archives restore through the same safe reader;
- selective restore preserves append-only records and unrelated content;
- encrypted/unencrypted drills work independently of the source install;
- server-authoritative history restores and replays idempotently while preserving
  producer/generation/sequence lineage, raw/calibrated
  values, revisions, and typed heater/gap events; v1 JSONL remains readable forever;
- raw media restores to scratch and verifies before keeper-controlled merge;
- restart, disk-full, conflict, wrong-key, and interrupted apply fail visibly and safely.

### Stage 4 - Self-service LAN beta

**Entry criteria:**

- installer/update/rollback has supervised evidence;
- Silly Eye's supported Reolink FTPS/FTP path is accepted;
- Blue Whale and Stargate are complete for required scope;
- Picasso Yoga has completed the full-site pass and user audit;
- canonical visual and selected accessibility gates are blocking.

**Exit criteria:**

- a less-technical participant completes a clean LAN install and supported-camera setup without
  maintainer intervention;
- no supported flow requires a checkout, source build, raw environment editing, or container shell;
- account recovery, rollback, and recovery-key use have evidence;
- product limitations remain explicit;
- all stage evidence and high-need deferrals are current.

## Milestone ledger

| ID | Milestone | Dependency | Acceptance evidence | Status |
| --- | --- | --- | --- | --- |
| A2-00 | Planning-only trackers | None | Six trackers, generated index, docs gates, plan review | Complete - PR #203 |
| A2-01 | Backend composition headroom | A2-00 | Composition roots <800 lines; module-load and behavior parity | Complete - PR #205 |
| A2-02 | HTML partial assembly | A2-00 | Deterministic generated shell, drift test, source size gates | Complete - PR #206 |
| A2-03 | Complete local CI and budget mode | A2-01, A2-02 | Full local workflow parity; complete CI retained on `master` | Complete - PR #207 |
| A2-04 | Interim setup-token recovery | A2-01, A2-03 | Rate limit, session revocation, token rotation, power-loss-durable partial-failure recovery | Complete - PR #211 |
| A2-05 | Auth v2 ESM/Docker spike | A2-04 | Exact `AUTH_V2_ENABLED='1'` gate, pre-JSON `/api/auth-v2/ok` probe, sanitized fail-closed 405/503 responses, required explicit `BETTER_AUTH_SECRET` (≥32 bytes) and `BETTER_AUTH_BASE_URL`, adapter config errors mapped to 503, Docker deps-stage build essentials, hardened Better Auth telemetry, no-cache Docker Buildx runtime builds separately proven on linux/amd64 and linux/arm64, each runtime opening/querying/closing better-sqlite3 `:memory:` as UID:GID 10001:10001; final exact-SHA full `npm run ci:all` passed at `6cc3a88`; no actual Auth v2 cutover, database, or migration claimed | Complete - PR #229 |
| A2-06 | Auth v2 storage and migration | A2-05 | Lazy persistent DB init only on `AUTH_V2_ENABLED=1` + GET/HEAD readiness probe, secure auth dir/DB handling (symlink/nonregular rejection, 0700/0600, SQLite FK + bounded busy timeout, idempotent init), Better Auth programmatic migration + required schema validation, app-owned legacy import staging with source fingerprint/provenance, deterministic no-op, conflict/malformed rollback, no local-auth.json rewrite, migration blocked with explicit code; restore-apply asserts auth paths before writes; backup/restore/diagnostic protection tests for auth.db and sidecars | Complete - PR #230 |
| A2-07 | Roles and centralized authorization | A2-06 | Owner/Keeper/Demo capability matrix; centralized route policy table; authorization gate wired in middleware chain; dynamic restore-job coverage; comprehensive route inventory and focused unit/gate/server integration tests | Complete - PR #236 |
| A2-08 | Invitation account objects | A2-07 | Single-use, expiring, role-bound invite lifecycle | Complete - PR #249 |
| A2-09 | Optional secure-context passkeys | A2-06 | HTTPS/localhost success; plain-HTTP LAN capability messaging | In progress — A2-09.1 eligibility + A2-09.2 plugin/schema + A2-09.3a registration proxy + A2-09.3b enrollment UI merged; A2-09.3c sign-in backend staging step 1 + A2-09.3d frontend affordance (staging step 2) implemented behind default-off `AUTH_V2_PASSKEY_SIGNIN`; owner-authorized production activation (staging step 3) pending explicit authorization |
| A2-10 | Bounded audit log | A2-07 | Sanitized records, 90-day/10-MB rotation, Owner export | Complete - branch `omos/a2-10-restart` |
| A2-11 | Diagnostics and beta consent | A2-01, A2-03 | Redacted ring, explicit download, versioned consent, no analytics | Complete - PR #219 |
| A2-12 | Signed private release pipeline | A2-03 | Release identity reservation, non-publishing multi-arch build evidence, and future verified bundle trust | Release preparation complete (PR #225); internal dual-GHCR publication active since 2026-08-17; signing and participant bundle distribution paused |
| A2-13 | Non-root installer/update/rollback | A2-12 | Both architectures preserve data and support rollback | Design complete - PR #209; implementation paused |
| A2-14 | Hosted-demo platform spike | A2-00 | Fly.io/Render/Railway evidence and selected host | Planned |
| A2-15 | Invite-gated Arcadia deployment | A2-08, A2-09, A2-10, A2-11, A2-14, Stargate | Stage 1 evidence | Planned |
| A2-16 | Supervised LAN checkpoint | A2-04, A2-11, A2-13 | Stage 2 evidence | Planned |
| A2-17 | Migrator checkpoint | Blue Whale | Stage 3 evidence | Planned |
| A2-18 | Self-service checkpoint and close | A2-16, A2-17, Silly Eye, Stargate, Picasso Yoga | Stage 4 evidence and tracker close-out | Planned |

## Interim setup-token recovery contract

The current setup token becomes a real local break-glass recovery credential. Recovery must:

- require the host-held token, owner identifier, new password, and confirmation;
- use strict global and identifier-keyed rate limits;
- avoid useful account-enumeration responses;
- apply the same password policy as setup;
- revoke every active owner session;
- rotate the setup token atomically and preserve mode `0600`;
- never return or log the new token;
- record sanitized audit metadata only;
- use a transaction marker or ordered recovery protocol so a crash cannot silently strand the
  install between auth-state and token changes;
- fail closed on a malformed marker or missing target user rather than rotating credentials from
  an incomplete transaction;
- distinguish committed recovery from marker-cleanup failure so the keeper receives an honest
  success-with-cleanup-pending state;
- survive the Auth v2 migration as the local fallback.

## Auth v2 integration contract

- Keep the interim system behind a rollback flag until migration, authorization, invitation
  objects/lifecycle, applicable passkeys, verification, and recovery are proven.
- Mount Better Auth's ESM handler before JSON parsing without bypassing origin/mutation protection.
- Store SQLite state under `NOTES_DIR/auth/auth.db`.
- Use programmatic, idempotent schema migration.
- Prove the existing scrypt record through a custom verifier and rehash-on-success bridge before
  migration.
- Password login remains available.
- Passkeys are optional only on HTTPS or localhost. Plain-HTTP LAN shows a capability explanation,
  not a broken control.
- Centralize role capabilities; do not scatter string comparisons through routes.
- Owner manages users, system configuration, and destructive actions.
- Keeper manages terrarium records and review workflows.
- Demo remains constrained by Arcadia session policy.
- Keep setup-token policy, invitation policy, and audit app-owned.
- Explicitly revoke sessions after password reset.
- Combine account/identifier rate limits with trusted-proxy-aware IP controls.

## Diagnostics and beta-consent contract

- Construct one process-wide diagnostics ring, retained only in memory and bounded independently
  at 500 events and 512 KiB of redacted message bytes.
- Bound formatting before allocation: redact bounded values before truncation, and omit oversized
  values rather than retaining raw fragments. A redaction or timestamp failure must never retain
  raw input or break the request path.
- Preserve console-style variadic calls and underlying behavior without monkeypatching global
  `console`.
- Limit A2-11.1 service capture to backup and diagnostic operational loggers. Capture only method,
  path, status, and duration when non-Demo scope is proven. Demo lifecycle, `tPaths.demo`, handled
  Demo global-policy responses, and session-augmented registry requests stay out of the ring.
- Never persist or auto-upload the ring. The authenticated diagnostics bundle takes one snapshot,
  redacts again, reports honest inclusion/eviction/truncation metadata, and performs no egress.
- Permit one bundle build at a time; concurrent builds receive
  `429 DIAGNOSTICS_BUNDLE_IN_PROGRESS`, and success or failure releases the guard.
- Bound keeper feedback to 2,000 Unicode code points and disclose truncation.
- Keep consent separate from safety acceptance, versioned, withdrawable, re-consentable, limited
  to 20 valid history entries for the interim implementation, and excluded from backup/restore.
- Gate foreground, scheduled, automation, and catch-up AI through the same A2-11.4 execution
  policy. Withdrawing consent must stop every path.
- Keep the no-silent-analytics source/dependency scan blocking.

## Release and installer contract

The approved architecture and slice-level safety gates live in
[`docs/release-distribution.md`](../release-distribution.md). It is a design contract, not
authorization to create keys, publish an image, share a participant bundle, deploy, or restart.

- Build deterministic linux/amd64 and linux/arm64 images.
- Run the production container non-root by default.
- Keep a narrowly documented permission compatibility escape hatch.
- Keep source Compose on its explicit development target until the release installer has safe
  existing-data ownership and compatibility evidence.
- Keep two distinct distribution lanes: digest-addressed private GHCR for internal use and
  per-architecture Docker bundles for participants. GitHub artifact attestations are not a trust
  mechanism on the current private-repository plan.
- Enforce a write-once release identity before publication, but do not claim registry-tag
  immutability where the registry cannot provide it.
- Produce versioned local-tag Docker archives and enforce `pull_policy: never` after a verified
  load.
- Sign a complete manifest locally with an externally pinned public-key fingerprint. The private
  key never enters the repository, image, GitHub, or a participant bundle.
- Include every runtime artifact (Compose files, verifier, installer, configuration template, and
  image archive) in the signed manifest. Verify signature and checksums before executing or
  loading any bundle file.
- Generate secure installation configuration without placeholder secrets.
- Record current/previous verified image references, loaded image IDs, and
  `app_data_format_version`; only the internal GHCR lane claims a registry digest.
- Add a privacy-safe health/version endpoint.
- Do not activate a healthcheck before that pre-auth endpoint exists.
- Enforce one exact Compose image/pull/target/user policy tuple per runtime mode.
- Refuse update or rollback against a missing, unknown, or incompatible data-format marker.
- Never delete or recreate real bind-mounted data during update or rollback.

## Hosted-demo platform selection

Compare Fly.io, Render, and Railway using disposable synthetic-only deployments. Record:

- private-image support;
- HTTPS and secure-cookie behavior;
- persistent/ephemeral volume semantics;
- per-session workspace performance and cleanup;
- sleep/cold-start behavior;
- resource and storage limits;
- budget caps/alerts;
- logs and redaction posture;
- secrets management;
- rollback and deployment reproducibility;
- whether the platform can satisfy Arcadia's no-real-data preflight.

No external invite is sent before Auth v2, Stargate, privacy consent, and the selected platform gate
are complete.

## Autopilot and fleet execution

Autopilot is the integration owner. Fleet workers receive disjoint modules and tests. They never
integrate shared contracts independently.

### Wave order

| Wave | Parallel work | Serialized merge/gate |
| --- | --- | --- |
| 0 | Planning-only tracker drafting and read-only review | A2-00 |
| 1 | Backend split, HTML partials, local-CI design, read-only project spikes | A2-01 -> A2-02 -> A2-03 |
| 2 | Interim recovery, Blue Whale export core, Silly Eye characterization, diagnostics design, release prototype, Mugshot spike | A2-04 closes Stage 0 |
| 3 | Auth ESM/storage/authorization, Blue Whale restore/manifest, Silly Eye normalizer, diagnostics implementation, release artifacts | Critical Auth merges remain sequential |
| 4 | Auth invitation objects/passkeys/audit, Stargate delivery, hosted-platform evidence, Blue Whale encryption/scheduling, Silly Eye sidecar/health | Hosted-demo critical path frozen |
| 5 | Hosted Arcadia deployment, storage/sensor/media lanes, installer, Silly Eye UX, optional Mugshot | Stage 1 exits first |
| 6 | Supervised bundle/install/update/rollback evidence | Stage 2 |
| 7 | Blue Whale first-run restore and recovery drills | Stage 3 |
| 8 | Real Reolink acceptance, Stargate close, Picasso inventory/contract | Stage 4 preparation |
| 9 | Parallel Picasso shell/content/Settings passes, then visual/a11y/user audit | Picasso close |
| 10 | Self-service participant journey and final integration | Stage 4 / Amora close |

### Fleet constraints

- PRs may develop concurrently but merge serially.
- The integration owner is the final editor of this tracker, the project index, composition roots,
  package/lockfiles, Compose, generated HTML/CSS, `DESIGN.md`, and shared schema/format versions.
- Workers update only their owning project tracker; the integration owner regenerates the index.
- Every worker gets a file ownership allow-list and shared-file deny-list.
- No worker restarts the shared server, touches live data, sends live email, deploys externally, or
  uses real camera credentials without the matching pause.
- The merge train stops on red local or `master` CI.

### Hard pause points

Autopilot must stop for owner/user input at:

- planning PR review and merge;
- cosign key generation and encrypted offline-storage selection;
- first real multi-architecture GHCR push;
- AES ZIP dependency selection;
- camera sidecar/license selection;
- Auth v2 cutover;
- host, billing, and deployment-secret decisions;
- first external invite and beta notice acceptance;
- backup/restic recovery-key UX approval;
- direct beta artifact sharing;
- coordinated shared-runtime restart;
- real Reolink bench testing;
- participant evidence at every beta stage;
- the Picasso Yoga in-depth visual audit;
- final project closure.

## Local validation policy

`npm run ci` (`scripts/local-ci.js`) is the complete local-CI orchestrator (A2-03). It runs the
same commands as `.github/workflows/ci.yml`, ordered as seven stages plus a synthetic `all`:

- `structure` - structure and project-doc gates, including the parity guard itself, a
  byte-identical generated-HTML drift check, and a server module-load/wiring contract check;
- `lint` - all blocking linters (CSS, JS, HTML, YAML, Markdown, shell, Docker, Ruff);
- `node` - Jest, backup/restore, Arcadia, vision-contract, and backend coverage;
- `frontend` - frontend build, bundle check, and Vitest coverage;
- `python` - vision import check, sensor pytest coverage, and vision pytest coverage;
- `browser` - smoke and Arcadia browser tests;
- `visual` - standard, Arcadia, and Evergreen visual suites (blocking gate in local CI and GitHub CI).

`scripts/check-local-ci-parity.js` (wired into CI) fails the build if the orchestrator's command
manifest and `ci.yml` diverge, in either direction, on the set of executable `run:` command lines.
It intentionally does not assert job placement or duplicate counts. Each stage run writes
`.local-ci-tmp/last-run.json` and a human summary with the commit SHA and exact command, so a
partial (`--only`/`--from`) run discloses what it is trusting from a prior run instead of silently
skipping it. `--bootstrap` gates the existing install commands (`npm ci`, `pip install`,
`playwright install`); it is never automatic.

Fast pre-commit/pre-push hooks remain. Pull-request workflows may be manually dispatched during the
budget-constrained period, but complete CI remains automatic on `master`. Every PR records the
validated commit SHA and local command.

**Required-check implication (operator action):** `.github/workflows/ci.yml` no longer triggers on
`pull_request`; it now runs on `push` to `master` and on manual `workflow_dispatch`. Its four jobs
are `Node tests (jest)`, `Visual regression`, `Python tests (pytest)`, and
`Lint config/docs`. If GitHub branch protection on `master` currently lists any of these as a
required status check, that check will no longer receive an automatic run on pull requests and
will block merge indefinitely unless the operator either removes it from the required-check list
or dispatches the workflow manually per PR (`gh workflow run ci.yml --ref <branch>`) before
merging. This tracker could not query branch-protection settings directly (API access was not
available in this session); verifying and, if needed, adjusting the required-check list is an
explicit A2-03 close-out action for the human operator. Automatic PR-CI restoration remains the
documented A2-18 close requirement (Risk register).

## Runtime-test policy

Development uses isolated Compose names, ports, and disposable paths per worktree. Final
integration:

1. coordinates with other operators;
2. runs `docker compose down --remove-orphans`;
3. verifies and loads/pulls the intended image;
4. restarts without deleting volumes or bind mounts;
5. waits for health;
6. runs the applicable browser/runtime journey;
7. records digest/version and result here.

## Persona acceptance

| Persona | Program expectation |
| --- | --- |
| Engineer | Versioned, recoverable, testable architecture with bounded shared contracts and safe rollback |
| UX designer | A novice can understand each staged flow, limitation, next action, and recovery path |
| Designer | Every new surface follows Picasso tokens/components and carries no responsive debt |
| Data scientist | Real records, sensor identity, archive lineage, and restore fidelity remain auditable |
| Biologist | Instrumentation and AI language never imply animal safety, diagnosis, or confirmed absence |
| Keeper/hobbyist | Setup, monitoring, backup, and recovery reduce workload without hiding limitations |
| Product manager | Each beta cohort has measurable entry/exit gates and does not inherit unfinished promises |

## Risk register

| Risk | Mitigation |
| --- | --- |
| Composition files breach hard cap | A2-01 precedes new routes and targets <800 lines |
| UI shell grows beyond baseline | A2-02 precedes feature UI and size-gates source partials |
| Local and workflow CI drift | A2-03 mirrors commands; complete `master` CI remains automatic |
| Owner lockout during Auth migration | A2-04 first, feature-flag cutover, scrypt bridge, setup-token fallback |
| Hosted demo leaks real data | Separate deployment/mounts, Arcadia tripwires, synthetic-only preflight |
| Signed artifacts cannot be independently verified | Offline manifest/checksum/cosign verification before load |
| Non-root image cannot access existing paths | Installer ownership preparation and explicit compatibility escape hatch |
| Project fleets collide | Disjoint ownership, single integration owner, serialized merges |
| Beta scope overpromises | Fixed cohort gates and explicit LAN/sensor/notification limitations |
| Manual PR-CI posture persists | Automatic PR-CI restoration is an A2-18 close requirement |

## Rollback policy

- Structural changes preserve current behavior and remain revertible by focused PR.
- Interim Local Auth remains available until Auth v2 is proven.
- Auth v2 cutover retains a documented rollback window and does not keep two permanent auth
  systems.
- Hosted deployment remains separate from the homelab installation.
- Installer records the previous digest and refuses incompatible rollback.
- Feature projects keep their documented behavior-safe fallback: watched folder, unencrypted ZIP,
  generic SMTP off, emoji/theme icon, and existing responsive behavior until their replacements are
  accepted.

## High-need follow-ups

| Follow-up | Owner | Trigger |
| --- | --- | --- |
| Public/anonymous Arcadia | Amora 2.0 | Abuse, isolation, reset, cost, privacy, and legal evidence |
| Public installer/image distribution | Amora 2.0 | Direct private distribution no longer scales |
| Docker Desktop first-class support | Amora 2.0 | Linux installer stabilizes |
| Plug-and-play sensor hub | Amora 2.0 | Beta evidence shows advanced setup blocks adoption |
| Outbound welfare notifications | Amora 2.0 / Stargate | Product deliberately changes from dashboard-only monitoring |
| Supported remote access | Amora 2.0 | A separate HTTPS threat model is approved |
| Formal legal/veterinary review | Amora 2.0 | Required before public expansion |
| Split Local Auth recovery tests | Amora 2.0 | Before A2-05 grows `tests/local-auth.test.js` beyond its near-cap size |
| Bound and rotate the interim recovery audit | A2-10 | Before the first external cohort |
| Trusted-proxy-aware recovery throttling | A2-05/A2-07 | When Auth v2 centralizes pre-auth limits |
| Split the diagnostics service | A2-11 | Before another change grows baselined `lib/services/diagnostic.js` |
| Fail closed on corrupted safety acceptance | A2-11.4 | While adding the shared protected consent/safety load boundary |
| Owner consent-history export and drop disclosure | A2-10 | When durable audit replaces the interim 20-entry history |
| Split stable Amora 2.0 history from the active tracker | Amora 2.0 | Before this tracker reaches the 800-line soft cap; preserve one current handoff and move closed evidence to a linked durable appendix |

Feature-specific follow-ups remain in the subordinate trackers.

## Evidence ledger

| Evidence | Status | Location/result |
| --- | --- | --- |
| Approved implementation plan | Complete | Session plan, peer-reviewed by Claude Opus 4.8 |
| Planning-only tracker PR | Complete | PR #203 (`42b1b33`) |
| A2-01 backend headroom | Complete | PR #205 (`eceb1bb`): `server.js` 1,198 -> 623; route wiring 1,196 -> 102 |
| A2-02 HTML partial assembly | Complete | PR #206 (`baba816`): byte-identical shell from 16 source partials; source files <800 lines; full local hooks pass |
| A2-03 complete local CI and budget mode | Complete - PR #207 | Repository-owned Node orchestrator with seven ordered stages plus synthetic `all`; all 35 real-stage commands passed in one `all --keep-going` run |
| Blue Whale BW-00 characterization | Complete - PR #208 | v1 export contract, fixture provenance, legacy candidate behavior, and UTF-8 fidelity are frozen at `3585248` |
| A2-04 interim setup-token recovery | Complete - PR #211 | Marker-first recovery, session revocation, token rotation, power-loss-durable replay, and truthful cleanup-pending UX |
| A2-11.1 bounded diagnostics capture | Complete - PR #210 | One redacted bounded ring with redaction-before-truncation, bounded formatting, and Demo/global-scope exclusion |
| A2-11.2 explicit diagnostics bundle | Complete - PR #212 | Defense-in-depth redaction, honest manifest, bounded feedback, no egress, and single-flight generation |
| A2-11.3 beta privacy consent | Complete - PR #214 | Versioned/withdrawable/restore-excluded consent foundation and no-analytics guard |
| A2-11.4 consent gate/UI | Complete - PR #219 | Shared foreground/scheduled/catch-up execution gate, Demo isolation, Settings/onboarding consent flow, bounded six-section dialog, and `667x320` mobile-landscape evidence |
| A2-12/A2-13 design | Complete - PR #209 | Independently pinned offline trust bootstrap, verified self-contained bundle, non-root installer, compatibility gates, and hard pauses |
| A2-12.1 release container | Complete - PR #213 | `3796522` through `66d6a4c` pin Node plus dated signed Debian snapshots; no-cache runtime builds on native AMD64 and ARM64 both prove `10001:10001`, and the final SHA passed complete local CI plus specialist review |
| A2-12.2 version/Compose policy | Complete - PR #216 | `9881cf7` merges the pre-auth privacy-safe `/api/version`, configured-port health, three-mode fail-closed Compose policy, and private non-root staging; `2f950fd` passed complete local CI, final correctness/security review, and no-cache native ARM64 offline Compose health, UID/GID, staging-permission, and no-store version proof |
| A2-12.3 guarded GHCR workflow | Paused - PR #217 | The old `08b78e5` stacked branch assumes unavailable GitHub-native private-repository attestation; redesign from current `master` before rebase, retarget, or merge |
| A2-12.3a release identity ledger | Complete - PR #223 | `cb9c980` adds a git-tracked append-only reservation ledger and fail-closed dry-run/apply guard; no publication, tag write, signing, deployment, or product-data operation |
| A2-12.3b release parity primitives | Complete - PR #224 | `545c2a7` adds pure command-contract/parser primitives and fixtures; no workflow, credentials, Docker execution, or release operation |
| A2-12.3c non-publishing dry run | Reviewed | `02ef920` adds a manual contents-read-only OCI dry run with env-safe ledger validation, static parity enforcement, no push/tag/signing/attestation/upload, and disposable output cleanup |
| A2-05 Auth v2 ESM/Docker spike | Complete - PR #229 (`6cc3a88`) | A2-05 worktree: exact feature flag, pre-JSON `/api/auth-v2/ok` probe, sanitized fail-closed 405/503 responses, Docker deps-stage build essentials, hardened Better Auth telemetry, no-cache Docker Buildx runtime builds separately on linux/amd64 and linux/arm64, each runtime opening/querying/closing better-sqlite3 `:memory:` as UID:GID 10001:10001; final exact-SHA full `npm run ci:all` passed at `6cc3a88`; no actual cutover, database, or migration |
| A2-06 Auth v2 storage and migration | Complete - PR #230 (`60838bf`) | Lazy persistent DB init; secure auth dir/DB handling with exact 0700/0600 enforcement and chmod-failure init rejection; Better Auth 1.6.23 schema shape validation via public PRAGMA introspection (columns, PK, unique, indexes, FKs) with tests for missing/wrong structure; `/api/auth-v2/ok` readiness fail-closed for legacy staging failure or blocked/staged/non-ready status; validated staging no-op acceptance with tamper/malformed rejection; full `npm run ci:all` passed on the merged SHA; no Auth v2 cutover, handler, or private account writes |
| A2-07 Roles and centralized authorization | Complete - PR #236 (merge `2399c24`) | `lib/authorization.js` capability matrix and `lib/middleware/authorization-gate.js`; centralized Owner/Keeper/Demo route policy with case-insensitive path normalization; timelapse media protection; Keeper create/update versus Owner delete; route-inventory contract test plus focused unit/gate/server-integration coverage; full `npm run ci:all` passed on the merged SHA; no Auth v2 cutover or session-authority change |
| A2-08 Invitation account objects | Complete - PR #249 (`6ddb87e`) | Persistent + in-memory invitation service (24h TTL, `v1.<uuid>.<43b64url>` tokens, domain-separated SHA-256, timing-safe compare, `BEGIN IMMEDIATE` single-use accept, atomic migration + full schema-shape validation, shared hardened auth-DB opener reused with the Better Auth adapter, already-accepted re-invite refusal, sanitized delivery-failure and fail-closed storage results); public accept + Owner-only management routes with sanitized unexpected-failure handling; feature-flag gated, no delivery hook wired, Local Auth remains the sole session authority; full `npm run ci:all` passed on the final SHA; independent oracle review approved |
| Stage 0 | Complete | A2-04 merged with recovery replay, durability, and audit blockers resolved |
| A2-10 Bounded audit log | Complete - PR #268 (`5dfc36e`) | Canonical sanitized audit product replacing the recovery-only seam: strict allow-listed events (recovery + invitation issue/delivery-failure/activation/supersede/accept/revoke) and fields, no raw email/token/PII (email hash removed); inter-process lock with stale reclaim; non-destructive append-only fallback preserving malformed/noncanonical bytes with newline safety and eventId idempotence; strict compaction field matrix; 90-day AND 10-MiB bounded retention (atomic tmp+fsync+rename); transactional `tt_audit_outbox` decoupling audit from invitation business outcomes with idempotent drain and occurrence-time preservation; independent `audit_outbox_v1` migration for pre-existing A2-08 DBs; Owner-only gated JSON + JSONL export routes (`no-store`) behind localAuth/authorization/Demo gates; Local Auth remains sole session authority; 231 focused tests at 100% coverage, `npm run ci:structure` PASS, eslint clean; four independent Oracle review passes, final APPROVE |
| A2-09.1 Secure-context passkey eligibility | Complete - PR #269 (`7e56401`) | Pure `lib/auth-v2/passkey-capability.js` deriving passkey secure-context ELIGIBILITY (not operational availability) solely from the trusted `BETTER_AUTH_BASE_URL`: HTTPS or loopback HTTP = eligible; plain-HTTP LAN = capability messaging; missing/unparseable/non-web scheme = unknown/fail-closed; hostile request Host/Origin cannot flip the result. Flag-gated GET/HEAD `/api/auth-v2/passkey/capability` in the pre-parser (no-store, 405 on other methods), no Better Auth adapter import; Local Auth remains sole session authority. 53 focused tests at 100% coverage, `npm run ci:structure`/`ci:node` PASS, eslint clean; two Oracle passes, APPROVE |
| A2-09.2 Passkey plugin + schema validation | Complete - PR #270 (`7abe1ef`) | Adds the pure-JS `@better-auth/passkey@1.6.23` dependency and configures the Better Auth passkey plugin in `lib/auth-v2/auth-v2-adapter.mjs`; relying-party `rpID`/`origin` derived ONLY from trusted `AUTH_RP_ID`/`AUTH_ALLOWED_ORIGINS` (fallback to the validated `BETTER_AUTH_BASE_URL`), never a request Host/Origin. Extends the strict `REQUIRED_SCHEMA` shape validation to the `passkey` table (columns/PK/index/FK) so migration readiness fails closed if the passkey schema drifts. Subprocess adapter test proves the real migration creates and validates the passkey table; `resolvePasskeyOptions` unit-tested. Flag-gated (`AUTH_V2_ENABLED=1`), no handler mounted, Local Auth remains sole session authority. Pure-JS dependency adds no native surface, so the A2-05 multi-arch Docker proof is not re-triggered. Independent Oracle review APPROVE (no must-fix). Deferred to A2-09.3 (owner-gated cutover): feature-flagged `toNodeHandler` mount + register/list/delete UI |
| Stage 1 | Pending | Not started |
| A2-09.3a Owner-gated passkey registration proxy | Complete - PR #275 (`7b94c29`) | Registration-only passkeys with NO Better Auth handler mounted and NO session issued (only passkey sign-in would issue a session — that stays the separately owner-gated cutover). Owner-gated Express proxy (`routes/passkey.js`, POST options/verify under `/api/auth-v2/passkey/registration/*`) mounted after all gates, calling `auth.api.generatePasskeyRegistrationOptions`/`verifyPasskeyRegistration` programmatically via a lazy CJS seam that injects a shared single-use bridge store into the adapter's `requireSession:false` `resolveUser`; idempotent one-per-owner bridged BA user; owner-bound ceremony record (hash of the challenge cookie) atomically consumed before verification; only the parsed challenge cookie relayed (never the ambient cookie jar); proxy-owned exact-origin allow-list + Owner/IP rate limits (auth.api bypasses Better Auth's own origin/rate-limit middleware); Owner-only in the centralized authorization policy. Flag-gated (`AUTH_V2_ENABLED=1` AND `AUTH_V2_PASSKEY_REGISTRATION=1`), inert 503 otherwise. Regression proof: raw Better Auth authentication/management routes never reach a handler (403), Local Auth setup/login/status/logout unaffected. Empirically validated against @better-auth/passkey 1.6.23; new modules at 100% coverage; full `npm run ci:node` (3435 tests) + structure PASS |
| A2-09.3b Owner-only passkey registration UI | Complete - branch `omos/a2-09-3b-ui` (not yet merged) | Owner-only **Passkeys** card in Settings → Data & Support (`#passkeys-section`), additive to Local Auth password sign-in with no passkey sign-in implemented. Loads `GET /api/auth-v2/passkey/capability`: a 404/error hides the whole section (Auth v2 off); `secureContextEligible:false` shows the server's own HTTPS/localhost explanation via `renderEmptyState()`; eligible shows the single `.primary` **Enroll a passkey** CTA. The WebAuthn ceremony (`public/app/domain/passkey-registration.js`, pure/injectable, 100% branch-covered by focused unit tests) calls the real `@simplewebauthn/browser` `startRegistration()`, vendored byte-for-byte at `public/vendor/simplewebauthn-browser/` and verified against the pinned npm package by `scripts/verify-vendor-simplewebauthn.js` (mirrors the Chart.js vendor pattern; wired into CI/pre-commit/local-ci-parity), bridged through `public/app.js`'s existing `callWindowUi()` window-override convention. Sanitized copy distinguishes server rejections (Owner-only/rate-limited/flag-off) from browser ceremony failures (user-canceled, unsupported browser, already-registered device) without ever surfacing a raw `DOMException` message, and success copy explicitly states passkey sign-in is not available yet. Hidden entirely in Demo Mode via the existing `DEMO_GLOBAL_SURFACES` pattern (the capability GET itself is unauthenticated/Owner-agnostic config, safe to run in Demo Mode too). New `/style-guide` "Passkeys card" reference section plus updated desktop/mobile/tablet visual baselines. `npm run build:frontend`, `check:design`, `check:size`, `check:complexity`, `check:architecture`, `check:deadcode`, `lint:js`/`lint:css`/`lint:html`, and `test:coverage:frontend` (96%/86.7%/96%/98% stmts/branches/funcs/lines, above the 94/85/94/94 gate) all pass; full `npm run ci:node` (3439 tests) unaffected |
| Stage 2 | Pending | Not started |
| A2-09.3c passkey sign-in staging step 1 (backend, default-off) | Complete - branch `omos/a2-09-signin-impl` | Backend sign-in behind the new default-off `AUTH_V2_PASSKEY_SIGNIN` flag (enabled only with `AUTH_V2_ENABLED=1`); inert 503 when off with NO Better Auth adapter init, session, or auth.db access. Two pre-session proxy routes (`POST /api/auth-v2/passkey/signin/{options,verify}`) mounted PRE-`localAuthGate` in `mountAuthRoutes` (after `apiMutationGuard`/`express.json`), classified PUBLIC in the authorization policy; no Better Auth handler mounted (programmatic `auth.api.*` only). Discoverable-credential flow: options with no session → empty `allowCredentials` + server-retained HttpOnly challenge cookie behind an opaque, origin-bound single-use ceremony handle (`recordSigninCeremony`/`consumeSigninCeremony`, TTL, never sent to browser). On a verified assertion the proxy revokes the Better Auth session row FIRST and unconditionally (`auth.revokePasskeySession`→`internalAdapter.deleteSession`) before any mapping, then fail-closed-maps the bridged `localauth:<ownerId>` user to an existing Local Auth Owner and mints a NORMAL Local Auth `tt_session` via new `startSessionForUser` (never a Better Auth session; BA cookie never reaches the browser). Adapter enforces `afterVerification` → reject unless `userVerified===true` (library defaults `requireUserVerification:false`). Proxy-owned strict required-Origin allow-list + IP rate limits; non-enumerating identical 401 for every failure; `Cache-Control: no-store`; sanitized `local_auth_passkey_signin` success/failure audit (A2-10) that never breaks sign-in. Local Auth password + setup-token recovery unaffected. New modules at 100% coverage; full `npm run ci:node` (3506 tests), `ci:lint`, `ci:structure` PASS. No frontend affordance and no production activation yet (staging steps 2–3, owner-gated). |
| A2-09.3d passkey sign-in staging step 2 (frontend affordance) | Complete - branch `omos/a2-09-3d-signin-ui` | Adds the `/login` **Sign in with a passkey** control: a visually-secondary `.auth-secondary` outlined pill directly below the primary password `.auth-submit` **Continue** button and above the existing "Forgot your password?" link, both grouped under the same `login-only` visibility class so first-run setup never shows it. The control additionally starts `hidden` in markup; only a thin `<script type="module">` wiring shim in `lib/services/auth.js` ever reveals it, and only after `GET /api/auth-v2/passkey/capability` reports `available && signinEnabled && secureContextEligible` for this origin (any import/network/capability failure leaves it hidden with password sign-in unaffected). New pure/injectable `public/app/domain/passkey-signin.js` mirrors `passkey-registration.js`'s structure and sanitized-copy conventions (never a raw `DOMException` or server error body; non-enumerating "didn't match an account here" copy for any wrong/unknown passkey) and drives the ceremony against the unauthenticated `POST /api/auth-v2/passkey/signin/{options,verify}` proxy via the vendored `@simplewebauthn/browser` `startAuthentication`; success `location.replace('/')`s exactly like a successful password login. `renderLocalAuthPage` stayed within its complexity ratchet by extracting the new markup/script into shared template constants and de-duplicating the pre-existing inline password-toggle script into the already-shared `passwordToggleScript` constant. New `/style-guide` "Passkey sign-in (/login)" reference section plus a DESIGN.md "Passkey sign-in (`/login`)" subsection; refreshed desktop/mobile/tablet style-guide visual baselines (mobile reverified stable across repeated runs; desktop/tablet full-page pixel-diff captures are flaky in this sandboxed container even against completely unmodified `master` content — confirmed by reproducing the same non-deterministic diff on `tests/visual/oracle-settings-layout.spec.js`, which this change never touched — so those two baselines should be re-verified/regenerated on a stable reference machine). `npm run build:frontend`, `lint:js`/`lint:css`, `check:design`, `check:size`, `check:complexity`, `check:architecture`, and `check:deadcode` all pass; `test:coverage:frontend` 96.08%/86.72%/96.25%/98.27% stmts/branches/funcs/lines (above the 94/85/94/94 gate, with the new domain module at 100%/100%/100%/100%); `lib/services/auth.js` stays at 100% Jest coverage; functional (non-pixel-diff) `/login` and `/recover` overflow layout specs pass. No production activation (staging step 3 remains owner-gated). |
| A2-09.3d live-test fixes: client secure-context gate + accurate 403 copy | Complete (uncommitted, same branch `omos/a2-09-3d-signin-ui`) | Live testing over a plain-HTTP LAN/Tailscale origin surfaced two bugs: (1) `secureContextEligible` in `GET /api/auth-v2/passkey/capability` is computed from the SERVER's configured `BETTER_AUTH_BASE_URL`, not the browser's actual origin, so a loopback-configured server still advertised the Enroll/Sign-in controls to a non-secure-context browser that could never complete a WebAuthn ceremony; (2) `passkey-registration.js` mapped every 403 to "Only the Owner account can enroll a passkey.", which is wrong for the cross-origin mutation guard's codeless 403 and for `PASSKEY_ORIGIN_REJECTED` — both are an origin problem, not a role problem. Fixes: both the Settings **Passkeys** card (`loadPasskeyCapability()` in `public/app/features/settings/passkeys.js`, new injectable `isSecureContext` param mirroring the existing `importDomain` seam) and the `/login` control (new pure `shouldRevealPasskeySigninButton(capability, isSecureContext)` in `public/app/domain/passkey-signin.js`, called from the thin inline shim in `lib/services/auth.js`) now additionally require `window.isSecureContext`; the client-only-ineligible case shows "Passkeys need a secure connection — use https:// or a localhost address. Sign in with your password." `passkey-registration.js`'s 403 mapping now keys off `data.code`: only an explicit `FORBIDDEN` code keeps the Owner-role message, while `PASSKEY_ORIGIN_REJECTED` or no code at all (the mutation guard's actual shape) now returns "This address can't enroll passkeys. Open the app from its exact configured secure address (`https://…` or `http://localhost`)." `passkey-signin.js`'s 403 copy was already origin-oriented (sign-in has no Owner check) and was reworded slightly for consistency ("This address can't sign in with passkeys. Open the app from its exact configured secure address."). DESIGN.md and `/style-guide` updated to match. New/updated vitest coverage for both domain modules and the settings card (isSecureContext true/false branches; 403 with `FORBIDDEN`, `PASSKEY_ORIGIN_REJECTED`, an unrecognized code, and no code at all). `npm run build:frontend`, `lint:js`/`lint:css`, `check:design`, `check:size`, `check:complexity`, `check:architecture`, `check:deadcode`, and `check:coverage-ignores` all pass; `test:coverage:frontend` 96.08%/86.74%/96.26%/98.27% stmts/branches/funcs/lines (above the 94/85/94/94 gate; both passkey domain modules at 100% stmts/funcs/lines); full `npx jest` (235 suites / 3519 tests) passes with `lib/services/auth.js` and `lib/auth-v2/passkey-capability.js` still at 100%. Left uncommitted per instructions — same worktree/branch as the A2-09.3d frontend affordance above. |
| Stage 3 | Pending | Not started |
| Stage 4 | Pending | Not started |

## Project close criteria

Amora 2.0 closes only when:

- all four staged release gates have current evidence;
- every critical subordinate project is complete for its required scope;
- Mugshot is either complete or explicitly remains a non-blocking project;
- canonical visual and selected accessibility checks are blocking;
- automatic pull-request CI restoration is resolved;
- beta limitations and high-need follow-ups are recorded;
- this tracker and the generated project index are updated to `complete`;
- completed trackers remain in the repository as durable history.

## Portfolio reconciliation (2026-10-02)

- **Status:** Paused.
- **Delivered scope:** Stage 0 program foundation (A2-00–A2-04, A2-11 diagnostics/privacy consent); Auth v2 foundational and staging layers (A2-05 ESM spike, A2-06 storage/migration, A2-07 centralized authorization, A2-08 invitation account objects, A2-10 bounded audit log); A2-09 passkeys staged behind default-off flags (`AUTH_V2_PASSKEY_SIGNIN`, etc.); A2-12 release identity reservation ledger and read-only dry-run tooling merged. Internal dual-GHCR multi-arch image publication and homelab deployment have been owner-approved and active since 2026-08-17 across recurring application releases (through 3.8.1). Visual regression suites promoted from burn-in to fully blocking.
- **Deferred / paused scope:** Staged beta release gates (Stage 1 hosted Arcadia demo, Stage 2 supervised LAN beta, Stage 3 migrator beta, Stage 4 self-service beta); passkey production activation; signed participant release distribution (A2-12.5–8 Cosign signing keys, verifier, and signed Docker bundle sharing), A2-13 non-root installer/updater, hosted Arcadia deployment, and external invites remain paused awaiting explicit owner authorization.
- **Next trigger:** Explicit owner authorization to activate passkeys, initiate Stage 1 hosted Arcadia deployment (A2-14/A2-15), or resume signed participant release distribution.
