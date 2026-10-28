---
project: "Amora"
description: "Homelab-first launch and operational hardening."
status: complete
availability: "current"
availability_note: "Onboarding, Local Auth, setup validation, backup/restore, diagnostics and isolated Demo Mode remain implemented."
current: "Closed after PR #88"
next: "Regular product backlog"
updated: "2026-10-27"
---

# Project Amora — Execution Tracker

Homelab-first GTM hardening for Terrarium Tracker.

## Current status

- **Phase:** ✅ PROJECT COMPLETE — closed after PR #88 merged to `master`.
- **Delivered scope:** Homelab beta foundations, setup validation, backup/restore, diagnostics,
  demo mode, onboarding, and launch-extension planning.
- **Follow-up posture:** Remaining auth, deployment, and large-archive work is regular product
  backlog rather than an Amora launch blocker.

## Source plans

- Picasso plan: [`project-picasso.md`](project-picasso.md)
- Design guide: [`DESIGN.md`](../../DESIGN.md)

## Execution rules

- Respect and augment Picasso for every UI/design change.
- Update `DESIGN.md`, `/style-guide`, and vault screenshots/design assets when visual patterns change.
- Keep high test coverage and run targeted validation before merge.
- Use Opus/high-capability review for auth, restore, diagnostics redaction, demo isolation, and safety-language changes.
- Do not store secrets, raw private photos, raw logs, credentials, or real animal-care records in this tracker.

## Wave 0 — Integration Foundation

> The Wave 0–5 tables preserve the approved pre-execution sequencing and status labels as a
> historical plan. The session log records delivery; the project is complete.

| PR | Status | Notes |
| --- | --- | --- |
| PR 0.1 — Sequencing cleanup and project tracker | Ready for PR | Add project tracker, align implementation plan, confirm Wave 0 order. |
| PR 0.2 — Atomic registry + manifest writes | Ready for PR | `terrariums.json` and `terrarium.json` temp+rename writes. |
| PR 0.3 — Fail-closed terrarium resolver | Ready for PR | Unknown explicit ids must not fall back to default terrarium. |
| PR 0.4 — Shared CORS/mutation/auth guard foundation | Ready for PR | Shared origin/CSRF/mutation guard. |
| PR 0.5 — Settings IA + banner policy | Ready for PR | Consolidated Settings order and banner stack rules. |
| PR 0.6 — Shared ZIP/archive helper | Ready for PR | Shared `archiver`/`yauzl` helper; symlink, zip-slip, size/count limits, and full-archive read validation reviewed. |
| PR 0.7 — Shared Pi fetch/status helper | Ready for PR | Central Pi client replaces direct `PI_API_URL` calls; timeout and fixture/live-disable hooks covered. |
| PR 0.8 — Safety language scaffold/help target | Ready for PR | Shared vocabulary, help target, diagnostic disclaimer, detector-score labeling, and forbidden phrase scaffold. |

## Wave 1 — Install, docs, and hardware foundation

| PR | Status | Notes |
| --- | --- | --- |
| PR 1.1 — `.env.example` + generic Docker Compose | Ready for PR | Project-local `./data` defaults, optional `.env`, no personal base mounts/IPs, MTU preserved. |
| PR 1.2 — Install guide + README quickstart | Ready for PR | README quickstart, sanitized README path/IP examples, existing-install override guidance, and future setup-token retrieval instructions. |
| PR 1.3 — Hardware docs | Ready for PR | Sanitized hardware guide, BOM, preflight, variants, camera contract, and reference appendix. |
| PR 1.4 — Troubleshooting runbooks | Ready for PR | Core Five runbooks, redaction policy, manual escalation fields, and README FTP migration. |

## Wave 2 — Local Auth first

| PR | Status | Notes |
| --- | --- | --- |
| PR 2.1 — Auth library spike | Ready for PR | Better Auth remains leading candidate behind ESM boundary; Passport + SimpleWebAuthn fallback retained. |
| PR 2.2 — Auth storage + setup token | Ready for PR | Auth DB path helper, restrictive setup-token generation, startup path log only, docs/tests. |
| PR 2.3 — Login/session/password flow | Ready for PR | Interim password/session Local Auth, first-admin setup, full app/API/media gate, rate limits, tests. |
| PR 2.4 — Auth data protection hooks | Ready for PR | Backup exclusion and restore non-overwrite helpers for setup token, auth state, and future auth DB. |
| PR 2.5 — Passkeys + users/invites/recovery | Planned | Passkeys, multiple users, invites, SMTP email recovery. |
| PR 2.6 — Auth hardening | Planned | Credential CORS, CSRF/mutation integration, production cookie defaults. |

