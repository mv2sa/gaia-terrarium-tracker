// html-validate configuration (Project Sane Tiger).
//
// HTML linter of the multi-language lint suite. Now BLOCKING: `npm run lint:html` runs in the
// node-tests CI job (findings fail the build) after all public/**/*.html findings were cleared.
//
// SCOPE: `npm run lint:html` keeps the recursive `public/**/*.html` guard for complete documents.
// `.htmlvalidateignore` excludes only public/html/, the numeric-prefixed source partials assembled
// into public/index.html by scripts/build-html.js. Partials are intentionally-unbalanced fragments
// (e.g. an isolated <head>...</head> or a mid-document </aside> closing a tag opened in a prior
// partial), so document-structure rules like close-order/no-implicit-close would always fail on
// them even though the assembled output is valid. See docs/frontend-architecture.md for the source
// map.
//
// NOTE ON FILENAME: html-validate only auto-discovers the legacy dotfile names (.htmlvalidate.{json,
// mjs,cjs,js}) or the hyphenated flat-config names (html-validate.config.*, which require an array
// export). A file named `htmlvalidate.config.mjs` is silently ignored, so this MUST stay a dotfile.
//
// Uses the canonical `html-validate:recommended` preset — high-signal for this app: it flags inline
// styles (which the design system already forbids on controls), implicit button types, and real
// accessibility issues (aria misuse, autocomplete/input attributes, landmarks) that serve the UX
// persona. Same deliberate, high-signal stance as the JS/Python/CSS linters.
export default {
  root: true,
  extends: ['html-validate:recommended'],
  rules: {
    // Advisory "prefer the native element over the ARIA equivalent" rule, deliberately disabled.
    // Both occurrences are intentional, deliberately-styled, JS-populated ARIA widgets where the
    // native element can't be styled/behaved to match: the custom enclosure picker
    // (#terrarium-picker-list, role="listbox") and the Oracle observability feed
    // (#oracle-observability-list, role="list"). All genuine-correctness recommended rules stay active.
    'prefer-native-element': 'off'
  }
};
