# Gaia Terrarium Tracker

Gaia Terrarium Tracker is a local, multi-terrarium monitoring dashboard for keeper-reviewed camera,
sensor, observation, and report evidence. It supports one enclosure or many while keeping every
terrarium's data isolated. Keepers can review camera frames and live view, track sensor trends,
keep resident notes, measurements and weights, build timelapses, download Data Reports, and back up.

It is monitoring support, not veterinary advice. Sensor, camera, and trend outputs are evidence for
keeper review, not animal-health conclusions. AI-generated care and report analysis and learned
resident detection are retired; local image-quality checks and timelapse stabilization remain as
image-processing tools, with no health inference. Read
[Safety and confidence language](docs/safety-confidence.md) to interpret findings or change care copy.

## Quick start

The default homelab install is one Docker Compose app. Camera ingestion and sensors are optional,
so a first installation can run in manual/app-only mode. No AI provider or credential is needed.

```bash
cp .env.example .env
npm run deploy:app
```

Review `.env` first if you need another port, timezone, or data path. The
[install guide](docs/install.md) covers data locations, existing installs, Local Auth, and optional
camera and sensor setup.

## Architecture

An Express backend with domain routes and injected services, a native-ES-module browser dashboard,
Docker Compose deployment, and optional external sensor/camera inputs. Private data lives outside
Git in per-terrarium directories, and integrations are scoped to the selected enclosure.

- Backend contracts and module boundaries: [Backend architecture](docs/backend-architecture.md)
- Browser runtime and UI module boundaries: [Frontend architecture](docs/frontend-architecture.md)
- Design system and accessibility: [Design guide](DESIGN.md)
- Active and completed work, with descriptions of each project: [Project index](docs/projects/README.md)

## Documentation

[Documentation guide](docs/README.md) routes contributors, agents, and operators to the smallest
relevant document set.

- Operations: [Install guide](docs/install.md), [Troubleshooting](docs/troubleshooting/README.md),
  [Hardware guide](docs/hardware/README.md), [Backup/restore](docs/backup-restore-semantics.md)
- Feature-specific UI contracts: [Feature documentation](docs/features/)
- Contract, code, and focused test for each domain: [Source navigation](docs/agent/source-navigation.md)

## Quality gates

Use the smallest relevant check while working; `npm run ci:all` is the complete pre-merge gate. See
[Validation evidence](docs/agent/validation-evidence.md) for what focused and complete checks prove
and which evidence is local, hosted, or deployed.

## License

Gaia Terrarium Tracker is free software under the [GNU GPL v3.0 or later](LICENSE) (`GPL-3.0-or-later`).
See [licensing and third-party notices](THIRD_PARTY_NOTICES.md) for the grant, attribution, and component exceptions; earlier MIT grants remain unchanged.
