# Keeper AI and evidence-workspace usability correction

This Owner-approved slice corrects existing Reports and Overview workflows. It does not activate
scheduled AI, revive Oracle, change sensor calculations, or alter saved care records. Delivery and
runtime evidence belong in the [Keeper AI tracker](../projects/project-keeper-ai.md).

## Report preparation and section controls

- Preparation is an explicit, zero-provider operation against the displayed saved report. A failed
  preparation is not described as an ended conversation. Preserve the selected question and notes
  choice when no review was acquired; a genuinely revoked conversation still ends.
- Snapshot, scope, actor, model/configuration and restore fences remain fail-closed. A server may
  add only `preparation: { reason }` to an authorized `409 SNAPSHOT_MISMATCH` response, with a closed
  reason: `saved_report_changed`, `saved_report_missing`, `saved_report_unavailable`,
  `settings_changed`, `restore_changed`, or `workspace_changed`. No payload, path, timestamp,
  arbitrary property or raw exception is a diagnostic field.
- Recovering a stale displayed report is a manual, current-scope read of the latest saved report.
  It never retries preparation, generates a report, changes provider configuration or contacts
  an AI provider. A confirmed completed read is distinct from retaining an older snapshot after failure.
  While either reload control is checking the saved report, Prepare review waits for that read to
  settle. The keeper must choose Prepare review again to use the snapshot now displayed.
  A background check on return to Reports does not block preparing the snapshot already displayed.
- The eleven Include sections switches sit in one native disclosure, closed initially. A selected
  count reflects restored per-enclosure preferences and edits. Closing does not deselect sections;
  opening or closing makes no request or storage write. All-off remains a valid existing selection.
  Generate and Reload saved report stay outside the disclosure.

## Overview loading and details

- History pending, valid/partial history and terminal unavailability have distinct presentation.
  Pending values never claim Unavailable and never borrow latest readings as a historical mean.
- Stable compact metric/disclosure regions precede acquisition. The two means and concise
  metric-specific partial qualification stay visible. One native History summary disclosure,
  closed on first entry, contains five independent closed disclosures: Sources & timing,
  Temperature details, Humidity details, Methodology, and Probe coverage & exclusions.
- Sources & timing retains separate latest-source/check provenance and the actual elapsed-24-hour
  historical window. Temperature/humidity contribution, coverage and extrema remain independent;
  extrema are selected-probe means, not observation extremes. All probes and Saved target ranges
  stay outside History summary. Loading, refreshing, failure and retry remain visible when closed.
- Same-context refresh preserves outer/inner disclosures, focus and useful committed historical results,
  with explicit refreshing state and their original window. Different workspace/view generation,
  enclosure or saved selection cannot inherit that state, including A-to-B-to-A transitions.
- Overview thumbnails use the existing reserved frame with an intentional loading veil until the
  image loads, including cached-complete, failed and detached-image cases. Accessible names and
  explicit original-photo recovery remain. No automatic original-file thumbnail fallback occurs.
  Timeline media defaults remain unchanged. Splash timing remains unchanged.

## Header and acceptance

Center the enclosure label, visible emoji/name/chevron composition and subtitle on the page's
horizontal axis, independently of the brand mark and status widths. Reflow rather than overlap
controls on constrained screens. Preserve native brand navigation, picker hit areas, long-name
identity/ellipsis, dates, status and measured sticky geometry. Geometry tests measure the viewport
midpoint, not the midpoint of the remaining text column.

When the expanded picker reflows into the document on a short viewport, its readable frame is
bounded by the viewport rather than the space left below the header. Opening does not force page
scrolling; ordinary document/list scrolling must reach every wrapped line of the first and last
options, with full-name identity, focus and touch targets preserved.

Focused tests must exercise intermediate loading states, independent history/image completion,
scope and selection changes, keyboard disclosures/picker use, closed section payloads, partial
history, cached thumbnails and failure recovery. Check desktop, tablet, mobile, 320px, enlarged
text and short landscape. Physical Firefox Android evidence does not certify tablet/foldable UX.
Exact full local acceptance and independent review precede an authorized app-only milestone rollout.
Healthy deployment is not physical Owner acceptance.

## Separate care capability

[Grounded Care Profiles](keeper-ai-provider-care-contract.md) is implemented separately from report
review. Its HIGH reasoning, native search and absence of an app token cap do not change report review.
The [Keeper AI tracker](../projects/project-keeper-ai.md) distinguishes shipped source, Owner
read-only smoke and separately held live-care qualification; a preview alone does not establish
readiness or authorize staging, saving or a provider request.
