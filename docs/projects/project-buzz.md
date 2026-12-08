---
project: "Buzz"
description: "Keeper review and optional browser notifications for recurring monitoring incidents."
status: active
current: "First release implements server-side hub and probe checks, shared incident review and mutes, and opt-in browser notifications."
next: "Qualify notifications on physical browsers and compare the initial persistence windows with field evidence before adding signals."
updated: "2026-12-07"
availability: "optional"
availability_note: "Default-off experiment for signed-in Keepers and Owners. An Owner starts monitoring and each browser opts into notifications."
---

# Project Buzz

[![Desktop incident queue with a shared hub outage and its supporting evidence](assets/buzz/desktop-queue.png)](assets/buzz/desktop-queue.png)

[Phone incident](assets/buzz/phone-detail.png) · [Mute confirmation](assets/buzz/phone-mute.png) ·
[Browser notifications](assets/buzz/browser-alerts.png) · [Overview entry](assets/buzz/overview-entry.png) ·
[Recovered probe](assets/buzz/phone-recovery.png) · [Experimental switch](assets/buzz/experiment-off.png)

## Review the design

Open the [interactive design study](assets/buzz/review.html) in a browser. Start in Settings, turn
on **Monitoring incidents**, choose **Start monitoring**, then open **View incidents**. The study
represents an Owner with synthetic equipment. The scenes share one timeline in installation-local
time. Changes persist in that browser’s sample storage. The notification control simulates consent.

On Overview, follow the incident entry. In Reports, review the hub outage and inspect the earlier
Canopy recovery. Try **Mute repeats…** on the probe, cancel once to inspect the scope, then confirm.
Open **Muted repeats** to inspect history and unmute. The existing hub outage remains visible.

## Decisions from design review

- Buzz is an **Experimental feature**, independently off by default for each installation.
- Keep incidents in Gaia for the next visit, including incidents that recover between visits.
- Offer **browser notifications** in the first version. A running, opted-in browser can display an
  eligible new incident. When all Gaia tabs are closed, the server keeps the inbox for the next visit.
- A persistent mute applies to **everyone on this installation**, for the identified source and
  recurring condition. Keep the history accessible and provide an explicit Unmute action.

