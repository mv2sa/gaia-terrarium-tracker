# Local Auth and passkeys

Feature-specific design/UI contract for the server-rendered Local Auth surfaces and the Auth v2
passkey enrollment/sign-in surfaces. This extends the shared system in
[`DESIGN.md`](../../DESIGN.md) — read that first for tokens, accent semantics, focus/keyboard
rules, and the generic forms/validation contract that Local Auth reproduces below.

## Local Auth surfaces

The interim Local Auth screen may be server-rendered before the main app shell loads, but it should still use the dark forest/glass visual language, no-store cache headers, a strict per-response nonce-based Content-Security-Policy (`default-src 'none'`; inline script/style authorized only by that per-response nonce with `'strict-dynamic'`; `connect-src 'self'`; `form-action 'none'`; `frame-ancestors 'none'`; `base-uri 'none'`), one primary CTA, and explicit setup-token copy that points users to the local file path without printing the token. First-admin setup collects a validated email, username, password, and password confirmation; password inputs include minimalist inline SVG visibility toggles with accessible open/closed labels, and user-facing password copy only states requirements such as minimum length. Production auth gates protect API, media, and app-shell routes; any `/style-guide` bypass must be test-only.

### Sign-in, first setup and status checks

On `/login`, the brand and heading identify the page. The primary action says **Sign in** for a
configured installation and **Create account** for first setup. Show the 12-character minimum
only when choosing a new password. The first-admin username is 3–120 characters, starts with a
letter or digit and accepts ASCII letters, digits, dots, underscores, `@` and hyphens. Invalid
usernames are rejected before the server checks the setup token or charges a setup attempt.
The Local Auth routes bound email, username and recovery identifier input to 320 characters
before normalization. Individual fields can have tighter rules. Password whitespace stays intact.

`/login` and `/recover` wait for a successful `/api/auth/status` response with boolean
`configured` and `authenticated` values before accepting a submission. An unavailable status
cannot switch sign-in to setup. **Recheck sign-in status** repeats only the read, keeps inputs
for the same form and returns focus to the first enabled field. A change of sign-in mode clears
the old form. An existing session redirects to `/`. Recovery before setup redirects to `/login`.

The password forms block duplicate submissions while busy. The 15-second request deadline
includes reading the response body. A lost or unreadable response leaves a way to retry or
check the result. Gaia never automatically repeats a password write.

Passkey sign-in gives each options and verification request 15 seconds, including reading the
response. The device prompt has its own timeout. An unsuccessful attempt restores both sign-in
controls. If verification may have succeeded, **Recheck sign-in status** checks the result
without repeating the ceremony.

### Pre-auth passkey sign-in modules

The server-rendered Local Auth page must load its passkey sign-in coordinator and the pinned browser
module dependency tree before a session exists. Local Auth therefore exempts exactly these paths, and
only for `GET` or `HEAD`:

```text
/app/domain/passkey-signin.js
/vendor/simplewebauthn-browser/index.js
/vendor/simplewebauthn-browser/helpers/base64URLStringToBuffer.js
/vendor/simplewebauthn-browser/helpers/bufferToBase64URLString.js
/vendor/simplewebauthn-browser/helpers/browserSupportsWebAuthn.js
/vendor/simplewebauthn-browser/helpers/browserSupportsWebAuthnAutofill.js
/vendor/simplewebauthn-browser/helpers/identifyAuthenticationError.js
/vendor/simplewebauthn-browser/helpers/identifyRegistrationError.js
/vendor/simplewebauthn-browser/helpers/isValidDomain.js
/vendor/simplewebauthn-browser/helpers/platformAuthenticatorIsAvailable.js
/vendor/simplewebauthn-browser/helpers/toAuthenticatorAttachment.js
/vendor/simplewebauthn-browser/helpers/toPublicKeyCredentialDescriptor.js
/vendor/simplewebauthn-browser/helpers/webAuthnAbortService.js
/vendor/simplewebauthn-browser/helpers/webAuthnError.js
/vendor/simplewebauthn-browser/methods/startAuthentication.js
/vendor/simplewebauthn-browser/methods/startRegistration.js
/vendor/simplewebauthn-browser/types/index.js
```

