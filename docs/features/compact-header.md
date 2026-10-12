# Compact Header Design Decisions (PR #4)

Historical design decisions and review resolutions for the compact header layout in [`DESIGN.md`](../../DESIGN.md).

## Resolved Review Feedback

- **Emoji Gradient & XSS Protection**: The H1 `.terrarium-logo-title` layout is separated from the gradient-clipping mask by applying the gradient mask exclusively to `#terrarium-logo-name`. This protects emoji visual rendering.
- **Caretaker Dropdown Click-Outside**: Close caret-note log dropdowns automatically using a click-outside listener integrated in the global document event handler.
- **Chevron Cues**: The Actions toggle button label is set to `⚡ Actions ▾` for clearer dropdown affordance.
- **Transitions**: Smooth scale/fade CSS keyframe transitions are used instead of instant display toggles.

## Excluded Alternatives

- **Analyze Latest Visibility**: The "Analyze Latest" button is collapsed inside the Actions menu rather than kept as a standalone primary header button to minimize visual clutter.
- **Caretaker Note Button Separation**: The "Caretaker Note" button remains inside the Actions menu to retain clean actions containment.
- **Control Panel Renaming**: The sidebar retains the name "Control Panel" instead of being renamed to "Terrarium Tools".
- **Mobile Layout Widths**: No additional mobile width overrides were added for the Actions toggle button beyond the existing responsive grid/padding rules.
