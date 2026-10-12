# Documentation guide

Use the smallest document set that fits the task. Project trackers retain decisions and delivery
history under project codenames (for example Blue Whale for backup and storage); they are not
general onboarding material, and the docs below describe capabilities without needing the codenames.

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
| Data Report UI or evidence | [`features/data-report.md`](features/data-report.md) |
| Tooltip or contextual help | [`features/tooltip-help.md`](features/tooltip-help.md) |
| Live camera view or camera credentials | [`features/live-camera.md`](features/live-camera.md), then [`hardware/camera.md`](hardware/camera.md) |
| Backup, restore, migration, or data rewriting | [`backup-restore-semantics.md`](backup-restore-semantics.md) |
| Sensors or hardware | [`hardware/README.md`](hardware/README.md) |

## Operators

- Start or move an installation: [`install.md`](install.md).
- Choose or deploy hardware: [`hardware/README.md`](hardware/README.md).
- Diagnose an installation: [`troubleshooting/README.md`](troubleshooting/README.md).
- Understand feature-specific UI behavior: [`features/`](features/).
