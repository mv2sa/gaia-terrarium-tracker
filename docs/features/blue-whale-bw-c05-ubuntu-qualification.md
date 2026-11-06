# Blue Whale C05-b — Ubuntu resource qualification

## Scope and authority

This explicitly invoked, generated-data experiment extends the
[C05-a feasibility probe](blue-whale-bw-c05-ubuntu-spike.md). The Owner authorized implementation,
focused tests, independent review and fixes, but not major CI/full-suite/release gates, publication,
merge or deployment. C08 stays frozen; production dependencies, application codecs and key services
are unchanged. A technical proceed/stop recommendation is not library adoption or C06/C07 approval.

One test-owned helper, one fresh-process worker and one explicit profile reuse the existing pinned
candidate, native port, policy and cleanup-aware evidence publication. No benchmark/archive framework,
installer, service, live dataset, global resource configuration or system package is introduced.

The final-source focused run passes 193 selected unit/control tests, 18 C05-a native cases and all
12 C05-b checks. Final supervisor code and the actual frozen-source evidence are independently
approved for a restricted proceed recommendation to the Owner's C05 decision. Exact source/report identities,
observations, independent evidence disposition and the restricted proceed/stop recommendation live
in the canonical tracker; these results do not authorize any held gate or runtime integration.

## Predeclared experimental budgets

These are local experiment acceptance limits, not universal hardware promises or Owner-approved
deployment budgets. A failure is evidence for a stop/restriction decision; never increase a ceiling
after a failing measurement just to obtain a pass.

- Fresh Node worker peak RSS: at most **256 MiB**.
- Aggregate-size growth: `RSS(512 MiB) - RSS(50 MiB)` at most **64 MiB**.
- Open descriptors: at most **128**; workers and their native children additionally inherit a private
  **64-descriptor hard limit**, verified through `/proc/self/limits`. Case end returns to its FD baseline.
- Wall time: **120 seconds per named operation**, **600 seconds per complete case**.
- Owned working-space allowance: **4 GiB**, preflighted on the actual disk-backed case filesystem
  before each serial case. It includes sources, candidate/native archives and read staging.
- Native listing capture: at most **8 MiB**; sanitized worker IPC at most **64 KiB**.

C05-a retains its existing **2-second** native deadline and **64-KiB** default metadata limit. C05-b
opts into its separate budgets explicitly. Neither changes the production **50-MiB per-entry**,
**5,000-entry**, **512-MiB aggregate payload** or separate **512-MiB ZIP** limits.

## Evidence path

1. Measure a fresh initialized-worker baseline before the bulk profile. An unreasonable baseline is
   a stop finding, not permission to revise budgets silently.
2. Run legal 1/50/128/512-MiB patterned payloads, splitting entries at 50 MiB. The 512-MiB positive
   is explicitly compressible so its ZIP remains below the independent archive-size cap.
3. Exercise 5,000 distinguishable, nonempty 1-KiB entries and a 511-MiB incompressible positive.
   Every generated file is written and hashed incrementally with one 64-KiB buffer.
4. For admitted bulk cases, compare the complete native listing, sizes and AES status, stream native
   extraction using listing-order/length framing and verify each distinct entry hash, then independently
   create with 7-Zip and authenticate/verify each reverse entry with the candidate.
5. Refuse independent metadata overruns (50 MiB + 1 byte, 512 MiB + 1 byte, 5,001 entries) before
   output creation. Separately stream a legal 512-MiB incompressible payload whose encryption/container
   overhead breaches the ZIP cap; it must leave no accepted/partial archive, without raising either cap.
6. Exercise real native child timeout/cancel while its password input is withheld, plus cancellation
   after the first plaintext extraction chunk. Owned children must close and no verified result survives.
   Separately stop an owned native child and kill its worker deliberately; the supervisor must find,
   terminate and positively confirm the surviving owned group's quiescence before workspace cleanup.
7. Recheck source hashes, FD return, owned cleanup and aggregate-size RSS growth. Accept evidence
   only after worker/native close and case cleanup; root cleanup precedes a passing report.

The candidate source adapter preflights all metadata before output, opens only one source reader at
a time and closes it before the next. Counters and process FD samples support that lifecycle claim;
a constant returned number alone is not resource measurement.

## Measurement limits and supervision

Node peak RSS comes from each fresh worker's Linux kernel `resourceUsage.maxRSS`, normalized from
KiB to bytes. Descriptor counts are sampled and supplemented by reader lifecycle counters, the hard
child limit and exact case-end comparison. Parent Jest memory is not candidate memory.

Native 7-Zip `VmHWM`/FD samples are observational: they can miss short-lived peaks and do not establish
a complete native-process RSS bound. Missing samples are null, never zero. Scratch accounting is a
conservative logical layout bound, not a physical filesystem high-water or power-loss durability proof.

The fixed child-only `ulimit`/exec command does not alter host limits. Workers use closed environments
and execution arguments; passwords originate inside workers and reach 7-Zip only through stdin.
The supervising parent can terminate its newly detached, exclusively owned worker/native process group
on a case deadline even if the worker event loop cannot deliver a timer. After every worker exit,
including abnormal exits, it establishes group quiescence independently of leader close. Live consumers
in that owned group are killed; two observations must show only absent or terminated processes. Zombie
processes have terminated and closed their descriptors, so PID-1 reaping is not a filesystem-activity
prerequisite. Inaccessible or unconfirmed termination fails closed after a bounded grace period: retain
the workspace/root, block further cases and publish only incomplete evidence without deleting them.
The watchdog initiates that bounded settlement independently of leader `close`, so a stuck leader
cannot defer fail-closed rejection until Jest's outer timeout. A once-only settlement guard also
prevents a late `close` from resettling or signaling again. The supervised 600-second elapsed check
outranks an otherwise expected worker rejection, including confirmed orphan recovery.
Raw child output and raw exceptions are not forwarded through evidence or IPC.

Named phases record elapsed high-resolution time and safe outcomes after success **or refusal**,
independent of timer callback delivery. An over-budget expected quota/cancel error is still a resource
failure; its phase duration and both underlying/qualification outcomes remain in sanitized evidence.
Metadata-refusal generation/admission/preservation and native-lifecycle preparation/probes are timed,
not excluded merely because their intended outcome is negative.

## Focused invocation

```sh
node node_modules/jest/bin/jest.js --runInBand --coverage=false \
  --runTestsByPath tests/blue-whale-c05a.test.js tests/blue-whale-c05b.test.js

C05_ARTIFACT_ROOT="$PRIVATE_C05_ARTIFACT_ROOT" \
  node node_modules/jest/bin/jest.js --runInBand --coverage=false \
  --testMatch '**/tests/profiles/blue-whale-c05b.profile.js' \
  --runTestsByPath tests/profiles/blue-whale-c05b.profile.js
```

The complete profile requires ten ordinary worker cases, the deliberate worker/orphan fault case and
the cross-case memory-growth check: twelve checks total. The deliberate crash is supervisor evidence,
not an unobserved worker RSS measurement. A selected
baseline or partial run produces incomplete evidence, not full C05-b acceptance. Sanitized reports
remain in the approved private artifact root. Actual outcomes, source identities, independent review
and the proceed/stop recommendation belong in the [canonical tracker](../projects/project-blue-whale.md).

Windows/WinZip, macOS/Keka, arm64, universal deployment limits, complete native RSS, physical ENOSPC/
power-loss behavior and arbitrarily mutable live source trees remain outside this qualification.
