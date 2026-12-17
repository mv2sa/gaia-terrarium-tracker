---
project: "Babylon"
description: "Local smart-outlet automation, schedule synchronization, and hardware qualification."
status: active
availability: "optional"
availability_note: "Smart Plug Sync is a default-off, bulb-only Shelly pilot; physical qualification and the four-load release remain outstanding."
current: "BA-02 safety audit remediation: guarded disarm, clock and timer checks, trigger admission, protected evidence and recovery guidance. Simulation only."
next: "Keep physical BA-02 on hold pending review and separate authorization for an isolated Shelly Plug US Gen4 test bulb. No enclosure activation."
updated: "2026-12-16"
---

# Project Babylon — Local Smart-Outlet Automation and Hardware Qualification

## Smart Plug Sync pilot (2026-11-27)

The Owner selected the Shelly Plug US Gen4 Black (`S4PL-00116US`, EAN `3800238072100`) as
the BA-01 bench candidate. The same exact reported model is the admitted model, not the entire
Shelly Gen4 product line. One isolated test bulb shadows one saved fan timing. The Owner chose
device-resident schedules so the last fully verified pair can run when Gaia is offline. The fan
is neither sensed nor controlled. [Smart Plug Sync](../features/smart-plug-sync.md) is the user-facing
name and owns the product, safety and operating contract.

| Step | Scope and evidence |
| --- | --- |
| BA-01 pilot selection | Exact model selected from the matrix. Purchasing and live configuration are not part of this source change. |
| BA-02 pilot qualification | Physical hardware remains unqualified. A separate authorized isolated bulb test must verify exact firmware, time and reboot behavior, outage autonomy, schedule edits and verified disarm. |
| BA-03 source pilot | Default-off flag, protected local registration, one explicit timing link, local schedule readback, automatic backed-by-save reconciliation and a truthful pending stop. Simulated evidence only. |
| BA-04 and four-load delivery | Unchanged: no general availability, heat, misting or physical ventilation admitted by this pilot. |

This is a narrow exception to the earlier *source* hold for the bulb-only controller and reviewed
delivery. It does not lift the procurement, physical bench, live configuration (except the
2026-12-05 Owner-approved direct App Settings host admission below), release activation,
or deployment holds without separate authority. The four-load initial **product release** contract
below is unchanged. The earlier execution brief is preserved as the pre-pilot record.

Focused source evidence includes 160 backend cases across the Shelly, timing, authorization,
restore and server-wiring boundaries and 75 frontend cases. In the composed HTTP test, an offline
edit preserves the previous device jobs until reconciliation; a stop preserves the binding until
owned jobs are gone and the isolated relay is confirmed off. The protected state is excluded from
backup and restore. Chromium captures cover desktop, phone, and enlarged text using synthetic
data. These checks are not a full CI receipt or any evidence of real firmware behavior.

### BA-02 safety audit remediation (2026-12-16)

- H1–H9: preserve OFF protection, quarantine uncertain cleanup, validate identity and electrical
  readback, veto diagnostic writes, require real elapsed schedule edges, and gate every subsequent
  activation and physical prompt. Repeated cancellation remains handled through cleanup.
- M1–M11: verify timers, bound dispatch, enforce water cooldowns, clear obsolete auto-ON pauses,
  guard both edges, match recorded sensor identity, fence probes, reject contradictory state,
  protect credentials and allow independent stops.
- L1–L3: show physical-isolation guidance, explain hybrid precedence at pairing and distinguish
  unexecuted canaries. Regression evidence is synthetic (Jest, Vitest and browser fixtures).
  No physical hardware, deployment, release, or live enclosure operation is approved by this work.
- Review follow-up: simulate lost ON replies with missing scratch state, missing power and
  changed automatic restart settings through service-first cleanup. Guard hybrid OFF corrections
  at dispatch, drain successive urgent stops and skip negative probes on failed actuation.
  Desktop and mobile pairing and isolation messages were reviewed and approved.
- PR #79 follow-up: exercise protective OFF on unsafe activation, independent cleanup of known
  ON jobs, NTP recovery after cold-boot failures, periodic stop retries, explicit cooldown refusal,
  IPv6 scrubbing, physical prompt expiry and protected-state byte limits with synthetic fixtures.

### BA-02 operator-assisted isolated-bulb bench qualification harness (2026-12-15)

Delivered the turnkey operator CLI (`tools/babylon/ba02-bench-harness/cli.js`) and modular check
runners to execute the BA-02 isolated-bulb Shelly Plug US Gen4 (`S4PL-00116US`) bench
qualification checklist directly against Gaia's production `lib/smart-plug-sync/` client,
reconciler, override, telemetry, audit-log, and `createSmartPlugSyncService` modules (see
[BA-02 Bench Qualification Harness](../features/babylon-ba02-bench-harness.md)):

- **Safety-first CLI boundary:** Defaults to `--dry-run` (prints the 9-check plan and safety
  checklist with zero network traffic). Live execution requires `--apply
  --confirm-isolated-test-bulb`, an RFC1918 private IPv4 `--host`, a private mode `0700`
  `--output-dir`, and local credentials strictly via `SHELLY_BENCH_PASSWORD`, `--password-stdin`,
  or hidden TTY prompt (all CLI password flags are refused without echoing values).
