# Source supervision capacity and retention

Source push, PR creation, merge, and push recovery each need a native supervision record before the
worker starts. The Git-common `delivery-supervision-v1` inventory is separate from the source
journal. The native inventory permits **272** records; the independent journal limit remains **256**.
An idle journal, clean checkout, or successful gate does not create room for a new worker.
A refused start is not permission to replay a remote operation;
check its exact ref, PR and journal state first.

## Delivery capacity contract

Check `source status` before qualifying or publishing a source sequence. Its capacity snapshot is
read-only and grants no authority or reservation. It reports separately the native live records
and pending writer slots, and the journal's operation, pending reservation, observation, and
recovery-intent counts. Unknown or invalid state must not be used as evidence of available room.
At eleven or fewer free slots in either store, schedule guarded maintenance. Eleven is a warning,
not a refusal: one full release can still start at exactly eleven if no competing work spends them.
An idle allocation guard does not change any count.

Budget the remaining supervised phases, not the number of commits. Each source command may require
one native slot even when it turns out to be a no-op, and a journaled action needs its own slot.
Keep a two-slot safety margin in **both** stores. It is not approval to spend the margin through
ordinary retries or a different command.

| Source position | Work to budget | Minimum free in each store |
| --- | ---: | ---: |
| Before an app-plus-reservation release | Six steps, with a second push after three slots are spent | 11 |
| Before any individual push | Conservative six-stage demand at the push boundary | 8 |
| Verified push, before its PR | Two: PR and merge | 4 |
| Final merge or separately approved one-step push recovery | One | 3 |

The guarded CLI conservatively uses an eight-slot floor at every push because it cannot verify a
shorter release plan at launch. Three slots are spent before the reservation push, so a combined
release starts only when `capacity.canStartRelease` is true (eleven in each store). A standalone
three-stage plan needs five slots by arithmetic, but that does not make the push guard cheaper. Recheck before
creating the worker or writing a resume locator, and under the existing native registration and
source-journal allocation fences before the associated records are created. A pre-fork runway
refusal changes neither store and is not an invitation to bypass the guards. The existing hard
limits on observations and recovery intents are distinct from the ordinary operation runway.

This is a stage-by-stage guard, not a reservation across commands. At low capacity, stop competing
delivery trains and leave one delivery owner to complete the selected sequence. The executable
guard preserves the safety margin; the operator must still recheck the exact plan and approval.
Neither a successful CI receipt nor a clean working tree creates space.

The first increase from 256 to 272 required no move or rewrite. Older clients still refuse at
256 and cannot verify a native chain above that limit. Use the upgraded driver consistently for
updates and proof reads. A recorder without an explicit stage cannot allocate entry 257; an owner
already bound to its record can still finish and seal it. The additional sixteen slots provide
headroom, not permission to ignore the low-water warning or clear unresolved evidence.

Free space never makes a retired request ID reusable. A writer's pending marker also reserves
that exact ID: another recorder cannot take it, even when there is room. An unrelated marker
uses one slot. Only a registered publisher may discount its own pending slot.

## Scoped engineering contract

- Keep one live registry, its original root identity, all native v1 proofs, and both limits. Upgraded
  source writers publish per-request admission markers outside the counted registry, before creating
  a resume locator or registering a worker. Maintenance excludes every such marker, but normal
  writers can still reach the existing journal guard concurrently. Only initial record persistence
  is serialized. Release writer markers only after confirmed owned settlement; a dead or uncertain
  owner is not a license to reclaim them.
- A full inventory refuses before the worker or locator is created (`SUPERVISION_CAPACITY_FULL`).
  Brief contention during the first native write has a bounded wait. A proven pre-record refusal
  does not retain the registration fence, but partial or uninspectable persistence holds it.
- The first retirement slice qualifies one two-record transaction on disposable fixtures. Only
  exact terminal-confirmed *unbound* records with verified identity, complete chains, native
  termination and no unresolved dependency are candidates. Bound, pending, malformed or uncertain
  records stay in place. The archive is private, outside the live inventory, and on the same
  filesystem. No overwrite, copy-and-delete, root swap, or automatic interruption recovery.
- Retain durable intent before any move, exact per-record bytes and identities, both parent-directory
  durability checks and an explicit completion witness. Incomplete or contradictory evidence stays
  blocked. Restoration is separate; never replace an existing path or displace a newer request.
- A v2 push locator may exist outside Git even if no operation was bound. Historical observation
  must remain read-only and non-authorizing (`unknown`), not manufacture a seal, claim, operation or
  termination proof from an archive. Preserve request identity and reject collisions. Bound proof
  consumers still need the exact original path and native proof; they do not follow the archive.

## Live adoption is not qualified

