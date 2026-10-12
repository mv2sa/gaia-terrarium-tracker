// ESLint flat config (Project Sane Tiger).
//
// Deliberately small, high-signal ruleset to complement knip and catch the bug classes that have
// actually bitten this repo (e.g. a dropped `const` creating an implicit global). Now BLOCKING:
// `npm run lint:js` runs in the node-tests CI job (findings fail the build). Do not grow the ruleset
// aggressively; add rules only when they pay their keep.

import globals from 'globals';

const rules = {
  'no-undef': 'error',
  'no-unused-vars': ['error', {
    args: 'none',
    ignoreRestSiblings: true,
    // `_`-prefixed names are the established "intentionally unused" convention (positional
    // destructuring placeholders, deliberately-ignored caught errors, etc.). Exempt them so the
    // rule only flags genuinely dead bindings.
    varsIgnorePattern: '^_',
    caughtErrorsIgnorePattern: '^_',
    destructuredArrayIgnorePattern: '^_'
  }],
  'no-var': 'error',
  'prefer-const': 'error',
  'eqeqeq': ['error', 'smart'],
  'no-implicit-globals': 'error'
};

export default [
  {
    ignores: [
      'node_modules/**',
      'dist/**',
      'coverage/**',
      // Runtime bind-mount data can be owner-private and is never first-party source.
      'data/**',
      'public/index.css',
      '**/*.min.js',
      // Vendored third-party source (byte-verified against the installed npm package by
      // scripts/verify-vendor-simplewebauthn.js); not first-party code to lint.
      'public/vendor/**',
      'public/app/module-entry.js',
      // Tests are linted in a later pass (plan: "scope to source first, tests later").
      'tests/**',
      '.local-ci-tmp/**'
    ]
  },
  // Backend: CommonJS Node
  {
    files: ['lib/**/*.js', 'routes/**/*.js', 'server.js', 'scripts/**/*.js', '*.config.js'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'commonjs',
      globals: { ...globals.node }
    },
    rules
  },
  // Root ESM tooling configs (eslint/vite/vitest). Separate from the CommonJS backend block because
  // .mjs is always parsed as an ES module; kept linted so config files aren't silently skipped.
  {
    files: ['*.config.mjs'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: { ...globals.node }
    },
    rules
  },
  // Frontend: browser ES modules
  {
    files: ['public/app.js', 'public/components.js', 'public/app/**/*.js'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: { ...globals.browser }
    },
    rules
  },
  // server.js is the composition root: it forward-declares ~60 helpers with `let` and later
  // destructure-assigns them from services created below (`({ x } = service)`), which *requires*
  // `let`. prefer-const can't see the deferred assignment and false-flags every forward-declaration,
  // so it is disabled for this one file. All other (error-level) rules stay active here.
  {
    files: ['server.js'],
    rules: { 'prefer-const': 'off' }
  }
];
