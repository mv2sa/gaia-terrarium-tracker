# Near-budget audit (#594)

Proactive detection of source files, functions, bundle artifacts, and documentation approaching their
enforced ceilings, so cohesive behavior-preserving splits are scheduled **before** a gate fails and
forces rushed extraction or quality loss. Thresholds are prioritization signals, not automatic proof
that a split is correct.

## Reproduce the inventory

```bash
node scripts/audit-near-budget.js                 # concise summary
node scripts/audit-near-budget.js --markdown      # full ranked table
node scripts/audit-near-budget.js --json          # machine-readable object
node scripts/audit-near-budget.js --fail          # non-zero exit if any hotspot exists (optional cadence gate)
```

> The inventory is a direct Node command rather than an `npm` script: `package.json` is part of the
> controlled gate toolset manifest, so adding a script there forces a full toolset re-prepare. The
> direct invocation is equally reproducible.

## Enforced ceilings

| Dimension | Ceiling | Guard |
| --- | --- | --- |
| Code/CSS/HTML/test lines | soft **800**, hard **1200** | `scripts/check-file-size.js` (`.filesize-baseline.json` ratchet) |
| CSS partials | **800** hard assertion | `tests/css-build-drift.test.js` |
| Function size | **120** self-lines, **8** params | `scripts/check-complexity.js` (`.complexity-baseline.json`) |
| Bundle artifacts | per-artifact bytes (ceiling ≥ measured × 1.1; headroom is measured-relative) | `.bundle-budget.json`, `scripts/check-bundle-size.js` |
| Docs (Tier 1) | AGENTS 120, copilot 40, docs/README 60, review-planning 140 | `scripts/check-docs-size.js` |
| Docs (Tier 2) | shrink-only ratchet | `.docs-size-baseline.json` |

> **Vendored runtime assets:** Hash-pinned vendored dependencies (e.g. `vendor/chart.umd.min.js`) are reported in the inventory for visibility, but are not actionable for code splitting or budget expansion because their size cannot legitimately change without a deliberate, reviewed dependency upgrade.

**Split target: ≤ 800 lines** (the soft cap), with functions ≤ 120 self-lines / 8 params. Do not weaken
budgets, cram code, remove tests/help/error states, or flatten UI to satisfy a ceiling.

## Hotspot status (post-#741, 2.9.2)

Following the complete #741 split execution, all code files, functions, and bundle artifacts satisfy their ceilings and headroom policies:

- **Files**: 0 hotspots (every file is under the 800-line soft cap).
- **Functions**: 0 hotspots (all functions are under 120 self-lines / 8 parameters).
- **Bundles**: 0 hotspots (all three artifacts meet or exceed their 10% measured-relative headroom policy).
- **Documentation**: 4 Tier-2 docs (`README.md`, `DESIGN.md`, `docs/backend-architecture.md`, `docs/frontend-architecture.md`) sit at their shrink-only ratchet baselines; they are monitored signals, not defects.

The live inventory is reproducible with `node scripts/audit-near-budget.js --markdown`.

## Split principles

- Split by responsibility or lifecycle, never by arbitrary line ranges.
- Keep one implementation per behavior; no mirrored production logic.
- Preserve public APIs and data-integrity/safety invariants.
- Add focused tests around the extracted seam before or with the move.
- Keep generated CSS/HTML synchronized through their build scripts.
- For legitimate optimized product growth, update the artifact budget with measured rationale and
  ~10% headroom rather than degrading the result.

## Cadence

Run `node scripts/audit-near-budget.js` at the start of each milestone and before large feature work, and record
any new HIGH/CRITICAL hotspot in the relevant tracker or a follow-up issue. The existing
`check:size`, `check:complexity`, `check:bundle`, and `check:docs-size` gates remain the blocking
backstop; `node scripts/audit-near-budget.js --fail` is available if a future ratchet is desired once the hotspot count
is reduced.

## Follow-ups

All formerly broad/risky hotspots (Python sensor daemon/tests, bundle headroom, Tier-2 documentation, and oversized test files) were resolved in #741. Future milestones should monitor `node scripts/audit-near-budget.js` to ensure additions do not erode headroom.
