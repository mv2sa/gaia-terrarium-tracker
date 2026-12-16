# Dependency upgrade playbook

Repeatable procedure for landing npm, Python, Playwright, and runtime framework upgrades (including
consolidated Dependabot waves) without weakening Gaia's native toolset, BW-C20 provenance, visual,
or capacity-one CI queue contracts.

## 1. Scope and wave batching

- Group low-risk dependency updates (parsers, linters, test runners, build tooling) into one
  consolidated wave PR so full-gate capacity is spent once.
- Isolate major runtime framework upgrades (for example, Express) into their own follow-up wave so
  rollback boundaries stay narrow and merge conflicts with sibling feature worktrees stay minimal.
- Keep Dependabot PRs open as references until the consolidated replacement merges, then close them
  citing the landed PR and merge SHA.

## 2. Update manifests and run early compatibility checks

1. Run dependency installs under `umask 022` so checkout `node_modules` and `.husky/_` hooks are
   never group- or world-writable:

   ```sh
   (umask 022; npm install --no-audit --no-fund)
   ```

   To lock a specific Dependabot target version while keeping a `^` range in `package.json`, install
   the exact version first, restore the `^` specifier in `package.json`, and run
   `(umask 022; npm install --package-lock-only --no-audit --no-fund)`.
2. Do not treat `Public PR feedback (advisory)` as runtime proof. `.github/workflows/public-pr.yml`
   runs structural checks, web linters, frontend build/bundle, and Vitest, not the Node Jest corpus
   (`npm test`) or Playwright suites.
3. For pure-ESM dependency bumps (such as `parse5` v8), check three boundaries separately:
   - Production Node (`22.22.1` in local CI and the digest-pinned `Dockerfile` Node 22 image) supports
     synchronous `require(ESM)` from Node 22.12+.
   - Jest 30 on Node 22 still blocks `require()` of pure-ESM packages inside its VM sandbox; bridge
     via `tests/helpers/jest-node-environment.js` and `moduleNameMapper` only when needed, keeping
     production modules untouched.
   - Verify whether transitive devDependencies (such as `jsdom`) retain an older nested copy, and
     state that scope accurately in the PR description.
4. Run `npm run check:deadcode` and `npm run check:baseline` immediately after lockfile updates.
   New `knip` versions can flag previously undetected unused exports; resolve them cleanly in code
   or tests (avoiding unnecessary edits to BW-C20 frozen auth sources) and never add baseline entries.

## 3. Audit native payloads

When `package-lock.json` changes any optional native binding (`linux-x64-musl` alternatives for
`rolldown`, `lightningcss`, `unrs-resolver`, `@parcel/watcher`, `oxc-parser`, `oxc-resolver`,
`@resvg/resvg-js`, or `bare-*` prebuilds):

1. Inspect the installed JavaScript selector in `node_modules/` to confirm glibc Linux x64 still
   resolves the GNU sibling rather than the musl binary.
2. Update the exact `(name, version, binary, selector, selectorHash, integrity)` entry (plus
   optional `prefix` for nested installs and `glibcSuffix` for `linux-x64-glibc` siblings) in
   `scripts/local-ci/toolset-native-musl-pins.json` and keep `docs/agent/validation-evidence.md`
   in sync. `toolset-native.js` validates and hashes this data-only manifest. Bare prebuild
   declarations remain in the JavaScript coordinator code.
3. Verify every ELF seed in `node_modules/` classifies cleanly and run the focused toolset tests:

   ```sh
   node -e 'const p=require("path"),{nativeSeeds,classifyNativeSeeds}=require("./scripts/local-ci/toolset-native");console.log(classifyNativeSeeds(nativeSeeds([{path:p.resolve("node_modules")}]),{glibc:true}).payloads.length);'
   npx jest --coverage=false --runInBand tests/local-ci-toolchain-inputs.test.js tests/local-ci-toolset-prepare.test.js
   ```

## 4. Roll over BW-C20 `package.json` source-descendant provenance

Any edit to `package.json` changes `careContractDigest` for selections `v7`, `v8`, `v9`, `v10`, and
`v11_weight_preference`:

