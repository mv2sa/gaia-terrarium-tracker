# Project plan index

This is the navigation and status index for durable project plans. The linked tracker remains the
source of truth for scope, decisions, milestones, dependencies, and completion evidence.

Agents must read this index before starting project planning or execution, then read the canonical
tracker for the relevant project.

## Projects

<!-- project-index:start -->
## In progress

| Project | Description | Status | Current | Next | Updated | Canonical tracker |
| --- | --- | --- | --- | --- | --- | --- |
| Agent Enablement | Reliable agent worktrees, validation concurrency, continuation, and repository guidance. | Paused | AE-00 plan frozen; AE-01 external-worktree and Jest discovery hygiene delivered; later milestones deferred. | Paused until the Owner authorizes AE-02 validation admission; keep heavy validation serialized meanwhile. | 2026-10-12 | [Project Agent Enablement](project-agent-enablement.md) |
| Amora 2.0 | Staged closed-beta readiness for less-technical hobbyists. | Paused | A2-00–A2-11 merged; internal dual-GHCR releases active; passkey/auth staging merged; participant distribution and release stages paused. | Paused awaiting owner authorization for passkey activation, hosted demo deployment (Stage 1), or signed participant release distribution. | 2026-10-02 | [Project Amora 2.0](project-amora-2.md) |
| Babylon | Local smart-outlet automation, schedule synchronization, and hardware qualification. | Active | Hardware provisioning: compare five-outlet costs and qualify direct-LAN plugs or strips; no control implementation yet. | Select and obtain a region/load-compatible bench candidate; verify local schedules, bounded pulses, and outage recovery. | 2026-10-03 | [Project Babylon](project-babylon.md) |
| Blue Whale | Scalable backup, storage, and disaster recovery. | Active | C08-a delivered in 3.15.0: native, gate and rollout proofs verified; unexplained availability-stall follow-up retained | Owner read-only version/CLI verification; C08-b needs a new scoped dispatch; all operational holds unchanged | 2026-10-24 | [Project Blue Whale](project-blue-whale.md) |
| Chronos | Consolidate current schemas and compatibility without losing historical data or backup recovery. | Active | V10/v2/v5 and role guard pass; integrated ci:all passed (63803f3e); PR/merge closeout remains. | Merge the reviewed PR and verify closeout; preserve v1 readers and all Blue Whale holds. | 2026-10-27 | [Project Chronos](project-chronos.md) |
| Evergreen | Resident lifecycle, keeper continuity, and a compatibility-safe Gaia rename. | Paused | 3.16.0/0e8cab93 deployed healthy; new_v2 canonical family (151 paths) and new-v1 snapshot verified; EV-05 owner acceptance/rename remain held. | Owner read-only header/splash/icon checks, separate EV-05 acceptance/rename decision, and primary staged-overlap reconciliation; unrelated holds stay. | 2026-10-19 | [Project Evergreen](project-evergreen.md) |
| Gandalf | Intelligent, cohesive local testing, early failures, flake detection and isolated owner previews. | Active | GD-00–GD-07 and review fixes pass 42-command ci:all (63803f3e); PR/merge closeout remains. | Complete PR review/merge and cleanup; mirror launch stays fail-closed pending an immutable artifact and trusted verifier. | 2026-10-27 | [Project Gandalf](project-gandalf.md) |
| Ghost Edits | Resolve #969 false unsaved-change warnings while preserving genuine drafts and active work. | Paused | 3.16.4 deployed and verified healthy; closeout gated merge/cleanup pending, then physical Owner recurrence verification. | Owner checks untouched Settings/navigation/reload and genuine edits on the affected device; report static diagnostic references only. | 2026-10-20 | [Project Ghost Edits](project-ghost-edits.md) |
| Keeper AI | Deterministic reports workspace with bounded optional Gemini review. | Active | 3.16.12 deployed healthy; Reports progress/yield/footer correction verified by 101 postchecks; #983 awaits Owner acceptance. | Owner reloads the affected device, checks the version footer and a 90-day Reports run; keep #983 open until accepted. | 2026-10-26 | [Project Keeper AI](project-keeper-ai.md) |
| Mugshot | Uploaded terrarium icon images and branding. | Proposed | Proposed terrarium icon branding; non-blocking optional lane held under current roadmap priorities. | Run MG-00 image dependency spike (sharp/multi-arch) when prioritized and authorized. | 2026-10-02 | [Project Mugshot](project-mugshot.md) |
| Picasso Yoga | Fluid responsive layout and viewport regression coverage. | Paused | Paused; full-site responsive/accessibility pass deferred until feature UI stabilization. | Resume site-wide fluid layout pass (PY-00) when authorized following UI stabilization. | 2026-10-02 | [Project Picasso Yoga](project-picasso-yoga.md) |
| Silly Eye | Guided, verified camera ingestion and health. | Paused | Paused; SE-00 research complete; sidecar selection awaits real Reolink hardware bench testing. | Awaiting owner-controlled Reolink FTPS/FTP hardware bench before sidecar selection. | 2026-10-02 | [Project Silly Eye](project-silly-eye.md) |
| Stargate | Transactional email verification and account recovery. | Paused | SG-01, SG-02a/b, SG-03, SG-04 merged; invited activation dormant behind default-off flag; activation gate paused. | Paused awaiting owner authorization to complete the release gate and enable AUTH_V2_INVITED_ACTIVATION. | 2026-10-02 | [Project Stargate](project-stargate.md) |

