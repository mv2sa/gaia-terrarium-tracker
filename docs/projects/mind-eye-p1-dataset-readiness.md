# Mind Eye P1 dataset-readiness gate

## Current cycle

The dataset-readiness **tooling deliverable is complete**, while frozen model
evaluation remains **blocked**. These are intentionally separate statuses.
The completed preflight approved zero candidates, so there are zero approved
candidate/signal pairs and the label-intake queue is dormant and empty.

No real keeper frame, consent, or review is claimed or committed. The
representative 640 × 480 generated pack validates fixture rendering, generic
annotation geometry, split, privacy, hash, and repository-budget contracts
only. Its annotations have `generated_reference` evidence, its motion regions
are changed-pixel evidence rather than labels, and its adoption-eligible label
count is zero.

The deterministic records are:

- `vision/benchmarks/p1-dataset-readiness-audit-v1.json`;
- `vision/fixtures/mind-eye-p1-readiness/blocked-data-manifest.json`;
- `vision/fixtures/mind-eye-p1-readiness/label-intake-queue.json`.

The fixture manifest pins the blocked manifest and queue by SHA-256. The queue
also pins the completed preflight inventory and frozen criteria. A changed
preflight cannot silently activate the current queue.

## Conditional activation

The queue can be reconsidered only after a candidate passes preflight **and**
the applicable frozen signal is explicitly approved for evaluation. Candidate
approval alone does not activate intake. Until both approvals are recorded,
the queue must remain
`dormant_zero_approved_candidate_signals`, contain no items, and reject
synthetic items.

After that approval, a human may elect to supply real frames. Collection is
not required merely to benchmark a rejected candidate. Every supplied frame
must have consent, license, and provenance references, and every generic box
or mask used as truth must be keeper-reviewed.

## Required real held-out evidence

Before an approved candidate/signal pair enters frozen evaluation, both the
`validation` and `test` splits must independently contain:

- at least one keeper-reviewed positive geometry and one negative frame for
  each of `animal_candidate`, `glass_obstruction`,
  `substrate_leaf_litter`, `unknown`, `vegetation`, `water`, and
  `wood_decor`;
- fixed-camera and keeper-upload captures;
- full-frame and partial framing;
- day, night, and transition illumination;
- blur, condensation, dirty-glass, glare, lighting-transition, occlusion,
  planted, reflection, and unplanted conditions.

Each required label must occur in at least two distinct illumination contexts
across the held-out splits. Splits use distinct enclosure/camera contiguous
time groups under `grouped-contiguous-v1`; neighboring frames cannot cross
splits. For `glass_obstruction_quality`, eligible labels are
`glass_obstruction` and `unknown`. For `semantic_label_presence`, all seven
generic labels are eligible.

Generated or synthetic annotations can never meet any of these real-data
requirements or any adoption gate. Meeting this intake gate only permits
frozen evaluation; it does not imply that precision, recall, calibration,
false-alert, latency, memory, fallback, or adoption gates pass.

## Validation

Run:

```sh
python3 -m vision.p1_dataset_readiness
npm run test:vision
npm run lint:py
npm run lint:md
```

The audit must reproduce byte-for-byte, report the tooling cycle `complete`,
report frozen evaluation `blocked`, show zero approved candidate/signal pairs,
and show an empty dormant queue.
