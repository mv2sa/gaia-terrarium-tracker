# Historical analysis design rules

> **Retired design history — archived 2026-10-27.** These are verbatim excerpts moved from
> `DESIGN.md`, not current UI requirements or authorization to restore removed features. They
> describe the former provider routing, automated reports/care, vision review, inferred activity,
> photo awards and versioned acceptance gates. Some mixed paragraphs also contain still-current
> generic rules; their current scope is stated in the [design guide](../../DESIGN.md).

Retirement records: [Oracle](../projects/project-oracle.md),
[Mind Eye](../projects/project-mind-eye.md), [Blue Ribbon](../projects/project-blue-ribbon.md)
and [Ecdysis](../projects/project-ecdysis.md). Current contracts:
[Reports](reports-workspace.md), [optional Gemini review](keeper-ai-review.md),
[camera/uploads](uploads.md) and [safety language](../safety-confidence.md).
Local media quality, camera-status and default-on timelapse stabilization are not retired.
The Oracle-named CSS/HTML files reused for Gemini review/setup are not retired either.

Excerpts are fenced Markdown to preserve their original wording and root-relative link spellings
without presenting obsolete links or instructions as current navigation. Historical source paths
may no longer exist. Section names below identify their former locations in `DESIGN.md`.

## Accent semantics and diagnostic validation states

```markdown
| Variable | Meaning |
| --- | --- |
| `--accent-neon` | Active state, primary action, live/realtime data. |
| `--accent-cyan` | Resident presence, detection, camera-related features. |
| `--accent-warning` | AI flags, cautions, needs attention. |
| `--accent-danger` | Destructive actions and errors. |
| `--accent-info` | Neutral informational state that is not live/camera/resident-specific. |
| `--forest-light` | Section headings and neutral emphasis. |

Seasonal Diagnostic reports use the existing `chart-state-card` pattern for a legacy, future, or malformed validation contract. Legacy copy must say it predates validation and is not classified unsafe; future/malformed copy asks the keeper to review conclusions. A rejected AI narrative uses the existing danger diagnostic badge and deterministic provenance pill; do not add a second alert surface. Use `.btn-close` for bare icon-only dismiss buttons.
```

## Checkboxes and switches

```markdown
- **Standard checkboxes** (checklist items, one-off confirmations, multi-item selection lists such
  as the Daily Caretaker Log or context-dump categories) are polished with a high-contrast
  checkmark drawn from `input[type="checkbox"]` in `public/css/01-tokens-reset-base.css`. Checked
  uses `--forest-light`; disabled is muted (reduced opacity, `not-allowed` cursor) rather than
  hidden.

- **Binary settings/display controls** — a standing on/off configuration or display preference,
  such as Project Oracle's Enabled toggles and timeline batching, Trends overlay display toggles,
  Setup/Onboarding capability flags (Has camera/Has sensors), Require Sighting Confirmation, and
  Timelapse options ([stabilization](docs/features/timelapse-media-quality.md#stabilization-ui-contract): enclosure-local, beside cross-fade, honest fallback) — use compact switches instead of square
  checkboxes. Add the `.switch-input` class plus `role="switch"` to the same native checkbox, keep
  an explicit descriptive label (the visible label text when it is already unique, or an
  `aria-label` naming the specific provider/task when the visible text repeats, such as each
  Oracle provider's "Enabled" toggle), and pair it with a `.switch-state` span placed after the
  input in markup so `input.switch-input:checked ~ .switch-state` can flip its `::after` content
  between `Off` and `On` purely in CSS — this stays correctly synced no matter how `.checked`
  changes (user click, programmatic assignment, or form reset), unlike a manually maintained text
  node. Dynamic chart controls (`public/app/features/trends/chart-controls.js`) use the same
  `.switch-input`/`role="switch"` pattern for per-series visibility toggles, but chart-series
  switches may omit `.switch-state` because the series name and legend already carry that
  meaning. Active/checked follows `--forest-light`; disabled is muted the same way as standard
  checkboxes.

Project Oracle's settings card adds two domain-specific switch variants (accent-danger `Off`
treatment on Enabled/connection switches, and a `.switch-state-unlimited` On/Off wording swap for
daily-cap controls) on top of this shared pattern — see
[Oracle-specific switches](docs/features/oracle.md#oracle-specific-switches) in
`docs/features/oracle.md`.
```

## Deterministic vision change review

```markdown
Project Mind Eye review lives at the top of Reports as a fleet-level, keeper-visible summary of
scene-change and anomaly evidence, with an explicit "quiet" state that is never allowed to read as
a safety verdict. See [`docs/features/evidence-review.md`](docs/features/evidence-review.md) for the
full baseline, decision, coverage, and camera-status contract.
```

## Mobile and date ranges

