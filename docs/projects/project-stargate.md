---
project: "Stargate"
description: "Transactional email verification and account recovery."
status: paused
availability: "optional"
availability_note: "Transactional email/invitation recovery code exists; invited activation is default-off behind AUTH_V2_INVITED_ACTIVATION."
current: "SG-01, SG-02a/b, SG-03, SG-04 merged; invited activation dormant behind default-off flag; activation gate paused."
next: "Paused awaiting owner authorization to complete the release gate and enable AUTH_V2_INVITED_ACTIVATION."
updated: "2026-10-27"
---

# Project Stargate — Execution Tracker

## Current execution brief (2026-10-10)

**Status:** paused. **Authorized scope:** SG-01, SG-02a/b, SG-03, and SG-04 are merged — injected
SMTP mailer and invitation delivery, the dormant cross-store activation saga and `/accept-invite`
page, self-service email password reset, token-page hardening, throttling, Owner-only `recover()`,
the default-off `TRUST_PROXY`, role-aware navigation, the invited-Demo experience, and the Owner-only
account disable/session-revoke primitive. **Holds:** invited activation stays dormant behind
default-off `AUTH_V2_INVITED_ACTIVATION`; the activation gate and removal of the legacy `accept()`
flow require the remaining pre-enablement release-gate items plus owner authorization. **Next allowed
action:** await owner authorization to complete the release gate and enable the flag.

- Actual decisions: the capability is provider-neutral SMTP through an injected Nodemailer service
  with connection verification and test-email diagnostics; a packaged Stalwart/docker-mailserver
  profile is optional and default-off; SMTP secrets are environment/write-only; public self-service
  signup stays disabled. Keep the Local Auth writer to a single process — the JSON account store and
  SQLite invitation ledger are not safe for two writers (see the backend architecture).
- Contracts: [`docs/features/auth.md`](../features/auth.md),
  [`docs/better-auth-passkeys-plan.md`](../better-auth-passkeys-plan.md), and
  [`docs/managed-demo-deployment.md`](../managed-demo-deployment.md).
- Focused tests: `npx jest tests/routes-invitations.test.js tests/auth-recovery.test.js
  tests/local-auth-recovery.test.js --coverage=false --runInBand`.

Generic SMTP/Nodemailer mail transport, test-email diagnostics, and the delivery/UX for account
verification, invitations, and password recovery for Terrarium Tracker's staged closed beta.

## Current status

- **Phase:** ⏸️ Paused — SG-01/SG-02/SG-04 machinery is implemented; invited activation stays
  dormant behind default-off `AUTH_V2_INVITED_ACTIVATION`.
- **Recovery update:** A2-04 setup-token recovery is merged and closes the local lockout gap. It
  does not provide email verification, invitations, or Auth v2 account recovery on its own.
- **Delivered:** the injected SMTP mailer and invitation delivery (SG-01/ED-01), the dormant
  cross-store activation saga and `/accept-invite` page (SG-02a/SG-02b), self-service email
  password reset (SG-04), token-page hardening, combined throttling, Owner-only `recover()`, the
  default-off `TRUST_PROXY` variable, role-aware dashboard navigation, the invited-Demo
  experience, and the Owner-only account disable/session-revoke primitive, API, and UI.
- **Blocker:** enabling `AUTH_V2_INVITED_ACTIVATION=1` and removing the legacy accept() flow
  still require the remaining pre-enablement release-gate items plus owner authorization; the
  activation gate is paused.
- **Program:** Subordinate to [Project Amora 2.0](project-amora-2.md), which owns Auth v2, roles,
  invitation account objects, passkeys, authorization, and the audit log. Stargate never
  re-implements those primitives.

### Requirement evolution from the initial roadmap

The initial request explored packaging an open-source email server into the app. Planning narrowed
that to a safer two-tier contract:

1. the required product capability is provider-neutral SMTP through an injected Nodemailer
   service, with connection verification, test-email diagnostics, and Auth-v2-owned token events;
2. a packaged Stalwart or docker-mailserver profile is optional, disabled by default, and may be
   rejected if its license, multi-architecture, DNS/reputation, maintenance, or open-relay posture
   does not justify the operational burden.

