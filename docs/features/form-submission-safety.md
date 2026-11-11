# Form submission safety

This contract covers the Owner-approved empty-form corrections. Delivery and verification evidence
belong in the [Feedback and Form Safety tracker](../projects/project-feedback-form-safety.md).
It extends the shared validation/normalization contract in [`DESIGN.md`](../../DESIGN.md), not a
global requirement that every optional input contain text.

## Care-profile identity

A new or edited saved care profile requires a nonblank species or common name. A generated ID,
source selection or care-sheet prose is not a substitute for identity. Care-sheet text, source
provenance and optional notes/targets retain their existing missing-value semantics. Validation
normalizes ordinary text at the submit boundary and uses the existing associated inline errors,
first-invalid focus and Settings-subpage reveal behavior. Either identity field can resolve the
cross-field error; a failed submission preserves every draft.

An explicit saved profile array, including an empty array, is authoritative in the client. When
that collection is absent, only meaningful legacy identity or care-sheet guidance may supply the
legacy display fallback; a wholly empty fallback must not become an unsaved profile card that
blocks unrelated enclosure or resident-less inventory saves.

Previously saved incomplete records may remain unchanged during unrelated saves. This exception is
bound to the actual authoritative saved record under the mutation lock, not merely a caller-supplied
ID or a client assertion that a profile already exists. It cannot authorize changed invalid records,
new blank cards, assignment forgery or silent deletion. Repair and explicit guarded deletion remain
available; there is no data migration or bulk cleanup in this correction.

## Whole-draft validation

The baseline save boundary validates the semantic draft that will actually be submitted, including
values held in inactive Settings panels. Hydra's presentation-only control disabling is not an
exemption from required-field validation. Operationally unavailable controls remain non-editable;
do not globally enable controls to make native validation run.

Active-resident species retains its existing nonblank requirement. Resident names remain optional
on baseline edits. Resident-less enclosures and unchanged legacy incomplete data are not fabricated
into residents or rejected by stricter read-time authority schemas. Server-side write validation
mirrors these boundaries independently of DOM state and preserves canonical roster identity/order,
primary and historical period topology.

## Non-destructive baseline requests

Empty/non-object save bodies fail before any persistent mutation. A missing enclosure or environment
target field on a supported partial update means preserve the saved value, not synthesize an empty
replacement. Explicit supported clearing remains distinct from omission. Fresh enclosure seeding
continues to use its existing empty scaffold; that scaffold is not an implicit reset command for an
existing baseline. Invalid requests cannot replace the roster or clear unrelated fields.

## Numeric target values

Missing values, null, empty strings and whitespace-only strings remain missing. Numeric conversion
must not turn booleans, arrays or objects into target values. Valid supported numeric strings and
genuine numeric zero remain valid input to the existing bounds/order sanitizer; zero is never a
stand-in for missing evidence. Stored temperature targets remain Celsius.

## Intentional empty operations

Keep these existing semantics; the audit does not authorize blanket required flags:

- Optional inventory lists, optional enclosure descriptions and supported target/weight-target
  clearing may intentionally become empty/null.
- Empty caretaker-note text can append a clearing revision without deleting historical rows.
  Resident-note creation/revision still requires actual text.
- Camera password omission can preserve a previously saved secret. Credentials/passwords remain
  byte-exact and outside ordinary-text trimming.
- Reports, timelapse, diagnostics and backup actions may use their documented defaults or optional
  feedback; blank custom report ranges, invalid uploads and missing required confirmations still fail.
- Explicit resident-less creation is not a missing-species bypass. Authentication's supported
  email-as-username fallback is not an empty account.

## Evidence requirements

Regressions must show zero writes and retained drafts for invalid input, successful explicit
clearing, preserved omitted/unknown saved fields, valid legacy round trips and valid zero values.
Exercise both baseline modes and the cross-subpage save sequence, plus direct API bypass attempts.
Static source review and unit helper checks do not replace the real submit-to-persistence witness.
