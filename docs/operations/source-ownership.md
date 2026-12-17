# Executable source ownership

Runtime data is never an executable-source distribution mechanism. Every live command uses
repository-owned source from the checked-out `terrarium-tracker` tree or an explicitly approved
platform executable. `NOTES_DIR`, demo notes roots, resolved terrarium directories, media roots,
and analyzer-state directories contain inputs and generated state only.

`lib/source-ownership.js` is the shared contract. Its inventory is checked against every live
JavaScript child-process call and Python `subprocess.run()` call. A new invocation must be
classified there, use an approved executable, and name repository-owned source. The contract test
fails if an invocation is unclassified or its source resolves outside the repository or below a
configured data root.

## Live execution inventory

| Live path | Platform executable | Source or target ownership |
| --- | --- | --- |
| Isolated JPEG thumbnail worker | `python3` | Repository file `scripts/media-thumbnail.py`, dispatched by `lib/media-thumbnail-worker.js`; stdin image bytes are data, never executable source |
| Timelapse media-quality analysis | `python3` | Repository module `vision/timelapse_quality.py`, dispatched by `lib/timelapse-quality-runner.js` |
| Upload EXIF extraction | `python3` | Repository inline source in `lib/services/uploads.js` |
| API timelapse rendering | `ffmpeg` | Approved platform executable; argument and publication logic remain repository-owned in `routes/timelapse.js` |

These are the only live runtime child-process invocations, and `lib/source-ownership.js` is their
authoritative inventory. The retired provider/report, standalone catch-up, alert-rebuild, backfill,
environment-event migration, and Mind Eye replay/observer paths no longer run as child processes.
There is no default, compatibility, or error fallback to `NOTES_DIR/scripts`, a terrarium
subdirectory, a demo root, or another data-root source location.

## Dev-tooling inventory (never a live/request path)

`scripts/local-ci/` is the repository-owned local-CI orchestrator (`npm run ci`, `ci:<stage>`;
see `docs/backend-architecture.md`). It is a manually invoked developer command, like the
read-only diagnostic below, and never runs on any live or request path.

| Dev-tooling path | Platform executable | Source or target ownership |
| --- | --- | --- |
| Feature-branch push | `node` | `scripts/local-ci/fast-push.js` runs `scripts/local-ci.js structure lint`, registered in `lib/application-source-ownership.js` |
| Persistent local-CI queue transport | `dagu` | `scripts/local-ci/queue/transport.js` invokes the SHA-256-pinned local Dagu client with validated run IDs and labels, registered in `lib/application-source-ownership.js` |
| External lint tool presence check | `which` | Repository file `scripts/local-ci/preflight.js`; read-only PATH probe, never installs or executes the probed tool |
| Playwright cache dry-run check | `npx` | Repository file `scripts/local-ci/preflight.js`; `npx --no-install ... --dry-run`, never installs |
| Local-CI command dispatch | `npm`, `npx`, `pip`, or `python3` | Repository file `scripts/local-ci/command-manifest.js`, the fixed command manifest mirrored against `.github/workflows/ci.yml` |

The production observer reads only known job markers and immediately reduces them to counts. Its
optional app-private runner registry correlates analyzer PID/start-tick lifecycle without scanning
unrelated descendants. It does not retain log lines, process command lines, operational paths,
container identifiers, image
names, or record content, and it performs no service-control action.

## Read-only legacy diagnostic

Run the repository-owned diagnostic against each configured live or demo notes root separately:

```bash
npm run diagnose:source-ownership -- --notes-dir "<configured-notes-root>"
```

`NOTES_DIR="<configured-notes-root>" npm run diagnose:source-ownership` is equivalent. The
diagnostic recursively inspects only the explicitly selected root, does not follow symlinks,
reports paths relative to that root, and reports:

- executable source (`.py`, `.js`, `.mjs`, `.cjs`, and `.sh`);
- test source/directories;
- virtual environments;
- Python bytecode;
- Python/Node/tool cache directories.

It never deletes, moves, rewrites, imports, or executes a finding. `automatic_deletion` is always
`false`; exit status is `0` when clean, `1` when findings need review, and `2` when no scope was
provided. This is an operator command, not a request-path scan.

The configured live notes root audited on 2026-07-13 was clean; the separately resolved demo
notes root did not exist. No notes-side executable source, tests, virtual environments, bytecode,
or tool caches required migration. This statement records the audit result, not an instruction
to remove a future finding.

## Future finding procedure

Never delete a finding first. Preserve runtime and keeper data, identify every caller, then use
this order:

1. **Copy** source into an appropriate repository module or tool without changing behavior.
2. **Parity-test** the repository copy against representative real inputs using isolated output.
3. **Wire** every live/manual/scheduled/catch-up caller to the repository source with explicit
   terrarium and state scopes.
4. **Smoke** the runtime path and rerun the source-ownership, backup, and restore regressions.
5. **Retire** only the superseded external operational copy; never retire observation, media,
   configuration, or other keeper data.

Backup export excludes operational roots and executable-source artifacts even when nested under a
registered terrarium. Restore preview/apply rejects the same paths and reserved terrarium ids, so
an old archive cannot reintroduce them.
