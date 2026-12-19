# Form submission safety

This contract covers the Owner-approved empty-form corrections. Delivery and verification evidence
belong in the [Feedback and Form Safety tracker](../projects/project-feedback-form-safety.md).
It extends the shared validation/normalization contract in [`DESIGN.md`](../../DESIGN.md), not a
global requirement that every optional input contain text.

## Care-profile identity

Stored resident and profile IDs are opaque. Preserve repeated and trailing hyphens when rendering,
collecting edits and targeting actions. Reserve active and archived IDs before generating missing
ones. When older versions could have conflated two IDs, prompt for review of historical notes and
measurements. Never redistribute records by matching names.

Resolve a saved primary ID against the original roster **before** generating any display IDs.
Carry that row and its own metadata through Settings, the registry, the enclosure manifest and
Markdown. A colliding display name must not change which animal owns the care sheet. If an edit
cannot be tied to its original resident, refuse it until the Owner resolves the IDs. Do not
rewrite historical IDs to reconcile a display collision.

For detach, the displayed resident ID must match the stored ID on the same row. A generated
ID can also displace the displayed ID of a later resident. Neither projection authorizes a
write, even if both residents share the profile. Count references by the original resident ID.
When a stored profile ID is projected differently, refuse edits, assignment, detach and deletion
through the ambiguous ID. This is distinct from creating a first card where none was stored.
On canonical records, only the validated roster defines profile usage. Active and archived
residents count; an old display copy cannot keep a former assignment alive after reassignment.
Legacy records still require checking the singleton and any inferred links.

Changing the primary resident's assignment derives the legacy care-sheet alias from the selected
profile. Choosing None clears that alias. If the alias holds the only copy, keep it with its former
profile verbatim before changing the link. If the alias and its profile have different nonblank
guidance, refuse both reassignment and detach until the Owner reconciles them. A legacy import
with a roster and a sheet but no profile collection can still seed a matching shared profile.
Check changed assignments against retained and newly submitted profiles before deriving any
display defaults. A missing or ambiguous destination rejects the entire save, including edits
to secondary or archived residents. Only an explicit None detaches a profile.
When the next primary has no explicit link, preserve the former resident's sheet before resolving
the destination by species. Do not seed a different species with the old primary's guidance.
Keep the alias identical to the retained primary profile, including Markdown indentation and line
endings. An explicit sparse clear of the displayed sheet also clears its legacy alias; sending an
unchanged form must not erase guidance stored only in the alias. This includes reassigning or
unlinking a resident while echoing the original alias and a blank profile. If a keeper clears the
displayed legacy card while switching profiles, keep the former card empty and display the selected
profile's guidance. A sheet-only edit updates the
linked profile with its metadata intact and detaches citations for changed text. Refuse two
different edits to the same sheet in one request.

An imported roster can have primary guidance without a profile collection. Resolve existing links
before generating IDs from species. The initial read, edit and reload use the same historical ID,
even when another resident appears first. If the primary has no saved link, the first profile save
includes the displayed card and its ID. For older card-only submissions, resolve a unique match against the
primary's **saved** species. Refuse ambiguous ownership. An explicit None is not a missing link.
Assigning an inferred card to another resident also saves that card, even when its text is
unchanged. Use only a choice offered by the original read and retain the original line endings.
Every historical link reserves its ID, including links on archived residents. Inferred cards,
manual additions and staged care drafts skip those IDs. If a card is missing, show **Saved
profile unavailable** on the affected resident instead of treating that link as None. Reject a
new card that would give the primary's guidance to another resident through an old link.
An unrelated enclosure edit must not create a profile or an assignment.
If editing the species on a card or resident would silently switch an inferred assignment to
or from saved guidance, reject the save before writing. Keep the draft and ask for an explicit
profile choice or None. Check secondary and archived residents as well as the primary.
When only the primary sheet exists, check the guidance each legacy resident would gain or lose.
Generated IDs can collide or change with roster order. On either storage format, check the
primary's saved species before resolving the first card. Changing sheet text alone, including
clearing it, does not change the assignment.

