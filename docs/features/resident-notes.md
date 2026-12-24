# Resident notes

Project [Logbook](../projects/project-logbook.md) adds caretaker notes that a keeper explicitly
associates with one resident. They complement, and never replace, the general day caretaker note.
Notes are keeper-entered records. Gaia does not generate, summarize, score or interpret them, and
never attributes a note to a resident on its own.

## Storage: one line type in the existing day file

A resident note revision is a JSON line appended to the enclosure's existing
`observations/<date>-observations.jsonl`, the same file and append path as the general
`caretaker_note`.

Compatibility is stated per consumer, not assumed:

- Caretaker-note surfaces (`GET /api/caretaker-note`, the observations list, diagnostics markdown,
  Timeline notes) select `type === "caretaker_note"` and ignore resident notes, so the day's general
  note, including in releases before Logbook, is unchanged.
- Media and sighting consumers ignore rows without image or sighting fields.
- Raw readers (`readObservationsRange`, record iterators) return resident-note rows, and row counts
  (restore `observation_count`, Timeline scan budgets) include every revision line.
- Restore accepts unknown observation types. The v1 backup line filter keeps resident-note rows
  because they never carry `resident_sighted`; its frozen blank-line removal, newline
  normalization and invalid-UTF-8 replacement still apply to the whole file, as for every row.

LB-03 records a rollback rehearsal: the unchanged caretaker-note, observation, preference-write,
backup export and restore implementations of the 3.6.1 release revision (`bbae1c0a`, from
`release-ledger.jsonl`) run against mixed day files whose resident-note revisions follow the last
general note, and the exact revision and results are recorded in the tracker. Testing a
release-shaped file only through current code is not rollback evidence. Compatibility claims are
limited to the rehearsed release.

```json
{"type":"resident_note","version":1,"note_id":"<UUIDv4>","revision_id":"<UUIDv4>","revises":null,
 "terrarium_id":"habitat","resident_id":"resident","date":"2026-08-01","note":"Keeper text",
 "source":null,"context_epoch":"<epoch at write>","entered_at":"2026-08-02T12:00:00.000Z",
 "actor":{"kind":"keeper","label":"Keeper"},"request_hash":"<sha256>"}
```

Version 1 chain rules, frozen for every writer:

- A root revision has `revises: null` and `revision_id === note_id`, the create operation's UUID.
  Each edit appends one line whose `revision_id` is its operation's UUID and whose `revises` names
  the revision it replaces, which must appear earlier in the same file.
- Every revision in a chain has the same `note_id`, `terrarium_id`, `resident_id` and `date`, and
  `date` equals the file name's date. Dates never change; revisions are never moved or rewritten.
- Operation UUIDs (`revision_id`) are unique across the whole enclosure, for notes of any resident.
- `source` is `null` for ordinary notes and on every non-root revision. A linked root carries the
  LB-06 provenance below; an item's `source` comes from its root. From LB-03 the version 1 reader
  accepts that root provenance and the linked-chain limits, even before link creation is enabled.
- `context_epoch` records the epoch at write time. Validation never requires an older revision's
  epoch to equal the current epoch.
- `actor` is the role-level provenance used by resident weights (`keeper`, `demo`, `local`), not a
  named person. `request_hash` is SHA-256 of the canonical serialization (sorted keys) of
  `{operation, body, terrarium_id, resident_id, note_id}` where `operation` is `create`, `revise`
  or `link` and `note_id` is the route target or `null`.
- Appends never alter earlier bytes. An unterminated last line receives a separator first.

## API

