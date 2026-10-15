# BW-C20:F native weight-preference replacement witness

Status: bounded tools-only v11 contract. Native proof and reviews are source-version-bound;
the milestone PR and retained receipts identify the accepted integrated candidate and actual
delivery state. This feature contract grants no execution or operational authority.
Qualification baseline `ab377aac0113027bf81729bc785445aa8dc597d5`; release receipts identify the
actual composed comparison base. Option B, twenty workpackages, and the third harness remain fixed;
this is not whole-Foundation proof, production authorization, or archive activation. Required PAUSE
in effect after delivery; broader F paused while parent finishes authorized closeout.

## Explicit envelope and native behavior

Default-off `weightPreferenceEnabled: true` requires `careEnabled: true`. All other feature flags
(`lengthEnabled`, `lengthPreferenceEnabled`, `continuityEnabled`, `careContinuityEnabled`,
`birthEnabled`, `reservedPublication`, `recoveryEnabled`, `authOutboxEnabled`) must be absent or
false. Signed v11 operates under contract version 11 and allocation schema v3. It enables cohorts
`observation_append`, `profile_put`, `profile_delete`, `care_append`, and
`care_weight_unit_preference_replace`, across workflows `weight_record` and `weight_unit_preference`.

The adapter names exactly `N/<explicit-terrarium>/care/resident-weight-preferences.json`; no
wildcard, birth, length, or unqualified optional combination is inferred. Supported units are
`g`, `kg`, `oz`, and `lb`. Active and archived residents are supported. The public tools function
`replaceWeightUnitPreference` binds outer UUID operation ID, explicit terrarium ID, resident ID, and
a native body strictly containing `{ context_epoch, unit }`. Unknown preference families and unknown
explicit terrarium IDs refuse with no fallback to default data. The native file must already exist
and be enrolled; tools may add a resident row within an existing valid document, but no enrolled
care file birth is authorized.

## Settled contract on targets and native semantics

The native weight target API exists in `lib/services/resident-weights.js:98–124` (`target()`); signed
target admission is unqualified. Existing targets and unrelated native-permitted fields are preserved
*semantically* through the native service's JSON parse/spread/validate update. Historical full
preference versions and measurement/history JSONL lines remain *byte-exact*. Preference setting
changes selected resident unit metadata only, and never converts, recomputes, or rewrites
measurement or history records.

## Atomic filesystem witness and shared spine

The existing native atomic writer creates a sibling temporary inode, writes UTF-8 content, syncs and
closes the file, renames it to the anchored destination, and syncs the parent directory using an
authenticated `'r'` directory descriptor. A separate operation-local adapter authenticates exact
source and retained paths, parent directory, and tracked anchoring descriptors. It persists intent
before temporary creation, captures immutable native bytes as PREPARED before first write, admits
only its own descriptor and exact rename, and observes actual temp and parent sync.

Native catch unlink is permitted only for the proven owned temporary inode. Exclusive-create
failure, foreign replacement, symlink, or recreated name never authorizes deletion. The first
failure poisons the operation; cleanup does not permit retry. One private shared family and atomic
spine, genuine FIFO serializer, issued tickets, pending-first blocker, exact source pair checks,
SQL-idle guarantees before reservation, across acquisition retries, and at native effect boundaries,
and actual baseline owner pin verification govern all writers. Replay with current UUID produces a
witnessed tools NOOP with setter delta 0 and full state unchanged; a new ID with the same unit
executes a genuine native replacement with setter delta 1 and version advance. Historical full
versions remain byte-exact while the versioned catalogue, checkpoint and CURRENT advance; preference
operations leave measurement ledger bytes unchanged. The failure latch preserves uncertain residue;
no positive uncertain recovery, retry, adoption, or cleanup is permitted.