Photo scores and quality ratings belong to a specific resident and image. Removing the last
reference to an image clears both assessments from the saved record. Attaching a replacement
at the same path must not restore an old assessment. Check both `photo` and
`reference_photos.profile` for the profile image. Preserve the remaining slots and their
attribution, including when a sparse edit omits both assessment maps.

An older primary `resident` record can contain details absent from its matching `residents`
row. Apply edits by resident ID to each saved copy without replacing either with the other.
Echoed display defaults are not instructions to clear alias-only details. On a primary change,
keep compatible notes and extensions with the outgoing resident. Refuse a handoff that would
discard conflicting details or silently activate hidden profile or photo links.
For display and Markdown, fill missing origin, diet and individual care notes only from a
matching active primary alias. Use the roster's explicit values, including clears, for each
override separately. Keep the revision bound to the stored record, not the projection.

When a historical resident ID needs a different display ID, bind an unchanged non-primary row
to its original record at the submitted revision. Retain that record verbatim. Do not edit,
reactivate or promote a resident through a generated ID. Refuse omitted saved rows, duplicate
IDs and changes that would make a display ID refer to another resident. This does not affect
the first ID assignment for a singleton that never had an ID.

After Archive replaces the primary, Settings and Markdown can recognize a stale enclosure sheet
only when the outgoing primary's archived period ends at the start of the replacement's primary
period and the outgoing profile still holds the exact text. Show the replacement's own guidance
in that case. Validate the revision against the original file before persisting the corrected alias.
Unexplained differences between saved instructions still block destructive changes.

During occupied setup, Create waits for the current care-sheet file to finish loading. A new file,
manual edit or discarded setup cancels the pending read. Creation keeps the draft on a lost or
ambiguous response. A confirmed new enclosure retains the submitted resident details, confirmation
flags, diet and the sheet linked to that resident's care profile.

Fresh occupied creation uses version 3 of the existing registry publication journal. It records
the prepared baseline and Markdown, the new registry and the previous registry digest before any
enclosure files are written. The manifest is derived from the matching registration. Startup replay
accepts only missing or identical artifacts until the registry is published last. After publication
all artifacts must match. A conflict leaves recovery pending. Preserved-data reattachment and
residentless creation retain their own semantics; a version 2 restore journal still requires its
authorized restore participant. Startup may reclaim a process lock before expiry only with
evidence that the recorded process is gone or the PID has been reused. A live or unverifiable
owner keeps the journal pending.

Before making the registration visible, transfer the baseline lock to a reservation bound to
the journal, enclosure ID, registry and all three prepared files. Keep it under the registry
lock through journal removal and directory sync. Failed finalization leaves the reservation
in place across restarts and ordinary lease expiry. If removal succeeded but its sync was
interrupted, the last appended registry entry locates the reservation. Recovery repeats the
sync, confirms the journal is absent and verifies all published bytes before releasing the
reservation. Check the enclosure directory itself before looking for the lock and again after
the sync. A symlink or non-directory blocks recovery and registry writes; it does not mean the
reservation is absent. Never recreate missing files or reapply the seed after registration.

Commit completion by durably replacing the reservation owner while the baseline lock still
blocks writers. Repeat the lock and enclosure directory syncs before detaching it. A detached
completion proof stays discoverable until the rename is synced. It authorizes cleanup only:
neither it nor a completed lock found on restart may replace a successor's lock, replay the
seed or reject legitimate later edits. Startup checks earlier registered enclosures as well.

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
Generate Markdown from the active roster and linked care profiles even when the stored JSON omits
display aliases. A partial edit must neither persist those aliases nor invent a primary resident.