The first LAN Owner remains usable without SMTP and retains setup-token recovery. Hosted and
additional invited users require verified email. SMTP secrets stay environment/write-only, public
self-signup remains disabled, and animal-welfare notifications remain outside beta scope.

## Source plans

- Program tracker and stage gates: [`project-amora-2.md`](project-amora-2.md)
- Auth library spike: [`docs/auth-spike.md`](../auth-spike.md)
- Auth v2/passkeys implementation plan: [`docs/better-auth-passkeys-plan.md`](../better-auth-passkeys-plan.md)
- Managed hosted-demo readiness: [`docs/managed-demo-deployment.md`](../managed-demo-deployment.md)
- Backend module boundaries: [`docs/backend-architecture.md`](../backend-architecture.md)
- Frontend module/lifecycle conventions: [`docs/frontend-architecture.md`](../frontend-architecture.md)
- Design tokens/components/accessibility: [`DESIGN.md`](../../DESIGN.md)
- Review/planning personas: [`docs/agent/review-planning-guide.md`](../agent/review-planning-guide.md)

## Problem

Local Auth has no supported recovery path after account creation, and Auth v2 (passkeys, multiple
users, invitations, roles, email recovery) is a plan, not code. The existing SMTP surface
(`lib/smtp-config.js`) only validates the presence of environment fields — there is no mail
transport, no connection verification, no test-email flow, and no verification/invitation/recovery
message delivery. A staged closed beta cannot invite hosted-demo participants, add additional
users, or let an owner recover a lost password without this gap closing.

## Goal

Give Terrarium Tracker a provider-neutral, environment-configured mail transport plus the delivery
and UX for account verification, invitations, and password recovery, integrated through Auth v2's
frozen event/hook boundary — without Stargate ever owning account, role, or invite-object state.

## Non-goals

- Implementing Auth v2 itself, roles, invitation account objects, passkeys, authorization, or the
  audit log (owned by Amora 2.0).
- Public self-service signup (remains disabled program-wide).
- Storing SMTP or any provider credentials in the UI; credentials are environment/secret-only and
  write-only.
- Outbound animal/welfare notifications of any kind during beta — the product remains
  dashboard-only monitoring.
- Shipping a default, always-on, fully managed MTA. Any advanced mail-server profile is optional,
  disabled by default, and evaluated at most once.
- Including terrarium, resident, sensor, or any other private/animal-care data in email content.

## Scope and ownership boundary

| Owner | Owns |
| --- | --- |
| Amora 2.0 | Auth v2 ESM/storage boundary and migration; Owner/Keeper/Demo roles and centralized authorization; invitation **account objects** (creation, single-use/expiry semantics, acceptance lifecycle) and their audit trail; passkeys; the bounded audit log itself |
| Stargate | Generic SMTP/Nodemailer transport; test-email validation and Setup Validation diagnostics; verification, invitation, and password-recovery **message delivery and UX**; the optional advanced open-source MTA evaluation |

Stargate consumes frozen Auth v2 hooks/events for account-created, invite-issued, and
reset-requested moments. It never defines account, role, or invite-object schema, and it never
implements authorization checks — those failures return to the Amora 2.0 auth worker, not to
Stargate.

## Current gaps and evidence

1. `lib/smtp-config.js` exposes `readSmtpConfig`, `smtpMissingFields`, `smtpConfigured`, and
   `smtpValidationCheck`, which validate that `SMTP_HOST`, `SMTP_PORT`, and `SMTP_FROM` are present
   and report `not_configured` / `partial` / `configured` status for Setup Validation. There is no
   `nodemailer` dependency, no transport factory, no connection-verify call, and no send path
   anywhere in the repository.
2. `usersNeedingSmtpEmailBackfill()` already detects existing username-only users who lack a
   recovery-capable email once SMTP becomes `configured` — Stargate must drive the backfill prompt
   UX but reuses this existing detection rather than re-deriving it.