Resident-scoped endpoints require `terrarium=<registered-id>` and
`resident_id=<explicit-resident-id>`; the date view requires `terrarium` and `date`.
Malformed `terrarium` identifiers (not a string, or a value that fails the registry's terrarium identifier pattern) are rejected by the shared terrarium scope middleware with 400 (`TERRARIUM_INVALID`), and well-formed but unregistered identifiers with 404 (`TERRARIUM_NOT_FOUND`); a missing selector, malformed `resident_id`, or invalid `date` returns 400 from the route.
There is no default enclosure, primary-resident inference, or alias fallback. Owner and Keeper may read and write; routes are
declared in the central authorization matrix and Arcadia demo policy. Demo requests use only the
trusted session workspace, its generation and lifecycle fences, and quota. All responses are
`Cache-Control: no-store`; errors are `{code,error,retryable}` with no filesystem detail.

`GET /api/resident-notes?terrarium=...&resident_id=...` returns:

| Field | Meaning |
| --- | --- |
| `terrarium_id`, `resident_id` | Exact scope |
| `context_epoch` | Baseline revision for this recipient; pin it when opening a draft |
| `installation_timezone` | Defines today and civil-day occupancy |
| `items` | Notes for this resident, newest date first, then by root `entered_at` |
| `unavailable` | `{note_id,date}` for this resident's chains that could not be resolved |
| `skipped_lines` | Resident-note rows whose note identity could not be read |

Each item has `note_id`, `date`, `note` (effective text), `revision_id` (current leaf), `source`,
`created_at`, `updated_at`, `actor` (of the leaf) and `revisions`: every revision, oldest first,
with its text, `entered_at` and actor. General notes, legacy notes and other residents' notes are
never included. There is no pagination or revision token.

`GET /api/resident-notes?terrarium=...&date=YYYY-MM-DD` (no `resident_id`) returns the same item
shape for every resident on that date, each with `resident_id`, for the day editor and Timeline.
Its `unavailable` entries also carry `resident_id`. Supplying both `resident_id` and `date` is 400.

`POST /api/resident-notes?terrarium=...&resident_id=...` creates a note:

```json
{"operation_id":"<UUIDv4>","context_epoch":"<epoch from GET>","date":"2026-08-01","note":"Keeper text"}
```

`POST /api/resident-notes/:noteId/revisions?terrarium=...&resident_id=...` edits one:

```json
{"operation_id":"<UUIDv4>","context_epoch":"<epoch from GET>","note":"Corrected text"}
```

Responses are 201 on append and 200 on exact replay. Rules, in order:

1. Bodies accept these fields. The optional legacy `revises` UUIDv4 on edits is type-checked but
   does not select the parent revision. IDs are lowercase UUIDv4 strings. Unknown fields and invalid
   types are rejected. Older clients must refresh history and include `context_epoch` for new writes.
2. Ordinary note chains accept 1–4000 characters, counted as Unicode code points. Linked chains
   accept 1–16000 characters for the root and every edit. Text must contain a non-whitespace
   character; NUL, non-layout control characters and lone surrogates are rejected. Unsupported text
   is refused, never normalized or truncated. Clients render with text APIs. A rollback to 3.7.0,
   which counted bytes, shows a longer non-ASCII note as unavailable until rolled forward; its
   line is never changed.
3. Under the lock, scope, authorization, restore state and workspace authority are rechecked live.
4. Exact replay: an existing `revision_id` equal to `operation_id` with the same `request_hash`
   returns 200. A different hash is 409 `NOTE_OPERATION_CONFLICT`. `request_hash` covers the body
   as sent, legacy fields included. Exact replay precedes the recipient check. For an unchanged
   recipient and matching revision it returns the current item. When the recipient was removed,
   the revision is stale or the committed request had no epoch, the response acknowledges only
   the committed revision with `unavailable: true`. It never includes later edits in that case.
   A new append requires the history's `context_epoch` to match the full enclosure baseline under
   the mutation lock and again at append. A missing or stale epoch returns non-retryable 409
   `NOTE_EPOCH_CONFLICT`, even if another resident or an unrelated enclosure setting changed.
   A missing recipient on an otherwise current roster returns 404 `NOTE_RESIDENT_NOT_FOUND`.
5. `date` is a strict Gregorian `YYYY-MM-DD`, not after today in the installation timezone, and must
   intersect one of the resident's occupancy periods using the resident-weight rule. Active and
   archived residents both accept notes within their occupancy.
6. Last write wins, as for the general note: an edit appends a revision naming the chain's
   current leaf at append time, so concurrent saves form one linear chain and every earlier version
   stays in history. A quarantined or unavailable chain, an unknown note, or a note of another
   resident or enclosure is 409 `NOTE_REVISION_CONFLICT`. Text equal to the current leaf's text is
   400 `NOTE_UNCHANGED`.

Several notes may share a date and resident, and different residents may have notes on the same
date. None of them replaces another or the general note.

## Locking and reads

Writes retain the enclosure's `enclosure_baseline.json.mutation-lock` across scan, validation and
append, which serializes all resident-note writers for the enclosure. The append goes through
`lib/observation-log-store.js`, which takes the per-day observation lock. After asynchronous
scanning or recovery, and again inside the acquired day lock immediately before the append, the
service rechecks live scope, authorization, restore state and demo authority, then reads the
chain's current leaf from the day file and appends the revision naming it; that final check, leaf
resolution and append are synchronous within the critical section, so concurrent saves serialize
into one linear chain. Reads revalidate authorization and scope
after asynchronous scanning and before returning private DTOs. Holding the baseline lock does not
freeze authentication state. There is no unconditional append after an unlocked leaf check.

Reads scan the enclosure's day files in date order with bounded descriptor reads and strict UTF-8
decoding. Limits match the Timeline source reader: 1 MiB per line, 256 MiB aggregate, 30 seconds,
and 100,000 directory entries and 100,000 scanned lines, counting unrelated and blank lines before
filtering. Enumeration and processing yield in batches of 128, and limits are checked before any
collection grows. Exceeding a limit is 503 `NOTE_SCAN_LIMIT`; results are never truncated. Only
initial absence of the directory or a file means no notes; an enumerated file that disappears is a
changed snapshot. A line is parsed only if its bytes contain `resident_note` or a `\u` escape; the
parsed `type` decides recognition. Measure the scan before adding any cache or index.

Validation covers the whole enclosure:

- Readable `note_id`, `revision_id` and `revises` values identify the chains a bad row implicates.
  Forks, cross-links, duplicate revision IDs and rule violations quarantine every affected chain:
  it is listed in `unavailable`, and no affected chain returns an older revision as current.
- Only genuinely unassignable rows enter `skipped_lines`. Prefilter-positive lines that fail UTF-8
  or JSON decoding also count there. Any skipped line shows **Some note records could not be read.**
- Unknown `version` values quarantine their chain rather than downgrading it.
- Exact replay of a valid persisted revision in a quarantined chain returns its committed revision
  with the chain marked unavailable, not a fabricated current item.
- Only when a snapshot cannot be read consistently (filesystem fault, file changed or disappeared
  during the read) is the whole request 503 `NOTE_HISTORY_UNAVAILABLE`.

## Surfaces

- **Residents & Care:** a **Notes** action on each active and archived resident card opens the
  resident notes dialog (LB-05). Active cards place **Notes** below **Measurements** and **Archive**
  last, right-aligned on wide screens. Archived cards show the name and species, then the archive
  reason and any recorded arrival and departure dates, then the available actions in order:
  **Legacy profile**, **Reactivate**, **Measurements**, **Notes**. Archived actions are equal in
  width and height and stack when space is tight. New notes are associated with that resident.
  The dialog has the weight dialog's privacy invalidation, draft protection, focus handling and
  reload blockers. Keep one 44 × 44px **Close notes** × at top right beside the draft or saving
  status, above the [scrolling body](resident-weights-ui.md#recovery-scope-and-accessibility).
  Long names scroll with the editor. Bring the first invalid date or note into view on submit.
- **Dialog reading and editing:** the dialog title and accessible name are **Notes: <name>**. There
  is no introductory paragraph. An **Add note** button sits above the note history; the form is
  hidden until it is pressed, then appears in its place above the history. Notes are newest date first,
  with preserved line breaks, role-level entered-at timestamps and an **Edited** label. **Earlier
  versions** lists every revision and labels the current version. Linked notes name their
  general-note date; unavailable chains expose no text or editor. **Edit note** opens the same form
  in that place with the text loaded and the textarea focused. **Cancel** or a successful save hides
  the form and restores the **Add note** button; focus returns to the button that opened it. Dates are installation-calendar days and cannot change during
  editing. The counter shows characters remaining, counted as Unicode code points (4000, or 16000
  for linked chains). Archived residents can add and edit within their recorded occupancy.
  Disabling a focused save button or field immediately focuses Close without scrolling the
  history. If the draft remains actionable, an automatic handoff returns to Save or
  **Retry same note**. A deliberate focus move takes precedence, including a return to Close
  while the history is being replaced. Keep the background page locked. List reloads preserve open
  revision disclosures and restore removed controls by note ID and role. Focus stays on the dialog
  heading during replacement, or if the equivalent control is unavailable. If the rebuilt control,
  heading or selected filter is clipped after history or status changes, scroll only the dialog body
  to reveal the current focus. Leave an already visible choice in place. When the resident or
  workspace changes, move focus from a disappearing record to the heading before clearing history.
  Keep a discard prompt in control through a delayed read, including immediate privacy redaction.
  Open each discard warning at its first line, with focus on **Note draft discard warning**.
  Arrow keys scroll the message under the title. Tab reaches **Keep editing** and **Discard draft**.
  Escape or **Keep editing** preserves the draft and any exact retry information.
  If a discard prompt loses its return control during redaction, either answer returns focus to
  the surviving dialog's heading. Confirming an actual close still dismisses the dialog. Tab and
  Shift+Tab include the redacted notice only when it overflows, so the whole notice can be read.
  Reveal the textarea when opening the editor or tabbing to a kept draft in a short viewport.
  A textarea's native CR/LF presentation alone is not an edit; merely opening it cannot append
  a newline-only revision.
  Stored text and earlier revision bytes are never rewritten.
- **Find recorded notes:** **Find in current notes** matches a trimmed, case-insensitive literal
  substring of the latest saved text only. **On date** matches the recorded installation-calendar
  day, not the edit timestamp. If both are set, a note must match both. **Clear filters** shows all
  readable notes again. These controls sit outside the editor: they do not change drafts, request
  data, or save the criteria anywhere. Criteria last only for this dialog, including successful
  reloads, and are cleared on close or authority loss. No previous results are shown during loading
  or on failure. Filtering preserves record order and open revision disclosures; when the current
  edit control is filtered out, focus falls back to the search field without overriding a keeper's
  deliberate focus change. Unavailable cards and skipped-record warnings remain visible but are
  not counted as matches. With active filters, complete history can say **No matching notes**;
  incomplete history instead says **No matches in readable notes** when nothing matches and
  always discloses that results are incomplete. A skipped-only history is not an empty history.
- **Draft recovery:** uncertain writes keep their exact payload and operation UUID, with copyable,
  read-only inputs and **Retry same note**. Concurrent text edits for the same recipient still
  append to the latest version without a conflict review. If the baseline changes, keep the draft
  copyable with Save disabled. Never attach its text to the refreshed roster automatically. Close
  and refresh Settings or Timeline before reopening Notes. A missing or unavailable chain never
  becomes editable; if its history cannot be read at
  save time the draft is kept with a **Reload** action and nothing is resubmitted. Closing or
  replacing a submitted draft warns that it may already be saved. Authority loss clears private
  text immediately, without asking to retain it. Notes use their own unload guard, not the generic
  idle-field draft map.
- A `409 DEMO_WORKSPACE_STALE` response stops retries in both the day log and Notes dialog.
  The keeper can select and copy the draft before reloading. If an earlier attempt lost its
  reply, the warning also asks the keeper to check for a saved note before entering it again.
  Returning to the original date and enclosure restores the rejected resident as a **Kept draft**
  option even when the workspace is gone. Losing access still clears the private text and names.
- **Day editor and Timeline:** the Daily Caretaker Log keeps its original layout plus one **Note
  for** dropdown (see below). Timeline resident-note cards are labeled with the resident's name
  (archived residents keep their name; an unknown ID is **Unknown resident**, never dropped), and
  **View all notes for <name>** opens that resident's Notes dialog. A successful log save refreshes
  Timeline once.
- The general day note keeps its current behavior, copy and append history.

### Timeline items (LB-04)

The Timeline `note` source yields one additional item per resident note on each date, using the
same validation and quarantine projection as `/api/resident-notes` (never a second interpretation):

```json
{"id":"<stable>","type":"note","kind":"resident","date":"2026-08-01","sortTime":1785585600000,
 "note_id":"<UUIDv4>","resident":{"id":"resident","name":"Resident name","archived":false,"context_epoch":"<epoch>"},
 "note":"Effective text","edited":true,"unavailable":false,"source":null}
```

- `sortTime` and the time metadata come from the root revision's `entered_at`. Existing caretaker
  items are unchanged and have no `kind`; consumers treat a missing `kind` as the general note.
- `resident.name` and `resident.context_epoch` come from the same authority read, independent of
  the historical note's epoch. If a cached card lacks a revision or the first history read returns
  a different one, refresh Timeline before opening the resident's history. An ID that is not in
  the authority has `name: null` and `archived: false`, shown as **Unknown resident**.
  A resident actually named “Unknown resident” retains the usual history action, archive marker
  and disambiguation by ID. The name itself never determines roster membership.
- A quarantined chain yields `unavailable: true` with `note: null`; it is labeled, never hidden.
- The stable ID is derived from scope, date and `note_id`, so edits keep the item's identity.
- The `note` type filter covers both general and resident notes.

### Day editor

The Daily Caretaker Log keeps its compact pre-Logbook layout: one textarea, **Save Note** and
**Close**, with one labeled **Note for** select above the textarea. **Enclosure** is the
default; the other options are the enclosure's residents from the loaded roster, archived residents
marked **(archived)**. The log itself names the enclosure and date. An unnamed resident uses the
species, with the resident ID when needed to distinguish similar choices. A quarantined row with
no recipient ID does not block access to other residents' notes. The log has no separate
resident-note list, add or edit section, or link form.

- Day files, caretaker reads and writes, Timeline ranges and browser navigation use real Gregorian
  dates from `0001-01-01` through `9999-12-31`. An invalid selection retains the previous valid day
  and warns the keeper. No repair or rewrite of old day files occurs.
- Each save releases its own editor before refreshing a visible Timeline for the same day and
  enclosure. A late refresh cannot unlock another save. Editing through **View all notes** keeps
  the selected Timeline sources and returns focus to the refreshed card when available. Closing
  Notes during its history reload cannot cancel that Timeline update. Follow-up writes still
  require the original recipient and roster revision. A failed refresh or a first page without
  the original action does not invalidate a separately verified history. A contradictory roster
  revision or a changed recipient does.

- **Enclosure** keeps the same GET, POST, prefill and overwrite confirmation. Editing during a save
  leaves the newer draft open. The acknowledged note appears in Timeline and the next overwrite
  still needs confirmation. Closing with an unsaved draft is silent and keeps it for its date.
- With a resident selected, the textarea loads that resident's available note with the latest
  `created_at` from `GET /api/resident-notes?terrarium=...&date=...` (unavailable entries are
  ignored), or is empty when there is none. Unchanged text says **No changes to save.** without a
  request. Changed text for an existing note asks **Update <name>'s note for this date? Earlier
  versions stay in that resident's Notes.** and appends a revision (last write wins);
  with no existing note, saving creates one for the log's date. A successful save shows **Note
  saved for <name>.**
- Resident writes send the operation UUID, recipient epoch, text and (on create) date. Uncertain
  writes keep their exact request even across baseline changes. **Retry same note** can confirm a
  committed write without binding a draft to a replacement. Closing and reopening the log or
  switching recipients retains the read-only text and retry instructions. **Discard draft** asks
  for confirmation because the note may already be saved. Cancelling keeps the exact request.
  If reopening fails to load the roster or history, the pending draft stays copyable. **Reload**
  checks history without sending the note. **Discard draft** remains available.
  `NOTE_UNCHANGED` shows **No changes to save.** Unreadable history keeps the draft with **Reload**;
  nothing is resubmitted automatically. Occupancy and date errors appear inline.
- The day editor requires a verified roster revision matching the date history. It fetches a fresh
  roster if the cached one lacks a revision or is known to be stale. A removed recipient's draft
  stays selectable by its original name on the original date for copying or explicit discard.
- Drafts and retry information are kept separately by enclosure, date and target. Switching **Note
  for** swaps to that target's draft or loaded text without prompting, and closing dirty drafts is
  silent. The unload guard covers dirty drafts, retry payloads and pending writes; pending writes
  block closing, date changes and Back/Forward. Authority loss clears every draft, retry payload and
  the dropdown's resident names. A verified account or Demo change retires open editors and
  pending requests, including measurement retries. A current Timeline 401 or 403 clears private
  records before reading the response body. A superseded denial, unchanged account or transient
  network failure cannot discard the current keeper's draft.
- Hiding the tab immediately holds record writes, including continuations after confirmation or a
  date lookup. Returning checks the account and workspace even during a pending Settings save.
  A reset can change the Demo workspace generation without changing its enclosure ID. A different
  generation, expired workspace or deleted workspace retires the old drafts and retries.
- If the first account status is unavailable, the display role alone cannot authorize record writes.
  Keep the enclosure list loading and hold writes until verification. This leaves restored Reports
  free to confirm read-only mode from their own response.
- If verification fails, a save attempt offers **Recheck account** or **Keep editing**. The check
  reads only account and workspace status. A match permits a separate deliberate save. Rechecking
  cannot resubmit a note, measurement, unit, weight target or Settings change.
  Losing access releases a stalled enclosure save immediately so the keeper can close the log.
  Cancelling the browser request cannot establish whether the server already saved the note.

## Backup, restore and demo

Resident notes travel inside the existing observation day files with the rules above. Demo
workspaces use synthetic Arcadia fixtures only and never read real notes.

## Linking an existing general note (LB-06)

A keeper may deliberately associate an existing general note with one resident. The server appends
an ordinary root revision whose `note` is a verbatim copy of the cited general note's text and whose
`source` is server-built provenance:

```json
{"type":"caretaker_note","date":"2026-08-01","timestamp":"<source timestamp>","line_sha256":"<sha256>"}
```

- `line_sha256` hashes the cited line's exact bytes excluding its terminating LF; a preceding CR is
  part of the line. The request names the source by `date`, `timestamp` and `line_sha256`; the
  server finds that exact `caretaker_note` line, or returns 409 `NOTE_SOURCE_CHANGED`.
- The copied text follows the linked-chain limit above. An empty or longer source is refused with
  400 `NOTE_SOURCE_UNSUPPORTED`, never truncated. The same source can be linked once per resident
  (409 `NOTE_ALREADY_LINKED`); different residents may each link it.
- The general note line is never edited, relabeled or hidden. Later edits to the linked note append
  revisions as usual and do not change the general note.

### Linking API (LB-06)

`POST /api/resident-notes/links?terrarium=...&resident_id=...`

```json
{"operation_id":"<UUIDv4>","context_epoch":"<epoch from GET>","date":"2026-08-01",
 "source_timestamp":"2026-08-01T10:00:00.000Z","source_line_sha256":"<64 hex>"}
```

- The body accepts exactly these fields. Rules 1, 3, 4 and 5 of the create endpoint apply in the same
  order (shape, live rechecks, exact replay with operation `link`, recipient epoch, date and occupancy).
- The server reads `<date>-observations.jsonl` under the same locks and finds the `caretaker_note`
  line whose `timestamp` equals `source_timestamp` and whose exact line bytes (excluding the
  terminating LF; a preceding CR is part of the line) hash to `source_line_sha256`. No match is
  409 `NOTE_SOURCE_CHANGED`. Any `caretaker_note` revision may be cited, not only the latest.
- The cited `note` must be 1–16000 characters (code points) with a non-whitespace character and
  no NUL, non-layout control characters or lone surrogates; otherwise 400
  `NOTE_SOURCE_UNSUPPORTED`. It is copied verbatim.
- If this resident already has a valid linked root with the same `source` (date, timestamp and
  line hash), the request is 409 `NOTE_ALREADY_LINKED`. Other residents may link the same source.
- The appended root has `revises: null`, `revision_id === note_id === operation_id`, the copied
  `note`, and `source: {"type":"caretaker_note","date","timestamp","line_sha256"}` built by the
  server. Responses are 201 on append and 200 on exact replay, with the same replay limits as creation.

The date view adds `general_note`: the day's current general note (the last valid
`caretaker_note` line, as `GET /api/caretaker-note` selects it) as
`{"timestamp","note","line_sha256","linked_resident_ids":[...]}`, or `null` when there is none.
`linked_resident_ids` lists residents with a valid linked root citing that exact line.

### Linking UI

The frontend has no linking controls: no link form in the day log and no **Link to a resident**
action on Timeline cards. With the **Note for** dropdown, keepers write resident notes directly.
Previously linked notes remain readable and editable under the linked-chain limit and keep their
**Linked from the general note for <date>** provenance in the Notes dialog and on Timeline cards.
New links use the same recipient check as direct notes.

## Copy

Use neutral, factual labels: **Notes: <name>**, **Add note**, **Edit note**, **Earlier versions**,
**Note for**, **Enclosure**, **No notes for this resident yet**, **Some note records could not
be read.** Never describe a note
as a health finding, alert or recommendation. See [safety and confidence language](../safety-confidence.md).