```markdown
- Observation-derived Trends averages are fixed-camera-only. Manual phone uploads must not contribute to comparable trend averages because their variable angle, proximity, lighting, and keeper-selected subject matter can skew time-series signals; however, upload-derived concerns/sightings may appear as clearly separate keeper-flagged welfare series.
- Current observation-derived Trends charts use hourly buckets for the `24h` preset and daily buckets for longer ranges; subtitles should disclose the active aggregation and fixed-camera source policy.
- Temperature chart values and target-range setup inputs display in Celsius or Fahrenheit based on the keeper's display preference, but stored telemetry, server aggregation, and persisted target ranges remain Celsius. Axis titles, dataset labels, tooltips, and Settings labels/placeholders must reflect the selected display unit. Optional basking temperature targets follow the same conversion/storage rules and may appear as additional target context without replacing day/night target behavior. Humidity targets mirror temperature target structure: day/default humidity plus optional night humidity, with 24h charts using the enclosure lighting schedule to split target context when both are configured. Saved/generated diagnostic narratives remain Celsius and need a visible disclosure when chart displays are set to Fahrenheit.
- Trends comparison overlays are optional historical context, not targets or normal ranges. The comparison dropdown defaults to None and may overlay previous day/week/month/3mo/6mo/1y/2y windows across observation, sensor, and resident activity charts. Comparison series always render in the shared `--chart-comparison` token color (with theme overrides alongside the other derived `--chart-*` tokens) as dashed (2px), unfilled lines with small hollow points, so a comparison line is never mistaken for current-period data by color alone. Comparison series get their own legend entry and series-control toggle labeled with a compact offset — `-1d`, `-1w`, `-1mo`, `-3mo`, `-6mo`, `-1y`, or `-2y` — followed by the series name (for example "-1mo Green %"); the comparison selector and chart tooltips keep the full period label ("Previous month") so keepers always know exactly which window they're comparing against.
- Derived insight cards should be deterministic summaries of visible telemetry context (coverage/gaps, target range time, gradient/spread, room-reference deltas). They must not imply biological diagnosis without care-sheet/baseline targets.
- Report metadata cards should stay compact and evidence-first: show source lineage, evidence counts, sensor-only/camera availability, previous-period deltas, and fallback state without competing with the narrative. Metadata is the audit substrate for reports; prose is the keeper-facing presentation layer and should not disappear just because the report is data-driven. Daily reports may include concise, evidence-backed keeper-review suggestions (for example, reviewing fan intensity or an extra mist cycle) only when deterministic recent evidence supports them; these suggestions must be phrased as review-only and must never imply settings were changed automatically. Evidence drilldowns should be collapsed by default and use tables/lists for source files and counts so audit detail is available without overwhelming the report.
```

## Color, tokens, and accessibility

```markdown
- Target/safe bands are **target ranges**, not "normal ranges" or confidence intervals. They sit behind data and use chart target-band tokens. Optional basking bands are husbandry context for species/enclosures with a defined basking zone; they must remain visually secondary, use a non-color cue such as dashed boundaries/labeling, avoid rescaling the telemetry axis by default, and must not imply every probe should sit inside that hotter range. LLM-generated target ranges are allowed only as keeper-reviewable suggestions; the generation endpoint must not persist them until the keeper saves Environment Targets, and any generated warnings should use the existing info/warning feedback language so the keeper knows to review before saving.
```

## Safety and confidence language

```markdown
Raw detector values are **detector scores**, not confidence percentages. Compact camera overlays and review chips should say `detector score 65%` or use evidence-tier labels; only calibrated statistics with sample context may use confidence percentages.

Provider-generated care sheets, target suggestions, diagnostics, and reports were retired with the AI/provider runtime; no surface may silently generate or activate them. Surfaces that summarize telemetry should include compact not-veterinary-advice language or link to the safety/confidence help target when space is limited. Safety-language acceptance remains local to the install and excluded from backup/restore so a restored archive cannot silently import a prior acceptance; withdrawing acceptance re-blocks the surfaces it governs until the keeper reviews and accepts again. The beta privacy and data-flow consent gate and its propagation rules are retired: no AI route is gated on it, no proactive re-consent banner exists, and `lib/beta-privacy-consent.js` now only locates the historical private state so backup/restore continues to exclude it.

Every newly generated user-visible AI artifact carries a compact generation provenance pill, and
Project Oracle's provider-routing Settings surface (routing, connections, budgets/quality,
fallback chain, and role assignment) lives inside System Engine Settings. See
[`docs/features/oracle.md`](docs/features/oracle.md) for the full provenance-pill and Oracle Settings
UI contract.

Camera Setup includes a structured Camera Placement selector in addition to model/mount notes. Placement is care-analysis context: inside-enclosure cameras can produce glare, IR/night-vision washout, and internal-surface highlights that must not be styled or described as glass condensation unless humidity/schedule evidence and visible droplets/film support it.
```

## Photo awards and review media

