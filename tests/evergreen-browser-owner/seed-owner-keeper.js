'use strict';

// Pre-serve fixture seeding for the isolated Evergreen EV-03 owner-authority browser journeys
// (playwright.evergreen-owner.config.js): EV-03A Keeper -> Owner promotion
// (owner-promotion.spec.js) and EV-03B Demote/Remove-access/Restore/self-redirect
// (owner-authority-transitions.spec.js) share this one server/fixture. Must run BEFORE
// `node server.js` starts, mirroring tests/evergreen-browser/seed-occupied-fixture.js's own
// pre-boot pattern, because these suites need Local Auth ENABLED with real accounts already
// present -- unlike the other isolated Evergreen browser server, which explicitly runs with
// LOCAL_AUTH_ENABLED=0. Writing the Local Auth state file directly with the same exported helpers
// lib/local-auth.js itself uses (createPasswordRecord/normalizeState/saveState/authStatePath)
// keeps this fixture correct independent of activation timing, and avoids needing the invitation/
// email flow just to get every account these journeys need.
//
// Four Owners (owner-1..4) plus a fifth (owner-5), a sixth (owner-6), and two Keepers (keeper-1
// active, keeper-2 pre-disabled) keep every spec's mutations disjoint so file execution order
// never matters: owner-promotion.spec.js only ever logs in as/touches owner-1 ('owner') and
// keeper-1; owner-authority-transitions.spec.js logs in as owner-2 ('secondowner') as the acting
// Owner for its non-self demote/remove/restore tests (demoting owner-3, removing owner-5's access,
// restoring keeper-2), logs in as owner-4 ('fourthowner') for its definite (unambiguous) self-
// action test, and separately logs in as owner-6 ('sixthowner') for its ambiguous (route-aborted
// confirm response, then real 401 roster reconciliation) self-action test -- owner-1 and owner-2
// remain untouched active Owners throughout so the sole-active-Owner denial never fires. Splitting
// the acting Owner between owner-1 (promotion) and owner-2 (EV-03B) also keeps each actor's own
// re-auth attempts under the server's real per-actor rate limit (`reauthActorLimiter`, maxAttempts:
// 5 per 5 minutes in server.js) across this shared long-lived test server -- these are real backend
// limiters exercised end to end, not mocked, so the fixture itself has to respect them. keeper-2
// starts disabled so the Restore access dialog has a real target without the test itself first
// performing a live Disable round trip.

const fs = require('fs');
const path = require('path');
const {
  authStatePath,
  createPasswordRecord,
  normalizeState,
  saveState
} = require('../../lib/local-auth');

const tempDir = path.join(__dirname, '..', '.tmp', 'evergreen-browser-owner');
const notesDir = path.join(tempDir, 'notes');

const OWNER_PASSWORD = 'owner-password-123!';
const KEEPER_PASSWORD = 'keeper-password-123!';

// Fixed (not `crypto.randomUUID()`-generated) UUIDv4 literals: this module is required both by the
// webServer subprocess that writes the actual seeded file AND, separately, by each spec file (a
// different Node process) that only wants OWNER_PASSWORD/the exported ids -- a per-call random id
// would silently desync from what the server subprocess actually persisted. The Owner-authority
// revocation saga's operation-linkage schema (lib/owner-authority-schema.js) requires actor/target
// ids to be exact UUIDv4 strings (matching how every real account id is minted via
// `crypto.randomUUID()` in lib/local-auth.js), so plain slug-style ids only work for EV-03A
// promotion (a direct write with no operation-schema validation) -- keeper-1 keeps its existing
// slug id because owner-promotion.spec.js already asserts on it and promotion never validates id
// format, but every account that can act as an EV-03B demote/remove-access/self-action actor or
// target needs a real UUID.
const OWNER_1_ID = '31aafa08-4a4c-41c5-9ef7-1678248e13da';
const OWNER_2_ID = '6e89544e-08b4-48fa-932e-9407a7c4d2f2';
const OWNER_3_ID = 'ca4662d4-1ba7-411b-92c8-984001deb34b';
const OWNER_4_ID = 'feee6907-0e7a-49a4-9453-e5b02a3209ae';
const OWNER_5_ID = 'd83175ba-d680-4a22-b6cb-1a673d28c639';
const OWNER_6_ID = '4b6a5f0b-9e4b-4a6d-9d2a-2f2f0d5a5c11';
const KEEPER_2_ID = 'd85967a7-7a3a-4752-a463-4d6bc2a74544';

function seedAuthState() {
  const now = '2026-01-01T00:00:00.000Z';
  const owner = (id, username) => ({
    id, username, email: `${username}@example.test`, role: 'owner', createdAt: now,
    password: createPasswordRecord(OWNER_PASSWORD)
  });
  const keeper = (id, username, extra = {}) => ({
    id, username, email: `${username}@example.test`, role: 'keeper', createdAt: now,
    password: createPasswordRecord(KEEPER_PASSWORD), ...extra
  });
  const state = normalizeState({
    users: [
      owner(OWNER_1_ID, 'owner'),
      owner(OWNER_2_ID, 'secondowner'),
      owner(OWNER_3_ID, 'thirdowner'),
      owner(OWNER_4_ID, 'fourthowner'),
      owner(OWNER_5_ID, 'fifthowner'),
      owner(OWNER_6_ID, 'sixthowner'),
      keeper('keeper-1', 'keeperkim'),
      keeper(KEEPER_2_ID, 'disabledkeeper', { disabled: true })
    ]
  });
  const filePath = authStatePath(notesDir);
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  saveState(filePath, state);
}

// Seeding is gated behind `require.main === module` (only true when the webServer's own bootstrap
// command runs `node seed-owner-keeper.js` directly) rather than firing as a side effect of the
// plain `require()`. Every spec file also needs this module's exported password/id constants, and
// each spec file runs in its OWN Playwright worker process -- an unguarded top-level side effect
// would re-seed (and silently wipe every prior test's mutations from) the SAME already-running
// shared server's state file a second time as soon as a second spec file's worker loads it.
if (require.main === module) {
  fs.mkdirSync(notesDir, { recursive: true });
  seedAuthState();
}

module.exports = {
  OWNER_PASSWORD,
  OWNER_3_ID, OWNER_4_ID, OWNER_5_ID, OWNER_6_ID
};
