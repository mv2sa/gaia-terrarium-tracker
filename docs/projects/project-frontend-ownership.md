---
project: "Frontend Feature Ownership"
description: "Decentralize feature event listeners and establish explicit frozen ports across app controls."
status: complete
availability: "not-applicable"
availability_note: "Frontend module/control ownership refactoring and port contracts, not a separate keeper-facing feature."
current: "3.9.2 deployed from 32c82017 (image f302fc40, format 2, healthy, 0 restarts); frontend control ownership and frozen ports live in production."
next: "Maintain feature control contracts and regression coverage; execute keeper checks after refreshing the app."
updated: "2026-10-27"
---

# Project Frontend Feature Ownership

## Outcome

Establish explicit feature ownership for frontend controls, decentralizing event wiring out of the
central `public/app/features/core/event-listeners.js` monolith into dedicated feature control modules.
Replace untyped string-based service locators (`call()`, `dep()`, `action()`) with explicit, frozen
capability port contracts via `requirePorts(owner, ports, names)`.

Features fail fast at initialization when required capabilities are omitted rather than failing
silently during runtime events. All existing UI behavior, scoped fetch rewriting, dirty-state
safeguards, keyboard focus management, enclosure scope, date resolution, confirmation dialogs, and
lifecycle timing remain strictly preserved.

## Scope and Clarifications (Issue #820 Finding 1)

Issue #820 finding 1 clarifies that user feedback items 2 and 3 specifically refer to this proposed
frontend control ownership and explicit port architecture. They do **not** refer to edge, hardware,
or storage findings:

- **Targeted migration scope**: Decoupling control event listeners from `event-listeners.js` into
  feature modules (`timelapse-controls.js`, `caretaker-controls.js`, settings, terrarium manager,
  onboarding, backup-restore, residents) and establishing frozen port dependencies on `render-status.js`
  and `caretaker-modal.js`.
- **Measured string locator reduction**: Across the migrated control modules, all 76 string service
  locator lookups were eliminated (now zero), replaced by explicit callback and port bindings.
   The remaining 274 literal-first and 31 context-first lookups across older feature internals remain
   intentionally outside this milestone's scope (305 total, down from 381).
- **Storage and persistence invariant**: Persisted observations remain append-only JSONL files. No
  database migration or canonical storage rewrite is involved.
- **Edge and hardware invariant**: Sensor acquisition, hardware communication, and edge runtime
  contracts remain unchanged.

## Architectural Decisions and Rejected Alternatives

During architectural investigation, alternative proposals were evaluated against empirical repository
evidence and rejected:

1. **Reject framework / HTML rewrite**:
   - *Investigation*: The frontend consists of 146 native ES modules that evaluate directly in the
     browser with zero build step required for dev reload.
   - *Finding*: There is no demonstrated runtime or maintainability payoff from introducing an
     intermediate framework runtime or rewriting the HTML partial architecture.
2. **Reject canonical JSONL storage migration**:
   - *Investigation*: Persisted `*-observations.jsonl` data provides a verifiable, append-only historical
     ledger, while SQLite read projections already handle indexed query access where needed.
   - *Finding*: A migration adds compatibility, raw-byte preservation and recovery obligations
      without a demonstrated need to replace the existing persistence contract.
3. **Reject general computer vision (CV) service**:
   - *Investigation*: Timelapse quality uses one Python worker per scan and a rebuildable SQLite
      cache to avoid repeated frame decoding.
   - *Finding*: No measured startup-latency or reliability problem currently justifies adding a
      persistent computer vision service daemon.
4. **Reject blanket gate removal**:
   - *Investigation*: Structural verification and linting execute in approximately 18 seconds total.
   - *Finding*: Blanket removal of QA gates yields negligible developer-time savings while removing
     essential regression safeguards for animal welfare and sensor history contracts.
5. **Defer Raspberry Pi packaging**:
   - Packaging and container optimizations for low-power edge hardware are deferred to a dedicated
     hardware deployment tracking initiative.
6. **Preserve budget signals and limits**:
   - The 800-line soft budget serves as a proximity signal to detect module expansion early, not an
     automatic cleanup mandate. The 1200-line hard limit remains strictly enforced.

## Ownership and Integration Scope

Control wiring is partitioned cleanly across ownership domains:

- **Migrated feature modules**:
  - `core/timelapse-controls.js`: owns timelapse generation, locking, speed, and filter synchronization.
  - `core/render-status.js`: validates explicit ports (`apiPathForTerrarium`, `getActiveTerrarium`,
    `getTerrariumName`, `showToast`, `showConfirmDialog`).
  - `observations/caretaker-controls.js`: owns caretaker modal toggle, focus trap, and note submission.
  - `core/caretaker-modal.js`: direct `unlockBodyScroll` import.
  - `settings/index.js`: owns settings subpage, collapsible, branding, baseline, and sensor assignment wiring.
  - `terrarium-manager`, `onboarding`, `backup-restore`, `residents`: export explicit `bind*Controls(ctx, ports, { signal })`.