Immediate-crash probes retain the observed residue and repeat authenticated-read/cold refusal.
Still-owning throw companions retain genuine pre-fault contexts to repeat writer, sealed-read,
bound-read, cold and handoff refusal; no dead private capability is reconstructed. Each no-effect
probe compares the complete durable source DB/WAL, authority, catalogue, CURRENT, history, retained
objects, checkpoints, journal, temporary files and cache tree. Only exact, justified volatile SQLite
SHM entries are excluded; arbitrary or nested `*-shm` residue remains observable.

## Private raw descriptor witness and offline verification

Private raw descriptor observation under current genuine signed-bound read admission in `oracle.js`
and `pilot-control-oracle.js` verifies pre-filter descriptor buffers, enforcing strict device, inode,
and size identity checks before and after read on the v11 branch. Completed C1 raw evidence remains
portable after ticket expiry, whereas delayed post-expiry materialization is refused. No public
registration authority or arbitrary path rereads exist.

In the existing CLI, P1 boots and commits C1; P2 cold boots and commits C2, then prepares ciphertext
archives without final extraction; P3 runs idle C3 with zero setter calls, leaving current C2
unchanged (`committedC3: false`). Final offline comparison executes only after the supervisor
observes three distinct host PID/boot/start deaths. The ordinary idle C3 candidate cut hash is
recomputed via `validateCandidateShape`, binding full ObjectRef declared size to opened descriptor
byte length, descriptor role, C2 parent cut/descriptor, signed head cursors, tip, and publication
proof before final decoder invocation, recovery-reference dereference, engine or output effects.
This final-admission boundary does not prohibit the preceding ciphertext archive preparation.
Default decoding remains weight-closed.

Dual-engine offline verification executes under Restic 0.19.1, Borg 1.4.5, and Bubblewrap isolation,
with positively existing live paths (`N`, `T`, `R`, source SQLite DB, authority signer, cache, control,
staging, plaintext, readbacks, engine caches) denied. Both engines restore C1, C2, and original
archive ID C1-after-C2 across 41 tables and file history expectations with no live, cache, or
simulation fallback (`nativeAdmissionStatus: 'BLOCKED'`, `fullPointAdmission: false`).

## Stock-mode registration and test delta

Only two genuine engine-dependent weight process tests use the exact opt-in condition:
`declaredEngineDir === undefined ? test.skip : test`. The remaining 57 process cases execute
unconditionally without engine opt-in, recording a partial collector packet rather than native proof.
Any declared empty, fake, missing, noncanonical, or mismatched engine directory remains active and
fails (no skip, return-as-success, or simulation). The required empirical collector is not weakened;
a valid declared native run selects all 150 retained tests, with zero skips, failures, or todos
required for the parent's final integrated native acceptance rather than preclaimed here.
Subsequent release integration repairs bind recovery parsing to the same validated constructor-private
flag and make the test observer's source manifest independent of dirty, staged or committed state.
They do not add recoverable weight intents, change native setter behavior, or widen admission;
source-versioned native and release receipts identify the exact accepted bytes.

## Code-binding limits and operational holds

Historical code-binding limits fail closed: older authorities enrolled from earlier bytes refuse.
No qualified or authorized manual or automatic migration, re-enrollment, adoption, or repair
procedure is implied. Code binding remains strictly distinct from capability admission.

All operational holds remain strictly in effect: Option B 20 workpackages and the existing third
qualification harness remain unchanged; the next bounded F obligation is not a new workpackage. No
authority for production adoption, archive activation, live database migration, deployment, Slice I
integrated proof, C03 historical recovery, login, promotion, positive uncertainty recovery, or
reserved birth media is conferred. Required PAUSE in effect after delivery; broader F paused while
parent finishes authorized closeout.

## Related contracts

- [Care adapter](blue-whale-bw-c20-care-adapter.md)
- [Care continuity adapter](blue-whale-bw-c20-care-continuity-adapter.md)
- [Length preference adapter](blue-whale-bw-c20-length-preference-adapter.md)
- [Writer coverage](blue-whale-bw-c20-writer-coverage.md)
