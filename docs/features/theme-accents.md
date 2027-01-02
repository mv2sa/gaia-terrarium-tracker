# Theme accent audit

Issues #970 and #971 retain the forest/glass palette across tropical, savannah, treebark and
wetlands. The owner approved the color treatment on 20 October 2026. This approval covers the
palette, not production acceptance or animal-welfare conclusions.

## Neutral headings and interaction

| Surface | Classification and treatment |
| --- | --- |
| Settings card headings, disclosure titles and Keeper AI override | Ordinary section context: `--section-heading-color`, an 80% `--forest-light` / 20% primary-text blend. Empty/error component headings retain primary text. |
| Sensor Assignment Purpose/action kicker | Ordinary workflow context, not live telemetry: the same readable section-heading token. Stale/error notices retain their own status treatment. |
| Reports/shared form, onboarding and schedule-table focus | Interaction: `--control-focus-color`, resolving to the current theme's `--forest-light`. Existing keyboard outlines and invalid-field danger styles remain intact. |
| Expanded Sensor Assignment row, Manage button and action tray | Disclosure chrome: forest-toned borders and subtle fills. Expansion is not a live/detection/status signal; remove both the cyan token and the literal cyan row tint. Text, chevron and `aria-expanded` carry the disclosure state. |
| Ordinary Timeline camera/upload card edge | Neutral source framing: `--forest-light`. Notes retain their informational edge; source labels remain explicit. A camera record is not itself a resident detection. |
| Empty sensor metadata slot | No content: no painted pill, rendered box or flex gap. Populated aggregation, coverage/source and unavailable metadata remain visible. |
| Navigation, header, enclosure picker and Add Terrarium | The active enclosure supplies the tab fill, edges, shadows, canvas, picker background and date focus glow. Active tabs retain their neon indicator. |
| Primary buttons | Pair `--btn-primary-bg` (forest) with `--btn-primary-text` and use the corresponding [hover and press pair](buttons.md#states). Neon marks keyboard focus and live or active indicators. |
| Experimental switches | Checked captions and confirmed On descriptions use `--section-heading-color`. Saving and checking use `--accent-info`; blocked and unconfirmed descriptions use `--accent-warning`. Keep the text beside its switch. |

Heading and focus aliases are redeclared beside each theme's primitive colors. Root aliases alone
would keep their already-computed tropical values after switching enclosure themes. Browser tests
independently calculate the heading blend from current theme primitives, compare focus to the current
forest primitive, and exercise production theme application repeatedly on the same document.
Each Overview card also resolves its own glass aliases and primary action colors, including a
tropical card on a savannah, treebark or wetlands page. Switching back restores the original palette.

## Intentionally retained cyan and status distinctions

| Use | Reason retained |
| --- | --- |
| `--accent-cyan` definitions and per-theme overrides | Resident/camera identity remains separate from ordinary neutral headings and controls. No blanket token replacement. |
| `--chart-fog`, fog fill/event tokens, `--chart-resident-activity`, chart legend examples | Chart-series meaning and existing labeled/line-style distinctions are excluded from this neutral-chrome change. |
| Camera-unavailable media/icon/text and unavailable-lightbox glow | Camera/media context, not generic form interaction. Keep explicit unavailable wording; the tint is not a safety verdict. |
| Resident primary badge | Resident identity/status, not a section heading. |
| Live Overview monitor bar | Live monitoring status, not ordinary decorative card framing. |
| [Fleet review](keeper-ai-fleet-review.md#rolling-triage) | Label source faults with the danger pill, acute deviations with warning and sustained deviations with info. Keep evidence coverage, restored cache and read-only access separate from severity. |
| Legacy `.toast.info` cyan edge | Existing informational notification styling is retained as a status exclusion; this audit does not recolor feedback channels. Errors and success retain their distinct treatment. |
| Warning, error, informational, invalid-field and live/status indicators | Preserve existing semantic colors and wording. Sensor missing/stale/read-only/live badges, Purpose conflict/impact notices and destructive actions are not disclosure chrome. |

No care thresholds, data, series definitions, unavailable/error outcomes, chart geometry,
accessibility announcements or publication-generation behavior change. Focused theme tests cover
the approved colors and switching; style-guide, Arcadia and Evergreen captures retain the
corresponding intentional visual evidence.
