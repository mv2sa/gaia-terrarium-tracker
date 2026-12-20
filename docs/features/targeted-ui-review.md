# Targeted authenticated UI review

The local `test:ui:review` command produces review evidence for explicitly selected Gaia surfaces. It
is a local development affordance, not a visual-baseline gate: it never creates, updates, or compares
Arcadia snapshots.

## Command and canonical targets

```sh
npm run test:ui:review -- --page trends --viewport desktop
npm run test:ui:review -- --page overview,timeline --viewport desktop,mobile
npm run test:ui:review -- --page reports,settings/data-support --viewport desktop,mobile
npm run test:ui:review -- --page login --viewport mobile
npm run test:ui:review -- --changed
```

`--page` can be repeated or comma-separated. The canonical target IDs are:

- `overview`
- `timeline`
- `trends`
- `reports`
- `settings/setup-hardware`
- `settings/timelapse-capture`
- `settings/residents-care`
- `settings/environmental-setup`
- `settings/bioactive-inventory`
- `settings/data-support`
- `login`

`--viewport` accepts `desktop` and `mobile`; it defaults to `desktop`. A command with neither
`--page` nor `--changed`, an unknown target, or an unknown viewport fails before the server starts.
Do not add a convenience alias for an unknown or ambiguous target.

Protected targets use the existing URL-state contract: `/` with `tab`, `terrarium`, `date`, and, for
Settings, `settings` query parameters. `login` uses `/login`.

## Mocked state review

The local `test:overview:states` harness is a separate review affordance for Overview states that
provisioning cannot easily reproduce. It mocks API responses only, never touches real records, and
never mocks the authenticated real-server review above. It never creates or updates visual
baselines; screenshots land in ignored `tests/.tmp/overview-states/`.

## Conservative target resolution

An explicit `--page` list wins. If `--changed` is also present, changed-file expansion is recorded
but does not add pages, so a shared-file edit cannot broaden an explicit request.

Changed-only mode unions the branch diff, working-tree diff, and untracked files. Narrow feature paths
map to their owning surface. Shared app-shell, CSS, HTML, component, and boot files expand to all
applicable protected pages; authentication changes include `login` and `settings/data-support`.
Unknown source files fail closed with the unresolved paths and instructions to add a narrow rule or
rerun with an explicit target. The command never falls back to screenshotting every page.

When the only changed files are this review harness, its configuration, `package.json`, or its feature
contract, the command selects the deterministic `trends` fixture so the harness itself can be smoke
tested. It does not use that fixture when any other unmapped file is present. An empty change set also
fails closed.

## Isolation, capture, and failure contract

The CLI registers a unique active-run marker before starting Playwright, selects an OS-assigned
loopback port, and creates a per-run workspace under ignored `tests/.tmp/ui-review-runs/`. A concurrent
invocation fails immediately with the live owner's PID/run ID instead of sharing a port, server data,
or Playwright output. Playwright diagnostics are written under ignored
`test-results/ui-review/<run-id>/`, not in the Markdown-linted workspace. Registration waits briefly so
simultaneous invocations deterministically retain
the earliest run. Markers include the Linux process-start token when available; dead or PID-reused
owners are pruned automatically. The marker is removed after a normal or failed run, while an
abandoned marker cannot permanently block the next run.

The Playwright config starts the real server with per-run isolated `NOTES_DIR`, `DEMO_NOTES_DIR`, and
`TIMELAPSE_DIR` values. Local Auth is enabled with no bypass. Auth v2's read-only capability
pre-parser is enabled for the isolated server while passkey sign-in remains off, so the real login-page
module probe receives its intended non-error response and the passkey control stays hidden. The test
performs real setup/login HTTP requests with synthetic credentials and resets the deterministic Arcadia
workspace. It never reads a real setup token, credential, or care record, and it does not write storage
state, cookies, or tokens to disk. The login target uses a separate unauthenticated browser context so the configured sign-in
surface remains visible; every protected target uses the invisibly authenticated context.

For each requested target and viewport, the test deep-links directly, waits for
`terrarium-app-shell-ready`, rejects a protected redirect to `/login`, checks the expected target
content, checks horizontal overflow, and captures a primary viewport screenshot. Settings requires
the active chip and panel. Data & Support uses Support & Diagnostics for readiness even when Backup
is off. Reports waits for the report form and fleet review to settle without generating a report.
An explicit shell failure ends that capture immediately. Navigation, readiness, chart rendering,
live frames, screenshots and cleanup have independent deadlines. A stalled capture or browser
close must leave enough time to check the remaining targets and publish a partial report with a
failing exit status. Each page closes after recording its completed captures. A close rejection or
timeout fails that step. A final browser context cleanup failure fails the run even if all pairs
passed. The overall deadline includes all eleven possible setup requests and separate cleanup time.

The primary protected captures use the authenticated Arcadia Demo session. A separate Owner session
on the disposable server exercises non-Demo live camera, monitor and Data & Support variants. Both
registries must agree with their session scope. Backup is captured off and enabled, then switched
off again. Each flag request, page capture and final restoration has its own deadline. The next
viewport waits for the restoration attempt. If a flag write is unconfirmed, later captures that
need that non-Demo fixture report a failure instead of reusing it. Demo and login captures continue.
Only the additional hardware scenarios simulate camera, sensor and monitor responses.
Authentication, Demo selection, registry, feature control, backup and Reports use the isolated app's
real endpoints. External browser requests are blocked.

The run fails on console errors, page errors, protected API HTTP/network failures, missing expected
content, or horizontal overflow. A redacted `report.json` and the requested PNGs are first written to
the per-run evidence directory, then published to the stable ignored
`tests/.tmp/ui-review/evidence/` path while the run marker is still held. The report contains the run
ID, generation time, target IDs, viewport metadata, and redacted failure summaries; it omits cookies,
tokens, request bodies, response bodies, ANSI control sequences, and absolute host paths. If no
per-run evidence exists, the CLI explicitly reports that stable evidence was not updated and that the
previous evidence was retained.

`results` has one entry per requested target and viewport, with a status, captures and failures.
One failed pair does not stop the others. A complete report with a failed pair preserves the
successful images but exits nonzero. The CLI checks the run ID and verifies each successful pair's
primary PNG and referenced images in the current run directory. Windows and POSIX paths use the
same filename check. The harness checks the screenshot's chunk lengths and checksums, inflates
the image data and verifies scanline lengths and filters. Missing, duplicate, invalid or
wrong-run results fail without replacing the last valid evidence set.

After successful evidence publication, the CLI removes that run's `tests/.tmp/ui-review-runs/<run-id>/`
workspace. Failed runs retain the per-run workspace for diagnostics. Normal sequential runs replace the
stable evidence while retaining the active-run marker until cleanup finishes. Visual baselines remain
unchanged.
