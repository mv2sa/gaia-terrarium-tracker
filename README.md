<p align="center"><img src="brand/gaia/full.svg" width="128" height="128" alt="Gaia emblem"></p>

# Gaia Terrarium Tracker

A local dashboard for one terrarium or many: review camera evidence, follow climate trends,
keep resident notes and measurements, and generate reports from recorded data.
Camera and sensor hardware are optional; manual-only use needs no AI provider or credential.

[![Overview showing a synthetic enclosure, probe reading, and illustrated camera frame](docs/assets/product/overview.webp)](docs/assets/product/overview.webp)
*Overview · synthetic demo data, not a real installation. [More views and capture provenance](docs/assets/product/README.md).*

## Explore the app

- **Overview & Timeline:** compare enclosure sources, review camera frames and live view, and browse notes and uploads. [UI contract](docs/features/overview-timeline.md)
- **Trends:** inspect sensor histories, target ranges, and gaps. [Chart behavior](docs/features/chart-loading.md)
- **Residents & care:** record notes, weights, and lengths. [Care records](docs/features/resident-notes.md)
- **Reports:** generate deterministic summaries and download Markdown without an AI key. Optional Keeper AI is off by default and sends only on explicit action to your selected Google or OpenAI provider. Caretaker notes, saved care sheets, and general instructions require opt-in for review; other selected fields can contain text. [Reports guide](docs/features/reports-workspace.md) · [Data flow](docs/beta-privacy-notice.md#optional-keeper-ai-what-leaves-this-installation)
- **Media & data:** build timelapses and protect enclosure records. [Timelapse](docs/features/timelapse-media-quality.md) · [Backup/restore](docs/backup-restore-semantics.md)

Monitoring support, **not veterinary advice**. Readings, images, trends, and optional AI review are
evidence for keeper review, not animal-health conclusions. [Safety and confidence](docs/safety-confidence.md).

## Quick start

For a manual-only first install, use a disposable Linux host on a trusted private network with Docker
Engine, the Compose v2 plugin (2.24.0 or later), Node.js 22, and npm. Building requires access to
public image and package sources. Follow the [install guide](docs/install.md) for private configuration,
guarded startup, and a synthetic rehearsal. See [hardware](docs/hardware/README.md) for optional
sensors and cameras, or [troubleshooting](docs/troubleshooting/README.md) for help.

## Architecture & documentation

An Express backend with domain routes and injected services serves a native-ES-module browser app.
Private data stays outside Git in per-terrarium directories; integrations follow enclosure scope.

- [Documentation guide](docs/README.md): product tour and complete contributor, agent, and operator routes.
- [Backend architecture](docs/backend-architecture.md) · [Frontend architecture](docs/frontend-architecture.md) · [Design guide](DESIGN.md)
- [Feature contracts](docs/features/) · [Source navigation: contract, code, and focused test](docs/agent/source-navigation.md)
- [Project index](docs/projects/README.md): active and completed work, decisions, and delivery history.

## Quality gates

Use the smallest relevant check while working; `npm run ci:all` is the complete pre-merge gate.
[Validation evidence](docs/agent/validation-evidence.md) explains focused versus complete checks and
which evidence is local, hosted, or deployed.

See [Contributing](CONTRIBUTING.md) for proposals and [Security](SECURITY.md) for private reporting.

## License

Free software under the [GNU GPL v3.0 or later](LICENSE) (`GPL-3.0-or-later`).
[Licensing and third-party notices](THIRD_PARTY_NOTICES.md) cover the grant, attribution, and component
exceptions.