## Wave 3 — Diagnostics and support foundation

| PR | Status | Notes |
| --- | --- | --- |
| PR 3.1 — Diagnostics redaction foundation | Ready for PR | Log redaction helper, feedback-note leakage guard, realistic log fixtures, sensor connectivity wording. |
| PR 3.2 — Diagnostics bundle implementation | Planned | Redacted support ZIP behind auth, using shared archive helper. |

## Wave 5 — Backup/restore semantics

| PR | Status | Notes |
| --- | --- | --- |
| PR 5.1 — Backup/restore semantics freeze | Ready for PR | Auth exclusions, Room Reference merge, Pi buffering, legacy path correction, timelapse rewrite freeze. |
| PR 5.2 — SMTP validation hooks | Ready for PR | SMTP recovery setup-validation helper and existing-user email backfill detection. |
| PR 5.3 — Final foundation sweep | Ready for PR | Review gate log, help-link strategy, agent-history scope, storage error-surfacing rules. |

## Wave 4 — First-run checklist foundation

| PR | Status | Notes |
| --- | --- | --- |
| PR 4.1 — capability intent helper | Ready for PR | Shared camera/sensor capability scope for checklist and backup decisions. |
| PR 4.2 — camera prefix consistency | Ready for PR | Catch-up/backfill now uses the same case-insensitive camera-prefix matching as latest/all-photo paths. |
| PR 4.3 — First-run checklist implementation | Planned | Dashboard checklist using setup validation/checklist helpers. |
| PR 4.4 — mutation guard message helper | Ready for PR | Parameterized cross-origin mutation guard payloads for future auth/setup surfaces. |
| PR 4.5 — demo guard foundation | Ready for PR | demo id fail-closed helper and fixture-only Pi client behavior. |

## Critical gates

- Local Auth must ship before exposing sensitive setup validation, backup/restore, diagnostics bundle, or demo routes.
- Local Auth v1 includes optional SMTP email recovery, with SETUP_TOKEN as fallback.
- Backup/restore must not ship before atomic registry/manifest writes.
- Demo must not ship before fail-closed resolver and auth.
- Diagnostics must not ship before auth and redaction fixtures.
- Onboarding checklist must wait for Setup Validation.

## Historical risks and follow-ups

- Better Auth ESM/CommonJS/Docker-native SQLite spike.
- SMTP email recovery env-only setup and test-email flow.
- Existing username-only users need an email/backfill prompt if SMTP recovery is enabled later.
- Restore legacy-path normalization with exact JSON value-token replacement.
- Demo synthetic image licensing/provenance.
- Settings IA/banner stack across auth/setup/demo/validation/checklist.
- Legal/liability review for not-veterinary-advice disclaimer before wider beta.

## Delivered execution waves

- Wave A — Setup Validation: passive backend, retest endpoints, and Settings card delivered.
- Wave B — Backup/Restore/Export: export, dry-run, additive apply, overwrite/legacy paths, and
  Data Protection UI delivered.
- Wave C — Diagnostics Bundle: redacted support ZIP backend plus Support & Diagnostics UI
  delivered.
- Wave D — Demo/Sample Mode: JSON fixtures, isolated workspace backend, demo read surfaces,
  onboarding launcher, and demo ribbon delivered.
- Wave E — First-run Onboarding Checklist: checklist backend and dashboard checklist UI
  delivered.
- Wave F — Auth v2 and launch extensions: Better Auth/passkeys, users/invites/SMTP recovery,
  managed demo deployment, and API LLM provider planning artifacts delivered.

## Validation expectations

- `npm test`
- `npm run test:coverage:js`
- `npm run build:frontend` when frontend modules change
- `npm run test:coverage:frontend` when `public/app/**` modules change
- `npm run check:design` for UI/design docs
- `npm run test:visual` when style-guide/visual baselines change
- Sensor pytest only when `sensors/**` changes

## Delivery record