- **Shell listener routing**:
  - `core/event-listeners.js` retains only shell-owned routing via `bindShellListeners(ctx, ports, { signal })`:
    date change, tab navigation, popstate history, and lightbox keyboard/escape traps with 22 required ports.
- **Composition root & lifecycle**:
  - `public/app.js` coordinates feature binding via once-only `bindAppControls(ctx, { signal })`.
    Moved event listeners own their abort signal lifecycle, while preexisting feature module contexts
    and legacy setup handlers remain in place.
  - Unload guards register in deterministic sequence: `settings-unsaved`, followed by `data-protection`,
    followed by `caretaker-note`, and finally `timelapse-render`.
- **Registration cleanup status**:
  - Parent AST inspection measures 177 context registrations before and 110 after (173 and 106 unique
     names). Required chart colour, temperature-delta and target-format ports remain registered; a
     focused regression pins these capabilities even where legacy consumers have lossy fallbacks.
  - `public/app.js` shrank from 708 to 613 lines; `event-listeners.js` from 814 to 215. These measure
     reduced integration bookkeeping, not a measured feature-delivery or runtime speedup.
  - Baseline helper test coverage contracts were restored with explicit imports for 8 public helpers
    (while `addDescRow` and `addMistRow` remain private), preserving durable test coverage contracts.

Detailed contract signatures and lifecycle ordering are documented in
[`docs/features/retained-frontend.md`](../features/retained-frontend.md#feature-control-ownership-and-explicit-port-contracts).

## Milestone Ledger

| Milestone | Status | Evidence |
| --- | --- | --- |
| M1: Explicit Port Contract | Complete (#854) | `core/ports.js` `requirePorts` validated via `explicit-ports-contract.vitest.js`. |
| M2: Shell Routing Extraction | Complete (#854) | `core/event-listeners.js` zero string locators validated via `event-listeners-seam.vitest.js`. |
| M3: Composition Root Binding | Complete (#854) | `public/app.js` coordinates once-only binding; `app-control-binding.vitest.js` passes. |
| M4: Contract Verification Suite | Complete (#854) | Integration, feature controls, scoped fetch and draft/focus regression suites pass. |
| M5: Multi-lane Reconciliation | Complete (#854) | Source candidate `3863e13e` merged into master as `40b6c768`; full 39-command gate passed; hosted CI 37101147719 passed on attempt 1. |
| M6: Production Delivery | Delivered (3.9.2) | Version 3.9.2 published and deployed; production observable outcome verified in container `f302fc40` at `2026-10-03T07:34:09.003Z`. |

## Verification and delivery evidence

- Source candidate `3863e13e238190efe531ecaa00e0e437b4a32f86` was merged into master as
  `40b6c768d62b8f30db783a6d648ee5571aa2eddc` (tree `91a922f98c16e0fe466c953dce8b7bdfa1d2891f`)
  following PR #854.
- Oracle Gate 1 attempt 2 approved B1–B4. Repository PR review recorded independent specialist approval
  as a GitHub author comment rather than impersonated external approval.
- Parent executed the full 39-command strict gate after fresh Pillow local toolset prewarm (initial
  commands passed but integrity rejected un-prewarmed toolset; valid receipt run
  `131b4eac-4bd0-48ce-b501-75d80a281bce` passed 39/39 commands, wall time 766.41s); parent receipt reuse
  and normal pre-push were accepted.
- Source UI visual baselines remain completely unchanged: 57 standard, 2 Arcadia, 13 Evergreen; browser
  smoke passes 167 standard, 2 Arcadia, 12 Evergreen, 7 Owner.
- Feature branch and worktree were cleaned up with ancestor proof; primary checkout is clean on master
  `40b6c768`.
- Hosted CI workflow run [37101147719](https://github.com/mv2sa/terrarium-tracker/actions/runs/37101147719)
  passed all four jobs on attempt 1 at exact merged source `40b6c768`; the parent verified the final
  run and job conclusions through the GitHub API.
- Issue #820 was closed as completed on 2026-10-03T06:54:41Z with architectural decisions recorded.
- Version 3.9.2 was reserved using the official release CLI at `2026-10-03T06:52:02.238Z` from source
  revision `32c82017e0b736c5bcd05347d1fa8fff5e7cf576`. Production builds pinned source `32c82017`.
- Multi-arch 3.9.2 container images were built, verified, published to both GHCR namespaces, and
  deployed app-only at `2026-10-03T07:34:09.003Z` alongside #853.
- Production outcome verified live: container running at index
  `sha256:f302fc40d2bd4da7b728c30d16e2f4c69ebaad9540cb727cbb657e7c21c25bf9`, user `10001:10001`,
  0 restarts, `/api/version` returns 200 with version 3.9.2, source `32c82017`, and format 2.
- Full release artifact digests, OCI dual publication proof, pre-deployment database and file backups,
  and container cutover steps are recorded in canonical release companion
  [`docs/projects/project-resident-measurements.md`](project-resident-measurements.md#392-publication-and-deployment).
- Software rollback remains verified 3.9.1 (`sha256:c92edca6c144ee11248717718b56633e55abc2397ff381d104f1ad5fe5f9057b`),
  distinct from same-version namespace fallback `f302fc40`.
