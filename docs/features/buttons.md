# Button and control roles

Feature-specific UI contract for Project Picasso PB-02 (button consistency). This extends
[`DESIGN.md`](../../DESIGN.md); use its tokens, focus rules, and accent semantics.

## Roles

Every button is `.btn` plus exactly one semantic role. Roles set color and emphasis only; they do
not change size.

| Role | Class | Emphasis | Use |
| --- | --- | --- | --- |
| Primary | `.btn.primary` | Filled forest, strongest | The one commit/confirm action for a view or flow |
| Secondary | `.btn.secondary` | Subtle glass surface | The ordinary neutral action |
| Tertiary | `.btn.tertiary` | Ghost: borderless text until hover/focus | Low-emphasis actions: cancel, dismiss, "show more" |
| Danger | `.btn.danger` | One destructive palette | Destructive or irreversible actions |

- Keep one `.primary` per view or flow. If two controls perform the same primary action, remove the
  duplicate or demote one to `.secondary`.
- Never put inline `background`, `font-size`, or `padding` on a button. Add or reuse a class.
- Every role still needs its own accessible name; color alone never carries the meaning.

## Two size tiers

There are exactly two button heights. A small button is never taller than a default button.

| Tier | Class | Fine pointer | Touch-class viewport |
| --- | --- | --- | --- |
| Default | `.btn` | 44px | 44px |
| Small | `.btn.small` | 36px | 44px |

- Touch-class means `(pointer: coarse)`, `(max-width: 768px)`, or `(max-height: 540px)`.
- The default tier reuses `--touch-target-min` (44px) on every viewport, so it always meets the
  touch minimum.
- The small tier uses `--control-height-small` (36px) on fine pointers and rises to
  `--touch-target-min` on touch-class viewports.
- Use `.small` for dense, secondary controls inside cards, tables, and toolbars. Do not use it for
  the primary action of a flow.

### Same-row height rule

Buttons that sit in the same action row share one tier. Never mix a default-tier and a small-tier
button in the same row, because the row would look ragged and the smaller target would be easier to
miss. If a row must show a compact action beside a default action, put the compact action on its own
line or convert the whole row to one tier.

## Text scale

Text is consistent within a tier.

| Tier | Font size | Weight | Line-height |
| --- | --- | --- | --- |
| Default | `--text-sm` | 500 | `--line-height-button` (1.2) |
| Small | `--text-xs` | 500 | `--line-height-button` (1.2) |

- `.btn` sets an explicit `line-height`, so a button box is never taller than its `min-height`
  because of inherited line spacing.
- Never wrap a tiny `--text-xs` glyph in a 44px box. That is what the small tier's 36px fine-pointer
  height is for.

## States

| State | Treatment |
| --- | --- |
| Hover | Role-specific background shift; primary and danger add a soft glow. |
| Focus-visible | Use the shared `:focus-visible` ring (2px `--accent-neon`, 2px offset). Timelapse Cancel draws the ring inside its button to avoid clipping. Keep the corner radius stable and never remove visible focus. |
| Disabled | `opacity: 0.5` and `cursor: not-allowed`; hover styling does not apply. |
| Capability-gated | `.btn.capability-disabled` is a still-clickable gated state at `opacity: 0.55`, deliberately distinct from `:disabled` (activating it opens the in-tab empty state). |
| Active/pressed | Uses the role's hover treatment; no separate color. |

Each enclosure theme pairs `--btn-primary-text` with `--btn-primary-bg` and supplies
`--btn-primary-hover-text`, `--btn-primary-hover-bg` and `--btn-primary-hover-glow` for hover
and press. Check settled enabled, hover, active and keyboard-focus text at 4.5:1 or higher.
Keep warning, danger and chart-series colors independent.

### Backup action states

**Create & download** is primary. **Prepare to copy** is secondary.
Both reference the heading’s **Experimental** badge in their descriptions, outside the buttons.
Keep the actions together when space permits. Place preparation help below the row.
Disable both during either operation. The primary label progresses through **Preparing backup…**
and **Downloading…**. Preparing a destination source changes only the secondary label to
**Preparing source…**. The later **Copy this archive** action belongs to the destination step.

Show **Backup unavailable.** and the reason in the local progress area on failure. For an
archive limit, show the specific limit and how to reduce the selection instead.
Restore the original labels and check eligibility again. An empty selection, a changed role or
an unavailable destination can still prevent an action. A restored label says nothing about
whether a download completed or a copy exists.

## One danger palette

Every destructive control uses the same palette, derived from `--accent-danger`:

- text `#ff8a80`
- background `color-mix(in srgb, var(--accent-danger) 14%, transparent)`
- border `color-mix(in srgb, var(--accent-danger) 34%, transparent)`
- hover background `color-mix(in srgb, var(--accent-danger) 26%, transparent)`

Do not introduce a second red for destructive buttons. Contexts such as the terrarium remove panel
must not recolor a `.btn`; `.btn.danger` already reads as destructive on its own. The sensor Manage
menu's Remove assignment item and small danger actions (`.btn.danger.small`) use this same palette.

## Icons and emoji

- Domain action buttons may use a helpful emoji prefix that names the action (for example
  `🌿 Primary action`, `🗑️ Delete`).
- Structural and chrome controls stay neutral: close, cancel, dismiss, back, and navigation use
  plain text or an icon-only `.btn-close`, never a decorative emoji.
- An icon or emoji never replaces the accessible name; keep the text label or an `aria-label`.

## Canonical button classes and retired aliases

PB-02a established the canonical button system, and PB-02b retired legacy compatibility aliases in favor of canonical `.btn.small`, `.btn.tertiary`, and `.btn.danger` classes.

| Class | Description |
| --- | --- |
| `.btn` | Base default tier button (44px min-height) |
| `.btn.small` | Small size tier (36px desktop, 44px touch) |
| `.btn.tertiary` | Ghost/tertiary button role |
| `.btn.danger` | Destructive button role, one shared palette |
| `.btn.danger.small` | Small destructive action |
| `.btn.tertiary.small` | Small ghost/tertiary action |

A few dense surfaces intentionally override the small tier back to the 44px touch target:
`.sensor-manage-item` and `.sensor-manage-trigger` (the sensor Manage menu and trigger),
`.sensor-assignment-row-actions .btn` (sensor row utilities), `.sensor-card-actions .btn` (sensor
card actions), `#setup-validation-section .setup-check-actions .btn` (setup validation actions), and
`.care-profile-usage .btn` (care-profile detach/delete/refresh). Those overrides are scoped and
outrank the small tier by specificity.

## Chip and segmented controls

Chips select a value or toggle a filter; they are not commit actions and are not `.btn`. They reuse
the shared tokens and focus ring; their heights vary by control and are listed below.

| Control | Kind | Contract |
| --- | --- | --- |
| `.chart-range-chip` | Range/preset chip | Pill chip; 44px min-height (`--chart-legend-min-height`), 600 weight `--text-sm`; `.active` uses the forest accent. |
| `.timelapse-speed-btn` | Segmented speed chip | Pill chip in a `role="group"`; small tier text scale, 36px on fine pointers and 44px on touch-class viewports. |
| `.settings-subpage-chip` | Settings sub-page chip | Native button with `aria-controls` and `aria-current="page"` on the active page; ~33px on fine pointers and 44px on touch-class viewports. |
| `.tab-btn` | Navigation tab | App navigation, not an action. It keeps its own icon+label stack (48px) and is not part of the button tiers. |

Chip controls must stay keyboard-operable, show the shared focus ring, and expose their state with
`aria-pressed` or `aria-current` rather than color alone.
