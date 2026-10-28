---
project: "Telemetry Evidence"
description: "Compile historical sensor evidence into downloadable reports."
status: complete
availability: "current"
availability_note: "Deterministic sensor coverage, target excursions and event-response evidence remain in Data Report and Reports."
current: "Release 2.1.36 is live with exclusion and event-response evidence verified"
next: "None; retain evidence and address only newly scoped follow-up work"
updated: "2026-10-27"
---

# Project Telemetry Evidence

## Outcome

The existing downloadable Data Report should explain where and for how long measured environmental
conditions occurred, while exposing missing sensor coverage and preserving the distinction between
air and surface measurements. It remains a deterministic evidence export, not a veterinary conclusion
or automatic care recommendation.

## Scope

- Compile existing historical sensor rows on demand when `GET /api/context-dump` is requested.
- Preserve the current Markdown download UI and response shape.
- Use arbitrary terrariums and logical sensor series; never identify history by mux channel.
- Report rolling 24-hour, seven-local-date, and selected 3/7/14/30-day evidence windows where
  applicable.
- Show per-probe/per-metric coverage, gaps, cadence, lights-on/off statistics, species-neutral
  temperature-band durations, lights-on RH threshold durations, and local-hour profiles.
- Show schedule-aligned response evidence for current saved main-light, UVB, fog, mist/rain, and fan
  schedules, applied retrospectively with disclosure that schedule history is absent.
- State that supported SHT31 probes measure local air temperature/RH, not surface temperature.

## Non-goals

- New probe-placement persistence or Settings UI.
- Care-profile comparison, welfare classification, alerts, or automatic recommendations.
- Event-response causality, surface-temperature inference, or historical schedule reconstruction.
- A new telemetry endpoint, chart surface, PDF, or CSV export.

## Decisions

| Decision | Rationale |
| --- | --- |
| Calculate from raw history on demand | The app already stores the needed telemetry; new persistence would be disproportionate. |
| Keep calculations per logical series and metric | Temperature and RH may have independent gaps, and mux channel is not history identity. |
| Do not bridge intervals over twice observed cadence | Unknown time must remain unknown rather than being assigned to a band. |
| Use covered duration for band percentages | Sample counts overstate conditions when cadence varies or data is missing. |
| Use the current saved lighting schedule with disclosure | Historical schedule revisions do not exist, so retrospective use must be explicit. |
| Treat all current SHT31 telemetry as air measurements | The verified hardware measures local air temperature/RH; labels such as “Bask” do not make it a surface probe. |
| Reuse canonical event and metric builders | Event evidence uses the existing schedule expander and `buildMetricSeries`, avoiding alternate parsing or interpolation. |

## Milestone ledger

