# Demo fixtures

Demo Mode uses the deterministic Project Arcadia scenario. Arcadia is an isolated, rolling,
synthetic cloud-forest enclosure with a fictional Mexican alligator lizard (*Abronia graminea*) named Godofredo.

## Guarantees

- Demo terrarium ids use the `demo-` prefix.
- Fixtures contain no real animal records.
- Media is owner-authorized, metadata-stripped Cloud Forest photography and timelapse footage (`GPL-3.0-or-later`) with pinned hashes and provenance; no unredacted private photos are used.
- Fixtures contain no live Pi data.
- Fixtures contain no live AI output.
- Fixture image references use `demo://assets/<id>` and resolve only through the committed asset manifest.
- Local Auth sessions receive independent, resettable workspaces that never enter the real registry.
- Chart.js is exact-pinned, served locally, and verified with `npm run check:vendor-chart`.

## Current fixture source

`lib/demo-fixtures.js` delegates to `lib/arcadia/scenario-engine.js`, which generates:

- registry and baseline data for `demo-arcadia`.
- Godofredo's synthetic resident, plant, cleanup-crew, and care profile.
- a rolling year of deterministic observations, reports, and sensor telemetry.
- populated caretaker notes, resident notes across active and archived residents, confirmations, uploads, and report comparisons.
- provenance metadata documenting no-real-data guarantees.

`lib/arcadia/asset-manifest.js` is the single source of truth for every committed still and video.
Provisioned workspaces materialize normal application file layouts while shared source assets remain
immutable.