1. Keep every historical `pilot-writer-dispositions-*-source-descendant.js` module untouched.
2. Compute the new `package.json` Git blob, SHA-256, byte size, and `computeSourceContractBindings`
   tuples against the exact final `package.json`.
3. Add a deeply frozen successor module under `tools/blue-whale/bw-c20-durable-admission/` chained
   from the prior `reviewId` and register it in `pilot-writer-dispositions.js`.
4. Update the immediately preceding wave's test to read its historical `descendant()` Git blob
   instead of live `package.json`, and add the new wave's test.
5. Verify with:

   ```sh
   npx jest --coverage=false --runInBand tests/blue-whale-bw-c20-dependabot*care-source-descendant.test.js tests/blue-whale-bw-c20-keeper-source-bindings.test.js
   ```

## 5. Check Playwright and Chromium visual impact

1. Inspect `node_modules/playwright-core/browsers.json` to see whether Chromium or headless-shell
   revisions changed.
2. Never regenerate snapshots blindly or loosen pixel-ratio tolerances.
3. If an engine bump shifts specific snapshots (for example, font metrics or text wrapping):
   - Capture expected, actual, and diff PNGs with the prepared toolset's Chromium.
   - Obtain independent visual review confirming zero clipping, overlap, or layout regressions.
   - Share the actual comparisons for explicit Owner approval before refreshing only the approved
     baselines.
   - Commit approved `tests/visual/` updates with `DESIGN_REVIEWED=1` (as documented in
     [`../agent/gate-ladder.md`](../agent/gate-ladder.md)).

## 6. Worktree permissions, toolset preparation, and CI queue admission

1. Keep `umask 022` on `git checkout`, `git rebase`, and `npm ci`. Under a default `umask 002`
   shell, `git rebase` can re-materialize `package.json` or `package-lock.json` at mode `0664` and
   trigger `Toolset manifests changed; prepare explicitly` even with identical bytes. Strip group
   and world write bits on the owned worktree and its Git worktree metadata if needed:

   ```sh
   chmod -R go-w . "$(git rev-parse --absolute-git-dir)"
   ```

2. After any `package.json`, `package-lock.json`, `.husky/install.mjs`, or Python requirements
   change, retire the worktree's existing toolset and prepare a fresh one under `umask 077`:

   ```sh
   node scripts/local-ci/toolset-prepare.js --retire
   (umask 077; node scripts/local-ci/toolset-prepare.js \
     --node-distribution /absolute/path/node-v22.22.1-linux-x64.tar.xz)
   ```

   Supply `--shellcheck` and `--hadolint` only when those trusted system binaries are absent.
3. **Coordinator parity check (`scripts/local-ci/toolset-native.js`):**
   - Musl-pin-only changes to `toolset-native-musl-pins.json` do not trigger
     `GAIA_QUEUE_COORDINATOR_SKEW`; both manifests must independently validate. Coordinator
     JavaScript, including `toolset-native.js`, still requires byte parity.
   - For branches that change coordinator files, confirm the live queue is completely idle
     (`active: null`, zero queued items, `admission.status === 'clear'`) and run direct native
     validation against a private disk-backed scratch directory (which acquires the same host-wide
     heavy-run lease and preserves capacity one):

     ```sh
     (umask 022; npm run ci:all -- --scratch-parent /absolute/private/disk-backed/scratch)
     ```

     Add `DESIGN_REVIEWED=1` when approved `tests/visual/` baseline updates are included.
   - After a coordinator-touching PR merges to `master`, advance the dedicated `serviceCheckout` to
     merged `master` while the queue is idle (no Dagu service restart is needed for code-only
     worker sync) and confirm `node scripts/local-ci/queue/cli.js profile-verify --json` passes so
     subsequent branches enqueue cleanly.

## 7. Independent review, push, merge, and closeout

1. Run independent read-only architecture and security reviews before the final full gate, and renew
   review on any post-review code delta.
2. Use `GAIA_PRE_PUSH_STRICT=1 git push` with matching `DESIGN_REVIEWED` and a disk-backed `0700`
   `TMPDIR` for exact receipt reuse. [Publish full CI](testing.md#publish-full-ci) on the PR head.
3. After GitHub checks pass and the PR merges, close superseded Dependabot PRs, fast-forward local
   `master` only while no CI queue run is active, and remove merged branches and temporary scratch.
