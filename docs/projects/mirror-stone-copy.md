# Mirror Stone — text bloat and task clarity

[Audit and execution strategy](project-mirror-stone.md) · Original proposals at `39fbe1f` · [Implementation evidence](#implementation-evidence)

The [implementation packages](project-mirror-stone.md#execution-strategy) assign each TB entry once.
Deliver it alongside the workflow change. The [acceptance checklist](project-mirror-stone.md#definition-of-done-for-wording-and-task-flow)
applies to both the numbered passages and the decision-critical messages below.

**The biggest problem is explaining the wrong thing at the wrong time.** A keeper trying to restore
a backup encounters storage accounting and retention controls before the file picker. Someone making
a first care record is told to generate a care sheet where no Generate action exists. In contrast,
several short confirmations leave out exactly what is saved or shared.

## Implementation evidence

### W1 · Settings, resident setup, photos and backup

The integrated 390 × 844 browser replay matched the new wording or verified the intended omissions
for 26 of 29 decisions directly. The three contextual variants are identified below. The care-sheet
control moved from 386 to 376px (42 to 29 preceding words). The restore file picker moved from 7,017
to 6,583px (843 to 710 words). It still needs the direct Restore entry assigned to Z.

| IDs | Decision and proof |
| --- | --- |
| TB-05, 32–33 | Applied. No generation promise or moving assignment claim. The stored profile, not the first list entry, supplies the sheet. Verified by creation/identity tests and `enclosure-records-roundtrip.spec.js`. |
| TB-34, 37 | Applied. Inventory preservation and target limits checked against the sparse Settings save and invalid-pair rejection tests. |
| TB-53–59 | Applied. TB-55 splits the off state into a heading and a separate sentence. The disabled history card says history was not inspected; unavailable storage is not shown as 0%. `backup-health-evidence.vitest.js` and the visual guide cover these states. |
| TB-62–70 | Applied. Ready-state narration omitted. The reference-photo warning agrees with the ZIP when uploads are off. The receipt distinguishes managed encryption from a plain ZIP. |
| TB-71–75 | Applied conditionally. TB-71 appears only when preparation is available; the disabled fixture showed the manual-copy explanation instead. `backup-identity-w1b.vitest.js` covers disabled, busy, expired and uncertain states. |
| TB-76–78 | TB-76 revised to give the explicit newer-record warning before proceeding. Affected paths and loss consequences also appear in conflict review. TB-77–78 applied, preserving no fallback and the separate offline action. |
| MS-02, 34, 66, 85 | Decision-critical disclosures applied: resident references, optional sheet import, per-photo status and newer-record risk. The upload tests distinguish retryable failures from uncertain receipts. |

### W2 · Lifecycle, sensors and reports

| IDs | Decision and proof |
| --- | --- |
| TB-29 | Applied. Add Terrarium explains that reusing a removed enclosure’s name restores kept data. `tests/server/terrariums-create-restore.test.js` checks reattachment with the original name. |
| TB-31 | Applied. The roster gives the five-resident limit. Archive identifies the outgoing primary and requires a replacement when another active resident remains. The lifecycle dialog tests verify the decision and its cancellation. |
| TB-26–28 | Applied. The Overview choice describes who sees it without implying reassignment. Empty states identify missing probes or nodes without directing the keeper to unavailable controls. |
| MS-45 | Kept confirmation for **Refresh detection**. The short retained-edits message is backed by the channel, removal, conflict and retry cases in `sensor-assignment-v10-runtime.vitest.js`. |
| TB-12–15 | Applied. Reports names the active enclosure, distinguishes manual replacement from weekly history, names the full Markdown download and explains installation time. No-snapshot copy leaves the action to the button. |
| TB-16–18 | Applied. **System checks** names the relevant scope. The summary explains the data boundary without repeating instructions; load, failure and retry remain visible. |

At 390 × 844 with normal text, the same synthetic workspace showed 48 words before the first
resident field (previously 65) and 16 before Add Terrarium (previously 35). The diagnostic selector
moved from 1,403px to 1,379px. Generate moved only from 1,616px to 1,613px: the new scope and
replacement disclosure earns its space, but direct generation still belongs to W6. All seven
measured controls stayed within the viewport horizontally at 320px and 390px, with both 100% and
200% text. The Archive error focused the date field and sent no mutation at all four settings.

### W3 · Environmental Setup

| IDs | Decision and proof |
| --- | --- |
| TB-38–39 | Applied to the probe fieldset. The help names manual selection, lighting hours and exclusions from ambient averages. The separate SHT31 notice keeps the air-versus-surface limitation. `settings-basking-probes.vitest.js` checks the selection and safety notice. |
| MS-47–48 | Keep the import warning, explicit review choice, pending relay status, last verified value and bench-only restriction. A missing confirmation must never read as a verified power state. |

### W3 · Timeline and measurements

| IDs | Decision and proof |
| --- | --- |
| TB-08–09 | Removed the repeated source list from the Timeline heading. Empty filters suggest another date or source. Timestamps and missing-time labels stay on entries. |
| TB-51–52 | Both measurement tabs explain eligible dates in one sentence. Weight targets remain reference values. The day log, Weight and Length smoke tests cover the displayed copy at narrow widths and enlarged text. |
| MS-63, MS-88 | Keep the enclosure and date inside the log. Reopening an unconfirmed note shows the same text, retry instructions and a confirmed discard option. |

### W3 · Timelapse, browser removal and retention

| IDs | Decision and proof |
| --- | --- |
| TB-40–46 | A dated video gets a new UTC-based name. The other option names the file it replaces. The shorter labels retain the original-photo guarantee, stabilization fallback and the cost of rechecking photo quality. |
| MS-06, MS-17, MS-56 | Distinguish removing an enclosure from deleting its files. Name the enclosure and selected video before deletion. Account-wide browser removal explains how to restore alerts and what remains available. |
| TB-60–61 | Keep the all-destinations scope, explicit acknowledgement and per-destination coverage warnings. Sensor history remains preview-only. |

### W3 · Sensor Trends

| IDs | Decision and proof |
| --- | --- |
| TB-10–11 | Keep exclusions for heater cycles and faulty readings. Describe simultaneous differences **between probes** because sensor labels alone cannot establish height. |
| MS-13, MS-52–53 | One recovery action for a shared outage. A missing comparison gets its own notice. Keep the actual history source, count of comparable buckets and range limit visible. |

### W4 · Overview

| IDs | Decision and proof |
| --- | --- |
| TB-06–07 | Removed the introductory sentence from Overview. The unavailable message identifies a selected probe by name when known and says that no historical reading is shown. `overview-live-monitor-mode.spec.js` checks both variants at phone width and text wrapping at 200%. |

### W4 · Settings and drafts

| IDs | Decision and proof |
| --- | --- |
| TB-03–04 | The Demo launcher identifies sample photos and simulated records. About the sample data retains the source and privacy details. The disabled launcher explains how to sign in. `backup-restore-feature.vitest.js` checks the unavailable state. |
| TB-24–25 | Explain when a camera prefix is useful and which cameras start when Overview opens. `settings-live-monitor-mode.vitest.js` checks the revised wording. |
| TB-30, TB-35–36 | Identify the shared save scope next to the editor. Camera Setup keeps both fields and their labels. `mirror-stone-drafts.spec.js` checks the list of changed sections, the independent dashboard draft and phone layout at doubled text size. |

### W4 · Accounts and recovery

| IDs | Decision and proof |
| --- | --- |
| TB-01–02 | **Sign in** replaces **Continue**. Keep the password rule for new passwords. At 390 × 844, words before the sign-in action fell from 22 to 9. The button moved from 590 to 546px and grew from 39 to 46px high. The original trial measured 544px. |
| TB-03–04 | Delivered in [Settings and drafts #105](https://github.com/mv2sa/gaia-terrarium-tracker/pull/105). Accounts rechecks that a real `demo-` enclosure retains Owner controls and verified Demo scope excludes real account data and generated media. |
| TB-49–50 | Account Management explains immediate sign-out, fresh confirmation and the active Owner requirement. **No other accounts yet.** appears for a sole Owner and clears for a second Owner. `public-app-settings-account-management.vitest.js` covers both cases. |
| MS-73 | The removal button and preservation checkbox share a description of the camera consequence. Both confirmations name the enclosure and explain disconnection and credential removal. A pending cleanup warning distinguishes completed removal from unfinished storage work. |

In paired Chromium checks at 320, 390 and 1440px, a synthetic status outage previously showed
first-admin setup on a configured installation. **Recheck sign-in status** now takes focus,
keeps setup hidden and returns to sign-in on Enter after one more read. No credentials were
submitted. First setup retained its password rule and **Create account** action. At 390 × 844
the taller setup controls moved this button from 797 to 826px, so its lower edge requires a
short scroll. No view overflowed horizontally. `account-local-forms.test.js` covers offline
reset, invalid receipts, missing or expired links and activation availability.

## Where shortening helps

| Task at 390 × 844 | Words before control: current → trial | Control position: current → trial | Decision |
| --- | --- | --- | --- |
| Choose a backup ZIP to restore | 843 → 763 | 7,017 → 6,726px | Add a direct Restore entry. Even shorter copy leaves it almost eight viewport heights down. |
| Open Dashboard Configuration | 157 → 116 | 2,165 → 2,038px | Keep faults visible; move environment-variable instructions to local setup details. |
| Generate a report | 119 → 95 | 1,617 → 1,530px | Provide a direct jump past the fleet queue while keeping urgent faults apparent. |
| Generate a timelapse | 78 → 49 | 1,227 → 1,128px | Replace check-to-enable sentences with precise labels. |
| Edit a resident name | 65 → 40 | 882 → 822px | Remove the generic Settings preamble. Explain succession only when archiving the primary. |
| Paste a care sheet | 42 → 29 | 386 → 376px | A small space saving but an important correction: remove the unavailable generation promise. |
| Sign in | 22 → 9 | 590 → 544px | Remove the repeated introduction and show password-creation advice during setup. |

These are **paired, in-browser wording trials** using disposable local Chromium fixtures. We temporarily
substituted the text, measured the same controls and restored the original DOM. No control moved in
source. Counts include rendered words within the panel before the action, not the shared header;
positions include the header. Excluded hidden content, closed disclosures, accessibility-only text,
input values and select options. Scroll positions vary with fonts, data and permissions. These are
not measured task times, reading times or usability scores.

## Editorial inventory

| Group | IDs | Current words | Proposed visible words | Main change |
| --- | --- | ---: | ---: | --- |
| Sign-in and first run | TB-01–05 | 78 | 36 | Remove duplicate instructions and retired actions. |
| Overview, Timeline and Trends | TB-06–11 | 67 | 29 | Prefer source status, timestamps and useful next actions over page descriptions. |
| Reports and troubleshooting | TB-12–18 | 88 | 36 | Name the question and scope; remove implementation vocabulary. |
| Setup, sensors and hardware | TB-19–29 | 210 | 98 | Keep the failed check and next action; separate operator setup details. |
| Care, inventory and targets | TB-30–39 | 198 | 86 | Name save scope, preserve limits and correct misplaced guidance. |
| Timelapse | TB-40–46 | 76 | 40 | Put the effect in the control label; keep fallback and original-file guarantees. |
| Support, accounts and measurements | TB-47–52 | 127 | 64 | Clarify consequences without narrating the form. |
| Backups, storage and restore | TB-53–78 | 411 | 233 | Show the relevant decision before technical detail. |
| **Total** | **78 passages** | **1,255** | **622** | **633 fewer words (50.4%) in the selected sample.** |

The sample was deliberately chosen for improvement potential. It is **not a 50% reduction across
Gaia**. Each distinct passage counts once, including shared Settings text repeated across three pages.
Thirteen passages can disappear in the sampled state; some reappear when relevant. A word is a
whitespace-separated token containing a letter or digit. Of 78 passages, 77 matched settled browser
states. TB-18 was observed during a transition and checked against `troubleshooter/index.js:279`;
it was not charged to the settled page. Proposed text excludes optional detail moved behind a
disclosure. No blanket word target should govern implementation.

## First fix what a keeper could misunderstand

These edits have a higher priority than cutting words. Extra disclosures in this table are not
included in the reduction estimate.

| Package / issue | Entry point | What goes wrong | What the keeper needs to know |
| --- | --- | --- | --- |
| 1B / MS-02 | Backup → Enclosure records | “Reference data” hides the fact that resident images may still be included when Uploaded photos is off. | “Settings, measurements, care profiles and resident reference photos, even if uploads are off.” |
| 1B / MS-85 | Explicit overwrite | “Replaces listed files” without a list leaves the keeper guessing which records may disappear. | “Overwrite can remove records added after this backup. Review the affected dates and files before continuing.” Show a concrete change list, including newer local entries. Add this to TB-76 before confirmation. |
| 1C / MS-34 | First run → Care Sheet | “Generate one from the species” and “authoritative source” promise functionality and certainty the editor cannot provide. | “Optional. Paste or upload a care sheet, or add one later in Residents & Care.” Placeholder: “Paste a care sheet here.” Verify the submitted sheet actually persists before shipping this promise. |
| 1D / MS-45 | Refresh sensor detection | A long dialog promises all edits survive. A reviewer reproduced lost changes in this path. | Keep a guard until edits and removals survive refresh. Only then use “Refresh detection” and “Your edits are kept.” |
| 1E / MS-66 | Upload batch | A single failure hides which photos remain unsaved. | Once every file is accounted for: “Uploaded 2 of 3. One file was not JPEG.” Provide retry only for eligible failures. |
| 2A / MS-15 | Save care settings | A section-specific label hides a multi-section write. | “Save changes to [enclosure]” with the actual changed sections listed. A stale write must still be rejected. |
| 2C / MS-11 | Setup check failure | “Needs review” can appear next to “Storage is writable.” | “Notes storage is missing or not writable.” Pair a specific check with Retest. |
| 2C / MS-53 | Trend timing | “0 timing events shown” appears beside text explaining visible tracks when overlays are off. | “Timing overlay off. Schedule below.” When on, show the actual event count. |
| 2C / MS-62 | Archived resident export | “Nothing else about this resident” and “may not be encrypted” conflict with the export. | “Includes identity and occupancy history, your story and highlights, and selected photos. This ZIP is not encrypted. Anyone with the file can read it.” List identity fields before confirmation. |
| 2C / MS-62 | Save AI answer | “Only this selected answer and its cited facts” omits the saved question. | “Saves this question, answer, cited facts and source details.” Keep authorized audience, retention, no early deletion and backup exclusion beside it. |
| 2C / MS-62 | Support bundle | The term “redacted” can be read as applying to free text too. | “Your feedback note is included as written. Nothing uploads automatically.” Keep this warning visible while typing. |
| 3B / MS-16 | Reports → Alerts | A single Off label can coexist with a separate active push subscription. | “Open-tab alerts: Off · Web Push: On.” Show unknown, blocked or paused states explicitly. |
| 3B / MS-18 | Fleet review | “2 source” is unclear and a disabled Mark reviewed gives no next step. | “2 source faults.” Explain the read-only role once per queue rather than repeating a disabled action. |
| 3B / MS-83 | Leaving Reports | “Will cancel the request” can imply a manual report was stopped. | “The report may finish in the background. Return to Reports to check.” Keep restored-history loading distinct. |

Source checks: `public/html/16-onboarding-wizard-scripts-close.html:95–101`,
`public/app/features/settings/sensors.js:736–750`, `lib/backup-v2-categories.js:146–165`,
`public/app/features/data-protection.js:155–181`, `lib/resident-history-projection.js:8–10`,
`public/app/features/keeper-ai/review.js:447–448`, `lib/services/keeper-ai.js:463–476`,
`lib/diagnostics-bundle.js:64–66,90–92`, `public/app/features/buzz/render.js:58–67` and
`public/app/features/trends/sensor-chart-builders.js:295–315`.

## Rewrites by task

The entries below are the proposed **visible** wording for each audited passage. “Omit” means remove
the repeated explanation in the stated context, not the control, accessible name or underlying data.
Fixture names are examples. Keep real enclosure, resident, device and provider names where they
identify the affected record. The companion CSV and offline review contain the full original quotes,
line references, proposed wording and rationale, keyed by the same IDs.

### Sign-in and first run

| ID | Location | Proposed treatment |
| --- | --- | --- |
| TB-01 | Login introduction | Omit “Sign in to Gaia Terrarium Tracker.” The brand and heading are sufficient. Name the button **Sign in**. |
| TB-02 | Password rule | Omit on ordinary sign-in. Keep the rule visible for new passwords. |
| TB-03 | Explore Demo | Explore sample photos and simulated records. Your enclosures and devices stay separate. |
| TB-04 | Demo unavailable | Enable Local Auth and sign in to use the demo. |
| TB-05 | Care Sheet | Optional. Paste or upload a care sheet, or add one later in Residents & Care. |

### Daily monitoring

| ID | Location | Proposed treatment |
| --- | --- | --- |
| TB-06 | Overview | Omit “Latest sources, side by side…” Keep the enclosure, source time and freshness. |
| TB-07 | Unnamed probe unavailable | Selected reading unavailable. No historical reading shown. |
| TB-08 | Timeline | Omit the list of sources repeated by the filters. Keep timestamps and missing-time warnings on entries. |
| TB-09 | Empty filtered Timeline | Try another date or source. |
| TB-10 | Sensor history | Heater cycles and faulty readings are excluded. |
| TB-11 | Gradient & Spread | Temperature and humidity differences between heights at the same time. |
| TB-12 | Reports introduction | Omit the restatement of weekly and manual report actions; show the active scope. |
| TB-13 | Full report | Download the full report as Markdown. |
| TB-14 | Presets | Uses installation time. Today’s data stops when you generate the report. |
| TB-15 | No snapshot | No saved report for this enclosure. |
| TB-16 | Grounded diagnostic troubleshooter | System checks |
| TB-17 | Diagnostic privacy | Checks use system summaries, not raw logs, paths, hostnames or credentials. |
| TB-18 | Before diagnostics load | Omit the repeated instructions about normalized facts and curated runbooks. Keep live progress and error messages. |

### Setup, sensors and hardware

| ID | Location | Proposed treatment |
| --- | --- | --- |
| TB-19 | Setup Validation | Checks setup and connectivity, not animal welfare. |
| TB-20 | Passive status | Retest checks current status when available. |
| TB-21 | Email recovery | Email recovery is off. Setup-token recovery is available. Configure SMTP to enable email. |
| TB-22 | Missing camera frame | No camera frame found. Check the upload folder and camera prefix. |
| TB-23 | Hub endpoint missing | Set PI_API_URL or disable sensors for this enclosure. |
| TB-24 | Camera prefix | Use a camera prefix when multiple cameras share a folder. |
| TB-25 | Live monitor | Start live view for all configured cameras when Overview opens. |
| TB-26 | Overview reading | Everyone sees this probe or average on Overview. Assignments and history stay unchanged. |
| TB-27 | Assignment with no probes | Omit “Scan assigned series…” and “stay at card level”. Show Manage guidance only when Manage is available. |
| TB-28 | Empty sensor list | No probes detected. Connect SHT31 probes to the multiplexer. |
| TB-29 | Add Terrarium | Reusing a removed enclosure’s name automatically restores any data you kept. |

### Care, inventory and targets

| ID | Location | Proposed treatment |
| --- | --- | --- |
| TB-30 | Shared Settings introduction | Save applies to all edited care, environment and inventory sections. |
| TB-31 | Residents | Up to 5 active residents. Explain replacement of the primary at Archive, before confirmation. |
| TB-32 | Care Profiles | Profiles share species guidance. Edit individual details under Residents and targets in Environmental Setup. |
| TB-33 | Empty profiles | No saved profiles. |
| TB-34 | Bioactive | Off hides inventory without deleting records or drafts. Save to keep this setting. |
| TB-35 | Camera Setup | Omit the sentence asking where the camera is. The two fields already ask this. |
| TB-36 | Camera placement | Omit the implication that this field diagnoses condensation. |
| TB-37 | Environment Targets | Your ranges guide Trends and reports. They do not establish safe conditions. |
| TB-38 | Basking probes | Choose probes manually. During lighting hours they use the basking target. They’re excluded from ambient temperature and humidity averages. |
| TB-39 | Probe limitations | SHT31 probes measure air temperature and humidity, not surface temperature. |

### Timelapse, support and measurements

| ID | Location | Proposed treatment |
| --- | --- | --- |
| TB-40 | Timelapse introduction | Original camera frames stay unchanged. |
| TB-41 | Daily Best | Selects one clear frame per day. |
| TB-42 | Downscale | Downscale to 1080p |
| TB-43 | Cross-fade | Omit “Smoothly dissolve between frames.” |
| TB-44 | Stabilize | Uses original framing if alignment fails. |
| TB-45 | File list | Only videos are stabilized. File lists use original photos. |
| TB-46 | Clear quality cache | Photos and videos stay intact. The next filtered request rechecks quality. |
| TB-47 | Diagnostics note | Your feedback note is included as written. Nothing uploads automatically. |
| TB-48 | Bundle contents | Excludes raw photos and observations, account data, setup tokens, environment secrets and unredacted logs. Link **Troubleshooting guide** rather than printing a repository path. |
| TB-49 | Account management | Disabling an account signs it out immediately. Restoring access or changing Owners requires fresh confirmation. Keep at least one active Owner. |
| TB-50 | Empty account list | No other accounts yet. |
| TB-51 | Historical dates | Use dates when this resident lived here. |
| TB-52 | Weight target | Reference only. Recorded weights stay unchanged. |

### Backup, storage and recovery

| ID | Location | Proposed treatment |
| --- | --- | --- |
| TB-53 | Backup & Restore | Download a ZIP or preview a backup before restoring. |
| TB-54 | Last verified cycle | Omit repeated scheduling-disabled text. Keep **History not inspected**. |
| TB-55 | Daily schedule | Scheduling is off. Manual backups and restores are still available. |
| TB-56 | Source sizes | Uncompressed file sizes differ from archive sizes and disk space used. |
| TB-57 | Disabled database only | Canonical sensor database is disabled. Keep file inspection details available separately. |
| TB-58 | Storage headroom | Free space is per pool, not a total, quota or guarantee of completion. |
| TB-59 | Camera repository | Camera media only. This is not a complete Gaia backup. |
| TB-60 | Retention | Reviews selected categories across all destinations. Nothing is deleted automatically. |
| TB-61 | Sensor proof | Preview only. Sensor history cannot be deleted here. |
| TB-62 | Backup choices loaded | Omit “Choose what travels with this backup.” Keep loading and failure states. |
| TB-63 | Required records | Settings, measurements, care profiles and resident reference photos, even if uploads are off. |
| TB-64 | Observations | Daily logs, including caretaker and resident notes. Classified pending sightings excluded. |
| TB-65 | Historical reports | Original reports only. Nothing is regenerated. |
| TB-66 | Uploaded photos | Includes uploads from enclosures without cameras. |
| TB-67 | Sensor cache | Local readings only, not canonical history. |
| TB-68 | Plain ZIP | Anyone with the ZIP can read it. |
| TB-69 | Managed encryption | Requires an active key and an acknowledged recovery file. |
| TB-70 | Export scope | Source records stay unchanged. |
| TB-71 | Destination preparation | Prepare without downloading, then choose one destination. |
| TB-72 | Manual copy | Copies the prepared archive without downloading or rebuilding it. |
| TB-73 | Manual copy unavailable | Manual copy is off. Backup and restore are unaffected. |
| TB-74 | Empty source while copying disabled | Omit “Prepare one above…” when that action is unavailable. |
| TB-75 | Key service disabled | Managed keys are off on the server. Plain ZIPs remain available. |
| TB-76 | Restore review | Preview and confirm the same ZIP. Additive stops on conflicts. Overwrite may replace listed files. Interrupted restores can leave some files applied. Pair with the mandatory MS-85 warning and list; this trial text alone is insufficient. |
| TB-77 | Decryption | For encrypted ZIPs, choose one key source. Gaia won’t try other keys or switch to plaintext. |
| TB-78 | Offline merge review | Review a verified merge preview. A separate, authorized offline step is required. This browser changes no files and runs no commands. |

## Implementation checks

The independent cross-product copy review agreed on the Settings save-scope mismatch, redundant
temperature/video and sign-in instructions, and conflicting storage, report and telemetry status.
Use **Cleanup Crew** consistently. Show **Archived** for former residents; reserve **Retired** for
features. Prefer “Care & Setup saved for [enclosure]” to “Enclosure baseline configuration saved
successfully!” only after validating the save receipt. Avoid claiming a retry, cancellation, recovery
or delivery unless the operation supports it.

1. **Correct promises first.** Require agreement between request, stored record, downloaded contents
   and receipt. Confirm affected records, recipient, access, data retention, exclusions, key custody
   and overwrite consequences before an irreversible action. Copy cannot solve a dropped write.
2. **Remove duplication next.** Keep action names and one useful next step. A disabled condition
   should explain how to recover. Move path patterns, file-accounting mechanics and operator setup
   instructions to named details. Keep error states, sensor limitations and warnings visible.
3. **Shorten task paths separately.** Give Restore and Generate report direct entry points. Group
   controls by when they take effect. Remeasure with the same fixtures; the target is reaching the
   task sooner, not a fixed percentage of words removed.
4. **Verify each state.** Check keyboard, touch, screen reader associations, zoom, all four themes,
   missing data and alternate roles. Compare the runtime after transitions with the HTML template.
   Review the style guide and visual diffs; do not update snapshots solely to accept a shorter string.
