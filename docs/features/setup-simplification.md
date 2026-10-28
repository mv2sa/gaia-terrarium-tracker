# Setup and Bioactive Inventory UI

EX-05 extends the retained Settings design without changing manual care, targets, schedules,
camera/sensor configuration, units, themes, onboarding, demo, auth, recovery, or backup gates.

## One non-destructive Bioactive setting

Bioactive Inventory starts with a native checkbox switch labeled **Bioactive**. Its card is
not collapsible; the switch stays outside the three existing inventory disclosures. It is
inside `baseline-form`, using the same save button and dirty snapshot as the other baseline
pages, not an auto-save or independent preference.

The persisted field is top-level `bioactive: boolean`. A missing field on an existing baseline
means on. Genuinely new enclosures receive false from the backend; preserved/recreated or
restored data must not be treated as new. Malformed or unavailable authority is a load failure,
not an empty inventory or residentless enclosure. Saving remains blocked until current-scope
baseline and configuration have loaded.

Off hides and disables Substrate, Cleanup Crew, and Plants. It never removes their DOM fields,
clears their drafts, or deletes saved data. Hydra navigation must not re-enable those fields
while off. Deep links to inactive inventory resolve to the reachable switch without changing
its value. Switching back on restores each section's prior expansion and draft. Untouched
inventory values (including unknown keys and nested records the form cannot represent) round-trip
unchanged; text edits never replace structured records. Existing dirty, residency, write,
restore-generation, and terrarium guards still apply.

Mixed inventory lists show only string entries in the ordinary text editor. Other entries appear
separately as read-only retained records, rendered with escaped key/value labels and nested lists
without assuming a species or schema. A concise notice appears only when retained records exist.
On edit, existing string positions consume the edited lines in order; structured entries retain
their relative source order, unused string positions disappear, and extra lines append after the
original entries. Clearing every line removes only strings. Save/reload preserves structured
contents exactly, including metadata. Structured soil values are read-only, with their contents
shown below the control; neither ordinary edits nor programmatic text changes can replace them.

## Passed setup checks

Only explicit successful checks go into native, initially closed **Passed checks (N)**
disclosures, separately for installation checks and each named enclosure. Enclosure groups
and the Setup Validation card cannot collapse around failures. Warning, error, unavailable,
unknown, stale, or unrecognized evidence states stay outside passed disclosures. Color is
paired with status text; checked timestamps and live-versus-cache explanations remain present.
These checks describe setup/connectivity, never animal welfare.

**Refresh checks** remains outside results, and useful scoped **Retest** actions remain in
their rows, including inside expanded passed checks. Replacing a focused row moves focus via
Refresh to its new row or closed passed summary; it does not steal focus after the keeper
moves elsewhere. Stale retest results cannot refresh a different terrarium's view.

## Informational privacy card

**Historical EX-05 surface:** the former **Privacy & Data Flow** card appeared after Support &
Diagnostics as static information, without consent, withdrawal, network fetch or storage actions.
It is absent from current Settings. Optional Gemini review has separate data-use disclosures and
consent controls; current data flow and historical protected-state exclusions live in
[`../beta-privacy-notice.md`](../beta-privacy-notice.md).

All examples use shared forest/glass tokens, native controls, visible keyboard focus, and
touch-sized disclosure targets. `/style-guide` represents the affected states; focused
EX-05 browser/visual tests cover responsive layout without changing unrelated Arcadia baselines.
The Bioactive-on example mirrors the three production inventory cards and all ten labeled
fields, not a combined fieldset. Shared inventory disclosures, text fields, and save controls
have a measured minimum 44px target; the compact switch uses its full clickable label target.
Composed browser evidence also captures all three production cards expanded at 320px and desktop.
