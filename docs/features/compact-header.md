# Compact Header Design Decisions (PR #4)

Historical design decisions and review resolutions for the compact header layout in [`DESIGN.md`](../../DESIGN.md).

## Current enclosure picker placement

The name trigger prefers the shared 350px dropdown width, capped by its available header column.
Only the hit surface widens; the visible emoji, name and caret retain their centered composition.
The glass picker matches that trigger's border-box width and opens directly beneath it, not below
the date row, including short landscape. The bounded, scrollable panel follows its
header through scrolling, resizing and text enlargement; constrained headers scroll naturally
without moving the menu after the date. A readable minimum frame permits deliberate document
scrolling on genuinely cramped screens, never forced scrolling on open. Preserve listbox keys, Escape/outside-click, Tab
and unsaved-edit guards. Options retain ordinary insets and 44px touch targets even with a classic
scrollbar. A word-sized text column stacks below its icon only when header space requires it;
names and distinguishing suffixes stay fully readable through wrapping and scrolling.

Horizontal page containment must not create a competing body scroll container: the root retains
horizontal overflow containment while the body clips horizontally without capturing vertical
sticky positioning. Modal/lightbox body locks temporarily override this and restore the document
scroll position and sticky header behavior when the final lock closes.

## Header date control

Use the native dark picker and inherited `--text-base` size. Below `34rem` of available header
width, give the date its own row even on a desktop with enlarged text. Keep the centered enclosure
context, accessible date name, focus ring and native keyboard editing.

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
