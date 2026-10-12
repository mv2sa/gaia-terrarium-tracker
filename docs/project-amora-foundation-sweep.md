# Project Amora foundation sweep

This document closes the remaining foundation follow-ups that do not require new runtime routes. It records the review-gate pattern used during execution and freezes support/doc/storage rules for later implementation PRs.

## Review gates used

Project Amora implementation PRs used targeted high-capability review before commit for security/data-integrity sensitive surfaces:

| Area | Review focus |
| --- | --- |
| Archive helper | zip-slip, symlink escapes, archive-wide limits, portability. |
| Pi fetch helper | behavior equivalence, fixture/live-disable hooks. |
| Safety language | detector-score wording, not-veterinary-advice, forbidden certainty phrases. |
| Env/Compose | install correctness, private path/IP removal, optional `.env`, port mapping. |
| Install/hardware/troubleshooting docs | privacy, accuracy, supportability. |
| Local Auth bootstrap/gate/data protection | token secrecy, session cookies, setup flow, path protection. |
| Diagnostics redaction | secret/path/IP redaction, feedback-note leakage, sensor connectivity wording. |
| Demo guards | fixture-only Pi behavior, demo id fail-closed isolation. |

Future Amora PRs should keep this pattern: run focused review for auth, restore, diagnostics bundle, demo isolation, and any route that reads/writes real terrarium records.

## Canonical docs/help-link strategy

Use stable repo docs as contextual help targets instead of scattering one-off prose:

| User need | Canonical target |
| --- | --- |
| First install / `.env` / Compose | `docs/install.md` |
| Setup Validation | `GET /api/setup-checks` plus `docs/install.md` and troubleshooting docs |
| Safety/confidence language | `docs/safety-confidence.md` |
| Hardware/BOM/wiring/camera contract | `docs/hardware/README.md` |
| Troubleshooting / escalation bundles | `docs/troubleshooting/README.md` |
| Backup/restore semantics | `docs/backup-restore-semantics.md` |
| Auth implementation constraints | `docs/auth-spike.md` |
| Frontend modularization | `docs/frontend-architecture.md` |

App UI links should prefer these targets and use contextual anchors later if/when sections become long enough to need them. Avoid linking directly to private vault notes, local host paths, or session-state files from the product UI.

## Agent-history scope

`GET /api/agent-history` is a local owner troubleshooting/convenience endpoint. It must not become a public support-bundle default and must not be used as canonical product documentation.

Rules:

- Treat agent-history transcript paths and contents as private local operations data.
- Do not include raw agent history in diagnostics bundles.
- If a future support flow references agent history, include only redacted counts/statuses by default.
- Public docs should describe durable behavior directly rather than relying on historical agent transcripts.

## Storage write error surfacing

Later restore/backup/setup-validation PRs should keep the current direction: storage write failures are surfaced as explicit errors, not success-shaped fallbacks.

Rules:

- Atomic write helpers may use temp+rename, but callers must report failed writes to the route/user.
- Restore apply must distinguish dry-run success from write/apply success.
- Partial restore failures must list written/skipped/failed paths.
- Auth storage/bootstrap failures should stop startup or fail the specific auth operation; do not silently create unauthenticated access.
- Diagnostics/support bundles may report redacted storage errors but must not include raw private records.

## Remaining blocked item

Legal/liability review remains blocked on real legal/veterinary review. Until then, product copy should keep using the conservative monitoring-support/not-veterinary-advice language in `docs/safety-confidence.md`.