| ID | Status | Deliverable | Acceptance evidence |
| --- | --- | --- | --- |
| TE-00 | Complete | Freeze calculation, source, window, schedule, safety-copy, and failure semantics. | Planning review resolved all must-fix ambiguities before implementation. |
| TE-01 | Complete | Shared raw-history window loader and pure telemetry-evidence analyzer. | Source-policy, duration algebra, exact-boundary, gap, DST, identity, and privacy tests pass in the integrated 149-test focused suite. |
| TE-02 | Complete | Integrate evidence into both Data Report paths with independent latest/history handling. | Context-dump tests cover latest/history combinations, selected periods, safe diagnostics, deterministic Markdown, and telemetry-disabled behavior. |
| TE-03 | Complete | Integrated review, release gate, merge, deployment, and live verification. | PR #547 merged as `1bf5efd`; PR #548 reserved 2.1.16. Dual GHCR index `sha256:7e12866a3ac12f35f5075839a65e33a54e95fc11e3072b6771881a913e2e0541` passed amd64/arm64 and metadata verification. Live is healthy on 2.1.16 / `1bf5efd`, format 2, zero restarts, MTU 1280, ten mounts, fresh eight-scope sensor telemetry, and exact Pi/server assignment parity. A verified private rollback bundle remains in the installation-state mount. The live 7-day Gaia report rendered four probes, rolling 24h plus seven-day windows, all required evidence sections, server-authority source, and zero diagnostics. |
| TE-04 | Complete | Correct selected-period semantics and add phase-specific temperature and per-local-date warm-opportunity evidence. | Exact changed-file coverage passed 414 tests at 100% statements/branches/functions/lines. Final `DESIGN_REVIEWED=1 npm run ci:all` passed every blocking stage with 7,604 Jest tests, frontend and Python coverage, browser journeys, and standard/Evergreen visuals; the known non-blocking Arcadia desktop visual warning reproduced at 3%. Independent Oracle review approved with no must-fix findings. V9 migration and live purpose-metadata activation remain explicitly deferred. |
| TE-05 | Complete | Reserve, publish, deploy, and verify the report-semantics follow-up release. | PR #559 reserved 2.1.21 for merged feature revision `b8108fb`. Dual GHCR publication, backup-first format-equal deployment, runtime invariants, V8 authority/Pi parity, and the live Data Report evidence markers all verified. |
| TE-06 | Complete | Keep timeframe choices concise and add generic daily humidity, air-temperature, and co-temporal cross-probe consistency summaries. | PR #561 merged as `0d1ac48`; PR #562 reserved 2.1.22. Exact changed-file coverage, frontend tests, the full release gate, independent review, dual-image verification, backup-first deployment, runtime invariants, V8 authority/Pi parity, and live Data Report markers all passed. |
| TE-07 | Complete | Correct rolling-24-hour lights-on/off extrema classification without changing clipped duration evidence. | Issue #609 section 3 merged through PR #620 as payload `d8de1e5`; PR #621 reserved release 2.1.35. Focused boundary/DST regressions, 7,992 Jest tests at exact coverage, complete local and merged-master gates, independent review, dual-image verification, app-only deployment, V10 operational audit, and live aggregate report consistency all passed. |
| TE-08 | Complete | Add deterministic sensor-reading exclusion and gap provenance, per-metric exclusion taxonomy, and Data Report disclosures. | Unit, integration, and source-policy suites pass 147 tests with 100% lines and branches on lib/sensor-report-series.js; architecture, size, complexity, and lint gates pass. |
| TE-09 | Complete | Add the pure schedule-occurrence, bundle/confounding, psychrometric, supported-interval response, and per-signature aggregation domain. | Six focused suites pass 55 tests, including effective-light boundary continuity and duration identity, exact-end wet thresholds, canonical event/probe identity, fan-specific aggregation, real composite integration, and a bounded 30-day/four-probe workload. Full Jest passes 436 suites and 8,046 tests at exact 100% coverage; the complete local release gate, structural gates, and all visual suites pass. Oracle Gate 2 approved the corrected module split and stable-identity seam with no blocking findings. Report orchestration and Markdown remain Phase 3 work. |
| TE-10 | Complete | Integrate event-response evidence into the Data Report from the single V2 history load. | The report reuses its exact instant, timezone, baseline, logical probes, canonical schedule expander, and `buildMetricSeries` composites; renders deterministic per-window/signature/probe evidence with counts, coverage, statistic-specific `n`, and explicit unavailable/partial/gap/confounded/report-truncated states; and carries the non-causal air-measurement, dew-point, retrospective-schedule, timing-uncertainty, and saved-target disclosures. Gate 3 corrections preserve resolved pre-report outcomes, prevent active events from reading future evidence, preserve `NO_ROWS`, and mark multi-occurrence primary bundles compound. Oracle Gate 3 approved with no blockers; 439 Jest suites / 8,067 tests pass at exact 100% coverage and the complete integrated release gate passes every stage. |

## Verification contract

- Half-open report windows and actual elapsed DST durations.
- Exact boundaries at 20, 22, 24, 27, and 29 °C and at 70% and 80% RH.
- Heater, malformed, invalid, duplicate, conflict, leading, trailing, and internal-gap fixtures.
- Minute-level, multiple, overlapping, overnight, absent, and invalid lighting schedules.
- Server authority, Pi, restored cache, and authenticated demo source policies.
- Latest unavailable with valid history, latest present with no history, and both unavailable.
- Same input, timezone, schedule, and report instant produce byte-identical telemetry Markdown.

## Delivery record

- Feature PR: #547.
- Release reservation PR: #548.
- Final pre-merge gate: `DESIGN_REVIEWED=1 npm run ci:all` passed on the rebased feature tree,
  including exact backend coverage, frontend coverage, browser journeys, and visual suites.
