# BW-07 sensor authority deployment runbook

## Current delivery and recovery boundary (2026-10-06)

The immutable Gaia 3.11.0 application was deployed to the `app` service only from reserved source
`60807391fc53c9a281e409c1e4e7cf258c2f45a8`; its image digest, exact render receipt, and hosted-CI
links are recorded in the [Blue Whale tracker](../projects/project-blue-whale.md#3110-app-only-delivery-complete-2026-10-06).
The exact three-file preflight passed and the app-only `--no-build --no-deps` update is complete.
Version/revision/data format, health, restart count, UID/GID, mount inventory, and MTU were verified.
The recovery root was created exclusively empty at the approved checkout-local leaf with canonical
path, mode `0700`, and owner/group `10001:10001`; the preflight itself never provisions or enumerates
it. Existing environment bytes outside the three approved image/recovery settings were preserved.

The hosted changes are [PR #864](https://github.com/mv2sa/terrarium-tracker/pull/864) with
[run 37386797749](https://github.com/mv2sa/terrarium-tracker/actions/runs/37386797749), and
[PR #865](https://github.com/mv2sa/terrarium-tracker/pull/865) with
[run 37402869261](https://github.com/mv2sa/terrarium-tracker/actions/runs/37402869261); each hosted
run passed all four jobs. PR #864 corrected test portability; PR #865 delivered the closed overlay
preflight. The exact local integrated gate, full profile acceptance, and strict compose-checker
coverage passed; see the tracker for counts.

### Read-only post-deployment checks

For a non-mutating spot check, request only the version endpoint and confirm the app reports 3.11.0,
source revision `60807391`, and data format 2:

```sh
curl -fsS http://127.0.0.1:3003/api/version
docker inspect terrarium-monitor --format 'health={{.State.Health.Status}} restarts={{.RestartCount}} user={{.Config.User}}'
```

In the Owner UI, inspect backup/data-protection settings and confirm **Canonical sensor history**
remains rendered with a disabled checkbox and an **Unavailable** tag under the default-off archive
configuration. Do not click Apply/Resume, enable archive export/import, invoke a restore callback, or
attempt activation. This operational check does not establish physical Pi qualification or authorize
a Pi rollout.

### Optional synthetic offline verification

Use the prepared controlled toolset and a disposable checkout, never live database files or
credentials. Two ownership suites allocate fixtures under `TMPDIR`. The two-server test currently
uses a fixed `/tmp/opencode` fixture root and ignores `TMPDIR`; run the combined command only in a
disposable Linux test environment with an isolated `/tmp`, never on the deployed host:

```sh
set -eu
T="$(git rev-parse --path-format=absolute --git-path ex02-toolset)"
SCRATCH="$(mktemp -d "${TMPDIR:-/tmp}/bw07-recovery-tests.XXXXXX")"
chmod 0700 "$SCRATCH"
trap 'rm -rf -- "$SCRATCH"' EXIT
NODE_PATH="$T/dependencies/node_modules" TMPDIR="$SCRATCH" \
  "$T/node/bin/node" "$T/dependencies/node_modules/jest/bin/jest.js" \
  --rootDir "$PWD" --runInBand \
  --runTestsByPath \
  tests/gate6b/two-server-recovery.test.js \
  tests/gate6b/recovery-ownership-v2-security.test.js \
  tests/gate6b/recovery-ownership-v2.test.js \
  --coverage=false
```

These are synthetic protocol/ownership tests only. Their pass does not establish physical hardware
readiness or authorize production restore/activation. The archived original CI failure for the
hardcoded fixture root remains recorded as a historical failure; the portability correction passed
in PR #864 and is not being rewritten as if the original run passed.

## Historical pre-deployment checkpoint (2026-10-05; superseded)

The first three-file attempt was stopped by the then-current checker, which allowed only the
base/internal pair. At that point the 3.10.0 app was healthy, no recovery `.env` values or root had
been created, and no container was recreated. The hardcoded `/tmp/opencode` hosted-CI failure and
the follow-up portability fix are retained in the tracker as dated evidence. This checkpoint is
historical and is not the current host state.

Recovery remains bounded by retained exact historical pointer/revision evidence. A Gate3c seal
without that evidence blocks attestation; never manufacture evidence or weaken a seal to make a
rehearsal pass. Recovery-owned seals without an admitted historical profile fail closed. The Pi
manager must use its protected local Owner-pinned binding, not network-supplied binding. These
synthetic recovery proofs do not authorize live daemon rollout, credential changes, hardware
actuation, production restore/activation, deletion, retention, or GC.

## Forward-recovery limit amendment

The one-scope PR5b production canary is complete. Production V7→V8 migration completed forward-only;
sanitized final preflight/postflight hashes are `cc4a3ed...` and `60107bbb...`, and the retained V7
backup remained mode `0600`. Operation `e30e...` covered ambient/Terrarium room and advanced
`requested → published → acknowledged → switched → committed`. Old gen-2/fence-2 was retired and
fence 3 is active; the new generation UUID is intentionally omitted. Closing watermark was
`server_max=final=416`. The pre-migration 384 identities/hash root `eb1bb...` was preserved exactly,
with zero mismatches; the closing tail was sequences 385–416 and final old count/root `416`/`544dc...`.
At least twelve new reading events (sequences 1–12) were acknowledged. Server/Pi integrity and FK checks were
clean; no new faults occurred (22 historical faults predated restoration), and hostile ACK, hard-cap,
and capture faults were absent. App/Pi services, acquisition, local history, and heaters were healthy.

Phase E is activated: controls, publication, and enabled sync are enabled. Receipt/commit recovery
completed, and one historical disabled reconciliation replay returned idle. Remediation PRs #475/#476/#477/#478
merged as `93b5cb1`, `a1733ef`, `d1a8728`, and `30d6eba`. Assignment changes
remain explicit Owner operations. BW-03, PR6a, Gate6b, retention, and GC remain unauthorized.

V3 ACK responses accept through 64 KiB (65536 bytes), while 65537 bytes remain rejected. Request, fetch,
and receipt limits are unchanged. Never fabricate a receipt or rewrite durable artifacts.

This runbook turns on the BW-07 server-authority transport after its code has been deployed to the
app and Raspberry Pi. It is an operational companion to the frozen
[BW-07 authority contract](blue-whale-bw07-authority.md), not a replacement for it.

For a sanitized, read-only post-deployment check of Docker, authority state, Pi status, parity, and
Phase E readiness, use the [sensor operational audit](../operations/sensor-operational-audit.md).
It has no repair/apply mode and must not be given credentials or raw care data.

> **Authority boundary:** the server accepts and durably stores signed telemetry. PR4 may select that
> canonical store for application history reads only after the Gate3c release evidence is complete.
> This does not cut over heater decisions or heater safety.

Use fake or newly generated values while rehearsing this procedure. Never paste credentials into
shell history, tickets, logs, or this repository.

## 0. Freeze ora-9/ora-10 fault accounting before runtime

This Phase 0 gate is documentation and artifact preparation only. Do not
change runtime mapping or fences, deploy code, or create a live generation
until capability delivery is complete. The canonical artifact is
`bw07-fault-accounting-manifest-v1`, with the exact key orders frozen in the authority contract.
It contains 14 integer fault/sample bindings, 16 reading projections, six heater-marker projections,
and no raw values or detail. Entries 12–14 bind sample ids 26514–26516 beyond the rehearsal high-water.
Every projection uses deterministic `bw07-legacy-event-v2` identity and `legacy_import` allocation.

The repository fixture is a cross-language conformance vector only. Generate it during capability
validation and compare it with the committed fixture; never use it as a production recovery manifest:

```bash
python3 -m sensors.bw07_fault_manifest > bw07-fault-accounting-manifest-v1.json
cmp bw07-fault-accounting-manifest-v1.json \
  sensors/fixtures/bw07-fault-accounting-manifest-v1.json
sha256sum bw07-fault-accounting-manifest-v1.json
# Must match sensors/test_bw07_fault_manifest.py.
```

The Pi capability tables are `sensor_migration_fault_manifests` and
`sensor_migration_fault_bindings`. Use final metadata `bw07-pr3a-metadata-v3` and
dry-run identity `bw07-pr3-dry-run-v4`; after capability deployment, the live command
sequence is:

```bash
python3 sensor_migration_fault_recovery.py prepare --database <pi-db> \
  --rehearsal-artifact-dir <rehearsal> --binding-plan <reviewed-plan> \
  --operation-id <operation> --activation-id <activation> --output <new-manifest>
python3 sensor_migration_fault_recovery.py verify --database <pi-db> \
  --rehearsal-artifact-dir <rehearsal> \
  --manifest <new-manifest>

# The Python fence/fault pipeline remains the supported recovery path; use its reviewed deployment
# procedure and retained artifacts. Do not substitute removed Node migration executables.
# Only after that atomic fence transaction succeeds may export read the durable parent row.
python3 sensor_migration_fault_recovery.py export --database <pi-db> \
  --operation-id <operation> \
  --output <exported-manifest>
cmp <new-manifest> <exported-manifest>
sha256sum <new-manifest> <exported-manifest>
```

Prepare and verify are read-only toward the Pi database. Export is also read-only, but is available
only after the fence transaction has durably stored the manifest parent row; it must reproduce the
prepared bytes and hash exactly. A crash or retry reuses the same immutable input, operation id, and
hash; it must not emit a second resolution or alter an unrelated fault. The apply transaction is one
atomic transaction: accounting insertions,
exactly the 14 unprovisioned-fault resolutions, seals, pointer switch, epoch,
and receipt commit together or not at all. Deliver and verify the capability and both tables through
review, merge, green CI, and deployment before generating a
production manifest or final snapshot; missing capability fails closed and never falls back.

## 1. Pre-flight the bind mounts

Do this before recreating the app container. Compose mounts the host directories
`./data/notes`, `./data/resident-profile-authority`, `./data/demo-notes`, `./data/timelapse`,
`./data/generated-timelapse`, and `./data/sensor-authority` into the container. Docker creates
a missing bind-mount source directory on the host, but it creates it as `root:root`. The app runs as
`TERRARIUM_UID:TERRARIUM_GID` (1000:1000 on this installation), so a newly created source can make
startup fail when the app tries to create or chmod files below it. This is a general property of
adding any bind mount; the new `sensor-authority` mount is the specific BW-07 case that exposed it.

Create every source directory needed by this deployment and give it to the container user before
recreating the container. For example, from the Compose checkout (replace the UID/GID placeholders
with the configured values):

```bash
mkdir -p ./data/notes ./data/resident-profile-authority ./data/demo-notes ./data/timelapse ./data/generated-timelapse \
  ./data/sensor-authority
docker run --rm --user 0:0 -v /home/keeper/terrarium-tracker/data:/fix \
  --entrypoint chown terrarium-tracker-dev:local -R 1000:1000 /fix
```

If the app is already restart-looping with `EPERM`, stop or leave the container stopped, correct the
ownership with the root-container command above, then recreate/start it again. The failure is
recognizable as, for example:

```text
Error: EPERM: operation not permitted, chmod '/data/sensor-authority'
```

Do not depend on `sudo` for this recovery: it may be unavailable non-interactively. The root
container is the recovery path.

## 2. Enable the server target

1. Back up the current app configuration through the normal operational process.
2. Set `SENSOR_AUTHORITY_ENABLED=1` in the app environment. Only the exact values `0` and `1` are
   accepted. The default in `.env.example` is `0`.
3. Optionally set `SENSOR_AUTHORITY_DIR` to an absolute persistent directory. If omitted, the
   server uses a `sensor-authority` sibling of `NOTES_DIR`. An explicitly empty value is invalid.
   The directory and `sensor-authority.db` are protected with modes `0700` and `0600`. The path
   must not overlap any other data root — notes, demo notes, timelapse, or public timelapse — and
   startup refuses when it does.
4. **Ensure the directory is bind-mounted to the host.** `docker-compose.yml` mounts
   `${SENSOR_AUTHORITY_HOST_DIR:-./data/sensor-authority}`. Without a host mount the authority
   database, node credentials, nonce replay state and committed telemetry live inside the
   container and are destroyed the next time it is recreated, silently revoking every enrolled Pi.
5. Restart the app using the installation's normal deployment command.

> **Mixed host-path pre-flight.** When enabling the authority, set
> `SENSOR_AUTHORITY_HOST_BASE_DIR` to the absolute directory containing `docker-compose.yml` if any
> host data path is overridden to an absolute value while another host data path remains relative
> (the Compose defaults are relative). Without that base, startup fails closed with
> `SENSOR_AUTHORITY_DIR_UNSAFE`: the collision guard cannot safely compare the mixed spellings.
> This is expected for that deployment shape, not evidence that the authority directory itself
> overlaps. A disabled authority (`SENSOR_AUTHORITY_ENABLED=0`, or the default) no longer performs
> this host-path validation, so the error arises only when enabling the feature.
> **Migrating an installation that already enabled BW-07.** If authority storage was in use before
> this mount existed, copy `/data/sensor-authority` out of the running container **before**
> recreating it. The new bind mount otherwise hides the old in-container directory and the data is
> lost on the next recreate. Raw credential files already lived under the mounted `NOTES_DIR/auth`,
> but authority metadata, nonce replay state and committed telemetry must be migrated deliberately.

Enabling opens the Owner control operations and allows the signed node provisioning and batch
routes to use authority storage. It does **not** change application reads to the server, prune the
Pi outbox, delete Pi-local samples, or make server availability a heater-control dependency.
Server history does not become authoritative until PR4, so this is safe dual-running, not a
cutover.

## 3. Enroll and issue one assignment

Enrollment returns the raw credential **exactly once**. Prefer the operator script, which refuses to
overwrite an existing credential file, records per-assignment progress, and writes the secret
straight to disk at mode `0600` without ever printing it. If an assignment fails, rerun the script
with the same manifest: it recognizes the existing credential and resumes the unfinished producer
registration or revision issuance rather than enrolling another node.

If the process or network dies while enrollment is in flight, the server may have committed a node
before the script stores its credential. An abrupt death around producer registration can likewise
leave server state ahead of local progress. Inspect the authority for an orphan node or registered
producer and resolve it before continuing; do **not** blindly rerun enrollment.

```bash
# Docker host: privilege is required to create the credential under /etc.
sudo node scripts/enroll-sensor-node.js /path/to/enrollment-manifest.json
```

It prompts for the Owner identifier and password (the password is never echoed), enrols the
node, registers each producer, and issues each assignment's revisions. Every revision file is read
*before* enrolling, so a missing file fails before any node is minted.

> Local Auth accounts may be **username-only**, with no email stored at all. Enter the username at
> the identifier prompt: the login path falls back to a username lookup when the value is not a
> valid email address. An address matching no account returns `401 INVALID_CREDENTIALS`, and
> repeated attempts hit a rate limiter returning `429 AUTH_RATE_LIMITED`. A failed login mints
> nothing, so the manifest and revision files stay valid for a retry.

The manifest describes the whole node:

```json
{
  "base_url": "http://127.0.0.1:3003",
  "env_file": "/etc/terrarium-sensors/sensor-authority.env",
  "server_url_for_pi": "https://terrarium.invalid",
  "provisioning_state_path": "/home/keeper/terrarium-sensors/data/provisioning",
  "allowed_terrarium_ids": ["example-terrarium"],
  "revisions_dir": "/home/keeper/terrarium-sensor-revisions",
  "assignments": [
    {
      "terrarium_id": "example-terrarium",
      "label": "Upper Perch",
      "producer_id": "example-terrarium-upper-perch",
      "generation_id": "gen-1",
      "config_revision_id": "config-1",
      "calibration_revision_id": "calibration-1",
      "fence": 1
    }
  ]
}
```

`base_url` is the app as reached from wherever the script runs — on the Docker host that is
`http://127.0.0.1:3003`. `server_url_for_pi` is the URL the **Pi** will use, which is usually
different. `revisions_dir` holds the exact revision bytes in the same layout
`sensors/sensor_provision.py` reads on the Pi:

```text
<revisions_dir>/config/<config_revision_id>.json
<revisions_dir>/calibration/<calibration_revision_id>.json
```

Those bytes are sent verbatim and are never re-serialized, because the Pi acknowledges the exact
stored bytes and any reformatting changes the hash. Copy the same directory to the Pi so both sides
hold byte-identical revisions.

The command above runs on the **Docker host**, so `/etc/terrarium-sensors/sensor-authority.env` is
created on the host, not on the Pi. After it completes, transfer that credential file to the Pi
over the operator's secure channel. Use a private mode-`0700` staging directory rather than shared
`/tmp` (`pi.example` is a placeholder hostname):

```bash
# Docker host: create private Pi staging, then securely copy both artifacts.
ssh marcos@pi.example 'install -d -m 0700 /home/keeper/.sensor-enrollment-stage'
sudo scp /etc/terrarium-sensors/sensor-authority.env \
  marcos@pi.example:/home/keeper/.sensor-enrollment-stage/sensor-authority.env
rsync -a --delete /home/keeper/terrarium-sensor-revisions/ \
  marcos@pi.example:/home/keeper/.sensor-enrollment-stage/revisions/

# Pi: install both artifacts, then remove the staging copies.
sudo install -o marcos -g root -m 0600 \
  /home/keeper/.sensor-enrollment-stage/sensor-authority.env \
  /etc/terrarium-sensors/sensor-authority.env
install -d -m 0750 /home/keeper/terrarium-sensors/revisions
rsync -a --delete /home/keeper/.sensor-enrollment-stage/revisions/ \
  /home/keeper/terrarium-sensors/revisions/
rm -rf /home/keeper/.sensor-enrollment-stage
```

The credential file must end owned by `marcos:root` with mode `0600`. Run
`sensor_provision.py` on the **Pi** using the installed credential and the copied revision files.

The steps below describe the same exchange as raw requests, for diagnosis or when the script
cannot be used.

The following three app-control requests require an authenticated Owner session, Local Auth, and a
non-Demo scope. Responses carry `Cache-Control: no-store`. Use the installation's authenticated API
client; the examples show exact JSON bodies but deliberately omit installation-specific session and
mutation-protection headers.

### Create the node

```http
POST /api/sensor-authority/nodes
Content-Type: application/json

{"allowed_terrarium_ids":["example-terrarium"]}
```

```json
{
  "node_id": "<generated-node-id>",
  "credential_id": "<generated-credential-id>",
  "allowed_terrarium_ids": ["example-terrarium"],
  "credential_secret": "<43-character-base64url-secret>"
}
```

The secret is 32 random bytes encoded as unpadded **base64url**, not hexadecimal and not padded
base64. It is returned exactly once. Store it immediately in the Pi's protected service
environment. It cannot be recovered from the API; loss requires enrolling a new node.

The server retains its copy at
`<auth-dir>/sensor-node-credentials/<credential_id>.secret`. The directory is mode `0700`; the file
is mode `0600`, contains exactly the 43 base64url characters with no extra formatting, and is
excluded from backup and diagnostics. Do not copy that server-side file to the Pi.

### Register a fenced producer

Create one producer per logical `(terrarium, label)`. Identity is never the mux channel.

```http
POST /api/sensor-authority/assignments
Content-Type: application/json

{"producer_id":"producer-example-temp","node_id":"<generated-node-id>","terrarium_id":"example-terrarium","label":"Upper Temperature","generation_id":"generation-example-1","fence":1}
```

```json
{
  "producer_id": "producer-example-temp",
  "generation_id": "generation-example-1",
  "fence": 1
}
```

Machine identifiers are URL-safe ASCII (`A-Z`, `a-z`, `0-9`, `_`, `-`) and at most 64 characters.
The fence is a positive integer. Repeat this and the revision step for every assigned label.

### Store and bind exact revisions

Revision payloads are JSON **strings containing the exact UTF-8 revision bytes**, not nested JSON
objects. The server hashes the strings as supplied and immutably binds both revisions to the active
generation.

```http
POST /api/sensor-authority/assignments/producer-example-temp/generation-example-1/revisions
Content-Type: application/json

{"terrarium_id":"example-terrarium","label":"Upper Temperature","config_revision_id":"config-example-1","calibration_revision_id":"calibration-example-1","config_payload":"{\"sample_interval_seconds\":900}","calibration_payload":"{\"offset_c\":0}"}
```

```json
{
  "producer_id": "producer-example-temp",
  "generation_id": "generation-example-1",
  "config_revision_id": "config-example-1",
  "calibration_revision_id": "calibration-example-1",
  "created": true
}
```

An identical retry returns `created: false`. Reusing an immutable revision or assignment identity
with different bytes fails rather than replacing it.

## 4. Configure and provision the Pi

The daemon reads these values from its process environment. `sensor-daemon.service` loads them from
`/etc/terrarium-sensors/sensor-authority.env`. Own it `marcos:root` with mode `0600`: systemd reads
it as root before dropping to `User=marcos`, and the same account runs the provisioning command
below, so it must be readable by that user and no other. The daemon process already holds the
secret in its environment, so this grants nothing further. Keep the file outside the deployment
directory so `deploy-to-pi.sh` cannot overwrite it, and never put it in the repository or inline in
the unit file. The reference is optional (`EnvironmentFile=-`), so a Pi without it still runs and
simply leaves sensor-authority capture blocked — the intended fail-closed posture.

```dotenv
TERRARIUM_SENSORS_DIR=/home/keeper/terrarium-sensors
SENSOR_SERVER_URL=https://terrarium.invalid
SENSOR_NODE_ID=<generated-node-id>
SENSOR_CREDENTIAL_ID=<generated-credential-id>
SENSOR_CREDENTIAL_SECRET=<43-character-unpadded-base64url-secret>
SENSOR_PROVISIONING_STATE_PATH=/home/keeper/terrarium-sensors/data/provisioning
SENSOR_OUTBOX_QUOTA_BYTES=67108864
```

- `SENSOR_SERVER_URL` defaults to `http://127.0.0.1`; set the actual app origin for a remote Pi.
- `SENSOR_PROVISIONING_STATE_PATH` defaults to
  `<TERRARIUM_SENSORS_DIR>/data/provisioning`.
- `SENSOR_OUTBOX_QUOTA_BYTES` defaults to 64 MiB (`67108864`) and must exceed the fixed 707,840-byte
  SQLite/gap-marker reserve.
- The local SQLite database is `<TERRARIUM_SENSORS_DIR>/data/sensor_log.db`.

The daemon does not read a separate Pi credential file: it reads `SENSOR_CREDENTIAL_SECRET` from
its environment and strictly decodes 43 unpadded base64url characters to 32 bytes. A hex secret or
standard padded base64 causes provisioning to remain unavailable.

### Deploy the sensor code to the Pi

`deploy-to-pi.sh` runs **on the Pi**, not on the app host. It performs no `ssh` or `rsync` — it
copies from a checkout on the Pi into the flat deployment directory. Update that checkout first, or
it copies stale code without the BW-07 modules and the daemon cannot start:

```bash
# On the Pi
cd /home/keeper/workspace/terrarium-tracker   # wherever the Pi's checkout lives
git pull
./deploy-to-pi.sh
```

The script derives its repository path from its own location, so any checkout works; set
`TERRARIUM_REPO_DIR` only when invoking it from outside the checkout. It refuses to run if that
path is not a terrarium-tracker checkout, rather than copying nothing and restarting the service.

It also installs the systemd unit, backing up a locally customized one first, so an existing Pi
receives the `EnvironmentFile` directive that carries the node credential.

Before capture can use an assignment, run the operator provisioning command on the Pi. The
deployment is flat — `deploy-to-pi.sh` copies the sensor modules directly into
`/home/keeper/terrarium-sensors` — so invoke the script by path rather than as a package.

Leave the daemon running while provisioning. The command can pause for 900 seconds when it hits
the rate limit, and stopping the daemon for that long would suspend acquisition and Pi-local heater
behavior for a live enclosure. Restart it only once, afterwards, so the new state is picked up.

```bash
sudo -u marcos bash -c 'set -a; . /etc/terrarium-sensors/sensor-authority.env; set +a; \
  exec /home/keeper/terrarium-sensors/venv/bin/python3 \
    /home/keeper/terrarium-sensors/sensor_provision.py \
    --revisions-dir /home/keeper/terrarium-sensors/revisions'

sudo systemctl restart sensor-daemon.service
```

The environment file is *sourced* rather than expanded onto the command line, so the credential
never appears in process arguments where any local user could read it from `ps`, and values
containing shell metacharacters are handled correctly.

It reads the node configuration from the environment, strictly decodes the base64url credential,
fetches the node's assignments, and acknowledges each one. Revision bytes are resolved **per
assignment** from `<revisions-dir>/config/<config_revision_id>.json` and
`<revisions-dir>/calibration/<calibration_revision_id>.json`, so a node with several assignments
provisions correctly. These must be the **exact UTF-8 bytes** issued to the server; re-serializing
equivalent JSON changes the hash and is rejected. An assignment whose bytes are missing is refused
rather than being given another assignment's.

The command paces itself: the frozen limit is 10 requests per 15 minutes, so a node with many
assignments prints `Provisioning rate limit reached; pausing 900 seconds before continuing.` and
waits. That is expected, not a hang. Rerunning is safe and resumes — already-provisioned
assignments are skipped rather than re-acknowledged. It exits non-zero on any failure, including
when the node has **no issued assignments**, because capture stays blocked in that state until an
assignment is issued.

Each acknowledgment verifies the signed server response before writing
`<SENSOR_PROVISIONING_STATE_PATH>/<producer_id>.<generation_id>.json`. The durable file is mode
`0600`, records `status: "verified"`, the complete assignment, and hex encodings of those exact
revision bytes. Restart the daemon after provisioning. Do not hand-edit this file.

## 5. Verify delivery

Check the Pi daemon log at `<TERRARIUM_SENSORS_DIR>/data/daemon.log` and inspect SQLite read-only.
Never update outbox state manually.

```sql
SELECT delivery_state, COUNT(*)
FROM sensor_outbox
GROUP BY delivery_state
ORDER BY delivery_state;

SELECT producer_id, generation_id, sequence, event_type, delivery_state, acknowledged
FROM sensor_outbox
ORDER BY producer_id, generation_id, sequence;
```

Expected lifecycle:

1. `reserved` holds a sequence while capture is in progress — but it is **not** transient only. If
   an acquisition transaction fails or the process dies mid-capture, a durable `reserved` row
   survives until the daemon restarts and promotes it to `unsent`. Persistent `reserved` rows on a
   running daemon therefore indicate a real failed capture worth investigating, not normal churn.
2. A completed capture becomes `unsent`.
3. The independent sender atomically selects a bounded batch and marks its rows `in_flight` before
   network I/O. A timeout or restart leaves them eligible for resend.
4. Only a fully verified signed ACK changes handed-off rows to `acknowledged`.

On the server, query delivery progress as Owner:

```bash
curl -s --cookie "$SESSION_COOKIE" https://terrarium.invalid/api/sensor-authority/progress
```

`committed_through_sequence` should move monotonically for each producer/generation. A gap marker
occupies its first missing sequence and advances the contiguous ACK through its inclusive
`gap_range_end`. A backlog may remain temporarily while bounded batches drain. A node whose
committed sequence never advances while its outbox grows is stalled, not merely busy.

## 6. Diagnose fail-closed states

| State | Meaning and data posture | Operator action |
| --- | --- | --- |
| Unprovisioned or revision-hash mismatch | Capture refuses only that assignment. No mismatched event is admitted; other assignments continue. | **Safe but blocked.** Compare the issued identity and exact revision bytes, provision and acknowledge again, then restart the daemon. Never edit hashes. |
| `SensorOutboxHardCapError` / `Instrumentation hard cap` | Before exhaustion, contiguous unsent readings are replaced by durable `gap_marker` events. The hard-cap error means bounded coalescing cannot free enough quota; the current capture is refused while sequence continuity is preserved by fallback state. Heater markers and in-flight rows are never coalesced. | **Needs action.** Restore ingest/connectivity, investigate disk health and quota sizing, and let the sender drain. Do not delete or rewrite outbox rows. |
| `HostileAckError` / `HOSTILE sensor ACK rejected` | ACK signer, encoding, or HMAC verification failed. Nothing is acknowledged and every row is retained. Delivery then **halts for every assignment**, not just the affected one, and stays halted pending operator action — deliberate posture, because a forged acknowledgment is an attack rather than a transient glitch. | **Immediate action.** Treat as a credential/server-integrity incident, isolate the transport, preserve logs and outbox, verify endpoint/TLS and active credential state, and rotate or re-enroll through the reviewed credential process. Do not retry blindly. |
| Maintenance, retryable `503`, timeout, or ordinary transport failure | No trusted ACK exists. Rows remain `in_flight` and are replay-safe. Pi-local acquisition and heater control continue. | **Safe transient state.** No data repair is needed. Complete maintenance or restore connectivity and allow automatic resend. Escalate only if backlog approaches quota. |

## 7. Cut over PR4 history reads

PR4 selects one history source at process start; it never merges sources or falls back per request.
Before changing the source, preserve the current environment file and verify the authority database
contains the exact completed and released Gate3c evidence. A server-mode process performs this
readiness check at startup and must fail closed rather than serve incomplete authority history.

1. Confirm the deployed release includes PR4 and the authority database path/volume is the same one
   that passed Gate3c. Keep `SENSOR_AUTHORITY_ENABLED=1`.
2. Record a Pi-source baseline for a known terrarium and bounded time range, including response status,
   row count, first/last timestamps, and the app's `/api/version` response.
3. Set `SENSOR_HISTORY_SOURCE=server`, recreate or restart the app, and require a successful startup.
   A readiness error is a blocked cutover: restore `pi`; never bypass or manufacture Gate3c evidence.
4. Confirm `/api/version` is healthy, then repeat the same bounded history request. Verify chronological
   rows, the expected terrarium labels, pagination headers when present, and no Pi-history request in
   app logs. Check a bounded Trends view and diagnostic history read as well.
5. Record the release, environment change, restart result, readiness result, request evidence, and
   timestamp in the BW-07 tracker. Leave the Pi history and outbox intact for rollback evidence.

To roll back reads, set `SENSOR_HISTORY_SOURCE=pi`, recreate or restart the app, confirm
`/api/version`, and repeat the baseline history request. This changes only the read authority; it does
not disable server ingest, alter ACK state, rewrite either history store, or authorize outbox pruning.

## 8. Activate PR5a configuration authority

PR5a is a narrow runtime cutover. It does not create a generation or fence, change assignment
payloads, purge history, or move heater execution, detection, cadence, or local history off the Pi.
Use the same protected environment file for `sensor-daemon` and `sensor-api`; do not put secrets or
calibration values in this runbook.

### Preflight

1. Confirm the deployed PR5a release and clean service status. Record release identifier, Pi model,
   deployment timestamp, operator, and environment-file path (not its contents).
2. Back up the environment file and record its backup path, mode/owner, and SHA-256. Record prior
   `SENSOR_CONFIG_SOURCE` and `SENSOR_HISTORY_SOURCE` values without recording secrets.
3. Confirm both units reference the same protected environment file. Set
   `SENSOR_CONFIG_SOURCE=server`; only `pi` and `server` are valid, and omission means `pi`.
4. Read-only inspect SQLite. Confirm eight active gen-2/fence-2 physical rows (or the reviewed
   complete set), matching hashes, unique channels, unique `(terrarium,label)` pairs, and no heater
   pseudo-assignment. Validate the exact non-sentinel schemas from the authority contract without
   printing payloads, calibration values, or credentials.
5. Confirm the reconstructed active map equals the local map; calibration is empty/default and
   retained offsets are finite zero. Record only row count, generation/fence, schema result, and
   aggregate hashes. Confirm local JSON files are unchanged rollback evidence. No new generation or
   fence is permitted during activation.

### Activate and verify

1. Atomically install the protected environment file and verify mode, owner, and SHA-256. Do not
   source it into shell history or echo it.
2. Restart both services deliberately using the normal service manager. A bad source value,
   incomplete set, duplicate, invalid schema, hash mismatch, or unsupported sentinel fails closed;
   there is no fallback.
3. Record timestamped, sanitized evidence: both services report `server` and are healthy; active
   hashes and generation/fence match preflight; acquisition continues without network dependency;
   heater/detection/cadence and local history remain Pi-local; transient SQLite read failure retains
   the last good config; startup without a complete valid set fails closed; JSON files are untouched;
   map PUT returns typed `409` before mutation while GET/normalize/scan remain Pi-local; and no
   generation, fence, assignment, history, DB/outbox, or ACK mutation occurred.
4. Evidence fields are release, environment-file path/mode/owner/hash, restart/readiness results,
   active row count, generation/fence, aggregate hashes, schema/map/calibration results, API result,
   local-file hashes, DB/outbox/ACK/history counts, and correlation ids. Never record environment
   contents, credentials, raw payloads, or calibration values.

### Roll back

If verification fails, set `SENSOR_CONFIG_SOURCE=pi` in the same protected file and restart both
services. Confirm both report `pi` and are healthy, then repeat basic acquisition/API checks. Do not
create a fence, purge assignments, rewrite JSON, reset SQLite, delete outbox rows, or alter ACK or
history state. Preserve DB, outbox, ACKs, history, environment backup, logs, and evidence; record
rollback timestamp, backup/hash identifiers, restart results, readiness, and sanitized checks.

## 9. Roll back sender/ingest without losing the outbox

PR2b's rollback posture is **disable sender/ingest; retain outbox**:

1. Set the app's `SENSOR_AUTHORITY_ENABLED=0` and restart the app. The exact node routes return a
   retryable response and commit no telemetry.
2. Set `SENSOR_OUTBOX_SENDER_ENABLED=0` in the Pi environment and restart the daemon. This stops
   the delivery worker while acquisition, capture and the outbox continue untouched. Disabling the
   sender never discards, prunes, or acknowledges anything.
3. Leave the Pi database, provisioning state, and credential material intact. Do not prune, delete,
   reset, or rewrite `sensor_outbox`.
4. Local `sensor_samples` acquisition and Pi-local heater safety continue throughout, and are not
   dependent on server availability. If the sender is left enabled instead, it simply cannot obtain
   a trusted ACK and retries on its normal interval, so rows remain replayable either way —
   disabling it just stops the pointless retries.
5. To resume, set the server flag back to `1`, restart the app, set
   `SENSOR_OUTBOX_SENDER_ENABLED=1` (or remove it, since it defaults to enabled), restart the
   daemon, verify the credential/assignment is still active, and watch the retained backlog drain
   idempotently.

There is no approved pruning or garbage-collection step before Gate6b. Disabling the feature is not
permission to discard acknowledged or unacknowledged Pi outbox rows.

## 10. PR5b integrated canary implementation (historical)

The integrated implementation was based on terminal-green base `ea6e002` and included the explicit
offline V7→V8 operator plus minimal Owner canary UI/server enforcement. The one-scope canary is
complete; this section is retained only as historical implementation and evidence context. The
obsolete Node operator and verifier executables were removed after the single installation completed
the forward-only migration. There are no supported dry-run, apply, or release commands here. Retain
the recorded identities, checkpoint, roots/counts, completion evidence, and forward-only boundary.

The implemented UI is limited to the installation-wide authority-first current map, explicit node
selection when multiple nodes exist, and one exact existing non-heater scope. It fixes
`start_fresh`/`preserve`, requires the complete current/requested map, shows exact phase/intent/history
and block metadata, and permits only requested-unblocked cancel. No add/remove/relabel, scan/fleet,
or publish workflow exists; publication remains an environment/operator flag and the Owner checkpoint
is outside the UI.

PR5b dormant deployment and first transition

PR5b deploys V8 schema/domain, browser authority, and Pi config-sync dormant. Deployment creates no
operation, generation, pointer switch, reset, or purge. Never deploy V7 after V8 migration. Order is:
migrate a private V7 backup and prove preservation; deploy Node V8/protocol v3 dormant; verify idle
parity; deploy Pi sync dormant; enable the sync worker; cut GET to the server map; then enable Owner
controls. Controls block new requests when disabled, while published-or-later work continues forward;
only requested work may cancel.

Before any PR5b pointer switch, dormant controls or GET may return to the PR5a boundary. After the
first local pointer switch, configuration/control recovery is forward-only; PR4 server history reads
remain server-authoritative and are not part of PR5b rollback.

Before the first live transition, the Owner submits the complete desired map with node-scoped version
and `history_policy: preserve`. Record a checkpoint with release/schema, node/map versions,
operation/set hash, and sanitized readiness evidence. Confirm Room Reference staging, desired diff,
and remove-all confirmation before publication. Verify the durable ledger, exact revision hashes,
staged ACK, config-specific authorization/grant, old final-sequence seals, receipt, server commit,
fair sender progress, preserved history, and no relabel/purge. Receipt submission and server commit
are separate idempotent durable steps; a blocked operation is repaired forward, never rolled back to
an old fence or stale Pi JSON.

### Restart, disablement, and phase recovery

On every Pi restart, first resolve any durable `receipt-pending` operation by resubmitting its exact
stored receipt bytes; do not fetch another operation. The same receipt-first rule applies whenever sync
is disabled. If the Pi may have crashed after server publication but before local persistence, perform
the mandatory `allow_publish:false` reconciliation fetch; do not send `allow_publish:true` until it
completes. Re-fetch and verify authorization after ACK or a lost ACK response. Disabling sync stops new
fetches only; staged work, receipt replay, and forward recovery continue without blocking acquisition
or heaters.

Phase actions are strict: `requested` may be cancelled and releases its reservation; `published` or
`acknowledged` must complete or be forward-repaired; `switched` requires receipt resubmission and
server commit; `committed` cannot roll back. If committed behavior must change, disable controls and
submit a new compensating generation using the prior exact payloads. Never restore an old database,
reactivate an old fence, deploy an old binary after V8, or select stale Pi JSON after a pointer switch.
An audit failure before mutation may reject; an auth-audit failure after commit is reported as an
operational fault and does not undo or relabel the committed transition.

### One-scope production canary (historical and superseded)

The first PR5b production outcome was exactly one existing, non-heater scope using **start fresh**
with **preserve history**. This handoff is complete and superseded by activated Phase E routine
assignment parity; it is not authorization to rerun migration or canary commands. Broad Phase E,
BW-03, and PR6a were outside the original canary.

The completed handoff used terminal-green `master`, a consistent private SQLite backup, and the
recorded dry-run/apply V7→V8 rehearsal. Its sanitized roots, schema fingerprints, integrity/FK
results, permissions, map version, and pointer identities were retained. Owner approval preceded
the irreversible window; Node and Pi capability was deployed dormant with sync, controls, and
publication off, and that deployment created no operation, generation, reset, or pointer switch.

The offline migration preserved V8 integrity/FK results and the exact map/revision set. Pi
reconciliation reached idle parity before controls were enabled. For the one selected existing
non-heater scope, the Owner's complete-map start-fresh operation reached the durable `requested`
checkpoint and then advanced through `requested → published → acknowledged → switched → committed`.
The evidence showed one new generation/fence, unchanged old identity/hash roots, new canonical
readings, accounted closing evidence, continuous history/trends, and healthy acquisition/heaters.
The evidence was recorded, broad controls were disabled, and no second scope was transitioned.

Before migration, abort leaves production V7. After migration, never deploy V7 or restore a V7
database. After pointer switch, recovery is receipt-first and forward-only; never restore stale Pi
JSON, reactivate an old fence, fabricate ACKs, relabel, purge, or delete retained history/outbox.

## 11. V8→V9 sensor authority migration operator

This section governs the production offline migration from schema V8 to V9. Schema V9 introduces
canonical logical sensor series, name reservations, immutable name event ledgers, and series
memberships (`lib/sensor-authority-schema-v9.js`), preparing the sensor authority for first-class
logical rename and reassignment operations while preserving every existing V8 table's typed rows,
counts, and row roots. The SQLite database file itself is expected to change during migration.

The migration operator (`scripts/migrate-sensor-authority-v9.js`, backed by
`scripts/sensor-authority-migration-v9-lib.js`) is dry-run by default, fail-closed, and enforces strict
offline safety preconditions.

### Safety preconditions and storage invariants

1. **Quiescence**: Disable the Pi sender while preserving acquisition, heaters, local samples, and
   durable outbox buffering; then stop the app. Prove both states before generating the final token
   and keep writers stopped through migration and forward verification. The confirmation phrase is
   an attestation, not proof of quiescence.
2. **Absolute paths & strict modes**: Authority database parent directory must be mode `0700`, the
   database file and its sidecars (`-wal`, `-shm`) mode `0600`, with no symlinks.
   Run the operator as the authority data owner (UID/GID 10001 in the reference deployment) from the
   immutable release image. Do not run repository scripts as root from a user-writable checkout.
3. **Consistent SQLite backup**: Before mutation, the operator exclusively creates a mode-`0600`
   staging file in the mode-`0700` backup directory, fills it through the SQLite Backup API
   (`db.backup()`), verifies its V8 schema, integrity, and preflight token, then publishes it without
   overwrite. A surviving `.partial` file blocks retry for manual inspection. Sequential manual
   copies of live DB/WAL/SHM files are prohibited.
4. **Preflight token & drift prevention**: Preflight generates a canonical SHA-256 token over exact V8
   table counts, row roots, and schema fingerprints. Apply binds that token to the verified backup,
   then the migration's immediate transaction acquires the SQLite reserved write lock and re-verifies
   the live token before changing the schema. Any drift aborts the transaction immediately.
5. **No unresolved operations or staged generations**: Migration refuses databases with unresolved
   assignment operations (`phase IN ('requested','published','acknowledged','switched')`) or staged
   capture generations (`state='staged' AND purpose='capture'`).
6. **No private data in public reports**: Emitted JSON reports contain only table counts, 64-hex row roots,
   fingerprints, and verification tokens; no private paths, credentials, or raw care data are leaked.

### Migration procedure

#### Step 1: Disable Pi delivery and prove sender-off continuity

1. Set `SENSOR_OUTBOX_SENDER_ENABLED=0` in the protected Pi sensor-authority environment and restart
   the sensor daemon with the normal service manager.
2. Query `GET /api/sensors/operational-status` and require `sender_enabled: false`.
3. Prove acquisition is still advancing, heater execution remains healthy, local samples continue,
   and new telemetry is retained in the durable unsent outbox. Do not disable acquisition, heaters,
   or buffering.

#### Step 2: Stop app writers and prove quiescence

Stop the app container:

```bash
docker compose stop app
```

Require the container to be stopped, confirm no app authority writer remains, and recheck Pi
`sender_enabled: false`. From this point until forward verification completes, do not restart the
app or sender and do not run any other authority writer.

#### Step 3: Generate the final preflight token

Only after Step 2, run the operator in read-only dry-run mode against the offline authority database:

```bash
image_ref="ghcr.io/mv2sa/gaia-terrarium-tracker@sha256:<reviewed-digest>"
authority_host="<absolute-authority-host-directory>"
backup_host="<absolute-private-backup-host-directory>"
docker run --rm --network none --read-only --user 10001:10001 \
  --mount type=bind,src="$authority_host",dst=/data/sensor-authority \
  --mount type=bind,src="$backup_host",dst=/data/sensor-backups \
  --tmpfs /tmp:rw,noexec,nosuid,nodev,uid=10001,gid=10001,mode=0700 \
  "$image_ref" node scripts/migrate-sensor-authority-v9.js \
  --authority-db /data/sensor-authority/sensor-authority.db \
  --pretty
```

Verify the digest-pinned image is the reviewed Phase 2 release before running it. The two host
directories must already be owned by UID/GID 10001 with mode `0700`; the backup filename below must
not exist. Do not substitute a mutable tag or mount a source checkout into the maintenance container.

Require `status: "dry_run_success"` and `applied: false`; record the emitted
`preflight_sha256`. Preserve the final source DB/WAL/SHM hashes and modes as Gate 3 evidence. Keep
the writer-free window intact.

#### Step 4: Execute migration apply

Run the operator with the recorded preflight token, explicit private backup target, `--apply`, and the
exact offline confirmation phrase:

```bash
docker run --rm --network none --read-only --user 10001:10001 \
  --mount type=bind,src="$authority_host",dst=/data/sensor-authority \
  --mount type=bind,src="$backup_host",dst=/data/sensor-backups \
  --tmpfs /tmp:rw,noexec,nosuid,nodev,uid=10001,gid=10001,mode=0700 \
  "$image_ref" node scripts/migrate-sensor-authority-v9.js \
  --authority-db /data/sensor-authority/sensor-authority.db \
  --backup-file /data/sensor-backups/sensor-authority-v8-backup.db \
  --apply \
  --expected-preflight-sha256 <recorded-preflight-token> \
  --offline-confirmation=app-and-sensor-delivery-stopped \
  --pretty
```

The operator will:

1. Validate database permissions and backup destination path.
2. Create and verify the pre-migration V8 backup.
3. Enter the immediate migration transaction and recompute the preflight token under its reserved
   write lock to ensure zero drift.
4. Execute `createV9Objects`, seed deterministic logical series and memberships, set `user_version = 9`,
   and validate the complete V9 schema and immutability triggers.
5. Verify that all original V8 table row roots and counts remain identical after migration.
6. Commit the transaction and emit sanitized postflight evidence.

#### Step 5: Verify forward before restarting anything

1. Confirm the output reports `status: "applied_success"`, `applied: true`,
   `postflight.user_version: 9`, and `postflight.integrity_check: "ok"`.
2. Verify the created backup file exists with mode `0600`.
3. Run the independent forward verifier against the retained V8 backup and recorded token:

```bash
docker run --rm --network none --read-only --user 10001:10001 \
  --mount type=bind,src="$authority_host",dst=/data/sensor-authority \
  --mount type=bind,src="$backup_host",dst=/data/sensor-backups \
  --tmpfs /tmp:rw,noexec,nosuid,nodev,uid=10001,gid=10001,mode=0700 \
  "$image_ref" node scripts/migrate-sensor-authority-v9.js \
  --authority-db /data/sensor-authority/sensor-authority.db \
  --backup-file /data/sensor-backups/sensor-authority-v8-backup.db \
  --verify-forward \
  --expected-preflight-sha256 <recorded-preflight-token> \
  --pretty
```

Require `status: "forward_verified_success"`. If apply was interrupted after commit or its result is
uncertain, do not retry as though the database were V8; run this verifier to determine and prove the
committed V9 state.

#### Step 6: Start V9 fail-closed and retain the checkpoints

1. Set `SENSOR_AUTHORITY_RUNTIME_SCHEMA=v9`, `SENSOR_ASSIGNMENT_PUBLISH_ENABLED=0`, and
   `SENSOR_ASSIGNMENT_CONTROLS_ENABLED=0` in the protected app environment before restart.
2. Restart the app container:

```bash
docker compose up -d app
```

1. Keep the Pi sender off. Run the reviewed V9-controls-off operational audit and authenticated
   Dashboard, Trends, Settings, and read-projection parity checks. Require healthy V9 integrity/FKs,
   logical-series invariants, labeled Settings controls, and no mutation availability.

   ```bash
   npm run audit:sensor-operations -- \
     --container "<app-container>" \
     --authority-db /path/to/sensor-authority/sensor-authority.db \
     --pi-url "https://<pi-host>/" \
     --expected-schema v9 \
     --expect-v9-controls-off \
     --pretty
   ```

2. Only after Gate 3 evidence is reviewed may the Pi sender be re-enabled and its retained backlog
   drained. Publication and assignment controls remain off until the separate Owner go/no-go
   checkpoint; this runbook does not authorize either flag.

### Interruption, retry, and forward-only recovery

- **Definite pre-commit failure**: When the operator reports a failure before commit, SQLite rolls the
  migration transaction back. Prove the database is still exact V8 before retrying from Step 1; retain
  the verified backup. An exact token-bound retained backup is validated and reused on retry; it is
  never overwritten. Treat any surviving `.partial` as a manual-inspection block.
- **Commit-uncertain interruption**: A killed or disconnected process may have committed even when no
  success report was received. Never infer V8 from missing output. Inspect schema and run
  `--verify-forward` with the retained backup and token. Retry apply only after V8 is positively proven.
- **Already-V9 handling**: A dry-run returns `status: "already_v9"` without mutation. Apply against V9
  requires the retained backup and token and redirects to forward verification; it does not reseed or
  overwrite the backup.
- **Forward-only post-commit recovery**: Once `COMMIT` succeeds, the database is V9. Never restore a
  pre-upgrade V8 database, delete V9 logical series objects, or downgrade `user_version`, as this will
  break logical series identity tracking and cause new telemetry ingest to fail closed. Repair any
  post-migration configuration issues forward.

## 12. V9→V10 sensor authority migration operator

This section governs the production offline migration from schema V9 to V10. Schema V10 introduces
`purpose_version` (seeded to 1), immutable Purpose request and event ledgers
(`sensor_logical_purpose_requests`, `sensor_logical_purpose_events`), and companion import recovery
proofs (`sensor_logical_import_applications`), while preserving every existing V9 table's typed rows,
counts, and row roots (and the 9-column series root/count). The SQLite database file itself is expected
to change during migration.

The migration operator (`scripts/migrate-sensor-authority-v10.js`, backed by
`scripts/sensor-authority-migration-v10-lib.js`) is dry-run by default, fail-closed, and enforces strict
offline safety preconditions.

### Freeze trusted inputs and positive platform checks

Start with a private evidence directory (mode `0700`) and bind the exact, immutable release parameters:

- **Release image index digest**: `ghcr.io/mv2sa/gaia-terrarium-tracker@sha256:c08742e6ea5b6dce1d4812aac72e7141bfe4a293b47c99e2d85823fd10a48c3f`
- **Child architecture digests**: amd64 `sha256:4cbb722117b9651180768d0c93910240747d41de431f40fc2cce999966a6a05a`, arm64 `sha256:86cb34b226d15ca12bf16ab0249469c66ea152811e7a336098b7672b7f92c1a8`
- **Source revision**: `2f7f4b4161c913f1337c47c4ee473109da683ede` (`2f7f4b4`)
- **Authority data owner / container user**: UID/GID `10001:10001`
- **Docker network MTU**: `1280`

Perform positive, allowlisted container and platform checks before initiating maintenance. Never capture
the unrestricted container inspection JSON because it contains the complete environment:

```bash
umask 077
image_ref="ghcr.io/mv2sa/gaia-terrarium-tracker@sha256:c08742e6ea5b6dce1d4812aac72e7141bfe4a293b47c99e2d85823fd10a48c3f"
authority_host="<absolute-production-sensor-authority-directory>"
backup_host="<absolute-private-v10-migration-backup-directory>"
evidence_host="<absolute-private-v10-migration-evidence-directory>"
app_container="<production-app-container>"
pi_url="https://<pi-host>/"

test "$(realpath "$authority_host")" = "$authority_host"
test "$(realpath "$backup_host")" = "$backup_host"
test "$(realpath "$evidence_host")" = "$evidence_host"
test "$authority_host" != "$backup_host"
test ! -L "$authority_host"
test ! -L "$backup_host"
test ! -L "$evidence_host"
stat -c '%a %u %g %n' "$authority_host" "$backup_host" "$evidence_host" \
  "$authority_host/sensor-authority.db"

docker pull "$image_ref"
docker image inspect "$image_ref" \
  --format '{{.Config.User}} {{index .Config.Labels "org.opencontainers.image.version"}} {{index .Config.Labels "org.opencontainers.image.revision"}}'

docker compose -f docker-compose.yml -f docker-compose.internal.yml config \
  > "$evidence_host/compose-before.yaml"
sha256sum "$evidence_host/compose-before.yaml"
docker inspect "$app_container" \
  --format 'user={{.Config.User}} image={{.Config.Image}} status={{.State.Status}} health={{if .State.Health}}{{.State.Health.Status}}{{end}} restarts={{.RestartCount}}'
```

Assert:

1. The image inspection is exactly
   `10001:10001 2.1.29 2f7f4b4161c913f1337c47c4ee473109da683ede`.
2. The allowlisted container output reports the exact digest, user `10001:10001`, running/healthy, and
   zero restarts.
3. The private Compose render has the exact digest, user `10001:10001`, network MTU `1280`, and all ten
   expected persistent mounts. Each mount source is an absolute, non-symlink directory owned by
   UID/GID `10001:10001` with mode `0700`.
4. The authority and backup directories are distinct absolute roots with mode `0700`; the database and
   any `-wal`/`-shm` sidecars are mode `0600`, all owned by UID/GID `10001:10001`. No target backup or
   matching `.partial` exists.

### V10 safety preconditions and storage invariants

1. **Quiescence**: Disable the Pi sender while preserving acquisition, heaters, local samples, and
   durable outbox buffering; then stop the app container. Prove both states before generating the
   final token and keep writers stopped through migration and forward verification. The confirmation
   phrase (`app-and-sensor-delivery-stopped`) is an attestation, not proof of quiescence.
2. **Absolute paths & strict modes**: Authority database parent directory must be mode `0700`, the
   database file and its sidecars (`-wal`, `-shm`) mode `0600`, with no symlinks. Run the operator as
   the authority data owner (`--user 10001:10001`) from the immutable release image. Execute with
   `--network none`, `--read-only`, and a private tmpfs `--tmpfs /tmp:rw,noexec,nosuid,nodev,uid=10001,gid=10001,mode=0700`.
3. **Consistent SQLite backup**: Before mutation, the operator exclusively creates a mode-`0600`
   staging file in the mode-`0700` backup directory, fills it through the SQLite Backup API
   (`db.backup()`), verifies its V9 schema, integrity, and preflight token, then publishes it without
   overwrite. A surviving `.partial` file blocks retry for manual inspection. Sequential manual
   copies of live DB/WAL/SHM files are prohibited.
4. **Preflight token & drift prevention**: Preflight generates a canonical SHA-256 token over exact V9
   table counts, row roots, and schema fingerprints. Apply binds that token to the verified backup,
   then the migration's immediate transaction acquires the SQLite reserved write lock and re-verifies
   the live token before changing the schema. Any drift aborts the transaction immediately.
5. **No unresolved operations, staged generations, or staged logical series**: Migration refuses databases
   with unresolved assignment operations (`phase IN ('requested','published','acknowledged','switched')`),
   staged capture generations (`state='staged' AND purpose='capture'`), or staged logical series
   (`status='staged'`).
6. **No private data in public reports**: Emitted JSON reports contain only table counts, 64-hex row roots,
   fingerprints, and verification tokens; no private paths, credentials, or raw care data are leaked.

### V9-to-V10 migration procedure

#### Step 0: V9 baseline operational audit

Run the operational audit against the live running production V9 deployment before touching anything,
writing only sanitized output to the private evidence directory:

```bash
npm run audit:sensor-operations -- \
  --container "$app_container" \
  --authority-db "$authority_host/sensor-authority.db" \
  --pi-url "$pi_url" \
  --expected-schema v9 \
  --expect-phase-e \
  --pretty > "$evidence_host/v9-baseline-audit.json"
```

Require exit code `0`, empty findings, clean V9 schema fingerprint/integrity/FKs, exact eight-scope
Pi/server parity, fresh telemetry, and zero unresolved/staged operations. Record the baseline
unacknowledged outbox count on the Pi and canonical sensor event counts on the server.

#### Step 1: Protected production-shaped rehearsal

Execute a full rehearsal against a private copy of production V9 authority using the exact release image:

1. Create distinct private rehearsal authority and backup roots, both mode `0700`, owned by
   UID/GID `10001:10001`. Mount production authority read-only and those roots read-write, then invoke
   the reviewed SQLite Backup API directly from the exact release image. This command opens production
   read-only and emits only a token, hash, and aggregate preflight report; it never copies DB/WAL/SHM
   sequentially:

   ```bash
   rehearsal_auth_host="<absolute-private-rehearsal-authority-directory>"
   rehearsal_backup_host="<absolute-private-rehearsal-backup-directory>"
   test "$(realpath "$rehearsal_auth_host")" = "$rehearsal_auth_host"
   test "$(realpath "$rehearsal_backup_host")" = "$rehearsal_backup_host"
   test "$rehearsal_auth_host" != "$authority_host"
   test "$rehearsal_backup_host" != "$authority_host"
   test ! -e "$rehearsal_auth_host/sensor-authority.db"
   docker run --rm --network none --read-only --user 10001:10001 \
     --mount type=bind,src="$authority_host",dst=/source/sensor-authority,readonly \
     --mount type=bind,src="$rehearsal_auth_host",dst=/rehearsal/sensor-authority \
     --mount type=bind,src="$rehearsal_backup_host",dst=/rehearsal/backups \
     --tmpfs /tmp:rw,noexec,nosuid,nodev,uid=10001,gid=10001,mode=0700 \
     "$image_ref" node - /source/sensor-authority/sensor-authority.db \
       /rehearsal/sensor-authority/sensor-authority.db \
       > "$evidence_host/rehearsal-snapshot.json" <<'NODE'
   'use strict';
   const fs = require('fs');
   const path = require('path');
   const Database = require('better-sqlite3');
   const {
     inspectDatabasePath,
     computePreflightEvidence,
     createBackup
   } = require('./scripts/sensor-authority-migration-v10-lib');

   (async () => {
     const source = process.argv[2];
     const destination = process.argv[3];
     inspectDatabasePath(source, { fs, path });
     const db = new Database(source, { readonly: true, fileMustExist: true });
     try {
       const observed = computePreflightEvidence(db);
       const backup = await createBackup(db, destination, null, {
         fs,
         Database,
         path
       });
       process.stdout.write(`${JSON.stringify({
         status: 'snapshot_verified_success',
         source_preflight_sha256: observed.preflight_sha256,
         preflight_sha256: backup.preflight.preflight_sha256,
         report: backup.preflight.report,
         backup_sha256: backup.sha256,
         backup_verified: backup.verified
       })}\n`);
     } finally {
       db.close();
     }
   })().catch(error => {
     process.stderr.write(`${error.code || 'REHEARSAL_SNAPSHOT_FAILED'}\n`);
     process.exitCode = 1;
   });
   NODE
   chmod 0600 "$evidence_host/rehearsal-snapshot.json"
   ```

   A running source may advance between the initial observation and the coherent Backup API snapshot.
   Therefore the rehearsal token is always `backup.preflight.preflight_sha256`; never require it to
   equal `source_preflight_sha256` and never bind the backup to the earlier live observation. Require
   `snapshot_verified_success`, `backup_verified:true`, V9 schema/integrity/FKs, zero
   unresolved/staged/coordinator state, and lowercase 64-hex snapshot preflight and backup hashes.
2. Run dry-run against the rehearsal snapshot:

   ```bash
   r_ts="$(date -u +%Y%m%dT%H%M%SZ)"
   docker run --rm --network none --read-only --user 10001:10001 \
     --mount type=bind,src="$rehearsal_auth_host",dst=/data/sensor-authority \
     --mount type=bind,src="$rehearsal_backup_host",dst=/data/sensor-backups \
     --tmpfs /tmp:rw,noexec,nosuid,nodev,uid=10001,gid=10001,mode=0700 \
     "$image_ref" node scripts/migrate-sensor-authority-v10.js \
     --authority-db /data/sensor-authority/sensor-authority.db \
     --pretty > "$evidence_host/rehearsal-dryrun-$r_ts.json"
   ```

   Require `status: "dry_run_success"`, `applied: false`, and record `preflight_sha256`.

3. Execute rehearsal apply to a unique timestamped pre-apply backup:

   ```bash
   docker run --rm --network none --read-only --user 10001:10001 \
     --mount type=bind,src="$rehearsal_auth_host",dst=/data/sensor-authority \
     --mount type=bind,src="$rehearsal_backup_host",dst=/data/sensor-backups \
     --tmpfs /tmp:rw,noexec,nosuid,nodev,uid=10001,gid=10001,mode=0700 \
     "$image_ref" node scripts/migrate-sensor-authority-v10.js \
     --authority-db /data/sensor-authority/sensor-authority.db \
     --backup-file "/data/sensor-backups/sensor-authority-v9-rehearsal-backup-$r_ts.db" \
     --apply \
     --expected-preflight-sha256 "<rehearsal-preflight-token>" \
     --offline-confirmation=app-and-sensor-delivery-stopped \
     --pretty > "$evidence_host/rehearsal-apply-$r_ts.json"
   ```

   Require `status: "applied_success"`, `applied: true`, `postflight.user_version: 10`.

4. Execute forward verification on the rehearsal database:

   ```bash
   docker run --rm --network none --read-only --user 10001:10001 \
     --mount type=bind,src="$rehearsal_auth_host",dst=/data/sensor-authority \
     --mount type=bind,src="$rehearsal_backup_host",dst=/data/sensor-backups \
     --tmpfs /tmp:rw,noexec,nosuid,nodev,uid=10001,gid=10001,mode=0700 \
     "$image_ref" node scripts/migrate-sensor-authority-v10.js \
     --authority-db /data/sensor-authority/sensor-authority.db \
     --backup-file "/data/sensor-backups/sensor-authority-v9-rehearsal-backup-$r_ts.db" \
     --verify-forward \
     --expected-preflight-sha256 "<rehearsal-preflight-token>" \
     --pretty > "$evidence_host/rehearsal-forward-$r_ts.json"
   ```

   Require `status: "forward_verified_success"`.

5. Before app startup, create a sanitized private runtime fixture. It must contain a strict registry
   for the three production-shaped authority scopes, schema-v2 resident-less baselines for animal
   terrariums generated through `migrateLegacyOccupancy`, and a synthetic format-2 marker generated
   through `renderFormat2Marker`. These are disposable startup prerequisites, not copies of production
   care data. Retain their hashes with rehearsal evidence.
6. Start an isolated disposable test app container on a private MTU-1280 Docker network and
   non-production loopback port, mounting only the rehearsal authority and private disposable roots.
   Pre-create each mounted directory with mode `0700` and UID/GID `10001:10001`; never mount production
   authority, credentials, or the Docker socket:

   ```bash
   rehearsal_runtime_host="<absolute-private-rehearsal-runtime-directory>"
   rehearsal_container="gaia-v10-rehearsal-$r_ts"
   rehearsal_network="gaia-v10-rehearsal-$r_ts"
   rehearsal_port="33003"
   for name in notes profile demo timelapse public-timelapse evergreen replay export restore; do
     test -d "$rehearsal_runtime_host/$name"
   done
   docker network create --driver bridge \
     --opt com.docker.network.driver.mtu=1280 "$rehearsal_network"
   docker run -d --name "$rehearsal_container" --network "$rehearsal_network" \
     --read-only --user 10001:10001 \
     --tmpfs /tmp:rw,noexec,nosuid,nodev,uid=10001,gid=10001,mode=0700 \
     --health-cmd='node -e "require(\"http\").get(\"http://127.0.0.1:3003/api/version\",r=>process.exit(r.statusCode===200?0:1)).on(\"error\",()=>process.exit(1))"' \
     --health-interval=5s --health-timeout=3s --health-retries=12 \
     -p "127.0.0.1:$rehearsal_port:3003" \
     -e PORT=3003 -e LOCAL_AUTH_ENABLED=0 -e SENSOR_AUTHORITY_ENABLED=1 \
     -e SENSOR_AUTHORITY_DIR=/data/sensor-authority -e SENSOR_AUTHORITY_RUNTIME_SCHEMA=v10 \
     -e SENSOR_PURPOSE_EDIT_ENABLED=0 -e SENSOR_ASSIGNMENT_CONTROLS_ENABLED=0 \
     -e SENSOR_ASSIGNMENT_PUBLISH_ENABLED=0 -e SENSOR_HISTORY_SOURCE=server \
     -e NOTES_DIR=/data/notes -e RESIDENT_PROFILE_AUTHORITY_DIR=/data/resident-profile-authority \
     -e DEMO_NOTES_DIR=/data/demo-notes -e TIMELAPSE_DIR=/data/timelapse \
     -e PUBLIC_DIR=/app/public -e EVERGREEN_INSTALLATION_STATE_DIR=/data/evergreen-installation-state \
     -e BACKUP_EXPORT_STAGING_DIR=/data/backup-export-staging \
     -e BACKUP_RESTORE_STAGING_DIR=/data/backup-restore-staging \
     --mount type=bind,src="$rehearsal_auth_host",dst=/data/sensor-authority \
     --mount type=bind,src="$rehearsal_runtime_host/notes",dst=/data/notes \
     --mount type=bind,src="$rehearsal_runtime_host/profile",dst=/data/resident-profile-authority \
     --mount type=bind,src="$rehearsal_runtime_host/demo",dst=/data/demo-notes \
     --mount type=bind,src="$rehearsal_runtime_host/timelapse",dst=/data/timelapse \
     --mount type=bind,src="$rehearsal_runtime_host/public-timelapse",dst=/app/public/timelapse \
     --mount type=bind,src="$rehearsal_runtime_host/evergreen",dst=/data/evergreen-installation-state \
     --mount type=bind,src="$rehearsal_runtime_host/export",dst=/data/backup-export-staging \
     --mount type=bind,src="$rehearsal_runtime_host/restore",dst=/data/backup-restore-staging \
     "$image_ref"
   ```

   Require the isolated app to become healthy with zero restarts before read verification.
7. Assert exact sanitized results:
   - Map: 1 node / 8 probes.
   - Logical Series: 12 total (8 active / 4 retired), reservations 12, memberships 12.
   - Every logical series has `purpose_version: 1`; Purpose request/event/import ledgers are empty.
   - Browser reads: v1 parity and explicit v2 availability.
   - Response header `X-Sensor-Purpose-Edit: disabled`, no Purpose mutation control visible, and the
     Purpose endpoint remains fail-closed. Do not send a mutation request during rehearsal.
   - Zero mutation ledger rows, zero restarts, clean integrity/FKs.
   The eight active logical series render in Settings as read-only rows with visible Purpose values,
   no Manage or Edit Purpose controls, and no browser errors. A physical scan may return `503` because
   the isolated container intentionally has no Pi URL; this must not prevent the authority-backed rows
   from rendering.
8. Do not disable the real Pi sender for this non-mutating rehearsal. Running
   `--expect-v10-controls-off` against the isolated app and the live Pi must fail with only
   `V10_CONTROLS_OFF_NOT_READY` while `sender_enabled:true`; app, authority, Pi, parity, timestamps,
   MTU, Purpose ledgers, and exact Purpose versions must otherwise be clean. The same audit must pass
   during live Step 8 after sender-off has been positively proved.
9. Hash the snapshot, dry-run, apply, forward, v1/v2 response, and response-header evidence. Retain all
   files mode `0600`, then remove the disposable container and private network. Retain the private
   database artifacts until live migration completes.

#### Step 2: Disable Pi delivery and prove sender-off continuity

1. Atomically edit `/etc/terrarium-sensors/sensor-authority.env` to set `SENSOR_OUTBOX_SENDER_ENABLED=0`.
2. Preserve and SHA-256 hash a mode-`0600` backup of the pre-change environment file.
3. Restart **BOTH** `sensor-daemon.service` AND `sensor-api.service`:

   ```bash
   sudo systemctl restart sensor-daemon.service sensor-api.service
   ```

4. Query `GET /api/sensors/operational-status` and require `sender_enabled: false`.
5. Prove acquisition/heater/outbox/config continuity:
   - Sample acquisition continues advancing monotonically.
   - Heater execution remains healthy and safe.
   - Local sample logging continues into SQLite.
   - Unsent outbox retains new readings in `unsent` state.
   - Config source reports `server`.
   - Record the observed unacknowledged outbox count as the baseline floor.

#### Step 3: Stop app writers and prove quiescence

1. Stop the app container:

   ```bash
   docker compose stop app
   ```

2. Confirm the container is stopped and prove no other read-write mounts or processes exist that could
   touch `sensor-authority.db` or its parent directory.
3. Run a read-only SQLite inspection against `sensor-authority.db` to assert zero in-flight mutation:
   - `SELECT COUNT(*) FROM sensor_writer_coordinator;` -> `0`
   - `SELECT COUNT(*) FROM sensor_assignment_operations WHERE phase IN ('requested','published','acknowledged','switched');` -> `0`
   - `SELECT COUNT(*) FROM sensor_generations WHERE state='staged' AND purpose='capture';` -> `0`
   - `SELECT COUNT(*) FROM sensor_logical_series WHERE status='staged';` -> `0`
4. Re-verify Pi `sender_enabled: false`. From this point until forward verification completes, keep the
   writer-free window intact.

#### Step 4: Generate the final preflight token

Run the operator in read-only dry-run mode against the offline production authority database, redirecting
the output to a private evidence file:

```bash
image_ref="ghcr.io/mv2sa/gaia-terrarium-tracker@sha256:c08742e6ea5b6dce1d4812aac72e7141bfe4a293b47c99e2d85823fd10a48c3f"
authority_host="<absolute-authority-host-directory>"
backup_host="<absolute-private-backup-host-directory>"
ts="$(date -u +%Y%m%dT%H%M%SZ)"
docker run --rm --network none --read-only --user 10001:10001 \
  --mount type=bind,src="$authority_host",dst=/data/sensor-authority \
  --mount type=bind,src="$backup_host",dst=/data/sensor-backups \
  --tmpfs /tmp:rw,noexec,nosuid,nodev,uid=10001,gid=10001,mode=0700 \
  "$image_ref" node scripts/migrate-sensor-authority-v10.js \
  --authority-db /data/sensor-authority/sensor-authority.db \
  --pretty > "$evidence_host/v10-live-dry-run-$ts.json"
```

Verify `status: "dry_run_success"`, `applied: false`, and record the emitted `preflight_sha256`.
Record the SHA-256 hashes and modes (`0600`) of the source DB/WAL/SHM files.

#### Step 5: Execute migration apply

Run the operator with the recorded preflight token, a unique UTC nonexistent backup target, `--apply`,
and the exact offline confirmation phrase:

```bash
docker run --rm --network none --read-only --user 10001:10001 \
  --mount type=bind,src="$authority_host",dst=/data/sensor-authority \
  --mount type=bind,src="$backup_host",dst=/data/sensor-backups \
  --tmpfs /tmp:rw,noexec,nosuid,nodev,uid=10001,gid=10001,mode=0700 \
  "$image_ref" node scripts/migrate-sensor-authority-v10.js \
  --authority-db /data/sensor-authority/sensor-authority.db \
  --backup-file "/data/sensor-backups/sensor-authority-v9-backup-$ts.db" \
  --apply \
  --expected-preflight-sha256 "<recorded-preflight-token>" \
  --offline-confirmation=app-and-sensor-delivery-stopped \
  --pretty > "$evidence_host/v10-live-apply-$ts.json"
```

The operator will:

1. Validate database permissions and backup destination path.
2. Exclusively create a `.partial` staging backup via the SQLite Backup API (`db.backup()`), verify
   its V9 schema, integrity, and preflight token, link to the backup path, fsync, and unlink the partial file.
3. Enter the immediate migration transaction and recompute the preflight token under its reserved write
   lock to ensure zero drift.
4. Execute `createV10Objects`/`migrateV9ToV10`, add the `purpose_version` column seeded to 1, create
   the immutable `sensor_logical_purpose_requests`, `sensor_logical_purpose_events`, and
   `sensor_logical_import_applications` tables, update triggers, set `user_version = 10`, and validate
   the complete V10 schema and immutability triggers.
5. Verify that all original V9 table row roots and counts (and the 9-column series row root and count)
   remain identical after migration.
6. Commit the transaction and emit sanitized postflight evidence.

Require `status: "applied_success"`, `applied: true`, `postflight.user_version: 10`, and
`postflight.integrity_check: "ok"`.

#### Step 6: Verify forward before restarting anything

Run the independent forward verifier against the retained V9 backup and recorded token:

```bash
docker run --rm --network none --read-only --user 10001:10001 \
  --mount type=bind,src="$authority_host",dst=/data/sensor-authority \
  --mount type=bind,src="$backup_host",dst=/data/sensor-backups \
  --tmpfs /tmp:rw,noexec,nosuid,nodev,uid=10001,gid=10001,mode=0700 \
  "$image_ref" node scripts/migrate-sensor-authority-v10.js \
  --authority-db /data/sensor-authority/sensor-authority.db \
  --backup-file "/data/sensor-backups/sensor-authority-v9-backup-$ts.db" \
  --verify-forward \
  --expected-preflight-sha256 "<recorded-preflight-token>" \
  --pretty > "$evidence_host/v10-live-forward-$ts.json"
```

Require `status: "forward_verified_success"`. Verify the created backup file exists with mode `0600`.

#### Step 7: Start V10 fail-closed with Purpose editing disabled

1. Atomically preserve and SHA-256 hash a mode-`0600` backup of the pre-change app `.env`.
2. In `.env`, set:

   ```dotenv
   SENSOR_AUTHORITY_RUNTIME_SCHEMA=v10
   SENSOR_PURPOSE_EDIT_ENABLED=0
   SENSOR_ASSIGNMENT_PUBLISH_ENABLED=0
   SENSOR_ASSIGNMENT_CONTROLS_ENABLED=0
   SENSOR_HISTORY_SOURCE=server
   ```

3. Force recreate the app container:

   ```bash
   docker compose up -d --force-recreate app
   ```

4. Prove the rendered configuration: image digest `sha256:c08742e6ea5b6dce1d4812aac72e7141bfe4a293b47c99e2d85823fd10a48c3f`,
   user `10001:10001`, MTU `1280`, 10 persistent mounts, `SENSOR_PURPOSE_EDIT_ENABLED=0`.

#### Step 8: Startup gate assertions (Controls-off audit & read verification)

1. Keep the Pi sender off. Run the operational audit against V10 with migration controls off:

   ```bash
   npm run audit:sensor-operations -- \
     --container "$app_container" \
     --authority-db "$authority_host/sensor-authority.db" \
     --pi-url "$pi_url" \
     --expected-schema v10 \
     --expect-v10-controls-off \
     --pretty > "$evidence_host/v10-off-startup-audit.json"
   ```

2. Assert complete executable checks:
   - App status `ok`, container running, health `healthy`, restart count `0`.
   - Authority status `ok`, user_version `10`, fingerprint valid, integrity `ok`, foreign_keys `ok`.
   - Logical series: 12 total (8 active, 4 retired), reservations 12, memberships 12, zero unresolved.
   - Purpose authority: requests 0, events 0, import applications 0, series advanced 0, and series not
     at Purpose version 1 equals 0.
   - Pi status `ok`: config_source `server`, config_sync_enabled `true`, sender_enabled `false`, fresh telemetry.
   - Parity `ok`, match `true`. Docker MTU `ok` (`1280`).
   - Overall status `ok`, findings empty.
3. Verify `/api/version` reports 2.1.29, revision `2f7f4b4`, healthy with zero container restarts.
4. Perform authenticated Dashboard, Trends, and Settings checks:
   - All sensor Manage rows render cleanly with glass cards, chevrons, and technical details.
   - Purpose values are visible.
   - Purpose editing is disabled (`SENSOR_PURPOSE_EDIT_ENABLED=0`), no Purpose mutation control is
     visible, and the endpoint remains fail-closed. Do not send a mutation request.
   - Read projection parity is clean across all eight scopes.

#### Step 9: Restore Pi delivery and drain backlog

1. In `/etc/terrarium-sensors/sensor-authority.env`, set `SENSOR_OUTBOX_SENDER_ENABLED=1`.
2. Restart **BOTH** `sensor-daemon.service` AND `sensor-api.service`:

   ```bash
   sudo systemctl restart sensor-daemon.service sensor-api.service
   ```

3. Observe the Pi delivery backlog drain from the accumulated count down to the observed pre-rehearsal
   baseline floor.
4. Verify canonical V10 events advance without error and confirm zero terminal faults.

#### Step 10: Serial publication and assignment controls restoration

1. Restore publication first:
   - Set `SENSOR_ASSIGNMENT_PUBLISH_ENABLED=1` (`SENSOR_ASSIGNMENT_CONTROLS_ENABLED=0`).
   - Force recreate: `docker compose up -d --force-recreate app`.
   - Run operational audit and verify.
2. Restore assignment controls:
   - Set `SENSOR_ASSIGNMENT_CONTROLS_ENABLED=1`.
   - Force recreate: `docker compose up -d --force-recreate app`.
   - Run operational audit with `--expected-schema v10 --expect-phase-e`.
   - Verify controls-on Settings interface.

#### Step 11: Owner-authorized Purpose activation

Purpose editing remains disabled (`SENSOR_PURPOSE_EDIT_ENABLED=0`) throughout migration, rehearsal,
startup, restorations, and final V10-off audit. Owner authorization has **already been granted** for
activating Purpose editing once the V10-off operational baseline is fully verified and stable.

To complete the authorized activation:

1. Set `SENSOR_PURPOSE_EDIT_ENABLED=1` in the app `.env`.
2. Force recreate the app container:

   ```bash
   docker compose up -d --force-recreate app
   ```

3. Run the operational audit and verify headers report `X-Sensor-Purpose-Edit: enabled`.
4. Verify in the browser that Manage -> Edit purpose is active and functional.

### Interruption, retry, and forward-only recovery boundaries

- **Before-apply / pre-commit failure**: When the operator reports a failure before commit, SQLite rolls
  the migration transaction back automatically. Prove the database is still exact V9 before retrying from
  Step 4; retain the verified backup. An exact token-bound retained backup is validated and reused on retry;
  it is never overwritten.
- **Surviving partial backup**: A surviving `.partial` file indicates interrupted backup creation. It blocks
  apply retry to prevent unsafe backup reuse; require manual operator inspection and removal before generating
  a fresh timestamped backup.
- **Commit-uncertain interruption**: A killed or disconnected process may have committed even when no success
  report was received. Never infer V9 from missing output. Inspect schema and run `--verify-forward` with the
  retained backup and token. If forward-verified, proceed to Step 7 (V10 startup). If still V9, diagnose and
  retry apply.
- **Post-commit / post-V10 boundary**: Once `COMMIT` succeeds, the database is V10. Never restore a
  pre-upgrade V9 database, delete V10 logical purpose objects, or downgrade `user_version`, as this will
  break logical series identity tracking and purpose versioning, causing new telemetry ingest to fail closed.
- **Once-writer-starts forward-only boundary**: Once any V10 authority writer (app or sender) starts
  against the V10 database, recovery is strictly forward-only. Repair any post-migration configuration
  issues forward. Never restore an older database or downgrade schema under any circumstances.

## 13. Reviewed private-copy rehearsal (BW-07 PR6a / Gate6b)

The candidate implements the capture and rehearsal tools below. The retired placeholder procedure
is preserved in the project tracker as a **non-operational historical draft**, not executable guidance.
An isolated synthetic replay reaches READY; the production-shaped private-copy drill stops at
`materialized`. Neither authorizes production restoration/activation, live Pi rollout, credentials,
hardware actuation, deletion, retention or garbage collection.

### Preconditions and ownership

- Use the reviewed candidate code and existing pinned dependencies. A deployed older image may not
  contain the new guards; do not substitute a bare `db.backup()` for the reviewed capture utility.
- An operator must arrange a canonical, existing `0700` scratch parent owned by the executing runtime
  UID/GID (currently `10001:10001` in the app). `mkdir` as the host user does not establish runtime
  ownership. Stop if ownership, permissions, aliases or separation cannot be verified; do not change
  arbitrary ancestors or auto-provision a production recovery directory.
- The live authority is opened read-only. Capture may take normal SQLite read locks but must acquire
  no live application-maintenance hold, change no domain rows, copy no WAL/SHM files and contact no Pi.
- Keep source, notes/auth/media and scratch roots separate. Mount the source read-only when running
  an isolated container; disable its network. Code and dependencies must remain read-only.
- Completed artifacts are private evidence (`0700` directories / `0600` files), not retention targets.
  Never commit them or print paths, payloads, credentials or raw care records.
- The optional `docker-compose.sensor-recovery.yml` overlay mounts `/data/sensor-recovery` in **app**,
  requires an explicit existing host directory, and does not activate authority. It is not required
  for a separate scratch drill and is not a maintenance-container provisioning instruction.

### Capture through the reviewed Backup API utility

Run the following from the reviewed repository root, as the runtime UID, with an operator-reviewed
private JSON protected-roots descriptor. All paths are explicit inputs; no live credential is accepted.
The descriptor uses `authorityDir`, `notesDir`, `authDir` and `mediaDir`, matching the actual deployment.

```bash
node - "<authority-db>" "<existing-private-scratch-parent>" "<protected-roots-json>" <<'NODE'
'use strict';
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { capturePrivateCopy } = require('./tools/gate6b/capture_private_copy');
(async () => {
  const [sourcePath, scratchParent, protectedFile] = process.argv.slice(2);
  const protectedRoots = JSON.parse(fs.readFileSync(protectedFile, 'utf8'));
  const result = await capturePrivateCopy({ sourcePath, scratchParent, protectedRoots, Database, fs });
  const location = { scratch: path.dirname(result.databasePath), sourcePath: result.databasePath,
    sourceSha256: result.sha256, counts: result.counts };
  fs.writeFileSync(path.join(scratchParent, 'private-copy-location.json'), JSON.stringify(location),
    { flag: 'wx', mode: 0o600 });
  process.stdout.write(JSON.stringify({ counts: result.counts, sha256: result.sha256 }));
})().catch(error => { process.stderr.write(error.code || 'CAPTURE_FAILED'); process.exitCode = 1; });
NODE
```

Capture requires **zero coordinator rows** and no unresolved assignment or staged generation/series
in the first copy. Export later acquires its own held G2 coordinator **only on a new scratch working
copy**, preserves that exact row in its snapshot, and omits it solely in the logical projection.

### Export, restore and independently verify the private copy

Supply a separate operator-reviewed `0600` context JSON with the full registered terrarium-ID list
and the actual app version: `{"terrariums":["example"],"appVersion":"1.2.3"}` is a shape example,
not a production registry. Run as the UID owning the private copy and scratch parent:

```bash
node tools/gate6b/rehearse_private_copy.js \
  --location "<private-copy-location.json>" \
  --context "<full-registry-context.json>" \
  --report "<new-private-report.json>"
```

The runner retains the original copy unchanged, creates a separate Backup API working copy,
performs real G2 snapshot/export, checks repeat-export determinism, restores DLA, runs the independent
verifier, materializes scratch-only R1, and checks physical/revision/exclusion parity and integrity/FKs.
Its report contains counts and hashes, not source paths or payloads. The programmatic API returns
internal artifact paths for the operator; do not serialize that return object wholesale.

A separate verifier rerun uses the **archive directory**, not a ZIP, and the retained source:

```bash
python3 -I -B tools/gate6b/verify_dla.py \
  --source "<retained-source.sqlite>" \
  --archive "<retained-archive-directory>" \
  --dla "<restored-dla.sqlite>" --json
```

There is no `--expect-dormant` flag. Class C hashes remain unverified opaque references, never proof
of historical signer authenticity. The CLI validates roots/counts/types and never activates R1.
The real daemon-loop test uses synthetic I2C/SHT31 adapters during recovery apply and delayed replay;
it is software-safety evidence, not physical Pi qualification. Standalone replay-launcher use is
separately opt-in and must bind the persisted Owner endpoint/confirmation; no production rollout is
implied by its inclusion in the candidate.

### Standalone isolated replay launcher

The Owner authorized `scripts/sensor-recovery-serve.js` for existing isolated R1 databases.
It does not create, materialize or activate a database and is not mounted in the production app.
The endpoint must be the literal-loopback HTTP endpoint already pinned by Owner input; the requested
host/port must match it. Use private runtime-owned R1/auth paths and the complete protected-roots JSON.

```bash
# Default: inspect the verified existing runtime read-only; no socket starts.
node scripts/sensor-recovery-serve.js \
  --r1-db "<absolute-private-r1-db>" --auth-dir "<absolute-private-auth-dir>" \
  --protected-roots '<reviewed-protected-roots-JSON>' \
  --isolated-loopback --host 127.0.0.1 --port "<Owner-pinned-port>"

# Explicit isolated serving, not activation: confirmation comes from verified persisted provenance.
node scripts/sensor-recovery-serve.js \
  --r1-db "<absolute-private-r1-db>" --auth-dir "<absolute-private-auth-dir>" \
  --protected-roots '<reviewed-protected-roots-JSON>' \
  --isolated-loopback --host 127.0.0.1 --port "<Owner-pinned-port>" \
  --apply --confirm='<recovery-id>:<DLA-root-SHA256>:<archive-SHA256>'
```

There is no wildcard/remote bind, credential argument or automatic activation. Replay requires the
verified activated allowance and normal readiness still returns 503 until every READY proof holds.
SIGINT/SIGTERM closes the listener and database; it does not delete recovery data. IPv6 literal
loopback validation is tested, while the integration listener proof uses IPv4.