The registration method and its helpers remain in the exact allowlist because the pinned vendor entry
module re-exports them and the browser must traverse that static dependency graph. This is not a
`/app`, `/vendor`, or arbitrary static-file bypass. Unlisted modules and static assets remain protected,
non-GET/HEAD methods remain protected, and a missing injected allowlist safely means no pre-auth module
is exempt.

Local Auth forms follow the shared form-validation contract from
[Forms → Validation and error indication](../../DESIGN.md#validation-and-error-indication) in
DESIGN.md, but because the strict CSP forbids importing `public/app/core/form-validation.js`, the
behavior is reproduced by **nonce-inlined** helpers in `lib/services/auth.js` and
`lib/local-auth-form-scripts.js`. On submit, mark every invalid field (`aria-invalid`, the
`.field-invalid` outline and a linked `.auth-field-error` message) and focus the first one.
Validate required fields, the setup username and email, and new password length and confirmation.
Attach a mismatch to the confirmation field. Recheck on blur and clear each error on correction.
Preserve password whitespace. Server errors about credentials, accounts and tokens stay generic
and form-level. A successful reset request uses the separate `#auth-success` status. Every auth form
(including `/reset-request`) carries `novalidate` so native browser bubbles cannot collide with the
inline indication.

Every server-rendered Local Auth surface opens its card with the same compact Gaia mark the main
app's loading splash uses plus a **Gaia Terrarium Tracker** eyebrow,
centered above the heading.
`scripts/build-brand-assets.js` derives the large exact inline compact payload from `brand/gaia/compact.svg`, and
syncs that exact markup into the splash while `lib/services/auth.js` consumes the generated module. The large payload is intentional: it preserves the owner-approved artwork under strict CSP without an image request. The mark remains
decorative because the adjacent eyebrow names the product. It is deliberately inline under the
unchanged strict CSP: auth never relaxes `img-src` and never requests an external logo. `/favicon.svg`
is the sole new exact unauthenticated asset exemption and is served with `Cache-Control: no-store`;
no broader brand-asset path is exempt.

### Gaia identity assets

The three editable product marks are `brand/gaia/full.svg`, `brand/gaia/compact.svg`, and
`brand/gaia/micro.svg`. Reserve full for placements at least 96px wide; compact is the 64/32px
role and micro is the 16px role. The favicon family uses micro at 16 and compact at 32. The pinned
deterministic build-time rasterizer produces raster derivatives; no runtime generation is allowed.
`scripts/build-brand-assets.js` checks output by default and writes only with `--write`/`--sync`.
Each file write is atomic, while the whole family is checked for drift; it publishes generated
public copies, inline markup, and the favicon family.

### Owner recovery on the host

The `/recover` break-glass reset screen is a server-rendered peer of `/login` and shares its
markup contract, dark forest/glass styling, no-store headers, one-primary-CTA layout, and
password-visibility toggles rather than a second visual language. It asks for the current
setup token read locally from `NOTES_DIR/setup-token.txt`, plus the owner's email or username and
a new password/confirmation, and states plainly that completing the reset signs out every session
for that account and immediately replaces the setup token in the same file — never printing either
token on the page. Submission shows an inline busy state on the single CTA, a generic error for an
invalid token or account (matching setup/login's non-enumerating convention rather than a distinct
error style), and a success state that hides the form and redirects to `/login`. Like `/login`, it
must not overflow horizontally on narrow viewports. If credentials committed but marker cleanup is
still pending, the success state says so without presenting the reset as failed and explains that
cleanup retries on the next recovery check or server restart. Enrolled passkeys remain registered.
If recovery cannot be confirmed, try signing in with the new password before retrying.

### Invitations and email recovery

`/accept-invite`, `/reset-request` and `/reset-password` share the `/login` card, brand mark,
no-store headers, password visibility controls where applicable, one primary action and narrow
screen layout. Invitation and reset links carry the token in the URL fragment (`#token=`).
The browser omits the fragment from the page request. The page reads it locally, attempts to
remove it from the current history entry with `replaceState`, and sends the token only in the
activation or reset POST body. Both pages set `Referrer-Policy: no-referrer`. Never interpolate
the token into HTML. After a reload, reopen the full link from the latest email.

**Invitations.** Password activation requires Local Auth, `AUTH_V2_ENABLED=1` and
`AUTH_V2_INVITED_ACTIVATION=1`. The [Owner chose to wait for activation](https://github.com/mv2sa/gaia-terrarium-tracker/pull/113#issuecomment-7971708808).
With email configured, Gaia declines issuance before creating the invitation or sending mail
when activation is unavailable. The Owner can issue a fresh invitation after activation is enabled.
Existing non-email verification hooks remain available. The receipt separates `activationAvailable` from delivery status;
legacy pending verification alone does not grant sign-in. The page strips the fragment even when
activation is unavailable, hides the form and directs the recipient to the Owner. A missing token
also hides the form. With activation available, **Activate account** submits a new password and
confirmation to `/api/auth/invitations/activate`. Only a confirmed activation hides the form and
redirects to `/login`. For an invalid invitation, reopen the latest link or ask the Owner for a
new one. If the response was lost, try signing in first.

**Requesting a link.** **Forgot your password?** opens `/reset-request`. **Send reset link**
submits an email or username to `/api/auth/reset-request`. A successful `{ requested: true }`
receipt says: “Request received. If email recovery is available for this account, check your
inbox for a reset link.” This response is identical regardless of account existence, email
configuration or delivery. Offline, timed-out, unsuccessful or malformed responses leave the
form available for retry, with no confirmation. A storage error returns a generic unavailable
response. Only a definitive token rejection identifies an invalid or expired reset link.
Owners with host access can use `/recover`.

**Using a link.** **Reset password** submits the new password and confirmation to
`/api/auth/reset-complete`. A missing or expired link hides the password form and focuses
**Request a new reset link**. Success signs out every session for that account, leaves enrolled
passkeys registered and directs the user to sign in. If the response was lost, try the new
password before retrying. Credential and link failures never identify an account.

### Passkey enrollment in Settings

An authenticated Owner can enroll a passkey in Settings → Data & Support (`#passkeys-section`).
Registration and sign-in are independently gated. When sign-in is off, the card explains that
the Owner can enroll now and continue using their password. When enabled, either method is
available. Signing out keeps enrolled passkeys. The enrollment ceremony never creates a login
session. See `docs/better-auth-passkeys-plan.md` for the separate rollout decisions.

The card reads `GET /api/auth-v2/passkey/capability`. A failed or unavailable check, or
`registrationEnabled` other than `true`, keeps the section hidden. With registration enabled, a
200 with `secureContextEligible: false` shows the server's own explanation (HTTPS/localhost
requirement) via `renderEmptyState()` instead of an enroll control. The server's
`secureContextEligible` is derived only from its configured `BETTER_AUTH_BASE_URL`, not the
browser's actual origin, so the card additionally gates on the browser's own
`window.isSecureContext` (injectable in `loadPasskeyCapability()`, mirroring the `importDomain`
seam): a keeper reaching the app over a plain-HTTP LAN/Tailscale address while the server happens
to be configured with a loopback base URL sees the same empty state ("Passkeys need a secure
connection — use https:// or a localhost address. Sign in with your password.") instead of a dead
Enroll button that could never complete a WebAuthn ceremony from that origin. Only when both the
server AND the browser agree the origin is eligible does the single `.primary` **Enroll a passkey**
button appear. The WebAuthn ceremony (`public/app/domain/passkey-registration.js`) is pure/injectable
and reuses the same sanitized error-code language for server rejections (rate-limited, flag off) and
browser ceremony failures (user-canceled, unsupported browser, already-registered device) — never a
raw `DOMException` message. A 403 from either the options or verify endpoint is copy-mapped by its
error `code`, not by status alone: an explicit `FORBIDDEN` code means the enrolling account itself
is not the Owner ("Only the Owner account can enroll a passkey."), while `PASSKEY_ORIGIN_REJECTED`
*or no code at all* (the cross-origin mutation guard's `{error: '...'}` body has no `code`) means the
origin itself cannot complete the ceremony ("This address can't enroll passkeys. Open the app from
its exact configured secure address (`https://…` or `http://localhost`).") — conflating the two would
send an Owner chasing a nonexistent role problem when the real fix is the address in the browser's
URL bar. `public/vendor/simplewebauthn-browser/` vendors the real
`@simplewebauthn/browser` ESM source (byte-verified against the pinned npm package by
`scripts/verify-vendor-simplewebauthn.js`, mirroring the Chart.js vendoring pattern) so the
ceremony can `import { startRegistration }` from a real relative path that both the native-ESM
browser runtime and the Vite build resolve identically; `public/app.js` bridges it through the same
`callWindowUi()` window-override convention as `showConfirmDialog`/`renderEmptyState`, so it stays
testable without mocking a vendor path directly.

Demo Mode never enrolls a real passkey: the enroll control lives in `#passkeys-live-controls`,
which the `DEMO_GLOBAL_SURFACES` pattern (`backup-restore/index.js`) hides in favor of
`#passkeys-demo-unavailable`, consistent with the Arcadia isolation contract. The capability check
itself is safe to run in Demo Mode because it is unauthenticated, Owner-agnostic trusted-config
eligibility with no session/credential data — that is what lets the section hide correctly for an
Auth-v2-off install everywhere, not just outside Demo Mode.

### Passkey sign-in (`/login`)

The server-rendered `/login` page (Amora 2.0 A2-09.3d) offers a **Sign in with a passkey** control
that is additive and visually secondary to the password form: it renders as an outlined pill
(`.auth-secondary`, using the same `--auth-border`/`--auth-control-bg`/`--auth-radius-pill` tokens as
the password-visibility toggles) directly below the primary `.auth-submit` **Sign in** button and
above the existing "Forgot your password?" link, so password sign-in stays the first-class,
unambiguous default action. The control is in the same `login-only` group as that link (hidden
outright during first-run setup) and additionally starts `hidden` in markup; only the passkey module
script ever removes that attribute, and only once `GET /api/auth-v2/passkey/capability` reports
`available`, `signinEnabled`, and `secureContextEligible` are all true for this origin AND the
browser's own `window.isSecureContext` is true — the pure `shouldRevealPasskeySigninButton()` helper
in `public/app/domain/passkey-signin.js` combines both so the same client-vs-server secure-context
mismatch described above for the enrollment card (server `secureContextEligible` reflects its
configured `BETTER_AUTH_BASE_URL`, not this browser's actual LAN/Tailscale origin) cannot leave a
dead "Sign in with a passkey" button visible either. Any import/network/capability failure leaves
the button hidden with no error shown — there is nothing actionable for the keeper to do, and the
password form is entirely unaffected.

Each successful status recheck reevaluates sign-in availability, including a transition from
first setup to sign-in. The browser must expose `PublicKeyCredential` and the corresponding
credential operation (`get` for sign-in and confirmation, `create` for enrollment). A secure
context alone cannot establish support.

Clicking the button disables it, sets `aria-busy="true"`, and shows `Waiting for your device…`
(matching the enrollment card's ceremony-in-progress copy) while
`public/app/domain/passkey-signin.js` runs the sign-in ceremony against the unauthenticated
`POST /api/auth-v2/passkey/signin/options` and `POST /api/auth-v2/passkey/signin/verify` endpoints
via the vendored `@simplewebauthn/browser` `startAuthentication`. Success redirects to `/` exactly
like a successful password login (the server has already set the session cookie). Failure restores
the button and shows one sanitized message in the existing `#auth-error` region — never a raw
`DOMException` or server error body — using the same non-enumerating language for an unrecognized
credential ("That passkey didn't match an account here. Try again, or sign in with your password.")
regardless of whether the passkey was simply wrong or unknown. Sign-in is public (there is no Owner
check on this path at all), so every 403 here — whatever the code, or no code — is copy-mapped as an
origin problem ("This address can't sign in with passkeys. Open the app from its exact configured
secure address."), never an Owner-role message. `passkey-signin.js` mirrors
`passkey-registration.js`'s structure and error-mapping conventions (pure, fully-injectable, never
throws) but is a distinct module because sign-in and enrollment are separate, independently-gated
server capabilities (`AUTH_V2_PASSKEY_SIGNIN` vs. `AUTH_V2_PASSKEY_REGISTRATION`).

## Keeper authority and continuity (Evergreen EV-03)

An active Owner has canonical `Owner` role, is enabled, not removed, and not `revocation_pending`;
corrupt non-empty roles fail closed. Owner-management requires a five-minute, single-use,
memory-only grant bound to actor/session/target, exact action/final role, and authority revision.
Restart, logout, revocation, authority change, or first use invalidates it; it is never stored in
cookies, URLs, local storage, logs, or the journal. Password re-auth verifies Local Auth password.
Passkey re-auth is a dedicated assertion ceremony that mints no Local Auth login session, and its
transient Better Auth session is revoked before issuing the grant.

Co-Owners use existing Keeper invitation/activation followed by fresh-re-auth promotion. Direct
Owner invitations are out of scope and Demo cannot be promoted. Promotion is a direct serialized
role transition, not a revocation saga: it preserves the active Keeper's sessions, reset tokens, and
passkeys. Demote means Owner → active Keeper;
remove access means Owner → disabled Keeper tombstone. Neither physically deletes users or password
records; both revoke sessions, reset tokens, and passkeys. Re-enable/re-promote requires a fresh
Owner operation and the UI never says **Delete Account**.

Pending denial covers password login, session resolution/start-session, reset request/completion,
setup-token recovery, passkey sign-in/registration, invitation accept/activation/reconciliation,
promotion, and re-enable. Public errors remain generic; machine auth, sensors, schedules, and
camera/report processing continue unaffected. Self-removal requires another active Owner; after
pending commits, every success or `202` clears `tt_session` and redirects to login with truthful
pending-cleanup copy. Recovery runs before authenticated traffic and retries by operation ID, not
the consumed grant; invalid journals keep Owner mutation closed and the target cannot self-retry.

Audit retains request, final-Owner denial, pending, completion, retry/failure, and self-removal
events under the existing 90-day/10-MiB limits. This nonportable local audit may record opaque Local
Auth actor/target IDs, operation ID, and role transition only; it never records email, username,
display labels, portable account identifiers, ceremony data, tokens, or credential IDs. Continuity labels
are explicitly entered historical evidence, never authorization or inferred account identity.
Immutable snapshots retain event ID, timestamp, transition kind, and actor/subject labels only;
restore never creates an account, credential, session, role, or authorization, and private label
preferences are not portable.

### Promote to Owner UI (Evergreen EV-03A)

Settings → Data & Support → **Account Management** renders every account's explicit continuity
`display_label` as its own line, only when the roster response actually sent a non-empty string —
never a substitute for the account's real username/email login identifier shown above it. A
secondary **Promote to Owner** control renders only for an active, enabled Keeper row — never
Demo, a disabled account, or an existing Owner; direct Owner invitation stays out of scope. Both
the label and the control are decorated onto the existing roster rows by a separate lazy-loaded
module (`public/app/features/settings/account-promotion.js`, imported only via dynamic `import()`
from `account-management.js`'s own render step) so the promotion flow's request/ceremony
orchestration never weighs down the main app bundle chunk.

Promote to Owner opens one accessible, focus-trapped, three-step dialog with exactly one primary
CTA per state:

1. **Continuity labels** — required Actor and New Owner display-label fields (`<=120` UTF-8 bytes,
   the shared Redline validation/focus contract), with copy stating plainly that these labels
   become part of a historical continuity record and do not grant access by themselves. Continue
   is the sole primary action.
2. **Re-auth** — password re-auth is always offered; passkey re-auth appears only when the shared
   passkey capability check (`public/app/domain/passkey-signin.js`'s
   `fetchPasskeySigninCapability`/`shouldRevealPasskeySigninButton`, reused as-is because the same
   `AUTH_V2_PASSKEY_SIGNIN` flag gates both) reports it available for this origin. Neither option
   is preselected or styled primary — this state has no primary CTA. The password field is cleared
   immediately after every request, success or failure, and copy never uses login/session wording
   because this ceremony mints no Local Auth session. The vendored `startAuthentication` ceremony
   loads lazily only if the keeper actually picks the passkey option.
3. **Review & confirm** — exact target identity, both entered labels, the Keeper → Owner role
   change, and explicit copy that existing login credentials, sessions, and passkeys are
   preserved. Confirm promotion is the sole primary action.

The re-auth grant is held only in the promotion module's own in-memory state — never written to
DOM text, `localStorage`, a URL, or a log — and is discarded on cancel, on any error, on success,
and whenever a fresh server read shows the authority revision has moved on since the grant was
issued. Every request re-reads the live roster (`GET /api/auth/accounts`) rather than trusting a
cached value, both to bind requests to a genuinely current authority revision and to re-confirm
target eligibility. Any promotion denial (400/403/409, matching the server's own generic
`PROMOTION_DENIED` copy) discards the grant, reloads the roster, and returns to the re-auth step
rather than retrying silently; a network error at final confirm is ambiguous because the response
may have been lost after commit. The client immediately reads the fresh roster: an Owner target with
the submitted explicit label and advanced revision is reconciled as success; an unchanged eligible
Keeper at the same revision cannot exclude a delayed commit. Discard the grant, leave an
uncertainty message and require a fresh action. Ordinary success and reconciled success await the visible roster render
before closing, then restore focus to a surviving target row or the Account Management heading/retry
control. Closing at any step
(×, Cancel, Escape, or backdrop click) needs no discard-changes prompt because every field is
modal-local; it never touches unrelated Settings forms.

### Revoke, remove, and re-enable (Evergreen EV-03B)

Local Auth v3 migration canonicalizes legacy blank/admin Owners before owner-management writes.
Demotion and remove-access use one install-scoped authority queue and a strict durable saga: the
operation records its ID, actor/target, exact requested final state, prior authority state,
phase/checkpoints, timestamps, and outboxes. The queue is the sole writer; each operation has one
exact state, rolls forward after its pending commit, and is recovered on restart by operation ID.
Invalid journal/pending combinations keep Owner mutation closed. Completed operations are pruned
under the bounded retention policy.

The pending commit validates actor, target, authority revision, and final active Owner count,
consumes the grant, marks the target `revocation_pending`, and publishes continuity outbox
snapshots plus durable audit lifecycle events. Better Auth sessions and passkeys for the target are
cleaned up through the pinned adapter while Better Auth user/account rows remain. Audit records
cover request, final-Owner denial, pending, completion, retry/failure, and self-removal; they retain
only opaque Local Auth IDs, operation ID, and role transition. Continuity snapshots retain event ID,
timestamp, transition kind, and explicitly entered actor/subject labels: historical evidence, never
authorization or inferred identity.

Demote, remove-access, and re-enable bindings each expire after exactly five minutes, are single-use,
memory-only, and bind actor/session/target/action/final role/authority revision. Re-enable is
grant-bound to the intended target and final role. The legacy PATCH remains disable-only; it cannot
perform demotion, removal, or re-enable. Pending operations return `202` with status/retry semantics
to an eligible active Owner, and retry uses the durable operation ID rather than the consumed grant.

Pending denial covers password login, session resolution/start-session, reset request/completion,
setup-token recovery, passkey sign-in/registration, invitation accept/activation/reconciliation,
promotion, and re-enable. Self-removal requires another active Owner; after the pending commit every
success or `202` clears `tt_session` and redirects to `/login` with truthful pending-cleanup copy.
Machine auth, sensors, schedules, and camera/report processing remain available while human auth
recovery is closed.

Owner management exposes demote, remove access, re-enable, pending retry, and self-removal flows;
the frontend reconciles pending status and redirects a removed account to login. The UI never uses
the phrase **Delete Account**.

Account, reauthentication and passkey requests are independent of the selected enclosure.
Verified session scope distinguishes Demo from a real enclosure whose ID starts with `demo-`.
Each confirmation starts with fresh controls; cancelling while a response is pending leaves the
next dialog usable. Opening a different dialog supersedes the earlier roster request. A change
of Owner or entry into Demo retires the pending action. Late options cannot start a device
prompt, cancel a newer prompt or submit verification. An uncertain disable offers a roster
read before another explicit action.

A pending or failed foreground identity check holds account actions. A failed initial read can
establish the first verified identity on retry after checking the workspace. A subsequent
identity mismatch requires reload. Focus returning from an owned device prompt can finish
that attempt after verifying the same Owner. Leaving the page or losing scope cancels it.
For a dismissed confirmation, focus returns to Account Management. **Recheck account** retries
the identity check without submitting a change. The focused retry stays in place while checking
and after another failure. Repeat activation during the check does nothing. If focus is still
on Retry when the check succeeds, it moves to the Account Management heading. A successful check refreshes the roster and
passkey controls in open Settings, including when startup verification delayed the first load.
The keeper must make a new choice.
Password and passkey confirmation share one attempt per dialog, including while the authority
revision is loading. A request already sent can still commit during a foreground check. Gaia
discards the old controls but reconciles that receipt for the same verified Owner, including
pending operation tracking and self-removal sign-out. It never resends the change. A confirmed
account or Demo switch discards the receipt.
If a foreground check confirms sign-out during a self-demotion or self-removal, Gaia returns
to sign-in without inferring whether the change committed. Account changes and roster reads
have a 15-second deadline including the response body. A timeout leaves the outcome uncertain
and permits a fresh roster check without repeating the write. HTTP gateway timeouts follow
the same rule. A recognized pre-write refusal keeps its recovery guidance. A roster refresh
cannot supersede the separate sign-out check. If verification
finishes during a cancelled device prompt or a rejected request, restore both confirmation
methods only for the same verified Owner. A failed identity check dismisses the dialog and
restores focus to Account Management.
If another account dialog replaces enrollment for the same verified Owner, the passkey card
remains available. A concurrent roster refresh cannot replace the result of a disable action
with an older active row.

Disabling an account or committing Owner removal signs out its sessions and retires its closed-tab
alert subscriptions. Startup reconciles verified account eligibility even while monitoring is
paused. Missing or unconfigured Local Auth storage supplies no authority to prune browsers.
Pending demotion preserves enrollment for the eventual Keeper while blocking delivery and new
enrollment. Pending removal retires enrollment. A timed-out change may still complete after a
roster read. Do not repeat confirmation with the same grant.
If storage prevents retirement, the Owner sees **Alert cleanup pending** separately from
the account result. If the roster is unavailable at startup, the server retries locally even
while monitoring is paused. It waits for verified eligibility before pruning any subscriptions.
If a directory sync fails after replacement, the next cleanup
must confirm durable storage even if no rows remain to remove. After a server restart, Gaia
syncs the directory before it clears the warning or restores Keeper access. This local check
does not contact a device or rewrite the saved subscriptions.
Restoring access does not re-enroll the old browsers. See [monitoring incidents](buzz-monitoring-incidents.md).