3. `docs/auth-spike.md` and `docs/better-auth-passkeys-plan.md` both explicitly reserve SMTP
   recovery semantics (non-enumeration, short-lived single-use hashed tokens, session revocation on
   reset, `SETUP_TOKEN` fallback) as **app-owned**, not delegated to the Better Auth provider's
   built-in reset APIs, even when those APIs are used for the underlying primitives.
4. `docs/managed-demo-deployment.md` requires that hosted-demo invites integrate through Stargate
   and that Stargate SMTP is the only permitted, isolated auth-system egress from the hosted demo —
   no other outbound network call is allowed from that deployment.
5. There is no existing MTA (mail transfer agent) evaluation, Compose profile, or DNS/reputation
   documentation (SPF/DKIM/DMARC/PTR) anywhere in the repository.

## Confirmed local versus hosted policy

| Deployment | SMTP required? | Verification | Recovery |
| --- | --- | --- | --- |
| First LAN Owner (fresh local install) | No | App is usable while visibly unverified | `SETUP_TOKEN` break-glass recovery always available locally |
| Additional LAN users (invited by an Owner) | Yes, for that invite | Required before the invited account activates | Email reset when SMTP is configured; Owner-mediated re-invite otherwise |
| Hosted invite-gated Arcadia demo | Yes | Every invited/additional user requires email verification | Email reset for participants; deployment-operator break-glass recovery remains outside participant flows |