- **Complete 9-check bench coverage and guaranteed `finally` disarm:** Exercises identity/safety
  preflight and firmware capture, single-cycle and multi-cycle schedule sync with wire-level edit
  cutover ordering proof (old ON disabled and relay OFF before new ON enabled), Gaia-offline
  autonomy checkpoint, cold-boot `time: null` fail-closed inhibition, overnight and DST transition
  screening, bounded `toggle_after` manual override cancel/expiry/physical-shutoff detection,
  electrical telemetry and mode `0600` audit redaction, offline-stop to reconnect verified disarm,
  and negative wrong-device/wrong-auth refusal with zero actuation. A guaranteed `finally` handler
  disarms session-created `gaia*` jobs (preserving disabled foreign jobs) and deletes temporary
  scratch storage so no credentials persist on disk.
- **Redacted tracker-ready evidence:** Emits mode `0600` `ba02-qualification-report.json` and
  `ba02-qualification-report.md` recording only model, firmware, regional listing input, expected
  vs observed results, and verdict while scrubbing IPv4/IPv6 addresses, MAC addresses, serial
  numbers, Shelly device IDs, local paths, Digest headers, and passwords with a fail-closed canary
  leak check.
- **Unchanged holds (simulated evidence only):** Automated Jest suites
  (`tests/babylon-ba02-bench-harness*.test.js`) run strictly against deterministic local loopback
  (`127.0.0.1`) mock Shelly Gen4 HTTP servers. Physical BA-02 qualification has **not** yet been
  run; `bulbOnly: true`, Local Auth Owner-only gating, the four-load release hold, and live
  enclosure actuation holds remain fully in force.

### Operational audit logging, live electrical telemetry, and bounded manual override (2026-12-14)

By explicit Owner decision on top of Gaia 3.23.0 (`d6429ec`), the Smart Plug Sync source pilot adds
three operational-trust and observability capabilities in one cohesive delivery while preserving
frozen `lib/authorization.js` (`BW-C20-BABYLON-SOURCE-01`) and zero dependency changes:

- **Durable operational audit and fault log (Owner-only, backup-excluded):** Installation-local
  `0600` NDJSON log at `NOTES_DIR/auth/smart-plug-sync-audit.jsonl` (rotated to `.1` under a hard
  `4 MiB` disk cap across two `2 MiB` segments) recording plug lifecycle, schedule cutovers,
  sensor trigger evaluations/activations/inhibitions, manual overrides, stop/disarm verifications,
  electrical faults, relay anomalies, RPC/auth/identity errors, and `Needs attention` /
  `unknown-mutation` transitions. Dedicated non-blocking locking, fail-safe `ENOSPC` handling
  (never blocking **Stop sync** or **Cancel override**), 15-minute steady-state fault coalescing,
  strict allowlist serialization, and multi-layer secret redaction prevent credential, IPv4, MAC,
  device ID, or Digest header leakage. Owners inspect filtered events in **Settings → Setup &
  Hardware → Smart Plug Sync** (`GET /api/smart-plug-sync/audit`) and export via
  `GET /api/smart-plug-sync/audit/download` (`mode=sanitized` default anonymizes plug names,
  enclosure IDs, actor IDs, and sensor labels; `mode=local` retains local labels without secrets).
- **Read-only live power/load telemetry and plug-health observability:** Extracts Shelly Gen4
  `Switch.GetStatus` electrical metering (`apower`, `aenergy.total`, `voltage`, `current`, `pf`,
  `freq`, plug internal `temperature.tC`, and `errors[]` flags) directly from `connect()` and
  5-second worker readbacks into an in-memory per-plug health cache (zero extra RPCs for linked
  plugs, zero 5-second SD-card fsyncs; transitions write to the audit log), plus Owner-triggered
  read-only `POST /api/smart-plug-sync/plugs/probe`. Explicitly framed as plug electrical readback
  rather than proof of enclosure equipment health or habitat conditions.
