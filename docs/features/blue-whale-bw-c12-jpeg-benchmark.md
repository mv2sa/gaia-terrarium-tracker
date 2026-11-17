# C12-a JPEG benchmark preparation

The subsequent, separately authorized C12-b construction and native-envelope contract is documented
in [C12-b native qualification](blue-whale-bw-c12-native-qualification.md). It does not change this
preparation module, its lower-only quotas or its permanently non-authorizing result.

## Current boundary

This is an isolated **dry-run preparation checkpoint**, not an executed benchmark, target-device
qualification, C12 completion, or permission to adopt Restic or start C13/C14. No proceed/stop
decision about engine viability is established. Project evidence belongs in the
[Blue Whale tracker](../projects/project-blue-whale.md).

The separately owned combined test-artifact/Timelapse/C08-a source delivery is now merged and
accepted as PR #1091 with its exact 43-command gate and independent review recorded in the
[Blue Whale tracker](../projects/project-blue-whale.md). PR #1100 records its later separately
authorized, verified application rollout on 3.16.25; earlier refusals remain historical evidence.
This metadata-preparation slice is integrated only in the combined candidate for issues #1089 and #1090
plus C12; it is not a second C08-a delivery or authority for any new deployment.
The Owner authorizes one exact full CI and source commit for the combined candidate, but this does
not authorize a C12 benchmark or target operation.

Host, OS/architecture/RAM, source/repository/cache/scratch topology and numeric workload/metric
limits remain unresolved. No device, filesystem, mount, directory, credential or production source
is selected by default. Safety ceilings are required before execution; performance acceptance
criteria are required before a positive proceed recommendation. These are distinct from the existing
payload quotas.

## Pure metadata admission

The existing evaluation tooling contains one named, side-effect-free profile:

```js
const { prepareC12JpegBenchmark } = require(
  './tools/blue-whale/bw-c20-synthetic-evaluation/c12-preparation'
);
```

It accepts a data object with required `initial` and `append` nonempty arrays and optional `limits`.
Each declared frame has exactly:

- `path`: relative `timelapse/YYYY/MM/DD/<prefix>_YYYYMMDDHHMMSS.jpg`, with matching real calendar
  dates/times, a nonempty prefix and no traversal, backslashes or control characters.
- `size`: positive safe-integer bytes.
- `sha256`: 64 lowercase hexadecimal characters representing an independent expected digest.
- `mtimeMs`: nonnegative safe-integer milliseconds within JavaScript's Date range. This expectation
  is independent of the filename timestamp; admission does not rewrite either value.

The optional `limits` object may contain only `maxEntries`, `maxFileBytes` and `maxTotalBytes`.
Existing recovery constants and normalization are reused: **5,000 payload files, 50 MiB per file,
512 MiB combined payload**. Limits may only be lowered; increases refuse rather than silently clamp.
Admission checks the array count before enumeration, each declared file and the combined
initial-plus-append point. Duplicate paths within or across either array refuse. No truncation or
omission is used to fit a quota. Unknown fields and malformed metadata produce fixed refusal codes.

This is a declaration check, **not an input-directory scan**. The module reads no files, creates no
JPEGs or directories, probes no filesystem, imports no engine and launches no process. It cannot
establish that a declared file exists, contains valid JPEG bytes, has the declared hash/mtime, or is a
regular single-link file. Actual source, identity, quota, mount and capacity checks remain mandatory
at any later execution boundary. Metadata admission is not operational admission.

## Report contract

Every result remains `PREPARATION_ONLY`, `decision: INCOMPLETE`, `execution_allowed: false`, with
benchmark status `NOT_RUN`. Even admissible metadata cannot grant execution authority. No input flag
can clear missing target, measurement, safety, acceptance or parent-delivery requirements.

The report contains only fixed codes/limitations and validated quota/count/byte totals. Caller paths,
filenames, expected digest values and raw errors are not projected. Invalid workload totals remain
null rather than publishing a misleading partial count. Initial, append and combined totals describe
declared payload metadata, not measured storage consumption.

The fixed initialization, initial backup, no-change backup, append backup, verification and readback
phases each retain **null** elapsed time, Node/native peak RSS, repository allocated-byte delta and
source-content-read bytes. No zero-valued or fabricated benchmark measurements are emitted.

## Later target qualification — not implemented here

Use the delivered `createResticRepository` adapter unchanged, not the historical two-engine tiny-PNG
evaluation adapter. Its forced content scan must remain disclosed: repository reuse does not prove
reduced source reads. C09's settled selective-v2 portable-copy API excludes native/incremental points;
this preparation does not widen or activate it.

Before a later run, approve one target/topology and a representative non-private, valid JPEG corpus,
including its count, bytes, calendar span and append batch. Freeze finite run counts, execution
ceilings, capacity reserve, cache conditions and decision criteria. A year-shaped miniature is not
year-scale qualification. If the representative workload does not fit unchanged applicable quotas,
report the incompatibility rather than raising limits, hiding partition costs or extrapolating.

Resolve a bounded target-specific measurement method first. Historical trace output is not bounded
by stdout/stderr caps, and timing a tracing wrapper does not establish isolated native peak RSS.
Do not silently build a process supervisor or new benchmark framework. Missing or incomplete
measurements stay unavailable and prevent the corresponding qualification claim.

The eventual finite sequence needs independent pre-run expectations, initial/no-change/append
measurements, exact snapshot inspection before extraction, and original-native-ID readback that
matches expected membership, bytes and mtimes, including absence of later additions. Ordinary
repository structural verification alone is insufficient. Report filesystem allocation separately
from logical size, engine counters, physical-device I/O and NAS-backend consumption.

Unknown ownership/closure, drift, timeout, cancellation, capacity or correctness failure must stop
and preserve evidence. No automatic unlock, repair, broad cleanup, retention, scheduling, production
adoption, private data/keys, provisioning, destination activation or deployment is introduced.
C12 still depends on C01/C09; C20:F numeric acceptance and C03 private-dataset permission remain
separate. Approved C12 is still required before C13.
