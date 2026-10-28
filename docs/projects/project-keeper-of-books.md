---
project: "Keeper of Books"
description: "Canonical repository documentation migration and cleanup."
status: complete
availability: "not-applicable"
availability_note: "Repository documentation migration history, not an application capability."
current: "Closed after PR #182"
next: "None"
updated: "2026-10-27"
---

# Project Keeper of Books — Tracker

> **STATUS: ✅ COMPLETE / CLOSED (2026-07-11).** PR #182 established the repository as the
> canonical documentation home. The vault handoff replaced migrated sources with pointers,
> retained the private visual archive, and deleted only the three approved disposable files.

## Problem and goal

The private Obsidian vault contained the project's durable documentation alongside stale plans,
duplicates, walkthroughs, and private operational material. Keeper of Books audited every Markdown
source under `terrarium-tracker/` plus the 20 Picasso PNGs, reconciled durable claims against code,
tests, repository docs, and history, and made the repository the sole public-ready source of truth.

Success required a recorded disposition for all 16 Markdown sources and the screenshot group;
durable trackers, decisions, reports, schemas, and architecture facts needed canonical homes;
stale or duplicate material needed consolidation, historical labeling, pointers, justified private
retention, or explicitly approved deletion. No private paths, hosts, credentials, live animal data,
real screenshots, unnecessary identity details, or Obsidian-only links could enter repository docs.

## Durable decisions and operating contract

| Decision | Outcome |
| --- | --- |
| Scope | Audit the complete vault `terrarium-tracker/` tree, including binary assets. |
| Canonical home | Durable documentation belongs in this repository; the vault has pointers, not competing editable copies. |
| Historical material | Preserve durable trackers, decisions, retrospectives, final reports, and unique rationale; omit disposable process prose. |
| Consolidation | Merge unique decisions into canonical trackers/manifests rather than retaining duplicate plans. |
| Picasso | Migrate a sanitized tracker; retain the dated visual audit and all live-data screenshots privately. |
| Vault handoff | Merge the app documentation first, then update the vault in a separate commit. |
| Deletions | Only `planning.md`, `todo.md`, and `logs/walkthrough-url-persistence.md` were approved for deletion. |
| Code findings | Confirmed defects belong in separately reviewed follow-up PRs, not the documentation migration. |

Allowed dispositions are `MIGRATE_NEW`, `MERGE_EXISTING`, `HISTORICAL_REPO`, `POINTER`,
`PRIVATE_APPENDIX`, `PRIVATE_ARCHIVE`, `DELETE_APPROVED`, and `FOLLOW_UP`. Every audit row records
the source, final disposition, canonical destination, and sanitization result. The exhaustive real
resident/enclosure/species/camera denylist stays in a private session artifact; repository records
only categories, counts, and synthetic substitutions. Automated scanning is advisory; a manual
Biologist/Opus privacy pass remains mandatory because prose, context, and images cannot be proven
safe by grep alone.

## Sanitization and privacy contract

Every migrated document must satisfy these rules:

1. Never copy credentials, tokens, passwords, API keys, setup tokens, cookies, credential-bearing
   URLs, or secret fragments; generalize references to the documented configuration mechanism.
2. Replace personal absolute paths and mounts with repository-relative paths or placeholders such
   as `<NOTES_DIR>` and `<TERRARIUM_ID>`. Remove private hostnames, IPs, camera identifiers,
   network topology, and personal server details unless already part of a canonical public contract.
3. Remove real resident names, enclosure names, observations, care actions, sensor values, reports,
   real-animal schedules, and species-identifying operational details. Use clearly synthetic generic
   examples that preserve schema meaning without presenting real observations.
4. Do not migrate Picasso screenshots or images containing live application data; use synthetic or
   style-guide baselines for visual references.
5. Remove session UUIDs, private worktree paths, ephemeral transcripts, and unnecessary personal
   identity references. Public PR numbers and commit hashes may remain for durable provenance.
6. Convert Obsidian wikilinks and embeds to valid repository-relative Markdown links; remove links
   to private vault paths and assets.
7. Reconcile names, paths, APIs, defaults, status, and acceptance claims against the latest target
   branch. Mark historical plans, manifests, and audits clearly; never present a historical plan as
   current behavior.
8. Merge unique content into an existing canonical document where one exists; do not create a
   second standalone source of truth.

## Final disposition ledger