For older records with one resident and no saved ID, use the ID from the original read even when
renaming that resident. Merge onto the stored record, preserving omitted fields. Send individual
care overrides as an object containing the changed keys. An empty object changes nothing; clear
one note with an empty string or the diet override with an empty list.

Every client updating an existing baseline must read `GET /api/baseline` for that enclosure and
send its `X-Baseline-Revision` response header unchanged on `POST /api/baseline`. Send only the
intended edits. A missing revision returns 428 `BASELINE_REVISION_REQUIRED`; the server compares
the revision under the mutation lock and returns 409 for a stale edit. Read the current record and
review differences before trying again. Never retry an old full form with a new revision. Only an
explicit legacy initial roster can seed an absent record without a revision. A concurrent seed
cannot overwrite the winner. An unreadable baseline is unavailable, never an empty draft.
For `DELETE /api/residents/:residentId/care-profile` and `DELETE /api/care-profiles/:profileId`,
legacy clients must send the same GET revision. Canonical clients supply `context_epoch` as
before. The server checks the confirmation against the locked record, including after restore.
Keep edits on an incomplete success response; check the same enclosure before retrying an uncertain
write. A failure after configuration file replacement reports `CONFIG_SAVE_UNCONFIRMED`.
Temperature Unit and Overview Reading check that enclosure without using cached data. An unreadable
gateway error also requires a check: only an explicit refusal from the requested configuration
endpoint establishes that the write failed before replacement. A matching
read confirms visibility only, not durability. If the read differs, keep the draft for review;
if the check fails, both editors wait for a valid read before another write.

While a baseline save or retry is awaiting a receipt, lock the shared enclosure editor across
Settings pages. Keep its dirty state and announce the pending update outside the lock. A sent
change cannot be discarded by switching terrariums or tabs. Release the editor before focusing a
server-rejected field, preserve existing control restrictions and leave unrelated drafts alone.

Versioned edits send only the ID and changed fields of an existing profile. An inferred profile
needs its full identity on first save. Omitting a profile does not delete it. Preserve stored
sibling records, structured notes and nested target extensions. Track
legacy lighting rows by their original IDs through sorting and pairing. Preserve separate ON, OFF
and intensity steps when editing an independent interval. Refuse edits that would discard hidden
steps, keeping the draft available. A save or recovery receipt may reorder lights or supply the
deterministic label for a blank input, but must confirm the submitted identity, timing, visibility
and explicit labels. Return the saved label even when it contains a percentage that the chart
reader uses to infer intensity.

New Main Lights, UVB, fogger and mist rows keep one ID through edits and retries. Reserve saved
IDs first, even when a label or time changes or two new rows look identical. New fan timing IDs
remain server-assigned.

Schedules must be objects. A read or save with ambiguous saved row identities returns 409
`BASELINE_SCHEDULE_AMBIGUOUS`. Have the Owner check the saved schedule IDs before retrying.

## Numeric target values

Missing values, null, empty strings and whitespace-only strings remain missing. Numeric conversion
must not turn booleans, arrays or objects into target values. Valid supported numeric strings and
genuine numeric zero remain valid input to the existing bounds/order sanitizer; zero is never a
stand-in for missing evidence. Stored temperature targets remain Celsius.
Care-profile edits follow the same bounds, units and ordering as enclosure targets. Send both
endpoints of each edited range or clear both. An invalid range rejects the whole request before
publication. Omitted groups retain their stored precision and any incomplete historical evidence.
For enclosure humidity, the compatibility range uses the complete daytime pair, falling back
to nighttime. Copy only endpoints between groups. The source and other metadata stay with
their own day, night or legacy range, including when splitting a single historical band.
Retain metadata supplied alongside a complete range on that range only. An explicit profile
humidity clear must remain empty on reload even when a separate day or night range exists.
Sending a literal `null` for a profile range clears both endpoints even when the previous read
displayed an incomplete stored range as empty. Returning the unchanged read does not clear it.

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
