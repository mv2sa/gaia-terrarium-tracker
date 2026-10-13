# BW-C20:F native length-preference replacement witness

Status: tools-only v9 candidate passes parent focused and process/dual-engine acceptance, with
independent architecture/general/data-integrity review closed. It is composed on latest master;
exact final release qualification and linked delivery remain owed. V8 is delivered. Option B,
twenty workpackages and the existing third harness remain; this is not whole-Foundation proof or
production authorization.

## Explicit envelope and native behavior

Default-off `lengthPreferenceEnabled` requires care and length enablement. Signed v9 adds
only `care_preference_replace` / `length_preference` to the existing v8 base/append envelope. It
names exactly `N/<explicit-terrarium>/care/resident-length-preferences.json`; no wildcard, birth,
weight-preference/target or unqualified optional combination is inferred. Enrolled preference
absence refuses rather than invoking the native missing-file default or adopting a replacement.

Initial valid nonempty preferences are generated through the real resident-length service before
enrollment. Native body remains exactly `{context_epoch, unit}`. Native document version remains
1 and units are `mm`, `cm`, `in`. Native preference has no operation ID, actor persistence or
idempotent replay contract. The tools operation ID stays outside the body; its canonical request
commitment binds workflow, ID, terrarium, resident and native body. No new length target API exists.

The real native service preserves permitted unknown fields semantically through its own JSON
parse/spread/stringify update. A replacement may intentionally normalize current formatting;
immutable historical full versions retain their exact original bytes. Tools do not predict,
manufacture or strip the native-emitted postimage.

## Atomic filesystem witness

The existing native atomic writer exclusively creates its sibling temporary, writes the actual
UTF8 content, syncs/closes the file, renames it to the anchored destination and syncs the parent.
Its catch attempts temporary cleanup and reports `replacementVisible` after a visible rename.

A separate operation-local adapter authenticates exact current source/retained names, parent and
tracked anchoring descriptors. It persists intent before real temp creation, captures immutable
native bytes as PREPARED before first write, admits only its own descriptor and exact rename, and
observes actual temp/parent sync. Native parent sync uses an authenticated `'r'` directory open.
Only proven source results receive narrow native single-link compatibility; retained aliases,
arbitrary descriptors, truncation and alternate writes remain forbidden.

Native catch unlink is permitted only for the still-proven owned temp inode. Exclusive-create
failure, foreign replacement, symlink or recreated name never authorizes deletion. The first
failure poisons the operation; cleanup does not permit a retry. The approved append adapter stays
unchanged and does not gain rename, write-file or unlink permissions.

## Version custody and replay

Signed enrollment/genesis remains immutable. A v9-only private allocation-record version adds
the initial preference binding; prior v1–v8 allocation shape remains. Each actual replacement
retains full copied bytes, a distinct retained allocation and a contiguous signed version record.
The old historical retained inode may have one link; the new live source/retained pair has two.
Matching bytes alone cannot authorize a new inode or rewrite the original anchor.

One authority issuer, FIFO, shared pending blocker and publication cursor govern preference,
weight, length and N/R writers. SQL must be idle before reservation, every actual filesystem
acquisition retry and native effects after awaited lifecycle checks. Cold session/allocation/read/
handoff admission resolves the signed version catalogue, full objects, CURRENT, publication,
checkpoint and sealed preference-tip commitment before validating the exact current pair.

Exact completed tools ID/request with still-current validated version may produce a witnessed
`TOOLS_NOOP` without calling the native setter or advancing a version/publication. Changed or
cross-workflow requests conflict; superseded or pending replay refuses. A new ID with the same
unit still executes a genuine native replacement. NOOP validates actual scope, lifecycle, epoch,
resident and all-source custody rather than running the setter merely to check replay.

## Failure and evidence boundaries

Actual fault points include intent/temp/PREPARED/partial temp write/temp sync/close/pre-post
rename/parent sync/new retained allocation/version catalogue/publication/checkpoint/CURRENT and
pre-seal. Preserve exact observed source/temp bytes and historical versions; post-intent pending
blocks all writers and consumers without compensation, truncation, blind retry or adoption.
Pre-intent death can have no pending record; complete but unsealed source-ahead refusal is not
presented as pending-first recovery.

The existing three-phase worker must prove native C1, owner death, genuine cold C2 update and
tools NOOP, owner death and ordinary cold idle. Independent C1 full preference bytes are
materialized under cadence before C2. Both pinned engines reconstruct C1/C2/original-C1-after-C2
with source/cache/authority denied. Meter real delegated write-file bytes and history/version/
allocation/hash work; do not invent unobserved internal syscall counts or constant-time claims.

Parent focused acceptance and independent unit/architecture/general/data-integrity reviews
precede the genuine integrated 39-command local gate and linked delivery. Production auth,
restore-job ownership, provisioning, migration/schema/engine adoption, archive activation,
deployment, live media/Pi, complete native-point and Slice I remain held. This milestone does
not finish Foundation or authorize a fourth harness or additional workpackage.