- Independent cumulative Oracle review approved with no remaining must-fix findings.
- Release 2.1.16 was built once from reserved revision `1bf5efd486d4068a6b041f5fbc375bb02e3558fb`,
  published to both historical and Gaia GHCR namespaces, and deployed by immutable Gaia digest.
- Follow-up feature PR #558 merged as `b8108fb`; release reservation PR #559 merged as `f33a946`.
- Release 2.1.21 was built once from reserved feature revision
  `b8108fb693ba3dd3e3610fc0150b36f038d488c1`. Both GHCR namespaces verified the same index
  `sha256:2ebd7116fde278fa738a558bae9d0c75ad25c38777cd712bc142ae42057adb04`,
  with amd64 child `sha256:d70ccc09554741c263ecf59ad85a7073a94c62847101e066b1741f753b318dc3`
  and arm64 child `sha256:bd48986e498821b29efad9ec6665f714e443a5192fa473e2031639436cd170ac`.
- The pre-update rollback bundle retained the prior 2.1.20 image and environment with verified
  checksums. Fresh backup-first evidence verified the notes archive
  `5dd4d28ba12538bac3d72f9c99ee833d363392b78056769ea4241ca9ddf3678a` and V8 authority snapshot
  `750ec59cf89c41676b6f533296fc9dfe3d1e0757bc80967379f499ef1ed5cea2`; no migration was required.
- Live verification passed on 2.1.21 / `b8108fb`, app-data format 2, schema V8, UID/GID 10001,
  zero restarts, ten persistent mounts, and MTU 1280. Authority and Pi each exposed eight active
  scopes with zero unresolved transitions and exact assignment parity. An isolated live report read
  rendered the local-date timeframe, purpose/microclimate inventory, lights-on/off split,
  per-local-date warm-opportunity evidence, and lights-on humidity while omitting the obsolete
  Placement column. The separately reviewed V9 migration remains deferred.
- TE-06 feature PR #561 merged as `0d1ac48`; release reservation PR #562 merged as `c2bcea2`.
- Release 2.1.22 was built once from reserved feature revision
  `0d1ac48977adc7107a3564b5fe6520ed5e426139`. Both GHCR namespaces verified index
  `sha256:f15b9847526e46d8345f67bc4a29224d12bad15c473c2ee07051bd751e0849f4`, with amd64 child
  `sha256:947423f7a789b33385dd11715f35ca1eccb52e5cd445337a4bc39c87146d450c` and arm64 child
  `sha256:37eaa05ed49f8cfbe4aa0e47ae8f8aa86e69551dd434272cd4b407ec52e0448b`.
- The format-equal deployment retained a checksum-verified private 2.1.21 rollback image and
  configuration. Fresh backup evidence verified notes archive
  `538c9fb37145680b9c2fc696785ff5e712dc3c20f82ffb2e2ecd8feba87f4221`, V8 authority snapshot
  `5cf7c69c0b731a00cc83df921904e76c3316747420b516bedbe2ee8ad62ac595`, and rollback image archive
  `c456a5e35458b234452fc75249ae40753b263ab911ea698eca2b63a3f86afb8c`; no migration was required.
- Live verification passed on 2.1.22 / `0d1ac48`, app-data format 2, schema V8, UID/GID 10001,
  zero restarts, ten persistent mounts, restart policy `on-failure`, and MTU 1280. Authority and Pi
  each exposed eight fresh active scopes with zero unresolved transitions and exact assignment
  parity. A live three-date report rendered the humidity, air-temperature, and co-temporal
  cross-probe spread sections with the partial-date disclosure and server-authority source; deployed
  timeframe choices are exactly 3, 7, 14, and 30 days. The separately reviewed V9 migration remains
  deferred.
- TE-07 feature PR #620 merged as payload `d8de1e53184f88131b0aea00d65bdc744b11c89e`;
  reservation PR #621 merged as `bc38b473765b1a45b98136d407ad89c3a36039fd`.
- Release 2.1.35 was built from the exact reserved payload and published to both GHCR namespaces at
  index `sha256:734aec5b7f0005eeaedb61ac6774dc3ae76345b444e6dd12f493b08938f6f565`;
  amd64 child `sha256:a5e23e5e30e1d45e85aee41d53b80582a7a04be9ebdc33523d70df04a443ded0`
  and arm64 child `sha256:8c0d1d058a6817751f029db5f59119951117af85933ed4cac6e55837601e5e5a`
  passed dual-index, attestation, and embedded version/revision/format verification.