- **Bounded auto-expiring manual override (resolves Open Decision #2 in source, pending BA-02):**
  Owner-only `POST` / `DELETE /api/smart-plug-sync/override` with mandatory finite expiration
  (`300s` max ON for mister/fogger, `600s` max ON for pump, `3600s` max for non-water loads and
  `steady` ON pauses), 95-second schedule-edge guard without mutating on-device schedules, and dual
  software + Shelly `Switch.Set` `toggle_after` enforcement (always armed for Override ON; armed
  for Override OFF strictly when post-expiry state is provably ON, never on triggers or OFF
  windows). Persists `binding.override` and `binding.journal.activeOverride` in the `v4` protected
  store (lossless `v1`/`v2`/`v3` to `v4` upgrade on read, fail-closed rollback to 3.23.0). Active
  Shelly electrical faults block Override ON; **Stop sync**, `Needs attention`, and linked baseline
  edits preempt overrides; physical button shutoffs cancel active overrides without re-energizing.
- **Unchanged holds:** Physical BA-02 Shelly firmware bench qualification, `bulbOnly: true` pilot
  boundary, Local Auth Owner-only gate, four-load general release, and live-enclosure actuation
  and deployment holds remain in force.

Source verification on Gaia 3.23.0 (`d6429ec`): the Owner approved the desktop, mobile, enlarged
text, and style-guide previews. Forced `npm run ci:all` passed all 44 blocking commands on
`linux-hellblazer` (run `fc58633c`, 31m 55s wall time, within Roadrunner II's 31m 47s to 32m 24s
development-host range). The preceding run failed in an existing test-fixture race and passed on
retry with the same candidate. This receipt covers `d6429ec`; the rebase onto BW-C19 requires
its own full gate. All device evidence is simulated.

PR review follow-up: preserve the physical-interruption fence across saved trigger and schedule
edits; apply the configured water-load cooldown to cancelled and expired ON overrides, including
pumps. Refresh inventory read ages without replacing probe or Cancel controls, and report last
seen only after a successful readback. The exact review-fix candidate on `ce5710e` passed all
44 blocking commands on `linux-hellblazer` (run `608a2ee6`, 32m 16s wall time). Publication of
that update was not verified. The successor includes the same Babylon behavior on the current
Keeper AI base and requires fresh source acceptance and independent review.

The successor on `f7ac16b` passed all 44 blocking commands in forced `npm run ci:all` on
`linux-hellblazer` (run `d539a17f`, 32m 00.76s wall time). The independent security reviewer
approved that candidate. Its recovery plan expired before use. The original push outcome remains
unproven; the successor was never published on that base.

Replacement PR #61 review follow-up: require verified disarm before a load-type change; preserve
a physical shutoff observed while a save or cancel is in flight. Audit electrical transitions
from every plug readback and failed override monitoring. Preserve stale and attention guidance,
audit paging focus, and the saved temperature unit.

Replacement PR #62 review follow-up: apply credential redaction across audit writers and reads;
record the end of a running trigger when an override replaces it. Report failed device RPCs and
deferred stop reasons, retain overdue overrides as unverified, and keep keyboard focus as override
controls change.

The next review follow-up retains potentially applied overrides through cancellation until fresh
readback, so an earlier physical shutoff still blocks resume. Pending monitoring no longer claims
verification. Repeated reconciliation failures coalesce across partial meter successes; failed
audit appends remain retryable and rotated-out cursors stop pagination.

Resume now retains its override record and timer ownership through reconciliation failures. A fresh
readback can still veto resume after a physical shutoff, and only verified saved state retires the
record.

Audit follow-up: distinguish local release from verified relay OFF, retry electrical fault history
after transient storage failures, record trigger release at an applied override, and show failed or
refused operations truthfully. Ending pagination returns focus to Refresh.

### Multi-target equipment schedule toggles and setup cleanup (2026-12-07)

By explicit Owner decision, Smart Plug Sync now provides one single toggle per equipment schedule
subsection in **Settings → Environmental Setup** (**Main Lights**, **UVB Lights**, **Fogger**,
**Rain / Mister**, and **Ventilation**) rather than per-row fan timing cards, and removes the
unneeded Matter QR code note from the Setup & Hardware setup guide and `/style-guide`.

- **Whole-schedule multi-interval sync & multi-binding (`v2` protected state):** Each toggle links
  one registered Shelly Plug US Gen4 to all saved daily `HH:MM` cycles in that table (1–10 disjoint
  intervals = 2–20 on-device Shelly jobs), with concurrent multi-binding across targets/enclosures
  (strict 1-to-1 plug-to-target exclusivity, available-plug picker filtering, immutable `bindingId`
  compare-and-swap on stop, and per-plug device locking so a slow plug never blocks recording a stop
  for another plug). Real-instant DST edge checks guard every ON enable and relay correction.
- **Upgrade inhibition & baseline parity:** Existing `v1` protected state upgrades cleanly on read;
  any active legacy single-row fan binding stays inhibited (`Needs attention` / `legacy-binding`,
  zero unsolicited expansion onto sibling rows) while preserving unrelated enclosure saves and full
  verified disarm on **Stop sync**. Nullable baseline saves guard the exact persisted authority
  object, keeping `lib/authorization.js` and `BW-C20-BABYLON-SOURCE-01` unchanged.
- **Unchanged holds:** This source update keeps the isolated test-bulb pilot boundary
  (`bulbOnly: true`, daily `HH:MM` schedules only — seconds-level misting pulses and humidity
  thresholds remain out of scope), Local Auth Owner-only gate, and physical BA-02 bench
  qualification, general release, and deployment holds intact.

### Direct App Settings plug registration and removal (2026-12-05)

By explicit Owner decision, authenticated Owners can now add and remove Shelly Plug US Gen4 bench
plugs directly from **Settings → Setup & Hardware → Smart Plug Sync** without pre-configuring
`SMART_PLUG_SYNC_BENCH_HOSTS` on the Gaia server (superseding the earlier bench-host env
prerequisite for the isolated-bulb pilot while keeping procurement, physical BA-02 bench
qualification, general availability, four-load, and deployment holds in force). When unset or
blank, Gaia admits Owner-entered RFC1918 private IPv4 addresses directly while still verifying
exact `S4PL-00116US` Gen4 identity, `auth_en: true`, matching `auth_domain`, and a valid SHA-256
Digest challenge before sending any password digest; when set, `SMART_PLUG_SYNC_BENCH_HOSTS`
remains an optional strict allowlist ceiling that fails closed on invalid values.

- **Upgrade inhibition safeguard:** Bindings record their admitted `hostMode` (`private-lan` vs
  `allowlist`). Any legacy binding created before this change (or under an allowlist whose env var
  was later cleared) stays inhibited (`Needs attention` / `host-policy`, zero device contact) on
  upgrade instead of silently resuming relay or schedule changes. Only a binding with
  `journal === null` clears locally after **Stop sync**; any persisted journal (even empty)
  requires physically isolating the bulb, recording **Stop sync** first, and then restoring the
  matching server allowlist for verified disarm.
- **Unlinked plug removal:** `DELETE /api/smart-plug-sync/plugs` (Owner-only via
  `lib/application-authorization.js`, preserving the frozen `BW-C20-BABYLON-SOURCE-01`
  `authContractDigest`) deletes stored credentials only when the plug has no active, pending,
  needs-attention, or stop-pending link, and never contacts the physical device.
- **Sanitized failure diagnostics, distinct names & setup guide:** Distinct sanitized error codes
  separate local validation, unreachable IP, disabled local device auth, unsupported model or
  malformed auth challenge, rejected password, server host ceiling, duplicate name/IP/device, and
  5-plug cap without locking out the form (while always clearing the password input at submit).
  Pre-existing duplicate plug names surface an opaque short ID suffix in inventory, pickers, and
  destructive confirmation dialogs. A collapsed setup guide clarifies reserved IPv4 + local
  password setup and explains that the Shelly Matter QR sticker (`MT:...`) does not carry LAN IP
  or local RPC schedule credentials.
- **Unchanged holds:** This source update keeps the isolated test-bulb pilot boundary, Local Auth
  Owner-only gate, and physical BA-02 bench qualification, general release, and deployment holds
  intact.

### Dormant restore recovery (2026-11-30)

An authorized dormant sensor-authority restore revalidates the same job under current enclosure
leases before changing ordinary files or the registry. A pending registry-only write-ahead journal
is not automatically replayed at startup, and a receipt records only its exact operation. An
unchanged registry creates no mutation or mutation receipt.

A safe prepublication abort retains any committed prefix and dormant data; it does not claim
rollback or permit actuation. Synthetic recovery checks are not a stock full-gate receipt, firmware
qualification, hardware deployment, or four-load product release.

**Source-only static audit (2026-11-30):** The Owner confirmed “Authorize a source-only
descendant.” `BW-C20-BABYLON-SOURCE-01` binds frozen source input
`44e42bc845e80d1b34d70b3f895d86fe19afd0df` to base `712d4ec6…`; 32 source pins and 15 complete
tuples matched as one pair, with the 21 writer/classes/inventory and historic pins unchanged. The
four Babylon routes are Owner-only; the protected auth store is neither portable nor a runtime
qualifier. This is static approval to prepare exact source evidence, not completed independent
review, a full receipt, issue closure, signed C20 enrollment, or authorization for C12, host,
device, live, or deployment operations. No hardware change is authorized.

## Current execution brief (2026-10-10)

**Status:** active (hardware provisioning only). **Authorized scope:** documentation, research, and
hardware-provisioning planning; comparing candidate smart plugs and multi-outlet strips with at least
five independently switched AC outlets under US/Canada 120 V / 60 Hz (phase BA-01). **Holds:** control
software, device drivers, schedule daemon, live actuation, hardware purchases, and device
configuration changes. **Next allowed action:** compare region/load-compatible candidates and quotes,
then request Owner authorization for procurement and physical bench testing. Obtaining hardware,
configuring it, and exercising local schedules/pulses remain held until that authorization.

- Actual decisions: all four environmental load types (standard lighting, basking timer, misting,
  ventilation) ship in the initial delivery, with no lighting-only phase; default-disabled actuation
  is a future architecture contract, not a claim that control code exists; outlets use opaque
  persistent identities, never bare IPs or display names; dedicated controllers stay unmanaged;
  unknown explicit terrariums fail closed and multi-enclosure identity uses generic fields.
- Contracts: this tracker's control contracts and the
  [hardware guide](../hardware/README.md). No control code exists to document elsewhere.
- Focused tests: none — no implementation. Evidence at this phase is the hardware qualification
  matrix in this tracker.

Babylon establishes local, hub-free smart-outlet automation and schedule synchronization for
terrarium enclosures, fulfilling the durable historical intent of [Issue #240](https://github.com/mv2sa/terrarium-tracker/issues/240).
The system targets direct-LAN communication without ongoing cloud dependencies or subscription fees,
prioritizing animal welfare, data integrity, electrical safety, and verified operational autonomy.

## Current status and operational scope

- **Authorization scope:** Current authorization covers documentation, research, and hardware
  provisioning planning only. No control software, device driver, schedule daemon, live actuation,
  hardware purchases, or device configuration changes are authorized.
- **Phase:** Hardware provisioning (`BA-01` active). Comparing candidate smart plugs and multi-outlet
  strips providing at least five independently controlled AC outlets/channels under US/Canada
  120 V / 60 Hz electrical service.
- **Delivery requirement:** All four core environmental load types (standard lighting, basking timer,
  misting, and ventilation fans) are included in the initial product delivery. There is no
  lighting-only or schedule-only phased release.
- **Safety barrier:** Default-disabled actuation is a future delivery and architecture contract,
  not a claim that control code is already implemented or toggled off today. Parked Project Blue Whale
  continues paused, and other project statuses in the index remain unchanged.

## Confirmed core requirements and architectural invariants

### Hardware, electrical, and network goals

- **Electrical standard:** US/Canada 120 V / 60 Hz standard branch circuits (typically 15 A or 20 A
  branch breakers). Individual unit ratings and aggregate strip/branch limits must be verified against
  connected loads; adding multiple smart plugs does not multiply upstream branch circuit capacity.
- **Network topology:** Direct Gaia-to-device local LAN control over Wi-Fi or Ethernet. No proprietary
  hardware hubs or vendor cloud bridges permitted during steady-state operation.
- **Form factor preference:** A single power strip with approximately five independent AC outlets is
  preferred for cabling cleanliness. Distributed smart plugs or multi-chassis kits benchmarked at five
  or more independent AC outlets/channels are fully eligible. Ethernet connectivity (such as PDU
  options) is permitted; physical form factor is not a hard barrier.
- **Independent AC channels:** The five-outlet cost benchmark counts independently switched AC outlets
  (one strip shares the same upstream branch circuit). USB ports do not count toward switched channels.

### Environmental load types and control contracts

| Load type | Control contract | Safety invariant |
| --- | --- | --- |
| Standard lighting | Daily schedule ON/OFF | Fixed on/off photoperiod only; no software ramp, dimming, or spectrum tuning. |
| Basking heat | Daily timer ON/OFF | Timer only; requires the keeper's independent external thermostat and appropriate physical protection. Gaia never replaces thermal regulation or bypasses those protections. |
| Misting system | Schedule + humidity threshold | Bounded seconds duration, cooldown period, and run-count limits. Never run continuously until humidity recovers. |
| Ventilation fans | Scheduled, threshold, or window-gated | Hysteresis, minimum run time and rest intervals prevent chatter; schedule vs threshold precedence remains open. |

- **Single owner invariant:** Dedicated controllers (such as LumenIZE or MistKing units) retain
  their own autonomous control and are unmanaged by default. Babylon performs no routine power
  scheduling on an external controller to prevent accidental controller resets or configuration loss.
  A separate explicit emergency power cutoff may be evaluated in the future only under an
  owner-authorized, load-specific policy and rigorous bench testing; this phase does not authorize one.
- **State observation:** Desired schedule canonical in Gaia; observed outlet states and revisions
  are reported from hardware readback. Unowned external timer jobs on the plug must be preserved.
- **Modular pipeline:** Architecture centers on ONE shared capability interface, schedule sync path,
  centralized threshold engine, and typed load profiles. This does not claim one brand adapter is
  universal, but avoids duplicate per-device automation daemons.
- **Device identity:** Outlets are addressed by opaque, persistent logical identities, never bare IP
  addresses or mutable display names.
- **Terrarium isolation:** Unknown explicit terrarium identifiers fail closed. Multi-enclosure
  configurations use generic resident fields (`resident_sighted`, `resident_notes`), local sensor
  calibration, and logical `(terrarium, label)` series, never physical multiplexer channels.

## Candidate hardware qualification matrix

BOM comparison evaluated on 2026-10-03 for five active switched AC channels under US/Canada 120 V
service. Pricing reflects hardware unit costs only in USD (except ineligible EU reference in EUR; no
unsupported currency conversion). Listing availability reflects published vendor stock, not completed
order receipt, price guarantee, or guaranteed shipping to Canada. Taxes, shipping, external
thermostats, power distribution hardware, and software development labor are excluded.

| Candidate model | Form factor & channels | Kit composition (>=5 AC) | Unit price & total BOM | Stock status (2026-10-03) | Local protocol & qualification |
| --- | --- | --- | --- | --- | --- |
| Kasa HS300 | 1 strip (6 switched AC + 3 always-on USB) | 1 strip (6 AC / 1 spare) | $49.99–$135.08 benchmark | Checkout status unconfirmed | Community LAN protocol; native schedule CRUD/pulse unproven; ETL/FCC 15 A. |
| DLI Pro 10 (PRO-10) | 1 rack/wall unit (8 switched AC) | 1 unit (8 AC / 3 spares) | $229.00 ($229.00 total) | Listed sold out | Documented REST API / Lua; NRTL whole-unit cert pending physical review. |
| Shelly Power Strip 4 EU | 1 strip (4 Schuko AC + metering) | 2 strips (8 AC / 3 spares) | €59.90 each (€119.80 total) | European vendor listing | Ineligible reference: EU 230 V only, North American NRTL unproven; no adapters. |
| Kasa KP303 | 1 strip (3 switched AC + 2 always-on USB) | 2 strips (6 AC / 1 spare) | $24.99 ref ($49.98 total) | Retailer quote unverified | Unmetered; dual-chassis cords; local protocol varies by revision; no pulse proof. |
| Meross MSS425FHK-US | 1 strip (4 switched AC + 4 grouped USB) | 2 strips (8 AC / 3 spares) | $37.99 each ($75.98 total) | In stock (confirmed true) | Dual-chassis; HomeKit local capability potential; vendor app onboarding check needed. |
| Shelly Plug US Gen4 | Single plug (1 switched AC + metering) | 5 plugs (5 AC / 0 spare) | $24.99 each ($124.95 total) | In stock (confirmed true) | Documented Gen4 RPC / schedules; conditional 4-pk ($79.99)+1 ($104.98) OOS; 5 outlets needed. |
| Tapo P115 US | Single plug (1 switched AC + metering) | 1x 4-pk ($32.99) + 1x 2-pk ($19.99) | $52.98 total (6 AC / 1 spare) | In stock (confirmed true) | Inexpensive metering; local LAN auth/KLAP unproven; occupies 6 receptacles. |

### Candidate trade-offs and qualification analysis

| Candidate model | Key pros / advantages | Key cons / disadvantages | Sourcing & pricing uncertainty |
| --- | --- | --- | --- |
| Kasa HS300 | Single-chassis form factor with 6 AC outlets; per-outlet energy monitoring. | Native schedule CRUD and timed pulse unproven; no blanket TCP/KLAP across revisions. | Benchmark spans B&H $49.99 to Best Buy marketplace $89.99–$135.08; checkout unverified. |
| DLI Pro 10 (PRO-10) | Documented local REST API and Lua scripting; 8 switched commercial outlets. | Expensive ($229); bulky form factor; 40 A relay is internal component rating, not whole unit. | Currently listed sold out on vendor store; physical whole-unit NRTL label check pending. |
| Shelly Power Strip 4 EU | Documented Gen4 RPC API; per-outlet metering; on-device schedule engine. | Ineligible for US/Canada (Schuko 230 V); requires 2 strips for >=5 AC outlets. | European listing (€59.90 each); North American approved listing pending; no travel adapters. |
| Kasa KP303 | Low initial reference cost ($49.98 for two strips); compact footprint. | Requires 2 chassis and 2 branch cords without daisy chaining; unmetered; pulse unproven. | $24.99 reference from Amazon/marketplace searches; live new checkout stock unverified. |
| Meross MSS425FHK-US | Modest kit cost ($75.98 for two); confirmed live vendor stock; local HomeKit potential. | Requires 2 chassis/cords; vendor app onboarding check needed; native CRUD/pulses unproven. | In stock at $37.99 each on official store; static HomeKit SKU must not mix with non-HK. |
| Shelly Plug US Gen4 | Documented Gen4 RPC API; per-outlet metering; verified vendor stock; distributed failure domain. | Higher cost ($124.95 for 5); occupies 5 receptacles/approved distribution; no battery RTC documented. | Singles in stock at $24.99; conditional 4-pack ($79.99) + single = $104.98 currently OOS. |
| Tapo P115 US | Inexpensive ($52.98 for 6 outlets); per-plug energy monitoring; distributed failure domain. | Occupies 6 receptacles/approved distribution; local LAN auth/KLAP unproven; app setup required. | Verified in-stock JSON packs ($32.99 4-pk + $19.99 2-pk; 3x 2-pk = $59.97); inrush ratings provisional. |

### Candidate qualification notes

- **Kasa HS300:** Preferred single-chassis form factor with per-outlet energy monitoring. Specs: 15 A
  total (1875 W), 1/6 HP motor, indoor/non-condensing, ETL/FCC vendor claims ([Kasa HS300 Specs](https://www.kasasmart.com/us/products/smart-plugs/kasa-smart-wi-fi-power-strip-hs300)).
  Must plug directly into a grounded wall receptacle without daisy chaining ([TP-Link FAQ 2304](https://www.tp-link.com/us/support/faq/2304/)).
  Sourcing benchmark spans B&H $49.99 ([B&H HS300](https://www.bhphotovideo.com/c/product/1433487-REG/tp_link_hs300_smart_wi_fi_power.html))
  to Best Buy marketplace search $89.99–$135.08 ([Best Buy HS300](https://www.bestbuy.com/product/tp-link-kasa-smart-wi-fi-power-strip-white/J36QCHCYV8)),
  noting the $49.99–$89.99 comparison range excludes elevated third-party marketplace pricing. Hardware
  version (e.g., V2.80) is a hardware revision selector, not firmware protocol proof; no blanket KLAP
  or TCP protocol assumption applies across all versions. Programmatic native schedule CRUD and pulse
   support are unproven. Leading compact-strip research candidate, not an owner hardware selection;
   price does not override bench qualification or authorize procurement.
- **DLI Pro 10 (SKU PRO-10):** Commercial PDU with documented local REST API ([DLI REST](https://www.digital-loggers.com/rest.html))
  and on-device Lua scripting ([DLI Scripts](https://www.digital-loggers.com/scripts.html)). Listed at
  $229.00 but currently listed sold out ([DLI Direct](https://dlidirect.com/products/new-pro-switch)).
  Physical receptacle count requires SKU verification: current documentation shows 8 switched outlets,
  while historical manual records cite 8 duplex pairs plus 2 unswitched sockets (do not assert 10 or 18
  without physical verification). The internal 40 A relay component rating does not constitute a whole-unit
  device or motor rating; whole-unit NRTL certification and 15 A supply rating must be inspected on
  physical labels (do not assert cert is lacking). No universal battery-backed RTC is claimed.
- **Shelly Power Strip 4 Gen4 EU (Model S4PL-00416EU):** Evaluated strictly as an architectural
  reference ([Shelly Strip 4](https://www.shelly.com/products/shelly-power-strip-4-gen4), [Shelly KB](https://kb.shelly.cloud/knowledge-base/shelly-power-strip-gen4)).
  Priced at €59.90 each (€119.80 for two strips; retained in EUR without unsupported currency conversion).
  The currently researched EU variant is not proven qualified or listed for North American electrical
  standards (Schuko 230 V plugs, North American NRTL listing pending; do not assert absence of future
  variants). Travel plug adapters are strictly unacceptable for permanent terrarium loads.
- **Kasa KP303:** Budget multi-chassis option ([Kasa KP303 Specs](https://www.kasasmart.com/us/products/smart-plugs/kasa-smart-wi-fi-power-strip-kp303),
  [Amazon KP303](https://www.amazon.com/Kasa-Smart-Protector-Required-KP303/dp/B083JKSSR5)). Reference
  price of $24.99 ($49.98 for two strips providing 6 AC outlets), but live checkout stock is
  unverified (retailer quotes reflect marketplace/historical listings). Lacks energy monitoring,
  requires two wall cords without daisy chaining, and lacks proven programmatic schedule/pulse CRUD.
  Do not claim as lowest verified cost.
- **Meross MSS425FHK-US:** Multi-outlet strip with four independently switched AC sockets and four
  grouped USB ports ([Meross Shop](https://shop.meross.com/products/meross-smart-power-strip-compatible-with-apple-homekit-siri-amazon-alexa-google-home-and-smartthings-4-ac-outlets-4-usb-ports-and-1-8m-extension-cord-voice-and-remote-control-us-version)).
  Confirmed live and available at $37.99 ($75.98 total for two strips). Local HomeKit protocol
  communication is theoretically viable without an Apple Home Hub for basic control, but vendor
  account onboarding, local schedule persistence, and timed pulse support remain unverified. No
  specific library bridge is mandated. Static HomeKit SKU must not be mixed with non-HomeKit variants;
  physical country unit labels must be inspected for regulatory markings.
- **Shelly Plug US Gen4 (Model S4PL-00116US):** Single-outlet plug with energy monitoring ([Shelly US Plug](https://us.shelly.com/products/shelly-plug-us-gen4-white)).
  Confirmed available at $24.99 ($124.95 for 5 plugs; conditional 4-pack at $79.99 is out of stock ([Shelly 4-Pack](https://us.shelly.com/products/shelly-plug-us-gen4-white-4-pack));
  optional 2-pack at $44.99 also OOS). Documented Gen4 RPC API ([Shelly RPC Docs](https://shelly-api-docs.shelly.cloud/gen2/Devices/Gen4/ShellyPlugUSG4/))
  supports up to 20 on-device schedule jobs ([Schedule API](https://shelly-api-docs.shelly.cloud/gen2/ComponentsAndServices/Schedule/)),
  auto-off timers ([Switch API](https://shelly-api-docs.shelly.cloud/gen2/ComponentsAndServices/Switch/)),
  and NTP time synchronization ([Sys API](https://shelly-api-docs.shelly.cloud/gen2/ComponentsAndServices/Sys/);
  `time: null` when unsynchronized; battery-backed RTC is not documented). Native API fallback
  candidate. Requires 5 suitable AC receptacles and physical spacing or approved distribution
  (extra distribution cost excluded; no blanket permission to daisy-chain); does not multiply
  upstream branch circuit capacity. Whole-unit 15 A / 1800 W UL/NRTL marks require physical label check
  (Canadian listing not assumed).
- **Tapo P115 US:** Compact smart plug with energy monitoring ([TP-Link Tapo P115](https://www.tp-link.com/us/home-networking/smart-plug/tapo-p115/)).
  Available directly from vendor store in a [4-pack](https://us.store.tapo.com/products/tapo-p115-4-pack)
  ($32.99) and [2-pack](https://us.store.tapo.com/products/tapo-p115-2-pack) ($19.99) combination
  for $52.98 total (6 AC outlets; 3 two-packs at $59.97 alternative). Offers distributed failure
  domains at low cost, but local LAN protocol, vendor account requirements, and pulse safety remain
  unproven (no assumed fixed KLAP across all units). ETL US vendor claim requires whole-unit label
  verification (not universal UL). Power-supply, input, and motor inrush ratings are provisional.
  Requires 6 suitable AC receptacles and physical spacing or approved distribution.
- **Excluded candidates:** Other open-firmware or generic Tuya-based candidates are not priced or
  qualified without verified specific SKUs, official documentation, or reliable sourcing; no universal
   unsafe claim is asserted, and unverified SKUs are omitted. This planning update changes no control
   code; implementing #240 remains a separately authorized future milestone.

## Open architectural and operational decisions

The following items are explicitly open and pending owner determination during bench qualification:

1. **Schedule versus threshold precedence:** Resolution policy when an environmental threshold
   (e.g., low humidity or high temperature) occurs outside the programmed schedule window.
2. **Manual override behavior:** Source contract implemented (2026-12-14: bounded `300s`/`600s`/`3600s`
   auto-expiring Owner-only overrides with Shelly `toggle_after`, schedule-edge guards, priority
   arbitration, and live countdown/Cancel UI); physical firmware behavior on `toggle_after` ON/OFF
   and wall-button interruption remains pending BA-02 bench qualification.
3. **Power restoration defaults:** Desired per-load state (OFF, ON, or restored prior state) following
   utility power outages or cold reboots.
4. **Sensor telemetry contract:** Logical sensor binding, freshness timeout thresholds, hysteresis
   bands, and numeric activation setpoints.
5. **Threshold engine locality:** Whether threshold evaluation must execute on a local edge node
   (such as an existing Pi sensor hub) during host downtime, or remain within the main Gaia container.
6. **Device onboarding bounds:** Whether initial Wi-Fi provisioning may use vendor setup applications
   provided the device operates fully offline with cloud access blocked thereafter.
7. **Connected load profile:** Exact electrical ratings, inductive inrush currents, and continuous
  wattage of keeper-connected pumps, lights, and fan power supplies.
8. **Country-specific certification:** Specific NRTL listing acceptance (UL, CSA, ETL) across US
   and Canadian regional jurisdictions.

## Safety, recovery, and operational contracts

- **Stale telemetry protection:** If sensor readings are stale or missing, misting pulses are
  strictly inhibited. Missed mist bursts are never replayed upon telemetry reconnection.
- **Clock validity:** Smart devices without battery-backed RTCs must verify valid local time before
  executing time-of-day schedules. Unsynchronized clocks fail closed (automation inhibited).
- **Firmware auto-off bounds:** Device-level countdown auto-off features provide bounded run-time
  protection against communication dropouts, but do not replace mechanical thermal cutoffs or
  guarantee relay contacts will not mechanically weld (physical relay welding cannot be certified
  or prevented by software).
- **Misting pulse boundaries:** Misting uses bounded seconds duration; minimum duration and timing
  error tolerance must be defined from the actual misting load or specialized controller before
  hardware selection. Benchmarks must verify that a pulse ends safely when client connectivity is
  lost without a controller-side OFF command, and retrying a lost reply does not extend pulse duration
  (no numeric default invented; no extreme fast relay cycling mandatory).
- **No auto-ping reboots:** Automated ping-failure outlet reboots must never be configured for
  terrarium life-support equipment.
- **Pairing and restore gating:** Auto-actuation is disabled until explicit operator pairing review.
  Future backup and restore workflows must never automatically enable outlet control or restore live
  hardware credentials.

## Verification plan and milestones

```text
[BA-00: Requirements & Research] -> [BA-01: Hardware Selection (ACTIVE)] -> [BA-02: Isolated Bench] -> [BA-03: Controller Implementation] -> [BA-04: Release Gate]
```

- **BA-00: Requirements and Research (Complete / Reconciled):** Documented candidate hardware matrix,
  five-outlet BOM costs, trade-offs, safety contracts, and integration architecture in this tracker.
- **BA-01: Hardware Selection and Provisioning (ACTIVE):** Inventory actual enclosure load ratings,
  confirm regional NRTL whole-unit markings, obtain formal supplier quotes, and authorize owner
  purchase of bench evaluation units (no automated purchasing).
- **BA-02: Isolated Bench Qualification (Planned):** Bench test selected candidate only under safe
  isolated loads (no live animal-controlled systems) with direct LAN connectivity and WAN traffic
  blocked. Validate local schedule CRUD, clock loss on cold boot, bounded seconds misting pulse
  boundaries, retry behavior, client crash recovery, independent outlet control (verifying no
  unintended neighbor state changes), and external thermostat protection across all initial profiles.
- **BA-03: Integrated Controller and Adapter Implementation (Planned):** Implement unified adapter,
  schedule synchronization, and threshold engine across all four load types following bench success
  and separate owner implementation go-ahead.
- **BA-04: Safety Gates, Operator Review, and Release (Planned):** Execute comprehensive safety checks,
  operator pairing verification, demo dry-run, and documentation sign-off prior to production enabling.

### Evidence and qualification ledger

| Candidate | Lab status | LAN autonomy | Local schedule CRUD | Bounded pulse | Outage recovery |
| --- | --- | --- | --- | --- | --- |
| Kasa HS300 | Unbenchtested | Pending BA-02 | Pending BA-02 | Pending BA-02 | Pending BA-02 |
| DLI Pro 10 | Unbenchtested | Pending BA-02 | Pending BA-02 | Pending BA-02 | Pending BA-02 |
| Shelly Power Strip 4 EU | Ineligible | Ineligible | Ineligible | Ineligible | Ineligible |
| Kasa KP303 | Unbenchtested | Pending BA-02 | Pending BA-02 | Pending BA-02 | Pending BA-02 |
| Meross MSS425FHK-US | Unbenchtested | Pending BA-02 | Pending BA-02 | Pending BA-02 | Pending BA-02 |
| Shelly Plug US Gen4 | Unbenchtested | Pending BA-02 | Pending BA-02 | Pending BA-02 | Pending BA-02 |
| Tapo P115 US | Unbenchtested | Pending BA-02 | Pending BA-02 | Pending BA-02 | Pending BA-02 |

*Public records note: All laboratory and diagnostic records must redact hardware MAC addresses,
IP addresses, serial numbers, credentials, and private terrarium photos or animal records.*
