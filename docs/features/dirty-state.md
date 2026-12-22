# Unsaved work and navigation protection

Issue #969 separates genuine unfinished work from programmatic presentation changes. Settings
navigation confirmations, native browser leave/reload protection and deferred idle reload must
agree about draft ownership without treating the currently visible tab as the only draft owner.

## Semantic draft contract

- A draft differs from the owner's clean semantic baseline, not its rendered screen, focus,
  validation state, generated accessibility IDs, capability annotations or request generation.
- Validation may add inline errors and help associations but must not change an anonymous input's
  draft identity. Clearing validation allocates no new identity. Authored input IDs remain intact.
- Ordinary editable text uses the same ASCII-edge-whitespace equivalence as normalization.
  Internal spaces, newlines and non-ASCII whitespace remain significant. Passwords and explicitly
  significant-whitespace editors remain byte-exact. Structured values are not text-normalized.
- Hidden panels, disabled controls and temporary save locks do not change comparison semantics.
  Disabling a dirty field does not make it clean, and re-enabling a clean field does not dirty it.
- Adding or removing a meaningful repeater row remains a change even before its fields are filled.
- A view/filter/player selection is not automatically a persisted draft. The saved-timelapse
selector changes only which existing video is displayed. Excluding it must not exclude genuine
render choices, unrelated editors or active rendering.

## Explicit field ownership

Every shipped control has an inherited `data-draft-policy`: `fields` explicitly opts into field
tracking, `semantic` defers to its feature's named guard, and `ignore` denotes non-draft controls.
Field and semantic policies declare finite owners and surfaces; an inventory regression rejects
unclassified controls. Browser event trust alone is not evidence of keeper intent.

Only connected, rendered, visible, enabled editable fields may create a new field baseline or draft.
Hidden/autofill/restoration events cannot invent a draft. Genuine drafts created while visible retain
their captured ownership after hiding or detachment. A stale clean hidden baseline is invalidated
before a new visible interaction, not promoted to unsaved work. IME input and meaningful non-ASCII
whitespace remain protected. Current-password reauthentication fields exist only in their visible
step, are wiped/unmounted afterward, and are not content drafts; account operations remain guarded.

Successful owner-current saves/hydration may rebaseline only that owner's affected fields, without
erasing newer edits. Explicit discard/reset releases only its admitted container; navigating or
backgrounding never commits, discards or automatically saves a draft.

## Sensor Assignment

Sensor authority remains keyed by enclosure and recorded label, never mux-channel identity.
Recorded labels, original identity fields and authority projections are not rewritten merely to
normalize a comparison. An unrelated connection save must not silently change a recorded identity.

Dirty comparison includes underlying connection rows and actual changed action inputs. Opening
Rename, Purpose, Assign or Reassign without changing their opening values does not itself create
a draft. Edit reads current inputs; Review and error states retain the same draft semantics.
Versions, response errors, focus intent and presentation steps are not edits. Returning values to
their opening semantic values clears only the corresponding edit; underlying connection edits
remain protected through opening another action and returning Back.

Replacement loads are admitted only while clean, after explicit discard or after a confirmed save.
Loading markup is not a deletion of every assignment. Failed loads and stale responses must not
discard or rebaseline newer keeper edits. Current authoritative response publication remains
generation- and context-guarded. Scan annotations do not become assignment authority.

Bind a pending reload to its source node and the draft it started with. A new detection result may
update probe availability, but may not undo a removal or reset another row's connection or purpose.
Keep the rescan confirmation. During confirmation, disable only the controls owned by the assignment
operation and restore their previous availability and focus after a failure.

Before starting a cross-node move, verify that an eligible destination exists and the operation can
proceed. Recheck at submission. Source removal and destination assignment are separate operations:
show the monitoring gap and identify the unfinished step if the second operation fails. Never merge
histories or repeat a confirmed removal as a side effect of retrying assignment.
The keeper's tab retains the exact pending move request across Close and reload until its outcome
is known. If tab storage is unavailable, stop before sending. Check the operation ID and node
before accepting a receipt. A successful retry must use the same request and operation ID.

## Independent unfinished operations

Draft protection and operation protection are separate. An unchanged editor can be clean while
a write, response-body read, reconciliation, cross-node move, report or timelapse render remains
active. Making a viewing state clean must not remove an operation's guard. Clearing one owner
cannot release another owner's work. Save/discard never implicitly applies to unrelated forms.

Existing hidden and detached unfinished drafts continue to defer idle refresh. Deferred idle
reload stays silent, performs no automatic save/discard, and retries only after every blocker clears.

## Privacy-safe attribution

Both custom Settings confirmations and native unload protection need attributable owners, not
inference from the visible page or an empty dirty banner. Attribution uses one bounded short-lived
record with finite static surface, owner, reason, field-role and lifecycle identifiers. It contains
no field values, passwords, labels, enclosure IDs, row keys, URLs, snapshots or arbitrary errors.
Storage failures must not alter navigation protection, and idle retries produce no diagnostic spam.
Field attribution additionally distinguishes finite source/capture categories and connected/visible
state. It must describe the captured owner, not infer ownership from the currently visible tab.

After a native unload warning, the next visit can show a brief reminder for up to ten minutes.
The reminder identifies a pending sensor change, other work in progress or unsaved edits. Static
diagnostic identifiers stay out of the message. An in-app confirmation already told the keeper
what would be discarded, so it does not trigger a second warning on the next visit.

## Evidence and Owner verification

Focused frontend regressions exercise normalization exclusions, anonymous validation, live edits,
semantic reversion, independent guards, loading generations and failed save/discard paths. Real-app
browser checks use actual focus/blur and keyboard selection, Settings navigation and native reload,
paired with genuine-edit controls. A scripted value assignment without focus is not equivalent to
the captured-baseline interaction sequence that reproduced the saved-video warning.

Synthetic desktop/mobile-sized browser success does not establish physical-device acceptance or
attribute the Owner's intermittent recurrence. After deployment, the Owner should:

For the 3.16.14 recurrence, repeat untouched browse/background/resume/address-bar reload on Overview
and Trends in Firefox Android 159.0 with built-in autofill, across two fresh page lifecycles. Pair it
with a genuine visible draft and verify protection/release. Earlier successful acceptance was
withdrawn after recurrence and must not be reused as proof.

1. Browse Settings and leave an unchanged schedule field, then navigate and reload without a warning.
2. Open an unchanged sensor Rename/Purpose editor and navigate without a phantom draft warning.
3. Select an existing timelapse, move to Timeline and reload without a native unsaved-work warning.
4. Make a genuine edit, verify protection, then revert/save/discard it and verify release of only
   that draft. Cancelled confirmations must retain the draft.
5. Repeat quick navigation during slow Settings loading and mobile background/resume. If a false
   warning recurs, report browser/version, preceding viewing actions and only the static diagnostic
   reference, never private field values, addresses or screenshots containing care records.

Issue investigation, milestone evidence, releases and remaining limitations are retained in the
[Ghost Edits tracker](../projects/project-ghost-edits.md).