Foundation PRs 0.1–0.8 established atomic registry/manifest writes (`0887249`), the fail-closed
terrarium resolver (`1e1a7a2`), the shared mutation guard (`ec72182`), design governance
(`5ac13b4`), the shared `archiver`/`yauzl` archive helper with symlink and archive-wide entry
validation (`4ecab57`), the shared `lib/pi-fetch.js` client with fixture/live-disabled hooks, and
the canonical safety/confidence language in `docs/safety-confidence.md`.

Wave PRs then delivered, each validated with the checks appropriate to its surface (tests and
security review for backend/auth work; documentation or hardware review for docs-only slices;
design, frontend, and visual validation for UI work):

| Wave | PRs | Delivered |
| --- | --- | --- |
| 1 — Install and docs | 1.1–1.4 | `.env.example`, generic Compose with project-local mounts and no personal Pi default, `docs/install.md`, `docs/hardware/`, `docs/troubleshooting/` |
| 2 — Local Auth | 2.1–2.4 | Better Auth spike (`docs/auth-spike.md`), `lib/auth-bootstrap.js` setup-token creation without logging, interim `lib/local-auth.js` gate with rate limits, and `lib/auth-data-protection.js` backup/diagnostics exclusions |
| 3 — Diagnostics | 3.1 | `lib/diagnostics-redaction.js` log redaction and feedback-note leakage prevention |
| 4 — Capability and demo groundwork | 4.1–4.5 | `lib/capability-intent.js`, case-insensitive camera-prefix filtering, parameterized mutation-guard payloads, `lib/demo-mode.js` with `live:false` fixture sensors |
| 5 — Semantics and sweep | 5.1–5.3 | `docs/backup-restore-semantics.md`, `lib/smtp-config.js`, `docs/project-amora-foundation-sweep.md` |
| A — Setup Validation | A1–A3 | Passive `GET /api/setup-checks`, auth-gated debounced retest, and the Settings card |
| B — Backup/Restore | B1–B5 | Export with manifest/checksums and auth exclusions, dry-run preview, additive apply, overwrite mode with field-scoped legacy path correction via `jsonc-parser`, and the Data Protection UI |
| C — Diagnostics bundle | C1–C2 | Redacted support ZIP endpoint and Support & Diagnostics UI with no auto-upload |
| D — Demo Mode | D1–D4 | Synthetic fixtures with provenance, isolated `DEMO_NOTES_DIR` workspace routes guarded against real `NOTES_DIR` overlap, demo read surfaces, onboarding launcher, and demo ribbon |
| E — Onboarding checklist | E1–E2 | Checklist backend with manual acks limited to manual items, plus the dashboard checklist UI |
| F — Launch extensions | planning | `docs/better-auth-passkeys-plan.md`, `docs/managed-demo-deployment.md`, `docs/api-llm-provider-plan.md` |

A late bug-fix batch corrected backup export scope to registry-owned data plus root metadata,
excluded operational roots such as `scripts/.venv`, rejected reserved restore roots, and added
export progress. It also preserved the **legacy capability default**, which remains a live
data-protection contract: backup export treats a missing `has_camera`/`has_sensors` flag as
**enabled**, so only an explicit `false` excludes that terrarium's photo or sensor artifacts
(`capabilityEnabled()` in `lib/backup-export.js`). A legacy registry entry written before those
flags existed therefore keeps its data in the archive instead of silently losing it. Measured
corrected backup: ~205 files, ~199 MB candidates, ~194 MB ZIP, ~6.5 s. Restore moved to multipart
ZIP upload to avoid base64 allocation overflow.

A restore-trust follow-up added restore summaries with counts and date spans, a View latest
restored data affordance, cache/live/partial/ambient labeling for restored sensor history in
Trends, a dedicated backup/restore CI gate, and fresh-install restore sandbox coverage. Its review
also hardened restore path validation against traversal, double-slash, and case-variant
reserved-root archives, and preserved full registry metadata on restore.

Research decisions recorded along the way: `archiver` + `yauzl` for archives, `jsonc-parser` for
exact JSON string value-token rewrites, and demo image licensing cleared while the legal
disclaimer review stayed blocked on counsel and veterinary review.

**Close-out:** Project Amora closed after PR #88 merged to `master` (`751aa0a`). Remaining items,
including file-backed restore for archives larger than the multipart limit, are regular follow-up
work rather than launch blockers.
