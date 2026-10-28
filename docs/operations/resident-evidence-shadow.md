# Resident evidence prospective shadow operations

> **Retired — documentation reconciled 2026-10-27.** The resident-identity shadow pipeline,
> environment controls, candidate writes and audit commands below no longer exist in the current
> runtime. This original operations record is preserved as history, not activation guidance.
> Raw camera photos and manual resident records remain available; local image-quality checks
> cannot establish resident identity. See [Looking Glass](../projects/project-looking-glass.md).

## Safe default

`RESIDENT_EVIDENCE_MODE=shadow` is the default. It keeps the provider-normalized
`resident_sighted`, notes, sightings, keeper confirmations, reports, and normal keeper UI
unchanged. The deterministic identity-evidence candidate is computed after the existing vision
call. It makes no provider call, sends no additional image, and adds no keeper-facing control.

Each new real observation stores only `resident_evidence_candidate`: contract version, mode,
positive/negative/abstain outcome, evidence category/count, allowed provider/model provenance,
capture type, and salted neutral frame/enclosure references. It never copies an image path or
name, resident name, notes, or evidence text. Feedback JSONL rows link the latest primary-resident
keeper decision to the same neutral frame reference. Demo data remains in its separate notes root.

Before the first candidate observation, the app creates
`NOTES_DIR/.resident-evidence-salt` with mode `0600` if
`RESIDENT_EVIDENCE_SALT` is blank. It never substitutes an unsalted reference. A malformed salt,
file fails analysis before append; an unknown evidence mode or unapproved enforce mode fails
startup.

## Read-only report

Run against one explicitly selected notes root and enclosure:

```sh
npm run audit:resident-parity:shadow -- \
  --notes-dir /absolute/private/notes \
  --enclosure-id private-enclosure-id
```

The enclosure id is used only in memory to select its salted reference and is not emitted. The
tool follows no symlinks, visits at most 10,000 directory entries, and reads at most 2,000 JSONL
files, 64 MiB, and 250,000 records. It writes nothing, copies no frames, and has no provider
client. It reports aggregate metrics by neutral enclosure and capture type. Missing target
selection, malformed gate contracts, and exceeded bounds fail or block; there is no fallback.

The frozen contract is
[`resident-evidence-shadow-v1.gates.json`](../../vision/benchmarks/resident-evidence-shadow-v1.gates.json),
and the output schema is
[`resident-evidence-shadow-v1.schema.json`](../../vision/benchmarks/resident-evidence-shadow-v1.schema.json).
Changing a threshold requires a successor contract version before more labels are collected.

## Frozen prospective gates

The selected enclosure's fixed-camera sample must contain at least 30 reviewed positives and 60
reviewed negatives. It must achieve at least 67% precision, 83% recall, and 70% coverage, with at
most 10% false-positive rate and 10% positive-label abstention. This preserves the historical
recall floor while demanding a large improvement over the fixed-camera false-positive hotspot.

Keeper uploads require at least 30 reviewed positives and 30 reviewed negatives, at least the
historical 90% precision, at least 90% recall, 80% coverage, and at most 10% false-positive and
positive-label abstention rates. Positive abstentions count in the recall denominator, so easy
abstentions cannot manufacture parity. Both positive and negative minimums must pass.

Keeper review is not randomized and can remain selection-biased. These counts detect large
regressions but do not produce narrow confidence intervals for rare errors, and unreviewed missed
sightings remain unknowable. Passing means “ready for an approval review,” not “safe to deploy
automatically.”

## Enforcement approval

Do not change the deployed environment while the report is blocked. After the frozen report
passes, archive the aggregate report, obtain explicit keeper/operations approval, and separately
review deployment. Only then set both:

```text
RESIDENT_EVIDENCE_MODE=enforce
RESIDENT_EVIDENCE_ENFORCE_APPROVED=1
```

Enforce mode selects the already-shadowed deterministic candidate for stored resident fields.
Rollback is one setting: restore `RESIDENT_EVIDENCE_MODE=shadow` and the approval flag to `0`.
