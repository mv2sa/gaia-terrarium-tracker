# Weekly reports

Open **Reports → Weekly reports**, choose an enclosure or reference zone, then choose a week.
The newest saved week opens first. Each probe shows temperature and humidity sample means,
sample counts, measurement coverage, and the dates being compared. **Download weekly report (.md)**
includes the comparisons and the full deterministic report. The history selector has its own scope.
The header selection, manual report, and any open Keeper AI review keep their own context.

## Schedule and comparisons

The installation runs the sweep on Saturdays at 05:00 in its configured IANA timezone.
The report worker uses that timezone for older Pi readings stored without a UTC offset.
Readings with an explicit offset keep their recorded instant. A Friday reading stored under
Saturday's date on the Pi still appears in Friday's report. Live Pi reads and retained daily
files use the same installation-local cutoff.
The report covers the seven complete local dates ending Friday. Each comparison also spans
seven complete dates. The previous week ends seven days earlier. The one-month and three-month
windows end on the same calendar day of the earlier month, clamped to that month's last day.
For a report run on June 1, 2024, the report week ends May 31, the one-month window ends
April 30, and the three-month window ends February 29.

The supervised worker reads each range from retained source records using the shared compiler.
All four windows share one server-authority database snapshot when using server sensor history.
The report can therefore include the three-month comparison on the first run. Each value describes
the recorded samples for that scope and series. Coverage uses the supported duration divided
by the entire local week, including a daylight-saving transition. The history view and Markdown
identify recorded instrumentation gaps by period, reason, marker count and timestamps, including
periods with zero readings. Markers from different producers at the same instant each count.
Unavailable history has its own status. Matching labels alone cannot establish
that a physical probe or calibration stayed the same. The view presents the values side by side.
Scheduled generation runs locally with the caretaker-log section off.

The rolling 24-hour section ends at the last eligible sample within the report dates.
A timestamp with conflicting values for every measured metric cannot anchor this section.
A reading at Saturday midnight can establish coverage through the end of Friday. Its value
and timestamp belong to the next week’s sample statistics.

Disabling sensors stops live reads for that scope, including a room used as the reference for an
enabled enclosure. Completed weeks can still use the room's retained server history or Pi cache.
Unreadable or damaged retained history is marked unavailable. If some readings can be recovered,
the comparison and sensor section identify the partial read. A damaged reading with a known
timestamp affects its observation date. An unreadable file or undated error affects its file
date. Adjacent samples can still establish coverage at the boundaries.
Damage includes malformed probe maps. Readable probes in the same file still count.
An adjacent reading alone supplies no evidence of monitoring during the selected week.
Each historical inventory lists the probes recorded inside that period. An empty row or a
gap marker preserves the recording history without admitting probes observed on other dates.
When a registration specifies a Pi sensor ID, live and historical Pi reads use that ID.
Saved measurements and probe identities belong to the registered enclosure or room.

The Markdown export labels the exclusive history cutoff and the generation instant, including
for scopes with disabled sensors. Generation is dated when the worker gains capacity.
When probes have different capture times, each reading carries its own timestamp and stale
readings are labeled. A room comparison uses the newest fresh capture with usable measurements
from each scope. Cycling, heater-active, faulty and physically invalid measurements are excluded.
The report shows a difference only when the captures are within two minutes of each other.
Reference-tagged probes are labeled in the latest readings. They can contribute to the room
mean and are excluded from the enclosure mean. Schedule edits use installation-local dates.
The recorded probe labels appear literally in the export, including angle brackets.

## Storage and recovery

Each registered scope gets its own private revision under its existing backup-excluded
`.keeper-reports` directory. The manual `latest.json` slot remains independent. The parent
validates the prepared artifact, then rechecks the restore fence and registered scope
before atomic publication. The weekly publication lock prevents competing sweeps from
publishing the same week twice. Completed private revisions are eligible for pruning at or after
12 weeks from generation. Each scope stages its weekly write in a separate private file.
The publisher holds a kernel lock until publication finishes. Startup and later sweeps collect
an interrupted write after the kernel releases that lock, including when the week already exists.
Weekly generation and download workers also hold a kernel lock on their private job directories.
Sweeps recover abandoned worker output and partial sensor snapshots from the installation’s
temporary directory. A worker or open response keeps its files until its lease ends.

