# Deployment snapshot failure diagnostics

This contract extends [delivery diagnostics](delivery-diagnostics.md) for image-only deployment.
It adds no compatibility proof, gate acceptance, publication permission or deployment authority.
Execution and delivery evidence belong to [Turnkey Delivery](../projects/project-turnkey-delivery.md).

## Closed SQLite detail group

Keep diagnostic version `1`, the existing marker prefix, `image-deployment` domain,
`sqlite-final-verification` stage and `final-revalidation-failed` cause. Only this stage admits an
optional, all-or-none group of own enumerable primitive fields:

| Field | Admitted values |
| --- | --- |
| `probeLeg` | `source`, `target`, `unknown` |
| `sqliteReason` | One fixed predicate reason below |
| `inputRole` | One fixed input role below |

Every new SQLite marker emits the complete group. Missing or unsupported diagnostic-only call-site
attribution becomes `unknown`, never source by exclusion. The planner passes the source/target leg
explicitly at all forward, backward and recovery probe calls. Host transport checks asserted source
or target attribution against that trusted call-site leg; child output cannot establish authority.

Fixed reasons are `unknown`, `clock-invalid`, `clock-backwards`, `elapsed-limit`,
`observation-failed`, `presence-mismatch`, `type-mismatch`, `canonical-path-mismatch`,
`metadata-invalid`, `metadata-dev-mismatch`, `metadata-ino-mismatch`, `metadata-size-mismatch`,
`metadata-mtime-mismatch`, `metadata-ctime-mismatch`, `metadata-mode-mismatch`,
`metadata-uid-mismatch`, `metadata-gid-mismatch` and `metadata-nlink-mismatch`.

Fixed roles are `auth-parent`, `auth-main`, `auth-wal`, `auth-shm`, `auth-journal`,
`authority-parent`, `authority-main`, `authority-wal`, `authority-shm`, `authority-journal`,
`scratch-parent`, `shared-parent` and `unknown`. Roles come from the closed internal input
specification, not filenames, exceptions or observed values. Ambiguous deduplicated parents use
`shared-parent` or `unknown` rather than false attribution.

## Fidelity, privacy and compatibility

Select the first failed existing predicate in its existing evaluation order from observations already
obtained. Add no filesystem observation, post-failure scan, reordered short circuit, changed comparator
or limit. In particular, SHM size/mtime/ctime changes alone remain outside the unchanged SHM comparator.
Reasons name predicates, not operational causes: a timestamp mismatch does not establish WAL activity,
corruption or incompatibility. Unknown observations remain unknown.

Never expose paths, metadata values, database contents, arbitrary errors/stacks or environment values.
Diagnostic extraction rejects proxies before reflection and does not execute getters, inherited
fields or `toJSON`. Internal error tags may be own non-enumerable fixed data properties; tagging,
serialization and marker-output failures must not replace the original primary error. Secondary
cleanup must not rewrite the recorded reason, role or leg. Successful proof bytes/schema stay unchanged.

Legacy v1 records without the group remain admitted under their exact original schema. Validate legacy
canonical wire bytes before normalization; forwarding an old SQLite marker exposes the full group as
`unknown` values. Partial groups, conflicting attribution, unknown enums, wrong primitives, extra keys
or unsupported versions invalidate the diagnostic, not the underlying refusal. Other stages/domains
reject the group. Older consumers may safely retain a generic failure when they reject extended detail.

Keep canonical encoding, run binding, actual observed exit/signal authority and the existing 2,048-byte
diagnostic cap. Image-deployment `cleanupCertain:false` remains a conservative projection, not evidence
that a consumer survived or that cleanup completed. Neither a diagnostic nor matching format labels
can replace positive source/target compatibility and independent deployment-plan review.

## Verification boundary

Focused regression owners are the snapshot, inline-probe, failure-diagnostic, SQLite-detail and
image-deployment Jest suites. Use synthetic fault injection and the actual fixed-child/host/public-result
transport to establish causal refusal, ordering, legacy handling, privacy and no-masking behavior.
Focused success is not a full receipt; normal complete exact acceptance and independent review remain
required for source delivery. Live data faults, writer pauses, database/WAL repair and app restarts
are outside this diagnostic-only contract. A real cutover still needs its separate fresh authorization.

Generated child imports and helper imports have separate exact catalogs in
`scripts/delivery/project-closeout-dependencies.js`. A required fixed builtin must be synchronized
with both producer and checker inventories; arbitrary generated imports and extra helper entries
must still refuse. Keep the corresponding dependency and mirror-completeness canaries meaningful.

The native composition fixture deliberately requires a real selected-project Jest path. Borrowed
symlinked dependencies can support ordinary focused tests but do not satisfy that boundary; use
the existing controlled-snapshot native diagnostic rather than relaxing admission or replacing the
origin's qualified delivery link. A readiness result with unassessed impact remains nonpassing even
when its selected cases pass. Only the complete exact gate can establish final acceptance.