The [monitoring incident contract](../features/buzz-monitoring-incidents.md) covers roles, evidence,
recovery, experimental access and acceptance. [Issue #243](https://github.com/mv2sa/terrarium-tracker/issues/243)
contains the broader signal inventory. The planned [Keeper fleet review queue](project-keeper-ai.md#capability-3-deterministic-fleet-review-queue-ka-04)
provides the home for triage. [PR #1164](https://github.com/mv2sa/terrarium-tracker/pull/1164)
already supplies deterministic climate drift and rapid-change evidence to Reports.

## Milestone ledger

| Milestone | Status | Acceptance or dependency |
| --- | --- | --- |
| Screens and keeper workflow | Direction accepted | Desktop and phone studies cover entry, evidence, review, recovery, mute, browser alerts and experimental access. |
| Qualify signal inputs | Implemented with synthetic fixtures | Five-minute checks. Two observed connection failures for a known hub, or more than 30 minutes of missing samples for a previously reporting probe. Require positive, source-specific evidence for recovery. |
| In-app monitoring and team controls | Implemented | One server evaluator retains episodes without a browser. Signed-in Keepers and Owners share review. An Owner starts or pauses checks and mutes or unmutes one recurring condition for everyone. |
| Browser notification delivery | Implemented, physical qualification pending | An opted-in running browser checks fresh authority, permission, mute and episode eligibility before display. See the browser and device qualification limits below. |
| Additional signals | Later design | Qualify history delivery, cameras and climate separately against observable evidence and keeper feedback. |

The previews reuse Gaia’s stylesheet, icon font, mark and two committed Arcadia illustrations.
The desktop captures use a 1280px viewport and phone captures use 390px. Sample times illustrate
episode boundaries. Operating defaults are documented in the feature contract. Physical browser and sensor qualification remains open.

An offline Chromium walkthrough passed at 1280px, 390px and 320px with 200% text. It exercised
the default-off and resume flows, browser opt-in simulation, review without recovery, cancelling
and confirming a mute, cross-tab updates, history access, reload persistence and unmuting.

## First release qualification

The store tests run two signed-in readers against one private incident file. They cover a complete
outage and recovery between visits, restart, changed assignment lineage, grouping, stale review
revisions and a mute surviving until explicit unmute. The Pi tests exercise the active-generation
sample projection with synthetic SQLite records. HTTP tests exercise the actual Local Auth and
Demo boundaries, reveal, explicit start, hide and resume, plus backup exclusion.

The production shell has desktop and phone coverage for the queue, source evidence, shared review,
mute confirmation and history. The browser tests include a 320px view with enlarged text and
keyboard focus return. Headless Chromium registered the dedicated worker, displayed a new opening
with the native notification API, deduplicated it and honored opt-out. Native alert delivery
requires HTTPS or localhost, the Notifications and Service Worker APIs, Web Locks and writable browser storage. The inbox remains usable on other
browsers. Physical Pi and mobile OS notification checks remain open.

Independent review identified six cases now covered by regression tests. The Pi-managed map
tests remove and re-add a probe through the operator API and preserve an unrelated binding.
Server tests cover advancing stale readings, verified hub replacement during restart and a
failed pause write. Browser tests cover one-minute background polls, quiet return from suspension
and a server-side change of access while permission or worker registration is pending.

Further review exercised an in-flight probe read during reassignment. The live daemon tests now
complete the predecessor’s reading on either side of the replacement’s first capture and verify
both against the operator API. Additional regressions cover storage restoration, legacy map
permissions and mutes, verified removals despite a sibling’s clock error, a failed Pause followed
by a browser-closed restart, and an outstanding inbox read across tab suspension.

The next review traced a wrong-channel recovery across Pi and server authority. Captures now
identify the physical assignment in both modes. Regressions cover a successor sampled before
discovery, a future-dated capture surviving a Gaia restart, and a map read failure during a
save. Server tests move the established history file aside during a poll or Pause and restore
it across shutdown. Browser tests hold an old poll across opt-in from the current or another tab.

An authority-switch test now follows a Pi-selected probe on a different channel from the server
configuration through its first reading, overdue incident and recovery. Settings tests exercise
Pause during a history outage, including an unconfirmed write, a saved decision with history
still unavailable, and Resume after the original history returns.

Storage tests interrupt Start and Resume after the new decision becomes visible on disk.
They follow eight five-minute intervals without an open tab and verify the hub outage appears
in the inbox. They also cover a continuing disk error across restart and an Owner pausing
before Gaia can confirm the start.

A loopback Pi test drops the connection before sending HTTP headers, refuses seven checks
and then answers again. On return, the keeper sees one unreviewed hub recovery with the
original last contact, first missed check, opening and recovery times.

## Track 2: coverage diagnostics

Field observation: upgrading the web app independently of the Pi runtime silently left Buzz at
`coverage: "unknown"` without a container log or UI explanation; pre-Buzz Pi operational-status
responses omit `buzz_check`.

This slice adds ephemeral in-memory closed-enum `coverageReason` classification in
`lib/buzz-acquisition.js` and `lib/services/buzz.js`, deduplicated sanitized transition logging,
and plain-language guidance in Reports' Inbox and Settings. `buzz-incidents.json` remains v2
for rollback compatibility.

The simplified Overview banner stays hidden without active or unreviewed incidents. Real incidents
show a compact red alert or recovered indicator; Reports and Settings retain full coverage and
diagnostic status.

At the next live qualification pass, compare the 30-minute `OVERDUE_MS` window with the daily
12:30–12:45 PM SHT31 heater dry-down cycle and 15-minute `READ_INTERVAL_SECONDS` cadence.