Startup checks the most recent due Saturday. A sweep skips scopes with a completed revision
for that Saturday. The timer recovers a Saturday tick delayed by an event-loop stall. If another
report worker is using the required memory or generation slot, the sweep waits and continues with
the same Saturday. Failures are isolated per scope and appear beside that scope's history.
If a publisher exits while holding its lock, the sweep continues with other scopes and retries
the interrupted Saturday after the ten-minute lease. Startup also retries missing scopes for
the latest due week.

Owner and Keeper clients use `GET /api/reports?archive=weekly&terrarium=<id>` to list saved revisions.
Supplying `revision=<id>` opens that exact saved report through the supervised reader.
Both responses are private and require a canonical registered scope. For legacy real IDs beginning
with `demo-`, the real fleet selector adds `workspace=registered`. An active Demo session always
uses its synthetic history. Browsing and downloading read the saved artifact.

## Optional weekly AI synthesis (KA-03)

Deterministic weekly generation remains completely independent of AI configuration, provider keys,
and experimental flags. Optional weekly AI enrichment runs as a separate phase on an already
published deterministic weekly revision and stores an immutable AI sidecar
(`ai-weekly-<revisionId>.json`) alongside that revision inside `<scopeId>/.keeper-reports/`.
Deterministic weekly JSON, Markdown downloads, primary observation logs, and the manual
`latest.json` slot are never mutated.

- **Per-scope Owner opt-in (default off):** All existing and newly created scopes (enclosures and
  reference zones) start disabled. Standing consent is stored privately under
  `NOTES_DIR/auth/keeper-ai-weekly-consent.json` (excluded from backups and refused by restore) and
  bound per scope with a local `.consent-binding.json` token so deleting and recreating a scope
  with the same identifier cannot inherit consent.
- **Provider-bound standing consent:** Enabling a scope requires explicit Owner confirmation naming
  the active provider (and Azure connection when applicable), shared daily call cap, notes policy,
  and immediate eligibility for the latest due week. Changing providers pauses scheduled sends and
  requires explicit Owner reconfirmation per scope (switching back does not bypass reconfirmation).
  Same-provider key or model updates retain the scope preference while existing model testing and
  explicit global enablement remain mandatory.
- **Separate scheduled notes confirmation:** Scheduled keeper notes remain off by default and
  require separate per-scope Owner confirmation covering eligible caretaker notes, saved care
  sheets, general instructions, and similar note fields. Deterministic weekly artifacts keep the
  caretaker-log section off; when opted in, the supervised worker loads eligible `caretaker_note`
  entries in memory using the saved report's exact local dates and exclusive cutoff before freezing
  the redacted projection.
- **Shared pipeline, quota waiting, and manual retry:** Scheduled runs use the shared report
  projection (extended with canonical typed four-window comparison facts), shared provider
  admission/allowance coordinator, and whole-response five-part validation. Local pre-dispatch
  deferrals (`DAILY_LIMIT_EXCEEDED`, `PROVIDER_BUSY`, `COOLDOWN_ACTIVE`, `REPORT_GENERATION_BUSY`)
  wait automatically for capacity or the next allowance day. For counted providers (`google`,
  `openai`), a completed `countTokens` result is durably checkpointed against the frozen request
  digest so `daily_limit = 1` resumes generation on the next day without recounting. Remote
  provider errors (including HTTP 429), validation rejections, storage errors, and interrupted
  in-flight dispatches transition to `failed_manual_retry` and never auto-retry; either an Owner or
  a Keeper may trigger an explicit confirmed retry under the Owner's unchanged standing consent.
- **Retention, ENOSPC isolation, and quiet badges:** Weekly AI sidecars expire 12 weeks after their
  parent weekly revision's generation time and remain readable if the provider key is deleted, AI
  is disabled, or `keeper_ai` is turned off. Successful runs complete silently; failures, waiting
  allowance, and paused consent appear as quiet scoped text badges in Overview and Reports
  (`Weekly AI needs review.`, `Weekly AI waiting for allowance.`, `Weekly AI paused.`). Outbound
  notifications remain out of scope.