In a disposable repository, switching to the new history format and a recorder's first allocation
must be mutually exclusive. If the switch finishes first, a recorder using the old rules must stop
before creating a request. The same rule applies when a writer first reserves its request ID:
initialization must see its marker, or the writer must use the new ID rules before creating one.
A request already bound before the switch is a different case.

Do not invoke retirement against an installation with the current tooling. Unmodified older binaries
do not honor the new fence and can take a freed slot before they enter the source-journal lock.
An idle status, external lock, fresh clone, or policy edit is not evidence that it is excluded.
There is no public maintenance or force-clear command in this slice. Qualifying the code in a
disposable full store establishes neither an operational cutover nor a fresh source receipt.

Before a future live change, verify a supported rollout for the **same** Git-common repository,
including exclusion of every legacy source client, treatment of externally retained locators,
exact identities for any records to retire, and the Owner's approval. Retain the review, evidence,
and exact postcondition checks. A repository whose guarded source path is already blocked may
need a separate authorized bootstrap; do not bypass the guard to publish the repair. Recheck the
actual base, ref, checks, and acceptance lifetime before resuming the held release.

Do not install an earlier stop without a supported response before it: bounded, reviewed retirement
must be possible below the hard limit, be repeatable as needed, and recover the exact shortfall
without losing history. The first isolated two-record transaction is not that operational tool.
Restoring only two native slots does not meet the four-slot PR/merge runway. Check journal capacity
and termination proof separately; archiving supervision records does not clean up the journal.

## Finite history: isolated qualification contract

The next retention format separates live working records from settled history. The write path stays
restricted to disposable repositories owned by the qualification harness. It can rehearse adoption
of a populated fixture without moving any legacy record; it does not adopt a live checkout, accept a
caller assertion as a legacy-writer cutoff, or enable live maintenance. The earlier exact-two archive
format remains read-only compatibility evidence.

- Start with proven terminal unbound requests and sealed, verified ordinary PR operations with
  released cleanup in the default journal store. Preserve native and journal members together. Keep
  merges, administrative and lineage evidence, recovery and handoff components, alternate-store
  records, and unknown dependencies pinned. Removing a row must not convert an authorization query
  from “already used” to “not found.” Live authority readers never fall back to cold history.
- Hold both the actual source maintenance lease and the journal allocation boundary, then revalidate
  the exact batch in the same verified Git common directory. Persist cross-store intent before
  moving anything and verify original identities, bytes, and completion before releasing the
  maintenance fence. Missing adopted state is not legacy fallback. A durable checkpoint must keep
  incomplete transactions blocked even if the pending file is no longer visible. The completion
  fence stays until replacement of the final checkpoint has been synced and verified.
- Select an exact eligible bundle in this isolated interface. The configurable qualification
  default is 90 days from verified adoption, because the legacy settlement date is not trusted.
  Preserve the contemporaneous proof and bind the adoption date to the exact archive completion;
  recheck current dependencies before expiry. There is no automatic expiry job or oldest-first
  sweep; the legacy fixture can report one explicitly selected archive as due but pinned.
- Preserve non-repeating request and operation identities and the journal scope's generation floor
  independently of removable history. Claim each request ID before publishing a locator or starting
  a worker. New locators bind the adopted epoch; a legacy locator may observe its exact retained
  pre-epoch journal record, never a later request or an archive. Missing, expired, or uncertain
  evidence is non-authorizing.
- Keep the original outcome and reservation for unresolved effects. A possible future separate
  `closed-unresolved` disposition requires positive proof that the old worker and downstream request
  can no longer act; it must not claim release, verification, or no effect. This isolated slice does
  not use that disposition to free a slot or unblock a scope.

### Four-record legacy rehearsal

The branded adopter pins exactly four positively terminal, unbound requests. The coordinator
revalidates every member and the journal under both guards. Use one durable batch intent and one
completion checkpoint. Do not expose a partially opened runway. Unrelated journal or recovery
history does not move; a matching dependency refuses the entire batch.

A separate restore plan requires the exact completed batch, its verified archives and vacant
original paths, enough capacity for all four members, and no intervening request or operation ID
claim. Restore the original directories without overwriting and retain the inactive audit envelopes.
There is no automatic rollback or live restore command. Verified, released external operations
are read only for native dependency checks, with their byte and file-identity pins retained.
Unavailable or unsettled external evidence blocks the operation. The external records never move
and are not eligible for ordinary archival or expiry.

Each legacy archive can be selected for expiry after the configured period, measured from its
verified batch completion. The preview grants no authority. Both guards recheck the exact archive
and current dependencies before intent. A missing sibling requires a completed per-member expiry
witness; a corrupt or incomplete witness blocks the next member. Expiry retains only the bounded
audit evidence, releases no journal records and does not reuse IDs. Ordinary retention is unchanged.