```markdown
Upload photo award scores are curation aids for Picture of the Month/Quarter/Year, not welfare measurements. Score chips should use warning/gold styling, keep rationale text visible in the Uploads tab or photo picker, and never make care-unsafe/staged images look like recommended winners. Manual overrides remain available because keeper judgment is the source of truth for report hero photos. Monthly report hero media should show a compact Photo of the Month spotlight with source, selection reason, timestamp when available, and care-safe/review status so the chosen image never feels arbitrary. Uploaded photos are analyzed in the background, so the Uploads gallery must always state where that analysis stands rather than rendering a bare "not found"; see [`docs/features/uploads.md`](docs/features/uploads.md) for the per-card status, announcement, and bounded-polling contract.

Photo evidence overlays are confirmation aids, not automatic truth. Timeline cards may keep
overlays hidden behind the existing Show overlay control. Pending-confirmation thumbnails start
clean so boxes do not obscure the sighting; a confirmation-surface overlay control is optional and
must be accessible if provided. Lightbox views may show available evidence labels by default so
keepers can compare motion, resident, and cleanup-crew context in detail. Labels must distinguish
deterministic motion from semantic AI evidence: motion uses camera/CV styling, resident labels use
resident/camera accent semantics with the resident name and confidence when known, and
cleanup-crew/feeder labels use natural/supporting-context styling. If CUC activity is known only
from notes and has no bounding box, render it as an unlocalized label/callout rather than drawing
a fake box.

Timeline overlays render only localized, meaningful evidence. The nine fixed positional
measurement quadrants are analysis geometry, never visual annotations; generic measurement-grid
regions must be filtered even when mixed with real motion or semantic evidence. A routine
`Measured` sharpness badge is also omitted because it adds no keeper action.

Timeline sighting feedback resolves in place. A successful false-positive decision shows a toast,
hides the resolved controls, updates the local card state, preserves scroll, and moves focus
without scrolling to the resolved status; it must not reload or re-fetch the Timeline. A failed
decision keeps the controls and current focus available and adds a distinct inline alert so the
keeper can retry.

Sighting confirmation supports a neutral Dismiss outcome alongside Confirm and Reject across both the Reports queue and Timeline prompts. See [`docs/features/evidence-review.md#sighting-confirmation`](docs/features/evidence-review.md#sighting-confirmation) for the full queue, batch action, and settings toggle contracts.
```

## Header layout and Timeline interactions

```markdown
The header is for enclosure context and global state: title/switcher, subtitle, server status, and date picker. The 48px Gaia compact mark is a native **Gaia — Overview** link, outside the enclosure picker with visible focus and no added header height. It shares sidebar report/draft guards, preserves date and enclosure, and focuses Overview after navigation; activating it on Overview is a no-op. Its image stays decorative and the enclosure emoji remains distinct enclosure identity. The date picker has no visible "Date" label; retain its accessible label. Workflow actions belong in their own surfaces rather than a catch-all header menu. See [`docs/features/compact-header.md`](docs/features/compact-header.md) for historical review decisions and excluded alternatives, including Upload Photo in Uploads, camera analysis/recheck and Daily Caretaker Log in Timeline. The global app-shell footer sits below `<main>` and quietly identifies the deployed application using only the version string; it does not expose revision, uptime, or enclosure-specific state.

Timeline system-event cards, such as caretaker log or baseline-setting events, should use the same compact glass-card rhythm as image observations. They should not add large empty vertical space or one-off inline styles just because they have no image column. Timeline controls should remain a compact action strip using existing button/chip language. Image-specific affordances, such as detection overlays, belong on the image card that has detection geometry rather than in a global toolbar card. Motion/detection overlays should reveal boxes over the currently rendered image without changing the image scale, aspect sizing, or thumbnail/card layout; boxes must align to the visible cropped image geometry rather than forcing the thumbnail into a different fit mode. Resident-specific sighting review should appear as compact chips on the observation card; confirmation, uncertainty, false-positive, wrong-resident, and missed-sighting actions belong in a small progressive-disclosure panel rather than as always-visible card buttons. Resident activity summaries should sit above Timeline buckets as a compact glass-card with one card per active/observed resident, show confirmed/candidate counts without implying absence, and provide chip filters for All, Needs review, and individual residents. Model abstentions are reviewable uncertain rows, not negative sightings: label and count them separately while retaining the existing compact chips and warning-state treatment. Resident activity charts should stay evidence-tiered: confirmed means keeper-reviewed, candidates remain visibly separate even when model confidence is high, rejected/uncertain rows do not count as activity, and zero values must be framed as "no sighting recorded" rather than animal absence. Caretaker Log is a focused form flow and should open as a compact modal, not as a dropdown menu.
```

## Forms and related feature references

```markdown
Forms are part of Picasso. Use the shared `.form-grid`, `.form-group`, `.form-field*`, `.form-label*`, `.form-control*`, `.form-check*`, `.custom-select`, `.custom-date-input`, `.custom-num-input`, and file-upload label patterns instead of inline styling. Sidebar/compact forms should use the compact variants (`.form-field-sm`, `.form-label-sm`, `.form-control-sm`) so Settings, onboarding, context dump, report edit, and utility controls share spacing, typography, focus, and theme behavior.

- `docs/features/*.md` for feature-specific design/UI contracts (Reports workspace, Keeper AI review,
  Data Report, Local Auth/passkeys, Oracle UI, and Settings/residents/capability/demo) that
  extend this guide.
```