| KOB ID | Source | Final disposition | Canonical destination |
| --- | --- | --- | --- |
| KOB-001 | `planning.md` | `DELETE_APPROVED` | `docs/frontend-architecture.md` (URL-state contract) |
| KOB-002 | `todo.md` | `DELETE_APPROVED` | None |
| KOB-003 | `compact_header_decisions.md` | `MERGE_EXISTING` | `DESIGN.md` |
| KOB-004 | `multi_enclosure_generalization.md` | `MERGE_EXISTING` | `docs/backend-architecture.md` |
| KOB-005 | `visual-ux-audit-2026-06-28.md` | `PRIVATE_ARCHIVE` | None; Picasso tracker preserves sanitized outcome |
| KOB-006 | `amora/project-amora.md` | `MIGRATE_NEW` | `docs/projects/project-amora.md` |
| KOB-007 | `fat-suit/project-fat-suit.md` | `MIGRATE_NEW` | `docs/fat-suit/project-fat-suit.md` |
| KOB-008 | `fat-suit/plan.md` | `MERGE_EXISTING` | `docs/fat-suit/project-fat-suit.md` |
| KOB-009 | `fat-suit/audit.md` | `POINTER` | `docs/fat-suit/audit.md` |
| KOB-010 | `fat-suit/final-report.md` | `MIGRATE_NEW` | `docs/fat-suit/final-report.md` |
| KOB-011 | `logs/walkthrough-caretaker-notes.md` | `MIGRATE_NEW` | `docs/walkthrough-caretaker-notes.md` |
| KOB-012 | `logs/walkthrough-url-persistence.md` | `DELETE_APPROVED` | `docs/frontend-architecture.md` (URL-state contract) |
| KOB-013 | `oracle/fuel-efficiency-plan.md` | `MERGE_EXISTING` | `docs/api-llm-provider-plan.md` |
| KOB-014 | `oracle/project-oracle.md` | `POINTER` | `docs/projects/project-oracle.md` |
| KOB-015 | `sane-tiger/project-sane-tiger.md` | `MIGRATE_NEW` | `docs/projects/project-sane-tiger.md` |
| KOB-016 | `picasso/plan.md` | `MIGRATE_NEW` | `docs/projects/project-picasso.md` |
| KOB-A01 | `picasso/screenshots/*.png` (20 files) | `PRIVATE_ARCHIVE` | None; synthetic/style-guide assets only |

Sanitization was applied as follows: KOB-001, 004, 006, 007, 009, 011, and 015 had personal
paths removed; KOB-004 additionally removed LAN addresses, email, and real enclosure/resident
names, using generic terrarium examples; KOB-009 received a historical banner; KOB-011 replaced
a real resident name with a generic term; KOB-015 removed email and private repository references;
KOB-016 removed real display names, Obsidian links, and all screenshots; KOB-005 and KOB-A01 kept
private visual/live-data material out of the repository. KOB-002, 003, 008, 010, 012, 013, and
014 required no additional migrated sensitive content.

## Validation and review evidence

The migration validation included Markdown lint, size-ratchet, `git diff --check`, privacy/path/
identifier scans, relative-link and vault-link checks, screenshot and live-data checks, Obsidian
link checks, and reconciliation of code/API/schema/default/status claims. The final recorded gates
were:

- `npm run lint:md` — 46 files, 0 errors.
- `npm run check:size` — ratchet passed.
- `npm run check:deadcode` — 0 findings, ratchet passed.
- `npm test` — 94 suites, 1211 tests passed, 100% coverage.
- Privacy sweep for paths, IPs, emails, and identifiers — no PR-introduced leaks.

### Review rounds for PR #182

| Round | Commit | Outcome |
| --- | --- | --- |
| 1 | `d9b98fc` | Opus 4.8 found privacy leaks, missing Picasso migration, duplicate Fat Suit plan, stale links, and inaccurate KOB-009; changes required. |
| 2 | `7df4836` | Blocking privacy/content findings resolved; remaining issues were unchecked DoD/validation, Fat Suit path contradiction, and inaccurate KOB-015 substitution claim. |
| 3 | `16b487a` | DoD and validation recorded; Fat Suit path and KOB-015 wording corrected. Final Opus 4.8 review approved with no actionable issues. |

The final review covered privacy, migration accuracy, cross-links, disposition integrity, stale vs
current claims, and all seven project personas. No confirmed code defects remained open after the
final audit. Historical line references are labeled historical rather than treated as code fixes.

## Close-out record

- **Documentation migration:** PR #182, merged as commit `16b487a`.
- **Vault handoff:** `mv2sa/obsidian-planning` commit `5265b46`.
- **Vault result:** Migrated documents are concise canonical pointers; the dated visual audit and
  20 Picasso screenshots remain private historical assets.
- **Approved deletions:** `planning.md`, `todo.md`, and `logs/walkthrough-url-persistence.md`.
- **Cross-repo verification:** All 14 canonical pointer targets resolve on Terrarium Tracker
  `master`; no Obsidian wikilinks target removed notes and no competing editable canonical copies
  remain.
- **Final disposition:** All 16 Markdown sources and the screenshot group were audited, migrated
  or retained as recorded above, and the tracker is complete and closed.
