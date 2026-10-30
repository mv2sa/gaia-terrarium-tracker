# Chart loading and result states

Feature-specific UI and integration contract for issue #596. This extends
[`DESIGN.md`](../../DESIGN.md); use its tokens, chart semantics, focus rules, and safety language.

## Permanent Trends workspace

The Trends tab owns nine permanent Picasso chart cards: five observation charts and four sensor
charts. Every card has a stable `data-chart-key`, heading ID, existing canvas, plot-state layer, and
ordinary DOM slots for series controls, environmental timelines/partial notes, and a concise text
summary. Renderers update these nodes in place; they do not replace either domain grid. Empty and error
results therefore remain chart-specific without collapsing the workspace or changing plot height.

`#observation-trends-group[data-domain="observation"]` and
`#sensor-trends-card[data-domain="sensor"]` are independent settlement boundaries. Both start with
`aria-busy="true"`; the current request generation clears each only when that domain reaches its
published result. The sensor card and grid remain present from static HTML, including when sensor
authority is still resolving. Room Reference Delta remains present and reports unavailable when no
ambient comparison exists. A known residentless enclosure may retain its established
not-applicable behavior for Resident Activity by Individual.

## Plot-state contract

Each `.chart-wrapper` permanently contains its canvas and
`[data-chart-state-layer].chart-plot-state`. The layer accepts these values:

| `data-chart-state` | Visible result |
| --- | --- |
| `loading` | Opaque plot cover, compact neutral spinner, `Loading <chart name>…` |
| `refreshing` | Same opaque cover and spinner, `Refreshing <chart name>…` |
| `empty` | No rows for the selected range, plus a useful next step |
| `unavailable` | A required source or comparison does not apply or cannot be read |
| `error` | Concise failure and a secondary Retry action for retryable API failures |
| `populated` | State layer hidden after the current chart has painted |
| `partial` | State layer hidden; an adjacent note names coverage, source, or gaps |

The state layer stays in the DOM for every value above. Runtime code changes its
`data-chart-state` and content instead of removing it. When it needs a separate machine-readable
outcome hook, it mirrors the same value on the chart card with `data-chart-outcome`.
Terminal empty, unavailable, and error copy should name the chart where context does not already
make that obvious; error recovery uses Retry for API failures and Reload app for module/runtime
failures.

Loading and refreshing are opaque so stale terrarium, range, comparison, or unit pixels cannot show
under current labels. Do not use graph-line shimmer or a flat placeholder that could be read as a
valid zero series. The spinner is decorative (`aria-hidden="true"`) and stops under
`prefers-reduced-motion`; the wording remains visible. Titles and neutral source/aggregation
subtitles never disappear.

Canvases start `aria-hidden="true"`. A populated or partial publication exposes and accessibly names
the canvas only when its text summary describes the same current generation. Empty,
unavailable, and error results keep the canvas hidden. Series controls, timelines, and
coverage/source notices use their matching permanent slots. Empty slots must consume no space.

## Announcements and focus

Trends has exactly one live region:
`#trends-workspace-status[role="status"][aria-live="polite"][aria-atomic="true"]`. It sits outside
both busy groups, starts empty to avoid announcing an inactive hidden tab, and announces concise
workspace/domain progress when loading starts. Individual plot-state layers are
accessible visible text but are never `role="status"`, `role="alert"`, or `aria-live` regions, so
nine cards do not announce at once.

State updates preserve the permanent card, canvas, slots, and any focused range, comparison, series,
or retry control. A refresh must not move focus. If a focused retry control is removed after
success, restore focus without scrolling to the equivalent stable chart or workspace control.

## Publication boundary

Loading begins synchronously before fetches, lazy imports, Chart.js construction, or animation
frames. A domain publishes only the current immutable request generation and only after every
required chart has reported Chart.js `afterRender` with non-zero dimensions and a valid chart area.
Constructor return, arbitrary animation-frame counts, and `afterDraw` are not readiness signals.
Observation and sensor domains settle independently; one failing must not blank or mislabel the
other. Stale generations may clean up only their own unpublished work.

Retryable API failures start a new request generation. Lazy-module or Chart.js runtime failures ask
for an app reload rather than pretending a cache-busted import retry is reliable. Zero rows resolve
to empty, not indefinite loading. Partial restored cache, environmental timing failures, and room
reference absence remain explicit and never imply safe or normal conditions.

## Bounded loading recovery

A current Trends load that remains pending for 30 seconds stops showing an indefinite
loading/refreshing spinner and settles the sensor domain to the visible retryable error state
(`aria-busy="false"` with `↻ Retry`). The deadline covers the asynchronous authority-transport
import and the returned transport load. It is cancelled upon normal completion and when superseded
or aborted, and only affects the still-current request. Late transport work and lazy renderers are
aborted and fenced so late responses or renders cannot publish stale charts or overwrite the visible
error.
