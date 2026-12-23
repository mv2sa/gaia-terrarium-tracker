# Retire an unfinished ordinary restore offline

**Rollout is on hold.** This procedure requires separate incident authorization. It has been
exercised on synthetic files and servers with simulated rescue system information. A real
rescue boot, disk failure and production recovery have not been exercised.

Use this only after the Owner decides to keep the installation **exactly as found**. Retirement
ends the ability to resume the old work. It preserves every registration, the default, baseline,
other landed files, credentials and review holds. Absent enclosures remain absent, including
any with files already on disk. The tool never replays the upload, issues a restore receipt,
claims success for the restore, changes camera ownership or deletes evidence.

## Decide whether the case qualifies

Preserve any original response. HTTP 500 after a refused ordinary write can still report
earlier changes. HTTP 409 can follow landed files, and HTTP 503 can follow a visible rename
whose directory sync failed. Neither `partial_apply` nor a list of written files proves
durability, direct attribution, the complete roster or eligibility. Follow the
[direct failure contract](../backup-restore-semantics.md#live-camera-ownership-during-registry-recovery)
and protect every journal, confirmation and possible Resume before considering retirement.

| Case | Required action |
| --- | --- |
| Interrupted ordinary v1 staged restore, additive or overwrite | Require its original job, lock, upload, review, complete plan and file checkpoints. At least one planned new animal enclosure must be visible with its exact target and unacknowledged version-2 repair. Include all siblings. |
| Legacy direct Apply | Require independent attribution to this installation, the original archive, complete roster of new animal IDs, one version-2 intent per ID and at least one visible addition. An empty staging folder alone proves nothing. |
| Matching absent addition | Include its intent in the same operation. The baseline must match the recorded preimage (including absence) or landed target. Never create its missing registration. |
| Unpublished, normally resumable, active, aborted, confirmed or completed work | Use the [ordinary recovery contract](../backup-restore-semantics.md#live-camera-ownership-during-registry-recovery). Protect Resume even when cleanup is proven but the job checkpoint is incomplete. |
| Publication journal, local confirmation, typed receipt, pending disposal, unknown lock or ambiguous evidence | Stop. Preserve proof even if unreadable, from an older release, apparently unrelated or followed by an independent edit. A journal without attribution cannot prove disposal or success. |
| Protected, selective, typed, sensor-authority, continuity, path-rewriting or other unsupported recovery | Keep that workflow's original evidence. Escalate to its maintainer. |

The CLI reads a separate copy of the original ZIP and reconstructs the targets using Gaia's
preview and comparison-only preparation. Staged jobs supply the frozen clock and target
snapshots. Direct cases require canonical format-2 baseline inputs. It checks exact current
rows and default, baseline bytes, epochs, aliases, recorded Markdown and journal membership.
An unrelated pristine upload, ordinary preview or disjoint completed ordinary job may remain.
An additive job that kept matching Room References can propose a default without publishing it.
If the old default was null or omitted, verify the proposal against the retained upload and
original plan. Preserve the completed pair. Do not install its proposed default.
A missing or changed upload, incomplete roster, changed checkpoint or competing operation stops
retirement. There is no force, single-enclosure or manual lock-release option.

For a new registration with a credential, keep a durable hold or require the exact prior
clearance for this registry, credential, job binding (if any) and repair. Absence of an ID
from a list, a failed binding write or a stale stamp cannot clear it. An absent addition with
a credential needs a hold. Unsafe storage, ambiguous pairs and nonempty disposal records block
the procedure. Do not clear a hold to make a case eligible. Follow the separate
[individual camera review](../features/live-camera.md#removing-an-enclosure) policy.

## Establish physical custody first

1. Arrange uninterrupted animal care and independent monitoring. Stop Gaia, supervisors,
   containers, timers, jobs, editors and every other writer. Preserve deployment metadata,
   the original private data and a verified, access-controlled whole-volume safety copy.
   Preserve proof of the original installation, physical volume, filesystem UUID, effective
   mounts, service UID/GID, paths, request or job and device identity. Keep all of this private.
2. **Exclude restart outside Gaia, including after power loss.** Physically isolate the
   storage from the deployment host and all other hosts. Keep normal boot media and automatic
   service startup unavailable. Use a dedicated offline rescue machine with trusted external
   boot media, no network, no automounts, no swap, no core dumps and no application services.
   Keep the volume quarantined until the final reconciliation below. A stopped container, stale
   PID, PID namespace, local mutex or maintenance window alone cannot guarantee exclusion.
3. Verify deployment bindings against the actual incident records. Resolve relative Compose
   sources against the original project directory. Require one original local ext4 or XFS
   filesystem containing three distinct persistent directories. Authenticate their **deployment**
   source and destination paths and continuous identity before measuring incident pins.
   Do not substitute a clone, export, freshly created staging directory or regenerated marker.

| Deployment | Support |
| --- | --- |
| Internal Compose with the original staging bind | Conditional. Verify the effective `NOTES_HOST_DIR`, `EVERGREEN_INSTALLATION_STATE_HOST_DIR` and `BACKUP_RESTORE_STAGING_HOST_DIR` binds. The internal override binds `/data/backup-restore-staging`. Check the actual incident container configuration. |
| Base Compose with staging in the container writable layer | Unsupported, including direct cases. Preserve the container, layer and host roots. Do not recreate the container, add a bind, copy staging out as authority or infer absence from host defaults. |
| Native service or other persistent layout | Conditional. Verify actual resolved `NOTES_DIR`, `EVERGREEN_INSTALLATION_STATE_DIR` and `BACKUP_RESTORE_STAGING_DIR`, including defaults. For native paths the recorded source and destination must be the same. |
| Verified isolated installation (`GAIA_RESTORED_JOB`) | Unsupported. Its completed job and `recovery-evidence` belong to a separate recovery chain. An isolated-restore marker alone is also ineligible. |
| Split devices, overlay, network storage, aliases, nested mounts, missing originals or uncertain mappings | Unsupported. Keep isolated and escalate. Never move data to manufacture eligibility. |

Example: original volume `/srv/gaia`, notes source `/srv/gaia/data/notes`, runtime destination
`/data/notes`. With the whole volume at `/mnt/gaia-rescue`, the tool reads
`/mnt/gaia-rescue/data/notes`. It checks embedded Markdown destinations against `/data/notes`
without following them. Apply the same relative mapping to installation state and staging.
`runtimeDevice` is the original server's decimal `stat.dev`, used for clearance stamps.
Use `null` if unknown. This blocks reliance on any prior clearance; a held or vacant camera
does not require that number. Never infer it from the rescue kernel or a clearance stamp.

### Separate historical proof from incident measurements

The [internal deployment](../install.md#internal-deployment-command) uses `docker-compose.yml`
then `docker-compose.internal.yml` and UID/GID `10001:10001`. A valid Compose preflight alone
does not establish recovery eligibility. Check all of the following **before** authorizing
retirement. Keep authenticated records outside the incident volume.

1. **Authenticate the deployment independently.** Match the original disk and filesystem to
   the host inventory, deployment and container records. Verify the service identity, effective
   mounts and continuity of **each** root through quarantine. Check for replacements, remaps,
   migrations, other restores or earlier attempts. Compare any retained mount snapshot (it can
   include device and inode). A generic Compose file, path, marker, snapshot hash or disk UUID
   alone cannot prove continuity. If the history is uncertain, stop even if all files agree.
2. **Obtain the original backup from independent custody.** Check it against the operator's
   backup records. Hash the exact ZIP, copy it as `original.zip` in the rescue control directory
   and verify the copy. Never substitute the staged upload, a recreated archive or an export
   of landed files. List all members, including the manifest and archived registry if present.
   Reconcile all IDs and destinations with the Owner, including absent additions. Check the
   release and restore settings. Stop on rewrites, unexplained omissions or incompatible inputs.
3. **Staged:** establish that the original staging tree and its records are intact. Use the
   lock's job ID and the interrupted job's mode. Require the persisted target review, plan,
   preimages, frozen migration inputs and file checkpoints. The CLI recomputes the review,
   checks the upload against the independent ZIP and compares the reconstructed plan and
   prepared files with every checkpoint and repair. For an absent addition an unwritten file
   must match its reviewed preimage, including absence. No saved preview response is needed.
    A fresh preview cannot replace a missing persisted review. Stop if original job integrity
    is in doubt; its internal digests alone cannot authenticate its history.
    Previewing an interrupted job can update the displayed preview time after lock acquisition.
    Require the original bound review regardless of that timestamp. For an observation file
    that appeared after Preview and was retained without a write, require its Apply-time
    snapshot and current bytes to match the prepared archive exactly. A disjoint completed
    additive job containing only unchanged Room References can legitimately have no registry
    publication checkpoint. The planned rows may normalize resident aliases for a written
    baseline. Compare the original rows with the frozen review and reconstruct the proposed
    aliases from the upload. Retained JSON contributes no new aliases. Check that completed
    write lists match the result and name distinct files in the retained archive. Preserve
    the job and upload together.
4. **Direct:** authenticate a record of the direct Apply independently. For example, match an
   operator's restore log and client request record to this deployment, the backup in step 2,
   requested mode and **all** intended additions. Confirm the prior default and the original
   file state from independent knowledge or records. For new, originally empty enclosures
   attest absence for each destination. An exact request timestamp is unnecessary. The
   administrator may transcribe the authenticated facts into `direct.json` now. Gaia does not
   automatically retain this record. Ordinary direct and staged repairs share a format: a
   missing staging tree, matching journal or Owner decision to retain files cannot establish
   the route. Without direct attribution and complete membership, recovery is unavailable.
5. **Measure under incident custody.** Record inode and `birthtimeNs` with
   `fs.statSync(dir, { bigint: true })` for all three roots and the new evidence directory.
   Hash the current valid marker, each actual journal, and the exact job and lock if staged.
   These measurements pin the inspected state against drift. They cannot authenticate it.
   No installation-time birth record, initial marker digest or advance prediction of journal
   bytes is required. Never refresh pins after drift or while reconciling a pending operation.

Include unchanged Room References in the staged roster. Their retained files must match both
the original review and the independent archive. A retained baseline can supply input for
regenerating a missing companion without becoming a written authority. A reference-only
registry may have had no default before the first animal was added. Require its exact prior
descriptor and the reconstructed current default. Older staged reviews can omit a retained
weight or length ledger only if it was outside the archive and remains absent.

Direct and staged registry aliases follow their respective writers. A blank primary name
uses the resident ID in a direct registry row; the original lifecycle intent keeps the raw
name. For an absent overwrite sibling, identical preimage and target baseline bytes cannot
prove a Markdown write. Accept unchanged Markdown only against authenticated preimages and,
for staged work, matching file checkpoints. A visible addition still requires its target.

For a landed JSON-only baseline, preserve the exact regeneration notice beside the Markdown,
or verify the Markdown matches Gaia's projection from that authority and registration byte
for byte. A leftover Markdown file without that marker can otherwise enter a future backup.
If the repair specifies Markdown, require the matching target without a regeneration marker.
Apply the same checks to staged Room Reference writes, even when there is no repair journal.
An unchanged reference file needs no new generation proof. A written Markdown companion still
requires its exact target and a cleared marker, even when the JSON was retained.
For a text-only write without archived JSON, the JSON sibling must still be absent. If an
unreviewed sibling appears, preserve both files and stop. Do not remove it to qualify the job.
Never create a marker, regenerate text or replace a retained preimage to qualify a case.

The CLI checks the records against each other. The rescue administrator authenticates their
sources and preserves the originals. A separate Owner review is required in both cases.

### Disjoint completed jobs

For each completed pair, compare the original review, the preview saved in the Apply result,
the retained upload and both write lists. Use the same effective file selection as the writer.
Do not substitute today's installation for the historical Apply preview. Later independent
edits may have changed those files. Leave the complete pair in place.

Historical comparison uses the upload, recorded migration context and job descriptors only.
It cannot revalidate the contents of an omitted care ledger from a hash. Do not test a later
resident's measurements against an older archived roster. The separate safety inventory still
binds every current file, and live restore and interrupted-job checks still apply to their
own destinations. Preserve all current care data.

| Writer decision | Required evidence |
| --- | --- |
| Additive, matching references only | Reconstruct reviewed rows and the prior default. Proposed aliases or a fallback default may remain unpublished. Require empty creation and update lists. |
| A new row, a mixed addition or an overwrite | Check the prior registry, created and updated IDs, canonical target and publication records together. A matching reference may still retain files. |
| JSON or Markdown written | Require its effective path in both write lists. Only written JSON supplies a restored epoch and normalized aliases. |
| Archive-identical reference JSON arrives after Preview | Apply may keep it. Verify the Apply snapshot against the archive and the original absence against the frozen review. Retention alone supplies no epoch or alias change. |
| Matching Markdown arrives beside reviewed JSON | Apply may keep both. A missing companion may instead be written from retained JSON. Standalone keeper text still requires its reviewed preimage. |
| Notice in the archive | Ignore the notice and the Markdown it suppresses. Neither can appear in the effective Apply list or the write checkpoints. Check JSON independently. |
| Resume after a completed write | The last preview may show a matching file as kept. Reconcile the earlier checkpoint with the prepared bytes, original review, plan and epochs. |
| Ordinary file or standalone keeper text | A matching reference with identical reviewed bytes keeps the file. An original absence can lead to creation; replacing a different reviewed file requires overwrite. Check the action together with both write lists. |
| Observation log | Ordinary restore recognizes a dated observation filename by basename, including nested paths. A log that differed at Preview can match at Apply. After an interruption the first Apply can record absence, the final preview can show an identical file, and both write lists can still be empty. Require all three records. Never replace a different log. |
| Other linked ledger | An identical reviewed ledger stays unwritten. For an initially absent ledger, a matching Room Reference can retain identical bytes on Resume before or after the checkpoint. For an ordinary non-reference link, reconciliation records the write. |
| Care preferences and ledgers | Match the frozen care descriptors and the Apply snapshots. Distinguish an identical late arrival from a checkpoint observed on Resume. Preserve retained siblings. |
| Conflicting result, duplicate or excluded path, unverifiable snapshot or changed review | Stop before moving evidence. Preserve all jobs, uploads and the active lock. |

For a completed job, the first Apply snapshot and the last preview both precede their own
byte comparisons. An append can supply the exact missing observation row between the two
reads. The earlier digest can therefore describe a shorter file. Verify each snapshot's
shape, the final action and the later `identical` classification independently. An existing
first snapshot cannot authorize a write claim. A different append, a missing snapshot or a
contradictory action stops retirement. An interrupted job has no completed result to supply
this evidence; its own frozen review and current-file checks still apply.

For included weight and length files, validate the archived preferences, measurement records
and correction chains using the restore writer's rules. If the upload also contains the
corresponding baseline, every recognized measurement must belong to a resident in that
archived roster. If the baseline is absent, historical membership cannot be verified. Never
use today's roster to supply that missing evidence or infer that the historical data is complete.
These checks do not authorize editing or removing any archived or current record.

## Prepare the rescue environment

Use a trusted Linux image capable of booting directly to an interactive PID 1 shell
(`init=/bin/sh`, no intervening init process). Mount private procfs at `/proc` without
`hidepid` or subordinate mounts. Run commands one at a time. Only PID 1, the foreground
Node process and kernel threads may remain during the CLI. No `sudo`, daemon, pipeline,
background process, extra shell or terminal multiplexer. Provision trusted Node 24, matching
repository sources and locked dependencies on rescue media before disconnecting.

Mount the verified original filesystem root once, privately at `/mnt/gaia-rescue`, with
`rw,nodev,nosuid,noexec,noatime`. Require reliable file and directory fsync, atomic rename,
case-sensitive names, stable inode birth times, normal storage barriers, no ACL overrides and
adequate free space for the originals' copies, metadata and interrupted attempts. Mount root
must be root-owned and listable by the service user. Ancestors must be safe, without symlinks
or group/other write access. Require the actual service UID and GID (both nonzero), `0700`
for each bound root, service-owned contents, no hard links to files, special files or writable
group/other bits. Private directories/files use `0700`/`0600`. Never change incident data or
permissions to pass a check.

As the trusted rescue administrator, choose a fresh random 32-byte operation ID (64 lowercase
hex digits). Provision one empty `0700` service-owned directory at the volume root named
`.gaia-retirement-OPERATION`, outside **all** application mounts, exports, public directories,
sync, retention and cleanup paths. Durably sync it and the volume root before inspection.
Other retirement directories block a new case. Retain previous evidence securely under the
approved custody process. Never move an unfinished case aside. Use a separate private `/run`
on the rescue image. Provision `/run/gaia-rescue` as root, group service GID, `0750`; controls
are single-link root-owned `0440` files with that group. Store authenticated copies off-volume
under independent custody for recovery after power loss. Preserve exact bytes.

The CLI checks process visibility, mount layout, ownership, identities, paths, evidence and
control contents. It cannot authenticate the human Owner, reconstruct deployment history,
detect another machine with disk access, verify physical isolation or guarantee future boot
exclusion. The administrator must verify those facts independently before **each** invocation.

## Private controls and review

Except for the binary `original.zip`, controls are strict UTF-8 JSON without duplicate fields.
All hashes use lowercase SHA-256
over the exact bytes unless specified. `inode` and `birth` are decimal strings from Linux
`stat` with nanosecond birth time (`ino` and `birthtimeNs` with Node bigint stats). The following
is a schema example with placeholders, **not** a ready-to-use installation record.

First provision `/run/gaia-rescue/deployment.json` from the authenticated deployment facts.
`record` is the digest of the independently verified installation and custody record retained
off-volume. The CLI binds this reference; it cannot verify the external record. Do not include
secrets. Keep the same root ownership, group, mode and single-link rules for `original.zip`.

```json
{
  "record": "AUTHENTICATED_RECORD_HASH",
  "volume": "/srv/gaia",
  "uid": 10001,
  "gid": 10001,
  "runtimeDevice": null,
  "bindings": {
    "notes": { "kind": "bind", "source": "/srv/gaia/data/notes", "destination": "/data/notes" },
    "stage": { "kind": "bind", "source": "/srv/gaia/data/backup-restore-staging", "destination": "/data/backup-restore-staging" },
    "state": { "kind": "bind", "source": "/srv/gaia/data/evergreen-installation-state", "destination": "/data/evergreen-installation-state" }
  }
}
```

Then provision `/run/gaia-rescue/installation.json` with matching deployment fields and the
incident measurements. The staged example assumes a held or vacant camera for each addition:

```json
{
  "version": 2,
  "deployment": "DEPLOYMENT_JSON_HASH",
  "operation": "OPERATION",
  "volume": "/srv/gaia",
  "uid": 10001,
  "gid": 10001,
  "runtimeDevice": null,
  "bindings": {
    "notes": { "kind": "bind", "source": "/srv/gaia/data/notes", "destination": "/data/notes", "inode": "N", "birth": "B" },
    "stage": { "kind": "bind", "source": "/srv/gaia/data/backup-restore-staging", "destination": "/data/backup-restore-staging", "inode": "N", "birth": "B" },
    "state": { "kind": "bind", "source": "/srv/gaia/data/evergreen-installation-state", "destination": "/data/evergreen-installation-state", "inode": "N", "birth": "B" }
  },
  "marker": "APP_DATA_FORMAT_FILE_HASH",
  "evidence": { "inode": "N", "birth": "B" },
  "origin": {
    "kind": "staged", "jobId": "LOCKED_JOB_UUID", "mode": "additive",
    "lock": "LOCK_HASH", "job": "JOB_JSON_HASH", "archive": "ORIGINAL_ZIP_HASH"
  },
  "enclosures": ["example-a", "example-b"],
  "repairs": { "example-a": "JOURNAL_HASH_A", "example-b": "JOURNAL_HASH_B" }
}
```

Require `kind` to be `bind` for all three original persistent binds or `native` for all three
native directories. Use every affected ID in ascending JavaScript string order, including absent siblings, and
every pending repair file. The state directory must contain only the valid format-2
`app-data-format.json` from a fresh source install or supervised occupancy migration.
For **direct** cases replace `origin` with
`{"kind":"direct","archive":"ORIGINAL_ZIP_HASH","requestEvidence":"DIRECT_JSON_HASH"}`.
Example `direct.json` for two new IDs, where only JSON baselines were requested:

```json
{
  "method": "POST",
  "route": "/api/backup/restore/apply",
  "mode": "additive",
  "archive": "ORIGINAL_ZIP_HASH",
  "deployment": "DEPLOYMENT_JSON_HASH",
  "default_terrarium": "existing-id",
  "enclosures": ["example-a", "example-b"],
  "preimages": {
    "notes/example-a/enclosure_baseline.json": null,
    "notes/example-b/enclosure_baseline.json": null
  }
}
```

List **every** direct destination in `preimages`, including Markdown and other files, excluding
`notes/terrariums.json` (merged separately). Use `null` for verified prior absence. For
`overwrite` a previously existing file requires its independently verified original hash.
Stop if unknown. The prior default must still be present and unchanged outside the additions.
The tool checks the archive-derived rows, canonical authorities, regenerated Markdown and
other file targets. Unregistered siblings may retain verified preimages. Legacy direct
baselines needing migration, filtered archive entries and direct updates to existing IDs
are unsupported. Never guess a migration instant or infer preimages from pending journals.

The CLI bounds the inventory to 50,000 entries, 64 GiB hashed, depth below 32 and 8 MiB of
relative names. It checks camera metadata without reading credentials and skips unrelated auth
contents. Limits include 100 staged pairs, 4 MiB per control/job/manifest, 8 MiB per repair
(32 MiB combined), 5,000 ZIP entries, 50 MiB per entry, 512 MiB archive and expanded total,
16 MiB registry/baseline and a 48 MiB operation index. Each parsed document is limited to
250,000 containers and 1,000,000 total containers and literals. Additional path bounds apply.
Oversize or unreadable inputs require escalation. Do not truncate, prune or split the case.

Run in the foreground from PID 1 with a clean environment, private umask and the verified UID
and GID. Example paths and IDs below refer only to rescue media. Inspection takes **no flags**
and writes no files. Keep even redacted output private.

```sh
umask 077
ulimit -c 0
env -i PATH=/usr/bin:/bin setpriv --reuid=10001 --regid=10001 --clear-groups --no-new-privs \
  /opt/node/bin/node /opt/gaia/tools/offline-restore/cli.js
```

For `preview`, match the numbered rows (starting at 1) to the sorted private roster. Check
`retireRepairs`, `thenRetire`, camera state and counts. **The Owner must independently inspect
each enclosure**, compare registry membership and default, baseline and resident history,
Markdown, observations, care records, configuration, media, intended and landed file lists,
missing files and retained preimages against independent records. Include absent or partially
written siblings. Resolve every discrepancy before approving retention. Stop if any required
file cannot be validated. A digest match alone does not establish correctness.

`registration` hashes the compact `JSON.stringify` of the current row or `null`; `baseline`
is the file hash or JSON `null`. `files` binds the recursively sorted directory entries below
the ID, including intents, paths, identity, permissions and content hashes (sensitive excluded
files use metadata only). The plan also binds the controls and full inventory. After validation
the Owner supplies a **separate** decision, with the exact three fields from each reviewed
row plus its private ID, in order. The administrator verifies the authenticated decision and
provisions `/run/gaia-rescue/owner.json`. Never automatically approve CLI output.

```json
{
  "operation": "OPERATION",
  "plan": "PLAN",
  "decision": "retire-unfinished-restore",
  "validated": [
    { "id": "example-a", "registration": "A", "baseline": null, "files": "F" },
    { "id": "example-b", "registration": "B", "baseline": "C", "files": "G" }
  ]
}
```

Repeat inspection and compare with the approved plan. Only then use the exact two hashes:

```sh
env -i PATH=/usr/bin:/bin setpriv --reuid=10001 --regid=10001 --clear-groups --no-new-privs \
  /opt/node/bin/node /opt/gaia/tools/offline-restore/cli.js --apply --operation OPERATION --plan PLAN
```

## Interruption, reconciliation and release

The tool first syncs private copies and `operation.json` in a `building-…` directory. It
publishes `pending-…` by rename before moving any originals. Each `original-N` is the original
inode moved by same-filesystem rename, with both parents synced. Rename changes ctime. Absent
intents move first, then visible intents, then the exact staged job, upload and **lock last**.
Only a verified contiguous prefix can advance. The final directory becomes `retired-…`.
All copies, incomplete attempts and original evidence remain private. No automated cleanup runs.

- Any refusal, loss of output, crash, failed sync, power interruption or ambiguous result:
  **keep the original volume quarantined, even if the lock has disappeared**. No normal boot,
  worker, maintenance sweep or rollback may run. Reestablish exclusive rescue custody and the
  exact controls from independent storage. Never edit the evidence or generate new approvals.
- Inspect again. `preview` can mean an attempt stopped before publication; `pending` means
  reconciliation is incomplete. `verify-retirement` means the terminal rename is visible.
  In each case verify the same operation and plan, and repeat the **same approved Apply** to
  check identities and reestablish directory durability. A changed lock, returned source,
  missing copy, changed inventory or unclear custody requires escalation with evidence intact.
- Require exit zero and `retired` for that operation and plan. Repeat Apply for terminal
  verification before releasing custody. Verify retained files against the Owner's record,
  preserve private evidence outside application access, sync and cleanly unmount. Only the
  separately authorized operator may release restart exclusion. Once normal writes resume,
  never retry this operation. Check unrelated management, retained registrations and holds
  after startup. The old staged job is unavailable. Any new restore needs a fresh preview
  and independent authorization.