- The app-only deployment changed only `TERRARIUM_IMAGE_REF`; rollback environment hash is
  `d5d103a8385cf43b1c6acbd316f16ef71a17195adf149b9b03557bfe0424f147`, current environment hash is
  `e52bfe5865bd1806fb9973cab267386eaa4772da53f625f2259a8f0c75088353`, and strict Compose render
  binding is `124a01249e1a73f8926abae8bfa0d6954b137c6c68d631192bc8c863dd2614c8`. No
  migration, schema or data rewrite, volume operation, Pi restart, assignment mutation, or sensor
  configuration mutation occurred.
- Live 2.1.35 / `d8de1e5` is healthy with zero restarts, app-data format 2, UID/GID 10001, ten mounts,
  restart policy `on-failure`, and MTU 1280. Pre/post V10 Phase E audit hashes
  `8b7a2fe84541e6b74686ab6a8039c9bf580f547be035e830e1bc0bb3c5b982b5` and
  `5331df33840cb50011b8b8a7fb62175478793b1e11a43b3ab74edb30a0cae34b` passed with exact eight-scope
  parity, fresh telemetry, Purpose editing, assignment publication and controls, sender, configuration
  sync, and server history enabled, zero findings, and unchanged authority control state. A private
  live aggregate report proof evaluated all four Gaia temperature series: each point
  belonged to exactly one phase, extrema and phase-duration totals agreed, and serialized schedule
  output retained clipped intervals only. Issue #609 remains open for its other two scopes.
- TE-08 through TE-10 merged through PRs #623, #636, and #637; reservation PR #638 merged as
  `9abbea28ef51c15a7f49eeeb843d8c5420515c64`. Release 2.1.36 was built from exact payload
  `1dbbf61137dae873a2ed113e2c5335cd78ede590`, published to both GHCR namespaces, and independently
  verified at index `sha256:ad171b0d16b1d416a7e4c51740af405d4bbadb6b7455a005ccb55924179b72d3`;
  amd64 child `sha256:83ef29a299ac32ba67a77ec233f1eaf02ef033974f0833c02e0d210b1b7c9595`
  and arm64 child `sha256:19275a2cdb8a2215b60be4230a69365f53f12a1965ed2b8a535a115c179ffd48`
  passed dual-index, child-digest, and embedded version/revision/format verification.
- The app-only deployment changed only `TERRARIUM_IMAGE_REF` and rendered `services.app.image`.
  Rollback/current environment hashes are `e52bfe5865bd1806fb9973cab267386eaa4772da53f625f2259a8f0c75088353`
  and `fa4c26872c30d32026a85a518cc047d61b55dd80a663d554b7a79f00d57afc4c`; pre/post Compose
  hashes are `600d30901e7a7e6f4a4b4d9d018b64924d8cd944452e475823e24c65af47efc7` and
  `f365c48c43f21e66af53484d464fc92351f0eb6f7af435e2fbca58a71d49fae6`. No migration, schema or
  data rewrite, volume operation, Pi restart, assignment mutation, or sensor configuration mutation occurred.
- Live 2.1.36 / `1dbbf61` is healthy with zero restarts, app-data format 2, UID/GID 10001, ten mounts,
  restart policy `on-failure`, and MTU 1280. Pre/post V10 Phase E audit hashes
  `c8f701e2110eb549e9c4130c0228feeb754dd7215cdeed97badb3b14b13bb6f0` and
  `7028af9416e93f62f2161374f29a566f104ad48c292b0e42f230f5f4e9de2126` passed with zero findings,
  clean integrity/FKs, exact eight-scope parity, fresh telemetry, all controls enabled, and unchanged
  aggregate control state.
- A private exact-image 7-day Data Report proof (`sha256:b940a2a8f986c52984531e07b634e1ab7c336bf52e42420eb134750dccec3f53`)
  rendered one schedule-aligned event section with 120 signature rows, 72 compound/confounded markers,
  24 report-truncated markers, every required non-causal/retrospective/local-air/dew-point/target
  disclosure, and no missing contract markers. The disposable container, network, and writable copies
  were removed; raw report content remains private.
