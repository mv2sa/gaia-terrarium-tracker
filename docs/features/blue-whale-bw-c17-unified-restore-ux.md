# BW-C17: First-run onboarding restore and unified restore UX

## Authority, scope, and preserved holds

Following merged delivery of `BW-C04-a` (PR #1193), `BW-C07` (PR #1079), `BW-C14` (PR #1189), and
`BW-C20:I` (PR #1196), `BW-C17` (`C17-a` / `C17-b` / `C17-c`) delivers a unified, accessible
first-run and Settings restore experience across plain v1/v2 archives, encrypted recovery, conflict
and crash-resume flows, client-side `BW-C14` raw camera media merge review, and read-only
restored-mode historical reporting.

- **Reused delivery seams:** Composes the existing upload-once restore job API
  (`/api/backup/restore/jobs/*`), Local Auth first-admin setup (`setup-token.txt` ->
  `POST /api/auth/setup`), `BW-C04` format-2 fresh-install bootstrap and restored readiness
  (`GET /api/setup-checks`, `GET /api/reports`), `BW-C07` recovery-file/key confirmation
  (`POST /api/backup/keys/confirm`), and `BW-C14` `raw_camera_backup merge-preview` JSON schema.
- **Frozen pin and route boundaries:** `package.json`, `server.js`, `lib/authorization.js`, all 32
  `BW-C20-BABYLON-SOURCE-01` source pins, and all C07/C09/experimental auth-source descendant
  fixtures remain untouched. No new HTTP routes are added.
- **Preserved operational holds:** Zero live data or camera mutations, zero live camera merges,
  zero SSH/`authorized_keys` edits, zero `BW-C10` scheduling activation, zero `BW-C15`/`C16`
  retention/pruning, zero sensor-authority auto-activation, and zero application deployment.

## First-run onboarding restore (`C17-a`)

On a clean installation (`GET /api/terrariums` reporting `needs_setup: true`), after fresh Owner
account setup through `/login` (`NOTES_DIR/setup-token.txt` -> `POST /api/auth/setup`), mandatory
first-run onboarding opens `#onboarding-overlay`:

- **Empty-install Owner access:** First-run restore is available directly to an authenticated
  non-Demo Owner during initial onboarding (`onboardingInitial === true`) without requiring the
  Owner to create a placeholder enclosure first to toggle the `blue_whale` experimental switch.
  Non-Owner Keepers, Demo sessions, and secondary "Add Terrarium" flows never see first-run
  restore. Settings -> Data & Support Backup & Restore remains behind the `blue_whale` switch
  (see [`docs/features/experimental-features.md`](experimental-features.md)).
- **Single primary CTA per view:** In Create Step 1, **Next** remains the sole `.btn.primary` CTA
  and **Restore from backup** is a secondary action. Switching into the first-run restore pane
  hides the Create stepper/footer via the `hidden` attribute and exposes one `.btn.primary` CTA per
  phase: **Preview backup** -> **Restore backup** -> **Resume restore** / **Finish restore** ->
  **Open restored dashboard**.
- **Upload-once, verified handover:** First-run restore reuses the shared upload-once restore job
  client (`public/app/features/backup-restore/restore-session.js`), mandatory preview checksum and
  coverage inspection, explicit `showConfirmDialog()` SHA-256 confirmation, and atomic per-file
  apply. After apply succeeds, the UI shows the restore audit counts, dormant sensor-authority
  notice when canonical sensor history was restored (never an "Activate" button), and a **View
  latest restored data** shortcut when `restore_audit.view_latest_data_date` precedes today, then
  transitions cleanly into the populated dashboard.
- **Reload recovery on empty install:** If the browser reloads while a first-run staged restore job
  is active, interrupted, or pending completion, onboarding rehydrates the minimal job pointer
  (`id`, `sha256`, `mode`, optional `completion_pending`) from browser storage and resumes directly
  into recovery without re-uploading.

## Unified encrypted recovery (`C17-b`)

Both first-run onboarding restore and Settings -> Data & Support restore share one explicit
material-selection and error-handling contract (`restore-material.js`, `restore-copy.js`):

- **Explicit source selection with zero plaintext fallback:** Keeps **Unencrypted backup · no key**
  as the explicit plain choice alongside **Passphrase**, **Recovery file** (`<= 8 KiB` canonical
  `backup-recovery-key.json`), and **Managed key** (shown when configured/ready on the host). Keys
  are never guessed and encrypted archives never fall back to plaintext.
- **Clean-install recovery-file decrypt:** When `BACKUP_KEY_MANAGEMENT_ENABLED` is unset or `0`
  (`state: "disabled"`), an authenticated active Owner can still confirm (`POST /api/backup/keys/confirm`
  with `type: "RESTORE_MATERIAL"`, `expectedRevision: 0`) and decrypt using a standalone canonical
  recovery file via an isolated non-lifecycle confirmation scope with the same 5-minute TTL,
  single-use grant, and actor/IP rate limits. Managed key lifecycle operations, managed exports,
  `managedKey` restores, and `not-configured` installations remain fail-closed without touching
  `Database`, protected roots, or `fs`.
- **Transient secret hygiene:** Manual passphrases and recovery-file bytes are preserved byte-exact
  (`data-preserve-whitespace="true"`, `data-dirty-ignore="true"`), cleared from inputs and
  zero-filled in typed arrays inside `finally` blocks after every request, cancel, view switch, or
  `pagehide`, and never persisted to `localStorage`, job records, summaries, or logs. The static
  `public/index.html` document keeps its single Owner-approved `#restore-passphrase`
  `autocomplete-password` exception; the onboarding restore pane mounts its transient passphrase
  control dynamically inside lazy-loaded `onboarding-restore.js`.
- **Actionable errors:** Uploading an encrypted ZIP while "Unencrypted backup" is selected retains
  the staged upload on the server and guides the Owner to choose Passphrase or Recovery file
  without re-uploading. Wrong passphrase/key (`RESTORE_AUTHENTICATION_FAILED` /
  `BACKUP_KEY_MATERIAL_INVALID`) renders a distinct alert stating plainly that there is no backdoor
  recovery for lost encryption material. Unsupported manifest versions (`UNSUPPORTED_MANIFEST`),
  unsupported encryption (`RESTORE_ENCRYPTION_UNSUPPORTED`), corrupted/checksum-failed archives
  (`RESTORE_ARCHIVE_INVALID`, `CHECKSUM_MISMATCH`), quota/size limits, conflicts, and disk-full
  errors each show distinct headings, explanations, and safe next steps.

## Conflict, resume, raw camera media review, and restored Reports (`C17-c`)

- **Conflict, progress, and resume (`C17-c1`):** Both restore surfaces display accessible phase
  progress (`uploading`, `validating`, `applying`, `finishing`), structured conflict summaries
  (conflicting terrarium IDs, file counts, Room Reference conflicts, role conflicts), and clear
  separation between interrupted resume (**Review to prepare resume** -> **Resume restore**),
  pending terminal persistence (**Finish restore**, Cancel hidden), and locked additive conflicts
  (**Cancel staged restore**). Settings also names affected files and dates before overwrite. A
  different local log cannot be replaced in either mode. Show the specific reason and recovery
  action; cancellation cannot roll back files already applied.
- **Client-side `BW-C14` raw camera media merge review (`C17-c2`):** Settings -> Data & Support
  includes a lazy-loaded **Raw camera media merge review** panel (`media-merge-contract.js`,
  `media-merge-view.js`) that validates canonical JSON emitted by `raw_camera_backup merge-preview`
  (full or `--summary-only`, up to 2 MiB), checks summary count/byte consistency and relative-path
  safety, classifies `exact_matches`, `to_add`, and all four conflict reasons (`size_mismatch`,
  `sha256_mismatch`, `type_mismatch`, `parent_type_mismatch`), surfaces `journal_status`
  (`in_progress` resume, `completed`, or `journal-mismatch`), and outputs the confirmation-bound
  offline CLI command (`python3 -m raw_camera_backup merge-apply --scratch <SCRATCH_DIR> --target
  <TARGET_TIMELAPSE_DIR> --confirm-plan <plan_sha256>`). The browser performs no shell execution
  and no live camera merge, and reminds operators to verify caller UID and `0700`/`0600`
  permissions before any separately authorized live merge.
- **Restored read-only Reports (`C17-c3`):** In `GAIA_RESTORED_JOB` read-only mode,
  `createRestoredInstallationGate()` adds `X-Gaia-Restored-Mode: read-only` to permitted `GET` and
  `HEAD` responses while keeping `POST /api/reports` blocked (`403 RESTORED_INSTALLATION_READ_ONLY`).
  `public/app/core/report-requests.js` detects that header on `GET /api/reports/latest` without
  mutating the snapshot DTO shape, relabels the Reports action to **View historical report**,
  compiles read-only deterministic reports on demand via `GET /api/reports` (zero `403` browser
  errors, zero disk writes, `.keeper-reports` stays absent), preserves Markdown download, and maps
  `403 RESTORED_INSTALLATION_READ_ONLY` truthfully as defense-in-depth without implying a save may
  have succeeded.

## Source modules and verification

- **Backend:** `lib/backup-key-owner-confirmation.js`, `lib/services/backup-keys.js`,
  `lib/server-wiring/restored-installation-group.js`.
- **Frontend:** `public/app/features/backup-restore/{restore-copy,restore-session,restore-material,onboarding-restore,media-merge-contract,media-merge-view,staged-restore,owner-workflow,index}.js`,
  `public/app/features/onboarding/index.js`, `public/app/core/{app-shell-initialization,report-requests}.js`,
  `public/app/features/reports/{index,latest,request,state,errors}.js`,
  `public/html/{14-tab-settings-data-protection-support-manage,16-onboarding-wizard-scripts-close}.html`,
  `public/css/{14-onboarding,24-settings-support}.css`, `public/style-guide.html`, `DESIGN.md`.
- **Evidence:** Focused Jest (100% S/B/F/L on modified backend modules), Vitest, build/bundle/design
  checks, real-server Playwright first-run/encrypted/conflict/C14/restored-Reports specs, style-guide
  visual checks, independent review, Owner screenshot sign-off, and the exact 43/43 full CI gate.