## Completed archive

| Project | Description | Updated | Canonical tracker |
| --- | --- | --- | --- |
| Amora | Homelab-first launch and operational hardening. | 2026-07-12 | [Project Amora](project-amora.md) |
| Arcadia | Polished, isolated, deterministic full-dashboard demo and E2E scenario. | 2026-07-13 | [Project Arcadia](project-arcadia.md) |
| Blue Ribbon | Photo award scoring and ranking hardening. | 2026-07-12 | [Project Blue Ribbon](project-blue-ribbon.md) |
| Documentation and Licensing | Newcomer-friendly documentation, clearer validation guidance, and GPL-3.0-or-later licensing. | 2026-10-11 | [Project Documentation and Licensing](project-documentation-licensing.md) |
| Ecdysis | Gaia shedding unnecessary complexity. | 2026-09-22 | [Project Ecdysis](project-ecdysis.md) |
| Frontend Feature Ownership | Decentralize feature event listeners and establish explicit frozen ports across app controls. | 2026-10-03 | [Project Frontend Feature Ownership](project-frontend-ownership.md) |
| Gaia Logo Navigation | Reliable loading branding, a larger splash, and guarded header navigation to Overview. | 2026-10-10 | [Project Gaia Logo Navigation](project-gaia-logo-navigation.md) |
| Iris | Live camera view on the Overview with honest snapshot fallback. | 2026-10-02 | [Project Iris](project-iris.md) |
| Keeper of Books | Canonical repository documentation migration and cleanup. | 2026-07-12 | [Project Keeper of Books](project-keeper-of-books.md) |
| Logbook | Resident-linked keeper notes and an optional keeper-set resident weight target. | 2026-10-01 | [Project Logbook](project-logbook.md) |
| Looking Glass | Fuel-bounded, reference-linked LLM resident identity evaluation. | 2026-08-06 | [Project Looking Glass](project-looking-glass.md) |
| Mind Eye | Generic, data-safe computer-vision foundation. | 2026-10-02 | [Project Mind Eye](project-mind-eye.md) |
| Oracle | Provider-agnostic LLM routing and automation. | 2026-09-22 | [Project Oracle](project-oracle.md) |
| Picasso | Design-system consistency, accessibility, and visual regression. | 2026-10-19 | [Project Picasso](project-picasso.md) |
| Redline | Accessible, consistent form validation error indication across all forms. | 2026-07-21 | [Project Redline](project-redline.md) |
| Repository Context | Scoped agent guidance, source navigation, and tracker execution briefs. | 2026-10-11 | [Project Repository Context](project-repository-context.md) |
| Resident Measurements | Manual, explicitly attributed resident length measurements with series-aware history and export. | 2026-10-09 | [Project Resident Measurements](project-resident-measurements.md) |
| Roadrunner | Halve uncached local full-gate wall time without weakening any gate. | 2026-10-01 | [Project Roadrunner](project-roadrunner.md) |
| Sane Tiger | Blocking quality gates and structural regression ratchets. | 2026-07-12 | [Project Sane Tiger](project-sane-tiger.md) |
| Space Scrap | Lower-cost sensor-controller research and replication guidance. | 2026-07-12 | [Project Space Scrap](project-space-scrap.md) |
| Telemetry Evidence | Compile historical sensor evidence into downloadable reports. | 2026-09-06 | [Project Telemetry Evidence](project-telemetry-evidence.md) |
| Timelapse Completeness | Preserve selected timelapse frames and explain rendered range, exclusions, and sampling. | 2026-10-12 | [Project Timelapse Completeness](project-timelapse-completeness.md) |
| Timelapse Stabilization | Default-on selective render-stage 2D stabilization for timelapses using existing frame selections. | 2026-10-11 | [Project Timelapse Stabilization](project-timelapse-stabilization.md) |
| Timelapse Visual Polish | Consistent Timelapse action links and compact, balanced collapsed date-range controls. | 2026-10-13 | [Project Timelapse Visual Polish](project-timelapse-visual-polish.md) |
| Trends Theme Accents | Resolve #970 empty trends pill and align #971 timeline theme accents and heading tokens. | 2026-10-20 | [Project Trends Theme Accents](project-trends-theme-accents.md) |
<!-- project-index:end -->

## Maintenance contract

- **Starting a project:** create `docs/projects/project-<slug>.md` with the required metadata, then
  run `npm run update:project-index` and commit both files.
- **Executing a project:** update metadata and the milestone ledger in every milestone PR, then
  regenerate the index.
- **Pausing or closing a project:** update the tracker metadata and regenerate this index before
  merge, including any remaining follow-up work.
- **Avoiding drift:** do not edit the generated table manually or copy plans into it.
- **Keeping context small:** `current` and `next` are index summaries of 160 characters or fewer;
  retain detailed status, decisions, dependencies, and evidence in the tracker body.
- **Keeping history useful:** retain completed trackers as durable decision and delivery records;
  do not remove their index entries.
