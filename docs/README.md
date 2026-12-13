<p align="center"><img src="../brand/gaia/full.svg" width="96" height="96" alt="Gaia emblem"></p>

# Documentation guide

Gaia Terrarium Tracker · [Install](install.md) · [Safety and confidence](safety-confidence.md) · [Product introduction](../README.md)

## Product tour

Current UI with synthetic Arcadia records and owner-authorized Cloud Forest media. Expand a view; select an image for full resolution.

<details><summary><strong>Overview</strong> — enclosure sources, probe readings, and camera evidence</summary>

[![Overview with synthetic telemetry and real Cloud Forest enclosure photo](assets/product/overview.webp)](assets/product/overview.webp)

</details>
<details><summary><strong>Timelapse</strong> — real Gaia Cloud Forest timelapse clip</summary>

[![Looping preview of a real Gaia Cloud Forest terrarium timelapse](assets/product/timelapse-preview.webp)](../public/demo/arcadia/media/arcadia-timelapse-clip.mp4)
</details>
<details><summary><strong>Trends</strong> — temperature, humidity, gradients, and visible data limits</summary>

[![Four full-width sensor charts showing synthetic daily variation, target bands and coverage qualifiers](assets/product/trends.webp)](assets/product/trends.webp)
</details>
<details><summary><strong>Reports</strong> — on-demand summaries and complete Markdown downloads</summary>

[![Generated synthetic report showing dates, climate readings, and measurement coverage](assets/product/reports.webp)](assets/product/reports.webp)
</details>

[Capture provenance and refresh](assets/product/README.md). Use the smallest document set below;
project codenames, decisions, and delivery history belong in [project trackers](projects/README.md).

## Contributors and agents

| Task | Read |
| --- | --- |
| Any repository change | [`AGENTS.md`](../AGENTS.md) |
| Review or substantial plan | [`agent/review-planning-guide.md`](agent/review-planning-guide.md) |
| Find the contract, code, and focused test for a domain | [`agent/source-navigation.md`](agent/source-navigation.md) |
| Work inside `lib/`, `routes/`, `public/`, `sensors/`, `vision/`, or `docs/projects/` | that directory's `AGENTS.md` |
| Decide what a validation result proves (full gate, receipt, focused vs complete) | [`agent/validation-evidence.md`](agent/validation-evidence.md), then [`agent/gate-ladder.md`](agent/gate-ladder.md) |
| Structural or budget work | [`agent/near-budget-audit.md`](agent/near-budget-audit.md) |
| Named project | [`projects/README.md`](projects/README.md), then that project's tracker |
| Backend | [`backend-architecture.md`](backend-architecture.md) |
| Frontend | [`frontend-architecture.md`](frontend-architecture.md) |
| UI or design | [`../DESIGN.md`](../DESIGN.md), then the relevant [`features/`](features/) contract |
| AI, care, reports, or vision copy | [`safety-confidence.md`](safety-confidence.md) |
| Reports workspace or optional AI review | [`features/reports-workspace.md`](features/reports-workspace.md), then [`features/keeper-ai-review.md`](features/keeper-ai-review.md) |
| Fleet review | [`features/keeper-ai-fleet-review.md`](features/keeper-ai-fleet-review.md) |
| Data Report UI or evidence | [`features/data-report.md`](features/data-report.md) |
| Tooltip or contextual help | [`features/tooltip-help.md`](features/tooltip-help.md) |
| Live camera view or camera credentials | [`features/live-camera.md`](features/live-camera.md), then [`hardware/camera.md`](hardware/camera.md) |
| Backup, restore, migration, or data rewriting | [`backup-restore-semantics.md`](backup-restore-semantics.md) |
| Sensors or hardware | [`hardware/README.md`](hardware/README.md) |

## Operators

- Start/move an installation: [`install.md`](install.md); validate, deliver or update: [`operations/delivery.md`](operations/delivery.md); dependency waves: [`operations/dependency-upgrades.md`](operations/dependency-upgrades.md).
- Choose or deploy hardware: [`hardware/README.md`](hardware/README.md).
- Diagnose an installation: [`troubleshooting/README.md`](troubleshooting/README.md).
- Understand feature-specific UI behavior: [`features/`](features/).