Public self-signup remains disabled in every deployment. Disabling Stargate mail (or SMTP being
unconfigured) must never disable `SETUP_TOKEN` recovery or invalidate existing verified sessions —
see [Rollback](#rollback).

## Mail architecture

- Use **Nodemailer** behind an injected mailer-factory service (`createMailerService(deps)`,
  following the [service-factory pattern](../backend-architecture.md#the-service-factory-pattern-follow-it-exactly)),
  so SMTP transport, credentials, and the network client are all injected — never imported
  directly inside route or domain logic. This keeps the mailer unit-testable with fake/stream
  transports and keeps `lib/services/*` free of direct `nodemailer` imports.
- SMTP credentials remain environment/secret-only and **write-only** — never rendered in a
  settings form, API response, diagnostics bundle, or log line. Extend the existing redaction
  conventions from `lib/diagnostics-redaction.js` to any new mail-related log output.
- Support STARTTLS and SMTPS, an explicit connection-verify step, configurable timeouts, and
  sanitized error categories (`auth_failed`, `connection_failed`, `timeout`, `rejected`, `unknown`)
  instead of surfacing raw provider/library error text.
- **Generic trusted-base-URL architecture:** every link embedded in an email (verification,
  invitation, password reset) is constructed only from a configured trusted base URL/origin
  (for example `PUBLIC_APP_ORIGIN` or equivalent), never from the incoming request's `Host`,
  `X-Forwarded-Host`, `Origin`, or any other request-supplied value. This mirrors the existing
  `AUTH_ALLOWED_ORIGINS`/`AUTH_RP_ID` posture in `docs/auth-spike.md`, which explicitly forbids
  deriving passkey RP/origin from arbitrary request hosts — Stargate applies the same rule to mail
  links to prevent host-header injection from producing a credible-looking phishing link.
  Configuration must support the LAN-local, hosted-demo, and future self-service deployment shapes
  without a code change per deployment.
- Email templates ship in plain text and accessible HTML, contain **no terrarium, resident, sensor,
  or other private/animal-care data**, and use the app's existing safety/tone language rather than
  ad hoc copy.
- Every test (unit and route-level) uses a fake or in-memory stream transport. **No test ever sends
  real network mail.** A minimal explicit live-send check is permitted only when a developer has
  configured real SMTP credentials outside source control, and only as manual, opt-in validation
  (see [Validation and limited live testing](#validation-and-limited-live-testing)).
- Setup Validation gains a connection-verification check and an explicit, user-initiated "send test
  email" action so an Owner can confirm SMTP works before relying on it for recovery or invites.

## Non-enumerating single-use hashed token delivery integration

Stargate delivers messages for tokens that Auth v2 issues; Stargate does not mint, store, or
validate the token records themselves.

- Verification, invitation, and password-reset tokens are **short-lived, single-use, hashed at
  rest, and purpose-bound** (a verification token cannot be replayed as a reset token). Auth v2 owns
  the token record and its expiry/consumption; Stargate only receives an opaque delivery payload
  (recipient, purpose, and a link built from the trusted base URL) through the frozen hook.
- Every request-a-reset / request-a-verification-resend response is **non-enumerating**: the HTTP
  response and UI copy are identical whether or not the identifier corresponds to a real account,
  and response timing must not leak existence (a benign network-side observation, not something
  Stargate can fully control alone, but the applied mitigation is a constant-shaped response path
  regardless of lookup result).
- **Delivery failure never produces a success-shaped account state.** If the mailer cannot send, the
  underlying account/token record must reflect an explicit `queued` / `sent` / `failed` delivery
  status rather than silently behaving as verified or invited. Stargate surfaces that status to the
  UI without exposing raw provider error responses (which could leak recipient existence or
  infrastructure details).
- Rate limits combine **account/identifier-keyed** buckets with **trusted-proxy-aware IP** buckets,
  matching the existing account/setup-token rate-limit precedent in `lib/local-auth.js` — an
  IP-only limiter is insufficient because Docker/Tailscale/reverse-proxy topology can obscure the
  real client IP (the same rationale already recorded in `docs/auth-spike.md`).

## Session revocation and setup-token fallback

- A completed password reset **explicitly revokes every active session** for that account. Stargate
  triggers this through the Auth v2 hook rather than re-implementing session storage; this mirrors
  the existing interim-recovery contract in the Amora 2.0 plan.
- The local `SETUP_TOKEN` break-glass recovery path **remains available and is never disabled by
  Stargate**, whether or not SMTP is configured, and regardless of Stargate mail-delivery failures.
  It is documented as the permanent local fallback, not a temporary stand-in for email recovery.
- SMTP is optional for the first LAN Owner. An owner who never configures SMTP keeps full use of the
  app while visibly unverified, and keeps `SETUP_TOKEN` recovery as their only — and sufficient —
  recovery path.

## Optional MTA spike

Compare **Stalwart** and **docker-mailserver** as the only two advanced self-hosted mail-server
candidates, and select **at most one** optional Compose profile. Reject both if the operational
cost is not justified by beta needs — the generic SMTP contract must work standalone against any
external provider without either candidate.

Default-reject posture: the profile

- is **disabled by default** and never presented as plug-and-play external mail delivery;
- does **not** alter the app's generic SMTP contract — the app always talks to *a* configured SMTP
  endpoint, whether that endpoint is this profile or an external provider;
- defaults to **no open relay** — explicit authenticated submission only, no anonymous relaying,
  and a documented default-reject policy for unauthenticated/unrelated domains;
- documents the full self-hosted-mail obligation set before it can be enabled: domain ownership,
  PTR/rDNS, SPF, DKIM, DMARC, TLS certificate management, port-25 reachability, sender-reputation
  risk, queue/bounce handling, upgrade cadence, backup, and abuse-response process;
- is multi-architecture (amd64/arm64), maintained upstream, digest-pinned, and license-reviewed
  (Stalwart and docker-mailserver have different licensing and support models — record the
  comparison in the [decision log](#decision-log));
- stays **outside the hosted Arcadia demo** unless separately approved — the hosted demo's mail
  egress is Stargate's generic SMTP path to an external provider, not a self-hosted MTA.

If neither candidate is adopted, the tracker records that rejection explicitly (see
[SG-05](#milestone-ledger)) rather than leaving the decision implicit.

## Security and threat model

| Threat | Mitigation |
| --- | --- |
| Host-header/origin injection produces a credible phishing link | Links built only from a configured trusted base URL/origin; request `Host`/`Origin`/forwarded headers are never used |
| Account enumeration via verification/reset/invite requests | Identical non-enumerating response shape and copy regardless of match; no response-time or payload difference disclosed by Stargate's layer |
| Token replay or cross-purpose reuse | Auth v2 issues short-lived, single-use, purpose-bound hashed tokens; Stargate never stores or re-derives them |
| Credential leakage through logs, diagnostics, or UI | SMTP credentials stay environment/secret-only and write-only; reuse `lib/diagnostics-redaction.js` conventions for any mail-related log line; never render credentials in Setup Validation or settings forms |
| Stranded session after password reset | Reset explicitly revokes every active session for the account through the Auth v2 hook |
| Lockout if SMTP is broken or unconfigured | `SETUP_TOKEN` local break-glass recovery always remains available and is never gated by Stargate mail state |
| Delivery failure masked as success | Explicit `queued`/`sent`/`failed` status on the underlying record; UI never claims verified/invited on a failed send |
| Brute-force or flooding of recovery/invite/verification requests | Combined account/identifier and trusted-proxy-aware IP rate limits, matching existing `lib/local-auth.js` precedent |
| Self-hosted MTA becomes an open relay or unmaintained attack surface | Optional-only, disabled by default, authenticated-submission-only, digest-pinned, and license/security reviewed before any adoption |
| Test suite accidentally sends real mail | Every automated test uses a fake/stream transport; live-send validation is manual, opt-in, and outside CI |
| Hosted demo mail egress becomes a data-exfiltration path | Stargate SMTP is the *only* permitted auth-system egress from the hosted deployment (per `docs/managed-demo-deployment.md`); no terrarium/resident data ever enters a template |

Security-sensitive Stargate milestones (`SG-01` through `SG-04`, and any milestone touching the
optional MTA profile) require the security-review specialist in addition to standard read-only
code review, per the Amora 2.0 review sequence.

## Accessible responsive UI and design

Stargate's UI surfaces — verification status, invitation acceptance, test-email action, and
password-recovery request/complete flows — follow [`DESIGN.md`](../../DESIGN.md) and the
[review/planning guide](../agent/review-planning-guide.md) Designer/UX-designer criteria without
exception:

- Reuse existing form, button, empty-state (`renderEmptyState()`), and error-state
  (`renderErrorState()`) components from `components.js` before adding any new widget; new
  components appear at `/style-guide` before shipping.
- No inline style overrides on buttons; one `.primary` CTA per view (for example, a single primary
  "Send test email" or "Reset password" action per screen).
- Recovery/verification/invite forms must be fully keyboard-operable, with visible focus
  (`:focus-visible`, never a bare `outline: none`), correct label/error association for screen
  readers, and clear loading/empty/error states that are visually distinct.
- Tokens only: spacing, radii, type scale, and color come from `--space-*`, `--radius-*`,
  `--text-*`, and the existing accent semantics — no magic values.
- Recovery/verification/invite screens are in scope for [Project Picasso Yoga](project-picasso-yoga.md)'s
  canonical responsive/accessibility matrix (`PY-04` covers landed Stargate UI); Stargate does not
  ship a bespoke breakpoint or grid pattern outside the shared layout bands.
- Copy uses the app's established safety/tone language; recovery and invitation messaging never
  implies animal-welfare monitoring, notification, or alerting of any kind.

## Milestone ledger

Each milestone is one small, independently reviewable PR.

| ID | Status | Milestone | Main surfaces | Acceptance |
| --- | --- | --- | --- | --- |
| SG-00 | Planned; held for consolidation | Mail/MTA dependency spike | Tracker decision log; Nodemailer, Stalwart, and docker-mailserver evidence | Default relay architecture and at-most-one optional profile frozen; may run before the Auth v2 hook boundary freezes |
| SG-01 | Core landed — PR #292; diagnostics follow-ups open | Mailer service and setup validation | Mailer factory, SMTP config extensions, setup service/routes, redaction | Landed: injected Nodemailer mailer (`lib/services/mailer.js`) on the canonical `lib/smtp-config.js` contract, dev-safe `jsonTransport` fallback, STARTTLS-on-auth, CR/LF guard, credentials/bodies never logged; fake-transport unit tests. Open follow-ups: connection-verify step, user-initiated "send test email" Setup Validation action, sanitized error categories, `createMailerService` factory-pattern rename |
| SG-02 | SG-02a + SG-02b landed (complete but DORMANT behind default-off AUTH_V2_INVITED_ACTIVATION); pre-enablement release gate remains | Verification / activation delivery | Auth v2 account-activation primitive, templates, verification/set-password UI, status | SG-02a (landed): cross-store activation saga + Local Auth bridge + `tt_invited_accounts` activation-lifecycle migration + strict schema guard, so an accepted invitation can be turned into a loggable role-bound Local Auth account; two Oracle security rounds. SG-02b (landed): mounted `POST /api/auth/invitations/activate` (per-IP limiter, sanitized 503) + set-password `/accept-invite` page + flag-gated composition wiring, all dormant behind `AUTH_V2_INVITED_ACTIVATION` (default off); Oracle-approved to mount dormant. Release gate before enabling (`=1`) and removing legacy accept(): uniform token-page hardening (URL-fragment tokens, combined IP+token-key throttling with trusted-proxy req.ip, nonce CSP) + the multi-user audit. Acceptance: invited accounts (`pending_verification`) can prove email control and activate to a loggable role-bound Local Auth account; hosted/additional users cannot activate unverified; first-LAN-Owner-without-SMTP policy preserved; non-enumerating; explicit queued/sent/failed status |
| SG-03 | Delivery landed — PR #292; retry/status follow-up | Invitation delivery | Invite hooks/templates/status and retry | Landed: HTML-escaped invite email + synchronous `{status:'queued'}` delivery hook wired to the A2-08 seam, trusted-base-URL accept link, `/accept-invite` page (token read client-side, `Referrer-Policy: no-referrer`), fail-closed when SMTP configured without a valid base URL. Open follow-ups: delivery-status surfaced to the invite-management UI and an explicit resend/retry action |
| SG-04 | Merged — PR #293 (commit `ac9853ee`, 2026-07-18); ahead of SG-02, owner-directed; local-owner scope | Password recovery | Reset request/complete UI, mail hooks, session revocation, setup-token fallback copy | Self-service email reset for the local owner: /reset-request (non-enumerating identifier form) -> emailed short-lived (default 30m, hard-capped 60m) single-use hashed reset token (local-auth-owned, mirroring setup-token) -> /reset-password page (token read client-side, Referrer-Policy: no-referrer, history-stripped) -> new password with EVERY session revoked in one atomic state write. Per-IP (trusted req.ip) + per-identifier bounded rate limiters. SETUP_TOKEN break-glass unaffected. Reset email built only from APP_BASE_URL; no credentials/token/PII logged. Oracle security-reviewed (rate-limiter memory/DoS, per-IP limiter, PII-in-logs, missing self-service UI all fixed). Full ci:node (100% coverage on changed files), ci:lint, ci:structure PASS. |
| SG-05 | Planned | Optional MTA profile | Selected Compose profile, or a recorded rejection of both candidates | Advanced-only posture; no open relay; multi-arch and DNS/reputation runbook if adopted |
| SG-06 | Blocked on SG-04/A2-14 | Hosted-demo integration and close | Secure trusted base URL wiring, invite journey, privacy/docs/style-guide updates | Stage 1 (invite-gated hosted Arcadia demo) auth/mail exit gates pass |

## Dependency graph

```text
SG-00 (mail/MTA spike, read-only; may start before the hook boundary freezes)
  -> SG-01 (mailer service + setup validation)
       -> SG-02 (verification delivery)            [also depends on Amora 2.0 A2-08 hook freeze]
            -> SG-03 (invitation delivery)
                 -> SG-04 (password recovery)
                      -> SG-06 (hosted-demo integration and close) [also depends on Amora 2.0 A2-14]
  -> SG-05 (optional MTA profile; may complete any time after SG-00, does not block SG-06
            when the generic SMTP contract is already complete)
```

| Milestone | Direct dependencies |
| --- | --- |
| SG-00 | None |
| SG-01 | SG-00, Amora 2.0 `A2-01`/`A2-03` structural and local-CI foundations |
| SG-02 | SG-01, Amora 2.0 `A2-08` (invitation account objects / frozen account-event hooks) |
| SG-03 | SG-02 |
| SG-04 | SG-03 |
| SG-05 | SG-00 |
| SG-06 | SG-04, Amora 2.0 `A2-14` (hosted-demo platform selection) |

## Dependencies and acceptance

- Stargate delivery integration (`SG-02` through `SG-04`) and hosted integration (`SG-06`)
  depended on the Amora 2.0 Auth v2 event/hook boundary (`A2-08`) freezing invitation account
  objects, which merged in PR #249; `SG-02` now depends only on `SG-01`. `SG-00` research, the
  isolated `SG-01` generic mailer/setup-validation service, and the
  optional `SG-05` MTA decision may proceed earlier after their listed prerequisites.
- `SG-06` additionally depends on Amora 2.0 selecting a hosted-demo platform (`A2-14`) and on the
  Stage 1 privacy/consent and diagnostics gates in the Amora 2.0 program tracker.
- Acceptance for the project as a whole is the same as each milestone's acceptance column above,
  plus: no repository test ever sends live network mail; no terrarium/resident/sensor data appears
  in any template; and SMTP being disabled or misconfigured never removes `SETUP_TOKEN` recovery or
  invalidates already-verified sessions.

## Validation and limited live testing

- Every unit and route-level test uses a fake or in-memory stream Nodemailer transport. This is the
  only mail-delivery testing that runs in CI or any automated local-CI stage.
- A minimal live-send check is permitted **only** as manual, opt-in developer validation, using
  real SMTP credentials supplied outside source control (never committed, never logged), and only
  to confirm the mailer factory and connection-verify step work end-to-end against a real provider
  before a milestone is marked accepted. This mirrors the Amora 2.0 program's "SMTP fake transport
  and explicit minimal live test only when configured" validation rule.
- Focused validation per milestone follows the existing package scripts: targeted Jest tests for
  `lib/services/*` mailer logic, `npm test`, `npm run test:coverage:js` for changed backend surfaces,
  and `npm run check:design` / `npm run build:frontend` / `npm run test:coverage:frontend` for any
  changed UI. Security-sensitive milestones additionally require the security-review specialist.
- `npm run check:project-docs` and `npm run lint:md` apply to every change to this tracker.

## Rollback

- Stargate mail is optional end-to-end. Disabling SMTP configuration (or the mailer service itself)
  must not disable `SETUP_TOKEN` recovery, must not invalidate already-verified sessions, and must
  not block the first LAN Owner from using the app.
- Auth tokens and account/invite/role state remain entirely Auth-v2-owned, so the mail transport can
  be swapped, disabled, or rolled back without migrating any account state.
- The optional MTA profile (if adopted in `SG-05`) is itself opt-in and disabled by default;
  disabling it returns the app to talking to an external SMTP provider with no other behavior
  change.
- Rolling back any Stargate milestone leaves the Amora 2.0 auth/invite/role primitives untouched,
  since Stargate never owns that schema.

## Decision log

| Decision | Approved direction |
| --- | --- |
| Ownership boundary | Amora 2.0 owns Auth v2/roles/invite objects/passkeys/authorization/audit; Stargate owns generic SMTP transport, test-email diagnostics, and verification/invitation/recovery delivery + UX |
| Mail library | Nodemailer behind an injected mailer-factory service; SMTP remains provider-neutral |
| Link construction | Every email link is built only from a configured trusted base URL/origin, never from request-supplied host/origin headers |
| Token ownership | Auth v2 mints/stores/validates short-lived, single-use, hashed, purpose-bound tokens; Stargate only delivers the resulting message |
| First-owner policy | The first LAN Owner can use the app without SMTP and remains visibly unverified; `SETUP_TOKEN` stays their sufficient recovery path |
| Hosted-demo policy | Every hosted-demo invited/additional user requires email verification; Stargate SMTP is the only permitted isolated auth-system egress from the hosted deployment |
| Public signup | Remains disabled program-wide; Stargate never adds a self-service signup path |
| Optional MTA | At most one of Stalwart or docker-mailserver may be adopted, disabled by default, no open relay, license/security reviewed; both may be rejected |
| Welfare notifications | Out of scope for beta; Stargate never sends animal/welfare/monitoring alerts |
| Testing | All automated tests use fake/stream transports; live-send validation is manual, opt-in, and outside CI |

## Risk register

| Risk | Mitigation |
| --- | --- |
| Host-header injection produces a credible phishing link | Trusted-base-URL-only link construction; never derive from request headers |
| Account enumeration through recovery/verification/invite requests | Identical non-enumerating response shape and copy for match/no-match |
| SMTP credential leakage via logs, diagnostics, or UI | Environment/secret-only write-only credentials; reuse `lib/diagnostics-redaction.js` conventions; never rendered in forms or responses |
| Delivery failure silently reported as success | Explicit `queued`/`sent`/`failed` status on the underlying account/invite/reset record |
| Password reset leaves stale sessions active | Reset always revokes every active session through the Auth v2 hook |
| SMTP misconfiguration locks an Owner out | `SETUP_TOKEN` break-glass recovery is never gated by Stargate mail state |
| Optional self-hosted MTA becomes an open relay or unmaintained attack surface | Disabled by default; authenticated-submission-only; digest-pinned; license/security reviewed before adoption; may be rejected outright |
| Hosted-demo mail egress becomes a data-exfiltration path | Stargate SMTP is the sole permitted isolated egress from the hosted deployment; templates never include terrarium/resident/sensor data |
| Automated tests send real network mail | Every test uses a fake/stream transport; live-send checks are manual and outside CI |
| Stargate delivery starts before the Auth v2 hook boundary is stable | `SG-02` through `SG-04` and `SG-06` explicitly depend on Amora 2.0 `A2-08`; `SG-00`, isolated `SG-01`, and optional `SG-05` may proceed earlier after their listed prerequisites |

## High-need deferred follow-ups

| Follow-up | Owning tracker | Trigger to revisit |
| --- | --- | --- |
| Outbound email/push/webhook welfare notifications | Amora 2.0 / Stargate | Product deliberately changes from dashboard-only monitoring |
| Additional self-hosted MTA candidates beyond Stalwart/docker-mailserver | Stargate | Beta evidence shows the generic SMTP contract is insufficient |
| Public/anonymous hosted demo (removing the invite gate) | Amora 2.0 | Abuse/isolation/reset/cost/legal gates pass |
| Full formal legal/veterinary review of any future notification copy | Amora 2.0 | Required before any notification-adjacent feature is considered |

## Notes

- This tracker is one of six created in the single Amora 2.0 planning-only PR described in the
  Amora 2.0 program tracker; it becomes the durable source of truth for Stargate scope, decisions,
  dependencies, and evidence going forward.
- No time estimates are included; sequencing is dependency- and evidence-driven.
- 2026-07-19 handoff: SG-01/SG-02/SG-04 machinery is implemented, with invited activation dormant
  behind default-off `AUTH_V2_INVITED_ACTIVATION`; A2-04 local break-glass recovery is merged.
  Remaining release-gate items and owner authorization still precede enablement.
- Never commit SMTP credentials, live provider secrets, real recipient addresses, or any
  terrarium/resident/sensor data in this tracker or in Stargate's templates/tests.

## Portfolio reconciliation (2026-10-02)

- **Status:** Paused.
- **Delivered scope:** SG-01 (injected Nodemailer mailer), SG-02a/SG-02b (activation saga and `/accept-invite` page, dormant behind `AUTH_V2_INVITED_ACTIVATION`), SG-03 (invitation delivery), SG-04 (self-service password reset, merged in PR #293 at `ac9853ee` on 2026-07-18), token-page hardening, rate throttling, role-aware navigation, and Owner account disable/revoke.
- **Deferred / paused scope:** Pre-enablement release gate (multi-user audit, token-hardening review) and enabling `AUTH_V2_INVITED_ACTIVATION=1`; SG-00 (mail/MTA dependency spike, planned); SG-01 diagnostics follow-ups (connection-verify step, test-email action, sanitized error categories); SG-03 retry/status surfacing to invite UI; SG-05 (optional MTA profile); and SG-06 (hosted demo integration).
- **Next trigger:** Explicit owner authorization to execute the release gate and activate invited account registration.
